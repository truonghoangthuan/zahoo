import { useEffect, useRef, useState } from "react";
import { ResolvedImage } from "../common/ResolvedImage";
import { Check, Keyboard, Lock, Moon, Sun } from "lucide-react";
import {
  computeStatusExpiryTimestamp,
  formatStatusExpiryRemaining,
  getPresenceMeta,
  type StatusExpiryPreset,
} from "../../lib/conversations";
import type { AvailabilityStatus, UserProfileDto } from "../../lib/types";
import { getInitials } from "../../lib/formatting";
import { useEscapeLayer } from "../../hooks/useDialogFocusAndEscape";
import {
  ACCENT_PRESETS,
  DEFAULT_ACCENT_COLOR,
  type AccentColorId,
} from "../../lib/preferences";

const SELECTABLE_STATUSES: AvailabilityStatus[] = ["available", "busy", "dnd", "away"];

const EXPIRY_PRESETS: Array<{ value: StatusExpiryPreset; label: string }> = [
  { value: "30m", label: "30 minutes" },
  { value: "1h", label: "1 hour" },
  { value: "4h", label: "4 hours" },
  { value: "today", label: "Today" },
  { value: "never", label: "Don't clear" },
];

interface UserStatusDockProps {
  user: UserProfileDto;
  darkMode: boolean;
  myAvailability?: AvailabilityStatus;
  myStatusNote?: string | null;
  myStatusExpiresAt?: string | null;
  onChangePresence?: (
    availability: AvailabilityStatus,
    statusNote: string | null,
    expiresAt?: string | null
  ) => Promise<void>;
  accentColor?: AccentColorId;
  onChangeAccentColor?: (accent: AccentColorId) => void;
  onToggleDarkMode: () => void;
  onLockSession: () => void;
  onOpenShortcuts: () => void;
  onOpenProfile: () => void;
}

