import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, Copy, Forward, History, Loader2, Lock, Trash2, X } from "lucide-react";
import { useResolvedMediaUrl } from "../../lib/media-url";
import type { MessageDto } from "../../lib/types";
import {
  buildTimelineItems,
  computeScrollFollowState,
  getTimelineScrollBehavior,
  isScrolledNearBottom,
  respectReducedMotion,
  shouldAutoLoadEarlierMessages,
  shouldShowScrollToBottomButton,
} from "../../lib/ui-polish";
import { MessageBubble } from "./MessageBubble";
import type { ProfilePreviewTarget } from "../common/UserProfileCard";
import { useEscapeLayer } from "../../hooks/useDialogFocusAndEscape";

interface MessageTimelineProps {
  conversationId?: string;
  messages: MessageDto[];
  currentUserId: string;
  highlightedMessageId: string | null;
  unreadDividerMessageId?: string | null;
  /** Active in-conversation search query (issue #65); forwarded to bubbles for inline `<mark>` highlighting. */
  searchQuery?: string;
  /** Current viewer's own username (issue #102), forwarded to bubbles to detect/highlight an "@mention" of them. */
  currentUsername?: string;
  /** Render message timestamps in 24-hour time instead of 12-hour AM/PM (issue #108), forwarded to bubbles. */
  use24Hour?: boolean;
  spoilerResetVersion?: number;
  /** Whether an older page of history might still exist above what's loaded (issue #115). */
  hasMoreHistory?: boolean;
  /** Whether a "Load earlier messages" request is currently in flight (issue #115). */
  loadingEarlier?: boolean;
  /** Fetches and prepends the next-older page of history (issue #115). Omitted entirely when the caller hasn't wired up pagination. */
  onLoadEarlier?: () => void;
  onEditMessage: (messageId: string, newText: string) => Promise<void>;
  onRemoveMessage: (messageId: string) => Promise<void>;
  onRemoveMessagesBatch?: (messageIds: string[]) => Promise<void>;
  onReplyMessage: (message: MessageDto, quotedText?: string | null) => void;
  onTogglePinMessage: (message: MessageDto) => Promise<void>;
  onToggleReaction?: (messageId: string, emoji: string) => Promise<void>;
  bookmarkedMessageIds?: Set<string>;
  onToggleBookmarkMessage?: (message: MessageDto) => Promise<void>;
  onJumpToMessage: (messageId: string) => void;
  /** Forwarded to bubbles (issue #98) so the composer's "ArrowUp to edit last message" shortcut can open the right one in edit mode. */
  autoEditMessageId?: string | null;
  onAutoEditConsumed?: () => void;
  onRetryOutbox?: (clientId: string) => void;
  onCancelOutbox?: (clientId: string) => void;
  onForwardMessages?: (messageIds: string[]) => void;
  isViewingHistorical?: boolean;
  historicalNewCount?: number;
  onJumpToPresent?: () => void;
  isGroup?: boolean;
  groupHostId?: string | null;
  onOpenLightbox?: (messageId: string) => void;
  onVotePoll?: (messageId: string, optionIndices: number[]) => Promise<void>;
  onClosePoll?: (messageId: string) => Promise<void>;
  quickReactionEmojis?: string[];
  onCustomizeQuickReactions?: () => void;
  unreadAttentionMessageIds?: string[];
  onJumpToAttention?: (messageId: string) => void;
  onAttentionMessageViewed?: (messageId: string) => void;
  contactNicknames?: Record<string, string>;
  liveMessageIds?: Set<string>;
  loadingMessages?: boolean;
  isWindowFocused?: boolean;
  backgroundUrl?: string | null;
  backgroundVerificationFailed?: boolean;
  onAvatarClick?: (target: ProfilePreviewTarget, anchorRect: DOMRect) => void;
}

