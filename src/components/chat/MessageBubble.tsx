import { lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AtSign, Check, Copy, Forward, Image as ImageIcon, MoreHorizontal, Pencil, Pin, Quote, Reply, ShieldAlert, SmilePlus, Timer, Users, X } from "lucide-react";
import { handleExternalLinkClick } from "../../lib/client";
import type { MessageDto, SeenReceiptDto } from "../../lib/types";
import { extractSelectedMessageQuote, scheduleTextareaResize } from "../../lib/composer";
import { resolveQuickReactionEmojis } from "../../lib/reactions";
import { resolveUserDisplayName } from "../../lib/conversations";
import { clampFloatingTopBelowTitlebar } from "../common/ContextMenu";
import { ResolvedImage } from "../common/ResolvedImage";
import { useEscapeLayer } from "../../hooks/useDialogFocusAndEscape";

const EmojiPickerPopover = lazy(() =>
  import("../common/EmojiPickerPopover").then((m) => ({ default: m.EmojiPickerPopover }))
);
import { formatDisappearingTimerLongLabel, formatRemainingExpiryLabel, formatSpoilerMediaLabel, getInitials, maskSpoilersInText, messageMentionsAll } from "../../lib/formatting";
import {
  formatClockTime,
  formatFullMessageTimestamp,
  formatMessageTimestamp,
  getBubbleRadiusClass,
  getMessageCopyText,
  messageMentionsUser,
  resolveMessageBubbleEscapeAction,
  resolveMessageDeliveryState,
  shouldSubmitMessageEditOnKeyDown,
  shouldTriggerDoubleClickReply,
} from "../../lib/ui-polish";
import { ContextMenu, type ContextMenuItem } from "../common/ContextMenu";
import type { ProfilePreviewTarget } from "../common/UserProfileCard";
import { FormattedMessageText } from "./FormattedMessageText";
import { MediaViewer } from "./MediaViewer";
import { buildMessageContextMenuItems } from "./MessageBubbleContextMenu";
import { MessageBubblePoll } from "./MessageBubblePoll";
import { MessageFileAttachment } from "./MessageFileAttachment";
import { MessageReactionChips } from "./MessageReactionChips";
import { NARROW_LAYOUT_BREAKPOINT_PX } from "../layout/AppShell";
import { MobileActionSheet } from "../mobile/MobileActionSheet";
import {
  computeSwipeReplyOffset,
  LONG_PRESS_DELAY_MS,
  shouldCancelLongPress,
} from "../mobile/gestures";

export { buildMessageContextMenuItems, type BuildMessageContextMenuParams } from "./MessageBubbleContextMenu";


interface MessageBubbleProps {
  message: MessageDto;
  isOwn: boolean;
  isGroupedWithPrev?: boolean;
  isGroupedWithNext?: boolean;
  visibleSeenBy?: SeenReceiptDto[];
  isHighlighted?: boolean;
  /** Active in-conversation search query (issue #65); matches render with a `<mark>` highlight. */
  searchQuery?: string;
  /** Current viewer's own username (issue #102), used to detect and call out an "@mention" of them in a received message. */
  currentUsername?: string;
  currentUserId?: string;
  isGroup?: boolean;
  /** Render timestamps in 24-hour time instead of 12-hour AM/PM (issue #108). */
  use24Hour?: boolean;
  onEdit: (messageId: string, newText: string) => Promise<void>;
  onRemove: (messageId: string) => Promise<void>;
  onReply: (message: MessageDto, quotedText?: string | null) => void;
  onTogglePin: (message: MessageDto) => Promise<void>;
  onToggleReaction?: (messageId: string, emoji: string) => Promise<void>;
  isBookmarked?: boolean;
  onToggleBookmark?: (message: MessageDto) => Promise<void>;
  onJumpToMessage?: (messageId: string) => void;
  /** Set by the parent (issue #98) when this message should immediately enter edit mode — e.g. via the composer's "ArrowUp to edit last message" shortcut. */
  isAutoEdit?: boolean;
  /** Called once `isAutoEdit` has been consumed, so the parent can clear it and avoid re-triggering. */
  onAutoEditConsumed?: () => void;
  onRetryOutbox?: (clientId: string) => void;
  onCancelOutbox?: (clientId: string) => void;
  selectionMode?: boolean;
  isSelected?: boolean;
  onToggleSelect?: (messageId: string) => void;
  onForwardMessage?: (message: MessageDto) => void;
  onOpenLightbox?: (messageId: string) => void;
  groupHostId?: string | null;
  quickReactionEmojis?: string[];
  onCustomizeQuickReactions?: () => void;
  onVotePoll?: (messageId: string, optionIndices: number[]) => Promise<void>;
  onClosePoll?: (messageId: string) => Promise<void>;
  isLiveArrival?: boolean;
  expiryNowMs?: number;
  spoilerResetVersion?: number;
  contactNicknames?: Record<string, string>;
  onAvatarClick?: (target: ProfilePreviewTarget, anchorRect: DOMRect) => void;
}

