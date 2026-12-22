use std::collections::{HashMap, HashSet, VecDeque};
use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use lru::LruCache;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::commands::AppError;
use crate::crypto::aead::AttachmentMetadata;
use crate::state::{IntoZeroizingArcBytes, SingleFlight};

const MAX_CACHE_ENTRIES: usize = 64;
const MAX_CACHE_BYTES: usize = 150 * 1024 * 1024; // 150 MiB ceiling
const MAX_DESCRIPTOR_ENTRIES: usize = 512;
pub const MAX_STAGED_PASTES: usize = 16;
pub const MAX_STAGED_PASTE_BYTES: usize = 150 * 1024 * 1024;
pub const MAX_SINGLE_STAGED_PASTE_BYTES: usize = 52_428_800;

#[derive(Clone)]
pub struct MediaCacheEntry {
    pub mime_type: String,
    pub bytes: Arc<Zeroizing<Vec<u8>>>,
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Clone)]
pub struct MediaDescriptor {
    pub epoch: i32,
    pub media_object_path: String,
    pub attachment: AttachmentMetadata,
    pub expires_at: Option<DateTime<Utc>>,
}

/// Bounded LRU cache storing verified attachment descriptors for lazy on-demand decryption.
pub struct MediaDescriptorCache {
    inner: Mutex<LruCache<String, MediaDescriptor>>,
}

impl Default for MediaDescriptorCache {
    fn default() -> Self {
        Self::new()
    }
}

impl MediaDescriptorCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(LruCache::new(
                NonZeroUsize::new(MAX_DESCRIPTOR_ENTRIES).expect("non-zero"),
            )),
        }
    }

    pub fn insert(&self, conversation_id: Uuid, message_id: Uuid, desc: MediaDescriptor) {
        let key = DecryptedMediaCache::cache_key(conversation_id, message_id);
        let mut guard = self.inner.lock().expect("media descriptor cache mutex");
        guard.put(key, desc);
    }

    pub fn get(&self, conversation_id: Uuid, message_id: Uuid) -> Option<MediaDescriptor> {
        let key = DecryptedMediaCache::cache_key(conversation_id, message_id);
        let mut guard = self.inner.lock().expect("media descriptor cache mutex");
        guard.get(&key).cloned()
    }

    pub fn remove(&self, conversation_id: Uuid, message_id: Uuid) {
        let key = DecryptedMediaCache::cache_key(conversation_id, message_id);
        let mut guard = self.inner.lock().expect("media descriptor cache mutex");
        guard.pop(&key);
    }

    pub fn remove_by_message_id(&self, message_id: Uuid) {
        let suffix = format!("/{message_id}");
        let mut guard = self.inner.lock().expect("media descriptor cache mutex");
        let keys: Vec<String> = guard
            .iter()
            .filter(|(k, _)| k.ends_with(&suffix))
            .map(|(k, _)| k.clone())
            .collect();
        for k in keys {
            guard.pop(&k);
        }
    }

    pub fn remove_conversation(&self, conversation_id: Uuid) {
        let prefix = format!("{conversation_id}/");
        let mut guard = self.inner.lock().expect("media descriptor cache mutex");
        let keys: Vec<String> = guard
            .iter()
            .filter(|(k, _)| k.starts_with(&prefix))
            .map(|(k, _)| k.clone())
            .collect();
        for k in keys {
            guard.pop(&k);
        }
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().expect("media descriptor cache mutex");
        guard.clear();
    }

    pub fn evict_expired(&self, now: DateTime<Utc>) -> Vec<(Uuid, Uuid)> {
        let mut guard = self.inner.lock().expect("media descriptor cache mutex");
        let expired: Vec<String> = guard
            .iter()
            .filter(|(_, d)| d.expires_at.is_some_and(|exp| exp <= now))
            .map(|(k, _)| k.clone())
            .collect();
        let mut out = Vec::with_capacity(expired.len());
        for k in expired {
            guard.pop(&k);
            if let Some((c, m)) = parse_cache_key(&k) {
                out.push((c, m));
            }
        }
        out
    }
}

fn parse_cache_key(key: &str) -> Option<(Uuid, Uuid)> {
    let (c, m) = key.split_once('/')?;
    Some((Uuid::parse_str(c).ok()?, Uuid::parse_str(m).ok()?))
}

struct InnerCache {
    lru: LruCache<String, MediaCacheEntry>,
    total_bytes: usize,
}

/// Thread-safe in-memory LRU cache for decrypted media served via `privatetalk-media://`.
/// Uses `Arc<Zeroizing<Vec<u8>>>` so range requests clone only the pointer and evicted or cleared entries zero memory on drop.
pub struct DecryptedMediaCache {
    inner: Mutex<InnerCache>,
    pub inflight: SingleFlight<(MediaCacheEntry, String)>,
}

impl Default for DecryptedMediaCache {
    fn default() -> Self {
        Self::new()
    }
}

