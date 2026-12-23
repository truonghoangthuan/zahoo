import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BrowserMediaCache,
  isZahooMediaUri,
  parseConversationIdFromMediaUri,
  MOBILE_LARGE_VIDEO_BYTES,
  MOBILE_MEDIA_MAX_BYTES,
  MOBILE_MEDIA_MAX_ENTRIES,
  WIDE_MEDIA_MAX_BYTES,
  WIDE_MEDIA_MAX_ENTRIES,
} from "./media-url";

describe("isZahooMediaUri", () => {
  it("matches privatetalk-media and zahoo-media URIs", () => {
    expect(isZahooMediaUri("privatetalk-media://localhost/c1/m1")).toBe(true);
    expect(isZahooMediaUri("zahoo-media://chat/c1/m1")).toBe(true);
    expect(isZahooMediaUri("zahoo-media://bg/c1/b1")).toBe(true);
    expect(isZahooMediaUri("zahoo-media://avatar/u1/avatar.png")).toBe(true);
    expect(isZahooMediaUri("http://privatetalk-media.localhost/c1/m1")).toBe(true);
    expect(isZahooMediaUri("https://privatetalk-media.localhost/c1/m1")).toBe(true);
    expect(isZahooMediaUri("https://example.com/image.png")).toBe(false);
    expect(isZahooMediaUri("blob:https://example.com/123")).toBe(false);
    expect(isZahooMediaUri(null)).toBe(false);
    expect(isZahooMediaUri(undefined)).toBe(false);
  });
});

describe("parseConversationIdFromMediaUri", () => {
  it("extracts conversationId for chat, bg, and localhost media URIs", () => {
    expect(parseConversationIdFromMediaUri("zahoo-media://bg/c1/b1")).toBe("c1");
    expect(parseConversationIdFromMediaUri("zahoo-media://chat/c1/m1")).toBe("c1");
    expect(parseConversationIdFromMediaUri("privatetalk-media://localhost/c1/m1")).toBe("c1");
    expect(parseConversationIdFromMediaUri("privatetalk-media://bg/c1/b1")).toBe("c1");
    expect(parseConversationIdFromMediaUri("zahoo-media://avatar/u1/avatar.png")).toBe("u1");
    expect(parseConversationIdFromMediaUri("not a url")).toBeUndefined();
  });
});

