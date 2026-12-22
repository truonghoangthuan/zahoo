use std::collections::{HashMap, HashSet};
use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use lru::LruCache;
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use uuid::Uuid;
use zeroize::Zeroizing;

pub trait IntoZeroizingArcBytes {
    fn into_zeroizing_arc(self) -> Arc<Zeroizing<Vec<u8>>>;
}

impl IntoZeroizingArcBytes for Arc<Zeroizing<Vec<u8>>> {
    fn into_zeroizing_arc(self) -> Arc<Zeroizing<Vec<u8>>> {
        self
    }
}

impl IntoZeroizingArcBytes for Zeroizing<Vec<u8>> {
    fn into_zeroizing_arc(self) -> Arc<Zeroizing<Vec<u8>>> {
        Arc::new(self)
    }
}

impl IntoZeroizingArcBytes for Vec<u8> {
    fn into_zeroizing_arc(self) -> Arc<Zeroizing<Vec<u8>>> {
        Arc::new(Zeroizing::new(self))
    }
}

use crate::commands::AppError;
use crate::supabase::ProfileRow;

pub mod media_cache;
pub mod search_index;

pub use media_cache::{StagedPasteCache, StagedPasteEntry};

const PROFILE_TTL: Duration = Duration::from_secs(300);
const PROFILE_CACHE_CAP: usize = 512;
const AVATAR_CACHE_CAP: usize = 64;
const AVATAR_CACHE_MAX_BYTES: usize = 32 * 1024 * 1024; // 32 MiB ceiling

type InflightSender<T> = watch::Sender<Option<Result<T, AppError>>>;

pub enum SingleFlightSlot<'a, T: Clone> {
    Leader(SingleFlightLeader<'a, T>),
    Follower(watch::Receiver<Option<Result<T, AppError>>>),
}

pub struct SingleFlightLeader<'a, T: Clone> {
    key: String,
    map: &'a Mutex<HashMap<String, InflightSender<T>>>,
    tx: InflightSender<T>,
    completed: bool,
}

impl<T: Clone> SingleFlightLeader<'_, T> {
    pub fn finish(mut self, res: Result<T, AppError>) {
        self.completed = true;
        {
            let mut guard = self.map.lock().expect("single-flight mutex");
            if guard
                .get(&self.key)
                .is_some_and(|cur| cur.same_channel(&self.tx))
            {
                guard.remove(&self.key);
            }
        }
        let _ = self.tx.send(Some(res));
    }
}

impl<T: Clone> Drop for SingleFlightLeader<'_, T> {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        {
            let mut guard = self.map.lock().expect("single-flight mutex");
            if guard
                .get(&self.key)
                .is_some_and(|cur| cur.same_channel(&self.tx))
            {
                guard.remove(&self.key);
            }
        }
        let _ = self.tx.send(Some(Err(AppError::new(
            "ABORTED",
            "Media fetch was cancelled.",
        ))));
    }
}

/// Coalesces concurrent cache-miss fetches for the same key into a single flight.
pub struct SingleFlight<T: Clone> {
    map: Mutex<HashMap<String, InflightSender<T>>>,
}

impl<T: Clone> Default for SingleFlight<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T: Clone> SingleFlight<T> {
    pub fn new() -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
        }
    }

    pub fn begin(&self, key: &str) -> SingleFlightSlot<'_, T> {
        let mut guard = self.map.lock().expect("single-flight mutex");
        if let Some(tx) = guard.get(key) {
            return SingleFlightSlot::Follower(tx.subscribe());
        }
        let (tx, _rx) = watch::channel(None);
        guard.insert(key.to_string(), tx.clone());
        SingleFlightSlot::Leader(SingleFlightLeader {
            key: key.to_string(),
            map: &self.map,
            tx,
            completed: false,
        })
    }

    pub fn clear(&self) {
        let mut guard = self.map.lock().expect("single-flight mutex");
        guard.clear();
    }

    pub async fn run<F, Fut>(&self, key: &str, work: F) -> Result<T, AppError>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<T, AppError>>,
    {
        match self.begin(key) {
            SingleFlightSlot::Leader(leader) => {
                let res = work().await;
                leader.finish(res.clone());
                res
            }
            SingleFlightSlot::Follower(mut rx) => loop {
                if let Some(res) = rx.borrow().clone() {
                    return res;
                }
                if rx.changed().await.is_err() {
                    return Err(AppError::new("ABORTED", "Concurrent fetch aborted."));
                }
            },
        }
    }
}

