//! External access toggle and personal access token management routes.
//!
//! Parity with `apps/api/src/access-tokens.ts` and `apps/api/src/access-token-routes.ts`.

use crate::app::AppState;
use crate::auth::{AuthRejection, authenticate_session};
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeSet;
use tulipfarm_access::{AccessError, WorkspaceRole, current_member, resolve_human};
use tulipfarm_auth::{AccessTokenScope, mint_access_token};
use tulipfarm_config::FlagWorkspaceSubject;
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess};
use uuid::Uuid;

#[derive(Debug, Serialize)]
pub struct ExternalAccessSettings {
    pub available: bool,
    pub enabled: bool,
    pub admin: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessTokenView {
    pub id: Uuid,
    pub name: String,
    pub owner_user_id: String,
    pub owner_name: Option<String>,
    pub scopes: Vec<AccessTokenScope>,
    pub table_ids: Option<Vec<Uuid>>,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub last_used_at: Option<String>,
    pub revoked_at: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetExternalAccessBody {
    pub enabled: bool,
}

#[derive(Debug, Deserialize)]
pub struct ListTokensQuery {
    pub scope: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub enum TokenExpiry {
    #[serde(rename = "30d")]
    Days30,
    #[serde(rename = "90d")]
    Days90,
    #[serde(rename = "365d")]
    Days365,
    #[serde(rename = "never")]
    Never,
}

impl TokenExpiry {
    fn days(self) -> Option<i64> {
        match self {
            Self::Days30 => Some(30),
            Self::Days90 => Some(90),
            Self::Days365 => Some(365),
            Self::Never => None,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CreateAccessTokenBody {
    pub name: String,
    pub scopes: Vec<AccessTokenScope>,
    #[serde(default)]
    pub table_ids: Option<Vec<Uuid>>,
    pub expiry: TokenExpiry,
}

fn format_ts(ts: DateTime<Utc>) -> String {
    ts.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn row_to_view(row: &tokio_postgres::Row) -> Result<AccessTokenView, String> {
    let raw_scopes: Vec<String> = row.try_get("scopes").map_err(|e| e.to_string())?;
    let mut scopes = Vec::with_capacity(raw_scopes.len());
    for s in raw_scopes {
        scopes.push(AccessTokenScope::parse(&s).ok_or_else(|| format!("unknown scope: {s}"))?);
    }
    let created_at: DateTime<Utc> = row.try_get("created_at").map_err(|e| e.to_string())?;
    let expires_at: Option<DateTime<Utc>> = row.try_get("expires_at").map_err(|e| e.to_string())?;
    let last_used_at: Option<DateTime<Utc>> =
        row.try_get("last_used_at").map_err(|e| e.to_string())?;
    let revoked_at: Option<DateTime<Utc>> = row.try_get("revoked_at").map_err(|e| e.to_string())?;
    let user_id: Uuid = row.try_get("user_id").map_err(|e| e.to_string())?;

    Ok(AccessTokenView {
        id: row.try_get("id").map_err(|e| e.to_string())?,
        name: row.try_get("name").map_err(|e| e.to_string())?,
        owner_user_id: user_id.to_string(),
        owner_name: row.try_get("owner_name").map_err(|e| e.to_string())?,
        scopes,
        table_ids: row.try_get("table_ids").map_err(|e| e.to_string())?,
        created_at: format_ts(created_at),
        expires_at: expires_at.map(format_ts),
        last_used_at: last_used_at.map(format_ts),
        revoked_at: revoked_at.map(format_ts),
    })
}

enum MembershipLookupError {
    NotFound,
    Unavailable,
}

async fn resolve_member_role(
    state: &AppState,
    workspace_id: Uuid,
    user_id: Uuid,
) -> Result<WorkspaceRole, MembershipLookupError> {
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(MembershipLookupError::Unavailable)?;
    let ws = workspace_id.to_string();
    let uid_str = user_id.to_string();
    let res: Result<Result<WorkspaceRole, AccessError>, StorageError> = runtime
        .transaction(
            &ws,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |wtx| {
                Box::pin(async move {
                    let schema = wtx.schema.clone();
                    let actor = match resolve_human(&*wtx.tx, &schema, &uid_str).await {
                        Ok(a) => a,
                        Err(e) => return Ok(Err(e)),
                    };
                    let member = match current_member(&*wtx.tx, &schema, &actor).await {
                        Ok(m) => m,
                        Err(e) => return Ok(Err(e)),
                    };
                    Ok(Ok(member.role))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(role)) => Ok(role),
        Ok(Err(AccessError::Denied | AccessError::WorkspaceMembershipDenied { .. })) => {
            Err(MembershipLookupError::NotFound)
        }
        Err(StorageError::Unavailable(_)) => Err(MembershipLookupError::NotFound),
        _ => Err(MembershipLookupError::Unavailable),
    }
}

async fn external_access_flag(state: &AppState, workspace_id: Uuid) -> bool {
    let ws = FlagWorkspaceSubject {
        id: workspace_id.to_string(),
        name: None,
        slug: None,
        created_at: None,
    };
    state
        .feature_flags
        .is_enabled("external-access", None, Some(&ws))
        .await
}

async fn external_access_db_enabled(
    state: &AppState,
    workspace_id: Uuid,
) -> Result<bool, Box<Response>> {
    let Some(pool) = &state.pool else {
        return Err(Box::new(
            AuthRejection::TemporarilyUnavailable.into_response(),
        ));
    };
    let Ok(client) = pool.get().await else {
        return Err(Box::new(
            AuthRejection::TemporarilyUnavailable.into_response(),
        ));
    };
    match client
        .query_opt(
            "SELECT enabled FROM app.workspace_external_access WHERE workspace_id = $1",
            &[&workspace_id],
        )
        .await
    {
        Ok(Some(row)) => Ok(row.get("enabled")),
        Ok(None) => Ok(false),
        Err(_) => Err(Box::new(
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "internal-error" })),
            )
                .into_response(),
        )),
    }
}

pub async fn get_external_access_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };

    let role = match resolve_member_role(&state, workspace_id, user_id).await {
        Ok(r) => r,
        Err(MembershipLookupError::NotFound) => {
            return (StatusCode::NOT_FOUND, Json(json!({ "error": "not-found" }))).into_response();
        }
        Err(MembershipLookupError::Unavailable) => {
            return AuthRejection::TemporarilyUnavailable.into_response();
        }
    };

    let available = external_access_flag(&state, workspace_id).await;
    let enabled = if available {
        match external_access_db_enabled(&state, workspace_id).await {
            Ok(v) => v,
            Err(resp) => return *resp,
        }
    } else {
        false
    };

    (
        StatusCode::OK,
        Json(ExternalAccessSettings {
            available,
            enabled,
            admin: role == WorkspaceRole::Admin,
        }),
    )
        .into_response()
}

pub async fn set_external_access_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: Result<Json<SetExternalAccessBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };
    let Ok(Json(input)) = body else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };

