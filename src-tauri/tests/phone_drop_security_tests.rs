use std::collections::HashMap;

use base64::{engine::general_purpose::STANDARD as B64, engine::general_purpose::URL_SAFE_NO_PAD as B64URL, Engine};
use chrono::{Duration, Utc};
use private_talk_lib::commands::auth::seal_session_keys_immediately;
use private_talk_lib::commands::media_protocol_url;
use private_talk_lib::commands::phone_drop::{
    load_verified_phone_drop_image_bytes, phone_drop_delete_item_core,
    phone_drop_list_items_core, phone_drop_media_url, phone_drop_pair_create_core,
    phone_drop_send_image_core, phone_drop_send_text_core, phone_drop_status_core,
};
use private_talk_lib::commands::AppState;
use private_talk_lib::handle_media_protocol;
use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use private_talk_lib::crypto::phone_drop::{
    decrypt_phone_drop, encrypt_phone_drop, hash_write_token, PhoneDropPayload, PhoneDropSender,
};
use private_talk_lib::platform::dpapi::{
    load_phone_drop_pairing, AvailabilityStatus, DpapiProtectedSession,
};
use private_talk_lib::supabase::{SupabaseClient, SupabaseError};
use tempfile::tempdir;
use uuid::Uuid;
use zeroize::Zeroizing;

#[test]
fn roundtrips_text_and_png_image() {
    let key = [0x42u8; 32];
    let cid = Uuid::new_v4();
    let iid = Uuid::new_v4();
    for sender in [PhoneDropSender::Phone, PhoneDropSender::Desktop] {
        let (nonce, ct) = encrypt_phone_drop(
            &key,
            cid,
            iid,
            sender,
            &PhoneDropPayload::Text("hello".into()),
        )
        .unwrap();
        let out = decrypt_phone_drop(&key, cid, iid, sender, &nonce, &ct).unwrap();
        assert!(matches!(out, PhoneDropPayload::Text(s) if s == "hello"));
    }

    let png_bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00];
    let img = PhoneDropPayload::Image {
        file_name: "shot.png".into(),
        mime_type: "image/png".into(),
        bytes: Zeroizing::new(png_bytes.clone()),
    };
    let (n2, ct2) =
        encrypt_phone_drop(&key, cid, iid, PhoneDropSender::Desktop, &img).unwrap();
    let out2 =
        decrypt_phone_drop(&key, cid, iid, PhoneDropSender::Desktop, &n2, &ct2).unwrap();
    assert!(
        matches!(out2, PhoneDropPayload::Image { mime_type, bytes, .. } if mime_type == "image/png" && *bytes == png_bytes)
    );
}

