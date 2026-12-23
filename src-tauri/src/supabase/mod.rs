pub mod auth;
pub mod postgrest;
pub mod realtime;
pub mod storage;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

/// Secret-redacting error type: Display/Debug never output access tokens, passwords, or keys.
#[derive(Debug, Error)]
pub enum SupabaseError {
    #[error("network request failed")]
    NetworkError,
    #[error("authentication rejected: {0}")]
    AuthRejected(&'static str),
    #[error("not found: {0}")]
    NotFound(&'static str),
    #[error("conflict: {0}")]
    Conflict(&'static str),
    #[error("forbidden: {0}")]
    Forbidden(&'static str),
    #[error("invalid response from backend")]
    InvalidResponse,
}

const COMPILE_TIME_SUPABASE_URL: Option<&str> = option_env!("PRIVATE_TALK_SUPABASE_URL");
const COMPILE_TIME_SUPABASE_ANON_KEY: Option<&str> = option_env!("PRIVATE_TALK_SUPABASE_ANON_KEY");

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SupabaseConfig {
    pub url: String,
    pub anon_key: String,
}

impl SupabaseConfig {
    pub fn from_env() -> Option<Self> {
        let runtime_url = std::env::var("PRIVATE_TALK_SUPABASE_URL").ok();
        let runtime_key = std::env::var("PRIVATE_TALK_SUPABASE_ANON_KEY").ok();
        Self::from_sources(
            runtime_url.as_deref(),
            COMPILE_TIME_SUPABASE_URL,
            runtime_key.as_deref(),
            COMPILE_TIME_SUPABASE_ANON_KEY,
        )
    }

    fn from_sources(
        runtime_url: Option<&str>,
        compile_url: Option<&str>,
        runtime_key: Option<&str>,
        compile_key: Option<&str>,
    ) -> Option<Self> {
        let normalize_url = |raw: Option<&str>| {
            raw.map(|s| s.trim().trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty())
        };
        let normalize_key = |raw: Option<&str>| {
            raw.map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty() && s != "your-anon-key-here")
        };

        let url = normalize_url(runtime_url).or_else(|| normalize_url(compile_url));
        let anon_key = normalize_key(runtime_key).or_else(|| normalize_key(compile_key));

        match (url, anon_key) {
            (Some(u), Some(k)) => Some(Self { url: u, anon_key: k }),
            _ => None,
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProfileRow {
    pub id: Uuid,
    pub username: String,
    pub display_name: String,
    pub avatar_path: Option<String>,
    pub public_enc_key: Vec<u8>,
    pub public_sign_key: Vec<u8>,
    #[serde(default = "default_true")]
    pub share_last_active: bool,
    #[serde(default)]
    pub last_active_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProfileKeyBackupRow {
    pub id: Uuid,
    pub wrapped_priv_keys: Vec<u8>,
    pub kdf_salt: Vec<u8>,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub recovery_wrapped_priv_keys: Option<Vec<u8>>,
    #[serde(default)]
    pub recovery_kdf_salt: Option<Vec<u8>>,
    #[serde(default)]
    pub recovery_auth_hash: Option<String>,
    #[serde(default)]
    pub recovery_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub recovery_failed_attempts: i32,
    #[serde(default)]
    pub recovery_locked_until: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationRow {
    pub id: Uuid,
    pub is_group: bool,
    pub name: Option<String>,
    pub direct_pair_key: Option<String>,
    pub host_id: Option<Uuid>,
    pub current_epoch: i32,
    #[serde(default)]
    pub needs_rekey: bool,
    #[serde(default)]
    pub avatar_path: Option<String>,
    #[serde(default)]
    pub topic_epoch: Option<i32>,
    #[serde(default)]
    pub topic_updated_by: Option<Uuid>,
    #[serde(default)]
    pub topic_nonce: Option<Vec<u8>>,
    #[serde(default)]
    pub topic_ciphertext: Option<Vec<u8>>,
    #[serde(default)]
    pub topic_signature: Option<Vec<u8>>,
    #[serde(default)]
    pub topic_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub disappearing_ttl_seconds: Option<i32>,
    #[serde(default)]
    pub disappearing_updated_by: Option<Uuid>,
    #[serde(default)]
    pub disappearing_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub bg_id: Option<Uuid>,
    #[serde(default)]
    pub bg_epoch: Option<i32>,
    #[serde(default)]
    pub bg_updated_by: Option<Uuid>,
    #[serde(default)]
    pub bg_object_path: Option<String>,
    #[serde(default)]
    pub bg_nonce: Option<Vec<u8>>,
    #[serde(default)]
    pub bg_ciphertext: Option<Vec<u8>>,
    #[serde(default)]
    pub bg_signature: Option<Vec<u8>>,
    #[serde(default)]
    pub bg_updated_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationMemberRow {
    pub conversation_id: Uuid,
    pub user_id: Uuid,
    pub joined_at: DateTime<Utc>,
    pub added_by: Uuid,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationMemberKeyRow {
    pub conversation_id: Uuid,
    pub epoch: i32,
    pub recipient_id: Uuid,
    pub distributor_id: Uuid,
    pub ephemeral_pub_key: Vec<u8>,
    pub nonce: Vec<u8>,
    pub wrapped_key: Vec<u8>,
    pub signature: Vec<u8>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageRow {
    pub id: Uuid,
    pub conversation_id: Uuid,
    pub sender_id: Uuid,
    pub epoch: i32,
    pub nonce: Option<Vec<u8>>,
    pub ciphertext: Option<Vec<u8>>,
    pub signature: Option<Vec<u8>>,
    pub media_object_path: Option<String>,
    pub is_edited: bool,
    pub edited_at: Option<DateTime<Utc>>,
    pub is_removed: bool,
    pub removed_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub expires_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageReadRow {
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    pub user_id: Uuid,
    pub seen_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PinnedMessageRow {
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    pub pinned_by: Uuid,
    pub pinned_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageReactionRow {
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    pub user_id: Uuid,
    pub epoch: i32,
    pub nonce: Vec<u8>,
    pub ciphertext: Vec<u8>,
    pub signature: Vec<u8>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PollVoteRow {
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    pub user_id: Uuid,
    pub epoch: i32,
    pub nonce: Vec<u8>,
    pub ciphertext: Vec<u8>,
    pub signature: Vec<u8>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PollClosureRow {
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    pub closed_by: Uuid,
    pub epoch: i32,
    pub signature: Vec<u8>,
    pub closed_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContactRequestRow {
    pub requester_id: Uuid,
    pub recipient_id: Uuid,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockedUserRow {
    pub blocker_id: Uuid,
    pub blocked_id: Uuid,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PhoneDropChannelRow {
    pub id: Uuid,
    pub user_id: Uuid,
    pub write_token_hash: Vec<u8>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PhoneDropItemRow {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub user_id: Uuid,
    pub sender: crate::crypto::phone_drop::PhoneDropSender,
    pub nonce: Vec<u8>,
    pub ciphertext: Vec<u8>,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PhoneDropPhoneListEntry {
    pub id: Uuid,
    pub sender: crate::crypto::phone_drop::PhoneDropSender,
    pub byte_size: usize,
    pub nonce: Option<Vec<u8>>,
    pub ciphertext: Option<Vec<u8>>,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BugReportRow {
    pub id: Uuid,
    pub reporter_id: Uuid,
    pub title: String,
    pub description: String,
    pub app_version: String,
    pub os_info: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserEncryptedStateRow {
    pub user_id: Uuid,
    pub version: u64,
    pub nonce: Vec<u8>,
    pub ciphertext: Vec<u8>,
    pub signature: Vec<u8>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserStateUpsertResult {
    pub applied: bool,
    pub version: u64,
    pub row: Option<UserEncryptedStateRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushMutedConversationRow {
    pub user_id: Uuid,
    pub conversation_id: Uuid,
    pub muted_until: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushUserSettingsRow {
    pub user_id: Uuid,
    pub dnd_until: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// In-memory store backing local/offline mode and integration tests when no live Supabase URL is configured.
#[derive(Default)]
pub struct LocalLoopbackStore {
    pub auth_passwords: HashMap<String, (Uuid, String)>,
    pub profiles: HashMap<Uuid, ProfileRow>,
    pub profile_key_backups: HashMap<Uuid, ProfileKeyBackupRow>,
    pub contacts: HashMap<Uuid, Vec<Uuid>>,
    pub contact_requests: Vec<ContactRequestRow>,
    pub blocked_users: Vec<BlockedUserRow>,
    pub conversations: HashMap<Uuid, ConversationRow>,
    pub members: Vec<ConversationMemberRow>,
    pub member_keys: Vec<ConversationMemberKeyRow>,
    pub messages: Vec<MessageRow>,
    pub reads: Vec<MessageReadRow>,
    pub pinned_messages: Vec<PinnedMessageRow>,
    pub reactions: Vec<MessageReactionRow>,
    pub poll_votes: Vec<PollVoteRow>,
    pub poll_closures: Vec<PollClosureRow>,
    pub avatars: HashMap<String, Vec<u8>>,
    pub chat_media: HashMap<String, Vec<u8>>,
    pub phone_drop_channels: HashMap<Uuid, PhoneDropChannelRow>,
    pub phone_drop_items: Vec<PhoneDropItemRow>,
    pub bug_reports: Vec<BugReportRow>,
    pub user_encrypted_states: HashMap<Uuid, UserEncryptedStateRow>,
    pub push_muted_conversations: HashMap<(Uuid, Uuid), PushMutedConversationRow>,
    pub push_user_settings: HashMap<Uuid, PushUserSettingsRow>,
}

impl LocalLoopbackStore {
    pub fn try_update_expires_at(
        &mut self,
        message_id: Uuid,
        new_expires_at: Option<DateTime<Utc>>,
    ) -> Result<(), SupabaseError> {
        let msg = self
            .messages
            .iter()
            .find(|m| m.id == message_id)
            .ok_or(SupabaseError::NotFound("message"))?;
        if msg.expires_at != new_expires_at {
            return Err(SupabaseError::Forbidden("EXPIRES_AT_IMMUTABLE"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SupabaseTimeouts {
    pub connect_timeout: Duration,
    pub control_timeout: Duration,
    pub media_inactivity_timeout: Duration,
    pub media_total_timeout: Duration,
}

impl Default for SupabaseTimeouts {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(10),
            control_timeout: Duration::from_secs(30),
            media_inactivity_timeout: Duration::from_secs(60),
            media_total_timeout: Duration::from_secs(600),
        }
    }
}

#[derive(Clone)]
pub struct SupabaseClient {
    pub config: Option<SupabaseConfig>,
    pub http: reqwest::Client,
    pub media_http: reqwest::Client,
    pub timeouts: SupabaseTimeouts,
    pub local_store: Arc<Mutex<LocalLoopbackStore>>,
}

impl SupabaseClient {
    pub fn supabase_url_and_anon_key(&self) -> (String, String) {
        match &self.config {
            Some(cfg) => (cfg.url.clone(), cfg.anon_key.clone()),
            None => (
                "https://loopback.local".to_string(),
                "loopback-anon".to_string(),
            ),
        }
    }
    pub fn new(config: Option<SupabaseConfig>) -> Self {
        Self::with_timeouts(config, SupabaseTimeouts::default())
    }

    pub fn with_timeouts(config: Option<SupabaseConfig>, timeouts: SupabaseTimeouts) -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(timeouts.connect_timeout)
            .timeout(timeouts.control_timeout)
            .build()
            .expect("reqwest control client");
        let media_http = reqwest::Client::builder()
            .connect_timeout(timeouts.connect_timeout)
            .read_timeout(timeouts.media_inactivity_timeout)
            .timeout(timeouts.media_total_timeout)
            .build()
            .expect("reqwest media client");
        Self {
            config,
            http,
            media_http,
            timeouts,
            local_store: Arc::new(Mutex::new(LocalLoopbackStore::default())),
        }
    }

    pub fn new_local() -> Self {
        Self::new(None)
    }
}

#[cfg(test)]
mod tests {
    use super::SupabaseConfig;

    #[test]
    fn resolves_runtime_over_compile_time_and_rejects_placeholder() {
        let compiled = SupabaseConfig::from_sources(
            None,
            Some("https://demo.supabase.co/"),
            None,
            Some("compile-anon-key"),
        );
        assert_eq!(
            compiled,
            Some(SupabaseConfig {
                url: "https://demo.supabase.co".to_string(),
                anon_key: "compile-anon-key".to_string(),
            })
        );

        let overridden = SupabaseConfig::from_sources(
            Some("http://127.0.0.1:54321/"),
            Some("https://demo.supabase.co/"),
            Some("runtime-anon-key"),
            Some("compile-anon-key"),
        );
        assert_eq!(
            overridden,
            Some(SupabaseConfig {
                url: "http://127.0.0.1:54321".to_string(),
                anon_key: "runtime-anon-key".to_string(),
            })
        );

        assert_eq!(
            SupabaseConfig::from_sources(
                None,
                Some("https://demo.supabase.co"),
                None,
                Some("your-anon-key-here"),
            ),
            None
        );
    }
}
