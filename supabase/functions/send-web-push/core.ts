import { buildVapidAuthHeader, encryptWebPushAes128Gcm } from "./webpush.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const textEncoder = new TextEncoder();

export interface PushSubscriptionRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth_secret: string;
}

export interface PushMutedConversationRow {
  user_id: string;
  conversation_id: string;
  muted_until: string | null;
}

export interface PushUserSettingsRow {
  user_id: string;
  dnd_until: string | null;
}

export interface SendWebPushConfig {
  webhookSecret: string;
  vapidSubject: string;
  vapidPublicKey: string;
  vapidPrivateKey: CryptoKey;
  now?: () => Date;
}

export interface SendWebPushDeps {
  config: SendWebPushConfig;
  getConversationMembers(conversationId: string): Promise<string[]>;
  getMutedConversations(
    conversationId: string,
    userIds: string[],
  ): Promise<PushMutedConversationRow[]>;
  getUserSettings(userIds: string[]): Promise<PushUserSettingsRow[]>;
  getSubscriptions(userIds: string[]): Promise<PushSubscriptionRow[]>;
  deleteSubscriptions(ids: string[]): Promise<void>;
  fetchImpl?: typeof fetch;
}

interface WebhookPayload {
  type?: unknown;
  table?: unknown;
  record?: {
    conversation_id?: unknown;
    sender_id?: unknown;
  } | null;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = textEncoder.encode(a);
  const bBytes = textEncoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    const ab = i < aBytes.length ? aBytes[i] : 0;
    const bb = i < bBytes.length ? bBytes[i] : 0;
    diff |= ab ^ bb;
  }
  return diff === 0;
}

function isTimestampInFuture(iso: string | null, nowMs: number): boolean {
  if (iso === null) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > nowMs;
}

export async function handleSendWebPush(
  req: Request,
  deps: SendWebPushDeps,
): Promise<Response> {
  if (req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  const configuredSecret = deps.config.webhookSecret;
  const providedSecret = req.headers.get("x-webhook-secret") ?? "";
  if (
    !configuredSecret ||
    !providedSecret ||
    !constantTimeEqual(configuredSecret, providedSecret)
  ) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  let payload: WebhookPayload;
  try {
    payload = (await req.json()) as WebhookPayload;
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }

  if (payload?.type !== "INSERT" || payload?.table !== "messages") {
    return jsonResponse({ skipped: true }, 200);
  }

  const conversationId = payload.record?.conversation_id;
  const senderId = payload.record?.sender_id;
  if (
    typeof conversationId !== "string" ||
    !UUID_RE.test(conversationId) ||
    typeof senderId !== "string" ||
    !UUID_RE.test(senderId)
  ) {
    return jsonResponse({ error: "invalid_record" }, 400);
  }

  const nowDate = deps.config.now ? deps.config.now() : new Date();
  const nowMs = nowDate.getTime();
  const nowSec = Math.floor(nowMs / 1000);

  const memberIds = await deps.getConversationMembers(conversationId);
  const candidateIds = Array.from(
    new Set(memberIds.filter((id) => id !== senderId)),
  );
  if (candidateIds.length === 0) {
    return jsonResponse({ sent: 0, pruned: 0, failed: 0 }, 200);
  }

  const [mutedRows, settingsRows] = await Promise.all([
    deps.getMutedConversations(conversationId, candidateIds),
    deps.getUserSettings(candidateIds),
  ]);

  const excluded = new Set<string>();
  for (const row of mutedRows) {
    // null muted_until = permanent mute (covers both muted and mentions_only).
    if (row.muted_until === null || isTimestampInFuture(row.muted_until, nowMs)) {
      excluded.add(row.user_id);
    }
  }
  for (const row of settingsRows) {
    if (isTimestampInFuture(row.dnd_until, nowMs)) {
      excluded.add(row.user_id);
    }
  }

  const eligibleUserIds = candidateIds.filter((id) => !excluded.has(id));
  if (eligibleUserIds.length === 0) {
    return jsonResponse({ sent: 0, pruned: 0, failed: 0 }, 200);
  }

  const subscriptions = await deps.getSubscriptions(eligibleUserIds);
  if (subscriptions.length === 0) {
    return jsonResponse({ sent: 0, pruned: 0, failed: 0 }, 200);
  }

  // Strictly zero-plaintext wake-up payload: opaque UUID only.
  const wakePayloadBytes = textEncoder.encode(
    JSON.stringify({
      type: "new_message",
      conversation_id: conversationId,
    }),
  );

  const fetchImpl = deps.fetchImpl ?? fetch;

  const outcomes = await Promise.allSettled(
    subscriptions.map(async (sub) => {
      const [body, authHeader] = await Promise.all([
        encryptWebPushAes128Gcm(wakePayloadBytes, sub.p256dh, sub.auth_secret),
        buildVapidAuthHeader(
          sub.endpoint,
          deps.config.vapidSubject,
          deps.config.vapidPublicKey,
          deps.config.vapidPrivateKey,
          nowSec,
        ),
      ]);

      const res = await fetchImpl(sub.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Encoding": "aes128gcm",
          "TTL": "86400",
          "Urgency": "normal",
          "Authorization": authHeader,
        },
        body,
      });

      if (res.status === 404 || res.status === 410) {
        return { kind: "prune" as const, id: sub.id };
      }
      if (res.ok) {
        return { kind: "sent" as const };
      }
      return { kind: "failed" as const };
    }),
  );

  let sent = 0;
  let failed = 0;
  const prunedIds: string[] = [];

  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      failed++;
      continue;
    }
    if (outcome.value.kind === "sent") {
      sent++;
    } else if (outcome.value.kind === "prune") {
      prunedIds.push(outcome.value.id);
    } else {
      failed++;
    }
  }

  let pruned = 0;
  if (prunedIds.length > 0) {
    try {
      await deps.deleteSubscriptions(prunedIds);
      pruned = prunedIds.length;
    } catch {
      console.error("send-web-push: deleteSubscriptions failed");
      pruned = 0;
    }
  }

  return jsonResponse({ sent, pruned, failed }, 200);
}
