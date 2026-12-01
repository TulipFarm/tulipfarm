//! Wave 2e-3: Workspace Agents, Model Policy, Image Settings, and Compaction Policy routes (38 routes).
//!
//! Setup & lifecycle (6):
//! - `GET  /v1/workspaces/{workspaceId}/agents/setup-commands/{commandId}`
//! - `POST /v1/workspaces/{workspaceId}/agents/setup-commands/{commandId}/retry`
//! - `GET  /v1/workspaces/{workspaceId}/agents/{agentId}/linked-workflow`
//! - `GET  /v1/workspaces/{workspaceId}/agents/{agentId}/setup-draft`
//! - `PUT  /v1/workspaces/{workspaceId}/agents/{agentId}/setup-draft`
//! - `POST /v1/workspaces/{workspaceId}/agents/{agentId}/setup`
//!
//! Discovery & sharing (2):
//! - `GET  /v1/workspaces/{workspaceId}/agents/recent`
//! - `GET  /v1/workspaces/{workspaceId}/agents/sharing-candidates`
//!
//! Model policy, availability, image settings, compaction policy (11):
//! - `GET  /v1/workspaces/{workspaceId}/model-policy/rules/{sourceFamilyId}`
//! - `PUT  /v1/workspaces/{workspaceId}/model-policy`
//! - `GET  /v1/workspaces/{workspaceId}/model-policy/availability`
//! - `PUT  /v1/workspaces/{workspaceId}/model-policy/availability`
//! - `GET  /v1/workspaces/{workspaceId}/model-policy/availability/commands/{requestId}`
//! - `GET  /v1/workspaces/{workspaceId}/model-policy/images`
//! - `PUT  /v1/workspaces/{workspaceId}/model-policy/images`
//! - `GET  /v1/workspaces/{workspaceId}/model-policy/images/commands/{requestId}`
//! - `GET  /v1/workspaces/{workspaceId}/model-policy/commands/{requestId}`
//! - `GET  /v1/workspaces/{workspaceId}/compaction-policy`
//! - `PUT  /v1/workspaces/{workspaceId}/compaction-policy`
//!
//! Agents CRUD, authoring context, commands, archive/restore (8):
//! - `GET    /v1/workspaces/{workspaceId}/agents`
//! - `GET    /v1/workspaces/{workspaceId}/agents/authoring-context`
//! - `GET    /v1/workspaces/{workspaceId}/agents/commands/{commandId}`
//! - `GET    /v1/workspaces/{workspaceId}/agents/{agentId}`
//! - `PUT    /v1/workspaces/{workspaceId}/agents/{agentId}`
//! - `DELETE /v1/workspaces/{workspaceId}/agents/{agentId}`
//! - `POST   /v1/workspaces/{workspaceId}/agents/{agentId}/archive`
//! - `POST   /v1/workspaces/{workspaceId}/agents/{agentId}/restore`
//!
//! Policy, enrollment, data scope, activations (7):
//! - `GET    /v1/workspaces/{workspaceId}/agents/{agentId}/policy`
//! - `PUT    /v1/workspaces/{workspaceId}/agents/{agentId}/policy`
//! - `PUT    /v1/workspaces/{workspaceId}/agents/{agentId}/enrollment`
//! - `PUT    /v1/workspaces/{workspaceId}/agents/{agentId}/data-scope`
//! - `DELETE /v1/workspaces/{workspaceId}/agents/{agentId}/activations/{activationId}`
//! - `POST   /v1/workspaces/{workspaceId}/agents/{agentId}/activations/replace`
//! - `POST   /v1/workspaces/{workspaceId}/agents/{agentId}/activations`
//!
//! Agent chat (4):
//! - `GET  /v1/workspaces/{workspaceId}/agents/{agentId}/chat`
//! - `PUT  /v1/workspaces/{workspaceId}/agents/{agentId}/chat`
//! - `GET  /v1/workspaces/{workspaceId}/agents/{agentId}/chat/{turnId}`
//! - `POST /v1/workspaces/{workspaceId}/agents/{agentId}/chat/{turnId}/retry`

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, AgentGrantOptions, AgentPermission, DefinitionKind, HumanActor, LockMode,
    WorkspaceRole, current_member, definition_grant_predicate, lock_authorization, require_admin,
    require_agent_grant, resolve_human,
};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

struct ResolvedActor {
    human: HumanActor,
    membership_id: Uuid,
    team_ids: Vec<Uuid>,
    is_admin: bool,
}

async fn lock_and_resolve<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
    mode: LockMode,
) -> Result<ResolvedActor, AccessError> {
    lock_authorization(client, schema, mode, true, None).await?;
    let human = resolve_human(client, schema, user_id).await?;
    let member = current_member(client, schema, &human).await?;
    let is_admin = member.role == WorkspaceRole::Admin;
    let t_tm = qualified(schema, "tf_member_teams");
    let team_ids = client
        .query(
            &format!("SELECT team_id FROM {t_tm} WHERE membership_id = $1"),
            &[&human.membership_id],
        )
        .await
        .map(|rows| rows.into_iter().map(|r| r.get::<_, Uuid>(0)).collect())
        .unwrap_or_default();
    Ok(ResolvedActor {
        membership_id: human.membership_id,
        human,
        team_ids,
        is_admin,
    })
}

