import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import * as preferences from "../../lib/preferences";
import {
  encodeBytesToBase64,
  extractPastedImageFile,
  MAX_ATTACHMENT_BYTES,
} from "../../lib/composer";
import { MessageComposer } from "./MessageComposer";

const { initialState } = vi.hoisted(() => ({ initialState: vi.fn((value: unknown) => value) }));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return { ...react, useState: (value: unknown) => react.useState(initialState(value)) };
});

it("explicitly names the attachment picker with the same guidance as its tooltip", () => {
  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
    />,
  );
  const button = markup.match(/<button\b[^>]*title="Attach file \(up to 50 MB\)"[^>]*>/)?.[0];
  expect(button).toContain('aria-label="Attach file (up to 50 MB)"');
});

it("explicitly names the icon-only submit button when draft text is present", () => {
  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
      initialText="Hello"
    />,
  );
  const button = markup.match(/<button\b[^>]*type="submit"[^>]*>/)?.[0];
  expect(button).toContain('aria-label="Send encrypted message"');
  expect(button).toContain('title="Send encrypted message"');
});

it("renders quick 👍 send button when composer is empty", () => {
  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
    />,
  );
  const button = markup.match(/<button\b[^>]*aria-label="Send quick 👍 reaction"[^>]*>/)?.[0];
  expect(button).toBeTruthy();
  expect(button).toContain('type="button"');
  expect(markup).not.toContain('aria-label="Send encrypted message"');
});

it("explicitly names the cancel reply button in the reply preview", () => {
  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={{
        id: "message", conversation_id: "chat", sender_id: "sender",
        sender_username: "alex", sender_display_name: "Alex", sender_avatar_url: null,
        epoch: 1, status: "verified", text: "Hello", attachment: null, reply_to: null,
        is_forwarded: false,
        is_pinned: false, pinned_at: null, pinned_by_display_name: null,
        is_edited: false, edited_at: null, is_removed: false, removed_at: null,
        created_at: "2026-11-23T00:00:00Z", seen_by: [], reactions: [], poll: null,
      }}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
    />,
  );
  const button = markup.match(/<button\b[^>]*title="Cancel reply"[^>]*>/)?.[0];
  expect(button).toContain('aria-label="Cancel reply"');
});

it("gives the message textbox an explicit label without replacing its placeholder", () => {
  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
    />,
  );
  const textbox = markup.match(/<textarea\b[^>]*>/)?.[0];

  expect(textbox).toContain('aria-label="Write an encrypted message"');
  expect(textbox).toContain('placeholder="Write an encrypted message..."');
});

it("exposes the emoji picker trigger as initially collapsed", () => {
  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
    />,
  );
  const trigger = markup.match(/<button\b[^>]*title="Insert emoji"[^>]*>/)?.[0];

  expect(trigger).toContain('aria-expanded="false"');
  expect(trigger).toContain('aria-label="Insert emoji"');
});

it("omits permanent send-shortcut toolbar button, uses unified layout, and renders narrow + overflow menu", () => {
  const preference = vi.spyOn(preferences, "loadComposerSendShortcutPreference").mockReturnValue("ctrl_enter");
  try {
    const markup = renderToStaticMarkup(
      <MessageComposer
        replyingTo={null}
        onCancelReply={() => {}}
        onSend={async () => {}}
        onTypingChange={() => {}}
        onOpenPollCreator={() => {}}
        sendShortcut="ctrl_enter"
      />,
    );

    expect(markup).not.toContain('aria-label="Require Ctrl or Command plus Enter to send"');
    expect(markup).toContain("px-3 sm:px-5");
    expect(markup).toContain("w-full max-w-4xl mx-auto");
    const moreBtn = markup.match(/<button\b[^>]*aria-label="More composer actions"[^>]*>/)?.[0];
    expect(moreBtn).toBeDefined();
    expect(moreBtn).toContain("@md:hidden");
  } finally {
    preference.mockRestore();
  }
});

it("defaults the composer textarea to overflow-y-hidden instead of permanent overflow-y-auto", () => {
  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
    />,
  );
  const textbox = markup.match(/<textarea\b[^>]*>/)?.[0];
  expect(textbox).toContain("overflow-y-hidden");
  expect(textbox).not.toContain("overflow-y-auto");
});

