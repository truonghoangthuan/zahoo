use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use chrono::{DateTime, FixedOffset, Local, NaiveDate, Utc};
use lru::LruCache;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::commands::{
    media_protocol_url, AttachmentKind, ConversationSharedItemsDto, MessageDto, SearchHitDto,
    SharedFileItemDto, SharedLinkItemDto, SharedMediaItemDto,
};
use crate::crypto::aead::DecryptionStatus;

pub const DEFAULT_MAX_INDEXED_MESSAGES: usize = 10_000;
pub const DEFAULT_MAX_INDEXED_BYTES: usize = 32 * 1024 * 1024;

pub fn extract_http_urls(text: &str) -> Vec<Zeroizing<String>> {
    let mut urls = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor = 0usize;

    while cursor < text.len() {
        let rest = &text[cursor..];
        let next_http = rest.find("http://");
        let next_https = rest.find("https://");
        let rel_start = match (next_http, next_https) {
            (Some(a), Some(b)) => a.min(b),
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => break,
        };
        let abs_start = cursor + rel_start;
        // Require boundary before scheme so `javascript:http://` or `foohttps://` is not matched.
        if abs_start > 0 {
            let prev = text[..abs_start].chars().next_back();
            if let Some(ch) = prev {
                if ch.is_ascii_alphanumeric() || matches!(ch, ':' | '@' | '_' | '-') {
                    cursor = abs_start + 4;
                    continue;
                }
            }
        }

        let slice = &text[abs_start..];
        let mut end = slice.len();
        for (idx, ch) in slice.char_indices() {
            if ch.is_whitespace() || matches!(ch, '<' | '>' | '"' | '\'' | '`') {
                end = idx;
                break;
            }
        }
        let mut candidate = &slice[..end];
        loop {
            let trimmed = candidate.trim_end_matches([',', '.', ':', ';', '!', '?']);
            let mut next = trimmed;
            if let Some(last) = next.chars().next_back() {
                let unbalanced = match last {
                    ')' => next.matches(')').count() > next.matches('(').count(),
                    ']' => next.matches(']').count() > next.matches('[').count(),
                    '}' => next.matches('}').count() > next.matches('{').count(),
                    _ => false,
                };
                if unbalanced {
                    next = &next[..next.len() - last.len_utf8()];
                }
            }
            if next.len() == candidate.len() {
                break;
            }
            candidate = next;
        }

        let scheme_len = if candidate.starts_with("https://") {
            8
        } else {
            7
        };
        if candidate.len() > scheme_len && seen.insert(candidate.to_string()) {
            urls.push(Zeroizing::new(candidate.to_string()));
        }
        cursor = abs_start + end.max(scheme_len);
    }

    urls
}

pub struct IndexedMessage {
    pub message_id: Uuid,
    pub conversation_id: Uuid,
    pub sender_id: Uuid,
    pub sender_username: String,
    pub sender_username_lower: String,
    pub sender_display_name: String,
    pub sender_display_name_lower: String,
    pub created_at: DateTime<Utc>,
    pub text: Zeroizing<String>,
    pub text_lower: Zeroizing<String>,
    pub file_name: Option<Zeroizing<String>>,
    pub file_name_lower: Option<Zeroizing<String>>,
    pub attachment_kind: Option<AttachmentKind>,
    pub attachment_mime_type: Option<String>,
    pub attachment_size_bytes: Option<u64>,
    pub attachment_is_executable: bool,
    pub attachment_is_spoiler: bool,
    pub attachment_width: Option<u32>,
    pub attachment_height: Option<u32>,
    pub expires_at: Option<DateTime<Utc>>,
    pub extracted_urls: Vec<Zeroizing<String>>,
}

