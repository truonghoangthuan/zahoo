use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::Deserialize;
use uuid::Uuid;
use zahoo_crypto::{
    aead::{
        decrypt_chat_background_media, decrypt_media_attachment, verify_and_decrypt_chat_background_meta,
        verify_and_decrypt_group_topic, verify_and_decrypt_message, verify_and_decrypt_poll_vote,
        verify_and_decrypt_reaction, EncryptedMessageEnvelope, EncryptedPollVoteEnvelope,
        EncryptedReactionEnvelope,
    },
    kdf::{
        derive_key_wrapping_key, derive_recovery_auth_token, derive_recovery_wrapping_key,
        derive_supabase_auth_password,
    },
    keys::{
        compute_channel_fingerprint, compute_identity_fingerprint, unwrap_epoch_key_for_recipient,
        unwrap_private_key_bundle, unwrap_recovery_private_key_bundle, IdentityKeyPair,
        WrappedEpochKeyBundle,
    },
    user_state::{
        derive_user_state_sync_key, merge_synced_user_state, verify_and_decrypt_user_state,
        EncryptedUserStateEnvelope, SyncedUserStateV1,
    },
};

#[derive(Deserialize)]
struct GoldenKeyPair {
    x25519_private: String,
    x25519_public: String,
    ed25519_private: String,
    ed25519_public: String,
}

impl GoldenKeyPair {
    fn to_identity(&self) -> IdentityKeyPair {
        let x_priv: [u8; 32] = B64.decode(&self.x25519_private).unwrap().try_into().unwrap();
        let ed_priv: [u8; 32] = B64.decode(&self.ed25519_private).unwrap().try_into().unwrap();
        let pair = IdentityKeyPair::from_private_bytes(x_priv, ed_priv);
        assert_eq!(B64.encode(pair.x25519_public), self.x25519_public);
        assert_eq!(B64.encode(pair.ed25519_public), self.ed25519_public);
        pair
    }
}

#[derive(Deserialize)]
struct GoldenVectors {
    inputs: GoldenInputs,
    expected: GoldenExpected,
    envelopes: GoldenEnvelopes,
}

#[derive(Deserialize)]
struct GoldenInputs {
    username: String,
    password: String,
    kdf_salt_hex: String,
    recovery_bytes_hex: String,
    recovery_salt_hex: String,
    sender_keys: GoldenKeyPair,
    recipient_keys: GoldenKeyPair,
    epoch_key_b64: String,
    conversation_id: String,
    message_id: String,
    attachment_message_id: String,
    user_id: String,
    recipient_id: String,
    bg_id: String,
    epoch: i32,
    user_state_version: u64,
}

#[derive(Deserialize)]
struct GoldenExpected {
    auth_password_hex: String,
    wrapping_key_hex: String,
    recovery_auth_token_hex: String,
    recovery_wrapping_key_hex: String,
    identity_fingerprint: String,
    channel_fingerprint: String,
    user_state_sync_key_hex: String,
}

#[derive(Deserialize)]
struct SignedEnvelope {
    envelope_json: String,
    nonce_b64: String,
    ciphertext_b64: String,
    signature_b64: String,
}

#[derive(Deserialize)]
struct PollVoteVector {
    option_count: usize,
    allow_multiple: bool,
    envelope_json: String,
    nonce_b64: String,
    ciphertext_b64: String,
    signature_b64: String,
}

#[derive(Deserialize)]
struct TopicVector {
    topic: String,
    nonce_b64: String,
    ciphertext_b64: String,
    signature_b64: String,
}

#[derive(Deserialize)]
struct EpochBundleVector {
    ephemeral_pub_key: String,
    nonce: String,
    wrapped_key: String,
    signature: String,
}

#[derive(Deserialize)]
struct MediaVector {
    plaintext_b64: String,
    media_nonce_b64: String,
    ciphertext_b64: String,
    media_sha256_b64: String,
    media_sha256_hex: String,
}

#[derive(Deserialize)]
struct ChatBackgroundVector {
    mime_type: String,
    plaintext_b64: String,
    meta_nonce_b64: String,
    meta_ciphertext_b64: String,
    meta_signature_b64: String,
    media_ciphertext_b64: String,
}

