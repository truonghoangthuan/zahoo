use std::collections::HashMap;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{Duration, Utc};
use private_talk_lib::commands::auth::{auth_register_core, RegisterArgs};
use private_talk_lib::commands::conversations::conversation_open_note_to_self_core;
use private_talk_lib::commands::messages::search::search_messages_core;
use private_talk_lib::commands::messages::{
    extract_first_http_url, fetch_and_decrypt_single_message_with_digest, message_edit_core,
    message_send_with_preview_core, parse_html_link_preview, to_link_preview_dto,
};
use private_talk_lib::commands::spoiler::mask_spoilers;
use private_talk_lib::commands::{AppState, LinkPreviewDto, MessageDto};
use private_talk_lib::crypto::aead::{AttachmentMetadata, DecryptionStatus};
use private_talk_lib::crypto::keys::IdentityKeyPair;
use private_talk_lib::platform::dpapi::{AvailabilityStatus, DpapiProtectedSession};
use private_talk_lib::state::media_cache::MediaDescriptor;
use private_talk_lib::state::search_index::SearchIndex;
use private_talk_lib::supabase::{ProfileRow, SupabaseClient, SupabaseConfig};
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

fn make_test_jwt(exp: i64) -> String {
    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(format!(r#"{{"sub":"test","exp":{exp}}}"#));
    format!("{header}.{payload}.sig")
}

async fn setup_note_to_self(username: &str) -> (tempfile::TempDir, AppState, Uuid, String) {
    let dir = tempdir().expect("tempdir");
    let supabase = SupabaseClient::new_local();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), supabase);
    auth_register_core(
        &state,
        RegisterArgs {
            username: username.into(),
            password: "strong-password-1".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("register alice");
    let note = conversation_open_note_to_self_core(&state)
        .await
        .expect("open note-to-self");
    let cid = Uuid::parse_str(&note.id).expect("cid uuid");
    (dir, state, cid, note.id)
}

fn seed_media_caches(state: &AppState, cid: Uuid, mid: Uuid) {
    state
        .media_cache
        .insert(cid, mid, "image/png".into(), vec![1u8, 2, 3]);
    state.media_descriptor_cache.insert(
        cid,
        mid,
        MediaDescriptor {
            epoch: 1,
            media_object_path: format!("{cid}/{mid}.enc"),
            attachment: AttachmentMetadata {
                mime_type: "image/png".into(),
                file_name: "pic.png".into(),
                size_bytes: 3,
                media_nonce: "AAAAAAAAAAAAAAAA".into(),
                media_sha256: "00".repeat(32),
                is_spoiler: false,
                width: Some(1),
                height: Some(1),
            },
            expires_at: None,
        },
    );
}

fn make_preview_dto(url: &str) -> LinkPreviewDto {
    let meta = parse_html_link_preview(url, b"<html><head><title>Secret</title></head></html>")
        .expect("preview metadata");
    to_link_preview_dto(meta)
}

#[tokio::test]
async fn remote_remove_expire_and_tamper_evict_message_from_search_index() {
    let (_dir, state, cid, cid_str) = setup_note_to_self("alice_evict_022").await;

    // 1. Removed message must be evicted from SearchIndex and media caches.
    let removed_dto = message_send_with_preview_core(
        &state,
        &cid_str,
        Some("needle-secret-token".into()),
        None,
        None,
        None,
        None,
    )
    .await
    .expect("send removable message");
    let removed_mid = Uuid::parse_str(&removed_dto.id).expect("removed mid");
    let hits = search_messages_core(&state, "needle-secret-token", Some(&cid_str), 10)
        .await
        .expect("search before remove");
    assert_eq!(hits.total_matches, 1);

    seed_media_caches(&state, cid, removed_mid);
    {
        let mut store = state.supabase.local_store.lock().expect("store");
        let row = store
            .messages
            .iter_mut()
            .find(|r| r.id == removed_mid)
            .expect("removed row");
        row.is_removed = true;
        row.removed_at = Some(Utc::now());
    }
    let (hydrated_removed, _) =
        fetch_and_decrypt_single_message_with_digest(&state, cid, removed_mid, false)
            .await
            .expect("hydrate removed");
    assert_eq!(hydrated_removed.status, DecryptionStatus::Removed);
    let hits_after_remove = search_messages_core(&state, "needle-secret-token", Some(&cid_str), 10)
        .await
        .expect("search after remove");
    assert_eq!(hits_after_remove.total_matches, 0);
    assert!(state.media_cache.get(cid, removed_mid).is_none());
    assert!(state.media_descriptor_cache.get(cid, removed_mid).is_none());

    // 2. Tampered ciphertext must evict SearchIndex, media_cache, and media_descriptor_cache.
    let tamper_dto = message_send_with_preview_core(
        &state,
        &cid_str,
        Some("needle-tamper-token".into()),
        None,
        None,
        None,
        None,
    )
    .await
    .expect("send tamper message");
    let tamper_mid = Uuid::parse_str(&tamper_dto.id).expect("tamper mid");
    let hits = search_messages_core(&state, "needle-tamper-token", Some(&cid_str), 10)
        .await
        .expect("search before tamper");
    assert_eq!(hits.total_matches, 1);

    seed_media_caches(&state, cid, tamper_mid);
    {
        let mut store = state.supabase.local_store.lock().expect("store");
        let row = store
            .messages
            .iter_mut()
            .find(|r| r.id == tamper_mid)
            .expect("tamper row");
        let ct = row.ciphertext.as_mut().expect("ciphertext");
        ct[0] ^= 0xff;
    }
    let (hydrated_tamper, _) =
        fetch_and_decrypt_single_message_with_digest(&state, cid, tamper_mid, false)
            .await
            .expect("hydrate tamper");
    assert_eq!(hydrated_tamper.status, DecryptionStatus::VerificationFailed);
    let hits_after_tamper = search_messages_core(&state, "needle-tamper-token", Some(&cid_str), 10)
        .await
        .expect("search after tamper");
    assert_eq!(hits_after_tamper.total_matches, 0);
    assert!(state.media_cache.get(cid, tamper_mid).is_none());
    assert!(state.media_descriptor_cache.get(cid, tamper_mid).is_none());

    // 3. Expired message returned by remote endpoint must evict SearchIndex and media caches.
    // LocalLoopbackStore::get_message filters already-expired rows, so serve the expired row over
    // a loopback mock HTTP endpoint to exercise decrypt_message_row_with_context's Expired branch.
    let exp_dir = tempdir().expect("exp tempdir");
    let exp_cid = Uuid::new_v4();
    let exp_mid = Uuid::new_v4();
    let exp_uid = Uuid::new_v4();
    let exp_keys = IdentityKeyPair::generate();
    let expired_at = (Utc::now() - Duration::seconds(5)).to_rfc3339();
    let created_at = (Utc::now() - Duration::seconds(60)).to_rfc3339();
    let exp_body = format!(
        r#"[{{"id":"{exp_mid}","conversation_id":"{exp_cid}","sender_id":"{exp_uid}","epoch":1,"nonce":null,"ciphertext":null,"signature":null,"media_object_path":null,"is_edited":false,"edited_at":null,"is_removed":false,"removed_at":null,"expires_at":"{expired_at}","created_at":"{created_at}"}}]"#
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let addr = listener.local_addr().expect("mock addr");
    let server = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{exp_body}",
                exp_body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });
    let exp_supabase = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".into(),
    }));
    let exp_state = AppState::new_for_test(exp_dir.path().join("exp.dpapi"), exp_supabase);
    *exp_state.session.lock().expect("exp session") = Some(DpapiProtectedSession {
        user_id: exp_uid,
        username: "alice_exp".into(),
        display_name: "Alice".into(),
        avatar_path: None,
        supabase_access_token: make_test_jwt((Utc::now() + Duration::hours(1)).timestamp()),
        supabase_refresh_token: "refresh".into(),
        x25519_private_key: exp_keys.x25519_private,
        ed25519_private_key: exp_keys.ed25519_private,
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
    });
    exp_state.profile_cache.insert(ProfileRow {
        id: exp_uid,
        username: "alice_exp".into(),
        display_name: "Alice".into(),
        avatar_path: None,
        public_enc_key: exp_keys.x25519_public.to_vec(),
        public_sign_key: exp_keys.ed25519_public.to_vec(),
        share_last_active: true,
        last_active_at: None,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    });
    exp_state.search_index.upsert_dto(&MessageDto {
        id: exp_mid.to_string(),
        conversation_id: exp_cid.to_string(),
        sender_id: exp_uid.to_string(),
        sender_username: "alice_exp".into(),
        sender_display_name: "Alice".into(),
        sender_avatar_url: None,
        epoch: 1,
        status: DecryptionStatus::Verified,
        text: Some("needle-expire-token".into()),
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
    assert_eq!(
        exp_state
            .search_index
            .search("needle-expire-token", Some(exp_cid), 10)
            .1,
        1
    );
    seed_media_caches(&exp_state, exp_cid, exp_mid);
    let (hydrated_expire, _) =
        fetch_and_decrypt_single_message_with_digest(&exp_state, exp_cid, exp_mid, true)
            .await
            .expect("hydrate expire");
    let _ = server.await;
    assert_eq!(hydrated_expire.status, DecryptionStatus::Expired);
    assert_eq!(
        exp_state
            .search_index
            .search("needle-expire-token", Some(exp_cid), 10)
            .1,
        0
    );
    assert_eq!(exp_state.search_index.entry_count(), 0);
    assert!(exp_state.media_cache.get(exp_cid, exp_mid).is_none());
    assert!(exp_state
        .media_descriptor_cache
        .get(exp_cid, exp_mid)
        .is_none());
}

#[test]
fn search_index_does_not_reveal_spoiler_text_via_query() {
    let index = SearchIndex::new();
    let cid = Uuid::new_v4();
    let mid = Uuid::new_v4();
    let sid = Uuid::new_v4();
    let dto = MessageDto {
        id: mid.to_string(),
        conversation_id: cid.to_string(),
        sender_id: sid.to_string(),
        sender_username: "alice".into(),
        sender_display_name: "Alice".into(),
        sender_avatar_url: None,
        epoch: 1,
        status: DecryptionStatus::Verified,
        text: Some("visible ||hiddenword||".into()),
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
    };

    index.upsert_dto(&dto);
    assert_eq!(index.search("hiddenword", Some(cid), 10).1, 0);
    assert_eq!(index.search("visible", Some(cid), 10).1, 1);
}

#[tokio::test]
async fn message_edit_and_send_ignore_urls_inside_spoilers_for_link_preview() {
    assert!(extract_first_http_url(&mask_spoilers("check ||https://secret.example/a||")).is_none());

    let (_dir, state, _cid, cid_str) = setup_note_to_self("alice_spoiler_lp_022").await;
    {
        let mut prefs = state.preferences.lock().expect("prefs");
        prefs.generate_link_previews = false;
    }

    let url = "https://secret.example/a";
    let sent_spoiler = message_send_with_preview_core(
        &state,
        &cid_str,
        Some(format!("||{url}||")),
        None,
        None,
        None,
        Some(make_preview_dto(url)),
    )
    .await
    .expect("send spoiler url");
    assert!(sent_spoiler.link_preview.is_none());

    let sent_plain = message_send_with_preview_core(
        &state,
        &cid_str,
        Some(format!("See {url}")),
        None,
        None,
        None,
        Some(make_preview_dto(url)),
    )
    .await
    .expect("send plain url");
    assert_eq!(
        sent_plain.link_preview.as_ref().map(|lp| lp.url.as_str()),
        Some(url)
    );

    let edited_tight = message_edit_core(&state, &sent_plain.id, &format!("||{url}||"))
        .await
        .expect("edit to tight spoiler");
    assert!(edited_tight.link_preview.is_none());

    let sent_plain_two = message_send_with_preview_core(
        &state,
        &cid_str,
        Some(format!("See {url}")),
        None,
        None,
        None,
        Some(make_preview_dto(url)),
    )
    .await
    .expect("send second plain url");
    let edited_multi_token =
        message_edit_core(&state, &sent_plain_two.id, &format!("||foo {url} bar||"))
            .await
            .expect("edit to multi-token spoiler");
    assert!(edited_multi_token.link_preview.is_none());
}
