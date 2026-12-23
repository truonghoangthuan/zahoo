import type {
  ConversationDto,
  ConversationMemberDto,
} from "../../../src/lib/types";
import {
  encryptChatBackground,
  encryptGroupTopic,
  encryptMessage,
  generateEpochKey,
  unwrapEpochKey,
  verifyDecryptGroupTopic,
  wrapEpochKey,
  zeroizeBytes,
} from "../crypto-bridge";
import { WorkerError } from "../protocol";
import { bytesToBase64, type WorkerState } from "../state";
import type {
  ConversationMemberRow,
  ConversationRow,
  HistoricalWrappedKeyRpcItem,
  ProfileRow,
  WrappedKeyRpcItem,
} from "../supabase/types";

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return `\\x${hex}`;
}

function directPairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

export async function ensureProfiles(
  state: WorkerState,
  userIds: string[]
): Promise<Map<string, ProfileRow>> {
  const missing = Array.from(new Set(userIds)).filter((id) => !state.profileCache.has(id));
  if (missing.length > 0) {
    const token = await state.ensureFreshAccessToken();
    const fetched = await state.postgrest.getProfilesByIds(token, missing);
    for (const p of fetched) {
      state.profileCache.set(p.id, p);
    }
  }
  const out = new Map<string, ProfileRow>();
  for (const id of userIds) {
    const p = state.profileCache.get(id);
    if (p) out.set(id, p);
  }
  return out;
}

export async function resolveEpochKey(
  state: WorkerState,
  conversationId: string,
  epoch: number
): Promise<Uint8Array | null> {
  const cached = state.getCachedEpochKey(conversationId, epoch);
  if (cached) return cached;

  const { session, x25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const rows = await state.postgrest.listMemberKeysForRecipient(
    token,
    conversationId,
    session.user_id
  );
  if (rows.length === 0) return null;

  const distIds = Array.from(new Set(rows.map((r) => r.distributor_id)));
  const profiles = await ensureProfiles(state, distIds);

  let found: Uint8Array | null = null;
  for (const row of rows) {
    const dist = profiles.get(row.distributor_id);
    if (!dist) continue;
    try {
      const unwrapped = unwrapEpochKey(
        row.conversation_id,
        row.epoch,
        {
          ephemeral_pub_key: bytesToBase64(row.ephemeral_pub_key),
          nonce: bytesToBase64(row.nonce),
          wrapped_key: bytesToBase64(row.wrapped_key),
          signature: bytesToBase64(row.signature),
        },
        row.recipient_id,
        x25519Priv,
        row.distributor_id,
        dist.public_sign_key
      );
      await state.persistEpochKey(row.conversation_id, row.epoch, unwrapped);
      if (row.epoch === epoch) found = state.getCachedEpochKey(conversationId, epoch);
      zeroizeBytes(unwrapped);
    } catch {
      // Skip invalid wrapped key bundle
    }
  }
  return found;
}

function b64ToPgHex(b64: string): string {
  const bin = atob(b64);
  let hex = "";
  for (let i = 0; i < bin.length; i++) {
    hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
  }
  return `\\x${hex}`;
}

async function buildWrappedKeyRpcItems(
  state: WorkerState,
  conversationId: string,
  epoch: number,
  epochKey: Uint8Array,
  recipientIds: string[]
): Promise<WrappedKeyRpcItem[]> {
  const { session, ed25519Priv } = state.requireUnlockedSession();
  const profiles = await ensureProfiles(state, recipientIds);
  const items: WrappedKeyRpcItem[] = [];
  for (const rid of recipientIds) {
    const prof = profiles.get(rid);
    if (!prof) continue;
    const bundle = wrapEpochKey(
      conversationId,
      epoch,
      epochKey,
      rid,
      prof.public_enc_key,
      session.user_id,
      ed25519Priv
    );
    items.push({
      recipient_id: rid,
      ephemeral_pub_key_b64: b64ToPgHex(bundle.ephemeral_pub_key),
      nonce_b64: b64ToPgHex(bundle.nonce),
      wrapped_key_b64: b64ToPgHex(bundle.wrapped_key),
      signature_b64: b64ToPgHex(bundle.signature),
    });
  }
  return items;
}

export async function buildConversationDto(
  state: WorkerState,
  conv: ConversationRow,
  memberRows?: ConversationMemberRow[],
  unreadCount = 0
): Promise<ConversationDto> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const members =
    memberRows ?? (await state.postgrest.listConversationMembers(token, conv.id));
  const profiles = await ensureProfiles(
    state,
    members.map((m) => m.user_id)
  );

  const memberDtos: ConversationMemberDto[] = members.map((m) => {
    const p = profiles.get(m.user_id);
    const presence = state.realtime.getUserPresence(m.user_id);
    return {
      user_id: m.user_id,
      username: p?.username ?? "",
      display_name: p?.display_name ?? "",
      avatar_url: p?.avatar_path ? `zahoo-media://avatar/${p.avatar_path}` : null,
      is_online: presence.availability !== "offline",
      availability: presence.availability,
      status_note: presence.status_note,
      last_active_at: p?.share_last_active ? p.last_active_at : null,
      is_host: conv.host_id === m.user_id,
      joined_at: m.joined_at,
    };
  });

  let topic: string | null = null;
  if (
    conv.topic_epoch !== null &&
    conv.topic_updated_by &&
    conv.topic_nonce &&
    conv.topic_ciphertext &&
    conv.topic_signature
  ) {
    const ek = await resolveEpochKey(state, conv.id, conv.topic_epoch);
    const updater = profiles.get(conv.topic_updated_by);
    if (ek && updater) {
      try {
        const res = verifyDecryptGroupTopic(
          conv.id,
          conv.topic_updated_by,
          conv.topic_epoch,
          conv.topic_nonce,
          conv.topic_ciphertext,
          conv.topic_signature,
          ek,
          updater.public_sign_key
        );
        topic = typeof res.topic === "string" ? res.topic : null;
      } catch {
        topic = null;
      }
    }
  }

  state.conversationCache.set(conv.id, conv);
  const isSelf = !conv.is_group && members.length === 1 && members[0].user_id === session.user_id;

  return {
    id: conv.id,
    is_group: conv.is_group,
    name: conv.name,
    avatar_url: conv.avatar_path ? `zahoo-media://avatar/${conv.avatar_path}` : null,
    topic,
    host_id: conv.host_id,
    current_epoch: conv.current_epoch,
    needs_rekey: conv.needs_rekey,
    channel_fingerprint: null,
    members: memberDtos,
    latest_preview: null,
    latest_timestamp: conv.updated_at,
    unread_count: unreadCount,
    is_self: isSelf,
    unread_attention_message_ids: [],
    disappearing_ttl_seconds: conv.disappearing_ttl_seconds,
    background_url:
      conv.bg_id && conv.bg_object_path ? `zahoo-media://bg/${conv.id}/${conv.bg_id}` : null,
    background_verification_failed: false,
    updated_at: conv.updated_at,
  };
}

