use std::sync::{Arc, Mutex};

use chrono::{TimeZone, Utc};
use private_talk_lib::supabase::{ProfileKeyBackupRow, SupabaseClient, SupabaseConfig};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

async fn spawn_recording_http<F>(handler: F) -> (String, Arc<Mutex<Vec<(String, String)>>>)
where
    F: Fn(&str, &str) -> (u16, String) + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let recorded_srv = Arc::clone(&recorded);
    let handler = Arc::new(handler);

    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let recorded_req = Arc::clone(&recorded_srv);
            let handler = Arc::clone(&handler);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end = None;
                let mut content_len = 0usize;
                loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let end = pos + 4;
                            header_end = Some(end);
                            let headers_str = String::from_utf8_lossy(&buf[..end]);
                            for line in headers_str.lines() {
                                if let Some(val) = line
                                    .to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                {
                                    content_len = val.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                    if let Some(end) = header_end {
                        if buf.len() >= end + content_len {
                            break;
                        }
                    }
                }
                let raw = String::from_utf8_lossy(&buf).to_string();
                let first_line = raw.lines().next().unwrap_or("").to_string();
                let body = header_end
                    .map(|end| String::from_utf8_lossy(&buf[end..]).to_string())
                    .unwrap_or_default();
                recorded_req.lock().unwrap().push((first_line.clone(), body.clone()));
                let (status, resp_body) = handler(&first_line, &body);
                let status_line = if status == 200 { "200 OK" } else { "400 Bad Request" };
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    (format!("http://{addr}"), recorded)
}

#[tokio::test]
async fn postgrest_pagination_scoped_reads_and_rpc_requests_match_contract() {
    let cid = Uuid::new_v4();
    let uid = Uuid::new_v4();
    let mid1 = Uuid::new_v4();
    let mid2 = Uuid::new_v4();

    let (url, recorded) = spawn_recording_http(move |line, _| {
        if line.starts_with("GET /rest/v1/messages") {
            return (200, "[]".to_string());
        }
        if line.starts_with("GET /rest/v1/message_reads") {
            return (200, "[]".to_string());
        }
        if line.starts_with("POST /rest/v1/rpc/get_unread_counts") {
            return (
                200,
                serde_json::json!([{ "conversation_id": cid, "unread_count": 7 }]).to_string(),
            );
        }
        if line.starts_with("POST /rest/v1/rpc/rename_group_conversation") {
            return (
                200,
                serde_json::json!({
                    "id": cid,
                    "is_group": true,
                    "name": "Renamed",
                    "direct_pair_key": null,
                    "host_id": uid,
                    "current_epoch": 1,
                    "needs_rekey": false,
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-01T00:00:00Z"
                })
                .to_string(),
            );
        }
        if line.starts_with("POST /rest/v1/profile_key_backups") {
            return (200, "{}".to_string());
        }
        if line.starts_with("GET /rest/v1/profile_key_backups") {
            return (
                200,
                serde_json::json!([{
                    "id": uid,
                    "wrapped_priv_keys": "\\x0102",
                    "kdf_salt": "\\x0304",
                    "updated_at": "2026-01-01T00:00:00Z"
                }])
                .to_string(),
            );
        }
        if line.starts_with("GET /rest/v1/profiles") {
            return (200, "[]".to_string());
        }
        (404, "{}".to_string())
    })
    .await;

    let client = SupabaseClient::new(Some(SupabaseConfig {
        url,
        anon_key: "anon".to_string(),
    }));

    // 1. list_messages encodes `before` with UTC `Z` suffix and zero raw `+` chars.
    let cursor = Utc.with_ymd_and_hms(2026, 5, 10, 14, 30, 0).unwrap();
    client
        .list_messages("tok", cid, 50, Some(cursor), None)
        .await
        .expect("list_messages");

    // 2. list_message_reads_for_messages sends scoped `message_id=in.(...)`.
    client
        .list_message_reads_for_messages("tok", cid, &[mid1, mid2])
        .await
        .expect("scoped reads");

    // 3. get_unread_counts RPC.
    let counts = client.rpc_get_unread_counts("tok", uid).await.expect("unread");
    assert_eq!(counts.get(&cid), Some(&7));

    // 4. rename_group calls rename_group_conversation RPC.
    let renamed = client
        .rename_group("tok", uid, cid, "Renamed", None)
        .await
        .expect("rename");
    assert_eq!(renamed.name.as_deref(), Some("Renamed"));

    // 5. profile_key_backups POST & GET.
    client
        .insert_profile_key_backup(
            "tok",
            &ProfileKeyBackupRow {
                id: uid,
                wrapped_priv_keys: vec![1, 2],
                kdf_salt: vec![3, 4],
                updated_at: Utc::now(),
                recovery_wrapped_priv_keys: None,
                recovery_kdf_salt: None,
                recovery_auth_hash: None,
                recovery_updated_at: None,
                recovery_failed_attempts: 0,
                recovery_locked_until: None,
            },
        )
        .await
        .expect("insert backup");
    let backup = client
        .get_profile_key_backup("tok", uid)
        .await
        .expect("get backup");
    assert_eq!(backup.wrapped_priv_keys, vec![1, 2]);

    // 6. get_profiles_by_ids uses id=in.(...).
    client
        .get_profiles_by_ids("tok", &[uid])
        .await
        .expect("profiles batch");

    let reqs = recorded.lock().unwrap();
    let msg_line = &reqs[0].0;
    assert!(msg_line.contains("created_at=lt.2026-05-10T14%3A30%3A00Z") || msg_line.contains("created_at=lt.2026-05-10T14:30:00Z"));
    assert!(!msg_line.contains('+'), "cursor must never contain raw '+': {msg_line}");

    let reads_line = &reqs[1].0;
    assert!(reads_line.contains("message_id=in."), "missing scoped filter: {reads_line}");
    assert!(reads_line.contains(&mid1.to_string()));
    assert!(reads_line.contains(&mid2.to_string()));

    assert!(reqs[2].0.starts_with("POST /rest/v1/rpc/get_unread_counts"));
    assert!(reqs[3].0.starts_with("POST /rest/v1/rpc/rename_group_conversation"));
    assert!(reqs[4].0.starts_with("POST /rest/v1/profile_key_backups"));
    assert!(reqs[5].0.starts_with("GET /rest/v1/profile_key_backups"));
    assert!(reqs[6].0.contains("profiles?id=in."));
}

