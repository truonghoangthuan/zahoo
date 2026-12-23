type DecryptionStatus =
  | "verified"
  | "verification_failed"
  | "removed"
  | "expired";

type SystemNoticeDto =
  | { kind: "disappearing_timer_changed"; ttl_seconds: number | null }
  | { kind: "chat_background_changed"; is_reset: boolean }
  | { kind: "group_name_changed"; new_name: string }
  | { kind: "group_avatar_changed"; is_removed: boolean };

export interface EmojiPreferencesDto {
  quick_send_emojis: Record<string, string>;
  quick_reaction_emojis: string[];
}

export interface UserProfileDto {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  identity_fingerprint: string;
}

export type AvailabilityStatus = "available" | "busy" | "dnd" | "away" | "offline";

export interface PresenceInfoDto {
  availability: AvailabilityStatus;
  status_note: string | null;
  status_expires_at?: string | null;
  last_active_at?: string | null;
}

export interface ContactDto {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  is_online: boolean;
  availability: AvailabilityStatus;
  status_note: string | null;
  last_active_at?: string | null;
}

type ContactRequestStatus = "pending" | "accepted";

export interface ContactRequestResultDto {
  status: ContactRequestStatus;
  contact: ContactDto;
}

interface ContactRequestDto {
  user_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  direction: "incoming" | "outgoing";
  created_at: string;
}

export interface BlockedUserDto {
  user_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  blocked_at: string;
}

export interface ContactRequestsOverviewDto {
  incoming: ContactRequestDto[];
  outgoing: ContactRequestDto[];
  blocked: BlockedUserDto[];
}

export interface ConversationMemberDto {
  user_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  is_online: boolean;
  availability: AvailabilityStatus;
  status_note: string | null;
  last_active_at?: string | null;
  is_host: boolean;
  joined_at: string;
}

export interface ConversationDto {
  id: string;
  is_group: boolean;
  name: string | null;
  avatar_url?: string | null;
  topic?: string | null;
  host_id: string | null;
  current_epoch: number;
  needs_rekey: boolean;
  channel_fingerprint: string | null;
  members: ConversationMemberDto[];
  latest_preview: string | null;
  latest_timestamp: string | null;
  unread_count: number;
  is_self: boolean;
  unread_attention_message_ids: string[];
  disappearing_ttl_seconds?: number | null;
  background_url?: string | null;
  background_verification_failed?: boolean;
  updated_at: string;
}

export type AttachmentKind = "image" | "video" | "file";

export interface MediaAttachmentDto {
  mime_type: string;
  file_name: string;
  size_bytes: number;
  kind: AttachmentKind;
  is_executable: boolean;
  is_spoiler?: boolean;
  width?: number | null;
  height?: number | null;
  /** Present only for inline media (`image` | `video`); strictly `null` for general `file` attachments. */
  media_url: string | null;
}

export interface StagedPasteDto {
  paste_id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  kind: AttachmentKind;
  is_executable: boolean;
  width?: number | null;
  height?: number | null;
}

export interface BatchRemoveMessagesDto {
  removed_ids: string[];
  updated_messages: MessageDto[];
}

interface ReadReceiptItemPayload {
  message_id: string;
  seen_by: SeenReceiptDto[];
}

export interface ReadReceiptsBatchPayload {
  conversation_id: string;
  receipts: ReadReceiptItemPayload[];
}

export interface PastedAttachmentInput {
  file_name: string;
  mime_type: string;
  bytes_base64: string;
}

export interface SeenReceiptDto {
  user_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  seen_at: string;
}

interface MessageReplyPreviewDto {
  message_id: string;
  sender_id: string;
  sender_display_name: string;
  status: DecryptionStatus;
  text: string | null;
  quoted_text?: string | null;
  has_attachment: boolean;
  attachment_mime: string | null;
  attachment_is_spoiler?: boolean;
  is_edited: boolean;
}

export interface ReactionReactorDto {
  user_id: string;
  display_name: string;
}

export interface ReactionSummaryDto {
  emoji: string;
  count: number;
  reacted_by_me: boolean;
  reactors: ReactionReactorDto[];
}

