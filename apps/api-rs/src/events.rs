//! Postgres `LISTEN`/`NOTIFY` hub for real-time conversation and recommendation SSE streams.
//!
//! Mirrors `apps/api/src/conversation-events.ts`:
//! - Single dedicated Postgres connection listening on `tf_conversation_events` and
//!   `tulipfarm_recommendations_v1`.
//! - Startup `pg_notify` probe handshake.
//! - Exponential backoff reconnect (`1s..30s`) with `resync` broadcast on connect/drop.
//! - Bounded LRU preview buffer (`MAX_BUFFERS = 5_000`, `IDLE_TTL = 300s`).
//! - `conceal_stream_details` redaction for restricted viewers.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tulipfarm_db::connect_notification_client;
use uuid::Uuid;

pub const CONVERSATION_EVENT_CHANNEL: &str = "tf_conversation_events";
pub const RECOMMENDATION_EVENT_CHANNEL: &str = "tulipfarm_recommendations_v1";

const MAX_PREVIEW_BUFFERS: usize = 5_000;
const PREVIEW_IDLE_TTL: Duration = Duration::from_secs(300);
const BROADCAST_CAPACITY: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum StreamEvent {
    #[serde(rename = "resync")]
    Resync {
        #[serde(rename = "conversationId")]
        conversation_id: Uuid,
    },
    #[serde(rename = "conversation.event")]
    ConversationEvent {
        #[serde(rename = "conversationId")]
        conversation_id: Uuid,
        payload: Value,
    },
    #[serde(rename = "recommendation.event")]
    RecommendationEvent {
        #[serde(rename = "workspaceId")]
        workspace_id: Uuid,
        payload: Value,
    },
}

#[derive(Debug, Clone)]
struct PreviewEntry {
    text: String,
    updated_at: Instant,
}

#[derive(Debug, Default)]
struct HubInner {
    conversations: HashMap<(Uuid, Uuid), broadcast::Sender<StreamEvent>>,
    recommendations: HashMap<Uuid, broadcast::Sender<StreamEvent>>,
    previews: IndexMap<(Uuid, Uuid, String), PreviewEntry>,
}

/// Shared Postgres `LISTEN`/`NOTIFY` event hub.
#[derive(Debug, Clone)]
pub struct ConversationEventHub {
    inner: Arc<Mutex<HubInner>>,
}

impl Default for ConversationEventHub {
    fn default() -> Self {
        Self::new()
    }
}

