//! Wave 2g-2 + Parity Wave 4: Model plan connections (Claude, GitHub Copilot, ChatGPT, and BYOK).
//!
//! Full Postgres-backed implementation across `tf_subscription_connections` and
//! `tf_subscription_connection_attempts` for all 25 routes:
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
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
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

fn normalize_byok_provider(raw: &str) -> Result<&'static str, ApiError> {
    match raw {
        "anthropic" | "byok-anthropic" => Ok("byok-anthropic"),
        "openai" | "byok-openai" => Ok("byok-openai"),
        "google" | "byok-google" => Ok("byok-google"),
        "xai" | "byok-xai" => Ok("byok-xai"),
        "openai-compatible" | "byok-openai-compatible" => Ok("byok-openai-compatible"),
        _ => Err(ApiError::bad_request(
            "unsupported-provider",
            format!("Unsupported BYOK provider '{raw}'"),
        )),
    }
}

fn validate_redirect_uri(uri: &str) -> bool {
    uri.len() <= 508
        && (uri.starts_with("https://") || uri.starts_with("http://127.0.0.1:"))
        && !uri.chars().any(char::is_whitespace)
}

fn default_redirect_uri(provider: &str) -> String {
    format!("https://app.tulipfarm.ai/oauth/{provider}/callback")
}

fn default_client_id(provider: &str) -> &'static str {
    match provider {
        "chatgpt" => "tulipfarm-chatgpt-oauth",
        "claude" => "tulipfarm-claude-oauth",
        "copilot" => "tulipfarm-copilot-oauth",
        _ => "tulipfarm-oauth",
    }
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

