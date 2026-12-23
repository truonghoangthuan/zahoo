# Contract: Supabase Schema, RLS, Storage & Realtime Protocol

**Feature**: `001-private-talk-chat`  
**Date**: 2026-11-19  

---

## 1. PostgreSQL Schema & Row-Level Security (RLS) Contract

All tables in `public` MUST have `ENABLE ROW LEVEL SECURITY` active. Plaintext messages or private keys are never accepted by the database.

### 1.1 Helper Security Functions (RPCs)

1. **`public.is_conversation_member(conv_id uuid, uid uuid) RETURNS boolean`** (`SECURITY DEFINER`):
   - Revoked from `PUBLIC` and `anon`; granted only to `authenticated`. Enforces `auth.uid() IS NOT NULL` and `uid IS NOT DISTINCT FROM auth.uid()` (`42501` otherwise) and returns `true` if `(conv_id, uid)` exists in `public.conversation_members`.
2. **`public.is_blocked_between(a uuid, b uuid) RETURNS boolean`** (`SECURITY DEFINER`):
   - Revoked from `PUBLIC`, `anon`, and `authenticated` (`0016` lockdown); callable only internally by `SECURITY DEFINER` RPCs. (`is_direct_conversation_blocked(conv_id, uid)` is revoked from `PUBLIC`/`anon`, granted to `authenticated`, enforces `uid = auth.uid()`, and checks active membership before returning block status.)
   - Contact lifecycle RPCs (`SECURITY DEFINER`): `send_contact_request(target_username text)`, `respond_contact_request(p_requester_id uuid, p_accept boolean)`, `remove_contact(p_contact_id uuid)`, `block_user(p_target_id uuid)`, and `unblock_user(p_target_id uuid)` replace the dropped `public.add_mutual_contact(text)` RPC.
3. **`public.remove_or_leave_group_member(conv_id uuid, target_user_id uuid, new_epoch integer DEFAULT NULL, new_wrapped_keys jsonb DEFAULT '[]'::jsonb)`** (`SECURITY DEFINER`):
   - Locks `conversations` `FOR UPDATE`, verifies `auth.uid()` is either `target_user_id` (leaving) or `conversations.host_id` (host removing another member), and raises `NOT_A_MEMBER` (`42501`) if target row was not deleted.
   - If no rows remain in `public.conversation_members` for `conv_id`, deletes `conv_id` from `public.conversations` (`ON DELETE CASCADE`) and returns.
   - If `target_user_id = conversations.host_id`, updates `conversations.host_id` to the remaining member with minimum `(joined_at, user_id)`.
   - On self-leave (`auth.uid() = target_user_id`), rejects non-null `new_epoch` or non-empty `new_wrapped_keys` and sets `conversations.needs_rekey = true`. On host removal, requires `new_epoch = current_epoch + 1`, validates exact remaining-member recipient coverage, clears `needs_rekey = false`, updates `current_epoch`, and inserts `new_wrapped_keys`.
4. **`public.rotate_group_epoch_key(conv_id uuid, expected_epoch integer, new_wrapped_keys jsonb) RETURNS public.conversations`** (`SECURITY DEFINER`):
   - Locks `conversations` `FOR UPDATE`, verifies active group membership, returns immediately if `NOT needs_rekey` or `current_epoch <> expected_epoch` (concurrent sender convergence), validates exact current-member recipient coverage, advances `current_epoch = expected_epoch + 1`, clears `needs_rekey = false`, inserts wrapped keys, and returns updated `conversations`.
5. **`public.rename_group_conversation(conv_id uuid, new_name text) RETURNS public.conversations`** (`SECURITY DEFINER`):
   - Verifies active group membership and `char_length(trim(new_name)) BETWEEN 1 AND 80`; updates `name` and `updated_at`.
