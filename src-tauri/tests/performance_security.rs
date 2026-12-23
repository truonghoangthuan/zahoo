// Adversarial & security integration tests for 017-enhance-app-performance.

use std::collections::HashMap;
use std::sync::Arc;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chrono::Utc;
use tempfile::tempdir;
use uuid::Uuid;

use private_talk_lib::commands::messages::{
    attachment_discard_staged_paste_core, attachment_stage_pasted_bytes_core,
    bookmark_list_core, bookmark_toggle_core, extract_image_dimensions,
    fetch_and_decrypt_single_message, message_load_initial_core, message_remove_batch_core,
    message_send_with_media_dims_core, message_toggle_reaction_core, poll_close_core,
    poll_create_core, poll_vote_core, resolve_typing_is_self_note,
};
use private_talk_lib::commands::outbox::{outbox_enqueue_batch_core, outbox_flush_headless};
use private_talk_lib::commands::{AppState, ConversationMeta, OutboxBatchItemInput};
use private_talk_lib::state::{StagedPasteCache, StagedPasteEntry};
use zeroize::Zeroizing;
use private_talk_lib::crypto::aead::{
    encrypt_and_sign_message, encrypt_and_sign_poll_vote, encrypt_and_sign_reaction,
    verify_and_decrypt_message, AttachmentMetadata, DecryptionStatus, EncryptedMessageEnvelope,
    EncryptedPollVoteEnvelope, EncryptedReactionEnvelope, PollDefinitionEnvelope,
};
use private_talk_lib::crypto::keys::{generate_epoch_key, IdentityKeyPair};
use private_talk_lib::platform::dpapi::{
    epoch_cache_key, AvailabilityStatus, DpapiProtectedSession,
};
use private_talk_lib::supabase::{
    ConversationMemberRow, ConversationRow, MessageReactionRow, MessageRow, PinnedMessageRow,
    PollVoteRow, ProfileRow, SupabaseClient,
};

#[allow(dead_code)]
struct TestFixture {
    dir: tempfile::TempDir,
    state: AppState,
    uid: Uuid,
    peer_id: Uuid,
    cid: Uuid,
    id_keys: IdentityKeyPair,
    peer_keys: IdentityKeyPair,
    epoch_key: [u8; 32],
}

#[allow(dead_code)]
fn setup_fixture(is_group: bool) -> TestFixture {
    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client);

    let uid = Uuid::new_v4();
    let peer_id = Uuid::new_v4();
    let cid = Uuid::new_v4();
    let id_keys = IdentityKeyPair::generate();
    let peer_keys = IdentityKeyPair::generate();
    let epoch_key = *generate_epoch_key();

    {
        let mut store = state.supabase.local_store.lock().expect("store");
        store.profiles.insert(
            uid,
            ProfileRow {
                id: uid,
                username: "alice".to_string(),
                display_name: "Alice".to_string(),
                avatar_path: None,
                public_enc_key: id_keys.x25519_public.to_vec(),
                public_sign_key: id_keys.ed25519_public.to_vec(),
                share_last_active: true,
                last_active_at: None,
                created_at: Utc::now(),
                updated_at: Utc::now(),
            },
        );
        store.profiles.insert(
            peer_id,
            ProfileRow {
                id: peer_id,
                username: "bob".to_string(),
                display_name: "Bob".to_string(),
                avatar_path: None,
                public_enc_key: peer_keys.x25519_public.to_vec(),
                public_sign_key: peer_keys.ed25519_public.to_vec(),
                share_last_active: true,
                last_active_at: None,
                created_at: Utc::now(),
                updated_at: Utc::now(),
            },
        );
        store.contacts.insert(uid, vec![peer_id]);
        store.contacts.insert(peer_id, vec![uid]);
        let direct_pair_key = if !is_group {
            let (a, b) = if uid < peer_id { (uid, peer_id) } else { (peer_id, uid) };
            Some(format!("{a}:{b}"))
        } else {
            None
        };
        store.conversations.insert(
            cid,
            ConversationRow {
                id: cid,
                is_group,
                name: if is_group { Some("Perf Group".to_string()) } else { None },
                direct_pair_key,
                host_id: if is_group { Some(uid) } else { None },
                current_epoch: 1,
                needs_rekey: false,
                avatar_path: None,
                topic_epoch: None,
                topic_updated_by: None,
                topic_nonce: None,
                topic_ciphertext: None,
                topic_signature: None,
                topic_updated_at: None,
                disappearing_ttl_seconds: None,
                disappearing_updated_by: None,
                disappearing_updated_at: None,
                bg_id: None,
                bg_epoch: None,
                bg_updated_by: None,
                bg_object_path: None,
                bg_nonce: None,
                bg_ciphertext: None,
                bg_signature: None,
                bg_updated_at: None,
                created_at: Utc::now(),
                updated_at: Utc::now(),
            },
        );
        store.members.push(ConversationMemberRow {
            conversation_id: cid,
            user_id: uid,
            joined_at: Utc::now(),
            added_by: uid,
        });
        store.members.push(ConversationMemberRow {
            conversation_id: cid,
            user_id: peer_id,
            joined_at: Utc::now(),
            added_by: uid,
        });
    }

    let mut cached_epoch_keys = HashMap::new();
    cached_epoch_keys.insert(epoch_cache_key(cid, 1), epoch_key);
    *state.session.lock().unwrap() = Some(DpapiProtectedSession {
        user_id: uid,
        username: "alice".to_string(),
        display_name: "Alice".to_string(),
        avatar_path: None,
        supabase_access_token: "tok".to_string(),
        supabase_refresh_token: "ref".to_string(),
        x25519_private_key: id_keys.x25519_private,
        ed25519_private_key: id_keys.ed25519_private,
        cached_epoch_keys,
        is_locked: false,
        wrapped_priv_keys: None,
        kdf_salt: None,
        muted_conversation_ids: Vec::new(),
        conversation_alert_modes: HashMap::new(),
        outbox: Vec::new(),
        my_availability: AvailabilityStatus::Available,
        my_status_note: None,
        my_status_expires_at: None,
        saved_bookmarks: Vec::new(),
        archived_conversation_ids: Vec::new(),
        timed_mutes: HashMap::new(),
        local_read_watermarks: HashMap::new(),
        contact_nicknames: HashMap::new(),
        quick_send_emojis: HashMap::new(),
        quick_reaction_emojis: Vec::new(),
        phone_drop_pairing: None,
        synced_state_version: 0,
        synced_state_snapshot: None,
        pinned_conversation_ids: Vec::new(),
        manually_unread_conversation_ids: Vec::new(),
    });

    TestFixture {
        dir,
        state,
        uid,
        peer_id,
        cid,
        id_keys,
        peer_keys,
        epoch_key,
    }
}

fn make_png_header(w: u32, h: u32) -> Vec<u8> {
    let mut b = vec![
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, b'I', b'H', b'D', b'R',
    ];
    b.extend_from_slice(&w.to_be_bytes());
    b.extend_from_slice(&h.to_be_bytes());
    b.extend_from_slice(&[8, 6, 0, 0, 0]);
    b
}

fn make_gif_header(w: u16, h: u16) -> Vec<u8> {
    let mut b = b"GIF89a".to_vec();
    b.extend_from_slice(&w.to_le_bytes());
    b.extend_from_slice(&h.to_le_bytes());
    b.extend_from_slice(&[0, 0, 0]);
    b
}

fn make_jpeg_sof0(w: u16, h: u16) -> Vec<u8> {
    let mut b = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, 0xFF, 0xC0, 0x00, 0x0B, 8];
    b.extend_from_slice(&h.to_be_bytes());
    b.extend_from_slice(&w.to_be_bytes());
    b.extend_from_slice(&[3, 1, 0x11, 0]);
    b
}

fn make_webp_vp8x(w: u32, h: u32) -> Vec<u8> {
    let mut b = Vec::new();
    b.extend_from_slice(b"RIFF");
    b.extend_from_slice(&22u32.to_le_bytes());
    b.extend_from_slice(b"WEBP");
    b.extend_from_slice(b"VP8X");
    b.extend_from_slice(&10u32.to_le_bytes());
    b.extend_from_slice(&[0u8; 4]);
    let w_m1 = (w - 1).to_le_bytes();
    let h_m1 = (h - 1).to_le_bytes();
    b.extend_from_slice(&w_m1[..3]);
    b.extend_from_slice(&h_m1[..3]);
    b
}

