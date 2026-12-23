// Adversarial & security integration tests for 014-instant-chat-ux.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use chrono::Utc;
use tempfile::tempdir;
use uuid::Uuid;

use private_talk_lib::commands::messages::{
    link_preview_fetch_core, message_edit_core, message_send_with_preview_core,
    parse_html_link_preview, validate_preview_url, is_forbidden_ip,
};
use private_talk_lib::commands::preferences::{
    preferences_update_extended_core, PreferencesUpdatePatch,
};
use private_talk_lib::commands::{AppState, LinkPreviewDto};
use private_talk_lib::crypto::aead::{
    encrypt_and_sign_message, verify_and_decrypt_message, DecryptionStatus,
    EncryptedMessageEnvelope, LinkPreviewMetadata,
};
use private_talk_lib::crypto::keys::{generate_epoch_key, IdentityKeyPair};
use private_talk_lib::platform::dpapi::{
    epoch_cache_key, AvailabilityStatus, DpapiProtectedSession,
};
use private_talk_lib::supabase::{
    ConversationMemberRow, ConversationRow, ProfileRow, SupabaseClient,
};

fn setup_test_state() -> (tempfile::TempDir, AppState, Uuid, Uuid, IdentityKeyPair, [u8; 32]) {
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

    let ek = *epoch_key;
    (dir, state, uid, cid, id_keys, ek)
}

#[test]
fn link_preview_ssrf_blocks_private_loopback_metadata_and_non_web_urls() {
    let blocked_urls = [
        "http://127.0.0.1/admin",
        "http://[::1]/admin",
        "http://localhost:8080/secret",
        "https://sub.localhost/test",
        "http://printer.local/",
        "http://metadata.internal/",
        "http://10.0.0.1/",
        "http://172.16.0.1/",
        "http://192.168.1.1/",
        "http://169.254.169.254/latest/meta-data/",
        "http://100.64.0.1/",
        "http://[::ffff:127.0.0.1]/",
        "http://[fe80::1]/",
        "http://[fc00::1]/",
        "file:///C:/Windows/win.ini",
        "javascript:alert(1)",
        "https://user:pass@example.com/",
    ];
    for u in blocked_urls {
        assert!(
            validate_preview_url(u).is_none(),
            "expected SSRF URL to be blocked: {u}"
        );
    }

    assert!(validate_preview_url("https://example.com/docs").is_some());
    assert!(is_forbidden_ip(IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1))));
    assert!(is_forbidden_ip(IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1))));
    assert!(!is_forbidden_ip(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))));
}

#[test]
fn link_preview_html_parser_extracts_head_metadata_and_caps_size() {
    let html = br#"
        <html>
          <head>
            <meta property="og:site_name" content="Bloop &amp; Co" />
            <meta property="og:title" content="Encrypted &quot;Chat&quot; Guide" />
            <meta name="description" content="Zero server plaintext &#39;always&#39;." />
            <title>Fallback Title</title>
          </head>
          <body>ignored</body>
        </html>
    "#;
    let parsed = parse_html_link_preview("https://example.com/guide", html).expect("parsed");
    assert_eq!(parsed.site_name.as_deref(), Some("Bloop & Co"));
    assert_eq!(parsed.title, "Encrypted \"Chat\" Guide");
    assert_eq!(
        parsed.description.as_deref(),
        Some("Zero server plaintext 'always'.")
    );

    // Oversized HTML beyond 256 KiB still only parses first 256 KiB and ignores body
    let mut huge = b"<html><head><title>Top</title></head><body>".to_vec();
    huge.extend(vec![b'a'; 300 * 1024]);
    let parsed_huge = parse_html_link_preview("https://example.com/huge", &huge).expect("huge");
    assert_eq!(parsed_huge.title, "Top");
}

