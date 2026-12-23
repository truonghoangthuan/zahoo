use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{Duration, Utc};
use private_talk_lib::commands::auth::{
    auth_register_core, auth_restore_session_state_core, RegisterArgs,
};
use private_talk_lib::commands::conversations::{
    conversation_open_note_to_self_core, ensure_epoch_key,
};
use private_talk_lib::commands::messages::{
    extract_first_http_url, load_verified_media_bytes, message_edit_core, message_list_core,
    message_send_with_preview_core, parse_html_link_preview, to_link_preview_dto,
};
use private_talk_lib::commands::realtime::{
    apply_live_message_to_summary_cache_with_digest, reconcile_expired_messages_core,
};
use private_talk_lib::commands::AppState;
use private_talk_lib::crypto::aead::{
    encrypt_and_sign_message, verify_and_decrypt_message, AttachmentMetadata, DecryptionStatus,
    EncryptedMessageEnvelope,
};
use private_talk_lib::crypto::keys::{
    generate_epoch_key, wrap_epoch_key_for_recipient, IdentityKeyPair,
};
use private_talk_lib::platform::dpapi::{save_session_to_path, DpapiProtectedSession};
use private_talk_lib::supabase::storage::{is_canonical_message_media_path, validate_storage_object_path};
use private_talk_lib::supabase::{MessageRow, SupabaseClient, SupabaseConfig, SupabaseError};
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use uuid::Uuid;

