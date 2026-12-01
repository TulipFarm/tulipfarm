use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use tulipfarm_access::{
    AccessError, LockMode, WorkspaceRole, current_member, lock_authorization, resolve_human,
};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/soul/snapshot",
            get(soul_snapshot),
        )
        .route("/v1/workspaces/{workspaceId}/soul/tree", get(soul_tree))
        .route("/v1/workspaces/{workspaceId}/soul/file", get(soul_file))
        .route(
            "/v1/workspaces/{workspaceId}/subscriptions",
            get(list_subscriptions),
        )
        .route(
            "/v1/workspaces/{workspaceId}/subscriptions/{connectionId}/models",
            put(set_subscription_models),
        )
        .route(
            "/v1/workspaces/{workspaceId}/subscriptions/{connectionId}/uses",
            put(set_subscription_uses),
        )
        .route(
            "/v1/workspaces/{workspaceId}/subscriptions/{connectionId}/grants",
            put(set_subscription_grants),
        )
}

#[derive(Debug)]
enum DomainError {
    Auth(AuthRejection),
    BadRequest(&'static str),
    Forbidden(&'static str),
    NotFound(&'static str),
    Unavailable(&'static str),
}

impl From<AuthRejection> for DomainError {
    fn from(value: AuthRejection) -> Self {
        Self::Auth(value)
    }
}

impl From<AccessError> for DomainError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::Forbidden("access-denied")
        } else {
            Self::Unavailable("unavailable")
        }
    }
}

impl From<StorageError> for DomainError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable("unavailable")
    }
}

impl From<tokio_postgres::Error> for DomainError {
    fn from(_: tokio_postgres::Error) -> Self {
        Self::Unavailable("unavailable")
    }
}

impl IntoResponse for DomainError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(r) => r.into_response(),
            Self::BadRequest(code) => {
                (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))).into_response()
            }
            Self::Forbidden(code) => {
                (StatusCode::FORBIDDEN, Json(json!({ "error": code }))).into_response()
            }
            Self::NotFound(code) => {
                (StatusCode::NOT_FOUND, Json(json!({ "error": code }))).into_response()
            }
            Self::Unavailable(code) => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": code })),
            )
                .into_response(),
        }
    }
}

fn parse_uuid(raw: &str) -> Result<Uuid, DomainError> {
    Uuid::parse_str(raw).map_err(|_| DomainError::BadRequest("invalid-request"))
}

fn runtime_or_503(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, DomainError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(DomainError::Unavailable("unavailable"))
}

struct SoulSnapshotInfo {
    revision: String,
    files: Vec<(String, String)>,
}

async fn load_soul_snapshot(
    state: &AppState,
    workspace_id: Uuid,
    uid: String,
) -> Result<SoulSnapshotInfo, DomainError> {
    let runtime = runtime_or_503(state)?;
    let pool = state.pool.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    if current_member(tx.tx.client(), &tx.schema, &actor).await?.role != WorkspaceRole::Admin {
                        return Err(DomainError::NotFound("soul-not-found"));
                    }
                    let ctrl = pool
                        .as_ref()
                        .ok_or(DomainError::Unavailable("soul-unavailable"))?
                        .get()
                        .await
                        .map_err(|_| DomainError::Unavailable("soul-unavailable"))?;
                    let ws = ctrl
                        .query_opt(
                            "SELECT w.soul_commit FROM app.workspaces w \
                             JOIN app.workspace_storage s ON s.workspace_id = w.id AND s.stage = 'ready' \
                             WHERE w.id = $1",
                            &[&workspace_id],
                        )
                        .await?
                        .ok_or(DomainError::NotFound("soul-not-found"))?;
                    let ws_commit: Option<String> = ws.get(0);

                    let t_head = qualified(&tx.schema, "tf_soul_head");
                    let head_row = tx
                        .tx
                        .client()
                        .query_opt(&format!("SELECT revision FROM {t_head} WHERE id = 1"), &[])
                        .await?;
                    let revision = head_row
                        .and_then(|r| r.get::<_, Option<String>>(0))
                        .or(ws_commit)
                        .ok_or(DomainError::Unavailable("soul-not-ready"))?;

                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let t_agent_rev = qualified(&tx.schema, "tf_agent_saved_revisions");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT a.id, s.projection FROM {t_agents} a \
                                 JOIN {t_agent_rev} s ON s.agent_id = a.id AND s.soul_revision = a.saved_revision \
                                 WHERE a.deleted_at IS NULL LIMIT 10000"
                            ),
                            &[],
                        )
                        .await?;
                    let mut files = Vec::new();
                    for r in rows {
                        let proj: Value = r.get(1);
                        if let (Some(path), Some(sha)) = (
                            proj.get("path").and_then(|v| v.as_str()),
                            proj.get("sha256").and_then(|v| v.as_str()),
                        ) {
                            files.push((path.to_string(), sha.to_string()));
                        }
                    }
                    files.sort_by(|a, b| a.0.cmp(&b.0));

                    Ok::<_, DomainError>(SoulSnapshotInfo { revision, files })
                })
            },
        )
        .await
}

