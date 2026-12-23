import { memo, useCallback, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ResolvedImage } from "../common/ResolvedImage";
import {
  Ban,
  Bookmark,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  MessageSquarePlus,
  NotebookPen,
  Search,
  Smartphone,
  Timer,
  UserMinus,
  UserPlus,
  X,
} from "lucide-react";
import {
  PHONE_DROP_CONVERSATION_ID,
  type ContactDto,
  ContactRequestResultDto,
  ContactRequestsOverviewDto,
  ConversationDto,
  ConversationAlertMode,
  PresenceInfoDto,
  SavedBookmarkDto,
  TimedMuteDto,
  TypingUserDto,
} from "../../lib/types";
import { extractErrorMessage } from "../../lib/client";
import {
  formatLastActiveLabel,
  formatSidebarTimestamp,
  getInitials,
  maskSpoilersInText,
} from "../../lib/formatting";
import {
  filterConversationsByTab,
  resolveUserDisplayName,
  type SidebarConversationFilter,
} from "../../lib/conversations";
import { ContextMenu } from "../common/ContextMenu";
import {
  filterConversations,
  getConversationTitle,
  getDraft,
  isConversationUnreadForDisplay,
  sortContactsForSidebar,
  sortConversationsForSidebar,
} from "../../lib/ui-polish";

import { SidebarRow } from "./SidebarRow";
import { buildConversationContextMenuItems } from "./sidebarContextMenu";
import {
  resolveEffectiveLastActive,
  useLastActiveByUser,
  useOnlineUserIdSet,
  usePresenceByUser,
} from "../../hooks/usePresenceAndTypingStore";

export type SidebarTab = "conversations" | "contacts" | "saved";

export { PREWARM_DWELL_MS, SidebarRow } from "./SidebarRow";
export { buildConversationContextMenuItems, type BuildConversationContextMenuOptions } from "./sidebarContextMenu";

const EMPTY_TYPING_USERS: TypingUserDto[] = [];

interface SidebarProps {
  currentUserId: string;
  contacts: ContactDto[];
  contactRequests?: ContactRequestsOverviewDto;
  conversations: ConversationDto[];
  selectedConversationId: string | null;
  onlineUserIds?: Set<string>;
  presenceByUser?: Record<string, PresenceInfoDto>;
  typingByConversation?: Record<string, TypingUserDto[]>;
  mutedConversationIds: string[];
  pinnedConversationIds?: string[];
  /** Conversations flagged "mark as unread" despite having zero real unread messages (issue #86). */
  manuallyUnreadConversationIds: string[];
  /** Unsent per-conversation composer drafts, so the preview line can surface "Draft: ..." (issue #84). */
  drafts: Record<string, string>;
  use24Hour?: boolean;
  statusDock?: ReactNode;
  activeTab: SidebarTab;
  onTabChange: (tab: SidebarTab) => void;
  onToggleMuted: (conversationId: string) => void;
  conversationAlertModes?: Record<string, ConversationAlertMode>;
  onSetConversationAlertMode?: (conversationId: string, mode: ConversationAlertMode) => void;
  onTogglePinned?: (conversationId: string) => void;
  onToggleManuallyUnread: (conversationId: string) => void;
  /** Bulk "mark all as read" action (issue #96) — clears every real and manually-flagged unread conversation. */
  onMarkAllRead: () => Promise<void>;
  onAddContactByUsername: (username: string) => Promise<ContactRequestResultDto | void>;
  onRespondContactRequest?: (requesterId: string, accept: boolean) => Promise<void>;
  onCancelContactRequest?: (recipientId: string) => Promise<void>;
  onRemoveContact?: (contactUserId: string) => Promise<void>;
  onBlockUser?: (targetUserId: string) => Promise<void>;
  onUnblockUser?: (targetUserId: string) => Promise<void>;
  onStartDirectChat: (contactUserId: string) => Promise<void>;
  onSelectConversation: (conversationId: string) => void;
  onOpenCreateGroup: () => void;
  onOpenGroupSettings?: (conversationId: string) => void;
  onLeaveGroup?: (conversationId: string) => void;
  savedBookmarks?: SavedBookmarkDto[];
  onJumpToBookmark?: (conversationId: string, messageId: string) => void;
  onRemoveBookmark?: (conversationId: string, messageId: string) => void;
  archivedConversationIds?: string[];
  timedMutes?: Record<string, TimedMuteDto>;
  onToggleArchived?: (conversationId: string) => void;
  onSetTimedMute?: (conversationId: string, durationHours: 1 | 8 | 24 | null) => void;
  onOpenNoteToSelf?: () => Promise<void>;
  contactNicknames?: Record<string, string>;
  defaultBlockedExpanded?: boolean;
  onEditNickname?: (target: {
    userId: string;
    originalDisplayName: string;
    username: string;
  }) => void;
  onPrewarmConversation?: (conversationId: string) => void;
  phoneDropPreview?: string;
  phoneDropTimestamp?: string | null;
  phoneDropUnreadCount?: number;
  hidePhoneDrop?: boolean;
  hideTabStrip?: boolean;
}

