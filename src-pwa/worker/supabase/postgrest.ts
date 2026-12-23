import {
  normalizeSupabaseConfig,
  SupabaseError,
  type BlockedUserRow,
  type ContactRequestRow,
  type ConversationMemberKeyRow,
  type ConversationMemberRow,
  type ConversationRow,
  type EncryptedNoticeInput,
  type EncryptedUserStateEnvelope,
  type HistoricalWrappedKeyRpcItem,
  type LinkPreviewDto,
  type LocalReadWatermark,
  type MessageReactionRow,
  type MessageReadRow,
  type MessageRow,
  type PinnedMessageRow,
  type PollClosureRow,
  type PollVoteRow,
  type ProfileKeyBackupRow,
  type ProfileRow,
  type PushSubscriptionInput,
  type SupabaseConfig,
  type UserEncryptedStateRow,
  type UserStateUpsertResult,
  type WrappedKeyRpcItem,
} from "./types";

export const POSTGREST_PAGE_SIZE = 1000;

export function pgByteaToBytes(raw: string): Uint8Array {
  if (raw.startsWith("\\x")) {
    const hex = raw.slice(2);
    if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
      throw new SupabaseError("INVALID_RESPONSE");
    }
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
      out[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
    }
    return out;
  }
  try {
    const bin = atob(raw);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    throw new SupabaseError("INVALID_RESPONSE");
  }
}

export function bytesToPgBytea(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return `\\x${hex}`;
}

function isAuthError(status: number, body: string): boolean {
  return (
    status === 401 ||
    body.includes("PGRST303") ||
    body.includes("JWT expired") ||
    body.includes("NOT_AUTHENTICATED")
  );
}

function chunkIds(ids: string[], size = 50): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    out.push(ids.slice(i, i + size));
  }
  return out;
}

function optBytea(v: string | null | undefined): Uint8Array | null {
  return typeof v === "string" ? pgByteaToBytes(v) : null;
}

interface RemoteProfileDto {
  id: string;
  username: string;
  display_name: string;
  avatar_path: string | null;
  public_enc_key: string;
  public_sign_key: string;
  share_last_active?: boolean;
  last_active_at?: string | null;
  created_at: string;
  updated_at: string;
}

interface RemoteProfileKeyBackupDto {
  id: string;
  wrapped_priv_keys: string;
  kdf_salt: string;
  updated_at: string;
}

interface RemoteConversationDto {
  id: string;
  is_group: boolean;
  name: string | null;
  direct_pair_key: string | null;
  host_id: string | null;
  current_epoch: number;
  needs_rekey?: boolean;
  avatar_path?: string | null;
  topic_epoch?: number | null;
  topic_updated_by?: string | null;
  topic_nonce?: string | null;
  topic_ciphertext?: string | null;
  topic_signature?: string | null;
  topic_updated_at?: string | null;
  disappearing_ttl_seconds?: number | null;
  disappearing_updated_by?: string | null;
  disappearing_updated_at?: string | null;
  bg_id?: string | null;
  bg_epoch?: number | null;
  bg_updated_by?: string | null;
  bg_object_path?: string | null;
  bg_nonce?: string | null;
  bg_ciphertext?: string | null;
  bg_signature?: string | null;
  bg_updated_at?: string | null;
  created_at: string;
  updated_at: string;
}

interface RemoteKeyDto {
  conversation_id: string;
  epoch: number;
  recipient_id: string;
  distributor_id: string;
  ephemeral_pub_key: string;
  nonce: string;
  wrapped_key: string;
  signature: string;
  created_at: string;
}

interface RemoteMessageDto {
  id: string;
  conversation_id: string;
  sender_id: string;
  epoch: number;
  nonce: string | null;
  ciphertext: string | null;
  signature: string | null;
  media_object_path: string | null;
  is_edited: boolean;
  edited_at: string | null;
  is_removed: boolean;
  removed_at: string | null;
  expires_at?: string | null;
  created_at: string;
}

interface RemoteReactionDto {
  conversation_id: string;
  message_id: string;
  user_id: string;
  epoch: number;
  nonce: string;
  ciphertext: string;
  signature: string;
  updated_at: string;
}

interface RemotePollVoteDto {
  conversation_id: string;
  message_id: string;
  user_id: string;
  epoch: number;
  nonce: string;
  ciphertext: string;
  signature: string;
  updated_at: string;
}

interface RemotePollClosureDto {
  conversation_id: string;
  message_id: string;
  closed_by: string;
  epoch: number;
  signature: string;
  closed_at: string;
}

interface RemoteUserEncryptedStateDto {
  user_id: string;
  version: number;
  nonce: string;
  ciphertext: string;
  signature: string;
  updated_at: string;
}

interface RemoteUserStateUpsertRowDto {
  applied: boolean;
  version: number;
  nonce?: string | null;
  ciphertext?: string | null;
  signature?: string | null;
  updated_at?: string | null;
}

function mapProfile(v: RemoteProfileDto): ProfileRow {
  return {
    id: v.id,
    username: v.username,
    display_name: v.display_name,
    avatar_path: v.avatar_path,
    public_enc_key: pgByteaToBytes(v.public_enc_key),
    public_sign_key: pgByteaToBytes(v.public_sign_key),
    share_last_active: v.share_last_active ?? true,
    last_active_at: v.last_active_at ?? null,
    created_at: v.created_at,
    updated_at: v.updated_at,
  };
}

function mapKeyBackup(v: RemoteProfileKeyBackupDto): ProfileKeyBackupRow {
  return {
    id: v.id,
    wrapped_priv_keys: pgByteaToBytes(v.wrapped_priv_keys),
    kdf_salt: pgByteaToBytes(v.kdf_salt),
    updated_at: v.updated_at,
  };
}

function mapConversation(v: RemoteConversationDto): ConversationRow {
  return {
    id: v.id,
    is_group: v.is_group,
    name: v.name,
    direct_pair_key: v.direct_pair_key,
    host_id: v.host_id,
    current_epoch: v.current_epoch,
    needs_rekey: v.needs_rekey ?? false,
    avatar_path: v.avatar_path ?? null,
    topic_epoch: v.topic_epoch ?? null,
    topic_updated_by: v.topic_updated_by ?? null,
    topic_nonce: optBytea(v.topic_nonce),
    topic_ciphertext: optBytea(v.topic_ciphertext),
    topic_signature: optBytea(v.topic_signature),
    topic_updated_at: v.topic_updated_at ?? null,
    disappearing_ttl_seconds: v.disappearing_ttl_seconds ?? null,
    disappearing_updated_by: v.disappearing_updated_by ?? null,
    disappearing_updated_at: v.disappearing_updated_at ?? null,
    bg_id: v.bg_id ?? null,
    bg_epoch: v.bg_epoch ?? null,
    bg_updated_by: v.bg_updated_by ?? null,
    bg_object_path: v.bg_object_path ?? null,
    bg_nonce: optBytea(v.bg_nonce),
    bg_ciphertext: optBytea(v.bg_ciphertext),
    bg_signature: optBytea(v.bg_signature),
    bg_updated_at: v.bg_updated_at ?? null,
    created_at: v.created_at,
    updated_at: v.updated_at,
  };
}

function mapMemberKey(v: RemoteKeyDto): ConversationMemberKeyRow {
  return {
    conversation_id: v.conversation_id,
    epoch: v.epoch,
    recipient_id: v.recipient_id,
    distributor_id: v.distributor_id,
    ephemeral_pub_key: pgByteaToBytes(v.ephemeral_pub_key),
    nonce: pgByteaToBytes(v.nonce),
    wrapped_key: pgByteaToBytes(v.wrapped_key),
    signature: pgByteaToBytes(v.signature),
    created_at: v.created_at,
  };
}