export function NewMessageJumpButton({ count, onClick }: { count: number; onClick: () => void }) {
  const label = count === 1 ? "1 new message" : `${count} new messages`;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${label}, jump to latest`}
      className="ui-focus-ring animate-slide-up-fade absolute bottom-4 left-1/2 -translate-x-1/2 z-20 flex items-center gap-1.5 min-h-8 px-3.5 py-2 rounded-full bg-[var(--accent-primary)] text-white text-xs font-medium shadow-[var(--shadow-elevated)] hover:bg-[var(--accent-primary-hover)] motion-safe:active:scale-[0.97] transition-all duration-150"
    >
      <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
      {label}
    </button>
  );
}

export const MessageTimeline = memo(function MessageTimeline({
  conversationId,
  messages,
  currentUserId,
  highlightedMessageId,
  unreadDividerMessageId = null,
  searchQuery = "",
  currentUsername = "",
  use24Hour = false,
  spoilerResetVersion = 0,
  hasMoreHistory = false,
  loadingEarlier = false,
  onLoadEarlier,
  onEditMessage,
  onRemoveMessage,
  onRemoveMessagesBatch,
  onReplyMessage,
  onTogglePinMessage,
  onToggleReaction,
  bookmarkedMessageIds,
  onToggleBookmarkMessage,
  onJumpToMessage,
  autoEditMessageId = null,
  onAutoEditConsumed,
  onRetryOutbox,
  onCancelOutbox,
  onForwardMessages,
  isViewingHistorical = false,
  historicalNewCount = 0,
  onJumpToPresent,
  isGroup = false,
  groupHostId = null,
  onOpenLightbox,
  onVotePoll,
  onClosePoll,
  quickReactionEmojis,
  onCustomizeQuickReactions,
  unreadAttentionMessageIds = [],
  onJumpToAttention,
  onAttentionMessageViewed,
  contactNicknames,
  liveMessageIds,
  loadingMessages = false,
  isWindowFocused = true,
  backgroundUrl = null,
  backgroundVerificationFailed = false,
  onAvatarClick,
}: MessageTimelineProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmBulkRemove, setConfirmBulkRemove] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [expiryNowMs, setExpiryNowMs] = useState(() => Date.now());
  const hasExpiringMessages = useMemo(
    () => messages.some((m) => Boolean(m.expires_at)),
    [messages]
  );

  useEffect(() => {
    if (!hasExpiringMessages || !isWindowFocused) return;
    setExpiryNowMs(Date.now());
    const id = window.setInterval(() => setExpiryNowMs(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, [hasExpiringMessages, isWindowFocused]);

  const handleForwardSingle = useCallback(
    (msg: MessageDto) => {
      onForwardMessages?.([msg.id]);
    },
    [onForwardMessages]
  );

  const selectionMode = selectedIds.length > 0;
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const toggleSelect = useCallback((messageId: string) => {
    setConfirmBulkRemove(false);
    setSelectedIds((prev) =>
      prev.includes(messageId) ? prev.filter((id) => id !== messageId) : [...prev, messageId]
    );
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIds([]);
    setConfirmBulkRemove(false);
  }, []);

  useEffect(() => {
    clearSelection();
  }, [conversationId, clearSelection]);

  useEscapeLayer({
    active: selectionMode,
    onEscape: clearSelection,
  });

  const selectedMessages = useMemo(
    () => messages.filter((m) => selectedIdSet.has(m.id) && m.status === "verified" && !m.is_removed),
    [messages, selectedIdSet]
  );
  const allSelectedOwn =
    selectedMessages.length > 0 &&
    selectedMessages.every((m) => m.sender_id === currentUserId);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const wasNearBottomRef = useRef(true);
  const prevMessageCountRef = useRef(messages.length);
  const positionedConvKeyRef = useRef<string | null>(null);
  // Set right before an onLoadEarlier() call so the pre-paint layout effect
  // restores the reading position with 0 px jump instead of running auto-scroll.
  const pendingHistoryLoadRef = useRef(false);
  const prevScrollHeightRef = useRef(0);
  const prevScrollTopRef = useRef(0);
  const historyAnchorRef = useRef<{ id: string; topOffset: number } | null>(null);
  const lastScrollTopRef = useRef(0);
  const autoPaginateLatchedRef = useRef(false);
  const scrollCheckRafRef = useRef<number | null>(null);
  const [unseenCount, setUnseenCount] = useState(0);
  const [isNearBottom, setIsNearBottom] = useState(true);
  useEffect(() => {
    if (
      unreadAttentionMessageIds.length === 0 ||
      !onAttentionMessageViewed ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const root = scrollRef.current;
    if (!root) return;
    const targets = new Map<Element, string>();
    for (const id of unreadAttentionMessageIds) {
      const el = root.querySelector(`[id="msg-${id}"]`);
      if (el) targets.set(el, id);
    }
    if (targets.size === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const mid = targets.get(entry.target);
            if (mid) {
              onAttentionMessageViewed(mid);
            }
          }
        }
      },
      { root, threshold: 0.2 }
    );
    for (const el of targets.keys()) {
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [unreadAttentionMessageIds, messages, onAttentionMessageViewed]);

  const timelineItems = useMemo(
    () => buildTimelineItems(messages, unreadDividerMessageId, undefined, currentUserId),
    [messages, unreadDividerMessageId, currentUserId]
  );

  useLayoutEffect(() => {
    positionedConvKeyRef.current = null;
    pendingHistoryLoadRef.current = false;
    historyAnchorRef.current = null;
    autoPaginateLatchedRef.current = false;
    lastScrollTopRef.current = 0;
    wasNearBottomRef.current = true;
    setIsNearBottom(true);
    setUnseenCount(0);
  }, [conversationId]);

  useLayoutEffect(() => {
    const convKey = conversationId ?? "__default__";
    if (pendingHistoryLoadRef.current) {
      pendingHistoryLoadRef.current = false;
      prevMessageCountRef.current = messages.length;
      const el = scrollRef.current;
      if (el) {
        const anchor = historyAnchorRef.current;
        historyAnchorRef.current = null;
        let restoredByAnchor = false;
        if (anchor) {
          const anchorEl = el.querySelector(`[id="${anchor.id}"]`) as HTMLElement | null;
          const anchorRect = anchorEl?.getBoundingClientRect();
          const containerRect = el.getBoundingClientRect();
          if (anchorEl && anchorRect && anchorRect.height > 0) {
            const nextOffset = anchorRect.top - containerRect.top;
            el.scrollTop += nextOffset - anchor.topOffset;
            restoredByAnchor = true;
          }
        }
        if (!restoredByAnchor) {
          el.scrollTop = prevScrollTopRef.current + (el.scrollHeight - prevScrollHeightRef.current);
        }
        lastScrollTopRef.current = el.scrollTop;
      }
      return;
    }

    if (positionedConvKeyRef.current !== convKey) {
      if (loadingMessages) return;
      positionedConvKeyRef.current = convKey;
      prevMessageCountRef.current = messages.length;
      const el = scrollRef.current;
      if (el && messages.length > 0) {
        const dividerEl = unreadDividerMessageId
          ? (el.querySelector(`[id="unread-${unreadDividerMessageId}"]`) as HTMLElement | null)
          : null;
        if (dividerEl) {
          const elRect = el.getBoundingClientRect();
          const divRect = dividerEl.getBoundingClientRect();
          const dividerTop =
            divRect.height > 0
              ? divRect.top - elRect.top + el.scrollTop
              : dividerEl.offsetTop;
          const targetScrollTop = Math.max(0, dividerTop - Math.round(el.clientHeight * 0.28));
          el.scrollTop = targetScrollTop;
          lastScrollTopRef.current = el.scrollTop;
          const nearBottom = isScrolledNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
          wasNearBottomRef.current = nearBottom;
          setIsNearBottom(nearBottom);
        } else {
          el.scrollTop = el.scrollHeight;
          bottomRef.current?.scrollIntoView?.({ behavior: "auto" });
          lastScrollTopRef.current = el.scrollTop;
          wasNearBottomRef.current = true;
          setIsNearBottom(true);
        }
      }
      return;
    }

    const prevCount = prevMessageCountRef.current;
    const { shouldAutoScroll, unseenCount: nextUnseenCount } = computeScrollFollowState(
      prevCount,
      messages.length,
      wasNearBottomRef.current,
      unseenCount
    );
    prevMessageCountRef.current = messages.length;
    setUnseenCount(nextUnseenCount);
    if (shouldAutoScroll) {
      bottomRef.current?.scrollIntoView?.({
        behavior: respectReducedMotion(getTimelineScrollBehavior(prevCount, messages.length)),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, loadingMessages, messages.length, unreadDividerMessageId]);

  const beginLoadEarlier = useCallback(() => {
    if (!onLoadEarlier || loadingEarlier) return;
    const el = scrollRef.current;
    if (el) {
      prevScrollHeightRef.current = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
      const containerRect = el.getBoundingClientRect();
      const rows = el.querySelectorAll<HTMLElement>('[id^="msg-"]');
      let topAnchor: { id: string; topOffset: number } | null = null;
      for (const row of Array.from(rows)) {
        const rect = row.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom >= containerRect.top) {
          topAnchor = { id: row.id, topOffset: rect.top - containerRect.top };
          break;
        }
      }
      historyAnchorRef.current = topAnchor;
    }
    pendingHistoryLoadRef.current = true;
    onLoadEarlier();
  }, [onLoadEarlier, loadingEarlier]);

  const handleLoadEarlierClick = () => {
    beginLoadEarlier();
  };

  useEffect(() => {
    return () => {
      if (scrollCheckRafRef.current !== null) {
        cancelAnimationFrame(scrollCheckRafRef.current);
      }
    };
  }, []);

  const handleScroll = () => {
    if (scrollCheckRafRef.current !== null) return;
    scrollCheckRafRef.current = requestAnimationFrame(() => {
      scrollCheckRafRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      const prevTop = lastScrollTopRef.current;
      const currentTop = el.scrollTop;
      lastScrollTopRef.current = currentTop;

      if (currentTop > 120) {
        autoPaginateLatchedRef.current = false;
      } else if (
        onLoadEarlier &&
        !autoPaginateLatchedRef.current &&
        shouldAutoLoadEarlierMessages(currentTop, prevTop, hasMoreHistory, loadingEarlier)
      ) {
        autoPaginateLatchedRef.current = true;
        beginLoadEarlier();
      }

      const nearBottom = isScrolledNearBottom(
        currentTop,
        el.scrollHeight,
        el.clientHeight
      );
      if (nearBottom !== wasNearBottomRef.current) {
        wasNearBottomRef.current = nearBottom;
        setIsNearBottom(nearBottom);
      }
      if (nearBottom) {
        setUnseenCount((cur) => (cur === 0 ? cur : 0));
      }
    });
  };

  const jumpToLatest = () => {
    bottomRef.current?.scrollIntoView({ behavior: respectReducedMotion("smooth") });
    wasNearBottomRef.current = true;
    setIsNearBottom(true);
    setUnseenCount(0);
  };

  const showScrollToBottomButton = shouldShowScrollToBottomButton(isNearBottom, unseenCount);
  const resolvedBackground = useResolvedMediaUrl(backgroundUrl, { kind: "image" });
  const [failedBackgroundUrl, setFailedBackgroundUrl] = useState<string | null>(null);
  const showBackgroundError = Boolean(
    backgroundVerificationFailed ||
      resolvedBackground.error ||
      (backgroundUrl && failedBackgroundUrl === backgroundUrl)
  );
  const activeBackgroundUrl =
    backgroundUrl && !showBackgroundError ? resolvedBackground.src : null;

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      {activeBackgroundUrl && isWindowFocused && (
        <div
          aria-hidden="true"
          data-testid="chat-background-layer"
          className="pointer-events-none select-none absolute inset-0 z-0 overflow-hidden"
        >
          <img
            src={activeBackgroundUrl}
            alt=""
            decoding="async"
            onError={() => setFailedBackgroundUrl(backgroundUrl)}
            className="h-full w-full object-cover"
          />
          <div className="absolute inset-0 bg-[var(--bg-canvas)]/70" />
        </div>
      )}
      {showBackgroundError && (
        <div
          role="alert"
          className="relative z-10 shrink-0 px-4 py-2 border-b border-[var(--status-alert)]/30 bg-[var(--status-alert)]/10 flex items-center gap-2 text-xs text-[var(--status-alert-text)]"
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>Custom chat background failed integrity verification and was blocked.</span>
        </div>
      )}
      <div className="sr-only" role="status">
        {loadingEarlier ? "Loading earlier messages…" : ""}
      </div>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        role="region"
        aria-label="Message history"
        tabIndex={0}
        className="ui-focus-ring-inset relative z-10 flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-3 sm:px-5 pt-5 pb-4"
      >
        {timelineItems.length === 0 ? (
          loadingMessages ? (
            <div
              role="status"
              aria-label="Loading messages"
              className="w-full max-w-4xl mx-auto flex flex-col justify-end gap-3 h-full py-2"
            >
              {(
                [
                  { own: false, width: "w-56", height: "h-11" },
                  { own: false, width: "w-40", height: "h-9" },
                  { own: true, width: "w-64", height: "h-12" },
                  { own: false, width: "w-48", height: "h-10" },
                  { own: true, width: "w-44", height: "h-9" },
                ] as const
              ).map((row, idx) => (
                <div
                  key={idx}
                  className={`flex ${row.own ? "justify-end" : "justify-start items-end gap-2"}`}
                >
                  {!row.own && (
                    <span className="w-7 h-7 rounded-full bg-[var(--bg-bubble-peer)] border border-[var(--border-default)] shrink-0 motion-safe:animate-pulse" />
                  )}
                  <div
                    className={`${row.width} ${row.height} rounded-2xl border ${
                      row.own
                        ? "bg-[var(--bg-bubble)]/20 border-[var(--accent-primary)]/25"
                        : "bg-[var(--bg-bubble-peer)] border-[var(--border-default)]"
                    } motion-safe:animate-pulse`}
                  />
                </div>
              ))}
              <span className="sr-only">Loading messages</span>
            </div>
          ) : (
            <div className="h-full flex items-center justify-center px-4">
              <div
                className={`flex flex-col items-center text-center gap-2.5 max-w-xs px-4 py-4 rounded-2xl ${
                  activeBackgroundUrl
                    ? "bg-[var(--bg-surface)]/90 backdrop-blur-xs border border-[var(--border-default)] shadow-sm"
                    : ""
                }`}
              >
                <div className="w-10 h-10 rounded-xl bg-[var(--accent-primary)]/10 text-[var(--accent-text)] flex items-center justify-center">
                  <Lock className="w-5 h-5" aria-hidden="true" />
                </div>
                <p className="text-xs font-semibold text-[var(--text-primary)]">
                  End-to-End Encrypted
                </p>
                <p className="text-xs text-[var(--text-muted)] leading-relaxed">
                  Messages are end-to-end encrypted before leaving your Windows device.
                </p>
              </div>
            </div>
          )
        ) : (
          <div className="w-full max-w-4xl mx-auto">
            {onLoadEarlier && hasMoreHistory && (
              <div className="flex justify-center mb-3">
                <button
                  type="button"
                  onClick={handleLoadEarlierClick}
                  disabled={loadingEarlier}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-8 rounded-full border border-[var(--border-control)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--accent-primary)]/50 ui-focus-ring motion-safe:active:scale-[0.97] disabled:opacity-60 transition-all"
                >
                  {loadingEarlier ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <History className="w-3.5 h-3.5" />
                  )}
                  {loadingEarlier ? "Loading earlier messages..." : "Load earlier messages"}
                </button>
              </div>
            )}
            {timelineItems.map((item) =>
              item.kind === "date_divider" ? (
                <div
                  key={item.id}
                  className="my-4 first:mt-0 flex items-center gap-3 text-xs font-medium text-[var(--text-muted)]"
                >
                  <div className="flex-1 h-px bg-[var(--border-subtle)]" />
                  <span
                    className={`px-2.5 py-0.5 rounded-full border border-[var(--border-default)] ${
                      activeBackgroundUrl
                        ? "bg-[var(--bg-surface)]/90 backdrop-blur-xs"
                        : "bg-[var(--bg-surface)]"
                    }`}
                  >
                    {item.label}
                  </span>
                  <div className="flex-1 h-px bg-[var(--border-subtle)]" />
                </div>
              ) : item.kind === "unread_divider" ? (
                <div
                  key={item.id}
                  id={item.id}
                  className="my-4 first:mt-0 flex items-center gap-3 text-xs font-semibold text-[var(--accent-text)]"
                >
                  <div className="flex-1 h-px bg-[var(--accent-primary)]/40" />
                  <span className="px-2.5 py-0.5 rounded-full bg-[var(--accent-primary)]/10 border border-[var(--accent-primary)]/40">
                    New messages
                  </span>
                  <div className="flex-1 h-px bg-[var(--accent-primary)]/40" />
                </div>
              ) : (
                <MessageBubble
                  key={item.message.id}
                  message={item.message}
                  isOwn={item.message.sender_id === currentUserId}
                  isGroupedWithPrev={item.isGroupedWithPrev}
                  isGroupedWithNext={item.isGroupedWithNext}
                  visibleSeenBy={item.visibleSeenBy}
                  isHighlighted={highlightedMessageId === item.message.id}
                  searchQuery={searchQuery}
                  currentUsername={currentUsername}
                  currentUserId={currentUserId}
                  isGroup={isGroup}
                  use24Hour={use24Hour}
                  spoilerResetVersion={spoilerResetVersion}
                  contactNicknames={contactNicknames}
                  onEdit={onEditMessage}
                  onRemove={onRemoveMessage}
                  onReply={onReplyMessage}
                  onTogglePin={onTogglePinMessage}
                  onToggleReaction={onToggleReaction}
                  isBookmarked={bookmarkedMessageIds?.has(item.message.id) ?? false}
                  onToggleBookmark={onToggleBookmarkMessage}
                  onJumpToMessage={onJumpToMessage}
                  isAutoEdit={autoEditMessageId === item.message.id}
                  onAutoEditConsumed={onAutoEditConsumed}
                  onRetryOutbox={onRetryOutbox}
                  onCancelOutbox={onCancelOutbox}
                  selectionMode={selectionMode}
                  isSelected={selectedIdSet.has(item.message.id)}
                  onToggleSelect={toggleSelect}
                  onForwardMessage={
                    onForwardMessages ? handleForwardSingle : undefined
                  }
                  onOpenLightbox={onOpenLightbox}
                  groupHostId={groupHostId}
                  quickReactionEmojis={quickReactionEmojis}
                  onCustomizeQuickReactions={onCustomizeQuickReactions}
                  onVotePoll={onVotePoll}
                  onClosePoll={onClosePoll}
                  isLiveArrival={Boolean(liveMessageIds?.has(item.message.id))}
                  expiryNowMs={item.message.expires_at ? expiryNowMs : 0}
                  onAvatarClick={onAvatarClick}
                />
              )
            )}
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {isViewingHistorical && onJumpToPresent && (
        <div className="animate-slide-up-fade absolute bottom-4 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2.5 px-3.5 py-1.5 rounded-full bg-[var(--bg-surface-elevated)] border border-[var(--border-elevated)] shadow-[var(--shadow-elevated)] text-xs">
          <span className="text-[var(--text-secondary)] font-medium tabular-nums">
            Viewing older messages
            {historicalNewCount > 0 ? ` • ${historicalNewCount} new` : ""}
          </span>
          <button
            type="button"
            onClick={onJumpToPresent}
            className="ui-btn-primary !min-h-8 !px-3 !py-1 !rounded-full text-xs font-semibold gap-1"
          >
            <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
            Jump to present
          </button>
        </div>
      )}

      {!isViewingHistorical && unseenCount > 0 && (
        <NewMessageJumpButton count={unseenCount} onClick={jumpToLatest} />
      )}

      {unreadAttentionMessageIds.length > 0 && onJumpToAttention && (
        <button
          type="button"
          onClick={() => onJumpToAttention(unreadAttentionMessageIds[0])}
          aria-label={`Jump to unread mention or reply (${unreadAttentionMessageIds.length} remaining)`}
          title="Jump to next unread @mention or reply"
          className="ui-focus-ring animate-slide-up-fade absolute right-4 z-20 flex items-center gap-1.5 min-h-8 px-3 py-1.5 rounded-full bg-[var(--accent-primary)] text-white text-xs font-semibold shadow-[var(--shadow-elevated)] hover:bg-[var(--accent-primary-hover)] motion-safe:active:scale-[0.97] transition-all duration-150"
          style={{ bottom: showScrollToBottomButton ? "3.75rem" : "1rem" }}
        >
          <span aria-hidden="true">@</span>
          <span className="tabular-nums">{unreadAttentionMessageIds.length}</span>
        </button>
      )}

      {!isViewingHistorical && showScrollToBottomButton && (
        <button
          type="button"
          onClick={jumpToLatest}
          title="Scroll to bottom"
          aria-label="Scroll to bottom"
          className="animate-slide-up-fade absolute bottom-4 right-4 z-20 flex items-center justify-center w-9 h-9 rounded-full bg-[var(--bg-surface-elevated)] border border-[var(--border-elevated)] text-[var(--text-muted)] shadow-[var(--shadow-elevated)] hover:text-[var(--accent-text)] hover:border-[var(--accent-primary)]/50 ui-focus-ring motion-safe:active:scale-[0.97] transition-all duration-150"
        >
          <ArrowDown className="w-4 h-4" />
        </button>
      )}

      {selectionMode && (
        <div className="animate-slide-up-fade px-4 py-2.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-semibold tabular-nums">
            {selectedMessages.length} selected
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={async () => {
                const text = selectedMessages
                  .map((m) => m.text)
                  .filter(Boolean)
                  .join("\n\n");
                if (text) {
                  await navigator.clipboard.writeText(text).catch(() => {});
                }
                clearSelection();
              }}
              className="ui-btn-secondary !min-h-8 text-xs"
            >
              <Copy className="w-3.5 h-3.5" />
              Copy
            </button>
            {onForwardMessages && (
              <button
                type="button"
                disabled={selectedMessages.length === 0 || selectedMessages.length > 50}
                onClick={() => {
                  onForwardMessages(selectedMessages.map((m) => m.id));
                  clearSelection();
                }}
                className="ui-btn-primary !min-h-8 text-xs"
              >
                <Forward className="w-3.5 h-3.5" />
                Forward
              </button>
            )}
            {allSelectedOwn && !confirmBulkRemove && (
              <button
                type="button"
                onClick={() => setConfirmBulkRemove(true)}
                className="ui-btn-ghost !min-h-8 text-xs !text-[var(--status-alert-text)] hover:!bg-[var(--status-alert)]/10"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Remove
              </button>
            )}
            {allSelectedOwn && confirmBulkRemove && (
              <button
                type="button"
                disabled={bulkBusy}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    if (onRemoveMessagesBatch) {
                      await onRemoveMessagesBatch(selectedMessages.map((m) => m.id));
                    } else {
                      for (const m of selectedMessages) {
                        await onRemoveMessage(m.id);
                      }
                    }
                    clearSelection();
                  } finally {
                    setBulkBusy(false);
                  }
                }}
                className="ui-btn-danger !min-h-8 text-xs tabular-nums"
              >
                {bulkBusy ? "Removing..." : `Confirm Remove (${selectedMessages.length})`}
              </button>
            )}
            <button
              type="button"
              onClick={clearSelection}
              aria-label="Cancel selection"
              className="ui-icon-btn"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