export async function handleConversationList(state: WorkerState): Promise<ConversationDto[]> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const convs = await state.postgrest.listConversationsForUser(token);
  if (convs.length === 0) return [];
  const allMembers = await state.postgrest.listConversationMembersForConversations(
    token,
    convs.map((c) => c.id)
  );
  const unread = await state.postgrest.rpcGetUnreadCounts(token).catch(() => ({} as Record<string, number>));

  const byConv = new Map<string, ConversationMemberRow[]>();
  for (const m of allMembers) {
    const arr = byConv.get(m.conversation_id) ?? [];
    arr.push(m);
    byConv.set(m.conversation_id, arr);
  }
  return Promise.all(
    convs.map((c) => buildConversationDto(state, c, byConv.get(c.id) ?? [], unread[c.id] ?? 0))
  );
}

export async function handleConversationOpenNoteToSelf(
  state: WorkerState
): Promise<ConversationDto> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const pairKey = directPairKey(session.user_id, session.user_id);
  const existing = await state.postgrest.findDirectConversation(token, pairKey);
  if (existing) {
    return buildConversationDto(state, existing);
  }
  const convId = crypto.randomUUID();
  const epochKey = generateEpochKey();
  try {
    const wrapped = await buildWrappedKeyRpcItems(state, convId, 1, epochKey, [session.user_id]);
    const conv = await state.postgrest.createConversation(
      token,
      { id: convId, is_group: false, name: null, direct_pair_key: pairKey },
      [session.user_id],
      wrapped
    );
    await state.persistEpochKey(convId, 1, epochKey);
    return buildConversationDto(state, conv);
  } finally {
    zeroizeBytes(epochKey);
  }
}

