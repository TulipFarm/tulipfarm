use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Duration, Utc};
use rand::RngCore;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_keyring::{decrypt_compact, encrypt_compact, parse_keyring_from_env};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use url::Url;
use uuid::Uuid;

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/accounts",
            get(list_atlassian_accounts),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/accounts/begin",
            post(begin_atlassian_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/accounts/{accountId}",
            get(get_atlassian_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/accounts/{accountId}/reconnect",
            post(reconnect_atlassian_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/accounts/{accountId}/disconnect",
            post(disconnect_atlassian_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/accounts/{accountId}/grants",
            get(get_atlassian_account_grants).put(put_atlassian_account_grants),
        )
        .route(
            "/v1/atlassian/oauth/callback",
            get(atlassian_oauth_callback),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/sources",
            get(list_atlassian_sources).post(create_atlassian_source),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/sources/{sourceId}/disable",
            post(disable_atlassian_source),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/sources/{sourceId}/qualify",
            post(qualify_atlassian_source),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/operations/read",
            post(read_atlassian_operation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/operations/proposals",
            post(create_atlassian_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/operations/proposals/{proposalId}",
            get(get_atlassian_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/operations/proposals/{proposalId}/decision",
            post(decide_atlassian_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/atlassian/operations/proposals/{proposalId}/execute",
            post(execute_atlassian_proposal),
        )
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

async fn list_atlassian_accounts(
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
                    let is_admin = member.role == tulipfarm_access::WorkspaceRole::Admin;
                    let atlassian_configured = std::env::var("ATLASSIAN_OAUTH_CLIENT_ID")
                        .map(|v| !v.trim().is_empty())
                        .unwrap_or(false);
                    let trello_configured = std::env::var("TRELLO_API_KEY")
                        .map(|v| !v.trim().is_empty())
                        .unwrap_or(false);
                    let accts_t = qualified(&tx.schema, "tf_atlassian_accounts");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, protocol, ownership, owner_membership_id, generation, grants_version, state, identity, resources, scopes FROM {accts_t} ORDER BY id DESC"
                            ),
                            &[],
                        )
                        .await?;
                    let accounts: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            let protocol: String = r.get("protocol");
                            let ownership: String = r.get("ownership");
                            let owner_id: Option<Uuid> = r.get("owner_membership_id");
                            let configured = if protocol == "trello" {
                                trello_configured
                            } else {
                                atlassian_configured
                            };
                            let can_manage = owner_id == Some(member.id) || (ownership == "business" && is_admin);
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "protocol": protocol,
                                "ownership": ownership,
                                "state": r.get::<_, String>("state"),
                                "configured": configured,
                                "identity": r.get::<_, Option<Value>>("identity"),
                                "resources": r.get::<_, Value>("resources"),
                                "scopes": r.get::<_, Vec<String>>("scopes"),
                                "generation": r.get::<_, i32>("generation").max(1),
                                "grantsVersion": r.get::<_, i32>("grants_version").max(1),
                                "capabilities": {
                                    "read": true,
                                    "manage": can_manage,
                                    "use": owner_id == Some(member.id) || is_admin,
                                },
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({
                        "accounts": accounts,
                        "providers": [
                            { "protocol": "atlassian-mcp", "configured": atlassian_configured },
                            { "protocol": "trello", "configured": trello_configured },
                        ],
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

fn atlassian_oauth_config(
    state: &AppState,
    protocol: &str,
) -> Result<(String, String, String, String, String, String), ApiError> {
    let (prefix, authorize_base, token_url) = match protocol {
        "atlassian-mcp" => (
            "ATLASSIAN_MCP",
            "https://mcp.atlassian.com/v1/authorize",
            "https://mcp.atlassian.com/v1/token",
        ),
        "trello" => (
            "TRELLO",
            "https://auth.atlassian.com/authorize",
            "https://auth.atlassian.com/oauth/token",
        ),
        _ => (
            "ATLASSIAN_REST",
            "https://auth.atlassian.com/authorize",
            "https://auth.atlassian.com/oauth/token",
        ),
    };
    let client_id = std::env::var(format!("{prefix}_CLIENT_ID"))
        .or_else(|_| std::env::var("ATLASSIAN_OAUTH_CLIENT_ID"))
        .unwrap_or_default();
    let client_secret = std::env::var(format!("{prefix}_CLIENT_SECRET"))
        .or_else(|_| std::env::var("ATLASSIAN_OAUTH_CLIENT_SECRET"))
        .unwrap_or_default();
    if client_id.trim().is_empty() || client_secret.trim().is_empty() {
        return Err(ApiError::bad_request(
            "atlassian-not-configured",
            format!("{prefix}_CLIENT_ID and {prefix}_CLIENT_SECRET must be configured"),
        ));
    }
    let redirect_uri = std::env::var(format!("{prefix}_REDIRECT_URI"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            format!(
                "{}/v1/atlassian/oauth/callback",
                state.config.web_origin.trim_end_matches('/')
            )
        });
    let scopes = std::env::var(format!("{prefix}_SCOPES"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "read:jira-work read:confluence-content.all offline_access".to_string());
    Ok((
        client_id.trim().to_string(),
        client_secret.trim().to_string(),
        redirect_uri.trim().to_string(),
        scopes,
        authorize_base.to_string(),
        token_url.to_string(),
    ))
}

fn atl_sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

fn atl_random_token(len: usize) -> String {
    let mut buf = vec![0u8; len];
    rand::rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

fn atl_pkce_challenge(verifier: &str) -> String {
    let mut h = Sha256::new();
    h.update(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(h.finalize())
}

fn atl_aad(
    workspace_id: Uuid,
    account_id: Uuid,
    protocol: &str,
    generation: i32,
    purpose: &str,
) -> Result<Vec<u8>, ApiError> {
    serde_json::to_vec(&json!([
        "atlassian-account",
        {
            "workspaceId": workspace_id.to_string(),
            "accountId": account_id.to_string(),
            "protocol": protocol,
            "generation": generation,
            "purpose": purpose,
        }
    ]))
    .map_err(|e| ApiError::internal(e.to_string()))
}

async fn begin_atlassian_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let protocol = body
        .get("protocol")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "atlassian-mcp" | "atlassian-rest" | "trello"))
        .unwrap_or("atlassian-rest")
        .to_string();
    let ownership = body
        .get("ownership")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "personal" | "business"))
        .unwrap_or("personal")
        .to_string();
    let (client_id, client_secret, redirect_uri, scopes, authorize_base, _) =
        atlassian_oauth_config(&state, &protocol)?;
    let keyring = parse_keyring_from_env("INTEGRATION_CREDENTIAL").map_err(|_| {
        ApiError::service_unavailable(
            "account-unavailable",
            "Integration credential encryption is not configured",
        )
    })?;
    let cfg_hash = atl_sha256_hex(
        &serde_json::to_string(&json!([client_id, client_secret, redirect_uri, scopes]))
            .unwrap_or_default(),
    );
    let oauth_state = format!("{}.{}", wid, atl_random_token(24));
    let state_hash = atl_sha256_hex(&oauth_state);
    let session_hash = atl_sha256_hex(&user_id);
    let verifier = atl_random_token(32);
    let challenge = atl_pkce_challenge(&verifier);

    let mut url = Url::parse(&authorize_base).map_err(|e| ApiError::internal(e.to_string()))?;
    url.query_pairs_mut()
        .append_pair("client_id", &client_id)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", &scopes)
        .append_pair("state", &oauth_state)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    let auth_url = url.to_string();

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let protocol = protocol.clone();
                let ownership = ownership.clone();
                let cfg_hash = cfg_hash.clone();
                let oauth_state = oauth_state.clone();
                let state_hash = state_hash.clone();
                let session_hash = session_hash.clone();
                let verifier = verifier.clone();
                let auth_url = auth_url.clone();
                let keyring = keyring.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let accts_t = qualified(&tx.schema, "tf_atlassian_accounts");
                    let attempts_t = qualified(&tx.schema, "tf_atlassian_account_attempts");
                    let account_id = Uuid::new_v4();
                    let owner_mid: Option<Uuid> = if ownership == "personal" {
                        Some(member.id)
                    } else {
                        None
                    };
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {accts_t} \
                                 (id, protocol, ownership, owner_membership_id, generation, state, config_hash) \
                                 VALUES ($1, $2, $3, $4, 1, 'authorizing', $5)"
                            ),
                            &[&account_id, &protocol, &ownership, &owner_mid, &cfg_hash],
                        )
                        .await?;
                    let aad = atl_aad(wid, account_id, &protocol, 1, "pkce")?;
                    let enc = encrypt_compact(&keyring, &verifier, &aad).map_err(|_| {
                        ApiError::service_unavailable(
                            "account-unavailable",
                            "Failed to encrypt PKCE verifier",
                        )
                    })?;
                    let verifier_val =
                        serde_json::to_value(enc).map_err(|e| ApiError::internal(e.to_string()))?;
                    let expires_at = Utc::now() + Duration::minutes(15);
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {attempts_t} \
                                 (account_id, generation, state_hash, session_hash, membership_id, state, verifier, expires_at) \
                                 VALUES ($1, 1, $2, $3, $4, 'reserved', $5, $6)"
                            ),
                            &[
                                &account_id,
                                &state_hash,
                                &session_hash,
                                &member.id,
                                &verifier_val,
                                &expires_at,
                            ],
                        )
                        .await?;
                    Ok::<_, ApiError>(json!({
                        "accountId": account_id,
                        "authorizationUrl": auth_url,
                        "state": oauth_state,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_atlassian_account(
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
                    let accts_t = qualified(&tx.schema, "tf_atlassian_accounts");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, protocol, ownership, owner_membership_id, generation, grants_version, state FROM {accts_t} WHERE id = $1"
                            ),
                            &[&aid],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found("not-found", format!(
                            "atlassian account {aid} not found"
                        )));
                    };
                    Ok::<_, ApiError>(json!({
                        "id": r.get::<_, Uuid>("id"),
                        "protocol": r.get::<_, String>("protocol"),
                        "ownership": r.get::<_, String>("ownership"),
                        "ownerMembershipId": r.get::<_, Option<Uuid>>("owner_membership_id"),
                        "generation": r.get::<_, i32>("generation"),
                        "grantsVersion": r.get::<_, i32>("grants_version"),
                        "state": r.get::<_, String>("state"),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn reconnect_atlassian_account(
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
    let keyring = parse_keyring_from_env("INTEGRATION_CREDENTIAL").map_err(|_| {
        ApiError::service_unavailable(
            "account-unavailable",
            "Integration credential encryption is not configured",
        )
    })?;
    let oauth_state = format!("{}.{}", wid, atl_random_token(24));
    let state_hash = atl_sha256_hex(&oauth_state);
    let session_hash = atl_sha256_hex(&user_id);
    let verifier = atl_random_token(32);
    let challenge = atl_pkce_challenge(&verifier);
    let state_clone = state.clone();

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let oauth_state = oauth_state.clone();
                let state_hash = state_hash.clone();
                let session_hash = session_hash.clone();
                let verifier = verifier.clone();
                let challenge = challenge.clone();
                let keyring = keyring.clone();
                let state_clone = state_clone.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let accts_t = qualified(&tx.schema, "tf_atlassian_accounts");
                    let attempts_t = qualified(&tx.schema, "tf_atlassian_account_attempts");
                    let row = client
                        .query_opt(
                            &format!(
                                "UPDATE {accts_t} \
                                 SET state = 'authorizing', generation = generation + 1, credential = NULL \
                                 WHERE id = $1 RETURNING protocol, generation"
                            ),
                            &[&aid],
                        )
                        .await?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "not-found",
                                format!("atlassian account {aid} not found"),
                            )
                        })?;
                    let protocol: String = row.get("protocol");
                    let generation: i32 = row.get("generation");
                    let (client_id, _, redirect_uri, scopes, authorize_base, _) =
                        atlassian_oauth_config(&state_clone, &protocol)?;
                    let aad = atl_aad(wid, aid, &protocol, generation, "pkce")?;
                    let enc = encrypt_compact(&keyring, &verifier, &aad).map_err(|_| {
                        ApiError::service_unavailable(
                            "account-unavailable",
                            "Failed to encrypt PKCE verifier",
                        )
                    })?;
                    let verifier_val =
                        serde_json::to_value(enc).map_err(|e| ApiError::internal(e.to_string()))?;
                    let expires_at = Utc::now() + Duration::minutes(15);
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {attempts_t} \
                                 (account_id, generation, state_hash, session_hash, membership_id, state, verifier, expires_at) \
                                 VALUES ($1, $2, $3, $4, $5, 'reserved', $6, $7) \
                                 ON CONFLICT (account_id) DO UPDATE SET \
                                 generation = EXCLUDED.generation, state_hash = EXCLUDED.state_hash, \
                                 session_hash = EXCLUDED.session_hash, membership_id = EXCLUDED.membership_id, \
                                 state = 'reserved', verifier = EXCLUDED.verifier, expires_at = EXCLUDED.expires_at"
                            ),
                            &[
                                &aid,
                                &generation,
                                &state_hash,
                                &session_hash,
                                &member.id,
                                &verifier_val,
                                &expires_at,
                            ],
                        )
                        .await?;
                    let mut url = Url::parse(&authorize_base)
                        .map_err(|e| ApiError::internal(e.to_string()))?;
                    url.query_pairs_mut()
                        .append_pair("client_id", &client_id)
                        .append_pair("redirect_uri", &redirect_uri)
                        .append_pair("response_type", "code")
                        .append_pair("scope", &scopes)
                        .append_pair("state", &oauth_state)
                        .append_pair("code_challenge", &challenge)
                        .append_pair("code_challenge_method", "S256");
                    Ok::<_, ApiError>(json!({
                        "accountId": aid,
                        "status": "authorizing",
                        "authorizationUrl": url.to_string(),
                        "state": oauth_state,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn disconnect_atlassian_account(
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
                    let accts_t = qualified(&tx.schema, "tf_atlassian_accounts");
                    let updated = client
                        .execute(
                            &format!(
                                "UPDATE {accts_t} SET state = 'disconnected', generation = generation + 1 WHERE id = $1"
                            ),
                            &[&aid],
                        )
                        .await?;
                    if updated == 0 {
                        return Err(ApiError::not_found("not-found", format!(
                            "atlassian account {aid} not found"
                        )));
                    }
                    Ok::<_, ApiError>(json!({ "accountId": aid, "state": "disconnected" }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_atlassian_account_grants(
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
                    let mg_t = qualified(&tx.schema, "tf_atlassian_account_member_grants");
                    let tg_t = qualified(&tx.schema, "tf_atlassian_account_team_grants");
                    let m_rows = client
                        .query(
                            &format!("SELECT membership_id FROM {mg_t} WHERE account_id = $1"),
                            &[&aid],
                        )
                        .await?;
                    let t_rows = client
                        .query(
                            &format!("SELECT team_id FROM {tg_t} WHERE account_id = $1"),
                            &[&aid],
                        )
                        .await?;
                    let members: Vec<Uuid> =
                        m_rows.into_iter().map(|r| r.get("membership_id")).collect();
                    let teams: Vec<Uuid> = t_rows.into_iter().map(|r| r.get("team_id")).collect();
                    Ok::<_, ApiError>(json!({
                        "accountId": aid,
                        "membershipIds": members,
                        "teamIds": teams,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_atlassian_account_grants(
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
                    let accts_t = qualified(&tx.schema, "tf_atlassian_accounts");
                    let updated = client
                        .execute(
                            &format!(
                                "UPDATE {accts_t} SET grants_version = grants_version + 1 WHERE id = $1"
                            ),
                            &[&aid],
                        )
                        .await?;
                    if updated == 0 {
                        return Err(ApiError::not_found("not-found", format!(
                            "atlassian account {aid} not found"
                        )));
                    }
                    Ok::<_, ApiError>(json!({
                        "accountId": aid,
                        "membershipIds": body.get("membershipIds").cloned().unwrap_or_else(|| json!([])),
                        "teamIds": body.get("teamIds").cloned().unwrap_or_else(|| json!([])),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn atlassian_oauth_callback(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let base = state.config.web_origin.trim_end_matches('/').to_string();
    let Some(raw_state) = query.state.as_deref().filter(|s| !s.is_empty()) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=missing_state"
        ))
        .into_response();
    };
    if let Some(err) = query.error {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError={err}"
        ))
        .into_response();
    }
    let Some(code) = query.code.as_deref().filter(|s| !s.is_empty()) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=missing_code"
        ))
        .into_response();
    };
    let wid_part = raw_state.split('.').next().unwrap_or("");
    let Ok(wid) = Uuid::parse_str(wid_part) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=invalid_state"
        ))
        .into_response();
    };
    let Ok(user_id) = require_session_user(&state, &headers).await else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=unauthorized"
        ))
        .into_response();
    };
    let Ok(runtime) = require_runtime(&state) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=unavailable"
        ))
        .into_response();
    };
    let Ok(keyring) = parse_keyring_from_env("INTEGRATION_CREDENTIAL") else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=credential_unavailable"
        ))
        .into_response();
    };
    let state_hash = atl_sha256_hex(raw_state);
    let session_hash = atl_sha256_hex(&user_id);

    let claimed = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let state_hash = state_hash.clone();
                let session_hash = session_hash.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let attempts_t = qualified(&tx.schema, "tf_atlassian_account_attempts");
                    let accts_t = qualified(&tx.schema, "tf_atlassian_accounts");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT att.account_id, att.generation, att.verifier, a.protocol \
                                 FROM {attempts_t} att \
                                 JOIN {accts_t} a ON a.id = att.account_id \
                                 WHERE att.state_hash = $1 AND att.session_hash = $2 \
                                   AND att.membership_id = $3 AND att.state = 'reserved' \
                                   AND att.expires_at > clock_timestamp()"
                            ),
                            &[&state_hash, &session_hash, &member.id],
                        )
                        .await?
                        .ok_or_else(|| {
                            ApiError::bad_request("invalid-state", "invalid oauth state")
                        })?;
                    let account_id: Uuid = row.get("account_id");
                    let generation: i32 = row.get("generation");
                    let verifier_env: Value = row.get("verifier");
                    let protocol: String = row.get("protocol");
                    client
                        .execute(
                            &format!(
                                "UPDATE {attempts_t} SET state = 'exchanging', verifier = NULL \
                                 WHERE account_id = $1 AND generation = $2"
                            ),
                            &[&account_id, &generation],
                        )
                        .await?;
                    Ok::<_, ApiError>((account_id, generation, verifier_env, protocol))
                })
            },
        )
        .await;

    let Ok((account_id, generation, verifier_env, protocol)) = claimed else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=invalid_state"
        ))
        .into_response();
    };
    let Ok((client_id, client_secret, redirect_uri, _, _, token_url)) =
        atlassian_oauth_config(&state, &protocol)
    else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=not_configured"
        ))
        .into_response();
    };
    let Ok(pkce_aad) = atl_aad(wid, account_id, &protocol, generation, "pkce") else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=credential_unavailable"
        ))
        .into_response();
    };
    let Ok(env) = serde_json::from_value::<tulipfarm_keyring::CompactEnvelope>(verifier_env) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=invalid_state"
        ))
        .into_response();
    };
    let Ok(verifier) = decrypt_compact(&keyring, &env, &pkce_aad) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=invalid_state"
        ))
        .into_response();
    };

    let http = reqwest::Client::new();
    let tok_resp = http
        .post(&token_url)
        .json(&json!({
            "grant_type": "authorization_code",
            "client_id": client_id,
            "client_secret": client_secret,
            "code": code,
            "redirect_uri": redirect_uri,
            "code_verifier": verifier,
        }))
        .send()
        .await;
    let Ok(tok_resp) = tok_resp else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=provider_unavailable"
        ))
        .into_response();
    };
    if !tok_resp.status().is_success() {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=token_exchange_failed"
        ))
        .into_response();
    }
    let Ok(tok_json) = tok_resp.json::<Value>().await else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=token_exchange_failed"
        ))
        .into_response();
    };
    let Some(access_token) = tok_json.get("access_token").and_then(Value::as_str) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=token_exchange_failed"
        ))
        .into_response();
    };
    let expires_in = tok_json
        .get("expires_in")
        .and_then(Value::as_i64)
        .unwrap_or(3600);
    let expires_at = Utc::now() + Duration::seconds(expires_in);
    let scopes: Vec<String> = tok_json
        .get("scope")
        .and_then(Value::as_str)
        .map(|s| s.split_whitespace().map(String::from).collect())
        .unwrap_or_default();

    let resources = http
        .get("https://api.atlassian.com/oauth/token/accessible-resources")
        .bearer_auth(access_token)
        .send()
        .await
        .ok()
        .filter(|r| r.status().is_success());
    let resources_json = match resources {
        Some(r) => r.json::<Value>().await.unwrap_or_else(|_| json!([])),
        None => json!([]),
    };
    let me_json = match http
        .get("https://api.atlassian.com/me")
        .bearer_auth(access_token)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.unwrap_or_else(|_| json!({})),
        _ => json!({}),
    };
    let identity = json!({
        "id": me_json.get("account_id").and_then(Value::as_str).unwrap_or("unknown"),
        "label": me_json.get("email").or_else(|| me_json.get("name")).and_then(Value::as_str).unwrap_or("Atlassian Account"),
    });

    let Ok(tok_str) = serde_json::to_string(&tok_json) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=credential_unavailable"
        ))
        .into_response();
    };
    let Ok(tok_aad) = atl_aad(wid, account_id, &protocol, generation, "tokens") else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=credential_unavailable"
        ))
        .into_response();
    };
    let Ok(enc_tok) = encrypt_compact(&keyring, &tok_str, &tok_aad) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=credential_unavailable"
        ))
        .into_response();
    };
    let Ok(cred_val) = serde_json::to_value(enc_tok) else {
        return Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=credential_unavailable"
        ))
        .into_response();
    };

    let saved = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let identity = identity.clone();
                let resources_json = resources_json.clone();
                let scopes = scopes.clone();
                let cred_val = cred_val.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    let accts_t = qualified(&tx.schema, "tf_atlassian_accounts");
                    let attempts_t = qualified(&tx.schema, "tf_atlassian_account_attempts");
                    client
                        .execute(
                            &format!(
                                "UPDATE {accts_t} \
                                 SET state = 'active', identity = $2, resources = $3, \
                                     scopes = $4, credential = $5, expires_at = $6 \
                                 WHERE id = $1 AND generation = $7"
                            ),
                            &[
                                &account_id,
                                &identity,
                                &resources_json,
                                &scopes,
                                &cred_val,
                                &expires_at,
                                &generation,
                            ],
                        )
                        .await?;
                    client
                        .execute(
                            &format!(
                                "UPDATE {attempts_t} SET state = 'consumed', verifier = NULL \
                                 WHERE account_id = $1 AND generation = $2"
                            ),
                            &[&account_id, &generation],
                        )
                        .await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await;

    if saved.is_ok() {
        Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianConnected=1"
        ))
        .into_response()
    } else {
        Redirect::temporary(&format!(
            "{base}/settings/integrations?atlassianError=save_failed"
        ))
        .into_response()
    }
}

