use base64::{engine::general_purpose::STANDARD as B64, Engine};
use js_sys::{Object, Reflect, Uint8Array};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use wasm_bindgen::prelude::*;
use zahoo_crypto::{
    aead::{
        self, AttachmentMetadata, EncryptedMessageEnvelope, EncryptedPollVoteEnvelope,
        EncryptedReactionEnvelope,
    },
    kdf, keys,
    user_state::{self, EncryptedUserStateEnvelope, SyncedUserStateV1},
    CryptoError,
};
use zeroize::Zeroizing;

fn opaque_err(msg: &'static str) -> JsValue {
    js_sys::Error::new(msg).into()
}

fn map_crypto_err(err: CryptoError) -> JsValue {
    match err {
        CryptoError::InvalidKeyLength => opaque_err("invalid key length"),
        CryptoError::KeyDerivationFailed => opaque_err("key derivation failed"),
        CryptoError::EncryptionFailed => opaque_err("encryption failed"),
        CryptoError::VerificationFailed => opaque_err("verification failed"),
        CryptoError::SerializationError => opaque_err("serialization error"),
    }
}

fn err_invalid_input() -> JsValue {
    opaque_err("invalid input")
}

fn err_verification() -> JsValue {
    opaque_err("verification failed")
}

fn parse_uuid(s: &str) -> Result<Uuid, JsValue> {
    Uuid::parse_str(s).map_err(|_| err_invalid_input())
}

fn to_fixed<const N: usize>(bytes: &[u8]) -> Result<[u8; N], JsValue> {
    bytes
        .try_into()
        .map_err(|_| opaque_err("invalid key length"))
}

fn to_fixed_secret<const N: usize>(bytes: &[u8]) -> Result<Zeroizing<[u8; N]>, JsValue> {
    if bytes.len() != N {
        return Err(opaque_err("invalid key length"));
    }
    let mut out = Zeroizing::new([0u8; N]);
    out.copy_from_slice(bytes);
    Ok(out)
}

fn decode_b64_fixed<const N: usize>(encoded: &str) -> Result<Zeroizing<[u8; N]>, JsValue> {
    let raw = Zeroizing::new(B64.decode(encoded).map_err(|_| err_invalid_input())?);
    if raw.len() != N {
        return Err(opaque_err("invalid key length"));
    }
    let mut out = Zeroizing::new([0u8; N]);
    out.copy_from_slice(&raw);
    Ok(out)
}

fn set_prop(obj: &Object, key: &str, val: JsValue) -> Result<(), JsValue> {
    Reflect::set(obj, &JsValue::from_str(key), &val)
        .map(|_| ())
        .map_err(|_| opaque_err("serialization error"))
}

fn u8_array(bytes: &[u8]) -> JsValue {
    Uint8Array::from(bytes).into()
}

#[derive(Deserialize)]
struct IdentityKeyPairInputJson {
    x25519_private: String,
    ed25519_private: String,
}

#[derive(Serialize)]
struct IdentityKeyPairOutputJson {
    x25519_private: String,
    x25519_public: String,
    ed25519_private: String,
    ed25519_public: String,
}

fn parse_identity_keypair(keys_json: &str) -> Result<keys::IdentityKeyPair, JsValue> {
    let input: IdentityKeyPairInputJson =
        serde_json::from_str(keys_json).map_err(|_| err_invalid_input())?;
    let x_priv = decode_b64_fixed::<32>(&input.x25519_private)?;
    let ed_priv = decode_b64_fixed::<32>(&input.ed25519_private)?;
    // Always re-derive public keys from private keys to reject mismatched pairs.
    Ok(keys::IdentityKeyPair::from_private_bytes(*x_priv, *ed_priv))
}

fn serialize_identity_keypair(pair: &keys::IdentityKeyPair) -> Result<String, JsValue> {
    let out = IdentityKeyPairOutputJson {
        x25519_private: B64.encode(pair.x25519_private),
        x25519_public: B64.encode(pair.x25519_public),
        ed25519_private: B64.encode(pair.ed25519_private),
        ed25519_public: B64.encode(pair.ed25519_public),
    };
    serde_json::to_string(&out).map_err(|_| opaque_err("serialization error"))
}