export async function handleConversationStartDirect(
  state: WorkerState,
  params: { contactUserId: string }
): Promise<ConversationDto> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const pairKey = directPairKey(session.user_id, params.contactUserId);
  const existing = await state.postgrest.findDirectConversation(token, pairKey);
  if (existing) {
    return buildConversationDto(state, existing);
  }
  const convId = crypto.randomUUID();
  const epochKey = generateEpochKey();
  const members = Array.from(new Set([session.user_id, params.contactUserId]));
  try {
    const wrapped = await buildWrappedKeyRpcItems(state, convId, 1, epochKey, members);
    const conv = await state.postgrest.createConversation(
      token,
      { id: convId, is_group: false, name: null, direct_pair_key: pairKey },
      members,
      wrapped
    );
    await state.persistEpochKey(convId, 1, epochKey);
    return buildConversationDto(state, conv);
  } finally {
    zeroizeBytes(epochKey);
  }
}

export async function handleConversationCreateGroup(
  state: WorkerState,
  params: { name: string; memberUserIds: string[]; avatarFilePath?: string | null; topic?: string | null }
): Promise<ConversationDto> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const convId = crypto.randomUUID();
  const members = Array.from(new Set([session.user_id, ...params.memberUserIds]));
  const epochKey = generateEpochKey();
  try {
    const wrapped = await buildWrappedKeyRpcItems(state, convId, 1, epochKey, members);
    const conv = await state.postgrest.createConversation(
      token,
      { id: convId, is_group: true, name: params.name.trim(), direct_pair_key: null },
      members,
      wrapped
    );
    await state.persistEpochKey(convId, 1, epochKey);
    const dto = await buildConversationDto(state, conv);
    state.emit("realtime:conversation_updated", dto);
    return dto;
  } finally {
    zeroizeBytes(epochKey);
  }
}

export async function handleConversationRenameGroup(
  state: WorkerState,
  params: { conversationId: string; name: string }
): Promise<ConversationDto> {
  const { session, ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const conv = await state.postgrest.getConversationById(token, params.conversationId);
  const ek = await resolveEpochKey(state, conv.id, conv.current_epoch);
  let notice;
  if (ek) {
    const noticeId = crypto.randomUUID();
    const enc = encryptMessage(
      conv.id,
      noticeId,
      conv.current_epoch,
      { text: null, attachment: null, system_notice: { kind: "group_name_changed", new_name: params.name } },
      ek,
      ed25519Priv
    );
    notice = {
      notice_id: noticeId,
      epoch: conv.current_epoch,
      nonce: enc.nonce,
      ciphertext: enc.ciphertext,
      signature: enc.signature,
    };
  }
  const updated = await state.postgrest.renameGroup(token, conv.id, params.name.trim(), notice);
  const dto = await buildConversationDto(state, updated);
  state.emit("realtime:conversation_updated", dto);
  void session;
  return dto;
}

export async function handleConversationUpdateGroupTopic(
  state: WorkerState,
  params: { conversationId: string; topic: string | null }
): Promise<ConversationDto> {
  const { session, ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const conv = await state.postgrest.getConversationById(token, params.conversationId);
  const trimmed = params.topic?.trim() || null;
  let updated: ConversationRow;
  if (!trimmed) {
    updated = await state.postgrest.rpcUpdateGroupTopic(token, conv.id, null, null, null, null);
  } else {
    const ek = await resolveEpochKey(state, conv.id, conv.current_epoch);
    if (!ek) throw new WorkerError("MISSING_EPOCH_KEY", "Epoch key unavailable");
    const enc = encryptGroupTopic(
      conv.id,
      session.user_id,
      conv.current_epoch,
      trimmed,
      ek,
      ed25519Priv
    );
    updated = await state.postgrest.rpcUpdateGroupTopic(
      token,
      conv.id,
      conv.current_epoch,
      enc.nonce,
      enc.ciphertext,
      enc.signature
    );
  }
  const dto = await buildConversationDto(state, updated);
  state.emit("realtime:conversation_updated", dto);
  return dto;
}

export function validateBgObjectPath(
  conversationId: string,
  bgId: string,
  objectPath: string
): boolean {
  return objectPath === `${conversationId}/bg_${bgId}.enc`;
}

function extensionForImageMime(mimeType: string, fileName: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("png")) return "png";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("gif")) return "gif";
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  const dot = fileName.lastIndexOf(".");
  if (dot >= 0) {
    const ext = fileName.slice(dot + 1).toLowerCase();
    if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) return ext === "jpeg" ? "jpg" : ext;
  }
  return "png";
}