#[derive(Deserialize)]
struct UserStateVector {
    state_json: String,
    nonce_b64: String,
    ciphertext_b64: String,
    signature_b64: String,
}

#[derive(Deserialize)]
struct UserStateMergeVector {
    local_json: String,
    remote_json: String,
    merged_json: String,
}

#[derive(Deserialize)]
struct GoldenEnvelopes {
    wrapped_private_key_bundle_b64: String,
    wrapped_recovery_key_bundle_b64: String,
    epoch_key_bundle: EpochBundleVector,
    message: SignedEnvelope,
    media_attachment: MediaVector,
    quicktime_message: SignedEnvelope,
    reaction: SignedEnvelope,
    poll_vote: PollVoteVector,
    group_topic: TopicVector,
    chat_background: ChatBackgroundVector,
    user_state: UserStateVector,
    user_state_merge: UserStateMergeVector,
}

fn load_vectors() -> GoldenVectors {
    let raw = include_str!("fixtures/golden_vectors.json");
    serde_json::from_str(raw).expect("golden_vectors.json should deserialize")
}

#[test]
fn golden_kdf_and_fingerprints_match_native_rust() {
    let v = load_vectors();
    let salt = hex::decode(&v.inputs.kdf_salt_hex).unwrap();
    let rec_bytes: [u8; 20] = hex::decode(&v.inputs.recovery_bytes_hex)
        .unwrap()
        .try_into()
        .unwrap();
    let rec_salt = hex::decode(&v.inputs.recovery_salt_hex).unwrap();
    let sender = v.inputs.sender_keys.to_identity();
    let epoch_key: [u8; 32] = B64.decode(&v.inputs.epoch_key_b64).unwrap().try_into().unwrap();
    let conv_id = Uuid::parse_str(&v.inputs.conversation_id).unwrap();

    assert_eq!(
        derive_supabase_auth_password(&v.inputs.username, &v.inputs.password).unwrap(),
        v.expected.auth_password_hex
    );
    assert_eq!(
        hex::encode(&*derive_key_wrapping_key(&v.inputs.password, &salt).unwrap()),
        v.expected.wrapping_key_hex
    );
    assert_eq!(
        &*derive_recovery_auth_token(&v.inputs.username, &rec_bytes).unwrap(),
        &v.expected.recovery_auth_token_hex
    );
    assert_eq!(
        hex::encode(&*derive_recovery_wrapping_key(&rec_bytes, &rec_salt).unwrap()),
        v.expected.recovery_wrapping_key_hex
    );
    assert_eq!(
        compute_identity_fingerprint(&sender.x25519_public, &sender.ed25519_public),
        v.expected.identity_fingerprint
    );
    assert_eq!(
        compute_channel_fingerprint(conv_id, v.inputs.epoch, &epoch_key),
        v.expected.channel_fingerprint
    );
    assert_eq!(
        hex::encode(&*derive_user_state_sync_key(&sender.x25519_private, &sender.ed25519_private).unwrap()),
        v.expected.user_state_sync_key_hex
    );
}

