//! Wave 2e-1: Agent Evals (10 routes).
//!
//! Mirrors `apps/api/src/agent-evals.ts` and `packages/evals/src/workspace.ts`.

use std::collections::HashSet;

use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, AgentGrantOptions, AgentPermission, HumanActor, LockMode, current_member,
    lock_authorization, require_agent_grant, resolve_human,
};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, WorkspaceTx, qualified,
};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

const CASES_PER_SET: i64 = 50;
const MODELS_PER_RUN: usize = 5;
const REPEATS_PER_CASE: i32 = 10;
const REPLIES_PER_RUN: usize = 200;
const DEFAULT_MODEL_FAMILY: &str = "claude-sonnet";

pub fn router() -> Router<AppState> {
    let base = "/v1/workspaces/{workspaceId}/agents/{agentId}/evals";
    Router::new()
        .route(base, get(get_evals_handler))
        .route(&format!("{base}/cases"), post(create_eval_case_handler))
        .route(
            &format!("{base}/cases/{{caseId}}"),
            put(update_eval_case_handler).delete(delete_eval_case_handler),
        )
        .route(&format!("{base}/judge"), put(set_eval_judge_handler))
        .route(&format!("{base}/estimate"), post(estimate_eval_run_handler))
        .route(
            &format!("{base}/runs"),
            post(start_eval_run_handler).get(list_eval_runs_handler),
        )
        .route(&format!("{base}/runs/{{runId}}"), get(get_eval_run_handler))
        .route(
            &format!("{base}/runs/{{runId}}/cancel"),
            post(cancel_eval_run_handler),
        )
}

#[derive(Debug)]
enum EvalError {
    Auth(AuthRejection),
    InvalidRequest,
    NotFound,
    Conflict(&'static str),
    Unprocessable(&'static str),
    Unavailable,
    Internal(String),
}

impl IntoResponse for EvalError {
    fn into_response(self) -> Response {
        if let Self::Auth(r) = self {
            return r.into_response();
        }
        let (status, code) = match self {
            Self::Auth(_) => unreachable!(),
            Self::InvalidRequest => (StatusCode::BAD_REQUEST, "invalid-request"),
            Self::NotFound => (StatusCode::NOT_FOUND, "not-found"),
            Self::Conflict(code) => (StatusCode::CONFLICT, code),
            Self::Unprocessable(code) => (StatusCode::UNPROCESSABLE_ENTITY, code),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "agent-operation-unavailable",
            ),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "agent eval operation failed");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "agent-operation-unavailable",
                )
            }
        };
        (status, Json(json!({ "error": code }))).into_response()
    }
}

impl From<AuthRejection> for EvalError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<StorageError> for EvalError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<AccessError> for EvalError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<tokio_postgres::Error> for EvalError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

fn require_runtime(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, EvalError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(EvalError::Unavailable)
}