#[test]
fn rejects_cross_channel_aad_replay_and_tampered_ciphertext() {
    let key = [0x11u8; 32];
    let cid = Uuid::new_v4();
    let iid = Uuid::new_v4();
    let (nonce, mut ct) = encrypt_phone_drop(
        &key,
        cid,
        iid,
        PhoneDropSender::Phone,
        &PhoneDropPayload::Text("secret".into()),
    )
    .unwrap();
    assert!(decrypt_phone_drop(&key, Uuid::new_v4(), iid, PhoneDropSender::Phone, &nonce, &ct).is_err());
    assert!(decrypt_phone_drop(&key, cid, Uuid::new_v4(), PhoneDropSender::Phone, &nonce, &ct).is_err());
    // Direction-spoofing rejection
    assert!(decrypt_phone_drop(&key, cid, iid, PhoneDropSender::Desktop, &nonce, &ct).is_err());

    // Legacy v1 AAD must be rejected (no v1 downgrade)
    let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
    let v1_aad = format!("phone-drop-v1:{cid}:{iid}").into_bytes();
    let mut v1_msg = Vec::from((br#"{"kind":"text","text":"hi"}"#.len() as u32).to_be_bytes());
    v1_msg.extend_from_slice(br#"{"kind":"text","text":"hi"}"#);
    let v1_nonce = [0x33u8; 12];
    let v1_ct = cipher
        .encrypt(
            Nonce::from_slice(&v1_nonce),
            Payload {
                msg: &v1_msg,
                aad: &v1_aad,
            },
        )
        .unwrap();
    assert!(decrypt_phone_drop(&key, cid, iid, PhoneDropSender::Phone, &v1_nonce, &v1_ct).is_err());

    ct[0] ^= 0xFF;
    assert!(decrypt_phone_drop(&key, cid, iid, PhoneDropSender::Phone, &nonce, &ct).is_err());
}

#[test]
fn rejects_spoofed_image_mime_magic_bytes() {
    let key = [0x22u8; 32];
    let cid = Uuid::new_v4();
    let iid = Uuid::new_v4();
    let fake_png = PhoneDropPayload::Image {
        file_name: "evil.png".into(),
        mime_type: "image/png".into(),
        bytes: Zeroizing::new(b"<svg onload=alert(1)>".to_vec()),
    };
    assert!(encrypt_phone_drop(&key, cid, iid, PhoneDropSender::Desktop, &fake_png).is_err());

    // Manually construct an encrypted payload with spoofed PNG magic bytes
    let meta = br#"{"kind":"image","file_name":"evil.png","mime_type":"image/png"}"#;
    let mut frame = Vec::from((meta.len() as u32).to_be_bytes());
    frame.extend_from_slice(meta);
    frame.extend_from_slice(b"<svg onload=alert(1)>");
    let nonce = [0x44u8; 12];
    let aad = format!("phone-drop-v2:{cid}:{iid}:phone").into_bytes();
    let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &frame,
                aad: &aad,
            },
        )
        .unwrap();
    assert!(decrypt_phone_drop(&key, cid, iid, PhoneDropSender::Phone, &nonce, &ct).is_err());
}

#[tokio::test]
async fn loopback_write_token_auth_and_repair_revocation() {
    let client = SupabaseClient::new_local();
    let user_id = Uuid::new_v4();
    let ch1 = Uuid::new_v4();
    let token1 = [0xA1u8; 32];
    let hash1 = hash_write_token(&token1);

    client
        .upsert_phone_drop_channel("tok", user_id, ch1, &hash1)
        .await
        .unwrap();

    let item1 = Uuid::new_v4();
    let nonce = [0x55u8; 12];
    let ct = vec![0x99u8; 32];

    client
        .submit_phone_drop(ch1, &token1, item1, &nonce, &ct)
        .await
        .unwrap();

    let items = client.list_phone_drop_items("tok", user_id).await.unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].id, item1);

    let wrong_token = [0xBBu8; 32];
    let err = client
        .submit_phone_drop(ch1, &wrong_token, Uuid::new_v4(), &nonce, &ct)
        .await
        .unwrap_err();
    assert!(matches!(err, SupabaseError::Forbidden(_)));

    let ch2 = Uuid::new_v4();
    let token2 = [0xC2u8; 32];
    let hash2 = hash_write_token(&token2);
    client
        .upsert_phone_drop_channel("tok", user_id, ch2, &hash2)
        .await
        .unwrap();

    let err_old = client
        .submit_phone_drop(ch1, &token1, Uuid::new_v4(), &nonce, &ct)
        .await
        .unwrap_err();
    assert!(matches!(err_old, SupabaseError::Forbidden(_)));

    let items_after = client.list_phone_drop_items("tok", user_id).await.unwrap();
    assert!(items_after.is_empty());
}

