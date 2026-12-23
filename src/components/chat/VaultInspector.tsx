import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { ResolvedImage } from "../common/ResolvedImage";
import {
  ChevronDown,
  ChevronRight,
  Image as ImageIcon,
  Pin,
  Settings2,
  ShieldCheck,
  Timer,
  Trophy,
  Users,
  X,
} from "lucide-react";
import {
  formatDisappearingTimerLongLabel,
  formatLastActiveLabel,
  getInitials,
  maskSpoilersInText,
} from "../../lib/formatting";
const EmojiPickerPopover = lazy(() =>
  import("../common/EmojiPickerPopover").then((m) => ({ default: m.EmojiPickerPopover }))
);
import { formatTimedMuteRemaining, getPresenceMeta, resolveUserDisplayName } from "../../lib/conversations";
import { extractErrorMessage, isPwaClient, zahooClient } from "../../lib/client";
import { useEscapeLayer } from "../../hooks/useDialogFocusAndEscape";
import {
  resolveEffectiveLastActive,
  useLastActiveByUser,
  useOnlineUserIdSet,
  usePresenceByUser,
} from "../../hooks/usePresenceAndTypingStore";
import type {
  ConversationAlertMode,
  ConversationDto,
  ConversationLeaderboardDto,
  ConversationSharedItemsDto,
  MessageDto,
  PinnedMessageDto,
  PresenceInfoDto,
  SharedFileItemDto,
  SharedLinkItemDto,
  SharedMediaItemDto,
  TimedMuteDto,
} from "../../lib/types";
import { PinnedMessagesView } from "./PinnedMessagesView";
import { VaultSharedItemsSection } from "./VaultSharedItemsSection";
import type { ProfilePreviewTarget } from "../common/UserProfileCard";

