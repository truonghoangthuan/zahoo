import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { MobileTabBar, type MobileTab } from "./MobileTabBar";
import {
  PushNotificationControl,
  PushNotificationControlView,
  togglePushSubscription,
} from "./PushNotificationControl";
import {
  PwaBanners,
  PwaBannersView,
  detectIosSafariNotStandalone,
  IOS_INSTALL_TIP_DISMISSED_KEY,
} from "./PwaBanners";
import { ChatHeader } from "../chat/ChatHeader";
import { ProfileModal } from "../modals/ProfileModal";
import type { ConversationDto, DesktopPreferencesDto, UpdateStatusDto, UserProfileDto } from "../../lib/types";

const mockClientState = vi.hoisted(() => ({
  isPwaClient: false,
  pushGetState: vi.fn(async () => ({ permission: "default" as const, subscribed: false })),
  pushSubscribe: vi.fn(async () => true),
  pushUnsubscribe: vi.fn(async () => {}),
}));

vi.mock("../../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../../lib/client")>("../../lib/client");
  return {
    ...actual,
    get isPwaClient() {
      return mockClientState.isPwaClient;
    },
    zahooClient: {
      ...actual.zahooClient,
      pushGetState: (...args: unknown[]) => mockClientState.pushGetState(...(args as [])),
      pushSubscribe: (...args: unknown[]) => mockClientState.pushSubscribe(...(args as [])),
      pushUnsubscribe: (...args: unknown[]) => mockClientState.pushUnsubscribe(...(args as [])),
    },
  };
});

const SAMPLE_CONV: ConversationDto = {
  id: "conv-1",
  is_group: false,
  is_self: false,
  name: null,
  host_id: null,
  current_epoch: 1,
  needs_rekey: false,
  channel_fingerprint: "ABCD-EFGH",
  members: [
    {
      user_id: "u1",
      username: "alice",
      display_name: "Alice",
      avatar_url: null,
      is_host: false,
      is_online: true,
      availability: "available",
      status_note: null,
      last_active_at: null,
      joined_at: "2026-12-23T00:00:00Z",
    },
    {
      user_id: "u2",
      username: "bob",
      display_name: "Bob",
      avatar_url: null,
      is_host: false,
      is_online: true,
      availability: "available",
      status_note: null,
      last_active_at: null,
      joined_at: "2026-12-23T00:00:00Z",
    },
  ],
  latest_preview: null,
  latest_timestamp: null,
  unread_count: 0,
  unread_attention_message_ids: [],
  disappearing_ttl_seconds: null,
  updated_at: "2026-12-23T00:00:00Z",
};

const SAMPLE_USER: UserProfileDto = {
  id: "u1",
  username: "alice",
  display_name: "Alice",
  avatar_url: null,
  identity_fingerprint: "1111-2222-3333-4444",
};

const SAMPLE_UPDATE: UpdateStatusDto = {
  phase: "idle",
  current_version: "1.5.0",
  latest_version: null,
  release_notes: null,
  published_at: null,
  progress_percent: null,
  downloaded_bytes: null,
  total_bytes: null,
  error_code: null,
  error_message: null,
};

const SAMPLE_PREFS: DesktopPreferencesDto = {
  notification_privacy: "sealed",
  close_to_tray: true,
  lock_on_windows_lock: true,
  idle_lock_minutes: 15,
  notification_sound_enabled: true,
  launch_at_startup: false,
  send_read_receipts: true,
  show_typing_indicators: true,
  taskbar_badge_style: "count",
};

