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
use chrono::Utc;
use serde_json::{Value, json};
use std::collections::HashMap;
use tulipfarm_access::quote_ident;
use tulipfarm_auth::access_token::{
    AccessTokenScope, TokenPrincipal, bearer_value, verify_access_token,
};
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
) -> Result<TokenPrincipal, ApiError> {
    let auth_header = headers.get("authorization").and_then(|v| v.to_str().ok());
    let raw = bearer_value(auth_header).ok_or_else(|| {
        ApiError::unauthorized("access-token-required", "Bearer access token required")
    })?;
    let pool = state.pool.as_ref().ok_or_else(|| {
        ApiError::service_unavailable("database-unavailable", "Database unavailable")
    })?;
    let client = pool.get().await.map_err(ApiError::from)?;
    let principal = verify_access_token(&**client, raw, Utc::now())
        .await
        .map_err(|err| match err {
            tulipfarm_auth::AuthError::ExternalAccessDisabled => ApiError::forbidden(
                "external-access-disabled",
                "External access is disabled for this workspace",
            ),
            _ => ApiError::unauthorized("invalid-access-token", "Invalid or expired access token"),
        })?;
    let _ = client
        .execute(
            "UPDATE app.access_tokens SET last_used_at = clock_timestamp() WHERE id = $1",
            &[&principal.token_id],
        )
        .await;
    Ok(principal)
}

async fn require_workspace_token(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    required_scope: AccessTokenScope,
) -> Result<(Uuid, TokenPrincipal), ApiError> {
    let wid = workspace_uuid(workspace_id)?;
    let principal = authenticate_access_token(state, headers).await?;
    if principal.workspace_id != wid {
        return Err(ApiError::forbidden(
            "workspace-mismatch",
            "Token does not belong to this workspace",
        ));
    }
    if !principal.scopes.contains(&required_scope) {
        return Err(ApiError::forbidden(
            "insufficient-scope",
            format!(
                "Token is missing required scope {}",
                required_scope.as_str()
            ),
        ));
    }
    Ok((wid, principal))
}

fn check_table_access(principal: &TokenPrincipal, table_id: Uuid) -> Result<(), ApiError> {
    if let Some(allowed) = &principal.table_ids
        && !allowed.contains(&table_id)
    {
        return Err(ApiError::forbidden(
            "table-access-denied",
            "Token does not grant access to this table",
        ));
    }
    Ok(())
}

async fn resolve_physical_table(
    client: &tokio_postgres::Client,
    schema: &str,
    table_id: Uuid,
) -> Result<(String, Value), ApiError> {
    let tbl = qualified(schema, "tf_table_catalog");
    let row = client
        .query_opt(
            &format!(
                "SELECT physical_table, applied_definition FROM {tbl} \
                 WHERE id = $1 AND archived_at IS NULL"
            ),
            &[&table_id],
        )
        .await
        .map_err(ApiError::from)?
        .ok_or_else(|| ApiError::not_found("table-not-found", "Table not found"))?;
    Ok((
        row.get::<_, String>("physical_table"),
        row.get::<_, Option<Value>>("applied_definition")
            .unwrap_or_else(|| json!({})),
    ))
}

