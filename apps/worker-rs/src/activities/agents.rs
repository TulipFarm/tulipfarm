use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tracing::{info, warn};
use tulipfarm_db::PgPool;
use tulipfarm_object_storage::ObjectStore;
use tulipfarm_workspace_storage::action_review::{
    ReviewAction, ReviewPolicy, read_review_policy, should_ask,
};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use url::Url;
use uuid::Uuid;

use crate::activities::llm::{
    LlmMessage, LlmRequest, LlmToolDef, LlmUsage, invoke_llm, resolve_model_route,
    sanitize_chat_title, truncate_str,
};
use crate::sweeps::list_ready_workspaces_page;

const MAX_TOOL_LOOP_TURNS: usize = 8;
const MAX_PART_BYTES: usize = 65_000;
const MAX_HTTP_RESPONSE_BYTES: usize = 128 * 1024;
const TITLE_SYSTEM_PROMPT: &str = "Generate a concise, plain-text title (3 to 7 words, no quotes or markdown) summarizing this conversation.";

#[derive(Debug, Error)]
pub enum AgentActivityError {
    #[error("invalid identifier for {field}: {value}")]
    InvalidUuid { field: &'static str, value: String },
    #[error("workspace runtime not configured")]
    RuntimeUnavailable,
    #[error("workspace storage error: {0}")]
    Storage(String),
    #[error("LLM error: {0}")]
    Llm(String),
    #[error("tool error: {0}")]
    Tool(String),
}

fn parse_uuid(field: &'static str, value: &str) -> Result<Uuid, AgentActivityError> {
    Uuid::parse_str(value).map_err(|_| AgentActivityError::InvalidUuid {
        field,
        value: value.to_string(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationReplyInput {
    pub workspace_id: String,
    pub conversation_id: String,
    pub turn_id: String,
    #[serde(default)]
    pub needs_title: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedAgentToolInput {
    pub workspace_id: String,
    pub tool_call_id: String,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedToolStepResult {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusinessWorkflowInput {
    pub workspace_id: String,
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvanceWorkflowResult {
    #[serde(alias = "kind")]
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sleep_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seconds: Option<u64>,
}

impl AdvanceWorkflowResult {
    pub fn done() -> Self {
        Self {
            action: "done".to_string(),
            sleep_ms: None,
            seconds: None,
        }
    }

    pub fn cont() -> Self {
        Self {
            action: "continue".to_string(),
            sleep_ms: None,
            seconds: None,
        }
    }

    pub fn wait_ms(ms: u64) -> Self {
        Self {
            action: "wait".to_string(),
            sleep_ms: Some(ms),
            seconds: None,
        }
    }

    pub fn wait_duration_ms(&self) -> u64 {
        self.sleep_ms
            .or_else(|| self.seconds.map(|s| s.saturating_mul(1_000)))
            .unwrap_or(30_000)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskStepInput {
    pub workspace_id: String,
    pub task_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskStepResult {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPlanStepInput {
    pub workspace_id: String,
    pub plan_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanSpecialistRequest {
    pub workspace_id: String,
    pub plan_id: String,
    pub step_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvanceAgentPlanResult {
    pub status: String,
    #[serde(default)]
    pub specialists: Vec<PlanSpecialistRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanDocumentInput {
    pub workspace_id: String,
    pub document_id: String,
    pub render_queue: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEvalRunInput {
    pub workspace_id: String,
    pub eval_run_id: String,
}

fn default_workspace_tools() -> Vec<LlmToolDef> {
    vec![
        LlmToolDef {
            name: "tables.list".to_string(),
            description: "List workspace business tables and their physical names.".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": { "limit": { "type": "integer", "minimum": 1, "maximum": 100 } }
            }),
        },
        LlmToolDef {
            name: "tables.query".to_string(),
            description: "Read rows from a workspace business table.".to_string(),
            input_schema: json!({
                "type": "object",
                "required": ["table"],
                "properties": {
                    "table": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
                }
            }),
        },
        LlmToolDef {
            name: "tables.insert_row".to_string(),
            description: "Insert a new row into a workspace business table.".to_string(),
            input_schema: json!({
                "type": "object",
                "required": ["table", "values"],
                "properties": {
                    "table": { "type": "string" },
                    "values": { "type": "object" }
                }
            }),
        },
        LlmToolDef {
            name: "tables.update_row".to_string(),
            description: "Update an existing row in a workspace business table.".to_string(),
            input_schema: json!({
                "type": "object",
                "required": ["table", "rowId", "values"],
                "properties": {
                    "table": { "type": "string" },
                    "rowId": { "type": "string" },
                    "values": { "type": "object" }
                }
            }),
        },
        LlmToolDef {
            name: "tables.delete_row".to_string(),
            description: "Delete a row from a workspace business table.".to_string(),
            input_schema: json!({
                "type": "object",
                "required": ["table", "rowId"],
                "properties": {
                    "table": { "type": "string" },
                    "rowId": { "type": "string" }
                }
            }),
        },
        LlmToolDef {
            name: "files.list".to_string(),
            description: "List workspace files and folders.".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": { "limit": { "type": "integer", "minimum": 1, "maximum": 100 } }
            }),
        },
        LlmToolDef {
            name: "files.read".to_string(),
            description: "Read metadata and text content of a workspace file by id.".to_string(),
            input_schema: json!({
                "type": "object",
                "required": ["fileId"],
                "properties": { "fileId": { "type": "string" } }
            }),
        },
        LlmToolDef {
            name: "knowledge.search".to_string(),
            description: "Search workspace knowledge records matching a query.".to_string(),
            input_schema: json!({
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }
            }),
        },
    ]
}

fn review_action_for_tool(tool_name: &str) -> Option<ReviewAction> {
    match tool_name {
        "tables.insert_row" | "rows.create" => Some(ReviewAction::CreateRow),
        "tables.update_row" | "rows.update" => Some(ReviewAction::UpdateRow),
        "tables.delete_row" | "rows.delete" => Some(ReviewAction::DeleteRow),
        "tables.create" => Some(ReviewAction::CreateTable),
        "agents.create" => Some(ReviewAction::CreateAgent),
        "skills.create" => Some(ReviewAction::CreateSkill),
        "workflows.create" => Some(ReviewAction::CreateWorkflow),
        _ => None,
    }
}

fn valid_sql_ident(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name.bytes().enumerate().all(|(i, b)| {
            if i == 0 {
                b.is_ascii_lowercase() || b == b'_'
            } else {
                b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'
            }
        })
        && !name.starts_with("tf_")
        && !name.starts_with("pg_")
}

fn validate_outbound_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw).map_err(|e| format!("invalid url: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("only http and https URLs are allowed".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "URL missing host".to_string())?
        .to_ascii_lowercase();
    if host == "localhost"
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host == "metadata.google.internal"
    {
        return Err(format!("disallowed outbound host '{host}'"));
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        let disallowed = match ip {
            IpAddr::V4(v4) => {
                v4.is_private()
                    || v4.is_loopback()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_multicast()
            }
            IpAddr::V6(v6) => {
                v6.is_loopback()
                    || v6.is_unspecified()
                    || v6.is_multicast()
                    || (v6.segments()[0] & 0xfe00) == 0xfc00
                    || (v6.segments()[0] & 0xffc0) == 0xfe80
            }
        };
        if disallowed {
            return Err(format!("disallowed outbound IP '{ip}'"));
        }
    }
    Ok(parsed)
}

fn split_message_parts(text: &str) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return vec!["Done.".to_string()];
    }
    let mut parts = Vec::new();
    let mut remaining = trimmed;
    while !remaining.is_empty() && parts.len() < 32 {
        if remaining.len() <= MAX_PART_BYTES {
            parts.push(remaining.to_string());
            break;
        }
        let mut split_at = MAX_PART_BYTES;
        while split_at > 0 && !remaining.is_char_boundary(split_at) {
            split_at -= 1;
        }
        if split_at == 0 {
            break;
        }
        parts.push(remaining[..split_at].to_string());
        remaining = &remaining[split_at..];
    }
    if parts.is_empty() {
        parts.push("Done.".to_string());
    }
    parts
}

#[allow(clippy::too_many_arguments)]
async fn persist_model_usage(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    activity: &str,
    flow_id: &str,
    membership_id: Option<Uuid>,
    agent_id: Option<Uuid>,
    model_id: &str,
    provider: &str,
    usage: &LlmUsage,
) {
    let usage_id = format!("{activity}:{flow_id}:{}", Uuid::new_v4());
    let activity = activity.to_string();
    let flow_id = flow_id.to_string();
    let model_id = model_id.to_string();
    let provider = provider.to_string();
    let in_tok = usage.input_tokens as i64;
    let out_tok = usage.output_tokens as i64;
    let cached_tok = usage.cache_read_tokens as i64;
    let _ = rt
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_model_usage");
                    let sql = format!(
                        "INSERT INTO {tbl} (id, activity, flow_id, membership_id, agent_id, model_id, model_provider, paid_by, input_tokens, output_tokens, cached_tokens) \
                         VALUES ($1, $2, $3, $4, $5, $6, $7, 'credits', $8, $9, $10) ON CONFLICT (id) DO NOTHING"
                    );
                    let _ = tx
                        .tx
                        .execute(
                            &sql,
                            &[
                                &usage_id,
                                &activity,
                                &flow_id,
                                &membership_id,
                                &agent_id,
                                &model_id,
                                &provider,
                                &in_tok,
                                &out_tok,
                                &cached_tok,
                            ],
                        )
                        .await;
                    Ok(())
                })
            },
        )
        .await;
}

#[allow(clippy::too_many_arguments)]
async fn execute_workspace_tool(
    rt: &WorkspaceRuntime,
    http: &reqwest::Client,
    object_store: Option<&ObjectStore>,
    ws_str: &str,
    tool_name: &str,
    args: &Value,
    review_policy: &ReviewPolicy,
    approved: bool,
) -> Result<(String, Value), AgentActivityError> {
    if let Some(action) = review_action_for_tool(tool_name)
        && !approved
        && should_ask(review_policy, action)
    {
        return Ok((
            "waiting".to_string(),
            json!({
                "approvalRequired": true,
                "action": action.as_str(),
                "tool": tool_name,
                "message": format!("Action '{}' requires human approval under the workspace review policy.", action.as_str()),
            }),
        ));
    }

    match tool_name {
        "tables.list" => {
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(50)
                .clamp(1, 100);
            let rows = rt
                .transaction(
                    ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let tbl = qualified(&tx.schema, "tf_table_catalog");
                            let sql = format!(
                                "SELECT id::text, physical_table, display_name FROM {tbl} WHERE applied_revision IS NOT NULL ORDER BY created_at DESC LIMIT $1"
                            );
                            let res = tx.tx.query(&sql, &[&limit]).await?;
                            let items: Vec<Value> = res
                                .into_iter()
                                .map(|r| {
                                    json!({
                                        "id": r.get::<_, String>(0),
                                        "physicalTable": r.get::<_, String>(1),
                                        "displayName": r.get::<_, String>(2),
                                    })
                                })
                                .collect();
                            Ok(items)
                        })
                    },
                )
                .await
                .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
            Ok(("completed".to_string(), json!({ "tables": rows })))
        }
        "tables.query" => {
            let table_ref = args
                .get("table")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(25)
                .clamp(1, 100);
            let rows = rt
                .transaction(
                    ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let cat = qualified(&tx.schema, "tf_table_catalog");
                            let lookup = format!(
                                "SELECT physical_table FROM {cat} WHERE physical_table = $1 OR lower(display_name) = lower($1) OR id::text = $1 LIMIT 1"
                            );
                            let Some(row) = tx.tx.query_opt(&lookup, &[&table_ref]).await? else {
                                return Ok(json!({ "error": format!("table '{table_ref}' not found"), "rows": [] }));
                            };
                            let phys: String = row.get(0);
                            if !valid_sql_ident(&phys) {
                                return Ok(json!({ "error": "invalid table identifier", "rows": [] }));
                            }
                            let target = qualified(&tx.schema, &phys);
                            let q = format!("SELECT to_jsonb(t) FROM {target} t LIMIT $1");
                            let res = tx.tx.query(&q, &[&limit]).await?;
                            let items: Vec<Value> = res.into_iter().map(|r| r.get::<_, Value>(0)).collect();
                            Ok(json!({ "table": phys, "rows": items }))
                        })
                    },
                )
                .await
                .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
            Ok(("completed".to_string(), rows))
        }
        "tables.insert_row" | "tables.update_row" | "tables.delete_row" => {
            let table_ref = args
                .get("table")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            let row_id = args
                .get("rowId")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let values = args.get("values").cloned().unwrap_or_else(|| json!({}));
            let op = tool_name.to_string();
            let out = rt
                .transaction(
                    ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let cat = qualified(&tx.schema, "tf_table_catalog");
                            let lookup = format!(
                                "SELECT physical_table FROM {cat} WHERE physical_table = $1 OR lower(display_name) = lower($1) OR id::text = $1 LIMIT 1"
                            );
                            let Some(row) = tx.tx.query_opt(&lookup, &[&table_ref]).await? else {
                                return Ok(json!({ "error": format!("table '{table_ref}' not found") }));
                            };
                            let phys: String = row.get(0);
                            if !valid_sql_ident(&phys) {
                                return Ok(json!({ "error": "invalid table identifier" }));
                            }
                            let target = qualified(&tx.schema, &phys);
                            if op == "tables.delete_row" {
                                let Some(raw_id) = row_id else {
                                    return Ok(json!({ "error": "rowId is required" }));
                                };
                                let Ok(rid) = Uuid::parse_str(&raw_id) else {
                                    return Ok(json!({ "error": "invalid rowId UUID" }));
                                };
                                let del = format!("DELETE FROM {target} WHERE id = $1");
                                let deleted = tx.tx.execute(&del, &[&rid]).await?;
                                return Ok(json!({ "table": phys, "deleted": deleted }));
                            }
                            let Some(map) = values.as_object() else {
                                return Ok(json!({ "error": "values must be a JSON object" }));
                            };
                            let cols: Vec<(String, String)> = map
                                .iter()
                                .filter(|(k, _)| valid_sql_ident(k))
                                .map(|(k, v)| {
                                    let val_str = match v {
                                        Value::String(s) => s.clone(),
                                        other => other.to_string(),
                                    };
                                    (k.clone(), val_str)
                                })
                                .collect();
                            if op == "tables.insert_row" {
                                let new_id = Uuid::new_v4();
                                if cols.is_empty() {
                                    let ins = format!("INSERT INTO {target} (id) VALUES ($1)");
                                    tx.tx.execute(&ins, &[&new_id]).await?;
                                } else {
                                    let mut col_names = vec!["id".to_string()];
                                    let mut placeholders = vec!["$1".to_string()];
                                    let mut params: Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>> =
                                        vec![Box::new(new_id)];
                                    for (i, (c, v)) in cols.into_iter().enumerate() {
                                        col_names.push(c);
                                        placeholders.push(format!("${}", i + 2));
                                        params.push(Box::new(v));
                                    }
                                    let ins = format!(
                                        "INSERT INTO {target} ({}) VALUES ({})",
                                        col_names.join(", "),
                                        placeholders.join(", ")
                                    );
                                    let refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = params
                                        .iter()
                                        .map(|p| p.as_ref() as &(dyn tokio_postgres::types::ToSql + Sync))
                                        .collect();
                                    tx.tx.execute(&ins, &refs).await?;
                                }
                                Ok(json!({ "table": phys, "id": new_id.to_string(), "inserted": true }))
                            } else {
                                let Some(raw_id) = row_id else {
                                    return Ok(json!({ "error": "rowId is required" }));
                                };
                                let Ok(rid) = Uuid::parse_str(&raw_id) else {
                                    return Ok(json!({ "error": "invalid rowId UUID" }));
                                };
                                if cols.is_empty() {
                                    return Ok(json!({ "table": phys, "updated": 0 }));
                                }
                                let mut sets = Vec::new();
                                let mut params: Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>> =
                                    vec![Box::new(rid)];
                                for (i, (c, v)) in cols.into_iter().enumerate() {
                                    sets.push(format!("{c} = ${}", i + 2));
                                    params.push(Box::new(v));
                                }
                                let upd = format!("UPDATE {target} SET {} WHERE id = $1", sets.join(", "));
                                let refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = params
                                    .iter()
                                    .map(|p| p.as_ref() as &(dyn tokio_postgres::types::ToSql + Sync))
                                    .collect();
                                let updated = tx.tx.execute(&upd, &refs).await?;
                                Ok(json!({ "table": phys, "id": rid.to_string(), "updated": updated }))
                            }
                        })
                    },
                )
                .await
                .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
            Ok(("completed".to_string(), out))
        }
        "files.list" => {
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(50)
                .clamp(1, 100);
            let files = rt
                .transaction(
                    ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let tbl = qualified(&tx.schema, "tf_files");
                            let sql = format!(
                                "SELECT id::text, kind, name, media_type, size FROM {tbl} WHERE trashed_at IS NULL AND ready = true ORDER BY created_at DESC LIMIT $1"
                            );
                            let rows = tx.tx.query(&sql, &[&limit]).await?;
                            let items: Vec<Value> = rows
                                .into_iter()
                                .map(|r| {
                                    json!({
                                        "id": r.get::<_, String>(0),
                                        "kind": r.get::<_, String>(1),
                                        "name": r.get::<_, String>(2),
                                        "mediaType": r.get::<_, Option<String>>(3),
                                        "size": r.get::<_, Option<i32>>(4),
                                    })
                                })
                                .collect();
                            Ok(items)
                        })
                    },
                )
                .await
                .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
            Ok(("completed".to_string(), json!({ "files": files })))
        }
        "files.read" => {
            let raw_id = args
                .get("fileId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let file_id = parse_uuid("fileId", raw_id)?;
            let meta = rt
                .transaction(
                    ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let tbl = qualified(&tx.schema, "tf_files");
                            let sql = format!(
                                "SELECT name, media_type, size, object_key::text FROM {tbl} WHERE id = $1 AND trashed_at IS NULL AND kind = 'file' LIMIT 1"
                            );
                            let row = tx.tx.query_opt(&sql, &[&file_id]).await?;
                            Ok(row.map(|r| {
                                (
                                    r.get::<_, String>(0),
                                    r.get::<_, Option<String>>(1),
                                    r.get::<_, Option<i32>>(2),
                                    r.get::<_, Option<String>>(3),
                                )
                            }))
                        })
                    },
                )
                .await
                .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
            let Some((name, media_type, size, object_key)) = meta else {
                return Ok((
                    "completed".to_string(),
                    json!({ "error": "file not found" }),
                ));
            };
            let mut content = None;
            if let (Some(store), Some(key)) = (object_store, object_key.as_deref())
                && let Ok(bytes) = store.read_bounded(key, 32_768).await
            {
                let text = String::from_utf8_lossy(&bytes);
                content = Some(truncate_str(&text, 32_768));
            }
            Ok((
                "completed".to_string(),
                json!({
                    "id": file_id.to_string(),
                    "name": name,
                    "mediaType": media_type,
                    "size": size,
                    "content": content,
                }),
            ))
        }
        "knowledge.search" => {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(10)
                .clamp(1, 50);
            let pattern = format!("%{}%", query.replace('%', "\\%"));
            let hits = rt
                .transaction(
                    ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let docs = qualified(&tx.schema, "tf_knowledge_documents");
                            let sql = format!(
                                "SELECT id::text, source_id::text, native_id FROM {docs} WHERE tombstoned_at IS NULL AND native_id ILIKE $1 LIMIT $2"
                            );
                            let rows = tx.tx.query(&sql, &[&pattern, &limit]).await?;
                            let items: Vec<Value> = rows
                                .into_iter()
                                .map(|r| {
                                    json!({
                                        "documentId": r.get::<_, String>(0),
                                        "sourceId": r.get::<_, String>(1),
                                        "nativeId": r.get::<_, String>(2),
                                    })
                                })
                                .collect();
                            Ok(items)
                        })
                    },
                )
                .await
                .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
            Ok((
                "completed".to_string(),
                json!({ "query": query, "results": hits }),
            ))
        }
        "http.request" | "mcp.call" => {
            let url_raw = args
                .get("url")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentActivityError::Tool("missing url".to_string()))?;
            let url = validate_outbound_url(url_raw).map_err(AgentActivityError::Tool)?;
            let method = args
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or(if tool_name == "mcp.call" {
                    "POST"
                } else {
                    "GET"
                })
                .to_ascii_uppercase();
            let req_method = reqwest::Method::from_bytes(method.as_bytes())
                .map_err(|e| AgentActivityError::Tool(e.to_string()))?;
            let mut req = http
                .request(req_method, url)
                .timeout(Duration::from_secs(20));
            if let Some(headers) = args.get("headers").and_then(Value::as_object) {
                for (k, v) in headers {
                    if let Some(val) = v.as_str() {
                        req = req.header(k.as_str(), val);
                    }
                }
            }
            if let Some(body) = args.get("body") {
                req = req.json(body);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| AgentActivityError::Tool(e.to_string()))?;
            let status = resp.status().as_u16();
            let raw = resp
                .text()
                .await
                .map_err(|e| AgentActivityError::Tool(e.to_string()))?;
            let truncated = truncate_str(&raw, MAX_HTTP_RESPONSE_BYTES);
            let parsed_body =
                serde_json::from_str::<Value>(&truncated).unwrap_or(Value::String(truncated));
            Ok((
                "completed".to_string(),
                json!({ "status": status, "body": parsed_body }),
            ))
        }
        "approval.request" => {
            if approved {
                Ok(("completed".to_string(), json!({ "approved": true })))
            } else {
                Ok((
                    "waiting".to_string(),
                    json!({
                        "approvalRequired": true,
                        "prompt": args.get("prompt").and_then(Value::as_str).unwrap_or("Approval required"),
                    }),
                ))
            }
        }
        other => Ok((
            "completed".to_string(),
            json!({ "error": format!("unsupported tool '{other}'") }),
        )),
    }
}

