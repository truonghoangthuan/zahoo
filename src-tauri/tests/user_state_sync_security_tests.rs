use std::collections::HashMap;

use chrono::{Duration, Utc};
use private_talk_lib::commands::contacts::contact_nickname_set_core;
use private_talk_lib::commands::dto::TimedMuteDto;
use private_talk_lib::commands::messages::bookmark_toggle_core;
use private_talk_lib::commands::preferences::{
    conversation_quick_emoji_set_core, preferences_update_extended_core, PreferencesUpdatePatch,
};
use private_talk_lib::commands::realtime::presence_set_status_with_expiry_core;
use private_talk_lib::commands::user_state_sync::{
    indefinite_dnd_until, sync_user_state_now,
};
use private_talk_lib::commands::AppState;
use private_talk_lib::crypto::aead::{encrypt_and_sign_message, EncryptedMessageEnvelope};
use private_talk_lib::crypto::keys::IdentityKeyPair;
use private_talk_lib::crypto::user_state::{
    encrypt_and_sign_user_state, LwwEntry, SyncedUserStateV1,
};
use private_talk_lib::platform::dpapi::{
    save_session_to_path, AvailabilityStatus, ConversationAlertMode, DpapiProtectedSession,
};
use private_talk_lib::supabase::realtime::build_postgres_changes_subscriptions;
use private_talk_lib::supabase::{
    ConversationMemberRow, ConversationRow, MessageRow, ProfileRow, SupabaseClient,
};
use tempfile::tempdir;
use uuid::Uuid;

fn make_profile(id: Uuid, username: &str, keys: &IdentityKeyPair) -> ProfileRow {
    let now = Utc::now();
    ProfileRow {
        id,
        username: username.to_string(),
        display_name: format!("{username} Display"),
        avatar_path: None,
        public_enc_key: keys.x25519_public.to_vec(),
        public_sign_key: keys.ed25519_public.to_vec(),
        share_last_active: true,
        last_active_at: Some(now),
        created_at: now,
        updated_at: now,
    }
}

fn make_session(
    user_id: Uuid,
    username: &str,
    keys: &IdentityKeyPair,
) -> DpapiProtectedSession {
    DpapiProtectedSession {
        user_id,
        username: username.to_string(),
        display_name: format!("{username} Display"),
        avatar_path: None,
        supabase_access_token: format!("local-access-{user_id}"),
        supabase_refresh_token: "local-refresh".to_string(),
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
    }
}

struct SyncTestFixture {
    _dir: tempfile::TempDir,
    user_id: Uuid,
    peer_id: Uuid,
    conv_id: Uuid,
    msg_id: Uuid,
    keys: IdentityKeyPair,
    supabase: SupabaseClient,
    device_a: AppState,
    device_b: AppState,
}

