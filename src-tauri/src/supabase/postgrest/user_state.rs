use chrono::{DateTime, Utc};
use serde::Deserialize;
use uuid::Uuid;

use super::*;
use crate::crypto::user_state::EncryptedUserStateEnvelope;
use crate::supabase::{
    PushMutedConversationRow, PushUserSettingsRow, SupabaseClient, SupabaseError,
    UserEncryptedStateRow, UserStateUpsertResult,
};

#[derive(Debug, Deserialize)]
struct RemoteUserEncryptedStateDto {
    user_id: Uuid,
    version: i64,
    nonce: String,
    ciphertext: String,
    signature: String,
    updated_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
struct RemoteUserStateUpsertRowDto {
    applied: bool,
    version: i64,
    nonce: Option<String>,
    ciphertext: Option<String>,
    signature: Option<String>,
    updated_at: Option<DateTime<Utc>>,
}

impl TryFrom<RemoteUserEncryptedStateDto> for UserEncryptedStateRow {
    type Error = SupabaseError;

    fn try_from(v: RemoteUserEncryptedStateDto) -> Result<Self, Self::Error> {
        if v.version < 1 {
            return Err(SupabaseError::InvalidResponse);
        }
        Ok(Self {
            user_id: v.user_id,
            version: v.version as u64,
            nonce: pg_bytea_to_vec(&v.nonce)?,
            ciphertext: pg_bytea_to_vec(&v.ciphertext)?,
            signature: pg_bytea_to_vec(&v.signature)?,
            updated_at: v.updated_at,
        })
    }
}

impl SupabaseClient {
    pub async fn fetch_user_encrypted_state(
        &self,
        access_token: &str,
        user_id: Uuid,
    ) -> Result<Option<UserEncryptedStateRow>, SupabaseError> {
        if self.config.is_some() {
            let query = [
                ("user_id", format!("eq.{user_id}")),
                ("limit", "1".to_string()),
            ];
            let rows: Vec<RemoteUserEncryptedStateDto> = self
                .postgrest_get_query_json("user_encrypted_state", &query, access_token)
                .await?;
            return rows.into_iter().next().map(TryInto::try_into).transpose();
        }

        let store = self.local_store.lock().expect("local store lock");
        Ok(store.user_encrypted_states.get(&user_id).cloned())
    }

    pub async fn upsert_user_encrypted_state(
        &self,
        access_token: &str,
        user_id: Uuid,
        expected_version: u64,
        env: &EncryptedUserStateEnvelope,
    ) -> Result<UserStateUpsertResult, SupabaseError> {
        let expected_i64 =
            i64::try_from(expected_version).map_err(|_| SupabaseError::InvalidResponse)?;

        if self.config.is_some() {
            let body = serde_json::json!({
                "p_expected_version": expected_i64,
                "p_nonce": vec_to_pg_bytea(&env.nonce),
                "p_ciphertext": vec_to_pg_bytea(&env.ciphertext),
                "p_signature": vec_to_pg_bytea(&env.signature),
            });
            let (status, text) = self
                .postgrest_request(
                    reqwest::Method::POST,
                    "rpc/upsert_user_encrypted_state",
                    access_token,
                    Some(&body),
                    &[],
                )
                .await?;
            if is_auth_error(status.as_u16(), &text) {
                return Err(SupabaseError::AuthRejected(
                    "session expired, please log in again",
                ));
            }
            if !status.is_success() {
                return Err(SupabaseError::InvalidResponse);
            }
            let rows: Vec<RemoteUserStateUpsertRowDto> =
                serde_json::from_str(&text).map_err(|_| SupabaseError::InvalidResponse)?;
            let dto = rows.into_iter().next().ok_or(SupabaseError::InvalidResponse)?;
            if dto.version < 0 {
                return Err(SupabaseError::InvalidResponse);
            }
            let version = dto.version as u64;
            let row = if version == 0 {
                None
            } else {
                let (Some(n), Some(c), Some(s), Some(updated_at)) =
                    (dto.nonce, dto.ciphertext, dto.signature, dto.updated_at)
                else {
                    return Err(SupabaseError::InvalidResponse);
                };
                Some(UserEncryptedStateRow {
                    user_id,
                    version,
                    nonce: pg_bytea_to_vec(&n)?,
                    ciphertext: pg_bytea_to_vec(&c)?,
                    signature: pg_bytea_to_vec(&s)?,
                    updated_at,
                })
            };
            return Ok(UserStateUpsertResult {
                applied: dto.applied,
                version,
                row,
            });
        }

        let mut store = self.local_store.lock().expect("local store lock");
        let now = Utc::now();
        match store.user_encrypted_states.get(&user_id).cloned() {
            None => {
                if expected_version == 0 {
                    let row = UserEncryptedStateRow {
                        user_id,
                        version: 1,
                        nonce: env.nonce.to_vec(),
                        ciphertext: env.ciphertext.clone(),
                        signature: env.signature.to_vec(),
                        updated_at: now,
                    };
                    store.user_encrypted_states.insert(user_id, row.clone());
                    Ok(UserStateUpsertResult {
                        applied: true,
                        version: 1,
                        row: Some(row),
                    })
                } else {
                    Ok(UserStateUpsertResult {
                        applied: false,
                        version: 0,
                        row: None,
                    })
                }
            }
            Some(existing) => {
                if existing.version == expected_version {
                    let next_version = expected_version
                        .checked_add(1)
                        .ok_or(SupabaseError::Conflict("VERSION_OVERFLOW"))?;
                    let row = UserEncryptedStateRow {
                        user_id,
                        version: next_version,
                        nonce: env.nonce.to_vec(),
                        ciphertext: env.ciphertext.clone(),
                        signature: env.signature.to_vec(),
                        updated_at: now,
                    };
                    store.user_encrypted_states.insert(user_id, row.clone());
                    Ok(UserStateUpsertResult {
                        applied: true,
                        version: next_version,
                        row: Some(row),
                    })
                } else {
                    Ok(UserStateUpsertResult {
                        applied: false,
                        version: existing.version,
                        row: Some(existing),
                    })
                }
            }
        }
    }