pub fn router() -> Router<AppState> {
    Router::new()
        // Setup & lifecycle (6)
        .route(
            "/v1/workspaces/{workspaceId}/agents/setup-commands/{commandId}",
            get(get_setup_command_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/setup-commands/{commandId}/retry",
            post(retry_setup_command_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/linked-workflow",
            get(get_linked_workflow_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/setup-draft",
            get(get_setup_draft_handler).put(save_setup_draft_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/setup",
            post(publish_setup_handler),
        )
        // Discovery & sharing (2)
        .route(
            "/v1/workspaces/{workspaceId}/agents/recent",
            get(recent_agents_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/sharing-candidates",
            get(sharing_candidates_handler),
        )
        // Model policy, availability, image settings, compaction policy (11)
        .route(
            "/v1/workspaces/{workspaceId}/model-policy/rules/{sourceFamilyId}",
            get(get_model_fallback_rule_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/model-policy",
            put(save_model_fallback_rule_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/model-policy/availability",
            get(get_model_availability_handler).put(save_model_availability_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/model-policy/availability/commands/{requestId}",
            get(get_model_availability_command_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/model-policy/images",
            get(get_image_settings_handler).put(save_image_settings_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/model-policy/images/commands/{requestId}",
            get(get_image_settings_command_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/model-policy/commands/{requestId}",
            get(get_model_policy_command_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/compaction-policy",
            get(get_compaction_policy_handler).put(save_compaction_policy_handler),
        )
        // Agents CRUD, authoring context, commands, archive/restore (8)
        .route(
            "/v1/workspaces/{workspaceId}/agents",
            get(list_agents_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/authoring-context",
            get(authoring_context_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/commands/{commandId}",
            get(get_agent_command_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}",
            get(get_agent_handler)
                .put(save_agent_handler)
                .delete(delete_agent_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/archive",
            post(archive_agent_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/restore",
            post(restore_agent_handler),
        )
        // Policy, enrollment, data scope, activations (7)
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/policy",
            get(get_agent_policy_handler).put(set_agent_policy_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/enrollment",
            put(configure_agent_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/data-scope",
            put(set_agent_data_scope_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/activations/{activationId}",
            delete(revoke_activation_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/activations/replace",
            post(replace_activation_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/activations",
            post(activate_agent_handler),
        )
        // Agent chat (4)
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/chat",
            get(agent_chat_availability_handler).put(submit_agent_chat_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/chat/{turnId}",
            get(get_agent_chat_turn_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/{agentId}/chat/{turnId}/retry",
            post(retry_agent_chat_handler),
        )
}

#[derive(Debug)]
enum AgentApiError {
    Auth(AuthRejection),
    BadRequest(&'static str),
    NotFound(&'static str),
    Conflict(&'static str),
    Unavailable,
    Internal(String),
}

impl From<AuthRejection> for AgentApiError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<AccessError> for AgentApiError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound("agent-not-found")
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<StorageError> for AgentApiError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<tokio_postgres::Error> for AgentApiError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(format!("{err:?}"))
    }
}

impl IntoResponse for AgentApiError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(r) => return r.into_response(),
            Self::BadRequest(code) => (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))),
            Self::NotFound(code) => (StatusCode::NOT_FOUND, Json(json!({ "error": code }))),
            Self::Conflict(code) => (StatusCode::CONFLICT, Json(json!({ "error": code }))),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "agent-operation-unavailable" })),
            ),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "agent route failed");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "error": "agent-operation-unavailable" })),
                )
            }
        }
        .into_response()
    }
}

fn is_valid_family_id(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 100
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn canonical_digest(val: &Value) -> String {
    let bytes = serde_json::to_vec(val).unwrap_or_default();
    hex::encode(Sha256::digest(&bytes))
}

fn setup_command_row_to_json(row: &tokio_postgres::Row) -> Value {
    let id: Uuid = row.get("id");
    let agent_id: Uuid = row.get("agent_id");
    let request_id: Uuid = row.get("request_id");
    let version: i32 = row.get("version");
    let status: String = row.get("status");
    let saved_revision: Option<String> = row.get("saved_revision");
    let activation_id: Option<Uuid> = row.get("activation_id");
    let error: Option<String> = row.get("error");
    let created_at: DateTime<Utc> = row.get("created_at");
    let updated_at: DateTime<Utc> = row.get("updated_at");
    json!({
        "commandId": id,
        "agentId": agent_id,
        "requestId": request_id,
        "version": version,
        "status": status,
        "savedRevision": saved_revision,
        "activationId": activation_id,
        "error": error,
        "createdAt": created_at.to_rfc3339(),
        "updatedAt": updated_at.to_rfc3339(),
    })
}

// ---------------------------------------------------------------------------
// Setup commands & drafts (6 routes)
// ---------------------------------------------------------------------------

async fn get_setup_command_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, command_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_cmds = qualified(&tx.schema, "tf_agent_setup_commands");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, agent_id, request_id, version, status, saved_revision,
                                        activation_id, error, created_at, updated_at
                                 FROM {t_cmds}
                                 WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&command_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(AgentApiError::NotFound("agent-not-found"))?;
                    Ok::<_, AgentApiError>(setup_command_row_to_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn retry_setup_command_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, command_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_cmds = qualified(&tx.schema, "tf_agent_setup_commands");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "UPDATE {t_cmds}
                                 SET status = CASE WHEN status IN ('failed', 'blocked') THEN 'preparing' ELSE status END,
                                     error = CASE WHEN status IN ('failed', 'blocked') THEN NULL ELSE error END,
                                     updated_at = clock_timestamp()
                                 WHERE id = $1 AND membership_id = $2
                                 RETURNING id, agent_id, request_id, version, status, saved_revision,
                                           activation_id, error, created_at, updated_at"
                            ),
                            &[&command_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(AgentApiError::NotFound("agent-not-found"))?;
                    Ok::<_, AgentApiError>(setup_command_row_to_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn get_linked_workflow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(tx.tx.client(), &tx.schema, &actor.human, agent_id, AgentPermission::Read, AgentGrantOptions::default())
                        .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let agent_str = agent_id.to_string();
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT w.id, w.enabled, w.archived_at, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = COALESCE(w.active_revision, w.revision)
                                 WHERE w.archived_at IS NULL
                                   AND r.definition::text LIKE '%' || $1 || '%'
                                 ORDER BY r.created_at DESC
                                 LIMIT 1"
                            ),
                            &[&agent_str],
                        )
                        .await?;
                    let linked = row.map(|r| {
                        let wf_id: Uuid = r.get("id");
                        let enabled: bool = r.get("enabled");
                        let def: Value = r.get("definition");
                        let name = def
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("Workflow");
                        json!({
                            "workflowId": wf_id,
                            "name": name,
                            "enabled": enabled,
                        })
                    });
                    Ok::<_, AgentApiError>(json!({ "workflow": linked }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn get_setup_draft_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_drafts = qualified(&tx.schema, "tf_agent_setup_drafts");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT version, request_id, input, digest, created_at
                                 FROM {t_drafts}
                                 WHERE agent_id = $1 AND membership_id = $2
                                 ORDER BY version DESC
                                 LIMIT 1"
                            ),
                            &[&agent_id, &actor.membership_id],
                        )
                        .await?;
                    let resp = match row {
                        Some(r) => {
                            let version: i32 = r.get("version");
                            let request_id: Uuid = r.get("request_id");
                            let input: Value = r.get("input");
                            let digest: String = r.get("digest");
                            let created_at: DateTime<Utc> = r.get("created_at");
                            json!({
                                "agentId": agent_id,
                                "version": version,
                                "requestId": request_id,
                                "input": input,
                                "digest": digest,
                                "createdAt": created_at.to_rfc3339(),
                            })
                        }
                        None => json!({
                            "agentId": agent_id,
                            "version": 0,
                            "input": null,
                        }),
                    };
                    Ok::<_, AgentApiError>(resp)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveSetupDraftBody {
    request_id: Uuid,
    #[serde(default)]
    expected_version: Option<i32>,
    input: Value,
}

async fn save_setup_draft_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<SaveSetupDraftBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    if !body.input.is_object() {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();
    let digest = canonical_digest(&body.input);

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                let input = body.input.clone();
                let digest = digest.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_drafts = qualified(&tx.schema, "tf_agent_setup_drafts");
                    if let Some(existing) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT version, request_id, input, digest, created_at
                                 FROM {t_drafts}
                                 WHERE membership_id = $1 AND request_id = $2"
                            ),
                            &[&actor.membership_id, &body.request_id],
                        )
                        .await?
                    {
                        let prev_digest: String = existing.get("digest");
                        if prev_digest != digest {
                            return Err(AgentApiError::Conflict("idempotency-conflict"));
                        }
                        let version: i32 = existing.get("version");
                        let saved_input: Value = existing.get("input");
                        let created_at: DateTime<Utc> = existing.get("created_at");
                        return Ok(json!({
                            "agentId": agent_id,
                            "version": version,
                            "requestId": body.request_id,
                            "input": saved_input,
                            "digest": prev_digest,
                            "createdAt": created_at.to_rfc3339(),
                        }));
                    }

                    let current_version: i32 = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT COALESCE(MAX(version), 0) AS v
                                 FROM {t_drafts}
                                 WHERE agent_id = $1 AND membership_id = $2"
                            ),
                            &[&agent_id, &actor.membership_id],
                        )
                        .await?
                        .get("v");
                    if let Some(exp) = body.expected_version
                        && exp != current_version
                    {
                        return Err(AgentApiError::Conflict("draft-version-conflict"));
                    }
                    let next_version = current_version + 1;
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "INSERT INTO {t_drafts}
                                    (agent_id, membership_id, user_id, version, request_id, input, digest)
                                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                                 RETURNING created_at"
                            ),
                            &[
                                &agent_id,
                                &actor.membership_id,
                                &user_id,
                                &next_version,
                                &body.request_id,
                                &input,
                                &digest,
                            ],
                        )
                        .await?;
                    let created_at: DateTime<Utc> = row.get("created_at");
                    Ok::<_, AgentApiError>(json!({
                        "agentId": agent_id,
                        "version": next_version,
                        "requestId": body.request_id,
                        "input": input,
                        "digest": digest,
                        "createdAt": created_at.to_rfc3339(),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublishSetupBody {
    request_id: Uuid,
    version: i32,
}

async fn publish_setup_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<PublishSetupBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    if body.version <= 0 {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_cmds = qualified(&tx.schema, "tf_agent_setup_commands");
                    let t_drafts = qualified(&tx.schema, "tf_agent_setup_drafts");
                    if let Some(existing) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, agent_id, request_id, version, status, saved_revision,
                                        activation_id, error, created_at, updated_at
                                 FROM {t_cmds}
                                 WHERE membership_id = $1 AND request_id = $2"
                            ),
                            &[&actor.membership_id, &body.request_id],
                        )
                        .await?
                    {
                        return Ok(setup_command_row_to_json(&existing));
                    }

                    let draft = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT input, digest
                                 FROM {t_drafts}
                                 WHERE agent_id = $1 AND membership_id = $2 AND version = $3"
                            ),
                            &[&agent_id, &actor.membership_id, &body.version],
                        )
                        .await?
                        .ok_or(AgentApiError::NotFound("agent-not-found"))?;
                    let input: Value = draft.get("input");
                    let digest: String = draft.get("digest");
                    let cmd_id = Uuid::new_v4();
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "INSERT INTO {t_cmds}
                                    (id, agent_id, membership_id, user_id, request_id, version, input, digest, status)
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'preparing')
                                 RETURNING id, agent_id, request_id, version, status, saved_revision,
                                           activation_id, error, created_at, updated_at"
                            ),
                            &[
                                &cmd_id,
                                &agent_id,
                                &actor.membership_id,
                                &user_id,
                                &body.request_id,
                                &body.version,
                                &input,
                                &digest,
                            ],
                        )
                        .await?;
                    Ok::<_, AgentApiError>(setup_command_row_to_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Recent & sharing candidates (2 routes)
// ---------------------------------------------------------------------------

async fn recent_agents_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let rows = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let grant_sql = definition_grant_predicate(
                        &tx.schema,
                        DefinitionKind::Agent,
                        "a.id",
                        "$1",
                        "$2",
                    );
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT a.id, COALESCE(a.display_name, 'Agent') AS name
                                 FROM {t_agents} a
                                 WHERE a.deleted_at IS NULL AND a.archived_at IS NULL
                                   AND a.saved_revision IS NOT NULL
                                   AND ({is_admin} OR {grant_sql})
                                 ORDER BY a.id DESC
                                 LIMIT 3",
                                is_admin = if actor.is_admin { "TRUE" } else { "FALSE" },
                            ),
                            &[&actor.membership_id, &"read"],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let id: Uuid = r.get("id");
                            let name: String = r.get("name");
                            json!({ "id": id, "name": name })
                        })
                        .collect();
                    Ok::<_, AgentApiError>(items)
                })
            },
        )
        .await?;
    Ok(Json(Value::Array(rows)))
}

