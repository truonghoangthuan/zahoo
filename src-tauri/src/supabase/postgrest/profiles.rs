use chrono::Utc;
use uuid::Uuid;

use super::*;
use crate::supabase::{
    BlockedUserRow, ContactRequestRow,
    ProfileKeyBackupRow, ProfileRow, SupabaseClient, SupabaseError,
};

impl SupabaseClient {
    pub async fn insert_profile(
        &self,
        access_token: &str,
        profile: &ProfileRow,
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            let body = serde_json::json!({
                "id": profile.id,
                "username": profile.username,
                "display_name": profile.display_name,
                "avatar_path": profile.avatar_path,
                "public_enc_key": vec_to_pg_bytea(&profile.public_enc_key),
                "public_sign_key": vec_to_pg_bytea(&profile.public_sign_key),
            });
            let (status, _) = self
                .postgrest_request(reqwest::Method::POST, "profiles", access_token, Some(&body), &[])
                .await?;
            if !status.is_success() {
                return Err(SupabaseError::Conflict("profile creation failed"));
            }
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        store.profiles.insert(profile.id, profile.clone());
        Ok(())
    }

    pub async fn insert_profile_key_backup(
        &self,
        access_token: &str,
        backup: &ProfileKeyBackupRow,
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            let body = serde_json::json!({
                "id": backup.id,
                "wrapped_priv_keys": vec_to_pg_bytea(&backup.wrapped_priv_keys),
                "kdf_salt": vec_to_pg_bytea(&backup.kdf_salt),
            });
            let (status, _) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "profile_key_backups",
                    access_token,
                    Some(&body),
                    &[],
                )
                .await?;
            if !status.is_success() {
                return Err(SupabaseError::Conflict("key backup creation failed"));
            }
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        store.profile_key_backups.insert(backup.id, backup.clone());
        Ok(())
    }

    pub async fn get_profile_key_backup(
        &self,
        access_token: &str,
        user_id: Uuid,
    ) -> Result<ProfileKeyBackupRow, SupabaseError> {
        if self.config.is_some() {
            let text = self
                .postgrest_exec(
                    reqwest::Method::GET,
                    &format!("profile_key_backups?id=eq.{user_id}"),
                    access_token,
                    None,
                    &[],
                    SupabaseError::NotFound("key backup"),
                )
                .await?;
            let mut rows: Vec<RemoteProfileKeyBackupDto> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            let row = rows.pop().ok_or(SupabaseError::NotFound("key backup"))?;
            return row.try_into();
        }

        let store = self.local_store.lock().expect("local store lock");
        store
            .profile_key_backups
            .get(&user_id)
            .cloned()
            .ok_or(SupabaseError::NotFound("key backup"))
    }

    pub async fn rpc_set_recovery_key_backup(
        &self,
        access_token: &str,
        user_id: Uuid,
        recovery_wrapped_priv_keys: &[u8],
        recovery_kdf_salt: &[u8],
        recovery_auth_token: &str,
    ) -> Result<chrono::DateTime<Utc>, SupabaseError> {
        if self.config.is_some() {
            let body = serde_json::json!({
                "p_recovery_wrapped_priv_keys": vec_to_pg_bytea(recovery_wrapped_priv_keys),
                "p_recovery_kdf_salt": vec_to_pg_bytea(recovery_kdf_salt),
                "p_recovery_auth_token": recovery_auth_token,
            });
            let text = self
                .postgrest_exec(
                    reqwest::Method::POST,
                    "rpc/set_recovery_key_backup",
                    access_token,
                    Some(&body),
                    &[],
                    SupabaseError::InvalidResponse,
                )
                .await?;
            let ts: chrono::DateTime<Utc> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            return Ok(ts);
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let row = store
            .profile_key_backups
            .get_mut(&user_id)
            .ok_or(SupabaseError::NotFound("key backup"))?;
        let now = Utc::now();
        row.recovery_wrapped_priv_keys = Some(recovery_wrapped_priv_keys.to_vec());
        row.recovery_kdf_salt = Some(recovery_kdf_salt.to_vec());
        row.recovery_auth_hash = Some(recovery_auth_token.to_string());
        row.recovery_updated_at = Some(now);
        row.recovery_failed_attempts = 0;
        row.recovery_locked_until = None;
        Ok(now)
    }

    pub async fn rpc_get_recovery_key_status(
        &self,
        access_token: &str,
        user_id: Uuid,
    ) -> Result<(bool, Option<chrono::DateTime<Utc>>), SupabaseError> {
        if self.config.is_some() {
            #[derive(Deserialize)]
            struct StatusRow {
                has_recovery_key: bool,
                updated_at: Option<chrono::DateTime<Utc>>,
            }
            let text = self
                .postgrest_exec(
                    reqwest::Method::POST,
                    "rpc/get_recovery_key_status",
                    access_token,
                    Some(&serde_json::json!({})),
                    &[],
                    SupabaseError::InvalidResponse,
                )
                .await?;
            let mut rows: Vec<StatusRow> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            return Ok(rows
                .pop()
                .map(|r| (r.has_recovery_key, r.updated_at))
                .unwrap_or((false, None)));
        }

        let store = self.local_store.lock().expect("local store lock");
        Ok(store
            .profile_key_backups
            .get(&user_id)
            .map(|r| {
                (
                    r.recovery_auth_hash.is_some() && r.recovery_wrapped_priv_keys.is_some(),
                    r.recovery_updated_at,
                )
            })
            .unwrap_or((false, None)))
    }

    pub async fn rpc_fetch_recovery_backup(
        &self,
        username: &str,
        recovery_auth_token: &str,
    ) -> Result<(Uuid, Vec<u8>, Vec<u8>), SupabaseError> {
        if self.config.is_some() {
            #[derive(Deserialize)]
            struct FetchRow {
                status: String,
                user_id: Option<Uuid>,
                recovery_wrapped_priv_keys: Option<String>,
                recovery_kdf_salt: Option<String>,
            }
            let body = serde_json::json!({
                "p_username": username,
                "p_recovery_auth_token": recovery_auth_token,
            });
            let (status, text) = self
                .postgrest_anon_request(
                    reqwest::Method::POST,
                    "rpc/fetch_recovery_backup",
                    Some(&body),
                    &[],
                )
                .await?;
            if !status.is_success() {
                if text.contains("RECOVERY_RATE_LIMITED") {
                    return Err(SupabaseError::Forbidden("recovery rate limited"));
                }
                return Err(SupabaseError::AuthRejected("invalid recovery key"));
            }
            let mut rows: Vec<FetchRow> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            let row = rows
                .pop()
                .ok_or(SupabaseError::AuthRejected("invalid recovery key"))?;
            match row.status.as_str() {
                "rate_limited" => return Err(SupabaseError::Forbidden("recovery rate limited")),
                "invalid_key" => return Err(SupabaseError::AuthRejected("invalid recovery key")),
                "ok" => {
                    let uid = row.user_id.ok_or(SupabaseError::InvalidResponse)?;
                    let wrapped = row
                        .recovery_wrapped_priv_keys
                        .as_deref()
                        .ok_or(SupabaseError::InvalidResponse)?;
                    let salt = row
                        .recovery_kdf_salt
                        .as_deref()
                        .ok_or(SupabaseError::InvalidResponse)?;
                    return Ok((uid, pg_bytea_to_vec(wrapped)?, pg_bytea_to_vec(salt)?));
                }
                _ => return Err(SupabaseError::InvalidResponse),
            }
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let norm = username.trim().to_ascii_lowercase();
        let Some(target_id) = store
            .profiles
            .values()
            .find(|p| p.username.trim().to_ascii_lowercase() == norm)
            .map(|p| p.id)
        else {
            return Err(SupabaseError::AuthRejected("invalid recovery key"));
        };
        let Some(row) = store.profile_key_backups.get_mut(&target_id) else {
            return Err(SupabaseError::AuthRejected("invalid recovery key"));
        };
        if let Some(until) = row.recovery_locked_until {
            if until > Utc::now() {
                return Err(SupabaseError::Forbidden("recovery rate limited"));
            }
            row.recovery_failed_attempts = 0;
            row.recovery_locked_until = None;
        }
        let (Some(hash), Some(wrapped), Some(salt)) = (
            row.recovery_auth_hash.clone(),
            row.recovery_wrapped_priv_keys.clone(),
            row.recovery_kdf_salt.clone(),
        ) else {
            return Err(SupabaseError::AuthRejected("invalid recovery key"));
        };
        if &hash != recovery_auth_token {
            row.recovery_failed_attempts += 1;
            if row.recovery_failed_attempts >= 5 {
                row.recovery_locked_until = Some(Utc::now() + chrono::Duration::minutes(15));
            }
            return Err(SupabaseError::AuthRejected("invalid recovery key"));
        }
        Ok((target_id, wrapped.clone(), salt.clone()))
    }

    pub async fn rpc_complete_account_recovery(
        &self,
        username: &str,
        recovery_auth_token: &str,
        new_auth_password: &str,
        new_wrapped_priv_keys: &[u8],
        new_kdf_salt: &[u8],
    ) -> Result<Uuid, SupabaseError> {
        if self.config.is_some() {
            #[derive(Deserialize)]
            struct CompleteRow {
                status: String,
                user_id: Option<Uuid>,
            }
            let body = serde_json::json!({
                "p_username": username,
                "p_recovery_auth_token": recovery_auth_token,
                "p_new_auth_password": new_auth_password,
                "p_new_wrapped_priv_keys": vec_to_pg_bytea(new_wrapped_priv_keys),
                "p_new_kdf_salt": vec_to_pg_bytea(new_kdf_salt),
            });
            let (status, text) = self
                .postgrest_anon_request(
                    reqwest::Method::POST,
                    "rpc/complete_account_recovery",
                    Some(&body),
                    &[],
                )
                .await?;
            if !status.is_success() {
                if text.contains("RECOVERY_RATE_LIMITED") {
                    return Err(SupabaseError::Forbidden("recovery rate limited"));
                }
                return Err(SupabaseError::AuthRejected("invalid recovery key"));
            }
            let mut rows: Vec<CompleteRow> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            let row = rows
                .pop()
                .ok_or(SupabaseError::AuthRejected("invalid recovery key"))?;
            match row.status.as_str() {
                "rate_limited" => return Err(SupabaseError::Forbidden("recovery rate limited")),
                "invalid_key" => return Err(SupabaseError::AuthRejected("invalid recovery key")),
                "ok" => return row.user_id.ok_or(SupabaseError::InvalidResponse),
                _ => return Err(SupabaseError::InvalidResponse),
            }
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let norm = username.trim().to_ascii_lowercase();
        let Some(target_id) = store
            .profiles
            .values()
            .find(|p| p.username.trim().to_ascii_lowercase() == norm)
            .map(|p| p.id)
        else {
            return Err(SupabaseError::AuthRejected("invalid recovery key"));
        };
        {
            let Some(row) = store.profile_key_backups.get_mut(&target_id) else {
                return Err(SupabaseError::AuthRejected("invalid recovery key"));
            };
            if let Some(until) = row.recovery_locked_until {
                if until > Utc::now() {
                    return Err(SupabaseError::Forbidden("recovery rate limited"));
                }
                row.recovery_failed_attempts = 0;
                row.recovery_locked_until = None;
            }
            if row.recovery_auth_hash.as_deref() != Some(recovery_auth_token) {
                row.recovery_failed_attempts += 1;
                if row.recovery_failed_attempts >= 5 {
                    row.recovery_locked_until = Some(Utc::now() + chrono::Duration::minutes(15));
                }
                return Err(SupabaseError::AuthRejected("invalid recovery key"));
            }
            row.wrapped_priv_keys = new_wrapped_priv_keys.to_vec();
            row.kdf_salt = new_kdf_salt.to_vec();
            row.recovery_failed_attempts = 0;
            row.recovery_locked_until = None;
            row.updated_at = Utc::now();
        }
        store
            .auth_passwords
            .insert(norm, (target_id, new_auth_password.to_string()));
        Ok(target_id)
    }

    pub async fn rpc_change_account_password(
        &self,
        access_token: &str,
        user_id: Uuid,
        current_auth_password: &str,
        new_auth_password: &str,
        new_wrapped_priv_keys: &[u8],
        new_kdf_salt: &[u8],
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            let body = serde_json::json!({
                "p_current_auth_password": current_auth_password,
                "p_new_auth_password": new_auth_password,
                "p_new_wrapped_priv_keys": vec_to_pg_bytea(new_wrapped_priv_keys),
                "p_new_kdf_salt": vec_to_pg_bytea(new_kdf_salt),
            });
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "rpc/change_account_password",
                    access_token,
                    Some(&body),
                    &[],
                )
                .await?;
            if !status.is_success() {
                if is_auth_error(status.as_u16(), &text) {
                    return Err(SupabaseError::AuthRejected(
                        "session expired, please log in again",
                    ));
                }
                if text.contains("INVALID_CREDENTIALS") || status.as_u16() == 403 {
                    return Err(SupabaseError::AuthRejected(
                        "current password is incorrect",
                    ));
                }
                if text.contains("KEY_BACKUP_NOT_FOUND") {
                    return Err(SupabaseError::NotFound("key backup"));
                }
                return Err(SupabaseError::InvalidResponse);
            }
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let norm_username = store
            .profiles
            .get(&user_id)
            .map(|p| p.username.trim().to_ascii_lowercase())
            .or_else(|| {
                store
                    .auth_passwords
                    .iter()
                    .find(|(_, (uid, _))| *uid == user_id)
                    .map(|(k, _)| k.clone())
            })
            .ok_or(SupabaseError::AuthRejected("current password is incorrect"))?;
        let matches = store
            .auth_passwords
            .get(&norm_username)
            .is_some_and(|(uid, pw)| *uid == user_id && pw == current_auth_password);
        if !matches {
            return Err(SupabaseError::AuthRejected("current password is incorrect"));
        }
        let Some(backup) = store.profile_key_backups.get_mut(&user_id) else {
            return Err(SupabaseError::NotFound("key backup"));
        };
        backup.wrapped_priv_keys = new_wrapped_priv_keys.to_vec();
        backup.kdf_salt = new_kdf_salt.to_vec();
        backup.updated_at = Utc::now();
        store
            .auth_passwords
            .insert(norm_username, (user_id, new_auth_password.to_string()));
        Ok(())
    }

    pub async fn get_profile(
        &self,
        access_token: &str,
        user_id: Uuid,
    ) -> Result<ProfileRow, SupabaseError> {
        if self.config.is_some() {
            let text = self
                .postgrest_exec(
                    reqwest::Method::GET,
                    &format!("profiles?id=eq.{user_id}"),
                    access_token,
                    None,
                    &[],
                    SupabaseError::NotFound("profile"),
                )
                .await?;
            let mut rows: Vec<RemoteProfileDto> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            let row = rows.pop().ok_or(SupabaseError::NotFound("profile"))?;
            return row.try_into();
        }

        let store = self.local_store.lock().expect("local store lock");
        store
            .profiles
            .get(&user_id)
            .cloned()
            .ok_or(SupabaseError::NotFound("profile"))
    }

    pub async fn update_profile(
        &self,
        access_token: &str,
        user_id: Uuid,
        display_name: Option<&str>,
        avatar_path: Option<&str>,
    ) -> Result<ProfileRow, SupabaseError> {
        if self.config.is_some() {
            let mut patch = serde_json::Map::new();
            if let Some(dn) = display_name {
                patch.insert("display_name".into(), serde_json::json!(dn));
            }
            if let Some(ap) = avatar_path {
                patch.insert("avatar_path".into(), serde_json::json!(ap));
            }
            patch.insert("updated_at".into(), serde_json::json!(Utc::now()));
            let body = serde_json::Value::Object(patch);
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::PATCH,
                    &format!("profiles?id=eq.{user_id}"),
                    access_token,
                    Some(&body),
                    &[("Prefer", "return=representation")],
                )
                .await?;
            if !status.is_success() {
                return Err(SupabaseError::InvalidResponse);
            }
            let mut rows: Vec<RemoteProfileDto> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            let row = rows.pop().ok_or(SupabaseError::NotFound("profile"))?;
            return row.try_into();
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let prof = store
            .profiles
            .get_mut(&user_id)
            .ok_or(SupabaseError::NotFound("profile"))?;
        if let Some(dn) = display_name {
            prof.display_name = dn.to_string();
        }
        if let Some(ap) = avatar_path {
            prof.avatar_path = Some(ap.to_string());
        }
        prof.updated_at = Utc::now();
        Ok(prof.clone())
    }

    pub async fn rpc_send_contact_request(
        &self,
        access_token: &str,
        caller_id: Uuid,
        target_username: &str,
    ) -> Result<(bool, ProfileRow), SupabaseError> {
        if self.config.is_some() {
            #[derive(Deserialize)]
            struct SendContactResp {
                status: String,
                profile: RemoteProfileDto,
            }
            let body = serde_json::json!({ "target_username": target_username });
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "rpc/send_contact_request",
                    access_token,
                    Some(&body),
                    &[],
                )
                .await?;
            let status_code = status.as_u16();
            if status_code == 404 {
                return Err(SupabaseError::NotFound("No user found"));
            }
            if !status.is_success() {
                if is_auth_error(status_code, &text) {
                    return Err(SupabaseError::AuthRejected(
                        "session expired, please log in again",
                    ));
                }
                if text.contains("USER_NOT_FOUND") {
                    return Err(SupabaseError::NotFound("No user found"));
                }
                if text.contains("CANNOT_ADD_SELF") {
                    return Err(SupabaseError::Conflict("cannot add yourself as a contact"));
                }
                if text.contains("CONTACT_BLOCKED") || status_code == 403 {
                    return Err(SupabaseError::Forbidden("cannot send contact request"));
                }
                return Err(SupabaseError::InvalidResponse);
            }
            let dto: SendContactResp =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            let accepted = dto.status == "accepted";
            let profile: ProfileRow = dto.profile.try_into()?;
            return Ok((accepted, profile));
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let normalized = target_username.trim().to_ascii_lowercase();
        let target = store
            .profiles
            .values()
            .find(|p| p.username.to_ascii_lowercase() == normalized)
            .cloned()
            .ok_or(SupabaseError::NotFound("No user found"))?;

        if target.id == caller_id {
            return Err(SupabaseError::Conflict("cannot add yourself as a contact"));
        }
        if is_blocked_between(&store, caller_id, target.id) {
            return Err(SupabaseError::Forbidden("cannot send contact request"));
        }

        if store
            .contacts
            .get(&caller_id)
            .is_some_and(|list| list.contains(&target.id))
        {
            return Ok((true, target));
        }

        let has_reverse = store
            .contact_requests
            .iter()
            .any(|r| r.requester_id == target.id && r.recipient_id == caller_id);
        if has_reverse {
            store.contact_requests.retain(|r| {
                !((r.requester_id == target.id && r.recipient_id == caller_id)
                    || (r.requester_id == caller_id && r.recipient_id == target.id))
            });
            let entry_a = store.contacts.entry(caller_id).or_default();
            if !entry_a.contains(&target.id) {
                entry_a.push(target.id);
            }
            let entry_b = store.contacts.entry(target.id).or_default();
            if !entry_b.contains(&caller_id) {
                entry_b.push(caller_id);
            }
            return Ok((true, target));
        }

        if !store
            .contact_requests
            .iter()
            .any(|r| r.requester_id == caller_id && r.recipient_id == target.id)
        {
            store.contact_requests.push(ContactRequestRow {
                requester_id: caller_id,
                recipient_id: target.id,
                created_at: Utc::now(),
            });
        }
        Ok((false, target))
    }

    pub async fn rpc_respond_contact_request(
        &self,
        access_token: &str,
        caller_id: Uuid,
        requester_id: Uuid,
        accept: bool,
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            let body = serde_json::json!({
                "p_requester_id": requester_id,
                "p_action": if accept { "accept" } else { "decline" },
            });
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "rpc/respond_contact_request",
                    access_token,
                    Some(&body),
                    &[],
                )
                .await?;
            if !status.is_success() {
                let status_code = status.as_u16();
                if is_auth_error(status_code, &text) {
                    return Err(SupabaseError::AuthRejected(
                        "session expired, please log in again",
                    ));
                }
                if text.contains("REQUEST_NOT_FOUND") || status_code == 404 {
                    return Err(SupabaseError::NotFound("contact request not found"));
                }
                if text.contains("CONTACT_BLOCKED") || status_code == 403 {
                    return Err(SupabaseError::Forbidden("cannot accept contact request"));
                }
                return Err(SupabaseError::InvalidResponse);
            }
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let exists = store
            .contact_requests
            .iter()
            .any(|r| r.requester_id == requester_id && r.recipient_id == caller_id);
        if !exists {
            return Err(SupabaseError::NotFound("contact request not found"));
        }
        store.contact_requests.retain(|r| {
            !((r.requester_id == requester_id && r.recipient_id == caller_id)
                || (r.requester_id == caller_id && r.recipient_id == requester_id))
        });
        if accept {
            if is_blocked_between(&store, caller_id, requester_id) {
                return Err(SupabaseError::Forbidden("cannot accept contact request"));
            }
            let entry_a = store.contacts.entry(caller_id).or_default();
            if !entry_a.contains(&requester_id) {
                entry_a.push(requester_id);
            }
            let entry_b = store.contacts.entry(requester_id).or_default();
            if !entry_b.contains(&caller_id) {
                entry_b.push(caller_id);
            }
        }
        Ok(())
    }

    pub async fn rpc_cancel_contact_request(
        &self,
        access_token: &str,
        caller_id: Uuid,
        recipient_id: Uuid,
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            let body = serde_json::json!({ "p_recipient_id": recipient_id });
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "rpc/cancel_contact_request",
                    access_token,
                    Some(&body),
                    &[],
                )
                .await?;
            if !status.is_success() {
                let status_code = status.as_u16();
                if is_auth_error(status_code, &text) {
                    return Err(SupabaseError::AuthRejected(
                        "session expired, please log in again",
                    ));
                }
                if text.contains("REQUEST_NOT_FOUND") || status_code == 404 {
                    return Err(SupabaseError::NotFound("contact request not found"));
                }
                return Err(SupabaseError::InvalidResponse);
            }
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let before = store.contact_requests.len();
        store
            .contact_requests
            .retain(|r| !(r.requester_id == caller_id && r.recipient_id == recipient_id));
        if store.contact_requests.len() == before {
            return Err(SupabaseError::NotFound("contact request not found"));
        }
        Ok(())
    }

    pub async fn rpc_remove_contact(
        &self,
        access_token: &str,
        caller_id: Uuid,
        contact_id: Uuid,
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            self.postgrest_exec(
                reqwest::Method::POST,
                "rpc/remove_contact",
                access_token,
                Some(&serde_json::json!({ "p_contact_id": contact_id })),
                &[],
                SupabaseError::InvalidResponse,
            )
            .await?;
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        if let Some(list) = store.contacts.get_mut(&caller_id) {
            list.retain(|id| *id != contact_id);
        }
        if let Some(list) = store.contacts.get_mut(&contact_id) {
            list.retain(|id| *id != caller_id);
        }
        store.contact_requests.retain(|r| {
            !((r.requester_id == caller_id && r.recipient_id == contact_id)
                || (r.requester_id == contact_id && r.recipient_id == caller_id))
        });
        Ok(())
    }

    pub async fn rpc_block_user(
        &self,
        access_token: &str,
        caller_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            let body = serde_json::json!({ "p_target_user_id": target_user_id });
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "rpc/block_user",
                    access_token,
                    Some(&body),
                    &[],
                )
                .await?;
            if !status.is_success() {
                if is_auth_error(status.as_u16(), &text) {
                    return Err(SupabaseError::AuthRejected(
                        "session expired, please log in again",
                    ));
                }
                if text.contains("CANNOT_BLOCK_SELF") {
                    return Err(SupabaseError::Conflict("cannot block yourself"));
                }
                return Err(SupabaseError::InvalidResponse);
            }
            return Ok(());
        }

        if target_user_id == caller_id {
            return Err(SupabaseError::Conflict("cannot block yourself"));
        }
        let mut store = self.local_store.lock().expect("local store lock");
        if !store
            .blocked_users
            .iter()
            .any(|b| b.blocker_id == caller_id && b.blocked_id == target_user_id)
        {
            store.blocked_users.push(BlockedUserRow {
                blocker_id: caller_id,
                blocked_id: target_user_id,
                created_at: Utc::now(),
            });
        }
        if let Some(list) = store.contacts.get_mut(&caller_id) {
            list.retain(|id| *id != target_user_id);
        }
        if let Some(list) = store.contacts.get_mut(&target_user_id) {
            list.retain(|id| *id != caller_id);
        }
        store.contact_requests.retain(|r| {
            !((r.requester_id == caller_id && r.recipient_id == target_user_id)
                || (r.requester_id == target_user_id && r.recipient_id == caller_id))
        });
        Ok(())
    }

    pub async fn rpc_unblock_user(
        &self,
        access_token: &str,
        caller_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            self.postgrest_exec(
                reqwest::Method::POST,
                "rpc/unblock_user",
                access_token,
                Some(&serde_json::json!({ "p_target_user_id": target_user_id })),
                &[],
                SupabaseError::InvalidResponse,
            )
            .await?;
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        store
            .blocked_users
            .retain(|b| !(b.blocker_id == caller_id && b.blocked_id == target_user_id));
        Ok(())
    }

    pub async fn list_contact_requests(
        &self,
        access_token: &str,
        caller_id: Uuid,
    ) -> Result<Vec<ContactRequestRow>, SupabaseError> {
        if self.config.is_some() {
            return self
                .postgrest_get_json(
                    &format!(
                        "contact_requests?or=(requester_id.eq.{caller_id},recipient_id.eq.{caller_id})&order=created_at.desc"
                    ),
                    access_token,
                    &[],
                )
                .await;
        }

        let store = self.local_store.lock().expect("local store lock");
        let mut rows: Vec<ContactRequestRow> = store
            .contact_requests
            .iter()
            .filter(|r| r.requester_id == caller_id || r.recipient_id == caller_id)
            .cloned()
            .collect();
        rows.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        Ok(rows)
    }

    pub async fn list_blocked_users(
        &self,
        access_token: &str,
        caller_id: Uuid,
    ) -> Result<Vec<BlockedUserRow>, SupabaseError> {
        if self.config.is_some() {
            return self
                .postgrest_get_json(
                    &format!("blocked_users?blocker_id=eq.{caller_id}&order=created_at.desc"),
                    access_token,
                    &[],
                )
                .await;
        }

        let store = self.local_store.lock().expect("local store lock");
        let mut rows: Vec<BlockedUserRow> = store
            .blocked_users
            .iter()
            .filter(|b| b.blocker_id == caller_id)
            .cloned()
            .collect();
        rows.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        Ok(rows)
    }

    pub async fn list_contacts(
        &self,
        access_token: &str,
        caller_id: Uuid,
    ) -> Result<Vec<ProfileRow>, SupabaseError> {
        if self.config.is_some() {
            #[derive(Deserialize)]
            struct ContactJoin {
                contact_id: Uuid,
            }
            let joins: Vec<ContactJoin> = self
                .postgrest_get_paginated(
                    &format!(
                        "contacts?user_id=eq.{caller_id}&select=contact_id&order=contact_id.asc"
                    ),
                    access_token,
                )
                .await?;
            if joins.is_empty() {
                return Ok(vec![]);
            }
            let ids: Vec<Uuid> = joins.into_iter().map(|j| j.contact_id).collect();
            return self.get_profiles_by_ids(access_token, &ids).await;
        }

        let store = self.local_store.lock().expect("local store lock");
        let ids = store.contacts.get(&caller_id).cloned().unwrap_or_default();
        Ok(ids
            .into_iter()
            .filter_map(|id| store.profiles.get(&id).cloned())
            .collect())
    }

    pub async fn rpc_set_last_active_sharing(
        &self,
        access_token: &str,
        caller_id: Uuid,
        enabled: bool,
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            self.postgrest_exec(
                reqwest::Method::POST,
                "rpc/set_last_active_sharing",
                access_token,
                Some(&serde_json::json!({ "p_enabled": enabled })),
                &[],
                SupabaseError::InvalidResponse,
            )
            .await?;
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let prof = store
            .profiles
            .get_mut(&caller_id)
            .ok_or(SupabaseError::NotFound("profile"))?;
        let now = Utc::now();
        prof.share_last_active = enabled;
        prof.last_active_at = if enabled { Some(now) } else { None };
        prof.updated_at = now;
        Ok(())
    }

    pub async fn rpc_touch_last_active(
        &self,
        access_token: &str,
        caller_id: Uuid,
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            self.postgrest_exec(
                reqwest::Method::POST,
                "rpc/touch_last_active",
                access_token,
                Some(&serde_json::json!({})),
                &[],
                SupabaseError::InvalidResponse,
            )
            .await?;
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        if let Some(prof) = store.profiles.get_mut(&caller_id) {
            if prof.share_last_active {
                prof.last_active_at = Some(Utc::now());
            }
        }
        Ok(())
    }

}
