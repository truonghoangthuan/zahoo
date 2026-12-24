import { useEffect, useRef, useState } from "react";
import { ResolvedImage } from "./ResolvedImage";
import { getInitials } from "../../lib/formatting";
import { useEscapeLayer } from "../../hooks/useDialogFocusAndEscape";

export interface ProfilePreviewTarget {
  userId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface AnchorRectLike {
  top: number;
  right: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
}

const CARD_WIDTH = 240;
const CARD_HEIGHT = 88;
const VIEWPORT_MARGIN = 12;

export function computeProfileCardPosition(
  anchorRect: AnchorRectLike,
  viewportWidth: number,
  viewportHeight: number,
  cardWidth = CARD_WIDTH,
  cardHeight = CARD_HEIGHT
): { top: number; left: number } {
  const gap = 8;
  let left = anchorRect.right + gap;
  if (left + cardWidth + VIEWPORT_MARGIN > viewportWidth) {
    left = anchorRect.left - cardWidth - gap;
  }
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - cardWidth - VIEWPORT_MARGIN);
  left = Math.max(VIEWPORT_MARGIN, Math.min(left, maxLeft));

  const maxTop = Math.max(VIEWPORT_MARGIN, viewportHeight - cardHeight - VIEWPORT_MARGIN);
  const top = Math.max(VIEWPORT_MARGIN, Math.min(anchorRect.top, maxTop));

  return { top, left };
}

interface UserProfileCardProps {
  user: ProfilePreviewTarget;
  currentUserId: string;
  anchorRect: AnchorRectLike;
  onClose: () => void;
}

export function UserProfileCard({
  user,
  currentUserId,
  anchorRect,
  onClose,
}: UserProfileCardProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [avatarFailed, setAvatarFailed] = useState(false);

  useEffect(() => {
    setAvatarFailed(false);
  }, [user.userId, user.avatarUrl]);

  useEscapeLayer({
    active: user.userId !== currentUserId,
    onEscape: onClose,
  });

  useEffect(() => {
    if (user.userId === currentUserId) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target;
      if (target instanceof Node && cardRef.current?.contains(target)) {
        return;
      }
      if (target instanceof Element && target.closest("[data-profile-preview-trigger='true']")) {
        return;
      }
      onClose();
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("blur", onClose);
    };
  }, [user.userId, currentUserId, onClose]);

  if (user.userId === currentUserId) {
    return null;
  }

  const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const rootFontPx =
    typeof window !== "undefined"
      ? parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16
      : 16;
  const scaledCardWidth = Math.round(15 * rootFontPx);
  const { top, left } = computeProfileCardPosition(anchorRect, vw, vh, scaledCardWidth);
  const effectiveDisplayName = user.displayName.trim() || user.username;

  return (
    <div
      ref={cardRef}
      role="dialog"
      aria-label={`Profile preview for ${effectiveDisplayName}`}
      style={{ top, left }}
      className="animate-scale-in fixed z-50 w-60 rounded-xl border border-[var(--border-elevated)] bg-[var(--bg-surface-elevated)] p-3 shadow-[var(--shadow-elevated)] flex items-center gap-3"
    >
      {user.avatarUrl && !avatarFailed ? (
        <ResolvedImage
          src={user.avatarUrl}
          alt={effectiveDisplayName}
          decoding="async"
          onError={() => setAvatarFailed(true)}
          className="w-12 h-12 rounded-full object-cover shrink-0 border border-[var(--border-default)]"
        />
      ) : (
        <div
          aria-hidden="true"
          className="w-12 h-12 rounded-full bg-[var(--accent-primary)]/18 text-[var(--accent-text)] text-sm font-semibold flex items-center justify-center shrink-0"
        >
          {getInitials(effectiveDisplayName)}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
          {effectiveDisplayName}
        </p>
        <p className="text-xs text-[var(--text-muted)] truncate">
          @{user.username}
        </p>
      </div>
    </div>
  );
}