async fn public_list_tables(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (wid, principal) = require_workspace_token(
        &state,
        &headers,
        &workspace_id,
        AccessTokenScope::TablesRead,
    )
    .await?;
    let runtime = require_runtime(&state)?;
    let allowed_tables = principal.table_ids.clone();
    let tables = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let allowed_tables = allowed_tables.clone();
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_table_catalog");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id, physical_table, display_name, applied_definition \
                                 FROM {tbl} WHERE archived_at IS NULL ORDER BY display_name ASC"
                            ),
                            &[],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Vec<Value>, ApiError>(
                        rows.iter()
                            .filter(|r| {
                                let id: Uuid = r.get("id");
                                allowed_tables
                                    .as_ref()
                                    .is_none_or(|allowed| allowed.contains(&id))
                            })
                            .map(|r| {
                                let def: Value = r
                                    .get::<_, Option<Value>>("applied_definition")
                                    .unwrap_or_else(|| json!({}));
                                json!({
                                    "id": r.get::<_, Uuid>("id").to_string(),
                                    "physicalTable": r.get::<_, String>("physical_table"),
                                    "name": r.get::<_, String>("display_name"),
                                    "description": def.get("description").cloned().unwrap_or(Value::Null),
                                    "fields": def.get("fields").cloned().unwrap_or_else(|| json!([])),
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
    let (wid, principal) = require_workspace_token(
        &state,
        &headers,
        &workspace_id,
        AccessTokenScope::TablesRead,
    )
    .await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    check_table_access(&principal, tid)?;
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
                                "SELECT id, physical_table, display_name, applied_definition \
                                 FROM {tbl} WHERE id = $1 AND archived_at IS NULL"
                            ),
                            &[&tid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("table-not-found", "Table not found"))?;
                    let def: Value = row
                        .get::<_, Option<Value>>("applied_definition")
                        .unwrap_or_else(|| json!({}));
                    Ok::<Value, ApiError>(json!({
                        "id": row.get::<_, Uuid>("id").to_string(),
                        "physicalTable": row.get::<_, String>("physical_table"),
                        "name": row.get::<_, String>("display_name"),
                        "description": def.get("description").cloned().unwrap_or(Value::Null),
                        "fields": def.get("fields").cloned().unwrap_or_else(|| json!([])),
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
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let (wid, principal) = require_workspace_token(
        &state,
        &headers,
        &workspace_id,
        AccessTokenScope::TablesRead,
    )
    .await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    check_table_access(&principal, tid)?;
    let limit = body
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(50)
        .clamp(1, 200);
    let offset = body
        .get("offset")
        .and_then(|v| v.as_i64())
        .unwrap_or(0)
        .max(0);
    let runtime = require_runtime(&state)?;
    let rows = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let (physical_table, _) =
                        resolve_physical_table(tx.tx.client(), &tx.schema, tid).await?;
                    let fq = qualified(&tx.schema, &physical_table);
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT to_jsonb(t.*) AS row_json FROM {fq} t \
                                 ORDER BY t.id ASC LIMIT $1 OFFSET $2"
                            ),
                            &[&limit, &offset],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Vec<Value>, ApiError>(
                        rows.into_iter()
                            .map(|r| r.get::<_, Value>("row_json"))
                            .collect(),
                    )
                })
            },
        )
        .await?;
    Ok(Json(json!({
        "workspaceId": wid.to_string(),
        "tableId": tid.to_string(),
        "rows": rows,
        "nextCursor": null,
    })))
}

async fn public_list_table_rows(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(String, String)>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let limit = params
        .get("limit")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(50);
    let offset = params
        .get("offset")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0);
    public_query_table_rows(
        State(state),
        headers,
        Path((workspace_id, table_id)),
        Json(json!({ "limit": limit, "offset": offset })),
    )
    .await
}

async fn public_create_table_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let (wid, principal) = require_workspace_token(
        &state,
        &headers,
        &workspace_id,
        AccessTokenScope::TablesWrite,
    )
    .await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    check_table_access(&principal, tid)?;
    let values = body
        .get("values")
        .and_then(|v| v.as_object())
        .cloned()
        .or_else(|| body.as_object().cloned())
        .unwrap_or_default();
    let runtime = require_runtime(&state)?;
    let row = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let values = values.clone();
                Box::pin(async move {
                    let (physical_table, def) =
                        resolve_physical_table(tx.tx.client(), &tx.schema, tid).await?;
                    let fq = qualified(&tx.schema, &physical_table);
                    let row_id = Uuid::new_v4();
                    let allowed_cols: std::collections::HashSet<String> = def
                        .get("fields")
                        .and_then(|f| f.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|f| {
                                    f.get("columnName")
                                        .or_else(|| f.get("name"))
                                        .and_then(|v| v.as_str())
                                        .map(str::to_string)
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let mut cols = vec!["\"id\"".to_string()];
                    let mut vals = vec!["$1::uuid".to_string()];
                    let mut json_vals: Vec<String> = Vec::new();
                    let mut idx = 2usize;
                    for (k, v) in &values {
                        if allowed_cols.contains(k) {
                            cols.push(quote_ident(k));
                            vals.push(format!("${idx}::text"));
                            json_vals.push(match v {
                                Value::String(s) => s.clone(),
                                Value::Null => String::new(),
                                other => other.to_string(),
                            });
                            idx += 1;
                        }
                    }
                    let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                        Vec::with_capacity(1 + json_vals.len());
                    params.push(&row_id);
                    for s in &json_vals {
                        params.push(s);
                    }
                    let inserted = tx
                        .tx
                        .query_one(
                            &format!(
                                "INSERT INTO {fq} ({}) VALUES ({}) RETURNING to_jsonb({fq}.*) AS row_json",
                                cols.join(", "),
                                vals.join(", ")
                            ),
                            &params,
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Value, ApiError>(inserted.get("row_json"))
                })
            },
        )
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "tableId": tid.to_string(), "row": row })),
    ))
}

