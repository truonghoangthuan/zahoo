use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use chrono::Utc;
use ed25519_dalek::SigningKey;
use private_talk_lib::commands::AppError;
use private_talk_lib::platform::dpapi::{
    load_session_from_path, save_session_to_path, DpapiProtectedSession,
};
use private_talk_lib::updater::{
    build_signed_manifest, resolve_feed_url, resolve_trusted_pubkey, BoxFuture,
    HttpUpdateFeedTransport, ProgressCallback, ReleaseManifest, SemanticVersion,
    UpdateFeedTransport, UpdatePhase, UpdaterConfig, UpdaterManager,
};
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use uuid::Uuid;

struct MockTransport {
    manifest_result: Result<Vec<u8>, AppError>,
    installer_result: Result<Vec<u8>, AppError>,
    delay_notify: Option<Arc<Notify>>,
}

impl UpdateFeedTransport for MockTransport {
    fn fetch_manifest<'a>(&'a self, _url: &'a str) -> BoxFuture<'a, Result<Vec<u8>, AppError>> {
        Box::pin(async move {
            if let Some(notify) = &self.delay_notify {
                notify.notified().await;
            }
            self.manifest_result.clone()
        })
    }

    fn download_installer<'a>(
        &'a self,
        _url: &'a str,
        on_progress: ProgressCallback<'a>,
    ) -> BoxFuture<'a, Result<Vec<u8>, AppError>> {
        Box::pin(async move {
            let bytes = self.installer_result.clone()?;
            let half = bytes.len() / 2;
            on_progress(half as u64, Some(bytes.len() as u64));
            on_progress(bytes.len() as u64, Some(bytes.len() as u64));
            Ok(bytes)
        })
    }
}

fn test_keys(seed_byte: u8) -> ([u8; 32], [u8; 32]) {
    let seed = [seed_byte; 32];
    let pubkey = SigningKey::from_bytes(&seed).verifying_key().to_bytes();
    (seed, pubkey)
}

fn test_config(updates_dir: PathBuf, pubkey: [u8; 32], feed_url: &str) -> UpdaterConfig {
    UpdaterConfig {
        current_version: SemanticVersion::parse("0.1.0").unwrap(),
        feed_url: feed_url.to_string(),
        trusted_pubkey: Some(pubkey),
        updates_dir,
        allow_loopback_http: false,
    }
}

fn sample_manifest(seed: &[u8; 32], version: &str, bytes: &[u8]) -> ReleaseManifest {
    build_signed_manifest(
        seed,
        version,
        Utc::now(),
        "Security and auto-update release",
        "https://github.com/truonghoangthuan/zahoo/releases/download/v0.2.0/PrivateTalk_0.2.0_x64-setup.exe",
        "PrivateTalk_0.2.0_x64-setup.exe",
        bytes,
    )
    .expect("signed manifest")
}

