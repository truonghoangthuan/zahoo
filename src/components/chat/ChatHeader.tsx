import { memo, useEffect, useState } from "react";
import { ResolvedImage } from "../common/ResolvedImage";
import { ArrowLeft, Lock, NotebookPen, PanelRight, Search, Settings2, Timer, Users } from "lucide-react";
import {
  resolveEffectiveLastActive,
  useLastActiveByUser,
  useOnlineUserIdSet,
  usePresenceByUser,
} from "../../hooks/usePresenceAndTypingStore";
import { getPresenceMeta, resolveUserDisplayName } from "../../lib/conversations";
import { formatDisappearingTimerLabel, formatLastActiveLabel, getInitials } from "../../lib/formatting";
import type { ConversationDto, PresenceInfoDto } from "../../lib/types";
import type { ProfilePreviewTarget } from "../common/UserProfileCard";

interface ChatHeaderProps {
  conversation: ConversationDto;
  currentUserId: string;
  onlineUserIds?: Set<string>;
  presenceByUser?: Record<string, PresenceInfoDto>;
  inspectorOpen: boolean;
  pinnedCount: number;
  searchOpen: boolean;
  onToggleInspector: () => void;
  onToggleSearch: () => void;
  onOpenGroupDrawer: () => void;
  contactNicknames?: Record<string, string>;
  isWindowFocused?: boolean;
  onAvatarClick?: (target: ProfilePreviewTarget, anchorRect: DOMRect) => void;
  onBack?: () => void;
}

