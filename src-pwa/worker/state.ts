import type {
  AvailabilityStatus,
  ConversationAlertMode,
  DesktopPreferencesDto,
  IdleLockMinutes,
  NotificationPrivacyMode,
  SessionRestoreDto,
  TimedMuteDto,
  UserProfileDto,
} from "../../src/lib/types";
import {
  computeIdentityFingerprint,
  zeroizeBytes,
  type IdentityKeyPair,
} from "./crypto-bridge";
import { WorkerOutbox } from "./outbox";
import { WorkerError, type WorkerEventName } from "./protocol";
import { WorkerSearchIndex } from "./search-index";
import { SupabaseAuthClient, jwtIsExpiring } from "./supabase/auth";
import { SupabasePostgrestClient } from "./supabase/postgrest";
import { WorkerRealtimeManager } from "./supabase/realtime";
import { SupabaseStorageClient } from "./supabase/storage";
import type { ConversationRow, ProfileRow, SupabaseConfig } from "./supabase/types";
import { WorkerUserStateSync } from "./sync";
import {
  DEFAULT_PWA_IDLE_LOCK_MINUTES,
  type PwaVault,
  type VaultLockedStub,
  type VaultSessionRecord,
} from "./vault";

export const DEFAULT_QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];
const MAX_MEDIA_CACHE_ENTRIES = 64;
const MAX_MEDIA_CACHE_BYTES = 150 * 1024 * 1024;

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export interface StagedMediaEntry {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  width: number | null;
  height: number | null;
}

export interface MediaMetaEntry {
  mimeType: string;
  nonceB64: string;
  sha256Hex: string;
  epoch: number;
  conversationId: string;
  messageId: string;
  objectPath: string;
}

export interface WorkerRuntimeOptions {
  supabaseConfig: SupabaseConfig;
  vault: PwaVault;
  fetchImpl?: typeof fetch;
  createWebSocket?: (url: string) => WebSocket;
  onEvent?: (event: WorkerEventName, payload: unknown) => void;
  now?: () => number;
}

export interface UnlockedContext {
  session: VaultSessionRecord;
  x25519Priv: Uint8Array;
  ed25519Priv: Uint8Array;
}

export class WorkerState {
  readonly cfg: SupabaseConfig;
  readonly vault: PwaVault;
  readonly authClient: SupabaseAuthClient;
  readonly postgrest: SupabasePostgrestClient;
  readonly storage: SupabaseStorageClient;
  readonly realtime: WorkerRealtimeManager;
  readonly sync: WorkerUserStateSync;
  readonly outbox: WorkerOutbox;
  readonly searchIndex = new WorkerSearchIndex();
  readonly now: () => number;

  session: VaultSessionRecord | null = null;
  lockedStub: VaultLockedStub | null = null;
  x25519Priv: Uint8Array | null = null;
  ed25519Priv: Uint8Array | null = null;

  readonly epochKeyCache = new Map<string, Uint8Array>();
  readonly mediaCache = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  private mediaCacheBytes = 0;
  readonly mediaMetaCache = new Map<string, MediaMetaEntry>();
  readonly profileCache = new Map<string, ProfileRow>();
  readonly conversationCache = new Map<string, ConversationRow>();
  readonly stagedFiles = new Map<string, StagedMediaEntry>();

  notificationPrivacy: NotificationPrivacyMode = "sealed";
  notificationSoundEnabled = true;
  sendReadReceipts = true;
  showTypingIndicators = true;
  generateLinkPreviews = false;
  shareLastActive = true;
  myAvailability: AvailabilityStatus = "available";
  myStatusNote: string | null = null;
  myStatusExpiresAt: string | null = null;

  private refreshPromise: Promise<string | null> | null = null;
  private readonly onEvent?: (event: WorkerEventName, payload: unknown) => void;
  outboxSender:
    | ((item: import("./outbox").OutboxItemRecord, bytes?: Uint8Array) => Promise<unknown>)
    | null = null;

