import { Bookmark, MessageSquare, User, Users } from "lucide-react";

export type MobileTab = "chats" | "contacts" | "saved" | "me";

interface MobileTabBarProps {
  activeTab: MobileTab;
  onTabChange: (tab: MobileTab) => void;
  unreadCount: number;
  pendingRequestCount: number;
}

const TABS: ReadonlyArray<{
  id: MobileTab;
  label: string;
  Icon: typeof MessageSquare;
}> = [
  { id: "chats", label: "Chats", Icon: MessageSquare },
  { id: "contacts", label: "Contacts", Icon: Users },
  { id: "saved", label: "Saved", Icon: Bookmark },
  { id: "me", label: "Me", Icon: User },
];

export function MobileTabBar({
  activeTab,
  onTabChange,
  unreadCount,
  pendingRequestCount,
}: MobileTabBarProps) {
  return (
    <nav
      role="tablist"
      aria-label="Mobile navigation"
      className="shrink-0 grid grid-cols-4 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] pb-safe px-safe"
    >
      {TABS.map(({ id, label, Icon }) => {
        const isActive = activeTab === id;
        const badgeCount =
          id === "chats" ? unreadCount : id === "contacts" ? pendingRequestCount : 0;

        return (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onTabChange(id)}
            className={`ui-focus-ring-inset relative flex flex-col items-center justify-center gap-0.5 min-h-11 min-w-11 py-1.5 text-[11px] font-medium transition-colors ${
              isActive
                ? "text-[var(--accent-text)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="relative inline-flex items-center justify-center">
              <Icon className="w-5 h-5" aria-hidden="true" />
              {badgeCount > 0 && (
                <span className="absolute -top-1.5 -right-2.5 min-w-4 h-4 px-1 rounded-full bg-[var(--accent-primary)] text-white text-[10px] font-semibold leading-none inline-flex items-center justify-center tabular-nums">
                  {badgeCount > 99 ? "99+" : badgeCount}
                </span>
              )}
            </span>
            <span>{label}</span>
          </button>
        );
      })}
    </nav>
  );
}
