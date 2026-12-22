use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chrono::Utc;
use tauri::{AppHandle, Emitter, Runtime, State};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::platform::clipboard::sanitize_download_filename;
use crate::platform::dpapi::{OutboxEntry, OutboxStatus};

use super::messages::{
    classify_attachment_kind, detect_attachment_mime, from_link_preview_dto,
    is_inline_media_mime, sanitize_and_validate_reply_quote,
    to_link_preview_dto, PastedAttachmentInput,
};
use super::{AppError, AppState, AttachmentKind, LinkPreviewDto, OutboxBatchItemInput, OutboxItemDto};

const MAX_OUTBOX_ATTACHMENT_BYTES: usize = 50 * 1024 * 1024;
const MAX_OUTBOX_PASTED_AGGREGATE_BYTES: usize = 150 * 1024 * 1024;
const MAX_OUTBOX_BATCH_ITEMS: usize = 10;
static OUTBOX_SEQUENCE: AtomicU64 = AtomicU64::new(1);

fn kind_to_str(kind: AttachmentKind) -> &'static str {
    match kind {
        AttachmentKind::Image => "image",
        AttachmentKind::Video => "video",
        AttachmentKind::File => "file",
    }
}

fn str_to_kind(raw: &str) -> Option<AttachmentKind> {
    match raw {
        "image" => Some(AttachmentKind::Image),
        "video" => Some(AttachmentKind::Video),
        "file" => Some(AttachmentKind::File),
        _ => None,
    }
}

pub fn compute_outbox_retry_delay(base_delay: Duration, retry_count: u32) -> Duration {
    let shift = retry_count.saturating_sub(1).min(4);
    base_delay.saturating_mul(1u32 << shift)
}

pub fn schedule_outbox_retry_for_state(state: Arc<AppState>, retry_count: u32) {
    if state.outbox_retry_scheduled.swap(true, Ordering::SeqCst) {
        return;
    }
    let delay = compute_outbox_retry_delay(state.outbox_retry_base_delay, retry_count);
    tokio::spawn(async move {
        tokio::time::sleep(delay).await;
        state.outbox_retry_scheduled.store(false, Ordering::SeqCst);
        let Ok(sess) = state.active_session() else {
            return;
        };
        if sess.is_locked {
            return;
        }
        let _ = outbox_flush_headless(&state).await;
    });
}

fn outbox_entry_to_dto_with_sending(
    entry: &OutboxEntry,
    sending_ids: &std::collections::HashSet<Uuid>,
) -> OutboxItemDto {
    let attachment_kind = entry
        .attachment_kind
        .as_deref()
        .and_then(str_to_kind)
        .or_else(|| {
            entry
                .attachment_file_name
                .as_deref()
                .map(|name| classify_attachment_kind(detect_attachment_mime(Path::new(name))))
        });
    let attachment_mime_type = entry.attachment_mime_type.clone().or_else(|| {
        entry
            .attachment_file_name
            .as_deref()
            .map(|name| detect_attachment_mime(Path::new(name)).to_string())
    });
    let status = if sending_ids.contains(&entry.client_id) {
        OutboxStatus::Sending
    } else {
        entry.status
    };
    OutboxItemDto {
        client_id: entry.client_id.to_string(),
        conversation_id: entry.conversation_id.to_string(),
        text: entry.text.clone(),
        attachment_file_name: entry.attachment_file_name.clone(),
        attachment_mime_type,
        attachment_kind,
        reply_to_message_id: entry.reply_to_message_id.map(|id| id.to_string()),
        reply_quote_text: entry.reply_quote_text.clone(),
        attachment_is_spoiler: entry.attachment_is_spoiler,
        status,
        error_message: entry.error_message.clone(),
        created_at: entry.created_at,
    }
}

fn outbox_entry_to_dto(entry: &OutboxEntry) -> OutboxItemDto {
    let empty = std::collections::HashSet::new();
    outbox_entry_to_dto_with_sending(entry, &empty)
}

pub(crate) fn emit_outbox_updated<R: Runtime>(
    app: Option<&AppHandle<R>>,
    state: &AppState,
    entries: &[OutboxEntry],
) {
    if let Some(handle) = app {
        let sending = state
            .outbox_sending_ids
            .lock()
            .expect("outbox sending mutex")
            .clone();
        let items: Vec<OutboxItemDto> = entries
            .iter()
            .map(|e| outbox_entry_to_dto_with_sending(e, &sending))
            .collect();
        let _ = handle.emit("outbox:updated", serde_json::json!({ "items": items }));
    }
}