it("renders the open emoji picker popover with w-full grid-cols-8 and overflow-x-hidden", async () => {
  // Prime the lazy EmojiPickerPopover chunk so synchronous renderToStaticMarkup resolves it.
  const primeState = () => {
    // State order in MessageComposer: text, stagedAttachments, error, sending, isDragOver, showEmojiPicker
    for (let i = 0; i < 5; i++) {
      initialState.mockImplementationOnce((v) => v);
    }
    initialState.mockReturnValueOnce(true);
  };
  primeState();
  renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
    />,
  );
  await import("../common/EmojiPickerPopover");
  await new Promise((r) => setTimeout(r, 0));

  primeState();
  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
    />,
  );
  expect(markup).toContain("w-full grid grid-cols-8");
  expect(markup).toContain("overflow-x-hidden");
  expect(markup).not.toContain("w-max");
});

it("extracts valid pasted images without plain text and rejects disallowed or oversized blobs", () => {
  const makeFile = (name: string, type: string, size: number) =>
    ({ name, type, size } as unknown as File);

  const png = makeFile("shot.png", "image/png", 128);
  const extracted = extractPastedImageFile({
    getData: () => "",
    items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
  });
  expect(extracted).toEqual({
    ok: true,
    file: png,
    fileName: "shot.png",
    mimeType: "image/png",
  });

  // Mixed plain text + image must not hijack normal text paste
  const withText = extractPastedImageFile({
    getData: (fmt) => (fmt === "text/plain" ? "copied text" : ""),
    items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
  });
  expect(withText).toBeNull();

  // Disallowed image MIME
  const svg = makeFile("icon.svg", "image/svg+xml", 64);
  expect(
    extractPastedImageFile({
      getData: () => "",
      items: [{ kind: "file", type: "image/svg+xml", getAsFile: () => svg }],
    }),
  ).toEqual({
    ok: false,
    error: "Allowed pasted image formats: PNG, JPG, WEBP, GIF.",
  });

  // Oversized blob (> 50 MB)
  const huge = makeFile("huge.png", "image/png", MAX_ATTACHMENT_BYTES + 1);
  expect(
    extractPastedImageFile({
      getData: () => "",
      items: [{ kind: "file", type: "image/png", getAsFile: () => huge }],
    }),
  ).toEqual({
    ok: false,
    error: "Attachment exceeds the 50 MB limit.",
  });

  expect(encodeBytesToBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe("iVBORw==");
});

it("disambiguates duplicate clipboard paste filenames and preserves staged items on partial rejection", async () => {
  const {
    disambiguateAttachmentFileName,
    extractPastedImageFiles,
    MAX_STAGED_ATTACHMENTS,
    stageAttachmentBatch,
  } = await import("../../lib/ui-polish");

  expect(disambiguateAttachmentFileName("pasted-image.png", [])).toBe("pasted-image.png");
  expect(disambiguateAttachmentFileName("pasted-image.png", ["pasted-image.png"])).toBe(
    "pasted-image-2.png"
  );
  expect(
    disambiguateAttachmentFileName("pasted-image.png", ["pasted-image.png", "pasted-image-2.png"])
  ).toBe("pasted-image-3.png");

  const makeItem = (name: string) => ({
    id: name,
    source: "path" as const,
    filePath: `C:\\temp\\${name}`,
    fileName: name,
    mimeType: "image/png",
    sizeBytes: 128,
    kind: "image" as const,
    previewUrl: null,
    isExecutable: false,
  });

  const firstBatch = stageAttachmentBatch(
    [],
    Array.from({ length: 9 }, (_, i) => ({ item: makeItem(`img-${i}.png`) }))
  );
  expect(firstBatch.items).toHaveLength(9);
  expect(firstBatch.errors).toEqual([]);

  const secondBatch = stageAttachmentBatch(firstBatch.items, [
    { item: makeItem("img-9.png") },
    { error: "oversize.bin: Attachment exceeds the 50 MB limit." },
    { item: makeItem("img-10.png") },
  ]);
  expect(secondBatch.items).toHaveLength(MAX_STAGED_ATTACHMENTS);
  expect(secondBatch.errors).toEqual([
    "oversize.bin: Attachment exceeds the 50 MB limit.",
    `You can attach up to ${MAX_STAGED_ATTACHMENTS} files per message.`,
  ]);

  const makeFile = (name: string, type: string, size: number) =>
    ({ name, type, size }) as unknown as File;
  const multiPaste = extractPastedImageFiles({
    getData: () => "",
    items: [
      { kind: "file", type: "image/png", getAsFile: () => makeFile("", "image/png", 100) },
      { kind: "file", type: "image/jpeg", getAsFile: () => makeFile("shot.jpg", "image/jpeg", 200) },
    ],
  });
  expect(multiPaste).toHaveLength(2);
  expect(multiPaste[0]).toMatchObject({ ok: true, fileName: "pasted-image.png" });
  expect(multiPaste[1]).toMatchObject({ ok: true, fileName: "shot.jpg" });
});

it("includes @all mention candidate only when includeAll is enabled", async () => {
  const { filterMentionCandidates } = await import("../../lib/composer");
  const members = [
    { user_id: "u1", username: "alice", display_name: "Alice" },
    { user_id: "u2", username: "bob", display_name: "Bob" },
  ];
  expect(filterMentionCandidates(members, "al", false).map((m) => m.username)).toEqual(["alice"]);
  expect(filterMentionCandidates(members, "al", true).map((m) => m.username)).toEqual(["all", "alice"]);
  expect(filterMentionCandidates(members, "", true)[0]).toMatchObject({
    user_id: "__all__",
    username: "all",
  });
});

it("applies and toggles all 6 composer formatting styles", async () => {
  const { applyComposerFormatting } = await import("../../lib/composer");

  expect(applyComposerFormatting("hello world", 0, 5, "bold")).toEqual({
    text: "**hello** world",
    selectionStart: 2,
    selectionEnd: 7,
  });
  expect(applyComposerFormatting("**hello** world", 2, 7, "bold")).toEqual({
    text: "hello world",
    selectionStart: 0,
    selectionEnd: 5,
  });
  expect(applyComposerFormatting("hi", 0, 2, "italic").text).toBe("*hi*");
  expect(applyComposerFormatting("hi", 0, 2, "strikethrough").text).toBe("~~hi~~");
  expect(applyComposerFormatting("hi", 0, 2, "inline_code").text).toBe("`hi`");
  expect(applyComposerFormatting("let x = 1;", 0, 10, "code_block")).toEqual({
    text: "```\nlet x = 1;\n```",
    selectionStart: 4,
    selectionEnd: 14,
  });
  expect(applyComposerFormatting("", 0, 0, "code_block")).toEqual({
    text: "```\n\n```",
    selectionStart: 4,
    selectionEnd: 4,
  });
  expect(applyComposerFormatting("line 1\nline 2", 0, 13, "quote").text).toBe("> line 1\n> line 2");
  expect(applyComposerFormatting("> line 1\n> line 2", 0, 17, "quote").text).toBe("line 1\nline 2");
});

it("collapses formatting toolbar by default behind Aa toggle, expands when persisted open, and keeps keyboard shortcuts active", async () => {
  const store = new Map<string, string>();
  const prevStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
  });

  try {
    const collapsedMarkup = renderToStaticMarkup(
      <MessageComposer
        replyingTo={null}
        onCancelReply={() => {}}
        onSend={async () => {}}
        onTypingChange={() => {}}
      />
    );
    expect(collapsedMarkup).toContain('aria-label="Toggle formatting toolbar"');
    expect(collapsedMarkup).toContain('aria-expanded="false"');
    expect(collapsedMarkup).not.toContain('role="toolbar"');
    expect(collapsedMarkup).not.toContain('aria-label="Bold"');

    preferences.saveComposerFormattingOpen(true);
    expect(preferences.loadComposerFormattingOpen()).toBe(true);

    const expandedMarkup = renderToStaticMarkup(
      <MessageComposer
        replyingTo={null}
        onCancelReply={() => {}}
        onSend={async () => {}}
        onTypingChange={() => {}}
      />
    );
    expect(expandedMarkup).toContain('aria-expanded="true"');
    expect(expandedMarkup).toContain('role="toolbar"');
    for (const label of [
      "Bold",
      "Italic",
      "Strikethrough",
      "Spoiler",
      "Inline Code",
      "Code Block",
      "Quote",
    ]) {
      expect(expandedMarkup).toContain(`aria-label="${label}"`);
    }

    const { resolveComposerFormatShortcut } = await import("../../lib/composer");
    expect(resolveComposerFormatShortcut("b", true, false)).toBe("bold");
    expect(resolveComposerFormatShortcut("i", true, false)).toBe("italic");
    expect(resolveComposerFormatShortcut("e", true, false)).toBe("inline_code");
    expect(resolveComposerFormatShortcut("x", true, true)).toBe("strikethrough");
  } finally {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: prevStorage,
    });
  }
});

