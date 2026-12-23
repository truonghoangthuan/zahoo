use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305, Nonce,
};
use chrono::{DateTime, Utc};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::CryptoError;

const MSG_AEAD_INFO: &[u8] = b"privatetalk-msg-aead-v1";
const MEDIA_AEAD_INFO: &[u8] = b"privatetalk-media-aead-v1";
const MSG_SIG_PREFIX: &[u8] = b"privatetalk-msg-sig-v1";
const REACTION_AEAD_INFO: &[u8] = b"privatetalk-reaction-aead-v1";
const REACTION_SIG_PREFIX: &[u8] = b"privatetalk-reaction-sig-v1";
const GROUP_TOPIC_AEAD_INFO: &[u8] = b"privatetalk-group-topic-aead-v1";
const GROUP_TOPIC_SIG_PREFIX: &[u8] = b"privatetalk-group-topic-sig-v1";
const BG_META_AEAD_INFO: &[u8] = b"privatetalk-bg-meta-aead-v1";
const BG_MEDIA_AEAD_INFO: &[u8] = b"privatetalk-bg-media-aead-v1";
const BG_SIG_PREFIX: &[u8] = b"privatetalk-bg-sig-v1";
pub const MAX_CHAT_BACKGROUND_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_GROUP_TOPIC_CHARS: usize = 100;
const MAX_LEGACY_GROUP_TOPIC_CHARS: usize = 160;

pub const CURATED_REACTION_EMOJIS: [&str; 20] = [
    "👍", "👎", "❤️", "😂", "😮", "😢", "😡", "🎉", "🔥", "👀",
    "🙏", "✨", "💯", "🚀", "👏", "🤔", "🫡", "✅", "❓", "💙",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecryptionStatus {
    Verified,
    VerificationFailed,
    Removed,
    Expired,
}

pub fn is_inline_media_mime(mime: &str) -> bool {
    matches!(
        mime,
        "image/png"
            | "image/jpeg"
            | "image/webp"
            | "image/gif"
            | "video/mp4"
            | "video/webm"
            | "video/quicktime"
    )
}

pub fn is_chat_background_mime(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
    )
}

pub fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    None
}

pub fn is_valid_disappearing_ttl(ttl: Option<u32>) -> bool {
    matches!(ttl, None | Some(3600) | Some(86400) | Some(604800))
}

