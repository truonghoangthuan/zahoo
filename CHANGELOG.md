# Changelog

All notable changes to Zahoo are documented here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

## [1.5.0] - 2026-12-23

### ✨ New
- **Inline iPhone `.mov` Videos**: Added `video/quicktime` inline media support in `zahoo-crypto`, attachment picker/classification, and a download fallback in `MediaViewer` when local video codecs are unavailable.
- **E2EE Cross-Device User-State Sync**: Syncs saved bookmarks, contact nicknames, archives, pins, manually-unread flags, alert modes, timed mutes, quick emojis, read watermarks, and privacy preferences end-to-end encrypted via `user_encrypted_state` (`0021`) with fail-closed rollback and tamper protection.
- **Opaque Push-Mute & DND Sync**: Projects muted, mentions-only, timed-mute, and DND states as opaque UUIDs/timestamps (`0022`) so desktop mutes silence upcoming Mobile PWA Web Push notifications without exposing plaintext.

### 💎 Improvements
- **Shared Crypto Workspace**: Extracted `src-tauri/src/crypto/` into `crates/zahoo-crypto` and added `crates/zahoo-crypto-wasm` with golden-vector parity tests to prepare for the Mobile PWA.
- **Locked-Session Hygiene**: Zeroizes and clears `synced_state_snapshot` in RAM on lock/locked-restore while preserving version rollback guards and restoring unsynced edits from DPAPI on unlock.

## [1.4.1] - 2026-12-22

### 💎 Improvements
- **Performance & Responsiveness**: Isolated typing and presence updates to prevent full-workspace re-renders, batched unread watermark counting, and streamlined sidebar lookups.
- **Reliability**: Preserved local session state during transient refresh failures, self-healed corrupted DPAPI sidecar files, and made outbox paste staging atomic.

### 🐞 Fixes
- **Security & Integrity**: Hardened Supabase RLS/RPCs (`0020`), pinned account identity keys on login/recovery, verified avatar and attachment image magic bytes fail-closed, bounded download/WIC RAM usage, and expanded SSRF IPv6 protections.
- **Realtime, Search & Phone Drop**: Fixed rapid room-switch disconnects, prevented message edits and spoilers from leaking into previews or search hits, deduplicated poll votes, guarded Phone Drop pairing overwrites, and fixed chat-switch/lock async races and timed-mute clearing.

## [1.4.0] - 2026-12-22

### ✨ New
- **Accent Color**: Choose from 6 curated accent colors right from the sidebar footer, applied across both the main workspace and Lock Screen.
- **What's New**: Post-update release highlights dialog sourced from `CHANGELOG.md`, also reopenable from Settings.
- **Bug Reporting**: Authenticated in-app Bug Report modal accessible from the titlebar and Settings.

## [1.3.0] - 2026-12-18