pub(crate) fn emit_current_outbox_updated<R: Runtime>(app: &AppHandle<R>, state: &AppState) {
    let entries = state
        .active_session()
        .map(|s| s.outbox.clone())
        .unwrap_or_default();
    emit_outbox_updated(Some(app), state, &entries);
}

pub async fn outbox_list_core(
    state: &AppState,
    conversation_id: Option<&str>,
) -> Result<Vec<OutboxItemDto>, AppError> {
    let sess = state.ensure_active_session().await?;
    let filter_cid = match conversation_id {
        Some(raw) if !raw.trim().is_empty() => Some(
            Uuid::parse_str(raw.trim())
                .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?,
        ),
        _ => None,
    };
    let sending = state
        .outbox_sending_ids
        .lock()
        .expect("outbox sending mutex")
        .clone();
    let mut items: Vec<OutboxItemDto> = sess
        .outbox
        .iter()
        .filter(|e| filter_cid.map(|c| e.conversation_id == c).unwrap_or(true))
        .map(|e| outbox_entry_to_dto_with_sending(e, &sending))
        .collect();
    items.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    Ok(items)
}

use crate::state::media_cache::StagedPasteReservation;

struct PreparedOutboxItem<'a> {
    entry: OutboxEntry,
    pasted_blob: Option<(Uuid, String, String, Zeroizing<Vec<u8>>)>,
    staged_paste_reservation: Option<StagedPasteReservation<'a>>,
}

