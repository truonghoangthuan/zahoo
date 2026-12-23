use super::*;

pub(super) fn validate_bg_object_path(conversation_id: Uuid, bg_id: Uuid, path: &str) -> bool {
    !path.contains("..") && path == format!("{conversation_id}/bg_{bg_id}.enc")
}

async fn cleanup_previous_background(
    state: &AppState,
    access_token: &str,
    cid: Uuid,
    old_bg_id: Option<Uuid>,
    old_bg_object_path: Option<&str>,
) {
    if let Some(prev_id) = old_bg_id {
        state.media_cache.remove(cid, prev_id);
    }
    if let (Some(prev_id), Some(prev_path)) = (old_bg_id, old_bg_object_path) {
        if validate_bg_object_path(cid, prev_id, prev_path) {
            let _ = state
                .supabase
                .delete_storage_object(access_token, "chat-media", prev_path)
                .await;
        }
    }
}

pub(super) async fn verify_conversation_background_meta(
    state: &AppState,
    token: &str,
    conv: &ConversationRow,
    epoch_keys: &HashMap<(Uuid, i32), [u8; 32]>,
    profiles_map: &HashMap<Uuid, crate::supabase::ProfileRow>,
) -> (Option<String>, bool) {
    let any_present = conv.bg_id.is_some()
        || conv.bg_epoch.is_some()
        || conv.bg_updated_by.is_some()
        || conv.bg_object_path.is_some()
        || conv.bg_nonce.is_some()
        || conv.bg_ciphertext.is_some()
        || conv.bg_signature.is_some();
    if !any_present {
        return (None, false);
    }

    let (
        Some(bg_id),
        Some(bg_epoch),
        Some(bg_by),
        Some(bg_path),
        Some(bg_nonce),
        Some(bg_ct),
        Some(bg_sig),
    ) = (
        conv.bg_id,
        conv.bg_epoch,
        conv.bg_updated_by,
        conv.bg_object_path.as_deref(),
        conv.bg_nonce.as_deref(),
        conv.bg_ciphertext.as_deref(),
        conv.bg_signature.as_deref(),
    )
    else {
        return (None, true);
    };

    if !validate_bg_object_path(conv.id, bg_id, bg_path) {
        return (None, true);
    }

    let ep_opt = if let Some(k) = epoch_keys.get(&(conv.id, bg_epoch)) {
        Some(*k)
    } else {
        ensure_epoch_key(state, conv.id, bg_epoch).await.ok()
    };
    let prof_opt = if let Some(p) = profiles_map.get(&bg_by) {
        Some(p.clone())
    } else {
        get_profile_cached(state, token, bg_by).await.ok()
    };

    let (Some(ep_key), Some(updater_prof)) = (ep_opt, prof_opt) else {
        return (None, true);
    };
    let Ok(updater_sign) = to_fixed_32(&updater_prof.public_sign_key) else {
        return (None, true);
    };
    match verify_and_decrypt_chat_background_meta(
        conv.id,
        bg_id,
        bg_by,
        bg_epoch,
        &ep_key,
        &updater_sign,
        bg_nonce,
        bg_ct,
        bg_sig,
    ) {
        Ok(_) => (
            Some(crate::commands::media_protocol_url(&format!("/bg/{}/{bg_id}", conv.id))),
            false,
        ),
        Err(_) => (None, true),
    }
}


pub async fn conversation_mark_all_read_core(state: &AppState) -> Result<u32, AppError> {
    let sess = state.ensure_active_session().await?;
    let send_receipts = state
        .preferences
        .lock()
        .expect("preferences mutex")
        .send_read_receipts;

    if !send_receipts {
        let latest_rows = state
            .supabase
            .rpc_get_latest_messages_for_user(&sess.supabase_access_token, sess.user_id)
            .await?;
        let updates: Vec<(Uuid, crate::platform::dpapi::LocalReadWatermark)> = latest_rows
            .into_iter()
            .map(|last| {
                (
                    last.conversation_id,
                    crate::platform::dpapi::LocalReadWatermark {
                        created_at: last.created_at,
                        message_id: last.id,
                    },
                )
            })
            .collect();
        state
            .mutate_session_if_dirty(sess.user_id, move |cur| {
                let mut changed = false;
                for (cid, wm) in updates {
                    let should_update = cur
                        .local_read_watermarks
                        .get(&cid)
                        .map(|existing| {
                            (wm.created_at, wm.message_id)
                                > (existing.created_at, existing.message_id)
                        })
                        .unwrap_or(true);
                    if should_update {
                        cur.local_read_watermarks.insert(cid, wm.clone());
                        super::super::user_state_sync::record_local_read_watermark(cur, cid, wm);
                        changed = true;
                    }
                }
                changed
            })
            .await?;
        state.conversation_summary_cache.clear_all_unread_attention();
        return Ok(0);
    }

    let count = state
        .supabase
        .rpc_mark_all_conversations_read(&sess.supabase_access_token, sess.user_id)
        .await?;
    state.conversation_summary_cache.clear_all_unread_attention();
    Ok(count)
}

