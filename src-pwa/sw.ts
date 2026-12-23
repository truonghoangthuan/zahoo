declare const __APP_VERSION__: string | undefined;

const APP_VERSION = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "dev";
export const APP_SHELL_CACHE = `zahoo-shell-${APP_VERSION}`;

const APP_SHELL_EXACT_PATHS = new Set([
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/theme-init.js",
]);

const APP_SHELL_PREFIXES = ["/assets/", "/icons/"];

const FORBIDDEN_PREFIXES = [
  "/rest/v1/",
  "/auth/v1/",
  "/storage/v1/",
  "/functions/v1/",
];

export function isCacheableAppShellRequest(request: Request, origin: string): boolean {
  if (request.method.toUpperCase() !== "GET") return false;
  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  if (parsed.origin !== origin) return false;
  const path = parsed.pathname;
  if (path === "/sw.js") return false;
  if (FORBIDDEN_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
  if (APP_SHELL_EXACT_PATHS.has(path)) return true;
  if (APP_SHELL_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  return false;
}

export async function handleFetchEvent(
  request: Request,
  deps: {
    origin: string;
    fetchFn: typeof fetch;
    cachesApi: CacheStorage;
    cacheName?: string;
  }
): Promise<Response> {
  if (!isCacheableAppShellRequest(request, deps.origin)) {
    return deps.fetchFn(request);
  }

  const cache = await deps.cachesApi.open(deps.cacheName ?? APP_SHELL_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;

  const response = await deps.fetchFn(request);
  if (response && response.ok && response.type === "basic") {
    await cache.put(request, response.clone());
  }
  return response;
}

export async function handlePushEvent(
  payload: unknown,
  deps: {
    showNotification: (title: string, options: NotificationOptions) => Promise<void>;
    setAppBadge?: () => Promise<void>;
  }
): Promise<void> {
  if (!payload || typeof payload !== "object") return;
  const record = payload as Record<string, unknown>;
  if (record.type !== "new_message") return;
  const conversationId =
    typeof record.conversation_id === "string" ? record.conversation_id : null;
  if (!conversationId) return;

  await deps.showNotification("Zahoo", {
    body: "New encrypted message",
    data: { conversation_id: conversationId },
    tag: "zahoo-msg",
  });

  if (typeof deps.setAppBadge === "function") {
    await deps.setAppBadge().catch(() => {});
  }
}

export interface SwWindowClientLike {
  focus: () => Promise<unknown>;
  postMessage: (message: unknown) => void;
}

export async function handleNotificationClickEvent(
  data: unknown,
  deps: {
    matchAll: () => Promise<SwWindowClientLike[]>;
    openWindow: (url: string) => Promise<unknown>;
  }
): Promise<void> {
  const record = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  const conversationId =
    record && typeof record.conversation_id === "string" ? record.conversation_id : null;
  const targetUrl = conversationId
    ? `/?conversation=${encodeURIComponent(conversationId)}`
    : "/";

  const clients = await deps.matchAll();
  if (clients.length > 0) {
    const client = clients[0]!;
    await client.focus();
    if (conversationId) {
      client.postMessage({
        type: "OPEN_CONVERSATION",
        conversationId,
      });
    }
    return;
  }

  await deps.openWindow(targetUrl);
}

// Service Worker lifecycle registration (skipped in Node/Vitest).
const isServiceWorkerScope =
  typeof ServiceWorkerGlobalScope !== "undefined" &&
  typeof self !== "undefined" &&
  self instanceof ServiceWorkerGlobalScope;

if (isServiceWorkerScope) {
  const swSelf = self as unknown as ServiceWorkerGlobalScope;

  swSelf.addEventListener("install", (event) => {
    event.waitUntil(
      swSelf.caches
        .open(APP_SHELL_CACHE)
        .then((cache) =>
          cache.addAll(["/", "/index.html", "/manifest.webmanifest", "/theme-init.js"])
        )
        .then(() => swSelf.skipWaiting())
    );
  });

  swSelf.addEventListener("activate", (event) => {
    event.waitUntil(
      swSelf.caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((k) => k.startsWith("zahoo-shell-") && k !== APP_SHELL_CACHE)
              .map((k) => swSelf.caches.delete(k))
          )
        )
        .then(() => swSelf.clients.claim())
    );
  });

  swSelf.addEventListener("message", (event) => {
    const data = event.data as { type?: string } | null;
    if (data?.type === "SKIP_WAITING") {
      void swSelf.skipWaiting();
    }
  });

  swSelf.addEventListener("fetch", (event) => {
    event.respondWith(
      handleFetchEvent(event.request, {
        origin: swSelf.location.origin,
        fetchFn: (input) => swSelf.fetch(input),
        cachesApi: swSelf.caches,
      })
    );
  });

  swSelf.addEventListener("push", (event) => {
    let payload: unknown = null;
    try {
      payload = event.data ? event.data.json() : null;
    } catch {
      payload = null;
    }
    const nav = swSelf.navigator as Navigator & {
      setAppBadge?: () => Promise<void>;
    };
    event.waitUntil(
      handlePushEvent(payload, {
        showNotification: (title, options) => swSelf.registration.showNotification(title, options),
        setAppBadge: typeof nav.setAppBadge === "function" ? () => nav.setAppBadge!() : undefined,
      })
    );
  });

  swSelf.addEventListener("notificationclick", (event) => {
    event.notification.close();
    event.waitUntil(
      handleNotificationClickEvent(event.notification.data, {
        matchAll: async () => {
          const all = await swSelf.clients.matchAll({
            type: "window",
            includeUncontrolled: true,
          });
          return all as unknown as SwWindowClientLike[];
        },
        openWindow: (url) => swSelf.clients.openWindow(url),
      })
    );
  });
}
