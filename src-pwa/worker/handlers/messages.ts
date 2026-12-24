import type {
  AttachmentKind,
  BatchRemoveMessagesDto,
  BookmarkToggleResultDto,
  ConversationLeaderboardDto,
  ConversationSharedItemsDto,
  InitialConversationLoadDto,
  LinkPreviewDto,
  MediaAttachmentDto,
  MessageDto,
  OutboxBatchItemInput,
  OutboxItemDto,
  PastedAttachmentInput,
  PinnedMessageDto,
  PollStateDto,
  PresenceInfoDto,
  ReactionSummaryDto,
  SavedBookmarkDto,
  SearchResultsDto,
  StagedFilePreviewDto,
  StagedPasteDto,
} from "../../../src/lib/types";
import {
  decryptMedia,
  encryptMedia,
  encryptMessage,
  encryptPollVote,
  encryptReaction,
  signPollClose,
  verifyDecryptChatBackground,
  verifyDecryptMessage,
  verifyDecryptPollVote,
  verifyDecryptReaction,
  verifyPollClose,
  zeroizeBytes,
} from "../crypto-bridge";
import { WorkerError } from "../protocol";
import {
  base64ToBytes,
  type MediaMetaEntry,
  type WorkerState,
} from "../state";
import { isCanonicalMessageMediaPath } from "../supabase/storage";
import type { MessageRow, ProfileRow } from "../supabase/types";
import { ensureProfiles, resolveEpochKey, validateBgObjectPath } from "./conversations";

function classifyAttachmentKind(mimeType: string): AttachmentKind {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith("image/")) return "image";
  if (lower.startsWith("video/")) return "video";
  return "file";
}

function isExecutableFileName(fileName: string): boolean {
  return /\.(exe|msi|bat|cmd|ps1|vbs|js|jar|sh|com|scr|dll)$/i.test(fileName);
}

function failedMessageDto(
  row: MessageRow,
  sender: ProfileRow | undefined,
  status: "verification_failed" | "removed" | "expired"
): MessageDto {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    sender_id: row.sender_id,
    sender_username: sender?.username ?? "",
    sender_display_name: sender?.display_name ?? "",
    sender_avatar_url: sender?.avatar_path ? `zahoo-media://avatar/${sender.avatar_path}` : null,
    epoch: row.epoch,
    status,
    text: null,
    attachment: null,
    reply_to: null,
    is_forwarded: false,
    is_pinned: false,
    pinned_at: null,
    pinned_by_display_name: null,
    is_edited: row.is_edited,
    edited_at: row.edited_at,
    is_removed: row.is_removed,
    removed_at: row.removed_at,
    created_at: row.created_at,
    seen_by: [],
    reactions: [],
    poll: null,
    link_preview: null,
    expires_at: row.expires_at,
    system_notice: null,
  };
}

export async function hydrateReactions(
  state: WorkerState,
  conversationId: string,
  messageIds: string[],
  profiles: Map<string, ProfileRow>
): Promise<Map<string, ReactionSummaryDto[]>> {
  const out = new Map<string, ReactionSummaryDto[]>();
  if (messageIds.length === 0) return out;
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const rows = await state.postgrest.listReactionsForMessages(token, conversationId, messageIds);
  if (rows.length === 0) return out;

  const missingIds = rows.map((r) => r.user_id).filter((id) => !profiles.has(id));
  if (missingIds.length > 0) {
    const extra = await ensureProfiles(state, missingIds);
    for (const [k, v] of extra) profiles.set(k, v);
  }

  const perMsg = new Map<string, Map<string, { user_id: string; display_name: string }[]>>();
  for (const r of rows) {
    const ek = await resolveEpochKey(state, r.conversation_id, r.epoch);
    const prof = profiles.get(r.user_id);
    if (!ek || !prof) continue;
    try {
      const env = verifyDecryptReaction(
        r.conversation_id,
        r.message_id,
        r.user_id,
        r.epoch,
        r.nonce,
        r.ciphertext,
        r.signature,
        ek,
        prof.public_sign_key
      );
      const emojis = Array.isArray(env.emojis) ? (env.emojis as string[]) : [];
      const emojiMap =
        perMsg.get(r.message_id) ?? new Map<string, { user_id: string; display_name: string }[]>();
      for (const emoji of emojis) {
        const reactors = emojiMap.get(emoji) ?? [];
        reactors.push({ user_id: r.user_id, display_name: prof.display_name });
        emojiMap.set(emoji, reactors);
      }
      perMsg.set(r.message_id, emojiMap);
    } catch {
      // Fail closed: drop invalid reaction
    }
  }

  for (const [mid, emojiMap] of perMsg) {
    const list: ReactionSummaryDto[] = [];
    for (const [emoji, reactors] of emojiMap) {
      list.push({
        emoji,
        count: reactors.length,
        reacted_by_me: reactors.some((u) => u.user_id === session.user_id),
        reactors,
      });
    }
    out.set(mid, list);
  }
  return out;
}

async function hydratePollStates(
  state: WorkerState,
  conversationId: string,
  pollDefs: Map<string, { question: string; options: string[]; allow_multiple: boolean }>,
  profiles: Map<string, ProfileRow>
): Promise<Map<string, PollStateDto>> {
  const out = new Map<string, PollStateDto>();
  const mids = Array.from(pollDefs.keys());
  if (mids.length === 0) return out;
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const [votes, closures] = await Promise.all([
    state.postgrest.listPollVotesForMessages(token, conversationId, mids),
    state.postgrest.listPollClosuresForMessages(token, conversationId, mids),
  ]);

  const missingIds = [
    ...votes.map((v) => v.user_id),
    ...closures.map((c) => c.closed_by),
  ].filter((id) => !profiles.has(id));
  if (missingIds.length > 0) {
    const extra = await ensureProfiles(state, missingIds);
    for (const [k, v] of extra) profiles.set(k, v);
  }

  for (const [mid, def] of pollDefs) {
    const votersByOption: Array<Array<{ user_id: string; display_name: string }>> = def.options.map(
      () => []
    );
    const allVoters = new Set<string>();
    for (const v of votes) {
      if (v.message_id !== mid) continue;
      const ek = await resolveEpochKey(state, v.conversation_id, v.epoch);
      const prof = profiles.get(v.user_id);
      if (!ek || !prof) continue;
      try {
        const env = verifyDecryptPollVote(
          v.conversation_id,
          v.message_id,
          v.user_id,
          v.epoch,
          v.nonce,
          v.ciphertext,
          v.signature,
          def.options.length,
          def.allow_multiple,
          ek,
          prof.public_sign_key
        );
        const indices = Array.isArray(env.option_indices) ? (env.option_indices as number[]) : [];
        if (indices.length > 0) allVoters.add(v.user_id);
        for (const idx of indices) {
          if (idx >= 0 && idx < votersByOption.length) {
            votersByOption[idx].push({ user_id: v.user_id, display_name: prof.display_name });
          }
        }
      } catch {
        // Fail closed
      }
    }
    const closure =
      closures.find((c) => {
        if (c.message_id !== mid) return false;
        const closerProfile = profiles.get(c.closed_by);
        if (!closerProfile) return false;
        return verifyPollClose(
          conversationId,
          c.message_id,
          c.closed_by,
          c.epoch,
          closerProfile.public_sign_key,
          c.signature
        );
      }) ?? null;
    const closedBy = closure ? profiles.get(closure.closed_by) : null;
    out.set(mid, {
      question: def.question,
      allow_multiple: def.allow_multiple,
      options: def.options.map((label, index) => ({
        index,
        label,
        vote_count: votersByOption[index].length,
        voted_by_me: votersByOption[index].some((u) => u.user_id === session.user_id),
        voters: votersByOption[index],
      })),
      total_voters: allVoters.size,
      is_closed: Boolean(closure),
      closed_by_id: closure?.closed_by ?? null,
      closed_by_display_name: closedBy?.display_name ?? null,
      closed_at: closure?.closed_at ?? null,
    });
  }
  return out;
}