  constructor(opts: WorkerRuntimeOptions) {
    this.cfg = opts.supabaseConfig;
    this.vault = opts.vault;
    this.now = opts.now ?? (() => Date.now());
    this.onEvent = opts.onEvent;
    this.authClient = new SupabaseAuthClient(this.cfg, opts.fetchImpl);
    this.postgrest = new SupabasePostgrestClient(this.cfg, opts.fetchImpl);
    this.storage = new SupabaseStorageClient(this.cfg, opts.fetchImpl);
    this.realtime = new WorkerRealtimeManager({ createWebSocket: opts.createWebSocket });
    this.sync = new WorkerUserStateSync(this.vault, this.postgrest);
    this.outbox = new WorkerOutbox(this.vault, {
      send: async (item, bytes) => {
        if (!this.outboxSender) {
          throw new WorkerError("NOT_READY", "Outbox sender not configured");
        }
        return this.outboxSender(item, bytes);
      },
      onStatusChange: () => {
        void this.outbox.list().then((items) => this.emit("outbox:updated", { items }));
      },
    });
  }

  emit(event: WorkerEventName, payload: unknown): void {
    this.onEvent?.(event, payload);
  }

  preferencesDto(): DesktopPreferencesDto {
    const idle = (this.session?.idle_lock_minutes ??
      this.lockedStub?.idle_lock_minutes ??
      DEFAULT_PWA_IDLE_LOCK_MINUTES) as IdleLockMinutes;
    return {
      notification_privacy: this.notificationPrivacy,
      close_to_tray: false,
      lock_on_windows_lock: false,
      idle_lock_minutes: idle,
      notification_sound_enabled: this.notificationSoundEnabled,
      launch_at_startup: false,
      send_read_receipts: this.sendReadReceipts,
      show_typing_indicators: this.showTypingIndicators,
      generate_link_previews: this.generateLinkPreviews,
      share_last_active: this.shareLastActive,
      taskbar_badge_style: "count",
    };
  }

  installUnlockedSession(session: VaultSessionRecord): void {
    this.clearRawKeys();
    this.session = session;
    this.lockedStub = null;
    this.notificationPrivacy = session.notification_privacy ?? "sealed";
    this.notificationSoundEnabled = session.notification_sound_enabled ?? true;
    this.sendReadReceipts = session.send_read_receipts ?? true;
    this.showTypingIndicators = session.show_typing_indicators ?? true;
    this.generateLinkPreviews = session.generate_link_previews ?? false;
    this.shareLastActive = session.share_last_active ?? true;
    this.x25519Priv = base64ToBytes(session.x25519_private_b64);
    this.ed25519Priv = base64ToBytes(session.ed25519_private_b64);
    // Hydrate epoch keys into RAM cache
    for (const [cid, epochs] of Object.entries(session.epoch_keys ?? {})) {
      for (const [epochStr, keyB64] of Object.entries(epochs)) {
        const key = `${cid}:${epochStr}`;
        const existing = this.epochKeyCache.get(key);
        if (existing) zeroizeBytes(existing);
        this.epochKeyCache.set(key, base64ToBytes(keyB64));
      }
    }
  }

  clearRawKeys(): void {
    zeroizeBytes(this.x25519Priv, this.ed25519Priv);
    this.x25519Priv = null;
    this.ed25519Priv = null;
    for (const buf of this.epochKeyCache.values()) {
      zeroizeBytes(buf);
    }
    this.epochKeyCache.clear();
    for (const entry of this.mediaCache.values()) {
      zeroizeBytes(entry.bytes);
    }
    this.mediaCache.clear();
    this.mediaCacheBytes = 0;
    this.mediaMetaCache.clear();
    for (const staged of this.stagedFiles.values()) {
      zeroizeBytes(staged.bytes);
    }
    this.stagedFiles.clear();
  }

  lockInMemoryAndClearCaches(stub: VaultLockedStub | null): void {
    this.clearRawKeys();
    this.searchIndex.clear();
    this.outbox.wipeInMemoryPayloads();
    this.profileCache.clear();
    this.conversationCache.clear();
    this.session = null;
    this.lockedStub = stub;
  }

  requireUnlockedSession(): UnlockedContext {
    if (this.lockedStub) {
      throw new WorkerError("SESSION_LOCKED", "Session is locked");
    }
    if (!this.session || !this.x25519Priv || !this.ed25519Priv) {
      throw new WorkerError("NOT_AUTHENTICATED", "Not authenticated");
    }
    return {
      session: this.session,
      x25519Priv: this.x25519Priv,
      ed25519Priv: this.ed25519Priv,
    };
  }

