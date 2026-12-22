import { encodeBytesToBase64 } from "./composer";
import type { PhoneDropItemDto } from "./types";

const LAST_READ_KEY_PREFIX = "zahoo_phone_drop_last_read_at:";
const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_RAW_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_DOWNSCALE_DIM = 2048;

export function getPhoneDropLastReadAt(userId: string): string | null {
  try {
    return window.localStorage.getItem(`${LAST_READ_KEY_PREFIX}${userId}`);
  } catch {
    try {
      return globalThis.localStorage.getItem(`${LAST_READ_KEY_PREFIX}${userId}`);
    } catch {
      return null;
    }
  }
}

export function setPhoneDropLastReadAt(userId: string, isoTimestamp: string): void {
  try {
    window.localStorage.setItem(`${LAST_READ_KEY_PREFIX}${userId}`, isoTimestamp);
  } catch {
    try {
      globalThis.localStorage.setItem(`${LAST_READ_KEY_PREFIX}${userId}`, isoTimestamp);
    } catch {
      // Ignore storage quota errors
    }
  }
}

export function isNewerIsoTimestamp(
  candidate: string,
  current: string | null
): boolean {
  const candMs = Date.parse(candidate);
  if (!Number.isFinite(candMs)) return false;
  if (!current) return true;
  const curMs = Date.parse(current);
  return !Number.isFinite(curMs) || candMs > curMs;
}

export function filterActivePhoneDropItems(
  items: PhoneDropItemDto[],
  nowMs: number = Date.now()
): PhoneDropItemDto[] {
  return items.filter((item) => {
    const expMs = Date.parse(item.expires_at);
    return Number.isFinite(expMs) && expMs > nowMs;
  });
}

export function countUnreadPhoneDropItems(
  items: PhoneDropItemDto[],
  lastReadAt: string | null,
  nowMs: number = Date.now()
): number {
  const lastReadMs = lastReadAt ? Date.parse(lastReadAt) : Number.NEGATIVE_INFINITY;
  const threshold = Number.isFinite(lastReadMs) ? lastReadMs : Number.NEGATIVE_INFINITY;
  let count = 0;
  for (const item of items) {
    if (item.sender !== "phone") continue;
    const expMs = Date.parse(item.expires_at);
    if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
    const createdMs = Date.parse(item.created_at);
    if (Number.isFinite(createdMs) && createdMs > threshold) {
      count += 1;
    }
  }
  return count;
}

export function buildPhoneDropSidebarPreview(
  paired: boolean,
  latestItem: PhoneDropItemDto | null
): string {
  if (!paired) return "Pair phone to start";
  if (!latestItem) return "No drops in the last 24h";
  if (latestItem.status === "verification_failed") return "Verification failed";
  if (latestItem.kind === "text") {
    return latestItem.text?.trim() || "Message";
  }
  if (latestItem.kind === "image") {
    return `Image · ${latestItem.file_name || "image"}`;
  }
  return "No drops in the last 24h";
}

async function downscaleToJpeg(file: File): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode image."));
      el.src = url;
    });
    const scale = Math.min(1, MAX_DOWNSCALE_DIM / Math.max(img.width, img.height));
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable.");
    ctx.drawImage(img, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.85)
    );
    if (!blob) throw new Error("Failed to encode JPEG.");
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function preparePhoneDropImageForUpload(file: File): Promise<{
  fileName: string;
  mimeType: string;
  bytesBase64: string;
}> {
  if (!ALLOWED_MIMES.has(file.type)) {
    throw new Error("Only PNG, JPEG, WEBP, and GIF images are supported.");
  }

  let targetBlob: Blob = file;
  let mimeType = file.type;
  let fileName = file.name || "image.png";

  if (file.size > MAX_RAW_IMAGE_BYTES) {
    targetBlob = await downscaleToJpeg(file);
    mimeType = "image/jpeg";
    fileName = fileName.replace(/\.[^.]+$/, "") + ".jpg";
  }

  const buf = new Uint8Array(await targetBlob.arrayBuffer());
  if (buf.byteLength === 0 || buf.byteLength > MAX_RAW_IMAGE_BYTES) {
    throw new Error("Image exceeds the 3 MiB Phone Drop limit.");
  }

  return {
    fileName,
    mimeType,
    bytesBase64: encodeBytesToBase64(buf),
  };
}
