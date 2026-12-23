use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::Zeroizing;

pub fn sanitize_download_filename(raw: &str) -> String {
    let base = raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("attachment");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                || c.is_control()
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(['.', ' ']);
    if trimmed.is_empty() {
        "attachment".to_string()
    } else {
        trimmed.to_string()
    }
}

pub const PHONE_DROP_MAX_TEXT_BYTES: usize = 65_536;
pub const PHONE_DROP_MAX_RAW_IMAGE_BYTES: usize = 3 * 1024 * 1024;
pub const PHONE_DROP_MAX_CIPHERTEXT_BYTES: usize = 4_194_304;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PhoneDropSender {
    Phone,
    Desktop,
}

impl PhoneDropSender {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Phone => "phone",
            Self::Desktop => "desktop",
        }
    }

    pub fn from_str_strict(s: &str) -> Result<Self, String> {
        match s {
            "phone" => Ok(Self::Phone),
            "desktop" => Ok(Self::Desktop),
            _ => Err("invalid phone drop sender".to_string()),
        }
    }
}

#[derive(Debug, Clone)]
pub enum PhoneDropPayload {
    Text(String),
    Image {
        file_name: String,
        mime_type: String,
        bytes: Zeroizing<Vec<u8>>,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum PhoneDropMeta {
    Text {
        text: String,
    },
    Image {
        file_name: String,
        mime_type: String,
    },
}

pub fn build_phone_drop_aad(channel_id: Uuid, item_id: Uuid, sender: PhoneDropSender) -> Vec<u8> {
    format!("phone-drop-v2:{channel_id}:{item_id}:{}", sender.as_str()).into_bytes()
}

pub fn hash_write_token(write_token: &[u8; 32]) -> [u8; 32] {
    Sha256::digest(write_token).into()
}

fn validate_image_magic(mime_type: &str, bytes: &[u8]) -> Result<(), String> {
    let valid = match mime_type {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xFF\xD8\xFF"),
        "image/webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        _ => return Err("unsupported image mime type".to_string()),
    };
    if !valid {
        return Err("image magic bytes do not match mime type".to_string());
    }
    Ok(())
}

pub fn encrypt_phone_drop(
    key: &[u8; 32],
    channel_id: Uuid,
    item_id: Uuid,
    sender: PhoneDropSender,
    payload: &PhoneDropPayload,
) -> Result<([u8; 12], Vec<u8>), String> {
    let (meta, raw_bytes): (PhoneDropMeta, &[u8]) = match payload {
        PhoneDropPayload::Text(text) => {
            if text.is_empty() || text.len() > PHONE_DROP_MAX_TEXT_BYTES {
                return Err("text payload length out of bounds".to_string());
            }
            (PhoneDropMeta::Text { text: text.clone() }, &[])
        }
        PhoneDropPayload::Image {
            file_name,
            mime_type,
            bytes,
        } => {
            if bytes.is_empty() {
                return Err("image payload cannot be empty".to_string());
            }
            if bytes.len() > PHONE_DROP_MAX_RAW_IMAGE_BYTES {
                return Err("image payload exceeds 3 MiB limit".to_string());
            }
            validate_image_magic(mime_type, bytes)?;
            (
                PhoneDropMeta::Image {
                    file_name: file_name.clone(),
                    mime_type: mime_type.clone(),
                },
                bytes.as_slice(),
            )
        }
    };

    let meta_json =
        Zeroizing::new(serde_json::to_vec(&meta).map_err(|_| "failed to serialize metadata".to_string())?);
    let meta_len = u32::try_from(meta_json.len()).map_err(|_| "metadata too large".to_string())?;

    let mut frame = Zeroizing::new(Vec::with_capacity(4 + meta_json.len() + raw_bytes.len()));
    frame.extend_from_slice(&meta_len.to_be_bytes());
    frame.extend_from_slice(&meta_json);
    frame.extend_from_slice(raw_bytes);

    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);

    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "invalid key".to_string())?;
    let aad = build_phone_drop_aad(channel_id, item_id, sender);
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &frame,
                aad: &aad,
            },
        )
        .map_err(|_| "encryption failed".to_string())?;

    if ciphertext.len() > PHONE_DROP_MAX_CIPHERTEXT_BYTES {
        return Err("ciphertext exceeds size cap".to_string());
    }

    Ok((nonce_bytes, ciphertext))
}

pub fn decrypt_phone_drop(
    key: &[u8; 32],
    channel_id: Uuid,
    item_id: Uuid,
    sender: PhoneDropSender,
    nonce: &[u8],
    ciphertext: &[u8],
) -> Result<PhoneDropPayload, String> {
    if nonce.len() != 12 {
        return Err("invalid nonce length".to_string());
    }
    if ciphertext.len() < 16 || ciphertext.len() > PHONE_DROP_MAX_CIPHERTEXT_BYTES {
        return Err("invalid ciphertext length".to_string());
    }

    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "invalid key".to_string())?;
    let aad = build_phone_drop_aad(channel_id, item_id, sender);
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(nonce),
                Payload {
                    msg: ciphertext,
                    aad: &aad,
                },
            )
            .map_err(|_| "decryption or authentication failed".to_string())?,
    );

    if plaintext.len() < 4 {
        return Err("truncated frame".to_string());
    }
    let meta_len = u32::from_be_bytes([plaintext[0], plaintext[1], plaintext[2], plaintext[3]]) as usize;
    let meta_end = 4usize
        .checked_add(meta_len)
        .ok_or_else(|| "invalid metadata length".to_string())?;
    if meta_end > plaintext.len() {
        return Err("truncated metadata".to_string());
    }

    let meta: PhoneDropMeta = serde_json::from_slice(&plaintext[4..meta_end])
        .map_err(|_| "invalid metadata json".to_string())?;
    let raw_bytes = &plaintext[meta_end..];

    match meta {
        PhoneDropMeta::Text { text } => {
            if !raw_bytes.is_empty() {
                return Err("unexpected trailing bytes in text payload".to_string());
            }
            if text.is_empty() || text.len() > PHONE_DROP_MAX_TEXT_BYTES {
                return Err("text payload length out of bounds".to_string());
            }
            Ok(PhoneDropPayload::Text(text))
        }
        PhoneDropMeta::Image {
            file_name,
            mime_type,
        } => {
            if raw_bytes.is_empty() {
                return Err("empty image payload".to_string());
            }
            validate_image_magic(&mime_type, raw_bytes)?;
            Ok(PhoneDropPayload::Image {
                file_name: sanitize_download_filename(&file_name),
                mime_type,
                bytes: Zeroizing::new(raw_bytes.to_vec()),
            })
        }
    }
}