pub async fn process_conversation_reply(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    object_store: Option<&ObjectStore>,
    input: &ConversationReplyInput,
) -> Result<(), AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let conv_id = parse_uuid("conversationId", &input.conversation_id)?;
    let turn_id = parse_uuid("turnId", &input.turn_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let claimed = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let turns = qualified(&tx.schema, "tf_conversation_turns");
                    let convs = qualified(&tx.schema, "tf_conversations");
                    let msgs = qualified(&tx.schema, "tf_conversation_messages");
                    let parts = qualified(&tx.schema, "tf_conversation_parts");
                    let tables = qualified(&tx.schema, "tf_table_catalog");

                    let sel_turn = format!(
                        "SELECT status, generation FROM {turns} WHERE id = $1 AND conversation_id = $2 FOR UPDATE"
                    );
                    let Some(turn_row) = tx.tx.query_opt(&sel_turn, &[&turn_id, &conv_id]).await? else {
                        return Ok(None);
                    };
                    let status: String = turn_row.get(0);
                    if matches!(status.as_str(), "completed" | "cancelled" | "failed") {
                        return Ok(None);
                    }
                    let upd_turn = format!(
                        "UPDATE {turns} SET status = 'processing', attempts = attempts + 1, lease_until = clock_timestamp() + interval '5 minutes', error_code = NULL WHERE id = $1"
                    );
                    tx.tx.execute(&upd_turn, &[&turn_id]).await?;

                    let sel_conv = format!(
                        "SELECT owner_membership_id, title FROM {convs} WHERE id = $1"
                    );
                    let conv_row = tx.tx.query_one(&sel_conv, &[&conv_id]).await?;
                    let owner_membership_id: Uuid = conv_row.get(0);

                    let sel_msgs = format!(
                        "SELECT m.author_kind, string_agg(p.text, '' ORDER BY p.ordinal) \
                         FROM {msgs} m JOIN {parts} p ON p.message_id = m.id AND p.conversation_id = m.conversation_id \
                         WHERE m.conversation_id = $1 \
                         GROUP BY m.id, m.sequence, m.author_kind \
                         ORDER BY m.sequence ASC LIMIT 60"
                    );
                    let msg_rows = tx.tx.query(&sel_msgs, &[&conv_id]).await?;
                    let history: Vec<LlmMessage> = msg_rows
                        .into_iter()
                        .map(|r| {
                            let kind: String = r.get(0);
                            let text: String = r.get(1);
                            if kind == "assistant" {
                                LlmMessage::assistant(text, Vec::new())
                            } else {
                                LlmMessage::user(text)
                            }
                        })
                        .collect();

                    let sel_tables = format!(
                        "SELECT physical_table, display_name FROM {tables} WHERE applied_revision IS NOT NULL LIMIT 30"
                    );
                    let table_names: Vec<String> = tx
                        .tx
                        .query(&sel_tables, &[])
                        .await
                        .unwrap_or_default()
                        .into_iter()
                        .map(|r| format!("{} ({})", r.get::<_, String>(1), r.get::<_, String>(0)))
                        .collect();

                    let review_policy =
                        read_review_policy(&*tx.tx, &tx.schema, tx.common_version)
                            .await
                            .unwrap_or_else(|_| ReviewPolicy::legacy_default());

                    Ok(Some((owner_membership_id, history, table_names, review_policy)))
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    let Some((owner_membership_id, mut messages, table_names, review_policy)) = claimed else {
        return Ok(());
    };

    if messages.is_empty() {
        messages.push(LlmMessage::user("Hello"));
    }

    let route = match resolve_model_route(None, false) {
        Ok(r) => r,
        Err(err) => {
            mark_turn_failed(rt, &ws_str, turn_id, "model-unavailable").await;
            return Err(AgentActivityError::Llm(err.to_string()));
        }
    };

    let mut system_prompt = String::from(
        "You are TulipFarm's workspace assistant. Use workspace tools to inspect real business tables, files, and knowledge before answering. Never fabricate tool results or claim pending approvals succeeded.",
    );
    if !table_names.is_empty() {
        system_prompt.push_str("\nAvailable workspace tables: ");
        system_prompt.push_str(&table_names.join(", "));
    }

    let tools = default_workspace_tools();
    let mut total_usage = LlmUsage::default();
    let mut tool_seq: i32 = 0;
    let mut final_text = String::new();
    let mut response_model = route.model.clone();

    for _ in 0..MAX_TOOL_LOOP_TURNS {
        let req = LlmRequest {
            route: route.clone(),
            system: Some(system_prompt.clone()),
            messages: messages.clone(),
            tools: tools.clone(),
            max_output_tokens: route.max_output_tokens,
            temperature: None,
            stream: true,
            timeout_ms: 90_000,
        };
        let resp = match invoke_llm(http, &req).await {
            Ok(r) => r,
            Err(err) => {
                mark_turn_failed(rt, &ws_str, turn_id, "model-request-failed").await;
                return Err(AgentActivityError::Llm(err.to_string()));
            }
        };
        total_usage.add(&resp.usage);
        if !resp.model.is_empty() {
            response_model = resp.model.clone();
        }
        if resp.tool_calls.is_empty() {
            final_text = resp.text;
            break;
        }
        messages.push(LlmMessage::assistant(
            resp.text.clone(),
            resp.tool_calls.clone(),
        ));
        let mut blocked_message: Option<String> = None;
        for tc in &resp.tool_calls {
            tool_seq += 1;
            let (status, output) = execute_workspace_tool(
                rt,
                http,
                object_store,
                &ws_str,
                &tc.name,
                &tc.arguments,
                &review_policy,
                false,
            )
            .await?;
            let db_status = if status == "waiting" {
                "blocked"
            } else {
                "completed"
            };
            record_conversation_tool_call(
                rt, &ws_str, conv_id, turn_id, tool_seq, &tc.name, db_status,
            )
            .await;
            if status == "waiting" {
                blocked_message = Some(
                    output
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("This action requires your approval before I can proceed.")
                        .to_string(),
                );
            }
            messages.push(LlmMessage::tool_result(
                tc.id.clone(),
                serde_json::to_string(&output).unwrap_or_else(|_| "{}".to_string()),
            ));
        }
        if let Some(msg) = blocked_message {
            final_text = msg;
            break;
        }
    }

    let parts = split_message_parts(&final_text);
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let convs = qualified(&tx.schema, "tf_conversations");
                let msgs = qualified(&tx.schema, "tf_conversation_messages");
                let parts_tbl = qualified(&tx.schema, "tf_conversation_parts");
                let turns = qualified(&tx.schema, "tf_conversation_turns");
                let results = qualified(&tx.schema, "tf_conversation_results");

                let seq_sql = format!(
                    "UPDATE {convs} SET next_message_sequence = next_message_sequence + 1, activity_at = clock_timestamp() WHERE id = $1 RETURNING next_message_sequence - 1"
                );
                let seq_row = tx.tx.query_one(&seq_sql, &[&conv_id]).await?;
                let sequence: i32 = seq_row.get(0);
                let msg_id = Uuid::new_v4();

                let ins_msg = format!(
                    "INSERT INTO {msgs} (id, conversation_id, sequence, author_kind, membership_id) VALUES ($1, $2, $3, 'assistant', NULL)"
                );
                tx.tx
                    .execute(&ins_msg, &[&msg_id, &conv_id, &sequence])
                    .await?;

                let ins_part = format!(
                    "INSERT INTO {parts_tbl} (conversation_id, message_id, ordinal, kind, version, text) VALUES ($1, $2, $3, 'text', 1, $4)"
                );
                for (ordinal, chunk) in parts.iter().enumerate() {
                    tx.tx
                        .execute(&ins_part, &[&conv_id, &msg_id, &(ordinal as i32), chunk])
                        .await?;
                }

                let upd_turn = format!(
                    "UPDATE {turns} SET status = 'completed', response_message_id = $1, lease_until = NULL, error_code = NULL WHERE id = $2"
                );
                tx.tx.execute(&upd_turn, &[&msg_id, &turn_id]).await?;

                let ins_res = format!(
                    "INSERT INTO {results} (conversation_id, turn_id, message_id, sources) VALUES ($1, $2, $3, '[]'::jsonb) ON CONFLICT (turn_id) DO NOTHING"
                );
                let _ = tx.tx.execute(&ins_res, &[&conv_id, &turn_id, &msg_id]).await;

                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    persist_model_usage(
        rt,
        &ws_str,
        "chat",
        &conv_id.to_string(),
        Some(owner_membership_id),
        None,
        &response_model,
        &route.provider,
        &total_usage,
    )
    .await;

    info!(
        workspace_id = %ws,
        conversation_id = %conv_id,
        turn_id = %turn_id,
        input_tokens = total_usage.input_tokens,
        output_tokens = total_usage.output_tokens,
        "conversation reply processed"
    );
    Ok(())
}

