use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use tauri::{AppHandle, Emitter, Manager, Runtime};
use uuid::Uuid;

use crate::platform::dpapi::{AvailabilityStatus, ConversationAlertMode, DpapiProtectedSession};
use crate::platform::notifications::{
    dispatch_message_notification, play_notification_sound_native,
};
use crate::platform::preferences::NotificationPrivacyMode;

use super::{
    conversations, messages, outbox, schedule_taskbar_badge_refresh,
    should_notify_for_message, AppError, AppState, PresenceInfoDto,
};

async fn prune_bookmarks_for_messages(state: &AppState, user_id: Uuid, expired_ids: &[(Uuid, Uuid)]) {
    if expired_ids.is_empty() {
        return;
    }
    let id_set: std::collections::HashSet<Uuid> = expired_ids.iter().map(|(_, mid)| *mid).collect();
    let has_match = state
        .active_session()
        .map(|s| s.user_id == user_id && s.saved_bookmarks.iter().any(|b| id_set.contains(&b.message_id)))
        .unwrap_or(false);
    if !has_match {
        return;
    }
    let _ = state
        .mutate_session_if_dirty(user_id, move |cur| {
            let before = cur.saved_bookmarks.len();
            cur.saved_bookmarks.retain(|b| !id_set.contains(&b.message_id));
            cur.saved_bookmarks.len() != before
        })
        .await;
}

pub async fn evict_local_expired_caches(
    state: &AppState,
    user_id: Uuid,
    now: chrono::DateTime<chrono::Utc>,
) -> Vec<(Uuid, Uuid)> {
    let mut pairs = state.media_cache.evict_expired(now);
    for pair in state.media_descriptor_cache.evict_expired(now) {
        if !pairs.contains(&pair) {
            pairs.push(pair);
        }
    }
    for pair in state.search_index.evict_expired(now) {
        if !pairs.contains(&pair) {
            pairs.push(pair);
        }
    }
    let expired_bm_ids: Vec<(Uuid, Uuid)> = state
        .inspect_session(|s| {
            s.saved_bookmarks
                .iter()
                .filter(|b| b.expires_at.is_some_and(|exp| exp <= now))
                .map(|b| (b.conversation_id, b.message_id))
                .collect()
        })
        .unwrap_or_default();
    for pair in expired_bm_ids {
        if !pairs.contains(&pair) {
            pairs.push(pair);
        }
    }
    prune_bookmarks_for_messages(state, user_id, &pairs).await;
    state.conversation_summary_cache.evict_expired(now, &pairs);
    pairs
}

pub async fn reconcile_expired_messages_core(
    state: &AppState,
    conversation_id: Option<Uuid>,
) -> Result<Vec<(Uuid, Vec<Uuid>)>, AppError> {
    let sess = state.ensure_active_session().await?;
    let now = chrono::Utc::now();
    let mut all_pairs = evict_local_expired_caches(state, sess.user_id, now).await;

    let purged = state
        .supabase
        .rpc_purge_expired_messages(&sess.supabase_access_token, sess.user_id, conversation_id)
        .await?;

    let purged_pairs: Vec<(Uuid, Uuid)> = purged.iter().map(|(mid, cid, _)| (*cid, *mid)).collect();
    for (mid, cid, media_object_path) in &purged {
        state.media_cache.remove(*cid, *mid);
        state.media_descriptor_cache.remove(*cid, *mid);
        state.search_index.remove_message(*cid, *mid);
        if let Some(ref obj_path) = media_object_path {
            if crate::supabase::storage::is_canonical_message_media_path(*cid, *mid, obj_path) {
                let _ = state
                    .supabase
                    .delete_storage_object(&sess.supabase_access_token, "chat-media", obj_path)
                    .await;
            }
        }
        if !all_pairs.contains(&(*cid, *mid)) {
            all_pairs.push((*cid, *mid));
        }
    }
    prune_bookmarks_for_messages(state, sess.user_id, &purged_pairs).await;
    state
        .conversation_summary_cache
        .evict_expired(now, &purged_pairs);

    let mut grouped: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    for (cid, mid) in all_pairs {
        if conversation_id.is_none_or(|filter_cid| filter_cid == cid) {
            grouped.entry(cid).or_default().push(mid);
        }
    }
    Ok(grouped.into_iter().collect())
}

pub fn emit_messages_expired<R: Runtime>(app: &AppHandle<R>, grouped: &[(Uuid, Vec<Uuid>)]) {
    for (cid, message_ids) in grouped {
        if message_ids.is_empty() {
            continue;
        }
        let ids: Vec<String> = message_ids.iter().map(ToString::to_string).collect();
        let _ = app.emit(
            "realtime:messages_expired",
            serde_json::json!({
                "conversation_id": cid.to_string(),
                "message_ids": ids,
            }),
        );
    }
}