fn make_test_jwt(exp: i64) -> String {
    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(format!(r#"{{"sub":"test","exp":{exp}}}"#));
    format!("{header}.{payload}.sig")
}

async fn read_http_request(sock: &mut tokio::net::TcpStream) -> Option<(String, String)> {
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
                    if let Some(val) = line.to_ascii_lowercase().strip_prefix("content-length:") {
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
    if buf.is_empty() {
        return None;
    }
    let raw = String::from_utf8_lossy(&buf);
    let first_line = raw.lines().next().unwrap_or("").to_string();
    let body = header_end
        .map(|end| String::from_utf8_lossy(&buf[end..]).to_string())
        .unwrap_or_default();
    Some((first_line, body))
}

async fn write_http_json(sock: &mut tokio::net::TcpStream, status: u16, body: &str) {
    let status_text = match status {
        200 => "200 OK",
        201 => "201 Created",
        403 => "403 Forbidden",
        _ => "500 Internal Server Error",
    };
    let resp = format!(
        "HTTP/1.1 {status_text}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    let _ = sock.write_all(resp.as_bytes()).await;
}

#[tokio::test]
async fn storage_object_path_rejects_traversal_special_chars_and_cross_conversation_paths() {
    let client = SupabaseClient::new_local();
    let cid = Uuid::new_v4();
    let other_cid = Uuid::new_v4();
    let mid = Uuid::new_v4();
    let token = format!("local-access-{}", Uuid::new_v4());

    for bad in [
        "",
        "../other/file.enc",
        "a/../b/file.enc",
        "./file.enc",
        "/leading/file.enc",
        "trailing/",
        "double//slash.enc",
        "back\\slash.enc",
        "query?x=1.enc",
        "frag#1.enc",
        "ctrl\nchar.enc",
    ] {
        assert!(
            matches!(
                validate_storage_object_path(bad),
                Err(SupabaseError::Forbidden(_))
            ),
            "expected Forbidden for {bad:?}"
        );
        assert!(
            matches!(
                client
                    .upload_storage_object(&token, "chat-media", bad, "application/octet-stream", vec![1])
                    .await,
                Err(SupabaseError::Forbidden(_))
            ),
            "upload should reject {bad:?}"
        );
        assert!(
            matches!(
                client.download_storage_object(&token, "chat-media", bad).await,
                Err(SupabaseError::Forbidden(_))
            ),
            "download should reject {bad:?}"
        );
        assert!(
            matches!(
                client.delete_storage_object(&token, "chat-media", bad).await,
                Err(SupabaseError::Forbidden(_))
            ),
            "delete should reject {bad:?}"
        );
    }

    assert!(is_canonical_message_media_path(cid, mid, &format!("{cid}/{mid}.enc")));
    assert!(!is_canonical_message_media_path(cid, mid, &format!("{other_cid}/{mid}.enc")));
    assert!(!is_canonical_message_media_path(cid, mid, &format!("{cid}/{}.enc", Uuid::new_v4())));
}

#[tokio::test]
async fn non_canonical_attachment_path_fails_closed_on_decrypt_download_and_expiry_sweep() {
    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("s.dpapi"), supabase.clone());

    let alice = auth_register_core(
        &state,
        RegisterArgs {
            username: "alice_path".into(),
            password: "strong-password-1".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("register alice");
    let alice_id = Uuid::parse_str(&alice.id).expect("alice uuid");
    let dm = conversation_open_note_to_self_core(&state)
        .await
        .expect("create note-to-self");
    let cid = Uuid::parse_str(&dm.id).expect("cid");
    let mid = Uuid::new_v4();
    let other_cid = Uuid::new_v4();
    let other_path = format!("{other_cid}/{mid}.enc");

    // Seed victim blob at other_cid/mid.enc
    let sess = state.ensure_active_session().await.expect("sess");
    supabase
        .upload_storage_object(
            &sess.supabase_access_token,
            "chat-media",
            &other_path,
            "application/octet-stream",
            vec![9, 8, 7],
        )
        .await
        .expect("seed other blob");

    let epoch_key = ensure_epoch_key(&state, cid, 1)
        .await
        .expect("epoch key");
    let att_meta = AttachmentMetadata {
        file_name: "pic.png".into(),
        mime_type: "image/png".into(),
        size_bytes: 3,
        width: Some(1),
        height: Some(1),
        media_nonce: "AAAAAAAAAAAAAAAA".into(),
        media_sha256: "00".repeat(32),
        is_spoiler: false,
    };

    // 1. Non-expired message with non-canonical path must fail closed on download & decrypt.
    let active_mid = Uuid::new_v4();
    let active_other_path = format!("{other_cid}/{active_mid}.enc");
    let active_env = EncryptedMessageEnvelope {
        text: None,
        attachment: Some(att_meta.clone()),
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: None,
        expires_at: None,
        system_notice: None,
    };
    let active_enc = encrypt_and_sign_message(
        cid,
        active_mid,
        1,
        &epoch_key,
        &sess.ed25519_private_key,
        &active_env,
    )
    .expect("encrypt active");

    // 2. Expired message with non-canonical path pointing at victim blob other_path.
    let expires_at = Utc::now() - Duration::seconds(5);
    let exp_env = EncryptedMessageEnvelope {
        text: None,
        attachment: Some(att_meta),
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: None,
        expires_at: Some(expires_at),
        system_notice: None,
    };
    let exp_enc = encrypt_and_sign_message(
        cid,
        mid,
        1,
        &epoch_key,
        &sess.ed25519_private_key,
        &exp_env,
    )
    .expect("encrypt expired");

    // Direct store insert with non-canonical path bypasses LocalLoopbackStore::insert_message
    {
        let mut store = supabase.local_store.lock().expect("store");
        store.messages.push(MessageRow {
            id: active_mid,
            conversation_id: cid,
            sender_id: alice_id,
            epoch: 1,
            nonce: Some(active_enc.nonce.to_vec()),
            ciphertext: Some(active_enc.ciphertext.clone()),
            signature: Some(active_enc.signature.to_vec()),
            media_object_path: Some(active_other_path),
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: Utc::now() - Duration::seconds(20),
        });
        store.messages.push(MessageRow {
            id: mid,
            conversation_id: cid,
            sender_id: alice_id,
            epoch: 1,
            nonce: Some(exp_enc.nonce.to_vec()),
            ciphertext: Some(exp_enc.ciphertext.clone()),
            signature: Some(exp_enc.signature.to_vec()),
            media_object_path: Some(other_path.clone()),
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: Some(expires_at),
            created_at: Utc::now() - Duration::seconds(10),
        });
    }

    // load_verified_media_bytes must reject non-canonical path with VERIFICATION_FAILED
    let Err(dl_err) = load_verified_media_bytes(&state, cid, active_mid).await else {
        panic!("non-canonical media path must fail closed");
    };
    assert_eq!(dl_err.code, "VERIFICATION_FAILED");

    // message_list_core must block the non-canonical row as VerificationFailed with attachment: None
    let msgs = message_list_core(&state, &dm.id, 20, None, None)
        .await
        .expect("list");
    let blocked = msgs
        .iter()
        .find(|m| m.id == active_mid.to_string())
        .expect("active non-canonical row present");
    assert_eq!(blocked.status, DecryptionStatus::VerificationFailed);
    assert!(blocked.attachment.is_none());

    // Expiry sweep must purge the expired message row WITHOUT deleting other_cid/mid.enc
    let _ = reconcile_expired_messages_core(&state, Some(cid))
        .await
        .expect("reconcile");
    let store = supabase.local_store.lock().expect("store");
    assert!(
        store.chat_media.contains_key(&other_path),
        "expiry sweep must NOT delete out-of-conversation storage object"
    );
    drop(store);
    assert!(
        message_list_core(&state, &dm.id, 20, None, None)
            .await
            .expect("list after purge")
            .iter()
            .all(|m| m.id != mid.to_string())
    );
}

#[test]
fn unicode_case_expansion_snippet_with_repeated_dotted_i_does_not_panic() {
    use private_talk_lib::commands::MessageDto;
    use private_talk_lib::crypto::aead::DecryptionStatus;
    use private_talk_lib::state::search_index::SearchIndex;

    let idx = SearchIndex::new();
    let cid = Uuid::new_v4();
    let mid = Uuid::new_v4();
    let sender_id = Uuid::new_v4();

    // 50x 'İ' (U+0130) expands to 100 chars ("i\u{307}" * 50) in to_lowercase().
    let prefix: String = "İ".repeat(50);
    let text = format!("{prefix} targetmatch");
    idx.upsert_dto(&MessageDto {
        id: mid.to_string(),
        conversation_id: cid.to_string(),
        sender_id: sender_id.to_string(),
        sender_username: "alice".into(),
        sender_display_name: "Alice".into(),
        sender_avatar_url: None,
        epoch: 1,
        status: DecryptionStatus::Verified,
        text: Some(text),
        attachment: None,
        reply_to: None,
        is_forwarded: false,
        is_pinned: false,
        pinned_at: None,
        pinned_by_display_name: None,
        is_edited: false,
        edited_at: None,
        is_removed: false,
        removed_at: None,
        created_at: Utc::now(),
        seen_by: Vec::new(),
        reactions: Vec::new(),
        poll: None,
        link_preview: None,
        expires_at: None,
        system_notice: None,
    });

    let (hits, total) = idx.search("targetmatch", Some(cid), 20);
    assert_eq!(total, 1);
    assert_eq!(hits.len(), 1);
    assert!(hits[0].snippet.contains("targetmatch"));
}

fn make_test_session(
    user_id: Uuid,
    username: &str,
    keys: &IdentityKeyPair,
    cached_epoch_keys: HashMap<String, [u8; 32]>,
) -> DpapiProtectedSession {
    DpapiProtectedSession {
        user_id,
        username: username.to_string(),
        display_name: "Alice".to_string(),
        avatar_path: None,
        supabase_access_token: make_test_jwt(4_102_444_800),
        supabase_refresh_token: "refresh-1".to_string(),
        x25519_private_key: keys.x25519_private,
        ed25519_private_key: keys.ed25519_private,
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
    }
}

#[tokio::test]
async fn same_user_concurrent_rekey_loser_unwraps_winning_epoch_key() {
    use private_talk_lib::commands::messages::message_send_core;

    let dir = tempdir().expect("tempdir");
    let session_path = dir.path().join("alice.dpapi");
    let alice_id = Uuid::new_v4();
    let gid = Uuid::new_v4();
    let keys = IdentityKeyPair::generate();
    let epoch1_key = generate_epoch_key();
    let winning_key = generate_epoch_key();
    let winning_bundle = wrap_epoch_key_for_recipient(
        gid,
        2,
        &winning_key,
        alice_id,
        &keys.x25519_public,
        alice_id,
        &keys.ed25519_private,
    )
    .expect("wrap winning");

    let rotate_calls = Arc::new(AtomicUsize::new(0));
    let posted_ciphertext = Arc::new(Mutex::new(None::<(Uuid, Vec<u8>, Vec<u8>, Vec<u8>)>));
    let rotate_calls_srv = Arc::clone(&rotate_calls);
    let posted_srv = Arc::clone(&posted_ciphertext);
    let winning_bundle_srv = winning_bundle.clone();
    let enc_pub_hex = format!("\\x{}", hex::encode(keys.x25519_public));
    let sign_pub_hex = format!("\\x{}", hex::encode(keys.ed25519_public));
    let now_iso = Utc::now().to_rfc3339();

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let rotate_calls_srv = Arc::clone(&rotate_calls_srv);
            let posted_srv = Arc::clone(&posted_srv);
            let wb = winning_bundle_srv.clone();
            let enc_pub_hex = enc_pub_hex.clone();
            let sign_pub_hex = sign_pub_hex.clone();
            let now_iso = now_iso.clone();
            tokio::spawn(async move {
                let Some((first_line, body)) = read_http_request(&mut sock).await else {
                    return;
                };
                let conv_json = |epoch: i32, needs_rekey: bool| {
                    serde_json::json!({
                        "id": gid,
                        "is_group": true,
                        "name": "Rekey Group",
                        "direct_pair_key": null,
                        "host_id": alice_id,
                        "current_epoch": epoch,
                        "needs_rekey": needs_rekey,
                        "created_at": now_iso,
                        "updated_at": now_iso,
                    })
                };
                if first_line.starts_with("GET /rest/v1/conversations") {
                    write_http_json(&mut sock, 200, &serde_json::json!([conv_json(1, true)]).to_string()).await;
                } else if first_line.starts_with("GET /rest/v1/conversation_members") {
                    let row = serde_json::json!([{
                        "conversation_id": gid,
                        "user_id": alice_id,
                        "joined_at": now_iso,
                        "added_by": alice_id,
                    }]);
                    write_http_json(&mut sock, 200, &row.to_string()).await;
                } else if first_line.starts_with("GET /rest/v1/profiles") {
                    let row = serde_json::json!([{
                        "id": alice_id,
                        "username": "alice_rekey",
                        "display_name": "Alice",
                        "avatar_path": null,
                        "public_enc_key": enc_pub_hex,
                        "public_sign_key": sign_pub_hex,
                        "created_at": now_iso,
                        "updated_at": now_iso,
                    }]);
                    write_http_json(&mut sock, 200, &row.to_string()).await;
                } else if first_line.starts_with("POST /rest/v1/rpc/rotate_group_epoch_key") {
                    rotate_calls_srv.fetch_add(1, Ordering::SeqCst);
                    // Another concurrent session of Alice already won rotation to epoch 2.
                    write_http_json(&mut sock, 200, &conv_json(2, false).to_string()).await;
                } else if first_line.starts_with("GET /rest/v1/conversation_member_keys") {
                    let rows = serde_json::json!([{
                        "conversation_id": gid,
                        "epoch": 2,
                        "recipient_id": alice_id,
                        "distributor_id": alice_id,
                        "ephemeral_pub_key": format!("\\x{}", hex::encode(wb.ephemeral_pub_key)),
                        "nonce": format!("\\x{}", hex::encode(wb.nonce)),
                        "wrapped_key": format!("\\x{}", hex::encode(wb.wrapped_key)),
                        "signature": format!("\\x{}", hex::encode(wb.signature)),
                        "created_at": now_iso,
                    }]);
                    write_http_json(&mut sock, 200, &rows.to_string()).await;
                } else if first_line.starts_with("POST /rest/v1/messages") {
                    let req_v: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
                    let mid = Uuid::parse_str(req_v["id"].as_str().unwrap_or("")).unwrap();
                    let n_hex = req_v["nonce"].as_str().unwrap().trim_start_matches("\\x");
                    let c_hex = req_v["ciphertext"].as_str().unwrap().trim_start_matches("\\x");
                    let s_hex = req_v["signature"].as_str().unwrap().trim_start_matches("\\x");
                    *posted_srv.lock().unwrap() = Some((
                        mid,
                        hex::decode(n_hex).unwrap(),
                        hex::decode(c_hex).unwrap(),
                        hex::decode(s_hex).unwrap(),
                    ));
                    let resp_row = serde_json::json!([{
                        "id": mid,
                        "conversation_id": gid,
                        "sender_id": alice_id,
                        "epoch": req_v["epoch"],
                        "nonce": req_v["nonce"],
                        "ciphertext": req_v["ciphertext"],
                        "signature": req_v["signature"],
                        "media_object_path": null,
                        "is_edited": false,
                        "edited_at": null,
                        "is_removed": false,
                        "removed_at": null,
                        "expires_at": null,
                        "created_at": now_iso,
                    }]);
                    write_http_json(&mut sock, 201, &resp_row.to_string()).await;
                } else {
                    write_http_json(&mut sock, 200, "[]").await;
                }
            });
        }
    });

    let mut cached = HashMap::new();
    cached.insert(format!("{gid}:1"), *epoch1_key);
    let sess = make_test_session(alice_id, "alice_rekey", &keys, cached);
    save_session_to_path(&session_path, &sess).expect("save session");
    let supabase = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".into(),
    }));
    let state = AppState::new_for_test(session_path, supabase);
    auth_restore_session_state_core(&state).await.expect("restore session");

    let sent = message_send_core(
        &state,
        &gid.to_string(),
        Some("Hello epoch 2".into()),
        None,
        None,
        None,
    )
    .await
    .expect("losing rekey send must unwrap winning key");

    assert_eq!(rotate_calls.load(Ordering::SeqCst), 1);
    assert_eq!(sent.epoch, 2);
    assert_eq!(sent.text.as_deref(), Some("Hello epoch 2"));
    assert_eq!(
        state
            .active_session()
            .expect("sess")
            .cached_epoch_keys
            .get(&format!("{gid}:2")),
        Some(&*winning_key)
    );
    let (mid, nonce, ct, sig) = posted_ciphertext.lock().unwrap().clone().expect("posted");
    let env = verify_and_decrypt_message(
        gid,
        mid,
        2,
        &winning_key,
        &keys.ed25519_public,
        &nonce,
        &ct,
        &sig,
    )
    .expect("ciphertext must verify under winning epoch 2 key");
    assert_eq!(env.text.as_deref(), Some("Hello epoch 2"));
}