async fn mark_turn_failed(rt: &WorkspaceRuntime, ws_str: &str, turn_id: Uuid, code: &str) {
    let code = code.to_string();
    let _ = rt
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let turns = qualified(&tx.schema, "tf_conversation_turns");
                    let sql = format!(
                        "UPDATE {turns} SET status = 'failed', lease_until = NULL, error_code = $1 WHERE id = $2 AND status = 'processing'"
                    );
                    let _ = tx.tx.execute(&sql, &[&code, &turn_id]).await;
                    Ok(())
                })
            },
        )
        .await;
}

async fn record_conversation_tool_call(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    conv_id: Uuid,
    turn_id: Uuid,
    sequence: i32,
    tool: &str,
    status: &str,
) {
    if !(1..=8).contains(&sequence) {
        return;
    }
    let normalized_tool: String = tool
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || *c == '.')
        .take(63)
        .collect();
    if normalized_tool.is_empty() || !normalized_tool.starts_with(|c: char| c.is_ascii_lowercase())
    {
        return;
    }
    let status = status.to_string();
    let _ = rt
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_conversation_tool_calls");
                    let sql = format!(
                        "INSERT INTO {tbl} (id, conversation_id, turn_id, sequence, tool, status) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (turn_id, sequence) DO UPDATE SET status = EXCLUDED.status"
                    );
                    let id = Uuid::new_v4();
                    let _ = tx
                        .tx
                        .execute(&sql, &[&id, &conv_id, &turn_id, &sequence, &normalized_tool, &status])
                        .await;
                    Ok(())
                })
            },
        )
        .await;
}

pub async fn generate_conversation_title(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    workspace_id: &str,
    conversation_id: &str,
) -> Result<bool, AgentActivityError> {
    let ws = parse_uuid("workspaceId", workspace_id)?;
    let conv_id = parse_uuid("conversationId", conversation_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let fetched = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let convs = qualified(&tx.schema, "tf_conversations");
                    let msgs = qualified(&tx.schema, "tf_conversation_messages");
                    let parts = qualified(&tx.schema, "tf_conversation_parts");

                    let sel_conv = format!(
                        "SELECT owner_membership_id, title_manual FROM {convs} WHERE id = $1"
                    );
                    let Some(row) = tx.tx.query_opt(&sel_conv, &[&conv_id]).await? else {
                        return Ok(None);
                    };
                    let owner_membership_id: Uuid = row.get(0);
                    let manual: bool = row.get(1);
                    if manual {
                        return Ok(None);
                    }
                    let sel_first = format!(
                        "SELECT m.author_kind, string_agg(p.text, '' ORDER BY p.ordinal) \
                         FROM {msgs} m JOIN {parts} p ON p.message_id = m.id AND p.conversation_id = m.conversation_id \
                         WHERE m.conversation_id = $1 \
                         GROUP BY m.id, m.sequence, m.author_kind \
                         ORDER BY m.sequence ASC LIMIT 2"
                    );
                    let rows = tx.tx.query(&sel_first, &[&conv_id]).await?;
                    if rows.is_empty() {
                        return Ok(None);
                    }
                    let excerpt: String = rows
                        .into_iter()
                        .map(|r| format!("{}: {}", r.get::<_, String>(0), truncate_str(&r.get::<_, String>(1), 1000)))
                        .collect::<Vec<_>>()
                        .join("\n");
                    Ok(Some((owner_membership_id, excerpt)))
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    let Some((owner_membership_id, excerpt)) = fetched else {
        return Ok(true);
    };

    let route =
        resolve_model_route(None, true).map_err(|e| AgentActivityError::Llm(e.to_string()))?;
    let req = LlmRequest {
        route: route.clone(),
        system: Some(TITLE_SYSTEM_PROMPT.to_string()),
        messages: vec![LlmMessage::user(excerpt)],
        tools: Vec::new(),
        max_output_tokens: 64,
        temperature: Some(0.2),
        stream: false,
        timeout_ms: 20_000,
    };
    let resp = invoke_llm(http, &req)
        .await
        .map_err(|e| AgentActivityError::Llm(e.to_string()))?;
    let Some(title) = sanitize_chat_title(&resp.text) else {
        return Ok(false);
    };

    let saved_title = title.clone();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_conversations");
                let sql = format!(
                    "UPDATE {tbl} SET title = $1, title_revision = title_revision + 1 WHERE id = $2 AND title_manual = false"
                );
                tx.tx.execute(&sql, &[&saved_title, &conv_id]).await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    persist_model_usage(
        rt,
        &ws_str,
        "chat-title",
        &conv_id.to_string(),
        Some(owner_membership_id),
        None,
        if resp.model.is_empty() {
            &route.model
        } else {
            &resp.model
        },
        &route.provider,
        &resp.usage,
    )
    .await;

    Ok(true)
}

pub async fn execute_agent_tool(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    object_store: Option<&ObjectStore>,
    input: &BoundedAgentToolInput,
) -> Result<BoundedToolStepResult, AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let review_policy = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    Ok(read_review_policy(&*tx.tx, &tx.schema, tx.common_version)
                        .await
                        .unwrap_or_else(|_| ReviewPolicy::legacy_default()))
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    let tool_name = input
        .payload
        .get("tool")
        .and_then(Value::as_str)
        .unwrap_or("tables.list");
    let args = input
        .payload
        .get("arguments")
        .or_else(|| input.payload.get("input"))
        .unwrap_or(&input.payload);
    let approved = input
        .payload
        .get("approved")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let (status, output) = execute_workspace_tool(
        rt,
        http,
        object_store,
        &ws_str,
        tool_name,
        args,
        &review_policy,
        approved,
    )
    .await?;

    Ok(BoundedToolStepResult {
        status,
        output: Some(output),
    })
}

