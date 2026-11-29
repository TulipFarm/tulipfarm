//! Parity Wave 3: Full Postgres-backed Social Accounts, Channels, Platform Apps, Posts, and OAuth
//! — 21 routes total.

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Duration, Utc};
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

const ALL_PLATFORMS: &[&str] = &[
    "linkedin",
    "youtube",
    "facebook",
    "instagram",
    "threads",
    "pinterest",
    "tiktok",
    "x",
    "reddit",
];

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

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

fn validate_platform(platform: &str) -> Result<(), ApiError> {
    if !ALL_PLATFORMS.contains(&platform) {
        return Err(ApiError::bad_request(
            "invalid-platform",
            format!("Unsupported social platform: {platform}"),
        ));
    }
    Ok(())
}

fn default_access_tier(platform: &str) -> &'static str {
    match platform {
        "linkedin" => "share",
        "facebook" | "instagram" | "threads" => "standard",
        "pinterest" => "standard",
        "tiktok" => "unaudited",
        "youtube" => "unverified",
        "x" | "reddit" => "paid",
        _ => "standard",
    }
}

fn validate_access_tier(platform: &str, tier: &str) -> Result<(), ApiError> {
    let valid = match platform {
        "linkedin" => matches!(tier, "share" | "community-management"),
        "facebook" | "instagram" | "threads" => matches!(tier, "standard" | "advanced"),
        "pinterest" => matches!(tier, "trial" | "standard"),
        "tiktok" => matches!(tier, "unaudited" | "audited"),
        "youtube" => matches!(tier, "unverified" | "verified"),
        "x" | "reddit" => tier == "paid",
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err(ApiError::bad_request(
            "invalid-access-tier",
            format!("Invalid accessTier '{tier}' for platform '{platform}'"),
        ))
    }
}

fn default_channel_kind(platform: &str) -> &'static str {
    match platform {
        "linkedin" => "member-profile",
        "youtube" => "youtube-channel",
        "facebook" => "facebook-page",
        "instagram" => "instagram-business",
        "threads" => "threads-profile",
        "pinterest" => "pinterest-account",
        "tiktok" => "tiktok-account",
        "x" => "x-account",
        "reddit" => "reddit-user",
        _ => "member-profile",
    }
}

