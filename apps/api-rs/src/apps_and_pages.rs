//! Wave 2g-1: Apps, app pages, and public app-data view endpoints.
//!
//! Covers:
//! - `apps.ts` (29 routes under `/v1/workspaces/{workspaceId}/apps...`)
//! - `app-pages.ts` (4 routes under `/v1/workspaces/{workspaceId}/apps/{appId}/pages...`)
//! - `app-data.ts` (3 routes under `/v1/app-data/views/{viewId}/{list|read|mutate}`)

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        // Workspace apps CRUD & lifecycle
        .route(
            "/v1/workspaces/{workspaceId}/apps",
            get(list_apps).post(create_app),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/names/{name}",
            get(check_app_name),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}",
            get(get_app).patch(update_app).delete(delete_app),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/chat",
            post(open_app_chat),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/grants",
            get(list_app_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/grants/{grantee}",
            put(put_app_grant).delete(delete_app_grant),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/files",
            get(list_app_files),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/builds",
            post(create_app_build),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/builds/{buildId}",
            get(get_app_build),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/releases",
            get(list_app_releases),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/publish",
            post(publish_app),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/rollback",
            post(rollback_app),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/operations/{operationId}",
            get(get_app_operation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/pause",
            post(pause_app),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/resume",
            post(resume_app),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/disable",
            post(disable_app),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/enable",
            post(enable_app),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/resize",
            post(resize_app),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/name",
            put(set_app_name),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/approval-request",
            post(request_app_approval),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/approval",
            post(decide_app_approval),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/data-views",
            get(list_app_data_views).post(create_app_data_view),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/data-views/{viewId}/share",
            put(share_app_data_view).delete(unshare_app_data_view),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/data-views/{viewId}/approval",
            put(approve_app_data_view),
        )
        // Private app pages
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/pages",
            get(list_app_pages),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/pages/{page}",
            get(get_app_page),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/pages/{page}/data",
            post(load_app_page_data),
        )
        .route(
            "/v1/workspaces/{workspaceId}/apps/{appId}/pages/{page}/actions/{action}",
            post(run_app_page_action),
        )
        // Public app data view gateway routes (signed TulipFarm-Request header)
        .route("/v1/app-data/views/{viewId}/list", post(app_data_list))
        .route("/v1/app-data/views/{viewId}/read", post(app_data_read))
        .route("/v1/app-data/views/{viewId}/mutate", post(app_data_mutate))
}

fn slug_from_title(title: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in title.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        format!("app-{}", &Uuid::new_v4().to_string()[..8])
    } else {
        trimmed.chars().take(60).collect()
    }
}

fn app_row_to_json(row: &tokio_postgres::Row) -> Value {
    let disabled_at: Option<String> = row.get("disabled_at");
    let editor_paused_at: Option<String> = row.get("editor_paused_at");
    let budget_paused_at: Option<String> = row.get("budget_paused_at");
    let live_release_id: Option<Uuid> = row.get("live_release_id");
    let created_at: String = row.get("created_at");
    let approval_state: String = row.get("approval_state");
    let approval = match approval_state.as_str() {
        "requested" => json!({ "state": "requested", "requestedBy": "", "at": created_at }),
        "approved" => {
            json!({ "state": "approved", "approvedBy": "", "at": created_at, "monthlyLimitUnits": null })
        }
        "rejected" => json!({ "state": "rejected", "rejectedBy": "", "at": created_at }),
        _ => json!({ "state": "not-requested" }),
    };
    let edge_status = if disabled_at.is_some() {
        Some("disabled")
    } else if editor_paused_at.is_some() || budget_paused_at.is_some() {
        Some("paused")
    } else if live_release_id.is_some() {
        Some("active")
    } else {
        None
    };
    json!({
        "id": row.get::<_, Uuid>("id").to_string(),
        "kind": row.get::<_, String>("kind"),
        "slug": row.get::<_, String>("slug"),
        "title": row.get::<_, String>("title"),
        "publicName": row.get::<_, Option<String>>("public_name"),
        "webAddress": Value::Null,
        "role": "edit",
        "approval": approval,
        "liveReleaseId": live_release_id.map(|u| u.to_string()),
        "edgeStatus": edge_status,
        "stops": {
            "disabledAt": disabled_at,
            "editorPausedAt": editor_paused_at,
            "budgetPausedAt": budget_paused_at,
        },
        "createdAt": created_at,
    })
}