pub fn is_valid_reply_quote_text(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() || trimmed.len() != s.len() {
        return false;
    }
    if s.chars().any(|c| c.is_control() && c != '\n') {
        return false;
    }
    let count = s.chars().count();
    (1..=300).contains(&count)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AttachmentMetadata {
    pub mime_type: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub media_nonce: String,
    pub media_sha256: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_spoiler: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SystemNoticeEnvelope {
    DisappearingTimerChanged { ttl_seconds: Option<u32> },
    ChatBackgroundChanged { is_reset: bool },
    GroupNameChanged { new_name: String },
    GroupAvatarChanged { is_removed: bool },
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PollDefinitionEnvelope {
    pub question: String,
    pub options: Vec<String>,
    pub allow_multiple: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EncryptedPollVoteEnvelope {
    pub option_indices: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct EncryptedPollVotePayload {
    pub nonce: [u8; 12],
    pub ciphertext: Vec<u8>,
    pub signature: [u8; 64],
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LinkPreviewMetadata {
    pub url: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site_name: Option<String>,
}

fn has_control_or_whitespace(s: &str) -> bool {
    s.chars().any(|c| c.is_control() || c.is_whitespace())
}

fn is_valid_trimmed_field(s: &str, min_len: usize, max_len: usize) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() || trimmed.len() != s.len() {
        return false;
    }
    if s.chars().any(|c| c.is_control()) {
        return false;
    }
    let count = s.chars().count();
    count >= min_len && count <= max_len
}

pub fn validate_link_preview(lp: &LinkPreviewMetadata) -> bool {
    let url_chars = lp.url.chars().count();
    if url_chars == 0 || url_chars > 2048 || has_control_or_whitespace(&lp.url) {
        return false;
    }
    let lower = lp.url.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return false;
    }
    if !is_valid_trimmed_field(&lp.title, 1, 200) {
        return false;
    }
    if let Some(desc) = &lp.description {
        if !is_valid_trimmed_field(desc, 1, 300) {
            return false;
        }
    }
    if let Some(site) = &lp.site_name {
        if !is_valid_trimmed_field(site, 1, 100) {
            return false;
        }
    }
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EncryptedGroupTopicEnvelope {
    pub topic: String,
}

#[derive(Debug, Clone)]
pub struct EncryptedGroupTopicPayload {
    pub nonce: [u8; 12],
    pub ciphertext: Vec<u8>,
    pub signature: [u8; 64],
}

pub fn validate_group_topic(topic: &str) -> bool {
    is_valid_trimmed_field(topic, 1, MAX_GROUP_TOPIC_CHARS)
}

fn validate_group_topic_for_decrypt(topic: &str) -> bool {
    is_valid_trimmed_field(topic, 1, MAX_LEGACY_GROUP_TOPIC_CHARS)
}

fn derive_group_topic_subkey(
    epoch_key: &[u8; 32],
    conversation_id: Uuid,
    updated_by: Uuid,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let mut salt = [0u8; 32];
    salt[..16].copy_from_slice(conversation_id.as_bytes());
    salt[16..].copy_from_slice(updated_by.as_bytes());
    let hk = Hkdf::<Sha256>::new(Some(&salt), epoch_key);
    let mut key = Zeroizing::new([0u8; 32]);
    hk.expand(GROUP_TOPIC_AEAD_INFO, &mut *key)
        .map_err(|_| CryptoError::KeyDerivationFailed)?;
    Ok(key)
}

fn group_topic_aad(conversation_id: Uuid, updated_by: Uuid, epoch: i32) -> [u8; 36] {
    let mut aad = [0u8; 36];
    aad[..16].copy_from_slice(conversation_id.as_bytes());
    aad[16..32].copy_from_slice(updated_by.as_bytes());
    aad[32..36].copy_from_slice(&epoch.to_be_bytes());
    aad
}

fn group_topic_signature_bytes(
    conversation_id: Uuid,
    updated_by: Uuid,
    epoch: i32,
    nonce: &[u8; 12],
    ciphertext: &[u8],
) -> Vec<u8> {
    let ct_hash = Sha256::digest(ciphertext);
    let mut buf = Vec::with_capacity(GROUP_TOPIC_SIG_PREFIX.len() + 16 + 16 + 4 + 12 + 32);
    buf.extend_from_slice(GROUP_TOPIC_SIG_PREFIX);
    buf.extend_from_slice(conversation_id.as_bytes());
    buf.extend_from_slice(updated_by.as_bytes());
    buf.extend_from_slice(&epoch.to_be_bytes());
    buf.extend_from_slice(nonce);
    buf.extend_from_slice(&ct_hash);
    buf
}

pub fn encrypt_and_sign_group_topic(
    conversation_id: Uuid,
    updated_by: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    sender_ed25519_priv: &[u8; 32],
    topic: &str,
) -> Result<EncryptedGroupTopicPayload, CryptoError> {
    if !validate_group_topic(topic) {
        return Err(CryptoError::SerializationError);
    }
    let env = EncryptedGroupTopicEnvelope {
        topic: topic.to_string(),
    };
    let json_bytes = Zeroizing::new(
        serde_json::to_vec(&env).map_err(|_| CryptoError::SerializationError)?,
    );
    let topic_key = derive_group_topic_subkey(epoch_key, conversation_id, updated_by)?;
    let cipher = ChaCha20Poly1305::new_from_slice(&*topic_key)
        .map_err(|_| CryptoError::InvalidKeyLength)?;

    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let aad = group_topic_aad(conversation_id, updated_by, epoch);
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &*json_bytes,
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::EncryptionFailed)?;
    if ciphertext.is_empty() || ciphertext.len() > 2048 {
        return Err(CryptoError::EncryptionFailed);
    }

    let sig_input = group_topic_signature_bytes(conversation_id, updated_by, epoch, &nonce, &ciphertext);
    let signing_key = SigningKey::from_bytes(sender_ed25519_priv);
    let signature = signing_key.sign(&sig_input);
    Ok(EncryptedGroupTopicPayload {
        nonce,
        ciphertext,
        signature: signature.to_bytes(),
    })
}

pub fn verify_and_decrypt_group_topic(
    conversation_id: Uuid,
    updated_by: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    sender_ed25519_pub: &[u8; 32],
    nonce: &[u8],
    ciphertext: &[u8],
    signature: &[u8],
) -> Result<EncryptedGroupTopicEnvelope, DecryptionStatus> {
    if nonce.len() != 12 || signature.len() != 64 || ciphertext.is_empty() || ciphertext.len() > 2048 {
        return Err(DecryptionStatus::VerificationFailed);
    }
    let Ok(verifying_key) = VerifyingKey::from_bytes(sender_ed25519_pub) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let mut sig_arr = [0u8; 64];
    sig_arr.copy_from_slice(signature);
    let sig = Signature::from_bytes(&sig_arr);
    let mut nonce_arr = [0u8; 12];
    nonce_arr.copy_from_slice(nonce);

    let sig_input = group_topic_signature_bytes(conversation_id, updated_by, epoch, &nonce_arr, ciphertext);
    if verifying_key.verify(&sig_input, &sig).is_err() {
        return Err(DecryptionStatus::VerificationFailed);
    }

    let Ok(topic_key) = derive_group_topic_subkey(epoch_key, conversation_id, updated_by) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let Ok(cipher) = ChaCha20Poly1305::new_from_slice(&*topic_key) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let aad = group_topic_aad(conversation_id, updated_by, epoch);
    let Ok(plain) = cipher
        .decrypt(
            Nonce::from_slice(&nonce_arr),
            Payload {
                msg: ciphertext,
                aad: &aad,
            },
        )
        .map(Zeroizing::new)
    else {
        return Err(DecryptionStatus::VerificationFailed);
    };

    let env = serde_json::from_slice::<EncryptedGroupTopicEnvelope>(&plain)
        .map_err(|_| DecryptionStatus::VerificationFailed)?;
    if !validate_group_topic_for_decrypt(&env.topic) {
        return Err(DecryptionStatus::VerificationFailed);
    }
    Ok(env)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EncryptedMessageEnvelope {
    pub text: Option<String>,
    pub attachment: Option<AttachmentMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_quote_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to_expires_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_forwarded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poll: Option<PollDefinitionEnvelope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_preview: Option<LinkPreviewMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_notice: Option<SystemNoticeEnvelope>,
}

#[derive(Debug, Clone)]
pub struct EncryptedMessagePayload {
    pub nonce: [u8; 12],
    pub ciphertext: Vec<u8>,
    pub signature: [u8; 64],
}

#[derive(Debug, Clone)]
pub struct EncryptedMediaPayload {
    pub media_nonce: [u8; 12],
    pub ciphertext: Vec<u8>,
    pub media_sha256: [u8; 32],
}

fn derive_subkey(epoch_key: &[u8; 32], message_id: Uuid, info: &[u8]) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(message_id.as_bytes()), epoch_key);
    let mut key = Zeroizing::new([0u8; 32]);
    hk.expand(info, &mut *key)
        .map_err(|_| CryptoError::KeyDerivationFailed)?;
    Ok(key)
}

fn message_aad(conversation_id: Uuid, message_id: Uuid, epoch: i32) -> Vec<u8> {
    let mut aad = Vec::with_capacity(36);
    aad.extend_from_slice(conversation_id.as_bytes());
    aad.extend_from_slice(message_id.as_bytes());
    aad.extend_from_slice(&epoch.to_be_bytes());
    aad
}

fn message_signature_bytes(
    conversation_id: Uuid,
    message_id: Uuid,
    epoch: i32,
    nonce: &[u8; 12],
    ciphertext: &[u8],
) -> Vec<u8> {
    let ct_hash = Sha256::digest(ciphertext);
    let mut buf = Vec::with_capacity(MSG_SIG_PREFIX.len() + 16 + 16 + 4 + 12 + 32);
    buf.extend_from_slice(MSG_SIG_PREFIX);
    buf.extend_from_slice(conversation_id.as_bytes());
    buf.extend_from_slice(message_id.as_bytes());
    buf.extend_from_slice(&epoch.to_be_bytes());
    buf.extend_from_slice(nonce);
    buf.extend_from_slice(&ct_hash);
    buf
}

pub fn encrypt_and_sign_message(
    conversation_id: Uuid,
    message_id: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    sender_ed25519_priv: &[u8; 32],
    envelope: &EncryptedMessageEnvelope,
) -> Result<EncryptedMessagePayload, CryptoError> {
    let json_bytes = Zeroizing::new(
        serde_json::to_vec(envelope).map_err(|_| CryptoError::SerializationError)?,
    );

    let msg_key = derive_subkey(epoch_key, message_id, MSG_AEAD_INFO)?;
    let cipher = ChaCha20Poly1305::new_from_slice(&*msg_key)
        .map_err(|_| CryptoError::InvalidKeyLength)?;

    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);

    let aad = message_aad(conversation_id, message_id, epoch);
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &*json_bytes,
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::EncryptionFailed)?;

    let sig_input = message_signature_bytes(conversation_id, message_id, epoch, &nonce, &ciphertext);
    let signing_key = SigningKey::from_bytes(sender_ed25519_priv);
    let signature = signing_key.sign(&sig_input);

    Ok(EncryptedMessagePayload {
        nonce,
        ciphertext,
        signature: signature.to_bytes(),
    })
}

/// Fail-closed verification and decryption: checks Ed25519 signature BEFORE AEAD decrypt.
pub fn verify_and_decrypt_message(
    conversation_id: Uuid,
    message_id: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    sender_ed25519_pub: &[u8; 32],
    nonce: &[u8],
    ciphertext: &[u8],
    signature: &[u8],
) -> Result<EncryptedMessageEnvelope, DecryptionStatus> {
    if nonce.len() != 12 || signature.len() != 64 {
        return Err(DecryptionStatus::VerificationFailed);
    }

    let Ok(verifying_key) = VerifyingKey::from_bytes(sender_ed25519_pub) else {
        return Err(DecryptionStatus::VerificationFailed);
    };

    let mut sig_arr = [0u8; 64];
    sig_arr.copy_from_slice(signature);
    let sig = Signature::from_bytes(&sig_arr);

    let mut nonce_arr = [0u8; 12];
    nonce_arr.copy_from_slice(nonce);

    let sig_input = message_signature_bytes(conversation_id, message_id, epoch, &nonce_arr, ciphertext);
    if verifying_key.verify(&sig_input, &sig).is_err() {
        return Err(DecryptionStatus::VerificationFailed);
    }

    let Ok(msg_key) = derive_subkey(epoch_key, message_id, MSG_AEAD_INFO) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let Ok(cipher) = ChaCha20Poly1305::new_from_slice(&*msg_key) else {
        return Err(DecryptionStatus::VerificationFailed);
    };

    let aad = message_aad(conversation_id, message_id, epoch);
    let Ok(plain) = cipher
        .decrypt(
            Nonce::from_slice(&nonce_arr),
            Payload {
                msg: ciphertext,
                aad: &aad,
            },
        )
        .map(Zeroizing::new)
    else {
        return Err(DecryptionStatus::VerificationFailed);
    };

    let envelope = serde_json::from_slice::<EncryptedMessageEnvelope>(&plain)
        .map_err(|_| DecryptionStatus::VerificationFailed)?;
    if let Some(att) = &envelope.attachment {
        if att.is_spoiler && !is_inline_media_mime(&att.mime_type) {
            return Err(DecryptionStatus::VerificationFailed);
        }
        if att.width.is_some() != att.height.is_some() {
            return Err(DecryptionStatus::VerificationFailed);
        }
        if let (Some(w), Some(h)) = (att.width, att.height) {
            if !is_inline_media_mime(&att.mime_type)
                || w == 0
                || h == 0
                || w > 16_384
                || h > 16_384
            {
                return Err(DecryptionStatus::VerificationFailed);
            }
        }
    }
    if let Some(q) = &envelope.reply_quote_text {
        if envelope.reply_to_message_id.is_none() || !is_valid_reply_quote_text(q) {
            return Err(DecryptionStatus::VerificationFailed);
        }
    }
    if let Some(r_exp) = envelope.reply_to_expires_at {
        if envelope.reply_to_message_id.is_none() || r_exp.timestamp_subsec_nanos() != 0 {
            return Err(DecryptionStatus::VerificationFailed);
        }
    }
    if let Some(exp) = envelope.expires_at {
        if exp.timestamp_subsec_nanos() != 0 {
            return Err(DecryptionStatus::VerificationFailed);
        }
    }
    if let Some(notice) = &envelope.system_notice {
        let valid_notice = match notice {
            SystemNoticeEnvelope::DisappearingTimerChanged { ttl_seconds } => {
                is_valid_disappearing_ttl(*ttl_seconds)
            }
            SystemNoticeEnvelope::ChatBackgroundChanged { .. } => true,
            SystemNoticeEnvelope::GroupNameChanged { new_name } => {
                is_valid_trimmed_field(new_name, 1, 80)
            }
            SystemNoticeEnvelope::GroupAvatarChanged { .. } => true,
        };
        if !valid_notice
            || envelope.text.is_some()
            || envelope.attachment.is_some()
            || envelope.poll.is_some()
            || envelope.link_preview.is_some()
            || envelope.reply_to_message_id.is_some()
            || envelope.reply_quote_text.is_some()
            || envelope.reply_to_expires_at.is_some()
            || envelope.expires_at.is_some()
            || envelope.is_forwarded
        {
            return Err(DecryptionStatus::VerificationFailed);
        }
    }
    if let Some(poll) = &envelope.poll {
        if envelope.attachment.is_some() || !validate_poll_definition(poll) {
            return Err(DecryptionStatus::VerificationFailed);
        }
    }
    if let Some(lp) = &envelope.link_preview {
        if !validate_link_preview(lp)
            || !envelope.text.as_deref().is_some_and(|t| t.contains(&lp.url))
        {
            return Err(DecryptionStatus::VerificationFailed);
        }
    }
    Ok(envelope)
}

pub fn encrypt_media_attachment(
    conversation_id: Uuid,
    message_id: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    plaintext_bytes: &[u8],
) -> Result<EncryptedMediaPayload, CryptoError> {
    let media_key = derive_subkey(epoch_key, message_id, MEDIA_AEAD_INFO)?;
    let cipher = ChaCha20Poly1305::new_from_slice(&*media_key)
        .map_err(|_| CryptoError::InvalidKeyLength)?;

    let mut media_nonce = [0u8; 12];
    OsRng.fill_bytes(&mut media_nonce);

    let aad = message_aad(conversation_id, message_id, epoch);
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&media_nonce),
            Payload {
                msg: plaintext_bytes,
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::EncryptionFailed)?;

    let digest = Sha256::digest(&ciphertext);
    let mut media_sha256 = [0u8; 32];
    media_sha256.copy_from_slice(&digest);

    Ok(EncryptedMediaPayload {
        media_nonce,
        ciphertext,
        media_sha256,
    })
}