describe("BrowserMediaCache", () => {
  let nextBlobId = 0;
  let createObjectURL: ReturnType<typeof vi.fn>;
  let revokeObjectURL: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    nextBlobId = 0;
    createObjectURL = vi.fn(() => `blob:test/${++nextBlobId}`);
    revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL,
      revokeObjectURL,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exports mobile and wide cap constants matching spec", () => {
    expect(MOBILE_MEDIA_MAX_ENTRIES).toBe(32);
    expect(MOBILE_MEDIA_MAX_BYTES).toBe(48 * 1024 * 1024);
    expect(WIDE_MEDIA_MAX_ENTRIES).toBe(64);
    expect(WIDE_MEDIA_MAX_BYTES).toBe(100 * 1024 * 1024);
    expect(MOBILE_LARGE_VIDEO_BYTES).toBe(15 * 1024 * 1024);
  });

  it("enforces entry cap with LRU eviction and revokes evicted blob URLs", () => {
    const cache = new BrowserMediaCache({
      maxEntries: MOBILE_MEDIA_MAX_ENTRIES,
      maxBytes: MOBILE_MEDIA_MAX_BYTES,
    });

    const firstUri = "privatetalk-media://localhost/c1/m0";
    const secondUri = "privatetalk-media://localhost/c1/m1";
    const firstUrl = cache.put(firstUri, new Uint8Array(10), "image/png", "c1");
    const secondUrl = cache.put(secondUri, new Uint8Array(10), "image/png", "c1");

    for (let i = 2; i < MOBILE_MEDIA_MAX_ENTRIES; i++) {
      cache.put(`privatetalk-media://localhost/c1/m${i}`, new Uint8Array(10), "image/png", "c1");
    }

    // Touch firstUri so secondUri becomes the least-recently-used entry.
    expect(cache.get(firstUri)).toBe(firstUrl);

    // Adding one more entry evicts secondUri, not firstUri.
    cache.put("privatetalk-media://localhost/c1/overflow", new Uint8Array(10), "image/png", "c1");

    expect(cache.stats().entries).toBe(MOBILE_MEDIA_MAX_ENTRIES);
    expect(cache.get(secondUri)).toBeNull();
    expect(cache.get(firstUri)).toBe(firstUrl);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith(secondUrl);
  });

  it("enforces byte cap on wide cache with LRU eviction", () => {
    const cache = new BrowserMediaCache({
      maxEntries: WIDE_MEDIA_MAX_ENTRIES,
      maxBytes: WIDE_MEDIA_MAX_BYTES,
    });

    const fortyMiB = 40 * 1024 * 1024;
    const url1 = cache.put("privatetalk-media://localhost/c1/v1", new Uint8Array(fortyMiB), "video/mp4", "c1");
    const url2 = cache.put("privatetalk-media://localhost/c1/v2", new Uint8Array(fortyMiB), "video/mp4", "c1");
    expect(cache.stats()).toEqual({ entries: 2, bytes: fortyMiB * 2 });

    // Adding a third 40 MiB entry exceeds 100 MiB, evicting v1.
    const url3 = cache.put("privatetalk-media://localhost/c1/v3", new Uint8Array(fortyMiB), "video/mp4", "c1");
    expect(cache.stats()).toEqual({ entries: 2, bytes: fortyMiB * 2 });
    expect(cache.get("privatetalk-media://localhost/c1/v1")).toBeNull();
    expect(cache.get("privatetalk-media://localhost/c1/v2")).toBe(url2);
    expect(cache.get("privatetalk-media://localhost/c1/v3")).toBe(url3);
    expect(revokeObjectURL).toHaveBeenCalledWith(url1);
  });

  it("revokes every active blob URL and resets stats on clearAll", () => {
    const cache = new BrowserMediaCache();
    const u1 = cache.put("privatetalk-media://localhost/c1/a", new Uint8Array(100), "image/png", "c1");
    const u2 = cache.put("privatetalk-media://localhost/c2/b", new Uint8Array(200), "image/jpeg", "c2");

    cache.clearAll();

    expect(cache.stats()).toEqual({ entries: 0, bytes: 0 });
    expect(cache.get("privatetalk-media://localhost/c1/a")).toBeNull();
    expect(cache.get("privatetalk-media://localhost/c2/b")).toBeNull();
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(revokeObjectURL).toHaveBeenCalledWith(u1);
    expect(revokeObjectURL).toHaveBeenCalledWith(u2);
  });

  it("evictConversationLargeVideos revokes only videos > minBytes in the target conversation", () => {
    const cache = new BrowserMediaCache({
      maxEntries: WIDE_MEDIA_MAX_ENTRIES,
      maxBytes: WIDE_MEDIA_MAX_BYTES,
    });

    const largeBytes = MOBILE_LARGE_VIDEO_BYTES + 1;
    const exactBytes = MOBILE_LARGE_VIDEO_BYTES;

    const c1LargeVideo = cache.put("privatetalk-media://localhost/c1/big.mp4", new Uint8Array(largeBytes), "video/mp4", "c1");
    const c1ExactVideo = cache.put("privatetalk-media://localhost/c1/exact.mp4", new Uint8Array(exactBytes), "video/mp4", "c1");
    const c1LargeImage = cache.put("privatetalk-media://localhost/c1/big.png", new Uint8Array(largeBytes), "image/png", "c1");
    const c2LargeVideo = cache.put("privatetalk-media://localhost/c2/other.mp4", new Uint8Array(largeBytes), "video/mp4", "c2");

    const evicted = cache.evictConversationLargeVideos("c1", MOBILE_LARGE_VIDEO_BYTES);

    expect(evicted).toBe(1);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith(c1LargeVideo);
    expect(cache.get("privatetalk-media://localhost/c1/big.mp4")).toBeNull();
    expect(cache.get("privatetalk-media://localhost/c1/exact.mp4")).toBe(c1ExactVideo);
    expect(cache.get("privatetalk-media://localhost/c1/big.png")).toBe(c1LargeImage);
    expect(cache.get("privatetalk-media://localhost/c2/other.mp4")).toBe(c2LargeVideo);
    expect(cache.stats().entries).toBe(3);
  });

  it("returns a live uncached blob URL when a single entry exceeds maxBytes", () => {
    const cache = new BrowserMediaCache({
      maxEntries: 4,
      maxBytes: 100,
    });
    const url = cache.put("zahoo-media://chat/c1/huge", new Uint8Array(250), "video/mp4", "c1");
    expect(url).toBe("blob:test/1");
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(cache.stats()).toEqual({ entries: 0, bytes: 0 });
  });
});
