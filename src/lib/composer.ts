import type { ComposerSendShortcut } from "./preferences";
import type { AttachmentKind, PastedAttachmentInput } from "./types";

const COMPOSER_SOFT_CHAR_LIMIT = 4000;

interface ComposerCharacterState {
  show: boolean;
  remaining: number;
  isNearLimit: boolean;
  isOverLimit: boolean;
}

type ComposerEscapeAction =
  | "close_emoji_picker"
  | "cancel_reply"
  | "clear_attachment"
  | "none";

type MessageBubbleEscapeAction = "cancel_edit" | "cancel_remove_confirm" | "none";
type AttachmentPreviewKind = "image" | "video" | "file";

const ALLOWED_AVATAR_EXTENSIONS = ["png", "jpg", "jpeg", "webp"] as const;

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const ALLOWED_PASTE_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

type PastedImageMimeType = (typeof ALLOWED_PASTE_IMAGE_MIME_TYPES)[number];

interface ClipboardItemLike {
  kind: string;
  type: string;
  getAsFile: () => File | null;
}

interface ClipboardDataLike {
  items?: ArrayLike<ClipboardItemLike>;
  files?: ArrayLike<File>;
  getData?: (format: string) => string;
}

type PastedImageExtractionResult =
  | { ok: true; file: File; fileName: string; mimeType: PastedImageMimeType }
  | { ok: false; error: string }
  | null;

function normalizePasteImageMimeType(mime: string): string {
  const normalized = mime.trim().toLowerCase();
  return normalized === "image/jpg" ? "image/jpeg" : normalized;
}

