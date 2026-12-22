use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chrono::Utc;
use futures_util::stream::{self, StreamExt};
use tauri::{AppHandle, Emitter, Runtime, State};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::crypto::aead::{
    decrypt_chat_background_media, detect_image_mime, encrypt_and_sign_chat_background,
    encrypt_and_sign_group_topic, encrypt_and_sign_message, is_valid_disappearing_ttl,
    validate_group_topic, verify_and_decrypt_chat_background_meta,
    verify_and_decrypt_group_topic, verify_and_decrypt_message, DecryptionStatus,
    EncryptedMessageEnvelope, SystemNoticeEnvelope, MAX_CHAT_BACKGROUND_BYTES,
};
use crate::crypto::keys::{
    compute_channel_fingerprint, generate_epoch_key, unwrap_epoch_key_for_recipient,
    wrap_epoch_key_for_recipient, WrappedEpochKeyBundle,
};
use crate::platform::dpapi::{epoch_cache_key, ConversationAlertMode};
use crate::state::{summary_payload_digest, CachedPreview, CachedTopic, ConversationMeta};
use crate::supabase::postgrest::{EncryptedNoticeInput, WrappedKeyRpcItem};
use crate::supabase::{
    ConversationMemberKeyRow, ConversationMemberRow, ConversationRow,
};

use super::{
    detect_avatar_mime_bytes, get_profile_cached, get_profiles_cached, resolve_avatar_url,
    resolve_group_avatar_url, validate_group_name, AppError, AppState, ConversationDto,
    ConversationMemberDto,
};

const MAX_GROUP_MEMBERS: usize = 100;


mod epoch_keys;
mod lifecycle;
mod settings;
pub use epoch_keys::*;
pub use lifecycle::*;
pub use settings::*;

pub async fn load_conversation_dto(
    state: &AppState,
    conversation_id: Uuid,
) -> Result<ConversationDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let (conv, unread_map) = tokio::try_join!(
        state
            .supabase
            .get_conversation_by_id(&sess.supabase_access_token, conversation_id),
        state
            .supabase
            .rpc_get_unread_counts(&sess.supabase_access_token, sess.user_id)
    )?;
    let unread = unread_map.get(&conv.id).copied().unwrap_or(0);
    build_conversation_dto_with_unread(state, conv, unread).await
}

async fn build_conversation_dto(
    state: &AppState,
    conv: ConversationRow,
) -> Result<ConversationDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let unread_map = state
        .supabase
        .rpc_get_unread_counts(&sess.supabase_access_token, sess.user_id)
        .await
        .unwrap_or_default();
    let unread = unread_map.get(&conv.id).copied().unwrap_or(0);
    build_conversation_dto_with_unread(state, conv, unread).await
}

