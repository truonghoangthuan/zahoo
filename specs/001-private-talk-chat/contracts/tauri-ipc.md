# Contract: Tauri Rust-to-UI IPC, Custom Protocol & UI/UX Specification

**Feature**: `001-private-talk-chat`  
**Date**: 2026-11-19  
**Boundary**: WebView2 TypeScript UI <-> Tauri v2 Rust Core

---

## 1. Security Invariants of the Tauri IPC Boundary

1. **No Cryptographic Keys Across IPC**: Private keys (`X25519`, `Ed25519`), `key_wrapping_key`, and raw `ConversationEpochKey` bytes NEVER cross the Tauri IPC boundary into JavaScript. `UserProfileDto.identity_fingerprint` and `ConversationDto.channel_fingerprint` are irreversible truncated `SHA-256` digests computed in Rust.
2. **Fail-Closed Decryption Contract**: If a message or attachment fails `Ed25519` signature verification or `ChaCha20-Poly1305` AEAD decryption in Rust (including `message_edit` on tampered ciphertext or missing `media_object_path`), the Rust command/event returns `DecryptionStatus::VerificationFailed` with `content: null` or `VERIFICATION_FAILED`. The UI MUST display a red fail-closed warning banner (`"Security Warning: Message integrity verification failed and content was blocked"`) and NEVER render partial or unverified data.
3. **In-Memory Media Streaming & Native Save/Copy (`privatetalk-media://`)**: Decrypted media attachments (`PNG`, `JPG`, `WEBP`, `GIF`, `MP4`, `WEBM`) are streamed lazily on demand via async `http://privatetalk-media.localhost/<conversation_id>/<message_id>` on Windows WebView2 (`privatetalk-media://localhost/<conversation_id>/<message_id>` on non-Windows targets, `Cache-Control: no-store`, `connect-src` stays locked down) and never written to unmanaged unencrypted temp files. Participant avatars are served on demand via `http://privatetalk-media.localhost/avatar/<user_id>/<filename>` on Windows (`privatetalk-media://localhost/avatar/<user_id>/<filename>` elsewhere, `Cache-Control: no-store`, session-gated `403`, path-validated `400`, backed by a dedicated 64-entry / 32 MiB `AvatarCache`). `message_save_attachment` writes directly from zeroized Rust RAM to a user-selected Save As path; `message_copy_image` copies directly from zeroized RAM to the Windows clipboard via WIC + `CF_DIB`/`"PNG"`.

---

## 2. Tauri Commands (`invoke`)

### 2.1 Authentication & Profile Commands

| Command | Arguments | Return Type | Behavior |
|---------|-----------|-------------|----------|
| `auth_register` | `{ username: string, password: string, display_name: string }` | `Result<UserProfileDto, AppError>` | Generates `kdf_salt`, derives split credentials (`Argon2id` + `HKDF`), generates `X25519` & `Ed25519` keypairs, wraps private keys, registers user in Supabase, persists session in Windows DPAPI. |
| `auth_login` | `{ username: string, password: string }` | `Result<UserProfileDto, AppError>` | Derives split credentials, authenticates with Supabase, downloads & unwraps private keys (failing closed on tamper), caches in Windows DPAPI, connects Realtime WebSocket. |
| `auth_restore_session` | `{}` | `Result<SessionRestoreDto, AppError>` | Unprotects `%LOCALAPPDATA%\PrivateTalk\session.dpapi` via Windows DPAPI and restores active or locked session. |
| `auth_logout` | `{}` | `Result<(), AppError>` | Zeroizes all in-memory keys and media cache, deletes `session.dpapi`, disconnects Realtime, clears taskbar badge. |
| `profile_update` | `{ display_name?: string, avatar_file_path?: string }` | `Result<UserProfileDto, AppError>` | Validates avatar (`<= 5 MB`, `PNG/JPG/WEBP`), uploads to `avatars` bucket, updates `profiles.display_name` & `avatar_path`. |

### 2.2 Contacts & Conversation Commands

