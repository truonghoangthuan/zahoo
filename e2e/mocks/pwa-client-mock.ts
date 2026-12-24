// Mock implementation of `ZahooClient` for PWA Playwright E2E tests.
// Swapped in via `vite.pwa.config.ts` ONLY when `process.env.E2E_PWA_MOCK === "1"`.
// Never included in `npm run build:pwa`.

import type {
  PushPermissionState,
  UnlistenFn,
  ZahooClient,
} from "../../src/lib/client";
import type {
  BookmarkToggleResultDto,
  ContactDto,
  ContactRequestsOverviewDto,
  ConversationDto,
  DesktopPreferencesDto,
  EmojiPreferencesDto,
  IdleLockMinutes,
  InitialConversationLoadDto,
  MessageDto,
  OutboxItemDto,
  PinnedMessageDto,
  PollStateDto,
  PresenceInfoDto,
  ReactionSummaryDto,
  ReadReceiptsBatchPayload,
  SavedBookmarkDto,
  SessionRestoreDto,
  StagedFilePreviewDto,
  StagedPasteDto,
  TypingUserDto,
  UpdateStatusDto,
  UserProfileDto,
} from "../../src/lib/types";

// Valid 1x1 transparent PNG
const ONE_BY_ONE_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0,
  0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00,
  0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const PWA_FILE_PREFIX = "pwa-file://";

type MockEventName =
  | "realtime:presence_changed"
  | "realtime:typing_changed"
  | "realtime:message_upsert"
  | "realtime:read_receipts_batch"
  | "realtime:conversation_updated"
  | "realtime:contact_added"
  | "updater:state_changed"
  | "window:focus_changed"
  | "realtime:pins_changed"
  | "realtime:reactions_changed"
  | "realtime:poll_updated"
  | "realtime:conversation_removed"
  | "session:locked"
  | "session:profile_updated"
  | "preferences:contact_nicknames_updated"
  | "notification:open_conversation"
  | "notification:play_sound"
  | "outbox:updated"
  | "outbox:delivered"
  | "realtime:messages_expired"
  | "realtime:message_deleted"
  | "preferences:emoji_preferences_updated"
  | "preferences:conversation_organization_updated"
  | "phone_drop:item_added"
  | "phone_drop:item_deleted"
  | "phone_drop:unpaired"
  | "phone_drop:sync_needed";

const listeners = new Map<MockEventName, Set<(payload: unknown) => void>>();

function emit(event: MockEventName, payload: unknown): void {
  const set = listeners.get(event);
  if (!set) return;
  for (const cb of set) cb(payload);
}

async function listen<T>(
  event: MockEventName,
  cb: (payload: T) => void
): Promise<UnlistenFn> {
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
}

let seq = 100;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

const ALICE: UserProfileDto = {
  id: "u-alice",
  username: "alice",
  display_name: "Alice Vance",
  avatar_url: null,
  identity_fingerprint: "A1B2 • C3D4 • E5F6 • 0718",
};

const BOB_MEMBER = {
  user_id: "u-bob",
  username: "bob",
  display_name: "Bob",
  avatar_url: null,
  is_online: true,
  availability: "available" as const,
  status_note: null,
  is_host: false,
  joined_at: "2026-01-01T00:00:00.000Z",
};

const CAROL_MEMBER = {
  user_id: "u-carol",
  username: "carol",
  display_name: "Carol",
  avatar_url: null,
  is_online: true,
  availability: "available" as const,
  status_note: null,
  is_host: false,
  joined_at: "2026-01-01T00:00:00.000Z",
};

const ALICE_MEMBER = {
  user_id: ALICE.id,
  username: ALICE.username,
  display_name: ALICE.display_name,
  avatar_url: null,
  is_online: true,
  availability: "available" as const,
  status_note: null,
  is_host: true,
  joined_at: "2026-01-01T00:00:00.000Z",
};

const DM_CONVERSATION_ID = "c1";
const GROUP_CONVERSATION_ID = "c-group";
const SELF_CONVERSATION_ID = "c-self";

const initialPoll: PollStateDto = {
  question: "Where should we meet on Friday?",
  allow_multiple: false,
  is_closed: false,
  closed_by_id: null,
  closed_by_display_name: null,
  closed_at: null,
  total_voters: 1,
  options: [
    {
      index: 0,
      label: "Blue Bottle Coffee",
      vote_count: 1,
      voted_by_me: false,
      voters: [{ user_id: BOB_MEMBER.user_id, display_name: BOB_MEMBER.display_name }],
    },
    {
      index: 1,
      label: "Downtown Park",
      vote_count: 0,
      voted_by_me: false,
      voters: [],
    },
  ],
};

