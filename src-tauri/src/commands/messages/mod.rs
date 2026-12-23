use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::Instant;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chrono::{DateTime, Utc};
use tauri::{AppHandle, Emitter, Runtime, State};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::crypto::aead::{
    encrypt_and_sign_message, encrypt_media_attachment, validate_link_preview,
    verify_and_decrypt_message, AttachmentMetadata, DecryptionStatus, EncryptedMessageEnvelope,
    SystemNoticeEnvelope,
};
use crate::crypto::keys::generate_epoch_key;
use crate::platform::clipboard::sanitize_download_filename;
use crate::platform::dpapi::{epoch_cache_key, DpapiProtectedSession};
use crate::state::media_cache::MediaDescriptor;
use crate::supabase::{
    ConversationRow, MessageRow, PinnedMessageRow,
};

use crate::commands::conversations::ensure_epoch_key;
use crate::commands::{
    get_profile_cached, get_profiles_cached, refresh_taskbar_badge, resolve_avatar_url,
    AppError, AppState, BatchRemoveMessagesDto, ConversationMeta, InitialConversationLoadDto,
    LinkPreviewDto, MessageDto, MessageReplyPreviewDto, PinnedMessageDto, SeenReceiptDto,
    SystemNoticeDto,
};

pub mod bookmarks;
pub mod link_preview;
pub mod media;
pub mod pins;
pub mod polls;
pub mod reactions;
pub mod search;

pub use bookmarks::*;
pub use link_preview::*;
pub use media::*;
pub use pins::*;
pub use polls::*;
pub use reactions::*;
pub use search::*;


pub(super) use crate::commands::conversations::to_fixed_32;

pub(crate) fn spoiler_media_label(mime_type: &str) -> &'static str {
    match mime_type {
        "video/mp4" | "video/webm" | "video/quicktime" => "[Spoiler video]",
        _ => "[Spoiler photo]",
    }
}

pub(crate) fn compute_message_expires_at(
    ttl_seconds: Option<i32>,
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    let ttl = ttl_seconds?;
    if ttl <= 0 {
        return None;
    }
    DateTime::from_timestamp(now.timestamp() + i64::from(ttl), 0)
}

pub(crate) fn is_message_expired(
    expires_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> bool {
    expires_at.is_some_and(|exp| exp <= now)
}

pub(crate) fn system_notice_to_dto(notice: &SystemNoticeEnvelope) -> SystemNoticeDto {
    match notice {
        SystemNoticeEnvelope::DisappearingTimerChanged { ttl_seconds } => {
            SystemNoticeDto::DisappearingTimerChanged {
                ttl_seconds: *ttl_seconds,
            }
        }
        SystemNoticeEnvelope::ChatBackgroundChanged { is_reset } => {
            SystemNoticeDto::ChatBackgroundChanged {
                is_reset: *is_reset,
            }
        }
        SystemNoticeEnvelope::GroupNameChanged { new_name } => SystemNoticeDto::GroupNameChanged {
            new_name: new_name.clone(),
        },
        SystemNoticeEnvelope::GroupAvatarChanged { is_removed } => {
            SystemNoticeDto::GroupAvatarChanged {
                is_removed: *is_removed,
            }
        }
    }
}

pub(crate) fn system_notice_dto_preview(notice: &SystemNoticeDto) -> String {
    match notice {
        SystemNoticeDto::DisappearingTimerChanged { ttl_seconds: None } => {
            "Disappearing messages turned off".to_string()
        }
        SystemNoticeDto::DisappearingTimerChanged {
            ttl_seconds: Some(3600),
        } => "Disappearing messages set to 1h".to_string(),
        SystemNoticeDto::DisappearingTimerChanged {
            ttl_seconds: Some(86400),
        } => "Disappearing messages set to 24h".to_string(),
        SystemNoticeDto::DisappearingTimerChanged {
            ttl_seconds: Some(604800),
        } => "Disappearing messages set to 7d".to_string(),
        SystemNoticeDto::DisappearingTimerChanged {
            ttl_seconds: Some(secs),
        } => format!("Disappearing messages set to {secs}s"),
        SystemNoticeDto::ChatBackgroundChanged { is_reset: false } => {
            "Changed the chat background".to_string()
        }
        SystemNoticeDto::ChatBackgroundChanged { is_reset: true } => {
            "Reset the chat background to default".to_string()
        }
        SystemNoticeDto::GroupNameChanged { new_name } => {
            format!("Changed the group name to \"{new_name}\"")
        }
        SystemNoticeDto::GroupAvatarChanged { is_removed: false } => {
            "Changed the group avatar".to_string()
        }
        SystemNoticeDto::GroupAvatarChanged { is_removed: true } => {
            "Removed the group avatar".to_string()
        }
    }
}

pub(crate) fn system_notice_preview(notice: &SystemNoticeEnvelope) -> String {
    system_notice_dto_preview(&system_notice_to_dto(notice))
}

pub(crate) fn sanitize_and_validate_reply_quote(
    raw: Option<String>,
    has_reply: bool,
) -> Result<Option<String>, AppError> {
    let Some(raw_text) = raw else {
        return Ok(None);
    };
    if !has_reply {
        return Err(AppError::new(
            "VALIDATION_ERROR",
            "Quoted excerpt requires a reply target message.",
        ));
    }
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Err(AppError::new(
            "VALIDATION_ERROR",
            "Quoted excerpt cannot be empty.",
        ));
    }
    if trimmed.chars().count() > 300 || !crate::crypto::aead::is_valid_reply_quote_text(trimmed) {
        return Err(AppError::new(
            "VALIDATION_ERROR",
            "Quoted excerpt must be 1 to 300 characters without invalid control characters.",
        ));
    }
    let masked = super::spoiler::mask_spoilers(trimmed);
    let final_masked = if masked.chars().count() > 300 {
        let truncated: String = masked.chars().take(299).collect();
        format!("{truncated}…")
    } else {
        masked
    };
    if !crate::crypto::aead::is_valid_reply_quote_text(&final_masked) {
        return Err(AppError::new(
            "VALIDATION_ERROR",
            "Quoted excerpt contains invalid content.",
        ));
    }
    Ok(Some(final_masked))
}

