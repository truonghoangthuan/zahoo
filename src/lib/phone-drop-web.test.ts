// @ts-expect-error -- node:fs types not included in browser tsconfig.json
import { readFileSync } from "node:fs";
// @ts-expect-error -- node:url types not included in browser tsconfig.json
import { fileURLToPath } from "node:url";
// @ts-expect-error -- node:vm types not included in browser tsconfig.json
import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync(
  fileURLToPath(new URL("../../phone-drop-web/index.html", import.meta.url)),
  "utf8"
);
const STORAGE_KEY = "zahoo_phone_drop_v1";

function extractScript(source: string): string {
  const match = source.match(/<script>([\s\S]*?)<\/script>/);
  if (!match) throw new Error("No <script> block found in phone-drop-web/index.html");
  return match[1];
}

function toB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function makePairing(channelByte: number, supabaseUrl = "https://one.supabase.co", anonKey = "anon-key") {
  const channelBytes = new Uint8Array(16).fill(channelByte);
  const keyBytes = new Uint8Array(32).fill(channelByte + 1);
  const writeTokenBytes = new Uint8Array(32).fill(channelByte + 2);
  const enc = new TextEncoder();
  const fragment = [
    toB64Url(channelBytes),
    toB64Url(keyBytes),
    toB64Url(writeTokenBytes),
    toB64Url(enc.encode(supabaseUrl)),
    toB64Url(enc.encode(anonKey)),
  ].join(".");
  const stored = {
    channelId: bytesToUuid(channelBytes),
    keyB64: btoa(String.fromCharCode(...keyBytes)),
    writeTokenB64: btoa(String.fromCharCode(...writeTokenBytes)),
    supabaseUrl: supabaseUrl.replace(/\/+$/, ""),
    anonKey,
  };
  return { fragment, stored };
}

class FakeClassList {
  private set = new Set<string>();
  syncFrom(className: string) {
    this.set = new Set(className.split(/\s+/).filter(Boolean));
  }
  add(...names: string[]) {
    for (const n of names) this.set.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.set.delete(n);
  }
  contains(name: string) {
    return this.set.has(name);
  }
  toString() {
    return Array.from(this.set).join(" ");
  }
}

type Listener = (ev?: unknown) => unknown;

class FakeElement {
  id = "";
  tagName: string;
  private _className = "";
  classList = new FakeClassList();
  textContent = "";
  value = "";
  files: Array<{ name: string; type: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> }> | null = null;
  disabled = false;
  href = "";
  download = "";
  src = "";
  alt = "";
  type = "";
  scrollTop = 0;
  scrollHeight = 0;
  children: FakeElement[] = [];
  private listeners = new Map<string, Listener[]>();

