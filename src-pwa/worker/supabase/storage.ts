import {
  normalizeSupabaseConfig,
  SupabaseError,
  type SupabaseConfig,
} from "./types";

export const MAX_CHAT_MEDIA_DOWNLOAD_BYTES = 50 * 1024 * 1024 + 65_536;
export const MAX_AVATAR_DOWNLOAD_BYTES = 5 * 1024 * 1024;

export function validateStorageObjectPath(objectPath: string): void {
  if (
    objectPath.length === 0 ||
    objectPath.startsWith("/") ||
    objectPath.endsWith("/")
  ) {
    throw new SupabaseError("FORBIDDEN", "invalid storage object path");
  }
  for (let i = 0; i < objectPath.length; i++) {
    const code = objectPath.charCodeAt(i);
    const ch = objectPath[i];
    if (code < 0x20 || code === 0x7f || ch === "\\" || ch === "?" || ch === "#") {
      throw new SupabaseError("FORBIDDEN", "invalid storage object path");
    }
  }
  const segments = objectPath.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    throw new SupabaseError("FORBIDDEN", "invalid storage object path");
  }
}

export function isCanonicalMessageMediaPath(
  conversationId: string,
  messageId: string,
  objectPath: string
): boolean {
  return objectPath === `${conversationId}/${messageId}.enc`;
}

async function readBoundedBody(resp: Response, maxBytes: number): Promise<Uint8Array> {
  const lenHeader = resp.headers.get("content-length");
  if (lenHeader !== null) {
    const declared = Number.parseInt(lenHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new SupabaseError("INVALID_RESPONSE");
    }
  }

  if (!resp.body) {
    let ab: ArrayBuffer;
    try {
      ab = await resp.arrayBuffer();
    } catch {
      throw new SupabaseError("NETWORK_ERROR");
    }
    if (ab.byteLength > maxBytes) {
      throw new SupabaseError("INVALID_RESPONSE");
    }
    return new Uint8Array(ab);
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new SupabaseError("INVALID_RESPONSE");
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (err) {
    if (err instanceof SupabaseError) throw err;
    throw new SupabaseError("NETWORK_ERROR");
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export class SupabaseStorageClient {
  private readonly cfg: SupabaseConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: SupabaseConfig, fetchImpl: typeof fetch = globalThis.fetch) {
    this.cfg = normalizeSupabaseConfig(config);
    this.fetchImpl = fetchImpl;
  }

  async uploadStorageObject(
    accessToken: string,
    bucket: string,
    objectPath: string,
    contentType: string,
    bytes: Uint8Array
  ): Promise<void> {
    validateStorageObjectPath(objectPath);
    const url = `${this.cfg.url}/storage/v1/object/${bucket}/${objectPath}`;
    let resp: Response;
    try {
      resp = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          apikey: this.cfg.anonKey,
          Authorization: `Bearer ${accessToken}`,
          "x-upsert": "true",
          "Content-Type": contentType,
        },
        body: bytes as unknown as BodyInit,
      });
    } catch {
      throw new SupabaseError("NETWORK_ERROR");
    }
    if (!resp.ok) {
      throw new SupabaseError("INVALID_RESPONSE");
    }
  }

  async downloadStorageObject(
    accessToken: string,
    bucket: string,
    objectPath: string
  ): Promise<Uint8Array> {
    validateStorageObjectPath(objectPath);
    const maxBytes =
      bucket === "chat-media" ? MAX_CHAT_MEDIA_DOWNLOAD_BYTES : MAX_AVATAR_DOWNLOAD_BYTES;
    const url = `${this.cfg.url}/storage/v1/object/${bucket}/${objectPath}`;
    let resp: Response;
    try {
      resp = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          apikey: this.cfg.anonKey,
          Authorization: `Bearer ${accessToken}`,
        },
      });
    } catch {
      throw new SupabaseError("NETWORK_ERROR");
    }
    if (!resp.ok) {
      throw new SupabaseError("NOT_FOUND", "storage object");
    }
    return readBoundedBody(resp, maxBytes);
  }

  async deleteStorageObject(
    accessToken: string,
    bucket: string,
    objectPath: string
  ): Promise<void> {
    validateStorageObjectPath(objectPath);
    const url = `${this.cfg.url}/storage/v1/object/${bucket}/${objectPath}`;
    let resp: Response;
    try {
      resp = await this.fetchImpl(url, {
        method: "DELETE",
        headers: {
          apikey: this.cfg.anonKey,
          Authorization: `Bearer ${accessToken}`,
        },
      });
    } catch {
      throw new SupabaseError("NETWORK_ERROR");
    }
    if (!resp.ok && resp.status !== 404) {
      throw new SupabaseError("NETWORK_ERROR");
    }
  }
}