function makeMessage(overrides: Partial<MessageDto>): MessageDto {
  return {
    id: nextId("m"),
    conversation_id: DM_CONVERSATION_ID,
    sender_id: BOB_MEMBER.user_id,
    sender_username: BOB_MEMBER.username,
    sender_display_name: BOB_MEMBER.display_name,
    sender_avatar_url: null,
    epoch: 1,
    status: "verified",
    text: null,
    attachment: null,
    reply_to: null,
    is_pinned: false,
    pinned_at: null,
    pinned_by_display_name: null,
    is_edited: false,
    edited_at: null,
    is_removed: false,
    removed_at: null,
    created_at: new Date().toISOString(),
    seen_by: [],
    is_forwarded: false,
    reactions: [],
    poll: null,
    ...overrides,
  };
}

let conversations: ConversationDto[] = [
  {
    id: DM_CONVERSATION_ID,
    is_group: false,
    name: null,
    host_id: ALICE.id,
    current_epoch: 1,
    needs_rekey: false,
    channel_fingerprint: "1122 • 3344 • 5566 • 7788",
    members: [ALICE_MEMBER, BOB_MEMBER],
    latest_preview: "Hey, are we still on for tomorrow?",
    latest_timestamp: "2026-11-20T08:00:00.000Z",
    unread_count: 2,
    is_self: false,
    unread_attention_message_ids: [],
    updated_at: "2026-11-20T08:00:00.000Z",
  },
  {
    id: GROUP_CONVERSATION_ID,
    is_group: true,
    name: "Weekend Crew",
    host_id: ALICE.id,
    current_epoch: 1,
    needs_rekey: false,
    channel_fingerprint: "AABB • CCDD • EEFF • 0011",
    members: [ALICE_MEMBER, BOB_MEMBER, CAROL_MEMBER],
    latest_preview: "Poll: Where should we meet on Friday?",
    latest_timestamp: "2026-11-20T07:30:00.000Z",
    unread_count: 0,
    is_self: false,
    unread_attention_message_ids: [],
    updated_at: "2026-11-20T07:30:00.000Z",
  },
];

const noteToSelfConversation: ConversationDto = {
  id: SELF_CONVERSATION_ID,
  is_group: false,
  name: "Note to Self",
  host_id: ALICE.id,
  current_epoch: 1,
  needs_rekey: false,
  channel_fingerprint: "SELF • 0000 • 0000 • 0001",
  members: [ALICE_MEMBER],
  latest_preview: null,
  latest_timestamp: "2026-11-19T12:00:00.000Z",
  unread_count: 0,
  is_self: true,
  unread_attention_message_ids: [],
  updated_at: "2026-11-19T12:00:00.000Z",
};

const messagesByConversation: Record<string, MessageDto[]> = {
  [DM_CONVERSATION_ID]: [
    makeMessage({
      id: "m-img",
      conversation_id: DM_CONVERSATION_ID,
      text: "Check out this photo!",
      created_at: "2026-11-20T07:58:00.000Z",
      attachment: {
        mime_type: "image/png",
        file_name: "sample.png",
        size_bytes: ONE_BY_ONE_PNG_BYTES.byteLength,
        kind: "image",
        is_executable: false,
        is_spoiler: false,
        width: 1,
        height: 1,
        media_url: "zahoo-media://chat/c1/m-img",
      },
    }),
    makeMessage({
      id: "m-text",
      conversation_id: DM_CONVERSATION_ID,
      text: "Hey, are we still on for tomorrow?",
      created_at: "2026-11-20T08:00:00.000Z",
    }),
  ],
  [GROUP_CONVERSATION_ID]: [
    makeMessage({
      id: "m-poll",
      conversation_id: GROUP_CONVERSATION_ID,
      sender_id: BOB_MEMBER.user_id,
      sender_username: BOB_MEMBER.username,
      sender_display_name: BOB_MEMBER.display_name,
      text: null,
      poll: initialPoll,
      created_at: "2026-11-20T07:30:00.000Z",
    }),
  ],
  [SELF_CONVERSATION_ID]: [],
};