  constructor(tagName: string, id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  get className(): string {
    return this._className;
  }
  set className(val: string) {
    this._className = val;
    this.classList.syncFrom(val);
  }

  appendChild(child: FakeElement) {
    this.children.push(child);
    return child;
  }

  replaceChildren(...nodes: FakeElement[]) {
    this.children = [...nodes];
  }

  addEventListener(event: string, listener: Listener) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  async trigger(event: string) {
    const list = this.listeners.get(event) ?? [];
    for (const fn of list) {
      await fn();
    }
  }

  click() {
    void this.trigger("click");
  }

  allText(): string {
    return [this.textContent, ...this.children.map((c) => c.allText())].join(" ").trim();
  }
}

interface HarnessOptions {
  hash?: string;
  initialPairing?: ReturnType<typeof makePairing>["stored"] | null;
  confirmResult?: boolean;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}

function bootPhoneDrop(options: HarnessOptions = {}) {
  const elements = new Map<string, FakeElement>();
  for (const id of [
    "toast",
    "status-badge",
    "btn-unpair",
    "unpaired-view",
    "paired-view",
    "feed",
    "drop-text",
    "drop-file",
    "btn-send-text",
    "btn-paste-send",
    "btn-pick-image",
  ]) {
    elements.set(id, new FakeElement("div", id));
  }

  const storage = new Map<string, string>();
  if (options.initialPairing) {
    storage.set(STORAGE_KEY, JSON.stringify(options.initialPairing));
  }

  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, String(v));
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
    clear: () => storage.clear(),
  };

  const location = {
    hash: options.hash ?? "",
    pathname: "/phone-drop/",
    search: "",
  };

  const history = {
    replaceState: vi.fn((_state: unknown, _title: string, url: string) => {
      const hashIdx = url.indexOf("#");
      location.hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
    }),
  };

  const confirm = vi.fn(() => options.confirmResult ?? true);
  const fetchMock = vi.fn(
    options.fetchImpl ??
      (async () => new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } }))
  );

  let nextTimerId = 1;
  const setIntervalMock = vi.fn(() => nextTimerId++);
  const clearIntervalMock = vi.fn();

  const document = {
    visibilityState: "visible",
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    addEventListener: vi.fn(),
  };

  const windowObj = {
    confirm,
    location,
    history,
    localStorage,
  };

  const sandbox = {
    window: windowObj,
    confirm,
    document,
    location,
    history,
    localStorage,
    fetch: fetchMock,
    setInterval: setIntervalMock,
    clearInterval: clearIntervalMock,
    navigator: {},
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Blob,
    URL: {
      createObjectURL: vi.fn(() => "blob:mock"),
      revokeObjectURL: vi.fn(),
    },
    atob,
    btoa,
    console,
  };

  runInContext(extractScript(html), createContext(sandbox));

  return {
    elements,
    storage,
    location,
    history,
    confirm,
    fetchMock,
    setIntervalMock,
    clearIntervalMock,
    toastEl: elements.get("toast")!,
    feedEl: elements.get("feed")!,
    fileEl: elements.get("drop-file")!,
    getStoredPairing: () => {
      const raw = storage.get(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    },
  };
}

async function flushAsync() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

