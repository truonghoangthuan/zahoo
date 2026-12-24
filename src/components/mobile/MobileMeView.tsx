import { useState } from "react";
import {
  Bug,
  ChevronRight,
  Lock,
  LogOut,
  Moon,
  Settings,
  Sparkles,
  Sun,
} from "lucide-react";
import { ResolvedImage } from "../common/ResolvedImage";
import { PushNotificationControl } from "./PushNotificationControl";
import { getInitials } from "../../lib/formatting";
import { getPresenceMeta } from "../../lib/conversations";
import type { AvailabilityStatus, UserProfileDto } from "../../lib/types";
import { ACCENT_PRESETS, type AccentColorId } from "../../lib/preferences";

interface MobileMeViewProps {
  user: UserProfileDto;
  darkMode: boolean;
  accentColor: AccentColorId;
  myAvailability: AvailabilityStatus;
  myStatusNote: string | null;
  onChangePresence: (
    availability: AvailabilityStatus,
    statusNote: string | null
  ) => Promise<void>;
  onToggleDarkMode: () => void;
  onChangeAccentColor: (color: AccentColorId) => void;
  onLockSession: () => void;
  onOpenSettings: () => void;
  onOpenWhatsNew?: () => void;
  onOpenBugReport?: () => void;
  onSignOut: () => void;
}

const AVAILABILITY_OPTIONS: ReadonlyArray<{ id: AvailabilityStatus; label: string }> = [
  { id: "available", label: "Available" },
  { id: "away", label: "Away" },
  { id: "dnd", label: "Do Not Disturb" },
];

