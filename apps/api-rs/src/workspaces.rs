//! Workspace lifecycle, discovery, setup status, and background provisioning dispatch.
//!
//! Parity with `apps/api/src/workspaces.ts`, `packages/workspaces/src/store.ts`,
//! and `packages/workspaces/src/contracts.ts`.

use crate::app::AppState;
use crate::auth::{AuthRejection, authenticate_session};
use crate::security::is_transient_pg_error;
use crate::turnstile::TurnstileError;
use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Utc};
use deadpool_postgres::Pool;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

const RESERVED_SLUGS: &[&str] = &[
    "login",
    "signup",
    "register",
    "logout",
    "forgot-password",
    "reset-password",
    "verify-email",
    "complete-profile",
    "invite",
    "auth",
    "callback",
    "create-workspace",
    "workspace-setups",
    "workspaces",
    "onboarding",
    "design-system",
    "account",
    "settings",
    "admin",
    "api",
    "assets",
    "help",
    "support",
    "billing",
    "privacy",
    "terms",
    "www",
];

static SLUG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9]+(?:-[a-z0-9]+)*$").expect("valid regex"));

static AVATAR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^data:image/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$").expect("valid regex")
});

static SOUL_COMMIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-f0-9]{40}$").expect("valid regex"));

pub fn workspace_slug_error(slug: &str) -> Option<&'static str> {
    if RESERVED_SLUGS.contains(&slug.to_ascii_lowercase().as_str()) {
        return Some("This URL is reserved by TulipFarm. Choose another one.");
    }
    if !(3..=48).contains(&slug.len()) {
        return Some("Use between 3 and 48 characters.");
    }
    if !SLUG_RE.is_match(slug) {
        return Some("Use lowercase letters, numbers, and single hyphens between words.");
    }
    None
}

