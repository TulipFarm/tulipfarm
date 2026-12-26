use super::{conversations::route_uuid, workspaces::Collection};
use axum::{
    Json,
    extract::Request,
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use serde_json::json;
use std::net::IpAddr;
use tulipfarm_workspaces::EntryError;
use uuid::Uuid;

pub(super) const LABEL: &str = "/v1/workspaces/:workspaceId/bud";

fn workspace_segment(path: &str) -> Option<&str> {
    path.strip_prefix("/v1/workspaces/")?
        .strip_suffix("/bud")
        .filter(|workspace| !workspace.is_empty() && !workspace.contains('/'))
}

pub(super) fn matches(method: &Method, path: &str) -> bool {
    matches!(*method, Method::GET | Method::HEAD) && workspace_segment(path).is_some()
}

fn failure(error: EntryError) -> Response {
    let (status, message) = match error {
        EntryError::Disabled | EntryError::MembershipDenied => (StatusCode::NOT_FOUND, "not-found"),
        EntryError::NotFound => (StatusCode::NOT_FOUND, "bud-not-found"),
        EntryError::Invalid => (StatusCode::BAD_REQUEST, "invalid-request"),
        EntryError::Temporary => (StatusCode::SERVICE_UNAVAILABLE, "temporarily-unavailable"),
        EntryError::Updating => (StatusCode::SERVICE_UNAVAILABLE, "workspace-updating"),
        EntryError::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "bud-unavailable"),
        EntryError::Internal => (StatusCode::INTERNAL_SERVER_ERROR, "bud-operation-failed"),
    };
    let response = (status, Json(json!({"error":message})));
    match error {
        EntryError::Temporary => ([("retry-after", "1")], response).into_response(),
        EntryError::Updating => ([("retry-after", "5")], response).into_response(),
        _ => response.into_response(),
    }
}

fn suggest_names(collection: &Collection, workspace: Uuid, user: Uuid) {
    let temporal = collection.temporal.clone();
    let context = opentelemetry::Context::current();
    tokio::spawn(async move {
        if let Err(error) = temporal.suggest_names(workspace, user, &context).await {
            tracing::warn!(event = "bud.name_suggestions_not_started", %workspace, %error);
        }
    });
}

pub(super) async fn respond(
    collection: Option<&Collection>,
    request: Request,
    ip: IpAddr,
) -> Response {
    let Some(collection) = collection else {
        return failure(EntryError::Unavailable);
    };
    let (parts, _) = request.into_parts();
    let Some(workspace) = workspace_segment(parts.uri.path())
        .and_then(|segment| percent_decode_str(segment).decode_utf8().ok())
    else {
        return failure(EntryError::Invalid);
    };
    let user = match collection
        .admission
        .workspace_session(ip, &parts.method, &parts.headers, &workspace)
        .await
    {
        Ok(user) => user,
        Err(denial) => return denial.into_response(),
    };
    let Some(workspace) = route_uuid(&workspace) else {
        return failure(EntryError::MembershipDenied);
    };
    match collection.store.read_bud(user, workspace).await {
        Ok(Some(state)) => {
            if state.needs_name_ideas() {
                suggest_names(collection, workspace, user);
            }
            Json(state).into_response()
        }
        Ok(None) => Json(json!({"initialized":false})).into_response(),
        Err(error) => failure(error),
    }
}