    pub async fn sync_push_muted_conversation(
        &self,
        access_token: &str,
        user_id: Uuid,
        conversation_id: Uuid,
        muted_until: Option<DateTime<Utc>>,
        suppressed: bool,
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            if suppressed {
                let body = serde_json::json!({
                    "user_id": user_id,
                    "conversation_id": conversation_id,
                    "muted_until": muted_until,
                    "updated_at": Utc::now(),
                });
                self.postgrest_exec(
                    reqwest::Method::POST,
                    "push_muted_conversations?on_conflict=user_id,conversation_id",
                    access_token,
                    Some(&body),
                    &[("Prefer", "resolution=merge-duplicates,return=minimal")],
                    SupabaseError::InvalidResponse,
                )
                .await?;
            } else {
                let path = format!(
                    "push_muted_conversations?user_id=eq.{user_id}&conversation_id=eq.{conversation_id}"
                );
                self.postgrest_exec(
                    reqwest::Method::DELETE,
                    &path,
                    access_token,
                    None,
                    &[],
                    SupabaseError::InvalidResponse,
                )
                .await?;
            }
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        if suppressed {
            store.push_muted_conversations.insert(
                (user_id, conversation_id),
                PushMutedConversationRow {
                    user_id,
                    conversation_id,
                    muted_until,
                    updated_at: Utc::now(),
                },
            );
        } else {
            store
                .push_muted_conversations
                .remove(&(user_id, conversation_id));
        }
        Ok(())
    }

    pub async fn sync_push_dnd(
        &self,
        access_token: &str,
        user_id: Uuid,
        dnd_until: Option<DateTime<Utc>>,
    ) -> Result<(), SupabaseError> {
        if self.config.is_some() {
            let body = serde_json::json!({
                "user_id": user_id,
                "dnd_until": dnd_until,
                "updated_at": Utc::now(),
            });
            self.postgrest_exec(
                reqwest::Method::POST,
                "push_user_settings?on_conflict=user_id",
                access_token,
                Some(&body),
                &[("Prefer", "resolution=merge-duplicates,return=minimal")],
                SupabaseError::InvalidResponse,
            )
            .await?;
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        store.push_user_settings.insert(
            user_id,
            PushUserSettingsRow {
                user_id,
                dnd_until,
                updated_at: Utc::now(),
            },
        );
        Ok(())
    }
}
