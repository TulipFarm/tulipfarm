//! Table proposals, decisions, controls, archive/restore, and schema-revert endpoints (Wave 2c-3):
//! - `GET  /v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals`
//! - `PUT  /v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}`
//! - `GET  /v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}`
//! - `GET  /v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}/status`
//! - `GET  /v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}/outcome`
//! - `GET  /v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}/tables/{tableId}/effects`
//! - `PUT  /v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}/decision`
//! - `PUT  /v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}/control`
//! - `PUT  /v1/workspaces/{workspaceId}/tables/{tableId}/archive/{requestId}`
//! - `GET  /v1/workspaces/{workspaceId}/tables/{tableId}/archive/{requestId}`
//! - `PUT  /v1/workspaces/{workspaceId}/tables/{tableId}/restore/{requestId}`
//! - `GET  /v1/workspaces/{workspaceId}/tables/{tableId}/restore/{requestId}`
//! - `POST /v1/workspaces/{workspaceId}/tables/{tableId}/schema-history/{executionId}/revert`

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post, put};
use axum::{Json, Router, middleware};
use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    LockMode, TablePermission, lock_authorization, qualified_table, require_table_permission,
    resolve_human,
};
use tulipfarm_tables::proposals::table_proposal_digest;
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::extract_user;
use crate::governance::governance_origin_guard;
use crate::tables_store::{TableApiError, format_iso_ms, is_valid_revision};

const PROPOSAL_TTL_MINUTES: i64 = 60;

pub fn router(state: AppState) -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals",
            get(list_proposals),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}",
            put(propose_table_changes).get(read_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}/status",
            get(proposal_status),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}/outcome",
            get(proposal_outcome),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}/tables/{tableId}/effects",
            get(proposal_effects),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}/decision",
            put(decide_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chats/{chatId}/table-proposals/{proposalId}/control",
            put(control_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/archive/{requestId}",
            put(archive_table).get(archive_table_status),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/restore/{requestId}",
            put(restore_table).get(restore_table_status),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/schema-history/{executionId}/revert",
            post(propose_schema_revert),
        )
        .layer(middleware::from_fn_with_state(
            state,
            governance_origin_guard,
        ))
}