#[tokio::test]
async fn expired_disappearing_messages_and_cross_conv_fetch_fail_closed_and_evict_by_message_id() {
    use private_talk_lib::commands::messages::{
        fetch_and_decrypt_single_message_with_digest, message_pin_core, poll_create_core,
        poll_vote_core, message_toggle_reaction_core,
    };
    use private_talk_lib::commands::conversations::{
        conversation_create_group_core, conversation_list_core,
    };
    use private_talk_lib::state::media_cache::MediaDescriptor;
    use private_talk_lib::crypto::aead::AttachmentMetadata;

    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("s.dpapi"), supabase.clone());

    let alice = auth_register_core(
        &state,
        RegisterArgs {
            username: "alice_us3".into(),
            password: "strong-password-1".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("alice");
    let alice_id = Uuid::parse_str(&alice.id).expect("alice_id");
    let group = conversation_create_group_core(&state, "Exp Group".into(), Vec::new())
        .await
        .expect("group");
    let gid = Uuid::parse_str(&group.id).expect("gid");
    let other_conv = conversation_open_note_to_self_core(&state)
        .await
        .expect("note");
    let other_cid = Uuid::parse_str(&other_conv.id).expect("other_cid");

    // Create a poll, then backdate its expires_at in LocalLoopbackStore to simulate expired pre-purge state.
    let poll_msg = poll_create_core(
        &state,
        &group.id,
        "Expired poll?".into(),
        vec!["Yes".into(), "No".into()],
        false,
    )
    .await
    .expect("poll");
    let poll_mid = Uuid::parse_str(&poll_msg.id).expect("poll_mid");
    {
        let mut store = supabase.local_store.lock().expect("store");
        if let Some(m) = store.messages.iter_mut().find(|m| m.id == poll_mid) {
            m.expires_at = Some(Utc::now() - Duration::seconds(5));
        }
    }

    assert!(poll_vote_core(&state, &group.id, &poll_msg.id, vec![0]).await.is_err());
    assert!(message_toggle_reaction_core(&state, &group.id, &poll_msg.id, "👍").await.is_err());
    assert!(message_pin_core(&state, &group.id, &poll_msg.id).await.is_err());

    // Cross-conversation single-message fetch must reject fail-closed.
    let cross_res =
        fetch_and_decrypt_single_message_with_digest(&state, other_cid, poll_mid, true).await;
    assert!(cross_res.is_err(), "cross-conversation single message fetch must fail");

    // conversation_list_core must not expose expired preview.
    let convs = conversation_list_core(&state).await.expect("list convs");
    let exp_conv = convs.iter().find(|c| c.id == group.id).expect("conv");
    assert!(exp_conv.latest_preview.is_none());

    // Tampered env.expires_at != row.expires_at must fail closed across decrypt, single-fetch, list, poll/react/pin, and summaries.
    let tampered_mid = Uuid::new_v4();
    let group_ep1 = ensure_epoch_key(&state, gid, 1).await.expect("ep1");
    let sess = state.ensure_active_session().await.expect("sess");
    let tampered_env = EncryptedMessageEnvelope {
        text: Some("tampered secret".into()),
        attachment: None,
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: None,
        expires_at: Some(Utc::now() + Duration::seconds(120)),
        system_notice: None,
    };
    let tampered_enc = encrypt_and_sign_message(
        gid,
        tampered_mid,
        1,
        &group_ep1,
        &sess.ed25519_private_key,
        &tampered_env,
    )
    .expect("enc tampered");
    {
        let mut store = supabase.local_store.lock().expect("store");
        store.messages.push(MessageRow {
            id: tampered_mid,
            conversation_id: gid,
            sender_id: alice_id,
            epoch: 1,
            nonce: Some(tampered_enc.nonce.to_vec()),
            ciphertext: Some(tampered_enc.ciphertext.clone()),
            signature: Some(tampered_enc.signature.to_vec()),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: Utc::now(),
        });
    }
    let (single_tampered, _) =
        fetch_and_decrypt_single_message_with_digest(&state, gid, tampered_mid, true)
            .await
            .expect("single fetch");
    assert_eq!(single_tampered.status, DecryptionStatus::VerificationFailed);
    assert!(single_tampered.text.is_none());
    let listed = message_list_core(&state, &group.id, 20, None, None)
        .await
        .expect("list");
    let listed_tampered = listed
        .iter()
        .find(|m| m.id == tampered_mid.to_string())
        .expect("tampered row");
    assert_eq!(listed_tampered.status, DecryptionStatus::VerificationFailed);
    assert!(listed_tampered.text.is_none());
    assert!(message_toggle_reaction_core(&state, &group.id, &tampered_mid.to_string(), "👍")
        .await
        .is_err());
    assert!(message_pin_core(&state, &group.id, &tampered_mid.to_string())
        .await
        .is_err());
    let convs_after_tamper = conversation_list_core(&state).await.expect("list convs tampered");
    let tampered_conv = convs_after_tamper
        .iter()
        .find(|c| c.id == group.id)
        .expect("conv");
    assert_eq!(
        tampered_conv.latest_preview.as_deref(),
        Some("Verification failed — content blocked")
    );

    // SearchIndex & ConversationSummaryCache reject expired DTOs and support remove_by_message_id.
    let idx_mid = Uuid::new_v4();
    let exp_dto = private_talk_lib::commands::MessageDto {
        id: idx_mid.to_string(),
        conversation_id: gid.to_string(),
        sender_id: alice_id.to_string(),
        sender_username: "alice_us3".into(),
        sender_display_name: "Alice".into(),
        sender_avatar_url: None,
        epoch: 1,
        status: DecryptionStatus::Verified,
        text: Some("neverindexexpired".into()),
        attachment: None,
        reply_to: None,
        is_forwarded: false,
        is_pinned: false,
        pinned_at: None,
        pinned_by_display_name: None,
        is_edited: false,
        edited_at: None,
        is_removed: false,
        removed_at: None,
        created_at: Utc::now(),
        seen_by: Vec::new(),
        reactions: Vec::new(),
        poll: None,
        link_preview: None,
        expires_at: Some(Utc::now() - Duration::seconds(5)),
        system_notice: None,
    };
    state.search_index.upsert_dto(&exp_dto);
    assert_eq!(state.search_index.search("neverindexexpired", Some(gid), 10).1, 0);
    state.conversation_summary_cache.remove_conversation(gid);
    apply_live_message_to_summary_cache_with_digest(
        &state,
        gid,
        alice_id,
        "alice_us3",
        true,
        &exp_dto,
        None,
        true,
    );
    assert!(state.conversation_summary_cache.get_preview(gid).is_none());

    let mut live_dto = exp_dto;
    live_dto.text = Some("liveindexedterm".into());
    live_dto.expires_at = None;
    state.search_index.upsert_dto(&live_dto);
    assert_eq!(state.search_index.search("liveindexedterm", Some(gid), 10).1, 1);
    apply_live_message_to_summary_cache_with_digest(
        &state,
        gid,
        alice_id,
        "alice_us3",
        true,
        &live_dto,
        None,
        true,
    );
    assert!(state.conversation_summary_cache.get_preview(gid).is_some());
    state.search_index.remove_by_message_id(idx_mid);
    state.conversation_summary_cache.remove_by_message_id(idx_mid);
    assert_eq!(state.search_index.search("liveindexedterm", Some(gid), 10).1, 0);
    assert!(state.conversation_summary_cache.get_preview(gid).is_none());

    // remove_by_message_id evicts media, descriptor, and search index without conversation_id.
    let evict_mid = Uuid::new_v4();
    state.media_cache.insert(
        gid,
        evict_mid,
        "image/png".into(),
        zeroize::Zeroizing::new(vec![1, 2, 3]),
    );
    state.media_descriptor_cache.insert(
        gid,
        evict_mid,
        MediaDescriptor {
            epoch: 1,
            media_object_path: format!("{gid}/{evict_mid}.enc"),
            attachment: AttachmentMetadata {
                file_name: "a.png".into(),
                mime_type: "image/png".into(),
                size_bytes: 3,
                width: Some(1),
                height: Some(1),
                media_nonce: "AAAAAAAAAAAAAAAA".into(),
                media_sha256: "00".repeat(32),
                is_spoiler: false,
            },
            expires_at: None,
        },
    );
    state.media_cache.remove_by_message_id(evict_mid);
    state.media_descriptor_cache.remove_by_message_id(evict_mid);
    assert!(state.media_cache.get(gid, evict_mid).is_none());
    assert!(state.media_descriptor_cache.get(gid, evict_mid).is_none());
    let _ = alice_id;
}

#[tokio::test]
async fn link_preview_bare_domain_and_redirect_url_edit_roundtrip_verifies_cleanly() {
    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("lp.dpapi"), supabase);
    let _alice = auth_register_core(
        &state,
        RegisterArgs {
            username: "alice_lp".into(),
            password: "strong-password-1".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("alice");
    let note = conversation_open_note_to_self_core(&state)
        .await
        .expect("note");

    {
        let mut prefs = state.preferences.lock().expect("prefs");
        prefs.generate_link_previews = false;
    }

    // Bare domain (no trailing slash) and redirecting URL preserve exact raw URL in preview metadata.
    let html = b"<html><head><title>Example Site</title></head><body>ok</body></html>";
    assert_eq!(
        extract_first_http_url("See https://example.com").as_deref(),
        Some("https://example.com")
    );
    let bare_meta = parse_html_link_preview("https://example.com", html).expect("bare preview");
    assert_eq!(bare_meta.url, "https://example.com");
    let redirect_meta =
        parse_html_link_preview("https://short.example/go", html).expect("redirect preview");
    assert_eq!(redirect_meta.url, "https://short.example/go");

    let sent_bare = message_send_with_preview_core(
        &state,
        &note.id,
        Some("See https://example.com".into()),
        None,
        None,
        None,
        Some(to_link_preview_dto(bare_meta)),
    )
    .await
    .expect("send bare link");
    assert_eq!(
        sent_bare.link_preview.as_ref().map(|lp| lp.url.as_str()),
        Some("https://example.com")
    );

    let edited_bare = message_edit_core(
        &state,
        &sent_bare.id,
        "See https://example.com updated".into(),
    )
    .await
    .expect("edit bare link");
    assert_eq!(edited_bare.status, DecryptionStatus::Verified);
    assert_eq!(
        edited_bare.link_preview.as_ref().map(|lp| lp.url.as_str()),
        Some("https://example.com")
    );

    let sent_redirect = message_send_with_preview_core(
        &state,
        &note.id,
        Some("Go https://short.example/go".into()),
        None,
        None,
        None,
        Some(to_link_preview_dto(redirect_meta)),
    )
    .await
    .expect("send redirect link");
    let edited_redirect = message_edit_core(
        &state,
        &sent_redirect.id,
        "Go https://short.example/go now".into(),
    )
    .await
    .expect("edit redirect link");
    assert_eq!(edited_redirect.status, DecryptionStatus::Verified);
    assert_eq!(
        edited_redirect.link_preview.as_ref().map(|lp| lp.url.as_str()),
        Some("https://short.example/go")
    );

    let edited_plain = message_edit_core(&state, &sent_redirect.id, "Plain text only".into())
        .await
        .expect("edit to plain");
    assert_eq!(edited_plain.status, DecryptionStatus::Verified);
    assert!(edited_plain.link_preview.is_none());

    let listed = message_list_core(&state, &note.id, 20, None, None)
        .await
        .expect("list");
    assert!(listed.iter().all(|m| m.status == DecryptionStatus::Verified));
}

#[tokio::test]
async fn outbox_mid_flush_cancel_skips_cancelled_item_and_commits_delivered_item_immediately() {
    use private_talk_lib::commands::outbox::{
        outbox_cancel_core, outbox_enqueue_core, outbox_flush_headless, outbox_flush_with_emitter,
        outbox_retry_core,
    };
    use private_talk_lib::platform::dpapi::load_session_from_path;

    let dir = tempdir().expect("tempdir");
    let session_path = dir.path().join("session.dpapi");
    let alice_id = Uuid::new_v4();
    let cid = Uuid::new_v4();
    let keys = IdentityKeyPair::generate();
    let epoch_key = generate_epoch_key();

    let posted_ids = Arc::new(Mutex::new(Vec::<Uuid>::new()));
    let hold_first = Arc::new(AtomicBool::new(true));
    let fail_on_post_seq = Arc::new(AtomicUsize::new(0));
    let post_seq = Arc::new(AtomicUsize::new(0));
    let first_in_flight = Arc::new(Notify::new());
    let release_first = Arc::new(Notify::new());

    let posted_srv = Arc::clone(&posted_ids);
    let hold_srv = Arc::clone(&hold_first);
    let fail_seq_srv = Arc::clone(&fail_on_post_seq);
    let post_seq_srv = Arc::clone(&post_seq);
    let in_flight_srv = Arc::clone(&first_in_flight);
    let release_srv = Arc::clone(&release_first);
    let enc_pub_hex = format!("\\x{}", hex::encode(keys.x25519_public));
    let sign_pub_hex = format!("\\x{}", hex::encode(keys.ed25519_public));
    let now_iso = Utc::now().to_rfc3339();

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let posted_srv = Arc::clone(&posted_srv);
            let hold_srv = Arc::clone(&hold_srv);
            let fail_seq_srv = Arc::clone(&fail_seq_srv);
            let post_seq_srv = Arc::clone(&post_seq_srv);
            let in_flight_srv = Arc::clone(&in_flight_srv);
            let release_srv = Arc::clone(&release_srv);
            let enc_pub_hex = enc_pub_hex.clone();
            let sign_pub_hex = sign_pub_hex.clone();
            let now_iso = now_iso.clone();
            tokio::spawn(async move {
                let Some((first_line, body)) = read_http_request(&mut sock).await else {
                    return;
                };
                if first_line.starts_with("GET /rest/v1/conversations") {
                    let row = serde_json::json!([{
                        "id": cid,
                        "is_group": false,
                        "name": null,
                        "direct_pair_key": format!("{alice_id}:{alice_id}"),
                        "host_id": null,
                        "current_epoch": 1,
                        "needs_rekey": false,
                        "created_at": now_iso,
                        "updated_at": now_iso,
                    }]);
                    write_http_json(&mut sock, 200, &row.to_string()).await;
                } else if first_line.starts_with("GET /rest/v1/conversation_members") {
                    let row = serde_json::json!([{
                        "conversation_id": cid,
                        "user_id": alice_id,
                        "joined_at": now_iso,
                        "added_by": alice_id,
                    }]);
                    write_http_json(&mut sock, 200, &row.to_string()).await;
                } else if first_line.starts_with("GET /rest/v1/profiles") {
                    let row = serde_json::json!([{
                        "id": alice_id,
                        "username": "alice_outbox",
                        "display_name": "Alice",
                        "avatar_path": null,
                        "public_enc_key": enc_pub_hex,
                        "public_sign_key": sign_pub_hex,
                        "created_at": now_iso,
                        "updated_at": now_iso,
                    }]);
                    write_http_json(&mut sock, 200, &row.to_string()).await;
                } else if first_line.starts_with("POST /rest/v1/messages") {
                    let seq = post_seq_srv.fetch_add(1, Ordering::SeqCst) + 1;
                    if hold_srv.swap(false, Ordering::SeqCst) {
                        in_flight_srv.notify_waiters();
                        release_srv.notified().await;
                    } else if fail_seq_srv.load(Ordering::SeqCst) == seq {
                        write_http_json(&mut sock, 403, r#"{"message":"interrupted"}"#).await;
                        return;
                    }
                    let req_v: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
                    let mid = Uuid::parse_str(req_v["id"].as_str().unwrap_or("")).unwrap();
                    posted_srv.lock().unwrap().push(mid);
                    let resp_row = serde_json::json!([{
                        "id": mid,
                        "conversation_id": cid,
                        "sender_id": alice_id,
                        "epoch": req_v["epoch"],
                        "nonce": req_v["nonce"],
                        "ciphertext": req_v["ciphertext"],
                        "signature": req_v["signature"],
                        "media_object_path": null,
                        "is_edited": false,
                        "edited_at": null,
                        "is_removed": false,
                        "removed_at": null,
                        "expires_at": null,
                        "created_at": now_iso,
                    }]);
                    write_http_json(&mut sock, 201, &resp_row.to_string()).await;
                } else {
                    write_http_json(&mut sock, 200, "[]").await;
                }
            });
        }
    });

    let mut cached = HashMap::new();
    cached.insert(format!("{cid}:1"), *epoch_key);
    let sess = make_test_session(alice_id, "alice_outbox", &keys, cached);
    save_session_to_path(&session_path, &sess).expect("save");
    let supabase = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".into(),
    }));
    let state = Arc::new(AppState::new_for_test(session_path.clone(), supabase));
    auth_restore_session_state_core(&state).await.expect("restore session");

    let cid_str = cid.to_string();
    let _item1 = outbox_enqueue_core(&state, &cid_str, Some("first item".into()), None, None, None)
        .await
        .expect("enqueue 1");
    let item2 = outbox_enqueue_core(&state, &cid_str, Some("cancelled item".into()), None, None, None)
        .await
        .expect("enqueue 2");

    let emitted_updated = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
    let emitted_ref = Arc::clone(&emitted_updated);
    let state_flush = Arc::clone(&state);
    let flush_task = tokio::spawn(async move {
        outbox_flush_with_emitter(&state_flush, &|event, payload| {
            if event == "outbox:updated" {
                let ids = payload["items"]
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v["client_id"].as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                emitted_ref.lock().unwrap().push(ids);
            }
        })
        .await
    });

    // Barrier: cancel item2 ONLY AFTER item1's HTTP POST is in flight.
    first_in_flight.notified().await;
    outbox_cancel_core(&state, &item2.client_id)
        .await
        .expect("cancel item2 mid-flight");
    release_first.notify_waiters();
    flush_task.await.expect("join").expect("flush 1");

    assert_eq!(posted_ids.lock().unwrap().len(), 1, "cancelled item2 must never send");
    let last_emit = emitted_updated
        .lock()
        .unwrap()
        .last()
        .cloned()
        .unwrap_or_default();
    assert!(
        !last_emit.contains(&item2.client_id),
        "final outbox:updated must not re-emit mid-flight cancelled item2: {last_emit:?}"
    );
    let persisted = load_session_from_path(&session_path)
        .expect("load dpapi")
        .expect("exists");
    assert!(persisted.outbox.is_empty());

    // Part B: post-delivery interruption after item_a commits must not duplicate item_a on re-flush.
    posted_ids.lock().unwrap().clear();
    fail_on_post_seq.store(3, Ordering::SeqCst);
    let item_a = outbox_enqueue_core(&state, &cid_str, Some("deliver once".into()), None, None, None)
        .await
        .expect("enqueue a");
    let item_b = outbox_enqueue_core(&state, &cid_str, Some("fail then retry".into()), None, None, None)
        .await
        .expect("enqueue b");
    outbox_flush_headless(&state).await.expect("flush 2");

    assert_eq!(posted_ids.lock().unwrap().len(), 1, "item_a delivered once before item_b failed");
    let after_interrupt = load_session_from_path(&session_path)
        .expect("load dpapi")
        .expect("exists");
    assert_eq!(after_interrupt.outbox.len(), 1);
    assert_eq!(after_interrupt.outbox[0].client_id.to_string(), item_b.client_id);
    assert_ne!(after_interrupt.outbox[0].client_id.to_string(), item_a.client_id);

    outbox_retry_core(&state, &item_b.client_id)
        .await
        .expect("retry b");
    outbox_flush_headless(&state).await.expect("flush 3");
    assert_eq!(posted_ids.lock().unwrap().len(), 2, "re-flush sends only item_b without duplicating item_a");
    let final_dpapi = load_session_from_path(&session_path)
        .expect("load dpapi")
        .expect("exists");
    assert!(final_dpapi.outbox.is_empty());
}

