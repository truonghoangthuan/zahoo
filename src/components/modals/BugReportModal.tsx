import { useId, useRef, useState } from "react";
import { Bug, CheckCircle2, X } from "lucide-react";
import { extractErrorMessage } from "../../lib/client";
import { useDialogFocusAndEscape } from "../../hooks/useDialogFocusAndEscape";

const TITLE_MIN = 3;
const TITLE_MAX = 120;
const DESC_MIN = 10;
const DESC_MAX = 4000;

interface BugReportModalProps {
  onSubmit: (title: string, description: string) => Promise<void>;
  onClose: () => void;
}

export function BugReportModal({ onSubmit, onClose }: BugReportModalProps) {
  const titleId = useId();
  const titleInputId = useId();
  const descInputId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const handleClose = () => {
    if (!busy) onClose();
  };

  useDialogFocusAndEscape(dialogRef, { onEscape: handleClose });

  const titleCount = Array.from(title.trim()).length;
  const descCount = Array.from(description.trim()).length;

  const appVersion =
    typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "dev";

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedTitle = title.trim();
    const trimmedDesc = description.trim();
    const titleCount = Array.from(trimmedTitle).length;
    const descCount = Array.from(trimmedDesc).length;

    if (titleCount < TITLE_MIN || titleCount > TITLE_MAX) {
      setError(`Title must be between ${TITLE_MIN} and ${TITLE_MAX} characters.`);
      return;
    }
    if (descCount < DESC_MIN || descCount > DESC_MAX) {
      setError(
        `Description must be between ${DESC_MIN} and ${DESC_MAX} characters.`
      );
      return;
    }

    setError(null);
    setBusy(true);
    try {
      await onSubmit(trimmedTitle, trimmedDesc);
      setSubmitted(true);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="animate-fade-in fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={handleClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="animate-scale-in flex max-h-full w-full max-w-md flex-col rounded-2xl border border-[var(--border-elevated)] bg-[var(--bg-surface)] p-6 shadow-[var(--shadow-elevated)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between mb-4">
          <h2 id={titleId} className="text-base font-semibold inline-flex items-center gap-2">
            <Bug className="w-4 h-4 text-[var(--accent-text)]" />
            Report a Bug
          </h2>
          <button
            type="button"
            onClick={handleClose}
            disabled={busy}
            aria-label="Close bug report"
            className="ui-icon-btn disabled:opacity-50"
            title="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {submitted ? (
          <div className="space-y-4 py-2">
            <div className="flex items-start gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--bg-canvas)] p-4">
              <CheckCircle2 className="w-5 h-5 text-[var(--accent-text)] shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-[var(--text-primary)]">
                  Bug report submitted — thank you!
                </p>
                <p className="text-xs text-[var(--text-muted)]">
                  Your report has been recorded for review.
                </p>
              </div>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="ui-btn-primary text-xs font-medium"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex min-h-0 flex-col gap-3.5">
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label
                  htmlFor={titleInputId}
                  className="text-xs font-medium text-[var(--text-secondary)]"
                >
                  Title
                </label>
                <span
                  className={`text-xs tabular-nums ${
                    titleCount > TITLE_MAX
                      ? "text-[var(--status-alert-text)] font-medium"
                      : "text-[var(--text-muted)]"
                  }`}
                >
                  {titleCount}/{TITLE_MAX}
                </span>
              </div>
              <input
                id={titleInputId}
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                disabled={busy}
                placeholder="Short summary of the issue"
                className="ui-input w-full px-3 py-2 text-sm"
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label
                  htmlFor={descInputId}
                  className="text-xs font-medium text-[var(--text-secondary)]"
                >
                  Description
                </label>
                <span
                  className={`text-xs tabular-nums ${
                    descCount > DESC_MAX
                      ? "text-[var(--status-alert-text)] font-medium"
                      : "text-[var(--text-muted)]"
                  }`}
                >
                  {descCount}/{DESC_MAX}
                </span>
              </div>
              <textarea
                id={descInputId}
                rows={5}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                disabled={busy}
                placeholder="What happened, and how can we reproduce it?"
                className="ui-input w-full px-3 py-2 text-sm resize-y min-h-28"
              />
            </div>

            <p className="text-xs text-[var(--text-muted)] leading-5">
              Automatically included: Zahoo v{appVersion} • Windows. No messages,
              keys, or passwords are sent.
            </p>

            {error && (
              <p
                role="alert"
                className="text-xs text-[var(--status-alert-text)] bg-[var(--status-alert)]/10 border border-[var(--status-alert)]/25 rounded-lg px-3 py-2"
              >
                {error}
              </p>
            )}

            <div className="mt-1 pt-3 border-t border-[var(--border-subtle)] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={busy}
                className="ui-btn-secondary text-xs"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy}
                className="ui-btn-primary text-xs font-medium"
              >
                {busy ? "Sending..." : "Submit Report"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