#[tauri::command]
pub async fn conversation_mark_all_read<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
) -> Result<u32, AppError> {
    let count = conversation_mark_all_read_core(&state).await?;
    crate::platform::taskbar::update_taskbar_unread_badge(&app, 0);
    Ok(count)
}

pub async fn conversation_set_disappearing_timer_core(
    state: &AppState,
    conversation_id: &str,
    ttl_seconds: Option<u32>,
) -> Result<(ConversationDto, crate::commands::MessageDto), AppError> {
    if !is_valid_disappearing_ttl(ttl_seconds) {
        return Err(AppError::new(
            "VALIDATION_ERROR",
            "Disappearing timer must be Off, 1h, 24h, or 7d.",
        ));
    }
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    let conv = state
        .supabase
        .get_conversation_by_id(&sess.supabase_access_token, cid)
        .await?;
    let members = state
        .supabase
        .list_conversation_members(&sess.supabase_access_token, cid)
        .await?;
    if !members.iter().any(|m| m.user_id == sess.user_id) {
        return Err(AppError::new(
            "FORBIDDEN",
            "You are not a member of this conversation.",
        ));
    }
    if conv.is_group && conv.host_id != Some(sess.user_id) {
        return Err(AppError::new(
            "FORBIDDEN",
            "Only the group host can change disappearing messages.",
        ));
    }

    let (active_epoch, epoch_key) =
        crate::commands::messages::ensure_group_rekeyed_for_send(state, &sess, &conv).await?;
    let (notice_msg_id, enc) = super::lifecycle::encrypt_system_notice(
        cid,
        active_epoch,
        &epoch_key,
        &sess.ed25519_private_key,
        SystemNoticeEnvelope::DisappearingTimerChanged { ttl_seconds },
    )?;

    let updated_conv = state
        .supabase
        .rpc_set_conversation_disappearing_timer(
            &sess.supabase_access_token,
            sess.user_id,
            cid,
            ttl_seconds.map(|v| v as i32),
            notice_msg_id,
            active_epoch,
            &enc.nonce,
            &enc.ciphertext,
            &enc.signature,
        )
        .await?;

    let notice_dto = super::lifecycle::finalize_system_notice_dto(
        state,
        &sess.supabase_access_token,
        notice_msg_id,
    )
    .await?;
    let conv_dto = build_conversation_dto(state, updated_conv).await?;
    Ok((conv_dto, notice_dto))
}

#[tauri::command]
pub async fn conversation_set_disappearing_timer<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    conversation_id: String,
    ttl_seconds: Option<u32>,
) -> Result<ConversationDto, AppError> {
    let (conv_dto, notice_dto) =
        conversation_set_disappearing_timer_core(&state, &conversation_id, ttl_seconds).await?;
    let _ = app.emit("realtime:conversation_updated", &conv_dto);
    let _ = app.emit("realtime:message_upsert", &notice_dto);
    Ok(conv_dto)
}

fn read_and_validate_background_image(path: &str) -> Result<(&'static str, Vec<u8>), AppError> {
    let bytes = std::fs::read(path)
        .map_err(|_| AppError::new("IO_ERROR", "Could not read the selected image file."))?;
    if bytes.is_empty() || bytes.len() > MAX_CHAT_BACKGROUND_BYTES {
        return Err(AppError::new(
            "FILE_TOO_LARGE",
            "Background image must be between 1 byte and 10 MiB.",
        ));
    }
    let mime = detect_image_mime(&bytes).ok_or_else(|| {
        AppError::new(
            "UNSUPPORTED_MEDIA",
            "Background image must be a valid PNG, JPG, WEBP, or GIF image.",
        )
    })?;
    if crate::commands::messages::extract_image_dimensions(&bytes).is_none() {
        return Err(AppError::new(
            "UNSUPPORTED_MEDIA",
            "Background image header is invalid or exceeds 16384x16384 dimensions.",
        ));
    }
    Ok((mime, bytes))
}

