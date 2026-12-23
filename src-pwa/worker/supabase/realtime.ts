import { jwtIsExpiring } from "./auth";
import {
  normalizeSupabaseConfig,
  type AvailabilityStatus,
  type SupabaseConfig,
} from "./types";

export interface PresenceState {
  availability: AvailabilityStatus;
  status_note: string | null;
}

export interface TypingUserDto {
  user_id: string;
  display_name: string;
}

interface TypingEntry {
  display_name: string;
  expires_at_ms: number;
}

interface PhoenixFrame {
  topic?: string;
  event?: string;
  payload?: Record<string, unknown>;
  ref?: string;
}

const DEFAULT_PRESENCE: PresenceState = { availability: "available", status_note: null };
const HEARTBEAT_INTERVAL_MS = 25_000;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const TYPING_TTL_MS = 3_500;
const WS_OPEN = 1;

export function sanitizeIncomingStatusNote(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += raw[i];
    }
  }
  cleaned = cleaned.trim();
  if (!cleaned) return null;
  return Array.from(cleaned).slice(0, 60).join("");
}

function parseAvailability(raw: unknown): AvailabilityStatus {
  switch (raw) {
    case "busy":
    case "dnd":
    case "away":
    case "offline":
      return raw;
    default:
      return "available";
  }
}

function parsePresenceMetasWithRefs(entry: unknown): Array<[string, PresenceState]> {
  if (typeof entry !== "object" || entry === null) return [];
  const metas = (entry as { metas?: unknown }).metas;
  if (!Array.isArray(metas)) return [];
  return metas.map((meta, idx) => {
    const obj = typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>) : {};
    const ref =
      typeof obj.phx_ref === "string" && obj.phx_ref.length > 0
        ? obj.phx_ref
        : `__idx_${idx}`;
    return [
      ref,
      {
        availability: parseAvailability(obj.availability),
        status_note: sanitizeIncomingStatusNote(obj.status_note),
      },
    ];
  });
}

function parsePresenceShareLastActive(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) return true;
  const metas = (entry as { metas?: unknown }).metas;
  if (!Array.isArray(metas) || metas.length === 0) return true;
  const first = metas[0];
  if (typeof first !== "object" || first === null) return true;
  const val = (first as { share_last_active?: unknown }).share_last_active;
  return typeof val === "boolean" ? val : true;
}

export function shouldReconnectOnControlFrame(
  frame: PhoenixFrame,
  activeRoom: string | null
): boolean {
  const event = frame.event ?? "";
  if (event === "phx_error") return true;
  if (event === "phx_close") {
    const topic = frame.topic ?? "";
    if (topic.startsWith("realtime:room:")) {
      const cid = topic.slice("realtime:room:".length);
      return cid === activeRoom;
    }
    return true;
  }
  if (event === "phx_reply" || event === "system") {
    return frame.payload?.status === "error";
  }
  return false;
}

export function buildPostgresChangesSubscriptions(userId: string): Array<Record<string, string>> {
  return [
    { event: "*", schema: "public", table: "messages" },
    { event: "*", schema: "public", table: "message_reads" },
    { event: "*", schema: "public", table: "pinned_messages" },
    { event: "*", schema: "public", table: "message_reactions" },
    { event: "*", schema: "public", table: "poll_votes" },
    { event: "*", schema: "public", table: "poll_closures" },
    { event: "*", schema: "public", table: "conversations" },
    { event: "*", schema: "public", table: "conversation_members" },
    { event: "*", schema: "public", table: "contacts" },
    { event: "*", schema: "public", table: "contact_requests" },
    { event: "*", schema: "public", table: "blocked_users" },
    { event: "*", schema: "public", table: "phone_drop_items" },
    { event: "DELETE", schema: "public", table: "phone_drop_channels" },
    {
      event: "*",
      schema: "public",
      table: "user_encrypted_state",
      filter: `user_id=eq.${userId}`,
    },
  ];
}

export interface WorkerRealtimeOptions {
  createWebSocket?: (url: string) => WebSocket;
}

export interface WorkerRealtimeConnectOptions {
  tokenProvider?: () => Promise<string | null>;
  onEvent?: (event: Record<string, unknown>) => void;
}

export class WorkerRealtimeManager {
  private readonly createWebSocket: (url: string) => WebSocket;
  private presenceByUser = new Map<string, PresenceState>();
  private presenceRefsByUser = new Map<string, Map<string, PresenceState>>();
  private peerShareLastActive = new Map<string, boolean>();
  private peerLastActive = new Map<string, string | null>();
  private typingByConv = new Map<string, Map<string, TypingEntry>>();

