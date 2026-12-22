use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_tungstenite::{connect_async, tungstenite::Message as WsMessage};
use uuid::Uuid;

use crate::platform::dpapi::AvailabilityStatus;

use super::SupabaseConfig;

pub type TokenProvider = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PresenceState {
    pub availability: AvailabilityStatus,
    pub status_note: Option<String>,
}

impl Default for PresenceState {
    fn default() -> Self {
        Self {
            availability: AvailabilityStatus::Available,
            status_note: None,
        }
    }
}

pub fn sanitize_incoming_status_note(raw: Option<&str>) -> Option<String> {
    let cleaned: String = raw?
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_string();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.chars().take(60).collect())
    }
}

fn parse_availability_str(raw: Option<&str>) -> AvailabilityStatus {
    match raw {
        Some("busy") => AvailabilityStatus::Busy,
        Some("dnd") => AvailabilityStatus::Dnd,
        Some("away") => AvailabilityStatus::Away,
        Some("offline") => AvailabilityStatus::Offline,
        _ => AvailabilityStatus::Available,
    }
}

fn parse_presence_metas_with_refs(val: &serde_json::Value) -> Vec<(String, PresenceState)> {
    let Some(arr) = val.get("metas").and_then(|m| m.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .enumerate()
        .map(|(idx, meta)| {
            let phx_ref = meta
                .get("phx_ref")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("__idx_{idx}"));
            let availability = parse_availability_str(meta.get("availability").and_then(|v| v.as_str()));
            let status_note =
                sanitize_incoming_status_note(meta.get("status_note").and_then(|v| v.as_str()));
            (
                phx_ref,
                PresenceState {
                    availability,
                    status_note,
                },
            )
        })
        .collect()
}