#[tokio::test]
async fn loopback_two_way_send_delta_inlining_and_lazy_get() {
    let client = SupabaseClient::new_local();
    let user_id = Uuid::new_v4();
    let ch = Uuid::new_v4();
    let token = [0xA2u8; 32];
    let hash = hash_write_token(&token);

    client
        .upsert_phone_drop_channel("tok", user_id, ch, &hash)
        .await
        .unwrap();

    let small_id = Uuid::new_v4();
    let small_nonce = [0x11u8; 12];
    let small_ct = vec![0x22u8; 64];
    client
        .submit_phone_drop(ch, &token, small_id, &small_nonce, &small_ct)
        .await
        .unwrap();

    let large_id = Uuid::new_v4();
    let large_nonce = [0x33u8; 12];
    let large_ct = vec![0x44u8; 200 * 1024];
    let desktop_row = client
        .send_phone_drop_from_desktop("tok", user_id, ch, large_id, &large_nonce, &large_ct)
        .await
        .unwrap();
    assert_eq!(desktop_row.sender, PhoneDropSender::Desktop);

    let first_list = client
        .list_phone_drop_items_for_phone(ch, &token, &[])
        .await
        .unwrap();
    assert_eq!(first_list.len(), 2);
    assert_eq!(first_list[0].id, small_id);
    assert_eq!(first_list[0].sender, PhoneDropSender::Phone);
    assert_eq!(first_list[0].nonce.as_deref(), Some(small_nonce.as_slice()));
    assert_eq!(first_list[0].ciphertext.as_deref(), Some(small_ct.as_slice()));

    assert_eq!(first_list[1].id, large_id);
    assert_eq!(first_list[1].sender, PhoneDropSender::Desktop);
    assert_eq!(first_list[1].byte_size, 200 * 1024);
    assert!(first_list[1].nonce.is_none());
    assert!(first_list[1].ciphertext.is_none());

    let fetched = client
        .get_phone_drop_item_for_phone(ch, &token, large_id)
        .await
        .unwrap()
        .expect("large item");
    assert_eq!(fetched.ciphertext, large_ct);

    let wrong_token = [0xEEu8; 32];
    let err = client
        .get_phone_drop_item_for_phone(ch, &wrong_token, large_id)
        .await
        .unwrap_err();
    assert!(matches!(err, SupabaseError::Forbidden(_)));

    let second_list = client
        .list_phone_drop_items_for_phone(ch, &token, &[small_id, large_id])
        .await
        .unwrap();
    assert_eq!(second_list.len(), 2);
    assert!(second_list.iter().all(|e| e.nonce.is_none() && e.ciphertext.is_none()));

    let too_many_known: Vec<Uuid> = (0..201).map(|_| Uuid::new_v4()).collect();
    assert!(client
        .list_phone_drop_items_for_phone(ch, &token, &too_many_known)
        .await
        .is_err());
}

#[tokio::test]
async fn loopback_enforces_50_item_and_40mib_caps_after_pruning_expired() {
    let client = SupabaseClient::new_local();
    let user_id = Uuid::new_v4();
    let ch = Uuid::new_v4();
    let token = [0xA3u8; 32];
    client
        .upsert_phone_drop_channel("tok", user_id, ch, &hash_write_token(&token))
        .await
        .unwrap();

    let nonce = [0x55u8; 12];
    let ct = vec![0x66u8; 32];
    for i in 0..50 {
        let id = Uuid::new_v4();
        if i % 2 == 0 {
            client.submit_phone_drop(ch, &token, id, &nonce, &ct).await.unwrap();
        } else {
            client
                .send_phone_drop_from_desktop("tok", user_id, ch, id, &nonce, &ct)
                .await
                .unwrap();
        }
    }

    let items = client.list_phone_drop_items("tok", user_id).await.unwrap();
    assert_eq!(items.len(), 50);
    let ttl_secs = (items[0].expires_at - items[0].created_at).num_seconds();
    assert!((24 * 3600 - 5..=24 * 3600 + 5).contains(&ttl_secs));

    let err_phone = client
        .submit_phone_drop(ch, &token, Uuid::new_v4(), &nonce, &ct)
        .await
        .unwrap_err();
    assert!(matches!(err_phone, SupabaseError::Conflict("TOO_MANY_REQUESTS")));

    let err_desktop = client
        .send_phone_drop_from_desktop("tok", user_id, ch, Uuid::new_v4(), &nonce, &ct)
        .await
        .unwrap_err();
    assert!(matches!(err_desktop, SupabaseError::Conflict("TOO_MANY_REQUESTS")));

    // 40 MiB cap on fresh channel
    let ch2 = Uuid::new_v4();
    let token2 = [0xA4u8; 32];
    client
        .upsert_phone_drop_channel("tok", user_id, ch2, &hash_write_token(&token2))
        .await
        .unwrap();
    let chunk = vec![0x77u8; 4 * 1024 * 1024]; // 4 MiB each -> 10 = 40 MiB
    for _ in 0..10 {
        client
            .submit_phone_drop(ch2, &token2, Uuid::new_v4(), &nonce, &chunk)
            .await
            .unwrap();
    }
    let err_bytes = client
        .send_phone_drop_from_desktop("tok", user_id, ch2, Uuid::new_v4(), &nonce, &ct)
        .await
        .unwrap_err();
    assert!(matches!(err_bytes, SupabaseError::Conflict("TOO_MANY_REQUESTS")));
}

