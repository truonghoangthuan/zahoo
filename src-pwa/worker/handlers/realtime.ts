import type {
  ConversationAlertMode,
  ReadReceiptsBatchPayload,
  SeenReceiptDto,
  TimedMuteDto,
} from "../../../src/lib/types";
import type { WorkerState } from "../state";
import { buildConversationDto, ensureProfiles } from "./conversations";
import {
  hydrateMessages,
  hydratePollForMessage,
  hydrateReactions,
} from "./messages";

interface ReadBatchState {
  pending: Map<string, Set<string>>;
  scheduled: boolean;
}

const readBatchStates = new WeakMap<WorkerState, ReadBatchState>();

function getReadBatchState(state: WorkerState): ReadBatchState {
  let entry = readBatchStates.get(state);
  if (!entry) {
    entry = { pending: new Map(), scheduled: false };
    readBatchStates.set(state, entry);
  }
  return entry;
}

function isUnlocked(state: WorkerState): boolean {
  return state.session !== null && state.lockedStub === null;
}

function emitPresenceChanged(state: WorkerState): void {
  const presenceByUser = state.realtime.presenceMap();
  const onlineIds = Object.entries(presenceByUser)
    .filter(([, p]) => p.availability !== "offline")
    .map(([uid]) => uid);
  state.emit("realtime:presence_changed", {
    online_user_ids: onlineIds,
    presence_by_user: presenceByUser,
    last_active_by_user: state.realtime.lastActiveMap(),
  });
}

function emitOrganizationUpdated(state: WorkerState): void {
  const s = state.session;
  if (!s) return;
  const alertModes = (s.conversation_alert_modes ?? {}) as Record<
    string,
    ConversationAlertMode
  >;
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
  state.emit("preferences:conversation_organization_updated", {
    conversation_alert_modes: alertModes,
    muted_conversation_ids: mutedIds,
    timed_mutes: timedMutes,
    archived_conversation_ids: s.archived_conversation_ids ?? [],
    pinned_conversation_ids: s.pinned_conversation_ids ?? [],
    manually_unread_conversation_ids: s.manually_unread_conversation_ids ?? [],
  });
}

function extractQuickSendEmojis(state: WorkerState): Record<string, string> {
  const snap = state.session?.synced_state_snapshot as
    | { quick_send_emojis?: Record<string, { value?: string | null }> }
    | null
    | undefined;
  const out: Record<string, string> = {};
  if (!snap?.quick_send_emojis || typeof snap.quick_send_emojis !== "object") {
    return out;
  }
  for (const [cid, entry] of Object.entries(snap.quick_send_emojis)) {
    if (entry && typeof entry.value === "string") {
      out[cid] = entry.value;
    }
  }
  return out;
}

async function syncAndEmitUserState(
  state: WorkerState,
  userId: string
): Promise<void> {
  if (!isUnlocked(state) || state.session?.user_id !== userId) return;
  try {
    await state.sync.syncNow();
    await state.reloadSyncFields();
  } catch {
    return;
  }
  if (!isUnlocked(state) || state.session?.user_id !== userId) return;
  emitOrganizationUpdated(state);
  state.emit("preferences:contact_nicknames_updated", {
    contact_nicknames: { ...(state.session.contact_nicknames ?? {}) },
  });
  state.emit("preferences:emoji_preferences_updated", {
    quick_send_emojis: extractQuickSendEmojis(state),
    quick_reaction_emojis: [...(state.session.quick_reaction_emojis ?? [])],
  });
}

