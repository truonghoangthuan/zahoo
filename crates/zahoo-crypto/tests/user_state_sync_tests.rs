use chrono::{DateTime, TimeZone, Utc};
use uuid::Uuid;
use zahoo_crypto::{
    keys::IdentityKeyPair,
    user_state::{
        derive_user_state_sync_key, encrypt_and_sign_user_state, merge_synced_user_state,
        verify_and_decrypt_user_state, EncryptedUserStateEnvelope, LwwEntry, SyncedBookmark,
        SyncedPrivacyPrefs, SyncedReadWatermark, SyncedTimedMute, SyncedUserStateV1,
    },
    CryptoError,
};

fn ts(secs: i64) -> DateTime<Utc> {
    Utc.timestamp_opt(secs, 0).single().unwrap()
}

fn sample_bookmark(conversation_id: Uuid, message_id: Uuid, sender_id: Uuid, preview: &str, saved_at: DateTime<Utc>) -> SyncedBookmark {
    SyncedBookmark {
        conversation_id,
        message_id,
        sender_id,
        sender_display_name: "Alice".to_string(),
        text_preview: Some(preview.to_string()),
        attachment_file_name: Some("photo.png".to_string()),
        attachment_is_spoiler: true,
        expires_at: Some(ts(1_800_000_000)),
        message_created_at: ts(1_700_000_000),
        saved_at,
    }
}

fn populated_state() -> SyncedUserStateV1 {
    let conv_a = Uuid::new_v4();
    let conv_b = Uuid::new_v4();
    let msg_a = Uuid::new_v4();
    let sender_a = Uuid::new_v4();
    let contact_a = Uuid::new_v4();

    let mut state = SyncedUserStateV1::default();
    let bm_key = format!("{conv_a}:{msg_a}");
    state.bookmarks.insert(
        bm_key,
        LwwEntry {
            value: Some(sample_bookmark(conv_a, msg_a, sender_a, "secret note", ts(100))),
            updated_at: ts(100),
        },
    );
    state.contact_nicknames.insert(
        contact_a,
        LwwEntry {
            value: Some("Ally".to_string()),
            updated_at: ts(101),
        },
    );
    state.archived_conversations.insert(
        conv_b,
        LwwEntry {
            value: Some(true),
            updated_at: ts(102),
        },
    );
    state.pinned_conversations.insert(
        conv_a,
        LwwEntry {
            value: Some(true),
            updated_at: ts(103),
        },
    );
    state.manually_unread_conversations.insert(
        conv_b,
        LwwEntry {
            value: Some(false),
            updated_at: ts(104),
        },
    );
    state.conversation_alert_modes.insert(
        conv_a,
        LwwEntry {
            value: Some("mentions_only".to_string()),
            updated_at: ts(105),
        },
    );
    state.timed_mutes.insert(
        conv_b,
        LwwEntry {
            value: Some(SyncedTimedMute {
                muted_until: ts(1_900_000_000),
                previous_mode: "all".to_string(),
            }),
            updated_at: ts(106),
        },
    );
    state.quick_send_emojis.insert(
        conv_a,
        LwwEntry {
            value: Some("🔥".to_string()),
            updated_at: ts(107),
        },
    );
    state.quick_reaction_emojis = LwwEntry {
        value: Some(vec!["👍".to_string(), "❤️".to_string(), "🚀".to_string()]),
        updated_at: ts(108),
    };
    state.local_read_watermarks.insert(
        conv_a,
        LwwEntry {
            value: Some(SyncedReadWatermark {
                created_at: ts(109),
                message_id: msg_a,
            }),
            updated_at: ts(109),
        },
    );
    state.privacy_prefs = LwwEntry {
        value: Some(SyncedPrivacyPrefs {
            send_read_receipts: false,
            show_typing_indicators: true,
            generate_link_previews: false,
            share_last_active: true,
        }),
        updated_at: ts(110),
    };
    state
}

#[test]
fn derive_sync_key_is_deterministic_and_binds_both_private_keys() {
    let keys = IdentityKeyPair::generate();
    let other = IdentityKeyPair::generate();

    let k1 = derive_user_state_sync_key(&keys.x25519_private, &keys.ed25519_private).unwrap();
    let k2 = derive_user_state_sync_key(&keys.x25519_private, &keys.ed25519_private).unwrap();
    assert_eq!(*k1, *k2);

    let k_diff_x = derive_user_state_sync_key(&other.x25519_private, &keys.ed25519_private).unwrap();
    assert_ne!(*k1, *k_diff_x);

    let k_diff_ed = derive_user_state_sync_key(&keys.x25519_private, &other.ed25519_private).unwrap();
    assert_ne!(*k1, *k_diff_ed);
}

