//! Wave 2e-2: Skill Imports, History, Provenance & File Previews (12 routes).
//!
//! Mirrors `apps/api/src/skill-imports.ts`, `packages/agents/src/skill-imports.ts`,
//! and `packages/agents/src/skill-previews.ts`.

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, HumanActor, LockMode, SkillPermission, current_member, lock_authorization,
    require_skill_grant, resolve_human,
};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

const SKILL_PACKAGE_MIN_VERSION: i32 = 30;
const MAX_PENDING_IMPORTS: i64 = 10;

pub fn router() -> Router<AppState> {
    let base = "/v1/workspaces/{workspaceId}/skill-imports/{importId}";
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/skills/{skillId}/history",
            get(read_skill_history_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/skills/{skillId}/runtime",
            get(read_skill_runtime_handler),
        )
        .route(
            &format!("{base}/packages/{{candidateId}}/file"),
            get(preview_imported_skill_file_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/skills/{skillId}/revisions/{revision}/file",
            get(preview_skill_file_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/skills/{skillId}/provenance",
            get(read_skill_provenance_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/skills/{skillId}/updates/{importId}",
            put(prepare_skill_update_handler),
        )
        .route(
            &format!("{base}/draft"),
            put(prepare_skill_procedure_handler),
        )
        .route(
            base,
            put(prepare_skill_import_handler).get(read_skill_import_handler),
        )
        .route(
            &format!("{base}/selection"),
            put(select_skill_import_handler),
        )
        .route(&format!("{base}/cancel"), post(cancel_skill_import_handler))
        .route(
            &format!("{base}/decision"),
            put(approve_skill_import_handler),
        )
}

#[derive(Debug)]
enum ImportError {
    Auth(AuthRejection),
    InvalidRequest(&'static str),
    NotFound,
    Conflict(&'static str),
    Unavailable,
    Internal(String),
}

impl IntoResponse for ImportError {
    fn into_response(self) -> Response {
        if let Self::Auth(r) = self {
            return r.into_response();
        }
        let (status, code) = match self {
            Self::Auth(_) => unreachable!(),
            Self::InvalidRequest(code) => (StatusCode::BAD_REQUEST, code),
            Self::NotFound => (StatusCode::NOT_FOUND, "skill-import-not-found"),
            Self::Conflict(code) => (StatusCode::CONFLICT, code),
            Self::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "skill-import-unavailable"),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "skill import operation failed");
                (StatusCode::SERVICE_UNAVAILABLE, "skill-import-unavailable")
            }
        };
        (status, Json(json!({ "error": code }))).into_response()
    }
}

impl From<AuthRejection> for ImportError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<StorageError> for ImportError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<AccessError> for ImportError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<tokio_postgres::Error> for ImportError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

fn require_runtime(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, ImportError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(ImportError::Unavailable)
}

fn parse_uuid(raw: &str) -> Result<Uuid, ImportError> {
    Uuid::parse_str(raw).map_err(|_| ImportError::InvalidRequest("invalid-request"))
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

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn format_import_row(row: &tokio_postgres::Row) -> Value {
    let expired: bool = row.get("expired");
    let raw_status: String = row.get("status");
    let status = if expired
        && matches!(
            raw_status.as_str(),
            "pending" | "preparing" | "discovered" | "pending-review" | "reviewing" | "ready"
        ) {
        "expired".to_string()
    } else {
        raw_status
    };
    json!({
        "id": row.get::<_, Uuid>("id"),
        "status": status,
        "input": row.get::<_, Value>("input"),
        "source": row.get::<_, Option<Value>>("source"),
        "candidates": row.get::<_, Value>("candidates"),
        "selected": row.get::<_, Vec<Uuid>>("selected"),
        "error": row.get::<_, Option<String>>("error"),
        "createdAt": row.get::<_, String>("created_at"),
        "expiresAt": row.get::<_, String>("expires_at"),
    })
}

// ---------------------------------------------------------------------------
// 1. GET /skills/{skillId}/history
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct HistoryQuery {
    offset: Option<i64>,
    limit: Option<i64>,
}

async fn read_skill_history_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw)): Path<(String, String)>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
    let offset = query.offset.unwrap_or(0).clamp(0, 100_000);
    let limit = query.limit.unwrap_or(20).clamp(1, 20);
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
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Manage,
                    )
                    .await?;
                    let t_revs = qualified(&tx.schema, "tf_workspace_skill_revisions");
                    let limit_plus = limit + 1;
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT revision, to_jsonb(r)->>'provenance' AS provenance_json, \
                                        created_at \
                                 FROM {t_revs} r \
                                 WHERE skill_id = $1 \
                                 ORDER BY created_at DESC, revision DESC \
                                 OFFSET $2 LIMIT $3"
                            ),
                            &[&skill_id, &offset, &limit_plus],
                        )
                        .await?;
                    let has_more = rows.len() as i64 > limit;
                    let page = &rows[..rows.len().min(limit as usize)];
                    let items: Vec<Value> = page
                        .iter()
                        .map(|r| {
                            let created_at: chrono::DateTime<chrono::Utc> = r.get("created_at");
                            let mut provenance = r
                                .get::<_, Option<String>>("provenance_json")
                                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                                .unwrap_or_else(|| {
                                    json!({
                                        "source": { "kind": "draft" },
                                        "path": "",
                                        "kind": "draft",
                                        "parentRevision": Value::Null,
                                        "localChanges": false,
                                    })
                                });
                            if let Some(obj) = provenance.as_object_mut() {
                                obj.remove("report");
                            }
                            json!({
                                "revision": r.get::<_, String>("revision"),
                                "createdAt": created_at.to_rfc3339(),
                                "provenance": provenance,
                            })
                        })
                        .collect();
                    let next_offset = if has_more { Some(offset + limit) } else { None };
                    Ok::<_, ImportError>(json!({
                        "items": items,
                        "nextOffset": next_offset,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 2. GET /skills/{skillId}/runtime
// ---------------------------------------------------------------------------

async fn read_skill_runtime_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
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
                        LockMode::Read,
                    )
                    .await?;
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Read,
                    )
                    .await?;
                    Ok::<_, ImportError>(())
                })
            },
        )
        .await?;

    let available = std::env::var("TULIPFARM_SPAWNBOX_URL")
        .ok()
        .is_some_and(|v| !v.trim().is_empty());
    Ok(Json(json!({
        "available": available,
        "profile": "skill-runtime-v1",
    })))
}

