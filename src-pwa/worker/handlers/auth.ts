import type {
  GeneratedRecoveryKeyDto,
  RecoveryKeyStatusDto,
  SessionRestoreDto,
  UserProfileDto,
} from "../../../src/lib/types";
import {
  deriveAuthPassword,
  deriveRecoveryAuthHash,
  deriveRecoveryWrappingKey,
  deriveWrappingKey,
  generateIdentityKeyPair,
  generateKdfSalt,
  generateRecoveryKey,
  parseRecoveryKey,
  unwrapIdentityKeyPair,
  unwrapIdentityKeyPairFromRecovery,
  wrapIdentityKeyPair,
  wrapIdentityKeyPairForRecovery,
  zeroizeBytes,
} from "../crypto-bridge";
import { WorkerError } from "../protocol";
import {
  base64ToBytes,
  bytesToBase64,
  type WorkerState,
} from "../state";
import { DEFAULT_PWA_IDLE_LOCK_MINUTES, type VaultLockedStub, type VaultSessionRecord } from "../vault";

function makeLockedStub(s: VaultSessionRecord): VaultLockedStub {
  return {
    user_id: s.user_id,
    username: s.username,
    display_name: s.display_name,
    kdf_salt_b64: s.kdf_salt_b64,
    wrapped_priv_keys_b64: s.wrapped_priv_keys_b64,
    access_token: s.access_token,
    refresh_token: s.refresh_token,
    idle_lock_minutes: s.idle_lock_minutes,
  };
}

import { connectWorkerRealtime } from "./realtime";

export async function handleAuthRegister(
  state: WorkerState,
  params: { username: string; password: string; displayName: string }
): Promise<UserProfileDto> {
  const username = params.username.trim().toLowerCase();
  const displayName = params.displayName.trim() || username;
  const authPassword = deriveAuthPassword(username, params.password);
  const kdfSalt = generateKdfSalt();
  const wrappingKey = deriveWrappingKey(params.password, kdfSalt);
  const keys = generateIdentityKeyPair();
  let wrappedKeys: Uint8Array;
  try {
    wrappedKeys = wrapIdentityKeyPair(keys, wrappingKey);
  } finally {
    zeroizeBytes(wrappingKey);
  }

  const tokens = await state.authClient.authSignup(username, authPassword);
  await state.postgrest.insertProfile(tokens.access_token, {
    id: tokens.user_id,
    username,
    display_name: displayName,
    avatar_path: null,
    public_enc_key: base64ToBytes(keys.x25519_public),
    public_sign_key: base64ToBytes(keys.ed25519_public),
  });
  await state.postgrest.insertProfileKeyBackup(tokens.access_token, {
    id: tokens.user_id,
    wrapped_priv_keys: wrappedKeys,
    kdf_salt: kdfSalt,
  });

  const session: VaultSessionRecord = {
    user_id: tokens.user_id,
    username,
    display_name: displayName,
    avatar_url: null,
    x25519_private_b64: keys.x25519_private,
    x25519_public_b64: keys.x25519_public,
    ed25519_private_b64: keys.ed25519_private,
    ed25519_public_b64: keys.ed25519_public,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    kdf_salt_b64: bytesToBase64(kdfSalt),
    wrapped_priv_keys_b64: bytesToBase64(wrappedKeys),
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
    last_active_at_ms: state.now(),
  };

  await state.vault.saveSession(session);
  state.installUnlockedSession(session);
  connectWorkerRealtime(state, session.user_id, session.access_token);
  return state.buildUserProfileDto(session);
}

export async function handleAuthLogin(
  state: WorkerState,
  params: { username: string; password: string }
): Promise<SessionRestoreDto> {
  const username = params.username.trim().toLowerCase();
  const authPassword = deriveAuthPassword(username, params.password);
  const tokens = await state.authClient.authSignin(username, authPassword);
  const [profile, backup] = await Promise.all([
    state.postgrest.getProfile(tokens.access_token, tokens.user_id),
    state.postgrest.getProfileKeyBackup(tokens.access_token, tokens.user_id),
  ]);

  const wrappingKey = deriveWrappingKey(params.password, backup.kdf_salt);
  let keys;
  try {
    keys = unwrapIdentityKeyPair(backup.wrapped_priv_keys, wrappingKey);
  } catch {
    throw new WorkerError("AUTH_REJECTED", "Failed to unwrap identity keys");
  } finally {
    zeroizeBytes(wrappingKey);
  }

  const session: VaultSessionRecord = {
    user_id: tokens.user_id,
    username: profile.username,
    display_name: profile.display_name,
    avatar_url: profile.avatar_path,
    x25519_private_b64: keys.x25519_private,
    x25519_public_b64: keys.x25519_public,
    ed25519_private_b64: keys.ed25519_private,
    ed25519_public_b64: keys.ed25519_public,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    kdf_salt_b64: bytesToBase64(backup.kdf_salt),
    wrapped_priv_keys_b64: bytesToBase64(backup.wrapped_priv_keys),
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
    last_active_at_ms: state.now(),
  };

  await state.vault.saveSession(session);
  state.installUnlockedSession(session);
  connectWorkerRealtime(state, session.user_id, session.access_token);
  return state.buildSessionRestoreDto();
}

