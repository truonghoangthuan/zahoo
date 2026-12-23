# Zahoo Mobile PWA — Design Specification

**Date:** 2026-12-23  
**Status:** Approved  
**Target Platforms:** iOS (Safari / Home-Screen PWA, iOS 16.4+), Android (Chrome / Chromium PWA), plus wide-screen responsive web (`>= 720px` for iPads and desktop browsers)  
**Hosting Target:** Cloudflare Pages (static bundle + HTTP security headers) + existing Supabase project  
**Coordinated Desktop Scope:** Windows Tauri desktop receives targeted updates for shared `zahoo-crypto` crate, E2EE cross-device preference/bookmark sync, `push_muted_conversations` sync, and inline `video/quicktime` (`.mov`) support.

---

## 1. Intent & Why

Zahoo is currently a Windows-only end-to-end encrypted (E2EE) desktop chat application built with Tauri v2, React 19, and a Rust core backed by Supabase. Users away from their Windows desktop cannot check messages or participate in chats on their phones beyond the limited 24-hour Phone Drop companion.

The user wants a mobile version of Zahoo to check messages and chat on **iPhone and Android** with **full parity across desktop chat features**, adapted for mobile screen sizes and touch ergonomics, **without requiring macOS, Xcode, or Apple Developer signing**, while also expanding cleanly to a full two-pane layout on iPads/desktop browsers, syncing bookmarks/nicknames/mutes across devices with E2EE, and playing iPhone `.mov` camera videos inline across mobile and desktop.

Delivering Zahoo Mobile as an **installable HTTPS Progressive Web App (PWA)** solves cross-platform distribution immediately from a Windows development workflow, while compiling Zahoo's existing pure-Rust cryptography (`src-tauri/src/crypto/`) to WebAssembly preserves 100% protocol compatibility and eliminates cryptographic re-implementation drift.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Cross-platform phone access without Apple signing:** Works on both iPhone (Safari -> Add to Home Screen) and Android (Chrome Install / Add to Home Screen), never expires, requires no Mac or Apple Developer account.
- **Full desktop chat feature parity up front:** Every chat, group, contact, media, security, and customization feature available in desktop Zahoo works on the PWA (with Windows-only OS controls mapped to web equivalents).
- **Zero-drift E2EE interoperability:** Mobile and desktop sign into the exact same accounts on the existing Supabase backend and exchange verified E2EE messages, attachments (including inline iPhone `.mov` videos), reactions, polls, pins, replies, disappearing timers, and group epoch key rotations seamlessly.
- **E2EE cross-device state sync:** Saved bookmarks, contact nicknames, archived chats, pinned conversations, alert modes/mutes, timed mutes, quick emojis, and unread markers sync end-to-end encrypted between desktop and mobile (and muting on desktop silences phone Web Push).
- **Stay-signed-in convenience with strong browser-scoped security:** Tapping the Home-Screen icon opens directly into chats via a browser-protected cached session, with opt-in idle lock, manual lock, and background privacy blur.
- **Real background push notifications:** Android and Home-Screen iOS receive push notifications when the app is closed or the phone is locked, honoring mutes, timed mutes, and DND without exposing message plaintext to any server.
- **Adaptive mobile & wide-screen UX:** Native-feeling mobile navigation (`< 720px`: bottom tabs `Chats`, `Contacts`, `Saved`, `Me` + full-screen push Chat View + long-press bottom action sheets) AND full two-pane desktop layout on wide screens (`>= 720px` for iPads and desktop browsers).

### Non-Goals
- Native iOS (`.ipa` / TestFlight / App Store) or native Android (`.apk` / Play Store) binaries.
- Windows-specific OS integrations in the browser (system tray, Windows taskbar icon overlays, HKCU `Run` startup, NSIS desktop updater).
- Phone Drop pairing UI inside the mobile PWA (on a phone, the user is already inside Zahoo directly).
- Server-side decrypted push previews (sender name, group title, or message body in push payloads).

### Anti-Goals (Failure Conditions Even If Features Work)
- **Desktop security regression:** Importing Supabase clients, crypto keys, or session tokens into the Windows Tauri desktop WebView bundle. Desktop's zero-JS-keys / zero-Supabase-in-WebView invariant MUST remain strictly intact.
- **Crypto drift or JS re-implementation:** Rewriting ChaCha20-Poly1305, X25519, Ed25519, Argon2id, or envelope verification in hand-rolled JavaScript.
- **Fail-open decryption:** Displaying unverified, tampered, or cross-conversation reply payloads instead of failing closed (`VerificationFailed`).
- **Plaintext leakage:** Writing private keys, access/refresh tokens, or decrypted message/attachment/bookmark/nickname plaintexts into `localStorage`, browser HTTP Cache Storage, Service Worker caches, console logs, Supabase plaintext columns, or Web Push payloads.

