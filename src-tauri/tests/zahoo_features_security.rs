use std::collections::HashMap;

use chrono::{Duration, Utc};
use tempfile::tempdir;
use uuid::Uuid;

use private_talk_lib::commands::conversations::{
    conversation_create_group_with_identity_core, conversation_open_note_to_self_core,
    conversation_remove_group_member_core, conversation_rename_group_with_notice_core,
};
use private_talk_lib::commands::messages::{
    conversation_leaderboard_core, message_remove_core, message_send_core, poll_create_core,
};
use private_talk_lib::commands::AppState;
use private_talk_lib::crypto::aead::{encrypt_and_sign_message, EncryptedMessageEnvelope};
use private_talk_lib::crypto::keys::IdentityKeyPair;
use private_talk_lib::platform::dpapi::{epoch_cache_key, AvailabilityStatus, DpapiProtectedSession};
use private_talk_lib::supabase::{MessageRow, ProfileRow, SupabaseClient};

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
                    display_name: format!("{uname} Display"),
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
            display_name: format!("{uname} Display"),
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

#[tokio::test]
async fn leaderboard_fails_closed_for_non_members_removed_members_invalid_ids_and_locked_session() {
    let dir = tempdir().expect("tempdir");
    let (_, users) = setup_multi_user_env(&dir, &["alice", "bob", "outsider"]);
    let alice = &users[0];
    let bob = &users[1];
    let outsider = &users[2];

    let group = conversation_create_group_with_identity_core(
        &alice.state,
        "Core",
        vec![bob.id.to_string()],
        None,
        None,
    )
    .await
    .expect("create group");

    let bad_id_err = conversation_leaderboard_core(&alice.state, "not-a-uuid")
        .await
        .expect_err("invalid id must fail");
    assert_eq!(bad_id_err.code, "INVALID_ID");

    let outsider_err = conversation_leaderboard_core(&outsider.state, &group.id)
        .await
        .expect_err("outsider must fail closed");
    assert_eq!(outsider_err.code, "FORBIDDEN");

    conversation_remove_group_member_core(&alice.state, &group.id, &bob.id.to_string())
        .await
        .expect("remove bob");
    let removed_err = conversation_leaderboard_core(&bob.state, &group.id)
        .await
        .expect_err("removed member must fail closed");
    assert_eq!(removed_err.code, "FORBIDDEN");

    alice.state.session.lock().expect("sess").as_mut().unwrap().is_locked = true;
    let locked_err = conversation_leaderboard_core(&alice.state, &group.id)
        .await
        .expect_err("locked session must fail closed");
    assert_eq!(locked_err.code, "SESSION_LOCKED");
}