#[tokio::test]
async fn message_send_core_uses_lean_two_calls_and_skips_pin_read_queries() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use private_talk_lib::commands::messages::message_send_core;
    use private_talk_lib::commands::AppState;
    use private_talk_lib::crypto::aead::{encrypt_and_sign_message, EncryptedMessageEnvelope};
    use private_talk_lib::crypto::keys::{generate_epoch_key, IdentityKeyPair};
    use private_talk_lib::platform::dpapi::{epoch_cache_key, DpapiProtectedSession};
    use private_talk_lib::supabase::ProfileRow;
    use std::collections::HashMap;
    use tempfile::tempdir;

    let cid = Uuid::new_v4();
    let uid = Uuid::new_v4();
    let parent_id = Uuid::new_v4();
    let epoch_key = generate_epoch_key();
    let id_keys = IdentityKeyPair::generate();

    let parent_env = EncryptedMessageEnvelope {
        text: Some("Parent note".to_string()),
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
    let parent_enc = encrypt_and_sign_message(
        cid,
        parent_id,
        1,
        &epoch_key,
        &id_keys.ed25519_private,
        &parent_env,
    )
    .expect("encrypt parent");

    let parent_nonce_hex = format!("\\x{}", hex::encode(parent_enc.nonce));
    let parent_ct_hex = format!("\\x{}", hex::encode(&parent_enc.ciphertext));
    let parent_sig_hex = format!("\\x{}", hex::encode(parent_enc.signature));

    let (url, recorded) = spawn_recording_http(move |line, body| {
        if line.starts_with(&format!("GET /rest/v1/conversations?id=eq.{cid}")) {
            return (
                200,
                serde_json::json!([{
                    "id": cid,
                    "is_group": false,
                    "name": null,
                    "direct_pair_key": "a:b",
                    "host_id": null,
                    "current_epoch": 1,
                    "needs_rekey": false,
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-01T00:00:00Z"
                }])
                .to_string(),
            );
        }
        if line.starts_with("POST /rest/v1/messages") {
            let v: serde_json::Value = serde_json::from_str(body).expect("post body");
            return (
                200,
                serde_json::json!([{
                    "id": v["id"],
                    "conversation_id": v["conversation_id"],
                    "sender_id": v["sender_id"],
                    "epoch": v["epoch"],
                    "nonce": v["nonce"],
                    "ciphertext": v["ciphertext"],
                    "signature": v["signature"],
                    "media_object_path": v["media_object_path"],
                    "is_edited": false,
                    "edited_at": null,
                    "is_removed": false,
                    "removed_at": null,
                    "created_at": "2026-01-01T00:00:01Z"
                }])
                .to_string(),
            );
        }
        if line.starts_with(&format!("GET /rest/v1/messages?id=eq.{parent_id}")) {
            return (
                200,
                serde_json::json!([{
                    "id": parent_id,
                    "conversation_id": cid,
                    "sender_id": uid,
                    "epoch": 1,
                    "nonce": parent_nonce_hex,
                    "ciphertext": parent_ct_hex,
                    "signature": parent_sig_hex,
                    "media_object_path": null,
                    "is_edited": false,
                    "edited_at": null,
                    "is_removed": false,
                    "removed_at": null,
                    "created_at": "2026-01-01T00:00:00Z"
                }])
                .to_string(),
            );
        }
        (404, "[]".to_string())
    })
    .await;

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new(Some(SupabaseConfig {
        url,
        anon_key: "anon".to_string(),
    }));
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client);

    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(format!(
        r#"{{"sub":"{uid}","exp":{}}}"#,
        Utc::now().timestamp() + 3600
    ));
    let jwt = format!("{header}.{payload}.sig");

    let mut cached_epoch_keys = HashMap::new();
    cached_epoch_keys.insert(epoch_cache_key(cid, 1), *epoch_key);

    *state.session.lock().unwrap() = Some(DpapiProtectedSession {
        user_id: uid,
        username: "alice".to_string(),
        display_name: "Alice".to_string(),
        avatar_path: None,
        supabase_access_token: jwt,
        supabase_refresh_token: "ref".to_string(),
        x25519_private_key: id_keys.x25519_private,
        ed25519_private_key: id_keys.ed25519_private,
        cached_epoch_keys,
        is_locked: false,
        wrapped_priv_keys: None,
        kdf_salt: None,
        muted_conversation_ids: Vec::new(),
        conversation_alert_modes: std::collections::HashMap::new(),
        outbox: Vec::new(),
        my_availability: Default::default(),
        my_status_note: None,
        my_status_expires_at: None,
        saved_bookmarks: Vec::new(),
        archived_conversation_ids: Vec::new(),
        timed_mutes: Default::default(),
        local_read_watermarks: Default::default(),
        contact_nicknames: Default::default(),
        quick_send_emojis: Default::default(),
        quick_reaction_emojis: Default::default(),
        phone_drop_pairing: None,
        synced_state_version: 0,
        synced_state_snapshot: None,
        pinned_conversation_ids: Vec::new(),
        manually_unread_conversation_ids: Vec::new(),
    });
    state.profile_cache.insert(ProfileRow {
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
    });

    // 1. Plain text send: <= 2 HTTP calls (get_conversation_by_id + insert_message)
    let sent = message_send_core(&state, &cid.to_string(), Some("Hello lean".into()), None, None, None)
        .await
        .expect("lean text send");
    assert_eq!(sent.text.as_deref(), Some("Hello lean"));
    {
        let reqs = recorded.lock().unwrap();
        assert!(
            reqs.len() <= 2,
            "expected <= 2 HTTP calls for text send, got {}: {:?}",
            reqs.len(),
            reqs.iter().map(|r| &r.0).collect::<Vec<_>>()
        );
        assert!(!reqs.iter().any(|r| r.0.contains("/rest/v1/conversations?order=")));
        assert!(!reqs.iter().any(|r| r.0.contains("pinned_messages")));
        assert!(!reqs.iter().any(|r| r.0.contains("message_reads")));
    }

    recorded.lock().unwrap().clear();

    // 2. Reply send: validates reply parent in memory with zero pin/read queries
    let reply = message_send_core(
        &state,
        &cid.to_string(),
        Some("Reply lean".into()),
        None,
        Some(parent_id.to_string()),
        None,
    )
    .await
    .expect("lean reply send");
    assert_eq!(reply.reply_to.as_ref().and_then(|r| r.text.as_deref()), Some("Parent note"));
    {
        let reqs = recorded.lock().unwrap();
        assert!(
            reqs.len() <= 3,
            "expected <= 3 HTTP calls for reply send, got {}: {:?}",
            reqs.len(),
            reqs.iter().map(|r| &r.0).collect::<Vec<_>>()
        );
        assert!(!reqs.iter().any(|r| r.0.contains("pinned_messages")));
        assert!(!reqs.iter().any(|r| r.0.contains("message_reads")));
    }
}

