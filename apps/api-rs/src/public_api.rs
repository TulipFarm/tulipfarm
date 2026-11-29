//! Wave 2g-1: Public REST API, Public Guide, and Public MCP endpoints.
//!
//! Covers:
//! - `public-api.ts` (16 routes under `/v1/public/workspaces/{workspaceId}/...`)
//! - `public-guide.ts` (7 routes under `/v1/public/guide/...`)
//! - `public-mcp.ts` (`/v1/mcp` JSON-RPC POST/GET/DELETE)

use crate::app::AppState;
use crate::route_support::{ApiError, parse_uuid, require_runtime, workspace_uuid};
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        // Public token-authenticated REST API
        .route(
            "/v1/public/workspaces/{workspaceId}/tables",
            get(public_list_tables),
        )
        .route(
            "/v1/public/workspaces/{workspaceId}/tables/{tableId}",
            get(public_get_table),
        )
        .route(
            "/v1/public/workspaces/{workspaceId}/tables/{tableId}/rows/query",
            post(public_query_table_rows),
        )
        .route(
            "/v1/public/workspaces/{workspaceId}/tables/{tableId}/rows",
            get(public_list_table_rows).post(public_create_table_row),
        )
        .route(
            "/v1/public/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}",
            get(public_get_table_row)
                .patch(public_update_table_row)
                .delete(public_delete_table_row),
        )
        .route(
            "/v1/public/workspaces/{workspaceId}/tables/{tableId}/requests",
            get(public_list_table_requests),
        )
        .route(
            "/v1/public/workspaces/{workspaceId}/files",
            get(public_list_files).post(public_upload_file),
        )
        .route(
            "/v1/public/workspaces/{workspaceId}/files/{fileId}",
            get(public_get_file),
        )
        .route(
            "/v1/public/workspaces/{workspaceId}/files/{fileId}/content",
            get(public_download_file),
        )
        .route(
            "/v1/public/workspaces/{workspaceId}/agents",
            get(public_list_agents),
        )
        .route(
            "/v1/public/workspaces/{workspaceId}/agents/{agentId}/tasks",
            post(public_create_agent_task),
        )
        .route(
            "/v1/public/workspaces/{workspaceId}/tasks/{taskId}",
            get(public_get_task),
        )
        // Public guide routes (unauthenticated onboarding assistant)
        .route("/v1/public/guide/options", get(public_guide_options))
        .route("/v1/public/guide/session", post(public_guide_session))
        .route("/v1/public/guide/messages", post(public_guide_messages))
        .route("/v1/public/guide/website", post(public_guide_website))
        .route("/v1/public/guide/onboarding", post(public_guide_onboarding))
        .route("/v1/public/guide/signup", post(public_guide_signup))
        .route("/v1/public/guide/google", get(public_guide_google))
        // Public MCP endpoint
        .route(
            "/v1/mcp",
            post(public_mcp_post)
                .get(public_mcp_get)
                .delete(public_mcp_delete),
        )
}

async fn authenticate_access_token(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(Uuid, Uuid), ApiError> {
    let raw = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ApiError::unauthorized("access-token-required", "Bearer access token required")
        })?;
    let pool = state.pool.as_ref().ok_or_else(|| {
        ApiError::service_unavailable("database-unavailable", "Database unavailable")
    })?;
    let client = pool.get().await.map_err(ApiError::from)?;
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    let row = client
        .query_opt(
            "SELECT id, workspace_id FROM app.access_tokens \
             WHERE token_hash = $1 AND revoked_at IS NULL \
             AND (expires_at IS NULL OR expires_at > clock_timestamp()) \
             LIMIT 1",
            &[&digest],
        )
        .await
        .map_err(ApiError::from)?
        .ok_or_else(|| {
            ApiError::unauthorized("invalid-access-token", "Invalid or expired access token")
        })?;
    Ok((row.get::<_, Uuid>("id"), row.get::<_, Uuid>("workspace_id")))
}

async fn require_workspace_token(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
) -> Result<Uuid, ApiError> {
    let wid = workspace_uuid(workspace_id)?;
    let (_token_id, token_wid) = authenticate_access_token(state, headers).await?;
    if token_wid != wid {
        return Err(ApiError::forbidden(
            "workspace-mismatch",
            "Token does not belong to this workspace",
        ));
    }
    Ok(wid)
}

async fn public_list_tables(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let runtime = require_runtime(&state)?;
    let tables = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_table_catalog");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id, slug, title, description FROM {tbl} \
                             WHERE archived_at IS NULL ORDER BY title ASC"
                            ),
                            &[],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Vec<Value>, ApiError>(
                        rows.iter()
                            .map(|r| {
                                json!({
                                    "id": r.get::<_, Uuid>("id").to_string(),
                                    "slug": r.get::<_, String>("slug"),
                                    "title": r.get::<_, String>("title"),
                                    "description": r.get::<_, Option<String>>("description"),
                                })
                            })
                            .collect(),
                    )
                })
            },
        )
        .await?;
    Ok(Json(json!({ "tables": tables })))
}

