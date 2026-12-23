use tauri::{AppHandle, Emitter, Runtime, State};
use uuid::Uuid;

use super::{
    get_profiles_cached, resolve_avatar_url, validate_username, AppError, AppState,
    BlockedUserDto, ContactDto, ContactRequestDirection, ContactRequestDto,
    ContactRequestResultDto, ContactRequestStatus, ContactRequestsOverviewDto,
};

pub async fn contact_add_by_username_core(
    state: &AppState,
    username: &str,
) -> Result<ContactRequestResultDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let target_username = validate_username(username)?;

    let (accepted, target) = state
        .supabase
        .rpc_send_contact_request(&sess.supabase_access_token, sess.user_id, &target_username)
        .await?;

    let avatar_url = resolve_avatar_url(&target.avatar_path);

    let presence = state.realtime.get_user_presence(target.id);
    let is_online = presence.availability != crate::platform::dpapi::AvailabilityStatus::Offline;
        let last_active_at = if is_online {
            None
        } else {
            state.realtime.resolve_peer_last_active(target.id, Some(&target))
        };
        Ok(ContactRequestResultDto {
            status: if accepted {
                ContactRequestStatus::Accepted
            } else {
                ContactRequestStatus::Pending
            },
            contact: ContactDto {
                id: target.id.to_string(),
                username: target.username,
                display_name: target.display_name,
                avatar_url,
                is_online,
                availability: presence.availability,
                status_note: presence.status_note,
                last_active_at,
            },
        })
}

pub async fn contact_list_core(state: &AppState) -> Result<Vec<ContactDto>, AppError> {
    let sess = state.ensure_active_session().await?;
    let rows = state
        .supabase
        .list_contacts(&sess.supabase_access_token, sess.user_id)
        .await?;
    state.profile_cache.insert_many(&rows);

    let mut contacts = Vec::with_capacity(rows.len());
    for row in rows {
        let avatar_url = resolve_avatar_url(&row.avatar_path);
        let presence = state.realtime.get_user_presence(row.id);
        let is_online = presence.availability != crate::platform::dpapi::AvailabilityStatus::Offline;
        let last_active_at = if is_online {
            None
        } else {
            state.realtime.resolve_peer_last_active(row.id, Some(&row))
        };
        contacts.push(ContactDto {
            id: row.id.to_string(),
            username: row.username,
            display_name: row.display_name,
            avatar_url,
            is_online,
            availability: presence.availability,
            status_note: presence.status_note,
            last_active_at,
        });
    }
    contacts.sort_by(|a, b| a.display_name.cmp(&b.display_name));
    Ok(contacts)
}

pub async fn contact_list_requests_core(
    state: &AppState,
) -> Result<ContactRequestsOverviewDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let (req_rows, blocked_rows) = tokio::try_join!(
        state
            .supabase
            .list_contact_requests(&sess.supabase_access_token, sess.user_id),
        state
            .supabase
            .list_blocked_users(&sess.supabase_access_token, sess.user_id)
    )?;

    let mut peer_ids: Vec<Uuid> = Vec::with_capacity(req_rows.len() + blocked_rows.len());
    for r in &req_rows {
        let peer = if r.requester_id == sess.user_id {
            r.recipient_id
        } else {
            r.requester_id
        };
        if !peer_ids.contains(&peer) {
            peer_ids.push(peer);
        }
    }
    for b in &blocked_rows {
        if !peer_ids.contains(&b.blocked_id) {
            peer_ids.push(b.blocked_id);
        }
    }

    let profiles = if peer_ids.is_empty() {
        Default::default()
    } else {
        get_profiles_cached(state, &sess.supabase_access_token, &peer_ids).await?
    };

    let mut incoming = Vec::new();
    let mut outgoing = Vec::new();
    for r in req_rows {
        let is_outgoing = r.requester_id == sess.user_id;
        let peer_id = if is_outgoing {
            r.recipient_id
        } else {
            r.requester_id
        };
        let Some(prof) = profiles.get(&peer_id) else {
            continue;
        };
        let dto = ContactRequestDto {
            user_id: peer_id.to_string(),
            username: prof.username.clone(),
            display_name: prof.display_name.clone(),
            avatar_url: resolve_avatar_url(&prof.avatar_path),
            direction: if is_outgoing {
                ContactRequestDirection::Outgoing
            } else {
                ContactRequestDirection::Incoming
            },
            created_at: r.created_at,
        };
        if is_outgoing {
            outgoing.push(dto);
        } else {
            incoming.push(dto);
        }
    }

    let mut blocked = Vec::new();
    for b in blocked_rows {
        let Some(prof) = profiles.get(&b.blocked_id) else {
            continue;
        };
        blocked.push(BlockedUserDto {
            user_id: b.blocked_id.to_string(),
            username: prof.username.clone(),
            display_name: prof.display_name.clone(),
            avatar_url: resolve_avatar_url(&prof.avatar_path),
            blocked_at: b.created_at,
        });
    }

    Ok(ContactRequestsOverviewDto {
        incoming,
        outgoing,
        blocked,
    })
}

