import { lazy, Suspense, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Plus } from "lucide-react";
import type { ContextMenuItem } from "../common/ContextMenu";
import { useDialogFocusAndEscape } from "../../hooks/useDialogFocusAndEscape";

const EmojiPickerPopover = lazy(() =>
  import("../common/EmojiPickerPopover").then((m) => ({ default: m.EmojiPickerPopover }))
);

export interface MobileActionSheetProps {
  open: boolean;
  quickReactionEmojis: string[];
  onSelectReaction?: (emoji: string) => void;
  onOpenMoreEmojis?: () => void;
  items: ContextMenuItem[];
  onClose: () => void;
  ariaLabel?: string;
}

export function handleActionSheetReactionSelect(
  emoji: string,
  onSelectReaction: ((emoji: string) => void) | undefined,
  onClose: () => void
): void {
  onSelectReaction?.(emoji);
  onClose();
}

export function handleActionSheetItemSelect(
  item: ContextMenuItem,
  onClose: () => void
): void {
  if (item.disabled) return;
  item.onSelect();
  onClose();
}

export function MobileActionSheet({
  open,
  quickReactionEmojis,
  onSelectReaction,
  onOpenMoreEmojis,
  items,
  onClose,
  ariaLabel = "Message actions",
}: MobileActionSheetProps) {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);

  useDialogFocusAndEscape(sheetRef, {
    active: open,
    onEscape: () => {
      if (showEmojiPicker) {
        setShowEmojiPicker(false);
      } else {
        onClose();
      }
    },
  });

  if (!open) return null;

  const handleMoreClick = () => {
    if (onOpenMoreEmojis) {
      onOpenMoreEmojis();
      return;
    }
    setShowEmojiPicker((v) => !v);
  };

  const content = (
    <div
      data-testid="mobile-action-sheet-backdrop"
      className="fixed inset-0 z-50 flex flex-col justify-end bg-black/50 animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          setShowEmojiPicker(false);
          onClose();
        }
      }}
    >
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        className="w-full rounded-t-2xl border-t border-[var(--border-elevated)] bg-[var(--bg-surface-elevated)] px-3 pt-2 pb-safe shadow-[var(--shadow-elevated)] max-h-[85vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-[var(--border-default)]" aria-hidden="true" />

        {onSelectReaction && (
          <div className="mb-2 flex items-center justify-between gap-1 overflow-x-auto pb-1 border-b border-[var(--border-hairline)]">
            {quickReactionEmojis.map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => handleActionSheetReactionSelect(emoji, onSelectReaction, onClose)}
                aria-label={`React with ${emoji}`}
                className="ui-focus-ring flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-xl hover:bg-[var(--bg-hover)] motion-safe:active:scale-95 transition-transform"
              >
                {emoji}
              </button>
            ))}
            <button
              type="button"
              onClick={handleMoreClick}
              aria-label="More reactions"
              title="More reactions"
              className="ui-focus-ring flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full border border-[var(--border-control)] bg-[var(--bg-canvas)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] motion-safe:active:scale-95 transition-transform"
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>
        )}

        {showEmojiPicker && onSelectReaction && (
          <div className="mb-2 flex justify-center">
            <Suspense fallback={null}>
              <EmojiPickerPopover
                onSelect={(emoji) => {
                  setShowEmojiPicker(false);
                  handleActionSheetReactionSelect(emoji, onSelectReaction, onClose);
                }}
                onClose={() => setShowEmojiPicker(false)}
                align="left"
              />
            </Suspense>
          </div>
        )}

        <div className="flex flex-col py-1 pb-2">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={item.disabled}
              onClick={() => handleActionSheetItemSelect(item, onClose)}
              className={`ui-focus-ring-inset flex min-h-11 w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm font-medium transition-colors ${
                item.danger
                  ? "text-[var(--status-alert-text)] hover:bg-[var(--status-alert)]/10"
                  : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              } disabled:opacity-40 disabled:pointer-events-none`}
            >
              {item.icon && <span className="shrink-0 opacity-80">{item.icon}</span>}
              <span className="truncate">{item.label}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