type SessionRestoreStatus = "unauthenticated" | "locked" | "unlocked";

export type ConversationAlertMode = "all" | "mentions_only" | "muted";

export interface TimedMuteDto {
  muted_until: string;
  previous_mode: ConversationAlertMode;
}

export interface SessionRestoreDto {
  status: SessionRestoreStatus;
  profile: UserProfileDto | null;
  locked_username: string | null;
  locked_display_name: string | null;
  muted_conversation_ids: string[];
  conversation_alert_modes: Record<string, ConversationAlertMode>;
  my_availability: AvailabilityStatus;
  my_status_note: string | null;
  my_status_expires_at?: string | null;
  archived_conversation_ids: string[];
  timed_mutes: Record<string, TimedMuteDto>;
  bookmarked_message_ids: string[];
  contact_nicknames: Record<string, string>;
  quick_send_emojis?: Record<string, string>;
  quick_reaction_emojis?: string[];
  pinned_conversation_ids?: string[];
  manually_unread_conversation_ids?: string[];
}

export type NotificationPrivacyMode = "sealed" | "sender_only" | "full_preview";

export type IdleLockMinutes = 0 | 5 | 15 | 30;

export type TaskbarBadgeStyle = "count" | "dot";

export interface DesktopPreferencesDto {
  notification_privacy: NotificationPrivacyMode;
  close_to_tray: boolean;
  lock_on_windows_lock: boolean;
  idle_lock_minutes: IdleLockMinutes;
  notification_sound_enabled: boolean;
  launch_at_startup: boolean;
  send_read_receipts: boolean;
  show_typing_indicators: boolean;
  generate_link_previews?: boolean;
  share_last_active?: boolean;
  taskbar_badge_style?: TaskbarBadgeStyle;
}

interface PollVoterDto {
  user_id: string;
  display_name: string;
}

interface PollOptionStateDto {
  index: number;
  label: string;
  vote_count: number;
  voted_by_me: boolean;
  voters: PollVoterDto[];
}

export interface PollStateDto {
  question: string;
  allow_multiple: boolean;
  options: PollOptionStateDto[];
  total_voters: number;
  is_closed: boolean;
  closed_by_id: string | null;
  closed_by_display_name: string | null;
  closed_at: string | null;
}

export interface LinkPreviewDto {
  url: string;
  title: string;
  description: string | null;
  site_name: string | null;
}

export interface MessageDto {
  id: string;
  conversation_id: string;
  sender_id: string;
  sender_username: string;
  sender_display_name: string;
  sender_avatar_url: string | null;
  epoch: number;
  status: DecryptionStatus;
  text: string | null;
  attachment: MediaAttachmentDto | null;
  reply_to: MessageReplyPreviewDto | null;
  is_forwarded: boolean;
  is_pinned: boolean;
  pinned_at: string | null;
  pinned_by_display_name: string | null;
  is_edited: boolean;
  edited_at: string | null;
  is_removed: boolean;
  removed_at: string | null;
  created_at: string;
  seen_by: SeenReceiptDto[];
  reactions: ReactionSummaryDto[];
  poll: PollStateDto | null;
  link_preview?: LinkPreviewDto | null;
  expires_at?: string | null;
  system_notice?: SystemNoticeDto | null;
  /** Client-only optimistic placeholder flag; never serialized over IPC. */
  pending?: boolean;
  /** Client-only offline outbox status; never serialized over IPC. */
  outboxStatus?: OutboxStatus;
  /** Client-only offline outbox error message; never serialized over IPC. */
  outboxError?: string | null;
}

export interface StagedFilePreviewDto {
  file_path: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  kind: AttachmentKind;
  is_executable: boolean;
  width?: number | null;
  height?: number | null;
  preview_data_url: string | null;
  error: string | null;
}

export interface OutboxBatchItemInput {
  text?: string;
  attachment_path?: string;
  reply_to_message_id?: string;
  pasted_attachment?: PastedAttachmentInput;
  pasted_blob_id?: string | null;
  attachment_width?: number | null;
  attachment_height?: number | null;
  link_preview?: LinkPreviewDto | null;
  reply_quote_text?: string | null;
  attachment_is_spoiler?: boolean;
}