async fn build_conversation_dto_with_unread(
    state: &AppState,
    conv: ConversationRow,
    unread_count: u32,
) -> Result<ConversationDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let member_rows = state
        .supabase
        .list_conversation_members(&sess.supabase_access_token, conv.id)
        .await?;

    let is_self = super::is_self_conversation(&conv, &member_rows, sess.user_id);
    let member_ids: Vec<Uuid> = member_rows.iter().map(|m| m.user_id).collect();
    let mut profiles_map =
        get_profiles_cached(state, &sess.supabase_access_token, &member_ids).await?;
    let mut epoch_keys: HashMap<(Uuid, i32), [u8; 32]> = HashMap::new();

    let mut members = Vec::with_capacity(member_rows.len());
    for mr in member_rows {
        let profile = match profiles_map.get(&mr.user_id) {
            Some(p) => p.clone(),
            None => get_profile_cached(state, &sess.supabase_access_token, mr.user_id).await?,
        };
        let avatar_url = resolve_avatar_url(&profile.avatar_path);
        let presence = state.realtime.get_user_presence(mr.user_id);
        let is_online = presence.availability != crate::platform::dpapi::AvailabilityStatus::Offline;
        let last_active_at = if is_online {
            None
        } else {
            state.realtime.resolve_peer_last_active(mr.user_id, Some(&profile))
        };
        members.push(ConversationMemberDto {
            user_id: mr.user_id.to_string(),
            username: profile.username,
            display_name: profile.display_name,
            avatar_url,
            is_online,
            availability: presence.availability,
            status_note: presence.status_note,
            last_active_at,
            is_host: conv.host_id == Some(mr.user_id),
            joined_at: mr.joined_at,
        });
    }

    let latest_msgs = state
        .supabase
        .list_messages(&sess.supabase_access_token, conv.id, 1, None, None)
        .await?;

    let mut latest_preview: Option<String> = None;
    let mut latest_timestamp = None;
    if let Some(last) = latest_msgs.last() {
        latest_timestamp = Some(last.created_at);
        if last.is_removed || super::messages::is_message_expired(last.expires_at, Utc::now()) {
            if last.is_removed {
                latest_preview = Some("Message removed".to_string());
            }
        } else if let (Some(nonce), Some(ct), Some(sig)) =
            (&last.nonce, &last.ciphertext, &last.signature)
        {
            if let (Ok(ep_key), Ok(sender_prof)) = (
                ensure_epoch_key(state, conv.id, last.epoch).await,
                get_profile_cached(state, &sess.supabase_access_token, last.sender_id).await,
            ) {
                epoch_keys.insert((conv.id, last.epoch), ep_key);
                profiles_map
                    .entry(last.sender_id)
                    .or_insert_with(|| sender_prof.clone());
                if let Ok(sender_sign) = to_fixed_32(&sender_prof.public_sign_key) {
                    match verify_and_decrypt_message(
                        conv.id,
                        last.id,
                        last.epoch,
                        &ep_key,
                        &sender_sign,
                        nonce,
                        ct,
                        sig,
                    ) {
                        Ok(env) if env.expires_at == last.expires_at => {
                            latest_preview = env
                                .text
                                .map(|t| super::spoiler::mask_spoilers(&t))
                                .or_else(|| {
                                    env.system_notice
                                        .as_ref()
                                        .map(super::messages::system_notice_preview)
                                })
                                .or_else(|| {
                                    env.poll.as_ref().map(|p| format!("Poll: {}", p.question))
                                })
                                .or_else(|| {
                                    env.attachment.as_ref().map(|a| {
                                        if a.is_spoiler {
                                            super::messages::spoiler_media_label(&a.mime_type)
                                                .to_string()
                                        } else {
                                            format!("[{}]", a.file_name)
                                        }
                                    })
                                });
                        }
                        Ok(_) | Err(DecryptionStatus::VerificationFailed) => {
                            latest_preview = Some("Verification failed — content blocked".to_string());
                        }
                        Err(_) => {}
                    }
                }
            }
        }
    }

    let channel_fingerprint = if conv.needs_rekey {
        None
    } else {
        let ep_res = if let Some(k) = epoch_keys.get(&(conv.id, conv.current_epoch)) {
            Ok(*k)
        } else {
            ensure_epoch_key(state, conv.id, conv.current_epoch).await
        };
        ep_res.ok().map(|ep_key| {
            epoch_keys.insert((conv.id, conv.current_epoch), ep_key);
            compute_channel_fingerprint(conv.id, conv.current_epoch, &ep_key)
        })
    };

    let avatar_url = if conv.is_group {
        resolve_group_avatar_url(&conv.avatar_path)
    } else {
        None
    };

    let mut topic: Option<String> = None;
    if conv.is_group {
        if let (
            Some(t_epoch),
            Some(t_by),
            Some(t_nonce),
            Some(t_ct),
            Some(t_sig),
        ) = (
            conv.topic_epoch,
            conv.topic_updated_by,
            conv.topic_nonce.as_deref(),
            conv.topic_ciphertext.as_deref(),
            conv.topic_signature.as_deref(),
        ) {
            if let (Ok(t_ep_key), Ok(updater_prof)) = (
                ensure_epoch_key(state, conv.id, t_epoch).await,
                get_profile_cached(state, &sess.supabase_access_token, t_by).await,
            ) {
                if let Ok(updater_sign) = to_fixed_32(&updater_prof.public_sign_key) {
                    if let Ok(env) = verify_and_decrypt_group_topic(
                        conv.id,
                        t_by,
                        t_epoch,
                        &t_ep_key,
                        &updater_sign,
                        t_nonce,
                        t_ct,
                        t_sig,
                    ) {
                        topic = Some(env.topic);
                    }
                }
            }
        }
    }

    let (background_url, background_verification_failed) = verify_conversation_background_meta(
        state,
        &sess.supabase_access_token,
        &conv,
        &epoch_keys,
        &profiles_map,
    )
    .await;

    let effective_unread =
        super::resolve_effective_unread(state, &sess, conv.id, unread_count, is_self).await;
    let unread_attention_message_ids = if conv.is_group && effective_unread > 0 && !is_self {
        scan_unread_attention_message_ids(
            state,
            &sess,
            &conv,
            effective_unread,
            &epoch_keys,
            &mut profiles_map,
        )
        .await
        .unwrap_or_default()
    } else {
        Vec::new()
    };

    Ok(ConversationDto {
        id: conv.id.to_string(),
        is_group: conv.is_group,
        name: conv.name,
        avatar_url,
        topic,
        host_id: conv.host_id.map(|id| id.to_string()),
        current_epoch: conv.current_epoch,
        needs_rekey: conv.needs_rekey,
        channel_fingerprint,
        members,
        latest_preview,
        latest_timestamp,
        unread_count: effective_unread,
        is_self,
        unread_attention_message_ids,
        disappearing_ttl_seconds: conv.disappearing_ttl_seconds.and_then(|v| u32::try_from(v).ok()),
        background_url,
        background_verification_failed,
        updated_at: conv.updated_at,
    })
}

