import { useState } from "react";
import { AlertTriangle, ArrowUpRight, Download, FileText, Pin, PinOff, Search, X } from "lucide-react";
import type { PinnedMessageDto } from "../../lib/types";
import { resolveUserDisplayName } from "../../lib/conversations";
import { formatFileSize, formatPinnedTimestamp } from "../../lib/formatting";
import { getPinnedMessageBlockReason } from "../../lib/timeline";
import { zahooClient } from "../../lib/client";
import { filterPinnedMessages } from "../../lib/ui-polish";
import { MediaViewer } from "./MediaViewer";
import { FormattedMessageText } from "./FormattedMessageText";

interface PinnedMessagesViewProps {
  pinnedMessages: PinnedMessageDto[];
  currentUserId: string;
  onJumpToMessage: (messageId: string) => void;
  onUnpinMessage: (messageId: string) => Promise<void>;
  compact?: boolean;
  use24Hour?: boolean;
  spoilerResetVersion?: number;
  contactNicknames?: Record<string, string>;
}

export function PinnedMessagesView({
  pinnedMessages,
  currentUserId,
  onJumpToMessage,
  onUnpinMessage,
  compact = false,
  use24Hour = false,
  spoilerResetVersion = 0,
  contactNicknames,
}: PinnedMessagesViewProps) {
  const [query, setQuery] = useState("");

  if (pinnedMessages.length === 0) {
    return (
      <div className={`flex-1 flex flex-col items-center justify-center text-center ${compact ? "p-4" : "p-8"}`}>
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-primary)]/10 text-[var(--accent-text)] flex items-center justify-center mb-3">
          <Pin className="w-5 h-5" />
        </div>
        <p className="text-sm font-medium text-[var(--text-primary)]">
          No pinned messages in this conversation yet
        </p>
        <p className="mt-1 text-xs text-[var(--text-muted)] max-w-xs">
          Hover any verified message in the timeline and select Pin to save it here for all participants.
        </p>
      </div>
    );
  }

  const filteredMessages = filterPinnedMessages(pinnedMessages, query);

  return (
    <div className={`flex-1 overflow-y-auto space-y-3 ${compact ? "px-2 py-1" : "px-5 py-4"}`}>
      {(pinnedMessages.length > 1 || query !== "") && (
        <div className="relative pb-1">
          <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query !== "") {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }
            }}
            placeholder="Filter pinned messages..."
            aria-label="Filter pinned messages"
            className="ui-input w-full pl-8 pr-8 py-1.5 text-xs"
          />
          {query !== "" && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear pinned filter"
              className="ui-icon-btn-sm absolute right-1 top-1/2 -translate-y-1/2"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          <span role="status" className="sr-only">
            {`${filteredMessages.length} pinned ${filteredMessages.length === 1 ? "message" : "messages"}`}
          </span>
        </div>
      )}
      {filteredMessages.length === 0 && (
        <div className="px-3 py-6 text-xs text-center text-[var(--text-muted)] [overflow-wrap:anywhere]">
          No pinned messages match "{query.trim()}".
        </div>
      )}
      {filteredMessages.map((entry) => {
        const { message } = entry;
        const sentAt = formatPinnedTimestamp(message.created_at, use24Hour);
        const blockReason = getPinnedMessageBlockReason(entry);

        return (
          <div
            key={entry.message_id}
            className="rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)]/80 p-3.5 space-y-2"
          >
            <div className="flex flex-wrap items-start justify-between gap-2 text-xs">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="font-semibold text-[var(--text-primary)] [overflow-wrap:anywhere]">
                  {resolveUserDisplayName(
                    message.sender_id,
                    message.sender_display_name,
                    contactNicknames
                  )}
                </span>
                <span className="text-[var(--text-muted)] tabular-nums">{sentAt}</span>
                {!blockReason && message.is_edited && (
                  <span className="italic text-[var(--text-muted)]">Edited</span>
                )}
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[var(--accent-primary)]/10 text-[var(--accent-text)] font-medium">
                  <Pin className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <span className="[overflow-wrap:anywhere]">
                    Pinned by{" "}
                    {resolveUserDisplayName(
                      entry.pinned_by_id,
                      entry.pinned_by_display_name,
                      contactNicknames
                    )}
                  </span>
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {!blockReason && (
                  <button
                    type="button"
                    onClick={() => onJumpToMessage(entry.message_id)}
                    className="ui-btn-secondary !min-h-7 gap-1 px-2.5 py-1 text-xs hover:border-[var(--accent-primary)]/50"
                  >
                    Jump to message
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void onUnpinMessage(entry.message_id)}
                  className="ui-btn-ghost !min-h-7 gap-1 px-2 py-1 text-xs hover:!bg-[var(--status-alert)]/10 hover:!text-[var(--status-alert-text)]"
                  title="Unpin message"
                >
                  <PinOff className="w-3.5 h-3.5" />
                  Unpin
                </button>
              </div>
            </div>

            {blockReason ? (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-xl border border-[var(--status-alert)]/30 bg-[var(--status-alert)]/10 px-3 py-2 text-xs text-[var(--status-alert-text)]"
              >
                <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>
                  {blockReason === "removed"
                    ? "Message removed — pinned content hidden."
                    : blockReason === "expired"
                      ? "Disappearing message expired — content hidden."
                      : "Verification failed — pinned content blocked."}
                </span>
              </div>
            ) : (
              <>
                {message.text && (
                  <div className="text-sm leading-relaxed text-[var(--text-primary)]">
                    <FormattedMessageText
                      text={message.text}
                      isOwn={false}
                      spoilerResetVersion={spoilerResetVersion}
                    />
                  </div>
                )}

                {message.attachment &&
                  (message.attachment.kind === "file" ? (
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--bg-canvas)]/70 px-3 py-2.5 text-xs">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <FileText className="w-4 h-4 shrink-0 text-[var(--accent-text)]" />
                        <div className="min-w-0">
                          <div className="font-medium text-[var(--text-primary)] truncate">
                            {message.attachment.file_name}
                          </div>
                          <div className="text-[var(--text-muted)] tabular-nums">
                            {formatFileSize(message.attachment.size_bytes)}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void zahooClient.messageSaveAttachment(
                            message.conversation_id,
                            message.id
                          )
                        }
                        className="ui-btn-secondary !min-h-7 gap-1 px-2.5 py-1 text-xs shrink-0"
                      >
                        <Download className="w-3.5 h-3.5" />
                        Save
                      </button>
                    </div>
                  ) : (
                    <MediaViewer
                      conversationId={message.conversation_id}
                      messageId={message.id}
                      attachment={message.attachment}
                      isOwn={message.sender_id === currentUserId}
                      spoilerResetVersion={spoilerResetVersion}
                    />
                  ))}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