fn setup_two_device_fixture(secret_message_text: &str) -> SyncTestFixture {
    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();
    let user_id = Uuid::new_v4();
    let peer_id = Uuid::new_v4();
    let conv_id = Uuid::new_v4();
    let msg_id = Uuid::new_v4();
    let keys = IdentityKeyPair::generate();
    let peer_keys = IdentityKeyPair::generate();
    let epoch_key = [0x42u8; 32];
    let now = Utc::now();

    let encrypted_msg = encrypt_and_sign_message(
        conv_id,
        msg_id,
        1,
        &epoch_key,
        &keys.ed25519_private,
        &EncryptedMessageEnvelope {
            text: Some(secret_message_text.to_string()),
            attachment: None,
            reply_to_message_id: None,
            reply_quote_text: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            reply_to_expires_at: None,
            system_notice: None,
        },
    )
    .expect("encrypt message");

    {
        let mut store = supabase.local_store.lock().expect("store lock");
        store
            .profiles
            .insert(user_id, make_profile(user_id, "alice", &keys));
        store
            .profiles
            .insert(peer_id, make_profile(peer_id, "bob", &peer_keys));
        store.conversations.insert(
            conv_id,
            ConversationRow {
                id: conv_id,
                is_group: false,
                name: None,
                direct_pair_key: Some(if user_id < peer_id {
                    format!("{user_id}:{peer_id}")
                } else {
                    format!("{peer_id}:{user_id}")
                }),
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
                created_at: now,
                updated_at: now,
            },
        );
        store.members.push(ConversationMemberRow {
            conversation_id: conv_id,
            user_id,
            joined_at: now,
            added_by: user_id,
        });
        store.members.push(ConversationMemberRow {
            conversation_id: conv_id,
            user_id: peer_id,
            joined_at: now,
            added_by: user_id,
        });
        store.messages.push(MessageRow {
            id: msg_id,
            conversation_id: conv_id,
            sender_id: user_id,
            epoch: 1,
            nonce: Some(encrypted_msg.nonce.to_vec()),
            ciphertext: Some(encrypted_msg.ciphertext),
            signature: Some(encrypted_msg.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: now,
        });
    }

    let device_a = AppState::new_for_test(dir.path().join("dev_a").join("session.dpapi"), supabase.clone());
    let device_b = AppState::new_for_test(dir.path().join("dev_b").join("session.dpapi"), supabase.clone());

    let mut sess_a = make_session(user_id, "alice", &keys);
    sess_a
        .cached_epoch_keys
        .insert(format!("{conv_id}:1"), epoch_key);
    let mut sess_b = make_session(user_id, "alice", &keys);
    sess_b
        .cached_epoch_keys
        .insert(format!("{conv_id}:1"), epoch_key);

    save_session_to_path(&device_a.session_path, &sess_a).expect("save sess_a");
    save_session_to_path(&device_b.session_path, &sess_b).expect("save sess_b");

    *device_a.session.lock().expect("sess_a lock") = Some(sess_a);
    *device_b.session.lock().expect("sess_b lock") = Some(sess_b);

    SyncTestFixture {
        _dir: dir,
        user_id,
        peer_id,
        conv_id,
        msg_id,
        keys,
        supabase,
        device_a,
        device_b,
    }
}

#[tokio::test]
async fn cross_device_sync_transfers_all_state_without_server_plaintext() {
    let secret_preview = "TOP_SECRET_BOOKMARK_PREVIEW_9182";
    let secret_nickname = "SecretAliasForBob_7741";
    let fx = setup_two_device_fixture(secret_preview);

    // Device A mutates bookmark, nickname, archive, pin, manual-unread, and custom quick emoji.
    bookmark_toggle_core(
        &fx.device_a,
        &fx.conv_id.to_string(),
        &fx.msg_id.to_string(),
    )
    .await
    .expect("toggle bookmark");
    contact_nickname_set_core(
        &fx.device_a,
        &fx.peer_id.to_string(),
        Some(secret_nickname.to_string()),
    )
    .await
    .expect("set nickname");
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            archived_conversation_ids: Some(vec![fx.conv_id.to_string()]),
            pinned_conversation_ids: Some(vec![fx.conv_id.to_string()]),
            manually_unread_conversation_ids: Some(vec![fx.conv_id.to_string()]),
            ..Default::default()
        },
    )
    .await
    .expect("update organization prefs");
    conversation_quick_emoji_set_core(
        &fx.device_a,
        &fx.conv_id.to_string(),
        Some("🔥".to_string()),
    )
    .await
    .expect("set quick emoji");

    sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect("device A sync");

    // Verify stored ciphertext contains ZERO plaintext substrings.
    {
        let store = fx.supabase.local_store.lock().expect("store lock");
        let row = store
            .user_encrypted_states
            .get(&fx.user_id)
            .expect("encrypted row stored");
        assert!(row.version >= 1);
        let raw_ct = String::from_utf8_lossy(&row.ciphertext);
        assert!(!raw_ct.contains(secret_nickname));
        assert!(!raw_ct.contains(secret_preview));
        assert!(!raw_ct.contains("🔥"));
        assert!(!row
            .ciphertext
            .windows(secret_nickname.len())
            .any(|w| w == secret_nickname.as_bytes()));
        assert!(!row
            .ciphertext
            .windows(secret_preview.len())
            .any(|w| w == secret_preview.as_bytes()));
    }

    // Device B pulls and decrypts all mutations.
    sync_user_state_now(&fx.device_b, fx.user_id)
        .await
        .expect("device B sync");

    let sess_b = fx.device_b.active_session().expect("sess_b");
    assert_eq!(sess_b.saved_bookmarks.len(), 1);
    assert_eq!(sess_b.saved_bookmarks[0].message_id, fx.msg_id);
    assert_eq!(
        sess_b.saved_bookmarks[0].text_preview.as_deref(),
        Some(secret_preview)
    );
    assert_eq!(
        sess_b.contact_nicknames.get(&fx.peer_id).map(String::as_str),
        Some(secret_nickname)
    );
    assert!(sess_b.archived_conversation_ids.contains(&fx.conv_id));
    assert!(sess_b.pinned_conversation_ids.contains(&fx.conv_id));
    assert!(sess_b.manually_unread_conversation_ids.contains(&fx.conv_id));
    assert_eq!(
        sess_b.quick_send_emojis.get(&fx.conv_id).map(String::as_str),
        Some("🔥")
    );
}

#[tokio::test]
async fn cas_conflict_merges_concurrent_edits_without_data_loss() {
    let fx = setup_two_device_fixture("hello");

    // Seed version = 1 on both devices.
    let mut base = SyncedUserStateV1::default();
    base.contact_nicknames.insert(
        fx.peer_id,
        LwwEntry {
            value: Some("InitialName".to_string()),
            updated_at: Utc::now() - Duration::minutes(10),
        },
    );
    let env_v1 = encrypt_and_sign_user_state(fx.user_id, 1, &base, &fx.keys).expect("encrypt v1");
    let first = fx
        .supabase
        .upsert_user_encrypted_state("local-tok", fx.user_id, 0, &env_v1)
        .await
        .expect("insert v1");
    assert!(first.applied);
    assert_eq!(first.version, 1);

    // Absent-row guard with non-zero expected_version returns applied=false, version=0.
    let other_user = Uuid::new_v4();
    let other_res = fx
        .supabase
        .upsert_user_encrypted_state("local-tok", other_user, 1, &env_v1)
        .await
        .expect("stale absent upsert");
    assert!(!other_res.applied);
    assert_eq!(other_res.version, 0);
    assert!(other_res.row.is_none());

    sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect("A sync v1");
    sync_user_state_now(&fx.device_b, fx.user_id)
        .await
        .expect("B sync v1");

    // Device A sets a nickname and pushes version = 2.
    contact_nickname_set_core(
        &fx.device_a,
        &fx.peer_id.to_string(),
        Some("UpdatedOnA".to_string()),
    )
    .await
    .expect("A sets nickname");
    sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect("A pushes v2");

    // Direct stale CAS push at expected_version = 1 must conflict and return v2.
    let stale_env = encrypt_and_sign_user_state(fx.user_id, 2, &base, &fx.keys).expect("stale env");
    let conflict = fx
        .supabase
        .upsert_user_encrypted_state("local-tok", fx.user_id, 1, &stale_env)
        .await
        .expect("stale upsert returns conflict");
    assert!(!conflict.applied);
    assert_eq!(conflict.version, 2);
    assert!(conflict.row.is_some());

    // Device B (still at v1) archives a chat and syncs -> merges v2 + B's edit and pushes v3.
    preferences_update_extended_core(
        &fx.device_b,
        PreferencesUpdatePatch {
            archived_conversation_ids: Some(vec![fx.conv_id.to_string()]),
            ..Default::default()
        },
    )
    .await
    .expect("B archives");
    sync_user_state_now(&fx.device_b, fx.user_id)
        .await
        .expect("B merges and pushes v3");

    let remote_version = fx
        .supabase
        .local_store
        .lock()
        .expect("store lock")
        .user_encrypted_states
        .get(&fx.user_id)
        .expect("row exists")
        .version;
    assert_eq!(remote_version, 3);

    let sess_b = fx.device_b.active_session().expect("sess_b");
    assert_eq!(
        sess_b.contact_nicknames.get(&fx.peer_id).map(String::as_str),
        Some("UpdatedOnA")
    );
    assert!(sess_b.archived_conversation_ids.contains(&fx.conv_id));
}