async fn sharing_candidates_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let (caller_membership_id, people_raw, teams) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_mem = qualified(&tx.schema, "tf_memberships");
                    let t_teams = qualified(&tx.schema, "tf_teams");
                    let mem_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, user_id
                                 FROM {t_mem}
                                 WHERE removed_at IS NULL AND id <> $1
                                 ORDER BY id ASC"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    let people_raw: Vec<(Uuid, String)> = mem_rows
                        .iter()
                        .map(|r| (r.get("id"), r.get("user_id")))
                        .collect();

                    let team_rows = if actor.is_admin {
                        tx.tx
                            .client()
                            .query(&format!("SELECT id, name FROM {t_teams} ORDER BY name ASC"), &[])
                            .await?
                    } else {
                        tx.tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT id, name FROM {t_teams} WHERE id = ANY($1) ORDER BY name ASC"
                                ),
                                &[&actor.team_ids],
                            )
                            .await?
                    };
                    let teams: Vec<Value> = team_rows
                        .iter()
                        .map(|r| {
                            let id: Uuid = r.get("id");
                            let name: String = r.get("name");
                            json!({ "teamId": id, "name": name })
                        })
                        .collect();
                    Ok::<_, AgentApiError>((actor.membership_id, people_raw, teams))
                })
            },
        )
        .await?;

    let mut user_map = std::collections::HashMap::<String, (String, String)>::new();
    if let Some(pool) = &state.pool
        && !people_raw.is_empty()
        && let Ok(client) = pool.get().await
    {
        let ids: Vec<String> = people_raw.iter().map(|(_, uid)| uid.clone()).collect();
        if let Ok(rows) = client
            .query(
                "SELECT id, name, email FROM app.users WHERE id = ANY($1)",
                &[&ids],
            )
            .await
        {
            for r in rows {
                let id: String = r.get("id");
                let name: String = r.get("name");
                let email: String = r.get("email");
                user_map.insert(id, (name, email));
            }
        }
    }

    let people: Vec<Value> = people_raw
        .into_iter()
        .map(|(membership_id, uid)| {
            let (name, email) = user_map
                .get(&uid)
                .cloned()
                .unwrap_or_else(|| ("Workspace member".to_string(), String::new()));
            json!({
                "membershipId": membership_id,
                "userId": uid,
                "name": name,
                "email": email,
            })
        })
        .collect();

    Ok(Json(json!({
        "membershipId": caller_membership_id,
        "people": people,
        "teams": teams,
    })))
}

// ---------------------------------------------------------------------------
// Model policy, availability, image settings, compaction policy (11 routes)
// ---------------------------------------------------------------------------

async fn get_model_fallback_rule_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, source_family_id)): Path<(Uuid, String)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    if !is_valid_family_id(&source_family_id) {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let source_family_id = source_family_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_admin(tx.tx.client(), &tx.schema, &actor.human).await?;
                    let t_rules = qualified(&tx.schema, "tf_model_fallback_rules");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT source_family_id, target_family_id, revision, updated_at
                                 FROM {t_rules}
                                 WHERE source_family_id = $1"
                            ),
                            &[&source_family_id],
                        )
                        .await?;
                    let resp = match row {
                        Some(r) => {
                            let target: Option<String> = r.get("target_family_id");
                            let revision: i32 = r.get("revision");
                            let updated_at: DateTime<Utc> = r.get("updated_at");
                            json!({
                                "sourceFamilyId": source_family_id,
                                "targetFamilyId": target,
                                "revision": revision,
                                "updatedAt": updated_at.to_rfc3339(),
                            })
                        }
                        None => json!({
                            "sourceFamilyId": source_family_id,
                            "targetFamilyId": null,
                            "revision": 0,
                        }),
                    };
                    Ok::<_, AgentApiError>(resp)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveModelFallbackBody {
    request_id: Uuid,
    source_family_id: String,
    #[serde(default)]
    target_family_id: Option<String>,
    #[serde(default)]
    expected_revision: Option<i32>,
}

async fn save_model_fallback_rule_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(body): Json<SaveModelFallbackBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    if !is_valid_family_id(&body.source_family_id) {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    if let Some(ref target) = body.target_family_id
        && (!is_valid_family_id(target) || target == &body.source_family_id)
    {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let source = body.source_family_id.clone();
                let target = body.target_family_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_admin(tx.tx.client(), &tx.schema, &actor.human).await?;
                    let t_cmds = qualified(&tx.schema, "tf_model_policy_commands");
                    let t_rules = qualified(&tx.schema, "tf_model_fallback_rules");
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT receipt FROM {t_cmds} WHERE membership_id = $1 AND request_id = $2"
                            ),
                            &[&actor.membership_id, &body.request_id],
                        )
                        .await?
                    {
                        let receipt: Value = prev.get("receipt");
                        return Ok(receipt);
                    }
                    let current: Option<i32> = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT revision FROM {t_rules} WHERE source_family_id = $1"),
                            &[&source],
                        )
                        .await?
                        .map(|r| r.get("revision"));
                    let cur_rev = current.unwrap_or(0);
                    if let Some(exp) = body.expected_revision
                        && exp != cur_rev
                    {
                        return Err(AgentApiError::Conflict("revision-conflict"));
                    }
                    let next_rev = cur_rev + 1;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_rules} (source_family_id, target_family_id, revision, editor_membership_id)
                                 VALUES ($1, $2, $3, $4)
                                 ON CONFLICT (source_family_id) DO UPDATE
                                   SET target_family_id = EXCLUDED.target_family_id,
                                       revision = EXCLUDED.revision,
                                       editor_membership_id = EXCLUDED.editor_membership_id,
                                       updated_at = now()"
                            ),
                            &[&source, &target, &next_rev, &actor.membership_id],
                        )
                        .await?;
                    let input_val = json!({
                        "sourceFamilyId": source,
                        "targetFamilyId": target,
                    });
                    let receipt = json!({
                        "requestId": body.request_id,
                        "sourceFamilyId": source,
                        "targetFamilyId": target,
                        "revision": next_rev,
                    });
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_cmds} (membership_id, request_id, input, receipt)
                                 VALUES ($1, $2, $3, $4)"
                            ),
                            &[&actor.membership_id, &body.request_id, &input_val, &receipt],
                        )
                        .await?;
                    Ok::<_, AgentApiError>(receipt)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn get_model_availability_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let _actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_avail = qualified(&tx.schema, "tf_model_availability");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT family_id, enabled, revision, last_disabled_revision, updated_at
                                 FROM {t_avail}
                                 ORDER BY family_id ASC"
                            ),
                            &[],
                        )
                        .await?;
                    let families: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let family_id: String = r.get("family_id");
                            let enabled: bool = r.get("enabled");
                            let revision: i32 = r.get("revision");
                            json!({
                                "familyId": family_id,
                                "enabled": enabled,
                                "revision": revision,
                            })
                        })
                        .collect();
                    Ok::<_, AgentApiError>(json!({ "items": families }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveModelAvailabilityBody {
    request_id: Uuid,
    family_id: String,
    enabled: bool,
    #[serde(default)]
    expected_revision: Option<i32>,
}

async fn save_model_availability_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(body): Json<SaveModelAvailabilityBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    if !is_valid_family_id(&body.family_id) {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let family_id = body.family_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_admin(tx.tx.client(), &tx.schema, &actor.human).await?;
                    let t_cmds = qualified(&tx.schema, "tf_model_availability_commands");
                    let t_avail = qualified(&tx.schema, "tf_model_availability");
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT receipt FROM {t_cmds} WHERE membership_id = $1 AND request_id = $2"
                            ),
                            &[&actor.membership_id, &body.request_id],
                        )
                        .await?
                    {
                        let receipt: Value = prev.get("receipt");
                        return Ok(receipt);
                    }
                    let existing = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT revision, last_disabled_revision FROM {t_avail} WHERE family_id = $1"
                            ),
                            &[&family_id],
                        )
                        .await?;
                    let cur_rev: i32 = existing.as_ref().map(|r| r.get("revision")).unwrap_or(0);
                    let cur_last_disabled: i32 = existing
                        .as_ref()
                        .map(|r| r.get("last_disabled_revision"))
                        .unwrap_or(0);
                    if let Some(exp) = body.expected_revision
                        && exp != cur_rev
                    {
                        return Err(AgentApiError::Conflict("revision-conflict"));
                    }
                    let next_rev = cur_rev + 1;
                    let next_last_disabled = if body.enabled {
                        cur_last_disabled
                    } else {
                        next_rev
                    };
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_avail}
                                    (family_id, enabled, revision, last_disabled_revision, editor_membership_id)
                                 VALUES ($1, $2, $3, $4, $5)
                                 ON CONFLICT (family_id) DO UPDATE
                                   SET enabled = EXCLUDED.enabled,
                                       revision = EXCLUDED.revision,
                                       last_disabled_revision = EXCLUDED.last_disabled_revision,
                                       editor_membership_id = EXCLUDED.editor_membership_id,
                                       updated_at = now()"
                            ),
                            &[
                                &family_id,
                                &body.enabled,
                                &next_rev,
                                &next_last_disabled,
                                &actor.membership_id,
                            ],
                        )
                        .await?;
                    let input_val = json!({ "familyId": family_id, "enabled": body.enabled });
                    let receipt = json!({
                        "requestId": body.request_id,
                        "familyId": family_id,
                        "enabled": body.enabled,
                        "revision": next_rev,
                    });
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_cmds} (membership_id, request_id, input, receipt)
                                 VALUES ($1, $2, $3, $4)"
                            ),
                            &[&actor.membership_id, &body.request_id, &input_val, &receipt],
                        )
                        .await?;
                    Ok::<_, AgentApiError>(receipt)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn get_model_availability_command_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, request_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    read_policy_command(
        &state,
        &headers,
        workspace_id,
        request_id,
        "tf_model_availability_commands",
    )
    .await
}

