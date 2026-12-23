use std::fs;
use std::path::Path;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use tauri::{AppHandle, Runtime, State};
use uuid::Uuid;
use zeroize::Zeroizing;

pub use crate::crypto::aead::is_inline_media_mime;

use crate::crypto::aead::{
    decrypt_media_attachment, verify_and_decrypt_message,
    AttachmentMetadata,
};
use crate::platform::clipboard::{
    copy_image_bytes, generate_image_thumbnail_data_url, sanitize_download_filename,
};
use crate::state::media_cache::{MediaCacheEntry, MediaDescriptor, StagedPasteEntry};

use crate::commands::conversations::ensure_epoch_key;
use crate::commands::{
    get_profile_cached,
    AppError, AppState, AttachmentKind, MediaAttachmentDto, StagedFilePreviewDto, StagedPasteDto,
};

use super::to_fixed_32;

pub(crate) const MAX_CHAT_MEDIA_BYTES: usize = 50 * 1024 * 1024; // 50 MB (52,428,800 bytes)
pub(crate) const MAX_PASTE_B64_LEN: usize = MAX_CHAT_MEDIA_BYTES.div_ceil(3) * 4;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PastedAttachmentInput {
    pub file_name: String,
    pub mime_type: String,
    pub bytes_base64: String,
}

pub(crate) fn validate_media_dimensions(
    width: Option<u32>,
    height: Option<u32>,
) -> Option<(u32, u32)> {
    match (width, height) {
        (Some(w), Some(h)) if (1..=16_384).contains(&w) && (1..=16_384).contains(&h) => {
            Some((w, h))
        }
        _ => None,
    }
}

/// Authoritatively extracts pixel dimensions from supported inline image headers
/// (`PNG`, `GIF`, `WEBP`, `JPEG`) within `[1, 16384]` bounds.
pub fn extract_image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    // PNG: 8-byte signature + IHDR chunk (width u32 BE at 16..20, height u32 BE at 20..24)
    if bytes.len() >= 24
        && bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A])
        && &bytes[12..16] == b"IHDR"
    {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return validate_media_dimensions(Some(w), Some(h));
    }

    // GIF: GIF87a / GIF89a + u16 LE width/height at 6..10
    if bytes.len() >= 10 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        let w = u32::from(u16::from_le_bytes([bytes[6], bytes[7]]));
        let h = u32::from(u16::from_le_bytes([bytes[8], bytes[9]]));
        return validate_media_dimensions(Some(w), Some(h));
    }

    // WEBP: RIFF....WEBP followed by VP8X, VP8 , or VP8L
    if bytes.len() >= 25 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        let chunk = &bytes[12..16];
        if chunk == b"VP8X" && bytes.len() >= 30 {
            let w = 1 + u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]);
            let h = 1 + u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]);
            return validate_media_dimensions(Some(w), Some(h));
        }
        if chunk == b"VP8 " && bytes.len() >= 30 && bytes[23..26] == [0x9D, 0x01, 0x2A] {
            let w = u32::from(u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF);
            let h = u32::from(u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF);
            return validate_media_dimensions(Some(w), Some(h));
        }
        if chunk == b"VP8L" && bytes.len() >= 25 && bytes[20] == 0x2F {
            let b0 = u32::from(bytes[21]);
            let b1 = u32::from(bytes[22]);
            let b2 = u32::from(bytes[23]);
            let b3 = u32::from(bytes[24]);
            let w = 1 + (b0 | ((b1 & 0x3F) << 8));
            let h = 1 + (((b1 >> 6) | (b2 << 2) | ((b3 & 0x0F) << 10)));
            return validate_media_dimensions(Some(w), Some(h));
        }
        return None;
    }

    // JPEG: SOI (FF D8), scan marker segments up to SOF0..SOF15 (excluding DHT/DAC/JPG)
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut idx = 2usize;
        while idx + 1 < bytes.len() {
            while idx < bytes.len() && bytes[idx] != 0xFF {
                idx += 1;
            }
            while idx < bytes.len() && bytes[idx] == 0xFF {
                idx += 1;
            }
            if idx >= bytes.len() {
                break;
            }
            let marker = bytes[idx];
            idx += 1;
            if marker == 0xD9 || marker == 0xDA {
                break;
            }
            if marker == 0x00 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
                continue;
            }
            if idx + 2 > bytes.len() {
                break;
            }
            let seg_len = usize::from(u16::from_be_bytes([bytes[idx], bytes[idx + 1]]));
            if seg_len < 2 || idx + seg_len > bytes.len() {
                break;
            }
            if matches!(
                marker,
                0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
            ) && seg_len >= 7
            {
                let h = u32::from(u16::from_be_bytes([bytes[idx + 3], bytes[idx + 4]]));
                let w = u32::from(u16::from_be_bytes([bytes[idx + 5], bytes[idx + 6]]));
                return validate_media_dimensions(Some(w), Some(h));
            }
            idx += seg_len;
        }
    }

    None
}