#[derive(Deserialize)]
struct WrappedEpochKeyBundleJson {
    ephemeral_pub_key: String,
    nonce: String,
    wrapped_key: String,
    signature: String,
}

fn build_signed_payload_obj(
    nonce: &[u8; 12],
    ciphertext: &[u8],
    signature: &[u8; 64],
) -> Result<JsValue, JsValue> {
    let obj = Object::new();
    set_prop(&obj, "nonce", u8_array(nonce))?;
    set_prop(&obj, "ciphertext", u8_array(ciphertext))?;
    set_prop(&obj, "signature", u8_array(signature))?;
    Ok(obj.into())
}

#[wasm_bindgen]
pub fn derive_supabase_auth_password(username: &str, password: &str) -> Result<String, JsValue> {
    kdf::derive_supabase_auth_password(username, password).map_err(map_crypto_err)
}

#[wasm_bindgen]
pub fn derive_key_wrapping_key(password: &str, kdf_salt: &[u8]) -> Result<Uint8Array, JsValue> {
    let key = kdf::derive_key_wrapping_key(password, kdf_salt).map_err(map_crypto_err)?;
    Ok(Uint8Array::from(&key[..]))
}

#[wasm_bindgen]
pub fn generate_kdf_salt() -> Uint8Array {
    let salt = keys::generate_kdf_salt();
    Uint8Array::from(&salt[..])
}

#[wasm_bindgen]
pub fn generate_identity_keypair() -> Result<JsValue, JsValue> {
    let pair = keys::IdentityKeyPair::generate();
    let obj = Object::new();
    set_prop(&obj, "x25519_private", u8_array(&pair.x25519_private))?;
    set_prop(&obj, "x25519_public", u8_array(&pair.x25519_public))?;
    set_prop(&obj, "ed25519_private", u8_array(&pair.ed25519_private))?;
    set_prop(&obj, "ed25519_public", u8_array(&pair.ed25519_public))?;
    Ok(obj.into())
}

#[wasm_bindgen]
pub fn wrap_identity_keypair(keys_json: &str, wrapping_key: &[u8]) -> Result<Uint8Array, JsValue> {
    let pair = parse_identity_keypair(keys_json)?;
    let wk = to_fixed_secret::<32>(wrapping_key)?;
    let wrapped = keys::wrap_private_key_bundle(&pair, &wk).map_err(map_crypto_err)?;
    Ok(Uint8Array::from(&wrapped[..]))
}

#[wasm_bindgen]
pub fn unwrap_identity_keypair(wrapped: &[u8], wrapping_key: &[u8]) -> Result<String, JsValue> {
    let wk = to_fixed_secret::<32>(wrapping_key)?;
    let pair = keys::unwrap_private_key_bundle(wrapped, &wk).map_err(map_crypto_err)?;
    serialize_identity_keypair(&pair)
}

#[wasm_bindgen]
pub fn generate_recovery_key() -> Result<JsValue, JsValue> {
    let (raw_bytes, formatted) = kdf::generate_recovery_key();
    let obj = Object::new();
    set_prop(&obj, "raw_bytes", u8_array(&raw_bytes[..]))?;
    set_prop(&obj, "formatted", JsValue::from_str(&formatted))?;
    Ok(obj.into())
}

#[wasm_bindgen]
pub fn parse_recovery_key(input: &str) -> Result<Uint8Array, JsValue> {
    let raw = kdf::parse_recovery_key(input).map_err(map_crypto_err)?;
    Ok(Uint8Array::from(&raw[..]))
}

#[wasm_bindgen]
pub fn derive_recovery_auth_hash(
    username: &str,
    recovery_bytes: &[u8],
) -> Result<String, JsValue> {
    let rec = to_fixed_secret::<20>(recovery_bytes)?;
    let token = kdf::derive_recovery_auth_token(username, &rec).map_err(map_crypto_err)?;
    Ok((*token).clone())
}

