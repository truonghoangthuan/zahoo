pub mod auth;
pub mod bug_reports;
pub mod contacts;
pub mod conversations;
pub mod dto;
pub mod messages;
pub mod outbox;
pub mod phone_drop;
pub mod preferences;
pub mod realtime;
pub mod spoiler;
pub mod updater;
pub mod user_state_sync;

pub use dto::*;
pub use preferences::*;
pub use realtime::*;
pub use crate::state::ConversationMeta;

use std::collections::{HashMap, HashSet};
use std::num::NonZeroUsize;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use lru::LruCache;
use uuid::Uuid;

use crate::crypto::keys::compute_identity_fingerprint;
use crate::platform::dpapi::{
    default_session_path, delete_session_at_path, save_session_to_path, ConversationAlertMode,
    DpapiProtectedSession,
};
use crate::platform::preferences::{
    default_preferences_path, load_preferences_from_path, DesktopPreferences,
};
use crate::state::media_cache::{DecryptedMediaCache, MediaDescriptorCache, StagedPasteCache};
use crate::state::search_index::SearchIndex;
use crate::state::{AvatarCache, ConversationSummaryCache, ProfileCache};
use crate::supabase::auth::jwt_is_expiring;
use crate::supabase::realtime::RealtimeManager;
use crate::supabase::{ProfileRow, SupabaseClient, SupabaseConfig, SupabaseError};
use crate::updater::UpdaterManager;

pub type OutboxPastedBlob = (String, String, zeroize::Zeroizing<Vec<u8>>);
pub type OutboxPastedBlobCache = Mutex<HashMap<Uuid, OutboxPastedBlob>>;

pub struct AppState {
    pub session: Arc<Mutex<Option<DpapiProtectedSession>>>,
    pub session_file_lock: Arc<Mutex<()>>,
    pub refresh_lock: tokio::sync::Mutex<()>,
    pub outbox_flush_lock: tokio::sync::Mutex<()>,
    pub outbox_pasted_blobs: OutboxPastedBlobCache,
    pub outbox_sending_ids: Mutex<HashSet<Uuid>>,
    pub staged_paste_cache: StagedPasteCache,
    pub phone_drop_poll_lock: tokio::sync::Mutex<()>,
    pub sync_lock: tokio::sync::Mutex<()>,
    pub conversation_summary_cache: ConversationSummaryCache,
    pub session_path: PathBuf,
    pub preferences_path: PathBuf,
    pub preferences: Mutex<DesktopPreferences>,
    pub preferences_file_lock: Mutex<()>,
    pub quitting: AtomicBool,
    pub toast_conversations: Mutex<LruCache<i32, Uuid>>,
    pub supabase: SupabaseClient,
    pub media_cache: DecryptedMediaCache,
    pub media_descriptor_cache: MediaDescriptorCache,
    pub search_index: SearchIndex,
    pub profile_cache: ProfileCache,
    pub avatar_cache: AvatarCache,
    pub realtime: RealtimeManager,
    pub updater: Arc<UpdaterManager>,
    pub recent_sent_ids: Mutex<LruCache<Uuid, Instant>>,
    pub badge_refresh_pending: Arc<AtomicBool>,
    pub pending_seen_batch: Arc<Mutex<HashSet<(Uuid, Uuid)>>>,
    pub seen_batch_scheduled: Arc<AtomicBool>,
    pub outbox_retry_scheduled: Arc<AtomicBool>,
    pub outbox_retry_base_delay: std::time::Duration,
}