#[tokio::test]
async fn t005_rejects_forged_signature_draft_prerelease_semver_url_and_tampered_installer() {
    let dir = tempdir().expect("tempdir");
    let (seed, pubkey) = test_keys(7);
    let installer = b"MZ-valid-test-nsis-installer-payload".to_vec();

    // 1. Forged Ed25519 signature fails closed with VerificationFailed
    let mut forged = sample_manifest(&seed, "0.2.0", &installer);
    forged.signature = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==".to_string();
    let mgr = UpdaterManager::new(
        test_config(dir.path().join("updates1"), pubkey, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&forged).unwrap()),
            installer_result: Ok(installer.clone()),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    let status = mgr.check_for_updates(false, |_| {}).await.expect("status");
    assert_eq!(status.phase, UpdatePhase::VerificationFailed);
    assert_eq!(status.error_code.as_deref(), Some("UPDATE_SIGNATURE_INVALID"));
    assert!(!dir.path().join("updates1").exists());

    // 2. Draft and prerelease flags fail closed
    for (draft, prerelease) in [(true, false), (false, true)] {
        let mut m = sample_manifest(&seed, "0.2.0", &installer);
        m.draft = draft;
        m.prerelease = prerelease;
        let mgr = UpdaterManager::new(
            test_config(dir.path().join("updates2"), pubkey, "https://github.com/test/latest.json"),
            Arc::new(MockTransport {
                manifest_result: Ok(serde_json::to_vec(&m).unwrap()),
                installer_result: Ok(installer.clone()),
                delay_notify: None,
            }),
            Arc::new(|_| Ok(())),
        );
        let st = mgr.check_for_updates(false, |_| {}).await.unwrap();
        assert_eq!(st.phase, UpdatePhase::VerificationFailed);
        assert_eq!(st.error_code.as_deref(), Some("UPDATE_MANIFEST_INVALID"));
    }

    // 3. Pre-release semver, leading zero semver, path traversal filename, non-HTTPS URL fail closed
    for bad_ver in ["0.2.0-rc.1", "01.2.0", "0.2.0+build1", "0.2"] {
        assert!(SemanticVersion::parse(bad_ver).is_err());
    }
    let mut bad_url = sample_manifest(&seed, "0.2.0", &installer);
    bad_url.installer_url = "http://evil.example.com/PrivateTalk.exe".to_string();
    let mgr_bad_url = UpdaterManager::new(
        test_config(dir.path().join("updates3"), pubkey, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&bad_url).unwrap()),
            installer_result: Ok(installer.clone()),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    assert_eq!(
        mgr_bad_url.check_for_updates(false, |_| {}).await.unwrap().phase,
        UpdatePhase::VerificationFailed
    );

    let mut bad_name = sample_manifest(&seed, "0.2.0", &installer);
    bad_name.installer_file_name = "../escape.exe".to_string();
    let mgr_bad_name = UpdaterManager::new(
        test_config(dir.path().join("updates4"), pubkey, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&bad_name).unwrap()),
            installer_result: Ok(installer.clone()),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    assert_eq!(
        mgr_bad_name.check_for_updates(false, |_| {}).await.unwrap().phase,
        UpdatePhase::VerificationFailed
    );

    // 4. Tampered installer bytes (SHA-256 mismatch) abort before writing to disk
    let updates_dir = dir.path().join("updates5");
    let valid_manifest = sample_manifest(&seed, "0.2.0", &installer);
    let mut tampered = installer.clone();
    tampered[0] ^= 0xFF;
    let mgr_tampered = UpdaterManager::new(
        test_config(updates_dir.clone(), pubkey, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&valid_manifest).unwrap()),
            installer_result: Ok(tampered),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    assert_eq!(
        mgr_tampered.check_for_updates(false, |_| {}).await.unwrap().phase,
        UpdatePhase::Available
    );
    let (res, launched) = mgr_tampered.install_update(|_| {}).await.unwrap();
    assert!(!launched);
    assert_eq!(res.phase, UpdatePhase::VerificationFailed);
    assert_eq!(res.error_code.as_deref(), Some("UPDATE_HASH_MISMATCH"));
    assert!(
        !updates_dir.exists() || std::fs::read_dir(&updates_dir).unwrap().count() == 0,
        "unverified installer bytes must never touch disk"
    );

    // 5. Downgrade and equal version protection -> UpToDate
    for older_or_equal in ["0.1.0", "0.0.9"] {
        let m = sample_manifest(&seed, older_or_equal, &installer);
        let mgr_old = UpdaterManager::new(
            test_config(dir.path().join("updates6"), pubkey, "https://github.com/test/latest.json"),
            Arc::new(MockTransport {
                manifest_result: Ok(serde_json::to_vec(&m).unwrap()),
                installer_result: Ok(installer.clone()),
                delay_notify: None,
            }),
            Arc::new(|_| Ok(())),
        );
        let st = mgr_old.check_for_updates(false, |_| {}).await.unwrap();
        assert_eq!(st.phase, UpdatePhase::UpToDate);
    }
}