impl ConversationEventHub {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HubInner::default())),
        }
    }

    /// Subscribe to events for a `(workspace_id, conversation_id)` pair.
    pub fn subscribe_conversation(
        &self,
        workspace_id: Uuid,
        conversation_id: Uuid,
    ) -> broadcast::Receiver<StreamEvent> {
        let mut inner = self.inner.lock().expect("event hub mutex poisoned");
        let tx = inner
            .conversations
            .entry((workspace_id, conversation_id))
            .or_insert_with(|| broadcast::channel(BROADCAST_CAPACITY).0);
        tx.subscribe()
    }

    /// Subscribe to recommendation events for a workspace.
    pub fn subscribe_recommendations(
        &self,
        workspace_id: Uuid,
    ) -> broadcast::Receiver<StreamEvent> {
        let mut inner = self.inner.lock().expect("event hub mutex poisoned");
        let tx = inner
            .recommendations
            .entry(workspace_id)
            .or_insert_with(|| broadcast::channel(BROADCAST_CAPACITY).0);
        tx.subscribe()
    }

    /// Append a streaming preview delta into the bounded LRU preview buffer.
    pub fn append_preview(
        &self,
        workspace_id: Uuid,
        conversation_id: Uuid,
        turn_id: &str,
        delta: &str,
    ) {
        let now = Instant::now();
        let mut inner = self.inner.lock().expect("event hub mutex poisoned");
        let key = (workspace_id, conversation_id, turn_id.to_string());
        if let Some(mut entry) = inner.previews.shift_remove(&key) {
            entry.text.push_str(delta);
            entry.updated_at = now;
            inner.previews.insert(key, entry);
        } else {
            inner.previews.insert(
                key,
                PreviewEntry {
                    text: delta.to_string(),
                    updated_at: now,
                },
            );
            while inner.previews.len() > MAX_PREVIEW_BUFFERS {
                inner.previews.shift_remove_index(0);
            }
        }
    }

    /// Read the current buffered preview text for a turn, if still fresh.
    pub fn get_preview(
        &self,
        workspace_id: Uuid,
        conversation_id: Uuid,
        turn_id: &str,
    ) -> Option<String> {
        let now = Instant::now();
        let mut inner = self.inner.lock().expect("event hub mutex poisoned");
        let key = (workspace_id, conversation_id, turn_id.to_string());
        let entry = inner.previews.get(&key)?;
        if now.duration_since(entry.updated_at) > PREVIEW_IDLE_TTL {
            inner.previews.shift_remove(&key);
            return None;
        }
        Some(entry.text.clone())
    }

    /// Remove idle preview buffers and closed subscriber channels.
    pub fn sweep(&self) {
        let now = Instant::now();
        let mut inner = self.inner.lock().expect("event hub mutex poisoned");
        inner
            .previews
            .retain(|_, v| now.duration_since(v.updated_at) <= PREVIEW_IDLE_TTL);
        inner.conversations.retain(|_, tx| tx.receiver_count() > 0);
        inner
            .recommendations
            .retain(|_, tx| tx.receiver_count() > 0);
    }

    /// Broadcast a `resync` event to every active conversation subscriber.
    pub fn broadcast_resync_all(&self) {
        let inner = self.inner.lock().expect("event hub mutex poisoned");
        for (&(_, conversation_id), tx) in &inner.conversations {
            let _ = tx.send(StreamEvent::Resync { conversation_id });
        }
    }

    /// Route a raw Postgres notification payload to subscribers.
    pub fn dispatch_notification(&self, channel: &str, payload: &str) {
        let Ok(value) = serde_json::from_str::<Value>(payload) else {
            return;
        };
        if channel == CONVERSATION_EVENT_CHANNEL {
            let Some(ws_str) = value.get("workspaceId").and_then(Value::as_str) else {
                return;
            };
            let Some(conv_str) = value.get("conversationId").and_then(Value::as_str) else {
                return;
            };
            let (Ok(workspace_id), Ok(conversation_id)) =
                (Uuid::parse_str(ws_str), Uuid::parse_str(conv_str))
            else {
                return;
            };
            if let (Some("assistant.delta"), Some(turn_id), Some(delta)) = (
                value.get("type").and_then(Value::as_str),
                value.get("turnId").and_then(Value::as_str),
                value.get("delta").and_then(Value::as_str),
            ) {
                self.append_preview(workspace_id, conversation_id, turn_id, delta);
            }
            let inner = self.inner.lock().expect("event hub mutex poisoned");
            if let Some(tx) = inner.conversations.get(&(workspace_id, conversation_id)) {
                let _ = tx.send(StreamEvent::ConversationEvent {
                    conversation_id,
                    payload: value,
                });
            }
        } else if channel == RECOMMENDATION_EVENT_CHANNEL {
            let Some(ws_str) = value.get("workspaceId").and_then(Value::as_str) else {
                return;
            };
            let Ok(workspace_id) = Uuid::parse_str(ws_str) else {
                return;
            };
            let inner = self.inner.lock().expect("event hub mutex poisoned");
            if let Some(tx) = inner.recommendations.get(&workspace_id) {
                let _ = tx.send(StreamEvent::RecommendationEvent {
                    workspace_id,
                    payload: value,
                });
            }
        }
    }

    /// Spawn the background Postgres `LISTEN` loop with exponential backoff reconnect.
    pub fn spawn_listener(self, database_url: String) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut backoff = Duration::from_secs(1);
            loop {
                match self.run_listen_session(&database_url).await {
                    Ok(()) => {
                        backoff = Duration::from_secs(1);
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, backoff_secs = backoff.as_secs(), "postgres LISTEN disconnected");
                    }
                }
                self.broadcast_resync_all();
                self.sweep();
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        })
    }

    async fn run_listen_session(&self, database_url: &str) -> Result<(), String> {
        let (client, mut msg_rx, conn_task) = connect_notification_client(database_url)
            .await
            .map_err(|e| e.to_string())?;

        client
            .batch_execute(&format!(
                "LISTEN {CONVERSATION_EVENT_CHANNEL}; LISTEN {RECOMMENDATION_EVENT_CHANNEL};"
            ))
            .await
            .map_err(|e| e.to_string())?;

        // Startup self-probe verifying LISTEN is active.
        let probe = format!("probe:{}", Uuid::new_v4());
        let probe_str = probe.as_str();
        client
            .execute(
                "SELECT pg_notify($1, $2)",
                &[&CONVERSATION_EVENT_CHANNEL, &probe_str],
            )
            .await
            .map_err(|e| e.to_string())?;

        self.broadcast_resync_all();
        tracing::info!("postgres LISTEN hub connected");

        while let Some((channel, payload)) = msg_rx.recv().await {
            if payload == probe {
                continue;
            }
            self.dispatch_notification(&channel, &payload);
        }

        conn_task
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

/// Redact internal tool/reasoning fields for viewers without detail access.
pub fn conceal_stream_details(mut payload: Value) -> Value {
    if let Some(obj) = payload.as_object_mut() {
        obj.remove("toolInput");
        obj.remove("toolOutput");
        obj.remove("reasoning");
        obj.remove("sql");
    }
    payload
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatches_conversation_events_and_buffers_deltas() {
        let hub = ConversationEventHub::new();
        let ws = Uuid::new_v4();
        let conv = Uuid::new_v4();
        let mut rx = hub.subscribe_conversation(ws, conv);

        let payload = serde_json::json!({
            "workspaceId": ws,
            "conversationId": conv,
            "type": "assistant.delta",
            "turnId": "t1",
            "delta": "Hello "
        });
        hub.dispatch_notification(CONVERSATION_EVENT_CHANNEL, &payload.to_string());

        let payload2 = serde_json::json!({
            "workspaceId": ws,
            "conversationId": conv,
            "type": "assistant.delta",
            "turnId": "t1",
            "delta": "world"
        });
        hub.dispatch_notification(CONVERSATION_EVENT_CHANNEL, &payload2.to_string());

        assert_eq!(
            hub.get_preview(ws, conv, "t1").as_deref(),
            Some("Hello world")
        );
        assert!(matches!(
            rx.try_recv(),
            Ok(StreamEvent::ConversationEvent { conversation_id, .. }) if conversation_id == conv
        ));
    }

    #[test]
    fn conceals_sensitive_stream_fields() {
        let raw = serde_json::json!({
            "type": "tool.call",
            "toolName": "query",
            "toolInput": { "secret": 1 },
            "toolOutput": "rows",
            "reasoning": "internal",
            "sql": "SELECT 1"
        });
        let redacted = conceal_stream_details(raw);
        assert!(redacted.get("toolInput").is_none());
        assert!(redacted.get("toolOutput").is_none());
        assert!(redacted.get("reasoning").is_none());
        assert!(redacted.get("sql").is_none());
        assert_eq!(
            redacted.get("toolName").and_then(Value::as_str),
            Some("query")
        );
    }
}