impl IndexedMessage {
    pub fn approx_bytes(&self) -> usize {
        self.text.len()
            + self.text_lower.len()
            + self.file_name.as_ref().map_or(0, |s| s.len())
            + self.file_name_lower.as_ref().map_or(0, |s| s.len())
            + self.attachment_mime_type.as_ref().map_or(0, |s| s.len())
            + self.extracted_urls.iter().map(|u| u.len()).sum::<usize>()
            + self.sender_username.len()
            + self.sender_username_lower.len()
            + self.sender_display_name.len()
            + self.sender_display_name_lower.len()
            + 128
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedSearchQuery {
    pub free_text: String,
    pub from_filters: Vec<String>,
    pub has_file: bool,
    pub has_media: bool,
    pub has_link: bool,
    pub on_date: Option<NaiveDate>,
    pub after_date: Option<NaiveDate>,
    pub before_date: Option<NaiveDate>,
    pub invalid_filters: Vec<String>,
}

impl ParsedSearchQuery {
    pub fn has_any_valid_filter(&self) -> bool {
        !self.from_filters.is_empty()
            || self.has_file
            || self.has_media
            || self.has_link
            || self.on_date.is_some()
            || self.after_date.is_some()
            || self.before_date.is_some()
    }
}

fn tokenize_search_input(raw: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;

    for ch in raw.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
            current.push(ch);
            continue;
        }
        if ch.is_whitespace() && !in_quotes {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }
        current.push(ch);
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn strip_outer_quotes(s: &str) -> &str {
    let trimmed = s.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        &trimmed[1..trimmed.len() - 1]
    } else if let Some(rest) = trimmed.strip_prefix('"') {
        rest
    } else {
        trimmed
    }
}

fn parse_strict_ymd(raw: &str) -> Option<NaiveDate> {
    let val = strip_outer_quotes(raw).trim();
    if val.len() != 10 {
        return None;
    }
    NaiveDate::parse_from_str(val, "%Y-%m-%d").ok()
}

pub fn parse_search_query(query: &str) -> ParsedSearchQuery {
    let mut parsed = ParsedSearchQuery::default();
    let mut free_tokens: Vec<String> = Vec::new();

    for token in tokenize_search_input(query) {
        if let Some((raw_key, raw_val)) = token.split_once(':') {
            let key = raw_key.to_ascii_lowercase();
            match key.as_str() {
                "from" => {
                    let val = strip_outer_quotes(raw_val)
                        .trim()
                        .trim_start_matches('@')
                        .trim()
                        .to_lowercase();
                    if val.is_empty() {
                        parsed.invalid_filters.push(token);
                    } else {
                        parsed.from_filters.push(val);
                    }
                    continue;
                }
                "has" => {
                    let val = strip_outer_quotes(raw_val).trim().to_ascii_lowercase();
                    match val.as_str() {
                        "file" => parsed.has_file = true,
                        "media" => parsed.has_media = true,
                        "link" => parsed.has_link = true,
                        _ => parsed.invalid_filters.push(token),
                    }
                    continue;
                }
                "on" => {
                    match parse_strict_ymd(raw_val) {
                        Some(d) => parsed.on_date = Some(d),
                        None => parsed.invalid_filters.push(token),
                    }
                    continue;
                }
                "after" => {
                    match parse_strict_ymd(raw_val) {
                        Some(d) => parsed.after_date = Some(d),
                        None => parsed.invalid_filters.push(token),
                    }
                    continue;
                }
                "before" => {
                    match parse_strict_ymd(raw_val) {
                        Some(d) => parsed.before_date = Some(d),
                        None => parsed.invalid_filters.push(token),
                    }
                    continue;
                }
                _ => {}
            }
        }
        let clean = strip_outer_quotes(&token).trim().to_lowercase();
        if !clean.is_empty() {
            free_tokens.push(clean);
        }
    }

    parsed.free_text = free_tokens.join(" ");
    parsed
}

struct SearchIndexInner {
    entries: LruCache<(Uuid, Uuid), IndexedMessage>,
    by_conv: HashMap<Uuid, HashSet<Uuid>>,
    total_bytes: usize,
    max_entries: usize,
    max_bytes: usize,
    fully_synced: HashSet<Uuid>,
    oldest_cursor: HashMap<Uuid, (DateTime<Utc>, Uuid)>,
    hydrated_count: HashMap<Uuid, usize>,
}

impl SearchIndexInner {
    fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            entries: LruCache::unbounded(),
            by_conv: HashMap::new(),
            total_bytes: 0,
            max_entries,
            max_bytes,
            fully_synced: HashSet::new(),
            oldest_cursor: HashMap::new(),
            hydrated_count: HashMap::new(),
        }
    }

    fn insert_entry(&mut self, entry: IndexedMessage) {
        let key = (entry.conversation_id, entry.message_id);
        let new_bytes = entry.approx_bytes();
        if self.max_entries == 0 || new_bytes > self.max_bytes {
            self.remove_entry(key.0, key.1);
            return;
        }
        if let Some(old) = self.entries.pop(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.approx_bytes());
        } else {
            self.by_conv.entry(key.0).or_default().insert(key.1);
        }
        self.total_bytes = self.total_bytes.saturating_add(new_bytes);
        self.entries.put(key, entry);

        while self.entries.len() > self.max_entries || self.total_bytes > self.max_bytes {
            let Some(((ev_cid, ev_mid), evicted)) = self.entries.pop_lru() else {
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(evicted.approx_bytes());
            if let Some(set) = self.by_conv.get_mut(&ev_cid) {
                set.remove(&ev_mid);
                if set.is_empty() {
                    self.by_conv.remove(&ev_cid);
                }
            }
            self.fully_synced.remove(&ev_cid);
            self.oldest_cursor.remove(&ev_cid);
        }
    }

    fn remove_entry(&mut self, cid: Uuid, mid: Uuid) {
        if let Some(old) = self.entries.pop(&(cid, mid)) {
            self.total_bytes = self.total_bytes.saturating_sub(old.approx_bytes());
        }
        if let Some(set) = self.by_conv.get_mut(&cid) {
            set.remove(&mid);
            if set.is_empty() {
                self.by_conv.remove(&cid);
            }
        }
    }
}

