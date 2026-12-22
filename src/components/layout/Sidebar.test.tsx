import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AppShell } from "./AppShell";
import { buildConversationContextMenuItems, PREWARM_DWELL_MS, Sidebar } from "./Sidebar";
import { Titlebar } from "./Titlebar";

function renderSidebar(count: number, selectedConversationId: string | null = null) {
  return renderToStaticMarkup(
    <Sidebar
      currentUserId="demo"
      contacts={[]}
      conversations={Array.from({ length: count }, (_, index) => ({
        id: String(index), is_group: true, name: `Demo group ${index}`, host_id: null,
        current_epoch: 1, needs_rekey: false, channel_fingerprint: null, members: [],
        latest_preview: null, latest_timestamp: null, unread_count: 1, is_self: false, unread_attention_message_ids: [], updated_at: "2026-01-01T00:00:00Z",
      }))}
      selectedConversationId={selectedConversationId}
      onlineUserIds={new Set()}
      typingByConversation={{}}
      mutedConversationIds={[]}
      manuallyUnreadConversationIds={[]}
      drafts={{}}
      activeTab="conversations"
      onTabChange={() => {}}
      onToggleMuted={() => {}}
      onToggleManuallyUnread={() => {}}
      onMarkAllRead={async () => {}}
      onAddContactByUsername={async () => {}}
      onStartDirectChat={async () => {}}
      onSelectConversation={() => {}}
      onOpenCreateGroup={() => {}}
    />,
  );
}

it.each([0, 1, 101])("names the unread filter with %i unread conversations", (count) => {
  const markup = renderSidebar(count);
  const button = markup.match(/<button[^>]*aria-label="Unread conversations only"[^>]*>/)?.[0];
  expect(button).toBeDefined();
  expect(button).toContain('aria-pressed="false"');
  const id = button?.match(/aria-describedby="([^"]+)"/)?.[1];
  expect(id).toBeDefined();
  expect(markup).toContain(`<span id="${id}" hidden="">${count} unread ${count === 1 ? "conversation" : "conversations"}</span>`);
});

it("marks only the open conversation button as current", () => {
  const markup = renderSidebar(2, "1");
  expect(markup.match(/aria-current="true"/g)).toHaveLength(1);
  expect(markup).toMatch(/<button[^>]*aria-current="true"[^>]*>(?:(?!<\/button>).)*Demo group 1/);
});

it.each([null, "not-listed"])("marks no row as current when selection is %s", (selection) => {
  expect(renderSidebar(2, selection)).not.toContain("aria-current");
});

it("renders timestamps on active rows and keeps idle previews full-width without inline action buttons", () => {
  const markup = renderSidebar(1);
  expect(markup).toContain("Jan 1");
  expect(markup).toContain("opacity-0 pointer-events-none");
});

it("renders incoming/outgoing requests, remove/block actions, and blocked users section", () => {
  const markup = renderToStaticMarkup(
    <Sidebar
      currentUserId="me"
      contacts={[
        { id: "u1", username: "bob", display_name: "Bob", avatar_url: null, is_online: true, availability: "available", status_note: null },
      ]}
      contactRequests={{
        incoming: [
          {
            user_id: "u2",
            username: "carol",
            display_name: "Carol",
            avatar_url: null,
            direction: "incoming",
            created_at: "2026-01-01T00:00:00Z",
          },
        ],
        outgoing: [
          {
            user_id: "u3",
            username: "dave",
            display_name: "Dave",
            avatar_url: null,
            direction: "outgoing",
            created_at: "2026-01-01T00:00:00Z",
          },
        ],
        blocked: [
          {
            user_id: "u4",
            username: "eve",
            display_name: "Eve",
            avatar_url: null,
            blocked_at: "2026-01-01T00:00:00Z",
          },
        ],
      }}
      conversations={[]}
      selectedConversationId={null}
      onlineUserIds={new Set()}
      typingByConversation={{}}
      mutedConversationIds={[]}
      manuallyUnreadConversationIds={[]}
      drafts={{}}
      activeTab="contacts"
      onTabChange={() => {}}
      onToggleMuted={() => {}}
      onToggleManuallyUnread={() => {}}
      onMarkAllRead={async () => {}}
      onAddContactByUsername={async () => {}}
      onRespondContactRequest={async () => {}}
      onRemoveContact={async () => {}}
      onBlockUser={async () => {}}
      onUnblockUser={async () => {}}
      onStartDirectChat={async () => {}}
      onSelectConversation={() => {}}
      onOpenCreateGroup={() => {}}
    />,
  );
  expect(markup).toContain("Pending Requests (1)");
  expect(markup).toContain('aria-label="Accept carol"');
  expect(markup).toContain('aria-label="Decline carol"');
  expect(markup).toContain('aria-label="Block carol"');
  expect(markup).toContain("Sent Requests (1)");
  expect(markup).toContain('aria-label="Remove bob"');
  expect(markup).toContain('aria-label="Block bob"');
  expect(markup).toContain("Blocked Users (1)");
});