async fn prepare_outbox_item<'a>(
    state: &'a AppState,
    cid: Uuid,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
    pasted_blob_id: Option<String>,
    link_preview: Option<LinkPreviewDto>,
    reply_quote_text: Option<String>,
    attachment_is_spoiler: bool,
    requested_width: Option<u32>,
    requested_height: Option<u32>,
) -> Result<PreparedOutboxItem<'a>, AppError> {
    let reply_uuid = match reply_to_message_id.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(
            Uuid::parse_str(raw.trim())
                .map_err(|_| AppError::new("INVALID_ID", "Invalid reply message ID"))?,
        ),
        _ => None,
    };
    let validated_quote = sanitize_and_validate_reply_quote(reply_quote_text, reply_uuid.is_some())?;

    let has_blob_id = pasted_blob_id
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let has_any_pasted = pasted_attachment.is_some() || has_blob_id;

    if attachment_path.is_some() && has_any_pasted {
        return Err(AppError::new(
            "INVALID_ATTACHMENT",
            "Cannot provide both attachment_path and pasted_attachment.",
        ));
    }

    let trimmed_text = text.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if trimmed_text.is_none() && attachment_path.is_none() && !has_any_pasted {
        return Err(AppError::new(
            "EMPTY_MESSAGE",
            "Message cannot be empty without an attachment.",
        ));
    }

    let client_id = Uuid::new_v4();
    let mut attachment_file_name: Option<String> = None;
    let mut attachment_mime_type: Option<String> = None;
    let mut attachment_kind: Option<String> = None;
    let mut attachment_width: Option<u32> = None;
    let mut attachment_height: Option<u32> = None;
    let mut has_pasted_attachment = false;
    let mut pasted_blob: Option<(Uuid, String, String, Zeroizing<Vec<u8>>)> = None;
    let mut staged_paste_reservation: Option<StagedPasteReservation<'a>> = None;

    if let Some(ref path_str) = attachment_path {
        let path = Path::new(path_str);
        let raw_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("attachment");
        let mime = detect_attachment_mime(path).to_string();
        let kind_enum = classify_attachment_kind(&mime);
        let path_buf = path.to_path_buf();
        let is_image = kind_enum == crate::commands::AttachmentKind::Image;
        let (file_len, header_bytes) = tokio::task::spawn_blocking(
            move || -> Result<(u64, Option<Vec<u8>>), AppError> {
                use std::io::Read;
                let meta = fs::metadata(&path_buf)
                    .map_err(|_| AppError::new("IO_ERROR", "Unable to read attachment file."))?;
                let header =
                    if is_image && meta.len() > 0 && meta.len() as usize <= MAX_OUTBOX_ATTACHMENT_BYTES {
                        let mut buf = Vec::with_capacity((meta.len() as usize).min(64 * 1024));
                        let file = fs::File::open(&path_buf).map_err(|_| {
                            AppError::new("IO_ERROR", "Unable to read attachment file.")
                        })?;
                        file.take(64 * 1024).read_to_end(&mut buf).map_err(|_| {
                            AppError::new("IO_ERROR", "Unable to read attachment file.")
                        })?;
                        Some(buf)
                    } else {
                        None
                    };
                Ok((meta.len(), header))
            },
        )
        .await
        .map_err(|_| AppError::new("IO_ERROR", "Unable to read attachment file."))??;
        if file_len == 0 {
            return Err(AppError::new(
                "INVALID_ATTACHMENT",
                "Attachment file cannot be empty.",
            ));
        }
        if file_len as usize > MAX_OUTBOX_ATTACHMENT_BYTES {
            return Err(AppError::new(
                "FILE_TOO_LARGE",
                "Attachment exceeds the 50 MB limit.",
            ));
        }
        if let Some(bytes) = header_bytes {
            if crate::crypto::aead::is_chat_background_mime(&mime)
                && crate::crypto::aead::detect_image_mime(&bytes) != Some(mime.as_str())
            {
                return Err(AppError::new(
                    "UNSUPPORTED_MEDIA",
                    "Image file bytes do not match file extension.",
                ));
            }
            if let Some((w, h)) = crate::commands::messages::extract_image_dimensions(&bytes) {
                attachment_width = Some(w);
                attachment_height = Some(h);
            }
        } else if is_inline_media_mime(&mime) {
            if let Some((w, h)) =
                crate::commands::messages::validate_media_dimensions(requested_width, requested_height)
            {
                attachment_width = Some(w);
                attachment_height = Some(h);
            }
        }
        let kind = kind_to_str(kind_enum).to_string();
        attachment_file_name = Some(sanitize_download_filename(raw_name));
        attachment_mime_type = Some(mime);
        attachment_kind = Some(kind);
    } else if let Some(blob_id_raw) = pasted_blob_id.as_deref().filter(|s| !s.trim().is_empty()) {
        let pid = Uuid::parse_str(blob_id_raw.trim())
            .map_err(|_| AppError::new("INVALID_ID", "Invalid staged paste ID"))?;
        let (entry, reservation) = state.staged_paste_cache.try_reserve(pid)?.ok_or_else(|| {
            AppError::new("NOT_FOUND", "Pasted image is no longer in memory; please paste again.")
        })?;
        let kind = kind_to_str(classify_attachment_kind(&entry.mime_type)).to_string();
        attachment_width = entry.width.or(requested_width);
        attachment_height = entry.height.or(requested_height);
        attachment_file_name = Some(entry.file_name.clone());
        attachment_mime_type = Some(entry.mime_type.clone());
        attachment_kind = Some(kind);
        pasted_blob = Some((client_id, entry.file_name, entry.mime_type, entry.bytes));
        staged_paste_reservation = Some(reservation);
        has_pasted_attachment = true;
    } else if let Some(pasted) = pasted_attachment {
        let raw_bytes = Zeroizing::new(
            B64.decode(pasted.bytes_base64.trim())
                .map_err(|_| AppError::new("INVALID_ATTACHMENT", "Invalid base64 image payload."))?,
        );
        if raw_bytes.is_empty() {
            return Err(AppError::new(
                "INVALID_ATTACHMENT",
                "Pasted image payload is empty.",
            ));
        }
        if raw_bytes.len() > MAX_OUTBOX_ATTACHMENT_BYTES {
            return Err(AppError::new(
                "FILE_TOO_LARGE",
                "Attachment exceeds the 50 MB limit.",
            ));
        }
        let safe_name = sanitize_download_filename(&pasted.file_name);
        let mime = if pasted.mime_type.trim().is_empty() {
            detect_attachment_mime(Path::new(&safe_name)).to_string()
        } else {
            pasted.mime_type
        };
        let kind_enum = classify_attachment_kind(&mime);
        if kind_enum == crate::commands::AttachmentKind::Image {
            if let Some((w, h)) = crate::commands::messages::extract_image_dimensions(&raw_bytes) {
                attachment_width = Some(w);
                attachment_height = Some(h);
            }
        }
        let kind = kind_to_str(kind_enum).to_string();
        pasted_blob = Some((client_id, safe_name.clone(), mime.clone(), raw_bytes));
        attachment_file_name = Some(safe_name);
        attachment_mime_type = Some(mime);
        attachment_kind = Some(kind);
        has_pasted_attachment = true;
    }

    let validated_preview = link_preview
        .and_then(from_link_preview_dto)
        .filter(|lp| {
            trimmed_text
                .as_deref()
                .is_some_and(|t| crate::commands::spoiler::mask_spoilers(t).contains(&lp.url))
        });

    if attachment_is_spoiler
        && !attachment_mime_type
            .as_deref()
            .is_some_and(is_inline_media_mime)
    {
        return Err(AppError::new(
            "VALIDATION_ERROR",
            "Only photos and videos can be marked as spoilers.",
        ));
    }

    let entry = OutboxEntry {
        client_id,
        conversation_id: cid,
        text: trimmed_text,
        attachment_path,
        attachment_file_name,
        attachment_mime_type,
        attachment_kind,
        has_pasted_attachment,
        reply_to_message_id: reply_uuid,
        reply_quote_text: validated_quote,
        attachment_is_spoiler,
        attachment_width,
        attachment_height,
        link_preview: validated_preview,
        status: OutboxStatus::Queued,
        error_message: None,
        retry_count: 0,
        sequence: OUTBOX_SEQUENCE.fetch_add(1, Ordering::Relaxed),
        created_at: Utc::now(),
    };

    Ok(PreparedOutboxItem {
        entry,
        pasted_blob,
        staged_paste_reservation,
    })
}

