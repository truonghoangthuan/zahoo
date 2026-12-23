use std::collections::{BTreeMap, HashMap};

use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::crypto::emoji_catalog::is_valid_reaction_emoji;
use crate::crypto::keys::IdentityKeyPair;
use crate::crypto::user_state::{
    encrypt_and_sign_user_state, merge_synced_user_state, verify_and_decrypt_user_state,
    EncryptedUserStateEnvelope, LwwEntry, SyncedBookmark, SyncedPrivacyPrefs, SyncedReadWatermark,
    SyncedTimedMute, SyncedUserStateV1,
};
use crate::platform::dpapi::{
    save_contact_nicknames, save_emoji_prefs, AvailabilityStatus, ConversationAlertMode,
    DpapiProtectedEmojiPreferences, DpapiProtectedNicknames, DpapiProtectedSession,
    LocalReadWatermark, SavedBookmarkEntry, TimedMuteEntry,
};
use crate::platform::preferences::{save_preferences_to_path, DesktopPreferences};
use crate::supabase::UserEncryptedStateRow;

use super::{AppError, AppState};

const MAX_CAS_RETRIES: usize = 3;
const MAX_SAVED_BOOKMARKS: usize = 500;
const MAX_CUSTOM_QUICK_SEND_ENTRIES: usize = 500;

/// Sentinel timestamp (`9999-12-31T23:59:59Z`) stored in `push_user_settings.dnd_until`
/// when `AvailabilityStatus::Dnd` is enabled without an explicit expiration.
pub const INDEFINITE_DND_SENTINEL_EPOCH_SECS: i64 = 253_402_300_799;

pub fn indefinite_dnd_until() -> DateTime<Utc> {
    DateTime::<Utc>::from_timestamp(INDEFINITE_DND_SENTINEL_EPOCH_SECS, 0)
        .expect("valid indefinite DND sentinel")
}

fn next_monotonic_ts(prev: Option<DateTime<Utc>>, now: DateTime<Utc>) -> DateTime<Utc> {
    match prev {
        Some(p) if now <= p => p + chrono::Duration::microseconds(1),
        _ => now,
    }
}

pub(crate) fn alert_mode_to_str(mode: ConversationAlertMode) -> String {
    match mode {
        ConversationAlertMode::All => "all".to_string(),
        ConversationAlertMode::MentionsOnly => "mentions_only".to_string(),
        ConversationAlertMode::Muted => "muted".to_string(),
    }
}

fn parse_alert_mode(raw: &str) -> Option<ConversationAlertMode> {
    match raw {
        "all" => Some(ConversationAlertMode::All),
        "mentions_only" => Some(ConversationAlertMode::MentionsOnly),
        "muted" => Some(ConversationAlertMode::Muted),
        _ => None,
    }
}

pub(crate) fn bookmark_key(conversation_id: Uuid, message_id: Uuid) -> String {
    format!("{conversation_id}:{message_id}")
}

fn to_synced_bookmark(entry: &SavedBookmarkEntry) -> SyncedBookmark {
    SyncedBookmark {
        conversation_id: entry.conversation_id,
        message_id: entry.message_id,
        sender_id: entry.sender_id,
        sender_display_name: entry.sender_display_name.clone(),
        text_preview: entry.text_preview.clone(),
        attachment_file_name: entry.attachment_file_name.clone(),
        attachment_is_spoiler: entry.attachment_is_spoiler,
        expires_at: entry.expires_at,
        message_created_at: entry.message_created_at,
        saved_at: entry.saved_at,
    }
}

fn from_synced_bookmark(entry: &SyncedBookmark) -> SavedBookmarkEntry {
    SavedBookmarkEntry {
        conversation_id: entry.conversation_id,
        message_id: entry.message_id,
        sender_id: entry.sender_id,
        sender_display_name: entry.sender_display_name.clone(),
        text_preview: entry.text_preview.clone(),
        attachment_file_name: entry.attachment_file_name.clone(),
        attachment_is_spoiler: entry.attachment_is_spoiler,
        expires_at: entry.expires_at,
        message_created_at: entry.message_created_at,
        saved_at: entry.saved_at,
    }
}