describe("phone-drop-web companion", () => {
  it("pairs automatically on first-time #fragment import and clears location.hash", () => {
    const { fragment, stored } = makePairing(0x11, "https://one.supabase.co");
    const app = bootPhoneDrop({ hash: `#${fragment}` });

    expect(app.confirm).not.toHaveBeenCalled();
    expect(app.location.hash).toBe("");
    expect(app.getStoredPairing()).toEqual(stored);
    expect(app.toastEl.textContent).toBe("Paired with laptop. Add this page to Home Screen.");
    expect(app.toastEl.classList.contains("ok")).toBe(true);
  });

  it("prompts confirm when opening a second #fragment with different channelId and preserves pairing if declined", () => {
    const first = makePairing(0x11, "https://one.supabase.co");
    const second = makePairing(0x22, "https://one.supabase.co");
    const app = bootPhoneDrop({
      hash: `#${second.fragment}`,
      initialPairing: first.stored,
      confirmResult: false,
    });

    expect(app.confirm).toHaveBeenCalledTimes(1);
    expect(app.confirm).toHaveBeenCalledWith(
      "This phone is already paired with a laptop. Replace the existing pairing with this link?"
    );
    expect(app.location.hash).toBe("");
    expect(app.getStoredPairing()).toEqual(first.stored);
    expect(app.toastEl.classList.contains("show")).toBe(true);
    expect(app.toastEl.classList.contains("err")).toBe(false);
  });

  it("prompts confirm when opening a second #fragment with different supabaseUrl and preserves pairing if declined", () => {
    const first = makePairing(0x11, "https://one.supabase.co");
    const second = makePairing(0x11, "https://two.supabase.co");
    const app = bootPhoneDrop({
      hash: `#${second.fragment}`,
      initialPairing: first.stored,
      confirmResult: false,
    });

    expect(app.confirm).toHaveBeenCalledTimes(1);
    expect(app.getStoredPairing()).toEqual(first.stored);
  });

  it("replaces existing pairing when confirm returns true", () => {
    const first = makePairing(0x11, "https://one.supabase.co");
    const second = makePairing(0x22, "https://two.supabase.co");
    const app = bootPhoneDrop({
      hash: `#${second.fragment}`,
      initialPairing: first.stored,
      confirmResult: true,
    });

    expect(app.confirm).toHaveBeenCalledTimes(1);
    expect(app.location.hash).toBe("");
    expect(app.getStoredPairing()).toEqual(second.stored);
    expect(app.toastEl.textContent).toBe("Paired with laptop. Add this page to Home Screen.");
  });

  it("rejects a 0-byte PNG upload with error toast and makes 0 fetch calls", async () => {
    const pairing = makePairing(0x11);
    const app = bootPhoneDrop({ initialPairing: pairing.stored });
    await flushAsync();
    app.fetchMock.mockClear();

    const empty = new Uint8Array(0);
    app.fileEl.files = [
      {
        name: "empty.png",
        type: "image/png",
        size: 0,
        arrayBuffer: async () => empty.buffer,
      },
    ];
    await app.fileEl.trigger("change");
    await flushAsync();

    expect(app.fetchMock).not.toHaveBeenCalled();
    expect(app.toastEl.classList.contains("err")).toBe(true);
    expect(app.fileEl.value).toBe("");
  });

  it("rejects non-PNG bytes claiming image/png with error toast and makes 0 fetch calls", async () => {
    const pairing = makePairing(0x11);
    const app = bootPhoneDrop({ initialPairing: pairing.stored });
    await flushAsync();
    app.fetchMock.mockClear();

    const fake = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
    app.fileEl.files = [
      {
        name: "spoof.png",
        type: "image/png",
        size: fake.length,
        arrayBuffer: async () => fake.buffer.slice(0),
      },
    ];
    await app.fileEl.trigger("change");
    await flushAsync();

    expect(app.fetchMock).not.toHaveBeenCalled();
    expect(app.toastEl.classList.contains("err")).toBe(true);
    expect(app.fileEl.value).toBe("");
  });

  it("stops polling and shows revocation toast when pumpLazyQueue receives 500 FORBIDDEN", async () => {
    const pairing = makePairing(0x11);
    const app = bootPhoneDrop({
      initialPairing: pairing.stored,
      fetchImpl: async (url) => {
        if (url.endsWith("/rpc/list_phone_drop_items")) {
          return new Response(
            JSON.stringify([
              {
                id: "lazy-1",
                sender: "desktop",
                created_at: "2026-12-22T10:00:00.000Z",
                expires_at: "2026-12-23T10:00:00.000Z",
              },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ message: "FORBIDDEN" }), { status: 500 });
      },
    });
    await flushAsync();

    expect(app.setIntervalMock).toHaveBeenCalledTimes(1);
    expect(app.clearIntervalMock).toHaveBeenCalledTimes(1);
    expect(app.toastEl.textContent).toBe("Pairing revoked — re-pair on laptop.");
    expect(app.toastEl.classList.contains("err")).toBe(true);
  });

  it("removes 'Loading encrypted image...' bubble from DOM when pumpLazyQueue fails with transient error", async () => {
    const pairing = makePairing(0x11);
    const app = bootPhoneDrop({
      initialPairing: pairing.stored,
      fetchImpl: async (url) => {
        if (url.endsWith("/rpc/list_phone_drop_items")) {
          return new Response(
            JSON.stringify([
              {
                id: "lazy-2",
                sender: "desktop",
                created_at: "2026-12-22T10:00:00.000Z",
                expires_at: "2026-12-23T10:00:00.000Z",
              },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("temporary outage", { status: 500 });
      },
    });
    await flushAsync();

    expect(app.clearIntervalMock).not.toHaveBeenCalled();
    expect(app.feedEl.allText()).not.toContain("Loading encrypted image...");
  });

  it("uses flex-shrink: 0 instead of invalid shrink: 0 in header CSS", () => {
    const headerRule = html.match(/header\s*\{[^}]*\}/)?.[0] ?? "";
    expect(headerRule).toContain("flex-shrink: 0;");
    expect(headerRule).not.toMatch(/(?<!flex-)shrink:\s*0;/);
  });
});
