import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ContactDto,
  ContactRequestResultDto,
  ContactRequestsOverviewDto,
  ConversationDto,
  DesktopPreferencesDto,
  InitialConversationLoadDto,
  LinkPreviewDto,
  MessageDto,
  NotificationPrivacyMode,
  PastedAttachmentInput,
  PhoneDropItemDto,
  PhoneDropPairCreatedDto,
  PhoneDropStatusDto,
  BugReportSubmittedDto,
  PinnedMessageDto,
  PollStateDto,
  ReactionSummaryDto,
  ReadReceiptsBatchPayload,
  SessionRestoreDto,
  TaskbarBadgeStyle,
  TypingUserDto,
  UpdateStatusDto,
  UserProfileDto,
} from "./types";

export const tauriClient = {
  // Auth & Profile
  authRegister: (username: string, password: string, displayName: string) =>
    invoke<UserProfileDto>("auth_register", {
      username,
      password,
      displayName,
    }),

  authLogin: (username: string, password: string) =>
    invoke<SessionRestoreDto>("auth_login", { username, password }),

  authRestoreSession: () =>
    invoke<SessionRestoreDto>("auth_restore_session"),

  authLockSession: () => invoke<SessionRestoreDto>("auth_lock_session"),

  authUnlockSession: (password: string) =>
    invoke<SessionRestoreDto>("auth_unlock_session", { password }),

  authLogout: () => invoke<void>("auth_logout"),

  authChangePassword: (currentPassword: string, newPassword: string) =>
    invoke<void>("auth_change_password", { currentPassword, newPassword }),

  authRecoveryKeyStatus: () =>
    invoke<import("./types").RecoveryKeyStatusDto>("auth_recovery_key_status"),

  authGenerateRecoveryKey: (currentPassword: string) =>
    invoke<import("./types").GeneratedRecoveryKeyDto>(
      "auth_generate_recovery_key",
      { currentPassword }
    ),

  authRecoverAccount: (
    username: string,
    recoveryKey: string,
    newPassword: string
  ) =>
    invoke<SessionRestoreDto>("auth_recover_account", {
      username,
      recoveryKey,
      newPassword,
    }),

  avatarPreviewFile: (filePath: string) =>
    invoke<string>("avatar_preview_file", { filePath }),

  preferencesGet: () => invoke<DesktopPreferencesDto>("preferences_get"),

  preferencesUpdate: (opts: {
    notificationPrivacy?: NotificationPrivacyMode;
    closeToTray?: boolean;
    lockOnWindowsLock?: boolean;
    idleLockMinutes?: number;
    notificationSoundEnabled?: boolean;
    launchAtStartup?: boolean;
    sendReadReceipts?: boolean;
    showTypingIndicators?: boolean;
    generateLinkPreviews?: boolean;
    shareLastActive?: boolean;
    taskbarBadgeStyle?: TaskbarBadgeStyle;
    mutedConversationIds?: string[];
    conversationAlertModes?: Record<string, import("./types").ConversationAlertMode>;
    archivedConversationIds?: string[];
    timedMutes?: Record<string, import("./types").TimedMuteDto>;
    pinnedConversationIds?: string[];
    manuallyUnreadConversationIds?: string[];
  }) =>
    invoke<DesktopPreferencesDto>("preferences_update", {
      notificationPrivacy: opts.notificationPrivacy,
      closeToTray: opts.closeToTray,
      lockOnWindowsLock: opts.lockOnWindowsLock,
      idleLockMinutes: opts.idleLockMinutes,
      notificationSoundEnabled: opts.notificationSoundEnabled,
      launchAtStartup: opts.launchAtStartup,
      sendReadReceipts: opts.sendReadReceipts,
      showTypingIndicators: opts.showTypingIndicators,
      generateLinkPreviews: opts.generateLinkPreviews,
      shareLastActive: opts.shareLastActive,
      taskbarBadgeStyle: opts.taskbarBadgeStyle,
      mutedConversationIds: opts.mutedConversationIds,
      conversationAlertModes: opts.conversationAlertModes,
      archivedConversationIds: opts.archivedConversationIds,
      timedMutes: opts.timedMutes,
      pinnedConversationIds: opts.pinnedConversationIds,
      manuallyUnreadConversationIds: opts.manuallyUnreadConversationIds,
    }),

  windowSetTheme: (dark: boolean) =>
    invoke<void>("window_set_theme", { dark }),

  openExternalUrl: (url: string) =>
    invoke<void>("open_external_url", { url }),

  conversationQuickEmojiSet: (conversationId: string, emoji: string | null) =>
    invoke<import("./types").EmojiPreferencesDto>("conversation_quick_emoji_set", {
      conversationId,
      emoji,
    }),

  quickReactionsSet: (emojis: string[] | null) =>
    invoke<import("./types").EmojiPreferencesDto>("quick_reactions_set", {
      emojis,
    }),

  profileUpdate: (displayName?: string, avatarFilePath?: string) =>
    invoke<UserProfileDto>("profile_update", {
      displayName,
      avatarFilePath,
    }),

  // Contacts
  contactAddByUsername: (username: string) =>
    invoke<ContactRequestResultDto>("contact_add_by_username", { username }),

  contactList: () => invoke<ContactDto[]>("contact_list"),

  contactListRequests: () =>
    invoke<ContactRequestsOverviewDto>("contact_list_requests"),

  contactRespondRequest: (requesterId: string, accept: boolean) =>
    invoke<void>("contact_respond_request", { requesterId, accept }),

  contactCancelRequest: (recipientId: string) =>
    invoke<void>("contact_cancel_request", { recipientId }),

  contactRemove: (contactUserId: string) =>
    invoke<void>("contact_remove", { contactUserId }),

  contactBlock: (targetUserId: string) =>
    invoke<void>("contact_block", { targetUserId }),

  contactUnblock: (targetUserId: string) =>
    invoke<void>("contact_unblock", { targetUserId }),

  contactNicknameSet: (targetUserId: string, nickname: string | null) =>
    invoke<Record<string, string>>("contact_nickname_set", {
      targetUserId,
      nickname,
    }),

  // Conversations
  conversationList: () => invoke<ConversationDto[]>("conversation_list"),

  conversationOpenNoteToSelf: () =>
    invoke<ConversationDto>("conversation_open_note_to_self"),

  conversationStartDirect: (contactUserId: string) =>
    invoke<ConversationDto>("conversation_start_direct", { contactUserId }),

  conversationCreateGroup: (
    name: string,
    memberUserIds: string[],
    avatarFilePath?: string | null,
    topic?: string | null
  ) =>
    invoke<ConversationDto>("conversation_create_group", {
      name,
      memberUserIds,
      avatarFilePath: avatarFilePath ?? null,
      topic: topic ?? null,
    }),

  conversationUpdateGroupAvatar: (
    conversationId: string,
    avatarFilePath: string | null
  ) =>
    invoke<ConversationDto>("conversation_update_group_avatar", {
      conversationId,
      avatarFilePath,
    }),

  conversationUpdateGroupTopic: (
    conversationId: string,
    topic: string | null
  ) =>
    invoke<ConversationDto>("conversation_update_group_topic", {
      conversationId,
      topic,
    }),

  conversationRenameGroup: (conversationId: string, name: string) =>
    invoke<ConversationDto>("conversation_rename_group", {
      conversationId,
      name,
    }),

  conversationAddGroupMember: (conversationId: string, contactUserId: string) =>
    invoke<ConversationDto>("conversation_add_group_member", {
      conversationId,
      contactUserId,
    }),

  conversationRemoveGroupMember: (
    conversationId: string,
    targetUserId: string
  ) =>
    invoke<ConversationDto>("conversation_remove_group_member", {
      conversationId,
      targetUserId,
    }),

  conversationLeaveGroup: (conversationId: string) =>
    invoke<void>("conversation_leave_group", { conversationId }),

  conversationMarkAllRead: () =>
    invoke<number>("conversation_mark_all_read"),

  conversationSetDisappearingTimer: (
    conversationId: string,
    ttlSeconds: number | null
  ) =>
    invoke<ConversationDto>("conversation_set_disappearing_timer", {
      conversationId,
      ttlSeconds,
    }),

  conversationSetBackground: (
    conversationId: string,
    imageFilePath: string | null
  ) =>
    invoke<ConversationDto>("conversation_set_background", {
      conversationId,
      imageFilePath,
    }),

  // Messaging, Typing, Seen Receipts
  messageLoadInitial: (conversationId: string, limit = 50) =>
    invoke<InitialConversationLoadDto>("message_load_initial", {
      conversationId,
      limit,
    }),

  messageList: (
    conversationId: string,
    limit = 50,
    before?: string,
    beforeId?: string
  ) =>
    invoke<MessageDto[]>("message_list", {
      conversationId,
      limit,
      before,
      beforeId,
    }),

  messageListAround: (
    conversationId: string,
    targetMessageId: string,
    window = 50
  ) =>
    invoke<MessageDto[]>("message_list_around", {
      conversationId,
      targetMessageId,
      window,
    }),

  searchMessages: (
    query: string,
    conversationId?: string,
    limit = 50
  ) =>
    invoke<import("./types").SearchResultsDto>("search_messages", {
      query,
      conversationId,
      limit,
    }),

  conversationListSharedItems: (conversationId: string) =>
    invoke<import("./types").ConversationSharedItemsDto>("conversation_list_shared_items", {
      conversationId,
    }),

  conversationLeaderboard: (conversationId: string) =>
    invoke<import("./types").ConversationLeaderboardDto>("conversation_leaderboard", {
      conversationId,
    }),

  bookmarkToggle: (conversationId: string, messageId: string) =>
    invoke<import("./types").BookmarkToggleResultDto>("bookmark_toggle", {
      conversationId,
      messageId,
    }),

  bookmarkList: () => invoke<import("./types").SavedBookmarkDto[]>("bookmark_list"),

  linkPreviewFetch: (url: string) =>
    invoke<LinkPreviewDto | null>("link_preview_fetch", { url }),

  messageSend: (
    conversationId: string,
    text?: string,
    attachmentPath?: string,
    replyToMessageId?: string,
    pastedAttachment?: PastedAttachmentInput,
    linkPreview?: LinkPreviewDto | null,
    replyQuoteText?: string | null,
    attachmentIsSpoiler?: boolean,
    pastedBlobId?: string,
    attachmentWidth?: number | null,
    attachmentHeight?: number | null
  ) =>
    invoke<MessageDto>("message_send", {
      conversationId,
      text,
      attachmentPath,
      replyToMessageId,
      pastedAttachment,
      pastedBlobId: pastedBlobId ?? null,
      linkPreview: linkPreview ?? null,
      replyQuoteText: replyQuoteText ?? null,
      attachmentIsSpoiler: attachmentIsSpoiler ?? false,
      attachmentWidth: attachmentWidth ?? null,
      attachmentHeight: attachmentHeight ?? null,
    }),

  messageEdit: (messageId: string, newText: string) =>
    invoke<MessageDto>("message_edit", { messageId, newText }),

  messageRemove: (messageId: string) =>
    invoke<MessageDto>("message_remove", { messageId }),

  messageRemoveBatch: (conversationId: string, messageIds: string[]) =>
    invoke<import("./types").BatchRemoveMessagesDto>("message_remove_batch", {
      conversationId,
      messageIds,
    }),

  messageForward: (
    sourceConversationId: string,
    messageIds: string[],
    targetConversationId: string
  ) =>
    invoke<MessageDto[]>("message_forward", {
      sourceConversationId,
      messageIds,
      targetConversationId,
    }),

  messagePin: (conversationId: string, messageId: string) =>
    invoke<PinnedMessageDto>("message_pin", { conversationId, messageId }),

  messageUnpin: (conversationId: string, messageId: string) =>
    invoke<void>("message_unpin", { conversationId, messageId }),

  messageListPinned: (conversationId: string) =>
    invoke<PinnedMessageDto[]>("message_list_pinned", { conversationId }),

  messageToggleReaction: (
    conversationId: string,
    messageId: string,
    emoji: string
  ) =>
    invoke<ReactionSummaryDto[]>("message_toggle_reaction", {
      conversationId,
      messageId,
      emoji,
    }),

  messageMarkSeen: (conversationId: string, upToMessageId: string) =>
    invoke<void>("message_mark_seen", {
      conversationId,
      upToMessageId,
    }),

  typingSetStatus: (conversationId: string, isTyping: boolean) =>
    invoke<void>("typing_set_status", { conversationId, isTyping }),

  realtimeSetActiveConversation: (conversationId: string | null) =>
    invoke<void>("realtime_set_active_conversation", { conversationId }),

  presenceSetStatus: (
    availability: import("./types").AvailabilityStatus,
    statusNote?: string | null,
    expiresAt?: string | null
  ) =>
    invoke<import("./types").PresenceInfoDto>("presence_set_status", {
      availability,
      statusNote: statusNote ?? null,
      expiresAt: expiresAt ?? null,
    }),

  messageSaveAttachment: (conversationId: string, messageId: string) =>
    invoke<boolean>("message_save_attachment", {
      conversationId,
      messageId,
    }),

  messageCopyImage: (conversationId: string, messageId: string) =>
    invoke<void>("message_copy_image", {
      conversationId,
      messageId,
    }),

  pollCreate: (
    conversationId: string,
    question: string,
    options: string[],
    allowMultiple: boolean
  ) =>
    invoke<MessageDto>("poll_create", {
      conversationId,
      question,
      options,
      allowMultiple,
    }),

  pollVote: (conversationId: string, messageId: string, optionIndices: number[]) =>
    invoke<PollStateDto>("poll_vote", {
      conversationId,
      messageId,
      optionIndices,
    }),

  pollClose: (conversationId: string, messageId: string) =>
    invoke<PollStateDto>("poll_close", {
      conversationId,
      messageId,
    }),

  // Outbox
  outboxList: (conversationId?: string) =>
    invoke<import("./types").OutboxItemDto[]>("outbox_list", {
      conversationId,
    }),

  outboxEnqueue: (
    conversationId: string,
    text?: string,
    attachmentPath?: string,
    replyToMessageId?: string,
    pastedAttachment?: PastedAttachmentInput,
    linkPreview?: LinkPreviewDto | null,
    replyQuoteText?: string | null,
    attachmentIsSpoiler?: boolean,
    pastedBlobId?: string,
    attachmentWidth?: number | null,
    attachmentHeight?: number | null
  ) =>
    invoke<import("./types").OutboxItemDto>("outbox_enqueue", {
      conversationId,
      text,
      attachmentPath,
      replyToMessageId,
      pastedAttachment,
      pastedBlobId: pastedBlobId ?? null,
      linkPreview: linkPreview ?? null,
      replyQuoteText: replyQuoteText ?? null,
      attachmentIsSpoiler: attachmentIsSpoiler ?? false,
      attachmentWidth: attachmentWidth ?? null,
      attachmentHeight: attachmentHeight ?? null,
    }),

  outboxEnqueueBatch: (
    conversationId: string,
    items: import("./types").OutboxBatchItemInput[]
  ) =>
    invoke<import("./types").OutboxItemDto[]>("outbox_enqueue_batch", {
      conversationId,
      items,
    }),

  outboxFlush: () => invoke<void>("outbox_flush"),

  outboxRetry: (clientId: string) =>
    invoke<import("./types").OutboxItemDto>("outbox_retry", { clientId }),

  outboxCancel: (clientId: string) =>
    invoke<void>("outbox_cancel", { clientId }),

  // Application Updater
  updateGetStatus: () => invoke<UpdateStatusDto>("update_get_status"),

  updateCheck: (silent = false) =>
    invoke<UpdateStatusDto>("update_check", { silent }),

  updateInstall: () => invoke<UpdateStatusDto>("update_install"),

  // Event listeners
  onPresenceChanged: (
    cb: (payload: {
      online_user_ids: string[];
      presence_by_user?: Record<string, import("./types").PresenceInfoDto>;
      last_active_by_user?: Record<string, string | null>;
    }) => void
  ): Promise<UnlistenFn> =>
    listen("realtime:presence_changed", (e) =>
      cb(
        e.payload as {
          online_user_ids: string[];
          presence_by_user?: Record<string, import("./types").PresenceInfoDto>;
          last_active_by_user?: Record<string, string | null>;
        }
      )
    ),

  onTypingChanged: (
    cb: (payload: {
      conversation_id: string;
      typing_users: TypingUserDto[];
    }) => void
  ): Promise<UnlistenFn> =>
    listen("realtime:typing_changed", (e) =>
      cb(e.payload as { conversation_id: string; typing_users: TypingUserDto[] })
    ),

  onMessageUpsert: (cb: (msg: MessageDto) => void): Promise<UnlistenFn> =>
    listen("realtime:message_upsert", (e) => cb(e.payload as MessageDto)),

  onReadReceiptsBatch: (
    cb: (payload: ReadReceiptsBatchPayload) => void
  ): Promise<UnlistenFn> =>
    listen("realtime:read_receipts_batch", (e) =>
      cb(e.payload as ReadReceiptsBatchPayload)
    ),

  onConversationUpdated: (
    cb: (conv: ConversationDto) => void
  ): Promise<UnlistenFn> =>
    listen("realtime:conversation_updated", (e) =>
      cb(e.payload as ConversationDto)
    ),

  onContactAdded: (cb: (contact: ContactDto) => void): Promise<UnlistenFn> =>
    listen("realtime:contact_added", (e) => cb(e.payload as ContactDto)),

  onUpdateStateChanged: (
    cb: (status: UpdateStatusDto) => void
  ): Promise<UnlistenFn> =>
    listen("updater:state_changed", (e) => cb(e.payload as UpdateStatusDto)),

  onWindowFocusChanged: (
    cb: (payload: { focused: boolean }) => void
  ): Promise<UnlistenFn> =>
    listen("window:focus_changed", (e) =>
      cb(e.payload as { focused: boolean })
    ),

  onPinsChanged: (
    cb: (payload: { conversation_id: string }) => void
  ): Promise<UnlistenFn> =>
    listen("realtime:pins_changed", (e) =>
      cb(e.payload as { conversation_id: string })
    ),

  onReactionsChanged: (
    cb: (payload: {
      conversation_id: string;
      message_id: string;
      reactions: ReactionSummaryDto[];
    }) => void
  ): Promise<UnlistenFn> =>
    listen("realtime:reactions_changed", (e) =>
      cb(
        e.payload as {
          conversation_id: string;
          message_id: string;
          reactions: ReactionSummaryDto[];
        }
      )
    ),

  onPollUpdated: (
    cb: (payload: {
      conversation_id: string;
      message_id: string;
      poll: PollStateDto;
    }) => void
  ): Promise<UnlistenFn> =>
    listen("realtime:poll_updated", (e) =>
      cb(
        e.payload as {
          conversation_id: string;
          message_id: string;
          poll: PollStateDto;
        }
      )
    ),

  onConversationRemoved: (
    cb: (payload: { conversation_id: string }) => void
  ): Promise<UnlistenFn> =>
    listen("realtime:conversation_removed", (e) =>
      cb(e.payload as { conversation_id: string })
    ),

  onSessionLocked: (
    cb: (payload: SessionRestoreDto) => void
  ): Promise<UnlistenFn> =>
    listen("session:locked", (e) => cb(e.payload as SessionRestoreDto)),

  onSessionProfileUpdated: (
    cb: (profile: UserProfileDto) => void
  ): Promise<UnlistenFn> =>
    listen("session:profile_updated", (e) => cb(e.payload as UserProfileDto)),

  onContactNicknamesUpdated: (
    cb: (payload: { contact_nicknames: Record<string, string> }) => void
  ): Promise<UnlistenFn> =>
    listen("preferences:contact_nicknames_updated", (e) =>
      cb(e.payload as { contact_nicknames: Record<string, string> })
    ),

  onNotificationOpenConversation: (
    cb: (payload: { conversation_id: string }) => void
  ): Promise<UnlistenFn> =>
    listen("notification:open_conversation", (e) =>
      cb(e.payload as { conversation_id: string })
    ),

  onNotificationPlaySound: (
    cb: (payload: { conversation_id: string }) => void
  ): Promise<UnlistenFn> =>
    listen("notification:play_sound", (e) =>
      cb(e.payload as { conversation_id: string })
    ),

  onOutboxUpdated: (
    cb: (payload: { items: import("./types").OutboxItemDto[] }) => void
  ): Promise<UnlistenFn> =>
    listen("outbox:updated", (e) =>
      cb(e.payload as { items: import("./types").OutboxItemDto[] })
    ),

  onOutboxDelivered: (
    cb: (payload: { client_id: string; message: MessageDto }) => void
  ): Promise<UnlistenFn> =>
    listen("outbox:delivered", (e) =>
      cb(e.payload as { client_id: string; message: MessageDto })
    ),

  onMessagesExpired: (
    cb: (payload: { conversation_id: string; message_ids: string[] }) => void
  ): Promise<UnlistenFn> =>
    listen("realtime:messages_expired", (e) =>
      cb(e.payload as { conversation_id: string; message_ids: string[] })
    ),

  onMessageDeleted: (
    cb: (payload: { message_id: string; conversation_id: string | null }) => void
  ): Promise<UnlistenFn> =>
    listen("realtime:message_deleted", (e) =>
      cb(e.payload as { message_id: string; conversation_id: string | null })
    ),

  onEmojiPreferencesUpdated: (
    cb: (payload: import("./types").EmojiPreferencesDto) => void
  ): Promise<UnlistenFn> =>
    listen("preferences:emoji_preferences_updated", (e) =>
      cb(e.payload as import("./types").EmojiPreferencesDto)
    ),

  onConversationOrganizationUpdated: (
    cb: (payload: {
      conversation_alert_modes: Record<string, import("./types").ConversationAlertMode>;
      muted_conversation_ids: string[];
      timed_mutes: Record<string, import("./types").TimedMuteDto>;
      archived_conversation_ids: string[];
      pinned_conversation_ids?: string[];
      manually_unread_conversation_ids?: string[];
    }) => void
  ): Promise<UnlistenFn> =>
    listen("preferences:conversation_organization_updated", (e) =>
      cb(
        e.payload as {
          conversation_alert_modes: Record<string, import("./types").ConversationAlertMode>;
          muted_conversation_ids: string[];
          timed_mutes: Record<string, import("./types").TimedMuteDto>;
          archived_conversation_ids: string[];
          pinned_conversation_ids?: string[];
          manually_unread_conversation_ids?: string[];
        }
      )
    ),

  attachmentStagePreview: (filePaths: string[]) =>
    invoke<import("./types").StagedFilePreviewDto[]>("attachment_stage_preview", {
      filePaths,
    }),

  attachmentStagePastedBytes: (
    bytes: ArrayBuffer,
    fileName: string,
    mimeType: string
  ) =>
    invoke<import("./types").StagedPasteDto>("attachment_stage_pasted_bytes", bytes, {
      headers: {
        "x-file-name": encodeURIComponent(fileName),
        "x-mime-type": mimeType,
      },
    }),

  attachmentDiscardStagedPaste: (pasteId: string) =>
    invoke<void>("attachment_discard_staged_paste", { pasteId }),

  // Native file dialogs & drag-drop
  pickAttachmentFiles: async (): Promise<string[]> => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      multiple: true,
      directory: false,
      filters: [
        {
          name: "All Files",
          extensions: ["*"],
        },
        {
          name: "Media",
          extensions: ["png", "jpg", "jpeg", "webp", "gif", "mp4", "webm", "mov"],
        },
        {
          name: "Documents & Archives",
          extensions: ["pdf", "zip", "docx", "xlsx", "pptx", "txt", "csv", "json", "md"],
        },
      ],
    });
    if (Array.isArray(selected)) return selected;
    return typeof selected === "string" ? [selected] : [];
  },

  pickAvatarFile: async (): Promise<string | null> => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      multiple: false,
      directory: false,
      filters: [
        {
          name: "Images",
          extensions: ["png", "jpg", "jpeg", "webp"],
        },
      ],
    });
    return typeof selected === "string" ? selected : null;
  },

  pickBackgroundImageFile: async (): Promise<string | null> => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      multiple: false,
      directory: false,
      filters: [
        {
          name: "Images",
          extensions: ["png", "jpg", "jpeg", "webp", "gif"],
        },
      ],
    });
    return typeof selected === "string" ? selected : null;
  },

  onFileDragDrop: async (
    cb: (event: {
      type: "enter" | "over" | "drop" | "leave";
      paths: string[];
    }) => void
  ): Promise<UnlistenFn> => {
    try {
      const { getCurrentWebview } = await import("@tauri-apps/api/webview");
      return await getCurrentWebview().onDragDropEvent((e) => {
        const payload = e.payload;
        if (payload.type === "enter" || payload.type === "drop") {
          cb({ type: payload.type, paths: payload.paths });
        } else {
          cb({ type: payload.type, paths: [] });
        }
      });
    } catch {
      return () => {};
    }
  },

  // Phone Drop (E2EE Companion Web Drop)
  phoneDropStatus: () => invoke<PhoneDropStatusDto>("phone_drop_status"),

  phoneDropPairCreate: (dropBaseUrl: string) =>
    invoke<PhoneDropPairCreatedDto>("phone_drop_pair_create", { dropBaseUrl }),

  phoneDropUnpair: () => invoke<void>("phone_drop_unpair"),

  phoneDropListItems: () => invoke<PhoneDropItemDto[]>("phone_drop_list_items"),

  phoneDropSendText: (text: string) =>
    invoke<PhoneDropItemDto>("phone_drop_send_text", { text }),

  phoneDropSendImage: (fileName: string, mimeType: string, bytesBase64: string) =>
    invoke<PhoneDropItemDto>("phone_drop_send_image", {
      fileName,
      mimeType,
      bytesBase64,
    }),

  phoneDropDeleteItem: (itemId: string) =>
    invoke<void>("phone_drop_delete_item", { itemId }),

  phoneDropCopyImage: (itemId: string) =>
    invoke<void>("phone_drop_copy_image", { itemId }),

  phoneDropSaveImage: (itemId: string) =>
    invoke<boolean>("phone_drop_save_image", { itemId }),

  onPhoneDropItemAdded: (
    cb: (payload: PhoneDropItemDto) => void
  ): Promise<UnlistenFn> =>
    listen("phone_drop:item_added", (e) => cb(e.payload as PhoneDropItemDto)),

  onPhoneDropItemDeleted: (
    cb: (payload: { id: string }) => void
  ): Promise<UnlistenFn> =>
    listen("phone_drop:item_deleted", (e) => cb(e.payload as { id: string })),

  onPhoneDropUnpaired: (cb: () => void): Promise<UnlistenFn> =>
    listen("phone_drop:unpaired", () => cb()),

  onPhoneDropSyncNeeded: (cb: () => void): Promise<UnlistenFn> =>
    listen("phone_drop:sync_needed", () => cb()),

  // Bug Reporting
  bugReportSubmit: (title: string, description: string) =>
    invoke<BugReportSubmittedDto>("bug_report_submit", { title, description }),
};

export function handleExternalLinkClick(
  e: { preventDefault: () => void; stopPropagation: () => void },
  url: string
): void {
  e.preventDefault();
  e.stopPropagation();
  void tauriClient.openExternalUrl(url).catch(() => {});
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
