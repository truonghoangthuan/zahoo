import type { AvailabilityStatus, ConversationAlertMode } from "../../src/lib/types";
import {
  encryptUserState,
  mergeSyncedUserState,
  verifyDecryptUserState,
  type IdentityKeyPair,
  type LwwEntry,
  type SyncedBookmark,
  type SyncedPrivacyPrefs,
  type SyncedReadWatermark,
  type SyncedTimedMute,
  type SyncedUserStateV1,
} from "./crypto-bridge";
import type {
  EncryptedUserStateEnvelope,
  UserEncryptedStateRow,
  UserStateUpsertResult,
} from "./supabase/types";
import type { PwaVault, VaultSessionRecord } from "./vault";

export const MAX_CAS_RETRIES = 3;
export const MAX_SAVED_BOOKMARKS = 500;
export const INDEFINITE_DND_UNTIL_ISO = "9999-12-31T23:59:59Z";

const EPOCH_ISO = "1970-01-01T00:00:00Z";

export interface UserStateSyncTransport {
  fetchUserEncryptedState(
    accessToken: string,
    userId: string
  ): Promise<UserEncryptedStateRow | null>;
  upsertUserEncryptedState(
    accessToken: string,
    userId: string,
    expectedVersion: number,
    env: EncryptedUserStateEnvelope
  ): Promise<UserStateUpsertResult>;
  syncPushMutedConversation(
    accessToken: string,
    userId: string,
    conversationId: string,
    mutedUntil: string | null,
    suppressed: boolean
  ): Promise<void>;
  syncPushDnd(accessToken: string, userId: string, dndUntil: string | null): Promise<void>;
}

export function emptySyncedUserState(): SyncedUserStateV1 {
  return {
    bookmarks: {},
    contact_nicknames: {},
    archived_conversations: {},
    pinned_conversations: {},
    manually_unread_conversations: {},
    conversation_alert_modes: {},
    timed_mutes: {},
    quick_send_emojis: {},
    quick_reaction_emojis: { value: null, updated_at: EPOCH_ISO },
    local_read_watermarks: {},
    privacy_prefs: { value: null, updated_at: EPOCH_ISO },
  };
}

function nextMonotonicIso(prevIso: string | undefined, nowMs: number = Date.now()): string {
  const prevMs = prevIso ? Date.parse(prevIso) : Number.NaN;
  if (Number.isFinite(prevMs) && nowMs <= prevMs) {
    return new Date(prevMs + 1).toISOString();
  }
  return new Date(nowMs).toISOString();
}

function bookmarkKey(conversationId: string, messageId: string): string {
  return `${conversationId}:${messageId}`;
}

function extractKeys(session: VaultSessionRecord): IdentityKeyPair {
  return {
    x25519_private: session.x25519_private_b64,
    x25519_public: session.x25519_public_b64,
    ed25519_private: session.ed25519_private_b64,
    ed25519_public: session.ed25519_public_b64,
  };
}

function getSnapshot(session: VaultSessionRecord): SyncedUserStateV1 {
  if (session.synced_state_snapshot && typeof session.synced_state_snapshot === "object") {
    return {
      ...emptySyncedUserState(),
      ...(session.synced_state_snapshot as Partial<SyncedUserStateV1>),
    };
  }
  return emptySyncedUserState();
}

function decryptRemoteChecked(
  userId: string,
  minVersion: number,
  row: UserEncryptedStateRow,
  keys: IdentityKeyPair
): SyncedUserStateV1 {
  if (row.version < minVersion) {
    throw new Error("SYNC_VERSION_ROLLBACK");
  }
  if (row.nonce.byteLength !== 12 || row.signature.byteLength !== 64) {
    throw new Error("VERIFICATION_FAILED");
  }
  return verifyDecryptUserState(
    userId,
    row.version,
    row.nonce,
    row.ciphertext,
    row.signature,
    keys
  );
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, k)) return false;
    if (!deepEqual(objA[k], objB[k])) return false;
  }
  return true;
}