#[tokio::test]
async fn mark_seen_uses_ignore_duplicates_and_skips_already_read() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use private_talk_lib::commands::messages::message_mark_seen_core;
    use private_talk_lib::commands::AppState;
    use private_talk_lib::platform::dpapi::DpapiProtectedSession;
    use std::collections::HashMap;
    use tempfile::tempdir;

    let cid = Uuid::new_v4();
    let uid = Uuid::new_v4();
    let peer_id = Uuid::new_v4();
    let m1 = Uuid::new_v4();
    let m2 = Uuid::new_v4();

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let recorded_raw = Arc::new(Mutex::new(Vec::<String>::new()));
    let recorded_srv = Arc::clone(&recorded_raw);
    let already_read_m2 = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let already_read_srv = Arc::clone(&already_read_m2);

    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let recorded_req = Arc::clone(&recorded_srv);
            let read_flag = Arc::clone(&already_read_srv);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end = None;
                let mut content_len = 0usize;
                loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let end = pos + 4;
                            header_end = Some(end);
                            let headers_str = String::from_utf8_lossy(&buf[..end]);
                            for line in headers_str.lines() {
                                if let Some(val) = line
                                    .to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                {
                                    content_len = val.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                    if let Some(end) = header_end {
                        if buf.len() >= end + content_len {
                            break;
                        }
                    }
                }
                let raw = String::from_utf8_lossy(&buf).to_string();
                let first_line = raw.lines().next().unwrap_or("").to_string();
                recorded_req.lock().unwrap().push(raw);

                let resp_body = if first_line.starts_with("POST /rest/v1/rpc/mark_conversation_read_up_to") {
                    if read_flag.load(std::sync::atomic::Ordering::SeqCst) {
                        "0".to_string()
                    } else {
                        "1".to_string()
                    }
                } else {
                    "[]".to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".to_string(),
    }));
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client);

    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(format!(
        r#"{{"sub":"{uid}","exp":{}}}"#,
        Utc::now().timestamp() + 3600
    ));
    *state.session.lock().unwrap() = Some(DpapiProtectedSession {
        user_id: uid,
        username: "alice".to_string(),
        display_name: "Alice".to_string(),
        avatar_path: None,
        supabase_access_token: format!("{header}.{payload}.sig"),
        supabase_refresh_token: "ref".to_string(),
        x25519_private_key: [1u8; 32],
        ed25519_private_key: [2u8; 32],
        cached_epoch_keys: HashMap::new(),
        is_locked: false,
        wrapped_priv_keys: None,
        kdf_salt: None,
        muted_conversation_ids: Vec::new(),
        conversation_alert_modes: std::collections::HashMap::new(),
        outbox: Vec::new(),
        my_availability: Default::default(),
        my_status_note: None,
        my_status_expires_at: None,
        saved_bookmarks: Vec::new(),
        archived_conversation_ids: Vec::new(),
        timed_mutes: Default::default(),
        local_read_watermarks: Default::default(),
        contact_nicknames: Default::default(),
        quick_send_emojis: Default::default(),
        quick_reaction_emojis: Default::default(),
        phone_drop_pairing: None,
        synced_state_version: 0,
        synced_state_snapshot: None,
        pinned_conversation_ids: Vec::new(),
        manually_unread_conversation_ids: Vec::new(),
    });

    // Pass 1: RPC returns 1 -> returns Ok(true) with 0 message downloads
    let inserted = message_mark_seen_core(&state, &cid.to_string(), &m2.to_string())
        .await
        .expect("mark seen first pass");
    assert!(inserted, "expected Ok(true) when new read was inserted");
    {
        let reqs = recorded_raw.lock().unwrap();
        assert_eq!(reqs.len(), 1);
        assert!(reqs[0].starts_with("POST /rest/v1/rpc/mark_conversation_read_up_to"));
        assert!(reqs[0].contains(&cid.to_string()));
        assert!(reqs[0].contains(&m2.to_string()));
    }

    // Pass 2: RPC returns 0 -> returns Ok(false)
    recorded_raw.lock().unwrap().clear();
    already_read_m2.store(true, std::sync::atomic::Ordering::SeqCst);
    let inserted_again = message_mark_seen_core(&state, &cid.to_string(), &m2.to_string())
        .await
        .expect("mark seen second pass");
    assert!(!inserted_again, "expected Ok(false) when zero new reads exist");
    {
        let reqs = recorded_raw.lock().unwrap();
        assert_eq!(reqs.len(), 1);
    }
}