#[wasm_bindgen]
pub fn derive_recovery_wrapping_key(
    recovery_bytes: &[u8],
    salt: &[u8],
) -> Result<Uint8Array, JsValue> {
    let rec = to_fixed_secret::<20>(recovery_bytes)?;
    let key = kdf::derive_recovery_wrapping_key(&rec, salt).map_err(map_crypto_err)?;
    Ok(Uint8Array::from(&key[..]))
}

#[wasm_bindgen]
pub fn wrap_identity_keypair_for_recovery(
    keys_json: &str,
    wrapping_key: &[u8],
) -> Result<Uint8Array, JsValue> {
    let pair = parse_identity_keypair(keys_json)?;
    let wk = to_fixed_secret::<32>(wrapping_key)?;
    let wrapped = keys::wrap_recovery_private_key_bundle(&pair, &wk).map_err(map_crypto_err)?;
    Ok(Uint8Array::from(&wrapped[..]))
}

#[wasm_bindgen]
pub fn unwrap_identity_keypair_from_recovery(
    wrapped: &[u8],
    wrapping_key: &[u8],
) -> Result<String, JsValue> {
    let wk = to_fixed_secret::<32>(wrapping_key)?;
    let pair = keys::unwrap_recovery_private_key_bundle(wrapped, &wk).map_err(map_crypto_err)?;
    serialize_identity_keypair(&pair)
}

#[wasm_bindgen]
pub fn generate_epoch_key() -> Uint8Array {
    let key = keys::generate_epoch_key();
    Uint8Array::from(&key[..])
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn wrap_epoch_key_for_member(
    conversation_id: &str,
    epoch: i32,
    epoch_key: &[u8],
    recipient_id: &str,
    recipient_x25519_pub: &[u8],
    distributor_id: &str,
    sender_ed25519_priv: &[u8],
) -> Result<JsValue, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let rec_uuid = parse_uuid(recipient_id)?;
    let dist_uuid = parse_uuid(distributor_id)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let rec_pub = to_fixed::<32>(recipient_x25519_pub)?;
    let dist_priv = to_fixed_secret::<32>(sender_ed25519_priv)?;

    let bundle = keys::wrap_epoch_key_for_recipient(
        conv_uuid,
        epoch,
        &ek,
        rec_uuid,
        &rec_pub,
        dist_uuid,
        &dist_priv,
    )
    .map_err(map_crypto_err)?;

    let obj = Object::new();
    set_prop(&obj, "ephemeral_pub_key", u8_array(&bundle.ephemeral_pub_key))?;
    set_prop(&obj, "nonce", u8_array(&bundle.nonce))?;
    set_prop(&obj, "wrapped_key", u8_array(&bundle.wrapped_key))?;
    set_prop(&obj, "signature", u8_array(&bundle.signature))?;
    Ok(obj.into())
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn unwrap_epoch_key_from_member(
    conversation_id: &str,
    epoch: i32,
    bundle_json: &str,
    recipient_id: &str,
    recipient_x25519_priv: &[u8],
    distributor_id: &str,
    sender_ed25519_pub: &[u8],
) -> Result<Uint8Array, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let rec_uuid = parse_uuid(recipient_id)?;
    let dist_uuid = parse_uuid(distributor_id)?;
    let rec_priv = to_fixed_secret::<32>(recipient_x25519_priv)?;
    let dist_pub = to_fixed::<32>(sender_ed25519_pub)?;

    let parsed: WrappedEpochKeyBundleJson =
        serde_json::from_str(bundle_json).map_err(|_| err_verification())?;
    let bundle = keys::WrappedEpochKeyBundle {
        ephemeral_pub_key: *decode_b64_fixed::<32>(&parsed.ephemeral_pub_key)
            .map_err(|_| err_verification())?,
        nonce: *decode_b64_fixed::<12>(&parsed.nonce).map_err(|_| err_verification())?,
        wrapped_key: *decode_b64_fixed::<48>(&parsed.wrapped_key)
            .map_err(|_| err_verification())?,
        signature: *decode_b64_fixed::<64>(&parsed.signature).map_err(|_| err_verification())?,
    };

    let epoch_key = keys::unwrap_epoch_key_for_recipient(
        conv_uuid,
        epoch,
        rec_uuid,
        &rec_priv,
        dist_uuid,
        &dist_pub,
        &bundle,
    )
    .map_err(map_crypto_err)?;

    Ok(Uint8Array::from(&epoch_key[..]))
}