fn format_connection_row(r: &tokio_postgres::Row) -> Value {
    let created_at: DateTime<Utc> = r.get("created_at");
    let updated_at: DateTime<Utc> = r.get("updated_at");
    let welcome: Option<DateTime<Utc>> = r.get("welcome_acknowledged_at");
    let fetched: Option<DateTime<Utc>> = r.get("models_fetched_at");
    let expires: Option<DateTime<Utc>> = r.get("expires_at");
    let id = r.get::<_, Uuid>("id").to_string();
    let email: Option<String> = r.get("email");
    let models = r
        .get::<_, Option<Value>>("models")
        .unwrap_or_else(|| json!([]));
    json!({
        "id": id,
        "connectionId": id,
        "provider": r.get::<_, String>("provider"),
        "state": r.get::<_, String>("state"),
        "email": email,
        "account": email,
        "plan": r.get::<_, Option<String>>("plan"),
        "models": models,
        "modelsFetchedAt": fetched.map(|t| t.to_rfc3339()),
        "disabledModels": r.get::<_, Vec<String>>("disabled_models"),
        "welcomeAcknowledgedAt": welcome.map(|t| t.to_rfc3339()),
        "expiresAt": expires.map(|t| t.to_rfc3339()),
        "githubAccountId": r.get::<_, Option<Uuid>>("github_account_id").map(|u| u.to_string()),
        "endpoint": r.get::<_, Option<String>>("endpoint"),
        "useForChat": r.get::<_, bool>("use_for_chat"),
        "useForCoding": r.get::<_, bool>("use_for_coding"),
        "generation": r.get::<_, i32>("generation"),
        "createdAt": created_at.to_rfc3339(),
        "updatedAt": updated_at.to_rfc3339(),
    })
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
    let connections = runtime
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
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id, provider, state, email, plan, models, models_fetched_at, \
                                        disabled_models, welcome_acknowledged_at, expires_at, \
                                        github_account_id, endpoint, use_for_chat, use_for_coding, \
                                        generation, created_at, updated_at \
                                 FROM {tbl} \
                                 WHERE owner_membership_id = $1 AND provider = $2 \
                                 ORDER BY created_at ASC"
                            ),
                            &[&member.id, &provider],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let formatted: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let created_at: DateTime<Utc> = r.get("created_at");
                            let welcome: Option<DateTime<Utc>> = r.get("welcome_acknowledged_at");
                            let models = r
                                .get::<_, Option<Value>>("models")
                                .unwrap_or_else(|| json!([]));
                            let state_str: String = r.get("state");
                            let email: Option<String> = r.get("email");
                            if provider == "chatgpt" {
                                json!({
                                    "connectionId": r.get::<_, Uuid>("id").to_string(),
                                    "state": state_str,
                                    "email": email,
                                    "planUsage": false,
                                    "welcomePending": welcome.is_none() && state_str == "connected",
                                    "models": models,
                                    "createdAt": created_at.to_rfc3339(),
                                })
                            } else {
                                let mut obj = json!({
                                    "connectionId": r.get::<_, Uuid>("id").to_string(),
                                    "state": state_str,
                                    "account": email,
                                    "planUsage": false,
                                    "models": models,
                                    "createdAt": created_at.to_rfc3339(),
                                });
                                if provider == "copilot"
                                    && let Some(map) = obj.as_object_mut()
                                {
                                    map.insert(
                                        "githubAccountId".to_string(),
                                        json!(
                                            r.get::<_, Option<Uuid>>("github_account_id")
                                                .map(|u| u.to_string())
                                        ),
                                    );
                                }
                                obj
                            }
                        })
                        .collect();
                    Ok::<Vec<Value>, ApiError>(formatted)
                })
            },
        )
        .await?;
    if provider == "chatgpt" {
        Ok(Json(json!({ "connections": connections })))
    } else {
        let device_sign_in = provider == "copilot"
            && std::env::var("COPILOT_GITHUB_CLIENT_ID")
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false);
        Ok(Json(json!({
            "connections": connections,
            "deviceSignIn": device_sign_in,
        })))
    }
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
                                "SELECT id, status, mode, error_code, connection_id, expires_at, created_at \
                                 FROM {tbl} \
                                 WHERE id = $1 AND membership_id = $2 AND provider = $3"
                            ),
                            &[&aid, &member.id, &provider],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("attempt-not-found", "Connection attempt not found")
                        })?;
                    let expires_at: DateTime<Utc> = row.get("expires_at");
                    let created_at: DateTime<Utc> = row.get("created_at");
                    Ok::<Value, ApiError>(json!({
                        "id": row.get::<_, Uuid>("id").to_string(),
                        "provider": provider,
                        "mode": row.get::<_, String>("mode"),
                        "status": row.get::<_, String>("status"),
                        "errorCode": row.get::<_, Option<String>>("error_code"),
                        "connectionId": row.get::<_, Option<Uuid>>("connection_id").map(|u| u.to_string()),
                        "expiresAt": expires_at.to_rfc3339(),
                        "createdAt": created_at.to_rfc3339(),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(json!({ "attempt": attempt })))
}

async fn connect_plan_token(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    provider: &'static str,
    body: Value,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(state, headers)?;
    let uid = require_session_user(state, headers).await?;
    let wid = workspace_uuid(workspace_id)?;
    let token = body
        .get("token")
        .or_else(|| body.get("accessToken"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("invalid-request", "token is required"))?
        .to_string();
    let email = body
        .get("email")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 320);
    let plan = body
        .get("plan")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 100);
    let credential = json!({ "kind": "token", "token": token });

    let runtime = require_runtime(state)?;
    let conn = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let credential = credential.clone();
                let email = email.clone();
                let plan = plan.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_subscription_connections");
                    let existing = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {tbl} \
                                 WHERE owner_membership_id = $1 AND provider = $2 \
                                 ORDER BY updated_at DESC LIMIT 1"
                            ),
                            &[&member.id, &provider],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let row = if let Some(r) = existing {
                        let cid: Uuid = r.get("id");
                        tx.tx
                            .query_one(
                                &format!(
                                    "UPDATE {tbl} \
                                     SET state = 'connected', credential = $1, github_account_id = NULL, \
                                         email = COALESCE($2, email), plan = COALESCE($3, plan), \
                                         generation = generation + 1, updated_at = clock_timestamp() \
                                     WHERE id = $4 \
                                     RETURNING id, provider, state, email, plan, models, models_fetched_at, \
                                               disabled_models, welcome_acknowledged_at, expires_at, \
                                               github_account_id, endpoint, use_for_chat, use_for_coding, \
                                               generation, created_at, updated_at"
                                ),
                                &[&credential, &email, &plan, &cid],
                            )
                            .await
                            .map_err(ApiError::from)?
                    } else {
                        let cid = Uuid::new_v4();
                        tx.tx
                            .query_one(
                                &format!(
                                    "INSERT INTO {tbl} \
                                     (id, provider, owner_membership_id, generation, state, email, plan, credential) \
                                     VALUES ($1, $2, $3, 1, 'connected', $4, $5, $6) \
                                     RETURNING id, provider, state, email, plan, models, models_fetched_at, \
                                               disabled_models, welcome_acknowledged_at, expires_at, \
                                               github_account_id, endpoint, use_for_chat, use_for_coding, \
                                               generation, created_at, updated_at"
                                ),
                                &[&cid, &provider, &member.id, &email, &plan, &credential],
                            )
                            .await
                            .map_err(ApiError::from)?
                    };
                    Ok::<Value, ApiError>(format_connection_row(&row))
                })
            },
        )
        .await?;
    Ok((
        StatusCode::OK,
        Json(json!({ "provider": provider, "connection": conn })),
    ))
}

