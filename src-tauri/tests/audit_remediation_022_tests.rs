use std::collections::{HashMap, HashSet};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{Duration, Utc};
use private_talk_lib::commands::auth::{auth_register_core, RegisterArgs};
use private_talk_lib::commands::contacts::{
    contact_add_by_username_core, contact_respond_request_core,
};
use private_talk_lib::commands::conversations::{
    conversation_create_group_core, conversation_mark_all_read_core,
    conversation_open_note_to_self_core, conversation_start_direct_core,
};
use private_talk_lib::commands::messages::search::search_messages_core;
use private_talk_lib::commands::messages::{
    aggregate_poll_rows, extract_first_http_url, fetch_and_decrypt_single_message_with_digest,
    is_forbidden_ip, message_edit_core, message_list_core, message_mark_seen_core,
    message_remove_batch_core, message_remove_core, message_send_core,
    message_send_with_preview_core, parse_html_link_preview, to_link_preview_dto,
    PastedAttachmentInput,
};
use private_talk_lib::commands::outbox::{
    outbox_enqueue_batch_core, outbox_enqueue_full_core, outbox_flush_headless, outbox_retry_core,
};
use private_talk_lib::commands::spoiler::mask_spoilers;
use private_talk_lib::commands::{
    compute_total_unread, preferences_update_extended_core, AppState, LinkPreviewDto, MessageDto,
    OutboxBatchItemInput, PreferencesUpdatePatch,
};
use private_talk_lib::crypto::aead::{
    decrypt_media_attachment, encrypt_and_sign_message, encrypt_and_sign_poll_vote,
    encrypt_media_attachment, sign_poll_close, AttachmentMetadata, DecryptionStatus,
    EncryptedMessageEnvelope, EncryptedPollVoteEnvelope, PollDefinitionEnvelope,
};
use private_talk_lib::crypto::keys::IdentityKeyPair;
use private_talk_lib::platform::clipboard::{
    generate_image_thumbnail_data_url, validate_wic_dimensions,
};
use private_talk_lib::platform::dpapi::{
    epoch_cache_key, AvailabilityStatus, DpapiProtectedSession, LocalReadWatermark, OutboxStatus,
};
use private_talk_lib::state::media_cache::{MediaDescriptor, StagedPasteEntry};
use private_talk_lib::state::search_index::SearchIndex;
use private_talk_lib::state::ConversationMeta;
use private_talk_lib::supabase::{
    PollClosureRow, PollVoteRow, ProfileRow, SupabaseClient, SupabaseConfig, SupabaseError,
};
use private_talk_lib::updater::{HttpUpdateFeedTransport, UpdateFeedTransport};
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;
use zeroize::Zeroizing;