pub async fn outbox_enqueue_core(
    state: &AppState,
    conversation_id: &str,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
) -> Result<OutboxItemDto, AppError> {
    outbox_enqueue_with_preview_core(
        state,
        conversation_id,
        text,
        attachment_path,
        reply_to_message_id,
        pasted_attachment,
        None,
    )
    .await
}

pub async fn outbox_enqueue_with_preview_core(
    state: &AppState,
    conversation_id: &str,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
    link_preview: Option<LinkPreviewDto>,
) -> Result<OutboxItemDto, AppError> {
    outbox_enqueue_with_options_core(
        state,
        conversation_id,
        text,
        attachment_path,
        reply_to_message_id,
        pasted_attachment,
        link_preview,
        None,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn outbox_enqueue_with_options_core(
    state: &AppState,
    conversation_id: &str,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
    link_preview: Option<LinkPreviewDto>,
    reply_quote_text: Option<String>,
    attachment_is_spoiler: bool,
) -> Result<OutboxItemDto, AppError> {
    outbox_enqueue_full_core(
        state,
        conversation_id,
        text,
        attachment_path,
        reply_to_message_id,
        pasted_attachment,
        None,
        link_preview,
        reply_quote_text,
        attachment_is_spoiler,
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn outbox_enqueue_full_core(
    state: &AppState,
    conversation_id: &str,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
    pasted_blob_id: Option<String>,
    link_preview: Option<LinkPreviewDto>,
    reply_quote_text: Option<String>,
    attachment_is_spoiler: bool,
    attachment_width: Option<u32>,
    attachment_height: Option<u32>,
) -> Result<OutboxItemDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;

    let prepared = prepare_outbox_item(
        state,
        cid,
        text,
        attachment_path,
        reply_to_message_id,
        pasted_attachment,
        pasted_blob_id,
        link_preview,
        reply_quote_text,
        attachment_is_spoiler,
        attachment_width,
        attachment_height,
    )
    .await?;

    let mut inserted_blob_id: Option<Uuid> = None;
    if let Some((blob_cid, fname, mime, raw_bytes)) = prepared.pasted_blob {
        let mut blobs = state.outbox_pasted_blobs.lock().expect("outbox pasted blobs");
        let current_total: usize = blobs.values().map(|(_, _, b)| b.len()).sum();
        if current_total + raw_bytes.len() > MAX_OUTBOX_PASTED_AGGREGATE_BYTES {
            return Err(AppError::new(
                "FILE_TOO_LARGE",
                "Pending pasted attachments exceed the 150 MB RAM limit.",
            ));
        }
        blobs.insert(blob_cid, (fname, mime, raw_bytes));
        inserted_blob_id = Some(blob_cid);
    }

    let dto = outbox_entry_to_dto(&prepared.entry);
    let entry = prepared.entry;
    if let Err(err) = state
        .mutate_session_for_user(sess.user_id, move |cur| {
            cur.outbox.push(entry);
        })
        .await
    {
        if let Some(blob_cid) = inserted_blob_id {
            state
                .outbox_pasted_blobs
                .lock()
                .expect("outbox pasted blobs")
                .remove(&blob_cid);
        }
        return Err(err);
    }
    if let Some(reservation) = prepared.staged_paste_reservation {
        let _ = reservation.commit();
    }

    Ok(dto)
}

pub async fn outbox_enqueue_batch_core(
    state: &AppState,
    conversation_id: &str,
    items: Vec<OutboxBatchItemInput>,
) -> Result<Vec<OutboxItemDto>, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    if items.is_empty() || items.len() > MAX_OUTBOX_BATCH_ITEMS {
        return Err(AppError::new(
            "INVALID_BATCH",
            format!("Batch must contain between 1 and {MAX_OUTBOX_BATCH_ITEMS} items."),
        ));
    }

    let mut seen_staged_ids: HashSet<Uuid> = HashSet::new();
    for item in &items {
        if let Some(raw) = item.pasted_blob_id.as_deref().filter(|s| !s.trim().is_empty()) {
            let pid = Uuid::parse_str(raw.trim())
                .map_err(|_| AppError::new("INVALID_ID", "Invalid staged paste ID"))?;
            if !seen_staged_ids.insert(pid) {
                return Err(AppError::new(
                    "CONFLICT",
                    "Duplicate staged paste ID in batch.",
                ));
            }
        }
    }

    let mut prepared_items = Vec::with_capacity(items.len());
    let mut new_pasted_bytes = 0usize;
    for item in items {
        let prepared = prepare_outbox_item(
            state,
            cid,
            item.text,
            item.attachment_path,
            item.reply_to_message_id,
            item.pasted_attachment,
            item.pasted_blob_id,
            item.link_preview,
            item.reply_quote_text,
            item.attachment_is_spoiler,
            item.attachment_width,
            item.attachment_height,
        )
        .await?;
        if let Some((_, _, _, ref bytes)) = prepared.pasted_blob {
            new_pasted_bytes += bytes.len();
        }
        prepared_items.push(prepared);
    }

    let mut inserted_blob_ids = Vec::new();
    {
        let mut blobs = state.outbox_pasted_blobs.lock().expect("outbox pasted blobs");
        let current_total: usize = blobs.values().map(|(_, _, b)| b.len()).sum();
        if current_total + new_pasted_bytes > MAX_OUTBOX_PASTED_AGGREGATE_BYTES {
            return Err(AppError::new(
                "FILE_TOO_LARGE",
                "Pending pasted attachments exceed the 150 MB RAM limit.",
            ));
        }
        for prepared in &mut prepared_items {
            if let Some((blob_cid, fname, mime, raw_bytes)) = prepared.pasted_blob.take() {
                blobs.insert(blob_cid, (fname, mime, raw_bytes));
                inserted_blob_ids.push(blob_cid);
            }
        }
    }

    let dtos: Vec<OutboxItemDto> = prepared_items
        .iter()
        .map(|p| outbox_entry_to_dto(&p.entry))
        .collect();
    let mut reservations: Vec<StagedPasteReservation<'_>> = Vec::new();
    let mut entries: Vec<OutboxEntry> = Vec::with_capacity(prepared_items.len());
    for prepared in prepared_items {
        if let Some(reservation) = prepared.staged_paste_reservation {
            reservations.push(reservation);
        }
        entries.push(prepared.entry);
    }

    if let Err(err) = state
        .mutate_session_for_user(sess.user_id, move |cur| {
            cur.outbox.extend(entries);
        })
        .await
    {
        if !inserted_blob_ids.is_empty() {
            let mut blobs = state.outbox_pasted_blobs.lock().expect("outbox pasted blobs");
            for blob_cid in inserted_blob_ids {
                blobs.remove(&blob_cid);
            }
        }
        return Err(err);
    }
    for reservation in reservations {
        let _ = reservation.commit();
    }

    Ok(dtos)
}

pub async fn outbox_flush_with_emitter(
    state: &AppState,
    emit: &(dyn Fn(&str, serde_json::Value) + Send + Sync),
) -> Result<(), AppError> {
    outbox_flush_inner(state, emit).await.map(|_| ())
}

pub async fn outbox_flush_headless(state: &AppState) -> Result<(), AppError> {
    outbox_flush_with_emitter(state, &|_, _| {}).await
}

pub async fn outbox_flush_core<R: Runtime>(
    state: &AppState,
    app: Option<&AppHandle<R>>,
) -> Result<(), AppError> {
    let retry_needed = outbox_flush_inner(state, &|event, payload| {
        if let Some(handle) = app {
            let _ = handle.emit(event, payload);
        }
    })
    .await?;
    if let (Some(mut next_retry), Some(app_handle)) = (retry_needed, app) {
        if !state.outbox_retry_scheduled.swap(true, Ordering::SeqCst) {
            let app_clone = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    let st = app_clone.state::<AppState>();
                    let delay = compute_outbox_retry_delay(st.outbox_retry_base_delay, next_retry);
                    tokio::time::sleep(delay).await;
                    let Ok(s) = st.active_session() else {
                        st.outbox_retry_scheduled.store(false, Ordering::SeqCst);
                        return;
                    };
                    if s.is_locked {
                        st.outbox_retry_scheduled.store(false, Ordering::SeqCst);
                        return;
                    }
                    let again = outbox_flush_inner(&st, &|event, payload| {
                        let _ = app_clone.emit(event, payload);
                    })
                    .await
                    .ok()
                    .flatten();
                    match again {
                        Some(r) => next_retry = r,
                        None => {
                            st.outbox_retry_scheduled.store(false, Ordering::SeqCst);
                            return;
                        }
                    }
                }
            });
        }
    }
    Ok(())
}

