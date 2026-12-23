use std::collections::HashMap;
use std::path::Path;

use chrono::Utc;
use tempfile::tempdir;
use uuid::Uuid;
use zeroize::Zeroizing;

use private_talk_lib::commands::messages::{
    build_attachment_dto, classify_attachment_kind, detect_attachment_mime, is_executable_filename,
    load_verified_media_bytes, message_send_core,
};
use private_talk_lib::commands::{AppState, AttachmentKind};
use private_talk_lib::crypto::aead::{
    encrypt_and_sign_message, encrypt_media_attachment, EncryptedMessageEnvelope,
};
use private_talk_lib::crypto::keys::{generate_epoch_key, IdentityKeyPair};
use private_talk_lib::handle_media_protocol;
use private_talk_lib::platform::dpapi::{epoch_cache_key, DpapiProtectedSession};
use private_talk_lib::supabase::{
    ConversationMemberRow, ConversationRow, MessageRow, ProfileRow, SupabaseClient,
};

fn setup_loopback_chat_state() -> (tempfile::TempDir, AppState, Uuid, Uuid, [u8; 32], IdentityKeyPair)
{
    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client);

    let uid = Uuid::new_v4();
    let cid = Uuid::new_v4();
    let id_keys = IdentityKeyPair::generate();
    let epoch_key = generate_epoch_key();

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
        store.conversations.insert(
            cid,
            ConversationRow {
                id: cid,
                is_group: false,
                name: None,
                direct_pair_key: None,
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
            conversation_id: cid,
            user_id: uid,
            joined_at: Utc::now(),
            added_by: uid,
        });
    }

    let mut cached_epoch_keys = HashMap::new();
    cached_epoch_keys.insert(epoch_cache_key(cid, 1), *epoch_key);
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
        my_availability: Default::default(),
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

    (dir, state, uid, cid, *epoch_key, id_keys)
}

#[tokio::test]
async fn us1_general_files_encrypt_flag_executables_and_reject_invalid_sizes_and_415() {
    let (dir, state, uid, cid, epoch_key, id_keys) = setup_loopback_chat_state();

    // 1. General PDF file sends, encrypts, sets kind = File, media_url = None, is_executable = false
    let pdf_path = dir.path().join("report.pdf");
    std::fs::write(&pdf_path, b"%PDF-1.7\nhello world").expect("write pdf");
    let sent = message_send_core(
        &state,
        &cid.to_string(),
        None,
        Some(pdf_path.to_string_lossy().to_string()),
        None,
        None,
    )
    .await
    .expect("send pdf");
    let att = sent.attachment.expect("attachment dto");
    assert_eq!(att.kind, AttachmentKind::File);
    assert_eq!(att.mime_type, "application/pdf");
    assert!(!att.is_executable);
    assert!(att.media_url.is_none());

    // 2. privatetalk-media:// MUST reject non-media MIME with HTTP 415
    let msg_uuid = Uuid::parse_str(&sent.id).expect("msg uuid");
    let resp = handle_media_protocol(&state, &format!("/{cid}/{msg_uuid}"));
    assert_eq!(resp.status().as_u16(), 415);
    assert!(resp.body().is_empty());

    // 3. 0-byte file rejected
    let empty_path = dir.path().join("empty.txt");
    std::fs::write(&empty_path, b"").expect("write empty");
    let err_empty = message_send_core(
        &state,
        &cid.to_string(),
        None,
        Some(empty_path.to_string_lossy().to_string()),
        None,
        None,
    )
    .await
    .expect_err("0-byte must fail");
    assert_eq!(err_empty.code, "INVALID_ATTACHMENT");

    // 4. >50 MiB file rejected
    let huge_path = dir.path().join("huge.bin");
    let f = std::fs::File::create(&huge_path).expect("create huge");
    f.set_len(52_428_801).expect("set_len");
    let err_huge = message_send_core(
        &state,
        &cid.to_string(),
        None,
        Some(huge_path.to_string_lossy().to_string()),
        None,
        None,
    )
    .await
    .expect_err(">50 MiB must fail");
    assert_eq!(err_huge.code, "FILE_TOO_LARGE");

    // 5. Executable extension flagging (case/whitespace/trailing dot variants)
    for name in [
        "setup.exe",
        "RUN.BAT",
        "script.ps1 ",
        "payload.lnk.",
        "macro.js",
        "installer.msi",
        "applet.jar",
        "regedit.reg",
    ] {
        assert!(is_executable_filename(name), "expected executable: {name}");
    }
    for safe in ["notes.txt", "archive.zip", "photo.png", "code.rs", "doc.pdf"] {
        assert!(!is_executable_filename(safe), "expected safe: {safe}");
    }
    assert_eq!(detect_attachment_mime(Path::new("file.unknownext")), "application/octet-stream");
    assert_eq!(classify_attachment_kind("application/zip"), AttachmentKind::File);
    assert_eq!(classify_attachment_kind("image/png"), AttachmentKind::Image);
    assert_eq!(classify_attachment_kind("video/mp4"), AttachmentKind::Video);

    // 6. Tampered ciphertext fails closed on load_verified_media_bytes before save
    let tampered_mid = Uuid::new_v4();
    let enc_media = encrypt_media_attachment(cid, tampered_mid, 1, &epoch_key, b"secret-zip-bytes")
        .expect("encrypt media");
    let mut tampered_ct = enc_media.ciphertext.clone();
    tampered_ct[0] ^= 0xFF;
    let obj_path = format!("{cid}/{tampered_mid}.enc");
    let env = EncryptedMessageEnvelope {
        text: None,
        attachment: Some(private_talk_lib::crypto::aead::AttachmentMetadata {
            mime_type: "application/zip".to_string(),
            file_name: "bundle.zip".to_string(),
            size_bytes: 16,
            media_nonce: base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                enc_media.media_nonce,
            ),
            media_sha256: base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                enc_media.media_sha256,
            ),
            is_spoiler: false,
            width: None,
            height: None,
        }),
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: None,
        expires_at: None,
        system_notice: None,
    };
    let enc_msg = encrypt_and_sign_message(
        cid,
        tampered_mid,
        1,
        &epoch_key,
        &id_keys.ed25519_private,
        &env,
    )
    .expect("encrypt msg");
    {
        let mut store = state.supabase.local_store.lock().expect("store");
        store.chat_media.insert(obj_path.clone(), tampered_ct);
        store.messages.push(MessageRow {
            id: tampered_mid,
            conversation_id: cid,
            sender_id: uid,
            epoch: 1,
            nonce: Some(enc_msg.nonce.to_vec()),
            ciphertext: Some(enc_msg.ciphertext),
            signature: Some(enc_msg.signature.to_vec()),
            media_object_path: Some(obj_path),
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: Utc::now(),
        });
    }
    let err_tamper = load_verified_media_bytes(&state, cid, tampered_mid)
        .await
        .err()
        .expect("tampered media must fail closed");
    assert_eq!(err_tamper.code, "VERIFICATION_FAILED");
    let _ = build_attachment_dto(cid, msg_uuid, env.attachment.as_ref().unwrap());
    let _ = Zeroizing::new(Vec::<u8>::new());
}

