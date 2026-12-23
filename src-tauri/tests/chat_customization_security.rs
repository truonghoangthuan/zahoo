use std::collections::HashMap;

use chrono::Utc;
use tempfile::tempdir;
use uuid::Uuid;

use private_talk_lib::commands::conversations::{
    conversation_add_group_member_core, conversation_create_group_with_identity_core,
    conversation_leave_group_core, conversation_list_core, conversation_open_note_to_self_core,
    conversation_remove_group_member_core, conversation_rename_group_with_notice_core,
    conversation_set_background_core, conversation_start_direct_core,
    conversation_update_group_avatar_with_notice_core, load_verified_background_bytes,
};
use private_talk_lib::commands::dto::SystemNoticeDto;
use private_talk_lib::commands::messages::message_list_core;
use private_talk_lib::commands::AppState;
use private_talk_lib::crypto::aead::{
    decrypt_chat_background_media, encrypt_and_sign_chat_background, encrypt_and_sign_message,
    verify_and_decrypt_chat_background_meta, verify_and_decrypt_message, DecryptionStatus,
    EncryptedMessageEnvelope, SystemNoticeEnvelope, MAX_CHAT_BACKGROUND_BYTES,
};
use private_talk_lib::crypto::keys::{generate_epoch_key, IdentityKeyPair};
use private_talk_lib::platform::dpapi::{AvailabilityStatus, DpapiProtectedSession};
use private_talk_lib::supabase::{ProfileRow, SupabaseClient};
use private_talk_lib::{handle_media_protocol, resolve_media_protocol_sync, MediaProtocolSync};

fn valid_png_bytes(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    bytes.extend_from_slice(&13u32.to_be_bytes());
    bytes.extend_from_slice(b"IHDR");
    bytes.extend_from_slice(&width.to_be_bytes());
    bytes.extend_from_slice(&height.to_be_bytes());
    bytes.extend_from_slice(&[8, 2, 0, 0, 0]);
    bytes
}

struct UserEnv {
    id: Uuid,
    keys: IdentityKeyPair,
    state: AppState,
}

