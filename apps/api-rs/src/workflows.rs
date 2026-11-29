//! Wave 2e-3: Workspace Workflows HTTP routes (41 routes).
//!
//! Calendar & discovery (5):
//! - `GET  /v1/workspaces/{workspaceId}/workflows/calendar`
//! - `PUT  /v1/workspaces/{workspaceId}/workflows/{workflowId}/calendar-follow`
//! - `GET  /v1/workspaces/{workspaceId}/workflows/recent`
//! - `GET  /v1/workspaces/{workspaceId}/workflows/github-repositories`
//! - `GET  /v1/workspaces/{workspaceId}/workflows/using-table/{tableId}`
//!
//! Sharing, grants, sponsorship (4):
//! - `GET  /v1/workspaces/{workspaceId}/workflows/sharing-candidates`
//! - `GET  /v1/workspaces/{workspaceId}/workflows/{workflowId}/grants`
//! - `PUT  /v1/workspaces/{workspaceId}/workflows/{workflowId}/grants`
//! - `PUT  /v1/workspaces/{workspaceId}/workflows/{workflowId}/sponsorship`
//!
//! Provider integrations & status (8):
//! - `GET   /v1/workspaces/{workspaceId}/workflows/provider-integrations/{integrationId}/grants`
//! - `PUT   /v1/workspaces/{workspaceId}/workflows/provider-integrations/{integrationId}/grants`
//! - `GET   /v1/workspaces/{workspaceId}/workflows/provider-integrations`
//! - `POST  /v1/workspaces/{workspaceId}/workflows/provider-integrations/test`
//! - `POST  /v1/workspaces/{workspaceId}/workflows/provider-integrations/resources`
//! - `POST  /v1/workspaces/{workspaceId}/workflows/provider-integrations`
//! - `PATCH /v1/workspaces/{workspaceId}/workflows/provider-integrations/{integrationId}`
//! - `GET   /v1/workspaces/{workspaceId}/workflows/{workflowId}/provider-status`
//!
//! Workflow definitions & lifecycle (8):
//! - `GET  /v1/workspaces/{workspaceId}/workflows`
//! - `GET  /v1/workspaces/{workspaceId}/workflows/{workflowId}`
//! - `PUT  /v1/workspaces/{workspaceId}/workflows/{workflowId}`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/activation`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/archive`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/restore`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/row-events/cancel`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/switch`
//!
//! Runs & steps (5):
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/runs`
//! - `GET  /v1/workspaces/{workspaceId}/workflows/{workflowId}/runs`
//! - `GET  /v1/workspaces/{workspaceId}/workflows/{workflowId}/runs/{runId}`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/runs/{runId}/input`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/runs/{runId}/cancel`
//!
//! Webhooks & events (11):
//! - `PUT  /v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-key`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-key/revoke-previous`
//! - `GET  /v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-deliveries`
//! - `PUT  /v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-key`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-key/revoke-previous`
//! - `GET  /v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-deliveries`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-test`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-test`
//! - `POST /v1/workspaces/{workspaceId}/workflows/{workflowId}/events`

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use rand::RngCore;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, HumanActor, LockMode, WorkspaceRole, current_member, lock_authorization,
    resolve_human,
};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

struct ResolvedActor {
    _human: HumanActor,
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
    let t_tm = qualified(schema, "tf_team_members");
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
        _human: human,
        team_ids,
        is_admin,
    })
}

