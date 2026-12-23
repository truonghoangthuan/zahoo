use private_talk_lib::commands::auth::{auth_login_core, auth_register_core, LoginArgs, RegisterArgs};
use private_talk_lib::commands::contacts::{
    contact_add_by_username_core, contact_respond_request_core,
};
use private_talk_lib::commands::conversations::{
    conversation_create_group_core, conversation_remove_group_member_core,
    conversation_start_direct_core, ensure_epoch_key,
};
use private_talk_lib::commands::messages::{
    message_edit_core, message_list_core, message_list_pinned_core, message_pin_core,
    message_remove_core, message_send_core, message_unpin_core,
};
use private_talk_lib::commands::AppState;
use private_talk_lib::crypto::aead::{
    encrypt_and_sign_message, DecryptionStatus, EncryptedMessageEnvelope,
};
use private_talk_lib::supabase::{MessageRow, SupabaseClient};
use tempfile::tempdir;
use uuid::Uuid;

#[tokio::test]
async fn replies_roundtrip_edit_removal_and_fail_closed_tampering() {
    let dir = tempdir().expect("tempdir");
    let shared_supabase = SupabaseClient::new_local();

    let alice_state = AppState::new_for_test(dir.path().join("alice.dpapi"), shared_supabase.clone());
    let bob_state = AppState::new_for_test(dir.path().join("bob.dpapi"), shared_supabase.clone());

    let alice = auth_register_core(
        &alice_state,
        RegisterArgs {
            username: "alice_reply".into(),
            password: "alice-password-123".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .expect("register alice");

    let bob = auth_register_core(
        &bob_state,
        RegisterArgs {
            username: "bob_reply".into(),
            password: "bob-password-123".into(),
            display_name: "Bob".into(),
        },
    )
    .await
    .expect("register bob");

    // Re-login Alice to ensure fresh session
    auth_login_core(
        &alice_state,
        LoginArgs {
            username: alice.username.clone(),
            password: "alice-password-123".into(),
        },
    )
    .await
    .expect("login alice");

    contact_add_by_username_core(&alice_state, &bob.username)
        .await
        .expect("alice adds bob");
    contact_respond_request_core(&bob_state, &alice.id, true)
        .await
        .expect("bob accepts");

    let conv = conversation_start_direct_core(&alice_state, &bob.id)
        .await
        .expect("start direct conv");
    let other_conv = conversation_create_group_core(
        &alice_state,
        "Other Group",
        vec![bob.id.clone()],
    )
    .await
    .expect("create other conv");

    // 1. Send parent message in conv and foreign message in other_conv
    let parent = message_send_core(&alice_state, &conv.id, Some("Parent message".into()), None, None, None)
        .await
        .expect("send parent");
    let foreign = message_send_core(
        &alice_state,
        &other_conv.id,
        Some("Foreign message".into()),
        None,
        None,
        None,
    )
    .await
    .expect("send foreign");

    // 2. Bob sends a valid reply to parent
    let reply = message_send_core(
        &bob_state,
        &conv.id,
        Some("Bob reply".into()),
        None,
        Some(parent.id.clone()),
        None,
    )
    .await
    .expect("send valid reply");
    let preview = reply.reply_to.as_ref().expect("reply_to populated");
    assert_eq!(preview.message_id, parent.id);
    assert_eq!(preview.status, DecryptionStatus::Verified);
    assert_eq!(preview.text.as_deref(), Some("Parent message"));
    assert_eq!(preview.sender_display_name, "Alice");

    // 3. Edit reply -> reply_to_message_id must be preserved
    let edited_reply = message_edit_core(&bob_state, &reply.id, "Bob edited reply")
        .await
        .expect("edit reply");
    assert_eq!(edited_reply.text.as_deref(), Some("Bob edited reply"));
    assert_eq!(
        edited_reply.reply_to.as_ref().map(|r| r.message_id.as_str()),
        Some(parent.id.as_str())
    );

    // 4. Fail-closed rejection when replying to a message from another conversation
    let cross_err = message_send_core(
        &bob_state,
        &conv.id,
        Some("Cross conv".into()),
        None,
        Some(foreign.id.clone()),
        None,
    )
    .await
    .expect_err("cross-conversation reply must fail");
    assert_eq!(cross_err.code, "FORBIDDEN");

    // 5. Inject forged ciphertext with cross-conversation parent_id -> decrypt fails closed
    let cid = Uuid::parse_str(&conv.id).unwrap();
    let foreign_uuid = Uuid::parse_str(&foreign.id).unwrap();
    let forged_id = Uuid::new_v4();
    let alice_sess = alice_state.active_session().unwrap();
    let epoch_key = ensure_epoch_key(&alice_state, cid, 1).await.unwrap();
    let forged_env = EncryptedMessageEnvelope {
        text: Some("Tampered cross-conv reply".into()),
        attachment: None,
        reply_to_message_id: Some(foreign_uuid),
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: None,
        expires_at: None,
        system_notice: None,
    };
    let enc_forged = encrypt_and_sign_message(
        cid,
        forged_id,
        1,
        &epoch_key,
        &alice_sess.ed25519_private_key,
        &forged_env,
    )
    .unwrap();
    shared_supabase
        .insert_message(
            &alice_sess.supabase_access_token,
            &MessageRow {
                id: forged_id,
                conversation_id: cid,
                sender_id: alice_sess.user_id,
                epoch: 1,
                nonce: Some(enc_forged.nonce.to_vec()),
                ciphertext: Some(enc_forged.ciphertext),
                signature: Some(enc_forged.signature.to_vec()),
                media_object_path: None,
                is_edited: false,
                edited_at: None,
                is_removed: false,
                removed_at: None,
                expires_at: None,
                created_at: chrono::Utc::now(),
            },
        )
        .await
        .unwrap();

    // Also inject self-referential reply (parent_id == row.id) -> decrypt fails closed
    let self_id = Uuid::new_v4();
    let self_env = EncryptedMessageEnvelope {
        text: Some("Self loop".into()),
        attachment: None,
        reply_to_message_id: Some(self_id),
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: None,
        expires_at: None,
        system_notice: None,
    };
    let enc_self = encrypt_and_sign_message(
        cid,
        self_id,
        1,
        &epoch_key,
        &alice_sess.ed25519_private_key,
        &self_env,
    )
    .unwrap();
    shared_supabase
        .insert_message(
            &alice_sess.supabase_access_token,
            &MessageRow {
                id: self_id,
                conversation_id: cid,
                sender_id: alice_sess.user_id,
                epoch: 1,
                nonce: Some(enc_self.nonce.to_vec()),
                ciphertext: Some(enc_self.ciphertext),
                signature: Some(enc_self.signature.to_vec()),
                media_object_path: None,
                is_edited: false,
                edited_at: None,
                is_removed: false,
                removed_at: None,
                expires_at: None,
                created_at: chrono::Utc::now(),
            },
        )
        .await
        .unwrap();

    let listed = message_list_core(&bob_state, &conv.id, 50, None, None)
        .await
        .expect("list messages");
    let forged_dto = listed.iter().find(|m| m.id == forged_id.to_string()).unwrap();
    assert_eq!(forged_dto.status, DecryptionStatus::VerificationFailed);
    assert!(forged_dto.text.is_none());
    assert!(forged_dto.attachment.is_none());
    assert!(forged_dto.reply_to.is_none());

    let self_dto = listed.iter().find(|m| m.id == self_id.to_string()).unwrap();
    assert_eq!(self_dto.status, DecryptionStatus::VerificationFailed);
    assert!(self_dto.text.is_none());
    assert!(self_dto.reply_to.is_none());

    // 6. Remove parent message -> reply quote shows Removed with zero plaintext, and replying to removed fails
    message_remove_core(&alice_state, &parent.id)
        .await
        .expect("remove parent");
    let listed_after_remove = message_list_core(&bob_state, &conv.id, 50, None, None)
        .await
        .expect("list after remove");
    let reply_after = listed_after_remove
        .iter()
        .find(|m| m.id == reply.id)
        .unwrap();
    let removed_preview = reply_after.reply_to.as_ref().unwrap();
    assert_eq!(removed_preview.status, DecryptionStatus::Removed);
    assert!(removed_preview.text.is_none());
    assert!(!removed_preview.has_attachment);

    let reply_removed_err = message_send_core(
        &bob_state,
        &conv.id,
        Some("Reply to removed".into()),
        None,
        Some(parent.id.clone()),
        None,
    )
    .await
    .expect_err("replying to removed message must fail");
    assert_eq!(reply_removed_err.code, "MESSAGE_REMOVED");
}

#[tokio::test]
async fn pins_shared_authorization_ordering_and_auto_unpin_on_remove() {
    let dir = tempdir().expect("tempdir");
    let shared_supabase = SupabaseClient::new_local();

    let host_state = AppState::new_for_test(dir.path().join("host.dpapi"), shared_supabase.clone());
    let member_state = AppState::new_for_test(dir.path().join("member.dpapi"), shared_supabase.clone());
    let outsider_state = AppState::new_for_test(dir.path().join("outsider.dpapi"), shared_supabase.clone());

    let _host = auth_register_core(
        &host_state,
        RegisterArgs {
            username: "host_pin".into(),
            password: "host-password-123".into(),
            display_name: "Host".into(),
        },
    )
    .await
    .unwrap();
    let member = auth_register_core(
        &member_state,
        RegisterArgs {
            username: "member_pin".into(),
            password: "member-password-123".into(),
            display_name: "Member".into(),
        },
    )
    .await
    .unwrap();
    let _outsider = auth_register_core(
        &outsider_state,
        RegisterArgs {
            username: "outsider_pin".into(),
            password: "outsider-password-123".into(),
            display_name: "Outsider".into(),
        },
    )
    .await
    .unwrap();

    contact_add_by_username_core(&host_state, &member.username)
        .await
        .unwrap();
    let host_pin_id = host_state.active_session().unwrap().user_id.to_string();
    contact_respond_request_core(&member_state, &host_pin_id, true)
        .await
        .unwrap();

    let group = conversation_create_group_core(&host_state, "Pin Group", vec![member.id.clone()])
        .await
        .unwrap();
    let other_conv = conversation_start_direct_core(&host_state, &member.id)
        .await
        .unwrap();

    let m1 = message_send_core(&host_state, &group.id, Some("First pin".into()), None, None, None)
        .await
        .unwrap();
    let m2 = message_send_core(&member_state, &group.id, Some("Second pin".into()), None, None, None)
        .await
        .unwrap();
    let foreign_msg = message_send_core(&host_state, &other_conv.id, Some("Other chat".into()), None, None, None)
        .await
        .unwrap();

    // 1. Non-host member can pin m1, host can pin m2 -> list returns pinned_at DESC (m2 then m1)
    message_pin_core(&member_state, &group.id, &m1.id)
        .await
        .expect("member pins m1");
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    message_pin_core(&host_state, &group.id, &m2.id)
        .await
        .expect("host pins m2");

    let pinned_list = message_list_pinned_core(&member_state, &group.id)
        .await
        .expect("list pins");
    assert_eq!(pinned_list.len(), 2);
    assert_eq!(pinned_list[0].message_id, m2.id);
    assert_eq!(pinned_list[0].pinned_by_display_name, "Host");
    assert_eq!(pinned_list[1].message_id, m1.id);
    assert_eq!(pinned_list[1].pinned_by_display_name, "Member");

    // 2. Outsider cannot pin, unpin, or list pins
    assert_eq!(
        message_pin_core(&outsider_state, &group.id, &m1.id).await.unwrap_err().code,
        "FORBIDDEN"
    );
    assert_eq!(
        message_unpin_core(&outsider_state, &group.id, &m1.id).await.unwrap_err().code,
        "FORBIDDEN"
    );
    assert_eq!(
        message_list_pinned_core(&outsider_state, &group.id).await.unwrap_err().code,
        "FORBIDDEN"
    );

    // 3. Cannot pin a message from a different conversation
    assert_eq!(
        message_pin_core(&host_state, &group.id, &foreign_msg.id).await.unwrap_err().code,
        "FORBIDDEN"
    );

    // 4. Removing m2 automatically removes it from pinned_messages
    message_remove_core(&member_state, &m2.id)
        .await
        .expect("remove m2");
    let after_remove = message_list_pinned_core(&host_state, &group.id)
        .await
        .unwrap();
    assert_eq!(after_remove.len(), 1);
    assert_eq!(after_remove[0].message_id, m1.id);

    // 5. Cannot pin removed message
    assert_eq!(
        message_pin_core(&host_state, &group.id, &m2.id).await.unwrap_err().code,
        "MESSAGE_REMOVED"
    );

    // 6. Member can unpin m1, and removed group member is rejected
    message_unpin_core(&member_state, &group.id, &m1.id)
        .await
        .expect("member unpins m1");
    assert!(message_list_pinned_core(&host_state, &group.id).await.unwrap().is_empty());

    conversation_remove_group_member_core(&host_state, &group.id, &member.id)
        .await
        .expect("host removes member");
    assert_eq!(
        message_list_pinned_core(&member_state, &group.id).await.unwrap_err().code,
        "FORBIDDEN"
    );
}

#[tokio::test]
async fn edit_tampered_message_and_missing_media_path_fail_closed() {
    use private_talk_lib::crypto::aead::AttachmentMetadata;

    let dir = tempdir().expect("tempdir");
    let shared_supabase = SupabaseClient::new_local();
    let alice_state = AppState::new_for_test(dir.path().join("alice.dpapi"), shared_supabase.clone());
    let bob_state = AppState::new_for_test(dir.path().join("bob.dpapi"), shared_supabase.clone());

    auth_register_core(
        &alice_state,
        RegisterArgs {
            username: "alice_fc".into(),
            password: "alice-password-123".into(),
            display_name: "Alice".into(),
        },
    )
    .await
    .unwrap();
    let bob = auth_register_core(
        &bob_state,
        RegisterArgs {
            username: "bob_fc".into(),
            password: "bob-password-123".into(),
            display_name: "Bob".into(),
        },
    )
    .await
    .unwrap();
    contact_add_by_username_core(&alice_state, &bob.username)
        .await
        .unwrap();
    let alice_fc_id = alice_state.active_session().unwrap().user_id.to_string();
    contact_respond_request_core(&bob_state, &alice_fc_id, true)
        .await
        .unwrap();
    let conv = conversation_start_direct_core(&alice_state, &bob.id)
        .await
        .unwrap();
    let sent = message_send_core(&alice_state, &conv.id, Some("Legit".into()), None, None, None)
        .await
        .unwrap();

    // Tamper ciphertext in store -> message_edit_core must fail closed with VERIFICATION_FAILED.
    let sent_uuid = Uuid::parse_str(&sent.id).unwrap();
    {
        let mut store = shared_supabase.local_store.lock().unwrap();
        let row = store.messages.iter_mut().find(|m| m.id == sent_uuid).unwrap();
        if let Some(ct) = row.ciphertext.as_mut() {
            ct[0] ^= 0xFF;
        }
    }
    let edit_err = message_edit_core(&alice_state, &sent.id, "Overwrite tampered")
        .await
        .expect_err("tampered message edit must fail closed");
    assert_eq!(edit_err.code, "VERIFICATION_FAILED");

    // Envelope declaring attachment without media_object_path must fail closed on decrypt.
    let cid = Uuid::parse_str(&conv.id).unwrap();
    let bad_att_id = Uuid::new_v4();
    let alice_sess = alice_state.active_session().unwrap();
    let epoch_key = ensure_epoch_key(&alice_state, cid, 1).await.unwrap();
    let env = EncryptedMessageEnvelope {
        text: Some("Missing blob".into()),
        attachment: Some(AttachmentMetadata {
            mime_type: "image/png".into(),
            file_name: "ghost.png".into(),
            size_bytes: 123,
            media_nonce: "AAAAAAAAAAAAAAAA".into(),
            media_sha256: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".into(),
            is_spoiler: false,
            width: None,
            height: None,
        }),
        reply_to_message_id: None,
        reply_quote_text: None,
        reply_to_expires_at: None,
        is_forwarded: false,
        poll: None,
        link_preview: None,
        expires_at: None,
        system_notice: None,
    };
    let enc = encrypt_and_sign_message(
        cid,
        bad_att_id,
        1,
        &epoch_key,
        &alice_sess.ed25519_private_key,
        &env,
    )
    .unwrap();
    shared_supabase
        .insert_message(
            &alice_sess.supabase_access_token,
            &MessageRow {
                id: bad_att_id,
                conversation_id: cid,
                sender_id: alice_sess.user_id,
                epoch: 1,
                nonce: Some(enc.nonce.to_vec()),
                ciphertext: Some(enc.ciphertext),
                signature: Some(enc.signature.to_vec()),
                media_object_path: None,
                is_edited: false,
                edited_at: None,
                is_removed: false,
                removed_at: None,
                expires_at: None,
                created_at: chrono::Utc::now(),
            },
        )
        .await
        .unwrap();

    let listed = message_list_core(&bob_state, &conv.id, 50, None, None)
        .await
        .unwrap();
    let bad_dto = listed.iter().find(|m| m.id == bad_att_id.to_string()).unwrap();
    assert_eq!(bad_dto.status, DecryptionStatus::VerificationFailed);
    assert!(bad_dto.text.is_none());
    assert!(bad_dto.attachment.is_none());
}

#[tokio::test]
async fn message_load_initial_and_pins_batch_in_three_waves_and_fail_closed() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use chrono::Utc;
    use private_talk_lib::commands::messages::message_load_initial_core;
    use private_talk_lib::crypto::keys::{generate_epoch_key, IdentityKeyPair};
    use private_talk_lib::platform::dpapi::{epoch_cache_key, DpapiProtectedSession};
    use private_talk_lib::supabase::{ProfileRow, SupabaseConfig};
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let cid = Uuid::new_v4();
    let other_cid = Uuid::new_v4();
    let uid = Uuid::new_v4();
    let id_keys = IdentityKeyPair::generate();
    let epoch_key = generate_epoch_key();

    // Create 1 off-page pin, 1 off-page reply parent, 1 in-page parent + reply, 1 cross-conv reply, 1 self-reply
    let off_pin_id = Uuid::new_v4();
    let off_parent_id = Uuid::new_v4();
    let in_parent_id = Uuid::new_v4();
    let in_reply_id = Uuid::new_v4();
    let off_reply_id = Uuid::new_v4();
    let cross_parent_id = Uuid::new_v4();
    let cross_reply_id = Uuid::new_v4();
    let self_reply_id = Uuid::new_v4();

    let make_row = |id: Uuid, conv_id: Uuid, text: &str, reply_to: Option<Uuid>, ts_sec: i64| {
        let env = EncryptedMessageEnvelope {
            text: Some(text.to_string()),
            attachment: None,
            reply_to_message_id: reply_to,
            reply_quote_text: None,
            reply_to_expires_at: None,
            is_forwarded: false,
            poll: None,
            link_preview: None,
            expires_at: None,
            system_notice: None,
        };
        let enc = encrypt_and_sign_message(
            conv_id,
            id,
            1,
            &epoch_key,
            &id_keys.ed25519_private,
            &env,
        )
        .unwrap();
        serde_json::json!({
            "id": id,
            "conversation_id": conv_id,
            "sender_id": uid,
            "epoch": 1,
            "nonce": format!("\\x{}", hex::encode(enc.nonce)),
            "ciphertext": format!("\\x{}", hex::encode(enc.ciphertext)),
            "signature": format!("\\x{}", hex::encode(enc.signature)),
            "media_object_path": null,
            "is_edited": false,
            "edited_at": null,
            "is_removed": false,
            "removed_at": null,
            "created_at": chrono::DateTime::from_timestamp(1_700_000_000 + ts_sec, 0).unwrap().to_rfc3339()
        })
    };

    let row_off_pin = make_row(off_pin_id, cid, "Off-page pinned", None, 1);
    let row_off_parent = make_row(off_parent_id, cid, "Off-page parent", None, 2);
    let row_cross_parent = make_row(cross_parent_id, other_cid, "Foreign parent", None, 3);
    let row_in_parent = make_row(in_parent_id, cid, "In-page parent", None, 10);
    let row_in_reply = make_row(in_reply_id, cid, "Reply to in-page", Some(in_parent_id), 11);
    let row_off_reply = make_row(off_reply_id, cid, "Reply to off-page", Some(off_parent_id), 12);
    let row_cross_reply = make_row(cross_reply_id, cid, "Cross conv tampered", Some(cross_parent_id), 13);
    let row_self_reply = make_row(self_reply_id, cid, "Self ref tampered", Some(self_reply_id), 14);

    let page_rows = serde_json::json!([
        row_in_parent.clone(),
        row_in_reply,
        row_off_reply,
        row_cross_reply,
        row_self_reply
    ]);
    let all_extra = vec![
        (off_pin_id, row_off_pin),
        (off_parent_id, row_off_parent),
        (in_parent_id, row_in_parent),
        (cross_parent_id, row_cross_parent),
    ];

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let recorded = Arc::new(Mutex::new(Vec::<String>::new()));
    let recorded_srv = Arc::clone(&recorded);

    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let reqs = Arc::clone(&recorded_srv);
            let page_rows = page_rows.clone();
            let all_extra = all_extra.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let first_line = raw.lines().next().unwrap_or("").to_string();
                reqs.lock().unwrap().push(first_line.clone());

                let body = if first_line.starts_with("GET /rest/v1/messages?conversation_id=eq.") {
                    page_rows.to_string()
                } else if first_line.starts_with("GET /rest/v1/pinned_messages?") {
                    serde_json::json!([
                        {
                            "conversation_id": cid,
                            "message_id": off_pin_id,
                            "pinned_by": uid,
                            "pinned_at": "2026-01-01T00:00:05Z"
                        },
                        {
                            "conversation_id": cid,
                            "message_id": in_parent_id,
                            "pinned_by": uid,
                            "pinned_at": "2026-01-01T00:00:06Z"
                        }
                    ])
                    .to_string()
                } else if first_line.starts_with("GET /rest/v1/messages?id=in.") {
                    let matched: Vec<_> = all_extra
                        .iter()
                        .filter(|(id, _)| first_line.contains(&id.to_string()))
                        .map(|(_, val)| val.clone())
                        .collect();
                    serde_json::Value::Array(matched).to_string()
                } else if first_line.starts_with("GET /rest/v1/message_reads?") {
                    "[]".to_string()
                } else if first_line.starts_with("GET /rest/v1/conversation_members?") {
                    serde_json::json!([
                        { "conversation_id": cid, "user_id": uid, "joined_at": "2026-01-01T00:00:00Z", "added_by": uid }
                    ])
                    .to_string()
                } else if first_line.starts_with("GET /rest/v1/conversations?")
                    || first_line.starts_with("POST /rest/v1/rpc/list_conversations_for_user")
                {
                    serde_json::json!([
                        {
                            "id": cid,
                            "is_group": false,
                            "name": null,
                            "direct_pair_key": null,
                            "host_id": null,
                            "current_epoch": 1,
                            "needs_rekey": false,
                            "created_at": "2026-01-01T00:00:00Z",
                            "updated_at": "2026-01-01T00:00:00Z"
                        }
                    ])
                    .to_string()
                } else {
                    "[]".to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let dir = tempdir().expect("tempdir");
    let client = SupabaseClient::new(Some(SupabaseConfig {
        url: format!("http://{addr}"),
        anon_key: "anon".to_string(),
    }));
    let state = AppState::new_for_test(dir.path().join("session.dpapi"), client);
    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(format!(
        r#"{{"sub":"{uid}","exp":{}}}"#,
        Utc::now().timestamp() + 3600
    ));
    let mut cached_epoch_keys = HashMap::new();
    cached_epoch_keys.insert(epoch_cache_key(cid, 1), *epoch_key);
    *state.session.lock().unwrap() = Some(DpapiProtectedSession {
        user_id: uid,
        username: "alice".to_string(),
        display_name: "Alice".to_string(),
        avatar_path: None,
        supabase_access_token: format!("{header}.{payload}.sig"),
        supabase_refresh_token: "ref".to_string(),
        x25519_private_key: id_keys.x25519_private,
        ed25519_private_key: id_keys.ed25519_private,
        cached_epoch_keys,
        is_locked: false,
        wrapped_priv_keys: None,
        kdf_salt: None,
        muted_conversation_ids: Vec::new(),
        conversation_alert_modes: HashMap::new(),
        outbox: Vec::new(),
        my_availability: Default::default(),
        my_status_note: None,
        my_status_expires_at: None,
        saved_bookmarks: Vec::new(),
        archived_conversation_ids: Vec::new(),
        timed_mutes: HashMap::new(),
        local_read_watermarks: HashMap::new(),
        contact_nicknames: HashMap::new(),
        quick_send_emojis: HashMap::new(),
        quick_reaction_emojis: Vec::new(),
        phone_drop_pairing: None,
        synced_state_version: 0,
        synced_state_snapshot: None,
        pinned_conversation_ids: Vec::new(),
        manually_unread_conversation_ids: Vec::new(),
    });
    state.profile_cache.insert(ProfileRow {
        id: uid,
        username: "alice".to_string(),
        display_name: "Alice".to_string(),
        avatar_path: None,
        public_enc_key: id_keys.x25519_public.to_vec(),
        public_sign_key: id_keys.ed25519_public.to_vec(),
        share_last_active: true,
        last_active_at: None,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    });

    let loaded = message_load_initial_core(&state, &cid.to_string(), 50)
        .await
        .expect("message_load_initial_core");

    assert_eq!(loaded.messages.len(), 5);
    assert_eq!(loaded.pinned_messages.len(), 2);

    let in_reply_dto = loaded.messages.iter().find(|m| m.id == in_reply_id.to_string()).unwrap();
    assert_eq!(in_reply_dto.reply_to.as_ref().and_then(|r| r.text.as_deref()), Some("In-page parent"));

    let off_reply_dto = loaded.messages.iter().find(|m| m.id == off_reply_id.to_string()).unwrap();
    assert_eq!(off_reply_dto.reply_to.as_ref().and_then(|r| r.text.as_deref()), Some("Off-page parent"));

    // Cross-conversation and self-referential replies MUST fail closed
    let cross_dto = loaded.messages.iter().find(|m| m.id == cross_reply_id.to_string()).unwrap();
    assert_eq!(cross_dto.status, DecryptionStatus::VerificationFailed);
    assert!(cross_dto.text.is_none());

    let self_dto = loaded.messages.iter().find(|m| m.id == self_reply_id.to_string()).unwrap();
    assert_eq!(self_dto.status, DecryptionStatus::VerificationFailed);
    assert!(self_dto.text.is_none());

    // Zero duplicate pinned_messages queries; zero single-message GET /messages?id=eq. queries;
    // in-page reply/pin parent is resolved from memory without appearing in GET /messages?id=in. (<= 1 batch)
    {
        let reqs = recorded.lock().unwrap();
        assert_eq!(
            reqs.iter().filter(|r| r.starts_with("GET /rest/v1/pinned_messages?")).count(),
            1
        );
        assert_eq!(
            reqs.iter().filter(|r| r.starts_with("GET /rest/v1/messages?id=eq.")).count(),
            0
        );
        let batch_reqs: Vec<&String> = reqs
            .iter()
            .filter(|r| r.starts_with("GET /rest/v1/messages?id=in."))
            .collect();
        assert!(
            batch_reqs.len() <= 2,
            "expected <= 2 batched messages?id=in. queries (off-page pins wave 2 + off-page replies wave 3), got {}",
            batch_reqs.len()
        );
        for req in &batch_reqs {
            assert!(
                !req.contains(&in_parent_id.to_string()),
                "in-page parent must resolve from memory, not id=in.: {req}"
            );
        }
    }

    // Also verify message_list_pinned_core batches pinned rows without per-pin GET /messages?id=eq.
    recorded.lock().unwrap().clear();
    let pins = message_list_pinned_core(&state, &cid.to_string())
        .await
        .expect("message_list_pinned_core");
    assert_eq!(pins.len(), 2);
    let pin_reqs = recorded.lock().unwrap();
    assert_eq!(
        pin_reqs.iter().filter(|r| r.starts_with("GET /rest/v1/messages?id=eq.")).count(),
        0
    );
    assert!(
        pin_reqs.iter().filter(|r| r.starts_with("GET /rest/v1/messages?id=in.")).count() <= 1,
        "expected <= 1 batched messages?id=in. query in message_list_pinned_core"
    );
}