export async function handleAuthRestoreSession(state: WorkerState): Promise<SessionRestoreDto> {
  const stored = await state.vault.loadSession();
  if (!stored) {
    state.lockInMemoryAndClearCaches(null);
    return state.buildSessionRestoreDto();
  }

  if (state.vault.shouldIdleLock(stored, state.now())) {
    if (!stored.is_locked) {
      await state.vault.saveSession({ ...stored, is_locked: true });
    }
    const stub = makeLockedStub(stored);
    state.lockInMemoryAndClearCaches(stub);
    state.realtime.setLockedAway(stub.user_id, true);
    const dto = state.buildSessionRestoreDto();
    state.emit("session:locked", dto);
    return dto;
  }

  const touched: VaultSessionRecord = { ...stored, last_active_at_ms: state.now() };
  await state.vault.saveSession(touched);
  state.installUnlockedSession(touched);
  connectWorkerRealtime(state, touched.user_id, touched.access_token);
  return state.buildSessionRestoreDto();
}

export async function handleAuthLockSession(state: WorkerState): Promise<SessionRestoreDto> {
  const stored = await state.vault.loadSession();
  if (!stored) {
    state.lockInMemoryAndClearCaches(null);
    return state.buildSessionRestoreDto();
  }
  await state.vault.saveSession({ ...stored, is_locked: true });
  const stub = makeLockedStub(stored);
  state.lockInMemoryAndClearCaches(stub);
  state.realtime.setLockedAway(stub.user_id, true);
  state.realtime.disconnect();
  const dto = state.buildSessionRestoreDto();
  state.emit("session:locked", dto);
  return dto;
}

export async function handleAuthUnlockSession(
  state: WorkerState,
  params: { password: string }
): Promise<SessionRestoreDto> {
  const stored = await state.vault.loadSession();
  if (!stored) {
    throw new WorkerError("NOT_AUTHENTICATED", "No stored session");
  }

  const salt = base64ToBytes(stored.kdf_salt_b64);
  const wrapped = base64ToBytes(stored.wrapped_priv_keys_b64);
  const wrappingKey = deriveWrappingKey(params.password, salt);
  let keys;
  try {
    keys = unwrapIdentityKeyPair(wrapped, wrappingKey);
  } catch {
    throw new WorkerError("AUTH_REJECTED", "Incorrect password");
  } finally {
    zeroizeBytes(wrappingKey);
  }

  const unlocked: VaultSessionRecord = {
    ...stored,
    x25519_private_b64: keys.x25519_private,
    x25519_public_b64: keys.x25519_public,
    ed25519_private_b64: keys.ed25519_private,
    ed25519_public_b64: keys.ed25519_public,
    is_locked: false,
    last_active_at_ms: state.now(),
  };

  await state.vault.saveSession(unlocked);
  state.installUnlockedSession(unlocked);
  state.realtime.setLockedAway(unlocked.user_id, false);
  connectWorkerRealtime(state, unlocked.user_id, unlocked.access_token);
  return state.buildSessionRestoreDto();
}

export async function handleAuthLogout(state: WorkerState): Promise<void> {
  state.realtime.disconnect();
  state.lockInMemoryAndClearCaches(null);
  await state.vault.wipeAll();
}

export async function handleAuthChangePassword(
  state: WorkerState,
  params: { currentPassword: string; newPassword: string }
): Promise<void> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const currentAuth = deriveAuthPassword(session.username, params.currentPassword);
  const newAuth = deriveAuthPassword(session.username, params.newPassword);
  const newSalt = generateKdfSalt();
  const newWrapKey = deriveWrappingKey(params.newPassword, newSalt);
  let newWrapped: Uint8Array;
  try {
    newWrapped = wrapIdentityKeyPair(state.buildIdentityKeyPair(), newWrapKey);
  } finally {
    zeroizeBytes(newWrapKey);
  }

  await state.postgrest.rpcChangeAccountPassword(token, currentAuth, newAuth, newWrapped, newSalt);
  const next: VaultSessionRecord = {
    ...session,
    kdf_salt_b64: bytesToBase64(newSalt),
    wrapped_priv_keys_b64: bytesToBase64(newWrapped),
  };
  state.session = next;
  await state.vault.saveSession(next);
}

export async function handleAuthRecoveryKeyStatus(
  state: WorkerState
): Promise<RecoveryKeyStatusDto> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  return state.postgrest.rpcGetRecoveryKeyStatus(token);
}