function getData(
  frame: Record<string, unknown>
): {
  table?: unknown;
  type?: unknown;
  record?: Record<string, unknown>;
  old_record?: Record<string, unknown>;
} | null {
  const payload = frame.payload as { data?: Record<string, unknown> } | undefined;
  if (!payload || typeof payload !== "object") return null;
  const data = payload.data;
  if (!data || typeof data !== "object") return null;
  return data as {
    table?: unknown;
    type?: unknown;
    record?: Record<string, unknown>;
    old_record?: Record<string, unknown>;
  };
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

async function handleMessageChange(
  state: WorkerState,
  data: NonNullable<ReturnType<typeof getData>>
): Promise<void> {
  const changeType = asString(data.type) ?? "";
  const isDelete = changeType === "DELETE";
  const source = isDelete ? data.old_record : data.record;
  const convId = asString(source?.conversation_id);
  const msgId = asString(source?.id);

  if (isDelete) {
    if (convId && msgId) {
      const mediaUri = `zahoo-media://chat/${convId}/${msgId}`;
      state.mediaCache.delete(mediaUri);
      state.mediaMetaCache.delete(mediaUri);
      state.searchIndex.removeMessage(convId, msgId);
      if (state.session) {
        const before = (state.session.bookmarks ?? []).length;
        const nextBookmarks = (state.session.bookmarks ?? []).filter(
          (b) => !(b.conversation_id === convId && b.message_id === msgId)
        );
        if (nextBookmarks.length !== before) {
          state.session = { ...state.session, bookmarks: nextBookmarks };
          await state.vault.saveSession(state.session).catch(() => {});
        }
      }
      state.emit("realtime:messages_expired", {
        conversation_id: convId,
        message_ids: [msgId],
      });
      state.emit("realtime:message_deleted", {
        message_id: msgId,
        conversation_id: convId,
      });
      state.emit("realtime:pins_changed", { conversation_id: convId });
      try {
        const token = await state.ensureFreshAccessToken();
        const conv = await state.postgrest.getConversationById(token, convId);
        const dto = await buildConversationDto(state, conv);
        if (!isUnlocked(state)) return;
        state.emit("realtime:conversation_updated", dto);
      } catch {
        // Best-effort conversation summary refresh
      }
    } else if (msgId) {
      for (const uri of Array.from(state.mediaCache.keys())) {
        if (uri.endsWith(`/${msgId}`)) state.mediaCache.delete(uri);
      }
      for (const uri of Array.from(state.mediaMetaCache.keys())) {
        if (uri.endsWith(`/${msgId}`)) state.mediaMetaCache.delete(uri);
      }
      state.emit("realtime:message_deleted", {
        message_id: msgId,
        conversation_id: null,
      });
    }
    return;
  }

  if (!convId || !msgId) return;
  const token = await state.ensureFreshAccessToken();
  const row = await state.postgrest.getMessage(token, msgId);
  if (row.conversation_id !== convId) return;
  const [dto] = await hydrateMessages(state, [row]);
  if (!isUnlocked(state)) return;
  if (dto) {
    state.emit("realtime:message_upsert", dto);
  }
}

function scheduleReadReceiptBatch(
  state: WorkerState,
  conversationId: string,
  messageId: string
): void {
  const batch = getReadBatchState(state);
  const set = batch.pending.get(conversationId) ?? new Set<string>();
  set.add(messageId);
  batch.pending.set(conversationId, set);
  if (batch.scheduled) return;
  batch.scheduled = true;

  setTimeout(() => {
    void (async () => {
      batch.scheduled = false;
      const snapshot = new Map(batch.pending);
      batch.pending.clear();
      if (!isUnlocked(state)) return;

      for (const [cid, midSet] of snapshot) {
        const mids = Array.from(midSet);
        if (mids.length === 0) continue;
        try {
          const token = await state.ensureFreshAccessToken();
          const reads = await state.postgrest.listMessageReadsForMessages(
            token,
            cid,
            mids
          );
          const readerIds = Array.from(new Set(reads.map((r) => r.user_id)));
          const profiles =
            readerIds.length > 0 ? await ensureProfiles(state, readerIds) : new Map();
          if (!isUnlocked(state)) return;
          const byMsg = new Map<string, SeenReceiptDto[]>();
          for (const r of reads) {
            const list = byMsg.get(r.message_id) ?? [];
            const prof = profiles.get(r.user_id);
            list.push({
              user_id: r.user_id,
              username: prof?.username ?? "",
              display_name: prof?.display_name ?? "",
              avatar_url: prof?.avatar_path ? `zahoo-media://avatar/${prof.avatar_path}` : null,
              seen_at: r.seen_at,
            });
            byMsg.set(r.message_id, list);
          }
          const receipts: ReadReceiptsBatchPayload["receipts"] = mids.map((mid) => ({
            message_id: mid,
            seen_by: byMsg.get(mid) ?? [],
          }));
          const payload: ReadReceiptsBatchPayload = {
            conversation_id: cid,
            receipts,
          };
          state.emit("realtime:read_receipts_batch", payload);
        } catch {
          // Best-effort read receipt batch
        }
      }
    })();
  }, 75);
}

async function handleMembershipChange(
  state: WorkerState,
  userId: string,
  data: NonNullable<ReturnType<typeof getData>>
): Promise<void> {
  const table = asString(data.table) ?? "";
  const changeType = asString(data.type) ?? "";
  const isDelete = changeType === "DELETE";
  const convId = isDelete
    ? (asString(data.old_record?.conversation_id) ?? asString(data.old_record?.id))
    : (asString(data.record?.conversation_id) ?? asString(data.record?.id));
  if (!convId) return;

  const oldUserId = asString(data.old_record?.user_id);
  const removedSelf =
    isDelete &&
    (table === "conversations" ||
      (table === "conversation_members" && oldUserId === userId));

  if (removedSelf) {
    await state.evictConversationCaches(convId);
    state.emit("realtime:conversation_removed", { conversation_id: convId });
    return;
  }

  const token = await state.ensureFreshAccessToken();
  const conv = await state.postgrest.getConversationById(token, convId);
  const dto = await buildConversationDto(state, conv);
  if (!isUnlocked(state)) return;
  state.emit("realtime:conversation_updated", dto);
}

export async function handleRealtimeFrame(
  state: WorkerState,
  userId: string,
  frame: Record<string, unknown>
): Promise<void> {
  const event = asString(frame.event) ?? "";

  if (event === "realtime_connected") {
    if (isUnlocked(state)) {
      void state.outbox.flush().catch(() => {});
      await syncAndEmitUserState(state, userId);
    }
    return;
  }

  if (event === "presence_state" || event === "presence_diff") {
    emitPresenceChanged(state);
    return;
  }

  if (event === "broadcast") {
    const inner = (frame.payload as { payload?: Record<string, unknown> } | undefined)
      ?.payload;
    const cid = asString(inner?.conversation_id);
    if (cid) {
      state.emit("realtime:typing_changed", {
        conversation_id: cid,
        typing_users: state.realtime.pruneAndGetTyping(cid),
      });
    }
    return;
  }

  if (event !== "postgres_changes") {
    return;
  }

  // Review Focus #2: fail closed while locked — zero decryption, zero plaintext events.
  if (!isUnlocked(state)) {
    return;
  }

  const data = getData(frame);
  if (!data) return;
  const table = asString(data.table) ?? "";

  switch (table) {
    case "messages":
      await handleMessageChange(state, data);
      break;
    case "message_reads": {
      const cid = asString(data.record?.conversation_id);
      const mid = asString(data.record?.message_id);
      if (cid && mid) {
        scheduleReadReceiptBatch(state, cid, mid);
      }
      break;
    }
    case "pinned_messages": {
      const cid =
        asString(data.record?.conversation_id) ??
        asString(data.old_record?.conversation_id);
      const mid =
        asString(data.record?.message_id) ??
        asString(data.old_record?.message_id);
      if (cid) {
        state.emit("realtime:pins_changed", { conversation_id: cid });
        if (mid) {
          const token = await state.ensureFreshAccessToken();
          const row = await state.postgrest.getMessage(token, mid);
          if (row.conversation_id === cid) {
            const [dto] = await hydrateMessages(state, [row]);
            if (!isUnlocked(state)) return;
            if (dto) {
              state.emit("realtime:message_upsert", dto);
            }
          }
        }
      }
      break;
    }
    case "message_reactions": {
      const cid =
        asString(data.record?.conversation_id) ??
        asString(data.old_record?.conversation_id);
      const mid =
        asString(data.record?.message_id) ??
        asString(data.old_record?.message_id);
      if (cid && mid) {
        const profiles = new Map();
        const map = await hydrateReactions(state, cid, [mid], profiles);
        if (!isUnlocked(state)) return;
        state.emit("realtime:reactions_changed", {
          conversation_id: cid,
          message_id: mid,
          reactions: map.get(mid) ?? [],
        });
      }
      break;
    }
    case "poll_votes":
    case "poll_closures": {
      const cid =
        asString(data.record?.conversation_id) ??
        asString(data.old_record?.conversation_id);
      const mid =
        asString(data.record?.message_id) ??
        asString(data.old_record?.message_id);
      if (cid && mid) {
        const poll = await hydratePollForMessage(state, cid, mid);
        if (!isUnlocked(state)) return;
        if (poll) {
          state.emit("realtime:poll_updated", {
            conversation_id: cid,
            message_id: mid,
            poll,
          });
        }
      }
      break;
    }
    case "conversations":
    case "conversation_members":
      await handleMembershipChange(state, userId, data);
      break;
    case "contacts":
    case "contact_requests":
    case "blocked_users":
      state.emit("realtime:contact_added", {});
      break;
    case "user_encrypted_state": {
      const remoteVer =
        typeof data.record?.version === "number" ? data.record.version : null;
      if (remoteVer !== null && remoteVer === state.session?.synced_state_version) {
        return;
      }
      await syncAndEmitUserState(state, userId);
      break;
    }
    default:
      break;
  }
}

export function connectWorkerRealtime(
  state: WorkerState,
  userId: string,
  token: string
): void {
  state.realtime.connect(state.cfg, userId, token, {
    tokenProvider: () => state.ensureFreshAccessToken(),
    onEvent: (frame) => {
      void handleRealtimeFrame(state, userId, frame).catch(() => {
        // Zero-leakage: swallow realtime dispatch errors without logging payloads or tokens.
      });
    },
  });
}