| Command | Arguments | Return Type | Behavior |
|---------|-----------|-------------|----------|
| `contact_add_by_username` | `{ username: string }` | `Result<ContactRequestResultDto, AppError>` | Exact case-insensitive lookup via `send_contact_request` RPC; creates pending request or reconciles simultaneous mutual requests into `accepted` (rejects blocked users). |
| `contact_list` | `{}` | `Result<Vec<ContactDto>, AppError>` | Returns accepted mutual contacts enriched with live online status (`is_online`). |
| `contact_list_requests` | `{}` | `Result<ContactRequestsOverviewDto, AppError>` | Returns `{ incoming, outgoing, blocked }` contact requests and blocked users. |
| `contact_respond_request` | `{ requesterId: string, accept: bool }` | `Result<(), AppError>` | Accepts or declines an incoming contact request and emits `realtime:contact_added`. |
| `contact_remove` | `{ contactUserId: string }` | `Result<(), AppError>` | Removes an accepted mutual contact and emits `realtime:contact_added`. |
| `contact_block` | `{ targetUserId: string }` | `Result<(), AppError>` | Blocks a user fail-closed, severing contact/requests without altering existing group epochs, and emits `realtime:contact_added`. |
| `contact_unblock` | `{ targetUserId: string }` | `Result<(), AppError>` | Removes an active block without auto-re-adding the user as a contact. |
| `conversation_list` | `{}` | `Result<Vec<ConversationDto>, AppError>` | Returns caller's active 1-to-1 and group conversations with member rosters, latest decrypted preview, and unread count. |
| `conversation_start_direct` | `{ contact_user_id: string }` | `Result<ConversationDto, AppError>` | Verifies user is in `contacts`; opens existing or creates new 1-to-1 conversation with `EpochKey(1)` wrapped for both users. |
| `conversation_create_group` | `{ name: string, member_user_ids: Vec<string> }` | `Result<ConversationDto, AppError>` | Verifies all members are in creator's `contacts`; assigns creator as `host_id`, generates & wraps `EpochKey(1)` for all members. |
| `conversation_rename_group` | `{ conversation_id: string, name: string }` | `Result<ConversationDto, AppError>` | Updates group name for all participants. |
| `conversation_add_group_member` | `{ conversation_id: string, contact_user_id: string }` | `Result<ConversationDto, AppError>` | Verifies contact is in caller's `contacts`; wraps all historical epoch keys (`1..=current_epoch`) for new member so they can view past and future messages. |
| `conversation_remove_group_member` | `{ conversation_id: string, target_user_id: string }` | `Result<ConversationDto, AppError>` | Host-only enforcement; removes member, increments `current_epoch`, generates fresh `EpochKey(new_epoch)` for remaining members only. |
| `conversation_leave_group` | `{ conversation_id: string }` | `Result<(), AppError>` | Removes self (transferring host to earliest-joined member if caller was host), scrubs local keys for the group, and flags `needs_rekey = true` so a remaining member atomically generates `current_epoch + 1` on next send. |

### 2.3 Messaging, Typing, Media, and Seen Receipt Commands

| Command | Arguments | Return Type | Behavior |
|---------|-----------|-------------|----------|
| `message_load_initial` | `{ conversation_id: string, limit: u32 }` | `Result<InitialConversationLoadDto, AppError>` | Single chat-open entry point returning `{ messages, pinned_messages }`, fetching initial messages and pins in parallel, resolving in-page replies in memory, and batch-fetching off-page pins/replies in `<= 3` sequential waves. |
| `message_list` | `{ conversation_id: string, limit: u32, before?: string }` | `Result<Vec<MessageDto>, AppError>` | Fetches encrypted messages (`before` is RFC 3339 UTC timestamp), verifies `Ed25519` signatures, decrypts with corresponding `EpochKey`, caches media descriptors for lazy loading, enriches with scoped `seen_by: Vec<SeenReceiptDto>`. |
| `message_send` | `{ conversation_id: string, text?: string, attachment_path?: string, reply_to_message_id?: string, pasted_attachment?: PastedAttachmentInput }` | `Result<MessageDto, AppError>` | Auto-rotates epoch key if group has `needs_rekey = true`, validates attachment (`<= 50 MB`, allowed format; `pasted_attachment` is mutually exclusive with `attachment_path` and validates PNG/JPEG/WEBP/GIF magic bytes in Rust without disk temp files) and optional `reply_to_message_id` (same conversation, non-removed, verified), binds `reply_to_message_id` inside `EncryptedMessageEnvelope`, encrypts with `ChaCha20-Poly1305`, signs with `Ed25519`, uploads ciphertext. |
| `message_edit` | `{ message_id: string, new_text: string }` | `Result<MessageDto, AppError>` | Sender-only; fails closed with `VERIFICATION_FAILED` if existing ciphertext fails verification, preserves existing `attachment` and `reply_to_message_id`, re-encrypts & re-signs updated envelope, sets `is_edited = true, edited_at = now()`. |
| `message_remove` | `{ message_id: string }` | `Result<MessageDto, AppError>` | Sender-only; permanently wipes `ciphertext`, `nonce`, `signature`, deletes encrypted object from `chat-media` bucket, removes any pin entry, wipes local memory cache, sets `is_removed = true`, emits `realtime:message_upsert` and `realtime:pins_changed`. |
| `message_pin` | `{ conversation_id: string, message_id: string }` | `Result<PinnedMessageDto, AppError>` | Active-member check; verifies message belongs to `conversation_id`, is non-removed, and is `Verified`; upserts `pinned_messages` and emits `realtime:pins_changed` + `realtime:message_upsert`. |
| `message_unpin` | `{ conversation_id: string, message_id: string }` | `Result<(), AppError>` | Active-member check; deletes row from `pinned_messages` and emits `realtime:pins_changed` + `realtime:message_upsert`. |
| `message_list_pinned` | `{ conversation_id: string }` | `Result<Vec<PinnedMessageDto>, AppError>` | Active-member check; fetches `pinned_messages` (`pinned_at DESC`), decrypts each message, filters out removed/unverified entries. |
| `message_mark_seen` | `{ conversation_id: string, up_to_message_id: string }` | `Result<(), AppError>` | Upserts `message_reads` for unread messages in conversation up to `up_to_message_id`, updates Windows taskbar unread badge. |
| `message_save_attachment` | `{ conversation_id: string, message_id: string }` | `Result<bool, AppError>` | Ensures verified attachment bytes in Rust memory (cache hit or lazy fetch+decrypt), sanitizes filename, opens native Save As dialog, writes bytes directly from RAM (`true` if saved, `false` if cancelled). |
| `message_copy_image` | `{ conversation_id: string, message_id: string }` | `Result<(), AppError>` | Ensures verified image bytes in Rust memory, decodes via Windows WIC to 32-bit BGRA DIB, writes `CF_DIB` (plus `"PNG"` when PNG) to clipboard, zeroizes intermediate pixel buffers. |
| `typing_set_status` | `{ conversation_id: string, is_typing: bool }` | `Result<(), AppError>` | Broadcasts ephemeral `typing` event over Supabase Realtime `realtime:room:<conversation_id>`. |
| `realtime_set_active_conversation` | `{ conversation_id: string \| null }` | `Result<(), AppError>` | Subscribes `realtime:room:<conversation_id>` (`phx_join`) and unsubscribes previous room (`phx_leave`), auto-rejoining on reconnect. |