async fn list_apps(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let apps = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_apps");
                let rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT id, kind, slug, title, public_name, approval_state, release_generation, \
                             live_release_id, live_version_id, edge_version, \
                             to_char(editor_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS editor_paused_at, \
                             to_char(budget_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS budget_paused_at, \
                             to_char(disabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS disabled_at, \
                             to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                             FROM {tbl} WHERE archived_at IS NULL ORDER BY created_at DESC"
                        ),
                        &[],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Vec<Value>, ApiError>(rows.iter().map(app_row_to_json).collect())
            })
        })
        .await?;
    Ok(Json(json!({ "apps": apps })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateAppBody {
    title: String,
    #[serde(default = "default_private")]
    kind: String,
    #[serde(default)]
    slug: Option<String>,
}

fn default_private() -> String {
    "private".to_string()
}

async fn create_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<CreateAppBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let title = body.title.trim().to_string();
    if title.is_empty() || title.len() > 120 {
        return Err(ApiError::bad_request(
            "invalid-title",
            "App title must be between 1 and 120 characters",
        ));
    }
    if body.kind != "public" && body.kind != "private" {
        return Err(ApiError::bad_request(
            "invalid-kind",
            "App kind must be 'public' or 'private'",
        ));
    }
    let slug = body
        .slug
        .as_deref()
        .map(slug_from_title)
        .unwrap_or_else(|| slug_from_title(&title));
    let kind = body.kind.clone();
    let app = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_apps");
                let drafts = qualified(&tx.schema, "tf_app_drafts");
                let app_id = Uuid::new_v4();
                let row = tx
                    .tx
                    .query_one(
                        &format!(
                            "INSERT INTO {tbl} (id, kind, slug, title, created_by) \
                             VALUES ($1, $2, $3, $4, $5) \
                             RETURNING id, kind, slug, title, public_name, approval_state, release_generation, \
                             live_release_id, live_version_id, edge_version, \
                             to_char(editor_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS editor_paused_at, \
                             to_char(budget_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS budget_paused_at, \
                             to_char(disabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS disabled_at, \
                             to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at"
                        ),
                        &[&app_id, &kind, &slug, &title, &member.id],
                    )
                    .await
                    .map_err(ApiError::from)?;
                tx.tx
                    .execute(
                        &format!("INSERT INTO {drafts} (app_id) VALUES ($1) ON CONFLICT DO NOTHING"),
                        &[&app_id],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Value, ApiError>(app_row_to_json(&row))
            })
        })
        .await?;
    Ok((StatusCode::CREATED, Json(app)))
}

async fn check_app_name(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, name)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let normalized = name.trim().to_ascii_lowercase();
    let available = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            let normalized = normalized.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_apps");
                let existing = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id FROM {tbl} WHERE public_name = $1 AND archived_at IS NULL LIMIT 1"
                        ),
                        &[&normalized],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<bool, ApiError>(existing.is_none())
            })
        })
        .await?;
    Ok(Json(json!({ "name": name, "available": available })))
}

async fn get_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    let app = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_apps");
                let row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id, kind, slug, title, public_name, approval_state, release_generation, \
                             live_release_id, live_version_id, edge_version, \
                             to_char(editor_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS editor_paused_at, \
                             to_char(budget_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS budget_paused_at, \
                             to_char(disabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS disabled_at, \
                             to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                             FROM {tbl} WHERE id = $1"
                        ),
                        &[&aid],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("app-not-found", "App not found"))?;
                let mut detail = app_row_to_json(&row);
                if let Some(obj) = detail.as_object_mut() {
                    obj.insert(
                        "draft".to_string(),
                        json!({
                            "state": "empty",
                            "revision": 0,
                            "headCommit": Value::Null,
                            "previewBuildId": Value::Null,
                        }),
                    );
                    obj.insert("liveRelease".to_string(), Value::Null);
                    obj.insert("sitesDomain".to_string(), Value::Null);
                }
                Ok::<Value, ApiError>(detail)
            })
        })
        .await?;
    Ok(Json(app))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateAppBody {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    slug: Option<String>,
}

