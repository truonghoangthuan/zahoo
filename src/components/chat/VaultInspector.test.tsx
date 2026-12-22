import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { VaultInspector } from "./VaultInspector";
import type { ConversationDto, MessageDto } from "../../lib/types";

const baseConv: ConversationDto = {
  id: "c1",
  is_group: true,
  name: "Vault Team",
  host_id: "u1",
  current_epoch: 2,
  needs_rekey: false,
  channel_fingerprint: "AA11 • BB22",
  members: [],
  latest_preview: null,
  latest_timestamp: null,
  unread_count: 0,
  is_self: false,
  unread_attention_message_ids: [],
  updated_at: "2026-11-26T10:00:00Z",
};

function makeMediaMsg(idx: number): MessageDto {
  return {
    id: `m-${idx}`,
    conversation_id: "c1",
    sender_id: "u1",
    sender_username: "alice",
    sender_display_name: "Alice",
    sender_avatar_url: null,
    epoch: 1,
    status: "verified",
    text: null,
    attachment: {
      mime_type: "image/png",
      file_name: `img-${idx}.png`,
      size_bytes: 100,
      kind: "image",
      is_executable: false,
      media_url: `privatetalk-media://localhost/c1/m-${idx}`,
    },
    reply_to: null,
    is_forwarded: false,
    is_pinned: false,
    pinned_at: null,
    pinned_by_display_name: null,
    is_edited: false,
    edited_at: null,
    is_removed: false,
    removed_at: null,
    created_at: "2026-11-26T10:00:00Z",
    seen_by: [],
    reactions: [],
    poll: null,
  };
}