it("orders controlled pinnedConversationIds at the top of the sidebar", () => {
  const convs = [
    {
      id: "c1", is_group: true, name: "Alpha", host_id: null,
      current_epoch: 1, needs_rekey: false, channel_fingerprint: null, members: [],
      latest_preview: null, latest_timestamp: null, unread_count: 0, is_self: false, unread_attention_message_ids: [], updated_at: "2026-01-02T00:00:00Z",
    },
    {
      id: "c2", is_group: true, name: "Beta", host_id: null,
      current_epoch: 1, needs_rekey: false, channel_fingerprint: null, members: [],
      latest_preview: null, latest_timestamp: null, unread_count: 0, is_self: false, unread_attention_message_ids: [], updated_at: "2026-01-01T00:00:00Z",
    },
  ];
  const html = renderToStaticMarkup(
    <Sidebar
      currentUserId="me"
      contacts={[]}
      conversations={convs}
      selectedConversationId={null}
      onlineUserIds={new Set()}
      typingByConversation={{}}
      mutedConversationIds={[]}
      pinnedConversationIds={["c2"]}
      manuallyUnreadConversationIds={[]}
      drafts={{}}
      activeTab="conversations"
      onTabChange={() => {}}
      onToggleMuted={() => {}}
      onTogglePinned={() => {}}
      onToggleManuallyUnread={() => {}}
      onMarkAllRead={async () => {}}
      onAddContactByUsername={async () => {}}
      onStartDirectChat={async () => {}}
      onSelectConversation={() => {}}
      onOpenCreateGroup={() => {}}
    />
  );
  expect(html.indexOf("Beta")).toBeLessThan(html.indexOf("Alpha"));
});

it("renders Saved tab list, Jump and Unsave callbacks, empty state, and 3-tab navigation", () => {
  const emptyHtml = renderToStaticMarkup(
    <Sidebar
      currentUserId="me"
      contacts={[]}
      conversations={[]}
      selectedConversationId={null}
      onlineUserIds={new Set()}
      typingByConversation={{}}
      mutedConversationIds={[]}
      manuallyUnreadConversationIds={[]}
      drafts={{}}
      activeTab="saved"
      onTabChange={() => {}}
      onToggleMuted={() => {}}
      onToggleManuallyUnread={() => {}}
      onMarkAllRead={async () => {}}
      onAddContactByUsername={async () => {}}
      onStartDirectChat={async () => {}}
      onSelectConversation={() => {}}
      onOpenCreateGroup={() => {}}
      savedBookmarks={[]}
    />,
  );
  expect(emptyHtml).toContain("No saved messages yet.");
  expect(emptyHtml).toContain('id="sidebar-tab-saved"');

  const populatedHtml = renderToStaticMarkup(
    <Sidebar
      currentUserId="me"
      contacts={[]}
      conversations={[]}
      selectedConversationId={null}
      onlineUserIds={new Set()}
      typingByConversation={{}}
      mutedConversationIds={[]}
      manuallyUnreadConversationIds={[]}
      drafts={{}}
      activeTab="saved"
      onTabChange={() => {}}
      onToggleMuted={() => {}}
      onToggleManuallyUnread={() => {}}
      onMarkAllRead={async () => {}}
      onAddContactByUsername={async () => {}}
      onStartDirectChat={async () => {}}
      onSelectConversation={() => {}}
      onOpenCreateGroup={() => {}}
      savedBookmarks={[
        {
          conversation_id: "c1",
          conversation_title: "Design Team",
          message_id: "m1",
          sender_id: "u1",
          sender_display_name: "Bob",
          text_preview: "Ship checklist",
          attachment_file_name: null,
          message_created_at: "2026-11-26T10:00:00Z",
          saved_at: "2026-11-26T11:00:00Z",
        },
      ]}
      onJumpToBookmark={() => {}}
      onRemoveBookmark={() => {}}
    />,
  );
  expect(populatedHtml).toContain("Design Team");
  expect(populatedHtml).toContain("Ship checklist");
  expect(populatedHtml).toContain("Jump");
  expect(populatedHtml).toContain("Unsave");
});