#[derive(Debug, Deserialize)]
struct ListProposalsQuery {
    after: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProposeBody {
    turn_id: Uuid,
    input: Value,
}

#[derive(Debug, Deserialize)]
struct EffectsQuery {
    after: Option<i32>,
    limit: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecisionBody {
    command_id: Uuid,
    digest: String,
    decision: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ControlBody {
    command_id: Uuid,
    digest: String,
    operation: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveBody {
    expected_revision: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevertBody {
    chat_id: Uuid,
}

fn derived_revert_id(chat_id: Uuid, part: &str) -> Uuid {
    let hash = Sha256::digest(format!("{chat_id}:{part}").as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&hash[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes)
}

async fn load_proposal_status<C: GenericClient>(
    client: &C,
    schema: &str,
    proposal_id: Uuid,
    conversation_id: Option<Uuid>,
    membership_id: Uuid,
    user_id: &str,
) -> Result<Value, TableApiError> {
    let props = qualified_table(schema, "tf_table_proposals");
    let decisions = qualified_table(schema, "tf_table_proposal_decisions");
    let controls = qualified_table(schema, "tf_table_proposal_controls");
    let execs = qualified_table(schema, "tf_table_executions");
    let receipts = qualified_table(schema, "tf_table_proposal_receipts");

    let row = client
        .query_opt(
            &format!(
                "SELECT id, digest, manifest, expires_at, expires_at <= clock_timestamp() AS expired \
                 FROM {props} \
                 WHERE id = $1 AND conversation_id IS NOT DISTINCT FROM $2::uuid \
                   AND membership_id = $3 AND user_id = $4"
            ),
            &[&proposal_id, &conversation_id, &membership_id, &user_id],
        )
        .await?
        .ok_or(TableApiError::NotFound("proposal-not-found"))?;

    let digest: String = row.get("digest");
    let manifest: Value = row.get("manifest");
    let expires_at: DateTime<Utc> = row.get("expires_at");
    let expired: bool = row.get("expired");

    let decision: Option<String> = client
        .query_opt(
            &format!("SELECT decision FROM {decisions} WHERE proposal_id = $1"),
            &[&proposal_id],
        )
        .await?
        .map(|r| r.get("decision"));

    let control_row = client
        .query_opt(
            &format!(
                "SELECT operation, sequence FROM {controls} WHERE proposal_id = $1 ORDER BY sequence DESC LIMIT 1"
            ),
            &[&proposal_id],
        )
        .await?;
    let control_op: Option<String> = control_row.as_ref().map(|r| r.get("operation"));

    let exec_rows = client
        .query(
            &format!(
                "SELECT table_id, phase, resumed_sequence FROM {execs} WHERE proposal_id = $1"
            ),
            &[&proposal_id],
        )
        .await?;
    let mut exec_map: HashMap<Uuid, String> = HashMap::new();
    for r in exec_rows {
        exec_map.insert(r.get("table_id"), r.get("phase"));
    }

    let receipt_rows = client
        .query(
            &format!(
                "SELECT DISTINCT ON (table_id) table_id, attempt, receipt \
                 FROM {receipts} WHERE proposal_id = $1 ORDER BY table_id, attempt DESC"
            ),
            &[&proposal_id],
        )
        .await?;
    let mut receipt_map: HashMap<Uuid, Value> = HashMap::new();
    for r in receipt_rows {
        receipt_map.insert(r.get("table_id"), r.get("receipt"));
    }

    let plans_arr = manifest
        .get("plans")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut plan_statuses = Vec::with_capacity(plans_arr.len());
    let mut all_completed = !plans_arr.is_empty();
    let mut any_failed = false;
    let mut any_blocked = false;
    let mut any_running = false;

    for plan in &plans_arr {
        let input = plan.get("input").unwrap_or(plan);
        let kind = input
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("schema");
        let table_id_str = input
            .get("tableId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let tid = Uuid::parse_str(table_id_str).ok();
        let receipt = tid.and_then(|u| receipt_map.get(&u)).cloned();
        let phase = tid.and_then(|u| exec_map.get(&u)).cloned();
        let rec_status = receipt
            .as_ref()
            .and_then(|r| r.get("status"))
            .and_then(Value::as_str);

        let plan_state = if rec_status == Some("completed") || phase.as_deref() == Some("completed")
        {
            "completed"
        } else if rec_status == Some("failed") || phase.as_deref() == Some("failed") {
            all_completed = false;
            any_failed = true;
            "failed"
        } else if phase.as_deref() == Some("blocked") {
            all_completed = false;
            any_blocked = true;
            "blocked"
        } else if phase.is_some() {
            all_completed = false;
            any_running = true;
            "running"
        } else {
            all_completed = false;
            "pending"
        };

        plan_statuses.push(json!({
            "kind": kind,
            "tableId": table_id_str,
            "status": plan_state,
            "phase": phase,
            "receipt": receipt,
        }));
    }

    let cancelled = control_op.as_deref() == Some("cancel");
    let overall_status = if cancelled {
        "cancelled"
    } else if decision.as_deref() == Some("reject") {
        "rejected"
    } else if all_completed {
        "completed"
    } else if any_failed {
        "failed"
    } else if any_blocked {
        "blocked"
    } else if any_running {
        "running"
    } else if decision.as_deref() == Some("approve") {
        "approved"
    } else if expired {
        "expired"
    } else {
        "pending"
    };

    Ok(json!({
        "id": proposal_id,
        "digest": digest,
        "status": overall_status,
        "decision": decision,
        "cancelled": cancelled,
        "expired": expired,
        "control": control_op,
        "expiresAt": format_iso_ms(expires_at),
        "plans": plan_statuses,
    }))
}

async fn dispatch_proposal(state: &AppState, workspace_id: Uuid, proposal_id: Uuid) {
    let task_queue =
        std::env::var("TEMPORAL_TASK_QUEUE").unwrap_or_else(|_| "tulipfarm".to_string());
    let storage_queue = state.config.temporal_storage_task_queue.clone();
    let res = state
        .temporal
        .start_workflow(
            "executeTableProposal".to_string(),
            format!("table-proposal-v2-{workspace_id}-{proposal_id}"),
            task_queue,
            vec![
                json!(workspace_id.to_string()),
                json!(proposal_id.to_string()),
                json!(storage_queue),
            ],
        )
        .await;
    if let Err(err) = res {
        tracing::warn!(%workspace_id, %proposal_id, error = %err, "table proposal temporal dispatch deferred");
    }
}

async fn list_proposals(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
    Query(query): Query<ListProposalsQuery>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    let props = qualified_table(&tx.schema, "tf_table_proposals");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id FROM {props} \
                                 WHERE conversation_id = $1 AND membership_id = $2 \
                                   AND ($3::uuid IS NULL OR id > $3) \
                                 ORDER BY id LIMIT 26"
                            ),
                            &[&chat_id, &actor.membership_id, &query.after],
                        )
                        .await?;
                    let has_more = rows.len() > 25;
                    let ids: Vec<Uuid> = rows.into_iter().take(25).map(|r| r.get("id")).collect();
                    let next_cursor = if has_more { ids.last().copied() } else { None };
                    let mut items = Vec::with_capacity(ids.len());
                    for pid in ids {
                        items.push(
                            load_proposal_status(
                                client,
                                &tx.schema,
                                pid,
                                Some(chat_id),
                                actor.membership_id,
                                &user.id,
                            )
                            .await?,
                        );
                    }
                    Ok::<_, TableApiError>(json!({
                        "items": items,
                        "nextCursor": next_cursor,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn propose_table_changes(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, proposal_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<ProposeBody>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    let input_digest =
        table_proposal_digest(&body.input).map_err(|e| TableApiError::Validation(e.to_string()))?;
    let plans_raw = body
        .input
        .get("plans")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or(TableApiError::InvalidRequest)?
        .clone();

    let manifest = json!({
        "plans": plans_raw.iter().map(|p| json!({ "input": p })).collect::<Vec<_>>(),
        "sources": [{ "kind": "private-conversation", "conversationId": chat_id }],
    });
    let manifest_digest =
        table_proposal_digest(&manifest).map_err(|e| TableApiError::Validation(e.to_string()))?;

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    let props = qualified_table(&tx.schema, "tf_table_proposals");

                    if let Some(existing) = client
                        .query_opt(
                            &format!(
                                "SELECT input_digest, digest, expires_at FROM {props} WHERE id = $1"
                            ),
                            &[&proposal_id],
                        )
                        .await?
                    {
                        let stored_input_digest: String = existing.get("input_digest");
                        if stored_input_digest != input_digest {
                            return Err(TableApiError::generation("idempotency-conflict"));
                        }
                        let digest: String = existing.get("digest");
                        let expires_at: DateTime<Utc> = existing.get("expires_at");
                        return Ok::<_, TableApiError>(json!({
                            "id": proposal_id,
                            "digest": digest,
                            "expiresAt": format_iso_ms(expires_at),
                            "status": "pending",
                        }));
                    }

                    let expires_at = Utc::now() + Duration::minutes(PROPOSAL_TTL_MINUTES);
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {props}(id,conversation_id,turn_id,membership_id,user_id,input_digest,digest,manifest,expires_at) \
                                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)"
                            ),
                            &[
                                &proposal_id,
                                &Some(chat_id),
                                &Some(body.turn_id),
                                &actor.membership_id,
                                &user.id,
                                &input_digest,
                                &manifest_digest,
                                &manifest,
                                &expires_at,
                            ],
                        )
                        .await?;

                    Ok(json!({
                        "id": proposal_id,
                        "digest": manifest_digest,
                        "expiresAt": format_iso_ms(expires_at),
                        "status": "pending",
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::ACCEPTED, Json(result)))
}

async fn read_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, proposal_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    let status = load_proposal_status(
                        client,
                        &tx.schema,
                        proposal_id,
                        Some(chat_id),
                        actor.membership_id,
                        &user.id,
                    )
                    .await?;
                    let props = qualified_table(&tx.schema, "tf_table_proposals");
                    let row = client
                        .query_one(
                            &format!("SELECT manifest FROM {props} WHERE id = $1"),
                            &[&proposal_id],
                        )
                        .await?;
                    let manifest: Value = row.get("manifest");
                    let redacted = manifest.get("redactedAt").is_some();
                    let is_expired = status
                        .get("expired")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let mut view = status;
                    if let Some(obj) = view.as_object_mut() {
                        obj.insert(
                            "content".to_string(),
                            json!(if redacted { "redacted" } else { "available" }),
                        );
                        obj.insert(
                            "freshness".to_string(),
                            json!(if redacted || is_expired {
                                "expired"
                            } else {
                                "current"
                            }),
                        );
                        obj.insert("manifest".to_string(), manifest);
                    }
                    Ok::<_, TableApiError>(view)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn proposal_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, proposal_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    load_proposal_status(
                        client,
                        &tx.schema,
                        proposal_id,
                        Some(chat_id),
                        actor.membership_id,
                        &user.id,
                    )
                    .await
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn proposal_outcome(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, proposal_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    let blocked = qualified_table(&tx.schema, "tf_table_blocked_reports");
                    if let Some(row) = client
                        .query_opt(
                            &format!(
                                "SELECT report FROM {blocked} \
                                 WHERE id = $1 AND conversation_id = $2 \
                                   AND membership_id = $3 AND user_id = $4"
                            ),
                            &[&proposal_id, &chat_id, &actor.membership_id, &user.id],
                        )
                        .await?
                    {
                        let report: Value = row.get("report");
                        return Ok::<_, TableApiError>(json!({
                            "kind": "blocked",
                            "report": report,
                        }));
                    }
                    let props = qualified_table(&tx.schema, "tf_table_proposals");
                    let exists = client
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {props} \
                                 WHERE id = $1 AND conversation_id = $2 \
                                   AND membership_id = $3 AND user_id = $4"
                            ),
                            &[&proposal_id, &chat_id, &actor.membership_id, &user.id],
                        )
                        .await?
                        .is_some();
                    if !exists {
                        return Err(TableApiError::NotFound("proposal-not-found"));
                    }
                    Ok(json!({ "kind": "proposal" }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn proposal_effects(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, proposal_id, table_id)): Path<(Uuid, Uuid, Uuid, Uuid)>,
    Query(query): Query<EffectsQuery>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    let after = query.after.unwrap_or(-1);
    let limit = query.limit.unwrap_or(50).clamp(1, 100);
    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    // Ensure caller owns the proposal.
                    let status = load_proposal_status(
                        client,
                        &tx.schema,
                        proposal_id,
                        Some(chat_id),
                        actor.membership_id,
                        &user.id,
                    )
                    .await?;
                    let effects = qualified_table(&tx.schema, "tf_table_proposal_effects");
                    let total_row = client
                        .query_one(
                            &format!(
                                "SELECT COUNT(*)::bigint AS total FROM {effects} \
                                 WHERE proposal_id = $1 AND table_id = $2"
                            ),
                            &[&proposal_id, &table_id],
                        )
                        .await?;
                    let total: i64 = total_row.get("total");
                    let digest = status
                        .get("digest")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let fetch_limit = limit + 1;
                    let rows = client
                        .query(
                            &format!(
                                "SELECT ordinal, effect FROM {effects} \
                                 WHERE proposal_id = $1 AND table_id = $2 AND ordinal > $3 \
                                 ORDER BY ordinal LIMIT $4"
                            ),
                            &[&proposal_id, &table_id, &after, &fetch_limit],
                        )
                        .await?;
                    let has_more = rows.len() > limit as usize;
                    let slice = if has_more {
                        &rows[..limit as usize]
                    } else {
                        &rows[..]
                    };
                    let mut items = Vec::with_capacity(slice.len());
                    let mut last_ordinal: Option<i32> = None;
                    for row in slice {
                        let ordinal: i32 = row.get("ordinal");
                        last_ordinal = Some(ordinal);
                        let effect: Value = row.get("effect");
                        items.push(json!({
                            "ordinal": ordinal,
                            "effect": effect,
                        }));
                    }
                    let next_cursor = if has_more { last_ordinal } else { None };
                    Ok::<_, TableApiError>(json!({
                        "digest": digest,
                        "total": total,
                        "items": items,
                        "nextCursor": next_cursor,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn decide_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, proposal_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<DecisionBody>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    if !matches!(body.decision.as_str(), "approve" | "reject") {
        return Err(TableApiError::InvalidRequest);
    }
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    let decision_clone = body.decision.clone();
    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    let props = qualified_table(&tx.schema, "tf_table_proposals");
                    let decisions = qualified_table(&tx.schema, "tf_table_proposal_decisions");
                    let inserted = client
                        .execute(
                            &format!(
                                "INSERT INTO {decisions}(proposal_id,digest,membership_id,command_id,decision) \
                                 SELECT id,digest,membership_id,$4,$5 FROM {props} \
                                 WHERE id = $1 AND digest = $2 AND membership_id = $3 \
                                   AND ($5 = 'reject' OR expires_at > clock_timestamp()) \
                                 ON CONFLICT (proposal_id) DO NOTHING"
                            ),
                            &[
                                &proposal_id,
                                &body.digest,
                                &actor.membership_id,
                                &body.command_id,
                                &body.decision,
                            ],
                        )
                        .await?;
                    if inserted == 0 {
                        let existing = client
                            .query_opt(
                                &format!(
                                    "SELECT command_id, decision FROM {decisions} WHERE proposal_id = $1"
                                ),
                                &[&proposal_id],
                            )
                            .await?;
                        if let Some(ex) = existing {
                            let ex_cmd: Uuid = ex.get("command_id");
                            let ex_dec: String = ex.get("decision");
                            if ex_cmd != body.command_id || ex_dec != body.decision {
                                return Err(TableApiError::generation("proposal-already-decided"));
                            }
                        } else {
                            return Err(TableApiError::generation("proposal-expired"));
                        }
                    }
                    load_proposal_status(
                        client,
                        &tx.schema,
                        proposal_id,
                        Some(chat_id),
                        actor.membership_id,
                        &user.id,
                    )
                    .await
                })
            },
        )
        .await?;

    if decision_clone == "approve" {
        dispatch_proposal(&state, workspace_id, proposal_id).await;
    }
    Ok(Json(result))
}

async fn control_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, proposal_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<ControlBody>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    if !matches!(body.operation.as_str(), "pause" | "resume" | "cancel") {
        return Err(TableApiError::InvalidRequest);
    }
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    let op_clone = body.operation.clone();
    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    let controls = qualified_table(&tx.schema, "tf_table_proposal_controls");
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {controls}(proposal_id,digest,membership_id,command_id,sequence,operation) \
                                 SELECT $1,$2,$3,$4,COALESCE(max(sequence)+1,0),$5 \
                                 FROM {controls} WHERE proposal_id = $1 \
                                 ON CONFLICT (proposal_id, command_id) DO NOTHING"
                            ),
                            &[
                                &proposal_id,
                                &body.digest,
                                &actor.membership_id,
                                &body.command_id,
                                &body.operation,
                            ],
                        )
                        .await?;
                    load_proposal_status(
                        client,
                        &tx.schema,
                        proposal_id,
                        Some(chat_id),
                        actor.membership_id,
                        &user.id,
                    )
                    .await
                })
            },
        )
        .await?;

    if op_clone == "resume" {
        dispatch_proposal(&state, workspace_id, proposal_id).await;
    }
    Ok(Json(result))
}

