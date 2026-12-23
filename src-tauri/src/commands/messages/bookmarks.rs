use std::collections::{HashMap, HashSet};

use chrono::Utc;
use tauri::State;
use uuid::Uuid;

use crate::crypto::aead::verify_and_decrypt_message;
use crate::platform::dpapi::SavedBookmarkEntry;
use crate::supabase::ProfileRow;

use crate::commands::conversations::ensure_epoch_key;
use crate::commands::{
    get_profile_cached, get_profiles_cached, AppError, AppState, BookmarkToggleResultDto,
    SavedBookmarkDto,
};

use super::{decrypt_envelope_in_memory, preload_multi_conversation_epochs, to_fixed_32};

pub const MAX_SAVED_BOOKMARKS: usize = 500;

fn truncate_preview(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= 240 {
        trimmed.to_string()
    } else {
        trimmed.chars().take(240).collect()
    }
}

fn bookmark_ids(entries: &[SavedBookmarkEntry]) -> Vec<String> {
    entries.iter().map(|b| b.message_id.to_string()).collect()
}

fn snapshot_to_dto(entry: &SavedBookmarkEntry, conv_title: &str) -> SavedBookmarkDto {
    let attachment_file_name = if entry.attachment_is_spoiler {
        Some(
            entry
                .attachment_file_name
                .as_deref()
                .filter(|name| *name == "[Spoiler photo]" || *name == "[Spoiler video]")
                .unwrap_or("[Spoiler photo]")
                .to_string(),
        )
    } else {
        entry.attachment_file_name.clone()
    };
    SavedBookmarkDto {
        conversation_id: entry.conversation_id.to_string(),
        conversation_title: conv_title.to_string(),
        message_id: entry.message_id.to_string(),
        sender_id: entry.sender_id.to_string(),
        sender_display_name: entry.sender_display_name.clone(),
        text_preview: entry
            .text_preview
            .as_deref()
            .map(super::super::spoiler::mask_spoilers),
        attachment_file_name,
        message_created_at: entry.message_created_at,
        saved_at: entry.saved_at,
    }
}