  async ensureFreshAccessToken(): Promise<string> {
    const sess = this.session;
    if (!sess) {
      throw new WorkerError("NOT_AUTHENTICATED", "Not authenticated");
    }
    if (!jwtIsExpiring(sess.access_token, 60)) {
      return sess.access_token;
    }
    if (!this.refreshPromise) {
      this.refreshPromise = (async () => {
        try {
          const fresh = await this.authClient.authRefresh(sess.refresh_token);
          if (this.session && this.session.user_id === sess.user_id) {
            this.session = {
              ...this.session,
              access_token: fresh.access_token,
              refresh_token: fresh.refresh_token,
            };
            await this.vault.saveSession(this.session);
            this.realtime.pushAccessToken(fresh.access_token);
          }
          return fresh.access_token;
        } catch {
          return null;
        } finally {
          this.refreshPromise = null;
        }
      })();
    }
    const refreshed = await this.refreshPromise;
    return refreshed ?? sess.access_token;
  }

  cacheMediaBytes(uri: string, bytes: Uint8Array, mimeType: string): void {
    const prev = this.mediaCache.get(uri);
    if (prev) {
      zeroizeBytes(prev.bytes);
      this.mediaCacheBytes -= prev.bytes.byteLength;
      this.mediaCache.delete(uri);
    }
    if (bytes.byteLength > MAX_MEDIA_CACHE_BYTES) return;
    while (
      this.mediaCache.size >= MAX_MEDIA_CACHE_ENTRIES ||
      this.mediaCacheBytes + bytes.byteLength > MAX_MEDIA_CACHE_BYTES
    ) {
      const oldest = this.mediaCache.keys().next().value;
      if (oldest === undefined) break;
      const oldEntry = this.mediaCache.get(oldest)!;
      zeroizeBytes(oldEntry.bytes);
      this.mediaCacheBytes -= oldEntry.bytes.byteLength;
      this.mediaCache.delete(oldest);
    }
    this.mediaCache.set(uri, { bytes: new Uint8Array(bytes), mimeType });
    this.mediaCacheBytes += bytes.byteLength;
  }

  async persistEpochKey(conversationId: string, epoch: number, keyBytes: Uint8Array): Promise<void> {
    const cacheKey = `${conversationId}:${epoch}`;
    const prev = this.epochKeyCache.get(cacheKey);
    if (prev) zeroizeBytes(prev);
    this.epochKeyCache.set(cacheKey, new Uint8Array(keyBytes));
    if (this.session) {
      const byConv = { ...(this.session.epoch_keys[conversationId] ?? {}) };
      byConv[epoch] = bytesToBase64(keyBytes);
      this.session = {
        ...this.session,
        epoch_keys: {
          ...this.session.epoch_keys,
          [conversationId]: byConv,
        },
      };
      await this.vault.saveSession(this.session);
    }
  }

  async reloadSyncFields(): Promise<void> {
    const cur = this.session;
    if (!cur) return;
    const stored = await this.vault.loadSession();
    if (!stored || stored.is_locked || stored.user_id !== cur.user_id) return;
    this.session = {
      ...cur,
      synced_state_version: stored.synced_state_version,
      synced_state_snapshot: stored.synced_state_snapshot,
      bookmarks: stored.bookmarks,
      contact_nicknames: stored.contact_nicknames,
      archived_conversation_ids: stored.archived_conversation_ids,
      pinned_conversation_ids: stored.pinned_conversation_ids,
      manually_unread_conversation_ids: stored.manually_unread_conversation_ids,
      conversation_alert_modes: stored.conversation_alert_modes,
      timed_mutes: stored.timed_mutes,
      quick_reaction_emojis: stored.quick_reaction_emojis,
      local_read_watermarks: stored.local_read_watermarks,
    };
  }

  async evictConversationCaches(conversationId: string): Promise<void> {
    const prefix = `${conversationId}:`;
    for (const [k, buf] of this.epochKeyCache.entries()) {
      if (k.startsWith(prefix)) {
        zeroizeBytes(buf);
        this.epochKeyCache.delete(k);
      }
    }
    const mediaPrefix = `zahoo-media://chat/${conversationId}/`;
    for (const [uri, entry] of this.mediaCache.entries()) {
      if (uri.startsWith(mediaPrefix)) {
        zeroizeBytes(entry.bytes);
        this.mediaCacheBytes = Math.max(0, this.mediaCacheBytes - entry.bytes.byteLength);
        this.mediaCache.delete(uri);
      }
    }
    for (const uri of this.mediaMetaCache.keys()) {
      if (uri.startsWith(mediaPrefix)) {
        this.mediaMetaCache.delete(uri);
      }
    }
    this.conversationCache.delete(conversationId);
    if (this.session && this.session.epoch_keys[conversationId]) {
      const nextEpochKeys = { ...this.session.epoch_keys };
      delete nextEpochKeys[conversationId];
      this.session = { ...this.session, epoch_keys: nextEpochKeys };
      await this.vault.saveSession(this.session);
    }
  }

