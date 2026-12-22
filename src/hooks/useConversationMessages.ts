import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { extractErrorCode, tauriClient } from "../lib/tauri-client";
import type {
  ConversationDto,
  MessageDto,
  OutboxItemDto,
  PastedAttachmentInput,
  PinnedMessageDto,
  UserProfileDto,
} from "../lib/types";
import {
  createOptimisticMessage,
  findLastEditableOwnMessageId,
  findUnreadDividerMessageId,
  hasMoreOlderMessages,
  mergeOlderMessages,
  reconcileOptimisticMessage,
  removeOptimisticMessage,
  respectReducedMotion,
  syncPinnedMessage,
  upsertMessageWithReplySync,
} from "../lib/ui-polish";

import {
  ConversationViewCache,
  type ConversationViewSnapshot,
  createConversationSwitchTracker,
  createPrewarmController,
  MAX_CACHED_CONVERSATIONS,
} from "./conversationViewCache";

export {
  ConversationViewCache,
  type ConversationViewSnapshot,
  createConversationSwitchTracker,
  createPrewarmController,
  MAX_CACHED_CONVERSATIONS,
};

interface UseConversationMessagesOptions {
  user: UserProfileDto | null;
  selectedConversationId: string | null;
  conversationsRef: React.MutableRefObject<ConversationDto[]>;
  onResetConversationUi: () => void;
  onMessageCommitted: (msg: MessageDto) => void;
  onClearConversationUnread: (conversationId: string) => void;
  onRestoreDraft: (conversationId: string, text: string) => void;
}