pub fn resolve_workflow_value(template: &Value, context: &Value) -> Value {
    match template {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.starts_with("{{")
                && trimmed.ends_with("}}")
                && trimmed.matches("{{").count() == 1
            {
                let path = trimmed[2..trimmed.len() - 2].trim();
                return lookup_dotted_path(context, path)
                    .cloned()
                    .unwrap_or(Value::Null);
            }
            let mut result = s.clone();
            while let Some(start) = result.find("{{") {
                let Some(rel_end) = result[start + 2..].find("}}") else {
                    break;
                };
                let end = start + 2 + rel_end;
                let expr = result[start + 2..end].trim();
                let replacement = match lookup_dotted_path(context, expr) {
                    Some(Value::String(v)) => v.clone(),
                    Some(Value::Null) | None => String::new(),
                    Some(other) => other.to_string(),
                };
                result.replace_range(start..end + 2, &replacement);
            }
            Value::String(result)
        }
        Value::Array(arr) => Value::Array(
            arr.iter()
                .map(|v| resolve_workflow_value(v, context))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                out.insert(k.clone(), resolve_workflow_value(v, context));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn lookup_dotted_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let mut cur = root;
    for part in path.split('.') {
        cur = match cur {
            Value::Object(m) => m.get(part)?,
            Value::Array(a) => a.get(part.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    Some(cur)
}

pub fn evaluate_workflow_condition(op: &str, left: &Value, right: &Value) -> bool {
    match op {
        "eq" | "equals" | "==" => left == right,
        "neq" | "notEquals" | "!=" => left != right,
        "gt" | ">" => left
            .as_f64()
            .zip(right.as_f64())
            .is_some_and(|(a, b)| a > b),
        "gte" | ">=" => left
            .as_f64()
            .zip(right.as_f64())
            .is_some_and(|(a, b)| a >= b),
        "lt" | "<" => left
            .as_f64()
            .zip(right.as_f64())
            .is_some_and(|(a, b)| a < b),
        "lte" | "<=" => left
            .as_f64()
            .zip(right.as_f64())
            .is_some_and(|(a, b)| a <= b),
        "contains" => match (left, right) {
            (Value::String(a), Value::String(b)) => a.contains(b.as_str()),
            (Value::Array(arr), val) => arr.contains(val),
            _ => false,
        },
        "exists" => !left.is_null(),
        "truthy" => match left {
            Value::Bool(b) => *b,
            Value::Number(n) => n.as_f64().unwrap_or(0.0) != 0.0,
            Value::String(s) => !s.is_empty(),
            Value::Array(a) => !a.is_empty(),
            Value::Object(o) => !o.is_empty(),
            Value::Null => false,
        },
        _ => false,
    }
}

type RecordedWorkflowStep = (String, i32, String, Option<Value>, Option<DateTime<Utc>>);

pub async fn advance_business_workflow(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    object_store: Option<&ObjectStore>,
    input: &BusinessWorkflowInput,
) -> Result<AdvanceWorkflowResult, AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let run_id = parse_uuid("runId", &input.run_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let state = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let runs = qualified(&tx.schema, "tf_workflow_runs");
                    let revs = qualified(&tx.schema, "tf_workflow_revisions");
                    let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");

                    let sel = format!(
                        "SELECT r.status, r.input, v.definition \
                         FROM {runs} r JOIN {revs} v ON v.workflow_id = r.workflow_id AND v.id = r.revision \
                         WHERE r.id = $1 FOR UPDATE OF r"
                    );
                    let Some(row) = tx.tx.query_opt(&sel, &[&run_id]).await? else {
                        return Ok(None);
                    };
                    let status: String = row.get(0);
                    let run_input: Value = row.get(1);
                    let definition: Value = row.get(2);

                    if matches!(status.as_str(), "completed" | "failed" | "cancelled" | "blocked") {
                        return Ok(Some((status, run_input, definition, Vec::new(), ReviewPolicy::legacy_default())));
                    }
                    if status == "queued" {
                        let upd = format!("UPDATE {runs} SET status = 'running' WHERE id = $1");
                        tx.tx.execute(&upd, &[&run_id]).await?;
                    }

                    let sel_steps = format!(
                        "SELECT step_id, ordinal, status, output, due_at FROM {steps_tbl} WHERE run_id = $1 ORDER BY ordinal ASC"
                    );
                    let step_rows = tx.tx.query(&sel_steps, &[&run_id]).await?;
                    let recorded: Vec<RecordedWorkflowStep> = step_rows
                        .into_iter()
                        .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3), r.get(4)))
                        .collect();
                    let policy = read_review_policy(&*tx.tx, &tx.schema, tx.common_version)
                        .await
                        .unwrap_or_else(|_| ReviewPolicy::legacy_default());

                    Ok(Some(("running".to_string(), run_input, definition, recorded, policy)))
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    let Some((status, run_input, definition, recorded_steps, review_policy)) = state else {
        return Ok(AdvanceWorkflowResult::done());
    };

    if matches!(
        status.as_str(),
        "completed" | "failed" | "cancelled" | "blocked"
    ) {
        return Ok(AdvanceWorkflowResult::done());
    }

    let steps = definition
        .get("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut step_outputs = Map::new();
    let mut completed_ids = HashSet::new();
    let mut waiting_map: HashMap<String, Option<DateTime<Utc>>> = HashMap::new();
    for (sid, _, st, out, due) in &recorded_steps {
        if st == "completed" {
            completed_ids.insert(sid.clone());
            step_outputs.insert(
                sid.clone(),
                json!({ "output": out.clone().unwrap_or(Value::Null) }),
            );
        } else if st == "waiting" {
            waiting_map.insert(sid.clone(), *due);
        }
    }

    let context = json!({
        "input": run_input,
        "steps": Value::Object(step_outputs),
    });

    let next_idx = steps.iter().enumerate().find_map(|(i, s)| {
        let sid = s
            .get("id")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("step_{i}"));
        if completed_ids.contains(&sid) {
            None
        } else {
            Some((i, sid, s.clone()))
        }
    });

    let Some((ordinal, step_id, step_def)) = next_idx else {
        rt.transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let runs = qualified(&tx.schema, "tf_workflow_runs");
                    let sql = format!("UPDATE {runs} SET status = 'completed' WHERE id = $1");
                    tx.tx.execute(&sql, &[&run_id]).await?;
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
        return Ok(AdvanceWorkflowResult::done());
    };

    let kind = step_def
        .get("kind")
        .or_else(|| step_def.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("transform");

    if kind == "wait" || kind == "delay" || kind == "wait-until" {
        let now = Utc::now();
        if let Some(due_opt) = waiting_map.get(&step_id) {
            if let Some(due) = due_opt
                && *due > now
            {
                let remaining_ms = (*due - now).num_milliseconds().max(1_000) as u64;
                return Ok(AdvanceWorkflowResult::wait_ms(remaining_ms));
            }
            record_workflow_step_completed(
                rt,
                &ws_str,
                run_id,
                &step_id,
                ordinal as i32,
                json!({ "waited": true }),
            )
            .await?;
            return Ok(AdvanceWorkflowResult::cont());
        }
        let due_at = if kind == "wait-until" {
            let at_val =
                resolve_workflow_value(step_def.get("at").unwrap_or(&Value::Null), &context);
            at_val
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or(now)
        } else {
            let delay_secs = step_def
                .get("seconds")
                .or_else(|| step_def.get("delaySeconds"))
                .and_then(Value::as_i64)
                .unwrap_or(60)
                .clamp(1, 86_400);
            now + chrono::Duration::seconds(delay_secs)
        };
        if due_at <= now {
            record_workflow_step_completed(
                rt,
                &ws_str,
                run_id,
                &step_id,
                ordinal as i32,
                json!({ "waited": true }),
            )
            .await?;
            return Ok(AdvanceWorkflowResult::cont());
        }
        let remaining_ms = (due_at - now).num_milliseconds().max(1_000) as u64;
        let sid_clone = step_id.clone();
        rt.transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let runs = qualified(&tx.schema, "tf_workflow_runs");
                    let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");
                    let ins = format!(
                        "INSERT INTO {steps_tbl} (run_id, step_id, ordinal, status, due_at) VALUES ($1, $2, $3, 'waiting', $4) \
                         ON CONFLICT (run_id, step_id) DO UPDATE SET status = 'waiting'"
                    );
                    tx.tx
                        .execute(&ins, &[&run_id, &sid_clone, &(ordinal as i32), &due_at])
                        .await?;
                    let upd = format!("UPDATE {runs} SET status = 'waiting' WHERE id = $1");
                    tx.tx.execute(&upd, &[&run_id]).await?;
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
        return Ok(AdvanceWorkflowResult::wait_ms(remaining_ms));
    }

    if kind == "human" {
        if !waiting_map.contains_key(&step_id) {
            let prompt_val =
                resolve_workflow_value(step_def.get("prompt").unwrap_or(&Value::Null), &context);
            let prompt_text = match prompt_val {
                Value::String(s) => Some(s),
                Value::Null => None,
                other => Some(other.to_string()),
            };
            let sid_clone = step_id.clone();
            rt.transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let runs = qualified(&tx.schema, "tf_workflow_runs");
                        let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");
                        let ins = format!(
                            "INSERT INTO {steps_tbl} (run_id, step_id, ordinal, status, prompt) VALUES ($1, $2, $3, 'waiting', $4) \
                             ON CONFLICT (run_id, step_id) DO UPDATE SET status = 'waiting'"
                        );
                        tx.tx
                            .execute(&ins, &[&run_id, &sid_clone, &(ordinal as i32), &prompt_text])
                            .await?;
                        let upd = format!("UPDATE {runs} SET status = 'waiting' WHERE id = $1");
                        tx.tx.execute(&upd, &[&run_id]).await?;
                        Ok(())
                    })
                },
            )
            .await
            .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
        }
        return Ok(AdvanceWorkflowResult::wait_ms(300_000));
    }

    let step_result: Result<Value, String> = match kind {
        "condition" | "branch" => {
            let op = step_def
                .get("operator")
                .or_else(|| step_def.get("op"))
                .and_then(Value::as_str)
                .unwrap_or("truthy");
            let left =
                resolve_workflow_value(step_def.get("left").unwrap_or(&Value::Null), &context);
            let right =
                resolve_workflow_value(step_def.get("right").unwrap_or(&Value::Null), &context);
            let passed = evaluate_workflow_condition(op, &left, &right);
            Ok(json!({ "passed": passed, "left": left, "right": right }))
        }
        "prompt" | "llm" | "agent" | "decide" => {
            let prompt_val =
                resolve_workflow_value(step_def.get("prompt").unwrap_or(&Value::Null), &context);
            let prompt_text = match prompt_val {
                Value::String(s) => s,
                other => other.to_string(),
            };
            let requested_model = step_def.get("model").and_then(Value::as_str);
            match resolve_model_route(requested_model, false) {
                Ok(route) => {
                    let req = LlmRequest {
                        route: route.clone(),
                        system: step_def
                            .get("system")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        messages: vec![LlmMessage::user(prompt_text)],
                        tools: Vec::new(),
                        max_output_tokens: route.max_output_tokens,
                        temperature: None,
                        stream: false,
                        timeout_ms: 60_000,
                    };
                    match invoke_llm(http, &req).await {
                        Ok(resp) => {
                            persist_model_usage(
                                rt,
                                &ws_str,
                                "workflow",
                                &run_id.to_string(),
                                None,
                                None,
                                if resp.model.is_empty() {
                                    &route.model
                                } else {
                                    &resp.model
                                },
                                &route.provider,
                                &resp.usage,
                            )
                            .await;
                            Ok(json!({ "text": resp.text, "model": resp.model }))
                        }
                        Err(e) => Err(e.to_string()),
                    }
                }
                Err(e) => Err(e.to_string()),
            }
        }
        "tool" | "table" | "http" => {
            let tool_name =
                step_def
                    .get("tool")
                    .and_then(Value::as_str)
                    .unwrap_or(if kind == "http" {
                        "http.request"
                    } else {
                        "tables.query"
                    });
            let resolved_args = resolve_workflow_value(
                step_def
                    .get("arguments")
                    .or_else(|| step_def.get("input"))
                    .unwrap_or(&json!({})),
                &context,
            );
            match execute_workspace_tool(
                rt,
                http,
                object_store,
                &ws_str,
                tool_name,
                &resolved_args,
                &review_policy,
                true,
            )
            .await
            {
                Ok((_, out)) => Ok(out),
                Err(e) => Err(e.to_string()),
            }
        }
        _ => {
            let expr = step_def
                .get("value")
                .or_else(|| step_def.get("expression"))
                .unwrap_or(&Value::Null);
            Ok(resolve_workflow_value(expr, &context))
        }
    };

    match step_result {
        Ok(output) => {
            let should_stop = kind == "condition"
                && !output
                    .get("passed")
                    .and_then(Value::as_bool)
                    .unwrap_or(true)
                && step_def
                    .get("stopOnFalse")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
            record_workflow_step_completed(rt, &ws_str, run_id, &step_id, ordinal as i32, output)
                .await?;
            if should_stop || ordinal + 1 >= steps.len() {
                rt.transaction(
                    &ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let runs = qualified(&tx.schema, "tf_workflow_runs");
                            let sql =
                                format!("UPDATE {runs} SET status = 'completed' WHERE id = $1");
                            tx.tx.execute(&sql, &[&run_id]).await?;
                            Ok(())
                        })
                    },
                )
                .await
                .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
                Ok(AdvanceWorkflowResult::done())
            } else {
                Ok(AdvanceWorkflowResult::cont())
            }
        }
        Err(err_msg) => {
            rt.transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let runs = qualified(&tx.schema, "tf_workflow_runs");
                        let sql = format!(
                            "UPDATE {runs} SET status = 'failed', error = $1 WHERE id = $2"
                        );
                        tx.tx.execute(&sql, &[&err_msg, &run_id]).await?;
                        Ok(())
                    })
                },
            )
            .await
            .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
            Ok(AdvanceWorkflowResult::done())
        }
    }
}

