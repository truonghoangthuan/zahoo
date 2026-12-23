import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { tauriClient } from "../lib/tauri-client";
import {
  reconcileConversationAlertModes,
  reconcileMutedConversationIds,
  saveManuallyUnreadConversationIds,
  savePinnedConversationIds,
  type MessageNotificationToast,
} from "../lib/ui-polish";
import type {
  AvailabilityStatus,
  ContactDto,
  ContactRequestsOverviewDto,
  ConversationAlertMode,
  ConversationDto,
  DesktopPreferencesDto,
  PresenceInfoDto,
  SavedBookmarkDto,
  TimedMuteDto,
  TypingUserDto,
  UserProfileDto,
} from "../lib/types";

type Setter<T> = Dispatch<SetStateAction<T>>;

export type ActiveModal =
  | null
  | "profile"
  | "shortcuts"
  | "quick_switcher"
  | "group_create"
  | "group_manage"
  | "poll_create"
  | "phone_drop"
  | "whats_new"
  | "bug_report";

export interface NicknameTarget {
  userId: string;
  originalDisplayName: string;
  username: string;
}

interface UseSessionLifecycleOptions {
  userRef: MutableRefObject<UserProfileDto | null>;
  pendingOpenConversationIdRef: MutableRefObject<string | null>;
  handleSelectConversationRef: MutableRefObject<(conversationId: string) => void>;
  clearDrafts: () => void;
  setUser: Setter<UserProfileDto | null>;
  setSelectedConversationId: Setter<string | null>;
  setContacts: Setter<ContactDto[]>;
  setContactRequests: Setter<ContactRequestsOverviewDto>;
  setConversations: Setter<ConversationDto[]>;
  setConversationAlertModes: Setter<Record<string, ConversationAlertMode>>;
  setMutedConversationIds: Setter<string[]>;
  setLightboxMessageId: Setter<string | null>;
  setForwardingMessageIds: Setter<string[] | null>;
  setMessageToasts: Setter<MessageNotificationToast[]>;
  setOnlineUserIds: Setter<Set<string>>;
  setPresenceByUser: Setter<Record<string, PresenceInfoDto>>;
  setMyAvailability: Setter<AvailabilityStatus>;
  setMyStatusNote: Setter<string | null>;
  setMyStatusExpiresAt: Setter<string | null>;
  setSavedBookmarks: Setter<SavedBookmarkDto[]>;
  setBookmarkedMessageIds: Setter<Set<string>>;
  setArchivedConversationIds: Setter<string[]>;
  setPinnedConversationIds?: Setter<string[]>;
  setManuallyUnreadConversationIds?: Setter<string[]>;
  setTimedMutes: Setter<Record<string, TimedMuteDto>>;
  setContactNicknames: Setter<Record<string, string>>;
  setQuickSendEmojis: Setter<Record<string, string>>;
  setQuickReactionEmojis: Setter<string[]>;
  setNicknameTarget: Setter<NicknameTarget | null>;
  setTypingByConv: Setter<Record<string, TypingUserDto[]>>;
  setSearchOpen: Setter<boolean>;
  setSearchQuery: Setter<string>;
  setActiveModal: Setter<ActiveModal>;
  setDesktopPreferences: Setter<DesktopPreferencesDto>;
  setSpoilerResetVersion: Setter<number>;
}

