//! Request authentication helpers wiring `tulipfarm-auth` and `tulipfarm-access`
//! into Axum handlers.

use crate::app::AppState;
use crate::security::{check_origin, is_transient_pg_error, temporarily_unavailable_response};
use axum::Json;
use axum::body::Body;
use axum::http::{HeaderMap, Method, Response, StatusCode};
use axum::response::IntoResponse;
use chrono::Utc;
use serde_json::json;
use tulipfarm_access::AccessError;
use tulipfarm_auth::{
    AuthError, AuthenticatedSession, TokenPrincipal, bearer_value, get_session_from_headers,
    looks_like_access_token, verify_access_token,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthRejection {
    SignInRequired,
    SessionChanged,
    InvalidAccessToken,
    ExternalAccessDisabled,
    UntrustedOrigin,
    TemporarilyUnavailable,
    InternalError,
}

impl IntoResponse for AuthRejection {
    fn into_response(self) -> Response<Body> {
        match self {
            Self::SignInRequired => (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "sign-in-required" })),
            )
                .into_response(),
            Self::SessionChanged => (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "session-changed" })),
            )
                .into_response(),
            Self::InvalidAccessToken => (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "invalid-access-token" })),
            )
                .into_response(),
            Self::ExternalAccessDisabled => (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "external-access-disabled" })),
            )
                .into_response(),
            Self::UntrustedOrigin => (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "untrusted-origin" })),
            )
                .into_response(),
            Self::TemporarilyUnavailable => temporarily_unavailable_response(),
            Self::InternalError => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "internal-error" })),
            )
                .into_response(),
        }
    }
}

#[derive(Debug, Clone)]
pub enum RequestPrincipal {
    Session(AuthenticatedSession),
    AccessToken(TokenPrincipal),
}

impl RequestPrincipal {
    pub fn user_id(&self) -> &str {
        match self {
            Self::Session(s) => &s.user.id,
            Self::AccessToken(t) => &t.user_id,
        }
    }
}

/// Authenticate a request via personal access token (`Authorization: Bearer tfp_...`)
/// or Better Auth session cookie, enforcing `Origin` checks on mutating browser requests.
pub async fn authenticate_request(
    state: &AppState,
    method: &Method,
    headers: &HeaderMap,
) -> Result<RequestPrincipal, AuthRejection> {
    let pool = state
        .pool
        .as_ref()
        .ok_or(AuthRejection::TemporarilyUnavailable)?;

    // 1. Personal access token (`Authorization: Bearer tfp_...`)
    let auth_header = headers.get("authorization").and_then(|v| v.to_str().ok());
    if let Some(token) = bearer_value(auth_header)
        && looks_like_access_token(token)
    {
        let client = pool
            .get()
            .await
            .map_err(|_| AuthRejection::TemporarilyUnavailable)?;
        return match verify_access_token(&**client, token, Utc::now()).await {
            Ok(principal) => Ok(RequestPrincipal::AccessToken(principal)),
            Err(AuthError::Database(err)) if is_transient_pg_error(&err) => {
                Err(AuthRejection::TemporarilyUnavailable)
            }
            Err(AuthError::ExternalAccessDisabled) => Err(AuthRejection::ExternalAccessDisabled),
            Err(_) => Err(AuthRejection::InvalidAccessToken),
        };
    }

    // 2. Better Auth session cookie + Origin CSRF guard on mutating methods
    if !check_origin(headers, method, &state.config.web_origin) {
        return Err(AuthRejection::UntrustedOrigin);
    }

    let cookie = headers.get("cookie").and_then(|v| v.to_str().ok());
    let expected = headers
        .get("x-tulipfarm-expected-session")
        .and_then(|v| v.to_str().ok());

    let client = pool
        .get()
        .await
        .map_err(|_| AuthRejection::TemporarilyUnavailable)?;

    match get_session_from_headers(
        &**client,
        cookie,
        expected,
        &state.config.better_auth_secret,
        Utc::now(),
    )
    .await
    {
        Ok(Some(session)) => Ok(RequestPrincipal::Session(session)),
        Ok(None) => Err(AuthRejection::SignInRequired),
        Err(AuthError::SessionChanged) => Err(AuthRejection::SessionChanged),
        Err(AuthError::Database(err)) if is_transient_pg_error(&err) => {
            Err(AuthRejection::TemporarilyUnavailable)
        }
        Err(_) => Err(AuthRejection::InternalError),
    }
}