describe("MobileTabBar", () => {
  it("renders exactly 4 tabs with 44px touch targets and badges", () => {
    const html = renderToStaticMarkup(
      <MobileTabBar
        activeTab="chats"
        onTabChange={() => {}}
        unreadCount={5}
        pendingRequestCount={2}
      />
    );
    expect(html).toContain("Chats");
    expect(html).toContain("Contacts");
    expect(html).toContain("Saved");
    expect(html).toContain("Me");
    expect(html).toContain("min-h-11");
    expect(html).toContain(">5<");
    expect(html).toContain(">2<");
    expect(html).toContain('aria-selected="true"');
    const tabMatches = html.match(/role="tab"/g) ?? [];
    expect(tabMatches).toHaveLength(4);
  });

  it("caps badges at 99+ and omits zero badges", () => {
    const html = renderToStaticMarkup(
      <MobileTabBar
        activeTab="me"
        onTabChange={() => {}}
        unreadCount={120}
        pendingRequestCount={0}
      />
    );
    expect(html).toContain("99+");
    expect(html).not.toContain(">0<");
  });

  it("invokes onTabChange with selected tab id", () => {
    const onTabChange = vi.fn<(tab: MobileTab) => void>();
    const el = MobileTabBar({
      activeTab: "chats",
      onTabChange,
      unreadCount: 0,
      pendingRequestCount: 0,
    });
    const buttons = el.props.children as Array<{ props: { onClick: () => void } }>;
    expect(buttons).toHaveLength(4);
    buttons[0].props.onClick();
    buttons[1].props.onClick();
    buttons[2].props.onClick();
    buttons[3].props.onClick();
    expect(onTabChange.mock.calls.map((c) => c[0])).toEqual([
      "chats",
      "contacts",
      "saved",
      "me",
    ]);
  });
});

describe("PushNotificationControl", () => {
  beforeEach(() => {
    mockClientState.pushGetState.mockClear();
    mockClientState.pushSubscribe.mockClear();
    mockClientState.pushUnsubscribe.mockClear();
  });

  it("shows iOS install guidance when permission is ios_install_required", () => {
    const html = renderToStaticMarkup(
      <PushNotificationControlView
        permission="ios_install_required"
        subscribed={false}
        busy={false}
        error={null}
        onToggle={() => {}}
      />
    );
    expect(html).toContain("Add to Home Screen");
    expect(html).toContain("Share");
  });

  it("shows blocked-in-browser-settings message when permission is denied", () => {
    const html = renderToStaticMarkup(
      <PushNotificationControlView
        permission="denied"
        subscribed={false}
        busy={false}
        error={null}
        onToggle={() => {}}
      />
    );
    expect(html.toLowerCase()).toContain("blocked");
    expect(html.toLowerCase()).toContain("browser settings");
  });

  it("shows unsupported note when permission is unsupported", () => {
    const html = renderToStaticMarkup(
      <PushNotificationControlView
        permission="unsupported"
        subscribed={false}
        busy={false}
        error={null}
        onToggle={() => {}}
      />
    );
    expect(html.toLowerCase()).toContain("not supported");
  });

  it("calls pushSubscribe when toggled on and pushUnsubscribe when toggled off", async () => {
    const subRes = await togglePushSubscription(false, {
      pushSubscribe: mockClientState.pushSubscribe,
      pushUnsubscribe: mockClientState.pushUnsubscribe,
    });
    expect(mockClientState.pushSubscribe).toHaveBeenCalledTimes(1);
    expect(subRes).toBe(true);

    const unsubRes = await togglePushSubscription(true, {
      pushSubscribe: mockClientState.pushSubscribe,
      pushUnsubscribe: mockClientState.pushUnsubscribe,
    });
    expect(mockClientState.pushUnsubscribe).toHaveBeenCalledTimes(1);
    expect(unsubRes).toBe(false);
  });

  it("renders PushNotificationControl wrapper cleanly", () => {
    const html = renderToStaticMarkup(<PushNotificationControl />);
    expect(html).toContain("Push Notifications");
  });
});

