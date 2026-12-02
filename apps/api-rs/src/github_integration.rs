use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Duration, Utc};
use rand::RngCore;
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
            "/v1/workspaces/{workspaceId}/github/bot-grants",
            get(list_github_bot_grants).post(add_github_bot_grant),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/bot-grants/remove",
            post(remove_github_bot_grant),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/chats/{conversationId}/downloads/{downloadId}",
            get(get_github_chat_download),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/chats/{conversationId}/selection",
            get(get_github_chat_selection).put(put_github_chat_selection),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/chats/{contextId}/investigation",
            get(get_github_chat_investigation).put(put_github_chat_investigation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/tasks/{contextId}/investigation",
            get(get_github_task_investigation).put(put_github_task_investigation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/accounts",
            get(list_github_accounts),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/accounts/begin",
            post(begin_github_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/accounts/{accountId}",
            get(get_github_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/accounts/{accountId}/reconnect",
            post(reconnect_github_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/accounts/{accountId}/disconnect",
            post(disconnect_github_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/accounts/{accountId}/uses",
            put(put_github_account_uses),
        )
        .route("/v1/github/oauth/callback", post(github_oauth_callback))
        .route(
            "/v1/workspaces/{workspaceId}/github/chats/{conversationId}/batches",
            get(list_github_batches),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/chats/{conversationId}/batches/{batchId}",
            get(get_github_batch),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/chats/{conversationId}/batches/{batchId}/status",
            get(get_github_batch_status),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/chats/{conversationId}/batches/{batchId}/reconcile-status",
            post(reconcile_status_github_batch),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/chats/{conversationId}/batches/{batchId}/decision",
            post(decide_github_batch),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/chats/{conversationId}/batches/{batchId}/execute",
            post(execute_github_batch),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/chats/{conversationId}/batches/{batchId}/reconcile",
            post(reconcile_github_batch),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/tasks/{taskId}/selection",
            get(get_github_task_selection).put(put_github_task_selection),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/tasks/{taskId}/batches",
            get(list_github_task_batches),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/tasks/{taskId}/batches/{batchId}",
            get(get_github_task_batch),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/tasks/{taskId}/batches/{batchId}/decision",
            post(decide_github_task_batch),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/tasks/{taskId}/batches/{batchId}/reconcile",
            post(reconcile_github_task_batch),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/tasks/{taskId}/batches/{batchId}/reconcile-status",
            post(reconcile_status_github_task_batch),
        )
        .route(
            "/v1/workspaces/{workspaceId}/github/tasks/{taskId}/downloads/{downloadId}",
            get(get_github_task_download),
        )
}

async fn list_github_bot_grants(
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
                    let grants_t = qualified(&tx.schema, "tf_github_bot_grants");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT membership_id, repository, granted_by, created_at FROM {grants_t} ORDER BY created_at DESC"
                            ),
                            &[],
                        )
                        .await?;
                    let grants: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "membershipId": r.get::<_, Uuid>("membership_id"),
                                "repository": r.get::<_, String>("repository"),
                                "grantedBy": r.get::<_, Uuid>("granted_by"),
                                "createdAt": r.get::<_, DateTime<Utc>>("created_at").to_rfc3339(),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "grants": grants }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn add_github_bot_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let repository = body
        .get("repository")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("invalid-repository", "repository is required"))?
        .trim()
        .to_lowercase();
    let target_member_id = body
        .get("membershipId")
        .and_then(Value::as_str)
        .map(|s| parse_uuid(s, "membershipId"))
        .transpose()?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let repository = repository.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let grantee = target_member_id.unwrap_or(member.id);
                    let grants_t = qualified(&tx.schema, "tf_github_bot_grants");
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {grants_t} (membership_id, repository, granted_by) VALUES ($1, $2, $3) ON CONFLICT (membership_id, repository) DO NOTHING"
                            ),
                            &[&grantee, &repository, &member.id],
                        )
                        .await?;
                    Ok::<_, ApiError>(json!({
                        "membershipId": grantee,
                        "repository": repository,
                        "granted": true,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn remove_github_bot_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let repository = body
        .get("repository")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("invalid-repository", "repository is required"))?
        .trim()
        .to_lowercase();
    let target_member_id = body
        .get("membershipId")
        .and_then(Value::as_str)
        .map(|s| parse_uuid(s, "membershipId"))
        .transpose()?;
    let runtime = require_runtime(&state)?;

    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let repository = repository.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let grantee = target_member_id.unwrap_or(member.id);
                    let grants_t = qualified(&tx.schema, "tf_github_bot_grants");
                    client
                        .execute(
                            &format!(
                                "DELETE FROM {grants_t} WHERE membership_id = $1 AND repository = $2"
                            ),
                            &[&grantee, &repository],
                        )
                        .await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(json!({ "removed": true }))).into_response())
}