#[tokio::test]
async fn us2_auto_lock_idle_bounds_invalid_preference_and_key_zeroization() {
    use private_talk_lib::commands::auth::seal_session_keys_immediately;
    use private_talk_lib::commands::preferences_update_core;
    use private_talk_lib::platform::window::should_idle_lock;

    // 1. should_idle_lock boundary cases
    assert!(!should_idle_lock(999_999, 0, true), "0 minutes never locks");
    assert!(!should_idle_lock(299_999, 5, true), "< threshold stays unlocked");
    assert!(should_idle_lock(300_000, 5, true), ">= threshold locks");
    assert!(!should_idle_lock(300_000, 5, false), "already locked is no-op");

    // 2. preferences_update_core rejects invalid idle_lock_minutes
    let (_dir, state, _uid, cid, _ek, _keys) = setup_loopback_chat_state();
    let err = preferences_update_core(&state, None, None, None, Some(7), None, None, None)
        .await
        .expect_err("invalid idle_lock_minutes must fail");
    assert_eq!(err.code, "INVALID_PREFERENCE");

    let ok = preferences_update_core(&state, None, None, Some(false), Some(30), Some(false), None, None)
        .await
        .expect("valid preferences update");
    assert!(!ok.lock_on_windows_lock);
    assert_eq!(ok.idle_lock_minutes, 30);
    assert!(!ok.notification_sound_enabled);

    // 3. seal_session_keys_immediately zeroizes keys and clears caches
    state
        .media_cache
        .insert(cid, Uuid::new_v4(), "image/png".to_string(), Zeroizing::new(vec![1, 2, 3]));
    assert!(seal_session_keys_immediately(&state));
    let sess = state.session.lock().unwrap().clone().unwrap();
    assert!(sess.is_locked);
    assert_eq!(sess.x25519_private_key, [0u8; 32]);
    assert_eq!(sess.ed25519_private_key, [0u8; 32]);
    assert!(sess.cached_epoch_keys.is_empty());
    assert!(!seal_session_keys_immediately(&state), "second seal is no-op");
}