fn build_image_settings_catalog_choices(
    disabled: &std::collections::HashSet<String>,
) -> (Vec<Value>, Vec<Value>, Option<String>, Option<String>) {
    let catalog = tulipfarm_config::load_model_catalog();
    let today = Utc::now().format("%Y-%m-%d").to_string();
    let projected = tulipfarm_config::project_model_catalog(&catalog, &today, disabled, 100.0);

    let recognition_families: Vec<Value> = projected
        .families
        .iter()
        .filter(|f| {
            f.get("imageInput")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                && f.get("unavailableReason").and_then(Value::as_str)
                    != Some("model-family-unavailable")
        })
        .filter_map(|f| {
            let id = f.get("id").and_then(Value::as_str)?;
            let name = f.get("displayName").and_then(Value::as_str).unwrap_or(id);
            let enabled = f.get("available").and_then(Value::as_bool).unwrap_or(false);
            Some(json!({ "id": id, "name": name, "enabled": enabled }))
        })
        .collect();
    let default_rec = recognition_families
        .iter()
        .find(|f| f.get("enabled").and_then(Value::as_bool).unwrap_or(false))
        .and_then(|f| f.get("id").and_then(Value::as_str))
        .map(str::to_string);

    let image_models: Vec<Value> = projected
        .image_models
        .iter()
        .filter(|m| {
            m.get("unavailableReason").and_then(Value::as_str) != Some("image-model-unavailable")
        })
        .filter_map(|m| {
            let id = m.get("id").and_then(Value::as_str)?;
            let name = m.get("displayName").and_then(Value::as_str).unwrap_or(id);
            let enabled = m.get("available").and_then(Value::as_bool).unwrap_or(false);
            Some(json!({ "id": id, "name": name, "enabled": enabled }))
        })
        .collect();
    let default_img = image_models
        .iter()
        .find(|m| m.get("enabled").and_then(Value::as_bool).unwrap_or(false))
        .and_then(|m| m.get("id").and_then(Value::as_str))
        .map(str::to_string);

    (recognition_families, image_models, default_rec, default_img)
}

fn build_compaction_budget_families(
    disabled: &std::collections::HashSet<String>,
) -> (Vec<Value>, String) {
    let catalog = tulipfarm_config::load_model_catalog();
    let today = Utc::now().format("%Y-%m-%d").to_string();
    let projected = tulipfarm_config::project_model_catalog(&catalog, &today, disabled, 100.0);

    let budget_families: Vec<Value> = projected
        .families
        .iter()
        .filter(|f| {
            f.get("unavailableReason").and_then(Value::as_str) != Some("model-family-unavailable")
        })
        .filter_map(|f| {
            let id = f.get("id").and_then(Value::as_str)?;
            let name = f.get("displayName").and_then(Value::as_str).unwrap_or(id);
            let enabled = f.get("available").and_then(Value::as_bool).unwrap_or(false);
            Some(json!({ "id": id, "name": name, "enabled": enabled }))
        })
        .collect();
    let default_id = projected.default_chat_family_id;
    (budget_families, default_id)
}

async fn load_disabled_model_families(
    client: &tokio_postgres::Client,
    schema: &str,
) -> std::collections::HashSet<String> {
    let t_avail = qualified(schema, "tf_model_availability");
    client
        .query(
            &format!("SELECT family_id FROM {t_avail} WHERE enabled = false"),
            &[],
        )
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|r| r.get::<_, String>("family_id"))
        .collect()
}

async fn get_image_settings_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let _actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let disabled = load_disabled_model_families(tx.tx.client(), &tx.schema).await;
                    let (recognition_families, image_models, default_rec, default_img) =
                        build_image_settings_catalog_choices(&disabled);
                    let t_img = qualified(&tx.schema, "tf_image_settings");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT recognition_family_id, default_image_model_id, generation_enabled, revision, editor_membership_id, updated_at
                                 FROM {t_img}
                                 WHERE singleton = true"
                            ),
                            &[],
                        )
                        .await?;
                    let resp = match row {
                        Some(r) => {
                            let rec: Option<String> = r.get("recognition_family_id");
                            let def_model: Option<String> = r.get("default_image_model_id");
                            let gen_enabled: bool = r.get("generation_enabled");
                            let revision: i32 = r.get("revision");
                            let editor: Option<Uuid> = r.get("editor_membership_id");
                            let updated_at: DateTime<Utc> = r.get("updated_at");
                            json!({
                                "recognitionFamilyId": rec,
                                "defaultImageModelId": def_model,
                                "generationEnabled": gen_enabled,
                                "revision": revision,
                                "editorMembershipId": editor,
                                "updatedAt": updated_at.to_rfc3339(),
                                "effective": {
                                    "recognitionFamilyId": rec.clone().or(default_rec),
                                    "defaultImageModelId": def_model.clone().or(default_img),
                                },
                                "imageModels": image_models,
                                "recognitionFamilies": recognition_families,
                            })
                        }
                        None => json!({
                            "recognitionFamilyId": null,
                            "defaultImageModelId": null,
                            "generationEnabled": true,
                            "revision": 0,
                            "editorMembershipId": null,
                            "updatedAt": null,
                            "effective": {
                                "recognitionFamilyId": default_rec,
                                "defaultImageModelId": default_img,
                            },
                            "imageModels": image_models,
                            "recognitionFamilies": recognition_families,
                        }),
                    };
                    Ok::<_, AgentApiError>(resp)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveImageSettingsBody {
    request_id: Uuid,
    #[serde(default)]
    recognition_family_id: Option<String>,
    #[serde(default)]
    default_image_model_id: Option<String>,
    generation_enabled: bool,
    #[serde(default)]
    expected_revision: Option<i32>,
}