export async function hydratePollForMessage(
  state: WorkerState,
  conversationId: string,
  messageId: string
): Promise<PollStateDto | null> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const row = await state.postgrest.getMessage(token, messageId);
  if (row.conversation_id !== conversationId) return null;
  if (row.is_removed || !row.nonce || !row.ciphertext || !row.signature) return null;
  const profiles = await ensureProfiles(state, [row.sender_id]);
  const sender = profiles.get(row.sender_id);
  const ek = await resolveEpochKey(state, row.conversation_id, row.epoch);
  if (!sender || !ek) return null;

  let env: Record<string, unknown>;
  try {
    env = verifyDecryptMessage(
      row.conversation_id,
      row.id,
      row.epoch,
      row.nonce,
      row.ciphertext,
      row.signature,
      ek,
      sender.public_sign_key
    );
  } catch {
    return null;
  }
  if (!env.poll || typeof env.poll !== "object") return null;
  const p = env.poll as {
    question?: unknown;
    options?: unknown;
    allow_multiple?: unknown;
  };
  if (typeof p.question !== "string" || !Array.isArray(p.options)) return null;
  const pollDefs = new Map([
    [
      row.id,
      {
        question: p.question,
        options: p.options.map(String),
        allow_multiple: Boolean(p.allow_multiple),
      },
    ],
  ]);
  const map = await hydratePollStates(state, conversationId, pollDefs, profiles);
  return map.get(row.id) ?? null;
}

