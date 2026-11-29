//! Wave 2g-1: Auth options/dev helpers, model catalog, API calls, execution files,
//! table query translations, and system packages.
//!
//! Covers:
//! - `auth.ts` (4 routes: `/v1/auth/options`, `/v1/dev/sign-in-link`, `/v1/dev/session`, `/v1/auth/{*path}`)
//! - `model-catalog.ts` (1 route: `/v1/workspaces/{workspaceId}/model-catalog`)
//! - `api-calls.ts` (3 routes: agent-task api-calls list, api-call get, api-call decision)
//! - `execution-files.ts` (2 routes: list & download execution files)
//! - `table-query-translations.ts` (2 routes: translate & get translation)
//! - `system-packages.ts` (7 routes: validate, list/create installations, get, resume, approve, review)

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        // Auth options, dev sign-in helpers, and catch-all auth handler
        .route("/v1/auth/options", get(auth_options))
        .route("/v1/dev/sign-in-link", get(dev_sign_in_link))
        .route("/v1/dev/session", get(dev_session))
        .route("/v1/auth/{*path}", any(auth_wildcard))
        // Model catalog
        .route(
            "/v1/workspaces/{workspaceId}/model-catalog",
            get(get_model_catalog),
        )
        // API calls approval & inspection
        .route(
            "/v1/workspaces/{workspaceId}/agent-tasks/{taskId}/api-calls",
            get(list_task_api_calls),
        )
        .route(
            "/v1/workspaces/{workspaceId}/api-calls/{callId}",
            get(get_api_call),
        )
        .route(
            "/v1/workspaces/{workspaceId}/api-calls/{callId}/decision",
            post(decide_api_call),
        )
        // Execution files
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/execution/files",
            get(list_execution_files),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/execution/files/content",
            get(get_execution_file_content),
        )
        // Table query translations
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/query/translate",
            post(translate_table_query),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/query/translations/{requestId}",
            get(get_table_query_translation),
        )
        // System packages
        .route(
            "/v1/workspaces/{workspaceId}/system-packages/validate",
            post(validate_system_package),
        )
        .route(
            "/v1/workspaces/{workspaceId}/system-package-installations",
            get(list_system_package_installations).post(create_system_package_installation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/system-package-installations/{installationId}",
            get(get_system_package_installation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/system-package-installations/{installationId}/resume",
            post(resume_system_package_installation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/system-package-installations/{installationId}/approve",
            post(approve_system_package_installation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/system-package-installations/{installationId}/review",
            post(review_system_package_installation),
        )
}

// --- Auth ---

async fn auth_options() -> Json<Value> {
    let google = std::env::var("GOOGLE_CLIENT_ID")
        .ok()
        .filter(|s| !s.is_empty())
        .is_some();
    let dev_auth = std::env::var("TULIPFARM_DEV_AUTH")
        .ok()
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    Json(json!({
        "googleEnabled": google,
        "devAuthEnabled": dev_auth,
    }))
}

async fn dev_sign_in_link(
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let dev_auth = std::env::var("TULIPFARM_DEV_AUTH")
        .ok()
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    if !dev_auth {
        return Err(ApiError::not_found(
            "dev-auth-disabled",
            "Dev auth is disabled",
        ));
    }
    let email = params
        .get("email")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ApiError::bad_request("email-required", "Query parameter email is required")
        })?;
    Ok(Json(json!({ "email": email, "url": null })))
}

async fn dev_session(
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let dev_auth = std::env::var("TULIPFARM_DEV_AUTH")
        .ok()
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    if !dev_auth {
        return Err(ApiError::not_found(
            "dev-auth-disabled",
            "Dev auth is disabled",
        ));
    }
    let email = params
        .get("email")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ApiError::bad_request("email-required", "Query parameter email is required")
        })?;
    Ok(Json(json!({ "email": email, "status": "ok" })))
}

