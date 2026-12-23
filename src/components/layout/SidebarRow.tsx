import { memo, useCallback, useEffect, useRef } from "react";
import { ResolvedImage } from "../common/ResolvedImage";
import { Bell, BellOff, Circle, NotebookPen, Pin, Timer, Users } from "lucide-react";
import type { ConversationDto, PresenceInfoDto, TypingUserDto } from "../../lib/types";
import { formatDisappearingTimerLabel, formatSidebarTimestamp, getInitials } from "../../lib/formatting";
import { getPresenceMeta, resolveUserDisplayName } from "../../lib/conversations";
import { buildConversationPreviewLabel, getConversationTitle } from "../../lib/ui-polish";
import { useConversationTypingUsers } from "../../hooks/usePresenceAndTypingStore";

export const PREWARM_DWELL_MS = 150;

interface SidebarRowProps {
  conv: ConversationDto;
  currentUserId: string;
  active: boolean;
  online: boolean;
  typingUsers?: TypingUserDto[];
  peerAvailability: PresenceInfoDto["availability"];
  isPinned: boolean;
  isMuted: boolean;
  isManuallyUnread: boolean;
  draftText: string;
  use24Hour: boolean;
  contactNicknames?: Record<string, string>;
  groupAvatarFailed: boolean;
  peerAvatarFailed: boolean;
  onSelectConversation: (conversationId: string) => void;
  onToggleMuted: (e: React.MouseEvent, conversationId: string) => void;
  onToggleManuallyUnread: (e: React.MouseEvent, conversationId: string) => void;
  onTogglePinned: (e: React.MouseEvent, conversationId: string) => void;
  onOpenContextMenu: (x: number, y: number, conv: ConversationDto) => void;
  onAvatarError: (url: string) => void;
  onPrewarmConversation?: (conversationId: string) => void;
}