async fn get_social_availability(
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

                    let apps_tbl = qualified(&tx.schema, "tf_social_platform_apps");
                    let rows = client
                        .query(&format!("SELECT DISTINCT platform FROM {apps_tbl}"), &[])
                        .await
                        .map_err(ApiError::from)?;
                    let configured: Vec<String> = rows.iter().map(|r| r.get("platform")).collect();
                    Ok::<_, ApiError>(json!({
                        "available": true,
                        "platforms": ALL_PLATFORMS,
                        "configuredPlatforms": configured,
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_social_platform_apps(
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

                    let tbl = qualified(&tx.schema, "tf_social_platform_apps");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, platform, name, client_id, access_tier, generation, created_by, created_at \
                                 FROM {tbl} ORDER BY created_at DESC"
                            ),
                            &[],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let apps: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let created_at: DateTime<Utc> = r.get("created_at");
                            json!({
                                "id": r.get::<_, Uuid>("id").to_string(),
                                "platform": r.get::<_, String>("platform"),
                                "name": r.get::<_, String>("name"),
                                "clientId": r.get::<_, String>("client_id"),
                                "accessTier": r.get::<_, String>("access_tier"),
                                "generation": r.get::<_, i32>("generation"),
                                "createdBy": r.get::<_, Uuid>("created_by").to_string(),
                                "createdAt": created_at.to_rfc3339(),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "platformApps": apps }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn create_social_platform_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let platform = body
        .get("platform")
        .and_then(Value::as_str)
        .unwrap_or("linkedin")
        .to_string();
    validate_platform(&platform)?;
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 120)
        .unwrap_or("Social App")
        .to_string();
    let client_id = body
        .get("clientId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 512)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "clientId is required"))?
        .to_string();
    let client_secret = body
        .get("clientSecret")
        .cloned()
        .unwrap_or_else(|| json!({ "redacted": true }));
    let access_tier = body
        .get("accessTier")
        .and_then(Value::as_str)
        .unwrap_or_else(|| default_access_tier(&platform))
        .to_string();
    validate_access_tier(&platform, &access_tier)?;

    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let platform = platform.clone();
                let name = name.clone();
                let client_id = client_id.clone();
                let client_secret = client_secret.clone();
                let access_tier = access_tier.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;

                    let tbl = qualified(&tx.schema, "tf_social_platform_apps");
                    let id = Uuid::new_v4();
                    let row = client
                        .query_one(
                            &format!(
                                "INSERT INTO {tbl} (id, platform, name, client_id, client_secret, access_tier, generation, created_by) \
                                 VALUES ($1, $2, $3, $4, $5, $6, 1, $7) \
                                 RETURNING created_at"
                            ),
                            &[&id, &platform, &name, &client_id, &client_secret, &access_tier, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let created_at: DateTime<Utc> = row.get("created_at");
                    Ok::<_, ApiError>(json!({
                        "platformApp": {
                            "id": id.to_string(),
                            "platform": platform,
                            "name": name,
                            "clientId": client_id,
                            "accessTier": access_tier,
                            "generation": 1,
                            "createdBy": member.id.to_string(),
                            "createdAt": created_at.to_rfc3339(),
                        }
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::CREATED, Json(payload)).into_response())
}

async fn replace_social_platform_app_secret(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, platform_app_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let pid = parse_uuid(&platform_app_id, "platformAppId")?;
    let client_secret = body
        .get("clientSecret")
        .cloned()
        .unwrap_or_else(|| json!({ "rotated": true }));
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let client_secret = client_secret.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;

                    let tbl = qualified(&tx.schema, "tf_social_platform_apps");
                    let row = client
                        .query_opt(
                            &format!(
                                "UPDATE {tbl} SET client_secret = $2, generation = generation + 1 \
                                 WHERE id = $1 RETURNING id, platform, name, client_id, access_tier, generation"
                            ),
                            &[&pid, &client_secret],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "not-found",
                                format!("social platform app {pid} not found"),
                            )
                        })?;
                    Ok::<_, ApiError>(json!({
                        "platformApp": {
                            "id": row.get::<_, Uuid>("id").to_string(),
                            "platform": row.get::<_, String>("platform"),
                            "name": row.get::<_, String>("name"),
                            "clientId": row.get::<_, String>("client_id"),
                            "accessTier": row.get::<_, String>("access_tier"),
                            "generation": row.get::<_, i32>("generation"),
                        }
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

fn project_social_account(r: &tokio_postgres::Row) -> Value {
    let created_at: DateTime<Utc> = r.get("created_at");
    let expires_at: Option<DateTime<Utc>> = r.get("expires_at");
    json!({
        "id": r.get::<_, Uuid>("id").to_string(),
        "platform": r.get::<_, String>("platform"),
        "ownership": r.get::<_, String>("ownership"),
        "ownerMembershipId": r.get::<_, Option<Uuid>>("owner_membership_id").map(|u| u.to_string()),
        "owningTeamId": r.get::<_, Option<Uuid>>("owning_team_id").map(|u| u.to_string()),
        "appSource": r.get::<_, String>("app_source"),
        "platformAppId": r.get::<_, Option<Uuid>>("platform_app_id").map(|u| u.to_string()),
        "generation": r.get::<_, i32>("generation"),
        "grantsVersion": r.get::<_, i32>("grants_version"),
        "state": r.get::<_, String>("state"),
        "identity": r.get::<_, Option<Value>>("identity"),
        "scopes": r.get::<_, Vec<String>>("scopes"),
        "expiresAt": expires_at.map(|t| t.to_rfc3339()),
        "createdAt": created_at.to_rfc3339(),
    })
}

async fn list_social_accounts(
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

                    let tbl = qualified(&tx.schema, "tf_social_accounts");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, platform, ownership, owner_membership_id, owning_team_id, \
                                        app_source, platform_app_id, generation, grants_version, state, \
                                        identity, scopes, expires_at, created_at \
                                 FROM {tbl} WHERE state <> 'disconnected' ORDER BY created_at DESC"
                            ),
                            &[],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let accounts: Vec<Value> = rows.iter().map(project_social_account).collect();
                    Ok::<_, ApiError>(json!({ "accounts": accounts }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn begin_social_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let platform = body
        .get("platform")
        .and_then(Value::as_str)
        .unwrap_or("linkedin")
        .to_string();
    validate_platform(&platform)?;
    let ownership = body
        .get("ownership")
        .and_then(Value::as_str)
        .filter(|s| *s == "personal" || *s == "business")
        .unwrap_or("personal")
        .to_string();
    let owning_team_id = body
        .get("owningTeamId")
        .and_then(Value::as_str)
        .map(|s| parse_uuid(s, "owningTeamId"))
        .transpose()?;
    let platform_app_id = body
        .get("platformAppId")
        .and_then(Value::as_str)
        .map(|s| parse_uuid(s, "platformAppId"))
        .transpose()?;

    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let platform = platform.clone();
                let ownership = ownership.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;

                    let apps_tbl = qualified(&tx.schema, "tf_social_platform_apps");
                    let app_row = if let Some(pid) = platform_app_id {
                        client
                            .query_opt(
                                &format!("SELECT id, generation, client_id FROM {apps_tbl} WHERE id = $1 AND platform = $2"),
                                &[&pid, &platform],
                            )
                            .await
                            .map_err(ApiError::from)?
                    } else {
                        client
                            .query_opt(
                                &format!("SELECT id, generation, client_id FROM {apps_tbl} WHERE platform = $1 ORDER BY created_at DESC LIMIT 1"),
                                &[&platform],
                            )
                            .await
                            .map_err(ApiError::from)?
                    };
                    let Some(app) = app_row else {
                        return Err(ApiError::bad_request(
                            "social-not-configured",
                            format!("No social platform OAuth app is configured for {platform}"),
                        ));
                    };
                    let app_id: Uuid = app.get("id");
                    let app_gen: i32 = app.get("generation");
                    let owner_mid = if ownership == "personal" {
                        Some(member.id)
                    } else {
                        None
                    };
                    if ownership == "business" && owning_team_id.is_none() {
                        return Err(ApiError::bad_request(
                            "invalid-request",
                            "owningTeamId is required for business social accounts",
                        ));
                    }

                    let acc_tbl = qualified(&tx.schema, "tf_social_accounts");
                    let account_id = Uuid::new_v4();
                    let scopes: Vec<String> = Vec::new();
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {acc_tbl} \
                                 (id, platform, ownership, owner_membership_id, owning_team_id, \
                                  app_source, platform_app_id, app_generation, generation, grants_version, \
                                  state, scopes, credential_version) \
                                 VALUES ($1, $2, $3, $4, $5, 'workspace', $6, $7, 1, 1, 'authorizing', $8, 1)"
                            ),
                            &[&account_id, &platform, &ownership, &owner_mid, &owning_team_id, &app_id, &app_gen, &scopes],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let state_tok = Uuid::new_v4().to_string();
                    Ok::<_, ApiError>(json!({
                        "accountId": account_id.to_string(),
                        "state": state_tok,
                        "status": "authorizing",
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::CREATED, Json(payload)).into_response())
}

async fn get_social_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&account_id, "accountId")?;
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

                    let tbl = qualified(&tx.schema, "tf_social_accounts");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, platform, ownership, owner_membership_id, owning_team_id, \
                                        app_source, platform_app_id, generation, grants_version, state, \
                                        identity, scopes, expires_at, created_at \
                                 FROM {tbl} WHERE id = $1"
                            ),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "not-found",
                                format!("social account {aid} not found"),
                            )
                        })?;
                    Ok::<_, ApiError>(json!({ "account": project_social_account(&row) }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn reconnect_social_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&account_id, "accountId")?;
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

                    let tbl = qualified(&tx.schema, "tf_social_accounts");
                    let row = client
                        .query_opt(
                            &format!(
                                "UPDATE {tbl} SET state = 'authorizing', generation = generation + 1 \
                                 WHERE id = $1 RETURNING id, generation"
                            ),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "not-found",
                                format!("social account {aid} not found"),
                            )
                        })?;
                    Ok::<_, ApiError>(json!({
                        "accountId": row.get::<_, Uuid>("id").to_string(),
                        "generation": row.get::<_, i32>("generation"),
                        "state": "authorizing",
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn disconnect_social_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&account_id, "accountId")?;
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

                    let tbl = qualified(&tx.schema, "tf_social_accounts");
                    let updated = client
                        .execute(
                            &format!(
                                "UPDATE {tbl} SET state = 'disconnected', credential = NULL \
                                 WHERE id = $1"
                            ),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    if updated == 0 {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("social account {aid} not found"),
                        ));
                    }
                    Ok::<_, ApiError>(
                        json!({ "accountId": aid.to_string(), "state": "disconnected" }),
                    )
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_social_account_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&account_id, "accountId")?;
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

                    let tbl = qualified(&tx.schema, "tf_social_account_grants");
                    let rows = client
                        .query(
                            &format!("SELECT permission, membership_id, team_id FROM {tbl} WHERE account_id = $1"),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let grants: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let mid: Option<Uuid> = r.get("membership_id");
                            let tid: Option<Uuid> = r.get("team_id");
                            json!({
                                "permission": r.get::<_, String>("permission"),
                                "kind": if mid.is_some() { "member" } else { "team" },
                                "id": mid.or(tid).map(|u| u.to_string()),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "accountId": aid.to_string(), "grants": grants }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_social_account_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&account_id, "accountId")?;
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

                    let acc_tbl = qualified(&tx.schema, "tf_social_accounts");
                    let grants_tbl = qualified(&tx.schema, "tf_social_account_grants");
                    let updated = client
                        .execute(
                            &format!("UPDATE {acc_tbl} SET grants_version = grants_version + 1 WHERE id = $1"),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    if updated == 0 {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("social account {aid} not found"),
                        ));
                    }
                    client
                        .execute(&format!("DELETE FROM {grants_tbl} WHERE account_id = $1"), &[&aid])
                        .await
                        .map_err(ApiError::from)?;
                    let grants = body
                        .get("grants")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    for g in &grants {
                        let perm = g.get("permission").and_then(Value::as_str).unwrap_or("use");
                        let kind = g.get("kind").and_then(Value::as_str).unwrap_or("member");
                        let Some(gid) = g
                            .get("id")
                            .and_then(Value::as_str)
                            .and_then(|s| Uuid::parse_str(s).ok())
                        else {
                            continue;
                        };
                        if kind == "member" {
                            client
                                .execute(
                                    &format!("INSERT INTO {grants_tbl} (account_id, permission, membership_id, team_id) VALUES ($1, $2, $3, NULL)"),
                                    &[&aid, &perm, &gid],
                                )
                                .await
                                .map_err(ApiError::from)?;
                        } else {
                            client
                                .execute(
                                    &format!("INSERT INTO {grants_tbl} (account_id, permission, membership_id, team_id) VALUES ($1, $2, NULL, $3)"),
                                    &[&aid, &perm, &gid],
                                )
                                .await
                                .map_err(ApiError::from)?;
                        }
                    }
                    Ok::<_, ApiError>(json!({ "accountId": aid.to_string(), "grants": grants }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

fn project_social_channel(r: &tokio_postgres::Row) -> Value {
    let created_at: DateTime<Utc> = r.get("created_at");
    json!({
        "id": r.get::<_, Uuid>("id").to_string(),
        "accountId": r.get::<_, Uuid>("account_id").to_string(),
        "platform": r.get::<_, String>("platform"),
        "channelKind": r.get::<_, String>("channel_kind"),
        "platformChannelId": r.get::<_, String>("platform_channel_id"),
        "displayName": r.get::<_, String>("display_name"),
        "handle": r.get::<_, Option<String>>("handle"),
        "avatarUrl": r.get::<_, Option<String>>("avatar_url"),
        "version": r.get::<_, i32>("version"),
        "enabled": r.get::<_, bool>("enabled"),
        "engagementPolicy": r.get::<_, String>("engagement_policy"),
        "createdAt": created_at.to_rfc3339(),
    })
}

async fn list_social_account_channels(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&account_id, "accountId")?;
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

                    let tbl = qualified(&tx.schema, "tf_social_channels");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, account_id, platform, channel_kind, platform_channel_id, \
                                        display_name, handle, avatar_url, version, enabled, engagement_policy, created_at \
                                 FROM {tbl} WHERE account_id = $1 AND removed_at IS NULL ORDER BY created_at DESC"
                            ),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let channels: Vec<Value> = rows.iter().map(project_social_channel).collect();
                    Ok::<_, ApiError>(json!({ "accountId": aid.to_string(), "channels": channels }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_social_channels(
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

                    let tbl = qualified(&tx.schema, "tf_social_channels");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, account_id, platform, channel_kind, platform_channel_id, \
                                        display_name, handle, avatar_url, version, enabled, engagement_policy, created_at \
                                 FROM {tbl} WHERE removed_at IS NULL ORDER BY created_at DESC"
                            ),
                            &[],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let channels: Vec<Value> = rows.iter().map(project_social_channel).collect();
                    Ok::<_, ApiError>(json!({ "channels": channels }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn create_social_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let account_id = body
        .get("accountId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "accountId is required"))?;
    let aid = parse_uuid(account_id, "accountId")?;
    let platform_channel_id = body
        .get("platformChannelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "platformChannelId is required"))?
        .to_string();
    let display_name = body
        .get("displayName")
        .or_else(|| body.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("Channel")
        .chars()
        .take(200)
        .collect::<String>();
    let handle = body
        .get("handle")
        .and_then(Value::as_str)
        .map(str::to_string);
    let avatar_url = body
        .get("avatarUrl")
        .and_then(Value::as_str)
        .map(str::to_string);
    let engagement_policy = match body.get("engagementPolicy").and_then(Value::as_str) {
        Some("automatic-within-authorization") => "automatic-within-authorization".to_string(),
        _ => "approve-each".to_string(),
    };
    let req_channel_kind = body
        .get("channelKind")
        .and_then(Value::as_str)
        .map(str::to_string);

    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let platform_channel_id = platform_channel_id.clone();
                let display_name = display_name.clone();
                let handle = handle.clone();
                let avatar_url = avatar_url.clone();
                let engagement_policy = engagement_policy.clone();
                let req_channel_kind = req_channel_kind.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;

                    let acc_tbl = qualified(&tx.schema, "tf_social_accounts");
                    let acc = client
                        .query_opt(
                            &format!("SELECT platform, generation FROM {acc_tbl} WHERE id = $1"),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "not-found",
                                format!("social account {aid} not found"),
                            )
                        })?;
                    let platform: String = acc.get("platform");
                    let account_generation: i32 = acc.get("generation");
                    let channel_kind = req_channel_kind
                        .unwrap_or_else(|| default_channel_kind(&platform).to_string());

                    let ch_tbl = qualified(&tx.schema, "tf_social_channels");
                    let id = Uuid::new_v4();
                    let row = client
                        .query_one(
                            &format!(
                                "INSERT INTO {ch_tbl} \
                                 (id, account_id, platform, channel_kind, platform_channel_id, display_name, \
                                  handle, avatar_url, account_generation, version, enabled, engagement_policy) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, true, $10) \
                                 RETURNING id, account_id, platform, channel_kind, platform_channel_id, \
                                           display_name, handle, avatar_url, version, enabled, engagement_policy, created_at"
                            ),
                            &[
                                &id,
                                &aid,
                                &platform,
                                &channel_kind,
                                &platform_channel_id,
                                &display_name,
                                &handle,
                                &avatar_url,
                                &account_generation,
                                &engagement_policy,
                            ],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<_, ApiError>(json!({ "channel": project_social_channel(&row) }))
                })
            },
        )
        .await?;
    Ok((StatusCode::CREATED, Json(payload)).into_response())
}

async fn get_social_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, channel_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&channel_id, "channelId")?;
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

                    let tbl = qualified(&tx.schema, "tf_social_channels");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, account_id, platform, channel_kind, platform_channel_id, \
                                        display_name, handle, avatar_url, version, enabled, engagement_policy, created_at \
                                 FROM {tbl} WHERE id = $1 AND removed_at IS NULL"
                            ),
                            &[&cid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "not-found",
                                format!("social channel {cid} not found"),
                            )
                        })?;
                    Ok::<_, ApiError>(json!({ "channel": project_social_channel(&row) }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_social_channel_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, channel_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&channel_id, "channelId")?;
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

                    let ch_tbl = qualified(&tx.schema, "tf_social_channels");
                    let grants_tbl = qualified(&tx.schema, "tf_social_channel_grants");
                    let updated = client
                        .execute(
                            &format!("UPDATE {ch_tbl} SET version = version + 1 WHERE id = $1 AND removed_at IS NULL"),
                            &[&cid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    if updated == 0 {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("social channel {cid} not found"),
                        ));
                    }
                    client
                        .execute(&format!("DELETE FROM {grants_tbl} WHERE channel_id = $1"), &[&cid])
                        .await
                        .map_err(ApiError::from)?;
                    let grants = body
                        .get("grants")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    for g in &grants {
                        let perm = g.get("permission").and_then(Value::as_str).unwrap_or("publish");
                        let kind = g.get("kind").and_then(Value::as_str).unwrap_or("member");
                        let Some(gid) = g
                            .get("id")
                            .and_then(Value::as_str)
                            .and_then(|s| Uuid::parse_str(s).ok())
                        else {
                            continue;
                        };
                        if kind == "member" {
                            client
                                .execute(
                                    &format!("INSERT INTO {grants_tbl} (channel_id, permission, membership_id, team_id) VALUES ($1, $2, $3, NULL)"),
                                    &[&cid, &perm, &gid],
                                )
                                .await
                                .map_err(ApiError::from)?;
                        } else {
                            client
                                .execute(
                                    &format!("INSERT INTO {grants_tbl} (channel_id, permission, membership_id, team_id) VALUES ($1, $2, NULL, $3)"),
                                    &[&cid, &perm, &gid],
                                )
                                .await
                                .map_err(ApiError::from)?;
                        }
                    }
                    Ok::<_, ApiError>(json!({ "channelId": cid.to_string(), "grants": grants }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn create_social_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let command_id = body
        .get("commandId")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .unwrap_or_else(Uuid::new_v4);
    let origin = body
        .get("origin")
        .cloned()
        .filter(|v| v.get("kind").and_then(Value::as_str).is_some())
        .unwrap_or_else(|| json!({ "kind": "conversation" }));
    let payload_val = body.get("payload").cloned().unwrap_or_else(|| body.clone());
    let sources = body.get("sources").cloned().unwrap_or_else(|| json!([]));
    let review_choices = body
        .get("reviewChoices")
        .cloned()
        .filter(Value::is_array)
        .unwrap_or_else(|| json!([]));
    let digest = sha256_hex(&payload_val.to_string());
    let expires_at = Utc::now() + Duration::days(7);

    let runtime = require_runtime(&state)?;
    let result = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let origin = origin.clone();
                let payload_val = payload_val.clone();
                let sources = sources.clone();
                let review_choices = review_choices.clone();
                let digest = digest.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;

                    let posts_tbl = qualified(&tx.schema, "tf_social_posts");
                    let revs_tbl = qualified(&tx.schema, "tf_social_revisions");
                    let post_id = Uuid::new_v4();
                    let row = client
                        .query_one(
                            &format!(
                                "INSERT INTO {posts_tbl} (id, command_id, origin, author_membership_id, current_revision) \
                                 VALUES ($1, $2, $3, $4, 1) RETURNING created_at"
                            ),
                            &[&post_id, &command_id, &origin, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let created_at: DateTime<Utc> = row.get("created_at");
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {revs_tbl} \
                                 (post_id, number, content_digest, payload, sources, mcp_derived, private_task_derived, review_choices, expires_at) \
                                 VALUES ($1, 1, $2, $3, $4, false, false, $5, $6)"
                            ),
                            &[&post_id, &digest, &payload_val, &sources, &review_choices, &expires_at],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<_, ApiError>(json!({
                        "post": {
                            "id": post_id.to_string(),
                            "commandId": command_id.to_string(),
                            "origin": origin,
                            "authorMembershipId": member.id.to_string(),
                            "currentRevision": 1,
                            "contentDigest": digest,
                            "payload": payload_val,
                            "createdAt": created_at.to_rfc3339(),
                        }
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::CREATED, Json(result)).into_response())
}

async fn get_social_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, post_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let pid = parse_uuid(&post_id, "postId")?;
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

                    let posts_tbl = qualified(&tx.schema, "tf_social_posts");
                    let revs_tbl = qualified(&tx.schema, "tf_social_revisions");
                    let decs_tbl = qualified(&tx.schema, "tf_social_decisions");
                    let post = client
                        .query_opt(
                            &format!(
                                "SELECT id, command_id, origin, author_membership_id, current_revision, created_at \
                                 FROM {posts_tbl} WHERE id = $1"
                            ),
                            &[&pid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("not-found", format!("social post {pid} not found"))
                        })?;
                    let rev_rows = client
                        .query(
                            &format!(
                                "SELECT number, content_digest, payload, sources, review_choices, expires_at, created_at \
                                 FROM {revs_tbl} WHERE post_id = $1 ORDER BY number ASC"
                            ),
                            &[&pid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let dec_rows = client
                        .query(
                            &format!(
                                "SELECT id, revision, decision, decider_membership_id, decided_at \
                                 FROM {decs_tbl} WHERE post_id = $1 ORDER BY decided_at DESC"
                            ),
                            &[&pid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let created_at: DateTime<Utc> = post.get("created_at");
                    let revisions: Vec<Value> = rev_rows
                        .iter()
                        .map(|r| {
                            let exp: DateTime<Utc> = r.get("expires_at");
                            let cat: DateTime<Utc> = r.get("created_at");
                            json!({
                                "number": r.get::<_, i32>("number"),
                                "contentDigest": r.get::<_, String>("content_digest"),
                                "payload": r.get::<_, Value>("payload"),
                                "sources": r.get::<_, Value>("sources"),
                                "reviewChoices": r.get::<_, Value>("review_choices"),
                                "expiresAt": exp.to_rfc3339(),
                                "createdAt": cat.to_rfc3339(),
                            })
                        })
                        .collect();
                    let decisions: Vec<Value> = dec_rows
                        .iter()
                        .map(|r| {
                            let dt: DateTime<Utc> = r.get("decided_at");
                            json!({
                                "id": r.get::<_, Uuid>("id").to_string(),
                                "revision": r.get::<_, i32>("revision"),
                                "decision": r.get::<_, String>("decision"),
                                "deciderMembershipId": r.get::<_, Uuid>("decider_membership_id").to_string(),
                                "decidedAt": dt.to_rfc3339(),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({
                        "post": {
                            "id": post.get::<_, Uuid>("id").to_string(),
                            "commandId": post.get::<_, Uuid>("command_id").to_string(),
                            "origin": post.get::<_, Value>("origin"),
                            "authorMembershipId": post.get::<_, Uuid>("author_membership_id").to_string(),
                            "currentRevision": post.get::<_, i32>("current_revision"),
                            "createdAt": created_at.to_rfc3339(),
                            "revisions": revisions,
                            "decisions": decisions,
                        }
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn create_social_post_revision(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, post_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let pid = parse_uuid(&post_id, "postId")?;
    let payload_val = body.get("payload").cloned().unwrap_or_else(|| body.clone());
    let sources = body.get("sources").cloned().unwrap_or_else(|| json!([]));
    let review_choices = body
        .get("reviewChoices")
        .cloned()
        .filter(Value::is_array)
        .unwrap_or_else(|| json!([]));
    let digest = sha256_hex(&payload_val.to_string());
    let expires_at = Utc::now() + Duration::days(7);

    let runtime = require_runtime(&state)?;
    let result = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let payload_val = payload_val.clone();
                let sources = sources.clone();
                let review_choices = review_choices.clone();
                let digest = digest.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;

                    let posts_tbl = qualified(&tx.schema, "tf_social_posts");
                    let revs_tbl = qualified(&tx.schema, "tf_social_revisions");
                    let row = client
                        .query_opt(
                            &format!(
                                "UPDATE {posts_tbl} SET current_revision = current_revision + 1 \
                                 WHERE id = $1 RETURNING current_revision"
                            ),
                            &[&pid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("not-found", format!("social post {pid} not found"))
                        })?;
                    let next_rev: i32 = row.get("current_revision");
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {revs_tbl} \
                                 (post_id, number, content_digest, payload, sources, mcp_derived, private_task_derived, review_choices, expires_at) \
                                 VALUES ($1, $2, $3, $4, $5, false, false, $6, $7)"
                            ),
                            &[&pid, &next_rev, &digest, &payload_val, &sources, &review_choices, &expires_at],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<_, ApiError>(json!({
                        "postId": pid.to_string(),
                        "revision": next_rev,
                        "contentDigest": digest,
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::CREATED, Json(result)).into_response())
}

async fn decide_social_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, post_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let pid = parse_uuid(&post_id, "postId")?;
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
    let review_choices = if decision == "approve" {
        body.get("reviewChoices").cloned().filter(Value::is_array)
    } else {
        None
    };

    let runtime = require_runtime(&state)?;
    let result = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let decision = decision.clone();
                let review_choices = review_choices.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;

                    let posts_tbl = qualified(&tx.schema, "tf_social_posts");
                    let revs_tbl = qualified(&tx.schema, "tf_social_revisions");
                    let decs_tbl = qualified(&tx.schema, "tf_social_decisions");
                    let rev_row = client
                        .query_opt(
                            &format!(
                                "SELECT p.current_revision, r.content_digest \
                                 FROM {posts_tbl} p \
                                 JOIN {revs_tbl} r ON r.post_id = p.id AND r.number = p.current_revision \
                                 WHERE p.id = $1"
                            ),
                            &[&pid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("not-found", format!("social post {pid} not found"))
                        })?;
                    let revision: i32 = rev_row.get("current_revision");
                    let content_digest: String = rev_row.get("content_digest");
                    let batch_digest = sha256_hex(&format!("{pid}:{revision}:{content_digest}"));
                    let dec_id = Uuid::new_v4();
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {decs_tbl} \
                                 (id, post_id, revision, content_digest, batch_digest, decision, review_choices, decider_membership_id) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                            ),
                            &[
                                &dec_id,
                                &pid,
                                &revision,
                                &content_digest,
                                &batch_digest,
                                &decision,
                                &review_choices,
                                &member.id,
                            ],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<_, ApiError>(json!({
                        "decision": {
                            "id": dec_id.to_string(),
                            "postId": pid.to_string(),
                            "revision": revision,
                            "decision": decision,
                        }
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(result)).into_response())
}

async fn social_oauth_callback(
    State(state): State<AppState>,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let target = if let Some(err) = query.error {
        format!(
            "{}/settings/integrations/social?error={}",
            state.config.web_origin.trim_end_matches('/'),
            err
        )
    } else {
        format!(
            "{}/settings/integrations/social?connected=1&state={}",
            state.config.web_origin.trim_end_matches('/'),
            query.state.unwrap_or_default()
        )
    };
    Redirect::temporary(&target).into_response()
}