async fn public_get_table_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let (wid, principal) = require_workspace_token(
        &state,
        &headers,
        &workspace_id,
        AccessTokenScope::TablesRead,
    )
    .await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    let rid = parse_uuid(&row_id, "rowId")?;
    check_table_access(&principal, tid)?;
    let runtime = require_runtime(&state)?;
    let row = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let (physical_table, _) =
                        resolve_physical_table(tx.tx.client(), &tx.schema, tid).await?;
                    let fq = qualified(&tx.schema, &physical_table);
                    let r = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT to_jsonb(t.*) AS row_json FROM {fq} t WHERE t.id = $1"
                            ),
                            &[&rid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("row-not-found", "Row not found"))?;
                    Ok::<Value, ApiError>(r.get("row_json"))
                })
            },
        )
        .await?;
    Ok(Json(json!({ "tableId": tid.to_string(), "row": row })))
}

async fn public_update_table_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let (wid, principal) = require_workspace_token(
        &state,
        &headers,
        &workspace_id,
        AccessTokenScope::TablesWrite,
    )
    .await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    let rid = parse_uuid(&row_id, "rowId")?;
    check_table_access(&principal, tid)?;
    let values = body
        .get("values")
        .and_then(|v| v.as_object())
        .cloned()
        .or_else(|| body.as_object().cloned())
        .unwrap_or_default();
    let runtime = require_runtime(&state)?;
    let row = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let values = values.clone();
                Box::pin(async move {
                    let (physical_table, def) =
                        resolve_physical_table(tx.tx.client(), &tx.schema, tid).await?;
                    let fq = qualified(&tx.schema, &physical_table);
                    let allowed_cols: std::collections::HashSet<String> = def
                        .get("fields")
                        .and_then(|f| f.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|f| {
                                    f.get("columnName")
                                        .or_else(|| f.get("name"))
                                        .and_then(|v| v.as_str())
                                        .map(str::to_string)
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let mut sets = Vec::new();
                    let mut json_vals: Vec<String> = Vec::new();
                    let mut idx = 2usize;
                    for (k, v) in &values {
                        if allowed_cols.contains(k) {
                            sets.push(format!("{} = ${idx}::text", quote_ident(k)));
                            json_vals.push(match v {
                                Value::String(s) => s.clone(),
                                Value::Null => String::new(),
                                other => other.to_string(),
                            });
                            idx += 1;
                        }
                    }
                    if sets.is_empty() {
                        let r = tx
                            .tx
                            .query_opt(
                                &format!("SELECT to_jsonb(t.*) AS row_json FROM {fq} t WHERE t.id = $1"),
                                &[&rid],
                            )
                            .await
                            .map_err(ApiError::from)?
                            .ok_or_else(|| ApiError::not_found("row-not-found", "Row not found"))?;
                        return Ok::<Value, ApiError>(r.get("row_json"));
                    }
                    let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                        Vec::with_capacity(1 + json_vals.len());
                    params.push(&rid);
                    for s in &json_vals {
                        params.push(s);
                    }
                    let updated = tx
                        .tx
                        .query_opt(
                            &format!(
                                "UPDATE {fq} SET {} WHERE id = $1 RETURNING to_jsonb({fq}.*) AS row_json",
                                sets.join(", ")
                            ),
                            &params,
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("row-not-found", "Row not found"))?;
                    Ok::<Value, ApiError>(updated.get("row_json"))
                })
            },
        )
        .await?;
    Ok(Json(json!({ "tableId": tid.to_string(), "row": row })))
}