async fn outbox_flush_inner(
    state: &AppState,
    emit: &(dyn Fn(&str, serde_json::Value) + Send + Sync),
) -> Result<Option<u32>, AppError> {
    let _flush_guard = state.outbox_flush_lock.lock().await;

    let Ok(initial_sess) = state.active_session() else {
        return Ok(None);
    };
    if initial_sess.is_locked {
        return Ok(None);
    }

    let user_id = initial_sess.user_id;
    let mut working_outbox = initial_sess.outbox.clone();
    let mut delivered_ids: std::collections::HashSet<Uuid> = std::collections::HashSet::new();
    let mut processed_this_pass: std::collections::HashSet<Uuid> = std::collections::HashSet::new();
    let mut retry_needed: Option<u32> = None;

    let build_emit_items = |entries: &[OutboxEntry], sending_ids: &std::collections::HashSet<Uuid>| -> Vec<OutboxItemDto> {
        entries
            .iter()
            .map(|e| outbox_entry_to_dto_with_sending(e, sending_ids))
            .collect()
    };

    loop {
        let Ok(cur_sess) = state.active_session() else {
            break;
        };
        if cur_sess.is_locked || cur_sess.user_id != user_id {
            break;
        }
        // Reconcile working_outbox against live cur_sess.outbox: drop cancelled/purged items,
        // sync live status updates, and pick up any newly enqueued items.
        let live_by_id: HashMap<Uuid, &OutboxEntry> = cur_sess
            .outbox
            .iter()
            .map(|e| (e.client_id, e))
            .collect();
        working_outbox.retain(|w| live_by_id.contains_key(&w.client_id));
        for w in &mut working_outbox {
            if let Some(live) = live_by_id.get(&w.client_id) {
                w.status = live.status;
                w.retry_count = live.retry_count;
                w.error_message = live.error_message.clone();
            }
        }
        for e in &cur_sess.outbox {
            if !delivered_ids.contains(&e.client_id)
                && !working_outbox.iter().any(|w| w.client_id == e.client_id)
            {
                working_outbox.push(e.clone());
            }
        }

        let mut queued: Vec<OutboxEntry> = working_outbox
            .iter()
            .filter(|e| {
                e.status == OutboxStatus::Queued
                    && !delivered_ids.contains(&e.client_id)
                    && !processed_this_pass.contains(&e.client_id)
            })
            .cloned()
            .collect();
        queued.sort_by(|a, b| (a.created_at, a.sequence).cmp(&(b.created_at, b.sequence)));
        let Some(next) = queued.into_iter().next() else {
            break;
        };

        let target_cid = next.client_id;
        processed_this_pass.insert(target_cid);

        {
            let mut sending = state
                .outbox_sending_ids
                .lock()
                .expect("outbox sending mutex");
            sending.insert(target_cid);
            emit(
                "outbox:updated",
                serde_json::json!({ "items": build_emit_items(&working_outbox, &sending) }),
            );
        }

        let mut permanent_err: Option<String> = None;
        let mut preloaded_pasted: Option<(String, String, Zeroizing<Vec<u8>>)> = None;
        if let Some(ref path_str) = next.attachment_path {
            if !Path::new(path_str).exists() {
                permanent_err = Some("Attachment file is no longer available on disk.".to_string());
            }
        } else if next.has_pasted_attachment {
            let blob = state
                .outbox_pasted_blobs
                .lock()
                .expect("outbox pasted blobs")
                .get(&next.client_id)
                .map(|(fname, mime, bytes)| (fname.clone(), mime.clone(), bytes.clone()));
            match blob {
                Some((fname, mime, bytes)) => {
                    preloaded_pasted = Some((fname, mime, bytes));
                }
                None => {
                    permanent_err = Some("Pasted image is no longer in memory; please retry.".to_string());
                }
            }
        }

        let send_res = if let Some(msg) = permanent_err {
            Err(AppError::new("IO_ERROR", msg))
        } else {
            crate::commands::messages::message_send_full_core(
                state,
                &next.conversation_id.to_string(),
                next.text.clone(),
                next.attachment_path.clone(),
                next.reply_to_message_id.map(|id| id.to_string()),
                None,
                None,
                preloaded_pasted,
                next.link_preview.clone().map(to_link_preview_dto),
                next.reply_quote_text.clone(),
                next.attachment_is_spoiler,
                next.attachment_width,
                next.attachment_height,
            )
            .await
        };

        let sending_snapshot = {
            let mut sending = state
                .outbox_sending_ids
                .lock()
                .expect("outbox sending mutex");
            sending.remove(&target_cid);
            sending.clone()
        };

        let reconcile_cancelled = |working: &mut Vec<OutboxEntry>| {
            if let Ok(cur_sess) = state.active_session() {
                if cur_sess.user_id == user_id && !cur_sess.is_locked {
                    let live_ids: std::collections::HashSet<Uuid> =
                        cur_sess.outbox.iter().map(|e| e.client_id).collect();
                    working.retain(|w| live_ids.contains(&w.client_id));
                }
            }
        };

        match send_res {
            Ok(delivered_msg) => {
                state
                    .outbox_pasted_blobs
                    .lock()
                    .expect("outbox pasted blobs")
                    .remove(&target_cid);
                delivered_ids.insert(target_cid);
                working_outbox.retain(|e| e.client_id != target_cid);
                let _ = state
                    .mutate_session_for_user(user_id, move |cur| {
                        cur.outbox.retain(|e| e.client_id != target_cid);
                    })
                    .await;
                reconcile_cancelled(&mut working_outbox);
                emit(
                    "outbox:delivered",
                    serde_json::json!({
                        "client_id": target_cid.to_string(),
                        "message": delivered_msg,
                    }),
                );
                emit(
                    "outbox:updated",
                    serde_json::json!({ "items": build_emit_items(&working_outbox, &sending_snapshot) }),
                );
            }
            Err(err) => {
                let is_transient = err.code == "NETWORK_ERROR" && next.retry_count < 3;
                let next_retry_count = next.retry_count.saturating_add(1);
                let next_status = if is_transient {
                    OutboxStatus::Queued
                } else {
                    OutboxStatus::Failed
                };
                let err_msg = err.message.clone();
                let err_msg_persist = err_msg.clone();
                state
                    .mutate_session_if_dirty(user_id, move |cur| {
                        let Some(item) =
                            cur.outbox.iter_mut().find(|e| e.client_id == target_cid)
                        else {
                            return false;
                        };
                        item.retry_count = next_retry_count;
                        item.status = next_status;
                        item.error_message = Some(err_msg_persist);
                        true
                    })
                    .await?;
                if let Some(item) = working_outbox.iter_mut().find(|e| e.client_id == target_cid) {
                    item.retry_count = next_retry_count;
                    item.status = next_status;
                    item.error_message = Some(err_msg);
                }
                reconcile_cancelled(&mut working_outbox);
                emit(
                    "outbox:updated",
                    serde_json::json!({ "items": build_emit_items(&working_outbox, &sending_snapshot) }),
                );
                if is_transient {
                    retry_needed = Some(next_retry_count);
                    break;
                }
            }
        }
    }

    Ok(retry_needed)
}