impl AppState {
    pub fn from_env() -> Self {
        let preferences_path = default_preferences_path(None);
        let preferences = load_preferences_from_path(&preferences_path);
        Self {
            session: Arc::new(Mutex::new(None)),
            session_file_lock: Arc::new(Mutex::new(())),
            refresh_lock: tokio::sync::Mutex::new(()),
            outbox_flush_lock: tokio::sync::Mutex::new(()),
            outbox_pasted_blobs: Mutex::new(HashMap::new()),
            outbox_sending_ids: Mutex::new(HashSet::new()),
            staged_paste_cache: StagedPasteCache::new(),
            phone_drop_poll_lock: tokio::sync::Mutex::new(()),
            sync_lock: tokio::sync::Mutex::new(()),
            conversation_summary_cache: ConversationSummaryCache::new(),
            session_path: default_session_path(None),
            preferences_path,
            preferences: Mutex::new(preferences),
            preferences_file_lock: Mutex::new(()),
            quitting: AtomicBool::new(false),
            toast_conversations: Mutex::new(LruCache::new(NonZeroUsize::new(64).expect("nonzero"))),
            supabase: SupabaseClient::new(SupabaseConfig::from_env()),
            media_cache: DecryptedMediaCache::new(),
            media_descriptor_cache: MediaDescriptorCache::new(),
            search_index: SearchIndex::new(),
            profile_cache: ProfileCache::new(),
            avatar_cache: AvatarCache::new(),
            realtime: RealtimeManager::new(),
            updater: Arc::new(UpdaterManager::from_env()),
            recent_sent_ids: Mutex::new(LruCache::new(NonZeroUsize::new(64).expect("nonzero"))),
            badge_refresh_pending: Arc::new(AtomicBool::new(false)),
            pending_seen_batch: Arc::new(Mutex::new(HashSet::new())),
            seen_batch_scheduled: Arc::new(AtomicBool::new(false)),
            outbox_retry_scheduled: Arc::new(AtomicBool::new(false)),
            outbox_retry_base_delay: std::time::Duration::from_secs(2),
        }
    }

    pub fn new_for_test(session_path: PathBuf, supabase: SupabaseClient) -> Self {
        let preferences_path = session_path.with_file_name("preferences.json");
        let preferences = load_preferences_from_path(&preferences_path);
        Self {
            session: Arc::new(Mutex::new(None)),
            session_file_lock: Arc::new(Mutex::new(())),
            refresh_lock: tokio::sync::Mutex::new(()),
            outbox_flush_lock: tokio::sync::Mutex::new(()),
            outbox_pasted_blobs: Mutex::new(HashMap::new()),
            outbox_sending_ids: Mutex::new(HashSet::new()),
            staged_paste_cache: StagedPasteCache::new(),
            phone_drop_poll_lock: tokio::sync::Mutex::new(()),
            sync_lock: tokio::sync::Mutex::new(()),
            conversation_summary_cache: ConversationSummaryCache::new(),
            session_path,
            preferences_path,
            preferences: Mutex::new(preferences),
            preferences_file_lock: Mutex::new(()),
            quitting: AtomicBool::new(false),
            toast_conversations: Mutex::new(LruCache::new(NonZeroUsize::new(64).expect("nonzero"))),
            supabase,
            media_cache: DecryptedMediaCache::new(),
            media_descriptor_cache: MediaDescriptorCache::new(),
            search_index: SearchIndex::new(),
            profile_cache: ProfileCache::new(),
            avatar_cache: AvatarCache::new(),
            realtime: RealtimeManager::new(),
            updater: Arc::new(UpdaterManager::from_env()),
            recent_sent_ids: Mutex::new(LruCache::new(NonZeroUsize::new(64).expect("nonzero"))),
            badge_refresh_pending: Arc::new(AtomicBool::new(false)),
            pending_seen_batch: Arc::new(Mutex::new(HashSet::new())),
            seen_batch_scheduled: Arc::new(AtomicBool::new(false)),
            outbox_retry_scheduled: Arc::new(AtomicBool::new(false)),
            outbox_retry_base_delay: std::time::Duration::from_secs(2),
        }
    }

    pub fn active_session(&self) -> Result<DpapiProtectedSession, AppError> {
        self.session
            .lock()
            .expect("session mutex")
            .clone()
            .ok_or_else(|| AppError::new("NOT_AUTHENTICATED", "No active session"))
    }

    pub fn unlocked_user_id(&self) -> Option<Uuid> {
        self.session
            .lock()
            .expect("session mutex")
            .as_ref()
            .filter(|s| !s.is_locked)
            .map(|s| s.user_id)
    }

    pub fn is_session_unlocked(&self) -> bool {
        self.unlocked_user_id().is_some()
    }

    pub fn inspect_session<R>(&self, f: impl FnOnce(&DpapiProtectedSession) -> R) -> Option<R> {
        self.session
            .lock()
            .expect("session mutex")
            .as_ref()
            .map(f)
    }