async fn record_workflow_step_completed(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    run_id: Uuid,
    step_id: &str,
    ordinal: i32,
    output: Value,
) -> Result<(), AgentActivityError> {
    let step_id = step_id.to_string();
    rt.transaction(
        ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let runs = qualified(&tx.schema, "tf_workflow_runs");
                let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");
                let sql = format!(
                    "INSERT INTO {steps_tbl} (run_id, step_id, ordinal, status, output, due_at) VALUES ($1, $2, $3, 'completed', $4, NULL) \
                     ON CONFLICT (run_id, step_id) DO UPDATE SET status = 'completed', output = EXCLUDED.output"
                );
                tx.tx
                    .execute(&sql, &[&run_id, &step_id, &ordinal, &output])
                    .await?;
                let upd = format!("UPDATE {runs} SET status = 'running' WHERE id = $1");
                tx.tx.execute(&upd, &[&run_id]).await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))
}

pub async fn process_agent_task_step(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    object_store: Option<&ObjectStore>,
    input: &AgentTaskStepInput,
) -> Result<AgentTaskStepResult, AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let task_id = parse_uuid("taskId", &input.task_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let started = Instant::now();

    let loaded = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tasks = qualified(&tx.schema, "tf_agent_tasks");
                    let defs = qualified(&tx.schema, "tf_agent_definitions");
                    let msgs = qualified(&tx.schema, "tf_agent_task_messages");

                    let sel = format!(
                        "SELECT t.status, t.agent_id, t.owner_membership_id, t.generation, t.limits, t.tool_calls, t.active_milliseconds, d.definition \
                         FROM {tasks} t JOIN {defs} d ON d.agent_id = t.agent_id AND d.revision = t.definition_revision \
                         WHERE t.id = $1 FOR UPDATE OF t"
                    );
                    let Some(row) = tx.tx.query_opt(&sel, &[&task_id]).await? else {
                        return Ok(None);
                    };
                    let status: String = row.get(0);
                    if status == "completed" {
                        return Ok(None);
                    }
                    let agent_id: Uuid = row.get(1);
                    let owner_membership_id: Uuid = row.get(2);
                    let generation: i32 = row.get(3);
                    let limits: Value = row.get(4);
                    let tool_calls: i32 = row.get(5);
                    let active_ms: i64 = row.get(6);
                    let definition: Value = row.get(7);

                    let sel_msgs = format!(
                        "SELECT sequence, role, text FROM {msgs} WHERE task_id = $1 ORDER BY sequence ASC LIMIT 60"
                    );
                    let msg_rows = tx.tx.query(&sel_msgs, &[&task_id]).await?;
                    let mut max_seq: i32 = -1;
                    let mut history = Vec::new();
                    for r in msg_rows {
                        let seq: i32 = r.get(0);
                        max_seq = max_seq.max(seq);
                        let role: String = r.get(1);
                        let text: String = r.get(2);
                        if role == "agent" {
                            history.push(LlmMessage::assistant(text, Vec::new()));
                        } else {
                            history.push(LlmMessage::user(text));
                        }
                    }
                    let policy = read_review_policy(&*tx.tx, &tx.schema, tx.common_version)
                        .await
                        .unwrap_or_else(|_| ReviewPolicy::legacy_default());

                    Ok(Some((
                        agent_id,
                        owner_membership_id,
                        generation,
                        limits,
                        tool_calls,
                        active_ms,
                        definition,
                        max_seq,
                        history,
                        policy,
                    )))
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    let Some((
        agent_id,
        owner_membership_id,
        generation,
        limits,
        tool_calls_used,
        active_ms_used,
        definition,
        max_seq,
        mut history,
        review_policy,
    )) = loaded
    else {
        return Ok(AgentTaskStepResult {
            status: "done".to_string(),
            wait_ms: None,
        });
    };

    let max_tool_calls = limits
        .get("maxToolCalls")
        .or_else(|| limits.get("toolCalls"))
        .and_then(Value::as_i64)
        .unwrap_or(24) as i32;
    let max_active_ms = limits
        .get("maxActiveMilliseconds")
        .or_else(|| limits.get("activeMilliseconds"))
        .and_then(Value::as_i64)
        .unwrap_or(600_000);

    if tool_calls_used >= max_tool_calls || active_ms_used >= max_active_ms {
        append_task_message_and_complete(
            rt,
            &ws_str,
            task_id,
            max_seq + 1,
            generation,
            "Task stopped after reaching its execution budget.",
            0,
            0,
            true,
        )
        .await?;
        return Ok(AgentTaskStepResult {
            status: "done".to_string(),
            wait_ms: None,
        });
    }

    if history.is_empty() {
        history.push(LlmMessage::user("Execute the assigned task."));
    }

    let model_hint = definition.get("model").and_then(Value::as_str);
    let route = resolve_model_route(model_hint, false)
        .map_err(|e| AgentActivityError::Llm(e.to_string()))?;
    let instructions = definition
        .get("instructions")
        .and_then(Value::as_str)
        .unwrap_or("You are executing a durable private agent task. Use tools to inspect real workspace data. When finished, reply in plain text without tool calls.");

    let req = LlmRequest {
        route: route.clone(),
        system: Some(instructions.to_string()),
        messages: history,
        tools: default_workspace_tools(),
        max_output_tokens: route.max_output_tokens,
        temperature: None,
        stream: true,
        timeout_ms: 90_000,
    };
    let resp = invoke_llm(http, &req)
        .await
        .map_err(|e| AgentActivityError::Llm(e.to_string()))?;

    persist_model_usage(
        rt,
        &ws_str,
        "agent-task",
        &task_id.to_string(),
        Some(owner_membership_id),
        Some(agent_id),
        if resp.model.is_empty() {
            &route.model
        } else {
            &resp.model
        },
        &route.provider,
        &resp.usage,
    )
    .await;

    let elapsed_ms = started.elapsed().as_millis() as i64;
    if resp.tool_calls.is_empty() {
        let final_reply = if resp.text.trim().is_empty() {
            "Task completed.".to_string()
        } else {
            truncate_str(resp.text.trim(), 31_000)
        };
        append_task_message_and_complete(
            rt,
            &ws_str,
            task_id,
            max_seq + 1,
            generation,
            &final_reply,
            0,
            elapsed_ms,
            true,
        )
        .await?;
        return Ok(AgentTaskStepResult {
            status: "done".to_string(),
            wait_ms: None,
        });
    }

    let mut waiting = false;
    let mut tool_summary = Vec::new();
    for tc in &resp.tool_calls {
        let (st, out) = execute_workspace_tool(
            rt,
            http,
            object_store,
            &ws_str,
            &tc.name,
            &tc.arguments,
            &review_policy,
            false,
        )
        .await?;
        if st == "waiting" {
            waiting = true;
        }
        tool_summary.push(format!(
            "[tool:{} status:{}] {}",
            tc.name,
            st,
            truncate_str(&out.to_string(), 2000)
        ));
    }

    let summary_text = truncate_str(&tool_summary.join("\n"), 31_000);
    append_task_message_and_complete(
        rt,
        &ws_str,
        task_id,
        max_seq + 1,
        generation,
        &summary_text,
        resp.tool_calls.len() as i32,
        elapsed_ms,
        false,
    )
    .await?;

    if waiting {
        Ok(AgentTaskStepResult {
            status: "wait".to_string(),
            wait_ms: Some(30_000),
        })
    } else {
        Ok(AgentTaskStepResult {
            status: "continue".to_string(),
            wait_ms: None,
        })
    }
}

#[allow(clippy::too_many_arguments)]
async fn append_task_message_and_complete(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    task_id: Uuid,
    sequence: i32,
    generation: i32,
    text: &str,
    added_tool_calls: i32,
    added_active_ms: i64,
    complete: bool,
) -> Result<(), AgentActivityError> {
    let text = text.to_string();
    rt.transaction(
        ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tasks = qualified(&tx.schema, "tf_agent_tasks");
                let msgs = qualified(&tx.schema, "tf_agent_task_messages");
                let ins = format!(
                    "INSERT INTO {msgs} (task_id, sequence, generation, role, text, sources) VALUES ($1, $2, $3, 'agent', $4, '[]'::jsonb) ON CONFLICT (task_id, sequence) DO NOTHING"
                );
                tx.tx
                    .execute(&ins, &[&task_id, &sequence, &generation, &text])
                    .await?;
                let next_status = if complete { "completed" } else { "pending" };
                let upd = format!(
                    "UPDATE {tasks} SET status = $1, tool_calls = tool_calls + $2, active_milliseconds = active_milliseconds + $3 WHERE id = $4"
                );
                tx.tx
                    .execute(&upd, &[&next_status, &added_tool_calls, &added_active_ms, &task_id])
                    .await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))
}