pub fn is_valid_avatar_image(icon: &str) -> bool {
    icon.len() <= 45_000 && AVATAR_RE.is_match(icon)
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum WorkspaceView {
    Provisioning {
        id: Uuid,
        name: String,
        slug: String,
        icon: Option<String>,
        #[serde(rename = "createdAt")]
        created_at: String,
    },
    Ready {
        id: Uuid,
        name: String,
        slug: String,
        icon: Option<String>,
        #[serde(rename = "createdAt")]
        created_at: String,
        #[serde(rename = "soulCommit")]
        soul_commit: String,
    },
}

impl WorkspaceView {
    pub fn id(&self) -> Uuid {
        match self {
            Self::Provisioning { id, .. } | Self::Ready { id, .. } => *id,
        }
    }

    pub fn name(&self) -> &str {
        match self {
            Self::Provisioning { name, .. } | Self::Ready { name, .. } => name,
        }
    }

    pub fn slug(&self) -> &str {
        match self {
            Self::Provisioning { slug, .. } | Self::Ready { slug, .. } => slug,
        }
    }

    pub fn created_at(&self) -> &str {
        match self {
            Self::Provisioning { created_at, .. } | Self::Ready { created_at, .. } => created_at,
        }
    }

    pub fn is_ready(&self) -> bool {
        matches!(self, Self::Ready { .. })
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceSetupView {
    pub id: Uuid,
    pub stage: String,
    pub error: Option<String>,
}

struct WorkspaceRow {
    id: Uuid,
    name: String,
    slug: String,
    created_at: DateTime<Utc>,
    soul_commit: Option<String>,
    icon: Option<String>,
    creation_name: Option<String>,
}

impl WorkspaceRow {
    fn from_pg(row: &tokio_postgres::Row) -> Result<Self, String> {
        let icon: Option<String> = row.try_get("icon").unwrap_or(None);
        let creation_name: Option<String> = row.try_get("creation_name").unwrap_or(None);
        Ok(Self {
            id: row.try_get("id").map_err(|e| e.to_string())?,
            name: row.try_get("name").map_err(|e| e.to_string())?,
            slug: row.try_get("slug").map_err(|e| e.to_string())?,
            created_at: row.try_get("created_at").map_err(|e| e.to_string())?,
            soul_commit: row.try_get("soul_commit").map_err(|e| e.to_string())?,
            icon,
            creation_name,
        })
    }

    fn into_view(self) -> Result<WorkspaceView, String> {
        let created_at = self
            .created_at
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        if let Some(soul_commit) = self.soul_commit {
            if !SOUL_COMMIT_RE.is_match(&soul_commit) {
                return Err("invalid soul_commit format".to_string());
            }
            Ok(WorkspaceView::Ready {
                id: self.id,
                name: self.name,
                slug: self.slug,
                icon: self.icon,
                created_at,
                soul_commit,
            })
        } else {
            Ok(WorkspaceView::Provisioning {
                id: self.id,
                name: self.name,
                slug: self.slug,
                icon: self.icon,
                created_at,
            })
        }
    }
}

#[derive(Debug)]
pub enum WorkspaceStoreError {
    Conflict(String),
    NotFound(String),
    DiscoveryUnavailable(String),
    ChallengeFailed(String),
    Internal(String),
}

pub async fn is_member(
    runtime: &WorkspaceRuntime,
    workspace_id: Uuid,
    user_id: Uuid,
    locked: bool,
) -> Result<bool, String> {
    let ws = workspace_id.to_string();
    runtime
        .transaction(
            &ws,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |wtx| {
                Box::pin(async move {
                    if locked {
                        let lock_table = qualified(&wtx.schema, "tf_authorization_lock");
                        wtx.tx
                            .query(&format!("SELECT id FROM {lock_table} WHERE id = 1 FOR SHARE"), &[])
                            .await?;
                    }
                    let members_table = qualified(&wtx.schema, "tf_memberships");
                    let user_id_str = user_id.to_string();
                    let rows = wtx
                        .tx
                        .query(
                            &format!(
                                "SELECT id FROM {members_table} WHERE user_id = $1 AND removed_at IS NULL"
                            ),
                            &[&user_id_str],
                        )
                        .await?;
                    Ok(!rows.is_empty())
                })
            },
        )
        .await
        .map_err(|e| e.to_string())
}

pub async fn get_workspace(
    pool: &Pool,
    runtime: &WorkspaceRuntime,
    user_id: Uuid,
    slug: &str,
) -> Result<Option<WorkspaceView>, String> {
    let client = pool.get().await.map_err(|e| e.to_string())?;
    let row = client
        .query_opt(
            "SELECT w.* FROM app.workspaces w \
             JOIN app.workspace_storage s ON s.workspace_id = w.id \
             WHERE w.slug = $1 AND s.stage = 'ready'",
            &[&slug],
        )
        .await
        .map_err(|e| e.to_string())?;
    let Some(row) = row else {
        return Ok(None);
    };
    let parsed = WorkspaceRow::from_pg(&row)?;
    if is_member(runtime, parsed.id, user_id, true).await? {
        Ok(Some(parsed.into_view()?))
    } else {
        Ok(None)
    }
}

pub async fn get_last_workspace(
    pool: &Pool,
    runtime: &WorkspaceRuntime,
    user_id: Uuid,
) -> Result<Option<WorkspaceView>, String> {
    let client = pool.get().await.map_err(|e| e.to_string())?;
    let row = client
        .query_opt(
            "SELECT w.* FROM app.users u \
             JOIN app.workspaces w ON w.id = u.last_workspace_id \
             JOIN app.workspace_storage s ON s.workspace_id = w.id \
             WHERE u.id = $1 AND s.stage = 'ready'",
            &[&user_id],
        )
        .await
        .map_err(|e| e.to_string())?;
    let Some(row) = row else {
        return Ok(None);
    };
    let parsed = WorkspaceRow::from_pg(&row)?;
    if is_member(runtime, parsed.id, user_id, true).await? {
        Ok(Some(parsed.into_view()?))
    } else {
        Ok(None)
    }
}

pub async fn list_workspaces(
    pool: &Pool,
    runtime: &WorkspaceRuntime,
    user_id: Uuid,
) -> Result<Vec<WorkspaceView>, WorkspaceStoreError> {
    const PAGE_SIZE: i64 = 100;
    const MAX_CANDIDATES: usize = 1000;
    let deadline = Instant::now() + Duration::from_secs(30);

    let mut client = pool.get().await.map_err(|_| {
        WorkspaceStoreError::DiscoveryUnavailable(
            "Workspace discovery is incomplete. Retry.".into(),
        )
    })?;

    let mut candidates: Vec<WorkspaceRow> = Vec::new();
    let tx = client
        .build_transaction()
        .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
        .read_only(true)
        .start()
        .await
        .map_err(|_| {
            WorkspaceStoreError::DiscoveryUnavailable(
                "Workspace discovery is incomplete. Retry.".into(),
            )
        })?;

    tx.batch_execute(
        "SET LOCAL statement_timeout = '5s'; SET LOCAL idle_in_transaction_session_timeout = '60s'",
    )
    .await
    .map_err(|_| {
        WorkspaceStoreError::DiscoveryUnavailable(
            "Workspace discovery is incomplete. Retry.".into(),
        )
    })?;

    let mut cursor_name: Option<String> = None;
    let mut cursor_id: Option<Uuid> = None;

    loop {
        if Instant::now() >= deadline {
            return Err(WorkspaceStoreError::DiscoveryUnavailable(
                "Workspace discovery exceeded its time budget. Retry.".into(),
            ));
        }
        let limit = PAGE_SIZE.min((MAX_CANDIDATES - candidates.len() + 1) as i64);
        let rows = tx
            .query(
                "SELECT w.* FROM app.workspaces w \
                 JOIN app.workspace_storage s ON s.workspace_id = w.id \
                 WHERE s.stage = 'ready' AND ($1::text IS NULL OR (w.name, w.id) > ($1, $2::uuid)) \
                 ORDER BY w.name, w.id LIMIT $3",
                &[&cursor_name, &cursor_id, &limit],
            )
            .await
            .map_err(|_| {
                WorkspaceStoreError::DiscoveryUnavailable(
                    "Workspace discovery is incomplete. Retry.".into(),
                )
            })?;

        let page_len = rows.len();
        for row in &rows {
            candidates.push(WorkspaceRow::from_pg(row).map_err(|_| {
                WorkspaceStoreError::DiscoveryUnavailable(
                    "Workspace discovery is incomplete. Retry.".into(),
                )
            })?);
        }
        if candidates.len() > MAX_CANDIDATES {
            return Err(WorkspaceStoreError::DiscoveryUnavailable(
                "Workspace discovery exceeds its 1000-candidate safety limit".into(),
            ));
        }
        if (page_len as i64) < PAGE_SIZE {
            break;
        }
        if let Some(last) = candidates.last() {
            cursor_name = Some(last.name.clone());
            cursor_id = Some(last.id);
        }
    }

    tx.commit().await.map_err(|_| {
        WorkspaceStoreError::DiscoveryUnavailable(
            "Workspace discovery is incomplete. Retry.".into(),
        )
    })?;

    let mut visible = Vec::new();
    for chunk in candidates.chunks(4) {
        if Instant::now() >= deadline {
            return Err(WorkspaceStoreError::DiscoveryUnavailable(
                "Workspace discovery exceeded its time budget. Retry.".into(),
            ));
        }
        let futs = chunk.iter().map(|row| async move {
            let member = is_member(runtime, row.id, user_id, false).await?;
            Ok::<bool, String>(member)
        });
        let results = futures_util::future::join_all(futs).await;
        for (res, row) in results.into_iter().zip(chunk.iter()) {
            let member = res.map_err(|_| {
                WorkspaceStoreError::DiscoveryUnavailable(
                    "Workspace discovery is incomplete. Retry.".into(),
                )
            })?;
            if member {
                let view = WorkspaceRow {
                    id: row.id,
                    name: row.name.clone(),
                    slug: row.slug.clone(),
                    created_at: row.created_at,
                    soul_commit: row.soul_commit.clone(),
                    icon: row.icon.clone(),
                    creation_name: row.creation_name.clone(),
                }
                .into_view()
                .map_err(|_| {
                    WorkspaceStoreError::DiscoveryUnavailable(
                        "Workspace discovery is incomplete. Retry.".into(),
                    )
                })?;
                visible.push(view);
            }
        }
    }

    if Instant::now() >= deadline {
        return Err(WorkspaceStoreError::DiscoveryUnavailable(
            "Workspace discovery exceeded its time budget. Retry.".into(),
        ));
    }

    Ok(visible)
}

pub async fn pending_workspace_ids(pool: &Pool) -> Result<Vec<Uuid>, String> {
    let client = pool.get().await.map_err(|e| e.to_string())?;
    let rows = client
        .query(
            "SELECT w.id FROM app.workspaces w \
             JOIN app.workspace_storage s ON s.workspace_id = w.id \
             WHERE s.stage IN ('reserved', 'database') \
             ORDER BY s.updated_at, w.id LIMIT 100",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows.into_iter().map(|r| r.get("id")).collect())
}

/// Spawns the 5-second background workspace provisioning dispatcher matching `apps/api/src/workspaces.ts`.
pub fn spawn_provisioning_dispatcher(state: AppState) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let (Some(pool), Some(_runtime)) = (&state.pool, &state.workspace_runtime) else {
                continue;
            };
            match pending_workspace_ids(pool).await {
                Ok(ids) => {
                    for id in ids {
                        if let Err(err) =
                            state.temporal.dispatch_workspace_init(id.to_string()).await
                        {
                            tracing::error!(workspace_id = %id, error = %err, "Workspace setup queued for dispatch retry");
                        }
                    }
                }
                Err(err) => {
                    tracing::error!(error = %err, "dispatch_failed");
                }
            }
        }
    })
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateWorkspaceRequest {
    #[serde(rename = "requestId")]
    pub request_id: Uuid,
    pub name: String,
    pub slug: String,
    #[serde(rename = "challengeToken")]
    pub challenge_token: Option<String>,
    pub icon: Option<String>,
}