pub fn emit_presence_changed<R: Runtime>(app: &AppHandle<R>, state: &AppState) {
    let ids = state.realtime.online_user_ids();
    let presence_by_user = state.realtime.presence_map();
    let last_active_by_user = state.realtime.last_active_map();
    let _ = app.emit(
        "realtime:presence_changed",
        serde_json::json!({
            "online_user_ids": ids,
            "presence_by_user": presence_by_user,
            "last_active_by_user": last_active_by_user,
        }),
    );
}

pub async fn presence_set_status_core(
    state: &AppState,
    availability: AvailabilityStatus,
    status_note: Option<String>,
) -> Result<PresenceInfoDto, AppError> {
    presence_set_status_with_expiry_core(state, availability, status_note, None).await
}

pub async fn presence_set_status_with_expiry_core(
    state: &AppState,
    availability: AvailabilityStatus,
    status_note: Option<String>,
    expires_at: Option<String>,
) -> Result<PresenceInfoDto, AppError> {
    let sess = state.ensure_active_session().await?;
    if availability == AvailabilityStatus::Offline {
        return Err(AppError::new(
            "INVALID_AVAILABILITY",
            "Cannot manually set status to Offline while signed in.",
        ));
    }
    let sanitized_note = match status_note {
        Some(raw) => {
            let cleaned: String = raw
                .chars()
                .filter(|c| !c.is_control())
                .collect::<String>()
                .trim()
                .to_string();
            if cleaned.chars().count() > 60 {
                return Err(AppError::new(
                    "INVALID_STATUS_NOTE",
                    "Status note must be 60 characters or fewer.",
                ));
            }
            if cleaned.is_empty() {
                None
            } else {
                Some(cleaned)
            }
        }
        None => None,
    };

    let mut parsed_expiry = match expires_at.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let dt = chrono::DateTime::parse_from_rfc3339(raw)
                .map_err(|_| {
                    AppError::new("INVALID_STATUS_EXPIRY", "Invalid status expiration timestamp.")
                })?
                .with_timezone(&chrono::Utc);
            if dt <= chrono::Utc::now() {
                return Err(AppError::new(
                    "INVALID_STATUS_EXPIRY",
                    "Status expiration must be in the future.",
                ));
            }
            Some(dt)
        }
        None => None,
    };

    if availability == AvailabilityStatus::Available && sanitized_note.is_none() {
        parsed_expiry = None;
    }

    let note_for_session = sanitized_note.clone();
    state
        .mutate_session_if_dirty(sess.user_id, move |cur| {
            if cur.my_availability == availability
                && cur.my_status_note == note_for_session
                && cur.my_status_expires_at == parsed_expiry
            {
                return false;
            }
            cur.my_availability = availability;
            cur.my_status_note = note_for_session;
            cur.my_status_expires_at = parsed_expiry;
            true
        })
        .await?;

    state
        .realtime
        .set_local_presence(sess.user_id, availability, sanitized_note.clone());
    super::user_state_sync::project_push_dnd(state, sess.user_id, availability, parsed_expiry).await;

    Ok(PresenceInfoDto {
        availability,
        status_note: sanitized_note,
        status_expires_at: parsed_expiry,
        last_active_at: None,
    })
}

