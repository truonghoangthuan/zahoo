import { useEffect, useState } from "react";
import { Bug, Copy, Minus, PanelLeftClose, PanelLeftOpen, Search, Square, X } from "lucide-react";
import appIcon from "../../assets/app-icon.png";

async function loadCurrentWindow() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
}

interface TitlebarProps {
  unlocked: boolean;
  onOpenSearch?: () => void;
  onOpenBugReport?: () => void;
  sidebarCollapsed?: boolean;
  unreadConversationCount?: number;
  isWindowFocused?: boolean;
  onToggleSidebar?: () => void;
}

export function Titlebar({
  unlocked,
  onOpenSearch,
  onOpenBugReport,
  sidebarCollapsed = false,
  unreadConversationCount = 0,
  isWindowFocused = true,
  onToggleSidebar,
}: TitlebarProps) {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void loadCurrentWindow()
      .then((win) => {
        if (!active) return;
        void win.isMaximized().then((m) => {
          if (active) setMaximized(m);
        });
        void win
          .onResized(async () => {
            const m = await win.isMaximized().catch(() => false);
            if (active) setMaximized(m);
          })
          .then((fn) => {
            if (active) {
              unlisten = fn;
            } else {
              fn();
            }
          });
      })
      .catch(() => {
        // Non-Tauri browser preview fallback.
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const handleToggleMaximize = async () => {
    try {
      const win = await loadCurrentWindow();
      await win.toggleMaximize();
      setMaximized(await win.isMaximized());
    } catch {
      // Ignore outside Tauri runtime.
    }
  };

  return (
    <header
      data-tauri-drag-region
      onDoubleClick={() => void handleToggleMaximize()}
      className="h-8 shrink-0 flex items-center justify-between px-3 select-none bg-[var(--bg-canvas)] text-[var(--text-primary)] z-50"
    >
      <div data-tauri-drag-region className="flex items-center gap-2 min-w-0">
        {unlocked && onToggleSidebar && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleSidebar();
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!sidebarCollapsed}
            title={
              sidebarCollapsed
                ? "Expand sidebar (Ctrl+\\)"
                : "Collapse sidebar (Ctrl+\\)"
            }
            className="ui-focus-ring-inset relative h-7 min-w-7 px-1.5 rounded-md inline-flex items-center justify-center gap-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="w-3.5 h-3.5" />
            ) : (
              <PanelLeftClose className="w-3.5 h-3.5" />
            )}
            {isWindowFocused && sidebarCollapsed && unreadConversationCount > 0 && (
              <span
                aria-label={`${unreadConversationCount} unread conversations`}
                className="min-w-4 h-4 px-1 rounded-full bg-[var(--accent-primary)] text-white text-xs font-bold inline-flex items-center justify-center tabular-nums"
              >
                {unreadConversationCount > 99 ? "99+" : unreadConversationCount}
              </span>
            )}
          </button>
        )}
        <img src={appIcon} alt="" className="w-4 h-4 rounded-sm pointer-events-none" />
        <span data-tauri-drag-region className="text-xs font-semibold tracking-tight truncate">
          Zahoo
        </span>
      </div>

      <div className="flex items-center gap-1">
        {unlocked && onOpenBugReport && (
          <button
            type="button"
            onClick={onOpenBugReport}
            title="Report a bug"
            aria-label="Report a bug"
            className="ui-focus-ring-inset w-7 h-7 rounded-md inline-flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
          >
            <Bug className="w-3.5 h-3.5" />
          </button>
        )}

        {unlocked && onOpenSearch && (
          <button
            type="button"
            onClick={onOpenSearch}
            title="Quick Switcher & Global Search (Ctrl+K)"
            aria-label="Global Search"
            className="ui-focus-ring-inset h-7 px-2 mr-1 rounded-md inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
          >
            <Search className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Search</span>
            <kbd className="text-xs opacity-75 font-mono">Ctrl+K</kbd>
          </button>
        )}

        <button
          type="button"
          onClick={() => void loadCurrentWindow().then((win) => win.minimize()).catch(() => {})}
          aria-label="Minimize"
          title="Minimize"
          className="ui-focus-ring-inset w-8 h-7 flex items-center justify-center rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
        >
          <Minus className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={() => void handleToggleMaximize()}
          aria-label={maximized ? "Restore" : "Maximize"}
          title={maximized ? "Restore" : "Maximize"}
          className="ui-focus-ring-inset w-8 h-7 flex items-center justify-center rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
        >
          {maximized ? <Copy className="w-3 h-3" /> : <Square className="w-3 h-3" />}
        </button>

        <button
          type="button"
          onClick={() => void loadCurrentWindow().then((win) => win.close()).catch(() => {})}
          aria-label="Close"
          title="Close"
          className="ui-focus-ring-inset w-8 h-7 flex items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--status-alert)] hover:text-white transition-colors"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </header>
  );
}
