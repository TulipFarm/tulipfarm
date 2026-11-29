use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

const RESERVED_SLUGS: &[&str] = &[
    "admin",
    "api",
    "app",
    "auth",
    "billing",
    "docs",
    "health",
    "invite",
    "invitations",
    "login",
    "logout",
    "onboarding",
    "public",
    "settings",
    "signup",
    "static",
    "status",
    "support",
    "v1",
    "webhooks",
    "workspaces",
];

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/v1/onboarding/availability", post(check_availability))
        .route("/v1/onboarding/drafts", post(save_draft))
        .route("/v1/onboarding/resume", post(resume_draft))
        .route("/v1/onboarding/complete", post(complete_onboarding))
}

#[derive(Debug)]
enum OnboardingError {
    Auth(AuthRejection),
    BadRequest(&'static str),
    Forbidden(&'static str),
    NotFound(&'static str),
    Conflict(&'static str),
    Unavailable(&'static str),
}

impl From<AuthRejection> for OnboardingError {
    fn from(value: AuthRejection) -> Self {
        Self::Auth(value)
    }
}

impl IntoResponse for OnboardingError {
    fn into_response(self) -> Response {
        let mut resp = match self {
            Self::Auth(r) => r.into_response(),
            Self::BadRequest(msg) => {
                (StatusCode::BAD_REQUEST, Json(json!({ "error": msg }))).into_response()
            }
            Self::Forbidden(msg) => {
                (StatusCode::FORBIDDEN, Json(json!({ "error": msg }))).into_response()
            }
            Self::NotFound(msg) => {
                (StatusCode::NOT_FOUND, Json(json!({ "error": msg }))).into_response()
            }
            Self::Conflict(msg) => {
                (StatusCode::CONFLICT, Json(json!({ "error": msg }))).into_response()
            }
            Self::Unavailable(msg) => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": msg })),
            )
                .into_response(),
        };
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
        resp
    }
}

fn no_store_json(status: StatusCode, body: Value) -> Response {
    let mut resp = (status, Json(body)).into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    resp
}

fn valid_slug(slug: &str) -> bool {
    if slug.len() < 3 || slug.len() > 48 || RESERVED_SLUGS.contains(&slug) {
        return false;
    }
    let bytes = slug.as_bytes();
    if bytes[0] == b'-' || bytes[bytes.len() - 1] == b'-' {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn digest_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

#[derive(Deserialize)]
struct AvailabilityInput {
    slug: String,
}

async fn check_availability(
    State(state): State<AppState>,
    Json(input): Json<AvailabilityInput>,
) -> Result<Response, OnboardingError> {
    let slug = input.slug.trim().to_ascii_lowercase();
    if !valid_slug(&slug) {
        return Err(OnboardingError::BadRequest(
            "Enter a valid, unreserved workspace URL.",
        ));
    }
    let client = state
        .pool
        .as_ref()
        .ok_or(OnboardingError::Unavailable(
            "Workspace storage is unavailable.",
        ))?
        .get()
        .await
        .map_err(|_| OnboardingError::Unavailable("Workspace storage is unavailable."))?;
    let row = client
        .query_one(
            "SELECT EXISTS (SELECT 1 FROM app.workspaces WHERE slug = $1) AS taken",
            &[&slug],
        )
        .await
        .map_err(|_| OnboardingError::Unavailable("Workspace storage is unavailable."))?;
    let taken: bool = row.get(0);
    Ok(no_store_json(
        StatusCode::OK,
        json!({ "available": !taken }),
    ))
}

#[derive(Deserialize)]
struct SaveDraftInput {
    token: String,
    details: Value,
}

async fn save_draft(
    State(state): State<AppState>,
    Json(input): Json<SaveDraftInput>,
) -> Result<Response, OnboardingError> {
    if input.token.len() < 16 || input.token.len() > 256 || !input.details.is_object() {
        return Err(OnboardingError::BadRequest(
            "Enter valid workspace details and a secure draft token.",
        ));
    }
    let hash = digest_token(&input.token);
    let client = state
        .pool
        .as_ref()
        .ok_or(OnboardingError::Unavailable(
            "Workspace storage is unavailable.",
        ))?
        .get()
        .await
        .map_err(|_| OnboardingError::Unavailable("Workspace storage is unavailable."))?;
    if let Some(row) = client
        .query_opt(
            "INSERT INTO app.onboarding_drafts (token_hash, details) \
             VALUES ($1, $2) ON CONFLICT (token_hash) DO NOTHING \
             RETURNING id, details, expires_at",
            &[&hash, &input.details],
        )
        .await
        .map_err(|_| OnboardingError::Unavailable("Workspace storage is unavailable."))?
    {
        return Ok(no_store_json(
            StatusCode::OK,
            json!({
                "id": row.get::<_, Uuid>(0).to_string(),
                "details": row.get::<_, Value>(1),
                "expiresAt": row.get::<_, DateTime<Utc>>(2).to_rfc3339(),
            }),
        ));
    }

    let existing = client
        .query_opt(
            "SELECT id, details, expires_at FROM app.onboarding_drafts \
             WHERE token_hash = $1 AND claimed_by IS NULL AND expires_at > now()",
            &[&hash],
        )
        .await
        .map_err(|_| OnboardingError::Unavailable("Workspace storage is unavailable."))?
        .ok_or(OnboardingError::NotFound(
            "This onboarding draft has expired or is unavailable. Start again.",
        ))?;

    let saved_details: Value = existing.get(1);
    if saved_details != input.details {
        return Err(OnboardingError::Conflict(
            "These details changed. Save a new onboarding draft.",
        ));
    }
    Ok(no_store_json(
        StatusCode::OK,
        json!({
            "id": existing.get::<_, Uuid>(0).to_string(),
            "details": saved_details,
            "expiresAt": existing.get::<_, DateTime<Utc>>(2).to_rfc3339(),
        }),
    ))
}

#[derive(Deserialize)]
struct ResumeDraftInput {
    token: String,
}

async fn resume_draft(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<ResumeDraftInput>,
) -> Result<Response, OnboardingError> {
    let user = extract_user(&state, &headers).await?;
    let user_uuid =
        Uuid::parse_str(&user.id).map_err(|_| OnboardingError::BadRequest("Invalid user id."))?;
    let hash = digest_token(&input.token);
    let client = state
        .pool
        .as_ref()
        .ok_or(OnboardingError::Unavailable(
            "Workspace storage is unavailable.",
        ))?
        .get()
        .await
        .map_err(|_| OnboardingError::Unavailable("Workspace storage is unavailable."))?;
    let row = client
        .query_opt(
            "UPDATE app.onboarding_drafts SET claimed_by = $2 \
             WHERE token_hash = $1 AND (claimed_by IS NULL OR claimed_by = $2) AND expires_at > now() \
             RETURNING id, details, expires_at",
            &[&hash, &user_uuid],
        )
        .await
        .map_err(|_| OnboardingError::Unavailable("Workspace storage is unavailable."))?
        .ok_or(OnboardingError::NotFound(
            "This onboarding draft has expired or is unavailable. Start again.",
        ))?;

    Ok(no_store_json(
        StatusCode::OK,
        json!({
            "id": row.get::<_, Uuid>(0).to_string(),
            "details": row.get::<_, Value>(1),
            "expiresAt": row.get::<_, DateTime<Utc>>(2).to_rfc3339(),
        }),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompleteOnboardingInput {
    token: String,
    #[allow(dead_code)]
    challenge_token: Option<String>,
}

async fn complete_onboarding(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<CompleteOnboardingInput>,
) -> Result<Response, OnboardingError> {
    let user = extract_user(&state, &headers).await?;
    if user.name.trim().is_empty() {
        return Err(OnboardingError::Forbidden(
            "Complete your profile before creating a workspace.",
        ));
    }
    let user_uuid =
        Uuid::parse_str(&user.id).map_err(|_| OnboardingError::BadRequest("Invalid user id."))?;
    let hash = digest_token(&input.token);
    let client = state
        .pool
        .as_ref()
        .ok_or(OnboardingError::Unavailable(
            "Workspace storage is unavailable.",
        ))?
        .get()
        .await
        .map_err(|_| OnboardingError::Unavailable("Workspace storage is unavailable."))?;

    let draft_row = client
        .query_opt(
            "UPDATE app.onboarding_drafts SET claimed_by = $2 \
             WHERE token_hash = $1 AND (claimed_by IS NULL OR claimed_by = $2) AND expires_at > now() \
             RETURNING id, details",
            &[&hash, &user_uuid],
        )
        .await
        .map_err(|_| OnboardingError::Unavailable("Workspace storage is unavailable."))?
        .ok_or(OnboardingError::NotFound(
            "This onboarding draft has expired or is unavailable. Start again.",
        ))?;

    let details: Value = draft_row.get(1);
    let name = details
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or(OnboardingError::BadRequest("Invalid workspace name."))?;
    let slug = details
        .get("slug")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| valid_slug(s))
        .ok_or(OnboardingError::BadRequest("Invalid workspace slug."))?;

    let ws_id = Uuid::new_v4();
    let inserted = client
        .query_opt(
            "INSERT INTO app.workspaces (id, name, slug, created_by) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (slug) DO NOTHING \
             RETURNING id, name, slug, created_at",
            &[&ws_id, &name, &slug, &user_uuid],
        )
        .await
        .map_err(|_| OnboardingError::Unavailable("Workspace storage is unavailable."))?
        .ok_or(OnboardingError::Conflict(
            "This workspace URL is already taken.",
        ))?;

    let created_ws_id: Uuid = inserted.get(0);
    if let Some(profile) = details.get("profile") {
        let messages = details
            .get("messages")
            .cloned()
            .unwrap_or_else(|| json!([]));
        let _ = client
            .execute(
                "INSERT INTO app.onboarding_profiles (workspace_id, user_id, profile, messages) \
                 VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id) DO NOTHING",
                &[&created_ws_id, &user_uuid, profile, &messages],
            )
            .await;
    }

    Ok(no_store_json(
        StatusCode::ACCEPTED,
        json!({
            "id": created_ws_id.to_string(),
            "name": inserted.get::<_, String>(1),
            "slug": inserted.get::<_, String>(2),
            "status": "provisioning",
            "createdAt": inserted.get::<_, DateTime<Utc>>(3).to_rfc3339(),
        }),
    ))
}
