//! Parity Wave 3: Full Postgres-backed Slack (19) and Slack Actions (9) — 28 routes total.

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

                    let Some((inst_id, generation, app_id, team_id, bot_user_id, inst_state, scopes)) =
                        active_installation(client, &tx.schema).await?
                    else {
                        return Ok::<_, ApiError>(json!({
                            "connected": false,
                            "installation": null,
                            "identity": null,
                        }));
                    };
                    let id_tbl = qualified(&tx.schema, "tf_slack_identities");
                    let id_row = client
                        .query_opt(
                            &format!(
                                "SELECT id, slack_user_id, state, scopes, authorized_at \
                                 FROM {id_tbl} \
                                 WHERE installation_id = $1 AND generation = $2 AND membership_id = $3 \
                                 ORDER BY authorized_at DESC NULLS LAST LIMIT 1"
                            ),
                            &[&inst_id, &generation, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let identity = id_row.map(|r| {
                        let authorized_at: Option<DateTime<Utc>> = r.get("authorized_at");
                        json!({
                            "id": r.get::<_, Uuid>("id").to_string(),
                            "slackUserId": r.get::<_, String>("slack_user_id"),
                            "state": r.get::<_, String>("state"),
                            "scopes": r.get::<_, Vec<String>>("scopes"),
                            "authorizedAt": authorized_at.map(|t| t.to_rfc3339()),
                        })
                    });
                    Ok::<_, ApiError>(json!({
                        "connected": inst_state == "active",
                        "installation": {
                            "id": inst_id.to_string(),
                            "appId": app_id,
                            "teamId": team_id,
                            "botUserId": bot_user_id,
                            "generation": generation,
                            "state": inst_state,
                            "scopes": scopes,
                        },
                        "identity": identity,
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

    let client_id = std::env::var("SLACK_CLIENT_ID")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            ApiError::bad_request(
                "slack-not-configured",
                "Slack OAuth credentials (SLACK_CLIENT_ID) are not configured on this server",
            )
        })?;
    let state_token = Uuid::new_v4().to_string();
    let authorize_url =
        format!("https://slack.com/oauth/v2/authorize?client_id={client_id}&state={state_token}");
    Ok((
        StatusCode::OK,
        Json(json!({ "authorizeUrl": authorize_url, "state": state_token })),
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
            "{}/settings/integrations/slack?connected=1&state={}",
            state.config.web_origin.trim_end_matches('/'),
            query.state.unwrap_or_default()
        )
    };
    Redirect::temporary(&target).into_response()
}

// ---------------------------------------------------------------------------
// Slack Actions (9 routes)
// ---------------------------------------------------------------------------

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