pub async fn discover_ready_workspaces(
    authoring_pool: Option<&PgPool>,
    after: Option<String>,
    limit: i64,
) -> Result<Vec<String>, AgentActivityError> {
    let Some(pool) = authoring_pool else {
        return Ok(Vec::new());
    };
    let cursor = match after {
        Some(raw) => Some(parse_uuid("after", &raw)?),
        None => None,
    };
    let ids = list_ready_workspaces_page(pool, cursor, limit)
        .await
        .map_err(AgentActivityError::Storage)?;
    Ok(ids.into_iter().map(|u| u.to_string()).collect())
}

pub async fn recover_workspace_page(
    runtime: Option<&WorkspaceRuntime>,
    workspace_id: &str,
    kind: &'static str,
) -> Result<u32, AgentActivityError> {
    let ws = parse_uuid("workspaceId", workspace_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let recovered = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    match kind {
                        "agent-task" => {
                            let activity = qualified(&tx.schema, "tf_agent_task_activity");
                            let sql = format!(
                                "UPDATE {activity} SET status = 'abandoned' WHERE status = 'running' AND expires_at < clock_timestamp()"
                            );
                            let count = tx.tx.execute(&sql, &[]).await?;
                            Ok(count as u32)
                        }
                        "agent-plan" => {
                            let attempts = qualified(&tx.schema, "tf_agent_plan_attempts");
                            let tasks = qualified(&tx.schema, "tf_agent_plan_tasks");
                            let sel = format!(
                                "UPDATE {attempts} SET status = 'yielded', settled_at = clock_timestamp() \
                                 WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until <= clock_timestamp() \
                                 RETURNING plan_id, task_key"
                            );
                            let rows = tx.tx.query(&sel, &[]).await?;
                            for r in &rows {
                                let pid: Uuid = r.get(0);
                                let tkey: String = r.get(1);
                                let reset = format!(
                                    "UPDATE {tasks} SET state = 'ready', updated_at = clock_timestamp() \
                                     WHERE plan_id = $1 AND key = $2 AND state = 'running'"
                                );
                                let _ = tx.tx.execute(&reset, &[&pid, &tkey]).await;
                            }
                            Ok(rows.len() as u32)
                        }
                        _ => Ok(0),
                    }
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    info!(workspace_id = %ws, kind, recovered, "recovery sweep page processed");
    Ok(recovered)
}

#[derive(Debug, Clone)]
pub struct PlanTaskNode {
    pub key: String,
    pub kind: String,
    pub state: String,
    pub specialist_key: Option<String>,
    pub depends_on: Vec<String>,
}

pub fn compute_plan_transitions(
    tasks: &[PlanTaskNode],
) -> (Vec<String>, Vec<String>, Vec<String>, Option<&'static str>) {
    let state_by_key: HashMap<&str, &str> = tasks
        .iter()
        .map(|t| (t.key.as_str(), t.state.as_str()))
        .collect();

    let mut promote_ready = Vec::new();
    let mut mark_blocked = Vec::new();
    let mut dispatch_specialists = Vec::new();

    for task in tasks {
        if task.kind != "work" {
            continue;
        }
        if task.state == "pending" {
            let any_failed = task.depends_on.iter().any(|d| {
                matches!(
                    state_by_key.get(d.as_str()).copied(),
                    Some("failed" | "cancelled" | "blocked")
                )
            });
            let all_completed = task
                .depends_on
                .iter()
                .all(|d| state_by_key.get(d.as_str()).copied() == Some("completed"));
            if any_failed {
                mark_blocked.push(task.key.clone());
            } else if all_completed {
                promote_ready.push(task.key.clone());
                if task.specialist_key.is_some() {
                    dispatch_specialists.push(task.key.clone());
                }
            }
        } else if task.state == "ready" && task.specialist_key.is_some() {
            dispatch_specialists.push(task.key.clone());
        }
    }

    let work_tasks: Vec<&PlanTaskNode> = tasks.iter().filter(|t| t.kind == "work").collect();
    let all_terminal = !work_tasks.is_empty()
        && work_tasks.iter().all(|t| {
            let eff = if mark_blocked.contains(&t.key) {
                "blocked"
            } else if promote_ready.contains(&t.key) {
                "ready"
            } else {
                t.state.as_str()
            };
            matches!(eff, "completed" | "failed" | "cancelled" | "blocked")
        });

    let terminal_lifecycle = if all_terminal {
        let any_failed = work_tasks.iter().any(|t| {
            matches!(t.state.as_str(), "failed" | "blocked") || mark_blocked.contains(&t.key)
        });
        Some(if any_failed { "failed" } else { "completed" })
    } else {
        None
    };

    (
        promote_ready,
        mark_blocked,
        dispatch_specialists,
        terminal_lifecycle,
    )
}

pub async fn advance_agent_plan(
    runtime: Option<&WorkspaceRuntime>,
    input: &AgentPlanStepInput,
) -> Result<AdvanceAgentPlanResult, AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let plan_id = parse_uuid("planId", &input.plan_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let ws_str_for_req = ws_str.clone();
    let plan_id_str = plan_id.to_string();

    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let plans = qualified(&tx.schema, "tf_agent_plans");
                let tasks_tbl = qualified(&tx.schema, "tf_agent_plan_tasks");
                let deps_tbl = qualified(&tx.schema, "tf_agent_plan_dependencies");
                let attempts_tbl = qualified(&tx.schema, "tf_agent_plan_attempts");

                let sel_plan = format!("SELECT lifecycle FROM {plans} WHERE id = $1 FOR UPDATE");
                let Some(plan_row) = tx.tx.query_opt(&sel_plan, &[&plan_id]).await? else {
                    return Ok(AdvanceAgentPlanResult {
                        status: "done".to_string(),
                        specialists: Vec::new(),
                        wait_ms: None,
                    });
                };
                let lifecycle: String = plan_row.get(0);
                if lifecycle != "active" {
                    return Ok(AdvanceAgentPlanResult {
                        status: "done".to_string(),
                        specialists: Vec::new(),
                        wait_ms: None,
                    });
                }

                let reap_sql = format!(
                    "UPDATE {attempts_tbl} SET status = 'yielded', settled_at = clock_timestamp() \
                     WHERE plan_id = $1 AND status = 'running' AND lease_until IS NOT NULL AND lease_until <= clock_timestamp() \
                     RETURNING task_key"
                );
                let reaped = tx.tx.query(&reap_sql, &[&plan_id]).await?;
                for r in &reaped {
                    let tkey: String = r.get(0);
                    let reset = format!(
                        "UPDATE {tasks_tbl} SET state = 'ready', updated_at = clock_timestamp() WHERE plan_id = $1 AND key = $2 AND state = 'running'"
                    );
                    let _ = tx.tx.execute(&reset, &[&plan_id, &tkey]).await;
                }

                let sel_tasks = format!(
                    "SELECT key, kind, state, specialist_key FROM {tasks_tbl} WHERE plan_id = $1 ORDER BY position ASC"
                );
                let task_rows = tx.tx.query(&sel_tasks, &[&plan_id]).await?;
                let sel_deps = format!(
                    "SELECT task_key, depends_on_key FROM {deps_tbl} WHERE plan_id = $1"
                );
                let dep_rows = tx.tx.query(&sel_deps, &[&plan_id]).await?;
                let mut deps_map: HashMap<String, Vec<String>> = HashMap::new();
                for r in dep_rows {
                    deps_map
                        .entry(r.get::<_, String>(0))
                        .or_default()
                        .push(r.get::<_, String>(1));
                }

                let nodes: Vec<PlanTaskNode> = task_rows
                    .into_iter()
                    .map(|r| {
                        let key: String = r.get(0);
                        let depends_on = deps_map.remove(&key).unwrap_or_default();
                        PlanTaskNode {
                            key,
                            kind: r.get(1),
                            state: r.get(2),
                            specialist_key: r.get(3),
                            depends_on,
                        }
                    })
                    .collect();

                let (promote_ready, mark_blocked, dispatch_keys, terminal_lifecycle) =
                    compute_plan_transitions(&nodes);

                for key in &mark_blocked {
                    let upd = format!(
                        "UPDATE {tasks_tbl} SET state = 'blocked', reason = 'Dependency failed', updated_at = clock_timestamp() WHERE plan_id = $1 AND key = $2"
                    );
                    tx.tx.execute(&upd, &[&plan_id, key]).await?;
                }
                for key in &promote_ready {
                    let upd = format!(
                        "UPDATE {tasks_tbl} SET state = 'ready', updated_at = clock_timestamp() WHERE plan_id = $1 AND key = $2"
                    );
                    tx.tx.execute(&upd, &[&plan_id, key]).await?;
                }

                if let Some(final_lc) = terminal_lifecycle {
                    let upd_plan = format!(
                        "UPDATE {plans} SET lifecycle = $1, version = version + 1, updated_at = clock_timestamp() WHERE id = $2"
                    );
                    tx.tx.execute(&upd_plan, &[&final_lc, &plan_id]).await?;
                    return Ok(AdvanceAgentPlanResult {
                        status: "done".to_string(),
                        specialists: Vec::new(),
                        wait_ms: None,
                    });
                }

                let mut specialists = Vec::new();
                for key in dispatch_keys.into_iter().take(4) {
                    let Some(spec_key) = nodes
                        .iter()
                        .find(|n| n.key == key)
                        .and_then(|n| n.specialist_key.as_ref())
                    else {
                        continue;
                    };
                    let gen_sql = format!(
                        "SELECT COALESCE(MAX(generation) + 1, 0) FROM {attempts_tbl} WHERE plan_id = $1 AND task_key = $2"
                    );
                    let next_gen: i32 = tx.tx.query_one(&gen_sql, &[&plan_id, &key]).await?.get(0);
                    let attempt_id = Uuid::new_v4();
                    let ins_att = format!(
                        "INSERT INTO {attempts_tbl} (id, plan_id, task_key, generation, specialist_key, status, lease_until) \
                         VALUES ($1, $2, $3, $4, $5, 'running', clock_timestamp() + interval '2 minutes')"
                    );
                    tx.tx
                        .execute(&ins_att, &[&attempt_id, &plan_id, &key, &next_gen, spec_key])
                        .await?;
                    let upd_task = format!(
                        "UPDATE {tasks_tbl} SET state = 'running', updated_at = clock_timestamp() WHERE plan_id = $1 AND key = $2"
                    );
                    tx.tx.execute(&upd_task, &[&plan_id, &key]).await?;
                    specialists.push(PlanSpecialistRequest {
                        workspace_id: ws_str_for_req.clone(),
                        plan_id: plan_id_str.clone(),
                        step_id: key,
                    });
                }

                if !specialists.is_empty() {
                    let upd_plan = format!(
                        "UPDATE {plans} SET version = version + 1, updated_at = clock_timestamp() WHERE id = $1"
                    );
                    tx.tx.execute(&upd_plan, &[&plan_id]).await?;
                    return Ok(AdvanceAgentPlanResult {
                        status: "specialists".to_string(),
                        specialists,
                        wait_ms: None,
                    });
                }

                let active_count: i64 = tx
                    .tx
                    .query_one(
                        &format!(
                            "SELECT COUNT(*) FROM {tasks_tbl} WHERE plan_id = $1 AND kind = 'work' AND state IN ('running', 'waiting-input', 'waiting-approval')"
                        ),
                        &[&plan_id],
                    )
                    .await?
                    .get(0);

                if active_count > 0 {
                    Ok(AdvanceAgentPlanResult {
                        status: "wait".to_string(),
                        specialists: Vec::new(),
                        wait_ms: Some(15_000),
                    })
                } else {
                    Ok(AdvanceAgentPlanResult {
                        status: "done".to_string(),
                        specialists: Vec::new(),
                        wait_ms: None,
                    })
                }
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))
}

