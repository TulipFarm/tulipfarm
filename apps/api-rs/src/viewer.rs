//! Account & viewer routes:
//! - `GET/HEAD/OPTIONS /v1/viewer`
//! - `POST /v1/user/visit`
//! - `GET /v1/account/sign-in-methods`
//! - `GET /v1/feature-flags`

use crate::app::AppState;
use crate::auth::{AuthRejection, authenticate_session, try_session};
use crate::workspaces::{get_last_workspace, get_workspace};
use axum::Json;
use axum::extract::{Query, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_CREDENTIALS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    CACHE_CONTROL, ORIGIN, VARY,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use tulipfarm_config::{FlagUserSubject, FlagWorkspaceSubject};
use uuid::Uuid;

pub async fn viewer_handler(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let web_origin = &state.config.web_origin;
    let website_origin = &state.config.website_origin;
    let req_origin = headers.get(ORIGIN).and_then(|v| v.to_str().ok());

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));

    if let Some(origin) = req_origin {
        if origin != web_origin && origin != website_origin {
            return (
                StatusCode::FORBIDDEN,
                resp_headers,
                Json(json!({ "error": "untrusted-origin" })),
            )
                .into_response();
        }
        if let Ok(val) = HeaderValue::from_str(origin) {
            resp_headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, val);
            resp_headers.insert(
                ACCESS_CONTROL_ALLOW_CREDENTIALS,
                HeaderValue::from_static("true"),
            );
            resp_headers.insert(
                ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, HEAD, OPTIONS"),
            );
            resp_headers.insert(VARY, HeaderValue::from_static("Origin"));
        }
    }

    if method == Method::OPTIONS {
        return (StatusCode::NO_CONTENT, resp_headers).into_response();
    }

    let session = match try_session(&state, &headers).await {
        Ok(s) => s,
        Err(err) => return (resp_headers, err.into_response()).into_response(),
    };

    let (user_json, workspace) = if let Some(s) = session {
        let user_val = json!({
            "name": s.user.name,
            "email": s.user.email,
            "image": s.user.image,
        });
        let ws = if let (Some(pool), Some(runtime), Ok(uid)) = (
            &state.pool,
            &state.workspace_runtime,
            Uuid::parse_str(&s.user.id),
        ) {
            get_last_workspace(pool, runtime, uid).await.ok().flatten()
        } else {
            None
        };
        (Some(user_val), ws)
    } else {
        (None, None)
    };

    let app_url = match &workspace {
        Some(ws) => format!(
            "{}/{}",
            web_origin.trim_end_matches('/'),
            utf8_percent_encode(ws.slug(), NON_ALPHANUMERIC)
        ),
        None => format!("{}/", web_origin.trim_end_matches('/')),
    };

    let last_workspace = workspace.as_ref().map(|ws| {
        json!({
            "id": ws.id(),
            "name": ws.name(),
        })
    });

    (
        StatusCode::OK,
        resp_headers,
        Json(json!({
            "authenticated": user_json.is_some(),
            "user": user_json,
            "lastWorkspace": last_workspace,
            "appUrl": app_url,
        })),
    )
        .into_response()
}

pub async fn user_visit_handler(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));

    let origin = headers.get(ORIGIN).and_then(|v| v.to_str().ok());
    if origin != Some(state.config.web_origin.as_str()) {
        return (
            StatusCode::FORBIDDEN,
            resp_headers,
            Json(json!({ "error": "untrusted-origin" })),
        )
            .into_response();
    }

    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return (resp_headers, err.into_response()).into_response(),
    };

    let Some(pool) = &state.pool else {
        return (
            resp_headers,
            AuthRejection::TemporarilyUnavailable.into_response(),
        )
            .into_response();
    };
    let Ok(client) = pool.get().await else {
        return (
            resp_headers,
            AuthRejection::TemporarilyUnavailable.into_response(),
        )
            .into_response();
    };

    let Ok(user_id) = Uuid::parse_str(&session.user.id) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            resp_headers,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response();
    };

    match client
        .query_one(
            "INSERT INTO app.user_visits (user_id, first_session_id) VALUES ($1, $2) \
             ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id \
             RETURNING COALESCE(first_session_id = $2, false) AS first_session",
            &[&user_id, &session.session.id],
        )
        .await
    {
        Ok(row) => {
            let first_session: bool = row.get("first_session");
            (
                StatusCode::OK,
                resp_headers,
                Json(json!({ "firstSession": first_session })),
            )
                .into_response()
        }
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            resp_headers,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response(),
    }
}

pub async fn account_sign_in_methods_handler(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if !query.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    }

    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };

    let mut methods: Vec<&'static str> = vec!["email-link"];

    if state.config.google_enabled {
        let Some(pool) = &state.pool else {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "account-details-unavailable" })),
            )
                .into_response();
        };
        let Ok(client) = pool.get().await else {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "account-details-unavailable" })),
            )
                .into_response();
        };
        let Ok(user_id) = Uuid::parse_str(&session.user.id) else {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "account-details-unavailable" })),
            )
                .into_response();
        };
        match client
            .query_opt(
                "SELECT 1 FROM app.accounts WHERE user_id = $1 AND provider_id = 'google' LIMIT 1",
                &[&user_id],
            )
            .await
        {
            Ok(Some(_)) => methods.push("google"),
            Ok(None) => {}
            Err(_) => {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "error": "account-details-unavailable" })),
                )
                    .into_response();
            }
        }
    }

    (StatusCode::OK, Json(json!({ "methods": methods }))).into_response()
}

#[derive(Debug, Deserialize)]
pub struct FeatureFlagsQuery {
    pub workspace: Option<String>,
}

pub async fn feature_flags_handler(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    Query(query): Query<FeatureFlagsQuery>,
) -> Response {
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));

    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return (resp_headers, err.into_response()).into_response(),
    };

    let workspace_slug = match query.workspace {
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() || trimmed.len() > 255 {
                return (
                    StatusCode::BAD_REQUEST,
                    resp_headers,
                    Json(json!({ "error": "invalid-request" })),
                )
                    .into_response();
            }
            Some(trimmed)
        }
        None => None,
    };

    let flag_user = FlagUserSubject {
        id: session.user.id.clone(),
        email: if session.user.email.is_empty() {
            None
        } else {
            Some(session.user.email.clone())
        },
    };

    let flag_workspace = if let (Some(slug), Some(pool), Some(runtime), Ok(uid)) = (
        workspace_slug.as_deref(),
        &state.pool,
        &state.workspace_runtime,
        Uuid::parse_str(&session.user.id),
    ) {
        get_workspace(pool, runtime, uid, slug)
            .await
            .ok()
            .flatten()
            .map(|ws| FlagWorkspaceSubject {
                id: ws.id().to_string(),
                name: Some(ws.name().to_string()),
                slug: Some(ws.slug().to_string()),
                created_at: Some(ws.created_at().to_string()),
            })
    } else {
        None
    };

    let snapshot = state
        .feature_flags
        .snapshot(Some(&flag_user), flag_workspace.as_ref())
        .await;

    (StatusCode::OK, resp_headers, Json(snapshot)).into_response()
}
