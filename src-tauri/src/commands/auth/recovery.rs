use super::*;

async fn verify_current_password_against_session(
    sess: &DpapiProtectedSession,
    current_password: &str,
) -> Result<IdentityKeyPair, AppError> {
    if current_password.is_empty() {
        return Err(AppError::new("INVALID_CREDENTIALS", "Current password is required."));
    }
    let (Some(wrapped), Some(salt)) = (
        sess.wrapped_priv_keys.clone(),
        sess.kdf_salt.clone(),
    ) else {
        return Err(AppError::new(
            "INVALID_CREDENTIALS",
            "Missing local key backup; please sign out and sign back in.",
        ));
    };
    let pw = current_password.to_string();
    tokio::task::spawn_blocking(move || {
        let wrapping_key = derive_key_wrapping_key(&pw, &salt)
            .map_err(|_| AppError::new("CRYPTO_ERROR", "Key wrapping derivation failed"))?;
        unwrap_private_key_bundle(&wrapped, &wrapping_key)
            .map_err(|_| AppError::new("INVALID_CREDENTIALS", "Current password is incorrect."))
    })
    .await
    .map_err(|_| AppError::new("CRYPTO_ERROR", "KDF task failed"))?
}

pub async fn auth_change_password_core(
    state: &AppState,
    current_password: &str,
    new_password: &str,
) -> Result<(), AppError> {
    let sess = state.ensure_active_session().await?;
    validate_password(new_password)?;
    let keys = verify_current_password_against_session(&sess, current_password).await?;

    let uname = sess.username.clone();
    let old_pw = current_password.to_string();
    let new_pw = new_password.to_string();
    let (old_auth_pw, new_auth_pw, new_salt, new_wrapped) =
        tokio::task::spawn_blocking(move || {
            let old_auth_pw = derive_supabase_auth_password(&uname, &old_pw)
                .map(Zeroizing::new)
                .map_err(|_| AppError::new("CRYPTO_ERROR", "Credential derivation failed"))?;
            let new_auth_pw = derive_supabase_auth_password(&uname, &new_pw)
                .map(Zeroizing::new)
                .map_err(|_| AppError::new("CRYPTO_ERROR", "Credential derivation failed"))?;
            let new_salt = generate_kdf_salt();
            let wrapping_key = derive_key_wrapping_key(&new_pw, &new_salt)
                .map_err(|_| AppError::new("CRYPTO_ERROR", "Key wrapping derivation failed"))?;
            let new_wrapped = wrap_private_key_bundle(&keys, &wrapping_key)
                .map_err(|_| AppError::new("CRYPTO_ERROR", "Private key wrapping failed"))?;
            Ok::<_, AppError>((old_auth_pw, new_auth_pw, new_salt.to_vec(), new_wrapped))
        })
        .await
        .map_err(|_| AppError::new("CRYPTO_ERROR", "KDF task failed"))??;

    state
        .supabase
        .rpc_change_account_password(
            &sess.supabase_access_token,
            sess.user_id,
            &old_auth_pw,
            &new_auth_pw,
            &new_wrapped,
            &new_salt,
        )
        .await?;

    state
        .mutate_session_for_user(sess.user_id, move |cur| {
            cur.wrapped_priv_keys = Some(new_wrapped);
            cur.kdf_salt = Some(new_salt);
        })
        .await?;

    Ok(())
}

#[tauri::command]
pub async fn auth_change_password(
    state: State<'_, AppState>,
    current_password: String,
    new_password: String,
) -> Result<(), AppError> {
    auth_change_password_core(&state, &current_password, &new_password).await
}

pub async fn auth_recovery_key_status_core(
    state: &AppState,
) -> Result<RecoveryKeyStatusDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let (has_recovery_key, updated_at) = state
        .supabase
        .rpc_get_recovery_key_status(&sess.supabase_access_token, sess.user_id)
        .await?;
    Ok(RecoveryKeyStatusDto {
        has_recovery_key,
        updated_at,
    })
}