#[test]
fn roundtrip_encrypt_sign_verify_decrypt_preserves_all_fields() {
    let keys = IdentityKeyPair::generate();
    let user_id = Uuid::new_v4();
    let version = 42u64;
    let state = populated_state();

    let envelope = encrypt_and_sign_user_state(user_id, version, &state, &keys).unwrap();
    let envelope_json = serde_json::to_vec(&envelope).unwrap();
    let decoded_envelope: EncryptedUserStateEnvelope =
        serde_json::from_slice(&envelope_json).unwrap();
    assert_eq!(envelope, decoded_envelope);

    let decrypted =
        verify_and_decrypt_user_state(user_id, version, &decoded_envelope, &keys).unwrap();
    assert_eq!(state, decrypted);

    // Zero-leakage sanity: ciphertext should not contain plaintext strings.
    let ct_str = String::from_utf8_lossy(&envelope.ciphertext);
    assert!(!ct_str.contains("secret note"));
    assert!(!ct_str.contains("Ally"));
    assert!(!ct_str.contains("mentions_only"));

    // Fresh nonce per encryption.
    let envelope2 = encrypt_and_sign_user_state(user_id, version, &state, &keys).unwrap();
    assert_ne!(envelope.nonce, envelope2.nonce);
    assert_ne!(envelope.ciphertext, envelope2.ciphertext);
}

#[test]
fn tampered_ciphertext_fails_closed() {
    let keys = IdentityKeyPair::generate();
    let user_id = Uuid::new_v4();
    let version = 7u64;
    let state = populated_state();

    let mut envelope = encrypt_and_sign_user_state(user_id, version, &state, &keys).unwrap();
    envelope.ciphertext[0] ^= 0x01;

    let err = verify_and_decrypt_user_state(user_id, version, &envelope, &keys).unwrap_err();
    assert!(matches!(err, CryptoError::VerificationFailed));
}

#[test]
fn tampered_nonce_fails_closed() {
    let keys = IdentityKeyPair::generate();
    let user_id = Uuid::new_v4();
    let version = 7u64;
    let state = populated_state();

    let mut envelope = encrypt_and_sign_user_state(user_id, version, &state, &keys).unwrap();
    envelope.nonce[0] ^= 0x01;

    let err = verify_and_decrypt_user_state(user_id, version, &envelope, &keys).unwrap_err();
    assert!(matches!(err, CryptoError::VerificationFailed));
}

#[test]
fn version_mismatch_and_rollback_fail_closed() {
    let keys = IdentityKeyPair::generate();
    let user_id = Uuid::new_v4();
    let version = 10u64;
    let state = populated_state();

    let envelope = encrypt_and_sign_user_state(user_id, version, &state, &keys).unwrap();

    let err_plus =
        verify_and_decrypt_user_state(user_id, version + 1, &envelope, &keys).unwrap_err();
    assert!(matches!(err_plus, CryptoError::VerificationFailed));

    let err_minus =
        verify_and_decrypt_user_state(user_id, version - 1, &envelope, &keys).unwrap_err();
    assert!(matches!(err_minus, CryptoError::VerificationFailed));
}

#[test]
fn different_user_id_fails_closed() {
    let keys = IdentityKeyPair::generate();
    let user_id = Uuid::new_v4();
    let other_user_id = Uuid::new_v4();
    let version = 3u64;
    let state = populated_state();

    let envelope = encrypt_and_sign_user_state(user_id, version, &state, &keys).unwrap();
    let err = verify_and_decrypt_user_state(other_user_id, version, &envelope, &keys).unwrap_err();
    assert!(matches!(err, CryptoError::VerificationFailed));
}

#[test]
fn different_identity_keypair_fails_closed() {
    let keys = IdentityKeyPair::generate();
    let other_keys = IdentityKeyPair::generate();
    let user_id = Uuid::new_v4();
    let version = 5u64;
    let state = populated_state();

    let envelope = encrypt_and_sign_user_state(user_id, version, &state, &keys).unwrap();
    let err = verify_and_decrypt_user_state(user_id, version, &envelope, &other_keys).unwrap_err();
    assert!(matches!(err, CryptoError::VerificationFailed));
}

#[test]
fn forged_signature_with_valid_ciphertext_fails_closed() {
    let keys = IdentityKeyPair::generate();
    let user_id = Uuid::new_v4();
    let version = 9u64;
    let state = populated_state();

    let mut envelope = encrypt_and_sign_user_state(user_id, version, &state, &keys).unwrap();
    envelope.signature[63] ^= 0x01;

    let err = verify_and_decrypt_user_state(user_id, version, &envelope, &keys).unwrap_err();
    assert!(matches!(err, CryptoError::VerificationFailed));
}