export async function handleConversationUpdateGroupAvatar(
  state: WorkerState,
  params: { conversationId: string; avatarFilePath: string | null; pastedBlobId?: string | null }
): Promise<ConversationDto> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  let avatarPath: string | null = params.avatarFilePath ? params.avatarFilePath : null;
  if (params.pastedBlobId) {
    const staged = state.stagedFiles.get(params.pastedBlobId);
    if (!staged) throw new WorkerError("NOT_FOUND", "Staged avatar file not found");
    const ext = extensionForImageMime(staged.mimeType, staged.fileName);
    const objectPath = `groups/${params.conversationId}/${crypto.randomUUID()}.${ext}`;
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
  const updated = await state.postgrest.rpcUpdateGroupAvatar(
    token,
    params.conversationId,
    avatarPath
  );
  const dto = await buildConversationDto(state, updated);
  state.emit("realtime:conversation_updated", dto);
  return dto;
}

export async function handleConversationSetBackground(
  state: WorkerState,
  params: {
    conversationId: string;
    imageFilePath?: string | null;
    pastedBlobId?: string | null;
  }
): Promise<ConversationDto> {
  const { ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const conv = await state.postgrest.getConversationById(token, params.conversationId);
  const ek = await resolveEpochKey(state, conv.id, conv.current_epoch);
  if (!ek) throw new WorkerError("MISSING_EPOCH_KEY", "Epoch key unavailable");

  const noticeId = crypto.randomUUID();
  const makeNotice = (isReset: boolean) => {
    const enc = encryptMessage(
      conv.id,
      noticeId,
      conv.current_epoch,
      { text: null, attachment: null, system_notice: { kind: "chat_background_changed", is_reset: isReset } },
      ek,
      ed25519Priv
    );
    return {
      notice_id: noticeId,
      epoch: conv.current_epoch,
      nonce: enc.nonce,
      ciphertext: enc.ciphertext,
      signature: enc.signature,
    };
  };

  if (!params.pastedBlobId && !params.imageFilePath) {
    const prevObjectPath =
      conv.bg_id && conv.bg_object_path && validateBgObjectPath(conv.id, conv.bg_id, conv.bg_object_path)
        ? conv.bg_object_path
        : null;
    const updated = await state.postgrest.rpcSetConversationBackground(
      token,
      conv.id,
      {
        bg_id: null,
        bg_epoch: null,
        bg_object_path: null,
        bg_nonce: null,
        bg_ciphertext: null,
        bg_signature: null,
      },
      makeNotice(true)
    );
    if (prevObjectPath) {
      await state.storage.deleteStorageObject(token, "chat-media", prevObjectPath).catch(() => {});
    }
    state.conversationCache.set(conv.id, updated);
    const dto = await buildConversationDto(state, updated);
    state.emit("realtime:conversation_updated", dto);
    return dto;
  }

  const blobId = params.pastedBlobId ?? null;
  if (!blobId) {
    throw new WorkerError("UNSUPPORTED_ON_PWA", "Use browser file upload for chat background");
  }
  const staged = state.stagedFiles.get(blobId);
  if (!staged) {
    throw new WorkerError("NOT_FOUND", "Staged background image not found");
  }
  const bgId = crypto.randomUUID();
  const objectPath = `${conv.id}/bg_${bgId}.enc`;
  const mimeType = staged.mimeType || "image/png";
  const { session } = state.requireUnlockedSession();
  try {
    const encrypted = encryptChatBackground(
      conv.id,
      bgId,
      session.user_id,
      conv.current_epoch,
      mimeType,
      staged.bytes,
      ek,
      ed25519Priv
    );
    await state.storage.uploadStorageObject(
      token,
      "chat-media",
      objectPath,
      "application/octet-stream",
      encrypted.media_ciphertext
    );
    const updated = await state.postgrest.rpcSetConversationBackground(
      token,
      conv.id,
      {
        bg_id: bgId,
        bg_epoch: conv.current_epoch,
        bg_object_path: objectPath,
        bg_nonce: encrypted.meta_nonce,
        bg_ciphertext: encrypted.meta_ciphertext,
        bg_signature: encrypted.meta_signature,
      },
      makeNotice(false)
    );
    state.conversationCache.set(conv.id, updated);
    const dto = await buildConversationDto(state, updated);
    state.emit("realtime:conversation_updated", dto);
    return dto;
  } finally {
    zeroizeBytes(staged.bytes);
    state.stagedFiles.delete(blobId);
  }
}

export async function handleConversationAddGroupMember(
  state: WorkerState,
  params: { conversationId: string; contactUserId: string }
): Promise<ConversationDto> {
  const { session, ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const conv = await state.postgrest.getConversationById(token, params.conversationId);
  const profiles = await ensureProfiles(state, [params.contactUserId]);
  const target = profiles.get(params.contactUserId);
  if (!target) throw new WorkerError("NOT_FOUND", "Target user not found");

  const historicalKeys: HistoricalWrappedKeyRpcItem[] = [];
  for (let epoch = 1; epoch <= conv.current_epoch; epoch++) {
    const ek = await resolveEpochKey(state, conv.id, epoch);
    if (!ek) continue;
    const bundle = wrapEpochKey(
      conv.id,
      epoch,
      ek,
      target.id,
      target.public_enc_key,
      session.user_id,
      ed25519Priv
    );
    historicalKeys.push({
      epoch,
      recipient_id: target.id,
      ephemeral_pub_key_b64: b64ToPgHex(bundle.ephemeral_pub_key),
      nonce_b64: b64ToPgHex(bundle.nonce),
      wrapped_key_b64: b64ToPgHex(bundle.wrapped_key),
      signature_b64: b64ToPgHex(bundle.signature),
    });
  }

  await state.postgrest.addGroupMemberWithKeys(token, conv.id, target.id, historicalKeys);
  const dto = await buildConversationDto(state, conv);
  state.emit("realtime:conversation_updated", dto);
  return dto;
}

export async function handleConversationRemoveGroupMember(
  state: WorkerState,
  params: { conversationId: string; targetUserId: string }
): Promise<ConversationDto> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const conv = await state.postgrest.getConversationById(token, params.conversationId);
  const members = await state.postgrest.listConversationMembers(token, conv.id);
  const remaining = members.map((m) => m.user_id).filter((id) => id !== params.targetUserId);
  const nextEpoch = conv.current_epoch + 1;
  const newEpochKey = generateEpochKey();
  try {
    const wrapped = await buildWrappedKeyRpcItems(state, conv.id, nextEpoch, newEpochKey, remaining);
    await state.postgrest.rpcRemoveOrLeaveGroupMember(
      token,
      conv.id,
      params.targetUserId,
      nextEpoch,
      wrapped
    );
    await state.persistEpochKey(conv.id, nextEpoch, newEpochKey);
    const updated = await state.postgrest.getConversationById(token, conv.id);
    const dto = await buildConversationDto(state, updated);
    state.emit("realtime:conversation_updated", dto);
    return dto;
  } finally {
    zeroizeBytes(newEpochKey);
  }
}

export async function handleConversationLeaveGroup(
  state: WorkerState,
  params: { conversationId: string }
): Promise<void> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const conv = await state.postgrest.getConversationById(token, params.conversationId);
  const members = await state.postgrest.listConversationMembers(token, conv.id);
  const remaining = members.map((m) => m.user_id).filter((id) => id !== session.user_id);
  const nextEpoch = conv.current_epoch + 1;
  const newEpochKey = generateEpochKey();
  try {
    const wrapped = await buildWrappedKeyRpcItems(state, conv.id, nextEpoch, newEpochKey, remaining);
    await state.postgrest.rpcRemoveOrLeaveGroupMember(
      token,
      conv.id,
      session.user_id,
      nextEpoch,
      wrapped
    );
    await state.evictConversationCaches(conv.id);
    state.emit("realtime:conversation_removed", { conversation_id: conv.id });
  } finally {
    zeroizeBytes(newEpochKey);
  }
}