fn find_mp4_tkhd_dimensions(moov_bytes: &[u8]) -> Option<(u32, u32)> {
    let mut off = 0usize;
    while off + 8 <= moov_bytes.len() {
        let size32 = u32::from_be_bytes([
            moov_bytes[off],
            moov_bytes[off + 1],
            moov_bytes[off + 2],
            moov_bytes[off + 3],
        ]) as usize;
        let kind = &moov_bytes[off + 4..off + 8];
        if size32 < 8 || off.saturating_add(size32) > moov_bytes.len() {
            break;
        }
        let body = &moov_bytes[off + 8..off + size32];
        if kind == b"trak" {
            let mut toff = 0usize;
            while toff + 8 <= body.len() {
                let tsize = u32::from_be_bytes([
                    body[toff],
                    body[toff + 1],
                    body[toff + 2],
                    body[toff + 3],
                ]) as usize;
                let tkind = &body[toff + 4..toff + 8];
                if tsize < 8 || toff.saturating_add(tsize) > body.len() {
                    break;
                }
                let tbody = &body[toff + 8..toff + tsize];
                if tkind == b"tkhd" && !tbody.is_empty() {
                    let version = tbody[0];
                    let dim_off = if version == 1 { 88 } else { 76 };
                    if tbody.len() >= dim_off + 8 {
                        let w = u32::from_be_bytes([
                            tbody[dim_off],
                            tbody[dim_off + 1],
                            tbody[dim_off + 2],
                            tbody[dim_off + 3],
                        ]) >> 16;
                        let h = u32::from_be_bytes([
                            tbody[dim_off + 4],
                            tbody[dim_off + 5],
                            tbody[dim_off + 6],
                            tbody[dim_off + 7],
                        ]) >> 16;
                        if let Some(dims) = validate_media_dimensions(Some(w), Some(h)) {
                            return Some(dims);
                        }
                    }
                }
                toff += tsize;
            }
        }
        off += size32;
    }
    None
}

pub fn extract_mp4_dimensions(path: &Path) -> Option<(u32, u32)> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = fs::File::open(path).ok()?;
    let file_len = file.metadata().ok()?.len();
    let mut pos = 0u64;
    for _ in 0..64 {
        if pos + 8 > file_len {
            break;
        }
        file.seek(SeekFrom::Start(pos)).ok()?;
        let mut hdr = [0u8; 8];
        file.read_exact(&mut hdr).ok()?;
        let size32 = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
        let kind = [hdr[4], hdr[5], hdr[6], hdr[7]];
        let (box_size, hdr_len) = if size32 == 1 {
            if pos + 16 > file_len {
                break;
            }
            let mut ext = [0u8; 8];
            file.read_exact(&mut ext).ok()?;
            (u64::from_be_bytes(ext), 16u64)
        } else if size32 == 0 {
            (file_len - pos, 8u64)
        } else {
            (size32, 8u64)
        };
        if box_size < hdr_len || pos.saturating_add(box_size) > file_len {
            break;
        }
        if kind == *b"moov" {
            let body_len = box_size - hdr_len;
            if body_len <= 2 * 1024 * 1024 {
                let mut buf = vec![0u8; body_len as usize];
                file.read_exact(&mut buf).ok()?;
                return find_mp4_tkhd_dimensions(&buf);
            }
            break;
        }
        pos = pos.saturating_add(box_size);
    }
    None
}

