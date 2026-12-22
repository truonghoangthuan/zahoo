import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MessageBubble } from "../components/chat/MessageBubble";

describe("US3 startup, focus-loss deduplication, and hydrated session flows", () => {
  it("deduplicates simultaneous blur + visibilitychange + window:focus_changed on true -> false edge", async () => {
    const { nextFocusTransition } = await import("./window-focus");

    const wasFocusedRef = { current: true };
    let spoilerResetVersion = 0;

    for (const nextFocus of [false, false, false]) {
      const edge = nextFocusTransition(wasFocusedRef.current, nextFocus);
      wasFocusedRef.current = nextFocus;
      if (edge.shouldResetSpoilers) spoilerResetVersion += 1;
    }
    expect(spoilerResetVersion).toBe(1);

    const regain = nextFocusTransition(wasFocusedRef.current, true);
    wasFocusedRef.current = true;
    expect(regain.shouldResetSpoilers).toBe(false);

    const secondBlur = nextFocusTransition(wasFocusedRef.current, false);
    expect(secondBlur.shouldResetSpoilers).toBe(true);
  });

  it("hydrates session restore without duplicate authRestoreSession and mounts useWindowFocusShield cleanly", async () => {
    const { applyHydratedSessionRestore } = await import("./window-focus");
    const { tauriClient } = await import("./tauri-client");

    const restoreSpy = vi.spyOn(tauriClient, "authRestoreSession");
    const calls: string[] = [];
    applyHydratedSessionRestore(
      {
        status: "unlocked",
        profile: {
          id: "u1",
          username: "alice",
          display_name: "Alice",
          avatar_url: null,
          identity_fingerprint: "fp",
        },
        locked_username: null,
        locked_display_name: null,
        muted_conversation_ids: ["c1"],
        conversation_alert_modes: { c1: "muted" },
        my_availability: "available",
        my_status_note: null,
        my_status_expires_at: null,
        archived_conversation_ids: ["c2"],
        timed_mutes: {},
        bookmarked_message_ids: ["m1"],
        contact_nicknames: { u2: "Bobbie" },
        quick_send_emojis: { c1: "🔥" },
        quick_reaction_emojis: ["👍"],
      },
      {
        setUser: () => calls.push("setUser"),
        setContactNicknames: () => calls.push("setContactNicknames"),
        setQuickSendEmojis: () => calls.push("setQuickSendEmojis"),
        setQuickReactionEmojis: () => calls.push("setQuickReactionEmojis"),
        setBookmarkedMessageIds: () => calls.push("setBookmarkedMessageIds"),
        setArchivedConversationIds: () => calls.push("setArchivedConversationIds"),
        setTimedMutes: () => calls.push("setTimedMutes"),
        hydrateAlertModes: () => calls.push("hydrateAlertModes"),
      }
    );

    expect(restoreSpy).not.toHaveBeenCalled();
    expect(calls).toContain("setUser");
    expect(calls).toContain("hydrateAlertModes");
    restoreSpy.mockRestore();

    // Mounted useWindowFocusShield: wires onSessionProfileUpdated + blur -> spoilerResetVersion & data-window-blurred
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const effects: Array<{ deps?: unknown[]; fn?: () => void | (() => void); cleanup?: () => void }> = [];
    let cursor = 0;
    const sameDeps = (a?: unknown[], b?: unknown[]) =>
      Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

    vi.resetModules();
    vi.doMock("react", async (importOriginal) => {
      const actual = await importOriginal<typeof import("react")>();
      return {
        ...actual,
        useState: <T,>(init: T | (() => T)) => {
          const idx = cursor++;
          if (!(idx in states)) states[idx] = typeof init === "function" ? (init as () => T)() : init;
          return [
            states[idx] as T,
            (next: T | ((prev: T) => T)) => {
              states[idx] = typeof next === "function" ? (next as (p: T) => T)(states[idx] as T) : next;
            },
          ] as const;
        },
        useRef: <T,>(init: T) => {
          const idx = cursor++;
          if (!(idx in refs)) refs[idx] = { current: init };
          return refs[idx] as { current: T };
        },
        useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = cursor++;
          const prev = effects[idx];
          if (!prev || !sameDeps(prev.deps, deps)) effects[idx] = { ...prev, deps, fn };
        },
        useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = cursor++;
          const prev = effects[idx];
          if (!prev || !sameDeps(prev.deps, deps)) effects[idx] = { ...prev, deps, fn };
        },
      };
    });

    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const winListeners = new Map<string, Array<() => void>>();
    const docListeners = new Map<string, Array<() => void>>();
    const attrs = new Map<string, string>();
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (ev: string, fn: () => void) => {
        winListeners.set(ev, [...(winListeners.get(ev) ?? []), fn]);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        winListeners.set(ev, (winListeners.get(ev) ?? []).filter((f) => f !== fn));
      },
    };
    (globalThis as Record<string, unknown>).document = {
      hidden: false,
      hasFocus: () => true,
      documentElement: { setAttribute: (k: string, v: string) => attrs.set(k, v) },
      addEventListener: (ev: string, fn: () => void) => {
        docListeners.set(ev, [...(docListeners.get(ev) ?? []), fn]);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        docListeners.set(ev, (docListeners.get(ev) ?? []).filter((f) => f !== fn));
      },
    };

    try {
      const tcMod = await import("./tauri-client");
      let profileCb: ((p: { id: string; username: string; display_name: string; avatar_url: string | null; identity_fingerprint: string }) => void) | undefined;
      const focusSub = vi.spyOn(tcMod.tauriClient, "onWindowFocusChanged").mockResolvedValue(() => {});
      const profileSub = vi.spyOn(tcMod.tauriClient, "onSessionProfileUpdated").mockImplementation(async (cb) => {
        profileCb = cb;
        return () => {};
      });

      const { useWindowFocusShield } = await import("../hooks/useWindowFocusShield");
      let userState: { id: string; display_name: string } | null = { id: "u1", display_name: "Old" };
      const setUser = (updater: unknown) => {
        userState = typeof updater === "function" ? updater(userState) : updater;
      };
      const setProfilePreview = vi.fn();

      const runHook = () => {
        cursor = 0;
        return useWindowFocusShield({
          setUser: setUser as never,
          setProfilePreview: setProfilePreview as never,
        });
      };

      let result = runHook();
      effects.forEach((e) => {
        if (e?.fn) {
          const fn = e.fn;
          e.fn = undefined;
          e.cleanup = fn() || undefined;
        }
      });

      expect(attrs.get("data-window-blurred")).toBe("false");
      profileCb?.({
        id: "u1",
        username: "alice",
        display_name: "Alice Renamed",
        avatar_url: null,
        identity_fingerprint: "fp",
      });
      expect(userState?.display_name).toBe("Alice Renamed");
      profileCb?.({
        id: "u2",
        username: "bob",
        display_name: "Wrong User",
        avatar_url: null,
        identity_fingerprint: "fp2",
      });
      expect(userState?.display_name).toBe("Alice Renamed");

      (winListeners.get("blur") ?? []).forEach((fn) => fn());
      result = runHook();
      effects.forEach((e) => {
        if (e?.fn) {
          const fn = e.fn;
          e.fn = undefined;
          e.cleanup?.();
          e.cleanup = fn() || undefined;
        }
      });
      expect(result.isWindowFocused).toBe(false);
      expect(result.spoilerResetVersion).toBe(1);
      expect(attrs.get("data-window-blurred")).toBe("true");

      focusSub.mockRestore();
      profileSub.mockRestore();
    } finally {
      effects.forEach((e) => e?.cleanup?.());
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
      vi.doUnmock("react");
      vi.resetModules();
      vi.restoreAllMocks();
    }
  });

  it("rejects non-local URLs in probeVideoDimensionsFromUrl and parses ReadReceiptsBatchPayload with receipts field", async () => {
    const { probeVideoDimensionsFromUrl } = await import("./composer");
    expect(await probeVideoDimensionsFromUrl("https://evil.example/video.mp4")).toBeNull();

    const payload: import("./types").ReadReceiptsBatchPayload = {
      conversation_id: "c1",
      receipts: [{ message_id: "m1", seen_by: [] }],
    };
    expect(payload.receipts).toHaveLength(1);
  });

  it("renders MessageBubble with readable typography and tabular-nums counters", () => {
    const html = renderToStaticMarkup(
      <MessageBubble
        message={{
          id: "m1",
          conversation_id: "c1",
          sender_id: "u1",
          sender_username: "alice",
          sender_display_name: "Alice",
          sender_avatar_url: null,
          epoch: 1,
          status: "verified",
          text: "Readable message body",
          attachment: null,
          reply_to: null,
          is_forwarded: false,
          is_pinned: false,
          pinned_at: null,
          pinned_by_display_name: null,
          is_edited: false,
          edited_at: null,
          is_removed: false,
          removed_at: null,
          created_at: "2026-12-01T10:00:00.000Z",
          seen_by: [],
          reactions: [{ emoji: "👍", count: 2, reacted_by_me: true, reactors: [] }],
          poll: null,
        }}
        isOwn={true}
        isGroup={false}
        currentUserId="u1"
        onReply={() => {}}
        onEdit={async () => {}}
        onRemove={async () => {}}
        onTogglePin={async () => {}}
        onToggleReaction={async () => {}}
      />
    );
    expect(html).toContain("text-sm leading-[1.5]");
    expect(html).toContain("tabular-nums");
    expect(html).not.toMatch(/text-\[(?:9|10|11)px\]/);
  });

  it("clears lockedSession to route unauthenticated restores and handleLockSession fallback to AuthScreen", async () => {
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
    const effects: Array<{ deps?: unknown[]; fn?: () => void | (() => void); cleanup?: () => void }> = [];
    let cursor = 0;
    const sameDeps = (a?: unknown[], b?: unknown[]) =>
      Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

    vi.resetModules();
    vi.doMock("react", async (importOriginal) => {
      const actual = await importOriginal<typeof import("react")>();
      return {
        ...actual,
        useState: <T,>(init: T | (() => T)) => {
          const idx = cursor++;
          if (!(idx in states)) states[idx] = typeof init === "function" ? (init as () => T)() : init;
          return [
            states[idx] as T,
            (next: T | ((prev: T) => T)) => {
              states[idx] = typeof next === "function" ? (next as (p: T) => T)(states[idx] as T) : next;
            },
          ] as const;
        },
        useRef: <T,>(init: T) => {
          const idx = cursor++;
          if (!(idx in refs)) refs[idx] = { current: init };
          return refs[idx] as { current: T };
        },
        useCallback: <T,>(fn: T, deps?: unknown[]) => {
          const idx = cursor++;
          if (!memos[idx] || !sameDeps(memos[idx].deps, deps)) memos[idx] = { deps, value: fn };
          return memos[idx].value as T;
        },
        useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = cursor++;
          const prev = effects[idx];
          if (!prev || !sameDeps(prev.deps, deps)) effects[idx] = { ...prev, deps, fn };
        },
        useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = cursor++;
          const prev = effects[idx];
          if (!prev || !sameDeps(prev.deps, deps)) effects[idx] = { ...prev, deps, fn };
        },
      };
    });

    try {
      const { tauriClient } = await import("./tauri-client");
      const baseRestore: import("./types").SessionRestoreDto = {
        status: "locked",
        profile: null,
        locked_username: "alice",
        locked_display_name: "Alice",
        muted_conversation_ids: [],
        conversation_alert_modes: {},
        my_availability: "available",
        my_status_note: null,
        my_status_expires_at: null,
        archived_conversation_ids: [],
        timed_mutes: {},
        bookmarked_message_ids: [],
        contact_nicknames: {},
        quick_send_emojis: {},
        quick_reaction_emojis: ["👍"],
      };
      const restoreSpy = vi
        .spyOn(tauriClient, "authRestoreSession")
        .mockResolvedValue({ ...baseRestore, status: "locked" });
      let sessionLockedCb: ((payload: import("./types").SessionRestoreDto) => void) | undefined;
      const lockedSubSpy = vi.spyOn(tauriClient, "onSessionLocked").mockImplementation(async (cb) => {
        sessionLockedCb = cb as typeof sessionLockedCb;
        return () => {};
      });
      const lockSpy = vi
        .spyOn(tauriClient, "authLockSession")
        .mockResolvedValue({ ...baseRestore, status: "unauthenticated", locked_username: null, locked_display_name: null });
      const prefsSpy = vi.spyOn(tauriClient, "preferencesGet").mockResolvedValue({
        notification_privacy: "full_preview",
        close_to_tray: false,
        lock_on_windows_lock: true,
        idle_lock_minutes: 0,
        notification_sound_enabled: false,
        launch_at_startup: false,
        send_read_receipts: true,
        show_typing_indicators: true,
        generate_link_previews: true,
        share_last_active: true,
        taskbar_badge_style: "count",
      });

      const { useSessionLifecycle } = await import("../hooks/useSessionLifecycle");
      let userState: unknown = { id: "u1", username: "alice" };
      const noop = () => {};
      const render = () => {
        cursor = 0;
        return useSessionLifecycle({
          userRef: { current: userState as never },
          pendingOpenConversationIdRef: { current: null },
          handleSelectConversationRef: { current: noop },
          clearDrafts: noop,
          setUser: (u) => {
            userState = typeof u === "function" ? u(userState as never) : u;
          },
          setSelectedConversationId: noop,
          setContacts: noop,
          setContactRequests: noop,
          setConversations: noop,
          setConversationAlertModes: noop,
          setMutedConversationIds: noop,
          setLightboxMessageId: noop,
          setForwardingMessageIds: noop,
          setMessageToasts: noop,
          setOnlineUserIds: noop,
          setPresenceByUser: noop,
          setMyAvailability: noop,
          setMyStatusNote: noop,
          setMyStatusExpiresAt: noop,
          setSavedBookmarks: noop,
          setBookmarkedMessageIds: noop,
          setArchivedConversationIds: noop,
          setTimedMutes: noop,
          setContactNicknames: noop,
          setQuickSendEmojis: noop,
          setQuickReactionEmojis: noop,
          setNicknameTarget: noop,
          setTypingByConv: noop,
          setSearchOpen: noop,
          setSearchQuery: noop,
          setActiveModal: noop,
          setDesktopPreferences: noop,
          setSpoilerResetVersion: noop,
        });
      };

      let lifecycle = render();
      for (const eff of effects) {
        if (eff?.fn) {
          const fn = eff.fn;
          eff.fn = undefined;
          eff.cleanup = fn() || undefined;
        }
      }
      await new Promise((r) => setTimeout(r, 0));
      lifecycle = render();
      expect(lifecycle.lockedSession).toEqual({ username: "alice", displayName: "Alice" });

      // session:locked with status === "unauthenticated" clears lockedSession & user (routes to AuthScreen).
      sessionLockedCb?.({
        ...baseRestore,
        status: "unauthenticated",
        locked_username: null,
        locked_display_name: null,
      });
      lifecycle = render();
      expect(lifecycle.lockedSession).toBeNull();
      expect(userState).toBeNull();

      // Calling handleLockSession when backend drops stale session ("unauthenticated") also leaves lockedSession null.
      lifecycle.setLockedSession({ username: "alice", displayName: "Alice" });
      lifecycle = render();
      expect(lifecycle.lockedSession).not.toBeNull();
      await lifecycle.handleLockSession();
      lifecycle = render();
      expect(lifecycle.lockedSession).toBeNull();
      expect(userState).toBeNull();

      restoreSpy.mockRestore();
      lockedSubSpy.mockRestore();
      lockSpy.mockRestore();
      prefsSpy.mockRestore();
    } finally {
      effects.forEach((e) => e?.cleanup?.());
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("portals full-viewport z-[200] privacy blur shield to document.body across App when unfocused", async () => {
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
    const effects: Array<{ deps?: unknown[]; fn?: () => void | (() => void); cleanup?: () => void }> = [];
    let cursor = 0;
    const sameDeps = (a?: unknown[], b?: unknown[]) =>
      Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

    const portals: Array<{ element: unknown; container: unknown }> = [];
    vi.resetModules();
    vi.doMock("react", async (importOriginal) => {
      const actual = await importOriginal<typeof import("react")>();
      return {
        ...actual,
        memo: <T,>(fn: T) => fn,
        useState: <T,>(init: T | (() => T)) => {
          const idx = cursor++;
          if (!(idx in states)) states[idx] = typeof init === "function" ? (init as () => T)() : init;
          return [
            states[idx] as T,
            (next: T | ((prev: T) => T)) => {
              states[idx] = typeof next === "function" ? (next as (p: T) => T)(states[idx] as T) : next;
            },
          ] as const;
        },
        useRef: <T,>(init: T) => {
          const idx = cursor++;
          if (!(idx in refs)) refs[idx] = { current: init };
          return refs[idx] as { current: T };
        },
        useMemo: <T,>(fn: () => T, deps?: unknown[]) => {
          const idx = cursor++;
          if (!memos[idx] || !sameDeps(memos[idx].deps, deps)) memos[idx] = { deps, value: fn() };
          return memos[idx].value as T;
        },
        useCallback: <T,>(fn: T, deps?: unknown[]) => {
          const idx = cursor++;
          if (!memos[idx] || !sameDeps(memos[idx].deps, deps)) memos[idx] = { deps, value: fn };
          return memos[idx].value as T;
        },
        useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = cursor++;
          const prev = effects[idx];
          if (!prev || !sameDeps(prev.deps, deps)) effects[idx] = { ...prev, deps, fn };
        },
        useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = cursor++;
          const prev = effects[idx];
          if (!prev || !sameDeps(prev.deps, deps)) effects[idx] = { ...prev, deps, fn };
        },
      };
    });
    vi.doMock("react-dom", () => {
      const createPortal = (element: unknown, container: unknown) => {
        portals.push({ element, container });
        return element;
      };
      return { createPortal, default: { createPortal } };
    });
    vi.doMock("@tauri-apps/api/core", () => ({
      invoke: async (cmd: string) => {
        if (cmd === "auth_restore_session") {
          return {
            status: "unauthenticated",
            profile: null,
            locked_username: null,
            locked_display_name: null,
            muted_conversation_ids: [],
            conversation_alert_modes: {},
            my_availability: "available",
            my_status_note: null,
            my_status_expires_at: null,
            archived_conversation_ids: [],
            timed_mutes: {},
            bookmarked_message_ids: [],
            contact_nicknames: {},
            quick_send_emojis: {},
            quick_reaction_emojis: ["👍"],
          };
        }
        if (cmd === "preferences_get") {
          return {
            notification_privacy: "full_preview",
            close_to_tray: false,
            lock_on_windows_lock: true,
            idle_lock_minutes: 0,
            notification_sound_enabled: false,
            launch_at_startup: false,
            send_read_receipts: true,
            show_typing_indicators: true,
            generate_link_previews: true,
            share_last_active: true,
            taskbar_badge_style: "count",
          };
        }
        if (cmd.includes("update")) {
          return {
            phase: "idle",
            current_version: "1.0.1",
            latest_version: null,
            release_notes: null,
            published_at: null,
            progress_percent: null,
            downloaded_bytes: null,
            total_bytes: null,
            error_code: null,
            error_message: null,
          };
        }
        return null;
      },
    }));
    vi.doMock("@tauri-apps/api/event", () => ({
      listen: async () => () => {},
    }));

    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const winListeners = new Map<string, Array<() => void>>();
    const docListeners = new Map<string, Array<() => void>>();
    const fakeBody = { id: "fake-body" };
    (globalThis as Record<string, unknown>).window = {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: (ev: string, fn: () => void) => {
        winListeners.set(ev, [...(winListeners.get(ev) ?? []), fn]);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        winListeners.set(ev, (winListeners.get(ev) ?? []).filter((f) => f !== fn));
      },
    };
    (globalThis as Record<string, unknown>).document = {
      hidden: false,
      body: fakeBody,
      hasFocus: () => true,
      documentElement: { setAttribute: () => {}, classList: { toggle: () => {} }, style: { fontSize: "" } },
      addEventListener: (ev: string, fn: () => void) => {
        docListeners.set(ev, [...(docListeners.get(ev) ?? []), fn]);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        docListeners.set(ev, (docListeners.get(ev) ?? []).filter((f) => f !== fn));
      },
    };

    try {
      const { default: MountedApp } = await import("../App");
      const render = () => {
        cursor = 0;
        portals.length = 0;
        return MountedApp();
      };
      render();
      for (const eff of effects) {
        if (eff?.fn) {
          const fn = eff.fn;
          eff.fn = undefined;
          eff.cleanup = fn() || undefined;
        }
      }
      await new Promise((r) => setTimeout(r, 10));
      render();
      expect(portals).toHaveLength(0);
      expect((winListeners.get("blur") ?? []).length).toBeGreaterThan(0);

      (winListeners.get("blur") ?? []).forEach((fn) => fn());
      render();
      expect(portals).toHaveLength(1);
      expect(portals[0].container).toBe(fakeBody);
      const portalProps = (portals[0].element as { props?: Record<string, unknown> }).props;
      expect(String(portalProps?.className)).toContain("fixed inset-0 z-[200]");
      expect(String(portalProps?.className)).toContain("backdrop-blur-2xl");
    } finally {
      effects.forEach((e) => e?.cleanup?.());
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
      vi.doUnmock("react");
      vi.doUnmock("react-dom");
      vi.doUnmock("@tauri-apps/api/core");
      vi.doUnmock("@tauri-apps/api/event");
      vi.resetModules();
    }
  });

  async function mountAppHarness(options: {
    invokeImpl: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> | unknown;
  }) {
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
    const effects: Array<{ deps?: unknown[]; fn?: () => void | (() => void); cleanup?: () => void }> = [];
    const eventListeners = new Map<string, Array<(event: { payload: unknown }) => void>>();
    let cursor = 0;
    let updaterDepth = 0;
    const nestedStateUpdates: string[] = [];
    const prefsUpdatesInUpdater: unknown[] = [];
    const sameDeps = (a?: unknown[], b?: unknown[]) =>
      Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

    vi.resetModules();
    vi.doMock("react", async (importOriginal) => {
      const actual = await importOriginal<typeof import("react")>();
      return {
        ...actual,
        memo: <T,>(fn: T) => fn,
        useState: <T,>(init: T | (() => T)) => {
          const idx = cursor++;
          if (!(idx in states)) states[idx] = typeof init === "function" ? (init as () => T)() : init;
          return [
            states[idx] as T,
            (next: T | ((prev: T) => T)) => {
              if (updaterDepth > 0) nestedStateUpdates.push(`state:${idx}`);
              if (typeof next === "function") {
                updaterDepth += 1;
                try {
                  states[idx] = (next as (p: T) => T)(states[idx] as T);
                } finally {
                  updaterDepth -= 1;
                }
              } else {
                states[idx] = next;
              }
            },
          ] as const;
        },
        useRef: <T,>(init: T) => {
          const idx = cursor++;
          if (!(idx in refs)) refs[idx] = { current: init };
          return refs[idx] as { current: T };
        },
        useMemo: <T,>(fn: () => T, deps?: unknown[]) => {
          const idx = cursor++;
          if (!memos[idx] || !sameDeps(memos[idx].deps, deps)) memos[idx] = { deps, value: fn() };
          return memos[idx].value as T;
        },
        useCallback: <T,>(fn: T, deps?: unknown[]) => {
          const idx = cursor++;
          if (!memos[idx] || !sameDeps(memos[idx].deps, deps)) memos[idx] = { deps, value: fn };
          return memos[idx].value as T;
        },
        useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = cursor++;
          const prev = effects[idx];
          if (!prev || !sameDeps(prev.deps, deps)) effects[idx] = { ...prev, deps, fn };
        },
        useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = cursor++;
          const prev = effects[idx];
          if (!prev || !sameDeps(prev.deps, deps)) effects[idx] = { ...prev, deps, fn };
        },
      };
    });
    vi.doMock("react-dom", () => ({
      createPortal: (element: unknown) => element,
      default: { createPortal: (element: unknown) => element },
    }));
    vi.doMock("@tauri-apps/api/core", () => ({
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "preferences_update" && updaterDepth > 0) {
          prefsUpdatesInUpdater.push(args);
        }
        return options.invokeImpl(cmd, args);
      },
    }));
    vi.doMock("@tauri-apps/api/event", () => ({
      listen: async (event: string, cb: (event: { payload: unknown }) => void) => {
        eventListeners.set(event, [...(eventListeners.get(event) ?? []), cb]);
        return () => {
          eventListeners.set(
            event,
            (eventListeners.get(event) ?? []).filter((fn) => fn !== cb)
          );
        };
      },
    }));

    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
    const storage = new Map<string, string>();
    storage.set("zahoo:inspector-open", "true");
    storage.set("bloop:vault-inspector-open", "true");
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    };
    (globalThis as Record<string, unknown>).window = {
      innerWidth: 1280,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      localStorage: (globalThis as Record<string, unknown>).localStorage,
    };
    (globalThis as Record<string, unknown>).document = {
      hidden: false,
      title: "",
      body: { id: "fake-body" },
      hasFocus: () => true,
      documentElement: { setAttribute: () => {}, classList: { toggle: () => {} }, style: { fontSize: "" } },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const { default: MountedApp } = await import("../App");
    const render = () => {
      cursor = 0;
      return MountedApp();
    };
    const flushEffects = () => {
      for (const eff of effects) {
        if (eff?.fn) {
          const fn = eff.fn;
          eff.fn = undefined;
          eff.cleanup?.();
          eff.cleanup = fn() || undefined;
        }
      }
    };
    const findPropElement = (
      node: unknown,
      pred: (props: Record<string, unknown>) => boolean
    ): { type: unknown; props: Record<string, unknown> } | null => {
      if (!node || typeof node !== "object") return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findPropElement(child, pred);
          if (hit) return hit;
        }
        return null;
      }
      const el = node as { type?: unknown; props?: Record<string, unknown> };
      if (!el.props) return null;
      if (pred(el.props)) return el as { type: unknown; props: Record<string, unknown> };
      for (const value of Object.values(el.props)) {
        if (value && typeof value === "object") {
          const hit = findPropElement(value, pred);
          if (hit) return hit;
        }
      }
      return null;
    };
    const cleanup = () => {
      effects.forEach((e) => e?.cleanup?.());
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
      (globalThis as Record<string, unknown>).localStorage = prevLocalStorage;
      vi.doUnmock("react");
      vi.doUnmock("react-dom");
      vi.doUnmock("@tauri-apps/api/core");
      vi.doUnmock("@tauri-apps/api/event");
      vi.resetModules();
    };

    return {
      states,
      eventListeners,
      nestedStateUpdates,
      prefsUpdatesInUpdater,
      render,
      flushEffects,
      findPropElement,
      cleanup,
    };
  }

  const baseUnlockedRestore = {
    status: "unlocked",
    profile: {
      id: "u1",
      username: "alice",
      display_name: "Alice",
      avatar_url: null,
      identity_fingerprint: "fp",
    },
    locked_username: null,
    locked_display_name: null,
    muted_conversation_ids: ["c1"],
    conversation_alert_modes: { c1: "muted" },
    my_availability: "available",
    my_status_note: null,
    my_status_expires_at: null,
    archived_conversation_ids: [],
    timed_mutes: {
      c1: {
        muted_until: "2026-12-30T00:00:00.000Z",
        previous_mode: "mentions",
      },
    },
    bookmarked_message_ids: [],
    contact_nicknames: {},
    quick_send_emojis: {},
    quick_reaction_emojis: ["👍"],
  };

  const basePrefs = {
    notification_privacy: "full_preview",
    close_to_tray: false,
    lock_on_windows_lock: true,
    idle_lock_minutes: 0,
    notification_sound_enabled: false,
    launch_at_startup: false,
    send_read_receipts: true,
    show_typing_indicators: true,
    generate_link_previews: true,
    share_last_active: true,
    taskbar_badge_style: "count",
  };

  const sampleConv = {
    id: "c1",
    kind: "direct",
    title: "Bob",
    avatar_url: null,
    current_epoch: 1,
    disappearing_ttl_seconds: null,
    unread_count: 0,
    unread_attention_message_ids: [],
    latest_message_at: "2026-12-22T10:00:00.000Z",
    latest_preview: "Hello",
    latest_sender_name: "Bob",
    members: [],
  };

  it("drops late refreshContactsAndConversations response after session lock", async () => {
    let resolveContacts!: (v: unknown) => void;
    let resolveRequests!: (v: unknown) => void;
    let resolveConvs!: (v: unknown) => void;
    const harness = await mountAppHarness({
      invokeImpl: (cmd) => {
        if (cmd === "auth_restore_session") return baseUnlockedRestore;
        if (cmd === "preferences_get") return basePrefs;
        if (cmd === "contact_list") return new Promise((r) => { resolveContacts = r; });
        if (cmd === "contact_list_requests") return new Promise((r) => { resolveRequests = r; });
        if (cmd === "conversation_list") return new Promise((r) => { resolveConvs = r; });
        if (cmd === "phone_drop_status") return { paired: false, channel_id: null, drop_base_url: null, created_at: null };
        if (cmd === "bookmark_list") return [];
        if (cmd === "outbox_list") return [];
        if (cmd.includes("update")) return { phase: "idle", current_version: "1.0.1", latest_version: null, release_notes: null, published_at: null, progress_percent: null, downloaded_bytes: null, total_bytes: null, error_code: null, error_message: null };
        return null;
      },
    });
    try {
      harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      harness.render();
      harness.flushEffects();

      expect(resolveContacts).toBeTypeOf("function");
      expect(resolveConvs).toBeTypeOf("function");

      const lockListeners = harness.eventListeners.get("session:locked") ?? [];
      expect(lockListeners.length).toBeGreaterThan(0);
      lockListeners.forEach((cb) =>
        cb({
          payload: {
            ...baseUnlockedRestore,
            status: "locked",
            profile: null,
            locked_username: "alice",
            locked_display_name: "Alice",
          },
        })
      );
      harness.render();
      harness.flushEffects();

      resolveContacts([{ user_id: "u2", username: "bob", display_name: "Secret Contact", avatar_url: null }]);
      resolveRequests({ incoming: [], outgoing: [], blocked: [] });
      resolveConvs([{ ...sampleConv, latest_preview: "Secret Preview" }]);
      await new Promise((r) => setTimeout(r, 10));
      harness.render();

      const serialized = JSON.stringify(harness.states);
      expect(serialized).not.toContain("Secret Contact");
      expect(serialized).not.toContain("Secret Preview");
    } finally {
      harness.cleanup();
    }
  });

  it("drops late conversation_list response from onMessagesExpired after session lock", async () => {
    let deferConvs = false;
    let resolveExpiredConvs: ((v: unknown) => void) | undefined;
    const harness = await mountAppHarness({
      invokeImpl: (cmd) => {
        if (cmd === "auth_restore_session") return baseUnlockedRestore;
        if (cmd === "preferences_get") return basePrefs;
        if (cmd === "contact_list") return [];
        if (cmd === "contact_list_requests") return { incoming: [], outgoing: [], blocked: [] };
        if (cmd === "conversation_list") {
          if (!deferConvs) return [sampleConv];
          return new Promise((r) => {
            resolveExpiredConvs = r;
          });
        }
        if (cmd === "phone_drop_status") return { paired: false, channel_id: null, drop_base_url: null, created_at: null };
        if (cmd === "bookmark_list") return [];
        if (cmd === "outbox_list") return [];
        if (cmd.includes("update")) return { phase: "idle", current_version: "1.0.1", latest_version: null, release_notes: null, published_at: null, progress_percent: null, downloaded_bytes: null, total_bytes: null, error_code: null, error_message: null };
        return null;
      },
    });
    try {
      harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      harness.render();
      harness.flushEffects();

      const expiredListeners = harness.eventListeners.get("realtime:messages_expired") ?? [];
      const lockListeners = harness.eventListeners.get("session:locked") ?? [];
      expect(expiredListeners.length).toBeGreaterThan(0);
      expect(lockListeners.length).toBeGreaterThan(0);

      deferConvs = true;
      expiredListeners.forEach((cb) =>
        cb({ payload: { conversation_id: "c1", message_ids: ["m1"] } })
      );
      expect(resolveExpiredConvs).toBeTypeOf("function");

      lockListeners.forEach((cb) =>
        cb({
          payload: {
            ...baseUnlockedRestore,
            status: "locked",
            profile: null,
            locked_username: "alice",
            locked_display_name: "Alice",
          },
        })
      );
      harness.render();
      harness.flushEffects();

      resolveExpiredConvs!([{ ...sampleConv, latest_preview: "Stale Expired Preview" }]);
      await new Promise((r) => setTimeout(r, 10));
      harness.render();

      expect(JSON.stringify(harness.states)).not.toContain("Stale Expired Preview");
    } finally {
      harness.cleanup();
    }
  });

  it("VaultInspector timed-mute clear invokes preferencesUpdate clearing timedMutes", async () => {
    const prefsCalls: Array<Record<string, unknown> | undefined> = [];
    const harness = await mountAppHarness({
      invokeImpl: (cmd, args) => {
        if (cmd === "auth_restore_session") return baseUnlockedRestore;
        if (cmd === "preferences_get") return basePrefs;
        if (cmd === "preferences_update") {
          prefsCalls.push(args);
          return basePrefs;
        }
        if (cmd === "contact_list") return [];
        if (cmd === "contact_list_requests") return { incoming: [], outgoing: [], blocked: [] };
        if (cmd === "conversation_list") return [sampleConv];
        if (cmd === "message_load_initial") return { messages: [], pinned_messages: [] };
        if (cmd === "phone_drop_status") return { paired: false, channel_id: null, drop_base_url: null, created_at: null };
        if (cmd === "bookmark_list") return [];
        if (cmd === "outbox_list") return [];
        if (cmd.includes("update")) return { phase: "idle", current_version: "1.0.1", latest_version: null, release_notes: null, published_at: null, progress_percent: null, downloaded_bytes: null, total_bytes: null, error_code: null, error_message: null };
        return null;
      },
    });
    try {
      harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      let tree = harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      tree = harness.render();

      const sidebar = harness.findPropElement(tree, (p) => typeof p.onSelectConversation === "function");
      expect(sidebar).not.toBeNull();
      (sidebar!.props.onSelectConversation as (cid: string) => void)("c1");
      tree = harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      tree = harness.render();

      const inspector = harness.findPropElement(
        tree,
        (p) => typeof p.onSetTimedMute === "function" && typeof p.onChangeAlertMode === "function"
      );
      expect(inspector).not.toBeNull();
      (inspector!.props.onSetTimedMute as (hours: number | null) => void)(null);

      expect(prefsCalls).toHaveLength(1);
      expect(prefsCalls[0]).toMatchObject({
        timedMutes: {},
        conversationAlertModes: { c1: "mentions" },
        mutedConversationIds: [],
      });
    } finally {
      harness.cleanup();
    }
  });

  it("handleSetConversationAlertMode invokes preferencesUpdate once without nested setState", async () => {
    const prefsCalls: Array<Record<string, unknown> | undefined> = [];
    const harness = await mountAppHarness({
      invokeImpl: (cmd, args) => {
        if (cmd === "auth_restore_session") return baseUnlockedRestore;
        if (cmd === "preferences_get") return basePrefs;
        if (cmd === "preferences_update") {
          prefsCalls.push(args);
          return basePrefs;
        }
        if (cmd === "contact_list") return [];
        if (cmd === "contact_list_requests") return { incoming: [], outgoing: [], blocked: [] };
        if (cmd === "conversation_list") return [sampleConv];
        if (cmd === "phone_drop_status") return { paired: false, channel_id: null, drop_base_url: null, created_at: null };
        if (cmd === "bookmark_list") return [];
        if (cmd === "outbox_list") return [];
        if (cmd.includes("update")) return { phase: "idle", current_version: "1.0.1", latest_version: null, release_notes: null, published_at: null, progress_percent: null, downloaded_bytes: null, total_bytes: null, error_code: null, error_message: null };
        return null;
      },
    });
    try {
      harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      let tree = harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      tree = harness.render();

      const sidebar = harness.findPropElement(tree, (p) => typeof p.onSetConversationAlertMode === "function");
      expect(sidebar).not.toBeNull();
      (sidebar!.props.onSetConversationAlertMode as (cid: string, mode: string) => void)("c1", "mentions");

      expect(prefsCalls).toHaveLength(1);
      expect(prefsCalls[0]).toMatchObject({
        conversationAlertModes: { c1: "mentions" },
      });
      expect(harness.nestedStateUpdates).toEqual([]);
      expect(harness.prefsUpdatesInUpdater).toEqual([]);
    } finally {
      harness.cleanup();
    }
  });

  it("keeps mute refs consistent when handleToggleMutedConversation runs in the same tick after VaultInspector timed-mute clear", async () => {
    const prefsCalls: Array<Record<string, unknown> | undefined> = [];
    const harness = await mountAppHarness({
      invokeImpl: (cmd, args) => {
        if (cmd === "auth_restore_session") return baseUnlockedRestore;
        if (cmd === "preferences_get") return basePrefs;
        if (cmd === "preferences_update") {
          prefsCalls.push(args);
          return basePrefs;
        }
        if (cmd === "contact_list") return [];
        if (cmd === "contact_list_requests") return { incoming: [], outgoing: [], blocked: [] };
        if (cmd === "conversation_list") return [sampleConv];
        if (cmd === "message_load_initial") return { messages: [], pinned_messages: [] };
        if (cmd === "phone_drop_status") return { paired: false, channel_id: null, drop_base_url: null, created_at: null };
        if (cmd === "bookmark_list") return [];
        if (cmd === "outbox_list") return [];
        if (cmd.includes("update")) return { phase: "idle", current_version: "1.0.1", latest_version: null, release_notes: null, published_at: null, progress_percent: null, downloaded_bytes: null, total_bytes: null, error_code: null, error_message: null };
        return null;
      },
    });
    try {
      harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      let tree = harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      tree = harness.render();

      const sidebar = harness.findPropElement(
        tree,
        (p) => typeof p.onSelectConversation === "function" && typeof p.onToggleMuted === "function"
      );
      expect(sidebar).not.toBeNull();
      (sidebar!.props.onSelectConversation as (cid: string) => void)("c1");
      tree = harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      tree = harness.render();

      const inspector = harness.findPropElement(
        tree,
        (p) => typeof p.onSetTimedMute === "function" && typeof p.onChangeAlertMode === "function"
      );
      const liveSidebar = harness.findPropElement(
        tree,
        (p) => typeof p.onSelectConversation === "function" && typeof p.onToggleMuted === "function"
      );
      expect(inspector).not.toBeNull();
      expect(liveSidebar).not.toBeNull();

      // Same-tick clear followed by toggle must see the cleared mute state immediately.
      (inspector!.props.onSetTimedMute as (hours: number | null) => void)(null);
      (liveSidebar!.props.onToggleMuted as (cid: string) => void)("c1");

      expect(prefsCalls).toHaveLength(2);
      expect(prefsCalls[0]).toMatchObject({
        timedMutes: {},
        conversationAlertModes: { c1: "mentions" },
        mutedConversationIds: [],
      });
      expect(prefsCalls[1]).toMatchObject({
        conversationAlertModes: { c1: "muted" },
        mutedConversationIds: ["c1"],
      });
    } finally {
      harness.cleanup();
    }
  });

  it("presence_and_typing_store_updates_only_matching_subscribers", async () => {
    const { createPresenceAndTypingStore } = await import("../hooks/usePresenceAndTypingStore");
    const store = createPresenceAndTypingStore();

    const convASpy = vi.fn();
    const convBSpy = vi.fn();
    const presenceSpy = vi.fn();
    const onlineSpy = vi.fn();
    const lastActiveSpy = vi.fn();

    const unsubA = store.subscribeTypingForConversation("convA", convASpy);
    const unsubB = store.subscribeTypingForConversation("convB", convBSpy);
    const unsubPresence = store.subscribePresenceByUser(presenceSpy);
    const unsubOnline = store.subscribeOnlineUserIds(onlineSpy);
    const unsubLastActive = store.subscribeLastActiveByUser(lastActiveSpy);

    try {
      store.setTypingForConversation("convA", [{ user_id: "u2", display_name: "Bob" }]);
      expect(convASpy).toHaveBeenCalledTimes(1);
      expect(convBSpy).toHaveBeenCalledTimes(0);
      expect(presenceSpy).toHaveBeenCalledTimes(0);
      expect(onlineSpy).toHaveBeenCalledTimes(0);
      expect(lastActiveSpy).toHaveBeenCalledTimes(0);
      expect(store.getTypingForConversation("convA")).toEqual([
        { user_id: "u2", display_name: "Bob" },
      ]);
      expect(store.getTypingForConversation("convB")).toEqual([]);

      store.setPresenceSnapshot(["u2"], {
        u2: { availability: "available", status_note: "focus" },
      });
      store.setLastActiveSnapshot({ u2: "2026-12-22T12:00:00.000Z" });
      expect(presenceSpy).toHaveBeenCalledTimes(1);
      expect(onlineSpy).toHaveBeenCalledTimes(1);
      expect(lastActiveSpy).toHaveBeenCalledTimes(1);
      expect(convASpy).toHaveBeenCalledTimes(1);
      expect(convBSpy).toHaveBeenCalledTimes(0);

      // Identical snapshot is a no-op (does not re-notify listeners).
      store.setTypingForConversation("convA", [{ user_id: "u2", display_name: "Bob" }]);
      store.setPresenceSnapshot(["u2"], {
        u2: { availability: "available", status_note: "focus" },
      });
      store.setLastActiveSnapshot({ u2: "2026-12-22T12:00:00.000Z" });
      expect(convASpy).toHaveBeenCalledTimes(1);
      expect(presenceSpy).toHaveBeenCalledTimes(1);
      expect(onlineSpy).toHaveBeenCalledTimes(1);
      expect(lastActiveSpy).toHaveBeenCalledTimes(1);

      store.resetPresenceAndTyping();
      expect(store.getTypingForConversation("convA")).toEqual([]);
      expect(store.getTypingForConversation("convB")).toEqual([]);
      expect(store.getOnlineUserIds()).toEqual([]);
      expect(store.getPresenceByUser()).toEqual({});
      expect(store.getLastActiveByUser()).toEqual({});
      expect(convASpy).toHaveBeenCalledTimes(2);
      expect(convBSpy).toHaveBeenCalledTimes(0);
      expect(presenceSpy).toHaveBeenCalledTimes(2);
      expect(onlineSpy).toHaveBeenCalledTimes(2);
      expect(lastActiveSpy).toHaveBeenCalledTimes(2);
    } finally {
      unsubA();
      unsubB();
      unsubPresence();
      unsubOnline();
      unsubLastActive();
    }
  });

  it("reconciles stale lastActiveByUser on refresh and presence updates while preserving explicit null privacy overrides", async () => {
    const {
      createPresenceAndTypingStore,
      defaultPresenceAndTypingStore,
      resolveEffectiveLastActive,
    } = await import("../hooks/usePresenceAndTypingStore");
    const { ChatHeader } = await import("../components/chat/ChatHeader");

    const now = Date.now();
    const t1 = new Date(now - 30 * 60_000).toISOString();
    const t2 = new Date(now - 5 * 60_000).toISOString();
    const t3 = new Date(now - 1 * 60_000).toISOString();

    const store = createPresenceAndTypingStore();
    const lastActiveSpy = vi.fn();
    const unsub = store.subscribeLastActiveByUser(lastActiveSpy);

    try {
      // 1. Stale T1 in lastActiveByUser must not shadow newer T2 from presence_by_user or member/contact.
      store.setLastActiveSnapshot({ u2: t1 });
      expect(lastActiveSpy).toHaveBeenCalledTimes(1);
      expect(resolveEffectiveLastActive("u2", store.getLastActiveByUser(), t2, t1)).toBe(t2);
      expect(resolveEffectiveLastActive("u2", store.getLastActiveByUser(), undefined, t2)).toBe(t2);

      // 2. Refresh delivering equal/newer T2 evicts stale T1 entry so future server refreshes are never shadowed.
      store.reconcileLastActiveSnapshot({ u2: t2 });
      expect(store.getLastActiveByUser()).toEqual({});
      expect(lastActiveSpy).toHaveBeenCalledTimes(2);
      expect(resolveEffectiveLastActive("u2", store.getLastActiveByUser(), undefined, t2)).toBe(t2);

      // 3. Stale in-flight refresh (T1) must not clobber newer realtime T2.
      store.setLastActiveSnapshot({ u2: t2 });
      expect(lastActiveSpy).toHaveBeenCalledTimes(3);
      store.reconcileLastActiveSnapshot({ u2: t1 });
      expect(store.getLastActiveByUser()).toEqual({ u2: t2 });
      expect(lastActiveSpy).toHaveBeenCalledTimes(3);

      // 4. Explicit null privacy override survives refresh reconciliation and shadows presence_by_user/member timestamps.
      store.setLastActiveSnapshot({ u2: null });
      expect(lastActiveSpy).toHaveBeenCalledTimes(4);
      store.reconcileLastActiveSnapshot({ u2: t2 });
      expect(store.getLastActiveByUser()).toEqual({ u2: null });
      expect(lastActiveSpy).toHaveBeenCalledTimes(4);
      expect(resolveEffectiveLastActive("u2", store.getLastActiveByUser(), t2, t2)).toBeNull();

      // 5. Explicit new timestamp from last_active_by_user lifts the null privacy override.
      store.setLastActiveSnapshot({ u2: t3 });
      expect(store.getLastActiveByUser()).toEqual({ u2: t3 });
      expect(resolveEffectiveLastActive("u2", store.getLastActiveByUser(), t2, t2)).toBe(t3);

      // 5b. undefined keeps cached value; explicit offline null deletes non-null cached entry.
      store.reconcileLastActiveSnapshot({ u2: undefined });
      expect(store.getLastActiveByUser()).toEqual({ u2: t3 });
      store.reconcileLastActiveSnapshot({ u2: null });
      expect(store.getLastActiveByUser()).toEqual({});

      // 6. ChatHeader renders newer presence_by_user timestamp over stale T1, and hides timestamp on explicit null.
      const baseDm = {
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
            availability: "available" as const,
            status_note: null,
            is_host: false,
            joined_at: "",
          },
          {
            user_id: "u2",
            username: "bob",
            display_name: "Bob",
            avatar_url: null,
            is_online: false,
            availability: "offline" as const,
            status_note: null,
            last_active_at: t1,
            is_host: false,
            joined_at: "",
          },
        ],
        latest_preview: null,
        latest_timestamp: null,
        unread_count: 0,
        is_self: false,
        unread_attention_message_ids: [],
        updated_at: "",
      };

      defaultPresenceAndTypingStore.setLastActiveSnapshot({ u2: t1 });
      const newerFromPresenceHtml = renderToStaticMarkup(
        <ChatHeader
          conversation={baseDm}
          currentUserId="me"
          onlineUserIds={new Set()}
          presenceByUser={{
            u2: { availability: "offline", status_note: null, last_active_at: t2 },
          }}
          inspectorOpen={false}
          pinnedCount={0}
          searchOpen={false}
          onToggleInspector={() => {}}
          onToggleSearch={() => {}}
          onOpenGroupDrawer={() => {}}
        />
      );
      expect(newerFromPresenceHtml).toContain("Active 5m ago");
      expect(newerFromPresenceHtml).not.toContain("Active 30m ago");

      defaultPresenceAndTypingStore.setLastActiveSnapshot({ u2: null });
      const privacyHiddenHtml = renderToStaticMarkup(
        <ChatHeader
          conversation={{
            ...baseDm,
            members: [
              baseDm.members[0],
              { ...baseDm.members[1], last_active_at: t2 },
            ],
          }}
          currentUserId="me"
          onlineUserIds={new Set()}
          presenceByUser={{
            u2: { availability: "offline", status_note: null, last_active_at: t2 },
          }}
          inspectorOpen={false}
          pinnedCount={0}
          searchOpen={false}
          onToggleInspector={() => {}}
          onToggleSearch={() => {}}
          onOpenGroupDrawer={() => {}}
        />
      );
      expect(privacyHiddenHtml).toContain("Offline");
      expect(privacyHiddenHtml).not.toContain("Active 5m ago");
    } finally {
      unsub();
      defaultPresenceAndTypingStore.resetPresenceAndTyping();
    }

    // 7. End-to-end App refreshContactsAndConversations reconciles stale T1 -> T2, clears on offline null, keeps on online null, and preserves explicit null.
    let currentContactLastActive: string | null = t1;
    let currentContactOnline = false;
    const harness = await mountAppHarness({
      invokeImpl: (cmd) => {
        if (cmd === "auth_restore_session") return baseUnlockedRestore;
        if (cmd === "preferences_get") return basePrefs;
        if (cmd === "contact_list") {
          return [
            {
              id: "u2",
              username: "bob",
              display_name: "Bob",
              avatar_url: null,
              is_online: currentContactOnline,
              availability: currentContactOnline ? "available" : "offline",
              status_note: null,
              last_active_at: currentContactLastActive,
            },
          ];
        }
        if (cmd === "contact_list_requests") return { incoming: [], outgoing: [], blocked: [] };
        if (cmd === "conversation_list") return [sampleConv];
        if (cmd === "phone_drop_status") return { paired: false, channel_id: null, drop_base_url: null, created_at: null };
        if (cmd === "bookmark_list") return [];
        if (cmd === "outbox_list") return [];
        if (cmd.includes("update")) return { phase: "idle", current_version: "1.0.1", latest_version: null, release_notes: null, published_at: null, progress_percent: null, downloaded_bytes: null, total_bytes: null, error_code: null, error_message: null };
        return null;
      },
    });
    const { defaultPresenceAndTypingStore: appStore } = await import(
      "../hooks/usePresenceAndTypingStore"
    );
    try {
      harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      harness.render();
      harness.flushEffects();
      await new Promise((r) => setTimeout(r, 10));

      const presenceListeners = harness.eventListeners.get("realtime:presence_changed") ?? [];
      const contactAddedListeners = harness.eventListeners.get("realtime:contact_added") ?? [];
      expect(presenceListeners.length).toBeGreaterThan(0);
      expect(contactAddedListeners.length).toBeGreaterThan(0);

      presenceListeners.forEach((cb) =>
        cb({
          payload: {
            online_user_ids: [],
            presence_by_user: {},
            last_active_by_user: { u2: t1 },
          },
        })
      );
      expect(appStore.getLastActiveByUser()).toEqual({ u2: t1 });

      currentContactLastActive = t2;
      contactAddedListeners.forEach((cb) => cb({ payload: {} }));
      await new Promise((r) => setTimeout(r, 10));
      expect(appStore.getLastActiveByUser()).toEqual({});

      presenceListeners.forEach((cb) =>
        cb({
          payload: {
            online_user_ids: [],
            presence_by_user: {},
            last_active_by_user: { u2: null },
          },
        })
      );
      expect(appStore.getLastActiveByUser()).toEqual({ u2: null });

      currentContactLastActive = t3;
      contactAddedListeners.forEach((cb) => cb({ payload: {} }));
      await new Promise((r) => setTimeout(r, 10));
      expect(appStore.getLastActiveByUser()).toEqual({ u2: null });

      // Online peer returning last_active_at: null must not clear a cached non-null entry.
      presenceListeners.forEach((cb) =>
        cb({
          payload: {
            online_user_ids: ["u2"],
            presence_by_user: {},
            last_active_by_user: { u2: t1 },
          },
        })
      );
      expect(appStore.getLastActiveByUser()).toEqual({ u2: t1 });
      currentContactOnline = true;
      currentContactLastActive = null;
      contactAddedListeners.forEach((cb) => cb({ payload: {} }));
      await new Promise((r) => setTimeout(r, 10));
      expect(appStore.getLastActiveByUser()).toEqual({ u2: t1 });

      // Offline peer returning last_active_at: null must clear the cached non-null entry.
      currentContactOnline = false;
      currentContactLastActive = null;
      contactAddedListeners.forEach((cb) => cb({ payload: {} }));
      await new Promise((r) => setTimeout(r, 10));
      expect(appStore.getLastActiveByUser()).toEqual({});
    } finally {
      appStore.resetPresenceAndTyping();
      harness.cleanup();
    }
  });
});