### 2.4 Application Updater Commands

| Command | Arguments | Return Type | Behavior |
|---------|-----------|-------------|----------|
| `update_get_status` | `{}` | `Result<UpdateStatusDto, AppError>` | Returns current `UpdateStatusDto` snapshot including `current_version`. |
| `update_check` | `{ silent?: bool }` | `Result<UpdateStatusDto, AppError>` | Checks GitHub Releases `latest.json`, verifies `Ed25519` signature, `draft: false`, `prerelease: false`, and strict `MAJOR.MINOR.PATCH` semver; swallows network errors to `idle` when `silent` is true. |
| `update_install` | `{}` | `Result<UpdateStatusDto, AppError>` | Downloads installer into Rust RAM with progress events, verifies exact byte length, `SHA-256`, and `Ed25519` signature before writing `%LOCALAPPDATA%\PrivateTalk\updates\<installer_file_name>`, launches installer, and exits cleanly. |

---

## 3. Tauri Real-Time Events (Rust -> WebView UI)

| Event Name | Payload DTO | Trigger Condition |
|------------|-------------|-------------------|
| `realtime:presence_changed` | `{ online_user_ids: Vec<string> }` | User comes online or goes offline on `presence:global`. |
| `realtime:typing_changed` | `{ conversation_id: string, typing_users: Vec<{ user_id: string, display_name: string }> }` | Broadcast `typing` received or 3.5s expiry timer elapsed. |
| `realtime:message_upsert` | `MessageDto` | New message decrypted, message edited, or message removed (`is_removed = true`). |
| `realtime:message_deleted` | `{ message_id: string, conversation_id: string \| null }` | Server `DELETE` event on `messages` (including `message_id`-only disappearing purges). |
| `realtime:conversation_updated` | `ConversationDto` | New chat, group rename, member added/removed/left, or host changed. |
| `realtime:contact_added` | `ContactDto` | Mutual contact added by either user. |
| `window:focus_changed` | `{ focused: boolean }` | Native Tauri window receives `tauri::WindowEvent::Focused(focused)` (triggers full-viewport privacy blur shield when `false`). |
| `realtime:pins_changed` | `{ conversation_id: string }` | A message is pinned, unpinned, or auto-unpinned via message removal in `conversation_id`. |
| `updater:state_changed` | `UpdateStatusDto` | Updater phase transitions (`checking`, `up_to_date`, `available`, `downloading`, `installing`, `verification_failed`, `error`, `idle`). |

---

## 4. UI/UX Modern, Clean, Minimal, Premium Design Contract

- **Aesthetic Principles**:
  - **Color System**: Deep obsidian dark theme default (`#0B0D12` background, `#12161F` elevated surface, `#1A202C` message bubble, `#6366F1` primary indigo accent, `#10B981` emerald online dot, `#EF4444` fail-closed security alert) with seamless light mode support.
  - **Typography**: `Inter` / `Geist` variable sans-serif for crisp legibility on Windows ClearType displays; `14px` body messages (`1.5` line height), `12px` muted metadata timestamps.
  - **Real-Time Presence & Feedback Micro-UI**:
    - **Online Status**: `8px` emerald dot (`#10B981`) with subtle glow on contact avatars and conversation headers when online; muted slate ring when offline.
    - **Typing Indicator**: Smooth 3-dot staggered wave pill (`"Alice is typing..."`) anchored above the composer and italicized in the conversation sidebar preview.
    - **Seen Receipts**: Compact overlapping `16px` avatar stack aligned under the latest message each participant has seen (`"Seen by Alice, Bob • 14:05"` tooltip on hover).
    - **Removed & Edited States**: Edited messages show a subtle `"Edited"` label beside the timestamp; removed messages display a minimal frosted pill (`"Message removed"`) with no media or original text remnants.
    - **Security Verification Banner**: Any message failing signature or AEAD verification renders a distinct red lock alert banner (`"Verification failed — content blocked"`).

