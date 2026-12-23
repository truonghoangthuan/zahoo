import { describe, expect, it, beforeEach } from "vitest";
import { IDBFactory as FakeIDBFactory } from "fake-indexeddb";
import {
  DEFAULT_PWA_IDLE_LOCK_MINUTES,
  PwaVault,
  VAULT_DB_NAME,
  type VaultSessionRecord,
} from "./vault";

function makeSampleSession(overrides: Partial<VaultSessionRecord> = {}): VaultSessionRecord {
  return {
    user_id: "user-123",
    username: "alice",
    display_name: "Alice Doe",
    avatar_url: null,
    x25519_private_b64: "x25519-priv-secret-value",
    x25519_public_b64: "x25519-pub-value",
    ed25519_private_b64: "ed25519-priv-secret-value",
    ed25519_public_b64: "ed25519-pub-value",
    access_token: "super-secret-access-token-jwt",
    refresh_token: "super-secret-refresh-token",
    kdf_salt_b64: "kdf-salt-b64",
    wrapped_priv_keys_b64: "wrapped-priv-keys-b64",
    epoch_keys: {
      "conv-1": { 1: "epoch-key-1-b64" },
    },
    idle_lock_minutes: DEFAULT_PWA_IDLE_LOCK_MINUTES,
    synced_state_version: 3,
    synced_state_snapshot: { theme: "dark" },
    bookmarks: [{ id: "bm-1", text: "secret-bookmark-note" }],
    contact_nicknames: { "user-456": "Bob" },
    archived_conversation_ids: ["conv-old"],
    pinned_conversation_ids: ["conv-1"],
    manually_unread_conversation_ids: [],
    conversation_alert_modes: { "conv-1": "all" },
    timed_mutes: {},
    quick_send_emojis: ["👍"],
    quick_reaction_emojis: ["❤️"],
    local_read_watermarks: { "conv-1": "msg-42" },
    outbox_items: [],
    is_locked: false,
    last_active_at_ms: 1_700_000_000_000,
    ...overrides,
  };
}

function readRawRecord<T>(idb: IDBFactory, storeName: string, key: IDBValidKey): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const req = idb.open(VAULT_DB_NAME);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(storeName, "readonly");
      const getReq = tx.objectStore(storeName).get(key);
      getReq.onerror = () => {
        db.close();
        reject(getReq.error);
      };
      getReq.onsuccess = () => {
        const result = getReq.result as T | undefined;
        db.close();
        resolve(result);
      };
    };
  });
}

function putRawRecord(idb: IDBFactory, storeName: string, key: IDBValidKey, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = idb.open(VAULT_DB_NAME);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).put(value, key);
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    };
  });
}

function countStore(idb: IDBFactory, storeName: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = idb.open(VAULT_DB_NAME);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(storeName, "readonly");
      const countReq = tx.objectStore(storeName).count();
      countReq.onerror = () => {
        db.close();
        reject(countReq.error);
      };
      countReq.onsuccess = () => {
        const count = countReq.result;
        db.close();
        resolve(count);
      };
    };
  });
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

