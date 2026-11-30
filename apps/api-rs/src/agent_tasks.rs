//! Wave 2e-2: Agent Tasks & Task Proposals (16 routes).
//!
//! Mirrors `apps/api/src/agent-tasks.ts`, `packages/agents/src/tasks.ts`,
//! and `packages/agents/src/task-approvals.ts`.

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, HumanActor, LockMode, current_member, lock_authorization, resolve_human,
};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, WorkspaceTx, qualified,
};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

pub fn router() -> Router<AppState> {
    let base = "/v1/workspaces/{workspaceId}/agent-tasks";
    Router::new()
        .route(
            base,
            post(start_agent_task_handler).get(list_agent_tasks_handler),
        )
        .route(&format!("{base}/recent"), get(recent_agent_tasks_handler))
        .route(&format!("{base}/{{taskId}}"), get(read_agent_task_handler))
        .route(
            &format!("{base}/{{taskId}}/pause"),
            post(pause_agent_task_handler),
        )
        .route(
            &format!("{base}/{{taskId}}/continue"),
            post(continue_agent_task_handler),
        )
        .route(
            &format!("{base}/{{taskId}}/reopen"),
            post(reopen_agent_task_handler),
        )
        .route(
            &format!("{base}/{{taskId}}/history"),
            get(read_agent_task_history_handler),
        )
        .route(
            &format!("{base}/{{taskId}}/attachments/{{attachmentId}}/content"),
            get(download_task_attachment_handler),
        )
        .route(
            &format!("{base}/{{taskId}}/proposals"),
            get(list_task_proposals_handler).post(propose_task_changes_handler),
        )
        .route(
            &format!("{base}/{{taskId}}/proposals/{{proposalId}}"),
            get(read_task_proposal_handler),
        )
        .route(
            &format!("{base}/{{taskId}}/proposals/{{proposalId}}/status"),
            get(read_task_proposal_status_handler),
        )
        .route(
            &format!("{base}/{{taskId}}/proposals/{{proposalId}}/decision"),
            post(decide_task_proposal_handler),
        )
        .route(
            &format!("{base}/{{taskId}}/proposals/{{proposalId}}/recover"),
            post(recover_task_proposal_handler),
        )
        .route(
            &format!("{base}/{{taskId}}/proposals/{{proposalId}}/execute"),
            post(execute_task_proposal_action_handler),
        )
}

#[derive(Debug)]
enum TaskError {
    Auth(AuthRejection),
    InvalidRequest,
    NotFound,
    Conflict(&'static str),
    Unavailable,
    Internal(String),
}

impl IntoResponse for TaskError {
    fn into_response(self) -> Response {
        if let Self::Auth(r) = self {
            return r.into_response();
        }
        let (status, code) = match self {
            Self::Auth(_) => unreachable!(),
            Self::InvalidRequest => (StatusCode::BAD_REQUEST, "invalid-request"),
            Self::NotFound => (StatusCode::NOT_FOUND, "task-not-found"),
            Self::Conflict(code) => (StatusCode::CONFLICT, code),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "task-operation-unavailable",
            ),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "agent task operation failed");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "task-operation-unavailable",
                )
            }
        };
        (status, Json(json!({ "error": code }))).into_response()
    }
}

impl From<AuthRejection> for TaskError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<StorageError> for TaskError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<AccessError> for TaskError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<tokio_postgres::Error> for TaskError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

fn require_runtime(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, TaskError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(TaskError::Unavailable)
}

fn parse_uuid(raw: &str) -> Result<Uuid, TaskError> {
    Uuid::parse_str(raw).map_err(|_| TaskError::InvalidRequest)
}

async fn lock_and_resolve<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
    mode: LockMode,
) -> Result<HumanActor, AccessError> {
    lock_authorization(client, schema, mode, true, None).await?;
    let actor = resolve_human(client, schema, user_id).await?;
    current_member(client, schema, &actor).await?;
    Ok(actor)
}