export async function hydrateMessages(
  state: WorkerState,
  rows: MessageRow[]
): Promise<MessageDto[]> {
  if (rows.length === 0) return [];
  const token = await state.ensureFreshAccessToken();
  const senderIds = Array.from(new Set(rows.map((r) => r.sender_id)));
  const profiles = await ensureProfiles(state, senderIds);

  const byId = new Map<string, MessageRow>();
  for (const r of rows) byId.set(r.id, r);

  const nowMs = state.now();
  const parsedEnvs = new Map<string, Record<string, unknown>>();
  const replyIdsToFetch = new Set<string>();
  const pollDefs = new Map<
    string,
    { question: string; options: string[]; allow_multiple: boolean }
  >();

  for (const row of rows) {
    if (row.is_removed) continue;
    if (row.expires_at && Date.parse(row.expires_at) <= nowMs) continue;
    if (!row.nonce || !row.ciphertext || !row.signature) continue;
    const sender = profiles.get(row.sender_id);
    const ek = await resolveEpochKey(state, row.conversation_id, row.epoch);
    if (!sender || !ek) continue;

    try {
      const env = verifyDecryptMessage(
        row.conversation_id,
        row.id,
        row.epoch,
        row.nonce,
        row.ciphertext,
        row.signature,
        ek,
        sender.public_sign_key
      );
      parsedEnvs.set(row.id, env);
      const replyId =
        typeof env.reply_to_message_id === "string" ? env.reply_to_message_id : null;
      if (replyId && replyId !== row.id && !byId.has(replyId)) {
        replyIdsToFetch.add(replyId);
      }
      if (env.poll && typeof env.poll === "object") {
        const p = env.poll as {
          question?: unknown;
          options?: unknown;
          allow_multiple?: unknown;
        };
        if (typeof p.question === "string" && Array.isArray(p.options)) {
          pollDefs.set(row.id, {
            question: p.question,
            options: p.options.map(String),
            allow_multiple: Boolean(p.allow_multiple),
          });
        }
      }
    } catch {
      // Leave unparsed -> failed closed below
    }
  }

  // Fetch referenced reply targets to verify they belong to the same conversation
  if (replyIdsToFetch.size > 0) {
    const fetched = await state.postgrest.getMessagesByIds(token, Array.from(replyIdsToFetch));
    for (const f of fetched) byId.set(f.id, f);
  }

  const convId = rows[0].conversation_id;
  const msgIds = rows.map((r) => r.id);
  const [reactionsMap, pollMap] = await Promise.all([
    hydrateReactions(state, convId, msgIds, profiles),
    hydratePollStates(state, convId, pollDefs, profiles),
  ]);

  const dtos: MessageDto[] = [];
  for (const row of rows) {
    const sender = profiles.get(row.sender_id);
    if (row.is_removed) {
      dtos.push(failedMessageDto(row, sender, "removed"));
      continue;
    }
    if (row.expires_at && Date.parse(row.expires_at) <= nowMs) {
      dtos.push(failedMessageDto(row, sender, "expired"));
      continue;
    }
    const env = parsedEnvs.get(row.id);
    if (!env) {
      dtos.push(failedMessageDto(row, sender, "verification_failed"));
      continue;
    }

    // Authenticated reply binding & cross-conversation fail-closed rejection
    const replyId =
      typeof env.reply_to_message_id === "string" ? env.reply_to_message_id : null;
    if (replyId) {
      if (replyId === row.id) {
        dtos.push(failedMessageDto(row, sender, "verification_failed"));
        continue;
      }
      const target = byId.get(replyId);
      if (target && target.conversation_id !== row.conversation_id) {
        dtos.push(failedMessageDto(row, sender, "verification_failed"));
        continue;
      }
    }

    let attachment: MediaAttachmentDto | null = null;
    if (env.attachment && typeof env.attachment === "object") {
      const att = env.attachment as Record<string, unknown>;
      const mimeType = String(att.mime_type ?? "application/octet-stream");
      const fileName = String(att.file_name ?? "attachment");
      const kind = classifyAttachmentKind(mimeType);
      const uri =
        kind === "image" || kind === "video"
          ? `zahoo-media://chat/${row.conversation_id}/${row.id}`
          : null;
      const objectPath = row.media_object_path ?? `${row.conversation_id}/${row.id}.enc`;
      if (typeof att.media_nonce === "string" && typeof att.media_sha256 === "string") {
        const meta: MediaMetaEntry = {
          mimeType,
          nonceB64: att.media_nonce,
          sha256Hex: att.media_sha256,
          epoch: row.epoch,
          conversationId: row.conversation_id,
          messageId: row.id,
          objectPath,
        };
        state.mediaMetaCache.set(
          `zahoo-media://chat/${row.conversation_id}/${row.id}`,
          meta
        );
      }
      attachment = {
        mime_type: mimeType,
        file_name: fileName,
        size_bytes: Number(att.size_bytes ?? 0),
        kind,
        is_executable: isExecutableFileName(fileName),
        is_spoiler: Boolean(att.is_spoiler),
        width: typeof att.width === "number" ? att.width : null,
        height: typeof att.height === "number" ? att.height : null,
        media_url: uri,
      };
    }

    const dto: MessageDto = {
      id: row.id,
      conversation_id: row.conversation_id,
      sender_id: row.sender_id,
      sender_username: sender?.username ?? "",
      sender_display_name: sender?.display_name ?? "",
      sender_avatar_url: sender?.avatar_path ? `zahoo-media://avatar/${sender.avatar_path}` : null,
      epoch: row.epoch,
      status: "verified",
      text: typeof env.text === "string" ? env.text : null,
      attachment,
      reply_to: replyId
        ? (() => {
            const target = byId.get(replyId);
            if (!target) {
              return {
                message_id: replyId,
                sender_id: "",
                sender_display_name: "",
                status: "verification_failed" as const,
                text: null,
                quoted_text: null,
                has_attachment: false,
                attachment_mime: null,
                is_edited: false,
              };
            }
            return {
              message_id: replyId,
              sender_id: target.sender_id,
              sender_display_name: profiles.get(target.sender_id)?.display_name ?? "",
              status: "verified" as const,
              text: typeof env.reply_quote_text === "string" ? env.reply_quote_text : null,
              quoted_text:
                typeof env.reply_quote_text === "string" ? env.reply_quote_text : null,
              has_attachment: false,
              attachment_mime: null,
              is_edited: false,
            };
          })()
        : null,
      is_forwarded: Boolean(env.is_forwarded),
      is_pinned: false,
      pinned_at: null,
      pinned_by_display_name: null,
      is_edited: row.is_edited,
      edited_at: row.edited_at,
      is_removed: false,
      removed_at: null,
      created_at: row.created_at,
      seen_by: [],
      reactions: reactionsMap.get(row.id) ?? [],
      poll: pollMap.get(row.id) ?? null,
      link_preview: (env.link_preview as LinkPreviewDto | null | undefined) ?? null,
      expires_at: row.expires_at,
      system_notice: (env.system_notice as MessageDto["system_notice"]) ?? null,
    };
    dtos.push(dto);
  }

  state.searchIndex.indexMessages(dtos, new Date(nowMs));
  return dtos;
}

export async function handleMessageLoadInitial(
  state: WorkerState,
  params: { conversationId: string; limit?: number }
): Promise<InitialConversationLoadDto> {
  state.requireUnlockedSession();
  const [messages, pinned_messages] = await Promise.all([
    handleMessageList(state, {
      conversationId: params.conversationId,
      limit: params.limit ?? 50,
    }),
    handleMessageListPinned(state, { conversationId: params.conversationId }),
  ]);
  return { messages, pinned_messages };
}

export async function handleMessageList(
  state: WorkerState,
  params: { conversationId: string; limit?: number; before?: string; beforeId?: string }
): Promise<MessageDto[]> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const rows = await state.postgrest.listMessages(
    token,
    params.conversationId,
    params.limit ?? 50,
    params.before ?? null,
    params.beforeId ?? null
  );
  return hydrateMessages(state, rows);
}

export async function handleMessageListAround(
  state: WorkerState,
  params: { conversationId: string; targetMessageId: string; window?: number }
): Promise<MessageDto[]> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const rows = await state.postgrest.listMessagesAround(
    token,
    params.conversationId,
    params.targetMessageId,
    params.window ?? 50
  );
  return hydrateMessages(state, rows);
}