it("extracts first http(s) URL cleanly for link previews", async () => {
  const { extractFirstHttpUrl } = await import("../../lib/composer");
  expect(extractFirstHttpUrl("Check https://example.com/docs, thanks!")).toBe(
    "https://example.com/docs"
  );
  expect(extractFirstHttpUrl("No links here")).toBeNull();
  expect(extractFirstHttpUrl("ftp://example.com/file")).toBeNull();
});

it("renders Spoiler toggle button only on staged media items (images/videos), not general files", () => {
  initialState.mockImplementationOnce((v) => v);
  initialState.mockReturnValueOnce([
    {
      id: "att-img",
      source: "path",
      filePath: "C:/tmp/shot.png",
      fileName: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1200,
      kind: "image",
      previewUrl: "data:image/png;base64,AA==",
      isExecutable: false,
      isSpoiler: true,
    },
    {
      id: "att-pdf",
      source: "path",
      filePath: "C:/tmp/notes.pdf",
      fileName: "notes.pdf",
      mimeType: "application/pdf",
      sizeBytes: 2400,
      kind: "file",
      previewUrl: null,
      isExecutable: false,
    },
  ]);

  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
    />,
  );
  expect(markup).toContain('aria-label="Unmark shot.png as spoiler"');
  expect(markup).not.toContain('notes.pdf as spoiler');
});