fn verified_reply_quote(raw_quote: Option<&str>) -> Option<String> {
    raw_quote
        .map(super::spoiler::mask_spoilers)
        .filter(|q| crate::crypto::aead::is_valid_reply_quote_text(q))
}


mod delivery;
mod hydration;
mod rekey;
pub use delivery::*;
pub use hydration::*;
pub(crate) use rekey::*;

pub async fn resolve_typing_is_self_note(
    state: &AppState,
    sess: &DpapiProtectedSession,
    cid: Uuid,
) -> Result<bool, AppError> {
    if let Some(meta) = state.conversation_summary_cache.get_meta(cid) {
        return Ok(meta.is_self_note);
    }
    let self_dpk = format!("{}:{}", sess.user_id, sess.user_id);
    if let Ok(conv) = state
        .supabase
        .get_conversation_by_id(&sess.supabase_access_token, cid)
        .await
    {
        let is_self_note =
            !conv.is_group && conv.direct_pair_key.as_deref() == Some(self_dpk.as_str());
        state.conversation_summary_cache.insert_meta(
            cid,
            ConversationMeta {
                is_group: conv.is_group,
                is_self_note,
                host_id: conv.host_id,
                member_ids: Vec::new(),
                updated_at: conv.updated_at,
            },
        );
        return Ok(is_self_note);
    }
    Ok(false)
}

/// Resolves, downloads (on cache miss), cryptographically verifies, and caches decrypted attachment bytes in RAM.
#[tauri::command]
pub async fn typing_set_status<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    conversation_id: String,
    is_typing: bool,
) -> Result<(), AppError> {
    let sess = state.ensure_active_session().await?;
    let show_typing = state
        .preferences
        .lock()
        .expect("preferences mutex")
        .show_typing_indicators;
    if !show_typing {
        return Ok(());
    }
    let cid = Uuid::parse_str(&conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    if resolve_typing_is_self_note(&state, &sess, cid).await? {
        return Ok(());
    }
    state
        .realtime
        .broadcast_typing(cid, sess.user_id, &sess.display_name, is_typing);
    let _ = app.emit(
        "realtime:typing_changed",
        serde_json::json!({
            "conversation_id": cid.to_string(),
            "typing_users": state.realtime.prune_and_get_typing(cid),
        }),
    );
    Ok(())
}

#[tauri::command]
pub async fn realtime_set_active_conversation(
    state: State<'_, AppState>,
    conversation_id: Option<String>,
) -> Result<(), AppError> {
    let cid = match conversation_id {
        Some(raw) if !raw.trim().is_empty() => Some(
            Uuid::parse_str(raw.trim())
                .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?,
        ),
        _ => None,
    };
    state.realtime.set_active_conversation(cid);
    Ok(())
}

