/**
 * Typed bridge over `zahoo-crypto-wasm`.
 * All cryptographic primitives live in Rust/WASM — zero crypto re-implementation in JS.
 */

export interface SignedPayload {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  signature: Uint8Array;
}

export interface IdentityKeyPair {
  x25519_private: string;
  x25519_public: string;
  ed25519_private: string;
  ed25519_public: string;
}

export interface RecoveryKeyBundle {
  raw_bytes: Uint8Array;
  formatted: string;
}

export interface WrappedEpochKeyBundle {
  ephemeral_pub_key: string;
  nonce: string;
  wrapped_key: string;
  signature: string;
}

export interface EncryptedMediaPayload {
  media_nonce: Uint8Array;
  media_nonce_b64: string;
  ciphertext: Uint8Array;
  media_sha256: Uint8Array;
  media_sha256_b64: string;
  media_sha256_hex: string;
}

export interface EncryptedChatBackgroundPayload {
  meta_nonce: Uint8Array;
  meta_ciphertext: Uint8Array;
  meta_signature: Uint8Array;
  media_ciphertext: Uint8Array;
}

export interface DecryptedChatBackgroundPayload {
  meta: Record<string, unknown>;
  media_bytes: Uint8Array;
}

export interface LwwEntry<T> {
  value: T | null;
  updated_at: string;
}

export interface SyncedBookmark {
  conversation_id: string;
  message_id: string;
  sender_id: string;
  sender_display_name: string;
  text_preview: string | null;
  attachment_file_name: string | null;
  attachment_is_spoiler: boolean;
  expires_at: string | null;
  message_created_at: string;
  saved_at: string;
}

export interface SyncedTimedMute {
  muted_until: string;
  previous_mode: string;
}

export interface SyncedReadWatermark {
  created_at: string;
  message_id: string;
}

export interface SyncedPrivacyPrefs {
  send_read_receipts: boolean;
  show_typing_indicators: boolean;
  generate_link_previews: boolean;
  share_last_active: boolean;
}

export interface SyncedUserStateV1 {
  bookmarks: Record<string, LwwEntry<SyncedBookmark>>;
  contact_nicknames: Record<string, LwwEntry<string>>;
  archived_conversations: Record<string, LwwEntry<boolean>>;
  pinned_conversations: Record<string, LwwEntry<boolean>>;
  manually_unread_conversations: Record<string, LwwEntry<boolean>>;
  conversation_alert_modes: Record<string, LwwEntry<string>>;
  timed_mutes: Record<string, LwwEntry<SyncedTimedMute>>;
  quick_send_emojis: Record<string, LwwEntry<string>>;
  quick_reaction_emojis: LwwEntry<string[]>;
  local_read_watermarks: Record<string, LwwEntry<SyncedReadWatermark>>;
  privacy_prefs: LwwEntry<SyncedPrivacyPrefs>;
}