#[derive(Clone)]
struct CachedProfile {
    row: ProfileRow,
    fetched_at: Instant,
}

/// Bounded LRU + TTL in-memory cache of public `ProfileRow` entries to avoid N+1 profile queries.
pub struct ProfileCache {
    inner: Mutex<LruCache<Uuid, CachedProfile>>,
}

impl Default for ProfileCache {
    fn default() -> Self {
        Self::new()
    }
}

impl ProfileCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(LruCache::new(
                NonZeroUsize::new(PROFILE_CACHE_CAP).expect("non-zero"),
            )),
        }
    }

    pub fn get(&self, user_id: Uuid) -> Option<ProfileRow> {
        let now = Instant::now();
        let mut guard = self.inner.lock().expect("profile cache mutex");
        let expired = match guard.peek(&user_id) {
            Some(entry) => now.duration_since(entry.fetched_at) >= PROFILE_TTL,
            None => return None,
        };
        if expired {
            guard.pop(&user_id);
            return None;
        }
        guard.get(&user_id).map(|e| e.row.clone())
    }

    pub fn get_many(&self, user_ids: &[Uuid]) -> (HashMap<Uuid, ProfileRow>, Vec<Uuid>) {
        let now = Instant::now();
        let mut guard = self.inner.lock().expect("profile cache mutex");
        let mut hits = HashMap::new();
        let mut misses = Vec::new();
        for &uid in user_ids {
            let status = guard
                .peek(&uid)
                .map(|entry| now.duration_since(entry.fetched_at) < PROFILE_TTL);
            match status {
                Some(true) => {
                    if let Some(entry) = guard.get(&uid) {
                        hits.insert(uid, entry.row.clone());
                        continue;
                    }
                }
                Some(false) => {
                    guard.pop(&uid);
                }
                None => {}
            }
            if !misses.contains(&uid) {
                misses.push(uid);
            }
        }
        (hits, misses)
    }

    pub fn insert(&self, row: ProfileRow) {
        self.insert_at(row, Instant::now());
    }

    pub fn insert_at(&self, row: ProfileRow, fetched_at: Instant) {
        let mut guard = self.inner.lock().expect("profile cache mutex");
        guard.put(row.id, CachedProfile { row, fetched_at });
    }

    pub fn insert_many(&self, rows: &[ProfileRow]) {
        let now = Instant::now();
        let mut guard = self.inner.lock().expect("profile cache mutex");
        for row in rows {
            guard.put(
                row.id,
                CachedProfile {
                    row: row.clone(),
                    fetched_at: now,
                },
            );
        }
    }

    pub fn invalidate(&self, user_id: Uuid) {
        let mut guard = self.inner.lock().expect("profile cache mutex");
        guard.pop(&user_id);
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().expect("profile cache mutex");
        guard.clear();
    }

    pub fn len(&self) -> usize {
        let guard = self.inner.lock().expect("profile cache mutex");
        guard.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[derive(Clone)]
pub struct AvatarCacheEntry {
    pub mime_type: String,
    pub bytes: Arc<Zeroizing<Vec<u8>>>,
}

struct AvatarInnerCache {
    lru: LruCache<String, AvatarCacheEntry>,
    total_bytes: usize,
}

/// Dedicated bounded LRU cache mapping `<user_id>/<filename>` -> raw avatar bytes + MIME.
pub struct AvatarCache {
    inner: Mutex<AvatarInnerCache>,
    pub inflight: SingleFlight<AvatarCacheEntry>,
}

impl Default for AvatarCache {
    fn default() -> Self {
        Self::new()
    }
}

impl AvatarCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(AvatarInnerCache {
                lru: LruCache::new(NonZeroUsize::new(AVATAR_CACHE_CAP).expect("non-zero")),
                total_bytes: 0,
            }),
            inflight: SingleFlight::new(),
        }
    }

    pub fn get(&self, avatar_path: &str) -> Option<AvatarCacheEntry> {
        let mut guard = self.inner.lock().expect("avatar cache mutex");
        guard.lru.get(avatar_path).cloned()
    }

    pub fn insert(&self, avatar_path: String, mime_type: String, bytes: impl IntoZeroizingArcBytes) {
        let bytes = bytes.into_zeroizing_arc();
        let entry_size = bytes.len();
        if entry_size > AVATAR_CACHE_MAX_BYTES {
            return;
        }
        let mut guard = self.inner.lock().expect("avatar cache mutex");
        if let Some(prev) = guard.lru.pop(&avatar_path) {
            guard.total_bytes = guard.total_bytes.saturating_sub(prev.bytes.len());
        }
        while guard.total_bytes + entry_size > AVATAR_CACHE_MAX_BYTES {
            if let Some((_, evicted)) = guard.lru.pop_lru() {
                guard.total_bytes = guard.total_bytes.saturating_sub(evicted.bytes.len());
            } else {
                break;
            }
        }
        if let Some((_, evicted)) = guard
            .lru
            .push(avatar_path, AvatarCacheEntry { mime_type, bytes })
        {
            guard.total_bytes = guard.total_bytes.saturating_sub(evicted.bytes.len());
        }
        guard.total_bytes += entry_size;
    }

    pub fn invalidate(&self, avatar_path: &str) {
        let mut guard = self.inner.lock().expect("avatar cache mutex");
        if let Some(removed) = guard.lru.pop(avatar_path) {
            guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes.len());
        }
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().expect("avatar cache mutex");
        guard.lru.clear();
        guard.total_bytes = 0;
        drop(guard);
        self.inflight.clear();
    }

    pub fn total_bytes(&self) -> usize {
        let guard = self.inner.lock().expect("avatar cache mutex");
        guard.total_bytes
    }
}

