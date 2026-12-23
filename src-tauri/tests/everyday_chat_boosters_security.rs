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

fn create_test_user(store: &mut private_talk_lib::supabase::LocalLoopbackStore, username: &str, display_name: &str) -> TestUser {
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
fn scaffold_harness_compiles() {
    let (_dir, state, user, _cid) = setup_single_user_state();
    let guard = state.session.lock().unwrap();
    assert_eq!(guard.as_ref().unwrap().user_id, user.id);
}

#[tokio::test]
async fn us2_spoiler_masking_across_previews_replies_bookmarks_search_and_fail_closed() {
    use private_talk_lib::commands::conversations::conversation_list_core;
    use private_talk_lib::commands::messages::{
        bookmark_list_core, bookmark_toggle_core, message_send_core,
    };
    use private_talk_lib::commands::spoiler::mask_spoilers;
    use private_talk_lib::crypto::aead::{encrypt_and_sign_message, EncryptedMessageEnvelope};
    use private_talk_lib::state::search_index::SearchIndex;
    use private_talk_lib::supabase::MessageRow;

    let (_dir, state, user, cid) = setup_single_user_state();
    let ep_key = *state
        .session
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .cached_epoch_keys
        .get(&epoch_cache_key(cid, 1))
        .unwrap();

    let sent = message_send_core(
        &state,
        &cid.to_string(),
        Some("Meet at ||secret bunker https://hidden.example|| tonight".to_string()),
        None,
        None,
        None,
    )
    .await
    .expect("send spoiler message");

    // 1. Sidebar preview masks spoiler
    let convs = conversation_list_core(&state).await.expect("list convs");
    let preview = convs[0].latest_preview.as_deref().unwrap_or("");
    assert_eq!(preview, "Meet at [Spoiler] tonight");
    assert!(!preview.contains("secret bunker"));

    // 2. Reply preview masks spoiler
    let reply = message_send_core(
        &state,
        &cid.to_string(),
        Some("Noted".to_string()),
        None,
        Some(sent.id.clone()),
        None,
    )
    .await
    .expect("send reply");
    let reply_text = reply
        .reply_to
        .as_ref()
        .and_then(|r| r.text.as_deref())
        .unwrap_or("");
    assert_eq!(reply_text, "Meet at [Spoiler] tonight");
    assert!(!reply_text.contains("secret bunker"));

    // 3. Bookmark preview masks spoiler on write and read
    bookmark_toggle_core(&state, &cid.to_string(), &sent.id)
        .await
        .expect("bookmark toggle");
    let bookmarks = bookmark_list_core(&state).await.expect("bookmark list");
    assert_eq!(
        bookmarks[0].text_preview.as_deref(),
        Some("Meet at [Spoiler] tonight")
    );

    // 4. SearchIndex masks spoilers in snippets and excludes spoiler URLs
    let index = SearchIndex::new();
    index.upsert_dto(&sent);
    let (hits, _) = index.search("tonight", Some(cid), 10);
    assert_eq!(hits.len(), 1);
    assert!(!hits[0].snippet.contains("secret bunker"));
    assert!(hits[0].snippet.contains("[Spoiler]"));
    let shared = index.list_shared_items(cid);
    assert!(shared.links.is_empty());

    // 5. VerificationFailed messages never expose spoiler or any text
    let bad_mid = Uuid::new_v4();
    let env = EncryptedMessageEnvelope {
        text: Some("||forged||".to_string()),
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
    let payload = encrypt_and_sign_message(
        cid,
        bad_mid,
        1,
        &ep_key,
        &user.keys.ed25519_private,
        &env,
    )
    .expect("wrap");
    {
        let mut store = state.supabase.local_store.lock().unwrap();
        store.messages.push(MessageRow {
            id: bad_mid,
            conversation_id: cid,
            sender_id: user.id,
            epoch: 1,
            nonce: Some(payload.nonce.to_vec()),
            ciphertext: Some(payload.ciphertext),
            signature: Some(vec![0u8; 64]), // tampered signature
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: Utc::now(),
        });
    }
    let convs_after = conversation_list_core(&state).await.expect("list convs");
    assert_eq!(
        convs_after[0].latest_preview.as_deref(),
        Some("Verification failed — content blocked")
    );
    assert_eq!(mask_spoilers("`||code||` ||real||"), "`||code||` [Spoiler]");
}

#[tokio::test]
async fn us3_unread_attention_scan_bounded_and_fail_closed() {
    use chrono::Duration;
    use private_talk_lib::commands::conversations::conversation_list_core;
    use private_talk_lib::crypto::aead::{encrypt_and_sign_message, EncryptedMessageEnvelope};
    use private_talk_lib::platform::dpapi::LocalReadWatermark;
    use private_talk_lib::supabase::MessageRow;

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client);

    let cid = Uuid::new_v4();
    let other_cid = Uuid::new_v4();
    let epoch_key = generate_epoch_key();
    let (alice, bob) = {
        let mut store = state.supabase.local_store.lock().unwrap();
        let alice = create_test_user(&mut store, "alice", "Alice");
        let bob = create_test_user(&mut store, "bob", "Bob");
        for (id, is_group) in [(cid, true), (other_cid, false)] {
            store.conversations.insert(
                id,
                ConversationRow {
                    id,
                    is_group,
                    name: if is_group { Some("Ops".into()) } else { None },
                    direct_pair_key: None,
                    host_id: if is_group { Some(alice.id) } else { None },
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
                conversation_id: id,
                user_id: alice.id,
                joined_at: Utc::now(),
                added_by: alice.id,
            });
            store.members.push(ConversationMemberRow {
                conversation_id: id,
                user_id: bob.id,
                joined_at: Utc::now(),
                added_by: alice.id,
            });
        }
        (alice, bob)
    };

    let mut cached = HashMap::new();
    cached.insert(epoch_cache_key(cid, 1), *epoch_key);
    cached.insert(epoch_cache_key(other_cid, 1), *epoch_key);
    install_unlocked_session(&state, &alice, cached);
    state
        .session
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .conversation_alert_modes
        .insert(cid, private_talk_lib::platform::dpapi::ConversationAlertMode::MentionsOnly);

    let base_time = Utc::now() - Duration::minutes(200);
    let alice_parent_id = Uuid::new_v4();
    let other_alice_parent_id = Uuid::new_v4();
    let mut push_msg = |conv_id: Uuid,
                        mid: Uuid,
                        sender: &TestUser,
                        text: &str,
                        reply_to: Option<Uuid>,
                        offset_secs: i64,
                        is_removed: bool,
                        tamper_sig: bool| {
        let env = EncryptedMessageEnvelope {
            text: Some(text.to_string()),
            attachment: None,
            reply_to_message_id: reply_to,
            reply_quote_text: None,
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        };
        let payload = encrypt_and_sign_message(
            conv_id,
            mid,
            1,
            &epoch_key,
            &sender.keys.ed25519_private,
            &env,
        )
        .unwrap();
        let mut store = state.supabase.local_store.lock().unwrap();
        store.messages.push(MessageRow {
            id: mid,
            conversation_id: conv_id,
            sender_id: sender.id,
            epoch: 1,
            nonce: Some(payload.nonce.to_vec()),
            ciphertext: Some(payload.ciphertext),
            signature: Some(if tamper_sig {
                vec![0u8; 64]
            } else {
                payload.signature.to_vec()
            }),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed,
            removed_at: None,
            expires_at: None,
            created_at: base_time + Duration::seconds(offset_secs),
        });
    };

    // Alice's earlier messages (mark as read by Alice so only Bob's are unread)
    push_msg(cid, alice_parent_id, &alice, "Earlier msg", None, 1, false, false);
    push_msg(other_cid, other_alice_parent_id, &alice, "Other conv", None, 1, false, false);

    // 105 unread messages from Bob across > 1 page
    let m_mention = Uuid::new_v4();
    let m_reply = Uuid::new_v4();
    let m_all = Uuid::new_v4();
    let m_tampered = Uuid::new_v4();
    let m_removed = Uuid::new_v4();
    let m_cross_conv_spoof = Uuid::new_v4();
    let m_self_mention = Uuid::new_v4();

    for idx in 0..105i64 {
        let mid = match idx {
            2 => m_mention,
            50 => m_reply,
            80 => m_all,
            85 => m_tampered,
            90 => m_removed,
            95 => m_cross_conv_spoof,
            _ => Uuid::new_v4(),
        };
        let (text, reply_to, is_removed, tamper) = match idx {
            2 => ("Hey @alice check this", None, false, false),
            50 => ("Direct reply to you", Some(alice_parent_id), false, false),
            80 => ("Heads up @all", None, false, false),
            85 => ("Forged @alice", None, false, true),
            90 => ("Removed @alice", None, true, false),
            95 => ("Cross conv spoof", Some(other_alice_parent_id), false, false),
            _ => ("Just noise", None, false, false),
        };
        push_msg(cid, mid, &bob, text, reply_to, 10 + idx, is_removed, tamper);
    }
    push_msg(cid, m_self_mention, &alice, "Note @alice", None, 200, false, false);

    let convs = conversation_list_core(&state).await.expect("list convs");
    let group_conv = convs.iter().find(|c| c.id == cid.to_string()).unwrap();
    assert_eq!(
        group_conv.unread_attention_message_ids,
        vec![m_mention.to_string(), m_reply.to_string(), m_all.to_string()]
    );

    // Local read watermark at m_reply excludes m_mention & m_reply, leaving only m_all
    {
        let mut sess_guard = state.session.lock().unwrap();
        sess_guard.as_mut().unwrap().local_read_watermarks.insert(
            cid,
            LocalReadWatermark {
                message_id: m_reply,
                created_at: base_time + Duration::seconds(10 + 50),
            },
        );
    }
    let convs_wm = conversation_list_core(&state).await.expect("list convs wm");
    let group_wm = convs_wm.iter().find(|c| c.id == cid.to_string()).unwrap();
    assert_eq!(group_wm.unread_attention_message_ids, vec![m_all.to_string()]);
}

#[tokio::test]
async fn us3_load_conversation_dto_populates_unread_attention_and_respects_watermark() {
    use chrono::Duration;
    use private_talk_lib::commands::conversations::load_conversation_dto;
    use private_talk_lib::crypto::aead::{encrypt_and_sign_message, EncryptedMessageEnvelope};
    use private_talk_lib::platform::dpapi::LocalReadWatermark;
    use private_talk_lib::supabase::MessageRow;

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client);

    let cid = Uuid::new_v4();
    let other_cid = Uuid::new_v4();
    let epoch_key = generate_epoch_key();
    let (alice, bob) = {
        let mut store = state.supabase.local_store.lock().unwrap();
        let alice = create_test_user(&mut store, "alice", "Alice");
        let bob = create_test_user(&mut store, "bob", "Bob");
        for conv_id in [cid, other_cid] {
            let now = Utc::now() - Duration::hours(1);
            store.conversations.insert(
                conv_id,
                ConversationRow {
                    id: conv_id,
                    is_group: true,
                    name: Some("Realtime Group".to_string()),
                    direct_pair_key: None,
                    host_id: Some(alice.id),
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
                    created_at: now,
                    updated_at: now,
                },
            );
            for uid in [alice.id, bob.id] {
                store.members.push(ConversationMemberRow {
                    conversation_id: conv_id,
                    user_id: uid,
                    joined_at: now,
                    added_by: alice.id,
                });
            }
        }
        (alice, bob)
    };

    let mut cached = HashMap::new();
    cached.insert(epoch_cache_key(cid, 1), *epoch_key);
    cached.insert(epoch_cache_key(other_cid, 1), *epoch_key);
    install_unlocked_session(&state, &alice, cached);
    state
        .session
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .conversation_alert_modes
        .insert(cid, private_talk_lib::platform::dpapi::ConversationAlertMode::MentionsOnly);

    let base_time = Utc::now() - Duration::minutes(30);
    let m_parent = Uuid::new_v4();
    let m_mention = Uuid::new_v4();
    let m_reply = Uuid::new_v4();
    let m_tampered = Uuid::new_v4();

    let push_msg = |store: &mut private_talk_lib::supabase::LocalLoopbackStore,
                    conv_id: Uuid,
                    mid: Uuid,
                    sender: &TestUser,
                    text: &str,
                    reply_to: Option<Uuid>,
                    offset_secs: i64,
                    tamper_sig: bool| {
        let env = EncryptedMessageEnvelope {
            text: Some(text.to_string()),
            attachment: None,
            reply_to_message_id: reply_to,
            reply_quote_text: None,
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        };
        let payload = encrypt_and_sign_message(
            conv_id,
            mid,
            1,
            &epoch_key,
            &sender.keys.ed25519_private,
            &env,
        )
        .unwrap();
        store.messages.push(MessageRow {
            id: mid,
            conversation_id: conv_id,
            sender_id: sender.id,
            epoch: 1,
            nonce: Some(payload.nonce.to_vec()),
            ciphertext: Some(payload.ciphertext),
            signature: Some(if tamper_sig {
                vec![0u8; 64]
            } else {
                payload.signature.to_vec()
            }),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: base_time + Duration::seconds(offset_secs),
        });
    };

    {
        let mut store = state.supabase.local_store.lock().unwrap();
        push_msg(&mut store, cid, m_parent, &alice, "Original", None, 1, false);
        push_msg(&mut store, cid, m_mention, &bob, "Ping @alice", None, 10, false);
        push_msg(&mut store, cid, m_reply, &bob, "Direct reply", Some(m_parent), 20, false);
        push_msg(&mut store, cid, m_tampered, &bob, "Tampered @alice", None, 30, true);
    }

    // Mirrors `realtime:conversation_updated` hydration after message insert trigger bumps `updated_at`.
    let dto = load_conversation_dto(&state, cid)
        .await
        .expect("load conversation dto");
    assert_eq!(dto.unread_count, 3);
    assert_eq!(
        dto.unread_attention_message_ids,
        vec![m_mention.to_string(), m_reply.to_string()]
    );

    // Conversation with 0 unreads keeps empty attention IDs.
    let other_dto = load_conversation_dto(&state, other_cid)
        .await
        .expect("load empty conversation dto");
    assert_eq!(other_dto.unread_count, 0);
    assert!(other_dto.unread_attention_message_ids.is_empty());

    // Local read watermark excludes m_mention while leaving m_reply.
    {
        let mut sess_guard = state.session.lock().unwrap();
        sess_guard.as_mut().unwrap().local_read_watermarks.insert(
            cid,
            LocalReadWatermark {
                message_id: m_mention,
                created_at: base_time + Duration::seconds(10),
            },
        );
    }
    let dto_wm = load_conversation_dto(&state, cid)
        .await
        .expect("load conversation dto after watermark");
    assert_eq!(dto_wm.unread_count, 2);
    assert_eq!(dto_wm.unread_attention_message_ids, vec![m_reply.to_string()]);
}

