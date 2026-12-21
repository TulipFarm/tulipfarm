use super::workspaces::Collection;
use axum::{
    Json,
    extract::Request,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use serde_json::json;
use std::net::IpAddr;
use tulipfarm_workspaces::{ConversationRead, EntryError};
use uuid::Uuid;

pub(super) const DETAIL: &str = "/v1/workspaces/:workspaceId/conversations/:chatId";
pub(super) const PLANS: &str = "/v1/workspaces/:workspaceId/conversations/:chatId/plans";

pub(super) fn label(route: Option<super::ConversationRoute>) -> &'static str {
    use super::ConversationRoute::{Messages, Native};
    match route {
        Some(Native(ConversationRead::Detail)) => DETAIL,
        Some(Native(ConversationRead::Plans)) => PLANS,
        Some(Messages) => "/v1/workspaces/:workspaceId/conversations/:chatId/messages",
        None => "fallback",
    }
}

fn error_response(read: ConversationRead, error: EntryError) -> Response {
    let (status, message) = match error {
        EntryError::Disabled | EntryError::MembershipDenied => (StatusCode::NOT_FOUND, "not-found"),
        EntryError::NotFound if read == ConversationRead::Plans => {
            (StatusCode::NOT_FOUND, "plan-not-found")
        }
        EntryError::NotFound => (StatusCode::NOT_FOUND, "conversation-not-found"),
        EntryError::Invalid => (StatusCode::BAD_REQUEST, "invalid-request"),
        EntryError::Temporary => (StatusCode::SERVICE_UNAVAILABLE, "temporarily-unavailable"),
        EntryError::Updating => (StatusCode::SERVICE_UNAVAILABLE, "workspace-updating"),
        EntryError::Unavailable | EntryError::Internal if read == ConversationRead::Plans => (
            StatusCode::SERVICE_UNAVAILABLE,
            "plan-operation-unavailable",
        ),
        EntryError::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "conversations-unavailable"),
        EntryError::Internal => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "conversation-operation-failed",
        ),
    };
    let response = (status, Json(json!({"error":message})));
    match error {
        EntryError::Temporary => ([("retry-after", "1")], response).into_response(),
        EntryError::Updating => ([("retry-after", "5")], response).into_response(),
        _ => response.into_response(),
    }
}

fn route_uuid(raw: &str) -> Option<Uuid> {
    let parsed = Uuid::parse_str(raw).ok()?;
    (parsed.to_string().eq_ignore_ascii_case(raw)
        && (parsed.is_nil()
            || parsed.is_max()
            || (parsed.get_variant() == uuid::Variant::RFC4122
                && (1..=8).contains(&parsed.get_version_num()))))
    .then_some(parsed)
}

pub(super) async fn respond(
    collection: Option<&Collection>,
    request: Request,
    ip: IpAddr,
    read: ConversationRead,
) -> Response {
    let failure = |error| error_response(read, error);
    let Some(collection) = collection else {
        return failure(EntryError::Unavailable);
    };
    let (parts, _) = request.into_parts();
    let mut path = parts.uri.path().rsplit('/');
    if read == ConversationRead::Plans {
        path.next();
    }
    let (Some(chat), Some(workspace)) = (path.next(), path.nth(1)) else {
        return failure(EntryError::Invalid);
    };
    let Ok(workspace) = percent_decode_str(workspace).decode_utf8() else {
        return failure(EntryError::Invalid);
    };
    let user = match collection
        .admission
        .workspace_session(ip, &parts.method, &parts.headers, &workspace)
        .await
    {
        Ok(user) => user.to_string(),
        Err(denial) => return denial.into_response(),
    };
    let Some(workspace) = route_uuid(&workspace) else {
        return failure(EntryError::MembershipDenied);
    };
    let Some(chat) = percent_decode_str(chat)
        .decode_utf8()
        .ok()
        .and_then(|s| route_uuid(&s))
    else {
        return failure(
            collection
                .store
                .invalid_conversation_request(user, workspace)
                .await,
        );
    };
    match collection
        .store
        .read_conversation(&user, workspace, chat, read)
        .await
    {
        Ok(value) => Json(value).into_response(),
        Err(error) => failure(error),
    }
}
