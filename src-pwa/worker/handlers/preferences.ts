import type {
  BugReportSubmittedDto,
  ConversationAlertMode,
  DesktopPreferencesDto,
  EmojiPreferencesDto,
  NotificationPrivacyMode,
  PhoneDropItemDto,
  PhoneDropPairCreatedDto,
  PhoneDropStatusDto,
  TimedMuteDto,
  UpdateStatusDto,
} from "../../../src/lib/types";
import { WorkerError } from "../protocol";
import type { WorkerState } from "../state";
import { DEFAULT_QUICK_REACTIONS } from "../state";

export async function handlePreferencesGet(state: WorkerState): Promise<DesktopPreferencesDto> {
  return state.preferencesDto();
}

export async function handlePreferencesUpdate(
  state: WorkerState,
  params: {
    notificationPrivacy?: NotificationPrivacyMode;
    idleLockMinutes?: number;
    notificationSoundEnabled?: boolean;
    sendReadReceipts?: boolean;
    showTypingIndicators?: boolean;
    generateLinkPreviews?: boolean;
    shareLastActive?: boolean;
    mutedConversationIds?: string[];
    conversationAlertModes?: Record<string, ConversationAlertMode>;
    archivedConversationIds?: string[];
    timedMutes?: Record<string, TimedMuteDto>;
    pinnedConversationIds?: string[];
    manuallyUnreadConversationIds?: string[];
  }
): Promise<DesktopPreferencesDto> {
  const { session } = state.requireUnlockedSession();

  if (params.notificationPrivacy !== undefined) {
    state.notificationPrivacy = params.notificationPrivacy;
  }
  if (params.notificationSoundEnabled !== undefined) {
    state.notificationSoundEnabled = params.notificationSoundEnabled;
  }
  if (params.sendReadReceipts !== undefined) {
    state.sendReadReceipts = params.sendReadReceipts;
  }
  if (params.showTypingIndicators !== undefined) {
    state.showTypingIndicators = params.showTypingIndicators;
  }
  if (params.generateLinkPreviews !== undefined) {
    state.generateLinkPreviews = params.generateLinkPreviews;
  }
  if (params.shareLastActive !== undefined) {
    state.shareLastActive = params.shareLastActive;
    const token = await state.ensureFreshAccessToken();
    await state.postgrest.rpcSetLastActiveSharing(token, params.shareLastActive).catch(() => {});
    state.realtime.setShareLastActive(session.user_id, params.shareLastActive);
  }

  let next = {
    ...session,
    notification_privacy: state.notificationPrivacy,
    notification_sound_enabled: state.notificationSoundEnabled,
    send_read_receipts: state.sendReadReceipts,
    show_typing_indicators: state.showTypingIndicators,
    generate_link_previews: state.generateLinkPreviews,
    share_last_active: state.shareLastActive,
  };
  if (params.idleLockMinutes !== undefined) {
    next.idle_lock_minutes = params.idleLockMinutes;
    next.last_active_at_ms = state.now();
  }
  if (params.conversationAlertModes !== undefined) {
    next.conversation_alert_modes = { ...params.conversationAlertModes };
  }
  if (params.archivedConversationIds !== undefined) {
    next.archived_conversation_ids = [...params.archivedConversationIds];
  }
  if (params.pinnedConversationIds !== undefined) {
    next.pinned_conversation_ids = [...params.pinnedConversationIds];
  }
  if (params.manuallyUnreadConversationIds !== undefined) {
    next.manually_unread_conversation_ids = [...params.manuallyUnreadConversationIds];
  }
  if (params.timedMutes !== undefined) {
    const tm: Record<string, number> = {};
    for (const [cid, dto] of Object.entries(params.timedMutes)) {
      const ms = Date.parse(dto.muted_until);
      if (Number.isFinite(ms)) tm[cid] = ms;
    }
    next.timed_mutes = tm;
  }
  state.session = next;
  await state.vault.saveSession(next);

  if (
    params.conversationAlertModes !== undefined ||
    params.archivedConversationIds !== undefined ||
    params.pinnedConversationIds !== undefined ||
    params.manuallyUnreadConversationIds !== undefined ||
    params.timedMutes !== undefined
  ) {
    const alertModes = (next.conversation_alert_modes ?? {}) as Record<
      string,
      ConversationAlertMode
    >;
    const mutedIds = Object.entries(alertModes)
      .filter(([, m]) => m === "muted")
      .map(([cid]) => cid);
    const timedMutes: Record<string, TimedMuteDto> = {};
    for (const [cid, untilMs] of Object.entries(next.timed_mutes ?? {})) {
      timedMutes[cid] = {
        muted_until: new Date(untilMs).toISOString(),
        previous_mode: "all",
      };
    }
    state.emit("preferences:conversation_organization_updated", {
      conversation_alert_modes: alertModes,
      muted_conversation_ids: mutedIds,
      timed_mutes: timedMutes,
      archived_conversation_ids: next.archived_conversation_ids,
      pinned_conversation_ids: next.pinned_conversation_ids,
      manually_unread_conversation_ids: next.manually_unread_conversation_ids,
    });
  }

  return state.preferencesDto();
}