fn make_test_jwt(exp: i64) -> String {
    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(format!(r#"{{"sub":"test","exp":{exp}}}"#));
    format!("{header}.{payload}.sig")
}

async fn setup_note_to_self(username: &str) -> (tempfile::TempDir, AppState, Uuid, String) {
    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), supabase);
    auth_register_core(
        &state,
        RegisterArgs {
            username: username.into(),
            password: "strong-password-1".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("register alice");
    let note = conversation_open_note_to_self_core(&state)
        .await
        .expect("open note-to-self");
    let cid = Uuid::parse_str(&note.id).expect("cid uuid");
    (dir, state, cid, note.id)
}

fn seed_media_caches(state: &AppState, cid: Uuid, mid: Uuid) {
    state
        .media_cache
        .insert(cid, mid, "image/png".into(), vec![1u8, 2, 3]);
    state.media_descriptor_cache.insert(
        cid,
        mid,
        MediaDescriptor {
            epoch: 1,
            media_object_path: format!("{cid}/{mid}.enc"),
            attachment: AttachmentMetadata {
                mime_type: "image/png".into(),
                file_name: "pic.png".into(),
                size_bytes: 3,
                media_nonce: "AAAAAAAAAAAAAAAA".into(),
                media_sha256: "00".repeat(32),
                is_spoiler: false,
                width: Some(1),
                height: Some(1),
            },
            expires_at: None,
        },
    );
}

fn make_preview_dto(url: &str) -> LinkPreviewDto {
    let meta = parse_html_link_preview(url, b"<html><head><title>Secret</title></head></html>")
        .expect("preview metadata");
    to_link_preview_dto(meta)
}

#[tokio::test]
async fn remote_remove_expire_and_tamper_evict_message_from_search_index() {
    let (_dir, state, cid, cid_str) = setup_note_to_self("alice_evict_022").await;

    // 1. Removed message must be evicted from SearchIndex and media caches.
    let removed_dto = message_send_with_preview_core(
        &state,
        &cid_str,
        Some("needle-secret-token".into()),
        None,
        None,
        None,
        None,
    )
    .await
    .expect("send removable message");
    let removed_mid = Uuid::parse_str(&removed_dto.id).expect("removed mid");
    let hits = search_messages_core(&state, "needle-secret-token", Some(&cid_str), 10)
        .await
        .expect("search before remove");
    assert_eq!(hits.total_matches, 1);

    seed_media_caches(&state, cid, removed_mid);
    {
        let mut store = state.supabase.local_store.lock().expect("store");
        let row = store
            .messages
            .iter_mut()
            .find(|r| r.id == removed_mid)
            .expect("removed row");
        row.is_removed = true;
        row.removed_at = Some(Utc::now());
    }
    let (hydrated_removed, _) =
        fetch_and_decrypt_single_message_with_digest(&state, cid, removed_mid, false)
            .await
            .expect("hydrate removed");
    assert_eq!(hydrated_removed.status, DecryptionStatus::Removed);
    let hits_after_remove = search_messages_core(&state, "needle-secret-token", Some(&cid_str), 10)
        .await
        .expect("search after remove");
    assert_eq!(hits_after_remove.total_matches, 0);
    assert!(state.media_cache.get(cid, removed_mid).is_none());
    assert!(state.media_descriptor_cache.get(cid, removed_mid).is_none());

    // 2. Tampered ciphertext must evict SearchIndex, media_cache, and media_descriptor_cache.
    let tamper_dto = message_send_with_preview_core(
        &state,
        &cid_str,
        Some("needle-tamper-token".into()),
        None,
        None,
        None,
        None,
    )
    .await
    .expect("send tamper message");
    let tamper_mid = Uuid::parse_str(&tamper_dto.id).expect("tamper mid");
    let hits = search_messages_core(&state, "needle-tamper-token", Some(&cid_str), 10)
        .await
        .expect("search before tamper");
    assert_eq!(hits.total_matches, 1);

    seed_media_caches(&state, cid, tamper_mid);
    {
        let mut store = state.supabase.local_store.lock().expect("store");
        let row = store
            .messages
            .iter_mut()
            .find(|r| r.id == tamper_mid)
            .expect("tamper row");
        let ct = row.ciphertext.as_mut().expect("ciphertext");
        ct[0] ^= 0xff;
    }
    let (hydrated_tamper, _) =
        fetch_and_decrypt_single_message_with_digest(&state, cid, tamper_mid, false)
            .await
            .expect("hydrate tamper");
    assert_eq!(hydrated_tamper.status, DecryptionStatus::VerificationFailed);
    let hits_after_tamper = search_messages_core(&state, "needle-tamper-token", Some(&cid_str), 10)
        .await
        .expect("search after tamper");
    assert_eq!(hits_after_tamper.total_matches, 0);
    assert!(state.media_cache.get(cid, tamper_mid).is_none());
    assert!(state.media_descriptor_cache.get(cid, tamper_mid).is_none());

    // 3. Expired message returned by remote endpoint must evict SearchIndex and media caches.
    // LocalLoopbackStore::get_message filters already-expired rows, so serve the expired row over
    // a loopback mock HTTP endpoint to exercise decrypt_message_row_with_context's Expired branch.
    let exp_dir = tempdir().expect("exp tempdir");
    let exp_cid = Uuid::new_v4();
    let exp_mid = Uuid::new_v4();
    let exp_uid = Uuid::new_v4();
    let exp_keys = IdentityKeyPair::generate();
    let expired_at = (Utc::now() - Duration::seconds(5)).to_rfc3339();
    let created_at = (Utc::now() - Duration::seconds(60)).to_rfc3339();
    let exp_body = format!(
        r#"[{{"id":"{exp_mid}","conversation_id":"{exp_cid}","sender_id":"{exp_uid}","epoch":1,"nonce":null,"ciphertext":null,"signature":null,"media_object_path":null,"is_edited":false,"edited_at":null,"is_removed":false,"removed_at":null,"expires_at":"{expired_at}","created_at":"{created_at}"}}]"#
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let addr = listener.local_addr().expect("mock addr");
    let server = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{exp_body}",
                exp_body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });
    let exp_supabase = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".into(),
    }));
    let exp_state = AppState::new_for_test(exp_dir.path().join("exp.dpapi"), exp_supabase);
    *exp_state.session.lock().expect("exp session") = Some(DpapiProtectedSession {
        user_id: exp_uid,
        username: "alice_exp".into(),
        display_name: "Alice".into(),
        avatar_path: None,
        supabase_access_token: make_test_jwt((Utc::now() + Duration::hours(1)).timestamp()),
        supabase_refresh_token: "refresh".into(),
        x25519_private_key: exp_keys.x25519_private,
        ed25519_private_key: exp_keys.ed25519_private,
        cached_epoch_keys: HashMap::new(),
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
    exp_state.profile_cache.insert(ProfileRow {
        id: exp_uid,
        username: "alice_exp".into(),
        display_name: "Alice".into(),
        avatar_path: None,
        public_enc_key: exp_keys.x25519_public.to_vec(),
        public_sign_key: exp_keys.ed25519_public.to_vec(),
        share_last_active: true,
        last_active_at: None,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    });
    exp_state.search_index.upsert_dto(&MessageDto {
        id: exp_mid.to_string(),
        conversation_id: exp_cid.to_string(),
        sender_id: exp_uid.to_string(),
        sender_username: "alice_exp".into(),
        sender_display_name: "Alice".into(),
        sender_avatar_url: None,
        epoch: 1,
        status: DecryptionStatus::Verified,
        text: Some("needle-expire-token".into()),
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
    });
    assert_eq!(
        exp_state
            .search_index
            .search("needle-expire-token", Some(exp_cid), 10)
            .1,
        1
    );
    seed_media_caches(&exp_state, exp_cid, exp_mid);
    let (hydrated_expire, _) =
        fetch_and_decrypt_single_message_with_digest(&exp_state, exp_cid, exp_mid, true)
            .await
            .expect("hydrate expire");
    let _ = server.await;
    assert_eq!(hydrated_expire.status, DecryptionStatus::Expired);
    assert_eq!(
        exp_state
            .search_index
            .search("needle-expire-token", Some(exp_cid), 10)
            .1,
        0
    );
    assert_eq!(exp_state.search_index.entry_count(), 0);
    assert!(exp_state.media_cache.get(exp_cid, exp_mid).is_none());
    assert!(exp_state
        .media_descriptor_cache
        .get(exp_cid, exp_mid)
        .is_none());
}

#[test]
fn search_index_does_not_reveal_spoiler_text_via_query() {
    let index = SearchIndex::new();
    let cid = Uuid::new_v4();
    let mid = Uuid::new_v4();
    let sid = Uuid::new_v4();
    let dto = MessageDto {
        id: mid.to_string(),
        conversation_id: cid.to_string(),
        sender_id: sid.to_string(),
        sender_username: "alice".into(),
        sender_display_name: "Alice".into(),
        sender_avatar_url: None,
        epoch: 1,
        status: DecryptionStatus::Verified,
        text: Some("visible ||hiddenword||".into()),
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

    index.upsert_dto(&dto);
    assert_eq!(index.search("hiddenword", Some(cid), 10).1, 0);
    assert_eq!(index.search("visible", Some(cid), 10).1, 1);
}

#[tokio::test]
async fn message_edit_and_send_ignore_urls_inside_spoilers_for_link_preview() {
    assert!(extract_first_http_url(&mask_spoilers("check ||https://secret.example/a||")).is_none());

    let (_dir, state, _cid, cid_str) = setup_note_to_self("alice_spoiler_lp_022").await;
    {
        let mut prefs = state.preferences.lock().expect("prefs");
        prefs.generate_link_previews = false;
    }

    let url = "https://secret.example/a";
    let sent_spoiler = message_send_with_preview_core(
        &state,
        &cid_str,
        Some(format!("||{url}||")),
        None,
        None,
        None,
        Some(make_preview_dto(url)),
    )
    .await
    .expect("send spoiler url");
    assert!(sent_spoiler.link_preview.is_none());

    let sent_plain = message_send_with_preview_core(
        &state,
        &cid_str,
        Some(format!("See {url}")),
        None,
        None,
        None,
        Some(make_preview_dto(url)),
    )
    .await
    .expect("send plain url");
    assert_eq!(
        sent_plain.link_preview.as_ref().map(|lp| lp.url.as_str()),
        Some(url)
    );

    let edited_tight = message_edit_core(&state, &sent_plain.id, &format!("||{url}||"))
        .await
        .expect("edit to tight spoiler");
    assert!(edited_tight.link_preview.is_none());

    let sent_plain_two = message_send_with_preview_core(
        &state,
        &cid_str,
        Some(format!("See {url}")),
        None,
        None,
        None,
        Some(make_preview_dto(url)),
    )
    .await
    .expect("send second plain url");
    let edited_multi_token =
        message_edit_core(&state, &sent_plain_two.id, &format!("||foo {url} bar||"))
            .await
            .expect("edit to multi-token spoiler");
    assert!(edited_multi_token.link_preview.is_none());
}

#[test]
fn aggregate_poll_rows_deduplicates_replayed_single_choice_votes_per_user() {
    let cid = Uuid::new_v4();
    let mid = Uuid::new_v4();
    let creator_id = Uuid::new_v4();
    let voter_id = Uuid::new_v4();
    let late_voter_id = Uuid::new_v4();
    let creator_keys = IdentityKeyPair::generate();
    let voter_keys = IdentityKeyPair::generate();
    let late_voter_keys = IdentityKeyPair::generate();
    let epoch_key = [42u8; 32];
    let mut epoch_keys = HashMap::new();
    epoch_keys.insert(1, epoch_key);

    let now = Utc::now();
    let mut profiles = HashMap::new();
    for (id, uname, name, keys) in [
        (creator_id, "creator", "Creator", &creator_keys),
        (voter_id, "voter", "Voter", &voter_keys),
        (late_voter_id, "late", "Late", &late_voter_keys),
    ] {
        profiles.insert(
            id,
            ProfileRow {
                id,
                username: uname.into(),
                display_name: name.into(),
                avatar_path: None,
                public_enc_key: keys.x25519_public.to_vec(),
                public_sign_key: keys.ed25519_public.to_vec(),
                share_last_active: true,
                last_active_at: None,
                created_at: now,
                updated_at: now,
            },
        );
    }

    let active_members: HashSet<Uuid> = [creator_id, voter_id, late_voter_id].into_iter().collect();
    let def = PollDefinitionEnvelope {
        question: "Pick one".into(),
        options: vec!["Option A".into(), "Option B".into()],
        allow_multiple: false,
    };
    let poll_defs = vec![(mid, creator_id, def)];

    let t1 = now - Duration::seconds(30);
    let t2 = now - Duration::seconds(20);
    let t_close_early = now - Duration::seconds(15);
    let t_mid = now - Duration::seconds(10);
    let t_close_late = now - Duration::seconds(5);

    let enc_v1 = encrypt_and_sign_poll_vote(
        cid,
        mid,
        voter_id,
        1,
        &epoch_key,
        &voter_keys.ed25519_private,
        &EncryptedPollVoteEnvelope {
            option_indices: vec![0],
        },
        2,
        false,
    )
    .expect("enc v1");
    let enc_v2 = encrypt_and_sign_poll_vote(
        cid,
        mid,
        voter_id,
        1,
        &epoch_key,
        &voter_keys.ed25519_private,
        &EncryptedPollVoteEnvelope {
            option_indices: vec![1],
        },
        2,
        false,
    )
    .expect("enc v2");
    let enc_late = encrypt_and_sign_poll_vote(
        cid,
        mid,
        late_voter_id,
        1,
        &epoch_key,
        &late_voter_keys.ed25519_private,
        &EncryptedPollVoteEnvelope {
            option_indices: vec![0],
        },
        2,
        false,
    )
    .expect("enc late");

    let vote_t1 = PollVoteRow {
        conversation_id: cid,
        message_id: mid,
        user_id: voter_id,
        epoch: 1,
        nonce: enc_v1.nonce.to_vec(),
        ciphertext: enc_v1.ciphertext,
        signature: enc_v1.signature.to_vec(),
        updated_at: t1,
    };
    let vote_t2 = PollVoteRow {
        conversation_id: cid,
        message_id: mid,
        user_id: voter_id,
        epoch: 1,
        nonce: enc_v2.nonce.to_vec(),
        ciphertext: enc_v2.ciphertext,
        signature: enc_v2.signature.to_vec(),
        updated_at: t2,
    };
    let vote_late = PollVoteRow {
        conversation_id: cid,
        message_id: mid,
        user_id: late_voter_id,
        epoch: 1,
        nonce: enc_late.nonce.to_vec(),
        ciphertext: enc_late.ciphertext,
        signature: enc_late.signature.to_vec(),
        updated_at: t_mid,
    };

    let close_sig = sign_poll_close(cid, mid, creator_id, 1, &creator_keys.ed25519_private);
    let closures = vec![
        PollClosureRow {
            conversation_id: cid,
            message_id: mid,
            closed_by: creator_id,
            epoch: 1,
            signature: close_sig.to_vec(),
            closed_at: t_close_late,
        },
        PollClosureRow {
            conversation_id: cid,
            message_id: mid,
            closed_by: creator_id,
            epoch: 1,
            signature: close_sig.to_vec(),
            closed_at: t_close_early,
        },
    ];

    // Forward order [t1, t2] and reverse order [t2, t1] must both keep only t2 (option 1),
    // and earliest closure must exclude vote_late (t_mid > t_close_early).
    for votes in [
        vec![vote_t1.clone(), vote_t2.clone(), vote_late.clone()],
        vec![vote_t2, vote_t1, vote_late],
    ] {
        let out = aggregate_poll_rows(
            cid,
            creator_id,
            true,
            Some(creator_id),
            &active_members,
            &poll_defs,
            &votes,
            &closures,
            &profiles,
            &epoch_keys,
        );
        let state = out.get(&mid).expect("poll state");
        assert_eq!(state.options[0].vote_count, 0);
        assert_eq!(state.options[1].vote_count, 1);
        assert_eq!(state.total_voters, 1);
        assert_eq!(state.closed_at, Some(t_close_early));
    }
}

#[tokio::test]
async fn message_remove_batch_cleans_up_committed_rows_when_one_was_already_removed() {
    let (_dir, state, cid, cid_str) = setup_note_to_self("alice_batch_022").await;
    let tiny_png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    let m1 = message_send_core(
        &state,
        &cid_str,
        Some("batch-m1-token".into()),
        None,
        None,
        Some(PastedAttachmentInput {
            file_name: "m1.png".into(),
            mime_type: "image/png".into(),
            bytes_base64: tiny_png_b64.into(),
        }),
    )
    .await
    .expect("send m1");
    let m2 = message_send_core(
        &state,
        &cid_str,
        Some("batch-m2-token".into()),
        None,
        None,
        Some(PastedAttachmentInput {
            file_name: "m2.png".into(),
            mime_type: "image/png".into(),
            bytes_base64: tiny_png_b64.into(),
        }),
    )
    .await
    .expect("send m2");

    let m2_mid = Uuid::parse_str(&m2.id).expect("m2 uuid");
    let m2_blob_path = format!("{cid}/{m2_mid}.enc");
    assert!(state
        .supabase
        .local_store
        .lock()
        .expect("store")
        .chat_media
        .contains_key(&m2_blob_path));
    seed_media_caches(&state, cid, m2_mid);

    message_remove_core(&state, &m1.id)
        .await
        .expect("remove m1 first");

    let res = message_remove_batch_core(&state, &cid_str, vec![m1.id.clone(), m2.id.clone()])
        .await
        .expect("batch remove cleans up committed m2 even though m1 was already removed");

    assert_eq!(res.removed_ids, vec![m2.id.clone()]);
    assert_eq!(res.updated_messages.len(), 1);
    assert_eq!(res.updated_messages[0].id, m2.id);
    assert!(res.updated_messages[0].is_removed);
    assert!(!state
        .supabase
        .local_store
        .lock()
        .expect("store")
        .chat_media
        .contains_key(&m2_blob_path));
    let hits = search_messages_core(&state, "batch-m2-token", Some(&cid_str), 10)
        .await
        .expect("search m2 after batch remove");
    assert_eq!(hits.total_matches, 0);
    assert!(state.media_cache.get(cid, m2_mid).is_none());
    assert!(state.media_descriptor_cache.get(cid, m2_mid).is_none());

    // When every requested message was already removed, batch remove fails closed with FORBIDDEN.
    let err = message_remove_batch_core(&state, &cid_str, vec![m1.id, m2.id])
        .await
        .expect_err("all already removed returns FORBIDDEN");
    assert_eq!(err.code, "FORBIDDEN");
}

#[tokio::test]
async fn message_mark_seen_returns_true_when_local_watermark_advances_with_receipts_off() {
    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();

    let alice = AppState::new_for_test(dir.path().join("alice.dpapi"), supabase.clone());
    let alice_prof = auth_register_core(
        &alice,
        RegisterArgs {
            username: "alice_wm_022".into(),
            password: "strong-password-1".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("register alice");

    let bob = AppState::new_for_test(dir.path().join("bob.dpapi"), supabase.clone());
    let bob_prof = auth_register_core(
        &bob,
        RegisterArgs {
            username: "bob_wm_022".into(),
            password: "strong-password-1".into(),
            display_name: "Bob".into(),
        },
    )
    .await
    .expect("register bob");

    contact_add_by_username_core(&alice, "bob_wm_022")
        .await
        .expect("add bob");
    contact_respond_request_core(&bob, &alice_prof.id, true)
        .await
        .expect("accept alice");
    let conv = conversation_start_direct_core(&alice, &bob_prof.id)
        .await
        .expect("start dm");

    preferences_update_extended_core(
        &alice,
        PreferencesUpdatePatch {
            send_read_receipts: Some(false),
            ..Default::default()
        },
    )
    .await
    .expect("disable read receipts");

    let peer_msg = message_send_core(&bob, &conv.id, Some("hi alice".into()), None, None, None)
        .await
        .expect("bob sends msg");

    let first = message_mark_seen_core(&alice, &conv.id, &peer_msg.id)
        .await
        .expect("first mark seen");
    assert!(first, "advancing local watermark must return Ok(true)");

    let duplicate = message_mark_seen_core(&alice, &conv.id, &peer_msg.id)
        .await
        .expect("duplicate mark seen");
    assert!(!duplicate, "duplicate mark seen must return Ok(false)");
    assert!(supabase.local_store.lock().expect("store").reads.is_empty());
}

#[test]
fn decrypt_media_attachment_rejects_mismatched_size_or_spoofed_image_magic() {
    use base64::engine::general_purpose::STANDARD as B64;

    let cid = Uuid::new_v4();
    let mid = Uuid::new_v4();
    let epoch_key = [7u8; 32];
    let tiny_png = B64
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        .expect("decode tiny png");

    // Spoofed magic bytes claiming image/png with exact length -> VerificationFailed
    let spoof_plain = b"not a png";
    let spoof_enc =
        encrypt_media_attachment(cid, mid, 1, &epoch_key, spoof_plain).expect("encrypt spoof");
    let spoof_meta = AttachmentMetadata {
        mime_type: "image/png".into(),
        file_name: "spoof.png".into(),
        size_bytes: spoof_plain.len() as u64,
        media_nonce: B64.encode(spoof_enc.media_nonce),
        media_sha256: B64.encode(spoof_enc.media_sha256),
        is_spoiler: false,
        width: None,
        height: None,
    };
    assert_eq!(
        decrypt_media_attachment(cid, mid, 1, &epoch_key, &spoof_meta, &spoof_enc.ciphertext),
        Err(DecryptionStatus::VerificationFailed)
    );

    // Valid PNG with mismatched size_bytes -> VerificationFailed
    let png_enc =
        encrypt_media_attachment(cid, mid, 1, &epoch_key, &tiny_png).expect("encrypt valid png");
    let wrong_size_meta = AttachmentMetadata {
        mime_type: "image/png".into(),
        file_name: "pic.png".into(),
        size_bytes: 9999,
        media_nonce: B64.encode(png_enc.media_nonce),
        media_sha256: B64.encode(png_enc.media_sha256),
        is_spoiler: false,
        width: None,
        height: None,
    };
    assert_eq!(
        decrypt_media_attachment(cid, mid, 1, &epoch_key, &wrong_size_meta, &png_enc.ciphertext),
        Err(DecryptionStatus::VerificationFailed)
    );

    // Valid PNG with exact size_bytes -> Ok
    let ok_meta = AttachmentMetadata {
        size_bytes: tiny_png.len() as u64,
        ..wrong_size_meta
    };
    let decrypted = decrypt_media_attachment(cid, mid, 1, &epoch_key, &ok_meta, &png_enc.ciphertext)
        .expect("valid png decrypts");
    assert_eq!(&*decrypted, tiny_png.as_slice());
}

#[test]
fn link_preview_forbids_nat64_6to4_teredo_sitelocal_ipv6() {
    for raw in [
        "64:ff9b::127.0.0.1",
        "2002:7f00:0001::1",
        "2001::1",
        "fec0::1",
        "::127.0.0.1",
    ] {
        let ip = raw.parse().expect("parse ipv6");
        assert!(is_forbidden_ip(ip), "expected {raw} to be forbidden");
    }
    assert!(!is_forbidden_ip("2606:4700:4700::1111".parse().expect("parse public ipv6")));
}

#[tokio::test]
async fn storage_download_rejects_oversized_avatar_and_chat_media_stream() {
    use std::sync::Arc;
    use tokio::sync::Notify;

    let avatar_cap: usize = 5 * 1024 * 1024;
    let chat_media_cap: usize = 50 * 1024 * 1024 + 65_536;

    // 1. avatars chunked stream exceeding 5 MiB by 1 byte
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut req_buf = [0u8; 4096];
            let _ = sock.read(&mut req_buf).await;
            let hdr = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            if sock.write_all(hdr.as_bytes()).await.is_err() {
                return;
            }
            let chunk = vec![0x41u8; 64 * 1024];
            let mut remaining = avatar_cap + 1;
            while remaining > 0 {
                let n = remaining.min(chunk.len());
                let size_line = format!("{n:x}\r\n");
                if sock.write_all(size_line.as_bytes()).await.is_err()
                    || sock.write_all(&chunk[..n]).await.is_err()
                    || sock.write_all(b"\r\n").await.is_err()
                {
                    return;
                }
                remaining -= n;
            }
            let _ = sock.write_all(b"0\r\n\r\n").await;
        }
    });
    let client = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".into(),
    }));
    let res = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        client.download_storage_object("tok", "avatars", "user/avatar.png"),
    )
    .await
    .expect("avatars chunked download did not hang");
    assert!(res.is_err(), "oversized avatars chunked stream must fail");
    let _ = server.await;

    // 2. avatars Content-Length > 5 MiB rejected upfront before body finishes
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let stop = Arc::new(Notify::new());
    let stop_srv = stop.clone();
    let server = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut req_buf = [0u8; 4096];
            let _ = sock.read(&mut req_buf).await;
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                avatar_cap + 1
            );
            let _ = sock.write_all(hdr.as_bytes()).await;
            stop_srv.notified().await;
        }
    });
    let client = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".into(),
    }));
    let res = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.download_storage_object("tok", "avatars", "user/avatar.png"),
    )
    .await;
    stop.notify_one();
    let _ = server.await;
    assert!(
        matches!(res, Ok(Err(_))),
        "oversized avatars Content-Length must fail upfront, got {res:?}"
    );

    // 3. chat-media Content-Length > 50 MiB + 64 KiB rejected upfront
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let stop = Arc::new(Notify::new());
    let stop_srv = stop.clone();
    let server = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut req_buf = [0u8; 4096];
            let _ = sock.read(&mut req_buf).await;
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                chat_media_cap + 1
            );
            let _ = sock.write_all(hdr.as_bytes()).await;
            stop_srv.notified().await;
        }
    });
    let client = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".into(),
    }));
    let res = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.download_storage_object("tok", "chat-media", "cid/mid.enc"),
    )
    .await;
    stop.notify_one();
    let _ = server.await;
    assert!(
        matches!(res, Ok(Err(_))),
        "oversized chat-media Content-Length must fail upfront, got {res:?}"
    );

    // 4. chat-media chunked stream exceeding cap by 1 byte
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut req_buf = [0u8; 4096];
            let _ = sock.read(&mut req_buf).await;
            let hdr = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            if sock.write_all(hdr.as_bytes()).await.is_err() {
                return;
            }
            let chunk = vec![0x42u8; 64 * 1024];
            let mut remaining = chat_media_cap + 1;
            while remaining > 0 {
                let n = remaining.min(chunk.len());
                let size_line = format!("{n:x}\r\n");
                if sock.write_all(size_line.as_bytes()).await.is_err()
                    || sock.write_all(&chunk[..n]).await.is_err()
                    || sock.write_all(b"\r\n").await.is_err()
                {
                    return;
                }
                remaining -= n;
            }
            let _ = sock.write_all(b"0\r\n\r\n").await;
        }
    });
    let client = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".into(),
    }));
    let res = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        client.download_storage_object("tok", "chat-media", "cid/mid.enc"),
    )
    .await
    .expect("chat-media chunked download did not hang");
    assert!(res.is_err(), "oversized chat-media chunked stream must fail");
    let _ = server.await;
}

