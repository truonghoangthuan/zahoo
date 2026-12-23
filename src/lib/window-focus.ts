import type {
  ConversationAlertMode,
  SessionRestoreDto,
  TimedMuteDto,
  UserProfileDto,
} from "./types";

interface FocusTransitionResult {
  nextFocused: boolean;
  shouldResetSpoilers: boolean;
}

export function nextFocusTransition(
  wasFocused: boolean,
  nextFocused: boolean
): FocusTransitionResult {
  return {
    nextFocused,
    shouldResetSpoilers: wasFocused && !nextFocused,
  };
}

interface HydratedSessionSetters {
  setUser: (profile: UserProfileDto) => void;
  setContactNicknames: (nicknames: Record<string, string>) => void;
  setQuickSendEmojis: (emojis: Record<string, string>) => void;
  setQuickReactionEmojis: (emojis: string[]) => void;
  setBookmarkedMessageIds: (ids: Set<string>) => void;
  setArchivedConversationIds: (ids: string[]) => void;
  setPinnedConversationIds?: (ids: string[]) => void;
  setManuallyUnreadConversationIds?: (ids: string[]) => void;
  setTimedMutes: (mutes: Record<string, TimedMuteDto>) => void;
  hydrateAlertModes: (
    userId: string,
    backendModes: Record<string, ConversationAlertMode>,
    backendMuted: string[]
  ) => void;
}

export function applyHydratedSessionRestore(
  restored: SessionRestoreDto,
  setters: HydratedSessionSetters
): UserProfileDto | null {
  if (restored.status !== "unlocked" || !restored.profile) {
    return null;
  }
  const profile = restored.profile;
  setters.setUser(profile);
  setters.setContactNicknames(restored.contact_nicknames ?? {});
  setters.setQuickSendEmojis(restored.quick_send_emojis ?? {});
  setters.setQuickReactionEmojis(restored.quick_reaction_emojis ?? []);
  setters.setBookmarkedMessageIds(new Set(restored.bookmarked_message_ids ?? []));
  setters.setArchivedConversationIds(restored.archived_conversation_ids ?? []);
  if (restored.pinned_conversation_ids) {
    setters.setPinnedConversationIds?.(restored.pinned_conversation_ids);
  }
  if (restored.manually_unread_conversation_ids) {
    setters.setManuallyUnreadConversationIds?.(restored.manually_unread_conversation_ids);
  }
  setters.setTimedMutes(restored.timed_mutes ?? {});
  setters.hydrateAlertModes(
    profile.id,
    restored.conversation_alert_modes ?? {},
    restored.muted_conversation_ids ?? []
  );
  return profile;
}