describe("VaultInspector", () => {
  it("shows Show all toggle when more than 12 verified media attachments exist", () => {
    const messages = Array.from({ length: 15 }, (_, i) => makeMediaMsg(i));
    const html = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={baseConv}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={messages}
        pinnedMessages={[]}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(html).toContain("Shared Media (15)");
    expect(html).toContain("Show all (15)");
  });

  it("displays pending key rotation indicator when group needs_rekey is true", () => {
    const html = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={{ ...baseConv, needs_rekey: true }}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[]}
        pinnedMessages={[]}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(html).toContain("Pending key rotation (rotates automatically on next message).");
  });

  it("renders Media, Files, and Links tabs and excludes removed or unverified entries", () => {
    const fileMsg: MessageDto = {
      ...makeMediaMsg(1),
      id: "file-1",
      attachment: {
        mime_type: "application/pdf",
        file_name: "report.pdf",
        size_bytes: 2048,
        kind: "file",
        is_executable: false,
        media_url: null,
      },
    };
    const removedLinkMsg: MessageDto = {
      ...makeMediaMsg(2),
      id: "rem-1",
      attachment: null,
      text: "https://removed.example.com",
      is_removed: true,
      status: "removed",
    };
    const activeLinkMsg: MessageDto = {
      ...makeMediaMsg(3),
      id: "link-1",
      attachment: null,
      text: "See https://bloop.example.com/docs",
    };

    const html = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={baseConv}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[makeMediaMsg(0), fileMsg, removedLinkMsg, activeLinkMsg]}
        pinnedMessages={[]}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(html).toContain("Media (1)");
    expect(html).toContain("Files (1)");
    expect(html).toContain("Links (1)");
    expect(html).not.toContain("https://removed.example.com");
  });

  it("renders group avatar and encrypted topic in VaultInspector", () => {
    const groupConv = {
      ...baseConv,
      is_group: true,
      name: "Core Team",
      avatar_url: "http://privatetalk-media.localhost/avatar/groups/c1/a.png",
      topic: "Design review at 4pm",
    };
    const html = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={groupConv}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[]}
        pinnedMessages={[]}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(html).toContain("http://privatetalk-media.localhost/avatar/groups/c1/a.png");
    expect(html).toContain("Design review at 4pm");
  });

  it("masks spoiler text before extracting shared links from live messages", () => {
    const spoilerLinkMsg: MessageDto = {
      ...makeMediaMsg(4),
      id: "spoiler-link-1",
      attachment: null,
      text: "Check ||https://hidden-secret.example/token|| and https://visible.example/docs",
    };

    const html = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={baseConv}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[spoilerLinkMsg]}
        pinnedMessages={[]}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(html).toContain("Links (1)");
    expect(html).not.toContain("https://hidden-secret.example/token");
  });

  it("gates disappearing timer editing to group host while allowing DM members", () => {
    const hostHtml = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={{ ...baseConv, is_group: true, host_id: "u1", disappearing_ttl_seconds: 3600 }}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[]}
        pinnedMessages={[]}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
        onSetDisappearingTimer={async () => {}}
      />
    );
    expect(hostHtml).toContain("Disappearing messages");
    expect(hostHtml).toContain("<select");

    const memberHtml = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={{ ...baseConv, is_group: true, host_id: "u99", disappearing_ttl_seconds: 86400 }}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[]}
        pinnedMessages={[]}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
        onSetDisappearingTimer={async () => {}}
      />
    );
    expect(memberHtml).toContain("24 hours");
    expect(memberHtml).toContain("Only the group host can change");
    expect(memberHtml).not.toContain('aria-label="Disappearing messages timer"');
  });

  it("renders live timeline spoiler media blurred with masked title in Shared Media grid", () => {
    const baseMedia = makeMediaMsg(9);
    const spoilerMsg: MessageDto = {
      ...baseMedia,
      id: "m-spoiler-live",
      attachment: {
        ...baseMedia.attachment!,
        file_name: "private-passport.png",
        is_spoiler: true,
      },
    };
    const html = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={baseConv}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[spoilerMsg]}
        pinnedMessages={[]}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(html).toContain("blur-2xl");
    expect(html).toContain("[Spoiler photo]");
    expect(html).not.toContain("private-passport.png");
  });

  it("computes sharedMediaRevision from only messages with attachments or links", async () => {
    const { computeSharedMediaRevision } = await import("./VaultInspector");
    const plainMsg: MessageDto = {
      ...makeMediaMsg(1),
      id: "plain-1",
      attachment: null,
      text: "Just plain text",
    };
    const mediaMsg = makeMediaMsg(2);
    const rev1 = computeSharedMediaRevision([mediaMsg]);
    const rev2 = computeSharedMediaRevision([mediaMsg, plainMsg]);
    expect(rev1).toBe(rev2);

    const linkMsg: MessageDto = {
      ...plainMsg,
      id: "link-1",
      text: "Visit https://example.com",
    };
    const rev3 = computeSharedMediaRevision([mediaMsg, plainMsg, linkMsg]);
    expect(rev3).not.toBe(rev2);
  });

  it("renders empty when closed, loads IPC shared items + leaderboard on open, and dispatches disappearing timer", async () => {
    const { vi } = await import("vitest");
    const closedHtml = renderToStaticMarkup(
      <VaultInspector
        open={false}
        conversation={baseConv}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[makeMediaMsg(1)]}
        pinnedMessages={[]}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(closedHtml).toBe("");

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
        useCallback: <T,>(fn: T) => fn,
        useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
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
        useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = cursor++;
          const prev = effects[idx];
          if (!prev || !sameDeps(prev.deps, deps)) effects[idx] = { ...prev, deps, fn };
        },
      };
    });

    const walk = (node: unknown, visit: (el: { type: unknown; props: Record<string, unknown> }) => void): void => {
      if (Array.isArray(node)) {
        node.forEach((child) => walk(child, visit));
        return;
      }
      if (!node || typeof node !== "object") return;
      const el = node as { type?: unknown; props?: Record<string, unknown> };
      if (el.props) {
        visit({ type: el.type, props: el.props });
        walk(el.props.children, visit);
      }
    };

    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    try {
      const { tauriClient } = await import("../../lib/tauri-client");
      const leaderboardSpy = vi.spyOn(tauriClient, "conversationLeaderboard").mockResolvedValue({
        conversation_id: "c1",
        total_messages: 4,
        entries: [
          {
            rank: 1,
            user_id: "u1",
            username: "alice",
            display_name: "Alice",
            avatar_url: null,
            message_count: 4,
          },
        ],
      });
      const sharedSpy = vi.spyOn(tauriClient, "conversationListSharedItems").mockResolvedValue({
        conversation_id: "c1",
        media: [],
        files: [],
        links: [],
      });
      const onSetDisappearingTimer = vi.fn(async () => {});
      const { VaultInspector: MountedInspector } = await import("./VaultInspector");
      const InspectorFn = MountedInspector as unknown as (props: Record<string, unknown>) => unknown;

      const render = () => {
        cursor = 0;
        return InspectorFn({
          open: true,
          conversation: baseConv,
          currentUserId: "u1",
          onlineUserIds: new Set(["u1"]),
          messages: [makeMediaMsg(1)],
          pinnedMessages: [],
          onClose: () => {},
          onJumpToMessage: () => {},
          onUnpinMessage: async () => {},
          onOpenGroupDrawer: () => {},
          onSetDisappearingTimer,
        });
      };

      let tree = render();
      for (const eff of effects) {
        if (eff?.fn) {
          const fn = eff.fn;
          eff.fn = undefined;
          eff.cleanup = fn() || undefined;
        }
      }
      await new Promise((r) => setTimeout(r, 0));

      expect(leaderboardSpy).toHaveBeenCalledWith("c1");
      expect(sharedSpy).toHaveBeenCalledWith("c1");

      tree = render();
      let timerSelectOnChange: ((e: { target: { value: string } }) => Promise<void>) | undefined;
      walk(tree, (el) => {
        if (el.type === "select" && el.props["aria-label"] === "Disappearing messages timer") {
          timerSelectOnChange = el.props.onChange as (e: { target: { value: string } }) => Promise<void>;
        }
      });
      expect(timerSelectOnChange).toBeTypeOf("function");
      await timerSelectOnChange!({ target: { value: "3600" } });
      expect(onSetDisappearingTimer).toHaveBeenCalledWith(3600);

      leaderboardSpy.mockRestore();
      sharedSpy.mockRestore();
    } finally {
      effects.forEach((e) => e?.cleanup?.());
      (globalThis as Record<string, unknown>).window = prevWindow;
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("renders Chat background Set/Change/Reset controls for direct, group, and Saved Notes conversations", () => {
    const unsetSelfHtml = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={{ ...baseConv, is_group: false, is_self: true, background_url: null }}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[]}
        pinnedMessages={[]}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
        onSetBackground={async () => {}}
      />
    );
    expect(unsetSelfHtml).toContain("Chat background");
    expect(unsetSelfHtml).toContain("Set background");
    expect(unsetSelfHtml).not.toContain(">Reset<");

    const setDmHtml = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={{
          ...baseConv,
          is_group: false,
          is_self: false,
          background_url: "privatetalk-media://localhost/bg/c1/b1",
        }}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[]}
        pinnedMessages={[]}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
        onSetBackground={async () => {}}
      />
    );
    expect(setDmHtml).toContain("Change background");
    expect(setDmHtml).toContain("Reset");
    expect(setDmHtml).toContain("privatetalk-media://localhost/bg/c1/b1");
  });

  it("renders Leaderboard ranked rows, 0-message member, local nickname, and empty/error states", () => {
    const lbHtml = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={baseConv}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[]}
        pinnedMessages={[]}
        contactNicknames={{ u2: "Bobby Nick" }}
        initialLeaderboard={{
          conversation_id: "c1",
          total_messages: 5,
          entries: [
            {
              rank: 1,
              user_id: "u1",
              username: "alice",
              display_name: "Alice",
              avatar_url: null,
              message_count: 5,
            },
            {
              rank: 2,
              user_id: "u2",
              username: "bob",
              display_name: "Bob",
              avatar_url: null,
              message_count: 0,
            },
          ],
        }}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(lbHtml).toContain("Leaderboard");
    expect(lbHtml).toContain("#1");
    expect(lbHtml).toContain("Alice (You)");
    expect(lbHtml).toContain("#2");
    expect(lbHtml).toContain("Bobby Nick");
    expect(lbHtml).toContain(">0 <");

    const emptyHtml = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={baseConv}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[]}
        pinnedMessages={[]}
        initialLeaderboard={{ conversation_id: "c1", total_messages: 0, entries: [] }}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(emptyHtml).toContain("No members to rank yet.");

    const errHtml = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={baseConv}
        currentUserId="u1"
        onlineUserIds={new Set()}
        messages={[]}
        pinnedMessages={[]}
        initialLeaderboardError="Not a conversation member."
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(errHtml).toContain("Not a conversation member.");
  });

  it("exposes clickable avatar trigger only for other participants in Leaderboard and Members", () => {
    const html = renderToStaticMarkup(
      <VaultInspector
        open
        conversation={{
          ...baseConv,
          members: [
            {
              user_id: "u1",
              username: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_online: true,
              availability: "available",
              status_note: null,
              is_host: true,
              joined_at: "2026-11-26T10:00:00Z",
            },
            {
              user_id: "u2",
              username: "bob",
              display_name: "Bob",
              avatar_url: null,
              is_online: true,
              availability: "available",
              status_note: null,
              is_host: false,
              joined_at: "2026-11-26T10:00:00Z",
            },
          ],
        }}
        currentUserId="u1"
        onlineUserIds={new Set(["u1", "u2"])}
        messages={[]}
        pinnedMessages={[]}
        initialLeaderboard={{
          conversation_id: "c1",
          total_messages: 3,
          entries: [
            {
              rank: 1,
              user_id: "u1",
              username: "alice",
              display_name: "Alice",
              avatar_url: null,
              message_count: 2,
            },
            {
              rank: 2,
              user_id: "u2",
              username: "bob",
              display_name: "Bob",
              avatar_url: null,
              message_count: 1,
            },
          ],
        }}
        onAvatarClick={() => {}}
        onClose={() => {}}
        onJumpToMessage={() => {}}
        onUnpinMessage={async () => {}}
        onOpenGroupDrawer={() => {}}
      />
    );
    expect(html).toContain('aria-label="View profile for Bob"');
    expect(html).not.toContain('aria-label="View profile for Alice"');
  });
});