#[tokio::test]
async fn t005_concurrent_lock_and_dpapi_session_preservation() {
    let dir = tempdir().expect("tempdir");
    let (seed, pubkey) = test_keys(11);
    let installer = b"MZ-verified-installer-0.2.0".to_vec();
    let manifest = sample_manifest(&seed, "0.2.0", &installer);

    // Concurrent check lock returns UPDATE_IN_PROGRESS
    let gate = Arc::new(Notify::new());
    let mgr_lock = Arc::new(UpdaterManager::new(
        test_config(dir.path().join("updates_lock"), pubkey, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&manifest).unwrap()),
            installer_result: Ok(installer.clone()),
            delay_notify: Some(gate.clone()),
        }),
        Arc::new(|_| Ok(())),
    ));

    let m1 = mgr_lock.clone();
    let first = tokio::spawn(async move { m1.check_for_updates(false, |_| {}).await });
    tokio::task::yield_now().await;
    let second = mgr_lock.check_for_updates(false, |_| {}).await;
    assert_eq!(second.unwrap_err().code, "UPDATE_IN_PROGRESS");
    gate.notify_waiters();
    assert_eq!(first.await.unwrap().unwrap().phase, UpdatePhase::Available);

    // DPAPI session preserved across check + verified staging
    let session_path = dir.path().join("alice").join("session.dpapi");
    let session = DpapiProtectedSession {
        user_id: Uuid::new_v4(),
        username: "alice".to_string(),
        display_name: "Alice".to_string(),
        avatar_path: None,
        supabase_access_token: "access-token-secret".to_string(),
        supabase_refresh_token: "refresh-token-secret".to_string(),
        x25519_private_key: [1u8; 32],
        ed25519_private_key: [2u8; 32],
        cached_epoch_keys: HashMap::new(),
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
    };
    save_session_to_path(&session_path, &session).expect("dpapi save");
    let before_bytes = std::fs::read(&session_path).expect("read dpapi");

    let updates_dir = dir.path().join("updates_ok");
    let launched_paths = Arc::new(Mutex::new(Vec::<PathBuf>::new()));
    let launched_clone = launched_paths.clone();
    let mgr_ok = UpdaterManager::new(
        test_config(updates_dir.clone(), pubkey, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&manifest).unwrap()),
            installer_result: Ok(installer.clone()),
            delay_notify: None,
        }),
        Arc::new(move |p| {
            launched_clone.lock().unwrap().push(p.to_path_buf());
            Ok(())
        }),
    );

    assert_eq!(
        mgr_ok.check_for_updates(false, |_| {}).await.unwrap().phase,
        UpdatePhase::Available
    );
    let (installed_status, launched) = mgr_ok.install_update(|_| {}).await.unwrap();
    assert!(launched);
    assert_eq!(installed_status.phase, UpdatePhase::Installing);
    assert_eq!(installed_status.progress_percent, Some(100));
    assert_eq!(
        launched_paths.lock().unwrap().as_slice(),
        &[updates_dir.join("PrivateTalk_0.2.0_x64-setup.exe")]
    );

    let after_bytes = std::fs::read(&session_path).expect("read dpapi after update");
    assert_eq!(before_bytes, after_bytes);
    let restored = load_session_from_path(&session_path)
        .expect("dpapi unprotect")
        .expect("session present");
    assert_eq!(restored.user_id, session.user_id);
    assert_eq!(restored.x25519_private_key, session.x25519_private_key);
}

#[tokio::test]
async fn t010_manifest_signing_roundtrip_and_key_mismatch_fail_closed() {
    let dir = tempdir().expect("tempdir");
    let (good_seed, good_pub) = test_keys(21);
    let (wrong_seed, _) = test_keys(99);
    let installer = b"MZ-sample-binary-for-signing".to_vec();

    let manifest = build_signed_manifest(
        &good_seed,
        "v0.2.0",
        Utc::now(),
        "Signed release",
        "https://github.com/truonghoangthuan/zahoo/releases/download/v0.2.0/PrivateTalk_0.2.0_x64-setup.exe",
        "PrivateTalk_0.2.0_x64-setup.exe",
        &installer,
    )
    .expect("build signed manifest");
    assert_eq!(manifest.version, "0.2.0");

    // Signed with matching key -> Available
    let mgr_good = UpdaterManager::new(
        test_config(dir.path().join("u_good"), good_pub, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&manifest).unwrap()),
            installer_result: Ok(installer.clone()),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    assert_eq!(
        mgr_good.check_for_updates(false, |_| {}).await.unwrap().phase,
        UpdatePhase::Available
    );

    // Signed with mismatched private key -> VerificationFailed
    let bad_manifest = sample_manifest(&wrong_seed, "0.2.0", &installer);
    let mgr_wrong = UpdaterManager::new(
        test_config(dir.path().join("u_wrong"), good_pub, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&bad_manifest).unwrap()),
            installer_result: Ok(installer),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    let res = mgr_wrong.check_for_updates(false, |_| {}).await.unwrap();
    assert_eq!(res.phase, UpdatePhase::VerificationFailed);
    assert_eq!(res.error_code.as_deref(), Some("UPDATE_SIGNATURE_INVALID"));
}