---

## 3. Constitution Amendment & Security Architecture

### 3.1 Required Constitution Amendment (`.specify/memory/constitution.md` v1.0.0 -> v1.1.0)
Zahoo's Constitution v1.0.0 scopes Principle III strictly to Windows DPAPI and forbids browser-side crypto/tokens. Supporting a mobile/web PWA requires a **MINOR** Constitution amendment (v1.1.0) ratified before implementation that:
1. Preserves Principles I, II, IV, V unchanged across all clients (Security-First, Mandatory E2EE, Zero-Leakage & Fail-Closed, Test-First Negative Security Gates).
2. Scopes Principle III's Windows DPAPI and zero-JS-keys rules explicitly to the **Windows Desktop client** without weakening them.
3. Adds a dedicated **Web / Mobile PWA Security Boundary** subsection codifying the browser-sandboxed threat model and mandatory mitigations below.

### 3.2 Web Worker Cryptographic Isolation `[Agent Call]`
- All cryptography (`zahoo-crypto` compiled to `wasm32-unknown-unknown`), identity private keys (`X25519`, `Ed25519`), conversation epoch keys, and Supabase access/refresh tokens MUST live exclusively inside a **dedicated Web Worker** (`pwa-worker`), never in main-thread React state, `window` globals, `localStorage`, or `sessionStorage`.
- The main React thread communicates with the Worker over a structured `MessageChannel` / `postMessage` RPC implementing the platform-agnostic `ZahooClient` interface, receiving only DTOs (`MessageDto`, `ConversationDto`, etc.) and ephemeral in-memory media bytes/URLs strictly for rendering.
- All key buffers inside WASM use `Zeroizing` / `ZeroizeOnDrop` (matching desktop). On manual lock, idle lock, or logout, the Worker zeroes in-memory keys and drops unlocked session state immediately.

### 3.3 Stay-Signed-In Session Storage & Idle Lock
- **Storage medium:** Origin-isolated **IndexedDB** (`zahoo-pwa-vault`) with two object stores:
  1. `wrapping_keys`: holds a single WebCrypto `CryptoKey` (`AES-GCM`, 256-bit) generated with **`extractable: false`** (`subtle.generateKey(..., false, ["encrypt", "decrypt"])`). The browser stores this key handle opaquely in IndexedDB; raw key bytes cannot be exported via JS APIs.
  2. `sealed_records`: holds `AES-256-GCM` ciphertext blobs (fresh 96-bit IV + AAD bound to record type & schema version) for:
     - Sealed session blob (user profile, identity keypair, wrapped auth/refresh tokens, cached conversation epoch keys, synced/local preferences, bookmarks, outbox queue, lock state flag, `last_active_at` timestamp).
     - *Threat model note (documented in Constitution v1.1.0):* IndexedDB + non-extractable `CryptoKey` prevents casual inspection and plaintext disk dumps, but depends on HTTPS origin isolation and strict CSP against XSS.
- **Idle Lock Default & Accounting `[Agent Call]`:**
  - Unlike desktop (which defaults to 15 min), the PWA defaults `idleLockMinutes` to **`0` (Off, opt-in)** so tapping the Home-Screen icon opens directly into chats as the user requested.
  - When the user explicitly enables idle lock (`idleLockMinutes > 0`), the Worker persists `last_active_at` on user activity and checks elapsed wall-clock time on boot/resume (`visibilitychange` / cold start) as well as during foreground sessions — so closed/background time counts toward locking once opted in.
- **Lock behavior:** Manual Lock or Idle Lock marks `is_locked = true` in IndexedDB, zeroes decrypted private keys and epoch keys from Worker RAM, stops decrypting incoming messages, revokes all active media `blob:` URLs, and transitions the UI to `LockScreen`. Unlocking requires the Zahoo password, re-running Argon2id (`m=64 MiB, t=3, p=4`) inside the Worker (~1–3s on modern phones with a progress indicator) to verify and re-hydrate RAM.
- **Logout:** Deletes all IndexedDB records (including the non-extractable wrapping key), unsubscribes Web Push on browser and server, clears in-memory caches, revokes all `blob:` URLs, and terminates/restarts the Worker.

