import { useRef, useState } from "react";
import { Lock, Tag, X } from "lucide-react";
import { extractErrorMessage } from "../../lib/client";
import { useDialogFocusAndEscape } from "../../hooks/useDialogFocusAndEscape";

interface ContactNicknameModalProps {
  targetUserId: string;
  originalDisplayName: string;
  username: string;
  currentNickname?: string;
  onSave: (targetUserId: string, nickname: string | null) => Promise<void>;
  onClose: () => void;
}

export function ContactNicknameModal({
  targetUserId,
  originalDisplayName,
  username,
  currentNickname = "",
  onSave,
  onClose,
}: ContactNicknameModalProps) {
  const [value, setValue] = useState(currentNickname);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocusAndEscape(dialogRef, { onEscape: onClose });

  const trimmed = value.trim();
  const charCount = Array.from(trimmed).length;
  const isOverLimit = charCount > 64;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isOverLimit) {
      setError("Nickname must be 64 characters or fewer.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSave(targetUserId, charCount > 0 ? trimmed : null);
      onClose();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleClear = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(targetUserId, null);
      onClose();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="animate-fade-in fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-[55] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="contact-nickname-modal-title"
        className="animate-scale-in w-full max-w-md rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-elevated)] shadow-[var(--shadow-elevated)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Tag className="w-4 h-4 text-[var(--accent-text)]" />
            <h3 id="contact-nickname-modal-title" className="text-base font-semibold">
              Local Nickname
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="ui-icon-btn"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="p-5 space-y-4">
          <div className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-default)] px-3 py-2.5 text-xs space-y-0.5">
            <div className="font-medium text-[var(--text-primary)]">
              Original profile name: {originalDisplayName}
            </div>
            <div className="text-[var(--text-muted)]">Username: @{username}</div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="contact-nickname-input"
              className="block text-xs font-medium text-[var(--text-primary)]"
            >
              Private nickname (1–64 characters)
            </label>
            <input
              id="contact-nickname-input"
              type="text"
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={originalDisplayName}
              maxLength={160}
              className="ui-input w-full px-3 py-2 text-sm"
            />
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1">
                <Lock className="w-3 h-3 shrink-0" />
                Stored only on this Windows device in your encrypted profile.
              </span>
              <span className={`tabular-nums shrink-0 ${isOverLimit ? "text-[var(--status-alert-text)] font-medium" : ""}`}>
                {charCount}/64
              </span>
            </div>
          </div>

          {error && <p className="text-xs text-[var(--status-alert-text)]">{error}</p>}

          <div className="flex items-center justify-between gap-2 pt-1">
            {currentNickname ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleClear()}
                className="ui-btn-ghost text-xs !text-[var(--status-alert-text)] hover:!bg-[var(--status-alert)]/10"
              >
                Clear nickname
              </button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="ui-btn-secondary text-xs"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy || isOverLimit}
                className="ui-btn-primary text-xs"
              >
                {busy ? "Saving..." : "Save"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