#[test]
fn empty_ciphertext_fails_closed() {
    let keys = IdentityKeyPair::generate();
    let user_id = Uuid::new_v4();
    let envelope = EncryptedUserStateEnvelope {
        nonce: [0u8; 12],
        ciphertext: Vec::new(),
        signature: [0u8; 64],
    };

    let err = verify_and_decrypt_user_state(user_id, 1, &envelope, &keys).unwrap_err();
    assert!(matches!(err, CryptoError::VerificationFailed));
}

#[test]
fn merge_newer_tombstone_beats_older_live_bookmark() {
    let conv = Uuid::new_v4();
    let msg = Uuid::new_v4();
    let sender = Uuid::new_v4();
    let key = format!("{conv}:{msg}");

    let mut live_state = SyncedUserStateV1::default();
    live_state.bookmarks.insert(
        key.clone(),
        LwwEntry {
            value: Some(sample_bookmark(conv, msg, sender, "old", ts(100))),
            updated_at: ts(100),
        },
    );

    let mut deleted_state = SyncedUserStateV1::default();
    deleted_state.bookmarks.insert(
        key.clone(),
        LwwEntry {
            value: None,
            updated_at: ts(200),
        },
    );

    let ab = merge_synced_user_state(&live_state, &deleted_state);
    let ba = merge_synced_user_state(&deleted_state, &live_state);
    assert_eq!(ab, ba);
    assert_eq!(ab.bookmarks[&key].value, None);
    assert_eq!(ab.bookmarks[&key].updated_at, ts(200));
}

#[test]
fn merge_newer_readd_beats_older_tombstone() {
    let conv = Uuid::new_v4();
    let msg = Uuid::new_v4();
    let sender = Uuid::new_v4();
    let key = format!("{conv}:{msg}");

    let mut deleted_state = SyncedUserStateV1::default();
    deleted_state.bookmarks.insert(
        key.clone(),
        LwwEntry {
            value: None,
            updated_at: ts(200),
        },
    );

    let readded_bm = sample_bookmark(conv, msg, sender, "re-added", ts(300));
    let mut readded_state = SyncedUserStateV1::default();
    readded_state.bookmarks.insert(
        key.clone(),
        LwwEntry {
            value: Some(readded_bm.clone()),
            updated_at: ts(300),
        },
    );

    let ab = merge_synced_user_state(&deleted_state, &readded_state);
    let ba = merge_synced_user_state(&readded_state, &deleted_state);
    assert_eq!(ab, ba);
    assert_eq!(ab.bookmarks[&key].value, Some(readded_bm));
    assert_eq!(ab.bookmarks[&key].updated_at, ts(300));
}

#[test]
fn merge_equal_timestamp_conflicts_are_commutative_and_deterministic() {
    let conv = Uuid::new_v4();
    let msg = Uuid::new_v4();
    let sender = Uuid::new_v4();
    let contact = Uuid::new_v4();
    let bm_key = format!("{conv}:{msg}");

    // Live vs tombstone at identical timestamp -> tombstone wins deterministically both ways.
    let mut live_state = SyncedUserStateV1::default();
    live_state.bookmarks.insert(
        bm_key.clone(),
        LwwEntry {
            value: Some(sample_bookmark(conv, msg, sender, "live", ts(500))),
            updated_at: ts(500),
        },
    );
    live_state.contact_nicknames.insert(
        contact,
        LwwEntry {
            value: Some("NickA".to_string()),
            updated_at: ts(500),
        },
    );

    let mut tomb_state = SyncedUserStateV1::default();
    tomb_state.bookmarks.insert(
        bm_key.clone(),
        LwwEntry {
            value: None,
            updated_at: ts(500),
        },
    );
    tomb_state.contact_nicknames.insert(
        contact,
        LwwEntry {
            value: None,
            updated_at: ts(500),
        },
    );

    let ab = merge_synced_user_state(&live_state, &tomb_state);
    let ba = merge_synced_user_state(&tomb_state, &live_state);
    assert_eq!(ab, ba);
    assert_eq!(ab.bookmarks[&bm_key].value, None);
    assert_eq!(ab.contact_nicknames[&contact].value, None);

    // Two distinct live values at identical timestamp -> identical deterministic winner both ways.
    let mut a = SyncedUserStateV1::default();
    a.bookmarks.insert(
        bm_key.clone(),
        LwwEntry {
            value: Some(sample_bookmark(conv, msg, sender, "alpha", ts(600))),
            updated_at: ts(600),
        },
    );
    a.contact_nicknames.insert(
        contact,
        LwwEntry {
            value: Some("Alice A".to_string()),
            updated_at: ts(600),
        },
    );
    a.privacy_prefs = LwwEntry {
        value: Some(SyncedPrivacyPrefs {
            send_read_receipts: true,
            show_typing_indicators: false,
            generate_link_previews: true,
            share_last_active: false,
        }),
        updated_at: ts(600),
    };

    let mut b = SyncedUserStateV1::default();
    b.bookmarks.insert(
        bm_key.clone(),
        LwwEntry {
            value: Some(sample_bookmark(conv, msg, sender, "zeta", ts(600))),
            updated_at: ts(600),
        },
    );
    b.contact_nicknames.insert(
        contact,
        LwwEntry {
            value: Some("Alice Z".to_string()),
            updated_at: ts(600),
        },
    );
    b.privacy_prefs = LwwEntry {
        value: Some(SyncedPrivacyPrefs {
            send_read_receipts: false,
            show_typing_indicators: true,
            generate_link_previews: false,
            share_last_active: true,
        }),
        updated_at: ts(600),
    };

    let ab_live = merge_synced_user_state(&a, &b);
    let ba_live = merge_synced_user_state(&b, &a);
    assert_eq!(ab_live, ba_live);
}

