import { parseSearchFilters } from "../../src/lib/search-filters";
import type {
  AttachmentKind,
  ConversationLeaderboardDto,
  ConversationSharedItemsDto,
  MessageDto,
  SearchHitDto,
  SearchResultsDto,
  SharedFileItemDto,
  SharedLinkItemDto,
  SharedMediaItemDto,
} from "../../src/lib/types";

export const DEFAULT_MAX_INDEXED_MESSAGES = 10_000;
export const DEFAULT_MAX_INDEXED_BYTES = 32 * 1024 * 1024;

interface IndexedMessage {
  message_id: string;
  conversation_id: string;
  sender_id: string;
  sender_username: string;
  sender_username_lower: string;
  sender_display_name: string;
  sender_display_name_lower: string;
  sender_avatar_url: string | null;
  created_at: string;
  created_at_ms: number;
  text: string;
  text_lower: string;
  file_name: string | null;
  file_name_lower: string | null;
  attachment_kind: AttachmentKind | null;
  attachment_mime_type: string | null;
  attachment_size_bytes: number | null;
  attachment_is_executable: boolean;
  attachment_is_spoiler: boolean;
  attachment_width: number | null;
  attachment_height: number | null;
  media_url: string | null;
  expires_at_ms: number | null;
  extracted_urls: string[];
  approx_bytes: number;
}