pub async fn reconcile_expired_status(
    state: &AppState,
    user_id: Uuid,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<bool, AppError> {
    let has_expired = state
        .inspect_session(|s| s.user_id == user_id && s.my_status_expires_at.is_some_and(|exp| now >= exp))
        .unwrap_or(false);
    if !has_expired {
        return Ok(false);
    }

    let expired = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let expired_ref = std::sync::Arc::clone(&expired);
    state
        .mutate_session_if_dirty(user_id, move |cur| {
            if cur.my_status_expires_at.is_some_and(|exp| now >= exp) {
                cur.my_availability = AvailabilityStatus::Available;
                cur.my_status_note = None;
                cur.my_status_expires_at = None;
                expired_ref.store(true, Ordering::SeqCst);
                true
            } else {
                false
            }
        })
        .await?;

    if expired.load(Ordering::SeqCst) {
        state
            .realtime
            .set_local_presence(user_id, AvailabilityStatus::Available, None);
        super::user_state_sync::project_push_dnd(state, user_id, AvailabilityStatus::Available, None)
            .await;
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub async fn presence_set_status<R: Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    availability: AvailabilityStatus,
    status_note: Option<String>,
    expires_at: Option<String>,
) -> Result<PresenceInfoDto, AppError> {
    let res =
        presence_set_status_with_expiry_core(&state, availability, status_note, expires_at)
            .await?;
    emit_presence_changed(&app, &state);
    Ok(res)
}

pub fn is_recent_self_echo(
    state: &AppState,
    current_user: Uuid,
    sender_opt: Option<Uuid>,
    msg_id_opt: Option<Uuid>,
) -> bool {
    if sender_opt != Some(current_user) {
        return false;
    }
    let Some(mid) = msg_id_opt else {
        return false;
    };
    let mut guard = state.recent_sent_ids.lock().expect("recent_sent_ids");
    if let Some(sent_at) = guard.get(&mid).copied() {
        guard.pop(&mid);
        return sent_at.elapsed() < std::time::Duration::from_secs(15);
    }
    false
}

pub fn should_unarchive_and_notify_message_event(
    is_insert: bool,
    sender_id: Uuid,
    current_user: Uuid,
    is_removed: bool,
) -> bool {
    is_insert && sender_id != current_user && !is_removed
}

pub fn apply_live_message_to_summary_cache_with_digest(
    state: &AppState,
    cid: Uuid,
    current_user: Uuid,
    current_username: &str,
    is_group: bool,
    dto: &crate::commands::dto::MessageDto,
    payload_digest: Option<[u8; 32]>,
    is_insert: bool,
) {
    let Ok(mid) = Uuid::parse_str(&dto.id) else {
        return;
    };
    if crate::commands::messages::is_message_expired(dto.expires_at, chrono::Utc::now()) {
        state
            .conversation_summary_cache
            .remove_unread_attention_id(cid, mid);
        return;
    }
    let sid = Uuid::parse_str(&dto.sender_id).unwrap_or_default();
    let should_update_preview = match state.conversation_summary_cache.get_preview(cid) {
        None => true,
        Some(existing) => {
            is_insert || existing.message_id == mid || dto.created_at > existing.created_at
        }
    };
    if should_update_preview {
        let preview_str = if dto.is_removed {
            "Message removed".to_string()
        } else if dto.status != crate::crypto::aead::DecryptionStatus::Verified {
            "Verification failed — content blocked".to_string()
        } else {
            dto.text
                .as_deref()
                .map(super::spoiler::mask_spoilers)
                .or_else(|| {
                    dto.system_notice
                        .as_ref()
                        .map(messages::system_notice_dto_preview)
                })
                .or_else(|| dto.poll.as_ref().map(|p| format!("Poll: {}", p.question)))
                .or_else(|| {
                    dto.attachment.as_ref().map(|a| {
                        if a.is_spoiler {
                            messages::spoiler_media_label(&a.mime_type).to_string()
                        } else {
                            format!("[{}]", a.file_name)
                        }
                    })
                })
                .unwrap_or_default()
        };

        state.conversation_summary_cache.insert_preview(
            cid,
            crate::state::CachedPreview {
                message_id: mid,
                created_at: dto.created_at,
                edited_at: dto.edited_at,
                is_removed: dto.is_removed,
                preview_text: zeroize::Zeroizing::new(preview_str),
                sender_id: sid,
                expires_at: dto.expires_at,
                payload_digest,
            },
        );
    }

    if dto.is_removed || dto.status != crate::crypto::aead::DecryptionStatus::Verified {
        state
            .conversation_summary_cache
            .remove_unread_attention_id(cid, mid);
        return;
    }

    if is_insert && sid != current_user && dto.system_notice.is_none() {
        let mentions =
            super::message_mentions_user_or_all(dto.text.as_deref(), current_username, is_group)
                || dto
                    .reply_to
                    .as_ref()
                    .is_some_and(|r| r.sender_id == current_user.to_string());
        if mentions {
            state
                .conversation_summary_cache
                .insert_unread_attention_id(cid, mid);
        }
    }
}

pub fn apply_live_message_to_summary_cache(
    state: &AppState,
    cid: Uuid,
    current_user: Uuid,
    current_username: &str,
    is_group: bool,
    dto: &crate::commands::dto::MessageDto,
) {
    apply_live_message_to_summary_cache_with_digest(
        state,
        cid,
        current_user,
        current_username,
        is_group,
        dto,
        None,
        true,
    );
}

async fn handle_realtime_message_change<R: Runtime>(
    app: AppHandle<R>,
    val: serde_json::Value,
    current_user: Uuid,
) {
    let change_type = val
        .pointer("/payload/data/type")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let is_insert = change_type == "INSERT";
    let is_delete = change_type == "DELETE";
    let conv_id_opt = if is_delete {
        val.pointer("/payload/data/old_record/conversation_id")
    } else {
        val.pointer("/payload/data/record/conversation_id")
    }
    .and_then(|v| v.as_str())
    .and_then(|s| Uuid::parse_str(s).ok());
    let sender_opt = val
        .pointer("/payload/data/record/sender_id")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok());
    let msg_id_opt = if is_delete {
        val.pointer("/payload/data/old_record/id")
    } else {
        val.pointer("/payload/data/record/id")
    }
    .and_then(|v| v.as_str())
    .and_then(|s| Uuid::parse_str(s).ok());

    let st = app.state::<AppState>();
    if is_delete {
        if let (Some(cid), Some(mid)) = (conv_id_opt, msg_id_opt) {
            st.media_cache.remove(cid, mid);
            st.media_descriptor_cache.remove(cid, mid);
            st.search_index.remove_message(cid, mid);
            st.conversation_summary_cache.remove_unread_attention_id(cid, mid);
            if st
                .conversation_summary_cache
                .get_preview(cid)
                .is_some_and(|p| p.message_id == mid)
            {
                st.conversation_summary_cache.remove_conversation(cid);
            }
            prune_bookmarks_for_messages(&st, current_user, &[(cid, mid)]).await;
            emit_messages_expired(&app, &[(cid, vec![mid])]);
            let _ = app.emit(
                "realtime:message_deleted",
                serde_json::json!({
                    "message_id": mid.to_string(),
                    "conversation_id": cid.to_string()
                }),
            );
            let _ = app.emit(
                "realtime:pins_changed",
                serde_json::json!({ "conversation_id": cid.to_string() }),
            );
            if let Ok(conv) = conversations::load_conversation_dto(&st, cid).await {
                let _ = app.emit("realtime:conversation_updated", &conv);
            }
        } else if let Some(mid) = msg_id_opt {
            st.media_cache.remove_by_message_id(mid);
            st.media_descriptor_cache.remove_by_message_id(mid);
            st.search_index.remove_by_message_id(mid);
            st.conversation_summary_cache.remove_by_message_id(mid);
            let _ = st
                .mutate_session_if_dirty(current_user, move |cur| {
                    let before = cur.saved_bookmarks.len();
                    cur.saved_bookmarks.retain(|b| b.message_id != mid);
                    cur.saved_bookmarks.len() != before
                })
                .await;
            let _ = app.emit(
                "realtime:message_deleted",
                serde_json::json!({
                    "message_id": mid.to_string(),
                    "conversation_id": serde_json::Value::Null
                }),
            );
        }
        schedule_taskbar_badge_refresh(app.clone());
        return;
    }

    if is_recent_self_echo(&st, current_user, sender_opt, msg_id_opt) {
        return;
    }

    if let Ok(sess) = st.active_session() {
        if sess.is_locked {
            if is_insert {
                if let (Some(cid), Some(sid)) = (conv_id_opt, sender_opt) {
                    let is_focused = app
                        .get_webview_window("main")
                        .and_then(|w| w.is_focused().ok())
                        .unwrap_or(false);
                    let mode = sess
                        .conversation_alert_modes
                        .get(&cid)
                        .copied()
                        .unwrap_or_else(|| {
                            if sess.muted_conversation_ids.contains(&cid) {
                                ConversationAlertMode::Muted
                            } else {
                                ConversationAlertMode::All
                            }
                        });
                    if should_notify_for_message(
                        mode,
                        true,
                        is_focused,
                        sid,
                        current_user,
                        false,
                        sess.my_availability == AvailabilityStatus::Dnd,
                    ) {
                        dispatch_message_notification(
                            &app,
                            cid,
                            "",
                            "",
                            NotificationPrivacyMode::Sealed,
                            true,
                            &st.toast_conversations,
                        );
                        let sound_on = st
                            .preferences
                            .lock()
                            .expect("preferences mutex")
                            .notification_sound_enabled;
                        if sound_on && !play_notification_sound_native() {
                            let _ = app.emit(
                                "notification:play_sound",
                                serde_json::json!({ "conversation_id": cid.to_string() }),
                            );
                        }
                    }
                }
            }
            return;
        }
    }
    schedule_taskbar_badge_refresh(app.clone());

    let (Some(cid), Some(mid), Some(sid)) = (conv_id_opt, msg_id_opt, sender_opt) else {
        return;
    };
    let Ok((dto, payload_digest)) =
        messages::fetch_and_decrypt_single_message_with_digest(&st, cid, mid, is_insert).await
    else {
        return;
    };
    if dto.is_removed || dto.status != crate::crypto::aead::DecryptionStatus::Verified {
        prune_bookmarks_for_messages(&st, current_user, &[(cid, mid)]).await;
    }
    let (mode, is_locked, my_username, is_dnd) = st
        .active_session()
        .map(|s| {
            let m = super::resolve_effective_alert_mode(&s, cid, chrono::Utc::now());
            (
                m,
                s.is_locked,
                s.username.clone(),
                s.my_availability == AvailabilityStatus::Dnd,
            )
        })
        .unwrap_or((ConversationAlertMode::All, false, String::new(), false));
    let meta_is_group = st
        .conversation_summary_cache
        .get_meta(cid)
        .map(|m| m.is_group);
    let is_group = if let Some(ig) = meta_is_group {
        ig
    } else if mode == ConversationAlertMode::MentionsOnly && !is_locked {
        if let Ok(sess) = st.active_session() {
            st.supabase
                .get_conversation_by_id(&sess.supabase_access_token, cid)
                .await
                .map(|c| c.is_group)
                .unwrap_or(false)
        } else {
            false
        }
    } else {
        false
    };
    apply_live_message_to_summary_cache_with_digest(
        &st,
        cid,
        current_user,
        &my_username,
        is_group,
        &dto,
        payload_digest,
        is_insert,
    );
    let _ = app.emit("realtime:message_upsert", &dto);
    if !should_unarchive_and_notify_message_event(is_insert, sid, current_user, dto.is_removed) {
        return;
    }
    if let Ok(s) = st.active_session() {
        let eff_mode = super::resolve_effective_alert_mode(&s, cid, chrono::Utc::now());
        if eff_mode != ConversationAlertMode::Muted && s.archived_conversation_ids.contains(&cid) {
            if let Ok(Some(updated)) = st
                .mutate_session_for_user(current_user, move |cur| {
                    cur.archived_conversation_ids.retain(|id| *id != cid);
                })
                .await
            {
                {
                    let _fg = st.preferences_file_lock.lock().expect("preferences file lock");
                    let mut prefs = st.preferences.lock().expect("preferences mutex");
                    prefs
                        .archived_conversations_by_user
                        .insert(current_user, updated.archived_conversation_ids.clone());
                    let _ = crate::platform::preferences::save_preferences_to_path(
                        &st.preferences_path,
                        &prefs,
                    );
                }
                super::emit_conversation_organization_updated(&app, &updated);
            }
        }
    }
    let is_focused = app
        .get_webview_window("main")
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    if is_focused {
        return;
    }
    let is_mention_or_reply =
        super::message_mentions_user_or_all(dto.text.as_deref(), &my_username, is_group)
            || dto
                .reply_to
                .as_ref()
                .is_some_and(|r| r.sender_id == current_user.to_string());
    if !should_notify_for_message(
        mode,
        is_locked,
        is_focused,
        sid,
        current_user,
        is_mention_or_reply,
        is_dnd,
    ) {
        return;
    }
    let (privacy, sound_on) = {
        let p = st.preferences.lock().expect("preferences mutex");
        (p.notification_privacy, p.notification_sound_enabled)
    };
    let masked_preview = dto.text.as_deref().map(super::spoiler::mask_spoilers);
    let attachment_fallback = dto
        .attachment
        .as_ref()
        .filter(|a| a.is_spoiler)
        .map(|a| messages::spoiler_media_label(&a.mime_type))
        .unwrap_or("Sent an encrypted attachment");
    let preview = masked_preview.as_deref().unwrap_or(attachment_fallback);
    let sender_display = st
        .session
        .lock()
        .ok()
        .and_then(|g| g.as_ref().and_then(|s| s.contact_nicknames.get(&sid).cloned()))
        .unwrap_or_else(|| dto.sender_display_name.clone());
    dispatch_message_notification(
        &app,
        cid,
        &sender_display,
        preview,
        privacy,
        is_locked,
        &st.toast_conversations,
    );
    if sound_on && !play_notification_sound_native() {
        let _ = app.emit(
            "notification:play_sound",
            serde_json::json!({ "conversation_id": cid.to_string() }),
        );
    }
}

async fn handle_realtime_read_change<R: Runtime>(app: AppHandle<R>, val: serde_json::Value) {
    let conv_id_opt = val
        .pointer("/payload/data/record/conversation_id")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok());
    let msg_id_opt = val
        .pointer("/payload/data/record/message_id")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok());
    schedule_taskbar_badge_refresh(app.clone());
    let (Some(cid), Some(mid)) = (conv_id_opt, msg_id_opt) else {
        return;
    };
    let st = app.state::<AppState>();
    st.pending_seen_batch
        .lock()
        .expect("pending_seen_batch")
        .insert((cid, mid));
    if st.seen_batch_scheduled.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::time::sleep(std::time::Duration::from_millis(75)).await;
    st.seen_batch_scheduled.store(false, Ordering::SeqCst);
    let items: Vec<(Uuid, Uuid)> = {
        let mut guard = st.pending_seen_batch.lock().expect("pending_seen_batch");
        guard.drain().collect()
    };
    let mut by_conv: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    for (c, m) in items {
        by_conv.entry(c).or_default().push(m);
    }
    for (c, mids) in by_conv {
        if let Ok(seen_map) = messages::get_seen_receipts_for_messages(&st, c, &mids).await {
            let receipts: Vec<super::dto::ReadReceiptItemPayload> = mids
                .into_iter()
                .map(|m| {
                    let seen_by = seen_map.get(&m).cloned().unwrap_or_default();
                    super::dto::ReadReceiptItemPayload {
                        message_id: m.to_string(),
                        seen_by,
                    }
                })
                .collect();
            let _ = app.emit(
                "realtime:read_receipts_batch",
                super::dto::ReadReceiptsBatchPayload {
                    conversation_id: c.to_string(),
                    receipts,
                },
            );
        }
    }
}