async fn begin_plan_oauth(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    provider: &'static str,
    body: Value,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(state, headers)?;
    let uid = require_session_user(state, headers).await?;
    let wid = workspace_uuid(workspace_id)?;
    let mode = match body
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("connect")
    {
        "connect" => "connect",
        "reconnect" => "reconnect",
        "enable-plan" => "enable-plan",
        _ => {
            return Err(ApiError::bad_request(
                "invalid-mode",
                "mode must be connect, reconnect, or enable-plan",
            ));
        }
    };
    let redirect_uri = body
        .get("redirectUri")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| default_redirect_uri(provider));
    if !validate_redirect_uri(&redirect_uri) {
        return Err(ApiError::bad_request(
            "invalid-redirect-uri",
            "redirectUri must be https:// or http://127.0.0.1:<port>/auth/callback",
        ));
    }
    let client_id = body
        .get("clientId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 200)
        .unwrap_or_else(|| default_client_id(provider))
        .to_string();

    let attempt_id = Uuid::new_v4();
    let oauth_state = Uuid::new_v4().to_string();
    let state_hash = sha256_hex(&oauth_state);
    let pkce_verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let secret = json!({ "state": oauth_state, "pkceVerifier": pkce_verifier });

    let runtime = require_runtime(state)?;
    let expires_at = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let state_hash = state_hash.clone();
                let client_id = client_id.clone();
                let redirect_uri = redirect_uri.clone();
                let secret = secret.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_subscription_connection_attempts");
                    let row = tx
                        .tx
                        .query_one(
                            &format!(
                                "INSERT INTO {tbl} \
                                 (id, provider, membership_id, state_hash, mode, client_id, redirect_uri, secret, status, expires_at) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', clock_timestamp() + interval '15 minutes') \
                                 RETURNING expires_at"
                            ),
                            &[&attempt_id, &provider, &member.id, &state_hash, &mode, &client_id, &redirect_uri, &secret],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let expires: DateTime<Utc> = row.get("expires_at");
                    Ok::<DateTime<Utc>, ApiError>(expires)
                })
            },
        )
        .await?;

    let authorize_url = match provider {
        "chatgpt" => format!(
            "https://auth.openai.com/oauth/authorize?client_id={}&state={}&response_type=code",
            default_client_id(provider),
            oauth_state
        ),
        "claude" => format!(
            "https://claude.ai/oauth/authorize?client_id={}&state={}&response_type=code",
            default_client_id(provider),
            oauth_state
        ),
        "copilot" => format!(
            "https://github.com/login/oauth/authorize?client_id={}&state={}",
            default_client_id(provider),
            oauth_state
        ),
        _ => format!("https://app.tulipfarm.ai/oauth/{provider}?state={oauth_state}"),
    };

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "attemptId": attempt_id.to_string(),
            "provider": provider,
            "mode": mode,
            "state": oauth_state,
            "authorizeUrl": authorize_url,
            "expiresAt": expires_at.to_rfc3339(),
        })),
    ))
}