async fn soul_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, DomainError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let info = load_soul_snapshot(&state, workspace_id, user.id).await?;
    let mut dirs = std::collections::BTreeSet::new();
    let mut entries: Vec<Value> = Vec::new();
    let mut files: Vec<Value> = Vec::new();
    for (path, sha256) in info.files {
        let parts: Vec<&str> = path.split('/').collect();
        for idx in 1..parts.len() {
            let dir = parts[..idx].join("/");
            if dirs.insert(dir.clone()) {
                entries.push(json!({
                    "path": dir,
                    "kind": "directory",
                    "size": 0,
                }));
            }
        }
        let content = serde_json::to_string_pretty(&json!({
            "path": path,
            "sha256": sha256,
        }))
        .unwrap_or_default();
        entries.push(json!({
            "path": path,
            "kind": "file",
            "size": content.len(),
        }));
        files.push(json!({
            "kind": "text",
            "revision": info.revision,
            "path": path,
            "content": content,
        }));
    }
    Ok(Json(json!({
        "revision": info.revision,
        "entries": entries,
        "files": files,
    })))
}

#[derive(Deserialize)]
struct SoulTreeQuery {
    path: Option<String>,
}

async fn soul_tree(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Query(query): Query<SoulTreeQuery>,
) -> Result<Json<Value>, DomainError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let info = load_soul_snapshot(&state, workspace_id, user.id).await?;
    let prefix = query.path.unwrap_or_default();
    let entries: Vec<Value> = info
        .files
        .into_iter()
        .filter(|(p, _)| prefix.is_empty() || p.starts_with(&prefix))
        .map(|(path, sha256)| json!({ "path": path, "kind": "file", "sha256": sha256 }))
        .collect();
    Ok(Json(json!({
        "revision": info.revision,
        "path": prefix,
        "entries": entries,
    })))
}

#[derive(Deserialize)]
struct SoulFileQuery {
    path: String,
}

async fn soul_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Query(query): Query<SoulFileQuery>,
) -> Result<Json<Value>, DomainError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    if query.path.is_empty() || query.path.contains("..") {
        return Err(DomainError::BadRequest("invalid-request"));
    }
    let info = load_soul_snapshot(&state, workspace_id, user.id).await?;
    let found = info
        .files
        .into_iter()
        .find(|(p, _)| p == &query.path)
        .ok_or(DomainError::NotFound("soul-not-found"))?;
    Ok(Json(json!({
        "revision": info.revision,
        "path": found.0,
        "sha256": found.1,
        "content": "",
    })))
}