async fn handle_realtime_membership_change<R: Runtime>(
    app: AppHandle<R>,
    val: serde_json::Value,
    current_user: Uuid,
) {
    let table = val
        .pointer("/payload/data/table")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let change_type = val
        .pointer("/payload/data/type")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let is_delete = change_type == "DELETE";
    let conv_id_opt = if is_delete {
        val.pointer("/payload/data/old_record/conversation_id")
            .or_else(|| val.pointer("/payload/data/old_record/id"))
    } else {
        val.pointer("/payload/data/record/conversation_id")
            .or_else(|| val.pointer("/payload/data/record/id"))
    }
    .and_then(|v| v.as_str())
    .and_then(|s| Uuid::parse_str(s).ok());
    let old_user_opt = val
        .pointer("/payload/data/old_record/user_id")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok());
    let removed_self = is_delete
        && (table == "conversations"
            || (table == "conversation_members" && old_user_opt == Some(current_user)));
    let Some(cid) = conv_id_opt else {
        return;
    };
    let st = app.state::<AppState>();
    if removed_self {
        let outbox_changed =
            conversations::purge_local_conversation_state(&st, current_user, cid)
                .await
                .unwrap_or(false);
        if outbox_changed {
            super::outbox::emit_current_outbox_updated(&app, &st);
        }
        let _ = app.emit(
            "realtime:conversation_removed",
            serde_json::json!({ "conversation_id": cid.to_string() }),
        );
        super::refresh_taskbar_badge(&app, &st).await;
    } else {
        st.conversation_summary_cache.remove_conversation(cid);
        if let Ok(conv) = conversations::load_conversation_dto(&st, cid).await {
            let _ = app.emit("realtime:conversation_updated", &conv);
        }
    }
}

