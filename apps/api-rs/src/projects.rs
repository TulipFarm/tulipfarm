use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, HumanActor, LockMode, current_member, lock_authorization, resolve_human,
};
use tulipfarm_db::get_i64;
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

const MAX_KNOWLEDGE_BYTES: usize = 5 * 1024 * 1024;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/projects",
            get(list_projects_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/projects/{projectId}",
            get(get_project_handler)
                .put(create_project_handler)
                .patch(update_project_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/projects/{projectId}/members",
            put(put_project_members_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/projects/{projectId}/knowledge/{knowledgeId}",
            put(put_project_knowledge_handler).patch(patch_project_knowledge_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/projects/{projectId}/knowledge/{knowledgeId}/file",
            put(put_project_knowledge_file_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/projects/{projectId}/sources/{revisionId}",
            get(get_project_source_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/projects/{projectId}/file-audience",
            post(project_file_audience_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/projects/{projectId}/files",
            post(project_files_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/projects/{projectId}/promotions",
            post(project_promotions_handler),
        )
}

#[derive(Debug)]
enum ProjectError {
    Auth(AuthRejection),
    BadRequest(&'static str),
    NotFound(&'static str),
    Conflict(&'static str),
    PayloadTooLarge,
    Unavailable,
    Internal(String),
}

impl From<AuthRejection> for ProjectError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<AccessError> for ProjectError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound("project-not-found")
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<StorageError> for ProjectError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<tokio_postgres::Error> for ProjectError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

impl IntoResponse for ProjectError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(r) => return r.into_response(),
            Self::BadRequest(code) => (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))),
            Self::NotFound(code) => (StatusCode::NOT_FOUND, Json(json!({ "error": code }))),
            Self::Conflict(code) => (StatusCode::CONFLICT, Json(json!({ "error": code }))),
            Self::PayloadTooLarge => (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(json!({ "error": "knowledge-too-large" })),
            ),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "project-unavailable" })),
            ),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "project handler failed");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "project-operation-failed" })),
                )
            }
        }
        .into_response()
    }
}

fn require_runtime(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, ProjectError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(ProjectError::Unavailable)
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

async fn list_projects_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let projects = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_proj = qualified(&tx.schema, "tf_projects");
                    let t_pm = qualified(&tx.schema, "tf_project_members");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT p.id, p.name, p.instructions, p.revision, p.creator_membership_id, \
                                        p.archived_at, p.created_at, pm.role \
                                 FROM {t_proj} p \
                                 JOIN {t_pm} pm ON pm.project_id = p.id \
                                 WHERE pm.membership_id = $1 AND pm.removed_at IS NULL \
                                   AND p.archived_at IS NULL \
                                 ORDER BY p.created_at DESC"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            let archived_at: Option<DateTime<Utc>> = r.get(5);
                            let role: String = r.get(7);
                            json!({
                                "id": r.get::<_, Uuid>(0),
                                "name": r.get::<_, String>(1),
                                "instructions": r.get::<_, Option<String>>(2).unwrap_or_default(),
                                "revision": get_i64(&r, 3),
                                "archived": archived_at.is_some(),
                                "manager": role == "manager",
                                "creatorMembershipId": r.get::<_, Uuid>(4),
                                "archivedAt": archived_at.map(|t| t.to_rfc3339()),
                                "createdAt": r.get::<_, DateTime<Utc>>(6).to_rfc3339(),
                                "role": role,
                            })
                        })
                        .collect();
                    Ok::<_, ProjectError>(Value::Array(items))
                })
            },
        )
        .await?;
    Ok(Json(projects))
}