async fn save_image_settings_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(body): Json<SaveImageSettingsBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    if let Some(ref f) = body.recognition_family_id
        && !is_valid_family_id(f)
    {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    if let Some(ref m) = body.default_image_model_id
        && !is_valid_family_id(m)
    {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let rec = body.recognition_family_id.clone();
                let def_model = body.default_image_model_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_admin(tx.tx.client(), &tx.schema, &actor.human).await?;
                    let t_cmds = qualified(&tx.schema, "tf_image_settings_commands");
                    let t_img = qualified(&tx.schema, "tf_image_settings");
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT receipt FROM {t_cmds} WHERE membership_id = $1 AND request_id = $2"
                            ),
                            &[&actor.membership_id, &body.request_id],
                        )
                        .await?
                    {
                        let receipt: Value = prev.get("receipt");
                        return Ok(receipt);
                    }
                    let cur_rev: i32 = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT revision FROM {t_img} WHERE singleton = true"),
                            &[],
                        )
                        .await?
                        .map(|r| r.get("revision"))
                        .unwrap_or(0);
                    if let Some(exp) = body.expected_revision
                        && exp != cur_rev
                    {
                        return Err(AgentApiError::Conflict("revision-conflict"));
                    }
                    let next_rev = cur_rev + 1;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_img}
                                    (singleton, recognition_family_id, default_image_model_id, generation_enabled, revision, editor_membership_id)
                                 VALUES (true, $1, $2, $3, $4, $5)
                                 ON CONFLICT (singleton) DO UPDATE
                                   SET recognition_family_id = EXCLUDED.recognition_family_id,
                                       default_image_model_id = EXCLUDED.default_image_model_id,
                                       generation_enabled = EXCLUDED.generation_enabled,
                                       revision = EXCLUDED.revision,
                                       editor_membership_id = EXCLUDED.editor_membership_id,
                                       updated_at = clock_timestamp()"
                            ),
                            &[
                                &rec,
                                &def_model,
                                &body.generation_enabled,
                                &next_rev,
                                &actor.membership_id,
                            ],
                        )
                        .await?;
                    let disabled = load_disabled_model_families(tx.tx.client(), &tx.schema).await;
                    let (recognition_families, image_models, default_rec, default_img) =
                        build_image_settings_catalog_choices(&disabled);
                    let input_val = json!({
                        "recognitionFamilyId": rec,
                        "defaultImageModelId": def_model,
                        "generationEnabled": body.generation_enabled,
                    });
                    let receipt = json!({
                        "requestId": body.request_id,
                        "recognitionFamilyId": rec,
                        "defaultImageModelId": def_model,
                        "generationEnabled": body.generation_enabled,
                        "revision": next_rev,
                        "editorMembershipId": actor.membership_id,
                        "updatedAt": Utc::now().to_rfc3339(),
                        "effective": {
                            "recognitionFamilyId": rec.clone().or(default_rec),
                            "defaultImageModelId": def_model.clone().or(default_img),
                        },
                        "recognitionFamilies": recognition_families,
                        "imageModels": image_models,
                    });
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_cmds} (membership_id, request_id, input, receipt)
                                 VALUES ($1, $2, $3, $4)"
                            ),
                            &[&actor.membership_id, &body.request_id, &input_val, &receipt],
                        )
                        .await?;
                    Ok::<_, AgentApiError>(receipt)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn get_image_settings_command_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, request_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    read_policy_command(
        &state,
        &headers,
        workspace_id,
        request_id,
        "tf_image_settings_commands",
    )
    .await
}

async fn get_model_policy_command_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, request_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    read_policy_command(
        &state,
        &headers,
        workspace_id,
        request_id,
        "tf_model_policy_commands",
    )
    .await
}

async fn read_policy_command(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    request_id: Uuid,
    table: &'static str,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(state, headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let receipt = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_admin(tx.tx.client(), &tx.schema, &actor.human).await?;
                    let t_cmds = qualified(&tx.schema, table);
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT receipt FROM {t_cmds} WHERE membership_id = $1 AND request_id = $2"
                            ),
                            &[&actor.membership_id, &request_id],
                        )
                        .await?
                        .ok_or(AgentApiError::NotFound("agent-not-found"))?;
                    let receipt: Value = row.get("receipt");
                    Ok::<_, AgentApiError>(receipt)
                })
            },
        )
        .await?;
    Ok(Json(receipt))
}

async fn get_compaction_policy_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let _actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let disabled = load_disabled_model_families(tx.tx.client(), &tx.schema).await;
                    let (budget_families, default_model_family_id) =
                        build_compaction_budget_families(&disabled);
                    let t_cp = qualified(&tx.schema, "tf_compaction_policy");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT automatic, trigger_percent, target_percent, model_family_id,
                                        fallback_family_id, output_prompt, revision, editor_membership_id, updated_at
                                 FROM {t_cp}
                                 WHERE singleton = true"
                            ),
                            &[],
                        )
                        .await?;
                    let resp = match row {
                        Some(r) => {
                            let automatic: bool = r.get("automatic");
                            let trigger_percent: i32 = r.get("trigger_percent");
                            let target_percent: i32 = r.get("target_percent");
                            let model_family_id: String = r.get("model_family_id");
                            let fallback_family_id: Option<String> = r.get("fallback_family_id");
                            let output_prompt: Option<String> = r.get("output_prompt");
                            let revision: i32 = r.get("revision");
                            let editor: Option<Uuid> = r.get("editor_membership_id");
                            let updated_at: DateTime<Utc> = r.get("updated_at");
                            json!({
                                "automatic": automatic,
                                "triggerPercent": trigger_percent,
                                "targetPercent": target_percent,
                                "modelFamilyId": model_family_id,
                                "fallbackFamilyId": fallback_family_id,
                                "outputPrompt": output_prompt,
                                "revision": revision,
                                "editorMembershipId": editor,
                                "updatedAt": updated_at.to_rfc3339(),
                                "budgetFamilies": budget_families,
                            })
                        }
                        None => json!({
                            "automatic": true,
                            "triggerPercent": 80,
                            "targetPercent": 50,
                            "modelFamilyId": default_model_family_id,
                            "fallbackFamilyId": null,
                            "outputPrompt": null,
                            "revision": 0,
                            "editorMembershipId": null,
                            "updatedAt": null,
                            "budgetFamilies": budget_families,
                        }),
                    };
                    Ok::<_, AgentApiError>(resp)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveCompactionPolicyBody {
    request_id: Uuid,
    automatic: bool,
    trigger_percent: i32,
    target_percent: i32,
    model_family_id: String,
    #[serde(default)]
    fallback_family_id: Option<String>,
    #[serde(default)]
    output_prompt: Option<String>,
    #[serde(default)]
    expected_revision: Option<i32>,
}

async fn save_compaction_policy_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(body): Json<SaveCompactionPolicyBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    if !(0 < body.target_percent
        && body.target_percent < body.trigger_percent
        && body.trigger_percent < 100)
        || !is_valid_family_id(&body.model_family_id)
    {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    if let Some(ref fb) = body.fallback_family_id
        && (!is_valid_family_id(fb) || fb == &body.model_family_id)
    {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    if let Some(ref p) = body.output_prompt
        && (p.is_empty() || p.len() > 2000)
    {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let model_family_id = body.model_family_id.clone();
                let fallback_family_id = body.fallback_family_id.clone();
                let output_prompt = body.output_prompt.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_admin(tx.tx.client(), &tx.schema, &actor.human).await?;
                    let t_cmds = qualified(&tx.schema, "tf_compaction_policy_commands");
                    let t_cp = qualified(&tx.schema, "tf_compaction_policy");
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT receipt FROM {t_cmds} WHERE membership_id = $1 AND request_id = $2"
                            ),
                            &[&actor.membership_id, &body.request_id],
                        )
                        .await?
                    {
                        let receipt: Value = prev.get("receipt");
                        return Ok(receipt);
                    }
                    let cur_rev: i32 = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT revision FROM {t_cp} WHERE singleton = true"),
                            &[],
                        )
                        .await?
                        .map(|r| r.get("revision"))
                        .unwrap_or(0);
                    if let Some(exp) = body.expected_revision
                        && exp != cur_rev
                    {
                        return Err(AgentApiError::Conflict("revision-conflict"));
                    }
                    let next_rev = cur_rev + 1;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_cp}
                                    (singleton, automatic, trigger_percent, target_percent, model_family_id,
                                     fallback_family_id, output_prompt, revision, editor_membership_id)
                                 VALUES (true, $1, $2, $3, $4, $5, $6, $7, $8)
                                 ON CONFLICT (singleton) DO UPDATE
                                   SET automatic = EXCLUDED.automatic,
                                       trigger_percent = EXCLUDED.trigger_percent,
                                       target_percent = EXCLUDED.target_percent,
                                       model_family_id = EXCLUDED.model_family_id,
                                       fallback_family_id = EXCLUDED.fallback_family_id,
                                       output_prompt = EXCLUDED.output_prompt,
                                       revision = EXCLUDED.revision,
                                       editor_membership_id = EXCLUDED.editor_membership_id,
                                       updated_at = clock_timestamp()"
                            ),
                            &[
                                &body.automatic,
                                &body.trigger_percent,
                                &body.target_percent,
                                &model_family_id,
                                &fallback_family_id,
                                &output_prompt,
                                &next_rev,
                                &actor.membership_id,
                            ],
                        )
                        .await?;
                    let disabled = load_disabled_model_families(tx.tx.client(), &tx.schema).await;
                    let (budget_families, _) = build_compaction_budget_families(&disabled);
                    let input_val = json!({
                        "automatic": body.automatic,
                        "triggerPercent": body.trigger_percent,
                        "targetPercent": body.target_percent,
                        "modelFamilyId": model_family_id,
                        "fallbackFamilyId": fallback_family_id,
                        "outputPrompt": output_prompt,
                    });
                    let receipt = json!({
                        "requestId": body.request_id,
                        "automatic": body.automatic,
                        "triggerPercent": body.trigger_percent,
                        "targetPercent": body.target_percent,
                        "modelFamilyId": model_family_id,
                        "fallbackFamilyId": fallback_family_id,
                        "outputPrompt": output_prompt,
                        "revision": next_rev,
                        "editorMembershipId": actor.membership_id,
                        "updatedAt": Utc::now().to_rfc3339(),
                        "budgetFamilies": budget_families,
                    });
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_cmds} (membership_id, request_id, input, receipt)
                                 VALUES ($1, $2, $3, $4)"
                            ),
                            &[&actor.membership_id, &body.request_id, &input_val, &receipt],
                        )
                        .await?;
                    Ok::<_, AgentApiError>(receipt)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Agents CRUD, authoring context, commands, archive/restore (8 routes)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ListAgentsQuery {
    #[serde(default)]
    after: Option<Uuid>,
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    search: Option<String>,
    #[serde(default)]
    archived: Option<String>,
}