const contacts: ContactDto[] = [
  {
    id: BOB_MEMBER.user_id,
    username: BOB_MEMBER.username,
    display_name: BOB_MEMBER.display_name,
    avatar_url: null,
    is_online: true,
    availability: "available",
    status_note: null,
  },
  {
    id: CAROL_MEMBER.user_id,
    username: CAROL_MEMBER.username,
    display_name: CAROL_MEMBER.display_name,
    avatar_url: null,
    is_online: true,
    availability: "available",
    status_note: null,
  },
];

let contactRequests: ContactRequestsOverviewDto = {
  incoming: [
    {
      user_id: "u-dana",
      username: "dana",
      display_name: "Dana Park",
      avatar_url: null,
      direction: "incoming",
      created_at: "2026-11-20T06:00:00.000Z",
    },
  ],
  outgoing: [],
  blocked: [],
};

let bookmarkedIds: string[] = ["m-text"];
let pinnedByConversation: Record<string, PinnedMessageDto[]> = {};
const stagedBrowserFiles = new Map<string, File>();
const mediaBlobs = new Map<string, { bytes: Uint8Array; mimeType: string }>([
  ["zahoo-media://chat/c1/m-img", { bytes: ONE_BY_ONE_PNG_BYTES, mimeType: "image/png" }],
]);

let sessionState: "unauthenticated" | "locked" | "unlocked" = "unauthenticated";
let pushPermission: PushPermissionState = "default";
let pushSubscribed = false;
let currentProfile: UserProfileDto = { ...ALICE };
let myAvailability: "available" | "busy" | "dnd" | "away" | "offline" = "available";
let myStatusNote: string | null = null;
let contactNicknames: Record<string, string> = {};
let quickSendEmojis: Record<string, string> = {};
let quickReactionEmojis: string[] = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

let desktopPrefs: DesktopPreferencesDto = {
  notification_privacy: "sealed",
  close_to_tray: true,
  lock_on_windows_lock: true,
  idle_lock_minutes: 0,
  notification_sound_enabled: true,
  launch_at_startup: false,
  send_read_receipts: true,
  show_typing_indicators: true,
  generate_link_previews: true,
  share_last_active: true,
  taskbar_badge_style: "count",
};

function buildSessionDto(): SessionRestoreDto {
  return {
    status: sessionState,
    profile: sessionState === "unlocked" ? currentProfile : null,
    locked_username: sessionState === "locked" ? currentProfile.username : null,
    locked_display_name: sessionState === "locked" ? currentProfile.display_name : null,
    muted_conversation_ids: [],
    conversation_alert_modes: {},
    my_availability: myAvailability,
    my_status_note: myStatusNote,
    archived_conversation_ids: [],
    timed_mutes: {},
    bookmarked_message_ids: [...bookmarkedIds],
    contact_nicknames: { ...contactNicknames },
    quick_send_emojis: { ...quickSendEmojis },
    quick_reaction_emojis: [...quickReactionEmojis],
    pinned_conversation_ids: [],
    manually_unread_conversation_ids: [],
  };
}

function buildBookmarksList(): SavedBookmarkDto[] {
  const items: SavedBookmarkDto[] = [];
  for (const [convId, msgs] of Object.entries(messagesByConversation)) {
    const conv =
      convId === SELF_CONVERSATION_ID
        ? noteToSelfConversation
        : conversations.find((c) => c.id === convId);
    for (const msg of msgs) {
      if (bookmarkedIds.includes(msg.id)) {
        const peer = conv?.members.find((m) => m.user_id !== currentProfile.id);
        items.push({
          conversation_id: convId,
          conversation_title: conv?.is_group
            ? conv.name || "Group"
            : conv?.is_self
            ? "Note to Self"
            : peer?.display_name || "Direct Chat",
          message_id: msg.id,
          sender_id: msg.sender_id,
          sender_display_name: msg.sender_display_name,
          text_preview: msg.text,
          attachment_file_name: msg.attachment?.file_name ?? null,
          attachment_is_spoiler: msg.attachment?.is_spoiler ?? false,
          message_created_at: msg.created_at,
          saved_at: msg.created_at,
        });
      }
    }
  }
  return items;
}

