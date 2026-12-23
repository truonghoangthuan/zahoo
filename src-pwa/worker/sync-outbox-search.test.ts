import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory as FakeIDBFactory } from "fake-indexeddb";
import * as wasmPkg from "../../crates/zahoo-crypto-wasm/pkg-node/zahoo_crypto_wasm.js";
import {
  initCryptoWasm,
  generateIdentityKeyPair,
  encryptUserState,
  verifyDecryptUserState,
  zeroizeBytes,
  type IdentityKeyPair,
  type SyncedUserStateV1,
} from "./crypto-bridge";
import { PwaVault, DEFAULT_PWA_IDLE_LOCK_MINUTES, type VaultSessionRecord } from "./vault";
import {
  WorkerUserStateSync,
  INDEFINITE_DND_UNTIL_ISO,
  emptySyncedUserState,
  statesEqual,
  type UserStateSyncTransport,
} from "./sync";
import { WorkerOutbox, type OutboxItemRecord, type OutboxStatus } from "./outbox";
import { WorkerSearchIndex, extractHttpUrls } from "./search-index";
import type { UserEncryptedStateRow, UserStateUpsertResult } from "./supabase/types";
import type { MessageDto } from "../../src/lib/types";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const CONV_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONV_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MSG_1 = "10000000-0000-4000-8000-000000000001";
const MSG_2 = "10000000-0000-4000-8000-000000000002";
const MSG_3 = "10000000-0000-4000-8000-000000000003";
const MSG_4 = "10000000-0000-4000-8000-000000000004";
const ALICE_ID = "22222222-2222-4222-8222-222222222222";
const BOB_ID = "33333333-3333-4333-8333-333333333333";

function bytesToB64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function makeSession(keys: IdentityKeyPair, overrides: Partial<VaultSessionRecord> = {}): VaultSessionRecord {
  return {
    user_id: USER_ID,
    username: "alice",
    display_name: "Alice",
    avatar_url: null,
    x25519_private_b64: keys.x25519_private,
    x25519_public_b64: keys.x25519_public,
    ed25519_private_b64: keys.ed25519_private,
    ed25519_public_b64: keys.ed25519_public,
    access_token: "access-token",
    refresh_token: "refresh-token",
    kdf_salt_b64: bytesToB64(new Uint8Array(16).fill(1)),
    wrapped_priv_keys_b64: bytesToB64(new Uint8Array(32).fill(2)),
    epoch_keys: {},
    idle_lock_minutes: DEFAULT_PWA_IDLE_LOCK_MINUTES,
    synced_state_version: 0,
    synced_state_snapshot: null,
    bookmarks: [],
    contact_nicknames: {},
    archived_conversation_ids: [],
    pinned_conversation_ids: [],
    manually_unread_conversation_ids: [],
    conversation_alert_modes: {},
    timed_mutes: {},
    quick_send_emojis: [],
    quick_reaction_emojis: [],
    local_read_watermarks: {},
    outbox_items: [],
    is_locked: false,
    last_active_at_ms: Date.now(),
    ...overrides,
  };
}

function containsAscii(bytes: Uint8Array, needle: string): boolean {
  const target = new TextEncoder().encode(needle);
  outer: for (let i = 0; i <= bytes.length - target.length; i++) {
    for (let j = 0; j < target.length; j++) {
      if (bytes[i + j] !== target[j]) continue outer;
    }
    return true;
  }
  return false;
}

class InMemoryUserStateServer implements UserStateSyncTransport {
  row: UserEncryptedStateRow | null = null;
  muteCalls: Array<{ conversationId: string; mutedUntil: string | null; suppressed: boolean }> = [];
  dndCalls: Array<{ dndUntil: string | null }> = [];
  onBeforeUpsert?: (expectedVersion: number) => void;

  async fetchUserEncryptedState(_accessToken: string, _userId: string): Promise<UserEncryptedStateRow | null> {
    if (!this.row) return null;
    return {
      ...this.row,
      nonce: new Uint8Array(this.row.nonce),
      ciphertext: new Uint8Array(this.row.ciphertext),
      signature: new Uint8Array(this.row.signature),
    };
  }

