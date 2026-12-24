import { initCryptoWasm } from "./crypto-bridge";
import {
  handleAuthChangePassword,
  handleAuthGenerateRecoveryKey,
  handleAuthLockSession,
  handleAuthLogin,
  handleAuthLogout,
  handleAuthRecoverAccount,
  handleAuthRecoveryKeyStatus,
  handleAuthRegister,
  handleAuthRestoreSession,
  handleAuthUnlockSession,
  handleNotifyAppVisibility,
  handleProfileUpdate,
} from "./handlers/auth";
import {
  handleContactAddByUsername,
  handleContactBlock,
  handleContactCancelRequest,
  handleContactList,
  handleContactListRequests,
  handleContactNicknameSet,
  handleContactRemove,
  handleContactRespondRequest,
  handleContactUnblock,
} from "./handlers/contacts";
import {
  handleConversationAddGroupMember,
  handleConversationCreateGroup,
  handleConversationLeaveGroup,
  handleConversationList,
  handleConversationMarkAllRead,
  handleConversationOpenNoteToSelf,
  handleConversationRemoveGroupMember,
  handleConversationRenameGroup,
  handleConversationSetBackground,
  handleConversationSetDisappearingTimer,
  handleConversationStartDirect,
  handleConversationUpdateGroupAvatar,
  handleConversationUpdateGroupTopic,
} from "./handlers/conversations";
import {
  handleAttachmentDiscardStagedPaste,
  handleAttachmentStagePastedBytes,
  handleAttachmentStagePreview,
  handleBookmarkList,
  handleBookmarkToggle,
  handleConversationLeaderboard,
  handleConversationListSharedItems,
  handleLinkPreviewFetch,
  handleLoadMediaBlob,
  handleMessageEdit,
  handleMessageForward,
  handleMessageList,
  handleMessageListAround,
  handleMessageListPinned,
  handleMessageLoadInitial,
  handleMessageMarkSeen,
  handleMessagePin,
  handleMessageRemove,
  handleMessageRemoveBatch,
  handleMessageSend,
  handleMessageToggleReaction,
  handleMessageUnpin,
  handleOutboxEnqueue,
  handleOutboxEnqueueBatch,
  handleOutboxList,
  handlePollClose,
  handlePollCreate,
  handlePollVote,
  handlePresenceSetStatus,
  handleRealtimeSetActiveConversation,
  handleSearchMessages,
  handleTypingSetStatus,
} from "./handlers/messages";
import {
  handleBugReportSubmit,
  handleConversationQuickEmojiSet,
  handlePhoneDropListItems,
  handlePhoneDropPairCreate,
  handlePhoneDropStatus,
  handlePhoneDropUnsupported,
  handlePreferencesGet,
  handlePreferencesUpdate,
  handlePushRegisterSubscription,
  handlePushUnregisterSubscription,
  handleQuickReactionsSet,
  handleUpdateGetStatus,
} from "./handlers/preferences";
import {
  toWorkerError,
  WorkerError,
  type WorkerEventMessage,
  type WorkerMethod,
  type WorkerRpcRequest,
  type WorkerRpcResponse,
} from "./protocol";
import { WorkerState, type WorkerRuntimeOptions } from "./state";
import { PwaVault } from "./vault";

export type {
  WorkerEventMessage,
  WorkerEventName,
  WorkerMethod,
  WorkerRpcRequest,
  WorkerRpcResponse,
} from "./protocol";

export class WorkerRuntime {
  private readonly state: WorkerState;

  constructor(opts: WorkerRuntimeOptions) {
    this.state = new WorkerState(opts);
    this.state.outboxSender = async (item) => {
      const dto = await handleMessageSend(this.state, {
        conversationId: item.conversation_id,
        text: item.text ?? undefined,
        replyToMessageId: item.reply_to_message_id ?? undefined,
        replyQuoteText: item.reply_quote_text,
        linkPreview: item.link_preview ?? null,
        attachmentIsSpoiler: item.attachment_is_spoiler,
      });
      this.state.emit("outbox:delivered", { client_id: item.client_id, message: dto });
      return dto;
    };
  }