export async function handleConversationMarkAllRead(state: WorkerState): Promise<number> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  return state.postgrest.rpcMarkAllConversationsRead(token);
}

export async function handleConversationSetDisappearingTimer(
  state: WorkerState,
  params: { conversationId: string; ttlSeconds: number | null }
): Promise<ConversationDto> {
  const { ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const conv = await state.postgrest.getConversationById(token, params.conversationId);
  const ek = await resolveEpochKey(state, conv.id, conv.current_epoch);
  if (!ek) throw new WorkerError("MISSING_EPOCH_KEY", "Epoch key unavailable");
  const noticeId = crypto.randomUUID();
  const enc = encryptMessage(
    conv.id,
    noticeId,
    conv.current_epoch,
    {
      text: null,
      attachment: null,
      system_notice: { kind: "disappearing_timer_changed", ttl_seconds: params.ttlSeconds },
    },
    ek,
    ed25519Priv
  );
  const updated = await state.postgrest.rpcSetConversationDisappearingTimer(
    token,
    conv.id,
    params.ttlSeconds,
    {
      notice_id: noticeId,
      epoch: conv.current_epoch,
      nonce: enc.nonce,
      ciphertext: enc.ciphertext,
      signature: enc.signature,
    }
  );
  void bytesToHex;
  return buildConversationDto(state, updated);
}