    if !external_access_flag(&state, workspace_id).await {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "feature-unavailable" })),
        )
            .into_response();
    }

    let role = match resolve_member_role(&state, workspace_id, user_id).await {
        Ok(r) => r,
        Err(MembershipLookupError::NotFound) => {
            return (StatusCode::NOT_FOUND, Json(json!({ "error": "not-found" }))).into_response();
        }
        Err(MembershipLookupError::Unavailable) => {
            return AuthRejection::TemporarilyUnavailable.into_response();
        }
    };
    if role != WorkspaceRole::Admin {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "forbidden" }))).into_response();
    }

    let Some(pool) = &state.pool else {
        return AuthRejection::TemporarilyUnavailable.into_response();
    };
    let Ok(client) = pool.get().await else {
        return AuthRejection::TemporarilyUnavailable.into_response();
    };

    if client
        .execute(
            "INSERT INTO app.workspace_external_access (workspace_id, enabled, changed_by) \
             VALUES ($1, $2, $3) \
             ON CONFLICT (workspace_id) DO UPDATE SET enabled = EXCLUDED.enabled, \
             changed_by = EXCLUDED.changed_by, changed_at = CURRENT_TIMESTAMP",
            &[&workspace_id, &input.enabled, &user_id],
        )
        .await
        .is_err()
    {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response();
    }

    (
        StatusCode::OK,
        Json(ExternalAccessSettings {
            available: true,
            enabled: input.enabled,
            admin: true,
        }),
    )
        .into_response()
}

pub async fn list_access_tokens_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<ListTokensQuery>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };

    let all = match query.scope.as_deref().unwrap_or("mine") {
        "mine" => false,
        "all" => true,
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid-request" })),
            )
                .into_response();
        }
    };

    let role = match resolve_member_role(&state, workspace_id, user_id).await {
        Ok(r) => r,
        Err(MembershipLookupError::NotFound) => {
            return (StatusCode::NOT_FOUND, Json(json!({ "error": "not-found" }))).into_response();
        }
        Err(MembershipLookupError::Unavailable) => {
            return AuthRejection::TemporarilyUnavailable.into_response();
        }
    };

    if all && role != WorkspaceRole::Admin {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "forbidden" }))).into_response();
    }

    let Some(pool) = &state.pool else {
        return AuthRejection::TemporarilyUnavailable.into_response();
    };
    let Ok(client) = pool.get().await else {
        return AuthRejection::TemporarilyUnavailable.into_response();
    };

    let Ok(rows) = client
        .query(
            "SELECT t.id, t.name, t.user_id, u.name AS owner_name, t.scopes, t.table_ids, \
                    t.created_at, t.expires_at, t.last_used_at, t.revoked_at \
               FROM app.access_tokens t LEFT JOIN app.users u ON u.id = t.user_id \
              WHERE t.workspace_id = $1 AND ($2::boolean OR t.user_id = $3) \
              ORDER BY t.created_at DESC LIMIT 500",
            &[&workspace_id, &all, &user_id],
        )
        .await
    else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response();
    };

    let mut tokens = Vec::with_capacity(rows.len());
    for row in &rows {
        match row_to_view(row) {
            Ok(v) => tokens.push(v),
            Err(_) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "internal-error" })),
                )
                    .into_response();
            }
        }
    }

    (StatusCode::OK, Json(json!({ "tokens": tokens }))).into_response()
}