### 3.4 Media Decryption, iPhone `.mov`/`.heic` & Memory Safety
- **Browser media delivery:** The Worker downloads encrypted media from Supabase Storage, verifies SHA-256 + AEAD tag + Ed25519 signature inside WASM (fail closed on any mismatch), and transfers decrypted bytes to a main-thread `BrowserMediaCache` that creates short-lived `URL.createObjectURL(blob)` references. Decrypted media MUST NEVER enter Service Worker Cache Storage, `localStorage`, or unencrypted IndexedDB.
- **Mobile RAM Cap `[Agent Call]`:** Desktop's `DecryptedMediaCache` caps at 64 entries / 150 MiB. On mobile viewports/devices, `BrowserMediaCache` caps at **32 entries / 48 MiB** LRU (wider desktop browsers can use up to 64 entries / 100 MiB) and calls `URL.revokeObjectURL()` immediately on eviction, conversation unmount for large videos, lock, or logout. Files > 15 MB on mobile avoid concurrent in-RAM preloading.
- **Inline iPhone `.mov` (`video/quicktime`) & `.heic` Photos (User Decision: Inline `.mov` Support Across Mobile & Desktop):**
  - Extend `zahoo-crypto`'s `is_inline_media_mime` allowlist to include `video/quicktime` alongside `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `video/mp4`, `video/webm`.
  - Ship a coordinated Windows desktop release containing the updated `zahoo-crypto` allowlist and WebView2 `<video>` playback fallback (with downloadable fallback if a codec such as HEVC is unsupported on a given Windows machine) **before** the PWA enables sending inline `video/quicktime` metadata (`width`/`height`/`is_spoiler`), preventing older desktop clients from failing closed with `VerificationFailed`.
  - For `.heic` / `.heif` photos picked on iOS, use `<input accept="image/*,video/*">` (iOS Safari automatically transcodes HEIC photos to JPEG when selected from Photo Library) and fall back to sending raw `.heic` as a regular non-inline file attachment if picked via the generic Files app.

### 3.5 Privacy Shield (Focus-Loss / Background Blur)
- Preserve full-viewport blur on `visibilitychange` (`document.hidden`), `window.blur`, and `pagehide` across both authenticated and unauthenticated screens. Re-clear blur on `focus` / `visibilitychange` (`!document.hidden`).

### 3.6 Strict HTTP Security Headers (Cloudflare Pages `_headers`)
Served on every response from Cloudflare Pages:
- `Content-Security-Policy`: `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' https://<supabase-project>.supabase.co wss://<supabase-project>.supabase.co; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'`
- `X-Frame-Options: DENY`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`
- `Permissions-Policy: geolocation=(), microphone=(), camera=(self), payment=()`
- `Strict-Transport-Security: max-age=31536000; includeSubDomains`
- `/sw.js` served with `Cache-Control: no-cache`.

---

## 4. Architecture & Repository Structure

### 4.1 Workspace & Build-Time Boundary `[Agent Call]`
Keep everything in the single `zahoo` repository so desktop and mobile share crypto, types, and UI without drift:

```text
zahoo/
├── Cargo.toml                                # Cargo workspace root [new]
├── crates/
│   ├── zahoo-crypto/                         # Pure-Rust crypto extracted from src-tauri/src/crypto/ [new]
│   └── zahoo-crypto-wasm/                    # wasm-bindgen bindings wrapping zahoo-crypto [new]
├── src-tauri/                                # Windows desktop Tauri app (uses zahoo-crypto + E2EE state sync + push mute sync)
├── src/                                      # Shared React 19 UI + domain helpers + types
│   ├── lib/
│   │   ├── client.ts                         # Platform-agnostic ZahooClient interface + build-time alias target [new]
│   │   ├── tauri-client.ts                   # Desktop-only Tauri IPC implementation (zero Supabase/crypto in JS)
│   │   └── media-url.ts                      # Resolves privatetalk-media:// (desktop) vs blob: loader (PWA) [new]
│   └── components/
│       ├── layout/                           # Shared wide-screen (>= 720px) AppShell, Sidebar, VaultInspector (decoupled from Tauri file paths)
│       └── mobile/                           # Mobile shell (< 720px): bottom tabs, push-nav router, bottom sheets [new]
├── src-pwa/                                  # PWA-only entry, Web Worker, IndexedDB vault, Supabase client, SW [new]
│   ├── main.tsx                              # PWA bootstrap + Service Worker registration
│   ├── pwa-client.ts                         # ZahooClient implementation talking to pwa-worker (supports < 720px & >= 720px)
│   ├── worker/
│   │   ├── index.ts                          # Dedicated Web Worker entrypoint (owns WASM + tokens + keys)
│   │   ├── vault.ts                          # IndexedDB + non-extractable WebCrypto AES-GCM storage
│   │   ├── sync.ts                           # E2EE user-state sync merge engine (shared protocol with src-tauri)
│   │   ├── supabase/                         # Auth, PostgREST, Storage, Realtime Phoenix WS (mirrors src-tauri/src/supabase)
│   │   ├── outbox.ts                         # Persistent encrypted outbox queue + retry loop
│   │   └── search-index.ts                   # In-memory decrypted message search index
│   ├── sw.ts                                 # Service Worker: app-shell precache, Web Push handler, notification routing
│   ├── manifest.webmanifest                  # PWA manifest (standalone, icons, theme colors)
│   └── public/_headers                       # Cloudflare Pages HTTP security headers
├── supabase/
│   ├── migrations/
│   │   ├── 0021_e2ee_user_state_sync.sql     # Encrypted cross-device user state table + RLS + optimistic versioning [new]
│   │   └── 0022_web_push_subscriptions.sql   # Push subscriptions, opaque mute/DND tables + RLS + push hook [new]
│   └── functions/
│       ├── send-web-push/                    # Edge Function: VAPID Web Push fan-out (zero plaintext) [new]
│       └── fetch-link-preview/               # Edge Function: SSRF-hardened OpenGraph metadata proxy [new]
├── vite.config.ts                            # Desktop build (aliases client -> tauri-client.ts; zero src-pwa code)
├── vite.pwa.config.ts                        # PWA build -> dist-pwa/ (aliases client -> src-pwa/pwa-client.ts) [new]
└── .github/workflows/
    ├── release.yml                           # Existing Windows release
    └── deploy-pwa.yml                        # Build WASM + PWA + tests -> deploy dist-pwa/ to Cloudflare Pages [new]
