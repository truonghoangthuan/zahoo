import { describe, expect, it } from "vitest";
import {
  ConversationViewCache,
  MAX_CACHED_CONVERSATIONS,
  createConversationSwitchTracker,
  createPrewarmController,
} from "./useConversationMessages";
import type { MessageDto, PinnedMessageDto } from "../lib/types";

function makeMessage(id: string, conversationId = "c1", overrides: Partial<MessageDto> = {}): MessageDto {
  return {
    id,
    conversation_id: conversationId,
    sender_id: "u1",
    sender_username: "alice",
    sender_display_name: "Alice",
    sender_avatar_url: null,
    epoch: 1,
    status: "verified",
    text: `Msg ${id}`,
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
    reactions: [],
    poll: null,
    ...overrides,
  };
}

function makePin(message: MessageDto): PinnedMessageDto {
  return {
    conversation_id: message.conversation_id,
    message_id: message.id,
    pinned_by_id: "u1",
    pinned_by_display_name: "Alice",
    pinned_at: "2026-12-01T10:01:00.000Z",
    message,
  };
}

describe("ConversationViewCache & rapid switch state machine", () => {
  it("enforces bounded 15-conversation LRU eviction and caps stored history to latest 50 messages", () => {
    const cache = new ConversationViewCache();
    expect(MAX_CACHED_CONVERSATIONS).toBe(15);

    const sixty = Array.from({ length: 60 }, (_, idx) => makeMessage(`m-${idx}`, "c0"));
    cache.set("c0", {
      messages: sixty,
      pinnedMessages: [],
      hasMoreHistory: true,
      syncedAt: 1,
    });

    const first = cache.get("c0");
    expect(first?.messages).toHaveLength(50);
    expect(first?.messages[0]?.id).toBe("m-10");

    for (let i = 1; i <= 15; i += 1) {
      cache.set(`c${i}`, {
        messages: [makeMessage(`m-${i}`, `c${i}`)],
        pinnedMessages: [],
        hasMoreHistory: false,
        syncedAt: i,
      });
    }

    // c0 was touched before c1..c15 pushed it out (total 16 inserts -> c0 evicted? wait: c0 was accessed by get, then 15 more inserted = 16 total, so c0 is LRU and evicted).
    expect(cache.size()).toBe(15);
    expect(cache.get("c0")).toBeUndefined();
    expect(cache.get("c15")?.messages[0]?.id).toBe("m-15");
  });

  it("synchronously wipes on lock/sign-out, evicts single conversations, and degrades expired reply targets", () => {
    const cache = new ConversationViewCache();
    const expiredParent = makeMessage("m-exp", "c1", { text: "Secret parent" });
    const childReply = makeMessage("m-child", "c1", {
      text: "Child reply",
      reply_to: {
        message_id: "m-exp",
        sender_id: "u1",
        sender_display_name: "Alice",
        status: "verified",
        text: "Secret parent",
        quoted_text: "Secret",
        has_attachment: true,
        attachment_mime: "image/png",
        attachment_is_spoiler: true,
        is_edited: false,
      },
    });

    cache.set("c1", {
      messages: [expiredParent, childReply],
      pinnedMessages: [makePin(expiredParent)],
      hasMoreHistory: false,
      syncedAt: 100,
    });
    cache.set("c2", {
      messages: [makeMessage("m-other", "c2")],
      pinnedMessages: [],
      hasMoreHistory: false,
      syncedAt: 100,
    });

    cache.evictExpired("c1", ["m-exp"]);
    const c1AfterExpiry = cache.get("c1");
    expect(c1AfterExpiry?.messages.map((m) => m.id)).toEqual(["m-child"]);
    expect(c1AfterExpiry?.pinnedMessages).toHaveLength(0);
    expect(c1AfterExpiry?.messages[0]?.reply_to).toMatchObject({
      message_id: "m-exp",
      status: "expired",
      text: null,
      quoted_text: null,
      has_attachment: false,
      attachment_mime: null,
      attachment_is_spoiler: false,
    });

    cache.evict("c2");
    expect(cache.get("c2")).toBeUndefined();
    expect(cache.size()).toBe(1);

    cache.clear();
    expect(cache.size()).toBe(0);
  });

  it("clears stale chat synchronously on unvisited switch, hydrates cached chats instantly, and discards superseded A->B->C loads", () => {
    const cache = new ConversationViewCache();
    const msgA = makeMessage("a1", "A");
    cache.set("A", {
      messages: [msgA],
      pinnedMessages: [makePin(msgA)],
      hasMoreHistory: false,
      syncedAt: 1,
    });

    const tracker = createConversationSwitchTracker(cache);

    // Hit A: instant cached slice with loading=false and empty liveMessageIds.
    const hitA = tracker.beginSwitch("A");
    expect(hitA.cacheHit).toBe(true);
    expect(hitA.loading).toBe(false);
    expect(hitA.messages.map((m) => m.id)).toEqual(["a1"]);
    expect(hitA.pinnedMessages).toHaveLength(1);

    // Unvisited B: synchronous clear (zero flash of A) + loading=true.
    const missB = tracker.beginSwitch("B");
    expect(missB.cacheHit).toBe(false);
    expect(missB.loading).toBe(true);
    expect(missB.messages).toEqual([]);
    expect(missB.pinnedMessages).toEqual([]);

    // Rapid switch to C supersedes B's in-flight load sequence.
    const missC = tracker.beginSwitch("C");
    expect(tracker.isCurrent(missB.seq)).toBe(false);
    expect(tracker.isCurrent(missC.seq)).toBe(true);
  });

  it("enforces single-flight prewarming and discards in-flight results after lock/logout epoch invalidation", async () => {
    const cache = new ConversationViewCache();
    let resolveFirst!: (val: { messages: MessageDto[]; pinned_messages: PinnedMessageDto[] }) => void;
    let loadCalls = 0;
    const controller = createPrewarmController(cache, () => {
      loadCalls += 1;
      return new Promise((resolve) => {
        resolveFirst = resolve;
      });
    });

    const p1 = controller.prewarm("c1", () => true);
    const p2 = controller.prewarm("c2", () => true);
    expect(loadCalls).toBe(1);
    expect(controller.getInFlightId()).toBe("c1");
    expect(await p2).toBe(false);

    // Lock / sign-out invalidates cacheEpoch before c1 resolves.
    controller.invalidateAll();
    expect(controller.getEpoch()).toBe(1);
    resolveFirst({ messages: [makeMessage("m1", "c1")], pinned_messages: [] });
    expect(await p1).toBe(false);
    expect(cache.peek("c1")).toBeUndefined();
    expect(controller.getInFlightId()).toBeNull();

    // Subsequent prewarm while unlocked succeeds and populates cache.
    const p3 = controller.prewarm("c3", () => true);
    resolveFirst({ messages: [makeMessage("m3", "c3")], pinned_messages: [] });
    expect(await p3).toBe(true);
    expect(cache.peek("c3")?.messages[0]?.id).toBe("m3");
  });

  it("recovers from malformed empty outbox:updated payloads and evicts deleted messages when conversation_id is null", async () => {
    const { vi } = await import("vitest");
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
      };
    });

    try {
      const { tauriClient } = await import("../lib/tauri-client");
      const msg1 = makeMessage("m-del-1", "c1");
      const msg2 = makeMessage("m-keep-2", "c1");
      const fallbackItem = {
        client_id: "ob-recovered",
        conversation_id: "c1",
        text: "queued",
        attachment_file_name: null,
        attachment_mime_type: null,
        attachment_kind: null,
        reply_to_message_id: null,
        status: "queued" as const,
        error_message: null,
        created_at: "2026-12-01T10:00:00Z",
      };

      const loadSpy = vi.spyOn(tauriClient, "messageLoadInitial").mockResolvedValue({
        messages: [msg1, msg2],
        pinned_messages: [],
      });
      const seenSpy = vi.spyOn(tauriClient, "messageMarkSeen").mockResolvedValue(undefined);
      let outboxCalls = 0;
      const outboxSpy = vi.spyOn(tauriClient, "outboxList").mockImplementation(async () => {
        outboxCalls += 1;
        return outboxCalls === 1 ? [] : [fallbackItem];
      });
      let outboxCb: ((payload: unknown) => void) | undefined;
      const onOutboxSpy = vi.spyOn(tauriClient, "onOutboxUpdated").mockImplementation(async (cb) => {
        outboxCb = cb as (payload: unknown) => void;
        return () => {};
      });
      const deliveredSpy = vi.spyOn(tauriClient, "onOutboxDelivered").mockResolvedValue(() => {});
      let deletedCb: ((payload: { message_id: string; conversation_id?: string | null }) => void) | undefined;
      const deletedSpy = vi.spyOn(tauriClient, "onMessageDeleted").mockImplementation(async (cb) => {
        deletedCb = cb as typeof deletedCb;
        return () => {};
      });

      const { useConversationMessages: useMountedMessages } = await import("./useConversationMessages");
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
      const render = () => {
        cursor = 0;
        return useMountedMessages({
          user: {
            id: "u1",
            username: "alice",
            display_name: "Alice",
            avatar_url: null,
            identity_fingerprint: "fp",
          },
          selectedConversationId: "c1",
          conversationsRef: { current: [] },
          onResetConversationUi: () => {},
          onMessageCommitted: () => {},
          onClearConversationUnread: () => {},
          onRestoreDraft: () => {},
        });
      };

      let hook = render();
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));

      hook = render();
      expect(hook.messages.map((m) => m.id)).toEqual(["m-del-1", "m-keep-2"]);
      expect(outboxCb).toBeTypeOf("function");
      expect(deletedCb).toBeTypeOf("function");

      // Malformed empty payload triggers outboxList() re-sync rather than crashing.
      outboxCb!({});
      await new Promise((r) => setTimeout(r, 0));
      hook = render();
      expect(outboxSpy).toHaveBeenCalledTimes(2);
      expect(hook.messages.some((m) => m.id === "ob-recovered")).toBe(true);

      // Null-conversation deletion sweeps both active message list and ConversationViewCache.
      deletedCb!({ conversation_id: null, message_id: "m-del-1" });
      hook = render();
      expect(hook.messages.map((m) => m.id)).toEqual(["m-keep-2", "ob-recovered"]);

      loadSpy.mockRestore();
      seenSpy.mockRestore();
      outboxSpy.mockRestore();
      onOutboxSpy.mockRestore();
      deliveredSpy.mockRestore();
      deletedSpy.mockRestore();
    } finally {
      effects.forEach((e) => e?.cleanup?.());
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("ignores stale handleLoadEarlierMessages response after conversation switch", async () => {
    const { vi } = await import("vitest");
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
      };
    });

    try {
      const { tauriClient } = await import("../lib/tauri-client");
      const msgA = makeMessage("a-new", "A", { created_at: "2026-12-01T10:05:00.000Z" });
      const olderA = makeMessage("a-old", "A", { created_at: "2026-12-01T09:00:00.000Z" });
      const msgB = makeMessage("b-1", "B", { created_at: "2026-12-01T10:10:00.000Z" });

      let resolveOlderA!: (val: MessageDto[]) => void;
      const loadSpy = vi.spyOn(tauriClient, "messageLoadInitial").mockImplementation(async (cid) => ({
        messages: cid === "A" ? [msgA] : [msgB],
        pinned_messages: [],
      }));
      const listSpy = vi.spyOn(tauriClient, "messageList").mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveOlderA = resolve;
          })
      );
      const seenSpy = vi.spyOn(tauriClient, "messageMarkSeen").mockResolvedValue(undefined);
      const outboxSpy = vi.spyOn(tauriClient, "outboxList").mockResolvedValue([]);
      const onOutboxSpy = vi.spyOn(tauriClient, "onOutboxUpdated").mockResolvedValue(() => {});
      const deliveredSpy = vi.spyOn(tauriClient, "onOutboxDelivered").mockResolvedValue(() => {});
      const deletedSpy = vi.spyOn(tauriClient, "onMessageDeleted").mockResolvedValue(() => {});
      const activeConvSpy = vi.spyOn(tauriClient, "realtimeSetActiveConversation").mockResolvedValue(undefined);

      const { useConversationMessages: useMountedMessages } = await import("./useConversationMessages");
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
      const render = (selectedConversationId: string) => {
        cursor = 0;
        return useMountedMessages({
          user: {
            id: "u1",
            username: "alice",
            display_name: "Alice",
            avatar_url: null,
            identity_fingerprint: "fp",
          },
          selectedConversationId,
          conversationsRef: { current: [] },
          onResetConversationUi: () => {},
          onMessageCommitted: () => {},
          onClearConversationUnread: () => {},
          onRestoreDraft: () => {},
        });
      };

      let hook = render("A");
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      hook = render("A");
      expect(hook.messages.map((m) => m.id)).toEqual(["a-new"]);

      const loadEarlierPromise = hook.handleLoadEarlierMessages();
      expect(listSpy).toHaveBeenCalledWith("A", 50, msgA.created_at, msgA.id);

      hook = render("B");
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      hook = render("B");
      expect(hook.messages.map((m) => m.id)).toEqual(["b-1"]);

      resolveOlderA([olderA]);
      await loadEarlierPromise;
      hook = render("B");
      expect(hook.messages.map((m) => m.id)).toEqual(["b-1"]);
      expect(hook.hasMoreHistory).toBe(false);

      loadSpy.mockRestore();
      listSpy.mockRestore();
      seenSpy.mockRestore();
      outboxSpy.mockRestore();
      onOutboxSpy.mockRestore();
      deliveredSpy.mockRestore();
      deletedSpy.mockRestore();
      activeConvSpy.mockRestore();
    } finally {
      effects.forEach((e) => e?.cleanup?.());
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("ignores stale pin refresh and edit response after conversation switch", async () => {
    const { vi } = await import("vitest");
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
      };
    });

    try {
      const { tauriClient } = await import("../lib/tauri-client");
      const msgA = makeMessage("a-1", "A");
      const msgAEdited = { ...msgA, text: "Edited A", is_edited: true };
      const msgAPinned = { ...msgA, is_pinned: true };
      const msgB = makeMessage("b-1", "B", { is_pinned: true });

      let resolveEditA!: (val: MessageDto) => void;
      let resolvePinsA!: (val: PinnedMessageDto[]) => void;

      const loadSpy = vi.spyOn(tauriClient, "messageLoadInitial").mockImplementation(async (cid) => ({
        messages: cid === "A" ? [msgA] : [msgB],
        pinned_messages: cid === "A" ? [] : [makePin(msgB)],
      }));
      const editSpy = vi.spyOn(tauriClient, "messageEdit").mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveEditA = resolve;
          })
      );
      const pinSpy = vi.spyOn(tauriClient, "messagePin").mockResolvedValue(makePin(msgAPinned));
      const listPinsSpy = vi.spyOn(tauriClient, "messageListPinned").mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePinsA = resolve;
          })
      );
      const seenSpy = vi.spyOn(tauriClient, "messageMarkSeen").mockResolvedValue(undefined);
      const outboxSpy = vi.spyOn(tauriClient, "outboxList").mockResolvedValue([]);
      const onOutboxSpy = vi.spyOn(tauriClient, "onOutboxUpdated").mockResolvedValue(() => {});
      const deliveredSpy = vi.spyOn(tauriClient, "onOutboxDelivered").mockResolvedValue(() => {});
      const deletedSpy = vi.spyOn(tauriClient, "onMessageDeleted").mockResolvedValue(() => {});
      const activeConvSpy = vi.spyOn(tauriClient, "realtimeSetActiveConversation").mockResolvedValue(undefined);

      const { useConversationMessages: useMountedMessages } = await import("./useConversationMessages");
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
      const render = (selectedConversationId: string) => {
        cursor = 0;
        return useMountedMessages({
          user: {
            id: "u1",
            username: "alice",
            display_name: "Alice",
            avatar_url: null,
            identity_fingerprint: "fp",
          },
          selectedConversationId,
          conversationsRef: { current: [] },
          onResetConversationUi: () => {},
          onMessageCommitted: () => {},
          onClearConversationUnread: () => {},
          onRestoreDraft: () => {},
        });
      };

      let hook = render("A");
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      hook = render("A");

      const editPromise = hook.handleEditMessage("a-1", "Edited A");
      const pinPromise = hook.handleTogglePinMessage(msgA);
      await new Promise((r) => setTimeout(r, 0));

      hook = render("B");
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      hook = render("B");
      expect(hook.messages.map((m) => m.id)).toEqual(["b-1"]);
      expect(hook.pinnedMessages.map((p) => p.message_id)).toEqual(["b-1"]);

      resolveEditA(msgAEdited);
      resolvePinsA([makePin(msgAPinned)]);
      await Promise.all([editPromise, pinPromise]);

      hook = render("B");
      expect(hook.messages.map((m) => m.id)).toEqual(["b-1"]);
      expect(hook.pinnedMessages.map((p) => p.message_id)).toEqual(["b-1"]);

      loadSpy.mockRestore();
      editSpy.mockRestore();
      pinSpy.mockRestore();
      listPinsSpy.mockRestore();
      seenSpy.mockRestore();
      outboxSpy.mockRestore();
      onOutboxSpy.mockRestore();
      deliveredSpy.mockRestore();
      deletedSpy.mockRestore();
      activeConvSpy.mockRestore();
    } finally {
      effects.forEach((e) => e?.cleanup?.());
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("discards in-flight handleLoadEarlierMessages when resetOnLogout runs in the same tick", async () => {
    const { vi } = await import("vitest");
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
      };
    });

    try {
      const { tauriClient } = await import("../lib/tauri-client");
      const msgA = makeMessage("a-new", "A", { created_at: "2026-12-01T10:05:00.000Z" });
      const olderA = makeMessage("a-old", "A", { created_at: "2026-12-01T09:00:00.000Z" });

      let resolveOlderA!: (val: MessageDto[]) => void;
      const loadSpy = vi.spyOn(tauriClient, "messageLoadInitial").mockResolvedValue({
        messages: [msgA],
        pinned_messages: [],
      });
      const listSpy = vi.spyOn(tauriClient, "messageList").mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveOlderA = resolve;
          })
      );
      const seenSpy = vi.spyOn(tauriClient, "messageMarkSeen").mockResolvedValue(undefined);
      const outboxSpy = vi.spyOn(tauriClient, "outboxList").mockResolvedValue([]);
      const onOutboxSpy = vi.spyOn(tauriClient, "onOutboxUpdated").mockResolvedValue(() => {});
      const deliveredSpy = vi.spyOn(tauriClient, "onOutboxDelivered").mockResolvedValue(() => {});
      const deletedSpy = vi.spyOn(tauriClient, "onMessageDeleted").mockResolvedValue(() => {});
      const activeConvSpy = vi.spyOn(tauriClient, "realtimeSetActiveConversation").mockResolvedValue(undefined);

      const { useConversationMessages: useMountedMessages } = await import("./useConversationMessages");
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
      const render = (selectedConversationId: string | null) => {
        cursor = 0;
        return useMountedMessages({
          user: {
            id: "u1",
            username: "alice",
            display_name: "Alice",
            avatar_url: null,
            identity_fingerprint: "fp",
          },
          selectedConversationId,
          conversationsRef: { current: [] },
          onResetConversationUi: () => {},
          onMessageCommitted: () => {},
          onClearConversationUnread: () => {},
          onRestoreDraft: () => {},
        });
      };

      let hook = render("A");
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      hook = render("A");
      expect(hook.messages.map((m) => m.id)).toEqual(["a-new"]);

      const loadEarlierPromise = hook.handleLoadEarlierMessages();
      // Simulate lock/logout purge before React re-renders with selectedConversationId = null.
      hook.resetOnLogout();
      resolveOlderA([olderA]);
      await loadEarlierPromise;

      hook = render(null);
      expect(hook.messages).toEqual([]);

      loadSpy.mockRestore();
      listSpy.mockRestore();
      seenSpy.mockRestore();
      outboxSpy.mockRestore();
      onOutboxSpy.mockRestore();
      deliveredSpy.mockRestore();
      deletedSpy.mockRestore();
      activeConvSpy.mockRestore();
    } finally {
      effects.forEach((e) => e?.cleanup?.());
      vi.doUnmock("react");
      vi.resetModules();
    }
  });
});