pub async fn sync_and_emit_user_state<R: Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    user_id: Uuid,
) {
    if super::user_state_sync::sync_user_state_now(state, user_id)
        .await
        .is_err()
    {
        return;
    }
    if let Ok(sess) = state.active_session() {
        if sess.user_id == user_id && !sess.is_locked {
            super::emit_conversation_organization_updated(app, &sess);
            let nicknames: HashMap<String, String> = sess
                .contact_nicknames
                .iter()
                .map(|(k, v)| (k.to_string(), v.clone()))
                .collect();
            let _ = app.emit(
                "preferences:contact_nicknames_updated",
                serde_json::json!({ "contact_nicknames": nicknames }),
            );
            let emoji_dto = super::EmojiPreferencesDto {
                quick_send_emojis: sess
                    .quick_send_emojis
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.clone()))
                    .collect(),
                quick_reaction_emojis: sess.quick_reaction_emojis.clone(),
            };
            let _ = app.emit("preferences:emoji_preferences_updated", &emoji_dto);
            schedule_taskbar_badge_refresh(app.clone());
        }
    }
}

async fn handle_realtime_user_state_change<R: Runtime>(
    app: AppHandle<R>,
    val: serde_json::Value,
    current_user: Uuid,
) {
    let st = app.state::<AppState>();
    let remote_version = val
        .pointer("/payload/data/record/version")
        .and_then(|v| v.as_u64());
    if let Ok(sess) = st.active_session() {
        if sess.user_id != current_user || sess.is_locked {
            return;
        }
        if remote_version == Some(sess.synced_state_version) {
            return;
        }
    } else {
        return;
    }
    sync_and_emit_user_state(&app, &st, current_user).await;
}