it("renders custom quickSendEmoji button when configured for the active chat", () => {
  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
      quickSendEmoji="❤️"
    />,
  );
  expect(markup).toContain('aria-label="Send quick ❤️ reaction"');
  expect(markup).toContain(">❤️</button>");
});

it("stages pasted image bytes directly via raw binary ArrayBuffer IPC without base64", async () => {
  const { stagePastedImageViaIpc } = await import("./MessageComposer");
  const { tauriClient } = await import("../../lib/tauri-client");
  const stageSpy = vi
    .spyOn(tauriClient, "attachmentStagePastedBytes")
    .mockResolvedValueOnce({
      paste_id: "paste-1",
      file_name: "pasted.png",
      mime_type: "image/png",
      size_bytes: 4,
      kind: "image",
      is_executable: false,
      width: 64,
      height: 64,
    });
  const discardSpy = vi
    .spyOn(tauriClient, "attachmentDiscardStagedPaste")
    .mockResolvedValueOnce(undefined);

  const file = {
    name: "pasted.png",
    type: "image/png",
    size: 4,
    arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer,
  } as unknown as File;

  const staged = await stagePastedImageViaIpc(file, "pasted.png", "image/png");
  expect(stageSpy).toHaveBeenCalledTimes(1);
  expect(stageSpy.mock.calls[0]?.[0]).toBeInstanceOf(ArrayBuffer);
  expect(staged.pastedBlobId).toBe("paste-1");
  expect(staged.width).toBe(64);
  expect(staged.height).toBe(64);

  await tauriClient.attachmentDiscardStagedPaste("paste-1");
  expect(discardSpy).toHaveBeenCalledWith("paste-1");
  vi.restoreAllMocks();
});