#[tokio::test]
async fn updater_fetch_manifest_rejects_oversized_stream_incrementally() {
    use std::sync::Arc;
    use tokio::sync::Notify;

    let transport = HttpUpdateFeedTransport::new();

    // 1. Content-Length: 300 KiB rejected upfront without waiting for body bytes.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let stop = Arc::new(Notify::new());
    let stop_srv = stop.clone();
    let server = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut req_buf = [0u8; 4096];
            let _ = sock.read(&mut req_buf).await;
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                300 * 1024
            );
            let _ = sock.write_all(hdr.as_bytes()).await;
            stop_srv.notified().await;
        }
    });
    let url = format!("http://{addr}/latest.json");
    let res = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        transport.fetch_manifest(&url),
    )
    .await;
    stop.notify_one();
    let _ = server.await;
    let err = res
        .expect("must reject upfront without waiting for body")
        .expect_err("must reject 300 KiB manifest");
    assert_eq!(err.code, "UPDATE_MANIFEST_INVALID");

    // 2. Chunked stream sending 300 KiB without EOF must reject incrementally inside chunk loop.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let stop = Arc::new(Notify::new());
    let stop_srv = stop.clone();
    let server = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut req_buf = [0u8; 4096];
            let _ = sock.read(&mut req_buf).await;
            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            if sock.write_all(hdr.as_bytes()).await.is_err() {
                return;
            }
            let chunk = vec![b'a'; 16 * 1024];
            let mut remaining = 300 * 1024usize;
            while remaining > 0 {
                let n = remaining.min(chunk.len());
                let size_line = format!("{n:x}\r\n");
                if sock.write_all(size_line.as_bytes()).await.is_err()
                    || sock.write_all(&chunk[..n]).await.is_err()
                    || sock.write_all(b"\r\n").await.is_err()
                {
                    return;
                }
                remaining -= n;
            }
            stop_srv.notified().await;
        }
    });
    let url = format!("http://{addr}/latest.json");
    let res = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        transport.fetch_manifest(&url),
    )
    .await;
    stop.notify_one();
    let _ = server.await;
    let err = res
        .expect("must reject incrementally before EOF")
        .expect_err("must reject 300 KiB chunked manifest");
    assert_eq!(err.code, "UPDATE_MANIFEST_INVALID");
}