#[test]
fn merge_preserves_non_overlapping_edits_across_devices() {
    let contact = Uuid::new_v4();
    let conv_a = Uuid::new_v4();
    let conv_b = Uuid::new_v4();
    let msg_b = Uuid::new_v4();

    let mut device_a = SyncedUserStateV1::default();
    device_a.contact_nicknames.insert(
        contact,
        LwwEntry {
            value: Some("Bestie".to_string()),
            updated_at: ts(100),
        },
    );
    device_a.archived_conversations.insert(
        conv_a,
        LwwEntry {
            value: Some(true),
            updated_at: ts(101),
        },
    );
    device_a.privacy_prefs = LwwEntry {
        value: Some(SyncedPrivacyPrefs {
            send_read_receipts: false,
            show_typing_indicators: true,
            generate_link_previews: true,
            share_last_active: false,
        }),
        updated_at: ts(102),
    };

    let mut device_b = SyncedUserStateV1::default();
    device_b.pinned_conversations.insert(
        conv_b,
        LwwEntry {
            value: Some(true),
            updated_at: ts(110),
        },
    );
    device_b.manually_unread_conversations.insert(
        conv_b,
        LwwEntry {
            value: Some(true),
            updated_at: ts(111),
        },
    );
    device_b.conversation_alert_modes.insert(
        conv_b,
        LwwEntry {
            value: Some("muted".to_string()),
            updated_at: ts(112),
        },
    );
    device_b.timed_mutes.insert(
        conv_b,
        LwwEntry {
            value: Some(SyncedTimedMute {
                muted_until: ts(1_900_000_000),
                previous_mode: "all".to_string(),
            }),
            updated_at: ts(113),
        },
    );
    device_b.quick_send_emojis.insert(
        conv_b,
        LwwEntry {
            value: Some("🎉".to_string()),
            updated_at: ts(114),
        },
    );
    device_b.quick_reaction_emojis = LwwEntry {
        value: Some(vec!["😂".to_string()]),
        updated_at: ts(115),
    };
    device_b.local_read_watermarks.insert(
        conv_b,
        LwwEntry {
            value: Some(SyncedReadWatermark {
                created_at: ts(116),
                message_id: msg_b,
            }),
            updated_at: ts(116),
        },
    );

    let merged_ab = merge_synced_user_state(&device_a, &device_b);
    let merged_ba = merge_synced_user_state(&device_b, &device_a);
    assert_eq!(merged_ab, merged_ba);

    assert_eq!(merged_ab.contact_nicknames[&contact].value.as_deref(), Some("Bestie"));
    assert_eq!(merged_ab.archived_conversations[&conv_a].value, Some(true));
    assert_eq!(merged_ab.pinned_conversations[&conv_b].value, Some(true));
    assert_eq!(merged_ab.manually_unread_conversations[&conv_b].value, Some(true));
    assert_eq!(merged_ab.conversation_alert_modes[&conv_b].value.as_deref(), Some("muted"));
    assert_eq!(
        merged_ab.timed_mutes[&conv_b].value.as_ref().unwrap().previous_mode,
        "all"
    );
    assert_eq!(merged_ab.quick_send_emojis[&conv_b].value.as_deref(), Some("🎉"));
    assert_eq!(
        merged_ab.quick_reaction_emojis.value.as_deref(),
        Some(&["😂".to_string()][..])
    );
    assert_eq!(
        merged_ab.local_read_watermarks[&conv_b].value.as_ref().unwrap().message_id,
        msg_b
    );
    assert_eq!(
        merged_ab.privacy_prefs.value.as_ref().unwrap().send_read_receipts,
        false
    );
}
