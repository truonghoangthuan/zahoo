import { useEffect, useState } from "react";
import { isPwaClient, zahooClient } from "./client";

export const MOBILE_MEDIA_MAX_ENTRIES = 32;
export const MOBILE_MEDIA_MAX_BYTES = 48 * 1024 * 1024;
export const WIDE_MEDIA_MAX_ENTRIES = 64;
export const WIDE_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
export const MOBILE_LARGE_VIDEO_BYTES = 15 * 1024 * 1024;

interface MediaCacheEntry {
  url: string;
  bytes: number;
  mimeType: string;
  conversationId?: string;
}

export interface BrowserMediaCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
}

export class BrowserMediaCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly entries = new Map<string, MediaCacheEntry>();
  private totalBytes = 0;

  constructor(options?: BrowserMediaCacheOptions) {
    this.maxEntries = options?.maxEntries ?? WIDE_MEDIA_MAX_ENTRIES;
    this.maxBytes = options?.maxBytes ?? WIDE_MEDIA_MAX_BYTES;
  }

  get(uri: string): string | null {
    const entry = this.entries.get(uri);
    if (!entry) return null;
    // Refresh insertion order so Map tracks LRU order.
    this.entries.delete(uri);
    this.entries.set(uri, entry);
    return entry.url;
  }

  put(uri: string, bytes: Uint8Array, mimeType: string, conversationId?: string): string {
    const existing = this.entries.get(uri);
    if (existing) {
      URL.revokeObjectURL(existing.url);
      this.totalBytes -= existing.bytes;
      this.entries.delete(uri);
    }

    const blob = new Blob([bytes as BlobPart], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const size = bytes.byteLength;
    if (size > this.maxBytes) {
      // Do not insert oversized single entries that would be evicted and revoked immediately.
      return url;
    }
    this.entries.set(uri, { url, bytes: size, mimeType, conversationId });
    this.totalBytes += size;
    this.evictIfNeeded();
    return url;
  }

  evictConversationLargeVideos(
    conversationId: string,
    minBytes: number = MOBILE_LARGE_VIDEO_BYTES
  ): number {
    let evicted = 0;
    for (const [uri, entry] of this.entries) {
      if (
        entry.conversationId === conversationId &&
        entry.mimeType.startsWith("video/") &&
        entry.bytes > minBytes
      ) {
        URL.revokeObjectURL(entry.url);
        this.totalBytes -= entry.bytes;
        this.entries.delete(uri);
        evicted += 1;
      }
    }
    return evicted;
  }

  clearAll(): void {
    for (const entry of this.entries.values()) {
      URL.revokeObjectURL(entry.url);
    }
    this.entries.clear();
    this.totalBytes = 0;
  }

  stats(): { entries: number; bytes: number } {
    return { entries: this.entries.size, bytes: this.totalBytes };
  }

  private evictIfNeeded(): void {
    while (
      this.entries.size > 0 &&
      (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      if (oldest) {
        URL.revokeObjectURL(oldest.url);
        this.totalBytes -= oldest.bytes;
      }
      this.entries.delete(oldestKey);
    }
  }
}

export function isZahooMediaUri(url: string | null | undefined): boolean {
  if (!url) return false;
  return (
    url.startsWith("privatetalk-media://") ||
    url.startsWith("zahoo-media://") ||
    url.startsWith("http://privatetalk-media.localhost/") ||
    url.startsWith("https://privatetalk-media.localhost/")
  );
}

function defaultIsMobileViewport(): boolean {
  return typeof window !== "undefined" && window.innerWidth < 768;
}

export const sharedBrowserMediaCache = new BrowserMediaCache(
  defaultIsMobileViewport()
    ? { maxEntries: MOBILE_MEDIA_MAX_ENTRIES, maxBytes: MOBILE_MEDIA_MAX_BYTES }
    : { maxEntries: WIDE_MEDIA_MAX_ENTRIES, maxBytes: WIDE_MEDIA_MAX_BYTES }
);

export function parseConversationIdFromMediaUri(uri: string): string | undefined {
  try {
    const parsed = new URL(uri);
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length === 0) return undefined;
    // Strip leading host-like segments if they slipped into pathname.
    const host = parsed.hostname.toLowerCase();
    if (host === "chat" || host === "bg" || host === "avatar" || host === "localhost") {
      return segments[0] || undefined;
    }
    if (
      segments[0] === "chat" ||
      segments[0] === "bg" ||
      segments[0] === "avatar" ||
      segments[0] === "localhost"
    ) {
      return segments[1] || undefined;
    }
    return segments[0] || undefined;
  } catch {
    return undefined;
  }
}

export function useResolvedMediaUrl(
  url: string | null | undefined,
  options?: { sizeBytes?: number; kind?: "image" | "video" | "file" }
): { src: string | null; loading: boolean; error: boolean } {
  const needsAsyncResolve =
    Boolean(url) &&
    isPwaClient &&
    isZahooMediaUri(url) &&
    typeof zahooClient.loadMediaBlob === "function";

  const [state, setState] = useState<{
    src: string | null;
    loading: boolean;
    error: boolean;
  }>(() => {
    if (!url) return { src: null, loading: false, error: false };
    if (!needsAsyncResolve) return { src: url, loading: false, error: false };
    const cached = sharedBrowserMediaCache.get(url);
    return cached
      ? { src: cached, loading: false, error: false }
      : { src: null, loading: true, error: false };
  });

  useEffect(() => {
    if (!url) {
      setState({ src: null, loading: false, error: false });
      return;
    }

    if (!needsAsyncResolve) {
      setState({ src: url, loading: false, error: false });
      return;
    }

    const cached = sharedBrowserMediaCache.get(url);
    if (cached) {
      setState({ src: cached, loading: false, error: false });
      return;
    }

    let cancelled = false;
    setState({ src: null, loading: true, error: false });

    const load = zahooClient.loadMediaBlob!;
    void load(url)
      .then((result) => {
        if (cancelled) return;
        if (!result) {
          setState({ src: null, loading: false, error: true });
          return;
        }
        const conversationId = parseConversationIdFromMediaUri(url);
        const isLargeVideo =
          options?.kind === "video" &&
          (options.sizeBytes ?? result.bytes.byteLength) > MOBILE_LARGE_VIDEO_BYTES;
        if (isLargeVideo && conversationId && defaultIsMobileViewport()) {
          sharedBrowserMediaCache.evictConversationLargeVideos(
            conversationId,
            MOBILE_LARGE_VIDEO_BYTES
          );
        }
        const blobUrl = sharedBrowserMediaCache.put(
          url,
          result.bytes,
          result.mimeType,
          conversationId
        );
        setState({ src: blobUrl, loading: false, error: false });
      })
      .catch(() => {
        if (!cancelled) {
          setState({ src: null, loading: false, error: true });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [url, needsAsyncResolve, options?.kind, options?.sizeBytes]);

  return state;
}