pub async fn contact_respond_request_core(
    state: &AppState,
    requester_id: &str,
    accept: bool,
) -> Result<(), AppError> {
    let sess = state.ensure_active_session().await?;
    let req_uid = Uuid::parse_str(requester_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid requester user ID"))?;
    state
        .supabase
        .rpc_respond_contact_request(&sess.supabase_access_token, sess.user_id, req_uid, accept)
        .await
        .map_err(AppError::from)
}

pub async fn contact_remove_core(
    state: &AppState,
    contact_user_id: &str,
) -> Result<(), AppError> {
    let sess = state.ensure_active_session().await?;
    let target_uid = Uuid::parse_str(contact_user_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid contact user ID"))?;
    state
        .supabase
        .rpc_remove_contact(&sess.supabase_access_token, sess.user_id, target_uid)
        .await
        .map_err(AppError::from)
}

pub async fn contact_block_core(
    state: &AppState,
    target_user_id: &str,
) -> Result<(), AppError> {
    let sess = state.ensure_active_session().await?;
    let target_uid = Uuid::parse_str(target_user_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid target user ID"))?;
    state
        .supabase
        .rpc_block_user(&sess.supabase_access_token, sess.user_id, target_uid)
        .await
        .map_err(AppError::from)
}

pub async fn contact_unblock_core(
    state: &AppState,
    target_user_id: &str,
) -> Result<(), AppError> {
    let sess = state.ensure_active_session().await?;
    let target_uid = Uuid::parse_str(target_user_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid target user ID"))?;
    state
        .supabase
        .rpc_unblock_user(&sess.supabase_access_token, sess.user_id, target_uid)
        .await
        .map_err(AppError::from)
}

#[tauri::command]
pub async fn contact_add_by_username<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    username: String,
) -> Result<ContactRequestResultDto, AppError> {
    let dto = contact_add_by_username_core(&state, &username).await?;
    let _ = app.emit("realtime:contact_added", &dto.contact);
    Ok(dto)
}

#[tauri::command]
pub async fn contact_list(state: State<'_, AppState>) -> Result<Vec<ContactDto>, AppError> {
    contact_list_core(&state).await
}

#[tauri::command]
pub async fn contact_list_requests(
    state: State<'_, AppState>,
) -> Result<ContactRequestsOverviewDto, AppError> {
    contact_list_requests_core(&state).await
}

#[tauri::command]
pub async fn contact_respond_request<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    requester_id: String,
    accept: bool,
) -> Result<(), AppError> {
    contact_respond_request_core(&state, &requester_id, accept).await?;
    let _ = app.emit("realtime:contact_added", serde_json::json!({}));
    Ok(())
}

pub async fn contact_cancel_request_core(
    state: &AppState,
    recipient_id: &str,
) -> Result<(), AppError> {
    let sess = state.ensure_active_session().await?;
    let rec_uid = Uuid::parse_str(recipient_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid recipient user ID"))?;
    state
        .supabase
        .rpc_cancel_contact_request(&sess.supabase_access_token, sess.user_id, rec_uid)
        .await
        .map_err(AppError::from)
}

#[tauri::command]
pub async fn contact_cancel_request<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    recipient_id: String,
) -> Result<(), AppError> {
    contact_cancel_request_core(&state, &recipient_id).await?;
    let _ = app.emit("realtime:contact_added", serde_json::json!({}));
    Ok(())
}

#[tauri::command]
pub async fn contact_remove<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    contact_user_id: String,
) -> Result<(), AppError> {
    contact_remove_core(&state, &contact_user_id).await?;
    let _ = app.emit("realtime:contact_added", serde_json::json!({}));
    Ok(())
}

#[tauri::command]
pub async fn contact_block<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    target_user_id: String,
) -> Result<(), AppError> {
    contact_block_core(&state, &target_user_id).await?;
    let _ = app.emit("realtime:contact_added", serde_json::json!({}));
    Ok(())
}