// ---------------------------------------------------------------------------
// 3 & 4. File previews (imported candidate & installed revision)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewQuery {
    path: String,
}

async fn preview_imported_skill_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, import_id_raw, candidate_id_raw)): Path<(String, String, String)>,
    Query(query): Query<PreviewQuery>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let import_id = parse_uuid(&import_id_raw)?;
    let candidate_id = parse_uuid(&candidate_id_raw)?;
    let runtime = require_runtime(&state)?;
    let store = state
        .object_store
        .as_deref()
        .ok_or(ImportError::Unavailable)?;
    let user_id_owned = user.id.clone();
    let req_path = query.path;
    let req_path_q = req_path.clone();

    let digest = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    let t_imports = qualified(&tx.schema, "tf_skill_imports");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT candidates FROM {t_imports} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&import_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(ImportError::NotFound)?;
                    let candidates: Value = row.get("candidates");
                    let cand_str = candidate_id.to_string();
                    let found_digest = candidates
                        .as_array()
                        .and_then(|arr| {
                            arr.iter()
                                .find(|c| c.get("id").and_then(Value::as_str) == Some(&cand_str))
                        })
                        .and_then(|c| c.pointer("/definition/package/manifest/files"))
                        .and_then(Value::as_array)
                        .and_then(|files| {
                            files
                                .iter()
                                .find(|f| f.get("path").and_then(Value::as_str) == Some(&req_path_q))
                        })
                        .and_then(|f| f.get("digest").and_then(Value::as_str))
                        .map(str::to_string)
                        .ok_or(ImportError::NotFound)?;
                    Ok::<_, ImportError>(found_digest)
                })
            },
        )
        .await?;

    let key = format!("workspaces/{workspace_id}/skills/blobs/{digest}");
    let bytes = store
        .read_bounded(&key, 5 * 1024 * 1024)
        .await
        .map_err(|_| ImportError::NotFound)?;
    let content = String::from_utf8_lossy(&bytes).into_owned();
    Ok(Json(json!({
        "path": req_path,
        "digest": digest,
        "size": bytes.len(),
        "content": content,
    })))
}