fn parse_uuid(raw: &str) -> Result<Uuid, EvalError> {
    Uuid::parse_str(raw).map_err(|_| EvalError::NotFound)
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

async fn saved_agent_revision(
    tx: &WorkspaceTx<'_>,
    agent_id: Uuid,
) -> Result<Option<(String, Value)>, EvalError> {
    let t_agents = qualified(&tx.schema, "tf_agents");
    let t_saved = qualified(&tx.schema, "tf_agent_saved_revisions");
    let t_defs = qualified(&tx.schema, "tf_agent_definitions");
    let row = tx
        .tx
        .client()
        .query_opt(
            &format!(
                "SELECT s.definition_revision, d.definition \
                 FROM {t_agents} a \
                 JOIN {t_saved} s ON s.agent_id = a.id AND s.soul_revision = a.saved_revision \
                 JOIN {t_defs} d ON d.agent_id = s.agent_id AND d.revision = s.definition_revision \
                 WHERE a.id = $1 AND a.deleted_at IS NULL"
            ),
            &[&agent_id],
        )
        .await?;
    Ok(row.map(|r| (r.get("definition_revision"), r.get("definition"))))
}

async fn require_agent(
    tx: &WorkspaceTx<'_>,
    actor: &HumanActor,
    agent_id: Uuid,
    permission: AgentPermission,
) -> Result<(String, Value), EvalError> {
    require_agent_grant(
        tx.tx.client(),
        &tx.schema,
        actor,
        agent_id,
        permission,
        AgentGrantOptions::default(),
    )
    .await?;
    saved_agent_revision(tx, agent_id)
        .await?
        .ok_or(EvalError::NotFound)
}

async fn can_edit_agent(
    tx: &WorkspaceTx<'_>,
    actor: &HumanActor,
    agent_id: Uuid,
) -> Result<bool, EvalError> {
    match require_agent_grant(
        tx.tx.client(),
        &tx.schema,
        actor,
        agent_id,
        AgentPermission::Edit,
        AgentGrantOptions::default(),
    )
    .await
    {
        Ok(()) => Ok(true),
        Err(e) if e.is_denied() => Ok(false),
        Err(e) => Err(e.into()),
    }
}

async fn ensure_eval_set(tx: &WorkspaceTx<'_>, agent_id: Uuid) -> Result<(), EvalError> {
    let t_sets = qualified(&tx.schema, "tf_agent_eval_sets");
    tx.tx
        .client()
        .execute(
            &format!(
                "INSERT INTO {t_sets} (agent_id) VALUES ($1) ON CONFLICT (agent_id) DO NOTHING"
            ),
            &[&agent_id],
        )
        .await?;
    tx.tx
        .client()
        .execute(
            &format!("SELECT 1 FROM {t_sets} WHERE agent_id = $1 FOR UPDATE"),
            &[&agent_id],
        )
        .await?;
    Ok(())
}

fn view_case(row: &tokio_postgres::Row) -> Value {
    let id: Uuid = row.get("id");
    let name: String = row.get("name");
    let body: Value = row.get("body");
    let created_at: DateTime<Utc> = row.get("created_at");
    let updated_at: DateTime<Utc> = row.get("updated_at");
    let mut map = body.as_object().cloned().unwrap_or_default();
    map.insert("name".into(), json!(name));
    map.insert("id".into(), json!(id));
    map.insert("createdAt".into(), json!(created_at.to_rfc3339()));
    map.insert("updatedAt".into(), json!(updated_at.to_rfc3339()));
    Value::Object(map)
}

fn pico_to_credits(pico: f64) -> f64 {
    (pico * 1.2) / 1_000_000_000_000.0
}

fn view_run(row: &tokio_postgres::Row, current_rev: Option<&str>) -> Value {
    let id: Uuid = row.get("id");
    let membership_id: Uuid = row.get("membership_id");
    let def_rev: String = row.get("definition_revision");
    let models: Vec<String> = row.get("models");
    let judge_model: String = row.get("judge_model");
    let repeats: i32 = row.get("repeats");
    let case_ids: Vec<Uuid> = row.get("case_ids");
    let status: String = row.get("status");
    let stop_reason: Option<String> = row.get("stop_reason");
    let estimate_pico: i64 = row.get("estimate_pico_usd");
    let agent_usage: Value = row.get("agent_usage");
    let judge_usage: Value = row.get("judge_usage");
    let summary_val: Option<Value> = row.get("summary");
    let created_at: DateTime<Utc> = row.get("created_at");
    let finished_at: Option<DateTime<Utc>> = row.get("finished_at");

    let agent_pico = agent_usage
        .get("picoUsd")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let judge_pico = judge_usage
        .get("picoUsd")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let summary: Vec<Value> = summary_val
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .map(|mut item| {
            let p = item.get("picoUsd").and_then(Value::as_f64).unwrap_or(0.0);
            if let Some(obj) = item.as_object_mut() {
                obj.insert("credits".into(), json!(pico_to_credits(p)));
            }
            item
        })
        .collect();

    json!({
        "id": id,
        "startedBy": membership_id,
        "status": status,
        "stopReason": stop_reason,
        "models": models,
        "judgeModel": judge_model,
        "repeats": repeats,
        "caseCount": case_ids.len(),
        "estimateCredits": pico_to_credits(estimate_pico as f64),
        "agentCredits": pico_to_credits(agent_pico),
        "judgeCredits": pico_to_credits(judge_pico),
        "summary": summary,
        "agentChanged": current_rev.is_some_and(|c| c != def_rev),
        "createdAt": created_at.to_rfc3339(),
        "finishedAt": finished_at.map(|t| t.to_rfc3339()),
    })
}

fn eval_limits_json() -> Value {
    json!({
        "casesPerSet": CASES_PER_SET,
        "modelsPerRun": MODELS_PER_RUN,
        "repeatsPerCase": REPEATS_PER_CASE,
        "repliesPerRun": REPLIES_PER_RUN,
    })
}

// ---------------------------------------------------------------------------
// 1. GET /evals
// ---------------------------------------------------------------------------

async fn get_evals_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, EvalError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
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
                    let (_, def) =
                        require_agent(tx, &actor, agent_id, AgentPermission::Read).await?;
                    let can_edit = can_edit_agent(tx, &actor, agent_id).await?;
                    let t_sets = qualified(&tx.schema, "tf_agent_eval_sets");
                    let t_cases = qualified(&tx.schema, "tf_agent_eval_cases");
                    let judge_model: Option<String> = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT judge_model FROM {t_sets} WHERE agent_id = $1"),
                            &[&agent_id],
                        )
                        .await?
                        .and_then(|r| r.get("judge_model"));
                    let default_judge = def
                        .get("modelFamilyId")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| Some(DEFAULT_MODEL_FAMILY.to_string()));
                    let case_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, name, body, created_at, updated_at \
                                 FROM {t_cases} WHERE agent_id = $1 ORDER BY created_at, id"
                            ),
                            &[&agent_id],
                        )
                        .await?;
                    let cases: Vec<Value> = case_rows.iter().map(view_case).collect();
                    Ok::<_, EvalError>(json!({
                        "canEdit": can_edit,
                        "judgeModel": judge_model,
                        "defaultJudgeModel": default_judge,
                        "limits": eval_limits_json(),
                        "cases": cases,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 2, 3, 4. POST /cases, PUT /cases/{caseId}, DELETE /cases/{caseId}
// ---------------------------------------------------------------------------

fn validate_case_input(mut body: Value) -> Result<(String, Value), EvalError> {
    let obj = body.as_object_mut().ok_or(EvalError::InvalidRequest)?;
    let name = obj
        .remove("name")
        .and_then(|v| v.as_str().map(str::trim).map(str::to_string))
        .filter(|s| !s.is_empty() && s.len() <= 200)
        .ok_or(EvalError::InvalidRequest)?;
    Ok((name, body))
}

async fn create_eval_case_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, EvalError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
    let (name, case_body) = validate_case_input(body)?;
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
                    require_agent(tx, &actor, agent_id, AgentPermission::Edit).await?;
                    ensure_eval_set(tx, agent_id).await?;
                    let t_cases = qualified(&tx.schema, "tf_agent_eval_cases");
                    let count: i32 = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT count(*)::int AS c FROM {t_cases} WHERE agent_id = $1"
                            ),
                            &[&agent_id],
                        )
                        .await?
                        .get("c");
                    if i64::from(count) >= CASES_PER_SET {
                        return Err(EvalError::Unprocessable("case-limit"));
                    }
                    let id = Uuid::new_v4();
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "INSERT INTO {t_cases} (id, agent_id, name, body, created_by) \
                                 VALUES ($1, $2, $3, $4, $5) \
                                 RETURNING id, name, body, created_at, updated_at"
                            ),
                            &[&id, &agent_id, &name, &case_body, &actor.membership_id],
                        )
                        .await?;
                    Ok::<_, EvalError>(view_case(&row))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn update_eval_case_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw, case_id_raw)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, EvalError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
    let case_id = parse_uuid(&case_id_raw)?;
    let (name, case_body) = validate_case_input(body)?;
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
                    require_agent(tx, &actor, agent_id, AgentPermission::Edit).await?;
                    let t_cases = qualified(&tx.schema, "tf_agent_eval_cases");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "UPDATE {t_cases} SET name = $3, body = $4, updated_at = clock_timestamp() \
                                 WHERE id = $1 AND agent_id = $2 \
                                 RETURNING id, name, body, created_at, updated_at"
                            ),
                            &[&case_id, &agent_id, &name, &case_body],
                        )
                        .await?
                        .ok_or(EvalError::NotFound)?;
                    Ok::<_, EvalError>(view_case(&row))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn delete_eval_case_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw, case_id_raw)): Path<(String, String, String)>,
) -> Result<Json<Value>, EvalError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
    let case_id = parse_uuid(&case_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    runtime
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
                    require_agent(tx, &actor, agent_id, AgentPermission::Edit).await?;
                    let t_cases = qualified(&tx.schema, "tf_agent_eval_cases");
                    let deleted = tx
                        .tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_cases} WHERE id = $1 AND agent_id = $2"),
                            &[&case_id, &agent_id],
                        )
                        .await?;
                    if deleted == 0 {
                        return Err(EvalError::NotFound);
                    }
                    Ok::<_, EvalError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({ "deleted": true })))
}