export function UserStatusDock({
  user,
  darkMode,
  myAvailability = "available",
  myStatusNote = null,
  myStatusExpiresAt = null,
  onChangePresence,
  accentColor = DEFAULT_ACCENT_COLOR,
  onChangeAccentColor,
  onToggleDarkMode,
  onLockSession,
  onOpenShortcuts,
  onOpenProfile,
}: UserStatusDockProps) {
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [draftNote, setDraftNote] = useState(myStatusNote ?? "");
  const [expiryPreset, setExpiryPreset] = useState<StatusExpiryPreset>("never");
  const [savingStatus, setSavingStatus] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [accentOpen, setAccentOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const accentPopoverRef = useRef<HTMLDivElement | null>(null);
  const accentTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setAvatarFailed(false);
  }, [user.avatar_url]);

  useEffect(() => {
    setDraftNote(myStatusNote ?? "");
  }, [myStatusNote]);

  useEscapeLayer({
    active: statusOpen,
    onEscape: () => setStatusOpen(false),
  });

  useEscapeLayer({
    active: accentOpen,
    onEscape: () => setAccentOpen(false),
  });

  useEffect(() => {
    if (!statusOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        (popoverRef.current && popoverRef.current.contains(target)) ||
        (triggerRef.current && triggerRef.current.contains(target))
      ) {
        return;
      }
      setStatusOpen(false);
    };
    const onBlur = () => setStatusOpen(false);
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [statusOpen]);

  useEffect(() => {
    if (!accentOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        (accentPopoverRef.current && accentPopoverRef.current.contains(target)) ||
        (accentTriggerRef.current && accentTriggerRef.current.contains(target))
      ) {
        return;
      }
      setAccentOpen(false);
    };
    const onBlur = () => setAccentOpen(false);
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [accentOpen]);

  const activeAccentPreset =
    ACCENT_PRESETS.find((p) => p.id === accentColor) ?? ACCENT_PRESETS[0];

  const presenceMeta = getPresenceMeta(myAvailability);
  const remainingExpiry = formatStatusExpiryRemaining(myStatusExpiresAt);

  const applyPresence = async (
    nextAvailability: AvailabilityStatus,
    nextNote: string | null,
    nextPreset: StatusExpiryPreset = expiryPreset
  ) => {
    if (!onChangePresence) return;
    setStatusError(null);
    setSavingStatus(true);
    try {
      const expiresAt =
        nextAvailability === "available" && !nextNote
          ? null
          : computeStatusExpiryTimestamp(nextPreset);
      await onChangePresence(nextAvailability, nextNote, expiresAt);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : "Failed to update status");
    } finally {
      setSavingStatus(false);
    }
  };

  return (
    <div className="relative shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-2 flex flex-wrap items-center justify-between gap-1.5">
      {statusOpen && onChangePresence && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="Availability status"
          className="animate-slide-up-fade absolute bottom-full left-2.5 right-2.5 mb-2 z-30 rounded-xl border border-[var(--border-elevated)] bg-[var(--bg-surface-elevated)] p-3 shadow-[var(--shadow-elevated)] space-y-2.5"
        >
          <div className="space-y-1">
            {SELECTABLE_STATUSES.map((st) => {
              const meta = getPresenceMeta(st);
              const active = myAvailability === st;
              return (
                <button
                  key={st}
                  type="button"
                  disabled={savingStatus}
                  onClick={() => void applyPresence(st, draftNote.trim() || null)}
                  className={`ui-focus-ring w-full min-h-8 flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs transition-colors ${
                    active
                      ? "bg-[var(--accent-primary)]/12 text-[var(--accent-text)] font-semibold"
                      : "hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${meta.dotClass}`} />
                    {meta.label}
                  </span>
                  {active && <Check className="w-3.5 h-3.5" />}
                </button>
              );
            })}
          </div>
          <div className="space-y-1.5 pt-1.5 border-t border-[var(--border-subtle)]">
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                maxLength={60}
                value={draftNote}
                onChange={(e) => setDraftNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void applyPresence(myAvailability, draftNote.trim() || null);
                  }
                }}
                placeholder="Set a status note (0–60 chars)..."
                aria-label="Status note"
                className="ui-input flex-1 min-w-0 px-2.5 py-1.5 text-xs"
              />
              <button
                type="button"
                disabled={savingStatus}
                onClick={() => void applyPresence(myAvailability, draftNote.trim() || null)}
                className="ui-btn-primary !min-h-8 px-2.5 py-1 text-xs"
              >
                Save
              </button>
              {myStatusNote && (
                <button
                  type="button"
                  disabled={savingStatus}
                  onClick={() => {
                    setDraftNote("");
                    void applyPresence(myAvailability, null);
                  }}
                  className="ui-btn-secondary px-2.5 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  Clear
                </button>
              )}
            </div>
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <label
                htmlFor="status-expiry-select"
                className="text-xs text-[var(--text-muted)]"
              >
                Clear after
              </label>
              <select
                id="status-expiry-select"
                aria-label="Clear status after"
                value={expiryPreset}
                disabled={savingStatus}
                onChange={(e) => {
                  const preset = e.target.value as StatusExpiryPreset;
                  setExpiryPreset(preset);
                  if (myAvailability !== "available" || myStatusNote) {
                    void applyPresence(myAvailability, draftNote.trim() || null, preset);
                  }
                }}
                className="ui-input px-2 py-1 text-xs"
              >
                {EXPIRY_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>
            {remainingExpiry && (
              <p className="text-xs text-[var(--accent-text)] font-medium tabular-nums">
                Clears in {remainingExpiry}
              </p>
            )}
            <p className="text-xs text-[var(--text-muted)]">
              Visible to contacts &amp; group members
            </p>
            {statusError && (
              <p className="text-xs text-[var(--status-alert-text)]" role="alert">
                {statusError}
              </p>
            )}
          </div>
        </div>
      )}

      {accentOpen && onChangeAccentColor && (
        <div
          ref={accentPopoverRef}
          role="dialog"
          aria-label="Accent color"
          className="animate-slide-up-fade absolute bottom-full left-2.5 right-2.5 mb-2 z-30 rounded-xl border border-[var(--border-elevated)] bg-[var(--bg-surface-elevated)] p-3 shadow-[var(--shadow-elevated)] space-y-2"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--text-primary)]">
              Accent color
            </span>
            <span className="text-xs text-[var(--text-muted)]">
              {activeAccentPreset.label}
            </span>
          </div>
          <div className="flex items-center justify-between gap-1.5">
            {ACCENT_PRESETS.map((preset) => {
              const active = preset.id === accentColor;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => onChangeAccentColor(preset.id)}
                  aria-label={preset.label}
                  aria-pressed={active}
                  title={preset.label}
                  style={{ backgroundColor: preset.swatch }}
                  className={`ui-focus-ring w-7 h-7 rounded-full flex items-center justify-center transition-transform ${
                    active
                      ? "ring-2 ring-offset-2 ring-offset-[var(--bg-surface-elevated)] ring-[var(--focus-ring)] scale-105"
                      : "hover:scale-105 ring-1 ring-black/15 dark:ring-white/20"
                  }`}
                >
                  {active && <Check className="w-3.5 h-3.5 text-white drop-shadow-xs" />}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex items-center gap-1 min-w-0 flex-1 basis-32">
        <button
          ref={triggerRef}
          type="button"
          onClick={() => {
            if (onChangePresence) {
              setAccentOpen(false);
              setStatusOpen((v) => !v);
            } else {
              onOpenProfile();
            }
          }}
          aria-label="Availability status"
          title={`${presenceMeta.label}${myStatusNote ? ` — ${myStatusNote}` : ""}`}
          className="ui-focus-ring relative shrink-0 p-1 rounded-full hover:bg-[var(--bg-hover)] transition-colors"
        >
          {user.avatar_url && !avatarFailed ? (
            <ResolvedImage
              src={user.avatar_url}
              alt=""
              decoding="async"
              onError={() => setAvatarFailed(true)}
              className="w-8 h-8 rounded-full object-cover"
            />
          ) : (
            <div
              aria-hidden="true"
              className="w-8 h-8 rounded-full bg-[var(--accent-primary)]/18 text-[var(--accent-text)] text-xs font-semibold flex items-center justify-center"
            >
              {getInitials(user.display_name)}
            </div>
          )}
          <span
            aria-hidden="true"
            className={`absolute bottom-1 right-1 w-2.5 h-2.5 rounded-full ${presenceMeta.dotClass} ring-2 ring-[var(--bg-canvas)]`}
          />
        </button>
        <button
          type="button"
          onClick={onOpenProfile}
          aria-label="Profile and settings"
          title={`${user.display_name} (@${user.username})`}
          className="ui-focus-ring min-w-0 flex-1 rounded-xl px-1.5 py-1 hover:bg-[var(--bg-hover)] transition-colors text-left"
        >
          <div className="text-xs font-semibold truncate text-[var(--text-primary)]">
            {user.display_name}
          </div>
          <div className="text-xs truncate text-[var(--text-muted)]">
            {myStatusNote ? `${presenceMeta.label} · ${myStatusNote}` : `@${user.username} · Settings`}
          </div>
        </button>
      </div>

      <div className="flex items-center gap-0.5 shrink-0 ml-auto">
        <button
          type="button"
          onClick={onLockSession}
          aria-label="Lock session"
          title="Quick Lock (Ctrl+L)"
          className="ui-icon-btn-sm hover:text-[var(--accent-text)]"
        >
          <Lock className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={onToggleDarkMode}
          aria-label="Dark mode"
          aria-pressed={darkMode}
          title={darkMode ? "Switch to Zahoo Daylight (Light)" : "Switch to Zahoo Vault Night (Dark)"}
          className="ui-icon-btn-sm hover:text-[var(--accent-text)]"
        >
          {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
        </button>

        {onChangeAccentColor && (
          <button
            ref={accentTriggerRef}
            type="button"
            onClick={() => {
              setStatusOpen(false);
              setAccentOpen((v) => !v);
            }}
            aria-label="Accent color"
            aria-expanded={accentOpen}
            title={`Accent color: ${activeAccentPreset.label}`}
            className="ui-icon-btn-sm"
          >
            <span
              aria-hidden="true"
              style={{ backgroundColor: activeAccentPreset.swatch }}
              className="w-3.5 h-3.5 rounded-full ring-1 ring-black/15 dark:ring-white/25"
            />
          </button>
        )}

        <button
          type="button"
          onClick={onOpenShortcuts}
          aria-label="Keyboard shortcuts"
          title="Keyboard shortcuts (?)"
          className="ui-icon-btn-sm hover:text-[var(--accent-text)]"
        >
          <Keyboard className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