export async function handleAuthGenerateRecoveryKey(
  state: WorkerState,
  params: { currentPassword: string }
): Promise<GeneratedRecoveryKeyDto> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  // Verify current password before rotating recovery key.
  const verifyKey = deriveWrappingKey(params.currentPassword, base64ToBytes(session.kdf_salt_b64));
  try {
    unwrapIdentityKeyPair(base64ToBytes(session.wrapped_priv_keys_b64), verifyKey);
  } catch {
    throw new WorkerError("AUTH_REJECTED", "Current password is incorrect");
  } finally {
    zeroizeBytes(verifyKey);
  }

  const bundle = generateRecoveryKey();
  const recSalt = generateKdfSalt();
  const recWrapKey = deriveRecoveryWrappingKey(bundle.raw_bytes, recSalt);
  const recAuthToken = deriveRecoveryAuthHash(session.username, bundle.raw_bytes);
  let recWrapped: Uint8Array;
  try {
    recWrapped = wrapIdentityKeyPairForRecovery(state.buildIdentityKeyPair(), recWrapKey);
  } finally {
    zeroizeBytes(recWrapKey, bundle.raw_bytes);
  }

  const updated_at = await state.postgrest.rpcSetRecoveryKeyBackup(
    token,
    recWrapped,
    recSalt,
    recAuthToken
  );
  return { recovery_key: bundle.formatted, updated_at };
}

export async function handleAuthRecoverAccount(
  state: WorkerState,
  params: { username: string; recoveryKey: string; newPassword: string }
): Promise<SessionRestoreDto> {
  const username = params.username.trim().toLowerCase();
  const recoveryBytes = parseRecoveryKey(params.recoveryKey);
  const recAuth = deriveRecoveryAuthHash(username, recoveryBytes);
  const backup = await state.postgrest.rpcFetchRecoveryBackup(username, recAuth);
  const recWrapKey = deriveRecoveryWrappingKey(recoveryBytes, backup.kdf_salt);
  let keys;
  try {
    keys = unwrapIdentityKeyPairFromRecovery(backup.wrapped_priv_keys, recWrapKey);
  } catch {
    throw new WorkerError("AUTH_REJECTED", "Invalid recovery key");
  } finally {
    zeroizeBytes(recWrapKey, recoveryBytes);
  }

  const newAuth = deriveAuthPassword(username, params.newPassword);
  const newSalt = generateKdfSalt();
  const newWrapKey = deriveWrappingKey(params.newPassword, newSalt);
  let newWrapped: Uint8Array;
  try {
    newWrapped = wrapIdentityKeyPair(keys, newWrapKey);
  } finally {
    zeroizeBytes(newWrapKey);
  }

  await state.postgrest.rpcCompleteAccountRecovery(
    username,
    recAuth,
    newAuth,
    newWrapped,
    newSalt
  );
  return handleAuthLogin(state, { username, password: params.newPassword });
}

export async function handleProfileUpdate(
  state: WorkerState,
  params: { displayName?: string; avatarFilePath?: string; pastedBlobId?: string | null }
): Promise<UserProfileDto> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  let avatarPath: string | undefined;
  if (params.pastedBlobId) {
    const staged = state.stagedFiles.get(params.pastedBlobId);
    if (!staged) throw new WorkerError("NOT_FOUND", "Staged avatar file not found");
    const lower = (staged.mimeType || "").toLowerCase();
    const ext = lower.includes("png") ? "png" : lower.includes("webp") ? "webp" : "jpg";
    const objectPath = `${session.user_id}/${crypto.randomUUID()}.${ext}`;
    try {
      await state.storage.uploadStorageObject(
        token,
        "avatars",
        objectPath,
        staged.mimeType || "image/png",
        staged.bytes
      );
      avatarPath = objectPath;
    } finally {
      zeroizeBytes(staged.bytes);
      state.stagedFiles.delete(params.pastedBlobId);
    }
  }
  const updated = await state.postgrest.updateProfile(token, session.user_id, {
    display_name: params.displayName,
    ...(avatarPath !== undefined ? { avatar_path: avatarPath } : {}),
  });
  const next: VaultSessionRecord = {
    ...session,
    display_name: updated.display_name,
    avatar_url: updated.avatar_path,
  };
  state.session = next;
  await state.vault.saveSession(next);
  const dto = state.buildUserProfileDto(next);
  state.emit("session:profile_updated", dto);
  return dto;
}

export async function handleNotifyAppVisibility(
  state: WorkerState,
  params: { visible: boolean }
): Promise<void> {
  if (!params.visible) {
    if (state.session) {
      await state.vault.touchActivity(state.now());
      state.session = { ...state.session, last_active_at_ms: state.now() };
    }
    return;
  }
  const stored = await state.vault.loadSession();
  if (!stored) return;
  if (state.vault.shouldIdleLock(stored, state.now())) {
    await handleAuthLockSession(state);
    return;
  }
  if (state.session) {
    const now = state.now();
    state.session = { ...state.session, last_active_at_ms: now };
    await state.vault.saveSession(state.session);
  }
}