  private cfg: SupabaseConfig | null = null;
  private localUserId: string | null = null;
  private localPresence: PresenceState = { ...DEFAULT_PRESENCE };
  private lockedAway = false;
  private shareLastActive = true;
  private activeRoom: string | null = null;
  private currentToken: string | null = null;
  private tokenProvider: (() => Promise<string | null>) | null = null;
  private onEvent: ((event: Record<string, unknown>) => void) | null = null;

  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = INITIAL_BACKOFF_MS;
  private refSeq = 10;
  private openSeq = 0;
  private stopped = true;
  private firstAttempt = true;

  constructor(opts?: WorkerRealtimeOptions) {
    this.createWebSocket = opts?.createWebSocket ?? ((url) => new WebSocket(url));
  }

  private nextRef(): string {
    return String(this.refSeq++);
  }

  private effectiveLocalPresence(): PresenceState {
    if (this.lockedAway) {
      return { availability: "away", status_note: null };
    }
    return { ...this.localPresence };
  }

  private buildPresenceTrackFrame(userId: string, refId: string): string {
    const eff = this.effectiveLocalPresence();
    return JSON.stringify({
      topic: "realtime:presence:global",
      event: "presence",
      payload: {
        type: "presence",
        event: "track",
        payload: {
          user_id: userId,
          status: "online",
          availability: eff.availability,
          status_note: eff.status_note,
          share_last_active: this.shareLastActive,
          online_at: new Date().toISOString(),
        },
      },
      ref: refId,
    });
  }

  private buildRoomJoinFrame(convId: string, refId: string): string {
    return JSON.stringify({
      topic: `realtime:room:${convId}`,
      event: "phx_join",
      payload: {
        config: { broadcast: { self: false } },
        access_token: this.currentToken ?? "",
      },
      ref: refId,
    });
  }

  private sendFrame(frame: string): void {
    if (this.ws && this.ws.readyState === WS_OPEN) {
      this.ws.send(frame);
    }
  }