it("resolves local contact nicknames for saved bookmark direct-chat conversation titles", () => {
  const html = renderToStaticMarkup(
    <Sidebar
      currentUserId="me"
      contacts={[]}
      conversations={[
        {
          id: "dm-1",
          is_group: false,
          name: null,
          host_id: null,
          current_epoch: 1,
          needs_rekey: false,
          channel_fingerprint: null,
          members: [
            {
              user_id: "me",
              username: "me",
              display_name: "Me",
              avatar_url: null,
              is_online: true,
              availability: "available",
              status_note: null,
              is_host: false,
              joined_at: "2026-12-01T00:00:00Z",
            },
            {
              user_id: "u2",
              username: "bob",
              display_name: "Original Bob",
              avatar_url: null,
              is_online: false,
              availability: "offline",
              status_note: null,
              is_host: false,
              joined_at: "2026-12-01T00:00:00Z",
            },
          ],
          latest_preview: null,
          latest_timestamp: null,
          unread_count: 0,
          is_self: false,
          unread_attention_message_ids: [],
          updated_at: "2026-12-01T00:00:00Z",
        },
      ]}
      selectedConversationId={null}
      onlineUserIds={new Set()}
      typingByConversation={{}}
      mutedConversationIds={[]}
      manuallyUnreadConversationIds={[]}
      drafts={{}}
      activeTab="saved"
      onTabChange={() => {}}
      onToggleMuted={() => {}}
      onToggleManuallyUnread={() => {}}
      onMarkAllRead={async () => {}}
      onAddContactByUsername={async () => {}}
      onStartDirectChat={async () => {}}
      onSelectConversation={() => {}}
      onOpenCreateGroup={() => {}}
      contactNicknames={{ u2: "Bob (Ops)" }}
      savedBookmarks={[
        {
          conversation_id: "dm-1",
          conversation_title: "Original Bob",
          message_id: "m1",
          sender_id: "u2",
          sender_display_name: "Original Bob",
          text_preview: "Pinned secret",
          attachment_file_name: null,
          message_created_at: "2026-12-01T00:00:00Z",
          saved_at: "2026-12-01T01:00:00Z",
        },
      ]}
    />,
  );
  expect(html).toContain("Bob (Ops)");
  expect(html).not.toContain("Original Bob");
});

