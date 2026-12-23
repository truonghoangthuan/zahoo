import { describe, expect, it, vi } from "vitest";
import {
  handleSendWebPush,
  type PushMutedConversationRow,
  type PushSubscriptionRow,
  type PushUserSettingsRow,
  type SendWebPushDeps,
} from "./core";

const CONV_ID = "11111111-1111-4111-8111-111111111111";
const SENDER_ID = "22222222-2222-4222-8222-222222222222";
const ACTIVE_ID = "33333333-3333-4333-8333-333333333333";
const PERM_MUTED_ID = "44444444-4444-4444-8444-444444444444";
const TIMED_MUTED_FUTURE_ID = "55555555-5555-4555-8555-555555555555";
const TIMED_MUTED_EXPIRED_ID = "66666666-6666-4666-8666-666666666666";
const DND_ACTIVE_ID = "77777777-7777-4777-8777-777777777777";
const SECRET = "test-webhook-secret-value-12345";
const FIXED_NOW = new Date("2026-12-23T12:00:00.000Z");

function toB64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64Url(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

async function hkdfExpandSha256(
  prk: Uint8Array,
  info: Uint8Array,
  length: number
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", prk, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const t = new Uint8Array(await crypto.subtle.sign("HMAC", key, concatBytes(info, new Uint8Array([1]))));
  return t.slice(0, length);
}

async function hkdfExtractSha256(salt: Uint8Array, ikm: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", salt, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, ikm));
}

async function decryptAes128Gcm(
  body: Uint8Array,
  uaPrivateKey: CryptoKey,
  uaPublicRaw: Uint8Array,
  authSecret: Uint8Array
): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0, false);
  expect(rs).toBe(4096);
  const idlen = body[20];
  expect(idlen).toBe(65);
  const asPublicRaw = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);

  const asPubKey = await crypto.subtle.importKey(
    "raw",
    asPublicRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: asPubKey }, uaPrivateKey, 256)
  );

  const prkKey = await hkdfExtractSha256(authSecret, shared);
  const keyInfo = concatBytes(enc.encode("WebPush: info\0"), uaPublicRaw, asPublicRaw);
  const ikm = await hkdfExpandSha256(prkKey, keyInfo, 32);

  const prk = await hkdfExtractSha256(salt, ikm);
  const cek = await hkdfExpandSha256(prk, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdfExpandSha256(prk, enc.encode("Content-Encoding: nonce\0"), 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, aesKey, ciphertext));

  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  expect(padded[end]).toBe(0x02);
  return padded.slice(0, end);
}

async function generateVapidKeys() {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    publicKeyB64Url: toB64Url(pubRaw),
  };
}

async function generateSubscriberKeys() {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  return {
    privateKey: pair.privateKey,
    publicRaw: pubRaw,
    p256dhB64Url: toB64Url(pubRaw),
    authSecret,
    authSecretB64Url: toB64Url(authSecret),
  };
}

