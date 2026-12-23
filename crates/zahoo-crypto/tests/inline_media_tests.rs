use base64::{engine::general_purpose::STANDARD as B64, Engine};
use uuid::Uuid;
use zahoo_crypto::aead::{
    encrypt_and_sign_message, is_inline_media_mime, verify_and_decrypt_message,
    AttachmentMetadata, DecryptionStatus, EncryptedMessageEnvelope,
};
use zahoo_crypto::keys::{generate_epoch_key, IdentityKeyPair};

fn make_envelope(
    mime_type: &str,
    file_name: &str,
    width: Option<u32>,
    height: Option<u32>,
    is_spoiler: bool,
) -> EncryptedMessageEnvelope {
    EncryptedMessageEnvelope {
        text: None,
        attachment: Some(AttachmentMetadata {
            mime_type: mime_type.to_string(),
            file_name: file_name.to_string(),
            size_bytes: 1234,
            media_nonce: B64.encode([7u8; 12]),
            media_sha256: B64.encode([9u8; 32]),
            is_spoiler,
            width,
            height,
        }),
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: None,
        expires_at: None,
        system_notice: None,
    }
}

fn roundtrip(envelope: &EncryptedMessageEnvelope) -> Result<EncryptedMessageEnvelope, DecryptionStatus> {
    let conversation_id = Uuid::new_v4();
    let message_id = Uuid::new_v4();
    let epoch = 1;
    let epoch_key = generate_epoch_key();
    let sender = IdentityKeyPair::generate();

    let payload = encrypt_and_sign_message(
        conversation_id,
        message_id,
        epoch,
        &epoch_key,
        &sender.ed25519_private,
        envelope,
    )
    .expect("encrypt_and_sign_message should succeed");

    verify_and_decrypt_message(
        conversation_id,
        message_id,
        epoch,
        &epoch_key,
        &sender.ed25519_public,
        &payload.nonce,
        &payload.ciphertext,
        &payload.signature,
    )
}

#[test]
fn video_quicktime_is_allowed_inline_media_mime() {
    assert!(is_inline_media_mime("image/png"));
    assert!(is_inline_media_mime("image/jpeg"));
    assert!(is_inline_media_mime("image/webp"));
    assert!(is_inline_media_mime("image/gif"));
    assert!(is_inline_media_mime("video/mp4"));
    assert!(is_inline_media_mime("video/webm"));
    assert!(is_inline_media_mime("video/quicktime"));
}

#[test]
fn video_quicktime_roundtrip_with_dimensions_and_spoiler_succeeds() {
    let env = make_envelope("video/quicktime", "clip.mov", Some(1080), Some(1920), true);
    let decrypted = roundtrip(&env).expect("video/quicktime envelope should verify");
    assert_eq!(decrypted, env);
}

#[test]
fn video_quicktime_rejects_invalid_dimensions() {
    let zero_width = make_envelope("video/quicktime", "clip.mov", Some(0), Some(1080), false);
    assert_eq!(
        roundtrip(&zero_width),
        Err(DecryptionStatus::VerificationFailed)
    );

    let missing_height = make_envelope("video/quicktime", "clip.mov", Some(1080), None, false);
    assert_eq!(
        roundtrip(&missing_height),
        Err(DecryptionStatus::VerificationFailed)
    );
}

#[test]
fn disallowed_mimes_reject_spoiler_and_dimensions() {
    for (mime, file_name) in [
        ("video/x-msvideo", "clip.avi"),
        ("image/heic", "photo.heic"),
        ("application/pdf", "doc.pdf"),
    ] {
        assert!(!is_inline_media_mime(mime), "{mime} must not be inline media");

        let with_spoiler = make_envelope(mime, file_name, None, None, true);
        assert_eq!(
            roundtrip(&with_spoiler),
            Err(DecryptionStatus::VerificationFailed),
            "{mime} with is_spoiler=true must fail closed"
        );

        let with_dims = make_envelope(mime, file_name, Some(640), Some(480), false);
        assert_eq!(
            roundtrip(&with_dims),
            Err(DecryptionStatus::VerificationFailed),
            "{mime} with dimensions must fail closed"
        );
    }
}
