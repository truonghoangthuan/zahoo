import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { MediaLightbox, MediaViewer } from "./MediaViewer";
import { createBackdropClickGuard } from "./MediaLightbox";
import { tauriClient } from "../../lib/tauri-client";
import {
  buildConversationMediaGallery,
  reconcileLightboxAfterRemoval,
  resolveLightboxStepIndex,
} from "../../lib/timeline";

const { initialState, hookOverride } = vi.hoisted(() => ({
  initialState: vi.fn((value: unknown) => value),
  hookOverride: {
    current: null as null | {
      useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
      useRef: <T>(initial: T) => { current: T };
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => void;
    },
  },
}));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useState: (value: unknown) =>
      hookOverride.current ? hookOverride.current.useState(value) : react.useState(initialState(value)),
    useRef: (value: unknown) =>
      hookOverride.current ? hookOverride.current.useRef(value) : react.useRef(value),
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) =>
      hookOverride.current ? hookOverride.current.useEffect(fn, deps) : react.useEffect(fn, deps),
  };
});

function renderImageAttachment() {
  return renderToStaticMarkup(
    <MediaViewer
      conversationId="demo-conversation"
      messageId="demo-message"
      attachment={{
        mime_type: "image/png",
        file_name: "Example.png",
        size_bytes: 1024,
        kind: "image",
        is_executable: false,
        media_url: "/example.png",
      }}
    />,
  );
}

it("names the image thumbnail button by its action and filename", () => {
  expect(renderImageAttachment()).toMatch(/<button[^>]*aria-label="View full-size image: Example\.png"[^>]*>/);
});

it.each(["Copy image", "Download attachment"])("explicitly names the %s button", (name) => {
  expect(renderImageAttachment()).toMatch(new RegExp(`<button[^>]*aria-label="${name}"[^>]*>`));
});

it("names the viewer controls and includes the current zoom in the reset action", () => {
  // Static rendering cannot click the thumbnail; seed the open viewer at 150%.
  initialState.mockReturnValueOnce(true).mockReturnValueOnce(1.5);
  const markup = renderImageAttachment();
  expect(markup).toContain("fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-40");
  expect(markup).not.toContain("fixed inset-0 z-50");
  for (const name of ["Close image viewer", "Zoom out", "Reset zoom (150%)", "Zoom in"]) {
    expect(markup).toContain(`aria-label="${name}"`);
  }
});

it("renders user-facing alert when save or copy action fails", () => {
  initialState
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(1)
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(false)
    .mockReturnValueOnce("Copy failed: Clipboard unavailable");
  const markup = renderImageAttachment();
  expect(markup).toContain('role="alert"');
  expect(markup).toContain("Copy failed: Clipboard unavailable");
});

it("uses theme hover token on peer media footer buttons and white/15 hover on own media footer buttons", () => {
  const peerMarkup = renderImageAttachment();
  expect(peerMarkup).toContain("hover:bg-[var(--bg-hover)]");
  expect(peerMarkup).not.toMatch(/motion-safe:active:scale-\[0\.97\][^>]*hover:bg-white\/15[^>]*aria-label="Copy image"/);
  expect(peerMarkup).toMatch(/<button[^>]*motion-safe:active:scale-\[0\.97\][^>]*aria-label="Download attachment"/);

  const ownMarkup = renderToStaticMarkup(
    <MediaViewer
      conversationId="demo-conversation"
      messageId="demo-message"
      isOwn
      attachment={{
        mime_type: "image/png",
        file_name: "Example.png",
        size_bytes: 1024,
        kind: "image",
        is_executable: false,
        media_url: "/example.png",
      }}
    />
  );
  expect(ownMarkup).toContain("hover:bg-white/15");
});

