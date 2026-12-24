import { useRef, useState } from "react";
import { BarChart3, Plus, Trash2, X } from "lucide-react";
import { extractErrorMessage } from "../../lib/client";
import { useDialogFocusAndEscape } from "../../hooks/useDialogFocusAndEscape";

export const POLL_MAX_QUESTION_LEN = 200;
export const POLL_MAX_OPTION_LEN = 80;
export const POLL_MIN_OPTIONS = 2;
export const POLL_MAX_OPTIONS = 6;

export function validatePollDraft(
  question: string,
  options: string[]
): { ok: true; question: string; options: string[] } | { ok: false; error: string } {
  const q = question.trim();
  if (!q) {
    return { ok: false, error: "Enter a poll question." };
  }
  if (q.length > POLL_MAX_QUESTION_LEN) {
    return {
      ok: false,
      error: `Question must be at most ${POLL_MAX_QUESTION_LEN} characters.`,
    };
  }
  if (options.length < POLL_MIN_OPTIONS || options.length > POLL_MAX_OPTIONS) {
    return {
      ok: false,
      error: `Provide between ${POLL_MIN_OPTIONS} and ${POLL_MAX_OPTIONS} options.`,
    };
  }
  const trimmedOptions = options.map((o) => o.trim());
  if (trimmedOptions.some((o) => !o)) {
    return { ok: false, error: "All poll options must be non-empty." };
  }
  if (trimmedOptions.some((o) => o.length > POLL_MAX_OPTION_LEN)) {
    return {
      ok: false,
      error: `Each option must be at most ${POLL_MAX_OPTION_LEN} characters.`,
    };
  }
  return { ok: true, question: q, options: trimmedOptions };
}

interface PollCreatorModalProps {
  onCreate: (question: string, options: string[], allowMultiple: boolean) => Promise<void>;
  onClose: () => void;
}

export function PollCreatorModal({ onCreate, onClose }: PollCreatorModalProps) {
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState<string[]>(["", ""]);
  const [allowMultiple, setAllowMultiple] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocusAndEscape(dialogRef, { onEscape: onClose });

  const validation = validatePollDraft(question, options);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validation.ok || busy) {
      if (!validation.ok) setError(validation.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onCreate(validation.question, validation.options, allowMultiple);
      onClose();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="animate-fade-in fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Create poll"
        className="animate-scale-in w-full max-w-md rounded-2xl border border-[var(--border-elevated)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-elevated)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-[var(--accent-text)]" />
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              Create Group Poll
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close poll creator"
            className="ui-icon-btn"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div>
            <div className="flex items-center justify-between mb-1">
              <label
                htmlFor="poll-question-input"
                className="text-xs font-medium text-[var(--text-secondary)]"
              >
                Question
              </label>
              <span className="text-xs text-[var(--text-muted)] tabular-nums">
                {question.trim().length}/{POLL_MAX_QUESTION_LEN}
              </span>
            </div>
            <input
              id="poll-question-input"
              type="text"
              value={question}
              maxLength={POLL_MAX_QUESTION_LEN}
              onChange={(e) => {
                setQuestion(e.target.value);
                setError(null);
              }}
              placeholder="Ask the group a question..."
              autoFocus
              className="ui-input w-full px-3 py-2 text-sm"
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[var(--text-secondary)] tabular-nums">
                Options ({options.length}/{POLL_MAX_OPTIONS})
              </span>
              {options.length < POLL_MAX_OPTIONS && (
                <button
                  type="button"
                  onClick={() => setOptions((prev) => [...prev, ""])}
                  className="ui-btn-ghost !min-h-7 !px-2 !py-0.5 text-xs !text-[var(--accent-text)]"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add option
                </button>
              )}
            </div>

            {options.map((opt, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <input
                  type="text"
                  value={opt}
                  maxLength={POLL_MAX_OPTION_LEN}
                  onChange={(e) => {
                    const val = e.target.value;
                    setOptions((prev) => prev.map((item, i) => (i === idx ? val : item)));
                    setError(null);
                  }}
                  placeholder={`Option ${idx + 1}`}
                  aria-label={`Option ${idx + 1}`}
                  className="ui-input flex-1 px-3 py-1.5 text-sm"
                />
                {options.length > POLL_MIN_OPTIONS && (
                  <button
                    type="button"
                    onClick={() =>
                      setOptions((prev) => prev.filter((_, i) => i !== idx))
                    }
                    aria-label={`Remove option ${idx + 1}`}
                    className="ui-icon-btn-sm hover:!text-[var(--status-alert-text)] hover:!bg-[var(--status-alert)]/10"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-[var(--border-subtle)]">
            <div>
              <p className="text-xs font-medium text-[var(--text-primary)]">
                Allow multiple choices
              </p>
              <p className="text-xs text-[var(--text-muted)]">
                Members can select more than one option
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={allowMultiple}
              aria-label="Allow multiple choices"
              onClick={() => setAllowMultiple((v) => !v)}
              className="ui-switch ui-focus-ring shrink-0"
            >
              <span className="ui-switch-thumb" />
            </button>
          </div>

          {error && (
            <p role="alert" className="text-xs text-[var(--status-alert-text)]">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="ui-btn-secondary text-xs"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!validation.ok || busy}
              className="ui-btn-primary text-xs"
            >
              {busy ? "Creating..." : "Create poll"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