pub async fn load_verified_background_bytes(
    state: &AppState,
    conversation_id: Uuid,
    bg_id: Uuid,
) -> Result<crate::state::media_cache::MediaCacheEntry, AppError> {
    let sess = state.ensure_active_session().await?;

    if let Some(entry) = state.media_cache.get(conversation_id, bg_id) {
        return Ok(entry);
    }

    let sf_key = format!("bg:{conversation_id}/{bg_id}");
    let (entry, _) = state
        .media_cache
        .inflight
        .run(&sf_key, || async {
            if let Some(entry) = state.media_cache.get(conversation_id, bg_id) {
                return Ok((entry, String::new()));
            }
            let members = state
                .supabase
                .list_conversation_members(&sess.supabase_access_token, conversation_id)
                .await?;
            if !members.iter().any(|m| m.user_id == sess.user_id) {
                return Err(AppError::new(
                    "FORBIDDEN",
                    "You are not a member of this conversation.",
                ));
            }
            let conv = state
                .supabase
                .get_conversation_by_id(&sess.supabase_access_token, conversation_id)
                .await?;
            if conv.bg_id != Some(bg_id) {
                return Err(AppError::new("NOT_FOUND", "Chat background not found."));
            }
            let (
                Some(bg_epoch),
                Some(bg_by),
                Some(bg_path),
                Some(bg_nonce),
                Some(bg_ct),
                Some(bg_sig),
            ) = (
                conv.bg_epoch,
                conv.bg_updated_by,
                conv.bg_object_path.as_deref(),
                conv.bg_nonce.as_deref(),
                conv.bg_ciphertext.as_deref(),
                conv.bg_signature.as_deref(),
            )
            else {
                return Err(AppError::new(
                    "VERIFICATION_FAILED",
                    "Chat background metadata is incomplete.",
                ));
            };
            if !validate_bg_object_path(conversation_id, bg_id, bg_path) {
                return Err(AppError::new(
                    "VERIFICATION_FAILED",
                    "Chat background object path failed validation.",
                ));
            }
            let epoch_key = ensure_epoch_key(state, conversation_id, bg_epoch).await?;
            let updater = get_profile_cached(state, &sess.supabase_access_token, bg_by).await?;
            let updater_pub = to_fixed_32(&updater.public_sign_key)?;
            let meta = verify_and_decrypt_chat_background_meta(
                conversation_id,
                bg_id,
                bg_by,
                bg_epoch,
                &epoch_key,
                &updater_pub,
                bg_nonce,
                bg_ct,
                bg_sig,
            )
            .map_err(|_| {
                AppError::new(
                    "VERIFICATION_FAILED",
                    "Chat background metadata failed verification.",
                )
            })?;

            let enc_blob = state
                .supabase
                .download_storage_object(&sess.supabase_access_token, "chat-media", bg_path)
                .await?;
            let meta_clone = meta.clone();
            let plain = tokio::task::spawn_blocking(move || {
                decrypt_chat_background_media(
                    conversation_id,
                    bg_id,
                    bg_epoch,
                    &epoch_key,
                    &meta_clone,
                    &enc_blob,
                )
            })
            .await
            .map_err(|_| AppError::new("INTERNAL_ERROR", "Background decryption task failed"))?
            .map_err(|_| {
                AppError::new(
                    "VERIFICATION_FAILED",
                    "Chat background image failed integrity verification.",
                )
            })?;

            if crate::commands::messages::extract_image_dimensions(&plain).is_none() {
                return Err(AppError::new(
                    "VERIFICATION_FAILED",
                    "Decrypted chat background image has invalid dimensions.",
                ));
            }

            let plain_arc = Arc::new(plain);
            state.media_cache.insert(
                conversation_id,
                bg_id,
                meta.mime_type.clone(),
                plain_arc.clone(),
            );
            let cached = state.media_cache.get(conversation_id, bg_id).unwrap_or(
                crate::state::media_cache::MediaCacheEntry {
                    mime_type: meta.mime_type,
                    bytes: plain_arc,
                    expires_at: None,
                },
            );
            Ok((cached, String::new()))
        })
        .await?;
    Ok(entry)
}