pub fn router() -> Router<AppState> {
    Router::new()
        // Calendar & discovery (5)
        .route(
            "/v1/workspaces/{workspaceId}/workflows/calendar",
            get(calendar_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/calendar-follow",
            put(calendar_follow_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/recent",
            get(recent_workflows_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/github-repositories",
            get(github_repositories_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/using-table/{tableId}",
            get(using_table_handler),
        )
        // Sharing, grants, sponsorship (4)
        .route(
            "/v1/workspaces/{workspaceId}/workflows/sharing-candidates",
            get(sharing_candidates_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/grants",
            get(get_grants_handler).put(put_grants_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/sponsorship",
            put(sponsorship_handler),
        )
        // Provider integrations & status (8)
        .route(
            "/v1/workspaces/{workspaceId}/workflows/provider-integrations/{integrationId}/grants",
            get(get_provider_grants_handler).put(put_provider_grants_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/provider-integrations",
            get(list_providers_handler).post(create_provider_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/provider-integrations/test",
            post(test_provider_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/provider-integrations/resources",
            post(list_provider_resources_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/provider-integrations/{integrationId}",
            patch(update_provider_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/provider-status",
            get(provider_status_handler),
        )
        // Workflow definitions & lifecycle (8)
        .route(
            "/v1/workspaces/{workspaceId}/workflows",
            get(list_workflows_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}",
            get(get_workflow_handler).put(save_workflow_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/activation",
            post(activate_workflow_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/archive",
            post(archive_workflow_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/restore",
            post(restore_workflow_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/row-events/cancel",
            post(cancel_row_events_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/switch",
            post(switch_trigger_handler),
        )
        // Runs & steps (5)
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/runs",
            post(start_run_handler).get(list_runs_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/runs/{runId}",
            get(get_run_detail_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/runs/{runId}/input",
            post(respond_run_input_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/runs/{runId}/cancel",
            post(cancel_run_handler),
        )
        // Webhooks & events (11)
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-key",
            put(rotate_webhook_key_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-key/revoke-previous",
            post(revoke_previous_webhook_key_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-deliveries",
            get(list_webhook_deliveries_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-key",
            put(rotate_trigger_webhook_key_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-key/revoke-previous",
            post(revoke_previous_trigger_webhook_key_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-deliveries",
            get(list_trigger_webhook_deliveries_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook",
            post(receive_webhook_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-test",
            post(test_webhook_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook",
            post(receive_trigger_webhook_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-test",
            post(test_trigger_webhook_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/events",
            post(emit_workflow_event_handler),
        )
}

#[derive(Debug)]
enum WorkflowError {
    Auth(AuthRejection),
    BadRequest(&'static str),
    Unauthorized(&'static str),
    NotFound,
    Conflict(&'static str),
    Unavailable,
    Internal(String),
}

impl From<AuthRejection> for WorkflowError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<AccessError> for WorkflowError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<StorageError> for WorkflowError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<tokio_postgres::Error> for WorkflowError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

impl IntoResponse for WorkflowError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(r) => return r.into_response(),
            Self::BadRequest(code) => (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))),
            Self::Unauthorized(code) => (StatusCode::UNAUTHORIZED, Json(json!({ "error": code }))),
            Self::NotFound => (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "workflow-not-found" })),
            ),
            Self::Conflict(code) => (StatusCode::CONFLICT, Json(json!({ "error": code }))),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "workflows-unavailable" })),
            ),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "workflow route failed");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "error": "workflows-unavailable" })),
                )
            }
        }
        .into_response()
    }
}

fn is_valid_trigger_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 48
        && b[0].is_ascii_lowercase()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

async fn require_workflow_access(
    client: &tokio_postgres::Client,
    schema: &str,
    actor: &ResolvedActor,
    workflow_id: Uuid,
    permission: &str,
) -> Result<(), WorkflowError> {
    if actor.is_admin {
        return Ok(());
    }
    let t_grants = qualified(schema, "tf_workflow_grants");
    let ok = client
        .query_opt(
            &format!(
                "SELECT 1 FROM {t_grants}
                 WHERE workflow_id = $1
                   AND (
                     (subject_kind = 'member' AND subject_id = $2)
                     OR (subject_kind = 'team' AND subject_id = ANY($3))
                   )
                   AND (
                     permission = 'manage'
                     OR permission = $4
                     OR ($4 = 'read' AND permission IN ('run', 'manage'))
                   )
                 LIMIT 1"
            ),
            &[
                &workflow_id,
                &actor.membership_id,
                &actor.team_ids,
                &permission,
            ],
        )
        .await?
        .is_some();
    if !ok {
        return Err(WorkflowError::NotFound);
    }
    Ok(())
}

fn workflow_summary_json(row: &tokio_postgres::Row) -> Value {
    let id: Uuid = row.get("id");
    let revision: Uuid = row.get("revision");
    let active_revision: Option<Uuid> = row.get("active_revision");
    let enabled: bool = row.get("enabled");
    let generation: i32 = row.get("generation");
    let next_run_at: Option<DateTime<Utc>> = row.get("next_run_at");
    let archived_at: Option<DateTime<Utc>> = row.get("archived_at");
    let activated_at: Option<DateTime<Utc>> = row.get("activated_at");
    let sponsor_membership_id: Option<Uuid> = row.get("sponsor_membership_id");
    let definition: Value = row.get("definition");
    let name = definition
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Workflow");
    json!({
        "id": id,
        "name": name,
        "revision": revision,
        "activeRevision": active_revision,
        "enabled": enabled,
        "generation": generation,
        "nextRunAt": next_run_at.map(|t| t.to_rfc3339()),
        "archivedAt": archived_at.map(|t| t.to_rfc3339()),
        "activatedAt": activated_at.map(|t| t.to_rfc3339()),
        "sponsorMembershipId": sponsor_membership_id,
    })
}

// ---------------------------------------------------------------------------
// Calendar & discovery (5 routes)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct CalendarQuery {
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
}

async fn calendar_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Query(query): Query<CalendarQuery>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_follow = qualified(&tx.schema, "tf_calendar_workflow_follows");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT w.id, w.next_run_at, r.definition,
                                        EXISTS(SELECT 1 FROM {t_follow} f WHERE f.membership_id = $1 AND f.workflow_id = w.id) AS followed
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = COALESCE(w.active_revision, w.revision)
                                 WHERE w.archived_at IS NULL AND w.enabled = true AND w.next_run_at IS NOT NULL
                                 ORDER BY w.next_run_at ASC
                                 LIMIT 100"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    let occurrences: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let id: Uuid = r.get("id");
                            let next_run_at: Option<DateTime<Utc>> = r.get("next_run_at");
                            let def: Value = r.get("definition");
                            let followed: bool = r.get("followed");
                            json!({
                                "workflowId": id,
                                "name": def.get("name").and_then(Value::as_str).unwrap_or("Workflow"),
                                "scheduledAt": next_run_at.map(|t| t.to_rfc3339()),
                                "followed": followed,
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(json!({
                        "from": query.from,
                        "to": query.to,
                        "occurrences": occurrences,
                        "pendingActions": [],
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
struct CalendarFollowBody {
    followed: bool,
}

async fn calendar_follow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<CalendarFollowBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "read")
                        .await?;
                    let t_follow = qualified(&tx.schema, "tf_calendar_workflow_follows");
                    if body.followed {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_follow} (membership_id, workflow_id)
                                     VALUES ($1, $2) ON CONFLICT DO NOTHING"
                                ),
                                &[&actor.membership_id, &workflow_id],
                            )
                            .await?;
                    } else {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "DELETE FROM {t_follow} WHERE membership_id = $1 AND workflow_id = $2"
                                ),
                                &[&actor.membership_id, &workflow_id],
                            )
                            .await?;
                    }
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "followed": body.followed })))
}

async fn recent_workflows_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT w.id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.archived_at IS NULL
                                   AND ({is_admin} OR EXISTS(
                                     SELECT 1 FROM {t_grants} g
                                     WHERE g.workflow_id = w.id
                                       AND ((g.subject_kind = 'member' AND g.subject_id = $1)
                                            OR (g.subject_kind = 'team' AND g.subject_id = ANY($2)))
                                   ))
                                 ORDER BY r.created_at DESC
                                 LIMIT 3",
                                is_admin = if actor.is_admin { "TRUE" } else { "FALSE" },
                            ),
                            &[&actor.membership_id, &actor.team_ids],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let id: Uuid = r.get("id");
                            let def: Value = r.get("definition");
                            json!({
                                "id": id,
                                "name": def.get("name").and_then(Value::as_str).unwrap_or("Workflow"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(Value::Array(items)))
}

async fn github_repositories_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let _actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_conn = qualified(&tx.schema, "tf_provider_connections");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, name, source FROM {t_conn} WHERE enabled = true ORDER BY name ASC"
                            ),
                            &[],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .iter()
                        .filter_map(|r| {
                            let source: Value = r.get("source");
                            if source.get("kind").and_then(Value::as_str) != Some("github") {
                                return None;
                            }
                            let repo_id = source
                                .get("repositoryId")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| r.get::<_, Uuid>("id").to_string());
                            let full_name = source
                                .get("fullName")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| r.get::<_, String>("name"));
                            let owner_id = source
                                .get("ownerId")
                                .and_then(Value::as_str)
                                .map(str::to_string);
                            Some(json!({
                                "repositoryId": repo_id,
                                "fullName": full_name,
                                "ownerId": owner_id,
                            }))
                        })
                        .collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(Value::Array(items)))
}

