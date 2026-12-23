import {
  MAX_PREVIEW_BYTES,
  parseHtmlLinkPreview,
  type LinkPreviewDto,
} from "./html.ts";
import { isForbiddenIp, isIpLiteral, validatePreviewUrl } from "./ssrf.ts";

export const MAX_REDIRECTS = 3;
export const TOTAL_TIMEOUT_MS = 3000;

export interface FetchLinkPreviewDeps {
  allowedOrigin?: string;
  verifyJwt(token: string): Promise<boolean>;
  resolveDns(hostname: string): Promise<string[]>;
  fetch: typeof fetch;
  now?: () => number;
}

const BEARER_RE = /^Bearer\s+(\S+)$/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function corsHeaders(
  allowedOrigin: string | undefined,
  isPreflight: boolean,
): Record<string, string> {
  const origin = allowedOrigin?.trim();
  const headers: Record<string, string> = {};
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  } else if (isPreflight) {
    headers["Access-Control-Allow-Origin"] = "*";
  }
  if (isPreflight) {
    headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] =
      "Authorization, Content-Type, apikey, x-client-info";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  allowedOrigin: string | undefined,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders(allowedOrigin, false),
    },
  });
}

function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array> | "aborted"> {
  if (signal.aborted) {
    return Promise.resolve("aborted");
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function readBodyCapped(
  resp: Response,
  maxBytes: number,
  signal: AbortSignal,
  deadlineMs: number,
  now: () => number,
): Promise<Uint8Array | null> {
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    const bytes = new Uint8Array(ab);
    return bytes.byteLength > maxBytes ? bytes.subarray(0, maxBytes) : bytes;
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      if (signal.aborted || deadlineMs - now() <= 0) {
        await reader.cancel().catch(() => {});
        break;
      }
      const next = await readChunkWithAbort(reader, signal);
      if (next === "aborted") {
        await reader.cancel().catch(() => {});
        break;
      }
      if (next.done) break;
      const value = next.value;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      const slice =
        value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    if (total === 0) return null;
  } finally {
    reader.releaseLock();
  }

  if (total === 0) return null;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function fetchPreviewSafe(
  rawUrl: string,
  deps: FetchLinkPreviewDeps,
): Promise<LinkPreviewDto | null> {
  const now = deps.now ?? Date.now;
  const deadlineMs = now() + TOTAL_TIMEOUT_MS;
  let currentUrl = validatePreviewUrl(rawUrl);
  if (!currentUrl) return null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const remaining = deadlineMs - now();
    if (remaining <= 0) return null;

    const host = currentUrl.hostname.replace(/^\[/, "").replace(/\]$/, "");
    if (!isIpLiteral(host)) {
      let ips: string[];
      try {
        ips = await deps.resolveDns(host);
      } catch {
        return null;
      }
      if (ips.length === 0 || ips.some((ip) => isForbiddenIp(ip))) {
        return null;
      }
    } else if (isForbiddenIp(host)) {
      return null;
    }

    const fetchRemaining = deadlineMs - now();
    if (fetchRemaining <= 0) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), fetchRemaining);
    try {
      let resp: Response;
      try {
        resp = await deps.fetch(currentUrl.toString(), {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            Accept: "text/html,application/xhtml+xml",
            "User-Agent": "ZahooLinkPreview/1.0",
          },
        });
      } catch {
        return null;
      }

      if (REDIRECT_STATUSES.has(resp.status)) {
        await resp.body?.cancel().catch(() => {});
        if (hop === MAX_REDIRECTS) return null;
        const location = resp.headers.get("Location");
        if (!location) return null;
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          return null;
        }
        currentUrl = validatePreviewUrl(nextUrl.toString());
        if (!currentUrl) return null;
        continue;
      }

      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        return null;
      }

      const contentType = (resp.headers.get("Content-Type") ?? "").toLowerCase();
      if (
        !contentType.includes("text/html") &&
        !contentType.includes("application/xhtml+xml")
      ) {
        await resp.body?.cancel().catch(() => {});
        return null;
      }

      const body = await readBodyCapped(
        resp,
        MAX_PREVIEW_BYTES,
        controller.signal,
        deadlineMs,
        now,
      );
      if (!body) return null;

      return parseHtmlLinkPreview(rawUrl.trim(), body);
    } finally {
      clearTimeout(timer);
    }
  }

  return null;
}

export async function handleFetchLinkPreview(
  req: Request,
  deps: FetchLinkPreviewDeps,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders(deps.allowedOrigin, true),
    });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405, deps.allowedOrigin);
  }

  const authHeader = req.headers.get("Authorization") ?? "";
  const match = BEARER_RE.exec(authHeader.trim());
  if (!match) {
    return jsonResponse({ error: "unauthorized" }, 401, deps.allowedOrigin);
  }

  let validJwt = false;
  try {
    validJwt = await deps.verifyJwt(match[1]);
  } catch {
    validJwt = false;
  }
  if (!validJwt) {
    return jsonResponse({ error: "unauthorized" }, 401, deps.allowedOrigin);
  }

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400, deps.allowedOrigin);
  }

  const url =
    payload && typeof payload === "object" && "url" in payload
      ? (payload as { url?: unknown }).url
      : undefined;
  if (typeof url !== "string") {
    return jsonResponse({ error: "invalid_request" }, 400, deps.allowedOrigin);
  }

  const preview = await fetchPreviewSafe(url, deps);
  return jsonResponse({ preview }, 200, deps.allowedOrigin);
}
