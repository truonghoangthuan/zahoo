use std::collections::HashMap;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::commands::messages::PastedAttachmentInput;
use crate::crypto::aead::DecryptionStatus;
use crate::platform::dpapi::{AvailabilityStatus, ConversationAlertMode, OutboxStatus};
use crate::platform::preferences::{NotificationPrivacyMode, TaskbarBadgeStyle};
use crate::supabase::SupabaseError;

#[derive(Debug, Clone, Serialize)]
pub struct AppError {
    pub code: String,
    pub message: String,
}

impl AppError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl From<SupabaseError> for AppError {
    fn from(err: SupabaseError) -> Self {
        let code = match &err {
            SupabaseError::NetworkError => "NETWORK_ERROR",
            SupabaseError::AuthRejected(_) => "AUTH_REJECTED",
            SupabaseError::NotFound(_) => "NOT_FOUND",
            SupabaseError::Conflict(_) => "CONFLICT",
            SupabaseError::Forbidden(_) => "FORBIDDEN",
            SupabaseError::InvalidResponse => "INVALID_RESPONSE",
        };
        Self::new(code, err.to_string())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserProfileDto {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub identity_fingerprint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresenceInfoDto {
    pub availability: AvailabilityStatus,
    pub status_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_expires_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_active_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContactDto {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub is_online: bool,
    pub availability: AvailabilityStatus,
    pub status_note: Option<String>,
    pub last_active_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContactRequestStatus {
    Pending,
    Accepted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContactRequestResultDto {
    pub status: ContactRequestStatus,
    pub contact: ContactDto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContactRequestDirection {
    Incoming,
    Outgoing,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContactRequestDto {
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub direction: ContactRequestDirection,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockedUserDto {
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub blocked_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContactRequestsOverviewDto {
    pub incoming: Vec<ContactRequestDto>,
    pub outgoing: Vec<ContactRequestDto>,
    pub blocked: Vec<BlockedUserDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationMemberDto {
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub is_online: bool,
    pub availability: AvailabilityStatus,
    pub status_note: Option<String>,
    pub last_active_at: Option<DateTime<Utc>>,
    pub is_host: bool,
    pub joined_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationDto {
    pub id: String,
    pub is_group: bool,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    pub topic: Option<String>,
    pub host_id: Option<String>,
    pub current_epoch: i32,
    pub needs_rekey: bool,
    pub channel_fingerprint: Option<String>,
    pub members: Vec<ConversationMemberDto>,
    pub latest_preview: Option<String>,
    pub latest_timestamp: Option<DateTime<Utc>>,
    pub unread_count: u32,
    pub is_self: bool,
    pub unread_attention_message_ids: Vec<String>,
    #[serde(default)]
    pub disappearing_ttl_seconds: Option<u32>,
    #[serde(default)]
    pub background_url: Option<String>,
    #[serde(default)]
    pub background_verification_failed: bool,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SystemNoticeDto {
    DisappearingTimerChanged { ttl_seconds: Option<u32> },
    ChatBackgroundChanged { is_reset: bool },
    GroupNameChanged { new_name: String },
    GroupAvatarChanged { is_removed: bool },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EmojiPreferencesDto {
    pub quick_send_emojis: HashMap<String, String>,
    pub quick_reaction_emojis: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentKind {
    Image,
    Video,
    File,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaAttachmentDto {
    pub mime_type: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub kind: AttachmentKind,
    pub is_executable: bool,
    #[serde(default)]
    pub is_spoiler: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub media_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StagedPasteDto {
    pub paste_id: String,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub kind: AttachmentKind,
    pub is_executable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchRemoveMessagesDto {
    pub removed_ids: Vec<String>,
    pub updated_messages: Vec<MessageDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadReceiptItemPayload {
    pub message_id: String,
    pub seen_by: Vec<SeenReceiptDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadReceiptsBatchPayload {
    pub conversation_id: String,
    pub receipts: Vec<ReadReceiptItemPayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SeenReceiptDto {
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub seen_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageReplyPreviewDto {
    pub message_id: String,
    pub sender_id: String,
    pub sender_display_name: String,
    pub status: DecryptionStatus,
    pub text: Option<String>,
    #[serde(default)]
    pub quoted_text: Option<String>,
    pub has_attachment: bool,
    pub attachment_mime: Option<String>,
    #[serde(default)]
    pub attachment_is_spoiler: bool,
    pub is_edited: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReactionReactorDto {
    pub user_id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReactionSummaryDto {
    pub emoji: String,
    pub count: u32,
    pub reacted_by_me: bool,
    pub reactors: Vec<ReactionReactorDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimedMuteDto {
    pub muted_until: DateTime<Utc>,
    pub previous_mode: ConversationAlertMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionRestoreStatus {
    Unauthenticated,
    Locked,
    Unlocked,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRestoreDto {
    pub status: SessionRestoreStatus,
    pub profile: Option<UserProfileDto>,
    pub locked_username: Option<String>,
    pub locked_display_name: Option<String>,
    pub muted_conversation_ids: Vec<String>,
    pub conversation_alert_modes: HashMap<String, ConversationAlertMode>,
    pub my_availability: AvailabilityStatus,
    pub my_status_note: Option<String>,
    pub my_status_expires_at: Option<DateTime<Utc>>,
    pub archived_conversation_ids: Vec<String>,
    pub timed_mutes: HashMap<String, TimedMuteDto>,
    pub bookmarked_message_ids: Vec<String>,
    pub contact_nicknames: HashMap<String, String>,
    #[serde(default)]
    pub quick_send_emojis: HashMap<String, String>,
    #[serde(default)]
    pub quick_reaction_emojis: Vec<String>,
    #[serde(default)]
    pub pinned_conversation_ids: Vec<String>,
    #[serde(default)]
    pub manually_unread_conversation_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopPreferencesDto {
    pub notification_privacy: NotificationPrivacyMode,
    pub close_to_tray: bool,
    pub lock_on_windows_lock: bool,
    pub idle_lock_minutes: u32,
    pub notification_sound_enabled: bool,
    pub launch_at_startup: bool,
    pub send_read_receipts: bool,
    pub show_typing_indicators: bool,
    pub generate_link_previews: bool,
    pub share_last_active: bool,
    pub taskbar_badge_style: TaskbarBadgeStyle,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PollVoterDto {
    pub user_id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PollOptionStateDto {
    pub index: u8,
    pub label: String,
    pub vote_count: u32,
    pub voted_by_me: bool,
    pub voters: Vec<PollVoterDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PollStateDto {
    pub question: String,
    pub allow_multiple: bool,
    pub options: Vec<PollOptionStateDto>,
    pub total_voters: u32,
    pub is_closed: bool,
    pub closed_by_id: Option<String>,
    pub closed_by_display_name: Option<String>,
    pub closed_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkPreviewDto {
    pub url: String,
    pub title: String,
    pub description: Option<String>,
    pub site_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageDto {
    pub id: String,
    pub conversation_id: String,
    pub sender_id: String,
    pub sender_username: String,
    pub sender_display_name: String,
    pub sender_avatar_url: Option<String>,
    pub epoch: i32,
    pub status: DecryptionStatus,
    pub text: Option<String>,
    pub attachment: Option<MediaAttachmentDto>,
    pub reply_to: Option<MessageReplyPreviewDto>,
    pub is_forwarded: bool,
    pub is_pinned: bool,
    pub pinned_at: Option<DateTime<Utc>>,
    pub pinned_by_display_name: Option<String>,
    pub is_edited: bool,
    pub edited_at: Option<DateTime<Utc>>,
    pub is_removed: bool,
    pub removed_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub seen_by: Vec<SeenReceiptDto>,
    pub reactions: Vec<ReactionSummaryDto>,
    pub poll: Option<PollStateDto>,
    pub link_preview: Option<LinkPreviewDto>,
    #[serde(default)]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub system_notice: Option<SystemNoticeDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StagedFilePreviewDto {
    pub file_path: String,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub kind: AttachmentKind,
    pub is_executable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub preview_data_url: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutboxBatchItemInput {
    pub text: Option<String>,
    pub attachment_path: Option<String>,
    pub reply_to_message_id: Option<String>,
    pub pasted_attachment: Option<PastedAttachmentInput>,
    #[serde(default)]
    pub pasted_blob_id: Option<String>,
    #[serde(default)]
    pub attachment_width: Option<u32>,
    #[serde(default)]
    pub attachment_height: Option<u32>,
    #[serde(default)]
    pub link_preview: Option<LinkPreviewDto>,
    #[serde(default)]
    pub reply_quote_text: Option<String>,
    #[serde(default)]
    pub attachment_is_spoiler: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedMediaItemDto {
    pub message_id: String,
    pub sender_id: String,
    pub sender_display_name: String,
    pub created_at: DateTime<Utc>,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub kind: AttachmentKind,
    #[serde(default)]
    pub is_spoiler: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub media_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedFileItemDto {
    pub message_id: String,
    pub sender_id: String,
    pub sender_display_name: String,
    pub created_at: DateTime<Utc>,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub is_executable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedLinkItemDto {
    pub message_id: String,
    pub sender_id: String,
    pub sender_display_name: String,
    pub created_at: DateTime<Utc>,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationSharedItemsDto {
    pub conversation_id: String,
    pub media: Vec<SharedMediaItemDto>,
    pub files: Vec<SharedFileItemDto>,
    pub links: Vec<SharedLinkItemDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedBookmarkDto {
    pub conversation_id: String,
    pub conversation_title: String,
    pub message_id: String,
    pub sender_id: String,
    pub sender_display_name: String,
    pub text_preview: Option<String>,
    pub attachment_file_name: Option<String>,
    pub message_created_at: DateTime<Utc>,
    pub saved_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookmarkToggleResultDto {
    pub saved: bool,
    pub bookmarked_message_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHitDto {
    pub conversation_id: String,
    pub message_id: String,
    pub sender_id: String,
    pub sender_display_name: String,
    pub created_at: DateTime<Utc>,
    pub snippet: String,
    pub matched_file_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchResultsDto {
    pub hits: Vec<SearchHitDto>,
    pub total_matches: usize,
    pub synced_conversations: usize,
    #[serde(default)]
    pub invalid_filters: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutboxItemDto {
    pub client_id: String,
    pub conversation_id: String,
    pub text: Option<String>,
    pub attachment_file_name: Option<String>,
    #[serde(default)]
    pub attachment_mime_type: Option<String>,
    #[serde(default)]
    pub attachment_kind: Option<AttachmentKind>,
    pub reply_to_message_id: Option<String>,
    #[serde(default)]
    pub reply_quote_text: Option<String>,
    #[serde(default)]
    pub attachment_is_spoiler: bool,
    pub status: OutboxStatus,
    pub error_message: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryKeyStatusDto {
    pub has_recovery_key: bool,
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeneratedRecoveryKeyDto {
    pub recovery_key: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PinnedMessageDto {
    pub conversation_id: String,
    pub message_id: String,
    pub pinned_by_id: String,
    pub pinned_by_display_name: String,
    pub pinned_at: DateTime<Utc>,
    pub message: MessageDto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationLeaderboardEntryDto {
    pub rank: u32,
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub message_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationLeaderboardDto {
    pub conversation_id: String,
    pub total_messages: u64,
    pub entries: Vec<ConversationLeaderboardEntryDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InitialConversationLoadDto {
    pub messages: Vec<MessageDto>,
    pub pinned_messages: Vec<PinnedMessageDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BugReportSubmittedDto {
    pub submitted_at: DateTime<Utc>,
}

