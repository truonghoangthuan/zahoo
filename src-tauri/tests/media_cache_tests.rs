use private_talk_lib::commands::{media_protocol_url, AppState};
use private_talk_lib::crypto::aead::AttachmentMetadata;
use private_talk_lib::platform::dpapi::DpapiProtectedSession;
use private_talk_lib::state::media_cache::{
    DecryptedMediaCache, MediaDescriptor, MediaDescriptorCache,
};
use private_talk_lib::state::AvatarCache;
use private_talk_lib::supabase::SupabaseClient;
use private_talk_lib::{handle_media_protocol, parse_avatar_uri_path, parse_media_uri_path};
use std::collections::HashMap;
use tempfile::tempdir;
use uuid::Uuid;
use zeroize::Zeroizing;

#[test]
fn decrypted_media_cache_tracks_exact_bytes_across_75_inserts_and_evictions() {
    let cache = DecryptedMediaCache::new();
    let cid = Uuid::new_v4();
    let mut ids = Vec::with_capacity(75);

    for i in 0..75usize {
        let mid = Uuid::new_v4();
        ids.push(mid);
        let payload = Zeroizing::new(vec![(i & 0xFF) as u8; 1024]);
        cache.insert(cid, mid, "image/png".to_string(), payload);
    }

    // LRU retains the newest 64 items, each 1024 bytes -> exact 65_536 total_bytes (zero drift).
    assert_eq!(cache.total_bytes(), 64 * 1024);

    for old_id in &ids[..11] {
        assert!(cache.get(cid, *old_id).is_none(), "oldest 11 entries must be evicted");
    }
    for recent_id in &ids[11..] {
        assert!(cache.get(cid, *recent_id).is_some(), "latest 64 entries must stay cached");
    }

    // Replacing an existing entry updates byte accounting cleanly.
    let target = ids[74];
    cache.insert(cid, target, "image/png".to_string(), Zeroizing::new(vec![9u8; 2048]));
    assert_eq!(cache.total_bytes(), 63 * 1024 + 2048);

    cache.remove(cid, target);
    assert_eq!(cache.total_bytes(), 63 * 1024);

    cache.clear();
    assert_eq!(cache.total_bytes(), 0);
}

#[test]
fn media_descriptor_cache_stores_evicts_and_clears_descriptors() {
    let desc_cache = MediaDescriptorCache::new();
    let cid = Uuid::new_v4();
    let mid = Uuid::new_v4();

    desc_cache.insert(
        cid,
        mid,
        MediaDescriptor {
            epoch: 2,
            expires_at: None,
            media_object_path: format!("{cid}/{mid}.enc"),
            attachment: AttachmentMetadata {
                mime_type: "image/png".to_string(),
                file_name: "shot.png".to_string(),
                size_bytes: 512,
                media_nonce: "nonce".to_string(),
                media_sha256: "sha".to_string(),
                is_spoiler: false,
                width: None,
                height: None,
            },
        },
    );

    let got = desc_cache.get(cid, mid).expect("descriptor cached");
    assert_eq!(got.epoch, 2);
    assert_eq!(got.attachment.file_name, "shot.png");

    desc_cache.remove(cid, mid);
    assert!(desc_cache.get(cid, mid).is_none());

    desc_cache.insert(cid, mid, got);
    desc_cache.clear();
    assert!(desc_cache.get(cid, mid).is_none());
}

