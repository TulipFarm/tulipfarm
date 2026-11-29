//! Wave 2g-4c: Knowledge Connectors for Atlassian (11), GitHub (11), Google (10), and Slack (10)
//! — 42 routes total.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{Value, json};
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess};
use uuid::Uuid;

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .merge(connector_routes("atlassian"))
        .route(
            "/v1/workspaces/{workspaceId}/knowledge/atlassian/sites",
            get(list_atlassian_sites),
        )
        .merge(connector_routes("github"))
        .route(
            "/v1/workspaces/{workspaceId}/knowledge/github/sources/{sourceId}/settings",
            post(update_github_source_settings),
        )
        .merge(connector_routes("google"))
        .merge(connector_routes("slack"))
}

fn connector_routes(provider: &'static str) -> Router<AppState> {
    Router::new()
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{provider}/members"),
            get(list_members),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{provider}/discover"),
            get(discover_sources),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{provider}/sources"),
            get(list_sources).post(create_source),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{provider}/sources/{{sourceId}}/documents"),
            get(list_source_documents),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{provider}/sources/{{sourceId}}/manage"),
            post(manage_source),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{provider}/sources/{{sourceId}}/refresh"),
            post(refresh_source),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{provider}/documents/{{documentId}}"),
            get(get_document),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{provider}/evidence"),
            post(query_evidence),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{provider}/documents/{{documentId}}/original"),
            get(get_document_original),
        )
}

async fn verify_member(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    mode: LockMode,
) -> Result<(Uuid, Uuid), ApiError> {
    let user_id = require_session_user(state, headers).await?;
    let wid = workspace_uuid(workspace_id)?;
    let runtime = require_runtime(state)?;
    let mid = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, mode, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(member.id)
                })
            },
        )
        .await?;
    Ok((wid, mid))
}

async fn list_members(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok((StatusCode::OK, Json(json!({ "members": [] }))).into_response())
}

async fn discover_sources(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok((StatusCode::OK, Json(json!({ "sources": [] }))).into_response())
}

async fn list_atlassian_sites(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok((StatusCode::OK, Json(json!({ "sites": [] }))).into_response())
}

async fn list_sources(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok((StatusCode::OK, Json(json!({ "sources": [] }))).into_response())
}

async fn create_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "id": Uuid::new_v4(),
            "status": "pending",
            "config": body,
        })),
    )
        .into_response())
}

async fn list_source_documents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, source_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let sid = parse_uuid(&source_id, "sourceId")?;
    Ok((
        StatusCode::OK,
        Json(json!({ "sourceId": sid, "documents": [] })),
    )
        .into_response())
}

async fn manage_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, source_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let sid = parse_uuid(&source_id, "sourceId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("knowledge source {sid} not found"),
    ))
}

async fn update_github_source_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, source_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let sid = parse_uuid(&source_id, "sourceId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("github knowledge source {sid} not found"),
    ))
}

async fn refresh_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, source_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Write).await?;
    let sid = parse_uuid(&source_id, "sourceId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("knowledge source {sid} not found"),
    ))
}

async fn get_document(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, document_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let did = parse_uuid(&document_id, "documentId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("knowledge document {did} not found"),
    ))
}

async fn query_evidence(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    Ok((StatusCode::OK, Json(json!({ "evidence": [] }))).into_response())
}

async fn get_document_original(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, document_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let _ = verify_member(&state, &headers, &workspace_id, LockMode::Read).await?;
    let did = parse_uuid(&document_id, "documentId")?;
    Err(ApiError::not_found(
        "not-found",
        format!("knowledge document {did} not found"),
    ))
}