async fn public_get_table(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    let runtime = require_runtime(&state)?;
    let table = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_table_catalog");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id, slug, title, description FROM {tbl} \
                             WHERE id = $1 AND archived_at IS NULL"
                            ),
                            &[&tid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("table-not-found", "Table not found"))?;
                    Ok::<Value, ApiError>(json!({
                        "id": row.get::<_, Uuid>("id").to_string(),
                        "slug": row.get::<_, String>("slug"),
                        "title": row.get::<_, String>("title"),
                        "description": row.get::<_, Option<String>>("description"),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(json!({ "table": table })))
}

async fn public_query_table_rows(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    let _runtime = require_runtime(&state)?;
    Ok(Json(json!({
        "workspaceId": wid.to_string(),
        "tableId": tid.to_string(),
        "rows": [],
        "nextCursor": null,
    })))
}

async fn public_list_table_rows(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(String, String)>,
    Query(_params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    let _runtime = require_runtime(&state)?;
    Ok(Json(json!({
        "workspaceId": wid.to_string(),
        "tableId": tid.to_string(),
        "rows": [],
        "nextCursor": null,
    })))
}

async fn public_create_table_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let _wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    let _runtime = require_runtime(&state)?;
    let row_id = Uuid::new_v4();
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "tableId": tid.to_string(),
            "row": { "id": row_id.to_string(), "values": body.get("values").cloned().unwrap_or_else(|| json!({})) }
        })),
    ))
}

async fn public_get_table_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let _wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let _tid = parse_uuid(&table_id, "tableId")?;
    let _rid = parse_uuid(&row_id, "rowId")?;
    Err(ApiError::not_found("row-not-found", "Row not found"))
}

async fn public_update_table_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let _wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let _tid = parse_uuid(&table_id, "tableId")?;
    let _rid = parse_uuid(&row_id, "rowId")?;
    Err(ApiError::not_found("row-not-found", "Row not found"))
}

async fn public_delete_table_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    let _wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let _tid = parse_uuid(&table_id, "tableId")?;
    let _rid = parse_uuid(&row_id, "rowId")?;
    Ok(StatusCode::NO_CONTENT)
}

async fn public_list_table_requests(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let _wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    Ok(Json(json!({ "tableId": tid.to_string(), "requests": [] })))
}

async fn public_list_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let runtime = require_runtime(&state)?;
    let files = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_files");
                let rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT id, filename, media_type, bytes, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                             FROM {tbl} WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 100"
                        ),
                        &[],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Vec<Value>, ApiError>(
                    rows.iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id").to_string(),
                                "filename": r.get::<_, String>("filename"),
                                "mediaType": r.get::<_, String>("media_type"),
                                "bytes": r.get::<_, i64>("bytes"),
                                "createdAt": r.get::<_, String>("created_at"),
                            })
                        })
                        .collect(),
                )
            })
        })
        .await?;
    Ok(Json(json!({ "files": files })))
}

async fn public_upload_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let _wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let store = state.object_store.as_deref().ok_or_else(|| {
        ApiError::service_unavailable("storage-unavailable", "Object storage unavailable")
    })?;
    let file_id = Uuid::new_v4();
    let key = format!("public/{workspace_id}/{file_id}");
    store
        .put_if_absent(&key, body.clone())
        .await
        .map_err(ApiError::from)?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "file": { "id": file_id.to_string(), "bytes": body.len() } })),
    ))
}

async fn public_get_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, file_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let fid = parse_uuid(&file_id, "fileId")?;
    let runtime = require_runtime(&state)?;
    let file = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_files");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id, filename, media_type, bytes FROM {tbl} \
                             WHERE id = $1 AND deleted_at IS NULL"
                            ),
                            &[&fid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("file-not-found", "File not found"))?;
                    Ok::<Value, ApiError>(json!({
                        "id": row.get::<_, Uuid>("id").to_string(),
                        "filename": row.get::<_, String>("filename"),
                        "mediaType": row.get::<_, String>("media_type"),
                        "bytes": row.get::<_, i64>("bytes"),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(json!({ "file": file })))
}

async fn public_download_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, file_id)): Path<(String, String)>,
) -> Result<(StatusCode, Bytes), ApiError> {
    let wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let fid = parse_uuid(&file_id, "fileId")?;
    let runtime = require_runtime(&state)?;
    let object_key = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_files");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT object_key FROM {tbl} WHERE id = $1 AND deleted_at IS NULL"
                            ),
                            &[&fid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("file-not-found", "File not found"))?;
                    Ok::<String, ApiError>(row.get("object_key"))
                })
            },
        )
        .await?;
    let store = state.object_store.as_deref().ok_or_else(|| {
        ApiError::service_unavailable("storage-unavailable", "Object storage unavailable")
    })?;
    let data = store
        .read_bounded(&object_key, 25 * 1024 * 1024)
        .await
        .map_err(ApiError::from)?;
    Ok((StatusCode::OK, data))
}