it("skips duplicate textarea height writes in scheduleTextareaResize helper", async () => {
  const { scheduleTextareaResize } = await import("./MessageComposer");
  const rafQueue: Array<() => void> = [];
  const lastHeightRef = { current: 44 };
  let heightSetCount = 0;
  const textarea = {
    style: {
      _height: "44px",
      get height() {
        return this._height;
      },
      set height(v: string) {
        heightSetCount += 1;
        this._height = v;
      },
    },
    scrollHeight: 44,
  } as unknown as HTMLTextAreaElement;

  const cancel = scheduleTextareaResize(
    textarea,
    lastHeightRef,
    (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    () => {}
  );
  expect(rafQueue).toHaveLength(1);
  rafQueue[0]!();
  expect(heightSetCount).toBe(0);

  (textarea as unknown as { scrollHeight: number }).scrollHeight = 88;
  scheduleTextareaResize(
    textarea,
    lastHeightRef,
    (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    () => {}
  );
  rafQueue[1]!();
  expect(lastHeightRef.current).toBe(88);
  expect(heightSetCount).toBeGreaterThan(0);
  cancel();
});

it("resolves non-destructive failed-send recovery without clobbering newer drafts and checks auto-focus boundaries", async () => {
  const { resolveFailedSendRecovery, shouldAutoFocusComposer } = await import("../../lib/composer");

  expect(resolveFailedSendRecovery("hello", "", "Forbidden")).toEqual({
    restoreDirect: true,
    text: "hello",
    recovery: null,
    errorMessage: "Forbidden",
  });
  expect(resolveFailedSendRecovery("hello", "newer draft", "Forbidden")).toEqual({
    restoreDirect: false,
    text: null,
    recovery: { rejectedText: "hello", errorMessage: "Forbidden" },
    errorMessage: "Forbidden",
  });

  expect(
    shouldAutoFocusComposer({
      selectedConversationId: "c1",
      unlocked: true,
      hasOpenModal: false,
      searchOpen: false,
      activeElement: null,
    })
  ).toBe(true);
  expect(
    shouldAutoFocusComposer({
      selectedConversationId: "c1",
      unlocked: false,
      hasOpenModal: false,
      searchOpen: false,
      activeElement: null,
    })
  ).toBe(false);
  expect(
    shouldAutoFocusComposer({
      selectedConversationId: "c1",
      unlocked: true,
      hasOpenModal: true,
      searchOpen: false,
      activeElement: null,
    })
  ).toBe(false);
  expect(
    shouldAutoFocusComposer({
      selectedConversationId: "c1",
      unlocked: true,
      hasOpenModal: false,
      searchOpen: true,
      activeElement: null,
    })
  ).toBe(false);
  expect(
    shouldAutoFocusComposer({
      selectedConversationId: "c1",
      unlocked: true,
      hasOpenModal: false,
      searchOpen: false,
      activeElement: {
        tagName: "INPUT",
        type: "text",
        placeholder: "Filter conversations...",
        getAttribute: () => "Filter conversations",
        closest: () => null,
      } as unknown as Element,
    })
  ).toBe(false);
  expect(
    shouldAutoFocusComposer({
      selectedConversationId: "c1",
      unlocked: true,
      hasOpenModal: false,
      searchOpen: false,
      activeElement: {
        tagName: "BUTTON",
        getAttribute: (attr: string) => (attr === "role" ? "menuitem" : null),
        closest: () => null,
      } as unknown as Element,
    })
  ).toBe(false);
});

it("renders non-destructive FailedSendRecoveryState banner with Restore, Copy, and Dismiss actions", () => {
  for (let i = 0; i < 6; i++) {
    initialState.mockImplementationOnce((v) => v);
  }
  initialState.mockReturnValueOnce({
    rejectedText: "Failed message text",
    errorMessage: "Forbidden",
  });

  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
      initialText="New draft in progress"
    />
  );
  expect(markup).toContain("Failed message text");
  expect(markup).toContain(">Restore<");
  expect(markup).toContain(">Copy<");
  expect(markup).toContain('aria-label="Dismiss failed message notice"');
});

it("closes mention and emoji-shortcode popovers on window blur", async () => {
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
    };
  });

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  const prevCancelRaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
  const winListeners = new Map<string, Array<(e?: unknown) => void>>();
  const docListeners = new Map<string, Array<(e?: unknown) => void>>();
  (globalThis as Record<string, unknown>).requestAnimationFrame = () => 1;
  (globalThis as Record<string, unknown>).cancelAnimationFrame = () => {};
  (globalThis as Record<string, unknown>).window = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener: (ev: string, fn: (e?: unknown) => void) => {
      winListeners.set(ev, [...(winListeners.get(ev) ?? []), fn]);
    },
    removeEventListener: (ev: string, fn: (e?: unknown) => void) => {
      winListeners.set(ev, (winListeners.get(ev) ?? []).filter((f) => f !== fn));
    },
  };
  (globalThis as Record<string, unknown>).document = {
    addEventListener: (ev: string, fn: (e?: unknown) => void) => {
      docListeners.set(ev, [...(docListeners.get(ev) ?? []), fn]);
    },
    removeEventListener: (ev: string, fn: (e?: unknown) => void) => {
      docListeners.set(ev, (docListeners.get(ev) ?? []).filter((f) => f !== fn));
    },
  };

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

  try {
    const { MessageComposer: MountedComposer } = await import("./MessageComposer");
    const render = () => {
      cursor = 0;
      return MountedComposer({
        replyingTo: null,
        onCancelReply: () => {},
        onSend: async () => {},
        onTypingChange: () => {},
        onChangeQuickSendEmoji: async () => {},
        isGroup: true,
        members: [
          {
            user_id: "u2",
            username: "alice",
            display_name: "Alice",
            avatar_url: null,
            is_online: true,
            availability: "available",
            status_note: null,
            is_host: false,
            joined_at: "2026-11-26T10:00:00Z",
          },
        ],
      });
    };

    let tree = render();
    flushEffects();
    let textareaOnChange: ((e: { target: { value: string; selectionStart: number } }) => void) | undefined;
    let textareaOnKeyDown:
      | ((e: {
          key: string;
          shiftKey?: boolean;
          ctrlKey?: boolean;
          metaKey?: boolean;
          preventDefault: () => void;
          currentTarget?: { selectionStart?: number; selectionEnd?: number };
        }) => void)
      | undefined;
    let textareaValue = "";
    walk(tree, (el) => {
      if (el.type === "textarea") {
        textareaOnChange = el.props.onChange as typeof textareaOnChange;
        textareaOnKeyDown = el.props.onKeyDown as typeof textareaOnKeyDown;
        textareaValue = String(el.props.value ?? "");
      }
    });
    expect(textareaOnChange).toBeTypeOf("function");

    // Mention popover opens on "@ali", selects @alice on Tab, and closes on window blur.
    textareaOnChange!({ target: { value: "@ali", selectionStart: 4 } });
    tree = render();
    flushEffects();
    let mentionOpen = false;
    walk(tree, (el) => {
      if (typeof el.type === "function" && el.type.name === "ComposerMentionList") mentionOpen = true;
      if (el.type === "textarea") textareaOnKeyDown = el.props.onKeyDown as typeof textareaOnKeyDown;
    });
    expect(mentionOpen).toBe(true);

    let tabPrevented = false;
    textareaOnKeyDown!({
      key: "Tab",
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      preventDefault: () => {
        tabPrevented = true;
      },
    });
    tree = render();
    flushEffects();
    walk(tree, (el) => {
      if (el.type === "textarea") textareaValue = String(el.props.value ?? "");
    });
    expect(tabPrevented).toBe(true);
    expect(textareaValue).toBe("@alice ");

    // Re-open "@al" and verify window blur closes it.
    textareaOnChange!({ target: { value: "@al", selectionStart: 3 } });
    tree = render();
    flushEffects();
    mentionOpen = false;
    walk(tree, (el) => {
      if (typeof el.type === "function" && el.type.name === "ComposerMentionList") mentionOpen = true;
    });
    expect(mentionOpen).toBe(true);

    (winListeners.get("blur") ?? []).forEach((fn) => fn());
    tree = render();
    flushEffects();
    mentionOpen = false;
    walk(tree, (el) => {
      if (typeof el.type === "function" && el.type.name === "ComposerMentionList") mentionOpen = true;
    });
    expect(mentionOpen).toBe(false);

    // Trigger emoji shortcode search load cleanly, open popover on ":sm", and close on blur.
    textareaOnChange!({ target: { value: ":sm", selectionStart: 3 } });
    tree = render();
    flushEffects();
    await new Promise((r) => setTimeout(r, 20));
    tree = render();
    flushEffects();
    let emojiOpen = false;
    walk(tree, (el) => {
      if (typeof el.type === "function" && el.type.name === "ComposerEmojiShortcodeList") emojiOpen = true;
    });
    expect(emojiOpen).toBe(true);

    (winListeners.get("blur") ?? []).forEach((fn) => fn());
    tree = render();
    emojiOpen = false;
    walk(tree, (el) => {
      if (typeof el.type === "function" && el.type.name === "ComposerEmojiShortcodeList") emojiOpen = true;
    });
    expect(emojiOpen).toBe(false);

    // Quick-send emoji customizer popover opens on context menu when composer is empty and closes on window blur.
    textareaOnChange!({ target: { value: "", selectionStart: 0 } });
    tree = render();
    flushEffects();
    let quickSendContextMenu: ((e: { preventDefault: () => void }) => void) | undefined;
    walk(tree, (el) => {
      if (
        el.type === "button" &&
        typeof el.props["aria-label"] === "string" &&
        el.props["aria-label"].startsWith("Send quick ")
      ) {
        quickSendContextMenu = el.props.onContextMenu as typeof quickSendContextMenu;
      }
    });
    expect(quickSendContextMenu).toBeTypeOf("function");
    quickSendContextMenu!({ preventDefault: () => {} });
    tree = render();
    flushEffects();
    let customizerResetFound = false;
    walk(tree, (el) => {
      if (el.type === "button" && el.props.children === "Reset to 👍") customizerResetFound = true;
    });
    expect(customizerResetFound).toBe(true);

    // Wire quickSendContainerRef and dispatch outside document mousedown.
    walk(tree, (el) => {
      if (el.type === "div" && el.props.className === "relative" && el.props.ref) {
        (el.props.ref as { current: unknown }).current = { contains: () => false };
      }
    });
    (docListeners.get("mousedown") ?? []).forEach((fn) => fn({ target: {} }));
    tree = render();
    flushEffects();
    customizerResetFound = false;
    walk(tree, (el) => {
      if (el.type === "button" && el.props.children === "Reset to 👍") customizerResetFound = true;
    });
    expect(customizerResetFound).toBe(false);

    // Re-open and verify window blur also closes it.
    quickSendContextMenu!({ preventDefault: () => {} });
    tree = render();
    flushEffects();
    customizerResetFound = false;
    walk(tree, (el) => {
      if (el.type === "button" && el.props.children === "Reset to 👍") customizerResetFound = true;
    });
    expect(customizerResetFound).toBe(true);

    (winListeners.get("blur") ?? []).forEach((fn) => fn());
    tree = render();
    flushEffects();
    customizerResetFound = false;
    walk(tree, (el) => {
      if (el.type === "button" && el.props.children === "Reset to 👍") customizerResetFound = true;
    });
    expect(customizerResetFound).toBe(false);
  } finally {
    effects.forEach((e) => e?.cleanup?.());
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
    (globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf;
    (globalThis as Record<string, unknown>).cancelAnimationFrame = prevCancelRaf;
    vi.doUnmock("react");
    vi.resetModules();
  }
});

