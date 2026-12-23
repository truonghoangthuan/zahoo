export const VAULT_DB_NAME = "zahoo-pwa-vault";
export const DEFAULT_PWA_IDLE_LOCK_MINUTES = 0;

const VAULT_DB_VERSION = 1;
const WRAPPING_KEYS_STORE = "wrapping_keys";
const SEALED_RECORDS_STORE = "sealed_records";
const PRIMARY_KEY_ID = "primary";
const SESSION_RECORD_ID = "session";
const SCHEMA_VERSION = 1;
const IV_BYTE_LENGTH = 12;
const SESSION_AAD = new TextEncoder().encode("zahoo-pwa-vault:v1:session");

export interface VaultSessionRecord {
  user_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  x25519_private_b64: string;
  x25519_public_b64: string;
  ed25519_private_b64: string;
  ed25519_public_b64: string;
  access_token: string;
  refresh_token: string;
  kdf_salt_b64: string;
  wrapped_priv_keys_b64: string;
  epoch_keys: Record<string, Record<number, string>>;
  idle_lock_minutes: number;
  synced_state_version: number;
  synced_state_snapshot: Record<string, unknown> | null;
  bookmarks: Record<string, unknown>[];
  contact_nicknames: Record<string, string>;
  archived_conversation_ids: string[];
  pinned_conversation_ids: string[];
  manually_unread_conversation_ids: string[];
  conversation_alert_modes: Record<string, string>;
  timed_mutes: Record<string, number>;
  quick_send_emojis: string[];
  quick_reaction_emojis: string[];
  local_read_watermarks: Record<string, string>;
  outbox_items: Record<string, unknown>[];
  notification_privacy?: "sealed" | "sender_only" | "full_preview";
  notification_sound_enabled?: boolean;
  send_read_receipts?: boolean;
  show_typing_indicators?: boolean;
  generate_link_previews?: boolean;
  share_last_active?: boolean;
  is_locked: boolean;
  last_active_at_ms: number;
}

export interface VaultLockedStub {
  user_id: string;
  username: string;
  display_name: string;
  kdf_salt_b64: string;
  wrapped_priv_keys_b64: string;
  access_token: string;
  refresh_token: string;
  idle_lock_minutes: number;
}

interface SealedEnvelope {
  schema_version: number;
  iv: Uint8Array;
  ciphertext: Uint8Array;
}

function vaultCorrupted(): Error {
  return new Error("VAULT_CORRUPTED");
}

function openDatabase(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = idb.open(VAULT_DB_NAME, VAULT_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(WRAPPING_KEYS_STORE)) {
        db.createObjectStore(WRAPPING_KEYS_STORE);
      }
      if (!db.objectStoreNames.contains(SEALED_RECORDS_STORE)) {
        db.createObjectStore(SEALED_RECORDS_STORE);
      }
    };
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB vault"));
    req.onsuccess = () => resolve(req.result);
  });
}

function getValue<T>(db: IDBDatabase, storeName: string, key: IDBValidKey): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    req.onerror = () => reject(req.error ?? new Error(`Failed to read from ${storeName}`));
    req.onsuccess = () => resolve(req.result as T | undefined);
  });
}

function putValue(db: IDBDatabase, storeName: string, key: IDBValidKey, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(value, key);
    tx.onerror = () => reject(tx.error ?? new Error(`Failed to write to ${storeName}`));
    tx.oncomplete = () => resolve();
  });
}

function clearStores(db: IDBDatabase, storeNames: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, "readwrite");
    for (const name of storeNames) {
      tx.objectStore(name).clear();
    }
    tx.onerror = () => reject(tx.error ?? new Error("Failed to clear vault stores"));
    tx.oncomplete = () => resolve();
  });
}

function isValidEnvelope(value: unknown): value is SealedEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.schema_version === SCHEMA_VERSION &&
    candidate.iv instanceof Uint8Array &&
    candidate.iv.byteLength === IV_BYTE_LENGTH &&
    candidate.ciphertext instanceof Uint8Array &&
    candidate.ciphertext.byteLength > 0
  );
}