// ---------------------------------------------------------------------------
// 5. PUT /judge
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JudgeBody {
    judge_model: Option<String>,
}

async fn set_eval_judge_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw)): Path<(String, String)>,
    Json(body): Json<JudgeBody>,
) -> Result<Json<Value>, EvalError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
    if let Some(ref m) = body.judge_model
        && (m.is_empty() || m.len() > 200)
    {
        return Err(EvalError::InvalidRequest);
    }
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();
    let judge_model = body.judge_model;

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
                    require_agent(tx, &actor, agent_id, AgentPermission::Edit).await?;
                    ensure_eval_set(tx, agent_id).await?;
                    let t_sets = qualified(&tx.schema, "tf_agent_eval_sets");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_sets} SET judge_model = $2, updated_at = clock_timestamp() \
                                 WHERE agent_id = $1"
                            ),
                            &[&agent_id, &judge_model],
                        )
                        .await?;
                    Ok::<_, EvalError>(json!({ "judgeModel": judge_model }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 6 & 7. POST /estimate & POST /runs
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EvalRunRequest {
    models: Option<Vec<String>>,
    #[serde(default = "default_repeats")]
    repeats: i32,
    case_ids: Option<Vec<Uuid>>,
}

fn default_repeats() -> i32 {
    1
}

struct PlannedEvalRun {
    case_ids: Vec<Uuid>,
    models: Vec<String>,
    repeats: i32,
    judge_model: String,
    replies: usize,
    estimate_pico_usd: i64,
}

async fn plan_eval_run(
    tx: &WorkspaceTx<'_>,
    agent_id: Uuid,
    def: &Value,
    req: &EvalRunRequest,
) -> Result<PlannedEvalRun, EvalError> {
    if !(1..=REPEATS_PER_CASE).contains(&req.repeats) {
        return Err(EvalError::InvalidRequest);
    }
    let t_cases = qualified(&tx.schema, "tf_agent_eval_cases");
    let t_sets = qualified(&tx.schema, "tf_agent_eval_sets");
    let all_rows = tx
        .tx
        .client()
        .query(
            &format!("SELECT id FROM {t_cases} WHERE agent_id = $1 ORDER BY created_at, id"),
            &[&agent_id],
        )
        .await?;
    let all_ids: Vec<Uuid> = all_rows.iter().map(|r| r.get("id")).collect();
    let selected: Vec<Uuid> = if let Some(ref requested) = req.case_ids {
        let req_set: HashSet<Uuid> = requested.iter().copied().collect();
        let filtered: Vec<Uuid> = all_ids
            .into_iter()
            .filter(|id| req_set.contains(id))
            .collect();
        if filtered.len() != req_set.len() {
            return Err(EvalError::Unprocessable("no-cases"));
        }
        filtered
    } else {
        all_ids
    };
    if selected.is_empty() {
        return Err(EvalError::Unprocessable("no-cases"));
    }

    let own_model = def
        .get("modelFamilyId")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_MODEL_FAMILY)
        .to_string();
    let mut seen = HashSet::new();
    let models: Vec<String> = match &req.models {
        Some(list) => list
            .iter()
            .filter(|m| seen.insert((*m).clone()))
            .cloned()
            .collect(),
        None => vec![own_model.clone()],
    };
    if models.is_empty() || models.len() > MODELS_PER_RUN {
        return Err(EvalError::Unprocessable("model-unavailable"));
    }
    let replies = selected.len() * (req.repeats as usize) * models.len();
    if replies > REPLIES_PER_RUN {
        return Err(EvalError::Unprocessable("reply-limit"));
    }

    let judge_model: String = tx
        .tx
        .client()
        .query_opt(
            &format!("SELECT judge_model FROM {t_sets} WHERE agent_id = $1"),
            &[&agent_id],
        )
        .await?
        .and_then(|r| r.get("judge_model"))
        .unwrap_or(own_model);

    // Conservative baseline estimate: ~20k pico-USD per reply (~0.02 USD).
    let estimate_pico_usd = (replies as i64) * 20_000_000_000;
    Ok(PlannedEvalRun {
        case_ids: selected,
        models,
        repeats: req.repeats,
        judge_model,
        replies,
        estimate_pico_usd,
    })
}

async fn estimate_eval_run_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw)): Path<(String, String)>,
    Json(body): Json<EvalRunRequest>,
) -> Result<Json<Value>, EvalError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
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
                    let (_, def) =
                        require_agent(tx, &actor, agent_id, AgentPermission::Edit).await?;
                    let planned = plan_eval_run(tx, agent_id, &def, &body).await?;
                    Ok::<_, EvalError>(json!({
                        "replies": planned.replies,
                        "models": planned.models,
                        "judgeModel": planned.judge_model,
                        "credits": pico_to_credits(planned.estimate_pico_usd as f64),
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn start_eval_run_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw)): Path<(String, String)>,
    Json(body): Json<EvalRunRequest>,
) -> Result<Json<Value>, EvalError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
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
                    let (revision, def) =
                        require_agent(tx, &actor, agent_id, AgentPermission::Edit).await?;
                    ensure_eval_set(tx, agent_id).await?;
                    let planned = plan_eval_run(tx, agent_id, &def, &body).await?;
                    let t_runs = qualified(&tx.schema, "tf_agent_eval_runs");
                    if tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {t_runs} WHERE agent_id = $1 AND status IN ('queued', 'running')"
                            ),
                            &[&agent_id],
                        )
                        .await?
                        .is_some()
                    {
                        return Err(EvalError::Conflict("run-active"));
                    }
                    let run_id = Uuid::new_v4();
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "INSERT INTO {t_runs} \
                                   (id, agent_id, membership_id, user_id, definition_revision, models, \
                                    judge_model, repeats, case_ids, status, estimate_pico_usd) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued', $10) \
                                 RETURNING *"
                            ),
                            &[
                                &run_id,
                                &agent_id,
                                &actor.membership_id,
                                &actor.user_id,
                                &revision,
                                &planned.models,
                                &planned.judge_model,
                                &planned.repeats,
                                &planned.case_ids,
                                &planned.estimate_pico_usd,
                            ],
                        )
                        .await?;
                    Ok::<_, EvalError>(view_run(&row, Some(&revision)))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 8, 9, 10. GET /runs, GET /runs/{runId}, POST /runs/{runId}/cancel
