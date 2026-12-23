import { describe, expect, it, vi } from "vitest";
import {
  handleFetchEvent,
  handleNotificationClickEvent,
  handlePushEvent,
  isCacheableAppShellRequest,
} from "./sw";

const ORIGIN = "https://zahoo.pages.dev";

describe("sw.ts", () => {
  describe("isCacheableAppShellRequest", () => {
    it("allows only same-origin GET requests for static app-shell assets", () => {
      const allowed = [
        "/",
        "/index.html",
        "/assets/index-abc123.js",
        "/assets/index-abc123.css",
        "/assets/zahoo_crypto_wasm_bg.wasm",
        "/icons/icon-192.png",
        "/icons/apple-touch-icon.png",
        "/manifest.webmanifest",
        "/theme-init.js",
      ];

      for (const path of allowed) {
        const req = new Request(`${ORIGIN}${path}`, { method: "GET" });
        expect(isCacheableAppShellRequest(req, ORIGIN), path).toBe(true);
      }
    });

    it("rejects API, storage, functions, cross-origin, blob, sw.js, and non-GET requests", () => {
      const denied: Array<{ url: string; method?: string }> = [
        { url: `${ORIGIN}/rest/v1/messages` },
        { url: `${ORIGIN}/auth/v1/token` },
        { url: `${ORIGIN}/storage/v1/object/chat-media/a/b` },
        { url: `${ORIGIN}/functions/v1/send-push` },
        { url: "https://abc.supabase.co/rest/v1/messages" },
        { url: "https://evil.example/assets/index.js" },
        { url: "blob:https://zahoo.pages.dev/1234-5678" },
        { url: `${ORIGIN}/sw.js` },
        { url: `${ORIGIN}/index.html`, method: "POST" },
        { url: `${ORIGIN}/assets/app.js`, method: "PUT" },
        { url: `${ORIGIN}/manifest.webmanifest`, method: "DELETE" },
      ];

      for (const entry of denied) {
        const req = new Request(entry.url, { method: entry.method ?? "GET" });
        expect(isCacheableAppShellRequest(req, ORIGIN), `${entry.method ?? "GET"} ${entry.url}`).toBe(
          false
        );
      }
    });
  });

  describe("handleFetchEvent", () => {
    it("bypasses Cache Storage completely for non-app-shell requests", async () => {
      const apiReq = new Request(`${ORIGIN}/rest/v1/messages`, { method: "GET" });
      const apiResp = new Response("ok", { status: 200 });
      const fetchFn = vi.fn(async () => apiResp);
      const cacheOpen = vi.fn();

      const resp = await handleFetchEvent(apiReq, {
        origin: ORIGIN,
        fetchFn,
        cachesApi: { open: cacheOpen } as unknown as CacheStorage,
      });

      expect(resp).toBe(apiResp);
      expect(fetchFn).toHaveBeenCalledWith(apiReq);
      expect(cacheOpen).not.toHaveBeenCalled();
    });

    it("serves app-shell requests from cache when available", async () => {
      const assetReq = new Request(`${ORIGIN}/assets/app.js`, { method: "GET" });
      const cachedResp = new Response("cached", { status: 200 });
      const match = vi.fn(async () => cachedResp);
      const put = vi.fn(async () => {});
      const fetchFn = vi.fn();

      const resp = await handleFetchEvent(assetReq, {
        origin: ORIGIN,
        fetchFn,
        cachesApi: {
          open: vi.fn(async () => ({ match, put })),
        } as unknown as CacheStorage,
      });

      expect(resp).toBe(cachedResp);
      expect(match).toHaveBeenCalledWith(assetReq);
      expect(fetchFn).not.toHaveBeenCalled();
    });
  });

  describe("handlePushEvent", () => {
    it("shows a zero-plaintext notification and ignores extra injected fields", async () => {
      const showNotification = vi.fn(async () => {});
      const setAppBadge = vi.fn(async () => {});
      const convId = "11111111-1111-4111-8111-111111111111";

      await handlePushEvent(
        {
          type: "new_message",
          conversation_id: convId,
          body: "ATTACKER_INJECTED_PLAINTEXT",
          title: "Fake Title",
          sender: "mallory",
        },
        {
          showNotification,
          setAppBadge,
        }
      );

      expect(showNotification).toHaveBeenCalledTimes(1);
      expect(showNotification).toHaveBeenCalledWith("Zahoo", {
        body: "New encrypted message",
        data: { conversation_id: convId },
        tag: "zahoo-msg",
      });
      expect(setAppBadge).toHaveBeenCalledTimes(1);
    });

    it("ignores malformed or non-new_message push payloads", async () => {
      const showNotification = vi.fn(async () => {});
      await handlePushEvent({ type: "other", text: "secret" }, { showNotification });
      await handlePushEvent(null, { showNotification });
      expect(showNotification).not.toHaveBeenCalled();
    });
  });

  describe("handleNotificationClickEvent", () => {
    it("focuses an existing window and posts OPEN_CONVERSATION", async () => {
      const convId = "22222222-2222-4222-8222-222222222222";
      const focus = vi.fn(async () => {});
      const postMessage = vi.fn();
      const openWindow = vi.fn(async () => null);

      await handleNotificationClickEvent(
        { conversation_id: convId },
        {
          matchAll: async () => [{ focus, postMessage }],
          openWindow,
        }
      );

      expect(focus).toHaveBeenCalledTimes(1);
      expect(postMessage).toHaveBeenCalledWith({
        type: "OPEN_CONVERSATION",
        conversationId: convId,
      });
      expect(openWindow).not.toHaveBeenCalled();
    });

    it("opens a new window with conversation query param when no client exists", async () => {
      const convId = "33333333-3333-4333-8333-333333333333";
      const openWindow = vi.fn(async () => null);

      await handleNotificationClickEvent(
        { conversation_id: convId },
        {
          matchAll: async () => [],
          openWindow,
        }
      );

      expect(openWindow).toHaveBeenCalledWith(`/?conversation=${encodeURIComponent(convId)}`);
    });
  });
});