async fn archive_or_restore_table(
    state: AppState,
    headers: HeaderMap,
    workspace_id: Uuid,
    table_id: Uuid,
    request_id: Uuid,
    body: ArchiveBody,
    kind: &'static str,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    if !is_valid_revision(&body.expected_revision) {
        return Err(TableApiError::InvalidRequest);
    }
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    let input = json!({
        "plans": [{
            "kind": kind,
            "tableId": table_id,
            "dependsOn": [],
            "expectedRevision": body.expected_revision,
        }]
    });
    let manifest = json!({
        "plans": [{
            "input": {
                "kind": kind,
                "tableId": table_id,
                "dependsOn": [],
                "expectedRevision": body.expected_revision,
            }
        }],
        "sources": [],
    });
    let input_digest =
        table_proposal_digest(&input).map_err(|e| TableApiError::Validation(e.to_string()))?;
    let manifest_digest =
        table_proposal_digest(&manifest).map_err(|e| TableApiError::Validation(e.to_string()))?;

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    require_table_permission(
                        client,
                        &tx.schema,
                        &actor,
                        table_id,
                        TablePermission::SchemaManage,
                    )
                    .await?;

                    let props = qualified_table(&tx.schema, "tf_table_proposals");
                    let decisions = qualified_table(&tx.schema, "tf_table_proposal_decisions");
                    let expires_at = Utc::now() + Duration::minutes(PROPOSAL_TTL_MINUTES);
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {props}(id,conversation_id,turn_id,membership_id,user_id,input_digest,digest,manifest,expires_at) \
                                 VALUES($1,NULL,NULL,$2,$3,$4,$5,$6,$7) \
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[
                                &request_id,
                                &actor.membership_id,
                                &user.id,
                                &input_digest,
                                &manifest_digest,
                                &manifest,
                                &expires_at,
                            ],
                        )
                        .await?;
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {decisions}(proposal_id,digest,membership_id,command_id,decision) \
                                 VALUES($1,$2,$3,$4,'approve') \
                                 ON CONFLICT (proposal_id) DO NOTHING"
                            ),
                            &[&request_id, &manifest_digest, &actor.membership_id, &request_id],
                        )
                        .await?;

                    load_proposal_status(
                        client,
                        &tx.schema,
                        request_id,
                        None,
                        actor.membership_id,
                        &user.id,
                    )
                    .await
                })
            },
        )
        .await?;

    dispatch_proposal(&state, workspace_id, request_id).await;
    Ok(Json(result))
}