---

## 009-sealed-vault-ux-overhaul Extensions

- **Session Restore & Quick Lock**: `auth_restore_session` returns `SessionRestoreDto` (`"unauthenticated" | "locked" | "unlocked"`). `auth_lock_session` zeroizes private/epoch keys in RAM and `session.dpapi` and clears caches (`< 200 ms`); `auth_unlock_session` unwraps keys via `Argon2id` + `ChaCha20-Poly1305` (or `auth_login_core` fallback). While locked, `ensure_active_session()` returns `SESSION_LOCKED` and `privatetalk-media://` returns `403 FORBIDDEN`.
- **Preferences & Mute Sync**: `preferences_get` and `preferences_update` manage `preferences.json` (`notification_privacy`: `"sealed" | "sender_only" | "full_preview"`, `close_to_tray`: `bool`) and `DpapiProtectedSession.muted_conversation_ids`, refreshing the taskbar unread badge.
- **Bulk Read & Avatar Preview**: `conversation_mark_all_read` invokes `public.mark_all_conversations_read()` in one RPC; `avatar_preview_file` validates `<= 5 MB` PNG/JPEG/WEBP magic bytes and returns a `data:` URL.
- **E2EE Reactions**: `message_toggle_reaction` encrypts & signs `EncryptedReactionEnvelope` (`CURATED_REACTION_EMOJIS`, max 20 distinct emojis per message) and returns `Vec<ReactionSummaryDto>`.
- **Events**: `realtime:reactions_changed`, `session:locked`, `notification:open_conversation`.

## Contact Consent & Blocking Updates (010-fix-audit-findings)
- **`contact_add_by_username`**: Returns `ContactRequestResultDto` (`{ status: "pending" | "accepted", contact: ContactDto }`) instead of immediately creating mutual contacts.
- **`contact_list_requests`**: Returns `ContactRequestsOverviewDto` (`{ incoming, outgoing, blocked }`).
- **`contact_respond_request`**: `{ requesterId, accept }` — accepts or declines an incoming contact request and emits `realtime:contact_added`.
- **`contact_remove`**: `{ contactUserId }` — severs mutual contact and emits `realtime:contact_added`.
- **`contact_block`**: `{ targetUserId }` — blocks user fail-closed, severs contact/requests without altering existing group epochs, and emits `realtime:contact_added`.
- **`contact_unblock`**: `{ targetUserId }` — removes block without auto-re-adding contact.
- **`auth_unlock_session` / `auth_restore_session`**: Refreshes expiring/401 JWTs under `refresh_lock` (offline fallback preserves `avatar_url`; revoked refresh clears session fail-closed) and connects Realtime in locked mode for sealed notifications (`"New encrypted message"`).
- **`message_mark_seen`**: Uses single-RPC `mark_conversation_read_up_to` without downloading message ciphertexts.


## 011 Vault Messaging Expansion & Desktop Security Suite

- **General Encrypted Files**: `MediaAttachmentDto` adds `kind: "image" | "video" | "file"`, `is_executable: boolean`, and `media_url: string | null` (`null` for `file`); `privatetalk-media://` returns HTTP `415 Unsupported Media Type` for non-media MIME types.
- **Auto-Lock & Desktop Preferences**: `DesktopPreferencesDto` adds `lock_on_windows_lock`, `idle_lock_minutes` (`0 | 5 | 15 | 30`), and `notification_sound_enabled`. `SessionRestoreDto` adds `conversation_alert_modes` (`all | mentions_only | muted`).
- **Contact Requests**: Adds `contact_cancel_request(recipientId)`.
- **Encrypted Search**: Adds `search_messages(query, conversationId?, limit?)` (`SESSION_LOCKED` when locked; RAM-only `SearchIndex`) and `message_list_around(conversationId, targetMessageId, window?)`.
- **Offline Outbox**: Adds `outbox_list(conversationId?)`, `outbox_enqueue(...)`, `outbox_flush()`, `outbox_retry(clientId)`, `outbox_cancel(clientId)`, plus `outbox:updated` and `outbox:delivered` events.
- **Forwarding**: `MessageDto` adds `is_forwarded`; adds `message_forward(sourceConversationId, messageIds, targetConversationId)` (max 50, fail-closed).
- **Password & Recovery**: Adds `auth_change_password(currentPassword, newPassword)`, `auth_recovery_key_status()`, `auth_generate_recovery_key(currentPassword)`, and `auth_recover_account(username, recoveryKey, newPassword)`.
- **Titlebar & Sounds**: Adds `window_set_theme(dark)` and `notification:play_sound` event.

## Audit Remediation & Hardening Additions (`012-fix-audit-items`)