#[test]
fn clipboard_wic_dimension_cap_and_thumbnail_exact_stream_size() {
    assert!(validate_wic_dimensions(25_000, 25_000).is_err());
    assert!(validate_wic_dimensions(4096, 4096).is_ok());

    #[cfg(windows)]
    {
        use base64::engine::general_purpose::STANDARD as B64;

        let tiny_png = B64
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
            .expect("decode tiny png");
        let data_url = generate_image_thumbnail_data_url(&tiny_png, 64).expect("thumbnail");
        let b64 = data_url
            .strip_prefix("data:image/png;base64,")
            .expect("png data url prefix");
        let decoded = B64.decode(b64).expect("decode thumbnail png");
        assert!(decoded.len() >= 8 + 12, "valid PNG length");
        assert_eq!(&decoded[..8], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);

        let mut offset = 8usize;
        let mut saw_iend = false;
        while offset + 12 <= decoded.len() {
            let chunk_len = u32::from_be_bytes(
                decoded[offset..offset + 4].try_into().expect("chunk len"),
            ) as usize;
            let chunk_type = &decoded[offset + 4..offset + 8];
            let next = offset + 8 + chunk_len + 4;
            assert!(next <= decoded.len(), "truncated PNG chunk");
            offset = next;
            if chunk_type == b"IEND" {
                assert_eq!(chunk_len, 0, "IEND chunk must be empty");
                saw_iend = true;
                break;
            }
        }
        assert!(saw_iend, "PNG must contain IEND chunk");
        assert_eq!(
            offset,
            decoded.len(),
            "PNG bytes must end immediately after IEND + 4-byte CRC with zero trailing padding"
        );
    }
}

