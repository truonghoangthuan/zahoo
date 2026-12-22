import { useCallback, useSyncExternalStore } from "react";
import type { PresenceInfoDto, TypingUserDto } from "../lib/types";

export type PresenceStateDto = PresenceInfoDto;

type Listener = () => void;

const EMPTY_TYPING_USERS: TypingUserDto[] = [];
const EMPTY_ONLINE_USER_IDS: string[] = [];
const EMPTY_ONLINE_USER_ID_SET: Set<string> = new Set();
const EMPTY_PRESENCE_BY_USER: Record<string, PresenceStateDto> = {};
const EMPTY_LAST_ACTIVE_BY_USER: Record<string, string | null> = {};

function areTypingListsEqual(a: TypingUserDto[], b: TypingUserDto[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].user_id !== b[i].user_id || a[i].display_name !== b[i].display_name) {
      return false;
    }
  }
  return true;
}

function areStringArraysEqual(a: string[], b: string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function arePresenceMapsEqual(
  a: Record<string, PresenceStateDto>,
  b: Record<string, PresenceStateDto>
): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    const av = a[key];
    const bv = b[key];
    if (
      av.availability !== bv.availability ||
      av.status_note !== bv.status_note ||
      (av.status_expires_at ?? null) !== (bv.status_expires_at ?? null) ||
      (av.last_active_at ?? null) !== (bv.last_active_at ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function parseTimestampMs(value: string): number {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

function isTimestampEqualOrNewer(candidate: string, baseline: string): boolean {
  if (candidate === baseline) return true;
  const candidateMs = parseTimestampMs(candidate);
  const baselineMs = parseTimestampMs(baseline);
  if (candidateMs === Number.NEGATIVE_INFINITY && baselineMs === Number.NEGATIVE_INFINITY) {
    return candidate >= baseline;
  }
  return candidateMs >= baselineMs;
}

function pickNewerTimestamp(current: string, candidate: string): string {
  const currentMs = parseTimestampMs(current);
  const candidateMs = parseTimestampMs(candidate);
  if (currentMs === Number.NEGATIVE_INFINITY && candidateMs === Number.NEGATIVE_INFINITY) {
    return candidate > current ? candidate : current;
  }
  return candidateMs > currentMs ? candidate : current;
}

export function resolveEffectiveLastActive(
  userId: string,
  lastActiveByUser: Record<string, string | null>,
  ...fallbacks: Array<string | null | undefined>
): string | null {
  const hasOverride = Object.prototype.hasOwnProperty.call(lastActiveByUser, userId);
  const overrideVal = hasOverride ? lastActiveByUser[userId] : undefined;
  // Preserve explicit null privacy overrides even if presence_by_user or refreshed records carry a timestamp.
  if (overrideVal === null) {
    return null;
  }
  let best: string | null = typeof overrideVal === "string" ? overrideVal : null;
  for (const candidate of fallbacks) {
    if (typeof candidate !== "string") continue;
    best = best === null ? candidate : pickNewerTimestamp(best, candidate);
  }
  return best;
}

function notifyAll(listeners: Set<Listener> | undefined): void {
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    listener();
  }
}

export interface PresenceAndTypingStore {
  getTypingForConversation: (conversationId: string | null) => TypingUserDto[];
  subscribeTypingForConversation: (
    conversationId: string | null,
    listener: Listener
  ) => () => void;
  getOnlineUserIds: () => string[];
  getOnlineUserIdSet: () => Set<string>;
  subscribeOnlineUserIds: (listener: Listener) => () => void;
  getPresenceByUser: () => Record<string, PresenceStateDto>;
  subscribePresenceByUser: (listener: Listener) => () => void;
  getLastActiveByUser: () => Record<string, string | null>;
  subscribeLastActiveByUser: (listener: Listener) => () => void;
  setTypingForConversation: (conversationId: string, typingUsers: TypingUserDto[]) => void;
  clearTypingForConversation: (conversationId: string) => void;
  setPresenceSnapshot: (
    onlineUserIds: Iterable<string>,
    presenceByUser?: Record<string, PresenceStateDto>
  ) => void;
  setLastActiveSnapshot: (lastActiveByUser: Record<string, string | null>) => void;
  reconcileLastActiveSnapshot: (
    serverLastActive: Record<string, string | null | undefined>
  ) => void;
  resetPresenceAndTyping: () => void;
}

export function createPresenceAndTypingStore(): PresenceAndTypingStore {
  const typingByConv = new Map<string, TypingUserDto[]>();
  const typingListeners = new Map<string, Set<Listener>>();

  let onlineUserIds: string[] = EMPTY_ONLINE_USER_IDS;
  let onlineUserIdSet: Set<string> = EMPTY_ONLINE_USER_ID_SET;
  const onlineListeners = new Set<Listener>();

  let presenceByUser: Record<string, PresenceStateDto> = EMPTY_PRESENCE_BY_USER;
  const presenceListeners = new Set<Listener>();

  let lastActiveByUser: Record<string, string | null> = EMPTY_LAST_ACTIVE_BY_USER;
  const lastActiveListeners = new Set<Listener>();

  const getTypingForConversation = (conversationId: string | null): TypingUserDto[] => {
    if (!conversationId) return EMPTY_TYPING_USERS;
    return typingByConv.get(conversationId) ?? EMPTY_TYPING_USERS;
  };

  const subscribeTypingForConversation = (
    conversationId: string | null,
    listener: Listener
  ): (() => void) => {
    if (!conversationId) return () => {};
    let listeners = typingListeners.get(conversationId);
    if (!listeners) {
      listeners = new Set();
      typingListeners.set(conversationId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = typingListeners.get(conversationId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        typingListeners.delete(conversationId);
      }
    };
  };

  const setTypingForConversation = (
    conversationId: string,
    typingUsers: TypingUserDto[]
  ): void => {
    if (typingUsers.length === 0) {
      if (!typingByConv.has(conversationId)) return;
      typingByConv.delete(conversationId);
      notifyAll(typingListeners.get(conversationId));
      return;
    }
    const prev = typingByConv.get(conversationId) ?? EMPTY_TYPING_USERS;
    if (areTypingListsEqual(prev, typingUsers)) return;
    typingByConv.set(conversationId, typingUsers);
    notifyAll(typingListeners.get(conversationId));
  };

  const clearTypingForConversation = (conversationId: string): void => {
    setTypingForConversation(conversationId, EMPTY_TYPING_USERS);
  };

  const setPresenceSnapshot = (
    nextOnlineIterable: Iterable<string>,
    nextPresenceByUser?: Record<string, PresenceStateDto>
  ): void => {
    const dedupedOnlineSet = new Set(nextOnlineIterable);
    const nextOnlineIds =
      dedupedOnlineSet.size === 0 ? EMPTY_ONLINE_USER_IDS : Array.from(dedupedOnlineSet);
    const onlineChanged = !areStringArraysEqual(onlineUserIds, nextOnlineIds);
    if (onlineChanged) {
      onlineUserIds = nextOnlineIds;
      onlineUserIdSet =
        dedupedOnlineSet.size === 0 ? EMPTY_ONLINE_USER_ID_SET : dedupedOnlineSet;
      notifyAll(onlineListeners);
    }

    if (nextPresenceByUser !== undefined) {
      const normalizedPresence =
        Object.keys(nextPresenceByUser).length === 0
          ? EMPTY_PRESENCE_BY_USER
          : nextPresenceByUser;
      if (!arePresenceMapsEqual(presenceByUser, normalizedPresence)) {
        presenceByUser = normalizedPresence;
        notifyAll(presenceListeners);
      }
    }
  };

  const setLastActiveSnapshot = (incoming: Record<string, string | null>): void => {
    const keys = Object.keys(incoming);
    if (keys.length === 0) return;
    let changed = false;
    let next: Record<string, string | null> | null = null;
    for (const key of keys) {
      const nextVal = incoming[key] ?? null;
      const hasPrev = Object.prototype.hasOwnProperty.call(lastActiveByUser, key);
      const prevVal = hasPrev ? lastActiveByUser[key] : undefined;
      if (!hasPrev || prevVal !== nextVal) {
        if (!next) {
          next = { ...lastActiveByUser };
        }
        next[key] = nextVal;
        changed = true;
      }
    }
    if (changed && next) {
      lastActiveByUser = next;
      notifyAll(lastActiveListeners);
    }
  };

  const reconcileLastActiveSnapshot = (
    serverLastActive: Record<string, string | null | undefined>
  ): void => {
    const existingKeys = Object.keys(lastActiveByUser);
    if (existingKeys.length === 0) return;

    let changed = false;
    let next: Record<string, string | null> | null = null;
    for (const key of existingKeys) {
      const cachedVal = lastActiveByUser[key];
      // Preserve explicit null privacy overrides until a fresh last_active_by_user event arrives.
      if (cachedVal === null) continue;
      if (!Object.prototype.hasOwnProperty.call(serverLastActive, key)) continue;
      const serverVal = serverLastActive[key];
      if (serverVal === null) {
        if (!next) {
          next = { ...lastActiveByUser };
        }
        delete next[key];
        changed = true;
        continue;
      }
      if (typeof serverVal !== "string") continue;
      if (isTimestampEqualOrNewer(serverVal, cachedVal)) {
        if (!next) {
          next = { ...lastActiveByUser };
        }
        delete next[key];
        changed = true;
      }
    }
    if (changed && next) {
      lastActiveByUser = Object.keys(next).length === 0 ? EMPTY_LAST_ACTIVE_BY_USER : next;
      notifyAll(lastActiveListeners);
    }
  };

  const resetPresenceAndTyping = (): void => {
    const changedTypingConvIds = Array.from(typingByConv.keys());
    typingByConv.clear();

    const onlineChanged = onlineUserIds.length > 0;
    onlineUserIds = EMPTY_ONLINE_USER_IDS;
    onlineUserIdSet = EMPTY_ONLINE_USER_ID_SET;

    const presenceChanged = Object.keys(presenceByUser).length > 0;
    presenceByUser = EMPTY_PRESENCE_BY_USER;

    const lastActiveChanged = Object.keys(lastActiveByUser).length > 0;
    lastActiveByUser = EMPTY_LAST_ACTIVE_BY_USER;

    for (const cid of changedTypingConvIds) {
      notifyAll(typingListeners.get(cid));
    }
    if (onlineChanged) notifyAll(onlineListeners);
    if (presenceChanged) notifyAll(presenceListeners);
    if (lastActiveChanged) notifyAll(lastActiveListeners);
  };

  return {
    getTypingForConversation,
    subscribeTypingForConversation,
    getOnlineUserIds: () => onlineUserIds,
    getOnlineUserIdSet: () => onlineUserIdSet,
    subscribeOnlineUserIds: (listener) => {
      onlineListeners.add(listener);
      return () => {
        onlineListeners.delete(listener);
      };
    },
    getPresenceByUser: () => presenceByUser,
    subscribePresenceByUser: (listener) => {
      presenceListeners.add(listener);
      return () => {
        presenceListeners.delete(listener);
      };
    },
    getLastActiveByUser: () => lastActiveByUser,
    subscribeLastActiveByUser: (listener) => {
      lastActiveListeners.add(listener);
      return () => {
        lastActiveListeners.delete(listener);
      };
    },
    setTypingForConversation,
    clearTypingForConversation,
    setPresenceSnapshot,
    setLastActiveSnapshot,
    reconcileLastActiveSnapshot,
    resetPresenceAndTyping,
  };
}

export const defaultPresenceAndTypingStore = createPresenceAndTypingStore();

export const setTypingForConversation = (
  conversationId: string,
  typingUsers: TypingUserDto[]
): void => defaultPresenceAndTypingStore.setTypingForConversation(conversationId, typingUsers);

export const clearTypingForConversation = (conversationId: string): void =>
  defaultPresenceAndTypingStore.clearTypingForConversation(conversationId);

export const setPresenceSnapshot = (
  onlineUserIds: Iterable<string>,
  presenceByUser?: Record<string, PresenceStateDto>
): void => defaultPresenceAndTypingStore.setPresenceSnapshot(onlineUserIds, presenceByUser);

export const setLastActiveSnapshot = (lastActiveByUser: Record<string, string | null>): void =>
  defaultPresenceAndTypingStore.setLastActiveSnapshot(lastActiveByUser);

export const reconcileLastActiveSnapshot = (
  serverLastActive: Record<string, string | null | undefined>
): void => defaultPresenceAndTypingStore.reconcileLastActiveSnapshot(serverLastActive);

export const resetPresenceAndTyping = (): void =>
  defaultPresenceAndTypingStore.resetPresenceAndTyping();

export function useConversationTypingUsers(
  conversationId: string | null,
  store: PresenceAndTypingStore = defaultPresenceAndTypingStore
): TypingUserDto[] {
  const subscribe = useCallback(
    (listener: Listener) => store.subscribeTypingForConversation(conversationId, listener),
    [store, conversationId]
  );
  const getSnapshot = useCallback(
    () => store.getTypingForConversation(conversationId),
    [store, conversationId]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useOnlineUserIds(
  store: PresenceAndTypingStore = defaultPresenceAndTypingStore
): string[] {
  return useSyncExternalStore(
    store.subscribeOnlineUserIds,
    store.getOnlineUserIds,
    store.getOnlineUserIds
  );
}

export function useOnlineUserIdSet(
  store: PresenceAndTypingStore = defaultPresenceAndTypingStore
): Set<string> {
  return useSyncExternalStore(
    store.subscribeOnlineUserIds,
    store.getOnlineUserIdSet,
    store.getOnlineUserIdSet
  );
}

export function usePresenceByUser(
  store: PresenceAndTypingStore = defaultPresenceAndTypingStore
): Record<string, PresenceStateDto> {
  return useSyncExternalStore(
    store.subscribePresenceByUser,
    store.getPresenceByUser,
    store.getPresenceByUser
  );
}

export function useLastActiveByUser(
  store: PresenceAndTypingStore = defaultPresenceAndTypingStore
): Record<string, string | null> {
  return useSyncExternalStore(
    store.subscribeLastActiveByUser,
    store.getLastActiveByUser,
    store.getLastActiveByUser
  );
}