async fn get_github_chat_download(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, conversation_id, download_id)): Path<(String, String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _cid = parse_uuid(&conversation_id, "conversationId")?;
    let did = parse_uuid(&download_id, "downloadId")?;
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
                        format!("github download {did} not found"),
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn get_github_chat_selection(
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
                    let sel_t = qualified(&tx.schema, "tf_github_chat_selection");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT account_id, account_generation, version, context_start FROM {sel_t} WHERE conversation_id = $1"
                            ),
                            &[&cid],
                        )
                        .await?;
                    match row {
                        Some(r) => Ok::<_, ApiError>(json!({
                            "conversationId": cid,
                            "accountId": r.get::<_, Option<Uuid>>("account_id"),
                            "accountGeneration": r.get::<_, Option<i32>>("account_generation"),
                            "version": r.get::<_, i32>("version"),
                            "contextStart": r.get::<_, i32>("context_start"),
                        })),
                        None => Ok(json!({
                            "conversationId": cid,
                            "accountId": null,
                            "version": 0,
                        })),
                    }
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_github_chat_selection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, conversation_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&conversation_id, "conversationId")?;
    let account_id = body
        .get("accountId")
        .and_then(Value::as_str)
        .map(|s| parse_uuid(s, "accountId"))
        .transpose()?;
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
                    let sel_t = qualified(&tx.schema, "tf_github_chat_selection");
                    let account_gen: Option<i32> = if let Some(aid) = account_id {
                        let accts_t = qualified(&tx.schema, "tf_github_accounts");
                        let r = client
                            .query_opt(
                                &format!("SELECT generation FROM {accts_t} WHERE id = $1"),
                                &[&aid],
                            )
                            .await?;
                        let Some(r) = r else {
                            return Err(ApiError::not_found("not-found", format!(
                                "github account {aid} not found"
                            )));
                        };
                        Some(r.get::<_, i32>("generation"))
                    } else {
                        None
                    };
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {sel_t} (conversation_id, account_id, account_generation, version, context_start) VALUES ($1, $2, $3, 1, 1) ON CONFLICT (conversation_id) DO UPDATE SET account_id = EXCLUDED.account_id, account_generation = EXCLUDED.account_generation, version = {sel_t}.version + 1"
                            ),
                            &[&cid, &account_id, &account_gen],
                        )
                        .await?;
                    Ok::<_, ApiError>(json!({
                        "conversationId": cid,
                        "accountId": account_id,
                        "accountGeneration": account_gen,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_github_accounts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let configured = std::env::var("GITHUB_OAUTH_CLIENT_ID")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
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
                    let accts_t = qualified(&tx.schema, "tf_github_accounts");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, generation, state, identity, scopes FROM {accts_t} WHERE owner_membership_id = $1 ORDER BY id DESC"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    let accounts: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "state": r.get::<_, String>("state"),
                                "configured": configured,
                                "identity": r.get::<_, Option<Value>>("identity"),
                                "generation": r.get::<_, i32>("generation").max(1),
                                "scopes": r.get::<_, Vec<String>>("scopes"),
                                "useForChat": true,
                                "useForCoding": true,
                                "primaryForKnowledge": false,
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({
                        "configured": configured,
                        "installUrl": null,
                        "accounts": accounts,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

fn gh_oauth_config(state: &AppState) -> Result<(String, String, String), ApiError> {
    let client_id = std::env::var("GITHUB_OAUTH_CLIENT_ID").unwrap_or_default();
    let client_secret = std::env::var("GITHUB_OAUTH_CLIENT_SECRET").unwrap_or_default();
    if client_id.trim().is_empty() || client_secret.trim().is_empty() {
        return Err(ApiError::bad_request(
            "github-not-configured",
            "GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET must be configured",
        ));
    }
    let redirect_uri = std::env::var("GITHUB_OAUTH_REDIRECT_URI")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            format!(
                "{}/github/callback",
                state.config.web_origin.trim_end_matches('/')
            )
        });
    Ok((
        client_id.trim().to_string(),
        client_secret.trim().to_string(),
        redirect_uri.trim().to_string(),
    ))
}

fn gh_sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

fn gh_random_token(len: usize) -> String {
    let mut buf = vec![0u8; len];
    rand::rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

fn gh_pkce_challenge(verifier: &str) -> String {
    let mut h = Sha256::new();
    h.update(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(h.finalize())
}

fn gh_config_hash(client_id: &str, client_secret: &str, redirect_uri: &str) -> String {
    let s =
        serde_json::to_string(&json!([client_id, client_secret, redirect_uri])).unwrap_or_default();
    gh_sha256_hex(&s)
}

fn gh_aad(
    workspace_id: Uuid,
    account_id: Uuid,
    membership_id: Uuid,
    generation: i32,
    purpose: &str,
) -> Result<Vec<u8>, ApiError> {
    serde_json::to_vec(&json!([
        "github-personal-account",
        {
            "workspaceId": workspace_id.to_string(),
            "accountId": account_id.to_string(),
            "membershipId": membership_id.to_string(),
            "generation": generation,
            "purpose": purpose,
        }
    ]))
    .map_err(|e| ApiError::internal(e.to_string()))
}

fn gh_authorize_url(
    client_id: &str,
    redirect_uri: &str,
    oauth_state: &str,
    verifier: &str,
) -> Result<String, ApiError> {
    let challenge = gh_pkce_challenge(verifier);
    let mut url = Url::parse("https://github.com/login/oauth/authorize")
        .map_err(|e| ApiError::internal(e.to_string()))?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("state", oauth_state)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    Ok(url.to_string())
}

async fn begin_github_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let (client_id, client_secret, redirect_uri) = gh_oauth_config(&state)?;
    let keyring = parse_keyring_from_env("INTEGRATION_CREDENTIAL").map_err(|_| {
        ApiError::service_unavailable(
            "account-unavailable",
            "Integration credential encryption is not configured",
        )
    })?;
    let cfg_hash = gh_config_hash(&client_id, &client_secret, &redirect_uri);
    let oauth_state = format!("{}.{}", wid, gh_random_token(24));
    let state_hash = gh_sha256_hex(&oauth_state);
    let session_hash = gh_sha256_hex(&user_id);
    let verifier = gh_random_token(32);
    let auth_url = gh_authorize_url(&client_id, &redirect_uri, &oauth_state, &verifier)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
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
                    let accts_t = qualified(&tx.schema, "tf_github_accounts");
                    let attempts_t = qualified(&tx.schema, "tf_github_account_attempts");
                    let account_id = Uuid::new_v4();
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {accts_t} \
                                 (id, owner_membership_id, generation, state, config_hash) \
                                 VALUES ($1, $2, 1, 'authorizing', $3)"
                            ),
                            &[&account_id, &member.id, &cfg_hash],
                        )
                        .await?;
                    let aad = gh_aad(wid, account_id, member.id, 1, "pkce")?;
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

async fn get_github_account(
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
                    let accts_t = qualified(&tx.schema, "tf_github_accounts");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, owner_membership_id, generation, state, identity, scopes FROM {accts_t} WHERE id = $1"
                            ),
                            &[&aid],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found("not-found", format!(
                            "github account {aid} not found"
                        )));
                    };
                    Ok::<_, ApiError>(json!({
                        "id": r.get::<_, Uuid>("id"),
                        "ownerMembershipId": r.get::<_, Uuid>("owner_membership_id"),
                        "generation": r.get::<_, i32>("generation"),
                        "state": r.get::<_, String>("state"),
                        "identity": r.get::<_, Option<Value>>("identity"),
                        "scopes": r.get::<_, Vec<String>>("scopes"),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn reconnect_github_account(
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
    let (client_id, client_secret, redirect_uri) = gh_oauth_config(&state)?;
    let keyring = parse_keyring_from_env("INTEGRATION_CREDENTIAL").map_err(|_| {
        ApiError::service_unavailable(
            "account-unavailable",
            "Integration credential encryption is not configured",
        )
    })?;
    let cfg_hash = gh_config_hash(&client_id, &client_secret, &redirect_uri);
    let oauth_state = format!("{}.{}", wid, gh_random_token(24));
    let state_hash = gh_sha256_hex(&oauth_state);
    let session_hash = gh_sha256_hex(&user_id);
    let verifier = gh_random_token(32);
    let auth_url = gh_authorize_url(&client_id, &redirect_uri, &oauth_state, &verifier)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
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
                    let accts_t = qualified(&tx.schema, "tf_github_accounts");
                    let attempts_t = qualified(&tx.schema, "tf_github_account_attempts");
                    let row = client
                        .query_opt(
                            &format!(
                                "UPDATE {accts_t} \
                                 SET state = 'authorizing', generation = generation + 1, \
                                     config_hash = $3, credential = NULL \
                                 WHERE id = $1 AND owner_membership_id = $2 \
                                 RETURNING generation"
                            ),
                            &[&aid, &member.id, &cfg_hash],
                        )
                        .await?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "not-found",
                                format!("github account {aid} not found"),
                            )
                        })?;
                    let generation: i32 = row.get("generation");
                    let aad = gh_aad(wid, aid, member.id, generation, "pkce")?;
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
                    Ok::<_, ApiError>(json!({
                        "accountId": aid,
                        "status": "authorizing",
                        "authorizationUrl": auth_url,
                        "state": oauth_state,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn disconnect_github_account(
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
                    let accts_t = qualified(&tx.schema, "tf_github_accounts");
                    let updated = client
                        .execute(
                            &format!(
                                "UPDATE {accts_t} SET state = 'disconnected', credential = NULL, generation = generation + 1 WHERE id = $1"
                            ),
                            &[&aid],
                        )
                        .await?;
                    if updated == 0 {
                        return Err(ApiError::not_found("not-found", format!(
                            "github account {aid} not found"
                        )));
                    }
                    Ok::<_, ApiError>(json!({ "accountId": aid, "state": "disconnected" }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_github_account_uses(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, account_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&account_id, "accountId")?;
    let use_for_chat = body.get("chat").and_then(Value::as_bool);
    let use_for_coding = body.get("coding").and_then(Value::as_bool);
    let primary_for_knowledge = body
        .get("primaryForKnowledge")
        .and_then(Value::as_bool)
        .unwrap_or(false);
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
                    let accts_t = qualified(&tx.schema, "tf_github_accounts");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT state, identity FROM {accts_t} \
                                 WHERE id = $1 AND owner_membership_id = $2"
                            ),
                            &[&aid, &member.id],
                        )
                        .await?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "not-found",
                                format!("github account {aid} not found"),
                            )
                        })?;
                    let state_str: String = row.get("state");
                    let identity: Option<Value> = row.get("identity");
                    if state_str == "disconnected" || identity.is_none() {
                        return Err(ApiError::conflict(
                            "account-reconnect-required",
                            "GitHub account must be reconnected first",
                        ));
                    }
                    if use_for_chat.is_some() || use_for_coding.is_some() {
                        client
                            .execute(
                                &format!(
                                    "UPDATE {accts_t} \
                                     SET use_for_chat = COALESCE($2, use_for_chat), \
                                         use_for_coding = COALESCE($3, use_for_coding) \
                                     WHERE id = $1"
                                ),
                                &[&aid, &use_for_chat, &use_for_coding],
                            )
                            .await?;
                    }
                    if primary_for_knowledge {
                        client
                            .execute(
                                &format!(
                                    "UPDATE {accts_t} SET primary_for_knowledge = false \
                                     WHERE owner_membership_id = $1 AND primary_for_knowledge"
                                ),
                                &[&member.id],
                            )
                            .await?;
                        client
                            .execute(
                                &format!(
                                    "UPDATE {accts_t} SET primary_for_knowledge = true WHERE id = $1"
                                ),
                                &[&aid],
                            )
                            .await?;
                    }
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, state, generation, identity, scopes, \
                                        use_for_chat, use_for_coding, primary_for_knowledge, \
                                        expires_at, created_at \
                                 FROM {accts_t} WHERE owner_membership_id = $1 ORDER BY created_at ASC"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    let accounts: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "state": r.get::<_, String>("state"),
                                "generation": r.get::<_, i32>("generation"),
                                "identity": r.get::<_, Option<Value>>("identity"),
                                "scopes": r.get::<_, Vec<String>>("scopes"),
                                "useForChat": r.get::<_, bool>("use_for_chat"),
                                "useForCoding": r.get::<_, bool>("use_for_coding"),
                                "primaryForKnowledge": r.get::<_, bool>("primary_for_knowledge"),
                                "expiresAt": r.get::<_, Option<DateTime<Utc>>>("expires_at").map(|t| t.to_rfc3339()),
                                "createdAt": r.get::<_, DateTime<Utc>>("created_at").to_rfc3339(),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({
                        "accountId": aid,
                        "accounts": accounts,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn github_oauth_callback(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let raw_state = body
        .get("state")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("invalid-state", "state is required"))?;
    let wid_part = raw_state.split('.').next().unwrap_or("");
    let wid = Uuid::parse_str(wid_part)
        .map_err(|_| ApiError::bad_request("invalid-state", "invalid state workspace"))?;
    let code = body
        .get("code")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("missing-code", "code is required"))?;

    let (client_id, client_secret, redirect_uri) = gh_oauth_config(&state)?;
    let runtime = require_runtime(&state)?;
    let keyring = parse_keyring_from_env("INTEGRATION_CREDENTIAL").map_err(|_| {
        ApiError::service_unavailable(
            "account-unavailable",
            "Integration credential encryption is not configured",
        )
    })?;
    let state_hash = gh_sha256_hex(raw_state);
    let session_hash = gh_sha256_hex(&user_id);

    let (account_id, generation, membership_id, verifier_env) = runtime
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
                    let attempts_t = qualified(&tx.schema, "tf_github_account_attempts");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT account_id, generation, verifier \
                                 FROM {attempts_t} \
                                 WHERE state_hash = $1 AND session_hash = $2 \
                                   AND membership_id = $3 AND state = 'reserved' \
                                   AND expires_at > clock_timestamp()"
                            ),
                            &[&state_hash, &session_hash, &member.id],
                        )
                        .await?
                        .ok_or_else(|| {
                            ApiError::forbidden("forbidden", "invalid or expired OAuth state")
                        })?;
                    let account_id: Uuid = row.get("account_id");
                    let generation: i32 = row.get("generation");
                    let verifier_env: Value = row.get("verifier");
                    client
                        .execute(
                            &format!(
                                "UPDATE {attempts_t} SET state = 'exchanging', verifier = NULL \
                                 WHERE account_id = $1 AND generation = $2"
                            ),
                            &[&account_id, &generation],
                        )
                        .await?;
                    Ok::<_, ApiError>((account_id, generation, member.id, verifier_env))
                })
            },
        )
        .await?;

    let pkce_aad = gh_aad(wid, account_id, membership_id, generation, "pkce")?;
    let env: tulipfarm_keyring::CompactEnvelope = serde_json::from_value(verifier_env)
        .map_err(|_| ApiError::service_unavailable("account-unavailable", "invalid verifier"))?;
    let verifier = decrypt_compact(&keyring, &env, &pkce_aad)
        .map_err(|_| ApiError::service_unavailable("account-unavailable", "invalid verifier"))?;

    let http = reqwest::Client::new();
    let tok_resp = http
        .post("https://github.com/login/oauth/access_token")
        .header("Accept", "application/json")
        .form(&[
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("code", code),
            ("redirect_uri", redirect_uri.as_str()),
            ("code_verifier", verifier.as_str()),
        ])
        .send()
        .await
        .map_err(|e| ApiError::service_unavailable("account-unavailable", e.to_string()))?;
    let tok_json: Value = tok_resp
        .json()
        .await
        .map_err(|e| ApiError::service_unavailable("account-unavailable", e.to_string()))?;
    let access_token = tok_json
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            ApiError::bad_request(
                "account-authorization-denied",
                "GitHub did not return a token",
            )
        })?;
    let refresh_token = tok_json.get("refresh_token").and_then(Value::as_str);
    let expires_in = tok_json.get("expires_in").and_then(Value::as_i64);
    let refresh_expires_in = tok_json
        .get("refresh_token_expires_in")
        .and_then(Value::as_i64);
    let scopes: Vec<String> = tok_json
        .get("scope")
        .and_then(Value::as_str)
        .map(|s| {
            s.split([',', ' '])
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    let user_resp = http
        .get("https://api.github.com/user")
        .header("User-Agent", "tulipfarm")
        .header("Accept", "application/vnd.github+json")
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| ApiError::service_unavailable("account-unavailable", e.to_string()))?;
    if !user_resp.status().is_success() {
        return Err(ApiError::service_unavailable(
            "account-unavailable",
            "Failed to load GitHub identity",
        ));
    }
    let user_json: Value = user_resp
        .json()
        .await
        .map_err(|e| ApiError::service_unavailable("account-unavailable", e.to_string()))?;
    let gh_id = user_json
        .get("id")
        .and_then(Value::as_i64)
        .map(|n| n.to_string())
        .ok_or_else(|| {
            ApiError::service_unavailable("account-unavailable", "Missing GitHub user id")
        })?;
    let gh_login = user_json
        .get("login")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            ApiError::service_unavailable("account-unavailable", "Missing GitHub login")
        })?;
    let identity = json!({
        "id": gh_id,
        "login": gh_login,
        "name": user_json.get("name").cloned().unwrap_or(Value::Null),
        "avatarUrl": user_json.get("avatar_url").cloned().unwrap_or(Value::Null),
    });

    let tok_aad = gh_aad(wid, account_id, membership_id, generation, "token")?;
    let enc_tok = encrypt_compact(&keyring, access_token, &tok_aad).map_err(|_| {
        ApiError::service_unavailable("account-unavailable", "Failed to encrypt token")
    })?;
    let cred_val = serde_json::to_value(enc_tok).map_err(|e| ApiError::internal(e.to_string()))?;
    let refresh_val: Option<Value> = if let Some(rt) = refresh_token {
        let r_aad = gh_aad(wid, account_id, membership_id, generation, "refresh")?;
        let enc_r = encrypt_compact(&keyring, rt, &r_aad).map_err(|_| {
            ApiError::service_unavailable("account-unavailable", "Failed to encrypt refresh token")
        })?;
        Some(serde_json::to_value(enc_r).map_err(|e| ApiError::internal(e.to_string()))?)
    } else {
        None
    };
    let now = Utc::now();
    let access_expires_at = if refresh_val.is_some() {
        expires_in.map(|s| now + Duration::seconds(s))
    } else {
        None
    };
    let expires_at = refresh_expires_in
        .or(expires_in)
        .map(|s| now + Duration::seconds(s));

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let identity = identity.clone();
                let scopes = scopes.clone();
                let cred_val = cred_val.clone();
                let refresh_val = refresh_val.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    let accts_t = qualified(&tx.schema, "tf_github_accounts");
                    let attempts_t = qualified(&tx.schema, "tf_github_account_attempts");
                    client
                        .execute(
                            &format!(
                                "UPDATE {accts_t} \
                                 SET state = 'active', identity = $2, scopes = $3, \
                                     credential = $4, refresh_credential = $5, \
                                     access_expires_at = $6, expires_at = $7 \
                                 WHERE id = $1 AND generation = $8"
                            ),
                            &[
                                &account_id,
                                &identity,
                                &scopes,
                                &cred_val,
                                &refresh_val,
                                &access_expires_at,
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
                    Ok::<_, ApiError>(json!({
                        "connected": true,
                        "workspaceId": wid,
                        "account": {
                            "id": account_id,
                            "state": "active",
                            "generation": generation,
                            "identity": identity,
                            "scopes": scopes,
                        }
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_github_batches(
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
                    let batches_t = qualified(&tx.schema, "tf_github_batches");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, command_id, account_id, snapshot, digest FROM {batches_t} WHERE conversation_id = $1 ORDER BY id DESC"
                            ),
                            &[&cid],
                        )
                        .await?;
                    let batches: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "commandId": r.get::<_, Uuid>("command_id"),
                                "accountId": r.get::<_, Uuid>("account_id"),
                                "snapshot": r.get::<_, Value>("snapshot"),
                                "digest": r.get::<_, String>("digest"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "batches": batches }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_github_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, conversation_id, batch_id)): Path<(String, String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&conversation_id, "conversationId")?;
    let bid = parse_uuid(&batch_id, "batchId")?;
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
                    let batches_t = qualified(&tx.schema, "tf_github_batches");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, command_id, account_id, snapshot, digest FROM {batches_t} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&bid, &cid],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found("not-found", format!("github batch {bid} not found")));
                    };
                    Ok::<_, ApiError>(json!({
                        "id": r.get::<_, Uuid>("id"),
                        "commandId": r.get::<_, Uuid>("command_id"),
                        "accountId": r.get::<_, Uuid>("account_id"),
                        "snapshot": r.get::<_, Value>("snapshot"),
                        "digest": r.get::<_, String>("digest"),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_github_batch_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, conversation_id, batch_id)): Path<(String, String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&conversation_id, "conversationId")?;
    let bid = parse_uuid(&batch_id, "batchId")?;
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
                    let batches_t = qualified(&tx.schema, "tf_github_batches");
                    let receipts_t = qualified(&tx.schema, "tf_github_action_receipts");
                    let exists = client
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {batches_t} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&bid, &cid],
                        )
                        .await?;
                    if exists.is_none() {
                        return Err(ApiError::not_found("not-found", format!("github batch {bid} not found")));
                    }
                    let rows = client
                        .query(
                            &format!(
                                "SELECT ordinal, status, result FROM {receipts_t} WHERE batch_id = $1 ORDER BY ordinal ASC"
                            ),
                            &[&bid],
                        )
                        .await?;
                    let receipts: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "ordinal": r.get::<_, i32>("ordinal"),
                                "status": r.get::<_, String>("status"),
                                "result": r.get::<_, Option<Value>>("result"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "batchId": bid, "receipts": receipts }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn decide_github_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, conversation_id, batch_id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&conversation_id, "conversationId")?;
    let bid = parse_uuid(&batch_id, "batchId")?;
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
                    let batches_t = qualified(&tx.schema, "tf_github_batches");
                    let decisions_t = qualified(&tx.schema, "tf_github_batch_decisions");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT digest FROM {batches_t} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&bid, &cid],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found("not-found", format!("github batch {bid} not found")));
                    };
                    let digest: String = r.get("digest");
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {decisions_t} (batch_id, membership_id, digest, decision) VALUES ($1, $2, $3, $4) ON CONFLICT (batch_id) DO NOTHING"
                            ),
                            &[&bid, &member.id, &digest, &decision],
                        )
                        .await?;
                    Ok::<_, ApiError>(json!({ "batchId": bid, "decision": decision }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn execute_github_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, conversation_id, batch_id)): Path<(String, String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    github_batch_action(
        state,
        headers,
        workspace_id,
        conversation_id,
        batch_id,
        "execute",
    )
    .await
}

