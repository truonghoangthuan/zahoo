use super::*;

pub async fn get_seen_receipts_for_messages(
    state: &AppState,
    conversation_id: Uuid,
    message_ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<SeenReceiptDto>>, AppError> {
    let sess = state.ensure_active_session().await?;
    build_seen_map_for_messages(state, &sess.supabase_access_token, conversation_id, message_ids)
        .await
}

pub(super) async fn resolve_reply_preview(
    state: &AppState,
    row: &MessageRow,
    parent_id: Uuid,
    reply_quote_text: Option<&str>,
    reply_to_expires_at: Option<DateTime<Utc>>,
) -> Result<MessageReplyPreviewDto, ()> {
    if parent_id == row.id {
        return Err(());
    }
    let sess = state.active_session().map_err(|_| ())?;
    let Ok(parent_row) = state
        .supabase
        .get_message(&sess.supabase_access_token, parent_id)
        .await
    else {
        let missing_status = if reply_to_expires_at.is_some_and(|exp| exp <= Utc::now()) {
            DecryptionStatus::Expired
        } else {
            DecryptionStatus::VerificationFailed
        };
        return Ok(MessageReplyPreviewDto {
            message_id: parent_id.to_string(),
            sender_id: String::new(),
            sender_display_name: "Unknown".to_string(),
            status: missing_status,
            text: None,
            quoted_text: None,
            has_attachment: false,
            attachment_mime: None,
            attachment_is_spoiler: false,
            is_edited: false,
        });
    };

    if parent_row.conversation_id != row.conversation_id {
        return Err(());
    }

    let sender_display_name = get_profile_cached(state, &sess.supabase_access_token, parent_row.sender_id)
        .await
        .map(|p| p.display_name)
        .unwrap_or_else(|_| "Member".to_string());

    if parent_row.is_removed {
        return Ok(MessageReplyPreviewDto {
            message_id: parent_id.to_string(),
            sender_id: parent_row.sender_id.to_string(),
            sender_display_name,
            status: DecryptionStatus::Removed,
            text: None,
            quoted_text: None,
            has_attachment: false,
            attachment_mime: None,
            attachment_is_spoiler: false,
            is_edited: parent_row.is_edited,
        });
    }

    let failed_preview = MessageReplyPreviewDto {
        message_id: parent_id.to_string(),
        sender_id: parent_row.sender_id.to_string(),
        sender_display_name: sender_display_name.clone(),
        status: DecryptionStatus::VerificationFailed,
        text: None,
        quoted_text: None,
        has_attachment: false,
        attachment_mime: None,
        attachment_is_spoiler: false,
        is_edited: parent_row.is_edited,
    };

    let (Some(n), Some(c), Some(s)) =
        (&parent_row.nonce, &parent_row.ciphertext, &parent_row.signature)
    else {
        return Ok(failed_preview);
    };
    let Ok(epoch_key) = ensure_epoch_key(state, parent_row.conversation_id, parent_row.epoch).await
    else {
        return Ok(failed_preview);
    };
    let Ok(sender_prof) = get_profile_cached(state, &sess.supabase_access_token, parent_row.sender_id).await
    else {
        return Ok(failed_preview);
    };
    let Ok(sender_sign_pub) = to_fixed_32(&sender_prof.public_sign_key) else {
        return Ok(failed_preview);
    };

    match verify_and_decrypt_message(
        parent_row.conversation_id,
        parent_row.id,
        parent_row.epoch,
        &epoch_key,
        &sender_sign_pub,
        n,
        c,
        s,
    ) {
        Ok(env) => {
            if env.expires_at != parent_row.expires_at {
                return Ok(failed_preview);
            }
            if parent_row.expires_at.is_some_and(|exp| exp <= Utc::now()) {
                return Ok(MessageReplyPreviewDto {
                    message_id: parent_id.to_string(),
                    sender_id: parent_row.sender_id.to_string(),
                    sender_display_name,
                    status: DecryptionStatus::Expired,
                    text: None,
                    quoted_text: None,
                    has_attachment: false,
                    attachment_mime: None,
                    attachment_is_spoiler: false,
                    is_edited: parent_row.is_edited,
                });
            }
            Ok(MessageReplyPreviewDto {
                message_id: parent_id.to_string(),
                sender_id: parent_row.sender_id.to_string(),
                sender_display_name,
                status: DecryptionStatus::Verified,
                text: env
                    .text
                    .map(|t| crate::commands::spoiler::mask_spoilers(&t))
                    .or_else(|| env.poll.as_ref().map(|p| format!("Poll: {}", p.question))),
                quoted_text: verified_reply_quote(reply_quote_text),
                has_attachment: env.attachment.is_some(),
                attachment_is_spoiler: env.attachment.as_ref().is_some_and(|a| a.is_spoiler),
                attachment_mime: env.attachment.map(|a| a.mime_type),
                is_edited: parent_row.is_edited,
            })
        }
        Err(_) => Ok(failed_preview),
    }
}

pub(super) async fn resolve_conversation_meta(
    state: &AppState,
    sess: &DpapiProtectedSession,
    cid: Uuid,
) -> Result<crate::state::ConversationMeta, AppError> {
    if let Some(meta) = state
        .conversation_summary_cache
        .get_meta(cid)
        .filter(|m| !m.member_ids.is_empty())
    {
        return Ok(meta);
    }
    let (conv, members) = tokio::try_join!(
        state
            .supabase
            .get_conversation_by_id(&sess.supabase_access_token, cid),
        state
            .supabase
            .list_conversation_members(&sess.supabase_access_token, cid),
    )?;
    let is_self_note = crate::commands::is_self_conversation(&conv, &members, sess.user_id);
    let meta = crate::state::ConversationMeta {
        is_group: conv.is_group,
        is_self_note,
        host_id: conv.host_id,
        member_ids: members.into_iter().map(|m| m.user_id).collect(),
        updated_at: conv.updated_at,
    };
    state
        .conversation_summary_cache
        .insert_meta(cid, meta.clone());
    Ok(meta)
}

pub(super) fn build_seen_map_from_rows(
    reads: &[crate::supabase::MessageReadRow],
    profiles: &HashMap<Uuid, crate::supabase::ProfileRow>,
) -> HashMap<Uuid, Vec<SeenReceiptDto>> {
    let mut out: HashMap<Uuid, Vec<SeenReceiptDto>> = HashMap::new();
    for r in reads {
        if let Some(prof) = profiles.get(&r.user_id) {
            let avatar_url = resolve_avatar_url(&prof.avatar_path);
            out.entry(r.message_id).or_default().push(SeenReceiptDto {
                user_id: r.user_id.to_string(),
                username: prof.username.clone(),
                display_name: prof.display_name.clone(),
                avatar_url,
                seen_at: r.seen_at,
            });
        }
    }
    out
}

pub(super) async fn build_seen_map_for_messages(
    state: &AppState,
    access_token: &str,
    conversation_id: Uuid,
    message_ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<SeenReceiptDto>>, AppError> {
    if message_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let reads = state
        .supabase
        .list_message_reads_for_messages(access_token, conversation_id, message_ids)
        .await?;
    let reader_ids: Vec<Uuid> = reads.iter().map(|r| r.user_id).collect();
    let profiles = get_profiles_cached(state, access_token, &reader_ids).await?;
    Ok(build_seen_map_from_rows(&reads, &profiles))
}

pub(super) async fn decrypt_message_row_with_options(
    state: &AppState,
    row: MessageRow,
    is_new_insert: bool,
) -> Result<MessageDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let msg_id = row.id;
    let conv_id = row.conversation_id;
    if is_new_insert {
        let empty_pins = HashMap::new();
        return decrypt_message_row_with_context(
            state,
            &sess,
            row,
            &empty_pins,
            Vec::new(),
            true,
        )
        .await;
    }
    let single_msg_ids = [msg_id];
    let ((_, pinned_map), seen_map, reactions_res) = tokio::join!(
        resolve_pinned_map(state, conv_id),
        build_seen_map_for_messages(state, &sess.supabase_access_token, conv_id, &single_msg_ids),
        hydrate_reactions_for_message(state, &sess, conv_id, msg_id),
    );
    let seen_by = seen_map?.get(&msg_id).cloned().unwrap_or_default();
    let mut dto =
        decrypt_message_row_with_context(state, &sess, row, &pinned_map, seen_by, false).await?;
    if !dto.is_removed && dto.status == DecryptionStatus::Verified {
        if let Ok(reactions) = reactions_res {
            dto.reactions = reactions;
        }
    }
    Ok(dto)
}

pub(crate) async fn decrypt_message_row(
    state: &AppState,
    row: MessageRow,
) -> Result<MessageDto, AppError> {
    decrypt_message_row_with_options(state, row, false).await
}

fn evict_failed_message_caches(state: &AppState, row: &MessageRow) {
    state.media_cache.remove(row.conversation_id, row.id);
    state.media_descriptor_cache.remove(row.conversation_id, row.id);
    state.search_index.remove_message(row.conversation_id, row.id);
}

pub(super) async fn decrypt_message_row_with_context(
    state: &AppState,
    sess: &DpapiProtectedSession,
    row: MessageRow,
    pinned_map: &HashMap<Uuid, (PinnedMessageRow, String)>,
    seen_by: Vec<SeenReceiptDto>,
    is_new_insert: bool,
) -> Result<MessageDto, AppError> {
    if row.is_removed {
        let sender = get_profile_cached(state, &sess.supabase_access_token, row.sender_id).await?;
        let sender_avatar_url = resolve_avatar_url(&sender.avatar_path);
        state.media_cache.remove(row.conversation_id, row.id);
        state.media_descriptor_cache.remove(row.conversation_id, row.id);
        state.search_index.remove_message(row.conversation_id, row.id);
        return Ok(MessageDto {
            id: row.id.to_string(),
            conversation_id: row.conversation_id.to_string(),
            sender_id: row.sender_id.to_string(),
            sender_username: sender.username,
            sender_display_name: sender.display_name,
            sender_avatar_url,
            epoch: row.epoch,
            status: DecryptionStatus::Removed,
            text: None,
            attachment: None,
            reply_to: None,
            is_forwarded: false,
            is_pinned: false,
            pinned_at: None,
            pinned_by_display_name: None,
            is_edited: row.is_edited,
            edited_at: row.edited_at,
            is_removed: true,
            removed_at: row.removed_at,
            created_at: row.created_at,
            seen_by,
            reactions: Vec::new(),
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        });
    }

    if super::is_message_expired(row.expires_at, Utc::now()) {
        let sender = get_profile_cached(state, &sess.supabase_access_token, row.sender_id).await?;
        let sender_avatar_url = resolve_avatar_url(&sender.avatar_path);
        state.media_cache.remove(row.conversation_id, row.id);
        state.media_descriptor_cache.remove(row.conversation_id, row.id);
        state.search_index.remove_message(row.conversation_id, row.id);
        return Ok(empty_status_message_dto(
            row,
            DecryptionStatus::Expired,
            sender.username,
            sender.display_name,
            sender_avatar_url,
            seen_by,
        ));
    }

    let (sender, epoch_key_res) = tokio::join!(
        get_profile_cached(state, &sess.supabase_access_token, row.sender_id),
        ensure_epoch_key(state, row.conversation_id, row.epoch),
    );
    let sender = sender?;
    let sender_avatar_url = resolve_avatar_url(&sender.avatar_path);

    let (Some(nonce), Some(ciphertext), Some(signature)) =
        (&row.nonce, &row.ciphertext, &row.signature)
    else {
        evict_failed_message_caches(state, &row);
        return Ok(failed_message_dto(row, sender.username, sender.display_name, sender_avatar_url, seen_by));
    };

    let Ok(epoch_key) = epoch_key_res else {
        evict_failed_message_caches(state, &row);
        return Ok(failed_message_dto(row, sender.username, sender.display_name, sender_avatar_url, seen_by));
    };

    let Ok(sender_sign_pub) = to_fixed_32(&sender.public_sign_key) else {
        evict_failed_message_caches(state, &row);
        return Ok(failed_message_dto(row, sender.username, sender.display_name, sender_avatar_url, seen_by));
    };

    let envelope = match verify_and_decrypt_message(
        row.conversation_id,
        row.id,
        row.epoch,
        &epoch_key,
        &sender_sign_pub,
        nonce,
        ciphertext,
        signature,
    ) {
        Ok(env) if env.expires_at == row.expires_at => env,
        _ => {
            evict_failed_message_caches(state, &row);
            return Ok(failed_message_dto(
                row,
                sender.username,
                sender.display_name,
                sender_avatar_url,
                seen_by,
            ));
        }
    };

    let reply_to = if let Some(parent_id) = envelope.reply_to_message_id {
        match resolve_reply_preview(
            state,
            &row,
            parent_id,
            envelope.reply_quote_text.as_deref(),
            envelope.reply_to_expires_at,
        )
        .await
        {
            Ok(preview) => Some(preview),
            Err(()) => {
                evict_failed_message_caches(state, &row);
                return Ok(failed_message_dto(
                    row,
                    sender.username,
                    sender.display_name,
                    sender_avatar_url,
                    seen_by,
                ));
            }
        }
    } else {
        None
    };

    if envelope.attachment.is_some()
        && !row.media_object_path.as_deref().is_some_and(|p| {
            crate::supabase::storage::is_canonical_message_media_path(
                row.conversation_id,
                row.id,
                p,
            )
        })
    {
        evict_failed_message_caches(state, &row);
        return Ok(failed_message_dto(
            row,
            sender.username,
            sender.display_name,
            sender_avatar_url,
            seen_by,
        ));
    }

    let mut attachment_dto = None;
    if let (Some(att_meta), Some(obj_path)) = (&envelope.attachment, &row.media_object_path) {
        state.media_descriptor_cache.insert(
            row.conversation_id,
            row.id,
            MediaDescriptor {
                epoch: row.epoch,
                media_object_path: obj_path.clone(),
                attachment: att_meta.clone(),
                expires_at: envelope.expires_at,
            },
        );

        attachment_dto = Some(build_attachment_dto(row.conversation_id, row.id, att_meta));
    }

    let poll_dto = if let Some(poll_def) = envelope.poll {
        let meta = resolve_conversation_meta(state, sess, row.conversation_id).await?;
        if !meta.is_group {
            evict_failed_message_caches(state, &row);
            return Ok(failed_message_dto(
                row,
                sender.username,
                sender.display_name,
                sender_avatar_url,
                seen_by,
            ));
        }
        if is_new_insert {
            Some(build_empty_poll_state(&poll_def))
        } else {
            let active_member_ids: HashSet<Uuid> = meta.member_ids.into_iter().collect();
            let mut hydrated = hydrate_polls_for_messages(
                state,
                sess,
                row.conversation_id,
                true,
                meta.host_id,
                &active_member_ids,
                &[(row.id, row.sender_id, poll_def)],
            )
            .await?;
            hydrated.remove(&row.id)
        }
    } else {
        None
    };

    let (is_pinned, pinned_at, pinned_by_display_name) = match pinned_map.get(&row.id) {
        Some((pin, name)) => (true, Some(pin.pinned_at), Some(name.clone())),
        None => (false, None, None),
    };

    let dto = MessageDto {
        id: row.id.to_string(),
        conversation_id: row.conversation_id.to_string(),
        sender_id: row.sender_id.to_string(),
        sender_username: sender.username,
        sender_display_name: sender.display_name,
        sender_avatar_url,
        epoch: row.epoch,
        status: DecryptionStatus::Verified,
        text: envelope.text,
        attachment: attachment_dto,
        reply_to,
        is_forwarded: envelope.is_forwarded,
        is_pinned,
        pinned_at,
        pinned_by_display_name,
        is_edited: row.is_edited,
        edited_at: row.edited_at,
        is_removed: false,
        removed_at: None,
        created_at: row.created_at,
        seen_by,
        reactions: Vec::new(),
        poll: poll_dto,
        link_preview: envelope.link_preview.map(to_link_preview_dto),
        expires_at: envelope.expires_at,
        system_notice: envelope.system_notice.as_ref().map(system_notice_to_dto),
    };
    state.search_index.upsert_dto(&dto);
    Ok(dto)
}

pub(super) fn empty_status_message_dto(
    row: MessageRow,
    status: DecryptionStatus,
    sender_username: String,
    sender_display_name: String,
    sender_avatar_url: Option<String>,
    seen_by: Vec<SeenReceiptDto>,
) -> MessageDto {
    let expires_at = if status == DecryptionStatus::Expired {
        row.expires_at
    } else {
        None
    };
    MessageDto {
        id: row.id.to_string(),
        conversation_id: row.conversation_id.to_string(),
        sender_id: row.sender_id.to_string(),
        sender_username,
        sender_display_name,
        sender_avatar_url,
        epoch: row.epoch,
        status,
        text: None,
        attachment: None,
        reply_to: None,
        is_forwarded: false,
        is_pinned: false,
        pinned_at: None,
        pinned_by_display_name: None,
        is_edited: row.is_edited,
        edited_at: row.edited_at,
        is_removed: false,
        removed_at: None,
        created_at: row.created_at,
        seen_by,
        reactions: Vec::new(),
        poll: None,
        link_preview: None,
        expires_at,
        system_notice: None,
    }
}

pub(super) fn failed_message_dto(
    row: MessageRow,
    sender_username: String,
    sender_display_name: String,
    sender_avatar_url: Option<String>,
    seen_by: Vec<SeenReceiptDto>,
) -> MessageDto {
    empty_status_message_dto(
        row,
        DecryptionStatus::VerificationFailed,
        sender_username,
        sender_display_name,
        sender_avatar_url,
        seen_by,
    )
}

pub async fn fetch_and_decrypt_single_message_with_digest(
    state: &AppState,
    conversation_id: Uuid,
    message_id: Uuid,
    is_new_insert: bool,
) -> Result<(MessageDto, Option<[u8; 32]>), AppError> {
    let sess = state.ensure_active_session().await?;
    let row = state
        .supabase
        .get_message(&sess.supabase_access_token, message_id)
        .await?;
    if row.conversation_id != conversation_id {
        return Err(AppError::new(
            "FORBIDDEN",
            "Message does not belong to this conversation.",
        ));
    }
    let digest = match (&row.nonce, &row.ciphertext, &row.signature) {
        (Some(n), Some(ct), Some(sig)) => Some(crate::state::summary_payload_digest(n, ct, sig)),
        _ => None,
    };
    let dto = decrypt_message_row_with_options(state, row, is_new_insert).await?;
    Ok((dto, digest))
}

pub async fn fetch_and_decrypt_single_message(
    state: &AppState,
    conversation_id: Uuid,
    message_id: Uuid,
    is_new_insert: bool,
) -> Result<MessageDto, AppError> {
    let (dto, _) = fetch_and_decrypt_single_message_with_digest(
        state,
        conversation_id,
        message_id,
        is_new_insert,
    )
    .await?;
    Ok(dto)
}

pub(super) async fn unwrap_and_cache_epoch_rows(
    state: &AppState,
    sess: &DpapiProtectedSession,
    key_rows: Vec<crate::supabase::ConversationMemberKeyRow>,
    keys_by_conv: &mut HashMap<Uuid, HashMap<i32, [u8; 32]>>,
) -> Result<(), AppError> {
    if key_rows.is_empty() {
        return Ok(());
    }
    let dist_ids: Vec<Uuid> = key_rows
        .iter()
        .map(|k| k.distributor_id)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let dist_profiles =
        get_profiles_cached(state, &sess.supabase_access_token, &dist_ids).await?;

    let mut newly_unwrapped: Vec<(Uuid, i32, [u8; 32])> = Vec::new();
    for kr in key_rows {
        let conv_map = keys_by_conv.entry(kr.conversation_id).or_default();
        if conv_map.contains_key(&kr.epoch) {
            continue;
        }
        let Some(dist) = dist_profiles.get(&kr.distributor_id) else {
            continue;
        };
        if let Some(unwrapped) = crate::commands::conversations::try_unwrap_epoch_key_row(
            &kr,
            sess.user_id,
            &sess.x25519_private_key,
            &dist.public_sign_key,
        ) {
            conv_map.insert(kr.epoch, unwrapped);
            newly_unwrapped.push((kr.conversation_id, kr.epoch, unwrapped));
        }
    }
    if !newly_unwrapped.is_empty() {
        let _ = state
            .mutate_session_if_dirty(sess.user_id, move |cur| {
                let mut changed = false;
                for (cid, ep, k) in newly_unwrapped {
                    let cache_k = epoch_cache_key(cid, ep);
                    if !cur.cached_epoch_keys.contains_key(&cache_k) {
                        cur.cached_epoch_keys.insert(cache_k, k);
                        changed = true;
                    }
                }
                changed
            })
            .await?;
    }
    Ok(())
}

pub(super) async fn preload_multi_conversation_epochs(
    state: &AppState,
    sess: &DpapiProtectedSession,
    epochs_by_conv: &HashMap<Uuid, HashSet<i32>>,
) -> Result<HashMap<Uuid, HashMap<i32, [u8; 32]>>, AppError> {
    let mut keys_by_conv: HashMap<Uuid, HashMap<i32, [u8; 32]>> = HashMap::new();
    let mut missing_cids: Vec<Uuid> = Vec::new();
    for (&cid, epochs) in epochs_by_conv {
        let conv_map = keys_by_conv.entry(cid).or_default();
        let mut missing = false;
        for &ep in epochs {
            if let Some(k) = sess.cached_epoch_keys.get(&epoch_cache_key(cid, ep)) {
                conv_map.insert(ep, *k);
            } else {
                missing = true;
            }
        }
        if missing {
            missing_cids.push(cid);
        }
    }
    if !missing_cids.is_empty() {
        let key_rows = state
            .supabase
            .list_member_keys_for_conversations(&sess.supabase_access_token, &missing_cids, sess.user_id)
            .await?;
        unwrap_and_cache_epoch_rows(state, sess, key_rows, &mut keys_by_conv).await?;
    }
    Ok(keys_by_conv)
}

pub(super) async fn preload_conversation_epochs(
    state: &AppState,
    sess: &DpapiProtectedSession,
    cid: Uuid,
    needed_epochs: &[i32],
) -> Result<HashMap<i32, [u8; 32]>, AppError> {
    let mut epoch_keys: HashMap<i32, [u8; 32]> = HashMap::new();
    let mut missing = false;
    for &ep in needed_epochs {
        if let Some(k) = sess.cached_epoch_keys.get(&epoch_cache_key(cid, ep)) {
            epoch_keys.insert(ep, *k);
        } else {
            missing = true;
        }
    }
    if !missing {
        return Ok(epoch_keys);
    }

    let key_rows = state
        .supabase
        .list_member_keys_for_recipient(&sess.supabase_access_token, cid, sess.user_id)
        .await?;
    let mut by_conv = HashMap::new();
    by_conv.insert(cid, epoch_keys);
    unwrap_and_cache_epoch_rows(state, sess, key_rows, &mut by_conv).await?;
    Ok(by_conv.remove(&cid).unwrap_or_default())
}

pub(super) fn decrypt_envelope_in_memory(
    row: &MessageRow,
    epoch_keys: &HashMap<i32, [u8; 32]>,
    profiles: &HashMap<Uuid, crate::supabase::ProfileRow>,
) -> Option<EncryptedMessageEnvelope> {
    if row.is_removed {
        return None;
    }
    let (Some(nonce), Some(ciphertext), Some(signature)) =
        (&row.nonce, &row.ciphertext, &row.signature)
    else {
        return None;
    };
    let epoch_key = epoch_keys.get(&row.epoch)?;
    let sender = profiles.get(&row.sender_id)?;
    let sender_sign_pub = to_fixed_32(&sender.public_sign_key).ok()?;
    verify_and_decrypt_message(
        row.conversation_id,
        row.id,
        row.epoch,
        epoch_key,
        &sender_sign_pub,
        nonce,
        ciphertext,
        signature,
    )
    .ok()
    .filter(|env| env.expires_at == row.expires_at)
}

pub(super) fn build_reply_preview_from_parent(
    parent_row: &MessageRow,
    parent_env: Option<&EncryptedMessageEnvelope>,
    reply_quote_text: Option<&str>,
    reply_to_expires_at: Option<DateTime<Utc>>,
    profiles: &HashMap<Uuid, crate::supabase::ProfileRow>,
) -> MessageReplyPreviewDto {
    let sender_display_name = profiles
        .get(&parent_row.sender_id)
        .map(|p| p.display_name.clone())
        .unwrap_or_else(|| "Member".to_string());
    if parent_row.is_removed {
        return MessageReplyPreviewDto {
            message_id: parent_row.id.to_string(),
            sender_id: parent_row.sender_id.to_string(),
            sender_display_name,
            status: DecryptionStatus::Removed,
            text: None,
            quoted_text: None,
            has_attachment: false,
            attachment_mime: None,
            attachment_is_spoiler: false,
            is_edited: parent_row.is_edited,
        };
    }
    match parent_env {
        Some(env)
            if env.expires_at == parent_row.expires_at
                && (reply_to_expires_at.is_none() || parent_row.expires_at == reply_to_expires_at) =>
        {
            if parent_row.expires_at.is_some_and(|exp| exp <= Utc::now()) {
                MessageReplyPreviewDto {
                    message_id: parent_row.id.to_string(),
                    sender_id: parent_row.sender_id.to_string(),
                    sender_display_name,
                    status: DecryptionStatus::Expired,
                    text: None,
                    quoted_text: None,
                    has_attachment: false,
                    attachment_mime: None,
                    attachment_is_spoiler: false,
                    is_edited: parent_row.is_edited,
                }
            } else {
                MessageReplyPreviewDto {
                    message_id: parent_row.id.to_string(),
                    sender_id: parent_row.sender_id.to_string(),
                    sender_display_name,
                    status: DecryptionStatus::Verified,
                    text: env
                        .text
                        .as_deref()
                        .map(crate::commands::spoiler::mask_spoilers)
                        .or_else(|| env.poll.as_ref().map(|p| format!("Poll: {}", p.question))),
                    quoted_text: verified_reply_quote(reply_quote_text),
                    has_attachment: env.attachment.is_some(),
                    attachment_mime: env.attachment.as_ref().map(|a| a.mime_type.clone()),
                    attachment_is_spoiler: env.attachment.as_ref().is_some_and(|a| a.is_spoiler),
                    is_edited: parent_row.is_edited,
                }
            }
        }
        _ => MessageReplyPreviewDto {
            message_id: parent_row.id.to_string(),
            sender_id: parent_row.sender_id.to_string(),
            sender_display_name,
            status: DecryptionStatus::VerificationFailed,
            text: None,
            quoted_text: None,
            has_attachment: false,
            attachment_mime: None,
            attachment_is_spoiler: false,
            is_edited: parent_row.is_edited,
        },
    }
}

pub(super) struct Wave2HydrationData {
    conv_meta: crate::state::ConversationMeta,
    profiles: HashMap<Uuid, crate::supabase::ProfileRow>,
    epoch_keys: HashMap<i32, [u8; 32]>,
    read_rows: Vec<crate::supabase::MessageReadRow>,
    reaction_rows: Vec<crate::supabase::MessageReactionRow>,
    poll_votes: Vec<crate::supabase::PollVoteRow>,
    poll_closures: Vec<crate::supabase::PollClosureRow>,
}

pub(super) fn decrypt_pass1_rows(
    rows: Vec<MessageRow>,
    epoch_keys: &HashMap<i32, [u8; 32]>,
    profiles: &HashMap<Uuid, crate::supabase::ProfileRow>,
) -> (
    Vec<(MessageRow, Option<EncryptedMessageEnvelope>, bool)>,
    HashMap<Uuid, (MessageRow, Option<EncryptedMessageEnvelope>)>,
    HashSet<Uuid>,
) {
    let in_page_ids: HashSet<Uuid> = rows.iter().map(|r| r.id).collect();
    let mut pass1 = Vec::with_capacity(rows.len());
    let mut in_page_decoded = HashMap::with_capacity(rows.len());
    let mut off_page_reply_set = HashSet::new();

    for row in rows {
        let env = decrypt_envelope_in_memory(&row, epoch_keys, profiles);
        let mut self_ref_failed = false;
        if let Some(ref e) = env {
            if let Some(pid) = e.reply_to_message_id {
                if pid == row.id {
                    self_ref_failed = true;
                } else if !in_page_ids.contains(&pid) {
                    off_page_reply_set.insert(pid);
                }
            }
        }
        in_page_decoded.insert(row.id, (row.clone(), env.clone()));
        pass1.push((row, env, self_ref_failed));
    }

    (pass1, in_page_decoded, off_page_reply_set)
}

pub(super) async fn hydrate_messages_with_wave2(
    state: &AppState,
    sess: &DpapiProtectedSession,
    cid: Uuid,
    rows: Vec<MessageRow>,
    pinned_map: &HashMap<Uuid, (PinnedMessageRow, String)>,
    mut wave2: Wave2HydrationData,
) -> Result<Vec<MessageDto>, AppError> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let missing_senders: Vec<Uuid> = rows
        .iter()
        .map(|r| r.sender_id)
        .filter(|id| !wave2.profiles.contains_key(id))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let missing_epochs: Vec<i32> = rows
        .iter()
        .filter(|r| !r.is_removed && !wave2.epoch_keys.contains_key(&r.epoch))
        .map(|r| r.epoch)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();

    if !missing_senders.is_empty() || !missing_epochs.is_empty() {
        let (extra_profs, extra_eps) = tokio::try_join!(
            async {
                if missing_senders.is_empty() {
                    Ok(HashMap::new())
                } else {
                    get_profiles_cached(state, &sess.supabase_access_token, &missing_senders).await
                }
            },
            async {
                if missing_epochs.is_empty() {
                    Ok(HashMap::new())
                } else {
                    preload_conversation_epochs(state, sess, cid, &missing_epochs).await
                }
            }
        )?;
        wave2.profiles.extend(extra_profs);
        wave2.epoch_keys.extend(extra_eps);
    }

    // Pass 1: verify & decrypt all rows in memory (offload batches >= 16 to spawn_blocking).
    let (pass1, in_page_decoded, off_page_reply_set) = if rows.len() >= 16 {
        let eps = wave2.epoch_keys.clone();
        let profs = wave2.profiles.clone();
        tokio::task::spawn_blocking(move || decrypt_pass1_rows(rows, &eps, &profs))
            .await
            .map_err(|_| AppError::new("CRYPTO_ERROR", "Message decryption task failed"))?
    } else {
        decrypt_pass1_rows(rows, &wave2.epoch_keys, &wave2.profiles)
    };

    // Wave 3 (conditional): fetch off-page reply rows + any missing profiles/epochs across replies, reads, reactions, polls.
    let mut off_page_decoded: HashMap<Uuid, (MessageRow, Option<EncryptedMessageEnvelope>)> =
        HashMap::new();
    let off_rows = if off_page_reply_set.is_empty() {
        Vec::new()
    } else {
        let off_ids: Vec<Uuid> = off_page_reply_set.into_iter().collect();
        state
            .supabase
            .get_messages_by_ids(&sess.supabase_access_token, &off_ids)
            .await?
    };

    let mut w3_missing_users: HashSet<Uuid> = HashSet::new();
    let mut w3_missing_epochs: HashSet<i32> = HashSet::new();
    for r in &off_rows {
        if r.conversation_id == cid {
            if !wave2.profiles.contains_key(&r.sender_id) {
                w3_missing_users.insert(r.sender_id);
            }
            if !r.is_removed && !wave2.epoch_keys.contains_key(&r.epoch) {
                w3_missing_epochs.insert(r.epoch);
            }
        }
    }
    for r in &wave2.read_rows {
        if !wave2.profiles.contains_key(&r.user_id) {
            w3_missing_users.insert(r.user_id);
        }
    }
    for r in &wave2.reaction_rows {
        if !wave2.profiles.contains_key(&r.user_id) {
            w3_missing_users.insert(r.user_id);
        }
        if !wave2.epoch_keys.contains_key(&r.epoch) {
            w3_missing_epochs.insert(r.epoch);
        }
    }
    for v in &wave2.poll_votes {
        if !wave2.profiles.contains_key(&v.user_id) {
            w3_missing_users.insert(v.user_id);
        }
        if !wave2.epoch_keys.contains_key(&v.epoch) {
            w3_missing_epochs.insert(v.epoch);
        }
    }
    for c in &wave2.poll_closures {
        if !wave2.profiles.contains_key(&c.closed_by) {
            w3_missing_users.insert(c.closed_by);
        }
    }

    if !w3_missing_users.is_empty() || !w3_missing_epochs.is_empty() {
        let missing_u_vec: Vec<Uuid> = w3_missing_users.into_iter().collect();
        let missing_e_vec: Vec<i32> = w3_missing_epochs.into_iter().collect();
        let (extra_profs, extra_eps) = tokio::try_join!(
            async {
                if missing_u_vec.is_empty() {
                    Ok(HashMap::new())
                } else {
                    get_profiles_cached(state, &sess.supabase_access_token, &missing_u_vec).await
                }
            },
            async {
                if missing_e_vec.is_empty() {
                    Ok(HashMap::new())
                } else {
                    preload_conversation_epochs(state, sess, cid, &missing_e_vec).await
                }
            }
        )?;
        wave2.profiles.extend(extra_profs);
        wave2.epoch_keys.extend(extra_eps);
    }

    for r in off_rows {
        let decoded = if r.conversation_id == cid {
            decrypt_envelope_in_memory(&r, &wave2.epoch_keys, &wave2.profiles)
        } else {
            None
        };
        off_page_decoded.insert(r.id, (r, decoded));
    }

    let mut seen_map = build_seen_map_from_rows(&wave2.read_rows, &wave2.profiles);
    let mut reactions_map = aggregate_reaction_rows(
        cid,
        sess.user_id,
        &wave2.reaction_rows,
        &wave2.profiles,
        &wave2.epoch_keys,
    );

    let now = Utc::now();
    let poll_defs: Vec<(Uuid, Uuid, crate::crypto::aead::PollDefinitionEnvelope)> = pass1
        .iter()
        .filter_map(|(r, maybe_env, self_ref_failed)| {
            if r.is_removed || *self_ref_failed || super::is_message_expired(r.expires_at, now) {
                return None;
            }
            maybe_env
                .as_ref()
                .and_then(|env| env.poll.clone())
                .map(|p| (r.id, r.sender_id, p))
        })
        .collect();
    let conv_is_group = wave2.conv_meta.is_group;
    let active_member_ids: HashSet<Uuid> = wave2.conv_meta.member_ids.iter().copied().collect();
    let mut polls_map = if conv_is_group && !poll_defs.is_empty() {
        aggregate_poll_rows(
            cid,
            sess.user_id,
            true,
            wave2.conv_meta.host_id,
            &active_member_ids,
            &poll_defs,
            &wave2.poll_votes,
            &wave2.poll_closures,
            &wave2.profiles,
            &wave2.epoch_keys,
        )
    } else {
        HashMap::new()
    };

    let profiles = wave2.profiles;
    // Pass 2: assemble MessageDto list with fail-closed reply & attachment invariants.
    let mut out = Vec::with_capacity(pass1.len());
    for (row, maybe_env, self_ref_failed) in pass1 {
        let seen_by = seen_map.remove(&row.id).unwrap_or_default();
        let sender = profiles.get(&row.sender_id);
        let sender_username = sender
            .map(|p| p.username.clone())
            .unwrap_or_else(|| "member".to_string());
        let sender_display_name = sender
            .map(|p| p.display_name.clone())
            .unwrap_or_else(|| "Member".to_string());
        let sender_avatar_url = sender.and_then(|p| resolve_avatar_url(&p.avatar_path));

        if row.is_removed {
            state.media_cache.remove(row.conversation_id, row.id);
            state.media_descriptor_cache.remove(row.conversation_id, row.id);
            state.search_index.remove_message(row.conversation_id, row.id);
            out.push(MessageDto {
                id: row.id.to_string(),
                conversation_id: row.conversation_id.to_string(),
                sender_id: row.sender_id.to_string(),
                sender_username,
                sender_display_name,
                sender_avatar_url,
                epoch: row.epoch,
                status: DecryptionStatus::Removed,
                text: None,
                attachment: None,
                reply_to: None,
                is_forwarded: false,
                is_pinned: false,
                pinned_at: None,
                pinned_by_display_name: None,
                is_edited: row.is_edited,
                edited_at: row.edited_at,
                is_removed: true,
                removed_at: row.removed_at,
                created_at: row.created_at,
                seen_by,
                reactions: Vec::new(),
                poll: None,
                link_preview: None,
                expires_at: None,
                system_notice: None,
            });
            continue;
        }

        if super::is_message_expired(row.expires_at, now) {
            state.media_cache.remove(row.conversation_id, row.id);
            state.media_descriptor_cache.remove(row.conversation_id, row.id);
            state.search_index.remove_message(row.conversation_id, row.id);
            out.push(empty_status_message_dto(
                row,
                DecryptionStatus::Expired,
                sender_username,
                sender_display_name,
                sender_avatar_url,
                seen_by,
            ));
            continue;
        }

        if self_ref_failed {
            evict_failed_message_caches(state, &row);
            out.push(failed_message_dto(
                row,
                sender_username,
                sender_display_name,
                sender_avatar_url,
                seen_by,
            ));
            continue;
        }

        let Some(envelope) = maybe_env else {
            evict_failed_message_caches(state, &row);
            out.push(failed_message_dto(
                row,
                sender_username,
                sender_display_name,
                sender_avatar_url,
                seen_by,
            ));
            continue;
        };

        let mut cross_conv_failed = false;
        let reply_to = if let Some(parent_id) = envelope.reply_to_message_id {
            if let Some((p_row, p_env)) = in_page_decoded
                .get(&parent_id)
                .or_else(|| off_page_decoded.get(&parent_id))
            {
                if p_row.conversation_id != row.conversation_id {
                    cross_conv_failed = true;
                    None
                } else {
                    Some(build_reply_preview_from_parent(
                        p_row,
                        p_env.as_ref(),
                        envelope.reply_quote_text.as_deref(),
                        envelope.reply_to_expires_at,
                        &profiles,
                    ))
                }
            } else {
                let missing_status = if envelope
                    .reply_to_expires_at
                    .is_some_and(|exp| exp <= Utc::now())
                {
                    DecryptionStatus::Expired
                } else {
                    DecryptionStatus::VerificationFailed
                };
                Some(MessageReplyPreviewDto {
                    message_id: parent_id.to_string(),
                    sender_id: String::new(),
                    sender_display_name: "Unknown".to_string(),
                    status: missing_status,
                    text: None,
                    quoted_text: None,
                    has_attachment: false,
                    attachment_mime: None,
                    attachment_is_spoiler: false,
                    is_edited: false,
                })
            }
        } else {
            None
        };

        if cross_conv_failed
            || (envelope.attachment.is_some()
                && !row.media_object_path.as_deref().is_some_and(|p| {
                    crate::supabase::storage::is_canonical_message_media_path(
                        row.conversation_id,
                        row.id,
                        p,
                    )
                }))
            || (!conv_is_group && envelope.poll.is_some())
        {
            evict_failed_message_caches(state, &row);
            out.push(failed_message_dto(
                row,
                sender_username,
                sender_display_name,
                sender_avatar_url,
                seen_by,
            ));
            continue;
        }

        let mut attachment_dto = None;
        if let (Some(att_meta), Some(obj_path)) = (&envelope.attachment, &row.media_object_path) {
            state.media_descriptor_cache.insert(
                row.conversation_id,
                row.id,
                MediaDescriptor {
                    epoch: row.epoch,
                    media_object_path: obj_path.clone(),
                    attachment: att_meta.clone(),
                    expires_at: envelope.expires_at,
                },
            );
            attachment_dto = Some(build_attachment_dto(row.conversation_id, row.id, att_meta));
        }

        let (is_pinned, pinned_at, pinned_by_display_name) = match pinned_map.get(&row.id) {
            Some((pin, name)) => (true, Some(pin.pinned_at), Some(name.clone())),
            None => (false, None, None),
        };

        out.push(MessageDto {
            id: row.id.to_string(),
            conversation_id: row.conversation_id.to_string(),
            sender_id: row.sender_id.to_string(),
            sender_username,
            sender_display_name,
            sender_avatar_url,
            epoch: row.epoch,
            status: DecryptionStatus::Verified,
            text: envelope.text,
            attachment: attachment_dto,
            reply_to,
            is_forwarded: envelope.is_forwarded,
            is_pinned,
            pinned_at,
            pinned_by_display_name,
            is_edited: row.is_edited,
            edited_at: row.edited_at,
            is_removed: false,
            removed_at: None,
            created_at: row.created_at,
            seen_by,
            reactions: reactions_map.remove(&row.id).unwrap_or_default(),
            poll: polls_map.remove(&row.id),
            link_preview: envelope.link_preview.map(to_link_preview_dto),
            expires_at: envelope.expires_at,
            system_notice: envelope.system_notice.as_ref().map(system_notice_to_dto),
        });
    }

    state.search_index.upsert_dtos(&out);
    Ok(out)
}

