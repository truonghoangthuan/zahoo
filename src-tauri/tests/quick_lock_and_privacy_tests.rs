use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::Utc;
use private_talk_lib::commands::auth::{
    auth_lock_session_core, auth_register_core, auth_restore_session_state_core,
    auth_unlock_session_core, RegisterArgs,
};
use private_talk_lib::commands::contacts::{
    contact_add_by_username_core, contact_respond_request_core,
};
use private_talk_lib::commands::conversations::conversation_start_direct_core;
use private_talk_lib::commands::messages::message_send_core;
use private_talk_lib::commands::{
    compute_total_unread, preferences_update_core, resolve_avatar_url,
    should_dispatch_locked_sealed_notification, AppState, SessionRestoreStatus,
};
use private_talk_lib::crypto::kdf::derive_key_wrapping_key;
use private_talk_lib::crypto::keys::{generate_kdf_salt, wrap_private_key_bundle, IdentityKeyPair};
use private_talk_lib::handle_media_protocol;
use private_talk_lib::platform::dpapi::{
    epoch_cache_key, load_session_from_path, save_session_to_path, DpapiProtectedSession,
};
use private_talk_lib::platform::notifications::format_notification_content;
use private_talk_lib::platform::preferences::NotificationPrivacyMode;
use private_talk_lib::supabase::{SupabaseClient, SupabaseConfig};
use std::collections::HashMap;
use std::sync::Arc;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;
use zeroize::Zeroizing;

#[tokio::test]
async fn quick_lock_zeroizes_keys_purges_caches_blocks_ipc_and_persists_across_restart() {
    let dir = tempdir().expect("tempdir");
    let session_path = dir.path().join("alice.dpapi");
    let supabase = SupabaseClient::new_local();
    let state = AppState::new_for_test(session_path.clone(), supabase.clone());

    let profile = auth_register_core(
        &state,
        RegisterArgs {
            username: "alice_lock".into(),
            password: "Password123!".into(),
            display_name: "Alice Lock".into(),
        },
    )
    .await
    .unwrap();
    let uid = Uuid::parse_str(&profile.id).unwrap();

    // Seed RAM caches + epoch key
    let cid = Uuid::new_v4();
    let mid = Uuid::new_v4();
    state.media_cache.insert(
        cid,
        mid,
        "image/png".into(),
        Zeroizing::new(vec![1, 2, 3, 4]),
    );
    state.avatar_cache.insert(
        format!("{uid}/avatar.png"),
        "image/png".into(),
        vec![0x89, b'P', b'N', b'G'],
    );
    state
        .mutate_session_for_user(uid, move |cur| {
            cur.cached_epoch_keys
                .insert(epoch_cache_key(cid, 1), [0xAB; 32]);
        })
        .await
        .unwrap();

    // Lock session
    let locked_dto = auth_lock_session_core(&state).await.unwrap();
    assert!(matches!(locked_dto.status, SessionRestoreStatus::Locked));
    assert_eq!(locked_dto.locked_username.as_deref(), Some("alice_lock"));

    // Verify RAM keys zeroized & caches purged
    let ram_sess = state.active_session().unwrap();
    assert!(ram_sess.is_locked);
    assert_eq!(ram_sess.x25519_private_key, [0u8; 32]);
    assert_eq!(ram_sess.ed25519_private_key, [0u8; 32]);
    assert!(ram_sess.cached_epoch_keys.is_empty());
    assert!(state.media_cache.get(cid, mid).is_none());
    assert!(state
        .avatar_cache
        .get(&format!("{uid}/avatar.png"))
        .is_none());

    // Verify disk session.dpapi has zeroized keys + is_locked = true
    let disk_sess = load_session_from_path(&session_path).unwrap().unwrap();
    assert!(disk_sess.is_locked);
    assert_eq!(disk_sess.x25519_private_key, [0u8; 32]);
    assert_eq!(disk_sess.ed25519_private_key, [0u8; 32]);
    assert!(disk_sess.cached_epoch_keys.is_empty());

    // Verify ensure_active_session fails with SESSION_LOCKED
    let Err(err) = state.ensure_active_session().await else {
        panic!("expected SESSION_LOCKED");
    };
    assert_eq!(err.code, "SESSION_LOCKED");

    // Verify privatetalk-media:// returns 403 FORBIDDEN while locked
    assert_eq!(
        handle_media_protocol(&state, &format!("/avatar/{uid}/avatar.png"))
            .status()
            .as_u16(),
        403
    );

    // Simulate app restart with fresh AppState pointing to same session.dpapi
    let restarted = AppState::new_for_test(session_path.clone(), supabase);
    let restore_dto = auth_restore_session_state_core(&restarted).await.unwrap();
    assert!(matches!(restore_dto.status, SessionRestoreStatus::Locked));
    assert!(restore_dto.profile.is_none());
    assert_eq!(restore_dto.locked_username.as_deref(), Some("alice_lock"));

    // Wrong password fails closed
    assert!(auth_unlock_session_core(&restarted, "WrongPass123!")
        .await
        .is_err());
    assert!(restarted.ensure_active_session().await.is_err());

    // Valid password unlocks and restores private keys
    let unlocked = auth_unlock_session_core(&restarted, "Password123!")
        .await
        .unwrap();
    assert!(matches!(unlocked.status, SessionRestoreStatus::Unlocked));
    assert_eq!(unlocked.profile.unwrap().username, "alice_lock");
    let active = restarted.ensure_active_session().await.unwrap();
    assert!(!active.is_locked);
    assert_ne!(active.x25519_private_key, [0u8; 32]);
    assert_ne!(active.ed25519_private_key, [0u8; 32]);
}

