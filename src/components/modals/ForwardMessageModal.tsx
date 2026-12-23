import { useMemo, useRef, useState } from "react";
import { Forward, NotebookPen, Search, Users, X } from "lucide-react";
import type { ConversationDto } from "../../lib/types";
import { buildQuickSwitcherResults, getConversationTitle, getInitials } from "../../lib/ui-polish";
import { useDialogFocusAndEscape } from "../../hooks/useDialogFocusAndEscape";

interface ForwardMessageModalProps {
  conversations: ConversationDto[];
  currentUserId: string;
  sourceConversationId: string;
  messageCount: number;
  contactNicknames?: Record<string, string>;
  onForward: (targetConversationId: string) => Promise<void>;
  onClose: () => void;
}

export function ForwardMessageModal({
  conversations,
  currentUserId,
  sourceConversationId,
  messageCount,
  contactNicknames,
  onForward,
  onClose,
}: ForwardMessageModalProps) {
  const [query, setQuery] = useState("");
  const [forwardingTo, setForwardingTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocusAndEscape(dialogRef, { onEscape: onClose });

  const candidates = useMemo(
    () =>
      buildQuickSwitcherResults(
        conversations,
        query,
        currentUserId,
        [],
        contactNicknames
      ).filter((c) => c.id !== sourceConversationId),
    [conversations, query, currentUserId, sourceConversationId, contactNicknames]
  );

  return (
    <div
      className="animate-fade-in fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        className="animate-scale-in w-full max-w-md rounded-2xl border border-[var(--border-elevated)] bg-[var(--bg-surface)] shadow-[var(--shadow-elevated)] overflow-hidden flex flex-col max-h-[80vh]"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Forward messages"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-2 text-base font-semibold">
            <Forward className="w-4 h-4 text-[var(--accent-text)]" />
            <span>
              Forward {messageCount} {messageCount === 1 ? "message" : "messages"}
            </span>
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

        <div className="relative border-b border-[var(--border-default)]">
          <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query !== "") {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }
            }}
            placeholder="Search destination conversation..."
            className="w-full pl-10 pr-9 py-2.5 text-sm bg-transparent focus:outline-none"
          />
          {query !== "" && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear destination search"
              className="ui-icon-btn-sm absolute right-2 top-1/2 -translate-y-1/2"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {error && (
          <div className="px-4 py-2 text-xs text-[var(--status-alert-text)] bg-[var(--status-alert)]/10 border-b border-[var(--status-alert)]/30">
            {error}
          </div>
        )}

        <div className="flex-1 overflow-y-auto py-1.5">
          {candidates.length === 0 ? (
            <div className="px-4 py-6 text-xs text-center text-[var(--text-muted)]">
              No matching destination conversations.
            </div>
          ) : (
            candidates.map((conv) => {
              const title = getConversationTitle(conv, currentUserId, contactNicknames);
              const busy = forwardingTo === conv.id;
              return (
                <button
                  key={conv.id}
                  type="button"
                  disabled={forwardingTo !== null}
                  onClick={async () => {
                    setError(null);
                    setForwardingTo(conv.id);
                    try {
                      await onForward(conv.id);
                      onClose();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Forward failed");
                      setForwardingTo(null);
                    }
                  }}
                  className="ui-focus-ring-inset w-full flex items-center gap-3 px-4 py-2.5 text-left hover:bg-[var(--bg-hover)] transition-colors disabled:opacity-50"
                >
                  <span className="w-7 h-7 rounded-full bg-[var(--accent-primary)]/20 text-[var(--accent-text)] text-xs font-semibold flex items-center justify-center shrink-0">
                    {conv.is_self ? (
                      <NotebookPen className="w-3.5 h-3.5" />
                    ) : conv.is_group ? (
                      <Users className="w-3.5 h-3.5" />
                    ) : (
                      getInitials(title)
                    )}
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="block text-sm font-medium truncate">{title}</span>
                  </span>
                  <span className="text-xs font-medium text-[var(--accent-text)]">
                    {busy ? "Sending..." : "Send"}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