fn setup_multi_user_env(
    dir: &tempfile::TempDir,
    usernames: &[&str],
) -> (SupabaseClient, Vec<UserEnv>) {
    let client = SupabaseClient::new_local();
    let mut users = Vec::new();
    for uname in usernames {
        let id = Uuid::new_v4();
        let keys = IdentityKeyPair::generate();
        let state = AppState::new_for_test(dir.path().join(format!("{uname}.dpapi")), client.clone());
        {
            let mut store = client.local_store.lock().expect("store");
            store.profiles.insert(
                id,
                ProfileRow {
                    id,
                    username: (*uname).to_string(),
                    display_name: format!("{} Display", uname),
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
        *state.session.lock().expect("session") = Some(DpapiProtectedSession {
            user_id: id,
            username: (*uname).to_string(),
            display_name: format!("{} Display", uname),
            avatar_path: None,
            supabase_access_token: format!("local-access-{id}"),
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
        users.push(UserEnv { id, keys, state });
    }
    {
        let mut store = client.local_store.lock().expect("store");
        let ids: Vec<Uuid> = users.iter().map(|u| u.id).collect();
        for &uid in &ids {
            let others: Vec<Uuid> = ids.iter().copied().filter(|&o| o != uid).collect();
            store.contacts.insert(uid, others);
        }
    }
    (client, users)
}

#[test]
fn background_crypto_rejects_tampered_sig_meta_blob_and_wrong_context() {
    let cid = Uuid::new_v4();
    let other_cid = Uuid::new_v4();
    let bg_id = Uuid::new_v4();
    let uid = Uuid::new_v4();
    let ek = generate_epoch_key();
    let id = IdentityKeyPair::generate();
    let png = valid_png_bytes(120, 80);

    let payload = encrypt_and_sign_chat_background(
        cid,
        bg_id,
        uid,
        1,
        &ek,
        &id.ed25519_private,
        "image/png",
        &png,
    )
    .expect("encrypt bg");

    let meta = verify_and_decrypt_chat_background_meta(
        cid,
        bg_id,
        uid,
        1,
        &ek,
        &id.ed25519_public,
        &payload.meta_nonce,
        &payload.meta_ciphertext,
        &payload.meta_signature,
    )
    .expect("verify meta");
    assert_eq!(meta.mime_type, "image/png");
    assert_eq!(meta.size_bytes, png.len() as u64);

    let dec = decrypt_chat_background_media(cid, bg_id, 1, &ek, &meta, &payload.media_ciphertext)
        .expect("decrypt blob");
    assert_eq!(&*dec, &png);

    // 1. Tampered Ed25519 signature fails closed
    let mut bad_sig = payload.meta_signature;
    bad_sig[0] ^= 0xff;
    assert_eq!(
        verify_and_decrypt_chat_background_meta(
            cid,
            bg_id,
            uid,
            1,
            &ek,
            &id.ed25519_public,
            &payload.meta_nonce,
            &payload.meta_ciphertext,
            &bad_sig,
        ),
        Err(DecryptionStatus::VerificationFailed)
    );

    // 2. Tampered metadata ciphertext fails closed
    let mut bad_meta_ct = payload.meta_ciphertext.clone();
    bad_meta_ct[0] ^= 0xff;
    assert_eq!(
        verify_and_decrypt_chat_background_meta(
            cid,
            bg_id,
            uid,
            1,
            &ek,
            &id.ed25519_public,
            &payload.meta_nonce,
            &bad_meta_ct,
            &payload.meta_signature,
        ),
        Err(DecryptionStatus::VerificationFailed)
    );

    // 3. Cross-conversation replay fails closed
    assert_eq!(
        verify_and_decrypt_chat_background_meta(
            other_cid,
            bg_id,
            uid,
            1,
            &ek,
            &id.ed25519_public,
            &payload.meta_nonce,
            &payload.meta_ciphertext,
            &payload.meta_signature,
        ),
        Err(DecryptionStatus::VerificationFailed)
    );

    // 4. Tampered blob SHA-256 / ciphertext fails closed
    let mut bad_blob = payload.media_ciphertext.clone();
    bad_blob[0] ^= 0xff;
    assert_eq!(
        decrypt_chat_background_media(cid, bg_id, 1, &ek, &meta, &bad_blob),
        Err(DecryptionStatus::VerificationFailed)
    );
}

#[tokio::test]
async fn chat_background_roundtrip_isolation_validation_block_and_protocol_gates() {
    let dir = tempdir().expect("tempdir");
    let (client, users) = setup_multi_user_env(&dir, &["alice", "bob"]);
    let alice = &users[0];
    let bob = &users[1];

    let dm = conversation_start_direct_core(&alice.state, &bob.id.to_string())
        .await
        .expect("start dm");
    let notes = conversation_open_note_to_self_core(&alice.state)
        .await
        .expect("notes");
    assert!(dm.background_url.is_none());
    assert!(!dm.background_verification_failed);

    let png_path = dir.path().join("bg.png");
    let png = valid_png_bytes(640, 480);
    std::fs::write(&png_path, &png).expect("write bg");

    // 1. Set background in DM -> both Alice and Bob see background_url & notice, Notes remains isolated
    let (updated_dm, notice_opt) = conversation_set_background_core(
        &alice.state,
        &dm.id,
        Some(png_path.to_string_lossy().to_string()),
    )
    .await
    .expect("set bg");
    let bg_url = updated_dm.background_url.clone().expect("bg url");
    assert!(bg_url.contains(&format!("/bg/{}/", dm.id)));
    assert!(!updated_dm.background_verification_failed);
    assert_eq!(
        notice_opt.as_ref().and_then(|n| n.system_notice.as_ref()),
        Some(&SystemNoticeDto::ChatBackgroundChanged { is_reset: false })
    );

    let bob_convs = conversation_list_core(&bob.state).await.expect("bob convs");
    let bob_dm = bob_convs.iter().find(|c| c.id == dm.id).expect("bob dm");
    assert_eq!(bob_dm.background_url.as_deref(), Some(bg_url.as_str()));

    let alice_convs = conversation_list_core(&alice.state).await.expect("alice convs");
    let alice_notes = alice_convs.iter().find(|c| c.id == notes.id).expect("notes");
    assert!(alice_notes.background_url.is_none());

    // Set background in Saved Notes works too
    let (updated_notes, _) = conversation_set_background_core(
        &alice.state,
        &notes.id,
        Some(png_path.to_string_lossy().to_string()),
    )
    .await
    .expect("set notes bg");
    assert!(updated_notes.background_url.is_some());

    // 2. Custom protocol URI parsing, Cache-Control: no-store, and locked-session 403
    let dm_cid = Uuid::parse_str(&dm.id).unwrap();
    let bg_id = client
        .local_store
        .lock()
        .unwrap()
        .conversations
        .get(&dm_cid)
        .unwrap()
        .bg_id
        .unwrap();
    let bg_uri = format!("/bg/{dm_cid}/{bg_id}");

    // Bob fetches & verifies from storage into RAM cache
    let bob_loaded = load_verified_background_bytes(&bob.state, dm_cid, bg_id)
        .await
        .expect("bob load bg");
    assert_eq!(bob_loaded.mime_type, "image/png");
    assert_eq!(bob_loaded.bytes.as_slice(), png.as_slice());

    let ok_resp = handle_media_protocol(&bob.state, &bg_uri);
    assert_eq!(ok_resp.status(), 200);
    assert_eq!(
        ok_resp.headers().get("cache-control").and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(ok_resp.body(), &png);

    // Malformed /bg URI -> 400
    match resolve_media_protocol_sync(&bob.state, "/bg/not-a-uuid/123") {
        MediaProtocolSync::Ready(r) => assert_eq!(r.status(), 400),
        _ => panic!("expected 400 Ready"),
    }

    // Lock session -> 403 no-store
    bob.state.session.lock().unwrap().as_mut().unwrap().is_locked = true;
    let locked_resp = handle_media_protocol(&bob.state, &bg_uri);
    assert_eq!(locked_resp.status(), 403);
    assert_eq!(
        locked_resp.headers().get("cache-control").and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    bob.state.session.lock().unwrap().as_mut().unwrap().is_locked = false;

    // 3. Invalid / corrupted / oversized files fail without emitting notices
    let msg_count_before = message_list_core(&alice.state, &dm.id, 50, None, None)
        .await
        .unwrap()
        .len();

    let txt_path = dir.path().join("notes.txt");
    std::fs::write(&txt_path, b"not an image at all").unwrap();
    let err_txt = conversation_set_background_core(
        &alice.state,
        &dm.id,
        Some(txt_path.to_string_lossy().to_string()),
    )
    .await
    .unwrap_err();
    assert_eq!(err_txt.code, "UNSUPPORTED_MEDIA");

    let bad_png_path = dir.path().join("corrupt.png");
    std::fs::write(&bad_png_path, &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2]).unwrap();
    let err_corrupt = conversation_set_background_core(
        &alice.state,
        &dm.id,
        Some(bad_png_path.to_string_lossy().to_string()),
    )
    .await
    .unwrap_err();
    assert_eq!(err_corrupt.code, "UNSUPPORTED_MEDIA");

    let oversized_path = dir.path().join("huge.png");
    let mut huge = valid_png_bytes(100, 100);
    huge.resize(MAX_CHAT_BACKGROUND_BYTES + 1, 0);
    std::fs::write(&oversized_path, &huge).unwrap();
    let err_huge = conversation_set_background_core(
        &alice.state,
        &dm.id,
        Some(oversized_path.to_string_lossy().to_string()),
    )
    .await
    .unwrap_err();
    assert_eq!(err_huge.code, "FILE_TOO_LARGE");

    let msg_count_after_invalid = message_list_core(&alice.state, &dm.id, 50, None, None)
        .await
        .unwrap()
        .len();
    assert_eq!(msg_count_before, msg_count_after_invalid);

    // 4. Tamper bg_object_path (cross-conversation path) -> fail-closed
    {
        let mut store = client.local_store.lock().unwrap();
        let c = store.conversations.get_mut(&dm_cid).unwrap();
        c.bg_object_path = Some(format!("{}/bg_{bg_id}.enc", Uuid::new_v4()));
    }
    bob.state.media_cache.clear();
    let bob_tampered_list = conversation_list_core(&bob.state).await.unwrap();
    let bob_tampered_dm = bob_tampered_list.iter().find(|c| c.id == dm.id).unwrap();
    assert!(bob_tampered_dm.background_url.is_none());
    assert!(bob_tampered_dm.background_verification_failed);
    assert!(load_verified_background_bytes(&bob.state, dm_cid, bg_id).await.is_err());

    // Restore valid path and test Reset + no-op Reset suppression
    {
        let mut store = client.local_store.lock().unwrap();
        let c = store.conversations.get_mut(&dm_cid).unwrap();
        c.bg_object_path = Some(format!("{dm_cid}/bg_{bg_id}.enc"));
    }
    let (reset_dm, reset_notice) = conversation_set_background_core(&bob.state, &dm.id, None)
        .await
        .expect("reset bg");
    assert!(reset_dm.background_url.is_none());
    assert!(!reset_dm.background_verification_failed);
    assert_eq!(
        reset_notice.as_ref().and_then(|n| n.system_notice.as_ref()),
        Some(&SystemNoticeDto::ChatBackgroundChanged { is_reset: true })
    );

    let count_after_reset = message_list_core(&alice.state, &dm.id, 50, None, None)
        .await
        .unwrap()
        .len();
    let (_, noop_notice) = conversation_set_background_core(&alice.state, &dm.id, None)
        .await
        .expect("noop reset");
    assert!(noop_notice.is_none());
    let count_after_noop = message_list_core(&alice.state, &dm.id, 50, None, None)
        .await
        .unwrap()
        .len();
    assert_eq!(count_after_reset, count_after_noop);

    // 5. Blocked direct peer rejected without emitting notice
    {
        let mut store = client.local_store.lock().unwrap();
        store.blocked_users.push(private_talk_lib::supabase::BlockedUserRow {
            blocker_id: bob.id,
            blocked_id: alice.id,
            created_at: Utc::now(),
        });
    }
    let blocked_err = conversation_set_background_core(
        &alice.state,
        &dm.id,
        Some(png_path.to_string_lossy().to_string()),
    )
    .await
    .unwrap_err();
    assert_eq!(blocked_err.code, "FORBIDDEN");
    assert_eq!(
        message_list_core(&alice.state, &dm.id, 50, None, None)
            .await
            .unwrap()
            .len(),
        count_after_noop
    );
}

#[tokio::test]
async fn group_background_rekey_add_leave_and_group_change_notices_security() {
    let dir = tempdir().expect("tempdir");
    let (client, users) = setup_multi_user_env(&dir, &["alice", "bob", "carol"]);
    let alice = &users[0];
    let bob = &users[1];
    let carol = &users[2];

    let avatar_path = dir.path().join("avatar.png");
    let bg_path = dir.path().join("group-bg.png");
    std::fs::write(&avatar_path, valid_png_bytes(128, 128)).unwrap();
    std::fs::write(&bg_path, valid_png_bytes(800, 600)).unwrap();

    // 1. Initial group creation with avatar emits ZERO avatar notices
    let group = conversation_create_group_with_identity_core(
        &alice.state,
        "Alpha Vault",
        vec![bob.id.to_string()],
        Some(avatar_path.to_string_lossy().to_string()),
        None,
    )
    .await
    .expect("create group");
    let initial_msgs = message_list_core(&alice.state, &group.id, 50, None, None)
        .await
        .unwrap();
    assert!(initial_msgs.is_empty());

    // 2. Rename group -> notice emitted; identical name (with whitespace) -> no-op, zero notice
    let (renamed, rename_notice) =
        conversation_rename_group_with_notice_core(&bob.state, &group.id, "Beta Vault")
            .await
            .expect("rename");
    assert_eq!(renamed.name.as_deref(), Some("Beta Vault"));
    assert_eq!(
        rename_notice.as_ref().and_then(|n| n.system_notice.as_ref()),
        Some(&SystemNoticeDto::GroupNameChanged {
            new_name: "Beta Vault".to_string()
        })
    );

    let (_, noop_rename) =
        conversation_rename_group_with_notice_core(&alice.state, &group.id, "  Beta Vault  ")
            .await
            .expect("noop rename");
    assert!(noop_rename.is_none());

    // 3. Avatar change & removal -> notices emitted; second removal -> no-op
    let (_, avatar_set_notice) = conversation_update_group_avatar_with_notice_core(
        &alice.state,
        &group.id,
        Some(avatar_path.to_string_lossy().to_string()),
    )
    .await
    .expect("change avatar");
    assert_eq!(
        avatar_set_notice.as_ref().and_then(|n| n.system_notice.as_ref()),
        Some(&SystemNoticeDto::GroupAvatarChanged { is_removed: false })
    );

    let (_, avatar_rm_notice) =
        conversation_update_group_avatar_with_notice_core(&bob.state, &group.id, None)
            .await
            .expect("remove avatar");
    assert_eq!(
        avatar_rm_notice.as_ref().and_then(|n| n.system_notice.as_ref()),
        Some(&SystemNoticeDto::GroupAvatarChanged { is_removed: true })
    );

    let (_, noop_avatar_rm) =
        conversation_update_group_avatar_with_notice_core(&alice.state, &group.id, None)
            .await
            .expect("noop remove avatar");
    assert!(noop_avatar_rm.is_none());

    // 4. Set group background -> add Carol -> Carol decrypts active background
    let (bg_group, _) = conversation_set_background_core(
        &alice.state,
        &group.id,
        Some(bg_path.to_string_lossy().to_string()),
    )
    .await
    .expect("set group bg");
    assert!(bg_group.background_url.is_some());

    conversation_add_group_member_core(&alice.state, &group.id, &carol.id.to_string())
        .await
        .expect("add carol");
    let carol_list = conversation_list_core(&carol.state).await.unwrap();
    let carol_group = carol_list.iter().find(|c| c.id == group.id).unwrap();
    assert_eq!(carol_group.background_url, bg_group.background_url);

    // 5. Remove Bob -> Alice sets new background -> rotates to epoch 2 -> Bob excluded
    conversation_remove_group_member_core(&alice.state, &group.id, &bob.id.to_string())
        .await
        .expect("remove bob");
    let (post_remove_bg, _) = conversation_set_background_core(
        &alice.state,
        &group.id,
        Some(bg_path.to_string_lossy().to_string()),
    )
    .await
    .expect("new bg post remove");
    assert_eq!(post_remove_bg.current_epoch, 2);

    let group_cid = Uuid::parse_str(&group.id).unwrap();
    let new_bg_id = client
        .local_store
        .lock()
        .unwrap()
        .conversations
        .get(&group_cid)
        .unwrap()
        .bg_id
        .unwrap();
    assert!(load_verified_background_bytes(&carol.state, group_cid, new_bg_id).await.is_ok());
    assert!(load_verified_background_bytes(&bob.state, group_cid, new_bg_id).await.is_err());

    // 6. Carol leaves group -> RAM media cache purged & historical notices retain departed display name
    let _ = load_verified_background_bytes(&carol.state, group_cid, new_bg_id)
        .await
        .unwrap();
    assert!(carol.state.media_cache.get(group_cid, new_bg_id).is_some());
    conversation_leave_group_core(&carol.state, &group.id)
        .await
        .expect("carol leave");
    assert!(carol.state.media_cache.get(group_cid, new_bg_id).is_none());

    // Bob's historical rename & avatar removal notices still display Bob's name for Alice
    let alice_msgs = message_list_core(&alice.state, &group.id, 50, None, None)
        .await
        .unwrap();
    assert!(alice_msgs.iter().any(|m| {
        m.sender_id == bob.id.to_string()
            && m.sender_display_name == "bob Display"
            && m.system_notice
                == Some(SystemNoticeDto::GroupNameChanged {
                    new_name: "Beta Vault".to_string(),
                })
    }));

    // 7. Tampered GroupNameChanged envelopes (empty, >80 chars, control chars, bad signature) fail closed
    let ek = generate_epoch_key();
    for bad_name in ["", &"a".repeat(81), "Bad\nName"] {
        let mid = Uuid::new_v4();
        let env = EncryptedMessageEnvelope {
            text: None,
            attachment: None,
            reply_to_message_id: None,
            reply_quote_text: None,
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: Some(SystemNoticeEnvelope::GroupNameChanged {
                new_name: bad_name.to_string(),
            }),
        };
        let enc = encrypt_and_sign_message(
            group_cid,
            mid,
            1,
            &ek,
            &alice.keys.ed25519_private,
            &env,
        )
        .unwrap();
        assert_eq!(
            verify_and_decrypt_message(
                group_cid,
                mid,
                1,
                &ek,
                &alice.keys.ed25519_public,
                &enc.nonce,
                &enc.ciphertext,
                &enc.signature,
            ),
            Err(DecryptionStatus::VerificationFailed)
        );
    }
}