async fn list_atlassian_sources(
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
                    let sources_t = qualified(&tx.schema, "tf_atlassian_sources");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, account_id, membership_id, name, binding, enabled, created_at FROM {sources_t} ORDER BY created_at DESC"
                            ),
                            &[],
                        )
                        .await?;
                    let sources: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "accountId": r.get::<_, Uuid>("account_id"),
                                "membershipId": r.get::<_, Uuid>("membership_id"),
                                "name": r.get::<_, String>("name"),
                                "binding": r.get::<_, Value>("binding"),
                                "enabled": r.get::<_, bool>("enabled"),
                                "createdAt": r.get::<_, DateTime<Utc>>("created_at").to_rfc3339(),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "sources": sources }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn create_atlassian_source(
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
        .ok_or_else(|| ApiError::bad_request("invalid-account-id", "accountId is required"))?;
    let aid = parse_uuid(account_id, "accountId")?;
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Atlassian source")
        .trim()
        .to_string();
    let binding = body.get("binding").cloned().unwrap_or_else(|| json!({}));
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let name = name.clone();
                let binding = binding.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let sources_t = qualified(&tx.schema, "tf_atlassian_sources");
                    let sid = Uuid::new_v4();
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {sources_t} (id, account_id, membership_id, name, binding) VALUES ($1, $2, $3, $4, $5)"
                            ),
                            &[&sid, &aid, &member.id, &name, &binding],
                        )
                        .await?;
                    Ok::<_, ApiError>(json!({
                        "id": sid,
                        "accountId": aid,
                        "name": name,
                        "binding": binding,
                        "enabled": true,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::CREATED, Json(payload)).into_response())
}