const stageBrowserFiles = async (files: File[]): Promise<string[]> => {
  const handles: string[] = [];
  for (const file of files) {
    const handle = `${PWA_FILE_PREFIX}${crypto.randomUUID()}/${encodeURIComponent(file.name)}`;
    stagedBrowserFiles.set(handle, file);
    handles.push(handle);
  }
  return handles;
};

function classifyFileKind(mimeType: string): "image" | "video" | "file" {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith("image/")) return "image";
  if (lower.startsWith("video/")) return "video";
  return "file";
}

function buildInitialLoad(conversationId: string): InitialConversationLoadDto {
  const messages = messagesByConversation[conversationId] ?? [];
  return {
    messages: [...messages],
    pinned_messages: pinnedByConversation[conversationId] ?? [],
  };
}

export const isPwaClient: boolean = true;

export const zahooClient: ZahooClient = {
  // Auth & Profile
  authRegister: async (username, _password, displayName) => {
    currentProfile = {
      ...ALICE,
      username,
      display_name: displayName || username,
    };
    sessionState = "unlocked";
    return currentProfile;
  },
  authLogin: async () => {
    sessionState = "unlocked";
    return buildSessionDto();
  },
  authRestoreSession: async () => buildSessionDto(),
  authLockSession: async () => {
    sessionState = "locked";
    const dto = buildSessionDto();
    emit("session:locked", dto);
    return dto;
  },
  authUnlockSession: async () => {
    sessionState = "unlocked";
    return buildSessionDto();
  },
  authLogout: async () => {
    sessionState = "unauthenticated";
  },
  authChangePassword: async () => {},
  authRecoveryKeyStatus: async () => ({
    has_recovery_key: false,
    updated_at: null,
  }),
  authGenerateRecoveryKey: async () => ({
    recovery_key: "TEST-RECV-KEY1-2345",
    updated_at: new Date().toISOString(),
  }),
  authRecoverAccount: async () => {
    sessionState = "unlocked";
    return buildSessionDto();
  },
  avatarPreviewFile: async () => "",
  preferencesGet: async () => ({ ...desktopPrefs }),
  preferencesUpdate: async (opts) => {
    desktopPrefs = {
      ...desktopPrefs,
      ...(opts.notificationPrivacy !== undefined
        ? { notification_privacy: opts.notificationPrivacy }
        : {}),
      ...(opts.closeToTray !== undefined ? { close_to_tray: opts.closeToTray } : {}),
      ...(opts.lockOnWindowsLock !== undefined
        ? { lock_on_windows_lock: opts.lockOnWindowsLock }
        : {}),
      ...(opts.idleLockMinutes !== undefined
        ? { idle_lock_minutes: opts.idleLockMinutes as IdleLockMinutes }
        : {}),
      ...(opts.notificationSoundEnabled !== undefined
        ? { notification_sound_enabled: opts.notificationSoundEnabled }
        : {}),
      ...(opts.launchAtStartup !== undefined
        ? { launch_at_startup: opts.launchAtStartup }
        : {}),
      ...(opts.sendReadReceipts !== undefined
        ? { send_read_receipts: opts.sendReadReceipts }
        : {}),
      ...(opts.showTypingIndicators !== undefined
        ? { show_typing_indicators: opts.showTypingIndicators }
        : {}),
      ...(opts.generateLinkPreviews !== undefined
        ? { generate_link_previews: opts.generateLinkPreviews }
        : {}),
      ...(opts.shareLastActive !== undefined
        ? { share_last_active: opts.shareLastActive }
        : {}),
    };
    return { ...desktopPrefs };
  },
  windowSetTheme: async () => {},
  openExternalUrl: async () => {},
  conversationQuickEmojiSet: async (conversationId, emoji) => {
    if (emoji) {
      quickSendEmojis[conversationId] = emoji;
    } else {
      delete quickSendEmojis[conversationId];
    }
    const dto: EmojiPreferencesDto = {
      quick_send_emojis: { ...quickSendEmojis },
      quick_reaction_emojis: [...quickReactionEmojis],
    };
    emit("preferences:emoji_preferences_updated", dto);
    return dto;
  },
  quickReactionsSet: async (emojis) => {
    quickReactionEmojis = emojis ? [...emojis] : [];
    const dto: EmojiPreferencesDto = {
      quick_send_emojis: { ...quickSendEmojis },
      quick_reaction_emojis: [...quickReactionEmojis],
    };
    emit("preferences:emoji_preferences_updated", dto);
    return dto;
  },
  profileUpdate: async (displayName) => {
    currentProfile = {
      ...currentProfile,
      display_name: displayName ?? currentProfile.display_name,
    };
    emit("session:profile_updated", currentProfile);
    return currentProfile;
  },

  // Contacts
  contactAddByUsername: async (username) => ({
    status: "pending",
    contact: {
      id: nextId("u"),
      username,
      display_name: username,
      avatar_url: null,
      is_online: false,
      availability: "offline",
      status_note: null,
    },
  }),
  contactList: async () => [...contacts],
  contactListRequests: async () => ({
    incoming: [...contactRequests.incoming],
    outgoing: [...contactRequests.outgoing],
    blocked: [...contactRequests.blocked],
  }),
  contactRespondRequest: async (requesterId) => {
    contactRequests = {
      ...contactRequests,
      incoming: contactRequests.incoming.filter((r) => r.user_id !== requesterId),
    };
  },
  contactCancelRequest: async () => {},
  contactRemove: async () => {},
  contactBlock: async () => {},
  contactUnblock: async () => {},
  contactNicknameSet: async (targetUserId, nickname) => {
    if (nickname) {
      contactNicknames[targetUserId] = nickname;
    } else {
      delete contactNicknames[targetUserId];
    }
    emit("preferences:contact_nicknames_updated", {
      contact_nicknames: { ...contactNicknames },
    });
    return { ...contactNicknames };
  },

  // Conversations
  conversationList: async () => [...conversations],
  conversationOpenNoteToSelf: async () => ({ ...noteToSelfConversation }),
  conversationStartDirect: async () => ({ ...conversations[0]! }),
  conversationCreateGroup: async (name) => ({
    ...conversations[1]!,
    id: nextId("c-grp"),
    name,
  }),
  conversationUpdateGroupAvatar: async (conversationId) =>
    conversations.find((c) => c.id === conversationId) ?? conversations[1]!,
  conversationUpdateGroupTopic: async (conversationId, topic) => {
    const conv = conversations.find((c) => c.id === conversationId) ?? conversations[1]!;
    conv.topic = topic;
    return { ...conv };
  },
  conversationRenameGroup: async (conversationId, name) => {
    const conv = conversations.find((c) => c.id === conversationId) ?? conversations[1]!;
    conv.name = name;
    return { ...conv };
  },
  conversationAddGroupMember: async (conversationId) =>
    conversations.find((c) => c.id === conversationId) ?? conversations[1]!,
  conversationRemoveGroupMember: async (conversationId) =>
    conversations.find((c) => c.id === conversationId) ?? conversations[1]!,
  conversationLeaveGroup: async () => {},
  conversationMarkAllRead: async () => {
    conversations = conversations.map((c) => ({ ...c, unread_count: 0 }));
    return 0;
  },
  conversationSetDisappearingTimer: async (conversationId, ttlSeconds) => {
    const conv = conversations.find((c) => c.id === conversationId) ?? conversations[0]!;
    conv.disappearing_ttl_seconds = ttlSeconds;
    return { ...conv };
  },
  conversationSetBackground: async (conversationId) =>
    conversations.find((c) => c.id === conversationId) ?? conversations[0]!,

  // Messages, Polls, Search & Media
  messageLoadInitial: async (conversationId) => buildInitialLoad(conversationId),
  messageList: async (conversationId) => [...(messagesByConversation[conversationId] ?? [])],
  messageListAround: async (conversationId) => [
    ...(messagesByConversation[conversationId] ?? []),
  ],
  searchMessages: async () => ({
    hits: [],
    total_matches: 0,
    synced_conversations: 0,
  }),
  conversationListSharedItems: async (conversationId) => ({
    conversation_id: conversationId,
    media: [],
    files: [],
    links: [],
  }),
  conversationLeaderboard: async (conversationId) => ({
    conversation_id: conversationId,
    total_messages: 0,
    entries: [],
  }),
  bookmarkToggle: async (_conversationId, messageId): Promise<BookmarkToggleResultDto> => {
    if (bookmarkedIds.includes(messageId)) {
      bookmarkedIds = bookmarkedIds.filter((id) => id !== messageId);
      return { saved: false, bookmarked_message_ids: [...bookmarkedIds] };
    }
    bookmarkedIds = [...bookmarkedIds, messageId];
    return { saved: true, bookmarked_message_ids: [...bookmarkedIds] };
  },
  bookmarkList: async () => buildBookmarksList(),
  linkPreviewFetch: async () => null,
  messageSend: async (
    conversationId,
    text,
    attachmentPath,
    replyToMessageId,
    _pastedAttachment,
    _linkPreview,
    replyQuoteText,
    attachmentIsSpoiler
  ) => {
    const id = nextId("m");
    let attachment: MessageDto["attachment"] = null;
    if (attachmentPath && attachmentPath.startsWith(PWA_FILE_PREFIX)) {
      const file = stagedBrowserFiles.get(attachmentPath);
      if (file) {
        const mime = file.type || "application/octet-stream";
        const kind = classifyFileKind(mime);
        const mediaUrl =
          kind === "image" || kind === "video"
            ? `zahoo-media://chat/${conversationId}/${id}`
            : null;
        if (mediaUrl) {
          const buf = new Uint8Array(await file.arrayBuffer());
          mediaBlobs.set(mediaUrl, { bytes: buf, mimeType: mime });
        }
        attachment = {
          mime_type: mime,
          file_name: file.name,
          size_bytes: file.size,
          kind,
          is_executable: false,
          is_spoiler: Boolean(attachmentIsSpoiler),
          width: null,
          height: null,
          media_url: mediaUrl,
        };
        stagedBrowserFiles.delete(attachmentPath);
      }
    }

    const list = messagesByConversation[conversationId] ?? [];
    const replyTarget = replyToMessageId
      ? list.find((m) => m.id === replyToMessageId)
      : undefined;

    const msg = makeMessage({
      id,
      conversation_id: conversationId,
      sender_id: currentProfile.id,
      sender_username: currentProfile.username,
      sender_display_name: currentProfile.display_name,
      text: text ?? null,
      attachment,
      reply_to: replyTarget
        ? {
            message_id: replyTarget.id,
            sender_id: replyTarget.sender_id,
            sender_display_name: replyTarget.sender_display_name,
            status: replyTarget.status,
            text: replyTarget.text,
            quoted_text: replyQuoteText ?? null,
            has_attachment: Boolean(replyTarget.attachment),
            attachment_mime: replyTarget.attachment?.mime_type ?? null,
            attachment_is_spoiler: Boolean(replyTarget.attachment?.is_spoiler),
            is_edited: replyTarget.is_edited,
          }
        : null,
      created_at: new Date().toISOString(),
    });

    messagesByConversation[conversationId] = [...list, msg];
    const conv = conversations.find((c) => c.id === conversationId);
    if (conv) {
      conv.latest_preview = msg.text || (msg.attachment ? msg.attachment.file_name : "Message");
      conv.latest_timestamp = msg.created_at;
      conv.updated_at = msg.created_at;
      emit("realtime:conversation_updated", { ...conv });
    }
    emit("realtime:message_upsert", msg);
    return msg;
  },
  messageEdit: async (messageId, newText) => {
    for (const msgs of Object.values(messagesByConversation)) {
      const target = msgs.find((m) => m.id === messageId);
      if (target) {
        target.text = newText;
        target.is_edited = true;
        target.edited_at = new Date().toISOString();
        emit("realtime:message_upsert", { ...target });
        return { ...target };
      }
    }
    throw { code: "NOT_FOUND", message: "Message not found" };
  },
  messageRemove: async (messageId) => {
    for (const msgs of Object.values(messagesByConversation)) {
      const target = msgs.find((m) => m.id === messageId);
      if (target) {
        target.is_removed = true;
        target.status = "removed";
        target.text = null;
        target.attachment = null;
        emit("realtime:message_upsert", { ...target });
        return { ...target };
      }
    }
    throw { code: "NOT_FOUND", message: "Message not found" };
  },
  messageRemoveBatch: async () => ({ removed_ids: [], updated_messages: [] }),
  messageForward: async () => [],
  messagePin: async (conversationId, messageId) => {
    const msgs = messagesByConversation[conversationId] ?? [];
    const target = msgs.find((m) => m.id === messageId);
    if (!target) {
      throw { code: "NOT_FOUND", message: "Message not found" };
    }
    target.is_pinned = true;
    const pinned: PinnedMessageDto = {
      conversation_id: conversationId,
      message_id: messageId,
      pinned_by_id: currentProfile.id,
      pinned_by_display_name: currentProfile.display_name,
      pinned_at: new Date().toISOString(),
      message: { ...target },
    };
    pinnedByConversation[conversationId] = [
      ...(pinnedByConversation[conversationId] ?? []),
      pinned,
    ];
    emit("realtime:pins_changed", { conversation_id: conversationId });
    return pinned;
  },
  messageUnpin: async (conversationId, messageId) => {
    pinnedByConversation[conversationId] = (
      pinnedByConversation[conversationId] ?? []
    ).filter((p) => p.message_id !== messageId);
    emit("realtime:pins_changed", { conversation_id: conversationId });
  },
  messageListPinned: async (conversationId) => [
    ...(pinnedByConversation[conversationId] ?? []),
  ],
  messageToggleReaction: async (conversationId, messageId, emoji) => {
    const msgs = messagesByConversation[conversationId] ?? [];
    const target = msgs.find((m) => m.id === messageId);
    if (!target) return [];
    const existing = target.reactions.find((r) => r.emoji === emoji);
    if (existing) {
      if (existing.reacted_by_me) {
        existing.count -= 1;
        existing.reacted_by_me = false;
        existing.reactors = existing.reactors.filter((r) => r.user_id !== currentProfile.id);
        if (existing.count <= 0) {
          target.reactions = target.reactions.filter((r) => r.emoji !== emoji);
        }
      } else {
        existing.count += 1;
        existing.reacted_by_me = true;
        existing.reactors.push({
          user_id: currentProfile.id,
          display_name: currentProfile.display_name,
        });
      }
    } else {
      target.reactions.push({
        emoji,
        count: 1,
        reacted_by_me: true,
        reactors: [
          { user_id: currentProfile.id, display_name: currentProfile.display_name },
        ],
      });
    }
    emit("realtime:reactions_changed", {
      conversation_id: conversationId,
      message_id: messageId,
      reactions: [...target.reactions],
    });
    return [...target.reactions];
  },
  messageMarkSeen: async () => {},
  typingSetStatus: async () => {},
  realtimeSetActiveConversation: async () => {},
  presenceSetStatus: async (availability, statusNote) => {
    myAvailability = availability;
    myStatusNote = statusNote ?? null;
    const dto: PresenceInfoDto = {
      availability: myAvailability,
      status_note: myStatusNote,
    };
    return dto;
  },
  messageSaveAttachment: async () => true,
  messageCopyImage: async () => {},
  pollCreate: async (conversationId, question, options, allowMultiple) => {
    const msg = makeMessage({
      conversation_id: conversationId,
      sender_id: currentProfile.id,
      sender_username: currentProfile.username,
      sender_display_name: currentProfile.display_name,
      poll: {
        question,
        allow_multiple: allowMultiple,
        is_closed: false,
        closed_by_id: null,
        closed_by_display_name: null,
        closed_at: null,
        total_voters: 0,
        options: options.map((label, index) => ({
          index,
          label,
          vote_count: 0,
          voted_by_me: false,
          voters: [],
        })),
      },
    });
    messagesByConversation[conversationId] = [
      ...(messagesByConversation[conversationId] ?? []),
      msg,
    ];
    return msg;
  },
  pollVote: async () => initialPoll,
  pollClose: async () => ({ ...initialPoll, is_closed: true }),

  // Outbox
  outboxList: async () => [],
  outboxEnqueue: async () => ({} as OutboxItemDto),
  outboxEnqueueBatch: async (conversationId, items) => {
    const delivered: OutboxItemDto[] = [];
    for (const item of items) {
      const clientId = nextId("outbox");
      const msg = await zahooClient.messageSend(
        conversationId,
        item.text,
        item.attachment_path,
        item.reply_to_message_id,
        item.pasted_attachment,
        item.link_preview,
        item.reply_quote_text,
        item.attachment_is_spoiler,
        item.pasted_blob_id ?? undefined,
        item.attachment_width,
        item.attachment_height
      );
      emit("outbox:delivered", { client_id: clientId, message: msg });
    }
    return delivered;
  },
  outboxFlush: async () => {},
  outboxRetry: async () => ({} as OutboxItemDto),
  outboxCancel: async () => {},

  // Updater
  updateGetStatus: async () => ({
    phase: "up_to_date",
    current_version: "1.5.0",
    latest_version: null,
    release_notes: null,
    published_at: null,
    progress_percent: null,
    downloaded_bytes: null,
    total_bytes: null,
    error_code: null,
    error_message: null,
  }),
  updateCheck: async () => ({
    phase: "up_to_date",
    current_version: "1.5.0",
    latest_version: null,
    release_notes: null,
    published_at: null,
    progress_percent: null,
    downloaded_bytes: null,
    total_bytes: null,
    error_code: null,
    error_message: null,
  }),
  updateInstall: async () => ({
    phase: "up_to_date",
    current_version: "1.5.0",
    latest_version: null,
    release_notes: null,
    published_at: null,
    progress_percent: null,
    downloaded_bytes: null,
    total_bytes: null,
    error_code: null,
    error_message: null,
  }),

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
    listen<{ conversation_id: string; message_id: string; poll: PollStateDto }>(
      "realtime:poll_updated",
      cb
    ),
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
    const previews: StagedFilePreviewDto[] = [];
    for (const fp of filePaths) {
      const file = stagedBrowserFiles.get(fp);
      if (file) {
        const mime = file.type || "application/octet-stream";
        previews.push({
          file_path: fp,
          file_name: file.name,
          mime_type: mime,
          size_bytes: file.size,
          kind: classifyFileKind(mime),
          is_executable: false,
          preview_data_url: null,
          error: null,
        });
      }
    }
    return previews;
  },
  attachmentStagePastedBytes: async (_bytes, fileName, mimeType) =>
    ({
      paste_id: nextId("paste"),
      file_name: fileName,
      mime_type: mimeType,
      size_bytes: 0,
      kind: classifyFileKind(mimeType),
      is_executable: false,
      width: null,
      height: null,
    }) as StagedPasteDto,
  attachmentDiscardStagedPaste: async () => {},
  stageBrowserFiles,
  pickAttachmentFiles: async () => [],
  pickAvatarFile: async () => null,
  pickBackgroundImageFile: async () => null,
  onFileDragDrop: async () => () => {},

  // Phone Drop (desktop-only stubs)
  phoneDropStatus: async () => ({
    paired: false,
    channel_id: null,
    drop_base_url: null,
    created_at: null,
  }),
  phoneDropPairCreate: async () => {
    throw { code: "UNSUPPORTED", message: "Phone Drop is desktop-only" };
  },
  phoneDropUnpair: async () => {},
  phoneDropListItems: async () => [],
  phoneDropSendText: async () => {
    throw { code: "UNSUPPORTED", message: "Phone Drop is desktop-only" };
  },
  phoneDropSendImage: async () => {
    throw { code: "UNSUPPORTED", message: "Phone Drop is desktop-only" };
  },
  phoneDropDeleteItem: async () => {},
  phoneDropCopyImage: async () => {},
  phoneDropSaveImage: async () => false,
  onPhoneDropItemAdded: (cb) => listen("phone_drop:item_added", cb),
  onPhoneDropItemDeleted: (cb) => listen("phone_drop:item_deleted", cb),
  onPhoneDropUnpaired: (cb) => listen("phone_drop:unpaired", cb),
  onPhoneDropSyncNeeded: (cb) => listen("phone_drop:sync_needed", cb),

  // Bug Reporting
  bugReportSubmit: async () => ({
    submitted_at: new Date().toISOString(),
  }),

  // PWA extensions
  loadMediaBlob: async (uri) => mediaBlobs.get(uri) ?? null,
  pushGetState: async () => ({
    permission: pushPermission,
    subscribed: pushSubscribed,
  }),
  pushSubscribe: async () => {
    pushPermission = "granted";
    pushSubscribed = true;
    return true;
  },
  pushUnsubscribe: async () => {
    pushSubscribed = false;
  },
};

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

// Test hook for Playwright E2E specs to simulate realtime/worker events.
if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__zahooPwaTest = {
    lockSession() {
      sessionState = "locked";
      emit("session:locked", buildSessionDto());
    },
    emitMessageUpsert(msg: MessageDto) {
      const list = messagesByConversation[msg.conversation_id] ?? [];
      messagesByConversation[msg.conversation_id] = [...list, msg];
      emit("realtime:message_upsert", msg);
    },
    emitSwUpdateAvailable() {
      window.dispatchEvent(
        new CustomEvent("zahoo:sw-update-available", {
          detail: { applyUpdate: () => {} },
        })
      );
    },
    setPushState(permission: PushPermissionState, subscribed: boolean) {
      pushPermission = permission;
      pushSubscribed = subscribed;
    },
  };
}