fn require_workspace_storage(
    state: &AppState,
) -> Result<(&Pool, &Arc<WorkspaceRuntime>), Box<Response>> {
    match (&state.pool, &state.workspace_runtime) {
        (Some(pool), Some(runtime)) => Ok((pool, runtime)),
        _ => Err(Box::new(
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "Workspace storage is unavailable" })),
            )
                .into_response(),
        )),
    }
}

pub async fn create_workspace_handler(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    body: Result<Json<CreateWorkspaceRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let (pool, runtime) = match require_workspace_storage(&state) {
        Ok(pair) => pair,
        Err(resp) => return *resp,
    };

    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(AuthRejection::SignInRequired) => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Sign in to create a workspace" })),
            )
                .into_response();
        }
        Err(err) => return err.into_response(),
    };

    let Ok(Json(input)) = body else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Enter a workspace name and a valid, unreserved URL" })),
        )
            .into_response();
    };

    let trimmed_name = input.name.trim().to_string();
    if trimmed_name.is_empty()
        || trimmed_name.len() > 80
        || workspace_slug_error(&input.slug).is_some()
        || input
            .challenge_token
            .as_deref()
            .is_some_and(|t| t.len() > 2048)
        || input
            .icon
            .as_deref()
            .is_some_and(|i| !is_valid_avatar_image(i))
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Enter a workspace name and a valid, unreserved URL" })),
        )
            .into_response();
    }

    let Ok(user_id) = Uuid::parse_str(&session.user.id) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response();
    };

    let result = reserve_and_create(
        &state,
        pool,
        runtime,
        user_id,
        input.request_id,
        &trimmed_name,
        &input.slug,
        input.icon.as_deref(),
        input.challenge_token.as_deref(),
    )
    .await;

    match result {
        Ok(ws) => {
            if !ws.is_ready()
                && let Err(err) = state
                    .temporal
                    .dispatch_workspace_init(ws.id().to_string())
                    .await
            {
                tracing::error!(workspace_id = %ws.id(), error = %err, "dispatch_failed");
            }
            let status = if ws.is_ready() {
                StatusCode::OK
            } else {
                StatusCode::ACCEPTED
            };
            (status, Json(ws)).into_response()
        }
        Err(WorkspaceStoreError::ChallengeFailed(msg)) => {
            (StatusCode::FORBIDDEN, Json(json!({ "error": msg }))).into_response()
        }
        Err(WorkspaceStoreError::NotFound(msg)) => {
            (StatusCode::NOT_FOUND, Json(json!({ "error": msg }))).into_response()
        }
        Err(WorkspaceStoreError::Conflict(msg)) => {
            (StatusCode::CONFLICT, Json(json!({ "error": msg }))).into_response()
        }
        Err(WorkspaceStoreError::DiscoveryUnavailable(msg)) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": msg })),
        )
            .into_response(),
        Err(WorkspaceStoreError::Internal(_)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response(),
    }
}