6. **`public.remove_sent_message(msg_id uuid) RETURNS text`** (`SECURITY DEFINER`):
   - Revoked from `PUBLIC` and `anon`; granted only to `authenticated` (`0020`).
   - Verifies `messages.sender_id = auth.uid()`, `NOT is_removed`, and `public.is_conversation_member(conversation_id, caller_id)` (`0020`).
   - Deletes matching `public.pinned_messages`, `public.message_reactions`, `public.poll_votes`, and `public.poll_closures` rows.
   - Captures old `media_object_path`, sets `ciphertext = NULL, nonce = NULL, signature = NULL, media_object_path = NULL, is_removed = true, removed_at = now()`, and returns the old `media_object_path` so the caller can delete the encrypted object from the `chat-media` Storage bucket.
7. **`public.create_conversation_with_keys(conv_id uuid, p_is_group boolean, p_name text, p_direct_pair_key text, p_member_ids uuid[], p_wrapped_keys jsonb) RETURNS public.conversations`** (`SECURITY DEFINER`):
   - Deduplicates `p_member_ids`, verifies `auth.uid()` is in `p_member_ids`, and verifies every other member is a mutual contact of `auth.uid()` with `NOT public.is_blocked_between(auth.uid(), member_id)`.
   - For direct chats (`NOT p_is_group`), enforces 2 distinct members, computes `canonical_dpk := LEAST(m1::text, m2::text) || ':' || GREATEST(m1::text, m2::text)` server-side (ignoring `p_direct_pair_key`), and atomically returns any existing conversation on `ON CONFLICT (direct_pair_key) DO NOTHING`.
   - Verifies `p_wrapped_keys` has one key per member in `p_member_ids` and zero non-members, then inserts conversation, members, and epoch 1 keys.
8. **`public.get_unread_counts() RETURNS TABLE (conversation_id uuid, unread_count integer)`** (`SECURITY DEFINER`):
   - Returns exact unread counts per member conversation server-side, independent of PostgREST row caps.
9. **`public.count_unread_after_watermarks(p_watermarks jsonb) RETURNS TABLE (conversation_id uuid, unread_count integer)`** (`SECURITY DEFINER`, `0020`):
   - Revoked from `PUBLIC` and `anon`; granted only to `authenticated`. Accepts a JSON object mapping `conversation_id` UUID string -> `{ "created_at": ISO8601, "message_id": uuid }`.
   - Returns exact unread counts strictly after `(created_at, id)` for member conversations only, excluding removed, expired, and self-sent messages.
10. **`public.upsert_user_encrypted_state(p_expected_version bigint, p_nonce bytea, p_ciphertext bytea, p_signature bytea) RETURNS TABLE (applied boolean, version bigint, nonce bytea, ciphertext bytea, signature bytea, updated_at timestamptz)`** (`SECURITY DEFINER`, `SET search_path = public`, `0021`):
   - Revoked from `PUBLIC` and `anon`; granted only to `authenticated`. Requires `auth.uid() IS NOT NULL` (`28000`) and validates `p_expected_version >= 0`, `octet_length(p_nonce) = 12`, `octet_length(p_ciphertext) BETWEEN 16 AND 2097152`, and `octet_length(p_signature) = 64` (`22023`).
   - Acquires a per-user `pg_advisory_xact_lock` and locks the row `FOR UPDATE` so concurrent first inserts and updates serialize cleanly.
   - Inserts `version = 1` when `p_expected_version = 0` and row is absent (`applied = true`); updates to `version = p_expected_version + 1` when current `version = p_expected_version` (`applied = true`); otherwise returns `applied = false` with the current row (`version = 0` and `NULL` blob fields if absent) for client decrypt-merge-retry.

- **Expected usage**: Indexed lookups for `public.get_unread_counts()` are provided by `supabase/migrations/0005_performance_indexes.sql` (`idx_conversation_members_user_conv`, `idx_messages_conv_active_unread`, `idx_message_reads_user_conv_msg`).

### 1.2 RLS Policies Summary

