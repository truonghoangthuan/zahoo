pub mod commands;
pub use zahoo_crypto as crypto;
pub mod platform;
pub mod state;
pub mod supabase;
pub mod updater;

use tauri::{
    http::{header, Response, StatusCode},
    Emitter, Manager,
};
use tracing_subscriber::EnvFilter;
use uuid::Uuid;

use crate::commands::AppState;

/// Initializes zero-leakage tracing (logs metadata/events without secret or message payloads).
pub fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .try_init();
}

pub fn parse_media_uri_path(uri_path: &str) -> Result<(Uuid, Uuid), StatusCode> {
    let trimmed = uri_path.trim_start_matches('/');
    let mut parts = trimmed.split('/');
    let conv_part = parts.next().unwrap_or("");
    let msg_part = parts.next().unwrap_or("");
    match (Uuid::parse_str(conv_part), Uuid::parse_str(msg_part)) {
        (Ok(c), Ok(m)) => Ok((c, m)),
        _ => Err(StatusCode::BAD_REQUEST),
    }
}

pub fn parse_avatar_uri_path(uri_path: &str) -> Result<String, StatusCode> {
    let trimmed = uri_path.trim_start_matches('/');
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.len() == 3 && parts[0] == "avatar" {
        let candidate = format!("{}/{}", parts[1], parts[2]);
        let (uid, filename) =
            commands::validate_avatar_object_path(&candidate).ok_or(StatusCode::BAD_REQUEST)?;
        return Ok(format!("{uid}/{filename}"));
    }
    if parts.len() == 4 && parts[0] == "avatar" && parts[1] == "groups" {
        let candidate = format!("groups/{}/{}", parts[2], parts[3]);
        let (cid, filename) = commands::validate_group_avatar_object_path(&candidate)
            .ok_or(StatusCode::BAD_REQUEST)?;
        return Ok(format!("groups/{cid}/{filename}"));
    }
    Err(StatusCode::BAD_REQUEST)
}

fn is_avatar_uri_path(uri_path: &str) -> bool {
    let trimmed = uri_path.trim_start_matches('/');
    trimmed == "avatar" || trimmed.starts_with("avatar/")
}

pub fn parse_bg_uri_path(uri_path: &str) -> Result<(Uuid, Uuid), StatusCode> {
    let trimmed = uri_path.trim_start_matches('/');
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.len() != 3 || parts[0] != "bg" {
        return Err(StatusCode::BAD_REQUEST);
    }
    match (Uuid::parse_str(parts[1]), Uuid::parse_str(parts[2])) {
        (Ok(c), Ok(b)) => Ok((c, b)),
        _ => Err(StatusCode::BAD_REQUEST),
    }
}

fn is_bg_uri_path(uri_path: &str) -> bool {
    let trimmed = uri_path.trim_start_matches('/');
    trimmed == "bg" || trimmed.starts_with("bg/")
}

pub fn parse_phone_drop_uri_path(uri_path: &str) -> Result<(Uuid, Uuid), StatusCode> {
    let trimmed = uri_path.trim_start_matches('/');
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.len() != 3 || parts[0] != "phone-drop" {
        return Err(StatusCode::BAD_REQUEST);
    }
    match (Uuid::parse_str(parts[1]), Uuid::parse_str(parts[2])) {
        (Ok(c), Ok(i)) => Ok((c, i)),
        _ => Err(StatusCode::BAD_REQUEST),
    }
}

fn is_phone_drop_uri_path(uri_path: &str) -> bool {
    let trimmed = uri_path.trim_start_matches('/');
    trimmed == "phone-drop" || trimmed.starts_with("phone-drop/")
}

pub enum MediaProtocolSync {
    Ready(Response<Vec<u8>>),
    FetchAvatar(String),
    FetchBackground(Uuid, Uuid),
    FetchMedia(Uuid, Uuid),
    FetchPhoneDrop(Uuid, Uuid),
}

fn empty_status_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "no-store")
        .body(Vec::new())
        .expect("valid response")
}