export async function handleMessageSend(
  state: WorkerState,
  params: {
    conversationId: string;
    text?: string;
    attachmentPath?: string;
    replyToMessageId?: string;
    pastedAttachment?: PastedAttachmentInput;
    pastedBlobId?: string | null;
    linkPreview?: LinkPreviewDto | null;
    replyQuoteText?: string | null;
    attachmentIsSpoiler?: boolean;
    attachmentWidth?: number | null;
    attachmentHeight?: number | null;
  }
): Promise<MessageDto> {
  const { session, ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const conv = await state.postgrest.getConversationById(token, params.conversationId);
  const ek = await resolveEpochKey(state, conv.id, conv.current_epoch);
  if (!ek) throw new WorkerError("MISSING_EPOCH_KEY", "Epoch key unavailable");

  const messageId = crypto.randomUUID();
  let mediaObjectPath: string | null = null;
  let attachmentMeta: Record<string, unknown> | null = null;

  const staged = params.pastedBlobId ? state.stagedFiles.get(params.pastedBlobId) : undefined;
  let mediaBytes: Uint8Array | null = null;
  let fileName = "";
  let mimeType = "";
  let width: number | null = params.attachmentWidth ?? null;
  let height: number | null = params.attachmentHeight ?? null;

  if (staged) {
    mediaBytes = staged.bytes;
    fileName = staged.fileName;
    mimeType = staged.mimeType;
    width = width ?? staged.width;
    height = height ?? staged.height;
  } else if (params.pastedAttachment) {
    mediaBytes = base64ToBytes(params.pastedAttachment.bytes_base64);
    fileName = params.pastedAttachment.file_name;
    mimeType = params.pastedAttachment.mime_type;
  }

  if (mediaBytes) {
    try {
      const encMedia = encryptMedia(conv.id, messageId, conv.current_epoch, mediaBytes, ek);
      mediaObjectPath = `${conv.id}/${messageId}.enc`;
      await state.storage.uploadStorageObject(
        token,
        "chat-media",
        mediaObjectPath,
        "application/octet-stream",
        encMedia.ciphertext
      );
      attachmentMeta = {
        mime_type: mimeType,
        file_name: fileName,
        size_bytes: mediaBytes.byteLength,
        media_nonce: encMedia.media_nonce_b64,
        media_sha256: encMedia.media_sha256_hex,
        is_spoiler: Boolean(params.attachmentIsSpoiler),
        ...(width !== null ? { width } : {}),
        ...(height !== null ? { height } : {}),
      };
      const uri = `zahoo-media://chat/${conv.id}/${messageId}`;
      state.mediaMetaCache.set(uri, {
        mimeType,
        nonceB64: encMedia.media_nonce_b64,
        sha256Hex: encMedia.media_sha256_hex,
        epoch: conv.current_epoch,
        conversationId: conv.id,
        messageId,
        objectPath: mediaObjectPath,
      });
    } finally {
      zeroizeBytes(mediaBytes);
      if (params.pastedBlobId && staged) {
        state.stagedFiles.delete(params.pastedBlobId);
      }
    }
  }

  const envelope: Record<string, unknown> = {
    text: params.text ?? null,
    attachment: attachmentMeta,
    ...(params.replyToMessageId ? { reply_to_message_id: params.replyToMessageId } : {}),
    ...(params.replyQuoteText ? { reply_quote_text: params.replyQuoteText } : {}),
    ...(params.linkPreview ? { link_preview: params.linkPreview } : {}),
  };

  const payload = encryptMessage(
    conv.id,
    messageId,
    conv.current_epoch,
    envelope,
    ek,
    ed25519Priv
  );
  const expiresAt =
    conv.disappearing_ttl_seconds && conv.disappearing_ttl_seconds > 0
      ? new Date(state.now() + conv.disappearing_ttl_seconds * 1000).toISOString()
      : null;

  const row = await state.postgrest.insertMessage(token, {
    id: messageId,
    conversation_id: conv.id,
    sender_id: session.user_id,
    epoch: conv.current_epoch,
    nonce: payload.nonce,
    ciphertext: payload.ciphertext,
    signature: payload.signature,
    media_object_path: mediaObjectPath,
    expires_at: expiresAt,
  });

  const [dto] = await hydrateMessages(state, [row]);
  state.emit("realtime:message_upsert", dto);
  return dto;
}

export async function handleMessageEdit(
  state: WorkerState,
  params: { messageId: string; newText: string }
): Promise<MessageDto> {
  const { session, ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const existing = await state.postgrest.getMessage(token, params.messageId);
  const ek = await resolveEpochKey(state, existing.conversation_id, existing.epoch);
  if (!ek) throw new WorkerError("MISSING_EPOCH_KEY", "Epoch key unavailable");

  let nextEnvelope: Record<string, unknown> = { text: params.newText, attachment: null };
  if (existing.nonce && existing.ciphertext && existing.signature) {
    const profiles = await ensureProfiles(state, [existing.sender_id]);
    const sender = profiles.get(existing.sender_id);
    if (sender) {
      try {
        const decrypted = verifyDecryptMessage(
          existing.conversation_id,
          existing.id,
          existing.epoch,
          existing.nonce,
          existing.ciphertext,
          existing.signature,
          ek,
          sender.public_sign_key
        );
        nextEnvelope = { ...decrypted, text: params.newText };
      } catch {
        throw new WorkerError("VERIFICATION_FAILED", "Existing message failed verification");
      }
    }
  }

  const payload = encryptMessage(
    existing.conversation_id,
    existing.id,
    existing.epoch,
    nextEnvelope,
    ek,
    ed25519Priv
  );
  const updated = await state.postgrest.updateEditedMessage(
    token,
    session.user_id,
    existing.id,
    payload.nonce,
    payload.ciphertext,
    payload.signature
  );
  const [dto] = await hydrateMessages(state, [updated]);
  state.emit("realtime:message_upsert", dto);
  return dto;
}

export async function handleMessageRemove(
  state: WorkerState,
  params: { messageId: string }
): Promise<MessageDto> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const existing = await state.postgrest.getMessage(token, params.messageId);
  const mediaPath = await state.postgrest.rpcRemoveSentMessage(token, params.messageId);
  if (mediaPath) {
    await state.storage.deleteStorageObject(token, "chat-media", mediaPath).catch(() => {});
  }
  state.searchIndex.removeMessage(existing.conversation_id, existing.id);
  const removed = await state.postgrest.getMessage(token, params.messageId);
  const [dto] = await hydrateMessages(state, [removed]);
  state.emit("realtime:message_upsert", dto);
  return dto;
}

export async function handleMessageRemoveBatch(
  state: WorkerState,
  params: { conversationId: string; messageIds: string[] }
): Promise<BatchRemoveMessagesDto> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const removed = await state.postgrest.rpcRemoveSentMessagesBatch(
    token,
    params.conversationId,
    params.messageIds
  );
  const removedIds = removed.map((r) => r.id);
  for (const r of removed) {
    state.searchIndex.removeMessage(params.conversationId, r.id);
    if (r.media_object_path) {
      await state.storage.deleteStorageObject(token, "chat-media", r.media_object_path).catch(() => {});
    }
  }
  const rows = await state.postgrest.getMessagesByIds(token, removedIds);
  const updated_messages = await hydrateMessages(state, rows);
  return { removed_ids: removedIds, updated_messages };
}

