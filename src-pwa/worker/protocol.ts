export type WorkerEventName =
  | "realtime:presence_changed"
  | "realtime:typing_changed"
  | "realtime:message_upsert"
  | "realtime:read_receipts_batch"
  | "realtime:conversation_updated"
  | "realtime:contact_added"
  | "realtime:pins_changed"
  | "realtime:reactions_changed"
  | "realtime:poll_updated"
  | "realtime:conversation_removed"
  | "realtime:messages_expired"
  | "realtime:message_deleted"
  | "updater:state_changed"
  | "window:focus_changed"
  | "session:locked"
  | "session:profile_updated"
  | "preferences:contact_nicknames_updated"
  | "preferences:emoji_preferences_updated"
  | "preferences:conversation_organization_updated"
  | "notification:open_conversation"
  | "notification:play_sound"
  | "outbox:updated"
  | "outbox:delivered"
  | "phone_drop:item_added"
  | "phone_drop:item_deleted"
  | "phone_drop:unpaired"
  | "phone_drop:sync_needed";

export type WorkerMethod =
  | "auth_register"
  | "auth_login"
  | "auth_restore_session"
  | "auth_lock_session"
  | "auth_unlock_session"
  | "auth_logout"
  | "auth_change_password"
  | "auth_recovery_key_status"
  | "auth_generate_recovery_key"
  | "auth_recover_account"
  | "avatar_preview_file"
  | "profile_update"
  | "preferences_get"
  | "preferences_update"
  | "window_set_theme"
  | "open_external_url"
  | "conversation_quick_emoji_set"
  | "quick_reactions_set"
  | "contact_add_by_username"
  | "contact_list"
  | "contact_list_requests"
  | "contact_respond_request"
  | "contact_cancel_request"
  | "contact_remove"
  | "contact_block"
  | "contact_unblock"
  | "contact_nickname_set"
  | "conversation_list"
  | "conversation_open_note_to_self"
  | "conversation_start_direct"
  | "conversation_create_group"
  | "conversation_update_group_avatar"
  | "conversation_update_group_topic"
  | "conversation_rename_group"
  | "conversation_add_group_member"
  | "conversation_remove_group_member"
  | "conversation_leave_group"
  | "conversation_mark_all_read"
  | "conversation_set_disappearing_timer"
  | "conversation_set_background"
  | "message_load_initial"
  | "message_list"
  | "message_list_around"
  | "search_messages"
  | "conversation_list_shared_items"
  | "conversation_leaderboard"
  | "bookmark_toggle"
  | "bookmark_list"
  | "link_preview_fetch"
  | "message_send"
  | "message_edit"
  | "message_remove"
  | "message_remove_batch"
  | "message_forward"
  | "message_pin"
  | "message_unpin"
  | "message_list_pinned"
  | "message_toggle_reaction"
  | "message_mark_seen"
  | "typing_set_status"
  | "realtime_set_active_conversation"
  | "presence_set_status"
  | "message_save_attachment"
  | "message_copy_image"
  | "poll_create"
  | "poll_vote"
  | "poll_close"
  | "outbox_list"
  | "outbox_enqueue"
  | "outbox_enqueue_batch"
  | "outbox_flush"
  | "outbox_retry"
  | "outbox_cancel"
  | "update_get_status"
  | "update_check"
  | "update_install"
  | "attachment_stage_preview"
  | "attachment_stage_pasted_bytes"
  | "attachment_discard_staged_paste"
  | "load_media_blob"
  | "push_register_subscription"
  | "push_unregister_subscription"
  | "notify_app_visibility"
  | "notify_network_online"
  | "bug_report_submit"
  | "phone_drop_status"
  | "phone_drop_pair_create"
  | "phone_drop_unpair"
  | "phone_drop_list_items"
  | "phone_drop_send_text"
  | "phone_drop_send_image"
  | "phone_drop_delete_item"
  | "phone_drop_copy_image"
  | "phone_drop_save_image";

export interface WorkerRpcRequest {
  id: number;
  method: WorkerMethod;
  params: unknown;
}

export type WorkerRpcResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: string; message: string } };

export interface WorkerEventMessage {
  event: WorkerEventName;
  payload: unknown;
}

export class WorkerError extends Error {
  readonly code: string;

  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "WorkerError";
    this.code = code;
  }
}

export function toWorkerError(err: unknown): { code: string; message: string } {
  if (err instanceof WorkerError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof Error) {
    const code =
      typeof (err as { code?: unknown }).code === "string"
        ? (err as unknown as { code: string }).code
        : err.message === "VERIFICATION_FAILED" ||
            err.message === "SESSION_LOCKED" ||
            err.message === "NOT_AUTHENTICATED"
          ? err.message
          : "INTERNAL_ERROR";
    return { code, message: err.message };
  }
  return { code: "INTERNAL_ERROR", message: String(err) };
}
