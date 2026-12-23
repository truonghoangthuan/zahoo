use std::collections::HashMap;

use chrono::Utc;
use tempfile::tempdir;
use uuid::Uuid;

use private_talk_lib::commands::AppState;
use private_talk_lib::crypto::keys::{generate_epoch_key, IdentityKeyPair};
use private_talk_lib::platform::dpapi::{
    epoch_cache_key, AvailabilityStatus, DpapiProtectedSession,
};
use private_talk_lib::supabase::{
    ConversationMemberRow, ConversationRow, ProfileRow, SupabaseClient,
};

#[allow(dead_code)]
struct TestUser {
    id: Uuid,
    username: String,
    display_name: String,
    keys: IdentityKeyPair,
}

fn create_test_user(
    store: &mut private_talk_lib::supabase::LocalLoopbackStore,
    username: &str,
    display_name: &str,
) -> TestUser {
    let id = Uuid::new_v4();
    let keys = IdentityKeyPair::generate();
    store.profiles.insert(
        id,
        ProfileRow {
            id,
            username: username.to_string(),
            display_name: display_name.to_string(),
            avatar_path: None,
            public_enc_key: keys.x25519_public.to_vec(),
            public_sign_key: keys.ed25519_public.to_vec(),
            share_last_active: true,
            last_active_at: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        },
    );
    TestUser {
        id,
        username: username.to_string(),
        display_name: display_name.to_string(),
        keys,
    }
}

#[allow(dead_code)]
fn install_unlocked_session(
    state: &AppState,
    user: &TestUser,
    cached_epoch_keys: HashMap<String, [u8; 32]>,
) {
    *state.session.lock().unwrap() = Some(DpapiProtectedSession {
        user_id: user.id,
        username: user.username.clone(),
        display_name: user.display_name.clone(),
        avatar_path: None,
        supabase_access_token: "tok".to_string(),
        supabase_refresh_token: "ref".to_string(),
        x25519_private_key: user.keys.x25519_private,
        ed25519_private_key: user.keys.ed25519_private,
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
}

#[allow(dead_code)]
fn setup_single_user_state() -> (tempfile::TempDir, AppState, TestUser, Uuid) {
    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client);

    let cid = Uuid::new_v4();
    let epoch_key = generate_epoch_key();

    let user = {
        let mut store = state.supabase.local_store.lock().expect("store");
        let user = create_test_user(&mut store, "alice", "Alice");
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
            user_id: user.id,
            joined_at: Utc::now(),
            added_by: user.id,
        });
        user
    };

    let mut cached_epoch_keys = HashMap::new();
    cached_epoch_keys.insert(epoch_cache_key(cid, 1), *epoch_key);
    install_unlocked_session(&state, &user, cached_epoch_keys);

    (dir, state, user, cid)
}

#[test]
fn scaffold_daily_chat_controls_harness() {
    let (_dir, state, user, _cid) = setup_single_user_state();
    let guard = state.session.lock().unwrap();
    assert_eq!(guard.as_ref().unwrap().user_id, user.id);
}

