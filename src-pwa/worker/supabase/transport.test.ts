import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SupabaseAuthClient, jwtIsExpiring } from "./auth";
import {
  bytesToPgBytea,
  pgByteaToBytes,
  SupabasePostgrestClient,
} from "./postgrest";
import {
  MAX_AVATAR_DOWNLOAD_BYTES,
  MAX_CHAT_MEDIA_DOWNLOAD_BYTES,
  isCanonicalMessageMediaPath,
  SupabaseStorageClient,
  validateStorageObjectPath,
} from "./storage";
import {
  buildPostgresChangesSubscriptions,
  shouldReconnectOnControlFrame,
  WorkerRealtimeManager,
} from "./realtime";
import { SupabaseError, type SupabaseConfig } from "./types";

const TEST_CONFIG: SupabaseConfig = {
  url: "https://example.supabase.co",
  anonKey: "anon-test-key",
};

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    btoa(JSON.stringify(obj))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.sig`;
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("bytea helpers", () => {
  it("roundtrips \\x hex and decodes base64", () => {
    const sample = new Uint8Array([0x00, 0x0f, 0xab, 0xcd, 0xff]);
    const hex = bytesToPgBytea(sample);
    expect(hex).toBe("\\x000fabcdff");
    expect(pgByteaToBytes(hex)).toEqual(sample);

    const b64 = btoa(String.fromCharCode(...sample));
    expect(pgByteaToBytes(b64)).toEqual(sample);
  });

  it("rejects invalid hex and odd-length hex", () => {
    expect(() => pgByteaToBytes("\\xzzzz")).toThrow(SupabaseError);
    expect(() => pgByteaToBytes("\\xabc")).toThrow(SupabaseError);
    expect(() => pgByteaToBytes("!!!not-base64!!!")).toThrow(SupabaseError);
  });
});

describe("SupabaseAuthClient", () => {
  it("sends synthetic lowercase email on signup/signin and redacts secrets on error", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.endsWith("/auth/v1/signup")) {
        return jsonResponse({
          access_token: "secret-access-token",
          refresh_token: "secret-refresh-token",
          user: { id: "11111111-1111-1111-1111-111111111111" },
        });
      }
      return jsonResponse({ error: "secret-password-echo secret-token-echo" }, 401);
    });

    const auth = new SupabaseAuthClient(TEST_CONFIG, mockFetch as unknown as typeof fetch);

    const tokens = await auth.authSignup("  Alice  ", "derived-super-secret-pw");
    expect(tokens.user_id).toBe("11111111-1111-1111-1111-111111111111");
    expect(calls[0].url).toBe("https://example.supabase.co/auth/v1/signup");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      email: "alice@privatetalk.internal",
      password: "derived-super-secret-pw",
    });
    expect(new Headers(calls[0].init.headers).get("apikey")).toBe("anon-test-key");

    let caught: unknown;
    try {
      await auth.authSignin("Alice", "super-secret-password");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SupabaseError);
    const supErr = caught as SupabaseError;
    expect(supErr.code).toBe("AUTH_REJECTED");
    expect(supErr.message).not.toContain("super-secret-password");
    expect(supErr.message).not.toContain("secret-password-echo");
    expect(supErr.message).not.toContain("secret-token-echo");
  });

  it("maps 400/422 signup error to CONFLICT", async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ msg: "already exists" }, 422));
    const auth = new SupabaseAuthClient(TEST_CONFIG, mockFetch as unknown as typeof fetch);
    await expect(auth.authSignup("alice", "pw")).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("detects tokens within 60s of exp in jwtIsExpiring", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const expired = makeJwt({ exp: nowSec - 10 });
    const expiringSoon = makeJwt({ exp: nowSec + 30 });
    const fresh = makeJwt({ exp: nowSec + 300 });
    expect(jwtIsExpiring(expired, 60)).toBe(true);
    expect(jwtIsExpiring(expiringSoon, 60)).toBe(true);
    expect(jwtIsExpiring(fresh, 60)).toBe(false);
    expect(jwtIsExpiring("local-access-123", 60)).toBe(false);
  });
});

describe("SupabasePostgrestClient", () => {
  it("paginates with Range 0-999, 1000-1999 and stops on partial page", async () => {
    const ranges: string[] = [];
    const page1 = Array.from({ length: 1000 }, (_, i) => ({ id: i }));
    const page2 = Array.from({ length: 5 }, (_, i) => ({ id: 1000 + i }));
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("Range") ?? "";
      ranges.push(range);
      if (range === "0-999") return jsonResponse(page1);
      if (range === "1000-1999") return jsonResponse(page2);
      return jsonResponse([], 416);
    });

    const client = new SupabasePostgrestClient(TEST_CONFIG, mockFetch as unknown as typeof fetch);
    const rows = await client.postgrestGetPaginated<{ id: number }>("messages?order=id.asc", "tok");
    expect(ranges).toEqual(["0-999", "1000-1999"]);
    expect(rows).toHaveLength(1005);
  });

  it("stops cleanly on 416 Range Not Satisfiable after a full page", async () => {
    const ranges: string[] = [];
    const page1 = Array.from({ length: 1000 }, (_, i) => ({ id: i }));
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("Range") ?? "";
      ranges.push(range);
      if (range === "0-999") return jsonResponse(page1);
      return new Response("", { status: 416 });
    });

    const client = new SupabasePostgrestClient(TEST_CONFIG, mockFetch as unknown as typeof fetch);
    const rows = await client.postgrestGetPaginated<{ id: number }>("messages", "tok");
    expect(ranges).toEqual(["0-999", "1000-1999"]);
    expect(rows).toHaveLength(1000);
  });

  it("sends expected payload for fetchUserEncryptedState, upsertUserEncryptedState, push, and bug reports", async () => {
    const requests: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method, headers, body });

      if (url.includes("/rest/v1/user_encrypted_state")) {
        return jsonResponse([
          {
            user_id: "u1",
            version: 2,
            nonce: "\\x0102030405060708090a0b0c",
            ciphertext: "\\xaabbcc",
            signature: "\\x" + "11".repeat(64),
            updated_at: "2026-12-23T00:00:00Z",
          },
        ]);
      }
      if (url.includes("/rest/v1/rpc/upsert_user_encrypted_state")) {
        return jsonResponse([
          {
            applied: true,
            version: 3,
            nonce: "\\x0102030405060708090a0b0c",
            ciphertext: "\\xddeeff",
            signature: "\\x" + "22".repeat(64),
            updated_at: "2026-12-23T00:01:00Z",
          },
        ]);
      }
      if (url.includes("/functions/v1/fetch-link-preview")) {
        return jsonResponse({ preview: { url: "https://example.org", title: "Example" } });
      }
      return new Response(null, { status: 204 });
    });

    const client = new SupabasePostgrestClient(TEST_CONFIG, mockFetch as unknown as typeof fetch);

    const state = await client.fetchUserEncryptedState("tok", "u1");
    expect(state?.version).toBe(2);
    expect(state?.ciphertext).toEqual(new Uint8Array([0xaa, 0xbb, 0xcc]));

    const upsert = await client.upsertUserEncryptedState("tok", "u1", 2, {
      nonce: new Uint8Array(12).fill(1),
      ciphertext: new Uint8Array([0xdd, 0xee, 0xff]),
      signature: new Uint8Array(64).fill(2),
    });
    expect(upsert.applied).toBe(true);
    expect(upsert.version).toBe(3);

    await client.upsertPushSubscription("tok", {
      user_id: "u1",
      endpoint: "https://push.example/sub",
      p256dh: "p256dh-val",
      auth_secret: "auth-val",
      user_agent_label: "Chrome Android",
    });
    await client.deletePushSubscription("tok", "u1", "https://push.example/sub");
    await client.syncPushMutedConversation("tok", "u1", "c1", "2026-12-24T00:00:00Z", true);
    await client.syncPushDnd("tok", "u1", null);
    await client.submitBugReport("tok", "u1", "Title", "Desc", "1.5.0", "Android");
    const preview = await client.fetchLinkPreviewEdge("tok", "https://example.org");
    expect(preview).toEqual({ url: "https://example.org", title: "Example" });

    expect(requests.some((r) => r.url.includes("push_subscriptions?on_conflict=user_id,endpoint"))).toBe(true);
    expect(requests.some((r) => r.method === "DELETE" && r.url.includes("push_subscriptions?user_id=eq.u1"))).toBe(true);
    expect(requests.some((r) => r.url.includes("push_muted_conversations?on_conflict=user_id,conversation_id"))).toBe(true);
    expect(requests.some((r) => r.url.includes("push_user_settings?on_conflict=user_id"))).toBe(true);
    expect(requests.some((r) => r.url.includes("/rest/v1/bug_reports"))).toBe(true);
  });
});

describe("SupabaseStorageClient", () => {
  it("validates storage object paths and canonical media paths", () => {
    expect(() => validateStorageObjectPath("conv-1/msg-1.enc")).not.toThrow();
    expect(isCanonicalMessageMediaPath("conv-1", "msg-1", "conv-1/msg-1.enc")).toBe(true);
    expect(isCanonicalMessageMediaPath("conv-1", "msg-1", "conv-2/msg-1.enc")).toBe(false);

    const badPaths = [
      "",
      "/leading/slash",
      "trailing/slash/",
      "a/../b",
      "a/./b",
      "a//b",
      "a\\b",
      "a?query=1",
      "a#frag",
      "a\nb",
      "a\x00b",
    ];
    for (const p of badPaths) {
      expect(() => validateStorageObjectPath(p)).toThrow(SupabaseError);
    }
  });

  it("rejects downloads exceeding MAX_CHAT_MEDIA_DOWNLOAD_BYTES and MAX_AVATAR_DOWNLOAD_BYTES", async () => {
    const oversizedChatFetch = vi.fn(
      async () =>
        new Response(new Uint8Array(1), {
          status: 200,
          headers: { "Content-Length": String(MAX_CHAT_MEDIA_DOWNLOAD_BYTES + 1) },
        })
    );
    const chatStorage = new SupabaseStorageClient(
      TEST_CONFIG,
      oversizedChatFetch as unknown as typeof fetch
    );
    await expect(
      chatStorage.downloadStorageObject("tok", "chat-media", "c1/m1.enc")
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });

    const oversizedAvatarFetch = vi.fn(
      async () =>
        new Response(new Uint8Array(MAX_AVATAR_DOWNLOAD_BYTES + 1), {
          status: 200,
        })
    );
    const avatarStorage = new SupabaseStorageClient(
      TEST_CONFIG,
      oversizedAvatarFetch as unknown as typeof fetch
    );
    await expect(
      avatarStorage.downloadStorageObject("tok", "avatars", "u1/avatar.png")
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });
});

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  readonly sent: string[] = [];
  readyState = 1; // OPEN
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  triggerOpen(): void {
    this.onopen?.(new Event("open"));
  }

  triggerMessage(data: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }

  triggerClose(): void {
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close"));
  }
}

describe("WorkerRealtimeManager", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("joins realtime:public with user_encrypted_state filter, joins presence, sends track, and ignores phx_close for old room", () => {
    const selfId = "00000000-0000-0000-0000-000000000001";
    const oldRoom = "00000000-0000-0000-0000-0000000000aa";
    const newRoom = "00000000-0000-0000-0000-0000000000bb";

    const subs = buildPostgresChangesSubscriptions(selfId);
    expect(subs).toContainEqual({
      event: "*",
      schema: "public",
      table: "user_encrypted_state",
      filter: `user_id=eq.${selfId}`,
    });

    expect(
      shouldReconnectOnControlFrame(
        { topic: `realtime:room:${oldRoom}`, event: "phx_close" },
        newRoom
      )
    ).toBe(false);
    expect(
      shouldReconnectOnControlFrame(
        { topic: `realtime:room:${newRoom}`, event: "phx_close" },
        newRoom
      )
    ).toBe(true);

    const events: unknown[] = [];
    const manager = new WorkerRealtimeManager({
      createWebSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });
    manager.connect(TEST_CONFIG, selfId, makeJwt({ exp: Math.floor(Date.now() / 1000) + 600 }), {
      onEvent: (ev) => events.push(ev),
    });

    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toBe(
      "wss://example.supabase.co/realtime/v1/websocket?apikey=anon-test-key&vsn=1.0.0"
    );
    ws.triggerOpen();

    const frames = ws.sent.map((s) => JSON.parse(s));
    expect(frames[0].topic).toBe("realtime:public");
    expect(frames[0].event).toBe("phx_join");
    expect(frames[0].payload.config.postgres_changes).toContainEqual({
      event: "*",
      schema: "public",
      table: "user_encrypted_state",
      filter: `user_id=eq.${selfId}`,
    });
    expect(frames[1].topic).toBe("realtime:presence:global");
    expect(frames[1].event).toBe("phx_join");
    expect(frames[2].topic).toBe("realtime:presence:global");
    expect(frames[2].event).toBe("presence");
    expect(frames[2].payload.event).toBe("track");

    manager.setActiveConversation(oldRoom);
    manager.setActiveConversation(newRoom);
    ws.triggerMessage({ topic: `realtime:room:${oldRoom}`, event: "phx_close", payload: {} });
    expect(ws.closed).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(1);
    manager.disconnect();
  });

  it("tracks multi-tab phx_ref leaves without marking peer offline until last ref leaves", () => {
    const selfId = "00000000-0000-0000-0000-000000000001";
    const peerId = "00000000-0000-0000-0000-000000000002";
    const manager = new WorkerRealtimeManager({
      createWebSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });
    manager.connect(TEST_CONFIG, selfId, makeJwt({ exp: Math.floor(Date.now() / 1000) + 600 }));
    const ws = FakeWebSocket.instances[0];
    ws.triggerOpen();

    ws.triggerMessage({
      topic: "realtime:presence:global",
      event: "presence_state",
      payload: {
        [peerId]: {
          metas: [
            { phx_ref: "tab-1", availability: "available", share_last_active: true },
            { phx_ref: "tab-2", availability: "busy", status_note: "Call", share_last_active: true },
          ],
        },
      },
    });
    expect(manager.isUserOnline(peerId)).toBe(true);

    // First tab leaves -> still online via tab-2
    ws.triggerMessage({
      topic: "realtime:presence:global",
      event: "presence_diff",
      payload: {
        joins: {},
        leaves: {
          [peerId]: {
            metas: [{ phx_ref: "tab-1", availability: "available", share_last_active: true }],
          },
        },
      },
    });
    expect(manager.isUserOnline(peerId)).toBe(true);
    expect(manager.getUserPresence(peerId).availability).toBe("busy");

    // Second (last) tab leaves -> offline
    ws.triggerMessage({
      topic: "realtime:presence:global",
      event: "presence_diff",
      payload: {
        joins: {},
        leaves: {
          [peerId]: {
            metas: [{ phx_ref: "tab-2", availability: "busy", share_last_active: true }],
          },
        },
      },
    });
    expect(manager.isUserOnline(peerId)).toBe(false);
    expect(manager.getUserPresence(peerId).availability).toBe("offline");
    manager.disconnect();
  });

  it("reconnectNow() cancels backoff sleep and immediately reopens WebSocket", async () => {
    const selfId = "00000000-0000-0000-0000-000000000001";
    const manager = new WorkerRealtimeManager({
      createWebSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });
    manager.connect(TEST_CONFIG, selfId, makeJwt({ exp: Math.floor(Date.now() / 1000) + 600 }));
    expect(FakeWebSocket.instances).toHaveLength(1);

    FakeWebSocket.instances[0].triggerOpen();
    FakeWebSocket.instances[0].triggerClose();
    // Waiting in backoff; still only 1 instance
    expect(FakeWebSocket.instances).toHaveLength(1);

    manager.reconnectNow();
    await Promise.resolve();
    expect(FakeWebSocket.instances).toHaveLength(2);
    manager.disconnect();
  });

  it("cancels superseded openSocket() when reconnectNow() or disconnect() runs while tokenProvider is pending", async () => {
    const selfId = "00000000-0000-0000-0000-000000000001";
    const freshToken = makeJwt({ exp: Math.floor(Date.now() / 1000) + 600 });
    const expiringToken = makeJwt({ exp: Math.floor(Date.now() / 1000) + 10 });
    const resolvers: Array<(tok: string | null) => void> = [];

    const manager = new WorkerRealtimeManager({
      createWebSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });
    manager.connect(TEST_CONFIG, selfId, expiringToken, {
      tokenProvider: () =>
        new Promise<string | null>((resolve) => {
          resolvers.push(resolve);
        }),
    });

    // First openSocket() is awaiting tokenProvider()
    expect(resolvers).toHaveLength(1);
    expect(FakeWebSocket.instances).toHaveLength(0);

    // Supersede it with reconnectNow()
    manager.reconnectNow();
    expect(resolvers).toHaveLength(2);

    // Resolve the stale first attempt — must NOT open a socket
    resolvers[0](freshToken);
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeWebSocket.instances).toHaveLength(0);

    // Resolve the current second attempt — opens exactly 1 socket
    resolvers[1](freshToken);
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Now test disconnect() during pending refresh on reconnectNow()
    manager.reconnectNow();
    expect(resolvers).toHaveLength(3);
    manager.disconnect();
    resolvers[2](freshToken);
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