pub async fn run_plan_specialist(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    object_store: Option<&ObjectStore>,
    req: &PlanSpecialistRequest,
) -> Result<(), AgentActivityError> {
    let ws = parse_uuid("workspaceId", &req.workspace_id)?;
    let plan_id = parse_uuid("planId", &req.plan_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let step_key = req.step_id.clone();

    let loaded = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tasks_tbl = qualified(&tx.schema, "tf_agent_plan_tasks");
                    let specs_tbl = qualified(&tx.schema, "tf_agent_plan_specialists");
                    let attempts_tbl = qualified(&tx.schema, "tf_agent_plan_attempts");

                    let sel = format!(
                        "SELECT t.title, t.brief, t.criteria, t.specialist_key, s.definition, a.id \
                         FROM {tasks_tbl} t \
                         LEFT JOIN {specs_tbl} s ON s.plan_id = t.plan_id AND s.key = t.specialist_key \
                         LEFT JOIN {attempts_tbl} a ON a.plan_id = t.plan_id AND a.task_key = t.key AND a.status = 'running' \
                         WHERE t.plan_id = $1 AND t.key = $2 ORDER BY a.generation DESC LIMIT 1"
                    );
                    let Some(row) = tx.tx.query_opt(&sel, &[&plan_id, &step_key]).await? else {
                        return Ok(None);
                    };
                    let policy = read_review_policy(&*tx.tx, &tx.schema, tx.common_version)
                        .await
                        .unwrap_or_else(|_| ReviewPolicy::legacy_default());
                    Ok(Some((
                        row.get::<_, String>(0),
                        row.get::<_, String>(1),
                        row.get::<_, Value>(2),
                        row.get::<_, Option<Value>>(4),
                        row.get::<_, Option<Uuid>>(5),
                        policy,
                    )))
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    let Some((title, brief, criteria, spec_def, attempt_id, review_policy)) = loaded else {
        return Ok(());
    };

    let route = resolve_model_route(
        spec_def
            .as_ref()
            .and_then(|d| d.get("model"))
            .and_then(Value::as_str),
        false,
    )
    .map_err(|e| AgentActivityError::Llm(e.to_string()))?;

    let spec_instructions = spec_def
        .as_ref()
        .and_then(|d| d.get("instructions"))
        .and_then(Value::as_str)
        .unwrap_or("You are a plan specialist executing one bounded step of a workspace plan.");

    let mut messages = vec![LlmMessage::user(format!(
        "Task: {title}\nBrief: {brief}\nCriteria: {criteria}"
    ))];
    let tools = default_workspace_tools();
    let mut final_result = String::new();
    let mut failed_code: Option<String> = None;

    for _ in 0..4 {
        let llm_req = LlmRequest {
            route: route.clone(),
            system: Some(spec_instructions.to_string()),
            messages: messages.clone(),
            tools: tools.clone(),
            max_output_tokens: route.max_output_tokens,
            temperature: None,
            stream: false,
            timeout_ms: 90_000,
        };
        match invoke_llm(http, &llm_req).await {
            Ok(resp) => {
                if resp.tool_calls.is_empty() {
                    final_result = truncate_str(resp.text.trim(), 15_500);
                    break;
                }
                messages.push(LlmMessage::assistant(resp.text, resp.tool_calls.clone()));
                for tc in &resp.tool_calls {
                    let (_, out) = execute_workspace_tool(
                        rt,
                        http,
                        object_store,
                        &ws_str,
                        &tc.name,
                        &tc.arguments,
                        &review_policy,
                        false,
                    )
                    .await?;
                    messages.push(LlmMessage::tool_result(tc.id.clone(), out.to_string()));
                }
            }
            Err(err) => {
                warn!(error = %err, plan_id = %plan_id, step_id = %req.step_id, "plan specialist LLM error");
                failed_code = Some("model-request-failed".to_string());
                break;
            }
        }
    }

    let step_key = req.step_id.clone();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tasks_tbl = qualified(&tx.schema, "tf_agent_plan_tasks");
                let attempts_tbl = qualified(&tx.schema, "tf_agent_plan_attempts");
                if let Some(code) = failed_code {
                    if let Some(aid) = attempt_id {
                        let upd = format!(
                            "UPDATE {attempts_tbl} SET status = 'failed', failure_code = $1, settled_at = clock_timestamp() WHERE id = $2"
                        );
                        tx.tx.execute(&upd, &[&code, &aid]).await?;
                    }
                    let upd_t = format!(
                        "UPDATE {tasks_tbl} SET state = 'failed', reason = $1, updated_at = clock_timestamp() WHERE plan_id = $2 AND key = $3"
                    );
                    tx.tx.execute(&upd_t, &[&code, &plan_id, &step_key]).await?;
                } else {
                    if let Some(aid) = attempt_id {
                        let upd = format!(
                            "UPDATE {attempts_tbl} SET status = 'completed', result = $1, settled_at = clock_timestamp() WHERE id = $2"
                        );
                        tx.tx.execute(&upd, &[&final_result, &aid]).await?;
                    }
                    let upd_t = format!(
                        "UPDATE {tasks_tbl} SET state = 'completed', updated_at = clock_timestamp() WHERE plan_id = $1 AND key = $2"
                    );
                    tx.tx.execute(&upd_t, &[&plan_id, &step_key]).await?;
                }
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    info!(
        workspace_id = %ws,
        plan_id = %plan_id,
        step_id = %req.step_id,
        "plan specialist executed"
    );
    Ok(())
}

fn parse_plan_doc_id(document_id: &str) -> Result<(Uuid, i32, i32), AgentActivityError> {
    let parts: Vec<&str> = document_id.split(':').collect();
    if parts.len() == 3
        && let (Ok(plan_id), Ok(rev), Ok(generation)) = (
            Uuid::parse_str(parts[0]),
            parts[1].parse::<i32>(),
            parts[2].parse::<i32>(),
        )
    {
        return Ok((plan_id, rev, generation));
    }
    let plan_id = parse_uuid("documentId", document_id)?;
    Ok((plan_id, 1, 0))
}

fn render_plan_snapshot_html(title: &str, brief: &str, snapshot: &Value) -> String {
    let esc = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let mut items_html = String::new();
    if let Some(tasks) = snapshot.get("tasks").and_then(Value::as_array) {
        for task in tasks {
            let t_title = task.get("title").and_then(Value::as_str).unwrap_or("Step");
            let t_state = task
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("pending");
            items_html.push_str(&format!(
                "<li><strong>{}</strong> ({})</li>",
                esc(t_title),
                esc(t_state)
            ));
        }
    }
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{}</title></head><body><h1>{}</h1><p>{}</p><ul>{}</ul></body></html>",
        esc(title),
        esc(title),
        esc(brief),
        items_html
    )
}

pub async fn prepare_plan_document(
    runtime: Option<&WorkspaceRuntime>,
    input: &PlanDocumentInput,
) -> Result<Value, AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let (plan_id, revision, generation) = parse_plan_doc_id(&input.document_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let (title, brief, snapshot, stamp_tone) = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let plans = qualified(&tx.schema, "tf_agent_plans");
                    let revs = qualified(&tx.schema, "tf_agent_plan_revisions");
                    let docs = qualified(&tx.schema, "tf_agent_plan_documents");

                    let upd = format!(
                        "UPDATE {docs} SET status = 'rendering', updated_at = clock_timestamp() WHERE plan_id = $1 AND revision = $2 AND generation = $3"
                    );
                    let _ = tx.tx.execute(&upd, &[&plan_id, &revision, &generation]).await;

                    let sel_plan = format!("SELECT title, brief FROM {plans} WHERE id = $1");
                    let (title, brief) = match tx.tx.query_opt(&sel_plan, &[&plan_id]).await? {
                        Some(r) => (r.get::<_, String>(0), r.get::<_, String>(1)),
                        None => ("Plan".to_string(), String::new()),
                    };
                    let sel_rev = format!(
                        "SELECT snapshot FROM {revs} WHERE plan_id = $1 AND revision = $2"
                    );
                    let snapshot = match tx.tx.query_opt(&sel_rev, &[&plan_id, &revision]).await? {
                        Some(r) => r.get::<_, Value>(0),
                        None => json!({}),
                    };
                    let sel_doc = format!(
                        "SELECT stamp_tone FROM {docs} WHERE plan_id = $1 AND revision = $2 AND generation = $3"
                    );
                    let stamp_tone = tx
                        .tx
                        .query_opt(&sel_doc, &[&plan_id, &revision, &generation])
                        .await?
                        .and_then(|r| r.get::<_, Option<String>>(0))
                        .unwrap_or_else(|| "draft".to_string());
                    Ok((title, brief, snapshot, stamp_tone))
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    let html = render_plan_snapshot_html(&title, &brief, &snapshot);
    let digest = hex::encode(Sha256::digest(html.as_bytes()));

    Ok(json!({
        "workspaceId": input.workspace_id,
        "documentId": input.document_id,
        "planId": plan_id.to_string(),
        "revision": revision,
        "generation": generation,
        "stampTone": stamp_tone,
        "html": html,
        "digest": digest,
        "size": html.len(),
    }))
}

pub async fn publish_plan_document(
    runtime: Option<&WorkspaceRuntime>,
    object_store: Option<&ObjectStore>,
    input: &PlanDocumentInput,
    rendered: &Value,
) -> Result<(), AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let (plan_id, revision, generation) = parse_plan_doc_id(&input.document_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let html = rendered
        .get("html")
        .and_then(Value::as_str)
        .unwrap_or("<html></html>");
    let digest = rendered
        .get("digest")
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .unwrap_or_else(|| hex::encode(Sha256::digest(html.as_bytes())));
    let html_size = html.len().max(1) as i32;
    let object_key = Uuid::new_v4();

    if let Some(store) = object_store {
        let key_str = format!("plan-documents/{ws_str}/{object_key}.html");
        let _ = store
            .put_if_absent(&key_str, bytes::Bytes::from(html.as_bytes().to_vec()))
            .await;
    }

    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let docs = qualified(&tx.schema, "tf_agent_plan_documents");
                let sql = format!(
                    "UPDATE {docs} SET status = 'ready', error = NULL, html_object_key = $1, html_size = $2, html_digest = $3, rendered_at = clock_timestamp(), updated_at = clock_timestamp() \
                     WHERE plan_id = $4 AND revision = $5 AND generation = $6"
                );
                tx.tx
                    .execute(
                        &sql,
                        &[&object_key, &html_size, &digest, &plan_id, &revision, &generation],
                    )
                    .await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    Ok(())
}

pub async fn fail_plan_document(
    runtime: Option<&WorkspaceRuntime>,
    input: &PlanDocumentInput,
    reason: &str,
) -> Result<(), AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let (plan_id, revision, generation) = parse_plan_doc_id(&input.document_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let error_code = match reason {
        "too-large" | "quota" | "files" => reason,
        _ => "render",
    }
    .to_string();

    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let docs = qualified(&tx.schema, "tf_agent_plan_documents");
                let sql = format!(
                    "UPDATE {docs} SET status = 'failed', error = $1, updated_at = clock_timestamp() \
                     WHERE plan_id = $2 AND revision = $3 AND generation = $4"
                );
                tx.tx
                    .execute(&sql, &[&error_code, &plan_id, &revision, &generation])
                    .await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    info!(
        workspace_id = %ws,
        document_id = %input.document_id,
        reason,
        "plan document marked failed"
    );
    Ok(())
}