#[tokio::test]
async fn muted_unread_exclusion_and_locked_sealed_notification_override() {
    // Locked session forces Sealed regardless of FullPreview setting
    let (title, body) = format_notification_content(
        NotificationPrivacyMode::FullPreview,
        true,
        "Bob",
        "Top secret text",
    );
    assert_eq!(title, "Zahoo");
    assert_eq!(body, "New encrypted message");

    let (title_unlocked, body_unlocked) = format_notification_content(
        NotificationPrivacyMode::SenderOnly,
        false,
        "Bob",
        "Top secret text",
    );
    assert_eq!(title_unlocked, "Bob");
    assert_eq!(body_unlocked, "New encrypted message");

    // Muted conversation excluded from compute_total_unread
    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();
    let alice_state = AppState::new_for_test(dir.path().join("alice.dpapi"), supabase.clone());
    let bob_state = AppState::new_for_test(dir.path().join("bob.dpapi"), supabase);

    auth_register_core(
        &alice_state,
        RegisterArgs {
            username: "alice_m".into(),
            password: "Password123!".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .unwrap();
    let bob = auth_register_core(
        &bob_state,
        RegisterArgs {
            username: "bob_m".into(),
            password: "Password123!".into(),
            display_name: "Bob".into(),
        },
    )
    .await
    .unwrap();
    contact_add_by_username_core(&alice_state, "bob_m")
        .await
        .unwrap();
    let alice_m_id = alice_state.active_session().unwrap().user_id.to_string();
    contact_respond_request_core(&bob_state, &alice_m_id, true)
        .await
        .unwrap();
    let conv = conversation_start_direct_core(&alice_state, &bob.id)
        .await
        .unwrap();
    message_send_core(&bob_state, &conv.id, Some("Unread msg".into()), None, None, None)
        .await
        .unwrap();

    let sess_before = alice_state.ensure_active_session().await.unwrap();
    assert_eq!(compute_total_unread(&alice_state, &sess_before).await.unwrap(), 1);

    preferences_update_core(&alice_state, None, None, None, None, None, Some(vec![conv.id.clone()]), None)
        .await
        .unwrap();
    let sess_after = alice_state.ensure_active_session().await.unwrap();
    assert_eq!(compute_total_unread(&alice_state, &sess_after).await.unwrap(), 0);
}

#[test]
fn locked_session_notification_policy_respects_mute_focus_and_sender() {
    let me = Uuid::new_v4();
    let peer = Uuid::new_v4();

    assert!(should_dispatch_locked_sealed_notification(
        peer, me, false, false
    ));
    assert!(!should_dispatch_locked_sealed_notification(
        peer, me, false, true
    ));
    assert!(!should_dispatch_locked_sealed_notification(
        me, me, false, false
    ));
    assert!(!should_dispatch_locked_sealed_notification(
        peer, me, true, false
    ));
}

fn make_jwt(exp: i64) -> String {
    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(format!(r#"{{"sub":"test","exp":{exp}}}"#));
    format!("{header}.{payload}.sig")
}

async fn spawn_mock_http<F>(handler: F) -> String
where
    F: Fn(&str) -> (u16, String) + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local_addr");
    let handler = Arc::new(handler);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let handler = Arc::clone(&handler);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let (status, body) = handler(first_line);
                let status_text = match status {
                    200 => "200 OK",
                    401 => "401 Unauthorized",
                    _ => "500 Internal Server Error",
                };
                let resp = format!(
                    "HTTP/1.1 {status_text}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });
    format!("http://{addr}")
}

fn make_locked_session_with_avatar(
    uid: Uuid,
    password: &str,
    access_token: String,
    avatar_path: &str,
) -> DpapiProtectedSession {
    let keys = IdentityKeyPair::generate();
    let salt = generate_kdf_salt();
    let wrapping_key = derive_key_wrapping_key(password, &salt).unwrap();
    let wrapped = wrap_private_key_bundle(&keys, &wrapping_key).unwrap();
    DpapiProtectedSession {
        user_id: uid,
        username: "alice_u".into(),
        display_name: "Alice U".into(),
        avatar_path: Some(avatar_path.into()),
        supabase_access_token: access_token,
        supabase_refresh_token: "rt-1".into(),
        x25519_private_key: [0u8; 32],
        ed25519_private_key: [0u8; 32],
        cached_epoch_keys: HashMap::new(),
        is_locked: true,
        wrapped_priv_keys: Some(wrapped),
        kdf_salt: Some(salt.to_vec()),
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
    }
}

#[tokio::test]
async fn unlock_refreshes_expired_jwt_preserves_avatar_offline_and_clears_on_revoked_refresh() {
    let uid = Uuid::new_v4();
    let avatar_path = format!("{uid}/avatar.png");
    let expired_jwt = make_jwt(Utc::now().timestamp() - 3600);
    let fresh_jwt = make_jwt(Utc::now().timestamp() + 3600);
    let fresh_jwt_clone = fresh_jwt.clone();

    // 1. Expired JWT refreshes on unlock and returns resolved avatar_url
    let base_url = spawn_mock_http(move |line| {
        if line.contains("/auth/v1/token") {
            (
                200,
                serde_json::json!({
                    "access_token": fresh_jwt_clone,
                    "refresh_token": "rt-2",
                    "user": { "id": uid }
                })
                .to_string(),
            )
        } else if line.contains("/rest/v1/profiles") {
            (
                200,
                serde_json::json!([{
                    "id": uid,
                    "username": "alice_u",
                    "display_name": "Alice U",
                    "avatar_path": format!("{uid}/avatar.png"),
                    "public_enc_key": vec![1u8; 32],
                    "public_sign_key": vec![2u8; 32],
                    "created_at": Utc::now().to_rfc3339(),
                    "updated_at": Utc::now().to_rfc3339()
                }])
                .to_string(),
            )
        } else {
            (500, "{}".into())
        }
    })
    .await;

    let dir = tempdir().expect("tempdir");
    let path1 = dir.path().join("s1.dpapi");
    let sess1 = make_locked_session_with_avatar(uid, "Password123!", expired_jwt.clone(), &avatar_path);
    save_session_to_path(&path1, &sess1).unwrap();
    let state1 = AppState::new_for_test(
        path1.clone(),
        SupabaseClient::new(Some(SupabaseConfig {
            url: base_url,
            anon_key: "anon".into(),
        })),
    );
    let restore1 = auth_restore_session_state_core(&state1).await.unwrap();
    assert!(matches!(restore1.status, SessionRestoreStatus::Locked));

    let expected_avatar = resolve_avatar_url(&Some(avatar_path.clone()));
    let unlocked1 = auth_unlock_session_core(&state1, "Password123!").await.unwrap();
    assert_eq!(unlocked1.profile.unwrap().avatar_url, expected_avatar);
    let active1 = state1.ensure_active_session().await.unwrap();
    assert_eq!(active1.supabase_access_token, fresh_jwt);

    // 2. Offline unlock preserves avatar_url from cached_profile_dto
    let path2 = dir.path().join("s2.dpapi");
    let sess2 = make_locked_session_with_avatar(uid, "Password123!", expired_jwt.clone(), &avatar_path);
    save_session_to_path(&path2, &sess2).unwrap();
    let state2 = AppState::new_for_test(
        path2.clone(),
        SupabaseClient::new(Some(SupabaseConfig {
            url: "http://127.0.0.1:1".into(),
            anon_key: "anon".into(),
        })),
    );
    auth_restore_session_state_core(&state2).await.unwrap();
    let unlocked2 = auth_unlock_session_core(&state2, "Password123!").await.unwrap();
    assert_eq!(unlocked2.profile.unwrap().avatar_url, expected_avatar);

    // 3. Revoked refresh token fails closed and deletes session
    let revoke_url = spawn_mock_http(|_| (401, r#"{"error":"invalid_grant"}"#.into())).await;
    let path3 = dir.path().join("s3.dpapi");
    let sess3 = make_locked_session_with_avatar(uid, "Password123!", expired_jwt, &avatar_path);
    save_session_to_path(&path3, &sess3).unwrap();
    let state3 = AppState::new_for_test(
        path3.clone(),
        SupabaseClient::new(Some(SupabaseConfig {
            url: revoke_url,
            anon_key: "anon".into(),
        })),
    );
    auth_restore_session_state_core(&state3).await.unwrap();
    let unlocked3 = auth_unlock_session_core(&state3, "Password123!").await.unwrap();
    assert_eq!(unlocked3.status, SessionRestoreStatus::Unlocked);
    let err = state3
        .ensure_active_session()
        .await
        .err()
        .expect("revoked refresh must fail closed");
    assert_eq!(err.code, "AUTH_REJECTED");
    assert!(state3.active_session().is_err());
    assert!(load_session_from_path(&path3).unwrap().is_none());
}
