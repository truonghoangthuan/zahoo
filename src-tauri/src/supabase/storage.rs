use futures_util::stream;
use uuid::Uuid;
use super::{SupabaseClient, SupabaseError};

const UPLOAD_CHUNK_SIZE: usize = 64 * 1024;
pub const MAX_CHAT_MEDIA_DOWNLOAD_BYTES: usize = 50 * 1024 * 1024 + 65_536;
pub const MAX_AVATAR_DOWNLOAD_BYTES: usize = 5 * 1024 * 1024;

async fn read_bounded_body(
    resp: &mut reqwest::Response,
    max_bytes: usize,
    chunk_timeout: Option<std::time::Duration>,
) -> Result<Vec<u8>, SupabaseError> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            return Err(SupabaseError::InvalidResponse);
        }
    }
    let mut out = Vec::new();
    loop {
        let next = match chunk_timeout {
            Some(dur) => tokio::time::timeout(dur, resp.chunk())
                .await
                .map_err(|_| SupabaseError::NetworkError)?,
            None => resp.chunk().await,
        };
        match next {
            Ok(Some(chunk)) => {
                if out.len().saturating_add(chunk.len()) > max_bytes {
                    return Err(SupabaseError::InvalidResponse);
                }
                out.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => return Err(SupabaseError::NetworkError),
        }
    }
    Ok(out)
}

pub fn validate_storage_object_path(object_path: &str) -> Result<(), SupabaseError> {
    if object_path.is_empty()
        || object_path.starts_with('/')
        || object_path.ends_with('/')
        || object_path.chars().any(|c| c.is_control() || matches!(c, '\\' | '?' | '#'))
    {
        return Err(SupabaseError::Forbidden("invalid storage object path"));
    }
    if object_path
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(SupabaseError::Forbidden("invalid storage object path"));
    }
    Ok(())
}

pub fn is_canonical_message_media_path(
    conversation_id: Uuid,
    message_id: Uuid,
    object_path: &str,
) -> bool {
    object_path == format!("{conversation_id}/{message_id}.enc")
}

fn check_local_group_avatar_access(
    store: &super::LocalLoopbackStore,
    access_token: &str,
    object_path: &str,
) -> Result<(), SupabaseError> {
    let mut parts = object_path.split('/');
    if parts.next() != Some("groups") {
        return Ok(());
    }
    let Some(conv_id) = parts.next().and_then(|s| uuid::Uuid::parse_str(s).ok()) else {
        return Err(SupabaseError::Forbidden("invalid group avatar path"));
    };
    let Some(uid) = access_token
        .strip_prefix("local-access-")
        .and_then(|s| uuid::Uuid::parse_str(s).ok())
    else {
        return Err(SupabaseError::Forbidden("not authenticated"));
    };
    let is_member = store
        .members
        .iter()
        .any(|m| m.conversation_id == conv_id && m.user_id == uid);
    if !is_member {
        return Err(SupabaseError::Forbidden("NOT_A_MEMBER"));
    }
    Ok(())
}