fn format_task_row(row: &tokio_postgres::Row) -> Value {
    json!({
        "id": row.get::<_, Uuid>("id"),
        "agentId": row.get::<_, Uuid>("agent_id"),
        "activationId": row.get::<_, Option<Uuid>>("activation_id"),
        "definitionRevision": row.get::<_, String>("definition_revision"),
        "parentTaskId": row.get::<_, Option<Uuid>>("parent_task_id"),
        "delegationDepth": row.get::<_, i32>("delegation_depth"),
        "skills": row.get::<_, Value>("skills"),
        "scope": row.get::<_, Value>("scope"),
        "limits": row.get::<_, Value>("limits"),
        "flowId": row.get::<_, Option<Uuid>>("flow_id"),
        "generation": row.get::<_, i32>("generation"),
        "status": row.get::<_, String>("status"),
        "pauseReason": row.get::<_, Option<String>>("pause_reason"),
        "activeMilliseconds": row.get::<_, String>("active_milliseconds"),
        "toolCalls": row.get::<_, i32>("tool_calls"),
        "createdAt": row.get::<_, String>("created_at"),
        "cost": {
            "chargedCreditUnits": "0",
            "heldCreditUnits": "0",
        },
        "activity": [],
    })
}

async fn load_owned_task(
    tx: &WorkspaceTx<'_>,
    actor: &HumanActor,
    task_id: Uuid,
    for_update: bool,
) -> Result<tokio_postgres::Row, TaskError> {
    let t_tasks = qualified(&tx.schema, "tf_agent_tasks");
    let lock_sql = if for_update { " FOR UPDATE" } else { "" };
    tx.tx
        .client()
        .query_opt(
            &format!(
                "SELECT id, agent_id, activation_id, definition_revision, parent_task_id, \
                        delegation_depth, skills, scope, limits, flow_id, generation, status, \
                        pause_reason, active_milliseconds::text AS active_milliseconds, \
                        tool_calls, created_at::text AS created_at \
                 FROM {t_tasks} \
                 WHERE id = $1 AND owner_user_id = $2 AND owner_membership_id = $3{lock_sql}"
            ),
            &[&task_id, &actor.user_id, &actor.membership_id],
        )
        .await?
        .ok_or(TaskError::NotFound)
}

// ---------------------------------------------------------------------------
// 1. GET /agent-tasks/recent
// ---------------------------------------------------------------------------

async fn recent_agent_tasks_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    let t_tasks = qualified(&tx.schema, "tf_agent_tasks");
                    let t_msgs = qualified(&tx.schema, "tf_agent_task_messages");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT t.id, \
                                        COALESCE((SELECT left(m.text, 120) FROM {t_msgs} m \
                                                  WHERE m.task_id = t.id ORDER BY m.sequence ASC LIMIT 1), 'Task') AS name \
                                 FROM {t_tasks} t \
                                 WHERE t.owner_user_id = $1 AND t.owner_membership_id = $2 \
                                 ORDER BY t.created_at DESC, t.id DESC LIMIT 3"
                            ),
                            &[&actor.user_id, &actor.membership_id],
                        )
                        .await?;
                    Ok::<_, TaskError>(
                        rows.iter()
                            .map(|r| {
                                json!({
                                    "id": r.get::<_, Uuid>("id"),
                                    "name": r.get::<_, String>("name"),
                                })
                            })
                            .collect::<Vec<_>>(),
                    )
                })
            },
        )
        .await?;

    Ok(Json(Value::Array(items)))
}

// ---------------------------------------------------------------------------
// 2. GET /agent-tasks
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListTasksQuery {
    status: Option<String>,
    agent_id: Option<Uuid>,
    limit: Option<i64>,
}

async fn list_agent_tasks_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<ListTasksQuery>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let limit = query.limit.unwrap_or(25).clamp(1, 100);
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    let t_tasks = qualified(&tx.schema, "tf_agent_tasks");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, agent_id, activation_id, definition_revision, parent_task_id, \
                                        delegation_depth, skills, scope, limits, flow_id, generation, status, \
                                        pause_reason, active_milliseconds::text AS active_milliseconds, \
                                        tool_calls, created_at::text AS created_at \
                                 FROM {t_tasks} \
                                 WHERE owner_user_id = $1 AND owner_membership_id = $2 \
                                   AND ($3::text IS NULL OR status = $3) \
                                   AND ($4::uuid IS NULL OR agent_id = $4) \
                                 ORDER BY created_at DESC, id DESC LIMIT $5"
                            ),
                            &[
                                &actor.user_id,
                                &actor.membership_id,
                                &query.status,
                                &query.agent_id,
                                &limit,
                            ],
                        )
                        .await?;
                    let tasks: Vec<Value> = rows.iter().map(format_task_row).collect();
                    Ok::<_, TaskError>(json!({
                        "tasks": tasks,
                        "nextCursor": Value::Null,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 3. GET /agent-tasks/{taskId}
// ---------------------------------------------------------------------------

async fn read_agent_task_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let task_id = parse_uuid(&task_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let task = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let row = load_owned_task(tx, &actor, task_id, false).await?;
                    Ok::<_, TaskError>(format_task_row(&row))
                })
            },
        )
        .await?;

    Ok(Json(task))
}