pub(crate) fn validate_pasted_image_bytes(
    raw_bytes: &[u8],
    file_name: &str,
    declared_mime: &str,
) -> Result<(String, String, Option<(u32, u32)>), AppError> {
    if raw_bytes.is_empty() {
        return Err(AppError::new(
            "INVALID_ATTACHMENT",
            "Pasted image payload is empty.",
        ));
    }
    if raw_bytes.len() > MAX_CHAT_MEDIA_BYTES {
        return Err(AppError::new(
            "PAYLOAD_TOO_LARGE",
            "Attachment exceeds the 50 MB limit.",
        ));
    }
    let detected_mime = detect_pasted_image_mime(raw_bytes).ok_or_else(|| {
        AppError::new(
            "UNSUPPORTED_MEDIA",
            "Allowed pasted image formats: PNG, JPG, WEBP, GIF.",
        )
    })?;
    let claimed = match declared_mime.trim().to_ascii_lowercase().as_str() {
        "image/jpg" => "image/jpeg".to_string(),
        other => other.to_string(),
    };
    if !claimed.is_empty() && claimed != detected_mime {
        return Err(AppError::new(
            "UNSUPPORTED_MEDIA",
            "Pasted image bytes do not match declared MIME type.",
        ));
    }
    let raw_name = if file_name.trim().is_empty() {
        "pasted-image.png"
    } else {
        file_name
    };
    let safe_name = sanitize_download_filename(raw_name);
    let dims = extract_image_dimensions(raw_bytes);
    Ok((detected_mime.to_string(), safe_name, dims))
}

pub(crate) fn detect_pasted_image_mime(bytes: &[u8]) -> Option<&'static str> {
    crate::crypto::aead::detect_image_mime(bytes)
}

pub fn classify_attachment_kind(mime: &str) -> AttachmentKind {
    match mime {
        "image/png" | "image/jpeg" | "image/webp" | "image/gif" => AttachmentKind::Image,
        "video/mp4" | "video/webm" | "video/quicktime" => AttachmentKind::Video,
        _ => AttachmentKind::File,
    }
}

pub fn is_executable_filename(file_name: &str) -> bool {
    let trimmed = file_name.trim().trim_end_matches('.');
    let ext = Path::new(trimmed)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "exe"
            | "bat"
            | "cmd"
            | "ps1"
            | "msi"
            | "vbs"
            | "scr"
            | "com"
            | "pif"
            | "lnk"
            | "hta"
            | "jar"
            | "js"
            | "jse"
            | "wsf"
            | "wsh"
            | "reg"
    )
}

pub fn detect_attachment_mime(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "gz" => "application/gzip",
        "tar" => "application/x-tar",
        "7z" => "application/x-7z-compressed",
        "txt" | "log" | "md" | "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "toml" | "yaml"
        | "yml" | "sql" => "text/plain",
        "json" => "application/json",
        "csv" => "text/csv",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream",
    }
}

pub fn build_attachment_dto(
    conversation_id: Uuid,
    message_id: Uuid,
    att_meta: &AttachmentMetadata,
) -> MediaAttachmentDto {
    let kind = classify_attachment_kind(&att_meta.mime_type);
    let media_url = if kind == AttachmentKind::File {
        None
    } else {
        Some(crate::commands::media_protocol_url(&format!(
            "/{conversation_id}/{message_id}"
        )))
    };
    MediaAttachmentDto {
        mime_type: att_meta.mime_type.clone(),
        file_name: att_meta.file_name.clone(),
        size_bytes: att_meta.size_bytes,
        kind,
        is_executable: is_executable_filename(&att_meta.file_name),
        is_spoiler: att_meta.is_spoiler,
        width: att_meta.width,
        height: att_meta.height,
        media_url,
    }
}