async fn preview_skill_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw, revision)): Path<(String, String, String)>,
    Query(query): Query<PreviewQuery>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
    if !is_sha256_hex(&revision) {
        return Err(ImportError::InvalidRequest("invalid-request"));
    }
    let runtime = require_runtime(&state)?;
    let store = state
        .object_store
        .as_deref()
        .ok_or(ImportError::Unavailable)?;
    let user_id_owned = user.id.clone();
    let req_path = query.path;
    let req_path_q = req_path.clone();

    let digest = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Read,
                    )
                    .await?;
                    let t_revs = qualified(&tx.schema, "tf_workspace_skill_revisions");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT definition FROM {t_revs} WHERE skill_id = $1 AND revision = $2"
                            ),
                            &[&skill_id, &revision],
                        )
                        .await?
                        .ok_or(ImportError::NotFound)?;
                    let def: Value = row.get("definition");
                    let found_digest = def
                        .pointer("/package/manifest/files")
                        .and_then(Value::as_array)
                        .and_then(|files| {
                            files
                                .iter()
                                .find(|f| f.get("path").and_then(Value::as_str) == Some(&req_path_q))
                        })
                        .and_then(|f| f.get("digest").and_then(Value::as_str))
                        .map(str::to_string)
                        .ok_or(ImportError::NotFound)?;
                    Ok::<_, ImportError>(found_digest)
                })
            },
        )
        .await?;

    let key = format!("workspaces/{workspace_id}/skills/blobs/{digest}");
    let bytes = store
        .read_bounded(&key, 5 * 1024 * 1024)
        .await
        .map_err(|_| ImportError::NotFound)?;
    let content = String::from_utf8_lossy(&bytes).into_owned();
    Ok(Json(json!({
        "path": req_path,
        "digest": digest,
        "size": bytes.len(),
        "content": content,
    })))
}

// ---------------------------------------------------------------------------
// 5. GET /skills/{skillId}/provenance
// ---------------------------------------------------------------------------

async fn read_skill_provenance_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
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
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Read,
                    )
                    .await?;
                    if tx.common_version < SKILL_PACKAGE_MIN_VERSION {
                        return Ok::<_, ImportError>(Value::Null);
                    }
                    let t_skills = qualified(&tx.schema, "tf_workspace_skills");
                    let t_prov = qualified(&tx.schema, "tf_skill_package_provenance");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT p.provenance \
                                 FROM {t_skills} s \
                                 JOIN {t_prov} p ON p.skill_id = s.id AND p.revision = COALESCE(s.active_revision, s.saved_revision) \
                                 WHERE s.id = $1"
                            ),
                            &[&skill_id],
                        )
                        .await?;
                    Ok(row.map(|r| r.get("provenance")).unwrap_or(Value::Null))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 6-12. Skill import lifecycle routes
// ---------------------------------------------------------------------------

async fn prepare_skill_update_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw, import_id_raw)): Path<(String, String, String)>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
    let import_id = parse_uuid(&import_id_raw)?;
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
                        LockMode::Write,
                    )
                    .await?;
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Manage,
                    )
                    .await?;
                    let t_skills = qualified(&tx.schema, "tf_workspace_skills");
                    let t_prov = qualified(&tx.schema, "tf_skill_package_provenance");
                    let t_imports = qualified(&tx.schema, "tf_skill_imports");
                    let prov_row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT s.version, p.provenance \
                                 FROM {t_skills} s \
                                 JOIN {t_prov} p ON p.skill_id = s.id AND p.revision = s.saved_revision \
                                 WHERE s.id = $1"
                            ),
                            &[&skill_id],
                        )
                        .await?
                        .ok_or(ImportError::Conflict("source-unsupported"))?;
                    let version: i32 = prov_row.get("version");
                    let prov: Value = prov_row.get("provenance");
                    let url = prov
                        .pointer("/source/submittedUrl")
                        .and_then(Value::as_str)
                        .filter(|u| u.starts_with("https://"))
                        .ok_or(ImportError::Conflict("source-unsupported"))?;
                    let input = json!({
                        "kind": "url",
                        "url": url,
                        "target": { "id": skill_id, "expectedVersion": version },
                    });
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_imports} (id, membership_id, status, input, sources, candidates, selected, expires_at) \
                                 VALUES ($1, $2, 'pending', $3, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, clock_timestamp() + interval '1 hour') \
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[&import_id, &actor.membership_id, &input],
                        )
                        .await?;
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT *, expires_at <= now() AS expired, \
                                        created_at::text AS created_at, expires_at::text AS expires_at \
                                 FROM {t_imports} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&import_id, &actor.membership_id],
                        )
                        .await?;
                    Ok::<_, ImportError>(format_import_row(&row))
                })
            },
        )
        .await?;

    Ok(Json(view))
}