pub async fn conversation_list_core(state: &AppState) -> Result<Vec<ConversationDto>, AppError> {
    let sess = state.ensure_active_session().await?;
    let token = &sess.supabase_access_token;
    let (convs, unread_map) = tokio::try_join!(
        state
            .supabase
            .list_conversations_for_user(token, sess.user_id),
        state.supabase.rpc_get_unread_counts(token, sess.user_id)
    )?;
    if convs.is_empty() {
        return Ok(Vec::new());
    }

    let conv_ids: Vec<Uuid> = convs.iter().map(|c| c.id).collect();
    let (all_members, latest_rows) = tokio::try_join!(
        state
            .supabase
            .list_conversation_members_for_conversations(token, &conv_ids),
        state
            .supabase
            .rpc_get_latest_messages_for_user(token, sess.user_id)
    )?;

    let mut latest_by_conv = HashMap::with_capacity(conv_ids.len());
    for row in latest_rows {
        latest_by_conv.insert(row.conversation_id, Some(row));
    }

    let mut members_by_conv: HashMap<Uuid, Vec<ConversationMemberRow>> =
        HashMap::with_capacity(convs.len());
    let mut profile_id_set: HashSet<Uuid> = HashSet::new();
    for mr in all_members {
        profile_id_set.insert(mr.user_id);
        members_by_conv
            .entry(mr.conversation_id)
            .or_default()
            .push(mr);
    }

    let now = Utc::now();
    let mut epoch_keys: HashMap<(Uuid, i32), [u8; 32]> = HashMap::new();
    let mut missing_key_cid_set: HashSet<Uuid> = HashSet::new();

    for c in &convs {
        if let Some(last) = latest_by_conv.get(&c.id).and_then(|o| o.as_ref()) {
            profile_id_set.insert(last.sender_id);
        }
        if let Some(t_by) = c.topic_updated_by {
            profile_id_set.insert(t_by);
        }
        if let Some(bg_by) = c.bg_updated_by {
            profile_id_set.insert(bg_by);
        }

        let mut needed_epochs: Vec<i32> = Vec::with_capacity(4);
        if !c.needs_rekey {
            needed_epochs.push(c.current_epoch);
        }
        if let Some(bg_epoch) = c.bg_epoch {
            needed_epochs.push(bg_epoch);
        }
        if let Some(last) = latest_by_conv.get(&c.id).and_then(|o| o.as_ref()) {
            let row_digest = match (&last.nonce, &last.ciphertext, &last.signature) {
                (Some(n), Some(ct), Some(sig)) => Some(summary_payload_digest(n, ct, sig)),
                _ => None,
            };
            let preview_cached = row_digest.is_some()
                && state
                    .conversation_summary_cache
                    .get_preview(c.id)
                    .is_some_and(|p| {
                        p.message_id == last.id
                            && p.edited_at == last.edited_at
                            && p.is_removed == last.is_removed
                            && p.expires_at == last.expires_at
                            && p.payload_digest == row_digest
                            && last.expires_at.is_none_or(|exp| exp > now)
                    });
            if !last.is_removed
                && !super::messages::is_message_expired(last.expires_at, now)
                && !preview_cached
            {
                needed_epochs.push(last.epoch);
            }
        }
        if c.is_group {
            if let (Some(t_epoch), Some(t_nonce), Some(t_ct), Some(t_sig)) = (
                c.topic_epoch,
                c.topic_nonce.as_deref(),
                c.topic_ciphertext.as_deref(),
                c.topic_signature.as_deref(),
            ) {
                let topic_digest = summary_payload_digest(t_nonce, t_ct, t_sig);
                let topic_cached = state
                    .conversation_summary_cache
                    .get_topic(c.id)
                    .is_some_and(|t| {
                        t.topic_epoch == t_epoch
                            && Some(t.topic_updated_at) == c.topic_updated_at
                            && t.payload_digest == topic_digest
                    });
                if !topic_cached {
                    needed_epochs.push(t_epoch);
                }
            }
        }

        for ep in needed_epochs {
            let ck = epoch_cache_key(c.id, ep);
            if let Some(k) = sess.cached_epoch_keys.get(&ck) {
                epoch_keys.insert((c.id, ep), *k);
            } else {
                missing_key_cid_set.insert(c.id);
            }
        }
    }

    let profile_ids: Vec<Uuid> = profile_id_set.into_iter().collect();
    let missing_key_cids: Vec<Uuid> = missing_key_cid_set.into_iter().collect();

    let profiles_fut = get_profiles_cached(state, token, &profile_ids);
    let keys_fut = async {
        if missing_key_cids.is_empty() {
            Ok(Vec::new())
        } else {
            state
                .supabase
                .list_member_keys_for_conversations(token, &missing_key_cids, sess.user_id)
                .await
                .map_err(AppError::from)
        }
    };

    let (mut profiles_map, key_rows) = tokio::try_join!(profiles_fut, keys_fut)?;

    let mut extra_profile_ids: HashSet<Uuid> = HashSet::new();
    for kr in &key_rows {
        if !profiles_map.contains_key(&kr.distributor_id) {
            extra_profile_ids.insert(kr.distributor_id);
        }
    }
    if !extra_profile_ids.is_empty() {
        let extra_vec: Vec<Uuid> = extra_profile_ids.into_iter().collect();
        let extra_profiles = get_profiles_cached(state, token, &extra_vec).await?;
        profiles_map.extend(extra_profiles);
    }

    // Unwrap all fetched epoch keys and persist in one DPAPI write if any were added.
    let mut newly_unwrapped: Vec<(Uuid, i32, [u8; 32])> = Vec::new();
    for kr in key_rows {
        let Some(dist) = profiles_map.get(&kr.distributor_id) else {
            continue;
        };
        if let Some(unwrapped) = try_unwrap_epoch_key_row(
            &kr,
            sess.user_id,
            &sess.x25519_private_key,
            &dist.public_sign_key,
        ) {
            epoch_keys.insert((kr.conversation_id, kr.epoch), unwrapped);
            newly_unwrapped.push((kr.conversation_id, kr.epoch, unwrapped));
        }
    }
    if !newly_unwrapped.is_empty() {
        state
            .mutate_session_for_user(sess.user_id, move |cur| {
                for (cid, ep, key) in newly_unwrapped {
                    cur.cached_epoch_keys
                        .insert(epoch_cache_key(cid, ep), key);
                }
            })
            .await?;
    }

    let mut out = Vec::with_capacity(convs.len());
    let mut attention_targets: Vec<(usize, ConversationRow, u32)> = Vec::new();

    for (idx, conv) in convs.into_iter().enumerate() {
        let server_unread = unread_map.get(&conv.id).copied().unwrap_or(0);
        let member_rows = members_by_conv.remove(&conv.id).unwrap_or_default();
        let is_self = super::is_self_conversation(&conv, &member_rows, sess.user_id);
        let member_ids_meta: Vec<Uuid> = member_rows.iter().map(|m| m.user_id).collect();
        state.conversation_summary_cache.insert_meta(
            conv.id,
            ConversationMeta {
                is_group: conv.is_group,
                is_self_note: is_self,
                host_id: conv.host_id,
                member_ids: member_ids_meta,
                updated_at: conv.updated_at,
            },
        );

        let effective_unread =
            super::resolve_effective_unread(state, &sess, conv.id, server_unread, is_self).await;
        let alert_mode = super::resolve_effective_alert_mode(&sess, conv.id, now);
        let needs_attention_scan = conv.is_group
            && !is_self
            && effective_unread > 0
            && alert_mode == ConversationAlertMode::MentionsOnly;

        let mut members = Vec::with_capacity(member_rows.len());
        for mr in member_rows {
            let profile = match profiles_map.get(&mr.user_id) {
                Some(p) => p.clone(),
                None => get_profile_cached(state, token, mr.user_id).await?,
            };
            let avatar_url = resolve_avatar_url(&profile.avatar_path);
            let presence = state.realtime.get_user_presence(mr.user_id);
            let is_online =
                presence.availability != crate::platform::dpapi::AvailabilityStatus::Offline;
            let last_active_at = if is_online {
                None
            } else {
                state
                    .realtime
                    .resolve_peer_last_active(mr.user_id, Some(&profile))
            };
            members.push(ConversationMemberDto {
                user_id: mr.user_id.to_string(),
                username: profile.username,
                display_name: profile.display_name,
                avatar_url,
                is_online,
                availability: presence.availability,
                status_note: presence.status_note,
                last_active_at,
                is_host: conv.host_id == Some(mr.user_id),
                joined_at: mr.joined_at,
            });
        }

        let mut latest_preview: Option<String> = None;
        let mut latest_timestamp = None;
        if let Some(last) = latest_by_conv.get(&conv.id).and_then(|o| o.as_ref()) {
            latest_timestamp = Some(last.created_at);
            if last.is_removed {
                let text = "Message removed".to_string();
                latest_preview = Some(text.clone());
                state.conversation_summary_cache.insert_preview(
                    conv.id,
                    CachedPreview {
                        message_id: last.id,
                        created_at: last.created_at,
                        edited_at: last.edited_at,
                        is_removed: true,
                        preview_text: Zeroizing::new(text),
                        sender_id: last.sender_id,
                        expires_at: last.expires_at,
                        payload_digest: None,
                    },
                );
            } else if super::messages::is_message_expired(last.expires_at, now) {
                // Fail closed: leave latest_preview as None without decrypting or caching expired rows.
            } else if let (Some(nonce), Some(ct), Some(sig)) =
                (&last.nonce, &last.ciphertext, &last.signature)
            {
                let row_digest = summary_payload_digest(nonce, ct, sig);
                if let Some(cached) = state
                    .conversation_summary_cache
                    .get_preview(conv.id)
                    .filter(|p| {
                        p.message_id == last.id
                            && p.edited_at == last.edited_at
                            && !p.is_removed
                            && p.expires_at == last.expires_at
                            && p.payload_digest == Some(row_digest)
                            && last.expires_at.is_none_or(|exp| exp > now)
                    })
                {
                    latest_preview = Some(cached.preview_text.to_string());
                } else {
                    let ep_key_opt = if let Some(k) = epoch_keys.get(&(conv.id, last.epoch)) {
                        Some(*k)
                    } else {
                        ensure_epoch_key(state, conv.id, last.epoch).await.ok()
                    };
                    if let (Some(ep_key), Some(sender_prof)) =
                        (ep_key_opt, profiles_map.get(&last.sender_id))
                    {
                        if let Ok(sender_sign) = to_fixed_32(&sender_prof.public_sign_key) {
                            match verify_and_decrypt_message(
                                conv.id,
                                last.id,
                                last.epoch,
                                &ep_key,
                                &sender_sign,
                                nonce,
                                ct,
                                sig,
                            ) {
                                Ok(env) if env.expires_at == last.expires_at => {
                                    latest_preview = env
                                        .text
                                        .map(|t| super::spoiler::mask_spoilers(&t))
                                        .or_else(|| {
                                            env.system_notice
                                                .as_ref()
                                                .map(super::messages::system_notice_preview)
                                        })
                                        .or_else(|| {
                                            env.poll.as_ref().map(|p| format!("Poll: {}", p.question))
                                        })
                                        .or_else(|| {
                                            env.attachment.as_ref().map(|a| {
                                                if a.is_spoiler {
                                                    super::messages::spoiler_media_label(&a.mime_type)
                                                        .to_string()
                                                } else {
                                                    format!("[{}]", a.file_name)
                                                }
                                            })
                                        });
                                    if let Some(ref p_text) = latest_preview {
                                        state.conversation_summary_cache.insert_preview(
                                            conv.id,
                                            CachedPreview {
                                                message_id: last.id,
                                                created_at: last.created_at,
                                                edited_at: last.edited_at,
                                                is_removed: false,
                                                preview_text: Zeroizing::new(p_text.clone()),
                                                sender_id: last.sender_id,
                                                expires_at: last.expires_at,
                                                payload_digest: Some(row_digest),
                                            },
                                        );
                                    }
                                }
                                Ok(_) | Err(DecryptionStatus::VerificationFailed) => {
                                    latest_preview =
                                        Some("Verification failed — content blocked".to_string());
                                }
                                Err(_) => {}
                            }
                        }
                    }
                }
            }
        }

        let channel_fingerprint = if conv.needs_rekey {
            None
        } else {
            epoch_keys
                .get(&(conv.id, conv.current_epoch))
                .map(|ep_key| compute_channel_fingerprint(conv.id, conv.current_epoch, ep_key))
        };

        let avatar_url = if conv.is_group {
            resolve_group_avatar_url(&conv.avatar_path)
        } else {
            None
        };

        let mut topic: Option<String> = None;
        if conv.is_group {
            if let (
                Some(t_epoch),
                Some(t_by),
                Some(t_nonce),
                Some(t_ct),
                Some(t_sig),
            ) = (
                conv.topic_epoch,
                conv.topic_updated_by,
                conv.topic_nonce.as_deref(),
                conv.topic_ciphertext.as_deref(),
                conv.topic_signature.as_deref(),
            ) {
                let topic_digest = summary_payload_digest(t_nonce, t_ct, t_sig);
                if let Some(cached_topic) = state
                    .conversation_summary_cache
                    .get_topic(conv.id)
                    .filter(|t| {
                        t.topic_epoch == t_epoch
                            && Some(t.topic_updated_at) == conv.topic_updated_at
                            && t.payload_digest == topic_digest
                    })
                {
                    topic = Some(cached_topic.topic_text.to_string());
                } else {
                    let t_ep_opt = if let Some(k) = epoch_keys.get(&(conv.id, t_epoch)) {
                        Some(*k)
                    } else {
                        ensure_epoch_key(state, conv.id, t_epoch).await.ok()
                    };
                    let updater_opt = if let Some(p) = profiles_map.get(&t_by) {
                        Some(p.clone())
                    } else {
                        get_profile_cached(state, token, t_by).await.ok()
                    };
                    if let (Some(t_ep_key), Some(updater_prof)) = (t_ep_opt, updater_opt) {
                        if let Ok(updater_sign) = to_fixed_32(&updater_prof.public_sign_key) {
                            if let Ok(env) = verify_and_decrypt_group_topic(
                                conv.id,
                                t_by,
                                t_epoch,
                                &t_ep_key,
                                &updater_sign,
                                t_nonce,
                                t_ct,
                                t_sig,
                            ) {
                                topic = Some(env.topic.clone());
                                if let Some(updated_at) = conv.topic_updated_at {
                                    state.conversation_summary_cache.insert_topic(
                                        conv.id,
                                        CachedTopic {
                                            topic_updated_at: updated_at,
                                            topic_epoch: t_epoch,
                                            topic_text: Zeroizing::new(env.topic),
                                            payload_digest: topic_digest,
                                        },
                                    );
                                }
                            } else {
                                state.conversation_summary_cache.remove_topic(conv.id);
                            }
                        }
                    }
                }
            } else {
                state.conversation_summary_cache.remove_topic(conv.id);
            }
        }

        let (background_url, background_verification_failed) = verify_conversation_background_meta(
            state,
            token,
            &conv,
            &epoch_keys,
            &profiles_map,
        )
        .await;

        let conv_id = conv.id;
        let conv_is_group = conv.is_group;
        let conv_name = conv.name.clone();
        let conv_host_id = conv.host_id;
        let conv_current_epoch = conv.current_epoch;
        let conv_needs_rekey = conv.needs_rekey;
        let conv_disappearing_ttl = conv.disappearing_ttl_seconds;
        let conv_updated_at = conv.updated_at;

        if needs_attention_scan {
            attention_targets.push((idx, conv, effective_unread));
        }

        out.push(ConversationDto {
            id: conv_id.to_string(),
            is_group: conv_is_group,
            name: conv_name,
            avatar_url,
            topic,
            host_id: conv_host_id.map(|id| id.to_string()),
            current_epoch: conv_current_epoch,
            needs_rekey: conv_needs_rekey,
            channel_fingerprint,
            members,
            latest_preview,
            latest_timestamp,
            unread_count: effective_unread,
            is_self,
            unread_attention_message_ids: Vec::new(),
            disappearing_ttl_seconds: conv_disappearing_ttl.and_then(|v| u32::try_from(v).ok()),
            background_url,
            background_verification_failed,
            updated_at: conv_updated_at,
        });
    }

    if !attention_targets.is_empty() {
        let scanned = stream::iter(attention_targets.into_iter().map(|(idx, conv, eff)| {
            let pmap = &profiles_map;
            let ekeys = &epoch_keys;
            let sess_ref = &sess;
            async move {
                let ids = scan_unread_attention_message_ids(
                    state, sess_ref, &conv, eff, ekeys, pmap,
                )
                .await
                .unwrap_or_default();
                (idx, conv.id, ids)
            }
        }))
        .buffer_unordered(4)
        .collect::<Vec<_>>()
        .await;
        for (idx, cid, ids) in scanned {
            let parsed_ids: HashSet<Uuid> =
                ids.iter().filter_map(|s| Uuid::parse_str(s).ok()).collect();
            state
                .conversation_summary_cache
                .set_unread_attention(cid, parsed_ids);
            out[idx].unread_attention_message_ids = ids;
        }
    }

    Ok(out)
}