#[tokio::test]
async fn conversation_list_core_batches_members_profiles_and_keys() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use private_talk_lib::commands::conversations::conversation_list_core;
    use private_talk_lib::commands::AppState;
    use private_talk_lib::crypto::keys::{generate_epoch_key, wrap_epoch_key_for_recipient, IdentityKeyPair};
    use private_talk_lib::platform::dpapi::DpapiProtectedSession;
    use tempfile::tempdir;

    let uid = Uuid::new_v4();
    let peer_id = Uuid::new_v4();
    let c1 = Uuid::new_v4();
    let c2 = Uuid::new_v4();
    let me_keys = IdentityKeyPair::generate();
    let peer_keys = IdentityKeyPair::generate();
    let ek1 = generate_epoch_key();
    let ek2 = generate_epoch_key();
    let wrap1 = wrap_epoch_key_for_recipient(
        c1,
        1,
        &ek1,
        uid,
        &me_keys.x25519_public,
        uid,
        &me_keys.ed25519_private,
    )
    .unwrap();
    let wrap2 = wrap_epoch_key_for_recipient(
        c2,
        1,
        &ek2,
        uid,
        &me_keys.x25519_public,
        uid,
        &me_keys.ed25519_private,
    )
    .unwrap();

    let me_enc_hex = format!("\\x{}", hex::encode(me_keys.x25519_public));
    let me_sign_hex = format!("\\x{}", hex::encode(me_keys.ed25519_public));
    let peer_enc_hex = format!("\\x{}", hex::encode(peer_keys.x25519_public));
    let peer_sign_hex = format!("\\x{}", hex::encode(peer_keys.ed25519_public));

    let (url, recorded) = spawn_recording_http(move |line, _| {
        if line.starts_with("POST /rest/v1/rpc/list_conversations_for_user")
            || line.starts_with("GET /rest/v1/conversations?")
        {
            return (
                200,
                serde_json::json!([
                    {
                        "id": c1, "is_group": false, "name": null, "direct_pair_key": "a:b",
                        "host_id": null, "current_epoch": 1, "needs_rekey": false,
                        "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:02Z"
                    },
                    {
                        "id": c2, "is_group": true, "name": "G2", "direct_pair_key": null,
                        "host_id": uid, "current_epoch": 1, "needs_rekey": false,
                        "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:01Z"
                    }
                ])
                .to_string(),
            );
        }
        if line.starts_with("POST /rest/v1/rpc/get_unread_counts") {
            return (
                200,
                serde_json::json!([
                    { "conversation_id": c1, "unread_count": 2 },
                    { "conversation_id": c2, "unread_count": 0 }
                ])
                .to_string(),
            );
        }
        if line.starts_with("GET /rest/v1/conversation_members?") {
            return (
                200,
                serde_json::json!([
                    { "conversation_id": c1, "user_id": uid, "joined_at": "2026-01-01T00:00:00Z", "added_by": uid },
                    { "conversation_id": c1, "user_id": peer_id, "joined_at": "2026-01-01T00:00:00Z", "added_by": uid },
                    { "conversation_id": c2, "user_id": uid, "joined_at": "2026-01-01T00:00:00Z", "added_by": uid }
                ])
                .to_string(),
            );
        }
        if line.starts_with("GET /rest/v1/profiles?") {
            return (
                200,
                serde_json::json!([
                    {
                        "id": uid, "username": "alice", "display_name": "Alice", "avatar_path": null,
                        "public_enc_key": me_enc_hex, "public_sign_key": me_sign_hex,
                        "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"
                    },
                    {
                        "id": peer_id, "username": "bob", "display_name": "Bob", "avatar_path": null,
                        "public_enc_key": peer_enc_hex, "public_sign_key": peer_sign_hex,
                        "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"
                    }
                ])
                .to_string(),
            );
        }
        if line.starts_with("GET /rest/v1/conversation_member_keys?") {
            return (
                200,
                serde_json::json!([
                    {
                        "conversation_id": c1, "epoch": 1, "recipient_id": uid, "distributor_id": uid,
                        "ephemeral_pub_key": format!("\\x{}", hex::encode(wrap1.ephemeral_pub_key)),
                        "nonce": format!("\\x{}", hex::encode(wrap1.nonce)),
                        "wrapped_key": format!("\\x{}", hex::encode(wrap1.wrapped_key)),
                        "signature": format!("\\x{}", hex::encode(wrap1.signature)),
                        "created_at": "2026-01-01T00:00:00Z"
                    },
                    {
                        "conversation_id": c2, "epoch": 1, "recipient_id": uid, "distributor_id": uid,
                        "ephemeral_pub_key": format!("\\x{}", hex::encode(wrap2.ephemeral_pub_key)),
                        "nonce": format!("\\x{}", hex::encode(wrap2.nonce)),
                        "wrapped_key": format!("\\x{}", hex::encode(wrap2.wrapped_key)),
                        "signature": format!("\\x{}", hex::encode(wrap2.signature)),
                        "created_at": "2026-01-01T00:00:00Z"
                    }
                ])
                .to_string(),
            );
        }
        if line.starts_with("POST /rest/v1/rpc/get_latest_messages_for_user") {
            return (200, "[]".to_string());
        }
        (404, "[]".to_string())
    })
    .await;

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new(Some(SupabaseConfig {
        url,
        anon_key: "anon".to_string(),
    }));
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client);

    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(format!(
        r#"{{"sub":"{uid}","exp":{}}}"#,
        Utc::now().timestamp() + 3600
    ));
    *state.session.lock().unwrap() = Some(DpapiProtectedSession {
        user_id: uid,
        username: "alice".to_string(),
        display_name: "Alice".to_string(),
        avatar_path: None,
        supabase_access_token: format!("{header}.{payload}.sig"),
        supabase_refresh_token: "ref".to_string(),
        x25519_private_key: me_keys.x25519_private,
        ed25519_private_key: me_keys.ed25519_private,
        cached_epoch_keys: std::collections::HashMap::new(),
        is_locked: false,
        wrapped_priv_keys: None,
        kdf_salt: None,
        muted_conversation_ids: Vec::new(),
        conversation_alert_modes: std::collections::HashMap::new(),
        outbox: Vec::new(),
        my_availability: Default::default(),
        my_status_note: None,
        my_status_expires_at: None,
        saved_bookmarks: Vec::new(),
        archived_conversation_ids: Vec::new(),
        timed_mutes: Default::default(),
        local_read_watermarks: Default::default(),
        contact_nicknames: Default::default(),
        quick_send_emojis: Default::default(),
        quick_reaction_emojis: Default::default(),
        phone_drop_pairing: None,
        synced_state_version: 0,
        synced_state_snapshot: None,
        pinned_conversation_ids: Vec::new(),
        manually_unread_conversation_ids: Vec::new(),
    });

    let list = conversation_list_core(&state).await.expect("conversation_list_core");
    assert_eq!(list.len(), 2);

    let reqs = recorded.lock().unwrap();
    let member_calls = reqs
        .iter()
        .filter(|r| r.0.starts_with("GET /rest/v1/conversation_members?"))
        .count();
    let profile_calls = reqs
        .iter()
        .filter(|r| r.0.starts_with("GET /rest/v1/profiles?"))
        .count();
    let key_calls = reqs
        .iter()
        .filter(|r| r.0.starts_with("GET /rest/v1/conversation_member_keys?"))
        .count();
    assert_eq!(member_calls, 1, "expected 1 batched conversation_members query, got {member_calls}");
    assert_eq!(profile_calls, 1, "expected 1 batched profiles query, got {profile_calls}");
    assert_eq!(key_calls, 1, "expected 1 batched conversation_member_keys query, got {key_calls}");
}

