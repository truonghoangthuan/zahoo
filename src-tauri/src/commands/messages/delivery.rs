use super::*;

pub async fn message_send_core(
    state: &AppState,
    conversation_id: &str,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
) -> Result<MessageDto, AppError> {
    message_send_with_preview_core(
        state,
        conversation_id,
        text,
        attachment_path,
        reply_to_message_id,
        pasted_attachment,
        None,
    )
    .await
}

pub async fn message_send_with_preview_core(
    state: &AppState,
    conversation_id: &str,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
    link_preview: Option<LinkPreviewDto>,
) -> Result<MessageDto, AppError> {
    message_send_with_options_core(
        state,
        conversation_id,
        text,
        attachment_path,
        reply_to_message_id,
        pasted_attachment,
        link_preview,
        None,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn message_send_with_options_core(
    state: &AppState,
    conversation_id: &str,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
    link_preview: Option<LinkPreviewDto>,
    reply_quote_text: Option<String>,
    attachment_is_spoiler: bool,
) -> Result<MessageDto, AppError> {
    message_send_with_media_dims_core(
        state,
        conversation_id,
        text,
        attachment_path,
        reply_to_message_id,
        pasted_attachment,
        link_preview,
        reply_quote_text,
        attachment_is_spoiler,
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn message_send_with_media_dims_core(
    state: &AppState,
    conversation_id: &str,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
    link_preview: Option<LinkPreviewDto>,
    reply_quote_text: Option<String>,
    attachment_is_spoiler: bool,
    attachment_width: Option<u32>,
    attachment_height: Option<u32>,
) -> Result<MessageDto, AppError> {
    message_send_full_core(
        state,
        conversation_id,
        text,
        attachment_path,
        reply_to_message_id,
        pasted_attachment,
        None,
        None,
        link_preview,
        reply_quote_text,
        attachment_is_spoiler,
        attachment_width,
        attachment_height,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn message_send_full_core(
    state: &AppState,
    conversation_id: &str,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
    pasted_blob_id: Option<String>,
    preloaded_pasted: Option<(String, String, Zeroizing<Vec<u8>>)>,
    link_preview: Option<LinkPreviewDto>,
    reply_quote_text: Option<String>,
    attachment_is_spoiler: bool,
    attachment_width: Option<u32>,
    attachment_height: Option<u32>,
) -> Result<MessageDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;

    let reply_uuid = match reply_to_message_id.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(
            Uuid::parse_str(raw.trim())
                .map_err(|_| AppError::new("INVALID_ID", "Invalid reply message ID"))?,
        ),
        _ => None,
    };
    let sanitized_reply_quote = sanitize_and_validate_reply_quote(reply_quote_text, reply_uuid.is_some())?;

    let has_any_pasted = pasted_attachment.is_some()
        || pasted_blob_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        || preloaded_pasted.is_some();

    if attachment_is_spoiler && attachment_path.is_none() && !has_any_pasted {
        return Err(AppError::new(
            "VALIDATION_ERROR",
            "Spoiler flag requires a photo or video attachment.",
        ));
    }

    if attachment_path.is_some() && has_any_pasted {
        return Err(AppError::new(
            "INVALID_ATTACHMENT",
            "Cannot provide both attachment_path and pasted_attachment.",
        ));
    }

    let trimmed_text = text
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if trimmed_text.is_none() && attachment_path.is_none() && !has_any_pasted {
        return Err(AppError::new(
            "EMPTY_MESSAGE",
            "Message cannot be empty without an attachment.",
        ));
    }

    let conv = state
        .supabase
        .get_conversation_by_id(&sess.supabase_access_token, cid)
        .await?;
    let (active_epoch, epoch_key) =
        ensure_group_rekeyed_for_send(state, &sess, &conv).await?;

    let msg_id = Uuid::new_v4();
    let msg_expires_at = compute_message_expires_at(conv.disappearing_ttl_seconds, Utc::now());
    let mut reply_to_expires_at = None;

    let reply_preview = if let Some(parent_id) = reply_uuid {
        if parent_id == msg_id {
            return Err(AppError::new(
                "VERIFICATION_FAILED",
                "Cannot reply to an unverified message.",
            ));
        }
        let parent_row = state
            .supabase
            .get_message(&sess.supabase_access_token, parent_id)
            .await?;
        if parent_row.conversation_id != cid {
            return Err(AppError::new(
                "FORBIDDEN",
                "Cannot reply to a message from another conversation.",
            ));
        }
        if parent_row.is_removed {
            return Err(AppError::new(
                "MESSAGE_REMOVED",
                "Cannot reply to a removed message.",
            ));
        }
        if parent_row.expires_at.is_some_and(|exp| exp <= Utc::now()) {
            return Err(AppError::new(
                "MESSAGE_EXPIRED",
                "Cannot reply to an expired message.",
            ));
        }
        let (Some(n), Some(c), Some(s)) = (
            &parent_row.nonce,
            &parent_row.ciphertext,
            &parent_row.signature,
        ) else {
            return Err(AppError::new(
                "VERIFICATION_FAILED",
                "Cannot reply to an unverified message.",
            ));
        };
        let parent_epoch_key = if parent_row.epoch == active_epoch {
            epoch_key
        } else {
            ensure_epoch_key(state, cid, parent_row.epoch).await?
        };
        let parent_sender =
            get_profile_cached(state, &sess.supabase_access_token, parent_row.sender_id).await?;
        let parent_sign_pub = to_fixed_32(&parent_sender.public_sign_key)?;
        let parent_env = verify_and_decrypt_message(
            cid,
            parent_row.id,
            parent_row.epoch,
            &parent_epoch_key,
            &parent_sign_pub,
            n,
            c,
            s,
        )
        .map_err(|_| {
            AppError::new(
                "VERIFICATION_FAILED",
                "Cannot reply to an unverified message.",
            )
        })?;
        if parent_env.expires_at != parent_row.expires_at {
            return Err(AppError::new(
                "VERIFICATION_FAILED",
                "Cannot reply to an unverified message.",
            ));
        }
        if parent_env.system_notice.is_some() {
            return Err(AppError::new(
                "INVALID_STATE",
                "Cannot reply to a system notice.",
            ));
        }
        reply_to_expires_at = parent_row.expires_at;
        Some(MessageReplyPreviewDto {
            message_id: parent_id.to_string(),
            sender_id: parent_row.sender_id.to_string(),
            sender_display_name: parent_sender.display_name,
            status: DecryptionStatus::Verified,
            text: parent_env.text.as_deref().map(crate::commands::spoiler::mask_spoilers),
            quoted_text: sanitized_reply_quote.clone(),
            has_attachment: parent_env.attachment.is_some(),
            attachment_is_spoiler: parent_env.attachment.as_ref().is_some_and(|a| a.is_spoiler),
            attachment_mime: parent_env.attachment.map(|a| a.mime_type),
            is_edited: parent_row.is_edited,
        })
    } else {
        None
    };

    let mut attachment_meta: Option<AttachmentMetadata> = None;
    let mut media_object_path: Option<String> = None;

    let prepared_media = if let Some(path_str) = attachment_path {
        Some(
            tokio::task::spawn_blocking(move || {
                let path = Path::new(&path_str);
                let meta = fs::metadata(path)
                    .map_err(|_| AppError::new("IO_ERROR", "Unable to read attachment file."))?;
                if meta.len() == 0 {
                    return Err(AppError::new(
                        "INVALID_ATTACHMENT",
                        "Attachment file cannot be empty.",
                    ));
                }
                if meta.len() as usize > MAX_CHAT_MEDIA_BYTES {
                    return Err(AppError::new(
                        "FILE_TOO_LARGE",
                        "Attachment exceeds the 50 MB limit.",
                    ));
                }
                let mime_type = detect_attachment_mime(path);
                let raw_bytes = Zeroizing::new(
                    fs::read(path)
                        .map_err(|_| AppError::new("IO_ERROR", "Unable to read attachment file."))?,
                );
                if raw_bytes.is_empty() {
                    return Err(AppError::new(
                        "INVALID_ATTACHMENT",
                        "Attachment file cannot be empty.",
                    ));
                }
                if raw_bytes.len() > MAX_CHAT_MEDIA_BYTES {
                    return Err(AppError::new(
                        "FILE_TOO_LARGE",
                        "Attachment exceeds the 50 MB limit.",
                    ));
                }
                if crate::crypto::aead::is_chat_background_mime(mime_type)
                    && crate::crypto::aead::detect_image_mime(&raw_bytes) != Some(mime_type)
                {
                    return Err(AppError::new(
                        "UNSUPPORTED_MEDIA",
                        "Image file bytes do not match file extension.",
                    ));
                }
                let enc_media =
                    encrypt_media_attachment(cid, msg_id, active_epoch, &epoch_key, &raw_bytes)
                        .map_err(|_| AppError::new("CRYPTO_ERROR", "Media encryption failed"))?;
                let raw_name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("attachment");
                let file_name = sanitize_download_filename(raw_name);
                let dims = if mime_type.starts_with("image/") {
                    extract_image_dimensions(&raw_bytes)
                } else if is_inline_media_mime(mime_type) {
                    validate_media_dimensions(attachment_width, attachment_height)
                } else {
                    None
                };
                Ok::<_, AppError>((
                    mime_type.to_string(),
                    file_name,
                    raw_bytes.len() as u64,
                    raw_bytes,
                    enc_media,
                    dims,
                ))
            })
            .await
            .map_err(|_| AppError::new("CRYPTO_ERROR", "Media preparation task failed"))??,
        )
    } else if let Some((file_name, mime_type, raw_bytes)) = preloaded_pasted {
        Some(
            tokio::task::spawn_blocking(move || {
                let (detected_mime, safe_name, dims) =
                    validate_pasted_image_bytes(&raw_bytes, &file_name, &mime_type)?;
                let enc_media =
                    encrypt_media_attachment(cid, msg_id, active_epoch, &epoch_key, &raw_bytes)
                        .map_err(|_| AppError::new("CRYPTO_ERROR", "Media encryption failed"))?;
                let size_bytes = raw_bytes.len() as u64;
                Ok::<_, AppError>((
                    detected_mime,
                    safe_name,
                    size_bytes,
                    raw_bytes,
                    enc_media,
                    dims,
                ))
            })
            .await
            .map_err(|_| AppError::new("CRYPTO_ERROR", "Media preparation task failed"))??,
        )
    } else if let Some(blob_id_raw) = pasted_blob_id.as_deref().filter(|s| !s.trim().is_empty()) {
        let pid = Uuid::parse_str(blob_id_raw.trim())
            .map_err(|_| AppError::new("INVALID_ID", "Invalid staged paste ID"))?;
        let entry = state.staged_paste_cache.take(pid).ok_or_else(|| {
            AppError::new("NOT_FOUND", "Pasted image is no longer in memory; please paste again.")
        })?;
        Some(
            tokio::task::spawn_blocking(move || {
                let (detected_mime, safe_name, dims) = validate_pasted_image_bytes(
                    &entry.bytes,
                    &entry.file_name,
                    &entry.mime_type,
                )?;
                let enc_media =
                    encrypt_media_attachment(cid, msg_id, active_epoch, &epoch_key, &entry.bytes)
                        .map_err(|_| AppError::new("CRYPTO_ERROR", "Media encryption failed"))?;
                let size_bytes = entry.bytes.len() as u64;
                Ok::<_, AppError>((
                    detected_mime,
                    safe_name,
                    size_bytes,
                    entry.bytes,
                    enc_media,
                    dims.or_else(|| validate_media_dimensions(entry.width, entry.height)),
                ))
            })
            .await
            .map_err(|_| AppError::new("CRYPTO_ERROR", "Media preparation task failed"))??,
        )
    } else if let Some(pasted) = pasted_attachment {
        Some(
            tokio::task::spawn_blocking(move || {
                let b64_trimmed = pasted.bytes_base64.trim();
                if b64_trimmed.is_empty() {
                    return Err(AppError::new(
                        "INVALID_ATTACHMENT",
                        "Pasted image payload is empty.",
                    ));
                }
                if b64_trimmed.len() > MAX_PASTE_B64_LEN {
                    return Err(AppError::new(
                        "FILE_TOO_LARGE",
                        "Attachment exceeds the 50 MB limit.",
                    ));
                }
                let raw_bytes = Zeroizing::new(
                    B64.decode(b64_trimmed).map_err(|_| {
                        AppError::new("INVALID_ATTACHMENT", "Invalid base64 image payload.")
                    })?,
                );
                let (detected_mime, safe_name, dims) =
                    validate_pasted_image_bytes(&raw_bytes, &pasted.file_name, &pasted.mime_type)?;
                let enc_media =
                    encrypt_media_attachment(cid, msg_id, active_epoch, &epoch_key, &raw_bytes)
                        .map_err(|_| AppError::new("CRYPTO_ERROR", "Media encryption failed"))?;
                let size_bytes = raw_bytes.len() as u64;
                Ok::<_, AppError>((
                    detected_mime,
                    safe_name,
                    size_bytes,
                    raw_bytes,
                    enc_media,
                    dims,
                ))
            })
            .await
            .map_err(|_| AppError::new("CRYPTO_ERROR", "Media preparation task failed"))??,
        )
    } else {
        None
    };

    if let Some((mime_type, file_name, size_bytes, raw_bytes, enc_media, dims)) = prepared_media {
        if attachment_is_spoiler && !is_inline_media_mime(&mime_type) {
            return Err(AppError::new(
                "VALIDATION_ERROR",
                "Only photos and videos can be marked as spoilers.",
            ));
        }
        let obj_path = format!("{cid}/{msg_id}.enc");
        state
            .supabase
            .upload_storage_object(
                &sess.supabase_access_token,
                "chat-media",
                &obj_path,
                "application/octet-stream",
                enc_media.ciphertext,
            )
            .await?;

        state
            .media_cache
            .insert_with_expiry(cid, msg_id, mime_type.to_string(), raw_bytes, msg_expires_at);

        attachment_meta = Some(AttachmentMetadata {
            mime_type: mime_type.to_string(),
            file_name,
            size_bytes,
            media_nonce: B64.encode(enc_media.media_nonce),
            media_sha256: B64.encode(enc_media.media_sha256),
            is_spoiler: attachment_is_spoiler,
            width: dims.map(|d| d.0),
            height: dims.map(|d| d.1),
        });
        media_object_path = Some(obj_path);
    }

    let validated_preview = link_preview
        .and_then(from_link_preview_dto)
        .filter(|lp| {
            trimmed_text
                .as_deref()
                .is_some_and(|t| crate::commands::spoiler::mask_spoilers(t).contains(&lp.url))
        });

    let envelope = EncryptedMessageEnvelope {
        text: trimmed_text.clone(),
        attachment: attachment_meta.clone(),
        reply_to_message_id: reply_uuid,
        reply_quote_text: sanitized_reply_quote,
        reply_to_expires_at,
        is_forwarded: false,
        poll: None,
        link_preview: validated_preview.clone(),
        expires_at: msg_expires_at,
        system_notice: None,
    };
    let enc_msg = encrypt_and_sign_message(
        cid,
        msg_id,
        active_epoch,
        &epoch_key,
        &sess.ed25519_private_key,
        &envelope,
    )
    .map_err(|_| AppError::new("CRYPTO_ERROR", "Message encryption failed"))?;

    let row = MessageRow {
        id: msg_id,
        conversation_id: cid,
        sender_id: sess.user_id,
        epoch: active_epoch,
        nonce: Some(enc_msg.nonce.to_vec()),
        ciphertext: Some(enc_msg.ciphertext),
        signature: Some(enc_msg.signature.to_vec()),
        media_object_path: media_object_path.clone(),
        is_edited: false,
        edited_at: None,
        is_removed: false,
        removed_at: None,
        expires_at: envelope.expires_at,
        created_at: Utc::now(),
    };

    let inserted = state
        .supabase
        .insert_message(&sess.supabase_access_token, &row)
        .await?;

    state
        .recent_sent_ids
        .lock()
        .expect("recent_sent_ids")
        .put(msg_id, Instant::now());

    let attachment_dto = if let (Some(att_meta), Some(obj_path)) =
        (attachment_meta, media_object_path)
    {
        state.media_descriptor_cache.insert(
            cid,
            msg_id,
            MediaDescriptor {
                epoch: active_epoch,
                media_object_path: obj_path,
                attachment: att_meta.clone(),
                expires_at: msg_expires_at,
            },
        );
        Some(build_attachment_dto(cid, msg_id, &att_meta))
    } else {
        None
    };

    let cached_prof = state.profile_cache.get(sess.user_id);
    let (sender_username, sender_display_name, sender_avatar_path) = match cached_prof {
        Some(p) => (p.username, p.display_name, p.avatar_path),
        None => (
            sess.username.clone(),
            sess.display_name.clone(),
            sess.avatar_path.clone(),
        ),
    };
    let sender_avatar_url = resolve_avatar_url(&sender_avatar_path);

    let dto = MessageDto {
        id: inserted.id.to_string(),
        conversation_id: inserted.conversation_id.to_string(),
        sender_id: inserted.sender_id.to_string(),
        sender_username,
        sender_display_name,
        sender_avatar_url,
        epoch: inserted.epoch,
        status: DecryptionStatus::Verified,
        text: trimmed_text,
        attachment: attachment_dto,
        reply_to: reply_preview,
        is_forwarded: false,
        is_pinned: false,
        pinned_at: None,
        pinned_by_display_name: None,
        is_edited: inserted.is_edited,
        edited_at: inserted.edited_at,
        is_removed: false,
        removed_at: None,
        created_at: inserted.created_at,
        seen_by: Vec::new(),
        reactions: Vec::new(),
        poll: None,
        link_preview: envelope.link_preview.map(to_link_preview_dto),
        expires_at: envelope.expires_at,
        system_notice: envelope.system_notice.as_ref().map(system_notice_to_dto),
    };
    state.search_index.upsert_dto(&dto);
    Ok(dto)
}

pub async fn message_edit_core(
    state: &AppState,
    message_id: &str,
    new_text: &str,
) -> Result<MessageDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let mid = Uuid::parse_str(message_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid message ID"))?;
    let trimmed = new_text.trim().to_string();
    if trimmed.is_empty() {
        return Err(AppError::new(
            "EMPTY_MESSAGE",
            "Edited message text cannot be empty.",
        ));
    }

    let existing = state
        .supabase
        .get_message(&sess.supabase_access_token, mid)
        .await?;
    if existing.sender_id != sess.user_id {
        return Err(AppError::new(
            "FORBIDDEN",
            "You can only edit your own messages.",
        ));
    }
    if existing.is_removed {
        return Err(AppError::new(
            "MESSAGE_REMOVED",
            "Removed messages cannot be edited.",
        ));
    }

    let epoch_key = ensure_epoch_key(state, existing.conversation_id, existing.epoch).await?;
    let sender_prof = get_profile_cached(state, &sess.supabase_access_token, existing.sender_id).await?;
    let sender_pub = to_fixed_32(&sender_prof.public_sign_key)?;

    // Preserve existing attachment metadata and reply linkage; fail closed if unverified.
    let (Some(n), Some(c), Some(s)) = (&existing.nonce, &existing.ciphertext, &existing.signature)
    else {
        return Err(AppError::new(
            "VERIFICATION_FAILED",
            "Cannot edit an unverified message.",
        ));
    };
    let existing_envelope = verify_and_decrypt_message(
        existing.conversation_id,
        existing.id,
        existing.epoch,
        &epoch_key,
        &sender_pub,
        n,
        c,
        s,
    )
    .map_err(|_| {
        AppError::new(
            "VERIFICATION_FAILED",
            "Cannot edit a message that fails integrity verification.",
        )
    })?;

    if existing_envelope.expires_at != existing.expires_at {
        return Err(AppError::new(
            "VERIFICATION_FAILED",
            "Cannot edit a message that fails integrity verification.",
        ));
    }
    if existing.expires_at.is_some_and(|exp| exp <= Utc::now()) {
        return Err(AppError::new(
            "MESSAGE_EXPIRED",
            "Expired messages cannot be edited.",
        ));
    }
    if existing_envelope.system_notice.is_some() {
        return Err(AppError::new(
            "INVALID_STATE",
            "System notices cannot be edited.",
        ));
    }
    if existing_envelope.poll.is_some() {
        return Err(AppError::new("INVALID_STATE", "Polls cannot be edited."));
    }

    let masked_trimmed = crate::commands::spoiler::mask_spoilers(&trimmed);
    let next_link_preview = match extract_first_http_url(&masked_trimmed) {
        None => None,
        Some(first_url) => {
            if existing_envelope
                .link_preview
                .as_ref()
                .is_some_and(|lp| lp.url == first_url)
            {
                existing_envelope.link_preview
            } else {
                let enabled = state
                    .preferences
                    .lock()
                    .expect("preferences mutex")
                    .generate_link_previews;
                if enabled {
                    fetch_link_preview_safe(&first_url)
                        .await
                        .filter(|lp| validate_link_preview(lp) && masked_trimmed.contains(&lp.url))
                } else {
                    None
                }
            }
        }
    };

    let updated_envelope = EncryptedMessageEnvelope {
        text: Some(trimmed),
        attachment: existing_envelope.attachment,
        reply_to_message_id: existing_envelope.reply_to_message_id,
        reply_quote_text: existing_envelope.reply_quote_text,
        reply_to_expires_at: existing_envelope.reply_to_expires_at,
        is_forwarded: existing_envelope.is_forwarded,
        poll: None,
        link_preview: next_link_preview,
        expires_at: existing_envelope.expires_at,
        system_notice: None,
    };
    let enc = encrypt_and_sign_message(
        existing.conversation_id,
        existing.id,
        existing.epoch,
        &epoch_key,
        &sess.ed25519_private_key,
        &updated_envelope,
    )
    .map_err(|_| AppError::new("CRYPTO_ERROR", "Message re-encryption failed"))?;

    let updated_row = state
        .supabase
        .update_edited_message(
            &sess.supabase_access_token,
            sess.user_id,
            mid,
            &enc.nonce,
            &enc.ciphertext,
            &enc.signature,
        )
        .await?;

    state
        .recent_sent_ids
        .lock()
        .expect("recent_sent_ids")
        .put(mid, Instant::now());

    decrypt_message_row(state, updated_row).await
}

pub(super) fn build_removed_message_dto(
    existing: &MessageRow,
    sender_username: String,
    sender_display_name: String,
    sender_avatar_url: Option<String>,
    removed_at: DateTime<Utc>,
) -> MessageDto {
    MessageDto {
        id: existing.id.to_string(),
        conversation_id: existing.conversation_id.to_string(),
        sender_id: existing.sender_id.to_string(),
        sender_username,
        sender_display_name,
        sender_avatar_url,
        epoch: existing.epoch,
        status: DecryptionStatus::Removed,
        text: None,
        attachment: None,
        reply_to: None,
        is_forwarded: false,
        is_pinned: false,
        pinned_at: None,
        pinned_by_display_name: None,
        is_edited: existing.is_edited,
        edited_at: existing.edited_at,
        is_removed: true,
        removed_at: Some(removed_at),
        created_at: existing.created_at,
        seen_by: Vec::new(),
        reactions: Vec::new(),
        poll: None,
        link_preview: None,
        expires_at: None,
        system_notice: None,
    }
}

pub async fn message_remove_core(
    state: &AppState,
    message_id: &str,
) -> Result<MessageDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let mid = Uuid::parse_str(message_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid message ID"))?;

    let existing = state
        .supabase
        .get_message(&sess.supabase_access_token, mid)
        .await?;
    if existing.sender_id != sess.user_id {
        return Err(AppError::new(
            "FORBIDDEN",
            "You can only remove your own messages.",
        ));
    }

    let old_media_path = state
        .supabase
        .rpc_remove_sent_message(&sess.supabase_access_token, sess.user_id, mid)
        .await?;

    let _ = state
        .mutate_session_if_dirty(sess.user_id, move |cur| {
            let before = cur.saved_bookmarks.len();
            cur.saved_bookmarks.retain(|b| b.message_id != mid);
            cur.saved_bookmarks.len() != before
        })
        .await;

    if let Some(obj_path) = old_media_path {
        if crate::supabase::storage::is_canonical_message_media_path(
            existing.conversation_id,
            mid,
            &obj_path,
        ) {
            if let Err(err) = state
                .supabase
                .delete_storage_object(&sess.supabase_access_token, "chat-media", &obj_path)
                .await
            {
                tracing::warn!(message_id = %mid, error = %err, "Failed deleting chat-media blob; row wiped");
            }
        }
    }

    state.media_cache.remove(existing.conversation_id, mid);
    state.media_descriptor_cache.remove(existing.conversation_id, mid);
    state.search_index.remove_message(existing.conversation_id, mid);
    state
        .conversation_summary_cache
        .remove_conversation(existing.conversation_id);
    state
        .recent_sent_ids
        .lock()
        .expect("recent_sent_ids")
        .put(mid, Instant::now());

    let sender_profile =
        get_profile_cached(state, &sess.supabase_access_token, existing.sender_id)
            .await
            .ok();
    let (sender_username, sender_display_name, sender_avatar_url) = match sender_profile {
        Some(p) => (
            p.username,
            p.display_name,
            resolve_avatar_url(&p.avatar_path),
        ),
        None => (
            sess.username.clone(),
            sess.display_name.clone(),
            resolve_avatar_url(&sess.avatar_path),
        ),
    };

    Ok(build_removed_message_dto(
        &existing,
        sender_username,
        sender_display_name,
        sender_avatar_url,
        Utc::now(),
    ))
}

pub async fn message_remove_batch_core(
    state: &AppState,
    conversation_id: &str,
    message_ids: Vec<String>,
) -> Result<BatchRemoveMessagesDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id.trim())
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    if message_ids.is_empty() || message_ids.len() > 100 {
        return Err(AppError::new(
            "INVALID_BATCH",
            "Batch must contain between 1 and 100 message IDs.",
        ));
    }

    let mut unique_ids = Vec::with_capacity(message_ids.len());
    let mut seen = HashSet::with_capacity(message_ids.len());
    for raw in &message_ids {
        let mid = Uuid::parse_str(raw.trim())
            .map_err(|_| AppError::new("INVALID_ID", "Invalid message ID"))?;
        if seen.insert(mid) {
            unique_ids.push(mid);
        }
    }

    let existing_rows = state
        .supabase
        .get_messages_by_ids(&sess.supabase_access_token, &unique_ids)
        .await?;
    let existing_map: HashMap<Uuid, MessageRow> =
        existing_rows.into_iter().map(|r| (r.id, r)).collect();

    for &mid in &unique_ids {
        let Some(row) = existing_map.get(&mid) else {
            return Err(AppError::new("NOT_FOUND", "Message not found."));
        };
        if row.conversation_id != cid {
            return Err(AppError::new(
                "NOT_FOUND",
                "Message does not belong to this conversation.",
            ));
        }
        if row.sender_id != sess.user_id {
            return Err(AppError::new(
                "FORBIDDEN",
                "You can only remove your own messages.",
            ));
        }
    }

    let removed_pairs = state
        .supabase
        .rpc_remove_sent_messages_batch(&sess.supabase_access_token, sess.user_id, cid, &unique_ids)
        .await?;
    if removed_pairs.is_empty() {
        return Err(AppError::new(
            "FORBIDDEN",
            "One or more messages could not be removed.",
        ));
    }
    let removed_set: HashSet<Uuid> = removed_pairs.iter().map(|(id, _)| *id).collect();

    let removed_for_bm = removed_set.clone();
    let _ = state
        .mutate_session_if_dirty(sess.user_id, move |cur| {
            let before = cur.saved_bookmarks.len();
            cur.saved_bookmarks
                .retain(|b| !removed_for_bm.contains(&b.message_id));
            cur.saved_bookmarks.len() != before
        })
        .await;

    let delete_futs: Vec<_> = removed_pairs
        .iter()
        .filter_map(|(mid, obj_path)| {
            obj_path.as_ref().filter(|p| {
                crate::supabase::storage::is_canonical_message_media_path(cid, *mid, p)
            })
        })
        .map(|obj_path| {
            state
                .supabase
                .delete_storage_object(&sess.supabase_access_token, "chat-media", obj_path)
        })
        .collect();
    if !delete_futs.is_empty() {
        let _ = futures_util::future::join_all(delete_futs).await;
    }

    let now = Utc::now();
    {
        let mut recent = state.recent_sent_ids.lock().expect("recent_sent_ids");
        let stamp = Instant::now();
        for &mid in &unique_ids {
            if !removed_set.contains(&mid) {
                continue;
            }
            recent.put(mid, stamp);
            state.media_cache.remove(cid, mid);
            state.media_descriptor_cache.remove(cid, mid);
            state.search_index.remove_message(cid, mid);
        }
    }
    state.conversation_summary_cache.remove_conversation(cid);

    let sender_profile =
        get_profile_cached(state, &sess.supabase_access_token, sess.user_id)
            .await
            .ok();
    let (sender_username, sender_display_name, sender_avatar_url) = match sender_profile {
        Some(p) => (
            p.username,
            p.display_name,
            resolve_avatar_url(&p.avatar_path),
        ),
        None => (
            sess.username.clone(),
            sess.display_name.clone(),
            resolve_avatar_url(&sess.avatar_path),
        ),
    };

    let mut removed_ids = Vec::with_capacity(removed_set.len());
    let mut updated_messages = Vec::with_capacity(removed_set.len());
    for mid in unique_ids {
        if !removed_set.contains(&mid) {
            continue;
        }
        if let Some(row) = existing_map.get(&mid) {
            removed_ids.push(mid.to_string());
            updated_messages.push(build_removed_message_dto(
                row,
                sender_username.clone(),
                sender_display_name.clone(),
                sender_avatar_url.clone(),
                now,
            ));
        }
    }

    Ok(BatchRemoveMessagesDto {
        removed_ids,
        updated_messages,
    })
}

pub async fn message_mark_seen_core(
    state: &AppState,
    conversation_id: &str,
    up_to_message_id: &str,
) -> Result<bool, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    let target_mid = Uuid::parse_str(up_to_message_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid message ID"))?;

    let send_receipts = state
        .preferences
        .lock()
        .expect("preferences mutex")
        .send_read_receipts;

    if !send_receipts {
        let rows = state
            .supabase
            .get_messages_by_ids(&sess.supabase_access_token, &[target_mid])
            .await?;
        let mut updated_session = None;
        if let Some(target_row) = rows
            .into_iter()
            .find(|r| r.id == target_mid && r.conversation_id == cid)
        {
            let wm = crate::platform::dpapi::LocalReadWatermark {
                created_at: target_row.created_at,
                message_id: target_row.id,
            };
            updated_session = state
                .mutate_session_if_dirty(sess.user_id, move |cur| {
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
                    }
                    should_update
                })
                .await?;
        }
        state
            .conversation_summary_cache
            .clear_unread_attention(cid);
        return Ok(updated_session.is_some());
    }

    let inserted = state
        .supabase
        .rpc_mark_conversation_read_up_to(&sess.supabase_access_token, sess.user_id, cid, target_mid)
        .await?;
    state
        .conversation_summary_cache
        .clear_unread_attention(cid);
    Ok(inserted > 0)
}

#[tauri::command]
pub async fn message_load_initial(
    state: State<'_, AppState>,
    conversation_id: String,
    limit: u32,
) -> Result<InitialConversationLoadDto, AppError> {
    message_load_initial_core(&state, &conversation_id, limit).await
}

#[tauri::command]
pub async fn message_list(
    state: State<'_, AppState>,
    conversation_id: String,
    limit: u32,
    before: Option<String>,
    before_id: Option<String>,
) -> Result<Vec<MessageDto>, AppError> {
    message_list_core(&state, &conversation_id, limit, before, before_id).await
}

pub async fn message_list_around_core(
    state: &AppState,
    conversation_id: &str,
    target_message_id: &str,
    window: u32,
) -> Result<Vec<MessageDto>, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    let target_mid = Uuid::parse_str(target_message_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid target message ID"))?;

    let (rows, pins, conv_meta) = tokio::try_join!(
        async {
            state
                .supabase
                .list_messages_around(&sess.supabase_access_token, cid, target_mid, window)
                .await
                .map_err(AppError::from)
        },
        async {
            Ok::<_, AppError>(
                state
                    .supabase
                    .list_pinned_messages(&sess.supabase_access_token, sess.user_id, cid)
                    .await
                    .unwrap_or_default(),
            )
        },
        resolve_conversation_meta(state, &sess, cid),
    )?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    fetch_wave2_and_hydrate_page(state, &sess, cid, conv_meta, rows, &pins, &[]).await
}

#[tauri::command]
pub async fn message_list_around(
    state: State<'_, AppState>,
    conversation_id: String,
    target_message_id: String,
    window: Option<u32>,
) -> Result<Vec<MessageDto>, AppError> {
    message_list_around_core(
        &state,
        &conversation_id,
        &target_message_id,
        window.unwrap_or(50),
    )
    .await
}

pub async fn message_forward_core(
    state: &AppState,
    source_conversation_id: &str,
    message_ids: &[String],
    target_conversation_id: &str,
) -> Result<Vec<MessageDto>, AppError> {
    if message_ids.is_empty() {
        return Err(AppError::new(
            "INVALID_BATCH",
            "Select at least one message to forward.",
        ));
    }
    if message_ids.len() > 50 {
        return Err(AppError::new(
            "BATCH_TOO_LARGE",
            "Cannot forward more than 50 messages at once.",
        ));
    }

    let sess = state.ensure_active_session().await?;
    let source_cid = Uuid::parse_str(source_conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid source conversation ID"))?;
    let target_cid = Uuid::parse_str(target_conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid target conversation ID"))?;

    let mut msg_uuids = Vec::with_capacity(message_ids.len());
    let mut seen = HashSet::new();
    for raw in message_ids {
        let mid = Uuid::parse_str(raw.trim())
            .map_err(|_| AppError::new("INVALID_ID", "Invalid message ID"))?;
        if seen.insert(mid) {
            msg_uuids.push(mid);
        }
    }

    // Verify caller membership in both source and target conversations.
    let (src_members, tgt_members, target_conv, rows) = tokio::try_join!(
        state
            .supabase
            .list_conversation_members(&sess.supabase_access_token, source_cid),
        state
            .supabase
            .list_conversation_members(&sess.supabase_access_token, target_cid),
        state
            .supabase
            .get_conversation_by_id(&sess.supabase_access_token, target_cid),
        state
            .supabase
            .get_messages_by_ids(&sess.supabase_access_token, &msg_uuids),
    )?;

    if !src_members.iter().any(|m| m.user_id == sess.user_id)
        || !tgt_members.iter().any(|m| m.user_id == sess.user_id)
    {
        return Err(AppError::new(
            "FORBIDDEN",
            "You must be a member of both source and target conversations.",
        ));
    }

    let mut row_map: HashMap<Uuid, MessageRow> = HashMap::with_capacity(rows.len());
    for r in rows {
        if r.conversation_id == source_cid {
            row_map.insert(r.id, r);
        }
    }

    let mut ordered_rows = Vec::with_capacity(msg_uuids.len());
    for mid in &msg_uuids {
        let row = row_map
            .remove(mid)
            .ok_or_else(|| AppError::new("NOT_FOUND", "Message not found in source conversation."))?;
        if row.is_removed {
            return Err(AppError::new(
                "MESSAGE_REMOVED",
                "Removed messages cannot be forwarded.",
            ));
        }
        ordered_rows.push(row);
    }

    // Pass 1 (fail-closed): decrypt and verify ALL selected messages + attachments before sending any.
    let sender_ids: Vec<Uuid> = ordered_rows
        .iter()
        .map(|r| r.sender_id)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let needed_epochs: Vec<i32> = ordered_rows
        .iter()
        .map(|r| r.epoch)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let (profiles, epoch_keys) = tokio::try_join!(
        get_profiles_cached(state, &sess.supabase_access_token, &sender_ids),
        preload_conversation_epochs(state, &sess, source_cid, &needed_epochs),
    )?;

    struct VerifiedForwardItem {
        text: Option<String>,
        attachment: Option<(AttachmentMetadata, std::sync::Arc<Zeroizing<Vec<u8>>>)>,
    }

    let mut verified_items = Vec::with_capacity(ordered_rows.len());
    for row in &ordered_rows {
        let (Some(n), Some(c), Some(s)) = (&row.nonce, &row.ciphertext, &row.signature) else {
            return Err(AppError::new(
                "VERIFICATION_FAILED",
                "Cannot forward an unverified message.",
            ));
        };
        let ep_key = epoch_keys.get(&row.epoch).ok_or_else(|| {
            AppError::new("VERIFICATION_FAILED", "Missing epoch key for forwarded message.")
        })?;
        let sender_prof = profiles.get(&row.sender_id).ok_or_else(|| {
            AppError::new("VERIFICATION_FAILED", "Missing sender profile.")
        })?;
        let sender_pub = to_fixed_32(&sender_prof.public_sign_key)?;
        let env = verify_and_decrypt_message(
            source_cid,
            row.id,
            row.epoch,
            ep_key,
            &sender_pub,
            n,
            c,
            s,
        )
        .map_err(|_| {
            AppError::new(
                "VERIFICATION_FAILED",
                "Cannot forward a message that fails integrity verification.",
            )
        })?;

        if env.expires_at != row.expires_at {
            return Err(AppError::new(
                "VERIFICATION_FAILED",
                "Cannot forward a message that fails integrity verification.",
            ));
        }
        if row.expires_at.is_some_and(|exp| exp <= Utc::now()) {
            return Err(AppError::new(
                "MESSAGE_EXPIRED",
                "Expired messages cannot be forwarded.",
            ));
        }
        if env.system_notice.is_some() {
            return Err(AppError::new(
                "INVALID_STATE",
                "System notices cannot be forwarded.",
            ));
        }
        if env.poll.is_some() {
            return Err(AppError::new("INVALID_STATE", "Polls cannot be forwarded."));
        }

        let verified_att = if let Some(att_meta) = env.attachment {
            let (entry, _) = load_verified_media_bytes(state, source_cid, row.id).await?;
            Some((att_meta, entry.bytes))
        } else {
            None
        };

        verified_items.push(VerifiedForwardItem {
            text: env.text,
            attachment: verified_att,
        });
    }

    // Pass 2: re-encrypt under target conversation's active epoch key with is_forwarded = true.
    let (target_epoch, target_epoch_key) =
        ensure_group_rekeyed_for_send(state, &sess, &target_conv).await?;

    let cached_prof = state.profile_cache.get(sess.user_id);
    let (sender_username, sender_display_name, sender_avatar_path) = match cached_prof {
        Some(p) => (p.username, p.display_name, p.avatar_path),
        None => (
            sess.username.clone(),
            sess.display_name.clone(),
            sess.avatar_path.clone(),
        ),
    };
    let sender_avatar_url = resolve_avatar_url(&sender_avatar_path);

    let mut out_dtos = Vec::with_capacity(verified_items.len());
    for item in verified_items {
        let new_mid = Uuid::new_v4();
        let fwd_expires_at =
            compute_message_expires_at(target_conv.disappearing_ttl_seconds, Utc::now());
        let mut new_att_meta: Option<AttachmentMetadata> = None;
        let mut new_media_path: Option<String> = None;

        if let Some((orig_meta, raw_bytes)) = item.attachment {
            let enc_media = encrypt_media_attachment(
                target_cid,
                new_mid,
                target_epoch,
                &target_epoch_key,
                raw_bytes.as_slice(),
            )
            .map_err(|_| AppError::new("CRYPTO_ERROR", "Forwarded media encryption failed"))?;
            let obj_path = format!("{target_cid}/{new_mid}.enc");
            state
                .supabase
                .upload_storage_object(
                    &sess.supabase_access_token,
                    "chat-media",
                    &obj_path,
                    "application/octet-stream",
                    enc_media.ciphertext,
                )
                .await?;
            state.media_cache.insert_with_expiry(
                target_cid,
                new_mid,
                orig_meta.mime_type.clone(),
                raw_bytes,
                fwd_expires_at,
            );
            new_att_meta = Some(AttachmentMetadata {
                mime_type: orig_meta.mime_type,
                file_name: sanitize_download_filename(&orig_meta.file_name),
                size_bytes: orig_meta.size_bytes,
                media_nonce: B64.encode(enc_media.media_nonce),
                media_sha256: B64.encode(enc_media.media_sha256),
                is_spoiler: orig_meta.is_spoiler,
                width: orig_meta.width,
                height: orig_meta.height,
            });
            new_media_path = Some(obj_path);
        }

        let env = EncryptedMessageEnvelope {
            text: item.text.clone(),
            attachment: new_att_meta.clone(),
            reply_to_message_id: None,
            reply_quote_text: None,
            reply_to_expires_at: None,
            is_forwarded: true,
            poll: None,
            link_preview: None,
            expires_at: fwd_expires_at,
            system_notice: None,
        };
        let enc_msg = encrypt_and_sign_message(
            target_cid,
            new_mid,
            target_epoch,
            &target_epoch_key,
            &sess.ed25519_private_key,
            &env,
        )
        .map_err(|_| AppError::new("CRYPTO_ERROR", "Forwarded message encryption failed"))?;

        let row = MessageRow {
            id: new_mid,
            conversation_id: target_cid,
            sender_id: sess.user_id,
            epoch: target_epoch,
            nonce: Some(enc_msg.nonce.to_vec()),
            ciphertext: Some(enc_msg.ciphertext),
            signature: Some(enc_msg.signature.to_vec()),
            media_object_path: new_media_path.clone(),
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            expires_at: env.expires_at,
            created_at: Utc::now(),
        };
        let inserted = state
            .supabase
            .insert_message(&sess.supabase_access_token, &row)
            .await?;
        state
            .recent_sent_ids
            .lock()
            .expect("recent_sent_ids")
            .put(new_mid, Instant::now());

        let att_dto = if let (Some(att_meta), Some(obj_path)) = (new_att_meta, new_media_path) {
            state.media_descriptor_cache.insert(
                target_cid,
                new_mid,
                MediaDescriptor {
                    epoch: target_epoch,
                    media_object_path: obj_path,
                    attachment: att_meta.clone(),
                    expires_at: fwd_expires_at,
                },
            );
            Some(build_attachment_dto(target_cid, new_mid, &att_meta))
        } else {
            None
        };

        let dto = MessageDto {
            id: inserted.id.to_string(),
            conversation_id: inserted.conversation_id.to_string(),
            sender_id: inserted.sender_id.to_string(),
            sender_username: sender_username.clone(),
            sender_display_name: sender_display_name.clone(),
            sender_avatar_url: sender_avatar_url.clone(),
            epoch: inserted.epoch,
            status: DecryptionStatus::Verified,
            text: item.text,
            attachment: att_dto,
            reply_to: None,
            is_forwarded: true,
            is_pinned: false,
            pinned_at: None,
            pinned_by_display_name: None,
            is_edited: false,
            edited_at: None,
            is_removed: false,
            removed_at: None,
            created_at: inserted.created_at,
            seen_by: Vec::new(),
            reactions: Vec::new(),
            poll: None,
            link_preview: None,
            expires_at: fwd_expires_at,
            system_notice: None,
        };
        state.search_index.upsert_dto(&dto);
        out_dtos.push(dto);
    }

    Ok(out_dtos)
}

#[tauri::command]
pub async fn message_forward(
    state: State<'_, AppState>,
    source_conversation_id: String,
    message_ids: Vec<String>,
    target_conversation_id: String,
) -> Result<Vec<MessageDto>, AppError> {
    message_forward_core(
        &state,
        &source_conversation_id,
        &message_ids,
        &target_conversation_id,
    )
    .await
}

#[tauri::command]
pub async fn message_send<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    conversation_id: String,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
    pasted_blob_id: Option<String>,
    link_preview: Option<LinkPreviewDto>,
    reply_quote_text: Option<String>,
    attachment_is_spoiler: Option<bool>,
    attachment_width: Option<u32>,
    attachment_height: Option<u32>,
) -> Result<MessageDto, AppError> {
    let dto = message_send_full_core(
        &state,
        &conversation_id,
        text,
        attachment_path,
        reply_to_message_id,
        pasted_attachment,
        pasted_blob_id,
        None,
        link_preview,
        reply_quote_text,
        attachment_is_spoiler.unwrap_or(false),
        attachment_width,
        attachment_height,
    )
    .await?;
    let _ = app.emit("realtime:message_upsert", &dto);
    Ok(dto)
}

#[tauri::command]
pub async fn message_edit<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    message_id: String,
    new_text: String,
) -> Result<MessageDto, AppError> {
    let dto = message_edit_core(&state, &message_id, &new_text).await?;
    let _ = app.emit("realtime:message_upsert", &dto);
    Ok(dto)
}

#[tauri::command]
pub async fn message_remove<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    message_id: String,
) -> Result<MessageDto, AppError> {
    let dto = message_remove_core(&state, &message_id).await?;
    let _ = app.emit("realtime:message_upsert", &dto);
    let _ = app.emit(
        "realtime:pins_changed",
        serde_json::json!({ "conversation_id": dto.conversation_id }),
    );
    Ok(dto)
}

#[tauri::command]
pub async fn message_remove_batch<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    conversation_id: String,
    message_ids: Vec<String>,
) -> Result<BatchRemoveMessagesDto, AppError> {
    let res = message_remove_batch_core(&state, &conversation_id, message_ids).await?;
    for dto in &res.updated_messages {
        let _ = app.emit("realtime:message_upsert", dto);
    }
    if !res.updated_messages.is_empty() {
        let _ = app.emit(
            "realtime:pins_changed",
            serde_json::json!({ "conversation_id": conversation_id }),
        );
    }
    Ok(res)
}

#[tauri::command]
pub async fn message_mark_seen<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    conversation_id: String,
    up_to_message_id: String,
) -> Result<(), AppError> {
    if message_mark_seen_core(&state, &conversation_id, &up_to_message_id).await? {
        refresh_taskbar_badge(&app, &state).await;
    }
    Ok(())
}