/// Builds a baseline snapshot from existing session fields using `UNIX_EPOCH` so
/// pre-existing defaults on a newly signed-in device never overwrite newer remote entries.
pub(crate) fn ensure_snapshot_mut(
    cur: &mut DpapiProtectedSession,
) -> &mut SyncedUserStateV1 {
    if cur.synced_state_snapshot.is_none() {
        let mut snap = SyncedUserStateV1::default();
        let epoch = DateTime::UNIX_EPOCH;
        for b in &cur.saved_bookmarks {
            snap.bookmarks.insert(
                bookmark_key(b.conversation_id, b.message_id),
                LwwEntry {
                    value: Some(to_synced_bookmark(b)),
                    updated_at: b.saved_at.max(epoch),
                },
            );
        }
        for (uid, nick) in &cur.contact_nicknames {
            snap.contact_nicknames.insert(
                *uid,
                LwwEntry {
                    value: Some(nick.clone()),
                    updated_at: epoch,
                },
            );
        }
        for cid in &cur.archived_conversation_ids {
            snap.archived_conversations.insert(
                *cid,
                LwwEntry {
                    value: Some(true),
                    updated_at: epoch,
                },
            );
        }
        for cid in &cur.pinned_conversation_ids {
            snap.pinned_conversations.insert(
                *cid,
                LwwEntry {
                    value: Some(true),
                    updated_at: epoch,
                },
            );
        }
        for cid in &cur.manually_unread_conversation_ids {
            snap.manually_unread_conversations.insert(
                *cid,
                LwwEntry {
                    value: Some(true),
                    updated_at: epoch,
                },
            );
        }
        for (cid, mode) in &cur.conversation_alert_modes {
            snap.conversation_alert_modes.insert(
                *cid,
                LwwEntry {
                    value: Some(alert_mode_to_str(*mode)),
                    updated_at: epoch,
                },
            );
        }
        for cid in &cur.muted_conversation_ids {
            snap.conversation_alert_modes
                .entry(*cid)
                .or_insert_with(|| LwwEntry {
                    value: Some(alert_mode_to_str(ConversationAlertMode::Muted)),
                    updated_at: epoch,
                });
        }
        for (cid, tm) in &cur.timed_mutes {
            snap.timed_mutes.insert(
                *cid,
                LwwEntry {
                    value: Some(SyncedTimedMute {
                        muted_until: tm.muted_until,
                        previous_mode: alert_mode_to_str(tm.previous_mode),
                    }),
                    updated_at: epoch,
                },
            );
        }
        for (cid, emoji) in &cur.quick_send_emojis {
            snap.quick_send_emojis.insert(
                *cid,
                LwwEntry {
                    value: Some(emoji.clone()),
                    updated_at: epoch,
                },
            );
        }
        if !cur.quick_reaction_emojis.is_empty() {
            snap.quick_reaction_emojis = LwwEntry {
                value: Some(cur.quick_reaction_emojis.clone()),
                updated_at: epoch,
            };
        }
        for (cid, wm) in &cur.local_read_watermarks {
            snap.local_read_watermarks.insert(
                *cid,
                LwwEntry {
                    value: Some(SyncedReadWatermark {
                        created_at: wm.created_at,
                        message_id: wm.message_id,
                    }),
                    updated_at: wm.created_at.max(epoch),
                },
            );
        }
        cur.synced_state_snapshot = Some(snap);
    }
    cur.synced_state_snapshot.as_mut().expect("snapshot initialized")
}

fn build_local_state_for_sync(sess: &DpapiProtectedSession) -> SyncedUserStateV1 {
    if let Some(ref snap) = sess.synced_state_snapshot {
        return snap.clone();
    }
    let mut temp = sess.clone();
    let snap = ensure_snapshot_mut(&mut temp);
    let now = Utc::now();
    // Pre-existing non-empty per-user DPAPI items on a legacy session get `now` when never
    // synced before so Device A's local state is published on first sync instead of losing to
    // defaults. Global `preferences.json` privacy booleans are intentionally NOT stamped here
    // so another user's leftover local flags never overwrite this user's remote `privacy_prefs`.
    if sess.synced_state_version == 0 {
        for entry in snap.bookmarks.values_mut() {
            if entry.updated_at == DateTime::UNIX_EPOCH {
                entry.updated_at = now;
            }
        }
        for entry in snap.contact_nicknames.values_mut() {
            entry.updated_at = now;
        }
        for entry in snap.archived_conversations.values_mut() {
            entry.updated_at = now;
        }
        for entry in snap.pinned_conversations.values_mut() {
            entry.updated_at = now;
        }
        for entry in snap.manually_unread_conversations.values_mut() {
            entry.updated_at = now;
        }
        for entry in snap.conversation_alert_modes.values_mut() {
            entry.updated_at = now;
        }
        for entry in snap.timed_mutes.values_mut() {
            entry.updated_at = now;
        }
        for entry in snap.quick_send_emojis.values_mut() {
            entry.updated_at = now;
        }
        if snap.quick_reaction_emojis.value.is_some() {
            snap.quick_reaction_emojis.updated_at = now;
        }
    }
    snap.clone()
}