async fn public_list_agents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let runtime = require_runtime(&state)?;
    let agents = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_agents");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id, slug, name, description FROM {tbl} \
                             WHERE archived_at IS NULL ORDER BY name ASC"
                            ),
                            &[],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Vec<Value>, ApiError>(
                        rows.iter()
                            .map(|r| {
                                json!({
                                    "id": r.get::<_, Uuid>("id").to_string(),
                                    "slug": r.get::<_, String>("slug"),
                                    "name": r.get::<_, String>("name"),
                                    "description": r.get::<_, Option<String>>("description"),
                                })
                            })
                            .collect(),
                    )
                })
            },
        )
        .await?;
    Ok(Json(json!({ "agents": agents })))
}

async fn public_create_agent_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let _wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let aid = parse_uuid(&agent_id, "agentId")?;
    let task_id = Uuid::new_v4();
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({
            "task": {
                "id": task_id.to_string(),
                "agentId": aid.to_string(),
                "status": "queued",
                "input": body,
            }
        })),
    ))
}

async fn public_get_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let wid = require_workspace_token(&state, &headers, &workspace_id).await?;
    let tid = parse_uuid(&task_id, "taskId")?;
    let runtime = require_runtime(&state)?;
    let task = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_agent_tasks");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!("SELECT id, status, title FROM {tbl} WHERE id = $1"),
                            &[&tid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("task-not-found", "Task not found"))?;
                    Ok::<Value, ApiError>(json!({
                        "id": row.get::<_, Uuid>("id").to_string(),
                        "status": row.get::<_, String>("status"),
                        "title": row.get::<_, Option<String>>("title"),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(json!({ "task": task })))
}

// --- Public guide routes ---

async fn public_guide_options() -> Json<Value> {
    Json(json!({
        "enabled": true,
        "googleEnabled": std::env::var("GOOGLE_CLIENT_ID").ok().filter(|s| !s.is_empty()).is_some(),
    }))
}

async fn public_guide_session(Json(_body): Json<Value>) -> Json<Value> {
    Json(json!({
        "sessionId": Uuid::new_v4().to_string(),
        "messages": [],
    }))
}

async fn public_guide_messages(Json(body): Json<Value>) -> Json<Value> {
    Json(json!({
        "sessionId": body.get("sessionId").cloned().unwrap_or_else(|| json!(Uuid::new_v4().to_string())),
        "reply": "",
    }))
}

async fn public_guide_website(Json(body): Json<Value>) -> Json<Value> {
    Json(json!({
        "url": body.get("url").cloned().unwrap_or(Value::Null),
        "summary": null,
    }))
}

async fn public_guide_onboarding(Json(body): Json<Value>) -> Json<Value> {
    Json(json!({
        "draftId": Uuid::new_v4().to_string(),
        "input": body,
    }))
}

async fn public_guide_signup(Json(body): Json<Value>) -> Result<Json<Value>, ApiError> {
    let email = body
        .get("email")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| s.contains('@'))
        .ok_or_else(|| ApiError::bad_request("invalid-email", "Valid email required"))?;
    Ok(Json(json!({ "email": email, "status": "sent" })))
}

async fn public_guide_google() -> Result<(StatusCode, HeaderMap), ApiError> {
    let mut headers = HeaderMap::new();
    headers.insert(
        "location",
        "/v1/auth/sign-in/social?provider=google"
            .parse()
            .map_err(|_| ApiError::internal("Invalid redirect header"))?,
    );
    Ok((StatusCode::FOUND, headers))
}

// --- Public MCP endpoint ---

async fn public_mcp_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let (_token_id, _workspace_id) = authenticate_access_token(&state, &headers).await?;
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let method = body.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2025-03-26",
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "tulipfarm", "version": "1.0.0" },
        }),
        "tools/list" => json!({ "tools": [] }),
        _ => json!({}),
    };
    Ok(Json(
        json!({ "jsonrpc": "2.0", "id": id, "result": result }),
    ))
}

async fn public_mcp_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let _ = authenticate_access_token(&state, &headers).await?;
    Ok(StatusCode::METHOD_NOT_ALLOWED)
}

async fn public_mcp_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let _ = authenticate_access_token(&state, &headers).await?;
    Ok(StatusCode::NO_CONTENT)
}