pub async fn load_verified_media_bytes(
    state: &AppState,
    conversation_id: Uuid,
    message_id: Uuid,
) -> Result<(MediaCacheEntry, String), AppError> {
    let sess = state.ensure_active_session().await?;

    let desc = match state.media_descriptor_cache.get(conversation_id, message_id) {
        Some(d) => {
            if d.expires_at.is_some_and(|exp| exp <= chrono::Utc::now()) {
                state.media_cache.remove(conversation_id, message_id);
                state.media_descriptor_cache.remove(conversation_id, message_id);
                return Err(AppError::new("NOT_FOUND", "Attachment expired."));
            }
            d
        }
        None => {
            let row = state
                .supabase
                .get_message(&sess.supabase_access_token, message_id)
                .await?;
            if row.conversation_id != conversation_id
                || row.is_removed
                || row.expires_at.is_some_and(|exp| exp <= chrono::Utc::now())
            {
                return Err(AppError::new("NOT_FOUND", "Attachment not available."));
            }
            let (Some(n), Some(c), Some(s), Some(obj_path)) = (
                &row.nonce,
                &row.ciphertext,
                &row.signature,
                &row.media_object_path,
            ) else {
                return Err(AppError::new("VERIFICATION_FAILED", "Attachment verification failed."));
            };
            let epoch_key = ensure_epoch_key(state, conversation_id, row.epoch).await?;
            let sender = get_profile_cached(state, &sess.supabase_access_token, row.sender_id).await?;
            let sender_pub = to_fixed_32(&sender.public_sign_key)?;
            let envelope = verify_and_decrypt_message(
                row.conversation_id,
                row.id,
                row.epoch,
                &epoch_key,
                &sender_pub,
                n,
                c,
                s,
            )
            .map_err(|_| AppError::new("VERIFICATION_FAILED", "Attachment message failed verification."))?;
            if envelope.expires_at != row.expires_at
                || !crate::supabase::storage::is_canonical_message_media_path(
                    conversation_id,
                    message_id,
                    obj_path,
                )
            {
                return Err(AppError::new("VERIFICATION_FAILED", "Attachment message failed verification."));
            }
            let att_meta = envelope
                .attachment
                .ok_or_else(|| AppError::new("NOT_FOUND", "Message has no attachment."))?;
            let d = MediaDescriptor {
                epoch: row.epoch,
                media_object_path: obj_path.clone(),
                attachment: att_meta,
                expires_at: envelope.expires_at,
            };
            state
                .media_descriptor_cache
                .insert(conversation_id, message_id, d.clone());
            d
        }
    };

    if let Some(entry) = state.media_cache.get(conversation_id, message_id) {
        if entry.expires_at.is_some_and(|exp| exp <= chrono::Utc::now()) {
            state.media_cache.remove(conversation_id, message_id);
            state.media_descriptor_cache.remove(conversation_id, message_id);
            return Err(AppError::new("NOT_FOUND", "Attachment expired."));
        }
        return Ok((entry, desc.attachment.file_name));
    }

    let sf_key = crate::state::media_cache::DecryptedMediaCache::cache_key(conversation_id, message_id);
    state
        .media_cache
        .inflight
        .run(&sf_key, || async {
            if let Some(entry) = state.media_cache.get(conversation_id, message_id) {
                if entry.expires_at.is_some_and(|exp| exp <= chrono::Utc::now()) {
                    state.media_cache.remove(conversation_id, message_id);
                    state
                        .media_descriptor_cache
                        .remove(conversation_id, message_id);
                    return Err(AppError::new("NOT_FOUND", "Attachment expired."));
                }
                return Ok((entry, desc.attachment.file_name.clone()));
            }
            if !crate::supabase::storage::is_canonical_message_media_path(
                conversation_id,
                message_id,
                &desc.media_object_path,
            ) {
                state.media_descriptor_cache.remove(conversation_id, message_id);
                return Err(AppError::new("VERIFICATION_FAILED", "Attachment message failed verification."));
            }
            let epoch_key = ensure_epoch_key(state, conversation_id, desc.epoch).await?;
            let enc_blob = state
                .supabase
                .download_storage_object(
                    &sess.supabase_access_token,
                    "chat-media",
                    &desc.media_object_path,
                )
                .await?;
            let desc_epoch = desc.epoch;
            let desc_attachment = desc.attachment.clone();
            let plain_media = tokio::task::spawn_blocking(move || {
                decrypt_media_attachment(
                    conversation_id,
                    message_id,
                    desc_epoch,
                    &epoch_key,
                    &desc_attachment,
                    &enc_blob,
                )
                .map_err(|_| {
                    AppError::new(
                        "VERIFICATION_FAILED",
                        "Attachment decryption verification failed.",
                    )
                })
            })
            .await
            .map_err(|_| AppError::new("CRYPTO_ERROR", "Media decryption task failed"))??;

            if !state.is_session_unlocked() {
                return Err(AppError::new("LOCKED", "Session locked during media fetch."));
            }
            let bytes_arc = std::sync::Arc::new(plain_media);
            state.media_cache.insert_with_expiry(
                conversation_id,
                message_id,
                desc.attachment.mime_type.clone(),
                bytes_arc.clone(),
                desc.expires_at,
            );

            Ok((
                MediaCacheEntry {
                    mime_type: desc.attachment.mime_type.clone(),
                    bytes: bytes_arc,
                    expires_at: desc.expires_at,
                },
                desc.attachment.file_name.clone(),
            ))
        })
        .await
}

