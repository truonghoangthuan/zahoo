import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { ResolvedImage } from "../common/ResolvedImage";
import {
  AlertTriangle,
  Clock,
  CornerDownLeft,
  Download,
  LogOut,
  Minus,
  Plus,
  RefreshCw,
  ShieldCheck,
  Type,
  Upload,
  X,
} from "lucide-react";
import { extractErrorMessage, isPwaClient, zahooClient } from "../../lib/client";
import { PushNotificationControl } from "../mobile/PushNotificationControl";
import { useDialogFocusAndEscape, useEscapeLayer } from "../../hooks/useDialogFocusAndEscape";
import { ProfileSecurityBackupSection } from "./ProfileSecurityBackupSection";
import { resolveUserDisplayName } from "../../lib/conversations";
import { resolveQuickReactionEmojis, updateQuickReactionSlot } from "../../lib/reactions";
const EmojiPickerPopover = lazy(() =>
  import("../common/EmojiPickerPopover").then((m) => ({ default: m.EmojiPickerPopover }))
);
import type {
  BlockedUserDto,
  DesktopPreferencesDto,
  IdleLockMinutes,
  NotificationPrivacyMode,
  TaskbarBadgeStyle,
  UpdateStatusDto,
  UserProfileDto,
} from "../../lib/types";
import {
  type ComposerSendShortcut,
  extractFileName,
  getInitials,
  loadComposerSendShortcutPreference,
  MAX_APP_ZOOM,
  MIN_APP_ZOOM,
  saveComposerSendShortcutPreference,
  validateAvatarPath,
} from "../../lib/ui-polish";

interface ProfileModalProps {
  user: UserProfileDto;
  updateStatus: UpdateStatusDto;
  contactNicknames?: Record<string, string>;
  /** Whether message timestamps render in 24-hour time (issue #108). */
  use24Hour: boolean;
  onToggleClockFormat: () => void;
  sendShortcut?: ComposerSendShortcut;
  onChangeSendShortcut?: (shortcut: ComposerSendShortcut) => void;
  /** App-wide text size, as a percentage (80-150, default 100). */
  appZoom: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetZoom: () => void;
  desktopPreferences?: DesktopPreferencesDto;
  onUpdateDesktopPreferences?: (patch: {
    notificationPrivacy?: NotificationPrivacyMode;
    closeToTray?: boolean;
    lockOnWindowsLock?: boolean;
    idleLockMinutes?: IdleLockMinutes;
    notificationSoundEnabled?: boolean;
    launchAtStartup?: boolean;
    sendReadReceipts?: boolean;
    showTypingIndicators?: boolean;
    generateLinkPreviews?: boolean;
    shareLastActive?: boolean;
    taskbarBadgeStyle?: TaskbarBadgeStyle;
  }) => Promise<void>;
  blockedUsers?: BlockedUserDto[];
  onUnblockUser?: (targetUserId: string) => Promise<void>;
  onCheckUpdate: () => void;
  onInstallUpdate: () => void;
  onOpenWhatsNew?: () => void;
  onOpenBugReport?: () => void;
  onLogout?: () => void;
  quickReactionEmojis?: string[];
  onSetQuickReactions?: (emojis: string[] | null) => Promise<void>;
  onClose: () => void;
  onSave: (displayName?: string, avatarFilePath?: string) => Promise<void>;
}