#[tokio::test]
async fn us4_note_to_self_lifecycle_and_fail_closed() {
    use private_talk_lib::commands::contacts::contact_block_core;
    use private_talk_lib::commands::conversations::{
        conversation_add_group_member_core, conversation_list_core,
        conversation_open_note_to_self_core, conversation_remove_group_member_core,
    };
    use private_talk_lib::commands::messages::{
        bookmark_list_core, bookmark_toggle_core, message_edit_core, message_pin_core,
        message_send_core, message_toggle_reaction_core, poll_create_core,
    };
    use private_talk_lib::supabase::SupabaseError;

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client);

    let (alice, bob) = {
        let mut store = state.supabase.local_store.lock().unwrap();
        let alice = create_test_user(&mut store, "alice", "Alice");
        let bob = create_test_user(&mut store, "bob", "Bob");
        (alice, bob)
    };
    install_unlocked_session(&state, &alice, HashMap::new());

    // 1. Idempotent creation without any contact request
    let first = conversation_open_note_to_self_core(&state)
        .await
        .expect("open note to self");
    let second = conversation_open_note_to_self_core(&state)
        .await
        .expect("open note to self idempotent");
    assert_eq!(first.id, second.id);
    assert!(first.is_self);
    assert!(!first.is_group);
    assert_eq!(first.name, None);
    assert_eq!(first.host_id, None);
    assert_eq!(first.members.len(), 1);
    assert_eq!(first.members[0].user_id, alice.id.to_string());
    assert_eq!(first.unread_count, 0);
    assert!(first.unread_attention_message_ids.is_empty());

    // 2. Full E2EE message, edit, reaction, pin, bookmark lifecycle
    let sent = message_send_core(
        &state,
        &first.id,
        Some("Private note".to_string()),
        None,
        None,
        None,
    )
    .await
    .expect("send note");
    let edited = message_edit_core(&state, &sent.id, "Edited note")
        .await
        .expect("edit note");
    assert_eq!(edited.text.as_deref(), Some("Edited note"));

    message_toggle_reaction_core(&state, &first.id, &sent.id, "👍")
        .await
        .expect("react");
    message_pin_core(&state, &first.id, &sent.id)
        .await
        .expect("pin");
    bookmark_toggle_core(&state, &first.id, &sent.id)
        .await
        .expect("bookmark");
    let bookmarks = bookmark_list_core(&state).await.expect("bookmarks");
    assert_eq!(bookmarks[0].conversation_title, "Note to Self");

    let convs = conversation_list_core(&state).await.expect("list convs");
    assert_eq!(convs.len(), 1);
    assert!(convs[0].is_self);
    assert_eq!(convs[0].unread_count, 0);

    // 3. Fail-closed rejections for multi-party actions on Note to Self
    assert!(
        conversation_add_group_member_core(&state, &first.id, &bob.id.to_string())
            .await
            .is_err()
    );
    assert!(
        conversation_remove_group_member_core(&state, &first.id, &alice.id.to_string())
            .await
            .is_err()
    );
    assert!(
        poll_create_core(
            &state,
            &first.id,
            "Q?",
            vec!["A".to_string(), "B".to_string()],
            false
        )
        .await
        .is_err()
    );
    assert!(
        contact_block_core(&state, &alice.id.to_string())
            .await
            .is_err()
    );

    // 4. Loopback RPC rejects 0-member non-group creation
    let bad_conv = ConversationRow {
        id: Uuid::new_v4(),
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
    };
    let err = state
        .supabase
        .create_conversation("tok", &bad_conv, &[], &[])
        .await
        .unwrap_err();
    assert!(matches!(err, SupabaseError::Conflict(_)));
}