#[tokio::test]
async fn loopback_update_edited_message_requires_active_membership() {
    use private_talk_lib::supabase::{
        BlockedUserRow, ConversationMemberRow, ConversationRow, MessageRow,
    };

    let client = SupabaseClient::new_local();
    let alice_id = Uuid::new_v4();
    let bob_id = Uuid::new_v4();
    let gid = Uuid::new_v4();
    let dm_id = Uuid::new_v4();
    let group_msg_id = Uuid::new_v4();
    let dm_msg_id = Uuid::new_v4();
    let now = Utc::now();

    {
        let mut store = client.local_store.lock().expect("store");
        store.conversations.insert(
            gid,
            ConversationRow {
                id: gid,
                is_group: true,
                name: Some("Group".into()),
                direct_pair_key: None,
                host_id: Some(bob_id),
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
            conversation_id: gid,
            user_id: bob_id,
            joined_at: now,
            added_by: bob_id,
        });
        store.messages.push(MessageRow {
            id: group_msg_id,
            conversation_id: gid,
            sender_id: alice_id,
            epoch: 1,
            nonce: Some(vec![1; 12]),
            ciphertext: Some(vec![2; 8]),
            signature: Some(vec![3; 64]),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: now,
        });

        // Direct chat where bob blocked alice, and alice is NOT a member of dm_id.
        store.conversations.insert(
            dm_id,
            ConversationRow {
                id: dm_id,
                is_group: false,
                name: None,
                direct_pair_key: Some(format!("{alice_id}:{bob_id}")),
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
            conversation_id: dm_id,
            user_id: bob_id,
            joined_at: now,
            added_by: bob_id,
        });
        store.blocked_users.push(BlockedUserRow {
            blocker_id: bob_id,
            blocked_id: alice_id,
            created_at: now,
        });
        store.messages.push(MessageRow {
            id: dm_msg_id,
            conversation_id: dm_id,
            sender_id: alice_id,
            epoch: 1,
            nonce: Some(vec![1; 12]),
            ciphertext: Some(vec![2; 8]),
            signature: Some(vec![3; 64]),
            media_object_path: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: now,
        });
    }

    let edit_nonce = [4u8; 12];
    let edit_sig = [5u8; 64];
    let non_member_err = client
        .update_edited_message("tok", alice_id, group_msg_id, &edit_nonce, b"new", &edit_sig)
        .await
        .expect_err("removed/non-member cannot edit prior group message");
    assert!(matches!(
        non_member_err,
        SupabaseError::Forbidden("not a conversation member")
    ));

    let dm_non_member_err = client
        .update_edited_message("tok", alice_id, dm_msg_id, &edit_nonce, b"new", &edit_sig)
        .await
        .expect_err("non-member cannot edit DM message");
    assert!(matches!(
        dm_non_member_err,
        SupabaseError::Forbidden("not a conversation member")
    ));

    // Re-adding alice to the group restores edit permission; adding alice to the blocked DM still blocks via block check.
    {
        let mut store = client.local_store.lock().expect("store");
        store.members.push(ConversationMemberRow {
            conversation_id: gid,
            user_id: alice_id,
            joined_at: now,
            added_by: bob_id,
        });
        store.members.push(ConversationMemberRow {
            conversation_id: dm_id,
            user_id: alice_id,
            joined_at: now,
            added_by: bob_id,
        });
    }
    let edited = client
        .update_edited_message("tok", alice_id, group_msg_id, &edit_nonce, b"new", &edit_sig)
        .await
        .expect("active member can edit own group message");
    assert!(edited.is_edited);

    let dm_blocked_err = client
        .update_edited_message("tok", alice_id, dm_msg_id, &edit_nonce, b"new", &edit_sig)
        .await
        .expect_err("blocked DM member still rejected");
    assert!(matches!(
        dm_blocked_err,
        SupabaseError::Forbidden("direct conversation is blocked")
    ));
}

