pub mod bug_reports;
mod conversations;
mod messages;
mod phone_drop;
mod profiles;
pub mod user_state;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    ConversationMemberKeyRow, ConversationRow, LocalLoopbackStore, MessageRow, ProfileKeyBackupRow,
    ProfileRow, SupabaseError,
};

#[derive(Clone, Copy)]
pub struct EncryptedNoticeInput<'a> {
    pub notice_id: Uuid,
    pub epoch: i32,
    pub nonce: &'a [u8],
    pub ciphertext: &'a [u8],
    pub signature: &'a [u8],
}

pub(crate) fn is_blocked_between(store: &LocalLoopbackStore, a: Uuid, b: Uuid) -> bool {
    store
        .blocked_users
        .iter()
        .any(|row| (row.blocker_id == a && row.blocked_id == b) || (row.blocker_id == b && row.blocked_id == a))
}

pub(crate) fn is_direct_conversation_blocked(
    store: &LocalLoopbackStore,
    conv_id: Uuid,
    uid: Uuid,
) -> bool {
    let Some(conv) = store.conversations.get(&conv_id) else {
        return false;
    };
    if conv.is_group {
        return false;
    }
    if !store
        .members
        .iter()
        .any(|m| m.conversation_id == conv_id && m.user_id == uid)
    {
        return false;
    }
    store
        .members
        .iter()
        .any(|m| m.conversation_id == conv_id && m.user_id != uid && is_blocked_between(store, uid, m.user_id))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WrappedKeyRpcItem {
    pub recipient_id: Uuid,
    pub ephemeral_pub_key_b64: String,
    pub nonce_b64: String,
    pub wrapped_key_b64: String,
    pub signature_b64: String,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteProfileDto {
    id: Uuid,
    username: String,
    display_name: String,
    avatar_path: Option<String>,
    public_enc_key: String,
    public_sign_key: String,
    #[serde(default = "default_true")]
    share_last_active: bool,
    #[serde(default)]
    last_active_at: Option<chrono::DateTime<Utc>>,
    created_at: chrono::DateTime<Utc>,
    updated_at: chrono::DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteProfileKeyBackupDto {
    id: Uuid,
    wrapped_priv_keys: String,
    kdf_salt: String,
    updated_at: chrono::DateTime<Utc>,
}

fn pg_bytea_to_vec(hex_or_b64: &str) -> Result<Vec<u8>, SupabaseError> {
    if let Some(stripped) = hex_or_b64.strip_prefix("\\x") {
        hex::decode(stripped).map_err(|_| SupabaseError::InvalidResponse)
    } else {
        B64.decode(hex_or_b64).map_err(|_| SupabaseError::InvalidResponse)
    }
}

fn vec_to_pg_bytea(bytes: &[u8]) -> String {
    format!("\\x{}", hex::encode(bytes))
}

impl TryFrom<RemoteProfileDto> for ProfileRow {
    type Error = SupabaseError;

    fn try_from(value: RemoteProfileDto) -> Result<Self, Self::Error> {
        Ok(Self {
            id: value.id,
            username: value.username,
            display_name: value.display_name,
            avatar_path: value.avatar_path,
            public_enc_key: pg_bytea_to_vec(&value.public_enc_key)?,
            public_sign_key: pg_bytea_to_vec(&value.public_sign_key)?,
            share_last_active: value.share_last_active,
            last_active_at: value.last_active_at,
            created_at: value.created_at,
            updated_at: value.updated_at,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteConversationDto {
    id: Uuid,
    is_group: bool,
    name: Option<String>,
    direct_pair_key: Option<String>,
    host_id: Option<Uuid>,
    current_epoch: i32,
    #[serde(default)]
    needs_rekey: bool,
    #[serde(default)]
    avatar_path: Option<String>,
    #[serde(default)]
    topic_epoch: Option<i32>,
    #[serde(default)]
    topic_updated_by: Option<Uuid>,
    #[serde(default)]
    topic_nonce: Option<String>,
    #[serde(default)]
    topic_ciphertext: Option<String>,
    #[serde(default)]
    topic_signature: Option<String>,
    #[serde(default)]
    topic_updated_at: Option<chrono::DateTime<Utc>>,
    #[serde(default)]
    disappearing_ttl_seconds: Option<i32>,
    #[serde(default)]
    disappearing_updated_by: Option<Uuid>,
    #[serde(default)]
    disappearing_updated_at: Option<chrono::DateTime<Utc>>,
    #[serde(default)]
    bg_id: Option<Uuid>,
    #[serde(default)]
    bg_epoch: Option<i32>,
    #[serde(default)]
    bg_updated_by: Option<Uuid>,
    #[serde(default)]
    bg_object_path: Option<String>,
    #[serde(default)]
    bg_nonce: Option<String>,
    #[serde(default)]
    bg_ciphertext: Option<String>,
    #[serde(default)]
    bg_signature: Option<String>,
    #[serde(default)]
    bg_updated_at: Option<chrono::DateTime<Utc>>,
    created_at: chrono::DateTime<Utc>,
    updated_at: chrono::DateTime<Utc>,
}

impl TryFrom<RemoteConversationDto> for ConversationRow {
    type Error = SupabaseError;

    fn try_from(v: RemoteConversationDto) -> Result<Self, Self::Error> {
        Ok(Self {
            id: v.id,
            is_group: v.is_group,
            name: v.name,
            direct_pair_key: v.direct_pair_key,
            host_id: v.host_id,
            current_epoch: v.current_epoch,
            needs_rekey: v.needs_rekey,
            avatar_path: v.avatar_path,
            topic_epoch: v.topic_epoch,
            topic_updated_by: v.topic_updated_by,
            topic_nonce: v.topic_nonce.as_deref().map(pg_bytea_to_vec).transpose()?,
            topic_ciphertext: v.topic_ciphertext.as_deref().map(pg_bytea_to_vec).transpose()?,
            topic_signature: v.topic_signature.as_deref().map(pg_bytea_to_vec).transpose()?,
            topic_updated_at: v.topic_updated_at,
            disappearing_ttl_seconds: v.disappearing_ttl_seconds,
            disappearing_updated_by: v.disappearing_updated_by,
            disappearing_updated_at: v.disappearing_updated_at,
            bg_id: v.bg_id,
            bg_epoch: v.bg_epoch,
            bg_updated_by: v.bg_updated_by,
            bg_object_path: v.bg_object_path,
            bg_nonce: v.bg_nonce.as_deref().map(pg_bytea_to_vec).transpose()?,
            bg_ciphertext: v.bg_ciphertext.as_deref().map(pg_bytea_to_vec).transpose()?,
            bg_signature: v.bg_signature.as_deref().map(pg_bytea_to_vec).transpose()?,
            bg_updated_at: v.bg_updated_at,
            created_at: v.created_at,
            updated_at: v.updated_at,
        })
    }
}

impl TryFrom<RemoteProfileKeyBackupDto> for ProfileKeyBackupRow {
    type Error = SupabaseError;

    fn try_from(value: RemoteProfileKeyBackupDto) -> Result<Self, Self::Error> {
        Ok(Self {
            id: value.id,
            wrapped_priv_keys: pg_bytea_to_vec(&value.wrapped_priv_keys)?,
            kdf_salt: pg_bytea_to_vec(&value.kdf_salt)?,
            updated_at: value.updated_at,
            recovery_wrapped_priv_keys: None,
            recovery_kdf_salt: None,
            recovery_auth_hash: None,
            recovery_updated_at: None,
            recovery_failed_attempts: 0,
            recovery_locked_until: None,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteMessageDto {
    id: Uuid,
    conversation_id: Uuid,
    sender_id: Uuid,
    epoch: i32,
    nonce: Option<String>,
    ciphertext: Option<String>,
    signature: Option<String>,
    media_object_path: Option<String>,
    is_edited: bool,
    edited_at: Option<chrono::DateTime<Utc>>,
    is_removed: bool,
    removed_at: Option<chrono::DateTime<Utc>>,
    #[serde(default)]
    expires_at: Option<chrono::DateTime<Utc>>,
    created_at: chrono::DateTime<Utc>,
}

impl TryFrom<RemoteMessageDto> for MessageRow {
    type Error = SupabaseError;

    fn try_from(v: RemoteMessageDto) -> Result<Self, Self::Error> {
        Ok(Self {
            id: v.id,
            conversation_id: v.conversation_id,
            sender_id: v.sender_id,
            epoch: v.epoch,
            nonce: v.nonce.as_deref().map(pg_bytea_to_vec).transpose()?,
            ciphertext: v.ciphertext.as_deref().map(pg_bytea_to_vec).transpose()?,
            signature: v.signature.as_deref().map(pg_bytea_to_vec).transpose()?,
            media_object_path: v.media_object_path,
            is_edited: v.is_edited,
            edited_at: v.edited_at,
            is_removed: v.is_removed,
            removed_at: v.removed_at,
            expires_at: v.expires_at,
            created_at: v.created_at,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteKeyDto {
    conversation_id: Uuid,
    epoch: i32,
    recipient_id: Uuid,
    distributor_id: Uuid,
    ephemeral_pub_key: String,
    nonce: String,
    wrapped_key: String,
    signature: String,
    created_at: chrono::DateTime<Utc>,
}

impl TryFrom<RemoteKeyDto> for ConversationMemberKeyRow {
    type Error = SupabaseError;

    fn try_from(v: RemoteKeyDto) -> Result<Self, Self::Error> {
        Ok(Self {
            conversation_id: v.conversation_id,
            epoch: v.epoch,
            recipient_id: v.recipient_id,
            distributor_id: v.distributor_id,
            ephemeral_pub_key: pg_bytea_to_vec(&v.ephemeral_pub_key)?,
            nonce: pg_bytea_to_vec(&v.nonce)?,
            wrapped_key: pg_bytea_to_vec(&v.wrapped_key)?,
            signature: pg_bytea_to_vec(&v.signature)?,
            created_at: v.created_at,
        })
    }
}

fn is_auth_error(status: u16, body: &str) -> bool {
    status == 401
        || body.contains("PGRST303")
        || body.contains("JWT expired")
        || body.contains("NOT_AUTHENTICATED")
}

pub(crate) const POSTGREST_PAGE_SIZE: usize = 1000;

impl super::SupabaseClient {
    async fn postgrest_send_raw(
        &self,
        method: reqwest::Method,
        path_and_query: &str,
        query: Option<&[(&str, String)]>,
        bearer_override: Option<&str>,
        body: Option<&serde_json::Value>,
        extra_headers: &[(&str, &str)],
    ) -> Result<reqwest::Response, SupabaseError> {
        let cfg = self.config.as_ref().ok_or(SupabaseError::InvalidResponse)?;
        let url = format!("{}/rest/v1/{}", cfg.url, path_and_query.trim_start_matches('/'));
        let bearer = bearer_override.unwrap_or(&cfg.anon_key);
        let mut req = self
            .http
            .request(method, &url)
            .header("apikey", &cfg.anon_key)
            .bearer_auth(bearer);
        if let Some(q) = query {
            req = req.query(q);
        }
        for (k, v) in extra_headers {
            req = req.header(*k, *v);
        }
        if let Some(json_body) = body {
            req = req.json(json_body);
        }
        req.send().await.map_err(|_| SupabaseError::NetworkError)
    }

    async fn postgrest_send(
        &self,
        method: reqwest::Method,
        path_and_query: &str,
        bearer_override: Option<&str>,
        body: Option<&serde_json::Value>,
        extra_headers: &[(&str, &str)],
    ) -> Result<(reqwest::StatusCode, String), SupabaseError> {
        let resp = self
            .postgrest_send_raw(method, path_and_query, None, bearer_override, body, extra_headers)
            .await?;
        let status = resp.status();
        let text = resp.text().await.map_err(|_| SupabaseError::NetworkError)?;
        Ok((status, text))
    }

    pub(crate) async fn postgrest_request(
        &self,
        method: reqwest::Method,
        path_and_query: &str,
        access_token: &str,
        body: Option<&serde_json::Value>,
        extra_headers: &[(&str, &str)],
    ) -> Result<(reqwest::StatusCode, String), SupabaseError> {
        self.postgrest_send(method, path_and_query, Some(access_token), body, extra_headers)
            .await
    }

    pub(crate) async fn postgrest_anon_request(
        &self,
        method: reqwest::Method,
        path_and_query: &str,
        body: Option<&serde_json::Value>,
        extra_headers: &[(&str, &str)],
    ) -> Result<(reqwest::StatusCode, String), SupabaseError> {
        self.postgrest_send(method, path_and_query, None, body, extra_headers)
            .await
    }

    pub(crate) async fn postgrest_get_query_json<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, String)],
        access_token: &str,
    ) -> Result<T, SupabaseError> {
        let resp = self
            .postgrest_send_raw(
                reqwest::Method::GET,
                path,
                Some(query),
                Some(access_token),
                None,
                &[],
            )
            .await?;
        let status = resp.status();
        let text = resp.text().await.map_err(|_| SupabaseError::NetworkError)?;
        if is_auth_error(status.as_u16(), &text) {
            return Err(SupabaseError::AuthRejected(
                "session expired, please log in again",
            ));
        }
        if !status.is_success() {
            return Err(SupabaseError::InvalidResponse);
        }
        serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)
    }

    pub(crate) async fn postgrest_head_content_range(
        &self,
        path: &str,
        query: &[(&str, String)],
        access_token: &str,
        extra_headers: &[(&str, &str)],
    ) -> Result<u32, SupabaseError> {
        let resp = self
            .postgrest_send_raw(
                reqwest::Method::HEAD,
                path,
                Some(query),
                Some(access_token),
                None,
                extra_headers,
            )
            .await?;
        if !resp.status().is_success() {
            return Err(SupabaseError::Forbidden("cannot count unread messages"));
        }
        let total = resp
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.rsplit('/').next())
            .and_then(|n| n.parse::<u32>().ok())
            .unwrap_or(0);
        Ok(total)
    }

    pub(crate) async fn postgrest_exec(
        &self,
        method: reqwest::Method,
        path_and_query: &str,
        access_token: &str,
        body: Option<&serde_json::Value>,
        extra_headers: &[(&str, &str)],
        err_on_fail: SupabaseError,
    ) -> Result<String, SupabaseError> {
        let (status, text) = self
            .postgrest_request(method, path_and_query, access_token, body, extra_headers)
            .await?;
        if !status.is_success() {
            if is_auth_error(status.as_u16(), &text) {
                return Err(SupabaseError::AuthRejected(
                    "session expired, please log in again",
                ));
            }
            return Err(err_on_fail);
        }
        Ok(text)
    }

    pub(crate) async fn postgrest_get_json<T: serde::de::DeserializeOwned>(
        &self,
        path_and_query: &str,
        access_token: &str,
        extra_headers: &[(&str, &str)],
    ) -> Result<T, SupabaseError> {
        let (status, text) = self
            .postgrest_request(
                reqwest::Method::GET,
                path_and_query,
                access_token,
                None,
                extra_headers,
            )
            .await?;
        if is_auth_error(status.as_u16(), &text) {
            return Err(SupabaseError::AuthRejected("JWT expired or unauthorized"));
        }
        if !status.is_success() {
            return Err(SupabaseError::InvalidResponse);
        }
        serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)
    }

    pub(crate) async fn postgrest_get_paginated<T: serde::de::DeserializeOwned>(
        &self,
        path_and_query: &str,
        access_token: &str,
    ) -> Result<Vec<T>, SupabaseError> {
        let mut all = Vec::new();
        let mut offset = 0usize;
        loop {
            let range = format!("{}-{}", offset, offset + POSTGREST_PAGE_SIZE - 1);
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::GET,
                    path_and_query,
                    access_token,
                    None,
                    &[("Range", &range)],
                )
                .await?;
            if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && offset > 0 {
                break;
            }
            if is_auth_error(status.as_u16(), &text) {
                return Err(SupabaseError::AuthRejected("JWT expired or unauthorized"));
            }
            if !status.is_success() {
                return Err(SupabaseError::InvalidResponse);
            }
            let page: Vec<T> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            let count = page.len();
            all.extend(page);
            if count < POSTGREST_PAGE_SIZE {
                break;
            }
            offset += POSTGREST_PAGE_SIZE;
        }
        Ok(all)
    }
}