#[tokio::test]
async fn t013_silent_startup_check_suppresses_network_errors_but_fails_closed_on_forgery() {
    let dir = tempdir().expect("tempdir");
    let (seed, pubkey) = test_keys(33);
    let installer = b"MZ-silent-check-installer".to_vec();

    // Network error: silent=true -> Idle, silent=false -> Error (UPDATE_NETWORK_ERROR)
    let mgr_net = UpdaterManager::new(
        test_config(dir.path().join("u_net"), pubkey, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Err(AppError::new("UPDATE_NETWORK_ERROR", "offline")),
            installer_result: Ok(installer.clone()),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    let silent_res = mgr_net.check_for_updates(true, |_| {}).await.unwrap();
    assert_eq!(silent_res.phase, UpdatePhase::Idle);
    assert!(silent_res.error_code.is_none());

    let manual_res = mgr_net.check_for_updates(false, |_| {}).await.unwrap();
    assert_eq!(manual_res.phase, UpdatePhase::Error);
    assert_eq!(manual_res.error_code.as_deref(), Some("UPDATE_NETWORK_ERROR"));

    // Forged manifest with silent=true STILL fails closed with VerificationFailed
    let mut forged = sample_manifest(&seed, "0.2.0", &installer);
    forged.signature = "invalid".to_string();
    let mgr_forged = UpdaterManager::new(
        test_config(dir.path().join("u_forged"), pubkey, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&forged).unwrap()),
            installer_result: Ok(installer),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    let forged_res = mgr_forged.check_for_updates(true, |_| {}).await.unwrap();
    assert_eq!(forged_res.phase, UpdatePhase::VerificationFailed);
    assert_eq!(forged_res.error_code.as_deref(), Some("UPDATE_SIGNATURE_INVALID"));
}

async fn spawn_status_server(status_line: &'static str) -> std::net::SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0u8; 2048];
            let mut filled = 0;
            while filled < buf.len() {
                match sock.read(&mut buf[filled..]).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        filled += n;
                        if buf[..filled].windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                }
            }
            let resp = format!(
                "HTTP/1.1 {status_line}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        }
    });
    addr
}

#[tokio::test]
async fn http_transport_surfaces_status_without_leaking_credentials_and_respects_silent_flag() {
    let transport = HttpUpdateFeedTransport::new();

    let feed_addr = spawn_status_server("404 Not Found").await;
    let feed_url_with_creds =
        format!("http://user:supersecret@{feed_addr}/latest.json?token=leaked_tok");
    let feed_err = transport
        .fetch_manifest(&feed_url_with_creds)
        .await
        .expect_err("404 manifest fetch must fail");
    assert_eq!(feed_err.code, "UPDATE_NETWORK_ERROR");
    assert!(feed_err.message.contains("404"), "unexpected msg: {}", feed_err.message);
    assert!(!feed_err.message.contains("supersecret"));
    assert!(!feed_err.message.contains("leaked_tok"));

    let dl_addr = spawn_status_server("403 Forbidden").await;
    let dl_url_with_creds =
        format!("http://user:supersecret@{dl_addr}/PrivateTalk.exe?sig=leaked_sig");
    let mut progress_cb = |_, _| {};
    let dl_err = transport
        .download_installer(&dl_url_with_creds, &mut progress_cb)
        .await
        .expect_err("403 installer download must fail");
    assert_eq!(dl_err.code, "UPDATE_NETWORK_ERROR");
    assert!(dl_err.message.contains("403"), "unexpected msg: {}", dl_err.message);
    assert!(!dl_err.message.contains("supersecret"));
    assert!(!dl_err.message.contains("leaked_sig"));

    // Verify silent=true vs silent=false behavior on real HTTP 404 via UpdaterManager
    let dir = tempdir().expect("tempdir");
    let (_, pubkey) = test_keys(44);
    let make_loopback_cfg = |addr: std::net::SocketAddr, sub: &str| UpdaterConfig {
        current_version: SemanticVersion::parse("0.2.0").unwrap(),
        feed_url: format!("http://{addr}/latest.json"),
        trusted_pubkey: Some(pubkey),
        updates_dir: dir.path().join(sub),
        allow_loopback_http: true,
    };

    let silent_addr = spawn_status_server("404 Not Found").await;
    let silent_mgr = UpdaterManager::new(
        make_loopback_cfg(silent_addr, "u_silent"),
        Arc::new(HttpUpdateFeedTransport::new()),
        Arc::new(|_| Ok(())),
    );
    let silent_res = silent_mgr.check_for_updates(true, |_| {}).await.unwrap();
    assert_eq!(silent_res.phase, UpdatePhase::Idle);
    assert!(silent_res.error_code.is_none());

    let manual_addr = spawn_status_server("404 Not Found").await;
    let manual_mgr = UpdaterManager::new(
        make_loopback_cfg(manual_addr, "u_manual"),
        Arc::new(HttpUpdateFeedTransport::new()),
        Arc::new(|_| Ok(())),
    );
    let manual_res = manual_mgr.check_for_updates(false, |_| {}).await.unwrap();
    assert_eq!(manual_res.phase, UpdatePhase::Error);
    assert_eq!(manual_res.error_code.as_deref(), Some("UPDATE_NETWORK_ERROR"));
    assert!(
        manual_res
            .error_message
            .as_deref()
            .is_some_and(|m| m.contains("404")),
        "expected HTTP 404 diagnostic, got {:?}",
        manual_res.error_message
    );
}

