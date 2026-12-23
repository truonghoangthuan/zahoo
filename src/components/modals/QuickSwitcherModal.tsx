import { useEffect, useMemo, useRef, useState } from "react";
import { ResolvedImage } from "../common/ResolvedImage";
import { FileText, MessageSquare, NotebookPen, Search, Users, X } from "lucide-react";
import { zahooClient } from "../../lib/client";
import type { ConversationDto, SearchHitDto } from "../../lib/types";
import { getInitials, maskSpoilersInText } from "../../lib/formatting";
import { resolveUserDisplayName } from "../../lib/conversations";
import { buildQuickSwitcherResults, getConversationTitle } from "../../lib/ui-polish";
import { SearchFilterChips } from "../chat/SearchFilterChips";
import { useDialogFocusAndEscape } from "../../hooks/useDialogFocusAndEscape";

interface QuickSwitcherModalProps {
  conversations: ConversationDto[];
  currentUserId: string;
  pinnedConversationIds: string[];
  contactNicknames?: Record<string, string>;
  onSelectConversation: (conversationId: string) => void;
  onOpenNoteToSelf?: () => Promise<void>;
  onJumpToGlobalSearchHit?: (conversationId: string, messageId: string) => void;
  onClose: () => void;
}

/**
 * A Slack/Linear/VS-Code-style "jump to any conversation" command palette,
 * opened via `Ctrl+K`/`Cmd+K` (see `shouldOpenQuickSwitcher` in
 * `lib/ui-polish.ts`) as a faster alternative to clicking through the
 * sidebar, focusing its filter box with `/`, or stepping one at a time
 * with `Alt+Up`/`Alt+Down` (issue #92). Client-side only: filters
 * already-loaded conversation data via the same pinned-first ordering and
 * title/preview substring match the sidebar's own filter box already uses
 * (`buildQuickSwitcherResults`).
 */