async fn list_agents_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Query(query): Query<ListAgentsQuery>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let limit = query.limit.unwrap_or(50).clamp(1, 100);
    let show_archived = query.archived.as_deref() == Some("true");
    let search_pattern = query
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("%{}%", s.to_lowercase()));
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let search_pattern = search_pattern.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let t_saved = qualified(&tx.schema, "tf_agent_saved_revisions");
                    let grant_sql =
                        definition_grant_predicate(&tx.schema, DefinitionKind::Agent, "a.id", "$1", "$2");
                    let arch_clause = if show_archived {
                        "a.archived_at IS NOT NULL"
                    } else {
                        "a.archived_at IS NULL"
                    };
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT a.id, a.display_name, a.enabled, a.saved_revision,
                                        a.owning_team_id, a.archived_at, a.policy_version,
                                        sr.definition_revision, sr.projection
                                 FROM {t_agents} a
                                 INNER JOIN {t_saved} sr
                                   ON sr.agent_id = a.id AND sr.soul_revision = a.saved_revision
                                 WHERE a.deleted_at IS NULL AND {arch_clause}
                                   AND ({is_admin} OR {grant_sql})
                                   AND ($3::uuid IS NULL OR a.id > $3)
                                   AND ($4::text IS NULL OR LOWER(COALESCE(a.display_name, '')) LIKE $4)
                                 ORDER BY a.id ASC
                                 LIMIT $5",
                                is_admin = if actor.is_admin { "TRUE" } else { "FALSE" },
                            ),
                            &[
                                &actor.membership_id,
                                &"read",
                                &query.after,
                                &search_pattern,
                                &(limit + 1),
                            ],
                        )
                        .await?;
                    let has_more = rows.len() as i64 > limit;
                    let page_rows = if has_more {
                        &rows[..limit as usize]
                    } else {
                        &rows[..]
                    };
                    let agents: Vec<Value> = page_rows
                        .iter()
                        .map(|r| {
                            let id: Uuid = r.get("id");
                            let name: Option<String> = r.get("display_name");
                            let enabled: bool = r.get("enabled");
                            let saved_revision: Option<String> = r.get("saved_revision");
                            let owning_team_id: Option<Uuid> = r.get("owning_team_id");
                            let archived_at: Option<DateTime<Utc>> = r.get("archived_at");
                            let def_rev: Option<String> = r.get("definition_revision");
                            let projection: Option<Value> = r.get("projection");
                            json!({
                                "id": id,
                                "name": name.unwrap_or_else(|| "Agent".to_string()),
                                "enabled": enabled,
                                "savedRevision": saved_revision,
                                "definitionRevision": def_rev,
                                "owningTeamId": owning_team_id,
                                "archivedAt": archived_at.map(|t| t.to_rfc3339()),
                                "projection": projection,
                            })
                        })
                        .collect();
                    let next_cursor = if has_more {
                        page_rows.last().map(|r| r.get::<_, Uuid>("id").to_string())
                    } else {
                        None
                    };
                    let count = agents.len();
                    Ok::<_, AgentApiError>(json!({
                        "agents": agents,
                        "count": count,
                        "nextCursor": next_cursor,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn authoring_context_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_soul_head = qualified(&tx.schema, "tf_soul_head");
                    let head_row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT revision FROM {t_soul_head} WHERE id = 1"),
                            &[],
                        )
                        .await?;
                    let current_soul_revision = head_row
                        .map(|r| r.get::<_, String>("revision"))
                        .unwrap_or_else(|| "0".repeat(40));
                    let t_teams = qualified(&tx.schema, "tf_teams");
                    let team_rows = if actor.is_admin {
                        tx.tx
                            .client()
                            .query(&format!("SELECT id, name FROM {t_teams} ORDER BY name ASC"), &[])
                            .await?
                    } else {
                        tx.tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT id, name FROM {t_teams} WHERE id = ANY($1) ORDER BY name ASC"
                                ),
                                &[&actor.team_ids],
                            )
                            .await?
                    };
                    let teams: Vec<Value> = team_rows
                        .iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "name": r.get::<_, String>("name"),
                                "canAssign": true,
                            })
                        })
                        .collect();
                    Ok::<_, AgentApiError>(json!({
                        "currentSoulRevision": current_soul_revision,
                        "canCreate": true,
                        "isAdmin": actor.is_admin,
                        "teams": teams,
                        "builtinSkills": [],
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn get_agent_command_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, command_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_cmds = qualified(&tx.schema, "tf_agent_commands");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, agent_id, request_id, status, accepted_revision, created_at
                                 FROM {t_cmds}
                                 WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&command_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(AgentApiError::NotFound("agent-not-found"))?;
                    let id: Uuid = row.get("id");
                    let agent_id: Uuid = row.get("agent_id");
                    let request_id: Uuid = row.get("request_id");
                    let status: String = row.get("status");
                    let accepted_revision: Option<String> = row.get("accepted_revision");
                    let created_at: DateTime<Utc> = row.get("created_at");
                    Ok::<_, AgentApiError>(json!({
                        "commandId": id,
                        "agentId": agent_id,
                        "requestId": request_id,
                        "status": status,
                        "acceptedRevision": accepted_revision,
                        "createdAt": created_at.to_rfc3339(),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn get_agent_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(tx.tx.client(), &tx.schema, &actor.human, agent_id, AgentPermission::Read, AgentGrantOptions::default())
                        .await?;
                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let t_saved = qualified(&tx.schema, "tf_agent_saved_revisions");
                    let t_defs = qualified(&tx.schema, "tf_agent_definitions");
                    let t_acts = qualified(&tx.schema, "tf_agent_activations");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT a.id, a.display_name, a.enabled, a.owning_team_id,
                                        a.saved_revision, a.archived_at, a.policy_version,
                                        a.slack_approval, a.slack_sender,
                                        sr.definition_revision, sr.projection, d.definition
                                 FROM {t_agents} a
                                 LEFT JOIN {t_saved} sr
                                   ON sr.agent_id = a.id AND sr.soul_revision = a.saved_revision
                                 LEFT JOIN {t_defs} d
                                   ON d.agent_id = sr.agent_id AND d.revision = sr.definition_revision
                                 WHERE a.id = $1 AND a.deleted_at IS NULL"
                            ),
                            &[&agent_id],
                        )
                        .await?
                        .ok_or(AgentApiError::NotFound("agent-not-found"))?;
                    let act_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, definition_revision, scope
                                 FROM {t_acts}
                                 WHERE agent_id = $1 AND revoked_at IS NULL"
                            ),
                            &[&agent_id],
                        )
                        .await?;
                    let activations: Vec<Value> = act_rows
                        .iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "revision": r.get::<_, String>("definition_revision"),
                                "scope": r.get::<_, Value>("scope"),
                            })
                        })
                        .collect();
                    let archived_at: Option<DateTime<Utc>> = row.get("archived_at");
                    let capabilities = if actor.is_admin {
                        vec!["read", "edit", "delete", "invoke", "manage"]
                    } else {
                        vec!["read", "edit", "invoke"]
                    };
                    Ok::<_, AgentApiError>(json!({
                        "id": row.get::<_, Uuid>("id"),
                        "name": row.get::<_, Option<String>>("display_name").unwrap_or_else(|| "Agent".to_string()),
                        "enabled": row.get::<_, bool>("enabled"),
                        "owningTeamId": row.get::<_, Option<Uuid>>("owning_team_id"),
                        "savedRevision": row.get::<_, Option<String>>("saved_revision"),
                        "definitionRevision": row.get::<_, Option<String>>("definition_revision"),
                        "policyVersion": row.get::<_, i32>("policy_version"),
                        "slackApproval": row.get::<_, String>("slack_approval"),
                        "slackSender": row.get::<_, String>("slack_sender"),
                        "archivedAt": archived_at.map(|t| t.to_rfc3339()),
                        "projection": row.get::<_, Option<Value>>("projection"),
                        "definition": row.get::<_, Option<Value>>("definition"),
                        "capabilities": capabilities,
                        "activations": activations,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveAgentBody {
    request_id: Uuid,
    #[serde(flatten)]
    payload: Value,
}

async fn save_agent_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<SaveAgentBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                let payload = body.payload.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let t_cmds = qualified(&tx.schema, "tf_agent_commands");
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, agent_id, request_id, status, accepted_revision, created_at
                                 FROM {t_cmds}
                                 WHERE membership_id = $1 AND request_id = $2"
                            ),
                            &[&actor.membership_id, &body.request_id],
                        )
                        .await?
                    {
                        let created_at: DateTime<Utc> = prev.get("created_at");
                        return Ok(json!({
                            "commandId": prev.get::<_, Uuid>("id"),
                            "agentId": prev.get::<_, Uuid>("agent_id"),
                            "requestId": prev.get::<_, Uuid>("request_id"),
                            "status": prev.get::<_, String>("status"),
                            "acceptedRevision": prev.get::<_, Option<String>>("accepted_revision"),
                            "createdAt": created_at.to_rfc3339(),
                        }));
                    }

                    let exists = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT id FROM {t_agents} WHERE id = $1 AND deleted_at IS NULL"),
                            &[&agent_id],
                        )
                        .await?
                        .is_some();
                    if exists {
                        require_agent_grant(tx.tx.client(), &tx.schema, &actor.human, agent_id, AgentPermission::Edit, AgentGrantOptions::default())
                            .await?;
                    }

                    let cmd_id = Uuid::new_v4();
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "INSERT INTO {t_cmds} (id, agent_id, membership_id, user_id, request_id, input, status)
                                 VALUES ($1, $2, $3, $4, $5, $6, 'preparing')
                                 RETURNING created_at"
                            ),
                            &[
                                &cmd_id,
                                &agent_id,
                                &actor.membership_id,
                                &user_id,
                                &body.request_id,
                                &payload,
                            ],
                        )
                        .await?;
                    let created_at: DateTime<Utc> = row.get("created_at");
                    Ok::<_, AgentApiError>(json!({
                        "commandId": cmd_id,
                        "agentId": agent_id,
                        "requestId": body.request_id,
                        "status": "preparing",
                        "acceptedRevision": null,
                        "createdAt": created_at.to_rfc3339(),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn delete_agent_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let deleted = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(tx.tx.client(), &tx.schema, &actor.human, agent_id, AgentPermission::Delete, AgentGrantOptions::default())
                        .await?;
                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let t_acts = qualified(&tx.schema, "tf_agent_activations");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_acts} SET revoked_at = COALESCE(revoked_at, clock_timestamp()) WHERE agent_id = $1"
                            ),
                            &[&agent_id],
                        )
                        .await?;
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_agents} SET deleted_at = COALESCE(deleted_at, clock_timestamp()), enabled = false WHERE id = $1"
                            ),
                            &[&agent_id],
                        )
                        .await?;
                    Ok::<_, AgentApiError>(n > 0)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "deleted": deleted })))
}