    /// Applies targeted field mutations only if `expected_user_id` is still signed in,
    /// persisting atomically under `session_file_lock` inside `spawn_blocking` ONLY when
    /// `mutator` returns `true` (zero `CryptProtectData` calls or disk writes when unchanged).
    pub async fn mutate_session_if_dirty<F>(
        &self,
        expected_user_id: Uuid,
        mutator: F,
    ) -> Result<Option<DpapiProtectedSession>, AppError>
    where
        F: FnOnce(&mut DpapiProtectedSession) -> bool + Send + 'static,
    {
        let file_lock = Arc::clone(&self.session_file_lock);
        let session_arc = Arc::clone(&self.session);
        let session_path = self.session_path.clone();
        tokio::task::spawn_blocking(move || {
            let _file_guard = file_lock.lock().expect("session file lock");
            let snapshot = {
                let mut guard = session_arc.lock().expect("session mutex");
                let Some(cur) = guard.as_mut() else {
                    return Ok(None);
                };
                if cur.user_id != expected_user_id {
                    return Ok(None);
                }
                if !mutator(cur) {
                    return Ok(None);
                }
                cur.clone()
            };
            save_session_to_path(&session_path, &snapshot)
                .map_err(|_| AppError::new("DPAPI_ERROR", "Failed to persist Windows DPAPI session"))?;
            Ok(Some(snapshot))
        })
        .await
        .map_err(|_| AppError::new("DPAPI_ERROR", "Session persistence task failed"))?
    }

    /// Applies targeted field mutations only if `expected_user_id` is still signed in,
    /// then persists atomically under `session_file_lock` inside `spawn_blocking`
    /// so post-logout tasks never resurrect disk state or block Tokio workers.
    pub async fn mutate_session_for_user<F>(
        &self,
        expected_user_id: Uuid,
        mutator: F,
    ) -> Result<Option<DpapiProtectedSession>, AppError>
    where
        F: FnOnce(&mut DpapiProtectedSession) + Send + 'static,
    {
        self.mutate_session_if_dirty(expected_user_id, move |cur| {
            mutator(cur);
            true
        })
        .await
    }

    /// Returns the active session, refreshing an expired or near-expiry Supabase JWT
    /// under `refresh_lock` so single-use refresh tokens are never raced.
    pub fn clear_ephemeral_caches(&self) {
        self.media_cache.clear();
        self.media_descriptor_cache.clear();
        self.search_index.clear();
        self.profile_cache.clear();
        self.avatar_cache.clear();
        self.conversation_summary_cache.clear();
        self.staged_paste_cache.clear();
        self.outbox_sending_ids
            .lock()
            .expect("outbox_sending_ids")
            .clear();
        self.outbox_pasted_blobs
            .lock()
            .expect("outbox pasted blobs")
            .clear();
        self.recent_sent_ids
            .lock()
            .expect("recent_sent_ids")
            .clear();
    }

    pub async fn clear_session_fail_closed_for_user(&self, expected_user_id: Uuid) -> bool {
        let file_lock = Arc::clone(&self.session_file_lock);
        let session_arc = Arc::clone(&self.session);
        let session_path = self.session_path.clone();
        let cleared = tokio::task::spawn_blocking(move || {
            let _file_guard = file_lock.lock().expect("session file lock");
            let mut guard = session_arc.lock().expect("session mutex");
            if guard.as_ref().is_none_or(|s| s.user_id != expected_user_id) {
                return false;
            }
            drop(guard.take());
            let _ = delete_session_at_path(&session_path);
            true
        })
        .await
        .unwrap_or(false);

        if cleared {
            self.realtime.disconnect();
            self.clear_ephemeral_caches();
        }
        cleared
    }

    pub async fn refresh_session_tokens_coordinated(
        &self,
        expected_user_id: Uuid,
        allow_locked: bool,
    ) -> Result<DpapiProtectedSession, AppError> {
        self.refresh_session_tokens_coordinated_force(expected_user_id, allow_locked, None)
            .await
    }