/// Strictly RAM-only search index storing `Zeroizing<String>` entries for verified messages.
/// Never persisted to disk; cleared on Quick Lock and Sign Out.
pub struct SearchIndex {
    inner: Mutex<SearchIndexInner>,
}

impl Default for SearchIndex {
    fn default() -> Self {
        Self::new()
    }
}

impl SearchIndex {
    pub fn new() -> Self {
        Self::with_limits(DEFAULT_MAX_INDEXED_MESSAGES, DEFAULT_MAX_INDEXED_BYTES)
    }

    pub fn with_limits(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(SearchIndexInner::new(max_entries, max_bytes)),
        }
    }

    pub fn entry_count(&self) -> usize {
        self.inner.lock().expect("search index mutex").entries.len()
    }

    pub fn total_bytes(&self) -> usize {
        self.inner.lock().expect("search index mutex").total_bytes
    }

    pub fn upsert_indexed(&self, entry: IndexedMessage) {
        let mut guard = self.inner.lock().expect("search index mutex");
        guard.insert_entry(entry);
    }

    pub fn upsert_dto(&self, dto: &MessageDto) {
        let Ok(cid) = Uuid::parse_str(&dto.conversation_id) else {
            return;
        };
        let Ok(mid) = Uuid::parse_str(&dto.id) else {
            return;
        };
        if dto.status != DecryptionStatus::Verified
            || dto.is_removed
            || dto.expires_at.is_some_and(|exp| exp <= Utc::now())
        {
            self.remove_message(cid, mid);
            return;
        }
        if let Some(entry) = Self::indexed_message_from_dto(dto) {
            let mut guard = self.inner.lock().expect("search index mutex");
            guard.insert_entry(entry);
        }
    }

    pub fn upsert_dtos(&self, dtos: &[MessageDto]) {
        let mut guard = self.inner.lock().expect("search index mutex");
        for dto in dtos {
            let Ok(cid) = Uuid::parse_str(&dto.conversation_id) else {
                continue;
            };
            let Ok(mid) = Uuid::parse_str(&dto.id) else {
                continue;
            };
            if dto.status != DecryptionStatus::Verified
                || dto.is_removed
                || dto.expires_at.is_some_and(|exp| exp <= Utc::now())
            {
                guard.remove_entry(cid, mid);
                continue;
            }
            if let Some(entry) = Self::indexed_message_from_dto(dto) {
                guard.insert_entry(entry);
            }
        }
    }

    fn indexed_message_from_dto(dto: &MessageDto) -> Option<IndexedMessage> {
        if dto.system_notice.is_some() {
            return None;
        }
        let cid = Uuid::parse_str(&dto.conversation_id).ok()?;
        let mid = Uuid::parse_str(&dto.id).ok()?;
        let sid = Uuid::parse_str(&dto.sender_id).ok()?;
        let poll_raw = dto.poll.as_ref().map(|p| p.question.as_str());
        let text_raw = dto.text.as_deref().or(poll_raw).unwrap_or("");
        let file_raw = dto.attachment.as_ref().map(|a| a.file_name.as_str());
        if text_raw.is_empty() && file_raw.is_none() {
            return None;
        }
        let masked = crate::commands::spoiler::mask_spoilers(text_raw);
        Some(IndexedMessage {
            message_id: mid,
            conversation_id: cid,
            sender_id: sid,
            sender_username: dto.sender_username.clone(),
            sender_username_lower: dto.sender_username.to_lowercase(),
            sender_display_name: dto.sender_display_name.clone(),
            sender_display_name_lower: dto.sender_display_name.to_lowercase(),
            created_at: dto.created_at,
            text: Zeroizing::new(text_raw.to_string()),
            text_lower: Zeroizing::new(masked.to_lowercase()),
            file_name: file_raw.map(|f| Zeroizing::new(f.to_string())),
            file_name_lower: file_raw.map(|f| Zeroizing::new(f.to_lowercase())),
            attachment_kind: dto.attachment.as_ref().map(|a| a.kind),
            attachment_mime_type: dto.attachment.as_ref().map(|a| a.mime_type.clone()),
            attachment_size_bytes: dto.attachment.as_ref().map(|a| a.size_bytes),
            attachment_is_executable: dto.attachment.as_ref().is_some_and(|a| a.is_executable),
            attachment_is_spoiler: dto.attachment.as_ref().is_some_and(|a| a.is_spoiler),
            attachment_width: dto.attachment.as_ref().and_then(|a| a.width),
            attachment_height: dto.attachment.as_ref().and_then(|a| a.height),
            expires_at: dto.expires_at,
            extracted_urls: extract_http_urls(&masked),
        })
    }

    pub fn list_shared_items(&self, conversation_id: Uuid) -> ConversationSharedItemsDto {
        let now = Utc::now();
        let guard = self.inner.lock().expect("search index mutex");
        let mut entries: Vec<&IndexedMessage> = Vec::new();
        if let Some(mids) = guard.by_conv.get(&conversation_id) {
            for mid in mids {
                if let Some(msg) = guard.entries.peek(&(conversation_id, *mid)) {
                    if msg.expires_at.is_some_and(|exp| exp <= now) {
                        continue;
                    }
                    entries.push(msg);
                }
            }
        }
        entries.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.message_id.cmp(&a.message_id))
        });

        let mut media = Vec::new();
        let mut files = Vec::new();
        let mut links = Vec::new();

        for msg in entries {
            if let (Some(kind), Some(file_name), Some(mime_type), Some(size_bytes)) = (
                msg.attachment_kind,
                msg.file_name.as_ref(),
                msg.attachment_mime_type.as_ref(),
                msg.attachment_size_bytes,
            ) {
                match kind {
                    AttachmentKind::Image | AttachmentKind::Video => {
                        media.push(SharedMediaItemDto {
                            message_id: msg.message_id.to_string(),
                            sender_id: msg.sender_id.to_string(),
                            sender_display_name: msg.sender_display_name.clone(),
                            created_at: msg.created_at,
                            file_name: file_name.to_string(),
                            mime_type: mime_type.clone(),
                            size_bytes,
                            kind,
                            is_spoiler: msg.attachment_is_spoiler,
                            width: msg.attachment_width,
                            height: msg.attachment_height,
                            media_url: media_protocol_url(&format!(
                                "/{}/{}",
                                msg.conversation_id, msg.message_id
                            )),
                        });
                    }
                    AttachmentKind::File => {
                        files.push(SharedFileItemDto {
                            message_id: msg.message_id.to_string(),
                            sender_id: msg.sender_id.to_string(),
                            sender_display_name: msg.sender_display_name.clone(),
                            created_at: msg.created_at,
                            file_name: file_name.to_string(),
                            mime_type: mime_type.clone(),
                            size_bytes,
                            is_executable: msg.attachment_is_executable,
                        });
                    }
                }
            }
            for url in &msg.extracted_urls {
                links.push(SharedLinkItemDto {
                    message_id: msg.message_id.to_string(),
                    sender_id: msg.sender_id.to_string(),
                    sender_display_name: msg.sender_display_name.clone(),
                    created_at: msg.created_at,
                    url: url.to_string(),
                });
            }
        }

        ConversationSharedItemsDto {
            conversation_id: conversation_id.to_string(),
            media,
            files,
            links,
        }
    }

    pub fn count_messages_by_sender(
        &self,
        conversation_id: Uuid,
        now: DateTime<Utc>,
    ) -> HashMap<Uuid, u64> {
        let guard = self.inner.lock().expect("search index mutex");
        let mut counts: HashMap<Uuid, u64> = HashMap::new();
        if let Some(mids) = guard.by_conv.get(&conversation_id) {
            for mid in mids {
                if let Some(msg) = guard.entries.peek(&(conversation_id, *mid)) {
                    if msg.expires_at.is_some_and(|exp| exp <= now) {
                        continue;
                    }
                    *counts.entry(msg.sender_id).or_insert(0) += 1;
                }
            }
        }
        counts
    }

    pub fn remove_message(&self, conversation_id: Uuid, message_id: Uuid) {
        let mut guard = self.inner.lock().expect("search index mutex");
        guard.remove_entry(conversation_id, message_id);
    }

    pub fn remove_by_message_id(&self, message_id: Uuid) {
        let mut guard = self.inner.lock().expect("search index mutex");
        let cids: Vec<Uuid> = guard
            .by_conv
            .iter()
            .filter(|(_, mids)| mids.contains(&message_id))
            .map(|(cid, _)| *cid)
            .collect();
        for cid in cids {
            guard.remove_entry(cid, message_id);
        }
    }

    pub fn remove_conversation(&self, conversation_id: Uuid) {
        let mut guard = self.inner.lock().expect("search index mutex");
        if let Some(mids) = guard.by_conv.remove(&conversation_id) {
            for mid in mids {
                if let Some(old) = guard.entries.pop(&(conversation_id, mid)) {
                    guard.total_bytes = guard.total_bytes.saturating_sub(old.approx_bytes());
                }
            }
        }
        guard.fully_synced.remove(&conversation_id);
        guard.oldest_cursor.remove(&conversation_id);
        guard.hydrated_count.remove(&conversation_id);
    }

    pub fn is_fully_synced(&self, conversation_id: Uuid) -> bool {
        self.inner
            .lock()
            .expect("search index mutex")
            .fully_synced
            .contains(&conversation_id)
    }

    pub fn hydrated_count(&self, conversation_id: Uuid) -> usize {
        self.inner
            .lock()
            .expect("search index mutex")
            .hydrated_count
            .get(&conversation_id)
            .copied()
            .unwrap_or(0)
    }

    pub fn oldest_cursor(&self, conversation_id: Uuid) -> Option<(DateTime<Utc>, Uuid)> {
        self.inner
            .lock()
            .expect("search index mutex")
            .oldest_cursor
            .get(&conversation_id)
            .copied()
    }

    pub fn mark_page_synced(
        &self,
        conversation_id: Uuid,
        oldest: Option<(DateTime<Utc>, Uuid)>,
        page_len: usize,
        reached_end: bool,
    ) {
        let mut guard = self.inner.lock().expect("search index mutex");
        if let Some((ts, id)) = oldest {
            guard
                .oldest_cursor
                .entry(conversation_id)
                .and_modify(|cur| {
                    if (ts, id) < *cur {
                        *cur = (ts, id);
                    }
                })
                .or_insert((ts, id));
        }
        *guard.hydrated_count.entry(conversation_id).or_insert(0) += page_len;
        if reached_end {
            guard.fully_synced.insert(conversation_id);
        }
    }

    pub fn evict_expired(&self, now: DateTime<Utc>) -> Vec<(Uuid, Uuid)> {
        let mut guard = self.inner.lock().expect("search index mutex");
        let expired_keys: Vec<(Uuid, Uuid)> = guard
            .entries
            .iter()
            .filter_map(|(k, msg)| {
                msg.expires_at
                    .is_some_and(|exp| exp <= now)
                    .then_some(*k)
            })
            .collect();
        for &(cid, mid) in &expired_keys {
            guard.remove_entry(cid, mid);
        }
        expired_keys
    }

    pub fn search(
        &self,
        query: &str,
        conversation_id: Option<Uuid>,
        limit: usize,
    ) -> (Vec<SearchHitDto>, usize) {
        let empty_nicknames = HashMap::new();
        let (hits, total, _) = self.search_with_filters(
            query,
            conversation_id,
            limit,
            Uuid::nil(),
            &empty_nicknames,
            Utc::now(),
            None,
        );
        (hits, total)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn search_with_filters(
        &self,
        query: &str,
        conversation_id: Option<Uuid>,
        limit: usize,
        current_user_id: Uuid,
        contact_nicknames: &HashMap<Uuid, String>,
        now: DateTime<Utc>,
        local_offset_seconds: Option<i32>,
    ) -> (Vec<SearchHitDto>, usize, Vec<String>) {
        let parsed = parse_search_query(query);
        if parsed.free_text.is_empty() && !parsed.has_any_valid_filter() {
            return (Vec::new(), 0, parsed.invalid_filters);
        }

        let nicknames_lower: HashMap<Uuid, String> = contact_nicknames
            .iter()
            .map(|(uid, nick)| (*uid, nick.trim().to_lowercase()))
            .collect();

        let guard = self.inner.lock().expect("search index mutex");
        let mut matches: Vec<&IndexedMessage> = Vec::new();
        match conversation_id {
            Some(cid) => {
                if let Some(mids) = guard.by_conv.get(&cid) {
                    for mid in mids {
                        if let Some(msg) = guard.entries.peek(&(cid, *mid)) {
                            if msg_matches_filters(
                                msg,
                                &parsed,
                                current_user_id,
                                &nicknames_lower,
                                now,
                                local_offset_seconds,
                            ) {
                                matches.push(msg);
                            }
                        }
                    }
                }
            }
            None => {
                for (_, msg) in guard.entries.iter() {
                    if msg_matches_filters(
                        msg,
                        &parsed,
                        current_user_id,
                        &nicknames_lower,
                        now,
                        local_offset_seconds,
                    ) {
                        matches.push(msg);
                    }
                }
            }
        }

        matches.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.message_id.cmp(&a.message_id))
        });
        let total_matches = matches.len();
        let hits = matches
            .into_iter()
            .take(limit)
            .map(|msg| {
                let matched_file_name = if msg.attachment_is_spoiler {
                    None
                } else {
                    msg.file_name
                        .as_ref()
                        .zip(msg.file_name_lower.as_ref())
                        .and_then(|(orig, low)| {
                            if !parsed.free_text.is_empty() && low.contains(&parsed.free_text) {
                                Some(orig.to_string())
                            } else if parsed.free_text.is_empty() && parsed.has_file {
                                Some(orig.to_string())
                            } else {
                                None
                            }
                        })
                };
                let snippet = if msg.attachment_is_spoiler && msg.text.is_empty() {
                    match msg.attachment_kind {
                        Some(AttachmentKind::Video) => "[Spoiler video]".to_string(),
                        _ => "[Spoiler photo]".to_string(),
                    }
                } else {
                    build_snippet(
                        &msg.text,
                        &msg.text_lower,
                        &parsed.free_text,
                        matched_file_name.as_deref(),
                    )
                };
                SearchHitDto {
                    conversation_id: msg.conversation_id.to_string(),
                    message_id: msg.message_id.to_string(),
                    sender_id: msg.sender_id.to_string(),
                    sender_display_name: msg.sender_display_name.clone(),
                    created_at: msg.created_at,
                    snippet,
                    matched_file_name,
                }
            })
            .collect();

        (hits, total_matches, parsed.invalid_filters)
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().expect("search index mutex");
        guard.entries.clear();
        guard.by_conv.clear();
        guard.total_bytes = 0;
        guard.fully_synced.clear();
        guard.oldest_cursor.clear();
        guard.hydrated_count.clear();
    }
}

