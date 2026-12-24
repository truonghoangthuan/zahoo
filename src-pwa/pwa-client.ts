import type { PushPermissionState, UnlistenFn, ZahooClient } from "../src/lib/client";
import { sharedBrowserMediaCache, type BrowserMediaCache } from "../src/lib/media-url";
import type {
  BugReportSubmittedDto,
  ContactDto,
  ContactRequestResultDto,
  ContactRequestsOverviewDto,
  ConversationDto,
  DesktopPreferencesDto,
  EmojiPreferencesDto,
  GeneratedRecoveryKeyDto,
  InitialConversationLoadDto,
  LinkPreviewDto,
  MessageDto,
  OutboxItemDto,
  PastedAttachmentInput,
  PhoneDropItemDto,
  PhoneDropPairCreatedDto,
  PhoneDropStatusDto,
  PinnedMessageDto,
  PollStateDto,
  PresenceInfoDto,
  ReactionSummaryDto,
  ReadReceiptsBatchPayload,
  RecoveryKeyStatusDto,
  SessionRestoreDto,
  StagedFilePreviewDto,
  StagedPasteDto,
  TypingUserDto,
  UpdateStatusDto,
  UserProfileDto,
} from "../src/lib/types";
import type {
  WorkerEventName,
  WorkerMethod,
} from "./worker/protocol";

export interface WorkerLike {
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  terminate: () => void;
}

export interface PwaPushEnv {
  userAgent: string;
  standalone: boolean;
  matchStandalone: boolean;
  hasPushSupport: boolean;
}

export interface PwaClientOptions {
  createWorker?: () => WorkerLike;
  mediaCache?: BrowserMediaCache;
  windowOpen?: (url: string, target?: string, features?: string) => unknown;
  env?: PwaPushEnv;
  vapidPublicKey?: string;
}

const SAFE_EXTERNAL_PROTOCOLS = new Set(["https:", "http:"]);
const PWA_FILE_PREFIX = "pwa-file://";

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

function uint8ToBase64(bytes: ArrayBuffer | null): string {
  if (!bytes) return "";
  const arr = new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < arr.length; i += 1) {
    bin += String.fromCharCode(arr[i]!);
  }
  return btoa(bin);
}

function defaultPushEnv(): PwaPushEnv {
  if (typeof navigator === "undefined" || typeof window === "undefined") {
    return {
      userAgent: "",
      standalone: false,
      matchStandalone: false,
      hasPushSupport: false,
    };
  }
  const nav = navigator as Navigator & { standalone?: boolean };
  const matchStandalone =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  return {
    userAgent: navigator.userAgent,
    standalone: Boolean(nav.standalone),
    matchStandalone,
    hasPushSupport: "Notification" in window && "serviceWorker" in navigator && "PushManager" in window,
  };
}

function isIosSafari(userAgent: string): boolean {
  const isIos = /iPad|iPhone|iPod/.test(userAgent);
  const isSafari = /Safari/.test(userAgent) && !/CriOS|FxiOS|EdgiOS/.test(userAgent);
  return isIos && isSafari;
}

function defaultCreateWorker(): WorkerLike {
  const w = new Worker(new URL("./worker/index.ts", import.meta.url), {
    type: "module",
  });
  return {
    get onmessage() {
      return w.onmessage;
    },
    set onmessage(fn) {
      w.onmessage = fn;
    },
    get onerror() {
      return w.onerror;
    },
    set onerror(fn) {
      w.onerror = fn;
    },
    postMessage: (message, transfer) => {
      if (transfer && transfer.length > 0) {
        w.postMessage(message, transfer);
      } else {
        w.postMessage(message);
      }
    },
    terminate: () => w.terminate(),
  };
}

function pickFilesWithInput(options: { accept: string; multiple: boolean }): Promise<File[]> {
  if (typeof document === "undefined") return Promise.resolve([]);
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = options.accept;
    input.multiple = options.multiple;
    input.style.display = "none";

    const cleanup = () => {
      input.remove();
    };

    input.addEventListener(
      "change",
      () => {
        const files = input.files ? Array.from(input.files) : [];
        cleanup();
        resolve(files);
      },
      { once: true }
    );
    input.addEventListener(
      "cancel",
      () => {
        cleanup();
        resolve([]);
      },
      { once: true }
    );

    document.body.appendChild(input);
    input.click();
  });
}