export function ProfileModal({
  user,
  updateStatus,
  contactNicknames,
  use24Hour,
  onToggleClockFormat,
  sendShortcut: sendShortcutProp,
  onChangeSendShortcut,
  appZoom,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  desktopPreferences,
  onUpdateDesktopPreferences,
  blockedUsers = [],
  onUnblockUser,
  onCheckUpdate,
  onInstallUpdate,
  onOpenWhatsNew,
  onOpenBugReport,
  onLogout,
  quickReactionEmojis,
  onSetQuickReactions,
  onClose,
  onSave,
}: ProfileModalProps) {
  const titleId = useId();
  const [displayName, setDisplayName] = useState(user.display_name);
  const [localSendShortcut, setLocalSendShortcut] = useState<ComposerSendShortcut>(
    () => sendShortcutProp ?? loadComposerSendShortcutPreference()
  );
  const effectiveSendShortcut = sendShortcutProp ?? localSendShortcut;
  const [avatarFilePath, setAvatarFilePath] = useState<string>("");
  const [avatarPreviewUrl, setAvatarPreviewUrl] = useState<string | null>(null);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [recoverySavePending, setRecoverySavePending] = useState(false);
  const [editingReactionSlot, setEditingReactionSlot] = useState<number | null>(null);
  const [reactionPrefsBusy, setReactionPrefsBusy] = useState(false);
  const [reactionPrefsError, setReactionPrefsError] = useState<string | null>(null);
  const quickReactionsContainerRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocusAndEscape(dialogRef, {
    onEscape: onClose,
    blocked: recoverySavePending,
  });

  useEscapeLayer({
    active: editingReactionSlot !== null,
    onEscape: () => setEditingReactionSlot(null),
  });

  useEffect(() => {
    if (editingReactionSlot === null) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        quickReactionsContainerRef.current &&
        !quickReactionsContainerRef.current.contains(e.target as Node)
      ) {
        setEditingReactionSlot(null);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [editingReactionSlot]);

  useEffect(() => {
    setAvatarFailed(false);
  }, [user.avatar_url]);

  useEffect(() => {
    const onBlur = () => setEditingReactionSlot(null);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const handlePickAvatar = async () => {
    setError(null);
    try {
      const selectedPath = await zahooClient.pickAvatarFile();
      if (!selectedPath) return;
      const validation = validateAvatarPath(selectedPath);
      if (!validation.ok) {
        setError(validation.error);
        return;
      }
      const preview = await zahooClient.avatarPreviewFile(selectedPath);
      setAvatarFilePath(selectedPath);
      setAvatarPreviewUrl(preview);
      setAvatarFailed(false);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleDiscardProfile = () => {
    setDisplayName(user.display_name);
    setAvatarFilePath("");
    setAvatarPreviewUrl(null);
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const dn = displayName.trim();
    if (dn.length < 1 || dn.length > 64) {
      setError("Display name must be between 1 and 64 characters.");
      return;
    }

    setSaving(true);
    try {
      await onSave(
        dn !== user.display_name ? dn : undefined,
        avatarFilePath.trim() || undefined
      );
      onClose();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const effectiveAvatarUrl = avatarPreviewUrl || (!avatarFailed ? user.avatar_url : null);
  const isProfileDirty = displayName.trim() !== user.display_name || Boolean(avatarFilePath);

  return (
    <div
      className="animate-fade-in fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-50 bg-black/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
      onClick={() => {
        if (!recoverySavePending) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className="animate-scale-in w-full max-w-md max-h-[92dvh] sm:max-h-[90vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl border border-[var(--border-elevated)] bg-[var(--bg-surface)] p-5 sm:p-6 pb-safe shadow-[var(--shadow-elevated)]"
      >
        <div className="flex items-center justify-between mb-5">
          <h2 id={titleId} className="text-base font-semibold">Profile &amp; Settings</h2>
          <button
            type="button"
            disabled={recoverySavePending}
            onClick={() => {
              if (!recoverySavePending) onClose();
            }}
            aria-label="Close settings"
            className="ui-icon-btn"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="flex items-center gap-4">
            {effectiveAvatarUrl ? (
              <ResolvedImage
                src={effectiveAvatarUrl}
                alt={displayName}
                onError={() => setAvatarFailed(true)}
                className="w-16 h-16 rounded-full object-cover ring-2 ring-[var(--accent-primary)]/50"
              />
            ) : (
              <div className="w-16 h-16 rounded-full bg-[var(--accent-primary)] text-white font-semibold flex items-center justify-center">
                {getInitials(displayName)}
              </div>
            )}
            <div className="flex-1 space-y-1.5">
              <button
                type="button"
                onClick={() => void handlePickAvatar()}
                className="ui-btn-secondary text-xs"
              >
                <Upload className="w-3.5 h-3.5" />
                {avatarFilePath
                  ? `Selected: ${extractFileName(avatarFilePath)}`
                  : "Choose Avatar (≤ 5 MB)"}
              </button>
              <p className="text-xs text-[var(--text-muted)]">
                @{user.username} • PNG, JPEG, or WEBP
              </p>
              <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-default)] text-xs text-[var(--text-muted)]">
                <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-online)]" />
                <span>Identity</span>
                <span className="font-mono font-medium text-[var(--text-primary)]">
                  {user.identity_fingerprint}
                </span>
              </div>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-[var(--text-muted)] mb-1">
              Display Name (1–64 chars)
            </label>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="ui-input w-full px-3 py-2 text-sm"
            />
          </div>

          {error && (
            <div className="p-2.5 rounded-xl bg-[var(--status-alert)]/10 border border-[var(--status-alert)]/30 text-xs text-[var(--status-alert-text)]">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            {isProfileDirty && (
              <button
                type="button"
                onClick={handleDiscardProfile}
                className="ui-btn-ghost text-xs"
              >
                Discard
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="ui-btn-ghost text-xs"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={saving || !isProfileDirty}
              className="ui-btn-primary text-xs"
            >
              {saving ? "Saving..." : "Save Profile"}
            </button>
          </div>
        </form>

        <div className="mt-5 pt-4 border-t border-[var(--border-subtle)] space-y-2.5">
          <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Instant Preferences
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Clock className="w-3.5 h-3.5 text-[var(--text-muted)]" />
              <div>
                <h3 className="text-xs font-semibold">24-Hour Clock</h3>
                <p className="text-xs text-[var(--text-muted)]">
                  Show message timestamps in 24-hour time instead of AM/PM
                </p>
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={use24Hour}
              onClick={onToggleClockFormat}
              title={use24Hour ? "Switch to 12-hour clock" : "Switch to 24-hour clock"}
              className="ui-switch ui-focus-ring shrink-0"
            >
              <span className="ui-switch-thumb" />
            </button>
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CornerDownLeft className="w-3.5 h-3.5 text-[var(--text-muted)]" />
              <div>
                <h3 className="text-xs font-semibold">Send with Ctrl+Enter</h3>
                <p className="text-xs text-[var(--text-muted)]">
                  Require Ctrl/Cmd + Enter to send; Enter inserts a newline
                </p>
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Send with Ctrl+Enter"
              aria-checked={effectiveSendShortcut === "ctrl_enter"}
              onClick={() => {
                const next: ComposerSendShortcut =
                  effectiveSendShortcut === "ctrl_enter" ? "enter" : "ctrl_enter";
                setLocalSendShortcut(next);
                saveComposerSendShortcutPreference(next);
                onChangeSendShortcut?.(next);
              }}
              title="Toggle Send with Ctrl+Enter"
              className="ui-switch ui-focus-ring shrink-0"
            >
              <span className="ui-switch-thumb" />
            </button>
          </div>
        </div>

        <div className="mt-4 pt-4 border-t border-[var(--border-subtle)] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Type className="w-3.5 h-3.5 text-[var(--text-muted)]" />
              <div>
                <h3 className="text-xs font-semibold">Text Size</h3>
                <p className="text-xs text-[var(--text-muted)]">
                  Scale text and spacing across the app ({MIN_APP_ZOOM}%–{MAX_APP_ZOOM}%)
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={onZoomOut}
                disabled={appZoom <= MIN_APP_ZOOM}
                title="Decrease text size (Ctrl/Cmd + -)"
                className="ui-icon-btn"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={onResetZoom}
                title="Reset text size to 100% (Ctrl/Cmd + 0)"
                className="ui-btn-ghost !min-h-8 !px-2 text-xs font-mono font-medium !text-[var(--text-primary)] tabular-nums"
              >
                {appZoom}%
              </button>
              <button
                type="button"
                onClick={onZoomIn}
                disabled={appZoom >= MAX_APP_ZOOM}
                title="Increase text size (Ctrl/Cmd + =)"
                className="ui-icon-btn"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {onSetQuickReactions && (
            <div
              ref={quickReactionsContainerRef}
              className="pt-3 border-t border-[var(--border-subtle)] space-y-2 relative"
            >
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-semibold">Quick Reactions</h3>
                  <p className="text-xs text-[var(--text-muted)]">
                    Customize the 6 hover reaction shortcuts ({isPwaClient ? "synced end-to-end encrypted" : "stored locally in DPAPI"})
                  </p>
                </div>
                <button
                  type="button"
                  disabled={reactionPrefsBusy}
                  onClick={async () => {
                    setEditingReactionSlot(null);
                    setReactionPrefsError(null);
                    setReactionPrefsBusy(true);
                    try {
                      await onSetQuickReactions(null);
                    } catch (err) {
                      setReactionPrefsError(extractErrorMessage(err));
                    } finally {
                      setReactionPrefsBusy(false);
                    }
                  }}
                  className="ui-btn-secondary !min-h-7 !px-2.5 !py-1 text-xs shrink-0"
                >
                  Reset to defaults
                </button>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                {resolveQuickReactionEmojis(quickReactionEmojis).map((emoji, slotIdx) => (
                  <button
                    key={slotIdx}
                    type="button"
                    disabled={reactionPrefsBusy}
                    onClick={() =>
                      setEditingReactionSlot((cur) => (cur === slotIdx ? null : slotIdx))
                    }
                    aria-label={`Quick reaction slot ${slotIdx + 1}: ${emoji}`}
                    aria-pressed={editingReactionSlot === slotIdx}
                    className={`w-9 h-9 rounded-xl border text-base flex items-center justify-center transition-colors ui-focus-ring ${
                      editingReactionSlot === slotIdx
                        ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15"
                        : "border-[var(--border-control)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
              {editingReactionSlot !== null && (
                <div className="relative z-20 pt-1">
                  <Suspense fallback={null}>
                    <EmojiPickerPopover
                      onSelect={async (emoji) => {
                        const next = updateQuickReactionSlot(
                          resolveQuickReactionEmojis(quickReactionEmojis),
                          editingReactionSlot,
                          emoji
                        );
                        setEditingReactionSlot(null);
                        setReactionPrefsError(null);
                        setReactionPrefsBusy(true);
                        try {
                          await onSetQuickReactions(next);
                        } catch (err) {
                          setReactionPrefsError(extractErrorMessage(err));
                        } finally {
                          setReactionPrefsBusy(false);
                        }
                      }}
                      onClose={() => setEditingReactionSlot(null)}
                      align="left"
                    />
                  </Suspense>
                </div>
              )}
              {reactionPrefsError && (
                <p className="text-xs text-[var(--status-alert-text)]" role="alert">
                  {reactionPrefsError}
                </p>
              )}
            </div>
          )}
        </div>

        {isPwaClient && (
          <div className="mt-4 pt-4 border-t border-[var(--border-subtle)]">
            <PushNotificationControl />
          </div>
        )}

        {desktopPreferences && onUpdateDesktopPreferences && (
          <div className="mt-4 pt-4 border-t border-[var(--border-subtle)] space-y-3">
            {!isPwaClient && (
              <>
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold">Notification Privacy</h3>
                    <p className="text-xs text-[var(--text-muted)]">
                      Controls what Windows desktop alerts show while unfocused
                    </p>
                  </div>
                  <select
                    aria-label="Notification Privacy"
                    value={desktopPreferences.notification_privacy}
                    onChange={(e) =>
                      void onUpdateDesktopPreferences({
                        notificationPrivacy: e.target.value as NotificationPrivacyMode,
                      })
                    }
                    className="ui-input px-2.5 py-1.5 text-xs font-medium"
                  >
                    <option value="sealed">Sealed</option>
                    <option value="sender_only">Sender Only</option>
                    <option value="full_preview">Full Preview</option>
                  </select>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold">Taskbar notification badge</h3>
                    <p className="text-xs text-[var(--text-muted)]">
                      Choose unread count or a minimal red dot on Windows taskbar
                    </p>
                  </div>
                  <select
                    aria-label="Taskbar notification badge"
                    value={desktopPreferences.taskbar_badge_style ?? "count"}
                    onChange={(e) =>
                      void onUpdateDesktopPreferences({
                        taskbarBadgeStyle: e.target.value as TaskbarBadgeStyle,
                      })
                    }
                    className="ui-input px-2.5 py-1.5 text-xs font-medium"
                  >
                    <option value="count">Unread count (1–99+)</option>
                    <option value="dot">Simple red dot</option>
                  </select>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold">Minimize to system tray on close</h3>
                    <p className="text-xs text-[var(--text-muted)]">
                      Keep encrypted notifications active when closing the window
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Minimize to system tray on close"
                    aria-checked={desktopPreferences.close_to_tray}
                    onClick={() =>
                      void onUpdateDesktopPreferences({
                        closeToTray: !desktopPreferences.close_to_tray,
                      })
                    }
                    className="ui-switch ui-focus-ring shrink-0"
                  >
                    <span className="ui-switch-thumb" />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold">Lock when Windows locks</h3>
                    <p className="text-xs text-[var(--text-muted)]">
                      Auto-lock vault on Win+L, user switch, or sleep
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Lock when Windows locks"
                    aria-checked={desktopPreferences.lock_on_windows_lock}
                    onClick={() =>
                      void onUpdateDesktopPreferences({
                        lockOnWindowsLock: !desktopPreferences.lock_on_windows_lock,
                      })
                    }
                    className="ui-switch ui-focus-ring shrink-0"
                  >
                    <span className="ui-switch-thumb" />
                  </button>
                </div>
              </>
            )}

            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold">Auto-lock after inactivity</h3>
                <p className="text-xs text-[var(--text-muted)]">
                  Quick-Lock vault after idle period
                </p>
              </div>
              <select
                aria-label="Auto-lock after inactivity"
                value={desktopPreferences.idle_lock_minutes}
                onChange={(e) =>
                  void onUpdateDesktopPreferences({
                    idleLockMinutes: Number(e.target.value) as IdleLockMinutes,
                  })
                }
                className="ui-input px-2.5 py-1.5 text-xs font-medium"
              >
                <option value={0}>Off</option>
                <option value={5}>5 min</option>
                <option value={15}>15 min</option>
                <option value={30}>30 min</option>
              </select>
            </div>

            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold">Notification sounds</h3>
                <p className="text-xs text-[var(--text-muted)]">
                  Play subtle chime on qualifying alerts
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Notification sounds"
                aria-checked={desktopPreferences.notification_sound_enabled}
                onClick={() =>
                  void onUpdateDesktopPreferences({
                    notificationSoundEnabled: !desktopPreferences.notification_sound_enabled,
                  })
                }
                className="ui-switch ui-focus-ring shrink-0"
              >
                <span className="ui-switch-thumb" />
              </button>
            </div>

            {!isPwaClient && (
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-medium">Start Zahoo when Windows signs in</div>
                  <div className="text-xs text-[var(--text-muted)]">
                    Launch minimized to the system tray at Windows sign-in
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Start Zahoo when Windows signs in"
                  aria-checked={desktopPreferences.launch_at_startup}
                  onClick={() =>
                    void onUpdateDesktopPreferences({
                      launchAtStartup: !desktopPreferences.launch_at_startup,
                    }).catch((err) => setError(extractErrorMessage(err)))
                  }
                  className="ui-switch ui-focus-ring shrink-0"
                >
                  <span className="ui-switch-thumb" />
                </button>
              </div>
            )}
            <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--border-subtle)]">
              <div>
                <p className="text-xs font-medium text-[var(--text-primary)]">
                  Send read receipts
                </p>
                <p className="text-xs text-[var(--text-muted)]">
                  Let others see when you have read their messages
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={desktopPreferences.send_read_receipts}
                aria-label="Send read receipts"
                onClick={() =>
                  void onUpdateDesktopPreferences({
                    sendReadReceipts: !desktopPreferences.send_read_receipts,
                  })
                }
                className="ui-switch ui-focus-ring shrink-0"
              >
                <span className="ui-switch-thumb" />
              </button>
            </div>
            <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--border-subtle)]">
              <div>
                <p className="text-xs font-medium text-[var(--text-primary)]">
                  Show typing indicators
                </p>
                <p className="text-xs text-[var(--text-muted)]">
                  Broadcast when you are typing in the active conversation
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={desktopPreferences.show_typing_indicators}
                aria-label="Show typing indicators"
                onClick={() =>
                  void onUpdateDesktopPreferences({
                    showTypingIndicators: !desktopPreferences.show_typing_indicators,
                  })
                }
                className="ui-switch ui-focus-ring shrink-0"
              >
                <span className="ui-switch-thumb" />
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 py-1">
              <div>
                <p className="text-xs font-medium text-[var(--text-primary)]">
                  Generate link previews when composing
                </p>
                <p className="text-xs text-[var(--text-muted)]">
                  Fetch text-only webpage titles on your device before encrypting
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={desktopPreferences.generate_link_previews ?? true}
                aria-label="Generate link previews when composing"
                onClick={() =>
                  void onUpdateDesktopPreferences({
                    generateLinkPreviews: !(desktopPreferences.generate_link_previews ?? true),
                  })
                }
                className="ui-switch ui-focus-ring shrink-0"
              >
                <span className="ui-switch-thumb" />
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 py-1">
              <div>
                <p className="text-xs font-medium text-[var(--text-primary)]">
                  Share last active time
                </p>
                <p className="text-xs text-[var(--text-muted)]">
                  Let mutual contacts and group peers see when you were last active
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={desktopPreferences.share_last_active ?? true}
                aria-label="Share last active time"
                onClick={() =>
                  void onUpdateDesktopPreferences({
                    shareLastActive: !(desktopPreferences.share_last_active ?? true),
                  })
                }
                className="ui-switch ui-focus-ring shrink-0"
              >
                <span className="ui-switch-thumb" />
              </button>
            </div>
          </div>
        )}

        {blockedUsers.length > 0 && onUnblockUser && (
          <div className="mt-4 pt-4 border-t border-[var(--border-subtle)] space-y-2">
            <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Blocked Users ({blockedUsers.length})
            </div>
            <div className="max-h-32 overflow-y-auto space-y-1.5">
              {blockedUsers.map((b) => (
                <div
                  key={b.user_id}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-default)]"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium truncate">
                      {resolveUserDisplayName(b.user_id, b.display_name, contactNicknames)}
                    </div>
                    <div className="text-xs text-[var(--text-muted)] truncate">@{b.username}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      void onUnblockUser(b.user_id).catch((err) =>
                        setError(extractErrorMessage(err))
                      );
                    }}
                    className="ui-btn-secondary !min-h-7 !px-2.5 !py-0.5 text-xs shrink-0"
                  >
                    Unblock
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <ProfileSecurityBackupSection
          onRecoverySavePendingChange={setRecoverySavePending}
        />

        <div className="mt-4 pt-4 border-t border-[var(--border-subtle)] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold">Application Update</h3>
              <p className="text-xs tabular-nums text-[var(--text-muted)]">
                Installed v{updateStatus.current_version}
                {updateStatus.phase === "up_to_date" && " • Up to date"}
                {updateStatus.phase === "checking" && " • Checking..."}
                {updateStatus.phase === "available" &&
                  updateStatus.latest_version &&
                  ` • v${updateStatus.latest_version} available`}
                {updateStatus.phase === "downloading" &&
                  ` • Downloading ${updateStatus.progress_percent ?? 0}%`}
                {updateStatus.phase === "installing" && " • Launching installer..."}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {onOpenBugReport && (
                <button
                  type="button"
                  onClick={onOpenBugReport}
                  className="ui-btn-secondary text-xs"
                >
                  Report a Bug
                </button>
              )}
              {onOpenWhatsNew && (
                <button
                  type="button"
                  onClick={onOpenWhatsNew}
                  className="ui-btn-secondary text-xs"
                >
                  What's New
                </button>
              )}
              {!isPwaClient && (
                <>
                  <button
                    type="button"
                    onClick={onCheckUpdate}
                    disabled={
                      updateStatus.phase === "checking" ||
                      updateStatus.phase === "downloading" ||
                      updateStatus.phase === "installing"
                    }
                    className="ui-btn-secondary text-xs"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${
                        updateStatus.phase === "checking" ? "animate-spin" : ""
                      }`}
                    />
                    Check for update
                  </button>
                  {updateStatus.phase === "available" && (
                    <button
                      type="button"
                      onClick={onInstallUpdate}
                      className="ui-btn-primary text-xs"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Update
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          {updateStatus.release_notes &&
            (updateStatus.phase === "available" ||
              updateStatus.phase === "downloading" ||
              updateStatus.phase === "installing") && (
              <p className="text-xs text-[var(--text-muted)] bg-[var(--bg-canvas)] border border-[var(--border-default)] rounded-xl p-2.5 whitespace-pre-wrap max-h-24 overflow-y-auto">
                {updateStatus.release_notes}
              </p>
            )}

          {updateStatus.phase === "downloading" && (
            <div className="w-full h-1.5 rounded-full bg-[var(--bg-canvas)] overflow-hidden">
              <div
                className="h-full bg-[var(--accent-primary)] transition-all"
                style={{ width: `${updateStatus.progress_percent ?? 0}%` }}
              />
            </div>
          )}

          {updateStatus.phase === "verification_failed" && (
            <div className="p-2.5 rounded-xl bg-[var(--status-alert)]/10 border border-[var(--status-alert)]/30 text-xs text-[var(--status-alert-text)] flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                Security Warning: Update signature or integrity check failed and
                installation was blocked.
                {updateStatus.error_message
                  ? ` (${updateStatus.error_message})`
                  : ""}
              </span>
            </div>
          )}

          {updateStatus.phase === "error" && updateStatus.error_message && (
            <div className="p-2.5 rounded-xl bg-[var(--status-alert)]/10 border border-[var(--status-alert)]/30 text-xs text-[var(--status-alert-text)]">
              {updateStatus.error_message}
            </div>
          )}
        </div>

        {onLogout && (
          <div className="mt-4 pt-4 border-t border-[var(--border-subtle)] flex justify-end">
            <button
              type="button"
              onClick={onLogout}
              className="ui-btn-ghost text-xs border border-[var(--status-alert)]/35 !text-[var(--status-alert-text)] hover:!bg-[var(--status-alert)]/10"
            >
              <LogOut className="w-3.5 h-3.5" />
              Sign Out
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