async fn public_delete_table_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    let (wid, principal) = require_workspace_token(
        &state,
        &headers,
        &workspace_id,
        AccessTokenScope::TablesWrite,
    )
    .await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    let rid = parse_uuid(&row_id, "rowId")?;
    check_table_access(&principal, tid)?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let (physical_table, _) =
                        resolve_physical_table(tx.tx.client(), &tx.schema, tid).await?;
                    let fq = qualified(&tx.schema, &physical_table);
                    let deleted = tx
                        .tx
                        .execute(&format!("DELETE FROM {fq} WHERE id = $1"), &[&rid])
                        .await
                        .map_err(ApiError::from)?;
                    if deleted == 0 {
                        return Err(ApiError::not_found("row-not-found", "Row not found"));
                    }
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn public_list_table_requests(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let (wid, principal) = require_workspace_token(
        &state,
        &headers,
        &workspace_id,
        AccessTokenScope::TablesRead,
    )
    .await?;
    let tid = parse_uuid(&table_id, "tableId")?;
    check_table_access(&principal, tid)?;
    let runtime = require_runtime(&state)?;
    let requests = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_table_requests");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id, status, kind, \
                                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                                 FROM {tbl} WHERE table_id = $1 ORDER BY created_at DESC LIMIT 100"
                            ),
                            &[&tid],
                        )
                        .await
                        .unwrap_or_default();
                    Ok::<Vec<Value>, ApiError>(
                        rows.iter()
                            .map(|r| {
                                json!({
                                    "id": r.get::<_, Uuid>("id").to_string(),
                                    "status": r.get::<_, String>("status"),
                                    "kind": r.get::<_, String>("kind"),
                                    "createdAt": r.get::<_, String>("created_at"),
                                })
                            })
                            .collect(),
                    )
                })
            },
        )
        .await?;
    Ok(Json(
        json!({ "tableId": tid.to_string(), "requests": requests }),
    ))
}

async fn public_list_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (wid, _) =
        require_workspace_token(&state, &headers, &workspace_id, AccessTokenScope::FilesRead)
            .await?;
    let runtime = require_runtime(&state)?;
    let files = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_files");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id, kind, name, media_type, size, \
                                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                                 FROM {tbl} WHERE trashed_at IS NULL AND deleting_at IS NULL \
                                 ORDER BY created_at DESC LIMIT 100"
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
                                    "kind": r.get::<_, String>("kind"),
                                    "name": r.get::<_, String>("name"),
                                    "mediaType": r.get::<_, Option<String>>("media_type"),
                                    "size": r.get::<_, Option<i32>>("size"),
                                    "createdAt": r.get::<_, String>("created_at"),
                                })
                            })
                            .collect(),
                    )
                })
            },
        )
        .await?;
    Ok(Json(json!({ "files": files })))
}

async fn public_upload_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let (_wid, _) = require_workspace_token(
        &state,
        &headers,
        &workspace_id,
        AccessTokenScope::FilesWrite,
    )
    .await?;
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
    let (wid, _) =
        require_workspace_token(&state, &headers, &workspace_id, AccessTokenScope::FilesRead)
            .await?;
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
                                "SELECT id, kind, name, media_type, size FROM {tbl} \
                                 WHERE id = $1 AND trashed_at IS NULL AND deleting_at IS NULL"
                            ),
                            &[&fid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("file-not-found", "File not found"))?;
                    Ok::<Value, ApiError>(json!({
                        "id": row.get::<_, Uuid>("id").to_string(),
                        "kind": row.get::<_, String>("kind"),
                        "name": row.get::<_, String>("name"),
                        "mediaType": row.get::<_, Option<String>>("media_type"),
                        "size": row.get::<_, Option<i32>>("size"),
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
    let (wid, _) =
        require_workspace_token(&state, &headers, &workspace_id, AccessTokenScope::FilesRead)
            .await?;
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
                                "SELECT object_key::text AS object_key FROM {tbl} \
                                 WHERE id = $1 AND trashed_at IS NULL AND deleting_at IS NULL"
                            ),
                            &[&fid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("file-not-found", "File not found"))?;
                    row.get::<_, Option<String>>("object_key")
                        .ok_or_else(|| ApiError::not_found("file-not-found", "File has no content"))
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
    let (wid, _) =
        require_workspace_token(&state, &headers, &workspace_id, AccessTokenScope::AgentsRun)
            .await?;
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
                                "SELECT id, display_name, enabled, saved_revision FROM {tbl} \
                                 WHERE deleted_at IS NULL AND archived_at IS NULL \
                                 ORDER BY display_name ASC"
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
                                    "name": r.get::<_, String>("display_name"),
                                    "enabled": r.get::<_, bool>("enabled"),
                                    "savedRevision": r.get::<_, Option<String>>("saved_revision"),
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
    let (wid, principal) =
        require_workspace_token(&state, &headers, &workspace_id, AccessTokenScope::AgentsRun)
            .await?;
    let aid = parse_uuid(&agent_id, "agentId")?;
    let runtime = require_runtime(&state)?;
    let user_id = principal.user_id.clone();
    let task_id = Uuid::new_v4();
    let task = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let body = body.clone();
                Box::pin(async move {
                    let agents = qualified(&tx.schema, "tf_agents");
                    let memberships = qualified(&tx.schema, "tf_memberships");
                    let tasks = qualified(&tx.schema, "tf_agent_tasks");
                    let agent = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id, saved_revision FROM {agents} \
                                 WHERE id = $1 AND deleted_at IS NULL AND archived_at IS NULL AND enabled = true"
                            ),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("agent-not-found", "Agent not found or disabled"))?;
                    let saved_revision: String = agent
                        .get::<_, Option<String>>("saved_revision")
                        .unwrap_or_else(|| "0".repeat(40));
                    let member = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {memberships} WHERE user_id = $1 AND removed_at IS NULL LIMIT 1"
                            ),
                            &[&user_id],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::forbidden("not-a-member", "Token owner is not a workspace member"))?;
                    let membership_id: Uuid = member.get("id");
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {tasks} \
                                 (id, owner_user_id, owner_membership_id, agent_id, definition_revision, skills, scope, limits, status) \
                                 VALUES ($1, $2, $3, $4, $5, '[]'::jsonb, $6, '{{}}'::jsonb, 'queued')"
                            ),
                            &[&task_id, &user_id, &membership_id, &aid, &saved_revision, &body],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Value, ApiError>(json!({
                        "id": task_id.to_string(),
                        "agentId": aid.to_string(),
                        "status": "queued",
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::ACCEPTED, Json(json!({ "task": task }))))
}

