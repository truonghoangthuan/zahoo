import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Loader2, Wifi, WifiOff, X } from "lucide-react";
import appIcon from "./assets/app-icon.png";
import { AppShell, NARROW_LAYOUT_BREAKPOINT_PX } from "./components/layout/AppShell";
import { Sidebar, type SidebarTab } from "./components/layout/Sidebar";
import { Titlebar } from "./components/layout/Titlebar";
import { UserStatusDock } from "./components/layout/UserStatusDock";
import { ChatHeader } from "./components/chat/ChatHeader";
import { PinnedMessageBanner } from "./components/chat/PinnedMessageBanner";
import { MessageTimeline } from "./components/chat/MessageTimeline";
import { ConversationTypingIndicator } from "./components/chat/TypingIndicator";
import { MessageComposer } from "./components/chat/MessageComposer";
import { PhoneDropConversationView } from "./components/chat/PhoneDropConversationView";
import {
  buildPhoneDropSidebarPreview,
  countUnreadPhoneDropItems,
  filterActivePhoneDropItems,
  getPhoneDropLastReadAt,
  isNewerIsoTimestamp,
  setPhoneDropLastReadAt,
} from "./lib/phone-drop";
import { PHONE_DROP_CONVERSATION_ID, type PhoneDropItemDto } from "./lib/types";
import { playNotificationChime } from "./lib/sound";
import { applyHydratedSessionRestore } from "./lib/window-focus";

const MessageToastStack = lazy(() =>
  import("./components/chat/MessageToastStack").then((m) => ({
    default: m.MessageToastStack,
  }))
);
const VaultInspector = lazy(() =>
  import("./components/chat/VaultInspector").then((m) => ({ default: m.VaultInspector }))
);
const MessageSearchBar = lazy(() =>
  import("./components/chat/MessageSearchBar").then((m) => ({ default: m.MessageSearchBar }))
);
const AuthScreen = lazy(() =>
  import("./components/modals/AuthScreen").then((m) => ({ default: m.AuthScreen }))
);
const LockScreen = lazy(() =>
  import("./components/modals/LockScreen").then((m) => ({ default: m.LockScreen }))
);
import { extractErrorCode, isPwaClient, zahooClient } from "./lib/client";
import { useViewportMode } from "./components/mobile/useViewportMode";
import { MobileTabBar, type MobileTab } from "./components/mobile/MobileTabBar";
import { MobileMeView } from "./components/mobile/MobileMeView";
import { PwaBanners } from "./components/mobile/PwaBanners";
import { UserProfileCard, type ProfilePreviewTarget } from "./components/common/UserProfileCard";
import { useDrafts } from "./hooks/useDrafts";
import { useConversationMessages } from "./hooks/useConversationMessages";
import { useRealtimeEvents } from "./hooks/useRealtimeEvents";
import { useSessionLifecycle, type ActiveModal, type NicknameTarget } from "./hooks/useSessionLifecycle";
import { useWindowFocusShield } from "./hooks/useWindowFocusShield";
import {
  clearTypingForConversation,
  reconcileLastActiveSnapshot,
  resetPresenceAndTyping,
  resolveEffectiveLastActive,
  setLastActiveSnapshot,
  setPresenceSnapshot,
  setTypingForConversation,
} from "./hooks/usePresenceAndTypingStore";
import { WorkspaceModals } from "./components/modals/WorkspaceModals";
import { mergeConversationUpdate } from "./lib/conversations";
import { resolveQuickSendEmoji } from "./lib/reactions";
import {
  computeDocumentTitle,
  formatOfflineDuration,
  getAdjacentConversationId,
  getConversationSwitchDirection,
  getNextUnreadConversationId,
  getUnreadConversationJumpDirection,
  getUnreadForDisplayConversationIds,
  loadManuallyUnreadConversationIds,
  loadMutedConversationIds,
  loadPinnedConversationIds,
  saveConversationAlertModes,
  saveManuallyUnreadConversationIds,
  saveMutedConversationIds,
  savePinnedConversationIds,
  loadThemePreference,
  saveThemePreference,
  loadClockFormatPreference,
  saveClockFormatPreference,
  loadComposerSendShortcutPreference,
  saveComposerSendShortcutPreference,
  type ComposerSendShortcut,
  shouldOpenConversationSearch,
  shouldOpenQuickSwitcher,
  shouldOpenShortcutsHelp,
  shouldFocusConversationFilter,
  sortConversationsForSidebar,
  togglePinnedConversationId,
  sumUnreadExcludingMuted,
  toggleManuallyUnreadConversationId,
  toggleMutedConversationId,
  dismissMessageToast,
  loadAppZoomPreference,
  saveAppZoomPreference,
  stepAppZoomLevel,
  resolveAppZoomShortcutAction,
  DEFAULT_APP_ZOOM,
  applyMessageUpsertToConversations,
  clearAllAttentionIds,
  getConversationTitle,
  removeAttentionMessageId,
} from "./lib/ui-polish";
import {
  applyAccentColor,
  hadPriorInstallState,
  loadAccentColorPreference,
  loadLastSeenVersion,
  loadSidebarCollapsed,
  loadVaultInspectorOpen,
  saveAccentColorPreference,
  saveLastSeenVersion,
  saveSidebarCollapsed,
  saveVaultInspectorOpen,
  shouldAutoShowWhatsNew,
  type AccentColorId,
} from "./lib/preferences";
import {
  getLatestReleaseNotes,
  getReleaseNotesForVersion,
} from "./lib/changelog";
import changelogRaw from "../CHANGELOG.md?raw";
import type {
  AvailabilityStatus,
  ContactDto,
  ContactRequestsOverviewDto,
  ConversationAlertMode,
  ConversationDto,
  DesktopPreferencesDto,
  MessageDto,
  NotificationPrivacyMode,
  SavedBookmarkDto,
  SharedMediaItemDto,
  TaskbarBadgeStyle,
  TimedMuteDto,
  UpdateStatusDto,
  UserProfileDto,
} from "./lib/types";
import {
  buildConversationMediaGallery,
  type MessageNotificationToast,
  pruneExpiredMessageUiState,
  reconcileLightboxAfterRemoval,
} from "./lib/ui-polish";

const NOOP_SETTER = () => {};

const INITIAL_UPDATE_STATUS: UpdateStatusDto = {
  phase: "idle",
  current_version: __APP_VERSION__,
  latest_version: null,
  release_notes: null,
  published_at: null,
  progress_percent: null,
  downloaded_bytes: null,
  total_bytes: null,
  error_code: null,
  error_message: null,
};