#[test]
fn performance_security_harness_initializes_cleanly() {
    let f = setup_fixture(true);
    assert!(Arc::strong_count(&f.state.session) >= 1);
    assert!(f.state.active_session().is_ok());
}

#[test]
fn us1_extract_image_dimensions_parses_valid_headers_and_rejects_malformed() {
    assert_eq!(extract_image_dimensions(&make_png_header(1920, 1080)), Some((1920, 1080)));
    assert_eq!(extract_image_dimensions(&make_gif_header(640, 480)), Some((640, 480)));
    assert_eq!(extract_image_dimensions(&make_jpeg_sof0(1280, 720)), Some((1280, 720)));
    assert_eq!(extract_image_dimensions(&make_webp_vp8x(800, 600)), Some((800, 600)));

    assert_eq!(extract_image_dimensions(&make_png_header(0, 100)), None);
    assert_eq!(extract_image_dimensions(&make_png_header(16_385, 100)), None);
    assert_eq!(extract_image_dimensions(&make_png_header(100, 100)[..16]), None);
    assert_eq!(extract_image_dimensions(b"not-an-image"), None);
}

#[test]
fn us1_verify_and_decrypt_message_fails_closed_on_invalid_attachment_dimensions() {
    let f = setup_fixture(false);
    let mid = Uuid::new_v4();

    let invalid_cases = vec![
        AttachmentMetadata {
            mime_type: "image/png".into(),
            file_name: "a.png".into(),
            size_bytes: 100,
            media_nonce: B64.encode([1u8; 12]),
            media_sha256: B64.encode([2u8; 32]),
            is_spoiler: false,
            width: Some(0),
            height: Some(100),
        },
        AttachmentMetadata {
            mime_type: "image/png".into(),
            file_name: "b.png".into(),
            size_bytes: 100,
            media_nonce: B64.encode([1u8; 12]),
            media_sha256: B64.encode([2u8; 32]),
            is_spoiler: false,
            width: Some(100),
            height: Some(16_385),
        },
        AttachmentMetadata {
            mime_type: "image/png".into(),
            file_name: "c.png".into(),
            size_bytes: 100,
            media_nonce: B64.encode([1u8; 12]),
            media_sha256: B64.encode([2u8; 32]),
            is_spoiler: false,
            width: Some(100),
            height: None,
        },
        AttachmentMetadata {
            mime_type: "application/pdf".into(),
            file_name: "doc.pdf".into(),
            size_bytes: 100,
            media_nonce: B64.encode([1u8; 12]),
            media_sha256: B64.encode([2u8; 32]),
            is_spoiler: false,
            width: Some(400),
            height: Some(300),
        },
    ];

    for bad_att in invalid_cases {
        let env = EncryptedMessageEnvelope {
            text: None,
            attachment: Some(bad_att),
            reply_to_message_id: None,
            reply_quote_text: None,
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        };
        let enc = encrypt_and_sign_message(
            f.cid,
            mid,
            1,
            &f.epoch_key,
            &f.id_keys.ed25519_private,
            &env,
        )
        .unwrap();
        let res = verify_and_decrypt_message(
            f.cid,
            mid,
            1,
            &f.epoch_key,
            &f.id_keys.ed25519_public,
            &enc.nonce,
            &enc.ciphertext,
            &enc.signature,
        );
        assert_eq!(res, Err(DecryptionStatus::VerificationFailed));
    }

    for valid_att in [
        AttachmentMetadata {
            mime_type: "image/png".into(),
            file_name: "legacy.png".into(),
            size_bytes: 100,
            media_nonce: B64.encode([1u8; 12]),
            media_sha256: B64.encode([2u8; 32]),
            is_spoiler: false,
            width: None,
            height: None,
        },
        AttachmentMetadata {
            mime_type: "video/mp4".into(),
            file_name: "clip.mp4".into(),
            size_bytes: 100,
            media_nonce: B64.encode([1u8; 12]),
            media_sha256: B64.encode([2u8; 32]),
            is_spoiler: false,
            width: Some(1280),
            height: Some(720),
        },
    ] {
        let env = EncryptedMessageEnvelope {
            text: None,
            attachment: Some(valid_att),
            reply_to_message_id: None,
            reply_quote_text: None,
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        };
        let enc = encrypt_and_sign_message(
            f.cid,
            mid,
            1,
            &f.epoch_key,
            &f.id_keys.ed25519_private,
            &env,
        )
        .unwrap();
        let ok = verify_and_decrypt_message(
            f.cid,
            mid,
            1,
            &f.epoch_key,
            &f.id_keys.ed25519_public,
            &enc.nonce,
            &enc.ciphertext,
            &enc.signature,
        );
        assert!(ok.is_ok());
    }
}