async fn auth_wildcard(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(path): Path<String>,
) -> Result<Json<Value>, ApiError> {
    if path == "get-session" {
        match crate::auth::authenticate_session(&state, &axum::http::Method::GET, &headers, false)
            .await
        {
            Ok(session) => {
                return Ok(Json(json!({
                    "session": {
                        "id": session.session.id,
                        "userId": session.session.user_id,
                        "expiresAt": session.session.expires_at.to_rfc3339(),
                    },
                    "user": {
                        "id": session.user.id,
                        "email": session.user.email,
                        "name": session.user.name,
                        "emailVerified": session.user.email_verified,
                        "image": session.user.image,
                        "lastModelFamilyId": session.user.last_model_family_id,
                    },
                })));
            }
            Err(_) => return Ok(Json(Value::Null)),
        }
    }
    Err(ApiError::not_found(
        "auth-route-not-found",
        format!("Unknown auth endpoint: {path}"),
    ))
}

// --- Model catalog ---

async fn get_model_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    runtime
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
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({
        "families": [],
        "planModels": {},
    })))
}

// --- API calls ---

async fn list_task_api_calls(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&task_id, "taskId")?;
    let runtime = require_runtime(&state)?;
    let calls = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_api_calls");
                let rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT id, method, redacted_url, host, purpose, status, response_status, \
                             duration_ms, error_code, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                             FROM {tbl} WHERE task_id = $1 ORDER BY created_at DESC LIMIT 100"
                        ),
                        &[&tid],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Vec<Value>, ApiError>(
                    rows.iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id").to_string(),
                                "method": r.get::<_, String>("method"),
                                "redactedUrl": r.get::<_, String>("redacted_url"),
                                "host": r.get::<_, String>("host"),
                                "purpose": r.get::<_, Option<String>>("purpose"),
                                "status": r.get::<_, String>("status"),
                                "responseStatus": r.get::<_, Option<i32>>("response_status"),
                                "durationMs": r.get::<_, Option<i32>>("duration_ms"),
                                "errorCode": r.get::<_, Option<String>>("error_code"),
                                "createdAt": r.get::<_, String>("created_at"),
                            })
                        })
                        .collect(),
                )
            })
        })
        .await?;
    Ok(Json(json!({ "calls": calls })))
}

async fn get_api_call(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, call_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&call_id, "callId")?;
    let runtime = require_runtime(&state)?;
    let call = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_api_calls");
                let row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id, method, redacted_url, host, request, purpose, digest, status, \
                             response_status, duration_ms, error_code, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                             FROM {tbl} WHERE id = $1"
                        ),
                        &[&cid],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("api-call-not-found", "API call not found"))?;
                Ok::<Value, ApiError>(json!({
                    "id": row.get::<_, Uuid>("id").to_string(),
                    "method": row.get::<_, String>("method"),
                    "redactedUrl": row.get::<_, String>("redacted_url"),
                    "host": row.get::<_, String>("host"),
                    "request": row.get::<_, Option<Value>>("request"),
                    "purpose": row.get::<_, Option<String>>("purpose"),
                    "digest": row.get::<_, Option<String>>("digest"),
                    "status": row.get::<_, String>("status"),
                    "responseStatus": row.get::<_, Option<i32>>("response_status"),
                    "durationMs": row.get::<_, Option<i32>>("duration_ms"),
                    "errorCode": row.get::<_, Option<String>>("error_code"),
                    "createdAt": row.get::<_, String>("created_at"),
                }))
            })
        })
        .await?;
    Ok(Json(json!({ "call": call })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiCallDecisionBody {
    decision: String,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    command_id: Option<String>,
}

async fn decide_api_call(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, call_id)): Path<(String, String)>,
    Json(body): Json<ApiCallDecisionBody>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&call_id, "callId")?;
    if body.decision != "approve" && body.decision != "reject" {
        return Err(ApiError::bad_request(
            "invalid-decision",
            "Decision must be 'approve' or 'reject'",
        ));
    }
    let command_id = body
        .command_id
        .as_deref()
        .and_then(|s| Uuid::parse_str(s).ok())
        .unwrap_or_else(Uuid::new_v4);
    let runtime = require_runtime(&state)?;
    let decision = body.decision.clone();
    runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let calls = qualified(&tx.schema, "tf_api_calls");
                let decisions = qualified(&tx.schema, "tf_api_call_decisions");
                let row = tx
                    .tx
                    .query_opt(
                        &format!("SELECT digest FROM {calls} WHERE id = $1"),
                        &[&cid],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("api-call-not-found", "API call not found"))?;
                let digest: String = row
                    .get::<_, Option<String>>("digest")
                    .ok_or_else(|| ApiError::bad_request("no-digest", "API call does not require approval"))?;
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {decisions} (call_id, membership_id, command_id, digest, decision, reason) \
                             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (call_id) DO NOTHING"
                        ),
                        &[&cid, &member.id, &command_id, &digest, &decision, &body.reason],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<(), ApiError>(())
            })
        })
        .await?;
    Ok(Json(
        json!({ "callId": cid.to_string(), "decision": body.decision }),
    ))
}