/// Shared batched decryption + reply resolution used by `message_list_pinned_core`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn hydrate_messages_batched(
    state: &AppState,
    sess: &DpapiProtectedSession,
    cid: Uuid,
    rows: Vec<MessageRow>,
    pinned_map: &HashMap<Uuid, (PinnedMessageRow, String)>,
    profiles: HashMap<Uuid, crate::supabase::ProfileRow>,
    seen_map: HashMap<Uuid, Vec<SeenReceiptDto>>,
    epoch_keys: HashMap<i32, [u8; 32]>,
) -> Result<Vec<MessageDto>, AppError> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let msg_ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let (conv_meta, reaction_rows) = tokio::try_join!(
        resolve_conversation_meta(state, sess, cid),
        async {
            state
                .supabase
                .list_reactions_for_messages(&sess.supabase_access_token, cid, &msg_ids)
                .await
                .map_err(AppError::from)
        },
    )?;
    let (poll_votes, poll_closures) = if conv_meta.is_group {
        tokio::try_join!(
            state
                .supabase
                .list_poll_votes_for_messages(&sess.supabase_access_token, cid, &msg_ids),
            state
                .supabase
                .list_poll_closures_for_messages(&sess.supabase_access_token, cid, &msg_ids),
        )?
    } else {
        (Vec::new(), Vec::new())
    };
    let mut out = hydrate_messages_with_wave2(
        state,
        sess,
        cid,
        rows,
        pinned_map,
        Wave2HydrationData {
            conv_meta,
            profiles,
            epoch_keys,
            read_rows: Vec::new(),
            reaction_rows,
            poll_votes,
            poll_closures,
        },
    )
    .await?;
    for dto in &mut out {
        if let Ok(mid) = Uuid::parse_str(&dto.id) {
            if let Some(seen) = seen_map.get(&mid) {
                dto.seen_by = seen.clone();
            }
        }
    }
    Ok(out)
}