#[test]
fn windows_installer_launcher_uses_in_place_update_flags() {
    assert_eq!(
        private_talk_lib::updater::windows_installer_args(),
        ["/P", "/UPDATE", "/R"]
    );
}

#[tokio::test]
async fn missing_trusted_pubkey_fails_closed_even_for_zero_seed_signatures() {
    let dir = tempdir().expect("tempdir");
    let zero_seed = [0u8; 32];
    let installer = b"MZ-zero-seed-forged-installer".to_vec();
    let zero_signed = sample_manifest(&zero_seed, "0.2.0", &installer);

    let cfg = UpdaterConfig {
        current_version: SemanticVersion::parse("0.1.0").unwrap(),
        feed_url: "https://github.com/test/latest.json".to_string(),
        trusted_pubkey: None,
        updates_dir: dir.path().join("u_none"),
        allow_loopback_http: false,
    };
    let mgr = UpdaterManager::new(
        cfg,
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&zero_signed).unwrap()),
            installer_result: Ok(installer),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    let check_res = mgr.check_for_updates(false, |_| {}).await.unwrap();
    assert_eq!(check_res.phase, UpdatePhase::VerificationFailed);
    assert_eq!(check_res.error_code.as_deref(), Some("UPDATE_NOT_CONFIGURED"));

    // Release resolver ignores runtime overrides completely.
    let (_, compile_pub) = test_keys(5);
    let (_, attacker_pub) = test_keys(99);
    let compile_hex = hex::encode(compile_pub);
    let attacker_hex = hex::encode(attacker_pub);
    assert_eq!(
        resolve_trusted_pubkey(Some(&attacker_hex), Some(&compile_hex), false),
        Some(compile_pub)
    );
    assert_eq!(
        resolve_trusted_pubkey(Some(&attacker_hex), None, false),
        None
    );
    assert_eq!(
        resolve_feed_url(Some("https://evil.example.com/latest.json"), Some("https://official.example.com/latest.json"), false),
        "https://official.example.com/latest.json"
    );
}

#[tokio::test]
async fn slow_multi_chunk_download_succeeds_and_stalled_chunk_times_out() {
    // 1. Multi-chunk transfer whose total duration exceeds per-chunk timeout succeeds as long as each chunk arrives in time.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let slow_addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 15\r\nConnection: close\r\n\r\n")
                .await;
            for chunk in [b"abcde", b"fghij", b"klmno"] {
                tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                let _ = sock.write_all(chunk).await;
            }
            let _ = sock.shutdown().await;
        }
    });

    let transport = HttpUpdateFeedTransport::with_chunk_timeout(std::time::Duration::from_millis(120));
    let mut cb = |_, _| {};
    let downloaded = transport
        .download_installer(&format!("http://{slow_addr}/pkg.exe"), &mut cb)
        .await
        .expect("steady slow multi-chunk transfer must succeed");
    assert_eq!(downloaded, b"abcdefghijklmno");

    // 2. Stalled transfer with no chunk within chunk_timeout fails with UPDATE_NETWORK_ERROR.
    let stall_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let stall_addr = stall_listener.local_addr().expect("addr");
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = stall_listener.accept().await {
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nabc")
                .await;
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
    });

    let mut cb2 = |_, _| {};
    let err = transport
        .download_installer(&format!("http://{stall_addr}/stall.exe"), &mut cb2)
        .await
        .expect_err("stalled transfer must time out");
    assert_eq!(err.code, "UPDATE_NETWORK_ERROR");
}