impl DecryptedMediaCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(InnerCache {
                lru: LruCache::new(NonZeroUsize::new(MAX_CACHE_ENTRIES).expect("non-zero")),
                total_bytes: 0,
            }),
            inflight: SingleFlight::new(),
        }
    }

    pub fn cache_key(conversation_id: Uuid, message_id: Uuid) -> String {
        format!("{conversation_id}/{message_id}")
    }

    pub fn insert(
        &self,
        conversation_id: Uuid,
        message_id: Uuid,
        mime_type: String,
        bytes: impl IntoZeroizingArcBytes,
    ) {
        self.insert_with_expiry(conversation_id, message_id, mime_type, bytes, None);
    }

    pub fn insert_with_expiry(
        &self,
        conversation_id: Uuid,
        message_id: Uuid,
        mime_type: String,
        bytes: impl IntoZeroizingArcBytes,
        expires_at: Option<DateTime<Utc>>,
    ) {
        let bytes = bytes.into_zeroizing_arc();
        let key = Self::cache_key(conversation_id, message_id);
        let entry_size = bytes.len();
        if entry_size > MAX_CACHE_BYTES {
            return;
        }

        let mut guard = self.inner.lock().expect("media cache mutex");
        if let Some(prev) = guard.lru.pop(&key) {
            guard.total_bytes = guard.total_bytes.saturating_sub(prev.bytes.len());
        }

        while guard.total_bytes + entry_size > MAX_CACHE_BYTES {
            if let Some((_, evicted)) = guard.lru.pop_lru() {
                guard.total_bytes = guard.total_bytes.saturating_sub(evicted.bytes.len());
            } else {
                break;
            }
        }

        if let Some((_, evicted)) = guard.lru.push(
            key,
            MediaCacheEntry {
                mime_type,
                bytes,
                expires_at,
            },
        ) {
            guard.total_bytes = guard.total_bytes.saturating_sub(evicted.bytes.len());
        }
        guard.total_bytes += entry_size;
    }

    pub fn get(&self, conversation_id: Uuid, message_id: Uuid) -> Option<MediaCacheEntry> {
        let key = Self::cache_key(conversation_id, message_id);
        let mut guard = self.inner.lock().expect("media cache mutex");
        guard.lru.get(&key).cloned()
    }

    pub fn remove(&self, conversation_id: Uuid, message_id: Uuid) {
        let key = Self::cache_key(conversation_id, message_id);
        let mut guard = self.inner.lock().expect("media cache mutex");
        if let Some(removed) = guard.lru.pop(&key) {
            guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes.len());
        }
    }

    pub fn remove_by_message_id(&self, message_id: Uuid) {
        let suffix = format!("/{message_id}");
        let mut guard = self.inner.lock().expect("media cache mutex");
        let keys: Vec<String> = guard
            .lru
            .iter()
            .filter(|(k, _)| k.ends_with(&suffix))
            .map(|(k, _)| k.clone())
            .collect();
        for k in keys {
            if let Some(removed) = guard.lru.pop(&k) {
                guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes.len());
            }
        }
    }

    pub fn remove_conversation(&self, conversation_id: Uuid) {
        let prefix = format!("{conversation_id}/");
        let mut guard = self.inner.lock().expect("media cache mutex");
        let keys: Vec<String> = guard
            .lru
            .iter()
            .filter(|(k, _)| k.starts_with(&prefix))
            .map(|(k, _)| k.clone())
            .collect();
        for k in keys {
            if let Some(removed) = guard.lru.pop(&k) {
                guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes.len());
            }
        }
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().expect("media cache mutex");
        guard.lru.clear();
        guard.total_bytes = 0;
        drop(guard);
        self.inflight.clear();
    }

    pub fn total_bytes(&self) -> usize {
        let guard = self.inner.lock().expect("media cache mutex");
        guard.total_bytes
    }

    pub fn evict_expired(&self, now: DateTime<Utc>) -> Vec<(Uuid, Uuid)> {
        let mut guard = self.inner.lock().expect("media cache mutex");
        let expired: Vec<String> = guard
            .lru
            .iter()
            .filter(|(_, entry)| entry.expires_at.is_some_and(|exp| exp <= now))
            .map(|(k, _)| k.clone())
            .collect();
        let mut out = Vec::with_capacity(expired.len());
        for k in expired {
            if let Some(removed) = guard.lru.pop(&k) {
                guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes.len());
            }
            if let Some((c, m)) = parse_cache_key(&k) {
                out.push((c, m));
            }
        }
        out
    }
}

#[derive(Clone)]
pub struct StagedPasteEntry {
    pub file_name: String,
    pub mime_type: String,
    pub bytes: Zeroizing<Vec<u8>>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Default)]
struct StagedPasteInner {
    entries: HashMap<Uuid, StagedPasteEntry>,
    order: VecDeque<Uuid>,
    reserved: HashSet<Uuid>,
    total_bytes: usize,
}