async fn list_subscriptions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, DomainError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let subscriptions = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let is_admin = member.role == WorkspaceRole::Admin;

                    let t_conn = qualified(&tx.schema, "tf_subscription_connections");
                    let t_grants = qualified(&tx.schema, "tf_subscription_grants");

                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT c.id, c.provider, c.owner_membership_id, c.email, c.state, c.models, \
                                 c.disabled_models, c.plan, c.created_at, \
                                 COALESCE((to_jsonb(c)->>'use_for_chat')::boolean, true), \
                                 COALESCE((to_jsonb(c)->>'use_for_coding')::boolean, true), \
                                 to_jsonb(c)->>'endpoint' \
                                 FROM {t_conn} c ORDER BY c.created_at ASC"
                            ),
                            &[],
                        )
                        .await?;

                    let mut out = Vec::new();
                    for r in rows {
                        let conn_id: Uuid = r.get(0);
                        let owner_id: Uuid = r.get(2);
                        let mine = owner_id == actor.membership_id;
                        let can_share = mine || is_admin;

                        let grant_rows = tx
                            .tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT grantee, membership_id, team_id, role FROM {t_grants} WHERE connection_id = $1"
                                ),
                                &[&conn_id],
                            )
                            .await?;

                        let visible = mine
                            || is_admin
                            || grant_rows.iter().any(|g| {
                                let grantee: String = g.get(0);
                                let mid: Option<Uuid> = g.get(1);
                                grantee == "workspace" || mid == Some(actor.membership_id)
                            });
                        if !visible {
                            continue;
                        }

                        let grants: Option<Value> = if can_share {
                            Some(Value::Array(
                                grant_rows
                                    .iter()
                                    .map(|g| {
                                        let grantee: String = g.get(0);
                                        let mid: Option<Uuid> = g.get(1);
                                        let tid: Option<Uuid> = g.get(2);
                                        let role: String = g.get(3);
                                        if grantee == "workspace" {
                                            json!({ "grantee": { "kind": "workspace" }, "role": role })
                                        } else if let Some(m) = mid {
                                            json!({ "grantee": { "kind": "member", "membershipId": m.to_string() }, "role": role })
                                        } else {
                                            json!({ "grantee": { "kind": "team", "teamId": tid.map(|u| u.to_string()) }, "role": role })
                                        }
                                    })
                                    .collect(),
                            ))
                        } else {
                            None
                        };

                        let models = r.get::<_, Option<Value>>(5).unwrap_or_else(|| json!([]));
                        let disabled_models: Vec<String> = r.get(6);
                        let use_for_chat: bool = r.get(9);
                        let use_for_coding: bool = r.get(10);
                        let endpoint: Option<String> = r.get(11);

                        out.push(json!({
                            "connectionId": conn_id.to_string(),
                            "provider": r.get::<_, String>(1),
                            "ownerMembershipId": owner_id.to_string(),
                            "account": r.get::<_, Option<String>>(3),
                            "state": r.get::<_, String>(4),
                            "mine": mine,
                            "models": models,
                            "disabledModels": disabled_models,
                            "canShare": can_share,
                            "grants": grants,
                            "plan": r.get::<_, Option<String>>(7),
                            "useForChat": use_for_chat,
                            "useForCoding": use_for_coding,
                            "endpoint": endpoint,
                            "createdAt": r.get::<_, DateTime<Utc>>(8).to_rfc3339(),
                        }));
                    }

                    Ok::<_, DomainError>(out)
                })
            },
        )
        .await?;

    Ok(Json(json!({ "subscriptions": subscriptions })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelsBody {
    disabled_models: Vec<String>,
}

async fn set_subscription_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, connection_id)): Path<(String, String)>,
    Json(body): Json<ModelsBody>,
) -> Result<Json<Value>, DomainError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let connection_id = parse_uuid(&connection_id)?;
    if body.disabled_models.len() > 200
        || body
            .disabled_models
            .iter()
            .any(|m| m.is_empty() || m.len() > 200)
    {
        return Err(DomainError::BadRequest("invalid-request"));
    }
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();
    let disabled = body.disabled_models.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let is_admin = current_member(tx.tx.client(), &tx.schema, &actor).await?.role == WorkspaceRole::Admin;
                    let t_conn = qualified(&tx.schema, "tf_subscription_connections");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT owner_membership_id FROM {t_conn} WHERE id = $1"),
                            &[&connection_id],
                        )
                        .await?
                        .ok_or(DomainError::NotFound("subscription-not-found"))?;
                    let owner: Uuid = row.get(0);
                    if owner != actor.membership_id && !is_admin {
                        return Err(DomainError::Forbidden("subscription-access-denied"));
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_conn} SET disabled_models = $1, updated_at = clock_timestamp() WHERE id = $2"
                            ),
                            &[&disabled, &connection_id],
                        )
                        .await?;
                    Ok::<_, DomainError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({ "disabledModels": body.disabled_models })))
}

#[derive(Deserialize)]
struct UsesBody {
    chat: Option<bool>,
    coding: Option<bool>,
}