pub async fn conversation_set_background_core(
    state: &AppState,
    conversation_id: &str,
    image_file_path: Option<String>,
) -> Result<(ConversationDto, Option<crate::commands::MessageDto>), AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    let conv = state
        .supabase
        .get_conversation_by_id(&sess.supabase_access_token, cid)
        .await?;
    let members = state
        .supabase
        .list_conversation_members(&sess.supabase_access_token, cid)
        .await?;
    if !members.iter().any(|m| m.user_id == sess.user_id) {
        return Err(AppError::new(
            "FORBIDDEN",
            "You are not a member of this conversation.",
        ));
    }

    let old_bg_id = conv.bg_id;
    let old_bg_object_path = conv.bg_object_path.clone();

    let Some(raw_path) = image_file_path else {
        if old_bg_id.is_none() {
            let conv_dto = build_conversation_dto(state, conv).await?;
            return Ok((conv_dto, None));
        }

        let (active_epoch, epoch_key) =
            crate::commands::messages::ensure_group_rekeyed_for_send(state, &sess, &conv).await?;
        let (notice_msg_id, notice_enc) = super::lifecycle::encrypt_system_notice(
            cid,
            active_epoch,
            &epoch_key,
            &sess.ed25519_private_key,
            SystemNoticeEnvelope::ChatBackgroundChanged { is_reset: true },
        )?;

        let updated_conv = state
            .supabase
            .rpc_set_conversation_background(
                &sess.supabase_access_token,
                sess.user_id,
                cid,
                None,
                None,
                None,
                None,
                None,
                None,
                notice_msg_id,
                active_epoch,
                &notice_enc.nonce,
                &notice_enc.ciphertext,
                &notice_enc.signature,
            )
            .await?;

        cleanup_previous_background(
            state,
            &sess.supabase_access_token,
            cid,
            old_bg_id,
            old_bg_object_path.as_deref(),
        )
        .await;
        let notice_dto = super::lifecycle::finalize_system_notice_dto(
            state,
            &sess.supabase_access_token,
            notice_msg_id,
        )
        .await?;
        let conv_dto = build_conversation_dto(state, updated_conv).await?;
        return Ok((conv_dto, Some(notice_dto)));
    };

    let trimmed_path = raw_path.trim().to_string();
    if trimmed_path.is_empty() {
        return Err(AppError::new(
            "IO_ERROR",
            "Could not read the selected image file.",
        ));
    }

    let (mime, raw_bytes) =
        tokio::task::spawn_blocking(move || read_and_validate_background_image(&trimmed_path))
            .await
            .map_err(|_| AppError::new("INTERNAL_ERROR", "Failed to read background image"))??;

    let (active_epoch, epoch_key) =
        crate::commands::messages::ensure_group_rekeyed_for_send(state, &sess, &conv).await?;
    let bg_id = Uuid::new_v4();
    let bg_object_path = format!("{cid}/bg_{bg_id}.enc");

    let enc_bg = encrypt_and_sign_chat_background(
        cid,
        bg_id,
        sess.user_id,
        active_epoch,
        &epoch_key,
        &sess.ed25519_private_key,
        mime,
        &raw_bytes,
    )
    .map_err(|_| AppError::new("CRYPTO_ERROR", "Chat background encryption failed"))?;

    let (notice_msg_id, notice_enc) = super::lifecycle::encrypt_system_notice(
        cid,
        active_epoch,
        &epoch_key,
        &sess.ed25519_private_key,
        SystemNoticeEnvelope::ChatBackgroundChanged { is_reset: false },
    )?;

    state
        .supabase
        .upload_storage_object(
            &sess.supabase_access_token,
            "chat-media",
            &bg_object_path,
            "application/octet-stream",
            enc_bg.media_ciphertext,
        )
        .await?;

    let rpc_res = state
        .supabase
        .rpc_set_conversation_background(
            &sess.supabase_access_token,
            sess.user_id,
            cid,
            Some(bg_id),
            Some(active_epoch),
            Some(&bg_object_path),
            Some(&enc_bg.meta_nonce),
            Some(&enc_bg.meta_ciphertext),
            Some(&enc_bg.meta_signature),
            notice_msg_id,
            active_epoch,
            &notice_enc.nonce,
            &notice_enc.ciphertext,
            &notice_enc.signature,
        )
        .await;

    let updated_conv = match rpc_res {
        Ok(c) => c,
        Err(err) => {
            let _ = state
                .supabase
                .delete_storage_object(&sess.supabase_access_token, "chat-media", &bg_object_path)
                .await;
            return Err(err.into());
        }
    };

    state
        .media_cache
        .insert(cid, bg_id, mime.to_string(), Zeroizing::new(raw_bytes));
    cleanup_previous_background(
        state,
        &sess.supabase_access_token,
        cid,
        old_bg_id,
        old_bg_object_path.as_deref(),
    )
    .await;

    let notice_dto = super::lifecycle::finalize_system_notice_dto(
        state,
        &sess.supabase_access_token,
        notice_msg_id,
    )
    .await?;
    let conv_dto = build_conversation_dto(state, updated_conv).await?;
    Ok((conv_dto, Some(notice_dto)))
}

#[tauri::command]
pub async fn conversation_set_background<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    conversation_id: String,
    image_file_path: Option<String>,
) -> Result<ConversationDto, AppError> {
    let (conv_dto, notice_dto) =
        conversation_set_background_core(&state, &conversation_id, image_file_path).await?;
    if let Some(notice) = notice_dto {
        let _ = app.emit("realtime:conversation_updated", &conv_dto);
        let _ = app.emit("realtime:message_upsert", &notice);
    }
    Ok(conv_dto)
}