pub(crate) fn record_bookmark_upsert(cur: &mut DpapiProtectedSession, entry: &SavedBookmarkEntry) {
    let now = Utc::now();
    let key = bookmark_key(entry.conversation_id, entry.message_id);
    let snap = ensure_snapshot_mut(cur);
    let ts = next_monotonic_ts(snap.bookmarks.get(&key).map(|e| e.updated_at), now);
    snap.bookmarks.insert(
        key,
        LwwEntry {
            value: Some(to_synced_bookmark(entry)),
            updated_at: ts,
        },
    );
}

pub(crate) fn record_bookmark_delete(
    cur: &mut DpapiProtectedSession,
    conversation_id: Uuid,
    message_id: Uuid,
) {
    let now = Utc::now();
    let key = bookmark_key(conversation_id, message_id);
    let snap = ensure_snapshot_mut(cur);
    let ts = next_monotonic_ts(snap.bookmarks.get(&key).map(|e| e.updated_at), now);
    snap.bookmarks.insert(
        key,
        LwwEntry {
            value: None,
            updated_at: ts,
        },
    );
}

pub(crate) fn record_nickname_change(
    cur: &mut DpapiProtectedSession,
    target_id: Uuid,
    nickname: Option<String>,
) {
    let now = Utc::now();
    let snap = ensure_snapshot_mut(cur);
    let ts = next_monotonic_ts(
        snap.contact_nicknames.get(&target_id).map(|e| e.updated_at),
        now,
    );
    snap.contact_nicknames.insert(
        target_id,
        LwwEntry {
            value: nickname,
            updated_at: ts,
        },
    );
}

pub(crate) fn record_bool_set_diff(
    map: &mut BTreeMap<Uuid, LwwEntry<bool>>,
    prev: &[Uuid],
    next: &[Uuid],
    now: DateTime<Utc>,
) {
    for cid in prev {
        if !next.contains(cid) {
            let ts = next_monotonic_ts(map.get(cid).map(|e| e.updated_at), now);
            map.insert(
                *cid,
                LwwEntry {
                    value: Some(false),
                    updated_at: ts,
                },
            );
        }
    }
    for cid in next {
        let already_true = map.get(cid).is_some_and(|e| e.value == Some(true));
        if !already_true || !prev.contains(cid) {
            let ts = next_monotonic_ts(map.get(cid).map(|e| e.updated_at), now);
            map.insert(
                *cid,
                LwwEntry {
                    value: Some(true),
                    updated_at: ts,
                },
            );
        }
    }
}

pub(crate) fn record_alert_modes_diff(
    cur: &mut DpapiProtectedSession,
    prev: &HashMap<Uuid, ConversationAlertMode>,
    next: &HashMap<Uuid, ConversationAlertMode>,
) {
    let now = Utc::now();
    let snap = ensure_snapshot_mut(cur);
    for cid in prev.keys() {
        if !next.contains_key(cid) {
            let ts = next_monotonic_ts(
                snap.conversation_alert_modes.get(cid).map(|e| e.updated_at),
                now,
            );
            snap.conversation_alert_modes.insert(
                *cid,
                LwwEntry {
                    value: None,
                    updated_at: ts,
                },
            );
        }
    }
    for (cid, mode) in next {
        if prev.get(cid) != Some(mode) || !snap.conversation_alert_modes.contains_key(cid) {
            let ts = next_monotonic_ts(
                snap.conversation_alert_modes.get(cid).map(|e| e.updated_at),
                now,
            );
            snap.conversation_alert_modes.insert(
                *cid,
                LwwEntry {
                    value: Some(alert_mode_to_str(*mode)),
                    updated_at: ts,
                },
            );
        }
    }
}