it("omits mute and alert context menu actions for Note to Self", () => {
  const selfItems = buildConversationContextMenuItems({
    conv: {
      id: "self-1",
      is_group: false,
      name: null,
      host_id: null,
      current_epoch: 1,
      needs_rekey: false,
      channel_fingerprint: null,
      members: [],
      latest_preview: null,
      latest_timestamp: null,
      unread_count: 0,
      is_self: true,
      unread_attention_message_ids: [],
      updated_at: "2026-12-01T00:00:00Z",
    },
    isPinned: false,
    isMuted: false,
    isManuallyUnread: false,
    isArchived: false,
    alertMode: "all",
    onToggleManuallyUnread: () => {},
    onToggleMuted: () => {},
    onTogglePinned: () => {},
    onToggleArchived: () => {},
    onSetTimedMute: () => {},
    onSetConversationAlertMode: () => {},
  });
  expect(selfItems.map((i) => i.id)).toEqual(["toggle-pin", "toggle-archive"]);

  const dmItems = buildConversationContextMenuItems({
    conv: {
      id: "dm-1",
      is_group: false,
      name: null,
      host_id: null,
      current_epoch: 1,
      needs_rekey: false,
      channel_fingerprint: null,
      members: [],
      latest_preview: null,
      latest_timestamp: null,
      unread_count: 0,
      is_self: false,
      unread_attention_message_ids: [],
      updated_at: "2026-12-01T00:00:00Z",
    },
    isPinned: false,
    isMuted: false,
    isManuallyUnread: false,
    isArchived: false,
    alertMode: "all",
    onToggleManuallyUnread: () => {},
    onToggleMuted: () => {},
  });
  expect(dmItems.some((i) => i.id === "toggle-mute")).toBe(true);
});

it("resolves local contact nicknames for incoming requests, outgoing requests, contacts tooltip, and blocked users", () => {
  const html = renderToStaticMarkup(
    <Sidebar
      currentUserId="me"
      contacts={[
        {
          id: "u1",
          username: "bob",
          display_name: "Orig Bob",
          avatar_url: null,
          is_online: true,
          availability: "available",
          status_note: null,
        },
      ]}
      contactRequests={{
        incoming: [
          {
            user_id: "u2",
            username: "carol",
            display_name: "Orig Carol",
            avatar_url: null,
            direction: "incoming",
            created_at: "2026-01-01T00:00:00Z",
          },
        ],
        outgoing: [
          {
            user_id: "u3",
            username: "dave",
            display_name: "Orig Dave",
            avatar_url: null,
            direction: "outgoing",
            created_at: "2026-01-01T00:00:00Z",
          },
        ],
        blocked: [
          {
            user_id: "u4",
            username: "eve",
            display_name: "Orig Eve",
            avatar_url: null,
            blocked_at: "2026-01-01T00:00:00Z",
          },
        ],
      }}
      contactNicknames={{
        u1: "Bob (Work)",
        u2: "Carol (Nick)",
        u3: "Dave (Nick)",
        u4: "Eve (Blocked Nick)",
      }}
      defaultBlockedExpanded
      conversations={[]}
      selectedConversationId={null}
      onlineUserIds={new Set()}
      typingByConversation={{}}
      mutedConversationIds={[]}
      manuallyUnreadConversationIds={[]}
      drafts={{}}
      activeTab="contacts"
      onTabChange={() => {}}
      onToggleMuted={() => {}}
      onToggleManuallyUnread={() => {}}
      onMarkAllRead={async () => {}}
      onAddContactByUsername={async () => {}}
      onStartDirectChat={async () => {}}
      onSelectConversation={() => {}}
      onOpenCreateGroup={() => {}}
    />,
  );
  expect(html).toContain("Bob (Work)");
  expect(html).toContain('title="Chat with Bob (Work) (@bob)"');
  expect(html).toContain("Carol (Nick)");
  expect(html).toContain("Dave (Nick)");
  expect(html).toContain("Eve (Blocked Nick)");
  expect(html).not.toContain("Orig Bob");
  expect(html).not.toContain("Orig Carol");
  expect(html).not.toContain("Orig Dave");
  expect(html).not.toContain("Orig Eve");
});