export function App() {
  const [user, setUser] = useState<UserProfileDto | null>(null);
  const [darkMode, setDarkMode] = useState<boolean>(() =>
    loadThemePreference(
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)").matches
        : true
    )
  );
  const [use24Hour, setUse24Hour] = useState<boolean>(
    () => loadClockFormatPreference() === "24h"
  );
  const [composerSendShortcut, setComposerSendShortcut] = useState<ComposerSendShortcut>(
    () => loadComposerSendShortcutPreference()
  );
  // App-wide text size preference (`Ctrl`/`Cmd` + `=`/`-`/`0`, or the
  // Profile Settings control), expressed as a percentage applied to the
  // document root's font size so every rem-based Tailwind text/spacing
  // utility across the whole app scales together.
  const [appZoom, setAppZoom] = useState<number>(() => loadAppZoomPreference());
  const [accentColor, setAccentColor] = useState<AccentColorId>(() =>
    loadAccentColorPreference()
  );
  const currentReleaseNotes = useMemo(
    () => getReleaseNotesForVersion(changelogRaw, __APP_VERSION__),
    []
  );
  const manualReleaseNotes = useMemo(
    () => currentReleaseNotes ?? getLatestReleaseNotes(changelogRaw),
    [currentReleaseNotes]
  );
  const whatsNewCheckedRef = useRef(false);
  const [contacts, setContacts] = useState<ContactDto[]>([]);
  const [contactRequests, setContactRequests] = useState<ContactRequestsOverviewDto>({
    incoming: [],
    outgoing: [],
    blocked: [],
  });
  const [conversations, setConversations] = useState<ConversationDto[]>([]);
  const [selectedConversationId, setSelectedConversationId] = useState<
    string | null
  >(null);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() =>
    loadVaultInspectorOpen()
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    loadSidebarCollapsed()
  );
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>("conversations");
  const [mobileTab, setMobileTab] = useState<MobileTab>("chats");
  const { isMobilePwa, visualViewportHeight } = useViewportMode();
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const { drafts, getDraft, flushDraft, clearDrafts } = useDrafts();
  const [activeModal, setActiveModal] = useState<ActiveModal>(null);
  const [phoneDropStatus, setPhoneDropStatus] = useState<{
    paired: boolean;
    channel_id: string | null;
    drop_base_url: string | null;
    created_at: string | null;
  }>({
    paired: false,
    channel_id: null,
    drop_base_url: null,
    created_at: null,
  });
  const [phoneDropItems, setPhoneDropItems] = useState<PhoneDropItemDto[]>([]);
  const [phoneDropLastReadAt, setPhoneDropLastReadAtState] = useState<string | null>(null);
  const [forwardingMessageIds, setForwardingMessageIds] = useState<string[] | null>(null);
  const [lightboxMessageId, setLightboxMessageId] = useState<string | null>(null);
  const [hydratedSharedMedia, setHydratedSharedMedia] = useState<SharedMediaItemDto[]>([]);
  const lastLightboxIndexRef = useRef<number>(0);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatusDto>(
    INITIAL_UPDATE_STATUS
  );
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [reconnectNotice, setReconnectNotice] = useState<string | null>(null);
  const [mutedConversationIds, setMutedConversationIds] = useState<string[]>([]);
  const [conversationAlertModes, setConversationAlertModes] = useState<
    Record<string, ConversationAlertMode>
  >({});
  const [pinnedConversationIds, setPinnedConversationIds] = useState<string[]>([]);
  const [desktopPreferences, setDesktopPreferences] = useState<DesktopPreferencesDto>({
    notification_privacy: "sealed",
    close_to_tray: true,
    lock_on_windows_lock: true,
    idle_lock_minutes: 15,
    notification_sound_enabled: true,
    launch_at_startup: false,
    send_read_receipts: true,
    show_typing_indicators: true,
    taskbar_badge_style: "count",
  });
  const [manuallyUnreadConversationIds, setManuallyUnreadConversationIds] = useState<string[]>(
    []
  );
  const [messageToasts, setMessageToasts] = useState<MessageNotificationToast[]>([]);
  const [myAvailability, setMyAvailability] = useState<AvailabilityStatus>("available");
  const [myStatusNote, setMyStatusNote] = useState<string | null>(null);
  const [myStatusExpiresAt, setMyStatusExpiresAt] = useState<string | null>(null);
  const [savedBookmarks, setSavedBookmarks] = useState<SavedBookmarkDto[]>([]);
  const [bookmarkedMessageIds, setBookmarkedMessageIds] = useState<Set<string>>(() => new Set());
  const [archivedConversationIds, setArchivedConversationIds] = useState<string[]>([]);
  const [timedMutes, setTimedMutes] = useState<Record<string, TimedMuteDto>>({});
  const [contactNicknames, setContactNicknames] = useState<Record<string, string>>({});
  const [quickSendEmojis, setQuickSendEmojis] = useState<Record<string, string>>({});
  const [quickReactionEmojis, setQuickReactionEmojis] = useState<string[]>([]);
  const [nicknameTarget, setNicknameTarget] = useState<NicknameTarget | null>(null);
  const [profilePreview, setProfilePreview] = useState<{
    user: ProfilePreviewTarget;
    anchorRect: {
      top: number;
      right: number;
      bottom: number;
      left: number;
      width: number;
      height: number;
    };
  } | null>(null);
  const myAvailabilityRef = useRef<AvailabilityStatus>(myAvailability);
  myAvailabilityRef.current = myAvailability;
  // Refs (not state) so the `onMessageUpsert` realtime handler below always
  // reads the latest value without needing `conversations`/
  // `mutedConversationIds` in its effect's dependency array — adding them
  // there would tear down and re-subscribe every realtime listener on
  // every single incoming message (since `conversations` changes on each
  // one via `refreshContactsAndConversations`), which is unnecessary churn
  // for a value this handler only ever reads, never reacts to directly.
  const conversationsRef = useRef<ConversationDto[]>(conversations);
  const mutedConversationIdsRef = useRef<string[]>(mutedConversationIds);
  const conversationAlertModesRef = useRef<Record<string, ConversationAlertMode>>(conversationAlertModes);
  const notificationSoundEnabledRef = useRef<boolean>(desktopPreferences.notification_sound_enabled);
  const { isWindowFocused, isWindowFocusedRef, spoilerResetVersion, setSpoilerResetVersion } =
    useWindowFocusShield({ setUser, setProfilePreview });
  const contactNicknamesRef = useRef<Record<string, string>>(contactNicknames);
  contactNicknamesRef.current = contactNicknames;
  const pinnedConversationIdsRef = useRef<string[]>(pinnedConversationIds);
  const archivedConversationIdsRef = useRef<string[]>(archivedConversationIds);
  const timedMutesRef = useRef<Record<string, TimedMuteDto>>(timedMutes);
  const userRef = useRef<UserProfileDto | null>(user);
  const sessionEpochRef = useRef(0);
  const prevUserIdRef = useRef<string | null>(user?.id ?? null);
  if (prevUserIdRef.current !== (user?.id ?? null)) {
    prevUserIdRef.current = user?.id ?? null;
    sessionEpochRef.current += 1;
  }
  const selectedConversationIdRef = useRef<string | null>(selectedConversationId);
  const manuallyUnreadConversationIdsRef = useRef<string[]>(manuallyUnreadConversationIds);
  const pendingOpenConversationIdRef = useRef<string | null>(null);
  const handleSelectConversationRef = useRef<(conversationId: string) => void>(() => {});
  userRef.current = user;
  selectedConversationIdRef.current = selectedConversationId;
  mutedConversationIdsRef.current = mutedConversationIds;
  conversationAlertModesRef.current = conversationAlertModes;
  notificationSoundEnabledRef.current = desktopPreferences.notification_sound_enabled;
  pinnedConversationIdsRef.current = pinnedConversationIds;
  archivedConversationIdsRef.current = archivedConversationIds;
  timedMutesRef.current = timedMutes;
  manuallyUnreadConversationIdsRef.current = manuallyUnreadConversationIds;

  const handleCheckUpdate = useCallback(() => {
    setUpdateBannerDismissed(false);
    zahooClient
      .updateCheck(false)
      .then(setUpdateStatus)
      .catch(() => {});
  }, []);

  const handleInstallUpdate = useCallback(() => {
    zahooClient
      .updateInstall()
      .then(setUpdateStatus)
      .catch(() => {});
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", darkMode);
    saveThemePreference(darkMode);
  }, [darkMode]);

  useEffect(() => {
    applyAccentColor(accentColor);
    saveAccentColorPreference(accentColor);
  }, [accentColor]);

  useEffect(() => {
    if (!user || whatsNewCheckedRef.current) return;
    const lastSeen = loadLastSeenVersion();
    const shouldShow = shouldAutoShowWhatsNew({
      currentVersion: __APP_VERSION__,
      lastSeenVersion: lastSeen,
      hadPriorInstall: hadPriorInstallState(),
      hasReleaseNotes: currentReleaseNotes !== null,
    });
    if (shouldShow) {
      if (activeModal !== null) return;
      whatsNewCheckedRef.current = true;
      setActiveModal("whats_new");
    } else {
      whatsNewCheckedRef.current = true;
      if (lastSeen !== __APP_VERSION__) {
        saveLastSeenVersion(__APP_VERSION__);
      }
    }
  }, [user, currentReleaseNotes, activeModal, setActiveModal]);

  useEffect(() => {
    saveClockFormatPreference(use24Hour ? "24h" : "12h");
  }, [use24Hour]);

  useEffect(() => {
    saveComposerSendShortcutPreference(composerSendShortcut);
  }, [composerSendShortcut]);

  useEffect(() => {
    document.documentElement.style.fontSize = `${appZoom}%`;
    saveAppZoomPreference(appZoom);
  }, [appZoom]);

  // Reload the muted-conversation set whenever the signed-in user changes
  // (login, logout, or switching accounts without restarting the app), so
  // one user's muted chats never bleed into another's unread badges/title.
  useEffect(() => {
    setMutedConversationIds(user ? loadMutedConversationIds(user.id) : []);
    setPinnedConversationIds(user ? loadPinnedConversationIds(user.id) : []);
  }, [user?.id]);

  const handleTogglePinnedConversation = useCallback(
    (conversationId: string) => {
      if (!user) return;
      setPinnedConversationIds((prev) => {
        const next = togglePinnedConversationId(prev, conversationId);
        savePinnedConversationIds(user.id, next);
        void zahooClient.preferencesUpdate({ pinnedConversationIds: next }).catch(() => {});
        return next;
      });
    },
    [user]
  );

  // Same per-user reload for the manually-marked-unread set (issue #86) —
  // a purely client-side "come back to this later" flag, separate from
  // muting/pinning, that otherwise shouldn't survive a switch to a
  // different signed-in account on this machine.
  useEffect(() => {
    setManuallyUnreadConversationIds(user ? loadManuallyUnreadConversationIds(user.id) : []);
  }, [user?.id]);

  useEffect(() => {
    setSidebarTab("conversations");
    setMobileTab("chats");
  }, [user?.id]);

  // Parse deep-link /?conversation=<uuid> on mount in PWA mode.
  useEffect(() => {
    if (!isPwaClient || typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const convId = params.get("conversation");
    if (convId && /^[0-9a-f-]{36}$/i.test(convId)) {
      pendingOpenConversationIdRef.current = convId;
      window.history.replaceState(null, "", "/");
    }
  }, []);

  // Sync unread count to app badge in PWA mode.
  useEffect(() => {
    if (!isPwaClient || typeof navigator === "undefined") return;
    const nav = navigator as Navigator & {
      setAppBadge?: (count?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    const totalUnread = sumUnreadExcludingMuted(conversations, mutedConversationIds);
    if (totalUnread > 0 && typeof nav.setAppBadge === "function") {
      void nav.setAppBadge(totalUnread).catch(() => {});
    } else if (totalUnread === 0 && typeof nav.clearAppBadge === "function") {
      void nav.clearAppBadge().catch(() => {});
    }
  }, [conversations, mutedConversationIds]);

  // Handle Android back / iOS swipe-back while viewing a conversation on mobile PWA.
  useEffect(() => {
    if (!isMobilePwa || typeof window === "undefined") return;
    const onPopState = () => {
      if (selectedConversationIdRef.current !== null) {
        setSelectedConversationId(null);
        setInspectorOpen(false);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [isMobilePwa]);

  useEffect(() => {
    setMobileTab(sidebarTab === "conversations" ? "chats" : sidebarTab);
  }, [sidebarTab]);

  const handleMobileTabChange = useCallback((tab: MobileTab) => {
    setMobileTab(tab);
    if (tab === "chats") setSidebarTab("conversations");
    else if (tab === "contacts") setSidebarTab("contacts");
    else if (tab === "saved") setSidebarTab("saved");
  }, []);

  const handleMobileBack = useCallback(() => {
    setSelectedConversationId(null);
    setInspectorOpen(false);
    if (
      typeof window !== "undefined" &&
      (window.history.state as { zahooConvId?: string } | null)?.zahooConvId
    ) {
      window.history.back();
    }
  }, []);

  const handleSetConversationAlertMode = useCallback(
    (conversationId: string, mode: ConversationAlertMode) => {
      if (!user) return;
      const nextModes = { ...conversationAlertModesRef.current, [conversationId]: mode };
      const nextMuted = Object.entries(nextModes)
        .filter(([, m]) => m === "muted")
        .map(([id]) => id);
      conversationAlertModesRef.current = nextModes;
      mutedConversationIdsRef.current = nextMuted;
      setConversationAlertModes(nextModes);
      setMutedConversationIds(nextMuted);
      saveMutedConversationIds(user.id, nextMuted);
      saveConversationAlertModes(user.id, nextModes);
      void zahooClient
        .preferencesUpdate({ conversationAlertModes: nextModes })
        .catch(() => {});
    },
    [user]
  );

  const handleToggleMutedConversation = useCallback(
    (conversationId: string) => {
      if (!user) return;
      const next = toggleMutedConversationId(mutedConversationIdsRef.current, conversationId);
      const nowMuted = next.includes(conversationId);
      const nextModes: Record<string, ConversationAlertMode> = {
        ...conversationAlertModesRef.current,
        [conversationId]: nowMuted ? "muted" : "all",
      };
      mutedConversationIdsRef.current = next;
      conversationAlertModesRef.current = nextModes;
      setMutedConversationIds(next);
      setConversationAlertModes(nextModes);
      saveMutedConversationIds(user.id, next);
      saveConversationAlertModes(user.id, nextModes);
      void zahooClient
        .preferencesUpdate({ mutedConversationIds: next, conversationAlertModes: nextModes })
        .catch(() => {});
    },
    [user]
  );

  const {
    lockedSession,
    booting,
    resetOnLogoutRef,
    handleSignOut,
    handleLockSession,
    hydrateAlertModes,
    handleUnlockSession,
  } = useSessionLifecycle({
    userRef,
    pendingOpenConversationIdRef,
    handleSelectConversationRef,
    clearDrafts,
    setUser,
    setSelectedConversationId,
    setContacts,
    setContactRequests,
    setConversations,
    setConversationAlertModes,
    setMutedConversationIds,
    setLightboxMessageId,
    setForwardingMessageIds,
    setMessageToasts,
    setOnlineUserIds: NOOP_SETTER,
    setPresenceByUser: NOOP_SETTER,
    setMyAvailability,
    setMyStatusNote,
    setMyStatusExpiresAt,
    setSavedBookmarks,
    setBookmarkedMessageIds,
    setArchivedConversationIds,
    setPinnedConversationIds,
    setManuallyUnreadConversationIds,
    setTimedMutes,
    setContactNicknames,
    setQuickSendEmojis,
    setQuickReactionEmojis,
    setNicknameTarget,
    setTypingByConv: NOOP_SETTER,
    setSearchOpen,
    setSearchQuery,
    setActiveModal,
    setDesktopPreferences,
    setSpoilerResetVersion,
  });

  const handleUpdateDesktopPreferences = useCallback(
    async (patch: {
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
    }) => {
      const updated = await zahooClient.preferencesUpdate(patch);
      setDesktopPreferences(updated);
    },
    []
  );

  const handleToggleManuallyUnreadConversation = useCallback(
    (conversationId: string) => {
      if (!user) return;
      setManuallyUnreadConversationIds((prev) => {
        const next = toggleManuallyUnreadConversationId(prev, conversationId);
        saveManuallyUnreadConversationIds(user.id, next);
        void zahooClient
          .preferencesUpdate({ manuallyUnreadConversationIds: next })
          .catch(() => {});
        return next;
      });
    },
    [user]
  );

  // Opening a conversation clears any manual "mark as unread" flag on it
  // (issue #86) — mirrors Gmail/Outlook, where actually reading a thread
  // again undoes a manual unread mark the same way it would a real one.
  const handleSelectConversation = useCallback(
    (conversationId: string) => {
      setSelectedConversationId(conversationId);
      if (isMobilePwa && typeof window !== "undefined") {
        const curState = window.history.state as { zahooConvId?: string } | null;
        if (curState?.zahooConvId !== conversationId) {
          window.history.pushState({ zahooConvId: conversationId }, "", "");
        }
      }
      if (typeof window !== "undefined" && window.innerWidth < NARROW_LAYOUT_BREAKPOINT_PX) {
        setSidebarCollapsed(true);
      }
      if (!user) return;
      setManuallyUnreadConversationIds((prev) => {
        if (!prev.includes(conversationId)) return prev;
        const next = prev.filter((id) => id !== conversationId);
        saveManuallyUnreadConversationIds(user.id, next);
        void zahooClient
          .preferencesUpdate({ manuallyUnreadConversationIds: next })
          .catch(() => {});
        return next;
      });
    },
    [user, isMobilePwa]
  );
  handleSelectConversationRef.current = handleSelectConversation;

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  // Mirror the total unread message count into the window/document title
  // (e.g. "(3) Zahoo") so there's a way to tell at a glance whether anything
  // new has arrived while minimized, behind other windows, or just not
  // focused — matching the Slack/Discord/Gmail convention (issue #42).
  // Muted conversations (see `mutedConversationIds`) are excluded from the
  // count, same as the nav-rail's `totalUnread` below, so a muted chat
  // never puts a number back in front of the app the viewer just silenced.
  // Computed directly from `conversations` rather than reusing the
  // render-scoped `totalUnread` further down, since this effect must run
  // unconditionally (reverting the title to plain "Zahoo" once
  // conversations are cleared on logout, before the authenticated view's
  // early return would even compute that render-scoped value).
  useEffect(() => {
    const totalUnreadForTitle = sumUnreadExcludingMuted(conversations, mutedConversationIds);
    document.title = computeDocumentTitle("Zahoo", totalUnreadForTitle);
  }, [conversations, mutedConversationIds]);

  useEffect(() => {
    setSpoilerResetVersion((v) => v + 1);
    setProfilePreview(null);
  }, [selectedConversationId]);

  const handleAvatarClick = useCallback(
    (target: ProfilePreviewTarget, rect: DOMRect) => {
      if (!user || target.userId === user.id) return;
      setProfilePreview((prev) =>
        prev?.user.userId === target.userId
          ? null
          : {
              user: target,
              anchorRect: {
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
                left: rect.left,
                width: rect.width,
                height: rect.height,
              },
            }
      );
    },
    [user]
  );

  // Surface OS-level network connectivity loss/recovery (issue #46): the
  // app otherwise gives no feedback when `navigator.onLine` goes false, so
  // sends and realtime updates would silently stop working with no
  // explanation. `offlineSince` is a plain local timestamp (not state) since
  // it only feeds the one-shot duration calculation on reconnect and
  // shouldn't itself trigger a re-render.
  useEffect(() => {
    let offlineSince: number | null =
      typeof navigator !== "undefined" && !navigator.onLine ? Date.now() : null;

    const handleOffline = () => {
      offlineSince = Date.now();
      setIsOnline(false);
      setReconnectNotice(null);
    };
    const handleOnline = () => {
      setIsOnline(true);
      if (offlineSince !== null) {
        setReconnectNotice(formatOfflineDuration(Date.now() - offlineSince));
        offlineSince = null;
      }
      void zahooClient.outboxFlush().catch(() => {});
    };

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  // Auto-dismiss the "Back online" confirmation a few seconds after it
  // appears, same convention as other transient confirmations in the app.
  useEffect(() => {
    if (reconnectNotice === null) return;
    const timer = setTimeout(() => setReconnectNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [reconnectNotice]);

  // Open the keyboard shortcuts help modal on the conventional `?` key
  // (Slack/Discord/Linear), unless the user is actively typing in an
  // editable field — see `shouldOpenShortcutsHelp` (issue #48). Also open
  // the in-conversation search bar on Ctrl+F / Cmd+F — the browser/Slack/
  // Discord "find" convention — as an alternative to the header's search
  // icon, overriding the browser's own native find-in-page since there's
  // nothing for it to search within a desktop webview shell. And focus the
  // sidebar's conversation filter box on a bare `/` press, the Slack/
  // Linear/GitHub "jump to search" convention (issue #78).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const active = document.activeElement as HTMLElement | null;
      const zoomAction = resolveAppZoomShortcutAction(e.key, e.ctrlKey || e.metaKey);
      if (zoomAction) {
        e.preventDefault();
        if (zoomAction === "reset") setAppZoom(DEFAULT_APP_ZOOM);
        else setAppZoom((z) => stepAppZoomLevel(z, zoomAction === "zoom_in" ? 1 : -1));
        return;
      }
      if (
        shouldOpenShortcutsHelp(
          e.key,
          active?.tagName ?? null,
          active?.isContentEditable ?? false
        )
      ) {
        setActiveModal("shortcuts");
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l" && userRef.current) {
        e.preventDefault();
        void handleLockSession();
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        (e.key === "\\" || e.code === "Backslash") &&
        userRef.current
      ) {
        e.preventDefault();
        setSidebarCollapsed((prev) => {
          const next = !prev;
          saveSidebarCollapsed(next);
          return next;
        });
        return;
      }
      if (shouldOpenConversationSearch(e.key, e.ctrlKey || e.metaKey) && selectedConversationIdRef.current) {
        e.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (shouldOpenQuickSwitcher(e.key, e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        setActiveModal("quick_switcher");
        return;
      }
      if (
        shouldFocusConversationFilter(
          e.key,
          active?.tagName ?? null,
          active?.isContentEditable ?? false
        )
      ) {
        e.preventDefault();
        setSidebarCollapsed(false);
        saveSidebarCollapsed(false);
        setSidebarTab("conversations");
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            document.getElementById("sidebar-conversation-filter")?.focus();
          });
        });
        return;
      }
      const curConvs = conversationsRef.current;
      const curSelected = selectedConversationIdRef.current;
      const unreadJumpDirection = getUnreadConversationJumpDirection(
        e.key,
        e.altKey,
        e.shiftKey
      );
      if (unreadJumpDirection !== null && curConvs.length > 0) {
        e.preventDefault();
        const orderedIds = sortConversationsForSidebar(
          curConvs,
          pinnedConversationIdsRef.current
        ).map((c) => c.id);
        const unreadIds = getUnreadForDisplayConversationIds(
          curConvs,
          manuallyUnreadConversationIdsRef.current
        );
        const nextUnreadId = getNextUnreadConversationId(
          orderedIds,
          curSelected,
          unreadJumpDirection,
          unreadIds
        );
        if (nextUnreadId) handleSelectConversationRef.current(nextUnreadId);
        return;
      }
      const direction = getConversationSwitchDirection(e.key, e.altKey);
      if (direction !== null && curConvs.length > 0) {
        e.preventDefault();
        const orderedIds = sortConversationsForSidebar(
          curConvs,
          pinnedConversationIdsRef.current
        ).map((c) => c.id);
        const nextId = getAdjacentConversationId(orderedIds, curSelected, direction);
        if (nextId) handleSelectConversationRef.current(nextId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const refreshContactsAndConversations = useCallback(async () => {
    const epoch = sessionEpochRef.current;
    const [cList, reqOverview, convList] = await Promise.all([
      zahooClient.contactList(),
      zahooClient.contactListRequests(),
      zahooClient.conversationList(),
    ]);
    if (sessionEpochRef.current !== epoch) return;
    const serverLastActive: Record<string, string | null> = {};
    const recordServerLastActive = (
      userId: string,
      isOnline: boolean,
      value: string | null | undefined
    ) => {
      if (typeof value === "string") {
        const existing = serverLastActive[userId];
        if (existing === null) return;
        serverLastActive[userId] =
          typeof existing === "string"
            ? resolveEffectiveLastActive(userId, {}, existing, value) ?? value
            : value;
      } else if (!isOnline && value === null) {
        serverLastActive[userId] = null;
      }
    };
    for (const c of cList) {
      recordServerLastActive(c.id, c.is_online, c.last_active_at);
    }
    for (const conv of convList) {
      for (const m of conv.members) {
        recordServerLastActive(m.user_id, m.is_online, m.last_active_at);
      }
    }
    reconcileLastActiveSnapshot(serverLastActive);
    setContacts(cList);
    setContactRequests(reqOverview);
    setConversations(convList);
  }, []);

  // Bulk "mark all as read" (issue #96) — mirrors the per-conversation flow
  // the selection effect already runs (fetch recent messages, mark the last
  // incoming one seen), applied to every conversation with a real unread
  // count, plus clearing the purely client-side manually-marked-unread flag
  // (issue #86) on every conversation that has it. One conversation failing
  // (e.g. a transient network error) shouldn't block marking the rest.
  const handleMarkAllConversationsRead = useCallback(async () => {
    if (!user) return;
    await zahooClient.conversationMarkAllRead();
    setConversations((prev) => clearAllAttentionIds(prev));
    setManuallyUnreadConversationIds((prev) => {
      if (prev.length === 0) return prev;
      saveManuallyUnreadConversationIds(user.id, []);
      void zahooClient.preferencesUpdate({ manuallyUnreadConversationIds: [] }).catch(() => {});
      return [];
    });
    const latestTs =
      phoneDropItems.length > 0
        ? phoneDropItems[phoneDropItems.length - 1].created_at
        : new Date().toISOString();
    setPhoneDropLastReadAt(user.id, latestTs);
    setPhoneDropLastReadAtState(latestTs);
    await refreshContactsAndConversations();
  }, [user, phoneDropItems, refreshContactsAndConversations]);

  useEffect(() => {
    void zahooClient.windowSetTheme(darkMode).catch(() => {});
  }, [darkMode]);

  useEffect(() => {
    let active = true;
    const unlisten = zahooClient
      .onNotificationPlaySound(() => {
        if (active && myAvailabilityRef.current !== "dnd") playNotificationChime();
      })
      .catch(() => null);
    return () => {
      active = false;
      unlisten.then((fn) => fn?.());
    };
  }, []);

  useEffect(() => {
    let active = true;
    const unlisten = zahooClient
      .onContactNicknamesUpdated(({ contact_nicknames }) => {
        if (!active) return;
        setContactNicknames(contact_nicknames);
      })
      .catch(() => null);
    return () => {
      active = false;
      unlisten.then((fn) => fn?.());
    };
  }, []);

  useEffect(() => {
    let active = true;
    const unlisten = zahooClient
      .onEmojiPreferencesUpdated((prefs) => {
        if (!active) return;
        setQuickSendEmojis(prefs.quick_send_emojis ?? {});
        setQuickReactionEmojis(prefs.quick_reaction_emojis ?? []);
      })
      .catch(() => null);
    return () => {
      active = false;
      unlisten.then((fn) => fn?.());
    };
  }, []);

  useEffect(() => {
    let active = true;
    const unlisten = zahooClient
      .onNotificationOpenConversation(({ conversation_id }) => {
        if (!active) return;
        if (userRef.current) {
          handleSelectConversationRef.current(conversation_id);
        } else {
          pendingOpenConversationIdRef.current = conversation_id;
        }
      })
      .catch(() => null);
    return () => {
      active = false;
      unlisten.then((fn) => fn?.());
    };
  }, []);

  useEffect(() => {
    let active = true;
    const unlistenPromise = zahooClient.onUpdateStateChanged((status) => {
      if (active) {
        setUpdateStatus(status);
        if (status.phase === "available") {
          setUpdateBannerDismissed(false);
        }
      }
    });
    zahooClient
      .updateGetStatus()
      .then((status) => {
        if (active) setUpdateStatus(status);
      })
      .catch(() => {});
    const deferTimer = window.setTimeout(() => {
      if (!active) return;
      zahooClient
        .updateCheck(true)
        .then((status) => {
          if (active) setUpdateStatus(status);
        })
        .catch(() => {});
    }, 1500);

    return () => {
      active = false;
      window.clearTimeout(deferTimer);
      unlistenPromise.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    if (!user) return;
    refreshContactsAndConversations();
  }, [user, refreshContactsAndConversations]);

  useEffect(() => {
    if (!user) clearDrafts();
  }, [user?.id, clearDrafts]);

  const handleResetConversationUi = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
  }, []);
  const handleToggleInspector = useCallback(() => {
    setInspectorOpen((prev) => {
      const next = !prev;
      saveVaultInspectorOpen(next);
      return next;
    });
  }, []);
  const handleMessageCommitted = useCallback(
    (sent: MessageDto) => {
      if (!user) return;
      setConversations((prev) =>
        applyMessageUpsertToConversations(prev, sent, user.id, sent.conversation_id).next
      );
    },
    [user]
  );

  const handleClearConversationUnread = useCallback((conversationId: string) => {
    setConversations((prev) => {
      const target = prev.find((c) => c.id === conversationId);
      if (!target || target.unread_count === 0) return prev;
      return prev.map((c) => (c.id === conversationId ? { ...c, unread_count: 0 } : c));
    });
  }, []);

  const {
    messages,
    setMessages,
    pinnedMessages,
    setPinnedMessages,
    hasMoreHistory,
    loadingEarlierMessages,
    isViewingHistorical,
    isViewingHistoricalRef,
    historicalNewCount,
    setHistoricalNewCount,
    handleJumpToPresent,
    replyingTo,
    setReplyingTo,
    replyQuoteText,
    handleStartReply,
    highlightedMessageId,
    autoEditMessageId,
    unreadDividerMessageId,
    scrollToMessage,
    scheduleJumpToMessage,
    handleEditLastMessage,
    handleLoadEarlierMessages,
    handleSendMessage,
    handleEditMessage,
    handleRemoveMessage,
    handleRemoveMessagesBatch,
    handleTogglePinMessage,
    handleUnpinMessage,
    handleToggleReaction,
    handleVotePoll,
    handleClosePoll,
    handleCancelReply,
    handleAutoEditConsumed,
    resetOnLogout,
    loadingMessages,
    liveMessageIds,
    markLiveMessage,
    prewarmConversation,
    evictConversationCache,
    evictExpiredFromConversationCache,
  } = useConversationMessages({
    user,
    selectedConversationId,
    conversationsRef,
    onResetConversationUi: handleResetConversationUi,
    onMessageCommitted: handleMessageCommitted,
    onClearConversationUnread: handleClearConversationUnread,
    onRestoreDraft: flushDraft,
  });
  resetOnLogoutRef.current = () => {
    sessionEpochRef.current += 1;
    selectedConversationIdRef.current = null;
    resetPresenceAndTyping();
    resetOnLogout();
  };

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const prevFocusedForSeenRef = useRef<boolean>(isWindowFocused);

  useEffect(() => {
    const becameFocused = !prevFocusedForSeenRef.current && isWindowFocused;
    prevFocusedForSeenRef.current = isWindowFocused;
    if (!becameFocused || !user || !selectedConversationId || isViewingHistorical) {
      return;
    }
    const targetConvId = selectedConversationId;
    const lastIncoming = [...messagesRef.current]
      .reverse()
      .find((m) => m.sender_id !== user.id && !m.is_removed);
    if (lastIncoming) {
      zahooClient
        .messageMarkSeen(targetConvId, lastIncoming.id)
        .then(() => {
          handleClearConversationUnread(targetConvId);
        })
        .catch(() => {});
    } else {
      handleClearConversationUnread(targetConvId);
    }
  }, [isWindowFocused, selectedConversationId, isViewingHistorical, user, handleClearConversationUnread]);

  const handleAddContactByUsername = useCallback(
    async (uname: string) => {
      const res = await zahooClient.contactAddByUsername(uname);
      await refreshContactsAndConversations();
      return res;
    },
    [refreshContactsAndConversations]
  );

  const handleRespondContactRequest = useCallback(
    async (requesterId: string, accept: boolean) => {
      await zahooClient.contactRespondRequest(requesterId, accept);
      await refreshContactsAndConversations();
    },
    [refreshContactsAndConversations]
  );

  const handleCancelContactRequest = useCallback(
    async (recipientId: string) => {
      await zahooClient.contactCancelRequest(recipientId);
      await refreshContactsAndConversations();
    },
    [refreshContactsAndConversations]
  );

  const handleRemoveContact = useCallback(
    async (contactUserId: string) => {
      await zahooClient.contactRemove(contactUserId);
      await refreshContactsAndConversations();
    },
    [refreshContactsAndConversations]
  );

  const handleBlockUser = useCallback(
    async (targetUserId: string) => {
      await zahooClient.contactBlock(targetUserId);
      await refreshContactsAndConversations();
    },
    [refreshContactsAndConversations]
  );

  const handleUnblockUser = useCallback(
    async (targetUserId: string) => {
      await zahooClient.contactUnblock(targetUserId);
      await refreshContactsAndConversations();
    },
    [refreshContactsAndConversations]
  );

  const handleStartDirectChat = useCallback(
    async (contactId: string) => {
      const conv = await zahooClient.conversationStartDirect(contactId);
      await refreshContactsAndConversations();
      handleSelectConversation(conv.id);
      setSidebarTab("conversations");
    },
    [refreshContactsAndConversations, handleSelectConversation]
  );

  const handleOpenCreateGroup = useCallback(() => setActiveModal("group_create"), []);

  const handleOpenGroupSettings = useCallback(
    (conversationId: string) => {
      handleSelectConversation(conversationId);
      setActiveModal("group_manage");
    },
    [handleSelectConversation]
  );

  const handleConversationRemoved = useCallback((cid: string) => {
    evictConversationCache(cid);
    flushDraft(cid, "");
    clearTypingForConversation(cid);
    setSavedBookmarks((prev) => prev.filter((b) => b.conversation_id !== cid));
    setMessageToasts((prev) => prev.filter((t) => t.conversationId !== cid));
    setReplyingTo((cur) => (cur && cur.conversation_id === cid ? null : cur));
    setMutedConversationIds((prev) => {
      const next = prev.filter((id) => id !== cid);
      return next.length === prev.length ? prev : next;
    });
    if (selectedConversationIdRef.current === cid) {
      setSelectedConversationId(null);
      setActiveModal((m) => (m === "group_manage" ? null : m));
      setForwardingMessageIds(null);
      setLightboxMessageId(null);
      setSearchOpen(false);
      setSearchQuery("");
    }
  }, [evictConversationCache, flushDraft, setReplyingTo]);

  const handleLeaveGroup = useCallback(
    async (conversationId: string) => {
      await zahooClient.conversationLeaveGroup(conversationId);
      setConversations((prev) => prev.filter((c) => c.id !== conversationId));
      handleConversationRemoved(conversationId);
    },
    [handleConversationRemoved]
  );

  const handleDraftChangeForActive = useCallback(
    (text: string) => {
      if (selectedConversationId) {
        flushDraft(selectedConversationId, text);
      }
    },
    [selectedConversationId, flushDraft]
  );

  const handleTypingChangeForActive = useCallback(
    (isTyping: boolean) => {
      if (selectedConversationId && desktopPreferences.show_typing_indicators) {
        const activeConv = conversationsRef.current.find(
          (c) => c.id === selectedConversationId
        );
        if (activeConv?.is_self) return;
        zahooClient.typingSetStatus(selectedConversationId, isTyping).catch(() => {});
      }
    },
    [selectedConversationId, desktopPreferences.show_typing_indicators]
  );

  const handleOpenNoteToSelf = useCallback(async () => {
    const conv = await zahooClient.conversationOpenNoteToSelf();
    setConversations((prev) => {
      const exists = prev.some((c) => c.id === conv.id);
      const next = exists ? prev.map((c) => (c.id === conv.id ? conv : c)) : [conv, ...prev];
      return [...next].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    });
    handleSelectConversation(conv.id);
  }, [handleSelectConversation]);

  const handleHistoricalNewMessage = useCallback(() => {
    setHistoricalNewCount((c) => c + 1);
  }, [setHistoricalNewCount]);

  const handleOpenGroupDrawer = useCallback(() => setActiveModal("group_manage"), []);
  const handleCloseInspector = useCallback(() => {
    setInspectorOpen(false);
    saveVaultInspectorOpen(false);
  }, []);
  const handleJumpToAttention = useCallback(
    (messageId: string) => {
      scrollToMessage(messageId);
      const cid = selectedConversationIdRef.current;
      if (!cid) return;
      setConversations((prev) => removeAttentionMessageId(prev, cid, messageId));
    },
    [scrollToMessage]
  );
  const handleAttentionMessageViewed = useCallback((messageId: string) => {
    const cid = selectedConversationIdRef.current;
    if (!cid) return;
    setConversations((prev) => removeAttentionMessageId(prev, cid, messageId));
  }, []);
  const handleRetryOutbox = useCallback((cid: string) => void zahooClient.outboxRetry(cid), []);
  const handleCancelOutbox = useCallback((cid: string) => void zahooClient.outboxCancel(cid), []);
  const handleForwardMessages = useCallback((ids: string[]) => setForwardingMessageIds(ids), []);
  const handleJumpToPresentCallback = useCallback(() => void handleJumpToPresent(), [handleJumpToPresent]);
  const handleCustomizeQuickReactions = useCallback(() => setActiveModal("profile"), []);
  const handleToggleSearch = useCallback(() => {
    setSearchOpen((v) => !v);
    setSearchQuery("");
  }, []);
  const handleRemoveMessagesBatchWithCleanup = useCallback(
    async (messageIds: string[]) => {
      const removed = await handleRemoveMessagesBatch(messageIds);
      if (removed.length > 0) {
        const removedSet = new Set(removed);
        setBookmarkedMessageIds((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const id of removedSet) {
            if (next.delete(id)) changed = true;
          }
          return changed ? next : prev;
        });
        setSavedBookmarks((prev) => prev.filter((b) => !removedSet.has(b.message_id)));
      }
    },
    [handleRemoveMessagesBatch]
  );
  const handleToggleBookmarkMessage = useCallback(
    async (msg: MessageDto) => {
      const wasBookmarked = bookmarkedMessageIds.has(msg.id);
      const prevIds = new Set(bookmarkedMessageIds);
      const prevSaved = savedBookmarks;
      setBookmarkedMessageIds((prev) => {
        const next = new Set(prev);
        if (wasBookmarked) next.delete(msg.id);
        else next.add(msg.id);
        return next;
      });
      if (wasBookmarked) {
        setSavedBookmarks((prev) => prev.filter((b) => b.message_id !== msg.id));
      } else {
        const conv = conversationsRef.current.find((c) => c.id === msg.conversation_id);
        const convTitle = conv && user ? getConversationTitle(conv, user.id, contactNicknamesRef.current) : "Conversation";
        const optimisticEntry: SavedBookmarkDto = {
          conversation_id: msg.conversation_id,
          conversation_title: convTitle,
          message_id: msg.id,
          sender_id: msg.sender_id,
          sender_display_name: msg.sender_display_name,
          text_preview: msg.text ? msg.text.slice(0, 240) : null,
          attachment_file_name: msg.attachment?.file_name ?? null,
          message_created_at: msg.created_at,
          saved_at: new Date().toISOString(),
        };
        setSavedBookmarks((prev) => [
          optimisticEntry,
          ...prev.filter((b) => b.message_id !== msg.id),
        ]);
      }
      try {
        const res = await zahooClient.bookmarkToggle(msg.conversation_id, msg.id);
        setBookmarkedMessageIds(new Set(res.bookmarked_message_ids));
      } catch (err) {
        setBookmarkedMessageIds(prevIds);
        setSavedBookmarks(prevSaved);
        throw err;
      }
    },
    [bookmarkedMessageIds, savedBookmarks, user]
  );

  useRealtimeEvents({
    userId: user?.id ?? null,
    userRef,
    selectedConversationIdRef,
    conversationsRef,
    mutedConversationIdsRef,
    conversationAlertModesRef,
    myAvailabilityRef,
    notificationSoundEnabledRef,
    isWindowFocusedRef,
    contactNicknamesRef,
    onPresenceSnapshot: setPresenceSnapshot,
    onLastActiveMap: setLastActiveSnapshot,
    onLocalPresenceSync: (local) => {
      setMyAvailability(local.availability);
      setMyStatusNote(local.status_note);
      if (local.availability === "available" && !local.status_note) {
        setMyStatusExpiresAt(null);
      }
    },
    onTypingUpdate: setTypingForConversation,
    setMessages,
    setPinnedMessages,
    setMessageToasts,
    setConversations,
    onRefreshContactsAndConversations: refreshContactsAndConversations,
    onConversationRemoved: handleConversationRemoved,
    isViewingHistoricalRef,
    onHistoricalNewMessage: handleHistoricalNewMessage,
    onLiveMessageArrived: markLiveMessage,
    onMessageDeleted: ({ message_id, conversation_id }) => {
      evictExpiredFromConversationCache(conversation_id ?? null, [message_id]);
      if (!conversation_id || conversation_id === selectedConversationIdRef.current) {
        setPinnedMessages((prev) => prev.filter((p) => p.message_id !== message_id));
        setHydratedSharedMedia((prev) => prev.filter((item) => item.message_id !== message_id));
      }
      setSavedBookmarks((prev) => prev.filter((b) => b.message_id !== message_id));
      setBookmarkedMessageIds((prev) => {
        if (!prev.has(message_id)) return prev;
        const next = new Set(prev);
        next.delete(message_id);
        return next;
      });
    },
    onConversationOrganizationUpdated: (payload) => {
      setConversationAlertModes(payload.conversation_alert_modes);
      setMutedConversationIds(payload.muted_conversation_ids);
      setTimedMutes(payload.timed_mutes);
      setArchivedConversationIds(payload.archived_conversation_ids);
      if (payload.pinned_conversation_ids) {
        if (userRef.current) {
          savePinnedConversationIds(userRef.current.id, payload.pinned_conversation_ids);
        }
        setPinnedConversationIds(payload.pinned_conversation_ids);
      }
      if (payload.manually_unread_conversation_ids) {
        if (userRef.current) {
          saveManuallyUnreadConversationIds(
            userRef.current.id,
            payload.manually_unread_conversation_ids
          );
        }
        setManuallyUnreadConversationIds(payload.manually_unread_conversation_ids);
      }
    },
    onMessagesExpired: ({ conversation_id, message_ids }) => {
      const expiredSet = new Set(message_ids);
      if (expiredSet.size === 0) return;
      evictExpiredFromConversationCache(conversation_id, message_ids);
      if (conversation_id === selectedConversationIdRef.current) {
        setMessages((prev) =>
          prev
            .filter((m) => !expiredSet.has(m.id))
            .map((m) =>
              m.reply_to && expiredSet.has(m.reply_to.message_id)
                ? {
                    ...m,
                    reply_to: {
                      ...m.reply_to,
                      status: "expired" as const,
                      text: null,
                      quoted_text: null,
                      has_attachment: false,
                      attachment_mime: null,
                      attachment_is_spoiler: false,
                    },
                  }
                : m
            )
        );
        setPinnedMessages((prev) => prev.filter((p) => !expiredSet.has(p.message_id)));
        setHydratedSharedMedia((prev) => prev.filter((item) => !expiredSet.has(item.message_id)));
      }
      setBookmarkedMessageIds((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const id of expiredSet) {
          if (next.delete(id)) changed = true;
        }
        return changed ? next : prev;
      });
      setSavedBookmarks((prev) =>
        pruneExpiredMessageUiState(
          { bookmarks: prev, replyingTo: null, toasts: [], lightboxMessageId: null },
          [{ conversation_id, message_ids }]
        ).bookmarks
      );
      setMessageToasts((prev) =>
        prev.length === 0
          ? prev
          : pruneExpiredMessageUiState(
              { bookmarks: [], replyingTo: null, toasts: prev, lightboxMessageId: null },
              [{ conversation_id, message_ids }]
            ).toasts
      );
      setReplyingTo((cur) => (cur && expiredSet.has(cur.id) ? null : cur));
      setLightboxMessageId((cur) => (cur && expiredSet.has(cur) ? null : cur));
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversation_id
            ? {
                ...c,
                unread_attention_message_ids: c.unread_attention_message_ids.filter(
                  (id) => !expiredSet.has(id)
                ),
              }
            : c
        )
      );
      if (
        conversationsRef.current.some(
          (c) => c.id === conversation_id && (c.unread_count > 0 || c.latest_preview !== null)
        )
      ) {
        const epoch = sessionEpochRef.current;
        void zahooClient
          .conversationList()
          .then((list) => {
            if (sessionEpochRef.current !== epoch) return;
            setConversations(list);
          })
          .catch(() => {});
      }
    },
  });

  const handleChangePresence = useCallback(
    async (availability: AvailabilityStatus, statusNote: string | null, expiresAt?: string | null) => {
      const res = await zahooClient.presenceSetStatus(availability, statusNote, expiresAt);
      setMyAvailability(res.availability);
      setMyStatusNote(res.status_note);
      setMyStatusExpiresAt(res.status_expires_at ?? null);
    },
    []
  );
  const handleToggleDarkMode = useCallback(() => setDarkMode((d) => !d), []);
  const handleOpenShortcuts = useCallback(() => setActiveModal("shortcuts"), []);
  const handleOpenProfile = useCallback(() => setActiveModal("profile"), []);

  const refreshPhoneDropItems = useCallback(async () => {
    const epoch = sessionEpochRef.current;
    try {
      const items = await zahooClient.phoneDropListItems();
      if (sessionEpochRef.current !== epoch) return;
      setPhoneDropItems(filterActivePhoneDropItems(items));
    } catch (err) {
      if (sessionEpochRef.current !== epoch) return;
      if (extractErrorCode(err) === "NOT_PAIRED") {
        setPhoneDropStatus({
          paired: false,
          channel_id: null,
          drop_base_url: null,
          created_at: null,
        });
        setPhoneDropItems([]);
      }
    }
  }, []);

  useEffect(() => {
    if (!user?.id) {
      setPhoneDropLastReadAtState(null);
      return;
    }
    setPhoneDropLastReadAtState(getPhoneDropLastReadAt(user.id));
  }, [user?.id]);

  useEffect(() => {
    if (!user || lockedSession) {
      setPhoneDropItems([]);
      return;
    }
    let cancelled = false;
    const unlisteners: Array<() => void> = [];

    void zahooClient
      .phoneDropStatus()
      .then((st) => {
        if (cancelled) return;
        setPhoneDropStatus(st);
        if (st.paired) {
          void refreshPhoneDropItems();
        } else {
          setPhoneDropItems([]);
        }
      })
      .catch(() => {});

    void Promise.all([
      zahooClient.onPhoneDropItemAdded((item) => {
        if (cancelled) return;
        setPhoneDropItems((prev) => {
          const filtered = filterActivePhoneDropItems(prev);
          if (filtered.some((x) => x.id === item.id)) return filtered;
          return [...filtered, item].sort((a, b) =>
            a.created_at.localeCompare(b.created_at)
          );
        });
      }),
      zahooClient.onPhoneDropItemDeleted(({ id }) => {
        if (cancelled) return;
        setPhoneDropItems((prev) => prev.filter((x) => x.id !== id));
      }),
      zahooClient.onPhoneDropUnpaired(() => {
        if (cancelled) return;
        setPhoneDropStatus({
          paired: false,
          channel_id: null,
          drop_base_url: null,
          created_at: null,
        });
        setPhoneDropItems([]);
      }),
      zahooClient.onPhoneDropSyncNeeded(() => {
        if (cancelled) return;
        void zahooClient
          .phoneDropStatus()
          .then((st) => {
            if (cancelled) return;
            setPhoneDropStatus(st);
            if (st.paired) void refreshPhoneDropItems();
            else setPhoneDropItems([]);
          })
          .catch(() => {});
      }),
    ])
      .then((fns) => {
        if (cancelled) {
          fns.forEach((fn) => fn());
        } else {
          unlisteners.push(...fns);
        }
      })
      .catch(() => {});

    const sweepTimer = window.setInterval(() => {
      setPhoneDropItems((prev) => filterActivePhoneDropItems(prev));
    }, 60_000);

    return () => {
      cancelled = true;
      window.clearInterval(sweepTimer);
      unlisteners.forEach((fn) => fn());
    };
  }, [user?.id, lockedSession, refreshPhoneDropItems]);

  useEffect(() => {
    if (!user?.id || selectedConversationId !== PHONE_DROP_CONVERSATION_ID) return;
    if (phoneDropItems.length === 0) return;
    const latestTs = phoneDropItems[phoneDropItems.length - 1].created_at;
    if (isNewerIsoTimestamp(latestTs, phoneDropLastReadAt)) {
      setPhoneDropLastReadAt(user.id, latestTs);
      setPhoneDropLastReadAtState(latestTs);
    }
  }, [user?.id, selectedConversationId, phoneDropItems, phoneDropLastReadAt]);

  const phoneDropUnreadCount = useMemo(
    () => countUnreadPhoneDropItems(phoneDropItems, phoneDropLastReadAt),
    [phoneDropItems, phoneDropLastReadAt]
  );
  const latestPhoneDropItem =
    phoneDropItems.length > 0 ? phoneDropItems[phoneDropItems.length - 1] : null;
  const phoneDropPreview = useMemo(
    () => buildPhoneDropSidebarPreview(phoneDropStatus.paired, latestPhoneDropItem),
    [phoneDropStatus.paired, latestPhoneDropItem]
  );

  const statusDockNode = useMemo(
    () =>
      user ? (
        <UserStatusDock
          user={user}
          darkMode={darkMode}
          accentColor={accentColor}
          onChangeAccentColor={setAccentColor}
          myAvailability={myAvailability}
          myStatusNote={myStatusNote}
          myStatusExpiresAt={myStatusExpiresAt}
          onChangePresence={handleChangePresence}
          onToggleDarkMode={handleToggleDarkMode}
          onLockSession={handleLockSession}
          onOpenShortcuts={handleOpenShortcuts}
          onOpenProfile={handleOpenProfile}
        />
      ) : null,
    [
      user,
      darkMode,
      accentColor,
      myAvailability,
      myStatusNote,
      myStatusExpiresAt,
      handleChangePresence,
      handleToggleDarkMode,
      handleLockSession,
      handleOpenShortcuts,
      handleOpenProfile,
    ]
  );

  const handleJumpToBookmark = useCallback(
    (cid: string, mid: string) => {
      if (cid === selectedConversationIdRef.current) {
        if (typeof window !== "undefined" && window.innerWidth < NARROW_LAYOUT_BREAKPOINT_PX) {
          setSidebarCollapsed(true);
        }
        scrollToMessage(mid);
      } else {
        scheduleJumpToMessage(cid, mid);
        handleSelectConversation(cid);
      }
    },
    [scrollToMessage, scheduleJumpToMessage, handleSelectConversation]
  );

  const handleRemoveBookmark = useCallback((cid: string, mid: string) => {
    void zahooClient
      .bookmarkToggle(cid, mid)
      .then((res) => {
        setBookmarkedMessageIds(new Set(res.bookmarked_message_ids));
        setSavedBookmarks((prev) => prev.filter((b) => b.message_id !== mid));
      })
      .catch(() => {});
  }, []);

  const handleToggleArchived = useCallback((cid: string) => {
    const cur = archivedConversationIdsRef.current;
    const next = cur.includes(cid) ? cur.filter((id) => id !== cid) : [...cur, cid];
    setArchivedConversationIds(next);
    void zahooClient.preferencesUpdate({ archivedConversationIds: next }).catch(() => {});
  }, []);

  const handleSetTimedMute = useCallback((cid: string, durationHours: number | null) => {
    const uid = userRef.current?.id;
    if (!uid) return;
    const curTimed = timedMutesRef.current;
    const curModes = conversationAlertModesRef.current;
    const curMuted = mutedConversationIdsRef.current;
    if (durationHours === null) {
      const nextTimed = { ...curTimed };
      const prevMode = nextTimed[cid]?.previous_mode ?? "all";
      delete nextTimed[cid];
      const nextModes = { ...curModes, [cid]: prevMode };
      const nextMuted = Object.entries(nextModes).filter(([, m]) => m === "muted").map(([id]) => id);
      timedMutesRef.current = nextTimed;
      conversationAlertModesRef.current = nextModes;
      mutedConversationIdsRef.current = nextMuted;
      setTimedMutes(nextTimed);
      setConversationAlertModes(nextModes);
      setMutedConversationIds(nextMuted);
      saveConversationAlertModes(uid, nextModes);
      saveMutedConversationIds(uid, nextMuted);
      void zahooClient
        .preferencesUpdate({
          timedMutes: nextTimed,
          conversationAlertModes: nextModes,
          mutedConversationIds: nextMuted,
        })
        .catch(() => {});
      return;
    }
    const curMode = curModes[cid] ?? (curMuted.includes(cid) ? "muted" : "all");
    const entry: TimedMuteDto = {
      muted_until: new Date(Date.now() + durationHours * 3600_000).toISOString(),
      previous_mode: curMode === "muted" ? "all" : curMode,
    };
    const nextTimed = { ...curTimed, [cid]: entry };
    const nextModes = { ...curModes, [cid]: "muted" as const };
    const nextMuted = Array.from(new Set([...curMuted, cid]));
    timedMutesRef.current = nextTimed;
    conversationAlertModesRef.current = nextModes;
    mutedConversationIdsRef.current = nextMuted;
    setTimedMutes(nextTimed);
    setConversationAlertModes(nextModes);
    setMutedConversationIds(nextMuted);
    saveConversationAlertModes(uid, nextModes);
    saveMutedConversationIds(uid, nextMuted);
    void zahooClient
      .preferencesUpdate({
        timedMutes: nextTimed,
        conversationAlertModes: nextModes,
        mutedConversationIds: nextMuted,
      })
      .catch(() => {});
  }, []);

  const activeConversation =
    conversations.find((c) => c.id === selectedConversationId) || null;

  const galleryItems = useMemo(
    () =>
      lightboxMessageId !== null && activeConversation
        ? buildConversationMediaGallery(messages, hydratedSharedMedia, activeConversation.id)
        : [],
    [lightboxMessageId, activeConversation, messages, hydratedSharedMedia]
  );

  useEffect(() => {
    setLightboxMessageId(null);
    setHydratedSharedMedia([]);
    lastLightboxIndexRef.current = 0;
  }, [selectedConversationId]);

  useEffect(() => {
    if (!lightboxMessageId) return;
    const idx = galleryItems.findIndex((item) => item.messageId === lightboxMessageId);
    if (idx >= 0) {
      lastLightboxIndexRef.current = idx;
      return;
    }
    setLightboxMessageId((prev) =>
      reconcileLightboxAfterRemoval(galleryItems, prev, lastLightboxIndexRef.current)
    );
  }, [galleryItems, lightboxMessageId]);

  const archivedConversationIdSet = useMemo(
    () => new Set(archivedConversationIds),
    [archivedConversationIds]
  );
  const manuallyUnreadConversationIdSet = useMemo(
    () => new Set(manuallyUnreadConversationIds),
    [manuallyUnreadConversationIds]
  );
  const titlebarUnreadConversationCount = useMemo(
    () =>
      conversations.reduce((count, c) => {
        if (archivedConversationIdSet.has(c.id)) return count;
        return c.unread_count > 0 || manuallyUnreadConversationIdSet.has(c.id)
          ? count + 1
          : count;
      }, 0),
    [conversations, archivedConversationIdSet, manuallyUnreadConversationIdSet]
  );

  const handleToggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      saveSidebarCollapsed(next);
      return next;
    });
  }, []);
  const handleOpenQuickSwitcher = useCallback(() => setActiveModal("quick_switcher"), []);
  const handleOpenBugReport = useCallback(() => setActiveModal("bug_report"), []);
  const handleOpenAllPins = useCallback(() => {
    setInspectorOpen(true);
    saveVaultInspectorOpen(true);
  }, []);
  const handleOpenPollCreator = useCallback(() => setActiveModal("poll_create"), []);
  const handleSetDisappearingTimer = useCallback(async (ttlSeconds: number | null) => {
    const cid = selectedConversationIdRef.current;
    if (!cid) return;
    const updated = await zahooClient.conversationSetDisappearingTimer(cid, ttlSeconds);
    setConversations((prev) => mergeConversationUpdate(prev, updated));
  }, []);
  const handleSetBackground = useCallback(async (imageFilePath: string | null) => {
    const cid = selectedConversationIdRef.current;
    if (!cid) return;
    const updated = await zahooClient.conversationSetBackground(cid, imageFilePath);
    setConversations((prev) => mergeConversationUpdate(prev, updated));
  }, []);
  const handleChangeQuickSendEmoji = useCallback(async (emoji: string | null) => {
    const cid = selectedConversationIdRef.current;
    if (!cid) return;
    const prefs = await zahooClient.conversationQuickEmojiSet(cid, emoji);
    setQuickSendEmojis(prefs.quick_send_emojis);
    setQuickReactionEmojis(prefs.quick_reaction_emojis);
  }, []);
  const handleChangeActiveAlertMode = useCallback(
    (mode: ConversationAlertMode) => {
      const cid = selectedConversationIdRef.current;
      if (!cid) return;
      handleSetConversationAlertMode(cid, mode);
    },
    [handleSetConversationAlertMode]
  );
  const handleSetActiveTimedMute = useCallback(
    (durationHours: 1 | 8 | 24 | null) => {
      const cid = selectedConversationIdRef.current;
      if (!cid) return;
      handleSetTimedMute(cid, durationHours);
    },
    [handleSetTimedMute]
  );

  const rootHeightClass = isPwaClient ? "h-dvh" : "h-screen";
  const rootHeightStyle =
    isMobilePwa && visualViewportHeight ? { height: `${visualViewportHeight}px` } : undefined;

  const mobileUnreadCount = useMemo(
    () =>
      conversations.filter(
        (c) =>
          !archivedConversationIdSet.has(c.id) &&
          (c.unread_count > 0 || manuallyUnreadConversationIdSet.has(c.id))
      ).length,
    [conversations, archivedConversationIdSet, manuallyUnreadConversationIdSet]
  );

  if (booting) {
    return (
      <div
        className={`${rootHeightClass} w-screen flex flex-col items-center justify-center gap-3 bg-[var(--bg-canvas)] text-xs text-[var(--text-muted)]`}
        style={rootHeightStyle}
      >
        <img src={appIcon} alt="Zahoo" className="w-12 h-12 rounded-2xl object-cover shadow-md" />
        <div className="flex items-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-text)]" aria-hidden="true" />
          <span>{isPwaClient ? "Restoring encrypted session..." : "Restoring Windows DPAPI session..."}</span>
        </div>
      </div>
    );
  }

  const privacyShieldOverlay =
    !isWindowFocused && typeof document !== "undefined"
      ? createPortal(
          <div
            role="status"
            aria-live="polite"
            className="fixed inset-0 z-[200] backdrop-blur-2xl bg-[var(--bg-canvas)]/85 flex flex-col items-center justify-center gap-3 select-none"
          >
            <img
              src={appIcon}
              alt="Zahoo"
              className="w-14 h-14 rounded-2xl object-cover shadow-lg"
            />
            <p className="text-sm font-medium text-[var(--text-primary)]">
              Window unfocused — content hidden for privacy
            </p>
          </div>,
          document.body
        )
      : null;

  if (!user && lockedSession) {
    return (
      <div
        data-window-blurred={!isWindowFocused ? "true" : undefined}
        className={`flex flex-col ${rootHeightClass} w-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]`}
        style={rootHeightStyle}
      >
        {!isPwaClient && <Titlebar unlocked={false} />}
        {isPwaClient && <PwaBanners />}
        <div className="relative flex-1 min-h-0 overflow-hidden">
          <div
            className={!isWindowFocused ? "h-full w-full select-none pointer-events-none" : "h-full w-full"}
            aria-hidden={!isWindowFocused}
          >
            <Suspense fallback={null}>
              <LockScreen
                username={lockedSession.username}
                displayName={lockedSession.displayName}
                onUnlock={handleUnlockSession}
                onSignOut={handleSignOut}
              />
            </Suspense>
          </div>
          {privacyShieldOverlay}
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div
        data-window-blurred={!isWindowFocused ? "true" : undefined}
        className={`flex flex-col ${rootHeightClass} w-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]`}
        style={rootHeightStyle}
      >
        {!isPwaClient && <Titlebar unlocked={false} />}
        {isPwaClient && <PwaBanners />}
        <div className="relative flex-1 min-h-0 overflow-hidden">
          <div
            className={
              !isWindowFocused
                ? "h-full w-full select-none pointer-events-none"
                : "h-full w-full"
            }
            aria-hidden={!isWindowFocused}
          >
            {!isPwaClient && updateStatus.phase === "available" && !updateBannerDismissed && (
              <div className="fixed top-11 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 px-4 py-2 rounded-xl border border-[var(--border-elevated)] bg-[var(--bg-surface-elevated)] shadow-[var(--shadow-elevated)] text-xs">
                <span>
                  Update v{updateStatus.latest_version} available
                </span>
                <button
                  type="button"
                  onClick={handleInstallUpdate}
                  className="ui-btn-primary !min-h-7 !px-2.5 !py-1 text-xs"
                >
                  <Download className="w-3.5 h-3.5" />
                  Update
                </button>
                <button
                  type="button"
                  onClick={() => setUpdateBannerDismissed(true)}
                  className="ui-icon-btn-sm"
                  title="Dismiss"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
            <Suspense fallback={null}>
              <AuthScreen
                updateStatus={updateStatus}
                onCheckUpdate={handleCheckUpdate}
                onInstallUpdate={handleInstallUpdate}
                onLogin={async (u, p) => {
                  const restored = await zahooClient.authLogin(u, p);
                  applyHydratedSessionRestore(restored, {
                    setUser,
                    setContactNicknames,
                    setQuickSendEmojis,
                    setQuickReactionEmojis,
                    setBookmarkedMessageIds,
                    setArchivedConversationIds,
                    setPinnedConversationIds: (ids) => {
                      if (restored.profile) savePinnedConversationIds(restored.profile.id, ids);
                      setPinnedConversationIds(ids);
                    },
                    setManuallyUnreadConversationIds: (ids) => {
                      if (restored.profile) {
                        saveManuallyUnreadConversationIds(restored.profile.id, ids);
                      }
                      setManuallyUnreadConversationIds(ids);
                    },
                    setTimedMutes,
                    hydrateAlertModes,
                  });
                }}
                onRegister={async (u, p, dn) => {
                  const prof = await zahooClient.authRegister(u, p, dn);
                  setUser(prof);
                  hydrateAlertModes(prof.id, {}, loadMutedConversationIds(prof.id));
                }}
                onRecoverAccount={async (u, rk, np) => {
                  const restored = await zahooClient.authRecoverAccount(u, rk, np);
                  applyHydratedSessionRestore(restored, {
                    setUser,
                    setContactNicknames,
                    setQuickSendEmojis,
                    setQuickReactionEmojis,
                    setBookmarkedMessageIds,
                    setArchivedConversationIds,
                    setPinnedConversationIds: (ids) => {
                      if (restored.profile) savePinnedConversationIds(restored.profile.id, ids);
                      setPinnedConversationIds(ids);
                    },
                    setManuallyUnreadConversationIds: (ids) => {
                      if (restored.profile) {
                        saveManuallyUnreadConversationIds(restored.profile.id, ids);
                      }
                      setManuallyUnreadConversationIds(ids);
                    },
                    setTimedMutes,
                    hydrateAlertModes,
                  });
                }}
              />
            </Suspense>
          </div>
          {privacyShieldOverlay}
        </div>
      </div>
    );
  }

  const conversationStageContent = (
    <>
      {!isOnline && (
        <div className="px-4 py-2 border-b border-[var(--border-subtle)] bg-[var(--status-alert)]/10 text-[var(--status-alert-text)] flex items-center gap-2 text-xs">
          <WifiOff className="w-3.5 h-3.5 shrink-0" />
          <span>
            You&rsquo;re offline. New messages are queued locally and will send automatically when reconnected.
          </span>
        </div>
      )}
      {isOnline && reconnectNotice && (
        <div className="px-4 py-2 border-b border-[var(--border-subtle)] bg-[var(--status-online)]/10 text-[var(--status-online-text)] flex items-center justify-between gap-3 text-xs">
          <span className="inline-flex items-center gap-2">
            <Wifi className="w-3.5 h-3.5 shrink-0" />
            Back online — you were offline for {reconnectNotice}.
          </span>
          <button
            type="button"
            onClick={() => setReconnectNotice(null)}
            className="ui-btn-ghost !min-h-7 !px-2 !py-0.5 text-xs"
          >
            Dismiss
          </button>
        </div>
      )}
      {!isPwaClient && updateStatus.phase === "available" && !updateBannerDismissed && (
        <div className="px-4 py-2 border-b border-[var(--border-subtle)] bg-[var(--accent-primary)]/10 flex items-center justify-between gap-3 text-xs">
          <span>
            Zahoo v{updateStatus.latest_version} is available.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleInstallUpdate}
              className="ui-btn-primary !min-h-7 !px-2.5 !py-1 text-xs"
            >
              <Download className="w-3.5 h-3.5" />
              Update
            </button>
            <button
              type="button"
              onClick={() => setUpdateBannerDismissed(true)}
              className="ui-btn-ghost !min-h-7 !px-2 !py-0.5 text-xs"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
      {!isPwaClient && selectedConversationId === PHONE_DROP_CONVERSATION_ID ? (
        <PhoneDropConversationView
          status={phoneDropStatus}
          items={phoneDropItems}
          use24Hour={use24Hour}
          onOpenPairingModal={() => setActiveModal("phone_drop")}
          onSendText={async (text) => {
            const item = await zahooClient.phoneDropSendText(text);
            setPhoneDropItems((prev) =>
              prev.some((x) => x.id === item.id) ? prev : [...prev, item]
            );
          }}
          onSendImage={async (fileName, mimeType, bytesBase64) => {
            const item = await zahooClient.phoneDropSendImage(
              fileName,
              mimeType,
              bytesBase64
            );
            setPhoneDropItems((prev) =>
              prev.some((x) => x.id === item.id) ? prev : [...prev, item]
            );
          }}
          onCopyImage={async (itemId) => {
            await zahooClient.phoneDropCopyImage(itemId);
          }}
          onSaveImage={async (itemId) => {
            await zahooClient.phoneDropSaveImage(itemId);
          }}
          onDeleteItem={async (itemId) => {
            await zahooClient.phoneDropDeleteItem(itemId);
            setPhoneDropItems((prev) => prev.filter((x) => x.id !== itemId));
          }}
        />
      ) : activeConversation ? (
        <>
          <ChatHeader
            conversation={activeConversation}
            currentUserId={user.id}
            inspectorOpen={inspectorOpen}
            pinnedCount={pinnedMessages.length}
            searchOpen={searchOpen}
            onToggleInspector={handleToggleInspector}
            onToggleSearch={handleToggleSearch}
            onOpenGroupDrawer={handleOpenGroupDrawer}
            contactNicknames={contactNicknames}
            isWindowFocused={isWindowFocused}
            onAvatarClick={handleAvatarClick}
            onBack={isMobilePwa ? handleMobileBack : undefined}
          />
          {pinnedMessages.length > 0 && (
            <PinnedMessageBanner
              conversationId={activeConversation.id}
              pinnedMessages={pinnedMessages}
              contactNicknames={contactNicknames}
              onJumpToMessage={scrollToMessage}
              onOpenAllPins={handleOpenAllPins}
            />
          )}
          {searchOpen && (
            <Suspense fallback={null}>
              <MessageSearchBar
                conversationId={activeConversation.id}
                messages={messages}
                members={activeConversation.members}
                currentUserId={user.id}
                contactNicknames={contactNicknames}
                onJumpToMessage={scrollToMessage}
                onClose={() => {
                  setSearchOpen(false);
                  setSearchQuery("");
                }}
                onQueryChange={setSearchQuery}
              />
            </Suspense>
          )}
          <MessageTimeline
            key={`timeline-${activeConversation.id}`}
            conversationId={activeConversation.id}
            messages={messages}
            currentUserId={user.id}
            highlightedMessageId={highlightedMessageId}
            unreadDividerMessageId={unreadDividerMessageId}
            liveMessageIds={liveMessageIds}
            loadingMessages={loadingMessages}
            searchQuery={searchOpen ? searchQuery : ""}
            currentUsername={user.username}
            use24Hour={use24Hour}
            spoilerResetVersion={spoilerResetVersion}
            hasMoreHistory={hasMoreHistory}
            loadingEarlier={loadingEarlierMessages}
            onLoadEarlier={handleLoadEarlierMessages}
            onEditMessage={handleEditMessage}
            onRemoveMessage={handleRemoveMessage}
            onRemoveMessagesBatch={handleRemoveMessagesBatchWithCleanup}
            onReplyMessage={handleStartReply}
            onTogglePinMessage={handleTogglePinMessage}
            onToggleReaction={handleToggleReaction}
            bookmarkedMessageIds={bookmarkedMessageIds}
            onToggleBookmarkMessage={handleToggleBookmarkMessage}
            onJumpToMessage={scrollToMessage}
            unreadAttentionMessageIds={activeConversation.unread_attention_message_ids}
            onJumpToAttention={handleJumpToAttention}
            onAttentionMessageViewed={handleAttentionMessageViewed}
            contactNicknames={contactNicknames}
            autoEditMessageId={autoEditMessageId}
            onAutoEditConsumed={handleAutoEditConsumed}
            onRetryOutbox={handleRetryOutbox}
            onCancelOutbox={handleCancelOutbox}
            onForwardMessages={handleForwardMessages}
            isViewingHistorical={isViewingHistorical}
            historicalNewCount={historicalNewCount}
            onJumpToPresent={handleJumpToPresentCallback}
            isGroup={activeConversation.is_group}
            groupHostId={activeConversation.host_id}
            onOpenLightbox={setLightboxMessageId}
            quickReactionEmojis={quickReactionEmojis}
            onCustomizeQuickReactions={handleCustomizeQuickReactions}
            onVotePoll={handleVotePoll}
            onClosePoll={handleClosePoll}
            isWindowFocused={isWindowFocused}
            backgroundUrl={activeConversation.background_url ?? null}
            backgroundVerificationFailed={Boolean(
              activeConversation.background_verification_failed
            )}
            onAvatarClick={handleAvatarClick}
          />
          <ConversationTypingIndicator
            conversationId={activeConversation.id}
            currentUserId={user.id}
            contactNicknames={contactNicknames}
          />
          <MessageComposer
            key={`composer-${activeConversation.id}`}
            conversationId={activeConversation.id}
            unlocked={Boolean(user) && !lockedSession}
            hasOpenModal={
              activeModal !== null ||
              Boolean(forwardingMessageIds) ||
              Boolean(nicknameTarget) ||
              lightboxMessageId !== null
            }
            searchOpen={searchOpen}
            initialText={getDraft(activeConversation.id)}
            members={activeConversation.members}
            isGroup={activeConversation.is_group}
            contactNicknames={contactNicknames}
            generateLinkPreviews={desktopPreferences?.generate_link_previews ?? true}
            onOpenPollCreator={
              activeConversation.is_group ? handleOpenPollCreator : undefined
            }
            onEditLastMessage={handleEditLastMessage}
            onDraftChange={handleDraftChangeForActive}
            replyingTo={replyingTo}
            replyQuoteText={replyQuoteText}
            quickSendEmoji={resolveQuickSendEmoji(quickSendEmojis, activeConversation.id)}
            onChangeQuickSendEmoji={handleChangeQuickSendEmoji}
            onCancelReply={handleCancelReply}
            onSend={handleSendMessage}
            onTypingChange={handleTypingChangeForActive}
            sendShortcut={composerSendShortcut}
          />
        </>
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center text-center p-8">
          <img
            src={appIcon}
            alt="Zahoo"
            className="w-14 h-14 rounded-2xl object-cover shadow-md mb-3"
          />
          <h2 className="text-base font-semibold mb-1">
            Zahoo Vault
          </h2>
          <p className="text-xs text-[var(--text-muted)] max-w-xs mb-5">
            Select a conversation or add a contact by exact username to
            start an encrypted chat.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                setSidebarTab("contacts");
                setSidebarCollapsed(false);
                saveSidebarCollapsed(false);
                requestAnimationFrame(() => {
                  document
                    .querySelector<HTMLInputElement>('#sidebar-panel-contacts input[type="text"]')
                    ?.focus();
                });
              }}
              className="ui-btn-primary text-xs font-medium"
            >
              Add Contact
            </button>
            <button
              type="button"
              onClick={() => setActiveModal("quick_switcher")}
              className="ui-btn-secondary text-xs font-medium"
            >
              Quick Switcher (Ctrl+K)
            </button>
          </div>
        </div>
      )}
    </>
  );

  const sidebarContent = (
    <Sidebar
      currentUserId={user.id}
      contacts={contacts}
      contactRequests={contactRequests}
      conversations={conversations}
      selectedConversationId={selectedConversationId}
      mutedConversationIds={mutedConversationIds}
      pinnedConversationIds={pinnedConversationIds}
      manuallyUnreadConversationIds={manuallyUnreadConversationIds}
      drafts={drafts}
      use24Hour={use24Hour}
      statusDock={isMobilePwa ? undefined : statusDockNode}
      activeTab={sidebarTab}
      onTabChange={setSidebarTab}
      onToggleMuted={handleToggleMutedConversation}
      conversationAlertModes={conversationAlertModes}
      onSetConversationAlertMode={handleSetConversationAlertMode}
      onTogglePinned={handleTogglePinnedConversation}
      onToggleManuallyUnread={handleToggleManuallyUnreadConversation}
      onMarkAllRead={handleMarkAllConversationsRead}
      onAddContactByUsername={handleAddContactByUsername}
      onRespondContactRequest={handleRespondContactRequest}
      onCancelContactRequest={handleCancelContactRequest}
      onRemoveContact={handleRemoveContact}
      onBlockUser={handleBlockUser}
      onUnblockUser={handleUnblockUser}
      onStartDirectChat={handleStartDirectChat}
      onSelectConversation={handleSelectConversation}
      onOpenCreateGroup={handleOpenCreateGroup}
      onOpenGroupSettings={handleOpenGroupSettings}
      onLeaveGroup={handleLeaveGroup}
      savedBookmarks={savedBookmarks}
      onJumpToBookmark={handleJumpToBookmark}
      onRemoveBookmark={handleRemoveBookmark}
      archivedConversationIds={archivedConversationIds}
      timedMutes={timedMutes}
      onToggleArchived={handleToggleArchived}
      onOpenNoteToSelf={handleOpenNoteToSelf}
      contactNicknames={contactNicknames}
      onEditNickname={setNicknameTarget}
      onSetTimedMute={handleSetTimedMute}
      onPrewarmConversation={
        Boolean(user) && !lockedSession && isOnline ? prewarmConversation : undefined
      }
      phoneDropPreview={phoneDropPreview}
      phoneDropTimestamp={latestPhoneDropItem?.created_at ?? null}
      phoneDropUnreadCount={phoneDropUnreadCount}
      hidePhoneDrop={isPwaClient}
      hideTabStrip={isMobilePwa}
    />
  );

  const inspectorContent =
    activeConversation && inspectorOpen ? (
      <Suspense fallback={null}>
        <VaultInspector
          open={inspectorOpen}
          conversation={activeConversation}
          currentUserId={user.id}
          messages={messages}
          pinnedMessages={pinnedMessages}
          use24Hour={use24Hour}
          spoilerResetVersion={spoilerResetVersion}
          contactNicknames={contactNicknames}
          onEditNickname={setNicknameTarget}
          onAvatarClick={handleAvatarClick}
          onClose={handleCloseInspector}
          onJumpToMessage={scrollToMessage}
          onUnpinMessage={handleUnpinMessage}
          onOpenGroupDrawer={handleOpenGroupDrawer}
          onOpenLightbox={setLightboxMessageId}
          onSharedMediaLoaded={setHydratedSharedMedia}
          onSetDisappearingTimer={handleSetDisappearingTimer}
          onSetBackground={handleSetBackground}
          quickSendEmoji={resolveQuickSendEmoji(quickSendEmojis, activeConversation.id)}
          onChangeQuickSendEmoji={handleChangeQuickSendEmoji}
          alertMode={
            conversationAlertModes[activeConversation.id] ??
            (mutedConversationIds.includes(activeConversation.id) ? "muted" : "all")
          }
          onChangeAlertMode={handleChangeActiveAlertMode}
          timedMute={timedMutes[activeConversation.id]}
          onSetTimedMute={handleSetActiveTimedMute}
        />
      </Suspense>
    ) : undefined;

  return (
    <div
      data-window-blurred={!isWindowFocused ? "true" : undefined}
      className={`flex flex-col ${rootHeightClass} w-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]`}
      style={rootHeightStyle}
    >
      {!isPwaClient && (
        <Titlebar
          unlocked={true}
          sidebarCollapsed={sidebarCollapsed}
          isWindowFocused={isWindowFocused}
          unreadConversationCount={titlebarUnreadConversationCount}
          onToggleSidebar={handleToggleSidebar}
          onOpenSearch={handleOpenQuickSwitcher}
          onOpenBugReport={handleOpenBugReport}
        />
      )}
      {isPwaClient && <PwaBanners />}
      <div className="relative flex-1 min-h-0 overflow-hidden">
        <div
          className={
            !isWindowFocused
              ? "h-full w-full flex flex-col select-none pointer-events-none"
              : "h-full w-full flex flex-col"
          }
          aria-hidden={!isWindowFocused}
        >
        {isMobilePwa ? (
          selectedConversationId !== null && activeConversation ? (
            <div className="flex-1 min-h-0 flex flex-col bg-[var(--bg-surface)] pb-safe">
              {conversationStageContent}
              {inspectorContent}
            </div>
          ) : (
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[var(--bg-canvas)]">
              <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                {mobileTab === "me" ? (
                  <MobileMeView
                    user={user}
                    darkMode={darkMode}
                    accentColor={accentColor}
                    myAvailability={myAvailability}
                    myStatusNote={myStatusNote}
                    onChangePresence={handleChangePresence}
                    onToggleDarkMode={handleToggleDarkMode}
                    onChangeAccentColor={setAccentColor}
                    onLockSession={handleLockSession}
                    onOpenSettings={handleOpenProfile}
                    onOpenWhatsNew={manualReleaseNotes ? () => setActiveModal("whats_new") : undefined}
                    onOpenBugReport={handleOpenBugReport}
                    onSignOut={handleSignOut}
                  />
                ) : (
                  sidebarContent
                )}
              </div>
              <MobileTabBar
                activeTab={mobileTab}
                onTabChange={handleMobileTabChange}
                unreadCount={mobileUnreadCount}
                pendingRequestCount={contactRequests.incoming.length}
              />
            </div>
          )
        ) : (
          <AppShell
            sidebarCollapsed={sidebarCollapsed}
            onCloseSidebar={() => setSidebarCollapsed(true)}
            appZoom={appZoom}
            sidebar={sidebarContent}
            inspector={inspectorContent}
            stage={conversationStageContent}
          />
        )}

      <WorkspaceModals
        user={user}
        activeModal={activeModal}
        setActiveModal={setActiveModal}
        setUser={setUser}
        updateStatus={updateStatus}
        contactNicknames={contactNicknames}
        setContactNicknames={setContactNicknames}
        use24Hour={use24Hour}
        setUse24Hour={setUse24Hour}
        sendShortcut={composerSendShortcut}
        setSendShortcut={setComposerSendShortcut}
        appZoom={appZoom}
        setAppZoom={setAppZoom}
        desktopPreferences={desktopPreferences}
        handleUpdateDesktopPreferences={handleUpdateDesktopPreferences}
        contactRequests={contactRequests}
        handleUnblockUser={handleUnblockUser}
        handleCheckUpdate={handleCheckUpdate}
        handleInstallUpdate={handleInstallUpdate}
        handleSignOut={handleSignOut}
        quickReactionEmojis={quickReactionEmojis}
        setQuickSendEmojis={setQuickSendEmojis}
        setQuickReactionEmojis={setQuickReactionEmojis}
        contacts={contacts}
        activeConversation={activeConversation}
        conversations={conversations}
        setConversations={setConversations}
        selectedConversationIdRef={selectedConversationIdRef}
        handleLeaveGroup={handleLeaveGroup}
        nicknameTarget={nicknameTarget}
        setNicknameTarget={setNicknameTarget}
        forwardingMessageIds={forwardingMessageIds}
        setForwardingMessageIds={setForwardingMessageIds}
        refreshContactsAndConversations={refreshContactsAndConversations}
        pinnedConversationIds={pinnedConversationIds}
        handleSelectConversation={handleSelectConversation}
        handleOpenNoteToSelf={handleOpenNoteToSelf}
        scrollToMessage={scrollToMessage}
        scheduleJumpToMessage={scheduleJumpToMessage}
        setMessages={setMessages}
        handleMessageCommitted={handleMessageCommitted}
        lightboxMessageId={lightboxMessageId}
        setLightboxMessageId={setLightboxMessageId}
        galleryItems={galleryItems}
        spoilerResetVersion={spoilerResetVersion}
        phoneDropStatus={phoneDropStatus}
        setPhoneDropStatus={setPhoneDropStatus}
        onPhoneDropPairCreated={() => {
          void refreshPhoneDropItems();
        }}
        onPhoneDropUnpaired={() => {
          setPhoneDropItems([]);
        }}
        whatsNewNotes={manualReleaseNotes}
        onOpenWhatsNew={manualReleaseNotes ? () => setActiveModal("whats_new") : undefined}
        onCloseWhatsNew={() => {
          saveLastSeenVersion(__APP_VERSION__);
          setActiveModal(null);
        }}
        onOpenBugReport={() => setActiveModal("bug_report")}
      />

      {messageToasts.length > 0 && (
        <Suspense fallback={null}>
          <MessageToastStack
            toasts={messageToasts}
            onOpenConversation={handleSelectConversation}
            onDismiss={(toastId) =>
              setMessageToasts((prev) => dismissMessageToast(prev, toastId))
            }
          />
        </Suspense>
      )}
      {profilePreview && (
        <UserProfileCard
          user={profilePreview.user}
          currentUserId={user.id}
          anchorRect={profilePreview.anchorRect}
          onClose={() => setProfilePreview(null)}
        />
      )}
        </div>
        {privacyShieldOverlay}
      </div>
    </div>
  );
}

export default App;
