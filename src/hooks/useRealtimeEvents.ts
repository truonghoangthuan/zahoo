import { useEffect, useRef } from "react";
import { playNotificationChime } from "../lib/sound";
import { tauriClient } from "../lib/tauri-client";
import type {
  AvailabilityStatus,
  ConversationAlertMode,
  ConversationDto,
  MessageDto,
  PinnedMessageDto,
  PresenceInfoDto,
  TimedMuteDto,
  TypingUserDto,
  UserProfileDto,
} from "../lib/types";
import {
  appendMessageToast,
  applyAttentionUpsertToConversations,
  applyMessageUpsertToConversations,
  applyReadReceiptsBatch,
  buildMessageNotificationPreview,
  getConversationTitle,
  mergeConversationUpdate,
  type MessageNotificationToast,
  resolveUserDisplayName,
  shouldShowMessageNotificationToast,
  syncPinnedMessage,
  upsertMessageWithReplySync,
} from "../lib/ui-polish";

interface UseRealtimeEventsOptions {
  userId: string | null;
  userRef: React.MutableRefObject<UserProfileDto | null>;
  selectedConversationIdRef: React.MutableRefObject<string | null>;
  conversationsRef: React.MutableRefObject<ConversationDto[]>;
  mutedConversationIdsRef: React.MutableRefObject<string[]>;
  conversationAlertModesRef?: React.MutableRefObject<Record<string, ConversationAlertMode>>;
  myAvailabilityRef?: React.MutableRefObject<AvailabilityStatus>;
  notificationSoundEnabledRef?: React.MutableRefObject<boolean>;
  isWindowFocusedRef?: React.MutableRefObject<boolean>;
  contactNicknamesRef?: React.MutableRefObject<Record<string, string>>;
  setOnlineUserIds?: React.Dispatch<React.SetStateAction<Set<string>>>;
  setPresenceByUser?: React.Dispatch<React.SetStateAction<Record<string, PresenceInfoDto>>>;
  onPresenceSnapshot?: (
    onlineUserIds: string[],
    presenceByUser?: Record<string, PresenceInfoDto>
  ) => void;
  onLastActiveMap?: (lastActiveByUser: Record<string, string | null>) => void;
  onLocalPresenceSync?: (local: PresenceInfoDto) => void;
  setTypingByConv?: React.Dispatch<React.SetStateAction<Record<string, TypingUserDto[]>>>;
  onTypingUpdate?: (conversationId: string, typingUsers: TypingUserDto[]) => void;
  setMessages: React.Dispatch<React.SetStateAction<MessageDto[]>>;
  setPinnedMessages: React.Dispatch<React.SetStateAction<PinnedMessageDto[]>>;
  setMessageToasts: React.Dispatch<React.SetStateAction<MessageNotificationToast[]>>;
  setConversations: React.Dispatch<React.SetStateAction<ConversationDto[]>>;
  onRefreshContactsAndConversations: () => Promise<void>;
  onConversationRemoved?: (conversationId: string) => void;
  isViewingHistoricalRef?: React.MutableRefObject<boolean>;
  onHistoricalNewMessage?: () => void;
  onConversationOrganizationUpdated?: (payload: {
    conversation_alert_modes: Record<string, ConversationAlertMode>;
    muted_conversation_ids: string[];
    timed_mutes: Record<string, TimedMuteDto>;
    archived_conversation_ids: string[];
    pinned_conversation_ids?: string[];
    manually_unread_conversation_ids?: string[];
  }) => void;
  onMessagesExpired?: (payload: {
    conversation_id: string;
    message_ids: string[];
  }) => void;
  onMessageDeleted?: (payload: {
    message_id: string;
    conversation_id: string | null;
  }) => void;
  onLiveMessageArrived?: (messageId: string) => void;
}

const MAX_COUNTED_UNREAD_IDS = 500;

export function shouldAutoMarkIncomingSeen(
  msg: Pick<MessageDto, "sender_id" | "is_removed">,
  currentUserId: string,
  isWindowFocused: boolean | undefined
): boolean {
  return (
    msg.sender_id !== currentUserId &&
    !msg.is_removed &&
    isWindowFocused !== false
  );
}

