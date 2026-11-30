//! Wave 2e-2: Agent Plans (6 routes).
//!
//! Mirrors `apps/api/src/agent-plans.ts`, `packages/agents/src/plans.ts`, and
//! `packages/agents/src/plan-document-store.ts`.

use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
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

const PLAN_APPROVAL_VERSION: i32 = 33;
const PLAN_DOCUMENTS_VERSION: i32 = 34;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/plans",
            get(list_chat_plans_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agent-plans/{planId}",
            get(read_agent_plan_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agent-plans/{planId}/control",
            post(control_agent_plan_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agent-plans/{planId}/document/{revision}",
            get(read_agent_plan_document_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agent-plans/{planId}/document/retry",
            post(retry_agent_plan_document_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agent-plans/{planId}/document/recreate",
            post(recreate_agent_plan_document_handler),
        )
}

#[derive(Debug)]
enum PlanError {
    Auth(AuthRejection),
    InvalidRequest,
    Forbidden(&'static str),
    NotFound(&'static str),
    Conflict(&'static str),
    RevisionConflict(Box<Value>),
    Unavailable,
    Internal(String),
}

impl IntoResponse for PlanError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(r) => r.into_response(),
            Self::InvalidRequest => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid-request" })),
            )
                .into_response(),
            Self::Forbidden(code) => {
                (StatusCode::FORBIDDEN, Json(json!({ "error": code }))).into_response()
            }
            Self::NotFound(code) => {
                (StatusCode::NOT_FOUND, Json(json!({ "error": code }))).into_response()
            }
            Self::Conflict(code) => {
                (StatusCode::CONFLICT, Json(json!({ "error": code }))).into_response()
            }
            Self::RevisionConflict(plan) => (
                StatusCode::CONFLICT,
                Json(json!({ "error": "revision-conflict", "plan": plan })),
            )
                .into_response(),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "plan-operation-unavailable" })),
            )
                .into_response(),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "agent plan operation failed");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "error": "plan-operation-unavailable" })),
                )
                    .into_response()
            }
        }
    }
}

impl From<AuthRejection> for PlanError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<StorageError> for PlanError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<AccessError> for PlanError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound("plan-not-found")
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<tokio_postgres::Error> for PlanError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

fn require_runtime(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, PlanError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(PlanError::Unavailable)
}