  getCachedEpochKey(conversationId: string, epoch: number): Uint8Array | null {
    return this.epochKeyCache.get(`${conversationId}:${epoch}`) ?? null;
  }

  buildIdentityKeyPair(): IdentityKeyPair {
    const ctx = this.requireUnlockedSession();
    return {
      x25519_private: ctx.session.x25519_private_b64,
      x25519_public: ctx.session.x25519_public_b64,
      ed25519_private: ctx.session.ed25519_private_b64,
      ed25519_public: ctx.session.ed25519_public_b64,
    };
  }

  buildUserProfileDto(session: VaultSessionRecord): UserProfileDto {
    const fingerprint = computeIdentityFingerprint(
      base64ToBytes(session.x25519_public_b64),
      base64ToBytes(session.ed25519_public_b64)
    );
    return {
      id: session.user_id,
      username: session.username,
      display_name: session.display_name,
      avatar_url: session.avatar_url ? `zahoo-media://avatar/${session.avatar_url}` : null,
      identity_fingerprint: fingerprint,
    };
  }

  buildSessionRestoreDto(): SessionRestoreDto {
    if (this.lockedStub) {
      return {
        status: "locked",
        profile: null,
        locked_username: this.lockedStub.username,
        locked_display_name: this.lockedStub.display_name,
        muted_conversation_ids: [],
        conversation_alert_modes: {},
        my_availability: "away",
        my_status_note: null,
        my_status_expires_at: null,
        archived_conversation_ids: [],
        timed_mutes: {},
        bookmarked_message_ids: [],
        contact_nicknames: {},
        quick_send_emojis: {},
        quick_reaction_emojis: DEFAULT_QUICK_REACTIONS,
        pinned_conversation_ids: [],
        manually_unread_conversation_ids: [],
      };
    }
    if (!this.session) {
      return {
        status: "unauthenticated",
        profile: null,
        locked_username: null,
        locked_display_name: null,
        muted_conversation_ids: [],
        conversation_alert_modes: {},
        my_availability: "offline",
        my_status_note: null,
        my_status_expires_at: null,
        archived_conversation_ids: [],
        timed_mutes: {},
        bookmarked_message_ids: [],
        contact_nicknames: {},
        quick_send_emojis: {},
        quick_reaction_emojis: DEFAULT_QUICK_REACTIONS,
        pinned_conversation_ids: [],
        manually_unread_conversation_ids: [],
      };
    }
    const s = this.session;
    const alertModes = (s.conversation_alert_modes ?? {}) as Record<string, ConversationAlertMode>;
    const mutedIds = Object.entries(alertModes)
      .filter(([, m]) => m === "muted")
      .map(([cid]) => cid);
    const timedMutes: Record<string, TimedMuteDto> = {};
    for (const [cid, untilMs] of Object.entries(s.timed_mutes ?? {})) {
      timedMutes[cid] = {
        muted_until: new Date(untilMs).toISOString(),
        previous_mode: "all",
      };
    }
    const bookmarkedIds = (s.bookmarks ?? [])
      .map((b) => String(b.message_id ?? ""))
      .filter(Boolean);
    return {
      status: "unlocked",
      profile: this.buildUserProfileDto(s),
      locked_username: null,
      locked_display_name: null,
      muted_conversation_ids: mutedIds,
      conversation_alert_modes: alertModes,
      my_availability: this.myAvailability,
      my_status_note: this.myStatusNote,
      my_status_expires_at: this.myStatusExpiresAt,
      archived_conversation_ids: s.archived_conversation_ids ?? [],
      timed_mutes: timedMutes,
      bookmarked_message_ids: bookmarkedIds,
      contact_nicknames: s.contact_nicknames ?? {},
      quick_send_emojis: {},
      quick_reaction_emojis:
        s.quick_reaction_emojis.length > 0 ? s.quick_reaction_emojis : DEFAULT_QUICK_REACTIONS,
      pinned_conversation_ids: s.pinned_conversation_ids ?? [],
      manually_unread_conversation_ids: s.manually_unread_conversation_ids ?? [],
    };
  }
}