#[tauri::command]
pub async fn contact_unblock<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    target_user_id: String,
) -> Result<(), AppError> {
    contact_unblock_core(&state, &target_user_id).await?;
    let _ = app.emit("realtime:contact_added", serde_json::json!({}));
    Ok(())
}

pub async fn contact_nickname_set_core(
    state: &AppState,
    target_user_id: &str,
    nickname: Option<String>,
) -> Result<std::collections::HashMap<String, String>, AppError> {
    let sess = state.ensure_active_session().await?;
    let target_id = Uuid::parse_str(target_user_id.trim())
        .map_err(|_| AppError::new("INVALID_ID", "Invalid target user ID"))?;
    if target_id == sess.user_id {
        return Err(AppError::new(
            "VALIDATION_ERROR",
            "Cannot set a local nickname for yourself.",
        ));
    }

    let cleaned = nickname.and_then(|raw| {
        let t = raw.trim().to_string();
        if t.is_empty() {
            None
        } else {
            Some(t)
        }
    });
    if let Some(ref val) = cleaned {
        if val.chars().count() > 64 {
            return Err(AppError::new(
                "VALIDATION_ERROR",
                "Nickname must be 64 characters or fewer.",
            ));
        }
        if val.chars().any(char::is_control) {
            return Err(AppError::new(
                "VALIDATION_ERROR",
                "Nickname contains invalid characters.",
            ));
        }
    }

    let user_id = sess.user_id;
    let file_lock = std::sync::Arc::clone(&state.session_file_lock);
    let session_arc = std::sync::Arc::clone(&state.session);
    let session_path = state.session_path.clone();

    let updated_dto = tokio::task::spawn_blocking(move || {
        let _file_guard = file_lock.lock().expect("session file lock");
        let mut next_map = crate::platform::dpapi::load_contact_nicknames(&session_path, user_id)
            .map_err(|_| {
                AppError::new(
                    "DPAPI_ERROR",
                    "Failed to load local contact nicknames.",
                )
            })?;
        if let Some(ref val) = cleaned {
            next_map.insert(target_id, val.clone());
        } else {
            next_map.remove(&target_id);
        }
        let payload = crate::platform::dpapi::DpapiProtectedNicknames {
            version: 1,
            user_id,
            nicknames: next_map.clone(),
        };
        crate::platform::dpapi::save_contact_nicknames(&session_path, &payload).map_err(|_| {
            AppError::new(
                "DPAPI_ERROR",
                "Failed to persist local contact nicknames.",
            )
        })?;

        let snapshot_to_save = {
            let mut guard = session_arc.lock().expect("session mutex");
            if let Some(cur) = guard.as_mut() {
                if cur.user_id == user_id && !cur.is_locked {
                    cur.contact_nicknames = next_map.clone();
                    super::user_state_sync::record_nickname_change(cur, target_id, cleaned);
                    Some(cur.clone())
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(ref s) = snapshot_to_save {
            let _ = crate::platform::dpapi::save_session_to_path(&session_path, s);
        }

        let dto: std::collections::HashMap<String, String> = next_map
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect();
        Ok::<_, AppError>(dto)
    })
    .await
    .map_err(|_| AppError::new("DPAPI_ERROR", "Nickname persistence task failed"))??;

    Ok(updated_dto)
}

#[tauri::command]
pub async fn contact_nickname_set<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    target_user_id: String,
    nickname: Option<String>,
) -> Result<std::collections::HashMap<String, String>, AppError> {
    let contact_nicknames =
        contact_nickname_set_core(&state, &target_user_id, nickname).await?;
    let _ = app.emit(
        "preferences:contact_nicknames_updated",
        serde_json::json!({ "contact_nicknames": &contact_nicknames }),
    );
    if let Some(uid) = state.unlocked_user_id() {
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            use tauri::Manager;
            let st = app_clone.state::<AppState>();
            super::user_state_sync::sync_user_state_best_effort(&st, uid).await;
        });
    }
    Ok(contact_nicknames)
}