pub(crate) fn record_timed_mutes_diff(
    cur: &mut DpapiProtectedSession,
    prev: &HashMap<Uuid, TimedMuteEntry>,
    next: &HashMap<Uuid, TimedMuteEntry>,
) {
    let now = Utc::now();
    let snap = ensure_snapshot_mut(cur);
    for cid in prev.keys() {
        if !next.contains_key(cid) {
            let ts = next_monotonic_ts(snap.timed_mutes.get(cid).map(|e| e.updated_at), now);
            snap.timed_mutes.insert(
                *cid,
                LwwEntry {
                    value: None,
                    updated_at: ts,
                },
            );
        }
    }
    for (cid, entry) in next {
        if prev.get(cid) != Some(entry) || !snap.timed_mutes.contains_key(cid) {
            let ts = next_monotonic_ts(snap.timed_mutes.get(cid).map(|e| e.updated_at), now);
            snap.timed_mutes.insert(
                *cid,
                LwwEntry {
                    value: Some(SyncedTimedMute {
                        muted_until: entry.muted_until,
                        previous_mode: alert_mode_to_str(entry.previous_mode),
                    }),
                    updated_at: ts,
                },
            );
        }
    }
}

pub(crate) fn record_quick_send_emoji(
    cur: &mut DpapiProtectedSession,
    conversation_id: Uuid,
    emoji: Option<String>,
) {
    let now = Utc::now();
    let snap = ensure_snapshot_mut(cur);
    let ts = next_monotonic_ts(
        snap.quick_send_emojis
            .get(&conversation_id)
            .map(|e| e.updated_at),
        now,
    );
    snap.quick_send_emojis.insert(
        conversation_id,
        LwwEntry {
            value: emoji,
            updated_at: ts,
        },
    );
}

pub(crate) fn record_quick_reaction_emojis(
    cur: &mut DpapiProtectedSession,
    emojis: Vec<String>,
) {
    let now = Utc::now();
    let snap = ensure_snapshot_mut(cur);
    let ts = next_monotonic_ts(Some(snap.quick_reaction_emojis.updated_at), now);
    snap.quick_reaction_emojis = LwwEntry {
        value: if emojis.is_empty() {
            None
        } else {
            Some(emojis)
        },
        updated_at: ts,
    };
}

pub(crate) fn record_privacy_prefs(cur: &mut DpapiProtectedSession, prefs: &DesktopPreferences) {
    let now = Utc::now();
    let snap = ensure_snapshot_mut(cur);
    let ts = next_monotonic_ts(Some(snap.privacy_prefs.updated_at), now);
    snap.privacy_prefs = LwwEntry {
        value: Some(SyncedPrivacyPrefs {
            send_read_receipts: prefs.send_read_receipts,
            show_typing_indicators: prefs.show_typing_indicators,
            generate_link_previews: prefs.generate_link_previews,
            share_last_active: prefs.share_last_active,
        }),
        updated_at: ts,
    };
}

pub(crate) fn record_local_read_watermark(
    cur: &mut DpapiProtectedSession,
    conversation_id: Uuid,
    watermark: LocalReadWatermark,
) {
    let now = Utc::now();
    let snap = ensure_snapshot_mut(cur);
    let ts = next_monotonic_ts(
        snap.local_read_watermarks
            .get(&conversation_id)
            .map(|e| e.updated_at),
        now,
    );
    snap.local_read_watermarks.insert(
        conversation_id,
        LwwEntry {
            value: Some(SyncedReadWatermark {
                created_at: watermark.created_at,
                message_id: watermark.message_id,
            }),
            updated_at: ts,
        },
    );
}

fn envelope_from_row(row: &UserEncryptedStateRow) -> Result<EncryptedUserStateEnvelope, AppError> {
    let nonce: [u8; 12] = row
        .nonce
        .as_slice()
        .try_into()
        .map_err(|_| AppError::new("VERIFICATION_FAILED", "Invalid remote sync nonce."))?;
    let signature: [u8; 64] = row
        .signature
        .as_slice()
        .try_into()
        .map_err(|_| AppError::new("VERIFICATION_FAILED", "Invalid remote sync signature."))?;
    Ok(EncryptedUserStateEnvelope {
        nonce,
        ciphertext: row.ciphertext.clone(),
        signature,
    })
}