async fn load_project<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    project_id: Uuid,
) -> Result<Value, ProjectError> {
    let t_proj = qualified(schema, "tf_projects");
    let t_pm = qualified(schema, "tf_project_members");
    let t_mem = qualified(schema, "tf_memberships");
    let t_pk = qualified(schema, "tf_project_knowledge");
    let t_pkr = qualified(schema, "tf_project_knowledge_revisions");
    let row = client
        .query_opt(
            &format!(
                "SELECT p.id, p.name, p.instructions, p.revision, p.creator_membership_id, \
                 p.archived_at, p.created_at, pm.role \
                 FROM {t_proj} p \
                 JOIN {t_pm} pm ON pm.project_id = p.id \
                 WHERE p.id = $1 AND pm.membership_id = $2 AND pm.removed_at IS NULL"
            ),
            &[&project_id, &actor.membership_id],
        )
        .await?
        .ok_or(ProjectError::NotFound("project-not-found"))?;

    let member_rows = client
        .query(
            &format!(
                "SELECT pm.membership_id, m.user_id, pm.role \
                 FROM {t_pm} pm \
                 JOIN {t_mem} m ON m.id = pm.membership_id \
                 WHERE pm.project_id = $1 AND pm.removed_at IS NULL"
            ),
            &[&project_id],
        )
        .await?;
    let members: Vec<Value> = member_rows
        .into_iter()
        .map(|r| {
            let user_id: String = r.get(1);
            json!({
                "membershipId": r.get::<_, Uuid>(0),
                "userId": user_id,
                "name": "Workspace member",
                "email": "",
                "role": r.get::<_, String>(2),
            })
        })
        .collect();

    let knowledge_rows = client
        .query(
            &format!(
                "SELECT k.id, k.title, k.pinned, k.current_revision, r.filename, r.bytes, \
                        r.created_at, to_jsonb(r)->>'gaps' AS gaps_json \
                 FROM {t_pk} k \
                 JOIN {t_pkr} r ON r.knowledge_id = k.id AND r.id = k.current_revision \
                 WHERE k.project_id = $1 AND k.removed_at IS NULL \
                 ORDER BY k.created_at DESC"
            ),
            &[&project_id],
        )
        .await?;
    let files: Vec<Value> = knowledge_rows
        .into_iter()
        .map(|r| {
            let gaps = r
                .get::<_, Option<String>>(7)
                .and_then(|s| serde_json::from_str::<Value>(&s).ok());
            json!({
                "id": r.get::<_, Uuid>(0),
                "title": r.get::<_, String>(1),
                "pinned": r.get::<_, bool>(2),
                "revisionId": r.get::<_, Uuid>(3),
                "filename": r.get::<_, String>(4),
                "bytes": get_i64(&r, 5),
                "updatedAt": r.get::<_, DateTime<Utc>>(6).to_rfc3339(),
                "source": Value::Null,
                "gaps": gaps,
            })
        })
        .collect();

    let archived_at: Option<DateTime<Utc>> = row.get(5);
    let role: String = row.get(7);
    let project = json!({
        "id": row.get::<_, Uuid>(0),
        "name": row.get::<_, String>(1),
        "instructions": row.get::<_, Option<String>>(2).unwrap_or_default(),
        "revision": get_i64(&row, 3),
        "archived": archived_at.is_some(),
        "manager": role == "manager",
    });

    Ok(json!({
        "project": project,
        "members": members,
        "files": files,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateProjectBody {
    name: String,
    #[serde(default)]
    instructions: Option<String>,
}

async fn create_project_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, project_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<CreateProjectBody>,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    let name = body.name.trim().to_string();
    if name.is_empty() || name.len() > 200 {
        return Err(ProjectError::BadRequest("invalid-request"));
    }

    let proj = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let t_proj = qualified(&tx.schema, "tf_projects");
                    let t_pm = qualified(&tx.schema, "tf_project_members");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_proj} (id, name, instructions, revision, creator_membership_id, created_at) \
                                 VALUES ($1, $2, $3, 1, $4, clock_timestamp()) ON CONFLICT (id) DO NOTHING"
                            ),
                            &[&project_id, &name, &body.instructions, &actor.membership_id],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_pm} (project_id, membership_id, role) \
                                 VALUES ($1, $2, 'owner') ON CONFLICT (project_id, membership_id) DO NOTHING"
                            ),
                            &[&project_id, &actor.membership_id],
                        )
                        .await?;
                    load_project(tx.tx.client(), &tx.schema, &actor, project_id).await
                })
            },
        )
        .await?;
    Ok(Json(proj))
}

async fn get_project_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, project_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let proj = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    load_project(tx.tx.client(), &tx.schema, &actor, project_id).await
                })
            },
        )
        .await?;
    Ok(Json(proj))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProjectBody {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    instructions: Option<String>,
    #[serde(default)]
    archived: Option<bool>,
    #[serde(default)]
    expected_revision: Option<i64>,
}