/// Parses a single RFC 9110 `Range` byte specifier (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
fn parse_single_byte_range(
    header_val: &str,
    total_len: usize,
) -> Result<(usize, usize), StatusCode> {
    if total_len == 0 {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    let trimmed = header_val.trim();
    let Some(prefix) = trimmed.get(..6) else {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    };
    if !prefix.eq_ignore_ascii_case("bytes=") {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    let spec = trimmed[6..].trim();
    if spec.is_empty() || spec.contains(',') {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    let Some((start_s, end_s)) = spec.split_once('-') else {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    };
    let start_s = start_s.trim();
    let end_s = end_s.trim();
    if start_s.is_empty() {
        let suffix: usize = end_s
            .parse()
            .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?;
        if suffix == 0 {
            return Err(StatusCode::RANGE_NOT_SATISFIABLE);
        }
        let take = suffix.min(total_len);
        return Ok((total_len - take, total_len - 1));
    }
    let start: usize = start_s
        .parse()
        .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?;
    if start >= total_len {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        let parsed_end: usize = end_s
            .parse()
            .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?;
        if parsed_end < start {
            return Err(StatusCode::RANGE_NOT_SATISFIABLE);
        }
        parsed_end.min(total_len - 1)
    };
    Ok((start, end))
}

/// Builds a fail-closed HTTP `200`/`206`/`416`/`403` media response, checking session unlock immediately before responding.
pub fn build_media_bytes_response(
    state: &AppState,
    mime_type: &str,
    bytes: &[u8],
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    if !state.is_session_unlocked() {
        return empty_status_response(StatusCode::FORBIDDEN);
    }
    if !commands::messages::is_inline_media_mime(mime_type) {
        return empty_status_response(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    let total_len = bytes.len();
    if let Some(rh) = range_header {
        match parse_single_byte_range(rh, total_len) {
            Ok((start, end)) => {
                let slice_len = end - start + 1;
                return Response::builder()
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header(header::CONTENT_TYPE, mime_type)
                    .header(header::CACHE_CONTROL, "no-store")
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(
                        header::CONTENT_RANGE,
                        format!("bytes {start}-{end}/{total_len}"),
                    )
                    .header(header::CONTENT_LENGTH, slice_len.to_string())
                    .body(bytes[start..=end].to_vec())
                    .expect("valid response");
            }
            Err(status) => {
                return Response::builder()
                    .status(status)
                    .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                    .header(header::CACHE_CONTROL, "no-store")
                    .body(Vec::new())
                    .expect("valid response");
            }
        }
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime_type)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, total_len.to_string())
        .body(bytes.to_vec())
        .expect("valid response")
}

/// Shared synchronous session-gating, URI validation, MIME allowlist, and RAM cache lookup
/// used by both `privatetalk-media://` runtime protocol and tests.
pub fn resolve_media_protocol_with_range_sync(
    state: &AppState,
    uri_path: &str,
    range_header: Option<&str>,
) -> MediaProtocolSync {
    if !state.is_session_unlocked() {
        return MediaProtocolSync::Ready(empty_status_response(StatusCode::FORBIDDEN));
    }

    if is_avatar_uri_path(uri_path) {
        let avatar_key = match parse_avatar_uri_path(uri_path) {
            Ok(k) => k,
            Err(status) => return MediaProtocolSync::Ready(empty_status_response(status)),
        };
        return match state.avatar_cache.get(&avatar_key) {
            Some(entry) => {
                if !state.is_session_unlocked() {
                    return MediaProtocolSync::Ready(empty_status_response(StatusCode::FORBIDDEN));
                }
                MediaProtocolSync::Ready(
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, entry.mime_type)
                        .header(header::CACHE_CONTROL, "no-store")
                        .body(entry.bytes.to_vec())
                        .expect("valid response"),
                )
            }
            None => MediaProtocolSync::FetchAvatar(avatar_key),
        };
    }

    if is_bg_uri_path(uri_path) {
        let (conv_id, bg_id) = match parse_bg_uri_path(uri_path) {
            Ok(ids) => ids,
            Err(status) => return MediaProtocolSync::Ready(empty_status_response(status)),
        };
        return match state.media_cache.get(conv_id, bg_id) {
            Some(entry) => MediaProtocolSync::Ready(build_media_bytes_response(
                state,
                &entry.mime_type,
                &entry.bytes,
                range_header,
            )),
            None => MediaProtocolSync::FetchBackground(conv_id, bg_id),
        };
    }

    if is_phone_drop_uri_path(uri_path) {
        let (channel_id, item_id) = match parse_phone_drop_uri_path(uri_path) {
            Ok(ids) => ids,
            Err(status) => return MediaProtocolSync::Ready(empty_status_response(status)),
        };
        let active_channel_matches = {
            let guard = state.session.lock().expect("session lock");
            guard
                .as_ref()
                .filter(|s| !s.is_locked)
                .and_then(|s| s.phone_drop_pairing.as_ref())
                .is_some_and(|p| p.channel_id == channel_id)
        };
        if !active_channel_matches {
            return MediaProtocolSync::Ready(empty_status_response(StatusCode::NOT_FOUND));
        }
        return match state.media_cache.get(channel_id, item_id) {
            Some(entry) => {
                if entry.expires_at.is_some_and(|exp| exp <= chrono::Utc::now()) {
                    state.media_cache.remove(channel_id, item_id);
                    return MediaProtocolSync::Ready(empty_status_response(StatusCode::NOT_FOUND));
                }
                MediaProtocolSync::Ready(build_media_bytes_response(
                    state,
                    &entry.mime_type,
                    &entry.bytes,
                    range_header,
                ))
            }
            None => MediaProtocolSync::FetchPhoneDrop(channel_id, item_id),
        };
    }

    let (conv_id, msg_id) = match parse_media_uri_path(uri_path) {
        Ok(ids) => ids,
        Err(status) => return MediaProtocolSync::Ready(empty_status_response(status)),
    };

    match state.media_cache.get(conv_id, msg_id) {
        Some(entry) => {
            if entry.expires_at.is_some_and(|exp| exp <= chrono::Utc::now()) {
                state.media_cache.remove(conv_id, msg_id);
                state.media_descriptor_cache.remove(conv_id, msg_id);
                return MediaProtocolSync::Ready(empty_status_response(StatusCode::NOT_FOUND));
            }
            MediaProtocolSync::Ready(build_media_bytes_response(
                state,
                &entry.mime_type,
                &entry.bytes,
                range_header,
            ))
        }
        None => MediaProtocolSync::FetchMedia(conv_id, msg_id),
    }
}

pub fn resolve_media_protocol_sync(state: &AppState, uri_path: &str) -> MediaProtocolSync {
    resolve_media_protocol_with_range_sync(state, uri_path, None)
}

/// Handles `privatetalk-media://localhost/<conversation_id>/<message_id>` and
/// `/avatar/<user_id>/<filename>` synchronously from RAM caches with optional RFC 9110 Range.
pub fn handle_media_protocol_with_range(
    state: &AppState,
    uri_path: &str,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    match resolve_media_protocol_with_range_sync(state, uri_path, range_header) {
        MediaProtocolSync::Ready(resp) => resp,
        MediaProtocolSync::FetchAvatar(_)
        | MediaProtocolSync::FetchBackground(_, _)
        | MediaProtocolSync::FetchMedia(_, _)
        | MediaProtocolSync::FetchPhoneDrop(_, _) => {
            empty_status_response(StatusCode::NOT_FOUND)
        }
    }
}

/// Handles `privatetalk-media://localhost/<conversation_id>/<message_id>` and
/// `/avatar/<user_id>/<filename>` synchronously from RAM caches.
pub fn handle_media_protocol(state: &AppState, uri_path: &str) -> Response<Vec<u8>> {
    handle_media_protocol_with_range(state, uri_path, None)
}

pub fn trigger_os_auto_lock<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let state = app.state::<AppState>();
    let lock_enabled = state
        .preferences
        .lock()
        .expect("preferences mutex")
        .lock_on_windows_lock;
    if !lock_enabled {
        return;
    }
    if !commands::auth::seal_session_keys_immediately(&state) {
        return;
    }
    platform::taskbar::update_taskbar_unread_badge(app, 0);
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = app_handle.state::<AppState>();
        if let Ok(dto) = commands::auth::auth_lock_session_core(&st).await {
            let _ = app_handle.emit("session:locked", &dto);
        }
    });
}

