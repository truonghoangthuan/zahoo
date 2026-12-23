use std::collections::HashMap;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chrono::Utc;
use tempfile::tempdir;
use uuid::Uuid;

use private_talk_lib::commands::messages::{
    attachment_stage_preview_core, conversation_list_shared_items_core, message_edit_core,
    message_list_core, message_remove_core, message_send_core, PastedAttachmentInput,
};
use private_talk_lib::commands::outbox::{outbox_enqueue_batch_core, outbox_flush_headless};
use private_talk_lib::commands::{AppState, AttachmentKind, OutboxBatchItemInput};
use private_talk_lib::crypto::keys::{generate_epoch_key, IdentityKeyPair};
use private_talk_lib::platform::dpapi::{
    epoch_cache_key, AvailabilityStatus, DpapiProtectedSession, OutboxStatus,
};
use private_talk_lib::supabase::{
    ConversationMemberRow, ConversationRow, ProfileRow, SupabaseClient,
};

fn setup_test_state() -> (tempfile::TempDir, AppState, Uuid, Uuid) {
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

    (dir, state, uid, cid)
}

#[tokio::test]
async fn us1_stage_preview_enforces_lock_limits_per_item_errors_and_zero_temp_files() {
    let (dir, state, _uid, _cid) = setup_test_state();

    let png_bytes: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H',
        b'D', b'R',
    ];
    let img_path = dir.path().join("photo.png");
    let empty_path = dir.path().join("empty.txt");
    let big_path = dir.path().join("oversize.bin");
    std::fs::write(&img_path, png_bytes).expect("write png");
    std::fs::write(&empty_path, b"").expect("write empty");
    {
        let f = std::fs::File::create(&big_path).expect("create big");
        f.set_len(52_428_801).expect("set_len");
    }

    let before_entries: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(Result::ok)
        .map(|e| e.file_name())
        .collect();

    let previews = attachment_stage_preview_core(
        &state,
        vec![
            img_path.to_string_lossy().to_string(),
            empty_path.to_string_lossy().to_string(),
            big_path.to_string_lossy().to_string(),
        ],
    )
    .await
    .expect("stage preview");

    assert_eq!(previews.len(), 3);
    assert_eq!(previews[0].kind, AttachmentKind::Image);
    assert!(previews[0]
        .preview_data_url
        .as_deref()
        .unwrap_or("")
        .starts_with("data:image/png;base64,"));
    assert!(previews[0].error.is_none());
    assert!(previews[1].error.is_some());
    assert!(previews[2].error.is_some());

    let after_entries: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(Result::ok)
        .map(|e| e.file_name())
        .collect();
    assert_eq!(before_entries, after_entries);

    // Cap at 10 paths
    let eleven: Vec<String> = (0..11)
        .map(|_| img_path.to_string_lossy().to_string())
        .collect();
    let cap_err = attachment_stage_preview_core(&state, eleven)
        .await
        .unwrap_err();
    assert_eq!(cap_err.code, "TOO_MANY_ATTACHMENTS");

    // Locked session rejected fail-closed
    state.session.lock().unwrap().as_mut().unwrap().is_locked = true;
    let locked_err = attachment_stage_preview_core(
        &state,
        vec![img_path.to_string_lossy().to_string()],
    )
    .await
    .unwrap_err();
    assert_eq!(locked_err.code, "SESSION_LOCKED");
}

#[tokio::test]
async fn us1_outbox_batch_enforces_bounds_fifo_ordering_and_partial_failure() {
    let (dir, state, _uid, cid) = setup_test_state();
    let cid_str = cid.to_string();

    // Empty batch rejected
    let empty_err = outbox_enqueue_batch_core(&state, &cid_str, vec![])
        .await
        .unwrap_err();
    assert_eq!(empty_err.code, "INVALID_BATCH");

    // >10 items rejected
    let too_many: Vec<OutboxBatchItemInput> = (0..11)
        .map(|i| OutboxBatchItemInput {
            text: Some(format!("msg {i}")),
            attachment_path: None,
            reply_to_message_id: None,
            pasted_attachment: None,
            pasted_blob_id: None,
            attachment_width: None,
            attachment_height: None,
            link_preview: None,
            reply_quote_text: None,
            attachment_is_spoiler: false,
        })
        .collect();
    let over_err = outbox_enqueue_batch_core(&state, &cid_str, too_many)
        .await
        .unwrap_err();
    assert_eq!(over_err.code, "INVALID_BATCH");

    // 150 MiB aggregate pasted cap (4 x 40 MiB = 160 MiB > 150 MiB)
    let forty_mb_b64 = B64.encode(vec![0xAAu8; 40 * 1024 * 1024]);
    let over_ram: Vec<OutboxBatchItemInput> = (0..4)
        .map(|i| OutboxBatchItemInput {
            text: None,
            attachment_path: None,
            reply_to_message_id: None,
            pasted_attachment: Some(PastedAttachmentInput {
                file_name: format!("pasted-{i}.bin"),
                mime_type: "application/octet-stream".to_string(),
                bytes_base64: forty_mb_b64.clone(),
            }),
            pasted_blob_id: None,
            attachment_width: None,
            attachment_height: None,
            link_preview: None,
            reply_quote_text: None,
            attachment_is_spoiler: false,
        })
        .collect();
    let ram_err = outbox_enqueue_batch_core(&state, &cid_str, over_ram)
        .await
        .unwrap_err();
    assert_eq!(ram_err.code, "FILE_TOO_LARGE");

    // Partial failure: 5 files (#1, #2, #3 deleted before flush, #4, #5)
    let mut paths = Vec::new();
    for i in 1..=5 {
        let p = dir.path().join(format!("doc-{i}.txt"));
        std::fs::write(&p, format!("payload-{i}").as_bytes()).expect("write doc");
        paths.push(p);
    }

    let batch: Vec<OutboxBatchItemInput> = paths
        .iter()
        .enumerate()
        .map(|(idx, p)| OutboxBatchItemInput {
            text: if idx == 0 {
                Some("batch caption".to_string())
            } else {
                None
            },
            attachment_path: Some(p.to_string_lossy().to_string()),
            reply_to_message_id: None,
            pasted_attachment: None,
            pasted_blob_id: None,
            attachment_width: None,
            attachment_height: None,
            link_preview: None,
            reply_quote_text: None,
            attachment_is_spoiler: false,
        })
        .collect();

    let queued = outbox_enqueue_batch_core(&state, &cid_str, batch)
        .await
        .expect("enqueue batch");
    assert_eq!(queued.len(), 5);

    // Delete file #3 on disk before flush
    std::fs::remove_file(&paths[2]).expect("delete #3");

    outbox_flush_headless(&state).await.expect("flush");

    let sess = state.active_session().unwrap();
    assert_eq!(sess.outbox.len(), 1);
    assert_eq!(sess.outbox[0].status, OutboxStatus::Failed);
    assert_eq!(sess.outbox[0].attachment_file_name.as_deref(), Some("doc-3.txt"));

    let msgs = message_list_core(&state, &cid_str, 50, None, None)
        .await
        .expect("list messages");
    assert_eq!(msgs.len(), 4);
    let names: Vec<_> = msgs
        .iter()
        .filter_map(|m| m.attachment.as_ref().map(|a| a.file_name.as_str()))
        .collect();
    assert_eq!(names, vec!["doc-1.txt", "doc-2.txt", "doc-4.txt", "doc-5.txt"]);
    assert_eq!(msgs[0].text.as_deref(), Some("batch caption"));
}