#[tokio::test]
async fn stalled_chat_media_download_and_upload_abort_at_inactivity_timeout() {
    use private_talk_lib::supabase::{SupabaseError, SupabaseTimeouts};
    use std::time::Duration;

    // 1. Stalled download: sends HTTP 200 headers + partial chunk, then stalls past 200ms inactivity timeout
    let dl_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind dl");
    let dl_addr = dl_listener.local_addr().expect("addr dl");
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = dl_listener.accept().await {
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10000\r\nConnection: close\r\n\r\npartial")
                .await;
            tokio::time::sleep(Duration::from_millis(800)).await;
        }
    });

    let timeouts = SupabaseTimeouts {
        connect_timeout: Duration::from_millis(500),
        control_timeout: Duration::from_millis(500),
        media_inactivity_timeout: Duration::from_millis(200),
        media_total_timeout: Duration::from_secs(5),
    };
    let dl_client = SupabaseClient::with_timeouts(
        Some(SupabaseConfig {
            url: format!("http://{dl_addr}"),
            anon_key: "anon".to_string(),
        }),
        timeouts,
    );
    let dl_err = dl_client
        .download_storage_object("tok", "chat-media", "c/m.enc")
        .await
        .expect_err("stalled download must time out");
    assert!(matches!(dl_err, SupabaseError::NetworkError));

    // 2. Stalled upload: server accepts connection and never reads/responds while client streams 16 MiB
    let ul_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind ul");
    let ul_addr = ul_listener.local_addr().expect("addr ul");
    tokio::spawn(async move {
        if let Ok((sock, _)) = ul_listener.accept().await {
            // Keep socket open without reading so TCP write backpressures and triggers chunk inactivity timeout
            let _keep = sock;
            tokio::time::sleep(Duration::from_millis(1200)).await;
        }
    });

    let ul_client = SupabaseClient::with_timeouts(
        Some(SupabaseConfig {
            url: format!("http://{ul_addr}"),
            anon_key: "anon".to_string(),
        }),
        timeouts,
    );
    let big_payload = vec![0xABu8; 16 * 1024 * 1024];
    let ul_err = ul_client
        .upload_storage_object("tok", "chat-media", "c/m.enc", "application/octet-stream", big_payload)
        .await
        .expect_err("stalled upload must abort cleanly");
    assert!(matches!(ul_err, SupabaseError::NetworkError));
}