#[tauri::command]
pub async fn message_save_attachment<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    conversation_id: String,
    message_id: String,
) -> Result<bool, AppError> {
    let cid = Uuid::parse_str(&conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    let mid = Uuid::parse_str(&message_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid message ID"))?;

    let (entry, raw_name) = load_verified_media_bytes(&state, cid, mid).await?;
    let safe_name = sanitize_download_filename(&raw_name);

    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(&safe_name)
        .save_file(move |file_path| {
            let _ = tx.send(file_path);
        });
    let chosen = rx
        .await
        .map_err(|_| AppError::new("DIALOG_ERROR", "Save dialog aborted."))?;
    let Some(file_path) = chosen else {
        return Ok(false);
    };
    let dest = file_path
        .into_path()
        .map_err(|_| AppError::new("IO_ERROR", "Unsupported destination file path."))?;
    fs::write(&dest, entry.bytes.as_slice())
        .map_err(|_| AppError::new("IO_ERROR", "Failed writing attachment to destination."))?;
    Ok(true)
}

#[tauri::command]
pub async fn message_copy_image(
    state: State<'_, AppState>,
    conversation_id: String,
    message_id: String,
) -> Result<(), AppError> {
    let cid = Uuid::parse_str(&conversation_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid conversation ID"))?;
    let mid = Uuid::parse_str(&message_id)
        .map_err(|_| AppError::new("INVALID_ID", "Invalid message ID"))?;

    let (entry, _) = load_verified_media_bytes(&state, cid, mid).await?;
    if !matches!(
        entry.mime_type.as_str(),
        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
    ) {
        return Err(AppError::new(
            "UNSUPPORTED_MEDIA",
            "Only PNG, JPEG, WEBP, and GIF images can be copied to the clipboard.",
        ));
    }

    copy_image_bytes(&entry.mime_type, entry.bytes.as_slice())
}

const MAX_STAGED_PREVIEW_ITEMS: usize = 10;
const DIRECT_PREVIEW_MAX_BYTES: usize = 2 * 1024 * 1024;

pub async fn attachment_stage_preview_core(
    state: &AppState,
    file_paths: Vec<String>,
) -> Result<Vec<StagedFilePreviewDto>, AppError> {
    let _sess = state.ensure_active_session().await?;
    if file_paths.len() > MAX_STAGED_PREVIEW_ITEMS {
        return Err(AppError::new(
            "TOO_MANY_ATTACHMENTS",
            format!("You can attach up to {MAX_STAGED_PREVIEW_ITEMS} files per batch."),
        ));
    }

    tokio::task::spawn_blocking(move || {
        let mut results = Vec::with_capacity(file_paths.len());
        for raw_path in file_paths {
            let path = Path::new(&raw_path);
            let raw_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("attachment");
            let file_name = sanitize_download_filename(raw_name);
            let mime_type = detect_attachment_mime(path).to_string();
            let kind = classify_attachment_kind(&mime_type);
            let is_executable = is_executable_filename(&file_name);

            let meta = match fs::metadata(path) {
                Ok(m) if m.is_file() => m,
                Ok(_) => {
                    results.push(StagedFilePreviewDto {
                        file_path: raw_path,
                        file_name,
                        mime_type,
                        size_bytes: 0,
                        kind,
                        is_executable,
                        width: None,
                        height: None,
                        preview_data_url: None,
                        error: Some("Selected path is not a readable file.".to_string()),
                    });
                    continue;
                }
                Err(_) => {
                    results.push(StagedFilePreviewDto {
                        file_path: raw_path,
                        file_name,
                        mime_type,
                        size_bytes: 0,
                        kind,
                        is_executable,
                        width: None,
                        height: None,
                        preview_data_url: None,
                        error: Some("Unable to read attachment file.".to_string()),
                    });
                    continue;
                }
            };

            let size_bytes = meta.len();
            if size_bytes == 0 {
                results.push(StagedFilePreviewDto {
                    file_path: raw_path,
                    file_name,
                    mime_type,
                    size_bytes: 0,
                    kind,
                    is_executable,
                    width: None,
                    height: None,
                    preview_data_url: None,
                    error: Some("Attachment file cannot be empty.".to_string()),
                });
                continue;
            }
            if size_bytes as usize > MAX_CHAT_MEDIA_BYTES {
                results.push(StagedFilePreviewDto {
                    file_path: raw_path,
                    file_name,
                    mime_type,
                    size_bytes,
                    kind,
                    is_executable,
                    width: None,
                    height: None,
                    preview_data_url: None,
                    error: Some("Attachment exceeds the 50 MB limit.".to_string()),
                });
                continue;
            }

            let mut preview_data_url = None;
            let mut effective_mime = mime_type;
            let mut effective_kind = kind;
            let mut width = None;
            let mut height = None;
            if kind == AttachmentKind::Image {
                if let Ok(raw) = fs::read(path) {
                    let bytes = Zeroizing::new(raw);
                    if let Some(magic_mime) = detect_pasted_image_mime(&bytes) {
                        effective_mime = magic_mime.to_string();
                        effective_kind = AttachmentKind::Image;
                        if let Some((w, h)) = extract_image_dimensions(&bytes) {
                            width = Some(w);
                            height = Some(h);
                        }
                        if bytes.len() <= DIRECT_PREVIEW_MAX_BYTES {
                            preview_data_url = Some(format!(
                                "data:{};base64,{}",
                                magic_mime,
                                B64.encode(&*bytes)
                            ));
                        } else {
                            preview_data_url = generate_image_thumbnail_data_url(&bytes, 256);
                        }
                    } else {
                        effective_mime = "application/octet-stream".to_string();
                        effective_kind = AttachmentKind::File;
                    }
                }
            } else if kind == AttachmentKind::Video
                && matches!(effective_mime.as_str(), "video/mp4" | "video/quicktime")
            {
                if let Some((w, h)) = extract_mp4_dimensions(path) {
                    width = Some(w);
                    height = Some(h);
                }
            }

            results.push(StagedFilePreviewDto {
                file_path: raw_path,
                file_name,
                mime_type: effective_mime,
                size_bytes,
                kind: effective_kind,
                is_executable,
                width,
                height,
                preview_data_url,
                error: None,
            });
        }
        results
    })
    .await
    .map_err(|_| AppError::new("IO_ERROR", "Failed staging attachment previews."))
}

#[tauri::command]
pub async fn attachment_stage_preview(
    state: State<'_, AppState>,
    file_paths: Vec<String>,
) -> Result<Vec<StagedFilePreviewDto>, AppError> {
    attachment_stage_preview_core(&state, file_paths).await
}

fn decode_header_utf8(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_string())
}

pub async fn attachment_stage_pasted_bytes_core(
    state: &AppState,
    file_name: String,
    mime_type: String,
    raw_bytes: Vec<u8>,
) -> Result<StagedPasteDto, AppError> {
    let _sess = state.ensure_active_session().await?;
    if raw_bytes.is_empty() {
        return Err(AppError::new(
            "INVALID_ATTACHMENT",
            "Pasted image payload is empty.",
        ));
    }
    if raw_bytes.len() > MAX_CHAT_MEDIA_BYTES {
        return Err(AppError::new(
            "PAYLOAD_TOO_LARGE",
            "Attachment exceeds the 50 MB limit.",
        ));
    }

    let (detected_mime, safe_name, dims, is_executable, bytes_zero) =
        tokio::task::spawn_blocking(move || {
            let zero_bytes = Zeroizing::new(raw_bytes);
            let (detected, safe_name, dims) =
                validate_pasted_image_bytes(&zero_bytes, &file_name, &mime_type)?;
            let is_exec = is_executable_filename(&safe_name);
            Ok::<_, AppError>((detected, safe_name, dims, is_exec, zero_bytes))
        })
        .await
        .map_err(|_| AppError::new("IO_ERROR", "Failed staging pasted attachment."))??;

    let size_bytes = bytes_zero.len() as u64;
    let kind = classify_attachment_kind(&detected_mime);
    let (width, height) = dims.map(|(w, h)| (Some(w), Some(h))).unwrap_or((None, None));
    let paste_id = state.staged_paste_cache.insert(StagedPasteEntry {
        file_name: safe_name.clone(),
        mime_type: detected_mime.clone(),
        bytes: bytes_zero,
        width,
        height,
    })?;

    Ok(StagedPasteDto {
        paste_id: paste_id.to_string(),
        file_name: safe_name,
        mime_type: detected_mime,
        size_bytes,
        kind,
        is_executable,
        width,
        height,
    })
}

#[tauri::command]
pub async fn attachment_stage_pasted_bytes(
    request: tauri::ipc::Request<'_>,
    state: State<'_, AppState>,
) -> Result<StagedPasteDto, AppError> {
    let _sess = state.ensure_active_session().await?;
    let file_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(decode_header_utf8)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "pasted-image.png".to_string());
    let mime_type = request
        .headers()
        .get("x-mime-type")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let raw_bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err(AppError::new(
                "INVALID_ATTACHMENT",
                "Expected raw binary payload for pasted attachment.",
            ));
        }
    };
    attachment_stage_pasted_bytes_core(&state, file_name, mime_type, raw_bytes).await
}

pub async fn attachment_discard_staged_paste_core(
    state: &AppState,
    paste_id: &str,
) -> Result<(), AppError> {
    let pid = Uuid::parse_str(paste_id.trim())
        .map_err(|_| AppError::new("INVALID_ID", "Invalid paste ID"))?;
    state.staged_paste_cache.remove(pid);
    Ok(())
}

#[tauri::command]
pub async fn attachment_discard_staged_paste(
    state: State<'_, AppState>,
    paste_id: String,
) -> Result<(), AppError> {
    attachment_discard_staged_paste_core(&state, &paste_id).await
}

