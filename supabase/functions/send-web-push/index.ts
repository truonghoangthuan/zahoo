import {
  handleSendWebPush,
  type PushMutedConversationRow,
  type PushSubscriptionRow,
  type PushUserSettingsRow,
} from "./core.ts";
import { importVapidPrivateKey } from "./webpush.ts";

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim() ?? "";
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function encodeInFilter(ids: string[]): string {
  return `in.(${ids.join(",")})`;
}

async function restGet<T>(
  baseUrl: string,
  serviceRoleKey: string,
  pathWithQuery: string,
): Promise<T[]> {
  const res = await fetch(`${baseUrl}/rest/v1/${pathWithQuery}`, {
    method: "GET",
    headers: {
      "apikey": serviceRoleKey,
      "Authorization": `Bearer ${serviceRoleKey}`,
      "Accept": "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`PostgREST GET failed with status ${res.status}`);
  }
  return (await res.json()) as T[];
}

async function restDelete(
  baseUrl: string,
  serviceRoleKey: string,
  pathWithQuery: string,
): Promise<void> {
  const res = await fetch(`${baseUrl}/rest/v1/${pathWithQuery}`, {
    method: "DELETE",
    headers: {
      "apikey": serviceRoleKey,
      "Authorization": `Bearer ${serviceRoleKey}`,
    },
  });
  if (!res.ok) {
    throw new Error(`PostgREST DELETE failed with status ${res.status}`);
  }
}

const supabaseUrl = requiredEnv("SUPABASE_URL").replace(/\/+$/, "");
const serviceRoleKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY");
const webhookSecret = Deno.env.get("PUSH_WEBHOOK_SECRET")?.trim() ?? "";
const vapidPublicKey = requiredEnv("VAPID_PUBLIC_KEY");
const vapidPrivateKeyRaw = requiredEnv("VAPID_PRIVATE_KEY");
const vapidSubject = requiredEnv("VAPID_SUBJECT");

const vapidPrivateKeyPromise = importVapidPrivateKey(vapidPrivateKeyRaw);

Deno.serve(async (req: Request): Promise<Response> => {
  try {
    const vapidPrivateKey = await vapidPrivateKeyPromise;
    return await handleSendWebPush(req, {
      config: {
        webhookSecret,
        vapidSubject,
        vapidPublicKey,
        vapidPrivateKey,
      },
      async getConversationMembers(conversationId: string): Promise<string[]> {
        const rows = await restGet<{ user_id: string }>(
          supabaseUrl,
          serviceRoleKey,
          `conversation_members?select=user_id&conversation_id=eq.${encodeURIComponent(conversationId)}`,
        );
        return rows.map((r) => r.user_id);
      },
      async getMutedConversations(
        conversationId: string,
        userIds: string[],
      ): Promise<PushMutedConversationRow[]> {
        return restGet<PushMutedConversationRow>(
          supabaseUrl,
          serviceRoleKey,
          `push_muted_conversations?select=user_id,conversation_id,muted_until&conversation_id=eq.${encodeURIComponent(conversationId)}&user_id=${encodeURIComponent(encodeInFilter(userIds))}`,
        );
      },
      async getUserSettings(userIds: string[]): Promise<PushUserSettingsRow[]> {
        return restGet<PushUserSettingsRow>(
          supabaseUrl,
          serviceRoleKey,
          `push_user_settings?select=user_id,dnd_until&user_id=${encodeURIComponent(encodeInFilter(userIds))}`,
        );
      },
      async getSubscriptions(userIds: string[]): Promise<PushSubscriptionRow[]> {
        return restGet<PushSubscriptionRow>(
          supabaseUrl,
          serviceRoleKey,
          `push_subscriptions?select=id,user_id,endpoint,p256dh,auth_secret&user_id=${encodeURIComponent(encodeInFilter(userIds))}`,
        );
      },
      async deleteSubscriptions(ids: string[]): Promise<void> {
        if (ids.length === 0) return;
        await restDelete(
          supabaseUrl,
          serviceRoleKey,
          `push_subscriptions?id=${encodeURIComponent(encodeInFilter(ids))}`,
        );
      },
    });
  } catch (err) {
    console.error(
      "send-web-push error:",
      err instanceof Error ? err.message : "unknown_error",
    );
    return new Response(JSON.stringify({ error: "internal_error" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