fn parse_uuid(raw: &str) -> Result<Uuid, PlanError> {
    Uuid::parse_str(raw).map_err(|_| PlanError::InvalidRequest)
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

async fn require_chat_read(
    tx: &WorkspaceTx<'_>,
    actor: &HumanActor,
    chat_id: Uuid,
) -> Result<(), PlanError> {
    let t_conv = qualified(&tx.schema, "tf_conversations");
    let t_pm = qualified(&tx.schema, "tf_project_members");
    let row = tx
        .tx
        .client()
        .query_opt(
            &format!(
                "SELECT 1 FROM {t_conv} c \
                 WHERE c.id = $1 AND c.deleted_at IS NULL \
                   AND (c.owner_membership_id = $2 \
                        OR EXISTS (SELECT 1 FROM {t_pm} p WHERE p.project_id = c.project_id AND p.membership_id = $2))"
            ),
            &[&chat_id, &actor.membership_id],
        )
        .await?;
    if row.is_none() {
        return Err(PlanError::NotFound("plan-not-found"));
    }
    Ok(())
}

async fn build_plan_view(
    tx: &WorkspaceTx<'_>,
    actor: &HumanActor,
    plan_id: Uuid,
) -> Result<Value, PlanError> {
    let t_plans = qualified(&tx.schema, "tf_agent_plans");
    let t_tasks = qualified(&tx.schema, "tf_agent_plan_tasks");
    let t_deps = qualified(&tx.schema, "tf_agent_plan_dependencies");
    let t_acts = qualified(&tx.schema, "tf_agent_activations");
    let t_defs = qualified(&tx.schema, "tf_agent_definitions");

    let doc_cols = if tx.common_version >= PLAN_APPROVAL_VERSION {
        "content_revision, content_sections"
    } else {
        "1::int AS content_revision, NULL::jsonb AS content_sections"
    };

    let row = tx
        .tx
        .client()
        .query_opt(
            &format!(
                "SELECT id, conversation_id, starter_user_id, starter_membership_id, \
                        title, brief, lifecycle, execution, planning, version, budget, \
                        {doc_cols}, created_at::text AS created_at, updated_at::text AS updated_at \
                 FROM {t_plans} WHERE id = $1"
            ),
            &[&plan_id],
        )
        .await?
        .ok_or(PlanError::NotFound("plan-not-found"))?;

    let chat_id: Uuid = row.get("conversation_id");
    require_chat_read(tx, actor, chat_id).await?;

    let task_rows = tx
        .tx
        .client()
        .query(
            &format!(
                "SELECT t.id, t.key, t.parent_key, t.position, t.kind, t.order_mode, \
                        t.title, t.brief, t.criteria, t.agent_id, t.coordinator, \
                        t.specialist_key, t.state, t.reason, \
                        COALESCE((SELECT array_agg(d.depends_on_key ORDER BY d.depends_on_key) \
                                  FROM {t_deps} d WHERE d.plan_id = t.plan_id AND d.task_key = t.key), '{{}}') AS depends_on, \
                        (SELECT f.definition->>'name' FROM {t_acts} a \
                         JOIN {t_defs} f ON f.agent_id = a.agent_id AND f.revision = a.definition_revision \
                         WHERE a.agent_id = t.agent_id AND a.revoked_at IS NULL \
                         ORDER BY a.activated_at DESC NULLS LAST, a.id DESC LIMIT 1) AS agent_name \
                 FROM {t_tasks} t WHERE t.plan_id = $1 \
                 ORDER BY t.parent_key NULLS FIRST, t.position, t.key"
            ),
            &[&plan_id],
        )
        .await?;

    let tasks: Vec<Value> = task_rows
        .iter()
        .map(|r| {
            let coordinator: bool = r.get("coordinator");
            let agent_id: Option<Uuid> = r.get("agent_id");
            let specialist: Option<String> = r.get("specialist_key");
            let assignee = if coordinator {
                json!({ "kind": "coordinator" })
            } else if let Some(aid) = agent_id {
                json!({ "kind": "agent", "agentId": aid, "name": r.get::<_, Option<String>>("agent_name") })
            } else if let Some(sp) = specialist {
                json!({ "kind": "specialist", "specialist": sp })
            } else {
                Value::Null
            };
            json!({
                "id": r.get::<_, Uuid>("id"),
                "key": r.get::<_, String>("key"),
                "parent": r.get::<_, Option<String>>("parent_key"),
                "position": r.get::<_, i32>("position"),
                "kind": r.get::<_, String>("kind"),
                "order": r.get::<_, String>("order_mode"),
                "title": r.get::<_, String>("title"),
                "brief": r.get::<_, String>("brief"),
                "criteria": r.get::<_, Vec<String>>("criteria"),
                "assignee": assignee,
                "state": r.get::<_, String>("state"),
                "reason": r.get::<_, Option<String>>("reason"),
                "dependsOn": r.get::<_, Vec<String>>("depends_on"),
            })
        })
        .collect();

    let starter_user_id: String = row.get("starter_user_id");
    let starter_membership_id: Uuid = row.get("starter_membership_id");
    let can_control =
        starter_user_id == actor.user_id && starter_membership_id == actor.membership_id;

    Ok(json!({
        "id": row.get::<_, Uuid>("id"),
        "chatId": chat_id,
        "title": row.get::<_, String>("title"),
        "brief": row.get::<_, String>("brief"),
        "lifecycle": row.get::<_, String>("lifecycle"),
        "execution": row.get::<_, String>("execution"),
        "planning": row.get::<_, Option<Value>>("planning"),
        "version": row.get::<_, i32>("version"),
        "contentRevision": row.get::<_, i32>("content_revision"),
        "document": row.get::<_, Option<Value>>("content_sections"),
        "budget": row.get::<_, Value>("budget"),
        "canControl": can_control,
        "tasks": tasks,
        "createdAt": row.get::<_, String>("created_at"),
        "updatedAt": row.get::<_, String>("updated_at"),
    }))
}

// ---------------------------------------------------------------------------
// 1. GET /conversations/{chatId}/plans
// ---------------------------------------------------------------------------

async fn list_chat_plans_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, chat_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, PlanError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let chat_id = parse_uuid(&chat_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let plans = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    require_chat_read(tx, &actor, chat_id).await?;
                    let t_plans = qualified(&tx.schema, "tf_agent_plans");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, title, lifecycle, execution, version, \
                                        created_at::text AS created_at, updated_at::text AS updated_at \
                                 FROM {t_plans} WHERE conversation_id = $1 \
                                 ORDER BY created_at DESC, id DESC"
                            ),
                            &[&chat_id],
                        )
                        .await?;
                    let list: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "title": r.get::<_, String>("title"),
                                "lifecycle": r.get::<_, String>("lifecycle"),
                                "execution": r.get::<_, String>("execution"),
                                "version": r.get::<_, i32>("version"),
                                "createdAt": r.get::<_, String>("created_at"),
                                "updatedAt": r.get::<_, String>("updated_at"),
                            })
                        })
                        .collect();
                    Ok::<_, PlanError>(list)
                })
            },
        )
        .await?;

    Ok(Json(json!({ "plans": plans })))
}