async fn disable_atlassian_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, source_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let sid = parse_uuid(&source_id, "sourceId")?;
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
                    let sources_t = qualified(&tx.schema, "tf_atlassian_sources");
                    let updated = client
                        .execute(
                            &format!("UPDATE {sources_t} SET enabled = false WHERE id = $1"),
                            &[&sid],
                        )
                        .await?;
                    if updated == 0 {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("atlassian source {sid} not found"),
                        ));
                    }
                    Ok::<_, ApiError>(json!({ "id": sid, "enabled": false }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn qualify_atlassian_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, source_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let sid = parse_uuid(&source_id, "sourceId")?;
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
                    let sources_t = qualified(&tx.schema, "tf_atlassian_sources");
                    let exists = client
                        .query_opt(&format!("SELECT 1 FROM {sources_t} WHERE id = $1"), &[&sid])
                        .await?;
                    if exists.is_none() {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("atlassian source {sid} not found"),
                        ));
                    }
                    Ok::<_, ApiError>(json!({ "id": sid, "qualified": true }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn read_atlassian_operation(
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
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Err::<Value, ApiError>(ApiError::bad_request(
                        "atlassian-disconnected",
                        "Connect an Atlassian account to run read operations",
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn create_atlassian_proposal(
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
                    Err::<Value, ApiError>(ApiError::bad_request(
                        "atlassian-disconnected",
                        "Connect an Atlassian account to create proposals",
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn get_atlassian_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, proposal_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let pid = parse_uuid(&proposal_id, "proposalId")?;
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
                    let proposals_t = qualified(&tx.schema, "tf_atlassian_proposals");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, source_id, command_id, operation FROM {proposals_t} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&pid, &member.id],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found("not-found", format!(
                            "atlassian proposal {pid} not found"
                        )));
                    };
                    Ok::<_, ApiError>(json!({
                        "id": r.get::<_, Uuid>("id"),
                        "sourceId": r.get::<_, Uuid>("source_id"),
                        "commandId": r.get::<_, Uuid>("command_id"),
                        "operation": r.get::<_, Value>("operation"),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn decide_atlassian_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, proposal_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let pid = parse_uuid(&proposal_id, "proposalId")?;
    let decision = body
        .get("decision")
        .and_then(Value::as_str)
        .unwrap_or("reject")
        .to_string();
    if decision != "approve" && decision != "reject" {
        return Err(ApiError::bad_request(
            "invalid-decision",
            "decision must be approve or reject",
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
                let decision = decision.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let proposals_t = qualified(&tx.schema, "tf_atlassian_proposals");
                    let decisions_t = qualified(&tx.schema, "tf_atlassian_decisions");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT digest FROM {proposals_t} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&pid, &member.id],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found("not-found", format!(
                            "atlassian proposal {pid} not found"
                        )));
                    };
                    let digest: String = r.get("digest");
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {decisions_t} (proposal_id, membership_id, digest, decision) VALUES ($1, $2, $3, $4) ON CONFLICT (proposal_id) DO NOTHING"
                            ),
                            &[&pid, &member.id, &digest, &decision],
                        )
                        .await?;
                    Ok::<_, ApiError>(json!({ "proposalId": pid, "decision": decision }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn execute_atlassian_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, proposal_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let pid = parse_uuid(&proposal_id, "proposalId")?;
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
                    let proposals_t = qualified(&tx.schema, "tf_atlassian_proposals");
                    let receipts_t = qualified(&tx.schema, "tf_atlassian_receipts");
                    let exists = client
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {proposals_t} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&pid, &member.id],
                        )
                        .await?;
                    if exists.is_none() {
                        return Err(ApiError::not_found("not-found", format!(
                            "atlassian proposal {pid} not found"
                        )));
                    }
                    let receipt = client
                        .query_opt(
                            &format!(
                                "SELECT status, result, error FROM {receipts_t} WHERE proposal_id = $1"
                            ),
                            &[&pid],
                        )
                        .await?;
                    match receipt {
                        Some(r) => Ok::<_, ApiError>(json!({
                            "proposalId": pid,
                            "status": r.get::<_, String>("status"),
                            "result": r.get::<_, Option<Value>>("result"),
                            "error": r.get::<_, Option<String>>("error"),
                        })),
                        None => Ok(json!({ "proposalId": pid, "status": "executing" })),
                    }
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}
