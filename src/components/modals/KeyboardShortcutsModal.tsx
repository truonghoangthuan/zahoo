import { useId, useRef } from "react";
import { Keyboard, X } from "lucide-react";
import { KEYBOARD_SHORTCUTS } from "../../lib/ui-polish";
import { useDialogFocusAndEscape } from "../../hooks/useDialogFocusAndEscape";

interface KeyboardShortcutsModalProps {
  onClose: () => void;
}

/**
 * Lists the composer/timeline/search keyboard shortcuts already supported
 * across the app (issue #48). Opened via a NavRail button or the `?` key
 * (see `shouldOpenShortcutsHelp` in `lib/ui-polish.ts`); previously these
 * were only discoverable by accident. Client-side only, no Tauri IPC.
 */
export function KeyboardShortcutsModal({ onClose }: KeyboardShortcutsModalProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocusAndEscape(dialogRef, { onEscape: onClose });

  return (
    <div
      className="animate-fade-in fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="animate-scale-in flex max-h-full w-full max-w-md flex-col rounded-2xl border border-[var(--border-elevated)] bg-[var(--bg-surface)] p-6 shadow-[var(--shadow-elevated)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between mb-5">
          <h2 id={titleId} className="text-base font-semibold inline-flex items-center gap-2">
            <Keyboard className="w-4 h-4 text-[var(--accent-text)]" />
            Keyboard Shortcuts
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close keyboard shortcuts"
            className="ui-icon-btn"
            title="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <ul tabIndex={0} className="min-h-0 space-y-2.5 overflow-y-auto ui-focus-ring-inset">
          {KEYBOARD_SHORTCUTS.map((entry) => (
            <li
              key={entry.keys}
              className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 text-xs"
            >
              <span className="min-w-0 flex-[1_1_8rem] wrap-anywhere text-[var(--text-muted)] leading-5">{entry.description}</span>
              <kbd className="max-w-full shrink-0 wrap-anywhere px-2 py-1 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-default)] font-mono font-medium text-[var(--text-primary)]">
                {entry.keys}
              </kbd>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