#[wasm_bindgen]
pub fn encrypt_and_sign_message(
    conversation_id: &str,
    message_id: &str,
    epoch: i32,
    envelope_json: &str,
    epoch_key: &[u8],
    sender_ed25519_priv: &[u8],
) -> Result<JsValue, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let msg_uuid = parse_uuid(message_id)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let ed_priv = to_fixed_secret::<32>(sender_ed25519_priv)?;
    let envelope: EncryptedMessageEnvelope =
        serde_json::from_str(envelope_json).map_err(|_| opaque_err("serialization error"))?;

    let payload = aead::encrypt_and_sign_message(
        conv_uuid,
        msg_uuid,
        epoch,
        &ek,
        &ed_priv,
        &envelope,
    )
    .map_err(map_crypto_err)?;

    build_signed_payload_obj(&payload.nonce, &payload.ciphertext, &payload.signature)
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn verify_and_decrypt_message(
    conversation_id: &str,
    message_id: &str,
    epoch: i32,
    nonce: &[u8],
    ciphertext: &[u8],
    signature: &[u8],
    epoch_key: &[u8],
    sender_ed25519_pub: &[u8],
) -> Result<String, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let msg_uuid = parse_uuid(message_id)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let ed_pub = to_fixed::<32>(sender_ed25519_pub)?;

    let envelope = aead::verify_and_decrypt_message(
        conv_uuid,
        msg_uuid,
        epoch,
        &ek,
        &ed_pub,
        nonce,
        ciphertext,
        signature,
    )
    .map_err(|_| err_verification())?;

    // Reject self-referential replies fail-closed (Constitution / AGENTS invariant).
    if envelope.reply_to_message_id == Some(msg_uuid) {
        return Err(err_verification());
    }

    serde_json::to_string(&envelope).map_err(|_| opaque_err("serialization error"))
}