  async upsertUserEncryptedState(
    _accessToken: string,
    userId: string,
    expectedVersion: number,
    env: { nonce: Uint8Array; ciphertext: Uint8Array; signature: Uint8Array }
  ): Promise<UserStateUpsertResult> {
    this.onBeforeUpsert?.(expectedVersion);
    const currentVersion = this.row?.version ?? 0;
    if (currentVersion !== expectedVersion) {
      return {
        applied: false,
        version: currentVersion,
        row: this.row
          ? {
              ...this.row,
              nonce: new Uint8Array(this.row.nonce),
              ciphertext: new Uint8Array(this.row.ciphertext),
              signature: new Uint8Array(this.row.signature),
            }
          : null,
      };
    }
    const nextVersion = currentVersion + 1;
    this.row = {
      user_id: userId,
      version: nextVersion,
      nonce: new Uint8Array(env.nonce),
      ciphertext: new Uint8Array(env.ciphertext),
      signature: new Uint8Array(env.signature),
      updated_at: new Date().toISOString(),
    };
    return { applied: true, version: nextVersion, row: this.row };
  }

  async syncPushMutedConversation(
    _accessToken: string,
    _userId: string,
    conversationId: string,
    mutedUntil: string | null,
    suppressed: boolean
  ): Promise<void> {
    this.muteCalls.push({ conversationId, mutedUntil, suppressed });
  }

  async syncPushDnd(_accessToken: string, _userId: string, dndUntil: string | null): Promise<void> {
    this.dndCalls.push({ dndUntil });
  }
}

function makeMessageDto(overrides: Partial<MessageDto> & Pick<MessageDto, "id" | "conversation_id" | "sender_id">): MessageDto {
  return {
    sender_username: "alice",
    sender_display_name: "Alice",
    sender_avatar_url: null,
    epoch: 1,
    status: "verified",
    text: null,
    attachment: null,
    reply_to: null,
    is_forwarded: false,
    is_pinned: false,
    pinned_at: null,
    pinned_by_display_name: null,
    is_edited: false,
    edited_at: null,
    is_removed: false,
    removed_at: null,
    created_at: "2026-12-20T12:00:00.000Z",
    seen_by: [],
    reactions: [],
    poll: null,
    ...overrides,
  };
}

beforeAll(async () => {
  await initCryptoWasm(wasmPkg);
});

describe("crypto-bridge zeroizeBytes", () => {
  it("zeroes Uint8Array buffers in place", () => {
    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([9, 8, 7]);
    zeroizeBytes(a, b, undefined);
    expect(Array.from(a)).toEqual([0, 0, 0, 0]);
    expect(Array.from(b)).toEqual([0, 0, 0]);
  });
});