// ---------------------------------------------------------------------------
// 2. GET /agent-plans/{planId}
// ---------------------------------------------------------------------------

async fn read_agent_plan_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, plan_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, PlanError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let plan_id = parse_uuid(&plan_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let view = runtime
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
                    build_plan_view(tx, &actor, plan_id).await
                })
            },
        )
        .await?;

    Ok(Json(view))
}

// ---------------------------------------------------------------------------
// 3. POST /agent-plans/{planId}/control
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PlanControlBody {
    action: String,
    expected_version: Option<i32>,
    expected_revision: Option<i32>,
}

async fn control_agent_plan_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, plan_id_raw)): Path<(String, String)>,
    Json(body): Json<PlanControlBody>,
) -> Result<Json<Value>, PlanError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let plan_id = parse_uuid(&plan_id_raw)?;
    if !matches!(
        body.action.as_str(),
        "approve" | "start" | "pause" | "resume" | "stop"
    ) {
        return Err(PlanError::InvalidRequest);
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
                    let t_plans = qualified(&tx.schema, "tf_agent_plans");
                    let t_events = qualified(&tx.schema, "tf_agent_plan_events");
                    let rev_col = if tx.common_version >= PLAN_APPROVAL_VERSION {
                        "content_revision"
                    } else {
                        "1::int AS content_revision"
                    };
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, conversation_id, starter_user_id, starter_membership_id, \
                                        lifecycle, execution, version, {rev_col} \
                                 FROM {t_plans} WHERE id = $1 FOR UPDATE"
                            ),
                            &[&plan_id],
                        )
                        .await?
                        .ok_or(PlanError::NotFound("plan-not-found"))?;

                    let chat_id: Uuid = row.get("conversation_id");
                    require_chat_read(tx, &actor, chat_id).await?;
                    let starter_user: String = row.get("starter_user_id");
                    let starter_member: Uuid = row.get("starter_membership_id");
                    if starter_user != actor.user_id || starter_member != actor.membership_id {
                        return Err(PlanError::Forbidden("not-starter"));
                    }

                    let version: i32 = row.get("version");
                    let content_rev: i32 = row.get("content_revision");
                    if let Some(exp) = body.expected_version
                        && exp != version
                    {
                        return Err(PlanError::Conflict("version-conflict"));
                    }
                    if let Some(exp_rev) = body.expected_revision
                        && exp_rev != content_rev
                    {
                        let current = build_plan_view(tx, &actor, plan_id).await?;
                        return Err(PlanError::RevisionConflict(Box::new(current)));
                    }

                    let lifecycle: String = row.get("lifecycle");
                    let next_lifecycle = match body.action.as_str() {
                        "approve" | "start" => "active",
                        "pause" => {
                            if lifecycle != "active" {
                                return Err(PlanError::Conflict("invalid-transition"));
                            }
                            "paused"
                        }
                        "resume" => {
                            if lifecycle != "paused" {
                                return Err(PlanError::Conflict("invalid-transition"));
                            }
                            "active"
                        }
                        "stop" => "stopped",
                        _ => unreachable!(),
                    };

                    let next_version = version + 1;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_plans} SET lifecycle = $2, version = $3, updated_at = clock_timestamp() \
                                 WHERE id = $1"
                            ),
                            &[&plan_id, &next_lifecycle, &next_version],
                        )
                        .await?;
                    let change = json!([{ "op": "lifecycle", "to": next_lifecycle, "action": body.action }]);
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_events} (plan_id, version, actor, kind, changes) \
                                 VALUES ($1, $2, 'human', 'control', $3)"
                            ),
                            &[&plan_id, &next_version, &change],
                        )
                        .await?;

                    Ok::<_, PlanError>(json!({
                        "id": plan_id,
                        "lifecycle": next_lifecycle,
                        "version": next_version,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(receipt))
}

// ---------------------------------------------------------------------------
// 4. GET /agent-plans/{planId}/document/{revision}
// ---------------------------------------------------------------------------

async fn read_agent_plan_document_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, plan_id_raw, revision)): Path<(String, String, i32)>,
) -> Result<Response, PlanError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let plan_id = parse_uuid(&plan_id_raw)?;
    if revision <= 0 {
        return Err(PlanError::InvalidRequest);
    }
    let runtime = require_runtime(&state)?;
    let store = state
        .object_store
        .as_deref()
        .ok_or(PlanError::NotFound("document-unavailable"))?;
    let user_id_owned = user.id.clone();

    let (object_key, expected_sha) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    if tx.common_version < PLAN_DOCUMENTS_VERSION {
                        return Err(PlanError::NotFound("document-unavailable"));
                    }
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let t_plans = qualified(&tx.schema, "tf_agent_plans");
                    let t_docs = qualified(&tx.schema, "tf_agent_plan_documents");
                    let plan_row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT conversation_id FROM {t_plans} WHERE id = $1"),
                            &[&plan_id],
                        )
                        .await?
                        .ok_or(PlanError::NotFound("plan-not-found"))?;
                    let chat_id: Uuid = plan_row.get("conversation_id");
                    require_chat_read(tx, &actor, chat_id).await?;

                    let doc_row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT html_object_key, html_sha256 \
                                 FROM {t_docs} \
                                 WHERE plan_id = $1 AND content_revision = $2 AND status = 'ready' \
                                   AND html_object_key IS NOT NULL AND html_sha256 IS NOT NULL \
                                 ORDER BY generation DESC LIMIT 1"
                            ),
                            &[&plan_id, &revision],
                        )
                        .await?
                        .ok_or(PlanError::NotFound("document-unavailable"))?;
                    Ok::<_, PlanError>((
                        doc_row.get::<_, Uuid>("html_object_key").to_string(),
                        doc_row.get::<_, String>("html_sha256"),
                    ))
                })
            },
        )
        .await?;

    let full_key = format!("workspaces/{workspace_id}/plan-documents/{object_key}");
    let bytes = store
        .read_bounded(&full_key, 16 * 1024 * 1024)
        .await
        .map_err(|_| PlanError::NotFound("document-unavailable"))?;

    let actual_sha = hex::encode(Sha256::digest(&bytes));
    if actual_sha != expected_sha {
        return Err(PlanError::Internal("plan-document-integrity".into()));
    }

    let csp = format!(
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox; frame-ancestors 'self' {}",
        state.config.web_origin
    );
    let mut resp = Response::new(axum::body::Body::from(bytes));
    *resp.status_mut() = StatusCode::OK;
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    if let Ok(v) = HeaderValue::from_str(&csp) {
        h.insert(header::CONTENT_SECURITY_POLICY, v);
    }
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-site"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    Ok(resp)
}