#[wasm_bindgen]
pub fn encrypt_media_attachment(
    conversation_id: &str,
    message_id: &str,
    epoch: i32,
    plaintext: &[u8],
    epoch_key: &[u8],
) -> Result<JsValue, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let msg_uuid = parse_uuid(message_id)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;

    let payload = aead::encrypt_media_attachment(conv_uuid, msg_uuid, epoch, &ek, plaintext)
        .map_err(map_crypto_err)?;

    let obj = Object::new();
    set_prop(&obj, "media_nonce", u8_array(&payload.media_nonce))?;
    set_prop(
        &obj,
        "media_nonce_b64",
        JsValue::from_str(&B64.encode(payload.media_nonce)),
    )?;
    set_prop(&obj, "ciphertext", u8_array(&payload.ciphertext))?;
    set_prop(&obj, "media_sha256", u8_array(&payload.media_sha256))?;
    set_prop(
        &obj,
        "media_sha256_b64",
        JsValue::from_str(&B64.encode(payload.media_sha256)),
    )?;
    set_prop(
        &obj,
        "media_sha256_hex",
        JsValue::from_str(&hex::encode(payload.media_sha256)),
    )?;
    Ok(obj.into())
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn decrypt_media_attachment(
    conversation_id: &str,
    message_id: &str,
    epoch: i32,
    media_nonce_b64: &str,
    expected_sha256_hex: &str,
    ciphertext: &[u8],
    epoch_key: &[u8],
) -> Result<Uint8Array, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let msg_uuid = parse_uuid(message_id)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let expected_sha = hex::decode(expected_sha256_hex).map_err(|_| err_verification())?;
    if expected_sha.len() != 32 {
        return Err(err_verification());
    }
    let plain_len = ciphertext.len().checked_sub(16).ok_or_else(err_verification)?;

    let meta = AttachmentMetadata {
        mime_type: "application/octet-stream".to_string(),
        file_name: String::new(),
        size_bytes: plain_len as u64,
        media_nonce: media_nonce_b64.to_string(),
        media_sha256: B64.encode(&expected_sha),
        is_spoiler: false,
        width: None,
        height: None,
    };

    let plain = aead::decrypt_media_attachment(conv_uuid, msg_uuid, epoch, &ek, &meta, ciphertext)
        .map_err(|_| err_verification())?;
    Ok(Uint8Array::from(&plain[..]))
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn encrypt_and_sign_reaction(
    conversation_id: &str,
    message_id: &str,
    user_id: &str,
    epoch: i32,
    envelope_json: &str,
    epoch_key: &[u8],
    sender_ed25519_priv: &[u8],
) -> Result<JsValue, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let msg_uuid = parse_uuid(message_id)?;
    let user_uuid = parse_uuid(user_id)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let ed_priv = to_fixed_secret::<32>(sender_ed25519_priv)?;
    let envelope: EncryptedReactionEnvelope =
        serde_json::from_str(envelope_json).map_err(|_| opaque_err("serialization error"))?;

    let payload = aead::encrypt_and_sign_reaction(
        conv_uuid,
        msg_uuid,
        user_uuid,
        epoch,
        &ek,
        &ed_priv,
        &envelope,
    )
    .map_err(map_crypto_err)?;

    build_signed_payload_obj(&payload.nonce, &payload.ciphertext, &payload.signature)
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn verify_and_decrypt_reaction(
    conversation_id: &str,
    message_id: &str,
    user_id: &str,
    epoch: i32,
    nonce: &[u8],
    ciphertext: &[u8],
    signature: &[u8],
    epoch_key: &[u8],
    sender_ed25519_pub: &[u8],
) -> Result<String, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let msg_uuid = parse_uuid(message_id)?;
    let user_uuid = parse_uuid(user_id)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let ed_pub = to_fixed::<32>(sender_ed25519_pub)?;

    let envelope = aead::verify_and_decrypt_reaction(
        conv_uuid,
        msg_uuid,
        user_uuid,
        epoch,
        &ek,
        &ed_pub,
        nonce,
        ciphertext,
        signature,
    )
    .map_err(|_| err_verification())?;

    serde_json::to_string(&envelope).map_err(|_| opaque_err("serialization error"))
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn encrypt_and_sign_poll_vote(
    conversation_id: &str,
    message_id: &str,
    user_id: &str,
    epoch: i32,
    envelope_json: &str,
    option_count: usize,
    allow_multiple: bool,
    epoch_key: &[u8],
    sender_ed25519_priv: &[u8],
) -> Result<JsValue, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let msg_uuid = parse_uuid(message_id)?;
    let user_uuid = parse_uuid(user_id)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let ed_priv = to_fixed_secret::<32>(sender_ed25519_priv)?;
    let envelope: EncryptedPollVoteEnvelope =
        serde_json::from_str(envelope_json).map_err(|_| opaque_err("serialization error"))?;

    let payload = aead::encrypt_and_sign_poll_vote(
        conv_uuid,
        msg_uuid,
        user_uuid,
        epoch,
        &ek,
        &ed_priv,
        &envelope,
        option_count,
        allow_multiple,
    )
    .map_err(map_crypto_err)?;

    build_signed_payload_obj(&payload.nonce, &payload.ciphertext, &payload.signature)
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn verify_and_decrypt_poll_vote(
    conversation_id: &str,
    message_id: &str,
    user_id: &str,
    epoch: i32,
    nonce: &[u8],
    ciphertext: &[u8],
    signature: &[u8],
    option_count: usize,
    allow_multiple: bool,
    epoch_key: &[u8],
    sender_ed25519_pub: &[u8],
) -> Result<String, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let msg_uuid = parse_uuid(message_id)?;
    let user_uuid = parse_uuid(user_id)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let ed_pub = to_fixed::<32>(sender_ed25519_pub)?;

    let envelope = aead::verify_and_decrypt_poll_vote(
        conv_uuid,
        msg_uuid,
        user_uuid,
        epoch,
        &ek,
        &ed_pub,
        nonce,
        ciphertext,
        signature,
        option_count,
        allow_multiple,
    )
    .map_err(|_| err_verification())?;

    serde_json::to_string(&envelope).map_err(|_| opaque_err("serialization error"))
}