export const SidebarRow = memo(function SidebarRow({
  conv,
  currentUserId,
  active,
  online,
  typingUsers,
  peerAvailability,
  isPinned,
  isMuted,
  isManuallyUnread,
  draftText,
  use24Hour,
  contactNicknames,
  groupAvatarFailed,
  peerAvatarFailed,
  onSelectConversation,
  onToggleMuted,
  onToggleManuallyUnread,
  onTogglePinned,
  onOpenContextMenu,
  onAvatarError,
  onPrewarmConversation,
}: SidebarRowProps) {
  const prewarmTimerRef = useRef<number | null>(null);

  const cancelPrewarm = useCallback(() => {
    if (prewarmTimerRef.current !== null) {
      window.clearTimeout(prewarmTimerRef.current);
      prewarmTimerRef.current = null;
    }
  }, []);

  const armPrewarm = useCallback(() => {
    if (active || !onPrewarmConversation || prewarmTimerRef.current !== null) return;
    prewarmTimerRef.current = window.setTimeout(() => {
      prewarmTimerRef.current = null;
      onPrewarmConversation(conv.id);
    }, PREWARM_DWELL_MS);
  }, [active, conv.id, onPrewarmConversation]);

  useEffect(() => cancelPrewarm, [cancelPrewarm]);
  const storeTypingUsers = useConversationTypingUsers(typingUsers === undefined ? conv.id : null);
  const typing = (typingUsers ?? storeTypingUsers).filter((t) => t.user_id !== currentUserId);
  const title = getConversationTitle(conv, currentUserId, contactNicknames);
  const peer = !conv.is_group
    ? conv.members.find((m) => m.user_id !== currentUserId)
    : undefined;
  const peerAvatarUrl = peer?.avatar_url;
  const showPeerAvatar = Boolean(peerAvatarUrl && !peerAvatarFailed);
  const previewLabel = buildConversationPreviewLabel(conv.latest_preview, draftText);
  const rowTimestamp = formatSidebarTimestamp(
    conv.latest_timestamp || conv.updated_at,
    new Date(),
    use24Hour
  );

  return (
    <div
      onMouseEnter={armPrewarm}
      onMouseLeave={cancelPrewarm}
      onContextMenu={(e) => {
        e.preventDefault();
        onOpenContextMenu(e.clientX, e.clientY, conv);
      }}
      className={`group relative w-full flex items-center px-1 py-0.5 rounded-xl border transition-colors ${
        active
          ? "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-primary)]"
          : "border-transparent hover:bg-[var(--bg-hover)] active:bg-[var(--bg-hover-strong)] text-[var(--text-primary)]"
      }`}
    >
      <button
        type="button"
        onFocus={armPrewarm}
        onBlur={cancelPrewarm}
        onClick={() => {
          cancelPrewarm();
          onSelectConversation(conv.id);
        }}
        onKeyDown={(e) => {
          if ((e.key === "F10" && e.shiftKey) || e.key === "ContextMenu") {
            e.preventDefault();
            const rect = e.currentTarget.getBoundingClientRect();
            onOpenContextMenu(rect.right - 20, rect.top + rect.height / 2, conv);
          }
        }}
        aria-current={active || undefined}
        className="ui-focus-ring-inset flex-1 flex items-center gap-3 min-w-0 px-2 py-2 rounded-xl text-left"
      >
        <div className="relative shrink-0">
          {conv.is_group && conv.avatar_url && !groupAvatarFailed ? (
            <ResolvedImage
              src={conv.avatar_url}
              alt={title}
              decoding="async"
              onError={() => onAvatarError(conv.avatar_url!)}
              className="w-9 h-9 rounded-full object-cover"
            />
          ) : showPeerAvatar && peerAvatarUrl ? (
            <ResolvedImage
              src={peerAvatarUrl}
              alt={title}
              decoding="async"
              onError={() => onAvatarError(peerAvatarUrl)}
              className="w-9 h-9 rounded-full object-cover"
            />
          ) : (
            <div className="w-9 h-9 rounded-full bg-[var(--accent-primary)]/20 text-[var(--accent-text)] text-xs font-semibold flex items-center justify-center">
              {conv.is_self ? (
                <NotebookPen className="w-4 h-4" />
              ) : conv.is_group ? (
                <Users className="w-4 h-4" />
              ) : (
                getInitials(title)
              )}
            </div>
          )}
          {!conv.is_self && (
            <span
              className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full ring-2 ring-[var(--bg-surface)] ${
                conv.is_group
                  ? online
                    ? "bg-[var(--status-online)]"
                    : "bg-[var(--status-offline)]"
                  : getPresenceMeta(peerAvailability).dotClass
              }`}
            />
          )}
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1 min-w-0">
              {isPinned && (
                <Pin
                  className="w-3 h-3 shrink-0 text-[var(--accent-text)]"
                  aria-label="Pinned"
                />
              )}
              <span className="text-[0.84375rem] leading-5 font-semibold truncate">{title}</span>
              {formatDisappearingTimerLabel(conv.disappearing_ttl_seconds) && (
                <Timer
                  className="w-3 h-3 shrink-0 text-[var(--status-warning-text)]"
                  aria-label={`Disappearing messages ${formatDisappearingTimerLabel(conv.disappearing_ttl_seconds)}`}
                />
              )}
              {isMuted && (
                <BellOff
                  className="w-3 h-3 shrink-0 text-[var(--text-muted)]"
                  aria-label="Muted"
                />
              )}
            </span>
            <span className="flex items-center gap-1.5 shrink-0 group-hover:opacity-0 group-focus-within:opacity-0 transition-opacity">
              {rowTimestamp && (
                <span className="text-xs tabular-nums text-[var(--text-muted)]">
                  {rowTimestamp}
                </span>
              )}
              {conv.unread_attention_message_ids.length > 0 && (
                <span
                  className="shrink-0 min-w-4 h-4 px-1 rounded-full bg-[var(--accent-primary)]/15 text-[var(--accent-text)] text-xs font-bold flex items-center justify-center tabular-nums"
                  aria-label={`${conv.unread_attention_message_ids.length} unread mentions or replies`}
                  title={`${conv.unread_attention_message_ids.length} unread mentions or replies`}
                >
                  @
                </span>
              )}
              {conv.unread_count > 0 && (
                <span
                  className={`shrink-0 min-w-4 h-4 px-1 rounded-full text-xs font-bold flex items-center justify-center tabular-nums ${
                    isMuted
                      ? "bg-[var(--bg-hover)] text-[var(--text-muted)]"
                      : "bg-[var(--accent-primary)] text-white"
                  }`}
                >
                  {conv.unread_count > 99 ? "99+" : conv.unread_count}
                </span>
              )}
              {conv.unread_count === 0 && isManuallyUnread && (
                <span
                  className={`shrink-0 w-2.5 h-2.5 rounded-full ${
                    isMuted ? "bg-[var(--text-muted)]" : "bg-[var(--accent-primary)]"
                  }`}
                  title="Marked unread"
                  aria-label="Marked unread"
                />
              )}
            </span>
          </div>

          {typing.length > 0 ? (
            <p className="text-xs italic text-[var(--status-online-text)] truncate">
              {typing
                .map((t) => resolveUserDisplayName(t.user_id, t.display_name, contactNicknames))
                .join(", ")}{" "}
              typing...
            </p>
          ) : (
            <p
              className={`text-xs truncate ${
                previewLabel.isDraft
                  ? "text-[var(--status-warning-text)] font-medium"
                  : "text-[var(--text-muted)]"
              }`}
            >
              {previewLabel.text}
            </p>
          )}
        </div>
      </button>
      <div className="absolute right-2 top-1/2 -translate-y-1/2 z-10 flex items-center gap-0.5 rounded-lg bg-[var(--bg-surface-elevated)]/95 border border-[var(--border-elevated)] shadow-[var(--shadow-elevated)] px-1 py-0.5 opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto transition-opacity">
        {!conv.is_self && (
          <button
            type="button"
            onClick={(e) => onToggleMuted(e, conv.id)}
            title={isMuted ? "Unmute conversation" : "Mute conversation"}
            aria-pressed={isMuted}
            className={`ui-icon-btn-sm ${
              isMuted
                ? "!text-[var(--text-primary)]"
                : "hover:!text-[var(--accent-text)]"
            }`}
          >
            {isMuted ? (
              <BellOff className="w-3.5 h-3.5" />
            ) : (
              <Bell className="w-3.5 h-3.5" />
            )}
          </button>
        )}
        {!conv.is_self && conv.unread_count === 0 && (
          <button
            type="button"
            onClick={(e) => onToggleManuallyUnread(e, conv.id)}
            title={isManuallyUnread ? "Mark as read" : "Mark as unread"}
            aria-pressed={isManuallyUnread}
            className={`ui-icon-btn-sm ${
              isManuallyUnread
                ? "!text-[var(--accent-text)]"
                : "hover:!text-[var(--accent-text)]"
            }`}
          >
            <Circle className={`w-3.5 h-3.5 ${isManuallyUnread ? "fill-current" : ""}`} />
          </button>
        )}
        <button
          type="button"
          onClick={(e) => onTogglePinned(e, conv.id)}
          title={isPinned ? "Unpin conversation" : "Pin conversation to top"}
          aria-pressed={isPinned}
          className={`ui-icon-btn-sm ${
            isPinned
              ? "!text-[var(--accent-text)]"
              : "hover:!text-[var(--accent-text)]"
          }`}
        >
          <Pin className={`w-3.5 h-3.5 ${isPinned ? "fill-current" : ""}`} />
        </button>
      </div>
    </div>
  );
});