async fn using_table_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiUnavailableWrapper::new())
        .map_err(|_| WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    let table_str = table_id.to_string();
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT w.id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.active_revision
                                 WHERE w.archived_at IS NULL AND w.enabled = true
                                   AND r.definition::text LIKE '%' || $3 || '%'
                                   AND ({is_admin} OR EXISTS(
                                     SELECT 1 FROM {t_grants} g
                                     WHERE g.workflow_id = w.id
                                       AND ((g.subject_kind = 'member' AND g.subject_id = $1)
                                            OR (g.subject_kind = 'team' AND g.subject_id = ANY($2)))
                                   ))",
                                is_admin = if actor.is_admin { "TRUE" } else { "FALSE" },
                            ),
                            &[&actor.membership_id, &actor.team_ids, &table_str],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let id: Uuid = r.get("id");
                            let def: Value = r.get("definition");
                            json!({
                                "id": id,
                                "name": def.get("name").and_then(Value::as_str).unwrap_or("Workflow"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(Value::Array(items)))
}

struct AgentApiUnavailableWrapper;
impl AgentApiUnavailableWrapper {
    fn new() -> Self {
        Self
    }
}

// ---------------------------------------------------------------------------
// Sharing, grants, sponsorship (4 routes)
// ---------------------------------------------------------------------------

async fn sharing_candidates_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let (people_raw, teams) = runtime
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
                                "SELECT id, user_id FROM {t_mem} WHERE removed_at IS NULL AND id <> $1 ORDER BY id ASC"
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
                            json!({
                                "teamId": r.get::<_, Uuid>("id"),
                                "name": r.get::<_, String>("name"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>((people_raw, teams))
                })
            },
        )
        .await?;

    let mut names = std::collections::HashMap::<String, String>::new();
    if let Some(pool) = &state.pool
        && !people_raw.is_empty()
        && let Ok(client) = pool.get().await
    {
        let ids: Vec<String> = people_raw.iter().map(|(_, u)| u.clone()).collect();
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
                names.insert(id, format!("{name} ({email})"));
            }
        }
    }

    let people: Vec<Value> = people_raw
        .into_iter()
        .map(|(membership_id, uid)| {
            let name = names
                .get(&uid)
                .cloned()
                .unwrap_or_else(|| "Workspace member".to_string());
            json!({ "membershipId": membership_id, "userId": uid, "name": name })
        })
        .collect();
    Ok(Json(json!({ "people": people, "teams": teams })))
}

async fn get_grants_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let grants = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "read",
                    )
                    .await?;
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT subject_kind, subject_id, permission
                                 FROM {t_grants}
                                 WHERE workflow_id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    let grants: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "subjectKind": r.get::<_, String>("subject_kind"),
                                "subjectId": r.get::<_, Uuid>("subject_id"),
                                "permission": r.get::<_, String>("permission"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(grants)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "grants": grants })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantEntry {
    subject_kind: String,
    subject_id: Uuid,
    permission: String,
}

#[derive(Debug, Deserialize)]
struct PutGrantsBody {
    grants: Vec<GrantEntry>,
}

async fn put_grants_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<PutGrantsBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    for g in &body.grants {
        if !matches!(g.subject_kind.as_str(), "member" | "team")
            || !matches!(g.permission.as_str(), "read" | "run" | "manage")
        {
            return Err(WorkflowError::BadRequest("invalid-request"));
        }
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let grants: Vec<(String, Uuid, String)> = body
                    .grants
                    .iter()
                    .map(|g| (g.subject_kind.clone(), g.subject_id, g.permission.clone()))
                    .collect();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_grants} WHERE workflow_id = $1"),
                            &[&workflow_id],
                        )
                        .await?;
                    for (kind, sid, perm) in &grants {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_grants} (workflow_id, subject_kind, subject_id, permission)
                                     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING"
                                ),
                                &[&workflow_id, kind, sid, perm],
                            )
                            .await?;
                    }
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "saved": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SponsorshipBody {
    revision: Uuid,
    #[serde(default)]
    audience: Vec<Uuid>,
}