export function useRealtimeEvents({
  userId,
  userRef,
  selectedConversationIdRef,
  conversationsRef,
  mutedConversationIdsRef,
  conversationAlertModesRef,
  myAvailabilityRef,
  notificationSoundEnabledRef,
  isWindowFocusedRef,
  contactNicknamesRef,
  setOnlineUserIds,
  setPresenceByUser,
  onPresenceSnapshot,
  onLastActiveMap,
  onLocalPresenceSync,
  setTypingByConv,
  onTypingUpdate,
  setMessages,
  setPinnedMessages,
  setMessageToasts,
  setConversations,
  onRefreshContactsAndConversations,
  onConversationRemoved,
  isViewingHistoricalRef,
  onHistoricalNewMessage,
  onConversationOrganizationUpdated,
  onMessagesExpired,
  onMessageDeleted,
  onLiveMessageArrived,
}: UseRealtimeEventsOptions) {
  const countedUnreadIdsRef = useRef<Set<string>>(new Set());
  const onLiveMessageArrivedRef = useRef(onLiveMessageArrived);
  onLiveMessageArrivedRef.current = onLiveMessageArrived;
  const onPresenceSnapshotRef = useRef(onPresenceSnapshot);
  onPresenceSnapshotRef.current = onPresenceSnapshot;
  const onTypingUpdateRef = useRef(onTypingUpdate);
  onTypingUpdateRef.current = onTypingUpdate;

  useEffect(() => {
    countedUnreadIdsRef.current.clear();
    if (!userId) return;
    let cancelled = false;

    const unlisteners = Promise.all([
      tauriClient.onPresenceChanged(({ online_user_ids, presence_by_user, last_active_by_user }) => {
        onPresenceSnapshotRef.current?.(online_user_ids, presence_by_user);
        setOnlineUserIds?.(new Set(online_user_ids));
        if (presence_by_user && setPresenceByUser) {
          setPresenceByUser(presence_by_user);
        }
        if (presence_by_user && onLocalPresenceSync && presence_by_user[userId]) {
          onLocalPresenceSync(presence_by_user[userId]);
        }
        if (last_active_by_user && onLastActiveMap) {
          onLastActiveMap(last_active_by_user);
        }
      }),
      tauriClient.onTypingChanged(({ conversation_id, typing_users }) => {
        onTypingUpdateRef.current?.(conversation_id, typing_users);
        setTypingByConv?.((prev) => ({
          ...prev,
          [conversation_id]: typing_users,
        }));
      }),
      tauriClient.onMessageUpsert((msg) => {
        const currentUser = userRef.current;
        if (!currentUser) return;
        const activeConvId = selectedConversationIdRef.current;

        if (msg.conversation_id === activeConvId) {
          if (isViewingHistoricalRef?.current) {
            setMessages((prev) => {
              if (prev.some((m) => m.id === msg.id)) {
                return upsertMessageWithReplySync(prev, msg);
              }
              queueMicrotask(() => onHistoricalNewMessage?.());
              return prev;
            });
          } else {
            setMessages((prev) => {
              if (!msg.is_removed && !prev.some((m) => m.id === msg.id)) {
                queueMicrotask(() => onLiveMessageArrivedRef.current?.(msg.id));
              }
              return upsertMessageWithReplySync(prev, msg);
            });
          }
          setPinnedMessages((prev) => syncPinnedMessage(prev, msg));
          if (shouldAutoMarkIncomingSeen(msg, currentUser.id, isWindowFocusedRef?.current)) {
            tauriClient.messageMarkSeen(msg.conversation_id, msg.id).catch(() => {});
          }
        } else {
          const conv = conversationsRef.current.find((c) => c.id === msg.conversation_id);
          if (
            shouldShowMessageNotificationToast(
              msg,
              currentUser.id,
              activeConvId,
              mutedConversationIdsRef.current,
              conversationAlertModesRef?.current[msg.conversation_id],
              currentUser.username,
              myAvailabilityRef?.current,
              conv?.is_group === true
            )
          ) {
            if (
              myAvailabilityRef?.current !== "dnd" &&
              isWindowFocusedRef?.current &&
              notificationSoundEnabledRef?.current
            ) {
              playNotificationChime();
            }
            if (conv) {
              const nicks = contactNicknamesRef?.current;
              setMessageToasts((prev) =>
                appendMessageToast(prev, {
                  id: msg.id,
                  conversationId: msg.conversation_id,
                  conversationTitle: getConversationTitle(conv, currentUser.id, nicks),
                  senderDisplayName: resolveUserDisplayName(
                    msg.sender_id,
                    msg.sender_display_name,
                    nicks
                  ),
                  preview: buildMessageNotificationPreview(msg),
                })
              );
            }
        }
        }

        const knownConversation = conversationsRef.current.some(
          (c) => c.id === msg.conversation_id
        );
        if (!knownConversation) {
          onRefreshContactsAndConversations();
          return;
        }
        setConversations((prev) => {
          const activeFocusedConvId =
            isWindowFocusedRef?.current === false ? null : activeConvId;
          const res = applyMessageUpsertToConversations(
            prev,
            msg,
            currentUser.id,
            activeFocusedConvId,
            countedUnreadIdsRef.current
          );
          if (res.incrementedUnread) {
            const set = countedUnreadIdsRef.current;
            if (set.size >= MAX_COUNTED_UNREAD_IDS) {
              const oldest = set.values().next().value;
              if (oldest !== undefined) set.delete(oldest);
            }
            set.add(msg.id);
          }
          return applyAttentionUpsertToConversations(
            res.next,
            msg,
            currentUser.id,
            currentUser.username,
            false
          );
        });
      }),
      tauriClient.onReadReceiptsBatch(({ conversation_id, receipts }) => {
        if (conversation_id === selectedConversationIdRef.current) {
          setMessages((prev) => applyReadReceiptsBatch(prev, receipts));
        }
      }),
      tauriClient.onConversationUpdated((conv) => {
        setConversations((prev) => mergeConversationUpdate(prev, conv));
      }),
      tauriClient.onContactAdded(() => {
        onRefreshContactsAndConversations();
      }),
      tauriClient.onPinsChanged(({ conversation_id }) => {
        if (conversation_id === selectedConversationIdRef.current) {
          tauriClient
            .messageListPinned(conversation_id)
            .then((pins) => {
              if (selectedConversationIdRef.current === conversation_id) {
                setPinnedMessages(pins);
              }
            })
            .catch(() => {});
        }
      }),
      tauriClient.onReactionsChanged(({ conversation_id, message_id, reactions }) => {
        if (conversation_id === selectedConversationIdRef.current) {
          setMessages((prev) =>
            prev.map((m) => (m.id === message_id ? { ...m, reactions } : m))
          );
        }
      }),
      tauriClient.onPollUpdated(({ conversation_id, message_id, poll }) => {
        if (conversation_id === selectedConversationIdRef.current) {
          setMessages((prev) =>
            prev.map((m) => (m.id === message_id ? { ...m, poll } : m))
          );
          setPinnedMessages((prev) =>
            prev.map((p) =>
              p.message_id === message_id ? { ...p, message: { ...p.message, poll } } : p
            )
          );
        }
      }),
      tauriClient.onConversationRemoved(({ conversation_id }) => {
        setConversations((prev) => prev.filter((c) => c.id !== conversation_id));
        onConversationRemoved?.(conversation_id);
      }),
      tauriClient.onConversationOrganizationUpdated((payload) => {
        onConversationOrganizationUpdated?.(payload);
      }),
      tauriClient.onMessagesExpired((payload) => {
        onMessagesExpired?.(payload);
      }),
      tauriClient.onMessageDeleted((payload) => {
        onMessageDeleted?.(payload);
      }),
    ]);

    unlisteners.then((fns) => {
      if (cancelled) {
        fns.forEach((fn) => fn());
      }
    });

    return () => {
      cancelled = true;
      unlisteners.then((fns) => fns.forEach((fn) => fn()));
    };
  }, [
    userId,
    userRef,
    selectedConversationIdRef,
    conversationsRef,
    mutedConversationIdsRef,
    setOnlineUserIds,
    setTypingByConv,
    setMessages,
    setPinnedMessages,
    setMessageToasts,
    setConversations,
    onRefreshContactsAndConversations,
    onConversationRemoved,
    isViewingHistoricalRef,
    onHistoricalNewMessage,
  ]);
}
