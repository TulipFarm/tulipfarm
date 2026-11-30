//! Shared route helpers and error mapping for `apps/api-rs` handlers.

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};
use axum::Json;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::json;
use std::sync::Arc;
use tulipfarm_access::AccessError;
use tulipfarm_object_storage::ObjectStorageError;
use tulipfarm_workspace_storage::{StorageError, WorkspaceRuntime};
use uuid::Uuid;

#[derive(Debug)]
pub enum ApiError {
    Auth(AuthRejection),
    BadRequest(&'static str, String),
    Unauthorized(&'static str, String),
    Forbidden(&'static str, String),
    NotFound(&'static str, String),
    Conflict(&'static str, String),
    ServiceUnavailable(&'static str, String),
    Internal(String),
}

impl ApiError {
    pub fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self::BadRequest(code, message.into())
    }
    pub fn unauthorized(code: &'static str, message: impl Into<String>) -> Self {
        Self::Unauthorized(code, message.into())
    }
    pub fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self::Forbidden(code, message.into())
    }
    pub fn not_found(code: &'static str, message: impl Into<String>) -> Self {
        Self::NotFound(code, message.into())
    }
    pub fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::Conflict(code, message.into())
    }
    pub fn service_unavailable(code: &'static str, message: impl Into<String>) -> Self {
        Self::ServiceUnavailable(code, message.into())
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self::Internal(message.into())
    }
}

impl From<AuthRejection> for ApiError {
    fn from(value: AuthRejection) -> Self {
        Self::Auth(value)
    }
}

impl From<AccessError> for ApiError {
    fn from(value: AccessError) -> Self {
        if value.is_denied() {
            Self::Forbidden("forbidden", value.to_string())
        } else {
            Self::Internal(value.to_string())
        }
    }
}

impl From<StorageError> for ApiError {
    fn from(value: StorageError) -> Self {
        match value {
            StorageError::Unavailable(_) => {
                Self::ServiceUnavailable("workspace-storage-unavailable", value.to_string())
            }
            StorageError::InvalidInput(_) | StorageError::InvalidTableName(_) => {
                Self::BadRequest("invalid-input", value.to_string())
            }
            other => Self::Internal(other.to_string()),
        }
    }
}

pub fn format_pg_error(err: &tokio_postgres::Error) -> String {
    if let Some(db) = err.as_db_error() {
        format!(
            "pg {} ({}): {}{}{}",
            db.code().code(),
            db.severity(),
            db.message(),
            db.detail()
                .map(|d| format!(" | detail: {d}"))
                .unwrap_or_default(),
            db.hint()
                .map(|h| format!(" | hint: {h}"))
                .unwrap_or_default(),
        )
    } else {
        err.to_string()
    }
}

impl From<tokio_postgres::Error> for ApiError {
    fn from(value: tokio_postgres::Error) -> Self {
        Self::Internal(format_pg_error(&value))
    }
}

impl From<deadpool_postgres::PoolError> for ApiError {
    fn from(value: deadpool_postgres::PoolError) -> Self {
        Self::ServiceUnavailable("database-unavailable", value.to_string())
    }
}

impl From<ObjectStorageError> for ApiError {
    fn from(value: ObjectStorageError) -> Self {
        Self::Internal(value.to_string())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut resp = match self {
            Self::Auth(r) => r.into_response(),
            Self::BadRequest(code, msg) => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": code, "message": msg })),
            )
                .into_response(),
            Self::Unauthorized(code, msg) => (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": code, "message": msg })),
            )
                .into_response(),
            Self::Forbidden(code, msg) => (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": code, "message": msg })),
            )
                .into_response(),
            Self::NotFound(code, msg) => (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": code, "message": msg })),
            )
                .into_response(),
            Self::Conflict(code, msg) => (
                StatusCode::CONFLICT,
                Json(json!({ "error": code, "message": msg })),
            )
                .into_response(),
            Self::ServiceUnavailable(code, msg) => {
                tracing::warn!(error_code = code, error = %msg, "service unavailable API error");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "error": code, "message": msg })),
                )
                    .into_response()
            }
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "internal API error");
                if let Some(t) = tulipfarm_telemetry::CloudTelemetry::global() {
                    t.record_error_log("tulipfarm_api::route_support", "internal API error", &msg);
                }
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "internal-error", "message": "Internal server error" })),
                )
                    .into_response()
            }
        };
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
        resp
    }
}

pub fn workspace_uuid(raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw)
        .map_err(|_| ApiError::bad_request("invalid-workspace-id", "Invalid workspaceId"))
}

pub fn parse_uuid(raw: &str, label: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw)
        .map_err(|_| ApiError::bad_request("invalid-id", format!("Invalid {label}")))
}

pub fn require_csrf(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok())
        && origin != state.config.web_origin
    {
        return Err(ApiError::forbidden(
            "untrusted-origin",
            "Untrusted Origin header",
        ));
    }
    Ok(())
}

pub async fn require_session_user(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<String, ApiError> {
    let user = extract_user(state, headers).await?;
    Ok(user.id)
}

pub fn require_runtime(state: &AppState) -> Result<Arc<WorkspaceRuntime>, ApiError> {
    state.workspace_runtime.clone().ok_or_else(|| {
        ApiError::service_unavailable(
            "workspace-runtime-unavailable",
            "Workspace runtime unavailable",
        )
    })
}