#[tokio::test]
async fn loopback_phone_unpair_revokes_channel_and_cascades_items() {
    let client = SupabaseClient::new_local();
    let user_id = Uuid::new_v4();
    let ch = Uuid::new_v4();
    let token = [0xA5u8; 32];
    client
        .upsert_phone_drop_channel("tok", user_id, ch, &hash_write_token(&token))
        .await
        .unwrap();
    client
        .submit_phone_drop(ch, &token, Uuid::new_v4(), &[1u8; 12], &[2u8; 32])
        .await
        .unwrap();

    let wrong = [0xFFu8; 32];
    let err = client
        .unpair_phone_drop_by_token(ch, &wrong)
        .await
        .unwrap_err();
    assert!(matches!(err, SupabaseError::Forbidden(_)));

    client.unpair_phone_drop_by_token(ch, &token).await.unwrap();
    assert!(client
        .get_phone_drop_channel("tok", user_id)
        .await
        .unwrap()
        .is_none());
    let err_list = client
        .list_phone_drop_items_for_phone(ch, &token, &[])
        .await
        .unwrap_err();
    assert!(matches!(err_list, SupabaseError::Forbidden(_)));
}

fn make_test_session(user_id: Uuid, is_locked: bool) -> DpapiProtectedSession {
    DpapiProtectedSession {
        user_id,
        username: "alice".to_string(),
        display_name: "Alice".to_string(),
        avatar_path: None,
        supabase_access_token: "tok".to_string(),
        supabase_refresh_token: "ref".to_string(),
        x25519_private_key: [1u8; 32],
        ed25519_private_key: [2u8; 32],
        cached_epoch_keys: HashMap::new(),
        is_locked,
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

#[tokio::test]
async fn pair_create_validates_https_url_and_status_hides_secrets() {
    let dir = tempdir().unwrap();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, false));

    for bad in [
        "http://example.com",
        "javascript:alert(1)",
        "https://example.com?a=1",
        "https://example.com#frag",
        "",
    ] {
        assert!(
            phone_drop_pair_create_core(&state, bad.to_string()).await.is_err(),
            "expected {bad:?} to be rejected"
        );
    }

    let created = phone_drop_pair_create_core(&state, "https://drop.example.com/".to_string())
        .await
        .unwrap();
    let frag = created.pairing_url.split('#').nth(1).unwrap();
    let parts: Vec<&str> = frag.split('.').collect();
    assert_eq!(parts.len(), 5);
    for p in &parts {
        assert!(!p.is_empty());
        assert!(B64URL.decode(p).is_ok());
    }

    let status = phone_drop_status_core(&state).unwrap();
    assert!(status.paired);
    assert_eq!(status.channel_id.as_deref(), Some(created.channel_id.as_str()));
    assert_eq!(
        status.drop_base_url.as_deref(),
        Some("https://drop.example.com/")
    );
}