fn local_calendar_date(created_at: DateTime<Utc>, offset_seconds: Option<i32>) -> NaiveDate {
    match offset_seconds.and_then(FixedOffset::east_opt) {
        Some(offset) => created_at.with_timezone(&offset).date_naive(),
        None => created_at.with_timezone(&Local).date_naive(),
    }
}

fn msg_matches_filters(
    msg: &IndexedMessage,
    parsed: &ParsedSearchQuery,
    current_user_id: Uuid,
    nicknames_lower: &HashMap<Uuid, String>,
    now: DateTime<Utc>,
    local_offset_seconds: Option<i32>,
) -> bool {
    if msg.expires_at.is_some_and(|exp| exp <= now) {
        return false;
    }

    if !parsed.from_filters.is_empty() {
        let nick_lower = nicknames_lower.get(&msg.sender_id).map(String::as_str);
        let matched_from = parsed.from_filters.iter().any(|f| {
            (f == "me" && msg.sender_id == current_user_id)
                || msg.sender_username_lower.contains(f)
                || msg.sender_display_name_lower.contains(f)
                || nick_lower.is_some_and(|n| n.contains(f))
        });
        if !matched_from {
            return false;
        }
    }

    if parsed.has_file && msg.attachment_kind != Some(AttachmentKind::File) {
        return false;
    }
    if parsed.has_media
        && !matches!(
            msg.attachment_kind,
            Some(AttachmentKind::Image | AttachmentKind::Video)
        )
    {
        return false;
    }
    if parsed.has_link && msg.extracted_urls.is_empty() {
        return false;
    }

    if parsed.on_date.is_some() || parsed.after_date.is_some() || parsed.before_date.is_some() {
        let msg_date = local_calendar_date(msg.created_at, local_offset_seconds);
        if let Some(on) = parsed.on_date {
            if msg_date != on {
                return false;
            }
        }
        if let Some(after) = parsed.after_date {
            if msg_date < after {
                return false;
            }
        }
        if let Some(before) = parsed.before_date {
            if msg_date > before {
                return false;
            }
        }
    }

    if !parsed.free_text.is_empty() {
        let text_hit = msg.text_lower.contains(&parsed.free_text);
        let file_hit = !msg.attachment_is_spoiler
            && msg
                .file_name_lower
                .as_ref()
                .is_some_and(|f| f.contains(&parsed.free_text));
        if !text_hit && !file_hit {
            return false;
        }
    }

    true
}