| Table | Operation | RLS Policy Expression |
|-------|-----------|-----------------------|
| `profiles` | `SELECT` | `auth.role() = 'authenticated'` (public directory & public keys only; no private backups) |
| `profiles` | `INSERT` / `UPDATE` | `auth.uid() = id` (`0020` `BEFORE UPDATE` trigger `trg_profiles_immutable_identity` blocks `authenticated` changes to `public_enc_key`, `public_sign_key`, `username` including casing, and validates `avatar_path` format `<auth.uid()>/<safe>.(png|jpg|jpeg|webp)`) |
| `profile_key_backups` | `SELECT` / `INSERT` / `UPDATE` | `auth.uid() = id` |
| `contacts` | `SELECT` | `auth.uid() = user_id` |
| `contact_requests` | `SELECT` | `auth.uid() = requester_id OR auth.uid() = recipient_id` (mutations via `SECURITY DEFINER` RPCs) |
| `blocked_users` | `SELECT` | `auth.uid() = blocker_id` (mutations via `SECURITY DEFINER` RPCs) |
| `conversations` | `SELECT` | `public.is_conversation_member(id, auth.uid())` only (direct `INSERT`/`UPDATE` dropped; RPCs + `messages` trigger only) |
| `conversation_members` | `SELECT` | `public.is_conversation_member(conversation_id, auth.uid())` |
| `conversation_members` | `INSERT` | Dropped (`0016`); all additions flow through `create_conversation_with_keys` / `add_group_member_with_keys` |
| `conversation_member_keys` | `SELECT` | `recipient_id = auth.uid()` |
| `conversation_member_keys` | `INSERT` | Dropped (`0016`); all key distributions flow through `create_conversation_with_keys` / `add_group_member_with_keys` / `rotate_group_epoch_key` |
| `messages` | `SELECT` | `public.is_conversation_member(conversation_id, auth.uid())` |
| `messages` | `INSERT` | `sender_id = auth.uid() AND public.is_conversation_member(conversation_id, auth.uid()) AND NOT needs_rekey` |
| `messages` | `UPDATE` | `sender_id = auth.uid() AND is_conversation_member(...) AND NOT is_removed AND (expires_at IS NULL OR expires_at > now()) AND NOT is_direct_conversation_blocked(...) AND NOT needs_rekey` (`0016` + immutable-columns trigger) |
| `message_reads` | `SELECT` | `public.is_conversation_member(conversation_id, auth.uid())` |
| `message_reads` | `INSERT` / `UPDATE` | `user_id = auth.uid() AND public.is_conversation_member(conversation_id, auth.uid())` (client upserts send `Prefer: resolution=ignore-duplicates` so already-read rows emit zero `UPDATE` broadcasts) |
| `pinned_messages` | `SELECT` | `public.is_conversation_member(conversation_id, auth.uid())` |
| `pinned_messages` | `INSERT` | `pinned_by = auth.uid() AND public.is_conversation_member(conversation_id, auth.uid()) AND NOT public.is_direct_conversation_blocked(conversation_id, auth.uid())` and target message belongs to `conversation_id` with `NOT is_removed` (`0020`) |
| `pinned_messages` | `UPDATE` | `USING`: `is_conversation_member` and `NOT is_direct_conversation_blocked`; `WITH CHECK`: `pinned_by = auth.uid()`, `is_conversation_member`, `NOT is_direct_conversation_blocked`, and target message belongs to `conversation_id` with `NOT is_removed` (`0020`) |
| `pinned_messages` | `DELETE` | `public.is_conversation_member(conversation_id, auth.uid()) AND NOT public.is_direct_conversation_blocked(conversation_id, auth.uid())` (`0020`) |
| `user_encrypted_state` | `SELECT` / `INSERT` / `UPDATE` / `DELETE` | `auth.uid() = user_id` (`0021`; `REVOKE ALL` from `PUBLIC, anon`) |
| `push_subscriptions` | `SELECT` / `INSERT` / `UPDATE` / `DELETE` | `auth.uid() = user_id` (`0022`; `REVOKE ALL` from `PUBLIC, anon`) |
| `push_muted_conversations` | `SELECT` / `INSERT` / `UPDATE` / `DELETE` | `auth.uid() = user_id` (`0022`; `REVOKE ALL` from `PUBLIC, anon`) |
| `push_user_settings` | `SELECT` / `INSERT` / `UPDATE` / `DELETE` | `auth.uid() = user_id` (`0022`; `REVOKE ALL` from `PUBLIC, anon`) |