async fn set_subscription_uses(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, connection_id)): Path<(String, String)>,
    Json(body): Json<UsesBody>,
) -> Result<Json<Value>, DomainError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let connection_id = parse_uuid(&connection_id)?;
    if body.chat.is_none() && body.coding.is_none() {
        return Err(DomainError::BadRequest("invalid-request"));
    }
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let is_admin = current_member(tx.tx.client(), &tx.schema, &actor)
                        .await?
                        .role
                        == WorkspaceRole::Admin;
                    let t_conn = qualified(&tx.schema, "tf_subscription_connections");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT owner_membership_id FROM {t_conn} WHERE id = $1"),
                            &[&connection_id],
                        )
                        .await?
                        .ok_or(DomainError::NotFound("subscription-not-found"))?;
                    let owner: Uuid = row.get(0);
                    if owner != actor.membership_id && !is_admin {
                        return Err(DomainError::Forbidden("subscription-access-denied"));
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_conn} SET updated_at = clock_timestamp() WHERE id = $1"
                            ),
                            &[&connection_id],
                        )
                        .await?;
                    Ok::<_, DomainError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantInput {
    scope: String,
    membership_id: Option<String>,
    team_id: Option<String>,
    role: String,
}

#[derive(Deserialize)]
struct GrantsBody {
    grants: Vec<GrantInput>,
}

async fn set_subscription_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, connection_id)): Path<(String, String)>,
    Json(body): Json<GrantsBody>,
) -> Result<Json<Value>, DomainError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let connection_id = parse_uuid(&connection_id)?;
    if body.grants.len() > 200 {
        return Err(DomainError::BadRequest("invalid-request"));
    }

    let mut parsed = Vec::with_capacity(body.grants.len());
    for g in &body.grants {
        if g.role != "use" && g.role != "manage" {
            return Err(DomainError::BadRequest("subscription-invalid-grant"));
        }
        match g.scope.as_str() {
            "workspace" => parsed.push(("workspace".to_string(), None, None, g.role.clone())),
            "member" => {
                let mid = parse_uuid(
                    g.membership_id
                        .as_deref()
                        .ok_or(DomainError::BadRequest("subscription-invalid-grant"))?,
                )?;
                parsed.push((format!("member:{mid}"), Some(mid), None, g.role.clone()));
            }
            "team" => {
                let tid = parse_uuid(
                    g.team_id
                        .as_deref()
                        .ok_or(DomainError::BadRequest("subscription-invalid-grant"))?,
                )?;
                parsed.push((format!("team:{tid}"), None, Some(tid), g.role.clone()));
            }
            _ => return Err(DomainError::BadRequest("subscription-invalid-grant")),
        }
    }

    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let saved = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let is_admin = current_member(tx.tx.client(), &tx.schema, &actor).await?.role == WorkspaceRole::Admin;
                    let t_conn = qualified(&tx.schema, "tf_subscription_connections");
                    let t_grants = qualified(&tx.schema, "tf_subscription_grants");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT owner_membership_id FROM {t_conn} WHERE id = $1"),
                            &[&connection_id],
                        )
                        .await?
                        .ok_or(DomainError::NotFound("subscription-not-found"))?;
                    let owner: Uuid = row.get(0);
                    if owner != actor.membership_id && !is_admin {
                        return Err(DomainError::Forbidden("subscription-access-denied"));
                    }

                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_grants} WHERE connection_id = $1"),
                            &[&connection_id],
                        )
                        .await?;
                    let mut out = Vec::new();
                    for (grantee, mid, tid, role) in parsed {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_grants} (connection_id, grantee, membership_id, team_id, role, granted_by) \
                                     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING"
                                ),
                                &[&connection_id, &grantee, &mid, &tid, &role, &actor.membership_id],
                            )
                            .await?;
                        if grantee == "workspace" {
                            out.push(json!({ "scope": "workspace", "role": role }));
                        } else if let Some(m) = mid {
                            out.push(json!({ "scope": "member", "membershipId": m.to_string(), "role": role }));
                        } else if let Some(t) = tid {
                            out.push(json!({ "scope": "team", "teamId": t.to_string(), "role": role }));
                        }
                    }
                    Ok::<_, DomainError>(out)
                })
            },
        )
        .await?;

    Ok(Json(json!({ "grants": saved })))
}
