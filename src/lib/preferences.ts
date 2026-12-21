import type { ConversationAlertMode } from "./types";

interface UserIdListStorage {
  toggle: (ids: string[], conversationId: string) => string[];
  load: (userId: string) => string[];
  save: (userId: string, ids: string[]) => void;
}

export function createUserIdListStorage(prefix: string): UserIdListStorage {
  const storageKey = (userId: string) => `${prefix}${userId}`;
  return {
    toggle: (ids: string[], conversationId: string): string[] =>
      ids.includes(conversationId)
        ? ids.filter((id) => id !== conversationId)
        : [...ids, conversationId],
    load: (userId: string): string[] => {
      if (typeof localStorage === "undefined") return [];
      try {
        const raw = localStorage.getItem(storageKey(userId));
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((id): id is string => typeof id === "string");
      } catch {
        return [];
      }
    },
    save: (userId: string, ids: string[]): void => {
      if (typeof localStorage === "undefined") return;
      try {
        localStorage.setItem(storageKey(userId), JSON.stringify(ids));
      } catch {
        // Storage unavailable or full; preference just won't persist this session.
      }
    },
  };
}

const pinnedStorage = createUserIdListStorage("bloop:pinned-conversations:");
export const togglePinnedConversationId = pinnedStorage.toggle;
export const loadPinnedConversationIds = pinnedStorage.load;
export const savePinnedConversationIds = pinnedStorage.save;

const mutedStorage = createUserIdListStorage("bloop:muted-conversations:");
export const toggleMutedConversationId = mutedStorage.toggle;
export const loadMutedConversationIds = mutedStorage.load;
export const saveMutedConversationIds = mutedStorage.save;

export function reconcileMutedConversationIds(
  userId: string,
  rustMutedIds: string[]
): { mutedIds: string[]; needsRustSync: boolean } {
  if (rustMutedIds.length > 0) {
    saveMutedConversationIds(userId, rustMutedIds);
    return { mutedIds: rustMutedIds, needsRustSync: false };
  }
  const localMuted = loadMutedConversationIds(userId);
  return { mutedIds: localMuted, needsRustSync: localMuted.length > 0 };
}

const ALERT_MODES_PREFIX = "bloop:alert-modes:";

