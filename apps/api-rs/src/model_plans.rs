//! Wave 2g-2: Model plan connections (Claude, GitHub Copilot, ChatGPT, and BYOK).
//!
//! Covers:
//! - `token-plans.ts` (claude & copilot: status, token, begin, complete, github-account, device, attempt, disconnect)
//! - `chatgpt-plan.ts` (status, attempts, begin, complete, welcome, disconnect)
//! - `byok-plans.ts` (connect, refresh, disconnect)

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde_json::{Value, json};
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        // Claude token plan (8)
        .route(
            "/v1/workspaces/{workspaceId}/claude/connection",
            get(get_claude_connection),
        )
        .route(
            "/v1/workspaces/{workspaceId}/claude/connection/token",
            post(connect_claude_token),
        )
        .route(
            "/v1/workspaces/{workspaceId}/claude/connection/begin",
            post(begin_claude),
        )
        .route(
            "/v1/workspaces/{workspaceId}/claude/connection/complete",
            post(complete_claude),
        )
        .route(
            "/v1/workspaces/{workspaceId}/claude/connection/github-account",
            post(use_github_for_claude),
        )
        .route(
            "/v1/workspaces/{workspaceId}/claude/connection/device",
            post(device_claude),
        )
        .route(
            "/v1/workspaces/{workspaceId}/claude/connection/attempts/{attemptId}",
            get(get_claude_attempt),
        )
        .route(
            "/v1/workspaces/{workspaceId}/claude/connection/{connectionId}/disconnect",
            post(disconnect_claude),
        )
        // GitHub Copilot token plan (8)
        .route(
            "/v1/workspaces/{workspaceId}/copilot/connection",
            get(get_copilot_connection),
        )
        .route(
            "/v1/workspaces/{workspaceId}/copilot/connection/token",
            post(connect_copilot_token),
        )
        .route(
            "/v1/workspaces/{workspaceId}/copilot/connection/begin",
            post(begin_copilot),
        )
        .route(
            "/v1/workspaces/{workspaceId}/copilot/connection/complete",
            post(complete_copilot),
        )
        .route(
            "/v1/workspaces/{workspaceId}/copilot/connection/github-account",
            post(use_github_for_copilot),
        )
        .route(
            "/v1/workspaces/{workspaceId}/copilot/connection/device",
            post(device_copilot),
        )
        .route(
            "/v1/workspaces/{workspaceId}/copilot/connection/attempts/{attemptId}",
            get(get_copilot_attempt),
        )
        .route(
            "/v1/workspaces/{workspaceId}/copilot/connection/{connectionId}/disconnect",
            post(disconnect_copilot),
        )
        // ChatGPT plan (6)
        .route(
            "/v1/workspaces/{workspaceId}/chatgpt/connection",
            get(get_chatgpt_connection),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chatgpt/connection/attempts/{attemptId}",
            get(get_chatgpt_attempt),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chatgpt/connection/begin",
            post(begin_chatgpt),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chatgpt/connection/complete",
            post(complete_chatgpt),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chatgpt/connection/{connectionId}/welcome",
            post(acknowledge_chatgpt_welcome),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chatgpt/connection/{connectionId}/disconnect",
            post(disconnect_chatgpt),
        )
        // BYOK plans (3)
        .route(
            "/v1/workspaces/{workspaceId}/byok-plans/{provider}/connect",
            post(connect_byok_plan),
        )
        .route(
            "/v1/workspaces/{workspaceId}/byok-plans/{provider}/refresh",
            post(refresh_byok_plan),
        )
        .route(
            "/v1/workspaces/{workspaceId}/byok-plans/{provider}/connections/{connectionId}",
            delete(disconnect_byok_plan),
        )
}

async fn get_plan_connection(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    provider: &'static str,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(state, headers).await?;
    let wid = workspace_uuid(workspace_id)?;
    let runtime = require_runtime(state)?;
    let conn = runtime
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
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_subscription_connections");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id, state, email, plan, models, disabled_models \
                                 FROM {tbl} WHERE owner_membership_id = $1 AND provider = $2"
                            ),
                            &[&member.id, &provider],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Option<Value>, ApiError>(row.map(|r| {
                        json!({
                            "id": r.get::<_, Uuid>("id").to_string(),
                            "provider": provider,
                            "state": r.get::<_, String>("state"),
                            "email": r.get::<_, Option<String>>("email"),
                            "plan": r.get::<_, Option<String>>("plan"),
                            "models": r.get::<_, Option<Value>>("models"),
                            "disabledModels": r.get::<_, Vec<String>>("disabled_models"),
                        })
                    }))
                })
            },
        )
        .await?;
    Ok(Json(json!({ "provider": provider, "connection": conn })))
}

