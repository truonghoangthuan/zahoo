use std::collections::{HashMap, HashSet};

use futures_util::stream::{self, StreamExt};
use tauri::State;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::commands::messages::{
    classify_attachment_kind, is_executable_filename,
};
use crate::commands::{
    get_profiles_cached, resolve_avatar_url, AppError, AppState, ConversationLeaderboardDto,
    ConversationLeaderboardEntryDto, ConversationSharedItemsDto, SearchResultsDto,
};
use crate::state::media_cache::MediaDescriptor;
use crate::state::search_index::{extract_http_urls, parse_search_query, IndexedMessage};
use crate::supabase::ProfileRow;

use super::{decrypt_envelope_in_memory, preload_conversation_epochs};

const GLOBAL_HYDRATE_CAP_PER_CONV: usize = 200;
const SINGLE_CONV_MAX_PAGES_PER_CALL: usize = 5;
const GLOBAL_HYDRATE_CONCURRENCY: usize = 4;

async fn hydrate_conversation_for_search(
    state: &AppState,
    sess: &crate::platform::dpapi::DpapiProtectedSession,
    cid: Uuid,
    max_pages: usize,
    max_total_hydrated: Option<usize>,
) -> Result<(), AppError> {
    if state.search_index.is_fully_synced(cid) {
        return Ok(());
    }
    for _ in 0..max_pages {
        if let Some(cap) = max_total_hydrated {
            if state.search_index.hydrated_count(cid) >= cap {
                break;
            }
        }
        let cursor = state.search_index.oldest_cursor(cid);
        let (before_ts, before_id) = match cursor {
            Some((ts, id)) => (Some(ts), Some(id)),
            None => (None, None),
        };
        let rows = state
            .supabase
            .list_messages(&sess.supabase_access_token, cid, 100, before_ts, before_id)
            .await?;
        let page_len = rows.len();
        let reached_end = page_len < 100;
        let oldest = rows
            .iter()
            .map(|r| (r.created_at, r.id))
            .min();

        if !rows.is_empty() {
            let user_ids: Vec<Uuid> = rows
                .iter()
                .map(|r| r.sender_id)
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            let needed_epochs: Vec<i32> = rows
                .iter()
                .filter(|r| !r.is_removed)
                .map(|r| r.epoch)
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            let (profiles, epoch_keys): (HashMap<Uuid, ProfileRow>, HashMap<i32, [u8; 32]>) =
                tokio::try_join!(
                    get_profiles_cached(state, &sess.supabase_access_token, &user_ids),
                    preload_conversation_epochs(state, sess, cid, &needed_epochs),
                )?;

            let now = chrono::Utc::now();
            for row in rows {
                if row.is_removed {
                    continue;
                }
                let Some(env) = decrypt_envelope_in_memory(&row, &epoch_keys, &profiles) else {
                    continue;
                };
                if env.expires_at.is_some_and(|exp| exp <= now) || env.system_notice.is_some() {
                    continue;
                }
                let (sender_username, sender_display_name) = profiles
                    .get(&row.sender_id)
                    .map(|p| (p.username.clone(), p.display_name.clone()))
                    .unwrap_or_default();
                let poll_raw = env.poll.as_ref().map(|p| p.question.as_str());
                let text_raw = env.text.as_deref().or(poll_raw).unwrap_or("");
                let file_raw = env.attachment.as_ref().map(|a| a.file_name.as_str());
                if text_raw.is_empty() && file_raw.is_none() {
                    continue;
                }
                if let Some(obj_path) = row.media_object_path.as_ref() {
                    if !crate::supabase::storage::is_canonical_message_media_path(
                        row.conversation_id,
                        row.id,
                        obj_path,
                    ) {
                        continue;
                    }
                    if let Some(att) = env.attachment.as_ref() {
                        state.media_descriptor_cache.insert(
                            row.conversation_id,
                            row.id,
                            MediaDescriptor {
                                epoch: row.epoch,
                                media_object_path: obj_path.clone(),
                                attachment: att.clone(),
                                expires_at: env.expires_at,
                            },
                        );
                    }
                }
                let attachment_kind = env
                    .attachment
                    .as_ref()
                    .map(|a| classify_attachment_kind(&a.mime_type));
                let masked = super::super::spoiler::mask_spoilers(text_raw);
                state.search_index.upsert_indexed(IndexedMessage {
                    message_id: row.id,
                    conversation_id: row.conversation_id,
                    sender_id: row.sender_id,
                    sender_username_lower: sender_username.to_lowercase(),
                    sender_username,
                    sender_display_name_lower: sender_display_name.to_lowercase(),
                    sender_display_name,
                    created_at: row.created_at,
                    text: Zeroizing::new(text_raw.to_string()),
                    text_lower: Zeroizing::new(masked.to_lowercase()),
                    file_name: file_raw.map(|f| Zeroizing::new(f.to_string())),
                    file_name_lower: file_raw.map(|f| Zeroizing::new(f.to_lowercase())),
                    attachment_kind,
                    attachment_mime_type: env.attachment.as_ref().map(|a| a.mime_type.clone()),
                    attachment_size_bytes: env.attachment.as_ref().map(|a| a.size_bytes),
                    attachment_is_executable: env
                        .attachment
                        .as_ref()
                        .is_some_and(|a| is_executable_filename(&a.file_name)),
                    attachment_is_spoiler: env.attachment.as_ref().is_some_and(|a| a.is_spoiler),
                    attachment_width: env.attachment.as_ref().and_then(|a| a.width),
                    attachment_height: env.attachment.as_ref().and_then(|a| a.height),
                    expires_at: env.expires_at,
                    extracted_urls: extract_http_urls(&masked),
                });
            }
        }
        state
            .search_index
            .mark_page_synced(cid, oldest, page_len, reached_end);
        if reached_end {
            break;
        }
    }
    Ok(())
}