describe("MediaLightbox & gallery helpers", () => {
  const sampleItems = [1, 2, 3, 4, 5].map((n) => ({
    messageId: `m${n}`,
    conversationId: "c1",
    createdAt: `2026-01-0${n}T00:00:00Z`,
    kind: (n === 4 ? "video" : "image") as "image" | "video",
    mimeType: n === 4 ? "video/mp4" : "image/png",
    fileName: n === 4 ? `clip-${n}.mp4` : `img-${n}.png`,
    mediaUrl: `privatetalk-media://localhost/c1/m${n}`,
    sizeBytes: 1024 * n,
  }));

  it("renders 3 / 5 position counter and navigation controls at middle item", () => {
    const markup = renderToStaticMarkup(
      <MediaLightbox items={sampleItems} activeMessageId="m3" onSelectMessageId={() => {}} />
    );
    expect(markup).toContain("fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-40");
    expect(markup).toContain("3 / 5");
    expect(markup).toContain('aria-label="Previous media"');
    expect(markup).toContain('aria-label="Next media"');
    expect(markup).toContain('aria-label="Reset zoom (100%)"');
    expect(markup).toContain('aria-label="Copy image"');
    expect(markup).toContain('aria-label="Download attachment"');
  });

  it("disables Previous at 1 / 5 and Next at 5 / 5", () => {
    const firstMarkup = renderToStaticMarkup(
      <MediaLightbox items={sampleItems} activeMessageId="m1" onSelectMessageId={() => {}} />
    );
    expect(firstMarkup).toContain("1 / 5");
    expect(firstMarkup).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Previous media"/);

    const lastMarkup = renderToStaticMarkup(
      <MediaLightbox items={sampleItems} activeMessageId="m5" onSelectMessageId={() => {}} />
    );
    expect(lastMarkup).toContain("5 / 5");
    expect(lastMarkup).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Next media"/);
  });

  it("renders video controls without image-only copy or zoom controls on video slides", () => {
    const markup = renderToStaticMarkup(
      <MediaLightbox items={sampleItems} activeMessageId="m4" onSelectMessageId={() => {}} />
    );
    expect(markup).toContain("4 / 5");
    expect(markup).toContain("<video");
    expect(markup).toContain("controls");
    expect(markup).not.toContain('aria-label="Copy image"');
    expect(markup).not.toContain("Reset zoom");
    expect(markup).toContain('aria-label="Download attachment"');
  });

  it("builds deduplicated chronological gallery and reconciles removal cleanly", () => {
    const gallery = buildConversationMediaGallery(
      [
        {
          id: "m2",
          conversation_id: "c1",
          sender_id: "u1",
          sender_username: "a",
          sender_display_name: "A",
          sender_avatar_url: null,
          epoch: 1,
          status: "verified",
          text: null,
          attachment: {
            mime_type: "image/png",
            file_name: "two.png",
            size_bytes: 10,
            kind: "image",
            is_executable: false,
            media_url: "/2.png",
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
          created_at: "2026-01-02T00:00:00Z",
          seen_by: [],
          reactions: [],
          poll: null,
        },
        {
          id: "m1",
          conversation_id: "c1",
          sender_id: "u1",
          sender_username: "a",
          sender_display_name: "A",
          sender_avatar_url: null,
          epoch: 1,
          status: "verified",
          text: null,
          attachment: null,
          reply_to: null,
          is_forwarded: false,
          is_pinned: false,
          pinned_at: null,
          pinned_by_display_name: null,
          is_edited: false,
          edited_at: null,
          is_removed: true,
          removed_at: "2026-01-03T00:00:00Z",
          created_at: "2026-01-01T00:00:00Z",
          seen_by: [],
          reactions: [],
          poll: null,
        },
      ],
      [
        {
          message_id: "m1",
          sender_id: "u1",
          sender_display_name: "A",
          created_at: "2026-01-01T00:00:00Z",
          file_name: "removed.png",
          mime_type: "image/png",
          size_bytes: 10,
          kind: "image",
          media_url: "/1.png",
        },
        {
          message_id: "m0",
          sender_id: "u1",
          sender_display_name: "A",
          created_at: "2026-01-00T00:00:00Z",
          file_name: "older.mp4",
          mime_type: "video/mp4",
          size_bytes: 20,
          kind: "video",
          media_url: "/0.mp4",
        },
      ],
      "c1"
    );
    expect(gallery.map((g) => g.messageId)).toEqual(["m0", "m2"]);
    expect(resolveLightboxStepIndex(0, 5, -1)).toBe(0);
    expect(resolveLightboxStepIndex(4, 5, 1)).toBe(4);
    expect(resolveLightboxStepIndex(2, 5, 1)).toBe(3);
    expect(reconcileLightboxAfterRemoval(sampleItems.slice(0, 2), "m3", 2)).toBe("m2");
    expect(reconcileLightboxAfterRemoval([], "m1", 0)).toBeNull();
  });

  it("renders spoiler media blurred with Click to view overlay and re-blurs lightbox items by default", () => {
    const spoilerImgHtml = renderToStaticMarkup(
      <MediaViewer
        conversationId="demo-conversation"
        messageId="spoiler-img"
        attachment={{
          mime_type: "image/png",
          file_name: "secret.png",
          size_bytes: 2048,
          kind: "image",
          is_executable: false,
          is_spoiler: true,
          media_url: "/secret.png",
        }}
        spoilerResetVersion={0}
      />,
    );
    expect(spoilerImgHtml).toContain("Spoiler · Click to view");
    expect(spoilerImgHtml).toContain("blur-2xl");

    const spoilerLightboxHtml = renderToStaticMarkup(
      <MediaLightbox
        items={[
          {
            messageId: "m-spoiler",
            conversationId: "c1",
            createdAt: "2026-01-02T00:00:00Z",
            kind: "image",
            mimeType: "image/png",
            fileName: "secret.png",
            mediaUrl: "/opaque-media-url",
            sizeBytes: 100,
            isSpoiler: true,
          },
        ]}
        activeMessageId="m-spoiler"
        spoilerResetVersion={1}
        onSelectMessageId={() => {}}
      />,
    );
    expect(spoilerLightboxHtml).toContain("Spoiler · Click to view");
    expect(spoilerLightboxHtml).toContain("[Spoiler photo]");
    expect(spoilerLightboxHtml).not.toContain("secret.png");

    initialState.mockReturnValueOnce(true);
    const fallbackSpoilerLightboxHtml = renderToStaticMarkup(
      <MediaViewer
        conversationId="demo-conversation"
        messageId="spoiler-img-fallback"
        attachment={{
          mime_type: "image/png",
          file_name: "fallback-secret.png",
          size_bytes: 2048,
          kind: "image",
          is_executable: false,
          is_spoiler: true,
          media_url: "/fallback-secret.png",
        }}
      />,
    );
    expect(fallbackSpoilerLightboxHtml).toContain("fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-40");
    expect(fallbackSpoilerLightboxHtml).toContain("Spoiler · Click to view");
    expect(fallbackSpoilerLightboxHtml).not.toContain('alt="fallback-secret.png"');
  });

  it("reserves exact aspect-ratio when width/height exist, falls back to bounded aspect-[4/3] on legacy media, and sets decoding=async", () => {
    initialState.mockImplementation((v: unknown) => v);
    const sizedHtml = renderToStaticMarkup(
      <MediaViewer
        conversationId="c1"
        messageId="m-sized"
        attachment={{
          mime_type: "image/png",
          file_name: "sized.png",
          size_bytes: 4096,
          kind: "image",
          is_executable: false,
          width: 1600,
          height: 900,
          media_url: "/sized.png",
        }}
      />,
    );
    expect(sizedHtml).toContain("aspect-ratio:1600 / 900");
    expect(sizedHtml).toContain('decoding="async"');

    const legacyHtml = renderToStaticMarkup(
      <MediaViewer
        conversationId="c1"
        messageId="m-legacy"
        attachment={{
          mime_type: "image/png",
          file_name: "legacy.png",
          size_bytes: 2048,
          kind: "image",
          is_executable: false,
          media_url: "/legacy.png",
        }}
      />,
    );
    expect(legacyHtml).toContain("aspect-[4/3]");
    expect(legacyHtml).toContain('decoding="async"');
  });

  it("renders zoomed pan transform, grab/grabbing cursors, and hides zoom toolbar on blurred spoilers", () => {
    initialState
      .mockReturnValueOnce(2)
      .mockReturnValueOnce({ x: 45, y: -30 })
      .mockReturnValueOnce(false);
    const zoomedIdleHtml = renderToStaticMarkup(
      <MediaLightbox items={sampleItems} activeMessageId="m1" onSelectMessageId={() => {}} />
    );
    expect(zoomedIdleHtml).toContain("translate3d(45px, -30px, 0) scale(2)");
    expect(zoomedIdleHtml).toContain("cursor-grab");
    expect(zoomedIdleHtml).toContain('draggable="false"');

    initialState
      .mockReturnValueOnce(2)
      .mockReturnValueOnce({ x: -20, y: 15 })
      .mockReturnValueOnce(true);
    const draggingHtml = renderToStaticMarkup(
      <MediaLightbox items={sampleItems} activeMessageId="m1" onSelectMessageId={() => {}} />
    );
    expect(draggingHtml).toContain("translate3d(-20px, 15px, 0) scale(2)");
    expect(draggingHtml).toContain("cursor-grabbing");
    expect(draggingHtml).not.toContain("transition-transform");

    const spoilerHtml = renderToStaticMarkup(
      <MediaLightbox
        items={[
          {
            ...sampleItems[0],
            messageId: "m-spoiler-lock",
            isSpoiler: true,
          },
        ]}
        activeMessageId="m-spoiler-lock"
        onSelectMessageId={() => {}}
      />
    );
    expect(spoilerHtml).toContain("Spoiler · Click to view");
    expect(spoilerHtml).not.toContain('aria-label="Zoom in"');
    expect(spoilerHtml).not.toContain("cursor-grab");
  });

  it("suppresses backdrop close on drag-release turn and auto-clears so next backdrop click closes", () => {
    vi.useFakeTimers();
    try {
      const guard = createBackdropClickGuard();
      expect(guard.consume()).toBe(false);

      // Same-turn click bubbling after drag release is suppressed once, then closes next click.
      guard.arm();
      expect(guard.consume()).toBe(true);
      expect(guard.consume()).toBe(false);

      // When <img> stops propagation, next macrotask clears guard so first backdrop click closes.
      guard.arm();
      vi.runAllTimers();
      expect(guard.consume()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses definite viewport max bounds on lightbox images and clips overflow on backdrop rather than unblurred wrapper", () => {
    const markup = renderToStaticMarkup(
      <MediaLightbox items={sampleItems} activeMessageId="m1" onSelectMessageId={() => {}} />
    );
    expect(markup).toContain("fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-40");
    expect(markup).toContain("p-6 overflow-hidden");
    expect(markup).toContain("max-w-[calc(100vw-3rem)] max-h-[calc(100vh-5rem)] object-contain");
    expect(markup).not.toContain("max-w-full max-h-full overflow-hidden rounded-lg");

    const blurredMarkup = renderToStaticMarkup(
      <MediaLightbox
        items={[{ ...sampleItems[0], messageId: "m-blur", isSpoiler: true }]}
        activeMessageId="m-blur"
        onSelectMessageId={() => {}}
      />
    );
    expect(blurredMarkup).toContain("max-w-full max-h-full rounded-lg overflow-hidden");
  });

  it("applies the same viewport max bounds and conditional spoiler overflow to MediaViewer fallback lightbox", () => {
    initialState.mockReturnValueOnce(true);
    const openMarkup = renderImageAttachment();
    expect(openMarkup).toContain("p-6 overflow-hidden");
    expect(openMarkup).toContain("max-w-[calc(100vw-3rem)] max-h-[calc(100vh-5rem)] object-contain");
    expect(openMarkup).not.toContain("max-w-full max-h-full overflow-hidden rounded-lg");

    initialState.mockReturnValueOnce(true);
    const spoilerMarkup = renderToStaticMarkup(
      <MediaViewer
        conversationId="demo-conversation"
        messageId="spoiler-fallback-overflow"
        attachment={{
          mime_type: "image/png",
          file_name: "secret.png",
          size_bytes: 1024,
          kind: "image",
          is_executable: false,
          is_spoiler: true,
          media_url: "/secret.png",
        }}
      />
    );
    expect(spoilerMarkup).toContain("max-w-full max-h-full rounded-lg overflow-hidden");
  });

  it("layers floating lightbox controls with z-10 above transformed zoomed images", () => {
    const markup = renderToStaticMarkup(
      <MediaLightbox items={sampleItems} activeMessageId="m1" onSelectMessageId={() => {}} />
    );
    expect(markup).toContain("z-10 absolute top-4 left-4");
    expect(markup).toContain("z-10 absolute top-4 right-28");
    expect(markup).toContain("z-10 absolute top-4 right-16");
    expect(markup).toContain("z-10 absolute top-4 right-4");
    expect(markup).toContain("z-10 absolute left-4 top-1/2");
    expect(markup).toContain("z-10 absolute right-4 top-1/2");
    expect(markup).toContain("z-10 absolute bottom-4 left-1/2");

    initialState.mockReturnValueOnce(true);
    const fallbackMarkup = renderImageAttachment();
    expect(fallbackMarkup).toContain("z-10 absolute top-4 right-28");
    expect(fallbackMarkup).toContain("z-10 absolute top-4 right-16");
    expect(fallbackMarkup).toContain("z-10 absolute top-4 right-4");
    expect(fallbackMarkup).toContain("z-10 absolute bottom-4 left-1/2");
  });
});

describe("video/quicktime codec error fallback", () => {
  it("renders download fallback button wired to messageSaveAttachment when video fires onError", async () => {
    const saveSpy = vi.spyOn(tauriClient, "messageSaveAttachment").mockResolvedValue(true);
    const states: unknown[] = [];
    const refs: { current: unknown }[] = [];
    let stateIdx = 0;
    let refIdx = 0;

    hookOverride.current = {
      useState<T>(initial: T | (() => T)) {
        const idx = stateIdx++;
        if (!(idx in states)) {
          states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
        }
        const setter = (next: T | ((prev: T) => T)) => {
          states[idx] = typeof next === "function" ? (next as (prev: T) => T)(states[idx] as T) : next;
        };
        return [states[idx] as T, setter];
      },
      useRef<T>(initial: T) {
        const idx = refIdx++;
        if (!(idx in refs)) {
          refs[idx] = { current: initial };
        }
        return refs[idx] as { current: T };
      },
      useEffect: () => {},
    };

    const renderTree = () => {
      stateIdx = 0;
      refIdx = 0;
      return MediaViewer({
        conversationId: "conv-mov",
        messageId: "msg-mov",
        attachment: {
          mime_type: "video/quicktime",
          file_name: "clip.mov",
          size_bytes: 4096,
          kind: "video",
          is_executable: false,
          width: 1080,
          height: 1920,
          media_url: "privatetalk-media://localhost/conv-mov/msg-mov",
        },
      });
    };

    const collectText = (node: ReactNode): string => {
      if (node == null || typeof node === "boolean") return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(collectText).join("");
      if (typeof node === "object" && "props" in node) {
        return collectText((node.props as { children?: ReactNode }).children);
      }
      return "";
    };

    const findElement = (
      node: ReactNode,
      pred: (el: { type: unknown; props: Record<string, unknown> }) => boolean,
    ): { type: unknown; props: Record<string, unknown> } | undefined => {
      if (node == null || typeof node !== "object") return undefined;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findElement(child, pred);
          if (hit) return hit;
        }
        return undefined;
      }
      if ("type" in node && "props" in node) {
        const el = node as { type: unknown; props: Record<string, unknown> };
        if (pred(el)) return el;
        return findElement(el.props.children as ReactNode, pred);
      }
      return undefined;
    };

    try {
      let tree = renderTree();
      const videoEl = findElement(tree, (el) => el.type === "video");
      expect(videoEl).toBeDefined();
      expect(typeof videoEl!.props.onError).toBe("function");

      (videoEl!.props.onError as () => void)();
      tree = renderTree();

      const fallbackBtn = findElement(
        tree,
        (el) =>
          el.type === "button" &&
          collectText(el.props.children as ReactNode).includes(
            "Video codec unavailable on this device — Download to play",
          ),
      );
      expect(fallbackBtn).toBeDefined();

      await (fallbackBtn!.props.onClick as (e?: { stopPropagation: () => void }) => Promise<void>)({
        stopPropagation: () => {},
      });
      expect(saveSpy).toHaveBeenCalledWith("conv-mov", "msg-mov");
    } finally {
      hookOverride.current = null;
      saveSpy.mockRestore();
    }
  });
});