it("renders Copied confirmation on failed-send recovery banner when copiedFailedSend is active", () => {
  // State order: 0 text, 1 stagedAttachments, 2 error, 3 sending, 4 isDragOver, 5 showEmojiPicker,
  // 6 failedSendRecovery, 7 showFormattingToolbar, 8 linkPreview, 9 dismissedPreviewUrl,
  // 10 sendShortcut, 11 mentionState, 12 mentionActiveIndex, 13 emojiShortcodeState,
  // 14 emojiShortcodeActiveIndex, 15 recentEmojis, 16 showQuickSendCustomizer,
  // 17 emojiShortcodeSearchFn, 18 copiedFailedSend
  for (let i = 0; i < 6; i++) initialState.mockImplementationOnce((v) => v);
  initialState.mockReturnValueOnce({ rejectedText: "secret draft", errorMessage: "Network down" });
  for (let i = 7; i < 18; i++) initialState.mockImplementationOnce((v) => v);
  initialState.mockReturnValueOnce(true);

  const markup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
    />
  );
  expect(markup).toContain("Copied");
});

it("aligns composer textarea and quick-send/send buttons to a 36px rounded-lg baseline", () => {
  const emptyMarkup = renderToStaticMarkup(
    <MessageComposer
      replyingTo={null}
      onCancelReply={() => {}}
      onSend={async () => {}}
      onTypingChange={() => {}}
    />
  );
  const textarea = emptyMarkup.match(/<textarea\b[^>]*>/)?.[0] ?? "";
  expect(textarea).toContain("min-h-9");
  expect(textarea).toContain("py-1.5");
  const quickSend = emptyMarkup.match(/<button\b[^>]*aria-label="Send quick 👍 reaction"[^>]*>/)?.[0] ?? "";
  expect(quickSend).toContain("rounded-lg");
  expect(quickSend).not.toContain("rounded-xl");
});