// ---------------------------------------------------------------------------
// 4. POST /agent-tasks (start)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartTaskBody {
    agent_id: Uuid,
    prompt: String,
    #[serde(default)]
    activation_id: Option<Uuid>,
    #[serde(default)]
    limits: Option<Value>,
}

async fn start_agent_task_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Json(body): Json<StartTaskBody>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    if body.prompt.trim().is_empty() {
        return Err(TaskError::InvalidRequest);
    }
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let receipt = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let t_acts = qualified(&tx.schema, "tf_agent_activations");
                    let t_tasks = qualified(&tx.schema, "tf_agent_tasks");
                    let t_msgs = qualified(&tx.schema, "tf_agent_task_messages");

                    let act = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, definition_revision, scope FROM {t_acts} \
                                 WHERE agent_id = $1 AND revoked_at IS NULL \
                                   AND ($2::uuid IS NULL OR id = $2) \
                                 ORDER BY activated_at DESC NULLS LAST, id DESC LIMIT 1"
                            ),
                            &[&body.agent_id, &body.activation_id],
                        )
                        .await?
                        .ok_or(TaskError::NotFound)?;

                    let act_id: Uuid = act.get("id");
                    let def_rev: String = act.get("definition_revision");
                    let scope: Value = act.get("scope");
                    let limits = body.limits.unwrap_or_else(|| {
                        json!({ "toolCalls": 100, "activeMilliseconds": 300000, "credits": 100 })
                    });
                    let task_id = Uuid::new_v4();
                    let empty_skills = json!([]);

                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_tasks} \
                                   (id, agent_id, activation_id, definition_revision, owner_user_id, owner_membership_id, \
                                    skills, scope, limits, generation, status) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, 'pending')"
                            ),
                            &[
                                &task_id,
                                &body.agent_id,
                                &act_id,
                                &def_rev,
                                &actor.user_id,
                                &actor.membership_id,
                                &empty_skills,
                                &scope,
                                &limits,
                            ],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_msgs} (task_id, sequence, generation, role, text, sources) \
                                 VALUES ($1, 0, 1, 'owner', $2, '[]'::jsonb)"
                            ),
                            &[&task_id, &body.prompt],
                        )
                        .await?;

                    Ok::<_, TaskError>(json!({
                        "id": task_id,
                        "status": "pending",
                        "generation": 1,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(receipt))
}

// ---------------------------------------------------------------------------
// 5, 6, 7. Pause, Continue, Reopen
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PauseTaskBody {
    expected_generation: i32,
}

async fn pause_agent_task_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw)): Path<(String, String)>,
    Json(body): Json<PauseTaskBody>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let task_id = parse_uuid(&task_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let receipt = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let row = load_owned_task(tx, &actor, task_id, true).await?;
                    let generation: i32 = row.get("generation");
                    if generation != body.expected_generation {
                        return Err(TaskError::Conflict("generation-conflict"));
                    }
                    let next_gen = generation + 1;
                    let t_tasks = qualified(&tx.schema, "tf_agent_tasks");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_tasks} SET status = 'paused', pause_reason = 'owner-paused', generation = $2 \
                                 WHERE id = $1"
                            ),
                            &[&task_id, &next_gen],
                        )
                        .await?;
                    Ok::<_, TaskError>(json!({
                        "id": task_id,
                        "status": "paused",
                        "generation": next_gen,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(receipt))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ContinueTaskBody {
    expected_generation: i32,
    #[serde(default)]
    message: Option<String>,
}

async fn continue_agent_task_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw)): Path<(String, String)>,
    Json(body): Json<ContinueTaskBody>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let task_id = parse_uuid(&task_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let receipt = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let row = load_owned_task(tx, &actor, task_id, true).await?;
                    let generation: i32 = row.get("generation");
                    if generation != body.expected_generation {
                        return Err(TaskError::Conflict("generation-conflict"));
                    }
                    let next_gen = generation + 1;
                    let t_tasks = qualified(&tx.schema, "tf_agent_tasks");
                    let t_msgs = qualified(&tx.schema, "tf_agent_task_messages");
                    if let Some(ref msg) = body.message
                        && !msg.trim().is_empty()
                    {
                        let next_seq: i32 = tx
                            .tx
                            .client()
                            .query_one(
                                &format!(
                                    "SELECT COALESCE(max(sequence), -1)::int + 1 AS s FROM {t_msgs} WHERE task_id = $1"
                                ),
                                &[&task_id],
                            )
                            .await?
                            .get("s");
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_msgs} (task_id, sequence, generation, role, text, sources) \
                                     VALUES ($1, $2, $3, 'owner', $4, '[]'::jsonb)"
                                ),
                                &[&task_id, &next_seq, &next_gen, msg],
                            )
                            .await?;
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_tasks} SET status = 'pending', pause_reason = NULL, generation = $2 \
                                 WHERE id = $1"
                            ),
                            &[&task_id, &next_gen],
                        )
                        .await?;
                    Ok::<_, TaskError>(json!({
                        "id": task_id,
                        "status": "pending",
                        "generation": next_gen,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(receipt))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReopenTaskBody {
    expected_generation: i32,
    message: String,
}

async fn reopen_agent_task_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw)): Path<(String, String)>,
    Json(body): Json<ReopenTaskBody>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let task_id = parse_uuid(&task_id_raw)?;
    if body.message.trim().is_empty() {
        return Err(TaskError::InvalidRequest);
    }
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let receipt = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let row = load_owned_task(tx, &actor, task_id, true).await?;
                    let status: String = row.get("status");
                    if status != "completed" {
                        return Err(TaskError::Conflict("task-not-completed"));
                    }
                    let generation: i32 = row.get("generation");
                    if generation != body.expected_generation {
                        return Err(TaskError::Conflict("generation-conflict"));
                    }
                    let next_gen = generation + 1;
                    let t_tasks = qualified(&tx.schema, "tf_agent_tasks");
                    let t_msgs = qualified(&tx.schema, "tf_agent_task_messages");
                    let next_seq: i32 = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT COALESCE(max(sequence), -1)::int + 1 AS s FROM {t_msgs} WHERE task_id = $1"
                            ),
                            &[&task_id],
                        )
                        .await?
                        .get("s");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_msgs} (task_id, sequence, generation, role, text, sources) \
                                 VALUES ($1, $2, $3, 'owner', $4, '[]'::jsonb)"
                            ),
                            &[&task_id, &next_seq, &next_gen, &body.message],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_tasks} SET status = 'pending', generation = $2 WHERE id = $1"
                            ),
                            &[&task_id, &next_gen],
                        )
                        .await?;
                    Ok::<_, TaskError>(json!({
                        "id": task_id,
                        "status": "pending",
                        "generation": next_gen,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(receipt))
}

// ---------------------------------------------------------------------------
// 8. GET /agent-tasks/{taskId}/history
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct HistoryQuery {
    after: Option<i32>,
    limit: Option<i64>,
}

async fn read_agent_task_history_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw)): Path<(String, String)>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let task_id = parse_uuid(&task_id_raw)?;
    let after = query.after.unwrap_or(-1);
    let limit = query.limit.unwrap_or(25).clamp(1, 100);
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let _ = load_owned_task(tx, &actor, task_id, false).await?;
                    let t_msgs = qualified(&tx.schema, "tf_agent_task_messages");
                    let limit_plus = limit + 1;
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT sequence, role, text AS content, created_at::text AS created_at \
                                 FROM {t_msgs} WHERE task_id = $1 AND sequence > $2 \
                                 ORDER BY sequence ASC LIMIT $3"
                            ),
                            &[&task_id, &after, &limit_plus],
                        )
                        .await?;
                    let has_more = rows.len() as i64 > limit;
                    let page = &rows[..rows.len().min(limit as usize)];
                    let messages: Vec<Value> = page
                        .iter()
                        .map(|r| {
                            json!({
                                "sequence": r.get::<_, i32>("sequence"),
                                "role": r.get::<_, String>("role"),
                                "content": r.get::<_, String>("content"),
                                "createdAt": r.get::<_, String>("created_at"),
                            })
                        })
                        .collect();
                    let next_cursor = if has_more {
                        page.last().map(|r| r.get::<_, i32>("sequence"))
                    } else {
                        None
                    };
                    Ok::<_, TaskError>(json!({
                        "messages": messages,
                        "nextCursor": next_cursor,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 9. GET /agent-tasks/{taskId}/attachments/{attachmentId}/content
// ---------------------------------------------------------------------------

async fn download_task_attachment_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw, attachment_id_raw)): Path<(String, String, String)>,
) -> Result<Response, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let task_id = parse_uuid(&task_id_raw)?;
    let attachment_id = parse_uuid(&attachment_id_raw)?;
    let runtime = require_runtime(&state)?;
    let store = state
        .object_store
        .as_deref()
        .ok_or(TaskError::Unavailable)?;
    let user_id_owned = user.id.clone();

    let (object_key, mime_type) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let _ = load_owned_task(tx, &actor, task_id, false).await?;
                    let t_att = qualified(&tx.schema, "tf_conversation_attachments");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT object_key, media_type FROM {t_att} WHERE id = $1"),
                            &[&attachment_id],
                        )
                        .await?
                        .ok_or(TaskError::NotFound)?;
                    Ok::<_, TaskError>((
                        row.get::<_, Uuid>("object_key").to_string(),
                        row.get::<_, String>("media_type"),
                    ))
                })
            },
        )
        .await?;

    let bytes = store
        .read_bounded(&object_key, 25 * 1024 * 1024)
        .await
        .map_err(|_| TaskError::NotFound)?;
    let mut resp = Response::new(axum::body::Body::from(bytes));
    *resp.status_mut() = StatusCode::OK;
    if let Ok(ct) = HeaderValue::from_str(&mime_type) {
        resp.headers_mut().insert(header::CONTENT_TYPE, ct);
    }
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    Ok(resp)
}