---

## 2. Supabase Storage Buckets Contract

| Bucket ID | Public | Max File Size | Allowed Content Types | Encryption Policy |
|-----------|--------|---------------|-----------------------|-------------------|
| `avatars` | `false` (Authenticated RLS) | `5 MB` | `image/png`, `image/jpeg`, `image/webp` | Authenticated upload and `DELETE` (`avatars_delete_own`) by `<user_id>/*`; readable by authenticated users |
| `chat-media` | `false` (Conversation Member RLS) | `50 MB` | `application/octet-stream` (encrypted blob) | **Mandatory client-side `ChaCha20-Poly1305` ciphertext before upload**. Path format: `<conversation_id>/<message_id>.enc` |

---

## 3. Supabase Realtime Channels Contract

### 3.1 Global Online Presence Channel (`presence:global`)
- **Type**: Supabase Realtime Presence
- **Track Payload**:
  ```json
  {
    "user_id": "d290f1ee-6c54-4b01-90e6-d701748f0851",
    "status": "online",
    "online_at": "2026-11-19T07:00:00Z"
  }
  ```
- **Behavior**: Synchronizes who is currently online across all authenticated clients. Handles both initial `presence_state` snapshots on connect and incremental `presence_diff` updates, with supervised exponential-backoff reconnection and JWT `access_token` refresh push.

### 3.2 Conversation Typing Broadcast Channel (`realtime:room:<conversation_id>`)
- **Type**: Supabase Realtime Broadcast (`ack: false`, ephemeral), joined dynamically via `realtime_set_active_conversation` (`phx_join` / `phx_leave` + auto-rejoin on reconnect) and expired after 3.5s.
- **Event**: `"typing"`
- **Payload**:
  ```json
  {
    "conversation_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "user_id": "d290f1ee-6c54-4b01-90e6-d701748f0851",
    "display_name": "Alice",
    "is_typing": true
  }
  ```

### 3.3 Database Change Subscriptions (`postgres_changes`)
Subscribed by the Rust Realtime manager upon login:
1. `public.messages` (`INSERT`, `UPDATE`): Triggers immediate decryption in Rust, emits `chat:message_received`, `chat:message_updated`, or `chat:message_removed` to Tauri WebView, triggers Windows toast notification if unfocused, and refreshes Windows taskbar unread badge.
2. `public.message_reads` (`INSERT`, `UPDATE`): Updates seen-by list for the message (`chat:message_seen_updated`) and recalculates unread count for the current user.
3. `public.conversations` & `public.conversation_members` (`INSERT`, `UPDATE`, `DELETE`): Updates group name, member roster, host status, and triggers key rotation fetch.
4. `public.contacts` (`*`) & `public.contact_requests` (`*`): Emits `realtime:contact_added` when requests are sent/accepted/declined or contacts are removed/blocked.
5. `public.pinned_messages` (`INSERT`, `DELETE`): Emits `realtime:pins_changed` and refreshes message pin state for the affected conversation.
6. `public.message_reactions` (`*`): Emits `realtime:reactions_changed` with re-hydrated verified `ReactionSummaryDto[]` when the session is unlocked (Migration `0006_reactions_and_bulk_read.sql`, alongside `public.mark_all_conversations_read()` RPC and reaction cleanup in `public.remove_sent_message()`).
7. `public.contact_requests` (`*`) & `public.contacts` (`*`): Added in Migration `0007_audit_remediation.sql` alongside `public.blocked_users`, `public.is_blocked_between(uuid, uuid)`, updated `conversation_members_insert_contact_or_self` & `create_conversation_with_keys(...)`, dropped `public.add_mutual_contact(text)`, and `SECURITY DEFINER` RPCs `send_contact_request`, `respond_contact_request`, `remove_contact`, `block_user`, `unblock_user`, `mark_conversation_read_up_to`, and `get_latest_messages_for_user`.