#[tokio::test]
async fn us2_shared_items_hydrates_history_filters_schemes_and_clears_on_lock() {
    let (dir, state, _uid, cid) = setup_test_state();
    let cid_str = cid.to_string();

    let pdf_path = dir.path().join("spec.pdf");
    let ps1_path = dir.path().join("deploy.ps1");
    let png_path = dir.path().join("diagram.png");
    std::fs::write(&pdf_path, b"%PDF-1.7\nok").unwrap();
    std::fs::write(&ps1_path, b"Write-Host 'hi'").unwrap();
    std::fs::write(
        &png_path,
        &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D],
    )
    .unwrap();

    message_send_core(&state, &cid_str, None, Some(pdf_path.to_string_lossy().to_string()), None, None)
        .await
        .expect("send pdf");
    message_send_core(&state, &cid_str, None, Some(ps1_path.to_string_lossy().to_string()), None, None)
        .await
        .expect("send ps1");
    message_send_core(&state, &cid_str, None, Some(png_path.to_string_lossy().to_string()), None, None)
        .await
        .expect("send png");

    let link_msg = message_send_core(
        &state,
        &cid_str,
        Some("Check https://example.com/docs and http://localhost:1420/test, ignore javascript:alert(1) file:///C:/a data:text/html,hi".to_string()),
        None,
        None,
        None,
    )
    .await
    .expect("send links");

    let removed_link = message_send_core(
        &state,
        &cid_str,
        Some("Secret https://removed.example.org".to_string()),
        None,
        None,
        None,
    )
    .await
    .expect("send removed link");

    for i in 0..60 {
        message_send_core(&state, &cid_str, Some(format!("filler {i}")), None, None, None)
            .await
            .expect("send filler");
    }

    message_remove_core(&state, &removed_link.id)
        .await
        .expect("remove link msg");

    // Simulate cold SearchIndex
    state.clear_ephemeral_caches();
    assert_eq!(state.search_index.entry_count(), 0);

    let shared = conversation_list_shared_items_core(&state, &cid_str)
        .await
        .expect("list shared items");
    assert_eq!(shared.media.len(), 1);
    assert_eq!(shared.media[0].file_name, "diagram.png");
    assert_eq!(shared.files.len(), 2);
    assert_eq!(shared.files[0].file_name, "deploy.ps1");
    assert!(shared.files[0].is_executable);
    assert_eq!(shared.files[1].file_name, "spec.pdf");
    assert!(!shared.files[1].is_executable);

    let urls: Vec<&str> = shared.links.iter().map(|l| l.url.as_str()).collect();
    assert_eq!(urls, vec!["https://example.com/docs", "http://localhost:1420/test"]);

    // Edit updates extracted links
    message_edit_core(
        &state,
        &link_msg.id,
        "Updated https://updated.example.com/page",
    )
    .await
    .expect("edit link msg");
    let shared_after_edit = conversation_list_shared_items_core(&state, &cid_str)
        .await
        .expect("list shared after edit");
    assert_eq!(shared_after_edit.links.len(), 1);
    assert_eq!(shared_after_edit.links[0].url, "https://updated.example.com/page");

    // Non-member denied
    let other_cid = Uuid::new_v4();
    let non_member_err = conversation_list_shared_items_core(&state, &other_cid.to_string())
        .await
        .unwrap_err();
    assert_eq!(non_member_err.code, "FORBIDDEN");

    // Locked session denied and cache cleared
    state.clear_ephemeral_caches();
    assert_eq!(state.search_index.entry_count(), 0);
    state.session.lock().unwrap().as_mut().unwrap().is_locked = true;
    let locked_err = conversation_list_shared_items_core(&state, &cid_str)
        .await
        .unwrap_err();
    assert_eq!(locked_err.code, "SESSION_LOCKED");
}