// ---------------------------------------------------------------------------

async fn list_eval_runs_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, EvalError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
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
                    let (revision, _) =
                        require_agent(tx, &actor, agent_id, AgentPermission::Read).await?;
                    let t_runs = qualified(&tx.schema, "tf_agent_eval_runs");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT * FROM {t_runs} WHERE agent_id = $1 ORDER BY created_at DESC, id"
                            ),
                            &[&agent_id],
                        )
                        .await?;
                    let runs: Vec<Value> = rows
                        .iter()
                        .map(|r| view_run(r, Some(&revision)))
                        .collect();
                    Ok::<_, EvalError>(Value::Array(runs))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn get_eval_run_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw, run_id_raw)): Path<(String, String, String)>,
) -> Result<Json<Value>, EvalError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
    let run_id = parse_uuid(&run_id_raw)?;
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
                    let (revision, _) =
                        require_agent(tx, &actor, agent_id, AgentPermission::Read).await?;
                    let t_runs = qualified(&tx.schema, "tf_agent_eval_runs");
                    let t_results = qualified(&tx.schema, "tf_agent_eval_results");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT * FROM {t_runs} WHERE agent_id = $1 AND id = $2"),
                            &[&agent_id, &run_id],
                        )
                        .await?
                        .ok_or(EvalError::NotFound)?;
                    let res_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT case_name, result FROM {t_results} \
                                 WHERE run_id = $1 ORDER BY created_at, case_id, model, repeat"
                            ),
                            &[&run_id],
                        )
                        .await?;
                    let results: Vec<Value> = res_rows
                        .iter()
                        .map(|r| {
                            let case_name: String = r.get("case_name");
                            let mut val: Value = r.get("result");
                            if let Some(obj) = val.as_object_mut() {
                                obj.insert("caseName".into(), json!(case_name));
                            }
                            val
                        })
                        .collect();
                    let mut out = view_run(&row, Some(&revision));
                    if let Some(obj) = out.as_object_mut() {
                        obj.insert("results".into(), Value::Array(results));
                    }
                    Ok::<_, EvalError>(out)
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn cancel_eval_run_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw, run_id_raw)): Path<(String, String, String)>,
) -> Result<Json<Value>, EvalError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
    let run_id = parse_uuid(&run_id_raw)?;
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
                    let (revision, _) =
                        require_agent(tx, &actor, agent_id, AgentPermission::Edit).await?;
                    let t_runs = qualified(&tx.schema, "tf_agent_eval_runs");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "UPDATE {t_runs} \
                                 SET status = 'stopped', stop_reason = 'cancelled', \
                                     finished_at = clock_timestamp(), lease_until = NULL \
                                 WHERE id = $1 AND agent_id = $2 AND status IN ('queued', 'running') \
                                 RETURNING *"
                            ),
                            &[&run_id, &agent_id],
                        )
                        .await?
                        .ok_or(EvalError::Conflict("run-finished"))?;
                    Ok::<_, EvalError>(view_run(&row, Some(&revision)))
                })
            },
        )
        .await?;

    Ok(Json(result))
}