#[test]
fn golden_envelopes_verify_and_decrypt_in_native_rust() {
    let v = load_vectors();
    let sender = v.inputs.sender_keys.to_identity();
    let recipient = v.inputs.recipient_keys.to_identity();
    let wrapping_key: [u8; 32] = hex::decode(&v.expected.wrapping_key_hex)
        .unwrap()
        .try_into()
        .unwrap();
    let rec_wrapping_key: [u8; 32] = hex::decode(&v.expected.recovery_wrapping_key_hex)
        .unwrap()
        .try_into()
        .unwrap();
    let epoch_key: [u8; 32] = B64.decode(&v.inputs.epoch_key_b64).unwrap().try_into().unwrap();

    let conv_id = Uuid::parse_str(&v.inputs.conversation_id).unwrap();
    let msg_id = Uuid::parse_str(&v.inputs.message_id).unwrap();
    let att_msg_id = Uuid::parse_str(&v.inputs.attachment_message_id).unwrap();
    let user_id = Uuid::parse_str(&v.inputs.user_id).unwrap();
    let recipient_id = Uuid::parse_str(&v.inputs.recipient_id).unwrap();
    let bg_id = Uuid::parse_str(&v.inputs.bg_id).unwrap();

    // Key bundles
    let wrapped_priv = B64.decode(&v.envelopes.wrapped_private_key_bundle_b64).unwrap();
    let unwrapped_priv = unwrap_private_key_bundle(&wrapped_priv, &wrapping_key).unwrap();
    assert_eq!(unwrapped_priv.x25519_private, sender.x25519_private);
    assert_eq!(unwrapped_priv.ed25519_private, sender.ed25519_private);

    let wrapped_rec = B64.decode(&v.envelopes.wrapped_recovery_key_bundle_b64).unwrap();
    let unwrapped_rec = unwrap_recovery_private_key_bundle(&wrapped_rec, &rec_wrapping_key).unwrap();
    assert_eq!(unwrapped_rec.x25519_private, sender.x25519_private);
    assert_eq!(unwrapped_rec.ed25519_private, sender.ed25519_private);

    // Epoch key bundle
    let bundle = WrappedEpochKeyBundle {
        ephemeral_pub_key: B64.decode(&v.envelopes.epoch_key_bundle.ephemeral_pub_key).unwrap().try_into().unwrap(),
        nonce: B64.decode(&v.envelopes.epoch_key_bundle.nonce).unwrap().try_into().unwrap(),
        wrapped_key: B64.decode(&v.envelopes.epoch_key_bundle.wrapped_key).unwrap().try_into().unwrap(),
        signature: B64.decode(&v.envelopes.epoch_key_bundle.signature).unwrap().try_into().unwrap(),
    };
    let unwrapped_epoch = unwrap_epoch_key_for_recipient(
        conv_id,
        v.inputs.epoch,
        recipient_id,
        &recipient.x25519_private,
        user_id,
        &sender.ed25519_public,
        &bundle,
    )
    .unwrap();
    assert_eq!(*unwrapped_epoch, epoch_key);

    // Message
    let msg_env = verify_and_decrypt_message(
        conv_id,
        msg_id,
        v.inputs.epoch,
        &epoch_key,
        &sender.ed25519_public,
        &B64.decode(&v.envelopes.message.nonce_b64).unwrap(),
        &B64.decode(&v.envelopes.message.ciphertext_b64).unwrap(),
        &B64.decode(&v.envelopes.message.signature_b64).unwrap(),
    )
    .unwrap();
    let expected_msg: EncryptedMessageEnvelope =
        serde_json::from_str(&v.envelopes.message.envelope_json).unwrap();
    assert_eq!(msg_env, expected_msg);

    // Quicktime attachment message + media bytes
    let qt_env = verify_and_decrypt_message(
        conv_id,
        att_msg_id,
        v.inputs.epoch,
        &epoch_key,
        &sender.ed25519_public,
        &B64.decode(&v.envelopes.quicktime_message.nonce_b64).unwrap(),
        &B64.decode(&v.envelopes.quicktime_message.ciphertext_b64).unwrap(),
        &B64.decode(&v.envelopes.quicktime_message.signature_b64).unwrap(),
    )
    .unwrap();
    let expected_qt: EncryptedMessageEnvelope =
        serde_json::from_str(&v.envelopes.quicktime_message.envelope_json).unwrap();
    assert_eq!(qt_env, expected_qt);

    let att_meta = qt_env.attachment.unwrap();
    assert_eq!(att_meta.media_nonce, v.envelopes.media_attachment.media_nonce_b64);
    assert_eq!(att_meta.media_sha256, v.envelopes.media_attachment.media_sha256_b64);
    assert_eq!(
        hex::encode(B64.decode(&att_meta.media_sha256).unwrap()),
        v.envelopes.media_attachment.media_sha256_hex
    );
    let media_plain = decrypt_media_attachment(
        conv_id,
        att_msg_id,
        v.inputs.epoch,
        &epoch_key,
        &att_meta,
        &B64.decode(&v.envelopes.media_attachment.ciphertext_b64).unwrap(),
    )
    .unwrap();
    assert_eq!(
        &*media_plain,
        &B64.decode(&v.envelopes.media_attachment.plaintext_b64).unwrap()
    );

    // Reaction
    let reaction_env = verify_and_decrypt_reaction(
        conv_id,
        msg_id,
        user_id,
        v.inputs.epoch,
        &epoch_key,
        &sender.ed25519_public,
        &B64.decode(&v.envelopes.reaction.nonce_b64).unwrap(),
        &B64.decode(&v.envelopes.reaction.ciphertext_b64).unwrap(),
        &B64.decode(&v.envelopes.reaction.signature_b64).unwrap(),
    )
    .unwrap();
    let expected_reaction: EncryptedReactionEnvelope =
        serde_json::from_str(&v.envelopes.reaction.envelope_json).unwrap();
    assert_eq!(reaction_env, expected_reaction);

    // Poll vote
    let vote_env = verify_and_decrypt_poll_vote(
        conv_id,
        msg_id,
        user_id,
        v.inputs.epoch,
        &epoch_key,
        &sender.ed25519_public,
        &B64.decode(&v.envelopes.poll_vote.nonce_b64).unwrap(),
        &B64.decode(&v.envelopes.poll_vote.ciphertext_b64).unwrap(),
        &B64.decode(&v.envelopes.poll_vote.signature_b64).unwrap(),
        v.envelopes.poll_vote.option_count,
        v.envelopes.poll_vote.allow_multiple,
    )
    .unwrap();
    let expected_vote: EncryptedPollVoteEnvelope =
        serde_json::from_str(&v.envelopes.poll_vote.envelope_json).unwrap();
    assert_eq!(vote_env, expected_vote);

    // Group topic
    let topic_env = verify_and_decrypt_group_topic(
        conv_id,
        user_id,
        v.inputs.epoch,
        &epoch_key,
        &sender.ed25519_public,
        &B64.decode(&v.envelopes.group_topic.nonce_b64).unwrap(),
        &B64.decode(&v.envelopes.group_topic.ciphertext_b64).unwrap(),
        &B64.decode(&v.envelopes.group_topic.signature_b64).unwrap(),
    )
    .unwrap();
    assert_eq!(topic_env.topic, v.envelopes.group_topic.topic);

    // Chat background
    let bg_meta = verify_and_decrypt_chat_background_meta(
        conv_id,
        bg_id,
        user_id,
        v.inputs.epoch,
        &epoch_key,
        &sender.ed25519_public,
        &B64.decode(&v.envelopes.chat_background.meta_nonce_b64).unwrap(),
        &B64.decode(&v.envelopes.chat_background.meta_ciphertext_b64).unwrap(),
        &B64.decode(&v.envelopes.chat_background.meta_signature_b64).unwrap(),
    )
    .unwrap();
    assert_eq!(bg_meta.mime_type, v.envelopes.chat_background.mime_type);
    let bg_plain = decrypt_chat_background_media(
        conv_id,
        bg_id,
        v.inputs.epoch,
        &epoch_key,
        &bg_meta,
        &B64.decode(&v.envelopes.chat_background.media_ciphertext_b64).unwrap(),
    )
    .unwrap();
    assert_eq!(
        &*bg_plain,
        &B64.decode(&v.envelopes.chat_background.plaintext_b64).unwrap()
    );

    // User state envelope + LWW merge
    let us_env = EncryptedUserStateEnvelope {
        nonce: B64.decode(&v.envelopes.user_state.nonce_b64).unwrap().try_into().unwrap(),
        ciphertext: B64.decode(&v.envelopes.user_state.ciphertext_b64).unwrap(),
        signature: B64.decode(&v.envelopes.user_state.signature_b64).unwrap().try_into().unwrap(),
    };
    let decrypted_state = verify_and_decrypt_user_state(
        user_id,
        v.inputs.user_state_version,
        &us_env,
        &sender,
    )
    .unwrap();
    let expected_state: SyncedUserStateV1 =
        serde_json::from_str(&v.envelopes.user_state.state_json).unwrap();
    assert_eq!(decrypted_state, expected_state);

    let local: SyncedUserStateV1 =
        serde_json::from_str(&v.envelopes.user_state_merge.local_json).unwrap();
    let remote: SyncedUserStateV1 =
        serde_json::from_str(&v.envelopes.user_state_merge.remote_json).unwrap();
    let expected_merged: SyncedUserStateV1 =
        serde_json::from_str(&v.envelopes.user_state_merge.merged_json).unwrap();
    assert_eq!(merge_synced_user_state(&local, &remote), expected_merged);
}
