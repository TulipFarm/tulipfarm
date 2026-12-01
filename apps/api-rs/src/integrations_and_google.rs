use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{delete, get, post, put};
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
            "/v1/workspaces/{workspaceId}/integrations/collaborators",
            get(list_integration_collaborators),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/creation-context",
            get(get_integration_creation_context),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/creation-grants/{owningTeamId}",
            get(get_integration_creation_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/creation-grants",
            put(put_integration_creation_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations",
            get(list_integrations).post(create_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/read-issue",
            post(read_integration_issue),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/{integrationId}",
            get(get_integration)
                .patch(patch_integration)
                .delete(delete_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/{integrationId}/rotate",
            post(rotate_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/{integrationId}/grants",
            put(put_integration_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/{integrationId}/owner",
            put(put_integration_owner),
        )
        .route(
            "/v1/google-workspace/availability",
            get(get_google_availability),
        )
        .route(
            "/v1/google-workspace/callback",
            get(google_oauth_callback),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace",
            get(get_google_workspace).delete(disconnect_google_workspace),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/accounts",
            get(list_google_accounts),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/begin",
            post(begin_google_workspace),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/accounts/{integrationId}",
            delete(delete_google_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/accounts/{integrationId}/grants",
            get(get_google_account_grants).put(put_google_account_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/files/list",
            post(google_files_list),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/files/metadata",
            post(google_files_metadata),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/files/content",
            post(google_files_content),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/catalog",
            get(google_operations_catalog),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/read",
            post(google_operations_read),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/proposals",
            get(list_google_proposals).post(create_google_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/proposals/{proposalId}",
            get(get_google_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/proposals/{proposalId}/decision",
            post(decide_google_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/proposals/{proposalId}/execute",
            post(execute_google_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/heartbeat",
            get(get_google_heartbeat).post(save_google_heartbeat),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/heartbeat/results",
            get(list_google_heartbeat_results),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/heartbeat/retry",
            post(retry_google_heartbeat),
        )
        .route(
            "/v1/workspaces/{workspaceId}/files/{fileId}/google-copy",
            put(put_file_google_copy),
        )
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CallbackQuery {
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

async fn list_integration_collaborators(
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
                    let members_t = qualified(&tx.schema, "tf_memberships");
                    let teams_t = qualified(&tx.schema, "tf_teams");
                    let member_rows = client
                        .query(
                            &format!(
                                "SELECT id, user_id, role FROM {members_t} WHERE removed_at IS NULL ORDER BY created_at ASC"
                            ),
                            &[],
                        )
                        .await?;
                    let team_rows = client
                        .query(
                            &format!("SELECT id, name FROM {teams_t} ORDER BY name ASC"),
                            &[],
                        )
                        .await?;
                    let members: Vec<Value> = member_rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "membershipId": r.get::<_, Uuid>("id"),
                                "userId": r.get::<_, String>("user_id"),
                                "role": r.get::<_, String>("role"),
                            })
                        })
                        .collect();
                    let teams: Vec<Value> = team_rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "teamId": r.get::<_, Uuid>("id"),
                                "name": r.get::<_, String>("name"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "members": members, "teams": teams }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_integration_creation_context(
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
                    Ok::<_, ApiError>(json!({
                        "membershipId": member.id,
                        "canCreate": true,
                        "teams": [],
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_integration_creation_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, owning_team_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&owning_team_id, "owningTeamId")?;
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
                    Ok::<_, ApiError>(json!({
                        "owningTeamId": tid,
                        "grants": [],
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_integration_creation_grants(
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
                        "updated": true,
                        "grants": body.get("grants").cloned().unwrap_or_else(|| json!([])),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_integrations(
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
                    Ok::<_, ApiError>(json!({ "integrations": [] }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn create_integration(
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
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let id = Uuid::new_v4();
                    Ok::<_, ApiError>(json!({
                        "id": id,
                        "name": body.get("name").and_then(Value::as_str).unwrap_or("Integration"),
                        "provider": body.get("provider").and_then(Value::as_str).unwrap_or("custom"),
                        "ownerMembershipId": member.id,
                        "createdAt": Utc::now().to_rfc3339(),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::CREATED, Json(payload)).into_response())
}

async fn get_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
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
                        format!("integration {iid} not found"),
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn rotate_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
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
                        format!("integration {iid} not found"),
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn patch_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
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
                        format!("integration {iid} not found"),
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn put_integration_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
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
                        format!("integration {iid} not found"),
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn put_integration_owner(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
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
                        format!("integration {iid} not found"),
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn delete_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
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
                        format!("integration {iid} not found"),
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn read_integration_issue(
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
                        "integration-not-configured",
                        "Integration provider is not configured for issue reads",
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn get_google_availability(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let _user_id = require_session_user(&state, &headers).await?;
    let configured = std::env::var("GOOGLE_CLIENT_ID")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    Ok((StatusCode::OK, Json(json!({ "configured": configured }))).into_response())
}

async fn google_oauth_callback(
    State(state): State<AppState>,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let base = state.config.web_origin.trim_end_matches('/');
    let suffix = if let Some(err) = query.error {
        format!("?googleError={err}")
    } else if query.state.is_some() {
        "?googleConnected=1".to_string()
    } else {
        "?googleError=missing_state".to_string()
    };
    Redirect::temporary(&format!("{base}/settings/integrations{suffix}")).into_response()
}

async fn get_google_workspace(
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
                    let conns_t = qualified(&tx.schema, "tf_google_integrations");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, status, account_id, email, scopes, generation FROM {conns_t} WHERE membership_id = $1 ORDER BY (status = 'connected') DESC, id ASC LIMIT 1"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    match row {
                        Some(r) => {
                            let status: String = r.get("status");
                            let account_id: Option<String> = r.get("account_id");
                            let email: Option<String> = r.get("email");
                            if status == "connected" || status == "reconnect-required" {
                                Ok::<_, ApiError>(json!({
                                    "status": status,
                                    "integrationId": r.get::<_, Uuid>("id"),
                                    "generation": r.get::<_, i32>("generation").max(1),
                                    "accountId": account_id.unwrap_or_default(),
                                    "email": email.unwrap_or_default(),
                                    "scopes": r.get::<_, Vec<String>>("scopes"),
                                }))
                            } else {
                                Ok(json!({ "status": "disconnected" }))
                            }
                        }
                        None => Ok(json!({ "status": "disconnected" })),
                    }
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_google_accounts(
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
                    let conns_t = qualified(&tx.schema, "tf_google_integrations");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, membership_id, ownership, status, account_id, email, label, scopes, generation, grants_version FROM {conns_t} ORDER BY id ASC"
                            ),
                            &[],
                        )
                        .await?;
                    let accounts: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            let owner_id: Uuid = r.get("membership_id");
                            let ownership: String = r.get("ownership");
                            let can_manage = owner_id == member.id || (ownership == "shared" && is_admin);
                            let mut obj = json!({
                                "integrationId": r.get::<_, Uuid>("id"),
                                "ownership": ownership,
                                "status": r.get::<_, String>("status"),
                                "generation": r.get::<_, i32>("generation").max(1),
                                "grantsVersion": r.get::<_, i32>("grants_version").max(1),
                                "scopes": r.get::<_, Vec<String>>("scopes"),
                                "canUse": owner_id == member.id || is_admin,
                                "canManage": can_manage,
                            });
                            if let Some(map) = obj.as_object_mut() {
                                if let Some(aid) = r.get::<_, Option<String>>("account_id") {
                                    map.insert("accountId".into(), json!(aid));
                                }
                                if let Some(email) = r.get::<_, Option<String>>("email") {
                                    map.insert("email".into(), json!(email));
                                }
                                if let Some(label) = r.get::<_, Option<String>>("label") {
                                    map.insert("label".into(), json!(label));
                                }
                            }
                            obj
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "accounts": accounts }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn begin_google_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let client_id = std::env::var("GOOGLE_CLIENT_ID").unwrap_or_default();
    if client_id.trim().is_empty() {
        return Err(ApiError::bad_request(
            "google-not-configured",
            "GOOGLE_CLIENT_ID is not configured",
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
                            "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&response_type=code&access_type=offline&state={}",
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

async fn disconnect_google_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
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
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let conns_t = qualified(&tx.schema, "tf_google_connections");
                    client
                        .execute(
                            &format!(
                                "UPDATE {conns_t} SET status = 'disconnected', credential = NULL, scopes = '{{}}', generation = generation + 1 WHERE membership_id = $1"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(json!({ "disconnected": true }))).into_response())
}

async fn delete_google_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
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
                    let conns_t = qualified(&tx.schema, "tf_google_connections");
                    let updated = client
                        .execute(
                            &format!(
                                "UPDATE {conns_t} SET status = 'disconnected', credential = NULL, scopes = '{{}}', generation = generation + 1 WHERE id = $1"
                            ),
                            &[&iid],
                        )
                        .await?;
                    if updated == 0 {
                        return Err(ApiError::not_found("not-found", format!("google account {iid} not found")));
                    }
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(json!({ "disconnected": true }))).into_response())
}

async fn get_google_account_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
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
                    let grants_t = qualified(&tx.schema, "tf_google_grants");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT grantee, membership_id, team_id, role, created_at FROM {grants_t} WHERE integration_id = $1 ORDER BY created_at ASC"
                            ),
                            &[&iid],
                        )
                        .await?;
                    let grants: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "grantee": r.get::<_, String>("grantee"),
                                "membershipId": r.get::<_, Option<Uuid>>("membership_id"),
                                "teamId": r.get::<_, Option<Uuid>>("team_id"),
                                "role": r.get::<_, String>("role"),
                                "createdAt": r.get::<_, DateTime<Utc>>("created_at").to_rfc3339(),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "integrationId": iid, "grants": grants }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_google_account_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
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
                        "integrationId": iid,
                        "grants": body.get("grants").cloned().unwrap_or_else(|| json!([])),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn google_files_list(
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
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "files": [], "nextPageToken": null }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn google_files_metadata(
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
                        "google-disconnected",
                        "Connect a Google Workspace account to read file metadata",
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn google_files_content(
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
                        "google-disconnected",
                        "Connect a Google Workspace account to read file content",
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn google_operations_catalog(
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
                    Ok::<_, ApiError>(json!({ "operations": [] }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn google_operations_read(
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
                        "google-disconnected",
                        "Connect a Google Workspace account to execute read operations",
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn list_google_proposals(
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
                    let proposals_t = qualified(&tx.schema, "tf_google_proposals");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, command_id, integration_id, account_id, operation FROM {proposals_t} WHERE membership_id = $1 ORDER BY id DESC LIMIT 100"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    let proposals: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "commandId": r.get::<_, Uuid>("command_id"),
                                "connectionId": r.get::<_, Uuid>("integration_id"),
                                "accountId": r.get::<_, String>("account_id"),
                                "operation": r.get::<_, Value>("operation"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "proposals": proposals }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn create_google_proposal(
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
                        "google-disconnected",
                        "Connect a Google Workspace account to create proposals",
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn get_google_proposal(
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
                    let proposals_t = qualified(&tx.schema, "tf_google_proposals");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, command_id, integration_id, account_id, operation FROM {proposals_t} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&pid, &member.id],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found("not-found", format!("google proposal {pid} not found")));
                    };
                    Ok::<_, ApiError>(json!({
                        "id": r.get::<_, Uuid>("id"),
                        "commandId": r.get::<_, Uuid>("command_id"),
                        "connectionId": r.get::<_, Uuid>("integration_id"),
                        "accountId": r.get::<_, String>("account_id"),
                        "operation": r.get::<_, Value>("operation"),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn decide_google_proposal(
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
                    let proposals_t = qualified(&tx.schema, "tf_google_proposals");
                    let decisions_t = qualified(&tx.schema, "tf_google_decisions");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT digest FROM {proposals_t} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&pid, &member.id],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found("not-found", format!("google proposal {pid} not found")));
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

async fn execute_google_proposal(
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
                    let receipts_t = qualified(&tx.schema, "tf_google_receipts");
                    let proposals_t = qualified(&tx.schema, "tf_google_proposals");
                    let exists = client
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {proposals_t} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&pid, &member.id],
                        )
                        .await?;
                    if exists.is_none() {
                        return Err(ApiError::not_found("not-found", format!("google proposal {pid} not found")));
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

async fn get_google_heartbeat(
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
                    let hb_t = qualified(&tx.schema, "tf_google_heartbeats");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, integration_id, account_id, revision, settings FROM {hb_t} WHERE membership_id = $1 ORDER BY revision DESC LIMIT 1"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    match row {
                        Some(r) => Ok::<_, ApiError>(json!({
                            "enabled": true,
                            "id": r.get::<_, Uuid>("id"),
                            "connectionId": r.get::<_, Uuid>("integration_id"),
                            "accountId": r.get::<_, String>("account_id"),
                            "revision": r.get::<_, i32>("revision"),
                            "settings": r.get::<_, Value>("settings"),
                        })),
                        None => Ok(json!({ "enabled": false, "settings": null })),
                    }
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn save_google_heartbeat(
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
                        "enabled": body.get("enabled").and_then(Value::as_bool).unwrap_or(false),
                        "settings": body.get("settings").cloned().unwrap_or(Value::Null),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_google_heartbeat_results(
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
                    let items_t = qualified(&tx.schema, "tf_google_heartbeat_items");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, heartbeat_id, message_id, revision FROM {items_t} WHERE membership_id = $1 ORDER BY id DESC LIMIT 100"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "heartbeatId": r.get::<_, Uuid>("heartbeat_id"),
                                "messageId": r.get::<_, String>("message_id"),
                                "revision": r.get::<_, i32>("revision"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "items": items }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn retry_google_heartbeat(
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
                    Ok::<_, ApiError>(json!({ "retried": true }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_file_google_copy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, file_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let fid = parse_uuid(&file_id, "fileId")?;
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
                    let files_t = qualified(&tx.schema, "tf_files");
                    let exists = client
                        .query_opt(
                            &format!("SELECT id, name FROM {files_t} WHERE id = $1 AND trashed_at IS NULL"),
                            &[&fid],
                        )
                        .await?;
                    let Some(r) = exists else {
                        return Err(ApiError::not_found("not-found", format!("file {fid} not found")));
                    };
                    Ok::<_, ApiError>(json!({
                        "fileId": r.get::<_, Uuid>("id"),
                        "name": r.get::<_, String>("name"),
                        "copied": false,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}