export function statesEqual(a: SyncedUserStateV1, b: SyncedUserStateV1): boolean {
  return deepEqual(a, b);
}

function applyMergedToSession(
  cur: VaultSessionRecord,
  merged: SyncedUserStateV1,
  version: number
): VaultSessionRecord {
  const bookmarks = Object.values(merged.bookmarks)
    .map((e) => e.value)
    .filter((v): v is SyncedBookmark => v !== null)
    .sort((a, b) => Date.parse(b.saved_at) - Date.parse(a.saved_at))
    .slice(0, MAX_SAVED_BOOKMARKS);

  const contact_nicknames: Record<string, string> = {};
  for (const [uid, entry] of Object.entries(merged.contact_nicknames)) {
    if (entry.value !== null) contact_nicknames[uid] = entry.value;
  }

  const archived_conversation_ids = Object.entries(merged.archived_conversations)
    .filter(([, e]) => e.value === true)
    .map(([cid]) => cid)
    .sort();

  const pinned_conversation_ids = Object.entries(merged.pinned_conversations)
    .filter(([, e]) => e.value === true)
    .map(([cid]) => cid)
    .sort();

  const manually_unread_conversation_ids = Object.entries(merged.manually_unread_conversations)
    .filter(([, e]) => e.value === true)
    .map(([cid]) => cid)
    .sort();

  const conversation_alert_modes: Record<string, string> = {};
  for (const [cid, entry] of Object.entries(merged.conversation_alert_modes)) {
    if (entry.value !== null) conversation_alert_modes[cid] = entry.value;
  }

  const timed_mutes: Record<string, number> = {};
  for (const [cid, entry] of Object.entries(merged.timed_mutes)) {
    if (entry.value !== null) {
      const ms = Date.parse(entry.value.muted_until);
      if (Number.isFinite(ms)) timed_mutes[cid] = ms;
    }
  }

  const local_read_watermarks: Record<string, string> = {};
  for (const [cid, entry] of Object.entries(merged.local_read_watermarks)) {
    if (entry.value !== null) local_read_watermarks[cid] = entry.value.message_id;
  }

  return {
    ...cur,
    synced_state_version: version,
    synced_state_snapshot: merged as unknown as Record<string, unknown>,
    bookmarks: bookmarks as unknown as Record<string, unknown>[],
    contact_nicknames,
    archived_conversation_ids,
    pinned_conversation_ids,
    manually_unread_conversation_ids,
    conversation_alert_modes,
    timed_mutes,
    quick_reaction_emojis: merged.quick_reaction_emojis.value ?? [],
    local_read_watermarks,
  };
}

export class WorkerUserStateSync {
  private readonly vault: PwaVault;
  private readonly transport: UserStateSyncTransport;
  private syncChain: Promise<unknown> = Promise.resolve();

  constructor(vault: PwaVault, transport: UserStateSyncTransport) {
    this.vault = vault;
    this.transport = transport;
  }

  private async mutateSnapshot(mutator: (snap: SyncedUserStateV1) => void): Promise<SyncedUserStateV1> {
    const sess = await this.vault.loadSession();
    if (!sess) throw new Error("NOT_AUTHENTICATED");
    const snap = getSnapshot(sess);
    mutator(snap);
    await this.vault.saveSession({
      ...sess,
      synced_state_snapshot: snap as unknown as Record<string, unknown>,
    });
    return snap;
  }

  recordBookmarkUpsert(entry: SyncedBookmark): Promise<SyncedUserStateV1> {
    return this.mutateSnapshot((snap) => {
      const key = bookmarkKey(entry.conversation_id, entry.message_id);
      snap.bookmarks[key] = {
        value: entry,
        updated_at: nextMonotonicIso(snap.bookmarks[key]?.updated_at),
      };
    });
  }

