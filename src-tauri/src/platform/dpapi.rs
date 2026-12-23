use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::PlatformError;
use crate::crypto::aead::LinkPreviewMetadata;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ConversationAlertMode {
    #[default]
    All,
    MentionsOnly,
    Muted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboxStatus {
    Queued,
    Sending,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AvailabilityStatus {
    #[default]
    Available,
    Busy,
    Dnd,
    Away,
    Offline,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedBookmarkEntry {
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    pub sender_id: Uuid,
    pub sender_display_name: String,
    pub text_preview: Option<String>,
    pub attachment_file_name: Option<String>,
    #[serde(default)]
    pub attachment_is_spoiler: bool,
    #[serde(default)]
    pub expires_at: Option<DateTime<Utc>>,
    pub message_created_at: DateTime<Utc>,
    pub saved_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimedMuteEntry {
    pub muted_until: DateTime<Utc>,
    pub previous_mode: ConversationAlertMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalReadWatermark {
    pub created_at: DateTime<Utc>,
    pub message_id: Uuid,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutboxEntry {
    pub client_id: Uuid,
    pub conversation_id: Uuid,
    pub text: Option<String>,
    pub attachment_path: Option<String>,
    pub attachment_file_name: Option<String>,
    #[serde(default)]
    pub attachment_mime_type: Option<String>,
    #[serde(default)]
    pub attachment_kind: Option<String>,
    #[serde(default)]
    pub has_pasted_attachment: bool,
    pub reply_to_message_id: Option<Uuid>,
    #[serde(default)]
    pub reply_quote_text: Option<String>,
    #[serde(default)]
    pub attachment_is_spoiler: bool,
    #[serde(default)]
    pub attachment_width: Option<u32>,
    #[serde(default)]
    pub attachment_height: Option<u32>,
    #[serde(default)]
    pub link_preview: Option<LinkPreviewMetadata>,
    pub status: OutboxStatus,
    pub error_message: Option<String>,
    #[serde(default)]
    pub retry_count: u32,
    #[serde(default)]
    pub sequence: u64,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct PersistedPhoneDropPairing {
    pub channel_id: Uuid,
    pub key: [u8; 32],
    pub drop_base_url: String,
    pub created_at: DateTime<Utc>,
}

impl Drop for PersistedPhoneDropPairing {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.key.zeroize();
        self.drop_base_url.zeroize();
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct DpapiProtectedPhoneDrop {
    pub version: u32,
    pub user_id: Uuid,
    #[serde(default)]
    pub pairing: Option<PersistedPhoneDropPairing>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct DpapiProtectedSession {
    pub user_id: Uuid,
    pub username: String,
    pub display_name: String,
    pub avatar_path: Option<String>,
    pub supabase_access_token: String,
    pub supabase_refresh_token: String,
    pub x25519_private_key: [u8; 32],
    pub ed25519_private_key: [u8; 32],
    pub cached_epoch_keys: HashMap<String, [u8; 32]>,
    #[serde(default)]
    pub is_locked: bool,
    #[serde(default)]
    pub wrapped_priv_keys: Option<Vec<u8>>,
    #[serde(default)]
    pub kdf_salt: Option<Vec<u8>>,
    #[serde(default)]
    pub muted_conversation_ids: Vec<Uuid>,
    #[serde(default)]
    pub conversation_alert_modes: HashMap<Uuid, ConversationAlertMode>,
    #[serde(default)]
    pub outbox: Vec<OutboxEntry>,
    #[serde(default)]
    pub my_availability: AvailabilityStatus,
    #[serde(default)]
    pub my_status_note: Option<String>,
    #[serde(default)]
    pub my_status_expires_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub saved_bookmarks: Vec<SavedBookmarkEntry>,
    #[serde(default)]
    pub archived_conversation_ids: Vec<Uuid>,
    #[serde(default)]
    pub timed_mutes: HashMap<Uuid, TimedMuteEntry>,
    #[serde(default)]
    pub local_read_watermarks: HashMap<Uuid, LocalReadWatermark>,
    #[serde(default)]
    pub contact_nicknames: HashMap<Uuid, String>,
    #[serde(default)]
    pub quick_send_emojis: HashMap<Uuid, String>,
    #[serde(default)]
    pub quick_reaction_emojis: Vec<String>,
    #[serde(default)]
    pub phone_drop_pairing: Option<PersistedPhoneDropPairing>,
    #[serde(default)]
    pub synced_state_version: u64,
    #[serde(default)]
    pub synced_state_snapshot: Option<crate::crypto::user_state::SyncedUserStateV1>,
    #[serde(default)]
    pub pinned_conversation_ids: Vec<Uuid>,
    #[serde(default)]
    pub manually_unread_conversation_ids: Vec<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DpapiProtectedNicknames {
    pub version: u32,
    pub user_id: Uuid,
    pub nicknames: HashMap<Uuid, String>,
}

impl Drop for DpapiProtectedNicknames {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        for val in self.nicknames.values_mut() {
            val.zeroize();
        }
        self.nicknames.clear();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DpapiProtectedEmojiPreferences {
    pub version: u32,
    pub user_id: Uuid,
    #[serde(default)]
    pub quick_send_emojis: HashMap<Uuid, String>,
    #[serde(default)]
    pub quick_reaction_emojis: Vec<String>,
}

impl Drop for DpapiProtectedEmojiPreferences {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        for val in self.quick_send_emojis.values_mut() {
            val.zeroize();
        }
        self.quick_send_emojis.clear();
        for item in &mut self.quick_reaction_emojis {
            item.zeroize();
        }
        self.quick_reaction_emojis.clear();
    }
}

impl DpapiProtectedSession {
    /// Zeroizes plaintext inside `synced_state_snapshot` and clears it to `None`
    /// while preserving `synced_state_version` (rollback protection across lock).
    pub fn zeroize_and_clear_synced_state_snapshot(&mut self) {
        use zeroize::Zeroize;
        if let Some(ref mut snap) = self.synced_state_snapshot {
            for entry in snap.bookmarks.values_mut() {
                if let Some(ref mut b) = entry.value {
                    b.sender_display_name.zeroize();
                    if let Some(ref mut p) = b.text_preview {
                        p.zeroize();
                    }
                    if let Some(ref mut f) = b.attachment_file_name {
                        f.zeroize();
                    }
                }
            }
            snap.bookmarks.clear();
            for entry in snap.contact_nicknames.values_mut() {
                if let Some(ref mut n) = entry.value {
                    n.zeroize();
                }
            }
            snap.contact_nicknames.clear();
            for entry in snap.quick_send_emojis.values_mut() {
                if let Some(ref mut e) = entry.value {
                    e.zeroize();
                }
            }
            snap.quick_send_emojis.clear();
            if let Some(ref mut list) = snap.quick_reaction_emojis.value {
                for e in list.iter_mut() {
                    e.zeroize();
                }
                list.clear();
            }
        }
        self.synced_state_snapshot = None;
    }

    /// Zeroizes and clears per-user plaintext preference caches kept in RAM while
    /// leaving `synced_state_snapshot` and `synced_state_version` intact (used right
    /// before persisting a locked DPAPI snapshot to disk).
    pub fn zeroize_and_clear_locked_plaintext_keeping_snapshot(&mut self) {
        use zeroize::Zeroize;
        for val in self.contact_nicknames.values_mut() {
            val.zeroize();
        }
        self.contact_nicknames.clear();
        for val in self.quick_send_emojis.values_mut() {
            val.zeroize();
        }
        self.quick_send_emojis.clear();
        for val in &mut self.quick_reaction_emojis {
            val.zeroize();
        }
        self.quick_reaction_emojis.clear();
        if let Some(ref mut pairing) = self.phone_drop_pairing {
            pairing.key.zeroize();
            pairing.drop_base_url.zeroize();
        }
        self.phone_drop_pairing = None;
    }

    /// Zeroizes and clears all per-user plaintext caches including
    /// `synced_state_snapshot` while preserving `synced_state_version`.
    pub fn zeroize_and_clear_locked_plaintext(&mut self) {
        self.zeroize_and_clear_locked_plaintext_keeping_snapshot();
        self.zeroize_and_clear_synced_state_snapshot();
    }
}

impl Drop for DpapiProtectedSession {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.supabase_access_token.zeroize();
        self.supabase_refresh_token.zeroize();
        self.x25519_private_key.zeroize();
        self.ed25519_private_key.zeroize();
        if let Some(ref mut wrapped) = self.wrapped_priv_keys {
            wrapped.zeroize();
        }
        if let Some(ref mut salt) = self.kdf_salt {
            salt.zeroize();
        }
        for key in self.cached_epoch_keys.values_mut() {
            key.zeroize();
        }
        self.cached_epoch_keys.clear();
        for entry in &mut self.outbox {
            if let Some(ref mut text) = entry.text {
                text.zeroize();
            }
            if let Some(ref mut path) = entry.attachment_path {
                path.zeroize();
            }
            if let Some(ref mut file_name) = entry.attachment_file_name {
                file_name.zeroize();
            }
            if let Some(ref mut err) = entry.error_message {
                err.zeroize();
            }
            if let Some(ref mut quote) = entry.reply_quote_text {
                quote.zeroize();
            }
            entry.attachment_is_spoiler = false;
            entry.attachment_width = None;
            entry.attachment_height = None;
            if let Some(ref mut lp) = entry.link_preview {
                lp.url.zeroize();
                lp.title.zeroize();
                if let Some(ref mut desc) = lp.description {
                    desc.zeroize();
                }
                if let Some(ref mut site) = lp.site_name {
                    site.zeroize();
                }
            }
        }
        self.outbox.clear();
        self.my_availability = AvailabilityStatus::Available;
        if let Some(ref mut note) = self.my_status_note {
            note.zeroize();
        }
        self.my_status_expires_at = None;
        for bookmark in &mut self.saved_bookmarks {
            bookmark.sender_display_name.zeroize();
            if let Some(ref mut preview) = bookmark.text_preview {
                preview.zeroize();
            }
            if let Some(ref mut file_name) = bookmark.attachment_file_name {
                file_name.zeroize();
            }
        }
        self.saved_bookmarks.clear();
        self.archived_conversation_ids.clear();
        self.timed_mutes.clear();
        self.local_read_watermarks.clear();
        self.zeroize_and_clear_locked_plaintext_keeping_snapshot();
        self.synced_state_version = 0;
        self.zeroize_and_clear_synced_state_snapshot();
        self.pinned_conversation_ids.clear();
        self.manually_unread_conversation_ids.clear();
    }
}

pub fn epoch_cache_key(conversation_id: Uuid, epoch: i32) -> String {
    format!("{conversation_id}:{epoch}")
}

/// Resolves `%LOCALAPPDATA%\PrivateTalk\<profile_or_default>\session.dpapi`.
pub fn default_session_path(profile_override: Option<&str>) -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("PrivateTalk");

    let env_profile = std::env::var("PRIVATE_TALK_PROFILE").ok();
    let profile = profile_override
        .or(env_profile.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match profile {
        Some(p) => {
            let safe: String = p
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            base.join(if safe.is_empty() { "default" } else { &safe })
                .join("session.dpapi")
        }
        None => base.join("session.dpapi"),
    }
}

#[cfg(windows)]
pub fn dpapi_protect(plaintext: &[u8]) -> Result<Vec<u8>, PlatformError> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(plaintext.len()).map_err(|_| PlatformError::DpapiProtectFailed)?,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();

    unsafe {
        CryptProtectData(
            &input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .map_err(|_| PlatformError::DpapiProtectFailed)?;

        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let result = slice.to_vec();
        LocalFree(HLOCAL(output.pbData as *mut core::ffi::c_void));
        Ok(result)
    }
}

#[cfg(windows)]
pub fn dpapi_unprotect(ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, PlatformError> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(ciphertext.len()).map_err(|_| PlatformError::DpapiUnprotectFailed)?,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();

    unsafe {
        CryptUnprotectData(
            &input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .map_err(|_| PlatformError::DpapiUnprotectFailed)?;

        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let mut result = Zeroizing::new(slice.to_vec());
        // Zero Windows-allocated plaintext buffer before freeing.
        std::ptr::write_bytes(output.pbData, 0, output.cbData as usize);
        LocalFree(HLOCAL(output.pbData as *mut core::ffi::c_void));
        let _ = &mut result;
        Ok(result)
    }
}

#[cfg(not(windows))]
pub fn dpapi_protect(_plaintext: &[u8]) -> Result<Vec<u8>, PlatformError> {
    Err(PlatformError::DpapiProtectFailed)
}

#[cfg(not(windows))]
pub fn dpapi_unprotect(_ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, PlatformError> {
    Err(PlatformError::DpapiUnprotectFailed)
}

fn protect_and_save_json<T: Serialize>(
    path: &Path,
    value: &T,
) -> Result<(), PlatformError> {
    let json = Zeroizing::new(serde_json::to_vec(value).map_err(|_| PlatformError::IoError)?);
    let protected = dpapi_protect(&json)?;
    super::write_bytes_atomically(path, &protected)
}

pub fn save_session_to_path(
    path: &Path,
    session: &DpapiProtectedSession,
) -> Result<(), PlatformError> {
    protect_and_save_json(path, session)
}

pub fn load_session_from_path(
    path: &Path,
) -> Result<Option<DpapiProtectedSession>, PlatformError> {
    if !path.exists() {
        return Ok(None);
    }
    let encrypted = fs::read(path).map_err(|_| PlatformError::IoError)?;
    if encrypted.is_empty() {
        return Err(PlatformError::DpapiUnprotectFailed);
    }
    let plain = dpapi_unprotect(&encrypted)?;
    let mut session = serde_json::from_slice::<DpapiProtectedSession>(&plain)
        .map_err(|_| PlatformError::DpapiUnprotectFailed)?;
    for cid in &session.muted_conversation_ids {
        session
            .conversation_alert_modes
            .entry(*cid)
            .or_insert(ConversationAlertMode::Muted);
    }
    Ok(Some(session))
}

pub fn delete_session_at_path(path: &Path) -> Result<(), PlatformError> {
    if path.exists() {
        fs::remove_file(path).map_err(|_| PlatformError::IoError)?;
    }
    Ok(())
}

pub fn contact_nicknames_path(session_path: &Path, user_id: Uuid) -> PathBuf {
    session_path.with_file_name(format!("nicknames-{user_id}.dpapi"))
}

pub fn save_contact_nicknames(
    session_path: &Path,
    payload: &DpapiProtectedNicknames,
) -> Result<(), PlatformError> {
    let path = contact_nicknames_path(session_path, payload.user_id);
    protect_and_save_json(&path, payload)
}

pub fn load_contact_nicknames(
    session_path: &Path,
    expected_user_id: Uuid,
) -> Result<HashMap<Uuid, String>, PlatformError> {
    let path = contact_nicknames_path(session_path, expected_user_id);
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let encrypted = fs::read(&path).map_err(|_| PlatformError::IoError)?;
    if encrypted.is_empty() {
        return Err(PlatformError::DpapiUnprotectFailed);
    }
    let plain = dpapi_unprotect(&encrypted)?;
    let parsed = serde_json::from_slice::<DpapiProtectedNicknames>(&plain)
        .map_err(|_| PlatformError::DpapiUnprotectFailed)?;
    if parsed.version != 1 || parsed.user_id != expected_user_id {
        return Err(PlatformError::DpapiUnprotectFailed);
    }
    Ok(parsed.nicknames.clone())
}

pub fn emoji_prefs_path(session_path: &Path, user_id: Uuid) -> PathBuf {
    session_path.with_file_name(format!("emoji-prefs-{user_id}.dpapi"))
}

pub fn save_emoji_prefs(
    session_path: &Path,
    payload: &DpapiProtectedEmojiPreferences,
) -> Result<(), PlatformError> {
    let path = emoji_prefs_path(session_path, payload.user_id);
    protect_and_save_json(&path, payload)
}

pub fn load_emoji_prefs(
    session_path: &Path,
    expected_user_id: Uuid,
) -> Result<Option<DpapiProtectedEmojiPreferences>, PlatformError> {
    let path = emoji_prefs_path(session_path, expected_user_id);
    if !path.exists() {
        return Ok(None);
    }
    let encrypted = fs::read(&path).map_err(|_| PlatformError::IoError)?;
    if encrypted.is_empty() {
        return Err(PlatformError::DpapiUnprotectFailed);
    }
    let plain = dpapi_unprotect(&encrypted)?;
    let parsed = serde_json::from_slice::<DpapiProtectedEmojiPreferences>(&plain)
        .map_err(|_| PlatformError::DpapiUnprotectFailed)?;
    if parsed.version != 1 || parsed.user_id != expected_user_id {
        return Err(PlatformError::DpapiUnprotectFailed);
    }
    Ok(Some(parsed))
}

pub fn phone_drop_pairing_path(session_path: &Path, user_id: Uuid) -> PathBuf {
    session_path.with_file_name(format!("phone-drop-{user_id}.dpapi"))
}

pub fn save_phone_drop_pairing(
    session_path: &Path,
    user_id: Uuid,
    pairing: Option<&PersistedPhoneDropPairing>,
) -> Result<(), PlatformError> {
    let path = phone_drop_pairing_path(session_path, user_id);
    match pairing {
        Some(p) => {
            let payload = DpapiProtectedPhoneDrop {
                version: 1,
                user_id,
                pairing: Some(p.clone()),
            };
            protect_and_save_json(&path, &payload)
        }
        None => {
            if path.exists() {
                fs::remove_file(&path).map_err(|_| PlatformError::IoError)?;
            }
            Ok(())
        }
    }
}

pub fn load_phone_drop_pairing(
    session_path: &Path,
    expected_user_id: Uuid,
) -> Result<Option<PersistedPhoneDropPairing>, PlatformError> {
    let path = phone_drop_pairing_path(session_path, expected_user_id);
    if !path.exists() {
        return Ok(None);
    }
    let encrypted = fs::read(&path).map_err(|_| PlatformError::IoError)?;
    if encrypted.is_empty() {
        return Err(PlatformError::DpapiUnprotectFailed);
    }
    let plain = dpapi_unprotect(&encrypted)?;
    let parsed = serde_json::from_slice::<DpapiProtectedPhoneDrop>(&plain)
        .map_err(|_| PlatformError::DpapiUnprotectFailed)?;
    if parsed.version != 1 || parsed.user_id != expected_user_id {
        return Err(PlatformError::DpapiUnprotectFailed);
    }
    Ok(parsed.pairing.clone())
}

fn load_sidecar_resilient<T, F>(
    path: PathBuf,
    expected_user_id: Uuid,
    sidecar_name: &'static str,
    loader: F,
    default: T,
) -> T
where
    F: FnOnce() -> Result<T, PlatformError>,
{
    match loader() {
        Ok(value) => value,
        Err(PlatformError::DpapiUnprotectFailed) => {
            let _ = fs::remove_file(&path);
            tracing::warn!(
                user_id = %expected_user_id,
                sidecar = sidecar_name,
                "Deleted corrupted or mismatched DPAPI sidecar and fell back to defaults"
            );
            default
        }
        Err(_) => {
            tracing::warn!(
                user_id = %expected_user_id,
                sidecar = sidecar_name,
                "Failed to read DPAPI sidecar and fell back to defaults"
            );
            default
        }
    }
}

pub fn load_contact_nicknames_resilient(
    session_path: &Path,
    expected_user_id: Uuid,
) -> HashMap<Uuid, String> {
    let path = contact_nicknames_path(session_path, expected_user_id);
    load_sidecar_resilient(
        path,
        expected_user_id,
        "nicknames",
        || load_contact_nicknames(session_path, expected_user_id),
        HashMap::new(),
    )
}

pub fn load_emoji_prefs_resilient(
    session_path: &Path,
    expected_user_id: Uuid,
) -> Option<DpapiProtectedEmojiPreferences> {
    let path = emoji_prefs_path(session_path, expected_user_id);
    load_sidecar_resilient(
        path,
        expected_user_id,
        "emoji_prefs",
        || load_emoji_prefs(session_path, expected_user_id),
        None,
    )
}

pub fn load_phone_drop_pairing_resilient(
    session_path: &Path,
    expected_user_id: Uuid,
) -> Option<PersistedPhoneDropPairing> {
    let path = phone_drop_pairing_path(session_path, expected_user_id);
    load_sidecar_resilient(
        path,
        expected_user_id,
        "phone_drop",
        || load_phone_drop_pairing(session_path, expected_user_id),
        None,
    )
}
