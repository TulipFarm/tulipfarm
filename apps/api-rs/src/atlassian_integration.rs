use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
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

async fn begin_atlassian_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let client_id = std::env::var("ATLASSIAN_OAUTH_CLIENT_ID").unwrap_or_default();
    if client_id.trim().is_empty() {
        return Err(ApiError::bad_request(
            "atlassian-not-configured",
            "ATLASSIAN_OAUTH_CLIENT_ID is not configured",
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
                            "https://auth.atlassian.com/authorize?client_id={}&response_type=code&state={}",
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
                    let exists = client
                        .query_opt(&format!("SELECT 1 FROM {accts_t} WHERE id = $1"), &[&aid])
                        .await?;
                    if exists.is_none() {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("atlassian account {aid} not found"),
                        ));
                    }
                    Ok::<_, ApiError>(json!({ "accountId": aid, "status": "authorizing" }))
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
    Query(query): Query<CallbackQuery>,
) -> Response {
    let base = state.config.web_origin.trim_end_matches('/');
    let suffix = if let Some(err) = query.error {
        format!("?atlassianError={err}")
    } else if query.state.is_some() {
        "?atlassianConnected=1".to_string()
    } else {
        "?atlassianError=missing_state".to_string()
    };
    Redirect::temporary(&format!("{base}/settings/integrations{suffix}")).into_response()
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