fn build_snippet(
    text: &str,
    _text_lower: &str,
    query_lower: &str,
    matched_file: Option<&str>,
) -> String {
    let masked = crate::commands::spoiler::mask_spoilers(text);
    if masked.is_empty() {
        return matched_file.map(ToString::to_string).unwrap_or_default();
    }
    let masked_lower = masked.to_lowercase();
    if !query_lower.is_empty() {
        if let Some(byte_idx) = masked_lower.find(query_lower) {
            // Map lowered char offset back to original masked char index safely.
            let lower_char_idx = masked_lower[..byte_idx].chars().count();
            let mut orig_char_idx = 0usize;
            let mut acc_lower_chars = 0usize;
            for ch in masked.chars() {
                if acc_lower_chars >= lower_char_idx {
                    break;
                }
                acc_lower_chars += ch.to_lowercase().count();
                orig_char_idx += 1;
            }
            let chars: Vec<char> = masked.chars().collect();
            let clamped_idx = orig_char_idx.min(chars.len());
            let start_char = clamped_idx.saturating_sub(32);
            let end_char = (start_char + 120).min(chars.len());
            let mut out: String = chars[start_char..end_char].iter().collect();
            if start_char > 0 {
                out.insert_str(0, "...");
            }
            if end_char < chars.len() {
                out.push_str("...");
            }
            return out;
        }
    }
    let truncated: String = masked.chars().take(120).collect();
    if masked.chars().count() > 120 {
        format!("{truncated}...")
    } else {
        truncated
    }
}