async fn scan_unread_attention_message_ids(
    state: &AppState,
    sess: &crate::platform::dpapi::DpapiProtectedSession,
    conv: &crate::supabase::ConversationRow,
    effective_unread: u32,
    epoch_keys: &HashMap<(Uuid, i32), [u8; 32]>,
    profiles_map: &HashMap<Uuid, crate::supabase::ProfileRow>,
) -> Result<Vec<String>, AppError> {
    let token = &sess.supabase_access_token;
    let watermark = sess.local_read_watermarks.get(&conv.id);
    let max_scan = (effective_unread as usize).min(200);
    if max_scan == 0 {
        return Ok(Vec::new());
    }
    let mut local_profiles: HashMap<Uuid, crate::supabase::ProfileRow> = HashMap::new();

    let mut scanned = 0usize;
    let mut before_ts: Option<chrono::DateTime<chrono::Utc>> = None;
    let mut before_id: Option<Uuid> = None;
    let mut matches: Vec<(chrono::DateTime<chrono::Utc>, Uuid)> = Vec::new();

    while scanned < max_scan {
        let page_limit = (max_scan - scanned).min(100) as u32;
        let rows = state
            .supabase
            .list_messages(token, conv.id, page_limit, before_ts, before_id)
            .await?;
        if rows.is_empty() {
            break;
        }
        scanned += rows.len();
        let oldest_row = rows.first().expect("non-empty");
        before_ts = Some(oldest_row.created_at);
        before_id = Some(oldest_row.id);

        let mut hit_watermark = false;
        let mut candidate_indices: Vec<usize> = Vec::new();
        let mut candidate_ids: Vec<Uuid> = Vec::new();
        for (idx, row) in rows.iter().enumerate() {
            if let Some(wm) = watermark {
                if (row.created_at, row.id) <= (wm.created_at, wm.message_id) {
                    hit_watermark = true;
                    continue;
                }
            }
            if row.is_removed
                || row.sender_id == sess.user_id
                || super::messages::is_message_expired(row.expires_at, chrono::Utc::now())
            {
                continue;
            }
            candidate_indices.push(idx);
            candidate_ids.push(row.id);
        }

        if !candidate_ids.is_empty() {
            let read_ids = state
                .supabase
                .list_user_read_message_ids(token, conv.id, sess.user_id, &candidate_ids)
                .await
                .unwrap_or_default();

            let mut missing_senders: Vec<Uuid> = Vec::new();
            for &idx in &candidate_indices {
                let row = &rows[idx];
                if !read_ids.contains(&row.id)
                    && !profiles_map.contains_key(&row.sender_id)
                    && !local_profiles.contains_key(&row.sender_id)
                {
                    missing_senders.push(row.sender_id);
                }
            }
            if !missing_senders.is_empty() {
                missing_senders.sort();
                missing_senders.dedup();
                if let Ok(extra) = get_profiles_cached(state, token, &missing_senders).await {
                    local_profiles.extend(extra);
                }
            }

            let mut pending_reply_checks: Vec<(chrono::DateTime<chrono::Utc>, Uuid, Uuid)> =
                Vec::new();
            let mut parent_ids: Vec<Uuid> = Vec::new();

            for &idx in &candidate_indices {
                let row = &rows[idx];
                if read_ids.contains(&row.id) {
                    continue;
                }
                let (Some(nonce), Some(ct), Some(sig)) =
                    (&row.nonce, &row.ciphertext, &row.signature)
                else {
                    continue;
                };
                let ep_key = if let Some(k) = epoch_keys.get(&(conv.id, row.epoch)) {
                    *k
                } else if let Ok(k) = ensure_epoch_key(state, conv.id, row.epoch).await {
                    k
                } else {
                    continue;
                };
                let Some(sender_prof) = profiles_map
                    .get(&row.sender_id)
                    .or_else(|| local_profiles.get(&row.sender_id))
                else {
                    continue;
                };
                let Ok(sender_sign) = to_fixed_32(&sender_prof.public_sign_key) else {
                    continue;
                };
                let Ok(env) = verify_and_decrypt_message(
                    conv.id,
                    row.id,
                    row.epoch,
                    &ep_key,
                    &sender_sign,
                    nonce,
                    ct,
                    sig,
                ) else {
                    continue;
                };
                if env.expires_at != row.expires_at || env.system_notice.is_some() {
                    continue;
                }

                if super::message_mentions_user_or_all(
                    env.text.as_deref(),
                    &sess.username,
                    conv.is_group,
                ) {
                    matches.push((row.created_at, row.id));
                } else if let Some(parent_id) = env.reply_to_message_id {
                    if parent_id != row.id {
                        pending_reply_checks.push((row.created_at, row.id, parent_id));
                        parent_ids.push(parent_id);
                    }
                }
            }

            if !parent_ids.is_empty() {
                parent_ids.sort();
                parent_ids.dedup();
                if let Ok(parents) = state
                    .supabase
                    .get_messages_by_ids(token, &parent_ids)
                    .await
                {
                    let valid_parents: HashSet<Uuid> = parents
                        .into_iter()
                        .filter(|p| p.conversation_id == conv.id && p.sender_id == sess.user_id)
                        .map(|p| p.id)
                        .collect();
                    for (ts, mid, pid) in pending_reply_checks {
                        if valid_parents.contains(&pid) {
                            matches.push((ts, mid));
                        }
                    }
                }
            }
        }

        if hit_watermark || rows.len() < page_limit as usize {
            break;
        }
    }

    matches.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    Ok(matches.into_iter().map(|(_, id)| id.to_string()).collect())
}


#[tauri::command]
pub async fn conversation_list(
    state: State<'_, AppState>,
) -> Result<Vec<ConversationDto>, AppError> {
    conversation_list_core(&state).await
}