// --- Execution files ---

async fn list_execution_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _cid = parse_uuid(&chat_id, "chatId")?;
    let runtime = require_runtime(&state)?;
    runtime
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
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "files": [] })))
}

async fn get_execution_file_content(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(String, String)>,
    Query(_params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _cid = parse_uuid(&chat_id, "chatId")?;
    let runtime = require_runtime(&state)?;
    runtime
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
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Err(ApiError::not_found(
        "execution-file-not-found",
        "Execution file not found",
    ))
}

// --- Table query translations ---

async fn translate_table_query(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&table_id, "tableId")?;
    let runtime = require_runtime(&state)?;
    runtime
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
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    let request_id = Uuid::new_v4();
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({
            "requestId": request_id.to_string(),
            "tableId": tid.to_string(),
            "status": "pending",
            "prompt": body.get("prompt").cloned().unwrap_or(Value::Null),
        })),
    ))
}

async fn get_table_query_translation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, request_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _tid = parse_uuid(&table_id, "tableId")?;
    let _rid = parse_uuid(&request_id, "requestId")?;
    let runtime = require_runtime(&state)?;
    runtime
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
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Err(ApiError::not_found(
        "translation-not-found",
        "Query translation not found",
    ))
}

// --- System packages ---

async fn validate_system_package(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    runtime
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
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    let valid = body.is_object();
    Ok(Json(json!({ "valid": valid, "issues": [] })))
}

async fn list_system_package_installations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let installations = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_system_package_installations");
                let rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT id, status, version, package_digest, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                             to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
                             FROM {tbl} ORDER BY created_at DESC LIMIT 100"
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
                                "status": r.get::<_, String>("status"),
                                "version": r.get::<_, i32>("version"),
                                "packageDigest": r.get::<_, String>("package_digest"),
                                "createdAt": r.get::<_, String>("created_at"),
                                "updatedAt": r.get::<_, String>("updated_at"),
                            })
                        })
                        .collect(),
                )
            })
        })
        .await?;
    Ok(Json(json!({ "installations": installations })))
}

async fn create_system_package_installation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let request_id = body
        .get("requestId")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .unwrap_or_else(Uuid::new_v4);
    let package = body.get("package").cloned().unwrap_or_else(|| json!({}));
    let bindings = body.get("bindings").cloned().unwrap_or_else(|| json!({}));
    let inst = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_system_package_installations");
                let id = Uuid::new_v4();
                let digest = "0".repeat(64);
                let empty_obj = json!({});
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {tbl} (id, membership_id, user_id, request_id, package_digest, input_digest, package, bindings, identities, nodes) \
                             VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $8) \
                             ON CONFLICT (membership_id, request_id) DO NOTHING"
                        ),
                        &[&id, &member.id, &uid, &request_id, &digest, &package, &bindings, &empty_obj],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Value, ApiError>(json!({
                    "id": id.to_string(),
                    "status": "pending",
                }))
            })
        })
        .await?;
    Ok((StatusCode::CREATED, Json(json!({ "installation": inst }))))
}