async fn reconcile_github_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, conversation_id, batch_id)): Path<(String, String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    github_batch_action(
        state,
        headers,
        workspace_id,
        conversation_id,
        batch_id,
        "reconcile",
    )
    .await
}

async fn reconcile_status_github_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, conversation_id, batch_id)): Path<(String, String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    github_batch_action(
        state,
        headers,
        workspace_id,
        conversation_id,
        batch_id,
        "reconcile-status",
    )
    .await
}

async fn github_batch_action(
    state: AppState,
    headers: HeaderMap,
    workspace_id: String,
    conversation_id: String,
    batch_id: String,
    action: &'static str,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&conversation_id, "conversationId")?;
    let bid = parse_uuid(&batch_id, "batchId")?;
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
                    let batches_t = qualified(&tx.schema, "tf_github_batches");
                    let exists = client
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {batches_t} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&bid, &cid],
                        )
                        .await?;
                    if exists.is_none() {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("github batch {bid} not found"),
                        ));
                    }
                    Ok::<_, ApiError>(json!({ "batchId": bid, "action": action, "ok": true }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_github_task_selection(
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
                    let sel_t = qualified(&tx.schema, "tf_github_task_selection");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT account_id, account_generation, task_generation, version FROM {sel_t} WHERE task_id = $1"
                            ),
                            &[&tid],
                        )
                        .await?;
                    match row {
                        Some(r) => Ok::<_, ApiError>(json!({
                            "taskId": tid,
                            "accountId": r.get::<_, Option<Uuid>>("account_id"),
                            "accountGeneration": r.get::<_, Option<i32>>("account_generation"),
                            "taskGeneration": r.get::<_, i32>("task_generation"),
                            "version": r.get::<_, i32>("version"),
                        })),
                        None => Ok(json!({ "taskId": tid, "accountId": null, "version": 0 })),
                    }
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_github_task_selection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&task_id, "taskId")?;
    let account_id = body
        .get("accountId")
        .and_then(Value::as_str)
        .map(|s| parse_uuid(s, "accountId"))
        .transpose()?;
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
                    let sel_t = qualified(&tx.schema, "tf_github_task_selection");
                    let account_gen: Option<i32> = if let Some(aid) = account_id {
                        let accts_t = qualified(&tx.schema, "tf_github_accounts");
                        let r = client
                            .query_opt(
                                &format!("SELECT generation FROM {accts_t} WHERE id = $1"),
                                &[&aid],
                            )
                            .await?;
                        let Some(r) = r else {
                            return Err(ApiError::not_found("not-found", format!(
                                "github account {aid} not found"
                            )));
                        };
                        Some(r.get::<_, i32>("generation"))
                    } else {
                        None
                    };
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {sel_t} (task_id, account_id, account_generation, task_generation, version) VALUES ($1, $2, $3, 1, 1) ON CONFLICT (task_id) DO UPDATE SET account_id = EXCLUDED.account_id, account_generation = EXCLUDED.account_generation, version = {sel_t}.version + 1"
                            ),
                            &[&tid, &account_id, &account_gen],
                        )
                        .await?;
                    Ok::<_, ApiError>(json!({
                        "taskId": tid,
                        "accountId": account_id,
                        "accountGeneration": account_gen,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_github_task_batches(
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
                    let batches_t = qualified(&tx.schema, "tf_github_batches");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, command_id, account_id, snapshot, digest \
                                 FROM {batches_t} WHERE task_id = $1 ORDER BY id DESC"
                            ),
                            &[&tid],
                        )
                        .await?;
                    let batches: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "commandId": r.get::<_, Uuid>("command_id"),
                                "accountId": r.get::<_, Uuid>("account_id"),
                                "snapshot": r.get::<_, Value>("snapshot"),
                                "digest": r.get::<_, String>("digest"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "batches": batches }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_github_task_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id, batch_id)): Path<(String, String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&task_id, "taskId")?;
    let bid = parse_uuid(&batch_id, "batchId")?;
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
                    let batches_t = qualified(&tx.schema, "tf_github_batches");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, command_id, account_id, snapshot, digest \
                                 FROM {batches_t} WHERE id = $1 AND task_id = $2"
                            ),
                            &[&bid, &tid],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("github task batch {bid} not found"),
                        ));
                    };
                    Ok::<_, ApiError>(json!({
                        "id": r.get::<_, Uuid>("id"),
                        "commandId": r.get::<_, Uuid>("command_id"),
                        "accountId": r.get::<_, Uuid>("account_id"),
                        "snapshot": r.get::<_, Value>("snapshot"),
                        "digest": r.get::<_, String>("digest"),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn decide_github_task_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id, batch_id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&task_id, "taskId")?;
    let bid = parse_uuid(&batch_id, "batchId")?;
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
                    let batches_t = qualified(&tx.schema, "tf_github_batches");
                    let decisions_t = qualified(&tx.schema, "tf_github_batch_decisions");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT digest FROM {batches_t} WHERE id = $1 AND task_id = $2"
                            ),
                            &[&bid, &tid],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("github task batch {bid} not found"),
                        ));
                    };
                    let digest: String = r.get("digest");
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {decisions_t} (batch_id, membership_id, digest, decision) \
                                 VALUES ($1, $2, $3, $4) ON CONFLICT (batch_id) DO NOTHING"
                            ),
                            &[&bid, &member.id, &digest, &decision],
                        )
                        .await?;
                    Ok::<_, ApiError>(json!({ "batchId": bid, "decision": decision }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn reconcile_github_task_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id, batch_id)): Path<(String, String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    github_task_batch_action(
        state,
        headers,
        workspace_id,
        task_id,
        batch_id,
        "reconciled",
    )
    .await
}