#[tokio::test]
async fn us3_presence_status_validation_dnd_silence_and_lock_away_lifecycle() {
    use private_talk_lib::commands::auth::{
        auth_lock_session_core, auth_logout_core, auth_unlock_session_core,
    };
    use private_talk_lib::commands::realtime::presence_set_status_core;
    use private_talk_lib::commands::should_notify_for_message;
    use private_talk_lib::crypto::kdf::derive_key_wrapping_key;
    use private_talk_lib::crypto::keys::{wrap_private_key_bundle, IdentityKeyPair};
    use private_talk_lib::platform::dpapi::ConversationAlertMode;

    let (_dir, state, uid, _cid) = setup_test_state();

    // Prepare wrapped keys on session so Quick Lock + Unlock works
    let salt = [7u8; 16];
    let wrap_key = derive_key_wrapping_key("secret-pass", &salt).unwrap();
    let keys = IdentityKeyPair::generate();
    let wrapped = wrap_private_key_bundle(&keys, &wrap_key).unwrap();
    {
        let mut guard = state.session.lock().unwrap();
        let sess = guard.as_mut().unwrap();
        sess.x25519_private_key = keys.x25519_private;
        sess.ed25519_private_key = keys.ed25519_private;
        sess.wrapped_priv_keys = Some(wrapped);
        sess.kdf_salt = Some(salt.to_vec());
    }

    // Reject Offline manual selection
    let off_err = presence_set_status_core(&state, AvailabilityStatus::Offline, None)
        .await
        .unwrap_err();
    assert_eq!(off_err.code, "INVALID_AVAILABILITY");

    // Reject > 60 Unicode scalar chars
    let long_note = "a".repeat(61);
    let note_err = presence_set_status_core(&state, AvailabilityStatus::Busy, Some(long_note))
        .await
        .unwrap_err();
    assert_eq!(note_err.code, "INVALID_STATUS_NOTE");

    // Strip control / newline chars and accept <= 60 chars
    let res = presence_set_status_core(
        &state,
        AvailabilityStatus::Dnd,
        Some("  Deep\n\twork \r\n ".to_string()),
    )
    .await
    .expect("set dnd");
    assert_eq!(res.availability, AvailabilityStatus::Dnd);
    assert_eq!(res.status_note.as_deref(), Some("Deepwork"));

    // DND suppresses all notifications regardless of All / MentionsOnly / mention
    let other = Uuid::new_v4();
    assert!(!should_notify_for_message(
        ConversationAlertMode::All,
        false,
        false,
        other,
        uid,
        true,
        true,
    ));
    assert!(!should_notify_for_message(
        ConversationAlertMode::MentionsOnly,
        false,
        false,
        other,
        uid,
        true,
        true,
    ));

    // Quick Lock broadcasts Away with status_note = None without overwriting saved DND
    auth_lock_session_core(&state).await.expect("lock");
    let locked_presence = state.realtime.get_user_presence(uid);
    assert_eq!(locked_presence.availability, AvailabilityStatus::Away);
    assert_eq!(locked_presence.status_note, None);

    // Reject presence_set_status while locked
    let locked_err = presence_set_status_core(&state, AvailabilityStatus::Available, None)
        .await
        .unwrap_err();
    assert_eq!(locked_err.code, "SESSION_LOCKED");

    // Unlock restores saved DND + note
    let restored = auth_unlock_session_core(&state, "secret-pass")
        .await
        .expect("unlock");
    assert_eq!(restored.my_availability, AvailabilityStatus::Dnd);
    assert_eq!(restored.my_status_note.as_deref(), Some("Deepwork"));
    let unlocked_presence = state.realtime.get_user_presence(uid);
    assert_eq!(unlocked_presence.availability, AvailabilityStatus::Dnd);
    assert_eq!(unlocked_presence.status_note.as_deref(), Some("Deepwork"));

    // Sign Out clears presence
    auth_logout_core(&state).await.expect("logout");
    assert_eq!(
        state.realtime.get_user_presence(uid).availability,
        AvailabilityStatus::Offline
    );
}