#[tokio::test]
async fn us3_contact_requests_reconciliation_cancel_and_blocking_fail_closed() {
    use private_talk_lib::commands::contacts::{
        contact_add_by_username_core, contact_block_core, contact_cancel_request_core,
        contact_list_core, contact_list_requests_core, contact_remove_core,
        contact_respond_request_core, contact_unblock_core,
    };
    use private_talk_lib::commands::conversations::conversation_start_direct_core;
    use private_talk_lib::commands::ContactRequestStatus;

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let state_a = AppState::new_for_test(dir.path().join("a.dpapi"), client.clone());
    let state_b = AppState::new_for_test(dir.path().join("b.dpapi"), client.clone());

    let uid_a = Uuid::new_v4();
    let uid_b = Uuid::new_v4();
    let keys_a = IdentityKeyPair::generate();
    let keys_b = IdentityKeyPair::generate();
    {
        let mut store = client.local_store.lock().expect("store");
        store.profiles.insert(
            uid_a,
            ProfileRow {
                id: uid_a,
                username: "alice".to_string(),
                display_name: "Alice".to_string(),
                avatar_path: None,
                public_enc_key: keys_a.x25519_public.to_vec(),
                public_sign_key: keys_a.ed25519_public.to_vec(),
                share_last_active: true,
                last_active_at: None,
                created_at: Utc::now(),
                updated_at: Utc::now(),
            },
        );
        store.profiles.insert(
            uid_b,
            ProfileRow {
                id: uid_b,
                username: "bob".to_string(),
                display_name: "Bob".to_string(),
                avatar_path: None,
                public_enc_key: keys_b.x25519_public.to_vec(),
                public_sign_key: keys_b.ed25519_public.to_vec(),
                share_last_active: true,
                last_active_at: None,
                created_at: Utc::now(),
                updated_at: Utc::now(),
            },
        );
    }
    let make_sess = |uid: Uuid, uname: &str, keys: &IdentityKeyPair| DpapiProtectedSession {
        user_id: uid,
        username: uname.to_string(),
        display_name: uname.to_string(),
        avatar_path: None,
        supabase_access_token: "tok".to_string(),
        supabase_refresh_token: "ref".to_string(),
        x25519_private_key: keys.x25519_private,
        ed25519_private_key: keys.ed25519_private,
        cached_epoch_keys: HashMap::new(),
        is_locked: false,
        wrapped_priv_keys: None,
        kdf_salt: None,
        muted_conversation_ids: Vec::new(),
        conversation_alert_modes: HashMap::new(),
        outbox: Vec::new(),
        my_availability: Default::default(),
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
    };
    *state_a.session.lock().unwrap() = Some(make_sess(uid_a, "alice", &keys_a));
    *state_b.session.lock().unwrap() = Some(make_sess(uid_b, "bob", &keys_b));

    // 1. A sends request -> pending, DM forbidden while pending
    let res = contact_add_by_username_core(&state_a, "bob")
        .await
        .expect("send request");
    assert_eq!(res.status, ContactRequestStatus::Pending);
    let dm_err = conversation_start_direct_core(&state_a, &uid_b.to_string())
        .await
        .expect_err("pending request must not permit DM");
    assert_eq!(dm_err.code, "CONTACT_REQUIRED");

    // 2. A cancels outgoing request -> gone
    contact_cancel_request_core(&state_a, &uid_b.to_string())
        .await
        .expect("cancel request");
    assert!(contact_list_requests_core(&state_b)
        .await
        .expect("list")
        .incoming
        .is_empty());

    // 3. Simultaneous A->B and B->A requests reconcile to Accepted
    contact_add_by_username_core(&state_a, "bob")
        .await
        .expect("a->b");
    let rec = contact_add_by_username_core(&state_b, "alice")
        .await
        .expect("b->a reconciles");
    assert_eq!(rec.status, ContactRequestStatus::Accepted);
    assert_eq!(contact_list_core(&state_a).await.unwrap().len(), 1);
    assert_eq!(contact_list_core(&state_b).await.unwrap().len(), 1);

    // 4. Remove contact severs for both
    contact_remove_core(&state_a, &uid_b.to_string())
        .await
        .expect("remove");
    assert!(contact_list_core(&state_b).await.unwrap().is_empty());

    // 5. Block user rejects future requests & DMs fail-closed; unblock does not auto-restore
    contact_block_core(&state_b, &uid_a.to_string())
        .await
        .expect("block");
    let req_err = contact_add_by_username_core(&state_a, "bob")
        .await
        .expect_err("blocked request must fail");
    assert_eq!(req_err.code, "FORBIDDEN");
    let dm_blk_err = conversation_start_direct_core(&state_a, &uid_b.to_string())
        .await
        .expect_err("blocked DM must fail");
    assert!(matches!(dm_blk_err.code.as_str(), "FORBIDDEN" | "CONTACT_REQUIRED"));

    contact_unblock_core(&state_b, &uid_a.to_string())
        .await
        .expect("unblock");
    assert!(contact_list_core(&state_a).await.unwrap().is_empty());
    let _ = contact_respond_request_core(&state_b, &uid_a.to_string(), true)
        .await
        .expect_err("no pending request after block/unblock");
}

