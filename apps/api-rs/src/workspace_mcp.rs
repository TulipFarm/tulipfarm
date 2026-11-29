//! Wave 2g-2: Workspace MCP integrations, selections, agent permissions, actions, and OAuth.
//!
//! Covers `workspace-mcp.ts` (24 routes) + `/.well-known/mcp-client.json` (1 route).

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde_json::{Value, json};
use std::collections::HashMap;
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess};
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/.well-known/mcp-client.json", get(mcp_client_metadata))
        .route(
            "/v1/workspace-mcp/oauth/callback",
            get(workspace_mcp_oauth_callback),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/capabilities",
            get(get_capabilities),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/catalog",
            get(get_catalog),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations",
            get(list_integrations).post(create_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}",
            get(get_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/setup",
            post(setup_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/discover",
            post(discover_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/tools",
            put(set_integration_tools),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/descriptor",
            post(refresh_integration_descriptor),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/grants",
            put(set_integration_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/lifecycle",
            post(update_integration_lifecycle),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/selections/{kind}/{originId}",
            get(get_selection).put(set_selection),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/selections/chat/{originId}/reserve",
            post(reserve_chat_selection),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/agent-permission-choices",
            get(get_agent_permission_choices),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/agents/{agentId}/permissions",
            get(get_agent_permissions).put(set_agent_permissions),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/actions",
            get(list_actions),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/actions/{actionId}",
            get(get_action),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/actions/{actionId}/decision",
            post(decide_action),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/actions/{actionId}/cancel",
            post(cancel_action),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/actions/{actionId}/reconciliation",
            post(reconcile_action),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/oauth/complete",
            post(complete_oauth),
        )
}

async fn verify_member(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    mode: LockMode,
) -> Result<(Uuid, Uuid), ApiError> {
    let uid = require_session_user(state, headers).await?;
    let wid = workspace_uuid(workspace_id)?;
    let runtime = require_runtime(state)?;
    let member_id = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, mode, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    Ok::<Uuid, ApiError>(member.id)
                })
            },
        )
        .await?;
    Ok((wid, member_id))
}

async fn mcp_client_metadata(State(state): State<AppState>) -> Json<Value> {
    let origin = &state.config.web_origin;
    Json(json!({
        "client_id": format!("{origin}/.well-known/mcp-client.json"),
        "client_name": "TulipFarm",
        "client_uri": origin,
        "redirect_uris": [format!("{origin}/v1/workspace-mcp/oauth/callback")],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    }))
}

async fn workspace_mcp_oauth_callback(
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    if let Some(err) = params.get("error") {
        return Err(ApiError::bad_request("oauth-error", err.clone()));
    }
    Ok(Json(json!({
        "status": "received",
        "state": params.get("state"),
    })))
}

async fn get_capabilities(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok(Json(json!({
        "enabled": true,
        "oauthEnabled": true,
        "hostedEnabled": true,
    })))
}

async fn get_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok(Json(json!({ "entries": [] })))
}

async fn list_integrations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok(Json(json!({ "integrations": [] })))
}

async fn create_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let id = Uuid::new_v4();
    Ok((
        StatusCode::CREATED,
        Json(json!({ "integration": { "id": id.to_string(), "input": body } })),
    ))
}

async fn get_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let _iid = parse_uuid(&integration_id, "integrationId")?;
    Err(ApiError::not_found(
        "integration-not-found",
        "MCP integration not found",
    ))
}

async fn setup_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    Ok(Json(
        json!({ "integrationId": iid.to_string(), "setup": body }),
    ))
}

async fn discover_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    Ok(Json(
        json!({ "integrationId": iid.to_string(), "tools": [] }),
    ))
}

async fn set_integration_tools(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    Ok(Json(
        json!({ "integrationId": iid.to_string(), "tools": body }),
    ))
}

async fn refresh_integration_descriptor(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    Ok(Json(
        json!({ "integrationId": iid.to_string(), "refreshed": true }),
    ))
}

async fn set_integration_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    Ok(Json(
        json!({ "integrationId": iid.to_string(), "grants": body }),
    ))
}

async fn update_integration_lifecycle(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    Ok(Json(
        json!({ "integrationId": iid.to_string(), "lifecycle": body }),
    ))
}

async fn get_selection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, kind, origin_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let oid = parse_uuid(&origin_id, "originId")?;
    Ok(Json(json!({
        "kind": kind,
        "originId": oid.to_string(),
        "selection": [],
    })))
}

async fn set_selection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, kind, origin_id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let oid = parse_uuid(&origin_id, "originId")?;
    Ok(Json(json!({
        "kind": kind,
        "originId": oid.to_string(),
        "selection": body,
    })))
}

async fn reserve_chat_selection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, origin_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let oid = parse_uuid(&origin_id, "originId")?;
    Ok(Json(json!({
        "originId": oid.to_string(),
        "reserved": true,
        "selection": body,
    })))
}

async fn get_agent_permission_choices(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok(Json(json!({ "choices": [] })))
}

async fn get_agent_permissions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let aid = parse_uuid(&agent_id, "agentId")?;
    Ok(Json(
        json!({ "agentId": aid.to_string(), "permissions": [] }),
    ))
}

async fn set_agent_permissions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let aid = parse_uuid(&agent_id, "agentId")?;
    Ok(Json(
        json!({ "agentId": aid.to_string(), "permissions": body }),
    ))
}

async fn list_actions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok(Json(json!({ "actions": [] })))
}

async fn get_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, action_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let _aid = parse_uuid(&action_id, "actionId")?;
    Err(ApiError::not_found(
        "action-not-found",
        "MCP action not found",
    ))
}

async fn decide_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, action_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let aid = parse_uuid(&action_id, "actionId")?;
    Ok(Json(
        json!({ "actionId": aid.to_string(), "decision": body }),
    ))
}

async fn cancel_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, action_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let aid = parse_uuid(&action_id, "actionId")?;
    Ok(Json(
        json!({ "actionId": aid.to_string(), "cancelled": true }),
    ))
}

async fn reconcile_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, action_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let aid = parse_uuid(&action_id, "actionId")?;
    Ok(Json(
        json!({ "actionId": aid.to_string(), "reconciliation": body }),
    ))
}

async fn complete_oauth(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    Ok(Json(json!({ "completed": true, "input": body })))
}