export async function handleMessageForward(
  state: WorkerState,
  params: {
    sourceConversationId: string;
    messageIds: string[];
    targetConversationId: string;
  }
): Promise<MessageDto[]> {
  const { session, ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const [sourceRows, targetConv] = await Promise.all([
    state.postgrest.getMessagesByIds(token, params.messageIds),
    state.postgrest.getConversationById(token, params.targetConversationId),
  ]);
  const targetEk = await resolveEpochKey(state, targetConv.id, targetConv.current_epoch);
  if (!targetEk) throw new WorkerError("MISSING_EPOCH_KEY", "Epoch key unavailable");

  const hydrated = await hydrateMessages(state, sourceRows);
  const out: MessageDto[] = [];
  for (const src of hydrated) {
    if (src.status !== "verified") continue;
    const newId = crypto.randomUUID();
    const enc = encryptMessage(
      targetConv.id,
      newId,
      targetConv.current_epoch,
      { text: src.text, attachment: null, is_forwarded: true },
      targetEk,
      ed25519Priv
    );
    const expiresAt =
      targetConv.disappearing_ttl_seconds && targetConv.disappearing_ttl_seconds > 0
        ? new Date(state.now() + targetConv.disappearing_ttl_seconds * 1000).toISOString()
        : null;
    const row = await state.postgrest.insertMessage(token, {
      id: newId,
      conversation_id: targetConv.id,
      sender_id: session.user_id,
      epoch: targetConv.current_epoch,
      nonce: enc.nonce,
      ciphertext: enc.ciphertext,
      signature: enc.signature,
      media_object_path: null,
      expires_at: expiresAt,
    });
    const [dto] = await hydrateMessages(state, [row]);
    out.push(dto);
    state.emit("realtime:message_upsert", dto);
  }
  return out;
}

export async function handleMessagePin(
  state: WorkerState,
  params: { conversationId: string; messageId: string }
): Promise<PinnedMessageDto> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const pin = await state.postgrest.pinMessage(
    token,
    session.user_id,
    params.conversationId,
    params.messageId
  );
  const row = await state.postgrest.getMessage(token, params.messageId);
  const [msg] = await hydrateMessages(state, [row]);
  state.emit("realtime:pins_changed", { conversation_id: params.conversationId });
  return {
    conversation_id: pin.conversation_id,
    message_id: pin.message_id,
    pinned_by_id: pin.pinned_by,
    pinned_by_display_name: session.display_name,
    pinned_at: pin.pinned_at,
    message: msg,
  };
}

export async function handleMessageUnpin(
  state: WorkerState,
  params: { conversationId: string; messageId: string }
): Promise<void> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  await state.postgrest.unpinMessage(token, params.conversationId, params.messageId);
  state.emit("realtime:pins_changed", { conversation_id: params.conversationId });
}

export async function handleMessageListPinned(
  state: WorkerState,
  params: { conversationId: string }
): Promise<PinnedMessageDto[]> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const pins = await state.postgrest.listPinnedMessages(token, params.conversationId);
  if (pins.length === 0) return [];
  const rows = await state.postgrest.getMessagesByIds(
    token,
    pins.map((p) => p.message_id)
  );
  const hydrated = await hydrateMessages(state, rows);
  const msgById = new Map(hydrated.map((m) => [m.id, m]));
  const profiles = await ensureProfiles(
    state,
    pins.map((p) => p.pinned_by)
  );
  return pins
    .map((p) => {
      const msg = msgById.get(p.message_id);
      if (!msg) return null;
      return {
        conversation_id: p.conversation_id,
        message_id: p.message_id,
        pinned_by_id: p.pinned_by,
        pinned_by_display_name: profiles.get(p.pinned_by)?.display_name ?? "",
        pinned_at: p.pinned_at,
        message: msg,
      };
    })
    .filter((x): x is PinnedMessageDto => x !== null);
}