async fn prepare_skill_procedure_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, import_id_raw)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let import_id = parse_uuid(&import_id_raw)?;
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(ImportError::InvalidRequest("invalid-request"))?;
    let _desc = body
        .get("description")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(ImportError::InvalidRequest("invalid-request"))?;

    let candidate_id = Uuid::new_v4();
    let revision = hex::encode(Sha256::digest(body.to_string().as_bytes()));
    let candidates = json!([{
        "id": candidate_id,
        "path": name,
        "revision": revision,
        "definition": body,
    }]);
    let input = json!({ "kind": "manual" });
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
                        LockMode::Write,
                    )
                    .await?;
                    let t_imports = qualified(&tx.schema, "tf_skill_imports");
                    let selected = json!([candidate_id]);
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_imports} (id, membership_id, status, input, sources, candidates, selected, expires_at) \
                                 VALUES ($1, $2, 'ready', $3, '[]'::jsonb, $4, $5, clock_timestamp() + interval '1 hour') \
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[
                                &import_id,
                                &actor.membership_id,
                                &input,
                                &candidates,
                                &selected,
                            ],
                        )
                        .await?;
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT *, expires_at <= now() AS expired, \
                                        created_at::text AS created_at, expires_at::text AS expires_at \
                                 FROM {t_imports} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&import_id, &actor.membership_id],
                        )
                        .await?;
                    Ok::<_, ImportError>(format_import_row(&row))
                })
            },
        )
        .await?;

    Ok(Json(view))
}

async fn prepare_skill_import_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, import_id_raw)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let import_id = parse_uuid(&import_id_raw)?;
    let kind = body.get("kind").and_then(Value::as_str).unwrap_or("");
    let url = body.get("url").and_then(Value::as_str).unwrap_or("");
    if kind != "url" || url.is_empty() {
        return Err(ImportError::InvalidRequest("source-unsupported"));
    }
    if !url.starts_with("https://") {
        return Err(ImportError::InvalidRequest("source-not-https"));
    }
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
                        LockMode::Write,
                    )
                    .await?;
                    let t_imports = qualified(&tx.schema, "tf_skill_imports");
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT membership_id, input FROM {t_imports} WHERE id = $1"
                            ),
                            &[&import_id],
                        )
                        .await?
                    {
                        let prev_member: Uuid = prev.get("membership_id");
                        if prev_member != actor.membership_id {
                            return Err(ImportError::NotFound);
                        }
                        let prev_input: Value = prev.get("input");
                        if prev_input != body {
                            return Err(ImportError::Conflict("import-conflict"));
                        }
                    } else {
                        let pending: i64 = tx
                            .tx
                            .client()
                            .query_one(
                                &format!(
                                    "SELECT count(*)::bigint AS c FROM {t_imports} \
                                     WHERE membership_id = $1 \
                                       AND status IN ('pending','preparing','discovered','pending-review','reviewing','ready') \
                                       AND expires_at > now()"
                                ),
                                &[&actor.membership_id],
                            )
                            .await?
                            .get("c");
                        if pending >= MAX_PENDING_IMPORTS {
                            return Err(ImportError::InvalidRequest("package-limit"));
                        }
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_imports} (id, membership_id, status, input, sources, candidates, selected, expires_at) \
                                     VALUES ($1, $2, 'pending', $3, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, clock_timestamp() + interval '1 hour')"
                                ),
                                &[&import_id, &actor.membership_id, &body],
                            )
                            .await?;
                    }
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT *, expires_at <= now() AS expired, \
                                        created_at::text AS created_at, expires_at::text AS expires_at \
                                 FROM {t_imports} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&import_id, &actor.membership_id],
                        )
                        .await?;
                    Ok::<_, ImportError>(format_import_row(&row))
                })
            },
        )
        .await?;

    Ok(Json(view))
}

async fn read_skill_import_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, import_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let import_id = parse_uuid(&import_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let view = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    let t_imports = qualified(&tx.schema, "tf_skill_imports");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT *, expires_at <= now() AS expired, \
                                        created_at::text AS created_at, expires_at::text AS expires_at \
                                 FROM {t_imports} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&import_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(ImportError::NotFound)?;
                    Ok::<_, ImportError>(format_import_row(&row))
                })
            },
        )
        .await?;

    Ok(Json(view))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SelectionBody {
    selected: Vec<Uuid>,
}

async fn select_skill_import_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, import_id_raw)): Path<(String, String)>,
    Json(body): Json<SelectionBody>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let import_id = parse_uuid(&import_id_raw)?;
    if body.selected.is_empty() {
        return Err(ImportError::InvalidRequest("invalid-request"));
    }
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
                        LockMode::Write,
                    )
                    .await?;
                    let t_imports = qualified(&tx.schema, "tf_skill_imports");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "UPDATE {t_imports} SET selected = $3, status = 'pending-review' \
                                 WHERE id = $1 AND membership_id = $2 AND expires_at > now() \
                                   AND status IN ('discovered', 'ready', 'pending-review') \
                                 RETURNING *, expires_at <= now() AS expired, \
                                           created_at::text AS created_at, expires_at::text AS expires_at"
                            ),
                            &[&import_id, &actor.membership_id, &body.selected],
                        )
                        .await?
                        .ok_or(ImportError::Conflict("import-not-ready"))?;
                    Ok::<_, ImportError>(format_import_row(&row))
                })
            },
        )
        .await?;

    Ok(Json(view))
}