async fn public_get_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let (wid, _) =
        require_workspace_token(&state, &headers, &workspace_id, AccessTokenScope::AgentsRun)
            .await?;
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
                            &format!(
                                "SELECT id, agent_id, status, pause_reason, failure_reason, \
                                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                                 FROM {tbl} WHERE id = $1"
                            ),
                            &[&tid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("task-not-found", "Task not found"))?;
                    Ok::<Value, ApiError>(json!({
                        "id": row.get::<_, Uuid>("id").to_string(),
                        "agentId": row.get::<_, Uuid>("agent_id").to_string(),
                        "status": row.get::<_, String>("status"),
                        "pauseReason": row.get::<_, Option<String>>("pause_reason"),
                        "failureReason": row.get::<_, Option<String>>("failure_reason"),
                        "createdAt": row.get::<_, String>("created_at"),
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
    let principal = authenticate_access_token(&state, &headers).await?;
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let method = body.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2025-03-26",
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "tulipfarm", "version": "1.0.0" },
        }),
        "tools/list" => {
            let mut tools = Vec::new();
            if principal.scopes.contains(&AccessTokenScope::TablesRead) {
                tools.push(json!({
                    "name": "list_tables",
                    "description": "List active tables in this workspace",
                    "inputSchema": { "type": "object", "properties": {} },
                }));
            }
            if principal.scopes.contains(&AccessTokenScope::FilesRead) {
                tools.push(json!({
                    "name": "list_files",
                    "description": "List files in this workspace",
                    "inputSchema": { "type": "object", "properties": {} },
                }));
            }
            if principal.scopes.contains(&AccessTokenScope::AgentsRun) {
                tools.push(json!({
                    "name": "list_agents",
                    "description": "List enabled agents in this workspace",
                    "inputSchema": { "type": "object", "properties": {} },
                }));
            }
            json!({ "tools": tools })
        }
        "tools/call" => {
            let name = body
                .get("params")
                .and_then(|p| p.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let ws_str = principal.workspace_id.to_string();
            let payload = match name {
                "list_tables" => {
                    public_list_tables(State(state.clone()), headers.clone(), Path(ws_str))
                        .await?
                        .0
                }
                "list_files" => {
                    public_list_files(State(state.clone()), headers.clone(), Path(ws_str))
                        .await?
                        .0
                }
                "list_agents" => {
                    public_list_agents(State(state.clone()), headers.clone(), Path(ws_str))
                        .await?
                        .0
                }
                _ => {
                    return Err(ApiError::not_found(
                        "tool-not-found",
                        format!("Unknown MCP tool: {name}"),
                    ));
                }
            };
            json!({
                "content": [{ "type": "text", "text": payload.to_string() }],
                "structuredContent": payload,
            })
        }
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