function classifyFileKind(mimeType: string): "image" | "video" | "file" {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith("image/")) return "image";
  if (lower.startsWith("video/")) return "video";
  return "file";
}

function isExecutableFileName(fileName: string): boolean {
  return /\.(exe|msi|bat|cmd|ps1|vbs|js|jar|sh|com|scr|dll)$/i.test(fileName);
}

export function createPwaClient(opts: PwaClientOptions = {}): {
  client: ZahooClient;
  dispatchSwMessage: (data: unknown) => void;
} {
  const makeWorker = opts.createWorker ?? defaultCreateWorker;
  const getMediaCache = () => opts.mediaCache ?? sharedBrowserMediaCache;
  const openWin =
    opts.windowOpen ??
    ((url: string, target?: string, features?: string) => window.open(url, target, features));
  const vapidPublicKey =
    opts.vapidPublicKey ??
    ((import.meta as unknown as { env?: Record<string, string> }).env?.VITE_VAPID_PUBLIC_KEY ?? "");

  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: unknown) => void }
  >();
  const listeners = new Map<WorkerEventName, Set<(payload: unknown) => void>>();
  const stagedBrowserFiles = new Map<string, File>();

  const emitLocal = (event: WorkerEventName, payload: unknown): void => {
    if (event === "session:locked") {
      stagedBrowserFiles.clear();
      getMediaCache().clearAll();
    }
    const set = listeners.get(event);
    if (!set) return;
    for (const cb of set) cb(payload);
  };

  let worker: WorkerLike;
  const attachWorker = (w: WorkerLike): WorkerLike => {
    w.onmessage = (ev: MessageEvent) => {
      const data = ev.data as
        | {
            event?: string;
            payload?: unknown;
            id?: number;
            ok?: boolean;
            result?: unknown;
            error?: { code: string; message: string };
          }
        | null;
      if (!data || typeof data !== "object") return;
      if (typeof data.event === "string") {
        emitLocal(data.event as WorkerEventName, data.payload);
        return;
      }
      if (typeof data.id === "number") {
        const entry = pending.get(data.id);
        if (!entry) return;
        pending.delete(data.id);
        if (data.ok) {
          entry.resolve(data.result);
        } else {
          const errObj = data.error ?? { code: "INTERNAL_ERROR", message: "Worker error" };
          entry.reject(errObj);
        }
      }
    };
    w.onerror = () => {
      for (const [id, entry] of pending) {
        pending.delete(id);
        entry.reject({ code: "WORKER_ERROR", message: "Crypto worker failed" });
      }
    };
    return w;
  };

  worker = attachWorker(makeWorker());

  const rpc = <T>(method: WorkerMethod, params?: unknown, transfer?: Transferable[]): Promise<T> => {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      worker.postMessage({ id, method, params: params ?? {} }, transfer);
    });
  };

  const listen = async <T>(
    event: WorkerEventName,
    cb: (payload: T) => void
  ): Promise<UnlistenFn> => {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    const wrapped = (payload: unknown) => cb(payload as T);
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  };

  const recreateWorker = () => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject({ code: "SESSION_RESET", message: "Worker terminated on logout" });
    }
    worker.terminate();
    worker = attachWorker(makeWorker());
  };

  const stageBrowserFiles = async (files: File[]): Promise<string[]> => {
    const handles: string[] = [];
    for (const file of files) {
      const handle = `${PWA_FILE_PREFIX}${crypto.randomUUID()}/${encodeURIComponent(file.name)}`;
      stagedBrowserFiles.set(handle, file);
      handles.push(handle);
    }
    return handles;
  };

  const resolveAttachmentHandleToPasteId = async (
    attachmentPath: string | undefined
  ): Promise<{ attachmentPath?: string; pastedBlobId?: string }> => {
    if (!attachmentPath || !attachmentPath.startsWith(PWA_FILE_PREFIX)) {
      return { attachmentPath };
    }
    const file = stagedBrowserFiles.get(attachmentPath);
    if (!file) {
      throw { code: "NOT_FOUND", message: "Staged browser file no longer available" };
    }
    const buffer = await file.arrayBuffer();
    const staged = await rpc<StagedPasteDto>(
      "attachment_stage_pasted_bytes",
      {
        bytes: buffer,
        fileName: file.name,
        mimeType: file.type || "application/octet-stream",
      },
      [buffer]
    );
    stagedBrowserFiles.delete(attachmentPath);
    return { pastedBlobId: staged.paste_id };
  };

  const openExternalUrl = async (url: string): Promise<void> => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw { code: "INVALID_URL", message: "Invalid URL" };
    }
    if (!SAFE_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
      throw { code: "INVALID_URL", message: `Unsupported URL scheme: ${parsed.protocol}` };
    }
    openWin(parsed.toString(), "_blank", "noopener,noreferrer");
  };

  const pushGetState = async (): Promise<{
    permission: PushPermissionState;
    subscribed: boolean;
  }> => {
    const env = opts.env ?? defaultPushEnv();
    const isStandalone = env.matchStandalone || env.standalone;
    if (isIosSafari(env.userAgent) && !isStandalone) {
      return { permission: "ios_install_required", subscribed: false };
    }
    if (!env.hasPushSupport) {
      return { permission: "unsupported", subscribed: false };
    }
    const permission = Notification.permission as PushPermissionState;
    if (permission !== "granted") {
      return { permission, subscribed: false };
    }
    const reg = await navigator.serviceWorker.ready;
    const existing = await reg.pushManager.getSubscription();
    return { permission, subscribed: Boolean(existing) };
  };

  const pushSubscribe = async (): Promise<boolean> => {
    const env = opts.env ?? defaultPushEnv();
    if (isIosSafari(env.userAgent) && !(env.matchStandalone || env.standalone)) {
      return false;
    }
    if (!env.hasPushSupport || !vapidPublicKey) return false;
    const perm = await Notification.requestPermission();
    if (perm !== "granted") return false;
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) as BufferSource,
    });
    await rpc<void>("push_register_subscription", {
      endpoint: sub.endpoint,
      p256dh: uint8ToBase64(sub.getKey("p256dh")),
      auth_secret: uint8ToBase64(sub.getKey("auth")),
      user_agent_label: navigator.userAgent.slice(0, 120),
    });
    return true;
  };

  const pushUnsubscribe = async (): Promise<void> => {
    const env = opts.env ?? defaultPushEnv();
    if (!env.hasPushSupport) return;
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return;
    await rpc<void>("push_unregister_subscription", { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  };

  const dispatchSwMessage = (data: unknown): void => {
    if (!data || typeof data !== "object") return;
    const rec = data as Record<string, unknown>;
    if (rec.type === "OPEN_CONVERSATION" && typeof rec.conversationId === "string") {
      emitLocal("notification:open_conversation", { conversation_id: rec.conversationId });
    }
  };

  const client: ZahooClient = {
    // Auth & Profile
    authRegister: (username, password, displayName) =>
      rpc<UserProfileDto>("auth_register", { username, password, displayName }),
    authLogin: (username, password) =>
      rpc<SessionRestoreDto>("auth_login", { username, password }),
    authRestoreSession: () => rpc<SessionRestoreDto>("auth_restore_session"),
    authLockSession: async () => {
      const dto = await rpc<SessionRestoreDto>("auth_lock_session");
      stagedBrowserFiles.clear();
      getMediaCache().clearAll();
      return dto;
    },
    authUnlockSession: (password) =>
      rpc<SessionRestoreDto>("auth_unlock_session", { password }),
    authLogout: async () => {
      try {
        await pushUnsubscribe().catch(() => {});
        await rpc<void>("auth_logout");
      } finally {
        stagedBrowserFiles.clear();
        getMediaCache().clearAll();
        recreateWorker();
      }
    },
    authChangePassword: (currentPassword, newPassword) =>
      rpc<void>("auth_change_password", { currentPassword, newPassword }),
    authRecoveryKeyStatus: () =>
      rpc<RecoveryKeyStatusDto>("auth_recovery_key_status"),
    authGenerateRecoveryKey: (currentPassword) =>
      rpc<GeneratedRecoveryKeyDto>("auth_generate_recovery_key", { currentPassword }),
    authRecoverAccount: (username, recoveryKey, newPassword) =>
      rpc<SessionRestoreDto>("auth_recover_account", {
        username,
        recoveryKey,
        newPassword,
      }),
    avatarPreviewFile: async (filePath) => {
      if (filePath.startsWith(PWA_FILE_PREFIX)) {
        const file = stagedBrowserFiles.get(filePath);
        if (!file) return "";
        const buf = await file.arrayBuffer();
        const mime = file.type || "image/png";
        return `data:${mime};base64,${uint8ToBase64(buf)}`;
      }
      return rpc<string>("avatar_preview_file", { filePath });
    },
    preferencesGet: () => rpc<DesktopPreferencesDto>("preferences_get"),
    preferencesUpdate: (updateOpts) =>
      rpc<DesktopPreferencesDto>("preferences_update", updateOpts),
    windowSetTheme: (dark) => rpc<void>("window_set_theme", { dark }),
    openExternalUrl,
    conversationQuickEmojiSet: (conversationId, emoji) =>
      rpc<EmojiPreferencesDto>("conversation_quick_emoji_set", { conversationId, emoji }),
    quickReactionsSet: (emojis) =>
      rpc<EmojiPreferencesDto>("quick_reactions_set", { emojis }),
    profileUpdate: async (displayName, avatarFilePath) => {
      const resolved = await resolveAttachmentHandleToPasteId(avatarFilePath);
      return rpc<UserProfileDto>("profile_update", {
        displayName,
        avatarFilePath: resolved.attachmentPath,
        pastedBlobId: resolved.pastedBlobId ?? null,
      });
    },

    // Contacts
    contactAddByUsername: (username) =>
      rpc<ContactRequestResultDto>("contact_add_by_username", { username }),
    contactList: () => rpc<ContactDto[]>("contact_list"),
    contactListRequests: () =>
      rpc<ContactRequestsOverviewDto>("contact_list_requests"),
    contactRespondRequest: (requesterId, accept) =>
      rpc<void>("contact_respond_request", { requesterId, accept }),
    contactCancelRequest: (recipientId) =>
      rpc<void>("contact_cancel_request", { recipientId }),
    contactRemove: (contactUserId) =>
      rpc<void>("contact_remove", { contactUserId }),
    contactBlock: (targetUserId) => rpc<void>("contact_block", { targetUserId }),
    contactUnblock: (targetUserId) => rpc<void>("contact_unblock", { targetUserId }),
    contactNicknameSet: (targetUserId, nickname) =>
      rpc<Record<string, string>>("contact_nickname_set", { targetUserId, nickname }),

    // Conversations
    conversationList: () => rpc<ConversationDto[]>("conversation_list"),
    conversationOpenNoteToSelf: () =>
      rpc<ConversationDto>("conversation_open_note_to_self"),
    conversationStartDirect: (contactUserId) =>
      rpc<ConversationDto>("conversation_start_direct", { contactUserId }),
    conversationCreateGroup: (name, memberUserIds, avatarFilePath, topic) =>
      rpc<ConversationDto>("conversation_create_group", {
        name,
        memberUserIds,
        avatarFilePath: avatarFilePath ?? null,
        topic: topic ?? null,
      }),
    conversationUpdateGroupAvatar: async (conversationId, avatarFilePath) => {
      const resolved = await resolveAttachmentHandleToPasteId(avatarFilePath ?? undefined);
      return rpc<ConversationDto>("conversation_update_group_avatar", {
        conversationId,
        avatarFilePath: resolved.attachmentPath ?? null,
        pastedBlobId: resolved.pastedBlobId ?? null,
      });
    },
    conversationUpdateGroupTopic: (conversationId, topic) =>
      rpc<ConversationDto>("conversation_update_group_topic", {
        conversationId,
        topic,
      }),
    conversationRenameGroup: (conversationId, name) =>
      rpc<ConversationDto>("conversation_rename_group", { conversationId, name }),
    conversationAddGroupMember: (conversationId, contactUserId) =>
      rpc<ConversationDto>("conversation_add_group_member", {
        conversationId,
        contactUserId,
      }),
    conversationRemoveGroupMember: (conversationId, targetUserId) =>
      rpc<ConversationDto>("conversation_remove_group_member", {
        conversationId,
        targetUserId,
      }),
    conversationLeaveGroup: (conversationId) =>
      rpc<void>("conversation_leave_group", { conversationId }),
    conversationMarkAllRead: () => rpc<number>("conversation_mark_all_read"),
    conversationSetDisappearingTimer: (conversationId, ttlSeconds) =>
      rpc<ConversationDto>("conversation_set_disappearing_timer", {
        conversationId,
        ttlSeconds,
      }),
    conversationSetBackground: async (conversationId, imageFilePath) => {
      const resolved = await resolveAttachmentHandleToPasteId(imageFilePath ?? undefined);
      return rpc<ConversationDto>("conversation_set_background", {
        conversationId,
        imageFilePath: resolved.attachmentPath ?? null,
        pastedBlobId: resolved.pastedBlobId ?? null,
      });
    },

    // Messages, Polls, Search & Media
    messageLoadInitial: (conversationId, limit = 50) =>
      rpc<InitialConversationLoadDto>("message_load_initial", { conversationId, limit }),
    messageList: (conversationId, limit = 50, before, beforeId) =>
      rpc<MessageDto[]>("message_list", { conversationId, limit, before, beforeId }),
    messageListAround: (conversationId, targetMessageId, windowSize = 50) =>
      rpc<MessageDto[]>("message_list_around", {
        conversationId,
        targetMessageId,
        window: windowSize,
      }),
    searchMessages: (query, conversationId, limit = 50) =>
      rpc("search_messages", { query, conversationId, limit }),
    conversationListSharedItems: (conversationId) =>
      rpc("conversation_list_shared_items", { conversationId }),
    conversationLeaderboard: (conversationId) =>
      rpc("conversation_leaderboard", { conversationId }),
    bookmarkToggle: (conversationId, messageId) =>
      rpc("bookmark_toggle", { conversationId, messageId }),
    bookmarkList: () => rpc("bookmark_list"),
    linkPreviewFetch: (url) => rpc<LinkPreviewDto | null>("link_preview_fetch", { url }),
    messageSend: async (
      conversationId,
      text,
      attachmentPath,
      replyToMessageId,
      pastedAttachment,
      linkPreview,
      replyQuoteText,
      attachmentIsSpoiler,
      pastedBlobId,
      attachmentWidth,
      attachmentHeight
    ) => {
      const resolved = await resolveAttachmentHandleToPasteId(attachmentPath);
      return rpc<MessageDto>("message_send", {
        conversationId,
        text,
        attachmentPath: resolved.attachmentPath,
        replyToMessageId,
        pastedAttachment,
        pastedBlobId: resolved.pastedBlobId ?? pastedBlobId ?? null,
        linkPreview: linkPreview ?? null,
        replyQuoteText: replyQuoteText ?? null,
        attachmentIsSpoiler: attachmentIsSpoiler ?? false,
        attachmentWidth: attachmentWidth ?? null,
        attachmentHeight: attachmentHeight ?? null,
      });
    },
    messageEdit: (messageId, newText) =>
      rpc<MessageDto>("message_edit", { messageId, newText }),
    messageRemove: (messageId) => rpc<MessageDto>("message_remove", { messageId }),
    messageRemoveBatch: (conversationId, messageIds) =>
      rpc("message_remove_batch", { conversationId, messageIds }),
    messageForward: (sourceConversationId, messageIds, targetConversationId) =>
      rpc<MessageDto[]>("message_forward", {
        sourceConversationId,
        messageIds,
        targetConversationId,
      }),
    messagePin: (conversationId, messageId) =>
      rpc<PinnedMessageDto>("message_pin", { conversationId, messageId }),
    messageUnpin: (conversationId, messageId) =>
      rpc<void>("message_unpin", { conversationId, messageId }),
    messageListPinned: (conversationId) =>
      rpc<PinnedMessageDto[]>("message_list_pinned", { conversationId }),
    messageToggleReaction: (conversationId, messageId, emoji) =>
      rpc<ReactionSummaryDto[]>("message_toggle_reaction", {
        conversationId,
        messageId,
        emoji,
      }),
    messageMarkSeen: (conversationId, upToMessageId) =>
      rpc<void>("message_mark_seen", { conversationId, upToMessageId }),
    typingSetStatus: (conversationId, isTyping) =>
      rpc<void>("typing_set_status", { conversationId, isTyping }),
    realtimeSetActiveConversation: (conversationId) =>
      rpc<void>("realtime_set_active_conversation", { conversationId }),
    presenceSetStatus: (availability, statusNote, expiresAt) =>
      rpc<PresenceInfoDto>("presence_set_status", {
        availability,
        statusNote: statusNote ?? null,
        expiresAt: expiresAt ?? null,
      }),
    messageSaveAttachment: async (conversationId, messageId) => {
      const uri = `zahoo-media://chat/${conversationId}/${messageId}`;
      const loaded = await rpc<{ bytes: Uint8Array; mimeType: string } | null>(
        "load_media_blob",
        { uri }
      );
      if (!loaded) return false;
      const mimeType = loaded.mimeType || "application/octet-stream";
      const ext = mimeType.includes("/") ? mimeType.split("/")[1]?.split(";")[0] || "bin" : "bin";
      const fileName = `${messageId}.${ext}`;
      const blob = new Blob([loaded.bytes as BlobPart], { type: mimeType });
      const file =
        typeof File === "function" ? new File([blob], fileName, { type: mimeType }) : null;

      const isCoarsePointer =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(pointer: coarse)").matches;
      const nav = typeof navigator !== "undefined" ? navigator : undefined;
      if (
        isCoarsePointer &&
        file &&
        typeof nav?.canShare === "function" &&
        typeof nav?.share === "function" &&
        nav.canShare({ files: [file] })
      ) {
        await nav.share({ files: [file] });
        return true;
      }

      if (typeof document !== "undefined" && typeof URL.createObjectURL === "function") {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = fileName;
        anchor.style.display = "none";
        document.body?.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
        return true;
      }
      return false;
    },
    messageCopyImage: async (conversationId, messageId) => {
      const uri = `zahoo-media://chat/${conversationId}/${messageId}`;
      const loaded = await rpc<{ bytes: Uint8Array; mimeType: string } | null>(
        "load_media_blob",
        { uri }
      );
      if (!loaded) {
        throw { code: "NOT_FOUND", message: "Image unavailable" };
      }
      const ClipboardItemCtor = (globalThis as { ClipboardItem?: typeof ClipboardItem })
        .ClipboardItem;
      if (
        typeof navigator === "undefined" ||
        !navigator.clipboard?.write ||
        typeof ClipboardItemCtor !== "function"
      ) {
        throw { code: "UNSUPPORTED", message: "Image copy is not supported in this browser" };
      }
      const mimeType = loaded.mimeType || "image/png";
      const blob = new Blob([loaded.bytes as BlobPart], { type: mimeType });
      await navigator.clipboard.write([new ClipboardItemCtor({ [mimeType]: blob })]);
    },
    pollCreate: (conversationId, question, options, allowMultiple) =>
      rpc<MessageDto>("poll_create", {
        conversationId,
        question,
        options,
        allowMultiple,
      }),
    pollVote: (conversationId, messageId, optionIndices) =>
      rpc<PollStateDto>("poll_vote", { conversationId, messageId, optionIndices }),
    pollClose: (conversationId, messageId) =>
      rpc<PollStateDto>("poll_close", { conversationId, messageId }),

    // Outbox
    outboxList: (conversationId) =>
      rpc<OutboxItemDto[]>("outbox_list", { conversationId }),
    outboxEnqueue: async (
      conversationId,
      text,
      attachmentPath,
      replyToMessageId,
      pastedAttachment: PastedAttachmentInput | undefined,
      linkPreview,
      replyQuoteText,
      attachmentIsSpoiler,
      pastedBlobId,
      attachmentWidth,
      attachmentHeight
    ) => {
      const resolved = await resolveAttachmentHandleToPasteId(attachmentPath);
      return rpc<OutboxItemDto>("outbox_enqueue", {
        conversationId,
        text,
        attachmentPath: resolved.attachmentPath,
        replyToMessageId,
        pastedAttachment,
        pastedBlobId: resolved.pastedBlobId ?? pastedBlobId ?? null,
        linkPreview: linkPreview ?? null,
        replyQuoteText: replyQuoteText ?? null,
        attachmentIsSpoiler: attachmentIsSpoiler ?? false,
        attachmentWidth: attachmentWidth ?? null,
        attachmentHeight: attachmentHeight ?? null,
      });
    },
    outboxEnqueueBatch: (conversationId, items) =>
      rpc<OutboxItemDto[]>("outbox_enqueue_batch", { conversationId, items }),
    outboxFlush: () => rpc<void>("outbox_flush"),
    outboxRetry: (clientId) => rpc<OutboxItemDto>("outbox_retry", { clientId }),
    outboxCancel: (clientId) => rpc<void>("outbox_cancel", { clientId }),

    // Updater
    updateGetStatus: () => rpc<UpdateStatusDto>("update_get_status"),
    updateCheck: (silent = false) => rpc<UpdateStatusDto>("update_check", { silent }),
    updateInstall: () => rpc<UpdateStatusDto>("update_install"),

    // Events
    onPresenceChanged: (cb) => listen("realtime:presence_changed", cb),
    onTypingChanged: (cb) =>
      listen<{ conversation_id: string; typing_users: TypingUserDto[] }>(
        "realtime:typing_changed",
        cb
      ),
    onMessageUpsert: (cb) => listen<MessageDto>("realtime:message_upsert", cb),
    onReadReceiptsBatch: (cb) =>
      listen<ReadReceiptsBatchPayload>("realtime:read_receipts_batch", cb),
    onConversationUpdated: (cb) =>
      listen<ConversationDto>("realtime:conversation_updated", cb),
    onContactAdded: (cb) => listen<ContactDto>("realtime:contact_added", cb),
    onUpdateStateChanged: (cb) =>
      listen<UpdateStatusDto>("updater:state_changed", cb),
    onWindowFocusChanged: (cb) =>
      listen<{ focused: boolean }>("window:focus_changed", cb),
    onPinsChanged: (cb) =>
      listen<{ conversation_id: string }>("realtime:pins_changed", cb),
    onReactionsChanged: (cb) =>
      listen<{
        conversation_id: string;
        message_id: string;
        reactions: ReactionSummaryDto[];
      }>("realtime:reactions_changed", cb),
    onPollUpdated: (cb) =>
      listen<{
        conversation_id: string;
        message_id: string;
        poll: PollStateDto;
      }>("realtime:poll_updated", cb),
    onConversationRemoved: (cb) =>
      listen<{ conversation_id: string }>("realtime:conversation_removed", cb),
    onSessionLocked: (cb) => listen<SessionRestoreDto>("session:locked", cb),
    onSessionProfileUpdated: (cb) =>
      listen<UserProfileDto>("session:profile_updated", cb),
    onContactNicknamesUpdated: (cb) =>
      listen<{ contact_nicknames: Record<string, string> }>(
        "preferences:contact_nicknames_updated",
        cb
      ),
    onNotificationOpenConversation: (cb) =>
      listen<{ conversation_id: string }>("notification:open_conversation", cb),
    onNotificationPlaySound: (cb) =>
      listen<{ conversation_id: string }>("notification:play_sound", cb),
    onOutboxUpdated: (cb) =>
      listen<{ items: OutboxItemDto[] }>("outbox:updated", cb),
    onOutboxDelivered: (cb) =>
      listen<{ client_id: string; message: MessageDto }>("outbox:delivered", cb),
    onMessagesExpired: (cb) =>
      listen<{ conversation_id: string; message_ids: string[] }>(
        "realtime:messages_expired",
        cb
      ),
    onMessageDeleted: (cb) =>
      listen<{ message_id: string; conversation_id: string | null }>(
        "realtime:message_deleted",
        cb
      ),
    onEmojiPreferencesUpdated: (cb) =>
      listen<EmojiPreferencesDto>("preferences:emoji_preferences_updated", cb),
    onConversationOrganizationUpdated: (cb) =>
      listen("preferences:conversation_organization_updated", cb),

    // Attachments & File Pickers
    attachmentStagePreview: async (filePaths) => {
      const localPreviews: StagedFilePreviewDto[] = [];
      const workerPaths: string[] = [];
      for (const fp of filePaths) {
        if (fp.startsWith(PWA_FILE_PREFIX)) {
          const file = stagedBrowserFiles.get(fp);
          if (file) {
            const mime = file.type || "application/octet-stream";
            localPreviews.push({
              file_path: fp,
              file_name: file.name,
              mime_type: mime,
              size_bytes: file.size,
              kind: classifyFileKind(mime),
              is_executable: isExecutableFileName(file.name),
              preview_data_url: null,
              error: null,
            });
          }
        } else {
          workerPaths.push(fp);
        }
      }
      if (workerPaths.length > 0) {
        const remote = await rpc<StagedFilePreviewDto[]>("attachment_stage_preview", {
          filePaths: workerPaths,
        });
        localPreviews.push(...remote);
      }
      return localPreviews;
    },
    attachmentStagePastedBytes: (bytes, fileName, mimeType) =>
      rpc<StagedPasteDto>(
        "attachment_stage_pasted_bytes",
        { bytes, fileName, mimeType },
        [bytes]
      ),
    attachmentDiscardStagedPaste: (pasteId) =>
      rpc<void>("attachment_discard_staged_paste", { pasteId }),
    stageBrowserFiles,
    pickAttachmentFiles: async () => {
      const files = await pickFilesWithInput({
        accept: "image/*,video/*,*/*",
        multiple: true,
      });
      return stageBrowserFiles(files);
    },
    pickAvatarFile: async () => {
      const files = await pickFilesWithInput({
        accept: "image/png,image/jpeg,image/webp",
        multiple: false,
      });
      if (files.length === 0) return null;
      const [handle] = await stageBrowserFiles(files);
      return handle ?? null;
    },
    pickBackgroundImageFile: async () => {
      const files = await pickFilesWithInput({
        accept: "image/png,image/jpeg,image/webp,image/gif",
        multiple: false,
      });
      if (files.length === 0) return null;
      const [handle] = await stageBrowserFiles(files);
      return handle ?? null;
    },
    onFileDragDrop: async () => () => {},

    // Phone Drop (desktop-only stubs on PWA)
    phoneDropStatus: () => rpc<PhoneDropStatusDto>("phone_drop_status"),
    phoneDropPairCreate: (dropBaseUrl) =>
      rpc<PhoneDropPairCreatedDto>("phone_drop_pair_create", { dropBaseUrl }),
    phoneDropUnpair: () => rpc<void>("phone_drop_unpair"),
    phoneDropListItems: () => rpc<PhoneDropItemDto[]>("phone_drop_list_items"),
    phoneDropSendText: (text) => rpc<PhoneDropItemDto>("phone_drop_send_text", { text }),
    phoneDropSendImage: (fileName, mimeType, bytesBase64) =>
      rpc<PhoneDropItemDto>("phone_drop_send_image", {
        fileName,
        mimeType,
        bytesBase64,
      }),
    phoneDropDeleteItem: (itemId) => rpc<void>("phone_drop_delete_item", { itemId }),
    phoneDropCopyImage: (itemId) => rpc<void>("phone_drop_copy_image", { itemId }),
    phoneDropSaveImage: (itemId) => rpc<boolean>("phone_drop_save_image", { itemId }),
    onPhoneDropItemAdded: (cb) => listen<PhoneDropItemDto>("phone_drop:item_added", cb),
    onPhoneDropItemDeleted: (cb) =>
      listen<{ id: string }>("phone_drop:item_deleted", cb),
    onPhoneDropUnpaired: (cb) => listen<void>("phone_drop:unpaired", cb),
    onPhoneDropSyncNeeded: (cb) => listen<void>("phone_drop:sync_needed", cb),

    // Bug Reporting
    bugReportSubmit: (title, description) =>
      rpc<BugReportSubmittedDto>("bug_report_submit", { title, description }),

    // PWA extensions
    loadMediaBlob: (uri) =>
      rpc<{ bytes: Uint8Array; mimeType: string } | null>("load_media_blob", { uri }),
    pushGetState,
    pushSubscribe,
    pushUnsubscribe,
  };

  // Forward browser lifecycle & network events to Worker in real browser environments.
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    const sendVisibility = () => {
      void rpc<void>("notify_app_visibility", { visible: !document.hidden }).catch(() => {});
    };
    document.addEventListener("visibilitychange", sendVisibility);
    window.addEventListener("pagehide", () => {
      void rpc<void>("notify_app_visibility", { visible: false }).catch(() => {});
    });
    window.addEventListener("online", () => {
      void rpc<void>("notify_network_online").catch(() => {});
    });
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", (ev) => {
        dispatchSwMessage(ev.data);
      });
    }
  }

  return { client, dispatchSwMessage };
}

export const isPwaClient: boolean = true;

let singleton: ZahooClient | null = null;

function getSingleton(): ZahooClient {
  if (!singleton) {
    singleton = createPwaClient().client;
  }
  return singleton;
}

export const zahooClient: ZahooClient = new Proxy({} as ZahooClient, {
  get(_target, prop) {
    const instance = getSingleton() as Record<PropertyKey, unknown>;
    return instance[prop];
  },
});

export function handleExternalLinkClick(
  e: { preventDefault: () => void; stopPropagation: () => void },
  url: string
): void {
  e.preventDefault();
  e.stopPropagation();
  void zahooClient.openExternalUrl(url).catch(() => {});
}

export function extractErrorMessage(err: unknown): string {
  if (typeof err === "object" && err !== null && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

export function extractErrorCode(err: unknown): string | null {
  if (typeof err === "object" && err !== null && "code" in err) {
    return String((err as { code: unknown }).code);
  }
  return null;
}