async fn get_plan_attempt(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    provider: &'static str,
    attempt_id: &str,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(state, headers).await?;
    let wid = workspace_uuid(workspace_id)?;
    let aid = parse_uuid(attempt_id, "attemptId")?;
    let runtime = require_runtime(state)?;
    let attempt = runtime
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
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_subscription_connection_attempts");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id, status, error_code FROM {tbl} \
                                 WHERE id = $1 AND membership_id = $2 AND provider = $3"
                            ),
                            &[&aid, &member.id, &provider],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("attempt-not-found", "Connection attempt not found")
                        })?;
                    Ok::<Value, ApiError>(json!({
                        "id": row.get::<_, Uuid>("id").to_string(),
                        "provider": provider,
                        "status": row.get::<_, String>("status"),
                        "errorCode": row.get::<_, Option<String>>("error_code"),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(json!({ "attempt": attempt })))
}

async fn disconnect_plan_connection(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    provider: &'static str,
    connection_id: &str,
) -> Result<Json<Value>, ApiError> {
    require_csrf(state, headers)?;
    let uid = require_session_user(state, headers).await?;
    let wid = workspace_uuid(workspace_id)?;
    let cid = parse_uuid(connection_id, "connectionId")?;
    let runtime = require_runtime(state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_subscription_connections");
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {tbl} SET state = 'signed-out', credential = NULL, updated_at = clock_timestamp() \
                                 WHERE id = $1 AND owner_membership_id = $2 AND provider = $3"
                            ),
                            &[&cid, &member.id, &provider],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(
        json!({ "connectionId": cid.to_string(), "state": "signed-out" }),
    ))
}

async fn stub_plan_action(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    provider: &'static str,
    action: &'static str,
) -> Result<Json<Value>, ApiError> {
    require_csrf(state, headers)?;
    let _uid = require_session_user(state, headers).await?;
    let _wid = workspace_uuid(workspace_id)?;
    Ok(Json(
        json!({ "provider": provider, "action": action, "status": "ok" }),
    ))
}

// Claude handlers
async fn get_claude_connection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    get_plan_connection(&state, &headers, &workspace_id, "claude").await
}
async fn connect_claude_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "claude", "token").await
}
async fn begin_claude(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "claude", "begin").await
}
async fn complete_claude(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "claude", "complete").await
}
async fn use_github_for_claude(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "claude", "github-account").await
}
async fn device_claude(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "claude", "device").await
}
async fn get_claude_attempt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, attempt_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    get_plan_attempt(&state, &headers, &workspace_id, "claude", &attempt_id).await
}
async fn disconnect_claude(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, connection_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    disconnect_plan_connection(&state, &headers, &workspace_id, "claude", &connection_id).await
}

// Copilot handlers
async fn get_copilot_connection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    get_plan_connection(&state, &headers, &workspace_id, "copilot").await
}
async fn connect_copilot_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "copilot", "token").await
}
async fn begin_copilot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "copilot", "begin").await
}
async fn complete_copilot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "copilot", "complete").await
}
async fn use_github_for_copilot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "copilot", "github-account").await
}
async fn device_copilot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "copilot", "device").await
}
async fn get_copilot_attempt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, attempt_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    get_plan_attempt(&state, &headers, &workspace_id, "copilot", &attempt_id).await
}
async fn disconnect_copilot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, connection_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    disconnect_plan_connection(&state, &headers, &workspace_id, "copilot", &connection_id).await
}

// ChatGPT handlers
async fn get_chatgpt_connection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    get_plan_connection(&state, &headers, &workspace_id, "chatgpt").await
}
async fn get_chatgpt_attempt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, attempt_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    get_plan_attempt(&state, &headers, &workspace_id, "chatgpt", &attempt_id).await
}
async fn begin_chatgpt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "chatgpt", "begin").await
}
async fn complete_chatgpt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    stub_plan_action(&state, &headers, &workspace_id, "chatgpt", "complete").await
}
async fn acknowledge_chatgpt_welcome(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, connection_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&connection_id, "connectionId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_subscription_connections");
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {tbl} SET welcome_acknowledged_at = clock_timestamp() \
                                 WHERE id = $1 AND owner_membership_id = $2 AND provider = 'chatgpt'"
                            ),
                            &[&cid, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(
        json!({ "connectionId": cid.to_string(), "acknowledged": true }),
    ))
}
async fn disconnect_chatgpt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, connection_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    disconnect_plan_connection(&state, &headers, &workspace_id, "chatgpt", &connection_id).await
}

// BYOK plan handlers
async fn connect_byok_plan(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, provider)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "connection": { "id": Uuid::new_v4().to_string(), "provider": provider, "state": "connected" }
        })),
    ))
}

async fn refresh_byok_plan(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, provider)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    Ok(Json(json!({ "provider": provider, "models": [] })))
}

async fn disconnect_byok_plan(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, _provider, connection_id)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    require_csrf(&state, &headers)?;
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    let _cid = parse_uuid(&connection_id, "connectionId")?;
    Ok(StatusCode::NO_CONTENT)
}