describe("WorkerUserStateSync", () => {
  let vaultA: PwaVault;
  let vaultB: PwaVault;
  let server: InMemoryUserStateServer;
  let keys: IdentityKeyPair;

  beforeEach(async () => {
    vaultA = await PwaVault.open({ idb: new FakeIDBFactory() });
    vaultB = await PwaVault.open({ idb: new FakeIDBFactory() });
    server = new InMemoryUserStateServer();
    keys = generateIdentityKeyPair();
    await vaultA.saveSession(makeSession(keys));
    await vaultB.saveSession(makeSession(keys));
  });

  it("merges concurrent CAS conflicts across two devices preserving both edits with zero plaintext on server", async () => {
    const syncA = new WorkerUserStateSync(vaultA, server);
    const syncB = new WorkerUserStateSync(vaultB, server);

    // Seed version 1 from Device A
    await syncA.recordBookmarkUpsert({
      conversation_id: CONV_A,
      message_id: MSG_1,
      sender_id: BOB_ID,
      sender_display_name: "Bob",
      text_preview: "Initial secret bookmark",
      attachment_file_name: null,
      attachment_is_spoiler: false,
      expires_at: null,
      message_created_at: "2026-12-20T10:00:00.000Z",
      saved_at: "2026-12-20T10:01:00.000Z",
    });
    await syncA.syncNow();
    expect(server.row?.version).toBe(1);

    // Device B pulls version 1
    await syncB.syncNow();
    expect((await vaultB.loadSession())?.synced_state_version).toBe(1);

    // Both devices concurrently edit distinct fields from version 1
    await syncA.recordNicknameChange(BOB_ID, "BobbySecretNick");
    await syncB.recordQuickSendEmoji(CONV_A, "🚀");

    // Device A commits version 2 first
    await syncA.syncNow();
    expect(server.row?.version).toBe(2);

    // Device B tries to commit from stale version 1, hits CAS conflict, merges v2, commits v3
    const merged = await syncB.syncNow();
    expect(server.row?.version).toBe(3);

    // Verify both updates preserved in merged state
    expect(merged.contact_nicknames[BOB_ID]?.value).toBe("BobbySecretNick");
    expect(merged.quick_send_emojis[CONV_A]?.value).toBe("🚀");
    expect(merged.bookmarks[`${CONV_A}:${MSG_1}`]?.value?.text_preview).toBe("Initial secret bookmark");

    // Verify zero plaintext leaked in server ciphertext
    expect(server.row).not.toBeNull();
    expect(containsAscii(server.row!.ciphertext, "BobbySecretNick")).toBe(false);
    expect(containsAscii(server.row!.ciphertext, "Initial secret bookmark")).toBe(false);

    // Verify Device B vault persisted version 3
    expect((await vaultB.loadSession())?.synced_state_version).toBe(3);
  });

  it("fails closed on tampered remote ciphertext and version rollback without modifying local vault", async () => {
    const sync = new WorkerUserStateSync(vaultA, server);
    await sync.recordNicknameChange(BOB_ID, "OriginalNick");
    await sync.syncNow();
    const beforeTamper = await vaultA.loadSession();
    expect(beforeTamper?.synced_state_version).toBe(1);

    // Tamper 1 byte in remote ciphertext
    server.row!.ciphertext[0] ^= 0x01;
    await expect(sync.syncNow()).rejects.toThrow("VERIFICATION_FAILED");
    expect(await vaultA.loadSession()).toEqual(beforeTamper);

    // Restore valid v2 locally, return v1 remotely -> SYNC_VERSION_ROLLBACK
    const stateV2: SyncedUserStateV1 = emptySyncedUserState();
    const envV2 = encryptUserState(USER_ID, 2, stateV2, keys);
    await vaultA.saveSession({
      ...beforeTamper!,
      synced_state_version: 2,
      synced_state_snapshot: stateV2 as unknown as Record<string, unknown>,
    });
    const beforeRollback = await vaultA.loadSession();

    const envV1 = encryptUserState(USER_ID, 1, emptySyncedUserState(), keys);
    server.row = {
      user_id: USER_ID,
      version: 1,
      nonce: envV1.nonce,
      ciphertext: envV1.ciphertext,
      signature: envV1.signature,
      updated_at: new Date().toISOString(),
    };
    await expect(sync.syncNow()).rejects.toThrow("SYNC_VERSION_ROLLBACK");
    expect(await vaultA.loadSession()).toEqual(beforeRollback);

    // Sanity check envV2 decrypts cleanly
    expect(verifyDecryptUserState(USER_ID, 2, envV2.nonce, envV2.ciphertext, envV2.signature, keys)).toEqual(stateV2);
  });

  it("projects opaque push-mute and DND metadata accurately", async () => {
    const sync = new WorkerUserStateSync(vaultA, server);
    const futureIso = "2099-01-01T12:00:00.000Z";

    await sync.projectOpaquePushMute(CONV_A, "muted", null);
    await sync.projectOpaquePushMute(CONV_A, "mentions_only", null);
    await sync.projectOpaquePushMute(CONV_B, "muted", futureIso);
    await sync.projectOpaquePushMute(CONV_A, "all", null);

    expect(server.muteCalls).toEqual([
      { conversationId: CONV_A, mutedUntil: null, suppressed: true },
      { conversationId: CONV_A, mutedUntil: null, suppressed: true },
      { conversationId: CONV_B, mutedUntil: futureIso, suppressed: true },
      { conversationId: CONV_A, mutedUntil: null, suppressed: false },
    ]);

    await sync.projectOpaquePushDnd("dnd", null);
    await sync.projectOpaquePushDnd("dnd", futureIso);
    await sync.projectOpaquePushDnd("available", null);

    expect(INDEFINITE_DND_UNTIL_ISO).toBe("9999-12-31T23:59:59Z");
    expect(server.dndCalls).toEqual([
      { dndUntil: "9999-12-31T23:59:59Z" },
      { dndUntil: futureIso },
      { dndUntil: null },
    ]);
  });

  it("treats key-order-different states as equal and avoids spurious CAS version bumps", async () => {
    const sync = new WorkerUserStateSync(vaultA, server);
    const stateA = emptySyncedUserState();
    stateA.contact_nicknames = {
      [ALICE_ID]: { value: "Alice", updated_at: "2026-12-20T10:00:00Z" },
      [BOB_ID]: { value: "Bob", updated_at: "2026-12-20T10:01:00Z" },
    };
    const stateB = emptySyncedUserState();
    stateB.contact_nicknames = {
      [BOB_ID]: { updated_at: "2026-12-20T10:01:00Z", value: "Bob" },
      [ALICE_ID]: { updated_at: "2026-12-20T10:00:00Z", value: "Alice" },
    };
    expect(statesEqual(stateA, stateB)).toBe(true);

    // Seed version 1 with stateA on server and stateB (reversed key order) locally
    const envV1 = encryptUserState(USER_ID, 1, stateA, keys);
    server.row = {
      user_id: USER_ID,
      version: 1,
      nonce: envV1.nonce,
      ciphertext: envV1.ciphertext,
      signature: envV1.signature,
      updated_at: new Date().toISOString(),
    };
    const sess = await vaultA.loadSession();
    await vaultA.saveSession({
      ...sess!,
      synced_state_version: 1,
      synced_state_snapshot: stateB as unknown as Record<string, unknown>,
    });

    await sync.syncNow();
    expect(server.row?.version).toBe(1);
  });
});