pub(super) async fn fetch_wave2_and_hydrate_page(
    state: &AppState,
    sess: &DpapiProtectedSession,
    cid: Uuid,
    conv_meta: crate::state::ConversationMeta,
    page_rows: Vec<MessageRow>,
    pins: &[PinnedMessageRow],
    off_page_pin_ids: &[Uuid],
) -> Result<Vec<MessageDto>, AppError> {
    let mut all_msg_ids: Vec<Uuid> = page_rows.iter().map(|r| r.id).collect();
    all_msg_ids.extend_from_slice(off_page_pin_ids);

    let mut preload_user_ids: HashSet<Uuid> = page_rows.iter().map(|r| r.sender_id).collect();
    for p in pins {
        preload_user_ids.insert(p.pinned_by);
    }
    let preload_user_vec: Vec<Uuid> = preload_user_ids.into_iter().collect();
    let needed_epochs: Vec<i32> = page_rows
        .iter()
        .filter(|r| !r.is_removed)
        .map(|r| r.epoch)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();

    // Wave 2: off-page pin rows + sender/pinner profiles + reads + epochs + reactions + group polls concurrently.
    let (
        off_pin_rows,
        profiles,
        read_rows,
        epoch_keys,
        reaction_rows,
        poll_votes,
        poll_closures,
    ) = tokio::try_join!(
        async {
            if off_page_pin_ids.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .supabase
                    .get_messages_by_ids(&sess.supabase_access_token, off_page_pin_ids)
                    .await
                    .map_err(AppError::from)
            }
        },
        get_profiles_cached(state, &sess.supabase_access_token, &preload_user_vec),
        async {
            if all_msg_ids.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .supabase
                    .list_message_reads_for_messages(
                        &sess.supabase_access_token,
                        cid,
                        &all_msg_ids,
                    )
                    .await
                    .map_err(AppError::from)
            }
        },
        preload_conversation_epochs(state, sess, cid, &needed_epochs),
        async {
            if all_msg_ids.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .supabase
                    .list_reactions_for_messages(
                        &sess.supabase_access_token,
                        cid,
                        &all_msg_ids,
                    )
                    .await
                    .map_err(AppError::from)
            }
        },
        async {
            if !conv_meta.is_group || all_msg_ids.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .supabase
                    .list_poll_votes_for_messages(
                        &sess.supabase_access_token,
                        cid,
                        &all_msg_ids,
                    )
                    .await
                    .map_err(AppError::from)
            }
        },
        async {
            if !conv_meta.is_group || all_msg_ids.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .supabase
                    .list_poll_closures_for_messages(
                        &sess.supabase_access_token,
                        cid,
                        &all_msg_ids,
                    )
                    .await
                    .map_err(AppError::from)
            }
        },
    )?;

    let mut pinned_map: HashMap<Uuid, (PinnedMessageRow, String)> =
        HashMap::with_capacity(pins.len());
    for pin in pins {
        let name = profiles
            .get(&pin.pinned_by)
            .map(|p| p.display_name.clone())
            .unwrap_or_else(|| "Member".to_string());
        pinned_map.insert(pin.message_id, (pin.clone(), name));
    }

    let mut combined_rows = page_rows;
    for r in off_pin_rows {
        if r.conversation_id == cid && !r.is_removed {
            combined_rows.push(r);
        }
    }

    hydrate_messages_with_wave2(
        state,
        sess,
        cid,
        combined_rows,
        &pinned_map,
        Wave2HydrationData {
            conv_meta,
            profiles,
            epoch_keys,
            read_rows,
            reaction_rows,
            poll_votes,
            poll_closures,
        },
    )
    .await
}