describe("PwaBanners", () => {
  it("shows SW update banner and dispatches reload callback on tap", () => {
    const onReload = vi.fn();
    const html = renderToStaticMarkup(
      <PwaBannersView
        swUpdateAvailable={true}
        showIosInstallTip={false}
        onReload={onReload}
        onDismissIosTip={() => {}}
      />
    );
    expect(html).toContain("Update available — Tap to reload");

    const tree = PwaBannersView({
      swUpdateAvailable: true,
      showIosInstallTip: false,
      onReload,
      onDismissIosTip: () => {},
    });
    expect(tree).not.toBeNull();
    const children = (tree as { props: { children: Array<{ props?: { onClick?: () => void } } | null> } }).props.children;
    const reloadBanner = children[0];
    reloadBanner?.props?.onClick?.();
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("shows dismissible iOS Safari install tip when isIosSafari && !isStandalone", () => {
    expect(
      detectIosSafariNotStandalone(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        false
      )
    ).toBe(true);
    expect(
      detectIosSafariNotStandalone(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        true
      )
    ).toBe(false);
    expect(IOS_INSTALL_TIP_DISMISSED_KEY).toBeTruthy();

    const onDismiss = vi.fn();
    const html = renderToStaticMarkup(
      <PwaBannersView
        swUpdateAvailable={false}
        showIosInstallTip={true}
        onReload={() => {}}
        onDismissIosTip={onDismiss}
      />
    );
    expect(html).toContain("Share");
    expect(html).toContain("Add to Home Screen");
    expect(html).toContain('aria-label="Dismiss install tip"');

    const hiddenHtml = renderToStaticMarkup(
      <PwaBannersView
        swUpdateAvailable={false}
        showIosInstallTip={false}
        onReload={() => {}}
        onDismissIosTip={onDismiss}
      />
    );
    expect(hiddenHtml).toBe("");
  });

  it("renders PwaBanners container without throwing", () => {
    const html = renderToStaticMarkup(<PwaBanners />);
    expect(html).toBe("");
  });
});

describe("ChatHeader mobile back button", () => {
  it("renders Back to chats button when onBack is provided", () => {
    const onBack = vi.fn();
    const html = renderToStaticMarkup(
      <ChatHeader
        conversation={SAMPLE_CONV}
        currentUserId="u1"
        inspectorOpen={false}
        pinnedCount={0}
        searchOpen={false}
        onToggleInspector={() => {}}
        onToggleSearch={() => {}}
        onOpenGroupDrawer={() => {}}
        onBack={onBack}
      />
    );
    expect(html).toContain('aria-label="Back to chats"');
    expect(html).toContain("min-h-11");
    expect(html).toContain("min-w-11");
  });

  it("omits Back to chats button when onBack is not provided", () => {
    const html = renderToStaticMarkup(
      <ChatHeader
        conversation={SAMPLE_CONV}
        currentUserId="u1"
        inspectorOpen={false}
        pinnedCount={0}
        searchOpen={false}
        onToggleInspector={() => {}}
        onToggleSearch={() => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(html).not.toContain('aria-label="Back to chats"');
  });
});

describe("ProfileModal PWA vs desktop controls", () => {
  it("hides Windows-only controls and shows PushNotificationControl in PWA mode", () => {
    mockClientState.isPwaClient = true;
    const html = renderToStaticMarkup(
      <ProfileModal
        user={SAMPLE_USER}
        updateStatus={SAMPLE_UPDATE}
        use24Hour={false}
        onToggleClockFormat={() => {}}
        appZoom={100}
        onZoomIn={() => {}}
        onZoomOut={() => {}}
        onResetZoom={() => {}}
        desktopPreferences={SAMPLE_PREFS}
        onUpdateDesktopPreferences={async () => {}}
        onSetQuickReactions={async () => {}}
        onCheckUpdate={() => {}}
        onInstallUpdate={() => {}}
        onClose={() => {}}
        onSave={async () => {}}
      />
    );
    expect(html).not.toContain("Minimize to system tray on close");
    expect(html).not.toContain("Lock when Windows locks");
    expect(html).not.toContain("Start Zahoo when Windows signs in");
    expect(html).not.toContain("Taskbar notification badge");
    expect(html).not.toContain("Check for update");
    expect(html).toContain("Push Notifications");
    expect(html).toContain("synced end-to-end encrypted");
  });

  it("keeps all Windows-only controls visible in desktop mode", () => {
    mockClientState.isPwaClient = false;
    const html = renderToStaticMarkup(
      <ProfileModal
        user={SAMPLE_USER}
        updateStatus={SAMPLE_UPDATE}
        use24Hour={false}
        onToggleClockFormat={() => {}}
        appZoom={100}
        onZoomIn={() => {}}
        onZoomOut={() => {}}
        onResetZoom={() => {}}
        desktopPreferences={SAMPLE_PREFS}
        onUpdateDesktopPreferences={async () => {}}
        onSetQuickReactions={async () => {}}
        onCheckUpdate={() => {}}
        onInstallUpdate={() => {}}
        onClose={() => {}}
        onSave={async () => {}}
      />
    );
    expect(html).toContain("Minimize to system tray on close");
    expect(html).toContain("Lock when Windows locks");
    expect(html).toContain("Start Zahoo when Windows signs in");
    expect(html).toContain("Taskbar notification badge");
    expect(html).toContain("Check for update");
    expect(html).not.toContain("Push Notifications");
  });
});