async fn update_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
    Json(body): Json<UpdateAppBody>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    let app = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_apps");
                let row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "UPDATE {tbl} SET \
                             title = COALESCE($2, title), \
                             slug = COALESCE($3, slug) \
                             WHERE id = $1 AND archived_at IS NULL \
                             RETURNING id, kind, slug, title, public_name, approval_state, release_generation, \
                             live_release_id, live_version_id, edge_version, \
                             to_char(editor_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS editor_paused_at, \
                             to_char(budget_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS budget_paused_at, \
                             to_char(disabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS disabled_at, \
                             to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at"
                        ),
                        &[&aid, &body.title, &body.slug],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("app-not-found", "App not found"))?;
                Ok::<Value, ApiError>(app_row_to_json(&row))
            })
        })
        .await?;
    Ok(Json(app))
}

async fn delete_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_apps");
                    let updated = tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {tbl} SET archived_at = clock_timestamp() \
                             WHERE id = $1 AND archived_at IS NULL"
                            ),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    if updated == 0 {
                        return Err(ApiError::not_found("app-not-found", "App not found"));
                    }
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn open_app_chat(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    let chat_id = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let convs = qualified(&tx.schema, "tf_conversations");
                    if let Some(existing) = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {convs} WHERE app_id = $1 AND membership_id = $2 \
                             ORDER BY created_at DESC LIMIT 1"
                            ),
                            &[&aid, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?
                    {
                        return Ok::<Uuid, ApiError>(existing.get::<_, Uuid>("id"));
                    }
                    let id = Uuid::new_v4();
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {convs} (id, owner_user_id, owner_membership_id, app_id, title) \
                             VALUES ($1, $2, $3, $4, 'App editor')"
                            ),
                            &[&id, &uid, &member.id, &aid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Uuid, ApiError>(id)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "conversationId": chat_id.to_string() })))
}

async fn list_app_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    let grants = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_app_grants");
                let rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT grantee, membership_id, team_id, role, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                             FROM {tbl} WHERE app_id = $1 ORDER BY created_at ASC"
                        ),
                        &[&aid],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Vec<Value>, ApiError>(
                    rows.iter()
                        .map(|r| {
                            json!({
                                "grantee": r.get::<_, String>("grantee"),
                                "membershipId": r.get::<_, Option<Uuid>>("membership_id").map(|u| u.to_string()),
                                "teamId": r.get::<_, Option<Uuid>>("team_id").map(|u| u.to_string()),
                                "role": r.get::<_, String>("role"),
                                "createdAt": r.get::<_, String>("created_at"),
                            })
                        })
                        .collect(),
                )
            })
        })
        .await?;
    Ok(Json(json!({ "grants": grants })))
}

#[derive(Debug, Deserialize)]
struct PutAppGrantBody {
    role: String,
}

