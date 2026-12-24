import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory as FakeIDBFactory } from "fake-indexeddb";
import * as wasmPkg from "../../crates/zahoo-crypto-wasm/pkg-node/zahoo_crypto_wasm.js";
import * as cryptoBridge from "./crypto-bridge";
import {
  initCryptoWasm,
  encryptMessage,
  encryptReaction,
  encryptPollVote,
  encryptUserState,
  signPollClose,
  type WasmCryptoModule,
} from "./crypto-bridge";
import { PwaVault } from "./vault";
import { WorkerRuntime } from "./index";
import { WorkerState } from "./state";
import { handleAuthLockSession, handleAuthRegister } from "./handlers/auth";
import { handleRealtimeFrame } from "./handlers/realtime";
import type {
  ConversationMemberKeyRow,
  ConversationMemberRow,
  ConversationRow,
  MessageReactionRow,
  MessageReadRow,
  MessageRow,
  PinnedMessageRow,
  PollClosureRow,
  PollVoteRow,
  ProfileKeyBackupRow,
  ProfileRow,
  UserEncryptedStateRow,
} from "./supabase/types";

const SUPABASE_URL = "https://mock.supabase.local";
const SUPABASE_ANON = "mock-anon-key";

function bytesToHex(bytes: Uint8Array): string {
  return (
    "\\x" +
    Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
  );
}

function hexToBytes(raw: string): Uint8Array {
  if (raw.startsWith("\\x")) {
    const hex = raw.slice(2);
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
      out[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
    }
    return out;
  }
  return new Uint8Array(Buffer.from(raw, "base64"));
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeFakeJwt(userId: string, expOffsetSecs = 3600): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ sub: userId, exp: Math.floor(Date.now() / 1000) + expOffsetSecs })
  ).toString("base64url");
  return `${header}.${payload}.sig`;
}

interface MockDb {
  users: Map<string, { id: string; email: string; password: string }>;
  tokens: Map<string, string>;
  profiles: Map<string, ProfileRow>;
  keyBackups: Map<string, ProfileKeyBackupRow>;
  contacts: Map<string, Set<string>>;
  conversations: Map<string, ConversationRow>;
  members: ConversationMemberRow[];
  memberKeys: ConversationMemberKeyRow[];
  messages: Map<string, MessageRow>;
  pins: PinnedMessageRow[];
  reactions: MessageReactionRow[];
  pollVotes: PollVoteRow[];
  pollClosures: PollClosureRow[];
  messageReads: MessageReadRow[];
  userStates: Map<string, UserEncryptedStateRow>;
  storage: Map<string, Uint8Array>;
  pushMutedCalls: Array<{ method: string; body?: unknown; query: string }>;
  pushDndCalls: Array<{ body?: unknown }>;
  linkPreviewCalls: number;
  refreshCalls: number;
}