async fn handle_realtime_phone_drop_change<R: Runtime>(
    app: AppHandle<R>,
    val: serde_json::Value,
) {
    let table = val
        .pointer("/payload/data/table")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let change_type = val
        .pointer("/payload/data/type")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let st = app.state::<AppState>();
    match (table, change_type) {
        ("phone_drop_items", "INSERT") => {
            if let Some(item_id) = val
                .pointer("/payload/data/record/id")
                .and_then(|v| v.as_str())
                .and_then(|s| Uuid::parse_str(s).ok())
            {
                if !st.is_session_unlocked() {
                    return;
                }
                if let Ok(Some(dto)) =
                    super::phone_drop::decrypt_phone_drop_item_by_id_core(&st, item_id).await
                {
                    let _ = app.emit("phone_drop:item_added", &dto);
                }
            }
        }
        ("phone_drop_items", "DELETE") => {
            if let Some(item_id) = val
                .pointer("/payload/data/old_record/id")
                .and_then(|v| v.as_str())
                .and_then(|s| Uuid::parse_str(s).ok())
            {
                st.media_cache.remove_by_message_id(item_id);
                let _ = app.emit(
                    "phone_drop:item_deleted",
                    serde_json::json!({ "id": item_id.to_string() }),
                );
            }
        }
        ("phone_drop_channels", "DELETE") => {
            let deleted_id = val
                .pointer("/payload/data/old_record/id")
                .and_then(|v| v.as_str())
                .and_then(|s| Uuid::parse_str(s).ok());
            if let Ok(true) =
                super::phone_drop::clear_stale_phone_drop_pairing_core(&st, deleted_id).await
            {
                let _ = app.emit("phone_drop:unpaired", serde_json::json!({}));
            }
        }
        _ => {}
    }
}