- ci: rename release workflow and installer artifacts to Zahoo (#275)
- feat(ui): Alabaster Ink UI refresh (#274)

## [1.2.0] - 2026-12-18

- feat(phone-drop): upgrade Phone Drop to a two-way 24-hour E2EE chat feed (`phone-drop-v2` AAD), lazy image fetch, server unpair, and a dedicated sidebar conversation
- docs(contracts): update Phone Drop IPC and Supabase two-way contracts

## [1.1.0] - 2026-12-17

- feat(phone-drop): add E2EE Phone Drop companion web app (`phone-drop-web/`) with QR pairing (#271)
- fix(icons): encode sub-256px ICO frames as `BITMAPINFOHEADER` DIBs (#270)

## [1.0.4] - 2026-12-17

- feat(ui): allow resizing the desktop window down to 440px width (#268)
- fix(ui): prevent portrait image clipping and zoom cropping in the media lightbox (#265)
- feat(notifications): strengthen Windows desktop alerts (#267)
- feat(ui): redesign the Zahoo app icon as a `Z!` monogram (#266)

## [1.0.3] - 2026-12-17

- feat(ui): unify modal focus trapping, topmost Escape stacking, backdrop positioning, and UI switch primitives (#263)
- feat(ui): add password visibility toggles and strength meter to security settings, clipboard copy confirmation, and Tab-completable autocomplete
- fix(ui): resolve Titlebar z-index collisions, outside-click dismissal on emoji/status popovers, light-mode contrast leaks, and narrow-window layout issues

## [1.0.2] - 2026-12-14

- fix(security): remediate audit findings across cryptography, RLS, session handling, UI, and hygiene

## [1.0.1] - 2026-12-11

- feat(ui): refine daily chat speed, Zahoo purple palette, typography, and chat controls
- feat(rebrand): rebrand Bloop to Zahoo (`Run\Zahoo --startup-minimized` with legacy migration), add activity leaderboard, profile card, and taskbar badge styles
- feat(chat): add E2EE conversation backgrounds, group change notices, collapsible sidebar, lightbox pan, and 100-char topic limit
- fix(chat,windows): prevent reply bubble overflow and open external links in the default browser

## [1.0.0] - 2026-12-09

- fix(chat,windows): deduplicate seen avatars, allow local IPC CSP, and fix taskbar unread badge

## [0.7.4] - 2026-12-04

- perf(app): improve conversation switching, startup, idle I/O, realtime sync, and media streaming
- feat(chat): add daily chat controls and everyday chat boosters

## [0.7.3] - 2026-12-02

- fix(chat): hydrate single-message polls, portal reaction picker, and style scrollbars

## [0.7.2] - 2026-12-02

- fix(app): move React hooks above early returns to prevent startup dark screen

## [0.7.1] - 2026-12-01

- fix(test): fix attachment preview test

## [0.7.0] - 2026-11-30

- feat(chat): add instant chat UX, rich conversation context, daily chat essentials, and multi-file attachment queue with inline paste thumbnails

## [0.6.2] - 2026-11-30

- fix(audit): remediate 15 security, correctness, and hygiene audit items

## [0.6.1] - 2026-11-28

- fix(chat): use distinct React keys for timeline and composer

## [0.6.0] - 2026-11-28

- feat(vault,security): expand vault messaging and desktop security suite
- fix(security,ui,perf): remediate 16 audit findings

## [0.5.0] - 2026-11-27

- feat(ui,security): Sealed Vault UX overhaul, E2EE reactions, notification privacy, system tray, and Quick Lock
- feat(chat): simplify chat header and timeline metadata

## [0.4.4] - 2026-11-26

- fix(chat): resolve media display, lightbox, clipboard paste, emoji picker, and composer scrollbar issues

## [0.4.3] - 2026-11-25

- perf: remediate performance, smoothness, and reliability findings

## [0.4.2] - 2026-11-23

- fix: show a clear keyboard focus ring on the Load earlier messages button (issue #232)

- fix: announce when earlier chat messages are loading to screen readers (issue #230)

- fix: give the composer attachment picker an explicit screen-reader label (issue #228)

- fix: give the composer’s Send button an explicit screen-reader label (issue #226)

- fix: give the composer’s Cancel reply button an explicit screen-reader label (issue #224)

- fix: announce whether the composer requires Ctrl or Command plus Enter to send (issue #222)

- fix: announce whether the composer emoji picker is open to screen readers (issue #220)

- fix: give the message composer textbox an explicit screen-reader label (issue #218)

- fix: make message history reachable for keyboard scrolling and screen-reader navigation (issue #216)

- fix: describe the new-message jump action to screen readers (issue #214)

- fix: name the full-screen image viewer's zoom and close controls for screen readers (issue #212)

- fix: give attachment copy and download buttons stable accessible names (issue #210)

- fix: describe the full-size image preview action to screen readers (issue #208)

- fix: show keyboard focus on the profile avatar (issue #206)

- fix: keep message notifications within narrow windows (issue #204)

- fix: identify the open conversation in the sidebar for screen readers (issue #202)

- fix: clarify that the group chat header button opens Group Settings (issue #200)

- fix: explicitly name the conversation header search and export buttons for screen readers (issue #198)

- fix: prevent redundant avatar announcements in the conversation header (issue #196)

- fix: explicitly label conversation search navigation and close buttons for screen readers (issue #194)

- fix: expose the dark theme toggle's on/off state to screen readers (issue #192)

- fix: give the sidebar unread filter a stable accessible name and expose its exact count (issue #190)

- fix: name the profile avatar action and describe its unread message count for screen readers (issue #188)

- fix: give the compact message spacing toggle a stable accessible name (issue #186)

- fix: keep Keyboard Shortcuts help readable in narrow windows (issue #184)

- fix: expose conversation message search as a named screen-reader landmark (issue #182)

- fix: announce Quick Switcher filter result counts to screen readers (issue #180)

- fix: announce pinned-message filter result counts to screen readers (issue #178)

- fix: show keyboard focus on conversation search buttons (issue #176)

- fix: disable conversation search arrows when there is no other match (issue #174)

- feat: add a keyboard-accessible close button to the Quick Switcher (issue #172)

- fix: distinguish an empty Quick Switcher from no search matches (issue #170)

- fix: show keyboard focus on the conversation search field (issue #168)

- fix: wrap long no-match queries in the Quick Switcher (issue #166)

- fix: wrap long no-match queries in the Pinned tab (issue #164)

- fix: keep Quick Switcher results scrollable in short windows (issue #162)

- fix: keep pinned-message actions readable alongside long display names (issue #160)

- fix: wrap long display names in the chat typing indicator (issue #158)

- fix: explain that conversation search only covers loaded messages (issue #156)

- fix: let keyboard users resize the conversation sidebar from its divider (issue #154)

- fix: keep Quick Switcher shortcuts from interrupting IME candidate selection (issue #152)

- fix: keep conversation search shortcuts from interrupting IME candidate selection (issue #150)

- fix: make Keyboard Shortcuts help scroll in short windows without hiding Close (issue #148)

- fix: make message notification dismissal a separate keyboard-accessible button (issue #146)

- fix: respect the system reduced-motion preference when scrolling the chat timeline (issue #144)
- fix: let Escape close conversation search while a search button has keyboard focus (issue #142)

- fix: reveal mute, mark unread, and pin actions when keyboard focus enters a sidebar conversation row (issue #140)

- fix: make Quick Switcher results work with Enter, Space, and completed clicks, and let Escape dismiss from a focused result (issue #138)

- fix: keep the pinned-message filter editable after unpinning leaves one message (issue #136)

- feat: clear an in-conversation search without closing the search bar (issue #133)

- feat: select or clear all matching contacts in the new group picker without changing selections outside the filter (issue #127)

- feat: add `Ctrl`/`Cmd` + `B` / `I` / `Shift+X` keyboard shortcuts to the message composer to toggle inline Markdown-style formatting (`**bold**`, `*italic*`, `~~strikethrough~~`) on the current text selection, matching the Google Docs/Word/Slack text-editor convention — the same three markers the message bubble already renders (issue #113) previously had no way to apply other than typing the literal asterisks/tildes by hand. With a selection, wraps it in the marker, or un-wraps it (toggle back off) if it's already wrapped by that exact marker; with no selection, inserts an empty marker pair with the caret left in between, ready to type. New pure `resolveComposerFormatShortcut`/`toggleInlineFormatMarker` helpers plus an `INLINE_FORMAT_MARKERS` constant; listed in the existing Keyboard Shortcuts help modal (issue #48). Client-side only, pure text manipulation in the composer's own textarea state — no new backend/IPC surface, no change to the message wire format (issue #125)

- feat: add a "Copy image" button for image chat attachments — a Copy icon next to the existing Download button (issue #119/#120) in both the attachment footer and the full-screen lightbox toolbar, copying the already-decrypted image straight to the OS clipboard via `navigator.clipboard.write` so a screenshot or photo shared in chat can be pasted directly into another app instead of being saved to disk and reopened there first. Image attachments only — video is unaffected, `<video controls>` has no equivalent clipboard concept. Re-fetches the already-decrypted attachment from the app's own `privatetalk-media://` cache, the same no-new-Tauri-IPC pattern the Download button already uses; MIME types the clipboard doesn't reliably accept directly (`image/webp`, `image/gif`, ...) are re-encoded to PNG via an offscreen canvas first, via a new pure `canCopyImageMimeTypeDirectly` helper. Best-effort — a denied clipboard permission or failed conversion is swallowed rather than surfacing a blocking error, since the image stays viewable/downloadable via the other controls either way. Client-side only, no new backend/IPC surface (issue #123)

- feat: add an app-wide text size preference — `Ctrl`/`Cmd` + `=`/`-` to zoom in/out and `Ctrl`/`Cmd` + `0` to reset, matching the ubiquitous browser page-zoom convention (there's nothing for a real browser zoom to act on inside a desktop webview shell, so the app claims the combo for its own text-size preference instead), plus a visible -/percentage/+ control in Profile Settings for anyone who doesn't know the shortcut. Every other size/density knob (message density, 24-hour clock, dark/light theme) was per-feature; this is the first way to scale the whole app up or down without reaching for OS-level display scaling. Implemented as a single root font-size percentage (`document.documentElement.style.fontSize`), so Tailwind's rem-based text/spacing utilities across the whole app scale together instead of needing a new size prop threaded through every component — 80%-150% range, 10-point steps, default 100%, persisted globally across restarts via the same `localStorage` convention as the theme preference (issue #56). New pure `clampAppZoomLevel`/`stepAppZoomLevel`/`loadAppZoomPreference`/`saveAppZoomPreference`/`resolveAppZoomShortcutAction` helpers; also hardened the existing image-lightbox zoom shortcut (issue #117) to ignore its bare `+`/`-`/`0` keys while Ctrl/Cmd is held, so the two features' key conventions can never double-fire together. Client-side only, no new backend/IPC surface (issue #121)

- feat: add a download button for image/video chat attachments — a small Download icon next to the file name/size footer shown under every attachment bubble, and another in the top bar of the full-screen image lightbox (issue #27/#117/#118), so an attachment can be saved to the local filesystem for offline use instead of only ever being re-viewable inside the app's inline player/lightbox or whatever a browser right-click context menu happens to allow. Re-fetches the already-decrypted attachment from the app's own `privatetalk-media://` cache — the same URL already backing the inline `<img>`/`<video>` — and hands the bytes to the browser's native "save as" flow via a short-lived Blob URL, the same no-Tauri-IPC, no-filesystem-access pattern the existing "Export conversation" `.txt` action (issue #106) already uses. New pure `sanitizeAttachmentDownloadFilename`/`triggerBlobDownload` helpers; the file name is sanitized (directory components and filesystem-unsafe characters stripped) before being offered as a save target, since it comes from an attacker-controlled decrypted envelope. Client-side only, no new backend/IPC surface (issue #119)

- feat: add zoom controls to the full-screen image attachment lightbox — zoom-in/zoom-out buttons plus a percentage reset control (100%-400% range), `+`/`-`/`0` keyboard shortcuts, mouse-wheel/trackpad scroll-to-zoom, and double-click to toggle between fit size and 2x, matching the Google Photos/Preview image-viewer convention instead of the lightbox only ever rendering the image at a single fixed fit-to-viewport size with no way to inspect fine detail (small text, a QR code, etc.). Zoom always resets to 100% the next time the lightbox is reopened. New pure `clampLightboxZoom`/`stepLightboxZoom`/`zoomFromWheelDelta`/`toggleDoubleClickZoom` helpers. Client-side only, over the already-decrypted/already-loaded image — no new backend/IPC surface (issue #117)

- feat: add a "Load earlier messages" affordance to the top of the message timeline — opening a conversation previously only ever fetched its most recent 50 messages with no way to see anything older, even though the existing `message_list` IPC command already supports an optional `before` cursor for pagination the frontend never called with one. Shown once the initially-loaded page comes back exactly as full as requested (suggesting more history may exist); clicking it re-fetches the next-older page and prepends it, preserving the viewer's current scroll position (no scroll jump) via a scrollHeight-delta offset, and hides itself once a short page confirms the start of history has been reached. New pure `hasMoreOlderMessages`/`mergeOlderMessages` helpers. Client-side only — reuses the existing `message_list` IPC command's already-defined `before` cursor, no new backend/IPC surface (issue #115)

- feat: render lightweight Markdown-style inline text formatting in message bubbles — `**bold**`, `*italic*`, `~~strikethrough~~`, and `` `inline code` ``, matching the Slack/Discord/WhatsApp composer convention, instead of markers always rendering as flat literal asterisks/tildes/backticks. Composes with the existing URL auto-linking (issue #39) and in-conversation search highlighting (issue #65) rather than conflicting with either. New pure `splitMessageTextIntoFormatSegments` helper; no `dangerouslySetInnerHTML`. Purely a display treatment over already-decrypted/already-loaded text — raw markers are untouched in storage, the conversation .txt export (issue #106), and the reply-preview snippet. Client-side only, no new backend/IPC surface (issue #113)

- feat: add a compact/comfortable message density toggle to the chat header — a new icon button (next to the existing search icon) switches the message timeline between the app's original "comfortable" bubble padding/spacing and a tighter "compact" layout, Slack/Discord-style, so more conversation history fits on screen at once without resizing the window. Doesn't change the existing 2-minute same-sender grouping logic, only how far apart grouped/ungrouped bubbles render. Persists across restarts via the same global `localStorage` convention as the dark/light theme and 24-hour clock preferences. New pure `loadMessageDensityPreference`/`saveMessageDensityPreference`/`getMessageDensityClasses` helpers. Client-side only, no new backend/IPC surface (issue #111)

## [0.4.0] - 2026-11-20

- feat: add a "Use 24-hour clock" toggle to Profile Settings — a Preferences switch persisted across restarts via the same global `localStorage` convention as the dark/light theme preference (issue #56) — so message bubble timestamps (short `HH:MM` label and the full hover tooltip) and the plain-text conversation export (issue #106) can render in 24-hour time instead of always deferring to the browser locale's 12-hour AM/PM default, with no way to switch without changing OS-wide locale settings. New pure `loadClockFormatPreference`/`saveClockFormatPreference` helpers; `formatMessageTimestamp`/`formatFullMessageTimestamp`/`buildConversationExportText` gained an optional `use24Hour` parameter (default `false`, preserving prior behavior). Client-side only — a formatting preference over already-rendered/already-loaded timestamp data, no new backend/IPC surface (issue #108)

- feat: add an "Export conversation" action (download icon next to the existing search icon in the chat header) that saves the currently-loaded message history to a local `.txt` file — `[<full date/time>] <sender>: <text>` per line, matching the Slack/WhatsApp/Telegram "export chat" convention instead of a conversation only ever being viewable while scrolled into view in the timeline. Respects the same fail-closed placeholders the timeline already shows instead of ever writing raw ciphertext to disk: a removed message exports as "Message removed" and a signature-verification failure exports as "Unverified message"; an attachment is noted by file name only, never embedded. New pure `buildConversationExportText`/`buildConversationExportFilename` helpers plus a `downloadTextFile` Blob-URL trigger. Client-side only, formatting already-decrypted/already-loaded message data via the browser's native download — no new backend/IPC surface (issue #106)

- feat: add a composer toggle to send with `Ctrl+Enter`/`Cmd+Enter` instead of a bare `Enter` — a small "return key" icon next to the paperclip button cycles between the app's long-standing `Enter`-to-send default (`Shift+Enter` for a newline) and Slack's "Send messages with ⌘+Return instead" convention, where `Enter` (with or without Shift) always inserts a newline and only `Ctrl`/`Cmd`+`Enter` sends — for anyone writing multi-line drafts who keeps hitting send by accident. Preference persists across restarts via the same global `localStorage` convention as the dark/light theme preference. New pure `shouldSubmitComposerOnEnterKeyPress`/`loadComposerSendShortcutPreference`/`saveComposerSendShortcutPreference` helpers. Client-side only, no new backend/IPC surface (issue #104)

- feat: highlight a received message that "@mentions" the current user — a tinted amber bubble border/background plus a small "Mentioned you" tag next to its timestamp, matching the Slack/Discord "you were mentioned" convention, instead of a mention rendering identically to every other message in a busy group chat. New pure `messageMentionsUser` helper matching the same `@username` token shape the composer's own mention autocomplete (issue #88) already produces; never applied to the viewer's own sent messages. Client-side only, against already-decrypted/already-loaded message text — no new backend/IPC surface, no server-side mention parsing or notification routing (issue #102)

- feat: add `Alt+Shift+ArrowDown` / `Alt+Shift+ArrowUp` to jump straight to the next/previous conversation considered unread (real server-tracked unread count OR the client-side manually-marked-unread flag from issue #86) — mirroring the Gmail/Outlook "go to next unread" convention, instead of the existing `Alt+ArrowDown`/`Up` (issue #70) stepping through every conversation one at a time regardless of read state, or having to scan the sidebar by eye for the next unread badge. Wraps around at either end; does nothing when nothing is unread. New pure `getUnreadConversationJumpDirection`/`getUnreadForDisplayConversationIds`/`getNextUnreadConversationId` helpers; listed in the keyboard shortcuts help modal. Client-side only, filtering already-loaded conversation data (issue #100)

- feat: press the Up Arrow key while the message composer is empty to jump straight into editing your own most recently sent message — matching the Discord/Slack/Twitter convention — instead of requiring a hover + click on a bubble that may have scrolled out of view. Scrolls/highlights the target message into view (reusing the existing jump-to-message behavior) and opens it in its inline edit mode automatically. Suppressed while the "@mention" autocomplete dropdown is open, since it already claims Up/Down for its own candidate navigation. New pure `findLastEditableOwnMessageId`/`shouldTriggerEditLastMessage` helpers; listed in the keyboard shortcuts help modal. Client-side only, reuses the existing `message_edit` IPC call already wired to the pencil-icon edit flow (issue #98)

- feat: add a "Mark all as read" button to the sidebar's conversation filter row — a double-check icon next to the existing "Unread only" toggle, disabled when nothing is unread, matching the Gmail/Slack convention. Clears every conversation's real server-tracked unread count via the same `message_list` + `message_mark_seen` IPC calls already used when opening a single conversation, and clears the purely client-side manually-marked-unread flag (issue #86) on every conversation that has one. New pure `getUnreadConversationIds` helper. Client-side only, no new backend surface (issue #96)

- feat: let the conversation sidebar be resized by dragging a new handle on its right edge (220px-480px, clamped), instead of it being stuck at a fixed 280px width - useful for seeing longer conversation titles/previews in full. Width persists across restarts via the same `localStorage` convention as the theme/mute/pin preferences. New pure `clampSidebarWidth`/`loadSidebarWidth`/`saveSidebarWidth` helpers. Client-side only (issue #94)

- feat: add a `Ctrl+K`/`Cmd+K` quick switcher — a centered command-palette overlay with a live-filtered text input (same title/preview substring match and pinned-first order the sidebar filter already uses), Up/Down to move the highlighted row, Enter or click to jump straight there, Escape to dismiss — matching the Slack/Linear/VS Code convention instead of switching conversations only being reachable by clicking the sidebar, focusing its filter box with `/`, or stepping one at a time with Alt+Up/Down. New pure `shouldOpenQuickSwitcher`/`buildQuickSwitcherResults` helpers and `QuickSwitcherModal` component; listed in the keyboard shortcuts help modal. Client-side only, filtering already-loaded conversation data (issue #92)

- feat: show a plain "scroll to bottom" floating button whenever the conversation timeline is scrolled away from the bottom, not just once new messages arrive — reading history with nothing new since previously left no quick way back down except manually dragging the scrollbar. Stays hidden whenever the existing "N new messages" jump-to-latest pill is already showing its own affordance, via a new pure `shouldShowScrollToBottomButton` helper. Client-side only, built on the existing scroll-position tracking used by the auto-scroll-follow behavior (issue #90)
- feat: add "@mention" autocomplete to the message composer in group conversations — typing `@` opens a live dropdown of the group's members filtered by username/display name (Arrow keys + Enter, or click, to pick one), which inserts `@username ` at the caret, matching the Slack/Discord/Telegram convention instead of mentions only being typeable blind from memory. Dismisses on Escape or an outside click, same as the existing emoji picker popover. New pure `detectMentionQuery`/`filterMentionCandidates`/`applyMentionSelection` helpers. Client-side text composition only — no new backend/IPC surface, no server-side mention parsing or notification routing (issue #88)
- feat: let a conversation be manually marked unread again — a small circle toggle next to the sidebar's existing mute/pin icons (visible on hover, shown only once a conversation has zero real unread messages) flags it with a dot badge, Gmail/Outlook "mark as unread" style, until it's opened again (which clears the flag the same way actually reading it would). Counts toward the existing "Unread only" filter (issue #76) and its badge count. New pure `toggleManuallyUnreadConversationId`/`loadManuallyUnreadConversationIds`/`saveManuallyUnreadConversationIds`/`isConversationUnreadForDisplay` helpers, persisted per-user via the same `localStorage` convention as the existing muted/pinned conversation sets. Client-side only (issue #86)
- feat: show an unsent draft as the sidebar conversation preview ("Draft: ...", amber text) instead of the stale latest-message preview, Telegram/WhatsApp-style, so a conversation left mid-compose is easy to spot again instead of looking unchanged. A live typing indicator still takes priority over the draft line. New pure `buildConversationPreviewLabel` helper, reusing the existing per-conversation `drafts` state already used to restore composer text. Client-side only (issue #84)
- feat: show a dismissible in-app toast (sender, short preview, resolved conversation title) when a message arrives in a conversation other than the one currently open — click it to jump straight there, or let it auto-dismiss after 6s. Respects the existing muted-conversations preference and the message's fail-closed verification status (never previews a removed/unverified message), and renders inside the app's existing focus-loss privacy-blur container so nothing leaks while the window is unfocused. New pure `shouldShowMessageNotificationToast`/`buildMessageNotificationPreview`/`appendMessageToast`/`dismissMessageToast` helpers; new `MessageToastStack` component. Client-side only, driven by the already-arriving realtime message upsert event — no new backend/IPC surface (issue #82)
- feat: add a show/hide toggle (eye icon) to the auth screen's password field — click to reveal the typed characters as plain text, or mask them again, matching the Chrome/1Password convention instead of the field only ever rendering as bullets. New pure `resolvePasswordInputType`/`getPasswordVisibilityToggleLabel` helpers. Client-side UI state only — doesn't touch the split-credential auth derivation, so the server still never sees the raw password either way (issue #80)
- feat: focus the sidebar's "Filter conversations..." box with a bare `/` keypress, matching the Slack/Linear/GitHub "jump to search" convention instead of it only being reachable by clicking in. Suppressed the same way the existing `?` shortcuts-help shortcut is while typing in an editable field, via a new pure `shouldFocusConversationFilter` helper; listed in the keyboard shortcuts help modal. Client-side only (issue #78)

- feat: add an "Unread only" toggle to the sidebar's conversation filter row — a pill button (mail icon, badge shows the total unread-conversation count) that, when active, hides every conversation with zero unread messages, mirroring the Gmail/Slack "unreads only" convention. Combines with the existing text filter and pinned-sort order rather than replacing them, via a new pure `filterUnreadOnlyConversations` helper. Client-side only, filtering already-loaded conversation data (issue #76)
- feat: add a password strength meter to the registration form's password field — a 4-segment bar (red/amber/indigo/green) plus a Weak/Fair/Good/Strong label, shown only in "Create Account" mode once something is typed, via a new pure `assessPasswordStrength` helper scoring length milestones and character-class variety. Purely client-side guidance; doesn't relax the existing 8-char minimum validation or touch the split-credential auth derivation — the server still never receives the raw password either way (issue #74)
- feat: add a search/filter box above the group drawer's contact lists (the "New Group Chat" picker's "Select Contacts" list, and "Group Settings" > "Add Contacts") once there are more than 5 contacts to scan — case-insensitive substring match against display name or `@username` via a new pure `filterContacts` helper, same filter convention as the sidebar's existing conversation filter and the Pinned-messages subtab filter, so a large contact list no longer has to be scrolled by eye to find one person. Client-side only, filtering already-loaded contact data (issue #72)
- feat: switch between conversations in the sidebar with `Alt + ArrowDown` / `Alt + ArrowUp` — steps to the next/previous conversation in the sidebar's current (pinned-first) order, wrapping around at either end, matching the Slack/Discord channel-switch convention instead of the list only being reachable by clicking. New pure `getAdjacentConversationId`/`getConversationSwitchDirection` helpers; documented in the keyboard shortcuts help modal. Client-side only (issue #70)
- feat: add a filter/search box to the Pinned subtab, shown once a conversation has more than one pinned message — case-insensitive substring match against the pinned message's text and sender display name via a new pure `filterPinnedMessages` helper, mirroring the sidebar's existing conversation filter convention. Client-side only, filtering already-loaded pinned-message data (issue #68)
- feat: highlight the matched substring inline (via `<mark>`) wherever an active in-conversation search query occurs in message text, in addition to the existing jump-to + ring-highlight on the active match's bubble — matching the Chrome/Firefox/Slack in-page-find convention, so a match inside a long message is easy to spot instead of only the whole bubble being called out. New pure `splitTextForSearchHighlight` helper; combined with the existing URL auto-link splitting so highlighting and clickable links coexist. Client-side only, against already-decrypted/already-loaded message text (issue #65)
- feat: mute a conversation to stop it inflating the global unread badge/title — a new bell icon next to the sidebar's existing pin icon toggles a per-user, locally persisted muted set via new pure `toggleMutedConversationId`/`sumUnreadExcludingMuted` helpers (same `localStorage` convention as pinned conversations). A muted chat keeps its own unread count once opened, but that count no longer feeds the nav-rail total or the window/document title's `(N) Bloop` prefix (issue #42); its sidebar badge renders gray instead of accent-colored, with a bell-off icon next to the title so it stays discoverable. Client-side only — desktop OS notification suppression is a separate, Rust-owned concern and out of scope (issue #63)
- feat: open the in-conversation message search bar with `Ctrl+F` (`Cmd+F` on macOS) — a new pure `shouldOpenConversationSearch` helper, matching the browser/Slack/Discord "find" convention instead of the search bar only being reachable via the chat header's small search icon. Active regardless of focus (no suppression while typing, since the modifier means the browser wouldn't type an "f" into the field anyway), and only fires while a conversation is selected. Client-side only (issue #61)
- feat: float recently-used emoji to the front of the composer's quick emoji picker — tracking usage via new pure `recordRecentEmoji`/`buildEmojiPickerOrder` helpers and persisting the list via `localStorage` (same global convention as the dark/light theme preference), so the emoji someone actually reaches for are one glance away instead of scattered through the fixed 16-emoji grid. Client-side only (issue #58)
- fix: persist the dark/light theme preference across app restarts — toggling the Sun/Moon button in the nav rail previously reset to dark every time the app reopened (hardcoded `useState(true)`); now saved via new pure `loadThemePreference`/`saveThemePreference` helpers (same `localStorage` convention as pinned conversations), falling back to the OS `prefers-color-scheme` on first-ever launch instead of always defaulting to dark. Stored globally rather than per-user since the theme also applies to the unauthenticated login screen. Client-side only (issue #56)
- feat: pin a conversation to the top of the sidebar — a pin icon on hover (filled and always visible once pinned) toggles a per-user, locally persisted pinned set via new pure `togglePinnedConversationId`/`sortConversationsForSidebar` helpers; pinned conversations float to the top while the relative order of everyone else is preserved. Client-side only, distinct from the existing per-message pin feature (issue #53)
- docs: finish Private Talk to Bloop rename across the remaining plain-text/metadata mentions — governance docs (`.specify/memory/constitution.md`), feature specs (`specs/001..004`), bug reports (`.specify/bugs/*`), `Cargo.toml` description/authors, the capabilities description, a Rust panic message string, and a SQL schema comment. Internal Rust/Tauri identifiers (crate name, bundle identifier, DPAPI session folder, custom media protocol scheme, `PRIVATE_TALK_*` env vars) and `.github/workflows/release.yml` intentionally left unchanged — no local cargo/rustc to compile-verify Rust changes, and no `workflow` OAuth scope to modify the release workflow (#52)
- feat: add a quick emoji picker to the message composer — a new emoji button opens a popover with a curated set of common reaction emoji; clicking one inserts it at the current caret position (via a new pure `insertTextAtCursor` helper, not just appended to the end), and Escape closes the popover ahead of the existing cancel-reply/clear-attachment Escape behavior. Client-side only (issue #50)
- feat: add a keyboard shortcuts help modal — opened via a new NavRail button or the conventional `?` key (suppressed while typing in an input/textarea/select or contenteditable field, via a new pure `shouldOpenShortcutsHelp` helper), listing the composer/timeline/search shortcuts (Enter to send/save, Shift+Enter for a newline, Escape to cancel, Up/Down/Enter to step search matches) that were previously only discoverable by accident, matching the Slack/Discord/Linear convention. Client-side only (issue #48)
- feat: show a network connectivity banner — a persistent "You're offline" warning while `navigator.onLine` is false (sends/realtime silently stop working otherwise with no explanation), and a brief auto-dismissing "Back online — you were offline for \<duration\>" confirmation on reconnect, via a new pure `formatOfflineDuration` helper. Client-side only (issue #46)
- feat: show the full weekday/date/time (e.g. `Thursday, November 20, 2025 at 2:32:45 PM`) as a native hover tooltip on message bubble timestamps — including the verification-failed and removed-message timestamp lines — so the exact second and full date are available on demand without adding always-visible chrome to the compact `HH:MM`/"Yesterday" label. Client-side only, pure `formatFullMessageTimestamp` helper (issue #44)
- feat: reflect the total unread message count in the window/document title (e.g. `(3) Bloop`, reverting to plain `Bloop` once everything is read) via a new pure `computeDocumentTitle` helper, so there's a way to tell at a glance whether anything new has arrived while the app is minimized, behind other windows, or just unfocused — matching the Slack/Discord/Gmail tab-title convention. Client-side only (issue #42)

- feat: auto-link `http(s)://` URLs inside message text as real, clickable anchors (underlined, opens in a new tab, `rel="noopener noreferrer"`) instead of rendering them as inert plain text — trailing sentence punctuation and wrapping parens are kept out of the link. Client-side only, pure-function text segmentation (`splitMessageTextIntoLinkSegments`), no `dangerouslySetInnerHTML` (issue #39)
- feat: show an inline "New messages" divider in the timeline, anchored above the first message that was unread when the conversation was opened (Slack/Discord-style), so the viewer knows exactly where to start reading instead of only seeing a sidebar unread badge. Client-side only, snapshotting `unread_count` before it's reset by marking messages seen (issue #37)
- fix: message editing now uses an auto-growing textarea (Shift+Enter for a newline, Enter to save) instead of a single-line text input, so multi-line messages can actually be edited without losing their line breaks (issue #35)
- feat: add in-conversation message search — a search icon in the chat header opens an inline bar that filters the currently-loaded message history by text, shows an `N of M` match counter, and steps through matches with the up/down buttons or Enter/Shift+Enter/Arrow keys, jumping to and highlighting each one the same way "jump to pinned message" already does. Client-side only, matching against already-loaded messages — no new backend search endpoint (issue #33)
- feat: the composer is now a drag-and-drop target for attachments — dragging a file from the OS file explorer over it shows a dashed-border highlight, and dropping it stages the file exactly like the paperclip picker (same MIME/size validation, now shared via a new `validateAttachmentFile` helper instead of being duplicated) (issue #31)
- feat: the staged attachment chip in the composer now shows a real thumbnail for images (generated client-side, never touching Tauri IPC) and a generic file/video icon badge otherwise, instead of just a bare filename — makes it easier to confirm the right file is about to be sent before it's encrypted (issue #29)
- feat: clicking an image attachment now opens a full-screen lightbox (Escape, close button, or backdrop click to dismiss) so the full, uncropped image can be viewed instead of the cropped `max-h-72` inline thumbnail; videos are unchanged since `<video controls>` already has native fullscreen (issue #27)
- feat: pressing Escape now also cancels an in-progress message edit, or dismisses a pending "Confirm remove" prompt, without needing the mouse — same convention as the composer's reply/attachment Escape handling (issue #25)
- feat: pressing Escape in the composer now cancels an active reply (or clears a staged attachment if no reply is active) without needing the mouse, matching Slack/Discord/Telegram conventions (issue #22)
- chore: add a dev-only Playwright screenshot harness (`harness.html`, `scripts/harness-main.tsx`, `scripts/screenshot-component.mjs` — `npm run screenshot`) for capturing before/after PNGs of a single component in isolation, to attach visual diffs to PRs. Not part of the shipped app build.
- fix: stop composer draft text from leaking between conversations when switching without sending; unsent drafts are now kept per-conversation and restored on return
- feat: show date context ("Yesterday", "Nov 18", or "Nov 18, 2025") ahead of the time on message bubbles once a message wasn't sent earlier today, so scrolling into older history no longer shows a bare, date-less `HH:MM` (issue #18)
- feat: show a soft character counter under the composer once a draft gets long (amber past 80% of a 4,000-char guidance limit, red past it), purely informational — sending is never blocked since no server-side text length cap is enforced (issue #20)
- test: add a frontend e2e suite (Playwright + `@tauri-apps/api` mocked via a Vite alias, `npm run test:e2e`) covering login/register, conversation switching, message send, and per-conversation draft persistence against the real `App.tsx`/component tree. No Rust toolchain was available to drive the actual compiled Tauri app, so this exercises the frontend only.

## [0.3.0] - 2026-11-20
- feat: add one-click copy-to-clipboard for message text on hover
- feat: rename app/installation display name from "Private Talk" to "Bloop" (issue #11) — product name, window/taskbar title, installer name, in-app UI text, README, and package.json updated. Internal Rust/Tauri implementation details (DPAPI session-storage folder, bundle identifier, crate name, crypto domain-separation strings, custom media protocol scheme) intentionally left as "PrivateTalk"/"privatetalk" for a follow-up once Rust changes can be compile-verified in this environment.
- feat: add a conversation filter/search box to the sidebar, matching against the resolved chat title and latest message preview
- feat: stop yanking the timeline to the bottom on new messages while scrolled up reading history; show a "N new messages" jump-to-latest button instead

## [0.2.1] - baseline
Baseline at the time autonomous development tracking began. See git history
(`git log`) for everything prior to this file's introduction.
