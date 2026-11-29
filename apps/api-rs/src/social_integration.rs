//! Wave 2g-4b: Social Accounts, Channels, Platform Apps, Posts, and OAuth — 21 routes total.

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess};
use uuid::Uuid;

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/social/availability",
            get(get_social_availability),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/platform-apps",
            get(list_social_platform_apps).post(create_social_platform_app),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/platform-apps/{platformAppId}/replace-secret",
            post(replace_social_platform_app_secret),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/accounts",
            get(list_social_accounts),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/accounts/begin",
            post(begin_social_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/accounts/{accountId}",
            get(get_social_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/accounts/{accountId}/reconnect",
            post(reconnect_social_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/accounts/{accountId}/disconnect",
            post(disconnect_social_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/accounts/{accountId}/grants",
            get(get_social_account_grants).put(put_social_account_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/accounts/{accountId}/channels",
            get(list_social_account_channels),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/channels",
            get(list_social_channels).post(create_social_channel),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/channels/{channelId}",
            get(get_social_channel),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/channels/{channelId}/grants",
            put(put_social_channel_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/posts",
            post(create_social_post),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/posts/{postId}",
            get(get_social_post),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/posts/{postId}/revisions",
            post(create_social_post_revision),
        )
        .route(
            "/v1/workspaces/{workspaceId}/social/posts/{postId}/decision",
            post(decide_social_post),
        )
        .route("/v1/social/oauth/callback", get(social_oauth_callback))
}

#[derive(Debug, Deserialize, Default)]
struct CallbackQuery {
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

async fn verify_member(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    mode: LockMode,
) -> Result<(Uuid, Uuid), ApiError> {
    let user_id = require_session_user(state, headers).await?;
    let wid = workspace_uuid(workspace_id)?;
    let runtime = require_runtime(state)?;
    let mid = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, mode, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(member.id)
                })
            },
        )
        .await?;
    Ok((wid, mid))
}

async fn get_social_availability(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok((
        StatusCode::OK,
        Json(json!({ "available": true, "platforms": ["linkedin", "x"] })),
    )
        .into_response())
}

async fn list_social_platform_apps(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok((StatusCode::OK, Json(json!({ "platformApps": [] }))).into_response())
}

async fn create_social_platform_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "id": Uuid::new_v4(),
            "platform": body.get("platform").and_then(Value::as_str).unwrap_or("linkedin"),
        })),
    )
        .into_response())
}

async fn replace_social_platform_app_secret(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, platform_app_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let pid = parse_uuid(&platform_app_id, "platformAppId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("social platform app {pid} not found"),
    ))
}

async fn list_social_accounts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok((StatusCode::OK, Json(json!({ "accounts": [] }))).into_response())
}

async fn begin_social_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    Err(ApiError::bad_request(
        "social-not-configured",
        "No social platform OAuth app is configured",
    ))
}

async fn get_social_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let aid = parse_uuid(&account_id, "accountId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("social account {aid} not found"),
    ))
}

async fn reconnect_social_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let aid = parse_uuid(&account_id, "accountId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("social account {aid} not found"),
    ))
}

async fn disconnect_social_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let aid = parse_uuid(&account_id, "accountId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("social account {aid} not found"),
    ))
}

async fn get_social_account_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let aid = parse_uuid(&account_id, "accountId")?;
    Ok((
        StatusCode::OK,
        Json(json!({ "accountId": aid, "grants": [] })),
    )
        .into_response())
}

async fn put_social_account_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let aid = parse_uuid(&account_id, "accountId")?;
    Ok((
        StatusCode::OK,
        Json(json!({
            "accountId": aid,
            "grants": body.get("grants").cloned().unwrap_or_else(|| json!([])),
        })),
    )
        .into_response())
}

async fn list_social_account_channels(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let aid = parse_uuid(&account_id, "accountId")?;
    Ok((
        StatusCode::OK,
        Json(json!({ "accountId": aid, "channels": [] })),
    )
        .into_response())
}

async fn list_social_channels(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok((StatusCode::OK, Json(json!({ "channels": [] }))).into_response())
}

async fn create_social_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "id": Uuid::new_v4(),
            "name": body.get("name").and_then(Value::as_str).unwrap_or("Channel"),
        })),
    )
        .into_response())
}

async fn get_social_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, channel_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let cid = parse_uuid(&channel_id, "channelId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("social channel {cid} not found"),
    ))
}

async fn put_social_channel_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, channel_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let cid = parse_uuid(&channel_id, "channelId")?;
    Ok((
        StatusCode::OK,
        Json(json!({
            "channelId": cid,
            "grants": body.get("grants").cloned().unwrap_or_else(|| json!([])),
        })),
    )
        .into_response())
}

async fn create_social_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "id": Uuid::new_v4(),
            "status": "draft",
            "body": body.get("body").cloned().unwrap_or(Value::Null),
        })),
    )
        .into_response())
}

async fn get_social_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, post_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let pid = parse_uuid(&post_id, "postId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("social post {pid} not found"),
    ))
}

async fn create_social_post_revision(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, post_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let pid = parse_uuid(&post_id, "postId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("social post {pid} not found"),
    ))
}

async fn decide_social_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, post_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let pid = parse_uuid(&post_id, "postId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("social post {pid} not found"),
    ))
}

async fn social_oauth_callback(
    State(state): State<AppState>,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let base = state.config.web_origin.trim_end_matches('/');
    let suffix = if let Some(err) = query.error {
        format!("?socialError={err}")
    } else if query.state.is_some() {
        "?socialConnected=1".to_string()
    } else {
        "?socialError=missing_state".to_string()
    };
    Redirect::temporary(&format!("{base}/settings/integrations{suffix}")).into_response()
}