export async function handleConversationQuickEmojiSet(
  state: WorkerState,
  params: { conversationId: string; emoji: string | null }
): Promise<EmojiPreferencesDto> {
  const { session } = state.requireUnlockedSession();
  await state.sync.recordQuickSendEmoji(params.conversationId, params.emoji);
  await state.reloadSyncFields();
  const dto: EmojiPreferencesDto = {
    quick_send_emojis: params.emoji ? { [params.conversationId]: params.emoji } : {},
    quick_reaction_emojis:
      session.quick_reaction_emojis.length > 0
        ? session.quick_reaction_emojis
        : DEFAULT_QUICK_REACTIONS,
  };
  state.emit("preferences:emoji_preferences_updated", dto);
  return dto;
}

export async function handleQuickReactionsSet(
  state: WorkerState,
  params: { emojis: string[] | null }
): Promise<EmojiPreferencesDto> {
  const { session } = state.requireUnlockedSession();
  const next = params.emojis && params.emojis.length > 0 ? params.emojis : DEFAULT_QUICK_REACTIONS;
  session.quick_reaction_emojis = next;
  await state.vault.saveSession(session);
  await state.sync.recordQuickReactionEmojis(next);
  await state.reloadSyncFields();
  const dto: EmojiPreferencesDto = {
    quick_send_emojis: {},
    quick_reaction_emojis: next,
  };
  state.emit("preferences:emoji_preferences_updated", dto);
  return dto;
}

export async function handlePushRegisterSubscription(
  state: WorkerState,
  params: {
    endpoint: string;
    p256dh: string;
    auth_secret: string;
    user_agent_label?: string | null;
  }
): Promise<void> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  await state.postgrest.upsertPushSubscription(token, {
    user_id: session.user_id,
    endpoint: params.endpoint,
    p256dh: params.p256dh,
    auth_secret: params.auth_secret,
    user_agent_label: params.user_agent_label ?? null,
  });
}

export async function handlePushUnregisterSubscription(
  state: WorkerState,
  params: { endpoint: string }
): Promise<void> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  await state.postgrest.deletePushSubscription(token, session.user_id, params.endpoint);
}

export async function handleBugReportSubmit(
  state: WorkerState,
  params: { title: string; description: string }
): Promise<BugReportSubmittedDto> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const submitted_at = await state.postgrest.submitBugReport(
    token,
    session.user_id,
    params.title,
    params.description,
    "pwa",
    "web"
  );
  return { submitted_at };
}

export function handleUpdateGetStatus(): UpdateStatusDto {
  return {
    phase: "up_to_date",
    current_version: "pwa",
    latest_version: null,
    release_notes: null,
    published_at: null,
    progress_percent: null,
    downloaded_bytes: null,
    total_bytes: null,
    error_code: null,
    error_message: null,
  };
}

export function handlePhoneDropStatus(): PhoneDropStatusDto {
  return {
    paired: false,
    channel_id: null,
    drop_base_url: null,
    created_at: null,
  };
}

export function handlePhoneDropUnsupported(): never {
  throw new WorkerError("UNSUPPORTED_ON_PWA", "Phone Drop pairing is desktop-only");
}

export function handlePhoneDropListItems(): PhoneDropItemDto[] {
  return [];
}

export function handlePhoneDropPairCreate(): PhoneDropPairCreatedDto {
  return handlePhoneDropUnsupported();
}