async fn update_project_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, project_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<UpdateProjectBody>,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let proj = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let current =
                        load_project(tx.tx.client(), &tx.schema, &actor, project_id).await?;
                    if let Some(expected) = body.expected_revision
                        && current.get("revision").and_then(Value::as_i64) != Some(expected)
                    {
                        return Err(ProjectError::Conflict("revision-conflict"));
                    }
                    let t_proj = qualified(&tx.schema, "tf_projects");
                    if let Some(name) = body.name {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_proj} SET name = $2, revision = revision + 1 WHERE id = $1"
                                ),
                                &[&project_id, &name],
                            )
                            .await?;
                    }
                    if let Some(instructions) = body.instructions {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_proj} SET instructions = $2, revision = revision + 1 WHERE id = $1"
                                ),
                                &[&project_id, &instructions],
                            )
                            .await?;
                    }
                    if let Some(archived) = body.archived {
                        let sql = if archived {
                            format!(
                                "UPDATE {t_proj} SET archived_at = clock_timestamp(), revision = revision + 1 WHERE id = $1"
                            )
                        } else {
                            format!(
                                "UPDATE {t_proj} SET archived_at = NULL, revision = revision + 1 WHERE id = $1"
                            )
                        };
                        tx.tx.client().execute(&sql, &[&project_id]).await?;
                    }
                    load_project(tx.tx.client(), &tx.schema, &actor, project_id).await
                })
            },
        )
        .await?;
    Ok(Json(proj))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemberSpec {
    membership_id: Uuid,
    role: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutMembersBody {
    members: Vec<MemberSpec>,
}

async fn put_project_members_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, project_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<PutMembersBody>,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let proj = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ = load_project(tx.tx.client(), &tx.schema, &actor, project_id).await?;
                    let t_pm = qualified(&tx.schema, "tf_project_members");
                    for m in &body.members {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_pm} (project_id, membership_id, role, removed_at) \
                                     VALUES ($1, $2, $3, NULL) \
                                     ON CONFLICT (project_id, membership_id) DO UPDATE SET role = EXCLUDED.role, removed_at = NULL"
                                ),
                                &[&project_id, &m.membership_id, &m.role],
                            )
                            .await?;
                    }
                    load_project(tx.tx.client(), &tx.schema, &actor, project_id).await
                })
            },
        )
        .await?;
    Ok(Json(proj))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutKnowledgeBody {
    title: String,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    pinned: Option<bool>,
}