#[allow(clippy::too_many_arguments)]
async fn reserve_and_create(
    state: &AppState,
    pool: &Pool,
    runtime: &WorkspaceRuntime,
    user_id: Uuid,
    request_id: Uuid,
    name: &str,
    slug: &str,
    icon: Option<&str>,
    challenge_token: Option<&str>,
) -> Result<WorkspaceView, WorkspaceStoreError> {
    let mut client = pool
        .get()
        .await
        .map_err(|e| WorkspaceStoreError::Internal(e.to_string()))?;
    let tx = client
        .transaction()
        .await
        .map_err(|e| WorkspaceStoreError::Internal(e.to_string()))?;

    let lock_key = format!("workspace-create:{user_id}:{request_id}");
    tx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[&lock_key],
    )
    .await
    .map_err(|e| WorkspaceStoreError::Internal(e.to_string()))?;

    let existing = tx
        .query_opt(
            "SELECT id FROM app.workspaces WHERE created_by = $1 AND request_id = $2",
            &[&user_id, &request_id],
        )
        .await
        .map_err(|e| WorkspaceStoreError::Internal(e.to_string()))?;

    if existing.is_none() {
        state
            .turnstile
            .verify(challenge_token, "create_workspace")
            .await
            .map_err(|err| match err {
                TurnstileError::ChallengeFailed => {
                    WorkspaceStoreError::ChallengeFailed(err.to_string())
                }
                TurnstileError::InvalidConfig(m) => WorkspaceStoreError::Internal(m),
            })?;
    }

    let inserted_row = tx
        .query_opt(
            "INSERT INTO app.workspaces (request_id, created_by, name, slug, icon) \
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING *",
            &[&request_id, &user_id, &name, &slug, &icon],
        )
        .await
        .map_err(|e| {
            if e.as_db_error()
                .is_some_and(|db| db.code().code() == "23505")
            {
                WorkspaceStoreError::Conflict("This workspace URL is already taken.".into())
            } else {
                WorkspaceStoreError::Internal(e.to_string())
            }
        })?;

    let inserted = inserted_row.is_some();
    let row = match inserted_row {
        Some(r) => r,
        None => tx
            .query_opt(
                "SELECT * FROM app.workspaces WHERE created_by = $1 AND request_id = $2",
                &[&user_id, &request_id],
            )
            .await
            .map_err(|e| WorkspaceStoreError::Internal(e.to_string()))?
            .ok_or_else(|| {
                WorkspaceStoreError::Conflict("This workspace URL is already taken.".into())
            })?,
    };

    let parsed = WorkspaceRow::from_pg(&row).map_err(WorkspaceStoreError::Internal)?;

    if !inserted {
        let storage = tx
            .query_opt(
                "SELECT stage FROM app.workspace_storage WHERE workspace_id = $1",
                &[&parsed.id],
            )
            .await
            .map_err(|e| WorkspaceStoreError::Internal(e.to_string()))?;
        let stage: Option<String> = storage.map(|r| r.get("stage"));
        if stage.is_none() || stage.as_deref() == Some("unavailable") {
            return Err(WorkspaceStoreError::NotFound("Workspace not found".into()));
        }
    }

    let expected_name = parsed.creation_name.as_deref().unwrap_or(&parsed.name);
    if expected_name != name || parsed.slug != slug {
        return Err(WorkspaceStoreError::Conflict(
            "This creation request was already used. Reload and try again.".into(),
        ));
    }

    if inserted {
        tx.execute(
            "INSERT INTO app.workspace_storage (workspace_id) VALUES ($1)",
            &[&parsed.id],
        )
        .await
        .map_err(|e| WorkspaceStoreError::Internal(e.to_string()))?;
    }

    let view = parsed.into_view().map_err(WorkspaceStoreError::Internal)?;
    tx.commit()
        .await
        .map_err(|e| WorkspaceStoreError::Internal(e.to_string()))?;

    if !inserted
        && view.is_ready()
        && !is_member(runtime, view.id(), user_id, true)
            .await
            .map_err(WorkspaceStoreError::Internal)?
    {
        return Err(WorkspaceStoreError::NotFound("Workspace not found".into()));
    }

    Ok(view)
}