impl SupabaseClient {
    pub async fn upload_storage_object(
        &self,
        access_token: &str,
        bucket: &str,
        object_path: &str,
        content_type: &str,
        bytes: Vec<u8>,
    ) -> Result<(), SupabaseError> {
        validate_storage_object_path(object_path)?;
        if let Some(cfg) = &self.config {
            let url = format!("{}/storage/v1/object/{}/{}", cfg.url, bucket, object_path);
            if bucket == "chat-media" {
                let inactivity = self.timeouts.media_inactivity_timeout;
                let total_cap = self.timeouts.media_total_timeout;
                let content_len = bytes.len() as u64;
                let (tx, mut rx) =
                    tokio::sync::mpsc::channel::<Result<Vec<u8>, std::io::Error>>(2);

                let producer = tokio::spawn(async move {
                    for chunk in bytes.chunks(UPLOAD_CHUNK_SIZE) {
                        match tokio::time::timeout(inactivity, tx.send(Ok(chunk.to_vec()))).await {
                            Ok(Ok(())) => {}
                            Ok(Err(_)) => return Ok::<_, SupabaseError>(()),
                            Err(_) => return Err(SupabaseError::NetworkError),
                        }
                    }
                    Ok(())
                });

                let body_stream = stream::poll_fn(move |cx| rx.poll_recv(cx));
                let req_fut = self
                    .media_http
                    .post(&url)
                    .header("apikey", &cfg.anon_key)
                    .header("x-upsert", "true")
                    .header("Content-Type", content_type)
                    .header("Content-Length", content_len)
                    .bearer_auth(access_token)
                    .body(reqwest::Body::wrap_stream(body_stream))
                    .send();

                let resp = tokio::time::timeout(total_cap, async move {
                    tokio::pin!(producer);
                    tokio::pin!(req_fut);
                    let mut producer_done = false;
                    loop {
                        tokio::select! {
                            res = &mut producer, if !producer_done => {
                                producer_done = true;
                                match res {
                                    Ok(Ok(())) => {}
                                    Ok(Err(e)) => return Err(e),
                                    Err(_) => return Err(SupabaseError::NetworkError),
                                }
                            }
                            resp_res = &mut req_fut => {
                                return resp_res.map_err(|_| SupabaseError::NetworkError);
                            }
                        }
                    }
                })
                .await
                .map_err(|_| SupabaseError::NetworkError)??;

                if !resp.status().is_success() {
                    return Err(SupabaseError::InvalidResponse);
                }
                return Ok(());
            }

            let resp = self
                .http
                .post(&url)
                .header("apikey", &cfg.anon_key)
                .header("x-upsert", "true")
                .header("Content-Type", content_type)
                .bearer_auth(access_token)
                .body(bytes)
                .send()
                .await
                .map_err(|_| SupabaseError::NetworkError)?;
            if !resp.status().is_success() {
                return Err(SupabaseError::InvalidResponse);
            }
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        match bucket {
            "avatars" => {
                check_local_group_avatar_access(&store, access_token, object_path)?;
                store.avatars.insert(object_path.to_string(), bytes);
            }
            "chat-media" => {
                if let (Some(conv_id), Some(uid)) = (
                    object_path
                        .split('/')
                        .next()
                        .and_then(|s| uuid::Uuid::parse_str(s).ok()),
                    access_token
                        .strip_prefix("local-access-")
                        .and_then(|s| uuid::Uuid::parse_str(s).ok()),
                ) {
                    if super::postgrest::is_direct_conversation_blocked(&store, conv_id, uid) {
                        return Err(SupabaseError::Forbidden("direct conversation is blocked"));
                    }
                }
                store.chat_media.insert(object_path.to_string(), bytes);
            }
            _ => return Err(SupabaseError::NotFound("bucket")),
        }
        Ok(())
    }

    pub async fn download_storage_object(
        &self,
        access_token: &str,
        bucket: &str,
        object_path: &str,
    ) -> Result<Vec<u8>, SupabaseError> {
        validate_storage_object_path(object_path)?;
        if let Some(cfg) = &self.config {
            let url = format!("{}/storage/v1/object/{}/{}", cfg.url, bucket, object_path);
            if bucket == "chat-media" {
                let inactivity = self.timeouts.media_inactivity_timeout;
                let total_cap = self.timeouts.media_total_timeout;
                return tokio::time::timeout(total_cap, async {
                    let mut resp = tokio::time::timeout(
                        inactivity,
                        self.media_http
                            .get(&url)
                            .header("apikey", &cfg.anon_key)
                            .bearer_auth(access_token)
                            .send(),
                    )
                    .await
                    .map_err(|_| SupabaseError::NetworkError)?
                    .map_err(|_| SupabaseError::NetworkError)?;
                    if !resp.status().is_success() {
                        return Err(SupabaseError::NotFound("storage object"));
                    }
                    read_bounded_body(&mut resp, MAX_CHAT_MEDIA_DOWNLOAD_BYTES, Some(inactivity))
                        .await
                })
                .await
                .map_err(|_| SupabaseError::NetworkError)?;
            }

            let mut resp = self
                .http
                .get(&url)
                .header("apikey", &cfg.anon_key)
                .bearer_auth(access_token)
                .send()
                .await
                .map_err(|_| SupabaseError::NetworkError)?;
            if !resp.status().is_success() {
                return Err(SupabaseError::NotFound("storage object"));
            }
            return read_bounded_body(&mut resp, MAX_AVATAR_DOWNLOAD_BYTES, None).await;
        }

        let store = self.local_store.lock().expect("local store lock");
        match bucket {
            "avatars" => {
                check_local_group_avatar_access(&store, access_token, object_path)?;
                store
                    .avatars
                    .get(object_path)
                    .cloned()
                    .ok_or(SupabaseError::NotFound("avatar"))
            }
            "chat-media" => {
                if let Some(uid) = access_token
                    .strip_prefix("local-access-")
                    .and_then(|s| uuid::Uuid::parse_str(s).ok())
                {
                    let conv_id = object_path
                        .split('/')
                        .next()
                        .and_then(|s| uuid::Uuid::parse_str(s).ok())
                        .ok_or(SupabaseError::Forbidden("invalid media path"))?;
                    let is_member = store
                        .members
                        .iter()
                        .any(|m| m.conversation_id == conv_id && m.user_id == uid);
                    if !is_member {
                        return Err(SupabaseError::Forbidden("NOT_A_MEMBER"));
                    }
                }
                store
                    .chat_media
                    .get(object_path)
                    .cloned()
                    .ok_or(SupabaseError::NotFound("media object"))
            }
            _ => Err(SupabaseError::NotFound("bucket")),
        }
    }

    pub async fn delete_storage_object(
        &self,
        access_token: &str,
        bucket: &str,
        object_path: &str,
    ) -> Result<(), SupabaseError> {
        validate_storage_object_path(object_path)?;
        if let Some(cfg) = &self.config {
            let url = format!("{}/storage/v1/object/{}/{}", cfg.url, bucket, object_path);
            let resp = self
                .http
                .delete(&url)
                .header("apikey", &cfg.anon_key)
                .bearer_auth(access_token)
                .send()
                .await
                .map_err(|_| SupabaseError::NetworkError)?;
            if !resp.status().is_success() && resp.status().as_u16() != 404 {
                return Err(SupabaseError::NetworkError);
            }
            return Ok(());
        }

        let mut store = self.local_store.lock().expect("local store lock");
        match bucket {
            "avatars" => {
                check_local_group_avatar_access(&store, access_token, object_path)?;
                store.avatars.remove(object_path);
            }
            "chat-media" => {
                store.chat_media.remove(object_path);
            }
            _ => {}
        }
        Ok(())
    }
}