export function extractPastedImageFile(
  clipboardData: ClipboardDataLike | null | undefined
): PastedImageExtractionResult {
  if (!clipboardData) return null;
  const plainText =
    typeof clipboardData.getData === "function" ? clipboardData.getData("text/plain") : "";
  if (plainText.length > 0) return null;

  let candidate: File | null = null;
  if (clipboardData.items) {
    for (let i = 0; i < clipboardData.items.length; i++) {
      const item = clipboardData.items[i];
      if (item.kind === "file" && item.type.toLowerCase().startsWith("image/")) {
        candidate = item.getAsFile();
        if (candidate) break;
      }
    }
  }
  if (!candidate && clipboardData.files) {
    for (let i = 0; i < clipboardData.files.length; i++) {
      const file = clipboardData.files[i];
      if (file.type.toLowerCase().startsWith("image/")) {
        candidate = file;
        break;
      }
    }
  }
  if (!candidate) return null;

  const mimeType = normalizePasteImageMimeType(candidate.type);
  if (!(ALLOWED_PASTE_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return {
      ok: false,
      error: "Allowed pasted image formats: PNG, JPG, WEBP, GIF.",
    };
  }
  if (candidate.size === 0) {
    return { ok: false, error: "Pasted image is empty." };
  }
  if (candidate.size > MAX_ATTACHMENT_BYTES) {
    return { ok: false, error: "Attachment exceeds the 50 MB limit." };
  }

  const ext = mimeType === "image/jpeg" ? "jpg" : mimeType.slice("image/".length);
  const rawName = candidate.name?.trim();
  const fileName = rawName ? rawName : `pasted-image.${ext}`;
  return {
    ok: true,
    file: candidate,
    fileName,
    mimeType: mimeType as PastedImageMimeType,
  };
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

type AttachmentValidationResult =
  | { ok: true }
  | { ok: false; error: string };

type AttachmentPathValidationResult =
  | { ok: true; fileName: string; previewKind: AttachmentPreviewKind }
  | { ok: false; error: string };

interface KeyboardShortcutEntry {
  keys: string;
  description: string;
}

interface TextInsertionResult {
  text: string;
  cursor: number;
}

interface MentionTriggerState {
  query: string;
  start: number;
}

export interface EmojiShortcodeTriggerState {
  query: string;
  start: number;
}

interface MentionCandidate {
  user_id: string;
  username: string;
  display_name: string;
}

const RECENT_EMOJIS_STORAGE_KEY = "bloop:recent-emoji";
const MAX_RECENT_EMOJIS = 8;
const MAX_MENTION_SUGGESTIONS = 6;

export const QUICK_EMOJIS: string[] = [
  "😀", "😂", "😍", "😮", "😢", "😡", "👍", "👎",
  "🙏", "🎉", "🔥", "❤️", "👀", "✅", "❌", "🚀",
];

export const KEYBOARD_SHORTCUTS: KeyboardShortcutEntry[] = [
  { keys: "Enter", description: "Send message, or save a message edit" },
  { keys: "Shift + Enter", description: "Insert a new line instead of sending/saving" },
  { keys: "↑ (empty composer)", description: "Edit your last message" },
  {
    keys: "Escape",
    description:
      "Cancel an active reply or clear a staged attachment, cancel an in-progress message edit, or dismiss a pending remove confirmation",
  },
  { keys: "Enter / Shift + Enter", description: "Jump to the next / previous search match" },
  { keys: "↓ / ↑", description: "Jump to the next / previous search match" },
  { keys: "Ctrl/Cmd + F", description: "Open search in the current conversation" },
  { keys: "Ctrl/Cmd + K", description: "Open the quick switcher to jump to any conversation" },
  { keys: "Alt + ↓ / ↑", description: "Switch to the next / previous conversation in the sidebar" },
  { keys: "Alt + Shift + ↓ / ↑", description: "Jump to the next / previous unread conversation" },
  { keys: "/", description: "Focus the sidebar's conversation filter box" },
  { keys: "?", description: "Show this keyboard shortcuts list" },
  { keys: "Ctrl/Cmd + = / -", description: "Increase / decrease the app's text size" },
  { keys: "Ctrl/Cmd + 0", description: "Reset the app's text size to 100%" },
  { keys: "Ctrl/Cmd + B", description: "Toggle **bold** on the selected composer text" },
  { keys: "Ctrl/Cmd + I", description: "Toggle *italic* on the selected composer text" },
  { keys: "Ctrl/Cmd + Shift + X", description: "Toggle ~~strikethrough~~ on the selected composer text" },
  { keys: "Ctrl/Cmd + \\", description: "Collapse or expand the left sidebar" },
  { keys: "Ctrl/Cmd + L", description: "Quick Lock the active vault session" },
];

export const INLINE_FORMAT_MARKERS = {
  bold: "**",
  italic: "*",
  strikethrough: "~~",
  spoiler: "||",
  inline_code: "`",
} as const;

type ComposerFormatShortcut = keyof typeof INLINE_FORMAT_MARKERS;

interface FormatToggleResult {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

export function updateDraft(
  drafts: Record<string, string>,
  conversationId: string,
  text: string
): Record<string, string> {
  if (!text.trim()) {
    if (!(conversationId in drafts)) return drafts;
    const next = { ...drafts };
    delete next[conversationId];
    return next;
  }
  if (drafts[conversationId] === text) return drafts;
  return { ...drafts, [conversationId]: text };
}

export function getDraft(
  drafts: Record<string, string>,
  conversationId: string | null
): string {
  if (!conversationId) return "";
  return drafts[conversationId] ?? "";
}

export function computeComposerCharacterState(
  length: number,
  limit: number = COMPOSER_SOFT_CHAR_LIMIT
): ComposerCharacterState {
  const remaining = limit - length;
  const isOverLimit = remaining < 0;
  const isNearLimit = isOverLimit || remaining <= limit * 0.2;
  return { show: isNearLimit, remaining, isNearLimit, isOverLimit };
}

export function resolveComposerEscapeAction(
  hasReply: boolean,
  hasAttachment: boolean,
  hasEmojiPickerOpen: boolean = false
): ComposerEscapeAction {
  if (hasEmojiPickerOpen) return "close_emoji_picker";
  if (hasReply) return "cancel_reply";
  if (hasAttachment) return "clear_attachment";
  return "none";
}

export function resolveMessageBubbleEscapeAction(
  isEditing: boolean,
  isConfirmingRemove: boolean
): MessageBubbleEscapeAction {
  if (isEditing) return "cancel_edit";
  if (isConfirmingRemove) return "cancel_remove_confirm";
  return "none";
}

export function extractFileName(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

export function validateAttachmentPath(
  filePath: string
): AttachmentPathValidationResult {
  const fileName = extractFileName(filePath.trim());
  if (!fileName) {
    return { ok: false, error: "Invalid attachment path." };
  }
  const dotIdx = fileName.lastIndexOf(".");
  const ext = dotIdx >= 0 ? fileName.slice(dotIdx + 1).toLowerCase() : "";
  const previewKind: AttachmentPreviewKind =
    ext === "mp4" || ext === "webm" || ext === "mov"
      ? "video"
      : ["png", "jpg", "jpeg", "webp", "gif"].includes(ext)
      ? "image"
      : "file";
  return { ok: true, fileName, previewKind };
}

export { formatFileSize as formatAttachmentSize } from "./formatting";

export function getAttachmentExtensionBadge(fileName: string): string {
  const dotIdx = fileName.lastIndexOf(".");
  const ext = dotIdx >= 0 ? fileName.slice(dotIdx + 1).trim().toUpperCase() : "";
  return ext ? ext.slice(0, 8) : "FILE";
}

export function validateAvatarPath(filePath: string): AttachmentValidationResult {
  const fileName = extractFileName(filePath.trim());
  const dotIdx = fileName.lastIndexOf(".");
  const ext = dotIdx >= 0 ? fileName.slice(dotIdx + 1).toLowerCase() : "";
  if (!(ALLOWED_AVATAR_EXTENSIONS as readonly string[]).includes(ext)) {
    return { ok: false, error: "Avatar must be PNG, JPEG, or WEBP." };
  }
  return { ok: true };
}

export function shouldOpenShortcutsHelp(
  key: string,
  activeElementTagName: string | null,
  isContentEditable: boolean
): boolean {
  if (key !== "?") return false;
  if (isContentEditable) return false;
  const tag = activeElementTagName?.toUpperCase() ?? "";
  return tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT";
}

export function shouldOpenConversationSearch(key: string, ctrlOrMetaKey: boolean): boolean {
  return ctrlOrMetaKey && key.toLowerCase() === "f";
}

export function shouldFocusConversationFilter(
  key: string,
  activeElementTagName: string | null,
  isContentEditable: boolean
): boolean {
  if (key !== "/") return false;
  if (isContentEditable) return false;
  const tag = activeElementTagName?.toUpperCase() ?? "";
  return tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT";
}

export function shouldOpenQuickSwitcher(key: string, ctrlOrMetaKey: boolean): boolean {
  return ctrlOrMetaKey && key.toLowerCase() === "k";
}

export function recordRecentEmoji(recent: string[], emoji: string): string[] {
  const withoutEmoji = recent.filter((e) => e !== emoji);
  return [emoji, ...withoutEmoji].slice(0, MAX_RECENT_EMOJIS);
}

export function buildEmojiPickerOrder(allEmojis: string[], recent: string[]): string[] {
  const validRecent = recent.filter((e) => allEmojis.includes(e));
  if (validRecent.length === 0) return allEmojis;
  const rest = allEmojis.filter((e) => !validRecent.includes(e));
  return [...validRecent, ...rest];
}

export function loadRecentEmojis(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(RECENT_EMOJIS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e): e is string => typeof e === "string");
  } catch {
    return [];
  }
}

export function saveRecentEmojis(recent: string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(RECENT_EMOJIS_STORAGE_KEY, JSON.stringify(recent));
  } catch {
    // Storage unavailable or full; recent-emoji order just won't persist this session.
  }
}

export function insertTextAtCursor(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  insertion: string
): TextInsertionResult {
  const length = text.length;
  const start = Math.max(0, Math.min(length, selectionStart, selectionEnd));
  const end = Math.max(0, Math.min(length, Math.max(selectionStart, selectionEnd)));
  const nextText = text.slice(0, start) + insertion + text.slice(end);
  return { text: nextText, cursor: start + insertion.length };
}

export function detectMentionQuery(text: string, cursor: number): MentionTriggerState | null {
  const upToCursor = text.slice(0, Math.max(0, Math.min(cursor, text.length)));
  const at = upToCursor.lastIndexOf("@");
  if (at === -1) return null;
  if (at > 0 && !/\s/.test(upToCursor[at - 1])) return null;
  const token = upToCursor.slice(at + 1);
  if (/\s/.test(token)) return null;
  return { query: token, start: at };
}

export function filterMentionCandidates<T extends MentionCandidate>(
  members: T[],
  query: string,
  includeAll: boolean = false,
  contactNicknames?: Record<string, string>
): T[] {
  const needle = query.trim().toLowerCase();
  const ranked = members
    .map((member) => {
      const username = member.username.toLowerCase();
      const displayName = member.display_name.toLowerCase();
      const nickname = contactNicknames?.[member.user_id]?.trim().toLowerCase() ?? "";
      if (
        needle &&
        !username.includes(needle) &&
        !displayName.includes(needle) &&
        !(nickname && nickname.includes(needle))
      ) {
        return null;
      }
      const prefixRank =
        username.startsWith(needle) ||
        displayName.startsWith(needle) ||
        (nickname && nickname.startsWith(needle))
          ? 0
          : 1;
      const sortLabel = nickname || member.display_name;
      return { member, prefixRank, sortLabel };
    })
    .filter(
      (entry): entry is { member: T; prefixRank: number; sortLabel: string } => entry !== null
    )
    .sort(
      (a, b) => a.prefixRank - b.prefixRank || a.sortLabel.localeCompare(b.sortLabel)
    );
  const results = ranked.map((entry) => entry.member);
  if (
    includeAll &&
    (!needle || "all".includes(needle) || "everyone".includes(needle))
  ) {
    const allCandidate = {
      user_id: "__all__",
      username: "all",
      display_name: "Everyone (all members)",
    } as T;
    return [allCandidate, ...results].slice(0, MAX_MENTION_SUGGESTIONS);
  }
  return results.slice(0, MAX_MENTION_SUGGESTIONS);
}

export function applyMentionSelection(
  text: string,
  start: number,
  cursor: number,
  username: string
): TextInsertionResult {
  const before = text.slice(0, Math.max(0, Math.min(start, text.length)));
  const after = text.slice(Math.max(0, Math.min(cursor, text.length)));
  const inserted = `@${username} `;
  return { text: before + inserted + after, cursor: before.length + inserted.length };
}

export function isCursorInsideCodeContext(text: string, cursor: number): boolean {
  const end = Math.max(0, Math.min(cursor, text.length));
  let inFence = false;
  let inInline = false;
  let i = 0;
  while (i < end) {
    if (text.startsWith("```", i)) {
      inFence = !inFence;
      i += 3;
      continue;
    }
    if (!inFence && text[i] === "`") {
      inInline = !inInline;
    }
    i += 1;
  }
  return inFence || inInline;
}

export function detectEmojiShortcodeQuery(
  text: string,
  cursor: number
): EmojiShortcodeTriggerState | null {
  const end = Math.max(0, Math.min(cursor, text.length));
  if (isCursorInsideCodeContext(text, end)) return null;
  let i = end;
  while (i > 0 && /[a-zA-Z0-9_+-]/.test(text[i - 1])) {
    i -= 1;
  }
  const colonIdx = i - 1;
  if (colonIdx < 0 || text[colonIdx] !== ":") return null;
  if (colonIdx > 0 && !/\s/.test(text[colonIdx - 1])) return null;
  const query = text.slice(i, end);
  if (query.length < 2 || !/^[a-zA-Z0-9_+-]+$/.test(query)) return null;
  return { query, start: colonIdx };
}

export function applyEmojiShortcodeSelection(
  text: string,
  start: number,
  cursor: number,
  emoji: string
): TextInsertionResult {
  const before = text.slice(0, Math.max(0, Math.min(start, text.length)));
  const after = text.slice(Math.max(0, Math.min(cursor, text.length)));
  const inserted = `${emoji} `;
  return { text: before + inserted + after, cursor: before.length + inserted.length };
}

export function shouldTriggerEditLastMessage(
  text: string,
  hasMentionDropdownOpen: boolean
): boolean {
  if (hasMentionDropdownOpen) return false;
  return text.length === 0;
}

export function shouldSubmitComposerOnEnterKeyPress(
  preference: ComposerSendShortcut,
  shiftKey: boolean,
  ctrlKey: boolean,
  metaKey: boolean
): boolean {
  if (preference === "ctrl_enter") return ctrlKey || metaKey;
  return !shiftKey;
}

export function resolveAppZoomShortcutAction(
  key: string,
  ctrlOrMetaKey: boolean
): "zoom_in" | "zoom_out" | "reset" | null {
  if (!ctrlOrMetaKey) return null;
  if (key === "=" || key === "+") return "zoom_in";
  if (key === "-" || key === "_") return "zoom_out";
  if (key === "0") return "reset";
  return null;
}

export function resolveComposerFormatShortcut(
  key: string,
  ctrlOrMetaKey: boolean,
  shiftKey: boolean
): ComposerFormatShortcut | null {
  if (!ctrlOrMetaKey) return null;
  const lowerKey = key.toLowerCase();
  if (!shiftKey && lowerKey === "b") return "bold";
  if (!shiftKey && lowerKey === "i") return "italic";
  if (!shiftKey && lowerKey === "e") return "inline_code";
  if (shiftKey && lowerKey === "x") return "strikethrough";
  return null;
}

export function toggleInlineFormatMarker(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  marker: string
): FormatToggleResult {
  const length = text.length;
  const start = Math.max(0, Math.min(length, selectionStart, selectionEnd));
  const end = Math.max(0, Math.min(length, Math.max(selectionStart, selectionEnd)));
  const markerLen = marker.length;

  const hasSelection = end > start;
  const alreadyWrapped =
    hasSelection &&
    text.slice(Math.max(0, start - markerLen), start) === marker &&
    text.slice(end, end + markerLen) === marker;

  if (alreadyWrapped) {
    const nextText =
      text.slice(0, start - markerLen) + text.slice(start, end) + text.slice(end + markerLen);
    return { text: nextText, selectionStart: start - markerLen, selectionEnd: end - markerLen };
  }

  const nextText = text.slice(0, start) + marker + text.slice(start, end) + marker + text.slice(end);
  const newStart = start + markerLen;
  const newEnd = hasSelection ? end + markerLen : newStart;
  return { text: nextText, selectionStart: newStart, selectionEnd: newEnd };
}

export const MAX_STAGED_ATTACHMENTS = 10;

export function scheduleTextareaResize(
  el: HTMLTextAreaElement,
  lastHeightRef: { current: number },
  requestFrame: (cb: () => void) => number = window.requestAnimationFrame.bind(window),
  cancelFrame: (id: number) => void = window.cancelAnimationFrame.bind(window),
  maxHeight = 120,
  shouldShrinkCheck = false
): () => void {
  const frameId = requestFrame(() => {
    const borderY = (el.offsetHeight ?? 0) - (el.clientHeight ?? 0);
    if (shouldShrinkCheck) {
      el.style.overflowY = "hidden";
      el.style.height = "auto";
    }
    const rawHeight = el.scrollHeight + (Number.isFinite(borderY) ? borderY : 0);
    const clampedHeight = Math.min(rawHeight, maxHeight);
    if (clampedHeight === lastHeightRef.current && el.style.height !== "auto") {
      return;
    }
    lastHeightRef.current = clampedHeight;
    el.style.height = `${clampedHeight}px`;
    el.style.overflowY = rawHeight > maxHeight ? "auto" : "hidden";
  });
  return () => cancelFrame(frameId);
}

export interface StagedAttachmentItem {
  id: string;
  source: "path" | "pasted";
  filePath?: string;
  pasted?: PastedAttachmentInput;
  pastedBlobId?: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  kind: AttachmentKind;
  previewUrl: string | null;
  isExecutable: boolean;
  isSpoiler?: boolean;
  width?: number | null;
  height?: number | null;
}

export async function probeVideoDimensionsFromUrl(
  url: string,
  timeoutMs = 1500
): Promise<{ width: number; height: number } | null> {
  if (
    typeof document === "undefined" ||
    (!url.startsWith("blob:") &&
      !url.startsWith("privatetalk-media:") &&
      !url.startsWith("http://privatetalk-media.localhost/"))
  ) {
    return null;
  }
  return new Promise((resolve) => {
    const video = document.createElement("video");
    let settled = false;
    const finish = (dims: { width: number; height: number } | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute("src");
      video.load();
      resolve(dims);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    video.preload = "metadata";
    video.muted = true;
    video.onloadedmetadata = () => {
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (
        Number.isInteger(w) &&
        Number.isInteger(h) &&
        w >= 1 &&
        h >= 1 &&
        w <= 16384 &&
        h <= 16384
      ) {
        finish({ width: w, height: h });
      } else {
        finish(null);
      }
    };
    video.onerror = () => finish(null);
    video.src = url;
  });
}

export function extractPastedImageFiles(
  clipboardData: ClipboardDataLike | null | undefined
): Exclude<PastedImageExtractionResult, null>[] {
  if (!clipboardData) return [];
  const plainText =
    typeof clipboardData.getData === "function" ? clipboardData.getData("text/plain") : "";
  if (plainText.length > 0) return [];

  const candidates: File[] = [];
  if (clipboardData.items) {
    for (let i = 0; i < clipboardData.items.length; i++) {
      const item = clipboardData.items[i];
      if (item.kind === "file" && item.type.toLowerCase().startsWith("image/")) {
        const f = item.getAsFile();
        if (f) candidates.push(f);
      }
    }
  }
  if (candidates.length === 0 && clipboardData.files) {
    for (let i = 0; i < clipboardData.files.length; i++) {
      const file = clipboardData.files[i];
      if (file.type.toLowerCase().startsWith("image/")) {
        candidates.push(file);
      }
    }
  }

  const results: Exclude<PastedImageExtractionResult, null>[] = [];
  for (const candidate of candidates) {
    const mimeType = normalizePasteImageMimeType(candidate.type);
    if (!(ALLOWED_PASTE_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) {
      results.push({
        ok: false,
        error: "Allowed pasted image formats: PNG, JPG, WEBP, GIF.",
      });
      continue;
    }
    if (candidate.size === 0) {
      results.push({ ok: false, error: "Pasted image is empty." });
      continue;
    }
    if (candidate.size > MAX_ATTACHMENT_BYTES) {
      results.push({ ok: false, error: "Attachment exceeds the 50 MB limit." });
      continue;
    }
    const ext = mimeType === "image/jpeg" ? "jpg" : mimeType.slice("image/".length);
    const rawName = candidate.name?.trim();
    const fileName = rawName ? rawName : `pasted-image.${ext}`;
    results.push({
      ok: true,
      file: candidate,
      fileName,
      mimeType: mimeType as PastedImageMimeType,
    });
  }
  return results;
}

export function disambiguateAttachmentFileName(
  fileName: string,
  existingNames: Iterable<string>
): string {
  const taken = new Set(Array.from(existingNames, (n) => n.toLowerCase()));
  if (!taken.has(fileName.toLowerCase())) {
    return fileName;
  }
  const dotIdx = fileName.lastIndexOf(".");
  const stem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  const ext = dotIdx > 0 ? fileName.slice(dotIdx) : "";
  let counter = 2;
  while (taken.has(`${stem}-${counter}${ext}`.toLowerCase())) {
    counter += 1;
  }
  return `${stem}-${counter}${ext}`;
}

export function stageAttachmentBatch(
  current: StagedAttachmentItem[],
  incoming: Array<{ item?: StagedAttachmentItem; error?: string }>
): { items: StagedAttachmentItem[]; errors: string[] } {
  const next = [...current];
  const errors: string[] = [];
  let capHit = false;

  for (const entry of incoming) {
    if (entry.error) {
      errors.push(entry.error);
      continue;
    }
    if (!entry.item) continue;
    if (next.length >= MAX_STAGED_ATTACHMENTS) {
      if (!capHit) {
        errors.push(`You can attach up to ${MAX_STAGED_ATTACHMENTS} files per message.`);
        capHit = true;
      }
      continue;
    }
    next.push(entry.item);
  }

  return { items: next, errors };
}

export type ComposerFormatStyle =
  | "bold"
  | "italic"
  | "strikethrough"
  | "spoiler"
  | "inline_code"
  | "code_block"
  | "quote";

export function applyComposerFormatting(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  style: ComposerFormatStyle
): FormatToggleResult {
  if (style === "bold") return toggleInlineFormatMarker(text, selectionStart, selectionEnd, "**");
  if (style === "italic") return toggleInlineFormatMarker(text, selectionStart, selectionEnd, "*");
  if (style === "strikethrough") return toggleInlineFormatMarker(text, selectionStart, selectionEnd, "~~");
  if (style === "spoiler") return toggleInlineFormatMarker(text, selectionStart, selectionEnd, "||");
  if (style === "inline_code") return toggleInlineFormatMarker(text, selectionStart, selectionEnd, "`");

  const length = text.length;
  const start = Math.max(0, Math.min(length, selectionStart, selectionEnd));
  const end = Math.max(0, Math.min(length, Math.max(selectionStart, selectionEnd)));

  if (style === "code_block") {
    if (end > start) {
      const openFence = "```\n";
      const closeFence = "\n```";
      const alreadyWrapped =
        start >= openFence.length &&
        text.slice(start - openFence.length, start) === openFence &&
        text.slice(end, end + closeFence.length) === closeFence;
      if (alreadyWrapped) {
        const nextText =
          text.slice(0, start - openFence.length) +
          text.slice(start, end) +
          text.slice(end + closeFence.length);
        return {
          text: nextText,
          selectionStart: start - openFence.length,
          selectionEnd: end - openFence.length,
        };
      }
      const nextText = text.slice(0, start) + openFence + text.slice(start, end) + closeFence + text.slice(end);
      return {
        text: nextText,
        selectionStart: start + openFence.length,
        selectionEnd: end + openFence.length,
      };
    }
    const snippet = "```\n\n```";
    const nextText = text.slice(0, start) + snippet + text.slice(end);
    return {
      text: nextText,
      selectionStart: start + 4,
      selectionEnd: start + 4,
    };
  }

  // quote
  const lineStart = text.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const nextNewline = text.indexOf("\n", end);
  const lineEnd = nextNewline === -1 ? length : nextNewline;
  const block = text.slice(lineStart, lineEnd);
  const lines = block.split("\n");
  const allQuoted = lines.every((l) => /^>\s?/.test(l));
  const nextBlock = allQuoted
    ? lines.map((l) => l.replace(/^>\s?/, "")).join("\n")
    : lines.map((l) => `> ${l}`).join("\n");
  const nextText = text.slice(0, lineStart) + nextBlock + text.slice(lineEnd);
  if (start === end && lines.length === 1 && lines[0] === "") {
    const cursor = allQuoted ? lineStart : lineStart + 2;
    return { text: nextText, selectionStart: cursor, selectionEnd: cursor };
  }
  return {
    text: nextText,
    selectionStart: lineStart,
    selectionEnd: lineStart + nextBlock.length,
  };
}

export function extractFirstHttpUrl(text: string): string | null {
  for (const token of text.split(/\s+/)) {
    const lower = token.toLowerCase();
    if (lower.startsWith("http://") || lower.startsWith("https://")) {
      const cleaned = token.replace(/[.,;:!?)\]}]+$/, "");
      if (cleaned.length > 8 && cleaned.length <= 2048) {
        return cleaned;
      }
    }
  }
  return null;
}