export function loadConversationAlertModes(
  userId: string
): Record<string, ConversationAlertMode> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(`${ALERT_MODES_PREFIX}${userId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, ConversationAlertMode> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === "all" || v === "mentions_only" || v === "muted") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveConversationAlertModes(
  userId: string,
  modes: Record<string, ConversationAlertMode>
): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(`${ALERT_MODES_PREFIX}${userId}`, JSON.stringify(modes));
  } catch {
    // Storage unavailable or full; preference just won't persist this session.
  }
}

export function reconcileConversationAlertModes(
  userId: string,
  rustModes: Record<string, ConversationAlertMode>
): { alertModes: Record<string, ConversationAlertMode>; needsRustSync: boolean } {
  const localModes = loadConversationAlertModes(userId);
  if (Object.keys(rustModes).length > 0) {
    const merged = { ...localModes, ...rustModes };
    saveConversationAlertModes(userId, merged);
    const needsRustSync = Object.keys(localModes).some((k) => !(k in rustModes));
    return { alertModes: merged, needsRustSync };
  }
  return {
    alertModes: localModes,
    needsRustSync: Object.keys(localModes).length > 0,
  };
}

const manuallyUnreadStorage = createUserIdListStorage("bloop:manually-unread-conversations:");
export const toggleManuallyUnreadConversationId = manuallyUnreadStorage.toggle;
export const loadManuallyUnreadConversationIds = manuallyUnreadStorage.load;
export const saveManuallyUnreadConversationIds = manuallyUnreadStorage.save;

const THEME_STORAGE_KEY = "bloop:dark-mode";
const CLOCK_FORMAT_STORAGE_KEY = "bloop:clock-format";
const SIDEBAR_WIDTH_STORAGE_KEY = "bloop:sidebar-width";
const COMPOSER_SEND_SHORTCUT_STORAGE_KEY = "bloop:composer-send-shortcut";
const APP_ZOOM_STORAGE_KEY = "bloop:app-zoom-level";
const VAULT_INSPECTOR_STORAGE_KEY = "bloop:vault-inspector-open";
const SIDEBAR_COLLAPSED_STORAGE_KEY = "bloop:sidebar-collapsed";
const COMPOSER_FORMATTING_OPEN_STORAGE_KEY = "bloop:composer-formatting-open";
const ACCENT_COLOR_STORAGE_KEY = "bloop:accent-color";
const LAST_SEEN_VERSION_STORAGE_KEY = "bloop:last-seen-version";

let priorInstallDetected = false;

export function capturePriorInstallState(): boolean {
  if (typeof localStorage === "undefined") {
    priorInstallDetected = false;
    return false;
  }
  try {
    let found = false;
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith("bloop:") && k !== LAST_SEEN_VERSION_STORAGE_KEY) {
        found = true;
        break;
      }
    }
    priorInstallDetected = found;
    return found;
  } catch {
    priorInstallDetected = false;
    return false;
  }
}

export function hadPriorInstallState(): boolean {
  return priorInstallDetected;
}

export function loadLastSeenVersion(): string | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(LAST_SEEN_VERSION_STORAGE_KEY);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function saveLastSeenVersion(version: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(LAST_SEEN_VERSION_STORAGE_KEY, version);
  } catch {
    // Storage unavailable or full; preference just won't persist this session.
  }
}

export function markInitialInstallSeenIfFresh(currentVersion: string): void {
  if (!priorInstallDetected && loadLastSeenVersion() === null) {
    saveLastSeenVersion(currentVersion);
  }
}

export function shouldAutoShowWhatsNew(opts: {
  currentVersion: string;
  lastSeenVersion: string | null;
  hadPriorInstall: boolean;
  hasReleaseNotes: boolean;
}): boolean {
  if (!opts.hasReleaseNotes) return false;
  if (opts.lastSeenVersion === null) {
    return opts.hadPriorInstall;
  }
  return opts.lastSeenVersion !== opts.currentVersion;
}

export type AccentColorId = "green" | "blue" | "purple" | "rose" | "amber" | "cyan";

export interface AccentPreset {
  id: AccentColorId;
  label: string;
  swatch: string;
}

export const DEFAULT_ACCENT_COLOR: AccentColorId = "green";

export const ACCENT_PRESETS: readonly AccentPreset[] = [
  { id: "green", label: "Green", swatch: "#2D6A57" },
  { id: "blue", label: "Blue", swatch: "#2563EB" },
  { id: "purple", label: "Purple", swatch: "#7C3AED" },
  { id: "rose", label: "Rose", swatch: "#E11D48" },
  { id: "amber", label: "Amber", swatch: "#D97706" },
  { id: "cyan", label: "Cyan", swatch: "#0891B2" },
];

const VALID_ACCENT_IDS = new Set<string>(ACCENT_PRESETS.map((p) => p.id));

export function loadAccentColorPreference(): AccentColorId {
  if (typeof localStorage === "undefined") return DEFAULT_ACCENT_COLOR;
  try {
    const raw = localStorage.getItem(ACCENT_COLOR_STORAGE_KEY);
    if (raw && VALID_ACCENT_IDS.has(raw)) {
      return raw as AccentColorId;
    }
    return DEFAULT_ACCENT_COLOR;
  } catch {
    return DEFAULT_ACCENT_COLOR;
  }
}

export function saveAccentColorPreference(accent: AccentColorId): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(ACCENT_COLOR_STORAGE_KEY, accent);
  } catch {
    // Storage unavailable or full; preference just won't persist this session.
  }
}

export function applyAccentColor(
  accent: AccentColorId,
  root: HTMLElement | null = typeof document !== "undefined"
    ? document.documentElement
    : null
): void {
  if (!root) return;
  if (accent === DEFAULT_ACCENT_COLOR) {
    if (typeof root.removeAttribute === "function") {
      root.removeAttribute("data-accent");
    }
  } else if (typeof root.setAttribute === "function") {
    root.setAttribute("data-accent", accent);
  }
}

type ClockFormatPreference = "12h" | "24h";
export type ComposerSendShortcut = "enter" | "ctrl_enter";

export const MIN_SIDEBAR_WIDTH = 220;
export const MAX_SIDEBAR_WIDTH = 480;
export const DEFAULT_SIDEBAR_WIDTH = 280;

export const MIN_APP_ZOOM = 80;
export const MAX_APP_ZOOM = 150;
export const DEFAULT_APP_ZOOM = 100;
const APP_ZOOM_STEP = 10;

export function loadThemePreference(systemPrefersDark: boolean): boolean {
  if (typeof localStorage === "undefined") return systemPrefersDark;
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "dark") return true;
    if (raw === "light") return false;
    return systemPrefersDark;
  } catch {
    return systemPrefersDark;
  }
}

export function saveThemePreference(darkMode: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, darkMode ? "dark" : "light");
  } catch {
    // Storage unavailable or full; theme preference just won't persist this session.
  }
}

export function loadClockFormatPreference(): ClockFormatPreference {
  if (typeof localStorage === "undefined") return "12h";
  try {
    const raw = localStorage.getItem(CLOCK_FORMAT_STORAGE_KEY);
    return raw === "24h" ? "24h" : "12h";
  } catch {
    return "12h";
  }
}

export function saveClockFormatPreference(preference: ClockFormatPreference): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(CLOCK_FORMAT_STORAGE_KEY, preference);
  } catch {
    // Storage unavailable or full; preference just won't persist this session.
  }
}

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.round(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, width)));
}

export function loadSidebarWidth(): number {
  if (typeof localStorage === "undefined") return DEFAULT_SIDEBAR_WIDTH;
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_SIDEBAR_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_SIDEBAR_WIDTH;
    return clampSidebarWidth(parsed);
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

export function saveSidebarWidth(width: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)));
  } catch {
    // Storage unavailable or full; the sidebar width just won't persist this session.
  }
}

export function loadComposerSendShortcutPreference(): ComposerSendShortcut {
  if (typeof localStorage === "undefined") return "enter";
  try {
    const raw = localStorage.getItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY);
    return raw === "ctrl_enter" ? "ctrl_enter" : "enter";
  } catch {
    return "enter";
  }
}

export function saveComposerSendShortcutPreference(
  preference: ComposerSendShortcut
): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, preference);
  } catch {
    // Storage unavailable or full; preference just won't persist this session.
  }
}

export function clampAppZoomLevel(zoom: number): number {
  if (!Number.isFinite(zoom)) return DEFAULT_APP_ZOOM;
  return Math.round(Math.min(MAX_APP_ZOOM, Math.max(MIN_APP_ZOOM, zoom)));
}

export function stepAppZoomLevel(current: number, direction: 1 | -1): number {
  return clampAppZoomLevel(current + direction * APP_ZOOM_STEP);
}

export function loadAppZoomPreference(): number {
  if (typeof localStorage === "undefined") return DEFAULT_APP_ZOOM;
  try {
    const raw = localStorage.getItem(APP_ZOOM_STORAGE_KEY);
    if (!raw) return DEFAULT_APP_ZOOM;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_APP_ZOOM;
    return clampAppZoomLevel(parsed);
  } catch {
    return DEFAULT_APP_ZOOM;
  }
}

export function saveAppZoomPreference(zoom: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(APP_ZOOM_STORAGE_KEY, String(clampAppZoomLevel(zoom)));
  } catch {
    // Storage unavailable or full; the zoom preference just won't persist this session.
  }
}

export function loadVaultInspectorOpen(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    return localStorage.getItem(VAULT_INSPECTOR_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveVaultInspectorOpen(open: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(VAULT_INSPECTOR_STORAGE_KEY, open ? "true" : "false");
  } catch {
    // Storage unavailable or full; preference just won't persist this session.
  }
}

export function loadSidebarCollapsed(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveSidebarCollapsed(collapsed: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? "true" : "false");
  } catch {
    // Storage unavailable or full; preference just won't persist this session.
  }
}

export function loadComposerFormattingOpen(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    return localStorage.getItem(COMPOSER_FORMATTING_OPEN_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveComposerFormattingOpen(open: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(COMPOSER_FORMATTING_OPEN_STORAGE_KEY, open ? "true" : "false");
  } catch {
    // Storage unavailable or full; preference just won't persist this session.
  }
}