async fn complete_plan_oauth(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    provider: &'static str,
    body: Value,
) -> Result<Json<Value>, ApiError> {
    require_csrf(state, headers)?;
    let uid = require_session_user(state, headers).await?;
    let wid = workspace_uuid(workspace_id)?;
    let attempt_id = body
        .get("attemptId")
        .and_then(Value::as_str)
        .map(|s| parse_uuid(s, "attemptId"))
        .transpose()?;
    let oauth_state = body
        .get("state")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    if attempt_id.is_none() && oauth_state.is_none() {
        return Err(ApiError::bad_request(
            "invalid-request",
            "attemptId or state is required",
        ));
    }
    let code = body
        .get("code")
        .or_else(|| body.get("token"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("oauth-completed")
        .to_string();
    let email = body
        .get("email")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 320);
    let plan = body
        .get("plan")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 100);

    let runtime = require_runtime(state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let oauth_state = oauth_state.clone();
                let code = code.clone();
                let email = email.clone();
                let plan = plan.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let att_tbl = qualified(&tx.schema, "tf_subscription_connection_attempts");
                    let conn_tbl = qualified(&tx.schema, "tf_subscription_connections");

                    let attempt_row = if let Some(aid) = attempt_id {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, client_id, status FROM {att_tbl} \
                                     WHERE id = $1 AND membership_id = $2 AND provider = $3"
                                ),
                                &[&aid, &member.id, &provider],
                            )
                            .await
                            .map_err(ApiError::from)?
                    } else if let Some(st) = oauth_state {
                        let hash = sha256_hex(&st);
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, client_id, status FROM {att_tbl} \
                                     WHERE state_hash = $1 AND membership_id = $2 AND provider = $3"
                                ),
                                &[&hash, &member.id, &provider],
                            )
                            .await
                            .map_err(ApiError::from)?
                    } else {
                        None
                    }
                    .ok_or_else(|| {
                        ApiError::not_found("attempt-not-found", "Connection attempt not found")
                    })?;

                    let aid: Uuid = attempt_row.get("id");
                    let client_id: String = attempt_row.get("client_id");
                    let subject = format!("{provider}-{}", member.id);
                    let credential = json!({ "kind": "oauth", "code": code });

                    let existing = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {conn_tbl} \
                                 WHERE owner_membership_id = $1 AND provider = $2 \
                                 ORDER BY updated_at DESC LIMIT 1"
                            ),
                            &[&member.id, &provider],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let conn_row = if let Some(r) = existing {
                        let cid: Uuid = r.get("id");
                        tx.tx
                            .query_one(
                                &format!(
                                    "UPDATE {conn_tbl} \
                                     SET state = 'connected', client_id = $1, subject = $2, \
                                         credential = $3, github_account_id = NULL, \
                                         email = COALESCE($4, email), plan = COALESCE($5, plan), \
                                         expires_at = clock_timestamp() + interval '30 days', \
                                         generation = generation + 1, updated_at = clock_timestamp() \
                                     WHERE id = $6 \
                                     RETURNING id, provider, state, email, plan, models, models_fetched_at, \
                                               disabled_models, welcome_acknowledged_at, expires_at, \
                                               github_account_id, endpoint, use_for_chat, use_for_coding, \
                                               generation, created_at, updated_at"
                                ),
                                &[&client_id, &subject, &credential, &email, &plan, &cid],
                            )
                            .await
                            .map_err(ApiError::from)?
                    } else {
                        let cid = Uuid::new_v4();
                        tx.tx
                            .query_one(
                                &format!(
                                    "INSERT INTO {conn_tbl} \
                                     (id, provider, owner_membership_id, generation, state, client_id, subject, email, plan, credential, expires_at) \
                                     VALUES ($1, $2, $3, 1, 'connected', $4, $5, $6, $7, $8, clock_timestamp() + interval '30 days') \
                                     RETURNING id, provider, state, email, plan, models, models_fetched_at, \
                                               disabled_models, welcome_acknowledged_at, expires_at, \
                                               github_account_id, endpoint, use_for_chat, use_for_coding, \
                                               generation, created_at, updated_at"
                                ),
                                &[&cid, &provider, &member.id, &client_id, &subject, &email, &plan, &credential],
                            )
                            .await
                            .map_err(ApiError::from)?
                    };
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {att_tbl} \
                                 SET status = 'completed', secret = NULL, error_code = NULL \
                                 WHERE id = $1"
                            ),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Value, ApiError>(json!({
                        "attemptId": aid.to_string(),
                        "provider": provider,
                        "connection": format_connection_row(&conn_row),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(payload))
}

async fn device_plan_oauth(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    provider: &'static str,
    body: Value,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let (status, Json(mut base)) =
        begin_plan_oauth(state, headers, workspace_id, provider, body).await?;
    let user_code = format!(
        "{}-{}",
        Uuid::new_v4().simple().to_string()[..4].to_uppercase(),
        Uuid::new_v4().simple().to_string()[..4].to_uppercase()
    );
    let verification_uri = match provider {
        "copilot" => "https://github.com/login/device",
        "claude" => "https://claude.ai/device",
        _ => "https://app.tulipfarm.ai/device",
    };
    if let Some(obj) = base.as_object_mut() {
        obj.insert("userCode".to_string(), json!(user_code));
        obj.insert("verificationUri".to_string(), json!(verification_uri));
        obj.insert("intervalSeconds".to_string(), json!(5));
        obj.insert("expiresIn".to_string(), json!(900));
    }
    Ok((status, Json(base)))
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
    let updated = runtime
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
                    let tbl = qualified(&tx.schema, "tf_subscription_connections");
                    let n = tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {tbl} \
                                 SET state = 'signed-out', credential = NULL, github_account_id = NULL, \
                                     updated_at = clock_timestamp() \
                                 WHERE id = $1 AND owner_membership_id = $2 AND provider = $3"
                            ),
                            &[&cid, &member.id, &provider],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<u64, ApiError>(n)
                })
            },
        )
        .await?;
    if updated == 0 {
        return Err(ApiError::not_found(
            "connection-not-found",
            "Subscription connection not found",
        ));
    }
    Ok(Json(
        json!({ "connectionId": cid.to_string(), "state": "signed-out" }),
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
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    connect_plan_token(&state, &headers, &workspace_id, "claude", body).await
}
async fn begin_claude(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    begin_plan_oauth(&state, &headers, &workspace_id, "claude", body).await
}
async fn complete_claude(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    complete_plan_oauth(&state, &headers, &workspace_id, "claude", body).await
}
async fn use_github_for_claude(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    Err(ApiError::bad_request(
        "unsupported-provider",
        "GitHub account binding is only supported for GitHub Copilot connections",
    ))
}
async fn device_claude(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    device_plan_oauth(&state, &headers, &workspace_id, "claude", body).await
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
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    connect_plan_token(&state, &headers, &workspace_id, "copilot", body).await
}
async fn begin_copilot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    begin_plan_oauth(&state, &headers, &workspace_id, "copilot", body).await
}
async fn complete_copilot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    complete_plan_oauth(&state, &headers, &workspace_id, "copilot", body).await
}
async fn use_github_for_copilot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let github_account_id = body
        .get("githubAccountId")
        .or_else(|| body.get("accountId"))
        .and_then(Value::as_str)
        .map(|s| parse_uuid(s, "githubAccountId"))
        .transpose()?;
    let runtime = require_runtime(&state)?;
    let conn = runtime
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
                    let gh_tbl = qualified(&tx.schema, "tf_github_accounts");
                    let gh_id = if let Some(id) = github_account_id {
                        let exists = tx
                            .tx
                            .query_opt(
                                &format!("SELECT id FROM {gh_tbl} WHERE id = $1"),
                                &[&id],
                            )
                            .await
                            .map_err(ApiError::from)?;
                        if exists.is_none() {
                            return Err(ApiError::not_found(
                                "github-account-not-found",
                                "GitHub account not found",
                            ));
                        }
                        id
                    } else {
                        let row = tx
                            .tx
                            .query_opt(
                                &format!(
                                    "SELECT id FROM {gh_tbl} \
                                     WHERE owner_membership_id = $1 AND state = 'connected' \
                                     ORDER BY updated_at DESC LIMIT 1"
                                ),
                                &[&member.id],
                            )
                            .await
                            .map_err(ApiError::from)?
                            .ok_or_else(|| {
                                ApiError::not_found(
                                    "github-account-not-found",
                                    "No connected GitHub account found for this member",
                                )
                            })?;
                        row.get::<_, Uuid>("id")
                    };

                    let tbl = qualified(&tx.schema, "tf_subscription_connections");
                    let existing = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {tbl} \
                                 WHERE owner_membership_id = $1 AND provider = 'copilot' \
                                 ORDER BY updated_at DESC LIMIT 1"
                            ),
                            &[&member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let row = if let Some(r) = existing {
                        let cid: Uuid = r.get("id");
                        tx.tx
                            .query_one(
                                &format!(
                                    "UPDATE {tbl} \
                                     SET state = 'connected', credential = NULL, github_account_id = $1, \
                                         generation = generation + 1, updated_at = clock_timestamp() \
                                     WHERE id = $2 \
                                     RETURNING id, provider, state, email, plan, models, models_fetched_at, \
                                               disabled_models, welcome_acknowledged_at, expires_at, \
                                               github_account_id, endpoint, use_for_chat, use_for_coding, \
                                               generation, created_at, updated_at"
                                ),
                                &[&gh_id, &cid],
                            )
                            .await
                            .map_err(ApiError::from)?
                    } else {
                        let cid = Uuid::new_v4();
                        tx.tx
                            .query_one(
                                &format!(
                                    "INSERT INTO {tbl} \
                                     (id, provider, owner_membership_id, generation, state, credential, github_account_id) \
                                     VALUES ($1, 'copilot', $2, 1, 'connected', NULL, $3) \
                                     RETURNING id, provider, state, email, plan, models, models_fetched_at, \
                                               disabled_models, welcome_acknowledged_at, expires_at, \
                                               github_account_id, endpoint, use_for_chat, use_for_coding, \
                                               generation, created_at, updated_at"
                                ),
                                &[&cid, &member.id, &gh_id],
                            )
                            .await
                            .map_err(ApiError::from)?
                    };
                    Ok::<Value, ApiError>(format_connection_row(&row))
                })
            },
        )
        .await?;
    Ok(Json(json!({ "provider": "copilot", "connection": conn })))
}
async fn device_copilot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    device_plan_oauth(&state, &headers, &workspace_id, "copilot", body).await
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
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    begin_plan_oauth(&state, &headers, &workspace_id, "chatgpt", body).await
}
async fn complete_chatgpt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    complete_plan_oauth(&state, &headers, &workspace_id, "chatgpt", body).await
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
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None)
                        .await?;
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
    Path((workspace_id, raw_provider)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let provider = normalize_byok_provider(&raw_provider)?;
    let api_key = body
        .get("apiKey")
        .or_else(|| body.get("key"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("invalid-request", "apiKey is required"))?
        .to_string();
    let endpoint = body
        .get("endpoint")
        .or_else(|| body.get("baseUrl"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    if let Some(ref ep) = endpoint
        && ep.len() > 500
    {
        return Err(ApiError::bad_request(
            "invalid-endpoint",
            "endpoint must be at most 500 characters",
        ));
    }
    let models = body
        .get("models")
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| json!([]));
    let credential = json!({ "kind": "api-key", "apiKey": api_key });

    let runtime = require_runtime(&state)?;
    let conn = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let credential = credential.clone();
                let endpoint = endpoint.clone();
                let models = models.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_subscription_connections");
                    let existing = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {tbl} \
                                 WHERE owner_membership_id = $1 AND provider = $2 \
                                 ORDER BY updated_at DESC LIMIT 1"
                            ),
                            &[&member.id, &provider],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let row = if let Some(r) = existing {
                        let cid: Uuid = r.get("id");
                        tx.tx
                            .query_one(
                                &format!(
                                    "UPDATE {tbl} \
                                     SET state = 'connected', credential = $1, endpoint = $2, \
                                         models = $3, models_fetched_at = clock_timestamp(), \
                                         generation = generation + 1, updated_at = clock_timestamp() \
                                     WHERE id = $4 \
                                     RETURNING id, provider, state, email, plan, models, models_fetched_at, \
                                               disabled_models, welcome_acknowledged_at, expires_at, \
                                               github_account_id, endpoint, use_for_chat, use_for_coding, \
                                               generation, created_at, updated_at"
                                ),
                                &[&credential, &endpoint, &models, &cid],
                            )
                            .await
                            .map_err(ApiError::from)?
                    } else {
                        let cid = Uuid::new_v4();
                        tx.tx
                            .query_one(
                                &format!(
                                    "INSERT INTO {tbl} \
                                     (id, provider, owner_membership_id, generation, state, credential, endpoint, models, models_fetched_at) \
                                     VALUES ($1, $2, $3, 1, 'connected', $4, $5, $6, clock_timestamp()) \
                                     RETURNING id, provider, state, email, plan, models, models_fetched_at, \
                                               disabled_models, welcome_acknowledged_at, expires_at, \
                                               github_account_id, endpoint, use_for_chat, use_for_coding, \
                                               generation, created_at, updated_at"
                                ),
                                &[&cid, &provider, &member.id, &credential, &endpoint, &models],
                            )
                            .await
                            .map_err(ApiError::from)?
                    };
                    Ok::<Value, ApiError>(format_connection_row(&row))
                })
            },
        )
        .await?;
    Ok((StatusCode::CREATED, Json(json!({ "connection": conn }))))
}