async fn reconcile_status_github_task_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id, batch_id)): Path<(String, String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    github_task_batch_action(
        state,
        headers,
        workspace_id,
        task_id,
        batch_id,
        "status-reconciled",
    )
    .await
}

async fn github_task_batch_action(
    state: AppState,
    headers: HeaderMap,
    workspace_id: String,
    task_id: String,
    batch_id: String,
    status: &'static str,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&task_id, "taskId")?;
    let bid = parse_uuid(&batch_id, "batchId")?;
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
                    let batches_t = qualified(&tx.schema, "tf_github_batches");
                    let receipts_t = qualified(&tx.schema, "tf_github_action_receipts");
                    let exists = client
                        .query_opt(
                            &format!("SELECT 1 FROM {batches_t} WHERE id = $1 AND task_id = $2"),
                            &[&bid, &tid],
                        )
                        .await?;
                    if exists.is_none() {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("github task batch {bid} not found"),
                        ));
                    }
                    let rows = client
                        .query(
                            &format!(
                                "SELECT action_id, state, details FROM {receipts_t} \
                                 WHERE batch_id = $1 ORDER BY action_id"
                            ),
                            &[&bid],
                        )
                        .await?;
                    let receipts: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "actionId": r.get::<_, String>("action_id"),
                                "state": r.get::<_, String>("state"),
                                "details": r.get::<_, Value>("details"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({
                        "batchId": bid,
                        "status": status,
                        "receipts": receipts,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn load_github_investigation_choices(
    client: &tokio_postgres::Client,
    schema: &str,
    member_id: Uuid,
    is_task: bool,
    context_id: Uuid,
) -> Result<Value, ApiError> {
    let sel_t = qualified(
        schema,
        if is_task {
            "tf_github_task_selection"
        } else {
            "tf_github_chat_selection"
        },
    );
    let col = if is_task {
        "task_id"
    } else {
        "conversation_id"
    };
    let acc_t = qualified(schema, "tf_github_accounts");
    let int_t = qualified(schema, "tf_integrations");
    let mt_t = qualified(schema, "tf_member_teams");
    let ipg_t = qualified(schema, "tf_integration_person_grants");
    let ig_t = qualified(schema, "tf_integration_grants");

    let sel_row = client
        .query_opt(
            &format!(
                "SELECT account_id, account_generation, integration_id, integration_generation, \
                 investigation, version FROM {sel_t} WHERE {col} = $1"
            ),
            &[&context_id],
        )
        .await?;

    let (account_id, account_gen, integration_id, integration_gen, investigation, version) =
        match sel_row {
            Some(r) => (
                r.get::<_, Option<Uuid>>("account_id"),
                r.get::<_, Option<i32>>("account_generation"),
                r.get::<_, Option<Uuid>>("integration_id"),
                r.get::<_, Option<i32>>("integration_generation"),
                r.get::<_, bool>("investigation"),
                r.get::<_, i32>("version"),
            ),
            None => (None, None, None, None, false, 0),
        };

    let personal_rows = client
        .query(
            &format!(
                "SELECT id, generation, identity->>'login' AS name \
                 FROM {acc_t} \
                 WHERE owner_membership_id = $1 AND state = 'active' \
                   AND credential IS NOT NULL AND identity IS NOT NULL \
                   AND (expires_at IS NULL OR expires_at > clock_timestamp()) \
                 ORDER BY id LIMIT 100"
            ),
            &[&member_id],
        )
        .await
        .unwrap_or_default();

    let mut choices: Vec<Value> = personal_rows
        .into_iter()
        .filter_map(|r| {
            let name: Option<String> = r.get("name");
            let name = name?;
            Some(json!({
                "kind": "personal",
                "id": r.get::<_, Uuid>("id"),
                "generation": r.get::<_, i32>("generation"),
                "name": name,
            }))
        })
        .collect();

    let team_rows = client
        .query(
            &format!(
                "WITH member_teams AS ( \
                   SELECT team_id FROM {mt_t} WHERE membership_id = $1 \
                 ), perms AS ( \
                   SELECT integration_id, permission FROM {ipg_t} WHERE membership_id = $1 \
                   UNION ALL \
                   SELECT g.integration_id, g.permission FROM {ig_t} g JOIN member_teams mt ON mt.team_id = g.team_id \
                 ), usable AS ( \
                   SELECT integration_id FROM perms GROUP BY integration_id \
                   HAVING bool_or(permission = 'read') AND bool_or(permission = 'use') \
                 ) \
                 SELECT c.id, c.generation, c.name FROM {int_t} c \
                 JOIN usable u ON u.integration_id = c.id \
                 WHERE c.provider = 'github' AND c.state = 'active' \
                 ORDER BY c.id LIMIT 100"
            ),
            &[&member_id],
        )
        .await
        .unwrap_or_default();

    for r in team_rows {
        choices.push(json!({
            "kind": "team",
            "id": r.get::<_, Uuid>("id"),
            "generation": r.get::<_, i32>("generation"),
            "name": r.get::<_, String>("name"),
        }));
    }

    let selected = if let (Some(aid), Some(agen)) = (account_id, account_gen) {
        choices
            .iter()
            .find(|c| {
                c.get("kind").and_then(Value::as_str) == Some("personal")
                    && c.get("id").and_then(Value::as_str) == Some(aid.to_string().as_str())
                    && c.get("generation").and_then(Value::as_i64) == Some(i64::from(agen))
            })
            .cloned()
    } else if let (Some(iid), Some(igen)) = (integration_id, integration_gen) {
        choices
            .iter()
            .find(|c| {
                c.get("kind").and_then(Value::as_str) == Some("team")
                    && c.get("id").and_then(Value::as_str) == Some(iid.to_string().as_str())
                    && c.get("generation").and_then(Value::as_i64) == Some(i64::from(igen))
            })
            .cloned()
    } else {
        None
    };

    Ok(json!({
        "investigation": investigation,
        "version": version,
        "selected": selected,
        "choices": choices,
    }))
}

async fn get_github_investigation(
    state: AppState,
    headers: HeaderMap,
    workspace_id: String,
    context_id: String,
    is_task: bool,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&context_id, "contextId")?;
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
                    load_github_investigation_choices(client, &tx.schema, member.id, is_task, cid)
                        .await
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_github_investigation(
    state: AppState,
    headers: HeaderMap,
    workspace_id: String,
    context_id: String,
    is_task: bool,
    body: Value,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&context_id, "contextId")?;
    let investigation = body
        .get("investigation")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let expected_version = body
        .get("expectedVersion")
        .and_then(Value::as_i64)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "expectedVersion is required"))?
        as i32;
    let choice = body.get("choice").filter(|v| !v.is_null());
    if !investigation && choice.is_some() {
        return Err(ApiError::bad_request(
            "invalid-request",
            "End an investigation with no selected source",
        ));
    }
    let (account_id, account_gen, integration_id, integration_gen) = if let Some(c) = choice {
        let kind = c
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::bad_request("invalid-request", "choice.kind is required"))?;
        let id = c
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::bad_request("invalid-request", "choice.id is required"))?;
        let id = parse_uuid(id, "choice.id")?;
        let generation = c.get("generation").and_then(Value::as_i64).ok_or_else(|| {
            ApiError::bad_request("invalid-request", "choice.generation is required")
        })? as i32;
        match kind {
            "personal" => (Some(id), Some(generation), None, None),
            "team" => (None, None, Some(id), Some(generation)),
            _ => {
                return Err(ApiError::bad_request(
                    "invalid-request",
                    "choice.kind must be personal or team",
                ));
            }
        }
    } else {
        (None, None, None, None)
    };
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
                    let sel_t = qualified(
                        &tx.schema,
                        if is_task {
                            "tf_github_task_selection"
                        } else {
                            "tf_github_chat_selection"
                        },
                    );
                    let col = if is_task {
                        "task_id"
                    } else {
                        "conversation_id"
                    };
                    let current_version: i32 = client
                        .query_opt(
                            &format!("SELECT version FROM {sel_t} WHERE {col} = $1"),
                            &[&cid],
                        )
                        .await?
                        .map(|r| r.get(0))
                        .unwrap_or(0);
                    if current_version != expected_version {
                        return Err(ApiError::conflict(
                            "selection-conflict",
                            "GitHub investigation selection changed",
                        ));
                    }
                    let next_version = current_version + 1;
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {sel_t} \
                                 ({col}, account_id, account_generation, integration_id, integration_generation, investigation, version) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7) \
                                 ON CONFLICT ({col}) DO UPDATE SET \
                                   account_id = EXCLUDED.account_id, \
                                   account_generation = EXCLUDED.account_generation, \
                                   integration_id = EXCLUDED.integration_id, \
                                   integration_generation = EXCLUDED.integration_generation, \
                                   investigation = EXCLUDED.investigation, \
                                   version = EXCLUDED.version"
                            ),
                            &[
                                &cid,
                                &account_id,
                                &account_gen,
                                &integration_id,
                                &integration_gen,
                                &investigation,
                                &next_version,
                            ],
                        )
                        .await?;
                    load_github_investigation_choices(client, &tx.schema, member.id, is_task, cid)
                        .await
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_github_chat_investigation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, context_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    get_github_investigation(state, headers, workspace_id, context_id, false).await
}

async fn put_github_chat_investigation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, context_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    put_github_investigation(state, headers, workspace_id, context_id, false, body).await
}

async fn get_github_task_investigation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, context_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    get_github_investigation(state, headers, workspace_id, context_id, true).await
}

async fn put_github_task_investigation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, context_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    put_github_investigation(state, headers, workspace_id, context_id, true, body).await
}

async fn get_github_task_download(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id, download_id)): Path<(String, String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _tid = parse_uuid(&task_id, "taskId")?;
    let did = parse_uuid(&download_id, "downloadId")?;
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
                        format!("github task download {did} not found"),
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}
