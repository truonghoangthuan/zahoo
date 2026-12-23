export type SupabaseErrorCode =
  | "NETWORK_ERROR"
  | "AUTH_REJECTED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "FORBIDDEN"
  | "INVALID_RESPONSE";

/** Secret-redacting error type: never include tokens, passwords, or keys in message. */
export class SupabaseError extends Error {
  readonly code: SupabaseErrorCode;

  constructor(code: SupabaseErrorCode, detail?: string) {
    const fallback: Record<SupabaseErrorCode, string> = {
      NETWORK_ERROR: "network request failed",
      AUTH_REJECTED: "authentication rejected",
      NOT_FOUND: "not found",
      CONFLICT: "conflict",
      FORBIDDEN: "forbidden",
      INVALID_RESPONSE: "invalid response from backend",
    };
    super(detail ? `${fallback[code]}: ${detail}` : fallback[code]);
    this.name = "SupabaseError";
    this.code = code;
  }
}

export interface SupabaseConfig {
  url: string;
  anonKey: string;
}

export type AvailabilityStatus = "available" | "busy" | "dnd" | "away" | "offline";

export interface AuthSessionTokens {
  user_id: string;
  access_token: string;
  refresh_token: string;
}

export interface ProfileRow {
  id: string;
  username: string;
  display_name: string;
  avatar_path: string | null;
  public_enc_key: Uint8Array;
  public_sign_key: Uint8Array;
  share_last_active: boolean;
  last_active_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProfileKeyBackupRow {
  id: string;
  wrapped_priv_keys: Uint8Array;
  kdf_salt: Uint8Array;
  updated_at: string;
}

export interface ConversationRow {
  id: string;
  is_group: boolean;
  name: string | null;
  direct_pair_key: string | null;
  host_id: string | null;
  current_epoch: number;
  needs_rekey: boolean;
  avatar_path: string | null;
  topic_epoch: number | null;
  topic_updated_by: string | null;
  topic_nonce: Uint8Array | null;
  topic_ciphertext: Uint8Array | null;
  topic_signature: Uint8Array | null;
  topic_updated_at: string | null;
  disappearing_ttl_seconds: number | null;
  disappearing_updated_by: string | null;
  disappearing_updated_at: string | null;
  bg_id: string | null;
  bg_epoch: number | null;
  bg_updated_by: string | null;
  bg_object_path: string | null;
  bg_nonce: Uint8Array | null;
  bg_ciphertext: Uint8Array | null;
  bg_signature: Uint8Array | null;
  bg_updated_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConversationMemberRow {
  conversation_id: string;
  user_id: string;
  joined_at: string;
  added_by: string;
}

export interface ConversationMemberKeyRow {
  conversation_id: string;
  epoch: number;
  recipient_id: string;
  distributor_id: string;
  ephemeral_pub_key: Uint8Array;
  nonce: Uint8Array;
  wrapped_key: Uint8Array;
  signature: Uint8Array;
  created_at: string;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  sender_id: string;
  epoch: number;
  nonce: Uint8Array | null;
  ciphertext: Uint8Array | null;
  signature: Uint8Array | null;
  media_object_path: string | null;
  is_edited: boolean;
  edited_at: string | null;
  is_removed: boolean;
  removed_at: string | null;
  expires_at: string | null;
  created_at: string;
}

export interface MessageReadRow {
  conversation_id: string;
  message_id: string;
  user_id: string;
  seen_at: string;
}

export interface PinnedMessageRow {
  conversation_id: string;
  message_id: string;
  pinned_by: string;
  pinned_at: string;
}

export interface MessageReactionRow {
  conversation_id: string;
  message_id: string;
  user_id: string;
  epoch: number;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  signature: Uint8Array;
  updated_at: string;
}

export interface PollVoteRow {
  conversation_id: string;
  message_id: string;
  user_id: string;
  epoch: number;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  signature: Uint8Array;
  updated_at: string;
}

export interface PollClosureRow {
  conversation_id: string;
  message_id: string;
  closed_by: string;
  epoch: number;
  signature: Uint8Array;
  closed_at: string;
}

export interface ContactRequestRow {
  requester_id: string;
  recipient_id: string;
  created_at: string;
}

export interface BlockedUserRow {
  blocker_id: string;
  blocked_id: string;
  created_at: string;
}

export interface UserEncryptedStateRow {
  user_id: string;
  version: number;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  signature: Uint8Array;
  updated_at: string;
}

export interface EncryptedUserStateEnvelope {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  signature: Uint8Array;
}

export interface UserStateUpsertResult {
  applied: boolean;
  version: number;
  row: UserEncryptedStateRow | null;
}

export interface PushSubscriptionInput {
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth_secret: string;
  user_agent_label?: string | null;
}

export interface WrappedKeyRpcItem {
  recipient_id: string;
  ephemeral_pub_key_b64: string;
  nonce_b64: string;
  wrapped_key_b64: string;
  signature_b64: string;
}

export interface HistoricalWrappedKeyRpcItem {
  epoch: number;
  recipient_id: string;
  ephemeral_pub_key_b64: string;
  nonce_b64: string;
  wrapped_key_b64: string;
  signature_b64: string;
}

export interface EncryptedNoticeInput {
  notice_id: string;
  epoch: number;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  signature: Uint8Array;
}

export interface LocalReadWatermark {
  created_at: string;
  message_id: string;
}

export interface LinkPreviewDto {
  url: string;
  title?: string | null;
  description?: string | null;
  image_url?: string | null;
  site_name?: string | null;
}

export function normalizeSupabaseConfig(config: SupabaseConfig): SupabaseConfig {
  return {
    url: config.url.trim().replace(/\/+$/, ""),
    anonKey: config.anonKey.trim(),
  };
}