pub async fn outbox_retry_core(
    state: &AppState,
    client_id: &str,
) -> Result<OutboxItemDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(client_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid outbox client ID"))?;
    let updated = state
        .mutate_session_if_dirty(sess.user_id, move |cur| {
            let Some(item) = cur.outbox.iter_mut().find(|e| e.client_id == cid) else {
                return false;
            };
            if item.status == OutboxStatus::Queued
                && item.retry_count == 0
                && item.error_message.is_none()
            {
                return false;
            }
            item.status = OutboxStatus::Queued;
            item.retry_count = 0;
            item.error_message = None;
            true
        })
        .await?;
    let current_sess = match updated {
        Some(s) => s,
        None => state.active_session()?,
    };
    let item = current_sess
        .outbox
        .iter()
        .find(|e| e.client_id == cid)
        .ok_or_else(|| AppError::new("NOT_FOUND", "Outbox item not found"))?;
    Ok(outbox_entry_to_dto(item))
}

pub async fn outbox_cancel_core(state: &AppState, client_id: &str) -> Result<(), AppError> {
    let sess = state.ensure_active_session().await?;
    let cid = Uuid::parse_str(client_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid outbox client ID"))?;
    state
        .outbox_pasted_blobs
        .lock()
        .expect("outbox pasted blobs")
        .remove(&cid);
    state
        .mutate_session_if_dirty(sess.user_id, move |cur| {
            let before = cur.outbox.len();
            cur.outbox.retain(|e| e.client_id != cid);
            cur.outbox.len() != before
        })
        .await?;
    Ok(())
}

#[tauri::command]
pub async fn outbox_list(
    state: State<'_, AppState>,
    conversation_id: Option<String>,
) -> Result<Vec<OutboxItemDto>, AppError> {
    outbox_list_core(&state, conversation_id.as_deref()).await
}

#[tauri::command]
pub async fn outbox_enqueue<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    conversation_id: String,
    text: Option<String>,
    attachment_path: Option<String>,
    reply_to_message_id: Option<String>,
    pasted_attachment: Option<PastedAttachmentInput>,
    pasted_blob_id: Option<String>,
    link_preview: Option<LinkPreviewDto>,
    reply_quote_text: Option<String>,
    attachment_is_spoiler: Option<bool>,
    attachment_width: Option<u32>,
    attachment_height: Option<u32>,
) -> Result<OutboxItemDto, AppError> {
    let dto = outbox_enqueue_full_core(
        &state,
        &conversation_id,
        text,
        attachment_path,
        reply_to_message_id,
        pasted_attachment,
        pasted_blob_id,
        link_preview,
        reply_quote_text,
        attachment_is_spoiler.unwrap_or(false),
        attachment_width,
        attachment_height,
    )
    .await?;
    if let Ok(sess) = state.active_session() {
        emit_outbox_updated(Some(&app), &state, &sess.outbox);
    }
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = app_clone.state::<AppState>();
        let _ = outbox_flush_core(&st, Some(&app_clone)).await;
    });
    Ok(dto)
}