pub fn decrypt_media_attachment(
    conversation_id: Uuid,
    message_id: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    attachment_meta: &AttachmentMetadata,
    encrypted_bytes: &[u8],
) -> Result<Zeroizing<Vec<u8>>, DecryptionStatus> {
    let Ok(expected_sha) = B64.decode(&attachment_meta.media_sha256) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let actual_sha = Sha256::digest(encrypted_bytes);
    if expected_sha.len() != 32 || actual_sha.as_slice() != expected_sha.as_slice() {
        return Err(DecryptionStatus::VerificationFailed);
    }

    let Ok(nonce_bytes) = B64.decode(&attachment_meta.media_nonce) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    if nonce_bytes.len() != 12 {
        return Err(DecryptionStatus::VerificationFailed);
    }

    let Ok(media_key) = derive_subkey(epoch_key, message_id, MEDIA_AEAD_INFO) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let Ok(cipher) = ChaCha20Poly1305::new_from_slice(&*media_key) else {
        return Err(DecryptionStatus::VerificationFailed);
    };

    let aad = message_aad(conversation_id, message_id, epoch);
    let plain = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: encrypted_bytes,
                aad: &aad,
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| DecryptionStatus::VerificationFailed)?;
    if plain.len() as u64 != attachment_meta.size_bytes {
        return Err(DecryptionStatus::VerificationFailed);
    }
    if is_chat_background_mime(attachment_meta.mime_type.as_str())
        && detect_image_mime(&plain) != Some(attachment_meta.mime_type.as_str())
    {
        return Err(DecryptionStatus::VerificationFailed);
    }
    Ok(plain)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EncryptedReactionEnvelope {
    pub emojis: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct EncryptedReactionPayload {
    pub nonce: [u8; 12],
    pub ciphertext: Vec<u8>,
    pub signature: [u8; 64],
}

fn validate_reaction_emojis(emojis: &[String]) -> bool {
    if emojis.is_empty() || emojis.len() > 20 {
        return false;
    }
    let mut seen = std::collections::HashSet::with_capacity(emojis.len());
    for emoji in emojis {
        if !crate::emoji_catalog::is_valid_reaction_emoji(emoji.as_str()) {
            return false;
        }
        if !seen.insert(emoji.as_str()) {
            return false;
        }
    }
    true
}

fn derive_reaction_subkey(
    epoch_key: &[u8; 32],
    message_id: Uuid,
    user_id: Uuid,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let mut salt = [0u8; 32];
    salt[..16].copy_from_slice(message_id.as_bytes());
    salt[16..].copy_from_slice(user_id.as_bytes());
    let hk = Hkdf::<Sha256>::new(Some(&salt), epoch_key);
    let mut key = Zeroizing::new([0u8; 32]);
    hk.expand(REACTION_AEAD_INFO, &mut *key)
        .map_err(|_| CryptoError::KeyDerivationFailed)?;
    Ok(key)
}

fn reaction_aad(conversation_id: Uuid, message_id: Uuid, user_id: Uuid, epoch: i32) -> Vec<u8> {
    let mut aad = Vec::with_capacity(52);
    aad.extend_from_slice(conversation_id.as_bytes());
    aad.extend_from_slice(message_id.as_bytes());
    aad.extend_from_slice(user_id.as_bytes());
    aad.extend_from_slice(&epoch.to_be_bytes());
    aad
}

fn reaction_signature_bytes(
    conversation_id: Uuid,
    message_id: Uuid,
    user_id: Uuid,
    epoch: i32,
    nonce: &[u8; 12],
    ciphertext: &[u8],
) -> Vec<u8> {
    let ct_hash = Sha256::digest(ciphertext);
    let mut buf = Vec::with_capacity(REACTION_SIG_PREFIX.len() + 16 + 16 + 16 + 4 + 12 + 32);
    buf.extend_from_slice(REACTION_SIG_PREFIX);
    buf.extend_from_slice(conversation_id.as_bytes());
    buf.extend_from_slice(message_id.as_bytes());
    buf.extend_from_slice(user_id.as_bytes());
    buf.extend_from_slice(&epoch.to_be_bytes());
    buf.extend_from_slice(nonce);
    buf.extend_from_slice(&ct_hash);
    buf
}

pub fn encrypt_and_sign_reaction(
    conversation_id: Uuid,
    message_id: Uuid,
    user_id: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    sender_ed25519_priv: &[u8; 32],
    envelope: &EncryptedReactionEnvelope,
) -> Result<EncryptedReactionPayload, CryptoError> {
    if !validate_reaction_emojis(&envelope.emojis) {
        return Err(CryptoError::SerializationError);
    }
    let json_bytes = Zeroizing::new(
        serde_json::to_vec(envelope).map_err(|_| CryptoError::SerializationError)?,
    );
    let subkey = derive_reaction_subkey(epoch_key, message_id, user_id)?;
    let cipher = ChaCha20Poly1305::new_from_slice(&*subkey)
        .map_err(|_| CryptoError::InvalidKeyLength)?;

    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);

    let aad = reaction_aad(conversation_id, message_id, user_id, epoch);
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &*json_bytes,
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::EncryptionFailed)?;

    let sig_input = reaction_signature_bytes(
        conversation_id,
        message_id,
        user_id,
        epoch,
        &nonce,
        &ciphertext,
    );
    let signing_key = SigningKey::from_bytes(sender_ed25519_priv);
    let signature = signing_key.sign(&sig_input).to_bytes();

    Ok(EncryptedReactionPayload {
        nonce,
        ciphertext,
        signature,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn verify_and_decrypt_reaction(
    conversation_id: Uuid,
    message_id: Uuid,
    user_id: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    sender_ed25519_pub: &[u8; 32],
    nonce: &[u8],
    ciphertext: &[u8],
    signature: &[u8],
) -> Result<EncryptedReactionEnvelope, DecryptionStatus> {
    let Ok(nonce_arr): Result<[u8; 12], _> = nonce.try_into() else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let Ok(sig_arr): Result<[u8; 64], _> = signature.try_into() else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let Ok(verifying_key) = VerifyingKey::from_bytes(sender_ed25519_pub) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let sig = Signature::from_bytes(&sig_arr);
    let sig_input = reaction_signature_bytes(
        conversation_id,
        message_id,
        user_id,
        epoch,
        &nonce_arr,
        ciphertext,
    );
    if verifying_key.verify(&sig_input, &sig).is_err() {
        return Err(DecryptionStatus::VerificationFailed);
    }

    let Ok(subkey) = derive_reaction_subkey(epoch_key, message_id, user_id) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let Ok(cipher) = ChaCha20Poly1305::new_from_slice(&*subkey) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let aad = reaction_aad(conversation_id, message_id, user_id, epoch);
    let Ok(plain) = cipher
        .decrypt(
            Nonce::from_slice(&nonce_arr),
            Payload {
                msg: ciphertext,
                aad: &aad,
            },
        )
        .map(Zeroizing::new)
    else {
        return Err(DecryptionStatus::VerificationFailed);
    };

    let Ok(envelope) = serde_json::from_slice::<EncryptedReactionEnvelope>(&plain) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    if !validate_reaction_emojis(&envelope.emojis) {
        return Err(DecryptionStatus::VerificationFailed);
    }
    Ok(envelope)
}

const POLL_VOTE_AEAD_INFO: &[u8] = b"privatetalk-poll-vote-aead-v1";
const POLL_VOTE_SIG_PREFIX: &[u8] = b"privatetalk-poll-vote-sig-v1";
const POLL_CLOSE_SIG_PREFIX: &[u8] = b"privatetalk-poll-close-v1";

pub fn validate_poll_definition(poll: &PollDefinitionEnvelope) -> bool {
    let q = poll.question.trim();
    if q.is_empty() || q.chars().count() > 200 {
        return false;
    }
    if !(2..=6).contains(&poll.options.len()) {
        return false;
    }
    poll.options.iter().all(|opt| {
        let t = opt.trim();
        !t.is_empty() && t.chars().count() <= 80
    })
}

pub fn validate_poll_vote_indices(
    indices: &[u8],
    option_count: usize,
    allow_multiple: bool,
) -> bool {
    if indices.is_empty() || indices.len() > 6 {
        return false;
    }
    if !allow_multiple && indices.len() != 1 {
        return false;
    }
    let mut prev: Option<u8> = None;
    for &idx in indices {
        if usize::from(idx) >= option_count {
            return false;
        }
        if let Some(p) = prev {
            if idx <= p {
                return false;
            }
        }
        prev = Some(idx);
    }
    true
}

fn derive_poll_vote_subkey(
    epoch_key: &[u8; 32],
    message_id: Uuid,
    user_id: Uuid,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let mut salt = [0u8; 32];
    salt[..16].copy_from_slice(message_id.as_bytes());
    salt[16..].copy_from_slice(user_id.as_bytes());
    let hk = Hkdf::<Sha256>::new(Some(&salt), epoch_key);
    let mut okm = Zeroizing::new([0u8; 32]);
    hk.expand(POLL_VOTE_AEAD_INFO, okm.as_mut())
        .map_err(|_| CryptoError::EncryptionFailed)?;
    Ok(okm)
}

fn poll_vote_aad(conversation_id: Uuid, message_id: Uuid, user_id: Uuid, epoch: i32) -> [u8; 52] {
    let mut aad = [0u8; 52];
    aad[..16].copy_from_slice(conversation_id.as_bytes());
    aad[16..32].copy_from_slice(message_id.as_bytes());
    aad[32..48].copy_from_slice(user_id.as_bytes());
    aad[48..52].copy_from_slice(&epoch.to_be_bytes());
    aad
}

fn poll_vote_signature_bytes(
    conversation_id: Uuid,
    message_id: Uuid,
    user_id: Uuid,
    epoch: i32,
    nonce: &[u8; 12],
    ciphertext: &[u8],
) -> Vec<u8> {
    let ct_hash = Sha256::digest(ciphertext);
    let mut buf = Vec::with_capacity(POLL_VOTE_SIG_PREFIX.len() + 16 + 16 + 16 + 4 + 12 + 32);
    buf.extend_from_slice(POLL_VOTE_SIG_PREFIX);
    buf.extend_from_slice(conversation_id.as_bytes());
    buf.extend_from_slice(message_id.as_bytes());
    buf.extend_from_slice(user_id.as_bytes());
    buf.extend_from_slice(&epoch.to_be_bytes());
    buf.extend_from_slice(nonce);
    buf.extend_from_slice(&ct_hash);
    buf
}

#[allow(clippy::too_many_arguments)]
pub fn encrypt_and_sign_poll_vote(
    conversation_id: Uuid,
    message_id: Uuid,
    user_id: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    sender_ed25519_priv: &[u8; 32],
    envelope: &EncryptedPollVoteEnvelope,
    option_count: usize,
    allow_multiple: bool,
) -> Result<EncryptedPollVotePayload, CryptoError> {
    if !validate_poll_vote_indices(&envelope.option_indices, option_count, allow_multiple) {
        return Err(CryptoError::SerializationError);
    }
    let json_bytes = Zeroizing::new(
        serde_json::to_vec(envelope).map_err(|_| CryptoError::SerializationError)?,
    );
    let subkey = derive_poll_vote_subkey(epoch_key, message_id, user_id)?;
    let cipher = ChaCha20Poly1305::new_from_slice(&*subkey)
        .map_err(|_| CryptoError::InvalidKeyLength)?;

    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);

    let aad = poll_vote_aad(conversation_id, message_id, user_id, epoch);
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &*json_bytes,
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::EncryptionFailed)?;

    let sig_input = poll_vote_signature_bytes(
        conversation_id,
        message_id,
        user_id,
        epoch,
        &nonce,
        &ciphertext,
    );
    let signing_key = SigningKey::from_bytes(sender_ed25519_priv);
    let signature = signing_key.sign(&sig_input).to_bytes();

    Ok(EncryptedPollVotePayload {
        nonce,
        ciphertext,
        signature,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn verify_and_decrypt_poll_vote(
    conversation_id: Uuid,
    message_id: Uuid,
    user_id: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    sender_ed25519_pub: &[u8; 32],
    nonce: &[u8],
    ciphertext: &[u8],
    signature: &[u8],
    option_count: usize,
    allow_multiple: bool,
) -> Result<EncryptedPollVoteEnvelope, DecryptionStatus> {
    let Ok(nonce_arr): Result<[u8; 12], _> = nonce.try_into() else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let Ok(sig_arr): Result<[u8; 64], _> = signature.try_into() else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let Ok(verifying_key) = VerifyingKey::from_bytes(sender_ed25519_pub) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let sig = Signature::from_bytes(&sig_arr);
    let sig_input = poll_vote_signature_bytes(
        conversation_id,
        message_id,
        user_id,
        epoch,
        &nonce_arr,
        ciphertext,
    );
    if verifying_key.verify(&sig_input, &sig).is_err() {
        return Err(DecryptionStatus::VerificationFailed);
    }

    let Ok(subkey) = derive_poll_vote_subkey(epoch_key, message_id, user_id) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let Ok(cipher) = ChaCha20Poly1305::new_from_slice(&*subkey) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let aad = poll_vote_aad(conversation_id, message_id, user_id, epoch);
    let Ok(plain) = cipher
        .decrypt(
            Nonce::from_slice(&nonce_arr),
            Payload {
                msg: ciphertext,
                aad: &aad,
            },
        )
        .map(Zeroizing::new)
    else {
        return Err(DecryptionStatus::VerificationFailed);
    };

    let Ok(envelope) = serde_json::from_slice::<EncryptedPollVoteEnvelope>(&plain) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    if !validate_poll_vote_indices(&envelope.option_indices, option_count, allow_multiple) {
        return Err(DecryptionStatus::VerificationFailed);
    }
    Ok(envelope)
}

fn poll_close_signature_bytes(
    conversation_id: Uuid,
    message_id: Uuid,
    closed_by: Uuid,
    epoch: i32,
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(POLL_CLOSE_SIG_PREFIX.len() + 16 + 16 + 16 + 4);
    buf.extend_from_slice(POLL_CLOSE_SIG_PREFIX);
    buf.extend_from_slice(conversation_id.as_bytes());
    buf.extend_from_slice(message_id.as_bytes());
    buf.extend_from_slice(closed_by.as_bytes());
    buf.extend_from_slice(&epoch.to_be_bytes());
    buf
}

pub fn sign_poll_close(
    conversation_id: Uuid,
    message_id: Uuid,
    closed_by: Uuid,
    epoch: i32,
    sender_ed25519_priv: &[u8; 32],
) -> [u8; 64] {
    let input = poll_close_signature_bytes(conversation_id, message_id, closed_by, epoch);
    let signing_key = SigningKey::from_bytes(sender_ed25519_priv);
    signing_key.sign(&input).to_bytes()
}

pub fn verify_poll_close(
    conversation_id: Uuid,
    message_id: Uuid,
    closed_by: Uuid,
    epoch: i32,
    sender_ed25519_pub: &[u8; 32],
    signature: &[u8],
) -> bool {
    let Ok(sig_arr): Result<[u8; 64], _> = signature.try_into() else {
        return false;
    };
    let Ok(verifying_key) = VerifyingKey::from_bytes(sender_ed25519_pub) else {
        return false;
    };
    let sig = Signature::from_bytes(&sig_arr);
    let input = poll_close_signature_bytes(conversation_id, message_id, closed_by, epoch);
    verifying_key.verify(&input, &sig).is_ok()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EncryptedChatBackgroundEnvelope {
    pub mime_type: String,
    pub size_bytes: u64,
    pub media_nonce: String,
    pub media_sha256: String,
}

#[derive(Debug, Clone)]
pub struct EncryptedChatBackgroundPayload {
    pub meta_nonce: [u8; 12],
    pub meta_ciphertext: Vec<u8>,
    pub meta_signature: [u8; 64],
    pub media_ciphertext: Vec<u8>,
}

fn validate_chat_background_envelope(env: &EncryptedChatBackgroundEnvelope) -> bool {
    if !is_chat_background_mime(&env.mime_type) {
        return false;
    }
    if env.size_bytes == 0 || env.size_bytes > MAX_CHAT_BACKGROUND_BYTES as u64 {
        return false;
    }
    let Ok(nonce_bytes) = B64.decode(&env.media_nonce) else {
        return false;
    };
    if nonce_bytes.len() != 12 {
        return false;
    }
    let Ok(sha_bytes) = B64.decode(&env.media_sha256) else {
        return false;
    };
    sha_bytes.len() == 32
}

fn derive_bg_subkey(
    epoch_key: &[u8; 32],
    conversation_id: Uuid,
    bg_id: Uuid,
    info: &[u8],
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let mut salt = [0u8; 32];
    salt[..16].copy_from_slice(conversation_id.as_bytes());
    salt[16..].copy_from_slice(bg_id.as_bytes());
    let hk = Hkdf::<Sha256>::new(Some(&salt), epoch_key);
    let mut key = Zeroizing::new([0u8; 32]);
    hk.expand(info, &mut *key)
        .map_err(|_| CryptoError::KeyDerivationFailed)?;
    Ok(key)
}

fn bg_meta_aad(conversation_id: Uuid, bg_id: Uuid, updated_by: Uuid, epoch: i32) -> [u8; 52] {
    let mut aad = [0u8; 52];
    aad[..16].copy_from_slice(conversation_id.as_bytes());
    aad[16..32].copy_from_slice(bg_id.as_bytes());
    aad[32..48].copy_from_slice(updated_by.as_bytes());
    aad[48..52].copy_from_slice(&epoch.to_be_bytes());
    aad
}

fn bg_media_aad(conversation_id: Uuid, bg_id: Uuid, epoch: i32) -> [u8; 36] {
    let mut aad = [0u8; 36];
    aad[..16].copy_from_slice(conversation_id.as_bytes());
    aad[16..32].copy_from_slice(bg_id.as_bytes());
    aad[32..36].copy_from_slice(&epoch.to_be_bytes());
    aad
}

fn bg_signature_bytes(
    conversation_id: Uuid,
    bg_id: Uuid,
    updated_by: Uuid,
    epoch: i32,
    meta_nonce: &[u8; 12],
    meta_ciphertext: &[u8],
) -> Vec<u8> {
    let ct_hash = Sha256::digest(meta_ciphertext);
    let mut buf = Vec::with_capacity(BG_SIG_PREFIX.len() + 16 + 16 + 16 + 4 + 12 + 32);
    buf.extend_from_slice(BG_SIG_PREFIX);
    buf.extend_from_slice(conversation_id.as_bytes());
    buf.extend_from_slice(bg_id.as_bytes());
    buf.extend_from_slice(updated_by.as_bytes());
    buf.extend_from_slice(&epoch.to_be_bytes());
    buf.extend_from_slice(meta_nonce);
    buf.extend_from_slice(&ct_hash);
    buf
}

#[allow(clippy::too_many_arguments)]
pub fn encrypt_and_sign_chat_background(
    conversation_id: Uuid,
    bg_id: Uuid,
    updated_by: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    sender_ed25519_priv: &[u8; 32],
    mime_type: &str,
    plaintext_bytes: &[u8],
) -> Result<EncryptedChatBackgroundPayload, CryptoError> {
    if !is_chat_background_mime(mime_type)
        || plaintext_bytes.is_empty()
        || plaintext_bytes.len() > MAX_CHAT_BACKGROUND_BYTES
    {
        return Err(CryptoError::SerializationError);
    }

    let media_key = derive_bg_subkey(epoch_key, conversation_id, bg_id, BG_MEDIA_AEAD_INFO)?;
    let media_cipher = ChaCha20Poly1305::new_from_slice(&*media_key)
        .map_err(|_| CryptoError::InvalidKeyLength)?;
    let mut media_nonce = [0u8; 12];
    OsRng.fill_bytes(&mut media_nonce);
    let media_aad = bg_media_aad(conversation_id, bg_id, epoch);
    let media_ciphertext = media_cipher
        .encrypt(
            Nonce::from_slice(&media_nonce),
            Payload {
                msg: plaintext_bytes,
                aad: &media_aad,
            },
        )
        .map_err(|_| CryptoError::EncryptionFailed)?;

    let media_sha256 = Sha256::digest(&media_ciphertext);
    let env = EncryptedChatBackgroundEnvelope {
        mime_type: mime_type.to_string(),
        size_bytes: plaintext_bytes.len() as u64,
        media_nonce: B64.encode(media_nonce),
        media_sha256: B64.encode(media_sha256),
    };
    let json_bytes = Zeroizing::new(
        serde_json::to_vec(&env).map_err(|_| CryptoError::SerializationError)?,
    );

    let meta_key = derive_bg_subkey(epoch_key, conversation_id, bg_id, BG_META_AEAD_INFO)?;
    let meta_cipher = ChaCha20Poly1305::new_from_slice(&*meta_key)
        .map_err(|_| CryptoError::InvalidKeyLength)?;
    let mut meta_nonce = [0u8; 12];
    OsRng.fill_bytes(&mut meta_nonce);
    let meta_aad = bg_meta_aad(conversation_id, bg_id, updated_by, epoch);
    let meta_ciphertext = meta_cipher
        .encrypt(
            Nonce::from_slice(&meta_nonce),
            Payload {
                msg: &*json_bytes,
                aad: &meta_aad,
            },
        )
        .map_err(|_| CryptoError::EncryptionFailed)?;
    if meta_ciphertext.is_empty() || meta_ciphertext.len() > 2048 {
        return Err(CryptoError::EncryptionFailed);
    }

    let sig_input = bg_signature_bytes(
        conversation_id,
        bg_id,
        updated_by,
        epoch,
        &meta_nonce,
        &meta_ciphertext,
    );
    let signing_key = SigningKey::from_bytes(sender_ed25519_priv);
    let meta_signature = signing_key.sign(&sig_input).to_bytes();

    Ok(EncryptedChatBackgroundPayload {
        meta_nonce,
        meta_ciphertext,
        meta_signature,
        media_ciphertext,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn verify_and_decrypt_chat_background_meta(
    conversation_id: Uuid,
    bg_id: Uuid,
    updated_by: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    sender_ed25519_pub: &[u8; 32],
    meta_nonce: &[u8],
    meta_ciphertext: &[u8],
    meta_signature: &[u8],
) -> Result<EncryptedChatBackgroundEnvelope, DecryptionStatus> {
    if meta_nonce.len() != 12
        || meta_signature.len() != 64
        || meta_ciphertext.is_empty()
        || meta_ciphertext.len() > 2048
    {
        return Err(DecryptionStatus::VerificationFailed);
    }
    let Ok(verifying_key) = VerifyingKey::from_bytes(sender_ed25519_pub) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let mut sig_arr = [0u8; 64];
    sig_arr.copy_from_slice(meta_signature);
    let sig = Signature::from_bytes(&sig_arr);
    let mut nonce_arr = [0u8; 12];
    nonce_arr.copy_from_slice(meta_nonce);

    let sig_input = bg_signature_bytes(
        conversation_id,
        bg_id,
        updated_by,
        epoch,
        &nonce_arr,
        meta_ciphertext,
    );
    if verifying_key.verify(&sig_input, &sig).is_err() {
        return Err(DecryptionStatus::VerificationFailed);
    }

    let Ok(meta_key) = derive_bg_subkey(epoch_key, conversation_id, bg_id, BG_META_AEAD_INFO)
    else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let Ok(cipher) = ChaCha20Poly1305::new_from_slice(&*meta_key) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let aad = bg_meta_aad(conversation_id, bg_id, updated_by, epoch);
    let Ok(plain) = cipher
        .decrypt(
            Nonce::from_slice(&nonce_arr),
            Payload {
                msg: meta_ciphertext,
                aad: &aad,
            },
        )
        .map(Zeroizing::new)
    else {
        return Err(DecryptionStatus::VerificationFailed);
    };

    let Ok(env) = serde_json::from_slice::<EncryptedChatBackgroundEnvelope>(&plain) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    if !validate_chat_background_envelope(&env) {
        return Err(DecryptionStatus::VerificationFailed);
    }
    Ok(env)
}

pub fn decrypt_chat_background_media(
    conversation_id: Uuid,
    bg_id: Uuid,
    epoch: i32,
    epoch_key: &[u8; 32],
    meta: &EncryptedChatBackgroundEnvelope,
    encrypted_bytes: &[u8],
) -> Result<Zeroizing<Vec<u8>>, DecryptionStatus> {
    if !validate_chat_background_envelope(meta) {
        return Err(DecryptionStatus::VerificationFailed);
    }
    let Ok(expected_sha) = B64.decode(&meta.media_sha256) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let actual_sha = Sha256::digest(encrypted_bytes);
    if expected_sha.len() != 32 || actual_sha.as_slice() != expected_sha.as_slice() {
        return Err(DecryptionStatus::VerificationFailed);
    }

    let Ok(nonce_bytes) = B64.decode(&meta.media_nonce) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    if nonce_bytes.len() != 12 {
        return Err(DecryptionStatus::VerificationFailed);
    }

    let Ok(media_key) = derive_bg_subkey(epoch_key, conversation_id, bg_id, BG_MEDIA_AEAD_INFO)
    else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let Ok(cipher) = ChaCha20Poly1305::new_from_slice(&*media_key) else {
        return Err(DecryptionStatus::VerificationFailed);
    };
    let aad = bg_media_aad(conversation_id, bg_id, epoch);
    let Ok(plain) = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: encrypted_bytes,
                aad: &aad,
            },
        )
        .map(Zeroizing::new)
    else {
        return Err(DecryptionStatus::VerificationFailed);
    };

    if plain.len() as u64 != meta.size_bytes {
        return Err(DecryptionStatus::VerificationFailed);
    }
    if detect_image_mime(&plain) != Some(meta.mime_type.as_str()) {
        return Err(DecryptionStatus::VerificationFailed);
    }
    Ok(plain)
}
