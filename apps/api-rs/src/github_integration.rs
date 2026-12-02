use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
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

    let client_id = std::env::var("GITHUB_OAUTH_CLIENT_ID").unwrap_or_default();
    if client_id.trim().is_empty() {
        return Err(ApiError::bad_request(
            "github-not-configured",
            "GITHUB_OAUTH_CLIENT_ID is not configured",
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
                            "https://github.com/login/oauth/authorize?client_id={}&state={}",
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
                    let exists = client
                        .query_opt(&format!("SELECT 1 FROM {accts_t} WHERE id = $1"), &[&aid])
                        .await?;
                    if exists.is_none() {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("github account {aid} not found"),
                        ));
                    }
                    Ok::<_, ApiError>(json!({ "accountId": aid, "status": "authorizing" }))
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
                    let accts_t = qualified(&tx.schema, "tf_github_accounts");
                    let exists = client
                        .query_opt(&format!("SELECT 1 FROM {accts_t} WHERE id = $1"), &[&aid])
                        .await?;
                    if exists.is_none() {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("github account {aid} not found"),
                        ));
                    }
                    Ok::<_, ApiError>(json!({
                        "accountId": aid,
                        "uses": body.get("uses").cloned().unwrap_or_else(|| json!([])),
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
    let _user_id = require_session_user(&state, &headers).await?;
    if body.get("code").and_then(Value::as_str).is_none() {
        return Err(ApiError::bad_request("missing-code", "code is required"));
    }
    Ok((StatusCode::OK, Json(json!({ "connected": true }))).into_response())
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
                    Ok::<_, ApiError>(json!({ "batches": [] }))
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
    let _tid = parse_uuid(&task_id, "taskId")?;
    let bid = parse_uuid(&batch_id, "batchId")?;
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
                        format!("github task batch {bid} not found"),
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn decide_github_task_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id, batch_id)): Path<(String, String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    github_task_batch_action(state, headers, workspace_id, task_id, batch_id).await
}

async fn reconcile_github_task_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id, batch_id)): Path<(String, String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    github_task_batch_action(state, headers, workspace_id, task_id, batch_id).await
}

async fn reconcile_status_github_task_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id, batch_id)): Path<(String, String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    github_task_batch_action(state, headers, workspace_id, task_id, batch_id).await
}

async fn github_task_batch_action(
    state: AppState,
    headers: HeaderMap,
    workspace_id: String,
    task_id: String,
    batch_id: String,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _tid = parse_uuid(&task_id, "taskId")?;
    let bid = parse_uuid(&batch_id, "batchId")?;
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
                        format!("github task batch {bid} not found"),
                    ))
                })
            },
        )
        .await?;

    unreachable!()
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