export function MobileMeView({
  user,
  darkMode,
  accentColor,
  myAvailability,
  myStatusNote,
  onChangePresence,
  onToggleDarkMode,
  onChangeAccentColor,
  onLockSession,
  onOpenSettings,
  onOpenWhatsNew,
  onOpenBugReport,
  onSignOut,
}: MobileMeViewProps) {
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [noteInput, setNoteInput] = useState(myStatusNote ?? "");
  const [savingNote, setSavingNote] = useState(false);

  const meta = getPresenceMeta(myAvailability);

  const handleSaveNote = async () => {
    setSavingNote(true);
    try {
      const trimmed = noteInput.trim();
      await onChangePresence(myAvailability, trimmed.length > 0 ? trimmed : null);
    } finally {
      setSavingNote(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-4 pt-safe py-4 space-y-4 bg-[var(--bg-canvas)]">
      {/* Profile card */}
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex items-center gap-3.5">
        <div className="relative shrink-0">
          {user.avatar_url && !avatarFailed ? (
            <ResolvedImage
              src={user.avatar_url}
              alt={user.display_name}
              onError={() => setAvatarFailed(true)}
              className="w-14 h-14 rounded-full object-cover"
            />
          ) : (
            <div className="w-14 h-14 rounded-full bg-[var(--accent-primary)] text-white text-base font-semibold flex items-center justify-center">
              {getInitials(user.display_name)}
            </div>
          )}
          <span
            aria-hidden="true"
            className={`absolute bottom-0 right-0 w-3.5 h-3.5 rounded-full ring-2 ring-[var(--bg-surface)] ${meta.dotClass}`}
          />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold truncate">{user.display_name}</h2>
          <p className="text-xs text-[var(--text-muted)] truncate">@{user.username}</p>
          <p className="text-xs text-[var(--text-secondary)] truncate mt-0.5">
            {meta.label}
            {myStatusNote ? ` · ${myStatusNote}` : ""}
          </p>
        </div>
      </section>

      {/* Availability & Status Note */}
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
        <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          Availability
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          {AVAILABILITY_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => void onChangePresence(opt.id, myStatusNote)}
              aria-pressed={myAvailability === opt.id}
              className={`min-h-11 px-2 rounded-xl border text-xs font-medium transition-colors ${
                myAvailability === opt.id
                  ? "bg-[var(--accent-primary)] border-[var(--accent-primary)] text-white"
                  : "border-[var(--border-default)] bg-[var(--bg-canvas)] text-[var(--text-primary)]"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <input
            type="text"
            value={noteInput}
            onChange={(e) => setNoteInput(e.target.value)}
            placeholder="Set a status note..."
            maxLength={80}
            className="ui-input flex-1 min-w-0 min-h-11 px-3 text-sm"
          />
          <button
            type="button"
            disabled={savingNote}
            onClick={() => void handleSaveNote()}
            className="ui-btn-secondary min-h-11 px-3.5 text-xs shrink-0"
          >
            {savingNote ? "..." : "Save"}
          </button>
        </div>
      </section>

      {/* Push Notifications */}
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
        <PushNotificationControl />
      </section>

      {/* Appearance */}
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {darkMode ? (
              <Moon className="w-4 h-4 text-[var(--accent-text)]" />
            ) : (
              <Sun className="w-4 h-4 text-[var(--accent-text)]" />
            )}
            <span className="text-sm font-medium">Dark Mode</span>
          </div>
          <button
            type="button"
            role="switch"
            aria-label="Dark Mode"
            aria-checked={darkMode}
            onClick={onToggleDarkMode}
            className="ui-switch ui-focus-ring shrink-0"
          >
            <span className="ui-switch-thumb" />
          </button>
        </div>
        <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--border-subtle)]">
          <span className="text-xs font-medium text-[var(--text-muted)]">Accent</span>
          <div className="flex items-center gap-2">
            {ACCENT_PRESETS.map((sw) => (
              <button
                key={sw.id}
                type="button"
                aria-label={`${sw.label} accent`}
                aria-pressed={accentColor === sw.id}
                onClick={() => onChangeAccentColor(sw.id)}
                className={`w-7 h-7 rounded-full transition-transform ${
                  accentColor === sw.id
                    ? "ring-2 ring-offset-2 ring-[var(--focus-ring)] scale-105"
                    : "opacity-80 hover:opacity-100"
                }`}
                style={{ backgroundColor: sw.swatch }}
              />
            ))}
          </div>
        </div>
      </section>

      {/* Actions */}
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden divide-y divide-[var(--border-subtle)]">
        <button
          type="button"
          onClick={onLockSession}
          className="w-full min-h-11 px-4 flex items-center justify-between gap-3 text-sm hover:bg-[var(--bg-hover)] transition-colors"
        >
          <span className="flex items-center gap-3">
            <Lock className="w-4 h-4 text-[var(--text-muted)]" />
            <span>Lock Vault</span>
          </span>
          <ChevronRight className="w-4 h-4 text-[var(--text-muted)]" />
        </button>

        <button
          type="button"
          onClick={onOpenSettings}
          className="w-full min-h-11 px-4 flex items-center justify-between gap-3 text-sm hover:bg-[var(--bg-hover)] transition-colors"
        >
          <span className="flex items-center gap-3">
            <Settings className="w-4 h-4 text-[var(--text-muted)]" />
            <span>Settings &amp; Profile</span>
          </span>
          <ChevronRight className="w-4 h-4 text-[var(--text-muted)]" />
        </button>

        {onOpenWhatsNew && (
          <button
            type="button"
            onClick={onOpenWhatsNew}
            className="w-full min-h-11 px-4 flex items-center justify-between gap-3 text-sm hover:bg-[var(--bg-hover)] transition-colors"
          >
            <span className="flex items-center gap-3">
              <Sparkles className="w-4 h-4 text-[var(--text-muted)]" />
              <span>What&apos;s New</span>
            </span>
            <ChevronRight className="w-4 h-4 text-[var(--text-muted)]" />
          </button>
        )}

        {onOpenBugReport && (
          <button
            type="button"
            onClick={onOpenBugReport}
            className="w-full min-h-11 px-4 flex items-center justify-between gap-3 text-sm hover:bg-[var(--bg-hover)] transition-colors"
          >
            <span className="flex items-center gap-3">
              <Bug className="w-4 h-4 text-[var(--text-muted)]" />
              <span>Report a Bug</span>
            </span>
            <ChevronRight className="w-4 h-4 text-[var(--text-muted)]" />
          </button>
        )}

        <button
          type="button"
          onClick={onSignOut}
          className="w-full min-h-11 px-4 flex items-center gap-3 text-sm text-[var(--status-alert-text)] hover:bg-[var(--status-alert)]/10 transition-colors"
        >
          <LogOut className="w-4 h-4" />
          <span>Sign Out</span>
        </button>
      </section>
    </div>
  );
}