export function useConversationMessages({
  user,
  selectedConversationId,
  conversationsRef,
  onResetConversationUi,
  onMessageCommitted,
  onClearConversationUnread,
  onRestoreDraft,
}: UseConversationMessagesOptions) {
  const [messages, setMessages] = useState<MessageDto[]>([]);
  const [pinnedMessages, setPinnedMessages] = useState<PinnedMessageDto[]>([]);
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingEarlierMessages, setLoadingEarlierMessages] = useState(false);
  const [liveMessageIds, setLiveMessageIds] = useState<Set<string>>(() => new Set());
  const [replyingTo, setReplyingTo] = useState<MessageDto | null>(null);
  const [replyQuoteText, setReplyQuoteText] = useState<string | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [autoEditMessageId, setAutoEditMessageId] = useState<string | null>(null);
  const [unreadDividerMessageId, setUnreadDividerMessageId] = useState<string | null>(null);
  const [outboxItems, setOutboxItems] = useState<OutboxItemDto[]>([]);
  const [isViewingHistorical, setIsViewingHistorical] = useState(false);
  const [historicalNewCount, setHistoricalNewCount] = useState(0);

  const viewCacheRef = useRef<ConversationViewCache>(new ConversationViewCache());
  const prewarmControllerRef = useRef<ReturnType<typeof createPrewarmController> | null>(null);
  if (!prewarmControllerRef.current) {
    prewarmControllerRef.current = createPrewarmController(
      viewCacheRef.current,
      (cid, limit) => tauriClient.messageLoadInitial(cid, limit)
    );
  }
  const loadSeqRef = useRef(0);
  const userRef = useRef(user);
  userRef.current = user;
  const selectedConvRef = useRef<string | null>(selectedConversationId);
  const prevSelectedConvRef = useRef<string | null>(null);
  selectedConvRef.current = selectedConversationId;
  const messagesRef = useRef<MessageDto[]>(messages);
  messagesRef.current = messages;
  const pinnedMessagesRef = useRef<PinnedMessageDto[]>(pinnedMessages);
  pinnedMessagesRef.current = pinnedMessages;
  const hasMoreHistoryRef = useRef<boolean>(hasMoreHistory);
  hasMoreHistoryRef.current = hasMoreHistory;
  const isViewingHistoricalRef = useRef<boolean>(isViewingHistorical);
  isViewingHistoricalRef.current = isViewingHistorical;
  const latestKnownMessageIdRef = useRef<string | null>(null);
  const replyingToRef = useRef<MessageDto | null>(replyingTo);
  replyingToRef.current = replyingTo;
  const replyQuoteTextRef = useRef<string | null>(replyQuoteText);
  replyQuoteTextRef.current = replyQuoteText;

  const markLiveMessage = useCallback((messageId: string) => {
    setLiveMessageIds((prev) => {
      if (prev.has(messageId)) return prev;
      const next = new Set(prev);
      next.add(messageId);
      return next;
    });
  }, []);

  const clearConversationCache = useCallback(() => {
    prewarmControllerRef.current?.invalidateAll();
  }, []);

  const prewarmConversation = useCallback(
    (conversationId: string) => {
      void prewarmControllerRef.current?.prewarm(conversationId, () => {
        return (
          Boolean(userRef.current) &&
          selectedConvRef.current !== conversationId &&
          conversationsRef.current.some((c) => c.id === conversationId)
        );
      });
    },
    [conversationsRef]
  );

  const evictConversationCache = useCallback((conversationId: string) => {
    viewCacheRef.current.evict(conversationId);
  }, []);

  const evictExpiredFromConversationCache = useCallback(
    (conversationId: string | null, expiredMessageIds: string[]) => {
      viewCacheRef.current.evictExpired(conversationId, expiredMessageIds);
    },
    []
  );

  const scrollRafRef = useRef<number | null>(null);
  const scrollDelayTimerRef = useRef<number | null>(null);
  const highlightClearTimerRef = useRef<number | null>(null);
  const pendingJumpRef = useRef<{ conversationId: string; messageId: string } | null>(null);

  const cancelPendingScroll = useCallback(() => {
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
    if (scrollDelayTimerRef.current !== null) {
      window.clearTimeout(scrollDelayTimerRef.current);
      scrollDelayTimerRef.current = null;
    }
    if (highlightClearTimerRef.current !== null) {
      window.clearTimeout(highlightClearTimerRef.current);
      highlightClearTimerRef.current = null;
    }
  }, []);

  useEffect(() => cancelPendingScroll, [cancelPendingScroll]);

  useEffect(() => {
    if (!user) {
      setOutboxItems([]);
      return;
    }
    let active = true;
    tauriClient
      .outboxList()
      .then((items) => {
        if (active) setOutboxItems(items);
      })
      .catch(() => {});
    const p1 = tauriClient
      .onOutboxUpdated((payload) => {
        if (!active) return;
        if (Array.isArray(payload?.items)) {
          setOutboxItems(payload.items);
        } else {
          void tauriClient
            .outboxList()
            .then((items) => {
              if (active) setOutboxItems(items);
            })
            .catch(() => {});
        }
      })
      .catch(() => null);
    const p2 = tauriClient
      .onOutboxDelivered(({ client_id, message }) => {
        if (!active) return;
        setOutboxItems((prev) => prev.filter((item) => item.client_id !== client_id));
        if (selectedConvRef.current === message.conversation_id) {
          markLiveMessage(message.id);
          setMessages((prev) => upsertMessageWithReplySync(prev, message));
        }
        onMessageCommitted(message);
      })
      .catch(() => null);
    const p3 = tauriClient
      .onMessageDeleted(({ message_id, conversation_id }) => {
        if (!active) return;
        if (conversation_id) {
          viewCacheRef.current.evictExpired(conversation_id, [message_id]);
        } else {
          viewCacheRef.current.removeByMessageId(message_id);
        }
        if (!conversation_id || selectedConvRef.current === conversation_id) {
          setMessages((prev) => prev.filter((m) => m.id !== message_id));
        }
      })
      .catch(() => null);
    return () => {
      active = false;
      p1.then((fn) => fn?.());
      p2.then((fn) => fn?.());
      p3.then((fn) => fn?.());
    };
  }, [user, onMessageCommitted, markLiveMessage]);

  useEffect(() => {
    const prevCid = prevSelectedConvRef.current;
    if (
      prevCid &&
      prevCid !== selectedConversationId &&
      !isViewingHistoricalRef.current &&
      messagesRef.current.length > 0
    ) {
      viewCacheRef.current.set(prevCid, {
        messages: messagesRef.current,
        pinnedMessages: pinnedMessagesRef.current,
        hasMoreHistory: hasMoreHistoryRef.current,
        syncedAt: Date.now(),
      });
    }
    prevSelectedConvRef.current = selectedConversationId;

    setReplyingTo(null);
    onResetConversationUi();
    setHighlightedMessageId(null);
    setUnreadDividerMessageId(null);
    setLoadingEarlierMessages(false);
    setIsViewingHistorical(false);
    setHistoricalNewCount(0);
    setLiveMessageIds((prev) => (prev.size === 0 ? prev : new Set()));
    latestKnownMessageIdRef.current = null;

    if (!user || !selectedConversationId) {
      loadSeqRef.current += 1;
      tauriClient.realtimeSetActiveConversation(null).catch(() => {});
      setLoadingMessages(false);
      setHasMoreHistory(false);
      setMessages([]);
      setPinnedMessages([]);
      return;
    }

    const seq = ++loadSeqRef.current;
    tauriClient.realtimeSetActiveConversation(selectedConversationId).catch(() => {});
    const unreadSnapshot =
      conversationsRef.current.find((c) => c.id === selectedConversationId)?.unread_count ?? 0;
    const pendingJump =
      pendingJumpRef.current?.conversationId === selectedConversationId
        ? pendingJumpRef.current
        : null;
    if (pendingJump) {
      pendingJumpRef.current = null;
    }

    const cached = !pendingJump ? viewCacheRef.current.get(selectedConversationId) : undefined;
    if (cached) {
      messagesRef.current = cached.messages;
      setMessages(cached.messages);
      setPinnedMessages(cached.pinnedMessages);
      setHasMoreHistory(cached.hasMoreHistory);
      setLoadingMessages(false);
      latestKnownMessageIdRef.current =
        cached.messages[cached.messages.length - 1]?.id ?? null;
      setUnreadDividerMessageId(
        findUnreadDividerMessageId(cached.messages, unreadSnapshot, user.id)
      );
    } else {
      messagesRef.current = [];
      setMessages([]);
      setPinnedMessages([]);
      setHasMoreHistory(false);
      setLoadingMessages(true);
    }

    let cancelled = false;
    Promise.all([
      tauriClient.messageLoadInitial(selectedConversationId, 50),
      pendingJump
        ? tauriClient.messageListAround(selectedConversationId, pendingJump.messageId, 50).catch(() => [])
        : Promise.resolve(null),
    ])
      .then(([{ messages: list, pinned_messages: pins }, around]) => {
        if (cancelled || loadSeqRef.current !== seq) return;
        const latestId = list[list.length - 1]?.id ?? null;
        latestKnownMessageIdRef.current = latestId;
        const detached = Boolean(
          around && around.length > 0 && latestId && !around.some((m) => m.id === latestId)
        );
        const resolved = around && around.length > 0 ? around : list;
        const nextHasMore =
          around && around.length > 0 ? true : hasMoreOlderMessages(list.length, 50);
        messagesRef.current = resolved;
        setMessages(resolved);
        setPinnedMessages(pins);
        setLoadingMessages(false);
        setIsViewingHistorical(detached);
        setHistoricalNewCount(0);
        setHasMoreHistory(nextHasMore);
        setUnreadDividerMessageId(findUnreadDividerMessageId(list, unreadSnapshot, user.id));
        if (!detached) {
          viewCacheRef.current.set(selectedConversationId, {
            messages: resolved,
            pinnedMessages: pins,
            hasMoreHistory: nextHasMore,
            syncedAt: Date.now(),
          });
        }
        const lastIncoming = [...list]
          .reverse()
          .find((m) => m.sender_id !== user.id && !m.is_removed);
        if (lastIncoming) {
          tauriClient
            .messageMarkSeen(selectedConversationId, lastIncoming.id)
            .then(() => {
              if (!cancelled && loadSeqRef.current === seq) {
                onClearConversationUnread(selectedConversationId);
              }
            })
            .catch(() => {});
        } else if (unreadSnapshot > 0) {
          onClearConversationUnread(selectedConversationId);
        }
        if (pendingJump) {
          void scrollToMessage(pendingJump.messageId);
        }
      })
      .catch(() => {
        if (!cancelled && loadSeqRef.current === seq) {
          setLoadingMessages(false);
          if (!cached) {
            setMessages([]);
            setPinnedMessages([]);
            setHasMoreHistory(false);
          }
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    user,
    selectedConversationId,
    conversationsRef,
    onResetConversationUi,
    onClearConversationUnread,
  ]);

  const scrollToMessage = useCallback(
    async (messageId: string) => {
      const cid = selectedConvRef.current;
      if (cid && !messagesRef.current.some((m) => m.id === messageId)) {
        try {
          const around = await tauriClient.messageListAround(cid, messageId, 50);
          if (selectedConvRef.current === cid && around.length > 0) {
            const latestId = latestKnownMessageIdRef.current;
            const detached = Boolean(latestId && !around.some((m) => m.id === latestId));
            messagesRef.current = around;
            setMessages(around);
            setIsViewingHistorical(detached);
            if (detached) {
              setHistoricalNewCount(0);
            }
            setHasMoreHistory(true);
          }
        } catch {
          // Fall through to best-effort DOM scroll.
        }
      }
      cancelPendingScroll();
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        scrollDelayTimerRef.current = window.setTimeout(() => {
          scrollDelayTimerRef.current = null;
          const el = document.getElementById(`msg-${messageId}`);
          if (el) {
            el.scrollIntoView({ behavior: respectReducedMotion("smooth"), block: "center" });
            setHighlightedMessageId(messageId);
            highlightClearTimerRef.current = window.setTimeout(() => {
              highlightClearTimerRef.current = null;
              setHighlightedMessageId((cur) => (cur === messageId ? null : cur));
            }, 1800);
          }
        }, 30);
      });
    },
    [cancelPendingScroll]
  );

  const handleEditLastMessage = useCallback(() => {
    if (!user) return;
    const targetId = findLastEditableOwnMessageId(messages, user.id);
    if (!targetId) return;
    scrollToMessage(targetId);
    setAutoEditMessageId(targetId);
  }, [messages, user, scrollToMessage]);

  const handleJumpToPresent = useCallback(async () => {
    const cid = selectedConvRef.current;
    if (!cid) return;
    try {
      const { messages: list, pinned_messages: pins } =
        await tauriClient.messageLoadInitial(cid, 50);
      if (selectedConvRef.current !== cid) return;
      latestKnownMessageIdRef.current = list[list.length - 1]?.id ?? null;
      messagesRef.current = list;
      setMessages(list);
      setPinnedMessages(pins);
      setHasMoreHistory(hasMoreOlderMessages(list.length, 50));
      setIsViewingHistorical(false);
      setHistoricalNewCount(0);
    } catch {
      // Leave current slice intact on transient failure.
    }
  }, []);

  const handleLoadEarlierMessages = useCallback(async () => {
    if (!selectedConversationId || loadingEarlierMessages) return;
    const oldest = messages[0];
    if (!oldest) return;
    const targetCid = selectedConversationId;
    setLoadingEarlierMessages(true);
    try {
      const older = await tauriClient.messageList(
        targetCid,
        50,
        oldest.created_at,
        oldest.id
      );
      if (selectedConvRef.current !== targetCid) return;
      setMessages((prev) => mergeOlderMessages(prev, older));
      setHasMoreHistory(hasMoreOlderMessages(older.length, 50));
    } catch {
      // Leave hasMoreHistory as-is for retry.
    } finally {
      if (selectedConvRef.current === targetCid) {
        setLoadingEarlierMessages(false);
      }
    }
  }, [selectedConversationId, messages, loadingEarlierMessages]);

  const handleSendMessage = useCallback(
    async (
      text?: string,
      attachmentPath?: string,
      pastedAttachment?: PastedAttachmentInput,
      attachments?: import("../lib/composer").StagedAttachmentItem[],
      linkPreview?: import("../lib/types").LinkPreviewDto | null
    ) => {
      if (!user || !selectedConversationId) return;
      const convId = selectedConversationId;
      const replyTarget = replyingToRef.current;
      const replyQuote = replyTarget ? replyQuoteTextRef.current : null;
      if (replyTarget) {
        setReplyingTo(null);
        setReplyQuoteText(null);
      }

      const firstItem = attachments?.[0];
      const firstSpoiler = Boolean(firstItem?.isSpoiler);
      const firstBlobId = firstItem?.pastedBlobId;
      const firstWidth = firstItem?.width ?? null;
      const firstHeight = firstItem?.height ?? null;

      if (attachments && attachments.length > 0) {
        const batchItems: import("../lib/types").OutboxBatchItemInput[] = attachments.map(
          (item, index) => ({
            text: index === 0 ? text : undefined,
            attachment_path: item.source === "path" ? item.filePath : undefined,
            reply_to_message_id: index === 0 ? replyTarget?.id : undefined,
            reply_quote_text: index === 0 ? replyQuote : null,
            attachment_is_spoiler: Boolean(item.isSpoiler),
            pasted_attachment:
              item.source === "pasted" && !item.pastedBlobId ? item.pasted : undefined,
            pasted_blob_id: item.pastedBlobId,
            attachment_width: item.width ?? null,
            attachment_height: item.height ?? null,
            link_preview: index === 0 ? linkPreview ?? null : null,
          })
        );
        const queued = await tauriClient.outboxEnqueueBatch(convId, batchItems);
        setOutboxItems((prev) => {
          const next = [...prev];
          for (const q of queued) {
            if (!next.some((i) => i.client_id === q.client_id)) {
              next.push(q);
            }
          }
          return next;
        });
        return;
      }

      if (typeof navigator !== "undefined" && !navigator.onLine) {
        const queued = await tauriClient.outboxEnqueue(
          convId,
          text,
          attachmentPath,
          replyTarget?.id,
          pastedAttachment,
          linkPreview,
          replyQuote,
          firstSpoiler,
          firstBlobId,
          firstWidth,
          firstHeight
        );
        setOutboxItems((prev) =>
          prev.some((i) => i.client_id === queued.client_id) ? prev : [...prev, queued]
        );
        return;
      }

      if (!attachmentPath && !pastedAttachment && text) {
        const conv = conversationsRef.current.find((c) => c.id === convId);
        const optimistic = createOptimisticMessage({
          conversationId: convId,
          user,
          text,
          epoch: conv?.current_epoch ?? 1,
          replyingTo: replyTarget,
        });
        if (optimistic.reply_to && replyQuote) {
          optimistic.reply_to = {
            ...optimistic.reply_to,
            quoted_text: replyQuote,
          };
        }
        markLiveMessage(optimistic.id);
        setMessages((prev) => [...prev, optimistic]);
        try {
          const sent = await tauriClient.messageSend(
            convId,
            text,
            undefined,
            replyTarget?.id,
            undefined,
            linkPreview,
            replyQuote
          );
          if (selectedConvRef.current === convId) {
            markLiveMessage(sent.id);
            setMessages((prev) => reconcileOptimisticMessage(prev, optimistic.id, sent));
          }
          onMessageCommitted(sent);
        } catch (err) {
          if (extractErrorCode(err) === "NETWORK_ERROR") {
            if (selectedConvRef.current === convId) {
              setMessages((prev) => removeOptimisticMessage(prev, optimistic.id));
            }
            const queued = await tauriClient.outboxEnqueue(
              convId,
              text,
              undefined,
              replyTarget?.id,
              undefined,
              linkPreview,
              replyQuote
            );
            setOutboxItems((prev) =>
              prev.some((i) => i.client_id === queued.client_id) ? prev : [...prev, queued]
            );
            return;
          }
          if (selectedConvRef.current === convId) {
            setMessages((prev) => removeOptimisticMessage(prev, optimistic.id));
            setReplyingTo((cur) => cur ?? replyTarget);
            setReplyQuoteText((cur) => cur ?? replyQuote);
          } else {
            onRestoreDraft(convId, text);
          }
          throw err;
        }
        return;
      }

      try {
        const sent = await tauriClient.messageSend(
          convId,
          text,
          attachmentPath,
          replyTarget?.id,
          pastedAttachment,
          linkPreview,
          replyQuote,
          firstSpoiler,
          firstBlobId,
          firstWidth,
          firstHeight
        );
        if (selectedConvRef.current === convId) {
          markLiveMessage(sent.id);
          setMessages((prev) => upsertMessageWithReplySync(prev, sent));
        }
        onMessageCommitted(sent);
      } catch (err) {
        if (extractErrorCode(err) === "NETWORK_ERROR") {
          const queued = await tauriClient.outboxEnqueue(
            convId,
            text,
            attachmentPath,
            replyTarget?.id,
            pastedAttachment,
            linkPreview,
            replyQuote,
            firstSpoiler,
            firstBlobId,
            firstWidth,
            firstHeight
          );
          setOutboxItems((prev) =>
            prev.some((i) => i.client_id === queued.client_id) ? prev : [...prev, queued]
          );
          return;
        }
        if (selectedConvRef.current === convId && replyTarget) {
          setReplyingTo((cur) => cur ?? replyTarget);
          setReplyQuoteText((cur) => cur ?? replyQuote);
        }
        throw err;
      }
    },
    [user, selectedConversationId, conversationsRef, onMessageCommitted, onRestoreDraft]
  );

  const handleEditMessage = useCallback(async (mid: string, text: string) => {
    const targetCid = selectedConvRef.current;
    const updated = await tauriClient.messageEdit(mid, text);
    if (selectedConvRef.current !== targetCid) return;
    setMessages((prev) => upsertMessageWithReplySync(prev, updated));
    setPinnedMessages((prev) => syncPinnedMessage(prev, updated));
  }, []);

  const handleRemoveMessage = useCallback(async (mid: string) => {
    const targetCid = selectedConvRef.current;
    const wiped = await tauriClient.messageRemove(mid);
    if (selectedConvRef.current !== targetCid) return;
    setMessages((prev) => upsertMessageWithReplySync(prev, wiped));
    setPinnedMessages((prev) => syncPinnedMessage(prev, wiped));
  }, []);

  const handleRemoveMessagesBatch = useCallback(
    async (messageIds: string[]): Promise<string[]> => {
      if (!selectedConversationId || messageIds.length === 0) return [];
      const targetCid = selectedConversationId;
      const res = await tauriClient.messageRemoveBatch(targetCid, messageIds);
      if (selectedConvRef.current !== targetCid) return res.removed_ids;
      if (res.updated_messages.length > 0) {
        setMessages((prev) => {
          let next = prev;
          for (const wiped of res.updated_messages) {
            next = upsertMessageWithReplySync(next, wiped);
          }
          return next;
        });
        setPinnedMessages((prev) => {
          let next = prev;
          for (const wiped of res.updated_messages) {
            next = syncPinnedMessage(next, wiped);
          }
          return next;
        });
      }
      return res.removed_ids;
    },
    [selectedConversationId]
  );

  const handleTogglePinMessage = useCallback(
    async (msg: MessageDto) => {
      if (!selectedConversationId) return;
      const targetCid = selectedConversationId;
      if (msg.is_pinned) {
        await tauriClient.messageUnpin(targetCid, msg.id);
        if (selectedConvRef.current !== targetCid) return;
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msg.id
              ? {
                  ...m,
                  is_pinned: false,
                  pinned_at: null,
                  pinned_by_display_name: null,
                }
              : m
          )
        );
      } else {
        const pinned = await tauriClient.messagePin(targetCid, msg.id);
        if (selectedConvRef.current !== targetCid) return;
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? pinned.message : m)));
      }
      const updatedPins = await tauriClient.messageListPinned(targetCid);
      if (selectedConvRef.current !== targetCid) return;
      setPinnedMessages(updatedPins);
    },
    [selectedConversationId]
  );

  const handleUnpinMessage = useCallback(
    async (mid: string) => {
      if (!selectedConversationId) return;
      const targetCid = selectedConversationId;
      await tauriClient.messageUnpin(targetCid, mid);
      if (selectedConvRef.current !== targetCid) return;
      const updatedPins = await tauriClient.messageListPinned(targetCid);
      if (selectedConvRef.current !== targetCid) return;
      setPinnedMessages(updatedPins);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === mid
            ? {
                ...m,
                is_pinned: false,
                pinned_at: null,
                pinned_by_display_name: null,
              }
            : m
        )
      );
    },
    [selectedConversationId]
  );

  const handleStartReply = useCallback(
    (msg: MessageDto, quoteText?: string | null) => {
      setReplyingTo(msg);
      setReplyQuoteText(quoteText ?? null);
    },
    []
  );
  const handleCancelReply = useCallback(() => {
    setReplyingTo(null);
    setReplyQuoteText(null);
  }, []);
  const handleAutoEditConsumed = useCallback(() => setAutoEditMessageId(null), []);

  const handleToggleReaction = useCallback(
    async (messageId: string, emoji: string) => {
      if (!selectedConversationId || !user) return;
      let previousReactions: MessageDto["reactions"] | null = null;
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== messageId) return m;
          previousReactions = m.reactions;
          const existing = m.reactions.find((r) => r.emoji === emoji);
          let nextReactions: MessageDto["reactions"];
          if (existing) {
            if (existing.reacted_by_me) {
              nextReactions = m.reactions
                .map((r) =>
                  r.emoji === emoji
                    ? {
                        ...r,
                        count: Math.max(0, r.count - 1),
                        reacted_by_me: false,
                        reactors: r.reactors.filter((u) => u.user_id !== user.id),
                      }
                    : r
                )
                .filter((r) => r.count > 0);
            } else {
              nextReactions = m.reactions.map((r) =>
                r.emoji === emoji
                  ? {
                      ...r,
                      count: r.count + 1,
                      reacted_by_me: true,
                      reactors: [
                        ...r.reactors,
                        { user_id: user.id, display_name: user.display_name },
                      ],
                    }
                  : r
              );
            }
          } else {
            nextReactions = [
              ...m.reactions,
              {
                emoji,
                count: 1,
                reacted_by_me: true,
                reactors: [{ user_id: user.id, display_name: user.display_name }],
              },
            ];
          }
          return { ...m, reactions: nextReactions };
        })
      );
      try {
        const updatedReactions = await tauriClient.messageToggleReaction(
          selectedConversationId,
          messageId,
          emoji
        );
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, reactions: updatedReactions } : m))
        );
      } catch (err) {
        if (previousReactions !== null) {
          const rollback = previousReactions;
          setMessages((prev) =>
            prev.map((m) => (m.id === messageId ? { ...m, reactions: rollback } : m))
          );
        }
        throw err;
      }
    },
    [selectedConversationId, user]
  );

  const handleVotePoll = useCallback(
    async (messageId: string, optionIndices: number[]) => {
      if (!selectedConversationId || !user) return;
      const picked = new Set(optionIndices);
      let previousPoll: MessageDto["poll"] = null;
      let captured = false;
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== messageId || !m.poll) return m;
          previousPoll = m.poll;
          captured = true;
          const nextOptions = m.poll.options.map((opt) => {
            const shouldVote = picked.has(opt.index);
            if (shouldVote === opt.voted_by_me) return opt;
            const voters = shouldVote
              ? [...opt.voters, { user_id: user.id, display_name: user.display_name }]
              : opt.voters.filter((v) => v.user_id !== user.id);
            return {
              ...opt,
              voted_by_me: shouldVote,
              vote_count: voters.length,
              voters,
            };
          });
          const distinctVoters = new Set<string>();
          for (const opt of nextOptions) {
            for (const v of opt.voters) distinctVoters.add(v.user_id);
          }
          return {
            ...m,
            poll: {
              ...m.poll,
              options: nextOptions,
              total_voters: distinctVoters.size,
            },
          };
        })
      );
      try {
        const updatedPoll = await tauriClient.pollVote(
          selectedConversationId,
          messageId,
          optionIndices
        );
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, poll: updatedPoll } : m))
        );
      } catch (err) {
        if (captured) {
          const rollback = previousPoll;
          setMessages((prev) =>
            prev.map((m) => (m.id === messageId ? { ...m, poll: rollback } : m))
          );
        }
        throw err;
      }
    },
    [selectedConversationId, user]
  );

  const handleClosePoll = useCallback(
    async (messageId: string) => {
      if (!selectedConversationId) return;
      const updatedPoll = await tauriClient.pollClose(selectedConversationId, messageId);
      setMessages((prev) =>
        prev.map((m) => (m.id === messageId ? { ...m, poll: updatedPoll } : m))
      );
    },
    [selectedConversationId]
  );

  const resetOnLogout = useCallback(() => {
    loadSeqRef.current += 1;
    prewarmControllerRef.current?.invalidateAll();
    selectedConvRef.current = null;
    prevSelectedConvRef.current = null;
    cancelPendingScroll();
    setMessages([]);
    setOutboxItems([]);
    setPinnedMessages([]);
    setLiveMessageIds(new Set());
    setLoadingMessages(false);
    setReplyingTo(null);
    setReplyQuoteText(null);
    setHasMoreHistory(false);
    setLoadingEarlierMessages(false);
    setUnreadDividerMessageId(null);
    setHighlightedMessageId(null);
    setAutoEditMessageId(null);
    setIsViewingHistorical(false);
    setHistoricalNewCount(0);
    latestKnownMessageIdRef.current = null;
  }, [cancelPendingScroll]);

  const mergedMessages = useMemo(() => {
    if (!user || !selectedConversationId) return messages;
    const convOutbox = outboxItems.filter((item) => item.conversation_id === selectedConversationId);
    if (convOutbox.length === 0) return messages;
    const existingIds = new Set(messages.map((m) => m.id));
    const messageById = new Map(messages.map((m) => [m.id, m]));
    const extras: MessageDto[] = convOutbox
      .filter((item) => !existingIds.has(item.client_id))
      .map((item) => {
        const replyParent = item.reply_to_message_id
          ? messageById.get(item.reply_to_message_id)
          : undefined;
        return {
          id: item.client_id,
          conversation_id: item.conversation_id,
          sender_id: user.id,
          sender_username: user.username,
          sender_display_name: user.display_name,
          sender_avatar_url: user.avatar_url,
          epoch: 1,
          status: "verified",
          text: item.text,
          attachment: item.attachment_file_name
            ? {
                mime_type: item.attachment_mime_type ?? "application/octet-stream",
                file_name: item.attachment_file_name,
                size_bytes: 0,
                kind: item.attachment_kind ?? "file",
                is_executable: false,
                is_spoiler: Boolean(item.attachment_is_spoiler),
                media_url: null,
              }
            : null,
          reply_to: replyParent
            ? {
                message_id: replyParent.id,
                sender_id: replyParent.sender_id,
                sender_display_name: replyParent.sender_display_name,
                status: replyParent.status,
                text: replyParent.text,
                quoted_text: item.reply_quote_text ?? null,
                has_attachment: Boolean(replyParent.attachment),
                attachment_mime: replyParent.attachment?.mime_type ?? null,
                is_edited: replyParent.is_edited,
              }
            : null,
          is_forwarded: false,
          is_pinned: false,
          pinned_at: null,
          pinned_by_display_name: null,
          is_edited: false,
          edited_at: null,
          is_removed: false,
          removed_at: null,
          created_at: item.created_at,
          seen_by: [],
          reactions: [],
          poll: null,
          pending: item.status !== "failed",
          outboxStatus: item.status,
          outboxError: item.error_message,
        };
      });
    return extras.length > 0 ? [...messages, ...extras] : messages;
  }, [messages, outboxItems, user, selectedConversationId]);

  const scheduleJumpToMessage = useCallback((conversationId: string, messageId: string) => {
    pendingJumpRef.current = { conversationId, messageId };
  }, []);

  return {
    messages: mergedMessages,
    setMessages,
    pinnedMessages,
    setPinnedMessages,
    hasMoreHistory,
    loadingMessages,
    loadingEarlierMessages,
    liveMessageIds,
    markLiveMessage,
    clearConversationCache,
    prewarmConversation,
    evictConversationCache,
    evictExpiredFromConversationCache,
    isViewingHistorical,
    isViewingHistoricalRef,
    historicalNewCount,
    setHistoricalNewCount,
    replyingTo,
    replyQuoteText,
    setReplyingTo,
    handleStartReply,
    highlightedMessageId,
    autoEditMessageId,
    unreadDividerMessageId,
    scrollToMessage,
    scheduleJumpToMessage,
    handleJumpToPresent,
    handleEditLastMessage,
    handleLoadEarlierMessages,
    handleSendMessage,
    handleEditMessage,
    handleRemoveMessage,
    handleRemoveMessagesBatch,
    handleTogglePinMessage,
    handleUnpinMessage,
    handleToggleReaction,
    handleVotePoll,
    handleClosePoll,
    handleCancelReply,
    handleAutoEditConsumed,
    resetOnLogout,
  };
}