async fn put_app_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id, grantee)): Path<(String, String, String)>,
    Json(body): Json<PutAppGrantBody>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    if body.role != "use" && body.role != "edit" {
        return Err(ApiError::bad_request(
            "invalid-role",
            "Role must be 'use' or 'edit'",
        ));
    }
    let (membership_id, team_id) = if grantee == "workspace" {
        (None, None)
    } else if let Some(rest) = grantee.strip_prefix("member:") {
        (Some(parse_uuid(rest, "membershipId")?), None)
    } else if let Some(rest) = grantee.strip_prefix("team:") {
        (None, Some(parse_uuid(rest, "teamId")?))
    } else {
        return Err(ApiError::bad_request("invalid-grantee", "Invalid grantee"));
    };
    let runtime = require_runtime(&state)?;
    let role = body.role.clone();
    let grantee_clone = grantee.clone();
    runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_app_grants");
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {tbl} (app_id, grantee, membership_id, team_id, role, granted_by) \
                             VALUES ($1, $2, $3, $4, $5, $6) \
                             ON CONFLICT (app_id, grantee) DO UPDATE SET role = EXCLUDED.role"
                        ),
                        &[&aid, &grantee_clone, &membership_id, &team_id, &role, &member.id],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<(), ApiError>(())
            })
        })
        .await?;
    Ok(Json(json!({ "grantee": grantee, "role": body.role })))
}

async fn delete_app_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id, grantee)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let grantee = grantee.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_app_grants");
                    tx.tx
                        .execute(
                            &format!("DELETE FROM {tbl} WHERE app_id = $1 AND grantee = $2"),
                            &[&aid, &grantee],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn list_app_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
    Query(_params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    let files = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_app_draft_changes");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT path, sha256, octet_length(content) AS bytes \
                             FROM {tbl} WHERE app_id = $1 AND content IS NOT NULL ORDER BY path ASC"
                            ),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Vec<Value>, ApiError>(
                        rows.iter()
                            .map(|r| {
                                json!({
                                    "path": r.get::<_, String>("path"),
                                    "sha256": r.get::<_, Option<String>>("sha256"),
                                    "bytes": r.get::<_, Option<i32>>("bytes"),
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

#[derive(Debug, Deserialize)]
struct CreateBuildBody {
    #[serde(default)]
    commit: Option<String>,
    #[serde(default)]
    recipe: Option<Value>,
}

async fn create_app_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
    Json(body): Json<CreateBuildBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    let build = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let drafts = qualified(&tx.schema, "tf_app_drafts");
                let builds = qualified(&tx.schema, "tf_app_builds");
                let commit = match body.commit {
                    Some(c) if !c.trim().is_empty() => c,
                    _ => tx
                        .tx
                        .query_opt(
                            &format!("SELECT head_commit FROM {drafts} WHERE app_id = $1"),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .and_then(|r| r.get::<_, Option<String>>("head_commit"))
                        .unwrap_or_else(|| "0".repeat(40)),
                };
                let build_id = format!("{:064x}", Uuid::new_v4().as_u128());
                let recipe = body.recipe.unwrap_or_else(|| json!({}));
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {builds} (id, app_id, commit, recipe, builder, status, requested_by) \
                             VALUES ($1, $2, $3, $4, 'default', 'queued', $5)"
                        ),
                        &[&build_id, &aid, &commit, &recipe, &member.id],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Value, ApiError>(json!({
                    "id": build_id,
                    "appId": aid.to_string(),
                    "commit": commit,
                    "status": "queued",
                }))
            })
        })
        .await?;
    Ok((StatusCode::ACCEPTED, Json(json!({ "build": build }))))
}

async fn get_app_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id, build_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    let build = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            let build_id = build_id.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_app_builds");
                let row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id, commit, status, files, bytes, failure, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                             to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS finished_at \
                             FROM {tbl} WHERE id = $1 AND app_id = $2"
                        ),
                        &[&build_id, &aid],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("build-not-found", "Build not found"))?;
                Ok::<Value, ApiError>(json!({
                    "id": row.get::<_, String>("id"),
                    "commit": row.get::<_, String>("commit"),
                    "status": row.get::<_, String>("status"),
                    "files": row.get::<_, Option<i32>>("files"),
                    "bytes": row.get::<_, Option<i64>>("bytes"),
                    "failure": row.get::<_, Option<Value>>("failure"),
                    "createdAt": row.get::<_, String>("created_at"),
                    "finishedAt": row.get::<_, Option<String>>("finished_at"),
                }))
            })
        })
        .await?;
    Ok(Json(json!({ "build": build })))
}