#[test]
fn remove_conversation_evicts_only_target_conversation_and_updates_bytes() {
    let media_cache = DecryptedMediaCache::new();
    let desc_cache = MediaDescriptorCache::new();
    let target_cid = Uuid::new_v4();
    let other_cid = Uuid::new_v4();
    let m1 = Uuid::new_v4();
    let m2 = Uuid::new_v4();
    let m3 = Uuid::new_v4();

    let desc = |cid: Uuid, mid: Uuid| MediaDescriptor {
        epoch: 1,
        expires_at: None,
        media_object_path: format!("{cid}/{mid}.enc"),
        attachment: AttachmentMetadata {
            mime_type: "image/png".to_string(),
            file_name: "pic.png".to_string(),
            size_bytes: 100,
            media_nonce: "n".to_string(),
            media_sha256: "s".to_string(),
            is_spoiler: false,
            width: None,
            height: None,
        },
    };

    media_cache.insert(target_cid, m1, "image/png".into(), Zeroizing::new(vec![1u8; 1000]));
    media_cache.insert(target_cid, m2, "image/png".into(), Zeroizing::new(vec![2u8; 2000]));
    media_cache.insert(other_cid, m3, "image/png".into(), Zeroizing::new(vec![3u8; 500]));
    desc_cache.insert(target_cid, m1, desc(target_cid, m1));
    desc_cache.insert(target_cid, m2, desc(target_cid, m2));
    desc_cache.insert(other_cid, m3, desc(other_cid, m3));

    media_cache.remove_conversation(target_cid);
    desc_cache.remove_conversation(target_cid);

    assert!(media_cache.get(target_cid, m1).is_none());
    assert!(media_cache.get(target_cid, m2).is_none());
    assert!(desc_cache.get(target_cid, m1).is_none());
    assert!(desc_cache.get(target_cid, m2).is_none());

    assert_eq!(media_cache.total_bytes(), 500);
    assert!(media_cache.get(other_cid, m3).is_some());
    assert!(desc_cache.get(other_cid, m3).is_some());
}

#[test]
fn avatar_cache_enforces_64_entry_and_32_mib_ceilings_and_clears() {
    let cache = AvatarCache::new();

    // 1. Entry cap: 70 x 1 KiB -> only newest 64 retained
    for i in 0..70usize {
        cache.insert(format!("u/avatar-{i}.png"), "image/png".into(), vec![i as u8; 1024]);
    }
    assert_eq!(cache.total_bytes(), 64 * 1024);
    assert!(cache.get("u/avatar-0.png").is_none());
    assert!(cache.get("u/avatar-69.png").is_some());

    // 2. Byte cap: 32 MiB ceiling across 5 MiB entries (7 x 5 MiB = 35 MiB -> max 6 retained = 30 MiB)
    cache.clear();
    assert_eq!(cache.total_bytes(), 0);
    for i in 0..7usize {
        cache.insert(
            format!("u/big-{i}.webp"),
            "image/webp".into(),
            vec![0u8; 5 * 1024 * 1024],
        );
    }
    assert_eq!(cache.total_bytes(), 6 * 5 * 1024 * 1024);
    assert!(cache.get("u/big-0.webp").is_none());
    assert!(cache.get("u/big-6.webp").is_some());

    cache.invalidate("u/big-6.webp");
    assert_eq!(cache.total_bytes(), 5 * 5 * 1024 * 1024);
    cache.clear();
    assert_eq!(cache.total_bytes(), 0);
}

#[tokio::test]
async fn avatar_protocol_fails_closed_when_signed_out_or_malformed() {
    use private_talk_lib::commands::auth::auth_logout_core;
    let uid = Uuid::new_v4();
    assert!(parse_avatar_uri_path(&format!("/avatar/{uid}/avatar-123.png")).is_ok());
    assert!(parse_avatar_uri_path(&format!("/avatar/{uid}/avatar.webp")).is_ok());

    // Traversal, bad UUID, extra segment, disallowed extension -> 400 Bad Request
    assert_eq!(parse_avatar_uri_path(&format!("/avatar/{uid}/../secret.png")).unwrap_err().as_u16(), 400);
    assert_eq!(parse_avatar_uri_path(&format!("/avatar/{uid}/sub/avatar.png")).unwrap_err().as_u16(), 400);
    assert_eq!(parse_avatar_uri_path("/avatar/not-a-uuid/avatar.png").unwrap_err().as_u16(), 400);
    assert_eq!(parse_avatar_uri_path(&format!("/avatar/{uid}/avatar.svg")).unwrap_err().as_u16(), 400);
    assert_eq!(parse_avatar_uri_path(&format!("/avatar/{uid}/..")).unwrap_err().as_u16(), 400);

    let dir = tempdir().expect("tempdir");
    let state = AppState::new_for_test(dir.path().join("sess.dpapi"), SupabaseClient::new_local());
    // Signed out -> 403 Forbidden
    assert_eq!(
        handle_media_protocol(&state, &format!("/avatar/{uid}/avatar.png")).status().as_u16(),
        403
    );

    // Signed in + malformed -> 400 Bad Request; valid + cache hit -> 200 OK
    *state.session.lock().unwrap() = Some(DpapiProtectedSession {
        user_id: uid,
        username: "alice".into(),
        display_name: "Alice".into(),
        avatar_path: None,
        supabase_access_token: "tok".into(),
        supabase_refresh_token: "ref".into(),
        x25519_private_key: [1u8; 32],
        ed25519_private_key: [2u8; 32],
        cached_epoch_keys: HashMap::new(),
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
    });
    assert_eq!(
        handle_media_protocol(&state, &format!("/avatar/{uid}/evil.svg")).status().as_u16(),
        400
    );
    state.avatar_cache.insert(
        format!("{uid}/avatar-1.png"),
        "image/png".into(),
        b"\x89PNG\r\n\x1a\nok".to_vec(),
    );
    let ok = handle_media_protocol(&state, &format!("/avatar/{uid}/avatar-1.png"));
    assert_eq!(ok.status().as_u16(), 200);
    assert_eq!(
        ok.headers().get("cache-control").and_then(|v| v.to_str().ok()),
        Some("no-store")
    );

    // Sign-out clears avatar_cache and reverts protocol access to 403
    auth_logout_core(&state).await.expect("auth_logout_core");
    assert_eq!(state.avatar_cache.total_bytes(), 0);
    assert!(state.avatar_cache.get(&format!("{uid}/avatar-1.png")).is_none());
    assert_eq!(
        handle_media_protocol(&state, &format!("/avatar/{uid}/avatar-1.png")).status().as_u16(),
        403
    );
}