#[tokio::test]
async fn us4_expanded_emoji_catalog_reactions_attribution_and_fail_closed_validation() {
    use private_talk_lib::commands::messages::{
        hydrate_reactions_for_messages, message_toggle_reaction_core,
    };
    use private_talk_lib::crypto::aead::{
        encrypt_and_sign_reaction, verify_and_decrypt_reaction, DecryptionStatus,
        EncryptedReactionEnvelope,
    };
    use private_talk_lib::crypto::emoji_catalog::{
        is_valid_reaction_emoji, REACTION_EMOJI_CATALOG,
    };
    use private_talk_lib::crypto::keys::{generate_epoch_key, IdentityKeyPair};

    let (_dir, state, uid, cid) = setup_test_state();
    let cid_str = cid.to_string();

    // Catalog is a superset >= 200 and includes expanded catalog emojis like 💡
    assert!(REACTION_EMOJI_CATALOG.len() >= 200);
    assert!(is_valid_reaction_emoji("💡"));
    assert!(!is_valid_reaction_emoji("👍👍"));
    assert!(!is_valid_reaction_emoji("not-an-emoji"));
    assert!(!is_valid_reaction_emoji("👍\n"));

    // Crypto roundtrip + tamper rejection
    let epoch_key = generate_epoch_key();
    let keys = IdentityKeyPair::generate();
    let msg_id = Uuid::new_v4();
    let env = EncryptedReactionEnvelope {
        emojis: vec!["💡".to_string()],
    };
    let enc = encrypt_and_sign_reaction(
        cid,
        msg_id,
        uid,
        1,
        &epoch_key,
        &keys.ed25519_private,
        &env,
    )
    .expect("encrypt expanded emoji");
    let dec = verify_and_decrypt_reaction(
        cid,
        msg_id,
        uid,
        1,
        &epoch_key,
        &keys.ed25519_public,
        &enc.nonce,
        &enc.ciphertext,
        &enc.signature,
    )
    .expect("decrypt expanded emoji");
    assert_eq!(dec.emojis, vec!["💡".to_string()]);

    let mut bad_ct = enc.ciphertext.clone();
    bad_ct[0] ^= 0xFF;
    let tamper_err = verify_and_decrypt_reaction(
        cid,
        msg_id,
        uid,
        1,
        &epoch_key,
        &keys.ed25519_public,
        &enc.nonce,
        &bad_ct,
        &enc.signature,
    )
    .unwrap_err();
    assert_eq!(tamper_err, DecryptionStatus::VerificationFailed);

    // Send a message, toggle an expanded catalog emoji, and verify reactor attribution
    let sent = message_send_core(&state, &cid_str, Some("React to me".to_string()), None, None, None)
        .await
        .expect("send msg");

    let invalid_err = message_toggle_reaction_core(&state, &cid_str, &sent.id, "not-an-emoji")
        .await
        .unwrap_err();
    assert_eq!(invalid_err.code, "INVALID_REACTION");

    let summary = message_toggle_reaction_core(&state, &cid_str, &sent.id, "💡")
        .await
        .expect("toggle catalog emoji");
    assert_eq!(summary.len(), 1);
    assert_eq!(summary[0].emoji, "💡");
    assert_eq!(summary[0].count, 1);
    assert!(summary[0].reacted_by_me);
    assert_eq!(summary[0].reactors.len(), 1);
    assert_eq!(summary[0].reactors[0].user_id, uid.to_string());
    assert_eq!(summary[0].reactors[0].display_name, "Alice");

    let sess = state.active_session().unwrap();
    let hydrated = hydrate_reactions_for_messages(
        &state,
        &sess,
        cid,
        &[Uuid::parse_str(&sent.id).unwrap()],
    )
    .await
    .expect("hydrate");
    assert_eq!(hydrated.len(), 1);
}