pub async fn list_workspaces_handler(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let (pool, runtime) = match require_workspace_storage(&state) {
        Ok(pair) => pair,
        Err(resp) => return *resp,
    };

    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(AuthRejection::SignInRequired) => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Sign in to list workspaces" })),
            )
                .into_response();
        }
        Err(err) => return err.into_response(),
    };

    let Ok(user_id) = Uuid::parse_str(&session.user.id) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response();
    };

    match list_workspaces(pool, runtime, user_id).await {
        Ok(list) => (StatusCode::OK, Json(list)).into_response(),
        Err(WorkspaceStoreError::DiscoveryUnavailable(msg)) => {
            tracing::error!(error = %msg, "Workspace list unavailable");
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": msg })),
            )
                .into_response()
        }
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response(),
    }
}

pub async fn get_workspace_setup_handler(
    State(state): State<AppState>,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let (pool, _) = match require_workspace_storage(&state) {
        Ok(pair) => pair,
        Err(resp) => return *resp,
    };

    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(AuthRejection::SignInRequired) => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Sign in to check workspace setup" })),
            )
                .into_response();
        }
        Err(err) => return err.into_response(),
    };

    let Ok(workspace_id) = Uuid::parse_str(&id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };
    let Ok(user_id) = Uuid::parse_str(&session.user.id) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response();
    };

    let Ok(client) = pool.get().await else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "Workspace storage is unavailable" })),
        )
            .into_response();
    };

    match client
        .query_opt(
            "SELECT w.id, s.stage, s.error_code FROM app.workspaces w \
             JOIN app.workspace_storage s ON s.workspace_id = w.id \
             WHERE w.id = $1 AND w.created_by = $2",
            &[&workspace_id, &user_id],
        )
        .await
    {
        Ok(Some(row)) => (
            StatusCode::OK,
            Json(WorkspaceSetupView {
                id: row.get("id"),
                stage: row.get("stage"),
                error: row.get("error_code"),
            }),
        )
            .into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Workspace setup not found" })),
        )
            .into_response(),
        Err(err) if is_transient_pg_error(&err) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "Workspace storage is unavailable" })),
        )
            .into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response(),
    }
}