const MAX_REPLY_QUOTE_CHARS = 300;

export function sanitizeReplyQuoteText(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, "")
    .trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  if (chars.length <= MAX_REPLY_QUOTE_CHARS) {
    return cleaned;
  }
  const truncated = chars.slice(0, MAX_REPLY_QUOTE_CHARS - 1).join("").trimEnd();
  return `${truncated || chars.slice(0, MAX_REPLY_QUOTE_CHARS - 1).join("")}…`;
}

function closestElementMatching(node: Node | null | undefined, selector: string): Element | null {
  if (!node) return null;
  if (node.nodeType === 1 && typeof (node as Element).closest === "function") {
    return (node as Element).closest(selector);
  }
  const parent = (node as { parentElement?: Element | null }).parentElement ?? null;
  return parent && typeof parent.closest === "function" ? parent.closest(selector) : null;
}

export function extractSelectedMessageQuote(
  selection: Selection | null | undefined,
  messageId: string
): string | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const anchorRoot = closestElementMatching(selection.anchorNode, "[data-message-quote-root]");
  const focusRoot = closestElementMatching(selection.focusNode, "[data-message-quote-root]");
  if (!anchorRoot || !focusRoot || anchorRoot !== focusRoot) return null;
  if (anchorRoot.getAttribute("data-message-quote-root") !== messageId) return null;

  if (
    closestElementMatching(selection.anchorNode, "[data-spoiler-masked='true']") ||
    closestElementMatching(selection.focusNode, "[data-spoiler-masked='true']")
  ) {
    return null;
  }

  const range = selection.getRangeAt(0);
  if (typeof range.cloneContents === "function") {
    const frag = range.cloneContents();
    if (frag.querySelector?.("[data-spoiler-masked='true']")) {
      return null;
    }
    const revealedSpoilers = frag.querySelectorAll?.("[data-spoiler-revealed='true']");
    if (revealedSpoilers && revealedSpoilers.length > 0) {
      for (const el of Array.from(revealedSpoilers)) {
        el.textContent = "[Spoiler]";
      }
    }
    const anchorRevealed = closestElementMatching(
      selection.anchorNode,
      "[data-spoiler-revealed='true']"
    );
    const focusRevealed = closestElementMatching(
      selection.focusNode,
      "[data-spoiler-revealed='true']"
    );
    if (anchorRevealed && anchorRevealed === focusRevealed) {
      return "[Spoiler]";
    }
    const extracted = frag.textContent ?? selection.toString();
    return sanitizeReplyQuoteText(extracted);
  }
  return sanitizeReplyQuoteText(selection.toString());
}