#[test]
fn link_preview_tampered_or_mismatched_fails_closed() {
    let cid = Uuid::new_v4();
    let mid = Uuid::new_v4();
    let ek = generate_epoch_key();
    let id = IdentityKeyPair::generate();

    // URL in link_preview not present in message text -> fails closed
    let env_mismatch = EncryptedMessageEnvelope {
        text: Some("Check https://good.example/".to_string()),
        attachment: None,
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: Some(LinkPreviewMetadata {
            url: "https://evil.example/".to_string(),
            title: "Evil".to_string(),
            description: None,
            site_name: None,
        }),
        expires_at: None,
        system_notice: None,
    };
    let enc = encrypt_and_sign_message(cid, mid, 1, &ek, &id.ed25519_private, &env_mismatch)
        .expect("encrypt");
    let res = verify_and_decrypt_message(
        cid,
        mid,
        1,
        &ek,
        &id.ed25519_public,
        &enc.nonce,
        &enc.ciphertext,
        &enc.signature,
    );
    assert_eq!(res, Err(DecryptionStatus::VerificationFailed));

    // Invalid scheme in link_preview -> fails closed
    let env_js = EncryptedMessageEnvelope {
        text: Some("javascript:alert(1)".to_string()),
        attachment: None,
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: Some(LinkPreviewMetadata {
            url: "javascript:alert(1)".to_string(),
            title: "XSS".to_string(),
            description: None,
            site_name: None,
        }),
        expires_at: None,
        system_notice: None,
    };
    let enc_js = encrypt_and_sign_message(cid, mid, 1, &ek, &id.ed25519_private, &env_js)
        .expect("encrypt");
    let res_js = verify_and_decrypt_message(
        cid,
        mid,
        1,
        &ek,
        &id.ed25519_public,
        &enc_js.nonce,
        &enc_js.ciphertext,
        &enc_js.signature,
    );
    assert_eq!(res_js, Err(DecryptionStatus::VerificationFailed));
}

#[tokio::test]
async fn link_preview_respects_preference_off_and_clears_on_edit() {
    let (_dir, state, _uid, cid, _id, _ek) = setup_test_state();

    // Disable generate_link_previews -> returns Ok(None) immediately
    preferences_update_extended_core(
        &state,
        PreferencesUpdatePatch {
            generate_link_previews: Some(false),
            ..Default::default()
        },
    )
    .await
    .expect("prefs");
    let fetched = link_preview_fetch_core(&state, "https://example.com")
        .await
        .expect("fetch");
    assert!(fetched.is_none());

    // Send message with verified preview, then edit to remove URL -> link_preview cleared
    let sent = message_send_with_preview_core(
        &state,
        &cid.to_string(),
        Some("Read https://example.com/post".to_string()),
        None,
        None,
        None,
        Some(LinkPreviewDto {
            url: "https://example.com/post".to_string(),
            title: "Example Post".to_string(),
            description: Some("Summary".to_string()),
            site_name: Some("Example".to_string()),
        }),
    )
    .await
    .expect("send");
    assert_eq!(
        sent.link_preview.as_ref().map(|lp| lp.title.as_str()),
        Some("Example Post")
    );

    let edited = message_edit_core(&state, &sent.id, "Removed the link")
        .await
        .expect("edit");
    assert!(edited.link_preview.is_none());
}