- **Composite Pagination**: `message_list({ conversationId, limit, before?, beforeId? })` supports deterministic `(created_at, id)` keyset pagination.
- **Atomic Password Change & Recovery**: `auth_change_password` uses atomic `change_account_password` RPC; `auth_recover_account` handles status-returning recovery RPCs (`RECOVERY_RATE_LIMITED` / `INVALID_RECOVERY_KEY`), clears ephemeral caches, and spawns `outbox_flush_core`.
- **Group Membership & Realtime Removal**: `conversation_add_group_member` fails closed if any epoch `1..=current_epoch` is unavailable and commits via `add_group_member_with_keys`. `conversation_leave_group` and Realtime `DELETE` on `conversation_members`/`conversations` purge local caches, epoch keys, and outbox entries for the conversation before emitting `realtime:conversation_removed` (`{ conversation_id }`).
- **Outbox Backoff & Metadata**: `OutboxItemDto` adds `attachment_mime_type` and `attachment_kind`; `outbox_flush` schedules deduplicated exponential backoff retries (`2s`, `4s`, `8s`, up to 3 attempts) on transient `NETWORK_ERROR` and safely no-ops when locked/signed out.
- **Bounded Search & Fast Deletion**: `SearchIndex` caps RAM at 10,000 entries / 32 MiB (`lru::LruCache`, oldest-first zeroizing eviction); global search hydrates up to 200 recent messages/conversation; `message_remove` returns wiped `DecryptionStatus::Removed` DTO directly.
- **Updater v2**: Release manifest signatures upgrade to `privatetalk-update-v2` covering `version`, `installer_sha256`, `installer_size_bytes`, `installer_file_name`, `installer_url`, and `SHA-256(notes.trim())`, with `Url::parse` origin pinning to `https://github.com/truonghoangthuan/private-talk-chat/releases/download/`.

## Daily Chat Essentials Additions (`013-daily-chat-essentials`)