export const Sidebar = memo(function Sidebar({
  currentUserId,
  contacts,
  contactRequests = { incoming: [], outgoing: [], blocked: [] },
  conversations,
  selectedConversationId,
  onlineUserIds,
  presenceByUser,
  typingByConversation,
  mutedConversationIds,
  pinnedConversationIds = [],
  manuallyUnreadConversationIds,
  drafts,
  use24Hour = false,
  statusDock,
  activeTab,
  onTabChange,
  onToggleMuted,
  conversationAlertModes = {},
  onSetConversationAlertMode,
  onTogglePinned,
  onToggleManuallyUnread,
  onMarkAllRead,
  onAddContactByUsername,
  onRespondContactRequest,
  onCancelContactRequest,
  onRemoveContact,
  onBlockUser,
  onUnblockUser,
  onStartDirectChat,
  onSelectConversation,
  onOpenCreateGroup,
  onOpenGroupSettings,
  onLeaveGroup,
  savedBookmarks = [],
  onJumpToBookmark,
  onRemoveBookmark,
  archivedConversationIds = [],
  timedMutes = {},
  onToggleArchived,
  onSetTimedMute,
  onOpenNoteToSelf,
  contactNicknames,
  defaultBlockedExpanded = false,
  onEditNickname,
  onPrewarmConversation,
  phoneDropPreview = "Pair phone to start",
  phoneDropTimestamp = null,
  phoneDropUnreadCount = 0,
  hidePhoneDrop = false,
  hideTabStrip = false,
}: SidebarProps) {
  const storeOnlineUserIds = useOnlineUserIdSet();
  const storePresenceByUser = usePresenceByUser();
  const lastActiveByUser = useLastActiveByUser();
  const effectiveOnlineUserIds = onlineUserIds ?? storeOnlineUserIds;
  const effectivePresenceByUser = presenceByUser ?? storePresenceByUser;
  const [usernameInput, setUsernameInput] = useState("");
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [contactError, setContactError] = useState<string | null>(null);
  const [startingContactId, setStartingContactId] = useState<string | null>(null);
  const [busyContactActionId, setBusyContactActionId] = useState<string | null>(null);
  const [blockedExpanded, setBlockedExpanded] = useState(defaultBlockedExpanded);
  const [searching, setSearching] = useState(false);
  const [failedAvatars, setFailedAvatars] = useState<Set<string>>(new Set());
  const [conversationQuery, setConversationQuery] = useState("");
  const [convFilter, setConvFilter] = useState<SidebarConversationFilter>("all");
  const unreadCountId = useId();
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [menuState, setMenuState] = useState<{
    x: number;
    y: number;
    conv: ConversationDto;
  } | null>(null);
  const pinnedIds = pinnedConversationIds;

  const handleTogglePinned = useCallback(
    (e: React.MouseEvent, conversationId: string) => {
      e.preventDefault();
      e.stopPropagation();
      onTogglePinned?.(conversationId);
    },
    [onTogglePinned]
  );

  const handleToggleMuted = useCallback(
    (e: React.MouseEvent, conversationId: string) => {
      e.preventDefault();
      e.stopPropagation();
      onToggleMuted(conversationId);
    },
    [onToggleMuted]
  );

  const handleToggleManuallyUnread = useCallback(
    (e: React.MouseEvent, conversationId: string) => {
      e.preventDefault();
      e.stopPropagation();
      onToggleManuallyUnread(conversationId);
    },
    [onToggleManuallyUnread]
  );

  const handleOpenRowMenu = useCallback(
    (x: number, y: number, conv: ConversationDto) => {
      setMenuState({ x, y, conv });
    },
    []
  );

  const handleMarkAllRead = async () => {
    if (markingAllRead) return;
    setMarkingAllRead(true);
    try {
      await onMarkAllRead();
    } finally {
      setMarkingAllRead(false);
    }
  };

  const markAvatarFailed = useCallback((url: string) => {
    setFailedAvatars((prev) => {
      if (prev.has(url)) return prev;
      const next = new Set(prev);
      next.add(url);
      return next;
    });
  }, []);

  const handleAddContact = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = usernameInput.trim();
    if (!trimmed) return;
    setSearchError(null);
    setSearchNotice(null);
    setSearching(true);
    try {
      const res = await onAddContactByUsername(trimmed);
      setUsernameInput("");
      if (res && res.status === "pending") {
        setSearchNotice(`Contact request sent to @${res.contact.username}.`);
      }
    } catch (err) {
      setSearchError(extractErrorMessage(err));
    } finally {
      setSearching(false);
    }
  };

  const runContactAction = async (id: string, fn: () => Promise<void>) => {
    if (busyContactActionId) return;
    setContactError(null);
    setBusyContactActionId(id);
    try {
      await fn();
    } catch (err) {
      setContactError(extractErrorMessage(err));
    } finally {
      setBusyContactActionId(null);
    }
  };

  const handleStartDirectChat = async (contactId: string) => {
    if (startingContactId) return;
    setContactError(null);
    setStartingContactId(contactId);
    try {
      await onStartDirectChat(contactId);
    } catch (err) {
      setContactError(extractErrorMessage(err));
    } finally {
      setStartingContactId(null);
    }
  };

  const isConversationOnline = (conv: ConversationDto) => {
    if (conv.is_group) {
      return conv.members.some(
        (m) =>
          m.user_id !== currentUserId &&
          (m.is_online || effectiveOnlineUserIds.has(m.user_id))
      );
    }
    const peer = conv.members.find((m) => m.user_id !== currentUserId);
    return peer ? peer.is_online || effectiveOnlineUserIds.has(peer.user_id) : false;
  };

  const filteredConversations = useMemo(
    () => filterConversations(conversations, conversationQuery, currentUserId, contactNicknames),
    [conversations, conversationQuery, currentUserId, contactNicknames]
  );
  const visibleConversations = useMemo(
    () =>
      filterConversationsByTab(
        filteredConversations,
        convFilter,
        archivedConversationIds,
        manuallyUnreadConversationIds
      ),
    [filteredConversations, convFilter, archivedConversationIds, manuallyUnreadConversationIds]
  );
  const orderedConversations = useMemo(
    () => sortConversationsForSidebar(visibleConversations, pinnedIds),
    [visibleConversations, pinnedIds]
  );
  const archivedSet = useMemo(() => new Set(archivedConversationIds), [archivedConversationIds]);
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const mutedSet = useMemo(() => new Set(mutedConversationIds), [mutedConversationIds]);
  const manuallyUnreadSet = useMemo(
    () => new Set(manuallyUnreadConversationIds),
    [manuallyUnreadConversationIds]
  );
  const convById = useMemo(
    () => new Map(conversations.map((c) => [c.id, c])),
    [conversations]
  );
  const unreadConversationCount = useMemo(
    () =>
      conversations.filter(
        (c) => !archivedSet.has(c.id) && isConversationUnreadForDisplay(c, manuallyUnreadConversationIds)
      ).length + (!hidePhoneDrop && phoneDropUnreadCount > 0 ? 1 : 0),
    [conversations, archivedSet, manuallyUnreadConversationIds, hidePhoneDrop, phoneDropUnreadCount]
  );
  const showPhoneDropRow = useMemo(() => {
    if (hidePhoneDrop) return false;
    const matchesFilter =
      convFilter === "all" || (convFilter === "unread" && phoneDropUnreadCount > 0);
    if (!matchesFilter) return false;
    const q = conversationQuery.trim().toLowerCase();
    return q.length === 0 || "phone drop".includes(q);
  }, [hidePhoneDrop, convFilter, phoneDropUnreadCount, conversationQuery]);
  const archivedCount = useMemo(
    () => conversations.filter((c) => archivedSet.has(c.id)).length,
    [conversations, archivedSet]
  );

  const conversationsTabRef = useRef<HTMLButtonElement>(null);
  const contactsTabRef = useRef<HTMLButtonElement>(null);
  const savedTabRef = useRef<HTMLButtonElement>(null);

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const order: SidebarTab[] = ["conversations", "contacts", "saved"];
    const idx = order.indexOf(activeTab);
    let nextTab: SidebarTab | null = null;
    if (e.key === "ArrowRight") {
      nextTab = order[(idx + 1) % order.length];
    } else if (e.key === "ArrowLeft") {
      nextTab = order[(idx - 1 + order.length) % order.length];
    } else if (e.key === "Home") {
      nextTab = "conversations";
    } else if (e.key === "End") {
      nextTab = "saved";
    }
    if (!nextTab) return;
    e.preventDefault();
    onTabChange(nextTab);
    if (nextTab === "conversations") {
      conversationsTabRef.current?.focus();
    } else if (nextTab === "contacts") {
      contactsTabRef.current?.focus();
    } else {
      savedTabRef.current?.focus();
    }
  };

  const orderedContacts = useMemo(
    () => sortContactsForSidebar(contacts, effectiveOnlineUserIds),
    [contacts, effectiveOnlineUserIds]
  );

  return (
    <div className="flex flex-col h-full min-w-0">
      <div className="px-3 pt-3 shrink-0">
        <div className="flex items-center justify-between mb-2">
          <h1 className="text-[0.9375rem] leading-5 font-semibold tracking-tight">Vault</h1>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onOpenCreateGroup}
              className="ui-icon-btn hover:bg-[var(--accent-primary)]/10 hover:text-[var(--accent-text)]"
              title="Create group chat"
            >
              <MessageSquarePlus className="w-4 h-4" />
            </button>
          </div>
        </div>

        {!hideTabStrip && (
          <div
            role="tablist"
            aria-label="Sidebar view"
            className="grid grid-cols-3 border-b border-[var(--border-subtle)] -mx-3 px-3 text-xs"
          >
          <button
            ref={conversationsTabRef}
            id="sidebar-tab-conversations"
            type="button"
            role="tab"
            aria-selected={activeTab === "conversations"}
            aria-controls="sidebar-panel-conversations"
            tabIndex={activeTab === "conversations" ? 0 : -1}
            onClick={() => onTabChange("conversations")}
            onKeyDown={handleTabKeyDown}
            className={`ui-focus-ring-inset inline-flex items-center justify-center gap-1.5 min-w-0 min-h-8 px-2 py-1.5 border-b-2 transition-colors ${
              activeTab === "conversations"
                ? "border-[var(--accent-primary)] text-[var(--text-primary)] font-semibold"
                : "border-transparent text-[var(--text-muted)] font-medium hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="truncate">Chats</span>
            {unreadConversationCount > 0 && (
              <span
                className={`shrink-0 px-1.5 rounded-full text-xs font-semibold tabular-nums ${
                  activeTab === "conversations"
                    ? "bg-[var(--accent-primary)] text-white"
                    : "bg-[var(--bg-surface)] text-[var(--text-muted)]"
                }`}
              >
                {unreadConversationCount > 99 ? "99+" : unreadConversationCount}
              </span>
            )}
          </button>
          <button
            ref={contactsTabRef}
            id="sidebar-tab-contacts"
            type="button"
            role="tab"
            aria-selected={activeTab === "contacts"}
            aria-controls="sidebar-panel-contacts"
            tabIndex={activeTab === "contacts" ? 0 : -1}
            onClick={() => onTabChange("contacts")}
            onKeyDown={handleTabKeyDown}
            className={`ui-focus-ring-inset inline-flex items-center justify-center min-w-0 min-h-8 px-2 py-1.5 border-b-2 tabular-nums transition-colors ${
              activeTab === "contacts"
                ? "border-[var(--accent-primary)] text-[var(--text-primary)] font-semibold"
                : "border-transparent text-[var(--text-muted)] font-medium hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="truncate">Contacts ({contacts.length})</span>
            {contactRequests.incoming.length > 0 && (
              <span
                className="ml-1.5 shrink-0 px-1.5 rounded-full text-xs font-semibold tabular-nums bg-[var(--accent-primary)] text-white"
              >
                {contactRequests.incoming.length}
              </span>
            )}
          </button>
          <button
            ref={savedTabRef}
            id="sidebar-tab-saved"
            type="button"
            role="tab"
            aria-selected={activeTab === "saved"}
            aria-controls="sidebar-panel-saved"
            tabIndex={activeTab === "saved" ? 0 : -1}
            onClick={() => onTabChange("saved")}
            onKeyDown={handleTabKeyDown}
            className={`ui-focus-ring-inset inline-flex items-center justify-center gap-1 min-w-0 min-h-8 px-2 py-1.5 border-b-2 transition-colors ${
              activeTab === "saved"
                ? "border-[var(--accent-primary)] text-[var(--text-primary)] font-semibold"
                : "border-transparent text-[var(--text-muted)] font-medium hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="truncate">Saved</span>
            {savedBookmarks.length > 0 && (
              <span
                className={`shrink-0 px-1.5 rounded-full text-xs font-semibold tabular-nums ${
                  activeTab === "saved"
                    ? "bg-[var(--accent-primary)] text-white"
                    : "bg-[var(--bg-surface)] text-[var(--text-muted)]"
                }`}
              >
                {savedBookmarks.length}
              </span>
            )}
          </button>
          </div>
        )}
      </div>

      {activeTab === "contacts" ? (
        <div
          id="sidebar-panel-contacts"
          role="tabpanel"
          aria-labelledby="sidebar-tab-contacts"
          className="flex-1 flex flex-col min-h-0 overflow-hidden"
        >
          <div className="p-3 border-b border-[var(--border-subtle)] shrink-0">
            <form onSubmit={handleAddContact} className="flex gap-1.5">
              <div className="relative flex-1 min-w-0">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={usernameInput}
                  onChange={(e) => setUsernameInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && usernameInput !== "") {
                      e.preventDefault();
                      e.stopPropagation();
                      setUsernameInput("");
                    }
                  }}
                  placeholder="Exact username..."
                  aria-label="Add contact by exact username"
                  className="ui-input w-full min-w-0 pl-8 pr-8 py-1.5 text-xs"
                />
                {usernameInput !== "" && (
                  <button
                    type="button"
                    onClick={() => setUsernameInput("")}
                    aria-label="Clear username input"
                    className="ui-icon-btn-sm absolute right-1 top-1/2 -translate-y-1/2"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
              <button
                type="submit"
                disabled={searching || !usernameInput.trim()}
                className="ui-btn-primary !min-h-8 shrink-0 px-2.5 py-1.5 text-xs gap-1"
                title="Send Request"
                aria-label="Send Request"
              >
                <UserPlus className="w-3.5 h-3.5" />
              </button>
            </form>
            {searchNotice && (
              <p className="mt-1.5 text-xs text-[var(--accent-text)]">{searchNotice}</p>
            )}
            {searchError && (
              <p className="mt-1.5 text-xs text-[var(--status-alert-text)]">{searchError}</p>
            )}
            {contactError && (
              <p className="mt-1.5 text-xs text-[var(--status-alert-text)]">{contactError}</p>
            )}
          </div>
          {onOpenNoteToSelf && (
            <div className="px-2 pt-2 shrink-0">
              <button
                type="button"
                onClick={() => void onOpenNoteToSelf()}
                className="ui-focus-ring-inset w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-[var(--bg-hover)] text-left transition-colors"
              >
                <span className="w-8 h-8 rounded-full bg-[var(--accent-primary)]/15 text-[var(--accent-text)] flex items-center justify-center shrink-0">
                  <NotebookPen className="w-4 h-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[0.84375rem] leading-5 font-semibold truncate">Note to Self</span>
                  <span className="block text-xs text-[var(--text-muted)] truncate">
                    Personal encrypted space
                  </span>
                </span>
              </button>
            </div>
          )}

          <div className="flex-1 overflow-y-auto overflow-x-hidden px-2 py-2 space-y-3">
            {contactRequests.incoming.length > 0 && (
              <div>
                <div className="px-2 pb-1 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] tabular-nums">
                  Pending Requests ({contactRequests.incoming.length})
                </div>
                <div className="space-y-1">
                  {contactRequests.incoming.map((req) => (
                    <div
                      key={`in-${req.user_id}`}
                      className="flex items-center gap-2 px-2.5 py-2 rounded-xl bg-[var(--bg-canvas)]/60 border border-[var(--border-default)]"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="text-[0.84375rem] leading-5 font-semibold truncate">
                          {resolveUserDisplayName(req.user_id, req.display_name, contactNicknames)}
                        </div>
                        <div className="text-xs text-[var(--text-muted)] truncate">@{req.username}</div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {onRespondContactRequest && (
                          <>
                            <button
                              type="button"
                              disabled={busyContactActionId !== null}
                              onClick={() =>
                                void runContactAction(req.user_id, () =>
                                  onRespondContactRequest(req.user_id, true)
                                )
                              }
                              title="Accept request"
                              aria-label={`Accept ${req.username}`}
                              className="ui-btn-primary !min-h-7 !min-w-7 p-1.5"
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={busyContactActionId !== null}
                              onClick={() =>
                                void runContactAction(req.user_id, () =>
                                  onRespondContactRequest(req.user_id, false)
                                )
                              }
                              title="Decline request"
                              aria-label={`Decline ${req.username}`}
                              className="ui-btn-secondary !min-h-7 !min-w-7 p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                        {onBlockUser && (
                          <button
                            type="button"
                            disabled={busyContactActionId !== null}
                            onClick={() =>
                              void runContactAction(req.user_id, () => onBlockUser(req.user_id))
                            }
                            title="Block user"
                            aria-label={`Block ${req.username}`}
                            className="ui-icon-btn-sm !text-[var(--status-alert-text)] hover:!bg-[var(--status-alert)]/10"
                          >
                            <Ban className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {contactRequests.outgoing.length > 0 && (
              <div>
                <div className="px-2 pb-1 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] tabular-nums">
                  Sent Requests ({contactRequests.outgoing.length})
                </div>
                <div className="space-y-1">
                  {contactRequests.outgoing.map((req) => (
                    <div
                      key={`out-${req.user_id}`}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-[var(--bg-canvas)]/40 border border-[var(--border-default)]"
                    >
                      <div className="min-w-0">
                        <div className="text-[0.84375rem] leading-5 font-semibold truncate">
                          {resolveUserDisplayName(req.user_id, req.display_name, contactNicknames)}
                        </div>
                        <div className="text-xs text-[var(--text-muted)] truncate">@{req.username}</div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="text-xs text-[var(--text-muted)]">Pending</span>
                        {onCancelContactRequest && (
                          <button
                            type="button"
                            disabled={busyContactActionId !== null}
                            onClick={() =>
                              void runContactAction(req.user_id, () =>
                                onCancelContactRequest(req.user_id)
                              )
                            }
                            title="Cancel request"
                            aria-label={`Cancel request to ${req.username}`}
                            className="ui-btn-secondary !min-h-7 px-2 py-0.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-0.5">
              {orderedContacts.length === 0 ? (
                <div className="px-3 py-6 text-xs text-center text-[var(--text-muted)]">
                  No mutual contacts yet. Send a contact request by exact username above.
                </div>
              ) : (
                orderedContacts.map((c) => {
                  const online = c.is_online || effectiveOnlineUserIds.has(c.id);
                  const showAvatar = Boolean(c.avatar_url && !failedAvatars.has(c.avatar_url));
                  const resolvedName = resolveUserDisplayName(c.id, c.display_name, contactNicknames);
                  return (
                    <div
                      key={c.id}
                      className="group relative flex items-center rounded-xl hover:bg-[var(--bg-hover)] active:bg-[var(--bg-hover-strong)] transition-colors"
                    >
                      <button
                        type="button"
                        disabled={startingContactId !== null}
                        onClick={() => handleStartDirectChat(c.id)}
                        className="ui-focus-ring-inset flex-1 flex items-center gap-3 min-w-0 px-2.5 py-2 rounded-xl disabled:opacity-50 text-left"
                        title={`Chat with ${resolvedName} (@${c.username})`}
                      >
                        <div className="relative shrink-0">
                          {showAvatar && c.avatar_url ? (
                            <ResolvedImage
                              src={c.avatar_url}
                              alt={resolvedName}
                              decoding="async"
                              onError={() => markAvatarFailed(c.avatar_url!)}
                              className="w-9 h-9 rounded-full object-cover"
                            />
                          ) : (
                            <div className="w-9 h-9 rounded-full bg-[var(--accent-primary)]/20 text-[var(--accent-text)] text-xs font-semibold flex items-center justify-center">
                              {getInitials(resolvedName)}
                            </div>
                          )}
                          <span
                            className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full ring-2 ring-[var(--bg-surface)] ${
                              online ? "bg-[var(--status-online)]" : "bg-[var(--status-offline)]"
                            }`}
                          />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="text-[0.84375rem] leading-5 font-semibold truncate">{resolvedName}</div>
                          <div className="text-xs text-[var(--text-muted)] truncate">
                            {(() => {
                              const lastActiveRaw = resolveEffectiveLastActive(
                                c.id,
                                lastActiveByUser,
                                effectivePresenceByUser[c.id]?.last_active_at,
                                c.last_active_at
                              );
                              const lastActive = !online ? formatLastActiveLabel(lastActiveRaw) : null;
                              return lastActive ? `@${c.username} · ${lastActive}` : `@${c.username}`;
                            })()}
                          </div>
                        </div>
                      </button>
                      {(onEditNickname || onRemoveContact || onBlockUser) && (
                        <div className="flex items-center gap-0.5 pr-1.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                          {onEditNickname && (
                            <button
                              type="button"
                              onClick={() =>
                                onEditNickname({
                                  userId: c.id,
                                  originalDisplayName: c.display_name,
                                  username: c.username,
                                })
                              }
                              title="Set local nickname"
                              aria-label={`Set local nickname for ${c.username}`}
                              className="ui-icon-btn-sm px-2 text-xs font-medium hover:!text-[var(--accent-text)] hover:!bg-[var(--bg-surface-elevated)]"
                            >
                              {contactNicknames?.[c.id] ? "Edit" : "Nick"}
                            </button>
                          )}
                          {onRemoveContact && (
                            <button
                              type="button"
                              disabled={busyContactActionId !== null}
                              onClick={() =>
                                void runContactAction(c.id, () => onRemoveContact(c.id))
                              }
                              title="Remove contact"
                              aria-label={`Remove ${c.username}`}
                              className="ui-icon-btn-sm hover:!bg-[var(--bg-surface-elevated)]"
                            >
                              <UserMinus className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {onBlockUser && (
                            <button
                              type="button"
                              disabled={busyContactActionId !== null}
                              onClick={() =>
                                void runContactAction(c.id, () => onBlockUser(c.id))
                              }
                              title="Block user"
                              aria-label={`Block ${c.username}`}
                              className="ui-icon-btn-sm !text-[var(--status-alert-text)] hover:!bg-[var(--status-alert)]/10"
                            >
                              <Ban className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {contactRequests.blocked.length > 0 && (
              <div className="pt-2 border-t border-[var(--border-subtle)]">
                <button
                  type="button"
                  onClick={() => setBlockedExpanded((v) => !v)}
                  aria-expanded={blockedExpanded}
                  className="ui-focus-ring w-full flex items-center justify-between px-2 py-1.5 rounded-lg text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)] tabular-nums"
                >
                  <span>Blocked Users ({contactRequests.blocked.length})</span>
                  {blockedExpanded ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                </button>
                {blockedExpanded && (
                  <div className="mt-1 space-y-1">
                    {contactRequests.blocked.map((b) => (
                      <div
                        key={`blk-${b.user_id}`}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-[var(--bg-canvas)]/40 border border-[var(--border-default)]"
                      >
                        <div className="min-w-0">
                          <div className="text-[0.84375rem] leading-5 font-semibold truncate">
                            {resolveUserDisplayName(b.user_id, b.display_name, contactNicknames)}
                          </div>
                          <div className="text-xs text-[var(--text-muted)] truncate">@{b.username}</div>
                        </div>
                        {onUnblockUser && (
                          <button
                            type="button"
                            disabled={busyContactActionId !== null}
                            onClick={() =>
                              void runContactAction(b.user_id, () => onUnblockUser(b.user_id))
                            }
                            className="ui-btn-secondary ui-btn-sm shrink-0"
                          >
                            Unblock
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      ) : activeTab === "saved" ? (
        <div
          id="sidebar-panel-saved"
          role="tabpanel"
          aria-labelledby="sidebar-tab-saved"
          className="flex-1 overflow-y-auto overflow-x-hidden px-3 py-3 space-y-2"
        >
          {savedBookmarks.length === 0 ? (
            <div className="py-10 px-4 text-center space-y-1">
              <Bookmark className="w-6 h-6 mx-auto text-[var(--text-muted)] opacity-60" />
              <p className="text-xs font-medium text-[var(--text-muted)]">
                No saved messages yet.
              </p>
              <p className="text-xs text-[var(--text-muted)]">
                Save any verified message to access it quickly from here.
              </p>
            </div>
          ) : (
            savedBookmarks.map((b) => {
              const bookmarkConv = convById.get(b.conversation_id);
              const bookmarkConvTitle = bookmarkConv
                ? getConversationTitle(bookmarkConv, currentUserId, contactNicknames)
                : b.conversation_title;
              return (
              <div
                key={b.message_id}
                className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-canvas)]/60 p-2.5 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
                  <span className="truncate font-semibold text-[var(--text-primary)]">
                    {bookmarkConvTitle}
                  </span>
                  <span className="shrink-0 tabular-nums">{formatSidebarTimestamp(b.saved_at)}</span>
                </div>
                <p className="text-xs text-[var(--text-muted)] truncate">
                  {resolveUserDisplayName(b.sender_id, b.sender_display_name, contactNicknames)}
                </p>
                <p className="text-xs text-[var(--text-primary)] line-clamp-2 break-words">
                  {(b.text_preview ? maskSpoilersInText(b.text_preview) : null) ||
                    (b.attachment_is_spoiler
                      ? b.attachment_file_name || "[Spoiler photo]"
                      : b.attachment_file_name
                      ? `Attachment: ${b.attachment_file_name}`
                      : "Encrypted message")}
                </p>
                <div className="flex items-center justify-end gap-2 pt-0.5">
                  {onJumpToBookmark && (
                    <button
                      type="button"
                      onClick={() => onJumpToBookmark(b.conversation_id, b.message_id)}
                      className="ui-btn-ghost ui-btn-sm !text-[var(--accent-text)] hover:!bg-[var(--accent-primary)]/10"
                    >
                      Jump
                    </button>
                  )}
                  {onRemoveBookmark && (
                    <button
                      type="button"
                      onClick={() => onRemoveBookmark(b.conversation_id, b.message_id)}
                      className="ui-btn-ghost ui-btn-sm hover:!text-[var(--status-alert-text)] hover:!bg-[var(--status-alert)]/10"
                    >
                      Unsave
                    </button>
                  )}
                </div>
              </div>
            );
            })
          )}
        </div>
      ) : (
        <div
          id="sidebar-panel-conversations"
          role="tabpanel"
          aria-labelledby="sidebar-tab-conversations"
          className="flex-1 overflow-y-auto overflow-x-hidden px-2 py-2 space-y-0.5"
        >
          <div className="px-2 pb-1.5 flex items-center gap-1.5">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                id="sidebar-conversation-filter"
                value={conversationQuery}
                onChange={(e) => setConversationQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && conversationQuery !== "") {
                    e.preventDefault();
                    e.stopPropagation();
                    setConversationQuery("");
                  }
                }}
                placeholder="Filter conversations..."
                aria-label="Filter conversations"
                className="ui-input w-full pl-8 pr-8 py-1.5 text-xs"
              />
              {conversationQuery !== "" && (
                <button
                  type="button"
                  onClick={() => setConversationQuery("")}
                  aria-label="Clear conversation filter"
                  className="ui-icon-btn-sm absolute right-1 top-1/2 -translate-y-1/2"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => void handleMarkAllRead()}
              disabled={unreadConversationCount === 0 || markingAllRead}
              title="Mark all conversations as read"
              className="ui-icon-btn shrink-0 hover:text-[var(--accent-text)]"
            >
              <CheckCheck className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="px-2 pb-2 flex items-center gap-1 flex-wrap" role="group" aria-label="Conversation filters">
            {(
              [
                { id: "all", label: "All" },
                { id: "unread", label: unreadConversationCount > 0 ? `Unread (${unreadConversationCount})` : "Unread" },
                { id: "groups", label: "Groups" },
                { id: "archived", label: archivedCount > 0 ? `Archived (${archivedCount})` : "Archived" },
              ] as const
            ).map((pill) => (
              <button
                key={pill.id}
                type="button"
                aria-pressed={convFilter === pill.id}
                aria-label={pill.id === "unread" ? "Unread conversations only" : undefined}
                aria-describedby={pill.id === "unread" ? unreadCountId : undefined}
                onClick={() => setConvFilter(pill.id)}
                className={`ui-focus-ring motion-safe:active:scale-[0.97] min-h-7 px-2.5 py-0.5 rounded-full text-xs font-medium tabular-nums transition-colors ${
                  convFilter === pill.id
                    ? "bg-[var(--accent-primary)] text-white"
                    : "bg-[var(--bg-canvas)] border border-[var(--border-default)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                {pill.label}
              </button>
            ))}
            <span id={unreadCountId} hidden>
              {unreadConversationCount} unread {unreadConversationCount === 1 ? "conversation" : "conversations"}
            </span>
          </div>
          <div className="px-2 py-1 flex items-center justify-between text-xs font-medium uppercase tracking-wider text-[var(--text-muted)]">
            <span>{convFilter === "archived" ? "Archived" : "Conversations"}</span>
            {onOpenNoteToSelf && !conversations.some((c) => c.is_self) && (
              <button
                type="button"
                onClick={() => void onOpenNoteToSelf()}
                className="ui-focus-ring inline-flex items-center gap-1 min-h-7 px-1.5 normal-case tracking-normal font-medium text-xs text-[var(--accent-text)] hover:underline rounded"
                title="Open Note to Self"
              >
                <NotebookPen className="w-3 h-3" />
                Note to Self
              </button>
            )}
          </div>
          {showPhoneDropRow && (
            <div className="relative group">
              <button
                type="button"
                onClick={() => onSelectConversation(PHONE_DROP_CONVERSATION_ID)}
                aria-current={
                  selectedConversationId === PHONE_DROP_CONVERSATION_ID ? "true" : undefined
                }
                className={`ui-focus-ring-inset w-full text-left px-2.5 py-2 rounded-xl border flex items-center gap-2.5 transition-colors ${
                  selectedConversationId === PHONE_DROP_CONVERSATION_ID
                    ? "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-primary)]"
                    : "border-transparent hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"
                }`}
              >
                <div className="relative shrink-0">
                  <div className="w-9 h-9 rounded-full bg-[var(--accent-primary)]/20 text-[var(--accent-text)] flex items-center justify-center">
                    <Smartphone className="w-4 h-4" />
                  </div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1 min-w-0">
                      <span className="text-[0.84375rem] leading-5 font-semibold truncate">
                        Phone Drop
                      </span>
                      <Timer className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                    </span>
                    {phoneDropTimestamp && (
                      <span className="text-xs text-[var(--text-muted)] shrink-0 tabular-nums">
                        {formatSidebarTimestamp(phoneDropTimestamp, new Date(), use24Hour)}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 mt-0.5">
                    <span className="text-xs text-[var(--text-muted)] truncate">
                      {phoneDropPreview}
                    </span>
                    {phoneDropUnreadCount > 0 && (
                      <span className="shrink-0 min-w-5 h-5 px-1.5 rounded-full bg-[var(--accent-primary)] text-white text-xs font-semibold inline-flex items-center justify-center tabular-nums">
                        {phoneDropUnreadCount > 99 ? "99+" : phoneDropUnreadCount}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            </div>
          )}
          {conversations.length === 0 && !showPhoneDropRow ? (
            <div className="px-3 py-6 text-xs text-center text-[var(--text-muted)]">
              No conversations yet. Select a contact or create a group.
            </div>
          ) : filteredConversations.length === 0 && !showPhoneDropRow ? (
            <div className="px-3 py-6 text-xs text-center text-[var(--text-muted)]">
              No conversations match "{conversationQuery.trim()}".
            </div>
          ) : orderedConversations.length === 0 && !showPhoneDropRow ? (
            <div className="px-3 py-6 text-xs text-center text-[var(--text-muted)]">
              {convFilter === "unread"
                ? "No unread conversations."
                : convFilter === "groups"
                ? "No group conversations."
                : convFilter === "archived"
                ? "No archived conversations."
                : "No active conversations."}
            </div>
          ) : (
          orderedConversations.map((conv) => {
            const peer = !conv.is_group
              ? conv.members.find((m) => m.user_id !== currentUserId)
              : undefined;
            const peerPres = peer ? effectivePresenceByUser[peer.user_id] : undefined;
            const peerAvailability: PresenceInfoDto["availability"] = peer
              ? peerPres
                ? peerPres.availability
                : peer.is_online || effectiveOnlineUserIds.has(peer.user_id)
                ? peer.availability !== "offline"
                  ? peer.availability
                  : "available"
                : "offline"
              : "offline";

            return (
              <SidebarRow
                key={conv.id}
                conv={conv}
                currentUserId={currentUserId}
                active={conv.id === selectedConversationId}
                online={isConversationOnline(conv)}
                typingUsers={
                  typingByConversation
                    ? typingByConversation[conv.id] ?? EMPTY_TYPING_USERS
                    : undefined
                }
                peerAvailability={peerAvailability}
                isPinned={pinnedSet.has(conv.id)}
                isMuted={mutedSet.has(conv.id)}
                isManuallyUnread={manuallyUnreadSet.has(conv.id)}
                draftText={getDraft(drafts, conv.id)}
                use24Hour={use24Hour}
                contactNicknames={contactNicknames}
                groupAvatarFailed={Boolean(conv.avatar_url && failedAvatars.has(conv.avatar_url))}
                peerAvatarFailed={Boolean(peer?.avatar_url && failedAvatars.has(peer.avatar_url))}
                onSelectConversation={onSelectConversation}
                onToggleMuted={handleToggleMuted}
                onToggleManuallyUnread={handleToggleManuallyUnread}
                onTogglePinned={handleTogglePinned}
                onOpenContextMenu={handleOpenRowMenu}
                onAvatarError={markAvatarFailed}
                onPrewarmConversation={onPrewarmConversation}
              />
            );
          })
        )}
        </div>
      )}
      {statusDock}
      {menuState && (() => {
        const { conv } = menuState;
        const isMuted = mutedSet.has(conv.id);
        const items = buildConversationContextMenuItems({
          conv,
          isPinned: pinnedSet.has(conv.id),
          isMuted,
          isManuallyUnread: manuallyUnreadSet.has(conv.id),
          isArchived: archivedSet.has(conv.id),
          timedMute: timedMutes[conv.id],
          alertMode: conversationAlertModes[conv.id] ?? (isMuted ? "muted" : "all"),
          onToggleManuallyUnread,
          onToggleMuted,
          onTogglePinned,
          onToggleArchived,
          onSetTimedMute,
          onSetConversationAlertMode,
          onOpenGroupSettings,
          onLeaveGroup,
        });
        return (
          <ContextMenu
            x={menuState.x}
            y={menuState.y}
            items={items}
            onClose={() => setMenuState(null)}
            ariaLabel="Conversation actions"
          />
        );
      })()}
    </div>
  );
});