export async function handleMessageToggleReaction(
  state: WorkerState,
  params: { conversationId: string; messageId: string; emoji: string }
): Promise<ReactionSummaryDto[]> {
  const { session, ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const conv = await state.postgrest.getConversationById(token, params.conversationId);
  const ek = await resolveEpochKey(state, conv.id, conv.current_epoch);
  if (!ek) throw new WorkerError("MISSING_EPOCH_KEY", "Epoch key unavailable");

  const existing = await state.postgrest.listReactionsForMessages(
    token,
    params.conversationId,
    [params.messageId]
  );
  const mine = existing.find((r) => r.user_id === session.user_id);
  let myEmojis: string[] = [];
  if (mine) {
    const mineEk = await resolveEpochKey(state, mine.conversation_id, mine.epoch);
    const prof = (await ensureProfiles(state, [session.user_id])).get(session.user_id);
    if (mineEk && prof) {
      try {
        const env = verifyDecryptReaction(
          mine.conversation_id,
          mine.message_id,
          mine.user_id,
          mine.epoch,
          mine.nonce,
          mine.ciphertext,
          mine.signature,
          mineEk,
          prof.public_sign_key
        );
        myEmojis = Array.isArray(env.emojis) ? (env.emojis as string[]) : [];
      } catch {
        myEmojis = [];
      }
    }
  }

  if (myEmojis.includes(params.emoji)) {
    myEmojis = myEmojis.filter((e) => e !== params.emoji);
  } else {
    myEmojis = [...myEmojis, params.emoji];
  }

  if (myEmojis.length === 0) {
    await state.postgrest.deleteMessageReaction(
      token,
      params.conversationId,
      params.messageId,
      session.user_id
    );
  } else {
    const enc = encryptReaction(
      params.conversationId,
      params.messageId,
      session.user_id,
      conv.current_epoch,
      { emojis: myEmojis },
      ek,
      ed25519Priv
    );
    await state.postgrest.upsertMessageReaction(token, {
      conversation_id: params.conversationId,
      message_id: params.messageId,
      user_id: session.user_id,
      epoch: conv.current_epoch,
      nonce: enc.nonce,
      ciphertext: enc.ciphertext,
      signature: enc.signature,
      updated_at: new Date(state.now()).toISOString(),
    });
  }

  const profiles = await ensureProfiles(state, [session.user_id]);
  const map = await hydrateReactions(state, params.conversationId, [params.messageId], profiles);
  const reactions = map.get(params.messageId) ?? [];
  state.emit("realtime:reactions_changed", {
    conversation_id: params.conversationId,
    message_id: params.messageId,
    reactions,
  });
  return reactions;
}

export async function handleMessageMarkSeen(
  state: WorkerState,
  params: { conversationId: string; upToMessageId: string }
): Promise<void> {
  state.requireUnlockedSession();
  if (!state.sendReadReceipts) return;
  const token = await state.ensureFreshAccessToken();
  await state.postgrest.rpcMarkConversationReadUpTo(
    token,
    params.conversationId,
    params.upToMessageId
  );
}

export async function handlePollCreate(
  state: WorkerState,
  params: {
    conversationId: string;
    question: string;
    options: string[];
    allowMultiple: boolean;
  }
): Promise<MessageDto> {
  const { session, ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const conv = await state.postgrest.getConversationById(token, params.conversationId);
  const ek = await resolveEpochKey(state, conv.id, conv.current_epoch);
  if (!ek) throw new WorkerError("MISSING_EPOCH_KEY", "Epoch key unavailable");

  const messageId = crypto.randomUUID();
  const enc = encryptMessage(
    conv.id,
    messageId,
    conv.current_epoch,
    {
      text: null,
      attachment: null,
      poll: {
        question: params.question,
        options: params.options,
        allow_multiple: params.allowMultiple,
      },
    },
    ek,
    ed25519Priv
  );
  const row = await state.postgrest.insertMessage(token, {
    id: messageId,
    conversation_id: conv.id,
    sender_id: session.user_id,
    epoch: conv.current_epoch,
    nonce: enc.nonce,
    ciphertext: enc.ciphertext,
    signature: enc.signature,
    media_object_path: null,
    expires_at: null,
  });
  const [dto] = await hydrateMessages(state, [row]);
  state.emit("realtime:message_upsert", dto);
  return dto;
}

export async function handlePollVote(
  state: WorkerState,
  params: { conversationId: string; messageId: string; optionIndices: number[] }
): Promise<PollStateDto> {
  const { session, ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const row = await state.postgrest.getMessage(token, params.messageId);
  const [hydrated] = await hydrateMessages(state, [row]);
  if (!hydrated.poll) throw new WorkerError("NOT_FOUND", "Poll not found");
  const ek = await resolveEpochKey(state, row.conversation_id, row.epoch);
  if (!ek) throw new WorkerError("MISSING_EPOCH_KEY", "Epoch key unavailable");

  if (params.optionIndices.length === 0) {
    await state.postgrest.deletePollVote(
      token,
      params.conversationId,
      params.messageId,
      session.user_id
    );
  } else {
    const enc = encryptPollVote(
      params.conversationId,
      params.messageId,
      session.user_id,
      row.epoch,
      { option_indices: params.optionIndices },
      hydrated.poll.options.length,
      hydrated.poll.allow_multiple,
      ek,
      ed25519Priv
    );
    await state.postgrest.upsertPollVote(token, {
      conversation_id: params.conversationId,
      message_id: params.messageId,
      user_id: session.user_id,
      epoch: row.epoch,
      nonce: enc.nonce,
      ciphertext: enc.ciphertext,
      signature: enc.signature,
      updated_at: new Date(state.now()).toISOString(),
    });
  }
  const [updated] = await hydrateMessages(state, [row]);
  const poll = updated.poll!;
  state.emit("realtime:poll_updated", {
    conversation_id: params.conversationId,
    message_id: params.messageId,
    poll,
  });
  return poll;
}

export async function handlePollClose(
  state: WorkerState,
  params: { conversationId: string; messageId: string }
): Promise<PollStateDto> {
  const { session, ed25519Priv } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const row = await state.postgrest.getMessage(token, params.messageId);
  const signature = signPollClose(
    params.conversationId,
    params.messageId,
    session.user_id,
    row.epoch,
    ed25519Priv
  );
  await state.postgrest.insertPollClosure(token, {
    conversation_id: params.conversationId,
    message_id: params.messageId,
    closed_by: session.user_id,
    epoch: row.epoch,
    signature,
    closed_at: new Date(state.now()).toISOString(),
  });
  const [updated] = await hydrateMessages(state, [row]);
  const poll = updated.poll!;
  state.emit("realtime:poll_updated", {
    conversation_id: params.conversationId,
    message_id: params.messageId,
    poll,
  });
  return poll;
}

export async function handleLoadMediaBlob(
  state: WorkerState,
  params: { uri: string }
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  state.requireUnlockedSession();
  const cached = state.mediaCache.get(params.uri);
  if (cached) {
    return { bytes: new Uint8Array(cached.bytes), mimeType: cached.mimeType };
  }

  const meta = state.mediaMetaCache.get(params.uri);
  if (!meta) {
    // Support encrypted chat backgrounds: zahoo-media://bg/<cid>/<bg_id>
    const bgMatch = /^zahoo-media:\/\/bg\/([^/]+)\/([^/]+)$/.exec(params.uri);
    if (bgMatch) {
      const [, cid, bgId] = bgMatch;
      const token = await state.ensureFreshAccessToken();
      let conv = state.conversationCache.get(cid);
      if (!conv) {
        conv = await state.postgrest.getConversationById(token, cid);
        state.conversationCache.set(cid, conv);
      }
      if (
        !conv.bg_id ||
        conv.bg_id !== bgId ||
        !conv.bg_object_path ||
        !validateBgObjectPath(cid, bgId, conv.bg_object_path) ||
        conv.bg_epoch === null ||
        !conv.bg_updated_by ||
        !conv.bg_nonce ||
        !conv.bg_ciphertext ||
        !conv.bg_signature
      ) {
        throw new WorkerError(
          "VERIFICATION_FAILED",
          "Chat background metadata missing or non-canonical"
        );
      }
      const ek = await resolveEpochKey(state, cid, conv.bg_epoch);
      const profiles = await ensureProfiles(state, [conv.bg_updated_by]);
      const updater = profiles.get(conv.bg_updated_by);
      if (!ek || !updater) {
        throw new WorkerError("VERIFICATION_FAILED", "Chat background key or signer unavailable");
      }
      const ciphertext = await state.storage.downloadStorageObject(
        token,
        "chat-media",
        conv.bg_object_path
      );
      let res: { meta: Record<string, unknown>; media_bytes: Uint8Array };
      try {
        res = verifyDecryptChatBackground(
          cid,
          bgId,
          conv.bg_updated_by,
          conv.bg_epoch,
          conv.bg_nonce,
          conv.bg_ciphertext,
          conv.bg_signature,
          ciphertext,
          ek,
          updater.public_sign_key
        );
      } catch {
        throw new WorkerError(
          "VERIFICATION_FAILED",
          "Chat background decryption or signature verification failed"
        );
      }
      const mimeType =
        typeof res.meta.mime_type === "string" && res.meta.mime_type
          ? res.meta.mime_type
          : "image/png";
      state.cacheMediaBytes(params.uri, res.media_bytes, mimeType);
      return { bytes: new Uint8Array(res.media_bytes), mimeType };
    }

    // Support avatar URIs directly from the avatars bucket.
    const avatarMatch = /^zahoo-media:\/\/avatar\/(.+)$/.exec(params.uri);
    if (avatarMatch) {
      const objectPath = avatarMatch[1];
      const token = await state.ensureFreshAccessToken();
      const bytes = await state.storage.downloadStorageObject(token, "avatars", objectPath);
      const lower = objectPath.toLowerCase();
      const mimeType = lower.endsWith(".png")
        ? "image/png"
        : lower.endsWith(".webp")
          ? "image/webp"
          : lower.endsWith(".gif")
            ? "image/gif"
            : "image/jpeg";
      state.cacheMediaBytes(params.uri, bytes, mimeType);
      return { bytes, mimeType };
    }
    // Attempt to resolve metadata from server if chat URI wasn't hydrated yet
    const match = /^zahoo-media:\/\/chat\/([^/]+)\/([^/]+)$/.exec(params.uri);
    if (!match) {
      throw new WorkerError("NOT_FOUND", "Unknown media URI");
    }
    const [, cid, mid] = match;
    const token = await state.ensureFreshAccessToken();
    const row = await state.postgrest.getMessage(token, mid);
    if (row.conversation_id !== cid) {
      throw new WorkerError("VERIFICATION_FAILED", "Media conversation mismatch");
    }
    await hydrateMessages(state, [row]);
  }

  const resolved = state.mediaMetaCache.get(params.uri);
  if (!resolved) {
    throw new WorkerError("NOT_FOUND", "Media metadata unavailable");
  }
  if (
    !isCanonicalMessageMediaPath(
      resolved.conversationId,
      resolved.messageId,
      resolved.objectPath
    )
  ) {
    throw new WorkerError("VERIFICATION_FAILED", "Non-canonical media path");
  }

  const ek = await resolveEpochKey(state, resolved.conversationId, resolved.epoch);
  if (!ek) {
    throw new WorkerError("VERIFICATION_FAILED", "Missing epoch key for media");
  }

  const token = await state.ensureFreshAccessToken();
  const ciphertext = await state.storage.downloadStorageObject(
    token,
    "chat-media",
    resolved.objectPath
  );
  let plaintext: Uint8Array;
  try {
    plaintext = decryptMedia(
      resolved.conversationId,
      resolved.messageId,
      resolved.epoch,
      resolved.nonceB64,
      resolved.sha256Hex,
      ciphertext,
      ek
    );
  } catch {
    throw new WorkerError("VERIFICATION_FAILED", "Media decryption or SHA-256 verification failed");
  }

  state.cacheMediaBytes(params.uri, plaintext, resolved.mimeType);
  return { bytes: plaintext, mimeType: resolved.mimeType };
}

export async function handleLinkPreviewFetch(
  state: WorkerState,
  params: { url: string }
): Promise<LinkPreviewDto | null> {
  state.requireUnlockedSession();
  if (!state.generateLinkPreviews) {
    return null;
  }
  const token = await state.ensureFreshAccessToken();
  const res = await state.postgrest.fetchLinkPreviewEdge(token, params.url);
  if (!res) return null;
  return {
    url: res.url,
    title: res.title ?? res.url,
    description: res.description ?? null,
    site_name: res.site_name ?? null,
  };
}

export async function handleSearchMessages(
  state: WorkerState,
  params: { query: string; conversationId?: string; limit?: number }
): Promise<SearchResultsDto> {
  const { session } = state.requireUnlockedSession();
  return state.searchIndex.search(params.query, {
    conversationId: params.conversationId ?? null,
    limit: params.limit ?? 50,
    currentUserId: session.user_id,
    contactNicknames: session.contact_nicknames,
    now: new Date(state.now()),
  });
}

export async function handleConversationListSharedItems(
  state: WorkerState,
  params: { conversationId: string }
): Promise<ConversationSharedItemsDto> {
  state.requireUnlockedSession();
  return state.searchIndex.listSharedItems(params.conversationId, new Date(state.now()));
}

export async function handleConversationLeaderboard(
  state: WorkerState,
  params: { conversationId: string }
): Promise<ConversationLeaderboardDto> {
  state.requireUnlockedSession();
  return state.searchIndex.leaderboard(params.conversationId, new Date(state.now()));
}

export async function handleBookmarkToggle(
  state: WorkerState,
  params: { conversationId: string; messageId: string }
): Promise<BookmarkToggleResultDto> {
  const { session } = state.requireUnlockedSession();
  const exists = (session.bookmarks ?? []).some(
    (b) => b.conversation_id === params.conversationId && b.message_id === params.messageId
  );
  if (exists) {
    session.bookmarks = session.bookmarks.filter(
      (b) => !(b.conversation_id === params.conversationId && b.message_id === params.messageId)
    );
    await state.vault.saveSession(session);
    await state.sync.recordBookmarkDelete(params.conversationId, params.messageId);
    await state.reloadSyncFields();
    return {
      saved: false,
      bookmarked_message_ids: (state.session?.bookmarks ?? session.bookmarks).map((b) =>
        String(b.message_id)
      ),
    };
  }
  const token = await state.ensureFreshAccessToken();
  const row = await state.postgrest.getMessage(token, params.messageId);
  const [dto] = await hydrateMessages(state, [row]);
  const entry = {
    conversation_id: params.conversationId,
    message_id: params.messageId,
    sender_id: dto.sender_id,
    sender_display_name: dto.sender_display_name,
    text_preview: dto.text ? dto.text.slice(0, 120) : null,
    attachment_file_name: dto.attachment?.file_name ?? null,
    attachment_is_spoiler: Boolean(dto.attachment?.is_spoiler),
    expires_at: dto.expires_at ?? null,
    message_created_at: dto.created_at,
    saved_at: new Date(state.now()).toISOString(),
  };
  session.bookmarks = [entry, ...(session.bookmarks ?? [])];
  await state.vault.saveSession(session);
  await state.sync.recordBookmarkUpsert(entry);
  await state.reloadSyncFields();
  return {
    saved: true,
    bookmarked_message_ids: (state.session?.bookmarks ?? session.bookmarks).map((b) =>
      String(b.message_id)
    ),
  };
}

export async function handleBookmarkList(state: WorkerState): Promise<SavedBookmarkDto[]> {
  const { session } = state.requireUnlockedSession();
  return (session.bookmarks ?? []).map((b) => ({
    conversation_id: String(b.conversation_id ?? ""),
    conversation_title: String(b.conversation_id ?? ""),
    message_id: String(b.message_id ?? ""),
    sender_id: String(b.sender_id ?? ""),
    sender_display_name: String(b.sender_display_name ?? ""),
    text_preview: (b.text_preview as string | null) ?? null,
    attachment_file_name: (b.attachment_file_name as string | null) ?? null,
    attachment_is_spoiler: Boolean(b.attachment_is_spoiler),
    message_created_at: String(b.message_created_at ?? ""),
    saved_at: String(b.saved_at ?? ""),
  }));
}

export function handleTypingSetStatus(
  state: WorkerState,
  params: { conversationId: string; isTyping: boolean }
): void {
  const { session } = state.requireUnlockedSession();
  if (!state.showTypingIndicators) return;
  state.realtime.broadcastTyping(
    params.conversationId,
    session.user_id,
    session.display_name,
    params.isTyping
  );
}

export function handleRealtimeSetActiveConversation(
  state: WorkerState,
  params: { conversationId: string | null }
): void {
  state.requireUnlockedSession();
  state.realtime.setActiveConversation(params.conversationId);
}

export function handlePresenceSetStatus(
  state: WorkerState,
  params: {
    availability: PresenceInfoDto["availability"];
    statusNote?: string | null;
    expiresAt?: string | null;
  }
): PresenceInfoDto {
  const { session } = state.requireUnlockedSession();
  state.myAvailability = params.availability;
  state.myStatusNote = params.statusNote ?? null;
  state.myStatusExpiresAt = params.expiresAt ?? null;
  state.realtime.setLocalPresence(session.user_id, state.myAvailability, state.myStatusNote);
  void state.sync
    .projectOpaquePushDnd(state.myAvailability, state.myStatusExpiresAt)
    .catch(() => {});
  return {
    availability: state.myAvailability,
    status_note: state.myStatusNote,
    status_expires_at: state.myStatusExpiresAt,
    last_active_at: null,
  };
}

export async function handleAttachmentStagePastedBytes(
  state: WorkerState,
  params: {
    bytes: Uint8Array | ArrayBuffer;
    fileName: string;
    mimeType: string;
    width?: number | null;
    height?: number | null;
  }
): Promise<StagedPasteDto> {
  state.requireUnlockedSession();
  const data = params.bytes instanceof Uint8Array ? new Uint8Array(params.bytes) : new Uint8Array(params.bytes);
  const pasteId = crypto.randomUUID();
  state.stagedFiles.set(pasteId, {
    fileName: params.fileName,
    mimeType: params.mimeType,
    bytes: data,
    width: params.width ?? null,
    height: params.height ?? null,
  });
  return {
    paste_id: pasteId,
    file_name: params.fileName,
    mime_type: params.mimeType,
    size_bytes: data.byteLength,
    kind: classifyAttachmentKind(params.mimeType),
    is_executable: isExecutableFileName(params.fileName),
    width: params.width ?? null,
    height: params.height ?? null,
  };
}

export function handleAttachmentDiscardStagedPaste(
  state: WorkerState,
  params: { pasteId: string }
): void {
  const entry = state.stagedFiles.get(params.pasteId);
  if (entry) {
    zeroizeBytes(entry.bytes);
    state.stagedFiles.delete(params.pasteId);
  }
}

export function handleAttachmentStagePreview(
  state: WorkerState,
  params: { filePaths: string[] }
): StagedFilePreviewDto[] {
  state.requireUnlockedSession();
  return params.filePaths.map((id) => {
    const entry = state.stagedFiles.get(id);
    if (!entry) {
      return {
        file_path: id,
        file_name: id,
        mime_type: "application/octet-stream",
        size_bytes: 0,
        kind: "file" as const,
        is_executable: false,
        preview_data_url: null,
        error: "Staged file not found",
      };
    }
    return {
      file_path: id,
      file_name: entry.fileName,
      mime_type: entry.mimeType,
      size_bytes: entry.bytes.byteLength,
      kind: classifyAttachmentKind(entry.mimeType),
      is_executable: isExecutableFileName(entry.fileName),
      width: entry.width,
      height: entry.height,
      preview_data_url: null,
      error: null,
    };
  });
}

export async function handleOutboxList(
  state: WorkerState,
  params: { conversationId?: string }
): Promise<OutboxItemDto[]> {
  state.requireUnlockedSession();
  const items = await state.outbox.list();
  const filtered = params.conversationId
    ? items.filter((i) => i.conversation_id === params.conversationId)
    : items;
  return filtered.map((i) => ({
    client_id: i.client_id,
    conversation_id: i.conversation_id,
    text: i.text,
    attachment_file_name: i.attachment_file_name,
    attachment_mime_type: i.attachment_mime_type,
    attachment_kind: i.attachment_kind,
    reply_to_message_id: i.reply_to_message_id,
    reply_quote_text: i.reply_quote_text,
    attachment_is_spoiler: i.attachment_is_spoiler,
    status: i.status,
    error_message: i.error_message,
    created_at: i.created_at,
  }));
}

export async function handleOutboxEnqueue(
  state: WorkerState,
  params: {
    conversationId: string;
    text?: string;
    attachmentPath?: string;
    pastedAttachment?: PastedAttachmentInput;
    pastedBlobId?: string | null;
    linkPreview?: LinkPreviewDto | null;
    replyToMessageId?: string;
    replyQuoteText?: string | null;
    attachmentIsSpoiler?: boolean;
  }
): Promise<OutboxItemDto> {
  state.requireUnlockedSession();
  if (params.attachmentPath || params.pastedBlobId || params.pastedAttachment) {
    throw new WorkerError(
      "UNSUPPORTED_ON_PWA",
      "Offline outbox attachments are not supported yet"
    );
  }
  const item = await state.outbox.enqueue({
    conversation_id: params.conversationId,
    text: params.text ?? null,
    reply_to_message_id: params.replyToMessageId ?? null,
    reply_quote_text: params.replyQuoteText ?? null,
    link_preview: params.linkPreview ?? null,
    attachment_is_spoiler: params.attachmentIsSpoiler ?? false,
  });
  return { ...item };
}

export async function handleOutboxEnqueueBatch(
  state: WorkerState,
  params: { conversationId: string; items: OutboxBatchItemInput[] }
): Promise<OutboxItemDto[]> {
  state.requireUnlockedSession();
  for (const it of params.items) {
    if (it.attachment_path || it.pasted_blob_id || it.pasted_attachment) {
      throw new WorkerError(
        "UNSUPPORTED_ON_PWA",
        "Offline outbox attachments are not supported yet"
      );
    }
  }
  const created = await state.outbox.enqueueBatch(
    params.items.map((it) => ({
      conversation_id: params.conversationId,
      text: it.text ?? null,
      reply_to_message_id: it.reply_to_message_id ?? null,
      reply_quote_text: it.reply_quote_text ?? null,
      link_preview: it.link_preview ?? null,
      attachment_is_spoiler: it.attachment_is_spoiler ?? false,
    }))
  );
  return created.map((i) => ({ ...i }));
}