pub fn run() {
    init_tracing();

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::from_env())
        .setup(|app| {
            platform::taskbar::apply_main_window_icons(app.handle());
            let launch_at_startup = app
                .state::<AppState>()
                .preferences
                .lock()
                .expect("preferences mutex")
                .launch_at_startup;
            let _ = platform::startup::migrate_legacy_startup_entry(launch_at_startup, None);
            if let Some(window) = app.get_webview_window("main") {
                platform::window::apply_window_frame_attributes(&window, true);
                if !platform::startup::should_start_minimized(std::env::args()) {
                    let _ = window.show();
                    let _ = window.set_focus();
                    platform::taskbar::reapply_taskbar_unread_badge(app.handle());
                }
            }
            let _ = platform::tray::setup_system_tray(app.handle());
            platform::window::register_session_lock_listener(app.handle());
            let idle_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut interval = tokio::time::interval(std::time::Duration::from_secs(2));
                let mut last_active_touch = std::time::Instant::now()
                    .checked_sub(std::time::Duration::from_secs(90))
                    .unwrap_or_else(std::time::Instant::now);
                let mut last_expiry_sweep = std::time::Instant::now()
                    .checked_sub(std::time::Duration::from_secs(30))
                    .unwrap_or_else(std::time::Instant::now);
                loop {
                    interval.tick().await;
                    let st = idle_app.state::<AppState>();
                    let timeout_minutes = st
                        .preferences
                        .lock()
                        .expect("preferences mutex")
                        .idle_lock_minutes;
                    let is_unlocked = st.unlocked_user_id();
                    if let Some(uid) = is_unlocked {
                        let now = chrono::Utc::now();
                        if matches!(
                            commands::reconcile_expired_timed_mutes(&st, uid, now).await,
                            Ok(true)
                        ) {
                            if let Ok(sess) = st.active_session() {
                                commands::emit_conversation_organization_updated(&idle_app, &sess);
                            }
                            commands::refresh_taskbar_badge(&idle_app, &st).await;
                        }
                        if matches!(
                            commands::realtime::reconcile_expired_status(&st, uid, now).await,
                            Ok(true)
                        ) {
                            commands::realtime::emit_presence_changed(&idle_app, &st);
                        }
                        let local_expired =
                            commands::realtime::evict_local_expired_caches(&st, uid, now).await;
                        if !local_expired.is_empty()
                            || last_expiry_sweep.elapsed() >= std::time::Duration::from_secs(30)
                        {
                            last_expiry_sweep = std::time::Instant::now();
                            if let Ok(grouped) =
                                commands::realtime::reconcile_expired_messages_core(&st, None).await
                            {
                                if !grouped.is_empty() {
                                    commands::realtime::emit_messages_expired(&idle_app, &grouped);
                                    commands::refresh_taskbar_badge(&idle_app, &st).await;
                                }
                            }
                        }
                        let share_last = st
                            .preferences
                            .lock()
                            .expect("preferences mutex")
                            .share_last_active;
                        if share_last && last_active_touch.elapsed() >= std::time::Duration::from_secs(90) {
                            if let Ok(sess) = st.active_session() {
                                last_active_touch = std::time::Instant::now();
                                let _ = st
                                    .supabase
                                    .rpc_touch_last_active(&sess.supabase_access_token, sess.user_id)
                                    .await;
                            }
                        }
                    }
                    let idle_ms = platform::window::system_idle_duration_ms();
                    if platform::window::should_idle_lock(idle_ms, timeout_minutes, is_unlocked.is_some()) {
                        if commands::auth::seal_session_keys_immediately(&st) {
                            platform::taskbar::update_taskbar_unread_badge(&idle_app, 0);
                            if let Ok(dto) = commands::auth::auth_lock_session_core(&st).await {
                                let _ = idle_app.emit("session:locked", &dto);
                            }
                        }
                    }
                }
            });
            let app_handle = app.handle().clone();
            use tauri_plugin_notification::NotificationExt;
            let _ = app.notification().on_action(move |action| {
                let Some(notif) = action.notification() else {
                    return;
                };
                let toast_id = notif.id();
                let state = app_handle.state::<AppState>();
                let conv_id = state
                    .toast_conversations
                    .lock()
                    .expect("toast map mutex")
                    .get(&toast_id)
                    .copied();
                if let Some(window) = app_handle.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                    platform::taskbar::reapply_taskbar_unread_badge(&app_handle);
                }
                if let Some(cid) = conv_id {
                    let _ = app_handle.emit(
                        "notification:open_conversation",
                        serde_json::json!({ "conversation_id": cid.to_string() }),
                    );
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Focused(focused) => {
                if *focused {
                    let _ = window.request_user_attention(None);
                }
                let _ = window.emit(
                    "window:focus_changed",
                    serde_json::json!({ "focused": focused }),
                );
            }
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let state = window.state::<AppState>();
                let quitting = state.quitting.load(std::sync::atomic::Ordering::SeqCst);
                let close_to_tray = state
                    .preferences
                    .lock()
                    .expect("preferences mutex")
                    .close_to_tray;
                if !quitting && close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            _ => {}
        })
        .register_asynchronous_uri_scheme_protocol("privatetalk-media", |ctx, request, responder| {
            let app_handle = ctx.app_handle().clone();
            let state = app_handle.state::<AppState>();
            let range_header = request
                .headers()
                .get(header::RANGE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            match resolve_media_protocol_with_range_sync(
                &state,
                request.uri().path(),
                range_header.as_deref(),
            ) {
                MediaProtocolSync::Ready(resp) => responder.respond(resp),
                MediaProtocolSync::FetchAvatar(avatar_key) => {
                    tauri::async_runtime::spawn(async move {
                        let state = app_handle.state::<AppState>();
                        let resp = match commands::load_verified_avatar_bytes(&state, &avatar_key).await {
                            Ok(entry) if !state.is_session_unlocked() => {
                                let _ = entry;
                                empty_status_response(StatusCode::FORBIDDEN)
                            }
                            Ok(entry) => Response::builder()
                                .status(StatusCode::OK)
                                .header(header::CONTENT_TYPE, entry.mime_type)
                                .header(header::CACHE_CONTROL, "no-store")
                                .body(entry.bytes.to_vec())
                                .expect("valid response"),
                            Err(_) if !state.is_session_unlocked() => {
                                empty_status_response(StatusCode::FORBIDDEN)
                            }
                            Err(_) => empty_status_response(StatusCode::NOT_FOUND),
                        };
                        responder.respond(resp);
                    });
                }
                MediaProtocolSync::FetchBackground(conv_id, bg_id) => {
                    tauri::async_runtime::spawn(async move {
                        let state = app_handle.state::<AppState>();
                        let resp = match commands::conversations::load_verified_background_bytes(
                            &state, conv_id, bg_id,
                        )
                        .await
                        {
                            Ok(entry) => build_media_bytes_response(
                                &state,
                                &entry.mime_type,
                                &entry.bytes,
                                range_header.as_deref(),
                            ),
                            Err(_) if !state.is_session_unlocked() => {
                                empty_status_response(StatusCode::FORBIDDEN)
                            }
                            Err(_) => empty_status_response(StatusCode::NOT_FOUND),
                        };
                        responder.respond(resp);
                    });
                }
                MediaProtocolSync::FetchMedia(conv_id, msg_id) => {
                    tauri::async_runtime::spawn(async move {
                        let state = app_handle.state::<AppState>();
                        let resp = match commands::messages::load_verified_media_bytes(&state, conv_id, msg_id).await {
                            Ok((entry, _)) => build_media_bytes_response(
                                &state,
                                &entry.mime_type,
                                &entry.bytes,
                                range_header.as_deref(),
                            ),
                            Err(_) if !state.is_session_unlocked() => {
                                empty_status_response(StatusCode::FORBIDDEN)
                            }
                            Err(_) => empty_status_response(StatusCode::NOT_FOUND),
                        };
                        responder.respond(resp);
                    });
                }
                MediaProtocolSync::FetchPhoneDrop(channel_id, item_id) => {
                    tauri::async_runtime::spawn(async move {
                        let state = app_handle.state::<AppState>();
                        let resp = match commands::phone_drop::load_verified_phone_drop_image_bytes(
                            &state,
                            channel_id,
                            item_id,
                        )
                        .await
                        {
                            Ok((entry, _)) if !state.is_session_unlocked() => {
                                let _ = entry;
                                empty_status_response(StatusCode::FORBIDDEN)
                            }
                            Ok((entry, _)) => build_media_bytes_response(
                                &state,
                                &entry.mime_type,
                                &entry.bytes,
                                range_header.as_deref(),
                            ),
                            Err(_) if !state.is_session_unlocked() => {
                                empty_status_response(StatusCode::FORBIDDEN)
                            }
                            Err(_) => empty_status_response(StatusCode::NOT_FOUND),
                        };
                        responder.respond(resp);
                    });
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::auth::auth_register,
            commands::auth::auth_login,
            commands::auth::auth_restore_session,
            commands::auth::auth_lock_session,
            commands::auth::auth_unlock_session,
            commands::auth::auth_logout,
            commands::auth::auth_change_password,
            commands::auth::auth_recovery_key_status,
            commands::auth::auth_generate_recovery_key,
            commands::auth::auth_recover_account,
            commands::auth::avatar_preview_file,
            commands::auth::profile_update,
            commands::preferences_get,
            commands::preferences_update,
            commands::conversation_quick_emoji_set,
            commands::quick_reactions_set,
            commands::window_set_theme,
            commands::open_external_url,
            commands::contacts::contact_add_by_username,
            commands::contacts::contact_list,
            commands::contacts::contact_list_requests,
            commands::contacts::contact_respond_request,
            commands::contacts::contact_cancel_request,
            commands::contacts::contact_remove,
            commands::contacts::contact_block,
            commands::contacts::contact_unblock,
            commands::contacts::contact_nickname_set,
            commands::conversations::conversation_list,
            commands::conversations::conversation_open_note_to_self,
            commands::conversations::conversation_start_direct,
            commands::conversations::conversation_create_group,
            commands::conversations::conversation_update_group_avatar,
            commands::conversations::conversation_update_group_topic,
            commands::conversations::conversation_rename_group,
            commands::conversations::conversation_add_group_member,
            commands::conversations::conversation_remove_group_member,
            commands::conversations::conversation_leave_group,
            commands::conversations::conversation_mark_all_read,
            commands::conversations::conversation_set_disappearing_timer,
            commands::conversations::conversation_set_background,
            commands::messages::message_load_initial,
            commands::messages::message_list,
            commands::messages::message_list_around,
            commands::messages::search_messages,
            commands::messages::conversation_list_shared_items,
            commands::messages::conversation_leaderboard,
            commands::messages::bookmark_toggle,
            commands::messages::bookmark_list,
            commands::messages::message_forward,
            commands::messages::link_preview_fetch,
            commands::messages::message_send,
            commands::messages::message_edit,
            commands::messages::message_remove,
            commands::messages::message_remove_batch,
            commands::messages::message_pin,
            commands::messages::message_unpin,
            commands::messages::message_list_pinned,
            commands::messages::message_toggle_reaction,
            commands::messages::poll_create,
            commands::messages::poll_vote,
            commands::messages::poll_close,
            commands::messages::message_mark_seen,
            commands::messages::message_save_attachment,
            commands::messages::attachment_stage_preview,
            commands::messages::attachment_stage_pasted_bytes,
            commands::messages::attachment_discard_staged_paste,
            commands::messages::message_copy_image,
            commands::messages::typing_set_status,
            commands::messages::realtime_set_active_conversation,
            commands::realtime::presence_set_status,
            commands::outbox::outbox_list,
            commands::outbox::outbox_enqueue,
            commands::outbox::outbox_enqueue_batch,
            commands::outbox::outbox_flush,
            commands::outbox::outbox_retry,
            commands::outbox::outbox_cancel,
            commands::updater::update_get_status,
            commands::updater::update_check,
            commands::updater::update_install,
            commands::phone_drop::phone_drop_status,
            commands::phone_drop::phone_drop_pair_create,
            commands::phone_drop::phone_drop_unpair,
            commands::phone_drop::phone_drop_list_items,
            commands::phone_drop::phone_drop_send_text,
            commands::phone_drop::phone_drop_send_image,
            commands::phone_drop::phone_drop_delete_item,
            commands::phone_drop::phone_drop_copy_image,
            commands::phone_drop::phone_drop_save_image,
            commands::bug_reports::bug_report_submit,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Zahoo application");
}