function mapMessage(v: RemoteMessageDto): MessageRow {
  return {
    id: v.id,
    conversation_id: v.conversation_id,
    sender_id: v.sender_id,
    epoch: v.epoch,
    nonce: optBytea(v.nonce),
    ciphertext: optBytea(v.ciphertext),
    signature: optBytea(v.signature),
    media_object_path: v.media_object_path,
    is_edited: v.is_edited,
    edited_at: v.edited_at,
    is_removed: v.is_removed,
    removed_at: v.removed_at,
    expires_at: v.expires_at ?? null,
    created_at: v.created_at,
  };
}

function mapUserState(v: RemoteUserEncryptedStateDto): UserEncryptedStateRow {
  if (v.version < 1) throw new SupabaseError("INVALID_RESPONSE");
  return {
    user_id: v.user_id,
    version: v.version,
    nonce: pgByteaToBytes(v.nonce),
    ciphertext: pgByteaToBytes(v.ciphertext),
    signature: pgByteaToBytes(v.signature),
    updated_at: v.updated_at,
  };
}

function parseJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SupabaseError("INVALID_RESPONSE");
  }
}

export class SupabasePostgrestClient {
  private readonly cfg: SupabaseConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: SupabaseConfig, fetchImpl: typeof fetch = globalThis.fetch) {
    this.cfg = normalizeSupabaseConfig(config);
    this.fetchImpl = fetchImpl;
  }

  private async sendRaw(
    method: string,
    pathAndQuery: string,
    bearer: string,
    body?: unknown,
    extraHeaders?: Record<string, string>
  ): Promise<Response> {
    const url = `${this.cfg.url}/rest/v1/${pathAndQuery.replace(/^\/+/, "")}`;
    const headers: Record<string, string> = {
      apikey: this.cfg.anonKey,
      Authorization: `Bearer ${bearer}`,
      ...extraHeaders,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    try {
      return await this.fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new SupabaseError("NETWORK_ERROR");
    }
  }

  private async request(
    method: string,
    pathAndQuery: string,
    accessToken: string,
    body?: unknown,
    extraHeaders?: Record<string, string>
  ): Promise<{ status: number; text: string; headers: Headers }> {
    const resp = await this.sendRaw(method, pathAndQuery, accessToken, body, extraHeaders);
    let text = "";
    try {
      text = await resp.text();
    } catch {
      throw new SupabaseError("NETWORK_ERROR");
    }
    return { status: resp.status, text, headers: resp.headers };
  }

  private async anonRequest(
    method: string,
    pathAndQuery: string,
    body?: unknown,
    extraHeaders?: Record<string, string>
  ): Promise<{ status: number; text: string }> {
    const resp = await this.sendRaw(method, pathAndQuery, this.cfg.anonKey, body, extraHeaders);
    let text = "";
    try {
      text = await resp.text();
    } catch {
      throw new SupabaseError("NETWORK_ERROR");
    }
    return { status: resp.status, text };
  }

  private async exec(
    method: string,
    pathAndQuery: string,
    accessToken: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
    errOnFail: SupabaseError = new SupabaseError("INVALID_RESPONSE")
  ): Promise<string> {
    const { status, text } = await this.request(
      method,
      pathAndQuery,
      accessToken,
      body,
      extraHeaders
    );
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      throw errOnFail;
    }
    return text;
  }

  async postgrestGetJson<T>(
    pathAndQuery: string,
    accessToken: string,
    extraHeaders?: Record<string, string>
  ): Promise<T> {
    const { status, text } = await this.request("GET", pathAndQuery, accessToken, undefined, extraHeaders);
    if (isAuthError(status, text)) {
      throw new SupabaseError("AUTH_REJECTED", "JWT expired or unauthorized");
    }
    if (status < 200 || status >= 300) {
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return parseJson<T>(text);
  }

  async postgrestGetPaginated<T>(
    pathAndQuery: string,
    accessToken: string
  ): Promise<T[]> {
    const all: T[] = [];
    let offset = 0;
    while (true) {
      const range = `${offset}-${offset + POSTGREST_PAGE_SIZE - 1}`;
      const { status, text } = await this.request("GET", pathAndQuery, accessToken, undefined, {
        Range: range,
      });
      if (status === 416 && offset > 0) {
        break;
      }
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "JWT expired or unauthorized");
      }
      if (status < 200 || status >= 300) {
        throw new SupabaseError("INVALID_RESPONSE");
      }
      const page = parseJson<T[]>(text);
      all.push(...page);
      if (page.length < POSTGREST_PAGE_SIZE) {
        break;
      }
      offset += POSTGREST_PAGE_SIZE;
    }
    return all;
  }

  private async headContentRange(
    pathAndQuery: string,
    accessToken: string,
    extraHeaders?: Record<string, string>
  ): Promise<number> {
    const resp = await this.sendRaw("HEAD", pathAndQuery, accessToken, undefined, extraHeaders);
    if (!resp.ok) {
      throw new SupabaseError("FORBIDDEN", "cannot count unread messages");
    }
    const raw = resp.headers.get("content-range") ?? "";
    const last = raw.split("/").pop() ?? "";
    const parsed = Number.parseInt(last, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }

  // --- Profiles, Key Backups & Recovery ---

  async insertProfile(accessToken: string, profile: Pick<ProfileRow, "id" | "username" | "display_name" | "avatar_path" | "public_enc_key" | "public_sign_key">): Promise<void> {
    const { status } = await this.request("POST", "profiles", accessToken, {
      id: profile.id,
      username: profile.username,
      display_name: profile.display_name,
      avatar_path: profile.avatar_path,
      public_enc_key: bytesToPgBytea(profile.public_enc_key),
      public_sign_key: bytesToPgBytea(profile.public_sign_key),
    });
    if (status < 200 || status >= 300) {
      throw new SupabaseError("CONFLICT", "profile creation failed");
    }
  }

  async insertProfileKeyBackup(accessToken: string, backup: Pick<ProfileKeyBackupRow, "id" | "wrapped_priv_keys" | "kdf_salt">): Promise<void> {
    const { status } = await this.request("POST", "profile_key_backups", accessToken, {
      id: backup.id,
      wrapped_priv_keys: bytesToPgBytea(backup.wrapped_priv_keys),
      kdf_salt: bytesToPgBytea(backup.kdf_salt),
    });
    if (status < 200 || status >= 300) {
      throw new SupabaseError("CONFLICT", "key backup creation failed");
    }
  }

  async getProfileKeyBackup(accessToken: string, userId: string): Promise<ProfileKeyBackupRow> {
    const text = await this.exec(
      "GET",
      `profile_key_backups?id=eq.${userId}`,
      accessToken,
      undefined,
      undefined,
      new SupabaseError("NOT_FOUND", "key backup")
    );
    const rows = parseJson<RemoteProfileKeyBackupDto[]>(text);
    const row = rows.pop();
    if (!row) throw new SupabaseError("NOT_FOUND", "key backup");
    return mapKeyBackup(row);
  }

  async rpcSetRecoveryKeyBackup(
    accessToken: string,
    recoveryWrappedPrivKeys: Uint8Array,
    recoveryKdfSalt: Uint8Array,
    recoveryAuthToken: string
  ): Promise<string> {
    const text = await this.exec("POST", "rpc/set_recovery_key_backup", accessToken, {
      p_recovery_wrapped_priv_keys: bytesToPgBytea(recoveryWrappedPrivKeys),
      p_recovery_kdf_salt: bytesToPgBytea(recoveryKdfSalt),
      p_recovery_auth_token: recoveryAuthToken,
    });
    return parseJson<string>(text);
  }

  async rpcGetRecoveryKeyStatus(
    accessToken: string
  ): Promise<{ has_recovery_key: boolean; updated_at: string | null }> {
    const text = await this.exec("POST", "rpc/get_recovery_key_status", accessToken, {});
    const rows = parseJson<Array<{ has_recovery_key: boolean; updated_at: string | null }>>(text);
    return rows.pop() ?? { has_recovery_key: false, updated_at: null };
  }

  async rpcFetchRecoveryBackup(
    username: string,
    recoveryAuthToken: string
  ): Promise<{ user_id: string; wrapped_priv_keys: Uint8Array; kdf_salt: Uint8Array }> {
    const { status, text } = await this.anonRequest("POST", "rpc/fetch_recovery_backup", {
      p_username: username,
      p_recovery_auth_token: recoveryAuthToken,
    });
    if (status < 200 || status >= 300) {
      if (text.includes("RECOVERY_RATE_LIMITED")) {
        throw new SupabaseError("FORBIDDEN", "recovery rate limited");
      }
      throw new SupabaseError("AUTH_REJECTED", "invalid recovery key");
    }
    const rows = parseJson<
      Array<{
        status: string;
        user_id?: string | null;
        recovery_wrapped_priv_keys?: string | null;
        recovery_kdf_salt?: string | null;
      }>
    >(text);
    const row = rows.pop();
    if (!row) throw new SupabaseError("AUTH_REJECTED", "invalid recovery key");
    if (row.status === "rate_limited") {
      throw new SupabaseError("FORBIDDEN", "recovery rate limited");
    }
    if (row.status === "invalid_key") {
      throw new SupabaseError("AUTH_REJECTED", "invalid recovery key");
    }
    if (row.status !== "ok" || !row.user_id || !row.recovery_wrapped_priv_keys || !row.recovery_kdf_salt) {
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return {
      user_id: row.user_id,
      wrapped_priv_keys: pgByteaToBytes(row.recovery_wrapped_priv_keys),
      kdf_salt: pgByteaToBytes(row.recovery_kdf_salt),
    };
  }

  async rpcCompleteAccountRecovery(
    username: string,
    recoveryAuthToken: string,
    newAuthPassword: string,
    newWrappedPrivKeys: Uint8Array,
    newKdfSalt: Uint8Array
  ): Promise<string> {
    const { status, text } = await this.anonRequest("POST", "rpc/complete_account_recovery", {
      p_username: username,
      p_recovery_auth_token: recoveryAuthToken,
      p_new_auth_password: newAuthPassword,
      p_new_wrapped_priv_keys: bytesToPgBytea(newWrappedPrivKeys),
      p_new_kdf_salt: bytesToPgBytea(newKdfSalt),
    });
    if (status < 200 || status >= 300) {
      if (text.includes("RECOVERY_RATE_LIMITED")) {
        throw new SupabaseError("FORBIDDEN", "recovery rate limited");
      }
      throw new SupabaseError("AUTH_REJECTED", "invalid recovery key");
    }
    const rows = parseJson<Array<{ status: string; user_id?: string | null }>>(text);
    const row = rows.pop();
    if (!row) throw new SupabaseError("AUTH_REJECTED", "invalid recovery key");
    if (row.status === "rate_limited") {
      throw new SupabaseError("FORBIDDEN", "recovery rate limited");
    }
    if (row.status === "invalid_key") {
      throw new SupabaseError("AUTH_REJECTED", "invalid recovery key");
    }
    if (row.status !== "ok" || !row.user_id) {
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return row.user_id;
  }

  async rpcChangeAccountPassword(
    accessToken: string,
    currentAuthPassword: string,
    newAuthPassword: string,
    newWrappedPrivKeys: Uint8Array,
    newKdfSalt: Uint8Array
  ): Promise<void> {
    const { status, text } = await this.request("POST", "rpc/change_account_password", accessToken, {
      p_current_auth_password: currentAuthPassword,
      p_new_auth_password: newAuthPassword,
      p_new_wrapped_priv_keys: bytesToPgBytea(newWrappedPrivKeys),
      p_new_kdf_salt: bytesToPgBytea(newKdfSalt),
    });
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (text.includes("INVALID_CREDENTIALS") || status === 403) {
        throw new SupabaseError("AUTH_REJECTED", "current password is incorrect");
      }
      if (text.includes("KEY_BACKUP_NOT_FOUND")) {
        throw new SupabaseError("NOT_FOUND", "key backup");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
  }

  async getProfile(accessToken: string, userId: string): Promise<ProfileRow> {
    const text = await this.exec(
      "GET",
      `profiles?id=eq.${userId}`,
      accessToken,
      undefined,
      undefined,
      new SupabaseError("NOT_FOUND", "profile")
    );
    const rows = parseJson<RemoteProfileDto[]>(text);
    const row = rows.pop();
    if (!row) throw new SupabaseError("NOT_FOUND", "profile");
    return mapProfile(row);
  }

  async getProfilesByIds(accessToken: string, userIds: string[]): Promise<ProfileRow[]> {
    if (userIds.length === 0) return [];
    const pages = await Promise.all(
      chunkIds(userIds).map(async (chunk) => {
        const rows = await this.postgrestGetJson<RemoteProfileDto[]>(
          `profiles?id=in.(${chunk.join(",")})`,
          accessToken
        );
        return rows.map(mapProfile);
      })
    );
    return pages.flat();
  }

  async updateProfile(
    accessToken: string,
    userId: string,
    patch: { display_name?: string; avatar_path?: string }
  ): Promise<ProfileRow> {
    const body: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (patch.display_name !== undefined) body.display_name = patch.display_name;
    if (patch.avatar_path !== undefined) body.avatar_path = patch.avatar_path;
    const { status, text } = await this.request(
      "PATCH",
      `profiles?id=eq.${userId}`,
      accessToken,
      body,
      { Prefer: "return=representation" }
    );
    if (status < 200 || status >= 300) throw new SupabaseError("INVALID_RESPONSE");
    const rows = parseJson<RemoteProfileDto[]>(text);
    const row = rows.pop();
    if (!row) throw new SupabaseError("NOT_FOUND", "profile");
    return mapProfile(row);
  }

  async rpcSetLastActiveSharing(accessToken: string, enabled: boolean): Promise<void> {
    await this.exec("POST", "rpc/set_last_active_sharing", accessToken, { p_enabled: enabled });
  }

  async rpcTouchLastActive(accessToken: string): Promise<void> {
    await this.exec("POST", "rpc/touch_last_active", accessToken, {});
  }

  // --- Contacts, Requests & Blocks ---

  async rpcSendContactRequest(
    accessToken: string,
    targetUsername: string
  ): Promise<{ accepted: boolean; profile: ProfileRow }> {
    const { status, text } = await this.request("POST", "rpc/send_contact_request", accessToken, {
      target_username: targetUsername,
    });
    if (status === 404) throw new SupabaseError("NOT_FOUND", "No user found");
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (text.includes("USER_NOT_FOUND")) throw new SupabaseError("NOT_FOUND", "No user found");
      if (text.includes("CANNOT_ADD_SELF")) {
        throw new SupabaseError("CONFLICT", "cannot add yourself as a contact");
      }
      if (text.includes("CONTACT_BLOCKED") || status === 403) {
        throw new SupabaseError("FORBIDDEN", "cannot send contact request");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
    const dto = parseJson<{ status: string; profile: RemoteProfileDto }>(text);
    return { accepted: dto.status === "accepted", profile: mapProfile(dto.profile) };
  }

  async rpcRespondContactRequest(
    accessToken: string,
    requesterId: string,
    accept: boolean
  ): Promise<void> {
    const { status, text } = await this.request("POST", "rpc/respond_contact_request", accessToken, {
      p_requester_id: requesterId,
      p_action: accept ? "accept" : "decline",
    });
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (text.includes("REQUEST_NOT_FOUND") || status === 404) {
        throw new SupabaseError("NOT_FOUND", "contact request not found");
      }
      if (text.includes("CONTACT_BLOCKED") || status === 403) {
        throw new SupabaseError("FORBIDDEN", "cannot accept contact request");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
  }

  async rpcCancelContactRequest(accessToken: string, recipientId: string): Promise<void> {
    const { status, text } = await this.request("POST", "rpc/cancel_contact_request", accessToken, {
      p_recipient_id: recipientId,
    });
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (text.includes("REQUEST_NOT_FOUND") || status === 404) {
        throw new SupabaseError("NOT_FOUND", "contact request not found");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
  }

  async rpcRemoveContact(accessToken: string, contactId: string): Promise<void> {
    await this.exec("POST", "rpc/remove_contact", accessToken, { p_contact_id: contactId });
  }

  async rpcBlockUser(accessToken: string, targetUserId: string): Promise<void> {
    const { status, text } = await this.request("POST", "rpc/block_user", accessToken, {
      p_target_user_id: targetUserId,
    });
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (text.includes("CANNOT_BLOCK_SELF")) {
        throw new SupabaseError("CONFLICT", "cannot block yourself");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
  }

  async rpcUnblockUser(accessToken: string, targetUserId: string): Promise<void> {
    await this.exec("POST", "rpc/unblock_user", accessToken, { p_target_user_id: targetUserId });
  }

  async listContactRequests(accessToken: string, callerId: string): Promise<ContactRequestRow[]> {
    return this.postgrestGetJson<ContactRequestRow[]>(
      `contact_requests?or=(requester_id.eq.${callerId},recipient_id.eq.${callerId})&order=created_at.desc`,
      accessToken
    );
  }

  async listBlockedUsers(accessToken: string, callerId: string): Promise<BlockedUserRow[]> {
    return this.postgrestGetJson<BlockedUserRow[]>(
      `blocked_users?blocker_id=eq.${callerId}&order=created_at.desc`,
      accessToken
    );
  }

  async listContacts(accessToken: string, callerId: string): Promise<ProfileRow[]> {
    const joins = await this.postgrestGetPaginated<{ contact_id: string }>(
      `contacts?user_id=eq.${callerId}&select=contact_id&order=contact_id.asc`,
      accessToken
    );
    if (joins.length === 0) return [];
    return this.getProfilesByIds(
      accessToken,
      joins.map((j) => j.contact_id)
    );
  }

  // --- Conversations, Keys & Group Lifecycle ---

  async createConversation(
    accessToken: string,
    conv: { id: string; is_group: boolean; name: string | null; direct_pair_key: string | null },
    memberIds: string[],
    wrappedKeys: WrappedKeyRpcItem[]
  ): Promise<ConversationRow> {
    const { status, text } = await this.request(
      "POST",
      "rpc/create_conversation_with_keys",
      accessToken,
      {
        conv_id: conv.id,
        p_is_group: conv.is_group,
        p_name: conv.name,
        p_direct_pair_key: conv.direct_pair_key,
        p_member_ids: memberIds,
        p_wrapped_keys: wrappedKeys,
      }
    );
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (status === 403 || text.includes("CONTACT_REQUIRED") || text.includes("42501")) {
        throw new SupabaseError("FORBIDDEN", "cannot create conversation");
      }
      throw new SupabaseError("CONFLICT", "conversation creation failed");
    }
    return mapConversation(parseJson<RemoteConversationDto>(text));
  }

  async findDirectConversation(
    accessToken: string,
    directPairKey: string
  ): Promise<ConversationRow | null> {
    const rows = await this.postgrestGetJson<RemoteConversationDto[]>(
      `conversations?direct_pair_key=eq.${directPairKey}`,
      accessToken
    );
    return rows.length > 0 ? mapConversation(rows[0]) : null;
  }

  async listConversationsForUser(accessToken: string): Promise<ConversationRow[]> {
    const text = await this.exec("POST", "rpc/list_conversations_for_user", accessToken, {});
    return parseJson<RemoteConversationDto[]>(text).map(mapConversation);
  }

  async getConversationById(accessToken: string, conversationId: string): Promise<ConversationRow> {
    const text = await this.exec(
      "GET",
      `conversations?id=eq.${conversationId}`,
      accessToken,
      undefined,
      undefined,
      new SupabaseError("NOT_FOUND", "conversation")
    );
    const rows = parseJson<RemoteConversationDto[]>(text);
    const row = rows.pop();
    if (!row) throw new SupabaseError("NOT_FOUND", "conversation");
    return mapConversation(row);
  }

  async listConversationMembers(
    accessToken: string,
    conversationId: string
  ): Promise<ConversationMemberRow[]> {
    return this.postgrestGetPaginated<ConversationMemberRow>(
      `conversation_members?conversation_id=eq.${conversationId}&order=joined_at.asc,user_id.asc`,
      accessToken
    );
  }

  async listConversationMembersForConversations(
    accessToken: string,
    conversationIds: string[]
  ): Promise<ConversationMemberRow[]> {
    if (conversationIds.length === 0) return [];
    const pages = await Promise.all(
      chunkIds(conversationIds).map((chunk) =>
        this.postgrestGetPaginated<ConversationMemberRow>(
          `conversation_members?conversation_id=in.(${chunk.join(",")})&order=conversation_id.asc,user_id.asc`,
          accessToken
        )
      )
    );
    return pages.flat();
  }

  async listMemberKeysForRecipient(
    accessToken: string,
    conversationId: string,
    recipientId: string
  ): Promise<ConversationMemberKeyRow[]> {
    const dtos = await this.postgrestGetPaginated<RemoteKeyDto>(
      `conversation_member_keys?conversation_id=eq.${conversationId}&recipient_id=eq.${recipientId}&order=epoch.asc`,
      accessToken
    );
    return dtos.map(mapMemberKey);
  }

  async listMemberKeysForConversations(
    accessToken: string,
    conversationIds: string[],
    recipientId: string
  ): Promise<ConversationMemberKeyRow[]> {
    if (conversationIds.length === 0) return [];
    const pages = await Promise.all(
      chunkIds(conversationIds).map(async (chunk) => {
        const dtos = await this.postgrestGetPaginated<RemoteKeyDto>(
          `conversation_member_keys?conversation_id=in.(${chunk.join(",")})&recipient_id=eq.${recipientId}&order=conversation_id.asc,epoch.asc,recipient_id.asc`,
          accessToken
        );
        return dtos.map(mapMemberKey);
      })
    );
    return pages.flat();
  }

  async renameGroup(
    accessToken: string,
    conversationId: string,
    newName: string,
    notice?: EncryptedNoticeInput
  ): Promise<ConversationRow> {
    const body: Record<string, unknown> = { conv_id: conversationId, new_name: newName };
    if (notice) {
      body.p_notice_id = notice.notice_id;
      body.p_epoch = notice.epoch;
      body.p_nonce = bytesToPgBytea(notice.nonce);
      body.p_ciphertext = bytesToPgBytea(notice.ciphertext);
      body.p_signature = bytesToPgBytea(notice.signature);
    }
    const { status, text } = await this.request("POST", "rpc/rename_group_conversation", accessToken, body);
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (text.includes("REKEY_REQUIRED")) throw new SupabaseError("CONFLICT", "REKEY_REQUIRED");
      if (status === 403 || text.includes("FORBIDDEN") || text.includes("NOT_A_MEMBER") || text.includes("42501")) {
        throw new SupabaseError("FORBIDDEN", "cannot rename group");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return mapConversation(parseJson<RemoteConversationDto>(text));
  }

  async addGroupMemberWithKeys(
    accessToken: string,
    conversationId: string,
    targetUserId: string,
    historicalKeys: HistoricalWrappedKeyRpcItem[]
  ): Promise<void> {
    const { status, text } = await this.request("POST", "rpc/add_group_member_with_keys", accessToken, {
      p_conversation_id: conversationId,
      p_target_user_id: targetUserId,
      p_wrapped_keys: historicalKeys,
    });
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (status === 409 || text.includes("23505") || text.includes("ALREADY_A_MEMBER")) {
        throw new SupabaseError("CONFLICT", "member already in group");
      }
      if (
        status === 403 ||
        text.includes("FORBIDDEN") ||
        text.includes("CONTACT_REQUIRED") ||
        text.includes("USER_BLOCKED")
      ) {
        throw new SupabaseError("FORBIDDEN", "cannot add member");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
  }

  async rpcRemoveOrLeaveGroupMember(
    accessToken: string,
    conversationId: string,
    targetUserId: string,
    newEpoch: number | null,
    newWrappedKeys: WrappedKeyRpcItem[]
  ): Promise<void> {
    await this.exec(
      "POST",
      "rpc/remove_or_leave_group_member",
      accessToken,
      {
        conv_id: conversationId,
        target_user_id: targetUserId,
        new_epoch: newEpoch,
        new_wrapped_keys: newWrappedKeys,
      },
      undefined,
      new SupabaseError("FORBIDDEN", "cannot remove or leave member")
    );
  }

  async rpcRotateGroupEpochKey(
    accessToken: string,
    conversationId: string,
    expectedEpoch: number,
    newWrappedKeys: WrappedKeyRpcItem[]
  ): Promise<ConversationRow> {
    const text = await this.exec(
      "POST",
      "rpc/rotate_group_epoch_key",
      accessToken,
      {
        conv_id: conversationId,
        expected_epoch: expectedEpoch,
        new_wrapped_keys: newWrappedKeys,
      },
      undefined,
      new SupabaseError("FORBIDDEN", "cannot rotate group epoch key")
    );
    return mapConversation(parseJson<RemoteConversationDto>(text));
  }

  async rpcUpdateGroupAvatar(
    accessToken: string,
    conversationId: string,
    avatarPath: string | null,
    notice?: EncryptedNoticeInput
  ): Promise<ConversationRow> {
    const body: Record<string, unknown> = {
      p_conv_id: conversationId,
      p_avatar_path: avatarPath,
    };
    if (notice) {
      body.p_notice_id = notice.notice_id;
      body.p_epoch = notice.epoch;
      body.p_nonce = bytesToPgBytea(notice.nonce);
      body.p_ciphertext = bytesToPgBytea(notice.ciphertext);
      body.p_signature = bytesToPgBytea(notice.signature);
    }
    const { status, text } = await this.request("POST", "rpc/update_group_avatar", accessToken, body);
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (text.includes("REKEY_REQUIRED")) throw new SupabaseError("CONFLICT", "REKEY_REQUIRED");
      if (status === 403 || text.includes("FORBIDDEN") || text.includes("42501")) {
        throw new SupabaseError("FORBIDDEN", "cannot update group avatar");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return mapConversation(parseJson<RemoteConversationDto>(text));
  }

  async rpcUpdateGroupTopic(
    accessToken: string,
    conversationId: string,
    topicEpoch: number | null,
    topicNonce: Uint8Array | null,
    topicCiphertext: Uint8Array | null,
    topicSignature: Uint8Array | null
  ): Promise<ConversationRow> {
    const { status, text } = await this.request("POST", "rpc/update_group_topic", accessToken, {
      p_conv_id: conversationId,
      p_topic_epoch: topicEpoch,
      p_topic_nonce: topicNonce ? bytesToPgBytea(topicNonce) : null,
      p_topic_ciphertext: topicCiphertext ? bytesToPgBytea(topicCiphertext) : null,
      p_topic_signature: topicSignature ? bytesToPgBytea(topicSignature) : null,
    });
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (text.includes("REKEY_REQUIRED")) throw new SupabaseError("CONFLICT", "REKEY_REQUIRED");
      if (status === 403 || text.includes("FORBIDDEN") || text.includes("42501")) {
        throw new SupabaseError("FORBIDDEN", "cannot update group topic");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return mapConversation(parseJson<RemoteConversationDto>(text));
  }

  async rpcSetConversationDisappearingTimer(
    accessToken: string,
    conversationId: string,
    ttlSeconds: number | null,
    notice: EncryptedNoticeInput
  ): Promise<ConversationRow> {
    const { status, text } = await this.request(
      "POST",
      "rpc/set_conversation_disappearing_timer",
      accessToken,
      {
        p_conv_id: conversationId,
        p_ttl_seconds: ttlSeconds,
        p_notice_id: notice.notice_id,
        p_epoch: notice.epoch,
        p_nonce: bytesToPgBytea(notice.nonce),
        p_ciphertext: bytesToPgBytea(notice.ciphertext),
        p_signature: bytesToPgBytea(notice.signature),
      }
    );
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (text.includes("REKEY_REQUIRED")) throw new SupabaseError("CONFLICT", "REKEY_REQUIRED");
      if (status === 404 || text.includes("NOT_FOUND") || text.includes("P0002")) {
        throw new SupabaseError("NOT_FOUND", "conversation");
      }
      if (status === 403 || text.includes("FORBIDDEN") || text.includes("42501")) {
        throw new SupabaseError("FORBIDDEN", "cannot update disappearing timer");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return mapConversation(parseJson<RemoteConversationDto>(text));
  }

  async rpcSetConversationBackground(
    accessToken: string,
    conversationId: string,
    bg: {
      bg_id: string | null;
      bg_epoch: number | null;
      bg_object_path: string | null;
      bg_nonce: Uint8Array | null;
      bg_ciphertext: Uint8Array | null;
      bg_signature: Uint8Array | null;
    },
    notice: EncryptedNoticeInput
  ): Promise<ConversationRow> {
    const { status, text } = await this.request("POST", "rpc/set_conversation_background", accessToken, {
      p_conv_id: conversationId,
      p_bg_id: bg.bg_id,
      p_bg_epoch: bg.bg_epoch,
      p_bg_object_path: bg.bg_object_path,
      p_bg_nonce: bg.bg_nonce ? bytesToPgBytea(bg.bg_nonce) : null,
      p_bg_ciphertext: bg.bg_ciphertext ? bytesToPgBytea(bg.bg_ciphertext) : null,
      p_bg_signature: bg.bg_signature ? bytesToPgBytea(bg.bg_signature) : null,
      p_notice_id: notice.notice_id,
      p_notice_epoch: notice.epoch,
      p_notice_nonce: bytesToPgBytea(notice.nonce),
      p_notice_ciphertext: bytesToPgBytea(notice.ciphertext),
      p_notice_signature: bytesToPgBytea(notice.signature),
    });
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (text.includes("REKEY_REQUIRED")) throw new SupabaseError("CONFLICT", "REKEY_REQUIRED");
      if (status === 404 || text.includes("NOT_FOUND") || text.includes("P0002")) {
        throw new SupabaseError("NOT_FOUND", "conversation");
      }
      if (status === 403 || text.includes("FORBIDDEN") || text.includes("42501")) {
        throw new SupabaseError("FORBIDDEN", "cannot update chat background");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return mapConversation(parseJson<RemoteConversationDto>(text));
  }

  // --- Messages, Reads, Pins, Reactions, Polls & Unread ---

  async insertMessage(
    accessToken: string,
    msg: Pick<
      MessageRow,
      | "id"
      | "conversation_id"
      | "sender_id"
      | "epoch"
      | "nonce"
      | "ciphertext"
      | "signature"
      | "media_object_path"
      | "expires_at"
    >
  ): Promise<MessageRow> {
    const { status, text } = await this.request(
      "POST",
      "messages",
      accessToken,
      {
        id: msg.id,
        conversation_id: msg.conversation_id,
        sender_id: msg.sender_id,
        epoch: msg.epoch,
        nonce: msg.nonce ? bytesToPgBytea(msg.nonce) : null,
        ciphertext: msg.ciphertext ? bytesToPgBytea(msg.ciphertext) : null,
        signature: msg.signature ? bytesToPgBytea(msg.signature) : null,
        media_object_path: msg.media_object_path,
        expires_at: msg.expires_at,
      },
      { Prefer: "return=representation" }
    );
    if (status < 200 || status >= 300) {
      throw new SupabaseError("FORBIDDEN", "message send rejected");
    }
    const rows = parseJson<RemoteMessageDto[]>(text);
    const row = rows.pop();
    if (!row) throw new SupabaseError("INVALID_RESPONSE");
    return mapMessage(row);
  }

  async listMessages(
    accessToken: string,
    conversationId: string,
    limit: number,
    before?: string | null,
    beforeId?: string | null
  ): Promise<MessageRow[]> {
    const clamped = Math.max(1, Math.min(100, Math.floor(limit)));
    const params = new URLSearchParams({
      conversation_id: `eq.${conversationId}`,
      order: "created_at.desc,id.desc",
      limit: String(clamped),
    });
    if (before) {
      if (beforeId) {
        params.set("or", `(created_at.lt.${before},and(created_at.eq.${before},id.lt.${beforeId}))`);
      } else {
        params.set("created_at", `lt.${before}`);
      }
    }
    const rows = await this.postgrestGetJson<RemoteMessageDto[]>(
      `messages?${params.toString()}`,
      accessToken
    );
    return rows.map(mapMessage).reverse();
  }

  async listMessagesAround(
    accessToken: string,
    conversationId: string,
    targetMessageId: string,
    windowSize: number
  ): Promise<MessageRow[]> {
    const clamped = Math.max(10, Math.min(100, Math.floor(windowSize)));
    const halfBefore = Math.max(1, Math.floor(clamped / 2));
    const halfAfter = Math.max(1, clamped - halfBefore);
    const target = await this.getMessage(accessToken, targetMessageId);
    if (target.conversation_id !== conversationId) {
      throw new SupabaseError("NOT_FOUND", "message not in conversation");
    }
    const beforeParams = new URLSearchParams({
      conversation_id: `eq.${conversationId}`,
      or: `(created_at.lt.${target.created_at},and(created_at.eq.${target.created_at},id.lte.${target.id}))`,
      order: "created_at.desc,id.desc",
      limit: String(halfBefore),
    });
    const afterParams = new URLSearchParams({
      conversation_id: `eq.${conversationId}`,
      or: `(created_at.gt.${target.created_at},and(created_at.eq.${target.created_at},id.gt.${target.id}))`,
      order: "created_at.asc,id.asc",
      limit: String(halfAfter),
    });
    const [beforeDtos, afterDtos] = await Promise.all([
      this.postgrestGetJson<RemoteMessageDto[]>(`messages?${beforeParams.toString()}`, accessToken),
      this.postgrestGetJson<RemoteMessageDto[]>(`messages?${afterParams.toString()}`, accessToken),
    ]);
    const out = beforeDtos.map(mapMessage).reverse();
    const seen = new Set(out.map((m) => m.id));
    for (const dto of afterDtos) {
      if (!seen.has(dto.id)) {
        out.push(mapMessage(dto));
      }
    }
    return out;
  }

  async rpcGetLatestMessagesForUser(accessToken: string): Promise<MessageRow[]> {
    const text = await this.exec("POST", "rpc/get_latest_messages_for_user", accessToken, {});
    return parseJson<RemoteMessageDto[]>(text).map(mapMessage);
  }

  async getMessage(accessToken: string, messageId: string): Promise<MessageRow> {
    const { status, text } = await this.request("GET", `messages?id=eq.${messageId}`, accessToken);
    if (status < 200 || status >= 300) throw new SupabaseError("NOT_FOUND", "message");
    const rows = parseJson<RemoteMessageDto[]>(text);
    const row = rows.pop();
    if (!row) throw new SupabaseError("NOT_FOUND", "message");
    return mapMessage(row);
  }

  async getMessagesByIds(accessToken: string, messageIds: string[]): Promise<MessageRow[]> {
    if (messageIds.length === 0) return [];
    const pages = await Promise.all(
      chunkIds(messageIds).map(async (chunk) => {
        const dtos = await this.postgrestGetJson<RemoteMessageDto[]>(
          `messages?id=in.(${chunk.join(",")})`,
          accessToken
        );
        return dtos.map(mapMessage);
      })
    );
    return pages.flat();
  }

  async updateEditedMessage(
    accessToken: string,
    callerId: string,
    messageId: string,
    nonce: Uint8Array,
    ciphertext: Uint8Array,
    signature: Uint8Array
  ): Promise<MessageRow> {
    const { status, text } = await this.request(
      "PATCH",
      `messages?id=eq.${messageId}&sender_id=eq.${callerId}&is_removed=eq.false`,
      accessToken,
      {
        nonce: bytesToPgBytea(nonce),
        ciphertext: bytesToPgBytea(ciphertext),
        signature: bytesToPgBytea(signature),
        is_edited: true,
        edited_at: new Date().toISOString(),
      },
      { Prefer: "return=representation" }
    );
    if (status < 200 || status >= 300) {
      throw new SupabaseError("FORBIDDEN", "cannot edit message");
    }
    const rows = parseJson<RemoteMessageDto[]>(text);
    const row = rows.pop();
    if (!row) throw new SupabaseError("FORBIDDEN", "cannot edit message");
    return mapMessage(row);
  }

  async rpcRemoveSentMessage(accessToken: string, messageId: string): Promise<string | null> {
    const { status, text } = await this.request("POST", "rpc/remove_sent_message", accessToken, {
      msg_id: messageId,
    });
    if (status < 200 || status >= 300) {
      throw new SupabaseError("FORBIDDEN", "cannot remove message");
    }
    return parseJson<string | null>(text);
  }

  async rpcRemoveSentMessagesBatch(
    accessToken: string,
    conversationId: string,
    messageIds: string[]
  ): Promise<Array<{ id: string; media_object_path: string | null }>> {
    if (messageIds.length === 0 || messageIds.length > 100) {
      throw new SupabaseError("CONFLICT", "BATCH_LIMIT_EXCEEDED");
    }
    const { status, text } = await this.request(
      "POST",
      "rpc/remove_sent_messages_batch",
      accessToken,
      {
        p_conversation_id: conversationId,
        p_message_ids: messageIds,
      }
    );
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (text.includes("BATCH_LIMIT_EXCEEDED")) {
        throw new SupabaseError("CONFLICT", "BATCH_LIMIT_EXCEEDED");
      }
      throw new SupabaseError("FORBIDDEN", "cannot remove messages");
    }
    return parseJson<Array<{ id: string; media_object_path: string | null }>>(text);
  }

  async upsertMessageReads(accessToken: string, reads: MessageReadRow[]): Promise<void> {
    if (reads.length === 0) return;
    const { status } = await this.request("POST", "message_reads", accessToken, reads, {
      Prefer: "resolution=ignore-duplicates",
    });
    if (status < 200 || status >= 300) throw new SupabaseError("INVALID_RESPONSE");
  }

  async listMessageReadsForMessages(
    accessToken: string,
    conversationId: string,
    messageIds: string[]
  ): Promise<MessageReadRow[]> {
    if (messageIds.length === 0) return [];
    const pages = await Promise.all(
      chunkIds(messageIds).map((chunk) =>
        this.postgrestGetPaginated<MessageReadRow>(
          `message_reads?conversation_id=eq.${conversationId}&message_id=in.(${chunk.join(",")})&order=message_id.asc,user_id.asc`,
          accessToken
        )
      )
    );
    return pages.flat();
  }

  async listUserReadMessageIds(
    accessToken: string,
    conversationId: string,
    userId: string,
    messageIds: string[]
  ): Promise<Set<string>> {
    if (messageIds.length === 0) return new Set();
    const pages = await Promise.all(
      chunkIds(messageIds).map((chunk) =>
        this.postgrestGetJson<Array<{ message_id: string }>>(
          `message_reads?conversation_id=eq.${conversationId}&user_id=eq.${userId}&message_id=in.(${chunk.join(",")})&select=message_id`,
          accessToken
        )
      )
    );
    return new Set(pages.flat().map((r) => r.message_id));
  }

  async rpcMarkConversationReadUpTo(
    accessToken: string,
    conversationId: string,
    upToMessageId: string
  ): Promise<number> {
    const { status, text } = await this.request(
      "POST",
      "rpc/mark_conversation_read_up_to",
      accessToken,
      {
        p_conversation_id: conversationId,
        p_up_to_message_id: upToMessageId,
      }
    );
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (status === 403 || text.includes("NOT_A_MEMBER")) {
        throw new SupabaseError("FORBIDDEN", "not a member of conversation");
      }
      if (status === 404 || text.includes("MESSAGE_NOT_FOUND")) {
        throw new SupabaseError("NOT_FOUND", "message not found in conversation");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return Math.max(0, parseJson<number>(text));
  }

  async rpcMarkAllConversationsRead(accessToken: string): Promise<number> {
    const text = await this.exec("POST", "rpc/mark_all_conversations_read", accessToken, {});
    return Math.max(0, parseJson<number>(text));
  }

  async rpcGetUnreadCounts(accessToken: string): Promise<Record<string, number>> {
    const text = await this.exec("POST", "rpc/get_unread_counts", accessToken, {});
    const rows = parseJson<Array<{ conversation_id: string; unread_count: number }>>(text);
    const out: Record<string, number> = {};
    for (const r of rows) {
      out[r.conversation_id] = Math.max(0, r.unread_count);
    }
    return out;
  }

  async countUnreadMessagesAfter(
    accessToken: string,
    conversationId: string,
    userId: string,
    createdAt: string,
    messageId: string
  ): Promise<number> {
    const nowTs = new Date().toISOString();
    const params = new URLSearchParams({
      conversation_id: `eq.${conversationId}`,
      sender_id: `neq.${userId}`,
      is_removed: "eq.false",
      and: `(or(created_at.gt.${createdAt},and(created_at.eq.${createdAt},id.gt.${messageId})),or(expires_at.is.null,expires_at.gt.${nowTs}))`,
    });
    return this.headContentRange(`messages?${params.toString()}`, accessToken, {
      Prefer: "count=exact",
    });
  }

  async rpcCountUnreadAfterWatermarks(
    accessToken: string,
    watermarks: Record<string, LocalReadWatermark>
  ): Promise<Record<string, number>> {
    if (Object.keys(watermarks).length === 0) return {};
    const text = await this.exec("POST", "rpc/count_unread_after_watermarks", accessToken, {
      p_watermarks: watermarks,
    });
    const rows = parseJson<Array<{ conversation_id: string; unread_count: number }>>(text);
    const out: Record<string, number> = {};
    for (const r of rows) {
      out[r.conversation_id] = Math.max(0, r.unread_count);
    }
    return out;
  }

  async rpcPurgeExpiredMessages(
    accessToken: string,
    conversationId: string | null
  ): Promise<Array<{ id: string; conversation_id: string; media_object_path: string | null }>> {
    const { status, text } = await this.request("POST", "rpc/purge_expired_messages", accessToken, {
      p_conv_id: conversationId,
    });
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (status === 403 || text.includes("FORBIDDEN") || text.includes("42501")) {
        throw new SupabaseError("FORBIDDEN", "cannot purge expired messages");
      }
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return parseJson<Array<{ id: string; conversation_id: string; media_object_path: string | null }>>(text);
  }

  async pinMessage(
    accessToken: string,
    callerId: string,
    conversationId: string,
    messageId: string
  ): Promise<PinnedMessageRow> {
    const { status, text } = await this.request(
      "POST",
      "pinned_messages?on_conflict=conversation_id,message_id",
      accessToken,
      { conversation_id: conversationId, message_id: messageId, pinned_by: callerId },
      { Prefer: "resolution=merge-duplicates,return=representation" }
    );
    if (status < 200 || status >= 300) throw new SupabaseError("FORBIDDEN", "cannot pin message");
    const rows = parseJson<PinnedMessageRow[]>(text);
    const row = rows.pop();
    if (!row) throw new SupabaseError("INVALID_RESPONSE");
    return row;
  }

  async unpinMessage(
    accessToken: string,
    conversationId: string,
    messageId: string
  ): Promise<void> {
    const { status } = await this.request(
      "DELETE",
      `pinned_messages?conversation_id=eq.${conversationId}&message_id=eq.${messageId}`,
      accessToken
    );
    if (status < 200 || status >= 300) throw new SupabaseError("FORBIDDEN", "cannot unpin message");
  }

  async listPinnedMessages(accessToken: string, conversationId: string): Promise<PinnedMessageRow[]> {
    return this.postgrestGetJson<PinnedMessageRow[]>(
      `pinned_messages?conversation_id=eq.${conversationId}&order=pinned_at.desc`,
      accessToken
    );
  }

  async listReactionsForMessages(
    accessToken: string,
    conversationId: string,
    messageIds: string[]
  ): Promise<MessageReactionRow[]> {
    if (messageIds.length === 0) return [];
    const pages = await Promise.all(
      chunkIds(messageIds).map(async (chunk) => {
        const dtos = await this.postgrestGetPaginated<RemoteReactionDto>(
          `message_reactions?conversation_id=eq.${conversationId}&message_id=in.(${chunk.join(",")})&select=*&order=message_id.asc,user_id.asc`,
          accessToken
        );
        return dtos.map((dto) => ({
          conversation_id: dto.conversation_id,
          message_id: dto.message_id,
          user_id: dto.user_id,
          epoch: dto.epoch,
          nonce: pgByteaToBytes(dto.nonce),
          ciphertext: pgByteaToBytes(dto.ciphertext),
          signature: pgByteaToBytes(dto.signature),
          updated_at: dto.updated_at,
        }));
      })
    );
    return pages.flat();
  }

  async upsertMessageReaction(accessToken: string, row: MessageReactionRow): Promise<void> {
    const { status, text } = await this.request(
      "POST",
      "message_reactions?on_conflict=conversation_id,message_id,user_id",
      accessToken,
      {
        conversation_id: row.conversation_id,
        message_id: row.message_id,
        user_id: row.user_id,
        epoch: row.epoch,
        nonce: bytesToPgBytea(row.nonce),
        ciphertext: bytesToPgBytea(row.ciphertext),
        signature: bytesToPgBytea(row.signature),
        updated_at: row.updated_at,
      },
      { Prefer: "resolution=merge-duplicates" }
    );
    if (status < 200 || status >= 300) {
      if (isAuthError(status, text)) {
        throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
      }
      if (status === 403) throw new SupabaseError("FORBIDDEN", "reaction not permitted");
      throw new SupabaseError("INVALID_RESPONSE");
    }
  }

  async deleteMessageReaction(
    accessToken: string,
    conversationId: string,
    messageId: string,
    userId: string
  ): Promise<void> {
    await this.exec(
      "DELETE",
      `message_reactions?conversation_id=eq.${conversationId}&message_id=eq.${messageId}&user_id=eq.${userId}`,
      accessToken,
      undefined,
      undefined,
      new SupabaseError("FORBIDDEN", "cannot delete reaction")
    );
  }

  async listPollVotesForMessages(
    accessToken: string,
    conversationId: string,
    messageIds: string[]
  ): Promise<PollVoteRow[]> {
    if (messageIds.length === 0) return [];
    const pages = await Promise.all(
      chunkIds(messageIds).map(async (chunk) => {
        const dtos = await this.postgrestGetPaginated<RemotePollVoteDto>(
          `poll_votes?conversation_id=eq.${conversationId}&message_id=in.(${chunk.join(",")})&select=*&order=message_id.asc,user_id.asc`,
          accessToken
        );
        return dtos.map((dto) => ({
          conversation_id: dto.conversation_id,
          message_id: dto.message_id,
          user_id: dto.user_id,
          epoch: dto.epoch,
          nonce: pgByteaToBytes(dto.nonce),
          ciphertext: pgByteaToBytes(dto.ciphertext),
          signature: pgByteaToBytes(dto.signature),
          updated_at: dto.updated_at,
        }));
      })
    );
    return pages.flat();
  }

  async upsertPollVote(accessToken: string, row: PollVoteRow): Promise<void> {
    await this.exec(
      "POST",
      "poll_votes?on_conflict=conversation_id,message_id,user_id",
      accessToken,
      {
        conversation_id: row.conversation_id,
        message_id: row.message_id,
        user_id: row.user_id,
        epoch: row.epoch,
        nonce: bytesToPgBytea(row.nonce),
        ciphertext: bytesToPgBytea(row.ciphertext),
        signature: bytesToPgBytea(row.signature),
        updated_at: row.updated_at,
      },
      { Prefer: "resolution=merge-duplicates" },
      new SupabaseError("FORBIDDEN", "cannot upsert poll vote")
    );
  }

  async deletePollVote(
    accessToken: string,
    conversationId: string,
    messageId: string,
    userId: string
  ): Promise<void> {
    await this.exec(
      "DELETE",
      `poll_votes?conversation_id=eq.${conversationId}&message_id=eq.${messageId}&user_id=eq.${userId}`,
      accessToken,
      undefined,
      undefined,
      new SupabaseError("FORBIDDEN", "cannot delete poll vote")
    );
  }

  async listPollClosuresForMessages(
    accessToken: string,
    conversationId: string,
    messageIds: string[]
  ): Promise<PollClosureRow[]> {
    if (messageIds.length === 0) return [];
    const pages = await Promise.all(
      chunkIds(messageIds).map(async (chunk) => {
        const dtos = await this.postgrestGetJson<RemotePollClosureDto[]>(
          `poll_closures?conversation_id=eq.${conversationId}&message_id=in.(${chunk.join(",")})&select=*`,
          accessToken
        );
        return dtos.map((dto) => ({
          conversation_id: dto.conversation_id,
          message_id: dto.message_id,
          closed_by: dto.closed_by,
          epoch: dto.epoch,
          signature: pgByteaToBytes(dto.signature),
          closed_at: dto.closed_at,
        }));
      })
    );
    return pages.flat();
  }

  async insertPollClosure(accessToken: string, row: PollClosureRow): Promise<void> {
    await this.exec(
      "POST",
      "poll_closures",
      accessToken,
      {
        conversation_id: row.conversation_id,
        message_id: row.message_id,
        closed_by: row.closed_by,
        epoch: row.epoch,
        signature: bytesToPgBytea(row.signature),
        closed_at: row.closed_at,
      },
      undefined,
      new SupabaseError("FORBIDDEN", "cannot close poll")
    );
  }

  // --- Encrypted User State Sync ---

  async fetchUserEncryptedState(
    accessToken: string,
    userId: string
  ): Promise<UserEncryptedStateRow | null> {
    const rows = await this.postgrestGetJson<RemoteUserEncryptedStateDto[]>(
      `user_encrypted_state?user_id=eq.${userId}&limit=1`,
      accessToken
    );
    return rows.length > 0 ? mapUserState(rows[0]) : null;
  }

  async upsertUserEncryptedState(
    accessToken: string,
    userId: string,
    expectedVersion: number,
    env: EncryptedUserStateEnvelope
  ): Promise<UserStateUpsertResult> {
    const { status, text } = await this.request(
      "POST",
      "rpc/upsert_user_encrypted_state",
      accessToken,
      {
        p_expected_version: expectedVersion,
        p_nonce: bytesToPgBytea(env.nonce),
        p_ciphertext: bytesToPgBytea(env.ciphertext),
        p_signature: bytesToPgBytea(env.signature),
      }
    );
    if (isAuthError(status, text)) {
      throw new SupabaseError("AUTH_REJECTED", "session expired, please log in again");
    }
    if (status < 200 || status >= 300) throw new SupabaseError("INVALID_RESPONSE");
    const rows = parseJson<RemoteUserStateUpsertRowDto[]>(text);
    const dto = rows[0];
    if (!dto || dto.version < 0) throw new SupabaseError("INVALID_RESPONSE");
    const row: UserEncryptedStateRow | null =
      dto.version === 0
        ? null
        : (() => {
            if (!dto.nonce || !dto.ciphertext || !dto.signature || !dto.updated_at) {
              throw new SupabaseError("INVALID_RESPONSE");
            }
            return {
              user_id: userId,
              version: dto.version,
              nonce: pgByteaToBytes(dto.nonce),
              ciphertext: pgByteaToBytes(dto.ciphertext),
              signature: pgByteaToBytes(dto.signature),
              updated_at: dto.updated_at,
            };
          })();
    return { applied: dto.applied, version: dto.version, row };
  }

  // --- Web Push Subscriptions & Mute/DND Metadata ---

  async upsertPushSubscription(accessToken: string, sub: PushSubscriptionInput): Promise<void> {
    await this.exec(
      "POST",
      "push_subscriptions?on_conflict=user_id,endpoint",
      accessToken,
      {
        user_id: sub.user_id,
        endpoint: sub.endpoint,
        p256dh: sub.p256dh,
        auth_secret: sub.auth_secret,
        user_agent_label: sub.user_agent_label ?? null,
        updated_at: new Date().toISOString(),
      },
      { Prefer: "resolution=merge-duplicates,return=minimal" }
    );
  }

  async deletePushSubscription(
    accessToken: string,
    userId: string,
    endpoint: string
  ): Promise<void> {
    const params = new URLSearchParams({
      user_id: `eq.${userId}`,
      endpoint: `eq.${endpoint}`,
    });
    await this.exec("DELETE", `push_subscriptions?${params.toString()}`, accessToken);
  }

  async syncPushMutedConversation(
    accessToken: string,
    userId: string,
    conversationId: string,
    mutedUntil: string | null,
    suppressed: boolean
  ): Promise<void> {
    if (suppressed) {
      await this.exec(
        "POST",
        "push_muted_conversations?on_conflict=user_id,conversation_id",
        accessToken,
        {
          user_id: userId,
          conversation_id: conversationId,
          muted_until: mutedUntil,
          updated_at: new Date().toISOString(),
        },
        { Prefer: "resolution=merge-duplicates,return=minimal" }
      );
    } else {
      await this.exec(
        "DELETE",
        `push_muted_conversations?user_id=eq.${userId}&conversation_id=eq.${conversationId}`,
        accessToken
      );
    }
  }

  async syncPushDnd(
    accessToken: string,
    userId: string,
    dndUntil: string | null
  ): Promise<void> {
    await this.exec(
      "POST",
      "push_user_settings?on_conflict=user_id",
      accessToken,
      {
        user_id: userId,
        dnd_until: dndUntil,
        updated_at: new Date().toISOString(),
      },
      { Prefer: "resolution=merge-duplicates,return=minimal" }
    );
  }

  // --- Bug Reports & Edge Link Preview ---

  async submitBugReport(
    accessToken: string,
    reporterId: string,
    title: string,
    description: string,
    appVersion: string,
    osInfo: string
  ): Promise<string> {
    const now = new Date().toISOString();
    const { status, text } = await this.request(
      "POST",
      "bug_reports",
      accessToken,
      {
        reporter_id: reporterId,
        title,
        description,
        app_version: appVersion,
        os_info: osInfo,
      },
      { Prefer: "return=minimal" }
    );
    if (isAuthError(status, text)) {
      throw new SupabaseError("AUTH_REJECTED", "JWT expired or unauthorized");
    }
    if (text.includes("BUG_REPORT_RATE_LIMITED")) {
      throw new SupabaseError("FORBIDDEN", "BUG_REPORT_RATE_LIMITED");
    }
    if (status === 403 || text.includes("42501")) {
      throw new SupabaseError("FORBIDDEN", "permission denied");
    }
    if (status < 200 || status >= 300) {
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return now;
  }

  async fetchLinkPreviewEdge(
    accessToken: string,
    url: string
  ): Promise<LinkPreviewDto | null> {
    let resp: Response;
    try {
      resp = await this.fetchImpl(`${this.cfg.url}/functions/v1/fetch-link-preview`, {
        method: "POST",
        headers: {
          apikey: this.cfg.anonKey,
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url }),
      });
    } catch {
      throw new SupabaseError("NETWORK_ERROR");
    }
    if (resp.status === 401) {
      throw new SupabaseError("AUTH_REJECTED", "session expired");
    }
    if (!resp.ok) {
      return null;
    }
    const text = await resp.text().catch(() => {
      throw new SupabaseError("NETWORK_ERROR");
    });
    if (!text.trim()) return null;
    const envelope = parseJson<{ preview?: LinkPreviewDto | null }>(text);
    return envelope.preview ?? null;
  }
}