#[tokio::test]
async fn us4_encrypted_search_index_skips_removed_unverified_purges_and_benchmarks_2000_msgs() {
    use private_talk_lib::commands::auth::{auth_lock_session_core, auth_logout_core};
    use private_talk_lib::commands::messages::{message_list_around_core, search_messages_core};
    use private_talk_lib::commands::MessageDto;
    use private_talk_lib::crypto::aead::DecryptionStatus;

    let (_dir, state, uid, cid, epoch_key, id_keys) = setup_loopback_chat_state();

    // 1. Removed & VerificationFailed messages are never indexed; edits update; departed group purges
    let verified_id = Uuid::new_v4();
    let removed_id = Uuid::new_v4();
    let failed_id = Uuid::new_v4();
    let base_dto = |id: Uuid, status: DecryptionStatus, is_removed: bool, text: Option<&str>| MessageDto {
        id: id.to_string(),
        conversation_id: cid.to_string(),
        sender_id: uid.to_string(),
        sender_username: "alice".to_string(),
        sender_display_name: "Alice".to_string(),
        sender_avatar_url: None,
        epoch: 1,
        status,
        text: text.map(ToString::to_string),
        attachment: None,
        reply_to: None,
        is_forwarded: false,
        is_pinned: false,
        pinned_at: None,
        pinned_by_display_name: None,
        is_edited: false,
        edited_at: None,
        is_removed,
        removed_at: None,
        created_at: Utc::now(),
        seen_by: Vec::new(),
        reactions: Vec::new(),
        poll: None,
        link_preview: None,
        expires_at: None,
        system_notice: None,
    };
    state.search_index.upsert_dto(&base_dto(
        verified_id,
        DecryptionStatus::Verified,
        false,
        Some("needle_original"),
    ));
    state.search_index.upsert_dto(&base_dto(
        removed_id,
        DecryptionStatus::Removed,
        true,
        Some("needle_removed"),
    ));
    state.search_index.upsert_dto(&base_dto(
        failed_id,
        DecryptionStatus::VerificationFailed,
        false,
        Some("needle_failed"),
    ));

    let (hits, _) = state.search_index.search("needle", Some(cid), 50);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].message_id, verified_id.to_string());

    // Edit updates indexed text
    state.search_index.upsert_dto(&base_dto(
        verified_id,
        DecryptionStatus::Verified,
        false,
        Some("needle_edited"),
    ));
    assert_eq!(state.search_index.search("needle_original", Some(cid), 50).0.len(), 0);
    assert_eq!(state.search_index.search("needle_edited", Some(cid), 50).0.len(), 1);

    // 2. Backfill + message_list_around_core + <100 ms search across 2,000+ messages
    let mut target_mid = Uuid::nil();
    {
        let mut store = state.supabase.local_store.lock().expect("store");
        let base_ts = Utc::now() - chrono::Duration::seconds(3000);
        for i in 0..2050 {
            let mid = Uuid::new_v4();
            if i == 10 {
                target_mid = mid;
            }
            let text = if i == 10 {
                "historic_vault_keyword_alpha".to_string()
            } else {
                format!("routine encrypted message #{i}")
            };
            let env = EncryptedMessageEnvelope {
                text: Some(text),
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
            let enc = encrypt_and_sign_message(cid, mid, 1, &epoch_key, &id_keys.ed25519_private, &env)
                .expect("enc");
            store.messages.push(MessageRow {
                id: mid,
                conversation_id: cid,
                sender_id: uid,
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
                created_at: base_ts + chrono::Duration::seconds(i),
            });
        }
    }

    let mut res = search_messages_core(&state, "historic_vault_keyword_alpha", Some(&cid.to_string()), 50)
        .await
        .expect("backfill search");
    for _ in 0..4 {
        if !res.hits.is_empty() {
            break;
        }
        res = search_messages_core(&state, "historic_vault_keyword_alpha", Some(&cid.to_string()), 50)
            .await
            .expect("progressive backfill search");
    }
    assert_eq!(res.hits.len(), 1);
    assert_eq!(res.hits[0].message_id, target_mid.to_string());

    let t0 = std::time::Instant::now();
    let warm = search_messages_core(&state, "routine", Some(&cid.to_string()), 50)
        .await
        .expect("warm search");
    assert!(warm.total_matches >= 2000);
    assert!(t0.elapsed().as_millis() < 100, "warm search took {:?}", t0.elapsed());

    let around = message_list_around_core(&state, &cid.to_string(), &target_mid.to_string(), 20)
        .await
        .expect("around");
    assert!(around.iter().any(|m| m.id == target_mid.to_string()));

    // 3. Quick Lock clears index and rejects search_messages_core with SESSION_LOCKED
    auth_lock_session_core(&state).await.expect("lock");
    assert_eq!(state.search_index.search("routine", None, 50).0.len(), 0);
    let locked_err = search_messages_core(&state, "routine", None, 50)
        .await
        .expect_err("locked search must fail");
    assert_eq!(locked_err.code, "SESSION_LOCKED");

    // 4. Logout clears index
    state.search_index.upsert_dto(&base_dto(
        verified_id,
        DecryptionStatus::Verified,
        false,
        Some("post_logout_check"),
    ));
    auth_logout_core(&state).await.expect("logout");
    assert_eq!(state.search_index.search("post_logout_check", None, 50).0.len(), 0);
}