#[tokio::test]
async fn v2_manifest_rejects_tampered_url_filename_notes_and_off_origin_urls() {
    let dir = tempdir().expect("tempdir");
    let (seed, pubkey) = test_keys(19);
    let installer = b"MZ-valid-v2-installer-payload".to_vec();

    // 1. Tampering with installer_url (even within official origin) fails signature check
    let mut tampered_url = sample_manifest(&seed, "0.2.0", &installer);
    tampered_url.installer_url =
        "https://github.com/truonghoangthuan/zahoo/releases/download/v0.2.0/Other.exe"
            .to_string();
    let mgr1 = UpdaterManager::new(
        test_config(dir.path().join("v2_url"), pubkey, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&tampered_url).unwrap()),
            installer_result: Ok(installer.clone()),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    let st1 = mgr1.check_for_updates(false, |_| {}).await.unwrap();
    assert_eq!(st1.phase, UpdatePhase::VerificationFailed);
    assert_eq!(st1.error_code.as_deref(), Some("UPDATE_SIGNATURE_INVALID"));

    // 2. Tampering with installer_file_name fails signature check
    let mut tampered_name = sample_manifest(&seed, "0.2.0", &installer);
    tampered_name.installer_file_name = "Different_0.2.0_x64-setup.exe".to_string();
    let mgr2 = UpdaterManager::new(
        test_config(dir.path().join("v2_name"), pubkey, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&tampered_name).unwrap()),
            installer_result: Ok(installer.clone()),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    let st2 = mgr2.check_for_updates(false, |_| {}).await.unwrap();
    assert_eq!(st2.phase, UpdatePhase::VerificationFailed);
    assert_eq!(st2.error_code.as_deref(), Some("UPDATE_SIGNATURE_INVALID"));

    // 3. Tampering with release notes fails signature check
    let mut tampered_notes = sample_manifest(&seed, "0.2.0", &installer);
    tampered_notes.notes = "Spoofed urgent security notice".to_string();
    let mgr3 = UpdaterManager::new(
        test_config(dir.path().join("v2_notes"), pubkey, "https://github.com/test/latest.json"),
        Arc::new(MockTransport {
            manifest_result: Ok(serde_json::to_vec(&tampered_notes).unwrap()),
            installer_result: Ok(installer.clone()),
            delay_notify: None,
        }),
        Arc::new(|_| Ok(())),
    );
    let st3 = mgr3.check_for_updates(false, |_| {}).await.unwrap();
    assert_eq!(st3.phase, UpdatePhase::VerificationFailed);
    assert_eq!(st3.error_code.as_deref(), Some("UPDATE_SIGNATURE_INVALID"));

    // 4. Off-origin HTTPS URLs, userinfo (@), and .. traversal fail manifest validation even if signed
    for bad_origin in [
        "https://evil.example.com/PrivateTalk_0.2.0_x64-setup.exe",
        "https://github.com/other-org/zahoo/releases/download/v0.2.0/PrivateTalk_0.2.0_x64-setup.exe",
        "https://user@github.com/truonghoangthuan/zahoo/releases/download/v0.2.0/PrivateTalk_0.2.0_x64-setup.exe",
        "https://github.com/truonghoangthuan/zahoo/releases/download/../PrivateTalk_0.2.0_x64-setup.exe",
    ] {
        assert!(
            build_signed_manifest(
                &seed,
                "0.2.0",
                Utc::now(),
                "Security release",
                bad_origin,
                "PrivateTalk_0.2.0_x64-setup.exe",
                &installer,
            )
            .is_err(),
            "off-origin or malformed URL must be rejected: {bad_origin}"
        );
    }
}