```

**Critical Isolation Guarantee:**
- `npm run build` (desktop) MUST NEVER bundle anything from `src-pwa/` or `zahoo-crypto-wasm/`. An automated build-gate test inspects `dist/` to confirm zero references to Supabase URLs, IndexedDB vault code, or Web Worker crypto in the desktop WebView bundle.
- `npm run build:pwa` compiles `zahoo-crypto-wasm` via `wasm-pack` (`--target web`) and bundles the React UI + `src-pwa/` into `dist-pwa/`.

### 4.2 E2EE Cross-Device User State Sync (User Decision: Sync Across Desktop & Mobile)
- **What syncs (E2EE):** `saved_bookmarks`, `contact_nicknames`, `archived_conversation_ids`, `pinned_conversation_ids`, `conversation_alert_modes`, `timed_mutes`, `manually_unread_conversation_ids`, `quick_send_emojis`, `quick_reaction_emojis`, `local_read_watermarks`, and privacy preferences (`send_read_receipts`, `show_typing_indicators`, `generate_link_previews`, `share_last_active`).
- **What stays device-local:** `idle_lock_minutes`, theme/accent (optional or local), Windows-only preferences (`close_to_tray`, `launch_at_startup`, `lock_on_windows_lock`, `taskbar_badge_style`), and per-device outbox queue.
- **Cryptography (`zahoo-crypto`):**
  - Derive a deterministic 256-bit `user_state_sync_key` via `HKDF-SHA256(ikm = x25519_private || ed25519_private, info = "privatetalk-user-state-sync-v1")` (stays strictly on user's devices; never leaves Rust/WASM).
  - Encrypt the canonical JSON state snapshot with `ChaCha20-Poly1305` (fresh 96-bit nonce, AAD = `"privatetalk-user-state-v1:" || user_id || version`) and sign with `Ed25519` (`ed25519_private`). Fail closed on decryption or signature mismatch (never overwrite local state with unverified remote state).
- **Schema (`supabase/migrations/0021_e2ee_user_state_sync.sql`):**
  - Table `public.user_encrypted_state`: `user_id uuid primary key references auth.users(id) on delete cascade`, `version bigint not null default 1`, `nonce bytea not null`, `ciphertext bytea not null`, `signature bytea not null`, `updated_at timestamptz not null default now()`.
  - Strict RLS: `auth.uid() = user_id` for `SELECT`/`INSERT`/`UPDATE`/`DELETE`.
  - Conflict handling (`version` compare-and-swap via RPC or conditional update): on version conflict, fetch remote, decrypt & verify, merge per-entry using `updated_at` timestamps (last-write-wins per map key/item with tombstone timestamps for deletions), increment `version`, re-encrypt, and retry.
  - Subscribe to changes on `user_encrypted_state` (for `user_id = self`) over existing Supabase Realtime so bookmarking, nicknaming, or muting on PC reflects on phone (and vice versa) within seconds.

---

## 5. Full Desktop Parity Feature Matrix & Adaptations

| Desktop Feature | PWA Behavior | Notes / Adaptation |
|---|---|---|
| **Auth & Account:** Register, Login, Session Restore, Lock/Unlock, Logout, Change Password, Recovery Key generate/status/recover | **Full parity** | Argon2id runs in Web Worker; session cached in IndexedDB wrapped by non-extractable WebCrypto key. |
| **Contacts:** Add by username, pending/outgoing requests, accept/reject/cancel, remove, block/unblock, nicknames | **Full parity** | Mobile: dedicated `Contacts` tab. Wide screen: Sidebar `Contacts` tab. Nicknames E2EE-synced across devices. |
| **Conversations:** DMs, Group creation (avatar, topic, members), Note to Self, rename, add/remove member (epoch rotation), leave group (epoch rotation), disappearing timer, custom chat background, pin/mute/timed mute/alert mode/archive/mark all read | **Full parity** | Identical X25519 + Ed25519 epoch wrapping/rotation in `zahoo-crypto-wasm`; organization & mutes E2EE-synced across devices. |
| **Messaging:** Text + formatting/mentions/emoji shortcodes, send, edit, remove, batch remove, forward, reply with authenticated quote binding, pin/unpin/pinned list, reactions + custom quick reactions, group polls (create/vote/close), spoilers, outbox queue + retry/cancel | **Full parity** | Mobile: long-press bottom action sheet + optional swipe-right reply. Wide screen: hover toolbar + right-click context menu + keyboard shortcuts. |
| **Media & Attachments:** Images/videos/files up to 50 MB (including inline iPhone `.mov`), multi-file staging queue, spoiler toggle, paste/drag-drop/pick, lightbox zoom, save/download, copy image | **Full parity** | Browser `File` / `<input type="file">` & HTML5 drag-drop (no OS file paths); Web Share / download anchor for saving; pinch-to-zoom lightbox; RAM-bounded `BrowserMediaCache`. |
| **Realtime:** Live messages, edits/deletes/expirations, reactions, pins, polls, typing indicators, online presence + custom availability/status note, read receipts, cross-device user-state sync | **Full parity** | Phoenix WebSocket client runs in Web Worker with immediate reconnect on `visibilitychange` / `online` events. |
| **Discovery & Vault:** Full-text search across decrypted messages (with filters), jump-to-message (`message_list_around`), Saved Bookmarks, Shared Items Vault, Conversation Leaderboard | **Full parity** | Search index runs in Worker; bookmarks E2EE-synced across devices (`Saved` tab on mobile, sidebar/drawer on wide screen). |
| **Link Previews:** Rendering received previews + opt-in generation on send | **Full parity (opt-in proxy)** `[Agent Call]` | Incoming encrypted previews render identically. Generating new previews on send (when enabled) calls `supabase/functions/fetch-link-preview` (browser CORS blocks direct fetches). |
| **Appearance & Preferences:** Light/dark theme, accent colors, clock format, send shortcut, privacy toggles, What's New, Bug Report | **Full parity** | Shared CSS tokens (`src/styles/globals.css`); privacy/org preferences E2EE-synced. |
| **Notifications & Badges:** Windows toasts, chime, taskbar badge | **Web equivalents** | Real background Web Push (Android & Home-Screen iOS 16.4+) + in-app toast/chime + `navigator.setAppBadge()` unread count where supported. |
| **Windows OS Features:** System tray, close-to-tray, lock-on-Windows-lock, launch-at-startup, NSIS updater, custom frameless Titlebar | **Hidden / Web equivalents** `[Agent Call]` | Replaced by PWA install guidance (including iOS "Share -> Add to Home Screen" tip) and Service Worker "Update available -> Reload" banner. |
| **Phone Drop:** QR pairing & 24h companion transfer | **Hidden in PWA** `[Agent Call]` | Redundant in PWA since the user is already in Zahoo directly on their phone/browser. |

---

## 6. Adaptive UX & Navigation

### 6.1 Mobile Layout (`< 720px` — User Decision: Option A)
- **Root Bottom Tab Bar (4 tabs, visible on top-level views):**
  1. **`Chats`** — Full-screen conversation list with header (`Zahoo` + E2EE indicator + `+` New Chat/Group), search bar (conversations & decrypted messages), filter pills (`All`, `Unread`, `Groups`, `Archived`), pinned/muted indicators, unread badges.
  2. **`Contacts`** — Contacts list with presence dots, synced nicknames, incoming/outgoing requests banner with count badge, Add by Username, block management.
  3. **`Saved`** — Synced Saved Bookmarks (tap jumps directly to the original conversation & message) plus quick shortcut to **Note to Self**.
  4. **`Me`** — Profile card (avatar, display name, availability & status note), Manual Lock, Push Notifications toggle (with iOS Home-Screen install prompt if in regular Safari), Security & Recovery Key, Appearance, Privacy toggles, What's New, Bug Report, Logout.
- **Push Navigation into Chat View:**
  - Tapping a conversation pushes a full-screen Chat View and hides the bottom tab bar so the composer sits directly above the phone keyboard.
  - **Chat Header:** `← Back` (wired to browser History API for Android hardware back / swipe), avatar, title, online/typing subtitle, and compact Search, Pins, and Chat Info/Vault buttons.
- **Touch-First Interactions:**
  - Long-press (~400 ms, subtle haptic vibration where supported) or tapping `⋯` opens a **Bottom Action Sheet** (quick reaction emojis + `+` picker, Reply, Forward, Copy, Pin/Unpin, Bookmark, Select Multiple, Edit/Remove).
  - Optional horizontal swipe-right on a bubble to reply `[Agent Call]`.
  - Composer maintains `16px` minimum font size (prevents iOS Safari auto-zoom).
  - Modals/drawers render as full-screen sheets or bottom sheets with `44×44px` minimum touch targets.
  - Media Lightbox supports pinch-to-zoom, double-tap zoom, swipe-down dismiss, and Share/Save.
- **Mobile Viewport & Keyboard:** Uses `100dvh`, `window.visualViewport` resize tracking so the virtual keyboard shrinks the chat pane without pushing the header off-screen, and `env(safe-area-inset-*)` everywhere.

### 6.2 Wide-Screen Responsive Layout (`>= 720px` — User Decision: Full Two-Pane Layout)
- When opened on an iPad, foldable, or desktop browser (`viewportWidth >= 720px`), the PWA renders Zahoo's full two-pane `AppShell` (`Sidebar` + `Chat Stage` + inline/drawer `VaultInspector`), retaining desktop keyboard shortcuts, hover action toolbars, right-click context menus, and HTML5 drag-and-drop file uploads (`File` objects instead of native OS paths, with no Windows frameless Titlebar or Windows-only settings).
- All shared components (`MessageComposer`, `ProfileModal`, `GroupManageDrawer`, `MediaViewer`, `AppShell`) accept browser `File` / `Blob` staging alongside desktop file paths via the `ZahooClient` adapter so both Windows Tauri and wide-screen PWA share one component tree cleanly.

---

## 7. Background Web Push & Backend Additions

### 7.1 Push Notification Architecture (Zero Server Plaintext)
- **Supported platforms:** Android Chrome/Edge/Firefox PWA and iOS Safari 16.4+ when installed to Home Screen.
- **Database Migration (`supabase/migrations/0022_web_push_subscriptions.sql`):**
  1. `public.push_subscriptions`: `id uuid primary key`, `user_id uuid not null`, `endpoint text not null`, `p256dh text not null`, `auth_secret text not null`, `user_agent_label text`, `created_at`, `updated_at`, unique `(user_id, endpoint)`. Strict RLS (`auth.uid() = user_id`).
  2. `public.push_muted_conversations`: `user_id uuid not null`, `conversation_id uuid not null`, `muted_until timestamptz` (`null` = permanently muted or mentions-only suppressed), `primary key (user_id, conversation_id)`. Strict RLS (`auth.uid() = user_id`). Stores **only opaque UUIDs and optional expiry timestamps — zero plaintext**.
  3. `public.push_user_settings`: `user_id uuid primary key`, `dnd_until timestamptz` (`null` = not in DND, or `infinity` / timestamp when DND active). Strict RLS (`auth.uid() = user_id`).
- **Desktop & Mobile Synchronization:** Whenever either desktop (`src-tauri/src/commands/preferences.rs`) or mobile (`src-pwa/worker/`) updates conversation alert modes, timed mutes, or DND availability, it also upserts/deletes the corresponding opaque row in `push_muted_conversations` / `push_user_settings` so muting or enabling DND on PC immediately silences phone push.
- **Push Rules for `mentions_only`, `timed_mutes`, and `DND` `[Agent Call]`:**
  - **Critical iOS Safari Constraint:** iOS revokes Web Push permission if a Service Worker receives push events without calling `self.registration.showNotification()`. Therefore suppression MUST happen server-side before delivery.
  - **`muted` & `timed_mutes`:** Suppressed server-side while `muted_until IS NULL OR muted_until > now()`. Once `muted_until` passes, pushes resume automatically without requiring the phone to wake up.
  - **`DND`:** Suppressed server-side while `dnd_until > now()` (or indefinite DND).
  - **`mentions_only`:** Because the server never decrypts message content and cannot inspect `@mentions`, `mentions_only` conversations are suppressed from background push (written to `push_muted_conversations`) and alert normally while the app is open; the UI displays a clear one-line note explaining that background push is silenced for Mentions-Only chats to preserve end-to-end encryption.
- **Supabase Edge Function (`supabase/functions/send-web-push`):**
  - Invoked asynchronously on `messages` insert (non-blocking; push failure never blocks or fails message send).
  - Resolves recipient member IDs (excluding `sender_id`, excluding users in active `push_user_settings` DND, and excluding active `push_muted_conversations` rows for that `conversation_id`).
  - Sends RFC 8291 encrypted Web Push using VAPID secrets (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`).
  - **Zero-plaintext payload:** `{ "type": "new_message", "conversation_id": "<uuid>" }`.
  - Automatically prunes subscriptions returning `HTTP 404` or `410`.