#[tokio::test]
async fn outbox_enqueue_validation_failure_preserves_staged_paste_and_leaks_no_blob() {
    use base64::engine::general_purpose::STANDARD as B64;

    let (_dir, state, _cid, cid_str) = setup_note_to_self("alice_outbox_atomic_022").await;
    let tiny_png = B64
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        .expect("decode tiny png");

    // 1. Validation failure after paste lookup (spoiler flag on non-inline MIME) preserves staged paste and leaks no blob.
    let pdf_pid = state
        .staged_paste_cache
        .insert(StagedPasteEntry {
            file_name: "doc.pdf".into(),
            mime_type: "application/pdf".into(),
            bytes: Zeroizing::new(b"%PDF-1.4\n".to_vec()),
            width: None,
            height: None,
        })
        .expect("stage pdf");
    let err = outbox_enqueue_full_core(
        &state,
        &cid_str,
        None,
        None,
        None,
        None,
        Some(pdf_pid.to_string()),
        None,
        None,
        true,
        None,
        None,
    )
    .await
    .expect_err("spoiler on pdf must fail");
    assert_eq!(err.code, "VALIDATION_ERROR");
    assert!(
        state.staged_paste_cache.get(pdf_pid).is_some(),
        "staged pdf paste must remain cached after validation failure"
    );
    assert!(
        state.outbox_pasted_blobs.lock().expect("blobs").is_empty(),
        "no pasted blob may be leaked on validation failure"
    );

    // 2. Aggregate 150 MB limit failure on a staged PNG preserves staged paste and adds no blob.
    let png_pid = state
        .staged_paste_cache
        .insert(StagedPasteEntry {
            file_name: "pic.png".into(),
            mime_type: "image/png".into(),
            bytes: Zeroizing::new(tiny_png),
            width: Some(1),
            height: Some(1),
        })
        .expect("stage png");
    let sentinel_id = Uuid::new_v4();
    state.outbox_pasted_blobs.lock().expect("blobs").insert(
        sentinel_id,
        (
            "sentinel.bin".into(),
            "application/octet-stream".into(),
            Zeroizing::new(vec![0u8; 150 * 1024 * 1024]),
        ),
    );
    let err = outbox_enqueue_full_core(
        &state,
        &cid_str,
        None,
        None,
        None,
        None,
        Some(png_pid.to_string()),
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .expect_err("exceeding 150 MB aggregate limit must fail");
    assert_eq!(err.code, "FILE_TOO_LARGE");
    assert!(
        state.staged_paste_cache.get(png_pid).is_some(),
        "staged png paste must remain cached after aggregate limit rejection"
    );
    {
        let mut blobs = state.outbox_pasted_blobs.lock().expect("blobs");
        assert_eq!(blobs.len(), 1, "only sentinel blob may exist");
        blobs.remove(&sentinel_id);
        assert!(blobs.is_empty());
    }
}

#[tokio::test]
async fn outbox_failed_item_persists_immediately_and_allows_retry() {
    let (dir, state, _cid, cid_str) = setup_note_to_self("alice_outbox_retry_022").await;
    let file_path = dir.path().join("gone.txt");
    std::fs::write(&file_path, b"hello outbox").expect("write temp attachment");

    let queued = outbox_enqueue_full_core(
        &state,
        &cid_str,
        Some("with attachment".into()),
        Some(file_path.to_string_lossy().into_owned()),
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
    .expect("enqueue disk attachment");
    std::fs::remove_file(&file_path).expect("remove attachment before flush");

    outbox_flush_headless(&state).await.expect("flush headless");

    let client_uuid = Uuid::parse_str(&queued.client_id).expect("client uuid");
    {
        let sess = state.active_session().expect("session");
        let entry = sess
            .outbox
            .iter()
            .find(|e| e.client_id == client_uuid)
            .expect("failed entry persisted");
        assert_eq!(entry.status, OutboxStatus::Failed);
        assert!(entry.error_message.is_some());
        assert_eq!(entry.retry_count, 1);
    }

    let retried = outbox_retry_core(&state, &queued.client_id)
        .await
        .expect("retry failed outbox item");
    assert_eq!(retried.status, OutboxStatus::Queued);
    assert!(retried.error_message.is_none());

    let sess = state.active_session().expect("session after retry");
    let entry = sess
        .outbox
        .iter()
        .find(|e| e.client_id == client_uuid)
        .expect("retried entry");
    assert_eq!(entry.status, OutboxStatus::Queued);
    assert_eq!(entry.retry_count, 0);
    assert!(entry.error_message.is_none());
}

#[tokio::test]
async fn rpc_count_unread_after_watermarks_and_mark_all_read_use_batched_paths() {
    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();

    let alice = AppState::new_for_test(dir.path().join("alice.dpapi"), supabase.clone());
    let alice_prof = auth_register_core(
        &alice,
        RegisterArgs {
            username: "alice_unread_022".into(),
            password: "strong-password-1".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("register alice");

    let bob = AppState::new_for_test(dir.path().join("bob.dpapi"), supabase.clone());
    let bob_prof = auth_register_core(
        &bob,
        RegisterArgs {
            username: "bob_unread_022".into(),
            password: "strong-password-1".into(),
            display_name: "Bob".into(),
        },
    )
    .await
    .expect("register bob");

    contact_add_by_username_core(&alice, "bob_unread_022")
        .await
        .expect("add bob");
    contact_respond_request_core(&bob, &alice_prof.id, true)
        .await
        .expect("accept alice");

    let dm = conversation_start_direct_core(&alice, &bob_prof.id)
        .await
        .expect("start dm");
    let g1 = conversation_create_group_core(&alice, "Group One", vec![bob_prof.id.clone()])
        .await
        .expect("create group 1");
    let g2 = conversation_create_group_core(&alice, "Group Two", vec![bob_prof.id.clone()])
        .await
        .expect("create group 2");

    preferences_update_extended_core(
        &alice,
        PreferencesUpdatePatch {
            send_read_receipts: Some(false),
            ..Default::default()
        },
    )
    .await
    .expect("disable read receipts");

    let d1 = message_send_core(&bob, &dm.id, Some("dm-1".into()), None, None, None)
        .await
        .expect("dm-1");
    let d2 = message_send_core(&bob, &dm.id, Some("dm-2".into()), None, None, None)
        .await
        .expect("dm-2");
    let _g1_1 = message_send_core(&bob, &g1.id, Some("g1-1".into()), None, None, None)
        .await
        .expect("g1-1");
    let g1_2 = message_send_core(&bob, &g1.id, Some("g1-2".into()), None, None, None)
        .await
        .expect("g1-2");
    let _g2_1 = message_send_core(&bob, &g2.id, Some("g2-1".into()), None, None, None)
        .await
        .expect("g2-1");
    let _g2_2 = message_send_core(&bob, &g2.id, Some("g2-2".into()), None, None, None)
        .await
        .expect("g2-2");
    let g2_3 = message_send_core(&bob, &g2.id, Some("g2-3".into()), None, None, None)
        .await
        .expect("g2-3");

    // Self-sent, removed, and expired messages after the watermark must be excluded.
    let _alice_self = message_send_core(&alice, &dm.id, Some("self".into()), None, None, None)
        .await
        .expect("alice self msg");
    let bob_removed = message_send_core(&bob, &dm.id, Some("gone".into()), None, None, None)
        .await
        .expect("bob removed msg");
    message_remove_core(&bob, &bob_removed.id)
        .await
        .expect("remove bob msg");

    let dm_cid = Uuid::parse_str(&dm.id).expect("dm cid");
    let g1_cid = Uuid::parse_str(&g1.id).expect("g1 cid");
    let g2_cid = Uuid::parse_str(&g2.id).expect("g2 cid");
    let d1_id = Uuid::parse_str(&d1.id).expect("d1 id");
    let d2_id = Uuid::parse_str(&d2.id).expect("d2 id");
    let g1_2_id = Uuid::parse_str(&g1_2.id).expect("g1_2 id");
    let g2_3_id = Uuid::parse_str(&g2_3.id).expect("g2_3 id");

    // Inject an already-expired row in DM after d1.
    {
        let mut store = supabase.local_store.lock().expect("store");
        let bob_uid = Uuid::parse_str(&bob_prof.id).expect("bob uid");
        let mut expired = store
            .messages
            .iter()
            .find(|m| m.id == d2_id)
            .expect("d2 row")
            .clone();
        expired.id = Uuid::new_v4();
        expired.sender_id = bob_uid;
        expired.created_at = Utc::now() + Duration::seconds(1);
        expired.expires_at = Some(Utc::now() - Duration::seconds(10));
        store.messages.push(expired);
    }

    let alice_uid = Uuid::parse_str(&alice_prof.id).expect("alice uid");
    let sess_before = alice.active_session().expect("alice sess");
    assert_eq!(
        compute_total_unread(&alice, &sess_before)
            .await
            .expect("total unread before watermarks"),
        7
    );

    // Direct RPC check: non-member conversation must be omitted.
    let non_member_cid = Uuid::new_v4();
    let mut rpc_wms = HashMap::new();
    rpc_wms.insert(
        dm_cid,
        LocalReadWatermark {
            created_at: d1.created_at,
            message_id: d1_id,
        },
    );
    rpc_wms.insert(
        g1_cid,
        LocalReadWatermark {
            created_at: g1_2.created_at,
            message_id: g1_2_id,
        },
    );
    rpc_wms.insert(
        non_member_cid,
        LocalReadWatermark {
            created_at: d1.created_at,
            message_id: d1_id,
        },
    );
    let rpc_counts = supabase
        .rpc_count_unread_after_watermarks(
            &sess_before.supabase_access_token,
            alice_uid,
            &rpc_wms,
        )
        .await
        .expect("rpc_count_unread_after_watermarks");
    assert_eq!(rpc_counts.get(&dm_cid).copied(), Some(1));
    assert_eq!(rpc_counts.get(&g1_cid).copied(), Some(0));
    assert!(!rpc_counts.contains_key(&non_member_cid));

    // Apply partial watermarks to Alice's session and assert compute_total_unread == 4.
    let mut partial = HashMap::new();
    partial.insert(
        dm_cid,
        LocalReadWatermark {
            created_at: d1.created_at,
            message_id: d1_id,
        },
    );
    partial.insert(
        g1_cid,
        LocalReadWatermark {
            created_at: g1_2.created_at,
            message_id: g1_2_id,
        },
    );
    alice
        .mutate_session_for_user(alice_uid, move |cur| {
            cur.local_read_watermarks = partial;
        })
        .await
        .expect("save partial watermarks");
    let sess_partial = alice.active_session().expect("alice partial sess");
    assert_eq!(
        compute_total_unread(&alice, &sess_partial)
            .await
            .expect("total unread after partial watermarks"),
        4
    );

    // Mark all read with receipts off must update watermarks for all 3 conversations to their latest message.
    conversation_mark_all_read_core(&alice)
        .await
        .expect("mark all read");
    let sess_after = alice.active_session().expect("alice after mark all read");
    assert_eq!(
        compute_total_unread(&alice, &sess_after)
            .await
            .expect("total unread after mark all read"),
        0
    );
    assert_eq!(
        sess_after
            .local_read_watermarks
            .get(&dm_cid)
            .map(|w| w.message_id),
        Some(Uuid::parse_str(&bob_removed.id).expect("bob_removed uuid"))
    );
    assert_eq!(
        sess_after
            .local_read_watermarks
            .get(&g1_cid)
            .map(|w| w.message_id),
        Some(g1_2_id)
    );
    assert_eq!(
        sess_after
            .local_read_watermarks
            .get(&g2_cid)
            .map(|w| w.message_id),
        Some(g2_3_id)
    );
    assert!(
        supabase.local_store.lock().expect("store").reads.is_empty(),
        "no server read receipts may be sent when send_read_receipts=false"
    );
}

#[tokio::test]
async fn outbox_enqueue_rejects_duplicate_and_concurrent_staged_paste_and_releases_on_error() {
    use base64::engine::general_purpose::STANDARD as B64;

    let (_dir, state, _cid, cid_str) = setup_note_to_self("alice_outbox_dup_022").await;
    let tiny_png = B64
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        .expect("decode tiny png");
    let stage_png = |name: &str| {
        state
            .staged_paste_cache
            .insert(StagedPasteEntry {
                file_name: name.into(),
                mime_type: "image/png".into(),
                bytes: Zeroizing::new(tiny_png.clone()),
                width: Some(1),
                height: Some(1),
            })
            .expect("stage png")
    };
    let batch_item = |pid: Uuid| OutboxBatchItemInput {
        text: None,
        attachment_path: None,
        reply_to_message_id: None,
        pasted_attachment: None,
        pasted_blob_id: Some(pid.to_string()),
        attachment_width: None,
        attachment_height: None,
        link_preview: None,
        reply_quote_text: None,
        attachment_is_spoiler: false,
    };

    // 1. Duplicate pasted_blob_id in a single batch is rejected and preserves all staged pastes.
    let pid1 = stage_png("a.png");
    let pid2 = stage_png("b.png");
    let err = outbox_enqueue_batch_core(
        &state,
        &cid_str,
        vec![batch_item(pid1), batch_item(pid2), batch_item(pid2)],
    )
    .await
    .expect_err("duplicate staged paste ID in batch must fail");
    assert_eq!(err.code, "CONFLICT");
    assert!(state.staged_paste_cache.get(pid1).is_some());
    assert!(state.staged_paste_cache.get(pid2).is_some());
    assert!(state.outbox_pasted_blobs.lock().expect("blobs").is_empty());

    // 2. Active reservation blocks enqueue without leaking a blob; dropping reservation permits retry.
    let (_entry, guard) = state
        .staged_paste_cache
        .try_reserve(pid2)
        .expect("reserve pid2")
        .expect("pid2 present");
    let err = outbox_enqueue_full_core(
        &state,
        &cid_str,
        None,
        None,
        None,
        None,
        Some(pid2.to_string()),
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .expect_err("reserved staged paste must be rejected");
    assert_eq!(err.code, "CONFLICT");
    assert!(state.outbox_pasted_blobs.lock().expect("blobs").is_empty());
    drop(guard);

    outbox_enqueue_full_core(
        &state,
        &cid_str,
        None,
        None,
        None,
        None,
        Some(pid1.to_string()),
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .expect("pid1 remains usable after failed batch");
    outbox_enqueue_full_core(
        &state,
        &cid_str,
        None,
        None,
        None,
        None,
        Some(pid2.to_string()),
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .expect("pid2 succeeds once reservation is released");
    assert!(state.staged_paste_cache.get(pid1).is_none());
    assert!(state.staged_paste_cache.get(pid2).is_none());

    // 3. Concurrent enqueues of the same staged paste allow exactly one winner.
    let pid3 = stage_png("c.png");
    let before_blobs = state.outbox_pasted_blobs.lock().expect("blobs").len();
    let (r1, r2) = tokio::join!(
        outbox_enqueue_full_core(
            &state,
            &cid_str,
            None,
            None,
            None,
            None,
            Some(pid3.to_string()),
            None,
            None,
            false,
            None,
            None,
        ),
        outbox_enqueue_full_core(
            &state,
            &cid_str,
            None,
            None,
            None,
            None,
            Some(pid3.to_string()),
            None,
            None,
            false,
            None,
            None,
        ),
    );
    let ok_count = usize::from(r1.is_ok()) + usize::from(r2.is_ok());
    assert_eq!(ok_count, 1, "exactly one concurrent enqueue may succeed");
    let err = r1.err().or_else(|| r2.err()).expect("loser error");
    assert!(err.code == "CONFLICT" || err.code == "NOT_FOUND");
    assert_eq!(
        state.outbox_pasted_blobs.lock().expect("blobs").len(),
        before_blobs + 1
    );
    assert!(state.staged_paste_cache.get(pid3).is_none());

    // 4. Validation failure releases reservation so valid retry succeeds.
    let pdf_pid = state
        .staged_paste_cache
        .insert(StagedPasteEntry {
            file_name: "retry.pdf".into(),
            mime_type: "application/pdf".into(),
            bytes: Zeroizing::new(b"%PDF-1.4\n".to_vec()),
            width: None,
            height: None,
        })
        .expect("stage pdf");
    let err = outbox_enqueue_full_core(
        &state,
        &cid_str,
        None,
        None,
        None,
        None,
        Some(pdf_pid.to_string()),
        None,
        None,
        true,
        None,
        None,
    )
    .await
    .expect_err("spoiler on pdf must fail");
    assert_eq!(err.code, "VALIDATION_ERROR");
    outbox_enqueue_full_core(
        &state,
        &cid_str,
        None,
        None,
        None,
        None,
        Some(pdf_pid.to_string()),
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .expect("pdf retry succeeds after validation error released reservation");
    assert!(state.staged_paste_cache.get(pdf_pid).is_none());
}

#[tokio::test]
async fn hydrate_conversation_for_search_masks_spoiler_text_and_urls() {
    let (_dir, state, cid, cid_str) = setup_note_to_self("alice_search_spoiler_022").await;

    message_send_with_preview_core(
        &state,
        &cid_str,
        Some("visible ||spoilersecret https://hidden-spoiler.example/x||".into()),
        None,
        None,
        None,
        None,
    )
    .await
    .expect("send spoiler message");

    state.search_index.clear();
    let hidden = search_messages_core(&state, "spoilersecret", Some(&cid_str), 10)
        .await
        .expect("search spoilersecret");
    assert_eq!(hidden.total_matches, 0);

    let visible = search_messages_core(&state, "visible", Some(&cid_str), 10)
        .await
        .expect("search visible");
    assert_eq!(visible.total_matches, 1);
    assert!(state.search_index.list_shared_items(cid).links.is_empty());
}

#[tokio::test]
async fn page_hydration_evicts_caches_and_search_for_removed_expired_and_failed_messages() {
    let (_dir, state, cid, cid_str) = setup_note_to_self("alice_page_evict_022").await;
    let sess = state.active_session().expect("session");
    let epoch_key = *sess
        .cached_epoch_keys
        .get(&epoch_cache_key(cid, 1))
        .expect("epoch 1 key");
    let ed_priv = sess.ed25519_private_key;

    let other_cid = Uuid::new_v4();
    let other_mid = Uuid::new_v4();
    {
        let mut store = state.supabase.local_store.lock().expect("store");
        store.messages.push(private_talk_lib::supabase::MessageRow {
            id: other_mid,
            conversation_id: other_cid,
            sender_id: sess.user_id,
            epoch: 1,
            nonce: None,
            ciphertext: None,
            signature: None,
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: Utc::now(),
        });
    }

    let send_seeded = |token: &'static str| {
        let state = &state;
        let cid_str = &cid_str;
        async move {
            let dto = message_send_core(state, cid_str, Some(token.into()), None, None, None)
                .await
                .expect("send msg");
            let mid = Uuid::parse_str(&dto.id).expect("mid uuid");
            seed_media_caches(state, cid, mid);
            (mid, token)
        }
    };

    let (m_removed, t_removed) = send_seeded("page-evict-removed").await;
    let (m_tampered, t_tampered) = send_seeded("page-evict-tampered").await;
    let (m_self_ref, t_self_ref) = send_seeded("page-evict-selfref").await;
    let (m_cross_conv, t_cross_conv) = send_seeded("page-evict-crossconv").await;
    let (m_bad_path, t_bad_path) = send_seeded("page-evict-badpath").await;
    let (m_dm_poll, t_dm_poll) = send_seeded("page-evict-dmpoll").await;

    let reencrypt = |row: &mut private_talk_lib::supabase::MessageRow, env: EncryptedMessageEnvelope| {
        let enc = encrypt_and_sign_message(cid, row.id, 1, &epoch_key, &ed_priv, &env)
            .expect("reencrypt");
        row.nonce = Some(enc.nonce.to_vec());
        row.ciphertext = Some(enc.ciphertext);
        row.signature = Some(enc.signature.to_vec());
    };

    {
        let mut store = state.supabase.local_store.lock().expect("store");
        for row in &mut store.messages {
            if row.id == m_removed {
                row.is_removed = true;
                row.removed_at = Some(Utc::now());
            } else if row.id == m_tampered {
                row.ciphertext.as_mut().expect("ct")[0] ^= 0xff;
            } else if row.id == m_self_ref {
                reencrypt(
                    row,
                    EncryptedMessageEnvelope {
                        text: Some(t_self_ref.into()),
                        attachment: None,
                        reply_to_message_id: Some(m_self_ref),
                        reply_quote_text: None,
                        reply_to_expires_at: None,
                        is_forwarded: false,
                        poll: None,
                        link_preview: None,
                        expires_at: None,
                        system_notice: None,
                    },
                );
            } else if row.id == m_cross_conv {
                reencrypt(
                    row,
                    EncryptedMessageEnvelope {
                        text: Some(t_cross_conv.into()),
                        attachment: None,
                        reply_to_message_id: Some(other_mid),
                        reply_quote_text: None,
                        reply_to_expires_at: None,
                        is_forwarded: false,
                        poll: None,
                        link_preview: None,
                        expires_at: None,
                        system_notice: None,
                    },
                );
            } else if row.id == m_bad_path {
                row.media_object_path = Some("other-conv/wrong.enc".into());
                reencrypt(
                    row,
                    EncryptedMessageEnvelope {
                        text: Some(t_bad_path.into()),
                        attachment: Some(AttachmentMetadata {
                            mime_type: "image/png".into(),
                            file_name: "x.png".into(),
                            size_bytes: 3,
                            media_nonce: "AAAAAAAAAAAAAAAA".into(),
                            media_sha256: "00".repeat(32),
                            is_spoiler: false,
                            width: Some(1),
                            height: Some(1),
                        }),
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
            } else if row.id == m_dm_poll {
                reencrypt(
                    row,
                    EncryptedMessageEnvelope {
                        text: Some(t_dm_poll.into()),
                        attachment: None,
                        reply_to_message_id: None,
                        reply_quote_text: None,
                        reply_to_expires_at: None,
                        is_forwarded: false,
                        poll: Some(PollDefinitionEnvelope {
                            question: "Illegal DM poll?".into(),
                            options: vec!["A".into(), "B".into()],
                            allow_multiple: false,
                        }),
                        link_preview: None,
                        expires_at: None,
                        system_notice: None,
                    },
                );
            }
        }
    }

    let page = message_list_core(&state, &cid_str, 50, None, None)
        .await
        .expect("page hydrate");
    let status_by_id: HashMap<String, DecryptionStatus> = page
        .into_iter()
        .map(|m| (m.id, m.status))
        .collect();

    assert_eq!(status_by_id.get(&m_removed.to_string()), Some(&DecryptionStatus::Removed));
    for (mid, token, expected) in [
        (m_removed, t_removed, DecryptionStatus::Removed),
        (m_tampered, t_tampered, DecryptionStatus::VerificationFailed),
        (m_self_ref, t_self_ref, DecryptionStatus::VerificationFailed),
        (m_cross_conv, t_cross_conv, DecryptionStatus::VerificationFailed),
        (m_bad_path, t_bad_path, DecryptionStatus::VerificationFailed),
        (m_dm_poll, t_dm_poll, DecryptionStatus::VerificationFailed),
    ] {
        assert_eq!(status_by_id.get(&mid.to_string()), Some(&expected));
        assert!(state.media_cache.get(cid, mid).is_none());
        assert!(state.media_descriptor_cache.get(cid, mid).is_none());
        assert_eq!(state.search_index.search(token, Some(cid), 10).1, 0);
    }

    // Expired branch via page hydration using loopback mock HTTP server.
    let exp_dir = tempdir().expect("exp page tempdir");
    let exp_cid = Uuid::new_v4();
    let exp_mid = Uuid::new_v4();
    let exp_uid = Uuid::new_v4();
    let exp_keys = IdentityKeyPair::generate();
    let expired_at = (Utc::now() - Duration::seconds(5)).to_rfc3339();
    let created_at = (Utc::now() - Duration::seconds(60)).to_rfc3339();
    let exp_body = format!(
        r#"[{{"id":"{exp_mid}","conversation_id":"{exp_cid}","sender_id":"{exp_uid}","epoch":1,"nonce":null,"ciphertext":null,"signature":null,"media_object_path":null,"is_edited":false,"edited_at":null,"is_removed":false,"removed_at":null,"expires_at":"{expired_at}","created_at":"{created_at}"}}]"#
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind page mock");
    let addr = listener.local_addr().expect("page mock addr");
    let exp_body_clone = exp_body.clone();
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 4096];
            let Ok(n) = sock.read(&mut buf).await else {
                continue;
            };
            let req = String::from_utf8_lossy(&buf[..n]);
            let body = if req.starts_with("GET /rest/v1/messages?") {
                exp_body_clone.as_str()
            } else {
                "[]"
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });
    let exp_supabase = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".into(),
    }));
    let exp_state = AppState::new_for_test(exp_dir.path().join("exp-page.dpapi"), exp_supabase);
    *exp_state.session.lock().expect("exp session") = Some(DpapiProtectedSession {
        user_id: exp_uid,
        username: "alice_exp_page".into(),
        display_name: "Alice".into(),
        avatar_path: None,
        supabase_access_token: make_test_jwt((Utc::now() + Duration::hours(1)).timestamp()),
        supabase_refresh_token: "refresh".into(),
        x25519_private_key: exp_keys.x25519_private,
        ed25519_private_key: exp_keys.ed25519_private,
        cached_epoch_keys: HashMap::new(),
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
    exp_state.conversation_summary_cache.insert_meta(
        exp_cid,
        ConversationMeta {
            is_group: false,
            is_self_note: true,
            host_id: None,
            member_ids: vec![exp_uid],
            updated_at: Utc::now(),
        },
    );
    exp_state.profile_cache.insert(ProfileRow {
        id: exp_uid,
        username: "alice_exp_page".into(),
        display_name: "Alice".into(),
        avatar_path: None,
        public_enc_key: exp_keys.x25519_public.to_vec(),
        public_sign_key: exp_keys.ed25519_public.to_vec(),
        share_last_active: true,
        last_active_at: None,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    });
    exp_state.search_index.upsert_dto(&MessageDto {
        id: exp_mid.to_string(),
        conversation_id: exp_cid.to_string(),
        sender_id: exp_uid.to_string(),
        sender_username: "alice_exp_page".into(),
        sender_display_name: "Alice".into(),
        sender_avatar_url: None,
        epoch: 1,
        status: DecryptionStatus::Verified,
        text: Some("page-evict-expired".into()),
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
    });
    seed_media_caches(&exp_state, exp_cid, exp_mid);

    let exp_page = message_list_core(&exp_state, &exp_cid.to_string(), 50, None, None)
        .await
        .expect("expired page hydrate");
    server.abort();
    assert_eq!(exp_page.len(), 1);
    assert_eq!(exp_page[0].status, DecryptionStatus::Expired);
    assert!(exp_state.media_cache.get(exp_cid, exp_mid).is_none());
    assert!(exp_state.media_descriptor_cache.get(exp_cid, exp_mid).is_none());
    assert_eq!(exp_state.search_index.search("page-evict-expired", Some(exp_cid), 10).1, 0);
}

#[tokio::test]
async fn disk_image_send_and_outbox_reject_magic_byte_mismatch() {
    use base64::engine::general_purpose::STANDARD as B64;

    let (dir, state, _cid, cid_str) = setup_note_to_self("alice_disk_magic_022").await;
    let spoof_path = dir.path().join("spoof.png");
    std::fs::write(&spoof_path, b"not actually a png").expect("write spoof");
    let spoof_str = spoof_path.to_string_lossy().to_string();

    let send_err = message_send_core(&state, &cid_str, None, Some(spoof_str.clone()), None, None)
        .await
        .expect_err("spoofed disk png send must fail");
    assert_eq!(send_err.code, "UNSUPPORTED_MEDIA");

    let outbox_err = outbox_enqueue_full_core(
        &state,
        &cid_str,
        None,
        Some(spoof_str),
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
    .expect_err("spoofed disk png outbox enqueue must fail");
    assert_eq!(outbox_err.code, "UNSUPPORTED_MEDIA");

    let tiny_png = B64
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        .expect("decode tiny png");
    let real_path = dir.path().join("real.png");
    std::fs::write(&real_path, &tiny_png).expect("write real png");
    let real_str = real_path.to_string_lossy().to_string();

    outbox_enqueue_full_core(
        &state,
        &cid_str,
        None,
        Some(real_str.clone()),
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
    .expect("valid disk png outbox enqueue succeeds");
    message_send_core(&state, &cid_str, None, Some(real_str), None, None)
        .await
        .expect("valid disk png send succeeds");
}

#[tokio::test]
async fn local_rpc_remove_sent_message_rejects_already_removed_and_non_member() {
    let (_dir, state, cid, cid_str) = setup_note_to_self("alice_rm_parity_022").await;
    let sess = state.active_session().expect("session");

    let m1 = message_send_core(&state, &cid_str, Some("rm1".into()), None, None, None)
        .await
        .expect("send m1");
    let m1_id = Uuid::parse_str(&m1.id).expect("m1 uuid");

    let outsider = Uuid::new_v4();
    let err = state
        .supabase
        .rpc_remove_sent_message(&sess.supabase_access_token, outsider, m1_id)
        .await
        .expect_err("outsider cannot remove");
    assert!(matches!(err, SupabaseError::Forbidden("cannot remove message")));

    state
        .supabase
        .rpc_remove_sent_message(&sess.supabase_access_token, sess.user_id, m1_id)
        .await
        .expect("first remove succeeds");
    let err = state
        .supabase
        .rpc_remove_sent_message(&sess.supabase_access_token, sess.user_id, m1_id)
        .await
        .expect_err("second remove must fail");
    assert!(matches!(err, SupabaseError::Forbidden("cannot remove message")));

    let m2 = message_send_core(&state, &cid_str, Some("rm2".into()), None, None, None)
        .await
        .expect("send m2");
    let m2_id = Uuid::parse_str(&m2.id).expect("m2 uuid");
    state
        .supabase
        .local_store
        .lock()
        .expect("store")
        .members
        .retain(|cm| !(cm.conversation_id == cid && cm.user_id == sess.user_id));

    let err = state
        .supabase
        .rpc_remove_sent_message(&sess.supabase_access_token, sess.user_id, m2_id)
        .await
        .expect_err("removed member cannot remove own message");
    assert!(matches!(err, SupabaseError::Forbidden("cannot remove message")));
}