pub async fn search_messages_core(
    state: &AppState,
    query: &str,
    conversation_id: Option<&str>,
    limit: usize,
) -> Result<SearchResultsDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let trimmed = query.trim();
    let target_cid = match conversation_id {
        Some(raw) if !raw.trim().is_empty() => Some(
            Uuid::parse_str(raw.trim())
                .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?,
        ),
        _ => None,
    };
    let parsed_preview = parse_search_query(trimmed);
    if trimmed.is_empty()
        || (parsed_preview.free_text.is_empty() && !parsed_preview.has_any_valid_filter())
    {
        return Ok(SearchResultsDto {
            hits: Vec::new(),
            total_matches: 0,
            synced_conversations: 0,
            invalid_filters: parsed_preview.invalid_filters,
        });
    }

    let conv_ids: Vec<Uuid> = match target_cid {
        Some(cid) => vec![cid],
        None => state
            .supabase
            .list_conversations_for_user(&sess.supabase_access_token, sess.user_id)
            .await?
            .into_iter()
            .map(|c| c.id)
            .collect(),
    };

    let synced_conversations = conv_ids.len();
    if let Some(cid) = target_cid {
        hydrate_conversation_for_search(state, &sess, cid, SINGLE_CONV_MAX_PAGES_PER_CALL, None)
            .await?;
    } else {
        let results: Vec<Result<(), AppError>> = stream::iter(conv_ids.into_iter().map(|cid| {
            hydrate_conversation_for_search(
                state,
                &sess,
                cid,
                2,
                Some(GLOBAL_HYDRATE_CAP_PER_CONV),
            )
        }))
        .buffer_unordered(GLOBAL_HYDRATE_CONCURRENCY)
        .collect()
        .await;
        for res in results {
            res?;
        }
    }

    let clamped_limit = limit.clamp(1, 200);
    let (hits, total_matches, invalid_filters) = state.search_index.search_with_filters(
        trimmed,
        target_cid,
        clamped_limit,
        sess.user_id,
        &sess.contact_nicknames,
        chrono::Utc::now(),
        None,
    );
    Ok(SearchResultsDto {
        hits,
        total_matches,
        synced_conversations,
        invalid_filters,
    })
}

#[tauri::command]
pub async fn search_messages(
    state: State<'_, AppState>,
    query: String,
    conversation_id: Option<String>,
    limit: Option<usize>,
) -> Result<SearchResultsDto, AppError> {
    search_messages_core(
        &state,
        &query,
        conversation_id.as_deref(),
        limit.unwrap_or(50),
    )
    .await
}