#[tokio::test]
async fn us5_offline_outbox_dpapi_order_missing_file_lock_and_logout_purge() {
    use private_talk_lib::commands::auth::{auth_lock_session_core, auth_logout_core};
    use private_talk_lib::commands::outbox::{
        outbox_cancel_core, outbox_enqueue_core, outbox_flush_headless, outbox_list_core,
        outbox_retry_core,
    };
    use private_talk_lib::platform::dpapi::{load_session_from_path, OutboxStatus};

    let (dir, state, _uid, cid, _ek, _keys) = setup_loopback_chat_state();

    // 1. Enqueue two messages while "offline" (not flushed yet) -> persisted in DPAPI session
    let item1 = outbox_enqueue_core(&state, &cid.to_string(), Some("first offline".into()), None, None, None)
        .await
        .expect("enqueue 1");
    let item2 = outbox_enqueue_core(&state, &cid.to_string(), Some("second offline".into()), None, None, None)
        .await
        .expect("enqueue 2");
    assert_eq!(item1.status, OutboxStatus::Queued);
    assert_eq!(item2.status, OutboxStatus::Queued);

    let listed = outbox_list_core(&state, Some(&cid.to_string())).await.expect("list");
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].client_id, item1.client_id);
    assert_eq!(listed[1].client_id, item2.client_id);

    // Persisted in DPAPI file
    let persisted = load_session_from_path(&state.session_path)
        .expect("dpapi load")
        .expect("session");
    assert_eq!(persisted.outbox.len(), 2);

    // 2. Missing attachment source file transitions cleanly to Failed (never infinite loop)
    let missing_file = dir.path().join("vanished.txt");
    std::fs::write(&missing_file, b"temp").expect("write");
    let item3 = outbox_enqueue_core(
        &state,
        &cid.to_string(),
        None,
        Some(missing_file.to_string_lossy().to_string()),
        None,
        None,
    )
    .await
    .expect("enqueue missing");
    std::fs::remove_file(&missing_file).expect("delete before flush");

    outbox_flush_headless(&state).await.expect("flush");

    let after_flush = outbox_list_core(&state, Some(&cid.to_string())).await.expect("list after");
    assert_eq!(after_flush.len(), 1, "first 2 delivered, 3rd failed");
    assert_eq!(after_flush[0].client_id, item3.client_id);
    assert_eq!(after_flush[0].status, OutboxStatus::Failed);

    // 3. Retry resets to Queued; Cancel removes
    let retried = outbox_retry_core(&state, &item3.client_id).await.expect("retry");
    assert_eq!(retried.status, OutboxStatus::Queued);
    outbox_cancel_core(&state, &item3.client_id).await.expect("cancel");
    assert!(outbox_list_core(&state, None).await.unwrap().is_empty());

    // 4. Quick Lock pauses flush and clears RAM pasted blobs; Logout purges outbox from disk
    let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, b"\x89PNG\r\n\x1a\npayload");
    let _pasted = outbox_enqueue_core(
        &state,
        &cid.to_string(),
        None,
        None,
        None,
        Some(private_talk_lib::commands::messages::PastedAttachmentInput {
            file_name: "clip.png".to_string(),
            mime_type: "image/png".to_string(),
            bytes_base64: b64,
        }),
    )
    .await
    .expect("enqueue pasted");
    assert_eq!(state.outbox_pasted_blobs.lock().unwrap().len(), 1);

    auth_lock_session_core(&state).await.expect("lock");
    assert!(state.outbox_pasted_blobs.lock().unwrap().is_empty());
    outbox_flush_headless(&state).await.expect("locked flush is no-op");
    let locked_disk = load_session_from_path(&state.session_path).unwrap().unwrap();
    assert_eq!(locked_disk.outbox.len(), 1, "outbox preserved while locked");

    auth_logout_core(&state).await.expect("logout");
    assert!(!state.session_path.exists(), "logout purges DPAPI outbox from disk");
}