#[wasm_bindgen]
pub fn encrypt_and_sign_group_topic(
    conversation_id: &str,
    updated_by: &str,
    epoch: i32,
    topic: &str,
    epoch_key: &[u8],
    sender_ed25519_priv: &[u8],
) -> Result<JsValue, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let updated_uuid = parse_uuid(updated_by)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let ed_priv = to_fixed_secret::<32>(sender_ed25519_priv)?;

    let payload = aead::encrypt_and_sign_group_topic(
        conv_uuid,
        updated_uuid,
        epoch,
        &ek,
        &ed_priv,
        topic,
    )
    .map_err(map_crypto_err)?;

    build_signed_payload_obj(&payload.nonce, &payload.ciphertext, &payload.signature)
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn verify_and_decrypt_group_topic(
    conversation_id: &str,
    updated_by: &str,
    epoch: i32,
    nonce: &[u8],
    ciphertext: &[u8],
    signature: &[u8],
    epoch_key: &[u8],
    sender_ed25519_pub: &[u8],
) -> Result<String, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let updated_uuid = parse_uuid(updated_by)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let ed_pub = to_fixed::<32>(sender_ed25519_pub)?;

    let envelope = aead::verify_and_decrypt_group_topic(
        conv_uuid,
        updated_uuid,
        epoch,
        &ek,
        &ed_pub,
        nonce,
        ciphertext,
        signature,
    )
    .map_err(|_| err_verification())?;

    serde_json::to_string(&envelope).map_err(|_| opaque_err("serialization error"))
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn encrypt_and_sign_chat_background(
    conversation_id: &str,
    bg_id: &str,
    updated_by: &str,
    epoch: i32,
    mime_type: &str,
    plaintext: &[u8],
    epoch_key: &[u8],
    sender_ed25519_priv: &[u8],
) -> Result<JsValue, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let bg_uuid = parse_uuid(bg_id)?;
    let updated_uuid = parse_uuid(updated_by)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let ed_priv = to_fixed_secret::<32>(sender_ed25519_priv)?;

    let payload = aead::encrypt_and_sign_chat_background(
        conv_uuid,
        bg_uuid,
        updated_uuid,
        epoch,
        &ek,
        &ed_priv,
        mime_type,
        plaintext,
    )
    .map_err(map_crypto_err)?;

    let obj = Object::new();
    set_prop(&obj, "meta_nonce", u8_array(&payload.meta_nonce))?;
    set_prop(&obj, "meta_ciphertext", u8_array(&payload.meta_ciphertext))?;
    set_prop(&obj, "meta_signature", u8_array(&payload.meta_signature))?;
    set_prop(&obj, "media_ciphertext", u8_array(&payload.media_ciphertext))?;
    Ok(obj.into())
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn verify_and_decrypt_chat_background(
    conversation_id: &str,
    bg_id: &str,
    updated_by: &str,
    epoch: i32,
    meta_nonce: &[u8],
    meta_ciphertext: &[u8],
    meta_signature: &[u8],
    media_ciphertext: &[u8],
    epoch_key: &[u8],
    sender_ed25519_pub: &[u8],
) -> Result<JsValue, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let bg_uuid = parse_uuid(bg_id)?;
    let updated_uuid = parse_uuid(updated_by)?;
    let ek = to_fixed_secret::<32>(epoch_key)?;
    let ed_pub = to_fixed::<32>(sender_ed25519_pub)?;

    let meta = aead::verify_and_decrypt_chat_background_meta(
        conv_uuid,
        bg_uuid,
        updated_uuid,
        epoch,
        &ek,
        &ed_pub,
        meta_nonce,
        meta_ciphertext,
        meta_signature,
    )
    .map_err(|_| err_verification())?;

    let media_bytes = aead::decrypt_chat_background_media(
        conv_uuid,
        bg_uuid,
        epoch,
        &ek,
        &meta,
        media_ciphertext,
    )
    .map_err(|_| err_verification())?;

    let meta_json =
        serde_json::to_string(&meta).map_err(|_| opaque_err("serialization error"))?;
    let obj = Object::new();
    set_prop(&obj, "meta_json", JsValue::from_str(&meta_json))?;
    set_prop(&obj, "media_bytes", u8_array(&media_bytes[..]))?;
    Ok(obj.into())
}