  recordBookmarkDelete(conversationId: string, messageId: string): Promise<SyncedUserStateV1> {
    return this.mutateSnapshot((snap) => {
      const key = bookmarkKey(conversationId, messageId);
      snap.bookmarks[key] = {
        value: null,
        updated_at: nextMonotonicIso(snap.bookmarks[key]?.updated_at),
      };
    });
  }

  recordNicknameChange(targetId: string, nickname: string | null): Promise<SyncedUserStateV1> {
    return this.mutateSnapshot((snap) => {
      snap.contact_nicknames[targetId] = {
        value: nickname,
        updated_at: nextMonotonicIso(snap.contact_nicknames[targetId]?.updated_at),
      };
    });
  }

  recordOrganizationDiff(diff: {
    archived?: Record<string, boolean>;
    pinned?: Record<string, boolean>;
    manuallyUnread?: Record<string, boolean>;
    alertModes?: Record<string, ConversationAlertMode | null>;
    timedMutes?: Record<string, SyncedTimedMute | null>;
  }): Promise<SyncedUserStateV1> {
    return this.mutateSnapshot((snap) => {
      const applyMap = <V,>(
        map: Record<string, LwwEntry<V>>,
        patch: Record<string, V | null> | undefined
      ) => {
        if (!patch) return;
        for (const [k, v] of Object.entries(patch)) {
          map[k] = { value: v, updated_at: nextMonotonicIso(map[k]?.updated_at) };
        }
      };
      applyMap(snap.archived_conversations, diff.archived);
      applyMap(snap.pinned_conversations, diff.pinned);
      applyMap(snap.manually_unread_conversations, diff.manuallyUnread);
      applyMap(snap.conversation_alert_modes, diff.alertModes);
      applyMap(snap.timed_mutes, diff.timedMutes);
    });
  }

  recordQuickSendEmoji(conversationId: string, emoji: string | null): Promise<SyncedUserStateV1> {
    return this.mutateSnapshot((snap) => {
      snap.quick_send_emojis[conversationId] = {
        value: emoji,
        updated_at: nextMonotonicIso(snap.quick_send_emojis[conversationId]?.updated_at),
      };
    });
  }

  recordQuickReactionEmojis(emojis: string[]): Promise<SyncedUserStateV1> {
    return this.mutateSnapshot((snap) => {
      snap.quick_reaction_emojis = {
        value: emojis.length > 0 ? emojis : null,
        updated_at: nextMonotonicIso(snap.quick_reaction_emojis.updated_at),
      };
    });
  }

  recordPrivacyPrefs(prefs: SyncedPrivacyPrefs): Promise<SyncedUserStateV1> {
    return this.mutateSnapshot((snap) => {
      snap.privacy_prefs = {
        value: prefs,
        updated_at: nextMonotonicIso(snap.privacy_prefs.updated_at),
      };
    });
  }

  recordLocalReadWatermark(
    conversationId: string,
    watermark: SyncedReadWatermark
  ): Promise<SyncedUserStateV1> {
    return this.mutateSnapshot((snap) => {
      snap.local_read_watermarks[conversationId] = {
        value: watermark,
        updated_at: nextMonotonicIso(snap.local_read_watermarks[conversationId]?.updated_at),
      };
    });
  }