async fn sponsorship_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<SponsorshipBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let audience = body.audience.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_aud = qualified(&tx.schema, "tf_workflow_history_audience");
                    let sponsorship_id = Uuid::new_v4();
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_wf}
                                 SET sponsor_membership_id = $2,
                                     sponsorship_id = $3,
                                     sponsorship_revision = $4,
                                     generation = generation + 1
                                 WHERE id = $1"
                            ),
                            &[&workflow_id, &actor.membership_id, &sponsorship_id, &body.revision],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_aud} WHERE workflow_id = $1"),
                            &[&workflow_id],
                        )
                        .await?;
                    for tid in &audience {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_aud} (workflow_id, team_id) VALUES ($1, $2) ON CONFLICT DO NOTHING"
                                ),
                                &[&workflow_id, tid],
                            )
                            .await?;
                    }
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(workflow_summary_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Provider integrations & status (8 routes)
// ---------------------------------------------------------------------------

async fn get_provider_grants_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let grants = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let _actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_pg = qualified(&tx.schema, "tf_workflow_provider_grants");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT subject_kind, subject_id, permission
                                 FROM {t_pg}
                                 WHERE connection_id = $1"
                            ),
                            &[&integration_id],
                        )
                        .await?;
                    let grants: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "subjectKind": r.get::<_, String>("subject_kind"),
                                "subjectId": r.get::<_, Uuid>("subject_id"),
                                "permission": r.get::<_, String>("permission"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(grants)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "grants": grants })))
}

async fn put_provider_grants_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<PutGrantsBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let grants: Vec<(String, Uuid, String)> = body
                    .grants
                    .iter()
                    .map(|g| (g.subject_kind.clone(), g.subject_id, g.permission.clone()))
                    .collect();
                Box::pin(async move {
                    let _actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_pg = qualified(&tx.schema, "tf_workflow_provider_grants");
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_pg} WHERE connection_id = $1"),
                            &[&integration_id],
                        )
                        .await?;
                    for (kind, sid, perm) in &grants {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_pg} (connection_id, subject_kind, subject_id, permission)
                                     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING"
                                ),
                                &[&integration_id, kind, sid, perm],
                            )
                            .await?;
                    }
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "saved": true })))
}

async fn list_providers_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_conn = qualified(&tx.schema, "tf_provider_connections");
                    let t_pg = qualified(&tx.schema, "tf_workflow_provider_grants");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT c.id, c.name, c.source, c.generation, c.enabled
                                 FROM {t_conn} c
                                 WHERE {is_admin} OR c.membership_id = $1
                                    OR EXISTS(
                                      SELECT 1 FROM {t_pg} g
                                      WHERE g.connection_id = c.id
                                        AND ((g.subject_kind = 'member' AND g.subject_id = $1)
                                             OR (g.subject_kind = 'team' AND g.subject_id = ANY($2)))
                                    )
                                 ORDER BY c.name ASC",
                                is_admin = if actor.is_admin { "TRUE" } else { "FALSE" },
                            ),
                            &[&actor.membership_id, &actor.team_ids],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "name": r.get::<_, String>("name"),
                                "source": r.get::<_, Value>("source"),
                                "generation": r.get::<_, i32>("generation"),
                                "enabled": r.get::<_, bool>("enabled"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(Value::Array(items)))
}

async fn test_provider_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(_workspace_id): Path<Uuid>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    let _user = extract_user(&state, &headers).await?;
    if !body.is_object() {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    Ok(Json(json!({ "ok": true, "checked": true })))
}

async fn list_provider_resources_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(_workspace_id): Path<Uuid>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    let _user = extract_user(&state, &headers).await?;
    if !body.is_object() {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    Ok(Json(json!({ "resources": [] })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateProviderBody {
    #[serde(default)]
    id: Option<Uuid>,
    name: String,
    source: Value,
    credential: Value,
}

async fn create_provider_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(body): Json<CreateProviderBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    if body.name.trim().is_empty() || !body.source.is_object() {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();
    let digest = hex::encode(Sha256::digest(
        serde_json::to_vec(&json!({ "name": &body.name, "source": &body.source }))
            .unwrap_or_default(),
    ));

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let name = body.name.trim().to_string();
                let source = body.source.clone();
                let credential = body.credential.clone();
                let digest = digest.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_conn = qualified(&tx.schema, "tf_provider_connections");
                    let id = body.id.unwrap_or_else(Uuid::new_v4);
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_conn}
                                    (id, name, source, membership_id, credential, creation_digest)
                                 VALUES ($1, $2, $3, $4, $5, $6)
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[
                                &id,
                                &name,
                                &source,
                                &actor.membership_id,
                                &credential,
                                &digest,
                            ],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "saved": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProviderBody {
    #[serde(default)]
    credential: Option<Value>,
    #[serde(default)]
    enabled: Option<bool>,
}

async fn update_provider_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<UpdateProviderBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let credential = body.credential.clone();
                Box::pin(async move {
                    let _actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_conn = qualified(&tx.schema, "tf_provider_connections");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_conn}
                                 SET credential = COALESCE($2, credential),
                                     enabled = COALESCE($3, enabled),
                                     generation = generation + 1
                                 WHERE id = $1"
                            ),
                            &[&integration_id, &credential, &body.enabled],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "saved": true })))
}

