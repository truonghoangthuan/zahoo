use std::cmp::Ordering;
use std::collections::BTreeMap;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305, Nonce,
};
use chrono::{DateTime, Utc};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::keys::IdentityKeyPair;
use crate::CryptoError;

const USER_STATE_KEY_INFO: &[u8] = b"privatetalk-user-state-sync-v1";
const USER_STATE_AAD_PREFIX: &[u8] = b"privatetalk-user-state-v1:";
const USER_STATE_SIG_PREFIX: &[u8] = b"privatetalk-user-state-sig-v1:";
const AEAD_TAG_LEN: usize = 16;

mod signature_serde {
    use super::*;

    pub fn serialize<S>(bytes: &[u8; 64], serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&B64.encode(bytes))
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<[u8; 64], D::Error>
    where
        D: Deserializer<'de>,
    {
        let encoded = String::deserialize(deserializer)?;
        let decoded = B64.decode(encoded).map_err(serde::de::Error::custom)?;
        decoded
            .try_into()
            .map_err(|_| serde::de::Error::custom("signature must be exactly 64 bytes"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LwwEntry<T> {
    pub value: Option<T>,
    pub updated_at: DateTime<Utc>,
}

impl<T> Default for LwwEntry<T> {
    fn default() -> Self {
        Self {
            value: None,
            updated_at: DateTime::UNIX_EPOCH,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncedBookmark {
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    pub sender_id: Uuid,
    pub sender_display_name: String,
    pub text_preview: Option<String>,
    pub attachment_file_name: Option<String>,
    pub attachment_is_spoiler: bool,
    pub expires_at: Option<DateTime<Utc>>,
    pub message_created_at: DateTime<Utc>,
    pub saved_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncedTimedMute {
    pub muted_until: DateTime<Utc>,
    pub previous_mode: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncedReadWatermark {
    pub created_at: DateTime<Utc>,
    pub message_id: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncedPrivacyPrefs {
    pub send_read_receipts: bool,
    pub show_typing_indicators: bool,
    pub generate_link_previews: bool,
    pub share_last_active: bool,
}

impl Default for SyncedPrivacyPrefs {
    fn default() -> Self {
        Self {
            send_read_receipts: true,
            show_typing_indicators: true,
            generate_link_previews: true,
            share_last_active: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct SyncedUserStateV1 {
    /// Key format: `"{conversation_id}:{message_id}"`.
    pub bookmarks: BTreeMap<String, LwwEntry<SyncedBookmark>>,
    pub contact_nicknames: BTreeMap<Uuid, LwwEntry<String>>,
    pub archived_conversations: BTreeMap<Uuid, LwwEntry<bool>>,
    pub pinned_conversations: BTreeMap<Uuid, LwwEntry<bool>>,
    pub manually_unread_conversations: BTreeMap<Uuid, LwwEntry<bool>>,
    pub conversation_alert_modes: BTreeMap<Uuid, LwwEntry<String>>,
    pub timed_mutes: BTreeMap<Uuid, LwwEntry<SyncedTimedMute>>,
    pub quick_send_emojis: BTreeMap<Uuid, LwwEntry<String>>,
    pub quick_reaction_emojis: LwwEntry<Vec<String>>,
    pub local_read_watermarks: BTreeMap<Uuid, LwwEntry<SyncedReadWatermark>>,
    pub privacy_prefs: LwwEntry<SyncedPrivacyPrefs>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EncryptedUserStateEnvelope {
    pub nonce: [u8; 12],
    pub ciphertext: Vec<u8>,
    #[serde(with = "signature_serde")]
    pub signature: [u8; 64],
}

/// Derives the symmetric ChaCha20-Poly1305 key for encrypting a user's synced state.
pub fn derive_user_state_sync_key(
    x25519_private: &[u8; 32],
    ed25519_private: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let mut ikm = Zeroizing::new([0u8; 64]);
    ikm[..32].copy_from_slice(x25519_private);
    ikm[32..].copy_from_slice(ed25519_private);

    let hk = Hkdf::<Sha256>::new(None, &*ikm);
    let mut key = Zeroizing::new([0u8; 32]);
    hk.expand(USER_STATE_KEY_INFO, &mut *key)
        .map_err(|_| CryptoError::KeyDerivationFailed)?;
    Ok(key)
}

fn user_state_aad(user_id: Uuid, version: u64) -> Vec<u8> {
    let mut aad = Vec::with_capacity(USER_STATE_AAD_PREFIX.len() + 16 + 8);
    aad.extend_from_slice(USER_STATE_AAD_PREFIX);
    aad.extend_from_slice(user_id.as_bytes());
    aad.extend_from_slice(&version.to_be_bytes());
    aad
}

fn user_state_signature_digest(
    user_id: Uuid,
    version: u64,
    nonce: &[u8; 12],
    ciphertext: &[u8],
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(USER_STATE_SIG_PREFIX);
    hasher.update(user_id.as_bytes());
    hasher.update(version.to_be_bytes());
    hasher.update(nonce);
    hasher.update(ciphertext);
    hasher.finalize().into()
}

/// Encrypts and signs a `SyncedUserStateV1` snapshot bound to `(user_id, version)`.
pub fn encrypt_and_sign_user_state(
    user_id: Uuid,
    version: u64,
    state: &SyncedUserStateV1,
    keys: &IdentityKeyPair,
) -> Result<EncryptedUserStateEnvelope, CryptoError> {
    let json_bytes = Zeroizing::new(
        serde_json::to_vec(state).map_err(|_| CryptoError::SerializationError)?,
    );
    let key = derive_user_state_sync_key(&keys.x25519_private, &keys.ed25519_private)?;
    let cipher = ChaCha20Poly1305::new_from_slice(&*key)
        .map_err(|_| CryptoError::InvalidKeyLength)?;

    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);

    let aad = user_state_aad(user_id, version);
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &*json_bytes,
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::EncryptionFailed)?;

    let sig_digest = user_state_signature_digest(user_id, version, &nonce, &ciphertext);
    let signing_key = SigningKey::from_bytes(&keys.ed25519_private);
    let signature = signing_key.sign(&sig_digest).to_bytes();

    Ok(EncryptedUserStateEnvelope {
        nonce,
        ciphertext,
        signature,
    })
}

/// Verifies the Ed25519 signature BEFORE AEAD decryption (fail-closed).
pub fn verify_and_decrypt_user_state(
    user_id: Uuid,
    version: u64,
    envelope: &EncryptedUserStateEnvelope,
    keys: &IdentityKeyPair,
) -> Result<SyncedUserStateV1, CryptoError> {
    if envelope.ciphertext.len() < AEAD_TAG_LEN {
        return Err(CryptoError::VerificationFailed);
    }

    let verifying_key = VerifyingKey::from_bytes(&keys.ed25519_public)
        .map_err(|_| CryptoError::VerificationFailed)?;
    let sig = Signature::from_bytes(&envelope.signature);
    let sig_digest =
        user_state_signature_digest(user_id, version, &envelope.nonce, &envelope.ciphertext);
    verifying_key
        .verify_strict(&sig_digest, &sig)
        .map_err(|_| CryptoError::VerificationFailed)?;

    let key = derive_user_state_sync_key(&keys.x25519_private, &keys.ed25519_private)
        .map_err(|_| CryptoError::VerificationFailed)?;
    let cipher = ChaCha20Poly1305::new_from_slice(&*key)
        .map_err(|_| CryptoError::VerificationFailed)?;

    let aad = user_state_aad(user_id, version);
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&envelope.nonce),
                Payload {
                    msg: &envelope.ciphertext,
                    aad: &aad,
                },
            )
            .map_err(|_| CryptoError::VerificationFailed)?,
    );

    serde_json::from_slice(&plaintext).map_err(|_| CryptoError::VerificationFailed)
}

fn merge_lww<T: Serialize + Clone>(a: &LwwEntry<T>, b: &LwwEntry<T>) -> LwwEntry<T> {
    match a.updated_at.cmp(&b.updated_at) {
        Ordering::Greater => a.clone(),
        Ordering::Less => b.clone(),
        Ordering::Equal => match (&a.value, &b.value) {
            // Equal-timestamp conflict: tombstones win deterministically and commutatively.
            (None, Some(_)) => a.clone(),
            (Some(_), None) => b.clone(),
            (None, None) => a.clone(),
            (Some(av), Some(bv)) => {
                let a_bytes = serde_json::to_vec(av).unwrap_or_default();
                let b_bytes = serde_json::to_vec(bv).unwrap_or_default();
                if a_bytes >= b_bytes {
                    a.clone()
                } else {
                    b.clone()
                }
            }
        },
    }
}

fn merge_map<K: Ord + Clone, V: Serialize + Clone>(
    a: &BTreeMap<K, LwwEntry<V>>,
    b: &BTreeMap<K, LwwEntry<V>>,
) -> BTreeMap<K, LwwEntry<V>> {
    let mut out = BTreeMap::new();
    for (k, av) in a {
        match b.get(k) {
            Some(bv) => {
                out.insert(k.clone(), merge_lww(av, bv));
            }
            None => {
                out.insert(k.clone(), av.clone());
            }
        }
    }
    for (k, bv) in b {
        if !a.contains_key(k) {
            out.insert(k.clone(), bv.clone());
        }
    }
    out
}

/// Commutatively merges two `SyncedUserStateV1` snapshots using per-entry LWW rules.
pub fn merge_synced_user_state(
    local: &SyncedUserStateV1,
    remote: &SyncedUserStateV1,
) -> SyncedUserStateV1 {
    SyncedUserStateV1 {
        bookmarks: merge_map(&local.bookmarks, &remote.bookmarks),
        contact_nicknames: merge_map(&local.contact_nicknames, &remote.contact_nicknames),
        archived_conversations: merge_map(
            &local.archived_conversations,
            &remote.archived_conversations,
        ),
        pinned_conversations: merge_map(&local.pinned_conversations, &remote.pinned_conversations),
        manually_unread_conversations: merge_map(
            &local.manually_unread_conversations,
            &remote.manually_unread_conversations,
        ),
        conversation_alert_modes: merge_map(
            &local.conversation_alert_modes,
            &remote.conversation_alert_modes,
        ),
        timed_mutes: merge_map(&local.timed_mutes, &remote.timed_mutes),
        quick_send_emojis: merge_map(&local.quick_send_emojis, &remote.quick_send_emojis),
        quick_reaction_emojis: merge_lww(
            &local.quick_reaction_emojis,
            &remote.quick_reaction_emojis,
        ),
        local_read_watermarks: merge_map(
            &local.local_read_watermarks,
            &remote.local_read_watermarks,
        ),
        privacy_prefs: merge_lww(&local.privacy_prefs, &remote.privacy_prefs),
    }
}