const SHARED_ITEMS_MAX_PAGES_PER_CALL: usize = 25;

pub async fn conversation_list_shared_items_core(
    state: &AppState,
    conversation_id: &str,
) -> Result<ConversationSharedItemsDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id.trim())
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    let members = state
        .supabase
        .list_conversation_members(&sess.supabase_access_token, cid)
        .await?;
    if !members.iter().any(|m| m.user_id == sess.user_id) {
        return Err(AppError::new("FORBIDDEN", "Not a conversation member."));
    }
    hydrate_conversation_for_search(state, &sess, cid, SHARED_ITEMS_MAX_PAGES_PER_CALL, None)
        .await?;
    Ok(state.search_index.list_shared_items(cid))
}

#[tauri::command]
pub async fn conversation_list_shared_items(
    state: State<'_, AppState>,
    conversation_id: String,
) -> Result<ConversationSharedItemsDto, AppError> {
    conversation_list_shared_items_core(&state, &conversation_id).await
}

const LEADERBOARD_MAX_PAGES_PER_CALL: usize = 50;

pub async fn conversation_leaderboard_core(
    state: &AppState,
    conversation_id: &str,
) -> Result<ConversationLeaderboardDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id.trim())
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    let members = state
        .supabase
        .list_conversation_members(&sess.supabase_access_token, cid)
        .await?;
    if !members.iter().any(|m| m.user_id == sess.user_id) {
        return Err(AppError::new("FORBIDDEN", "Not a conversation member."));
    }

    hydrate_conversation_for_search(state, &sess, cid, LEADERBOARD_MAX_PAGES_PER_CALL, None)
        .await?;
    let counts = state
        .search_index
        .count_messages_by_sender(cid, chrono::Utc::now());

    let mut seen = HashSet::with_capacity(members.len());
    let member_ids: Vec<Uuid> = members
        .iter()
        .filter_map(|m| seen.insert(m.user_id).then_some(m.user_id))
        .collect();
    let profiles = get_profiles_cached(state, &sess.supabase_access_token, &member_ids).await?;

    let mut ranked: Vec<(String, ConversationLeaderboardEntryDto)> = member_ids
        .into_iter()
        .map(|uid| {
            let prof = profiles.get(&uid);
            let username = prof.map(|p| p.username.clone()).unwrap_or_default();
            let display_name = prof
                .map(|p| p.display_name.clone())
                .filter(|d| !d.trim().is_empty())
                .unwrap_or_else(|| username.clone());
            let avatar_url = prof.and_then(|p| resolve_avatar_url(&p.avatar_path));
            let message_count = counts.get(&uid).copied().unwrap_or(0);
            let effective_name_lower = sess
                .contact_nicknames
                .get(&uid)
                .map(|n| n.trim())
                .filter(|n| !n.is_empty())
                .unwrap_or(display_name.as_str())
                .to_lowercase();
            (
                effective_name_lower,
                ConversationLeaderboardEntryDto {
                    rank: 0,
                    user_id: uid.to_string(),
                    username,
                    display_name,
                    avatar_url,
                    message_count,
                },
            )
        })
        .collect();

    ranked.sort_by(|(a_eff, a), (b_eff, b)| {
        b.message_count
            .cmp(&a.message_count)
            .then_with(|| a_eff.cmp(b_eff))
            .then_with(|| a.username.cmp(&b.username))
            .then_with(|| a.user_id.cmp(&b.user_id))
    });

    let mut total_messages = 0u64;
    let entries: Vec<ConversationLeaderboardEntryDto> = ranked
        .into_iter()
        .enumerate()
        .map(|(idx, (_, mut entry))| {
            entry.rank = (idx as u32) + 1;
            total_messages = total_messages.saturating_add(entry.message_count);
            entry
        })
        .collect();

    Ok(ConversationLeaderboardDto {
        conversation_id: cid.to_string(),
        total_messages,
        entries,
    })
}

#[tauri::command]
pub async fn conversation_leaderboard(
    state: State<'_, AppState>,
    conversation_id: String,
) -> Result<ConversationLeaderboardDto, AppError> {
    conversation_leaderboard_core(&state, &conversation_id).await
}