pub async fn bookmark_toggle_core(
    state: &AppState,
    conversation_id: &str,
    message_id: &str,
) -> Result<BookmarkToggleResultDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id.trim())
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    let mid = Uuid::parse_str(message_id.trim())
        .map_err(|_| AppError::new("INVALID_ID", "Invalid message ID"))?;

    let members = state
        .supabase
        .list_conversation_members(&sess.supabase_access_token, cid)
        .await?;
    if !members.iter().any(|m| m.user_id == sess.user_id) {
        return Err(AppError::new("FORBIDDEN", "Not a conversation member."));
    }

    if sess
        .saved_bookmarks
        .iter()
        .any(|b| b.conversation_id == cid && b.message_id == mid)
    {
        let updated = state
            .mutate_session_for_user(sess.user_id, move |cur| {
                cur.saved_bookmarks
                    .retain(|b| !(b.conversation_id == cid && b.message_id == mid));
                crate::commands::user_state_sync::record_bookmark_delete(cur, cid, mid);
            })
            .await?;
        let ids = updated
            .as_ref()
            .map(|s| bookmark_ids(&s.saved_bookmarks))
            .unwrap_or_default();
        return Ok(BookmarkToggleResultDto {
            saved: false,
            bookmarked_message_ids: ids,
        });
    }

    if sess.saved_bookmarks.len() >= MAX_SAVED_BOOKMARKS {
        return Err(AppError::new(
            "BOOKMARK_LIMIT_REACHED",
            format!("You can save up to {MAX_SAVED_BOOKMARKS} bookmarks."),
        ));
    }

    let rows = state
        .supabase
        .get_messages_by_ids(&sess.supabase_access_token, &[mid])
        .await?;
    let row = rows
        .into_iter()
        .find(|m| m.id == mid && m.conversation_id == cid)
        .ok_or_else(|| AppError::new("NOT_FOUND", "Message not found in conversation."))?;

    if row.is_removed {
        return Err(AppError::new(
            "MESSAGE_REMOVED",
            "Cannot bookmark a removed message.",
        ));
    }
    if row.expires_at.is_some_and(|exp| exp <= Utc::now()) {
        return Err(AppError::new("NOT_FOUND", "Message has expired."));
    }

    let (Some(n), Some(c), Some(s)) = (&row.nonce, &row.ciphertext, &row.signature) else {
        return Err(AppError::new(
            "VERIFICATION_FAILED",
            "Message failed cryptographic verification.",
        ));
    };
    let epoch_key = ensure_epoch_key(state, cid, row.epoch).await?;
    let sender_prof =
        get_profile_cached(state, &sess.supabase_access_token, row.sender_id).await?;
    let sender_pub = to_fixed_32(&sender_prof.public_sign_key)?;
    let env = verify_and_decrypt_message(
        row.conversation_id,
        row.id,
        row.epoch,
        &epoch_key,
        &sender_pub,
        n,
        c,
        s,
    )
    .map_err(|_| {
        AppError::new(
            "VERIFICATION_FAILED",
            "Message failed cryptographic verification.",
        )
    })?;

    if env.expires_at != row.expires_at {
        return Err(AppError::new(
            "VERIFICATION_FAILED",
            "Message failed cryptographic verification.",
        ));
    }
    if env.system_notice.is_some() {
        return Err(AppError::new(
            "INVALID_STATE",
            "System notices cannot be bookmarked.",
        ));
    }

    let entry = SavedBookmarkEntry {
        conversation_id: cid,
        message_id: mid,
        sender_id: row.sender_id,
        sender_display_name: sender_prof.display_name,
        text_preview: env
            .text
            .as_deref()
            .map(super::super::spoiler::mask_spoilers)
            .as_deref()
            .map(truncate_preview),
        attachment_file_name: env.attachment.as_ref().map(|a| {
            if a.is_spoiler {
                super::spoiler_media_label(&a.mime_type).to_string()
            } else {
                a.file_name.clone()
            }
        }),
        attachment_is_spoiler: env.attachment.as_ref().is_some_and(|a| a.is_spoiler),
        expires_at: env.expires_at,
        message_created_at: row.created_at,
        saved_at: Utc::now(),
    };

    let updated = state
        .mutate_session_for_user(sess.user_id, move |cur| {
            if !cur.saved_bookmarks.iter().any(|b| b.message_id == mid)
                && cur.saved_bookmarks.len() < MAX_SAVED_BOOKMARKS
            {
                crate::commands::user_state_sync::record_bookmark_upsert(cur, &entry);
                cur.saved_bookmarks.push(entry);
            }
        })
        .await?;

    let ids = updated
        .as_ref()
        .map(|s| bookmark_ids(&s.saved_bookmarks))
        .unwrap_or_default();

    Ok(BookmarkToggleResultDto {
        saved: true,
        bookmarked_message_ids: ids,
    })
}