export const ChatHeader = memo(function ChatHeader({
  conversation,
  currentUserId,
  onlineUserIds,
  presenceByUser,
  inspectorOpen,
  pinnedCount,
  searchOpen,
  onToggleInspector,
  onToggleSearch,
  onOpenGroupDrawer,
  contactNicknames,
  isWindowFocused = true,
  onAvatarClick,
  onBack,
}: ChatHeaderProps) {
  const storeOnlineUserIds = useOnlineUserIdSet();
  const storePresenceByUser = usePresenceByUser();
  const lastActiveByUser = useLastActiveByUser();
  const effectiveOnlineUserIds = onlineUserIds ?? storeOnlineUserIds;
  const effectivePresenceByUser = presenceByUser ?? storePresenceByUser;
  const peer = !conversation.is_group
    ? conversation.members.find((m) => m.user_id !== currentUserId)
    : undefined;
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [, setRelativeTimeTick] = useState(0);

  useEffect(() => {
    setAvatarFailed(false);
  }, [conversation.id, peer?.avatar_url]);

  const title = conversation.is_self
    ? "Note to Self"
    : conversation.is_group
    ? conversation.name || "Untitled Group"
    : peer
    ? resolveUserDisplayName(peer.user_id, peer.display_name, contactNicknames) ||
      peer.username ||
      "Direct Chat"
    : "Direct Chat";

  const peerPresence = peer
    ? effectivePresenceByUser[peer.user_id] ?? {
        availability:
          peer.is_online || effectiveOnlineUserIds.has(peer.user_id)
            ? peer.availability !== "offline"
              ? peer.availability
              : ("available" as const)
            : ("offline" as const),
        status_note: peer.status_note,
      }
    : null;

  const isOnline = conversation.is_group
    ? conversation.members.some(
        (m) =>
          m.user_id !== currentUserId &&
          (m.is_online || effectiveOnlineUserIds.has(m.user_id))
      )
    : peerPresence !== null && peerPresence.availability !== "offline";

  const peerMeta = peerPresence ? getPresenceMeta(peerPresence.availability) : null;

  const peerLastActiveRaw = peer
    ? resolveEffectiveLastActive(
        peer.user_id,
        lastActiveByUser,
        peerPresence?.last_active_at,
        peer.last_active_at
      )
    : null;
  const peerLastActive =
    !conversation.is_group && !isOnline
      ? formatLastActiveLabel(peerLastActiveRaw)
      : null;

  useEffect(() => {
    if (conversation.is_group || conversation.is_self || isOnline || !isWindowFocused) {
      return;
    }
    const id = window.setInterval(() => {
      setRelativeTimeTick((t) => (t + 1) % 1_000_000);
    }, 30_000);
    return () => window.clearInterval(id);
  }, [conversation.is_group, conversation.is_self, isOnline, isWindowFocused]);

  const subtitle = conversation.is_self
    ? "Personal encrypted space"
    : conversation.is_group
    ? conversation.topic
      ? `${conversation.members.length} members · ${conversation.topic}`
      : `${conversation.members.length} members`
    : isOnline && peerMeta
    ? peerPresence?.status_note
      ? `${peerMeta.label} · ${peerPresence.status_note}`
      : peerPresence?.availability === "available"
      ? "Online"
      : peerMeta.label
    : peerLastActive ?? "Offline";

  const dotClass = conversation.is_group
    ? isOnline
      ? "bg-[var(--status-online)]"
      : "bg-[var(--status-offline)]"
    : peerMeta?.dotClass ?? "bg-[var(--status-offline)]";

  return (
    <header className="h-16 shrink-0 px-3 sm:px-5 gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 flex items-center justify-between">
      <div className="flex items-center gap-2 sm:gap-3 min-w-0">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to chats"
            className="ui-icon-btn min-h-11 min-w-11 shrink-0 -ml-1.5"
          >
            <ArrowLeft className="w-5 h-5" aria-hidden="true" />
          </button>
        )}
        <div className="relative shrink-0">
          {conversation.is_group && conversation.avatar_url && !avatarFailed ? (
            <ResolvedImage
              src={conversation.avatar_url}
              alt=""
              decoding="async"
              onError={() => setAvatarFailed(true)}
              className="w-9 h-9 rounded-full object-cover"
            />
          ) : !conversation.is_group && !conversation.is_self && peer && onAvatarClick ? (
            <button
              type="button"
              data-profile-preview-trigger="true"
              aria-label={`View profile for ${title}`}
              onClick={(e) =>
                onAvatarClick(
                  {
                    userId: peer.user_id,
                    username: peer.username,
                    displayName: title,
                    avatarUrl: peer.avatar_url,
                  },
                  e.currentTarget.getBoundingClientRect()
                )
              }
              className="ui-focus-ring block rounded-full hover:opacity-90 transition-opacity cursor-pointer"
            >
              {peer.avatar_url && !avatarFailed ? (
                <ResolvedImage
                  src={peer.avatar_url}
                  alt=""
                  decoding="async"
                  onError={() => setAvatarFailed(true)}
                  className="w-9 h-9 rounded-full object-cover"
                />
              ) : (
                <div aria-hidden="true" className="w-9 h-9 rounded-full bg-[var(--accent-primary)]/15 text-[var(--accent-text)] text-xs font-semibold flex items-center justify-center">
                  {getInitials(title)}
                </div>
              )}
            </button>
          ) : !conversation.is_group && peer?.avatar_url && !avatarFailed ? (
            <ResolvedImage
              src={peer.avatar_url}
              alt=""
              decoding="async"
              onError={() => setAvatarFailed(true)}
              className="w-9 h-9 rounded-full object-cover"
            />
          ) : (
            <div aria-hidden="true" className="w-9 h-9 rounded-full bg-[var(--accent-primary)]/15 text-[var(--accent-text)] text-xs font-semibold flex items-center justify-center">
              {conversation.is_self ? (
                <NotebookPen className="w-4 h-4" />
              ) : conversation.is_group ? (
                <Users className="w-4 h-4" />
              ) : (
                getInitials(title)
              )}
            </div>
          )}
          {!conversation.is_self && (
            <span
              aria-hidden="true"
              className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full ring-2 ring-[var(--bg-surface)] ${dotClass}`}
            />
          )}
        </div>

        <div className="min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <h2
              className="text-base font-semibold truncate"
              title={
                peer && contactNicknames?.[peer.user_id]
                  ? `${peer.display_name} (@${peer.username})`
                  : undefined
              }
            >
              {title}
            </h2>
            <span
              className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--seal-bg)] text-[var(--seal-accent)] text-xs font-medium"
              title="End-to-End Encrypted with ChaCha20-Poly1305 & Ed25519"
            >
              <Lock className="w-3 h-3" />
              E2EE
            </span>
            {formatDisappearingTimerLabel(conversation.disappearing_ttl_seconds) && (
              <span
                className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[var(--status-warning)]/12 text-[var(--status-warning-text)] text-xs font-medium tabular-nums"
                title="Disappearing messages timer enabled"
              >
                <Timer className="w-3 h-3" />
                {formatDisappearingTimerLabel(conversation.disappearing_ttl_seconds)}
              </span>
            )}
          </div>
          <p className="text-xs text-[var(--text-muted)] truncate">{subtitle}</p>
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onToggleSearch}
          aria-label="Search in conversation"
          aria-pressed={searchOpen}
          title="Search in conversation"
          className={`ui-icon-btn ${
            searchOpen
              ? "!bg-[var(--accent-primary)] !text-white"
              : ""
          }`}
        >
          <Search className="w-3.5 h-3.5" />
        </button>

        {conversation.is_group && (
          <button
            type="button"
            onClick={onOpenGroupDrawer}
            aria-label="Group Settings"
            title="Group Settings"
            className="ui-btn-secondary px-2.5 py-1.5 text-xs gap-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--accent-primary)]/50"
          >
            <Settings2 aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden @lg:inline">Group Settings</span>
          </button>
        )}

        <button
          type="button"
          onClick={onToggleInspector}
          aria-label="Vault Inspector"
          aria-pressed={inspectorOpen}
          title={inspectorOpen ? "Close Vault Inspector" : "Open Vault Inspector"}
          className={`ui-focus-ring motion-safe:active:scale-[0.97] min-h-8 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
            inspectorOpen
              ? "bg-[var(--accent-primary)] border-[var(--accent-primary)] text-white"
              : "border-[var(--border-control)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          }`}
        >
          <PanelRight aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
          <span className="hidden @lg:inline">Inspector</span>
          {pinnedCount > 0 && (
            <span
              className={`px-1.5 rounded-full text-xs font-semibold tabular-nums ${
                inspectorOpen
                  ? "bg-white/20 text-white"
                  : "bg-[var(--bg-surface-elevated)] text-[var(--text-muted)]"
              }`}
            >
              {pinnedCount}
            </span>
          )}
        </button>
      </div>
    </header>
  );
});