export const MessageBubble = memo(function MessageBubble({
  message,
  isOwn,
  isGroupedWithPrev = false,
  isGroupedWithNext = false,
  visibleSeenBy,
  isHighlighted = false,
  searchQuery = "",
  currentUsername = "",
  currentUserId = "",
  isGroup = false,
  use24Hour = false,
  onEdit,
  onRemove,
  onReply,
  onTogglePin,
  onToggleReaction,
  isBookmarked = false,
  onToggleBookmark,
  onJumpToMessage,
  isAutoEdit = false,
  onAutoEditConsumed,
  onRetryOutbox,
  onCancelOutbox,
  selectionMode = false,
  isSelected = false,
  onToggleSelect,
  onForwardMessage,
  onOpenLightbox,
  groupHostId = null,
  quickReactionEmojis,
  onCustomizeQuickReactions,
  onVotePoll,
  onClosePoll,
  isLiveArrival = false,
  expiryNowMs,
  spoilerResetVersion = 0,
  contactNicknames,
  onAvatarClick,
}: MessageBubbleProps) {
  const renderedSeenBy = visibleSeenBy ?? message.seen_by;
  const senderDisplay = resolveUserDisplayName(
    message.sender_id,
    message.sender_display_name,
    contactNicknames
  );
  const [editing, setEditing] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [draftText, setDraftText] = useState(message.text || "");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [senderAvatarFailed, setSenderAvatarFailed] = useState(false);
  const [failedSeenAvatars, setFailedSeenAvatars] = useState<Set<string>>(() => new Set());
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [swipeOffsetPx, setSwipeOffsetPx] = useState(0);
  const [reactionPickerOpen, setReactionPickerOpen] = useState(false);
  const [showAllReactions, setShowAllReactions] = useState(false);
  const [reactionPickerPos, setReactionPickerPos] = useState<{ left: number; top: number } | null>(null);
  const [savingFile, setSavingFile] = useState(false);
  const [confirmExecSave, setConfirmExecSave] = useState(false);
  const [fileSaveError, setFileSaveError] = useState<string | null>(null);
  const [selectedQuote, setSelectedQuote] = useState<string | null>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastEditHeightRef = useRef<number>(0);
  const editResizeCancelRef = useRef<(() => void) | null>(null);
  const reactionPickerRef = useRef<HTMLDivElement | null>(null);
  const reactionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const touchGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    abortedByVerticalScroll: boolean;
    longPressFired: boolean;
  } | null>(null);

  const clearLongPressTimer = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  useEffect(() => clearLongPressTimer, []);

  useLayoutEffect(() => {
    if (!reactionPickerOpen || typeof window === "undefined") {
      setReactionPickerPos(null);
      return;
    }
    const trigger = reactionTriggerRef.current;
    const picker = reactionPickerRef.current;
    if (!trigger || !picker) return;
    const tr = trigger.getBoundingClientRect();
    const pr = picker.getBoundingClientRect();
    const pad = 8;
    const gap = 6;
    const aboveTop = tr.top - pr.height - gap;
    const rawTop = aboveTop >= pad ? aboveTop : tr.bottom + gap;
    const rootFontSizePx =
      parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16;
    const top = clampFloatingTopBelowTitlebar(
      rawTop,
      pr.height,
      window.innerHeight,
      rootFontSizePx,
      pad
    );
    const rawLeft = isOwn ? tr.right - pr.width : tr.left;
    const left = Math.max(pad, Math.min(rawLeft, window.innerWidth - pr.width - pad));
    setReactionPickerPos({ left, top });
  }, [reactionPickerOpen, showAllReactions, isOwn]);

  useEscapeLayer({
    active: reactionPickerOpen,
    onEscape: () => setReactionPickerOpen(false),
  });

  useEffect(() => {
    if (!reactionPickerOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        reactionPickerRef.current &&
        !reactionPickerRef.current.contains(target) &&
        !(reactionTriggerRef.current && reactionTriggerRef.current.contains(target))
      ) {
        setReactionPickerOpen(false);
      }
    };
    const handleDismiss = () => setReactionPickerOpen(false);
    document.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("scroll", handleDismiss, true);
    window.addEventListener("resize", handleDismiss);
    window.addEventListener("blur", handleDismiss);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("scroll", handleDismiss, true);
      window.removeEventListener("resize", handleDismiss);
      window.removeEventListener("blur", handleDismiss);
    };
  }, [reactionPickerOpen]);

  const copyText = getMessageCopyText(message);

  // Enter edit mode automatically when the parent flags this message via
  // the composer's "ArrowUp to edit last message" shortcut (issue #98),
  // instead of requiring a hover + click on a message that may have
  // scrolled out of view. `onAutoEditConsumed` is called right away so
  // the parent clears the flag and this effect doesn't re-fire.
  useEffect(() => {
    if (!isAutoEdit) return;
    setDraftText(message.text || "");
    setEditing(true);
    onAutoEditConsumed?.();
  }, [isAutoEdit, message.text, onAutoEditConsumed]);

  const resizeEditTextarea = (shouldShrinkCheck = false) => {
    const el = editTextareaRef.current;
    if (!el) return;
    editResizeCancelRef.current?.();
    editResizeCancelRef.current = scheduleTextareaResize(
      el,
      lastEditHeightRef,
      window.requestAnimationFrame.bind(window),
      window.cancelAnimationFrame.bind(window),
      160,
      shouldShrinkCheck
    );
  };

  // Autosize once the textarea mounts (editing starts) so an existing
  // multi-line message doesn't open clipped to a single row.
  useEffect(() => {
    if (editing) {
      resizeEditTextarea(true);
      requestAnimationFrame(() => {
        const el = editTextareaRef.current;
        if (el) el.setSelectionRange(el.value.length, el.value.length);
      });
    } else {
      lastEditHeightRef.current = 0;
    }
    return () => {
      editResizeCancelRef.current?.();
      editResizeCancelRef.current = null;
    };
  }, [editing]);

  const effectiveExpiryNowMs = expiryNowMs && expiryNowMs > 0 ? expiryNowMs : Date.now();
  const expiryLabel = useMemo(
    () =>
      message.expires_at
        ? formatRemainingExpiryLabel(message.expires_at, new Date(effectiveExpiryNowMs))
        : null,
    [message.expires_at, effectiveExpiryNowMs]
  );

  const handleCopy = async () => {
    if (!copyText) return;
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access unavailable; silently ignore (non-critical UX affordance).
    }
  };

  const { timestampDisplay, fullTimestamp } = useMemo(() => {
    const { timeLabel, dateLabel } = formatMessageTimestamp(message.created_at, new Date(), use24Hour);
    return {
      timestampDisplay: dateLabel ? `${dateLabel}, ${timeLabel}` : timeLabel,
      fullTimestamp: formatFullMessageTimestamp(message.created_at, use24Hour),
    };
  }, [message.created_at, use24Hour]);

  // Slack/Discord "you were mentioned" highlight (issue #102): only ever
  // called out on a received message — the viewer's own sends are never
  // highlighted back at them.
  const directlyMentioned = useMemo(
    () => !isOwn && messageMentionsUser(message.text, currentUsername),
    [isOwn, message.text, currentUsername]
  );
  const mentionedEveryone = useMemo(
    () => !isOwn && isGroup && messageMentionsAll(message.text),
    [isOwn, isGroup, message.text]
  );
  const mentionsMe = directlyMentioned || mentionedEveryone;

  const submitEdit = async () => {
    const trimmed = draftText.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await onEdit(message.id, trimmed);
      setEditing(false);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitEdit();
  };

  const handleEditKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (shouldSubmitMessageEditOnKeyDown(e.key, e.shiftKey)) {
      e.preventDefault();
      if (!busy) void submitEdit();
    }
  };

  const handleRemove = async () => {
    setBusy(true);
    try {
      await onRemove(message.id);
    } finally {
      setBusy(false);
    }
  };

  const spacingClass = isGroupedWithPrev ? "mt-1" : "mt-4 first:mt-0";
  const canEdit = isOwn && Boolean(message.text) && !message.poll;
  const bubbleRadiusClass = getBubbleRadiusClass(isOwn, isGroupedWithPrev, isGroupedWithNext);

  const handleBubbleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if ((e.key === "F10" && e.shiftKey) || e.key === "ContextMenu") {
      if (message.status === "verified" && !message.is_removed && !message.pending && !editing) {
        e.preventDefault();
        const rect = e.currentTarget.getBoundingClientRect();
        setMenuPos({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
        return;
      }
    }
    if (e.key !== "Escape") return;
    const action = resolveMessageBubbleEscapeAction(editing, confirmingRemove);
    if (action === "cancel_edit") {
      e.preventDefault();
      e.stopPropagation();
      setEditing(false);
    } else if (action === "cancel_remove_confirm") {
      e.preventDefault();
      e.stopPropagation();
      setConfirmingRemove(false);
    }
    // action === "none": let Escape propagate (e.g. to close an unrelated modal).
  };

  // Fail-closed verification banner (Constitution Principle IV & Contract §1.2 / §4)
  if (message.status === "verification_failed") {
    return (
      <div className={`${spacingClass} flex flex-col ${isOwn ? "items-end" : "items-start"}`}>
        <div className="max-w-md rounded-2xl px-3.5 py-2.5 bg-[var(--status-alert)]/10 border border-[var(--status-alert)]/40 text-[var(--status-alert-text)] flex items-center gap-2 text-xs font-medium">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>Verification failed — content blocked</span>
        </div>
        <span className="mt-1 text-xs tabular-nums text-[var(--text-muted)]">
          {senderDisplay} • <span title={fullTimestamp}>{timestampDisplay}</span>
        </span>
      </div>
    );
  }

  // Removed message pill (FR-010)
  if (message.is_removed || message.status === "removed") {
    return (
      <div className={`${spacingClass} flex flex-col ${isOwn ? "items-end" : "items-start"}`}>
        <div className="px-3.5 py-2 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)]/50 text-xs italic text-[var(--text-muted)]">
          Message removed
        </div>
        <span className="mt-1 text-xs tabular-nums text-[var(--text-muted)]">
          {senderDisplay} • <span title={fullTimestamp}>{timestampDisplay}</span>
        </span>
      </div>
    );
  }

  if (message.system_notice) {
    const notice = message.system_notice;
    let noticeText = "";
    let NoticeIcon = Timer;
    let iconClass = "w-3 h-3 shrink-0 text-[var(--accent-text)]";

    switch (notice.kind) {
      case "disappearing_timer_changed": {
        const ttl = notice.ttl_seconds;
        noticeText =
          ttl == null
            ? `${senderDisplay} turned off disappearing messages`
            : `${senderDisplay} set disappearing messages to ${formatDisappearingTimerLongLabel(ttl)}`;
        NoticeIcon = Timer;
        iconClass = "w-3 h-3 shrink-0 text-[var(--status-warning-text)]";
        break;
      }
      case "chat_background_changed": {
        noticeText = notice.is_reset
          ? `${senderDisplay} reset the chat background to default`
          : `${senderDisplay} changed the chat background`;
        NoticeIcon = ImageIcon;
        break;
      }
      case "group_name_changed": {
        noticeText = `${senderDisplay} changed the group name to "${notice.new_name}"`;
        NoticeIcon = Pencil;
        break;
      }
      case "group_avatar_changed": {
        noticeText = notice.is_removed
          ? `${senderDisplay} removed the group avatar`
          : `${senderDisplay} changed the group avatar`;
        NoticeIcon = Users;
        break;
      }
    }

    return (
      <div id={`msg-${message.id}`} className="my-3 flex flex-col items-center text-center">
        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full border border-[var(--border-default)] bg-[var(--bg-surface)]/85 backdrop-blur-xs text-xs text-[var(--text-muted)]">
          <NoticeIcon className={iconClass} />
          <span>{noticeText}</span>
        </div>
        <span className="mt-1 text-xs tabular-nums text-[var(--text-muted)]" title={fullTimestamp}>
          {timestampDisplay}
        </span>
      </div>
    );
  }

  const menuItems: ContextMenuItem[] =
    menuPos || mobileSheetOpen
      ? buildMessageContextMenuItems({
          menuOpen: true,
          isOwn,
          message,
          isBookmarked,
          isSelected,
          selectedQuote,
          copyText,
          hasReactionHandler: Boolean(onToggleReaction),
          onReact: () => {
            setShowAllReactions(false);
            setReactionPickerOpen(true);
          },
          onReply,
          onQuoteReply: () => {
            onReply(message, selectedQuote);
            setSelectedQuote(null);
            if (typeof window !== "undefined") {
              window.getSelection()?.removeAllRanges();
            }
          },
          onCopy: () => void handleCopy(),
          onTogglePin,
          onToggleBookmark,
          onForwardMessage,
          onToggleSelect,
          onEditStart: () => {
            setDraftText(message.text || "");
            setEditing(true);
          },
          onConfirmRemove: () => setConfirmingRemove(true),
        })
      : [];

  const isOutbox = Boolean(message.outboxStatus);
  const deliveryState = resolveMessageDeliveryState(message, isOwn);

  const handleTouchPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch" || editing || message.pending || isOutbox || selectionMode) {
      return;
    }
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea, select")) return;
    clearLongPressTimer();
    touchGestureRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      abortedByVerticalScroll: false,
      longPressFired: false,
    };
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      const g = touchGestureRef.current;
      if (!g || g.abortedByVerticalScroll) return;
      g.longPressFired = true;
      navigator.vibrate?.(10);
      refreshSelectionQuote();
      setMobileSheetOpen(true);
    }, LONG_PRESS_DELAY_MS);
  };

  const handleTouchPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = touchGestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (shouldCancelLongPress(dx, dy)) {
      clearLongPressTimer();
    }
    if (g.longPressFired || g.abortedByVerticalScroll) return;
    const swipe = computeSwipeReplyOffset(dx, dy);
    if (swipe.abortedByVerticalScroll) {
      g.abortedByVerticalScroll = true;
      clearLongPressTimer();
      setSwipeOffsetPx(0);
      return;
    }
    setSwipeOffsetPx(swipe.offsetPx);
  };

  const handleTouchPointerEnd = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const g = touchGestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    clearLongPressTimer();
    if (!cancelled && !g.longPressFired && !g.abortedByVerticalScroll) {
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      if (computeSwipeReplyOffset(dx, dy).triggered) {
        navigator.vibrate?.(10);
        onReply(message);
      }
    }
    touchGestureRef.current = null;
    setSwipeOffsetPx(0);
  };

  const handleBubbleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    const hasInteractiveAncestor = Boolean(
      target?.closest(
        "[data-no-dblclick-reply], a, button, input, textarea, select, code, pre, img, video, audio"
      )
    );
    const selectedText =
      typeof window !== "undefined" ? window.getSelection()?.toString() ?? "" : "";
    if (
      shouldTriggerDoubleClickReply({
        message,
        editing,
        selectionMode,
        targetTagName: target?.tagName ?? null,
        hasInteractiveAncestor,
        selectedText,
      })
    ) {
      onReply(message);
    }
  };

  const refreshSelectionQuote = () => {
    if (
      typeof window === "undefined" ||
      editing ||
      message.pending ||
      isOutbox ||
      message.status !== "verified" ||
      message.is_removed ||
      Boolean(message.system_notice)
    ) {
      setSelectedQuote(null);
      return;
    }
    const q = extractSelectedMessageQuote(window.getSelection(), message.id);
    setSelectedQuote(q);
  };

  return (
    <div
      id={`msg-${message.id}`}
      tabIndex={0}
      onKeyDown={handleBubbleKeyDown}
      onMouseUp={refreshSelectionQuote}
      onKeyUp={refreshSelectionQuote}
      onContextMenu={(e) => {
        if (editing || message.pending || isOutbox) return;
        e.preventDefault();
        refreshSelectionQuote();
        setMenuPos({ x: e.clientX, y: e.clientY });
      }}
      className={`ui-focus-ring-inset rounded-xl relative ${spacingClass} timeline-message-row ${isLiveArrival ? "animate-message-in " : ""}group flex flex-col ${isOwn ? "items-end" : "items-start"}`}
    >
      {selectedQuote && (
        <div
          data-no-dblclick-reply="true"
          className={`mb-1 flex ${isOwn ? "justify-end" : "justify-start ml-9"}`}
        >
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onReply(message, selectedQuote);
              setSelectedQuote(null);
              if (typeof window !== "undefined") {
                window.getSelection()?.removeAllRanges();
              }
            }}
            className="inline-flex items-center gap-1.5 min-h-7 px-2.5 py-1 rounded-full bg-[var(--bg-surface-elevated)] border border-[var(--border-elevated)] shadow-[var(--shadow-elevated)] text-xs font-medium text-[var(--accent-text)] hover:bg-[var(--bg-hover)] ui-focus-ring motion-safe:active:scale-[0.97] transition-all"
          >
            <Quote className="w-3 h-3" />
            <span>Quote &amp; Reply</span>
          </button>
        </div>
      )}
      {!isOwn && !isGroupedWithPrev && (
        <span className="mb-1 ml-9 text-xs font-medium text-[var(--text-muted)]">
          {senderDisplay}
        </span>
      )}

      <div
        onPointerDown={handleTouchPointerDown}
        onPointerMove={handleTouchPointerMove}
        onPointerUp={(e) => handleTouchPointerEnd(e, false)}
        onPointerCancel={(e) => handleTouchPointerEnd(e, true)}
        style={
          swipeOffsetPx > 0
            ? { transform: `translateX(${swipeOffsetPx}px)` }
            : undefined
        }
        className={`relative flex items-end gap-1.5 max-w-[min(75%,42rem)] ${
          swipeOffsetPx === 0 ? "transition-transform duration-150" : ""
        }`}
      >
        {swipeOffsetPx > 0 && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -left-8 top-1/2 -translate-y-1/2 flex h-7 w-7 items-center justify-center rounded-full bg-[var(--bg-surface-elevated)] text-[var(--accent-text)] shadow-xs"
          >
            <Reply className="w-3.5 h-3.5" />
          </span>
        )}
        {!editing && !message.pending && !isOutbox && !selectionMode && (
          <div
            data-no-dblclick-reply="true"
            className={`absolute -top-3 ${isOwn ? "right-1" : "left-8"} z-20 flex items-center gap-0.5 rounded-full border border-[var(--border-elevated)] bg-[var(--bg-surface-elevated)] px-1 py-0.5 shadow-[var(--shadow-elevated)] transition-opacity ${
              confirmingRemove || reactionPickerOpen || menuPos !== null
                ? "opacity-100 pointer-events-auto"
                : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto"
            }`}
          >
            {confirmingRemove ? (
              <>
                <button
                  type="button"
                  onClick={handleRemove}
                  disabled={busy}
                  className="ui-btn-danger !min-h-7 !px-2.5 !py-0.5 text-xs"
                >
                  Confirm
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingRemove(false)}
                  disabled={busy}
                  className="ui-btn-ghost !min-h-7 !px-2.5 !py-0.5 text-xs"
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                {onToggleReaction && (
                  <button
                    ref={reactionTriggerRef}
                    type="button"
                    onClick={() => {
                      setShowAllReactions(false);
                      setReactionPickerOpen((v) => !v);
                    }}
                    disabled={busy}
                    aria-label="Add reaction"
                    className="ui-icon-btn-sm hover:text-[var(--accent-text)]"
                    title="React"
                  >
                    <SmilePlus className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onReply(message)}
                  disabled={busy}
                  aria-label="Reply to message"
                  className="ui-icon-btn-sm"
                  title="Reply"
                >
                  <Reply className="w-3.5 h-3.5" />
                </button>
                {canEdit ? (
                  <button
                    type="button"
                    onClick={() => {
                      setDraftText(message.text || "");
                      setEditing(true);
                    }}
                    disabled={busy}
                    aria-label="Edit message"
                    className="ui-icon-btn-sm"
                    title="Edit message"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                ) : (
                  copyText && (
                    <button
                      type="button"
                      onClick={() => void handleCopy()}
                      disabled={busy}
                      aria-label="Copy message text"
                      className="ui-icon-btn-sm"
                      title={copied ? "Copied!" : "Copy text"}
                    >
                      {copied ? (
                        <Check className="w-3.5 h-3.5 text-[var(--status-online-text)]" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                  )
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    refreshSelectionQuote();
                    if (
                      typeof window !== "undefined" &&
                      window.innerWidth < NARROW_LAYOUT_BREAKPOINT_PX
                    ) {
                      setMobileSheetOpen(true);
                      return;
                    }
                    const rect = e.currentTarget.getBoundingClientRect();
                    setMenuPos({ x: rect.left, y: rect.bottom + 4 });
                  }}
                  disabled={busy}
                  aria-label="More message actions"
                  aria-expanded={menuPos !== null || mobileSheetOpen}
                  className="ui-icon-btn-sm"
                  title="More actions"
                >
                  <MoreHorizontal className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </div>
        )}
        {selectionMode && onToggleSelect && !isOutbox && (
          <input
            type="checkbox"
            checked={isSelected}
            onChange={() => onToggleSelect(message.id)}
            aria-label="Select message"
            className="ui-focus-ring mb-2 w-4 h-4 accent-[var(--accent-primary)] cursor-pointer shrink-0 rounded"
          />
        )}
        {!isOwn && (
          <div className="w-7 shrink-0 flex justify-center">
            {!isGroupedWithNext &&
              (() => {
                const avatarVisual =
                  message.sender_avatar_url && !senderAvatarFailed ? (
                    <ResolvedImage
                      src={message.sender_avatar_url}
                      alt=""
                      decoding="async"
                      onError={() => setSenderAvatarFailed(true)}
                      className="w-7 h-7 rounded-full object-cover"
                    />
                  ) : (
                    <div
                      aria-hidden="true"
                      className="w-7 h-7 rounded-full bg-[var(--accent-primary)]/18 text-[var(--accent-text)] text-xs font-semibold flex items-center justify-center"
                    >
                      {getInitials(senderDisplay)}
                    </div>
                  );
                if (!onAvatarClick) {
                  return avatarVisual;
                }
                return (
                  <button
                    type="button"
                    data-profile-preview-trigger="true"
                    aria-label={`View profile for ${senderDisplay}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onAvatarClick(
                        {
                          userId: message.sender_id,
                          username: message.sender_username,
                          displayName: senderDisplay,
                          avatarUrl: message.sender_avatar_url,
                        },
                        e.currentTarget.getBoundingClientRect()
                      );
                    }}
                    className="rounded-full hover:opacity-90 ui-focus-ring transition-opacity cursor-pointer"
                  >
                    {avatarVisual}
                  </button>
                );
              })()}
          </div>
        )}

        <div
          onDoubleClick={handleBubbleDoubleClick}
          className={`min-w-0 max-w-full ${bubbleRadiusClass} px-3.5 py-2.5 text-sm leading-[1.5] border transition-shadow ${
            isOwn
              ? "bg-[var(--bg-bubble)] text-white border-black/10 dark:border-white/10"
              : mentionsMe
              ? "bg-[var(--status-warning)]/10 text-[var(--text-primary)] border-[var(--status-warning)]/50"
              : "bg-[var(--bg-bubble-peer)] text-[var(--text-primary)] border-[var(--border-default)]"
          } ${message.pending ? "opacity-75" : ""} ${
            isHighlighted
              ? "ring-2 ring-[var(--accent-primary)] ring-offset-2 ring-offset-[var(--bg-canvas)]"
              : ""
          }`}
        >
          {editing ? (
            <div className="min-w-[220px] max-w-lg">
              <div
                aria-hidden="true"
                className="invisible h-0 overflow-hidden whitespace-pre-wrap break-words text-sm leading-[1.5] px-2.5 pr-16"
              >
                {draftText || " "}
              </div>
              <form onSubmit={handleSaveEdit} className="flex items-end gap-1.5 w-full">
                <textarea
                  ref={editTextareaRef}
                  value={draftText}
                  onChange={(e) => {
                    const next = e.target.value;
                    setDraftText(next);
                    resizeEditTextarea(next.length < draftText.length);
                  }}
                  onKeyDown={handleEditKeyDown}
                  autoFocus
                  rows={1}
                  className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-black/25 text-white text-sm leading-[1.5] resize-none overflow-y-hidden max-h-40 focus:outline-none ui-focus-ring"
                />
                <button
                  type="submit"
                  disabled={busy}
                  className="ui-icon-btn-sm !text-white bg-white/20 hover:bg-white/30 shrink-0"
                  title="Save (Enter)"
                >
                  <Check className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setEditing(false)}
                  className="ui-icon-btn-sm !text-white/90 hover:!text-white hover:bg-white/15 shrink-0"
                  title="Cancel (Esc)"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </form>
              <p className="mt-1 text-xs text-white/75">Enter to save · Esc to cancel</p>
            </div>
          ) : (
            <>
              {message.is_forwarded && (
                <div
                  className={`mb-1 inline-flex items-center gap-1 text-xs font-medium italic ${
                    isOwn ? "text-white/80" : "text-[var(--text-muted)]"
                  }`}
                >
                  <Forward className="w-3 h-3" />
                  <span>Forwarded</span>
                </div>
              )}
              {message.reply_to && (
                <button
                  type="button"
                  onClick={() => onJumpToMessage?.(message.reply_to!.message_id)}
                  className={`ui-focus-ring mb-2 block w-full max-w-full overflow-hidden text-left px-2.5 py-1.5 rounded-lg border-l-2 text-xs transition-colors ${
                    isOwn
                      ? "bg-black/20 border-white/70 text-white/90 hover:bg-black/30"
                      : "bg-[var(--bg-canvas)]/70 border-[var(--accent-primary)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-semibold truncate">
                      {resolveUserDisplayName(
                        message.reply_to.sender_id,
                        message.reply_to.sender_display_name,
                        contactNicknames
                      )}
                    </span>
                    {message.reply_to.status === "verified" && message.reply_to.is_edited && (
                      <span className="italic opacity-75 shrink-0">Edited</span>
                    )}
                  </div>
                  <div className="truncate opacity-80">
                    {message.reply_to.status === "removed"
                      ? "Message removed"
                      : message.reply_to.status === "expired"
                      ? "Expired message"
                      : message.reply_to.status === "verification_failed"
                      ? "Unverified message"
                      : message.reply_to.quoted_text
                      ? `“${maskSpoilersInText(message.reply_to.quoted_text)}”`
                      : (message.reply_to.text ? maskSpoilersInText(message.reply_to.text) : null) ||
                        (message.reply_to.has_attachment
                          ? message.reply_to.attachment_is_spoiler
                            ? formatSpoilerMediaLabel(message.reply_to.attachment_mime)
                            : "Encrypted attachment"
                          : "Encrypted message")}
                  </div>
                </button>
              )}
              {message.text && (
                <div data-message-quote-root={message.id}>
                  <FormattedMessageText
                    text={message.text}
                    searchQuery={searchQuery}
                    isOwn={isOwn}
                    spoilerResetVersion={spoilerResetVersion}
                    jumbo={
                      message.status === "verified" &&
                      !message.is_removed &&
                      !message.attachment &&
                      !message.poll
                    }
                  />
                </div>
              )}
              {message.status === "verified" &&
                !message.is_removed &&
                message.link_preview && (
                  <a
                    href={message.link_preview.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-no-dblclick-reply="true"
                    onClick={(e) => handleExternalLinkClick(e, message.link_preview!.url)}
                    className={`mt-2 block rounded-xl border px-3 py-2 text-left transition-colors ${
                      isOwn
                        ? "bg-black/20 border-white/20 hover:bg-black/30 text-white"
                        : "bg-[var(--bg-canvas)]/70 border-[var(--border-default)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"
                    }`}
                  >
                    {message.link_preview.site_name && (
                      <div
                        className={`text-xs font-semibold uppercase tracking-wider truncate ${
                          isOwn ? "text-white/75" : "text-[var(--text-muted)]"
                        }`}
                      >
                        {message.link_preview.site_name}
                      </div>
                    )}
                    <div className="text-xs font-semibold line-clamp-2">
                      {message.link_preview.title}
                    </div>
                    {message.link_preview.description && (
                      <div
                        className={`mt-0.5 text-xs line-clamp-2 ${
                          isOwn ? "text-white/80" : "text-[var(--text-muted)]"
                        }`}
                      >
                        {message.link_preview.description}
                      </div>
                    )}
                  </a>
                )}
              {message.poll && (
                <MessageBubblePoll message={message} isOwn={isOwn} currentUserId={currentUserId} groupHostId={groupHostId} contactNicknames={contactNicknames} busy={busy} setBusy={setBusy} onVotePoll={onVotePoll} onClosePoll={onClosePoll} />
              )}
              {message.attachment &&
                (message.attachment.kind === "file" ? (
                  <MessageFileAttachment message={message} isOwn={isOwn} savingFile={savingFile} setSavingFile={setSavingFile} confirmExecSave={confirmExecSave} setConfirmExecSave={setConfirmExecSave} fileSaveError={fileSaveError} setFileSaveError={setFileSaveError} />
                ) : (
                  <MediaViewer
                    conversationId={message.conversation_id}
                    messageId={message.id}
                    attachment={message.attachment}
                    isOwn={isOwn}
                    spoilerResetVersion={spoilerResetVersion}
                    onOpenLightbox={onOpenLightbox}
                  />
                ))}
            </>
          )}
        </div>
      </div>

      {reactionPickerOpen &&
        onToggleReaction &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={reactionPickerRef}
            style={
              reactionPickerPos
                ? { left: reactionPickerPos.left, top: reactionPickerPos.top }
                : { left: 8, top: 8, visibility: "hidden" }
            }
            className="fixed z-50"
          >
            {showAllReactions ? (
              <Suspense fallback={null}>
                <EmojiPickerPopover
                  onSelect={(emoji) => {
                    setReactionPickerOpen(false);
                    void onToggleReaction(message.id, emoji);
                  }}
                  onClose={() => setReactionPickerOpen(false)}
                  align={isOwn ? "right" : "left"}
                />
              </Suspense>
            ) : (
              <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[var(--border-elevated)] bg-[var(--bg-surface-elevated)] p-1.5 shadow-[var(--shadow-elevated)] max-w-xs">
                {resolveQuickReactionEmojis(quickReactionEmojis).map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => {
                      setReactionPickerOpen(false);
                      void onToggleReaction(message.id, emoji);
                    }}
                    aria-label={`React with ${emoji}`}
                    className="ui-icon-btn-sm text-sm"
                  >
                    {emoji}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setShowAllReactions(true)}
                  aria-label="More reactions"
                  className="px-2 min-h-7 rounded-lg text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] ui-focus-ring motion-safe:active:scale-[0.97]"
                >
                  More
                </button>
                {onCustomizeQuickReactions && (
                  <button
                    type="button"
                    onClick={() => {
                      setReactionPickerOpen(false);
                      onCustomizeQuickReactions();
                    }}
                    aria-label="Customize quick reactions"
                    title="Customize quick reactions"
                    className="px-2 min-h-7 rounded-lg text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] ui-focus-ring motion-safe:active:scale-[0.97]"
                  >
                    Edit
                  </button>
                )}
              </div>
            )}
          </div>,
          document.body
        )}

      {message.reactions.length > 0 && (
        <MessageReactionChips message={message} isOwn={isOwn} currentUserId={currentUserId} contactNicknames={contactNicknames} onToggleReaction={onToggleReaction} />
      )}

      {(!isGroupedWithNext ||
        message.is_edited ||
        message.is_pinned ||
        expiryLabel !== null ||
        mentionsMe ||
        deliveryState !== null ||
        renderedSeenBy.length > 0 ||
        message.pending ||
        message.outboxStatus) && (
        <div className={`mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)] ${!isOwn ? "ml-9" : ""}`}>
          {!isGroupedWithNext && (
            <span className="tabular-nums" title={fullTimestamp}>
              {timestampDisplay}
            </span>
          )}
          {expiryLabel && (
            <span
              className="inline-flex items-center gap-1 text-[var(--status-warning-text)] tabular-nums"
              title={`Expires at ${message.expires_at}`}
            >
              <Timer className="w-3 h-3" />
              <span>{expiryLabel === "Expiring..." ? expiryLabel : `Expires in ${expiryLabel}`}</span>
            </span>
          )}
          {deliveryState === "sent" && (
            <span
              className="inline-flex items-center gap-0.5 text-[var(--text-muted)] opacity-85"
              title="Sent"
            >
              <Check className="w-3 h-3" />
              <span>Sent</span>
            </span>
          )}
          {message.outboxStatus === "queued" && <span className="italic opacity-80">Queued (offline)</span>}
          {message.outboxStatus === "sending" && <span className="italic opacity-80">Sending...</span>}
          {message.outboxStatus === "failed" && (
            <span className="inline-flex items-center gap-1.5 text-[var(--status-alert-text)]">
              <span className="font-medium">
                Failed{message.outboxError ? `: ${message.outboxError}` : ""}
              </span>
              {onRetryOutbox && (
                <button
                  type="button"
                  onClick={() => onRetryOutbox(message.id)}
                  className="min-h-7 px-2 py-0.5 rounded bg-[var(--status-alert)]/15 hover:bg-[var(--status-alert)]/25 font-semibold motion-safe:active:scale-[0.97] ui-focus-ring"
                >
                  Retry
                </button>
              )}
              {onCancelOutbox && (
                <button
                  type="button"
                  onClick={() => onCancelOutbox(message.id)}
                  className="min-h-7 px-2 py-0.5 rounded bg-[var(--bg-hover)] hover:bg-[var(--bg-hover-strong)] text-[var(--text-muted)] hover:text-[var(--text-primary)] motion-safe:active:scale-[0.97] ui-focus-ring"
                >
                  Cancel
                </button>
              )}
            </span>
          )}
          {message.pending && !message.outboxStatus && <span className="italic opacity-80">Sending...</span>}
          {message.is_edited && <span className="italic">Edited</span>}
          {message.is_pinned && (
            <span className="inline-flex items-center gap-1 text-[var(--accent-text)] font-medium">
              <Pin className="w-3 h-3" />
              Pinned
            </span>
          )}
          {mentionsMe && (
            <span className="inline-flex items-center gap-1 text-[var(--status-warning-text)] font-medium">
              <AtSign className="w-3 h-3" />
              {directlyMentioned ? "Mentioned you" : "Mentioned everyone"}
            </span>
          )}

          {renderedSeenBy.length > 0 && (
            <div
              className="flex items-center -space-x-1.5 pl-1"
              title={renderedSeenBy
                .map(
                  (s) =>
                    `Seen by ${resolveUserDisplayName(s.user_id, s.display_name, contactNicknames)} • ${formatClockTime(s.seen_at, use24Hour)}`
                )
                .join("\n")}
            >
              {renderedSeenBy.slice(0, 5).map((s) => {
                const seenName = resolveUserDisplayName(s.user_id, s.display_name, contactNicknames);
                return s.avatar_url && !failedSeenAvatars.has(s.avatar_url) ? (
                  <ResolvedImage
                    key={s.user_id}
                    src={s.avatar_url}
                    alt={seenName}
                    decoding="async"
                    onError={() =>
                      setFailedSeenAvatars((prev) => {
                        const url = s.avatar_url!;
                        if (prev.has(url)) return prev;
                        const next = new Set(prev);
                        next.add(url);
                        return next;
                      })
                    }
                    className="w-4 h-4 rounded-full object-cover ring-1 ring-[var(--bg-canvas)]"
                  />
                ) : (
                  <span
                    key={s.user_id}
                    className="w-4 h-4 rounded-full bg-[var(--accent-primary)]/80 text-white text-xs leading-none font-bold flex items-center justify-center ring-1 ring-[var(--bg-canvas)]"
                  >
                    {Array.from(seenName.trim())[0]?.toUpperCase() || "?"}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}

      {menuPos && (
        <ContextMenu
          x={menuPos.x}
          y={menuPos.y}
          items={menuItems}
          onClose={() => setMenuPos(null)}
          ariaLabel="Message actions"
        />
      )}

      {mobileSheetOpen && (
        <MobileActionSheet
          open={mobileSheetOpen}
          quickReactionEmojis={resolveQuickReactionEmojis(quickReactionEmojis)}
          onSelectReaction={
            onToggleReaction
              ? (emoji) => void onToggleReaction(message.id, emoji)
              : undefined
          }
          items={menuItems}
          onClose={() => setMobileSheetOpen(false)}
          ariaLabel="Message actions"
        />
      )}
    </div>
  );
});
