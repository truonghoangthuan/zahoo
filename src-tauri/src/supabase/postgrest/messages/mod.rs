mod polls;
mod reactions_pins;

use std::future::Future;

use chrono::Utc;
use futures_util::future::try_join_all;
use uuid::Uuid;

use super::*;
use crate::supabase::{
    ConversationMemberKeyRow, ConversationMemberRow, ConversationRow, MessageReactionRow,
    MessageReadRow, MessageRow, PinnedMessageRow, PollClosureRow, PollVoteRow, ProfileRow,
    SupabaseClient, SupabaseError,
};

async fn run_chunked<'a, T, F, Fut>(ids: &'a [Uuid], fetch: F) -> Result<Vec<T>, SupabaseError>
where
    F: Fn(&'a [Uuid]) -> Fut,
    Fut: Future<Output = Result<Vec<T>, SupabaseError>>,
{
    let chunks: Vec<&'a [Uuid]> = ids.chunks(50).collect();
    if chunks.len() <= 1 {
        return match chunks.first() {
            Some(chunk) => fetch(chunk).await,
            None => Ok(Vec::new()),
        };
    }
    let pages = try_join_all(chunks.into_iter().map(fetch)).await?;
    let total: usize = pages.iter().map(Vec::len).sum();
    let mut out = Vec::with_capacity(total);
    for mut page in pages {
        out.append(&mut page);
    }
    Ok(out)
}

impl SupabaseClient {
    pub async fn insert_message(
        &self,
        access_token: &str,
        msg: &MessageRow,
    ) -> Result<MessageRow, SupabaseError> {
        if self.config.is_some() {
            let body = serde_json::json!({
                "id": msg.id,
                "conversation_id": msg.conversation_id,
                "sender_id": msg.sender_id,
                "epoch": msg.epoch,
                "nonce": msg.nonce.as_deref().map(vec_to_pg_bytea),
                "ciphertext": msg.ciphertext.as_deref().map(vec_to_pg_bytea),
                "signature": msg.signature.as_deref().map(vec_to_pg_bytea),
                "media_object_path": msg.media_object_path,
                "expires_at": msg.expires_at,
            });
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "messages",
                    access_token,
                    Some(&body),
                    &[("Prefer", "return=representation")],
                )
                .await?;
            if !status.is_success() {
                return Err(SupabaseError::Forbidden("message send rejected"));
            }
            let mut rows: Vec<RemoteMessageDto> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            let row = rows.pop().ok_or(SupabaseError::InvalidResponse)?;
            return row.try_into();
        }

        let mut store = self.local_store.lock().expect("local store lock");
        if let Some(ref path) = msg.media_object_path {
            if !crate::supabase::storage::is_canonical_message_media_path(
                msg.conversation_id,
                msg.id,
                path,
            ) {
                return Err(SupabaseError::Forbidden("invalid media_object_path"));
            }
        }
        if is_direct_conversation_blocked(&store, msg.conversation_id, msg.sender_id) {
            return Err(SupabaseError::Forbidden("direct conversation is blocked"));
        }
        if let Some(conv) = store.conversations.get(&msg.conversation_id) {
            if conv.needs_rekey {
                return Err(SupabaseError::Forbidden(
                    "group requires rekey before sending messages",
                ));
            }
            if let Some(ttl) = conv.disappearing_ttl_seconds {
                let now = Utc::now();
                let Some(exp) = msg.expires_at else {
                    return Err(SupabaseError::Forbidden("expires_at required by disappearing timer"));
                };
                if exp <= now - chrono::Duration::seconds(60)
                    || exp > now + chrono::Duration::seconds(i64::from(ttl) + 300)
                {
                    return Err(SupabaseError::Forbidden("expires_at out of allowed timer window"));
                }
            }
        }
        store.messages.push(msg.clone());
        if let Some(conv) = store.conversations.get_mut(&msg.conversation_id) {
            conv.updated_at = msg.created_at;
        }
        Ok(msg.clone())
    }

    pub async fn list_messages(
        &self,
        access_token: &str,
        conversation_id: Uuid,
        limit: u32,
        before: Option<chrono::DateTime<Utc>>,
        before_id: Option<Uuid>,
    ) -> Result<Vec<MessageRow>, SupabaseError> {
        let clamped_limit = limit.clamp(1, 100);
        if self.config.is_some() {
            let conv_filter = format!("eq.{conversation_id}");
            let limit_str = clamped_limit.to_string();
            let mut params: Vec<(&str, String)> = vec![
                ("conversation_id", conv_filter),
                ("order", "created_at.desc,id.desc".to_string()),
                ("limit", limit_str),
            ];
            if let Some(b) = before {
                let ts = b.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true);
                if let Some(bid) = before_id {
                    params.push((
                        "or",
                        format!("(created_at.lt.{ts},and(created_at.eq.{ts},id.lt.{bid}))"),
                    ));
                } else {
                    params.push(("created_at", format!("lt.{ts}")));
                }
            }
            let rows: Vec<RemoteMessageDto> = self
                .postgrest_get_query_json("messages", &params, access_token)
                .await
                .map_err(|err| match err {
                    SupabaseError::AuthRejected(_) => SupabaseError::InvalidResponse,
                    other => other,
                })?;
            let mut out: Vec<MessageRow> = rows
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<_, _>>()?;
            out.reverse();
            return Ok(out);
        }

        let now = Utc::now();
        let store = self.local_store.lock().expect("local store lock");
        let mut msgs: Vec<MessageRow> = store
            .messages
            .iter()
            .filter(|m| m.conversation_id == conversation_id)
            .filter(|m| !m.expires_at.is_some_and(|exp| exp <= now))
            .filter(|m| match (before, before_id) {
                (Some(b), Some(bid)) => {
                    m.created_at < b || (m.created_at == b && m.id < bid)
                }
                (Some(b), None) => m.created_at < b,
                (None, _) => true,
            })
            .cloned()
            .collect();
        msgs.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        if msgs.len() > clamped_limit as usize {
            msgs = msgs.split_off(msgs.len() - clamped_limit as usize);
        }
        Ok(msgs)
    }

    pub async fn list_messages_around(
        &self,
        access_token: &str,
        conversation_id: Uuid,
        target_message_id: Uuid,
        window: u32,
    ) -> Result<Vec<MessageRow>, SupabaseError> {
        let clamped = window.clamp(10, 100);
        let half_before = (clamped / 2).max(1);
        let half_after = (clamped - half_before).max(1);

        let target = self.get_message(access_token, target_message_id).await?;
        if target.conversation_id != conversation_id {
            return Err(SupabaseError::NotFound("message not in conversation"));
        }

        if self.config.is_some() {
            let target_ts = target
                .created_at
                .to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true);
            let conv_filter = format!("eq.{conversation_id}");
            let before_params: Vec<(&str, String)> = vec![
                ("conversation_id", conv_filter.clone()),
                (
                    "or",
                    format!(
                        "(created_at.lt.{target_ts},and(created_at.eq.{target_ts},id.lte.{}))",
                        target.id
                    ),
                ),
                ("order", "created_at.desc,id.desc".to_string()),
                ("limit", half_before.to_string()),
            ];
            let after_params: Vec<(&str, String)> = vec![
                ("conversation_id", conv_filter),
                (
                    "or",
                    format!(
                        "(created_at.gt.{target_ts},and(created_at.eq.{target_ts},id.gt.{}))",
                        target.id
                    ),
                ),
                ("order", "created_at.asc,id.asc".to_string()),
                ("limit", half_after.to_string()),
            ];
            let (before_dtos, after_dtos): (Vec<RemoteMessageDto>, Vec<RemoteMessageDto>) =
                tokio::try_join!(
                    self.postgrest_get_query_json("messages", &before_params, access_token),
                    self.postgrest_get_query_json("messages", &after_params, access_token),
                )?;

            let mut out: Vec<MessageRow> = before_dtos
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<_, _>>()?;
            out.reverse();
            for dto in after_dtos {
                let row: MessageRow = dto.try_into()?;
                if !out.iter().any(|r| r.id == row.id) {
                    out.push(row);
                }
            }
            return Ok(out);
        }

        let now = Utc::now();
        let store = self.local_store.lock().expect("local store lock");
        let mut before: Vec<MessageRow> = store
            .messages
            .iter()
            .filter(|m| {
                m.conversation_id == conversation_id
                    && !m.expires_at.is_some_and(|exp| exp <= now)
                    && (m.created_at < target.created_at
                        || (m.created_at == target.created_at && m.id <= target.id))
            })
            .cloned()
            .collect();
        before.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        if before.len() > half_before as usize {
            before = before.split_off(before.len() - half_before as usize);
        }
        let mut after: Vec<MessageRow> = store
            .messages
            .iter()
            .filter(|m| {
                m.conversation_id == conversation_id
                    && !m.expires_at.is_some_and(|exp| exp <= now)
                    && (m.created_at > target.created_at
                        || (m.created_at == target.created_at && m.id > target.id))
            })
            .cloned()
            .collect();
        after.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        after.truncate(half_after as usize);
        for row in after {
            if !before.iter().any(|r| r.id == row.id) {
                before.push(row);
            }
        }
        Ok(before)
    }

    pub async fn rpc_get_latest_messages_for_user(
        &self,
        access_token: &str,
        caller_id: Uuid,
    ) -> Result<Vec<MessageRow>, SupabaseError> {
        if self.config.is_some() {
            let text = self
                .postgrest_exec(
                    reqwest::Method::POST,
                    "rpc/get_latest_messages_for_user",
                    access_token,
                    Some(&serde_json::json!({})),
                    &[],
                    SupabaseError::InvalidResponse,
                )
                .await?;
            let rows: Vec<RemoteMessageDto> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            return rows.into_iter().map(TryInto::try_into).collect();
        }

        let store = self.local_store.lock().expect("local store lock");
        let my_convs: std::collections::HashSet<Uuid> = store
            .members
            .iter()
            .filter(|m| m.user_id == caller_id)
            .map(|m| m.conversation_id)
            .collect();
        let mut latest_by_conv: std::collections::HashMap<Uuid, MessageRow> =
            std::collections::HashMap::new();
        let now = Utc::now();
        for msg in &store.messages {
            if !my_convs.contains(&msg.conversation_id)
                || msg.expires_at.is_some_and(|exp| exp <= now)
            {
                continue;
            }
            let replace = match latest_by_conv.get(&msg.conversation_id) {
                None => true,
                Some(cur) => (msg.created_at, msg.id) > (cur.created_at, cur.id),
            };
            if replace {
                latest_by_conv.insert(msg.conversation_id, msg.clone());
            }
        }
        Ok(latest_by_conv.into_values().collect())
    }

    pub async fn get_message(
        &self,
        access_token: &str,
        message_id: Uuid,
    ) -> Result<MessageRow, SupabaseError> {
        if self.config.is_some() {
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::GET,
                    &format!("messages?id=eq.{message_id}"),
                    access_token,
                    None,
                    &[],
                )
                .await?;
            if !status.is_success() {
                return Err(SupabaseError::NotFound("message"));
            }
            let mut rows: Vec<RemoteMessageDto> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            let row = rows.pop().ok_or(SupabaseError::NotFound("message"))?;
            return row.try_into();
        }

        let now = Utc::now();
        let store = self.local_store.lock().expect("local store lock");
        let caller_uid = access_token
            .strip_prefix("local-access-")
            .and_then(|s| Uuid::parse_str(s).ok());
        store
            .messages
            .iter()
            .find(|m| {
                m.id == message_id
                    && !m.expires_at.is_some_and(|exp| exp <= now)
                    && caller_uid.map_or(true, |uid| {
                        store
                            .members
                            .iter()
                            .any(|mem| mem.conversation_id == m.conversation_id && mem.user_id == uid)
                    })
            })
            .cloned()
            .ok_or(SupabaseError::NotFound("message"))
    }

    pub async fn update_edited_message(
        &self,
        access_token: &str,
        caller_id: Uuid,
        message_id: Uuid,
        nonce: &[u8; 12],
        ciphertext: &[u8],
        signature: &[u8; 64],
    ) -> Result<MessageRow, SupabaseError> {
        if self.config.is_some() {
            let patch = serde_json::json!({
                "nonce": vec_to_pg_bytea(nonce),
                "ciphertext": vec_to_pg_bytea(ciphertext),
                "signature": vec_to_pg_bytea(signature),
                "is_edited": true,
                "edited_at": Utc::now(),
            });
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::PATCH,
                    &format!("messages?id=eq.{message_id}&sender_id=eq.{caller_id}&is_removed=eq.false"),
                    access_token,
                    Some(&patch),
                    &[("Prefer", "return=representation")],
                )
                .await?;
            if !status.is_success() {
                return Err(SupabaseError::Forbidden("cannot edit message"));
            }
            let mut rows: Vec<RemoteMessageDto> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            let row = rows.pop().ok_or(SupabaseError::Forbidden("cannot edit message"))?;
            return row.try_into();
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let existing_conv_id = store
            .messages
            .iter()
            .find(|m| m.id == message_id)
            .map(|m| m.conversation_id);
        if let Some(cid) = existing_conv_id {
            if !store
                .members
                .iter()
                .any(|m| m.conversation_id == cid && m.user_id == caller_id)
            {
                return Err(SupabaseError::Forbidden("not a conversation member"));
            }
            if is_direct_conversation_blocked(&store, cid, caller_id) {
                return Err(SupabaseError::Forbidden("direct conversation is blocked"));
            }
            if store.conversations.get(&cid).is_some_and(|c| c.needs_rekey) {
                return Err(SupabaseError::Forbidden("group requires rekey before editing messages"));
            }
        }
        let msg = store
            .messages
            .iter_mut()
            .find(|m| m.id == message_id)
            .ok_or(SupabaseError::NotFound("message"))?;
        if msg.sender_id != caller_id {
            return Err(SupabaseError::Forbidden("cannot edit another user's message"));
        }
        if msg.is_removed {
            return Err(SupabaseError::Conflict("cannot edit removed message"));
        }
        if msg.expires_at.is_some_and(|exp| exp <= Utc::now()) {
            return Err(SupabaseError::Forbidden("cannot edit expired message"));
        }
        msg.nonce = Some(nonce.to_vec());
        msg.ciphertext = Some(ciphertext.to_vec());
        msg.signature = Some(signature.to_vec());
        msg.is_edited = true;
        msg.edited_at = Some(Utc::now());
        Ok(msg.clone())
    }

    pub async fn rpc_remove_sent_message(
        &self,
        access_token: &str,
        caller_id: Uuid,
        message_id: Uuid,
    ) -> Result<Option<String>, SupabaseError> {
        if self.config.is_some() {
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "rpc/remove_sent_message",
                    access_token,
                    Some(&serde_json::json!({ "msg_id": message_id })),
                    &[],
                )
                .await?;
            if !status.is_success() {
                return Err(SupabaseError::Forbidden("cannot remove message"));
            }
            let old_path: Option<String> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            return Ok(old_path);
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let Some(pos) = store.messages.iter().position(|m| m.id == message_id) else {
            return Err(SupabaseError::NotFound("message"));
        };
        let (conv_id, sender_id, is_removed) = {
            let m = &store.messages[pos];
            (m.conversation_id, m.sender_id, m.is_removed)
        };
        let is_member = store
            .members
            .iter()
            .any(|cm| cm.conversation_id == conv_id && cm.user_id == caller_id);
        if sender_id != caller_id || is_removed || !is_member {
            return Err(SupabaseError::Forbidden("cannot remove message"));
        }
        let msg = &mut store.messages[pos];
        let old_path = msg.media_object_path.take();
        msg.ciphertext = None;
        msg.nonce = None;
        msg.signature = None;
        msg.media_object_path = None;
        msg.is_removed = true;
        msg.removed_at = Some(Utc::now());
        store.pinned_messages.retain(|p| p.message_id != message_id);
        store.reactions.retain(|r| r.message_id != message_id);
        store.poll_votes.retain(|v| v.message_id != message_id);
        store.poll_closures.retain(|c| c.message_id != message_id);
        Ok(old_path)
    }

    pub async fn rpc_remove_sent_messages_batch(
        &self,
        access_token: &str,
        caller_id: Uuid,
        conversation_id: Uuid,
        message_ids: &[Uuid],
    ) -> Result<Vec<(Uuid, Option<String>)>, SupabaseError> {
        #[derive(Deserialize)]
        struct BatchRemovedRow {
            id: Uuid,
            media_object_path: Option<String>,
        }

        if message_ids.is_empty() || message_ids.len() > 100 {
            return Err(SupabaseError::Conflict("BATCH_LIMIT_EXCEEDED"));
        }

        if self.config.is_some() {
            let body = serde_json::json!({
                "p_conversation_id": conversation_id,
                "p_message_ids": message_ids,
            });
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "rpc/remove_sent_messages_batch",
                    access_token,
                    Some(&body),
                    &[],
                )
                .await?;
            if !status.is_success() {
                if is_auth_error(status.as_u16(), &text) {
                    return Err(SupabaseError::AuthRejected(
                        "session expired, please log in again",
                    ));
                }
                if text.contains("BATCH_LIMIT_EXCEEDED") {
                    return Err(SupabaseError::Conflict("BATCH_LIMIT_EXCEEDED"));
                }
                return Err(SupabaseError::Forbidden("cannot remove messages"));
            }
            let rows: Vec<BatchRemovedRow> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            return Ok(rows
                .into_iter()
                .map(|r| (r.id, r.media_object_path))
                .collect());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let is_member = store
            .members
            .iter()
            .any(|m| m.conversation_id == conversation_id && m.user_id == caller_id);
        if !is_member {
            return Err(SupabaseError::Forbidden("NOT_CONVERSATION_MEMBER"));
        }
        let id_set: std::collections::HashSet<Uuid> = message_ids.iter().copied().collect();
        let has_forbidden = store.messages.iter().any(|m| {
            id_set.contains(&m.id)
                && (m.conversation_id != conversation_id
                    || (!m.is_removed && m.sender_id != caller_id))
        });
        if has_forbidden {
            return Err(SupabaseError::Forbidden("FORBIDDEN_MESSAGE_REMOVE"));
        }

        let now = Utc::now();
        let mut removed = Vec::new();
        let mut removed_ids = std::collections::HashSet::new();
        for msg in &mut store.messages {
            if msg.conversation_id == conversation_id
                && id_set.contains(&msg.id)
                && msg.sender_id == caller_id
                && !msg.is_removed
            {
                let old_path = msg.media_object_path.take();
                msg.ciphertext = None;
                msg.nonce = None;
                msg.signature = None;
                msg.media_object_path = None;
                msg.is_removed = true;
                msg.removed_at = Some(now);
                removed_ids.insert(msg.id);
                removed.push((msg.id, old_path));
            }
        }
        if !removed_ids.is_empty() {
            store
                .pinned_messages
                .retain(|p| !(p.conversation_id == conversation_id && removed_ids.contains(&p.message_id)));
            store
                .reactions
                .retain(|r| !(r.conversation_id == conversation_id && removed_ids.contains(&r.message_id)));
            store
                .poll_votes
                .retain(|v| !(v.conversation_id == conversation_id && removed_ids.contains(&v.message_id)));
            store
                .poll_closures
                .retain(|c| !(c.conversation_id == conversation_id && removed_ids.contains(&c.message_id)));
        }
        Ok(removed)
    }

    pub async fn upsert_message_reads(
        &self,
        access_token: &str,
        reads: &[MessageReadRow],
    ) -> Result<(), SupabaseError> {
        if reads.is_empty() {
            return Ok(());
        }
        if self.config.is_some() {
            let body = serde_json::to_value(reads).map_err(|_| SupabaseError::InvalidResponse)?;
            let (status, _) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "message_reads",
                    access_token,
                    Some(&body),
                    &[("Prefer", "resolution=ignore-duplicates")],
                )
                .await?;
            if !status.is_success() {
                return Err(SupabaseError::InvalidResponse);
            }
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        for row in reads {
            if !store.reads.iter().any(|r| {
                r.conversation_id == row.conversation_id
                    && r.message_id == row.message_id
                    && r.user_id == row.user_id
            }) {
                store.reads.push(row.clone());
            }
        }
        Ok(())
    }

    pub async fn list_message_reads_for_messages(
        &self,
        access_token: &str,
        conversation_id: Uuid,
        message_ids: &[Uuid],
    ) -> Result<Vec<MessageReadRow>, SupabaseError> {
        if message_ids.is_empty() {
            return Ok(vec![]);
        }
        if self.config.is_some() {
            return run_chunked(message_ids, |chunk| async move {
                let ids_joined: Vec<String> = chunk.iter().map(Uuid::to_string).collect();
                self.postgrest_get_paginated(
                    &format!(
                        "message_reads?conversation_id=eq.{conversation_id}&message_id=in.({})&order=message_id.asc,user_id.asc",
                        ids_joined.join(",")
                    ),
                    access_token,
                )
                .await
            })
            .await;
        }

        let id_set: std::collections::HashSet<Uuid> = message_ids.iter().copied().collect();
        let store = self.local_store.lock().expect("local store lock");
        Ok(store
            .reads
            .iter()
            .filter(|r| r.conversation_id == conversation_id && id_set.contains(&r.message_id))
            .cloned()
            .collect())
    }

    pub async fn rpc_mark_conversation_read_up_to(
        &self,
        access_token: &str,
        caller_id: Uuid,
        conversation_id: Uuid,
        up_to_message_id: Uuid,
    ) -> Result<u32, SupabaseError> {
        if self.config.is_some() {
            let body = serde_json::json!({
                "p_conversation_id": conversation_id,
                "p_up_to_message_id": up_to_message_id,
            });
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "rpc/mark_conversation_read_up_to",
                    access_token,
                    Some(&body),
                    &[],
                )
                .await?;
            if !status.is_success() {
                let status_code = status.as_u16();
                if is_auth_error(status_code, &text) {
                    return Err(SupabaseError::AuthRejected(
                        "session expired, please log in again",
                    ));
                }
                if status_code == 403 || text.contains("NOT_A_MEMBER") {
                    return Err(SupabaseError::Forbidden("not a member of conversation"));
                }
                if status_code == 404 || text.contains("MESSAGE_NOT_FOUND") {
                    return Err(SupabaseError::NotFound("message not found in conversation"));
                }
                return Err(SupabaseError::InvalidResponse);
            }
            let count: i64 =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            return Ok(count.max(0) as u32);
        }

        let mut store = self.local_store.lock().expect("local store lock");
        if !store
            .members
            .iter()
            .any(|m| m.conversation_id == conversation_id && m.user_id == caller_id)
        {
            return Err(SupabaseError::Forbidden("not a member of conversation"));
        }
        let cutoff_ts = store
            .messages
            .iter()
            .find(|m| m.id == up_to_message_id && m.conversation_id == conversation_id)
            .map(|m| m.created_at)
            .ok_or(SupabaseError::NotFound("message not found in conversation"))?;

        let now = Utc::now();
        let existing: std::collections::HashSet<Uuid> = store
            .reads
            .iter()
            .filter(|r| r.conversation_id == conversation_id && r.user_id == caller_id)
            .map(|r| r.message_id)
            .collect();
        let to_insert: Vec<Uuid> = store
            .messages
            .iter()
            .filter(|m| {
                m.conversation_id == conversation_id
                    && m.sender_id != caller_id
                    && !m.is_removed
                    && !m.expires_at.is_some_and(|exp| exp <= now)
                    && !existing.contains(&m.id)
                    && (m.created_at < cutoff_ts
                        || (m.created_at == cutoff_ts && m.id <= up_to_message_id))
            })
            .map(|m| m.id)
            .collect();
        let inserted = to_insert.len() as u32;
        for mid in to_insert {
            store.reads.push(MessageReadRow {
                conversation_id,
                message_id: mid,
                user_id: caller_id,
                seen_at: now,
            });
        }
        Ok(inserted)
    }

    pub async fn rpc_mark_all_conversations_read(
        &self,
        access_token: &str,
        caller_id: Uuid,
    ) -> Result<u32, SupabaseError> {
        if self.config.is_some() {
            let text = self
                .postgrest_exec(
                    reqwest::Method::POST,
                    "rpc/mark_all_conversations_read",
                    access_token,
                    Some(&serde_json::json!({})),
                    &[],
                    SupabaseError::InvalidResponse,
                )
                .await?;
            let count: i64 =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            return Ok(count.max(0) as u32);
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let my_convs: std::collections::HashSet<Uuid> = store
            .members
            .iter()
            .filter(|m| m.user_id == caller_id)
            .map(|m| m.conversation_id)
            .collect();
        let already_read: std::collections::HashSet<(Uuid, Uuid)> = store
            .reads
            .iter()
            .filter(|r| r.user_id == caller_id)
            .map(|r| (r.conversation_id, r.message_id))
            .collect();
        let now = Utc::now();
        let to_insert: Vec<MessageReadRow> = store
            .messages
            .iter()
            .filter(|m| {
                my_convs.contains(&m.conversation_id)
                    && m.sender_id != caller_id
                    && !m.is_removed
                    && !m.expires_at.is_some_and(|exp| exp <= now)
                    && !already_read.contains(&(m.conversation_id, m.id))
            })
            .map(|m| MessageReadRow {
                conversation_id: m.conversation_id,
                message_id: m.id,
                user_id: caller_id,
                seen_at: now,
            })
            .collect();
        let inserted = to_insert.len() as u32;
        store.reads.extend(to_insert);
        Ok(inserted)
    }

    pub async fn rpc_get_unread_counts(
        &self,
        access_token: &str,
        caller_id: Uuid,
    ) -> Result<std::collections::HashMap<Uuid, u32>, SupabaseError> {
        #[derive(Deserialize)]
        struct UnreadCountRow {
            conversation_id: Uuid,
            unread_count: i64,
        }

        if self.config.is_some() {
            let text = self
                .postgrest_exec(
                    reqwest::Method::POST,
                    "rpc/get_unread_counts",
                    access_token,
                    Some(&serde_json::json!({})),
                    &[],
                    SupabaseError::InvalidResponse,
                )
                .await?;
            let rows: Vec<UnreadCountRow> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            return Ok(rows
                .into_iter()
                .map(|r| (r.conversation_id, r.unread_count.max(0) as u32))
                .collect());
        }

        let store = self.local_store.lock().expect("local store lock");
        let my_convs: Vec<Uuid> = store
            .members
            .iter()
            .filter(|m| m.user_id == caller_id)
            .map(|m| m.conversation_id)
            .collect();
        let read_set: std::collections::HashSet<(Uuid, Uuid)> = store
            .reads
            .iter()
            .filter(|r| r.user_id == caller_id)
            .map(|r| (r.conversation_id, r.message_id))
            .collect();

        let now = Utc::now();
        let mut map: std::collections::HashMap<Uuid, u32> =
            my_convs.iter().map(|&id| (id, 0)).collect();
        for m in &store.messages {
            if map.contains_key(&m.conversation_id)
                && m.sender_id != caller_id
                && !m.is_removed
                && !m.expires_at.is_some_and(|exp| exp <= now)
                && !read_set.contains(&(m.conversation_id, m.id))
            {
                *map.entry(m.conversation_id).or_insert(0) += 1;
            }
        }
        Ok(map)
    }

    pub async fn get_profiles_by_ids(
        &self,
        access_token: &str,
        user_ids: &[Uuid],
    ) -> Result<Vec<ProfileRow>, SupabaseError> {
        if user_ids.is_empty() {
            return Ok(vec![]);
        }
        if self.config.is_some() {
            return run_chunked(user_ids, |chunk| async move {
                let ids: Vec<String> = chunk.iter().map(Uuid::to_string).collect();
                let rows: Vec<RemoteProfileDto> = self
                    .postgrest_get_query_json(
                        "profiles",
                        &[("id", format!("in.({})", ids.join(",")))],
                        access_token,
                    )
                    .await?;
                rows.into_iter().map(TryInto::try_into).collect()
            })
            .await;
        }

        let store = self.local_store.lock().expect("local store lock");
        Ok(user_ids
            .iter()
            .filter_map(|id| store.profiles.get(id).cloned())
            .collect())
    }

    pub async fn get_conversation_by_id(
        &self,
        access_token: &str,
        conversation_id: Uuid,
    ) -> Result<ConversationRow, SupabaseError> {
        if self.config.is_some() {
            let text = self
                .postgrest_exec(
                    reqwest::Method::GET,
                    &format!("conversations?id=eq.{conversation_id}"),
                    access_token,
                    None,
                    &[],
                    SupabaseError::NotFound("conversation"),
                )
                .await?;
            let mut rows: Vec<RemoteConversationDto> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            return rows
                .pop()
                .map(TryInto::try_into)
                .transpose()?
                .ok_or(SupabaseError::NotFound("conversation"));
        }

        let store = self.local_store.lock().expect("local store lock");
        store
            .conversations
            .get(&conversation_id)
            .cloned()
            .ok_or(SupabaseError::NotFound("conversation"))
    }

    pub async fn list_conversation_members_for_conversations(
        &self,
        access_token: &str,
        conversation_ids: &[Uuid],
    ) -> Result<Vec<ConversationMemberRow>, SupabaseError> {
        if conversation_ids.is_empty() {
            return Ok(vec![]);
        }
        if self.config.is_some() {
            return run_chunked(conversation_ids, |chunk| async move {
                let ids: Vec<String> = chunk.iter().map(Uuid::to_string).collect();
                self.postgrest_get_paginated(
                    &format!(
                        "conversation_members?conversation_id=in.({})&order=conversation_id.asc,user_id.asc",
                        ids.join(",")
                    ),
                    access_token,
                )
                .await
            })
            .await;
        }

        let id_set: std::collections::HashSet<Uuid> = conversation_ids.iter().copied().collect();
        let store = self.local_store.lock().expect("local store lock");
        let mut rows: Vec<_> = store
            .members
            .iter()
            .filter(|m| id_set.contains(&m.conversation_id))
            .cloned()
            .collect();
        rows.sort_by(|a, b| a.joined_at.cmp(&b.joined_at).then(a.user_id.cmp(&b.user_id)));
        Ok(rows)
    }

    pub async fn list_member_keys_for_conversations(
        &self,
        access_token: &str,
        conversation_ids: &[Uuid],
        recipient_id: Uuid,
    ) -> Result<Vec<ConversationMemberKeyRow>, SupabaseError> {
        if conversation_ids.is_empty() {
            return Ok(vec![]);
        }
        if self.config.is_some() {
            return run_chunked(conversation_ids, |chunk| async move {
                let ids: Vec<String> = chunk.iter().map(Uuid::to_string).collect();
                let dtos: Vec<RemoteKeyDto> = self
                    .postgrest_get_paginated(
                        &format!(
                            "conversation_member_keys?conversation_id=in.({})&recipient_id=eq.{recipient_id}&order=conversation_id.asc,epoch.asc,recipient_id.asc",
                            ids.join(",")
                        ),
                        access_token,
                    )
                    .await?;
                dtos.into_iter().map(TryInto::try_into).collect()
            })
            .await;
        }

        let id_set: std::collections::HashSet<Uuid> = conversation_ids.iter().copied().collect();
        let store = self.local_store.lock().expect("local store lock");
        let mut rows: Vec<_> = store
            .member_keys
            .iter()
            .filter(|k| id_set.contains(&k.conversation_id) && k.recipient_id == recipient_id)
            .cloned()
            .collect();
        rows.sort_by_key(|k| k.epoch);
        Ok(rows)
    }

    pub async fn get_messages_by_ids(
        &self,
        access_token: &str,
        message_ids: &[Uuid],
    ) -> Result<Vec<MessageRow>, SupabaseError> {
        if message_ids.is_empty() {
            return Ok(vec![]);
        }
        if self.config.is_some() {
            return run_chunked(message_ids, |chunk| async move {
                let ids: Vec<String> = chunk.iter().map(Uuid::to_string).collect();
                let dtos: Vec<RemoteMessageDto> = self
                    .postgrest_get_query_json(
                        "messages",
                        &[("id", format!("in.({})", ids.join(",")))],
                        access_token,
                    )
                    .await?;
                dtos.into_iter().map(TryInto::try_into).collect()
            })
            .await;
        }

        let now = Utc::now();
        let id_set: std::collections::HashSet<Uuid> = message_ids.iter().copied().collect();
        let store = self.local_store.lock().expect("local store lock");
        Ok(store
            .messages
            .iter()
            .filter(|m| id_set.contains(&m.id) && !m.expires_at.is_some_and(|exp| exp <= now))
            .cloned()
            .collect())
    }

    pub async fn rpc_purge_expired_messages(
        &self,
        access_token: &str,
        caller_id: Uuid,
        conversation_id: Option<Uuid>,
    ) -> Result<Vec<(Uuid, Uuid, Option<String>)>, SupabaseError> {
        #[derive(Deserialize)]
        struct PurgedExpiredRow {
            id: Uuid,
            conversation_id: Uuid,
            media_object_path: Option<String>,
        }

        if self.config.is_some() {
            let body = serde_json::json!({ "p_conv_id": conversation_id });
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "rpc/purge_expired_messages",
                    access_token,
                    Some(&body),
                    &[],
                )
                .await?;
            if !status.is_success() {
                let status_code = status.as_u16();
                if is_auth_error(status_code, &text) {
                    return Err(SupabaseError::AuthRejected(
                        "session expired, please log in again",
                    ));
                }
                if status_code == 403 || text.contains("FORBIDDEN") || text.contains("42501") {
                    return Err(SupabaseError::Forbidden("cannot purge expired messages"));
                }
                return Err(SupabaseError::InvalidResponse);
            }
            let rows: Vec<PurgedExpiredRow> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            return Ok(rows
                .into_iter()
                .map(|r| (r.id, r.conversation_id, r.media_object_path))
                .collect());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        if let Some(cid) = conversation_id {
            if !store
                .members
                .iter()
                .any(|m| m.conversation_id == cid && m.user_id == caller_id)
            {
                return Err(SupabaseError::Forbidden("NOT_A_MEMBER"));
            }
        }
        let my_convs: std::collections::HashSet<Uuid> = store
            .members
            .iter()
            .filter(|m| m.user_id == caller_id)
            .map(|m| m.conversation_id)
            .collect();
        let now = Utc::now();
        let mut purged: Vec<(Uuid, Uuid, Option<String>)> = Vec::new();
        let mut purged_ids: std::collections::HashSet<Uuid> = std::collections::HashSet::new();
        store.messages.retain(|m| {
            let should_delete = m.expires_at.is_some_and(|exp| exp <= now)
                && conversation_id.map_or(true, |c| m.conversation_id == c)
                && my_convs.contains(&m.conversation_id);
            if should_delete {
                purged_ids.insert(m.id);
                purged.push((m.id, m.conversation_id, m.media_object_path.clone()));
                false
            } else {
                true
            }
        });
        if !purged_ids.is_empty() {
            store.pinned_messages.retain(|p| !purged_ids.contains(&p.message_id));
            store.reads.retain(|r| !purged_ids.contains(&r.message_id));
            store.reactions.retain(|r| !purged_ids.contains(&r.message_id));
            store.poll_votes.retain(|v| !purged_ids.contains(&v.message_id));
            store.poll_closures.retain(|c| !purged_ids.contains(&c.message_id));
        }
        Ok(purged)
    }

    pub async fn list_user_read_message_ids(
        &self,
        access_token: &str,
        conversation_id: Uuid,
        user_id: Uuid,
        message_ids: &[Uuid],
    ) -> Result<std::collections::HashSet<Uuid>, SupabaseError> {
        if message_ids.is_empty() {
            return Ok(std::collections::HashSet::new());
        }
        if self.config.is_some() {
            #[derive(Deserialize)]
            struct ReadIdRow {
                message_id: Uuid,
            }
            let rows = run_chunked(message_ids, |chunk| async move {
                let ids: Vec<String> = chunk.iter().map(Uuid::to_string).collect();
                let rows: Vec<ReadIdRow> = self
                    .postgrest_get_query_json(
                        "message_reads",
                        &[
                            ("conversation_id", format!("eq.{conversation_id}")),
                            ("user_id", format!("eq.{user_id}")),
                            ("message_id", format!("in.({})", ids.join(","))),
                            ("select", "message_id".to_string()),
                        ],
                        access_token,
                    )
                    .await?;
                Ok(rows.into_iter().map(|r| r.message_id).collect())
            })
            .await?;
            return Ok(rows.into_iter().collect());
        }

        let id_set: std::collections::HashSet<Uuid> = message_ids.iter().copied().collect();
        let store = self.local_store.lock().expect("local store lock");
        Ok(store
            .reads
            .iter()
            .filter(|r| {
                r.conversation_id == conversation_id
                    && r.user_id == user_id
                    && id_set.contains(&r.message_id)
            })
            .map(|r| r.message_id)
            .collect())
    }

    pub async fn count_unread_messages_after(
        &self,
        access_token: &str,
        conversation_id: Uuid,
        user_id: Uuid,
        created_at: chrono::DateTime<Utc>,
        message_id: Uuid,
    ) -> Result<u32, SupabaseError> {
        if self.config.is_some() {
            let ts = created_at.to_rfc3339();
            let now_ts = Utc::now().to_rfc3339();
            let and_filter = format!(
                "(or(created_at.gt.{ts},and(created_at.eq.{ts},id.gt.{message_id})),or(expires_at.is.null,expires_at.gt.{now_ts}))"
            );
            return self
                .postgrest_head_content_range(
                    "messages",
                    &[
                        ("conversation_id", format!("eq.{conversation_id}")),
                        ("sender_id", format!("neq.{user_id}")),
                        ("is_removed", "eq.false".to_string()),
                        ("and", and_filter),
                    ],
                    access_token,
                    &[("Prefer", "count=exact")],
                )
                .await;
        }

        let now = Utc::now();
        let store = self.local_store.lock().expect("local store lock");
        let count = store
            .messages
            .iter()
            .filter(|m| {
                m.conversation_id == conversation_id
                    && m.sender_id != user_id
                    && !m.is_removed
                    && !m.expires_at.is_some_and(|exp| exp <= now)
                    && (m.created_at > created_at
                        || (m.created_at == created_at && m.id > message_id))
            })
            .count();
        Ok(u32::try_from(count).unwrap_or(u32::MAX))
    }

    pub async fn rpc_count_unread_after_watermarks(
        &self,
        access_token: &str,
        user_id: Uuid,
        watermarks: &std::collections::HashMap<Uuid, crate::platform::dpapi::LocalReadWatermark>,
    ) -> Result<std::collections::HashMap<Uuid, u32>, SupabaseError> {
        #[derive(Deserialize)]
        struct UnreadCountRow {
            conversation_id: Uuid,
            unread_count: i64,
        }

        if watermarks.is_empty() {
            return Ok(std::collections::HashMap::new());
        }

        if self.config.is_some() {
            let mut map_json = serde_json::Map::with_capacity(watermarks.len());
            for (cid, wm) in watermarks {
                map_json.insert(
                    cid.to_string(),
                    serde_json::json!({
                        "created_at": wm.created_at.to_rfc3339(),
                        "message_id": wm.message_id.to_string(),
                    }),
                );
            }
            let body = serde_json::json!({
                "p_watermarks": serde_json::Value::Object(map_json),
            });
            let text = self
                .postgrest_exec(
                    reqwest::Method::POST,
                    "rpc/count_unread_after_watermarks",
                    access_token,
                    Some(&body),
                    &[],
                    SupabaseError::InvalidResponse,
                )
                .await?;
            let rows: Vec<UnreadCountRow> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            return Ok(rows
                .into_iter()
                .map(|r| (r.conversation_id, r.unread_count.max(0) as u32))
                .collect());
        }

        let store = self.local_store.lock().expect("local store lock");
        let my_convs: std::collections::HashSet<Uuid> = store
            .members
            .iter()
            .filter(|m| m.user_id == user_id)
            .map(|m| m.conversation_id)
            .collect();
        let now = Utc::now();
        let mut counts: std::collections::HashMap<Uuid, u32> = watermarks
            .keys()
            .filter(|cid| my_convs.contains(cid))
            .map(|&cid| (cid, 0))
            .collect();
        for m in &store.messages {
            let Some(wm) = watermarks.get(&m.conversation_id) else {
                continue;
            };
            if !counts.contains_key(&m.conversation_id) {
                continue;
            }
            if m.sender_id != user_id
                && !m.is_removed
                && !m.expires_at.is_some_and(|exp| exp <= now)
                && (m.created_at, m.id) > (wm.created_at, wm.message_id)
            {
                *counts.entry(m.conversation_id).or_insert(0) += 1;
            }
        }
        Ok(counts)
    }

}
