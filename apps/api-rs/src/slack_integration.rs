use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Duration, Utc};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};

type HmacSha256 = Hmac<Sha256>;

pub fn router() -> Router<AppState> {
    Router::new()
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
        .route("/v1/slack/events", post(receive_slack_event_webhook))
}

#[derive(Debug, Deserialize, Default)]
struct CallbackQuery {
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

fn validate_channel_id(channel: &str) -> Result<(), ApiError> {
    let valid = channel.len() >= 2
        && matches!(channel.as_bytes()[0], b'C' | b'G')
        && channel
            .bytes()
            .skip(1)
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
    if !valid {
        return Err(ApiError::bad_request(
            "invalid-channel",
            "Slack channel id must match ^[CG][A-Z0-9]+$",
        ));
    }
    Ok(())
}

async fn active_installation(
    client: &tokio_postgres::Client,
    schema: &str,
) -> Result<Option<(Uuid, i32, String, String, String, String, Vec<String>)>, ApiError> {
    let tbl = qualified(schema, "tf_slack_installations");
    let row = client
        .query_opt(
            &format!(
                "SELECT id, generation, app_id, team_id, bot_user_id, state, scopes \
                 FROM {tbl} \
                 WHERE state <> 'revoked' \
                 ORDER BY created_at DESC LIMIT 1"
            ),
            &[],
        )
        .await
        .map_err(ApiError::from)?;
    Ok(row.map(|r| {
        (
            r.get("id"),
            r.get("generation"),
            r.get("app_id"),
            r.get("team_id"),
            r.get("bot_user_id"),
            r.get("state"),
            r.get("scopes"),
        )
    }))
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

                    let Some((inst_id, ..)) = active_installation(client, &tx.schema).await? else {
                        return Ok::<_, ApiError>(json!({ "grants": [], "managers": [] }));
                    };
                    let grants_tbl = qualified(&tx.schema, "tf_slack_installation_grants");
                    let mgrs_tbl = qualified(&tx.schema, "tf_slack_installation_managers");
                    let grant_rows = client
                        .query(
                            &format!("SELECT membership_id, team_id FROM {grants_tbl} WHERE installation_id = $1"),
                            &[&inst_id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let mgr_rows = client
                        .query(
                            &format!("SELECT membership_id, team_id FROM {mgrs_tbl} WHERE installation_id = $1"),
                            &[&inst_id],
                        )
                        .await
                        .map_err(ApiError::from)?;

                    let grants: Vec<Value> = grant_rows
                        .iter()
                        .map(|r| {
                            let mid: Option<Uuid> = r.get("membership_id");
                            let tid: Option<Uuid> = r.get("team_id");
                            if let Some(m) = mid {
                                json!({ "kind": "member", "id": m.to_string() })
                            } else {
                                json!({ "kind": "team", "id": tid.map(|u| u.to_string()) })
                            }
                        })
                        .collect();
                    let managers: Vec<Value> = mgr_rows
                        .iter()
                        .map(|r| {
                            let mid: Option<Uuid> = r.get("membership_id");
                            let tid: Option<Uuid> = r.get("team_id");
                            if let Some(m) = mid {
                                json!({ "kind": "member", "id": m.to_string() })
                            } else {
                                json!({ "kind": "team", "id": tid.map(|u| u.to_string()) })
                            }
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({
                        "installationId": inst_id.to_string(),
                        "grants": grants,
                        "managers": managers,
                    }))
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

                    let Some((inst_id, ..)) = active_installation(client, &tx.schema).await? else {
                        return Err(ApiError::not_found(
                            "slack-not-installed",
                            "Slack is not installed in this workspace",
                        ));
                    };
                    let grants_tbl = qualified(&tx.schema, "tf_slack_installation_grants");
                    client
                        .execute(
                            &format!("DELETE FROM {grants_tbl} WHERE installation_id = $1"),
                            &[&inst_id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let grants = body
                        .get("grants")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    for g in &grants {
                        let kind = g.get("kind").and_then(Value::as_str).unwrap_or("");
                        let Some(id_str) = g.get("id").and_then(Value::as_str) else {
                            continue;
                        };
                        let Ok(gid) = Uuid::parse_str(id_str) else {
                            continue;
                        };
                        if kind == "member" {
                            client
                                .execute(
                                    &format!("INSERT INTO {grants_tbl} (installation_id, membership_id, team_id) VALUES ($1, $2, NULL)"),
                                    &[&inst_id, &gid],
                                )
                                .await
                                .map_err(ApiError::from)?;
                        } else if kind == "team" {
                            client
                                .execute(
                                    &format!("INSERT INTO {grants_tbl} (installation_id, membership_id, team_id) VALUES ($1, NULL, $2)"),
                                    &[&inst_id, &gid],
                                )
                                .await
                                .map_err(ApiError::from)?;
                        }
                    }
                    Ok::<_, ApiError>(json!({
                        "installationId": inst_id.to_string(),
                        "grants": grants,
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

                    let Some((inst_id, generation, ..)) =
                        active_installation(client, &tx.schema).await?
                    else {
                        return Ok::<_, ApiError>(json!({ "channels": [] }));
                    };
                    let att_tbl = qualified(&tx.schema, "tf_slack_channel_attachments");
                    let dest_tbl = qualified(&tx.schema, "tf_slack_destinations");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT channel, agent_id, version, replies, reactions \
                                 FROM {att_tbl} \
                                 WHERE installation_id = $1 AND generation = $2 \
                                 ORDER BY channel ASC"
                            ),
                            &[&inst_id, &generation],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let dests = client
                        .query(
                            &format!(
                                "SELECT channel, name FROM {dest_tbl} \
                                 WHERE installation_id = $1 AND generation = $2"
                            ),
                            &[&inst_id, &generation],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let name_map: std::collections::HashMap<String, String> = dests
                        .iter()
                        .map(|r| (r.get::<_, String>("channel"), r.get::<_, String>("name")))
                        .collect();
                    let channels: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let ch: String = r.get("channel");
                            let agent_id: Option<Uuid> = r.get("agent_id");
                            let version: i32 = r.get("version");
                            let replies: Option<String> = r.get("replies");
                            let reactions: Value = r.get("reactions");
                            json!({
                                "id": ch,
                                "channel": ch,
                                "name": name_map.get(&ch).cloned().unwrap_or_else(|| ch.clone()),
                                "agentId": agent_id.map(|u| u.to_string()),
                                "version": version,
                                "replies": replies,
                                "reactions": reactions,
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "channels": channels }))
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
    validate_channel_id(&channel)?;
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

                    let Some((inst_id, generation, ..)) =
                        active_installation(client, &tx.schema).await?
                    else {
                        return Ok::<_, ApiError>(
                            json!({ "channel": channel, "agentId": null, "version": 0 }),
                        );
                    };
                    let att_tbl = qualified(&tx.schema, "tf_slack_channel_attachments");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT agent_id, version, replies, reactions \
                                 FROM {att_tbl} \
                                 WHERE installation_id = $1 AND generation = $2 AND channel = $3"
                            ),
                            &[&inst_id, &generation, &channel],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    if let Some(r) = row {
                        let agent_id: Option<Uuid> = r.get("agent_id");
                        let version: i32 = r.get("version");
                        let replies: Option<String> = r.get("replies");
                        let reactions: Value = r.get("reactions");
                        Ok::<_, ApiError>(json!({
                            "channel": channel,
                            "agentId": agent_id.map(|u| u.to_string()),
                            "version": version,
                            "replies": replies,
                            "reactions": reactions,
                        }))
                    } else {
                        Ok::<_, ApiError>(
                            json!({ "channel": channel, "agentId": null, "version": 0 }),
                        )
                    }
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
    validate_channel_id(&channel)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let agent_id = match body.get("agentId") {
        Some(Value::String(s)) if !s.is_empty() => Some(parse_uuid(s, "agentId")?),
        _ => None,
    };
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
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;

                    let Some((inst_id, generation, ..)) = active_installation(client, &tx.schema).await? else {
                        return Err(ApiError::not_found(
                            "slack-not-installed",
                            "Slack is not installed in this workspace",
                        ));
                    };
                    let att_tbl = qualified(&tx.schema, "tf_slack_channel_attachments");
                    let row = client
                        .query_one(
                            &format!(
                                "INSERT INTO {att_tbl} (installation_id, generation, channel, agent_id, version, reactions) \
                                 VALUES ($1, $2, $3, $4, 1, '[]'::jsonb) \
                                 ON CONFLICT (installation_id, generation, channel) \
                                 DO UPDATE SET agent_id = EXCLUDED.agent_id, version = {att_tbl}.version + 1 \
                                 RETURNING version"
                            ),
                            &[&inst_id, &generation, &channel, &agent_id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let version: i32 = row.get("version");
                    Ok::<_, ApiError>(json!({
                        "channel": channel,
                        "agentId": agent_id.map(|u| u.to_string()),
                        "version": version,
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
    list_slack_channels(State(state), headers, Path(workspace_id)).await
}

async fn put_slack_channel_setting(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, channel)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    validate_channel_id(&channel)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let replies: Option<String> = match body.get("replies").and_then(Value::as_str) {
        Some("tag") => Some("tag".to_string()),
        Some("every-message") => Some("every-message".to_string()),
        None => None,
        Some(_) => {
            return Err(ApiError::bad_request(
                "invalid-replies",
                "replies must be 'tag' or 'every-message'",
            ));
        }
    };
    let reactions = body.get("reactions").cloned().unwrap_or_else(|| json!([]));
    if !reactions.is_array() || reactions.as_array().is_some_and(|a| a.len() > 10) {
        return Err(ApiError::bad_request(
            "invalid-reactions",
            "reactions must be an array of at most 10 items",
        ));
    }
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let channel = channel.clone();
                let replies = replies.clone();
                let reactions = reactions.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;

                    let Some((inst_id, generation, ..)) = active_installation(client, &tx.schema).await? else {
                        return Err(ApiError::not_found(
                            "slack-not-installed",
                            "Slack is not installed in this workspace",
                        ));
                    };
                    let att_tbl = qualified(&tx.schema, "tf_slack_channel_attachments");
                    let row = client
                        .query_one(
                            &format!(
                                "INSERT INTO {att_tbl} (installation_id, generation, channel, version, replies, reactions) \
                                 VALUES ($1, $2, $3, 1, $4, $5) \
                                 ON CONFLICT (installation_id, generation, channel) \
                                 DO UPDATE SET replies = EXCLUDED.replies, reactions = EXCLUDED.reactions, version = {att_tbl}.version + 1 \
                                 RETURNING version"
                            ),
                            &[&inst_id, &generation, &channel, &replies, &reactions],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let version: i32 = row.get("version");
                    Ok::<_, ApiError>(json!({
                        "channel": channel,
                        "replies": replies,
                        "reactions": reactions,
                        "version": version,
                    }))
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
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(json!({ "emoji": {} }))).into_response())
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

                    let ch_tbl = qualified(&tx.schema, "tf_slack_link_challenges");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT event_id, installation_id, generation, team_id, slack_user_id, stage, expires_at \
                                 FROM {ch_tbl} WHERE event_id = $1 LIMIT 1"
                            ),
                            &[&eid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "not-found",
                                format!("slack link event {eid} not found"),
                            )
                        })?;
                    let expires_at: DateTime<Utc> = row.get("expires_at");
                    Ok::<_, ApiError>(json!({
                        "eventId": row.get::<_, Uuid>("event_id").to_string(),
                        "installationId": row.get::<_, Uuid>("installation_id").to_string(),
                        "generation": row.get::<_, i32>("generation"),
                        "teamId": row.get::<_, String>("team_id"),
                        "slackUserId": row.get::<_, String>("slack_user_id"),
                        "stage": row.get::<_, String>("stage"),
                        "expiresAt": expires_at.to_rfc3339(),
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn start_slack_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let slack_user_id = body
        .get("slackUserId")
        .and_then(Value::as_str)
        .unwrap_or("U00000000")
        .to_string();
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let slack_user_id = slack_user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;

                    let Some((inst_id, generation, app_id, team_id, ..)) =
                        active_installation(client, &tx.schema).await?
                    else {
                        return Err(ApiError::not_found(
                            "slack-not-installed",
                            "Slack is not installed in this workspace",
                        ));
                    };
                    let raw_state = Uuid::new_v4().to_string();
                    let state_hash = sha256_hex(&raw_state);
                    let event_id = Uuid::new_v4();
                    let nonce = Uuid::new_v4().to_string();
                    let expires_at = Utc::now() + Duration::minutes(15);
                    let ch_tbl = qualified(&tx.schema, "tf_slack_link_challenges");
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {ch_tbl} \
                                 (state_hash, event_id, installation_id, generation, app_id, team_id, \
                                  slack_user_id, user_id, membership_id, session_id, browser_hash, nonce, stage, expires_at) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'started', $13)"
                            ),
                            &[
                                &state_hash,
                                &event_id,
                                &inst_id,
                                &generation,
                                &app_id,
                                &team_id,
                                &slack_user_id,
                                &user_id,
                                &member.id,
                                &raw_state,
                                &state_hash,
                                &nonce,
                                &expires_at,
                            ],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<_, ApiError>(json!({
                        "linked": false,
                        "eventId": event_id.to_string(),
                        "state": raw_state,
                        "expiresAt": expires_at.to_rfc3339(),
                    }))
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
                    let member = current_member(client, &tx.schema, &auth).await?;

                    let id_tbl = qualified(&tx.schema, "tf_slack_identities");
                    let updated = client
                        .execute(
                            &format!(
                                "UPDATE {id_tbl} SET state = 'revoked', credential = NULL \
                                 WHERE membership_id = $1 AND state <> 'revoked'"
                            ),
                            &[&member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<_, ApiError>(json!({ "unlinked": true, "revokedCount": updated }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn slack_link_identity_get(
    State(state): State<AppState>,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let target = format!(
        "{}/settings/integrations/slack?step=identity&state={}",
        state.config.web_origin.trim_end_matches('/'),
        query.state.unwrap_or_default()
    );
    Redirect::temporary(&target).into_response()
}

async fn slack_link_identity_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _user_id = require_session_user(&state, &headers).await?;
    Ok((
        StatusCode::OK,
        Json(json!({ "ok": true, "state": body.get("state") })),
    )
        .into_response())
}

async fn slack_link_consent(
    State(state): State<AppState>,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let target = format!(
        "{}/settings/integrations/slack?step=consent&state={}",
        state.config.web_origin.trim_end_matches('/'),
        query.state.unwrap_or_default()
    );
    Redirect::temporary(&target).into_response()
}

async fn slack_link_complete(
    State(state): State<AppState>,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let target = if let Some(err) = query.error {
        format!(
            "{}/settings/integrations/slack?error={}",
            state.config.web_origin.trim_end_matches('/'),
            err
        )
    } else {
        format!(
            "{}/settings/integrations/slack?linked=1&state={}",
            state.config.web_origin.trim_end_matches('/'),
            query.state.unwrap_or_default()
        )
    };
    Redirect::temporary(&target).into_response()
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
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let can_manage = member.role == tulipfarm_access::WorkspaceRole::Admin;

                    let Some((inst_id, generation, _app_id, team_id, _bot_user_id, inst_state, scopes)) =
                        active_installation(client, &tx.schema).await?
                    else {
                        return Ok::<_, ApiError>(json!({
                            "state": "disconnected",
                            "teamId": null,
                            "canManage": can_manage,
                            "linked": false,
                            "scopes": [],
                        }));
                    };
                    let id_tbl = qualified(&tx.schema, "tf_slack_identities");
                    let id_row = client
                        .query_opt(
                            &format!(
                                "SELECT id, state FROM {id_tbl} \
                                 WHERE installation_id = $1 AND generation = $2 AND membership_id = $3 \
                                 ORDER BY authorized_at DESC NULLS LAST LIMIT 1"
                            ),
                            &[&inst_id, &generation, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let linked = id_row
                        .map(|r| r.get::<_, String>("state") == "active")
                        .unwrap_or(false);
                    Ok::<_, ApiError>(json!({
                        "state": inst_state,
                        "teamId": team_id,
                        "canManage": can_manage,
                        "linked": linked,
                        "scopes": scopes,
                    }))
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

    let cfg_json: Option<Value> = std::env::var("SLACK_CONFIGURATION")
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let client_id = cfg_json
        .as_ref()
        .and_then(|v| v.get("clientId").and_then(Value::as_str).map(String::from))
        .or_else(|| std::env::var("SLACK_CLIENT_ID").ok())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            ApiError::bad_request(
                "slack-not-configured",
                "Slack OAuth credentials (SLACK_CLIENT_ID) are not configured on this server",
            )
        })?;
    let redirect_uri = cfg_json
        .as_ref()
        .and_then(|v| {
            v.get("redirectUri")
                .and_then(Value::as_str)
                .map(String::from)
        })
        .or_else(|| std::env::var("SLACK_REDIRECT_URI").ok())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            format!(
                "{}/v1/slack/oauth/callback",
                state.config.web_origin.trim_end_matches('/')
            )
        });
    let state_token = format!("{}.{}", wid, Uuid::new_v4());
    let mut url = url::Url::parse("https://slack.com/oauth/v2/authorize")
        .map_err(|e| ApiError::internal(e.to_string()))?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id.trim())
        .append_pair("redirect_uri", redirect_uri.trim())
        .append_pair(
            "scope",
            "app_mentions:read,channels:history,channels:read,chat:write,files:read,files:write,groups:history,groups:read,im:history,im:read,im:write,reactions:write,users:read",
        )
        .append_pair("state", &state_token);
    Ok((
        StatusCode::OK,
        Json(json!({ "authorizeUrl": url.to_string(), "state": state_token })),
    )
        .into_response())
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

                    let tbl = qualified(&tx.schema, "tf_slack_installations");
                    let updated = client
                        .execute(
                            &format!(
                                "UPDATE {tbl} SET state = 'revoked', bot_credential = NULL \
                                 WHERE state <> 'revoked'"
                            ),
                            &[],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<_, ApiError>(json!({ "disconnected": true, "revokedCount": updated }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn slack_oauth_callback(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let base = state.config.web_origin.trim_end_matches('/').to_string();
    if let Some(err) = query.error {
        return Redirect::temporary(&format!("{base}/settings/integrations/slack?error={err}"))
            .into_response();
    }
    let Some(raw_state) = query.state.as_deref().filter(|s| !s.is_empty()) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=missing_state"
        ))
        .into_response();
    };
    let Some(code) = query.code.as_deref().filter(|s| !s.is_empty()) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=missing_code"
        ))
        .into_response();
    };
    let wid_part = raw_state.split('.').next().unwrap_or("");
    let Ok(wid) = Uuid::parse_str(wid_part) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=invalid_state"
        ))
        .into_response();
    };
    let Ok(user_id) = require_session_user(&state, &headers).await else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=unauthorized"
        ))
        .into_response();
    };
    let cfg_json: Option<Value> = std::env::var("SLACK_CONFIGURATION")
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let client_id = cfg_json
        .as_ref()
        .and_then(|v| v.get("clientId").and_then(Value::as_str).map(String::from))
        .or_else(|| std::env::var("SLACK_CLIENT_ID").ok())
        .unwrap_or_default();
    let client_secret = cfg_json
        .as_ref()
        .and_then(|v| {
            v.get("clientSecret")
                .and_then(Value::as_str)
                .map(String::from)
        })
        .or_else(|| std::env::var("SLACK_CLIENT_SECRET").ok())
        .unwrap_or_default();
    let redirect_uri = cfg_json
        .as_ref()
        .and_then(|v| {
            v.get("redirectUri")
                .and_then(Value::as_str)
                .map(String::from)
        })
        .or_else(|| std::env::var("SLACK_REDIRECT_URI").ok())
        .unwrap_or_else(|| format!("{base}/v1/slack/oauth/callback"));
    if client_id.trim().is_empty() || client_secret.trim().is_empty() {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=not_configured"
        ))
        .into_response();
    }
    let Ok(runtime) = require_runtime(&state) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=unavailable"
        ))
        .into_response();
    };
    let Ok(keyring) = tulipfarm_keyring::parse_keyring_from_env("SLACK_CREDENTIAL")
        .or_else(|_| tulipfarm_keyring::parse_keyring_from_env("INTEGRATION_CREDENTIAL"))
    else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=credential_unavailable"
        ))
        .into_response();
    };

    let http = reqwest::Client::new();
    let tok_resp = http
        .post("https://slack.com/api/oauth.v2.access")
        .form(&[
            ("client_id", client_id.trim()),
            ("client_secret", client_secret.trim()),
            ("code", code),
            ("redirect_uri", redirect_uri.trim()),
        ])
        .send()
        .await;
    let Ok(tok_resp) = tok_resp else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=provider_unavailable"
        ))
        .into_response();
    };
    let Ok(tok_json) = tok_resp.json::<Value>().await else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=token_exchange_failed"
        ))
        .into_response();
    };
    if !tok_json.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=token_exchange_failed"
        ))
        .into_response();
    }
    let Some(access_token) = tok_json.get("access_token").and_then(Value::as_str) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=token_exchange_failed"
        ))
        .into_response();
    };
    let app_id = tok_json
        .get("app_id")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let team_id = tok_json
        .get("team")
        .and_then(|t| t.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let bot_user_id = tok_json
        .get("bot_user_id")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let scopes: Vec<String> = tok_json
        .get("scope")
        .and_then(Value::as_str)
        .map(|s| {
            s.split(',')
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    let access_token_owned = access_token.to_string();
    let accepts_after = Utc::now().timestamp();

    let saved = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let app_id = app_id.clone();
                let team_id = team_id.clone();
                let bot_user_id = bot_user_id.clone();
                let scopes = scopes.clone();
                let access_token_owned = access_token_owned.clone();
                let keyring = keyring.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    let inst_t = qualified(&tx.schema, "tf_slack_installations");
                    let existing = client
                        .query_opt(&format!("SELECT id, generation FROM {inst_t} LIMIT 1"), &[])
                        .await?;
                    let (target_id, target_gen, is_update) = if let Some(r) = existing {
                        (r.get::<_, Uuid>("id"), r.get::<_, i32>("generation") + 1, true)
                    } else {
                        (Uuid::new_v4(), 1, false)
                    };
                    let aad = serde_json::to_vec(&json!([
                        "slack",
                        wid.to_string(),
                        target_id.to_string(),
                        target_gen,
                        "bot",
                    ]))
                    .map_err(|e| ApiError::internal(e.to_string()))?;
                    let enc = tulipfarm_keyring::encrypt_compact(&keyring, &access_token_owned, &aad)
                        .map_err(|_| {
                            ApiError::service_unavailable(
                                "credential-unavailable",
                                "Failed to encrypt Slack bot token",
                            )
                        })?;
                    let cred_val =
                        serde_json::to_value(enc).map_err(|e| ApiError::internal(e.to_string()))?;
                    if is_update {
                        client
                            .execute(
                                &format!(
                                    "UPDATE {inst_t} \
                                     SET app_id = $2, team_id = $3, bot_user_id = $4, \
                                         generation = $5, state = 'active', scopes = $6, \
                                         bot_credential = $7, accepts_events_after = $8 \
                                     WHERE id = $1"
                                ),
                                &[
                                    &target_id,
                                    &app_id,
                                    &team_id,
                                    &bot_user_id,
                                    &target_gen,
                                    &scopes,
                                    &cred_val,
                                    &accepts_after,
                                ],
                            )
                            .await?;
                    } else {
                        client
                            .execute(
                                &format!(
                                    "INSERT INTO {inst_t} \
                                     (id, app_id, team_id, bot_user_id, generation, state, scopes, bot_credential, accepts_events_after) \
                                     VALUES ($1, $2, $3, $4, 1, 'active', $5, $6, $7)"
                                ),
                                &[
                                    &target_id,
                                    &app_id,
                                    &team_id,
                                    &bot_user_id,
                                    &scopes,
                                    &cred_val,
                                    &accepts_after,
                                ],
                            )
                            .await?;
                    }
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await;

    if saved.is_ok() {
        Redirect::temporary(&format!("{base}/settings/integrations/slack?connected=1"))
            .into_response()
    } else {
        Redirect::temporary(&format!(
            "{base}/settings/integrations/slack?error=save_failed"
        ))
        .into_response()
    }
}

async fn list_slack_task_actions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&task_id, "taskId")?;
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

                    let act_tbl = qualified(&tx.schema, "tf_slack_actions");
                    let dec_tbl = qualified(&tx.schema, "tf_slack_action_decisions");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT a.id, a.run_id, a.destination_id, a.channel, a.action, \
                                        a.approval_required, a.sender, a.expires_at, a.created_at, \
                                        d.decision \
                                 FROM {act_tbl} a \
                                 LEFT JOIN {dec_tbl} d ON d.action_id = a.id \
                                 WHERE a.run_id = $1 \
                                 ORDER BY a.created_at ASC"
                            ),
                            &[&tid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let actions: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let expires_at: DateTime<Utc> = r.get("expires_at");
                            let created_at: DateTime<Utc> = r.get("created_at");
                            json!({
                                "id": r.get::<_, Uuid>("id").to_string(),
                                "runId": r.get::<_, Uuid>("run_id").to_string(),
                                "destinationId": r.get::<_, Uuid>("destination_id").to_string(),
                                "channel": r.get::<_, String>("channel"),
                                "action": r.get::<_, Value>("action"),
                                "approvalRequired": r.get::<_, bool>("approval_required"),
                                "sender": r.get::<_, String>("sender"),
                                "decision": r.get::<_, Option<String>>("decision"),
                                "expiresAt": expires_at.to_rfc3339(),
                                "createdAt": created_at.to_rfc3339(),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "taskId": tid.to_string(), "actions": actions }))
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

                    let tbl = qualified(&tx.schema, "tf_slack_destinations");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, installation_id, generation, channel, name, version, enabled, approval_required \
                                 FROM {tbl} WHERE id = $1"
                            ),
                            &[&did],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "not-found",
                                format!("slack destination {did} not found"),
                            )
                        })?;
                    Ok::<_, ApiError>(json!({
                        "destination": {
                            "id": row.get::<_, Uuid>("id").to_string(),
                            "installationId": row.get::<_, Uuid>("installation_id").to_string(),
                            "generation": row.get::<_, i32>("generation"),
                            "channel": row.get::<_, String>("channel"),
                            "name": row.get::<_, String>("name"),
                            "version": row.get::<_, i32>("version"),
                            "enabled": row.get::<_, bool>("enabled"),
                            "approvalRequired": row.get::<_, bool>("approval_required"),
                        }
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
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

                    let tbl = qualified(&tx.schema, "tf_slack_destinations");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, installation_id, generation, channel, name, version, enabled, approval_required \
                                 FROM {tbl} ORDER BY name ASC, channel ASC"
                            ),
                            &[],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let destinations: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id").to_string(),
                                "installationId": r.get::<_, Uuid>("installation_id").to_string(),
                                "generation": r.get::<_, i32>("generation"),
                                "channel": r.get::<_, String>("channel"),
                                "name": r.get::<_, String>("name"),
                                "version": r.get::<_, i32>("version"),
                                "enabled": r.get::<_, bool>("enabled"),
                                "approvalRequired": r.get::<_, bool>("approval_required"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "destinations": destinations }))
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

                    let Some((inst_id, generation, ..)) = active_installation(client, &tx.schema).await? else {
                        return Err(ApiError::not_found(
                            "slack-not-installed",
                            "Slack is not installed in this workspace",
                        ));
                    };
                    let tbl = qualified(&tx.schema, "tf_slack_destinations");
                    let items = body
                        .get("destinations")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let mut saved = Vec::with_capacity(items.len());
                    for item in items {
                        let Some(ch) = item.get("channel").and_then(Value::as_str) else {
                            continue;
                        };
                        validate_channel_id(ch)?;
                        let name = item.get("name").and_then(Value::as_str).unwrap_or(ch);
                        let enabled = item.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                        let approval_required = item
                            .get("approvalRequired")
                            .and_then(Value::as_bool)
                            .unwrap_or(true);
                        let id = item
                            .get("id")
                            .and_then(Value::as_str)
                            .and_then(|s| Uuid::parse_str(s).ok())
                            .unwrap_or_else(Uuid::new_v4);
                        let row = client
                            .query_one(
                                &format!(
                                    "INSERT INTO {tbl} (id, installation_id, generation, channel, name, version, enabled, approval_required) \
                                     VALUES ($1, $2, $3, $4, $5, 1, $6, $7) \
                                     ON CONFLICT (id) DO UPDATE \
                                     SET name = EXCLUDED.name, enabled = EXCLUDED.enabled, \
                                         approval_required = EXCLUDED.approval_required, version = {tbl}.version + 1 \
                                     RETURNING id, version"
                                ),
                                &[&id, &inst_id, &generation, &ch, &name, &enabled, &approval_required],
                            )
                            .await
                            .map_err(ApiError::from)?;
                        saved.push(json!({
                            "id": row.get::<_, Uuid>("id").to_string(),
                            "channel": ch,
                            "name": name,
                            "enabled": enabled,
                            "approvalRequired": approval_required,
                            "version": row.get::<_, i32>("version"),
                        }));
                    }
                    Ok::<_, ApiError>(json!({ "destinations": saved }))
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

                    let tbl = qualified(&tx.schema, "tf_slack_chat_sender");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT sender, version FROM {tbl} WHERE conversation_id = $1"
                            ),
                            &[&cid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    if let Some(r) = row {
                        Ok::<_, ApiError>(json!({
                            "conversationId": cid.to_string(),
                            "sender": r.get::<_, String>("sender"),
                            "version": r.get::<_, i32>("version"),
                        }))
                    } else {
                        Ok::<_, ApiError>(json!({
                            "conversationId": cid.to_string(),
                            "sender": "app",
                            "version": 0,
                        }))
                    }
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
    let sender = match body.get("sender").and_then(Value::as_str) {
        Some("user") => "user".to_string(),
        Some("app") => "app".to_string(),
        _ => {
            return Err(ApiError::bad_request(
                "invalid-sender",
                "sender must be 'user' or 'app'",
            ));
        }
    };
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let sender = sender.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;

                    let tbl = qualified(&tx.schema, "tf_slack_chat_sender");
                    let row = client
                        .query_one(
                            &format!(
                                "INSERT INTO {tbl} (conversation_id, sender, version) \
                                 VALUES ($1, $2, 1) \
                                 ON CONFLICT (conversation_id) \
                                 DO UPDATE SET sender = EXCLUDED.sender, version = {tbl}.version + 1 \
                                 RETURNING version"
                            ),
                            &[&cid, &sender],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<_, ApiError>(json!({
                        "conversationId": cid.to_string(),
                        "sender": sender,
                        "version": row.get::<_, i32>("version"),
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

                    let act_tbl = qualified(&tx.schema, "tf_slack_actions");
                    let dec_tbl = qualified(&tx.schema, "tf_slack_action_decisions");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT a.id, a.run_id, a.destination_id, a.channel, a.action, \
                                        a.digest, a.approval_required, a.sender, a.expires_at, a.created_at, \
                                        d.decision \
                                 FROM {act_tbl} a \
                                 LEFT JOIN {dec_tbl} d ON d.action_id = a.id \
                                 WHERE a.id = $1"
                            ),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("not-found", format!("slack action {aid} not found"))
                        })?;
                    let expires_at: DateTime<Utc> = row.get("expires_at");
                    let created_at: DateTime<Utc> = row.get("created_at");
                    Ok::<_, ApiError>(json!({
                        "action": {
                            "id": row.get::<_, Uuid>("id").to_string(),
                            "runId": row.get::<_, Uuid>("run_id").to_string(),
                            "destinationId": row.get::<_, Uuid>("destination_id").to_string(),
                            "channel": row.get::<_, String>("channel"),
                            "action": row.get::<_, Value>("action"),
                            "digest": row.get::<_, String>("digest"),
                            "approvalRequired": row.get::<_, bool>("approval_required"),
                            "sender": row.get::<_, String>("sender"),
                            "decision": row.get::<_, Option<String>>("decision"),
                            "expiresAt": expires_at.to_rfc3339(),
                            "createdAt": created_at.to_rfc3339(),
                        }
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_slack_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, action_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&action_id, "actionId")?;
    let decision = match body.get("decision").and_then(Value::as_str) {
        Some("approve") => "approve".to_string(),
        Some("reject") => "reject".to_string(),
        _ => {
            return Err(ApiError::bad_request(
                "invalid-decision",
                "decision must be 'approve' or 'reject'",
            ));
        }
    };
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let decision = decision.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;

                    let act_tbl = qualified(&tx.schema, "tf_slack_actions");
                    let dec_tbl = qualified(&tx.schema, "tf_slack_action_decisions");
                    let row = client
                        .query_opt(
                            &format!("SELECT digest FROM {act_tbl} WHERE id = $1"),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("not-found", format!("slack action {aid} not found"))
                        })?;
                    let digest: String = row.get("digest");
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {dec_tbl} (action_id, digest, membership_id, decision, created_at) \
                                 VALUES ($1, $2, $3, $4, clock_timestamp()) \
                                 ON CONFLICT (action_id) DO NOTHING"
                            ),
                            &[&aid, &digest, &member.id, &decision],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<_, ApiError>(json!({
                        "actionId": aid.to_string(),
                        "decision": decision,
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn receive_slack_action_webhook(
    State(_state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ApiError> {
    let secret = std::env::var("SLACK_SIGNING_SECRET")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ApiError::unauthorized(
                "slack-not-configured",
                "Slack signing secret is not configured",
            )
        })?;
    {
        let ts = headers
            .get("x-slack-request-timestamp")
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                ApiError::unauthorized("missing-signature", "Missing Slack timestamp")
            })?;
        let sig = headers
            .get("x-slack-signature")
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                ApiError::unauthorized("missing-signature", "Missing Slack signature")
            })?;
        let base = format!("v0:{ts}:{}", String::from_utf8_lossy(&body));
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
            .map_err(|_| ApiError::internal("hmac init failed"))?;
        mac.update(base.as_bytes());
        let expected = format!("v0={}", hex::encode(mac.finalize().into_bytes()));
        if expected.as_bytes() != sig.as_bytes() {
            return Err(ApiError::unauthorized(
                "invalid-signature",
                "Invalid Slack webhook signature",
            ));
        }
    }
    if let Ok(parsed) = serde_json::from_slice::<Value>(&body)
        && parsed.get("type").and_then(Value::as_str) == Some("url_verification")
    {
        return Ok((
            StatusCode::OK,
            Json(json!({ "challenge": parsed.get("challenge") })),
        )
            .into_response());
    }
    Ok((StatusCode::OK, Json(json!({ "ok": true }))).into_response())
}

fn verify_slack_signature(
    secret: &str,
    headers: &HeaderMap,
    body: &[u8],
) -> Result<(), (StatusCode, &'static str)> {
    let ts_str = headers
        .get("x-slack-request-timestamp")
        .and_then(|v| v.to_str().ok())
        .ok_or((StatusCode::UNAUTHORIZED, "slack-signature-invalid"))?;
    let ts: i64 = ts_str
        .parse()
        .map_err(|_| (StatusCode::UNAUTHORIZED, "slack-signature-invalid"))?;
    let now = Utc::now().timestamp();
    if (now - ts).abs() > 300 {
        return Err((StatusCode::UNAUTHORIZED, "slack-signature-invalid"));
    }
    let sig = headers
        .get("x-slack-signature")
        .and_then(|v| v.to_str().ok())
        .ok_or((StatusCode::UNAUTHORIZED, "slack-signature-invalid"))?;
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .map_err(|_| (StatusCode::UNAUTHORIZED, "slack-signature-invalid"))?;
    mac.update(b"v0:");
    mac.update(ts_str.as_bytes());
    mac.update(b":");
    mac.update(body);
    let expected = format!("v0={}", hex::encode(mac.finalize().into_bytes()));
    let a = expected.as_bytes();
    let b = sig.as_bytes();
    if a.len() != b.len() {
        return Err((StatusCode::UNAUTHORIZED, "slack-signature-invalid"));
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    if diff != 0 {
        return Err((StatusCode::UNAUTHORIZED, "slack-signature-invalid"));
    }
    Ok(())
}

async fn receive_slack_event_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(secret) = std::env::var("SLACK_SIGNING_SECRET")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "slack-release-disabled" })),
        )
            .into_response();
    };
    let configured_app_id = std::env::var("SLACK_APP_ID")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if let Err((status, code)) = verify_slack_signature(&secret, &headers, &body) {
        return (status, Json(json!({ "error": code }))).into_response();
    }

    let Ok(envelope) = serde_json::from_slice::<Value>(&body) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };

    let env_type = envelope.get("type").and_then(Value::as_str).unwrap_or("");
    if env_type == "url_verification" {
        let Some(challenge) = envelope
            .get("challenge")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 1024)
        else {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid-request" })),
            )
                .into_response();
        };
        return (StatusCode::OK, Json(json!({ "challenge": challenge }))).into_response();
    }

    if env_type != "event_callback" {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    }

    let Some(api_app_id) = envelope.get("api_app_id").and_then(Value::as_str) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };
    let Some(team_id) = envelope.get("team_id").and_then(Value::as_str) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };
    let Some(event_id) = envelope.get("event_id").and_then(Value::as_str) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };
    let Some(event_time) = envelope.get("event_time").and_then(Value::as_i64) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };
    let Some(event) = envelope.get("event").filter(|v| v.is_object()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };

    if let Some(expected_app_id) = configured_app_id.as_deref()
        && api_app_id != expected_app_id
    {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "slack-app-mismatch" })),
        )
            .into_response();
    }

    let (Some(pool), Some(runtime)) = (state.pool.as_ref(), state.workspace_runtime.as_ref())
    else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "slack-event-unavailable" })),
        )
            .into_response();
    };

    let Ok(client) = pool.get().await else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "slack-event-unavailable" })),
        )
            .into_response();
    };

    let route_row = match client
        .query_opt(
            "SELECT workspace_id, installation_id, generation \
             FROM app.slack_workspace_links \
             WHERE app_id = $1 AND team_id = $2 AND state = 'active'",
            &[&api_app_id, &team_id],
        )
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "slack-installation-unavailable" })),
            )
                .into_response();
        }
        Err(_) => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "slack-event-unavailable" })),
            )
                .into_response();
        }
    };

    let workspace_id: Uuid = route_row.get("workspace_id");
    let installation_id: Uuid = route_row.get("installation_id");
    let route_generation: i32 = route_row.get("generation");

    let api_app_id = api_app_id.to_string();
    let team_id = team_id.to_string();
    let event_id = event_id.to_string();
    let event = event.clone();

    enum SlackEventTxError {
        NotFound,
        Unavailable,
    }
    impl From<tulipfarm_workspace_storage::StorageError> for SlackEventTxError {
        fn from(_: tulipfarm_workspace_storage::StorageError) -> Self {
            Self::Unavailable
        }
    }

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let api_app_id = api_app_id.clone();
                let team_id = team_id.clone();
                let event_id = event_id.clone();
                let event = event.clone();
                Box::pin(async move {
                    let c = tx.tx.client();
                    lock_authorization(c, &tx.schema, LockMode::Write, true, None)
                        .await
                        .map_err(|_| SlackEventTxError::Unavailable)?;
                    let t_inst = qualified(&tx.schema, "tf_slack_installations");
                    let t_events = qualified(&tx.schema, "tf_slack_events");
                    let t_changes = qualified(&tx.schema, "tf_slack_message_changes");
                    let t_revocations = qualified(&tx.schema, "tf_slack_user_revocations");
                    let t_identities = qualified(&tx.schema, "tf_slack_identities");
                    let t_continuations = qualified(&tx.schema, "tf_slack_continuations");

                    let inst = c
                        .query_opt(
                            &format!(
                                "SELECT bot_user_id, state, generation, accepts_events_after \
                                 FROM {t_inst} \
                                 WHERE id = $1 AND app_id = $2 AND team_id = $3 \
                                 FOR UPDATE"
                            ),
                            &[&installation_id, &api_app_id, &team_id],
                        )
                        .await
                        .map_err(|_| SlackEventTxError::Unavailable)?
                        .ok_or(SlackEventTxError::NotFound)?;

                    let existing = c
                        .query_opt(
                            &format!("SELECT id FROM {t_events} WHERE event_id = $1"),
                            &[&event_id],
                        )
                        .await
                        .map_err(|_| SlackEventTxError::Unavailable)?;
                    if existing.is_some() {
                        return Ok(json!({
                            "accepted": true,
                            "duplicate": true,
                            "execution": "disabled"
                        }));
                    }

                    let bot_user_id: String = inst.get("bot_user_id");
                    let inst_state: String = inst.get("state");
                    let inst_generation: i32 = inst.get("generation");
                    let accepts_after: i64 = inst.get("accepts_events_after");
                    if inst_generation != route_generation
                        || !matches!(inst_state.as_str(), "active" | "scope-missing")
                        || event_time < accepts_after
                    {
                        return Err(SlackEventTxError::NotFound);
                    }

                    let ev_type = event.get("type").and_then(Value::as_str).unwrap_or("");
                    let ev_subtype = event.get("subtype").and_then(Value::as_str);
                    let ev_user = event.get("user").and_then(Value::as_str);

                    let is_message_change = ev_type == "message"
                        && matches!(ev_subtype, Some("message_changed" | "message_deleted"));
                    let is_uninstall = ev_type == "app_uninstalled";
                    let is_revocation = ev_type == "tokens_revoked";
                    let is_message = matches!(ev_type, "message" | "app_mention")
                        && !is_message_change
                        && ev_user.is_some_and(|u| u != bot_user_id)
                        && event.get("channel").and_then(Value::as_str).is_some()
                        && event.get("ts").and_then(Value::as_str).is_some();

                    let semantic_key = if is_message {
                        let ch = event.get("channel").and_then(Value::as_str).unwrap_or("");
                        let ts = event.get("ts").and_then(Value::as_str).unwrap_or("");
                        format!("message:{ch}:{ts}")
                    } else {
                        format!("event:{event_id}")
                    };
                    let disposition = if is_message {
                        "held"
                    } else if is_uninstall || is_revocation {
                        "lifecycle"
                    } else {
                        "ignored"
                    };
                    let stored_payload = if is_message || is_revocation || is_message_change {
                        event.clone()
                    } else {
                        json!({ "type": ev_type })
                    };

                    let row_id = Uuid::new_v4();
                    let inserted = c
                        .query_opt(
                            &format!(
                                "INSERT INTO {t_events} \
                                 (id, installation_id, generation, event_id, semantic_key, event_time, payload, disposition) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
                                 ON CONFLICT DO NOTHING RETURNING id"
                            ),
                            &[
                                &row_id,
                                &installation_id,
                                &route_generation,
                                &event_id,
                                &semantic_key,
                                &event_time,
                                &stored_payload,
                                &disposition,
                            ],
                        )
                        .await
                        .map_err(|_| SlackEventTxError::Unavailable)?;
                    if inserted.is_none() {
                        return Ok(json!({
                            "accepted": true,
                            "duplicate": true,
                            "execution": "disabled"
                        }));
                    }

                    if is_message_change {
                        let deleted = ev_subtype == Some("message_deleted");
                        if let Some(channel) = event.get("channel").and_then(Value::as_str) {
                            let ts = if deleted {
                                event.get("deleted_ts").and_then(Value::as_str)
                            } else {
                                event
                                    .get("message")
                                    .and_then(|m| m.get("ts"))
                                    .and_then(Value::as_str)
                            };
                            let changed_at = if deleted {
                                event.get("event_ts").and_then(Value::as_str)
                            } else {
                                event
                                    .get("message")
                                    .and_then(|m| m.get("edited"))
                                    .and_then(|e| e.get("ts"))
                                    .and_then(Value::as_str)
                                    .or_else(|| event.get("event_ts").and_then(Value::as_str))
                            };
                            if let (Some(ts), Some(changed_at)) = (ts, changed_at) {
                                let msg_val: Option<Value> = if deleted {
                                    None
                                } else {
                                    event.get("message").cloned().map(|mut m| {
                                        if let Some(obj) = m.as_object_mut() {
                                            obj.insert("type".to_string(), json!("message"));
                                            obj.insert("channel".to_string(), json!(channel));
                                        }
                                        m
                                    })
                                };
                                let _ = c
                                    .execute(
                                        &format!(
                                            "INSERT INTO {t_changes} \
                                             (installation_id, generation, channel, message_ts, changed_at, message) \
                                             VALUES ($1, $2, $3, $4, $5, $6) \
                                             ON CONFLICT (installation_id, generation, channel, message_ts) \
                                             DO UPDATE SET changed_at = EXCLUDED.changed_at, message = EXCLUDED.message \
                                             WHERE {t_changes}.message IS NOT NULL \
                                               AND (EXCLUDED.message IS NULL OR EXCLUDED.changed_at > {t_changes}.changed_at)"
                                        ),
                                        &[
                                            &installation_id,
                                            &route_generation,
                                            &channel,
                                            &ts,
                                            &changed_at,
                                            &msg_val,
                                        ],
                                    )
                                    .await;
                            }
                        }
                    }

                    if is_revocation
                        && let Some(oauth_users) = event
                            .get("tokens")
                            .and_then(|t| t.get("oauth"))
                            .and_then(Value::as_array)
                    {
                        for u in oauth_users.iter().filter_map(Value::as_str) {
                            let _ = c
                                .execute(
                                    &format!(
                                        "INSERT INTO {t_revocations} \
                                         (installation_id, generation, slack_user_id, event_id) \
                                         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING"
                                    ),
                                    &[&installation_id, &route_generation, &u, &event_id],
                                )
                                .await;
                            let _ = c
                                .execute(
                                    &format!(
                                        "UPDATE {t_identities} SET state = 'revoked', credential = NULL \
                                         WHERE installation_id = $1 AND generation = $2 AND slack_user_id = $3"
                                    ),
                                    &[&installation_id, &route_generation, &u],
                                )
                                .await;
                            let _ = c
                                .execute(
                                    &format!(
                                        "UPDATE {t_continuations} SET state = 'cancelled' \
                                         WHERE identity_id IN ( \
                                             SELECT id FROM {t_identities} \
                                             WHERE installation_id = $1 AND generation = $2 AND slack_user_id = $3 \
                                         )"
                                    ),
                                    &[&installation_id, &route_generation, &u],
                                )
                                .await;
                        }
                    }

                    let bot_revoked = is_revocation
                        && event
                            .get("tokens")
                            .and_then(|t| t.get("bot"))
                            .and_then(Value::as_array)
                            .is_some_and(|arr| {
                                arr.iter().any(|v| v.as_str() == Some(bot_user_id.as_str()))
                            });
                    if is_uninstall || bot_revoked {
                        let _ = c
                            .execute(
                                &format!(
                                    "UPDATE {t_inst} SET state = 'revoked', generation = generation + 1, bot_credential = NULL \
                                     WHERE id = $1 AND generation = $2"
                                ),
                                &[&installation_id, &route_generation],
                            )
                            .await;
                        let _ = c
                            .execute(
                                &format!(
                                    "UPDATE {t_identities} SET state = 'revoked', credential = NULL \
                                     WHERE installation_id = $1"
                                ),
                                &[&installation_id],
                            )
                            .await;
                        let _ = c
                            .execute(
                                &format!(
                                    "UPDATE {t_continuations} SET state = 'cancelled' \
                                     WHERE identity_id IN (SELECT id FROM {t_identities} WHERE installation_id = $1)"
                                ),
                                &[&installation_id],
                            )
                            .await;
                    }

                    Ok(json!({
                        "accepted": true,
                        "duplicate": false,
                        "execution": "disabled"
                    }))
                })
            },
        )
        .await;

    match result {
        Ok(payload) => (StatusCode::OK, Json(payload)).into_response(),
        Err(SlackEventTxError::NotFound) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "slack-installation-unavailable" })),
        )
            .into_response(),
        Err(SlackEventTxError::Unavailable) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "slack-event-unavailable" })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod slack_events_tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn slack_signature_valid_and_invalid() {
        let secret = "test-signing-secret";
        let ts = Utc::now().timestamp().to_string();
        let body = br#"{"type":"url_verification","challenge":"abc"}"#;
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(b"v0:");
        mac.update(ts.as_bytes());
        mac.update(b":");
        mac.update(body);
        let sig = format!("v0={}", hex::encode(mac.finalize().into_bytes()));

        let mut headers = HeaderMap::new();
        headers.insert(
            "x-slack-request-timestamp",
            HeaderValue::from_str(&ts).unwrap(),
        );
        headers.insert("x-slack-signature", HeaderValue::from_str(&sig).unwrap());
        assert!(verify_slack_signature(secret, &headers, body).is_ok());

        headers.insert("x-slack-signature", HeaderValue::from_static("v0=deadbeef"));
        assert!(verify_slack_signature(secret, &headers, body).is_err());

        let stale_ts = (Utc::now().timestamp() - 600).to_string();
        headers.insert(
            "x-slack-request-timestamp",
            HeaderValue::from_str(&stale_ts).unwrap(),
        );
        assert!(verify_slack_signature(secret, &headers, body).is_err());
    }
}