pub async fn message_load_initial_core(
    state: &AppState,
    conversation_id: &str,
    limit: u32,
) -> Result<InitialConversationLoadDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;

    // Wave 1: messages + pinned metadata + conversation metadata concurrently.
    let (page_rows, pins, conv_meta) = tokio::try_join!(
        async {
            state
                .supabase
                .list_messages(&sess.supabase_access_token, cid, limit, None, None)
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

    let page_ids: HashSet<Uuid> = page_rows.iter().map(|r| r.id).collect();
    let page_count = page_rows.len();

    let off_page_pin_ids: Vec<Uuid> = pins
        .iter()
        .map(|p| p.message_id)
        .filter(|id| !page_ids.contains(id))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();

    let mut hydrated = fetch_wave2_and_hydrate_page(
        state,
        &sess,
        cid,
        conv_meta,
        page_rows,
        &pins,
        &off_page_pin_ids,
    )
    .await?;

    let off_pin_dtos: Vec<MessageDto> = hydrated.split_off(page_count);
    let messages = hydrated;

    let mut dto_by_id: HashMap<String, MessageDto> = HashMap::new();
    for m in &messages {
        dto_by_id.insert(m.id.clone(), m.clone());
    }
    for m in off_pin_dtos {
        dto_by_id.insert(m.id.clone(), m);
    }

    let mut pinned_messages = Vec::new();
    for pin in pins {
        let mid_str = pin.message_id.to_string();
        let Some(dto) = dto_by_id.get(&mid_str) else {
            continue;
        };
        if dto.is_removed || dto.status != DecryptionStatus::Verified {
            continue;
        }
        let pinner_name = dto
            .pinned_by_display_name
            .clone()
            .unwrap_or_else(|| "Member".to_string());
        pinned_messages.push(PinnedMessageDto {
            conversation_id: cid.to_string(),
            message_id: mid_str,
            pinned_by_id: pin.pinned_by.to_string(),
            pinned_by_display_name: pinner_name,
            pinned_at: pin.pinned_at,
            message: dto.clone(),
        });
    }

    Ok(InitialConversationLoadDto {
        messages,
        pinned_messages,
    })
}

pub async fn message_list_core(
    state: &AppState,
    conversation_id: &str,
    limit: u32,
    before: Option<String>,
    before_id: Option<String>,
) -> Result<Vec<MessageDto>, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    let before_dt = before
        .as_deref()
        .map(DateTime::parse_from_rfc3339)
        .transpose()
        .map_err(|_| AppError::new("INVALID_CURSOR", "Invalid pagination cursor"))?
        .map(|dt| dt.with_timezone(&Utc));
    let before_uuid = match before_id.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(
            Uuid::parse_str(raw.trim())
                .map_err(|_| AppError::new("INVALID_CURSOR", "Invalid pagination cursor ID"))?,
        ),
        _ => None,
    };

    // Wave 1 (scroll-up pagination skips redundant list_pinned_messages).
    let (rows, conv_meta) = tokio::try_join!(
        async {
            state
                .supabase
                .list_messages(&sess.supabase_access_token, cid, limit, before_dt, before_uuid)
                .await
                .map_err(AppError::from)
        },
        resolve_conversation_meta(state, &sess, cid),
    )?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    fetch_wave2_and_hydrate_page(state, &sess, cid, conv_meta, rows, &[], &[]).await
}