#[tokio::test]
async fn us5_local_dpapi_nicknames_isolation_validation_and_zero_leakage() {
    use private_talk_lib::commands::auth::{
        auth_lock_session_core, auth_logout_core, auth_register_core, auth_unlock_session_core,
        RegisterArgs,
    };
    use private_talk_lib::commands::contacts::contact_nickname_set_core;
    use private_talk_lib::platform::dpapi::{
        load_contact_nicknames, save_contact_nicknames, DpapiProtectedNicknames,
    };

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let session_path = dir.path().join("profile-a").join("session.dpapi");
    let state = AppState::new_for_test(session_path.clone(), client.clone());

    let reg = auth_register_core(
        &state,
        RegisterArgs {
            username: "alice_nick".to_string(),
            display_name: "Alice".to_string(),
            password: "CorrectHorseBatteryStaple!9".to_string(),
        },
    )
    .await
    .expect("register alice");
    let alice_id = Uuid::parse_str(&reg.id).unwrap();
    let bob_id = Uuid::new_v4();

    // 1. Validation failures (self, >64 chars, control chars, invalid uuid)
    assert!(contact_nickname_set_core(&state, &alice_id.to_string(), Some("Me".into()))
        .await
        .is_err());
    assert!(contact_nickname_set_core(&state, "not-a-uuid", Some("X".into()))
        .await
        .is_err());
    assert!(
        contact_nickname_set_core(&state, &bob_id.to_string(), Some("a".repeat(65)))
            .await
            .is_err()
    );
    assert!(
        contact_nickname_set_core(&state, &bob_id.to_string(), Some("bad\nname".into()))
            .await
            .is_err()
    );

    // 2. Valid set + DPAPI file persistence + per-user/per-profile isolation
    let map = contact_nickname_set_core(&state, &bob_id.to_string(), Some("  Bob Ops  ".into()))
        .await
        .expect("set nickname");
    assert_eq!(map.get(&bob_id.to_string()).map(String::as_str), Some("Bob Ops"));

    let loaded = load_contact_nicknames(&session_path, alice_id).expect("load alice nicknames");
    assert_eq!(loaded.get(&bob_id).map(String::as_str), Some("Bob Ops"));

    // Different user on same profile sees empty
    let other_user = Uuid::new_v4();
    assert!(load_contact_nicknames(&session_path, other_user)
        .unwrap()
        .is_empty());

    // Different profile sees empty
    let other_profile_path = dir.path().join("profile-b").join("session.dpapi");
    assert!(load_contact_nicknames(&other_profile_path, alice_id)
        .unwrap()
        .is_empty());

    // 3. Lock clears in-memory nicknames and returns {} in SessionRestoreDto; unlock restores
    let locked_dto = auth_lock_session_core(&state).await.expect("lock");
    assert!(locked_dto.contact_nicknames.is_empty());
    assert!(state
        .session
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .contact_nicknames
        .is_empty());

    let unlocked_dto = auth_unlock_session_core(&state, "CorrectHorseBatteryStaple!9")
        .await
        .expect("unlock");
    assert_eq!(
        unlocked_dto.contact_nicknames.get(&bob_id.to_string()).map(String::as_str),
        Some("Bob Ops")
    );

    // 4. Logout preserves DPAPI nicknames file for future login
    auth_logout_core(&state).await.expect("logout");
    let persisted = load_contact_nicknames(&session_path, alice_id).expect("persisted");
    assert_eq!(persisted.get(&bob_id).map(String::as_str), Some("Bob Ops"));

    // 5. Tampered bytes or mismatched user_id fail closed
    let nick_path = session_path.with_file_name(format!("nicknames-{alice_id}.dpapi"));
    std::fs::write(&nick_path, b"tampered-dpapi-bytes").unwrap();
    assert!(load_contact_nicknames(&session_path, alice_id).is_err());

    let wrong_user_payload = DpapiProtectedNicknames {
        version: 1,
        user_id: other_user,
        nicknames: HashMap::from([(bob_id, "Leak".to_string())]),
    };
    save_contact_nicknames(&session_path, &wrong_user_payload).unwrap_or(());
    // Overwriting alice's file with wrong_user_payload must fail closed when loaded for alice_id
    let wrong_file = session_path.with_file_name(format!("nicknames-{other_user}.dpapi"));
    std::fs::copy(&wrong_file, &nick_path).unwrap();
    assert!(load_contact_nicknames(&session_path, alice_id).is_err());
}