it("unmounts aside and resize separator when AppShell sidebarCollapsed is true and shows unread badge on Titlebar toggle", () => {
  const expandedShell = renderToStaticMarkup(
    <AppShell sidebar={<div>SidebarBody</div>} stage={<div>StageBody</div>} sidebarCollapsed={false} />
  );
  expect(expandedShell).toContain("SidebarBody");
  expect(expandedShell).toContain('role="separator"');

  const collapsedShell = renderToStaticMarkup(
    <AppShell sidebar={<div>SidebarBody</div>} stage={<div>StageBody</div>} sidebarCollapsed={true} />
  );
  expect(collapsedShell).not.toContain("SidebarBody");
  expect(collapsedShell).not.toContain("<aside");
  expect(collapsedShell).not.toContain('role="separator"');
  expect(collapsedShell).toContain("StageBody");

  const collapsedTitlebar = renderToStaticMarkup(
    <Titlebar
      unlocked={true}
      sidebarCollapsed={true}
      unreadConversationCount={120}
      onToggleSidebar={() => {}}
    />
  );
  expect(collapsedTitlebar).toContain('aria-label="Expand sidebar"');
  expect(collapsedTitlebar).toContain('aria-expanded="false"');
  expect(collapsedTitlebar).toContain("99+");
  expect(collapsedTitlebar).toContain('aria-label="120 unread conversations"');

  const expandedTitlebar = renderToStaticMarkup(
    <Titlebar
      unlocked={true}
      sidebarCollapsed={false}
      unreadConversationCount={5}
      onToggleSidebar={() => {}}
    />
  );
  expect(expandedTitlebar).toContain('aria-label="Collapse sidebar"');
  expect(expandedTitlebar).toContain('aria-expanded="true"');
  expect(expandedTitlebar).not.toContain("unread conversations");

  const sidebarWithCollapse = renderToStaticMarkup(
    <Sidebar
      currentUserId="demo"
      contacts={[]}
      conversations={[]}
      selectedConversationId={null}
      onlineUserIds={new Set()}
      typingByConversation={{}}
      mutedConversationIds={[]}
      manuallyUnreadConversationIds={[]}
      drafts={{}}
      activeTab="conversations"
      onTabChange={() => {}}
      onToggleMuted={() => {}}
      onToggleManuallyUnread={() => {}}
      onMarkAllRead={async () => {}}
      onAddContactByUsername={async () => {}}
      onStartDirectChat={async () => {}}
      onSelectConversation={() => {}}
      onOpenCreateGroup={() => {}}
    />
  );
  expect(sidebarWithCollapse).toContain(">Vault<");
  expect(sidebarWithCollapse).not.toContain(">Workspace<");
  expect(sidebarWithCollapse).not.toContain('aria-label="Collapse sidebar"');
  expect(PREWARM_DWELL_MS).toBe(150);
});

it("uses concise Chats tab label, fades row metadata on hover, and expands AppShell resize hit target", () => {
  const markup = renderSidebar(1);
  expect(markup).toContain(">Chats<");
  expect(markup).toContain("group-hover:opacity-0 group-focus-within:opacity-0");

  const shell = renderToStaticMarkup(
    <AppShell sidebar={<div>S</div>} stage={<div>M</div>} />
  );
  expect(shell).toContain("after:-inset-x-1");
  expect(shell).toContain("Double-click to reset");
});

it("renders Phone Drop row, rolls its unread into Chats/Unread counts, and respects filters", () => {
  const html = renderToStaticMarkup(
    <Sidebar
      currentUserId="demo"
      contacts={[]}
      conversations={[]}
      selectedConversationId="__phone_drop__"
      onlineUserIds={new Set()}
      typingByConversation={{}}
      mutedConversationIds={[]}
      manuallyUnreadConversationIds={[]}
      drafts={{}}
      activeTab="conversations"
      onTabChange={() => {}}
      onToggleMuted={() => {}}
      onToggleManuallyUnread={() => {}}
      onMarkAllRead={async () => {}}
      onAddContactByUsername={async () => {}}
      onStartDirectChat={async () => {}}
      onSelectConversation={() => {}}
      onOpenCreateGroup={() => {}}
      phoneDropPreview="Image · receipt.png"
      phoneDropTimestamp="2026-12-18T10:00:00Z"
      phoneDropUnreadCount={2}
    />,
  );
  expect(html).toContain("Phone Drop");
  expect(html).toContain("Image · receipt.png");
  expect(html).toContain("Unread (1)");
  expect(html).toContain('aria-current="true"');
  expect(html).toContain("bg-[var(--bg-surface)]");
  expect(html).not.toContain("bg-[var(--accent-primary)]/15");
  expect(html).not.toContain("text-[10px]");
  expect(html).not.toContain("text-[11px]");
});