async fn put_project_knowledge_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, project_id, knowledge_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<PutKnowledgeBody>,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    let content = body.content.unwrap_or_default();
    if content.len() > MAX_KNOWLEDGE_BYTES {
        return Err(ProjectError::PayloadTooLarge);
    }
    let digest = hex::encode(Sha256::digest(content.as_bytes()));
    let rev_id = Uuid::new_v4();

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ = load_project(tx.tx.client(), &tx.schema, &actor, project_id).await?;
                    let t_pk = qualified(&tx.schema, "tf_project_knowledge");
                    let t_rev = qualified(&tx.schema, "tf_project_knowledge_revisions");
                    let pinned = body.pinned.unwrap_or(false);
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_pk} (id, project_id, title, pinned, current_revision, created_at) \
                                 VALUES ($1, $2, $3, $4, $5, clock_timestamp()) \
                                 ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, pinned = EXCLUDED.pinned, current_revision = EXCLUDED.current_revision, removed_at = NULL"
                            ),
                            &[&knowledge_id, &project_id, &body.title, &pinned, &rev_id],
                        )
                        .await?;
                    let bytes_len = content.len() as i64;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_rev} (id, knowledge_id, filename, digest, bytes, content, created_by, created_at) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())"
                            ),
                            &[&rev_id, &knowledge_id, &body.title, &digest, &bytes_len, &content, &actor.membership_id],
                        )
                        .await?;
                    Ok::<_, ProjectError>(json!({
                        "id": knowledge_id,
                        "projectId": project_id,
                        "title": body.title,
                        "pinned": pinned,
                        "revisionId": rev_id,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

async fn put_project_knowledge_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, project_id, knowledge_id)): Path<(Uuid, Uuid, Uuid)>,
    body: Bytes,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    if body.len() > MAX_KNOWLEDGE_BYTES {
        return Err(ProjectError::PayloadTooLarge);
    }
    let content = String::from_utf8_lossy(&body).to_string();
    let digest = hex::encode(Sha256::digest(&body));
    let rev_id = Uuid::new_v4();
    let filename = headers
        .get("x-filename")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("document.md")
        .to_string();

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ = load_project(tx.tx.client(), &tx.schema, &actor, project_id).await?;
                    let t_pk = qualified(&tx.schema, "tf_project_knowledge");
                    let t_rev = qualified(&tx.schema, "tf_project_knowledge_revisions");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_pk} (id, project_id, title, pinned, current_revision, created_at) \
                                 VALUES ($1, $2, $3, FALSE, $4, clock_timestamp()) \
                                 ON CONFLICT (id) DO UPDATE SET current_revision = EXCLUDED.current_revision, removed_at = NULL"
                            ),
                            &[&knowledge_id, &project_id, &filename, &rev_id],
                        )
                        .await?;
                    let bytes_len = body.len() as i64;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_rev} (id, knowledge_id, filename, digest, bytes, content, created_by, created_at) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())"
                            ),
                            &[&rev_id, &knowledge_id, &filename, &digest, &bytes_len, &content, &actor.membership_id],
                        )
                        .await?;
                    Ok::<_, ProjectError>(json!({
                        "id": knowledge_id,
                        "revisionId": rev_id,
                        "digest": digest,
                        "bytes": bytes_len,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PatchKnowledgeBody {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    pinned: Option<bool>,
    #[serde(default)]
    removed: Option<bool>,
}

async fn patch_project_knowledge_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, project_id, knowledge_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<PatchKnowledgeBody>,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ = load_project(tx.tx.client(), &tx.schema, &actor, project_id).await?;
                    let t_pk = qualified(&tx.schema, "tf_project_knowledge");
                    if let Some(title) = &body.title {
                        tx.tx
                            .client()
                            .execute(
                                &format!("UPDATE {t_pk} SET title = $3 WHERE id = $1 AND project_id = $2"),
                                &[&knowledge_id, &project_id, title],
                            )
                            .await?;
                    }
                    if let Some(pinned) = body.pinned {
                        tx.tx
                            .client()
                            .execute(
                                &format!("UPDATE {t_pk} SET pinned = $3 WHERE id = $1 AND project_id = $2"),
                                &[&knowledge_id, &project_id, &pinned],
                            )
                            .await?;
                    }
                    if body.removed == Some(true) {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_pk} SET removed_at = clock_timestamp() WHERE id = $1 AND project_id = $2"
                                ),
                                &[&knowledge_id, &project_id],
                            )
                            .await?;
                    }
                    Ok::<_, ProjectError>(json!({ "id": knowledge_id, "projectId": project_id }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

async fn get_project_source_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, project_id, revision_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let _ = load_project(tx.tx.client(), &tx.schema, &actor, project_id).await?;
                    let t_pk = qualified(&tx.schema, "tf_project_knowledge");
                    let t_rev = qualified(&tx.schema, "tf_project_knowledge_revisions");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT r.id, r.knowledge_id, r.filename, r.digest, r.bytes, r.content, r.created_at \
                                 FROM {t_rev} r JOIN {t_pk} k ON k.id = r.knowledge_id \
                                 WHERE r.id = $1 AND k.project_id = $2"
                            ),
                            &[&revision_id, &project_id],
                        )
                        .await?
                        .ok_or(ProjectError::NotFound("source-not-found"))?;
                    Ok::<_, ProjectError>(json!({
                        "id": row.get::<_, Uuid>(0),
                        "knowledgeId": row.get::<_, Uuid>(1),
                        "filename": row.get::<_, String>(2),
                        "digest": row.get::<_, String>(3),
                        "bytes": get_i64(&row, 4),
                        "content": row.get::<_, String>(5),
                        "createdAt": row.get::<_, DateTime<Utc>>(6).to_rfc3339(),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

async fn project_file_audience_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, project_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    if !body.is_object() {
        return Err(ProjectError::BadRequest("invalid-request"));
    }
    let file_ids: Vec<Uuid> = body
        .get("fileIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter_map(|s| Uuid::parse_str(s).ok())
                .collect()
        })
        .unwrap_or_default();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let file_ids = file_ids.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    let actor =
                        lock_and_resolve(client, &tx.schema, &user_id, LockMode::Read).await?;
                    let _ = load_project(client, &tx.schema, &actor, project_id).await?;
                    let files_t = qualified(&tx.schema, "tf_files");
                    let mut out = Vec::with_capacity(file_ids.len());
                    for fid in file_ids {
                        let exists = client
                            .query_opt(
                                &format!(
                                    "SELECT 1 FROM {files_t} WHERE id = $1 AND deleted_at IS NULL"
                                ),
                                &[&fid],
                            )
                            .await
                            .ok()
                            .flatten()
                            .is_some();
                        out.push(json!({
                            "fileId": fid,
                            "status": if exists { "ready" } else { "unavailable" },
                        }));
                    }
                    Ok::<_, ProjectError>(json!({
                        "projectId": project_id,
                        "files": out,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn project_files_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, project_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    if !body.is_object() {
        return Err(ProjectError::BadRequest("invalid-request"));
    }

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ = load_project(tx.tx.client(), &tx.schema, &actor, project_id).await?;
                    Ok::<_, ProjectError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "projectId": project_id, "linked": true })))
}

async fn project_promotions_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, project_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ProjectError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    if !body.is_object() {
        return Err(ProjectError::BadRequest("invalid-request"));
    }

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ = load_project(tx.tx.client(), &tx.schema, &actor, project_id).await?;
                    Ok::<_, ProjectError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "projectId": project_id, "promoted": true })))
}