async fn refresh_byok_plan(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, raw_provider)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let provider = normalize_byok_provider(&raw_provider)?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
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
                    let tbl = qualified(&tx.schema, "tf_subscription_connections");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "UPDATE {tbl} \
                                 SET models_fetched_at = clock_timestamp(), updated_at = clock_timestamp() \
                                 WHERE owner_membership_id = $1 AND provider = $2 AND state = 'connected' \
                                 RETURNING id, models, models_fetched_at"
                            ),
                            &[&member.id, &provider],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "connection-not-found",
                                "No active BYOK connection found for this provider",
                            )
                        })?;
                    let fetched: Option<DateTime<Utc>> = row.get("models_fetched_at");
                    Ok::<Value, ApiError>(json!({
                        "provider": provider,
                        "connectionId": row.get::<_, Uuid>("id").to_string(),
                        "models": row.get::<_, Option<Value>>("models").unwrap_or_else(|| json!([])),
                        "modelsFetchedAt": fetched.map(|t| t.to_rfc3339()),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(payload))
}

async fn disconnect_byok_plan(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, raw_provider, connection_id)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let provider = normalize_byok_provider(&raw_provider)?;
    let cid = parse_uuid(&connection_id, "connectionId")?;
    let runtime = require_runtime(&state)?;
    let updated = runtime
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
                    let tbl = qualified(&tx.schema, "tf_subscription_connections");
                    let n = tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {tbl} \
                                 SET state = 'signed-out', credential = NULL, updated_at = clock_timestamp() \
                                 WHERE id = $1 AND owner_membership_id = $2 AND provider = $3"
                            ),
                            &[&cid, &member.id, &provider],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<u64, ApiError>(n)
                })
            },
        )
        .await?;
    if updated == 0 {
        return Err(ApiError::not_found(
            "connection-not-found",
            "BYOK connection not found",
        ));
    }
    Ok(StatusCode::NO_CONTENT)
}