- **Multi-File Attachments**: Adds `attachment_stage_preview(path?, bytes?, mimeType?, fileName?)` (returns `StagedAttachmentPreviewDto` with WIC thumbnail <= 256px) and `outbox_enqueue_batch(conversationId, items, replyToMessageId?)` (1..=10 items, `(created_at, sequence)` FIFO).
- **Shared Files & Links**: Adds `conversation_list_shared_items(conversationId)` returning `ConversationSharedItemsDto { media, files, links }` from RAM-only `SearchIndex`.
- **Availability Status & DND**: Adds `presence_set_status(availability, statusNote?)`; extends `realtime:presence_changed` with `presence_by_user` and `ContactDto` / `ConversationMemberDto` with `availability` and `status_note`. `dnd` suppresses all notifications and chimes.
- **Reaction Attribution**: `ReactionSummaryDto` adds `reactors: ReactionReactorDto[]`; offline emoji catalog expanded to 64 emojis.
- **Saved Messages / Bookmarks**: Adds `bookmark_toggle(conversationId, messageId)` and `bookmark_list()` (`SavedBookmarkDto[]`, encrypted in DPAPI `saved_bookmarks`, pruned/refreshed on edit/removal, cleared on lock/logout).
- **Archiving & Timed Mute**: Adds `conversation_set_archived(conversationId, archived)` and `conversation_set_timed_mute(conversationId, durationHours)` (`1 | 8 | 24 | null`). `SessionRestoreDto` adds `archived_conversation_ids` and `timed_mutes`; `realtime:conversation_organization_updated` syncs updates.
- **Startup & Privacy Toggles**: `DesktopPreferencesDto` and `preferences_update` add `launch_at_startup` (HKCU `Run\Zahoo` `--startup-minimized`, migrated from legacy `Bloop` by NSIS upgrade), `send_read_receipts`, and `show_typing_indicators`. When `send_read_receipts` is `false`, `local_read_watermarks` in DPAPI tracks unread counts without sending `message_reads` RPCs.
- **E2EE Group Quick Polls**: Adds `poll_create(conversationId, question, options, allowMultiple)`, `poll_vote(conversationId, messageId, optionIndices)`, and `poll_close(conversationId, messageId)` plus `realtime:poll_updated`; extends `MessageDto` with `poll: PollStateDto | null` (group-only, fail closed on DM/tamper/post-close).
- **Instant Chat UX & Rich Conversation Context (`014-instant-chat-ux`)**: Adds `link_preview_fetch(url)` (DNS-pinned SSRF-safe sender-side HTML `<head>` fetch, `generate_link_previews` toggle), `conversation_update_group_avatar(conversationId, avatarFilePath)` (`/avatar/groups/<cid>/<file>` URI route), and `conversation_update_group_topic(conversationId, topic)` (E2EE HKDF+ChaCha20-Poly1305+Ed25519 topic bound to epoch); extends `message_send` / `outbox_enqueue` / `outbox_enqueue_batch` with optional `linkPreview`, `conversation_create_group` with optional `avatarFilePath` & `topic`, `presence_set_status` with optional `expiresAt`, `preferences_update` with `generateLinkPreviews` & `shareLastActive`, `realtime:presence_changed` with `last_active_by_user`, and `MessageDto`/`ConversationDto`/`ContactDto`/`ConversationMemberDto`/`PresenceInfoDto`/`SessionRestoreDto`/`DesktopPreferencesDto` (see `specs/014-instant-chat-ux/contracts/tauri-ipc.md`).
- **Everyday Chat Boosters (`015-everyday-chat-boosters`)**: Adds `conversation_open_note_to_self()` (idempotent single-member `Note to Self` E2EE conversation, `is_self: true`) and `contact_nickname_set(targetUserId, nickname?)` (local-only Windows DPAPI `nicknames-<user_id>.dpapi`, 1–64 chars trimmed, emits local-only `preferences:contact_nicknames_updated`, zero network/logs); extends `ConversationDto` with `is_self: bool` and `unread_attention_message_ids: string[]` (bounded client-side unread `@mention` + same-conversation reply scan, fail-closed), extends `SessionRestoreDto` with `contact_nicknames: Record<string, string>` (always `{}` when locked), suppresses `typing_set_status` on `is_self`, and masks `||...||` spoilers as `[Spoiler]` across Rust previews/replies/bookmarks/search/OS notifications (see `specs/015-everyday-chat-boosters/contracts/tauri-ipc.md`).
- **Daily Chat Controls (`016-daily-chat-controls`)**:
  - **New Commands**: `conversation_set_disappearing_timer(conversationId, ttlSeconds?)` (`null | 3600 | 86400 | 604800`, group host-only, calls `ensure_group_rekeyed_for_send`, emits `realtime:conversation_updated` + `realtime:message_upsert`), `conversation_quick_emoji_set(conversationId, emoji?)` (DPAPI-only `emoji-prefs-<user_id>.dpapi`, offline emoji catalog, max `500` overrides, emits `preferences:emoji_preferences_updated`), `quick_reactions_set(emojis?)` (DPAPI-only, exact `6` unique catalog emojis or `null` reset, emits `preferences:emoji_preferences_updated`).
  - **Extended Commands & Search**: `message_send`, `outbox_enqueue`, and `outbox_enqueue_batch` (`OutboxBatchItemInput`) accept `replyQuoteText?: string | null` (trimmed `1..=300` chars, requires `replyToMessageId`, masked for `||...||` spoilers inside `EncryptedMessageEnvelope`) and `attachmentIsSpoiler?: boolean` (inline `image`/`video` only, `VALIDATION_ERROR` otherwise). `search_messages` supports `from:`, `has:file|media|link`, `on:|after:|before:YYYY-MM-DD`, excludes expired messages and spoiler attachment filenames, and populates `SearchResultsDto.invalid_filters`.
  - **DTOs, Events & Media**: Adds `DecryptionStatus::Expired` (`"expired"`), `SystemNoticeDto::DisappearingTimerChanged { ttl_seconds }`, `EmojiPreferencesDto { quick_send_emojis, quick_reaction_emojis }`, `ConversationDto.disappearing_ttl_seconds`, `MediaAttachmentDto.is_spoiler`, `SharedMediaItemDto.is_spoiler`, `MessageReplyPreviewDto.{quoted_text, attachment_is_spoiler}` (fail-closed cleared on verification failure or expiry), `MessageDto.{expires_at, system_notice}`, `OutboxItemDto.{reply_quote_text, attachment_is_spoiler}`, `SavedBookmarkDto.attachment_is_spoiler`, `SearchResultsDto.invalid_filters`, and `SessionRestoreDto.{quick_send_emojis, quick_reaction_emojis}` (empty `{}` / `[]` when locked). Emits `realtime:messages_expired { conversation_id, message_ids }` and `preferences:emoji_preferences_updated`. `privatetalk-media://localhost/<cid>/<mid>` returns `404` once `expires_at <= now` (see `specs/016-daily-chat-controls/contracts/tauri-ipc.md`).