- **Service Worker (`src-pwa/sw.ts`):**
  - On `push`: shows `"Zahoo"` / `"New encrypted message"` (respecting `notificationclick` to focus or open `/?conversation=<uuid>`), updates app badge if supported.

### 7.2 Opt-In Link Preview Edge Function (`supabase/functions/fetch-link-preview`) `[Agent Call]`
- Requires valid Supabase user JWT (`Authorization: Bearer <jwt>`).
- Only called when `generateLinkPreviews` is enabled.
- Strict SSRF hardening: `https://`/`http://` only; blocks private/loopback/link-local/metadata IPv4 & IPv6 ranges after DNS resolution; max 3 redirects (re-validating every hop); 5s timeout; 512 KiB max body; returns sanitized `{ url, title, description, site_name }`; zero URL logging.

---

## 8. Hosting, Deployment & Lifecycle

- **Cloudflare Pages CI (`.github/workflows/deploy-pwa.yml`):**
  - Runs on pushes to `main` and `workflow_dispatch`: builds `zahoo-crypto-wasm`, runs Rust workspace + WASM parity tests, runs `npm run build` (desktop) + desktop isolation gate + `npm run build:pwa` + `npm test`, and deploys `dist-pwa/` to Cloudflare Pages via `cloudflare/wrangler-action`.
  - Build-time public env vars: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_VAPID_PUBLIC_KEY`.
- **Supabase Migrations & Edge Functions Deployment `[Agent Call]`:**
  - Consistent with the repo's existing workflow (`.github/workflows/release.yml` does not auto-push Supabase changes), migrations (`0021`, `0022`) and Edge Functions (`send-web-push`, `fetch-link-preview`) live in `supabase/` with a documented CLI deploy script/runbook (`supabase db push` + `supabase functions deploy` + VAPID secret setup).
- **Coordinated Rollout Order:**
  1. Apply Supabase migrations (`0021`, `0022`) and deploy Edge Functions (`send-web-push`, `fetch-link-preview`).
  2. Release updated Windows desktop build (with `zahoo-crypto` workspace crate, E2EE user-state sync, `push_muted_conversations` sync, and inline `video/quicktime` support).
  3. Deploy PWA to Cloudflare Pages.
- **PWA Updates & iOS Install Tip:**
  - Service Worker precaches versioned app-shell assets only (NEVER caches Supabase API responses or decrypted media) and prompts `"Update available — Tap to reload"` when a new build activates.
  - When opened in iOS Safari outside standalone mode, shows a dismissible tip guiding **Share -> Add to Home Screen** for full-screen mode and push notifications.

---

## 9. Verification & Security Gates (Constitution Principle V)

Before shipping, automated tests MUST verify:
1. **Crypto Parity & Negative Tests (`crates/zahoo-crypto` & `crates/zahoo-crypto-wasm`):**
   - Cross-target golden vector tests confirming native Rust (desktop) and WASM (PWA) produce byte-identical KDF outputs, AEAD envelopes, Ed25519 signatures, group epoch key wraps, recovery wraps, E2EE user-state sync envelopes, and `video/quicktime` inline media envelopes.
   - Negative tests confirming WASM rejects tampered ciphertexts, bad signatures, wrong epoch keys, self-referential/cross-conversation replies, unsupported inline media MIMEs with dimensions/spoiler, and tampered sync blobs (fail-closed).
2. **Desktop Isolation Gate:**
   - Automated check after `npm run build` asserting `dist/` (Windows desktop WebView) contains zero imports or artifacts from `src-pwa/`, `zahoo-crypto-wasm`, IndexedDB vault code, or Supabase endpoints.
3. **PWA Vault & Lock Negative Tests:**
   - Corrupted/tampered IndexedDB ciphertext blobs fail closed and force clean re-authentication.
   - Default `idleLockMinutes === 0` opens directly into chats across reloads; when `> 0`, elapsed background/closed time locks on boot/resume.
   - Manual lock and idle lock zero Worker RAM keys, revoke active `blob:` URLs, and reject decryption RPCs until unlocked.
   - Logout wipes all IndexedDB stores including the non-extractable wrapping key.
4. **Cross-Device Sync & Push Security Tests:**
   - Sync version conflict triggers decrypt-verify-merge-retry without losing updates; tampered remote sync state fails closed without overwriting local state.
   - `send-web-push` rejects unauthorized callers, suppresses muted/timed-mute/DND recipients, never includes message plaintext in payloads, and prunes `404`/`410` subscriptions.
   - `fetch-link-preview` requires valid JWT and blocks SSRF targets (`127.0.0.1`, `169.254.169.254`, RFC1918, IPv6 loopback/ULA, `file://`, redirect-to-private-IP).