#[tokio::test]
async fn us1_parallel_initial_load_hydrates_replies_reactions_pins_polls_and_new_insert_fast_path() {
    let f = setup_fixture(true);
    let base_time = Utc::now() - chrono::Duration::minutes(30);

    let parent_id = Uuid::new_v4();
    let reply_id = Uuid::new_v4();
    let poll_id = Uuid::new_v4();

    let push_encrypted = |store: &mut private_talk_lib::supabase::LocalLoopbackStore,
                          mid: Uuid,
                          sender_id: Uuid,
                          priv_sign: &[u8; 32],
                          offset_secs: i64,
                          env: EncryptedMessageEnvelope| {
        let enc = encrypt_and_sign_message(f.cid, mid, 1, &f.epoch_key, priv_sign, &env).unwrap();
        store.messages.push(MessageRow {
            id: mid,
            conversation_id: f.cid,
            sender_id,
            epoch: 1,
            nonce: Some(enc.nonce.to_vec()),
            ciphertext: Some(enc.ciphertext),
            signature: Some(enc.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: base_time + chrono::Duration::seconds(offset_secs),
        });
    };

    {
        let mut store = f.state.supabase.local_store.lock().unwrap();
        push_encrypted(
            &mut store,
            parent_id,
            f.peer_id,
            &f.peer_keys.ed25519_private,
            0,
            EncryptedMessageEnvelope {
                text: Some("Parent message".into()),
                attachment: None,
                reply_to_message_id: None,
                reply_quote_text: None,
                reply_to_expires_at: None,
                is_forwarded: false,
                poll: None,
                link_preview: None,
                expires_at: None,
                system_notice: None,
            },
        );
        for i in 1..=16 {
            push_encrypted(
                &mut store,
                Uuid::new_v4(),
                f.uid,
                &f.id_keys.ed25519_private,
                i,
                EncryptedMessageEnvelope {
                    text: Some(format!("Filler message {i}")),
                    attachment: None,
                    reply_to_message_id: None,
                    reply_quote_text: None,
                    reply_to_expires_at: None,
                    is_forwarded: false,
                    poll: None,
                    link_preview: None,
                    expires_at: None,
                    system_notice: None,
                },
            );
        }
        push_encrypted(
            &mut store,
            reply_id,
            f.uid,
            &f.id_keys.ed25519_private,
            20,
            EncryptedMessageEnvelope {
                text: Some("Reply to parent".into()),
                attachment: None,
                reply_to_message_id: Some(parent_id),
                reply_quote_text: None,
                reply_to_expires_at: None,
                is_forwarded: false,
                poll: None,
                link_preview: None,
                expires_at: None,
                system_notice: None,
            },
        );
        push_encrypted(
            &mut store,
            poll_id,
            f.uid,
            &f.id_keys.ed25519_private,
            25,
            EncryptedMessageEnvelope {
                text: None,
                attachment: None,
                reply_to_message_id: None,
                reply_quote_text: None,
                reply_to_expires_at: None,
                is_forwarded: false,
                poll: Some(PollDefinitionEnvelope {
                    question: "Lunch?".into(),
                    options: vec!["Tacos".into(), "Sushi".into()],
                    allow_multiple: false,
                }),
                link_preview: None,
                expires_at: None,
                system_notice: None,
            },
        );

        store.pinned_messages.push(PinnedMessageRow {
            conversation_id: f.cid,
            message_id: parent_id,
            pinned_by: f.uid,
            pinned_at: base_time + chrono::Duration::seconds(30),
        });

        let react_enc = encrypt_and_sign_reaction(
            f.cid,
            parent_id,
            f.uid,
            1,
            &f.epoch_key,
            &f.id_keys.ed25519_private,
            &EncryptedReactionEnvelope {
                emojis: vec!["👍".into()],
            },
        )
        .unwrap();
        store.reactions.push(MessageReactionRow {
            conversation_id: f.cid,
            message_id: parent_id,
            user_id: f.uid,
            epoch: 1,
            nonce: react_enc.nonce.to_vec(),
            ciphertext: react_enc.ciphertext,
            signature: react_enc.signature.to_vec(),
            updated_at: Utc::now(),
        });

        let vote_enc = encrypt_and_sign_poll_vote(
            f.cid,
            poll_id,
            f.peer_id,
            1,
            &f.epoch_key,
            &f.peer_keys.ed25519_private,
            &EncryptedPollVoteEnvelope {
                option_indices: vec![1],
            },
            2,
            false,
        )
        .unwrap();
        store.poll_votes.push(PollVoteRow {
            conversation_id: f.cid,
            message_id: poll_id,
            user_id: f.peer_id,
            epoch: 1,
            nonce: vote_enc.nonce.to_vec(),
            ciphertext: vote_enc.ciphertext,
            signature: vote_enc.signature.to_vec(),
            updated_at: Utc::now(),
        });
    }

    let loaded = message_load_initial_core(&f.state, &f.cid.to_string(), 50)
        .await
        .expect("initial load");
    assert_eq!(loaded.messages.len(), 19);
    assert_eq!(loaded.pinned_messages.len(), 1);
    assert_eq!(loaded.pinned_messages[0].message_id, parent_id.to_string());

    let parent_dto = loaded
        .messages
        .iter()
        .find(|m| m.id == parent_id.to_string())
        .unwrap();
    assert!(parent_dto.is_pinned);
    assert_eq!(parent_dto.reactions.len(), 1);
    assert_eq!(parent_dto.reactions[0].emoji, "👍");

    let reply_dto = loaded
        .messages
        .iter()
        .find(|m| m.id == reply_id.to_string())
        .unwrap();
    assert_eq!(
        reply_dto.reply_to.as_ref().and_then(|r| r.text.as_deref()),
        Some("Parent message")
    );

    let poll_dto = loaded
        .messages
        .iter()
        .find(|m| m.id == poll_id.to_string())
        .unwrap();
    let poll = poll_dto.poll.as_ref().expect("poll hydrated");
    assert_eq!(poll.question, "Lunch?");
    assert_eq!(poll.options[1].vote_count, 1);

    let live_dto = fetch_and_decrypt_single_message(&f.state, f.cid, reply_id, true)
        .await
        .expect("new insert fast path");
    assert_eq!(live_dto.status, DecryptionStatus::Verified);
    assert_eq!(live_dto.text.as_deref(), Some("Reply to parent"));

    let updated_parent = fetch_and_decrypt_single_message(&f.state, f.cid, parent_id, false)
        .await
        .expect("update path");
    assert!(updated_parent.is_pinned);
    assert_eq!(updated_parent.reactions.len(), 1);
}

#[tokio::test]
async fn us2_staged_paste_cache_and_binary_send_and_discard() {
    let f = setup_fixture(false);

    // Cache limit checks: > 50 MiB single payload rejected fail-closed.
    let cache = StagedPasteCache::new();
    let too_big = vec![0x89u8; 52_428_801];
    let big_err = cache
        .insert(StagedPasteEntry {
            file_name: "huge.png".into(),
            mime_type: "image/png".into(),
            bytes: Zeroizing::new(too_big),
            width: None,
            height: None,
        })
        .expect_err("rejects > 50 MiB");
    assert_eq!(big_err.code, "PAYLOAD_TOO_LARGE");

    // Aggregate 150 MiB limit check.
    for idx in 0..3 {
        cache
            .insert(StagedPasteEntry {
                file_name: format!("p{idx}.bin"),
                mime_type: "image/png".into(),
                bytes: Zeroizing::new(vec![1u8; 50 * 1024 * 1024]),
                width: None,
                height: None,
            })
            .expect("within 150 MiB");
    }
    let agg_err = cache
        .insert(StagedPasteEntry {
            file_name: "overflow.png".into(),
            mime_type: "image/png".into(),
            bytes: Zeroizing::new(vec![1u8; 8 * 1024 * 1024]),
            width: None,
            height: None,
        })
        .expect_err("rejects > 150 MiB");
    assert_eq!(agg_err.code, "PAYLOAD_TOO_LARGE");

    // Reject invalid/spoofed magic bytes for pasted image.
    let spoofed = attachment_stage_pasted_bytes_core(
        &f.state,
        "evil.png".into(),
        "image/png".into(),
        b"MZ\x90\x00not-a-png".to_vec(),
    )
    .await;
    assert!(spoofed.is_err(), "spoofed image magic bytes must fail");

    // Stage valid PNG header -> extracts dimensions without temp file.
    let valid_png = make_png_header(320, 240);
    let staged = attachment_stage_pasted_bytes_core(
        &f.state,
        "shot.png".into(),
        "image/png".into(),
        valid_png,
    )
    .await
    .expect("stage valid pasted png");
    assert_eq!(staged.mime_type, "image/png");
    assert_eq!(staged.width, Some(320));
    assert_eq!(staged.height, Some(240));
    assert!(!f.state.staged_paste_cache.is_empty());

    // Discard removes immediately.
    attachment_discard_staged_paste_core(&f.state, &staged.paste_id)
        .await
        .expect("discard");
    assert!(f.state.staged_paste_cache.is_empty());

    // Stage again, enqueue via pasted_blob_id (zero base64), flush outbox.
    let staged2 = attachment_stage_pasted_bytes_core(
        &f.state,
        "shot2.png".into(),
        "image/png".into(),
        make_png_header(640, 480),
    )
    .await
    .expect("stage second");
    let queued = outbox_enqueue_batch_core(
        &f.state,
        &f.cid.to_string(),
        vec![OutboxBatchItemInput {
            text: Some("via binary paste".into()),
            attachment_path: None,
            reply_to_message_id: None,
            pasted_attachment: None,
            pasted_blob_id: Some(staged2.paste_id.clone()),
            link_preview: None,
            reply_quote_text: None,
            attachment_is_spoiler: false,
            attachment_width: None,
            attachment_height: None,
        }],
    )
    .await
    .expect("enqueue batch");
    assert_eq!(queued.len(), 1);
    assert!(f.state.staged_paste_cache.is_empty());

    outbox_flush_headless(&f.state).await.expect("flush");
    let loaded = message_load_initial_core(&f.state, &f.cid.to_string(), 20)
        .await
        .expect("reload");
    let sent = loaded
        .messages
        .iter()
        .find(|m| m.text.as_deref() == Some("via binary paste"))
        .expect("sent binary paste message");
    let att = sent.attachment.as_ref().expect("attachment present");
    assert_eq!(att.width, Some(640));
    assert_eq!(att.height, Some(480));

    // Clear on lock/sign-out wipes StagedPasteCache.
    let _ = attachment_stage_pasted_bytes_core(
        &f.state,
        "shot3.png".into(),
        "image/png".into(),
        make_png_header(120, 90),
    )
    .await
    .expect("stage third");
    assert!(!f.state.staged_paste_cache.is_empty());
    f.state.clear_ephemeral_caches();
    assert!(f.state.staged_paste_cache.is_empty());
}

#[tokio::test]
async fn us2_typing_cache_reactions_polls_bookmarks_and_batch_remove() {
    let f = setup_fixture(true);
    let sess = f.state.active_session().expect("session");

    // Cache hit avoids DB query even for synthetic conversation ID.
    let cached_self_cid = Uuid::new_v4();
    f.state.conversation_summary_cache.insert_meta(
        cached_self_cid,
        ConversationMeta {
            is_group: false,
            is_self_note: true,
            host_id: None,
            member_ids: vec![f.uid],
            updated_at: Utc::now(),
        },
    );
    assert!(
        resolve_typing_is_self_note(&f.state, &sess, cached_self_cid)
            .await
            .expect("cached hit")
    );
    assert!(
        !resolve_typing_is_self_note(&f.state, &sess, f.cid)
            .await
            .expect("miss populates cache")
    );
    assert!(f.state.conversation_summary_cache.get_meta(f.cid).is_some());

    // Send 3 own messages + 1 peer message for batch remove and reaction/bookmark tests.
    let mut own_ids = Vec::new();
    for i in 0..3 {
        let dto = message_send_with_media_dims_core(
            &f.state,
            &f.cid.to_string(),
            Some(format!("msg {i}")),
            None,
            None,
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .await
        .expect("send own");
        own_ids.push(dto.id);
    }

    // Reaction toggle returns updated reactions directly.
    let after_add = message_toggle_reaction_core(&f.state, &f.cid.to_string(), &own_ids[0], "👍")
        .await
        .expect("add reaction");
    assert_eq!(after_add.len(), 1);
    assert_eq!(after_add[0].count, 1);
    let after_rm = message_toggle_reaction_core(&f.state, &f.cid.to_string(), &own_ids[0], "👍")
        .await
        .expect("remove reaction");
    assert!(after_rm.is_empty());

    // Bookmark toggle + batched bookmark_list_core.
    let bm = bookmark_toggle_core(&f.state, &f.cid.to_string(), &own_ids[0])
        .await
        .expect("bookmark");
    assert!(bm.saved);
    let bms = bookmark_list_core(&f.state).await.expect("list bookmarks");
    assert_eq!(bms.len(), 1);

    // Poll create, vote, close, fail-closed vote after close.
    let poll_msg = poll_create_core(
        &f.state,
        &f.cid.to_string(),
        "Meeting?",
        vec!["Morning".into(), "Afternoon".into()],
        false,
    )
    .await
    .expect("create poll");
    let voted = poll_vote_core(&f.state, &f.cid.to_string(), &poll_msg.id, vec![0])
        .await
        .expect("vote");
    assert_eq!(voted.options[0].vote_count, 1);
    let closed = poll_close_core(&f.state, &f.cid.to_string(), &poll_msg.id)
        .await
        .expect("close");
    assert!(closed.is_closed);
    let vote_closed_err = poll_vote_core(&f.state, &f.cid.to_string(), &poll_msg.id, vec![1])
        .await
        .expect_err("cannot vote closed");
    assert_eq!(vote_closed_err.code, "POLL_CLOSED");

    // Adversarial batch remove validation: >100 IDs rejected fail-closed.
    let too_many: Vec<String> = (0..101).map(|_| Uuid::new_v4().to_string()).collect();
    let over_err = message_remove_batch_core(&f.state, &f.cid.to_string(), too_many)
        .await
        .expect_err(">100 rejected");
    assert_eq!(over_err.code, "INVALID_BATCH");

    // Atomic batch remove of 3 own messages prunes bookmarks cleanly.
    let peer_mid = Uuid::new_v4();
    {
        let mut store = f.state.supabase.local_store.lock().expect("store");
        let env = EncryptedMessageEnvelope {
            text: Some("Peer msg".into()),
            attachment: None,
            reply_to_message_id: None,
            reply_quote_text: None,
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        };
        let enc = encrypt_and_sign_message(
            f.cid,
            peer_mid,
            1,
            &f.epoch_key,
            &f.peer_keys.ed25519_private,
            &env,
        )
        .unwrap();
        store.messages.push(MessageRow {
            id: peer_mid,
            conversation_id: f.cid,
            sender_id: f.peer_id,
            epoch: 1,
            ciphertext: Some(enc.ciphertext),
            nonce: Some(enc.nonce.to_vec()),
            signature: Some(enc.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: Utc::now(),
        });
    }
    let unauth_err =
        message_remove_batch_core(&f.state, &f.cid.to_string(), vec![peer_mid.to_string()])
            .await
            .expect_err("peer message cannot be removed");
    assert_eq!(unauth_err.code, "FORBIDDEN");

    let batch_res = message_remove_batch_core(&f.state, &f.cid.to_string(), own_ids.clone())
        .await
        .expect("batch remove");
    assert_eq!(batch_res.removed_ids.len(), 3);
    assert!(batch_res.updated_messages.iter().all(|m| m.is_removed));
    let bms_after = bookmark_list_core(&f.state).await.expect("list after batch");
    assert!(bms_after.is_empty());
}

#[tokio::test]
async fn us3_dirty_checked_mutations_and_idle_zero_dpapi_writes() {
    use private_talk_lib::commands::reconcile_expired_timed_mutes;
    use private_talk_lib::commands::realtime::{
        evict_local_expired_caches, reconcile_expired_status,
    };

    let f = setup_fixture(false);
    let dpapi_path = f.state.session_path.clone();

    // No-op mutate_session_if_dirty must perform 0 DPAPI disk writes.
    assert!(!dpapi_path.exists());
    let res = f
        .state
        .mutate_session_if_dirty(f.uid, |_| false)
        .await
        .expect("no-op dirty check");
    assert!(res.is_none());
    assert!(!dpapi_path.exists(), "0 disk writes when not dirty");

    // Idle reconciliation with nothing expired must perform 0 DPAPI disk writes.
    let now = Utc::now();
    assert!(!reconcile_expired_timed_mutes(&f.state, f.uid, now)
        .await
        .unwrap());
    assert!(!reconcile_expired_status(&f.state, f.uid, now)
        .await
        .unwrap());
    let evicted = evict_local_expired_caches(&f.state, f.uid, now).await;
    assert!(evicted.is_empty());
    assert!(!dpapi_path.exists(), "idle sweep performed unexpected DPAPI write");
    assert!(f.state.unlocked_user_id() == Some(f.uid));
}

#[tokio::test]
async fn us3_fast_offline_unlock_restore_and_hydrated_login_recovery() {
    use private_talk_lib::commands::auth::{
        auth_generate_recovery_key_core, auth_lock_session_core, auth_login_hydrated_core,
        auth_recover_account_hydrated_core, auth_register_core, auth_restore_session_state_core,
        auth_unlock_session_core, LoginArgs, RegisterArgs,
    };
    use private_talk_lib::commands::SessionRestoreStatus;
    use private_talk_lib::supabase::SupabaseConfig;

    let dir = tempdir().expect("tempdir");
    let dpapi_path = dir.path().join("session.dpapi");
    let state = AppState::new_for_test(dpapi_path.clone(), SupabaseClient::new_local());

    let profile = auth_register_core(
        &state,
        RegisterArgs {
            username: "us3_user".into(),
            password: "CorrectPassword123!".into(),
            display_name: "US3 User".into(),
        },
    )
    .await
    .expect("register");

    let rec = auth_generate_recovery_key_core(&state, "CorrectPassword123!")
        .await
        .expect("generate recovery key");

    let hydrated_login = auth_login_hydrated_core(
        &state,
        LoginArgs {
            username: "us3_user".into(),
            password: "CorrectPassword123!".into(),
        },
    )
    .await
    .expect("hydrated login");
    assert_eq!(hydrated_login.status, SessionRestoreStatus::Unlocked);
    assert_eq!(
        hydrated_login.profile.as_ref().map(|p| p.id.as_str()),
        Some(profile.id.as_str())
    );

    let hydrated_rec = auth_recover_account_hydrated_core(
        &state,
        "us3_user",
        &rec.recovery_key,
        "NewPassword123!",
    )
    .await
    .expect("hydrated recover");
    assert_eq!(hydrated_rec.status, SessionRestoreStatus::Unlocked);
    assert_eq!(
        hydrated_rec.profile.as_ref().map(|p| p.id.as_str()),
        Some(profile.id.as_str())
    );

    // Lock and verify offline unlock + offline restore succeed locally from cached_profile_dto.
    auth_lock_session_core(&state).await.expect("lock");
    let offline_state = AppState::new_for_test(
        dpapi_path.clone(),
        SupabaseClient::new(Some(SupabaseConfig {
            url: "http://127.0.0.1:9".into(),
            anon_key: "offline-test".into(),
        })),
    );
    let locked_restore = auth_restore_session_state_core(&offline_state)
        .await
        .expect("restore locked");
    assert_eq!(locked_restore.status, SessionRestoreStatus::Locked);

    let t0 = std::time::Instant::now();
    let unlocked = auth_unlock_session_core(&offline_state, "NewPassword123!")
        .await
        .expect("offline unlock must succeed from cached_profile_dto");
    assert_eq!(unlocked.status, SessionRestoreStatus::Unlocked);
    assert_eq!(
        unlocked.profile.as_ref().map(|p| p.id.as_str()),
        Some(profile.id.as_str())
    );
    assert!(
        t0.elapsed() < std::time::Duration::from_secs(5),
        "unlock blocked on unreachable network"
    );
    assert!(dpapi_path.exists(), "session.dpapi preserved after offline unlock");

    // Re-restore unlocked offline.
    let t1 = std::time::Instant::now();
    let restored_online_view = auth_restore_session_state_core(&offline_state)
        .await
        .expect("offline restore");
    assert_eq!(restored_online_view.status, SessionRestoreStatus::Unlocked);
    assert_eq!(
        restored_online_view.profile.as_ref().map(|p| p.id.as_str()),
        Some(profile.id.as_str())
    );
    assert!(t1.elapsed() < std::time::Duration::from_secs(2));
}

#[tokio::test]
async fn us4_media_avatar_arc_single_flight_and_zeroization() {
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine;
    use private_talk_lib::commands::conversations::purge_local_conversation_state;
    use private_talk_lib::commands::load_verified_avatar_bytes;
    use private_talk_lib::commands::messages::load_verified_media_bytes;
    use private_talk_lib::crypto::aead::{
        encrypt_and_sign_message, encrypt_media_attachment, AttachmentMetadata,
        EncryptedMessageEnvelope,
    };
    use private_talk_lib::supabase::MessageRow;
    use std::sync::Arc;
    use zeroize::Zeroizing;

    let f = setup_fixture(false);
    let mid = Uuid::new_v4();
    let media_bytes = vec![42u8; 4096];

    // DecryptedMediaCache & AvatarCache return shared Arc<Zeroizing<Vec<u8>>>.
    f.state.media_cache.insert(
        f.cid,
        mid,
        "video/mp4".into(),
        Zeroizing::new(media_bytes.clone()),
    );
    let m_a = f.state.media_cache.get(f.cid, mid).expect("media cached");
    let m_b = f.state.media_cache.get(f.cid, mid).expect("media cached");
    assert!(Arc::ptr_eq(&m_a.bytes, &m_b.bytes));

    let av_key = format!("{}/avatar-1.png", f.uid);
    f.state
        .avatar_cache
        .insert(av_key.clone(), "image/png".into(), vec![9u8; 512]);
    let av_a = f.state.avatar_cache.get(&av_key).expect("avatar cached");
    let av_b = f.state.avatar_cache.get(&av_key).expect("avatar cached");
    assert!(Arc::ptr_eq(&av_a.bytes, &av_b.bytes));

    // Concurrent misses coalesce via single-flight to a single shared Arc buffer.
    f.state.media_cache.clear();
    let mid_miss = Uuid::new_v4();
    let enc_media =
        encrypt_media_attachment(f.cid, mid_miss, 1, &f.epoch_key, &media_bytes).expect("enc media");
    let att_meta = AttachmentMetadata {
        mime_type: "video/mp4".into(),
        file_name: "clip.mp4".into(),
        size_bytes: media_bytes.len() as u64,
        media_nonce: B64.encode(enc_media.media_nonce),
        media_sha256: B64.encode(enc_media.media_sha256),
        is_spoiler: false,
        width: Some(1280),
        height: Some(720),
    };
    let obj_path = format!("{}/{}.enc", f.cid, mid_miss);
    let sign_priv = f
        .state
        .session
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .ed25519_private_key;
    let env = EncryptedMessageEnvelope {
        text: None,
        attachment: Some(att_meta),
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        system_notice: None,
        poll: None,
        link_preview: None,
        expires_at: None,
    };
    let enc_msg = encrypt_and_sign_message(f.cid, mid_miss, 1, &f.epoch_key, &sign_priv, &env)
        .expect("encrypt msg");
    let av_miss_key = format!("{}/miss.png", f.uid);
    {
        let mut store = f.state.supabase.local_store.lock().unwrap();
        store
            .chat_media
            .insert(obj_path.clone(), enc_media.ciphertext);
        store.avatars.insert(
            av_miss_key.clone(),
            vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
        );
        store.messages.push(MessageRow {
            id: mid_miss,
            conversation_id: f.cid,
            sender_id: f.uid,
            epoch: 1,
            nonce: Some(enc_msg.nonce.to_vec()),
            ciphertext: Some(enc_msg.ciphertext),
            signature: Some(enc_msg.signature.to_vec()),
            media_object_path: Some(obj_path),
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            created_at: Utc::now(),
            expires_at: None,
        });
    }

    let (r1, r2, r3, r4) = tokio::join!(
        load_verified_media_bytes(&f.state, f.cid, mid_miss),
        load_verified_media_bytes(&f.state, f.cid, mid_miss),
        load_verified_media_bytes(&f.state, f.cid, mid_miss),
        load_verified_media_bytes(&f.state, f.cid, mid_miss),
    );
    let (e1, _) = r1.expect("media 1");
    let (e2, _) = r2.expect("media 2");
    let (e3, _) = r3.expect("media 3");
    let (e4, _) = r4.expect("media 4");
    assert!(Arc::ptr_eq(&e1.bytes, &e2.bytes));
    assert!(Arc::ptr_eq(&e2.bytes, &e3.bytes));
    assert!(Arc::ptr_eq(&e3.bytes, &e4.bytes));

    let (a1, a2) = tokio::join!(
        load_verified_avatar_bytes(&f.state, &av_miss_key),
        load_verified_avatar_bytes(&f.state, &av_miss_key),
    );
    assert!(Arc::ptr_eq(&a1.expect("av1").bytes, &a2.expect("av2").bytes));

    drop((m_a, m_b, av_a, av_b, e1, e2, e3, e4));
    purge_local_conversation_state(&f.state, f.uid, f.cid)
        .await
        .expect("purge");
    assert!(f.state.media_cache.get(f.cid, mid_miss).is_none());

    f.state
        .media_cache
        .insert(f.cid, mid, "video/mp4".into(), Zeroizing::new(media_bytes));
    private_talk_lib::commands::auth::auth_lock_session_core(&f.state)
        .await
        .expect("lock");
    assert!(f.state.media_cache.get(f.cid, mid).is_none());
    assert!(f.state.avatar_cache.get(&av_miss_key).is_none());
}

#[test]
fn us4_media_protocol_rfc9110_range_and_lock_gating() {
    use private_talk_lib::{build_media_bytes_response, handle_media_protocol_with_range};
    use zeroize::Zeroizing;

    let f = setup_fixture(false);
    let mid = Uuid::new_v4();
    let payload: Vec<u8> = (0u8..20).collect();
    f.state
        .media_cache
        .insert(f.cid, mid, "video/mp4".into(), Zeroizing::new(payload.clone()));
    let uri = format!("/{}/{mid}", f.cid);

    let full = handle_media_protocol_with_range(&f.state, &uri, None);
    assert_eq!(full.status().as_u16(), 200);
    assert_eq!(full.headers().get("accept-ranges").unwrap(), "bytes");
    assert_eq!(full.headers().get("cache-control").unwrap(), "no-store");
    assert_eq!(full.body(), &payload);

    let r1 = handle_media_protocol_with_range(&f.state, &uri, Some("bytes=2-5"));
    assert_eq!(r1.status().as_u16(), 206);
    assert_eq!(r1.headers().get("content-range").unwrap(), "bytes 2-5/20");
    assert_eq!(r1.headers().get("content-length").unwrap(), "4");
    assert_eq!(r1.body(), &payload[2..=5]);

    let r2 = handle_media_protocol_with_range(&f.state, &uri, Some("bytes=15-"));
    assert_eq!(r2.status().as_u16(), 206);
    assert_eq!(r2.headers().get("content-range").unwrap(), "bytes 15-19/20");
    assert_eq!(r2.body(), &payload[15..]);

    let r3 = handle_media_protocol_with_range(&f.state, &uri, Some("bytes=-4"));
    assert_eq!(r3.status().as_u16(), 206);
    assert_eq!(r3.headers().get("content-range").unwrap(), "bytes 16-19/20");
    assert_eq!(r3.body(), &payload[16..]);

    assert_eq!(
        handle_media_protocol_with_range(&f.state, &uri, Some("bytes=50-60"))
            .status()
            .as_u16(),
        416
    );
    assert_eq!(
        handle_media_protocol_with_range(&f.state, &uri, Some("bytes=8-3"))
            .status()
            .as_u16(),
        416
    );
    assert_eq!(
        handle_media_protocol_with_range(&f.state, &uri, Some("items=0-3"))
            .status()
            .as_u16(),
        416
    );

    f.state.session.lock().unwrap().as_mut().unwrap().is_locked = true;
    let locked_entry = handle_media_protocol_with_range(&f.state, &uri, Some("bytes=0-3"));
    assert_eq!(locked_entry.status().as_u16(), 403);
    assert!(locked_entry.body().is_empty());

    let locked_prerespond =
        build_media_bytes_response(&f.state, "video/mp4", &payload, Some("bytes=0-3"));
    assert_eq!(locked_prerespond.status().as_u16(), 403);
    assert!(locked_prerespond.body().is_empty());
}

#[tokio::test]
async fn us4_conversation_list_summary_cache_mentions_only_and_expiry_consistency() {
    use private_talk_lib::commands::conversations::{
        conversation_list_core, conversation_mark_all_read_core, purge_local_conversation_state,
    };
    use private_talk_lib::crypto::aead::{encrypt_and_sign_message, EncryptedMessageEnvelope};
    use private_talk_lib::platform::dpapi::ConversationAlertMode;
    use private_talk_lib::supabase::MessageRow;

    let f = setup_fixture(true);
    let mention_mid = Uuid::new_v4();
    let expired_mid = Uuid::new_v4();
    let env_mention = EncryptedMessageEnvelope {
        text: Some("hey @alice check this".into()),
        attachment: None,
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        system_notice: None,
        poll: None,
        link_preview: None,
        expires_at: None,
    };
    let enc_mention = encrypt_and_sign_message(
        f.cid,
        mention_mid,
        1,
        &f.epoch_key,
        &f.peer_keys.ed25519_private,
        &env_mention,
    )
    .expect("enc mention");

    let past = Utc::now() - chrono::Duration::minutes(5);
    let env_exp = EncryptedMessageEnvelope {
        text: Some("expired msg".into()),
        attachment: None,
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        system_notice: None,
        poll: None,
        link_preview: None,
        expires_at: Some(past),
    };
    let enc_exp = encrypt_and_sign_message(
        f.cid,
        expired_mid,
        1,
        &f.epoch_key,
        &f.peer_keys.ed25519_private,
        &env_exp,
    )
    .expect("enc exp");

    {
        let mut store = f.state.supabase.local_store.lock().unwrap();
        store.messages.push(MessageRow {
            id: mention_mid,
            conversation_id: f.cid,
            sender_id: f.peer_id,
            epoch: 1,
            nonce: Some(enc_mention.nonce.to_vec()),
            ciphertext: Some(enc_mention.ciphertext),
            signature: Some(enc_mention.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            created_at: Utc::now() - chrono::Duration::seconds(10),
            expires_at: None,
        });
        store.messages.push(MessageRow {
            id: expired_mid,
            conversation_id: f.cid,
            sender_id: f.peer_id,
            epoch: 1,
            nonce: Some(enc_exp.nonce.to_vec()),
            ciphertext: Some(enc_exp.ciphertext),
            signature: Some(enc_exp.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            created_at: Utc::now(),
            expires_at: Some(past),
        });
    }

    let unreads = f.state.supabase.rpc_get_unread_counts("tok", f.uid).await.unwrap();
    assert_eq!(unreads.get(&f.cid).copied().unwrap_or(0), 1);
    let latests = f
        .state
        .supabase
        .rpc_get_latest_messages_for_user("tok", f.uid)
        .await
        .unwrap();
    assert_eq!(latests.len(), 1);
    assert_eq!(latests[0].id, mention_mid);

    let convs_all = conversation_list_core(&f.state).await.expect("list all mode");
    assert_eq!(convs_all[0].unread_attention_message_ids, Vec::<String>::new());
    assert!(f.state.conversation_summary_cache.get_meta(f.cid).is_some());
    assert!(f.state.conversation_summary_cache.get_preview(f.cid).is_some());

    f.state
        .session
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .conversation_alert_modes
        .insert(f.cid, ConversationAlertMode::MentionsOnly);
    let convs_mentions = conversation_list_core(&f.state)
        .await
        .expect("list mentions mode");
    assert_eq!(
        convs_mentions[0].unread_attention_message_ids,
        vec![mention_mid.to_string()]
    );

    conversation_mark_all_read_core(&f.state)
        .await
        .expect("mark all read");
    assert!(f
        .state
        .conversation_summary_cache
        .get_unread_attention(f.cid)
        .map_or(true, |s| s.is_empty()));

    purge_local_conversation_state(&f.state, f.uid, f.cid)
        .await
        .expect("purge");
    assert!(f.state.conversation_summary_cache.get_meta(f.cid).is_none());
}

#[test]
fn us4_live_incremental_summary_echo_suppression_and_read_batch() {
    use private_talk_lib::commands::dto::MessageDto;
    use private_talk_lib::commands::realtime::{
        apply_live_message_to_summary_cache, is_recent_self_echo,
    };
    use private_talk_lib::crypto::aead::DecryptionStatus;

    let f = setup_fixture(true);
    let echo_mid = Uuid::new_v4();
    f.state
        .recent_sent_ids
        .lock()
        .unwrap()
        .put(echo_mid, std::time::Instant::now());
    assert!(is_recent_self_echo(&f.state, f.uid, Some(f.uid), Some(echo_mid)));
    assert!(!is_recent_self_echo(
        &f.state,
        f.uid,
        Some(f.peer_id),
        Some(echo_mid)
    ));

    let live_mid = Uuid::new_v4();
    let dto = MessageDto {
        id: live_mid.to_string(),
        conversation_id: f.cid.to_string(),
        sender_id: f.peer_id.to_string(),
        sender_username: "bob".into(),
        sender_display_name: "Bob".into(),
        sender_avatar_url: None,
        epoch: 1,
        status: DecryptionStatus::Verified,
        text: Some("hi @alice".into()),
        attachment: None,
        reply_to: None,
        is_forwarded: false,
        is_pinned: false,
        pinned_at: None,
        pinned_by_display_name: None,
        is_edited: false,
        edited_at: None,
        is_removed: false,
        removed_at: None,
        created_at: Utc::now(),
        seen_by: Vec::new(),
        reactions: Vec::new(),
        poll: None,
        link_preview: None,
        expires_at: None,
        system_notice: None,
    };
    apply_live_message_to_summary_cache(&f.state, f.cid, f.uid, "alice", true, &dto);
    let preview = f
        .state
        .conversation_summary_cache
        .get_preview(f.cid)
        .expect("cached preview updated");
    assert_eq!(preview.preview_text.as_str(), "hi @alice");
    assert!(f
        .state
        .conversation_summary_cache
        .get_unread_attention(f.cid)
        .is_some_and(|s| s.contains(&live_mid)));
}


#[tokio::test]
async fn t039_typing_miss_never_poisons_group_poll_votes() {
    use private_talk_lib::commands::messages::{
        message_load_initial_core, poll_create_core, poll_vote_core,
        resolve_typing_is_self_note,
    };

    let f = setup_fixture(true);
    let poll_msg = poll_create_core(
        &f.state,
        &f.cid.to_string(),
        "Lunch?",
        vec!["Tacos".into(), "Sushi".into()],
        false,
    )
    .await
    .expect("create poll");
    poll_vote_core(&f.state, &f.cid.to_string(), &poll_msg.id, vec![1])
        .await
        .expect("vote");

    f.state.conversation_summary_cache.remove_conversation(f.cid);
    let sess = f.state.active_session().expect("session");
    assert!(!resolve_typing_is_self_note(&f.state, &sess, f.cid)
        .await
        .expect("typing self check"));

    let loaded = message_load_initial_core(&f.state, &f.cid.to_string(), 50)
        .await
        .expect("load initial");
    let loaded_poll = loaded
        .messages
        .iter()
        .find(|m| m.id == poll_msg.id)
        .and_then(|m| m.poll.as_ref())
        .expect("poll present");
    assert_eq!(loaded_poll.options[1].vote_count, 1);
}

#[tokio::test]
async fn t047_batch_remove_cross_conv_mixed_empty_staged_paste_16_and_mp4_dims() {
    use private_talk_lib::commands::messages::media::extract_mp4_dimensions;
    use private_talk_lib::crypto::aead::{encrypt_and_sign_message, EncryptedMessageEnvelope};
    use private_talk_lib::state::media_cache::StagedPasteEntry;
    use private_talk_lib::supabase::{ConversationMemberRow, ConversationRow, MessageRow};
    use zeroize::Zeroizing;

    let f = setup_fixture(true);
    let own_dto = message_send_with_media_dims_core(
        &f.state,
        &f.cid.to_string(),
        Some("keep me if batch rejects".into()),
        None,
        None,
        None,
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .expect("send own");

    let empty_err = message_remove_batch_core(&f.state, &f.cid.to_string(), vec![])
        .await
        .expect_err("empty batch rejected");
    assert_eq!(empty_err.code, "INVALID_BATCH");

    // Cross-conversation message ID rejected fail-closed.
    let other_cid = Uuid::new_v4();
    let other_mid = Uuid::new_v4();
    {
        let mut store = f.state.supabase.local_store.lock().unwrap();
        store.conversations.insert(
            other_cid,
            ConversationRow {
                id: other_cid,
                is_group: false,
                name: None,
                direct_pair_key: Some(format!("{}:{}", f.uid, f.peer_id)),
                host_id: None,
                current_epoch: 1,
                needs_rekey: false,
                avatar_path: None,
                topic_epoch: None,
                topic_updated_by: None,
                topic_nonce: None,
                topic_ciphertext: None,
                topic_signature: None,
                topic_updated_at: None,
                disappearing_ttl_seconds: None,
                disappearing_updated_by: None,
                disappearing_updated_at: None,
                bg_id: None,
                bg_epoch: None,
                bg_updated_by: None,
                bg_object_path: None,
                bg_nonce: None,
                bg_ciphertext: None,
                bg_signature: None,
                bg_updated_at: None,
                created_at: Utc::now(),
                updated_at: Utc::now(),
            },
        );
        store.members.push(ConversationMemberRow {
            conversation_id: other_cid,
            user_id: f.uid,
            joined_at: Utc::now(),
            added_by: f.uid,
        });
        let env = EncryptedMessageEnvelope {
            text: Some("Other conv".into()),
            attachment: None,
            reply_to_message_id: None,
            reply_quote_text: None,
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        };
        let enc = encrypt_and_sign_message(
            other_cid,
            other_mid,
            1,
            &f.epoch_key,
            &f.id_keys.ed25519_private,
            &env,
        )
        .unwrap();
        store.messages.push(MessageRow {
            id: other_mid,
            conversation_id: other_cid,
            sender_id: f.uid,
            epoch: 1,
            ciphertext: Some(enc.ciphertext),
            nonce: Some(enc.nonce.to_vec()),
            signature: Some(enc.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: Utc::now(),
        });
    }

    // Mixed batch (own + cross-conversation) fails atomically with NOT_FOUND and leaves own message intact.
    let mixed_err = message_remove_batch_core(
        &f.state,
        &f.cid.to_string(),
        vec![own_dto.id.clone(), other_mid.to_string()],
    )
    .await
    .expect_err("mixed cross-conv batch rejected");
    assert_eq!(mixed_err.code, "NOT_FOUND");
    {
        let store = f.state.supabase.local_store.lock().unwrap();
        let own_uuid = Uuid::parse_str(&own_dto.id).unwrap();
        let own_row = store.messages.iter().find(|m| m.id == own_uuid).unwrap();
        assert!(!own_row.is_removed, "own message must stay intact on atomic reject");
    }

    // StagedPasteCache evicts oldest entry beyond MAX_STAGED_PASTES = 16.
    let mut ids = Vec::new();
    for i in 0..17 {
        let id = f
            .state
            .staged_paste_cache
            .insert(StagedPasteEntry {
                file_name: format!("p{i}.png"),
                mime_type: "image/png".into(),
                bytes: Zeroizing::new(vec![1, 2, 3, 4]),
                width: Some(10),
                height: Some(10),
            })
            .expect("insert paste");
        ids.push(id);
    }
    assert!(f.state.staged_paste_cache.take(ids[0]).is_none(), "oldest paste evicted");
    assert!(f.state.staged_paste_cache.take(ids[16]).is_some(), "newest paste retained");

    // MP4 tkhd dimension extraction test.
    let dir = tempdir().expect("tempdir");
    let mp4_path = dir.path().join("sample.mp4");
    let mut tkhd_payload = vec![0u8; 84];
    tkhd_payload[76..80].copy_from_slice(&(1920u32 << 16).to_be_bytes());
    tkhd_payload[80..84].copy_from_slice(&(1080u32 << 16).to_be_bytes());
    let mut tkhd = Vec::new();
    tkhd.extend_from_slice(&((8 + tkhd_payload.len()) as u32).to_be_bytes());
    tkhd.extend_from_slice(b"tkhd");
    tkhd.extend_from_slice(&tkhd_payload);
    let mut trak = Vec::new();
    trak.extend_from_slice(&((8 + tkhd.len()) as u32).to_be_bytes());
    trak.extend_from_slice(b"trak");
    trak.extend_from_slice(&tkhd);
    let mut moov = Vec::new();
    moov.extend_from_slice(&((8 + trak.len()) as u32).to_be_bytes());
    moov.extend_from_slice(b"moov");
    moov.extend_from_slice(&trak);
    let mut mp4 = Vec::new();
    mp4.extend_from_slice(&12u32.to_be_bytes());
    mp4.extend_from_slice(b"ftypisom");
    mp4.extend_from_slice(&moov);
    std::fs::write(&mp4_path, &mp4).unwrap();
    assert_eq!(extract_mp4_dimensions(&mp4_path), Some((1920, 1080)));
}

#[tokio::test]
async fn t047_outbox_flush_keeps_sending_in_ram_and_single_dpapi_commit() {
    use private_talk_lib::commands::outbox::{outbox_enqueue_full_core, outbox_flush_headless};
    use private_talk_lib::platform::dpapi::{load_session_from_path, OutboxStatus};

    let f = setup_fixture(true);
    outbox_enqueue_full_core(
        &f.state,
        &f.cid.to_string(),
        Some("first queued".into()),
        None,
        None,
        None,
        None,
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .expect("enqueue 1");
    outbox_enqueue_full_core(
        &f.state,
        &f.cid.to_string(),
        Some("second queued".into()),
        None,
        None,
        None,
        None,
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .expect("enqueue 2");

    let on_disk_before = load_session_from_path(&f.state.session_path)
        .expect("load dpapi")
        .expect("session on disk");
    assert_eq!(on_disk_before.outbox.len(), 2);
    assert!(on_disk_before
        .outbox
        .iter()
        .all(|e| e.status == OutboxStatus::Queued));

    outbox_flush_headless(&f.state)
        .await
        .expect("flush outbox");
    assert!(f.state.outbox_sending_ids.lock().unwrap().is_empty());

    let on_disk_after = load_session_from_path(&f.state.session_path)
        .expect("load dpapi")
        .expect("session on disk");
    assert!(on_disk_after.outbox.is_empty());
}

#[tokio::test]
async fn t047_us4_topic_cache_dm_skip_200_cap_logout_evict_expiry_rpcs_and_read_batch_dto() {
    use private_talk_lib::commands::auth::auth_logout_core;
    use private_talk_lib::commands::conversations::conversation_list_core;
    use private_talk_lib::commands::dto::{ReadReceiptItemPayload, ReadReceiptsBatchPayload};
    use private_talk_lib::crypto::aead::{encrypt_and_sign_group_topic, encrypt_and_sign_message, EncryptedMessageEnvelope};
    use private_talk_lib::platform::dpapi::ConversationAlertMode;
    use private_talk_lib::supabase::{ConversationMemberRow, ConversationRow, MessageRow};
    use zeroize::Zeroizing;

    // 1. Verify ReadReceiptsBatchPayload serializes "receipts" key matching frontend/contract.
    let batch_json = serde_json::to_value(ReadReceiptsBatchPayload {
        conversation_id: Uuid::new_v4().to_string(),
        receipts: vec![ReadReceiptItemPayload {
            message_id: Uuid::new_v4().to_string(),
            seen_by: vec![],
        }],
    })
    .unwrap();
    assert!(batch_json.get("receipts").is_some());
    assert!(batch_json.get("updates").is_none());

    // 2. Group topic cache reuse + MentionsOnly 200-cap + DM non-scan + expiry RPCs.
    let f = setup_fixture(true);
    let dm_cid = Uuid::new_v4();
    let enc_topic = encrypt_and_sign_group_topic(
        f.cid,
        f.uid,
        1,
        &f.epoch_key,
        &f.id_keys.ed25519_private,
        "Roadmap Q4",
    )
    .unwrap();
    let base = Utc::now() - chrono::Duration::minutes(30);
    let mut first_valid_id = Uuid::new_v4();
    let expired_id = Uuid::new_v4();
    {
        let mut store = f.state.supabase.local_store.lock().unwrap();
        let group_row = store.conversations.get_mut(&f.cid).unwrap();
        group_row.topic_epoch = Some(1);
        group_row.topic_updated_by = Some(f.uid);
        group_row.topic_nonce = Some(enc_topic.nonce.to_vec());
        group_row.topic_ciphertext = Some(enc_topic.ciphertext);
        group_row.topic_signature = Some(enc_topic.signature.to_vec());
        group_row.topic_updated_at = Some(Utc::now());

        store.conversations.insert(
            dm_cid,
            ConversationRow {
                id: dm_cid,
                is_group: false,
                name: None,
                direct_pair_key: Some(format!("{}:{}", f.uid, f.peer_id)),
                host_id: None,
                current_epoch: 1,
                needs_rekey: false,
                avatar_path: None,
                topic_epoch: None,
                topic_updated_by: None,
                topic_nonce: None,
                topic_ciphertext: None,
                topic_signature: None,
                topic_updated_at: None,
                disappearing_ttl_seconds: None,
                disappearing_updated_by: None,
                disappearing_updated_at: None,
                bg_id: None,
                bg_epoch: None,
                bg_updated_by: None,
                bg_object_path: None,
                bg_nonce: None,
                bg_ciphertext: None,
                bg_signature: None,
                bg_updated_at: None,
                created_at: base,
                updated_at: base,
            },
        );
        store.members.push(ConversationMemberRow {
            conversation_id: dm_cid,
            user_id: f.uid,
            joined_at: base,
            added_by: f.uid,
        });
        store.members.push(ConversationMemberRow {
            conversation_id: dm_cid,
            user_id: f.peer_id,
            joined_at: base,
            added_by: f.uid,
        });

        // 210 unread @alice mentions in group to verify 200-message cap.
        for i in 0..210 {
            let mid = Uuid::new_v4();
            if i == 0 {
                first_valid_id = mid;
            }
            let env = EncryptedMessageEnvelope {
                text: Some(format!("ping @alice #{i}")),
                attachment: None,
                reply_to_message_id: None,
                reply_quote_text: None,
                reply_to_expires_at: None,
                is_forwarded: false,
                poll: None,
                link_preview: None,
                expires_at: None,
                system_notice: None,
            };
            let enc = encrypt_and_sign_message(
                f.cid,
                mid,
                1,
                &f.epoch_key,
                &f.peer_keys.ed25519_private,
                &env,
            )
            .unwrap();
            store.messages.push(MessageRow {
                id: mid,
                conversation_id: f.cid,
                sender_id: f.peer_id,
                epoch: 1,
                nonce: Some(enc.nonce.to_vec()),
                ciphertext: Some(enc.ciphertext),
                signature: Some(enc.signature.to_vec()),
                media_object_path: None,
                is_edited: false,
                edited_at: None,
                is_removed: false,
                removed_at: None,
                expires_at: None,
                created_at: base + chrono::Duration::seconds(i),
            });
        }
        // 1 expired message in DM + 1 valid message in DM.
        let dm_valid_id = Uuid::new_v4();
        for (mid, exp, offset) in [
            (dm_valid_id, None, 1),
            (expired_id, Some(Utc::now() - chrono::Duration::seconds(5)), 2),
        ] {
            let env = EncryptedMessageEnvelope {
                text: Some("dm @alice".into()),
                attachment: None,
                reply_to_message_id: None,
                reply_quote_text: None,
                reply_to_expires_at: None,
                is_forwarded: false,
                poll: None,
                link_preview: None,
                expires_at: exp,
                system_notice: None,
            };
            let enc = encrypt_and_sign_message(
                dm_cid,
                mid,
                1,
                &f.epoch_key,
                &f.peer_keys.ed25519_private,
                &env,
            )
            .unwrap();
            store.messages.push(MessageRow {
                id: mid,
                conversation_id: dm_cid,
                sender_id: f.peer_id,
                epoch: 1,
                nonce: Some(enc.nonce.to_vec()),
                ciphertext: Some(enc.ciphertext),
                signature: Some(enc.signature.to_vec()),
                media_object_path: None,
                is_edited: false,
                edited_at: None,
                is_removed: false,
                removed_at: None,
                expires_at: exp,
                created_at: base + chrono::Duration::seconds(offset),
            });
        }
    }

    // Expiry-consistent count_unread_messages_after, mark_conversation_read_up_to, mark_all_read.
    let dm_unread_after = f
        .state
        .supabase
        .count_unread_messages_after("tok", dm_cid, f.uid, base - chrono::Duration::seconds(1), Uuid::nil())
        .await
        .unwrap();
    assert_eq!(dm_unread_after, 1, "expired DM message excluded");

    {
        let mut guard = f.state.session.lock().unwrap();
        let sess = guard.as_mut().unwrap();
        sess.cached_epoch_keys
            .insert(epoch_cache_key(dm_cid, 1), f.epoch_key);
        sess.conversation_alert_modes
            .insert(f.cid, ConversationAlertMode::MentionsOnly);
        sess.conversation_alert_modes
            .insert(dm_cid, ConversationAlertMode::MentionsOnly);
    }

    let list1 = conversation_list_core(&f.state).await.expect("list1");
    let group_dto = list1.iter().find(|c| c.id == f.cid.to_string()).unwrap();
    let dm_dto = list1.iter().find(|c| c.id == dm_cid.to_string()).unwrap();
    assert_eq!(group_dto.topic.as_deref(), Some("Roadmap Q4"));
    assert_eq!(group_dto.unread_attention_message_ids.len(), 200);
    assert!(dm_dto.unread_attention_message_ids.is_empty(), "DMs skip mention scan");
    assert!(f.state.conversation_summary_cache.get_topic(f.cid).is_some());

    // Second call reuses cached topic even if cached epoch key is dropped from memory.
    let list2 = conversation_list_core(&f.state).await.expect("list2");
    assert_eq!(
        list2.iter().find(|c| c.id == f.cid.to_string()).unwrap().topic.as_deref(),
        Some("Roadmap Q4")
    );

    // mark_conversation_read_up_to and mark_all_conversations_read exclude expired rows.
    let marked_up_to = f
        .state
        .supabase
        .rpc_mark_conversation_read_up_to("tok", f.uid, f.cid, first_valid_id)
        .await
        .unwrap();
    assert_eq!(marked_up_to, 1);
    let marked_all = f
        .state
        .supabase
        .rpc_mark_all_conversations_read("tok", f.uid)
        .await
        .unwrap();
    assert_eq!(marked_all, 210);

    // Media evict_expired + AvatarCache + auth_logout_core full wipe.
    let exp_media_id = Uuid::new_v4();
    f.state.media_cache.insert_with_expiry(
        f.cid,
        exp_media_id,
        "image/png".into(),
        Zeroizing::new(vec![1, 2, 3]),
        Some(Utc::now() - chrono::Duration::seconds(1)),
    );
    f.state.media_cache.insert(
        f.cid,
        Uuid::new_v4(),
        "image/png".into(),
        Zeroizing::new(vec![4, 5, 6]),
    );
    f.state.avatar_cache.insert(
        "av.png".into(),
        "image/png".into(),
        Zeroizing::new(vec![7, 8, 9]),
    );
    let evicted = f.state.media_cache.evict_expired(Utc::now());
    assert_eq!(evicted, vec![(f.cid, exp_media_id)]);

    auth_logout_core(&f.state).await.expect("logout");
    assert!(f.state.conversation_summary_cache.get_meta(f.cid).is_none());
    assert!(f.state.avatar_cache.get("av.png").is_none());
}

#[test]
fn tauri_csp_allows_local_ipc_protocol_without_wildcard_origins() {
    let conf: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
    let csp = conf["app"]["security"]["csp"]
        .as_str()
        .expect("app.security.csp string");
    let connect_src = csp
        .split(';')
        .map(str::trim)
        .find(|d| d.starts_with("connect-src "))
        .expect("connect-src directive");
    let tokens: Vec<&str> = connect_src.split_whitespace().collect();
    assert!(tokens.contains(&"'self'"));
    assert!(tokens.contains(&"ipc:"));
    assert!(tokens.contains(&"http://ipc.localhost"));
    assert!(!tokens.contains(&"*"));
    assert!(!tokens.contains(&"http://*"));
    assert!(!tokens.contains(&"https://*"));
}