#[tokio::test]
async fn list_items_fails_closed_when_locked_then_retains_rows_and_serves_via_media_protocol() {
    let dir = tempdir().unwrap();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, false));

    let created = phone_drop_pair_create_core(&state, "https://drop.example.com/".to_string())
        .await
        .unwrap();
    let frag = created.pairing_url.split('#').nth(1).unwrap();
    let parts: Vec<&str> = frag.split('.').collect();
    let channel_id = Uuid::from_slice(&B64URL.decode(parts[0]).unwrap()).unwrap();
    let key: [u8; 32] = B64URL.decode(parts[1]).unwrap().try_into().unwrap();
    let write_token: [u8; 32] = B64URL.decode(parts[2]).unwrap().try_into().unwrap();

    let phone_item_id = Uuid::new_v4();
    let png_bytes = vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89,
    ];
    let (nonce, ct) = encrypt_phone_drop(
        &key,
        channel_id,
        phone_item_id,
        PhoneDropSender::Phone,
        &PhoneDropPayload::Image {
            file_name: "phone.png".into(),
            mime_type: "image/png".into(),
            bytes: Zeroizing::new(png_bytes.clone()),
        },
    )
    .unwrap();
    state
        .supabase
        .submit_phone_drop(channel_id, &write_token, phone_item_id, &nonce, &ct)
        .await
        .unwrap();

    let desktop_text = phone_drop_send_text_core(&state, "hello from laptop".to_string())
        .await
        .unwrap();
    assert_eq!(desktop_text.sender, PhoneDropSender::Desktop);
    assert_eq!(desktop_text.status, "ok");

    let desktop_img = phone_drop_send_image_core(
        &state,
        "desktop.png".to_string(),
        "image/png".to_string(),
        B64.encode(&png_bytes),
    )
    .await
    .unwrap();
    assert_eq!(desktop_img.sender, PhoneDropSender::Desktop);
    assert_eq!(desktop_img.status, "ok");

    let media_path = format!("/phone-drop/{channel_id}/{phone_item_id}");

    // Lock session -> all IPC commands fail closed and media protocol returns 403
    state.session.lock().unwrap().as_mut().unwrap().is_locked = true;
    assert_eq!(
        phone_drop_list_items_core(&state).await.unwrap_err().code,
        "SESSION_LOCKED"
    );
    assert_eq!(
        phone_drop_send_text_core(&state, "blocked".to_string())
            .await
            .unwrap_err()
            .code,
        "SESSION_LOCKED"
    );
    assert_eq!(
        phone_drop_send_image_core(
            &state,
            "blocked.png".to_string(),
            "image/png".to_string(),
            B64.encode(&png_bytes),
        )
        .await
        .unwrap_err()
        .code,
        "SESSION_LOCKED"
    );
    assert_eq!(
        phone_drop_delete_item_core(&state, phone_item_id.to_string())
            .await
            .unwrap_err()
            .code,
        "SESSION_LOCKED"
    );
    assert_eq!(handle_media_protocol(&state, &media_path).status(), 403);

    // Unlock -> list retains rows, caches images, and serves 200 + Cache-Control: no-store
    state.session.lock().unwrap().as_mut().unwrap().is_locked = false;
    let items = phone_drop_list_items_core(&state).await.unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(
        state
            .supabase
            .list_phone_drop_items("tok", uid)
            .await
            .unwrap()
            .len(),
        3,
        "items must remain in Supabase for 24h"
    );

    let resp = handle_media_protocol(&state, &media_path);
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers().get("cache-control").unwrap(), "no-store");
    assert_eq!(resp.body(), &png_bytes);

    // Wrong channel_id -> 404
    let wrong_path = format!("/phone-drop/{}/{phone_item_id}", Uuid::new_v4());
    assert_eq!(handle_media_protocol(&state, &wrong_path).status(), 404);

    // Expired cache entry -> evicted & 404
    state.media_cache.insert_with_expiry(
        channel_id,
        phone_item_id,
        "image/png".to_string(),
        Zeroizing::new(png_bytes),
        Some(Utc::now() - Duration::seconds(1)),
    );
    assert_eq!(handle_media_protocol(&state, &media_path).status(), 404);
    assert!(state.media_cache.get(channel_id, phone_item_id).is_none());
}