    pub async fn refresh_session_tokens_coordinated_force(
        &self,
        expected_user_id: Uuid,
        allow_locked: bool,
        force_if_token_equals: Option<&str>,
    ) -> Result<DpapiProtectedSession, AppError> {
        let _guard = self.refresh_lock.lock().await;
        let current = self.active_session()?;
        if current.user_id != expected_user_id {
            return Err(AppError::new("NOT_AUTHENTICATED", "No active session"));
        }
        if current.is_locked && !allow_locked {
            return Err(AppError::new("SESSION_LOCKED", "Session is locked."));
        }
        let force_refresh = force_if_token_equals
            .is_some_and(|tok| tok == current.supabase_access_token.as_str());
        if !jwt_is_expiring(&current.supabase_access_token, 60) && !force_refresh {
            return Ok(current);
        }

        match self
            .supabase
            .auth_refresh(&current.supabase_refresh_token)
            .await
        {
            Ok(tokens) => {
                let file_lock = Arc::clone(&self.session_file_lock);
                let session_arc = Arc::clone(&self.session);
                let session_path = self.session_path.clone();
                let updated = tokio::task::spawn_blocking(move || {
                    let _file_guard = file_lock.lock().expect("session file lock");
                    let snapshot = {
                        let mut guard = session_arc.lock().expect("session mutex");
                        let Some(cur) = guard.as_mut() else {
                            return Err(AppError::new("NOT_AUTHENTICATED", "No active session"));
                        };
                        if cur.user_id != expected_user_id {
                            return Err(AppError::new("NOT_AUTHENTICATED", "No active session"));
                        }
                        if cur.is_locked && !allow_locked {
                            return Err(AppError::new("SESSION_LOCKED", "Session is locked."));
                        }
                        cur.supabase_access_token = tokens.access_token;
                        cur.supabase_refresh_token = tokens.refresh_token;
                        cur.clone()
                    };
                    save_session_to_path(&session_path, &snapshot).map_err(|_| {
                        AppError::new("DPAPI_ERROR", "Failed to persist Windows DPAPI session")
                    })?;
                    Ok(snapshot)
                })
                .await
                .map_err(|_| AppError::new("DPAPI_ERROR", "Session persistence task failed"))??;

                self.realtime.push_access_token(&updated.supabase_access_token);
                Ok(updated)
            }
            Err(SupabaseError::AuthRejected(_)) => {
                self.clear_session_fail_closed_for_user(expected_user_id).await;
                Err(AppError::from(SupabaseError::AuthRejected(
                    "session expired, please log in again",
                )))
            }
            Err(err) => Err(AppError::from(err)),
        }
    }

    pub async fn ensure_active_session(&self) -> Result<DpapiProtectedSession, AppError> {
        let sess = self.active_session()?;
        if sess.is_locked {
            return Err(AppError::new("SESSION_LOCKED", "Session is locked."));
        }
        if !jwt_is_expiring(&sess.supabase_access_token, 60) {
            return Ok(sess);
        }
        self.refresh_session_tokens_coordinated(sess.user_id, false).await
    }
}