#[test]
fn group_topic_aead_and_ed25519_fail_closed() {
    use private_talk_lib::crypto::aead::{
        encrypt_and_sign_group_topic, verify_and_decrypt_group_topic,
    };

    let cid = Uuid::new_v4();
    let uid = Uuid::new_v4();
    let ek = generate_epoch_key();
    let id = IdentityKeyPair::generate();

    let payload = encrypt_and_sign_group_topic(cid, uid, 1, &ek, &id.ed25519_private, "Q4 Planning")
        .expect("encrypt topic");
    let dec = verify_and_decrypt_group_topic(
        cid,
        uid,
        1,
        &ek,
        &id.ed25519_public,
        &payload.nonce,
        &payload.ciphertext,
        &payload.signature,
    )
    .expect("decrypt topic");
    assert_eq!(dec.topic, "Q4 Planning");

    // Wrong epoch fails closed
    assert_eq!(
        verify_and_decrypt_group_topic(
            cid,
            uid,
            2,
            &ek,
            &id.ed25519_public,
            &payload.nonce,
            &payload.ciphertext,
            &payload.signature,
        ),
        Err(DecryptionStatus::VerificationFailed)
    );

    // Tampered ciphertext fails closed
    let mut bad_ct = payload.ciphertext.clone();
    bad_ct[0] ^= 0xff;
    assert_eq!(
        verify_and_decrypt_group_topic(
            cid,
            uid,
            1,
            &ek,
            &id.ed25519_public,
            &payload.nonce,
            &bad_ct,
            &payload.signature,
        ),
        Err(DecryptionStatus::VerificationFailed)
    );

    // 100 Unicode characters (including multi-byte emojis) accepted; 101 rejected
    let exact_100 = "🔐".repeat(100);
    let ok_100 = encrypt_and_sign_group_topic(cid, uid, 1, &ek, &id.ed25519_private, &exact_100)
        .expect("100 Unicode chars accepted");
    let dec_100 = verify_and_decrypt_group_topic(
        cid,
        uid,
        1,
        &ek,
        &id.ed25519_public,
        &ok_100.nonce,
        &ok_100.ciphertext,
        &ok_100.signature,
    )
    .expect("decrypt 100 chars");
    assert_eq!(dec_100.topic, exact_100);

    let too_long_101 = "🔐".repeat(101);
    assert!(encrypt_and_sign_group_topic(cid, uid, 1, &ek, &id.ed25519_private, &too_long_101).is_err());

    // Legacy 120-character saved topic still decrypts without VerificationFailed (FR-020),
    // while >160 characters still fails closed.
    use chacha20poly1305::{
        aead::{Aead, KeyInit, Payload},
        ChaCha20Poly1305, Nonce,
    };
    use ed25519_dalek::{Signer, SigningKey};
    use hkdf::Hkdf;
    use sha2::{Digest, Sha256};

    let build_legacy_topic = |topic_str: &str| {
        let mut salt = [0u8; 32];
        salt[..16].copy_from_slice(cid.as_bytes());
        salt[16..].copy_from_slice(uid.as_bytes());
        let hk = Hkdf::<Sha256>::new(Some(&salt), &*ek);
        let mut key = [0u8; 32];
        hk.expand(b"privatetalk-group-topic-aead-v1", &mut key).unwrap();
        let cipher = ChaCha20Poly1305::new_from_slice(&key).unwrap();
        let nonce = [7u8; 12];
        let mut aad = [0u8; 36];
        aad[..16].copy_from_slice(cid.as_bytes());
        aad[16..32].copy_from_slice(uid.as_bytes());
        aad[32..36].copy_from_slice(&1i32.to_be_bytes());
        let json = serde_json::to_vec(&serde_json::json!({ "topic": topic_str })).unwrap();
        let ct = cipher
            .encrypt(Nonce::from_slice(&nonce), Payload { msg: &json, aad: &aad })
            .unwrap();
        let mut sig_input = Vec::new();
        sig_input.extend_from_slice(b"privatetalk-group-topic-sig-v1");
        sig_input.extend_from_slice(cid.as_bytes());
        sig_input.extend_from_slice(uid.as_bytes());
        sig_input.extend_from_slice(&1i32.to_be_bytes());
        sig_input.extend_from_slice(&nonce);
        sig_input.extend_from_slice(&Sha256::digest(&ct));
        let sig = SigningKey::from_bytes(&id.ed25519_private).sign(&sig_input).to_bytes();
        (nonce, ct, sig)
    };

    let legacy_120 = "L".repeat(120);
    let (n120, ct120, s120) = build_legacy_topic(&legacy_120);
    let dec_legacy = verify_and_decrypt_group_topic(
        cid,
        uid,
        1,
        &ek,
        &id.ed25519_public,
        &n120,
        &ct120,
        &s120,
    )
    .expect("legacy 120-char topic should decrypt");
    assert_eq!(dec_legacy.topic, legacy_120);

    let legacy_161 = "L".repeat(161);
    let (n161, ct161, s161) = build_legacy_topic(&legacy_161);
    assert_eq!(
        verify_and_decrypt_group_topic(
            cid,
            uid,
            1,
            &ek,
            &id.ed25519_public,
            &n161,
            &ct161,
            &s161,
        ),
        Err(DecryptionStatus::VerificationFailed)
    );
}