pub const SUMMARY_CACHE_MAX_CONVERSATIONS: usize = 256;

#[derive(Clone)]
pub struct ConversationMeta {
    pub is_group: bool,
    pub is_self_note: bool,
    pub host_id: Option<Uuid>,
    pub member_ids: Vec<Uuid>,
    pub updated_at: DateTime<Utc>,
}

pub fn summary_payload_digest(nonce: &[u8], ciphertext: &[u8], signature: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update((nonce.len() as u64).to_le_bytes());
    h.update(nonce);
    h.update((ciphertext.len() as u64).to_le_bytes());
    h.update(ciphertext);
    h.update((signature.len() as u64).to_le_bytes());
    h.update(signature);
    h.finalize().into()
}

#[derive(Clone)]
pub struct CachedPreview {
    pub message_id: Uuid,
    pub created_at: DateTime<Utc>,
    pub edited_at: Option<DateTime<Utc>>,
    pub is_removed: bool,
    pub preview_text: Zeroizing<String>,
    pub sender_id: Uuid,
    pub expires_at: Option<DateTime<Utc>>,
    pub payload_digest: Option<[u8; 32]>,
}

#[derive(Clone)]
pub struct CachedTopic {
    pub topic_updated_at: DateTime<Utc>,
    pub topic_epoch: i32,
    pub topic_text: Zeroizing<String>,
    pub payload_digest: [u8; 32],
}

#[derive(Default)]
struct ConversationSummaryInner {
    meta: HashMap<Uuid, ConversationMeta>,
    previews: HashMap<Uuid, CachedPreview>,
    topics: HashMap<Uuid, CachedTopic>,
    unread_attention: HashMap<Uuid, HashSet<Uuid>>,
}

/// Bounded RAM-only conversation metadata, decrypted preview/topic, and unread-attention cache.
/// Wiped and zeroized on session lock, sign-out, auth rejection, group leave, and expiry.
pub struct ConversationSummaryCache {
    inner: Mutex<ConversationSummaryInner>,
}

impl Default for ConversationSummaryCache {
    fn default() -> Self {
        Self::new()
    }
}

fn bound_summary_map<V>(map: &mut HashMap<Uuid, V>, insert_key: Uuid) {
    if !map.contains_key(&insert_key) && map.len() >= SUMMARY_CACHE_MAX_CONVERSATIONS {
        if let Some(evict_key) = map.keys().next().copied() {
            map.remove(&evict_key);
        }
    }
}