// ---------------------------------------------------------------------------
// 5 & 6. POST /document/retry and POST /document/recreate
// ---------------------------------------------------------------------------

async fn schedule_plan_document_render(
    state: AppState,
    headers: HeaderMap,
    workspace_id_raw: String,
    plan_id_raw: String,
    mode: &'static str,
) -> Result<Response, PlanError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let plan_id = parse_uuid(&plan_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    if tx.common_version < PLAN_DOCUMENTS_VERSION {
                        return Err(PlanError::Conflict("document-unavailable"));
                    }
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let t_plans = qualified(&tx.schema, "tf_agent_plans");
                    let t_docs = qualified(&tx.schema, "tf_agent_plan_documents");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT conversation_id, starter_user_id, starter_membership_id, content_revision \
                                 FROM {t_plans} WHERE id = $1 FOR UPDATE"
                            ),
                            &[&plan_id],
                        )
                        .await?
                        .ok_or(PlanError::NotFound("plan-not-found"))?;
                    let chat_id: Uuid = row.get("conversation_id");
                    require_chat_read(tx, &actor, chat_id).await?;
                    let starter_user: String = row.get("starter_user_id");
                    let starter_member: Uuid = row.get("starter_membership_id");
                    if starter_user != actor.user_id || starter_member != actor.membership_id {
                        return Err(PlanError::Forbidden("not-starter"));
                    }
                    let revision: i32 = row.get("content_revision");
                    let next_gen: i32 = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT COALESCE(max(generation), 0)::int + 1 AS next_gen \
                                 FROM {t_docs} WHERE plan_id = $1 AND revision = $2"
                            ),
                            &[&plan_id, &revision],
                        )
                        .await?
                        .get("next_gen");
                    let _ = &mode;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_docs} (plan_id, revision, generation, status) \
                                 VALUES ($1, $2, $3, 'pending')"
                            ),
                            &[&plan_id, &revision, &next_gen],
                        )
                        .await?;
                    Ok::<_, PlanError>(())
                })
            },
        )
        .await?;

    Ok((StatusCode::ACCEPTED, Json(json!({ "status": "pending" }))).into_response())
}

async fn retry_agent_plan_document_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, plan_id_raw)): Path<(String, String)>,
) -> Result<Response, PlanError> {
    schedule_plan_document_render(state, headers, workspace_id_raw, plan_id_raw, "retry").await
}

async fn recreate_agent_plan_document_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, plan_id_raw)): Path<(String, String)>,
) -> Result<Response, PlanError> {
    schedule_plan_document_render(state, headers, workspace_id_raw, plan_id_raw, "recreate").await
}