8. `public.blocked_users` (`*`) & `public.profile_key_backups` recovery columns (`recovery_wrapped_priv_keys`, `recovery_kdf_salt`, `recovery_auth_hash`, `recovery_updated_at`, `recovery_failed_attempts`, `recovery_locked_until`): Added in Migration `0008_vault_messaging_expansion.sql` alongside `cancel_contact_request(uuid)`, `set_recovery_key_backup`, `get_recovery_key_status`, `fetch_recovery_backup`, and `complete_account_recovery` RPCs.
9. **Migration `0009_audit_remediation_hardening.sql` (`012-fix-audit-items`)**:
   - Status-returning `fetch_recovery_backup` and `complete_account_recovery` (`'ok' | 'invalid_key' | 'rate_limited'`) committing 5-attempt / 15-minute lockouts without rollback and resetting expired lockouts.
   - Atomic `change_account_password` RPC updating `auth.users` and `profile_key_backups` together.
   - `is_direct_conversation_blocked(conv_id, uid)` enforced on `messages_insert_sender`, `chat_media_insert_member`, `message_reactions_insert_own`, and `message_reactions_update_own`.
   - Atomic `add_group_member_with_keys` RPC enforcing `< 100` members, accepted contact, not blocked, and exact `1..=current_epoch` key coverage.
   - Updated `conversation_members_select_member` (`user_id = auth.uid() OR is_conversation_member(...)`) for Realtime `DELETE` delivery, and composite index `idx_messages_conv_created_id`.
10. **Migration `0010_group_polls.sql` (`013-daily-chat-essentials`)**:
   - Adds `public.poll_votes` (encrypted AEAD+Ed25519 vote rows, PK `(conversation_id, message_id, user_id)`) and `public.poll_closures` (signed closure rows, PK `(conversation_id, message_id)`) with strict group-member + unblocked RLS policies and Realtime `postgres_changes` subscriptions (`poll_votes`, `poll_closures`).
   - Updates `public.remove_sent_message(msg_id uuid)` to delete associated `poll_votes` and `poll_closures` rows alongside `pinned_messages` and `message_reactions`.
7. **Migration `0011_group_identity_and_last_active.sql` (`014-instant-chat-ux`)**:
   - Extends `public.conversations` with `avatar_path`, `topic_epoch`, `topic_updated_by`, `topic_nonce`, `topic_ciphertext`, `topic_signature`, `topic_updated_at` and group-only / tuple constraints.
   - Extends `public.profiles` with `share_last_active` (default `true`) and `last_active_at`.
   - Narrows `avatars_select_authenticated` (`(storage.foldername(name))[1] <> 'groups'`) and adds member-only `group_avatars_{select,insert,update,delete}_member` storage RLS policies.
   - Adds narrow `SECURITY DEFINER` RPCs `update_group_avatar`, `update_group_topic`, `set_last_active_sharing`, and `touch_last_active`, plus `presence:global` `share_last_active` track field and `LocalLoopbackStore` parity (see `specs/014-instant-chat-ux/contracts/supabase-schema-and-realtime.md`).
8. **Migration `0012_note_to_self.sql` (`015-everyday-chat-boosters`)**:
   - Updates `public.create_conversation_with_keys(...)` (and `LocalLoopbackStore` parity) to permit 1-member non-group `Note to Self` conversations (`dedup_member_ids = [caller_id]`, `canonical_dpk = caller_id::text || ':' || caller_id::text`, `ON CONFLICT (direct_pair_key) DO NOTHING`, epoch-1 self-wrapped key coverage).
   - Zero new tables, columns, or Realtime payload fields; local contact nicknames never touch Supabase/Realtime (see `specs/015-everyday-chat-boosters/contracts/supabase-schema-and-realtime.md`).