5. **Responsive UI & E2E Tests (Playwright):**
   - Mobile viewports (390×844 iOS & 412×915 Android): bottom tab switching, push-to-chat + Back navigation, long-press bottom sheet actions, media lightbox, lock screen, focus-loss privacy blur.
   - Wide-screen viewport (`>= 720px`): two-pane `AppShell` running against `pwa-client.ts` (including browser `File` upload/drag-drop, VaultInspector, context menus) alongside existing Windows desktop E2E tests.

---

## 10. Decisions Summary

### Decided by User
- **Platform:** Mobile PWA for iPhone and Android (zero Apple signing / no Mac required), hosted on Cloudflare Pages + existing Supabase project.
- **Feature Scope:** Full parity with desktop chat features up front.
- **Session Persistence:** Stay signed in automatically via browser-protected local session, with optional idle & manual lock matching desktop.
- **Push Notifications:** Real background Web Push on Android and Home-Screen iPhone (generic zero-plaintext alerts).
- **Mobile UX (`< 720px`):** Option A — Native Mobile Tabs (`Chats`, `Contacts`, `Saved`, `Me`) + full-screen push Chat View + long-press bottom action sheets.
- **Cross-Device Sync:** E2EE cross-device sync for bookmarks, nicknames, mutes/timed mutes, alert modes, archives, pins, and quick emojis (plus desktop syncing opaque mutes/DND so PC mutes silence phone push).
- **iPhone `.mov` Videos:** Extend `zahoo-crypto` and desktop Zahoo to support inline `video/quicktime` (`.mov`) playback alongside existing `MP4`/`WEBM` (plus iOS automatic HEIC-to-JPEG conversion on photo library picks).
- **Wide Screens (`>= 720px`):** Expand into the full responsive two-pane desktop layout on iPads and desktop browsers.