  async dispatch(method: WorkerMethod, rawParams: unknown = {}): Promise<unknown> {
    const p = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<
      string,
      unknown
    >;

    switch (method) {
      // Auth & Profile
      case "auth_register":
        return handleAuthRegister(this.state, p as never);
      case "auth_login":
        return handleAuthLogin(this.state, p as never);
      case "auth_restore_session":
        return handleAuthRestoreSession(this.state);
      case "auth_lock_session":
        return handleAuthLockSession(this.state);
      case "auth_unlock_session":
        return handleAuthUnlockSession(this.state, p as never);
      case "auth_logout":
        return handleAuthLogout(this.state);
      case "auth_change_password":
        return handleAuthChangePassword(this.state, p as never);
      case "auth_recovery_key_status":
        return handleAuthRecoveryKeyStatus(this.state);
      case "auth_generate_recovery_key":
        return handleAuthGenerateRecoveryKey(this.state, p as never);
      case "auth_recover_account":
        return handleAuthRecoverAccount(this.state, p as never);
      case "profile_update":
        return handleProfileUpdate(this.state, p as never);
      case "avatar_preview_file":
        return "";

      // Preferences & Push
      case "preferences_get":
        return handlePreferencesGet(this.state);
      case "preferences_update":
        return handlePreferencesUpdate(this.state, p as never);
      case "conversation_quick_emoji_set":
        return handleConversationQuickEmojiSet(this.state, p as never);
      case "quick_reactions_set":
        return handleQuickReactionsSet(this.state, p as never);
      case "push_register_subscription":
        return handlePushRegisterSubscription(this.state, p as never);
      case "push_unregister_subscription":
        return handlePushUnregisterSubscription(this.state, p as never);
      case "notify_app_visibility":
        return handleNotifyAppVisibility(this.state, p as never);
      case "notify_network_online":
        this.state.realtime.reconnectNow();
        await this.state.outbox.flush();
        return;

      // Contacts
      case "contact_add_by_username":
        return handleContactAddByUsername(this.state, p as never);
      case "contact_list":
        return handleContactList(this.state);
      case "contact_list_requests":
        return handleContactListRequests(this.state);
      case "contact_respond_request":
        return handleContactRespondRequest(this.state, p as never);
      case "contact_cancel_request":
        return handleContactCancelRequest(this.state, p as never);
      case "contact_remove":
        return handleContactRemove(this.state, p as never);
      case "contact_block":
        return handleContactBlock(this.state, p as never);
      case "contact_unblock":
        return handleContactUnblock(this.state, p as never);
      case "contact_nickname_set":
        return handleContactNicknameSet(this.state, p as never);

      // Conversations
      case "conversation_list":
        return handleConversationList(this.state);
      case "conversation_open_note_to_self":
        return handleConversationOpenNoteToSelf(this.state);
      case "conversation_start_direct":
        return handleConversationStartDirect(this.state, p as never);
      case "conversation_create_group":
        return handleConversationCreateGroup(this.state, p as never);
      case "conversation_update_group_avatar":
        return handleConversationUpdateGroupAvatar(this.state, p as never);
      case "conversation_update_group_topic":
        return handleConversationUpdateGroupTopic(this.state, p as never);
      case "conversation_rename_group":
        return handleConversationRenameGroup(this.state, p as never);
      case "conversation_add_group_member":
        return handleConversationAddGroupMember(this.state, p as never);
      case "conversation_remove_group_member":
        return handleConversationRemoveGroupMember(this.state, p as never);
      case "conversation_leave_group":
        return handleConversationLeaveGroup(this.state, p as never);
      case "conversation_mark_all_read":
        return handleConversationMarkAllRead(this.state);
      case "conversation_set_disappearing_timer":
        return handleConversationSetDisappearingTimer(this.state, p as never);
      case "conversation_set_background":
        return handleConversationSetBackground(this.state, p as never);

      // Messages, Polls, Search & Media
      case "message_load_initial":
        return handleMessageLoadInitial(this.state, p as never);
      case "message_list":
        return handleMessageList(this.state, p as never);
      case "message_list_around":
        return handleMessageListAround(this.state, p as never);
      case "search_messages":
        return handleSearchMessages(this.state, p as never);
      case "conversation_list_shared_items":
        return handleConversationListSharedItems(this.state, p as never);
      case "conversation_leaderboard":
        return handleConversationLeaderboard(this.state, p as never);
      case "bookmark_toggle":
        return handleBookmarkToggle(this.state, p as never);
      case "bookmark_list":
        return handleBookmarkList(this.state);
      case "link_preview_fetch":
        return handleLinkPreviewFetch(this.state, p as never);
      case "message_send":
        return handleMessageSend(this.state, p as never);
      case "message_edit":
        return handleMessageEdit(this.state, p as never);
      case "message_remove":
        return handleMessageRemove(this.state, p as never);
      case "message_remove_batch":
        return handleMessageRemoveBatch(this.state, p as never);
      case "message_forward":
        return handleMessageForward(this.state, p as never);
      case "message_pin":
        return handleMessagePin(this.state, p as never);
      case "message_unpin":
        return handleMessageUnpin(this.state, p as never);
      case "message_list_pinned":
        return handleMessageListPinned(this.state, p as never);
      case "message_toggle_reaction":
        return handleMessageToggleReaction(this.state, p as never);
      case "message_mark_seen":
        return handleMessageMarkSeen(this.state, p as never);
      case "typing_set_status":
        return handleTypingSetStatus(this.state, p as never);
      case "realtime_set_active_conversation":
        return handleRealtimeSetActiveConversation(this.state, p as never);
      case "presence_set_status":
        return handlePresenceSetStatus(this.state, p as never);
      case "poll_create":
        return handlePollCreate(this.state, p as never);
      case "poll_vote":
        return handlePollVote(this.state, p as never);
      case "poll_close":
        return handlePollClose(this.state, p as never);
      case "load_media_blob":
        return handleLoadMediaBlob(this.state, p as never);
      case "attachment_stage_preview":
        return handleAttachmentStagePreview(this.state, p as never);
      case "attachment_stage_pasted_bytes":
        return handleAttachmentStagePastedBytes(this.state, p as never);
      case "attachment_discard_staged_paste":
        return handleAttachmentDiscardStagedPaste(this.state, p as never);

      // Outbox
      case "outbox_list":
        return handleOutboxList(this.state, p as never);
      case "outbox_enqueue":
        return handleOutboxEnqueue(this.state, p as never);
      case "outbox_enqueue_batch":
        return handleOutboxEnqueueBatch(this.state, p as never);
      case "outbox_flush":
        await this.state.outbox.flush();
        return;
      case "outbox_retry":
        return this.state.outbox.retry(String(p.clientId ?? ""));
      case "outbox_cancel":
        await this.state.outbox.cancel(String(p.clientId ?? ""));
        return;

      // Desktop-only safe no-ops
      case "window_set_theme":
      case "open_external_url":
      case "message_copy_image":
        return;
      case "message_save_attachment":
      case "phone_drop_save_image":
        return false;
      case "update_get_status":
      case "update_check":
      case "update_install":
        return handleUpdateGetStatus();
      case "bug_report_submit":
        return handleBugReportSubmit(this.state, p as never);
      case "phone_drop_status":
        return handlePhoneDropStatus();
      case "phone_drop_pair_create":
        return handlePhoneDropPairCreate();
      case "phone_drop_list_items":
        return handlePhoneDropListItems();
      case "phone_drop_unpair":
      case "phone_drop_send_text":
      case "phone_drop_send_image":
      case "phone_drop_delete_item":
      case "phone_drop_copy_image":
        return handlePhoneDropUnsupported();

      default:
        throw new WorkerError("UNKNOWN_METHOD", `Unknown method: ${String(method)}`);
    }
  }