function createMockSupabase() {
  const db: MockDb = {
    users: new Map(),
    tokens: new Map(),
    profiles: new Map(),
    keyBackups: new Map(),
    contacts: new Map(),
    conversations: new Map(),
    members: [],
    memberKeys: [],
    messages: new Map(),
    pins: [],
    reactions: [],
    pollVotes: [],
    pollClosures: [],
    messageReads: [],
    userStates: new Map(),
    storage: new Map(),
    pushMutedCalls: [],
    pushDndCalls: [],
    linkPreviewCalls: 0,
    refreshCalls: 0,
  };

  let tokenSeq = 1;

  function serializeProfile(p: ProfileRow) {
    return {
      ...p,
      public_enc_key: bytesToHex(p.public_enc_key),
      public_sign_key: bytesToHex(p.public_sign_key),
    };
  }

  function serializeConv(c: ConversationRow) {
    return {
      ...c,
      topic_nonce: c.topic_nonce ? bytesToHex(c.topic_nonce) : null,
      topic_ciphertext: c.topic_ciphertext ? bytesToHex(c.topic_ciphertext) : null,
      topic_signature: c.topic_signature ? bytesToHex(c.topic_signature) : null,
      bg_nonce: c.bg_nonce ? bytesToHex(c.bg_nonce) : null,
      bg_ciphertext: c.bg_ciphertext ? bytesToHex(c.bg_ciphertext) : null,
      bg_signature: c.bg_signature ? bytesToHex(c.bg_signature) : null,
    };
  }

  function serializeMsg(m: MessageRow) {
    return {
      ...m,
      nonce: m.nonce ? bytesToHex(m.nonce) : null,
      ciphertext: m.ciphertext ? bytesToHex(m.ciphertext) : null,
      signature: m.signature ? bytesToHex(m.signature) : null,
    };
  }

  function serializeKey(k: ConversationMemberKeyRow) {
    return {
      ...k,
      ephemeral_pub_key: bytesToHex(k.ephemeral_pub_key),
      nonce: bytesToHex(k.nonce),
      wrapped_key: bytesToHex(k.wrapped_key),
      signature: bytesToHex(k.signature),
    };
  }

  function parseEq(val: string | null): string | null {
    return val && val.startsWith("eq.") ? val.slice(3) : null;
  }

  function parseIn(val: string | null): string[] | null {
    if (!val || !val.startsWith("in.(") || !val.endsWith(")")) return null;
    return val.slice(4, -1).split(",").filter(Boolean);
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const authHeader = headers.get("Authorization") ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    const callerId = db.tokens.get(bearer) ?? null;
    const path = url.pathname;

    // Auth endpoints
    if (path === "/auth/v1/signup") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { email: string; password: string };
      for (const u of db.users.values()) {
        if (u.email === body.email) return jsonResp({ error: "exists" }, 422);
      }
      const id = crypto.randomUUID();
      db.users.set(id, { id, email: body.email, password: body.password });
      const access = makeFakeJwt(id, 3600);
      const refresh = `rt-${tokenSeq++}-${id}`;
      db.tokens.set(access, id);
      db.tokens.set(refresh, id);
      return jsonResp({ user: { id }, access_token: access, refresh_token: refresh });
    }

    if (path === "/auth/v1/token") {
      const grant = url.searchParams.get("grant_type");
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        email?: string;
        password?: string;
        refresh_token?: string;
      };
      if (grant === "password") {
        const user = Array.from(db.users.values()).find(
          (u) => u.email === body.email && u.password === body.password
        );
        if (!user) return jsonResp({ error: "invalid" }, 401);
        const access = makeFakeJwt(user.id, 3600);
        const refresh = `rt-${tokenSeq++}-${user.id}`;
        db.tokens.set(access, user.id);
        db.tokens.set(refresh, user.id);
        return jsonResp({ user: { id: user.id }, access_token: access, refresh_token: refresh });
      }
      if (grant === "refresh_token") {
        db.refreshCalls++;
        const uid = body.refresh_token ? db.tokens.get(body.refresh_token) : null;
        if (!uid) return jsonResp({ error: "expired" }, 401);
        const access = makeFakeJwt(uid, 3600);
        const refresh = `rt-${tokenSeq++}-${uid}`;
        db.tokens.set(access, uid);
        db.tokens.set(refresh, uid);
        return jsonResp({ user: { id: uid }, access_token: access, refresh_token: refresh });
      }
    }

    // Edge Function: fetch-link-preview
    if (path === "/functions/v1/fetch-link-preview") {
      db.linkPreviewCalls++;
      const body = JSON.parse(String(init?.body ?? "{}")) as { url: string };
      return jsonResp({
        preview: {
          url: body.url,
          title: "Example Title",
          description: "Example Description",
          site_name: "example.com",
        },
      });
    }

    // Storage
    if (path.startsWith("/storage/v1/object/")) {
      const rest = path.slice("/storage/v1/object/".length);
      if (method === "POST") {
        const raw = init?.body;
        let buf: Uint8Array;
        if (raw instanceof Uint8Array) buf = new Uint8Array(raw);
        else if (raw instanceof ArrayBuffer) buf = new Uint8Array(raw);
        else buf = new Uint8Array();
        db.storage.set(rest, buf);
        return jsonResp({ Key: rest });
      }
      if (method === "GET") {
        const found = db.storage.get(rest);
        if (!found) return jsonResp({ error: "not found" }, 404);
        return new Response(new Uint8Array(found), { status: 200 });
      }
      if (method === "DELETE") {
        db.storage.delete(rest);
        return jsonResp({ ok: true });
      }
    }

    // REST tables
    if (path === "/rest/v1/profiles") {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string | null>;
        const now = new Date().toISOString();
        const row: ProfileRow = {
          id: body.id!,
          username: body.username!,
          display_name: body.display_name!,
          avatar_path: body.avatar_path ?? null,
          public_enc_key: hexToBytes(body.public_enc_key!),
          public_sign_key: hexToBytes(body.public_sign_key!),
          share_last_active: true,
          last_active_at: now,
          created_at: now,
          updated_at: now,
        };
        db.profiles.set(row.id, row);
        return jsonResp([serializeProfile(row)], 201);
      }
      if (method === "GET") {
        const idEq = parseEq(url.searchParams.get("id"));
        const idIn = parseIn(url.searchParams.get("id"));
        const list = Array.from(db.profiles.values()).filter((p) => {
          if (idEq) return p.id === idEq;
          if (idIn) return idIn.includes(p.id);
          return true;
        });
        return jsonResp(list.map(serializeProfile));
      }
      if (method === "PATCH") {
        const idEq = parseEq(url.searchParams.get("id"));
        const existing = idEq ? db.profiles.get(idEq) : null;
        if (!existing) return jsonResp([], 404);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const updated: ProfileRow = {
          ...existing,
          display_name:
            typeof body.display_name === "string" ? body.display_name : existing.display_name,
          avatar_path:
            typeof body.avatar_path === "string" ? body.avatar_path : existing.avatar_path,
          updated_at: new Date().toISOString(),
        };
        db.profiles.set(updated.id, updated);
        return jsonResp([serializeProfile(updated)]);
      }
    }

    if (path === "/rest/v1/profile_key_backups") {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
        const row: ProfileKeyBackupRow = {
          id: body.id,
          wrapped_priv_keys: hexToBytes(body.wrapped_priv_keys),
          kdf_salt: hexToBytes(body.kdf_salt),
          updated_at: new Date().toISOString(),
        };
        db.keyBackups.set(row.id, row);
        return jsonResp({}, 201);
      }
      if (method === "GET") {
        const idEq = parseEq(url.searchParams.get("id"));
        const row = idEq ? db.keyBackups.get(idEq) : null;
        if (!row) return jsonResp([]);
        return jsonResp([
          {
            ...row,
            wrapped_priv_keys: bytesToHex(row.wrapped_priv_keys),
            kdf_salt: bytesToHex(row.kdf_salt),
          },
        ]);
      }
    }

    if (path === "/rest/v1/contacts" && method === "GET") {
      const uid = parseEq(url.searchParams.get("user_id")) ?? callerId;
      const set = (uid ? db.contacts.get(uid) : null) ?? new Set<string>();
      return jsonResp(Array.from(set).map((contact_id) => ({ contact_id })));
    }

    if (path === "/rest/v1/contact_requests" && method === "GET") {
      return jsonResp([]);
    }

    if (path === "/rest/v1/blocked_users" && method === "GET") {
      return jsonResp([]);
    }

    if (path === "/rest/v1/conversations" && method === "GET") {
      const idEq = parseEq(url.searchParams.get("id"));
      const pairEq = parseEq(url.searchParams.get("direct_pair_key"));
      const list = Array.from(db.conversations.values()).filter((c) => {
        if (idEq) return c.id === idEq;
        if (pairEq) return c.direct_pair_key === pairEq;
        return true;
      });
      return jsonResp(list.map(serializeConv));
    }

    if (path === "/rest/v1/conversation_members" && method === "GET") {
      const cidEq = parseEq(url.searchParams.get("conversation_id"));
      const cidIn = parseIn(url.searchParams.get("conversation_id"));
      const list = db.members.filter((m) => {
        if (cidEq) return m.conversation_id === cidEq;
        if (cidIn) return cidIn.includes(m.conversation_id);
        return true;
      });
      return jsonResp(list);
    }

    if (path === "/rest/v1/conversation_member_keys" && method === "GET") {
      const cidEq = parseEq(url.searchParams.get("conversation_id"));
      const cidIn = parseIn(url.searchParams.get("conversation_id"));
      const recEq = parseEq(url.searchParams.get("recipient_id"));
      const list = db.memberKeys
        .filter((k) => {
          if (cidEq && k.conversation_id !== cidEq) return false;
          if (cidIn && !cidIn.includes(k.conversation_id)) return false;
          if (recEq && k.recipient_id !== recEq) return false;
          return true;
        })
        .sort((a, b) => a.epoch - b.epoch);
      return jsonResp(list.map(serializeKey));
    }

    if (path === "/rest/v1/messages") {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const now = new Date().toISOString();
        const row: MessageRow = {
          id: body.id as string,
          conversation_id: body.conversation_id as string,
          sender_id: body.sender_id as string,
          epoch: body.epoch as number,
          nonce: typeof body.nonce === "string" ? hexToBytes(body.nonce) : null,
          ciphertext: typeof body.ciphertext === "string" ? hexToBytes(body.ciphertext) : null,
          signature: typeof body.signature === "string" ? hexToBytes(body.signature) : null,
          media_object_path: (body.media_object_path as string | null) ?? null,
          is_edited: false,
          edited_at: null,
          is_removed: false,
          removed_at: null,
          expires_at: (body.expires_at as string | null) ?? null,
          created_at: now,
        };
        db.messages.set(row.id, row);
        return jsonResp([serializeMsg(row)], 201);
      }
      if (method === "GET") {
        const cidEq = parseEq(url.searchParams.get("conversation_id"));
        const idEq = parseEq(url.searchParams.get("id"));
        const idIn = parseIn(url.searchParams.get("id"));
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
        const order = url.searchParams.get("order") ?? "created_at.desc,id.desc";
        let list = Array.from(db.messages.values()).filter((m) => {
          if (cidEq && m.conversation_id !== cidEq) return false;
          if (idEq && m.id !== idEq) return false;
          if (idIn && !idIn.includes(m.id)) return false;
          return true;
        });
        if (order.startsWith("created_at.desc")) {
          list.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
        } else {
          list.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
        }
        if (Number.isFinite(limit)) list = list.slice(0, limit);
        return jsonResp(list.map(serializeMsg));
      }
      if (method === "PATCH") {
        const idEq = parseEq(url.searchParams.get("id"));
        const row = idEq ? db.messages.get(idEq) : null;
        if (!row) return jsonResp([], 403);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
        const updated: MessageRow = {
          ...row,
          nonce: hexToBytes(body.nonce),
          ciphertext: hexToBytes(body.ciphertext),
          signature: hexToBytes(body.signature),
          is_edited: true,
          edited_at: body.edited_at ?? new Date().toISOString(),
        };
        db.messages.set(updated.id, updated);
        return jsonResp([serializeMsg(updated)]);
      }
    }

    if (path === "/rest/v1/pinned_messages") {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          conversation_id: string;
          message_id: string;
          pinned_by: string;
        };
        db.pins = db.pins.filter(
          (p) => !(p.conversation_id === body.conversation_id && p.message_id === body.message_id)
        );
        const row: PinnedMessageRow = { ...body, pinned_at: new Date().toISOString() };
        db.pins.push(row);
        return jsonResp([row]);
      }
      if (method === "DELETE") {
        const cidEq = parseEq(url.searchParams.get("conversation_id"));
        const midEq = parseEq(url.searchParams.get("message_id"));
        db.pins = db.pins.filter(
          (p) => !(p.conversation_id === cidEq && p.message_id === midEq)
        );
        return jsonResp({});
      }
      if (method === "GET") {
        const cidEq = parseEq(url.searchParams.get("conversation_id"));
        return jsonResp(db.pins.filter((p) => !cidEq || p.conversation_id === cidEq));
      }
    }

    if (path === "/rest/v1/message_reactions") {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const row: MessageReactionRow = {
          conversation_id: body.conversation_id as string,
          message_id: body.message_id as string,
          user_id: body.user_id as string,
          epoch: body.epoch as number,
          nonce: hexToBytes(body.nonce as string),
          ciphertext: hexToBytes(body.ciphertext as string),
          signature: hexToBytes(body.signature as string),
          updated_at: body.updated_at as string,
        };
        db.reactions = db.reactions.filter(
          (r) =>
            !(
              r.conversation_id === row.conversation_id &&
              r.message_id === row.message_id &&
              r.user_id === row.user_id
            )
        );
        db.reactions.push(row);
        return jsonResp({}, 201);
      }
      if (method === "DELETE") {
        const cidEq = parseEq(url.searchParams.get("conversation_id"));
        const midEq = parseEq(url.searchParams.get("message_id"));
        const uidEq = parseEq(url.searchParams.get("user_id"));
        db.reactions = db.reactions.filter(
          (r) => !(r.conversation_id === cidEq && r.message_id === midEq && r.user_id === uidEq)
        );
        return jsonResp({});
      }
      if (method === "GET") {
        const cidEq = parseEq(url.searchParams.get("conversation_id"));
        const midIn = parseIn(url.searchParams.get("message_id"));
        const list = db.reactions.filter(
          (r) => (!cidEq || r.conversation_id === cidEq) && (!midIn || midIn.includes(r.message_id))
        );
        return jsonResp(
          list.map((r) => ({
            ...r,
            nonce: bytesToHex(r.nonce),
            ciphertext: bytesToHex(r.ciphertext),
            signature: bytesToHex(r.signature),
          }))
        );
      }
    }

    if (path === "/rest/v1/poll_votes") {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const row: PollVoteRow = {
          conversation_id: body.conversation_id as string,
          message_id: body.message_id as string,
          user_id: body.user_id as string,
          epoch: body.epoch as number,
          nonce: hexToBytes(body.nonce as string),
          ciphertext: hexToBytes(body.ciphertext as string),
          signature: hexToBytes(body.signature as string),
          updated_at: body.updated_at as string,
        };
        db.pollVotes = db.pollVotes.filter(
          (v) =>
            !(
              v.conversation_id === row.conversation_id &&
              v.message_id === row.message_id &&
              v.user_id === row.user_id
            )
        );
        db.pollVotes.push(row);
        return jsonResp({}, 201);
      }
      if (method === "DELETE") {
        const cidEq = parseEq(url.searchParams.get("conversation_id"));
        const midEq = parseEq(url.searchParams.get("message_id"));
        const uidEq = parseEq(url.searchParams.get("user_id"));
        db.pollVotes = db.pollVotes.filter(
          (v) => !(v.conversation_id === cidEq && v.message_id === midEq && v.user_id === uidEq)
        );
        return jsonResp({});
      }
      if (method === "GET") {
        const cidEq = parseEq(url.searchParams.get("conversation_id"));
        const midIn = parseIn(url.searchParams.get("message_id"));
        const list = db.pollVotes.filter(
          (v) => (!cidEq || v.conversation_id === cidEq) && (!midIn || midIn.includes(v.message_id))
        );
        return jsonResp(
          list.map((v) => ({
            ...v,
            nonce: bytesToHex(v.nonce),
            ciphertext: bytesToHex(v.ciphertext),
            signature: bytesToHex(v.signature),
          }))
        );
      }
    }

    if (path === "/rest/v1/poll_closures") {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        db.pollClosures.push({
          conversation_id: body.conversation_id as string,
          message_id: body.message_id as string,
          closed_by: body.closed_by as string,
          epoch: body.epoch as number,
          signature: hexToBytes(body.signature as string),
          closed_at: body.closed_at as string,
        });
        return jsonResp({}, 201);
      }
      if (method === "GET") {
        const cidEq = parseEq(url.searchParams.get("conversation_id"));
        const midIn = parseIn(url.searchParams.get("message_id"));
        const list = db.pollClosures.filter(
          (c) => (!cidEq || c.conversation_id === cidEq) && (!midIn || midIn.includes(c.message_id))
        );
        return jsonResp(list.map((c) => ({ ...c, signature: bytesToHex(c.signature) })));
      }
    }

    if (path === "/rest/v1/message_reads" && method === "GET") {
      const cidEq = parseEq(url.searchParams.get("conversation_id"));
      const midIn = parseIn(url.searchParams.get("message_id"));
      const list = db.messageReads.filter(
        (r) => (!cidEq || r.conversation_id === cidEq) && (!midIn || midIn.includes(r.message_id))
      );
      return jsonResp(list);
    }
    if (path === "/rest/v1/message_reads" && method === "POST") {
      return jsonResp({}, 201);
    }

    if (path === "/rest/v1/push_muted_conversations") {
      db.pushMutedCalls.push({
        method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        query: url.search,
      });
      return jsonResp({}, 204);
    }

    if (path === "/rest/v1/push_user_settings") {
      db.pushDndCalls.push({
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return jsonResp({}, 204);
    }

    if (path === "/rest/v1/user_encrypted_state" && method === "GET") {
      const uid = parseEq(url.searchParams.get("user_id"));
      const row = uid ? db.userStates.get(uid) : null;
      if (!row) return jsonResp([]);
      return jsonResp([
        {
          ...row,
          nonce: bytesToHex(row.nonce),
          ciphertext: bytesToHex(row.ciphertext),
          signature: bytesToHex(row.signature),
        },
      ]);
    }

    // RPCs
    if (path === "/rest/v1/rpc/send_contact_request") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { target_username: string };
      const target = Array.from(db.profiles.values()).find(
        (p) => p.username.toLowerCase() === body.target_username.toLowerCase()
      );
      if (!target || !callerId) return jsonResp({ error: "USER_NOT_FOUND" }, 404);
      const a = db.contacts.get(callerId) ?? new Set<string>();
      a.add(target.id);
      db.contacts.set(callerId, a);
      const b = db.contacts.get(target.id) ?? new Set<string>();
      b.add(callerId);
      db.contacts.set(target.id, b);
      return jsonResp({ status: "accepted", profile: serializeProfile(target) });
    }

    if (path === "/rest/v1/rpc/create_conversation_with_keys") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        conv_id: string;
        p_is_group: boolean;
        p_name: string | null;
        p_direct_pair_key: string | null;
        p_member_ids: string[];
        p_wrapped_keys: Array<{
          recipient_id: string;
          ephemeral_pub_key_b64: string;
          nonce_b64: string;
          wrapped_key_b64: string;
          signature_b64: string;
        }>;
      };
      const now = new Date().toISOString();
      const conv: ConversationRow = {
        id: body.conv_id,
        is_group: body.p_is_group,
        name: body.p_name,
        direct_pair_key: body.p_direct_pair_key,
        host_id: body.p_is_group ? callerId : null,
        current_epoch: 1,
        needs_rekey: false,
        avatar_path: null,
        topic_epoch: null,
        topic_updated_by: null,
        topic_nonce: null,
        topic_ciphertext: null,
        topic_signature: null,
        topic_updated_at: null,
        disappearing_ttl_seconds: null,
        disappearing_updated_by: null,
        disappearing_updated_at: null,
        bg_id: null,
        bg_epoch: null,
        bg_updated_by: null,
        bg_object_path: null,
        bg_nonce: null,
        bg_ciphertext: null,
        bg_signature: null,
        bg_updated_at: null,
        created_at: now,
        updated_at: now,
      };
      db.conversations.set(conv.id, conv);
      for (const uid of body.p_member_ids) {
        db.members.push({
          conversation_id: conv.id,
          user_id: uid,
          joined_at: now,
          added_by: callerId!,
        });
      }
      for (const wk of body.p_wrapped_keys) {
        db.memberKeys.push({
          conversation_id: conv.id,
          epoch: 1,
          recipient_id: wk.recipient_id,
          distributor_id: callerId!,
          ephemeral_pub_key: hexToBytes(wk.ephemeral_pub_key_b64),
          nonce: hexToBytes(wk.nonce_b64),
          wrapped_key: hexToBytes(wk.wrapped_key_b64),
          signature: hexToBytes(wk.signature_b64),
          created_at: now,
        });
      }
      return jsonResp(serializeConv(conv));
    }

    if (path === "/rest/v1/rpc/list_conversations_for_user") {
      const myCids = new Set(
        db.members.filter((m) => m.user_id === callerId).map((m) => m.conversation_id)
      );
      const list = Array.from(db.conversations.values()).filter((c) => myCids.has(c.id));
      return jsonResp(list.map(serializeConv));
    }

    if (path === "/rest/v1/rpc/add_group_member_with_keys") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        p_conversation_id: string;
        p_target_user_id: string;
        p_wrapped_keys: Array<{
          epoch: number;
          recipient_id: string;
          ephemeral_pub_key_b64: string;
          nonce_b64: string;
          wrapped_key_b64: string;
          signature_b64: string;
        }>;
      };
      const now = new Date().toISOString();
      db.members.push({
        conversation_id: body.p_conversation_id,
        user_id: body.p_target_user_id,
        joined_at: now,
        added_by: callerId!,
      });
      for (const wk of body.p_wrapped_keys) {
        db.memberKeys.push({
          conversation_id: body.p_conversation_id,
          epoch: wk.epoch,
          recipient_id: wk.recipient_id,
          distributor_id: callerId!,
          ephemeral_pub_key: hexToBytes(wk.ephemeral_pub_key_b64),
          nonce: hexToBytes(wk.nonce_b64),
          wrapped_key: hexToBytes(wk.wrapped_key_b64),
          signature: hexToBytes(wk.signature_b64),
          created_at: now,
        });
      }
      return jsonResp({});
    }

    if (path === "/rest/v1/rpc/remove_or_leave_group_member") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        conv_id: string;
        target_user_id: string;
        new_epoch: number | null;
        new_wrapped_keys: Array<{
          recipient_id: string;
          ephemeral_pub_key_b64: string;
          nonce_b64: string;
          wrapped_key_b64: string;
          signature_b64: string;
        }>;
      };
      const conv = db.conversations.get(body.conv_id);
      if (!conv) return jsonResp({ error: "not found" }, 404);
      db.members = db.members.filter(
        (m) => !(m.conversation_id === body.conv_id && m.user_id === body.target_user_id)
      );
      if (body.new_epoch !== null) {
        conv.current_epoch = body.new_epoch;
        const now = new Date().toISOString();
        for (const wk of body.new_wrapped_keys) {
          db.memberKeys.push({
            conversation_id: body.conv_id,
            epoch: body.new_epoch,
            recipient_id: wk.recipient_id,
            distributor_id: callerId!,
            ephemeral_pub_key: hexToBytes(wk.ephemeral_pub_key_b64),
            nonce: hexToBytes(wk.nonce_b64),
            wrapped_key: hexToBytes(wk.wrapped_key_b64),
            signature: hexToBytes(wk.signature_b64),
            created_at: now,
          });
        }
      }
      return jsonResp({});
    }

    if (path === "/rest/v1/rpc/remove_sent_message") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { msg_id: string };
      const msg = db.messages.get(body.msg_id);
      if (!msg || msg.sender_id !== callerId) return jsonResp({}, 403);
      const mediaPath = msg.media_object_path;
      msg.is_removed = true;
      msg.removed_at = new Date().toISOString();
      msg.nonce = null;
      msg.ciphertext = null;
      msg.signature = null;
      msg.media_object_path = null;
      return jsonResp(mediaPath);
    }

    if (path === "/rest/v1/rpc/remove_sent_messages_batch") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        p_conversation_id: string;
        p_message_ids: string[];
      };
      const removed: Array<{ id: string; media_object_path: string | null }> = [];
      for (const id of body.p_message_ids) {
        const msg = db.messages.get(id);
        if (msg && msg.conversation_id === body.p_conversation_id && msg.sender_id === callerId) {
          removed.push({ id, media_object_path: msg.media_object_path });
          msg.is_removed = true;
          msg.removed_at = new Date().toISOString();
          msg.nonce = null;
          msg.ciphertext = null;
          msg.signature = null;
          msg.media_object_path = null;
        }
      }
      return jsonResp(removed);
    }

    if (path === "/rest/v1/rpc/get_latest_messages_for_user") {
      const myCids = new Set(
        db.members.filter((m) => m.user_id === callerId).map((m) => m.conversation_id)
      );
      const latest = new Map<string, MessageRow>();
      for (const m of db.messages.values()) {
        if (!myCids.has(m.conversation_id)) continue;
        const cur = latest.get(m.conversation_id);
        if (!cur || m.created_at > cur.created_at) latest.set(m.conversation_id, m);
      }
      return jsonResp(Array.from(latest.values()).map(serializeMsg));
    }

    if (
      path === "/rest/v1/rpc/get_unread_counts" ||
      path === "/rest/v1/rpc/count_unread_after_watermarks"
    ) {
      return jsonResp([]);
    }

    if (
      path === "/rest/v1/rpc/mark_conversation_read_up_to" ||
      path === "/rest/v1/rpc/mark_all_conversations_read"
    ) {
      return jsonResp(0);
    }

    if (path === "/rest/v1/rpc/set_conversation_background") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        p_conv_id: string;
        p_bg_id: string | null;
        p_bg_epoch: number | null;
        p_bg_object_path: string | null;
        p_bg_nonce: string | null;
        p_bg_ciphertext: string | null;
        p_bg_signature: string | null;
      };
      const conv = db.conversations.get(body.p_conv_id);
      if (!conv) return jsonResp({ error: "not found" }, 404);
      conv.bg_id = body.p_bg_id;
      conv.bg_epoch = body.p_bg_epoch;
      conv.bg_updated_by = body.p_bg_id ? callerId! : null;
      conv.bg_object_path = body.p_bg_object_path;
      conv.bg_nonce = body.p_bg_nonce ? hexToBytes(body.p_bg_nonce) : null;
      conv.bg_ciphertext = body.p_bg_ciphertext ? hexToBytes(body.p_bg_ciphertext) : null;
      conv.bg_signature = body.p_bg_signature ? hexToBytes(body.p_bg_signature) : null;
      conv.bg_updated_at = body.p_bg_id ? new Date().toISOString() : null;
      return jsonResp(serializeConv(conv));
    }

    if (path === "/rest/v1/rpc/upsert_user_encrypted_state") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        p_expected_version: number;
        p_nonce: string;
        p_ciphertext: string;
        p_signature: string;
      };
      const existing = db.userStates.get(callerId!);
      const curVer = existing?.version ?? 0;
      if (curVer !== body.p_expected_version) {
        return jsonResp([
          {
            applied: false,
            version: curVer,
            nonce: existing ? bytesToHex(existing.nonce) : null,
            ciphertext: existing ? bytesToHex(existing.ciphertext) : null,
            signature: existing ? bytesToHex(existing.signature) : null,
            updated_at: existing?.updated_at ?? null,
          },
        ]);
      }
      const next: UserEncryptedStateRow = {
        user_id: callerId!,
        version: curVer + 1,
        nonce: hexToBytes(body.p_nonce),
        ciphertext: hexToBytes(body.p_ciphertext),
        signature: hexToBytes(body.p_signature),
        updated_at: new Date().toISOString(),
      };
      db.userStates.set(callerId!, next);
      return jsonResp([{ applied: true, version: next.version }]);
    }

    return jsonResp({ ok: true });
  };

  return { db, fetchImpl };
}