#[tauri::command]
pub async fn auth_recovery_key_status(
    state: State<'_, AppState>,
) -> Result<RecoveryKeyStatusDto, AppError> {
    auth_recovery_key_status_core(&state).await
}

pub async fn auth_generate_recovery_key_core(
    state: &AppState,
    current_password: &str,
) -> Result<GeneratedRecoveryKeyDto, AppError> {
    let sess = state.ensure_active_session().await?;
    let keys = verify_current_password_against_session(&sess, current_password).await?;

    let uname = sess.username.clone();
    let (formatted_key, rec_wrapped, rec_salt, rec_auth_token) =
        tokio::task::spawn_blocking(move || {
            let (rec_bytes, formatted) = generate_recovery_key();
            let rec_salt = generate_kdf_salt();
            let rec_wrap_key = derive_recovery_wrapping_key(&rec_bytes, &rec_salt)
                .map_err(|_| AppError::new("CRYPTO_ERROR", "Recovery KDF failed"))?;
            let rec_wrapped = wrap_recovery_private_key_bundle(&keys, &rec_wrap_key)
                .map_err(|_| AppError::new("CRYPTO_ERROR", "Recovery key wrapping failed"))?;
            let rec_auth_token = derive_recovery_auth_token(&uname, &rec_bytes)
                .map_err(|_| AppError::new("CRYPTO_ERROR", "Recovery auth token failed"))?;
            Ok::<_, AppError>((formatted, rec_wrapped, rec_salt.to_vec(), rec_auth_token))
        })
        .await
        .map_err(|_| AppError::new("CRYPTO_ERROR", "Recovery generation task failed"))??;

    let updated_at = state
        .supabase
        .rpc_set_recovery_key_backup(
            &sess.supabase_access_token,
            sess.user_id,
            &rec_wrapped,
            &rec_salt,
            &rec_auth_token,
        )
        .await?;

    Ok(GeneratedRecoveryKeyDto {
        recovery_key: formatted_key.to_string(),
        updated_at,
    })
}

#[tauri::command]
pub async fn auth_generate_recovery_key(
    state: State<'_, AppState>,
    current_password: String,
) -> Result<GeneratedRecoveryKeyDto, AppError> {
    auth_generate_recovery_key_core(&state, &current_password).await
}