fn decrypt_remote_row_checked(
    user_id: Uuid,
    local_version: u64,
    row: &UserEncryptedStateRow,
    keys: &IdentityKeyPair,
) -> Result<SyncedUserStateV1, AppError> {
    if row.version < local_version {
        return Err(AppError::new(
            "SYNC_VERSION_ROLLBACK",
            "SYNC_VERSION_ROLLBACK: remote user state version is older than local version.",
        ));
    }
    let env = envelope_from_row(row)?;
    verify_and_decrypt_user_state(user_id, row.version, &env, keys).map_err(|_| {
        AppError::new(
            "VERIFICATION_FAILED",
            "Synced user state failed cryptographic verification.",
        )
    })
}

fn apply_merged_state_to_session(
    cur: &mut DpapiProtectedSession,
    merged: &SyncedUserStateV1,
    new_version: u64,
) -> (bool, bool) {
    let mut bookmarks: Vec<SavedBookmarkEntry> = merged
        .bookmarks
        .values()
        .filter_map(|e| e.value.as_ref().map(from_synced_bookmark))
        .collect();
    bookmarks.sort_by(|a, b| b.saved_at.cmp(&a.saved_at));
    bookmarks.truncate(MAX_SAVED_BOOKMARKS);

    let next_nicknames: HashMap<Uuid, String> = merged
        .contact_nicknames
        .iter()
        .filter_map(|(uid, e)| e.value.clone().map(|v| (*uid, v)))
        .collect();
    let nicknames_changed = cur.contact_nicknames != next_nicknames;

    let mut next_archived: Vec<Uuid> = merged
        .archived_conversations
        .iter()
        .filter_map(|(cid, e)| (e.value == Some(true)).then_some(*cid))
        .collect();
    next_archived.sort();

    let mut next_pinned: Vec<Uuid> = merged
        .pinned_conversations
        .iter()
        .filter_map(|(cid, e)| (e.value == Some(true)).then_some(*cid))
        .collect();
    next_pinned.sort();

    let mut next_manual_unread: Vec<Uuid> = merged
        .manually_unread_conversations
        .iter()
        .filter_map(|(cid, e)| (e.value == Some(true)).then_some(*cid))
        .collect();
    next_manual_unread.sort();

    let mut next_alert_modes = HashMap::new();
    let mut next_muted = Vec::new();
    for (cid, entry) in &merged.conversation_alert_modes {
        if let Some(raw_mode) = entry.value.as_deref() {
            if let Some(mode) = parse_alert_mode(raw_mode) {
                next_alert_modes.insert(*cid, mode);
                if mode == ConversationAlertMode::Muted {
                    next_muted.push(*cid);
                }
            }
        }
    }
    next_muted.sort();

    let mut next_timed_mutes = HashMap::new();
    for (cid, entry) in &merged.timed_mutes {
        if let Some(ref tm) = entry.value {
            if let Some(prev_mode) = parse_alert_mode(&tm.previous_mode) {
                if prev_mode != ConversationAlertMode::Muted {
                    next_timed_mutes.insert(
                        *cid,
                        TimedMuteEntry {
                            muted_until: tm.muted_until,
                            previous_mode: prev_mode,
                        },
                    );
                }
            }
        }
    }

    let mut next_quick_send = HashMap::new();
    for (cid, entry) in &merged.quick_send_emojis {
        if let Some(ref emoji) = entry.value {
            if next_quick_send.len() < MAX_CUSTOM_QUICK_SEND_ENTRIES
                && is_valid_reaction_emoji(emoji)
            {
                next_quick_send.insert(*cid, emoji.clone());
            }
        }
    }

    let next_quick_reactions = match &merged.quick_reaction_emojis.value {
        Some(list) if list.len() == 6 && list.iter().all(|e| is_valid_reaction_emoji(e)) => {
            list.clone()
        }
        _ => Vec::new(),
    };
    let emoji_changed = cur.quick_send_emojis != next_quick_send
        || cur.quick_reaction_emojis != next_quick_reactions;

    let next_watermarks: HashMap<Uuid, LocalReadWatermark> = merged
        .local_read_watermarks
        .iter()
        .filter_map(|(cid, e)| {
            e.value.as_ref().map(|wm| {
                (
                    *cid,
                    LocalReadWatermark {
                        created_at: wm.created_at,
                        message_id: wm.message_id,
                    },
                )
            })
        })
        .collect();

    cur.saved_bookmarks = bookmarks;
    cur.contact_nicknames = next_nicknames;
    cur.archived_conversation_ids = next_archived;
    cur.pinned_conversation_ids = next_pinned;
    cur.manually_unread_conversation_ids = next_manual_unread;
    cur.conversation_alert_modes = next_alert_modes;
    cur.muted_conversation_ids = next_muted;
    cur.timed_mutes = next_timed_mutes;
    cur.quick_send_emojis = next_quick_send;
    cur.quick_reaction_emojis = next_quick_reactions;
    cur.local_read_watermarks = next_watermarks;
    cur.synced_state_version = new_version;
    cur.synced_state_snapshot = Some(merged.clone());

    (nicknames_changed, emoji_changed)
}