export interface FailedSendRecoveryState {
  rejectedText: string;
  errorMessage: string;
}

type FailedSendRecoveryResolution =
  | { restoreDirect: true; text: string; recovery: null; errorMessage: string }
  | { restoreDirect: false; text: null; recovery: FailedSendRecoveryState; errorMessage: string };

export function resolveFailedSendRecovery(
  submittedText: string,
  currentDraftText: string,
  errorMessage: string
): FailedSendRecoveryResolution {
  if (currentDraftText.trim().length === 0) {
    return {
      restoreDirect: true,
      text: submittedText,
      recovery: null,
      errorMessage,
    };
  }
  return {
    restoreDirect: false,
    text: null,
    recovery: {
      rejectedText: submittedText,
      errorMessage,
    },
    errorMessage,
  };
}

export function shouldAutoFocusComposer(params: {
  selectedConversationId: string | null;
  unlocked: boolean;
  hasOpenModal: boolean;
  searchOpen: boolean;
  activeElement?: Element | null;
}): boolean {
  const { selectedConversationId, unlocked, hasOpenModal, searchOpen } = params;
  if (!selectedConversationId || !unlocked || hasOpenModal || searchOpen) {
    return false;
  }
  const active =
    params.activeElement !== undefined
      ? params.activeElement
      : typeof document !== "undefined"
        ? document.activeElement
        : null;
  if (!active) return true;
  if (active.getAttribute?.("role") === "menuitem" || active.closest?.('[role="menuitem"]')) {
    return false;
  }
  if (active.tagName === "INPUT") {
    const input = active as HTMLInputElement;
    const label = `${input.type} ${input.placeholder} ${input.getAttribute("aria-label") ?? ""}`.toLowerCase();
    if (
      input.type === "search" ||
      label.includes("search") ||
      label.includes("filter") ||
      Boolean(active.closest?.('[role="search"]'))
    ) {
      return false;
    }
  }
  return true;
}