describe("PwaVault", () => {
  let idb: IDBFactory;

  beforeEach(() => {
    idb = new FakeIDBFactory();
  });

  it("stores a non-extractable AES-GCM wrapping key", async () => {
    const vault = await PwaVault.open({ idb });
    await vault.saveSession(makeSampleSession());

    const key = await readRawRecord<CryptoKey>(idb, "wrapping_keys", "primary");
    expect(key).toBeDefined();
    expect(key!.extractable).toBe(false);
    await expect(globalThis.crypto.subtle.exportKey("raw", key!)).rejects.toThrow();
  });

  it("roundtrips full session, uses unique 12-byte IVs, and stores zero plaintext", async () => {
    const vault = await PwaVault.open({ idb });
    const session = makeSampleSession();

    await vault.saveSession(session);
    const loaded = await vault.loadSession();
    expect(loaded).toEqual(session);

    const firstEnvelope = await readRawRecord<{ schema_version: number; iv: Uint8Array; ciphertext: Uint8Array }>(
      idb,
      "sealed_records",
      "session"
    );
    expect(firstEnvelope).toBeDefined();
    expect(firstEnvelope!.iv).toBeInstanceOf(Uint8Array);
    expect(firstEnvelope!.iv.byteLength).toBe(12);
    expect(containsAscii(firstEnvelope!.ciphertext, "super-secret-access-token-jwt")).toBe(false);
    expect(containsAscii(firstEnvelope!.ciphertext, "x25519-priv-secret-value")).toBe(false);
    expect(containsAscii(firstEnvelope!.ciphertext, "secret-bookmark-note")).toBe(false);

    await vault.saveSession({ ...session, display_name: "Alice Updated" });
    const secondEnvelope = await readRawRecord<{ schema_version: number; iv: Uint8Array; ciphertext: Uint8Array }>(
      idb,
      "sealed_records",
      "session"
    );
    expect(secondEnvelope!.iv.byteLength).toBe(12);
    expect(secondEnvelope!.iv).not.toEqual(firstEnvelope!.iv);
    expect((await vault.loadSession())?.display_name).toBe("Alice Updated");
  });

  it("fails closed with VAULT_CORRUPTED when ciphertext, iv, or schema_version is tampered", async () => {
    const vault = await PwaVault.open({ idb });
    await vault.saveSession(makeSampleSession());

    const original = await readRawRecord<{ schema_version: number; iv: Uint8Array; ciphertext: Uint8Array }>(
      idb,
      "sealed_records",
      "session"
    );
    expect(original).toBeDefined();

    // Tamper ciphertext
    const badCt = new Uint8Array(original!.ciphertext);
    badCt[0] ^= 0xff;
    await putRawRecord(idb, "sealed_records", "session", { ...original!, ciphertext: badCt });
    await expect(vault.loadSession()).rejects.toThrow("VAULT_CORRUPTED");

    // Tamper IV
    const badIv = new Uint8Array(original!.iv);
    badIv[0] ^= 0xff;
    await putRawRecord(idb, "sealed_records", "session", { ...original!, iv: badIv });
    await expect(vault.loadSession()).rejects.toThrow("VAULT_CORRUPTED");

    // Tamper schema_version
    await putRawRecord(idb, "sealed_records", "session", { ...original!, schema_version: 2 });
    await expect(vault.loadSession()).rejects.toThrow("VAULT_CORRUPTED");
  });

  it("handles opt-in idle lock and wall-clock accounting", async () => {
    const vault = await PwaVault.open({ idb });
    const start = 1_700_000_000_000;

    // Default idle_lock_minutes === 0 never locks automatically
    expect(DEFAULT_PWA_IDLE_LOCK_MINUTES).toBe(0);
    expect(
      vault.shouldIdleLock(
        { idle_lock_minutes: 0, last_active_at_ms: start, is_locked: false },
        start + 24 * 60 * 60 * 1000
      )
    ).toBe(false);

    // Explicitly locked stays locked
    expect(
      vault.shouldIdleLock(
        { idle_lock_minutes: 0, last_active_at_ms: start, is_locked: true },
        start
      )
    ).toBe(true);

    // idle_lock_minutes === 5: false at 4m 59s, true at 5m 00s
    expect(
      vault.shouldIdleLock(
        { idle_lock_minutes: 5, last_active_at_ms: start, is_locked: false },
        start + 5 * 60 * 1000 - 1000
      )
    ).toBe(false);
    expect(
      vault.shouldIdleLock(
        { idle_lock_minutes: 5, last_active_at_ms: start, is_locked: false },
        start + 5 * 60 * 1000
      )
    ).toBe(true);

    // touchActivity persists updated last_active_at_ms
    await vault.saveSession(makeSampleSession({ last_active_at_ms: start }));
    await vault.touchActivity(start + 60_000);
    expect((await vault.loadSession())?.last_active_at_ms).toBe(start + 60_000);
  });

  it("wipes sealed_records and wrapping_keys on wipeAll and regenerates key on next save", async () => {
    const vault = await PwaVault.open({ idb });
    await vault.saveSession(makeSampleSession());
    expect(await countStore(idb, "sealed_records")).toBe(1);
    expect(await countStore(idb, "wrapping_keys")).toBe(1);

    await vault.wipeAll();
    expect(await countStore(idb, "sealed_records")).toBe(0);
    expect(await countStore(idb, "wrapping_keys")).toBe(0);
    expect(await vault.loadSession()).toBeNull();

    await vault.saveSession(makeSampleSession({ display_name: "After Wipe" }));
    expect(await countStore(idb, "sealed_records")).toBe(1);
    expect(await countStore(idb, "wrapping_keys")).toBe(1);
    expect((await vault.loadSession())?.display_name).toBe("After Wipe");
  });

  it("serializes concurrent saveSession and touchActivity without losing state or corrupting key", async () => {
    const vault = await PwaVault.open({ idb });
    const start = 1_700_000_000_000;

    // Concurrent cold-start saveSession calls share one wrapping key
    await Promise.all([
      vault.saveSession(makeSampleSession({ display_name: "First", last_active_at_ms: start })),
      vault.saveSession(makeSampleSession({ display_name: "Second", last_active_at_ms: start })),
    ]);

    // Queue a lock save and a touchActivity concurrently: touchActivity must preserve is_locked: true
    await Promise.all([
      vault.saveSession(makeSampleSession({ is_locked: true, last_active_at_ms: start })),
      vault.touchActivity(start + 12_345),
    ]);

    const final = await vault.loadSession();
    expect(final).not.toBeNull();
    expect(final!.is_locked).toBe(true);
    expect(final!.last_active_at_ms).toBe(start + 12_345);
    expect(await countStore(idb, "wrapping_keys")).toBe(1);
  });
});