#[tokio::test]
async fn us6_forwarding_reencrypts_with_is_forwarded_and_aborts_fail_closed() {
    use private_talk_lib::commands::messages::{message_forward_core, message_remove_core};
    use private_talk_lib::crypto::aead::verify_and_decrypt_message;

    let (dir, state, uid, src_cid, src_epoch_key, id_keys) = setup_loopback_chat_state();
    let tgt_cid = Uuid::new_v4();
    let tgt_epoch_key = generate_epoch_key();
    {
        let mut store = state.supabase.local_store.lock().expect("store");
        store.conversations.insert(
            tgt_cid,
            ConversationRow {
                id: tgt_cid,
                is_group: false,
                name: None,
                direct_pair_key: None,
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
            conversation_id: tgt_cid,
            user_id: uid,
            joined_at: Utc::now(),
            added_by: uid,
        });
    }
    state
        .session
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .cached_epoch_keys
        .insert(epoch_cache_key(tgt_cid, 1), *tgt_epoch_key);

    // 1. Legacy envelope without is_forwarded deserializes as false
    let legacy_json = br#"{"text":"legacy","attachment":null}"#;
    let legacy_env: EncryptedMessageEnvelope = serde_json::from_slice(legacy_json).expect("legacy");
    assert!(!legacy_env.is_forwarded);

    // 2. Forward verified text + attachment message to target conversation
    let att_path = dir.path().join("notes.txt");
    std::fs::write(&att_path, b"forwarded file bytes").expect("write");
    let m1 = message_send_core(
        &state,
        &src_cid.to_string(),
        Some("hello forward".to_string()),
        Some(att_path.to_string_lossy().to_string()),
        None,
        None,
    )
    .await
    .expect("send m1");

    let forwarded = message_forward_core(
        &state,
        &src_cid.to_string(),
        &[m1.id.clone()],
        &tgt_cid.to_string(),
    )
    .await
    .expect("forward");
    assert_eq!(forwarded.len(), 1);
    assert!(forwarded[0].is_forwarded);
    assert_eq!(forwarded[0].text.as_deref(), Some("hello forward"));
    assert_eq!(
        forwarded[0].attachment.as_ref().map(|a| a.file_name.as_str()),
        Some("notes.txt")
    );

    // Verify stored ciphertext in target_cid has authenticated is_forwarded = true
    let fwd_mid = Uuid::parse_str(&forwarded[0].id).unwrap();
    let fwd_row = {
        let store = state.supabase.local_store.lock().unwrap();
        store.messages.iter().find(|m| m.id == fwd_mid).unwrap().clone()
    };
    let dec_env = verify_and_decrypt_message(
        tgt_cid,
        fwd_mid,
        1,
        &tgt_epoch_key,
        &id_keys.ed25519_public,
        fwd_row.nonce.as_ref().unwrap(),
        fwd_row.ciphertext.as_ref().unwrap(),
        fwd_row.signature.as_ref().unwrap(),
    )
    .expect("verify forwarded");
    assert!(dec_env.is_forwarded);

    // 3. Batch > 50 rejected
    let too_many: Vec<String> = (0..51).map(|_| Uuid::new_v4().to_string()).collect();
    let batch_err = message_forward_core(&state, &src_cid.to_string(), &too_many, &tgt_cid.to_string())
        .await
        .expect_err(">50 must fail");
    assert_eq!(batch_err.code, "BATCH_TOO_LARGE");

    // 4. Fail-closed abort if any message in batch is removed or unverified
    let m2 = message_send_core(&state, &src_cid.to_string(), Some("to remove".into()), None, None, None)
        .await
        .expect("send m2");
    message_remove_core(&state, &m2.id).await.expect("remove m2");
    let before_count = state.supabase.local_store.lock().unwrap().messages.len();
    let rem_err = message_forward_core(
        &state,
        &src_cid.to_string(),
        &[m1.id.clone(), m2.id.clone()],
        &tgt_cid.to_string(),
    )
    .await
    .expect_err("removed in batch must abort");
    assert_eq!(rem_err.code, "MESSAGE_REMOVED");
    assert_eq!(
        state.supabase.local_store.lock().unwrap().messages.len(),
        before_count,
        "fail-closed abort must send zero messages"
    );
    let _ = src_epoch_key;
}