#[tokio::test]
async fn list_items_returns_verification_failed_for_tampered_row_without_leaking() {
    let dir = tempdir().unwrap();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, false));

    let created = phone_drop_pair_create_core(&state, "https://drop.example.com/".to_string())
        .await
        .unwrap();
    let frag = created.pairing_url.split('#').nth(1).unwrap();
    let parts: Vec<&str> = frag.split('.').collect();
    let channel_id = Uuid::from_slice(&B64URL.decode(parts[0]).unwrap()).unwrap();
    let key: [u8; 32] = B64URL.decode(parts[1]).unwrap().try_into().unwrap();
    let write_token: [u8; 32] = B64URL.decode(parts[2]).unwrap().try_into().unwrap();

    let good_id = Uuid::new_v4();
    let (n1, ct1) = encrypt_phone_drop(
        &key,
        channel_id,
        good_id,
        PhoneDropSender::Phone,
        &PhoneDropPayload::Text("valid".into()),
    )
    .unwrap();
    state
        .supabase
        .submit_phone_drop(channel_id, &write_token, good_id, &n1, &ct1)
        .await
        .unwrap();

    let bad_id = Uuid::new_v4();
    let (n2, ct2) = encrypt_phone_drop(
        &key,
        channel_id,
        bad_id,
        PhoneDropSender::Desktop, // mismatched sender vs phone submit
        &PhoneDropPayload::Text("spoofed".into()),
    )
    .unwrap();
    state
        .supabase
        .submit_phone_drop(channel_id, &write_token, bad_id, &n2, &ct2)
        .await
        .unwrap();

    let items = phone_drop_list_items_core(&state).await.unwrap();
    assert_eq!(items.len(), 2);
    let good = items.iter().find(|i| i.id == good_id.to_string()).unwrap();
    assert_eq!(good.status, "ok");
    assert_eq!(good.text.as_deref(), Some("valid"));

    let bad = items.iter().find(|i| i.id == bad_id.to_string()).unwrap();
    assert_eq!(bad.status, "verification_failed");
    assert!(bad.text.is_none());
    assert!(bad.media_url.is_none());
}

#[tokio::test]
async fn list_items_eagerly_caches_at_most_16_newest_images() {
    let dir = tempdir().unwrap();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, false));

    let created = phone_drop_pair_create_core(&state, "https://drop.example.com/".to_string())
        .await
        .unwrap();
    let frag = created.pairing_url.split('#').nth(1).unwrap();
    let parts: Vec<&str> = frag.split('.').collect();
    let channel_id = Uuid::from_slice(&B64URL.decode(parts[0]).unwrap()).unwrap();
    let key: [u8; 32] = B64URL.decode(parts[1]).unwrap().try_into().unwrap();
    let write_token: [u8; 32] = B64URL.decode(parts[2]).unwrap().try_into().unwrap();

    let png_bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01];
    let mut ids = Vec::new();
    for i in 0..20u8 {
        let item_id = Uuid::new_v4();
        ids.push(item_id);
        let mut bytes = png_bytes.clone();
        bytes.push(i);
        let (nonce, ct) = encrypt_phone_drop(
            &key,
            channel_id,
            item_id,
            PhoneDropSender::Phone,
            &PhoneDropPayload::Image {
                file_name: format!("img_{i}.png"),
                mime_type: "image/png".into(),
                bytes: Zeroizing::new(bytes),
            },
        )
        .unwrap();
        state
            .supabase
            .submit_phone_drop(channel_id, &write_token, item_id, &nonce, &ct)
            .await
            .unwrap();
    }

    let items = phone_drop_list_items_core(&state).await.unwrap();
    assert_eq!(items.len(), 20);
    assert!(items.iter().all(|item| item.media_url.is_some()));

    let cached_count = ids
        .iter()
        .filter(|id| state.media_cache.get(channel_id, **id).is_some())
        .count();
    assert_eq!(cached_count, 16);
    assert!(state.media_cache.get(channel_id, ids[0]).is_none());

    // Oldest image still loads on demand via FetchPhoneDrop path
    let (entry, name) = load_verified_phone_drop_image_bytes(&state, channel_id, ids[0])
        .await
        .unwrap();
    assert_eq!(name, "img_0.png");
    assert_eq!(entry.mime_type, "image/png");
}