#[tokio::test]
async fn us5_bookmarks_dpapi_verification_edit_refresh_pruning_and_lock_logout() {
    use private_talk_lib::commands::auth::{auth_lock_session_core, auth_logout_core};
    use private_talk_lib::commands::messages::{
        bookmark_list_core, bookmark_toggle_core, MAX_SAVED_BOOKMARKS,
    };
    use private_talk_lib::platform::dpapi::{load_session_from_path, SavedBookmarkEntry};

    let (dir, state, uid, cid) = setup_test_state();
    let cid_str = cid.to_string();

    let m1 = message_send_core(&state, &cid_str, Some("Original note".to_string()), None, None, None)
        .await
        .expect("send m1");
    let m2 = message_send_core(&state, &cid_str, Some("Second note".to_string()), None, None, None)
        .await
        .expect("send m2");

    let toggle1 = bookmark_toggle_core(&state, &cid_str, &m1.id)
        .await
        .expect("bookmark m1");
    assert!(toggle1.saved);
    assert_eq!(toggle1.bookmarked_message_ids, vec![m1.id.clone()]);

    bookmark_toggle_core(&state, &cid_str, &m2.id)
        .await
        .expect("bookmark m2");

    // Sealed in session.dpapi
    let on_disk = load_session_from_path(&dir.path().join("session.dpapi"))
        .expect("dpapi load")
        .expect("session present");
    assert_eq!(on_disk.saved_bookmarks.len(), 2);

    // Edit m1 -> bookmark_list reflects updated text
    message_edit_core(&state, &m1.id, "Edited note")
        .await
        .expect("edit m1");
    let list = bookmark_list_core(&state).await.expect("bookmark list");
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].message_id, m2.id); // newest-saved first
    assert_eq!(list[1].text_preview.as_deref(), Some("Edited note"));

    // Remove m2 -> automatically pruned
    message_remove_core(&state, &m2.id)
        .await
        .expect("remove m2");
    let list_after_rm = bookmark_list_core(&state).await.expect("list after remove");
    assert_eq!(list_after_rm.len(), 1);
    assert_eq!(list_after_rm[0].message_id, m1.id);

    // Removed message cannot be bookmarked
    let rm_err = bookmark_toggle_core(&state, &cid_str, &m2.id)
        .await
        .unwrap_err();
    assert_eq!(rm_err.code, "MESSAGE_REMOVED");

    // Non-member rejected
    let other_cid = Uuid::new_v4();
    let forbid_err = bookmark_toggle_core(&state, &other_cid.to_string(), &m1.id)
        .await
        .unwrap_err();
    assert_eq!(forbid_err.code, "FORBIDDEN");

    // Enforce max 500 bookmarks
    state
        .mutate_session_for_user(uid, move |cur| {
            cur.saved_bookmarks.clear();
            for _ in 0..MAX_SAVED_BOOKMARKS {
                cur.saved_bookmarks.push(SavedBookmarkEntry {
                    conversation_id: cid,
                    message_id: Uuid::new_v4(),
                    sender_id: uid,
                    sender_display_name: "Alice".to_string(),
                    text_preview: Some("x".to_string()),
                    attachment_file_name: None,
                    attachment_is_spoiler: false,
                    expires_at: None,
                    message_created_at: Utc::now(),
                    saved_at: Utc::now(),
                });
            }
        })
        .await
        .unwrap();
    let cap_err = bookmark_toggle_core(&state, &cid_str, &m1.id)
        .await
        .unwrap_err();
    assert_eq!(cap_err.code, "BOOKMARK_LIMIT_REACHED");

    // Quick Lock fails closed
    auth_lock_session_core(&state).await.expect("lock");
    let lock_err = bookmark_list_core(&state).await.unwrap_err();
    assert_eq!(lock_err.code, "SESSION_LOCKED");

    // Sign Out purges all bookmarks
    auth_logout_core(&state).await.expect("logout");
    assert!(load_session_from_path(&dir.path().join("session.dpapi"))
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn us6_timed_mutes_expiry_restore_archive_and_unread_count() {
    use chrono::Duration;
    use private_talk_lib::commands::{
        compute_total_unread, preferences_update_extended_core, reconcile_expired_timed_mutes,
        resolve_effective_alert_mode, PreferencesUpdatePatch, TimedMuteDto,
    };
    use private_talk_lib::platform::dpapi::ConversationAlertMode;

    let (_dir, state, uid, cid) = setup_test_state();
    let cid_str = cid.to_string();

    // Reject previous_mode == Muted
    let mut bad_mutes = HashMap::new();
    bad_mutes.insert(
        cid_str.clone(),
        TimedMuteDto {
            muted_until: Utc::now() + Duration::hours(1),
            previous_mode: ConversationAlertMode::Muted,
        },
    );
    let invalid_err = preferences_update_extended_core(
        &state,
        PreferencesUpdatePatch {
            timed_mutes: Some(bad_mutes),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(invalid_err.code, "INVALID_PREFERENCE");

    // Set timed mute with previous_mode = MentionsOnly
    let future_until = Utc::now() + Duration::hours(1);
    let mut valid_mutes = HashMap::new();
    valid_mutes.insert(
        cid_str.clone(),
        TimedMuteDto {
            muted_until: future_until,
            previous_mode: ConversationAlertMode::MentionsOnly,
        },
    );
    preferences_update_extended_core(
        &state,
        PreferencesUpdatePatch {
            timed_mutes: Some(valid_mutes),
            archived_conversation_ids: Some(vec![cid_str.clone()]),
            ..Default::default()
        },
    )
    .await
    .expect("set timed mute and archive");

    let sess = state.active_session().unwrap();
    assert_eq!(
        resolve_effective_alert_mode(&sess, cid, future_until - Duration::seconds(10)),
        ConversationAlertMode::Muted
    );
    assert_eq!(
        resolve_effective_alert_mode(&sess, cid, future_until + Duration::seconds(1)),
        ConversationAlertMode::MentionsOnly
    );
    assert_eq!(sess.archived_conversation_ids, vec![cid]);

    // compute_total_unread honors active timed mute (returns 0 while muted)
    let unread_while_muted = compute_total_unread(&state, &sess).await.unwrap();
    assert_eq!(unread_while_muted, 0);

    // Reconcile expired timed mute restores MentionsOnly and removes timed_mute entry
    let expired = reconcile_expired_timed_mutes(&state, uid, future_until + Duration::seconds(5))
        .await
        .expect("reconcile");
    assert!(expired);
    let after = state.active_session().unwrap();
    assert!(after.timed_mutes.is_empty());
    assert_eq!(
        after.conversation_alert_modes.get(&cid),
        Some(&ConversationAlertMode::MentionsOnly)
    );
}

#[test]
fn us7_startup_naming_command_quoting_flags_and_hkcu_roundtrip() {
    use std::path::Path;
    use private_talk_lib::platform::startup::{
        format_startup_command, legacy_startup_value_name, should_start_minimized,
        startup_value_name,
    };

    assert_eq!(startup_value_name(None), "Zahoo");
    assert_eq!(startup_value_name(Some("alice")), "Zahoo_alice");
    assert_eq!(startup_value_name(Some("bob/work!")), "Zahoo_bobwork");
    assert_eq!(legacy_startup_value_name(None), "Bloop");
    assert_eq!(legacy_startup_value_name(Some("alice")), "Bloop_alice");

    let cmd = format_startup_command(Path::new("C:\\Program Files\\Zahoo\\zahoo.exe"));
    assert_eq!(cmd, "\"C:\\Program Files\\Zahoo\\zahoo.exe\" --startup-minimized");

    assert!(should_start_minimized(["zahoo.exe", "--startup-minimized"]));
    assert!(!should_start_minimized(["zahoo.exe"]));

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use private_talk_lib::platform::startup::{
            is_launch_at_startup_enabled_in_subkey, migrate_legacy_startup_entry_in_subkey,
            set_launch_at_startup_in_subkey,
        };
        let subkey_w: Vec<u16> = std::ffi::OsStr::new("Software\\ZahooTestStartup")
            .encode_wide()
            .chain(Some(0))
            .collect();
        let profile = format!("t_{}", Uuid::new_v4().simple());
        let val_name = startup_value_name(Some(&profile));
        let legacy_name = legacy_startup_value_name(Some(&profile));
        let exe = Path::new("C:\\Program Files\\Zahoo\\zahoo.exe");
        let old_exe = Path::new("C:\\Program Files\\Bloop\\bloop.exe");

        assert!(!is_launch_at_startup_enabled_in_subkey(&subkey_w, &val_name).unwrap());
        set_launch_at_startup_in_subkey(&subkey_w, &val_name, true, exe).unwrap();
        assert!(is_launch_at_startup_enabled_in_subkey(&subkey_w, &val_name).unwrap());
        set_launch_at_startup_in_subkey(&subkey_w, &val_name, false, exe).unwrap();
        assert!(!is_launch_at_startup_enabled_in_subkey(&subkey_w, &val_name).unwrap());

        // Legacy Bloop entry migrates cleanly to Zahoo and removes the stale Bloop entry.
        set_launch_at_startup_in_subkey(&subkey_w, &legacy_name, true, old_exe).unwrap();
        assert!(is_launch_at_startup_enabled_in_subkey(&subkey_w, &legacy_name).unwrap());
        let migrated = migrate_legacy_startup_entry_in_subkey(&subkey_w, false, Some(&profile), exe).unwrap();
        assert!(migrated);
        assert!(is_launch_at_startup_enabled_in_subkey(&subkey_w, &val_name).unwrap());
        assert!(!is_launch_at_startup_enabled_in_subkey(&subkey_w, &legacy_name).unwrap());

        // Cleanup test registry value.
        set_launch_at_startup_in_subkey(&subkey_w, &val_name, false, exe).unwrap();
    }
}

#[tokio::test]
async fn us8_read_receipt_privacy_local_watermark_and_group_at_all() {
    use private_talk_lib::commands::conversations::{
        conversation_list_core, conversation_mark_all_read_core,
    };
    use private_talk_lib::commands::messages::message_mark_seen_core;
    use private_talk_lib::commands::{
        compute_total_unread, message_mentions_user_or_all, preferences_update_extended_core,
        should_notify_for_message, PreferencesUpdatePatch,
    };
    use private_talk_lib::crypto::aead::{encrypt_and_sign_message, EncryptedMessageEnvelope};
    use private_talk_lib::crypto::keys::IdentityKeyPair;
    use private_talk_lib::platform::dpapi::ConversationAlertMode;
    use private_talk_lib::supabase::{MessageRow, ProfileRow};

    let (_dir, state, uid, cid) = setup_test_state();
    let cid_str = cid.to_string();

    // Disable send_read_receipts & show_typing_indicators
    preferences_update_extended_core(
        &state,
        PreferencesUpdatePatch {
            send_read_receipts: Some(false),
            show_typing_indicators: Some(false),
            ..Default::default()
        },
    )
    .await
    .expect("disable read receipts");

    // Insert a peer message into loopback store
    let peer_id = Uuid::new_v4();
    let peer_keys = IdentityKeyPair::generate();
    let msg1_id = Uuid::new_v4();
    let epoch_key = state
        .active_session()
        .unwrap()
        .cached_epoch_keys
        .values()
        .next()
        .copied()
        .unwrap();
    let enc1 = encrypt_and_sign_message(
        cid,
        msg1_id,
        1,
        &epoch_key,
        &peer_keys.ed25519_private,
        &EncryptedMessageEnvelope {
            text: Some("hello".to_string()),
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
    )
    .unwrap();

    {
        let mut store = state.supabase.local_store.lock().unwrap();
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
        store.messages.push(MessageRow {
            id: msg1_id,
            conversation_id: cid,
            sender_id: peer_id,
            epoch: 1,
            nonce: Some(enc1.nonce.to_vec()),
            ciphertext: Some(enc1.ciphertext),
            signature: Some(enc1.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: Utc::now(),
        });
    }

    // Mark seen with send_read_receipts = false -> 0 rows in message_reads, local unread = 0
    message_mark_seen_core(&state, &cid_str, &msg1_id.to_string())
        .await
        .expect("mark seen locally");
    assert_eq!(state.supabase.local_store.lock().unwrap().reads.len(), 0);
    let convs = conversation_list_core(&state).await.expect("list convs");
    assert_eq!(convs[0].unread_count, 0);
    assert_eq!(
        compute_total_unread(&state, &state.active_session().unwrap())
            .await
            .unwrap(),
        0
    );

    // New peer message arrives -> local unread increments to 1
    let msg2_id = Uuid::new_v4();
    let enc2 = encrypt_and_sign_message(
        cid,
        msg2_id,
        1,
        &epoch_key,
        &peer_keys.ed25519_private,
        &EncryptedMessageEnvelope {
            text: Some("second".to_string()),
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
    )
    .unwrap();
    {
        let mut store = state.supabase.local_store.lock().unwrap();
        store.messages.push(MessageRow {
            id: msg2_id,
            conversation_id: cid,
            sender_id: peer_id,
            epoch: 1,
            nonce: Some(enc2.nonce.to_vec()),
            ciphertext: Some(enc2.ciphertext),
            signature: Some(enc2.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: Utc::now() + chrono::Duration::seconds(1),
        });
    }
    let convs2 = conversation_list_core(&state).await.expect("list convs2");
    assert_eq!(convs2[0].unread_count, 1);

    // Mark all read locally -> still 0 rows in message_reads, unread drops to 0
    conversation_mark_all_read_core(&state)
        .await
        .expect("mark all read locally");
    assert_eq!(state.supabase.local_store.lock().unwrap().reads.len(), 0);
    let convs3 = conversation_list_core(&state).await.expect("list convs3");
    assert_eq!(convs3[0].unread_count, 0);

    // @all whole-token matching: group-only, not substrings, silent when locked/DND/Muted
    assert!(message_mentions_user_or_all(Some("@all deployment"), "alice", true));
    assert!(message_mentions_user_or_all(Some("Hey @ALL!"), "alice", true));
    assert!(!message_mentions_user_or_all(Some("@all"), "alice", false));
    assert!(!message_mentions_user_or_all(Some("@allow"), "alice", true));
    assert!(!message_mentions_user_or_all(Some("a@all.com"), "alice", true));
    assert!(should_notify_for_message(
        ConversationAlertMode::MentionsOnly,
        false,
        false,
        peer_id,
        uid,
        true,
        false,
    ));
    assert!(!should_notify_for_message(
        ConversationAlertMode::MentionsOnly,
        true,
        false,
        peer_id,
        uid,
        true,
        false,
    ));
}

#[tokio::test]
async fn us10_e2ee_group_quick_polls_and_fail_closed_invariants() {
    use private_talk_lib::commands::messages::{
        fetch_and_decrypt_single_message, message_edit_core, message_forward_core,
        message_load_initial_core, poll_close_core, poll_create_core, poll_vote_core,
    };
    use private_talk_lib::crypto::aead::{
        encrypt_and_sign_message, DecryptionStatus, EncryptedMessageEnvelope,
        PollDefinitionEnvelope,
    };
    use private_talk_lib::crypto::keys::IdentityKeyPair;
    use private_talk_lib::platform::dpapi::epoch_cache_key;
    use private_talk_lib::supabase::MessageRow;

    let (_dir, state, uid, dm_cid) = setup_test_state();
    let peer_id = Uuid::new_v4();
    let other_id = Uuid::new_v4();
    let peer_keys = IdentityKeyPair::generate();
    let other_keys = IdentityKeyPair::generate();
    let group_cid = Uuid::new_v4();
    let dm_epoch_key = *state
        .active_session()
        .unwrap()
        .cached_epoch_keys
        .values()
        .next()
        .unwrap();
    let group_epoch_key = [29u8; 32];

    {
        let mut store = state.supabase.local_store.lock().unwrap();
        for (id, uname, name, keys) in [
            (peer_id, "peer", "Peer User", &peer_keys),
            (other_id, "other", "Other Member", &other_keys),
        ] {
            store.profiles.insert(
                id,
                ProfileRow {
                    id,
                    username: uname.to_string(),
                    display_name: name.to_string(),
                    avatar_path: None,
                    public_enc_key: keys.x25519_public.to_vec(),
                    public_sign_key: keys.ed25519_public.to_vec(),
                    share_last_active: true,
                    last_active_at: None,
                    created_at: Utc::now(),
                    updated_at: Utc::now(),
                },
            );
        }
        store.conversations.insert(
            group_cid,
            ConversationRow {
                id: group_cid,
                is_group: true,
                name: Some("Poll Group".to_string()),
                host_id: Some(uid),
                direct_pair_key: None,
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
        for u in [uid, peer_id, other_id] {
            store.members.push(ConversationMemberRow {
                conversation_id: group_cid,
                user_id: u,
                added_by: uid,
                joined_at: Utc::now(),
            });
        }
    }
    state
        .mutate_session_for_user(uid, move |s| {
            s.cached_epoch_keys
                .insert(epoch_cache_key(group_cid, 1), group_epoch_key);
        })
        .await
        .unwrap();

    // 1. DM poll creation rejected (FORBIDDEN)
    let dm_err = poll_create_core(
        &state,
        &dm_cid.to_string(),
        "Lunch?",
        vec!["Tacos".into(), "Sushi".into()],
        false,
    )
    .await
    .unwrap_err();
    assert_eq!(dm_err.code, "FORBIDDEN");

    // 2. Bounds validation
    assert_eq!(
        poll_create_core(&state, &group_cid.to_string(), "   ", vec!["A".into(), "B".into()], false)
            .await
            .unwrap_err()
            .code,
        "INVALID_INPUT"
    );
    assert_eq!(
        poll_create_core(
            &state,
            &group_cid.to_string(),
            &"q".repeat(201),
            vec!["A".into(), "B".into()],
            false,
        )
        .await
        .unwrap_err()
        .code,
        "INVALID_INPUT"
    );
    assert_eq!(
        poll_create_core(&state, &group_cid.to_string(), "Q?", vec!["Only".into()], false)
            .await
            .unwrap_err()
            .code,
        "INVALID_INPUT"
    );
    assert_eq!(
        poll_create_core(
            &state,
            &group_cid.to_string(),
            "Q?",
            (0..7).map(|i| format!("Opt {i}")).collect(),
            false,
        )
        .await
        .unwrap_err()
        .code,
        "INVALID_INPUT"
    );
    assert_eq!(
        poll_create_core(
            &state,
            &group_cid.to_string(),
            "Q?",
            vec!["Valid".into(), "x".repeat(81)],
            false,
        )
        .await
        .unwrap_err()
        .code,
        "INVALID_INPUT"
    );

    // 3. Create valid single-choice group poll & verify zero plaintext in store
    let secret_question = "DeploySecretReleaseWindow";
    let secret_opt_a = "FridaySecretSlot";
    let created = poll_create_core(
        &state,
        &group_cid.to_string(),
        secret_question,
        vec![secret_opt_a.into(), "MondaySlot".into(), "TuesdaySlot".into()],
        false,
    )
    .await
    .expect("create poll");
    assert_eq!(created.poll.as_ref().unwrap().question, secret_question);
    {
        let store = state.supabase.local_store.lock().unwrap();
        let row = store
            .messages
            .iter()
            .find(|m| m.id.to_string() == created.id)
            .unwrap();
        let ct = row.ciphertext.as_ref().unwrap();
        assert!(!ct.windows(secret_question.len()).any(|w| w == secret_question.as_bytes()));
        assert!(!ct.windows(secret_opt_a.len()).any(|w| w == secret_opt_a.as_bytes()));
    }

    // 4. Edit & Forward reject poll messages (INVALID_STATE)
    assert_eq!(
        message_edit_core(&state, &created.id, "edited")
            .await
            .unwrap_err()
            .code,
        "INVALID_STATE"
    );
    assert_eq!(
        message_forward_core(
            &state,
            &group_cid.to_string(),
            &[created.id.clone()],
            &dm_cid.to_string()
        )
        .await
        .unwrap_err()
        .code,
        "INVALID_STATE"
    );

    // 5. Single-choice voting, validation, replace & retract
    assert_eq!(
        poll_vote_core(&state, &group_cid.to_string(), &created.id, vec![5])
            .await
            .unwrap_err()
            .code,
        "INVALID_INPUT"
    );
    assert_eq!(
        poll_vote_core(&state, &group_cid.to_string(), &created.id, vec![0, 1])
            .await
            .unwrap_err()
            .code,
        "INVALID_INPUT"
    );
    let voted1 = poll_vote_core(&state, &group_cid.to_string(), &created.id, vec![0])
        .await
        .expect("vote 0");
    assert_eq!(voted1.options[0].vote_count, 1);
    assert!(voted1.options[0].voted_by_me);
    assert_eq!(voted1.total_voters, 1);

    // Zero plaintext vote in store
    {
        let store = state.supabase.local_store.lock().unwrap();
        let v = &store.poll_votes[0];
        assert!(!v
            .ciphertext
            .windows(b"option_indices".len())
            .any(|w| w == b"option_indices"));
    }

    // Replace vote 0 -> 1
    let voted2 = poll_vote_core(&state, &group_cid.to_string(), &created.id, vec![1])
        .await
        .expect("switch vote");
    assert_eq!(voted2.options[0].vote_count, 0);
    assert_eq!(voted2.options[1].vote_count, 1);

    // Retract vote
    let retracted = poll_vote_core(&state, &group_cid.to_string(), &created.id, vec![])
        .await
        .expect("retract");
    assert_eq!(retracted.total_voters, 0);

    // Cast final vote before close, then tamper check & closure
    poll_vote_core(&state, &group_cid.to_string(), &created.id, vec![2])
        .await
        .expect("vote 2");

    // 6. Unauthorized user cannot close poll (FORBIDDEN)
    let poll_mid = Uuid::parse_str(&created.id).unwrap();
    let other_sig = private_talk_lib::crypto::aead::sign_poll_close(
        group_cid,
        poll_mid,
        other_id,
        1,
        &other_keys.ed25519_private,
    );
    assert!(state
        .supabase
        .insert_poll_closure(
            "tok",
            &private_talk_lib::supabase::PollClosureRow {
                conversation_id: group_cid,
                message_id: poll_mid,
                closed_by: other_id,
                epoch: 1,
                signature: other_sig.to_vec(),
                closed_at: Utc::now(),
            },
        )
        .await
        .is_err());

    // 7. Creator/host closes poll; post-close votes rejected
    let closed = poll_close_core(&state, &group_cid.to_string(), &created.id)
        .await
        .expect("close poll");
    assert!(closed.is_closed);
    assert_eq!(closed.options[2].vote_count, 1);
    assert_eq!(
        poll_vote_core(&state, &group_cid.to_string(), &created.id, vec![0])
            .await
            .unwrap_err()
            .code,
        "POLL_CLOSED"
    );

    // 8. Tampered DM poll fails closed on hydration
    let bad_dm_mid = Uuid::new_v4();
    let bad_dm_enc = encrypt_and_sign_message(
        dm_cid,
        bad_dm_mid,
        1,
        &dm_epoch_key,
        &peer_keys.ed25519_private,
        &EncryptedMessageEnvelope {
            text: None,
            attachment: None,
            reply_to_message_id: None,
            reply_quote_text: None,
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: Some(PollDefinitionEnvelope {
                question: "DM poll?".to_string(),
                options: vec!["A".into(), "B".into()],
                allow_multiple: false,
            }),
            link_preview: None,
            expires_at: None,
            system_notice: None,
        },
    )
    .unwrap();
    {
        let mut store = state.supabase.local_store.lock().unwrap();
        store.messages.push(MessageRow {
            id: bad_dm_mid,
            conversation_id: dm_cid,
            sender_id: peer_id,
            epoch: 1,
            ciphertext: Some(bad_dm_enc.ciphertext),
            nonce: Some(bad_dm_enc.nonce.to_vec()),
            signature: Some(bad_dm_enc.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: Utc::now(),
        });
    }
    let dm_loaded = message_load_initial_core(&state, &dm_cid.to_string(), 50)
        .await
        .expect("load dm");
    let bad_dto = dm_loaded
        .messages
        .iter()
        .find(|m| m.id == bad_dm_mid.to_string())
        .unwrap();
    assert_eq!(bad_dto.status, DecryptionStatus::VerificationFailed);
    assert!(bad_dto.poll.is_none());

    // 9. Single-message decryption (Realtime/pin path) hydrates group polls and fails closed on DM polls
    let created_uuid = Uuid::parse_str(&created.id).unwrap();
    let single_group = fetch_and_decrypt_single_message(&state, group_cid, created_uuid, false)
        .await
        .expect("single group poll");
    assert_eq!(single_group.status, DecryptionStatus::Verified);
    let single_poll = single_group.poll.expect("hydrated poll on single-message decrypt");
    assert_eq!(single_poll.question, "DeploySecretReleaseWindow");
    assert!(single_poll.is_closed);
    assert_eq!(single_poll.options[2].vote_count, 1);

    let single_dm_bad = fetch_and_decrypt_single_message(&state, dm_cid, bad_dm_mid, false)
        .await
        .expect("single dm poll");
    assert_eq!(single_dm_bad.status, DecryptionStatus::VerificationFailed);
    assert!(single_dm_bad.poll.is_none());
}