pub async fn bookmark_list_core(state: &AppState) -> Result<Vec<SavedBookmarkDto>, AppError> {
    let sess = state.ensure_active_session().await?;
    if sess.saved_bookmarks.is_empty() {
        return Ok(Vec::new());
    }

    let now = Utc::now();
    let has_locally_expired = sess
        .saved_bookmarks
        .iter()
        .any(|b| b.expires_at.is_some_and(|exp| exp <= now));
    let sess = if has_locally_expired {
        state
            .mutate_session_for_user(sess.user_id, move |cur| {
                cur.saved_bookmarks
                    .retain(|b| !b.expires_at.is_some_and(|exp| exp <= now));
            })
            .await?
            .unwrap_or(sess)
    } else {
        sess
    };
    if sess.saved_bookmarks.is_empty() {
        return Ok(Vec::new());
    }

    let convs = match state
        .supabase
        .list_conversations_for_user(&sess.supabase_access_token, sess.user_id)
        .await
    {
        Ok(c) => c,
        Err(crate::supabase::SupabaseError::NetworkError) => {
            let mut out: Vec<SavedBookmarkDto> = sess
                .saved_bookmarks
                .iter()
                .map(|b| snapshot_to_dto(b, "Conversation"))
                .collect();
            out.sort_by(|a, b| b.saved_at.cmp(&a.saved_at));
            return Ok(out);
        }
        Err(err) => return Err(AppError::from(err)),
    };

    let active_conv_ids: HashSet<Uuid> = convs.iter().map(|c| c.id).collect();
    let bookmarked_conv_ids: HashSet<Uuid> = sess
        .saved_bookmarks
        .iter()
        .map(|b| b.conversation_id)
        .filter(|cid| active_conv_ids.contains(cid))
        .collect();

    let dm_conv_ids: Vec<Uuid> = convs
        .iter()
        .filter(|c| !c.is_group && bookmarked_conv_ids.contains(&c.id))
        .map(|c| c.id)
        .collect();
    let dm_members = if dm_conv_ids.is_empty() {
        Vec::new()
    } else {
        state
            .supabase
            .list_conversation_members_for_conversations(&sess.supabase_access_token, &dm_conv_ids)
            .await
            .unwrap_or_default()
    };
    let mut members_by_conv: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    let mut dm_peer_ids: HashSet<Uuid> = HashSet::new();
    for m in dm_members {
        members_by_conv
            .entry(m.conversation_id)
            .or_default()
            .push(m.user_id);
        if m.user_id != sess.user_id {
            dm_peer_ids.insert(m.user_id);
        }
    }
    let dm_peer_vec: Vec<Uuid> = dm_peer_ids.into_iter().collect();
    let dm_peer_profiles = if dm_peer_vec.is_empty() {
        HashMap::new()
    } else {
        get_profiles_cached(state, &sess.supabase_access_token, &dm_peer_vec)
            .await
            .unwrap_or_default()
    };

    let mut conv_titles: HashMap<Uuid, String> = HashMap::new();
    for c in &convs {
        if !bookmarked_conv_ids.contains(&c.id) {
            continue;
        }
        if c.is_group {
            conv_titles.insert(
                c.id,
                c.name
                    .clone()
                    .filter(|n| !n.trim().is_empty())
                    .unwrap_or_else(|| "Group Chat".to_string()),
            );
        } else {
            let member_ids = members_by_conv.get(&c.id).map(Vec::as_slice).unwrap_or(&[]);
            let title = if member_ids.len() == 1 && member_ids[0] == sess.user_id {
                "Note to Self".to_string()
            } else if let Some(peer_id) = member_ids.iter().find(|&&uid| uid != sess.user_id) {
                dm_peer_profiles
                    .get(peer_id)
                    .map(|p| p.display_name.clone())
                    .unwrap_or_else(|| "Direct Chat".to_string())
            } else {
                "Direct Chat".to_string()
            };
            conv_titles.insert(c.id, title);
        }
    }

    let msg_ids: Vec<Uuid> = sess
        .saved_bookmarks
        .iter()
        .filter(|b| active_conv_ids.contains(&b.conversation_id))
        .map(|b| b.message_id)
        .collect();

    if msg_ids.is_empty() {
        let _ = state
            .mutate_session_if_dirty(sess.user_id, |cur| {
                let changed = !cur.saved_bookmarks.is_empty();
                cur.saved_bookmarks.clear();
                changed
            })
            .await?;
        return Ok(Vec::new());
    }

    let rows = match state
        .supabase
        .get_messages_by_ids(&sess.supabase_access_token, &msg_ids)
        .await
    {
        Ok(r) => r,
        Err(crate::supabase::SupabaseError::NetworkError) => {
            let mut out: Vec<SavedBookmarkDto> = sess
                .saved_bookmarks
                .iter()
                .filter(|b| active_conv_ids.contains(&b.conversation_id))
                .map(|b| {
                    let title = conv_titles
                        .get(&b.conversation_id)
                        .map(String::as_str)
                        .unwrap_or("Conversation");
                    snapshot_to_dto(b, title)
                })
                .collect();
            out.sort_by(|a, b| b.saved_at.cmp(&a.saved_at));
            return Ok(out);
        }
        Err(err) => return Err(AppError::from(err)),
    };

    let row_by_id: HashMap<Uuid, _> = rows.into_iter().map(|r| (r.id, r)).collect();
    let sender_ids: Vec<Uuid> = row_by_id
        .values()
        .map(|r| r.sender_id)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let mut epochs_by_conv: HashMap<Uuid, HashSet<i32>> = HashMap::new();
    for r in row_by_id.values() {
        if !r.is_removed {
            epochs_by_conv.entry(r.conversation_id).or_default().insert(r.epoch);
        }
    }
    let (profiles, keys_by_conv): (HashMap<Uuid, ProfileRow>, HashMap<Uuid, HashMap<i32, [u8; 32]>>) =
        tokio::try_join!(
            async {
                if sender_ids.is_empty() {
                    Ok(HashMap::new())
                } else {
                    get_profiles_cached(state, &sess.supabase_access_token, &sender_ids).await
                }
            },
            preload_multi_conversation_epochs(state, &sess, &epochs_by_conv),
        )?;

    let mut refreshed_entries = Vec::with_capacity(sess.saved_bookmarks.len());
    let mut mutated = false;

    for mut b in sess.saved_bookmarks.clone() {
        if !active_conv_ids.contains(&b.conversation_id) {
            mutated = true;
            continue;
        }
        let Some(row) = row_by_id.get(&b.message_id) else {
            mutated = true;
            continue;
        };
        if row.is_removed
            || row.conversation_id != b.conversation_id
            || row.expires_at.is_some_and(|exp| exp <= now)
        {
            mutated = true;
            continue;
        }
        let Some(conv_keys) = keys_by_conv.get(&b.conversation_id) else {
            mutated = true;
            continue;
        };
        let Some(env) = decrypt_envelope_in_memory(row, conv_keys, &profiles) else {
            mutated = true;
            continue;
        };
        let next_preview = env
            .text
            .as_deref()
            .map(super::super::spoiler::mask_spoilers)
            .as_deref()
            .map(truncate_preview);
        let next_is_spoiler = env.attachment.as_ref().is_some_and(|a| a.is_spoiler);
        let next_att = env.attachment.as_ref().map(|a| {
            if a.is_spoiler {
                super::spoiler_media_label(&a.mime_type).to_string()
            } else {
                a.file_name.clone()
            }
        });
        let next_sender_name = profiles
            .get(&row.sender_id)
            .map(|p| p.display_name.clone())
            .unwrap_or_else(|| b.sender_display_name.clone());
        if b.text_preview != next_preview
            || b.attachment_file_name != next_att
            || b.attachment_is_spoiler != next_is_spoiler
            || b.expires_at != env.expires_at
            || b.sender_display_name != next_sender_name
        {
            b.text_preview = next_preview;
            b.attachment_file_name = next_att;
            b.attachment_is_spoiler = next_is_spoiler;
            b.expires_at = env.expires_at;
            b.sender_display_name = next_sender_name;
            mutated = true;
        }
        refreshed_entries.push(b);
    }

    if mutated {
        let to_store = refreshed_entries.clone();
        state
            .mutate_session_for_user(sess.user_id, move |cur| {
                cur.saved_bookmarks = to_store;
            })
            .await?;
    }

    let mut dtos: Vec<SavedBookmarkDto> = refreshed_entries
        .iter()
        .map(|b| {
            let title = conv_titles
                .get(&b.conversation_id)
                .map(String::as_str)
                .unwrap_or("Conversation");
            snapshot_to_dto(b, title)
        })
        .collect();
    dtos.sort_by(|a, b| b.saved_at.cmp(&a.saved_at));
    Ok(dtos)
}

#[tauri::command]
pub async fn bookmark_toggle<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppState>,
    conversation_id: String,
    message_id: String,
) -> Result<BookmarkToggleResultDto, AppError> {
    let res = bookmark_toggle_core(&state, &conversation_id, &message_id).await?;
    if let Some(uid) = state.unlocked_user_id() {
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            use tauri::Manager;
            let st = app_clone.state::<AppState>();
            crate::commands::user_state_sync::sync_user_state_best_effort(&st, uid).await;
        });
    }
    Ok(res)
}

#[tauri::command]
pub async fn bookmark_list(state: State<'_, AppState>) -> Result<Vec<SavedBookmarkDto>, AppError> {
    bookmark_list_core(&state).await
}