#[tokio::test]
async fn tampered_ciphertext_and_version_rollback_fail_closed_preserving_local_state() {
    let fx = setup_two_device_fixture("safe message");

    // Establish local state and push version = 2.
    bookmark_toggle_core(
        &fx.device_a,
        &fx.conv_id.to_string(),
        &fx.msg_id.to_string(),
    )
    .await
    .expect("bookmark");
    contact_nickname_set_core(
        &fx.device_a,
        &fx.peer_id.to_string(),
        Some("KeepMeSafe".to_string()),
    )
    .await
    .expect("nickname");
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            muted_conversation_ids: Some(vec![fx.conv_id.to_string()]),
            ..Default::default()
        },
    )
    .await
    .expect("mute");
    sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect("initial push v1");

    // Bump to version = 2 so we can test rollback to version = 1.
    conversation_quick_emoji_set_core(
        &fx.device_a,
        &fx.conv_id.to_string(),
        Some("👍".to_string()),
    )
    .await
    .expect("emoji");
    sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect("push v2");

    let before_version = fx
        .device_a
        .active_session()
        .expect("sess_a")
        .synced_state_version;
    assert_eq!(before_version, 2);

    // 1. Flip 1 byte in remote ciphertext -> must fail closed and leave local state intact.
    {
        let mut store = fx.supabase.local_store.lock().expect("store lock");
        let row = store
            .user_encrypted_states
            .get_mut(&fx.user_id)
            .expect("row");
        row.ciphertext[0] ^= 0x01;
    }
    let err = sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect_err("tampered ciphertext must fail closed");
    assert_eq!(err.code, "VERIFICATION_FAILED");

    let after_tamper = fx.device_a.active_session().expect("sess_a");
    assert_eq!(after_tamper.synced_state_version, 2);
    assert_eq!(after_tamper.saved_bookmarks.len(), 1);
    assert_eq!(
        after_tamper
            .contact_nicknames
            .get(&fx.peer_id)
            .map(String::as_str),
        Some("KeepMeSafe")
    );
    assert!(after_tamper.muted_conversation_ids.contains(&fx.conv_id));

    // 2. Replace remote row with a legitimately signed older version (version = 1 < local 2).
    let rollback_state = SyncedUserStateV1::default();
    let rollback_env =
        encrypt_and_sign_user_state(fx.user_id, 1, &rollback_state, &fx.keys).expect("encrypt v1");
    {
        let mut store = fx.supabase.local_store.lock().expect("store lock");
        let row = store
            .user_encrypted_states
            .get_mut(&fx.user_id)
            .expect("row");
        row.version = 1;
        row.nonce = rollback_env.nonce.to_vec();
        row.ciphertext = rollback_env.ciphertext;
        row.signature = rollback_env.signature.to_vec();
    }
    let rollback_err = sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect_err("version rollback must fail closed");
    assert_eq!(rollback_err.code, "SYNC_VERSION_ROLLBACK");

    let after_rollback = fx.device_a.active_session().expect("sess_a");
    assert_eq!(after_rollback.synced_state_version, 2);
    assert_eq!(after_rollback.saved_bookmarks.len(), 1);
    assert_eq!(
        after_rollback
            .contact_nicknames
            .get(&fx.peer_id)
            .map(String::as_str),
        Some("KeepMeSafe")
    );
    assert!(after_rollback.muted_conversation_ids.contains(&fx.conv_id));

    // 3. Disappearing remote row when local version > 0 must also fail closed.
    {
        let mut store = fx.supabase.local_store.lock().expect("store lock");
        store.user_encrypted_states.remove(&fx.user_id);
    }
    let missing_err = sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect_err("deleted remote row rollback must fail closed");
    assert_eq!(missing_err.code, "SYNC_VERSION_ROLLBACK");
}