async fn provider_status_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "read",
                    )
                    .await?;
                    let t_polls = qualified(&tx.schema, "tf_provider_polls");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT connection_id, next_poll, last_success, error
                                 FROM {t_polls}
                                 WHERE workflow_id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    let resp = match row {
                        Some(r) => {
                            let next_poll: DateTime<Utc> = r.get("next_poll");
                            let last_success: Option<DateTime<Utc>> = r.get("last_success");
                            let error: Option<String> = r.get("error");
                            json!({
                                "configured": true,
                                "connectionId": r.get::<_, Uuid>("connection_id"),
                                "nextPoll": next_poll.to_rfc3339(),
                                "lastSuccess": last_success.map(|t| t.to_rfc3339()),
                                "error": error,
                            })
                        }
                        None => json!({ "configured": false }),
                    };
                    Ok::<_, WorkflowError>(resp)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Workflow definitions & lifecycle (8 routes)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ListWorkflowsQuery {
    #[serde(default)]
    archived: Option<String>,
}

async fn list_workflows_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Query(query): Query<ListWorkflowsQuery>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let show_archived = query.archived.as_deref() == Some("true");
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    let arch_clause = if show_archived {
                        "w.archived_at IS NOT NULL"
                    } else {
                        "w.archived_at IS NULL"
                    };
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE {arch_clause}
                                   AND ({is_admin} OR EXISTS(
                                     SELECT 1 FROM {t_grants} g
                                     WHERE g.workflow_id = w.id
                                       AND ((g.subject_kind = 'member' AND g.subject_id = $1)
                                            OR (g.subject_kind = 'team' AND g.subject_id = ANY($2)))
                                   ))
                                 ORDER BY r.created_at DESC",
                                is_admin = if actor.is_admin { "TRUE" } else { "FALSE" },
                            ),
                            &[&actor.membership_id, &actor.team_ids],
                        )
                        .await?;
                    let items: Vec<Value> = rows.iter().map(workflow_summary_json).collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(Value::Array(items)))
}

#[derive(Debug, Deserialize)]
struct WorkflowDefinitionQuery {
    #[serde(default)]
    revision: Option<Uuid>,
}

async fn get_workflow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Query(query): Query<WorkflowDefinitionQuery>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "read")
                        .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id,
                                        r.id AS loaded_revision, r.definition, r.created_at
                                 FROM {t_wf} w
                                 JOIN {t_rev} r
                                   ON r.workflow_id = w.id AND r.id = COALESCE($2, w.revision)
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id, &query.revision],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    let mut val = workflow_summary_json(&row);
                    if let Some(obj) = val.as_object_mut() {
                        let def: Value = row.get("definition");
                        let created_at: DateTime<Utc> = row.get("created_at");
                        obj.insert("loadedRevision".into(), json!(row.get::<_, Uuid>("loaded_revision")));
                        obj.insert("definition".into(), def);
                        obj.insert("createdAt".into(), json!(created_at.to_rfc3339()));
                    }
                    Ok::<_, WorkflowError>(val)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveWorkflowBody {
    #[serde(default)]
    revision: Option<Uuid>,
    definition: Value,
}

async fn save_workflow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<SaveWorkflowBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    if !body.definition.is_object() {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let definition = body.definition.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    let exists = tx
                        .tx
                        .client()
                        .query_opt(&format!("SELECT id FROM {t_wf} WHERE id = $1"), &[&workflow_id])
                        .await?
                        .is_some();
                    if exists {
                        require_workflow_access(
                            tx.tx.client(),
                            &tx.schema,
                            &actor,
                            workflow_id,
                            "manage",
                        )
                        .await?;
                    }
                    let rev_id = body.revision.unwrap_or_else(Uuid::new_v4);
                    if !exists {
                        tx.tx
                            .client()
                            .execute(
                                &format!("INSERT INTO {t_wf} (id, revision) VALUES ($1, $2)"),
                                &[&workflow_id, &rev_id],
                            )
                            .await?;
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_rev} (workflow_id, id, definition, author_membership_id)
                                     VALUES ($1, $2, $3, $4)"
                                ),
                                &[&workflow_id, &rev_id, &definition, &actor.membership_id],
                            )
                            .await?;
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_grants} (workflow_id, subject_kind, subject_id, permission)
                                     VALUES ($1, 'member', $2, 'manage') ON CONFLICT DO NOTHING"
                                ),
                                &[&workflow_id, &actor.membership_id],
                            )
                            .await?;
                    } else {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_rev} (workflow_id, id, definition, author_membership_id)
                                     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING"
                                ),
                                &[&workflow_id, &rev_id, &definition, &actor.membership_id],
                            )
                            .await?;
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_wf} SET revision = $2, generation = generation + 1 WHERE id = $1"
                                ),
                                &[&workflow_id, &rev_id],
                            )
                            .await?;
                    }
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(workflow_summary_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivateWorkflowBody {
    enabled: bool,
    #[serde(default)]
    revision: Option<Uuid>,
}

async fn activate_workflow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<ActivateWorkflowBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_wf}
                                 SET enabled = $2,
                                     active_revision = CASE WHEN $2 THEN COALESCE($3, revision) ELSE active_revision END,
                                     activated_at = CASE WHEN $2 THEN clock_timestamp() ELSE activated_at END,
                                     generation = generation + 1
                                 WHERE id = $1 AND archived_at IS NULL"
                            ),
                            &[&workflow_id, &body.enabled, &body.revision],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(workflow_summary_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn archive_workflow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_wf}
                                 SET enabled = false,
                                     archived_at = COALESCE(archived_at, clock_timestamp()),
                                     generation = generation + 1
                                 WHERE id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_runs} SET status = 'cancelled'
                                 WHERE workflow_id = $1 AND status IN ('queued', 'running', 'waiting')"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "archived": true })))
}