export class PwaVault {
  private readonly db: IDBDatabase;
  private readonly crypto: Crypto;
  private opQueue: Promise<void> = Promise.resolve();

  private constructor(db: IDBDatabase, crypto: Crypto) {
    this.db = db;
    this.crypto = crypto;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.opQueue.then(fn, fn);
    this.opQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  static async open(opts?: { idb?: IDBFactory; crypto?: Crypto }): Promise<PwaVault> {
    const idb = opts?.idb ?? globalThis.indexedDB;
    const crypto = opts?.crypto ?? globalThis.crypto;
    if (!idb) throw new Error("IndexedDB is unavailable");
    if (!crypto?.subtle) throw new Error("WebCrypto subtle API is unavailable");
    const db = await openDatabase(idb);
    return new PwaVault(db, crypto);
  }

  private async getOrCreateWrappingKey(): Promise<CryptoKey> {
    const existing = await getValue<CryptoKey>(this.db, WRAPPING_KEYS_STORE, PRIMARY_KEY_ID);
    if (existing) {
      if (existing.extractable) throw vaultCorrupted();
      return existing;
    }
    const key = await this.crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    await putValue(this.db, WRAPPING_KEYS_STORE, PRIMARY_KEY_ID, key);
    return key;
  }

  private async saveSessionUnlocked(record: VaultSessionRecord): Promise<void> {
    const key = await this.getOrCreateWrappingKey();
    const iv = this.crypto.getRandomValues(new Uint8Array(IV_BYTE_LENGTH));
    const plaintext = new TextEncoder().encode(JSON.stringify(record));
    const ciphertext = await this.crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: SESSION_AAD },
      key,
      plaintext
    );
    const envelope: SealedEnvelope = {
      schema_version: SCHEMA_VERSION,
      iv,
      ciphertext: new Uint8Array(ciphertext),
    };
    await putValue(this.db, SEALED_RECORDS_STORE, SESSION_RECORD_ID, envelope);
  }

  saveSession(record: VaultSessionRecord): Promise<void> {
    return this.runSerialized(() => this.saveSessionUnlocked(record));
  }

  private async loadSessionUnlocked(): Promise<VaultSessionRecord | null> {
    const raw = await getValue<unknown>(this.db, SEALED_RECORDS_STORE, SESSION_RECORD_ID);
    if (raw === undefined) return null;
    if (!isValidEnvelope(raw)) throw vaultCorrupted();

    const key = await getValue<CryptoKey>(this.db, WRAPPING_KEYS_STORE, PRIMARY_KEY_ID);
    if (!key || key.extractable) throw vaultCorrupted();

    let plaintextBuf: ArrayBuffer;
    try {
      plaintextBuf = await this.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: new Uint8Array(raw.iv), additionalData: SESSION_AAD },
        key,
        new Uint8Array(raw.ciphertext)
      );
    } catch {
      throw vaultCorrupted();
    }

    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintextBuf));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw vaultCorrupted();
      }
      return parsed as VaultSessionRecord;
    } catch {
      throw vaultCorrupted();
    }
  }

  loadSession(): Promise<VaultSessionRecord | null> {
    return this.loadSessionUnlocked();
  }

  touchActivity(nowMs: number = Date.now()): Promise<void> {
    return this.runSerialized(async () => {
      const session = await this.loadSessionUnlocked();
      if (!session) return;
      await this.saveSessionUnlocked({ ...session, last_active_at_ms: nowMs });
    });
  }

  shouldIdleLock(
    record: Pick<VaultSessionRecord, "idle_lock_minutes" | "last_active_at_ms" | "is_locked">,
    nowMs: number = Date.now()
  ): boolean {
    if (record.is_locked) return true;
    if (!Number.isFinite(record.idle_lock_minutes) || record.idle_lock_minutes <= 0) return false;
    return nowMs - record.last_active_at_ms >= record.idle_lock_minutes * 60_000;
  }

  wipeAll(): Promise<void> {
    return this.runSerialized(() =>
      clearStores(this.db, [SEALED_RECORDS_STORE, WRAPPING_KEYS_STORE])
    );
  }
}