impl ConversationSummaryCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(ConversationSummaryInner::default()),
        }
    }

    pub fn get_meta(&self, conversation_id: Uuid) -> Option<ConversationMeta> {
        self.inner
            .lock()
            .expect("summary cache mutex")
            .meta
            .get(&conversation_id)
            .cloned()
    }

    pub fn insert_meta(&self, conversation_id: Uuid, meta: ConversationMeta) {
        let mut guard = self.inner.lock().expect("summary cache mutex");
        bound_summary_map(&mut guard.meta, conversation_id);
        guard.meta.insert(conversation_id, meta);
    }

    pub fn get_preview(&self, conversation_id: Uuid) -> Option<CachedPreview> {
        self.inner
            .lock()
            .expect("summary cache mutex")
            .previews
            .get(&conversation_id)
            .cloned()
    }

    pub fn insert_preview(&self, conversation_id: Uuid, preview: CachedPreview) {
        let mut guard = self.inner.lock().expect("summary cache mutex");
        bound_summary_map(&mut guard.previews, conversation_id);
        guard.previews.insert(conversation_id, preview);
    }

    pub fn get_topic(&self, conversation_id: Uuid) -> Option<CachedTopic> {
        self.inner
            .lock()
            .expect("summary cache mutex")
            .topics
            .get(&conversation_id)
            .cloned()
    }

    pub fn insert_topic(&self, conversation_id: Uuid, topic: CachedTopic) {
        let mut guard = self.inner.lock().expect("summary cache mutex");
        bound_summary_map(&mut guard.topics, conversation_id);
        guard.topics.insert(conversation_id, topic);
    }

    pub fn remove_topic(&self, conversation_id: Uuid) {
        self.inner
            .lock()
            .expect("summary cache mutex")
            .topics
            .remove(&conversation_id);
    }

    pub fn get_unread_attention(&self, conversation_id: Uuid) -> Option<HashSet<Uuid>> {
        self.inner
            .lock()
            .expect("summary cache mutex")
            .unread_attention
            .get(&conversation_id)
            .cloned()
    }

    pub fn set_unread_attention(&self, conversation_id: Uuid, message_ids: HashSet<Uuid>) {
        let mut guard = self.inner.lock().expect("summary cache mutex");
        bound_summary_map(&mut guard.unread_attention, conversation_id);
        guard.unread_attention.insert(conversation_id, message_ids);
    }

    pub fn insert_unread_attention_id(&self, conversation_id: Uuid, message_id: Uuid) {
        let mut guard = self.inner.lock().expect("summary cache mutex");
        bound_summary_map(&mut guard.unread_attention, conversation_id);
        guard
            .unread_attention
            .entry(conversation_id)
            .or_default()
            .insert(message_id);
    }

    pub fn remove_unread_attention_id(&self, conversation_id: Uuid, message_id: Uuid) {
        let mut guard = self.inner.lock().expect("summary cache mutex");
        if let Some(set) = guard.unread_attention.get_mut(&conversation_id) {
            set.remove(&message_id);
        }
    }

    pub fn clear_unread_attention(&self, conversation_id: Uuid) {
        self.inner
            .lock()
            .expect("summary cache mutex")
            .unread_attention
            .remove(&conversation_id);
    }

    pub fn clear_all_unread_attention(&self) {
        self.inner
            .lock()
            .expect("summary cache mutex")
            .unread_attention
            .clear();
    }

    pub fn remove_by_message_id(&self, message_id: Uuid) {
        let mut guard = self.inner.lock().expect("summary cache mutex");
        guard.previews.retain(|_, p| p.message_id != message_id);
        for set in guard.unread_attention.values_mut() {
            set.remove(&message_id);
        }
    }

    pub fn remove_conversation(&self, conversation_id: Uuid) {
        let mut guard = self.inner.lock().expect("summary cache mutex");
        guard.meta.remove(&conversation_id);
        guard.previews.remove(&conversation_id);
        guard.topics.remove(&conversation_id);
        guard.unread_attention.remove(&conversation_id);
    }

    pub fn evict_expired(&self, now: DateTime<Utc>, expired_ids: &[(Uuid, Uuid)]) {
        let mut guard = self.inner.lock().expect("summary cache mutex");
        guard
            .previews
            .retain(|_, p| !p.expires_at.is_some_and(|exp| exp <= now));
        for &(cid, mid) in expired_ids {
            if let Some(preview) = guard.previews.get(&cid) {
                if preview.message_id == mid {
                    guard.previews.remove(&cid);
                }
            }
            if let Some(set) = guard.unread_attention.get_mut(&cid) {
                set.remove(&mid);
            }
        }
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().expect("summary cache mutex");
        guard.meta.clear();
        guard.previews.clear();
        guard.topics.clear();
        guard.unread_attention.clear();
    }

    pub fn meta_len(&self) -> usize {
        self.inner.lock().expect("summary cache mutex").meta.len()
    }
}