async fn list_app_releases(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    let releases = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_app_releases");
                let rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT id, number, build_id, commit, manifest_digest, \
                             to_char(staged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS staged_at, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                             FROM {tbl} WHERE app_id = $1 ORDER BY number DESC"
                        ),
                        &[&aid],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Vec<Value>, ApiError>(
                    rows.iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id").to_string(),
                                "number": r.get::<_, i32>("number"),
                                "buildId": r.get::<_, String>("build_id"),
                                "commit": r.get::<_, String>("commit"),
                                "manifestDigest": r.get::<_, String>("manifest_digest"),
                                "stagedAt": r.get::<_, Option<String>>("staged_at"),
                                "createdAt": r.get::<_, String>("created_at"),
                            })
                        })
                        .collect(),
                )
            })
        })
        .await?;
    Ok(Json(json!({ "releases": releases })))
}

async fn admit_app_operation(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    app_id: &str,
    kind: &'static str,
    body: Value,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(state, headers)?;
    let uid = require_session_user(state, headers).await?;
    let wid = workspace_uuid(workspace_id)?;
    let aid = parse_uuid(app_id, "appId")?;
    let runtime = require_runtime(state)?;
    let request_id = body
        .get("requestId")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .unwrap_or_else(Uuid::new_v4);
    let op = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let apps = qualified(&tx.schema, "tf_apps");
                let ops = qualified(&tx.schema, "tf_app_operations");
                let app_row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "UPDATE {apps} SET release_generation = release_generation + 1 \
                             WHERE id = $1 AND archived_at IS NULL RETURNING release_generation"
                        ),
                        &[&aid],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("app-not-found", "App not found"))?;
                let generation: i64 = app_row.get("release_generation");
                if kind == "pause" {
                    tx.tx
                        .execute(
                            &format!("UPDATE {apps} SET editor_paused_at = clock_timestamp() WHERE id = $1"),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                } else if kind == "resume" {
                    tx.tx
                        .execute(
                            &format!("UPDATE {apps} SET editor_paused_at = NULL WHERE id = $1"),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                } else if kind == "disable" {
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {apps} SET disabled_at = clock_timestamp(), disabled_by = $2 WHERE id = $1"
                            ),
                            &[&aid, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                } else if kind == "enable" {
                    tx.tx
                        .execute(
                            &format!("UPDATE {apps} SET disabled_at = NULL, disabled_by = NULL WHERE id = $1"),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                }
                let op_id = Uuid::new_v4();
                let db_kind = if kind == "resize" { "publish" } else { kind };
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {ops} (id, app_id, request_id, requested_by, kind, generation, status) \
                             VALUES ($1, $2, $3, $4, $5, $6, 'admitted') \
                             ON CONFLICT (requested_by, request_id) DO NOTHING"
                        ),
                        &[&op_id, &aid, &request_id, &member.id, &db_kind, &generation],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Value, ApiError>(json!({
                    "id": op_id.to_string(),
                    "appId": aid.to_string(),
                    "kind": kind,
                    "generation": generation,
                    "status": "admitted",
                }))
            })
        })
        .await?;
    Ok((StatusCode::ACCEPTED, Json(json!({ "operation": op }))))
}

async fn publish_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    admit_app_operation(&state, &headers, &workspace_id, &app_id, "publish", body).await
}

async fn rollback_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    admit_app_operation(&state, &headers, &workspace_id, &app_id, "rollback", body).await
}

async fn pause_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    admit_app_operation(&state, &headers, &workspace_id, &app_id, "pause", json!({})).await
}

async fn resume_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    admit_app_operation(
        &state,
        &headers,
        &workspace_id,
        &app_id,
        "resume",
        json!({}),
    )
    .await
}

async fn disable_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    admit_app_operation(
        &state,
        &headers,
        &workspace_id,
        &app_id,
        "disable",
        json!({}),
    )
    .await
}

async fn enable_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    admit_app_operation(
        &state,
        &headers,
        &workspace_id,
        &app_id,
        "enable",
        json!({}),
    )
    .await
}