export function extractHttpUrls(text: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  let cursor = 0;

  while (cursor < text.length) {
    const nextHttp = text.indexOf("http://", cursor);
    const nextHttps = text.indexOf("https://", cursor);
    let absStart = -1;
    if (nextHttp !== -1 && nextHttps !== -1) absStart = Math.min(nextHttp, nextHttps);
    else if (nextHttp !== -1) absStart = nextHttp;
    else if (nextHttps !== -1) absStart = nextHttps;
    else break;

    // Require boundary before scheme so `javascript:http://` or `foohttps://` is ignored.
    if (absStart > 0) {
      const prev = text[absStart - 1];
      if (/[a-zA-Z0-9:@_-]/.test(prev)) {
        cursor = absStart + 4;
        continue;
      }
    }

    let end = text.length;
    for (let i = absStart; i < text.length; i++) {
      if (/[\s<>'"`]/.test(text[i])) {
        end = i;
        break;
      }
    }

    let candidate = text.slice(absStart, end);
    while (candidate.length > 0) {
      const trimmed = candidate.replace(/[.,:;!?]+$/, "");
      let next = trimmed;
      const last = next[next.length - 1];
      if (last === ")" || last === "]" || last === "}") {
        const openChar = last === ")" ? "(" : last === "]" ? "[" : "{";
        const openCount = next.split(openChar).length - 1;
        const closeCount = next.split(last).length - 1;
        if (closeCount > openCount) {
          next = next.slice(0, -1);
        }
      }
      if (next.length === candidate.length) break;
      candidate = next;
    }

    const schemeLen = candidate.startsWith("https://") ? 8 : 7;
    if (candidate.length > schemeLen && !seen.has(candidate)) {
      seen.add(candidate);
      urls.push(candidate);
    }
    cursor = absStart + Math.max(end - absStart, schemeLen);
  }

  return urls;
}

function maskSpoilers(text: string): string {
  return text.replace(/\|\|([^|\n]+)\|\|/g, "[Spoiler]");
}

function estimateBytes(entry: Omit<IndexedMessage, "approx_bytes">): number {
  return (
    entry.text.length * 2 +
    entry.text_lower.length * 2 +
    (entry.file_name?.length ?? 0) * 2 +
    (entry.file_name_lower?.length ?? 0) * 2 +
    (entry.attachment_mime_type?.length ?? 0) +
    entry.extracted_urls.reduce((sum, u) => sum + u.length * 2, 0) +
    entry.sender_username.length * 2 +
    entry.sender_display_name.length * 2 +
    128
  );
}

function toLocalYmd(isoOrMs: number): string {
  const d = new Date(isoOrMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function buildSnippet(text: string, queryLower: string, matchedFile: string | null): string {
  const masked = maskSpoilers(text);
  if (!masked) return matchedFile ?? "";
  if (queryLower) {
    const idx = masked.toLowerCase().indexOf(queryLower);
    if (idx !== -1) {
      const start = Math.max(0, idx - 32);
      const end = Math.min(masked.length, start + 120);
      let out = masked.slice(start, end);
      if (start > 0) out = `...${out}`;
      if (end < masked.length) out = `${out}...`;
      return out;
    }
  }
  return masked.length > 120 ? `${masked.slice(0, 120)}...` : masked;
}

export interface SearchOptions {
  conversationId?: string | null;
  limit?: number;
  currentUserId?: string;
  contactNicknames?: Record<string, string>;
  now?: Date;
}

export class WorkerSearchIndex {
  private readonly entries = new Map<string, IndexedMessage>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private totalBytes = 0;

  constructor(
    maxEntries: number = DEFAULT_MAX_INDEXED_MESSAGES,
    maxBytes: number = DEFAULT_MAX_INDEXED_BYTES
  ) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  private key(conversationId: string, messageId: string): string {
    return `${conversationId}:${messageId}`;
  }

  indexMessages(dtos: MessageDto[], now: Date = new Date()): void {
    const nowMs = now.getTime();
    for (const dto of dtos) {
      const k = this.key(dto.conversation_id, dto.id);
      const expiresMs = dto.expires_at ? Date.parse(dto.expires_at) : null;
      if (
        dto.status !== "verified" ||
        dto.is_removed ||
        dto.system_notice ||
        (expiresMs !== null && Number.isFinite(expiresMs) && expiresMs <= nowMs)
      ) {
        this.deleteKey(k);
        continue;
      }

      const textRaw = dto.text ?? dto.poll?.question ?? "";
      const fileRaw = dto.attachment?.file_name ?? null;
      if (!textRaw && !fileRaw) continue;

      const masked = maskSpoilers(textRaw);
      const base: Omit<IndexedMessage, "approx_bytes"> = {
        message_id: dto.id,
        conversation_id: dto.conversation_id,
        sender_id: dto.sender_id,
        sender_username: dto.sender_username,
        sender_username_lower: dto.sender_username.toLowerCase(),
        sender_display_name: dto.sender_display_name,
        sender_display_name_lower: dto.sender_display_name.toLowerCase(),
        sender_avatar_url: dto.sender_avatar_url,
        created_at: dto.created_at,
        created_at_ms: Date.parse(dto.created_at) || 0,
        text: textRaw,
        text_lower: masked.toLowerCase(),
        file_name: fileRaw,
        file_name_lower: fileRaw ? fileRaw.toLowerCase() : null,
        attachment_kind: dto.attachment?.kind ?? null,
        attachment_mime_type: dto.attachment?.mime_type ?? null,
        attachment_size_bytes: dto.attachment?.size_bytes ?? null,
        attachment_is_executable: dto.attachment?.is_executable ?? false,
        attachment_is_spoiler: dto.attachment?.is_spoiler ?? false,
        attachment_width: dto.attachment?.width ?? null,
        attachment_height: dto.attachment?.height ?? null,
        media_url: dto.attachment?.media_url ?? null,
        expires_at_ms: expiresMs !== null && Number.isFinite(expiresMs) ? expiresMs : null,
        extracted_urls: extractHttpUrls(masked),
      };

      const entry: IndexedMessage = { ...base, approx_bytes: estimateBytes(base) };
      if (this.maxEntries === 0 || entry.approx_bytes > this.maxBytes) {
        this.deleteKey(k);
        continue;
      }

      this.deleteKey(k);
      this.entries.set(k, entry);
      this.totalBytes += entry.approx_bytes;

      while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.deleteKey(oldestKey);
      }
    }
  }

  private deleteKey(k: string): void {
    const existing = this.entries.get(k);
    if (!existing) return;
    this.totalBytes = Math.max(0, this.totalBytes - existing.approx_bytes);
    this.entries.delete(k);
  }

  removeMessage(conversationId: string, messageId: string): void {
    this.deleteKey(this.key(conversationId, messageId));
  }

  removeExpired(now: Date = new Date()): string[] {
    const nowMs = now.getTime();
    const removed: string[] = [];
    for (const [k, msg] of this.entries.entries()) {
      if (msg.expires_at_ms !== null && msg.expires_at_ms <= nowMs) {
        removed.push(msg.message_id);
        this.deleteKey(k);
      }
    }
    return removed;
  }

  search(query: string, opts: SearchOptions = {}): SearchResultsDto {
    const parsed = parseSearchFilters(query);
    const hasAnyFilter =
      parsed.from.length > 0 ||
      parsed.has.length > 0 ||
      Boolean(parsed.on) ||
      Boolean(parsed.after) ||
      Boolean(parsed.before);

    if (!parsed.freeText && !hasAnyFilter) {
      return {
        hits: [],
        total_matches: 0,
        synced_conversations: 0,
        invalid_filters: parsed.invalidTokens,
      };
    }

    const nowMs = (opts.now ?? new Date()).getTime();
    const freeLower = parsed.freeText.toLowerCase();
    const fromLower = parsed.from.map((f) => f.toLowerCase());
    const nickLower = new Map<string, string>();
    if (opts.contactNicknames) {
      for (const [uid, nick] of Object.entries(opts.contactNicknames)) {
        nickLower.set(uid, nick.trim().toLowerCase());
      }
    }

    const convFilter = opts.conversationId ?? null;
    const syncedConvs = new Set<string>();
    const matches: IndexedMessage[] = [];

    for (const msg of this.entries.values()) {
      if (msg.expires_at_ms !== null && msg.expires_at_ms <= nowMs) continue;
      syncedConvs.add(msg.conversation_id);
      if (convFilter && msg.conversation_id !== convFilter) continue;

      if (fromLower.length > 0) {
        const nick = nickLower.get(msg.sender_id);
        const matched = fromLower.some(
          (f) =>
            (f === "me" && opts.currentUserId && msg.sender_id === opts.currentUserId) ||
            msg.sender_username_lower.includes(f) ||
            msg.sender_display_name_lower.includes(f) ||
            (nick !== undefined && nick.includes(f))
        );
        if (!matched) continue;
      }

      if (parsed.has.includes("file") && msg.attachment_kind !== "file") continue;
      if (
        parsed.has.includes("media") &&
        msg.attachment_kind !== "image" &&
        msg.attachment_kind !== "video"
      ) {
        continue;
      }
      if (parsed.has.includes("link") && msg.extracted_urls.length === 0) continue;

      if (parsed.on || parsed.after || parsed.before) {
        const ymd = toLocalYmd(msg.created_at_ms);
        if (parsed.on && ymd !== parsed.on) continue;
        if (parsed.after && ymd < parsed.after) continue;
        if (parsed.before && ymd > parsed.before) continue;
      }

      if (freeLower) {
        const textHit = msg.text_lower.includes(freeLower);
        const fileHit =
          !msg.attachment_is_spoiler &&
          msg.file_name_lower !== null &&
          msg.file_name_lower.includes(freeLower);
        if (!textHit && !fileHit) continue;
      }

      matches.push(msg);
    }

    matches.sort(
      (a, b) =>
        b.created_at_ms - a.created_at_ms || b.message_id.localeCompare(a.message_id)
    );

    const limit = opts.limit ?? 50;
    const hits: SearchHitDto[] = matches.slice(0, limit).map((msg) => {
      const matchedFileName = msg.attachment_is_spoiler
        ? null
        : freeLower && msg.file_name_lower?.includes(freeLower)
          ? msg.file_name
          : !freeLower && parsed.has.includes("file")
            ? msg.file_name
            : null;
      const snippet =
        msg.attachment_is_spoiler && !msg.text
          ? msg.attachment_kind === "video"
            ? "[Spoiler video]"
            : "[Spoiler photo]"
          : buildSnippet(msg.text, freeLower, matchedFileName);
      return {
        conversation_id: msg.conversation_id,
        message_id: msg.message_id,
        sender_id: msg.sender_id,
        sender_display_name: msg.sender_display_name,
        created_at: msg.created_at,
        snippet,
        matched_file_name: matchedFileName,
      };
    });

    return {
      hits,
      total_matches: matches.length,
      synced_conversations: syncedConvs.size,
      invalid_filters: parsed.invalidTokens,
    };
  }

  listSharedItems(conversationId: string, now: Date = new Date()): ConversationSharedItemsDto {
    const nowMs = now.getTime();
    const entries: IndexedMessage[] = [];
    for (const msg of this.entries.values()) {
      if (msg.conversation_id !== conversationId) continue;
      if (msg.expires_at_ms !== null && msg.expires_at_ms <= nowMs) continue;
      entries.push(msg);
    }
    entries.sort(
      (a, b) =>
        b.created_at_ms - a.created_at_ms || b.message_id.localeCompare(a.message_id)
    );

    const media: SharedMediaItemDto[] = [];
    const files: SharedFileItemDto[] = [];
    const links: SharedLinkItemDto[] = [];

    for (const msg of entries) {
      if (
        msg.attachment_kind &&
        msg.file_name &&
        msg.attachment_mime_type &&
        msg.attachment_size_bytes !== null
      ) {
        if (msg.attachment_kind === "image" || msg.attachment_kind === "video") {
          media.push({
            message_id: msg.message_id,
            sender_id: msg.sender_id,
            sender_display_name: msg.sender_display_name,
            created_at: msg.created_at,
            file_name: msg.file_name,
            mime_type: msg.attachment_mime_type,
            size_bytes: msg.attachment_size_bytes,
            kind: msg.attachment_kind,
            is_spoiler: msg.attachment_is_spoiler,
            width: msg.attachment_width,
            height: msg.attachment_height,
            media_url: msg.media_url ?? "",
          });
        } else {
          files.push({
            message_id: msg.message_id,
            sender_id: msg.sender_id,
            sender_display_name: msg.sender_display_name,
            created_at: msg.created_at,
            file_name: msg.file_name,
            mime_type: msg.attachment_mime_type,
            size_bytes: msg.attachment_size_bytes,
            is_executable: msg.attachment_is_executable,
          });
        }
      }
      for (const url of msg.extracted_urls) {
        links.push({
          message_id: msg.message_id,
          sender_id: msg.sender_id,
          sender_display_name: msg.sender_display_name,
          created_at: msg.created_at,
          url,
        });
      }
    }

    return { conversation_id: conversationId, media, files, links };
  }

  leaderboard(conversationId: string, now: Date = new Date()): ConversationLeaderboardDto {
    const nowMs = now.getTime();
    const counts = new Map<
      string,
      { user_id: string; username: string; display_name: string; avatar_url: string | null; count: number }
    >();
    let total = 0;

    for (const msg of this.entries.values()) {
      if (msg.conversation_id !== conversationId) continue;
      if (msg.expires_at_ms !== null && msg.expires_at_ms <= nowMs) continue;
      total++;
      const cur = counts.get(msg.sender_id);
      if (cur) {
        cur.count++;
      } else {
        counts.set(msg.sender_id, {
          user_id: msg.sender_id,
          username: msg.sender_username,
          display_name: msg.sender_display_name,
          avatar_url: msg.sender_avatar_url,
          count: 1,
        });
      }
    }

    const sorted = Array.from(counts.values()).sort(
      (a, b) => b.count - a.count || a.display_name.localeCompare(b.display_name)
    );

    return {
      conversation_id: conversationId,
      total_messages: total,
      entries: sorted.map((e, i) => ({
        rank: i + 1,
        user_id: e.user_id,
        username: e.username,
        display_name: e.display_name,
        avatar_url: e.avatar_url,
        message_count: e.count,
      })),
    };
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}