pub async fn create_access_token_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: Result<Json<CreateAccessTokenBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };
    let Ok(Json(input)) = body else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };

    let trimmed_name = input.name.trim().to_string();
    if trimmed_name.is_empty()
        || trimmed_name.len() > 80
        || input.scopes.is_empty()
        || input.scopes.len() > 6
        || input
            .table_ids
            .as_ref()
            .is_some_and(|ids| ids.is_empty() || ids.len() > 100)
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    }

    match resolve_member_role(&state, workspace_id, user_id).await {
        Ok(_) => {}
        Err(MembershipLookupError::NotFound) => {
            return (StatusCode::NOT_FOUND, Json(json!({ "error": "not-found" }))).into_response();
        }
        Err(MembershipLookupError::Unavailable) => {
            return AuthRejection::TemporarilyUnavailable.into_response();
        }
    }

    if !external_access_flag(&state, workspace_id).await {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "feature-unavailable" })),
        )
            .into_response();
    }
    match external_access_db_enabled(&state, workspace_id).await {
        Ok(true) => {}
        Ok(false) => {
            return (
                StatusCode::CONFLICT,
                Json(json!({ "error": "external-access-disabled" })),
            )
                .into_response();
        }
        Err(resp) => return *resp,
    }

    let minted = mint_access_token();
    let created = Utc::now();
    let expires = input.expiry.days().map(|d| created + Duration::days(d));

    let unique_scopes: Vec<String> = input
        .scopes
        .iter()
        .map(|s| s.as_str().to_string())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    let unique_table_ids: Option<Vec<Uuid>> = input.table_ids.map(|ids| {
        let mut seen = BTreeSet::new();
        ids.into_iter().filter(|id| seen.insert(*id)).collect()
    });

    let Some(pool) = &state.pool else {
        return AuthRejection::TemporarilyUnavailable.into_response();
    };
    let Ok(client) = pool.get().await else {
        return AuthRejection::TemporarilyUnavailable.into_response();
    };

    let Ok(row) = client
        .query_one(
            "WITH inserted AS ( \
                INSERT INTO app.access_tokens \
                  (id, secret_sha256, workspace_id, user_id, name, scopes, table_ids, created_at, expires_at) \
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *) \
             SELECT i.id, i.name, i.user_id, u.name AS owner_name, i.scopes, i.table_ids, \
                    i.created_at, i.expires_at, i.last_used_at, i.revoked_at \
               FROM inserted i LEFT JOIN app.users u ON u.id = i.user_id",
            &[
                &minted.id,
                &minted.digest.as_slice(),
                &workspace_id,
                &user_id,
                &trimmed_name,
                &unique_scopes,
                &unique_table_ids,
                &created,
                &expires,
            ],
        )
        .await
    else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response();
    };

    match row_to_view(&row) {
        Ok(view) => (
            StatusCode::CREATED,
            Json(json!({ "token": minted.token, "accessToken": view })),
        )
            .into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response(),
    }
}

pub async fn revoke_access_token_handler(
    State(state): State<AppState>,
    Path((workspace_id_raw, token_id_raw)): Path<(String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(token_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&token_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };

    let role = match resolve_member_role(&state, workspace_id, user_id).await {
        Ok(r) => r,
        Err(MembershipLookupError::NotFound) => {
            return (StatusCode::NOT_FOUND, Json(json!({ "error": "not-found" }))).into_response();
        }
        Err(MembershipLookupError::Unavailable) => {
            return AuthRejection::TemporarilyUnavailable.into_response();
        }
    };

    let Some(pool) = &state.pool else {
        return AuthRejection::TemporarilyUnavailable.into_response();
    };
    let Ok(client) = pool.get().await else {
        return AuthRejection::TemporarilyUnavailable.into_response();
    };

    let is_admin = role == WorkspaceRole::Admin;
    let Ok(row) = client
        .query_opt(
            "WITH changed AS ( \
                UPDATE app.access_tokens \
                   SET revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP), \
                       revoked_by = COALESCE(revoked_by, $3) \
                 WHERE id = $1 AND workspace_id = $2 AND ($4::boolean OR user_id = $3) \
                 RETURNING *) \
             SELECT c.id, c.name, c.user_id, u.name AS owner_name, c.scopes, c.table_ids, \
                    c.created_at, c.expires_at, c.last_used_at, c.revoked_at \
               FROM changed c LEFT JOIN app.users u ON u.id = c.user_id",
            &[&token_id, &workspace_id, &user_id, &is_admin],
        )
        .await
    else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response();
    };

    let Some(row) = row else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "not-found" }))).into_response();
    };

    match row_to_view(&row) {
        Ok(view) => (StatusCode::OK, Json(view)).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal-error" })),
        )
            .into_response(),
    }
}