9. **Migration `0013_disappearing_messages.sql` (`016-daily-chat-controls`)**:
   - Extends `public.conversations` with `disappearing_ttl_seconds integer NULL CHECK (disappearing_ttl_seconds IN (3600, 86400, 604800))`, `disappearing_updated_by uuid NULL REFERENCES public.profiles(id) ON DELETE SET NULL`, and `disappearing_updated_at timestamptz NULL`.
   - Extends `public.messages` with `expires_at timestamptz NULL`, partial index `idx_messages_expires_at`, `REPLICA IDENTITY FULL`, and `BEFORE UPDATE` trigger `messages_prevent_expires_at_change` (`EXPIRES_AT_IMMUTABLE`).
   - Updates `messages_select_member` (excludes `expires_at <= now()`) and `messages_insert_sender` (requires `expires_at` NULL or matching active conversation TTL within tolerance); adds `SECURITY DEFINER` RPCs `set_conversation_disappearing_timer(p_conv_id, p_ttl_seconds, p_notice_id, p_epoch, p_nonce, p_ciphertext, p_signature)` (host-only in groups) and `purge_expired_messages(p_conv_id DEFAULT NULL)` (hard-deletes expired messages + cascades bookmarks/pins/reactions/polls + deletes `chat-media` storage objects), with `LocalLoopbackStore` parity and Realtime `messages` `DELETE` purge handling. Local quick emojis remain DPAPI-only with zero Supabase columns (see `specs/016-daily-chat-controls/contracts/supabase-schema-and-realtime.md`).
10. **Migration `0014_performance_indexes_and_batch_ops.sql` (`017-enhance-app-performance`)**:
   - Adds targeted lookup/sort indexes (`idx_conversation_member_keys_recipient_conv_epoch`, `idx_message_reads_message_id`, `idx_pinned_messages_message_id`, `idx_message_reactions_message_id`, `idx_poll_votes_message_id`, `idx_poll_closures_message_id`, `idx_conversations_updated_at_id`) and drops duplicate strict-prefix indexes (`idx_messages_conversation_created`, `idx_message_reactions_conv_msg`, `idx_poll_votes_conv_msg`).
   - Adds `SECURITY DEFINER` RPCs `public.list_conversations_for_user()` (eliminates per-row RLS scan) and `public.remove_sent_messages_batch(p_conversation_id, p_message_ids)` (`1..=100` IDs, atomic fail-closed ownership/conversation check via `FOR UPDATE`, cascades pins/reactions/poll votes/poll closures, wipes ciphertext/media metadata).
   - Updates `get_unread_counts()`, `get_latest_messages_for_user()`, `mark_conversation_read_up_to(...)`, and `mark_all_conversations_read()` (plus `LocalLoopbackStore` parity) to consistently exclude expired messages (`expires_at IS NULL OR expires_at > now()`).
   - Realtime updates: `message_reads` changes coalesce per conversation over 75 ms into `realtime:read_receipts_batch`, self edit/remove echoes suppress via `recent_sent_ids`, and live peer messages update `ConversationSummaryCache` incrementally without 50–500 message unread scans.
11. **Migration `0015_chat_customization_controls.sql` (`018-chat-customization-controls`)**:
    - Extends `public.conversations` with nullable `bg_id`, `bg_epoch`, `bg_updated_by`, `bg_object_path`, `bg_nonce`, `bg_ciphertext`, `bg_signature`, `bg_updated_at` plus tuple/length/path CHECK constraints (`conversations_bg_tuple`, `conversations_bg_path_valid`).
    - Hardens `chat_media_delete_member` storage RLS with `NOT public.is_direct_conversation_blocked(...)`.
    - Adds `SECURITY DEFINER` RPC `public.set_conversation_background(...)` (membership, block check, `NOT needs_rekey`, no-op reset guard, atomic `conversations` update + `messages` notice insert) and replaces `rename_group_conversation` / `update_group_avatar` with optional trailing `DEFAULT NULL` atomic notice parameters and no-op suppression guards, mirrored in `LocalLoopbackStore` (see `specs/018-chat-customization-controls/contracts/supabase-schema-and-realtime.md`).
    - **Audit Remediation v2 (`0016_audit_remediation_hardening_v2.sql`)**: Enforces `chk_messages_media_object_path` (`<conversation_id>/<id>.enc`), regex-guarded `storage.objects` `chat-media` policies, drops obsolete direct `INSERT` policies on `conversation_members`/`conversation_member_keys`, upserts former-member re-adds in `add_group_member_with_keys`, hardens `messages_update_sender` + `trg_messages_enforce_immutable_fields`, revokes/hardens `is_blocked_between`, `is_conversation_member`, and `is_direct_conversation_blocked`, and paginates multi-row PostgREST queries via `Range` (`1000`-row pages). See `specs/021-remediate-audit-findings/contracts/supabase-security-and-rpc-contract.md`.