export interface SharedMediaItemDto {
  message_id: string;
  sender_id: string;
  sender_display_name: string;
  created_at: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  kind: "image" | "video";
  is_spoiler?: boolean;
  width?: number | null;
  height?: number | null;
  media_url: string;
}

export interface SharedFileItemDto {
  message_id: string;
  sender_id: string;
  sender_display_name: string;
  created_at: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  is_executable: boolean;
}

export interface SharedLinkItemDto {
  message_id: string;
  sender_id: string;
  sender_display_name: string;
  created_at: string;
  url: string;
}

interface ConversationLeaderboardEntryDto {
  rank: number;
  user_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  message_count: number;
}

export interface ConversationLeaderboardDto {
  conversation_id: string;
  total_messages: number;
  entries: ConversationLeaderboardEntryDto[];
}

export interface ConversationSharedItemsDto {
  conversation_id: string;
  media: SharedMediaItemDto[];
  files: SharedFileItemDto[];
  links: SharedLinkItemDto[];
}

export interface SavedBookmarkDto {
  conversation_id: string;
  conversation_title: string;
  message_id: string;
  sender_id: string;
  sender_display_name: string;
  text_preview: string | null;
  attachment_file_name: string | null;
  attachment_is_spoiler?: boolean;
  message_created_at: string;
  saved_at: string;
}

export interface BookmarkToggleResultDto {
  saved: boolean;
  bookmarked_message_ids: string[];
}

export interface SearchHitDto {
  conversation_id: string;
  message_id: string;
  sender_id: string;
  sender_display_name: string;
  created_at: string;
  snippet: string;
  matched_file_name: string | null;
}

export interface SearchResultsDto {
  hits: SearchHitDto[];
  total_matches: number;
  synced_conversations: number;
  invalid_filters?: string[];
}

type OutboxStatus = "queued" | "sending" | "failed";

export interface OutboxItemDto {
  client_id: string;
  conversation_id: string;
  text: string | null;
  attachment_file_name: string | null;
  attachment_mime_type: string | null;
  attachment_kind: AttachmentKind | null;
  reply_to_message_id: string | null;
  reply_quote_text?: string | null;
  attachment_is_spoiler?: boolean;
  status: OutboxStatus;
  error_message: string | null;
  created_at: string;
}

export interface RecoveryKeyStatusDto {
  has_recovery_key: boolean;
  updated_at: string | null;
}

export interface GeneratedRecoveryKeyDto {
  recovery_key: string;
  updated_at: string;
}

export interface PinnedMessageDto {
  conversation_id: string;
  message_id: string;
  pinned_by_id: string;
  pinned_by_display_name: string;
  pinned_at: string;
  message: MessageDto;
}

export interface InitialConversationLoadDto {
  messages: MessageDto[];
  pinned_messages: PinnedMessageDto[];
}

export interface TypingUserDto {
  user_id: string;
  display_name: string;
}

type UpdatePhase =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "installing"
  | "verification_failed"
  | "error";

export interface UpdateStatusDto {
  phase: UpdatePhase;
  current_version: string;
  latest_version: string | null;
  release_notes: string | null;
  published_at: string | null;
  progress_percent: number | null;
  downloaded_bytes: number | null;
  total_bytes: number | null;
  error_code: string | null;
  error_message: string | null;
}

export const PHONE_DROP_CONVERSATION_ID = "__phone_drop__";

export type PhoneDropSender = "phone" | "desktop";

export interface PhoneDropStatusDto {
  paired: boolean;
  channel_id: string | null;
  drop_base_url: string | null;
  created_at: string | null;
}

export interface PhoneDropPairCreatedDto {
  channel_id: string;
  pairing_url: string;
  created_at: string;
}

export interface PhoneDropItemDto {
  id: string;
  sender: PhoneDropSender;
  created_at: string;
  expires_at: string;
  status: "ok" | "verification_failed";
  kind: "text" | "image" | null;
  text: string | null;
  file_name: string | null;
  mime_type: string | null;
  byte_size: number | null;
  media_url: string | null;
  width: number | null;
  height: number | null;
}

export interface BugReportSubmittedDto {
  submitted_at: string;
}