function extractHttpUrlsClient(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"'`]+/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let url of matches) {
    url = url.replace(/[.,:;!?]+$/, "");
    if (url.length > 8 && !seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

export function computeSharedMediaRevision(messages: MessageDto[]): string {
  let count = 0;
  let lastKey = "";
  for (const m of messages) {
    if (m.status !== "verified" || m.is_removed) continue;
    const hasAttachment = m.attachment !== null;
    const hasLink =
      !hasAttachment && Boolean(m.text && /https?:\/\/[^\s<>"'`]+/.test(m.text));
    if (hasAttachment || hasLink) {
      count += 1;
      lastKey = `${m.id}:${m.edited_at ?? m.created_at}`;
    }
  }
  return `${count}:${lastKey}`;
}

export function computeLeaderboardRevision(messages: MessageDto[]): string {
  let count = 0;
  let lastKey = "";
  for (const m of messages) {
    if (m.pending || m.status !== "verified" || m.is_removed || m.system_notice) continue;
    count += 1;
    lastKey = m.id;
  }
  return `${count}:${lastKey}`;
}

function LeaderboardAvatar({
  avatarUrl,
  displayName,
}: {
  avatarUrl: string | null;
  displayName: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);
  if (avatarUrl && !failed) {
    return (
      <ResolvedImage
        src={avatarUrl}
        alt={displayName}
        decoding="async"
        onError={() => setFailed(true)}
        className="w-6 h-6 rounded-full object-cover shrink-0 border border-[var(--border-hairline)]"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="w-6 h-6 rounded-full bg-[var(--accent-primary)]/15 text-[var(--accent-text)] text-xs font-semibold flex items-center justify-center shrink-0"
    >
      {getInitials(displayName)}
    </span>
  );
}

interface VaultInspectorProps {
  open: boolean;
  conversation: ConversationDto;
  currentUserId: string;
  onlineUserIds?: Set<string>;
  presenceByUser?: Record<string, PresenceInfoDto>;
  messages: MessageDto[];
  pinnedMessages: PinnedMessageDto[];
  use24Hour?: boolean;
  spoilerResetVersion?: number;
  contactNicknames?: Record<string, string>;
  onEditNickname?: (target: {
    userId: string;
    originalDisplayName: string;
    username: string;
  }) => void;
  onClose: () => void;
  onJumpToMessage: (messageId: string) => void;
  onUnpinMessage: (messageId: string) => Promise<void>;
  onOpenGroupDrawer: () => void;
  alertMode?: ConversationAlertMode;
  onChangeAlertMode?: (mode: ConversationAlertMode) => void;
  timedMute?: TimedMuteDto;
  onSetTimedMute?: (durationHours: 1 | 8 | 24 | null) => void;
  onOpenLightbox?: (messageId: string) => void;
  onSharedMediaLoaded?: (media: SharedMediaItemDto[]) => void;
  onSetDisappearingTimer?: (ttlSeconds: number | null) => Promise<void>;
  onSetBackground?: (imageFilePath: string | null) => Promise<void>;
  quickSendEmoji?: string;
  onChangeQuickSendEmoji?: (emoji: string | null) => Promise<void>;
  initialLeaderboard?: ConversationLeaderboardDto | null;
  initialLeaderboardError?: string | null;
  onAvatarClick?: (target: ProfilePreviewTarget, anchorRect: DOMRect) => void;
}

export function VaultInspector({
  open,
  conversation,
  currentUserId,
  onlineUserIds,
  presenceByUser,
  messages,
  pinnedMessages,
  use24Hour = false,
  spoilerResetVersion = 0,
  contactNicknames,
  onEditNickname,
  onClose,
  onJumpToMessage,
  onUnpinMessage,
  onOpenGroupDrawer,
  alertMode = "all",
  onChangeAlertMode,
  timedMute,
  onSetTimedMute,
  onOpenLightbox,
  onSharedMediaLoaded,
  onSetDisappearingTimer,
  onSetBackground,
  quickSendEmoji = "👍",
  onChangeQuickSendEmoji,
  initialLeaderboard = null,
  initialLeaderboardError = null,
  onAvatarClick,
}: VaultInspectorProps) {
  const storeOnlineUserIds = useOnlineUserIdSet();
  const storePresenceByUser = usePresenceByUser();
  const lastActiveByUser = useLastActiveByUser();
  const effectiveOnlineUserIds = onlineUserIds ?? storeOnlineUserIds;
  const effectivePresenceByUser = presenceByUser ?? storePresenceByUser;
  const [safetyExpanded, setSafetyExpanded] = useState(
    () => conversation.is_group && conversation.needs_rekey
  );
  const [sharedItems, setSharedItems] = useState<ConversationSharedItemsDto | null>(null);
  const [leaderboard, setLeaderboard] = useState<ConversationLeaderboardDto | null>(initialLeaderboard);
  const [leaderboardLoading, setLeaderboardLoading] = useState(false);
  const [leaderboardError, setLeaderboardError] = useState<string | null>(initialLeaderboardError);
  const [timerBusy, setTimerBusy] = useState(false);
  const [timerError, setTimerError] = useState<string | null>(null);
  const [bgBusy, setBgBusy] = useState(false);
  const [bgError, setBgError] = useState<string | null>(null);
  const [quickSendPickerOpen, setQuickSendPickerOpen] = useState(false);
  const quickSendContainerRef = useRef<HTMLElement | null>(null);

  useEscapeLayer({
    active: open,
    onEscape: onClose,
  });

  useEscapeLayer({
    active: quickSendPickerOpen,
    onEscape: () => setQuickSendPickerOpen(false),
  });

  useEffect(() => {
    if (!quickSendPickerOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        quickSendContainerRef.current &&
        !quickSendContainerRef.current.contains(e.target as Node)
      ) {
        setQuickSendPickerOpen(false);
      }
    };
    const onBlur = () => setQuickSendPickerOpen(false);
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [quickSendPickerOpen]);
  const [quickSendBusy, setQuickSendBusy] = useState(false);
  const [isWideLayout, setIsWideLayout] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 1240px)").matches
      : true
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(min-width: 1240px)");
    setIsWideLayout(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setIsWideLayout(e.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  const sharedMediaRevision = useMemo(() => computeSharedMediaRevision(messages), [messages]);
  const leaderboardRevision = useMemo(() => computeLeaderboardRevision(messages), [messages]);

  useEffect(() => {
    setSafetyExpanded(conversation.is_group && conversation.needs_rekey);
    setSharedItems(null);
    setLeaderboard(null);
    setLeaderboardError(null);
    setLeaderboardLoading(false);
    setTimerError(null);
    setBgError(null);
  }, [conversation.id, conversation.is_group, conversation.needs_rekey]);

  useEffect(() => {
    if (!open || typeof zahooClient.conversationLeaderboard !== "function") return;
    let cancelled = false;
    setLeaderboardLoading(true);
    setLeaderboardError(null);
    zahooClient
      .conversationLeaderboard(conversation.id)
      .then((res) => {
        if (!cancelled) {
          setLeaderboard(res);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLeaderboardError(extractErrorMessage(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLeaderboardLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, conversation.id, leaderboardRevision, conversation.members.length]);

  useEffect(() => {
    if (!open || typeof zahooClient.conversationListSharedItems !== "function") return;
    let cancelled = false;
    zahooClient
      .conversationListSharedItems(conversation.id)
      .then((res) => {
        if (!cancelled) {
          setSharedItems(res);
          onSharedMediaLoaded?.(res.media);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, conversation.id, sharedMediaRevision, onSharedMediaLoaded]);

  const liveBlockedIds = useMemo(
    () =>
      new Set(
        messages
          .filter((m) => m.is_removed || m.status !== "verified")
          .map((m) => m.id)
      ),
    [messages]
  );

  const mediaMessages = useMemo(
    () =>
      messages.filter(
        (m) =>
          m.status === "verified" &&
          !m.is_removed &&
          m.attachment !== null &&
          m.attachment.kind !== "file"
      ),
    [messages]
  );

  const mergedMediaItems: SharedMediaItemDto[] = useMemo(() => {
    const byId = new Map<string, SharedMediaItemDto>();
    for (const m of mediaMessages) {
      const att = m.attachment!;
      byId.set(m.id, {
        message_id: m.id,
        sender_id: m.sender_id,
        sender_display_name: m.sender_display_name,
        created_at: m.created_at,
        file_name: att.file_name,
        mime_type: att.mime_type,
        size_bytes: att.size_bytes,
        kind: att.kind === "video" ? "video" : "image",
        is_spoiler: Boolean(att.is_spoiler),
        media_url: att.media_url ?? "",
      });
    }
    for (const item of sharedItems?.media ?? []) {
      if (!liveBlockedIds.has(item.message_id) && !byId.has(item.message_id)) {
        byId.set(item.message_id, item);
      }
    }
    return Array.from(byId.values()).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }, [mediaMessages, sharedItems, liveBlockedIds]);

  const mergedFileItems: SharedFileItemDto[] = useMemo(() => {
    const byId = new Map<string, SharedFileItemDto>();
    for (const m of messages) {
      if (
        m.status === "verified" &&
        !m.is_removed &&
        m.attachment &&
        m.attachment.kind === "file"
      ) {
        byId.set(m.id, {
          message_id: m.id,
          sender_id: m.sender_id,
          sender_display_name: m.sender_display_name,
          created_at: m.created_at,
          file_name: m.attachment.file_name,
          mime_type: m.attachment.mime_type,
          size_bytes: m.attachment.size_bytes,
          is_executable: m.attachment.is_executable,
        });
      }
    }
    for (const item of sharedItems?.files ?? []) {
      if (!liveBlockedIds.has(item.message_id) && !byId.has(item.message_id)) {
        byId.set(item.message_id, item);
      }
    }
    return Array.from(byId.values()).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }, [messages, sharedItems, liveBlockedIds]);

  const mergedLinkItems: SharedLinkItemDto[] = useMemo(() => {
    const byKey = new Map<string, SharedLinkItemDto>();
    const liveMessageIds = new Set(messages.map((m) => m.id));
    for (const m of messages) {
      if (m.status === "verified" && !m.is_removed && m.text) {
        for (const url of extractHttpUrlsClient(maskSpoilersInText(m.text))) {
          byKey.set(`${m.id}:${url}`, {
            message_id: m.id,
            sender_id: m.sender_id,
            sender_display_name: m.sender_display_name,
            created_at: m.created_at,
            url,
          });
        }
      }
    }
    for (const item of sharedItems?.links ?? []) {
      if (!liveMessageIds.has(item.message_id) && !liveBlockedIds.has(item.message_id)) {
        byKey.set(`${item.message_id}:${item.url}`, item);
      }
    }
    return Array.from(byKey.values()).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }, [messages, sharedItems, liveBlockedIds]);

  if (!open) return null;

  const content = (
    <aside
      aria-label="Vault Inspector"
      className="w-80 max-w-[calc(100vw-2rem)] shrink-0 h-full border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-col overflow-hidden"
    >
      <div className="h-14 shrink-0 px-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldCheck className="w-4 h-4 shrink-0 text-[var(--accent-text)]" />
          <h3 className="text-[0.9375rem] leading-5 font-semibold truncate">Vault Inspector</h3>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Vault Inspector"
          className="ui-icon-btn"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto divide-y divide-[var(--border-subtle)]">
        {conversation.is_group && (conversation.avatar_url || conversation.topic) && (
          <section className="p-4 flex items-center gap-3">
            {conversation.avatar_url ? (
              <ResolvedImage
                src={conversation.avatar_url}
                alt={conversation.name ?? "Group avatar"}
                decoding="async"
                className="w-10 h-10 rounded-full object-cover shrink-0 border border-[var(--border-default)]"
              />
            ) : (
              <div className="w-10 h-10 rounded-full bg-[var(--accent-primary)]/15 text-[var(--accent-text)] flex items-center justify-center shrink-0">
                <Users className="w-4 h-4" />
              </div>
            )}
            <div className="min-w-0">
              <div className="text-[0.84375rem] leading-5 font-semibold truncate">
                {conversation.name || "Untitled Group"}
              </div>
              {conversation.topic && (
                <p className="text-xs text-[var(--text-muted)] line-clamp-2 mt-0.5">
                  {conversation.topic}
                </p>
              )}
            </div>
          </section>
        )}

        {!conversation.is_self && (
          <section className="p-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] flex items-center gap-1.5">
                  <Timer className="w-3.5 h-3.5" />
                  Disappearing messages
                </h4>
                <p className="text-xs text-[var(--text-muted)]">
                  Applies to newly sent messages only
                </p>
              </div>
              {onSetDisappearingTimer &&
              (!conversation.is_group || conversation.host_id === currentUserId) ? (
                <select
                  aria-label="Disappearing messages timer"
                  disabled={timerBusy}
                  value={
                    conversation.disappearing_ttl_seconds == null
                      ? "off"
                      : String(conversation.disappearing_ttl_seconds)
                  }
                  onChange={async (e) => {
                    const raw = e.target.value;
                    const nextTtl = raw === "off" ? null : Number(raw);
                    setTimerError(null);
                    setTimerBusy(true);
                    try {
                      await onSetDisappearingTimer(nextTtl);
                    } catch (err) {
                      setTimerError(extractErrorMessage(err));
                    } finally {
                      setTimerBusy(false);
                    }
                  }}
                  className="ui-input px-2 py-1 text-xs font-medium disabled:opacity-50"
                >
                  <option value="off">Off</option>
                  <option value="3600">1 hour</option>
                  <option value="86400">24 hours</option>
                  <option value="604800">7 days</option>
                </select>
              ) : (
                <span className="text-xs font-medium text-[var(--text-primary)]">
                  {formatDisappearingTimerLongLabel(conversation.disappearing_ttl_seconds)}
                </span>
              )}
            </div>
            {conversation.is_group && conversation.host_id !== currentUserId && (
              <p className="text-xs text-[var(--text-muted)]">
                Only the group host can change disappearing messages.
              </p>
            )}
            {timerError && (
              <p className="text-xs text-[var(--status-alert-text)]" role="alert">
                {timerError}
              </p>
            )}
          </section>
        )}

        {onSetBackground && (
          <section className="p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] flex items-center gap-1.5">
                  <ImageIcon className="w-3.5 h-3.5" />
                  Chat background
                </h4>
                <p className="text-xs text-[var(--text-muted)]">
                  End-to-end encrypted for this chat
                </p>
              </div>
              {conversation.background_url && (
                <ResolvedImage
                  src={conversation.background_url}
                  alt="Current chat background preview"
                  decoding="async"
                  className="w-14 h-9 rounded-lg object-cover shrink-0 border border-[var(--border-default)]"
                />
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={bgBusy}
                onClick={async () => {
                  const filePath = await zahooClient.pickBackgroundImageFile();
                  if (!filePath) return;
                  setBgError(null);
                  setBgBusy(true);
                  try {
                    await onSetBackground(filePath);
                  } catch (err) {
                    setBgError(extractErrorMessage(err));
                  } finally {
                    setBgBusy(false);
                  }
                }}
                className="ui-btn-secondary px-2.5 py-1.5 text-xs"
              >
                {conversation.background_url ? "Change background" : "Set background"}
              </button>
              {conversation.background_url && (
                <button
                  type="button"
                  disabled={bgBusy}
                  onClick={async () => {
                    setBgError(null);
                    setBgBusy(true);
                    try {
                      await onSetBackground(null);
                    } catch (err) {
                      setBgError(extractErrorMessage(err));
                    } finally {
                      setBgBusy(false);
                    }
                  }}
                  className="ui-btn-secondary px-2.5 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  Reset
                </button>
              )}
            </div>
            {bgError && (
              <p className="text-xs text-[var(--status-alert-text)]" role="alert">
                {bgError}
              </p>
            )}
          </section>
        )}

        {onChangeQuickSendEmoji && (
          <section ref={quickSendContainerRef} className="p-4 space-y-2 relative">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Quick-send emoji
                </h4>
                <p className="text-xs text-[var(--text-muted)]">
                  Empty-composer send button for this chat
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={quickSendBusy}
                  onClick={() => setQuickSendPickerOpen((v) => !v)}
                  aria-label={`Change quick-send emoji (${quickSendEmoji})`}
                  className="ui-btn-secondary px-2.5 py-1 text-sm"
                >
                  {quickSendEmoji}
                </button>
                {quickSendEmoji !== "👍" && (
                  <button
                    type="button"
                    disabled={quickSendBusy}
                    onClick={async () => {
                      setQuickSendPickerOpen(false);
                      setQuickSendBusy(true);
                      try {
                        await onChangeQuickSendEmoji(null);
                      } finally {
                        setQuickSendBusy(false);
                      }
                    }}
                    className="ui-btn-secondary px-2 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    Reset to 👍
                  </button>
                )}
              </div>
            </div>
            {quickSendPickerOpen && (
              <div className="relative z-20 pt-1">
                <Suspense fallback={null}>
                  <EmojiPickerPopover
                    onSelect={async (emoji) => {
                      setQuickSendPickerOpen(false);
                      setQuickSendBusy(true);
                      try {
                        await onChangeQuickSendEmoji(emoji);
                      } finally {
                        setQuickSendBusy(false);
                      }
                    }}
                    onClose={() => setQuickSendPickerOpen(false)}
                    align="right"
                  />
                </Suspense>
              </div>
            )}
          </section>
        )}

        {onChangeAlertMode && !conversation.is_self && (
          <section className="p-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Alerts
                </h4>
                <p className="text-xs text-[var(--text-muted)] tabular-nums">
                  {timedMute
                    ? `Muted (${formatTimedMuteRemaining(timedMute.muted_until) ?? "expiring"} left)`
                    : "Per-chat notification policy"}
                </p>
              </div>
              <select
                aria-label="Conversation alert mode"
                value={alertMode}
                onChange={(e) => onChangeAlertMode(e.target.value as ConversationAlertMode)}
                className="ui-input px-2 py-1 text-xs font-medium"
              >
                <option value="all">All Messages</option>
                <option value="mentions_only">Mentions Only</option>
                <option value="muted">Muted</option>
              </select>
            </div>
            {isPwaClient && alertMode === "mentions_only" && (
              <p className="text-xs text-[var(--text-muted)] bg-[var(--bg-canvas)] border border-[var(--border-default)] rounded-lg px-2.5 py-1.5">
                Background push is silenced for Mentions-Only chats to preserve end-to-end encryption.
              </p>
            )}
            {onSetTimedMute && (
              <div className="flex items-center gap-1 flex-wrap">
                {([1, 8, 24] as const).map((hrs) => (
                  <button
                    key={hrs}
                    type="button"
                    onClick={() => onSetTimedMute(hrs)}
                    className="ui-btn-secondary !min-h-7 px-2 py-0.5 text-xs tabular-nums text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    Mute {hrs}h
                  </button>
                ))}
              </div>
            )}
          </section>
        )}
        <VaultSharedItemsSection
          conversationId={conversation.id}
          mergedMediaItems={mergedMediaItems}
          mergedFileItems={mergedFileItems}
          mergedLinkItems={mergedLinkItems}
          use24Hour={use24Hour}
          contactNicknames={contactNicknames}
          onJumpToMessage={onJumpToMessage}
          onOpenLightbox={onOpenLightbox}
        />

        {/* Pinned Messages */}
        <section className="p-4 space-y-2">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] flex items-center gap-1.5 tabular-nums">
              <Pin className="w-3.5 h-3.5" />
              Pinned Messages ({pinnedMessages.length})
            </h4>
          </div>
          <div className="max-h-72 overflow-y-auto -mx-2">
            <PinnedMessagesView
              pinnedMessages={pinnedMessages}
              currentUserId={currentUserId}
              onJumpToMessage={onJumpToMessage}
              onUnpinMessage={onUnpinMessage}
              compact
              use24Hour={use24Hour}
              spoilerResetVersion={spoilerResetVersion}
              contactNicknames={contactNicknames}
            />
          </div>
        </section>

        {/* Conversation Leaderboard */}
        <section className="p-4 space-y-2.5" aria-label="Conversation Leaderboard">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] flex items-center gap-1.5">
              <Trophy className="w-3.5 h-3.5 text-[var(--status-warning-text)]" />
              Leaderboard
            </h4>
            {leaderboard && (
              <span className="text-xs text-[var(--text-muted)] tabular-nums">
                {leaderboard.total_messages} total
              </span>
            )}
          </div>
          {leaderboardError ? (
            <p className="text-xs text-[var(--status-alert-text)]" role="alert">
              {leaderboardError}
            </p>
          ) : leaderboardLoading && !leaderboard ? (
            <p className="text-xs text-[var(--text-muted)]">Loading leaderboard...</p>
          ) : leaderboard && leaderboard.entries.length > 0 ? (
            <ol className="space-y-1.5 max-h-60 overflow-y-auto">
              {leaderboard.entries.map((entry) => {
                const resolvedName = resolveUserDisplayName(
                  entry.user_id,
                  entry.display_name,
                  contactNicknames
                );
                return (
                  <li
                    key={entry.user_id}
                    className="flex items-center justify-between gap-2 text-xs py-1 rounded-lg px-1.5 hover:bg-[var(--bg-hover)]/60 transition-colors"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-6 shrink-0 text-xs font-semibold tabular-nums text-[var(--text-muted)]">
                        #{entry.rank}
                      </span>
                      {entry.user_id !== currentUserId && onAvatarClick ? (
                        <button
                          type="button"
                          data-profile-preview-trigger="true"
                          aria-label={`View profile for ${resolvedName}`}
                          onClick={(e) =>
                            onAvatarClick(
                              {
                                userId: entry.user_id,
                                username: entry.username,
                                displayName: resolvedName,
                                avatarUrl: entry.avatar_url,
                              },
                              e.currentTarget.getBoundingClientRect()
                            )
                          }
                          className="ui-focus-ring rounded-full shrink-0 hover:opacity-90 cursor-pointer"
                        >
                          <LeaderboardAvatar
                            avatarUrl={entry.avatar_url}
                            displayName={resolvedName}
                          />
                        </button>
                      ) : (
                        <LeaderboardAvatar
                          avatarUrl={entry.avatar_url}
                          displayName={resolvedName}
                        />
                      )}
                      <span
                        className="truncate font-medium text-[var(--text-primary)]"
                        title={
                          contactNicknames?.[entry.user_id]
                            ? `${entry.display_name} (@${entry.username})`
                            : `@${entry.username}`
                        }
                      >
                        {resolvedName}
                        {entry.user_id === currentUserId ? " (You)" : ""}
                      </span>
                    </div>
                    <span className="shrink-0 tabular-nums font-semibold text-[var(--text-primary)]">
                      {entry.message_count}{" "}
                      <span className="font-normal text-xs text-[var(--text-muted)]">
                        {entry.message_count === 1 ? "msg" : "msgs"}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="text-xs text-[var(--text-muted)]">No members to rank yet.</p>
          )}
        </section>

        {/* Members & Group Controls */}
        <section className="p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] flex items-center gap-1.5 tabular-nums">
              <Users className="w-3.5 h-3.5" />
              Members ({conversation.members.length})
            </h4>
            {conversation.is_group && (
              <button
                type="button"
                onClick={onOpenGroupDrawer}
                className="ui-btn-secondary !min-h-7 gap-1 px-2 py-1 text-xs hover:border-[var(--accent-primary)]/50"
              >
                <Settings2 className="w-3 h-3" />
                Manage
              </button>
            )}
          </div>
          <ul className="space-y-1.5">
            {conversation.members.map((member) => {
              const memberPresence = effectivePresenceByUser[member.user_id] ?? {
                availability:
                  member.is_online || effectiveOnlineUserIds.has(member.user_id)
                    ? member.availability !== "offline"
                      ? member.availability
                      : ("available" as const)
                    : ("offline" as const),
                status_note: member.status_note,
              };
              const meta = getPresenceMeta(memberPresence.availability);
              const memberDisplayName = resolveUserDisplayName(
                member.user_id,
                member.display_name,
                contactNicknames
              );
              return (
                <li
                  key={member.user_id}
                  className="flex items-center justify-between gap-2 text-xs py-1"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      aria-hidden="true"
                      className={`w-2 h-2 rounded-full shrink-0 ${meta.dotClass}`}
                    />
                    {member.user_id !== currentUserId && onAvatarClick ? (
                      <button
                        type="button"
                        data-profile-preview-trigger="true"
                        aria-label={`View profile for ${memberDisplayName}`}
                        onClick={(e) =>
                          onAvatarClick(
                            {
                              userId: member.user_id,
                              username: member.username,
                              displayName: memberDisplayName,
                              avatarUrl: member.avatar_url,
                            },
                            e.currentTarget.getBoundingClientRect()
                          )
                        }
                        className="ui-focus-ring rounded-full shrink-0 hover:opacity-90 cursor-pointer"
                      >
                        <LeaderboardAvatar
                          avatarUrl={member.avatar_url}
                          displayName={memberDisplayName}
                        />
                      </button>
                    ) : (
                      <LeaderboardAvatar
                        avatarUrl={member.avatar_url}
                        displayName={memberDisplayName}
                      />
                    )}
                    <div className="min-w-0">
                      <span
                        className="truncate font-medium text-[var(--text-primary)] block"
                        title={
                          contactNicknames?.[member.user_id]
                            ? `${member.display_name} (@${member.username})`
                            : `@${member.username}`
                        }
                      >
                        {memberDisplayName}
                        {member.user_id === currentUserId ? " (You)" : ""}
                      </span>
                      {memberPresence.status_note ? (
                        <span className="truncate text-xs text-[var(--text-muted)] block">
                          {memberPresence.status_note}
                        </span>
                      ) : (
                        memberPresence.availability === "offline" &&
                        (() => {
                          const lastActiveRaw = resolveEffectiveLastActive(
                            member.user_id,
                            lastActiveByUser,
                            memberPresence.last_active_at,
                            member.last_active_at
                          );
                          const lastActive = formatLastActiveLabel(lastActiveRaw);
                          return lastActive ? (
                            <span className="truncate text-xs text-[var(--text-muted)] block">
                              {lastActive}
                            </span>
                          ) : null;
                        })()
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {member.user_id !== currentUserId && onEditNickname && (
                      <button
                        type="button"
                        onClick={() =>
                          onEditNickname({
                            userId: member.user_id,
                            originalDisplayName: member.display_name,
                            username: member.username,
                          })
                        }
                        aria-label={`Set local nickname for ${member.username}`}
                        title="Set local nickname"
                        className="ui-btn-ghost !min-h-7 px-2 py-0.5 text-xs hover:!text-[var(--accent-text)]"
                      >
                        {contactNicknames?.[member.user_id] ? "Edit" : "Nickname"}
                      </button>
                    )}
                    {member.is_host && (
                      <span className="shrink-0 px-1.5 py-0.5 rounded text-xs font-medium bg-[var(--accent-primary)]/15 text-[var(--accent-text)]">
                        Host
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        {/* Collapsible Channel Safety Verification */}
        <section className="p-4 space-y-2">
          <button
            type="button"
            onClick={() => setSafetyExpanded((v) => !v)}
            aria-expanded={safetyExpanded}
            className="ui-focus-ring min-h-7 w-full flex items-center justify-between rounded text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
          >
            <span className="flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-online-text)]" />
              Channel Safety Seal
            </span>
            {safetyExpanded ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" />
            )}
          </button>
          {safetyExpanded && (
            <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface-elevated)] p-3 space-y-1.5 text-xs">
              <p className="text-[var(--text-muted)] tabular-nums">
                ChaCha20-Poly1305 AEAD + Ed25519 signatures (Epoch{" "}
                {conversation.current_epoch}).
              </p>
              {conversation.is_group && conversation.needs_rekey && (
                <p className="text-[var(--status-warning-text)] font-medium">
                  Pending key rotation (rotates automatically on next message).
                </p>
              )}
              {conversation.channel_fingerprint && (
                <div className="font-mono text-xs break-all text-[var(--text-primary)] select-text pt-1">
                  {conversation.channel_fingerprint}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </aside>
  );

  if (isWideLayout) {
    return <div className="flex h-full">{content}</div>;
  }

  return (
    <div
      className="animate-fade-in fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-40 flex justify-end bg-black/60 backdrop-blur-xs"
      onClick={onClose}
    >
      <div className="animate-slide-in-right h-full" onClick={(e) => e.stopPropagation()}>
        {content}
      </div>
    </div>
  );
}
