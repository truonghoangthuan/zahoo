use std::collections::HashMap;

use private_talk_lib::commands::bug_reports::bug_report_submit_core;
use private_talk_lib::commands::AppState;
use private_talk_lib::platform::dpapi::{AvailabilityStatus, DpapiProtectedSession};
use private_talk_lib::supabase::SupabaseClient;
use tempfile::tempdir;
use uuid::Uuid;

fn make_test_session(user_id: Uuid, is_locked: bool) -> DpapiProtectedSession {
    DpapiProtectedSession {
        user_id,
        username: "alice".to_string(),
        display_name: "Alice".to_string(),
        avatar_path: None,
        supabase_access_token: "super-secret-access-token".to_string(),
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
async fn rejects_locked_or_unauthenticated_session() {
    let dir = tempdir().unwrap();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());

    let err_unauth = bug_report_submit_core(
        &state,
        "Valid bug title".into(),
        "Detailed description of the issue.".into(),
    )
    .await
    .unwrap_err();
    assert_eq!(err_unauth.code, "NOT_AUTHENTICATED");

    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, true));

    let err_locked = bug_report_submit_core(
        &state,
        "Valid bug title".into(),
        "Detailed description of the issue.".into(),
    )
    .await
    .unwrap_err();
    assert_eq!(err_locked.code, "SESSION_LOCKED");

    let store = state.supabase.local_store.lock().unwrap();
    assert!(store.bug_reports.is_empty());
}

#[tokio::test]
async fn rejects_invalid_title_and_description_lengths_and_whitespace() {
    let dir = tempdir().unwrap();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, false));

    let valid_desc = "Steps to reproduce this bug reliably.";
    for bad_title in ["", "   ", "ab", &"a".repeat(121)] {
        let err = bug_report_submit_core(&state, bad_title.into(), valid_desc.into())
            .await
            .unwrap_err();
        assert_eq!(err.code, "VALIDATION_ERROR", "title={bad_title:?}");
    }

    let valid_title = "Valid bug title";
    for bad_desc in ["", "   \n\t ", "too short", &"d".repeat(4001)] {
        let err = bug_report_submit_core(&state, valid_title.into(), bad_desc.into())
            .await
            .unwrap_err();
        assert_eq!(err.code, "VALIDATION_ERROR", "desc_len={}", bad_desc.chars().count());
    }
}

#[tokio::test]
async fn accepts_unicode_within_char_limits_and_attaches_server_metadata() {
    let dir = tempdir().unwrap();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, false));

    let unicode_title = format!("  {}  ", "ế".repeat(120));
    let unicode_desc = "  Ứng dụng bị treo khi mở cài đặt.  ";
    let res = bug_report_submit_core(&state, unicode_title, unicode_desc.into())
        .await
        .expect("120-char unicode title should succeed");

    let store = state.supabase.local_store.lock().unwrap();
    assert_eq!(store.bug_reports.len(), 1);
    let row = &store.bug_reports[0];
    assert_eq!(row.reporter_id, uid);
    assert_eq!(row.title.chars().count(), 120);
    assert_eq!(row.description, "Ứng dụng bị treo khi mở cài đặt.");
    assert_eq!(row.app_version, env!("CARGO_PKG_VERSION"));
    assert!(!row.os_info.is_empty());
    assert_eq!(row.created_at, res.submitted_at);
}

#[tokio::test]
async fn enforces_hourly_rate_limit_fail_closed() {
    let dir = tempdir().unwrap();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, false));

    for i in 0..10 {
        bug_report_submit_core(
            &state,
            format!("Bug report #{i}"),
            "Detailed reproduction steps for this issue.".into(),
        )
        .await
        .expect("first 10 reports should succeed");
    }

    let err = bug_report_submit_core(
        &state,
        "Bug report #10".into(),
        "Detailed reproduction steps for this issue.".into(),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, "RATE_LIMITED");

    let store = state.supabase.local_store.lock().unwrap();
    assert_eq!(store.bug_reports.len(), 10);
}

#[tokio::test]
async fn errors_never_leak_tokens_or_report_body() {
    let dir = tempdir().unwrap();
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), SupabaseClient::new_local());
    let uid = Uuid::new_v4();
    *state.session.lock().unwrap() = Some(make_test_session(uid, false));

    let secret_body = "x".repeat(4001);
    let err_val = bug_report_submit_core(&state, "Valid title".into(), secret_body.clone())
        .await
        .unwrap_err();
    assert!(!err_val.message.contains("super-secret-access-token"));
    assert!(!err_val.message.contains(&secret_body));

    for i in 0..10 {
        bug_report_submit_core(
            &state,
            format!("Rate limit test {i}"),
            "Valid description for rate limit testing.".into(),
        )
        .await
        .unwrap();
    }

    let sensitive_title = "SENSITIVE_TITLE_999";
    let sensitive_desc = "SENSITIVE_DESCRIPTION_999";
    let err_rate = bug_report_submit_core(&state, sensitive_title.into(), sensitive_desc.into())
        .await
        .unwrap_err();
    assert!(!err_rate.message.contains("super-secret-access-token"));
    assert!(!err_rate.message.contains(sensitive_title));
    assert!(!err_rate.message.contains(sensitive_desc));
}

#[test]
fn classify_bug_report_response_distinguishes_rate_limit_from_generic_forbidden() {
    use private_talk_lib::supabase::postgrest::bug_reports::classify_bug_report_response;
    use private_talk_lib::supabase::SupabaseError;
    use reqwest::StatusCode;

    assert!(matches!(
        classify_bug_report_response(StatusCode::CREATED, ""),
        Ok(())
    ));
    assert!(matches!(
        classify_bug_report_response(StatusCode::FORBIDDEN, r#"{"message":"BUG_REPORT_RATE_LIMITED"}"#),
        Err(SupabaseError::Forbidden("BUG_REPORT_RATE_LIMITED"))
    ));
    assert!(matches!(
        classify_bug_report_response(StatusCode::FORBIDDEN, r#"{"code":"42501","message":"new row violates row-level security policy"}"#),
        Err(SupabaseError::Forbidden("permission denied"))
    ));
    assert!(matches!(
        classify_bug_report_response(StatusCode::UNAUTHORIZED, "JWT expired"),
        Err(SupabaseError::AuthRejected(_))
    ));
    assert!(matches!(
        classify_bug_report_response(StatusCode::INTERNAL_SERVER_ERROR, "oops"),
        Err(SupabaseError::InvalidResponse)
    ));
}