pub async fn auth_recover_account_hydrated_core(
    state: &AppState,
    username: &str,
    recovery_key: &str,
    new_password: &str,
) -> Result<SessionRestoreDto, AppError> {
    let username = validate_username(username)?;
    validate_password(new_password)?;

    let rec_bytes = parse_recovery_key(recovery_key).map_err(|_| {
        AppError::new(
            "INVALID_RECOVERY_KEY",
            "Recovery key is invalid or account recovery is unavailable.",
        )
    })?;
    let rec_auth_token = derive_recovery_auth_token(&username, &rec_bytes)
        .map_err(|_| AppError::new("CRYPTO_ERROR", "Recovery auth derivation failed"))?;

    let (recovered_uid, rec_wrapped, rec_salt) = state
        .supabase
        .rpc_fetch_recovery_backup(&username, &rec_auth_token)
        .await
        .map_err(|err| match err {
            SupabaseError::Forbidden(_) => AppError::new(
                "RECOVERY_RATE_LIMITED",
                "Too many failed recovery attempts. Try again in 15 minutes.",
            ),
            SupabaseError::AuthRejected(_) => AppError::new(
                "INVALID_RECOVERY_KEY",
                "Recovery key is invalid or account recovery is unavailable.",
            ),
            other => AppError::from(other),
        })?;

    let uname = username.clone();
    let new_pw = new_password.to_string();
    let (keys, new_auth_pw, new_wrapped, new_salt) = tokio::task::spawn_blocking(move || {
        let rec_wrap_key = derive_recovery_wrapping_key(&rec_bytes, &rec_salt)
            .map_err(|_| AppError::new("INVALID_RECOVERY_KEY", "Recovery key is invalid."))?;
        let keys = unwrap_recovery_private_key_bundle(&rec_wrapped, &rec_wrap_key).map_err(|_| {
            AppError::new(
                "INVALID_RECOVERY_KEY",
                "Recovery key is invalid or backup integrity check failed.",
            )
        })?;
        let new_salt = generate_kdf_salt();
        let new_wrap_key = derive_key_wrapping_key(&new_pw, &new_salt)
            .map_err(|_| AppError::new("CRYPTO_ERROR", "Key wrapping derivation failed"))?;
        let new_wrapped = wrap_private_key_bundle(&keys, &new_wrap_key)
            .map_err(|_| AppError::new("CRYPTO_ERROR", "Private key wrapping failed"))?;
        let new_auth_pw = derive_supabase_auth_password(&uname, &new_pw)
            .map(Zeroizing::new)
            .map_err(|_| AppError::new("CRYPTO_ERROR", "Credential derivation failed"))?;
        Ok::<_, AppError>((keys, new_auth_pw, new_wrapped, new_salt.to_vec()))
    })
    .await
    .map_err(|_| AppError::new("CRYPTO_ERROR", "Recovery KDF task failed"))??;

    state
        .supabase
        .rpc_complete_account_recovery(
            &username,
            &rec_auth_token,
            &new_auth_pw,
            &new_wrapped,
            &new_salt,
        )
        .await
        .map_err(|err| match err {
            SupabaseError::Forbidden(_) => AppError::new(
                "RECOVERY_RATE_LIMITED",
                "Too many failed recovery attempts. Try again in 15 minutes.",
            ),
            SupabaseError::AuthRejected(_) => AppError::new(
                "INVALID_RECOVERY_KEY",
                "Recovery key is invalid or account recovery is unavailable.",
            ),
            other => AppError::from(other),
        })?;

    let preserved_outbox: Vec<crate::platform::dpapi::OutboxEntry> = state
        .active_session()
        .ok()
        .or_else(|| load_session_from_path(&state.session_path).ok().flatten())
        .filter(|s| s.user_id == recovered_uid)
        .map(|s| {
            s.outbox
                .iter()
                .cloned()
                .map(|mut e| {
                    if e.status == crate::platform::dpapi::OutboxStatus::Sending {
                        e.status = crate::platform::dpapi::OutboxStatus::Queued;
                    }
                    e
                })
                .collect()
        })
        .unwrap_or_default();

    let tokens = state.supabase.auth_signin(&username, &new_auth_pw).await?;
    let profile = state
        .supabase
        .get_profile(&tokens.access_token, tokens.user_id)
        .await?;
    verify_profile_public_keys(&keys, &profile)?;

    build_unlocked_session_and_persist(
        state,
        profile,
        tokens.access_token,
        tokens.refresh_token,
        keys,
        new_wrapped,
        new_salt,
        preserved_outbox,
    )
    .await
}

pub async fn auth_recover_account_core(
    state: &AppState,
    username: &str,
    recovery_key: &str,
    new_password: &str,
) -> Result<UserProfileDto, AppError> {
    let dto = auth_recover_account_hydrated_core(state, username, recovery_key, new_password).await?;
    if let Ok(sess) = state.active_session() {
        let share_last = state
            .preferences
            .lock()
            .expect("preferences mutex")
            .share_last_active;
        let _ = state
            .supabase
            .rpc_set_last_active_sharing(&sess.supabase_access_token, sess.user_id, share_last)
            .await;
        let _ = crate::commands::realtime::reconcile_expired_messages_core(state, None).await;
    }
    dto.profile
        .ok_or_else(|| AppError::new("INTERNAL_ERROR", "Missing profile after recovery"))
}

#[tauri::command]
pub async fn auth_recover_account<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    username: String,
    recovery_key: String,
    new_password: String,
) -> Result<SessionRestoreDto, AppError> {
    let dto = auth_recover_account_hydrated_core(&state, &username, &recovery_key, &new_password).await?;
    if let Ok(sess) = state.active_session() {
        connect_realtime_for_session(&app, &state, &sess);
        spawn_post_unlock_housekeeping(app.clone());
    }
    Ok(dto)
}