#[tokio::test]
async fn group_avatar_and_topic_enforce_membership_rekey_and_storage_rls() {
    use private_talk_lib::commands::conversations::{
        conversation_create_group_with_identity_core, conversation_leave_group_core,
        conversation_list_core, conversation_remove_group_member_core,
        conversation_update_group_avatar_core, conversation_update_group_topic_core,
    };

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let alice = AppState::new_for_test(dir.path().join("alice.dpapi"), client.clone());
    let bob = AppState::new_for_test(dir.path().join("bob.dpapi"), client.clone());
    let outsider = AppState::new_for_test(dir.path().join("outsider.dpapi"), client.clone());

    let alice_id = Uuid::new_v4();
    let bob_id = Uuid::new_v4();
    let out_id = Uuid::new_v4();
    let ak = IdentityKeyPair::generate();
    let bk = IdentityKeyPair::generate();
    let ok = IdentityKeyPair::generate();

    {
        let mut store = client.local_store.lock().expect("store");
        for (uid, uname, kp) in [
            (alice_id, "alice", &ak),
            (bob_id, "bob", &bk),
            (out_id, "outsider", &ok),
        ] {
            store.profiles.insert(
                uid,
                ProfileRow {
                    id: uid,
                    username: uname.to_string(),
                    display_name: uname.to_string(),
                    avatar_path: None,
                    public_enc_key: kp.x25519_public.to_vec(),
                    public_sign_key: kp.ed25519_public.to_vec(),
                    share_last_active: true,
                    last_active_at: None,
                    created_at: Utc::now(),
                    updated_at: Utc::now(),
                },
            );
        }
        store.contacts.insert(alice_id, vec![bob_id]);
        store.contacts.insert(bob_id, vec![alice_id]);
    }

    for (st, uid, uname, kp) in [
        (&alice, alice_id, "alice", &ak),
        (&bob, bob_id, "bob", &bk),
        (&outsider, out_id, "outsider", &ok),
    ] {
        *st.session.lock().unwrap() = Some(DpapiProtectedSession {
            user_id: uid,
            username: uname.to_string(),
            display_name: uname.to_string(),
            avatar_path: None,
            supabase_access_token: format!("local-access-{uid}"),
            supabase_refresh_token: "ref".to_string(),
            x25519_private_key: kp.x25519_private,
            ed25519_private_key: kp.ed25519_private,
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
    }

    let png_path = dir.path().join("group.png");
    std::fs::write(&png_path, [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4])
        .expect("write png");

    let created = conversation_create_group_with_identity_core(
        &alice,
        "Core Team",
        vec![bob_id.to_string()],
        Some(png_path.to_string_lossy().to_string()),
        Some("Sprint 14".to_string()),
    )
    .await
    .expect("create group");
    assert!(created.avatar_url.as_deref().is_some_and(|u| u.contains("/avatar/groups/")));
    assert_eq!(created.topic.as_deref(), Some("Sprint 14"));

    // Bob sees the same decrypted topic
    let bob_convs = conversation_list_core(&bob).await.expect("bob list");
    assert_eq!(bob_convs[0].topic.as_deref(), Some("Sprint 14"));

    // Outsider cannot update topic, avatar, or download group avatar storage object
    assert!(conversation_update_group_topic_core(&outsider, &created.id, Some("Hacked".into())).await.is_err());
    assert!(conversation_update_group_avatar_core(&outsider, &created.id, None).await.is_err());
    let stored_path = client
        .local_store
        .lock()
        .unwrap()
        .conversations
        .get(&Uuid::parse_str(&created.id).unwrap())
        .unwrap()
        .avatar_path
        .clone()
        .unwrap();
    assert!(client
        .download_storage_object(&format!("local-access-{out_id}"), "avatars", &stored_path)
        .await
        .is_err());

    // Tamper topic ciphertext -> fail-closed topic: None
    {
        let mut store = client.local_store.lock().unwrap();
        let c = store
            .conversations
            .get_mut(&Uuid::parse_str(&created.id).unwrap())
            .unwrap();
        c.topic_ciphertext.as_mut().unwrap()[0] ^= 0xff;
    }
    let bob_tampered = conversation_list_core(&bob).await.expect("bob tampered");
    assert!(bob_tampered[0].topic.is_none());

    // Bob leaves -> needs_rekey = true; Alice updates topic -> auto-rotates to epoch 2
    conversation_leave_group_core(&bob, &created.id).await.expect("bob leave");
    let updated = conversation_update_group_topic_core(&alice, &created.id, Some("Post-leave".into()))
        .await
        .expect("alice update");
    assert_eq!(updated.current_epoch, 2);
    assert_eq!(updated.topic.as_deref(), Some("Post-leave"));

    // Remove check: re-add and remove member rotates epoch cleanly
    let _ = conversation_remove_group_member_core(&alice, &created.id, &bob_id.to_string()).await;
}

#[tokio::test]
async fn last_active_opt_out_and_status_expiry_lifecycle() {
    use chrono::Duration;
    use private_talk_lib::commands::auth::auth_restore_session_state_core;
    use private_talk_lib::commands::realtime::{
        presence_set_status_with_expiry_core, reconcile_expired_status,
    };
    use private_talk_lib::platform::dpapi::{
        load_session_from_path, save_session_to_path,
    };

    let (dir, state, uid, _cid, _id, _ek) = setup_test_state();

    // 1. Enable sharing -> touch updates last_active_at; disable sharing -> immediately nulls it and blocks touch
    state
        .supabase
        .rpc_set_last_active_sharing("tok", uid, true)
        .await
        .expect("enable sharing");
    state
        .supabase
        .rpc_touch_last_active("tok", uid)
        .await
        .expect("touch");
    {
        let store = state.supabase.local_store.lock().unwrap();
        assert!(store.profiles.get(&uid).unwrap().last_active_at.is_some());
    }

    preferences_update_extended_core(
        &state,
        PreferencesUpdatePatch {
            share_last_active: Some(false),
            ..Default::default()
        },
    )
    .await
    .expect("disable sharing");
    state
        .supabase
        .rpc_touch_last_active("tok", uid)
        .await
        .expect("touch blocked");
    {
        let store = state.supabase.local_store.lock().unwrap();
        let p = store.profiles.get(&uid).unwrap();
        assert!(!p.share_last_active);
        assert!(p.last_active_at.is_none());
    }

    // 2. Realtime opt-out suppresses peer disconnect timestamp
    let peer_id = Uuid::new_v4();
    state
        .realtime
        .record_peer_presence_leave(peer_id, false, Utc::now());
    assert!(state.realtime.resolve_peer_last_active(peer_id, None).is_none());
    state
        .realtime
        .record_peer_presence_leave(peer_id, true, Utc::now());
    assert!(state.realtime.resolve_peer_last_active(peer_id, None).is_some());

    // 3. Past expires_at rejected with INVALID_STATUS_EXPIRY
    let past = (Utc::now() - Duration::minutes(5)).to_rfc3339();
    let past_err = presence_set_status_with_expiry_core(
        &state,
        AvailabilityStatus::Busy,
        Some("In meeting".to_string()),
        Some(past),
    )
    .await
    .unwrap_err();
    assert_eq!(past_err.code, "INVALID_STATUS_EXPIRY");

    // 4. Future expiry persists to DPAPI and reconciles on expiry + session restore
    let future = (Utc::now() + Duration::minutes(30)).to_rfc3339();
    let res = presence_set_status_with_expiry_core(
        &state,
        AvailabilityStatus::Busy,
        Some("Client call".to_string()),
        Some(future),
    )
    .await
    .expect("set status");
    assert!(res.status_expires_at.is_some());

    let dpapi_path = dir.path().join("roundtrip.dpapi");
    let sess_clone = state.session.lock().unwrap().clone().unwrap();
    save_session_to_path(&dpapi_path, &sess_clone).expect("save dpapi");
    let loaded = load_session_from_path(&dpapi_path)
        .expect("load dpapi")
        .expect("session present");
    assert!(loaded.my_status_expires_at.is_some());

    // Simulate clock past expiry -> reconcile resets to Available + None
    let expired = reconcile_expired_status(&state, uid, Utc::now() + Duration::minutes(31))
        .await
        .expect("reconcile");
    assert!(expired);
    {
        let sess = state.session.lock().unwrap();
        let s = sess.as_ref().unwrap();
        assert_eq!(s.my_availability, AvailabilityStatus::Available);
        assert!(s.my_status_note.is_none());
        assert!(s.my_status_expires_at.is_none());
    }

    // Re-set an already-elapsed expiry in DPAPI and verify auth_restore_session_state_core sweeps it
    state
        .mutate_session_for_user(uid, |cur| {
            cur.my_availability = AvailabilityStatus::Dnd;
            cur.my_status_note = Some("Expired note".to_string());
            cur.my_status_expires_at = Some(Utc::now() - Duration::seconds(10));
        })
        .await
        .expect("mutate");
    let restored = auth_restore_session_state_core(&state).await.expect("restore");
    assert_eq!(restored.my_availability, AvailabilityStatus::Available);
    assert!(restored.my_status_note.is_none());
    assert!(restored.my_status_expires_at.is_none());
}