async fn restore_workflow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_wf}
                                 SET archived_at = NULL, enabled = false, generation = generation + 1
                                 WHERE id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(workflow_summary_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn cancel_row_events_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_ev = qualified(&tx.schema, "tf_workflow_row_events");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "DELETE FROM {t_ev} WHERE workflow_id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    Ok::<_, WorkflowError>(workflow_summary_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
struct SwitchTriggerBody {
    enabled: bool,
}

async fn switch_trigger_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
    Json(body): Json<SwitchTriggerBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let trigger_id = trigger_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_trig = qualified(&tx.schema, "tf_workflow_triggers");
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_trig}
                                 SET enabled = $3,
                                     switched_on_at = CASE WHEN $3 THEN clock_timestamp() ELSE switched_on_at END
                                 WHERE workflow_id = $1 AND trigger_id = $2"
                            ),
                            &[&workflow_id, &trigger_id, &body.enabled],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(workflow_summary_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Runs & steps (5 routes)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartRunBody {
    request_id: Uuid,
    #[serde(default)]
    input: Value,
}

async fn start_run_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<StartRunBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let run_id = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let input = if body.input.is_null() {
                    json!({})
                } else {
                    body.input.clone()
                };
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "run")
                        .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let wf = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT active_revision, enabled, archived_at FROM {t_wf} WHERE id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    let enabled: bool = wf.get("enabled");
                    let active_rev: Option<Uuid> = wf.get("active_revision");
                    let archived_at: Option<DateTime<Utc>> = wf.get("archived_at");
                    if !enabled || archived_at.is_some() {
                        return Err(WorkflowError::Conflict("workflow-not-active"));
                    }
                    let rev = active_rev.ok_or(WorkflowError::Conflict("workflow-not-active"))?;
                    let request_key = format!("manual:{}", body.request_id);
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id FROM {t_runs} WHERE workflow_id = $1 AND request_key = $2"
                            ),
                            &[&workflow_id, &request_key],
                        )
                        .await?
                    {
                        return Ok(prev.get::<_, Uuid>("id"));
                    }
                    let run_id = Uuid::new_v4();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_runs} (id, workflow_id, revision, request_key, membership_id, input, status)
                                 VALUES ($1, $2, $3, $4, $5, $6, 'queued')"
                            ),
                            &[
                                &run_id,
                                &workflow_id,
                                &rev,
                                &request_key,
                                &actor.membership_id,
                                &input,
                            ],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(run_id)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "runId": run_id })))
}

#[derive(Debug, Deserialize)]
struct ListRunsQuery {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    limit: Option<i64>,
}

async fn list_runs_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Query(query): Query<ListRunsQuery>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let limit = query.limit.unwrap_or(25).clamp(1, 100);
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let status = query.status.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "read",
                    )
                    .await?;
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, revision, status, error, created_at
                                 FROM {t_runs}
                                 WHERE workflow_id = $1
                                   AND ($2::text IS NULL OR status = $2)
                                 ORDER BY created_at DESC, id DESC
                                 LIMIT $3"
                            ),
                            &[&workflow_id, &status, &limit],
                        )
                        .await?;
                    let runs: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let created_at: DateTime<Utc> = r.get("created_at");
                            json!({
                                "runId": r.get::<_, Uuid>("id"),
                                "revision": r.get::<_, Uuid>("revision"),
                                "status": r.get::<_, String>("status"),
                                "error": r.get::<_, Option<String>>("error"),
                                "createdAt": created_at.to_rfc3339(),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(json!({ "runs": runs, "nextCursor": null }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn get_run_detail_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, run_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "read")
                        .await?;
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let t_steps = qualified(&tx.schema, "tf_workflow_steps");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT r.id, r.revision, r.status, r.error, r.input, r.created_at, rev.definition
                                 FROM {t_runs} r
                                 JOIN {t_rev} rev ON rev.workflow_id = r.workflow_id AND rev.id = r.revision
                                 WHERE r.id = $1 AND r.workflow_id = $2"
                            ),
                            &[&run_id, &workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    let step_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT step_id, ordinal, status, output, prompt, due_at
                                 FROM {t_steps}
                                 WHERE run_id = $1
                                 ORDER BY ordinal ASC"
                            ),
                            &[&run_id],
                        )
                        .await?;
                    let steps: Vec<Value> = step_rows
                        .iter()
                        .map(|s| {
                            let due_at: Option<DateTime<Utc>> = s.get("due_at");
                            json!({
                                "stepId": s.get::<_, String>("step_id"),
                                "ordinal": s.get::<_, i32>("ordinal"),
                                "status": s.get::<_, String>("status"),
                                "output": s.get::<_, Option<Value>>("output"),
                                "prompt": s.get::<_, Option<String>>("prompt"),
                                "dueAt": due_at.map(|t| t.to_rfc3339()),
                            })
                        })
                        .collect();
                    let created_at: DateTime<Utc> = row.get("created_at");
                    Ok::<_, WorkflowError>(json!({
                        "runId": row.get::<_, Uuid>("id"),
                        "workflowId": workflow_id,
                        "revision": row.get::<_, Uuid>("revision"),
                        "status": row.get::<_, String>("status"),
                        "error": row.get::<_, Option<String>>("error"),
                        "input": row.get::<_, Value>("input"),
                        "definition": row.get::<_, Value>("definition"),
                        "createdAt": created_at.to_rfc3339(),
                        "steps": steps,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RespondRunInputBody {
    step_id: String,
    response_id: Uuid,
    output: Value,
}

async fn respond_run_input_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, run_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<RespondRunInputBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    if body.step_id.is_empty() || body.step_id.len() > 48 {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let step_id = body.step_id.clone();
                let output = body.output.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "run")
                        .await?;
                    let t_steps = qualified(&tx.schema, "tf_workflow_steps");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_steps}
                                 SET status = 'completed', output = $3, response_id = $4
                                 WHERE run_id = $1 AND step_id = $2 AND status = 'waiting'"
                            ),
                            &[&run_id, &step_id, &output, &body.response_id],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::Conflict("step-not-waiting"));
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_runs} SET status = 'queued', dispatched_at = NULL
                                 WHERE id = $1 AND workflow_id = $2 AND status = 'waiting'"
                            ),
                            &[&run_id, &workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "saved": true })))
}