function makeRuntime(
  fetchImpl: typeof fetch,
  vault: PwaVault,
  events: Array<{ event: string; payload: unknown }> = [],
  nowFn: () => number = () => Date.now()
): WorkerRuntime {
  return new WorkerRuntime({
    supabaseConfig: { url: SUPABASE_URL, anonKey: SUPABASE_ANON },
    vault,
    fetchImpl,
    createWebSocket: () =>
      ({
        readyState: 3,
        send: () => {},
        close: () => {},
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
      }) as unknown as WebSocket,
    onEvent: (event, payload) => events.push({ event, payload }),
    now: nowFn,
  });
}

describe("WorkerRuntime integration & adversarial suite", { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await initCryptoWasm(wasmPkg as unknown as WasmCryptoModule);
  });

  let mock: ReturnType<typeof createMockSupabase>;
  let aliceVault: PwaVault;
  let bobVault: PwaVault;
  let carolVault: PwaVault;
  let aliceEvents: Array<{ event: string; payload: unknown }>;
  let fakeNowMs: number;

  beforeEach(async () => {
    mock = createMockSupabase();
    aliceVault = await PwaVault.open({ idb: new FakeIDBFactory() });
    bobVault = await PwaVault.open({ idb: new FakeIDBFactory() });
    carolVault = await PwaVault.open({ idb: new FakeIDBFactory() });
    aliceEvents = [];
    fakeNowMs = Date.now();
  });

  it("registers, restores unlocked with default idle_lock_minutes=0, locks/zeroes keys, auto-locks after idle timeout, unlocks, and logs out", async () => {
    const rt = makeRuntime(mock.fetchImpl, aliceVault, aliceEvents, () => fakeNowMs);

    const profile = await rt.dispatch("auth_register", {
      username: "alice",
      password: "strong-password-1",
      displayName: "Alice",
    });
    expect((profile as { username: string }).username).toBe("alice");

    const prefs = (await rt.dispatch("preferences_get", {})) as { idle_lock_minutes: number };
    expect(prefs.idle_lock_minutes).toBe(0);

    // Restoring in a fresh runtime opens directly unlocked.
    const rt2 = makeRuntime(mock.fetchImpl, aliceVault, aliceEvents, () => fakeNowMs);
    const restored = (await rt2.dispatch("auth_restore_session", {})) as { status: string };
    expect(restored.status).toBe("unlocked");

    const note = (await rt2.dispatch("conversation_open_note_to_self", {})) as { id: string };
    await rt2.dispatch("message_send", { conversationId: note.id, text: "secret searchable text" });

    // Lock zeroes in-RAM keys, clears search index, emits session:locked, blocks handlers.
    const locked = (await rt2.dispatch("auth_lock_session", {})) as { status: string };
    expect(locked.status).toBe("locked");
    expect(aliceEvents.some((e) => e.event === "session:locked")).toBe(true);
    expect(rt2.getDebugState().hasRawPrivateKeys).toBe(false);
    expect(rt2.getDebugState().epochKeyCacheSize).toBe(0);
    expect(rt2.getDebugState().searchIndexHits("secret")).toBe(0);

    await expect(
      rt2.dispatch("message_list", { conversationId: note.id })
    ).rejects.toMatchObject({ code: "SESSION_LOCKED" });
    await expect(
      rt2.dispatch("message_send", { conversationId: note.id, text: "nope" })
    ).rejects.toMatchObject({ code: "SESSION_LOCKED" });
    await expect(
      rt2.dispatch("load_media_blob", { uri: `zahoo-media://chat/${note.id}/fake` })
    ).rejects.toMatchObject({ code: "SESSION_LOCKED" });

    // Wrong password fails closed without unlocking.
    await expect(
      rt2.dispatch("auth_unlock_session", { password: "wrong-password" })
    ).rejects.toBeTruthy();
    expect(rt2.getDebugState().hasRawPrivateKeys).toBe(false);

    // Correct password re-runs Argon2id and unlocks.
    const unlocked = (await rt2.dispatch("auth_unlock_session", {
      password: "strong-password-1",
    })) as { status: string };
    expect(unlocked.status).toBe("unlocked");
    expect(rt2.getDebugState().hasRawPrivateKeys).toBe(true);

    // Enabling idleLockMinutes=5 and advancing clock 5m01s auto-locks on restore and notifyAppVisibility.
    await rt2.dispatch("preferences_update", { idleLockMinutes: 5 });
    fakeNowMs += 5 * 60_000 + 1_000;
    await rt2.dispatch("notify_app_visibility", { visible: true });
    expect(rt2.getDebugState().hasRawPrivateKeys).toBe(false);

    const rt3 = makeRuntime(mock.fetchImpl, aliceVault, aliceEvents, () => fakeNowMs);
    const autoLocked = (await rt3.dispatch("auth_restore_session", {})) as { status: string };
    expect(autoLocked.status).toBe("locked");

    // Logout wipes vault and returns unauthenticated on next restore.
    await rt3.dispatch("auth_unlock_session", { password: "strong-password-1" });
    await rt3.dispatch("auth_logout", {});
    const afterLogout = (await rt3.dispatch("auth_restore_session", {})) as { status: string };
    expect(afterLogout.status).toBe("unauthenticated");
  });

  it("handles E2EE messaging, reply, edit, remove, batch remove, forward, pin, reaction, poll, and inline .mov media", async () => {
    const alice = makeRuntime(mock.fetchImpl, aliceVault);
    const bob = makeRuntime(mock.fetchImpl, bobVault);

    await alice.dispatch("auth_register", { username: "alice", password: "pw1", displayName: "Alice" });
    const bobProf = (await bob.dispatch("auth_register", { username: "bob", password: "pw2", displayName: "Bob" })) as { id: string };
    await alice.dispatch("contact_add_by_username", { username: "bob" });

    const group = (await alice.dispatch("conversation_create_group", {
      name: "Core",
      memberUserIds: [bobProf.id],
    })) as { id: string; current_epoch: number };
    expect(group.current_epoch).toBe(1);

    const msg1 = (await alice.dispatch("message_send", {
      conversationId: group.id,
      text: "hello bob",
    })) as { id: string; status: string; text: string };
    expect(msg1.status).toBe("verified");
    expect(msg1.text).toBe("hello bob");

    // Reply
    const reply = (await bob.dispatch("message_send", {
      conversationId: group.id,
      text: "hi alice",
      replyToMessageId: msg1.id,
      replyQuoteText: "hello bob",
    })) as { id: string; reply_to: { message_id: string } };
    expect(reply.reply_to.message_id).toBe(msg1.id);

    // Edit reply preserves reply_to_message_id and quoted_text
    const editedReply = (await bob.dispatch("message_edit", {
      messageId: reply.id,
      newText: "hi alice edited",
    })) as { text: string; is_edited: boolean; reply_to: { message_id: string; quoted_text: string } | null };
    expect(editedReply.is_edited).toBe(true);
    expect(editedReply.text).toBe("hi alice edited");
    expect(editedReply.reply_to?.message_id).toBe(msg1.id);
    expect(editedReply.reply_to?.quoted_text).toBe("hello bob");

    // Edit
    const edited = (await alice.dispatch("message_edit", {
      messageId: msg1.id,
      newText: "hello bob edited",
    })) as { text: string; is_edited: boolean };
    expect(edited.is_edited).toBe(true);
    expect(edited.text).toBe("hello bob edited");

    // Pin / Unpin
    const pinned = (await alice.dispatch("message_pin", {
      conversationId: group.id,
      messageId: msg1.id,
    })) as { message_id: string };
    expect(pinned.message_id).toBe(msg1.id);
    await alice.dispatch("message_unpin", { conversationId: group.id, messageId: msg1.id });

    // Reaction toggle
    const rx = (await bob.dispatch("message_toggle_reaction", {
      conversationId: group.id,
      messageId: msg1.id,
      emoji: "👍",
    })) as Array<{ emoji: string; count: number }>;
    expect(rx[0]).toMatchObject({ emoji: "👍", count: 1 });

    // Poll create, vote, close
    const pollMsg = (await alice.dispatch("poll_create", {
      conversationId: group.id,
      question: "Lunch?",
      options: ["Sushi", "Tacos"],
      allowMultiple: false,
    })) as { id: string; poll: { question: string } };
    expect(pollMsg.poll.question).toBe("Lunch?");

    const voted = (await bob.dispatch("poll_vote", {
      conversationId: group.id,
      messageId: pollMsg.id,
      optionIndices: [1],
    })) as { total_voters: number; options: Array<{ vote_count: number }> };
    expect(voted.total_voters).toBe(1);
    expect(voted.options[1].vote_count).toBe(1);

    const closed = (await alice.dispatch("poll_close", {
      conversationId: group.id,
      messageId: pollMsg.id,
    })) as { is_closed: boolean };
    expect(closed.is_closed).toBe(true);

    // Inline .mov media with dimensions & spoiler
    const movBytes = new Uint8Array([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74]);
    const staged = (await alice.dispatch("attachment_stage_pasted_bytes", {
      bytes: movBytes,
      fileName: "clip.mov",
      mimeType: "video/quicktime",
    })) as { paste_id: string };

    const mediaMsg = (await alice.dispatch("message_send", {
      conversationId: group.id,
      pastedBlobId: staged.paste_id,
      attachmentIsSpoiler: true,
      attachmentWidth: 1080,
      attachmentHeight: 1920,
    })) as {
      id: string;
      attachment: { mime_type: string; kind: string; is_spoiler: boolean; width: number; height: number; media_url: string };
    };
    expect(mediaMsg.attachment.mime_type).toBe("video/quicktime");
    expect(mediaMsg.attachment.kind).toBe("video");
    expect(mediaMsg.attachment.is_spoiler).toBe(true);
    expect(mediaMsg.attachment.width).toBe(1080);
    expect(mediaMsg.attachment.height).toBe(1920);
    expect(mediaMsg.attachment.media_url).toBe(`zahoo-media://chat/${group.id}/${mediaMsg.id}`);

    const blob = (await bob.dispatch("load_media_blob", {
      uri: mediaMsg.attachment.media_url,
    })) as { bytes: Uint8Array; mimeType: string };
    expect(blob.mimeType).toBe("video/quicktime");
    expect(Array.from(blob.bytes)).toEqual(Array.from(movBytes));

    // Forward to Alice's note-to-self
    const note = (await alice.dispatch("conversation_open_note_to_self", {})) as { id: string };
    const fwd = (await alice.dispatch("message_forward", {
      sourceConversationId: group.id,
      messageIds: [msg1.id],
      targetConversationId: note.id,
    })) as Array<{ is_forwarded: boolean; text: string }>;
    expect(fwd[0].is_forwarded).toBe(true);
    expect(fwd[0].text).toBe("hello bob edited");

    // Remove & batch remove
    const removed = (await alice.dispatch("message_remove", { messageId: msg1.id })) as {
      is_removed: boolean;
      status: string;
    };
    expect(removed.is_removed).toBe(true);
    expect(removed.status).toBe("removed");

    const extra1 = (await alice.dispatch("message_send", { conversationId: group.id, text: "x1" })) as { id: string };
    const extra2 = (await alice.dispatch("message_send", { conversationId: group.id, text: "x2" })) as { id: string };
    const batch = (await alice.dispatch("message_remove_batch", {
      conversationId: group.id,
      messageIds: [extra1.id, extra2.id],
    })) as { removed_ids: string[] };
    expect(batch.removed_ids).toHaveLength(2);
  });

  it("fails closed on tampered ciphertext, bad Ed25519 signature, self-reply, cross-conversation reply, and media SHA-256 mismatch", async () => {
    const alice = makeRuntime(mock.fetchImpl, aliceVault);
    await alice.dispatch("auth_register", { username: "alice", password: "pw1", displayName: "Alice" });
    const convA = (await alice.dispatch("conversation_open_note_to_self", {})) as { id: string };
    const convB = (await alice.dispatch("conversation_create_group", {
      name: "Other",
      memberUserIds: [],
    })) as { id: string };

    const msgCipher = (await alice.dispatch("message_send", { conversationId: convA.id, text: "good1" })) as { id: string };
    const msgSig = (await alice.dispatch("message_send", { conversationId: convA.id, text: "good2" })) as { id: string };
    const msgInB = (await alice.dispatch("message_send", { conversationId: convB.id, text: "in B" })) as { id: string };

    // Tamper ciphertext
    const rowCipher = mock.db.messages.get(msgCipher.id)!;
    rowCipher.ciphertext![0] ^= 0xff;

    // Tamper Ed25519 signature
    const rowSig = mock.db.messages.get(msgSig.id)!;
    rowSig.signature![0] ^= 0xff;

    // Craft self-referential reply and cross-conversation reply signed properly with Alice's real keys
    const selfReplyId = crypto.randomUUID();
    const crossReplyId = crypto.randomUUID();
    const rawKeys = alice.getRawKeysForTest()!;
    const epochKey = alice.getEpochKeyForTest(convA.id, 1)!;

    const selfPayload = encryptMessage(
      convA.id,
      selfReplyId,
      1,
      { text: "self", reply_to_message_id: selfReplyId },
      epochKey,
      rawKeys.ed25519Priv
    );
    mock.db.messages.set(selfReplyId, {
      id: selfReplyId,
      conversation_id: convA.id,
      sender_id: rawKeys.userId,
      epoch: 1,
      nonce: selfPayload.nonce,
      ciphertext: selfPayload.ciphertext,
      signature: selfPayload.signature,
      media_object_path: null,
      is_edited: false,
      edited_at: null,
      is_removed: false,
      removed_at: null,
      expires_at: null,
      created_at: new Date(Date.now() + 1000).toISOString(),
    });

    const crossPayload = encryptMessage(
      convA.id,
      crossReplyId,
      1,
      { text: "cross", reply_to_message_id: msgInB.id },
      epochKey,
      rawKeys.ed25519Priv
    );
    mock.db.messages.set(crossReplyId, {
      id: crossReplyId,
      conversation_id: convA.id,
      sender_id: rawKeys.userId,
      epoch: 1,
      nonce: crossPayload.nonce,
      ciphertext: crossPayload.ciphertext,
      signature: crossPayload.signature,
      media_object_path: null,
      is_edited: false,
      edited_at: null,
      is_removed: false,
      removed_at: null,
      expires_at: null,
      created_at: new Date(Date.now() + 2000).toISOString(),
    });

    const list = (await alice.dispatch("message_list", { conversationId: convA.id })) as Array<{
      id: string;
      status: string;
      text: string | null;
      attachment: unknown;
    }>;

    for (const id of [msgCipher.id, msgSig.id, selfReplyId, crossReplyId]) {
      const m = list.find((item) => item.id === id)!;
      expect(m.status).toBe("verification_failed");
      expect(m.text).toBeNull();
      expect(m.attachment).toBeNull();
    }

    // Tamper media ciphertext -> loadMediaBlob rejects with VERIFICATION_FAILED
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const staged = (await alice.dispatch("attachment_stage_pasted_bytes", {
      bytes: pngBytes,
      fileName: "a.png",
      mimeType: "image/png",
    })) as { paste_id: string };
    const mediaMsg = (await alice.dispatch("message_send", {
      conversationId: convA.id,
      pastedBlobId: staged.paste_id,
    })) as { id: string; attachment: { media_url: string } };

    const storageKey = `chat-media/${convA.id}/${mediaMsg.id}.enc`;
    const enc = mock.db.storage.get(storageKey)!;
    enc[0] ^= 0xff;
    mock.db.storage.set(storageKey, enc);

    await expect(
      alice.dispatch("load_media_blob", { uri: mediaMsg.attachment.media_url })
    ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
  });

  it("rotates group epoch keys on add and host removal", async () => {
    const alice = makeRuntime(mock.fetchImpl, aliceVault);
    const bob = makeRuntime(mock.fetchImpl, bobVault);
    const carol = makeRuntime(mock.fetchImpl, carolVault);

    await alice.dispatch("auth_register", { username: "alice", password: "pw1", displayName: "Alice" });
    const bobProf = (await bob.dispatch("auth_register", { username: "bob", password: "pw2", displayName: "Bob" })) as { id: string };
    const carolProf = (await carol.dispatch("auth_register", { username: "carol", password: "pw3", displayName: "Carol" })) as { id: string };
    await alice.dispatch("contact_add_by_username", { username: "bob" });
    await alice.dispatch("contact_add_by_username", { username: "carol" });

    const group = (await alice.dispatch("conversation_create_group", {
      name: "Team",
      memberUserIds: [bobProf.id],
    })) as { id: string; current_epoch: number };
    expect(group.current_epoch).toBe(1);

    await alice.dispatch("conversation_add_group_member", {
      conversationId: group.id,
      contactUserId: carolProf.id,
    });
    const carolKeys = mock.db.memberKeys.filter(
      (k) => k.conversation_id === group.id && k.recipient_id === carolProf.id
    );
    expect(carolKeys.map((k) => k.epoch)).toContain(1);

    const afterRemove = (await alice.dispatch("conversation_remove_group_member", {
      conversationId: group.id,
      targetUserId: bobProf.id,
    })) as { current_epoch: number };
    expect(afterRemove.current_epoch).toBe(2);

    const epoch2Recipients = mock.db.memberKeys
      .filter((k) => k.conversation_id === group.id && k.epoch === 2)
      .map((k) => k.recipient_id);
    expect(epoch2Recipients).toContain(carolProf.id);
    expect(epoch2Recipients).not.toContain(bobProf.id);

    // Carol leaving evicts epochKeyCache & persisted epoch_keys for that conversation
    await carol.dispatch("conversation_leave_group", { conversationId: group.id });
    expect(carol.getEpochKeyForTest(group.id, 1)).toBeNull();
    expect(carol.getEpochKeyForTest(group.id, 2)).toBeNull();
    const carolStored = await carolVault.loadSession();
    expect(carolStored?.epoch_keys[group.id]).toBeUndefined();
  });

  it("gates link_preview_fetch behind generate_link_previews preference and persists flags across restore", async () => {
    const alice = makeRuntime(mock.fetchImpl, aliceVault);
    await alice.dispatch("auth_register", { username: "alice", password: "pw1", displayName: "Alice" });

    // Default off -> returns null without hitting Edge Function
    const off = await alice.dispatch("link_preview_fetch", { url: "https://example.com" });
    expect(off).toBeNull();
    expect(mock.db.linkPreviewCalls).toBe(0);

    // Enable -> calls Edge Function and persists across worker restart
    await alice.dispatch("preferences_update", {
      generateLinkPreviews: true,
      sendReadReceipts: false,
      showTypingIndicators: false,
      notificationPrivacy: "full_preview",
      shareLastActive: false,
    });
    const on = (await alice.dispatch("link_preview_fetch", { url: "https://example.com" })) as {
      title: string;
    };
    expect(on.title).toBe("Example Title");
    expect(mock.db.linkPreviewCalls).toBe(1);

    // Lock gate blocks preferences_update
    await alice.dispatch("auth_lock_session", {});
    await expect(
      alice.dispatch("preferences_update", { generateLinkPreviews: false })
    ).rejects.toMatchObject({ code: "SESSION_LOCKED" });

    // Restore in a fresh runtime preserves all preference flags
    const alice2 = makeRuntime(mock.fetchImpl, aliceVault);
    await alice2.dispatch("auth_restore_session", {});
    await alice2.dispatch("auth_unlock_session", { password: "pw1" });
    const restoredPrefs = (await alice2.dispatch("preferences_get", {})) as {
      generate_link_previews: boolean;
      send_read_receipts: boolean;
      show_typing_indicators: boolean;
      notification_privacy: string;
      share_last_active: boolean;
    };
    expect(restoredPrefs.generate_link_previews).toBe(true);
    expect(restoredPrefs.send_read_receipts).toBe(false);
    expect(restoredPrefs.show_typing_indicators).toBe(false);
    expect(restoredPrefs.notification_privacy).toBe("full_preview");
    expect(restoredPrefs.share_last_active).toBe(false);
  });

  it("signs poll_close with Ed25519 and verifies closed_by_id", async () => {
    const alice = makeRuntime(mock.fetchImpl, aliceVault);
    const aliceProf = (await alice.dispatch("auth_register", {
      username: "alice",
      password: "pw1",
      displayName: "Alice",
    })) as { id: string };
    const conv = (await alice.dispatch("conversation_create_group", {
      name: "Poll Group",
      memberUserIds: [],
    })) as { id: string; current_epoch: number };
    const pollMsg = (await alice.dispatch("poll_create", {
      conversationId: conv.id,
      question: "Ship?",
      options: ["Yes", "No"],
      allowMultiple: false,
    })) as { id: string };

    const closed = (await alice.dispatch("poll_close", {
      conversationId: conv.id,
      messageId: pollMsg.id,
    })) as { is_closed: boolean; closed_by_id: string | null; closed_at: string | null };

    expect(closed.is_closed).toBe(true);
    expect(closed.closed_by_id).toBe(aliceProf.id);
    expect(closed.closed_at).toBeTruthy();

    const closureRow = mock.db.pollClosures.find((c) => c.message_id === pollMsg.id)!;
    expect(closureRow).toBeDefined();
    expect(closureRow.signature.length).toBe(64);
    expect(closureRow.signature.some((b) => b !== 0)).toBe(true);

    const aliceDbProfile = mock.db.profiles.get(aliceProf.id)!;
    expect(
      wasmPkg.verify_poll_close(
        conv.id,
        pollMsg.id,
        aliceProf.id,
        closureRow.epoch,
        aliceDbProfile.public_sign_key,
        closureRow.signature
      )
    ).toBe(true);
  });

  it("fails closed when server returns invalid, zero, wrong-epoch, or wrong-signer poll_closures", async () => {
    const alice = makeRuntime(mock.fetchImpl, aliceVault);
    const bob = makeRuntime(mock.fetchImpl, bobVault);

    const aliceProf = (await alice.dispatch("auth_register", {
      username: "alice",
      password: "pw1",
      displayName: "Alice",
    })) as { id: string };
    await bob.dispatch("auth_register", {
      username: "bob",
      password: "pw2",
      displayName: "Bob",
    });
    const bobKeys = bob.getRawKeysForTest()!;
    const conv = (await alice.dispatch("conversation_create_group", {
      name: "Adversarial Poll",
      memberUserIds: [],
    })) as { id: string; current_epoch: number };
    const pollMsg = (await alice.dispatch("poll_create", {
      conversationId: conv.id,
      question: "Safe?",
      options: ["A", "B"],
      allowMultiple: false,
    })) as { id: string };

    const aliceKeys = alice.getRawKeysForTest()!;

    // Case 1: 64 all-zero bytes signature
    mock.db.pollClosures = [
      {
        conversation_id: conv.id,
        message_id: pollMsg.id,
        closed_by: aliceProf.id,
        epoch: 1,
        signature: new Uint8Array(64),
        closed_at: new Date().toISOString(),
      },
    ];
    let list = (await alice.dispatch("message_list", { conversationId: conv.id })) as Array<{
      id: string;
      poll: { is_closed: boolean; closed_by_id: string | null; closed_at: string | null } | null;
    }>;
    let poll = list.find((m) => m.id === pollMsg.id)!.poll!;
    expect(poll.is_closed).toBe(false);
    expect(poll.closed_by_id).toBeNull();
    expect(poll.closed_at).toBeNull();

    // Case 2: wrong-epoch signature (signed for epoch 2, row claims epoch 1)
    const wrongEpochSig = wasmPkg.sign_poll_close(
      conv.id,
      pollMsg.id,
      aliceProf.id,
      2,
      aliceKeys.ed25519Priv
    );
    mock.db.pollClosures = [
      {
        conversation_id: conv.id,
        message_id: pollMsg.id,
        closed_by: aliceProf.id,
        epoch: 1,
        signature: wrongEpochSig,
        closed_at: new Date().toISOString(),
      },
    ];
    list = (await alice.dispatch("message_list", { conversationId: conv.id })) as Array<{
      id: string;
      poll: { is_closed: boolean; closed_by_id: string | null; closed_at: string | null } | null;
    }>;
    poll = list.find((m) => m.id === pollMsg.id)!.poll!;
    expect(poll.is_closed).toBe(false);
    expect(poll.closed_by_id).toBeNull();
    expect(poll.closed_at).toBeNull();

    // Case 3: another user's signature (signed by Bob, row claims closed_by Alice)
    const wrongSignerSig = wasmPkg.sign_poll_close(
      conv.id,
      pollMsg.id,
      aliceProf.id,
      1,
      bobKeys.ed25519Priv
    );
    mock.db.pollClosures = [
      {
        conversation_id: conv.id,
        message_id: pollMsg.id,
        closed_by: aliceProf.id,
        epoch: 1,
        signature: wrongSignerSig,
        closed_at: new Date().toISOString(),
      },
    ];
    list = (await alice.dispatch("message_list", { conversationId: conv.id })) as Array<{
      id: string;
      poll: { is_closed: boolean; closed_by_id: string | null; closed_at: string | null } | null;
    }>;
    poll = list.find((m) => m.id === pollMsg.id)!.poll!;
    expect(poll.is_closed).toBe(false);
    expect(poll.closed_by_id).toBeNull();
    expect(poll.closed_at).toBeNull();
  });

  describe("realtime dispatch & locked-state gating", () => {
    function createMockWsHarness() {
      let currentWs: {
        readyState: number;
        send: (data: string) => void;
        close: () => void;
        onopen: (() => void) | null;
        onmessage: ((ev: { data: string }) => void) | null;
        onerror: (() => void) | null;
        onclose: (() => void) | null;
      } | null = null;
      const sent: string[] = [];

      const createWebSocket = () => {
        const ws = {
          readyState: 1,
          send: (data: string) => sent.push(data),
          close: () => {
            ws.readyState = 3;
          },
          onopen: null as (() => void) | null,
          onmessage: null as ((ev: { data: string }) => void) | null,
          onerror: null as (() => void) | null,
          onclose: null as (() => void) | null,
        };
        currentWs = ws;
        return ws as unknown as WebSocket;
      };

      const deliver = (frame: Record<string, unknown>) => {
        currentWs?.onmessage?.({ data: JSON.stringify(frame) });
      };

      return { createWebSocket, deliver, sent, getWs: () => currentWs };
    }

    async function waitForEvent(
      events: Array<{ event: string; payload: unknown }>,
      name: string,
      timeoutMs = 1500
    ): Promise<{ event: string; payload: unknown }> {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const found = events.find((e) => e.event === name);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for event: ${name}`);
    }

    it("emits realtime:typing_changed on broadcast typing frame", async () => {
      const harness = createMockWsHarness();
      const events: Array<{ event: string; payload: unknown }> = [];
      const alice = new WorkerRuntime({
        supabaseConfig: { url: SUPABASE_URL, anonKey: SUPABASE_ANON },
        vault: aliceVault,
        fetchImpl: mock.fetchImpl,
        createWebSocket: harness.createWebSocket,
        onEvent: (event, payload) => events.push({ event, payload }),
      });

      await alice.dispatch("auth_register", {
        username: "alice",
        password: "pw1",
        displayName: "Alice",
      });
      await new Promise((r) => setTimeout(r, 10));
      const convId = crypto.randomUUID();
      const bobId = crypto.randomUUID();

      harness.deliver({
        topic: `realtime:room:${convId}`,
        event: "broadcast",
        payload: {
          type: "broadcast",
          event: "typing",
          payload: {
            conversation_id: convId,
            user_id: bobId,
            display_name: "Bob",
            is_typing: true,
          },
        },
      });

      const ev = await waitForEvent(events, "realtime:typing_changed");
      expect(ev.payload).toEqual({
        conversation_id: convId,
        typing_users: [{ user_id: bobId, display_name: "Bob" }],
      });
    });

    it("handles postgres_changes messages INSERT and DELETE", async () => {
      const harness = createMockWsHarness();
      const events: Array<{ event: string; payload: unknown }> = [];
      const alice = new WorkerRuntime({
        supabaseConfig: { url: SUPABASE_URL, anonKey: SUPABASE_ANON },
        vault: aliceVault,
        fetchImpl: mock.fetchImpl,
        createWebSocket: harness.createWebSocket,
        onEvent: (event, payload) => events.push({ event, payload }),
      });
      const bob = makeRuntime(mock.fetchImpl, bobVault);

      await alice.dispatch("auth_register", { username: "alice", password: "pw1", displayName: "Alice" });
      const bobProf = (await bob.dispatch("auth_register", {
        username: "bob",
        password: "pw2",
        displayName: "Bob",
      })) as { id: string };
      await alice.dispatch("contact_add_by_username", { username: "bob" });
      const group = (await alice.dispatch("conversation_create_group", {
        name: "RT Group",
        memberUserIds: [bobProf.id],
      })) as { id: string };
      await new Promise((r) => setTimeout(r, 10));

      const sent = (await bob.dispatch("message_send", {
        conversationId: group.id,
        text: "incoming realtime",
      })) as { id: string };

      events.length = 0;
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: {
          data: {
            table: "messages",
            type: "INSERT",
            record: {
              id: sent.id,
              conversation_id: group.id,
              sender_id: bobProf.id,
            },
          },
        },
      });

      const upsert = await waitForEvent(events, "realtime:message_upsert");
      expect(upsert.payload).toMatchObject({
        id: sent.id,
        conversation_id: group.id,
        status: "verified",
        text: "incoming realtime",
      });

      // Now DELETE the message
      events.length = 0;
      mock.db.messages.delete(sent.id);
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: {
          data: {
            table: "messages",
            type: "DELETE",
            old_record: {
              id: sent.id,
              conversation_id: group.id,
            },
          },
        },
      });

      const expired = await waitForEvent(events, "realtime:messages_expired");
      expect(expired.payload).toEqual({
        conversation_id: group.id,
        message_ids: [sent.id],
      });
      const deleted = await waitForEvent(events, "realtime:message_deleted");
      expect(deleted.payload).toEqual({
        message_id: sent.id,
        conversation_id: group.id,
      });
      const pinsChanged = await waitForEvent(events, "realtime:pins_changed");
      expect(pinsChanged.payload).toEqual({ conversation_id: group.id });
      const convUpdated = await waitForEvent(events, "realtime:conversation_updated");
      expect((convUpdated.payload as { id: string }).id).toBe(group.id);
    });

    it("handles message_reactions, poll_votes, poll_closures (fail-closed), and pinned_messages", async () => {
      const harness = createMockWsHarness();
      const events: Array<{ event: string; payload: unknown }> = [];
      const alice = new WorkerRuntime({
        supabaseConfig: { url: SUPABASE_URL, anonKey: SUPABASE_ANON },
        vault: aliceVault,
        fetchImpl: mock.fetchImpl,
        createWebSocket: harness.createWebSocket,
        onEvent: (event, payload) => events.push({ event, payload }),
      });
      const bob = makeRuntime(mock.fetchImpl, bobVault);

      const aliceProf = (await alice.dispatch("auth_register", {
        username: "alice",
        password: "pw1",
        displayName: "Alice",
      })) as { id: string };
      const bobProf = (await bob.dispatch("auth_register", {
        username: "bob",
        password: "pw2",
        displayName: "Bob",
      })) as { id: string };
      await alice.dispatch("contact_add_by_username", { username: "bob" });
      const group = (await alice.dispatch("conversation_create_group", {
        name: "RT Interactive",
        memberUserIds: [bobProf.id],
      })) as { id: string };
      const pollMsg = (await alice.dispatch("poll_create", {
        conversationId: group.id,
        question: "Pizza?",
        options: ["Yes", "No"],
        allowMultiple: false,
      })) as { id: string };
      await new Promise((r) => setTimeout(r, 10));

      const bobKeys = bob.getRawKeysForTest()!;
      const ek = alice.getEpochKeyForTest(group.id, 1)!;

      // Reaction
      const encRx = encryptReaction(
        group.id,
        pollMsg.id,
        bobProf.id,
        1,
        { emojis: ["🔥"] },
        ek,
        bobKeys.ed25519Priv
      );
      mock.db.reactions.push({
        conversation_id: group.id,
        message_id: pollMsg.id,
        user_id: bobProf.id,
        epoch: 1,
        nonce: encRx.nonce,
        ciphertext: encRx.ciphertext,
        signature: encRx.signature,
        updated_at: new Date().toISOString(),
      });
      events.length = 0;
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: {
          data: {
            table: "message_reactions",
            type: "INSERT",
            record: { conversation_id: group.id, message_id: pollMsg.id },
          },
        },
      });
      const rxEv = await waitForEvent(events, "realtime:reactions_changed");
      expect(rxEv.payload).toMatchObject({
        conversation_id: group.id,
        message_id: pollMsg.id,
        reactions: [expect.objectContaining({ emoji: "🔥", count: 1 })],
      });

      // Poll vote
      const encVote = encryptPollVote(
        group.id,
        pollMsg.id,
        bobProf.id,
        1,
        { option_indices: [0] },
        2,
        false,
        ek,
        bobKeys.ed25519Priv
      );
      mock.db.pollVotes.push({
        conversation_id: group.id,
        message_id: pollMsg.id,
        user_id: bobProf.id,
        epoch: 1,
        nonce: encVote.nonce,
        ciphertext: encVote.ciphertext,
        signature: encVote.signature,
        updated_at: new Date().toISOString(),
      });
      events.length = 0;
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: {
          data: {
            table: "poll_votes",
            type: "INSERT",
            record: { conversation_id: group.id, message_id: pollMsg.id },
          },
        },
      });
      const voteEv = await waitForEvent(events, "realtime:poll_updated");
      expect((voteEv.payload as { poll: { total_voters: number } }).poll.total_voters).toBe(1);

      // Invalid poll closure -> fail closed (is_closed: false)
      mock.db.pollClosures = [
        {
          conversation_id: group.id,
          message_id: pollMsg.id,
          closed_by: aliceProf.id,
          epoch: 1,
          signature: new Uint8Array(64),
          closed_at: new Date().toISOString(),
        },
      ];
      events.length = 0;
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: {
          data: {
            table: "poll_closures",
            type: "INSERT",
            record: { conversation_id: group.id, message_id: pollMsg.id },
          },
        },
      });
      const badCloseEv = await waitForEvent(events, "realtime:poll_updated");
      expect((badCloseEv.payload as { poll: { is_closed: boolean } }).poll.is_closed).toBe(false);

      // Valid poll closure
      const aliceKeys = alice.getRawKeysForTest()!;
      mock.db.pollClosures = [
        {
          conversation_id: group.id,
          message_id: pollMsg.id,
          closed_by: aliceProf.id,
          epoch: 1,
          signature: signPollClose(group.id, pollMsg.id, aliceProf.id, 1, aliceKeys.ed25519Priv),
          closed_at: new Date().toISOString(),
        },
      ];
      events.length = 0;
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: {
          data: {
            table: "poll_closures",
            type: "INSERT",
            record: { conversation_id: group.id, message_id: pollMsg.id },
          },
        },
      });
      const goodCloseEv = await waitForEvent(events, "realtime:poll_updated");
      expect((goodCloseEv.payload as { poll: { is_closed: boolean } }).poll.is_closed).toBe(true);

      // Pinned message
      events.length = 0;
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: {
          data: {
            table: "pinned_messages",
            type: "INSERT",
            record: { conversation_id: group.id, message_id: pollMsg.id },
          },
        },
      });
      const pinEv = await waitForEvent(events, "realtime:pins_changed");
      expect(pinEv.payload).toEqual({ conversation_id: group.id });
      const pinUpsert = await waitForEvent(events, "realtime:message_upsert");
      expect((pinUpsert.payload as { id: string }).id).toBe(pollMsg.id);
    });

    it("batches message_reads within 75 ms and emits realtime:read_receipts_batch", async () => {
      const harness = createMockWsHarness();
      const events: Array<{ event: string; payload: unknown }> = [];
      const alice = new WorkerRuntime({
        supabaseConfig: { url: SUPABASE_URL, anonKey: SUPABASE_ANON },
        vault: aliceVault,
        fetchImpl: mock.fetchImpl,
        createWebSocket: harness.createWebSocket,
        onEvent: (event, payload) => events.push({ event, payload }),
      });
      const aliceProf = (await alice.dispatch("auth_register", {
        username: "alice",
        password: "pw1",
        displayName: "Alice",
      })) as { id: string };
      const group = (await alice.dispatch("conversation_create_group", {
        name: "Reads",
        memberUserIds: [],
      })) as { id: string };
      const m1 = (await alice.dispatch("message_send", { conversationId: group.id, text: "1" })) as { id: string };
      const m2 = (await alice.dispatch("message_send", { conversationId: group.id, text: "2" })) as { id: string };
      await new Promise((r) => setTimeout(r, 10));

      const seenAt = new Date().toISOString();
      mock.db.messageReads.push(
        { conversation_id: group.id, message_id: m1.id, user_id: aliceProf.id, seen_at: seenAt },
        { conversation_id: group.id, message_id: m2.id, user_id: aliceProf.id, seen_at: seenAt }
      );

      events.length = 0;
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: { data: { table: "message_reads", type: "INSERT", record: { conversation_id: group.id, message_id: m1.id } } },
      });
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: { data: { table: "message_reads", type: "INSERT", record: { conversation_id: group.id, message_id: m2.id } } },
      });

      const batchEv = await waitForEvent(events, "realtime:read_receipts_batch", 500);
      const batch = batchEv.payload as {
        conversation_id: string;
        receipts: Array<{ message_id: string; seen_by: Array<{ user_id: string }> }>;
      };
      expect(batch.conversation_id).toBe(group.id);
      expect(batch.receipts.map((r) => r.message_id).sort()).toEqual([m1.id, m2.id].sort());
      const emittedBatches = events.filter((e) => e.event === "realtime:read_receipts_batch");
      expect(emittedBatches).toHaveLength(1);
    });

    it("handles conversation_members self DELETE, conversation UPDATE, and contacts events", async () => {
      const harness = createMockWsHarness();
      const events: Array<{ event: string; payload: unknown }> = [];
      const alice = new WorkerRuntime({
        supabaseConfig: { url: SUPABASE_URL, anonKey: SUPABASE_ANON },
        vault: aliceVault,
        fetchImpl: mock.fetchImpl,
        createWebSocket: harness.createWebSocket,
        onEvent: (event, payload) => events.push({ event, payload }),
      });
      const aliceProf = (await alice.dispatch("auth_register", {
        username: "alice",
        password: "pw1",
        displayName: "Alice",
      })) as { id: string };
      const group = (await alice.dispatch("conversation_create_group", {
        name: "Membership",
        memberUserIds: [],
      })) as { id: string };
      await new Promise((r) => setTimeout(r, 10));

      // Conversation update
      events.length = 0;
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: {
          data: { table: "conversations", type: "UPDATE", record: { id: group.id } },
        },
      });
      const convUp = await waitForEvent(events, "realtime:conversation_updated");
      expect((convUp.payload as { id: string }).id).toBe(group.id);

      // Contacts event
      events.length = 0;
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: { data: { table: "contacts", type: "INSERT", record: {} } },
      });
      await waitForEvent(events, "realtime:contact_added");

      // Self removed from group
      events.length = 0;
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: {
          data: {
            table: "conversation_members",
            type: "DELETE",
            old_record: { conversation_id: group.id, user_id: aliceProf.id },
          },
        },
      });
      const rem = await waitForEvent(events, "realtime:conversation_removed");
      expect(rem.payload).toEqual({ conversation_id: group.id });
      expect(alice.getEpochKeyForTest(group.id, 1)).toBeNull();
    });

    it("syncs user_encrypted_state on newer version and emits preference events", async () => {
      const harness = createMockWsHarness();
      const events: Array<{ event: string; payload: unknown }> = [];
      const alice = new WorkerRuntime({
        supabaseConfig: { url: SUPABASE_URL, anonKey: SUPABASE_ANON },
        vault: aliceVault,
        fetchImpl: mock.fetchImpl,
        createWebSocket: harness.createWebSocket,
        onEvent: (event, payload) => events.push({ event, payload }),
      });
      const aliceProf = (await alice.dispatch("auth_register", {
        username: "alice",
        password: "pw1",
        displayName: "Alice",
      })) as { id: string };
      await new Promise((r) => setTimeout(r, 10));

      const raw = alice.getRawKeysForTest()!;
      const sess = await aliceVault.loadSession();
      const keys = {
        x25519_private: sess!.x25519_private_b64,
        x25519_public: sess!.x25519_public_b64,
        ed25519_private: sess!.ed25519_private_b64,
        ed25519_public: sess!.ed25519_public_b64,
      };
      const peerId = crypto.randomUUID();
      const convId = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const env = encryptUserState(
        raw.userId,
        1,
        {
          bookmarks: {},
          contact_nicknames: { [peerId]: { value: "Bestie", updated_at: nowIso } },
          archived_conversations: {},
          pinned_conversations: {},
          manually_unread_conversations: {},
          conversation_alert_modes: {},
          timed_mutes: {},
          quick_send_emojis: { [convId]: { value: "🚀", updated_at: nowIso } },
          quick_reaction_emojis: { value: ["🎉"], updated_at: nowIso },
          local_read_watermarks: {},
          privacy_prefs: { value: null, updated_at: "1970-01-01T00:00:00Z" },
        },
        keys
      );
      mock.db.userStates.set(aliceProf.id, {
        user_id: aliceProf.id,
        version: 1,
        nonce: env.nonce,
        ciphertext: env.ciphertext,
        signature: env.signature,
        updated_at: nowIso,
      });

      events.length = 0;
      harness.deliver({
        topic: "realtime:public",
        event: "postgres_changes",
        payload: {
          data: {
            table: "user_encrypted_state",
            type: "UPDATE",
            record: { user_id: aliceProf.id, version: 1 },
          },
        },
      });

      await waitForEvent(events, "preferences:conversation_organization_updated");
      const nickEv = await waitForEvent(events, "preferences:contact_nicknames_updated");
      expect(nickEv.payload).toEqual({ contact_nicknames: { [peerId]: "Bestie" } });
      const emojiEv = await waitForEvent(events, "preferences:emoji_preferences_updated");
      expect((emojiEv.payload as { quick_reaction_emojis: string[] }).quick_reaction_emojis).toEqual(["🎉"]);
    });

    it("fails closed while locked: zero decryption calls and zero plaintext events", async () => {
      const events: Array<{ event: string; payload: unknown }> = [];
      const st = new WorkerState({
        supabaseConfig: { url: SUPABASE_URL, anonKey: SUPABASE_ANON },
        vault: aliceVault,
        fetchImpl: mock.fetchImpl,
        createWebSocket: () =>
          ({
            readyState: 3,
            send: () => {},
            close: () => {},
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
          }) as unknown as WebSocket,
        onEvent: (event, payload) => events.push({ event, payload }),
      });

      const aliceProf = await handleAuthRegister(st, {
        username: "alice",
        password: "pw1",
        displayName: "Alice",
      });
      await handleAuthLockSession(st);
      events.length = 0;

      const spyMsg = vi.spyOn(cryptoBridge, "verifyDecryptMessage");
      const spyRx = vi.spyOn(cryptoBridge, "verifyDecryptReaction");
      const spyVote = vi.spyOn(cryptoBridge, "verifyDecryptPollVote");
      const spyState = vi.spyOn(cryptoBridge, "verifyDecryptUserState");

      const cid = crypto.randomUUID();
      const mid = crypto.randomUUID();
      for (const table of [
        "messages",
        "message_reactions",
        "poll_votes",
        "poll_closures",
        "user_encrypted_state",
      ]) {
        await handleRealtimeFrame(st, aliceProf.id, {
          topic: "realtime:public",
          event: "postgres_changes",
          payload: {
            data: {
              table,
              type: "INSERT",
              record: { id: mid, conversation_id: cid, sender_id: aliceProf.id, version: 99 },
            },
          },
        });
      }

      expect(spyMsg).not.toHaveBeenCalled();
      expect(spyRx).not.toHaveBeenCalled();
      expect(spyVote).not.toHaveBeenCalled();
      expect(spyState).not.toHaveBeenCalled();
      expect(events.some((e) => e.event === "realtime:message_upsert")).toBe(false);
      expect(events.some((e) => e.event === "realtime:reactions_changed")).toBe(false);
      expect(events.some((e) => e.event === "realtime:poll_updated")).toBe(false);
      expect(events.some((e) => e.event === "preferences:conversation_organization_updated")).toBe(false);

      spyMsg.mockRestore();
      spyRx.mockRestore();
      spyVote.mockRestore();
      spyState.mockRestore();
    });

    it("projects opaque push mute/dnd on preferences_update and presence_set_status", async () => {
      const alice = makeRuntime(mock.fetchImpl, aliceVault);
      await alice.dispatch("auth_register", {
        username: "alice",
        password: "pw1",
        displayName: "Alice",
      });
      const convId = crypto.randomUUID();
      const mutedUntil = new Date(Date.now() + 3600_000).toISOString();

      await alice.dispatch("preferences_update", {
        conversationAlertModes: { [convId]: "muted" },
        timedMutes: { [convId]: { muted_until: mutedUntil, previous_mode: "all" } },
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(mock.db.pushMutedCalls.length).toBeGreaterThan(0);

      await alice.dispatch("presence_set_status", {
        availability: "dnd",
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(mock.db.pushDndCalls.length).toBeGreaterThan(0);
    });

    it("encrypts, uploads, and decrypts chat background via zahoo-media://bg/... and fails closed on tampering", async () => {
      const alice = makeRuntime(mock.fetchImpl, aliceVault);
      await alice.dispatch("auth_register", {
        username: "alice",
        password: "pw1",
        displayName: "Alice",
      });
      const conv = (await alice.dispatch("conversation_open_note_to_self")) as {
        id: string;
        background_url: string | null;
      };
      const bgPlaintext = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 42, 43, 44]);
      const staged = (await alice.dispatch("attachment_stage_pasted_bytes", {
        bytes: bgPlaintext,
        fileName: "wall.png",
        mimeType: "image/png",
      })) as { paste_id: string };

      const updated = (await alice.dispatch("conversation_set_background", {
        conversationId: conv.id,
        pastedBlobId: staged.paste_id,
      })) as { id: string; background_url: string | null };

      expect(updated.background_url).toMatch(new RegExp(`^zahoo-media://bg/${conv.id}/[^/]+$`));
      const row = mock.db.conversations.get(conv.id)!;
      expect(row.bg_object_path).toBe(`${conv.id}/bg_${row.bg_id}.enc`);
      expect(mock.db.storage.has(`chat-media/${row.bg_object_path}`)).toBe(true);

      const loaded = (await alice.dispatch("load_media_blob", {
        uri: updated.background_url,
      })) as { bytes: Uint8Array; mimeType: string };
      expect(loaded.mimeType).toBe("image/png");
      expect(Array.from(loaded.bytes)).toEqual(Array.from(bgPlaintext));

      // Tamper signature -> fresh dispatch must fail closed with VERIFICATION_FAILED
      const savedSig = new Uint8Array(row.bg_signature!);
      row.bg_signature = new Uint8Array(savedSig.map((b, i) => (i === 0 ? b ^ 0xff : b)));
      const alice2 = makeRuntime(mock.fetchImpl, aliceVault);
      await alice2.dispatch("auth_restore_session");
      await alice2.dispatch("auth_unlock_session", { password: "pw1" });
      await expect(
        alice2.dispatch("load_media_blob", { uri: updated.background_url })
      ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
      row.bg_signature = savedSig;

      // Tamper ciphertext -> fail closed with VERIFICATION_FAILED
      const storageKey = `chat-media/${row.bg_object_path}`;
      const savedCipher = new Uint8Array(mock.db.storage.get(storageKey)!);
      const tamperedCipher = new Uint8Array(savedCipher);
      tamperedCipher[0] ^= 0xff;
      mock.db.storage.set(storageKey, tamperedCipher);
      await expect(
        alice2.dispatch("load_media_blob", { uri: updated.background_url })
      ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
      mock.db.storage.set(storageKey, savedCipher);

      // Non-canonical bg_object_path -> fail closed with VERIFICATION_FAILED
      const savedPath = row.bg_object_path;
      row.bg_object_path = "../escape.enc";
      await expect(
        alice2.dispatch("load_media_blob", { uri: updated.background_url })
      ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
      row.bg_object_path = savedPath;
    });
  });
});