#[tokio::test]
async fn postgrest_paginates_past_1000_rows_and_batches_contact_profiles() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");

    let cid = Uuid::new_v4();
    let mid = Uuid::new_v4();
    let uid = Uuid::new_v4();
    let mut all_reads = Vec::new();
    let mut all_reactions = Vec::new();
    let mut all_votes = Vec::new();
    let mut all_members = Vec::new();
    let mut all_keys = Vec::new();
    let mut all_contacts = Vec::new();

    for i in 0..1050usize {
        let u = Uuid::new_v4();
        all_reads.push(serde_json::json!({
            "conversation_id": cid,
            "message_id": mid,
            "user_id": u,
            "seen_at": "2026-12-01T00:00:00Z"
        }));
        all_reactions.push(serde_json::json!({
            "conversation_id": cid,
            "message_id": mid,
            "user_id": u,
            "epoch": 1,
            "nonce": "\\x0102",
            "ciphertext": "\\x0304",
            "signature": "\\x0506",
            "updated_at": "2026-12-01T00:00:00Z"
        }));
        all_votes.push(serde_json::json!({
            "conversation_id": cid,
            "message_id": mid,
            "user_id": u,
            "epoch": 1,
            "nonce": "\\x0102",
            "ciphertext": "\\x0304",
            "signature": "\\x0506",
            "updated_at": "2026-12-01T00:00:00Z"
        }));
        all_members.push(serde_json::json!({
            "conversation_id": cid,
            "user_id": u,
            "added_by": uid,
            "joined_at": "2026-12-01T00:00:00Z"
        }));
        all_keys.push(serde_json::json!({
            "conversation_id": cid,
            "epoch": (i as i32) + 1,
            "recipient_id": uid,
            "distributor_id": uid,
            "ephemeral_pub_key": "\\x0102",
            "nonce": "\\x0304",
            "wrapped_key": "\\x0506",
            "signature": "\\x0708",
            "created_at": "2026-12-01T00:00:00Z"
        }));
        all_contacts.push(serde_json::json!({ "contact_id": u }));
    }

    let profile_reqs = Arc::new(Mutex::new(Vec::<String>::new()));
    let profile_reqs_srv = Arc::clone(&profile_reqs);
    let data = Arc::new((all_reads, all_reactions, all_votes, all_members, all_keys, all_contacts));

    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let data = Arc::clone(&data);
            let profile_reqs_srv = Arc::clone(&profile_reqs_srv);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = req.lines().next().unwrap_or("").to_string();
                let range_line = req
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                    .unwrap_or("");
                let (start, end) = range_line
                    .split_once(':')
                    .map(|(_, v)| v.trim())
                    .and_then(|v| v.split_once('-'))
                    .and_then(|(a, b)| Some((a.parse::<usize>().ok()?, b.parse::<usize>().ok()?)))
                    .unwrap_or((0, 999));

                let slice_json = |arr: &Vec<serde_json::Value>| -> String {
                    let hi = (end + 1).min(arr.len());
                    let lo = start.min(hi);
                    serde_json::to_string(&arr[lo..hi]).unwrap()
                };

                let body = if first_line.contains("/rest/v1/message_reads") {
                    slice_json(&data.0)
                } else if first_line.contains("/rest/v1/message_reactions") {
                    slice_json(&data.1)
                } else if first_line.contains("/rest/v1/poll_votes") {
                    slice_json(&data.2)
                } else if first_line.contains("/rest/v1/conversation_members") {
                    slice_json(&data.3)
                } else if first_line.contains("/rest/v1/conversation_member_keys") {
                    slice_json(&data.4)
                } else if first_line.contains("/rest/v1/contacts") {
                    slice_json(&data.5)
                } else if first_line.contains("/rest/v1/profiles") {
                    profile_reqs_srv.lock().unwrap().push(first_line.clone());
                    // Return empty or dummy profiles matching requested batch
                    "[]".to_string()
                } else {
                    "[]".to_string()
                };

                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let client = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".into(),
    }));

    assert_eq!(client.list_message_reads_for_messages("tok", cid, &[mid]).await.unwrap().len(), 1050);
    assert_eq!(client.list_reactions_for_messages("tok", cid, &[mid]).await.unwrap().len(), 1050);
    assert_eq!(client.list_poll_votes_for_messages("tok", cid, &[mid]).await.unwrap().len(), 1050);
    assert_eq!(client.list_conversation_members("tok", cid).await.unwrap().len(), 1050);
    assert_eq!(client.list_conversation_members_for_conversations("tok", &[cid]).await.unwrap().len(), 1050);
    assert_eq!(client.list_member_keys_for_recipient("tok", cid, uid).await.unwrap().len(), 1050);
    assert_eq!(client.list_member_keys_for_conversations("tok", &[cid], uid).await.unwrap().len(), 1050);
    let _ = client.list_contacts("tok", uid).await.unwrap();
    assert!(
        profile_reqs.lock().unwrap().len() >= 11,
        "1050 contacts must be chunked through get_profiles_by_ids"
    );
}