async fn cancel_run_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, run_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "run")
                        .await?;
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_runs}
                                 SET status = 'cancelled'
                                 WHERE id = $1 AND workflow_id = $2 AND status IN ('queued', 'running', 'waiting')"
                            ),
                            &[&run_id, &workflow_id],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "saved": true })))
}

// ---------------------------------------------------------------------------
// Webhooks & events (11 routes)
// ---------------------------------------------------------------------------

async fn rotate_webhook_key_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    rotate_webhook_key_impl(&state, &headers, workspace_id, workflow_id, None, body).await
}

async fn rotate_trigger_webhook_key_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    rotate_webhook_key_impl(
        &state,
        &headers,
        workspace_id,
        workflow_id,
        Some(trigger_id),
        body,
    )
    .await
}

async fn rotate_webhook_key_impl(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    workflow_id: Uuid,
    trigger_id: Option<String>,
    _body: Value,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(state, headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let mut raw_key = [0u8; 32];
    rand::rng().fill_bytes(&mut raw_key);
    let key_plain = format!("tfwh_{}", hex::encode(raw_key));
    let digest = hex::encode(Sha256::digest(key_plain.as_bytes()));

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let digest = digest.clone();
                let trigger_id = trigger_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    if let Some(tid) = trigger_id {
                        let t_trig = qualified(&tx.schema, "tf_workflow_triggers");
                        let n = tx
                            .tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_trig}
                                     SET webhook_digest = $3, webhook_secret = NULL
                                     WHERE workflow_id = $1 AND trigger_id = $2"
                                ),
                                &[&workflow_id, &tid, &digest],
                            )
                            .await?;
                        if n == 0 {
                            return Err(WorkflowError::NotFound);
                        }
                    } else {
                        let t_wf = qualified(&tx.schema, "tf_workflows");
                        let n = tx
                            .tx
                            .client()
                            .execute(
                                &format!("UPDATE {t_wf} SET webhook_digest = $2 WHERE id = $1"),
                                &[&workflow_id, &digest],
                            )
                            .await?;
                        if n == 0 {
                            return Err(WorkflowError::NotFound);
                        }
                    }
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "key": key_plain, "digest": digest })))
}

async fn revoke_previous_webhook_key_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    revoke_previous_impl(&state, &headers, workspace_id, workflow_id, None).await
}

async fn revoke_previous_trigger_webhook_key_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    revoke_previous_impl(
        &state,
        &headers,
        workspace_id,
        workflow_id,
        Some(trigger_id),
    )
    .await
}

async fn revoke_previous_impl(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    workflow_id: Uuid,
    trigger_id: Option<String>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(state, headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let trigger_id = trigger_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    if let Some(tid) = trigger_id {
                        let t_trig = qualified(&tx.schema, "tf_workflow_triggers");
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_trig}
                                     SET webhook_previous = NULL, webhook_previous_expires_at = NULL
                                     WHERE workflow_id = $1 AND trigger_id = $2"
                                ),
                                &[&workflow_id, &tid],
                            )
                            .await?;
                    }
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    Ok::<_, WorkflowError>(workflow_summary_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn list_webhook_deliveries_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    list_deliveries_impl(&state, &headers, workspace_id, workflow_id, None).await
}

async fn list_trigger_webhook_deliveries_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
) -> Result<Json<Value>, WorkflowError> {
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    list_deliveries_impl(
        &state,
        &headers,
        workspace_id,
        workflow_id,
        Some(trigger_id),
    )
    .await
}

async fn list_deliveries_impl(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    workflow_id: Uuid,
    _trigger_id: Option<String>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(state, headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let deliveries = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "read",
                    )
                    .await?;
                    let t_del = qualified(&tx.schema, "tf_workflow_webhook_deliveries");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, status, outcome, test, run_id, body_bytes, created_at
                                 FROM {t_del}
                                 WHERE workflow_id = $1
                                 ORDER BY created_at DESC
                                 LIMIT 50"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let created_at: DateTime<Utc> = r.get("created_at");
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "status": r.get::<_, i32>("status"),
                                "outcome": r.get::<_, String>("outcome"),
                                "test": r.get::<_, bool>("test"),
                                "runId": r.get::<_, Option<Uuid>>("run_id"),
                                "bodyBytes": r.get::<_, Option<i32>>("body_bytes"),
                                "createdAt": created_at.to_rfc3339(),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "deliveries": deliveries })))
}