#[tokio::test]
async fn us1_filtered_local_search_parses_predicates_matches_nicknames_and_excludes_expired_or_spoiler_filenames() {
    use chrono::TimeZone;
    use private_talk_lib::commands::messages::search_messages_core;
    use private_talk_lib::commands::AttachmentKind;
    use private_talk_lib::crypto::aead::{
        encrypt_and_sign_message, AttachmentMetadata, EncryptedMessageEnvelope,
    };
    use private_talk_lib::state::search_index::{parse_search_query, IndexedMessage};
    use private_talk_lib::supabase::MessageRow;
    use zeroize::Zeroizing;

    // 1. Parser unit cases: quoted multi-word, @ stripping, me, invalid tokens, filter-only
    let p1 = parse_search_query(r#"from:"@Bobby Ops" from:me has:file has:link after:2026-12-01 invoice"#);
    assert_eq!(p1.from_filters, vec!["bobby ops", "me"]);
    assert!(p1.has_file);
    assert!(!p1.has_media);
    assert!(p1.has_link);
    assert_eq!(p1.after_date, Some(chrono::NaiveDate::from_ymd_opt(2026, 12, 1).unwrap()));
    assert_eq!(p1.free_text, "invoice");
    assert!(p1.invalid_filters.is_empty());

    let p_bad = parse_search_query("has:bogus after:2026-99-99 on:bad from: report");
    assert_eq!(
        p_bad.invalid_filters,
        vec!["has:bogus", "after:2026-99-99", "on:bad", "from:"]
    );
    assert_eq!(p_bad.free_text, "report");

    // 2. SearchIndex filtering semantics
    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client);
    let cid = Uuid::new_v4();
    let epoch_key = generate_epoch_key();

    let (alice, bob) = {
        let mut store = state.supabase.local_store.lock().unwrap();
        let alice = create_test_user(&mut store, "alice", "Alice");
        let bob = create_test_user(&mut store, "bob", "Bob");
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
        for uid in [alice.id, bob.id] {
            store.members.push(ConversationMemberRow {
                conversation_id: cid,
                user_id: uid,
                joined_at: Utc::now(),
                added_by: alice.id,
            });
        }
        (alice, bob)
    };
    let mut cached = HashMap::new();
    cached.insert(epoch_cache_key(cid, 1), *epoch_key);
    install_unlocked_session(&state, &alice, cached);
    state
        .session
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .contact_nicknames
        .insert(bob.id, "Bobby Ops".to_string());

    let day1 = Utc.with_ymd_and_hms(2026, 12, 1, 10, 0, 0).unwrap();
    let day2 = Utc.with_ymd_and_hms(2026, 12, 2, 14, 0, 0).unwrap();
    let now = Utc.with_ymd_and_hms(2026, 12, 3, 12, 0, 0).unwrap();

    let m_bob_pdf = Uuid::new_v4();
    let m_alice_link = Uuid::new_v4();
    let m_bob_spoiler = Uuid::new_v4();
    let m_expired = Uuid::new_v4();

    state.search_index.upsert_indexed(IndexedMessage {
        message_id: m_bob_pdf,
        conversation_id: cid,
        sender_id: bob.id,
        sender_username: "bob".into(),
        sender_username_lower: "bob".into(),
        sender_display_name: "Bob".into(),
        sender_display_name_lower: "bob".into(),
        created_at: day1,
        text: Zeroizing::new("See attached ||topsecret||".into()),
        text_lower: Zeroizing::new("see attached ||topsecret||".into()),
        file_name: Some(Zeroizing::new("invoice.pdf".into())),
        file_name_lower: Some(Zeroizing::new("invoice.pdf".into())),
        attachment_kind: Some(AttachmentKind::File),
        attachment_mime_type: Some("application/pdf".into()),
        attachment_size_bytes: Some(1024),
        attachment_is_executable: false,
        attachment_is_spoiler: false,
        attachment_width: None,
        attachment_height: None,
        expires_at: None,
        extracted_urls: Vec::new(),
    });

    state.search_index.upsert_indexed(IndexedMessage {
        message_id: m_alice_link,
        conversation_id: cid,
        sender_id: alice.id,
        sender_username: "alice".into(),
        sender_username_lower: "alice".into(),
        sender_display_name: "Alice".into(),
        sender_display_name_lower: "alice".into(),
        created_at: day2,
        text: Zeroizing::new("Docs at https://example.com/spec".into()),
        text_lower: Zeroizing::new("docs at https://example.com/spec".into()),
        file_name: None,
        file_name_lower: None,
        attachment_kind: None,
        attachment_mime_type: None,
        attachment_size_bytes: None,
        attachment_is_executable: false,
        attachment_is_spoiler: false,
        attachment_width: None,
        attachment_height: None,
        expires_at: None,
        extracted_urls: vec![Zeroizing::new("https://example.com/spec".into())],
    });

    state.search_index.upsert_indexed(IndexedMessage {
        message_id: m_bob_spoiler,
        conversation_id: cid,
        sender_id: bob.id,
        sender_username: "bob".into(),
        sender_username_lower: "bob".into(),
        sender_display_name: "Bob".into(),
        sender_display_name_lower: "bob".into(),
        created_at: day2,
        text: Zeroizing::new(String::new()),
        text_lower: Zeroizing::new(String::new()),
        file_name: Some(Zeroizing::new("passport-scan.png".into())),
        file_name_lower: Some(Zeroizing::new("passport-scan.png".into())),
        attachment_kind: Some(AttachmentKind::Image),
        attachment_mime_type: Some("image/png".into()),
        attachment_size_bytes: Some(2048),
        attachment_is_executable: false,
        attachment_is_spoiler: true,
        attachment_width: None,
        attachment_height: None,
        expires_at: None,
        extracted_urls: Vec::new(),
    });

    state.search_index.upsert_indexed(IndexedMessage {
        message_id: m_expired,
        conversation_id: cid,
        sender_id: alice.id,
        sender_username: "alice".into(),
        sender_username_lower: "alice".into(),
        sender_display_name: "Alice".into(),
        sender_display_name_lower: "alice".into(),
        created_at: day2,
        text: Zeroizing::new("expired secret".into()),
        text_lower: Zeroizing::new("expired secret".into()),
        file_name: None,
        file_name_lower: None,
        attachment_kind: None,
        attachment_mime_type: None,
        attachment_size_bytes: None,
        attachment_is_executable: false,
        attachment_is_spoiler: false,
        attachment_width: None,
        attachment_height: None,
        expires_at: Some(now - chrono::Duration::seconds(5)),
        extracted_urls: Vec::new(),
    });

    let nicknames = state.session.lock().unwrap().as_ref().unwrap().contact_nicknames.clone();

    // Local nickname + has:file filter-only query
    let (hits, total, bad) = state.search_index.search_with_filters(
        r#"from:"Bobby Ops" has:file"#,
        Some(cid),
        50,
        alice.id,
        &nicknames,
        now,
        Some(0),
    );
    assert!(bad.is_empty());
    assert_eq!(total, 1);
    assert_eq!(hits[0].message_id, m_bob_pdf.to_string());
    assert!(hits[0].snippet.contains("[Spoiler]"));
    assert!(!hits[0].snippet.contains("topsecret"));

    // from:me + has:link + after:2026-12-02
    let (hits_me, _, _) = state.search_index.search_with_filters(
        "from:me has:link after:2026-12-02",
        None,
        50,
        alice.id,
        &nicknames,
        now,
        Some(0),
    );
    assert_eq!(hits_me.len(), 1);
    assert_eq!(hits_me[0].message_id, m_alice_link.to_string());

    // Multiple from: OR semantics + on: date
    let (hits_or, _, _) = state.search_index.search_with_filters(
        "from:@alice from:@bob on:2026-12-02",
        Some(cid),
        50,
        alice.id,
        &nicknames,
        now,
        Some(0),
    );
    assert_eq!(hits_or.len(), 2); // expired message excluded!

    // Spoiler media snippet masked as [Spoiler photo] and filename omitted from matched_file_name & free-text search
    let (hits_spoiler, _, _) = state.search_index.search_with_filters(
        "has:media",
        Some(cid),
        50,
        alice.id,
        &nicknames,
        now,
        Some(0),
    );
    assert_eq!(hits_spoiler.len(), 1);
    assert_eq!(hits_spoiler[0].snippet, "[Spoiler photo]");
    assert_eq!(hits_spoiler[0].matched_file_name, None);
    let (hits_fn_leak, _, _) = state.search_index.search_with_filters(
        "passport",
        Some(cid),
        50,
        alice.id,
        &nicknames,
        now,
        Some(0),
    );
    assert!(hits_fn_leak.is_empty());

    // Inverted date range after > before returns zero hits
    let (hits_inv, _, _) = state.search_index.search_with_filters(
        "after:2026-12-10 before:2026-12-01",
        Some(cid),
        50,
        alice.id,
        &nicknames,
        now,
        Some(0),
    );
    assert!(hits_inv.is_empty());

    // End-to-end search_messages_core hydrates and returns invalid_filters cleanly with zero server filter leakage
    state.search_index.clear();
    let msg_id = Uuid::new_v4();
    let env = EncryptedMessageEnvelope {
        text: Some("Budget PDF attached".into()),
        attachment: Some(AttachmentMetadata {
            mime_type: "application/pdf".into(),
            file_name: "budget.pdf".into(),
            size_bytes: 12,
            media_nonce: "AAAAAAAAAAAAAAAA".into(),
            media_sha256: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".into(),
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
    let enc = encrypt_and_sign_message(cid, msg_id, 1, &epoch_key, &bob.keys.ed25519_private, &env).unwrap();
    {
        let mut store = state.supabase.local_store.lock().unwrap();
        store.messages.push(MessageRow {
            id: msg_id,
            conversation_id: cid,
            sender_id: bob.id,
            epoch: 1,
            nonce: Some(enc.nonce.to_vec()),
            ciphertext: Some(enc.ciphertext),
            signature: Some(enc.signature.to_vec()),
            media_object_path: Some(format!("{cid}/{msg_id}.enc")),
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: now - chrono::Duration::minutes(5),
        });
    }
    let res = search_messages_core(&state, r#"from:"Bobby Ops" has:file"#, Some(&cid.to_string()), 50)
        .await
        .expect("search_messages_core");
    assert_eq!(res.total_matches, 1);
    assert_eq!(res.hits[0].message_id, msg_id.to_string());
    assert!(res.invalid_filters.is_empty());
}

#[tokio::test]
async fn us2_disappearing_messages_permissions_tamper_edit_immutability_purge_and_reply_expiry() {
    use private_talk_lib::commands::conversations::{
        conversation_list_core, conversation_set_disappearing_timer_core,
    };
    use private_talk_lib::commands::messages::{
        bookmark_list_core, bookmark_toggle_core, message_edit_core, message_list_core,
        message_list_pinned_core, message_pin_core, message_send_core,
    };
    use private_talk_lib::commands::realtime::reconcile_expired_messages_core;
    use private_talk_lib::crypto::aead::{
        encrypt_and_sign_message, DecryptionStatus, EncryptedMessageEnvelope,
    };
    use private_talk_lib::handle_media_protocol;
    use private_talk_lib::supabase::MessageRow;

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let alice_state = AppState::new_for_test(dir.path().join("alice.dpapi"), client.clone());
    let bob_state = AppState::new_for_test(dir.path().join("bob.dpapi"), client.clone());

    let dm_cid = Uuid::new_v4();
    let grp_cid = Uuid::new_v4();
    let dm_ek = generate_epoch_key();
    let grp_ek = generate_epoch_key();

    let (alice, bob) = {
        let mut store = client.local_store.lock().unwrap();
        let alice = create_test_user(&mut store, "alice", "Alice");
        let bob = create_test_user(&mut store, "bob", "Bob");
        for (cid, is_group, host) in [(dm_cid, false, None), (grp_cid, true, Some(alice.id))] {
            store.conversations.insert(
                cid,
                ConversationRow {
                    id: cid,
                    is_group,
                    name: is_group.then(|| "Team".to_string()),
                    direct_pair_key: (!is_group).then(|| format!("{}:{}", alice.id.min(bob.id), alice.id.max(bob.id))),
                    host_id: host,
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
            for uid in [alice.id, bob.id] {
                store.members.push(ConversationMemberRow {
                    conversation_id: cid,
                    user_id: uid,
                    joined_at: Utc::now(),
                    added_by: alice.id,
                });
            }
        }
        (alice, bob)
    };

    let mut keys_map = HashMap::new();
    keys_map.insert(epoch_cache_key(dm_cid, 1), *dm_ek);
    keys_map.insert(epoch_cache_key(grp_cid, 1), *grp_ek);
    install_unlocked_session(&alice_state, &alice, keys_map.clone());
    install_unlocked_session(&bob_state, &bob, keys_map);

    // 1. Pre-existing DM message stays permanent after timer enabled
    let baseline = message_send_core(&alice_state, &dm_cid.to_string(), Some("baseline".into()), None, None, None)
        .await
        .expect("baseline send");
    assert!(baseline.expires_at.is_none());

    // 2. Non-host group timer change rejected; invalid TTL rejected
    let non_host_err = conversation_set_disappearing_timer_core(&bob_state, &grp_cid.to_string(), Some(3600))
        .await
        .expect_err("non-host group timer change must fail");
    assert_eq!(non_host_err.code, "FORBIDDEN");

    let bad_ttl_err = conversation_set_disappearing_timer_core(&alice_state, &dm_cid.to_string(), Some(123))
        .await
        .expect_err("invalid ttl must fail");
    assert_eq!(bad_ttl_err.code, "VALIDATION_ERROR");

    // 3. DM peer Bob enables 1h timer -> updates conversation & posts signed persistent notice
    let (updated_dm, _) = conversation_set_disappearing_timer_core(&bob_state, &dm_cid.to_string(), Some(3600))
        .await
        .expect("bob sets dm timer");
    assert_eq!(updated_dm.disappearing_ttl_seconds, Some(3600));

    let alice_msgs = message_list_core(&alice_state, &dm_cid.to_string(), 50, None, None)
        .await
        .expect("list dm");
    let notice = alice_msgs.iter().find(|m| m.system_notice.is_some()).expect("notice present");
    assert!(notice.expires_at.is_none());

    // 4. Send disappearing text + image, pin + bookmark + reply to it
    let img_path = dir.path().join("temp-secret.png");
    std::fs::write(&img_path, [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4]).unwrap();
    let exp_msg = message_send_core(
        &alice_state,
        &dm_cid.to_string(),
        Some("ephemeral secret".into()),
        Some(img_path.to_string_lossy().to_string()),
        None,
        None,
    )
    .await
    .expect("send disappearing media");
    assert!(exp_msg.expires_at.is_some());
    let exp_mid = Uuid::parse_str(&exp_msg.id).unwrap();

    // Edit preserves original expires_at
    let edited = message_edit_core(&alice_state, &exp_msg.id, "ephemeral edited")
        .await
        .expect("edit disappearing msg");
    assert_eq!(edited.expires_at, exp_msg.expires_at);

    // Direct row expires_at mutation fails closed in LocalLoopbackStore
    let mut_err = alice_state
        .supabase
        .local_store
        .lock()
        .unwrap()
        .try_update_expires_at(exp_mid, Some(Utc::now() + chrono::Duration::days(30)))
        .unwrap_err();
    assert!(format!("{mut_err}").contains("forbidden"));

    message_pin_core(&alice_state, &dm_cid.to_string(), &exp_msg.id)
        .await
        .expect("pin");
    bookmark_toggle_core(&alice_state, &dm_cid.to_string(), &exp_msg.id)
        .await
        .expect("bookmark");

    // Parent 2 expires in 3s (authentic signed expires_at) so child reply sees real deadline expiry on purge
    let short_mid = Uuid::new_v4();
    let short_exp = chrono::DateTime::<Utc>::from_timestamp(Utc::now().timestamp() + 3, 0).unwrap();
    let env_short = EncryptedMessageEnvelope {
        text: Some("short-lived parent".into()),
        attachment: None,
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: None,
        expires_at: Some(short_exp),
        system_notice: None,
    };
    let enc_short = encrypt_and_sign_message(dm_cid, short_mid, 1, &dm_ek, &alice.keys.ed25519_private, &env_short).unwrap();
    {
        let mut store = client.local_store.lock().unwrap();
        store.messages.push(MessageRow {
            id: short_mid,
            conversation_id: dm_cid,
            sender_id: alice.id,
            epoch: 1,
            nonce: Some(enc_short.nonce.to_vec()),
            ciphertext: Some(enc_short.ciphertext),
            signature: Some(enc_short.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: Some(short_exp),
            created_at: Utc::now(),
        });
    }

    // Disable timer for subsequent child reply so child outlives parent
    conversation_set_disappearing_timer_core(&alice_state, &dm_cid.to_string(), None)
        .await
        .expect("disable timer");
    let child_reply = message_send_core(
        &bob_state,
        &dm_cid.to_string(),
        Some("replying to expiring".into()),
        None,
        Some(short_mid.to_string()),
        None,
    )
    .await
    .expect("child reply");

    // 5. Tampering row.expires_at != env.expires_at fails closed
    let tamper_mid = Uuid::new_v4();
    let future_sec = chrono::DateTime::<Utc>::from_timestamp(Utc::now().timestamp() + 3600, 0).unwrap();
    let env_exp = EncryptedMessageEnvelope {
        text: Some("tampered expiry".into()),
        attachment: None,
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: None,
        expires_at: Some(future_sec),
        system_notice: None,
    };
    let enc_exp = encrypt_and_sign_message(dm_cid, tamper_mid, 1, &dm_ek, &alice.keys.ed25519_private, &env_exp).unwrap();
    {
        let mut store = client.local_store.lock().unwrap();
        store.messages.push(MessageRow {
            id: tamper_mid,
            conversation_id: dm_cid,
            sender_id: alice.id,
            epoch: 1,
            nonce: Some(enc_exp.nonce.to_vec()),
            ciphertext: Some(enc_exp.ciphertext),
            signature: Some(enc_exp.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None, // stripped on row!
            created_at: Utc::now(),
        });
    }
    let after_tamper = message_list_core(&alice_state, &dm_cid.to_string(), 50, None, None)
        .await
        .expect("list tamper");
    let tampered_dto = after_tamper.iter().find(|m| m.id == tamper_mid.to_string()).unwrap();
    assert_eq!(tampered_dto.status, DecryptionStatus::VerificationFailed);
    assert!(tampered_dto.text.is_none());

    // 6. Fast-forward expiration in store -> purge wipes DB row, chat-media object, RAM caches, bookmarks, pins, search, and degrades child reply to Expired
    while Utc::now() <= short_exp {
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    }
    {
        let mut store = client.local_store.lock().unwrap();
        let past = Utc::now() - chrono::Duration::seconds(10);
        if let Some(r) = store.messages.iter_mut().find(|m| m.id == exp_mid) {
            r.expires_at = Some(past);
        }
    }
    let purged = reconcile_expired_messages_core(&alice_state, Some(dm_cid))
        .await
        .expect("purge expired");
    assert!(!purged.is_empty());

    // Storage & RAM & protocol 404
    assert!(!client.local_store.lock().unwrap().chat_media.contains_key(&format!("{dm_cid}/{exp_mid}.enc")));
    assert_eq!(handle_media_protocol(&alice_state, &format!("/{dm_cid}/{exp_mid}")).status().as_u16(), 404);
    assert!(message_list_pinned_core(&alice_state, &dm_cid.to_string()).await.unwrap().is_empty());
    assert!(bookmark_list_core(&alice_state).await.unwrap().is_empty());

    // Baseline still intact; child reply degraded to Expired
    let final_msgs = message_list_core(&bob_state, &dm_cid.to_string(), 50, None, None)
        .await
        .expect("final list");
    assert!(final_msgs.iter().any(|m| m.id == baseline.id));
    assert!(!final_msgs.iter().any(|m| m.id == exp_msg.id));
    let child_dto = final_msgs.iter().find(|m| m.id == child_reply.id).unwrap();
    let r = child_dto.reply_to.as_ref().expect("reply_to present");
    assert_eq!(r.status, DecryptionStatus::Expired);
    assert!(r.text.is_none());
    assert!(r.quoted_text.is_none());

    let convs = conversation_list_core(&alice_state).await.unwrap();
    assert_eq!(convs.len(), 2);
}

#[tokio::test]
async fn us3_quote_selected_reply_validation_spoiler_masking_and_parent_cleanup() {
    use private_talk_lib::commands::messages::{
        message_list_core, message_remove_core, message_send_with_options_core,
    };
    use private_talk_lib::commands::outbox::{outbox_enqueue_with_options_core, outbox_flush_headless};
    use private_talk_lib::crypto::aead::{
        encrypt_and_sign_message, verify_and_decrypt_message, DecryptionStatus,
        EncryptedMessageEnvelope,
    };

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let alice_state = AppState::new_for_test(dir.path().join("alice.dpapi"), client.clone());
    let bob_state = AppState::new_for_test(dir.path().join("bob.dpapi"), client.clone());

    let dm_cid = Uuid::new_v4();
    let dm_ek = generate_epoch_key();
    let (alice, bob) = {
        let mut store = client.local_store.lock().unwrap();
        let alice = create_test_user(&mut store, "alice", "Alice");
        let bob = create_test_user(&mut store, "bob", "Bob");
        store.conversations.insert(
            dm_cid,
            ConversationRow {
                id: dm_cid,
                is_group: false,
                name: None,
                direct_pair_key: Some(format!("{}:{}", alice.id.min(bob.id), alice.id.max(bob.id))),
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
        for uid in [alice.id, bob.id] {
            store.members.push(ConversationMemberRow {
                conversation_id: dm_cid,
                user_id: uid,
                joined_at: Utc::now(),
                added_by: alice.id,
            });
        }
        (alice, bob)
    };

    let mut keys_map = HashMap::new();
    keys_map.insert(epoch_cache_key(dm_cid, 1), *dm_ek);
    install_unlocked_session(&alice_state, &alice, keys_map.clone());
    install_unlocked_session(&bob_state, &bob, keys_map);

    // 1. Negative crypto envelope validation for reply_quote_text
    let bad_mid = Uuid::new_v4();
    let invalid_envelopes = vec![
        // Quote without reply_to_message_id
        EncryptedMessageEnvelope {
            text: Some("hi".into()),
            attachment: None,
            reply_to_message_id: None,
            reply_quote_text: Some("orphan quote".into()),
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        },
        // Whitespace-only quote
        EncryptedMessageEnvelope {
            text: Some("hi".into()),
            attachment: None,
            reply_to_message_id: Some(Uuid::new_v4()),
            reply_quote_text: Some("   ".into()),
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        },
        // >300 Unicode chars
        EncryptedMessageEnvelope {
            text: Some("hi".into()),
            attachment: None,
            reply_to_message_id: Some(Uuid::new_v4()),
            reply_quote_text: Some("é".repeat(301)),
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        },
        // Disallowed control character
        EncryptedMessageEnvelope {
            text: Some("hi".into()),
            attachment: None,
            reply_to_message_id: Some(Uuid::new_v4()),
            reply_quote_text: Some("bad\u{0007}bell".into()),
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        },
    ];
    for env in invalid_envelopes {
        let enc = encrypt_and_sign_message(dm_cid, bad_mid, 1, &dm_ek, &alice.keys.ed25519_private, &env).unwrap();
        let dec = verify_and_decrypt_message(
            dm_cid,
            bad_mid,
            1,
            &dm_ek,
            &alice.keys.ed25519_public,
            &enc.nonce,
            &enc.ciphertext,
            &enc.signature,
        );
        assert_eq!(dec, Err(DecryptionStatus::VerificationFailed));
    }

    // 2. Parent message + send validation (orphan / >300 chars / spoiler masking)
    let parent = message_send_with_options_core(
        &alice_state,
        &dm_cid.to_string(),
        Some("Sentence one. Check ||top secret spoiler|| and deploy today.".into()),
        None,
        None,
        None,
        None,
        None,
        false,
    )
    .await
    .expect("parent send");

    let orphan_err = message_send_with_options_core(
        &bob_state,
        &dm_cid.to_string(),
        Some("reply text".into()),
        None,
        None,
        None,
        None,
        Some("orphan quote".into()),
        false,
    )
    .await
    .expect_err("quote without reply_to must fail");
    assert_eq!(orphan_err.code, "VALIDATION_ERROR");

    let too_long_err = message_send_with_options_core(
        &bob_state,
        &dm_cid.to_string(),
        Some("reply text".into()),
        None,
        Some(parent.id.clone()),
        None,
        None,
        Some("x".repeat(301)),
        false,
    )
    .await
    .expect_err("quote >300 chars must fail");
    assert_eq!(too_long_err.code, "VALIDATION_ERROR");

    // Spoiler markup inside quote is defensively masked to [Spoiler]
    let sent_quote = message_send_with_options_core(
        &bob_state,
        &dm_cid.to_string(),
        Some("Noted".into()),
        None,
        Some(parent.id.clone()),
        None,
        None,
        Some("Check ||top secret spoiler|| now".into()),
        false,
    )
    .await
    .expect("send quoted reply");
    assert_eq!(
        sent_quote.reply_to.as_ref().and_then(|r| r.quoted_text.as_deref()),
        Some("Check [Spoiler] now")
    );

    // 3. Outbox preserves reply_quote_text across flush
    let queued = outbox_enqueue_with_options_core(
        &bob_state,
        &dm_cid.to_string(),
        Some("queued quote reply".into()),
        None,
        Some(parent.id.clone()),
        None,
        None,
        Some("queued ||hidden||".into()),
        false,
    )
    .await
    .expect("enqueue quoted");
    assert_eq!(queued.reply_quote_text.as_deref(), Some("queued [Spoiler]"));
    outbox_flush_headless(&bob_state).await.expect("flush quoted");

    let list_before = message_list_core(&alice_state, &dm_cid.to_string(), 50, None, None)
        .await
        .expect("list before remove");
    let flushed_msg = list_before
        .iter()
        .find(|m| m.text.as_deref() == Some("queued quote reply"))
        .unwrap();
    assert_eq!(
        flushed_msg.reply_to.as_ref().and_then(|r| r.quoted_text.as_deref()),
        Some("queued [Spoiler]")
    );

    // 4. Removing parent clears quoted_text on replies
    message_remove_core(&alice_state, &parent.id)
        .await
        .expect("remove parent");
    let list_after = message_list_core(&alice_state, &dm_cid.to_string(), 50, None, None)
        .await
        .expect("list after remove");
    let degraded = list_after.iter().find(|m| m.id == sent_quote.id).unwrap();
    let r = degraded.reply_to.as_ref().unwrap();
    assert_eq!(r.status, DecryptionStatus::Removed);
    assert!(r.quoted_text.is_none());
}

#[tokio::test]
async fn us4_spoiler_media_validation_masking_forwarding_and_batch_outbox() {
    use private_talk_lib::commands::conversations::conversation_list_core;
    use private_talk_lib::commands::dto::OutboxBatchItemInput;
    use private_talk_lib::commands::messages::{
        bookmark_list_core, bookmark_toggle_core, message_forward_core, message_list_core,
        message_send_with_options_core, search_messages_core,
    };
    use private_talk_lib::commands::outbox::{outbox_enqueue_batch_core, outbox_flush_headless};
    use private_talk_lib::crypto::aead::{
        encrypt_and_sign_message, verify_and_decrypt_message, AttachmentMetadata, DecryptionStatus,
        EncryptedMessageEnvelope,
    };

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let alice_state = AppState::new_for_test(dir.path().join("alice.dpapi"), client.clone());
    let bob_state = AppState::new_for_test(dir.path().join("bob.dpapi"), client.clone());

    let dm_cid = Uuid::new_v4();
    let target_cid = Uuid::new_v4();
    let dm_ek = generate_epoch_key();
    let target_ek = generate_epoch_key();

    let (alice, bob) = {
        let mut store = client.local_store.lock().unwrap();
        let alice = create_test_user(&mut store, "alice", "Alice");
        let bob = create_test_user(&mut store, "bob", "Bob");
        for (cid, dpk) in [
            (dm_cid, Some(format!("{}:{}", alice.id.min(bob.id), alice.id.max(bob.id)))),
            (target_cid, Some(format!("{}:{}", alice.id, alice.id))),
        ] {
            store.conversations.insert(
                cid,
                ConversationRow {
                    id: cid,
                    is_group: false,
                    name: None,
                    direct_pair_key: dpk,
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
                user_id: alice.id,
                joined_at: Utc::now(),
                added_by: alice.id,
            });
            if cid == dm_cid {
                store.members.push(ConversationMemberRow {
                    conversation_id: cid,
                    user_id: bob.id,
                    joined_at: Utc::now(),
                    added_by: alice.id,
                });
            }
        }
        (alice, bob)
    };

    let mut keys_map = HashMap::new();
    keys_map.insert(epoch_cache_key(dm_cid, 1), *dm_ek);
    keys_map.insert(epoch_cache_key(target_cid, 1), *target_ek);
    install_unlocked_session(&alice_state, &alice, keys_map.clone());
    install_unlocked_session(&bob_state, &bob, keys_map);

    // 1. Negative test: is_spoiler on non-media mime fails closed on decrypt and send
    let bad_mid = Uuid::new_v4();
    let bad_env = EncryptedMessageEnvelope {
        text: None,
        attachment: Some(AttachmentMetadata {
            mime_type: "application/pdf".to_string(),
            file_name: "secret.pdf".to_string(),
            size_bytes: 12,
            media_nonce: "AAAAAAAAAAAAAAAA".to_string(),
            media_sha256: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".to_string(),
            is_spoiler: true,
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
    let enc_bad = encrypt_and_sign_message(dm_cid, bad_mid, 1, &dm_ek, &alice.keys.ed25519_private, &bad_env).unwrap();
    assert_eq!(
        verify_and_decrypt_message(dm_cid, bad_mid, 1, &dm_ek, &alice.keys.ed25519_public, &enc_bad.nonce, &enc_bad.ciphertext, &enc_bad.signature),
        Err(DecryptionStatus::VerificationFailed)
    );

    let pdf_path = dir.path().join("doc-secret.pdf");
    std::fs::write(&pdf_path, b"%PDF-1.4\n1 0 obj\n").unwrap();
    let pdf_err = message_send_with_options_core(
        &alice_state,
        &dm_cid.to_string(),
        None,
        Some(pdf_path.to_string_lossy().to_string()),
        None,
        None,
        None,
        None,
        true,
    )
    .await
    .expect_err("spoiler on PDF must be rejected");
    assert_eq!(pdf_err.code, "VALIDATION_ERROR");

    // 2. Send spoiler photo -> check secondary surfaces & masking
    let png_path = dir.path().join("secret-surprise-gift.png");
    std::fs::write(&png_path, [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 9, 8, 7, 6]).unwrap();
    let spoiler_msg = message_send_with_options_core(
        &alice_state,
        &dm_cid.to_string(),
        None,
        Some(png_path.to_string_lossy().to_string()),
        None,
        None,
        None,
        None,
        true,
    )
    .await
    .expect("send spoiler photo");
    assert!(spoiler_msg.attachment.as_ref().unwrap().is_spoiler);

    // Latest preview masks filename -> [Spoiler photo]
    let convs = conversation_list_core(&bob_state).await.unwrap();
    let dm_conv = convs.iter().find(|c| c.id == dm_cid.to_string()).unwrap();
    assert_eq!(dm_conv.latest_preview.as_deref(), Some("[Spoiler photo]"));

    // Reply carries attachment_is_spoiler = true
    let reply = message_send_with_options_core(
        &bob_state,
        &dm_cid.to_string(),
        Some("Whoa!".into()),
        None,
        Some(spoiler_msg.id.clone()),
        None,
        None,
        None,
        false,
    )
    .await
    .unwrap();
    assert!(reply.reply_to.as_ref().unwrap().attachment_is_spoiler);

    // Bookmark masks spoiler attachment filename even after server refresh
    bookmark_toggle_core(&alice_state, &dm_cid.to_string(), &spoiler_msg.id).await.unwrap();
    let bms = bookmark_list_core(&alice_state).await.unwrap();
    assert_eq!(bms[0].attachment_file_name.as_deref(), Some("[Spoiler photo]"));
    {
        let sess = alice_state.active_session().unwrap();
        assert_eq!(
            sess.saved_bookmarks[0].attachment_file_name.as_deref(),
            Some("[Spoiler photo]")
        );
        assert!(sess.saved_bookmarks[0].attachment_is_spoiler);
    }

    // Search never reveals raw spoiler filename
    let _ = message_list_core(&alice_state, &dm_cid.to_string(), 50, None, None).await.unwrap();
    let search_hits = search_messages_core(&alice_state, "surprise-gift", Some(&dm_cid.to_string()), 50).await.unwrap();
    assert_eq!(search_hits.total_matches, 0);

    // Forward preserves is_spoiler: true
    let fwd = message_forward_core(
        &alice_state,
        &dm_cid.to_string(),
        &[spoiler_msg.id.clone()],
        &target_cid.to_string(),
    )
    .await
    .expect("forward spoiler");
    assert!(fwd[0].attachment.as_ref().unwrap().is_spoiler);

    // 3. Batch outbox preserves per-item attachment_is_spoiler
    let plain_png = dir.path().join("plain-normal.png");
    std::fs::write(&plain_png, [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 1, 1, 1]).unwrap();
    let queued = outbox_enqueue_batch_core(
        &alice_state,
        &dm_cid.to_string(),
        vec![
            OutboxBatchItemInput {
                text: None,
                attachment_path: Some(png_path.to_string_lossy().to_string()),
                reply_to_message_id: None,
                reply_quote_text: None,
                attachment_is_spoiler: true,
                pasted_attachment: None,
                pasted_blob_id: None,
                attachment_width: None,
                attachment_height: None,
                link_preview: None,
            },
            OutboxBatchItemInput {
                text: None,
                attachment_path: Some(plain_png.to_string_lossy().to_string()),
                reply_to_message_id: None,
                reply_quote_text: None,
                attachment_is_spoiler: false,
                pasted_attachment: None,
                pasted_blob_id: None,
                attachment_width: None,
                attachment_height: None,
                link_preview: None,
            },
        ],
    )
    .await
    .unwrap();
    assert!(queued[0].attachment_is_spoiler);
    assert!(!queued[1].attachment_is_spoiler);
    outbox_flush_headless(&alice_state).await.unwrap();

    let all_dm = message_list_core(&bob_state, &dm_cid.to_string(), 50, None, None).await.unwrap();
    let spoilers_count = all_dm
        .iter()
        .filter(|m| m.attachment.as_ref().is_some_and(|a| a.is_spoiler))
        .count();
    assert_eq!(spoilers_count, 2);
}

#[tokio::test]
async fn us5_custom_quick_emojis_dpapi_isolation_validation_and_lock_clearing() {
    use private_talk_lib::commands::auth::{
        auth_lock_session_core, auth_register_core, auth_restore_session_state_core,
        auth_unlock_session_core, RegisterArgs,
    };
    use private_talk_lib::commands::dto::SessionRestoreStatus;
    use private_talk_lib::commands::preferences::{
        conversation_quick_emoji_set_core, quick_reactions_set_core,
    };
    use private_talk_lib::platform::dpapi::{
        emoji_prefs_path, load_emoji_prefs, save_emoji_prefs, DpapiProtectedEmojiPreferences,
    };

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let session_file = dir.path().join("prof-a").join("session.dpapi");
    let session_file_b = dir.path().join("prof-b").join("session.dpapi");
    let alice_state = AppState::new_for_test(session_file.clone(), client.clone());

    let alice_profile = auth_register_core(
        &alice_state,
        RegisterArgs {
            username: "alice_us5".into(),
            password: "TestPass123!@#".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("register alice");
    let alice_id = Uuid::parse_str(&alice_profile.id).unwrap();
    let bob_id = Uuid::new_v4();

    // 1. Direct DPAPI roundtrip + profile isolation + tamper/user mismatch rejection
    let prefs_path = emoji_prefs_path(&session_file, alice_id);
    assert!(prefs_path
        .file_name()
        .unwrap()
        .to_string_lossy()
        .contains(&format!("emoji-prefs-{}.dpapi", alice_id)));

    let conv_a = Uuid::new_v4();
    let mut map = HashMap::new();
    map.insert(conv_a, "🚀".to_string());
    let payload = DpapiProtectedEmojiPreferences {
        version: 1,
        user_id: alice_id,
        quick_send_emojis: map,
        quick_reaction_emojis: vec![
            "🚀".into(),
            "❤️".into(),
            "😂".into(),
            "😮".into(),
            "😢".into(),
            "🔥".into(),
        ],
    };
    save_emoji_prefs(&session_file, &payload).expect("save emoji prefs");
    let loaded = load_emoji_prefs(&session_file, alice_id)
        .expect("load emoji prefs")
        .expect("present");
    assert_eq!(loaded.quick_send_emojis.get(&conv_a).map(String::as_str), Some("🚀"));
    assert_eq!(loaded.quick_reaction_emojis.len(), 6);

    // Other profile path & other user id do not leak
    assert!(load_emoji_prefs(&session_file_b, alice_id).unwrap().is_none());
    assert!(load_emoji_prefs(&session_file, bob_id).unwrap().is_none());
    // Copying Alice's DPAPI file onto Bob's path fails closed on mismatched user_id
    let bob_prefs_path = emoji_prefs_path(&session_file, bob_id);
    std::fs::copy(&prefs_path, &bob_prefs_path).unwrap();
    assert!(load_emoji_prefs(&session_file, bob_id).is_err());
    std::fs::remove_file(&bob_prefs_path).unwrap();

    // Tampered ciphertext bytes fail closed
    let mut raw = std::fs::read(&prefs_path).unwrap();
    let mid = raw.len() / 2;
    raw[mid] ^= 0xFF;
    std::fs::write(&prefs_path, &raw).unwrap();
    assert!(load_emoji_prefs(&session_file, alice_id).is_err());
    std::fs::remove_file(&prefs_path).unwrap();

    // 2. Command validation for conversation_quick_emoji_set_core & quick_reactions_set_core
    let bad_emoji = conversation_quick_emoji_set_core(&alice_state, &conv_a.to_string(), Some("ab".into()))
        .await
        .expect_err("non-catalog emoji rejected");
    assert_eq!(bad_emoji.code, "VALIDATION_ERROR");

    let mut set_ok = conversation_quick_emoji_set_core(&alice_state, &conv_a.to_string(), Some("❤️".into()))
        .await
        .expect("set custom quick send");
    assert_eq!(
        set_ok.quick_send_emojis.get(&conv_a.to_string()).map(String::as_str),
        Some("❤️")
    );

    // >500 cap enforcement
    for _ in 0..499 {
        conversation_quick_emoji_set_core(&alice_state, &Uuid::new_v4().to_string(), Some("🔥".into()))
            .await
            .expect("within 500 cap");
    }
    let cap_err = conversation_quick_emoji_set_core(&alice_state, &Uuid::new_v4().to_string(), Some("🔥".into()))
        .await
        .expect_err("501st entry rejected");
    assert_eq!(cap_err.code, "VALIDATION_ERROR");

    // Reset works cleanly
    set_ok = conversation_quick_emoji_set_core(&alice_state, &conv_a.to_string(), None)
        .await
        .expect("reset quick send");
    assert!(!set_ok.quick_send_emojis.contains_key(&conv_a.to_string()));

    // Set again to verify lock/unlock persistence
    conversation_quick_emoji_set_core(&alice_state, &conv_a.to_string(), Some("🎉".into()))
        .await
        .unwrap();

    // Quick reaction validation: len != 6, duplicate, invalid
    assert_eq!(
        quick_reactions_set_core(&alice_state, Some(vec!["👍".into()]))
            .await
            .unwrap_err()
            .code,
        "VALIDATION_ERROR"
    );
    assert_eq!(
        quick_reactions_set_core(
            &alice_state,
            Some(vec!["👍".into(), "👍".into(), "😂".into(), "😮".into(), "😢".into(), "🔥".into()])
        )
        .await
        .unwrap_err()
        .code,
        "VALIDATION_ERROR"
    );
    assert_eq!(
        quick_reactions_set_core(
            &alice_state,
            Some(vec!["👍".into(), "not-emoji".into(), "😂".into(), "😮".into(), "😢".into(), "🔥".into()])
        )
        .await
        .unwrap_err()
        .code,
        "VALIDATION_ERROR"
    );

    let custom_bar = vec![
        "🚀".to_string(),
        "❤️".to_string(),
        "😂".to_string(),
        "😮".to_string(),
        "😢".to_string(),
        "🔥".to_string(),
    ];
    let updated_bar = quick_reactions_set_core(&alice_state, Some(custom_bar.clone()))
        .await
        .expect("set 6 custom hover reactions");
    assert_eq!(updated_bar.quick_reaction_emojis, custom_bar);

    // 3. Lock hides prefs, unlock & restore re-hydrate from DPAPI file
    let locked = auth_lock_session_core(&alice_state).await.expect("lock");
    assert_eq!(locked.status, SessionRestoreStatus::Locked);
    assert!(locked.quick_send_emojis.is_empty());
    assert!(locked.quick_reaction_emojis.is_empty());

    let restored_locked = auth_restore_session_state_core(&alice_state).await.unwrap();
    assert!(restored_locked.quick_send_emojis.is_empty());
    assert!(restored_locked.quick_reaction_emojis.is_empty());

    let unlocked = auth_unlock_session_core(&alice_state, "TestPass123!@#")
        .await
        .expect("unlock");
    assert_eq!(unlocked.status, SessionRestoreStatus::Unlocked);
    assert_eq!(
        unlocked.quick_send_emojis.get(&conv_a.to_string()).map(String::as_str),
        Some("🎉")
    );
    assert_eq!(unlocked.quick_reaction_emojis, custom_bar);
}