/// RAII guard releasing an in-flight staged paste reservation unless committed via `commit()`.
pub struct StagedPasteReservation<'a> {
    cache: &'a StagedPasteCache,
    paste_id: Uuid,
    committed: bool,
}

impl StagedPasteReservation<'_> {
    pub fn paste_id(&self) -> Uuid {
        self.paste_id
    }

    pub fn commit(mut self) -> Option<StagedPasteEntry> {
        self.committed = true;
        self.cache.take(self.paste_id)
    }
}

impl Drop for StagedPasteReservation<'_> {
    fn drop(&mut self) {
        if !self.committed {
            self.cache.release_reservation(self.paste_id);
        }
    }
}

/// RAM-only bounded cache of binary-staged pasted attachments (zero disk temp files, zero base64).
pub struct StagedPasteCache {
    inner: Mutex<StagedPasteInner>,
}

impl Default for StagedPasteCache {
    fn default() -> Self {
        Self::new()
    }
}

impl StagedPasteCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(StagedPasteInner::default()),
        }
    }

    pub fn insert(&self, entry: StagedPasteEntry) -> Result<Uuid, AppError> {
        let entry_size = entry.bytes.len();
        if entry_size == 0 {
            return Err(AppError::new(
                "INVALID_ATTACHMENT",
                "Pasted attachment payload is empty.",
            ));
        }
        if entry_size > MAX_SINGLE_STAGED_PASTE_BYTES {
            return Err(AppError::new(
                "PAYLOAD_TOO_LARGE",
                "Attachment exceeds the 50 MB limit.",
            ));
        }
        let mut guard = self.inner.lock().expect("staged paste cache mutex");
        while guard.order.len() >= MAX_STAGED_PASTES {
            let Some(pos) = guard.order.iter().position(|id| !guard.reserved.contains(id)) else {
                return Err(AppError::new(
                    "CONFLICT",
                    "All staged paste slots are currently being enqueued.",
                ));
            };
            if let Some(oldest_id) = guard.order.remove(pos) {
                if let Some(removed) = guard.entries.remove(&oldest_id) {
                    guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes.len());
                }
            }
        }
        if guard.total_bytes + entry_size > MAX_STAGED_PASTE_BYTES {
            return Err(AppError::new(
                "PAYLOAD_TOO_LARGE",
                "Staged paste RAM cache exceeds the 150 MB limit.",
            ));
        }
        let id = Uuid::new_v4();
        guard.total_bytes += entry_size;
        guard.order.push_back(id);
        guard.entries.insert(id, entry);
        Ok(id)
    }

    pub fn take(&self, paste_id: Uuid) -> Option<StagedPasteEntry> {
        let mut guard = self.inner.lock().expect("staged paste cache mutex");
        guard.reserved.remove(&paste_id);
        let removed = guard.entries.remove(&paste_id)?;
        guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes.len());
        guard.order.retain(|id| *id != paste_id);
        Some(removed)
    }

    pub fn get(&self, paste_id: Uuid) -> Option<StagedPasteEntry> {
        let guard = self.inner.lock().expect("staged paste cache mutex");
        guard.entries.get(&paste_id).cloned()
    }

    pub fn try_reserve(
        &self,
        paste_id: Uuid,
    ) -> Result<Option<(StagedPasteEntry, StagedPasteReservation<'_>)>, AppError> {
        let mut guard = self.inner.lock().expect("staged paste cache mutex");
        let Some(entry) = guard.entries.get(&paste_id).cloned() else {
            return Ok(None);
        };
        if !guard.reserved.insert(paste_id) {
            return Err(AppError::new(
                "CONFLICT",
                "Pasted attachment is already being enqueued.",
            ));
        }
        Ok(Some((
            entry,
            StagedPasteReservation {
                cache: self,
                paste_id,
                committed: false,
            },
        )))
    }

    fn release_reservation(&self, paste_id: Uuid) {
        let mut guard = self.inner.lock().expect("staged paste cache mutex");
        guard.reserved.remove(&paste_id);
    }

    pub fn get_bytes(&self, paste_id: Uuid) -> Option<(String, Zeroizing<Vec<u8>>)> {
        let guard = self.inner.lock().expect("staged paste cache mutex");
        guard
            .entries
            .get(&paste_id)
            .map(|entry| (entry.mime_type.clone(), entry.bytes.clone()))
    }

    pub fn remove(&self, paste_id: Uuid) {
        let _ = self.take(paste_id);
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().expect("staged paste cache mutex");
        guard.entries.clear();
        guard.order.clear();
        guard.reserved.clear();
        guard.total_bytes = 0;
    }

    pub fn total_bytes(&self) -> usize {
        self.inner.lock().expect("staged paste cache mutex").total_bytes
    }

    pub fn len(&self) -> usize {
        self.inner.lock().expect("staged paste cache mutex").entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}