  private clearTimers(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeCurrentSocket(): void {
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.reconnectTimer !== null) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openSocket();
    }, delay);
  }

  private async openSocket(): Promise<void> {
    if (this.stopped || !this.cfg || !this.localUserId) return;
    const seq = ++this.openSeq;
    const userId = this.localUserId;
    const cfg = this.cfg;

    if (this.tokenProvider) {
      const shouldRefresh =
        !this.firstAttempt ||
        !this.currentToken ||
        jwtIsExpiring(this.currentToken, 60);
      if (shouldRefresh) {
        const fresh = await this.tokenProvider().catch(() => null);
        if (this.stopped || seq !== this.openSeq) return;
        if (fresh) {
          this.currentToken = fresh;
        }
      }
    }
    this.firstAttempt = false;
    if (this.stopped || seq !== this.openSeq) return;

    const wsBase = cfg.url
      .replace(/^https:\/\//, "wss://")
      .replace(/^http:\/\//, "ws://");
    const wsUrl = `${wsBase}/realtime/v1/websocket?apikey=${cfg.anonKey}&vsn=1.0.0`;

    let ws: WebSocket;
    try {
      ws = this.createWebSocket(wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || this.stopped) return;
      this.backoffMs = INITIAL_BACKOFF_MS;
      const token = this.currentToken ?? "";

      ws.send(
        JSON.stringify({
          topic: "realtime:public",
          event: "phx_join",
          payload: {
            config: {
              postgres_changes: buildPostgresChangesSubscriptions(userId),
            },
            access_token: token,
          },
          ref: "1",
        })
      );
      ws.send(
        JSON.stringify({
          topic: "realtime:presence:global",
          event: "phx_join",
          payload: {
            config: { presence: { key: userId } },
            access_token: token,
          },
          ref: "2",
        })
      );
      ws.send(this.buildPresenceTrackFrame(userId, "3"));
      this.onEvent?.({ event: "realtime_connected" });

      if (this.activeRoom) {
        ws.send(this.buildRoomJoinFrame(this.activeRoom, "4"));
      }

      if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        if (this.ws !== ws || this.stopped) return;
        this.sendFrame(
          JSON.stringify({
            topic: "phoenix",
            event: "heartbeat",
            payload: {},
            ref: "hb",
          })
        );
        if (this.currentToken && jwtIsExpiring(this.currentToken, 60) && this.tokenProvider) {
          void this.tokenProvider()
            .then((fresh) => {
              if (fresh && this.ws === ws && !this.stopped) {
                this.pushAccessToken(fresh);
              }
            })
            .catch(() => {});
        }
      }, HEARTBEAT_INTERVAL_MS);
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws !== ws || this.stopped) return;
      if (typeof ev.data !== "string") return;
      let frame: PhoenixFrame;
      try {
        frame = JSON.parse(ev.data) as PhoenixFrame;
      } catch {
        return;
      }
      if (shouldReconnectOnControlFrame(frame, this.activeRoom)) {
        this.clearTimers();
        this.closeCurrentSocket();
        this.scheduleReconnect();
        return;
      }
      this.handleIncomingFrame(userId, frame);
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.clearTimers();
      this.closeCurrentSocket();
      this.scheduleReconnect();
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.clearTimers();
      this.ws = null;
      this.scheduleReconnect();
    };
  }

  private handleIncomingFrame(selfId: string, frame: PhoenixFrame): void {
    const event = frame.event ?? "";
    if (event === "presence_state" && frame.payload) {
      this.presenceByUser.clear();
      this.presenceRefsByUser.clear();
      this.presenceByUser.set(selfId, this.effectiveLocalPresence());
      for (const [uid, entry] of Object.entries(frame.payload)) {
        if (uid === selfId) continue;
        const metas = parsePresenceMetasWithRefs(entry);
        if (metas.length === 0) continue;
        const byRef = new Map<string, PresenceState>(metas);
        this.presenceRefsByUser.set(uid, byRef);
        this.presenceByUser.set(uid, metas[metas.length - 1][1]);
        const shared = parsePresenceShareLastActive(entry);
        this.peerShareLastActive.set(uid, shared);
        if (!shared) this.peerLastActive.set(uid, null);
      }
    } else if (event === "presence_diff" && frame.payload) {
      const joins = frame.payload.joins as Record<string, unknown> | undefined;
      const leaves = frame.payload.leaves as Record<string, unknown> | undefined;
      if (joins && typeof joins === "object") {
        for (const [uid, entry] of Object.entries(joins)) {
          const metas = parsePresenceMetasWithRefs(entry);
          if (metas.length === 0) continue;
          const byRef = this.presenceRefsByUser.get(uid) ?? new Map<string, PresenceState>();
          for (const [r, st] of metas) byRef.set(r, st);
          this.presenceRefsByUser.set(uid, byRef);
          this.presenceByUser.set(uid, metas[metas.length - 1][1]);
          const shared = parsePresenceShareLastActive(entry);
          this.peerShareLastActive.set(uid, shared);
          if (!shared) this.peerLastActive.set(uid, null);
        }
      }
      if (leaves && typeof leaves === "object") {
        const nowIso = new Date().toISOString();
        for (const [uid, entry] of Object.entries(leaves)) {
          if (uid === selfId) continue;
          const metas = parsePresenceMetasWithRefs(entry);
          if (metas.length === 0) {
            this.presenceRefsByUser.delete(uid);
          } else {
            const byRef = this.presenceRefsByUser.get(uid);
            if (byRef) {
              for (const [r] of metas) byRef.delete(r);
              if (byRef.size === 0) this.presenceRefsByUser.delete(uid);
            }
          }
          const remaining = this.presenceRefsByUser.get(uid);
          if (remaining && remaining.size > 0) {
            const firstRemaining = remaining.values().next().value;
            if (firstRemaining) this.presenceByUser.set(uid, firstRemaining);
          } else {
            this.presenceByUser.delete(uid);
            const hasMetas =
              typeof entry === "object" && entry !== null && "metas" in entry;
            const shared = hasMetas
              ? parsePresenceShareLastActive(entry)
              : (this.peerShareLastActive.get(uid) ?? true);
            this.peerShareLastActive.set(uid, shared);
            this.peerLastActive.set(uid, shared ? nowIso : null);
          }
        }
      }
    } else if (event === "broadcast") {
      const inner = (frame.payload as { payload?: Record<string, unknown> } | undefined)?.payload;
      if (
        inner &&
        typeof inner.conversation_id === "string" &&
        typeof inner.user_id === "string" &&
        typeof inner.display_name === "string" &&
        typeof inner.is_typing === "boolean"
      ) {
        const cid = inner.conversation_id;
        const uid = inner.user_id;
        const map = this.typingByConv.get(cid) ?? new Map<string, TypingEntry>();
        if (inner.is_typing) {
          map.set(uid, {
            display_name: inner.display_name,
            expires_at_ms: Date.now() + TYPING_TTL_MS,
          });
          this.typingByConv.set(cid, map);
        } else {
          map.delete(uid);
        }
      }
    }

    this.onEvent?.(frame as Record<string, unknown>);
  }

  connect(
    config: SupabaseConfig,
    userId: string,
    initialAccessToken: string,
    opts?: WorkerRealtimeConnectOptions
  ): void {
    const preservedRoom = this.activeRoom;
    const preservedPresence = { ...this.localPresence };
    const preservedLocked = this.lockedAway;
    const preservedShare = this.shareLastActive;

    this.disconnect();

    this.cfg = normalizeSupabaseConfig(config);
    this.localUserId = userId;
    this.activeRoom = preservedRoom;
    this.localPresence = preservedPresence;
    this.lockedAway = preservedLocked;
    this.shareLastActive = preservedShare;
    this.currentToken = initialAccessToken;
    this.tokenProvider = opts?.tokenProvider ?? null;
    this.onEvent = opts?.onEvent ?? null;
    this.stopped = false;
    this.firstAttempt = true;
    this.backoffMs = INITIAL_BACKOFF_MS;
    this.presenceByUser.set(userId, this.effectiveLocalPresence());

    void this.openSocket();
  }

  reconnectNow(): void {
    if (this.stopped || !this.cfg || !this.localUserId) return;
    this.openSeq++;
    this.clearTimers();
    this.closeCurrentSocket();
    this.backoffMs = INITIAL_BACKOFF_MS;
    void this.openSocket();
  }

  disconnect(): void {
    this.stopped = true;
    this.openSeq++;
    this.clearTimers();
    this.closeCurrentSocket();
    this.currentToken = null;
    this.activeRoom = null;
    this.localUserId = null;
    this.localPresence = { ...DEFAULT_PRESENCE };
    this.lockedAway = false;
    this.presenceByUser.clear();
    this.presenceRefsByUser.clear();
    this.peerShareLastActive.clear();
    this.peerLastActive.clear();
    this.typingByConv.clear();
  }

  setLocalPresence(userId: string, availability: AvailabilityStatus, statusNote: string | null): void {
    this.localUserId = userId;
    this.localPresence = { availability, status_note: statusNote };
    this.presenceByUser.set(userId, this.effectiveLocalPresence());
    this.sendFrame(this.buildPresenceTrackFrame(userId, this.nextRef()));
  }

  setShareLastActive(userId: string, enabled: boolean): void {
    this.shareLastActive = enabled;
    this.sendFrame(this.buildPresenceTrackFrame(userId, this.nextRef()));
  }

  setLockedAway(userId: string, locked: boolean): void {
    this.localUserId = userId;
    this.lockedAway = locked;
    this.presenceByUser.set(userId, this.effectiveLocalPresence());
    this.sendFrame(this.buildPresenceTrackFrame(userId, this.nextRef()));
  }

  setActiveConversation(conversationId: string | null): void {
    const prev = this.activeRoom;
    this.activeRoom = conversationId;
    if (prev === conversationId) return;
    if (prev) {
      this.sendFrame(
        JSON.stringify({
          topic: `realtime:room:${prev}`,
          event: "phx_leave",
          payload: {},
          ref: this.nextRef(),
        })
      );
    }
    if (conversationId) {
      this.sendFrame(this.buildRoomJoinFrame(conversationId, this.nextRef()));
    }
  }

  pushAccessToken(accessToken: string): void {
    this.currentToken = accessToken;
    const topics = ["realtime:public", "realtime:presence:global"];
    if (this.activeRoom) {
      topics.push(`realtime:room:${this.activeRoom}`);
    }
    for (const topic of topics) {
      this.sendFrame(
        JSON.stringify({
          topic,
          event: "access_token",
          payload: { access_token: accessToken },
          ref: this.nextRef(),
        })
      );
    }
  }

  broadcastTyping(
    conversationId: string,
    userId: string,
    displayName: string,
    isTyping: boolean
  ): void {
    this.sendFrame(
      JSON.stringify({
        topic: `realtime:room:${conversationId}`,
        event: "broadcast",
        payload: {
          type: "broadcast",
          event: "typing",
          payload: {
            conversation_id: conversationId,
            user_id: userId,
            display_name: displayName,
            is_typing: isTyping,
          },
        },
        ref: this.nextRef(),
      })
    );
  }

  getUserPresence(userId: string): PresenceState {
    return this.presenceByUser.get(userId) ?? { availability: "offline", status_note: null };
  }

  isUserOnline(userId: string): boolean {
    return this.getUserPresence(userId).availability !== "offline";
  }

  presenceMap(): Record<string, PresenceState> {
    const out: Record<string, PresenceState> = {};
    for (const [uid, st] of this.presenceByUser) {
      out[uid] = st;
    }
    return out;
  }

  lastActiveMap(): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const [uid, ts] of this.peerLastActive) {
      out[uid] = ts;
    }
    return out;
  }

  pruneAndGetTyping(conversationId: string): TypingUserDto[] {
    const map = this.typingByConv.get(conversationId);
    if (!map) return [];
    const now = Date.now();
    const out: TypingUserDto[] = [];
    for (const [uid, entry] of map) {
      if (entry.expires_at_ms > now) {
        out.push({ user_id: uid, display_name: entry.display_name });
      } else {
        map.delete(uid);
      }
    }
    return out;
  }
}