async fn archive_table(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, request_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<ArchiveBody>,
) -> Result<impl IntoResponse, TableApiError> {
    archive_or_restore_table(
        state,
        headers,
        workspace_id,
        table_id,
        request_id,
        body,
        "archive",
    )
    .await
}

async fn restore_table(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, request_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<ArchiveBody>,
) -> Result<impl IntoResponse, TableApiError> {
    archive_or_restore_table(
        state,
        headers,
        workspace_id,
        table_id,
        request_id,
        body,
        "restore",
    )
    .await
}

async fn table_lifecycle_status(
    state: AppState,
    headers: HeaderMap,
    workspace_id: Uuid,
    table_id: Uuid,
    request_id: Uuid,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    let status = load_proposal_status(
                        client,
                        &tx.schema,
                        request_id,
                        None,
                        actor.membership_id,
                        &user.id,
                    )
                    .await?;
                    let plans = status.get("plans").and_then(Value::as_array);
                    let matches = plans
                        .filter(|p| p.len() == 1)
                        .and_then(|p| p[0].get("tableId"))
                        .and_then(Value::as_str)
                        == Some(&table_id.to_string());
                    if !matches {
                        return Err(TableApiError::table_unavailable());
                    }
                    Ok::<_, TableApiError>(status)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn archive_table_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, request_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<impl IntoResponse, TableApiError> {
    table_lifecycle_status(state, headers, workspace_id, table_id, request_id).await
}

async fn restore_table_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, request_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<impl IntoResponse, TableApiError> {
    table_lifecycle_status(state, headers, workspace_id, table_id, request_id).await
}

async fn propose_schema_revert(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, execution_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<RevertBody>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    let proposal_id = derived_revert_id(body.chat_id, "proposal");
    let turn_id = derived_revert_id(body.chat_id, "turn");

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    require_table_permission(
                        client,
                        &tx.schema,
                        &actor,
                        table_id,
                        TablePermission::SchemaManage,
                    )
                    .await?;

                    let execs = qualified_table(&tx.schema, "tf_table_executions");
                    let props = qualified_table(&tx.schema, "tf_table_proposals");
                    let gens = qualified_table(&tx.schema, "tf_table_generations");
                    let latest = client
                        .query_opt(
                            &format!(
                                "SELECT e.id, e.revision, p.manifest, \
                                   (SELECT revision FROM {gens} WHERE table_id = e.table_id AND state = 'active') AS active_revision \
                                 FROM {execs} e \
                                 JOIN {props} p ON p.id = e.proposal_id \
                                 JOIN {gens} g ON g.table_id = e.table_id AND g.revision = e.revision AND g.activated_at IS NOT NULL \
                                 WHERE e.table_id = $1 AND e.phase = 'completed' \
                                 ORDER BY g.activated_at DESC, e.id DESC LIMIT 1"
                            ),
                            &[&table_id],
                        )
                        .await?
                        .ok_or(TableApiError::generation("revert-unavailable"))?;

                    let latest_id: Uuid = latest.get("id");
                    let latest_rev: String = latest.get("revision");
                    let active_rev: Option<String> = latest.get("active_revision");
                    if latest_id != execution_id || active_rev.as_deref() != Some(&latest_rev) {
                        return Err(TableApiError::generation("revert-unavailable"));
                    }
                    let prev_manifest: Value = latest.get("manifest");
                    let before_def = prev_manifest
                        .get("plans")
                        .and_then(Value::as_array)
                        .and_then(|arr| {
                            arr.iter().find(|p| {
                                p.get("input")
                                    .and_then(|i| i.get("tableId"))
                                    .and_then(Value::as_str)
                                    == Some(&table_id.to_string())
                            })
                        })
                        .and_then(|p| p.get("before"))
                        .cloned()
                        .ok_or(TableApiError::generation("revert-unavailable"))?;

                    let revert_plan = json!({
                        "kind": "schema",
                        "tableId": table_id,
                        "expectedRevision": latest_rev,
                        "definition": before_def,
                        "dependsOn": [],
                    });
                    let manifest = json!({
                        "plans": [{ "input": revert_plan, "after": before_def }],
                        "sources": [{ "kind": "private-conversation", "conversationId": body.chat_id }],
                    });
                    let input_digest = table_proposal_digest(&revert_plan)
                        .map_err(|e| TableApiError::Validation(e.to_string()))?;
                    let manifest_digest = table_proposal_digest(&manifest)
                        .map_err(|e| TableApiError::Validation(e.to_string()))?;
                    let expires_at = Utc::now() + Duration::minutes(PROPOSAL_TTL_MINUTES);

                    client
                        .execute(
                            &format!(
                                "INSERT INTO {props}(id,conversation_id,turn_id,membership_id,user_id,input_digest,digest,manifest,expires_at) \
                                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) \
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[
                                &proposal_id,
                                &Some(body.chat_id),
                                &Some(turn_id),
                                &actor.membership_id,
                                &user.id,
                                &input_digest,
                                &manifest_digest,
                                &manifest,
                                &expires_at,
                            ],
                        )
                        .await?;

                    Ok::<_, TableApiError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({ "chatId": body.chat_id })))
}
