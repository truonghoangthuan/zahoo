import { describe, expect, it, vi } from "vitest";
import {
  handleFetchLinkPreview,
  MAX_REDIRECTS,
  TOTAL_TIMEOUT_MS,
  type FetchLinkPreviewDeps,
} from "./core.ts";
import { MAX_PREVIEW_BYTES, parseHtmlLinkPreview } from "./html.ts";
import { isForbiddenIp, validatePreviewUrl } from "./ssrf.ts";

const VALID_JWT = "header.payload.signature";
const ALLOWED_ORIGIN = "https://pwa.zahoo.app";

function makeReq(
  body: unknown,
  authHeader: string | null = `Bearer ${VALID_JWT}`,
  method = "POST",
): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (authHeader !== null) {
    headers["Authorization"] = authHeader;
  }
  return new Request("https://edge.example/fetch-link-preview", {
    method,
    headers,
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}

function makeDeps(
  overrides: Partial<FetchLinkPreviewDeps> = {},
): FetchLinkPreviewDeps {
  return {
    allowedOrigin: ALLOWED_ORIGIN,
    verifyJwt: vi.fn(async (token: string) => token === VALID_JWT),
    resolveDns: vi.fn(async () => ["93.184.216.34"]),
    fetch: vi.fn(async () => {
      throw new Error("unexpected fetch call");
    }),
    ...overrides,
  };
}

function htmlResponse(html: string, contentType = "text/html; charset=utf-8"): Response {
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": contentType },
  });
}