pub fn connect_realtime_for_session<R: Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    sess: &DpapiProtectedSession,
) {
    let share_last = state
        .preferences
        .lock()
        .expect("preferences mutex")
        .share_last_active;
    state
        .realtime
        .set_share_last_active(sess.user_id, share_last);
    state.realtime.set_local_presence(
        sess.user_id,
        sess.my_availability,
        sess.my_status_note.clone(),
    );
    state.realtime.set_locked_away(sess.user_id, sess.is_locked);
    if let Some(cfg) = state.supabase.config.clone() {
        let app_handle = app.clone();
        let current_user = sess.user_id;
        let provider_app = app.clone();
        let token_provider: crate::supabase::realtime::TokenProvider = Arc::new(move || {
            let h = provider_app.clone();
            Box::pin(async move {
                let st = h.state::<AppState>();
                st.refresh_session_tokens_coordinated(current_user, true)
                    .await
                    .ok()
                    .map(|s| s.supabase_access_token.clone())
            })
        });
        state.realtime.connect_remote(
            cfg,
            sess.user_id,
            sess.supabase_access_token.clone(),
            Some(token_provider),
            move |val| {
                let event = val.get("event").and_then(|e| e.as_str()).unwrap_or("");
                if event == "realtime_connected" {
                    let app_clone = app_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        let st = app_clone.state::<AppState>();
                        let _ = outbox::outbox_flush_core(&st, Some(&app_clone)).await;
                        if st.is_session_unlocked() {
                            let _ = app_clone.emit("phone_drop:sync_needed", serde_json::json!({}));
                        }
                    });
                } else if event == "presence_state" || event == "presence_diff" {
                    emit_presence_changed(&app_handle, &app_handle.state::<AppState>());
                } else if event == "broadcast" {
                    if let Some(cid_s) = val
                        .pointer("/payload/payload/conversation_id")
                        .and_then(|v| v.as_str())
                    {
                        if let Ok(cid) = Uuid::parse_str(cid_s) {
                            let typing_users = app_handle
                                .state::<AppState>()
                                .realtime
                                .prune_and_get_typing(cid);
                            let _ = app_handle.emit(
                                "realtime:typing_changed",
                                serde_json::json!({
                                    "conversation_id": cid.to_string(),
                                    "typing_users": typing_users,
                                }),
                            );
                        }
                    }
                } else if event == "postgres_changes" {
                    let table = val
                        .pointer("/payload/data/table")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let app_clone = app_handle.clone();
                    match table {
                        "messages" => {
                            tauri::async_runtime::spawn(handle_realtime_message_change(
                                app_clone,
                                val,
                                current_user,
                            ));
                        }
                        "message_reads" => {
                            tauri::async_runtime::spawn(handle_realtime_read_change(
                                app_clone, val,
                            ));
                        }
                        "pinned_messages" => {
                            let conv_id_opt = val
                                .pointer("/payload/data/record/conversation_id")
                                .or_else(|| val.pointer("/payload/data/old_record/conversation_id"))
                                .and_then(|v| v.as_str())
                                .and_then(|s| Uuid::parse_str(s).ok());
                            let msg_id_opt = val
                                .pointer("/payload/data/record/message_id")
                                .or_else(|| val.pointer("/payload/data/old_record/message_id"))
                                .and_then(|v| v.as_str())
                                .and_then(|s| Uuid::parse_str(s).ok());
                            if let Some(cid) = conv_id_opt {
                                let _ = app_clone.emit(
                                    "realtime:pins_changed",
                                    serde_json::json!({ "conversation_id": cid.to_string() }),
                                );
                                if let Some(mid) = msg_id_opt {
                                    tauri::async_runtime::spawn(async move {
                                        let st = app_clone.state::<AppState>();
                                        if let Ok(dto) = messages::fetch_and_decrypt_single_message(
                                            &st, cid, mid, false,
                                        )
                                        .await
                                        {
                                            let _ = app_clone.emit("realtime:message_upsert", &dto);
                                        }
                                    });
                                }
                            }
                        }
                        "message_reactions" => {
                            let conv_id_opt = val
                                .pointer("/payload/data/record/conversation_id")
                                .or_else(|| val.pointer("/payload/data/old_record/conversation_id"))
                                .and_then(|v| v.as_str())
                                .and_then(|s| Uuid::parse_str(s).ok());
                            let msg_id_opt = val
                                .pointer("/payload/data/record/message_id")
                                .or_else(|| val.pointer("/payload/data/old_record/message_id"))
                                .and_then(|v| v.as_str())
                                .and_then(|s| Uuid::parse_str(s).ok());
                            if let (Some(cid), Some(mid)) = (conv_id_opt, msg_id_opt) {
                                tauri::async_runtime::spawn(async move {
                                    let st = app_clone.state::<AppState>();
                                    let Ok(sess) = st.active_session() else {
                                        return;
                                    };
                                    if sess.is_locked {
                                        return;
                                    }
                                    if let Ok(reactions) =
                                        messages::hydrate_reactions_for_message(&st, &sess, cid, mid)
                                            .await
                                    {
                                        let _ = app_clone.emit(
                                            "realtime:reactions_changed",
                                            serde_json::json!({
                                                "conversation_id": cid.to_string(),
                                                "message_id": mid.to_string(),
                                                "reactions": reactions,
                                            }),
                                        );
                                    }
                                });
                            }
                        }
                        "poll_votes" | "poll_closures" => {
                            let conv_id_opt = val
                                .pointer("/payload/data/record/conversation_id")
                                .or_else(|| val.pointer("/payload/data/old_record/conversation_id"))
                                .and_then(|v| v.as_str())
                                .and_then(|s| Uuid::parse_str(s).ok());
                            let msg_id_opt = val
                                .pointer("/payload/data/record/message_id")
                                .or_else(|| val.pointer("/payload/data/old_record/message_id"))
                                .and_then(|v| v.as_str())
                                .and_then(|s| Uuid::parse_str(s).ok());
                            if let (Some(cid), Some(mid)) = (conv_id_opt, msg_id_opt) {
                                tauri::async_runtime::spawn(async move {
                                    let st = app_clone.state::<AppState>();
                                    let Ok(sess) = st.active_session() else {
                                        return;
                                    };
                                    if sess.is_locked {
                                        return;
                                    }
                                    if let Ok(Some(poll)) =
                                        messages::hydrate_poll_for_message(&st, &sess, cid, mid)
                                            .await
                                    {
                                        let _ = app_clone.emit(
                                            "realtime:poll_updated",
                                            serde_json::json!({
                                                "conversation_id": cid.to_string(),
                                                "message_id": mid.to_string(),
                                                "poll": poll,
                                            }),
                                        );
                                    }
                                });
                            }
                        }
                        "conversations" | "conversation_members" => {
                            tauri::async_runtime::spawn(handle_realtime_membership_change(
                                app_clone,
                                val,
                                current_user,
                            ));
                        }
                        "contacts" | "contact_requests" | "blocked_users" => {
                            let _ = app_clone.emit("realtime:contact_added", serde_json::json!({}));
                        }
                        "phone_drop_items" | "phone_drop_channels" => {
                            tauri::async_runtime::spawn(handle_realtime_phone_drop_change(
                                app_clone, val,
                            ));
                        }
                        "user_encrypted_state" => {
                            tauri::async_runtime::spawn(handle_realtime_user_state_change(
                                app_clone,
                                val,
                                current_user,
                            ));
                        }
                        _ => {}
                    }
                }
            },
        );
    }
}