it("anchors mention and emoji shortcode popovers at left-0 with listbox ARIA semantics", async () => {
  const { ComposerMentionList } = await import("./ComposerMentionList");
  const { ComposerEmojiShortcodeList } = await import("./ComposerEmojiShortcodeList");
  const mentionHtml = renderToStaticMarkup(
    <ComposerMentionList
      candidates={[
        {
          user_id: "u2",
          username: "alice",
          display_name: "Alice",
          avatar_url: null,
          is_online: true,
          availability: "available",
          status_note: null,
          is_host: false,
          joined_at: "",
        },
      ]}
      listRef={{ current: null }}
      activeIndex={0}
      onSelect={() => {}}
      onHover={() => {}}
    />
  );
  expect(mentionHtml).toContain('role="listbox"');
  expect(mentionHtml).toContain('role="option"');
  expect(mentionHtml).toContain('aria-selected="true"');
  expect(mentionHtml).toContain("left-0");
  expect(mentionHtml).not.toContain("left-11");

  const emojiHtml = renderToStaticMarkup(
    <ComposerEmojiShortcodeList
      candidates={[{ emoji: "😀", name: "grinning face", category: "Smileys", keywords: [] }]}
      listRef={{ current: null }}
      activeIndex={0}
      onSelect={() => {}}
      onHover={() => {}}
    />
  );
  expect(emojiHtml).toContain("left-0");
  expect(emojiHtml).not.toContain("left-11");
  expect(emojiHtml).toContain('data-index="0"');
});