#[tokio::test]
async fn us7_password_change_and_offline_recovery_key_preserve_history_and_fail_closed() {
    use private_talk_lib::commands::auth::{
        auth_change_password_core, auth_generate_recovery_key_core, auth_login_core,
        auth_logout_core, auth_recover_account_core, auth_recovery_key_status_core,
        auth_register_core, LoginArgs, RegisterArgs,
    };
    use private_talk_lib::commands::messages::message_load_initial_core;
    use private_talk_lib::crypto::kdf::{
        derive_recovery_auth_token, derive_recovery_wrapping_key, generate_recovery_key,
        parse_recovery_key,
    };
    use private_talk_lib::crypto::keys::{
        unwrap_recovery_private_key_bundle, wrap_recovery_private_key_bundle,
    };

    // 1. Crockford Base32 roundtrip + alias normalization + split-credential independence
    let (raw, formatted) = generate_recovery_key();
    assert_eq!(formatted.len(), 39);
    let normalized_input = formatted.to_lowercase().replace('-', " ").replace('0', "o").replace('1', "i");
    let parsed = parse_recovery_key(&normalized_input).expect("parse normalized");
    assert_eq!(&*parsed, &*raw);

    let auth_tok = derive_recovery_auth_token("alice", &raw).unwrap();
    let wrap_key = derive_recovery_wrapping_key(&raw, &[5u8; 16]).unwrap();
    assert_ne!(auth_tok.as_bytes(), &*wrap_key);

    let keys = IdentityKeyPair::generate();
    let mut wrapped = wrap_recovery_private_key_bundle(&keys, &wrap_key).unwrap();
    assert_eq!(wrapped.len(), 92);
    wrapped[20] ^= 0xFF;
    assert!(unwrap_recovery_private_key_bundle(&wrapped, &wrap_key).is_err());

    // 2. Register, send a message, generate recovery key, rotate password, and recover account
    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client.clone());

    let prof = auth_register_core(
        &state,
        RegisterArgs {
            username: "alice_rec".to_string(),
            password: "InitialPassword123!".to_string(),
            display_name: "Alice Rec".to_string(),
        },
    )
    .await
    .expect("register");
    let uid = Uuid::parse_str(&prof.id).unwrap();
    let cid = Uuid::new_v4();
    let epoch_key = generate_epoch_key();
    let (pub_enc, ed_priv) = {
        let sess = state.session.lock().unwrap().clone().unwrap();
        let id_k = IdentityKeyPair::from_private_bytes(sess.x25519_private_key, sess.ed25519_private_key);
        (id_k.x25519_public, sess.ed25519_private_key)
    };
    let wrapped_ep = private_talk_lib::crypto::keys::wrap_epoch_key_for_recipient(
        cid, 1, &epoch_key, uid, &pub_enc, uid, &ed_priv,
    ).unwrap();
    {
        let mut store = client.local_store.lock().unwrap();
        store.conversations.insert(
            cid,
            ConversationRow {
                id: cid,
                is_group: false,
                name: None,
                direct_pair_key: None,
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
            conversation_id: cid,
            user_id: uid,
            joined_at: Utc::now(),
            added_by: uid,
        });
        store.member_keys.push(private_talk_lib::supabase::ConversationMemberKeyRow {
            conversation_id: cid,
            epoch: 1,
            recipient_id: uid,
            distributor_id: uid,
            ephemeral_pub_key: wrapped_ep.ephemeral_pub_key.to_vec(),
            nonce: wrapped_ep.nonce.to_vec(),
            wrapped_key: wrapped_ep.wrapped_key.to_vec(),
            signature: wrapped_ep.signature.to_vec(),
            created_at: Utc::now(),
        });
    }
    state
        .session
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .cached_epoch_keys
        .insert(epoch_cache_key(cid, 1), *epoch_key);
    let _sent = message_send_core(&state, &cid.to_string(), Some("secret history".into()), None, None, None)
        .await
        .expect("send");

    // Wrong current password fails closed
    let bad_pw_err = auth_change_password_core(&state, "WrongPassword!", "NewPassword123!")
        .await
        .expect_err("wrong current password must fail");
    assert_eq!(bad_pw_err.code, "INVALID_CREDENTIALS");

    // Generate recovery key 1, then regenerate key 2 (invalidating key 1)
    assert!(!auth_recovery_key_status_core(&state).await.unwrap().has_recovery_key);
    let rec1 = auth_generate_recovery_key_core(&state, "InitialPassword123!")
        .await
        .expect("gen rec1");
    let rec2 = auth_generate_recovery_key_core(&state, "InitialPassword123!")
        .await
        .expect("gen rec2");
    assert_ne!(rec1.recovery_key, rec2.recovery_key);
    assert!(auth_recovery_key_status_core(&state).await.unwrap().has_recovery_key);

    // Change password -> sign out -> sign in with new password
    auth_change_password_core(&state, "InitialPassword123!", "RotatedPassword456!")
        .await
        .expect("change password");
    auth_logout_core(&state).await.expect("logout");
    auth_login_core(
        &state,
        LoginArgs {
            username: "alice_rec".to_string(),
            password: "RotatedPassword456!".to_string(),
        },
    )
    .await
    .expect("login with rotated password");

    // Sign out -> old recovery key 1 fails closed; 5 wrong attempts trigger rate limit
    auth_logout_core(&state).await.expect("logout 2");
    let old_rec_err = auth_recover_account_core(&state, "alice_rec", &rec1.recovery_key, "RecoveredPw789!")
        .await
        .expect_err("prior recovery key invalidated");
    assert_eq!(old_rec_err.code, "INVALID_RECOVERY_KEY");

    for _ in 0..4 {
        let _ = auth_recover_account_core(&state, "alice_rec", &rec1.recovery_key, "RecoveredPw789!")
            .await
            .expect_err("bad recovery");
    }
    let locked_err = auth_recover_account_core(&state, "alice_rec", &rec2.recovery_key, "RecoveredPw789!")
        .await
        .expect_err("5th failure locks recovery");
    assert_eq!(locked_err.code, "RECOVERY_RATE_LIMITED");

    // Clear cooldown in store and verify rec2 recovers account + decrypts history
    {
        let mut store = client.local_store.lock().unwrap();
        let b = store.profile_key_backups.get_mut(&uid).unwrap();
        b.recovery_failed_attempts = 0;
        b.recovery_locked_until = None;
    }
    auth_recover_account_core(&state, "alice_rec", &rec2.recovery_key, "RecoveredPw789!")
        .await
        .expect("recover with rec2");
    let loaded = message_load_initial_core(&state, &cid.to_string(), 50)
        .await
        .expect("load history after recovery");
    assert_eq!(loaded.messages.len(), 1);
    assert_eq!(loaded.messages[0].text.as_deref(), Some("secret history"));
}