#[tokio::test]
async fn opaque_push_mute_and_dnd_projection_follow_review_focus_4() {
    let fx = setup_two_device_fixture("ping");

    // Muted -> muted_until = None
    let mut modes = HashMap::new();
    modes.insert(fx.conv_id.to_string(), ConversationAlertMode::Muted);
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            conversation_alert_modes: Some(modes),
            ..Default::default()
        },
    )
    .await
    .expect("set muted");
    {
        let store = fx.supabase.local_store.lock().expect("store lock");
        let row = store
            .push_muted_conversations
            .get(&(fx.user_id, fx.conv_id))
            .expect("muted row exists");
        assert_eq!(row.muted_until, None);
    }

    // MentionsOnly -> also suppressed in push_muted_conversations (muted_until = None)
    let mut modes = HashMap::new();
    modes.insert(fx.conv_id.to_string(), ConversationAlertMode::MentionsOnly);
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            conversation_alert_modes: Some(modes),
            ..Default::default()
        },
    )
    .await
    .expect("set mentions_only");
    {
        let store = fx.supabase.local_store.lock().expect("store lock");
        let row = store
            .push_muted_conversations
            .get(&(fx.user_id, fx.conv_id))
            .expect("mentions_only row exists");
        assert_eq!(row.muted_until, None);
    }

    // Timed mute -> muted_until = Some(t)
    let until = Utc::now() + Duration::hours(8);
    let mut timed = HashMap::new();
    timed.insert(
        fx.conv_id.to_string(),
        TimedMuteDto {
            muted_until: until,
            previous_mode: ConversationAlertMode::All,
        },
    );
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            timed_mutes: Some(timed),
            ..Default::default()
        },
    )
    .await
    .expect("set timed mute");
    {
        let store = fx.supabase.local_store.lock().expect("store lock");
        let row = store
            .push_muted_conversations
            .get(&(fx.user_id, fx.conv_id))
            .expect("timed mute row exists");
        assert_eq!(row.muted_until, Some(until));
    }

    // Switching back to All with no active timed mute deletes the row.
    let mut modes = HashMap::new();
    modes.insert(fx.conv_id.to_string(), ConversationAlertMode::All);
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            conversation_alert_modes: Some(modes),
            timed_mutes: Some(HashMap::new()),
            ..Default::default()
        },
    )
    .await
    .expect("restore All");
    {
        let store = fx.supabase.local_store.lock().expect("store lock");
        assert!(!store
            .push_muted_conversations
            .contains_key(&(fx.user_id, fx.conv_id)));
    }

    // DND with explicit expiry -> push_user_settings.dnd_until = Some(exp)
    let dnd_exp = Utc::now() + Duration::hours(2);
    presence_set_status_with_expiry_core(
        &fx.device_a,
        AvailabilityStatus::Dnd,
        None,
        Some(dnd_exp.to_rfc3339()),
    )
    .await
    .expect("set DND with expiry");
    {
        let store = fx.supabase.local_store.lock().expect("store lock");
        let settings = store
            .push_user_settings
            .get(&fx.user_id)
            .expect("dnd row");
        assert_eq!(
            settings.dnd_until.map(|t| t.timestamp()),
            Some(dnd_exp.timestamp())
        );
    }

    // DND without expiry -> indefinite sentinel
    presence_set_status_with_expiry_core(&fx.device_a, AvailabilityStatus::Dnd, None, None)
        .await
        .expect("set indefinite DND");
    {
        let store = fx.supabase.local_store.lock().expect("store lock");
        let settings = store
            .push_user_settings
            .get(&fx.user_id)
            .expect("indefinite dnd row");
        assert_eq!(settings.dnd_until, Some(indefinite_dnd_until()));
    }

    // Switching back to Available clears dnd_until.
    presence_set_status_with_expiry_core(
        &fx.device_a,
        AvailabilityStatus::Available,
        None,
        None,
    )
    .await
    .expect("clear DND");
    {
        let store = fx.supabase.local_store.lock().expect("store lock");
        let settings = store
            .push_user_settings
            .get(&fx.user_id)
            .expect("cleared dnd row");
        assert_eq!(settings.dnd_until, None);
    }
}