it("preserves staged pasted attachments when onTypingChange callback identity changes", async () => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; fn?: () => void | (() => void); cleanup?: () => void }> = [];
  let cursor = 0;
  const sameDeps = (a?: unknown[], b?: unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  const prevCancelRaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;

  const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:paste-1");

  const rafStub = (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  };
  (globalThis as Record<string, unknown>).requestAnimationFrame = rafStub;
  (globalThis as Record<string, unknown>).cancelAnimationFrame = () => {};
  (globalThis as Record<string, unknown>).window = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    requestAnimationFrame: rafStub,
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as Record<string, unknown>).document = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };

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
    };
  });

  const findElement = (node: unknown, pred: (el: { type: unknown; props: Record<string, unknown> }) => boolean): { type: unknown; props: Record<string, unknown> } | null => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findElement(child, pred);
        if (hit) return hit;
      }
      return null;
    }
    const el = node as { type?: unknown; props?: Record<string, unknown> };
    if (el.props && pred(el as { type: unknown; props: Record<string, unknown> })) {
      return el as { type: unknown; props: Record<string, unknown> };
    }
    return el.props?.children ? findElement(el.props.children, pred) : null;
  };

  try {
    const { tauriClient } = await import("../../lib/tauri-client");
    const stageSpy = vi.spyOn(tauriClient, "attachmentStagePastedBytes").mockResolvedValue({
      paste_id: "paste-1",
      file_name: "pasted-image.png",
      mime_type: "image/png",
      size_bytes: 4,
      kind: "image",
      is_executable: false,
      width: 10,
      height: 10,
    });
    const discardSpy = vi.spyOn(tauriClient, "attachmentDiscardStagedPaste").mockResolvedValue(undefined);
    const dragSpy = vi.spyOn(tauriClient, "onFileDragDrop").mockResolvedValue(() => {});

    const { MessageComposer: MountedComposer } = await import("./MessageComposer");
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
    const render = (onTypingChange: (isTyping: boolean) => void) => {
      cursor = 0;
      return MountedComposer({
        replyingTo: null,
        onCancelReply: () => {},
        onSend: async () => {},
        onTypingChange,
        conversationId: "c1",
      });
    };

    const tree = render(() => {});
    flushEffects();

    const textarea = findElement(tree, (el) => el.type === "textarea");
    expect(textarea).not.toBeNull();
    const fakeFile = {
      name: "",
      type: "image/png",
      size: 4,
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    } as unknown as File;
    const onPaste = textarea!.props.onPaste as (e: unknown) => void;
    onPaste({
      preventDefault: () => {},
      clipboardData: {
        getData: () => "",
        items: [{ kind: "file", type: "image/png", getAsFile: () => fakeFile }],
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(stageSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledTimes(1);

    // Re-render with a new onTypingChange callback identity.
    render(() => {});
    flushEffects();

    expect(discardSpy).not.toHaveBeenCalled();
    expect(revokeSpy).not.toHaveBeenCalled();

    // Real unmount still discards staged paste and revokes preview URL.
    effects.forEach((e) => e?.cleanup?.());
    expect(discardSpy).toHaveBeenCalledWith("paste-1");
    expect(revokeSpy).toHaveBeenCalledWith("blob:paste-1");

    stageSpy.mockRestore();
    discardSpy.mockRestore();
    dragSpy.mockRestore();
  } finally {
    createSpy.mockRestore();
    revokeSpy.mockRestore();
    (globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf;
    (globalThis as Record<string, unknown>).cancelAnimationFrame = prevCancelRaf;
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
    vi.doUnmock("react");
    vi.resetModules();
  }
});