describe("fetch-link-preview auth gate", () => {
  it("rejects missing Authorization header with 401 and never calls resolveDns or fetch", async () => {
    const deps = makeDeps();
    const res = await handleFetchLinkPreview(
      makeReq({ url: "https://example.com" }, null),
      deps,
    );
    expect(res.status).toBe(401);
    expect(deps.resolveDns).not.toHaveBeenCalled();
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it("rejects malformed or invalid JWT with 401 and never calls resolveDns or fetch", async () => {
    const deps = makeDeps();

    const r1 = await handleFetchLinkPreview(
      makeReq({ url: "https://example.com" }, "Basic abc"),
      deps,
    );
    expect(r1.status).toBe(401);

    const r2 = await handleFetchLinkPreview(
      makeReq({ url: "https://example.com" }, "Bearer bad-token"),
      deps,
    );
    expect(r2.status).toBe(401);

    expect(deps.resolveDns).not.toHaveBeenCalled();
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it("handles OPTIONS preflight with CORS headers", async () => {
    const deps = makeDeps({ allowedOrigin: undefined });
    const req = new Request("https://edge.example/fetch-link-preview", {
      method: "OPTIONS",
    });
    const res = await handleFetchLinkPreview(req, deps);
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Headers")?.toLowerCase()).toContain(
      "authorization",
    );
  });

  it("restricts CORS to configured PWA_ALLOWED_ORIGIN on POST responses", async () => {
    const deps = makeDeps({
      allowedOrigin: ALLOWED_ORIGIN,
      fetch: vi.fn(async () =>
        htmlResponse("<head><title>Example</title></head>"),
      ),
    });
    const res = await handleFetchLinkPreview(
      makeReq({ url: "https://example.com" }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED_ORIGIN);
    expect(res.headers.get("Vary")).toBe("Origin");
  });
});

describe("SSRF blocking", () => {
  const blockedUrls = [
    // Schemes & credentials
    "file:///etc/passwd",
    "javascript:alert(1)",
    "ftp://example.com",
    "https://user:pass@example.com",
    // Hostnames
    "http://localhost/secret",
    "https://foo.localhost/",
    "http://printer.local/",
    "http://metadata.internal/latest",
    // IPv4 literals
    "http://127.0.0.1/",
    "http://10.0.0.1/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1/",
    "http://0.0.0.0/",
    "http://224.0.0.1/",
    "http://240.0.0.1/",
    // IPv6 literals
    "http://[::1]/",
    "http://[::]/",
    "http://[fe80::1]/",
    "http://[fc00::1]/",
    "http://[fd12::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://[64:ff9b::10.0.0.1]/",
    "http://[2002:0a00:0001::1]/",
  ];

  it.each(blockedUrls)(
    "blocks direct SSRF URL %s with { preview: null } and zero upstream fetch",
    async (url) => {
      expect(validatePreviewUrl(url)).toBeNull();
      const deps = makeDeps();
      const res = await handleFetchLinkPreview(makeReq({ url }), deps);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ preview: null });
      expect(deps.fetch).not.toHaveBeenCalled();
    },
  );

  const blockedDnsIps = [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "240.0.0.1",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd12::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "64:ff9b::10.0.0.1",
    "2002:0a00:0001::1",
  ];

  it.each(blockedDnsIps)(
    "blocks DNS resolution to forbidden IP %s with zero upstream fetch",
    async (ip) => {
      expect(isForbiddenIp(ip)).toBe(true);
      const deps = makeDeps({
        resolveDns: vi.fn(async () => [ip]),
      });
      const res = await handleFetchLinkPreview(
        makeReq({ url: "https://rebind.example.com/" }),
        deps,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ preview: null });
      expect(deps.fetch).not.toHaveBeenCalled();
    },
  );

  it("allows valid public IPv4 and IPv6 addresses", () => {
    expect(isForbiddenIp("93.184.216.34")).toBe(false);
    expect(isForbiddenIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
    expect(validatePreviewUrl("https://example.com/article")?.hostname).toBe(
      "example.com",
    );
  });
});

describe("redirect hopping and bounds", () => {
  it("aborts redirect to forbidden metadata endpoint before fetching target", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data/" },
      }),
    );
    const deps = makeDeps({ fetch: fetchMock });
    const res = await handleFetchLinkPreview(
      makeReq({ url: "https://public.example.com/start" }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ preview: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts after exceeding MAX_REDIRECTS = 3", async () => {
    expect(MAX_REDIRECTS).toBe(3);
    let hop = 0;
    const fetchMock = vi.fn(async () => {
      hop++;
      return new Response(null, {
        status: 302,
        headers: { Location: `https://public.example.com/step-${hop}` },
      });
    });
    const deps = makeDeps({ fetch: fetchMock });
    const res = await handleFetchLinkPreview(
      makeReq({ url: "https://public.example.com/step-0" }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ preview: null });
    expect(fetchMock).toHaveBeenCalledTimes(MAX_REDIRECTS + 1);
  });

  it("returns { preview: null } for non-HTML content type", async () => {
    const deps = makeDeps({
      fetch: vi.fn(async () =>
        new Response("%PDF-1.7", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      ),
    });
    const res = await handleFetchLinkPreview(
      makeReq({ url: "https://public.example.com/file.pdf" }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ preview: null });
  });

  it("stops reading oversized HTML at 512 KiB and still extracts <head> metadata", async () => {
    expect(MAX_PREVIEW_BYTES).toBe(512 * 1024);
    const head =
      '<!doctype html><html><head><meta property="og:title" content="Big Page"></head><body>';
    const chunk = new Uint8Array(64 * 1024).fill(0x61); // 'a'
    const headBytes = new TextEncoder().encode(head);

    let pulledChunks = 0;
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(headBytes);
      },
      pull(controller) {
        pulledChunks++;
        if (pulledChunks > 20) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        canceled = true;
      },
    });

    const deps = makeDeps({
      fetch: vi.fn(
        async () =>
          new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/html" },
          }),
      ),
    });

    const res = await handleFetchLinkPreview(
      makeReq({ url: "https://public.example.com/big" }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      preview: {
        url: "https://public.example.com/big",
        title: "Big Page",
        description: null,
        site_name: null,
      },
    });
    expect(canceled).toBe(true);
    expect(pulledChunks).toBeLessThan(12);
  });

  it("aborts a slow-drip body stream that stalls past TOTAL_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    try {
      let canceled = false;
      const stalledStream = new ReadableStream<Uint8Array>({
        pull() {
          // Never resolves, ignoring AbortSignal.
          return new Promise<void>(() => {});
        },
        cancel() {
          canceled = true;
        },
      });

      const deps = makeDeps({
        fetch: vi.fn(
          async () =>
            new Response(stalledStream, {
              status: 200,
              headers: { "Content-Type": "text/html" },
            }),
        ),
      });

      const promise = handleFetchLinkPreview(
        makeReq({ url: "https://public.example.com/slow" }),
        deps,
      );
      await vi.advanceTimersByTimeAsync(TOTAL_TIMEOUT_MS + 50);
      const res = await promise;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ preview: null });
      expect(canceled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("HTML parsing and zero URL logging", () => {
  it("extracts og tags with entity decoding, control stripping, and length caps", () => {
    const longTitle = `A &amp; B\u0000\u0007 ${"x".repeat(250)}`;
    const longDesc = `Desc &lt;tag&gt; &quot;hi&quot; &#39;ok&#39; ${"y".repeat(350)}`;
    const longSite = `Site ${"z".repeat(150)}`;
    const html = `<!doctype html><html><head>
      <meta property="og:title" content="${longTitle}">
      <meta property="og:description" content="${longDesc}">
      <meta property="og:site_name" content="${longSite}">
    </head><body></body></html>`;

    const parsed = parseHtmlLinkPreview(
      "https://example.com/post",
      new TextEncoder().encode(html),
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.title.startsWith("A & B ")).toBe(true);
    expect(parsed!.title.length).toBeLessThanOrEqual(200);
    expect(parsed!.description!.startsWith(`Desc <tag> "hi" 'ok' `)).toBe(true);
    expect(parsed!.description!.length).toBeLessThanOrEqual(300);
    expect(parsed!.site_name!.length).toBeLessThanOrEqual(100);
    expect(/[\x00-\x1f\x7f]/.test(parsed!.title)).toBe(false);
  });

  it("falls back to twitter:title, twitter:description, meta description, and <title>", () => {
    const tw = parseHtmlLinkPreview(
      "https://example.com/tw",
      new TextEncoder().encode(
        `<head><meta name="twitter:title" content="TW Title"><meta name="twitter:description" content="TW Desc"></head>`,
      ),
    );
    expect(tw).toEqual({
      url: "https://example.com/tw",
      title: "TW Title",
      description: "TW Desc",
      site_name: null,
    });

    const fallback = parseHtmlLinkPreview(
      "https://example.com/fb",
      new TextEncoder().encode(
        `<head><title>Plain &amp; Simple</title><meta name="description" content="Meta Desc"></head>`,
      ),
    );
    expect(fallback).toEqual({
      url: "https://example.com/fb",
      title: "Plain & Simple",
      description: "Meta Desc",
      site_name: null,
    });
  });

  it("never logs the requested URL or JWT to console", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const secretUrl = "https://public.example.com/super-secret-path-12345";
      const deps = makeDeps({
        fetch: vi.fn(async () => {
          throw new Error(`network failure for ${secretUrl}`);
        }),
      });
      const res = await handleFetchLinkPreview(makeReq({ url: secretUrl }), deps);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ preview: null });

      for (const spy of [logSpy, warnSpy, errorSpy]) {
        for (const call of spy.mock.calls) {
          const joined = call.map(String).join(" ");
          expect(joined).not.toContain(secretUrl);
          expect(joined).not.toContain(VALID_JWT);
        }
      }
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