12. **Migration `0017_phone_drop.sql` (`2026-12-17-phone-drop`)**:
    - Adds `public.phone_drop_channels (id uuid PK, user_id uuid UNIQUE NOT NULL, write_token_hash bytea CHECK (octet_length = 32), created_at timestamptz)` and `public.phone_drop_items (id uuid PK, channel_id uuid REFERENCES phone_drop_channels ON DELETE CASCADE, user_id uuid, nonce bytea CHECK (octet_length = 12), ciphertext bytea CHECK (octet_length BETWEEN 17 AND 4194304), created_at timestamptz, expires_at timestamptz DEFAULT now() + interval '15 minutes')`, with owner-only `authenticated` RLS policies (`REVOKE ALL` from `anon, PUBLIC`) and `supabase_realtime` publication on `phone_drop_items`.
    - Adds `SECURITY DEFINER` RPC `public.submit_phone_drop(p_channel_id, p_write_token_b64, p_item_id, p_nonce_b64, p_ciphertext_b64)` (`GRANT EXECUTE` to `anon, authenticated`), authenticating via `extensions.digest(token, 'sha256')`, pruning expired items, enforcing a 20-item per-channel cap, and mirrored in `LocalLoopbackStore`.
13. **Migration `0018_phone_drop_two_way.sql` (`2026-12-18-two-way-phone-drop`)**:
    - Adds `phone_drop_items.sender` (`'phone' | 'desktop'`), updates `expires_at` default to `now() + interval '24 hours'`, adds `idx_phone_drop_items_channel_created`, grants `INSERT` to `authenticated` with `phone_drop_items_insert_own` RLS, sets `REPLICA IDENTITY FULL` on `phone_drop_items` and `phone_drop_channels`, and adds `phone_drop_channels` to `supabase_realtime`.
    - Updates `submit_phone_drop` (24h TTL, 50-item / 40 MiB active cap) and adds `send_phone_drop_from_desktop` (authenticated), `list_phone_drop_items` (delta via `p_known_ids` max 200, inlining ciphertext `<= 131072` bytes), `get_phone_drop_item`, and `unpair_phone_drop` (`anon, authenticated`, write-token verified), all mirrored in `LocalLoopbackStore`.

- **`public.bug_reports` (`0019_bug_reports.sql`)**:
  - Append-only table (`id`, `reporter_id`, `title` 3–120 trimmed chars, `description` 10–4000 trimmed chars, `app_version`, `os_info`, `created_at`), indexed on `(reporter_id, created_at DESC)`.
  - RLS enabled; `REVOKE ALL` from `anon, authenticated`; `GRANT INSERT (reporter_id, title, description, app_version, os_info)` to `authenticated`; policy `bug_reports_insert_own` (`reporter_id = auth.uid()`).
  - `AFTER INSERT` trigger `trg_bug_reports_rate_limit` (`enforce_bug_report_rate_limit()`, serialized with `pg_advisory_xact_lock`) rejects `> 10` submissions per `reporter_id` in the past hour with `ERRCODE = '42501'` (`BUG_REPORT_RATE_LIMITED`), mirrored in `LocalLoopbackStore::bug_reports`.