#[test]
fn realtime_subscriptions_include_user_encrypted_state_filtered_to_self() {
    let uid = Uuid::new_v4();
    let subs = build_postgres_changes_subscriptions(uid);
    let arr = subs.as_array().expect("subscriptions array");
    let expected_filter = format!("user_id=eq.{uid}");
    let found = arr.iter().any(|entry| {
        entry.get("table").and_then(|v| v.as_str()) == Some("user_encrypted_state")
            && entry.get("filter").and_then(|v| v.as_str()) == Some(expected_filter.as_str())
    });
    assert!(found, "missing filtered user_encrypted_state subscription");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn in_flight_local_mutation_is_preserved_across_sync_commit() {
    let fx = setup_two_device_fixture("hello");

    let mut initial = SyncedUserStateV1::default();
    initial.contact_nicknames.insert(
        fx.peer_id,
        LwwEntry {
            value: Some("RemoteInitial".to_string()),
            updated_at: Utc::now() - Duration::minutes(5),
        },
    );
    let env_v1 = encrypt_and_sign_user_state(fx.user_id, 1, &initial, &fx.keys).expect("encrypt v1");
    fx.supabase
        .upsert_user_encrypted_state("local-tok", fx.user_id, 0, &env_v1)
        .await
        .expect("seed v1");

    // Hold local_store lock so sync_user_state_now snapshots initial_snapshot before fetch completes.
    let store_guard = fx.supabase.local_store.lock().expect("lock store");
    let dev_a_sess_path = fx.device_a.session_path.clone();
    let dev_a_session_arc = std::sync::Arc::clone(&fx.device_a.session);
    let dev_a_file_lock = std::sync::Arc::clone(&fx.device_a.session_file_lock);
    let sync_state = AppState::new_for_test(dev_a_sess_path, fx.supabase.clone());
    *sync_state.session.lock().expect("sync sess") =
        dev_a_session_arc.lock().expect("dev_a sess").clone();
    let sync_task_state = std::sync::Arc::new(sync_state);
    let sync_task_state_ref = std::sync::Arc::clone(&sync_task_state);
    let uid = fx.user_id;
    let peer_id = fx.peer_id;
    let handle = tokio::spawn(async move {
        sync_user_state_now(&sync_task_state_ref, uid).await
    });

    // Wait until sync_user_state_now has captured initial_snapshot and blocked on local_store.
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    // Apply an in-flight local mutation on the same session state while network I/O is blocked.
    contact_nickname_set_core(
        &sync_task_state,
        &peer_id.to_string(),
        Some("InFlightLocalEdit".to_string()),
    )
    .await
    .expect("in-flight nickname edit");
    let _ = dev_a_file_lock;

    // Release the store lock so sync_user_state_now finishes and commits.
    drop(store_guard);
    let committed = handle
        .await
        .expect("join sync task")
        .expect("sync should succeed");

    assert_eq!(
        committed
            .contact_nicknames
            .get(&peer_id)
            .and_then(|e| e.value.as_deref()),
        Some("InFlightLocalEdit")
    );
    let sess_a = sync_task_state.active_session().expect("sess_a");
    assert_eq!(
        sess_a.contact_nicknames.get(&peer_id).map(String::as_str),
        Some("InFlightLocalEdit")
    );

    // In-flight local edit must already be pushed to remote (version 2) without a second sync call.
    let remote_version = fx
        .supabase
        .local_store
        .lock()
        .expect("store lock")
        .user_encrypted_states
        .get(&uid)
        .expect("remote row exists")
        .version;
    assert_eq!(remote_version, 2, "in-flight edit must be pushed immediately");
    sync_user_state_now(&fx.device_b, uid)
        .await
        .expect("device B pull");
    assert_eq!(
        fx.device_b
            .active_session()
            .expect("sess_b")
            .contact_nicknames
            .get(&peer_id)
            .map(String::as_str),
        Some("InFlightLocalEdit")
    );
}

#[tokio::test]
async fn unchanged_conversations_skip_redundant_push_mute_upserts() {
    let fx = setup_two_device_fixture("mute check");
    let conv_b = Uuid::new_v4();

    // Mute conv_a first.
    let mut modes = HashMap::new();
    modes.insert(fx.conv_id.to_string(), ConversationAlertMode::Muted);
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            conversation_alert_modes: Some(modes),
            ..Default::default()
        },
    )
    .await
    .expect("mute conv_a");

    let conv_a_ts_1 = fx
        .supabase
        .local_store
        .lock()
        .expect("store lock")
        .push_muted_conversations
        .get(&(fx.user_id, fx.conv_id))
        .expect("conv_a row")
        .updated_at;

    tokio::time::sleep(std::time::Duration::from_millis(20)).await;

    // Update modes keeping conv_a unchanged (Muted) while muting conv_b.
    let mut modes = HashMap::new();
    modes.insert(fx.conv_id.to_string(), ConversationAlertMode::Muted);
    modes.insert(conv_b.to_string(), ConversationAlertMode::Muted);
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            conversation_alert_modes: Some(modes),
            ..Default::default()
        },
    )
    .await
    .expect("mute conv_b alongside unchanged conv_a");

    {
        let store = fx.supabase.local_store.lock().expect("store lock");
        let conv_a_ts_2 = store
            .push_muted_conversations
            .get(&(fx.user_id, fx.conv_id))
            .expect("conv_a row")
            .updated_at;
        assert_eq!(conv_a_ts_2, conv_a_ts_1, "unchanged conv_a must not be rewritten");
        assert!(store
            .push_muted_conversations
            .contains_key(&(fx.user_id, conv_b)));
    }

    // Now test timed_mutes diff: set timed mute on conv_a, then add conv_b leaving conv_a identical.
    let until_a = Utc::now() + Duration::hours(1);
    let mut timed = HashMap::new();
    timed.insert(
        fx.conv_id.to_string(),
        TimedMuteDto {
            muted_until: until_a,
            previous_mode: ConversationAlertMode::All,
        },
    );
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            timed_mutes: Some(timed.clone()),
            ..Default::default()
        },
    )
    .await
    .expect("timed mute conv_a");

    let conv_a_timed_ts_1 = fx
        .supabase
        .local_store
        .lock()
        .expect("store lock")
        .push_muted_conversations
        .get(&(fx.user_id, fx.conv_id))
        .expect("conv_a timed row")
        .updated_at;

    tokio::time::sleep(std::time::Duration::from_millis(20)).await;

    let until_b = Utc::now() + Duration::hours(8);
    timed.insert(
        conv_b.to_string(),
        TimedMuteDto {
            muted_until: until_b,
            previous_mode: ConversationAlertMode::All,
        },
    );
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            timed_mutes: Some(timed),
            ..Default::default()
        },
    )
    .await
    .expect("timed mute conv_b alongside unchanged conv_a");

    let store = fx.supabase.local_store.lock().expect("store lock");
    let conv_a_timed_ts_2 = store
        .push_muted_conversations
        .get(&(fx.user_id, fx.conv_id))
        .expect("conv_a timed row")
        .updated_at;
    assert_eq!(
        conv_a_timed_ts_2, conv_a_timed_ts_1,
        "unchanged timed mute on conv_a must not be rewritten"
    );
    assert_eq!(
        store
            .push_muted_conversations
            .get(&(fx.user_id, conv_b))
            .expect("conv_b timed row")
            .muted_until,
        Some(until_b)
    );
}