describe("WorkerOutbox", () => {
  let vault: PwaVault;
  let keys: IdentityKeyPair;

  beforeEach(async () => {
    vault = await PwaVault.open({ idb: new FakeIDBFactory() });
    keys = generateIdentityKeyPair();
    await vault.saveSession(makeSession(keys));
  });

  it("persists queued items, transitions queued -> sending -> delivered, handles failure/retry/cancel", async () => {
    const transitions: Array<{ id: string; status: OutboxStatus }> = [];
    let shouldFail = false;
    const sender = vi.fn(async (item: OutboxItemRecord) => {
      if (shouldFail) {
        throw new Error("Network offline");
      }
      return { messageId: `sent-${item.client_id}` };
    });

    const outbox = new WorkerOutbox(vault, {
      send: sender,
      onStatusChange: (item, status) => transitions.push({ id: item.client_id, status }),
    });

    // Enqueue while offline
    const item1 = await outbox.enqueue({
      conversation_id: CONV_A,
      text: "Hello offline",
    });
    expect(item1.status).toBe("queued");

    // Verify persisted in vault
    expect((await outbox.list()).length).toBe(1);
    const reloaded = await vault.loadSession();
    expect(reloaded?.outbox_items.length).toBe(1);

    // Flush succeeds: queued -> sending -> delivered & removed
    const flushRes = await outbox.flush();
    expect(flushRes.delivered).toEqual([item1.client_id]);
    expect(await outbox.list()).toHaveLength(0);
    expect(transitions).toContainEqual({ id: item1.client_id, status: "sending" });
    expect(transitions).toContainEqual({ id: item1.client_id, status: "delivered" });

    // Transient failure marks failed with error
    shouldFail = true;
    const [item2, item3] = await outbox.enqueueBatch([
      { conversation_id: CONV_A, text: "Retry me" },
      { conversation_id: CONV_A, text: "Cancel me" },
    ]);
    await outbox.flush();
    const afterFail = await outbox.list();
    expect(afterFail.find((i) => i.client_id === item2.client_id)?.status).toBe("failed");
    expect(afterFail.find((i) => i.client_id === item2.client_id)?.error_message).toContain("Network offline");

    // Retry re-sends once online
    shouldFail = false;
    await outbox.retry(item2.client_id);
    expect((await outbox.list()).find((i) => i.client_id === item2.client_id)).toBeUndefined();

    // Cancel deletes item
    await outbox.cancel(item3.client_id);
    expect(await outbox.list()).toHaveLength(0);

    // wipeInMemoryPayloads clears ephemeral attachment buffers
    outbox.wipeInMemoryPayloads();
  });

  it("fails closed when an outbox item has attachment metadata but missing in-memory bytes", async () => {
    const sender = vi.fn(async () => ({ messageId: "should-not-send" }));
    const transitions: OutboxStatus[] = [];
    const outbox = new WorkerOutbox(vault, {
      send: sender,
      onStatusChange: (_item, status) => transitions.push(status),
    });

    const item = await outbox.enqueue({
      conversation_id: CONV_A,
      text: "Check this photo",
      attachment_file_name: "photo.png",
      attachment_mime_type: "image/png",
      attachment_kind: "image",
      attachment_bytes: new Uint8Array([1, 2, 3]),
    });

    // Simulate worker reload clearing in-memory attachment payload
    outbox.wipeInMemoryPayloads();

    const flushRes = await outbox.flush();
    expect(sender).not.toHaveBeenCalled();
    expect(flushRes.delivered).toEqual([]);
    expect(flushRes.failed).toHaveLength(1);
    expect(flushRes.failed[0].error).toBe(
      "Attachment payload unavailable after reload; please retry with file"
    );
    const after = await outbox.list();
    expect(after.find((i) => i.client_id === item.client_id)?.status).toBe("failed");
    expect(after.find((i) => i.client_id === item.client_id)?.error_message).toBe(
      "Attachment payload unavailable after reload; please retry with file"
    );
    expect(transitions).toContain("failed");
  });
});