#[tokio::test]
async fn expired_message_reaction_hydration_fails_closed() {
    use private_talk_lib::commands::messages::reactions::{
        hydrate_reactions_for_message, message_toggle_reaction_core,
    };

    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("rx_exp.dpapi"), supabase);
    let _alice = auth_register_core(
        &state,
        RegisterArgs {
            username: "alice_rx_exp".into(),
            password: "strong-password-1".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("alice");
    let note = conversation_open_note_to_self_core(&state)
        .await
        .expect("note");
    let cid = Uuid::parse_str(&note.id).expect("cid");
    let msg = message_send_with_preview_core(
        &state,
        &note.id,
        Some("soon expired".into()),
        None,
        None,
        None,
        None,
    )
    .await
    .expect("send");
    let mid = Uuid::parse_str(&msg.id).expect("mid");

    message_toggle_reaction_core(&state, &note.id, &msg.id, "👍")
        .await
        .expect("toggle reaction before expiry");

    {
        let mut store = state.supabase.local_store.lock().expect("store");
        let row = store.messages.iter_mut().find(|m| m.id == mid).expect("msg");
        row.expires_at = Some(Utc::now() - Duration::seconds(5));
    }

    let sess = state.active_session().expect("sess");
    let hydrated = hydrate_reactions_for_message(&state, &sess, cid, mid)
        .await
        .expect("hydrate");
    assert!(
        hydrated.is_empty(),
        "expired parent message must not hydrate reactions"
    );
}

#[tokio::test]
async fn tampered_background_path_not_deleted_and_non_canonical_search_row_skipped() {
    use private_talk_lib::commands::conversations::conversation_set_background_core;
    use private_talk_lib::commands::messages::search::search_messages_core;
    use private_talk_lib::crypto::aead::{encrypt_and_sign_message, EncryptedMessageEnvelope};

    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("bg_search.dpapi"), supabase);
    let alice = auth_register_core(
        &state,
        RegisterArgs {
            username: "alice_bg_srch".into(),
            password: "strong-password-1".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("alice");
    let alice_id = Uuid::parse_str(&alice.id).expect("uid");
    let note = conversation_open_note_to_self_core(&state)
        .await
        .expect("note");
    let cid = Uuid::parse_str(&note.id).expect("cid");
    let victim_path = format!("{}/victim.enc", Uuid::new_v4());

    {
        let mut store = state.supabase.local_store.lock().expect("store");
        store.chat_media.insert(victim_path.clone(), b"keep".to_vec());
        let conv = store.conversations.get_mut(&cid).expect("conv");
        conv.bg_id = Some(Uuid::new_v4());
        conv.bg_object_path = Some(victim_path.clone());
    }

    conversation_set_background_core(&state, &note.id, None)
        .await
        .expect("reset bg");
    {
        let store = state.supabase.local_store.lock().expect("store");
        assert!(
            store.chat_media.contains_key(&victim_path),
            "tampered non-canonical old_bg_object_path must not be deleted on reset"
        );
    }

    // Also verify replacing with a new background image does not delete a tampered old_bg_object_path.
    let bg_file = dir.path().join("bg.png");
    let png_1x1: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
        0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
        0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78,
        0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    std::fs::write(&bg_file, png_1x1).expect("write bg.png");
    {
        let mut store = state.supabase.local_store.lock().expect("store");
        let conv = store.conversations.get_mut(&cid).expect("conv");
        conv.bg_id = Some(Uuid::new_v4());
        conv.bg_object_path = Some(victim_path.clone());
    }
    conversation_set_background_core(&state, &note.id, Some(bg_file.to_string_lossy().into_owned()))
        .await
        .expect("replace bg");
    {
        let store = state.supabase.local_store.lock().expect("store");
        assert!(
            store.chat_media.contains_key(&victim_path),
            "tampered non-canonical old_bg_object_path must not be deleted on replace"
        );
    }

    // Inject a message with non-canonical media_object_path; search hydration must skip it fail-closed.
    let epoch_key = ensure_epoch_key(&state, cid, 1).await.expect("epoch key");
    let sess = state.active_session().expect("sess");
    let bad_mid = Uuid::new_v4();
    let enc = encrypt_and_sign_message(
        cid,
        bad_mid,
        1,
        &epoch_key,
        &sess.ed25519_private_key,
        &EncryptedMessageEnvelope {
            text: Some("secret_bad_path_token".to_string()),
            attachment: None,
            reply_to_message_id: None,
            reply_quote_text: None,
            reply_to_expires_at: None,
            link_preview: None,
            is_forwarded: false,
            poll: None,
            expires_at: None,
            system_notice: None,
        },
    )
    .expect("enc");
    {
        let mut store = state.supabase.local_store.lock().expect("store");
        store.messages.push(MessageRow {
            id: bad_mid,
            conversation_id: cid,
            sender_id: alice_id,
            epoch: 1,
            nonce: Some(enc.nonce.to_vec()),
            ciphertext: Some(enc.ciphertext),
            signature: Some(enc.signature.to_vec()),
            media_object_path: Some(format!("{}/wrong.enc", Uuid::new_v4())),
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: None,
            created_at: Utc::now(),
        });
    }
    let sr = search_messages_core(&state, "secret_bad_path_token", Some(&note.id), 10)
        .await
        .expect("search");
    assert!(
        sr.hits.is_empty(),
        "message with non-canonical media_object_path must not be indexed"
    );
}

#[tokio::test]
async fn link_preview_edit_url_change_strips_mismatched_preview_and_blocks_ssrf() {
    use private_talk_lib::commands::messages::link_preview::fetch_link_preview_safe;

    assert!(
        fetch_link_preview_safe("http://127.0.0.1/private").await.is_none(),
        "loopback SSRF must be rejected"
    );

    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("lp_url_chg.dpapi"), supabase);
    let _alice = auth_register_core(
        &state,
        RegisterArgs {
            username: "alice_lp_chg".into(),
            password: "strong-password-1".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("alice");
    let note = conversation_open_note_to_self_core(&state)
        .await
        .expect("note");

    let meta = parse_html_link_preview(
        "https://example.com",
        b"<html><head><title>Ex</title></head></html>",
    )
    .expect("meta");
    let sent = message_send_with_preview_core(
        &state,
        &note.id,
        Some("See https://example.com".into()),
        None,
        None,
        None,
        Some(to_link_preview_dto(meta)),
    )
    .await
    .expect("send");
    assert_eq!(
        sent.link_preview.as_ref().map(|lp| lp.url.as_str()),
        Some("https://example.com")
    );

    {
        let mut prefs = state.preferences.lock().expect("prefs");
        prefs.generate_link_previews = false;
    }
    // Changing URL in edit must drop stale https://example.com preview rather than keeping mismatched URL.
    let edited = message_edit_core(
        &state,
        &sent.id,
        "See https://other.example/page".into(),
    )
    .await
    .expect("edit url changed");
    assert_eq!(edited.status, DecryptionStatus::Verified);
    assert!(edited.link_preview.is_none());
}