export interface WasmCryptoModule {
  default?: (input?: unknown) => Promise<unknown>;
  derive_supabase_auth_password(username: string, password: string): string;
  derive_key_wrapping_key(password: string, kdf_salt: Uint8Array): Uint8Array;
  generate_kdf_salt(): Uint8Array;
  generate_identity_keypair(): {
    x25519_private: Uint8Array;
    x25519_public: Uint8Array;
    ed25519_private: Uint8Array;
    ed25519_public: Uint8Array;
  };
  wrap_identity_keypair(keys_json: string, wrapping_key: Uint8Array): Uint8Array;
  unwrap_identity_keypair(wrapped: Uint8Array, wrapping_key: Uint8Array): string;
  generate_recovery_key(): RecoveryKeyBundle;
  parse_recovery_key(input: string): Uint8Array;
  derive_recovery_auth_hash(username: string, recovery_bytes: Uint8Array): string;
  derive_recovery_wrapping_key(recovery_bytes: Uint8Array, salt: Uint8Array): Uint8Array;
  wrap_identity_keypair_for_recovery(keys_json: string, wrapping_key: Uint8Array): Uint8Array;
  unwrap_identity_keypair_from_recovery(wrapped: Uint8Array, wrapping_key: Uint8Array): string;
  generate_epoch_key(): Uint8Array;
  wrap_epoch_key_for_member(
    conversation_id: string,
    epoch: number,
    epoch_key: Uint8Array,
    recipient_id: string,
    recipient_x25519_pub: Uint8Array,
    distributor_id: string,
    sender_ed25519_priv: Uint8Array
  ): {
    ephemeral_pub_key: Uint8Array;
    nonce: Uint8Array;
    wrapped_key: Uint8Array;
    signature: Uint8Array;
  };
  unwrap_epoch_key_from_member(
    conversation_id: string,
    epoch: number,
    bundle_json: string,
    recipient_id: string,
    recipient_x25519_priv: Uint8Array,
    distributor_id: string,
    sender_ed25519_pub: Uint8Array
  ): Uint8Array;
  encrypt_and_sign_message(
    conversation_id: string,
    message_id: string,
    epoch: number,
    envelope_json: string,
    epoch_key: Uint8Array,
    sender_ed25519_priv: Uint8Array
  ): SignedPayload;
  verify_and_decrypt_message(
    conversation_id: string,
    message_id: string,
    epoch: number,
    nonce: Uint8Array,
    ciphertext: Uint8Array,
    signature: Uint8Array,
    epoch_key: Uint8Array,
    sender_ed25519_pub: Uint8Array
  ): string;
  encrypt_media_attachment(
    conversation_id: string,
    message_id: string,
    epoch: number,
    plaintext: Uint8Array,
    epoch_key: Uint8Array
  ): EncryptedMediaPayload;
  decrypt_media_attachment(
    conversation_id: string,
    message_id: string,
    epoch: number,
    media_nonce_b64: string,
    expected_sha256_hex: string,
    ciphertext: Uint8Array,
    epoch_key: Uint8Array
  ): Uint8Array;
  encrypt_and_sign_reaction(
    conversation_id: string,
    message_id: string,
    user_id: string,
    epoch: number,
    envelope_json: string,
    epoch_key: Uint8Array,
    sender_ed25519_priv: Uint8Array
  ): SignedPayload;
  verify_and_decrypt_reaction(
    conversation_id: string,
    message_id: string,
    user_id: string,
    epoch: number,
    nonce: Uint8Array,
    ciphertext: Uint8Array,
    signature: Uint8Array,
    epoch_key: Uint8Array,
    sender_ed25519_pub: Uint8Array
  ): string;
  encrypt_and_sign_poll_vote(
    conversation_id: string,
    message_id: string,
    user_id: string,
    epoch: number,
    envelope_json: string,
    option_count: number,
    allow_multiple: boolean,
    epoch_key: Uint8Array,
    sender_ed25519_priv: Uint8Array
  ): SignedPayload;
  verify_and_decrypt_poll_vote(
    conversation_id: string,
    message_id: string,
    user_id: string,
    epoch: number,
    nonce: Uint8Array,
    ciphertext: Uint8Array,
    signature: Uint8Array,
    option_count: number,
    allow_multiple: boolean,
    epoch_key: Uint8Array,
    sender_ed25519_pub: Uint8Array
  ): string;
  encrypt_and_sign_group_topic(
    conversation_id: string,
    updated_by: string,
    epoch: number,
    topic: string,
    epoch_key: Uint8Array,
    sender_ed25519_priv: Uint8Array
  ): SignedPayload;
  verify_and_decrypt_group_topic(
    conversation_id: string,
    updated_by: string,
    epoch: number,
    nonce: Uint8Array,
    ciphertext: Uint8Array,
    signature: Uint8Array,
    epoch_key: Uint8Array,
    sender_ed25519_pub: Uint8Array
  ): string;
  encrypt_and_sign_chat_background(
    conversation_id: string,
    bg_id: string,
    updated_by: string,
    epoch: number,
    mime_type: string,
    plaintext: Uint8Array,
    epoch_key: Uint8Array,
    sender_ed25519_priv: Uint8Array
  ): EncryptedChatBackgroundPayload;
  verify_and_decrypt_chat_background(
    conversation_id: string,
    bg_id: string,
    updated_by: string,
    epoch: number,
    meta_nonce: Uint8Array,
    meta_ciphertext: Uint8Array,
    meta_signature: Uint8Array,
    media_ciphertext: Uint8Array,
    epoch_key: Uint8Array,
    sender_ed25519_pub: Uint8Array
  ): { meta_json: string; media_bytes: Uint8Array };
  encrypt_and_sign_user_state(
    user_id: string,
    version: bigint,
    state_json: string,
    keys_json: string
  ): SignedPayload;
  verify_and_decrypt_user_state(
    user_id: string,
    version: bigint,
    nonce: Uint8Array,
    ciphertext: Uint8Array,
    signature: Uint8Array,
    keys_json: string
  ): string;
  merge_synced_user_state(local_json: string, remote_json: string): string;
  sign_poll_close(
    conversation_id: string,
    message_id: string,
    closed_by: string,
    epoch: number,
    sender_ed25519_priv: Uint8Array
  ): Uint8Array;
  verify_poll_close(
    conversation_id: string,
    message_id: string,
    closed_by: string,
    epoch: number,
    sender_ed25519_pub: Uint8Array,
    signature: Uint8Array
  ): boolean;
  compute_identity_fingerprint(x25519_pub: Uint8Array, ed25519_pub: Uint8Array): string;
}