#[tokio::test]
async fn us5_legacy_unlock_fallback_returns_restored_contact_nicknames() {
    use private_talk_lib::commands::auth::{
        auth_register_core, auth_unlock_session_core, RegisterArgs,
    };
    use private_talk_lib::commands::contacts::contact_nickname_set_core;

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new_local();
    let session_path = dir.path().join("legacy-profile").join("session.dpapi");
    let state = AppState::new_for_test(session_path, client);

    auth_register_core(
        &state,
        RegisterArgs {
            username: "legacy_alice".to_string(),
            display_name: "Alice".to_string(),
            password: "CorrectHorseBatteryStaple!9".to_string(),
        },
    )
    .await
    .expect("register");

    let bob_id = Uuid::new_v4();
    contact_nickname_set_core(&state, &bob_id.to_string(), Some("Bob Ops".to_string()))
        .await
        .expect("set nickname");

    {
        let mut guard = state.session.lock().unwrap();
        let sess = guard.as_mut().unwrap();
        sess.is_locked = true;
        sess.wrapped_priv_keys = None;
        sess.kdf_salt = None;
        sess.contact_nicknames.clear();
    }

    let unlocked = auth_unlock_session_core(&state, "CorrectHorseBatteryStaple!9")
        .await
        .expect("legacy unlock");
    assert_eq!(
        unlocked.contact_nicknames.get(&bob_id.to_string()).map(String::as_str),
        Some("Bob Ops")
    );
}