#[tokio::test]
async fn list_items_auto_heals_stale_pairing_after_phone_unpair_and_wipes_cache() {
    let dir = tempdir().unwrap();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, false));

    let created = phone_drop_pair_create_core(&state, "https://drop.example.com/".to_string())
        .await
        .unwrap();
    let frag = created.pairing_url.split('#').nth(1).unwrap();
    let parts: Vec<&str> = frag.split('.').collect();
    let channel_id = Uuid::from_slice(&B64URL.decode(parts[0]).unwrap()).unwrap();
    let write_token: [u8; 32] = B64URL.decode(parts[2]).unwrap().try_into().unwrap();

    let item_id = Uuid::new_v4();
    state.media_cache.insert_with_expiry(
        channel_id,
        item_id,
        "image/png".to_string(),
        Zeroizing::new(vec![1, 2, 3]),
        Some(Utc::now() + Duration::hours(24)),
    );

    state
        .supabase
        .unpair_phone_drop_by_token(channel_id, &write_token)
        .await
        .unwrap();

    let err = phone_drop_list_items_core(&state).await.unwrap_err();
    assert_eq!(err.code, "NOT_PAIRED");
    assert!(!phone_drop_status_core(&state).unwrap().paired);
    assert!(state.media_cache.get(channel_id, item_id).is_none());
}

#[tokio::test]
async fn delete_item_removes_row_and_evicts_media_cache() {
    let dir = tempdir().unwrap();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, false));

    let created = phone_drop_pair_create_core(&state, "https://drop.example.com/".to_string())
        .await
        .unwrap();
    let channel_id = Uuid::parse_str(&created.channel_id).unwrap();
    let png_bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01];
    let img = phone_drop_send_image_core(
        &state,
        "del.png".to_string(),
        "image/png".to_string(),
        B64.encode(&png_bytes),
    )
    .await
    .unwrap();
    let item_id = Uuid::parse_str(&img.id).unwrap();
    assert!(state.media_cache.get(channel_id, item_id).is_some());

    phone_drop_delete_item_core(&state, img.id.clone())
        .await
        .unwrap();
    assert!(state.media_cache.get(channel_id, item_id).is_none());
    assert!(state
        .supabase
        .list_phone_drop_items("tok", uid)
        .await
        .unwrap()
        .is_empty());
}

#[test]
fn phone_drop_media_url_matches_platform_media_protocol_url() {
    let cid = Uuid::new_v4();
    let iid = Uuid::new_v4();
    assert_eq!(
        phone_drop_media_url(cid, iid),
        media_protocol_url(&format!("/phone-drop/{cid}/{iid}"))
    );
}

#[tokio::test]
async fn lock_clears_phone_drop_pairing_from_ram_and_dpapi_file_persists() {
    let dir = tempdir().unwrap();
    let session_path = dir.path().join("session.dpapi");
    let state = AppState::new_for_test(session_path.clone(), SupabaseClient::new_local());
    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, false));

    let created = phone_drop_pair_create_core(&state, "https://drop.example.com/".to_string())
        .await
        .unwrap();

    assert!(seal_session_keys_immediately(&state));
    assert!(
        state
            .session
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .phone_drop_pairing
            .is_none(),
        "pairing key must be cleared from RAM when locked"
    );

    let loaded = load_phone_drop_pairing(&session_path, uid)
        .unwrap()
        .expect("pairing must be persisted in per-user DPAPI file");
    assert_eq!(loaded.channel_id.to_string(), created.channel_id);
}