#[tokio::test]
async fn first_sync_does_not_bleed_global_preferences_privacy_into_remote_state() {
    use private_talk_lib::crypto::user_state::SyncedPrivacyPrefs;

    let fx = setup_two_device_fixture("privacy");

    let remote_privacy = SyncedPrivacyPrefs {
        send_read_receipts: false,
        show_typing_indicators: false,
        generate_link_previews: true,
        share_last_active: false,
    };
    let mut remote = SyncedUserStateV1::default();
    remote.privacy_prefs = LwwEntry {
        value: Some(remote_privacy.clone()),
        updated_at: Utc::now() - Duration::minutes(10),
    };
    let env_v1 = encrypt_and_sign_user_state(fx.user_id, 1, &remote, &fx.keys).expect("encrypt v1");
    fx.supabase
        .upsert_user_encrypted_state("local-tok", fx.user_id, 0, &env_v1)
        .await
        .expect("seed v1");

    // Simulate leftover global preferences.json from another user on Device B.
    {
        let mut prefs = fx.device_b.preferences.lock().expect("prefs lock");
        prefs.send_read_receipts = true;
        prefs.show_typing_indicators = true;
        prefs.generate_link_previews = false;
        prefs.share_last_active = true;
    }

    sync_user_state_now(&fx.device_b, fx.user_id)
        .await
        .expect("Device B first sync");

    let remote_version = fx
        .supabase
        .local_store
        .lock()
        .expect("store lock")
        .user_encrypted_states
        .get(&fx.user_id)
        .expect("row")
        .version;
    assert_eq!(remote_version, 1, "first sync must not overwrite remote privacy_prefs");

    let prefs_after = fx.device_b.preferences.lock().expect("prefs lock");
    assert_eq!(prefs_after.send_read_receipts, remote_privacy.send_read_receipts);
    assert_eq!(
        prefs_after.show_typing_indicators,
        remote_privacy.show_typing_indicators
    );
    assert_eq!(
        prefs_after.generate_link_previews,
        remote_privacy.generate_link_previews
    );
    assert_eq!(prefs_after.share_last_active, remote_privacy.share_last_active);
}

#[tokio::test]
async fn rpc_applied_true_with_mismatched_version_fails_closed() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let dir = tempdir().expect("tempdir");
    let user_id = Uuid::new_v4();
    let peer_id = Uuid::new_v4();
    let keys = IdentityKeyPair::generate();

    let mut remote_state = SyncedUserStateV1::default();
    remote_state.contact_nicknames.insert(
        peer_id,
        LwwEntry {
            value: Some("KeepLocal".to_string()),
            updated_at: Utc::now() - Duration::minutes(5),
        },
    );
    let env_v2 =
        encrypt_and_sign_user_state(user_id, 2, &remote_state, &keys).expect("encrypt v2");
    let get_body = serde_json::json!([{
        "user_id": user_id,
        "version": 2,
        "nonce": format!("\\x{}", hex::encode(env_v2.nonce)),
        "ciphertext": format!("\\x{}", hex::encode(&env_v2.ciphertext)),
        "signature": format!("\\x{}", hex::encode(env_v2.signature)),
        "updated_at": Utc::now().to_rfc3339(),
    }])
    .to_string();
    // Faulty/malicious RPC claims applied=true with regressed version=1 instead of target=3.
    let rpc_body = serde_json::json!([{
        "applied": true,
        "version": 1,
        "nonce": format!("\\x{}", hex::encode(env_v2.nonce)),
        "ciphertext": format!("\\x{}", hex::encode(&env_v2.ciphertext)),
        "signature": format!("\\x{}", hex::encode(env_v2.signature)),
        "updated_at": Utc::now().to_rfc3339(),
    }])
    .to_string();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock server");
    let addr = listener.local_addr().expect("local addr");
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut buf = vec![0u8; 8192];
            let n = socket.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let body = if req.starts_with("GET /rest/v1/user_encrypted_state") {
                &get_body
            } else {
                &rpc_body
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = socket.write_all(resp.as_bytes()).await;
        }
    });

    let cfg = private_talk_lib::supabase::SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "test-anon-key".to_string(),
    };
    let state = AppState::new_for_test(
        dir.path().join("session.dpapi"),
        SupabaseClient::new(Some(cfg)),
    );
    let mut sess = make_session(user_id, "alice", &keys);
    sess.synced_state_version = 2;
    sess.contact_nicknames
        .insert(peer_id, "KeepLocal".to_string());
    // Set a newer local edit so sync attempts to push target_version = 3.
    let mut snap = remote_state.clone();
    snap.contact_nicknames.insert(
        peer_id,
        LwwEntry {
            value: Some("KeepLocal".to_string()),
            updated_at: Utc::now(),
        },
    );
    sess.synced_state_snapshot = Some(snap);
    // Use a far-future exp JWT so ensure_active_session does not attempt token refresh.
    let header_b64 = base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        r#"{"alg":"HS256","typ":"JWT"}"#,
    );
    let payload_b64 = base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        format!(r#"{{"exp":{}}}"#, Utc::now().timestamp() + 3600),
    );
    sess.supabase_access_token = format!("{header_b64}.{payload_b64}.sig");
    save_session_to_path(&state.session_path, &sess).expect("save session");
    *state.session.lock().expect("sess lock") = Some(sess);

    let err = sync_user_state_now(&state, user_id)
        .await
        .expect_err("mismatched applied version must fail closed");
    assert_eq!(err.code, "SYNC_VERSION_ROLLBACK");

    let after = state.active_session().expect("session intact");
    assert_eq!(after.synced_state_version, 2);
    assert_eq!(
        after.contact_nicknames.get(&peer_id).map(String::as_str),
        Some("KeepLocal")
    );

    let _ = server.await;
}