pub async fn sync_user_state_now(
    state: &AppState,
    user_id: Uuid,
) -> Result<SyncedUserStateV1, AppError> {
    let _sync_guard = state.sync_lock.lock().await;
    let sess = state.ensure_active_session().await?;
    if sess.user_id != user_id {
        return Err(AppError::new("NOT_AUTHENTICATED", "No active session"));
    }
    let keys = IdentityKeyPair::from_private_bytes(
        sess.x25519_private_key,
        sess.ed25519_private_key,
    );
    let mut local_version = sess.synced_state_version;
    let mut initial_snapshot = sess.synced_state_snapshot.clone();
    let mut local_state = build_local_state_for_sync(&sess);

    let remote_row = state
        .supabase
        .fetch_user_encrypted_state(&sess.supabase_access_token, user_id)
        .await?;

    let (mut expected_version, mut merged, mut remote_matches_merged, remote_baseline) =
        match remote_row {
            None => {
                if local_version > 0 {
                    return Err(AppError::new(
                        "SYNC_VERSION_ROLLBACK",
                        "SYNC_VERSION_ROLLBACK: remote user state row is missing.",
                    ));
                }
                let default_state = SyncedUserStateV1::default();
                let same = local_state == default_state;
                (0u64, local_state.clone(), same, default_state)
            }
            Some(ref row) => {
                let remote_state = decrypt_remote_row_checked(user_id, local_version, row, &keys)?;
                let merged = merge_synced_user_state(&local_state, &remote_state);
                let same_as_remote = merged == remote_state;
                (row.version, merged, same_as_remote, remote_state)
            }
        };

    let mut final_version = expected_version;
    let mut pass = 0usize;
    let mut final_merged;
    let mut updated_sess;
    let mut nicknames_changed_any = false;
    let mut emoji_changed_any = false;

    loop {
        if !remote_matches_merged {
            let mut applied = false;
            for _attempt in 0..=MAX_CAS_RETRIES {
                let target_version = expected_version
                    .checked_add(1)
                    .ok_or_else(|| AppError::new("CRYPTO_ERROR", "Sync version overflow."))?;
                let env = encrypt_and_sign_user_state(user_id, target_version, &merged, &keys)
                    .map_err(|_| {
                        AppError::new("CRYPTO_ERROR", "Failed to encrypt synced user state.")
                    })?;
                let res = state
                    .supabase
                    .upsert_user_encrypted_state(
                        &sess.supabase_access_token,
                        user_id,
                        expected_version,
                        &env,
                    )
                    .await?;
                if res.applied {
                    if res.version != target_version {
                        return Err(AppError::new(
                            "SYNC_VERSION_ROLLBACK",
                            "SYNC_VERSION_ROLLBACK: server returned unexpected state version.",
                        ));
                    }
                    final_version = res.version;
                    applied = true;
                    break;
                }
                let Some(winning_row) = res.row else {
                    return Err(AppError::new(
                        "SYNC_VERSION_ROLLBACK",
                        "SYNC_VERSION_ROLLBACK: remote user state row disappeared during CAS.",
                    ));
                };
                let winning_state = decrypt_remote_row_checked(
                    user_id,
                    local_version.max(expected_version),
                    &winning_row,
                    &keys,
                )?;
                merged = merge_synced_user_state(&local_state, &winning_state);
                expected_version = winning_row.version;
                if merged == winning_state {
                    final_version = winning_row.version;
                    applied = true;
                    break;
                }
            }
            if !applied {
                return Err(AppError::new(
                    "CONFLICT",
                    "Failed to sync user state after concurrent updates.",
                ));
            }
        }

        let merged_for_session = merged.clone();
        let snapshot_for_compare = initial_snapshot.clone();
        let committed_state = std::sync::Arc::new(std::sync::Mutex::new(merged.clone()));
        let committed_state_ref = std::sync::Arc::clone(&committed_state);
        let local_changed_in_flight =
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let local_changed_ref = std::sync::Arc::clone(&local_changed_in_flight);
        let changed_flags = std::sync::Arc::new(std::sync::Mutex::new((false, false)));
        let changed_flags_ref = std::sync::Arc::clone(&changed_flags);
        updated_sess = state
            .mutate_session_for_user(user_id, move |cur| {
                let committed = if cur.synced_state_snapshot != snapshot_for_compare {
                    local_changed_ref.store(true, std::sync::atomic::Ordering::SeqCst);
                    match cur.synced_state_snapshot.as_ref() {
                        Some(latest_local) => {
                            merge_synced_user_state(&merged_for_session, latest_local)
                        }
                        None => merged_for_session.clone(),
                    }
                } else {
                    merged_for_session.clone()
                };
                let flags = apply_merged_state_to_session(cur, &committed, final_version);
                *changed_flags_ref.lock().expect("flags lock") = flags;
                *committed_state_ref.lock().expect("committed_state lock") = committed;
            })
            .await?;

        let (nc, ec) = *changed_flags.lock().expect("flags lock");
        nicknames_changed_any |= nc;
        emoji_changed_any |= ec;
        final_merged = committed_state.lock().expect("committed_state lock").clone();

        if local_changed_in_flight.load(std::sync::atomic::Ordering::SeqCst) {
            tracing::debug!(
                user_id = %user_id,
                pass,
                "Re-merged in-flight local mutations during user-state sync commit"
            );
            if pass == 0 && final_merged != merged && updated_sess.is_some() {
                pass += 1;
                local_version = final_version;
                expected_version = final_version;
                local_state = final_merged.clone();
                merged = final_merged.clone();
                initial_snapshot = Some(final_merged.clone());
                remote_matches_merged = false;
                continue;
            }
        }
        break;
    }

    if let Some(ref s) = updated_sess {
        let nicknames_changed = nicknames_changed_any;
        let emoji_changed = emoji_changed_any;
        if nicknames_changed || emoji_changed {
            let session_path = state.session_path.clone();
            let file_lock = std::sync::Arc::clone(&state.session_file_lock);
            let nicks = nicknames_changed.then(|| DpapiProtectedNicknames {
                version: 1,
                user_id,
                nicknames: s.contact_nicknames.clone(),
            });
            let emojis = emoji_changed.then(|| DpapiProtectedEmojiPreferences {
                version: 1,
                user_id,
                quick_send_emojis: s.quick_send_emojis.clone(),
                quick_reaction_emojis: s.quick_reaction_emojis.clone(),
            });
            let _ = tokio::task::spawn_blocking(move || {
                let _guard = file_lock.lock().expect("session file lock");
                if let Some(ref n) = nicks {
                    let _ = save_contact_nicknames(&session_path, n);
                }
                if let Some(ref e) = emojis {
                    let _ = save_emoji_prefs(&session_path, e);
                }
            })
            .await;
        }

        {
            let _file_guard = state
                .preferences_file_lock
                .lock()
                .expect("preferences file lock");
            let mut prefs = state.preferences.lock().expect("preferences mutex");
            prefs
                .conversation_alert_modes_by_user
                .insert(user_id, s.conversation_alert_modes.clone());
            prefs
                .archived_conversations_by_user
                .insert(user_id, s.archived_conversation_ids.clone());
            prefs
                .timed_mutes_by_user
                .insert(user_id, s.timed_mutes.clone());
            if let Some(ref privacy) = final_merged.privacy_prefs.value {
                prefs.send_read_receipts = privacy.send_read_receipts;
                prefs.show_typing_indicators = privacy.show_typing_indicators;
                prefs.generate_link_previews = privacy.generate_link_previews;
                prefs.share_last_active = privacy.share_last_active;
            }
            let _ = save_preferences_to_path(&state.preferences_path, &prefs);
        }

        if !s.is_locked {
            let mut push_mute_cids = std::collections::BTreeSet::new();
            for cid in final_merged
                .conversation_alert_modes
                .keys()
                .chain(remote_baseline.conversation_alert_modes.keys())
            {
                let prev_val = remote_baseline
                    .conversation_alert_modes
                    .get(cid)
                    .and_then(|e| e.value.as_deref())
                    .unwrap_or("all");
                let next_val = final_merged
                    .conversation_alert_modes
                    .get(cid)
                    .and_then(|e| e.value.as_deref())
                    .unwrap_or("all");
                if prev_val != next_val {
                    push_mute_cids.insert(*cid);
                }
            }
            for cid in final_merged
                .timed_mutes
                .keys()
                .chain(remote_baseline.timed_mutes.keys())
            {
                let prev_val = remote_baseline
                    .timed_mutes
                    .get(cid)
                    .and_then(|e| e.value.as_ref());
                let next_val = final_merged
                    .timed_mutes
                    .get(cid)
                    .and_then(|e| e.value.as_ref());
                if prev_val != next_val {
                    push_mute_cids.insert(*cid);
                }
            }
            for cid in push_mute_cids {
                project_conversation_push_mute(state, user_id, cid).await;
            }
            project_push_dnd(state, user_id, s.my_availability, s.my_status_expires_at).await;
        }
    }

    Ok(final_merged)
}