#[tauri::command]
pub async fn outbox_enqueue_batch<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    conversation_id: String,
    items: Vec<OutboxBatchItemInput>,
) -> Result<Vec<OutboxItemDto>, AppError> {
    let dtos = outbox_enqueue_batch_core(&state, &conversation_id, items).await?;
    if let Ok(sess) = state.active_session() {
        emit_outbox_updated(Some(&app), &state, &sess.outbox);
    }
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = app_clone.state::<AppState>();
        let _ = outbox_flush_core(&st, Some(&app_clone)).await;
    });
    Ok(dtos)
}

#[tauri::command]
pub async fn outbox_flush<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    outbox_flush_core(&state, Some(&app)).await
}

#[tauri::command]
pub async fn outbox_retry<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    client_id: String,
) -> Result<OutboxItemDto, AppError> {
    let dto = outbox_retry_core(&state, &client_id).await?;
    if let Ok(sess) = state.active_session() {
        emit_outbox_updated(Some(&app), &state, &sess.outbox);
    }
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = app_clone.state::<AppState>();
        let _ = outbox_flush_core(&st, Some(&app_clone)).await;
    });
    Ok(dto)
}

#[tauri::command]
pub async fn outbox_cancel<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    client_id: String,
) -> Result<(), AppError> {
    outbox_cancel_core(&state, &client_id).await?;
    if let Ok(sess) = state.active_session() {
        emit_outbox_updated(Some(&app), &state, &sess.outbox);
    }
    Ok(())
}

use tauri::Manager;