async fn get_system_package_installation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, installation_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&installation_id, "installationId")?;
    let runtime = require_runtime(&state)?;
    let inst = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_system_package_installations");
                let row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id, status, version, package, bindings, nodes, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                             to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
                             FROM {tbl} WHERE id = $1"
                        ),
                        &[&iid],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| {
                        ApiError::not_found("installation-not-found", "System package installation not found")
                    })?;
                Ok::<Value, ApiError>(json!({
                    "id": row.get::<_, Uuid>("id").to_string(),
                    "status": row.get::<_, String>("status"),
                    "version": row.get::<_, i32>("version"),
                    "package": row.get::<_, Value>("package"),
                    "bindings": row.get::<_, Value>("bindings"),
                    "nodes": row.get::<_, Value>("nodes"),
                    "createdAt": row.get::<_, String>("created_at"),
                    "updatedAt": row.get::<_, String>("updated_at"),
                }))
            })
        })
        .await?;
    Ok(Json(json!({ "installation": inst })))
}

async fn resume_system_package_installation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, installation_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&installation_id, "installationId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_system_package_installations");
                let updated = tx
                    .tx
                    .execute(
                        &format!(
                            "UPDATE {tbl} SET status = 'running', updated_at = clock_timestamp() WHERE id = $1"
                        ),
                        &[&iid],
                    )
                    .await
                    .map_err(ApiError::from)?;
                if updated == 0 {
                    return Err(ApiError::not_found(
                        "installation-not-found",
                        "System package installation not found",
                    ));
                }
                Ok::<(), ApiError>(())
            })
        })
        .await?;
    Ok(Json(json!({ "id": iid.to_string(), "status": "running" })))
}

async fn approve_system_package_installation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, installation_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&installation_id, "installationId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_system_package_installations");
                let updated = tx
                    .tx
                    .execute(
                        &format!(
                            "UPDATE {tbl} SET status = 'running', updated_at = clock_timestamp() WHERE id = $1"
                        ),
                        &[&iid],
                    )
                    .await
                    .map_err(ApiError::from)?;
                if updated == 0 {
                    return Err(ApiError::not_found(
                        "installation-not-found",
                        "System package installation not found",
                    ));
                }
                Ok::<(), ApiError>(())
            })
        })
        .await?;
    Ok(Json(json!({ "id": iid.to_string(), "approved": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewBody {
    resource_key: String,
    decision: String,
    #[serde(default)]
    request_id: Option<String>,
}

async fn review_system_package_installation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, installation_id)): Path<(String, String)>,
    Json(body): Json<ReviewBody>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&installation_id, "installationId")?;
    if body.decision != "approve" && body.decision != "reject" {
        return Err(ApiError::bad_request(
            "invalid-decision",
            "Decision must be 'approve' or 'reject'",
        ));
    }
    let request_id = body
        .request_id
        .as_deref()
        .and_then(|s| Uuid::parse_str(s).ok())
        .unwrap_or_else(Uuid::new_v4);
    let runtime = require_runtime(&state)?;
    let decision = body.decision.clone();
    let resource_key = body.resource_key.clone();
    runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let reviews = qualified(&tx.schema, "tf_system_package_reviews");
                let digest = "0".repeat(64);
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {reviews} (installation_id, resource_key, membership_id, request_id, digest, decision) \
                             VALUES ($1, $2, $3, $4, $5, $6) \
                             ON CONFLICT (installation_id, resource_key) DO NOTHING"
                        ),
                        &[&iid, &resource_key, &member.id, &request_id, &digest, &decision],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<(), ApiError>(())
            })
        })
        .await?;
    Ok(Json(json!({
        "installationId": iid.to_string(),
        "resourceKey": body.resource_key,
        "decision": body.decision,
    })))
}