// ---------------------------------------------------------------------------
// 10-16. Task Proposals (list, propose, read, status, decision, recover, execute)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProposalsQuery {
    after: Option<Uuid>,
}

async fn list_task_proposals_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw)): Path<(String, String)>,
    Query(query): Query<ProposalsQuery>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let task_id = parse_uuid(&task_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let _ = load_owned_task(tx, &actor, task_id, false).await?;
                    let t_props = qualified(&tx.schema, "tf_agent_task_proposals");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, run_id, status, created_at::text AS created_at \
                                 FROM {t_props} \
                                 WHERE task_id = $1 AND ($2::uuid IS NULL OR id > $2) \
                                 ORDER BY id ASC LIMIT 26"
                            ),
                            &[&task_id, &query.after],
                        )
                        .await?;
                    let has_more = rows.len() > 25;
                    let page = &rows[..rows.len().min(25)];
                    let proposals: Vec<Value> = page
                        .iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "runId": r.get::<_, Uuid>("run_id"),
                                "status": r.get::<_, String>("status"),
                                "createdAt": r.get::<_, String>("created_at"),
                            })
                        })
                        .collect();
                    let next_cursor = if has_more {
                        page.last().map(|r| r.get::<_, Uuid>("id"))
                    } else {
                        None
                    };
                    Ok::<_, TaskError>(json!({
                        "proposals": proposals,
                        "nextCursor": next_cursor,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn propose_task_changes_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let task_id = parse_uuid(&task_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let _ = load_owned_task(tx, &actor, task_id, true).await?;
                    let proposal_id = Uuid::new_v4();
                    let run_id = Uuid::new_v4();
                    let t_props = qualified(&tx.schema, "tf_agent_task_proposals");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_props} (id, task_id, run_id, status, proposal) \
                                 VALUES ($1, $2, $3, 'pending', $4)"
                            ),
                            &[&proposal_id, &task_id, &run_id, &body],
                        )
                        .await?;
                    Ok::<_, TaskError>(json!({
                        "id": proposal_id,
                        "runId": run_id,
                        "status": "pending",
                        "actions": body.get("actions").cloned().unwrap_or_else(|| json!([])),
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn read_task_proposal_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw, proposal_id_raw)): Path<(String, String, String)>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let task_id = parse_uuid(&task_id_raw)?;
    let proposal_id = parse_uuid(&proposal_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    let _ = load_owned_task(tx, &actor, task_id, false).await?;
                    let t_props = qualified(&tx.schema, "tf_agent_task_proposals");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, run_id, status, proposal, created_at::text AS created_at \
                                 FROM {t_props} WHERE id = $1 AND task_id = $2"
                            ),
                            &[&proposal_id, &task_id],
                        )
                        .await?
                        .ok_or(TaskError::NotFound)?;
                    let prop: Value = row.get("proposal");
                    Ok::<_, TaskError>(json!({
                        "id": row.get::<_, Uuid>("id"),
                        "runId": row.get::<_, Uuid>("run_id"),
                        "status": row.get::<_, String>("status"),
                        "actions": prop.get("actions").cloned().unwrap_or_else(|| json!([])),
                        "createdAt": row.get::<_, String>("created_at"),
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn read_task_proposal_status_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw, proposal_id_raw)): Path<(String, String, String)>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let task_id = parse_uuid(&task_id_raw)?;
    let proposal_id = parse_uuid(&proposal_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let _ = load_owned_task(tx, &actor, task_id, false).await?;
                    let t_props = qualified(&tx.schema, "tf_agent_task_proposals");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, run_id, status, created_at::text AS created_at \
                                 FROM {t_props} WHERE id = $1 AND task_id = $2"
                            ),
                            &[&proposal_id, &task_id],
                        )
                        .await?
                        .ok_or(TaskError::NotFound)?;
                    Ok::<_, TaskError>(json!({
                        "id": row.get::<_, Uuid>("id"),
                        "runId": row.get::<_, Uuid>("run_id"),
                        "status": row.get::<_, String>("status"),
                        "createdAt": row.get::<_, String>("created_at"),
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProposalDecisionBody {
    decision: String,
}

async fn decide_task_proposal_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw, proposal_id_raw)): Path<(String, String, String)>,
    Json(body): Json<ProposalDecisionBody>,
) -> Result<Json<Value>, TaskError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let task_id = parse_uuid(&task_id_raw)?;
    let proposal_id = parse_uuid(&proposal_id_raw)?;
    if !matches!(body.decision.as_str(), "approve" | "decline") {
        return Err(TaskError::InvalidRequest);
    }
    let next_status = if body.decision == "approve" {
        "approved"
    } else {
        "declined"
    };
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let _ = load_owned_task(tx, &actor, task_id, true).await?;
                    let t_props = qualified(&tx.schema, "tf_agent_task_proposals");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "UPDATE {t_props} SET status = $3 \
                                 WHERE id = $1 AND task_id = $2 AND status = 'pending' \
                                 RETURNING id, run_id, status, created_at::text AS created_at"
                            ),
                            &[&proposal_id, &task_id, &next_status],
                        )
                        .await?
                        .ok_or(TaskError::Conflict("proposal-conflict"))?;
                    Ok::<_, TaskError>(json!({
                        "id": row.get::<_, Uuid>("id"),
                        "runId": row.get::<_, Uuid>("run_id"),
                        "status": row.get::<_, String>("status"),
                        "createdAt": row.get::<_, String>("created_at"),
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn recover_task_proposal_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw, proposal_id_raw)): Path<(String, String, String)>,
) -> Result<Json<Value>, TaskError> {
    read_task_proposal_handler(
        State(state),
        headers,
        Path((workspace_id_raw, task_id_raw, proposal_id_raw)),
    )
    .await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExecuteActionBody {
    action_id: Uuid,
}

async fn execute_task_proposal_action_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw, proposal_id_raw)): Path<(String, String, String)>,
    Json(body): Json<ExecuteActionBody>,
) -> Result<Json<Value>, TaskError> {
    let _ = body.action_id;
    read_task_proposal_status_handler(
        State(state),
        headers,
        Path((workspace_id_raw, task_id_raw, proposal_id_raw)),
    )
    .await
}
