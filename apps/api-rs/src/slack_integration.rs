//! Wave 2g-4a: Slack (19) and Slack Actions (9) — 28 routes total.

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};

pub fn router() -> Router<AppState> {
    Router::new()
        // Slack (19 routes)
        .route(
            "/v1/workspaces/{workspaceId}/slack/grants",
            get(get_slack_grants).put(put_slack_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/channels",
            get(list_slack_channels),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/channels/{channel}",
            get(get_slack_channel_agent).put(put_slack_channel_agent),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/channel-settings",
            get(list_slack_channel_settings),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/channel-settings/{channel}",
            put(put_slack_channel_setting),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/emoji",
            get(list_slack_emoji),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/link/{eventId}",
            get(get_slack_link_event),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/link",
            post(start_slack_link),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/unlink",
            post(unlink_slack_member),
        )
        .route(
            "/v1/slack/link/identity",
            get(slack_link_identity_get).post(slack_link_identity_post),
        )
        .route("/v1/slack/link/consent", get(slack_link_consent))
        .route("/v1/slack/link/complete", get(slack_link_complete))
        .route(
            "/v1/workspaces/{workspaceId}/slack/status",
            get(get_slack_status),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/install",
            post(install_slack),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/disconnect",
            post(disconnect_slack),
        )
        .route("/v1/slack/oauth/callback", get(slack_oauth_callback))
        // Slack Actions (9 routes)
        .route(
            "/v1/workspaces/{workspaceId}/slack/tasks/{taskId}/actions",
            get(list_slack_task_actions),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/destinations/{destinationId}",
            get(get_slack_destination),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/destinations",
            get(list_slack_destinations).put(put_slack_destinations),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/chats/{conversationId}/sender",
            get(get_slack_chat_sender).put(put_slack_chat_sender),
        )
        .route(
            "/v1/workspaces/{workspaceId}/slack/actions/{actionId}",
            get(get_slack_action).put(put_slack_action),
        )
        .route("/v1/slack/actions", post(receive_slack_action_webhook))
}

#[derive(Debug, Deserialize, Default)]
struct CallbackQuery {
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

async fn get_slack_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "grants": [] }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_slack_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let body = body.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({
                        "grants": body.get("grants").cloned().unwrap_or_else(|| json!([])),
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_slack_channels(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "channels": [] }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_slack_channel_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, channel)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let channel = channel.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "channel": channel, "agentId": null }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_slack_channel_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, channel)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let channel = channel.clone();
                let body = body.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({
                        "channel": channel,
                        "agentId": body.get("agentId").cloned().unwrap_or(Value::Null),
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_slack_channel_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "channels": [] }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_slack_channel_setting(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, channel)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let channel = channel.clone();
                let body = body.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "channel": channel, "settings": body }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_slack_emoji(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "emoji": {} }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_slack_link_event(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, event_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let eid = parse_uuid(&event_id, "eventId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Err::<Value, ApiError>(ApiError::not_found(
                        "not-found",
                        format!("slack link event {eid} not found"),
                    ))
                })
            },
        )
        .await?;
    unreachable!()
}

async fn start_slack_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "linked": false, "state": Uuid::new_v4() }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn unlink_slack_member(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(json!({ "unlinked": true }))).into_response())
}

async fn slack_link_identity_get(Query(query): Query<CallbackQuery>) -> Response {
    (
        StatusCode::OK,
        Json(json!({ "state": query.state, "error": query.error })),
    )
        .into_response()
}

async fn slack_link_identity_post(Json(body): Json<Value>) -> Response {
    (
        StatusCode::OK,
        Json(json!({ "accepted": true, "body": body })),
    )
        .into_response()
}

async fn slack_link_consent(
    State(state): State<AppState>,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let base = state.config.web_origin.trim_end_matches('/');
    let suffix = query
        .state
        .map(|s| format!("?state={s}"))
        .unwrap_or_default();
    Redirect::temporary(&format!("{base}/settings/integrations{suffix}")).into_response()
}

async fn slack_link_complete(
    State(state): State<AppState>,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let base = state.config.web_origin.trim_end_matches('/');
    let suffix = if let Some(err) = query.error {
        format!("?slackLinkError={err}")
    } else {
        "?slackLinked=1".to_string()
    };
    Redirect::temporary(&format!("{base}/settings/integrations{suffix}")).into_response()
}