pub fn evaluate_eval_checks(output: &str, checks: &[Value]) -> (bool, Vec<Value>) {
    let mut all_passed = true;
    let mut details = Vec::new();
    for check in checks {
        let kind = check
            .get("kind")
            .or_else(|| check.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("contains");
        let expected = check
            .get("value")
            .or_else(|| check.get("expected"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        let passed = match kind {
            "contains" => output
                .to_ascii_lowercase()
                .contains(&expected.to_ascii_lowercase()),
            "notContains" | "not_contains" => !output
                .to_ascii_lowercase()
                .contains(&expected.to_ascii_lowercase()),
            "equals" => output.trim() == expected.trim(),
            "regex" => Regex::new(expected)
                .map(|re| re.is_match(output))
                .unwrap_or(false),
            _ => !output.trim().is_empty(),
        };
        if !passed {
            all_passed = false;
        }
        details.push(json!({
            "kind": kind,
            "expected": expected,
            "passed": passed,
        }));
    }
    (all_passed, details)
}

pub async fn run_agent_eval(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    input: &AgentEvalRunInput,
) -> Result<(), AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let run_id = parse_uuid("evalRunId", &input.eval_run_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let loaded = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let runs = qualified(&tx.schema, "tf_agent_eval_runs");
                    let defs = qualified(&tx.schema, "tf_agent_definitions");
                    let cases_tbl = qualified(&tx.schema, "tf_agent_eval_cases");

                    let sel = format!(
                        "SELECT r.status, r.agent_id, r.models, r.judge_model, r.repeats, r.case_ids, d.definition \
                         FROM {runs} r JOIN {defs} d ON d.agent_id = r.agent_id AND d.revision = r.definition_revision \
                         WHERE r.id = $1 FOR UPDATE OF r"
                    );
                    let Some(row) = tx.tx.query_opt(&sel, &[&run_id]).await? else {
                        return Ok(None);
                    };
                    let status: String = row.get(0);
                    if matches!(status.as_str(), "completed" | "failed" | "stopped") {
                        return Ok(None);
                    }
                    let upd = format!(
                        "UPDATE {runs} SET status = 'running', started_at = COALESCE(started_at, clock_timestamp()) WHERE id = $1"
                    );
                    tx.tx.execute(&upd, &[&run_id]).await?;

                    let models: Vec<String> = row.get(2);
                    let judge_model: String = row.get(3);
                    let repeats: i32 = row.get(4);
                    let case_ids: Vec<Uuid> = row.get(5);
                    let definition: Value = row.get(6);

                    let sel_cases = format!(
                        "SELECT id, name, body FROM {cases_tbl} WHERE id = ANY($1)"
                    );
                    let case_rows = tx.tx.query(&sel_cases, &[&case_ids]).await?;
                    let cases: Vec<(Uuid, String, Value)> = case_rows
                        .into_iter()
                        .map(|r| (r.get(0), r.get(1), r.get(2)))
                        .collect();

                    Ok(Some((models, judge_model, repeats, definition, cases)))
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    let Some((models, judge_model, repeats, definition, cases)) = loaded else {
        return Ok(());
    };

    let system_prompt = definition
        .get("instructions")
        .and_then(Value::as_str)
        .unwrap_or("You are a helpful TulipFarm agent.")
        .to_string();

    let mut agent_usage = LlmUsage::default();
    let mut judge_usage = LlmUsage::default();
    let mut total_cases = 0usize;
    let mut passed_cases = 0usize;

    for (case_id, case_name, body) in &cases {
        let prompt = body
            .get("prompt")
            .or_else(|| body.get("input"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let checks = body
            .get("checks")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let judge_rubric = body.get("rubric").and_then(Value::as_str);

        for model in &models {
            let Ok(route) = resolve_model_route(Some(model), false) else {
                continue;
            };
            for repeat in 0..repeats {
                total_cases += 1;
                let llm_req = LlmRequest {
                    route: route.clone(),
                    system: Some(system_prompt.clone()),
                    messages: vec![LlmMessage::user(prompt.clone())],
                    tools: Vec::new(),
                    max_output_tokens: 1024,
                    temperature: Some(0.0),
                    stream: false,
                    timeout_ms: 60_000,
                };
                let (mut pass, output_text, check_details) = match invoke_llm(http, &llm_req).await
                {
                    Ok(resp) => {
                        agent_usage.add(&resp.usage);
                        let (ok, details) = evaluate_eval_checks(&resp.text, &checks);
                        (ok, resp.text, details)
                    }
                    Err(err) => (false, format!("error: {err}"), Vec::new()),
                };

                if pass
                    && let Some(rubric) = judge_rubric
                    && let Ok(jroute) = resolve_model_route(Some(&judge_model), true)
                {
                    let jreq = LlmRequest {
                        route: jroute,
                        system: Some("Grade the assistant response against the rubric. Reply PASS or FAIL on the first line.".to_string()),
                        messages: vec![LlmMessage::user(format!(
                            "Prompt: {prompt}\nRubric: {rubric}\nResponse: {output_text}"
                        ))],
                        tools: Vec::new(),
                        max_output_tokens: 64,
                        temperature: Some(0.0),
                        stream: false,
                        timeout_ms: 30_000,
                    };
                    if let Ok(jresp) = invoke_llm(http, &jreq).await {
                        judge_usage.add(&jresp.usage);
                        pass = jresp.text.trim().to_ascii_uppercase().starts_with("PASS");
                    }
                }

                if pass {
                    passed_cases += 1;
                }

                let result_json = json!({
                    "output": truncate_str(&output_text, 8192),
                    "checks": check_details,
                });
                let cid = *case_id;
                let cname = case_name.clone();
                let mname = model.clone();
                rt.transaction(
                    &ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let res_tbl = qualified(&tx.schema, "tf_agent_eval_results");
                            let sql = format!(
                                "INSERT INTO {res_tbl} (run_id, case_id, model, repeat, case_name, pass, result) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7) \
                                 ON CONFLICT (run_id, case_id, model, repeat) DO UPDATE SET pass = EXCLUDED.pass, result = EXCLUDED.result"
                            );
                            tx.tx
                                .execute(&sql, &[&run_id, &cid, &mname, &repeat, &cname, &pass, &result_json])
                                .await?;
                            Ok(())
                        })
                    },
                )
                .await
                .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
            }
        }
    }

    let summary = json!({
        "total": total_cases,
        "passed": passed_cases,
        "passRate": if total_cases == 0 { 0.0 } else { (passed_cases as f64) / (total_cases as f64) },
    });
    let agent_usage_json = serde_json::to_value(&agent_usage).unwrap_or_else(|_| json!({}));
    let judge_usage_json = serde_json::to_value(&judge_usage).unwrap_or_else(|_| json!({}));

    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let runs = qualified(&tx.schema, "tf_agent_eval_runs");
                let sql = format!(
                    "UPDATE {runs} SET status = 'completed', summary = $1, agent_usage = $2, judge_usage = $3, finished_at = clock_timestamp() WHERE id = $4"
                );
                tx.tx
                    .execute(&sql, &[&summary, &agent_usage_json, &judge_usage_json, &run_id])
                    .await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    info!(
        workspace_id = %ws,
        eval_run_id = %run_id,
        total_cases,
        passed_cases,
        "agent eval run completed"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_inputs_serialize_camel_case() {
        let reply = ConversationReplyInput {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            conversation_id: "00000000-0000-0000-0000-000000000002".to_string(),
            turn_id: "00000000-0000-0000-0000-000000000003".to_string(),
            needs_title: true,
        };
        let s = serde_json::to_string(&reply).unwrap();
        assert!(s.contains("\"conversationId\""));
        assert!(s.contains("\"turnId\""));
        assert!(s.contains("\"needsTitle\":true"));
    }

    #[test]
    fn resolves_workflow_templates_and_evaluates_conditions() {
        let ctx = json!({
            "input": { "customer": "Acme", "amount": 250 },
            "steps": { "fetch": { "output": { "tier": "enterprise" } } }
        });
        let resolved = resolve_workflow_value(
            &json!({
                "greeting": "Hello {{input.customer}} ({{steps.fetch.output.tier}})",
                "rawAmount": "{{input.amount}}"
            }),
            &ctx,
        );
        assert_eq!(resolved["greeting"], "Hello Acme (enterprise)");
        assert_eq!(resolved["rawAmount"], 250);

        assert!(evaluate_workflow_condition("gte", &json!(250), &json!(100)));
        assert!(!evaluate_workflow_condition("lt", &json!(250), &json!(100)));
        assert!(evaluate_workflow_condition(
            "contains",
            &json!("enterprise-plan"),
            &json!("enterprise")
        ));
    }

    #[test]
    fn computes_plan_dag_transitions_and_completion() {
        let tasks = vec![
            PlanTaskNode {
                key: "step-a".to_string(),
                kind: "work".to_string(),
                state: "completed".to_string(),
                specialist_key: Some("research".to_string()),
                depends_on: Vec::new(),
            },
            PlanTaskNode {
                key: "step-b".to_string(),
                kind: "work".to_string(),
                state: "pending".to_string(),
                specialist_key: Some("writer".to_string()),
                depends_on: vec!["step-a".to_string()],
            },
            PlanTaskNode {
                key: "step-c".to_string(),
                kind: "work".to_string(),
                state: "pending".to_string(),
                specialist_key: Some("reviewer".to_string()),
                depends_on: vec!["step-b".to_string()],
            },
        ];
        let (ready, blocked, specialists, terminal) = compute_plan_transitions(&tasks);
        assert_eq!(ready, vec!["step-b"]);
        assert!(blocked.is_empty());
        assert_eq!(specialists, vec!["step-b"]);
        assert_eq!(terminal, None);

        let failed_dag = vec![
            PlanTaskNode {
                key: "step-a".to_string(),
                kind: "work".to_string(),
                state: "failed".to_string(),
                specialist_key: Some("research".to_string()),
                depends_on: Vec::new(),
            },
            PlanTaskNode {
                key: "step-b".to_string(),
                kind: "work".to_string(),
                state: "pending".to_string(),
                specialist_key: Some("writer".to_string()),
                depends_on: vec!["step-a".to_string()],
            },
        ];
        let (_, blocked2, _, terminal2) = compute_plan_transitions(&failed_dag);
        assert_eq!(blocked2, vec!["step-b"]);
        assert_eq!(terminal2, Some("failed"));
    }

    #[test]
    fn evaluates_agent_eval_checks() {
        let checks = vec![
            json!({ "kind": "contains", "value": "invoice" }),
            json!({ "kind": "notContains", "value": "error" }),
            json!({ "kind": "regex", "value": "INV-\\d{4}" }),
        ];
        let (pass, details) =
            evaluate_eval_checks("Processed invoice INV-2026 successfully.", &checks);
        assert!(pass);
        assert_eq!(details.len(), 3);

        let (fail, _) = evaluate_eval_checks("Internal error on invoice", &checks);
        assert!(!fail);
    }

    #[test]
    fn rejects_ssrf_outbound_urls() {
        assert!(validate_outbound_url("http://127.0.0.1:8080/secret").is_err());
        assert!(validate_outbound_url("http://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_outbound_url("http://localhost:3000").is_err());
        assert!(validate_outbound_url("https://api.github.com/repos/owner/repo").is_ok());
    }

    #[test]
    fn advance_workflow_result_deserializes_legacy_ts_progress_shape() {
        let ts_wait: AdvanceWorkflowResult =
            serde_json::from_str(r#"{"kind":"wait","seconds":45}"#).unwrap();
        assert_eq!(ts_wait.action, "wait");
        assert_eq!(ts_wait.wait_duration_ms(), 45_000);

        let ts_done: AdvanceWorkflowResult = serde_json::from_str(r#"{"kind":"done"}"#).unwrap();
        assert_eq!(ts_done.action, "done");

        let rs_wait: AdvanceWorkflowResult =
            serde_json::from_str(r#"{"action":"wait","sleepMs":1500}"#).unwrap();
        assert_eq!(rs_wait.action, "wait");
        assert_eq!(rs_wait.wait_duration_ms(), 1_500);
    }
}
