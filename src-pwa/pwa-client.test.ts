import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateAvatarPath } from "../src/lib/composer";
import { sharedBrowserMediaCache } from "../src/lib/media-url";
import { createPwaClient, type WorkerLike } from "./pwa-client";

class MockWorker implements WorkerLike {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  readonly posted: Array<{ message: unknown; transfer?: Transferable[] }> = [];
  terminated = false;
  handler: (req: { id: number; method: string; params: unknown }) => unknown = () => null;

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.posted.push({ message, transfer });
    const req = message as { id: number; method: string; params: unknown };
    queueMicrotask(() => {
      try {
        const result = this.handler(req);
        this.onmessage?.({ data: { id: req.id, ok: true, result } } as MessageEvent);
      } catch (err) {
        const messageText = err instanceof Error ? err.message : String(err);
        this.onmessage?.({
          data: { id: req.id, ok: false, error: { code: "ERROR", message: messageText } },
        } as MessageEvent);
      }
    });
  }

  emitEvent(event: string, payload: unknown): void {
    this.onmessage?.({ data: { event, payload } } as MessageEvent);
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe("pwa-client.ts", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sharedBrowserMediaCache.clearAll();
  });

  it("clears browserMediaCache on session:locked and authLogout, and recreates Worker on logout", async () => {
    const workers: MockWorker[] = [];
    const createObjectURL = vi.fn(() => `blob:https://zahoo.pages.dev/${Math.random()}`);
    const revokeObjectURL = vi.fn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;

    try {
      const { client } = createPwaClient({
        createWorker: () => {
          const w = new MockWorker();
          workers.push(w);
          return w;
        },
        mediaCache: sharedBrowserMediaCache,
      });

      sharedBrowserMediaCache.put(
        "privatetalk-media://localhost/c1/m1",
        new Uint8Array([1, 2, 3]),
        "image/png",
        "c1"
      );
      expect(sharedBrowserMediaCache.stats().entries).toBe(1);

      workers[0]!.emitEvent("session:locked", { status: "locked" });
      expect(sharedBrowserMediaCache.stats().entries).toBe(0);
      expect(revokeObjectURL).toHaveBeenCalledTimes(1);

      sharedBrowserMediaCache.put(
        "privatetalk-media://localhost/c1/m2",
        new Uint8Array([4, 5, 6]),
        "image/png",
        "c1"
      );
      expect(sharedBrowserMediaCache.stats().entries).toBe(1);

      await client.authLogout();
      expect(sharedBrowserMediaCache.stats().entries).toBe(0);
      expect(revokeObjectURL).toHaveBeenCalledTimes(2);
      expect(workers[0]!.terminated).toBe(true);
      expect(workers.length).toBe(2);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("openExternalUrl allows https/http with noopener,noreferrer and rejects unsafe schemes", async () => {
    const openSpy = vi.fn();
    const { client } = createPwaClient({
      createWorker: () => new MockWorker(),
      windowOpen: openSpy,
    });

    await client.openExternalUrl("https://example.com/a");
    await client.openExternalUrl("http://example.com/b");
    expect(openSpy).toHaveBeenNthCalledWith(
      1,
      "https://example.com/a",
      "_blank",
      "noopener,noreferrer"
    );
    expect(openSpy).toHaveBeenNthCalledWith(
      2,
      "http://example.com/b",
      "_blank",
      "noopener,noreferrer"
    );

    await expect(client.openExternalUrl("javascript:alert(1)")).rejects.toThrow(/INVALID_URL|scheme/i);
    await expect(client.openExternalUrl("data:text/html,hi")).rejects.toThrow(/INVALID_URL|scheme/i);
    await expect(client.openExternalUrl("file:///C:/secret.txt")).rejects.toThrow(
      /INVALID_URL|scheme/i
    );
    expect(openSpy).toHaveBeenCalledTimes(2);
  });

  it("stages browser Files under pwa-file:// handles and transfers ArrayBuffer on send", async () => {
    let worker!: MockWorker;
    const { client } = createPwaClient({
      createWorker: () => {
        worker = new MockWorker();
        worker.handler = (req) => {
          if (req.method === "attachment_stage_pasted_bytes") {
            return {
              paste_id: "paste-123",
              file_name: "photo.png",
              mime_type: "image/png",
              size_bytes: 4,
              kind: "image",
              is_executable: false,
            };
          }
          if (req.method === "message_send") {
            return { id: "msg-1" };
          }
          return null;
        };
        return worker;
      },
    });

    const file = new File([new Uint8Array([10, 20, 30, 40])], "photo.png", {
      type: "image/png",
    });
    const handles = await client.stageBrowserFiles!([file]);
    expect(handles).toHaveLength(1);
    expect(handles[0]).toMatch(/^pwa-file:\/\/[0-9a-f-]+\/photo\.png$/i);

    await client.messageSend("conv-1", "hi", handles[0]);

    const stageCall = worker.posted.find(
      (p) => (p.message as { method?: string }).method === "attachment_stage_pasted_bytes"
    );
    expect(stageCall).toBeDefined();
    const stageParams = (stageCall!.message as { params: { bytes: ArrayBuffer; fileName: string; mimeType: string } }).params;
    expect(stageParams.bytes).toBeInstanceOf(ArrayBuffer);
    expect(stageParams.fileName).toBe("photo.png");
    expect(stageParams.mimeType).toBe("image/png");
    expect(stageCall!.transfer).toEqual([stageParams.bytes]);

    const sendCall = worker.posted.find(
      (p) => (p.message as { method?: string }).method === "message_send"
    );
    expect(sendCall).toBeDefined();
    const sendParams = (sendCall!.message as { params: { pastedBlobId?: string; attachmentPath?: string } }).params;
    expect(sendParams.pastedBlobId).toBe("paste-123");
    expect(sendParams.attachmentPath).toBeUndefined();
  });

  it("reports ios_install_required on iOS Safari outside standalone mode", async () => {
    const { client } = createPwaClient({
      createWorker: () => new MockWorker(),
      env: {
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
        standalone: false,
        matchStandalone: false,
        hasPushSupport: false,
      },
    });

    const state = await client.pushGetState!();
    expect(state).toEqual({ permission: "ios_install_required", subscribed: false });
  });

  it("preserves filename/extension in pwa-file:// handles for validateAvatarPath and previews via data URL", async () => {
    const { client } = createPwaClient({
      createWorker: () => new MockWorker(),
    });
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const avatarFile = new File([pngBytes], "avatar.png", { type: "image/png" });
    const [handle] = await client.stageBrowserFiles!([avatarFile]);
    expect(handle).toMatch(/^pwa-file:\/\/[^/]+\/avatar\.png$/);
    expect(validateAvatarPath(handle)).toEqual({ ok: true });
    expect(validateAvatarPath("pwa-file://1234/bad.exe").ok).toBe(false);

    const previewUrl = await client.avatarPreviewFile(handle);
    expect(previewUrl).toMatch(/^data:image\/png;base64,/);
  });

  it("messageSaveAttachment uses navigator.share when available and falls back to <a download>", async () => {
    const mediaBytes = new Uint8Array([1, 2, 3, 4]);
    const { client } = createPwaClient({
      createWorker: () => {
        const w = new MockWorker();
        w.handler = (req) => {
          if (req.method === "load_media_blob") {
            return { bytes: mediaBytes, mimeType: "image/png" };
          }
          return null;
        };
        return w;
      },
    });

    // Branch 1: navigator.share available when canShare({ files }) is true
    const shareSpy = vi.fn().mockResolvedValue(undefined);
    const canShareSpy = vi.fn().mockReturnValue(true);
    const origShare = navigator.share;
    const origCanShare = navigator.canShare;
    Object.defineProperty(navigator, "share", { value: shareSpy, configurable: true });
    Object.defineProperty(navigator, "canShare", { value: canShareSpy, configurable: true });
    const origWindow = (globalThis as { window?: unknown }).window;
    const origDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { window?: unknown }).window = {
      matchMedia: vi.fn().mockReturnValue({ matches: true }),
      addEventListener: vi.fn(),
    };
    try {
      const saved = await client.messageSaveAttachment("c1", "m1");
      expect(saved).toBe(true);
      expect(canShareSpy).toHaveBeenCalledTimes(1);
      expect(shareSpy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, "share", { value: origShare, configurable: true });
      Object.defineProperty(navigator, "canShare", { value: origCanShare, configurable: true });
      (globalThis as { window?: unknown }).window = origWindow;
    }

    // Branch 2: fallback <a download> + immediate URL.revokeObjectURL
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:https://zahoo.pages.dev/dl-1");
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.fn();
    const removeSpy = vi.fn();
    const appendSpy = vi.fn();
    (globalThis as { document?: unknown }).document = {
      createElement: vi.fn(() => ({
        href: "",
        download: "",
        style: {},
        click: clickSpy,
        remove: removeSpy,
      })),
      body: { appendChild: appendSpy },
      addEventListener: vi.fn(),
      hidden: false,
    };
    Object.defineProperty(navigator, "canShare", { value: undefined, configurable: true });
    try {
      const saved = await client.messageSaveAttachment("c1", "m2");
      expect(saved).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:https://zahoo.pages.dev/dl-1");
    } finally {
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      Object.defineProperty(navigator, "canShare", { value: origCanShare, configurable: true });
      (globalThis as { document?: unknown }).document = origDocument;
    }
  });

  it("messageCopyImage writes decrypted image blob to navigator.clipboard.write via ClipboardItem", async () => {
    const mediaBytes = new Uint8Array([9, 8, 7]);
    const { client } = createPwaClient({
      createWorker: () => {
        const w = new MockWorker();
        w.handler = (req) => {
          if (req.method === "load_media_blob") {
            return { bytes: mediaBytes, mimeType: "image/png" };
          }
          return null;
        };
        return w;
      },
    });

    const writeSpy = vi.fn().mockResolvedValue(undefined);
    const origClipboard = navigator.clipboard;
    const origClipboardItem = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    class FakeClipboardItem {
      constructor(public readonly items: Record<string, Blob>) {}
    }
    Object.defineProperty(navigator, "clipboard", {
      value: { write: writeSpy },
      configurable: true,
    });
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = FakeClipboardItem;

    try {
      await client.messageCopyImage("c1", "m1");
      expect(writeSpy).toHaveBeenCalledTimes(1);
      const arg = writeSpy.mock.calls[0]?.[0] as FakeClipboardItem[];
      expect(arg).toHaveLength(1);
      expect(arg[0]!.items["image/png"]).toBeInstanceOf(Blob);
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: origClipboard, configurable: true });
      (globalThis as { ClipboardItem?: unknown }).ClipboardItem = origClipboardItem;
    }
  });
});