async fn get_slack_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    let inst_t = qualified(&tx.schema, "tf_slack_installations");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, team_id, bot_user_id, state, scopes, generation FROM {inst_t} ORDER BY created_at DESC LIMIT 1"
                            ),
                            &[],
                        )
                        .await?;
                    match row {
                        Some(r) => Ok::<_, ApiError>(json!({
                            "connected": r.get::<_, String>("state") == "active",
                            "installationId": r.get::<_, Uuid>("id"),
                            "teamId": r.get::<_, String>("team_id"),
                            "botUserId": r.get::<_, String>("bot_user_id"),
                            "state": r.get::<_, String>("state"),
                            "scopes": r.get::<_, Vec<String>>("scopes"),
                            "generation": r.get::<_, i32>("generation"),
                        })),
                        None => Ok(json!({
                            "connected": false,
                            "state": "not-installed",
                            "scopes": [],
                        })),
                    }
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn install_slack(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let client_id = std::env::var("SLACK_CLIENT_ID").unwrap_or_default();
    if client_id.trim().is_empty() {
        return Err(ApiError::bad_request(
            "slack-not-configured",
            "SLACK_CLIENT_ID is not configured",
        ));
    }
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let client_id = client_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    let oauth_state = Uuid::new_v4().to_string();
                    Ok::<_, ApiError>(json!({
                        "authorizationUrl": format!(
                            "https://slack.com/oauth/v2/authorize?client_id={}&state={}",
                            client_id.trim(),
                            oauth_state
                        ),
                        "state": oauth_state,
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn disconnect_slack(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    let inst_t = qualified(&tx.schema, "tf_slack_installations");
                    client
                        .execute(
                            &format!(
                                "UPDATE {inst_t} SET state = 'revoked', bot_credential = NULL, generation = generation + 1 WHERE state != 'revoked'"
                            ),
                            &[],
                        )
                        .await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(json!({ "disconnected": true }))).into_response())
}

async fn slack_oauth_callback(
    State(state): State<AppState>,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let base = state.config.web_origin.trim_end_matches('/');
    let suffix = if let Some(err) = query.error {
        format!("?slackError={err}")
    } else if query.state.is_some() {
        "?slackConnected=1".to_string()
    } else {
        "?slackError=missing_state".to_string()
    };
    Redirect::temporary(&format!("{base}/settings/integrations{suffix}")).into_response()
}

// ---------- Slack Actions ----------

async fn list_slack_task_actions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _tid = parse_uuid(&task_id, "taskId")?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "actions": [] }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_slack_destination(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, destination_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let did = parse_uuid(&destination_id, "destinationId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Err::<Value, ApiError>(ApiError::not_found(
                        "not-found",
                        format!("slack destination {did} not found"),
                    ))
                })
            },
        )
        .await?;
    unreachable!()
}

async fn list_slack_destinations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "destinations": [] }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_slack_destinations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let body = body.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({
                        "destinations": body.get("destinations").cloned().unwrap_or_else(|| json!([])),
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_slack_chat_sender(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, conversation_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&conversation_id, "conversationId")?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "conversationId": cid, "sender": null }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_slack_chat_sender(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, conversation_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&conversation_id, "conversationId")?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let body = body.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({
                        "conversationId": cid,
                        "sender": body.get("sender").cloned().unwrap_or(Value::Null),
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_slack_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, action_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&action_id, "actionId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Err::<Value, ApiError>(ApiError::not_found(
                        "not-found",
                        format!("slack action {aid} not found"),
                    ))
                })
            },
        )
        .await?;
    unreachable!()
}

async fn put_slack_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, action_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&action_id, "actionId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Err::<Value, ApiError>(ApiError::not_found(
                        "not-found",
                        format!("slack action {aid} not found"),
                    ))
                })
            },
        )
        .await?;
    unreachable!()
}

async fn receive_slack_action_webhook(headers: HeaderMap, body: Bytes) -> Response {
    if body.is_empty() || headers.get("x-slack-signature").is_none() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    }
    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
}