#[tokio::test]
async fn leaderboard_counts_full_history_excludes_notices_removed_expired_and_sorts_with_nicknames() {
    let dir = tempdir().expect("tempdir");
    let (client, users) = setup_multi_user_env(&dir, &["alice", "bob", "carol", "dave"]);
    let alice = &users[0];
    let bob = &users[1];
    let carol = &users[2];
    let dave = &users[3];

    let group = conversation_create_group_with_identity_core(
        &alice.state,
        "Lounge",
        vec![bob.id.to_string(), carol.id.to_string(), dave.id.to_string()],
        None,
        None,
    )
    .await
    .expect("create group");
    let cid = Uuid::parse_str(&group.id).expect("cid");

    // 1. Alice sends 105 messages (> 1 page of 100) + 1 poll = 106 counted messages,
    //    plus 1 system notice (group rename) which MUST be excluded.
    let epoch_key = {
        let sess = alice.state.session.lock().expect("sess");
        *sess
            .as_ref()
            .unwrap()
            .cached_epoch_keys
            .get(&epoch_cache_key(cid, 1))
            .expect("epoch 1 key")
    };
    {
        let mut store = client.local_store.lock().expect("store");
        let base = Utc::now() - Duration::minutes(200);
        for i in 0..105 {
            let mid = Uuid::new_v4();
            let env = EncryptedMessageEnvelope {
                text: Some(format!("msg-{i}")),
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
            let enc = encrypt_and_sign_message(cid, mid, 1, &epoch_key, &alice.keys.ed25519_private, &env)
                .expect("encrypt");
            store.messages.push(MessageRow {
                id: mid,
                conversation_id: cid,
                sender_id: alice.id,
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
                created_at: base + Duration::seconds(i as i64),
            });
        }
        // Add one already-expired message by Bob which MUST be excluded.
        let exp_mid = Uuid::new_v4();
        let exp_ts = Utc::now() - Duration::seconds(10);
        let exp_env = EncryptedMessageEnvelope {
            text: Some("expired".to_string()),
            attachment: None,
            reply_to_message_id: None,
            reply_quote_text: None,
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: Some(exp_ts),
            system_notice: None,
        };
        let enc_exp = encrypt_and_sign_message(cid, exp_mid, 1, &epoch_key, &bob.keys.ed25519_private, &exp_env)
            .expect("encrypt exp");
        store.messages.push(MessageRow {
            id: exp_mid,
            conversation_id: cid,
            sender_id: bob.id,
            epoch: 1,
            nonce: Some(enc_exp.nonce.to_vec()),
            ciphertext: Some(enc_exp.ciphertext),
            signature: Some(enc_exp.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: Some(exp_ts),
            created_at: Utc::now() - Duration::seconds(20),
        });
    }

    poll_create_core(
        &alice.state,
        &group.id,
        "Lunch?",
        vec!["Tacos".into(), "Pizza".into()],
        false,
    )
    .await
    .expect("poll");
    conversation_rename_group_with_notice_core(&alice.state, &group.id, "Lounge v2")
        .await
        .expect("rename");

    // 2. Bob sends 3 messages and removes 1 -> 2 remaining. Carol sends 2 messages -> tie with Bob!
    message_send_core(&bob.state, &group.id, Some("b1".into()), None, None, None)
        .await
        .expect("b1");
    message_send_core(&bob.state, &group.id, Some("b2".into()), None, None, None)
        .await
        .expect("b2");
    let b3 = message_send_core(&bob.state, &group.id, Some("b3".into()), None, None, None)
        .await
        .expect("b3");
    message_remove_core(&bob.state, &b3.id)
        .await
        .expect("remove b3");

    message_send_core(&carol.state, &group.id, Some("c1".into()), None, None, None)
        .await
        .expect("c1");
    message_send_core(&carol.state, &group.id, Some("c2".into()), None, None, None)
        .await
        .expect("c2");

    // Dave sends 0 messages.
    let lb = conversation_leaderboard_core(&alice.state, &group.id)
        .await
        .expect("leaderboard");
    assert_eq!(lb.total_messages, 110);
    assert_eq!(lb.entries.len(), 4);
    assert_eq!(
        lb.entries
            .iter()
            .map(|e| (e.rank, e.username.as_str(), e.message_count))
            .collect::<Vec<_>>(),
        vec![
            (1, "alice", 106),
            (2, "bob", 2),
            (3, "carol", 2),
            (4, "dave", 0),
        ]
    );

    // 3. Local nickname overrides tie-breaking order: Carol -> "Aaron" sorts ahead of Bob.
    alice
        .state
        .session
        .lock()
        .expect("sess")
        .as_mut()
        .unwrap()
        .contact_nicknames
        .insert(carol.id, "Aaron".to_string());
    let lb_nick = conversation_leaderboard_core(&alice.state, &group.id)
        .await
        .expect("leaderboard nick");
    assert_eq!(lb_nick.entries[1].username, "carol");
    assert_eq!(lb_nick.entries[2].username, "bob");

    // 4. Departed/removed members are excluded from leaderboard entries.
    conversation_remove_group_member_core(&alice.state, &group.id, &bob.id.to_string())
        .await
        .expect("remove bob");
    let lb_after_remove = conversation_leaderboard_core(&alice.state, &group.id)
        .await
        .expect("leaderboard after remove");
    assert_eq!(lb_after_remove.entries.len(), 3);
    assert!(!lb_after_remove.entries.iter().any(|e| e.user_id == bob.id.to_string()));
    assert_eq!(lb_after_remove.total_messages, 108);
}

#[tokio::test]
async fn leaderboard_saved_notes_returns_self_only_count() {
    let dir = tempdir().expect("tempdir");
    let (_, users) = setup_multi_user_env(&dir, &["alice"]);
    let alice = &users[0];

    let notes = conversation_open_note_to_self_core(&alice.state)
        .await
        .expect("open notes");
    let n1 = message_send_core(&alice.state, &notes.id, Some("note 1".into()), None, None, None)
        .await
        .expect("note 1");
    message_send_core(&alice.state, &notes.id, Some("note 2".into()), None, None, None)
        .await
        .expect("note 2");
    message_remove_core(&alice.state, &n1.id)
        .await
        .expect("remove note 1");

    let lb = conversation_leaderboard_core(&alice.state, &notes.id)
        .await
        .expect("notes leaderboard");
    assert_eq!(lb.entries.len(), 1);
    assert_eq!(lb.entries[0].user_id, alice.id.to_string());
    assert_eq!(lb.entries[0].message_count, 1);
    assert_eq!(lb.total_messages, 1);
}

#[tokio::test]
async fn taskbar_badge_style_defaults_persists_and_renders_dot_vs_count_distinctly() {
    use private_talk_lib::commands::{
        preferences_get_core, preferences_update_extended_core, PreferencesUpdatePatch,
    };
    use private_talk_lib::platform::preferences::{
        load_preferences_from_path, TaskbarBadgeStyle,
    };
    use private_talk_lib::platform::taskbar::{
        format_badge_accessibility_description, render_unread_badge_bgra_with_style,
    };

    // 1. Missing field in legacy preferences.json defaults cleanly to Count.
    let dir = tempdir().expect("tempdir");
    let prefs_path = dir.path().join("preferences.json");
    std::fs::write(
        &prefs_path,
        r#"{"notification_privacy":"sealed","close_to_tray":true}"#,
    )
    .expect("write legacy prefs");
    let loaded = load_preferences_from_path(&prefs_path);
    assert_eq!(loaded.taskbar_badge_style, TaskbarBadgeStyle::Count);

    // 2. Roundtrip persistence via preferences_update_extended_core -> preferences_get_core + disk reload.
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    assert_eq!(
        preferences_get_core(&state).taskbar_badge_style,
        TaskbarBadgeStyle::Count
    );
    let updated = preferences_update_extended_core(
        &state,
        PreferencesUpdatePatch {
            taskbar_badge_style: Some(TaskbarBadgeStyle::Dot),
            ..Default::default()
        },
    )
    .await
    .expect("update badge style");
    assert_eq!(updated.taskbar_badge_style, TaskbarBadgeStyle::Dot);
    assert_eq!(
        preferences_get_core(&state).taskbar_badge_style,
        TaskbarBadgeStyle::Dot
    );
    let reloaded = load_preferences_from_path(&dir.path().join("preferences.json"));
    assert_eq!(reloaded.taskbar_badge_style, TaskbarBadgeStyle::Dot);

    // 3. Bitmap rendering: 0 unread returns None in both modes; Dot renders solid #EF4444 center with no white digit pixels.
    assert!(render_unread_badge_bgra_with_style(0, TaskbarBadgeStyle::Count).is_none());
    assert!(render_unread_badge_bgra_with_style(0, TaskbarBadgeStyle::Dot).is_none());

    let dot_bgra = render_unread_badge_bgra_with_style(5, TaskbarBadgeStyle::Dot)
        .expect("dot bitmap");
    let count_bgra = render_unread_badge_bgra_with_style(5, TaskbarBadgeStyle::Count)
        .expect("count bitmap");
    assert_ne!(dot_bgra, count_bgra);

    // Center 8x8 area (x/y in 12..20) in Dot mode must be pure red #EF4444 (BGRA = [68, 68, 239, 255]), no white digit pixels.
    for y in 12..20 {
        for x in 12..20 {
            let idx = (y * 32 + x) * 4;
            assert_eq!(
                &dot_bgra[idx..idx + 4],
                &[68, 68, 239, 255],
                "dot center pixel ({x},{y}) must be solid #EF4444 without digits"
            );
        }
    }
    // Count mode draws white digit pixels inside the center area.
    let has_white_digit_pixel = (10..22).any(|y| {
        (10..22).any(|x| {
            let idx = (y * 32 + x) * 4;
            count_bgra[idx..idx + 4] == [255, 255, 255, 255]
        })
    });
    assert!(has_white_digit_pixel, "count mode must draw white digit pixels");

    // 4. Accessibility description omits exact numeric count in Dot mode.
    assert_eq!(
        format_badge_accessibility_description(0, TaskbarBadgeStyle::Dot),
        None
    );
    assert_eq!(
        format_badge_accessibility_description(12, TaskbarBadgeStyle::Dot).as_deref(),
        Some("Unread messages")
    );
    assert_eq!(
        format_badge_accessibility_description(12, TaskbarBadgeStyle::Count).as_deref(),
        Some("12 unread messages")
    );
}