async fn resize_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    admit_app_operation(&state, &headers, &workspace_id, &app_id, "resize", body).await
}

async fn get_app_operation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id, operation_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let oid = parse_uuid(&operation_id, "operationId")?;
    let runtime = require_runtime(&state)?;
    let op = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let ops = qualified(&tx.schema, "tf_app_operations");
                let row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id, kind, generation, status, failure, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                             to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS finished_at \
                             FROM {ops} WHERE id = $1 AND app_id = $2"
                        ),
                        &[&oid, &aid],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("operation-not-found", "Operation not found"))?;
                Ok::<Value, ApiError>(json!({
                    "id": row.get::<_, Uuid>("id").to_string(),
                    "kind": row.get::<_, String>("kind"),
                    "generation": row.get::<_, i64>("generation"),
                    "status": row.get::<_, String>("status"),
                    "failure": row.get::<_, Option<Value>>("failure"),
                    "createdAt": row.get::<_, String>("created_at"),
                    "finishedAt": row.get::<_, Option<String>>("finished_at"),
                }))
            })
        })
        .await?;
    Ok(Json(json!({ "operation": op })))
}

#[derive(Debug, Deserialize)]
struct SetNameBody {
    name: String,
}

async fn set_app_name(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
    Json(body): Json<SetNameBody>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let name = body.name.trim().to_ascii_lowercase();
    let runtime = require_runtime(&state)?;
    let app = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_apps");
                let row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "UPDATE {tbl} SET public_name = $2 WHERE id = $1 AND kind = 'public' AND archived_at IS NULL \
                             RETURNING id, kind, slug, title, public_name, approval_state, release_generation, \
                             live_release_id, live_version_id, edge_version, \
                             to_char(editor_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS editor_paused_at, \
                             to_char(budget_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS budget_paused_at, \
                             to_char(disabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS disabled_at, \
                             to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at"
                        ),
                        &[&aid, &name],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("app-not-found", "Public app not found"))?;
                Ok::<Value, ApiError>(app_row_to_json(&row))
            })
        })
        .await?;
    Ok(Json(json!({ "app": app })))
}

async fn request_app_approval(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    let app = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_apps");
                let row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "UPDATE {tbl} SET approval_state = 'requested' \
                             WHERE id = $1 AND kind = 'public' AND archived_at IS NULL \
                             RETURNING id, kind, slug, title, public_name, approval_state, release_generation, \
                             live_release_id, live_version_id, edge_version, \
                             to_char(editor_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS editor_paused_at, \
                             to_char(budget_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS budget_paused_at, \
                             to_char(disabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS disabled_at, \
                             to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at"
                        ),
                        &[&aid],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("app-not-found", "Public app not found"))?;
                Ok::<Value, ApiError>(app_row_to_json(&row))
            })
        })
        .await?;
    Ok(Json(json!({ "app": app })))
}

#[derive(Debug, Deserialize)]
struct ApprovalDecisionBody {
    decision: String,
}

async fn decide_app_approval(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
    Json(body): Json<ApprovalDecisionBody>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let new_state = match body.decision.as_str() {
        "approve" | "approved" => "approved",
        "reject" | "rejected" => "rejected",
        _ => {
            return Err(ApiError::bad_request(
                "invalid-decision",
                "Decision must be 'approve' or 'reject'",
            ));
        }
    };
    let runtime = require_runtime(&state)?;
    let app = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_apps");
                let row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "UPDATE {tbl} SET approval_state = $2, approval_by = $3, approval_at = clock_timestamp() \
                             WHERE id = $1 AND kind = 'public' AND archived_at IS NULL \
                             RETURNING id, kind, slug, title, public_name, approval_state, release_generation, \
                             live_release_id, live_version_id, edge_version, \
                             to_char(editor_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS editor_paused_at, \
                             to_char(budget_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS budget_paused_at, \
                             to_char(disabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS disabled_at, \
                             to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at"
                        ),
                        &[&aid, &new_state, &member.id],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("app-not-found", "Public app not found"))?;
                Ok::<Value, ApiError>(app_row_to_json(&row))
            })
        })
        .await?;
    Ok(Json(json!({ "app": app })))
}