function makeWebhookRequest(body: unknown, secret: string | null = SECRET, method = "POST"): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (secret !== null) headers["x-webhook-secret"] = secret;
  return new Request("https://example.supabase.co/functions/v1/send-web-push", {
    method,
    headers,
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}

function makeInsertPayload(overrides?: Record<string, unknown>) {
  return {
    type: "INSERT",
    table: "messages",
    schema: "public",
    record: {
      id: "99999999-9999-4999-8999-999999999999",
      conversation_id: CONV_ID,
      sender_id: SENDER_ID,
      ciphertext: "super-secret-ciphertext-must-never-leak",
      sender_display_name: "Alice Secret",
      body: "plaintext must never leak",
      ...overrides,
    },
  };
}

function makeMockDeps(
  vapid: Awaited<ReturnType<typeof generateVapidKeys>>,
  overrides: Partial<SendWebPushDeps> = {}
): SendWebPushDeps {
  return {
    config: {
      webhookSecret: SECRET,
      vapidSubject: "mailto:admin@example.com",
      vapidPublicKey: vapid.publicKeyB64Url,
      vapidPrivateKey: vapid.privateKey,
      now: () => FIXED_NOW,
    },
    getConversationMembers: vi.fn(async () => [ACTIVE_ID]),
    getMutedConversations: vi.fn(async () => []),
    getUserSettings: vi.fn(async () => []),
    getSubscriptions: vi.fn(async () => []),
    deleteSubscriptions: vi.fn(async () => {}),
    fetchImpl: vi.fn(async () => new Response(null, { status: 201 })),
    ...overrides,
  };
}

describe("send-web-push handleSendWebPush", () => {
  it("fails closed on missing secret config, missing/wrong header, wrong method, and skips non-INSERT/messages", async () => {
    const vapid = await generateVapidKeys();

    // Missing server PUSH_WEBHOOK_SECRET config
    const noConfigDeps = makeMockDeps(vapid, {
      config: {
        webhookSecret: "",
        vapidSubject: "mailto:admin@example.com",
        vapidPublicKey: vapid.publicKeyB64Url,
        vapidPrivateKey: vapid.privateKey,
      },
    });
    const r1 = await handleSendWebPush(makeWebhookRequest(makeInsertPayload()), noConfigDeps);
    expect(r1.status).toBe(401);
    expect(noConfigDeps.getConversationMembers).not.toHaveBeenCalled();

    // Missing x-webhook-secret header
    const deps = makeMockDeps(vapid);
    const r2 = await handleSendWebPush(makeWebhookRequest(makeInsertPayload(), null), deps);
    expect(r2.status).toBe(401);
    expect(deps.getConversationMembers).not.toHaveBeenCalled();

    // Wrong x-webhook-secret header
    const r3 = await handleSendWebPush(makeWebhookRequest(makeInsertPayload(), "wrong-secret"), deps);
    expect(r3.status).toBe(401);
    expect(deps.getConversationMembers).not.toHaveBeenCalled();

    // Non-POST
    const r4 = await handleSendWebPush(makeWebhookRequest(makeInsertPayload(), SECRET, "GET"), deps);
    expect(r4.status).toBe(405);
    expect(deps.getConversationMembers).not.toHaveBeenCalled();

    // Non-INSERT event
    const r5 = await handleSendWebPush(
      makeWebhookRequest({ type: "UPDATE", table: "messages", record: { conversation_id: CONV_ID, sender_id: SENDER_ID } }),
      deps
    );
    expect(r5.status).toBe(200);
    expect(await r5.json()).toEqual({ skipped: true });
    expect(deps.getConversationMembers).not.toHaveBeenCalled();

    // Non-messages table
    const r6 = await handleSendWebPush(
      makeWebhookRequest({ type: "INSERT", table: "profiles", record: { conversation_id: CONV_ID, sender_id: SENDER_ID } }),
      deps
    );
    expect(r6.status).toBe(200);
    expect(await r6.json()).toEqual({ skipped: true });
    expect(deps.getConversationMembers).not.toHaveBeenCalled();
  });

  it("filters sender, permanent mute, future timed mute, active DND, and keeps expired mute + active user", async () => {
    const vapid = await generateVapidKeys();
    const activeSub = await generateSubscriberKeys();
    const expiredMuteSub = await generateSubscriberKeys();

    const muted: PushMutedConversationRow[] = [
      { user_id: PERM_MUTED_ID, conversation_id: CONV_ID, muted_until: null },
      { user_id: TIMED_MUTED_FUTURE_ID, conversation_id: CONV_ID, muted_until: "2026-12-23T13:00:00.000Z" },
      { user_id: TIMED_MUTED_EXPIRED_ID, conversation_id: CONV_ID, muted_until: "2026-12-23T12:00:00.000Z" },
    ];
    const settings: PushUserSettingsRow[] = [
      { user_id: DND_ACTIVE_ID, dnd_until: "2026-12-23T14:00:00.000Z" },
    ];
    const subs: PushSubscriptionRow[] = [
      {
        id: "sub-active",
        user_id: ACTIVE_ID,
        endpoint: "https://push.example.com/active",
        p256dh: activeSub.p256dhB64Url,
        auth_secret: activeSub.authSecretB64Url,
      },
      {
        id: "sub-expired-mute",
        user_id: TIMED_MUTED_EXPIRED_ID,
        endpoint: "https://push.example.com/expired",
        p256dh: expiredMuteSub.p256dhB64Url,
        auth_secret: expiredMuteSub.authSecretB64Url,
      },
    ];

    const getSubscriptions = vi.fn(async (_userIds: string[]) => subs);
    const deps = makeMockDeps(vapid, {
      getConversationMembers: vi.fn(async () => [
        SENDER_ID,
        ACTIVE_ID,
        PERM_MUTED_ID,
        TIMED_MUTED_FUTURE_ID,
        TIMED_MUTED_EXPIRED_ID,
        DND_ACTIVE_ID,
      ]),
      getMutedConversations: vi.fn(async () => muted),
      getUserSettings: vi.fn(async () => settings),
      getSubscriptions,
    });

    const res = await handleSendWebPush(makeWebhookRequest(makeInsertPayload()), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: 2, pruned: 0, failed: 0 });

    const requestedUserIds = getSubscriptions.mock.calls[0][0];
    expect(requestedUserIds.sort()).toEqual([ACTIVE_ID, TIMED_MUTED_EXPIRED_ID].sort());
  });

  it("encrypts zero-plaintext RFC 8291 aes128gcm payload and signs valid ES256 VAPID header", async () => {
    const vapid = await generateVapidKeys();
    const sub = await generateSubscriberKeys();
    const endpoint = "https://fcm.googleapis.com/fcm/send/token-abc";

    let capturedInit: RequestInit | undefined;
    let capturedUrl = "";
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(null, { status: 201 });
    });

    const deps = makeMockDeps(vapid, {
      getSubscriptions: vi.fn(async () => [
        {
          id: "sub-1",
          user_id: ACTIVE_ID,
          endpoint,
          p256dh: sub.p256dhB64Url,
          auth_secret: sub.authSecretB64Url,
        },
      ]),
      fetchImpl: fetchImpl as typeof fetch,
    });

    const res = await handleSendWebPush(makeWebhookRequest(makeInsertPayload()), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: 1, pruned: 0, failed: 0 });
    expect(capturedUrl).toBe(endpoint);

    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("content-encoding")).toBe("aes128gcm");
    expect(headers.get("content-type")).toBe("application/octet-stream");

    // Verify VAPID ES256 JWT
    const auth = headers.get("authorization") ?? "";
    expect(auth.startsWith("vapid t=")).toBe(true);
    const match = auth.match(/^vapid t=([^,]+),\s*k=(.+)$/);
    expect(match).not.toBeNull();
    const jwt = match![1];
    expect(match![2]).toBe(vapid.publicKeyB64Url);

    const [hB64, pB64, sB64] = jwt.split(".");
    const jwtHeader = JSON.parse(new TextDecoder().decode(fromB64Url(hB64)));
    const jwtPayload = JSON.parse(new TextDecoder().decode(fromB64Url(pB64)));
    expect(jwtHeader).toEqual({ typ: "JWT", alg: "ES256" });
    expect(jwtPayload.aud).toBe("https://fcm.googleapis.com");
    expect(jwtPayload.sub).toBe("mailto:admin@example.com");
    expect(jwtPayload.exp).toBe(Math.floor(FIXED_NOW.getTime() / 1000) + 12 * 3600);

    const sigValid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      vapid.publicKey,
      fromB64Url(sB64),
      new TextEncoder().encode(`${hB64}.${pB64}`)
    );
    expect(sigValid).toBe(true);

    // Decrypt RFC 8291 aes128gcm body
    const bodyBytes = new Uint8Array(capturedInit!.body as ArrayBuffer | Uint8Array);
    const plaintext = await decryptAes128Gcm(bodyBytes, sub.privateKey, sub.publicRaw, sub.authSecret);
    const parsed = JSON.parse(new TextDecoder().decode(plaintext));
    expect(parsed).toEqual({ type: "new_message", conversation_id: CONV_ID });
  });

  it("prunes 404/410 subscriptions and isolates 500/network failures", async () => {
    const vapid = await generateVapidKeys();
    const s1 = await generateSubscriberKeys();
    const s2 = await generateSubscriberKeys();
    const s3 = await generateSubscriberKeys();
    const s4 = await generateSubscriberKeys();

    const deleteSubscriptions = vi.fn(async () => {});
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/gone")) return new Response(null, { status: 410 });
      if (url.endsWith("/notfound")) return new Response(null, { status: 404 });
      if (url.endsWith("/err500")) return new Response(null, { status: 500 });
      return new Response(null, { status: 201 });
    });

    const deps = makeMockDeps(vapid, {
      getSubscriptions: vi.fn(async () => [
        { id: "id-ok", user_id: ACTIVE_ID, endpoint: "https://push.example.com/ok", p256dh: s1.p256dhB64Url, auth_secret: s1.authSecretB64Url },
        { id: "id-gone", user_id: ACTIVE_ID, endpoint: "https://push.example.com/gone", p256dh: s2.p256dhB64Url, auth_secret: s2.authSecretB64Url },
        { id: "id-404", user_id: ACTIVE_ID, endpoint: "https://push.example.com/notfound", p256dh: s3.p256dhB64Url, auth_secret: s3.authSecretB64Url },
        { id: "id-500", user_id: ACTIVE_ID, endpoint: "https://push.example.com/err500", p256dh: s4.p256dhB64Url, auth_secret: s4.authSecretB64Url },
      ]),
      deleteSubscriptions,
      fetchImpl: fetchImpl as typeof fetch,
    });

    const res = await handleSendWebPush(makeWebhookRequest(makeInsertPayload()), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: 1, pruned: 2, failed: 1 });
    expect(deleteSubscriptions).toHaveBeenCalledTimes(1);
    expect(deleteSubscriptions.mock.calls[0][0].sort()).toEqual(["id-404", "id-gone"]);
  });
});