pub async fn remember_last_workspace_handler(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let (pool, runtime) = match require_workspace_storage(&state) {
        Ok(pair) => pair,
        Err(resp) => return *resp,
    };

    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(AuthRejection::SignInRequired) => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Sign in to remember a workspace" })),
            )
                .into_response();
        }
        Err(err) => return err.into_response(),
    };

    let Ok(user_id) = Uuid::parse_str(&session.user.id) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response();
    };

    let ws = match get_workspace(pool, runtime, user_id, &slug).await {
        Ok(Some(w)) => w,
        Ok(None) => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "Workspace not found" })),
            )
                .into_response();
        }
        Err(_) => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "Workspace storage is unavailable. Retry." })),
            )
                .into_response();
        }
    };

    let Ok(client) = pool.get().await else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "Workspace storage is unavailable. Retry." })),
        )
            .into_response();
    };

    match client
        .execute(
            "UPDATE app.users SET last_workspace_id = $2 WHERE id = $1",
            &[&user_id, &ws.id()],
        )
        .await
    {
        Ok(_) => StatusCode::NO_CONTENT.into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response(),
    }
}

pub async fn get_workspace_handler(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let (pool, runtime) = match require_workspace_storage(&state) {
        Ok(pair) => pair,
        Err(resp) => return *resp,
    };

    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(AuthRejection::SignInRequired) => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Sign in to open a workspace" })),
            )
                .into_response();
        }
        Err(err) => return err.into_response(),
    };

    let Ok(user_id) = Uuid::parse_str(&session.user.id) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response();
    };

    match get_workspace(pool, runtime, user_id, &slug).await {
        Ok(Some(ws)) => (StatusCode::OK, Json(ws)).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Workspace not found" })),
        )
            .into_response(),
        Err(err) => {
            tracing::error!(error = %err, "Workspace open unavailable");
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "Workspace storage is unavailable. Retry." })),
            )
                .into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_workspace_slugs_with_reserved_list() {
        assert!(workspace_slug_error("acme-corp").is_none());
        assert!(workspace_slug_error("abc").is_none());
        assert!(workspace_slug_error("login").is_some());
        assert!(workspace_slug_error("LOGIN").is_some());
        assert!(workspace_slug_error("api").is_some());
        assert!(workspace_slug_error("ab").is_some());
        assert!(workspace_slug_error("Acme").is_some());
        assert!(workspace_slug_error("a--b").is_some());
        assert!(workspace_slug_error("-abc").is_some());
    }

    #[test]
    fn validates_avatar_data_urls() {
        assert!(is_valid_avatar_image(
            "data:image/webp;base64,UklGRh4AAABXRUJQ"
        ));
        assert!(is_valid_avatar_image("data:image/png;base64,iVBORw0KGgo="));
        assert!(!is_valid_avatar_image("data:image/svg+xml;base64,PHN2Zz4="));
        assert!(!is_valid_avatar_image("https://example.com/a.png"));
    }
}