- **Smooth & Fast Application Performance Enhancement (`017-enhance-app-performance`)**:
  - **New Commands**: `attachment_stage_pasted_bytes` (`InvokeBody::Raw(Vec<u8>)` with `x-file-name` / `x-mime-type` headers, `spawn_blocking` magic-byte MIME & dimension detection into RAM-only `StagedPasteCache`, returning `StagedPasteDto`), `attachment_discard_staged_paste(pasteId)`, and `message_remove_batch(conversationId, messageIds)` (`1..=100` IDs, atomic ownership check, dirty-checked DPAPI bookmark prune, parallel `delete_storage_object`, local cache/summary eviction, `recent_sent_ids` echo suppression, returning `BatchRemoveMessagesDto { removed_ids, updated_messages }`).
  - **Modified Commands & Flows**: `auth_login` and `auth_recover_account` return hydrated `SessionRestoreDto` directly without a second Argon2id pass; `auth_unlock_session` and `auth_restore_session` return `SessionRestoreDto` immediately from locally DPAPI-protected `cached_profile_dto` and spawn offline-safe background housekeeping (JWT refresh, `get_profile` delta emitting `session:profile_updated`, dirty-checked reconciliation, presence sharing, realtime connect, outbox flush, taskbar badge). `message_send` / `outbox_enqueue` / `outbox_enqueue_batch` accept optional `pastedBlobId`, `attachmentWidth`, and `attachmentHeight`. `message_load_initial`, `message_list`, and `message_list_around` collapse into `<= 3` parallel network waves (`spawn_blocking` batch decryption for `>= 16` messages) and `fetch_and_decrypt_single_message(..., is_new_insert = true)` skips pin/read/reaction fetches on live inserts. `conversation_list` batches upfront historical epochs across `current_epoch`/`latest.epoch`/`topic_epoch`, reuses verified `ConversationSummaryCache` previews/topics, and caps `scan_unread_attention_message_ids` to `is_group && MentionsOnly` (`effective_unread.min(200)` with `buffer_unordered(4)`).
  - **Extended DTOs & Events**: Adds optional verified `width?: number | null` and `height?: number | null` (`1..=16384`, fail closed in `AttachmentMetadata`) to `MediaAttachmentDto`, `SharedMediaItemDto`, `StagedFilePreviewDto`, and `StagedPasteDto`. Emits `realtime:read_receipts_batch { conversation_id, receipts: Array<{ message_id, seen_by: SeenReceiptDto[] }> }` (75 ms coalescer) and `session:profile_updated` (`UserProfileDto`).
  - **Media Protocol & Caches**: `DecryptedMediaCache` and `AvatarCache` store `Arc<Zeroizing<Vec<u8>>>` with `SingleFlight` (`tokio::sync::watch`) miss deduplication. `privatetalk-media://` supports single RFC 9110 `Range` (`bytes=start-end`, `bytes=start-`, `bytes=-suffix` -> `206 Partial Content` with `Accept-Ranges: bytes`, `Content-Range`, `Content-Length`, `Cache-Control: no-store`; invalid/OOB -> `416 Range Not Satisfiable`) with entry and pre-respond `is_session_unlocked()` fail-closed `403 Forbidden` gating (see `specs/017-enhance-app-performance/contracts/tauri-ipc.md`).
- **External URL Opening (`reply-overflow-link-click`)**: Adds `open_external_url(url)` — strictly validates `http://`/`https://` URLs (`1..=2048` chars, non-empty host, no control/whitespace/NUL chars, no embedded credentials) and launches the default OS browser via Windows `ShellExecuteW` without logging or echoing URL payloads in errors.
- **Chat Customization & Workspace Controls (`018-chat-customization-controls`)**:
  - **New & Updated Commands**: `conversation_set_background(conversationId, imageFilePath)` (accepts `PNG`/`JPG`/`WEBP`/`GIF` `<= 10 MiB` or `null` reset, calls `ensure_group_rekeyed_for_send`, encrypts blob + `EncryptedChatBackgroundEnvelope` with domain-separated HKDF+ChaCha20-Poly1305+Ed25519, uploads to `chat-media`, emits `realtime:conversation_updated` + `realtime:message_upsert` with `ChatBackgroundChanged` notice, suppresses no-op reset). `conversation_rename_group` and `conversation_update_group_avatar` now emit atomic `GroupNameChanged` / `GroupAvatarChanged` system notices and suppress no-op calls (while `conversation_create_group` emits zero avatar notices). `conversation_create_group` and `conversation_update_group_topic` enforce `100` Unicode chars (`MAX_GROUP_TOPIC_CHARS = 100`) on write while `verify_and_decrypt_group_topic` retains a `160`-char legacy read bound.
  - **Extended DTOs & Protocol Route**: `ConversationDto` adds `background_url?: string | null` and `background_verification_failed?: boolean`; `SystemNoticeDto` adds `chat_background_changed`, `group_name_changed`, and `group_avatar_changed`. `privatetalk-media://localhost/bg/<conversation_id>/<bg_id>` serves verified backgrounds from `DecryptedMediaCache` (`Cache-Control: no-store`, `403` when locked, `400` on malformed path, `404` fail-closed on mismatch/tamper). See `specs/018-chat-customization-controls/contracts/tauri-ipc.md`.
- **Zahoo Rebrand, Conversation Leaderboard, Profile Preview & Taskbar Badge Style (`019-zahoo-rebrand-chat-features`)**:
  - **New Command**: `conversation_leaderboard(conversationId)` (requires unlocked session, validates UUID `INVALID_ID`, enforces `list_conversation_members` membership `FORBIDDEN` fail-closed, hydrates up to 50 pages into RAM-only `SearchIndex`, excludes removed/expired/`system_notice` messages while including polls, includes all current members with `0`-message fallback and excludes departed members, sorts `message_count DESC`, case-insensitive effective display name via `contact_nicknames` `ASC`, `username ASC`, `user_id ASC`, returning `ConversationLeaderboardDto`).
  - **Extended Preferences**: Adds `TaskbarBadgeStyle` (`"count" | "dot"`, default `"count"`) on `DesktopPreferencesDto` (`preferences_get` / `preferences_update` optional `taskbarBadgeStyle` parameter), immediately calling `refresh_taskbar_badge` to render either numeric `1`–`99+` or a solid red dot (`"Unread messages"` accessibility label) on Windows `ITaskbarList3::SetOverlayIcon` and clearing at `0` unread. Startup registry value rebrands to `Zahoo` / `Zahoo_<profile>` with automatic cleanup/migration of legacy `Bloop` entries. See `specs/019-zahoo-rebrand-chat-features/contracts/tauri-ipc.md`.

