import { memo, useMemo } from "react";
import type { TypingUserDto } from "../../lib/types";
import { resolveUserDisplayName } from "../../lib/conversations";
import { useConversationTypingUsers } from "../../hooks/usePresenceAndTypingStore";

interface TypingIndicatorProps {
  typingUsers: TypingUserDto[];
  contactNicknames?: Record<string, string>;
}

export function TypingIndicator({ typingUsers, contactNicknames }: TypingIndicatorProps) {
  if (typingUsers.length === 0) return null;

  const names = typingUsers.map((u) =>
    resolveUserDisplayName(u.user_id, u.display_name, contactNicknames)
  );
  const label =
    names.length === 1
      ? `${names[0]} is typing...`
      : `${names.join(", ")} are typing...`;

  return (
    <div className="w-full max-w-4xl mx-auto px-3 sm:px-5 pb-1.5 flex items-center gap-2 text-xs text-[var(--text-muted)]">
      <span className="inline-flex shrink-0 items-center gap-1 px-2 py-1 rounded-full bg-[var(--bg-surface)] border border-[var(--border-hairline)]">
        <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-primary)] typing-dot-1" />
        <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-primary)] typing-dot-2" />
        <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-primary)] typing-dot-3" />
      </span>
      <span className="min-w-0 [overflow-wrap:anywhere] italic">{label}</span>
    </div>
  );
}

interface ConversationTypingIndicatorProps {
  conversationId: string;
  currentUserId: string;
  contactNicknames?: Record<string, string>;
}

export const ConversationTypingIndicator = memo(function ConversationTypingIndicator({
  conversationId,
  currentUserId,
  contactNicknames,
}: ConversationTypingIndicatorProps) {
  const typingUsers = useConversationTypingUsers(conversationId);
  const othersTyping = useMemo(
    () => typingUsers.filter((u) => u.user_id !== currentUserId),
    [typingUsers, currentUserId]
  );

  if (othersTyping.length === 0) return null;

  return (
    <div className="min-h-6 shrink-0 flex items-center">
      <TypingIndicator typingUsers={othersTyping} contactNicknames={contactNicknames} />
    </div>
  );
});