#[tokio::test]
async fn postgrest_paginates_exact_1000_rows_with_http_416_terminal_page() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");

    let cid = Uuid::new_v4();
    let mid = Uuid::new_v4();
    let mut rows = Vec::with_capacity(1000);
    for _ in 0..1000usize {
        rows.push(serde_json::json!({
            "conversation_id": cid,
            "message_id": mid,
            "user_id": Uuid::new_v4(),
            "seen_at": "2026-12-01T00:00:00Z"
        }));
    }
    let data = Arc::new(rows);

    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let data = Arc::clone(&data);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let range_line = req
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                    .unwrap_or("");
                let (start, end) = range_line
                    .split_once(':')
                    .map(|(_, v)| v.trim())
                    .and_then(|v| v.split_once('-'))
                    .and_then(|(a, b)| Some((a.parse::<usize>().ok()?, b.parse::<usize>().ok()?)))
                    .unwrap_or((0, 999));

                if start >= data.len() {
                    let body = r#"{"code":"PGRST103","details":"Requested range not satisfiable"}"#;
                    let resp = format!(
                        "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    return;
                }

                let hi = (end + 1).min(data.len());
                let body = serde_json::to_string(&data[start..hi]).unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let client = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".into(),
    }));
    let got = client
        .list_message_reads_for_messages("tok", cid, &[mid])
        .await
        .expect("exact 1000 rows must handle terminal 416 cleanly");
    assert_eq!(got.len(), 1000);
}