async fn archive_agent_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(tx.tx.client(), &tx.schema, &actor.human, agent_id, AgentPermission::Edit, AgentGrantOptions::default())
                        .await?;
                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_agents}
                                 SET archived_at = COALESCE(archived_at, clock_timestamp()), enabled = false
                                 WHERE id = $1 AND deleted_at IS NULL"
                            ),
                            &[&agent_id],
                        )
                        .await?;
                    if n == 0 {
                        return Err(AgentApiError::NotFound("agent-not-found"));
                    }
                    Ok::<_, AgentApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "archived": true })))
}

async fn restore_agent_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor.human,
                        agent_id,
                        AgentPermission::Edit,
                        AgentGrantOptions::default(),
                    )
                    .await?;
                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_agents}
                                 SET archived_at = NULL
                                 WHERE id = $1 AND deleted_at IS NULL"
                            ),
                            &[&agent_id],
                        )
                        .await?;
                    if n == 0 {
                        return Err(AgentApiError::NotFound("agent-not-found"));
                    }
                    Ok::<_, AgentApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "restored": true })))
}

// ---------------------------------------------------------------------------
// Policy, enrollment, data scope, activations (7 routes)
// ---------------------------------------------------------------------------

async fn get_agent_policy_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(tx.tx.client(), &tx.schema, &actor.human, agent_id, AgentPermission::Read, AgentGrantOptions::default())
                        .await?;
                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let t_teams = qualified(&tx.schema, "tf_agent_teams");
                    let t_limits = qualified(&tx.schema, "tf_agent_limits");
                    let t_grants = qualified(&tx.schema, "tf_agent_grants");
                    let agent_row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT enabled, policy_version, owning_team_id, slack_approval, slack_sender
                                 FROM {t_agents}
                                 WHERE id = $1 AND deleted_at IS NULL"
                            ),
                            &[&agent_id],
                        )
                        .await?
                        .ok_or(AgentApiError::NotFound("agent-not-found"))?;
                    let enrolled: Vec<Uuid> = tx
                        .tx
                        .client()
                        .query(
                            &format!("SELECT team_id FROM {t_teams} WHERE agent_id = $1"),
                            &[&agent_id],
                        )
                        .await?
                        .iter()
                        .map(|r| r.get("team_id"))
                        .collect();
                    let limits: Value = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT scope FROM {t_limits} WHERE agent_id = $1"),
                            &[&agent_id],
                        )
                        .await?
                        .map(|r| r.get("scope"))
                        .unwrap_or_else(|| json!([]));
                    let grant_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!("SELECT team_id, permission FROM {t_grants} WHERE agent_id = $1"),
                            &[&agent_id],
                        )
                        .await?;
                    let grants: Vec<Value> = grant_rows
                        .iter()
                        .map(|r| {
                            json!({
                                "teamId": r.get::<_, Uuid>("team_id"),
                                "permission": r.get::<_, String>("permission"),
                            })
                        })
                        .collect();
                    Ok::<_, AgentApiError>(json!({
                        "enabled": agent_row.get::<_, bool>("enabled"),
                        "policyVersion": agent_row.get::<_, i32>("policy_version"),
                        "owningTeamId": agent_row.get::<_, Option<Uuid>>("owning_team_id"),
                        "slackApproval": agent_row.get::<_, String>("slack_approval"),
                        "slackSender": agent_row.get::<_, String>("slack_sender"),
                        "enrollment": enrolled,
                        "limits": limits,
                        "grants": grants,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetAgentPolicyBody {
    #[serde(default)]
    policy_version: Option<i32>,
    #[serde(default)]
    grants: Vec<AgentGrantInput>,
    #[serde(default)]
    slack_approval: Option<String>,
    #[serde(default)]
    slack_sender: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentGrantInput {
    team_id: Uuid,
    permission: String,
}

async fn set_agent_policy_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<SetAgentPolicyBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    for g in &body.grants {
        if !matches!(g.permission.as_str(), "read" | "edit" | "delete" | "invoke") {
            return Err(AgentApiError::BadRequest("invalid-request"));
        }
    }
    if let Some(ref sa) = body.slack_approval
        && !matches!(sa.as_str(), "required" | "direct")
    {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    if let Some(ref ss) = body.slack_sender
        && !matches!(ss.as_str(), "user" | "app")
    {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let grants = body
                    .grants
                    .iter()
                    .map(|g| (g.team_id, g.permission.clone()))
                    .collect::<Vec<_>>();
                let slack_approval = body.slack_approval.clone();
                let slack_sender = body.slack_sender.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(tx.tx.client(), &tx.schema, &actor.human, agent_id, AgentPermission::Edit, AgentGrantOptions::default())
                        .await?;
                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let t_grants = qualified(&tx.schema, "tf_agent_grants");
                    let cur: i32 = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT policy_version FROM {t_agents} WHERE id = $1 AND deleted_at IS NULL"),
                            &[&agent_id],
                        )
                        .await?
                        .ok_or(AgentApiError::NotFound("agent-not-found"))?
                        .get("policy_version");
                    if let Some(exp) = body.policy_version
                        && exp != cur
                    {
                        return Err(AgentApiError::Conflict("policy-version-conflict"));
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_grants} WHERE agent_id = $1"),
                            &[&agent_id],
                        )
                        .await?;
                    for (tid, perm) in &grants {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_grants} (agent_id, team_id, permission)
                                     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                                ),
                                &[&agent_id, tid, perm],
                            )
                            .await?;
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_agents}
                                 SET policy_version = policy_version + 1,
                                     slack_approval = COALESCE($2, slack_approval),
                                     slack_sender = COALESCE($3, slack_sender)
                                 WHERE id = $1"
                            ),
                            &[&agent_id, &slack_approval, &slack_sender],
                        )
                        .await?;
                    Ok::<_, AgentApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigureAgentBody {
    enabled: bool,
    #[serde(default)]
    enrollment: Vec<Uuid>,
    #[serde(default)]
    limits: Option<Value>,
}