/// Extract the authenticated session user from headers (session-only, no PATs).
/// Mutating governance routes enforce CSRF Origin checking via router middleware.
pub async fn extract_user(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<tulipfarm_auth::SessionUser, AuthRejection> {
    let session = authenticate_session(state, &Method::GET, headers, false).await?;
    Ok(session.user)
}
/// Read the Better Auth session cookie if present, returning `Ok(None)` when unauthenticated.
pub async fn try_session(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<AuthenticatedSession>, AuthRejection> {
    let Some(pool) = &state.pool else {
        return Ok(None);
    };
    let cookie = headers.get("cookie").and_then(|v| v.to_str().ok());
    let expected = headers
        .get("x-tulipfarm-expected-session")
        .and_then(|v| v.to_str().ok());
    let client = pool
        .get()
        .await
        .map_err(|_| AuthRejection::TemporarilyUnavailable)?;

    match get_session_from_headers(
        &**client,
        cookie,
        expected,
        &state.config.better_auth_secret,
        Utc::now(),
    )
    .await
    {
        Ok(session) => Ok(session),
        Err(AuthError::SessionChanged) => Err(AuthRejection::SessionChanged),
        Err(AuthError::Database(err)) if is_transient_pg_error(&err) => {
            Err(AuthRejection::TemporarilyUnavailable)
        }
        Err(_) => Err(AuthRejection::InternalError),
    }
}

/// Authenticate a browser session-cookie request (personal access tokens are not accepted).
pub async fn authenticate_session(
    state: &AppState,
    method: &Method,
    headers: &HeaderMap,
    enforce_origin: bool,
) -> Result<AuthenticatedSession, AuthRejection> {
    if enforce_origin && !check_origin(headers, method, &state.config.web_origin) {
        return Err(AuthRejection::UntrustedOrigin);
    }
    let pool = state
        .pool
        .as_ref()
        .ok_or(AuthRejection::TemporarilyUnavailable)?;
    let cookie = headers.get("cookie").and_then(|v| v.to_str().ok());
    let expected = headers
        .get("x-tulipfarm-expected-session")
        .and_then(|v| v.to_str().ok());
    let client = pool
        .get()
        .await
        .map_err(|_| AuthRejection::TemporarilyUnavailable)?;

    match get_session_from_headers(
        &**client,
        cookie,
        expected,
        &state.config.better_auth_secret,
        Utc::now(),
    )
    .await
    {
        Ok(Some(session)) => Ok(session),
        Ok(None) => Err(AuthRejection::SignInRequired),
        Err(AuthError::SessionChanged) => Err(AuthRejection::SessionChanged),
        Err(AuthError::Database(err)) if is_transient_pg_error(&err) => {
            Err(AuthRejection::TemporarilyUnavailable)
        }
        Err(_) => Err(AuthRejection::InternalError),
    }
}

/// Map `tulipfarm_access::AccessError` to the HTTP error response expected by clients.
pub fn map_access_error(err: AccessError) -> Response<Body> {
    match err {
        AccessError::McpEgressDenied => (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "mcp-egress-denied" })),
        )
            .into_response(),
        AccessError::SkillUnavailable => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "skill-unavailable" })),
        )
            .into_response(),
        AccessError::Database(pg_err) if is_transient_pg_error(&pg_err) => {
            temporarily_unavailable_response()
        }
        AccessError::Database(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response(),
        AccessError::Denied
        | AccessError::WorkspaceMembershipDenied { .. }
        | AccessError::SourceAuthorizationUnavailable
        | AccessError::PersonalMemoryDenied => {
            (StatusCode::NOT_FOUND, Json(json!({ "error": "not-found" }))).into_response()
        }
    }
}