  /** Test-only inspection helper (never exposed via postMessage). */
  getDebugState() {
    return {
      hasRawPrivateKeys: Boolean(this.state.x25519Priv && this.state.ed25519Priv),
      epochKeyCacheSize: this.state.epochKeyCache.size,
      searchIndexHits: (q: string) => this.state.searchIndex.search(q).total_matches,
    };
  }

  /** Test-only helper for crafting adversarial signed envelopes. */
  getRawKeysForTest() {
    if (!this.state.session || !this.state.ed25519Priv) return null;
    return {
      userId: this.state.session.user_id,
      ed25519Priv: new Uint8Array(this.state.ed25519Priv),
    };
  }

  /** Test-only helper for crafting adversarial signed envelopes. */
  getEpochKeyForTest(conversationId: string, epoch: number): Uint8Array | null {
    const ek = this.state.getCachedEpochKey(conversationId, epoch);
    return ek ? new Uint8Array(ek) : null;
  }
}

// Dedicated Web Worker bootstrap when running in browser worker scope.
const isDedicatedWorker =
  typeof WorkerGlobalScope !== "undefined" &&
  typeof self !== "undefined" &&
  self instanceof WorkerGlobalScope;

if (isDedicatedWorker) {
  let runtimePromise: Promise<WorkerRuntime> | null = null;
  const workerSelf = self as unknown as {
    postMessage: (msg: unknown, transfer?: Transferable[]) => void;
    onmessage: ((ev: MessageEvent<WorkerRpcRequest>) => void) | null;
  };

  const getRuntime = (): Promise<WorkerRuntime> => {
    if (!runtimePromise) {
      runtimePromise = (async () => {
        await initCryptoWasm();
        const vault = await PwaVault.open();
        const url = (import.meta as unknown as { env?: Record<string, string> }).env
          ?.VITE_SUPABASE_URL ?? "";
        const anonKey = (import.meta as unknown as { env?: Record<string, string> }).env
          ?.VITE_SUPABASE_ANON_KEY ?? "";
        return new WorkerRuntime({
          supabaseConfig: { url, anonKey },
          vault,
          onEvent: (event, payload) => {
            const msg: WorkerEventMessage = { event, payload };
            workerSelf.postMessage(msg);
          },
        });
      })();
    }
    return runtimePromise;
  };

  workerSelf.onmessage = (ev: MessageEvent<WorkerRpcRequest>) => {
    const req = ev.data;
    if (!req || typeof req.id !== "number" || typeof req.method !== "string") return;
    void (async () => {
      try {
        const rt = await getRuntime();
        const result = await rt.dispatch(req.method, req.params);
        const resp: WorkerRpcResponse = { id: req.id, ok: true, result };
        if (
          req.method === "load_media_blob" &&
          result &&
          typeof result === "object" &&
          (result as { bytes?: unknown }).bytes instanceof Uint8Array
        ) {
          const bytes = (result as { bytes: Uint8Array }).bytes;
          const transfer: Transferable[] = [bytes.buffer];
          workerSelf.postMessage(resp, transfer);
          return;
        }
        workerSelf.postMessage(resp);
      } catch (err) {
        const resp: WorkerRpcResponse = {
          id: req.id,
          ok: false,
          error: toWorkerError(err),
        };
        workerSelf.postMessage(resp);
      }
    })();
  };
}
