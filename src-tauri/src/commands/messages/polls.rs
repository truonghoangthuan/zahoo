use std::collections::{HashMap, HashSet};

use chrono::Utc;
use tauri::State;
use uuid::Uuid;

use crate::commands::conversations::ensure_epoch_key;
use crate::commands::{
    get_profile_cached, get_profiles_cached, resolve_avatar_url, AppError, AppState, MessageDto,
    PollOptionStateDto, PollStateDto, PollVoterDto,
};
use crate::crypto::aead::{
    encrypt_and_sign_message, encrypt_and_sign_poll_vote, sign_poll_close,
    validate_poll_definition, validate_poll_vote_indices, verify_and_decrypt_message,
    verify_and_decrypt_poll_vote, verify_poll_close, EncryptedMessageEnvelope,
    EncryptedPollVoteEnvelope, PollDefinitionEnvelope,
};
use crate::platform::dpapi::DpapiProtectedSession;
use crate::supabase::{MessageRow, PollClosureRow, PollVoteRow};

use super::{ensure_group_rekeyed_for_send, preload_conversation_epochs};

pub(super) fn build_empty_poll_state(poll_def: &PollDefinitionEnvelope) -> PollStateDto {
    PollStateDto {
        question: poll_def.question.clone(),
        allow_multiple: poll_def.allow_multiple,
        options: poll_def
            .options
            .iter()
            .enumerate()
            .map(|(idx, label)| PollOptionStateDto {
                index: idx as u8,
                label: label.clone(),
                vote_count: 0,
                voted_by_me: false,
                voters: Vec::new(),
            })
            .collect(),
        total_voters: 0,
        is_closed: false,
        closed_by_id: None,
        closed_by_display_name: None,
        closed_at: None,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn aggregate_poll_rows(
    conversation_id: Uuid,
    current_user_id: Uuid,
    conv_is_group: bool,
    conv_host_id: Option<Uuid>,
    active_member_ids: &HashSet<Uuid>,
    poll_defs: &[(Uuid, Uuid, PollDefinitionEnvelope)],
    votes: &[PollVoteRow],
    closures: &[PollClosureRow],
    profiles: &HashMap<Uuid, crate::supabase::ProfileRow>,
    epoch_keys: &HashMap<i32, [u8; 32]>,
) -> HashMap<Uuid, PollStateDto> {
    if !conv_is_group || poll_defs.is_empty() {
        return HashMap::new();
    }

    let creator_by_msg: HashMap<Uuid, Uuid> = poll_defs
        .iter()
        .map(|(mid, creator_id, _)| (*mid, *creator_id))
        .collect();

    let mut closure_by_msg: HashMap<Uuid, (Uuid, String, chrono::DateTime<Utc>)> = HashMap::new();
    for c in closures {
        let Some(&creator_id) = creator_by_msg.get(&c.message_id) else {
            continue;
        };
        if c.closed_by != creator_id && conv_host_id != Some(c.closed_by) {
            continue;
        }
        let Some(profile) = profiles.get(&c.closed_by) else {
            continue;
        };
        let Ok(pub_sign): Result<[u8; 32], _> = profile.public_sign_key.as_slice().try_into() else {
            continue;
        };
        if !verify_poll_close(
            conversation_id,
            c.message_id,
            c.closed_by,
            c.epoch,
            &pub_sign,
            &c.signature,
        ) {
            continue;
        }
        let should_replace = closure_by_msg
            .get(&c.message_id)
            .map(|(_, _, existing_at)| c.closed_at < *existing_at)
            .unwrap_or(true);
        if should_replace {
            closure_by_msg.insert(
                c.message_id,
                (c.closed_by, profile.display_name.clone(), c.closed_at),
            );
        }
    }

    let def_by_msg: HashMap<Uuid, &PollDefinitionEnvelope> = poll_defs
        .iter()
        .map(|(mid, _, def)| (*mid, def))
        .collect();

    let mut votes_by_msg_user: HashMap<(Uuid, Uuid), (chrono::DateTime<Utc>, String, Vec<u8>)> =
        HashMap::new();
    for row in votes {
        if !active_member_ids.contains(&row.user_id) {
            continue;
        }
        let Some(def) = def_by_msg.get(&row.message_id) else {
            continue;
        };
        if let Some((_, _, closed_at)) = closure_by_msg.get(&row.message_id) {
            if row.updated_at > *closed_at {
                continue;
            }
        }
        let Some(epoch_key) = epoch_keys.get(&row.epoch) else {
            continue;
        };
        let Some(profile) = profiles.get(&row.user_id) else {
            continue;
        };
        let Ok(pub_sign): Result<[u8; 32], _> = profile.public_sign_key.as_slice().try_into() else {
            continue;
        };
        let Ok(env) = verify_and_decrypt_poll_vote(
            conversation_id,
            row.message_id,
            row.user_id,
            row.epoch,
            epoch_key,
            &pub_sign,
            &row.nonce,
            &row.ciphertext,
            &row.signature,
            def.options.len(),
            def.allow_multiple,
        ) else {
            continue;
        };
        let key = (row.message_id, row.user_id);
        let should_replace = votes_by_msg_user
            .get(&key)
            .map(|(existing_at, _, _)| row.updated_at >= *existing_at)
            .unwrap_or(true);
        if should_replace {
            votes_by_msg_user.insert(
                key,
                (row.updated_at, profile.display_name.clone(), env.option_indices),
            );
        }
    }

    let mut votes_by_msg: HashMap<Uuid, Vec<(Uuid, String, Vec<u8>)>> = HashMap::new();
    for ((mid, uid), (_, display_name, indices)) in votes_by_msg_user {
        votes_by_msg
            .entry(mid)
            .or_default()
            .push((uid, display_name, indices));
    }

    let my_id_str = current_user_id.to_string();
    let mut out = HashMap::new();
    for (mid, _, def) in poll_defs {
        let mut option_voters: Vec<Vec<(Uuid, String)>> = vec![Vec::new(); def.options.len()];
        let mut distinct_voters: HashSet<Uuid> = HashSet::new();
        if let Some(msg_votes) = votes_by_msg.get(mid) {
            for (uid, display_name, indices) in msg_votes {
                distinct_voters.insert(*uid);
                for &opt_idx in indices {
                    if let Some(bucket) = option_voters.get_mut(usize::from(opt_idx)) {
                        if !bucket.iter().any(|(existing, _)| existing == uid) {
                            bucket.push((*uid, display_name.clone()));
                        }
                    }
                }
            }
        }

        let options = def
            .options
            .iter()
            .enumerate()
            .map(|(idx, label)| {
                let raw = &option_voters[idx];
                let voted_by_me = raw.iter().any(|(uid, _)| *uid == current_user_id);
                let mut voters: Vec<PollVoterDto> = raw
                    .iter()
                    .map(|(uid, name)| PollVoterDto {
                        user_id: uid.to_string(),
                        display_name: name.clone(),
                    })
                    .collect();
                voters.sort_by(|a, b| {
                    let a_me = a.user_id == my_id_str;
                    let b_me = b.user_id == my_id_str;
                    b_me.cmp(&a_me)
                        .then_with(|| a.display_name.to_lowercase().cmp(&b.display_name.to_lowercase()))
                        .then_with(|| a.user_id.cmp(&b.user_id))
                });
                PollOptionStateDto {
                    index: idx as u8,
                    label: label.clone(),
                    vote_count: u32::try_from(voters.len()).unwrap_or(u32::MAX),
                    voted_by_me,
                    voters,
                }
            })
            .collect();

        let closure = closure_by_msg.get(mid);
        out.insert(
            *mid,
            PollStateDto {
                question: def.question.clone(),
                allow_multiple: def.allow_multiple,
                options,
                total_voters: u32::try_from(distinct_voters.len()).unwrap_or(u32::MAX),
                is_closed: closure.is_some(),
                closed_by_id: closure.map(|(uid, _, _)| uid.to_string()),
                closed_by_display_name: closure.map(|(_, name, _)| name.clone()),
                closed_at: closure.map(|(_, _, at)| *at),
            },
        );
    }
    out
}

pub async fn hydrate_polls_for_messages(
    state: &AppState,
    sess: &DpapiProtectedSession,
    conversation_id: Uuid,
    conv_is_group: bool,
    conv_host_id: Option<Uuid>,
    active_member_ids: &HashSet<Uuid>,
    poll_defs: &[(Uuid, Uuid, PollDefinitionEnvelope)],
) -> Result<HashMap<Uuid, PollStateDto>, AppError> {
    if !conv_is_group || poll_defs.is_empty() {
        return Ok(HashMap::new());
    }

    let message_ids: Vec<Uuid> = poll_defs.iter().map(|(mid, _, _)| *mid).collect();
    let (votes, closures) = tokio::try_join!(
        state
            .supabase
            .list_poll_votes_for_messages(&sess.supabase_access_token, conversation_id, &message_ids),
        state
            .supabase
            .list_poll_closures_for_messages(&sess.supabase_access_token, conversation_id, &message_ids),
    )?;

    let mut user_ids_set: HashSet<Uuid> = HashSet::new();
    let mut epochs_set: HashSet<i32> = HashSet::new();
    for v in &votes {
        user_ids_set.insert(v.user_id);
        epochs_set.insert(v.epoch);
    }
    for c in &closures {
        user_ids_set.insert(c.closed_by);
    }
    let user_ids: Vec<Uuid> = user_ids_set.into_iter().collect();
    let epochs: Vec<i32> = epochs_set.into_iter().collect();

    let (profiles, epoch_keys) = tokio::try_join!(
        get_profiles_cached(state, &sess.supabase_access_token, &user_ids),
        preload_conversation_epochs(state, sess, conversation_id, &epochs),
    )?;

    Ok(aggregate_poll_rows(
        conversation_id,
        sess.user_id,
        conv_is_group,
        conv_host_id,
        active_member_ids,
        poll_defs,
        &votes,
        &closures,
        &profiles,
        &epoch_keys,
    ))
}

async fn load_verified_group_poll(
    state: &AppState,
    sess: &DpapiProtectedSession,
    cid: Uuid,
    mid: Uuid,
) -> Result<(crate::supabase::ConversationRow, HashSet<Uuid>, MessageRow, PollDefinitionEnvelope), AppError> {
    let (conv, members, msg) = tokio::try_join!(
        state
            .supabase
            .get_conversation_by_id(&sess.supabase_access_token, cid),
        state
            .supabase
            .list_conversation_members(&sess.supabase_access_token, cid),
        state.supabase.get_message(&sess.supabase_access_token, mid),
    )?;
    if !conv.is_group {
        return Err(AppError::new(
            "FORBIDDEN",
            "Polls are only available in group conversations.",
        ));
    }
    let active_member_ids: HashSet<Uuid> = members.iter().map(|m| m.user_id).collect();
    if !active_member_ids.contains(&sess.user_id) {
        return Err(AppError::new("FORBIDDEN", "Not a conversation member"));
    }
    if msg.conversation_id != cid || msg.is_removed {
        return Err(AppError::new("NOT_FOUND", "Poll message not found"));
    }
    if super::is_message_expired(msg.expires_at, Utc::now()) {
        return Err(AppError::new("MESSAGE_EXPIRED", "Poll message has expired."));
    }

    let (Some(ct), Some(n), Some(s)) = (&msg.ciphertext, &msg.nonce, &msg.signature) else {
        return Err(AppError::new("VERIFICATION_FAILED", "Poll integrity check failed"));
    };
    let (epoch_key, sender) = tokio::try_join!(
        ensure_epoch_key(state, cid, msg.epoch),
        get_profile_cached(state, &sess.supabase_access_token, msg.sender_id),
    )?;
    let sender_pub: [u8; 32] = sender
        .public_sign_key
        .as_slice()
        .try_into()
        .map_err(|_| AppError::new("VERIFICATION_FAILED", "Invalid sender key"))?;
    let env = verify_and_decrypt_message(cid, mid, msg.epoch, &epoch_key, &sender_pub, n, ct, s)
        .map_err(|_| AppError::new("VERIFICATION_FAILED", "Poll failed integrity verification"))?;
    if env.expires_at != msg.expires_at {
        return Err(AppError::new("VERIFICATION_FAILED", "Poll failed integrity verification"));
    }
    let poll_def = env
        .poll
        .ok_or_else(|| AppError::new("INVALID_STATE", "Target message is not a poll"))?;
    Ok((conv, active_member_ids, msg, poll_def))
}

async fn is_poll_closed_verified(
    state: &AppState,
    sess: &DpapiProtectedSession,
    cid: Uuid,
    mid: Uuid,
    creator_id: Uuid,
    host_id: Option<Uuid>,
) -> Result<bool, AppError> {
    let closures = state
        .supabase
        .list_poll_closures_for_messages(&sess.supabase_access_token, cid, &[mid])
        .await?;
    if closures.is_empty() {
        return Ok(false);
    }
    let closer_ids: Vec<Uuid> = closures
        .iter()
        .filter(|c| c.message_id == mid && (c.closed_by == creator_id || host_id == Some(c.closed_by)))
        .map(|c| c.closed_by)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if closer_ids.is_empty() {
        return Ok(false);
    }
    let profiles = get_profiles_cached(state, &sess.supabase_access_token, &closer_ids).await?;
    for c in closures {
        if c.message_id != mid || (c.closed_by != creator_id && host_id != Some(c.closed_by)) {
            continue;
        }
        let Some(prof) = profiles.get(&c.closed_by) else {
            continue;
        };
        let Ok(pub_sign): Result<[u8; 32], _> = prof.public_sign_key.as_slice().try_into() else {
            continue;
        };
        if verify_poll_close(cid, c.message_id, c.closed_by, c.epoch, &pub_sign, &c.signature) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub async fn hydrate_poll_for_message(
    state: &AppState,
    sess: &DpapiProtectedSession,
    conversation_id: Uuid,
    message_id: Uuid,
) -> Result<Option<PollStateDto>, AppError> {
    let Ok((conv, active_member_ids, msg, poll_def)) =
        load_verified_group_poll(state, sess, conversation_id, message_id).await
    else {
        return Ok(None);
    };
    let mut map = hydrate_polls_for_messages(
        state,
        sess,
        conversation_id,
        conv.is_group,
        conv.host_id,
        &active_member_ids,
        &[(msg.id, msg.sender_id, poll_def)],
    )
    .await?;
    Ok(map.remove(&message_id))
}

pub async fn poll_create_core(
    state: &AppState,
    conversation_id: &str,
    question: &str,
    options: Vec<String>,
    allow_multiple: bool,
) -> Result<MessageDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id.trim())
        .map_err(|_| AppError::new("INVALID_INPUT", "Invalid conversation_id"))?;

    let trimmed_q = question.trim().to_string();
    let trimmed_opts: Vec<String> = options.into_iter().map(|o| o.trim().to_string()).collect();
    let poll_def = PollDefinitionEnvelope {
        question: trimmed_q,
        options: trimmed_opts,
        allow_multiple,
    };
    if !validate_poll_definition(&poll_def) {
        return Err(AppError::new(
            "INVALID_INPUT",
            "Poll requires a 1-200 char question and 2-6 options (1-80 chars each).",
        ));
    }

    let conv = state
        .supabase
        .get_conversation_by_id(&sess.supabase_access_token, cid)
        .await?;
    if !conv.is_group {
        return Err(AppError::new(
            "FORBIDDEN",
            "Polls are only available in group conversations.",
        ));
    }

    let (active_epoch, epoch_key) = ensure_group_rekeyed_for_send(state, &sess, &conv).await?;

    let msg_id = Uuid::new_v4();
    let msg_expires_at = super::compute_message_expires_at(conv.disappearing_ttl_seconds, Utc::now());
    let envelope = EncryptedMessageEnvelope {
        text: None,
        attachment: None,
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: Some(poll_def.clone()),
        link_preview: None,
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
    .map_err(|_| AppError::new("CRYPTO_ERROR", "Poll encryption failed"))?;

    let row = state
        .supabase
        .insert_message(
            &sess.supabase_access_token,
            &MessageRow {
                id: msg_id,
                conversation_id: cid,
                sender_id: sess.user_id,
                epoch: active_epoch,
                ciphertext: Some(enc_msg.ciphertext),
                nonce: Some(enc_msg.nonce.to_vec()),
                signature: Some(enc_msg.signature.to_vec()),
                media_object_path: None,
                is_edited: false,
                edited_at: None,
                is_removed: false,
                removed_at: None,
                expires_at: msg_expires_at,
                created_at: Utc::now(),
            },
        )
        .await?;

    state
        .recent_sent_ids
        .lock()
        .expect("recent_sent_ids")
        .put(row.id, std::time::Instant::now());

    let my_profile = get_profile_cached(state, &sess.supabase_access_token, sess.user_id).await?;
    let dto = MessageDto {
        id: row.id.to_string(),
        conversation_id: row.conversation_id.to_string(),
        sender_id: row.sender_id.to_string(),
        sender_username: my_profile.username,
        sender_display_name: my_profile.display_name,
        sender_avatar_url: resolve_avatar_url(&my_profile.avatar_path),
        epoch: row.epoch,
        status: crate::crypto::aead::DecryptionStatus::Verified,
        text: None,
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
        created_at: row.created_at,
        seen_by: Vec::new(),
        reactions: Vec::new(),
        poll: Some(build_empty_poll_state(&poll_def)),
        link_preview: None,
        expires_at: msg_expires_at,
        system_notice: None,
    };
    state.search_index.upsert_dto(&dto);
    Ok(dto)
}

#[tauri::command]
pub async fn poll_create(
    state: State<'_, AppState>,
    conversation_id: String,
    question: String,
    options: Vec<String>,
    allow_multiple: bool,
) -> Result<MessageDto, AppError> {
    poll_create_core(&state, &conversation_id, &question, options, allow_multiple).await
}

pub async fn poll_vote_core(
    state: &AppState,
    conversation_id: &str,
    message_id: &str,
    option_indices: Vec<u8>,
) -> Result<PollStateDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id.trim())
        .map_err(|_| AppError::new("INVALID_INPUT", "Invalid conversation_id"))?;
    let mid = Uuid::parse_str(message_id.trim())
        .map_err(|_| AppError::new("INVALID_INPUT", "Invalid message_id"))?;

    let (conv, active_member_ids, msg, poll_def) =
        load_verified_group_poll(state, &sess, cid, mid).await?;

    if is_poll_closed_verified(state, &sess, cid, mid, msg.sender_id, conv.host_id).await? {
        return Err(AppError::new("POLL_CLOSED", "This poll has been closed."));
    }

    if option_indices.is_empty() {
        state
            .supabase
            .delete_poll_vote(&sess.supabase_access_token, cid, mid, sess.user_id)
            .await?;
    } else {
        if !validate_poll_vote_indices(
            &option_indices,
            poll_def.options.len(),
            poll_def.allow_multiple,
        ) {
            return Err(AppError::new(
                "INVALID_INPUT",
                "Invalid poll option selection.",
            ));
        }
        let (active_epoch, epoch_key) = ensure_group_rekeyed_for_send(state, &sess, &conv).await?;
        let enc = encrypt_and_sign_poll_vote(
            cid,
            mid,
            sess.user_id,
            active_epoch,
            &epoch_key,
            &sess.ed25519_private_key,
            &EncryptedPollVoteEnvelope { option_indices },
            poll_def.options.len(),
            poll_def.allow_multiple,
        )
        .map_err(|_| AppError::new("CRYPTO_ERROR", "Poll vote encryption failed"))?;

        state
            .supabase
            .upsert_poll_vote(
                &sess.supabase_access_token,
                &PollVoteRow {
                    conversation_id: cid,
                    message_id: mid,
                    user_id: sess.user_id,
                    epoch: active_epoch,
                    nonce: enc.nonce.to_vec(),
                    ciphertext: enc.ciphertext,
                    signature: enc.signature.to_vec(),
                    updated_at: Utc::now(),
                },
            )
            .await?;
    }

    let mut post_state = hydrate_polls_for_messages(
        state,
        &sess,
        cid,
        conv.is_group,
        conv.host_id,
        &active_member_ids,
        &[(msg.id, msg.sender_id, poll_def.clone())],
    )
    .await?;
    Ok(post_state
        .remove(&mid)
        .unwrap_or_else(|| build_empty_poll_state(&poll_def)))
}

#[tauri::command]
pub async fn poll_vote(
    state: State<'_, AppState>,
    conversation_id: String,
    message_id: String,
    option_indices: Vec<u8>,
) -> Result<PollStateDto, AppError> {
    poll_vote_core(&state, &conversation_id, &message_id, option_indices).await
}

pub async fn poll_close_core(
    state: &AppState,
    conversation_id: &str,
    message_id: &str,
) -> Result<PollStateDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id.trim())
        .map_err(|_| AppError::new("INVALID_INPUT", "Invalid conversation_id"))?;
    let mid = Uuid::parse_str(message_id.trim())
        .map_err(|_| AppError::new("INVALID_INPUT", "Invalid message_id"))?;

    let (conv, active_member_ids, msg, poll_def) =
        load_verified_group_poll(state, &sess, cid, mid).await?;
    if msg.sender_id != sess.user_id && conv.host_id != Some(sess.user_id) {
        return Err(AppError::new(
            "FORBIDDEN",
            "Only the poll creator or group host can close this poll.",
        ));
    }

    if is_poll_closed_verified(state, &sess, cid, mid, msg.sender_id, conv.host_id).await? {
        return Err(AppError::new("POLL_CLOSED", "This poll is already closed."));
    }

    let (active_epoch, _) = ensure_group_rekeyed_for_send(state, &sess, &conv).await?;
    let signature = sign_poll_close(cid, mid, sess.user_id, active_epoch, &sess.ed25519_private_key);
    state
        .supabase
        .insert_poll_closure(
            &sess.supabase_access_token,
            &PollClosureRow {
                conversation_id: cid,
                message_id: mid,
                closed_by: sess.user_id,
                epoch: active_epoch,
                signature: signature.to_vec(),
                closed_at: Utc::now(),
            },
        )
        .await?;

    let mut post_state = hydrate_polls_for_messages(
        state,
        &sess,
        cid,
        conv.is_group,
        conv.host_id,
        &active_member_ids,
        &[(msg.id, msg.sender_id, poll_def.clone())],
    )
    .await?;
    Ok(post_state
        .remove(&mid)
        .unwrap_or_else(|| build_empty_poll_state(&poll_def)))
}

#[tauri::command]
pub async fn poll_close(
    state: State<'_, AppState>,
    conversation_id: String,
    message_id: String,
) -> Result<PollStateDto, AppError> {
    poll_close_core(&state, &conversation_id, &message_id).await
}
