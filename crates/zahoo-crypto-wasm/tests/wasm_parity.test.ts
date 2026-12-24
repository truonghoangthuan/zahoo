import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as wasm from "../pkg-node/zahoo_crypto_wasm.js";

function fromBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function fromHex(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, "hex"));
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

const fixturesPath = resolve(
  __dirname,
  "../../zahoo-crypto/tests/fixtures/golden_vectors.json"
);
const vectors = JSON.parse(readFileSync(fixturesPath, "utf8"));

describe("zahoo-crypto-wasm cross-target parity", () => {
  it("matches native Rust KDF and fingerprint golden vectors byte-for-byte", () => {
    const { inputs, expected } = vectors;
    const salt = fromHex(inputs.kdf_salt_hex);
    const recBytes = fromHex(inputs.recovery_bytes_hex);
    const recSalt = fromHex(inputs.recovery_salt_hex);
    const senderXPub = fromBase64(inputs.sender_keys.x25519_public);
    const senderEdPub = fromBase64(inputs.sender_keys.ed25519_public);

    expect(wasm.derive_supabase_auth_password(inputs.username, inputs.password)).toBe(
      expected.auth_password_hex
    );
    expect(toHex(wasm.derive_key_wrapping_key(inputs.password, salt))).toBe(
      expected.wrapping_key_hex
    );
    expect(wasm.derive_recovery_auth_hash(inputs.username, recBytes)).toBe(
      expected.recovery_auth_token_hex
    );
    expect(toHex(wasm.derive_recovery_wrapping_key(recBytes, recSalt))).toBe(
      expected.recovery_wrapping_key_hex
    );
    expect(wasm.compute_identity_fingerprint(senderXPub, senderEdPub)).toBe(
      expected.identity_fingerprint
    );
  }, 20_000);

  it("decrypts and verifies native-Rust-produced key bundles and envelopes", () => {
    const { inputs, expected, envelopes } = vectors;
    const wrappingKey = fromHex(expected.wrapping_key_hex);
    const recWrappingKey = fromHex(expected.recovery_wrapping_key_hex);
    const epochKey = fromBase64(inputs.epoch_key_b64);
    const senderKeysJson = JSON.stringify(inputs.sender_keys);
    const senderEdPub = fromBase64(inputs.sender_keys.ed25519_public);
    const recipientXPriv = fromBase64(inputs.recipient_keys.x25519_private);

    // Private key bundles
    const unwrappedPriv = JSON.parse(
      wasm.unwrap_identity_keypair(
        fromBase64(envelopes.wrapped_private_key_bundle_b64),
        wrappingKey
      )
    );
    expect(unwrappedPriv).toEqual(inputs.sender_keys);

    const unwrappedRec = JSON.parse(
      wasm.unwrap_identity_keypair_from_recovery(
        fromBase64(envelopes.wrapped_recovery_key_bundle_b64),
        recWrappingKey
      )
    );
    expect(unwrappedRec).toEqual(inputs.sender_keys);

    // Epoch key bundle
    const unwrappedEpoch = wasm.unwrap_epoch_key_from_member(
      inputs.conversation_id,
      inputs.epoch,
      JSON.stringify(envelopes.epoch_key_bundle),
      inputs.recipient_id,
      recipientXPriv,
      inputs.user_id,
      senderEdPub
    );
    expect(toBase64(unwrappedEpoch)).toBe(inputs.epoch_key_b64);

    // Standard message envelope
    const decryptedMsg = JSON.parse(
      wasm.verify_and_decrypt_message(
        inputs.conversation_id,
        inputs.message_id,
        inputs.epoch,
        fromBase64(envelopes.message.nonce_b64),
        fromBase64(envelopes.message.ciphertext_b64),
        fromBase64(envelopes.message.signature_b64),
        epochKey,
        senderEdPub
      )
    );
    expect(decryptedMsg).toEqual(JSON.parse(envelopes.message.envelope_json));

    // video/quicktime attachment envelope + media bytes
    const decryptedQt = JSON.parse(
      wasm.verify_and_decrypt_message(
        inputs.conversation_id,
        inputs.attachment_message_id,
        inputs.epoch,
        fromBase64(envelopes.quicktime_message.nonce_b64),
        fromBase64(envelopes.quicktime_message.ciphertext_b64),
        fromBase64(envelopes.quicktime_message.signature_b64),
        epochKey,
        senderEdPub
      )
    );
    expect(decryptedQt).toEqual(JSON.parse(envelopes.quicktime_message.envelope_json));

    const decryptedMedia = wasm.decrypt_media_attachment(
      inputs.conversation_id,
      inputs.attachment_message_id,
      inputs.epoch,
      envelopes.media_attachment.media_nonce_b64,
      envelopes.media_attachment.media_sha256_hex,
      fromBase64(envelopes.media_attachment.ciphertext_b64),
      epochKey
    );
    expect(toBase64(decryptedMedia)).toBe(envelopes.media_attachment.plaintext_b64);

    // Reaction
    const decryptedReaction = JSON.parse(
      wasm.verify_and_decrypt_reaction(
        inputs.conversation_id,
        inputs.message_id,
        inputs.user_id,
        inputs.epoch,
        fromBase64(envelopes.reaction.nonce_b64),
        fromBase64(envelopes.reaction.ciphertext_b64),
        fromBase64(envelopes.reaction.signature_b64),
        epochKey,
        senderEdPub
      )
    );
    expect(decryptedReaction).toEqual(JSON.parse(envelopes.reaction.envelope_json));

    // Poll vote
    const decryptedVote = JSON.parse(
      wasm.verify_and_decrypt_poll_vote(
        inputs.conversation_id,
        inputs.message_id,
        inputs.user_id,
        inputs.epoch,
        fromBase64(envelopes.poll_vote.nonce_b64),
        fromBase64(envelopes.poll_vote.ciphertext_b64),
        fromBase64(envelopes.poll_vote.signature_b64),
        envelopes.poll_vote.option_count,
        envelopes.poll_vote.allow_multiple,
        epochKey,
        senderEdPub
      )
    );
    expect(decryptedVote).toEqual(JSON.parse(envelopes.poll_vote.envelope_json));

    // Group topic
    const decryptedTopic = JSON.parse(
      wasm.verify_and_decrypt_group_topic(
        inputs.conversation_id,
        inputs.user_id,
        inputs.epoch,
        fromBase64(envelopes.group_topic.nonce_b64),
        fromBase64(envelopes.group_topic.ciphertext_b64),
        fromBase64(envelopes.group_topic.signature_b64),
        epochKey,
        senderEdPub
      )
    );
    expect(decryptedTopic.topic).toBe(envelopes.group_topic.topic);

    // Chat background
    const decryptedBg = wasm.verify_and_decrypt_chat_background(
      inputs.conversation_id,
      inputs.bg_id,
      inputs.user_id,
      inputs.epoch,
      fromBase64(envelopes.chat_background.meta_nonce_b64),
      fromBase64(envelopes.chat_background.meta_ciphertext_b64),
      fromBase64(envelopes.chat_background.meta_signature_b64),
      fromBase64(envelopes.chat_background.media_ciphertext_b64),
      epochKey,
      senderEdPub
    ) as { meta_json: string; media_bytes: Uint8Array };
    expect(JSON.parse(decryptedBg.meta_json).mime_type).toBe(
      envelopes.chat_background.mime_type
    );
    expect(toBase64(decryptedBg.media_bytes)).toBe(envelopes.chat_background.plaintext_b64);

    // SyncedUserStateV1 decrypt + LWW merge
    const decryptedState = JSON.parse(
      wasm.verify_and_decrypt_user_state(
        inputs.user_id,
        BigInt(inputs.user_state_version),
        fromBase64(envelopes.user_state.nonce_b64),
        fromBase64(envelopes.user_state.ciphertext_b64),
        fromBase64(envelopes.user_state.signature_b64),
        senderKeysJson
      )
    );
    expect(decryptedState).toEqual(JSON.parse(envelopes.user_state.state_json));

    const merged = JSON.parse(
      wasm.merge_synced_user_state(
        envelopes.user_state_merge.local_json,
        envelopes.user_state_merge.remote_json
      )
    );
    expect(merged).toEqual(JSON.parse(envelopes.user_state_merge.merged_json));
  });

  it("emits distinct 96-bit nonces across consecutive WASM encrypt calls and roundtrips generators", () => {
    const salt = wasm.generate_kdf_salt();
    expect(salt).toBeInstanceOf(Uint8Array);
    expect(salt.length).toBe(16);

    const epochKey = wasm.generate_epoch_key();
    expect(epochKey.length).toBe(32);

    const kp = wasm.generate_identity_keypair() as {
      x25519_private: Uint8Array;
      x25519_public: Uint8Array;
      ed25519_private: Uint8Array;
      ed25519_public: Uint8Array;
    };
    expect(kp.x25519_private.length).toBe(32);
    expect(kp.ed25519_public.length).toBe(32);

    const rec = wasm.generate_recovery_key() as {
      raw_bytes: Uint8Array;
      formatted: string;
    };
    expect(rec.raw_bytes.length).toBe(20);
    expect(toHex(wasm.parse_recovery_key(rec.formatted))).toBe(toHex(rec.raw_bytes));

    const convId = vectors.inputs.conversation_id;
    const msgId = vectors.inputs.message_id;
    const envJson = JSON.stringify({ text: "nonce entropy check", attachment: null });

    const p1 = wasm.encrypt_and_sign_message(
      convId,
      msgId,
      1,
      envJson,
      epochKey,
      kp.ed25519_private
    ) as { nonce: Uint8Array; ciphertext: Uint8Array; signature: Uint8Array };
    const p2 = wasm.encrypt_and_sign_message(
      convId,
      msgId,
      1,
      envJson,
      epochKey,
      kp.ed25519_private
    ) as { nonce: Uint8Array; ciphertext: Uint8Array; signature: Uint8Array };

    expect(p1.nonce).toBeInstanceOf(Uint8Array);
    expect(p1.nonce.length).toBe(12);
    expect(p2.nonce.length).toBe(12);
    expect(toHex(p1.nonce)).not.toBe("000000000000000000000000");
    expect(toHex(p1.nonce)).not.toBe(toHex(p2.nonce));
    expect(toHex(p1.ciphertext)).not.toBe(toHex(p2.ciphertext));

    // Roundtrip wrap/unwrap epoch key + user state + media
    const recipient = wasm.generate_identity_keypair() as {
      x25519_private: Uint8Array;
      x25519_public: Uint8Array;
    };
    const wrapped = wasm.wrap_epoch_key_for_member(
      convId,
      2,
      epochKey,
      vectors.inputs.recipient_id,
      recipient.x25519_public,
      vectors.inputs.user_id,
      kp.ed25519_private
    ) as {
      ephemeral_pub_key: Uint8Array;
      nonce: Uint8Array;
      wrapped_key: Uint8Array;
      signature: Uint8Array;
    };
    const unwrapped = wasm.unwrap_epoch_key_from_member(
      convId,
      2,
      JSON.stringify({
        ephemeral_pub_key: toBase64(wrapped.ephemeral_pub_key),
        nonce: toBase64(wrapped.nonce),
        wrapped_key: toBase64(wrapped.wrapped_key),
        signature: toBase64(wrapped.signature),
      }),
      vectors.inputs.recipient_id,
      recipient.x25519_private,
      vectors.inputs.user_id,
      kp.ed25519_public
    );
    expect(toHex(unwrapped)).toBe(toHex(epochKey));

    const mediaPlain = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const encMedia = wasm.encrypt_media_attachment(convId, msgId, 1, mediaPlain, epochKey) as {
      media_nonce_b64: string;
      media_sha256_hex: string;
      ciphertext: Uint8Array;
    };
    const decMedia = wasm.decrypt_media_attachment(
      convId,
      msgId,
      1,
      encMedia.media_nonce_b64,
      encMedia.media_sha256_hex,
      encMedia.ciphertext,
      epochKey
    );
    expect(toHex(decMedia)).toBe(toHex(mediaPlain));

    const keysJson = JSON.stringify({
      x25519_private: toBase64(kp.x25519_private),
      x25519_public: toBase64(kp.x25519_public),
      ed25519_private: toBase64(kp.ed25519_private),
      ed25519_public: toBase64(kp.ed25519_public),
    });
    const wrapKey = wasm.generate_epoch_key();
    const wrappedPair = wasm.wrap_identity_keypair(keysJson, wrapKey);
    expect(JSON.parse(wasm.unwrap_identity_keypair(wrappedPair, wrapKey))).toEqual(
      JSON.parse(keysJson)
    );
    const wrappedRecPair = wasm.wrap_identity_keypair_for_recovery(keysJson, wrapKey);
    expect(
      JSON.parse(wasm.unwrap_identity_keypair_from_recovery(wrappedRecPair, wrapKey))
    ).toEqual(JSON.parse(keysJson));

    const us1 = wasm.encrypt_and_sign_user_state(
      vectors.inputs.user_id,
      1n,
      vectors.envelopes.user_state.state_json,
      keysJson
    ) as { nonce: Uint8Array; ciphertext: Uint8Array; signature: Uint8Array };
    const us2 = wasm.encrypt_and_sign_user_state(
      vectors.inputs.user_id,
      1n,
      vectors.envelopes.user_state.state_json,
      keysJson
    ) as { nonce: Uint8Array; ciphertext: Uint8Array; signature: Uint8Array };
    expect(us1.nonce).toBeInstanceOf(Uint8Array);
    expect(us1.ciphertext).toBeInstanceOf(Uint8Array);
    expect(us1.signature).toBeInstanceOf(Uint8Array);
    expect(toHex(us1.nonce)).not.toBe(toHex(us2.nonce));
    expect(
      JSON.parse(
        wasm.verify_and_decrypt_user_state(
          vectors.inputs.user_id,
          1n,
          us1.nonce,
          us1.ciphertext,
          us1.signature,
          keysJson
        )
      )
    ).toEqual(JSON.parse(vectors.envelopes.user_state.state_json));
  });

  it("fails closed with opaque errors on tampering, cross-conversation mismatch, disallowed MIME spoiler, and wrong sync version", () => {
    const { inputs, envelopes } = vectors;
    const epochKey = fromBase64(inputs.epoch_key_b64);
    const senderEdPriv = fromBase64(inputs.sender_keys.ed25519_private);
    const senderEdPub = fromBase64(inputs.sender_keys.ed25519_public);
    const senderKeysJson = JSON.stringify(inputs.sender_keys);

    // 1. Tampered ciphertext
    const badCt = fromBase64(envelopes.message.ciphertext_b64);
    badCt[0] ^= 0x01;
    expect(() =>
      wasm.verify_and_decrypt_message(
        inputs.conversation_id,
        inputs.message_id,
        inputs.epoch,
        fromBase64(envelopes.message.nonce_b64),
        badCt,
        fromBase64(envelopes.message.signature_b64),
        epochKey,
        senderEdPub
      )
    ).toThrow("verification failed");

    // 2. Bad signature
    const badSig = fromBase64(envelopes.message.signature_b64);
    badSig[63] ^= 0x01;
    expect(() =>
      wasm.verify_and_decrypt_message(
        inputs.conversation_id,
        inputs.message_id,
        inputs.epoch,
        fromBase64(envelopes.message.nonce_b64),
        fromBase64(envelopes.message.ciphertext_b64),
        badSig,
        epochKey,
        senderEdPub
      )
    ).toThrow("verification failed");

    // 3. Cross-conversation mismatch
    expect(() =>
      wasm.verify_and_decrypt_message(
        inputs.other_conversation_id,
        inputs.message_id,
        inputs.epoch,
        fromBase64(envelopes.message.nonce_b64),
        fromBase64(envelopes.message.ciphertext_b64),
        fromBase64(envelopes.message.signature_b64),
        epochKey,
        senderEdPub
      )
    ).toThrow("verification failed");

    // 4. Self-referential reply_to_message_id fails closed
    const selfReplyEnv = JSON.stringify({
      text: "loop",
      attachment: null,
      reply_to_message_id: inputs.message_id,
    });
    const selfReply = wasm.encrypt_and_sign_message(
      inputs.conversation_id,
      inputs.message_id,
      inputs.epoch,
      selfReplyEnv,
      epochKey,
      senderEdPriv
    ) as { nonce: Uint8Array; ciphertext: Uint8Array; signature: Uint8Array };
    expect(() =>
      wasm.verify_and_decrypt_message(
        inputs.conversation_id,
        inputs.message_id,
        inputs.epoch,
        selfReply.nonce,
        selfReply.ciphertext,
        selfReply.signature,
        epochKey,
        senderEdPub
      )
    ).toThrow("verification failed");

    // 5. Disallowed MIME spoiler fails closed
    const badSpoilerEnv = JSON.stringify({
      text: null,
      attachment: {
        mime_type: "application/pdf",
        file_name: "secret.pdf",
        size_bytes: 42,
        media_nonce: toBase64(new Uint8Array(12)),
        media_sha256: toBase64(new Uint8Array(32)),
        is_spoiler: true,
      },
    });
    const badSpoiler = wasm.encrypt_and_sign_message(
      inputs.conversation_id,
      inputs.message_id,
      inputs.epoch,
      badSpoilerEnv,
      epochKey,
      senderEdPriv
    ) as { nonce: Uint8Array; ciphertext: Uint8Array; signature: Uint8Array };
    expect(() =>
      wasm.verify_and_decrypt_message(
        inputs.conversation_id,
        inputs.message_id,
        inputs.epoch,
        badSpoiler.nonce,
        badSpoiler.ciphertext,
        badSpoiler.signature,
        epochKey,
        senderEdPub
      )
    ).toThrow("verification failed");

    // 6. Wrong sync version fails closed
    expect(() =>
      wasm.verify_and_decrypt_user_state(
        inputs.user_id,
        BigInt(inputs.user_state_version + 1),
        fromBase64(envelopes.user_state.nonce_b64),
        fromBase64(envelopes.user_state.ciphertext_b64),
        fromBase64(envelopes.user_state.signature_b64),
        senderKeysJson
      )
    ).toThrow("verification failed");

    // 7. Opaque error check: error text never leaks key material or secret text
    try {
      wasm.verify_and_decrypt_user_state(
        inputs.user_id,
        999n,
        fromBase64(envelopes.user_state.nonce_b64),
        fromBase64(envelopes.user_state.ciphertext_b64),
        fromBase64(envelopes.user_state.signature_b64),
        senderKeysJson
      );
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = String(err);
      expect(msg).not.toContain(inputs.sender_keys.x25519_private);
      expect(msg).not.toContain(inputs.sender_keys.ed25519_private);
      expect(msg).not.toContain("golden bookmark");
    }
  });

  it("signs and verifies poll closures and fails closed on tampering or invalid inputs", () => {
    const { inputs } = vectors;
    const senderEdPriv = fromBase64(inputs.sender_keys.ed25519_private);
    const senderEdPub = fromBase64(inputs.sender_keys.ed25519_public);
    const otherKp = wasm.generate_identity_keypair() as {
      ed25519_public: Uint8Array;
    };

    const sig = wasm.sign_poll_close(
      inputs.conversation_id,
      inputs.message_id,
      inputs.user_id,
      inputs.epoch,
      senderEdPriv
    );
    expect(sig).toBeInstanceOf(Uint8Array);
    expect(sig.length).toBe(64);
    expect(toHex(sig)).not.toBe("00".repeat(64));

    // Exact tuple verifies true
    expect(
      wasm.verify_poll_close(
        inputs.conversation_id,
        inputs.message_id,
        inputs.user_id,
        inputs.epoch,
        senderEdPub,
        sig
      )
    ).toBe(true);

    // 1-bit flip in signature
    const flippedSig = new Uint8Array(sig);
    flippedSig[0] ^= 0x01;
    expect(
      wasm.verify_poll_close(
        inputs.conversation_id,
        inputs.message_id,
        inputs.user_id,
        inputs.epoch,
        senderEdPub,
        flippedSig
      )
    ).toBe(false);

    // 64 zero bytes signature
    expect(
      wasm.verify_poll_close(
        inputs.conversation_id,
        inputs.message_id,
        inputs.user_id,
        inputs.epoch,
        senderEdPub,
        new Uint8Array(64)
      )
    ).toBe(false);

    // Wrong signature length
    expect(
      wasm.verify_poll_close(
        inputs.conversation_id,
        inputs.message_id,
        inputs.user_id,
        inputs.epoch,
        senderEdPub,
        sig.slice(0, 63)
      )
    ).toBe(false);

    // Wrong epoch
    expect(
      wasm.verify_poll_close(
        inputs.conversation_id,
        inputs.message_id,
        inputs.user_id,
        inputs.epoch + 1,
        senderEdPub,
        sig
      )
    ).toBe(false);

    // Wrong closedBy
    expect(
      wasm.verify_poll_close(
        inputs.conversation_id,
        inputs.message_id,
        inputs.recipient_id,
        inputs.epoch,
        senderEdPub,
        sig
      )
    ).toBe(false);

    // Wrong messageId
    expect(
      wasm.verify_poll_close(
        inputs.conversation_id,
        inputs.attachment_message_id,
        inputs.user_id,
        inputs.epoch,
        senderEdPub,
        sig
      )
    ).toBe(false);

    // Wrong conversationId
    expect(
      wasm.verify_poll_close(
        inputs.other_conversation_id,
        inputs.message_id,
        inputs.user_id,
        inputs.epoch,
        senderEdPub,
        sig
      )
    ).toBe(false);

    // Wrong signer public key
    expect(
      wasm.verify_poll_close(
        inputs.conversation_id,
        inputs.message_id,
        inputs.user_id,
        inputs.epoch,
        otherKp.ed25519_public,
        sig
      )
    ).toBe(false);

    // Invalid private key length
    expect(() =>
      wasm.sign_poll_close(
        inputs.conversation_id,
        inputs.message_id,
        inputs.user_id,
        inputs.epoch,
        senderEdPriv.slice(0, 31)
      )
    ).toThrow("invalid key length");

    // Malformed UUID
    expect(() =>
      wasm.sign_poll_close(
        "not-a-uuid",
        inputs.message_id,
        inputs.user_id,
        inputs.epoch,
        senderEdPriv
      )
    ).toThrow("invalid input");
  });
});