### Agent Calls (Check While Reading)
- **Shared Rust -> WASM crypto crate:** Extract `src-tauri/src/crypto/` into `crates/zahoo-crypto` + `crates/zahoo-crypto-wasm` inside a Cargo workspace, running inside a dedicated Web Worker (`pwa-worker`).
- **Build-time client seam:** Separate `vite.config.ts` (desktop Tauri) and `vite.pwa.config.ts` (PWA) so Windows desktop WebView never bundles Supabase/WASM/vault code.
- **Mobile idle lock default:** Default `idleLockMinutes` to `0` (Off, opt-in) on PWA so reopening goes straight into chats; when enabled (`> 0`), count elapsed background/closed time via persisted `last_active_at`.
- **Push mute/DND/`mentions_only` rules:** Store opaque `(user_id, conversation_id, muted_until)` and `dnd_until` rows server-side for iOS push compliance; suppress background push for `mentions_only` chats (with a clear UI note) since the server cannot inspect encrypted `@mentions`.
- **Mobile media RAM cap:** Cap `BrowserMediaCache` at 32 entries / 48 MiB LRU on mobile (64 entries / 100 MiB on wide browsers) with immediate `URL.revokeObjectURL()` cleanup.
- **Link previews on mobile/web:** Render received previews natively; route opt-in preview fetches on send through an SSRF-hardened `fetch-link-preview` Edge Function.
- **Hidden in PWA:** Windows-only OS controls (tray, taskbar, startup, NSIS updater) and Phone Drop pairing UI.
- **Supabase deployment:** Keep migrations (`0021`, `0022`) and Edge Functions (`send-web-push`, `fetch-link-preview`) deployed via documented Supabase CLI script/runbook (matching existing repo workflow), while Cloudflare Pages deploys automatically via GitHub Actions.
- **Touch shortcuts:** Long-press bottom action sheet + optional swipe-right to reply + edge-swipe back.

### Left to the Builder / Implementation Plan
- Exact Cargo workspace dependency feature flags (`getrandom` `js` feature for `wasm32`, single-threaded `argon2` WASM tuning).
- Exact database webhook vs `pg_net` trigger mechanism invoking `send-web-push` on `messages` inserts (non-blocking, failure-isolated).
- Exact Worker RPC binary transfer strategy (transferable `ArrayBuffer`s to avoid double copies).
- Exact refactoring granularity inside `src/components/` to share UI across desktop Tauri, wide-screen PWA, and mobile PWA without regressing existing tests.
- Exact PWA icon assets (192×192, 512×512, Apple touch icon 180×180, maskable icon) generated from `src/assets/app-icon.png`.