/// Non-fatal sync helper for desktop mutation hooks so offline edits stay queued
/// locally in DPAPI and converge automatically on reconnect/unlock.
pub async fn sync_user_state_best_effort(state: &AppState, user_id: Uuid) {
    if let Err(err) = sync_user_state_now(state, user_id).await {
        tracing::debug!(user_id = %user_id, code = %err.code, "Deferred user-state sync");
    }
}

/// Projects a conversation's effective mute/mentions-only/timed-mute state to
/// `public.push_muted_conversations` without transmitting any plaintext titles or messages.
pub async fn project_conversation_push_mute(
    state: &AppState,
    user_id: Uuid,
    conversation_id: Uuid,
) {
    let Ok(sess) = state.active_session() else {
        return;
    };
    if sess.user_id != user_id || sess.is_locked {
        return;
    }
    let now = Utc::now();
    let (suppressed, muted_until) = if let Some(tm) = sess.timed_mutes.get(&conversation_id) {
        if now < tm.muted_until {
            (true, Some(tm.muted_until))
        } else {
            match tm.previous_mode {
                ConversationAlertMode::Muted | ConversationAlertMode::MentionsOnly => (true, None),
                ConversationAlertMode::All => (false, None),
            }
        }
    } else {
        match sess
            .conversation_alert_modes
            .get(&conversation_id)
            .copied()
            .unwrap_or_else(|| {
                if sess.muted_conversation_ids.contains(&conversation_id) {
                    ConversationAlertMode::Muted
                } else {
                    ConversationAlertMode::All
                }
            }) {
            ConversationAlertMode::Muted | ConversationAlertMode::MentionsOnly => (true, None),
            ConversationAlertMode::All => (false, None),
        }
    };

    if let Err(err) = state
        .supabase
        .sync_push_muted_conversation(
            &sess.supabase_access_token,
            user_id,
            conversation_id,
            muted_until,
            suppressed,
        )
        .await
    {
        tracing::debug!(user_id = %user_id, err = %err, "Deferred push mute projection");
    }
}

/// Projects `AvailabilityStatus::Dnd` to `public.push_user_settings.dnd_until`.
pub async fn project_push_dnd(
    state: &AppState,
    user_id: Uuid,
    availability: AvailabilityStatus,
    expires_at: Option<DateTime<Utc>>,
) {
    let Ok(sess) = state.active_session() else {
        return;
    };
    if sess.user_id != user_id || sess.is_locked {
        return;
    }
    let dnd_until = if availability == AvailabilityStatus::Dnd {
        Some(expires_at.unwrap_or_else(indefinite_dnd_until))
    } else {
        None
    };
    if let Err(err) = state
        .supabase
        .sync_push_dnd(&sess.supabase_access_token, user_id, dnd_until)
        .await
    {
        tracing::debug!(user_id = %user_id, err = %err, "Deferred push DND projection");
    }
}