let wasmMod: WasmCryptoModule | null = null;

function requireWasm(): WasmCryptoModule {
  if (!wasmMod) {
    throw new Error("WASM crypto module not initialized; call initCryptoWasm() first");
  }
  return wasmMod;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/** Overwrite sensitive `Uint8Array` buffers with zeros in place. */
export function zeroizeBytes(...arrays: Array<Uint8Array | null | undefined>): void {
  for (const arr of arrays) {
    if (arr && arr.byteLength > 0) {
      arr.fill(0);
    }
  }
}

export async function initCryptoWasm(moduleOverride?: WasmCryptoModule): Promise<WasmCryptoModule> {
  if (moduleOverride) {
    wasmMod = moduleOverride;
    return wasmMod;
  }
  if (wasmMod) return wasmMod;
  const loaded = (await import(
    "../../crates/zahoo-crypto-wasm/pkg/zahoo_crypto_wasm.js" as string
  )) as WasmCryptoModule;
  if (typeof loaded.default === "function") {
    await loaded.default();
  }
  wasmMod = loaded;
  return wasmMod;
}

export function deriveAuthPassword(username: string, password: string): string {
  return requireWasm().derive_supabase_auth_password(username, password);
}

export function deriveWrappingKey(password: string, kdfSalt: Uint8Array): Uint8Array {
  return requireWasm().derive_key_wrapping_key(password, kdfSalt);
}

export function generateKdfSalt(): Uint8Array {
  return requireWasm().generate_kdf_salt();
}

export function generateIdentityKeyPair(): IdentityKeyPair {
  const raw = requireWasm().generate_identity_keypair();
  try {
    return {
      x25519_private: bytesToBase64(raw.x25519_private),
      x25519_public: bytesToBase64(raw.x25519_public),
      ed25519_private: bytesToBase64(raw.ed25519_private),
      ed25519_public: bytesToBase64(raw.ed25519_public),
    };
  } finally {
    zeroizeBytes(raw.x25519_private, raw.ed25519_private);
  }
}

export function wrapIdentityKeyPair(keys: IdentityKeyPair, wrappingKey: Uint8Array): Uint8Array {
  return requireWasm().wrap_identity_keypair(JSON.stringify(keys), wrappingKey);
}

export function unwrapIdentityKeyPair(wrapped: Uint8Array, wrappingKey: Uint8Array): IdentityKeyPair {
  const json = requireWasm().unwrap_identity_keypair(wrapped, wrappingKey);
  return JSON.parse(json) as IdentityKeyPair;
}

export function generateRecoveryKey(): RecoveryKeyBundle {
  return requireWasm().generate_recovery_key();
}

export function parseRecoveryKey(input: string): Uint8Array {
  return requireWasm().parse_recovery_key(input);
}

export function deriveRecoveryAuthHash(username: string, recoveryBytes: Uint8Array): string {
  return requireWasm().derive_recovery_auth_hash(username, recoveryBytes);
}

export function deriveRecoveryWrappingKey(recoveryBytes: Uint8Array, salt: Uint8Array): Uint8Array {
  return requireWasm().derive_recovery_wrapping_key(recoveryBytes, salt);
}

export function wrapIdentityKeyPairForRecovery(
  keys: IdentityKeyPair,
  wrappingKey: Uint8Array
): Uint8Array {
  return requireWasm().wrap_identity_keypair_for_recovery(JSON.stringify(keys), wrappingKey);
}

export function unwrapIdentityKeyPairFromRecovery(
  wrapped: Uint8Array,
  wrappingKey: Uint8Array
): IdentityKeyPair {
  const json = requireWasm().unwrap_identity_keypair_from_recovery(wrapped, wrappingKey);
  return JSON.parse(json) as IdentityKeyPair;
}

export function generateEpochKey(): Uint8Array {
  return requireWasm().generate_epoch_key();
}

export function wrapEpochKey(
  conversationId: string,
  epoch: number,
  epochKey: Uint8Array,
  recipientId: string,
  recipientX25519Pub: Uint8Array,
  distributorId: string,
  senderEd25519Priv: Uint8Array
): WrappedEpochKeyBundle {
  const raw = requireWasm().wrap_epoch_key_for_member(
    conversationId,
    epoch,
    epochKey,
    recipientId,
    recipientX25519Pub,
    distributorId,
    senderEd25519Priv
  );
  return {
    ephemeral_pub_key: bytesToBase64(raw.ephemeral_pub_key),
    nonce: bytesToBase64(raw.nonce),
    wrapped_key: bytesToBase64(raw.wrapped_key),
    signature: bytesToBase64(raw.signature),
  };
}

export function unwrapEpochKey(
  conversationId: string,
  epoch: number,
  bundle: WrappedEpochKeyBundle,
  recipientId: string,
  recipientX25519Priv: Uint8Array,
  distributorId: string,
  senderEd25519Pub: Uint8Array
): Uint8Array {
  return requireWasm().unwrap_epoch_key_from_member(
    conversationId,
    epoch,
    JSON.stringify(bundle),
    recipientId,
    recipientX25519Priv,
    distributorId,
    senderEd25519Pub
  );
}

export function encryptMessage(
  conversationId: string,
  messageId: string,
  epoch: number,
  envelope: Record<string, unknown>,
  epochKey: Uint8Array,
  senderEd25519Priv: Uint8Array
): SignedPayload {
  return requireWasm().encrypt_and_sign_message(
    conversationId,
    messageId,
    epoch,
    JSON.stringify(envelope),
    epochKey,
    senderEd25519Priv
  );
}

export function verifyDecryptMessage(
  conversationId: string,
  messageId: string,
  epoch: number,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  signature: Uint8Array,
  epochKey: Uint8Array,
  senderEd25519Pub: Uint8Array
): Record<string, unknown> {
  try {
    const json = requireWasm().verify_and_decrypt_message(
      conversationId,
      messageId,
      epoch,
      nonce,
      ciphertext,
      signature,
      epochKey,
      senderEd25519Pub
    );
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    throw new Error("VERIFICATION_FAILED");
  }
}

export function encryptMedia(
  conversationId: string,
  messageId: string,
  epoch: number,
  plaintext: Uint8Array,
  epochKey: Uint8Array
): EncryptedMediaPayload {
  return requireWasm().encrypt_media_attachment(
    conversationId,
    messageId,
    epoch,
    plaintext,
    epochKey
  );
}

export function decryptMedia(
  conversationId: string,
  messageId: string,
  epoch: number,
  mediaNonceB64: string,
  expectedSha256Hex: string,
  ciphertext: Uint8Array,
  epochKey: Uint8Array
): Uint8Array {
  try {
    return requireWasm().decrypt_media_attachment(
      conversationId,
      messageId,
      epoch,
      mediaNonceB64,
      expectedSha256Hex,
      ciphertext,
      epochKey
    );
  } catch {
    throw new Error("VERIFICATION_FAILED");
  }
}

export function encryptReaction(
  conversationId: string,
  messageId: string,
  userId: string,
  epoch: number,
  envelope: Record<string, unknown>,
  epochKey: Uint8Array,
  senderEd25519Priv: Uint8Array
): SignedPayload {
  return requireWasm().encrypt_and_sign_reaction(
    conversationId,
    messageId,
    userId,
    epoch,
    JSON.stringify(envelope),
    epochKey,
    senderEd25519Priv
  );
}

export function verifyDecryptReaction(
  conversationId: string,
  messageId: string,
  userId: string,
  epoch: number,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  signature: Uint8Array,
  epochKey: Uint8Array,
  senderEd25519Pub: Uint8Array
): Record<string, unknown> {
  try {
    const json = requireWasm().verify_and_decrypt_reaction(
      conversationId,
      messageId,
      userId,
      epoch,
      nonce,
      ciphertext,
      signature,
      epochKey,
      senderEd25519Pub
    );
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    throw new Error("VERIFICATION_FAILED");
  }
}

export function encryptPollVote(
  conversationId: string,
  messageId: string,
  userId: string,
  epoch: number,
  envelope: Record<string, unknown>,
  optionCount: number,
  allowMultiple: boolean,
  epochKey: Uint8Array,
  senderEd25519Priv: Uint8Array
): SignedPayload {
  return requireWasm().encrypt_and_sign_poll_vote(
    conversationId,
    messageId,
    userId,
    epoch,
    JSON.stringify(envelope),
    optionCount,
    allowMultiple,
    epochKey,
    senderEd25519Priv
  );
}

export function verifyDecryptPollVote(
  conversationId: string,
  messageId: string,
  userId: string,
  epoch: number,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  signature: Uint8Array,
  optionCount: number,
  allowMultiple: boolean,
  epochKey: Uint8Array,
  senderEd25519Pub: Uint8Array
): Record<string, unknown> {
  try {
    const json = requireWasm().verify_and_decrypt_poll_vote(
      conversationId,
      messageId,
      userId,
      epoch,
      nonce,
      ciphertext,
      signature,
      optionCount,
      allowMultiple,
      epochKey,
      senderEd25519Pub
    );
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    throw new Error("VERIFICATION_FAILED");
  }
}

export function encryptGroupTopic(
  conversationId: string,
  updatedBy: string,
  epoch: number,
  topic: string,
  epochKey: Uint8Array,
  senderEd25519Priv: Uint8Array
): SignedPayload {
  return requireWasm().encrypt_and_sign_group_topic(
    conversationId,
    updatedBy,
    epoch,
    topic,
    epochKey,
    senderEd25519Priv
  );
}

export function verifyDecryptGroupTopic(
  conversationId: string,
  updatedBy: string,
  epoch: number,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  signature: Uint8Array,
  epochKey: Uint8Array,
  senderEd25519Pub: Uint8Array
): Record<string, unknown> {
  try {
    const json = requireWasm().verify_and_decrypt_group_topic(
      conversationId,
      updatedBy,
      epoch,
      nonce,
      ciphertext,
      signature,
      epochKey,
      senderEd25519Pub
    );
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    throw new Error("VERIFICATION_FAILED");
  }
}

export function encryptChatBackground(
  conversationId: string,
  bgId: string,
  updatedBy: string,
  epoch: number,
  mimeType: string,
  plaintext: Uint8Array,
  epochKey: Uint8Array,
  senderEd25519Priv: Uint8Array
): EncryptedChatBackgroundPayload {
  return requireWasm().encrypt_and_sign_chat_background(
    conversationId,
    bgId,
    updatedBy,
    epoch,
    mimeType,
    plaintext,
    epochKey,
    senderEd25519Priv
  );
}

export function verifyDecryptChatBackground(
  conversationId: string,
  bgId: string,
  updatedBy: string,
  epoch: number,
  metaNonce: Uint8Array,
  metaCiphertext: Uint8Array,
  metaSignature: Uint8Array,
  mediaCiphertext: Uint8Array,
  epochKey: Uint8Array,
  senderEd25519Pub: Uint8Array
): DecryptedChatBackgroundPayload {
  try {
    const res = requireWasm().verify_and_decrypt_chat_background(
      conversationId,
      bgId,
      updatedBy,
      epoch,
      metaNonce,
      metaCiphertext,
      metaSignature,
      mediaCiphertext,
      epochKey,
      senderEd25519Pub
    );
    return {
      meta: JSON.parse(res.meta_json) as Record<string, unknown>,
      media_bytes: res.media_bytes,
    };
  } catch {
    throw new Error("VERIFICATION_FAILED");
  }
}

export function encryptUserState(
  userId: string,
  version: number,
  state: SyncedUserStateV1,
  keys: IdentityKeyPair
): SignedPayload {
  return requireWasm().encrypt_and_sign_user_state(
    userId,
    BigInt(version),
    JSON.stringify(state),
    JSON.stringify(keys)
  );
}

export function verifyDecryptUserState(
  userId: string,
  version: number,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  signature: Uint8Array,
  keys: IdentityKeyPair
): SyncedUserStateV1 {
  try {
    const json = requireWasm().verify_and_decrypt_user_state(
      userId,
      BigInt(version),
      nonce,
      ciphertext,
      signature,
      JSON.stringify(keys)
    );
    return JSON.parse(json) as SyncedUserStateV1;
  } catch {
    throw new Error("VERIFICATION_FAILED");
  }
}

export function mergeSyncedUserState(
  local: SyncedUserStateV1,
  remote: SyncedUserStateV1
): SyncedUserStateV1 {
  const json = requireWasm().merge_synced_user_state(
    JSON.stringify(local),
    JSON.stringify(remote)
  );
  return JSON.parse(json) as SyncedUserStateV1;
}

export function signPollClose(
  conversationId: string,
  messageId: string,
  closedBy: string,
  epoch: number,
  senderEd25519Priv: Uint8Array
): Uint8Array {
  return requireWasm().sign_poll_close(
    conversationId,
    messageId,
    closedBy,
    epoch,
    senderEd25519Priv
  );
}

export function verifyPollClose(
  conversationId: string,
  messageId: string,
  closedBy: string,
  epoch: number,
  senderEd25519Pub: Uint8Array,
  signature: Uint8Array
): boolean {
  try {
    return requireWasm().verify_poll_close(
      conversationId,
      messageId,
      closedBy,
      epoch,
      senderEd25519Pub,
      signature
    );
  } catch {
    return false;
  }
}

export function computeIdentityFingerprint(
  x25519Pub: Uint8Array,
  ed25519Pub: Uint8Array
): string {
  return requireWasm().compute_identity_fingerprint(x25519Pub, ed25519Pub);
}