export function QuickSwitcherModal({
  conversations,
  currentUserId,
  pinnedConversationIds,
  contactNicknames,
  onSelectConversation,
  onOpenNoteToSelf,
  onJumpToGlobalSearchHit,
  onClose,
}: QuickSwitcherModalProps) {
  const [mode, setMode] = useState<"conversations" | "messages">("conversations");
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [messageHits, setMessageHits] = useState<SearchHitDto[]>([]);
  const [searchingMessages, setSearchingMessages] = useState(false);
  const [invalidFilters, setInvalidFilters] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const allMembers = useMemo(
    () => conversations.flatMap((c) => c.members),
    [conversations]
  );

  const results = useMemo(
    () =>
      buildQuickSwitcherResults(
        conversations,
        query,
        currentUserId,
        pinnedConversationIds,
        contactNicknames
      ),
    [conversations, query, currentUserId, pinnedConversationIds, contactNicknames]
  );

  useEffect(() => {
    if (mode !== "messages") return;
    const trimmed = query.trim();
    if (!trimmed) {
      setMessageHits([]);
      setInvalidFilters([]);
      setSearchingMessages(false);
      return;
    }
    let cancelled = false;
    setSearchingMessages(true);
    const timer = window.setTimeout(() => {
      zahooClient
        .searchMessages(trimmed, undefined, 40)
        .then((res) => {
          if (!cancelled) {
            setMessageHits(res.hits);
            setInvalidFilters(res.invalid_filters ?? []);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setMessageHits([]);
            setInvalidFilters([]);
          }
        })
        .finally(() => {
          if (!cancelled) setSearchingMessages(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mode, query]);

  const trimmedQuery = query.trim().toLowerCase();
  const showSyntheticNoteToSelf = Boolean(
    onOpenNoteToSelf &&
      !conversations.some((c) => c.is_self) &&
      (!trimmedQuery ||
        "note to self".includes(trimmedQuery) ||
        "saved".includes(trimmedQuery))
  );

  const activeCount = mode === "conversations" ? results.length : messageHits.length;

  useEffect(() => {
    inputRef.current?.focus();
  }, [mode]);

  useEffect(() => {
    setActiveIndex((i) => (activeCount === 0 ? 0 : Math.min(i, activeCount - 1)));
  }, [activeCount]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const selectConversation = (conversationId: string) => {
    onSelectConversation(conversationId);
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (activeCount > 0) setActiveIndex((i) => (i + 1) % activeCount);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (activeCount > 0) setActiveIndex((i) => (i - 1 + activeCount) % activeCount);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (mode === "conversations") {
        const target = results[activeIndex];
        if (target) {
          selectConversation(target.id);
        } else if (showSyntheticNoteToSelf && onOpenNoteToSelf) {
          void onOpenNoteToSelf();
          onClose();
        }
      } else {
        const hit = messageHits[activeIndex];
        if (hit && onJumpToGlobalSearchHit) {
          onJumpToGlobalSearchHit(hit.conversation_id, hit.message_id);
          onClose();
        }
      }
    }
  };

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocusAndEscape(dialogRef, { onEscape: onClose });

  return (
    <div
      className="animate-fade-in fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-50 bg-black/60 backdrop-blur-xs flex items-start justify-center pt-[10vh] p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        className="animate-scale-in flex max-h-full w-full max-w-md flex-col rounded-2xl border border-[var(--border-elevated)] bg-[var(--bg-surface)] shadow-[var(--shadow-elevated)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Jump to conversation"
      >
        <div className="relative shrink-0 border-b border-[var(--border-default)]">
          <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder={
              mode === "conversations"
                ? "Jump to a conversation..."
                : "Search encrypted messages across all chats..."
            }
            aria-label={
              mode === "conversations"
                ? "Jump to a conversation"
                : "Search encrypted messages across all chats"
            }
            className="w-full pl-10 pr-14 py-3 text-sm bg-transparent focus:outline-none"
          />
          <button
            type="button"
            aria-label="Close Quick Switcher"
            onClick={onClose}
            className="ui-icon-btn absolute right-2 top-1/2 -translate-y-1/2"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>

        {onJumpToGlobalSearchHit && (
          <div className="flex items-center gap-1 px-3 py-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 text-xs">
            <button
              type="button"
              onClick={() => {
                setMode("conversations");
                setActiveIndex(0);
              }}
              className={`px-2.5 min-h-7 py-1 rounded-md font-medium transition-colors ui-focus-ring ${
                mode === "conversations"
                  ? "bg-[var(--accent-primary)] text-white"
                  : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              Conversations
            </button>
            <button
              type="button"
              onClick={() => {
                setMode("messages");
                setActiveIndex(0);
              }}
              className={`inline-flex items-center gap-1 px-2.5 min-h-7 py-1 rounded-md font-medium transition-colors ui-focus-ring ${
                mode === "messages"
                  ? "bg-[var(--accent-primary)] text-white"
                  : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <MessageSquare className="w-3 h-3" />
              Messages
            </button>
          </div>
        )}

        {mode === "messages" && (
          <div className="px-3 py-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/30">
            <SearchFilterChips
              query={query}
              onChangeQuery={(next) => {
                setQuery(next);
                setActiveIndex(0);
              }}
              members={allMembers}
              currentUserId={currentUserId}
              contactNicknames={contactNicknames}
              invalidFilters={invalidFilters}
            />
          </div>
        )}

        <span role="status" className="sr-only">
          {!query.trim()
            ? ""
            : results.length === 0
              ? "No conversations found."
              : `${results.length} conversation${results.length === 1 ? "" : "s"} found.`}
        </span>
        <div ref={listRef} className="min-h-0 max-h-72 overflow-y-auto py-1.5">
          {mode === "messages" ? (
            !query.trim() ? (
              <div className="px-4 py-6 text-xs text-center text-[var(--text-muted)]">
                Type to search decrypted messages and filenames across all chats.
              </div>
            ) : searchingMessages && messageHits.length === 0 ? (
              <div className="px-4 py-6 text-xs text-center text-[var(--text-muted)]">
                Searching encrypted history...
              </div>
            ) : messageHits.length === 0 ? (
              <div className="px-4 py-6 text-xs text-center text-[var(--text-muted)] [overflow-wrap:anywhere]">
                No encrypted messages match "{query.trim()}".
              </div>
            ) : (
              messageHits.map((hit, index) => {
                const conv = conversations.find((c) => c.id === hit.conversation_id);
                const convTitle = conv
                  ? getConversationTitle(conv, currentUserId, contactNicknames)
                  : "Conversation";
                return (
                  <button
                    key={hit.message_id}
                    type="button"
                    data-index={index}
                    onClick={() => {
                      onJumpToGlobalSearchHit?.(hit.conversation_id, hit.message_id);
                      onClose();
                    }}
                    onMouseEnter={() => setActiveIndex(index)}
                    className={`ui-focus-ring-inset w-full flex flex-col gap-0.5 px-4 py-2 text-left transition-colors ${
                      index === activeIndex
                        ? "bg-[var(--accent-primary)]/10 text-[var(--accent-text)]"
                        : "hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-semibold truncate">
                        {convTitle} ·{" "}
                        {resolveUserDisplayName(
                          hit.sender_id,
                          hit.sender_display_name,
                          contactNicknames
                        )}
                      </span>
                      <span className="text-[var(--text-muted)] tabular-nums shrink-0">
                        {new Date(hit.created_at).toLocaleDateString()}
                      </span>
                    </div>
                    <div className="text-xs text-[var(--text-primary)] truncate">
                      {maskSpoilersInText(hit.snippet)}
                    </div>
                    {hit.matched_file_name && (
                      <div className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)]">
                        <FileText className="w-3 h-3" />
                        <span className="truncate">{hit.matched_file_name}</span>
                      </div>
                    )}
                  </button>
                );
              })
            )
          ) : !showSyntheticNoteToSelf && results.length === 0 ? (
            <div className="px-4 py-6 text-xs text-center text-[var(--text-muted)] [overflow-wrap:anywhere]">
              {query.trim() ? `No conversations match "${query.trim()}".` : "No conversations yet."}
            </div>
          ) : (
            <>
              {showSyntheticNoteToSelf && onOpenNoteToSelf && (
                <button
                  type="button"
                  onClick={() => {
                    void onOpenNoteToSelf();
                    onClose();
                  }}
                  className="ui-focus-ring-inset w-full flex items-center gap-3 px-4 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors border-b border-[var(--border-hairline)]"
                >
                    <span className="w-7 h-7 rounded-full bg-[var(--accent-primary)]/20 text-[var(--accent-text)] flex items-center justify-center shrink-0">
                      <NotebookPen className="w-3.5 h-3.5" />
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm font-medium truncate">Note to Self</span>
                      <span className="block text-xs text-[var(--text-muted)] truncate">
                        Personal encrypted space
                      </span>
                    </span>
                  </button>
                )}
              {results.map((conv, index) => {
              const title = getConversationTitle(conv, currentUserId, contactNicknames);
              return (
                <button
                  key={conv.id}
                  type="button"
                  data-index={index}
                  onClick={() => selectConversation(conv.id)}
                  onMouseEnter={() => setActiveIndex(index)}
                  className={`ui-focus-ring-inset w-full flex items-center gap-3 px-4 py-2 text-left transition-colors ${
                    index === activeIndex
                      ? "bg-[var(--accent-primary)]/10 text-[var(--accent-text)]"
                      : "hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <span className="w-7 h-7 rounded-full bg-[var(--accent-primary)]/20 text-[var(--accent-text)] text-xs font-semibold flex items-center justify-center shrink-0 overflow-hidden">
                    {conv.is_self ? (
                      <NotebookPen className="w-3.5 h-3.5" />
                    ) : conv.is_group && conv.avatar_url ? (
                      <ResolvedImage
                        src={conv.avatar_url}
                        alt={title}
                        className="w-7 h-7 rounded-full object-cover"
                      />
                    ) : conv.is_group ? (
                      <Users className="w-3.5 h-3.5" />
                    ) : (
                      getInitials(title)
                    )}
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="block text-sm font-medium truncate">{title}</span>
                    {conv.latest_preview && (
                      <span className="block text-xs text-[var(--text-muted)] truncate">
                        {maskSpoilersInText(conv.latest_preview)}
                      </span>
                    )}
                  </span>
                  {conv.unread_count > 0 && (
                    <span className="shrink-0 min-w-5 h-5 px-1.5 rounded-full bg-[var(--accent-primary)] text-white text-xs font-bold tabular-nums flex items-center justify-center">
                      {conv.unread_count > 99 ? "99+" : conv.unread_count}
                    </span>
                  )}
                </button>
              );
            })}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