#[test]
fn us8_mentions_only_notification_matrix_and_word_boundaries() {
    use private_talk_lib::commands::{message_mentions_user, should_notify_for_message};
    use private_talk_lib::platform::dpapi::ConversationAlertMode;

    // Word-boundary @mention matching
    assert!(message_mentions_user(Some("Hey @Alice check this"), "alice"));
    assert!(message_mentions_user(Some("@alice!"), "alice"));
    assert!(!message_mentions_user(Some("hi @alice2"), "alice"));
    assert!(!message_mentions_user(Some("email bob@alice.com"), "alice"));

    let me = Uuid::new_v4();
    let other = Uuid::new_v4();

    // All: notifies unfocused unless own
    assert!(should_notify_for_message(ConversationAlertMode::All, false, false, other, me, false, false));
    assert!(should_notify_for_message(ConversationAlertMode::All, true, false, other, me, false, false));
    assert!(!should_notify_for_message(ConversationAlertMode::All, false, true, other, me, false, false));
    assert!(!should_notify_for_message(ConversationAlertMode::All, false, false, me, me, true, false));

    // MentionsOnly: silent on regular msg, notifies on @mention/reply when unlocked, silent when locked
    assert!(!should_notify_for_message(ConversationAlertMode::MentionsOnly, false, false, other, me, false, false));
    assert!(should_notify_for_message(ConversationAlertMode::MentionsOnly, false, false, other, me, true, false));
    assert!(!should_notify_for_message(ConversationAlertMode::MentionsOnly, true, false, other, me, true, false));

    // Muted: always silent
    assert!(!should_notify_for_message(ConversationAlertMode::Muted, false, false, other, me, true, false));
}

#[tokio::test]
async fn us8_compute_total_unread_excludes_only_muted() {
    use private_talk_lib::commands::compute_total_unread;
    use private_talk_lib::platform::dpapi::ConversationAlertMode;

    let (_dir, state, uid, c_all, _, _) = setup_loopback_chat_state();
    let bob = Uuid::new_v4();
    let c_mentions = Uuid::new_v4();
    let c_muted = Uuid::new_v4();
    {
        let mut store = state.supabase.local_store.lock().unwrap();
        for cid in [c_mentions, c_muted] {
            store.conversations.insert(
                cid,
                ConversationRow {
                    id: cid,
                    is_group: true,
                    name: Some("g".into()),
                    direct_pair_key: None,
                    host_id: Some(uid),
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
        }
        for cid in [c_all, c_mentions, c_muted] {
            store.messages.push(MessageRow {
                id: Uuid::new_v4(),
                conversation_id: cid,
                sender_id: bob,
                epoch: 1,
                ciphertext: Some(vec![1]),
                nonce: Some(vec![1; 12]),
                signature: Some(vec![1; 64]),
                media_object_path: None,
                is_edited: false,
                edited_at: None,
                is_removed: false,
                removed_at: None,
                expires_at: None,
                created_at: Utc::now(),
            });
        }
    }

    state
        .mutate_session_for_user(uid, move |s| {
            s.conversation_alert_modes.insert(c_all, ConversationAlertMode::All);
            s.conversation_alert_modes.insert(c_mentions, ConversationAlertMode::MentionsOnly);
            s.conversation_alert_modes.insert(c_muted, ConversationAlertMode::Muted);
        })
        .await
        .unwrap();

    let sess = state.active_session().unwrap();
    let total = compute_total_unread(&state, &sess).await.unwrap();
    assert_eq!(total, 2, "All + MentionsOnly must count, Muted must be excluded");
}

#[tokio::test]
async fn us5_unlock_resets_stuck_sending_outbox_to_queued() {
    use private_talk_lib::commands::auth::{
        auth_lock_session_core, auth_register_core, auth_unlock_session_core, RegisterArgs,
    };
    use private_talk_lib::commands::outbox::{outbox_enqueue_core, outbox_list_core};
    use private_talk_lib::platform::dpapi::OutboxStatus;

    let dir = tempdir().expect("tempdir");
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    let prof = auth_register_core(
        &state,
        RegisterArgs {
            username: "alice_stuck".into(),
            password: "Pw123456!".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .unwrap();
    let uid = Uuid::parse_str(&prof.id).unwrap();
    let cid = Uuid::new_v4();

    let item = outbox_enqueue_core(
        &state,
        &cid.to_string(),
        Some("stuck mid-send".into()),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    state
        .mutate_session_for_user(uid, move |s| {
            if let Some(e) = s.outbox.iter_mut().find(|e| e.client_id.to_string() == item.client_id) {
                e.status = OutboxStatus::Sending;
            }
        })
        .await
        .unwrap();

    auth_lock_session_core(&state).await.unwrap();
    auth_unlock_session_core(&state, "Pw123456!").await.unwrap();

    let listed = outbox_list_core(&state, None).await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].status, OutboxStatus::Queued);
}
