import { useId, useRef } from "react";
import { Sparkles, X } from "lucide-react";
import type { ChangelogItem, ReleaseNotes } from "../../lib/changelog";
import { useDialogFocusAndEscape } from "../../hooks/useDialogFocusAndEscape";

interface WhatsNewModalProps {
  notes: ReleaseNotes;
  onClose: () => void;
}

const SECTIONS: Array<{
  key: "newItems" | "improvements" | "fixes";
  heading: string;
}> = [
  { key: "newItems", heading: "✨ New" },
  { key: "improvements", heading: "💎 Improvements" },
  { key: "fixes", heading: "🐞 Fixes" },
];

function renderItems(items: ChangelogItem[]) {
  return (
    <ul className="space-y-2">
      {items.map((item, idx) => (
        <li
          key={`${item.topic ?? "item"}-${idx}`}
          className="flex items-start gap-2.5 text-xs leading-5 text-[var(--text-secondary)]"
        >
          <span
            aria-hidden="true"
            className="mt-2 w-1.5 h-1.5 rounded-full bg-[var(--accent-text)] shrink-0"
          />
          <span>
            {item.topic && (
              <span className="font-semibold text-[var(--text-primary)]">
                {item.topic}:{" "}
              </span>
            )}
            {item.text}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function WhatsNewModal({ notes, onClose }: WhatsNewModalProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocusAndEscape(dialogRef, { onEscape: onClose });

  const visibleSections = SECTIONS.filter((s) => notes[s.key].length > 0);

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
        <div className="flex shrink-0 items-start justify-between gap-3 mb-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <h2 id={titleId} className="text-base font-semibold inline-flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[var(--accent-text)]" />
                What's New
              </h2>
              <span className="px-2 py-0.5 rounded-full bg-[var(--accent-primary)]/15 text-[var(--accent-text)] text-xs font-medium tabular-nums">
                v{notes.version}
              </span>
            </div>
            {notes.date && (
              <p className="text-xs text-[var(--text-muted)] tabular-nums">
                Released {notes.date}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close what's new"
            className="ui-icon-btn"
            title="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div
          tabIndex={0}
          className="min-h-0 flex-1 overflow-y-auto space-y-4 pr-1 ui-focus-ring-inset"
        >
          {visibleSections.map((section) => (
            <section key={section.key} className="space-y-2">
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                {section.heading}
              </h3>
              {renderItems(notes[section.key])}
            </section>
          ))}
        </div>

        <div className="mt-5 pt-4 border-t border-[var(--border-subtle)] flex justify-end shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="ui-btn-primary text-xs font-medium"
          >
            Got it
          </button>
        </div>
      </div>
    </div>
  );
}