pub fn validate_username(username: &str) -> Result<String, AppError> {
    let trimmed = username.trim();
    let valid = (3..=32).contains(&trimmed.len())
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !valid {
        return Err(AppError::new(
            "INVALID_USERNAME",
            "Username must be 3-32 ASCII letters, numbers, or underscores.",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_display_name(display_name: &str) -> Result<String, AppError> {
    let trimmed = display_name.trim();
    let len = trimmed.chars().count();
    if !(1..=64).contains(&len) {
        return Err(AppError::new(
            "INVALID_DISPLAY_NAME",
            "Display name must be between 1 and 64 characters.",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_group_name(name: &str) -> Result<String, AppError> {
    let trimmed = name.trim();
    let len = trimmed.chars().count();
    if !(1..=80).contains(&len) || trimmed.chars().any(|c| c.is_control()) {
        return Err(AppError::new(
            "INVALID_GROUP_NAME",
            "Group name must be between 1 and 80 characters.",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_avatar_object_path(path: &str) -> Option<(Uuid, &str)> {
    let mut parts = path.split('/');
    let user_str = parts.next()?;
    let filename = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let uid = Uuid::parse_str(user_str).ok()?;
    if filename.is_empty()
        || filename.contains("..")
        || !filename
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return None;
    }
    let lower = filename.to_ascii_lowercase();
    if !(lower.ends_with(".png")
        || lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".webp"))
    {
        return None;
    }
    Some((uid, filename))
}

pub fn media_protocol_url(path: &str) -> String {
    let normalized = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };
    #[cfg(windows)]
    {
        format!("http://privatetalk-media.localhost{normalized}")
    }
    #[cfg(not(windows))]
    {
        format!("privatetalk-media://localhost{normalized}")
    }
}

pub fn resolve_avatar_url(avatar_path: &Option<String>) -> Option<String> {
    let path = avatar_path.as_deref()?;
    let (uid, filename) = validate_avatar_object_path(path)?;
    Some(media_protocol_url(&format!("/avatar/{uid}/{filename}")))
}

pub fn validate_group_avatar_object_path(path: &str) -> Option<(Uuid, &str)> {
    let mut parts = path.split('/');
    let prefix = parts.next()?;
    let conv_part = parts.next()?;
    let filename = parts.next()?;
    if prefix != "groups" || parts.next().is_some() {
        return None;
    }
    let cid = Uuid::parse_str(conv_part).ok()?;
    let valid_chars = !filename.is_empty()
        && filename.len() <= 128
        && !filename.contains("..")
        && filename
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    let lower = filename.to_ascii_lowercase();
    if !valid_chars
        || !(lower.ends_with(".png")
            || lower.ends_with(".jpg")
            || lower.ends_with(".jpeg")
            || lower.ends_with(".webp"))
    {
        return None;
    }
    Some((cid, filename))
}

pub fn resolve_group_avatar_url(avatar_path: &Option<String>) -> Option<String> {
    let path = avatar_path.as_deref()?;
    let (cid, filename) = validate_group_avatar_object_path(path)?;
    Some(media_protocol_url(&format!("/avatar/groups/{cid}/{filename}")))
}

pub fn detect_avatar_mime_bytes(filename: &str, bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    let lower = filename.to_ascii_lowercase();
    if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else {
        None
    }
}

pub async fn load_verified_avatar_bytes(
    state: &AppState,
    avatar_key: &str,
) -> Result<crate::state::AvatarCacheEntry, AppError> {
    let sess = state.ensure_active_session().await?;
    if let Some(entry) = state.avatar_cache.get(avatar_key) {
        return Ok(entry);
    }
    let filename = validate_avatar_object_path(avatar_key)
        .map(|(_, f)| f)
        .or_else(|| validate_group_avatar_object_path(avatar_key).map(|(_, f)| f))
        .ok_or_else(|| AppError::new("INVALID_ID", "Invalid avatar path"))?;
    state
        .avatar_cache
        .inflight
        .run(avatar_key, || async {
            if let Some(entry) = state.avatar_cache.get(avatar_key) {
                return Ok(entry);
            }
            let bytes = state
                .supabase
                .download_storage_object(&sess.supabase_access_token, "avatars", avatar_key)
                .await?;
            if bytes.len() > 5 * 1024 * 1024 {
                return Err(AppError::new("FILE_TOO_LARGE", "Avatar exceeds 5 MB limit."));
            }
            let mime = detect_avatar_mime_bytes(filename, &bytes)
                .ok_or_else(|| AppError::new("UNSUPPORTED_MEDIA", "Unsupported avatar format."))?;
            if !state.is_session_unlocked() {
                return Err(AppError::new("LOCKED", "Session locked during avatar fetch."));
            }
            let bytes_arc = std::sync::Arc::new(zeroize::Zeroizing::new(bytes));
            state.avatar_cache.insert(
                avatar_key.to_string(),
                mime.to_string(),
                bytes_arc.clone(),
            );
            Ok(crate::state::AvatarCacheEntry {
                mime_type: mime.to_string(),
                bytes: bytes_arc,
            })
        })
        .await
}

pub async fn get_profiles_cached(
    state: &AppState,
    access_token: &str,
    user_ids: &[Uuid],
) -> Result<HashMap<Uuid, ProfileRow>, AppError> {
    let (mut result, misses) = state.profile_cache.get_many(user_ids);
    if !misses.is_empty() {
        let fetched = state
            .supabase
            .get_profiles_by_ids(access_token, &misses)
            .await?;
        state.profile_cache.insert_many(&fetched);
        for row in fetched {
            result.insert(row.id, row);
        }
    }
    Ok(result)
}

pub async fn get_profile_cached(
    state: &AppState,
    access_token: &str,
    user_id: Uuid,
) -> Result<ProfileRow, AppError> {
    if let Some(row) = state.profile_cache.get(user_id) {
        return Ok(row);
    }
    let row = state.supabase.get_profile(access_token, user_id).await?;
    state.profile_cache.insert(row.clone());
    Ok(row)
}

pub fn profile_to_dto(profile: &ProfileRow) -> UserProfileDto {
    let avatar_url = resolve_avatar_url(&profile.avatar_path);
    let identity_fingerprint = match (
        <[u8; 32]>::try_from(profile.public_enc_key.as_slice()),
        <[u8; 32]>::try_from(profile.public_sign_key.as_slice()),
    ) {
        (Ok(enc), Ok(sign)) => compute_identity_fingerprint(&enc, &sign),
        _ => String::new(),
    };
    UserProfileDto {
        id: profile.id.to_string(),
        username: profile.username.clone(),
        display_name: profile.display_name.clone(),
        avatar_url,
        identity_fingerprint,
    }
}

pub(crate) async fn batch_watermark_unread_counts(
    state: &AppState,
    sess: &DpapiProtectedSession,
    candidate_cids: impl IntoIterator<Item = Uuid>,
) -> std::collections::HashMap<Uuid, u32> {
    let watermarked: std::collections::HashMap<Uuid, crate::platform::dpapi::LocalReadWatermark> =
        candidate_cids
            .into_iter()
            .filter_map(|cid| {
                sess.local_read_watermarks
                    .get(&cid)
                    .map(|wm| (cid, wm.clone()))
            })
            .collect();
    if watermarked.is_empty() {
        return std::collections::HashMap::new();
    }
    state
        .supabase
        .rpc_count_unread_after_watermarks(
            &sess.supabase_access_token,
            sess.user_id,
            &watermarked,
        )
        .await
        .unwrap_or_default()
}

pub async fn compute_total_unread(
    state: &AppState,
    sess: &DpapiProtectedSession,
) -> Result<u32, AppError> {
    let counts = state
        .supabase
        .rpc_get_unread_counts(&sess.supabase_access_token, sess.user_id)
        .await?;
    let now = chrono::Utc::now();
    let watermark_counts = batch_watermark_unread_counts(
        state,
        sess,
        counts
            .iter()
            .filter(|(cid, &server_unread)| {
                server_unread > 0
                    && resolve_effective_alert_mode(sess, **cid, now)
                        != ConversationAlertMode::Muted
            })
            .map(|(cid, _)| *cid),
    )
    .await;
    let mut total = 0u32;
    for (cid, &server_unread) in &counts {
        if server_unread == 0
            || resolve_effective_alert_mode(sess, *cid, now) == ConversationAlertMode::Muted
        {
            continue;
        }
        let effective_unread = match watermark_counts.get(cid) {
            Some(&local) => local.min(server_unread),
            None => server_unread,
        };
        total = total.saturating_add(effective_unread);
    }
    Ok(total)
}

/// Computes effective unread count for a conversation respecting local read watermarks and
/// self-conversation suppression.
pub(crate) async fn resolve_effective_unread(
    state: &AppState,
    sess: &DpapiProtectedSession,
    conv_id: Uuid,
    server_unread: u32,
    is_self: bool,
) -> u32 {
    if is_self || server_unread == 0 {
        return 0;
    }
    if let Some(wm) = sess.local_read_watermarks.get(&conv_id) {
        state
            .supabase
            .count_unread_messages_after(
                &sess.supabase_access_token,
                conv_id,
                sess.user_id,
                wm.created_at,
                wm.message_id,
            )
            .await
            .map(|local| local.min(server_unread))
            .unwrap_or(server_unread)
    } else {
        server_unread
    }
}

pub fn is_self_conversation(
    conv: &crate::supabase::ConversationRow,
    members: &[crate::supabase::ConversationMemberRow],
    user_id: Uuid,
) -> bool {
    let self_dpk = format!("{user_id}:{user_id}");
    !conv.is_group
        && conv.direct_pair_key.as_deref() == Some(self_dpk.as_str())
        && members.len() == 1
        && members[0].user_id == user_id
}