  async syncNow(): Promise<SyncedUserStateV1> {
    const run = this.syncChain.then(() => this.runSyncNow());
    this.syncChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async runSyncNow(): Promise<SyncedUserStateV1> {
    const sess = await this.vault.loadSession();
    if (!sess) throw new Error("NOT_AUTHENTICATED");

    const userId = sess.user_id;
    const keys = extractKeys(sess);
    let localVersion = sess.synced_state_version;
    let initialSnapshot = getSnapshot(sess);
    let localState = structuredClone(initialSnapshot);

    const remoteRow = await this.transport.fetchUserEncryptedState(sess.access_token, userId);

    let expectedVersion = 0;
    let merged: SyncedUserStateV1;
    let remoteMatchesMerged = false;

    if (!remoteRow) {
      if (localVersion > 0) {
        throw new Error("SYNC_VERSION_ROLLBACK");
      }
      merged = localState;
      remoteMatchesMerged = statesEqual(localState, emptySyncedUserState());
    } else {
      const remoteState = decryptRemoteChecked(userId, localVersion, remoteRow, keys);
      merged = mergeSyncedUserState(localState, remoteState);
      expectedVersion = remoteRow.version;
      remoteMatchesMerged = statesEqual(merged, remoteState);
    }

    let finalVersion = expectedVersion;
    let finalMerged = merged;

    for (let pass = 0; pass <= 1; pass++) {
      if (!remoteMatchesMerged) {
        let applied = false;
        for (let attempt = 0; attempt <= MAX_CAS_RETRIES; attempt++) {
          const targetVersion = expectedVersion + 1;
          const env = encryptUserState(userId, targetVersion, merged, keys);
          const res = await this.transport.upsertUserEncryptedState(
            sess.access_token,
            userId,
            expectedVersion,
            env
          );
          if (res.applied) {
            if (res.version !== targetVersion) {
              throw new Error("SYNC_VERSION_ROLLBACK");
            }
            finalVersion = res.version;
            applied = true;
            break;
          }
          if (!res.row) {
            throw new Error("SYNC_VERSION_ROLLBACK");
          }
          const winningState = decryptRemoteChecked(
            userId,
            Math.max(localVersion, expectedVersion),
            res.row,
            keys
          );
          merged = mergeSyncedUserState(localState, winningState);
          expectedVersion = res.row.version;
          if (statesEqual(merged, winningState)) {
            finalVersion = res.row.version;
            applied = true;
            break;
          }
        }
        if (!applied) {
          throw new Error("CONFLICT");
        }
      }

      // Re-merge any in-flight local mutation that landed while awaiting network I/O.
      const latestSess = await this.vault.loadSession();
      if (!latestSess || latestSess.user_id !== userId) {
        throw new Error("NOT_AUTHENTICATED");
      }
      const latestSnap = getSnapshot(latestSess);
      const localChangedInFlight = !statesEqual(latestSnap, initialSnapshot);
      const committed = localChangedInFlight
        ? mergeSyncedUserState(merged, latestSnap)
        : merged;

      await this.vault.saveSession(applyMergedToSession(latestSess, committed, finalVersion));
      finalMerged = committed;

      if (localChangedInFlight && pass === 0 && !statesEqual(committed, merged)) {
        localVersion = finalVersion;
        expectedVersion = finalVersion;
        localState = structuredClone(committed);
        merged = structuredClone(committed);
        initialSnapshot = structuredClone(committed);
        remoteMatchesMerged = false;
        continue;
      }
      break;
    }

    return finalMerged;
  }

  async projectOpaquePushMute(
    conversationId: string,
    mode: ConversationAlertMode,
    mutedUntil: string | null
  ): Promise<void> {
    const sess = await this.vault.loadSession();
    if (!sess || sess.is_locked) return;

    const nowMs = Date.now();
    let suppressed = false;
    let effectiveUntil: string | null = null;

    if (mutedUntil && Date.parse(mutedUntil) > nowMs) {
      suppressed = true;
      effectiveUntil = mutedUntil;
    } else if (mode === "muted" || mode === "mentions_only") {
      suppressed = true;
      effectiveUntil = null;
    }

    await this.transport.syncPushMutedConversation(
      sess.access_token,
      sess.user_id,
      conversationId,
      effectiveUntil,
      suppressed
    );
  }

  async projectOpaquePushDnd(
    availability: AvailabilityStatus,
    expiresAt: string | null
  ): Promise<void> {
    const sess = await this.vault.loadSession();
    if (!sess || sess.is_locked) return;

    const dndUntil =
      availability === "dnd" ? (expiresAt ?? INDEFINITE_DND_UNTIL_ISO) : null;
    await this.transport.syncPushDnd(sess.access_token, sess.user_id, dndUntil);
  }
}