14. **Migration `0020_audit_remediation_hardening_v3.sql`**:
    - Drops `phone_drop_items_insert_own` and revokes direct `INSERT` on `public.phone_drop_items` from `PUBLIC, anon, authenticated` (all writes go through `submit_phone_drop` / `send_phone_drop_from_desktop`).
    - Adds `BEFORE UPDATE` trigger `trg_profiles_immutable_identity` (`public.enforce_profile_immutability()`) allowing `auth.uid() IS NULL` and rejecting `authenticated` changes to `public_enc_key`, `public_sign_key`, `username` (via `::text` so casing changes are also blocked), or invalid `avatar_path` values (`<auth.uid()>/<safe>.(png|jpg|jpeg|webp)` without `..`) with `ERRCODE = '42501'`.
    - Hardens `public.remove_sent_message(uuid)` to require `NOT is_removed` and `public.is_conversation_member(conversation_id, caller_id)` and revokes execute from `PUBLIC, anon` (granted to `authenticated`).
    - Adds `avatars_delete_own` `DELETE` policy on `storage.objects` (`bucket_id = 'avatars'` and `auth.uid()::text = (storage.foldername(name))[1]`, `TO authenticated`).
    - Adds `pinned_messages_update_member` (`FOR UPDATE`) and `NOT public.is_direct_conversation_blocked(conversation_id, auth.uid())` guards to `pinned_messages` `INSERT`/`UPDATE`/`DELETE` policies so `INSERT ... ON CONFLICT DO UPDATE` re-pins work for active non-blocked members and fail when a direct peer is blocked.
    - Updates `send_contact_request`, `fetch_recovery_backup`, and `complete_account_recovery` to compare `p.username = btrim(COALESCE(..., ''))::citext` directly (preserving case-insensitive `citext` equality and index usage without implicit `citext -> text` fallback).
    - Adds `public.count_unread_after_watermarks(p_watermarks jsonb)` (`SECURITY DEFINER`, `authenticated` only) rejecting payloads with more than `500` entries (`INVALID_WATERMARKS`, `22023`) and returning exact unread counts strictly after `(created_at, id)` for member conversations only, excluding removed, expired, and self-sent messages.
15. **Migration `0021_e2ee_user_state_sync.sql`**:
    - Adds `public.user_encrypted_state (user_id uuid PK REFERENCES auth.users(id) ON DELETE CASCADE, version bigint NOT NULL DEFAULT 1 CHECK (version >= 1), nonce bytea NOT NULL CHECK (octet_length(nonce) = 12), ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 16 AND 2097152), signature bytea NOT NULL CHECK (octet_length(signature) = 64), updated_at timestamptz NOT NULL DEFAULT now())`. Contains ciphertext envelope bytes only (zero plaintext).
    - Enables RLS with strict `auth.uid() = user_id` policies (`user_encrypted_state_{select,insert,update,delete}_own`, `TO authenticated`; `REVOKE ALL` from `PUBLIC, anon`).
    - Adds `public.user_encrypted_state` to the `supabase_realtime` publication so synced devices receive live `postgres_changes` notifications.
    - Adds `SECURITY DEFINER` CAS RPC `public.upsert_user_encrypted_state(p_expected_version, p_nonce, p_ciphertext, p_signature)` (see Section 1.1).
16. **Migration `0022_web_push_subscriptions.sql`**:
    - Adds `public.push_subscriptions (id uuid PK, user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE, endpoint text NOT NULL CHECK (endpoint ~ '^https://'), p256dh text NOT NULL, auth_secret text NOT NULL, user_agent_label text, created_at timestamptz, updated_at timestamptz, UNIQUE (user_id, endpoint))`.
    - Adds `public.push_muted_conversations (user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE, conversation_id uuid REFERENCES public.conversations(id) ON DELETE CASCADE, muted_until timestamptz, updated_at timestamptz, PRIMARY KEY (user_id, conversation_id))` (opaque UUIDs and timestamps only; zero plaintext).
    - Adds `public.push_user_settings (user_id uuid PK REFERENCES auth.users(id) ON DELETE CASCADE, dnd_until timestamptz, updated_at timestamptz)` (timestamp only; zero plaintext).
    - Enables RLS on all three tables with strict `auth.uid() = user_id` policies (`{table}_{select,insert,update,delete}_own`, `TO authenticated`; `REVOKE ALL` from `PUBLIC, anon`).