#[tokio::test]
async fn locked_session_zeroizes_synced_state_snapshot_and_restores_on_unlock() {
    use private_talk_lib::commands::auth::{
        auth_lock_session_core, auth_restore_session_state_core, auth_unlock_session_core,
        seal_session_keys_immediately,
    };
    use private_talk_lib::crypto::kdf::derive_key_wrapping_key;
    use private_talk_lib::crypto::keys::wrap_private_key_bundle;
    use private_talk_lib::platform::dpapi::load_session_from_path;

    let fx = setup_two_device_fixture("lock snapshot");
    let password = "CorrectHorseBatteryStaple!42";
    let salt = [0x19u8; 16];
    let wk = derive_key_wrapping_key(password, &salt).expect("derive wk");
    let wrapped = wrap_private_key_bundle(&fx.keys, &wk).expect("wrap keys");

    // Seed session with wrapped keys, synced_state_version = 3, and unsynced nickname/snapshot.
    {
        let mut guard = fx.device_a.session.lock().expect("sess lock");
        let cur = guard.as_mut().expect("active session");
        cur.wrapped_priv_keys = Some(wrapped);
        cur.kdf_salt = Some(salt.to_vec());
        cur.synced_state_version = 3;
        save_session_to_path(&fx.device_a.session_path, cur).expect("save seeded session");
    }
    contact_nickname_set_core(
        &fx.device_a,
        &fx.peer_id.to_string(),
        Some("UnsyncedSecretAlias".to_string()),
    )
    .await
    .expect("set unsynced nickname");

    // 1. Normal lock: disk keeps snapshot, RAM clears snapshot while preserving version.
    auth_lock_session_core(&fx.device_a)
        .await
        .expect("lock session");
    {
        let guard = fx.device_a.session.lock().expect("sess lock");
        let locked = guard.as_ref().expect("locked session");
        assert!(locked.is_locked);
        assert!(locked.synced_state_snapshot.is_none());
        assert_eq!(locked.synced_state_version, 3);
        assert!(locked.contact_nicknames.is_empty());
        assert!(locked.quick_send_emojis.is_empty());
        assert!(locked.quick_reaction_emojis.is_empty());
        assert!(locked.phone_drop_pairing.is_none());
    }
    let disk_after_lock = load_session_from_path(&fx.device_a.session_path)
        .expect("load disk")
        .expect("session on disk");
    assert!(disk_after_lock.synced_state_snapshot.is_some());

    // 2. Locked restore: RAM must keep synced_state_snapshot = None and version = 3.
    use private_talk_lib::commands::dto::SessionRestoreStatus;
    let restored_dto = auth_restore_session_state_core(&fx.device_a)
        .await
        .expect("restore locked session");
    assert_eq!(restored_dto.status, SessionRestoreStatus::Locked);
    {
        let guard = fx.device_a.session.lock().expect("sess lock");
        let locked = guard.as_ref().expect("locked session");
        assert!(locked.synced_state_snapshot.is_none());
        assert_eq!(locked.synced_state_version, 3);
    }

    // 3. Unlock rehydrates synced_state_snapshot (and unsynced offline edit) from DPAPI disk.
    let unlocked_dto = auth_unlock_session_core(&fx.device_a, password)
        .await
        .expect("unlock session");
    assert_eq!(unlocked_dto.status, SessionRestoreStatus::Unlocked);
    {
        let guard = fx.device_a.session.lock().expect("sess lock");
        let unlocked = guard.as_ref().expect("unlocked session");
        assert_eq!(unlocked.synced_state_version, 3);
        let snap = unlocked
            .synced_state_snapshot
            .as_ref()
            .expect("snapshot rehydrated on unlock");
        assert_eq!(
            snap.contact_nicknames
                .get(&fx.peer_id)
                .and_then(|e| e.value.as_deref()),
            Some("UnsyncedSecretAlias")
        );
    }

    // 4. Synchronous seal followed by auth_lock_session_core clears RAM without wiping disk snapshot.
    assert!(seal_session_keys_immediately(&fx.device_a));
    {
        let guard = fx.device_a.session.lock().expect("sess lock");
        let sealed = guard.as_ref().expect("sealed session");
        assert!(sealed.is_locked);
        assert!(sealed.synced_state_snapshot.is_none());
        assert_eq!(sealed.synced_state_version, 3);
    }
    auth_lock_session_core(&fx.device_a)
        .await
        .expect("persist after seal");
    let disk_after_seal_lock = load_session_from_path(&fx.device_a.session_path)
        .expect("load disk after seal lock")
        .expect("session on disk");
    assert_eq!(
        disk_after_seal_lock
            .synced_state_snapshot
            .as_ref()
            .and_then(|s| s.contact_nicknames.get(&fx.peer_id))
            .and_then(|e| e.value.as_deref()),
        Some("UnsyncedSecretAlias")
    );
}