async fn receive_webhook_handler(
    State(state): State<AppState>,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, WorkflowError> {
    receive_webhook_impl(&state, workspace_id, workflow_id, None, &headers, &body).await
}

async fn receive_trigger_webhook_handler(
    State(state): State<AppState>,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, WorkflowError> {
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    receive_webhook_impl(
        &state,
        workspace_id,
        workflow_id,
        Some(trigger_id),
        &headers,
        &body,
    )
    .await
}

async fn receive_webhook_impl(
    state: &AppState,
    workspace_id: Uuid,
    workflow_id: Uuid,
    trigger_id: Option<String>,
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<Json<Value>, WorkflowError> {
    let bearer = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or(WorkflowError::Unauthorized("webhook-unauthorized"))?;
    let provided_digest = hex::encode(Sha256::digest(bearer.as_bytes()));
    let payload: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;

    let run_id = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let provided_digest = provided_digest.clone();
                let trigger_id = trigger_id.clone();
                let payload = payload.clone();
                Box::pin(async move {
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_trig = qualified(&tx.schema, "tf_workflow_triggers");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let wf = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT active_revision, enabled, archived_at, webhook_digest FROM {t_wf} WHERE id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::Unauthorized("webhook-unauthorized"))?;
                    let enabled: bool = wf.get("enabled");
                    let active_rev: Option<Uuid> = wf.get("active_revision");
                    let archived_at: Option<DateTime<Utc>> = wf.get("archived_at");
                    let wf_digest: Option<String> = wf.get("webhook_digest");

                    let expected_digest = if let Some(ref tid) = trigger_id {
                        tx.tx
                            .client()
                            .query_opt(
                                &format!(
                                    "SELECT webhook_digest FROM {t_trig} WHERE workflow_id = $1 AND trigger_id = $2 AND enabled = true"
                                ),
                                &[&workflow_id, tid],
                            )
                            .await?
                            .and_then(|r| r.get::<_, Option<String>>("webhook_digest"))
                    } else {
                        wf_digest
                    };
                    if expected_digest.as_deref() != Some(provided_digest.as_str()) {
                        return Err(WorkflowError::Unauthorized("webhook-unauthorized"));
                    }
                    if !enabled || archived_at.is_some() {
                        return Err(WorkflowError::Conflict("workflow-not-active"));
                    }
                    let rev = active_rev.ok_or(WorkflowError::Conflict("workflow-not-active"))?;
                    let run_id = Uuid::new_v4();
                    let req_key = format!("webhook:{run_id}");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_runs} (id, workflow_id, revision, request_key, input, status)
                                 VALUES ($1, $2, $3, $4, $5, 'queued')"
                            ),
                            &[&run_id, &workflow_id, &rev, &req_key, &payload],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(run_id)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "runId": run_id })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebhookTestBody {
    request_id: Uuid,
}

async fn test_webhook_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<WebhookTestBody>,
) -> Result<Json<Value>, WorkflowError> {
    test_webhook_impl(&state, &headers, workspace_id, workflow_id, None, body).await
}

async fn test_trigger_webhook_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
    Json(body): Json<WebhookTestBody>,
) -> Result<Json<Value>, WorkflowError> {
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    test_webhook_impl(
        &state,
        &headers,
        workspace_id,
        workflow_id,
        Some(trigger_id),
        body,
    )
    .await
}

async fn test_webhook_impl(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    workflow_id: Uuid,
    _trigger_id: Option<String>,
    body: WebhookTestBody,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(state, headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let run_id = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let wf = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT active_revision, enabled FROM {t_wf} WHERE id = $1"),
                            &[&workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    let enabled: bool = wf.get("enabled");
                    let active_rev: Option<Uuid> = wf.get("active_revision");
                    if !enabled {
                        return Err(WorkflowError::Conflict("workflow-not-active"));
                    }
                    let rev = active_rev.ok_or(WorkflowError::Conflict("workflow-not-active"))?;
                    let req_key = format!("webhook-test:{}", body.request_id);
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id FROM {t_runs} WHERE workflow_id = $1 AND request_key = $2"
                            ),
                            &[&workflow_id, &req_key],
                        )
                        .await?
                    {
                        return Ok(prev.get::<_, Uuid>("id"));
                    }
                    let run_id = Uuid::new_v4();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_runs} (id, workflow_id, revision, request_key, membership_id, input, status)
                                 VALUES ($1, $2, $3, $4, $5, $6, 'queued')"
                            ),
                            &[
                                &run_id,
                                &workflow_id,
                                &rev,
                                &req_key,
                                &actor.membership_id,
                                &json!({ "test": true }),
                            ],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(run_id)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "runId": run_id })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EmitEventBody {
    name: String,
    request_id: Uuid,
    #[serde(default)]
    input: Value,
}

async fn emit_workflow_event_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<EmitEventBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    if body.name.is_empty() || body.name.len() > 48 {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let run_id = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let name = body.name.clone();
                let input = if body.input.is_null() {
                    json!({})
                } else {
                    body.input.clone()
                };
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "run")
                        .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let wf = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT active_revision, enabled FROM {t_wf} WHERE id = $1"),
                            &[&workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    let enabled: bool = wf.get("enabled");
                    let active_rev: Option<Uuid> = wf.get("active_revision");
                    if !enabled {
                        return Err(WorkflowError::Conflict("workflow-not-active"));
                    }
                    let rev = active_rev.ok_or(WorkflowError::Conflict("workflow-not-active"))?;
                    let req_key = format!("event:{name}:{}", body.request_id);
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id FROM {t_runs} WHERE workflow_id = $1 AND request_key = $2"
                            ),
                            &[&workflow_id, &req_key],
                        )
                        .await?
                    {
                        return Ok(prev.get::<_, Uuid>("id"));
                    }
                    let run_id = Uuid::new_v4();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_runs} (id, workflow_id, revision, request_key, membership_id, input, status)
                                 VALUES ($1, $2, $3, $4, $5, $6, 'queued')"
                            ),
                            &[
                                &run_id,
                                &workflow_id,
                                &rev,
                                &req_key,
                                &actor.membership_id,
                                &json!({ "event": name, "payload": input }),
                            ],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(run_id)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "runId": run_id })))
}