export function useSessionLifecycle({
  userRef,
  pendingOpenConversationIdRef,
  handleSelectConversationRef,
  clearDrafts,
  setUser, setSelectedConversationId, setContacts, setContactRequests, setConversations, setConversationAlertModes, setMutedConversationIds, setLightboxMessageId, setForwardingMessageIds, setMessageToasts, setOnlineUserIds, setPresenceByUser, setMyAvailability, setMyStatusNote, setMyStatusExpiresAt, setSavedBookmarks, setBookmarkedMessageIds, setArchivedConversationIds, setPinnedConversationIds, setManuallyUnreadConversationIds, setTimedMutes, setContactNicknames, setQuickSendEmojis, setQuickReactionEmojis, setNicknameTarget, setTypingByConv, setSearchOpen, setSearchQuery, setActiveModal, setDesktopPreferences, setSpoilerResetVersion,
}: UseSessionLifecycleOptions) {
  const [lockedSession, setLockedSession] = useState<{
    username: string;
    displayName: string;
  } | null>(null);
  const [booting, setBooting] = useState(true);

  const resetOnLogoutRef = useRef<() => void>(() => {});

  const purgeSessionUiState = useCallback(() => {
    resetOnLogoutRef.current();
    setLockedSession(null);
    pendingOpenConversationIdRef.current = null;
    setUser(null);
    setSelectedConversationId(null);
    setContacts([]);
    setContactRequests({ incoming: [], outgoing: [], blocked: [] });
    setConversations([]);
    setConversationAlertModes({});
    setMutedConversationIds([]);
    setLightboxMessageId(null);
    setForwardingMessageIds(null);
    clearDrafts();
    setMessageToasts([]);
    setOnlineUserIds(new Set());
    setPresenceByUser({});
    setMyAvailability("available");
    setMyStatusNote(null);
    setMyStatusExpiresAt(null);
    setSavedBookmarks([]);
    setBookmarkedMessageIds(new Set());
    setArchivedConversationIds([]);
    setPinnedConversationIds?.([]);
    setManuallyUnreadConversationIds?.([]);
    setTimedMutes({});
    setContactNicknames({});
    setQuickSendEmojis({});
    setQuickReactionEmojis([]);
    setNicknameTarget(null);
    setTypingByConv({});
    setSearchOpen(false);
    setSearchQuery("");
    setActiveModal(null);
  }, [clearDrafts]);

  const handleSignOut = useCallback(async () => {
    await tauriClient.realtimeSetActiveConversation(null).catch(() => {});
    await tauriClient.authLogout();
    purgeSessionUiState();
  }, [purgeSessionUiState]);

  const handleLockSession = useCallback(async () => {
    if (!userRef.current) return;
    try {
      const dto = await tauriClient.authLockSession();
      setSpoilerResetVersion((v) => v + 1);
      purgeSessionUiState();
      if (dto.status === "unauthenticated") {
        setLockedSession(null);
      } else {
        setLockedSession({
          username: dto.locked_username || userRef.current.username,
          displayName: dto.locked_display_name || userRef.current.display_name,
        });
      }
    } catch {
      // Ignore if already locked/unauthenticated
    }
  }, [purgeSessionUiState]);

  const hydrateAlertModes = useCallback(
    (
      userId: string,
      rustModes: Record<string, ConversationAlertMode>,
      rustMutedIds: string[]
    ) => {
      const { alertModes, needsRustSync: modesNeedSync } =
        reconcileConversationAlertModes(userId, rustModes);
      const { mutedIds, needsRustSync: mutedNeedSync } =
        reconcileMutedConversationIds(userId, rustMutedIds);
      setConversationAlertModes(alertModes);
      setMutedConversationIds(mutedIds);
      if (modesNeedSync || mutedNeedSync) {
        void tauriClient
          .preferencesUpdate({
            conversationAlertModes: alertModes,
            mutedConversationIds: mutedIds,
          })
          .catch(() => {});
      }
    },
    []
  );

  const handleUnlockSession = useCallback(
    async (password: string) => {
      const dto = await tauriClient.authUnlockSession(password);
      if (dto.status === "unlocked" && dto.profile) {
        setMyAvailability(dto.my_availability ?? "available");
        setMyStatusNote(dto.my_status_note ?? null);
        setMyStatusExpiresAt(dto.my_status_expires_at ?? null);
        setBookmarkedMessageIds(new Set(dto.bookmarked_message_ids ?? []));
        setArchivedConversationIds(dto.archived_conversation_ids ?? []);
        if (dto.pinned_conversation_ids) {
          savePinnedConversationIds(dto.profile.id, dto.pinned_conversation_ids);
          setPinnedConversationIds?.(dto.pinned_conversation_ids);
        }
        if (dto.manually_unread_conversation_ids) {
          saveManuallyUnreadConversationIds(dto.profile.id, dto.manually_unread_conversation_ids);
          setManuallyUnreadConversationIds?.(dto.manually_unread_conversation_ids);
        }
        setTimedMutes(dto.timed_mutes ?? {});
        setContactNicknames(dto.contact_nicknames ?? {});
        setQuickSendEmojis(dto.quick_send_emojis ?? {});
        setQuickReactionEmojis(dto.quick_reaction_emojis ?? []);
        void tauriClient
          .bookmarkList()
          .then(setSavedBookmarks)
          .catch(() => {});
        const pendingCid = pendingOpenConversationIdRef.current;
        pendingOpenConversationIdRef.current = null;
        setLockedSession(null);
        setUser(dto.profile);
        hydrateAlertModes(
          dto.profile.id,
          dto.conversation_alert_modes ?? {},
          dto.muted_conversation_ids
        );
        if (pendingCid) {
          handleSelectConversationRef.current(pendingCid);
        }
      }
    },
    [hydrateAlertModes]
  );

  useEffect(() => {
    tauriClient
      .preferencesGet()
      .then(setDesktopPreferences)
      .catch(() => {});
    tauriClient
      .authRestoreSession()
      .then((restored) => {
        if (!restored) return;
        if (restored.status === "locked") {
          setLockedSession({
            username: restored.locked_username || "",
            displayName: restored.locked_display_name || "Locked User",
          });
        } else if (restored.status === "unlocked" && restored.profile) {
          setUser(restored.profile);
          setMyAvailability(restored.my_availability ?? "available");
          setMyStatusNote(restored.my_status_note ?? null);
          setMyStatusExpiresAt(restored.my_status_expires_at ?? null);
          setBookmarkedMessageIds(new Set(restored.bookmarked_message_ids ?? []));
          setArchivedConversationIds(restored.archived_conversation_ids ?? []);
          if (restored.pinned_conversation_ids) {
            savePinnedConversationIds(restored.profile.id, restored.pinned_conversation_ids);
            setPinnedConversationIds?.(restored.pinned_conversation_ids);
          }
          if (restored.manually_unread_conversation_ids) {
            saveManuallyUnreadConversationIds(
              restored.profile.id,
              restored.manually_unread_conversation_ids
            );
            setManuallyUnreadConversationIds?.(restored.manually_unread_conversation_ids);
          }
          setTimedMutes(restored.timed_mutes ?? {});
          setContactNicknames(restored.contact_nicknames ?? {});
          setQuickSendEmojis(restored.quick_send_emojis ?? {});
          setQuickReactionEmojis(restored.quick_reaction_emojis ?? []);
          void tauriClient
            .bookmarkList()
            .then(setSavedBookmarks)
            .catch(() => {});
          hydrateAlertModes(
            restored.profile.id,
            restored.conversation_alert_modes ?? {},
            restored.muted_conversation_ids
          );
        }
      })
      .catch(() => {})
      .finally(() => setBooting(false));
  }, []);

  useEffect(() => {
    let active = true;
    const unlisten = tauriClient
      .onSessionLocked((dto) => {
        if (!active) return;
        setSpoilerResetVersion((v) => v + 1);
        purgeSessionUiState();
        if (dto.status === "unauthenticated") {
          setLockedSession(null);
        } else {
          setLockedSession({
            username: dto.locked_username || "",
            displayName: dto.locked_display_name || "Locked User",
          });
        }
      })
      .catch(() => null);
    return () => {
      active = false;
      unlisten.then((fn) => fn?.());
    };
  }, [purgeSessionUiState]);

  return {
    lockedSession,
    setLockedSession,
    booting,
    resetOnLogoutRef,
    purgeSessionUiState,
    handleSignOut,
    handleLockSession,
    hydrateAlertModes,
    handleUnlockSession,
  };
}