#[tokio::test]
async fn local_read_watermarks_survive_sync_for_both_write_paths() {
    use private_talk_lib::commands::conversations::conversation_mark_all_read_core;
    use private_talk_lib::commands::messages::message_mark_seen_core;

    let fx = setup_two_device_fixture("watermark");
    fx.device_a
        .preferences
        .lock()
        .expect("prefs lock")
        .send_read_receipts = false;

    // Path 1: message_mark_seen_core (delivery.rs)
    message_mark_seen_core(&fx.device_a, &fx.conv_id.to_string(), &fx.msg_id.to_string())
        .await
        .expect("mark seen");
    sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect("sync after mark seen");
    assert_eq!(
        fx.device_a
            .active_session()
            .expect("sess_a")
            .local_read_watermarks
            .get(&fx.conv_id)
            .map(|w| w.message_id),
        Some(fx.msg_id)
    );

    // Add a newer message in the same conversation and mark all read (settings.rs).
    let msg_id_2 = Uuid::new_v4();
    let newer_ts = Utc::now() + Duration::seconds(10);
    {
        let mut store = fx.supabase.local_store.lock().expect("store lock");
        store.messages.push(MessageRow {
            id: msg_id_2,
            conversation_id: fx.conv_id,
            sender_id: fx.peer_id,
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
            created_at: newer_ts,
        });
    }
    conversation_mark_all_read_core(&fx.device_a)
        .await
        .expect("mark all read");
    sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect("sync after mark all read");

    assert_eq!(
        fx.device_a
            .active_session()
            .expect("sess_a")
            .local_read_watermarks
            .get(&fx.conv_id)
            .map(|w| w.message_id),
        Some(msg_id_2)
    );
    sync_user_state_now(&fx.device_b, fx.user_id)
        .await
        .expect("device B sync watermarks");
    assert_eq!(
        fx.device_b
            .active_session()
            .expect("sess_b")
            .local_read_watermarks
            .get(&fx.conv_id)
            .map(|w| w.message_id),
        Some(msg_id_2)
    );
}

#[tokio::test]
async fn offline_mute_unmute_and_dnd_project_on_reconnect_sync() {
    let fx = setup_two_device_fixture("offline mute");

    // 1. Offline mute: local state mutated, push_muted_conversations row missing.
    let mut modes = HashMap::new();
    modes.insert(fx.conv_id.to_string(), ConversationAlertMode::Muted);
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            conversation_alert_modes: Some(modes),
            ..Default::default()
        },
    )
    .await
    .expect("mute conv");
    fx.supabase
        .local_store
        .lock()
        .expect("store lock")
        .push_muted_conversations
        .clear();

    // Also simulate offline DND state whose push_user_settings write failed.
    {
        let mut guard = fx.device_a.session.lock().expect("sess lock");
        let cur = guard.as_mut().expect("active");
        cur.my_availability = AvailabilityStatus::Dnd;
        cur.my_status_expires_at = None;
    }

    sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect("reconnect sync pushes mute and dnd");
    {
        let store = fx.supabase.local_store.lock().expect("store lock");
        assert!(store
            .push_muted_conversations
            .contains_key(&(fx.user_id, fx.conv_id)));
        assert_eq!(
            store
                .push_user_settings
                .get(&fx.user_id)
                .and_then(|s| s.dnd_until),
            Some(indefinite_dnd_until())
        );
    }

    // 2. Offline unmute: local state switched back to All, stale remote row still present.
    let mut modes = HashMap::new();
    modes.insert(fx.conv_id.to_string(), ConversationAlertMode::All);
    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            conversation_alert_modes: Some(modes),
            ..Default::default()
        },
    )
    .await
    .expect("unmute conv");
    // Re-insert stale row simulating failed DELETE while offline.
    fx.supabase
        .sync_push_muted_conversation("local-tok", fx.user_id, fx.conv_id, None, true)
        .await
        .expect("reinsert stale mute row");

    // Simulate offline DND clear.
    {
        let mut guard = fx.device_a.session.lock().expect("sess lock");
        let cur = guard.as_mut().expect("active");
        cur.my_availability = AvailabilityStatus::Available;
        cur.my_status_expires_at = None;
    }

    sync_user_state_now(&fx.device_a, fx.user_id)
        .await
        .expect("reconnect sync deletes mute and clears dnd");
    {
        let store = fx.supabase.local_store.lock().expect("store lock");
        assert!(!store
            .push_muted_conversations
            .contains_key(&(fx.user_id, fx.conv_id)));
        assert_eq!(
            store
                .push_user_settings
                .get(&fx.user_id)
                .and_then(|s| s.dnd_until),
            None
        );
    }
}

#[tokio::test]
async fn legacy_muted_conversation_id_unmute_deletes_push_muted_row() {
    let fx = setup_two_device_fixture("legacy mute");

    // Legacy state: conversation present ONLY in muted_conversation_ids, absent from conversation_alert_modes.
    {
        let mut guard = fx.device_a.session.lock().expect("sess lock");
        let cur = guard.as_mut().expect("active");
        cur.muted_conversation_ids = vec![fx.conv_id];
        cur.conversation_alert_modes.clear();
    }
    fx.supabase
        .sync_push_muted_conversation("local-tok", fx.user_id, fx.conv_id, None, true)
        .await
        .expect("seed push mute row");

    preferences_update_extended_core(
        &fx.device_a,
        PreferencesUpdatePatch {
            conversation_alert_modes: Some(HashMap::new()),
            ..Default::default()
        },
    )
    .await
    .expect("unmute legacy conversation via alert modes");

    let store = fx.supabase.local_store.lock().expect("store lock");
    assert!(!store
        .push_muted_conversations
        .contains_key(&(fx.user_id, fx.conv_id)));
}