- **Audit Remediation v2 (`021-remediate-audit-findings`)**:
  - Adds `realtime:message_deleted` (`{ message_id: string, conversation_id: string | null }`) for `DELETE` events lacking `conversation_id` and updates `outbox:updated` to always emit `{ items: OutboxItemDto[] }` (including after group leave/kick).
  - Removes dead `onMessageSeen` and `pickAttachmentFile` from `src/lib/tauri-client.ts`.
  - Enforces full-viewport `z-[200]` focus-loss privacy blur via `document.body` portal, `[data-window-blurred="true"]`, hidden titlebar unread count, popover auto-close, and fail-closed `PinnedMessagesView` (`getPinnedMessageBlockReason` + safe file cards). See `specs/021-remediate-audit-findings/contracts/tauri-ipc-and-ui-contract.md`.
- **Phone Drop (`2026-12-18-two-way-phone-drop`)**:
  - **Commands**: `phone_drop_status()` (`PhoneDropStatusDto`, never returns `pairing_url` or key material), `phone_drop_pair_create(dropBaseUrl)` (evicts old channel from `media_cache`, strict `https://` validation, generates 256-bit `AES-GCM` key + `write_token`, persists in `DpapiProtectedSession.phone_drop_pairing`, returns one-time `PhoneDropPairCreatedDto` with 5-segment `#` fragment), `phone_drop_unpair()` (evicts channel from `media_cache`), `phone_drop_list_items()` (`Vec<PhoneDropItemDto>`, verifies channel exists and auto-heals stale pairing on revocation, decrypts with `phone-drop-v2:{channel_id}:{item_id}:{sender}` AAD + magic-byte validation, returns `status: "verification_failed"` with `text: None` and `media_url: None` on failure, eagerly caches at most 16 newest images in RAM `DecryptedMediaCache` with `expires_at`), `phone_drop_send_text(text)`, `phone_drop_send_image(fileName, mimeType, bytesBase64)`, `phone_drop_delete_item(itemId)`, `phone_drop_copy_image(itemId)`, and `phone_drop_save_image(itemId)` (native save dialog). Retired: `phone_drop_poll` and `phone_drop_copy_staged_image`.
  - **Events**: Emits `phone_drop:item_added` (`PhoneDropItemDto`), `phone_drop:item_deleted` (`{ id }`), `phone_drop:unpaired` (`{}`), and `phone_drop:sync_needed` (`{}`) on `realtime_connected`.
  - **Custom URI Protocol**: `privatetalk-media://localhost/phone-drop/<channel_id>/<item_id>` (mapped to `http://privatetalk-media.localhost/phone-drop/<channel_id>/<item_id>` on Windows WebView2 via `media_protocol_url`; `Cache-Control: no-store`, `403` when locked, `404` when unpaired/mismatched/expired).

- **Bug Reporting**:
  - `bug_report_submit(title: string, description: string) -> BugReportSubmittedDto` (`{ submitted_at: string }`): requires active unlocked session (`NOT_AUTHENTICATED` / `SESSION_LOCKED` fail closed), trims and validates `title` (3–120 chars) and `description` (10–4000 chars) returning `VALIDATION_ERROR`, attaches `CARGO_PKG_VERSION` and `os/arch` in Rust, enforces 10/hour/user rate limit (`RATE_LIMITED`), and logs only non-sensitive metadata (`bug_report_submitted`).

- **E2EE User-State Sync & Opaque Push Projection (`feat-mobile-pwa-part1`)**:
  - `preferences_update` accepts optional `pinnedConversationIds?: string[]` and `manuallyUnreadConversationIds?: string[]`, persisted in DPAPI `DpapiProtectedSession` and synced via `user_encrypted_state`.
  - `SessionRestoreDto` and `preferences:conversation_organization_updated` include `pinned_conversation_ids` and `manually_unread_conversation_ids` (empty arrays when locked or unauthenticated).
  - Indefinite DND sentinel: when `AvailabilityStatus::Dnd` is enabled without an explicit `expires_at`, `push_user_settings.dnd_until` is projected as `9999-12-31T23:59:59Z` (`253_402_300_799` Unix epoch seconds) so background push senders can compare `dnd_until > now()`.
  - `push_muted_conversations` stores `(user_id, conversation_id, muted_until)` only: `Muted` and `MentionsOnly` upsert `muted_until = null`, timed mutes upsert `muted_until = <expiry>`, and restoring `All` with no active timed mute deletes the row.