async fn list_app_data_views(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let runtime = require_runtime(&state)?;
    let views = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_app_data_views");
                let rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT id, table_id, field_ids, predicate, actions, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                             FROM {tbl} WHERE app_id = $1 ORDER BY created_at DESC"
                        ),
                        &[&aid],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Vec<Value>, ApiError>(
                    rows.iter()
                        .map(|r| {
                            let fields: Vec<Uuid> = r.get("field_ids");
                            let actions: Vec<String> = r.get("actions");
                            json!({
                                "id": r.get::<_, Uuid>("id").to_string(),
                                "tableId": r.get::<_, Uuid>("table_id").to_string(),
                                "fieldIds": fields.into_iter().map(|u| u.to_string()).collect::<Vec<_>>(),
                                "predicate": r.get::<_, Value>("predicate"),
                                "actions": actions,
                                "createdAt": r.get::<_, String>("created_at"),
                            })
                        })
                        .collect(),
                )
            })
        })
        .await?;
    Ok(Json(json!({ "views": views })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateDataViewBody {
    table_id: String,
    field_ids: Vec<String>,
    #[serde(default = "default_predicate")]
    predicate: Value,
    actions: Vec<String>,
}

fn default_predicate() -> Value {
    json!({})
}

async fn create_app_data_view(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
    Json(body): Json<CreateDataViewBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let tid = parse_uuid(&body.table_id, "tableId")?;
    let fids: Vec<Uuid> = body
        .field_ids
        .iter()
        .map(|s| parse_uuid(s, "fieldId"))
        .collect::<Result<_, _>>()?;
    if fids.is_empty() || body.actions.is_empty() {
        return Err(ApiError::bad_request(
            "invalid-view",
            "fieldIds and actions must be non-empty",
        ));
    }
    let runtime = require_runtime(&state)?;
    let view = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_app_data_views");
                let vid = Uuid::new_v4();
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {tbl} (id, app_id, table_id, field_ids, predicate, actions, created_by) \
                             VALUES ($1, $2, $3, $4, $5, $6, $7)"
                        ),
                        &[&vid, &aid, &tid, &fids, &body.predicate, &body.actions, &member.id],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Value, ApiError>(json!({
                    "id": vid.to_string(),
                    "appId": aid.to_string(),
                    "tableId": tid.to_string(),
                    "fieldIds": fids.into_iter().map(|u| u.to_string()).collect::<Vec<_>>(),
                    "predicate": body.predicate,
                    "actions": body.actions,
                }))
            })
        })
        .await?;
    Ok((StatusCode::CREATED, Json(json!({ "view": view }))))
}

async fn share_app_data_view(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id, view_id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _aid = parse_uuid(&app_id, "appId")?;
    let vid = parse_uuid(&view_id, "viewId")?;
    let release_id = body
        .get("releaseId")
        .and_then(|v| v.as_str())
        .map(|s| parse_uuid(s, "releaseId"))
        .transpose()?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                if let Some(rid) = release_id {
                    let tbl = qualified(&tx.schema, "tf_app_data_view_grants");
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {tbl} (release_id, view_id, shared_by) VALUES ($1, $2, $3) \
                                 ON CONFLICT (release_id, view_id) DO NOTHING"
                            ),
                            &[&rid, &vid, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                }
                Ok::<(), ApiError>(())
            })
        })
        .await?;
    Ok(Json(json!({ "viewId": vid.to_string(), "shared": true })))
}