#[test]
fn profile_cache_evicts_oldest_beyond_512_and_expires_after_300s_ttl() {
    use chrono::Utc;
    use private_talk_lib::state::ProfileCache;
    use private_talk_lib::supabase::ProfileRow;
    use std::time::{Duration, Instant};

    let cache = ProfileCache::new();
    let make_prof = |id: Uuid, idx: usize| ProfileRow {
        id,
        username: format!("u_{idx}"),
        display_name: format!("User {idx}"),
        avatar_path: None,
        public_enc_key: vec![1u8; 32],
        public_sign_key: vec![2u8; 32],
        share_last_active: true,
        last_active_at: None,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    };

    let mut ids = Vec::with_capacity(520);
    for i in 0..520usize {
        let id = Uuid::new_v4();
        ids.push(id);
        cache.insert(make_prof(id, i));
    }

    assert_eq!(cache.len(), 512);
    for old_id in &ids[..8] {
        assert!(cache.get(*old_id).is_none(), "oldest 8 entries must be evicted");
    }
    for kept_id in &ids[8..] {
        assert!(cache.get(*kept_id).is_some(), "latest 512 entries must stay cached");
    }

    // Expired entry (> 300s TTL) is lazily evicted on get and get_many
    let expired_id = Uuid::new_v4();
    cache.insert_at(
        make_prof(expired_id, 999),
        Instant::now() - Duration::from_secs(301),
    );
    assert!(cache.get(expired_id).is_none());

    cache.insert_at(
        make_prof(expired_id, 1000),
        Instant::now() - Duration::from_secs(301),
    );
    let (hits, misses) = cache.get_many(&[expired_id, ids[519]]);
    assert!(!hits.contains_key(&expired_id));
    assert!(hits.contains_key(&ids[519]));
    assert_eq!(misses, vec![expired_id]);
}

#[test]
fn media_protocol_url_matches_platform_origin_and_round_trips() {
    let cid = Uuid::new_v4();
    let mid = Uuid::new_v4();
    let uid = Uuid::new_v4();

    let media_url = media_protocol_url(&format!("/{cid}/{mid}"));
    let avatar_url = media_protocol_url(&format!("/avatar/{uid}/pic.png"));

    #[cfg(windows)]
    let prefix = "http://privatetalk-media.localhost";
    #[cfg(not(windows))]
    let prefix = "privatetalk-media://localhost";

    assert!(media_url.starts_with(prefix));
    assert!(avatar_url.starts_with(prefix));

    let media_path = media_url.strip_prefix(prefix).expect("media prefix");
    let avatar_path = avatar_url.strip_prefix(prefix).expect("avatar prefix");
    assert_eq!(parse_media_uri_path(media_path).unwrap(), (cid, mid));
    assert_eq!(
        parse_avatar_uri_path(avatar_path).unwrap(),
        format!("{uid}/pic.png")
    );
}