async fn cancel_skill_import_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, import_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let import_id = parse_uuid(&import_id_raw)?;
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
                        LockMode::Write,
                    )
                    .await?;
                    let t_imports = qualified(&tx.schema, "tf_skill_imports");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "UPDATE {t_imports} SET status = 'cancelled' \
                                 WHERE id = $1 AND membership_id = $2 \
                                 RETURNING *, expires_at <= now() AS expired, \
                                           created_at::text AS created_at, expires_at::text AS expires_at"
                            ),
                            &[&import_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(ImportError::NotFound)?;
                    Ok::<_, ImportError>(format_import_row(&row))
                })
            },
        )
        .await?;

    Ok(Json(view))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImportDecisionBody {
    decision: String,
    #[serde(default)]
    selected: Option<Vec<Uuid>>,
}

async fn approve_skill_import_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, import_id_raw)): Path<(String, String)>,
    Json(body): Json<ImportDecisionBody>,
) -> Result<Json<Value>, ImportError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let import_id = parse_uuid(&import_id_raw)?;
    if !matches!(body.decision.as_str(), "approve" | "decline") {
        return Err(ImportError::InvalidRequest("invalid-request"));
    }
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let receipts = runtime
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
                    let t_imports = qualified(&tx.schema, "tf_skill_imports");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT status, candidates, selected, expires_at <= now() AS expired \
                                 FROM {t_imports} WHERE id = $1 AND membership_id = $2 FOR UPDATE"
                            ),
                            &[&import_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(ImportError::NotFound)?;
                    let expired: bool = row.get("expired");
                    let status: String = row.get("status");
                    if expired {
                        return Err(ImportError::Conflict("import-expired"));
                    }
                    if body.decision == "decline" {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_imports} SET status = 'cancelled' WHERE id = $1"
                                ),
                                &[&import_id],
                            )
                            .await?;
                        return Ok::<_, ImportError>(Vec::new());
                    }
                    if status != "ready" {
                        return Err(ImportError::Conflict("import-not-ready"));
                    }

                    let candidates: Value = row.get("candidates");
                    let selected: Vec<Uuid> = body.selected.unwrap_or_else(|| {
                        serde_json::from_value(row.get::<_, Value>("selected")).unwrap_or_default()
                    });
                    let t_skills = qualified(&tx.schema, "tf_workspace_skills");
                    let t_revs = qualified(&tx.schema, "tf_workspace_skill_revisions");
                    let t_person = qualified(&tx.schema, "tf_skill_person_grants");
                    let mut out = Vec::new();

                    for cid in selected {
                        let cid_str = cid.to_string();
                        let Some(cand) = candidates.as_array().and_then(|arr| {
                            arr.iter()
                                .find(|c| c.get("id").and_then(Value::as_str) == Some(&cid_str))
                        }) else {
                            continue;
                        };
                        let def = cand.get("definition").cloned().unwrap_or(json!({}));
                        let rev = cand
                            .get("revision")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .unwrap_or_else(|| hex::encode(Sha256::digest(def.to_string().as_bytes())));
                        let skill_id = Uuid::new_v4();
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_skills} (id, creator_id, version, saved_revision, active_revision, enabled) \
                                     VALUES ($1, $2, 1, $3, $3, true)"
                                ),
                                &[&skill_id, &actor.membership_id, &rev],
                            )
                            .await?;
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_revs} (skill_id, revision, definition) VALUES ($1, $2, $3) \
                                     ON CONFLICT DO NOTHING"
                                ),
                                &[&skill_id, &rev, &def],
                            )
                            .await?;
                        for perm in ["read", "use", "manage"] {
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "INSERT INTO {t_person} (skill_id, membership_id, permission) \
                                         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                                    ),
                                    &[&skill_id, &actor.membership_id, &perm],
                                )
                                .await?;
                        }
                        out.push(json!({
                            "id": skill_id,
                            "version": 1,
                            "savedRevision": rev,
                            "activeRevision": rev,
                            "enabled": true,
                        }));
                    }

                    tx.tx
                        .client()
                        .execute(
                            &format!("UPDATE {t_imports} SET status = 'completed' WHERE id = $1"),
                            &[&import_id],
                        )
                        .await?;
                    Ok(out)
                })
            },
        )
        .await?;

    Ok(Json(Value::Array(receipts)))
}