describe("WorkerSearchIndex", () => {
  it("indexes messages, filters by from/has/before/after, aggregates shared items & leaderboard, and clears on lock", () => {
    const idx = new WorkerSearchIndex();
    const now = new Date("2026-12-23T12:00:00.000Z");

    idx.indexMessages([
      makeMessageDto({
        id: MSG_1,
        conversation_id: CONV_A,
        sender_id: ALICE_ID,
        sender_username: "alice",
        sender_display_name: "Alice",
        created_at: "2026-12-10T10:00:00.000Z",
        text: "Check out https://example.com/docs for specs",
      }),
      makeMessageDto({
        id: MSG_2,
        conversation_id: CONV_A,
        sender_id: BOB_ID,
        sender_username: "bob",
        sender_display_name: "Bob",
        created_at: "2026-12-15T10:00:00.000Z",
        text: "vacation photo",
        attachment: {
          mime_type: "image/png",
          file_name: "beach.png",
          size_bytes: 1234,
          kind: "image",
          is_executable: false,
          media_url: "blob:beach",
        },
      }),
      makeMessageDto({
        id: MSG_3,
        conversation_id: CONV_A,
        sender_id: BOB_ID,
        sender_username: "bob",
        sender_display_name: "Bob",
        created_at: "2026-12-20T10:00:00.000Z",
        text: "quarterly report",
        attachment: {
          mime_type: "application/pdf",
          file_name: "q4.pdf",
          size_bytes: 5678,
          kind: "file",
          is_executable: false,
          media_url: null,
        },
      }),
      makeMessageDto({
        id: MSG_4,
        conversation_id: CONV_A,
        sender_id: ALICE_ID,
        sender_username: "alice",
        sender_display_name: "Alice",
        created_at: "2026-12-01T10:00:00.000Z",
        expires_at: "2026-12-02T10:00:00.000Z",
        text: "expired secret message",
      }),
    ]);

    expect(extractHttpUrls("See (https://a.test/x), javascript:http://evil.test.")).toEqual([
      "https://a.test/x",
    ]);

    expect(idx.search("from:bob", { conversationId: CONV_A, now }).total_matches).toBe(2);
    expect(idx.search("has:media", { conversationId: CONV_A, now }).hits.map((h) => h.message_id)).toEqual([MSG_2]);
    expect(idx.search("has:link", { conversationId: CONV_A, now }).hits.map((h) => h.message_id)).toEqual([MSG_1]);
    expect(idx.search("has:file", { conversationId: CONV_A, now }).hits.map((h) => h.message_id)).toEqual([MSG_3]);
    expect(
      idx.search("after:2026-12-12 before:2026-12-18", { conversationId: CONV_A, now }).hits.map((h) => h.message_id)
    ).toEqual([MSG_2]);

    // Expired excluded
    expect(idx.search("expired", { conversationId: CONV_A, now }).total_matches).toBe(0);

    const shared = idx.listSharedItems(CONV_A, now);
    expect(shared.media.map((m) => m.message_id)).toEqual([MSG_2]);
    expect(shared.files.map((f) => f.message_id)).toEqual([MSG_3]);
    expect(shared.links.map((l) => l.url)).toEqual(["https://example.com/docs"]);

    const board = idx.leaderboard(CONV_A, now);
    expect(board.total_messages).toBe(3);
    expect(board.entries[0].user_id).toBe(BOB_ID);
    expect(board.entries[0].message_count).toBe(2);
    expect(board.entries[1].user_id).toBe(ALICE_ID);
    expect(board.entries[1].message_count).toBe(1);

    // Clear empties all entries immediately (lock / logout)
    idx.clear();
    expect(idx.search("from:bob", { conversationId: CONV_A, now }).total_matches).toBe(0);
    expect(idx.listSharedItems(CONV_A, now).media).toHaveLength(0);
    expect(idx.leaderboard(CONV_A, now).total_messages).toBe(0);
  });
});
