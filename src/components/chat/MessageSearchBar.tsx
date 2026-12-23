import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, CircleX, Search, X } from "lucide-react";
import { zahooClient } from "../../lib/client";
import type { ConversationMemberDto, MessageDto } from "../../lib/types";
import { findMessageSearchMatches } from "../../lib/ui-polish";
import { extractFreeTextForHighlight } from "../../lib/search-filters";
import { SearchFilterChips } from "./SearchFilterChips";

interface MessageSearchBarProps {
  conversationId?: string;
  messages: MessageDto[];
  members?: ConversationMemberDto[];
  currentUserId?: string;
  contactNicknames?: Record<string, string>;
  onJumpToMessage: (messageId: string) => void;
  onClose: () => void;
  /** Reports the live free-text query (issue #65) so the timeline can `<mark>`-highlight matches inline. */
  onQueryChange?: (query: string) => void;
}

const buttonClassName = "ui-icon-btn-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)]";

/**
 * Inline search bar for the currently-open conversation's loaded message
 * history (client-side substring match only — no backend search endpoint).
 * Up/Down (or Enter/Shift+Enter) step through matches, reusing the same
 * scroll-and-highlight affordance already used to jump to a pinned message.
 */
export function MessageSearchBar({
  conversationId,
  messages,
  members,
  currentUserId,
  contactNicknames,
  onJumpToMessage,
  onClose,
  onQueryChange,
}: MessageSearchBarProps) {
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [remoteMatches, setRemoteMatches] = useState<string[] | null>(null);
  const [invalidFilters, setInvalidFilters] = useState<string[]>([]);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const scopeId = useId();

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  const updateQuery = (value: string) => {
    setQuery(value);
    setActiveIndex(0);
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (value === "") {
      setDebouncedQuery("");
      setInvalidFilters([]);
      onQueryChange?.("");
      return;
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      setDebouncedQuery(value);
      onQueryChange?.(extractFreeTextForHighlight(value));
    }, 150);
  };

  useEffect(() => {
    const trimmed = debouncedQuery.trim();
    if (!trimmed || !conversationId) {
      setRemoteMatches(null);
      setInvalidFilters([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    zahooClient
      .searchMessages(trimmed, conversationId, 100)
      .then((res) => {
        if (!cancelled) {
          setRemoteMatches(res.hits.map((h) => h.message_id));
          setInvalidFilters(res.invalid_filters ?? []);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRemoteMatches(null);
          setInvalidFilters([]);
        }
      })
      .finally(() => {
        if (!cancelled) setSearching(false);
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedQuery, conversationId]);

  const localMatches = useMemo(
    () => findMessageSearchMatches(messages, extractFreeTextForHighlight(debouncedQuery)),
    [messages, debouncedQuery]
  );
  const matches = remoteMatches ?? localMatches;
  const canStepMatches = matches.length > 1;

  // Clamp the active index whenever the match set shrinks/changes, and jump
  // to whichever match is now active so navigating is a single keystroke.
  useEffect(() => {
    if (matches.length === 0) return;
    const clamped = Math.min(activeIndex, matches.length - 1);
    if (clamped !== activeIndex) {
      setActiveIndex(clamped);
      return;
    }
    onJumpToMessage(matches[clamped]);
    // Only re-run when the match set or clamped index actually changes —
    // onJumpToMessage is expected to be referentially stable per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matches, activeIndex]);

  const stepMatch = (delta: 1 | -1) => {
    if (!canStepMatches) return;
    setActiveIndex((cur) => (cur + delta + matches.length) % matches.length);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      stepMatch(e.shiftKey ? -1 : 1);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      stepMatch(1);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      stepMatch(-1);
    }
  };

  return (
    <div
      role="search"
      aria-label="Conversation messages"
      className="animate-slide-up-fade px-5 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 flex flex-wrap items-center gap-x-2 gap-y-1"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
      <input
        ref={inputRef}
        autoFocus
        type="text"
        value={query}
        onChange={(e) => updateQuery(e.target.value)}
        onKeyDown={handleInputKeyDown}
        placeholder="Search in conversation..."
        aria-label="Search in conversation"
        aria-describedby={scopeId}
        className="ui-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)] flex-1 min-w-0 rounded-sm bg-transparent px-1 text-sm placeholder:text-[var(--text-muted)]"
      />
      {query !== "" && (
        <button
          type="button"
          onClick={() => {
            updateQuery("");
            inputRef.current?.focus();
          }}
          aria-label="Clear search query"
          title="Clear search query"
          className={buttonClassName}
        >
          <CircleX className="w-3.5 h-3.5" />
        </button>
      )}
      <span className="text-xs text-[var(--text-muted)] shrink-0 tabular-nums" role="status">
        {debouncedQuery.trim()
          ? searching && matches.length === 0
            ? "Searching..."
            : matches.length > 0
            ? `${activeIndex + 1} of ${matches.length}`
            : "No matches"
          : ""}
      </span>
      <button
        type="button"
        onClick={() => stepMatch(-1)}
        disabled={!canStepMatches}
        aria-label="Previous match"
        title="Previous match"
        className={`${buttonClassName} disabled:opacity-30 disabled:hover:bg-transparent`}
      >
        <ChevronUp className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={() => stepMatch(1)}
        disabled={!canStepMatches}
        aria-label="Next match"
        title="Next match"
        className={`${buttonClassName} disabled:opacity-30 disabled:hover:bg-transparent`}
      >
        <ChevronDown className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close search"
        title="Close search"
        className={buttonClassName}
      >
        <X className="w-3.5 h-3.5" />
      </button>
      {conversationId && (
        <SearchFilterChips
          query={query}
          onChangeQuery={updateQuery}
          members={members}
          currentUserId={currentUserId}
          contactNicknames={contactNicknames}
          invalidFilters={invalidFilters}
        />
      )}
      <p id={scopeId} className="basis-full text-xs text-[var(--text-muted)]">
        {conversationId
          ? "Searches full encrypted conversation history locally in RAM."
          : "Search only covers loaded messages."}
      </p>
    </div>
  );
}