#[wasm_bindgen]
pub fn encrypt_and_sign_user_state(
    user_id: &str,
    version: u64,
    state_json: &str,
    keys_json: &str,
) -> Result<JsValue, JsValue> {
    let user_uuid = parse_uuid(user_id)?;
    let pair = parse_identity_keypair(keys_json)?;
    let state: SyncedUserStateV1 =
        serde_json::from_str(state_json).map_err(|_| opaque_err("serialization error"))?;

    let envelope = user_state::encrypt_and_sign_user_state(user_uuid, version, &state, &pair)
        .map_err(map_crypto_err)?;

    build_signed_payload_obj(&envelope.nonce, &envelope.ciphertext, &envelope.signature)
}

#[wasm_bindgen]
pub fn verify_and_decrypt_user_state(
    user_id: &str,
    version: u64,
    nonce: &[u8],
    ciphertext: &[u8],
    signature: &[u8],
    keys_json: &str,
) -> Result<String, JsValue> {
    let user_uuid = parse_uuid(user_id)?;
    let pair = parse_identity_keypair(keys_json)?;
    let nonce_arr = to_fixed::<12>(nonce).map_err(|_| err_verification())?;
    let sig_arr = to_fixed::<64>(signature).map_err(|_| err_verification())?;

    let envelope = EncryptedUserStateEnvelope {
        nonce: nonce_arr,
        ciphertext: ciphertext.to_vec(),
        signature: sig_arr,
    };

    let state = user_state::verify_and_decrypt_user_state(user_uuid, version, &envelope, &pair)
        .map_err(map_crypto_err)?;

    serde_json::to_string(&state).map_err(|_| opaque_err("serialization error"))
}

#[wasm_bindgen]
pub fn merge_synced_user_state(local_json: &str, remote_json: &str) -> Result<String, JsValue> {
    let local: SyncedUserStateV1 =
        serde_json::from_str(local_json).map_err(|_| opaque_err("serialization error"))?;
    let remote: SyncedUserStateV1 =
        serde_json::from_str(remote_json).map_err(|_| opaque_err("serialization error"))?;
    let merged = user_state::merge_synced_user_state(&local, &remote);
    serde_json::to_string(&merged).map_err(|_| opaque_err("serialization error"))
}

#[wasm_bindgen]
pub fn sign_poll_close(
    conversation_id: &str,
    message_id: &str,
    closed_by: &str,
    epoch: i32,
    sender_ed25519_priv: &[u8],
) -> Result<Uint8Array, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let msg_uuid = parse_uuid(message_id)?;
    let closed_by_uuid = parse_uuid(closed_by)?;
    let ed_priv = to_fixed_secret::<32>(sender_ed25519_priv)?;
    let sig = aead::sign_poll_close(conv_uuid, msg_uuid, closed_by_uuid, epoch, &ed_priv);
    Ok(Uint8Array::from(&sig[..]))
}

#[wasm_bindgen]
pub fn verify_poll_close(
    conversation_id: &str,
    message_id: &str,
    closed_by: &str,
    epoch: i32,
    sender_ed25519_pub: &[u8],
    signature: &[u8],
) -> Result<bool, JsValue> {
    let conv_uuid = parse_uuid(conversation_id)?;
    let msg_uuid = parse_uuid(message_id)?;
    let closed_by_uuid = parse_uuid(closed_by)?;
    let ed_pub = to_fixed::<32>(sender_ed25519_pub)?;
    if signature.len() != 64 {
        return Ok(false);
    }
    Ok(aead::verify_poll_close(
        conv_uuid,
        msg_uuid,
        closed_by_uuid,
        epoch,
        &ed_pub,
        signature,
    ))
}

#[wasm_bindgen]
pub fn compute_identity_fingerprint(
    x25519_pub: &[u8],
    ed25519_pub: &[u8],
) -> Result<String, JsValue> {
    let x_pub = to_fixed::<32>(x25519_pub)?;
    let ed_pub = to_fixed::<32>(ed25519_pub)?;
    Ok(keys::compute_identity_fingerprint(&x_pub, &ed_pub))
}