async fn configure_agent_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<ConfigureAgentBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let enrollment = body.enrollment.clone();
                let limits = body.limits.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_admin(tx.tx.client(), &tx.schema, &actor.human).await?;
                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let t_teams = qualified(&tx.schema, "tf_agent_teams");
                    let t_limits = qualified(&tx.schema, "tf_agent_limits");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_agents} SET enabled = $2 WHERE id = $1 AND deleted_at IS NULL"
                            ),
                            &[&agent_id, &body.enabled],
                        )
                        .await?;
                    if n == 0 {
                        return Err(AgentApiError::NotFound("agent-not-found"));
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_teams} WHERE agent_id = $1"),
                            &[&agent_id],
                        )
                        .await?;
                    for tid in &enrollment {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_teams} (agent_id, team_id) VALUES ($1, $2) ON CONFLICT DO NOTHING"
                                ),
                                &[&agent_id, tid],
                            )
                            .await?;
                    }
                    if let Some(ref scope) = limits
                        && scope.is_array()
                    {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_limits} (agent_id, scope) VALUES ($1, $2)
                                     ON CONFLICT (agent_id) DO UPDATE SET scope = EXCLUDED.scope"
                                ),
                                &[&agent_id, scope],
                            )
                            .await?;
                    }
                    Ok::<_, AgentApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetDataScopeBody {
    scope: Value,
    #[serde(default)]
    request_id: Option<Uuid>,
}

async fn set_agent_data_scope_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<SetDataScopeBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    if !body.scope.is_array() {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let scope = body.scope.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor.human,
                        agent_id,
                        AgentPermission::Edit,
                        AgentGrantOptions::default(),
                    )
                    .await?;
                    let t_limits = qualified(&tx.schema, "tf_agent_limits");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_limits} (agent_id, scope) VALUES ($1, $2)
                                 ON CONFLICT (agent_id) DO UPDATE SET scope = EXCLUDED.scope"
                            ),
                            &[&agent_id, &scope],
                        )
                        .await?;
                    Ok::<_, AgentApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({
        "agentId": agent_id,
        "requestId": body.request_id,
        "scope": body.scope,
    })))
}

async fn revoke_activation_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id, activation_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor.human,
                        agent_id,
                        AgentPermission::Edit,
                        AgentGrantOptions::default(),
                    )
                    .await?;
                    let t_acts = qualified(&tx.schema, "tf_agent_activations");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_acts}
                                 SET revoked_at = COALESCE(revoked_at, clock_timestamp())
                                 WHERE id = $1 AND agent_id = $2"
                            ),
                            &[&activation_id, &agent_id],
                        )
                        .await?;
                    if n == 0 {
                        return Err(AgentApiError::NotFound("agent-not-found"));
                    }
                    Ok::<_, AgentApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivateAgentBody {
    revision: String,
    scope: Value,
    #[serde(default)]
    #[allow(dead_code)]
    request_id: Option<Uuid>,
}

async fn replace_activation_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<ActivateAgentBody>,
) -> Result<Json<Value>, AgentApiError> {
    activate_impl(&state, &headers, workspace_id, agent_id, body, true).await
}

async fn activate_agent_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<ActivateAgentBody>,
) -> Result<Json<Value>, AgentApiError> {
    activate_impl(&state, &headers, workspace_id, agent_id, body, false).await
}

async fn activate_impl(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    agent_id: Uuid,
    body: ActivateAgentBody,
    revoke_existing: bool,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(state, headers).await?;
    if !is_valid_sha256_hex(&body.revision) || !body.scope.is_array() {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let activation_id = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let revision = body.revision.clone();
                let scope = body.scope.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor.human,
                        agent_id,
                        AgentPermission::Edit,
                        AgentGrantOptions::default(),
                    )
                    .await?;
                    let t_defs = qualified(&tx.schema, "tf_agent_definitions");
                    let t_acts = qualified(&tx.schema, "tf_agent_activations");
                    let def_exists = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {t_defs} WHERE agent_id = $1 AND revision = $2"
                            ),
                            &[&agent_id, &revision],
                        )
                        .await?
                        .is_some();
                    if !def_exists {
                        return Err(AgentApiError::NotFound("agent-not-found"));
                    }
                    if revoke_existing {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_acts} SET revoked_at = clock_timestamp()
                                     WHERE agent_id = $1 AND revoked_at IS NULL"
                                ),
                                &[&agent_id],
                            )
                            .await?;
                    }
                    let act_id = Uuid::new_v4();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_acts} (id, agent_id, definition_revision, scope)
                                 VALUES ($1, $2, $3, $4)"
                            ),
                            &[&act_id, &agent_id, &revision, &scope],
                        )
                        .await?;
                    Ok::<_, AgentApiError>(act_id)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "activationId": activation_id })))
}

// ---------------------------------------------------------------------------
// Agent chat (4 routes)
// ---------------------------------------------------------------------------

async fn agent_chat_availability_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor.human,
                        agent_id,
                        AgentPermission::Read,
                        AgentGrantOptions::default(),
                    )
                    .await?;
                    Ok::<_, AgentApiError>(())
                })
            },
        )
        .await?;

    let configured = std::env::var("ANTHROPIC_API_KEY").is_ok()
        || std::env::var("OPENAI_API_KEY").is_ok()
        || std::env::var("OPENROUTER_API_KEY").is_ok()
        || std::env::var("XAI_API_KEY").is_ok()
        || std::env::var("GEMINI_API_KEY").is_ok();
    Ok(Json(json!({ "configured": configured })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubmitAgentChatBody {
    turn_id: Option<Uuid>,
    #[serde(default)]
    request_id: Option<Uuid>,
    message: String,
}

async fn submit_agent_chat_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<SubmitAgentChatBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    if body.message.trim().is_empty() {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(tx.tx.client(), &tx.schema, &actor.human, agent_id, AgentPermission::Invoke, AgentGrantOptions::default())
                        .await?;
                    let t_acts = qualified(&tx.schema, "tf_agent_activations");
                    let t_runs = qualified(&tx.schema, "tf_agent_runs");
                    let act = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, definition_revision, scope
                                 FROM {t_acts}
                                 WHERE agent_id = $1 AND revoked_at IS NULL
                                 LIMIT 1"
                            ),
                            &[&agent_id],
                        )
                        .await?
                        .ok_or(AgentApiError::Conflict("agent-not-active"))?;
                    let activation_id: Uuid = act.get("id");
                    let def_rev: String = act.get("definition_revision");
                    let scope: Value = act.get("scope");
                    let run_id = body.turn_id.or(body.request_id).unwrap_or_else(Uuid::new_v4);
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_runs}
                                    (id, agent_id, activation_id, definition_revision, kind, user_id, membership_id, scope, status)
                                 VALUES ($1, $2, $3, $4, 'delegated', $5, $6, $7, 'ready')
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[
                                &run_id,
                                &agent_id,
                                &activation_id,
                                &def_rev,
                                &user_id,
                                &actor.membership_id,
                                &scope,
                            ],
                        )
                        .await?;
                    Ok::<_, AgentApiError>(json!({
                        "turnId": run_id,
                        "status": "ready",
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn get_agent_chat_turn_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id, turn_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor.human,
                        agent_id,
                        AgentPermission::Read,
                        AgentGrantOptions::default(),
                    )
                    .await?;
                    let t_runs = qualified(&tx.schema, "tf_agent_runs");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, status, created_at
                                 FROM {t_runs}
                                 WHERE id = $1 AND agent_id = $2"
                            ),
                            &[&turn_id, &agent_id],
                        )
                        .await?
                        .ok_or(AgentApiError::NotFound("agent-not-found"))?;
                    let created_at: DateTime<Utc> = row.get("created_at");
                    Ok::<_, AgentApiError>(json!({
                        "turnId": row.get::<_, Uuid>("id"),
                        "status": row.get::<_, String>("status"),
                        "createdAt": created_at.to_rfc3339(),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RetryAgentChatBody {
    #[serde(default)]
    model_family_id: Option<String>,
}

async fn retry_agent_chat_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id, turn_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<RetryAgentChatBody>,
) -> Result<Json<Value>, AgentApiError> {
    let user = extract_user(&state, &headers).await?;
    if let Some(ref f) = body.model_family_id
        && !is_valid_family_id(f)
    {
        return Err(AgentApiError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_agent_grant(tx.tx.client(), &tx.schema, &actor.human, agent_id, AgentPermission::Invoke, AgentGrantOptions::default())
                        .await?;
                    let t_runs = qualified(&tx.schema, "tf_agent_runs");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_runs}
                                 SET status = 'ready'
                                 WHERE id = $1 AND agent_id = $2 AND status IN ('blocked', 'cancelled')"
                            ),
                            &[&turn_id, &agent_id],
                        )
                        .await?;
                    if n == 0 {
                        return Err(AgentApiError::NotFound("agent-not-found"));
                    }
                    Ok::<_, AgentApiError>(json!({
                        "turnId": turn_id,
                        "status": "ready",
                        "modelFamilyId": body.model_family_id,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_family_id_and_sha256() {
        assert!(is_valid_family_id("claude-sonnet"));
        assert!(!is_valid_family_id("Claude"));
        assert!(!is_valid_family_id(""));
        assert!(is_valid_sha256_hex(&"a".repeat(64)));
        assert!(!is_valid_sha256_hex("short"));
    }
}