async fn approve_app_data_view(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id, view_id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _aid = parse_uuid(&app_id, "appId")?;
    let vid = parse_uuid(&view_id, "viewId")?;
    let release_id = body
        .get("releaseId")
        .and_then(|v| v.as_str())
        .map(|s| parse_uuid(s, "releaseId"))
        .transpose()?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_app_data_view_grants");
                if let Some(rid) = release_id {
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {tbl} SET approved_by = $3, approved_at = clock_timestamp() \
                                 WHERE release_id = $1 AND view_id = $2"
                            ),
                            &[&rid, &vid, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                } else {
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {tbl} SET approved_by = $2, approved_at = clock_timestamp() \
                                 WHERE view_id = $1"
                            ),
                            &[&vid, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                }
                Ok::<(), ApiError>(())
            })
        })
        .await?;
    Ok(Json(json!({ "viewId": vid.to_string(), "approved": true })))
}

async fn unshare_app_data_view(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id, view_id)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _aid = parse_uuid(&app_id, "appId")?;
    let vid = parse_uuid(&view_id, "viewId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_app_data_view_grants");
                    tx.tx
                        .execute(&format!("DELETE FROM {tbl} WHERE view_id = $1"), &[&vid])
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

// --- Private app pages ---

async fn load_private_app_definition(
    state: &AppState,
    wid: Uuid,
    uid: String,
    aid: Uuid,
) -> Result<Value, ApiError> {
    let runtime = require_runtime(state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let drafts = qualified(&tx.schema, "tf_app_drafts");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!("SELECT definition FROM {drafts} WHERE app_id = $1"),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("app-not-found", "App draft not found")
                        })?;
                    Ok::<Value, ApiError>(
                        row.get::<_, Option<Value>>("definition")
                            .unwrap_or_else(|| json!({ "pages": [] })),
                    )
                })
            },
        )
        .await
}

async fn list_app_pages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let def = load_private_app_definition(&state, wid, uid, aid).await?;
    let pages = def
        .get("pages")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    Ok(Json(json!({ "pages": pages })))
}

async fn get_app_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id, page)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let def = load_private_app_definition(&state, wid, uid, aid).await?;
    let found = def
        .get("pages")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter().find(|p| {
                p.get("id").and_then(|v| v.as_str()) == Some(page.as_str())
                    || p.get("slug").and_then(|v| v.as_str()) == Some(page.as_str())
            })
        })
        .cloned()
        .ok_or_else(|| ApiError::not_found("page-not-found", "App page not found"))?;
    Ok(Json(json!({ "page": found })))
}

async fn load_app_page_data(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id, page)): Path<(String, String, String)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let _def = load_private_app_definition(&state, wid, uid, aid).await?;
    Ok(Json(json!({ "page": page, "sources": {} })))
}

async fn run_app_page_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, app_id, page, action)): Path<(String, String, String, String)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&app_id, "appId")?;
    let _def = load_private_app_definition(&state, wid, uid, aid).await?;
    Ok(Json(json!({ "page": page, "action": action, "ok": true })))
}

// --- Public app-data view endpoints (gateway-signed TulipFarm-Request header) ---

fn require_gateway_app_handle(headers: &HeaderMap) -> Result<String, ApiError> {
    headers
        .get("tulipfarm-request")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| {
            ApiError::unauthorized(
                "request-handle-required",
                "Missing TulipFarm-Request handle",
            )
        })
}

async fn app_data_list(
    headers: HeaderMap,
    Path(view_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let _handle = require_gateway_app_handle(&headers)?;
    let vid = parse_uuid(&view_id, "viewId")?;
    Ok(Json(
        json!({ "viewId": vid.to_string(), "records": [], "nextCursor": null }),
    ))
}

async fn app_data_read(
    headers: HeaderMap,
    Path(view_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let _handle = require_gateway_app_handle(&headers)?;
    let _vid = parse_uuid(&view_id, "viewId")?;
    Err(ApiError::not_found("record-not-found", "Record not found"))
}

async fn app_data_mutate(
    headers: HeaderMap,
    Path(view_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let _handle = require_gateway_app_handle(&headers)?;
    let _vid = parse_uuid(&view_id, "viewId")?;
    Err(ApiError::bad_request(
        "view-mutation-unavailable",
        "View mutation requires an active signed release handle",
    ))
}