fn parse_presence_share_last_active(val: &serde_json::Value) -> bool {
    val.get("metas")
        .and_then(|m| m.as_array())
        .and_then(|arr| arr.first())
        .and_then(|m| m.get("share_last_active"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

/// Returns `true` when an incoming Phoenix control frame requires tearing down and reconnecting
/// the WebSocket. A `phx_close` on a previously left `realtime:room:<cid>` is expected after room
/// switches and must not drop the socket.
pub fn should_reconnect_on_control_frame(
    val: &serde_json::Value,
    active_room: Option<Uuid>,
) -> bool {
    let event = val.get("event").and_then(|e| e.as_str()).unwrap_or("");
    match event {
        "phx_error" => true,
        "phx_close" => {
            let topic = val.get("topic").and_then(|t| t.as_str()).unwrap_or("");
            if let Some(cid_str) = topic.strip_prefix("realtime:room:") {
                if let Ok(cid) = Uuid::parse_str(cid_str) {
                    return Some(cid) == active_room;
                }
            }
            true
        }
        "phx_reply" | "system" => {
            val.pointer("/payload/status").and_then(|s| s.as_str()) == Some("error")
        }
        _ => false,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TypingUserDto {
    pub user_id: Uuid,
    pub display_name: String,
}

#[derive(Debug, Clone)]
pub struct TypingEntry {
    pub display_name: String,
    pub expires_at: Instant,
}

/// Manages online presence (`presence:global`), ephemeral typing state (`room:<conversation_id>`),
/// supervised reconnection, token refresh push, and Phoenix WebSocket connection to Supabase Realtime.
pub struct RealtimeManager {
    presence_by_user: Arc<Mutex<HashMap<Uuid, PresenceState>>>,
    presence_refs_by_user: Arc<Mutex<HashMap<Uuid, HashMap<String, PresenceState>>>>,
    local_presence: Arc<Mutex<PresenceState>>,
    local_user_id: Arc<Mutex<Option<Uuid>>>,
    locked_away: Arc<AtomicBool>,
    share_last_active: Arc<AtomicBool>,
    peer_share_last_active: Arc<Mutex<HashMap<Uuid, bool>>>,
    peer_last_active: Arc<Mutex<HashMap<Uuid, Option<DateTime<Utc>>>>>,
    typing_by_conv: Arc<Mutex<HashMap<Uuid, HashMap<Uuid, TypingEntry>>>>,
    active_room: Arc<Mutex<Option<Uuid>>>,
    current_token: Arc<Mutex<Option<String>>>,
    outbound_tx: Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>,
    shutdown_tx: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
    ref_seq: AtomicU64,
}

impl Default for RealtimeManager {
    fn default() -> Self {
        Self::new()
    }
}

impl RealtimeManager {
    pub fn new() -> Self {
        Self {
            presence_by_user: Arc::new(Mutex::new(HashMap::new())),
            presence_refs_by_user: Arc::new(Mutex::new(HashMap::new())),
            local_presence: Arc::new(Mutex::new(PresenceState::default())),
            local_user_id: Arc::new(Mutex::new(None)),
            locked_away: Arc::new(AtomicBool::new(false)),
            share_last_active: Arc::new(AtomicBool::new(true)),
            peer_share_last_active: Arc::new(Mutex::new(HashMap::new())),
            peer_last_active: Arc::new(Mutex::new(HashMap::new())),
            typing_by_conv: Arc::new(Mutex::new(HashMap::new())),
            active_room: Arc::new(Mutex::new(None)),
            current_token: Arc::new(Mutex::new(None)),
            outbound_tx: Arc::new(Mutex::new(None)),
            shutdown_tx: Mutex::new(None),
            ref_seq: AtomicU64::new(10),
        }
    }

    fn next_ref(&self) -> String {
        self.ref_seq.fetch_add(1, Ordering::Relaxed).to_string()
    }

    fn build_presence_track_frame(
        user_id: Uuid,
        presence: &PresenceState,
        share_last_active: bool,
        ref_id: &str,
    ) -> String {
        serde_json::json!({
            "topic": "realtime:presence:global",
            "event": "presence",
            "payload": {
                "type": "presence",
                "event": "track",
                "payload": {
                    "user_id": user_id.to_string(),
                    "status": "online",
                    "availability": presence.availability,
                    "status_note": presence.status_note,
                    "share_last_active": share_last_active,
                    "online_at": Utc::now().to_rfc3339()
                }
            },
            "ref": ref_id
        })
        .to_string()
    }

    fn effective_local_presence(&self) -> PresenceState {
        if self.locked_away.load(Ordering::SeqCst) {
            PresenceState {
                availability: AvailabilityStatus::Away,
                status_note: None,
            }
        } else {
            self.local_presence.lock().expect("local_presence lock").clone()
        }
    }

    pub fn set_local_presence(
        &self,
        user_id: Uuid,
        availability: AvailabilityStatus,
        status_note: Option<String>,
    ) {
        *self.local_user_id.lock().expect("local_user_id lock") = Some(user_id);
        *self.local_presence.lock().expect("local_presence lock") = PresenceState {
            availability,
            status_note,
        };
        let eff = self.effective_local_presence();
        self.presence_by_user
            .lock()
            .expect("presence_by_user lock")
            .insert(user_id, eff.clone());
        let frame = Self::build_presence_track_frame(
            user_id,
            &eff,
            self.share_last_active.load(Ordering::SeqCst),
            &self.next_ref(),
        );
        self.send_frame(frame);
    }

    pub fn set_share_last_active(&self, user_id: Uuid, enabled: bool) {
        self.share_last_active.store(enabled, Ordering::SeqCst);
        let eff = self.effective_local_presence();
        let frame = Self::build_presence_track_frame(user_id, &eff, enabled, &self.next_ref());
        self.send_frame(frame);
    }

    pub fn record_peer_presence_leave(&self, peer_id: Uuid, shared: bool, now: DateTime<Utc>) {
        self.peer_share_last_active
            .lock()
            .expect("peer_share_last_active lock")
            .insert(peer_id, shared);
        self.peer_last_active
            .lock()
            .expect("peer_last_active lock")
            .insert(peer_id, if shared { Some(now) } else { None });
    }

    pub fn last_active_map(&self) -> HashMap<String, Option<DateTime<Utc>>> {
        self.peer_last_active
            .lock()
            .expect("peer_last_active lock")
            .iter()
            .map(|(uid, ts)| (uid.to_string(), *ts))
            .collect()
    }

    pub fn resolve_peer_last_active(
        &self,
        peer_id: Uuid,
        profile: Option<&crate::supabase::ProfileRow>,
    ) -> Option<DateTime<Utc>> {
        if let Some(p) = profile {
            if !p.share_last_active {
                return None;
            }
        }
        let rt_entry = self
            .peer_last_active
            .lock()
            .expect("peer_last_active lock")
            .get(&peer_id)
            .copied();
        match rt_entry {
            Some(None) => None,
            Some(Some(rt_ts)) => match profile.and_then(|p| p.last_active_at) {
                Some(db_ts) => Some(rt_ts.max(db_ts)),
                None => Some(rt_ts),
            },
            None => profile.and_then(|p| if p.share_last_active { p.last_active_at } else { None }),
        }
    }

    pub fn set_locked_away(&self, user_id: Uuid, locked: bool) {
        *self.local_user_id.lock().expect("local_user_id lock") = Some(user_id);
        self.locked_away.store(locked, Ordering::SeqCst);
        let eff = self.effective_local_presence();
        self.presence_by_user
            .lock()
            .expect("presence_by_user lock")
            .insert(user_id, eff.clone());
        let frame = Self::build_presence_track_frame(
            user_id,
            &eff,
            self.share_last_active.load(Ordering::SeqCst),
            &self.next_ref(),
        );
        self.send_frame(frame);
    }

    pub fn get_user_presence(&self, user_id: Uuid) -> PresenceState {
        self.presence_by_user
            .lock()
            .expect("presence_by_user lock")
            .get(&user_id)
            .cloned()
            .unwrap_or(PresenceState {
                availability: AvailabilityStatus::Offline,
                status_note: None,
            })
    }

    pub fn presence_map(&self) -> HashMap<String, PresenceState> {
        self.presence_by_user
            .lock()
            .expect("presence_by_user lock")
            .iter()
            .map(|(uid, st)| (uid.to_string(), st.clone()))
            .collect()
    }

    pub fn is_user_online(&self, user_id: Uuid) -> bool {
        let guard = self.presence_by_user.lock().expect("presence_by_user lock");
        guard
            .get(&user_id)
            .is_some_and(|p| p.availability != AvailabilityStatus::Offline)
    }

    pub fn online_user_ids(&self) -> Vec<String> {
        let guard = self.presence_by_user.lock().expect("presence_by_user lock");
        guard
            .iter()
            .filter(|(_, p)| p.availability != AvailabilityStatus::Offline)
            .map(|(id, _)| id.to_string())
            .collect()
    }

    pub fn prune_and_get_typing(&self, conversation_id: Uuid) -> Vec<TypingUserDto> {
        let now = Instant::now();
        let mut guard = self.typing_by_conv.lock().expect("typing_by_conv lock");
        let Some(conv_map) = guard.get_mut(&conversation_id) else {
            return vec![];
        };
        conv_map.retain(|_, entry| entry.expires_at > now);
        conv_map
            .iter()
            .map(|(uid, entry)| TypingUserDto {
                user_id: *uid,
                display_name: entry.display_name.clone(),
            })
            .collect()
    }

    fn send_frame(&self, frame: String) {
        if let Some(tx) = self.outbound_tx.lock().expect("outbound_tx lock").as_ref() {
            let _ = tx.send(frame);
        }
    }

    fn build_room_join_frame(conv_id: Uuid, access_token: Option<&str>, ref_id: &str) -> String {
        serde_json::json!({
            "topic": format!("realtime:room:{conv_id}"),
            "event": "phx_join",
            "payload": {
                "config": { "broadcast": { "self": false } },
                "access_token": access_token.unwrap_or("")
            },
            "ref": ref_id
        })
        .to_string()
    }

    pub fn set_active_conversation(&self, conversation_id: Option<Uuid>) {
        let prev = {
            let mut guard = self.active_room.lock().expect("active_room lock");
            let prev = *guard;
            *guard = conversation_id;
            prev
        };

        if prev == conversation_id {
            return;
        }

        if let Some(old_cid) = prev {
            let leave = serde_json::json!({
                "topic": format!("realtime:room:{old_cid}"),
                "event": "phx_leave",
                "payload": {},
                "ref": self.next_ref()
            })
            .to_string();
            self.send_frame(leave);
        }

        if let Some(new_cid) = conversation_id {
            let tok = self.current_token.lock().expect("token lock").clone();
            let join = Self::build_room_join_frame(new_cid, tok.as_deref(), &self.next_ref());
            self.send_frame(join);
        }
    }

    pub fn push_access_token(&self, access_token: &str) {
        *self.current_token.lock().expect("token lock") = Some(access_token.to_string());
        let mut topics = vec![
            "realtime:public".to_string(),
            "realtime:presence:global".to_string(),
        ];
        if let Some(cid) = *self.active_room.lock().expect("active_room lock") {
            topics.push(format!("realtime:room:{cid}"));
        }
        for topic in topics {
            let frame = serde_json::json!({
                "topic": topic,
                "event": "access_token",
                "payload": { "access_token": access_token },
                "ref": self.next_ref()
            })
            .to_string();
            self.send_frame(frame);
        }
    }

    pub fn broadcast_typing(
        &self,
        conversation_id: Uuid,
        user_id: Uuid,
        display_name: &str,
        is_typing: bool,
    ) {
        let frame = serde_json::json!({
            "topic": format!("realtime:room:{conversation_id}"),
            "event": "broadcast",
            "payload": {
                "type": "broadcast",
                "event": "typing",
                "payload": {
                    "conversation_id": conversation_id,
                    "user_id": user_id,
                    "display_name": display_name,
                    "is_typing": is_typing
                }
            },
            "ref": self.next_ref()
        })
        .to_string();

        self.send_frame(frame);
    }

    pub fn connect_remote<F>(
        &self,
        cfg: SupabaseConfig,
        user_id: Uuid,
        initial_access_token: String,
        token_provider: Option<TokenProvider>,
        on_event: F,
    ) where
        F: Fn(serde_json::Value) + Send + Sync + 'static,
    {
        let preserved_room = *self.active_room.lock().expect("active_room lock");
        let preserved_local = self.local_presence.lock().expect("local_presence lock").clone();
        let preserved_locked = self.locked_away.load(Ordering::SeqCst);
        self.disconnect();
        *self.active_room.lock().expect("active_room lock") = preserved_room;
        *self.local_presence.lock().expect("local_presence lock") = preserved_local.clone();
        *self.local_user_id.lock().expect("local_user_id lock") = Some(user_id);
        self.locked_away.store(preserved_locked, Ordering::SeqCst);
        let eff_initial = self.effective_local_presence();
        self.presence_by_user
            .lock()
            .expect("presence_by_user lock")
            .insert(user_id, eff_initial);
        *self.current_token.lock().expect("token lock") = Some(initial_access_token.clone());

        let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
        *self.shutdown_tx.lock().expect("shutdown_tx lock") = Some(stop_tx);

        let ws_base = cfg
            .url
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        let ws_url = format!(
            "{ws_base}/realtime/v1/websocket?apikey={}&vsn=1.0.0",
            cfg.anon_key
        );

        let presence_by_user = Arc::clone(&self.presence_by_user);
        let presence_refs_by_user = Arc::clone(&self.presence_refs_by_user);
        let local_presence = Arc::clone(&self.local_presence);
        let locked_away = Arc::clone(&self.locked_away);
        let share_last_active = Arc::clone(&self.share_last_active);
        let peer_share_last_active = Arc::clone(&self.peer_share_last_active);
        let peer_last_active = Arc::clone(&self.peer_last_active);
        let typing_by_conv = Arc::clone(&self.typing_by_conv);
        let active_room = Arc::clone(&self.active_room);
        let current_token = Arc::clone(&self.current_token);
        let outbound_slot = Arc::clone(&self.outbound_tx);
        let on_event = Arc::new(on_event);

        tokio::spawn(async move {
            let mut backoff = Duration::from_secs(1);
            let mut is_first_attempt = true;

            loop {
                if *stop_rx.borrow() {
                    break;
                }

                let token = if is_first_attempt {
                    is_first_attempt = false;
                    if super::auth::jwt_is_expiring(&initial_access_token, 60) {
                        if let Some(ref provider) = token_provider {
                            if let Some(fresh) = provider().await {
                                *current_token.lock().expect("token lock") = Some(fresh.clone());
                                fresh
                            } else {
                                initial_access_token.clone()
                            }
                        } else {
                            initial_access_token.clone()
                        }
                    } else {
                        initial_access_token.clone()
                    }
                } else if let Some(ref provider) = token_provider {
                    match provider().await {
                        Some(fresh) => {
                            *current_token.lock().expect("token lock") = Some(fresh.clone());
                            fresh
                        }
                        None => current_token
                            .lock()
                            .expect("token lock")
                            .clone()
                            .unwrap_or_else(|| initial_access_token.clone()),
                    }
                } else {
                    current_token
                        .lock()
                        .expect("token lock")
                        .clone()
                        .unwrap_or_else(|| initial_access_token.clone())
                };

                let ws_stream = match connect_async(&ws_url).await {
                    Ok((stream, _)) => stream,
                    Err(_) => {
                        tracing::warn!("Supabase Realtime WebSocket connection failed; retrying");
                        tokio::select! {
                            _ = stop_rx.changed() => {
                                if *stop_rx.borrow() { break; }
                            }
                            _ = tokio::time::sleep(backoff) => {}
                        }
                        backoff = (backoff * 2).min(Duration::from_secs(30));
                        continue;
                    }
                };

                backoff = Duration::from_secs(1);
                let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
                *outbound_slot.lock().expect("outbound_tx lock") = Some(out_tx);
                let (mut write, mut read) = ws_stream.split();

                let join_db = serde_json::json!({
                    "topic": "realtime:public",
                    "event": "phx_join",
                    "payload": {
                        "config": {
                            "postgres_changes": [
                                { "event": "*", "schema": "public", "table": "messages" },
                                { "event": "*", "schema": "public", "table": "message_reads" },
                                { "event": "*", "schema": "public", "table": "pinned_messages" },
                                { "event": "*", "schema": "public", "table": "message_reactions" },
                                { "event": "*", "schema": "public", "table": "poll_votes" },
                                { "event": "*", "schema": "public", "table": "poll_closures" },
                                { "event": "*", "schema": "public", "table": "conversations" },
                                { "event": "*", "schema": "public", "table": "conversation_members" },
                                { "event": "*", "schema": "public", "table": "contacts" },
                                { "event": "*", "schema": "public", "table": "contact_requests" },
                                { "event": "*", "schema": "public", "table": "blocked_users" },
                                { "event": "*", "schema": "public", "table": "phone_drop_items" },
                                { "event": "DELETE", "schema": "public", "table": "phone_drop_channels" }
                            ]
                        },
                        "access_token": token
                    },
                    "ref": "1"
                })
                .to_string();
                let _ = write.send(WsMessage::Text(join_db.into())).await;

                let join_presence = serde_json::json!({
                    "topic": "realtime:presence:global",
                    "event": "phx_join",
                    "payload": {
                        "config": { "presence": { "key": user_id.to_string() } },
                        "access_token": token
                    },
                    "ref": "2"
                })
                .to_string();
                let _ = write.send(WsMessage::Text(join_presence.into())).await;

                let eff_presence = if locked_away.load(Ordering::SeqCst) {
                    PresenceState {
                        availability: AvailabilityStatus::Away,
                        status_note: None,
                    }
                } else {
                    local_presence.lock().expect("local_presence lock").clone()
                };
                let track_presence = Self::build_presence_track_frame(
                    user_id,
                    &eff_presence,
                    share_last_active.load(Ordering::SeqCst),
                    "3",
                );
                let _ = write.send(WsMessage::Text(track_presence.into())).await;
                on_event(serde_json::json!({ "event": "realtime_connected" }));

                let current_room = *active_room.lock().expect("active_room lock");
                if let Some(cid) = current_room {
                    let join_room = Self::build_room_join_frame(cid, Some(&token), "4");
                    let _ = write.send(WsMessage::Text(join_room.into())).await;
                }

                let mut heartbeat = tokio::time::interval(Duration::from_secs(25));
                heartbeat.tick().await;

                let should_stop = loop {
                    tokio::select! {
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() {
                                break true;
                            }
                        }
                        _ = heartbeat.tick() => {
                            let hb = serde_json::json!({
                                "topic": "phoenix",
                                "event": "heartbeat",
                                "payload": {},
                                "ref": "hb"
                            }).to_string();
                            if write.send(WsMessage::Text(hb.into())).await.is_err() {
                                break false;
                            }
                            let needs_refresh = current_token
                                .lock()
                                .expect("token lock")
                                .as_deref()
                                .is_some_and(|t| super::auth::jwt_is_expiring(t, 60));
                            if needs_refresh {
                                if let Some(ref provider) = token_provider {
                                    if let Some(fresh) = provider().await {
                                        *current_token.lock().expect("token lock") = Some(fresh.clone());
                                        let mut topics = vec![
                                            "realtime:public".to_string(),
                                            "realtime:presence:global".to_string(),
                                        ];
                                        if let Some(cid) = *active_room.lock().expect("active_room lock") {
                                            topics.push(format!("realtime:room:{cid}"));
                                        }
                                        for topic in topics {
                                            let frame = serde_json::json!({
                                                "topic": topic,
                                                "event": "access_token",
                                                "payload": { "access_token": fresh },
                                                "ref": "tok"
                                            })
                                            .to_string();
                                            if write.send(WsMessage::Text(frame.into())).await.is_err() {
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Some(msg) = out_rx.recv() => {
                            if write.send(WsMessage::Text(msg.into())).await.is_err() {
                                break false;
                            }
                        }
                        incoming = read.next() => {
                            match incoming {
                                Some(Ok(WsMessage::Text(text))) => {
                                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                                        let current_active =
                                            *active_room.lock().expect("active_room lock");
                                        if should_reconnect_on_control_frame(&val, current_active) {
                                            break false;
                                        }
                                        let event =
                                            val.get("event").and_then(|e| e.as_str()).unwrap_or("");
                                        if event == "presence_state" {
                                            if let Some(map) = val.get("payload").and_then(|v| v.as_object()) {
                                                let eff_local = if locked_away.load(Ordering::SeqCst) {
                                                    PresenceState {
                                                        availability: AvailabilityStatus::Away,
                                                        status_note: None,
                                                    }
                                                } else {
                                                    local_presence.lock().expect("local_presence lock").clone()
                                                };
                                                let mut guard = presence_by_user.lock().expect("presence_by_user");
                                                let mut refs_guard = presence_refs_by_user.lock().expect("presence_refs_by_user");
                                                let mut share_guard = peer_share_last_active.lock().expect("peer_share_last_active");
                                                let mut last_guard = peer_last_active.lock().expect("peer_last_active");
                                                guard.clear();
                                                refs_guard.clear();
                                                guard.insert(user_id, eff_local);
                                                for (k, entry_val) in map {
                                                    if let Ok(uid) = Uuid::parse_str(k) {
                                                        if uid != user_id {
                                                            let metas = parse_presence_metas_with_refs(entry_val);
                                                            if let Some((_, latest)) = metas.last().cloned() {
                                                                let mut by_ref = HashMap::new();
                                                                for (r, st) in metas {
                                                                    by_ref.insert(r, st);
                                                                }
                                                                refs_guard.insert(uid, by_ref);
                                                                guard.insert(uid, latest);
                                                                let shared = parse_presence_share_last_active(entry_val);
                                                                share_guard.insert(uid, shared);
                                                                if !shared {
                                                                    last_guard.insert(uid, None);
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        } else if event == "presence_diff" {
                                            if let Some(joins) = val.pointer("/payload/joins").and_then(|v| v.as_object()) {
                                                let mut guard = presence_by_user.lock().expect("presence_by_user");
                                                let mut refs_guard = presence_refs_by_user.lock().expect("presence_refs_by_user");
                                                let mut share_guard = peer_share_last_active.lock().expect("peer_share_last_active");
                                                let mut last_guard = peer_last_active.lock().expect("peer_last_active");
                                                for (k, entry_val) in joins {
                                                    if let Ok(uid) = Uuid::parse_str(k) {
                                                        let metas = parse_presence_metas_with_refs(entry_val);
                                                        if let Some((_, latest)) = metas.last().cloned() {
                                                            let by_ref = refs_guard.entry(uid).or_default();
                                                            for (r, st) in metas {
                                                                by_ref.insert(r, st);
                                                            }
                                                            guard.insert(uid, latest);
                                                            let shared = parse_presence_share_last_active(entry_val);
                                                            share_guard.insert(uid, shared);
                                                            if !shared {
                                                                last_guard.insert(uid, None);
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                            if let Some(leaves) = val.pointer("/payload/leaves").and_then(|v| v.as_object()) {
                                                let mut guard = presence_by_user.lock().expect("presence_by_user");
                                                let mut refs_guard = presence_refs_by_user.lock().expect("presence_refs_by_user");
                                                let mut share_guard = peer_share_last_active.lock().expect("peer_share_last_active");
                                                let mut last_guard = peer_last_active.lock().expect("peer_last_active");
                                                let now = Utc::now();
                                                for (k, entry_val) in leaves {
                                                    if let Ok(uid) = Uuid::parse_str(k) {
                                                        if uid != user_id {
                                                            let metas = parse_presence_metas_with_refs(entry_val);
                                                            if metas.is_empty() {
                                                                refs_guard.remove(&uid);
                                                            } else if let Some(by_ref) = refs_guard.get_mut(&uid) {
                                                                for (r, _) in &metas {
                                                                    by_ref.remove(r);
                                                                }
                                                                if by_ref.is_empty() {
                                                                    refs_guard.remove(&uid);
                                                                }
                                                            }
                                                            if let Some(remaining) = refs_guard.get(&uid).and_then(|m| m.values().next().cloned()) {
                                                                guard.insert(uid, remaining);
                                                            } else {
                                                                guard.remove(&uid);
                                                                let shared = if entry_val.get("metas").is_some() {
                                                                    parse_presence_share_last_active(entry_val)
                                                                } else {
                                                                    share_guard.get(&uid).copied().unwrap_or(true)
                                                                };
                                                                share_guard.insert(uid, shared);
                                                                last_guard.insert(uid, if shared { Some(now) } else { None });
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        } else if event == "broadcast" {
                                            if let Some(payload) = val.pointer("/payload/payload") {
                                                if let (Some(cid_s), Some(uid_s), Some(dn), Some(is_t)) = (
                                                    payload.get("conversation_id").and_then(|v| v.as_str()),
                                                    payload.get("user_id").and_then(|v| v.as_str()),
                                                    payload.get("display_name").and_then(|v| v.as_str()),
                                                    payload.get("is_typing").and_then(|v| v.as_bool()),
                                                ) {
                                                    if let (Ok(cid), Ok(uid)) = (Uuid::parse_str(cid_s), Uuid::parse_str(uid_s)) {
                                                        {
                                                            let mut guard = typing_by_conv.lock().expect("typing_by_conv");
                                                            let m = guard.entry(cid).or_default();
                                                            if is_t {
                                                                m.insert(uid, TypingEntry {
                                                                    display_name: dn.to_string(),
                                                                    expires_at: Instant::now() + Duration::from_millis(3500),
                                                                });
                                                            } else {
                                                                m.remove(&uid);
                                                            }
                                                        }
                                                        if is_t {
                                                            let typing_ref = Arc::clone(&typing_by_conv);
                                                            let on_ev = Arc::clone(&on_event);
                                                            tokio::spawn(async move {
                                                                tokio::time::sleep(Duration::from_millis(3550)).await;
                                                                let now = Instant::now();
                                                                let mut expired = false;
                                                                {
                                                                    let mut guard = typing_ref.lock().expect("typing_by_conv");
                                                                    if let Some(m) = guard.get_mut(&cid) {
                                                                        let before = m.len();
                                                                        m.retain(|_, entry| entry.expires_at > now);
                                                                        expired = m.len() != before;
                                                                    }
                                                                }
                                                                if expired {
                                                                    on_ev(serde_json::json!({
                                                                        "event": "broadcast",
                                                                        "payload": {
                                                                            "payload": {
                                                                                "conversation_id": cid.to_string()
                                                                            }
                                                                        }
                                                                    }));
                                                                }
                                                            });
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                        on_event(val);
                                    }
                                }
                                Some(Ok(_)) => {}
                                _ => break false,
                            }
                        }
                    }
                };

                *outbound_slot.lock().expect("outbound_tx lock") = None;
                if should_stop {
                    break;
                }

                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() { break; }
                    }
                    _ = tokio::time::sleep(backoff) => {}
                }
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        });
    }

    pub fn disconnect(&self) {
        if let Some(tx) = self.shutdown_tx.lock().expect("shutdown lock").take() {
            let _ = tx.send(true);
        }
        *self.outbound_tx.lock().expect("outbound lock") = None;
        *self.current_token.lock().expect("token lock") = None;
        *self.active_room.lock().expect("active_room lock") = None;
        *self.local_user_id.lock().expect("local_user_id lock") = None;
        *self.local_presence.lock().expect("local_presence lock") = PresenceState::default();
        self.locked_away.store(false, Ordering::SeqCst);
        self.presence_by_user.lock().expect("presence_by_user lock").clear();
        self.presence_refs_by_user
            .lock()
            .expect("presence_refs_by_user lock")
            .clear();
        self.typing_by_conv.lock().expect("typing lock").clear();
    }
}
