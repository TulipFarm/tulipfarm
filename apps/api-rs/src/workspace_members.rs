//! Workspace members state, external identities, profile sync retry, and member photos.
//!
//! Exact parity with `apps/api/src/workspace-members.ts` and `packages/workspaces/src/members.ts`.

use std::sync::LazyLock;

use axum::Json;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, HumanActor, LockMode, TablePermission, WorkspaceRole, can_access_table,
    current_member, lock_authorization, qualified_table, relation_installed,
    require_table_permission, resolve_human,
};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::authenticate_session;
use crate::member_identities::{
    AddManualIdentityInput, IDENTITY_PROVIDER_LIST, IdentityProviderInfo, MemberIdentity,
    MemberIdentityError, MemberIdentityErrorCode, UpdateManualIdentityInput,
    add_manual_member_identity, list_member_identities, remove_manual_member_identity,
    search_member_identities, update_manual_member_identity,
};

static DIGEST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-f0-9]{64}$").expect("valid regex"));
static DATA_IMAGE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^data:(image/(?:png|jpeg|webp));base64,(.+)$").expect("valid regex")
});

#[derive(Debug)]
enum MemberRouteError {
    AccessDenied,
    InvalidRequest,
    Identity(MemberIdentityErrorCode),
    MemberError(StatusCode, &'static str),
    GenerationConflict(&'static str),
    WorkspaceUnavailable,
    Unavailable,
}

impl From<MemberIdentityError> for MemberRouteError {
    fn from(err: MemberIdentityError) -> Self {
        match err {
            MemberIdentityError::Domain(code) => Self::Identity(code),
            MemberIdentityError::Db(_) => Self::Unavailable,
        }
    }
}

impl IntoResponse for MemberRouteError {
    fn into_response(self) -> Response {
        match self {
            Self::AccessDenied => (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "member-not-found" })),
            )
                .into_response(),
            Self::InvalidRequest => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid-request" })),
            )
                .into_response(),
            Self::Identity(code) => {
                (code.status(), Json(json!({ "error": code.as_str() }))).into_response()
            }
            Self::MemberError(status, code) => {
                (status, Json(json!({ "error": code }))).into_response()
            }
            Self::GenerationConflict(code) => {
                (StatusCode::CONFLICT, Json(json!({ "error": code }))).into_response()
            }
            Self::WorkspaceUnavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "workspace-unavailable" })),
            )
                .into_response(),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "member-unavailable" })),
            )
                .into_response(),
        }
    }
}

async fn resolve_members_table_id<C: GenericClient>(
    client: &C,
    schema: &str,
) -> Result<Uuid, MemberRouteError> {
    let sys_tables = qualified_table(schema, "tf_system_tables");
    if !relation_installed(client, &sys_tables)
        .await
        .map_err(|_| MemberRouteError::Unavailable)?
    {
        return Err(MemberRouteError::MemberError(
            StatusCode::SERVICE_UNAVAILABLE,
            "member-unavailable",
        ));
    }
    let row = client
        .query_opt(
            &format!(
                "SELECT (core_definition->>'id')::uuid AS table_id \
                 FROM {sys_tables} WHERE kind = 'workspace-members'"
            ),
            &[],
        )
        .await
        .map_err(|_| MemberRouteError::Unavailable)?
        .ok_or(MemberRouteError::MemberError(
            StatusCode::SERVICE_UNAVAILABLE,
            "member-unavailable",
        ))?;
    Ok(row.get("table_id"))
}

async fn authorize_member_read<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
) -> Result<(HumanActor, Uuid), MemberRouteError> {
    lock_authorization(client, schema, LockMode::Read, true, None)
        .await
        .map_err(|e| match e {
            AccessError::Denied => MemberRouteError::AccessDenied,
            _ => MemberRouteError::Unavailable,
        })?;
    let actor = resolve_human(client, schema, user_id)
        .await
        .map_err(|e| match e {
            AccessError::Denied => MemberRouteError::AccessDenied,
            _ => MemberRouteError::Unavailable,
        })?;
    let table_id = resolve_members_table_id(client, schema).await?;
    require_table_permission(client, schema, &actor, table_id, TablePermission::RowRead)
        .await
        .map_err(|e| match e {
            AccessError::Denied => MemberRouteError::AccessDenied,
            _ => MemberRouteError::Unavailable,
        })?;
    Ok((actor, table_id))
}

async fn check_identity_access<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    table_id: Uuid,
    member_id: Uuid,
) -> Result<bool, MemberRouteError> {
    let member = current_member(client, schema, actor)
        .await
        .map_err(|e| match e {
            AccessError::Denied => MemberRouteError::AccessDenied,
            _ => MemberRouteError::Unavailable,
        })?;
    let editable = can_access_table(client, schema, actor, table_id, TablePermission::RowUpdate)
        .await
        .map_err(|e| match e {
            AccessError::Denied => MemberRouteError::AccessDenied,
            _ => MemberRouteError::Unavailable,
        })?;
    let identities = qualified_table(schema, "tf_table_identities");
    let accounts = qualified_table(schema, "tf_workspace_member_accounts");
    let memberships = qualified_table(schema, "tf_memberships");
    let row = client
        .query_opt(
            &format!(
                "SELECT m.id IS NOT NULL AND m.removed_at IS NULL AS linked, \
                   COALESCE(a.user_id = $3 AND m.id IS NOT NULL AND m.removed_at IS NULL, false) AS mine \
                 FROM {identities} i \
                 LEFT JOIN {accounts} a ON a.table_id = i.table_id AND a.member_id = i.row_id \
                 LEFT JOIN {memberships} m ON m.id = a.membership_id AND m.user_id = a.user_id \
                 WHERE i.table_id = $1 AND i.row_id = $2 AND i.live"
            ),
            &[&table_id, &member_id, &actor.user_id],
        )
        .await
        .map_err(|_| MemberRouteError::Unavailable)?
        .ok_or(MemberRouteError::AccessDenied)?;
    let linked: bool = row.get("linked");
    let mine: bool = row.get("mine");
    Ok(member.role == WorkspaceRole::Admin || mine || (!linked && editable))
}

#[derive(Debug, Deserialize)]
pub struct WorkspaceMembersQuery {
    pub ids: Option<String>,
    pub after: Option<String>,
    pub limit: Option<String>,
    pub attention: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MemberSyncCounts {
    pending: i32,
    failed: i32,
    repair_required: i32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceMemberStateItem {
    id: Uuid,
    token: Uuid,
    materialized: bool,
    account_linked: bool,
    profile: String,
    can_retry: bool,
    can_repair: bool,
    can_edit_profile: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceMembersStateResponse {
    table_id: Uuid,
    revision: String,
    sync: MemberSyncCounts,
    members: Vec<WorkspaceMemberStateItem>,
    next_cursor: Option<Uuid>,
}

/// `GET /v1/workspaces/{workspaceId}/workspace-members`
pub async fn get_workspace_members_state_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<WorkspaceMembersQuery>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let Ok(workspace_id) = Uuid::parse_str(&workspace_id_raw) else {
        return MemberRouteError::InvalidRequest.into_response();
    };
    let ids: Option<Vec<Uuid>> = match query.ids {
        Some(raw) => {
            if raw.len() > 3700 {
                return MemberRouteError::InvalidRequest.into_response();
            }
            let parsed: Result<Vec<Uuid>, _> = raw.split(',').map(Uuid::parse_str).collect();
            match parsed {
                Ok(list) if !list.is_empty() && list.len() <= 100 => Some(list),
                _ => return MemberRouteError::InvalidRequest.into_response(),
            }
        }
        None => None,
    };
    let after: Option<Uuid> = match query.after {
        Some(raw) => match Uuid::parse_str(&raw) {
            Ok(id) => Some(id),
            Err(_) => return MemberRouteError::InvalidRequest.into_response(),
        },
        None => None,
    };
    let limit: i64 = match query.limit {
        Some(raw) => match raw.parse::<i64>() {
            Ok(n) if (1..=100).contains(&n) => n,
            _ => return MemberRouteError::InvalidRequest.into_response(),
        },
        None => 50,
    };
    let attention: bool = match query.attention.as_deref() {
        None | Some("false") => false,
        Some("true") => true,
        Some(_) => return MemberRouteError::InvalidRequest.into_response(),
    };

    let Some(runtime) = &state.workspace_runtime else {
        return MemberRouteError::WorkspaceUnavailable.into_response();
    };

    let user_id = session.user.id.clone();
    let res = runtime
        .transaction(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let schema = tx.schema.clone();
                    let (actor, table_id) = match authorize_member_read(&*tx.tx, &schema, &user_id).await
                    {
                        Ok(pair) => pair,
                        Err(e) => return Ok(Err(e)),
                    };
                    let admin = match current_member(&*tx.tx, &schema, &actor).await {
                        Ok(m) => m.role == WorkspaceRole::Admin,
                        Err(AccessError::Denied) => return Ok(Err(MemberRouteError::AccessDenied)),
                        Err(_) => return Ok(Err(MemberRouteError::Unavailable)),
                    };

                    let generations = qualified_table(&schema, "tf_table_generations");
                    let catalog = qualified_table(&schema, "tf_table_catalog");
                    let revision: String = match tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT g.revision FROM {generations} g \
                                 JOIN {catalog} c ON c.id = g.table_id \
                                 WHERE g.table_id = $1 AND g.state = 'active' AND c.archived_at IS NULL"
                            ),
                            &[&table_id],
                        )
                        .await
                    {
                        Ok(Some(row)) => row.get::<_, String>("revision"),
                        Ok(None) => return Ok(Err(MemberRouteError::GenerationConflict("not-active"))),
                        Err(_) => return Ok(Err(MemberRouteError::Unavailable)),
                    };

                    let editable = match can_access_table(
                        &*tx.tx,
                        &schema,
                        &actor,
                        table_id,
                        TablePermission::RowUpdate,
                    )
                    .await
                    {
                        Ok(v) => v,
                        Err(_) => return Ok(Err(MemberRouteError::Unavailable)),
                    };
                    let creatable = match can_access_table(
                        &*tx.tx,
                        &schema,
                        &actor,
                        table_id,
                        TablePermission::RowCreate,
                    )
                    .await
                    {
                        Ok(v) => v,
                        Err(_) => return Ok(Err(MemberRouteError::Unavailable)),
                    };

                    let accounts = qualified_table(&schema, "tf_workspace_member_accounts");
                    let identities = qualified_table(&schema, "tf_table_identities");
                    let memberships = qualified_table(&schema, "tf_memberships");

                    let sync_row = match tx
                        .tx
                        .query_one(
                            &format!(
                                "SELECT \
                                   count(*) FILTER(WHERE m.removed_at IS NULL AND a.profile_status='pending')::integer AS pending, \
                                   count(*) FILTER(WHERE m.removed_at IS NULL AND a.profile_status='failed')::integer AS failed, \
                                   count(*) FILTER(WHERE m.removed_at IS NOT NULL AND NOT i.live AND a.profile_revision=0)::integer AS \"repairRequired\" \
                                 FROM {accounts} a JOIN {identities} i ON i.table_id=a.table_id AND i.row_id=a.member_id \
                                 JOIN {memberships} m ON m.id=a.membership_id AND m.user_id=a.user_id WHERE a.table_id=$1"
                            ),
                            &[&table_id],
                        )
                        .await
                    {
                        Ok(r) => r,
                        Err(_) => return Ok(Err(MemberRouteError::Unavailable)),
                    };
                    let sync = MemberSyncCounts {
                        pending: sync_row.get("pending"),
                        failed: sync_row.get("failed"),
                        repair_required: sync_row.get("repairRequired"),
                    };

                    let fetch_limit = limit + 1;
                    let rows = match tx
                        .tx
                        .query(
                            &format!(
                                "SELECT i.row_id AS id, i.token, i.live, \
                                   m.id IS NOT NULL AND m.removed_at IS NULL AS linked, \
                                   COALESCE(a.user_id = $2, false) AS mine, a.profile_status \
                                 FROM {identities} i \
                                 LEFT JOIN {accounts} a ON a.table_id = i.table_id AND a.member_id = i.row_id \
                                 LEFT JOIN {memberships} m ON m.id = a.membership_id AND m.user_id = a.user_id \
                                 WHERE i.table_id = $1 AND (i.live OR a.profile_revision = 0) \
                                   AND ($3::uuid[] IS NULL OR i.row_id = ANY($3)) \
                                   AND ($4::uuid IS NULL OR i.row_id > $4) \
                                   AND (NOT $6::boolean OR NOT i.live OR m.removed_at IS NULL AND a.profile_status IN ('pending','failed')) \
                                 ORDER BY i.row_id LIMIT $5"
                            ),
                            &[&table_id, &actor.user_id, &ids, &after, &fetch_limit, &attention],
                        )
                        .await
                    {
                        Ok(r) => r,
                        Err(_) => return Ok(Err(MemberRouteError::Unavailable)),
                    };

                    let has_more = rows.len() > limit as usize;
                    let members: Vec<WorkspaceMemberStateItem> = rows
                        .iter()
                        .take(limit as usize)
                        .map(|row| {
                            let id: Uuid = row.get("id");
                            let token: Uuid = row.get("token");
                            let live: bool = row.get("live");
                            let linked: bool = row.get("linked");
                            let mine: bool = row.get("mine");
                            let profile_status: Option<String> = row.get("profile_status");
                            let profile = if !linked {
                                if live {
                                    "manual".to_owned()
                                } else {
                                    "repair-required".to_owned()
                                }
                            } else {
                                profile_status.unwrap_or_else(|| "pending".to_owned())
                            };
                            WorkspaceMemberStateItem {
                                id,
                                token,
                                materialized: live,
                                account_linked: linked,
                                profile,
                                can_retry: linked && (admin || mine),
                                can_repair: !linked && !live && creatable,
                                can_edit_profile: live && !linked && editable,
                            }
                        })
                        .collect();
                    let next_cursor = if has_more {
                        members.last().map(|m| m.id)
                    } else {
                        None
                    };

                    Ok(Ok(WorkspaceMembersStateResponse {
                        table_id,
                        revision,
                        sync,
                        members,
                        next_cursor,
                    }))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(body)) => (StatusCode::OK, Json(body)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(StorageError::Unavailable(_)) => MemberRouteError::WorkspaceUnavailable.into_response(),
        Err(_) => MemberRouteError::Unavailable.into_response(),
    }
}

#[derive(Debug, Deserialize)]
pub struct SearchIdentitiesQuery {
    pub q: Option<String>,
    pub provider: Option<String>,
    pub limit: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct IdentitySearchMatch {
    member_id: Uuid,
    membership_id: Option<Uuid>,
    identity: MemberIdentity,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct IdentitySearchResponse {
    matches: Vec<IdentitySearchMatch>,
}

/// `GET /v1/workspaces/{workspaceId}/workspace-members/identities/search`
pub async fn search_workspace_member_identities_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<SearchIdentitiesQuery>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let Ok(workspace_id) = Uuid::parse_str(&workspace_id_raw) else {
        return MemberRouteError::InvalidRequest.into_response();
    };
    let q = query.q.unwrap_or_default();
    if q.chars().count() > 200 {
        return MemberRouteError::InvalidRequest.into_response();
    }
    if let Some(ref p) = query.provider
        && (p.is_empty() || p.len() > 64)
    {
        return MemberRouteError::InvalidRequest.into_response();
    }
    let limit: i64 = match query.limit {
        Some(raw) => match raw.parse::<i64>() {
            Ok(n) if (1..=100).contains(&n) => n,
            _ => return MemberRouteError::InvalidRequest.into_response(),
        },
        None => 20,
    };

    let Some(runtime) = &state.workspace_runtime else {
        return MemberRouteError::WorkspaceUnavailable.into_response();
    };

    let user_id = session.user.id.clone();
    let provider = query.provider;
    let res = runtime
        .transaction(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let schema = tx.schema.clone();
                    let common_version = tx.common_version;
                    if let Err(e) = authorize_member_read(&*tx.tx, &schema, &user_id).await {
                        return Ok(Err(e));
                    }
                    let hits = match search_member_identities(
                        &*tx.tx,
                        &schema,
                        common_version,
                        &q,
                        provider.as_deref(),
                        limit,
                    )
                    .await
                    {
                        Ok(h) => h,
                        Err(e) => return Ok(Err(MemberRouteError::from(e))),
                    };
                    let matches = hits
                        .into_iter()
                        .map(|identity| IdentitySearchMatch {
                            member_id: identity.member_id,
                            membership_id: identity.membership_id,
                            identity,
                        })
                        .collect();
                    Ok(Ok(IdentitySearchResponse { matches }))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(body)) => (StatusCode::OK, Json(body)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(StorageError::Unavailable(_)) => MemberRouteError::WorkspaceUnavailable.into_response(),
        Err(_) => MemberRouteError::Unavailable.into_response(),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MemberIdentitiesResponse {
    member_id: Uuid,
    can_manage: bool,
    providers: &'static [IdentityProviderInfo],
    identities: Vec<MemberIdentity>,
}

/// `GET /v1/workspaces/{workspaceId}/workspace-members/{memberId}/identities`
pub async fn get_workspace_member_identities_handler(
    State(state): State<AppState>,
    Path((workspace_id_raw, member_id_raw)): Path<(String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(member_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&member_id_raw),
    ) else {
        return MemberRouteError::InvalidRequest.into_response();
    };
    let Some(runtime) = &state.workspace_runtime else {
        return MemberRouteError::WorkspaceUnavailable.into_response();
    };

    let user_id = session.user.id.clone();
    let res = runtime
        .transaction(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let schema = tx.schema.clone();
                    let common_version = tx.common_version;
                    let (actor, table_id) =
                        match authorize_member_read(&*tx.tx, &schema, &user_id).await {
                            Ok(pair) => pair,
                            Err(e) => return Ok(Err(e)),
                        };
                    let can_manage =
                        match check_identity_access(&*tx.tx, &schema, &actor, table_id, member_id)
                            .await
                        {
                            Ok(v) => v,
                            Err(e) => return Ok(Err(e)),
                        };
                    let identities =
                        match list_member_identities(&*tx.tx, &schema, common_version, member_id)
                            .await
                        {
                            Ok(list) => list,
                            Err(e) => return Ok(Err(MemberRouteError::from(e))),
                        };
                    Ok(Ok(MemberIdentitiesResponse {
                        member_id,
                        can_manage,
                        providers: IDENTITY_PROVIDER_LIST,
                        identities,
                    }))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(body)) => (StatusCode::OK, Json(body)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(StorageError::Unavailable(_)) => MemberRouteError::WorkspaceUnavailable.into_response(),
        Err(_) => MemberRouteError::Unavailable.into_response(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AddIdentityBody {
    pub provider: String,
    pub scope: Option<String>,
    pub external_id: Option<String>,
    pub handle: Option<String>,
    pub display_name: Option<String>,
}

/// `POST /v1/workspaces/{workspaceId}/workspace-members/{memberId}/identities`
pub async fn add_workspace_member_identity_handler(
    State(state): State<AppState>,
    Path((workspace_id_raw, member_id_raw)): Path<(String, String)>,
    method: Method,
    headers: HeaderMap,
    body: Result<Json<AddIdentityBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(member_id), Ok(Json(input))) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&member_id_raw),
        body,
    ) else {
        return MemberRouteError::InvalidRequest.into_response();
    };
    if input.provider.is_empty()
        || input.provider.len() > 64
        || input.scope.as_ref().is_some_and(|s| s.len() > 128)
        || input.external_id.as_ref().is_some_and(|s| s.len() > 128)
        || input.handle.as_ref().is_some_and(|s| s.len() > 128)
        || input.display_name.as_ref().is_some_and(|s| s.len() > 200)
    {
        return MemberRouteError::InvalidRequest.into_response();
    }

    let Some(runtime) = &state.workspace_runtime else {
        return MemberRouteError::WorkspaceUnavailable.into_response();
    };

    let user_id = session.user.id.clone();
    let res = runtime
        .transaction(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let schema = tx.schema.clone();
                    let common_version = tx.common_version;
                    let (actor, table_id) =
                        match authorize_member_read(&*tx.tx, &schema, &user_id).await {
                            Ok(pair) => pair,
                            Err(e) => return Ok(Err(e)),
                        };
                    let can_manage =
                        match check_identity_access(&*tx.tx, &schema, &actor, table_id, member_id)
                            .await
                        {
                            Ok(v) => v,
                            Err(e) => return Ok(Err(e)),
                        };
                    if !can_manage {
                        return Ok(Err(MemberRouteError::AccessDenied));
                    }
                    let identity = match add_manual_member_identity(
                        &*tx.tx,
                        &schema,
                        common_version,
                        AddManualIdentityInput {
                            table_id,
                            member_id,
                            created_by_membership_id: actor.membership_id,
                            provider: &input.provider,
                            scope: input.scope.as_deref(),
                            external_id: input.external_id.as_deref(),
                            handle: input.handle.as_deref(),
                            display_name: input.display_name.as_deref(),
                        },
                    )
                    .await
                    {
                        Ok(id) => id,
                        Err(e) => return Ok(Err(MemberRouteError::from(e))),
                    };
                    Ok(Ok(json!({ "identity": identity })))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(body)) => (StatusCode::OK, Json(body)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(StorageError::Unavailable(_)) => MemberRouteError::WorkspaceUnavailable.into_response(),
        Err(_) => MemberRouteError::Unavailable.into_response(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateIdentityBody {
    #[serde(default, deserialize_with = "deserialize_tri_state")]
    pub external_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_tri_state")]
    pub handle: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_tri_state")]
    pub display_name: Option<Option<String>>,
}

fn deserialize_tri_state<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::deserialize(deserializer)?))
}

/// `PATCH /v1/workspaces/{workspaceId}/workspace-members/{memberId}/identities/{identityId}`
pub async fn update_workspace_member_identity_handler(
    State(state): State<AppState>,
    Path((workspace_id_raw, member_id_raw, identity_id_raw)): Path<(String, String, String)>,
    method: Method,
    headers: HeaderMap,
    body: Result<Json<UpdateIdentityBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(member_id), Ok(identity_id), Ok(Json(input))) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&member_id_raw),
        Uuid::parse_str(&identity_id_raw),
        body,
    ) else {
        return MemberRouteError::InvalidRequest.into_response();
    };
    if input
        .external_id
        .as_ref()
        .and_then(|o| o.as_ref())
        .is_some_and(|s| s.len() > 128)
        || input
            .handle
            .as_ref()
            .and_then(|o| o.as_ref())
            .is_some_and(|s| s.len() > 128)
        || input
            .display_name
            .as_ref()
            .and_then(|o| o.as_ref())
            .is_some_and(|s| s.len() > 200)
    {
        return MemberRouteError::InvalidRequest.into_response();
    }

    let Some(runtime) = &state.workspace_runtime else {
        return MemberRouteError::WorkspaceUnavailable.into_response();
    };

    let user_id = session.user.id.clone();
    let res = runtime
        .transaction(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let schema = tx.schema.clone();
                    let common_version = tx.common_version;
                    let (actor, table_id) =
                        match authorize_member_read(&*tx.tx, &schema, &user_id).await {
                            Ok(pair) => pair,
                            Err(e) => return Ok(Err(e)),
                        };
                    let can_manage =
                        match check_identity_access(&*tx.tx, &schema, &actor, table_id, member_id)
                            .await
                        {
                            Ok(v) => v,
                            Err(e) => return Ok(Err(e)),
                        };
                    if !can_manage {
                        return Ok(Err(MemberRouteError::AccessDenied));
                    }
                    let identity = match update_manual_member_identity(
                        &*tx.tx,
                        &schema,
                        common_version,
                        UpdateManualIdentityInput {
                            member_id,
                            identity_id,
                            external_id: input.external_id.as_ref().map(|o| o.as_deref()),
                            handle: input.handle.as_ref().map(|o| o.as_deref()),
                            display_name: input.display_name.as_ref().map(|o| o.as_deref()),
                        },
                    )
                    .await
                    {
                        Ok(id) => id,
                        Err(e) => return Ok(Err(MemberRouteError::from(e))),
                    };
                    Ok(Ok(json!({ "identity": identity })))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(body)) => (StatusCode::OK, Json(body)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(StorageError::Unavailable(_)) => MemberRouteError::WorkspaceUnavailable.into_response(),
        Err(_) => MemberRouteError::Unavailable.into_response(),
    }
}

/// `DELETE /v1/workspaces/{workspaceId}/workspace-members/{memberId}/identities/{identityId}`
pub async fn remove_workspace_member_identity_handler(
    State(state): State<AppState>,
    Path((workspace_id_raw, member_id_raw, identity_id_raw)): Path<(String, String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(member_id), Ok(identity_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&member_id_raw),
        Uuid::parse_str(&identity_id_raw),
    ) else {
        return MemberRouteError::InvalidRequest.into_response();
    };
    let Some(runtime) = &state.workspace_runtime else {
        return MemberRouteError::WorkspaceUnavailable.into_response();
    };

    let user_id = session.user.id.clone();
    let res = runtime
        .transaction(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let schema = tx.schema.clone();
                    let common_version = tx.common_version;
                    let (actor, table_id) =
                        match authorize_member_read(&*tx.tx, &schema, &user_id).await {
                            Ok(pair) => pair,
                            Err(e) => return Ok(Err(e)),
                        };
                    let can_manage =
                        match check_identity_access(&*tx.tx, &schema, &actor, table_id, member_id)
                            .await
                        {
                            Ok(v) => v,
                            Err(e) => return Ok(Err(e)),
                        };
                    if !can_manage {
                        return Ok(Err(MemberRouteError::AccessDenied));
                    }
                    if let Err(e) = remove_manual_member_identity(
                        &*tx.tx,
                        &schema,
                        common_version,
                        member_id,
                        identity_id,
                    )
                    .await
                    {
                        return Ok(Err(MemberRouteError::from(e)));
                    }
                    Ok(Ok(json!({ "removed": true })))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(body)) => (StatusCode::OK, Json(body)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(StorageError::Unavailable(_)) => MemberRouteError::WorkspaceUnavailable.into_response(),
        Err(_) => MemberRouteError::Unavailable.into_response(),
    }
}

/// `POST /v1/workspaces/{workspaceId}/workspace-members/{memberId}/profile-sync/retry`
pub async fn retry_workspace_member_profile_handler(
    State(state): State<AppState>,
    Path((workspace_id_raw, member_id_raw)): Path<(String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(member_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&member_id_raw),
    ) else {
        return MemberRouteError::InvalidRequest.into_response();
    };
    let Some(runtime) = &state.workspace_runtime else {
        return MemberRouteError::WorkspaceUnavailable.into_response();
    };

    let user_id = session.user.id.clone();
    let res = runtime
        .transaction(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let schema = tx.schema.clone();
                    let (actor, _) = match authorize_member_read(&*tx.tx, &schema, &user_id).await
                    {
                        Ok(pair) => pair,
                        Err(e) => return Ok(Err(e)),
                    };
                    let admin = match current_member(&*tx.tx, &schema, &actor).await {
                        Ok(m) => m.role == WorkspaceRole::Admin,
                        Err(AccessError::Denied) => return Ok(Err(MemberRouteError::AccessDenied)),
                        Err(_) => return Ok(Err(MemberRouteError::Unavailable)),
                    };
                    let accounts = qualified_table(&schema, "tf_workspace_member_accounts");
                    let memberships = qualified_table(&schema, "tf_memberships");
                    let updated = match tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {accounts} a \
                                 SET profile_status='pending', profile_error=NULL, next_attempt_at=clock_timestamp() \
                                 WHERE a.member_id=$1 AND ($2 OR a.user_id=$3) \
                                   AND EXISTS(SELECT 1 FROM {memberships} m \
                                     WHERE m.id=a.membership_id AND m.user_id=a.user_id AND m.removed_at IS NULL)"
                            ),
                            &[&member_id, &admin, &actor.user_id],
                        )
                        .await
                    {
                        Ok(n) => n,
                        Err(_) => return Ok(Err(MemberRouteError::Unavailable)),
                    };
                    if updated == 0 {
                        return Ok(Err(MemberRouteError::AccessDenied));
                    }
                    Ok(Ok(json!({ "status": "pending" })))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(body)) => (StatusCode::OK, Json(body)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(StorageError::Unavailable(_)) => MemberRouteError::WorkspaceUnavailable.into_response(),
        Err(_) => MemberRouteError::Unavailable.into_response(),
    }
}

/// `GET /v1/workspaces/{workspaceId}/workspace-members/{memberId}/photos/{digest}`
pub async fn get_workspace_member_photo_handler(
    State(state): State<AppState>,
    Path((workspace_id_raw, member_id_raw, digest)): Path<(String, String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(member_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&member_id_raw),
    ) else {
        return MemberRouteError::InvalidRequest.into_response();
    };
    if !DIGEST_RE.is_match(&digest) {
        return MemberRouteError::InvalidRequest.into_response();
    }
    let Some(runtime) = &state.workspace_runtime else {
        return MemberRouteError::WorkspaceUnavailable.into_response();
    };

    let user_id = session.user.id.clone();
    let res = runtime
        .transaction(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let schema = tx.schema.clone();
                    let (_, table_id) =
                        match authorize_member_read(&*tx.tx, &schema, &user_id).await {
                            Ok(pair) => pair,
                            Err(e) => return Ok(Err(e)),
                        };
                    let images = qualified_table(&schema, "tf_workspace_member_images");
                    let row = match tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT image FROM {images} \
                                 WHERE table_id = $1 AND member_id = $2 AND digest = $3"
                            ),
                            &[&table_id, &member_id, &digest],
                        )
                        .await
                    {
                        Ok(Some(r)) => r,
                        Ok(None) => return Ok(Err(MemberRouteError::AccessDenied)),
                        Err(_) => return Ok(Err(MemberRouteError::Unavailable)),
                    };
                    let image: String = row.get("image");
                    Ok(Ok(image))
                })
            },
        )
        .await;

    let image = match res {
        Ok(Ok(img)) => img,
        Ok(Err(err)) => return err.into_response(),
        Err(StorageError::Unavailable(_)) => {
            return MemberRouteError::WorkspaceUnavailable.into_response();
        }
        Err(_) => return MemberRouteError::Unavailable.into_response(),
    };

    let mut resp = if image.starts_with("https://") {
        let Ok(loc) = HeaderValue::from_str(&image) else {
            return MemberRouteError::MemberError(
                StatusCode::INTERNAL_SERVER_ERROR,
                "member-profile-failed",
            )
            .into_response();
        };
        Response::builder()
            .status(StatusCode::FOUND)
            .header(header::LOCATION, loc)
            .body(Body::empty())
            .unwrap()
    } else if let Some(caps) = DATA_IMAGE_RE.captures(&image) {
        let mime = caps.get(1).map(|m| m.as_str()).unwrap_or("image/png");
        let b64 = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let Ok(bytes) = B64.decode(b64) else {
            return MemberRouteError::MemberError(
                StatusCode::INTERNAL_SERVER_ERROR,
                "member-profile-failed",
            )
            .into_response();
        };
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime)
            .body(Body::from(bytes))
            .unwrap()
    } else {
        return MemberRouteError::MemberError(
            StatusCode::INTERNAL_SERVER_ERROR,
            "member-profile-failed",
        )
        .into_response();
    };

    let hdrs = resp.headers_mut();
    hdrs.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=31536000, immutable"),
    );
    hdrs.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    hdrs.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    hdrs.insert(
        header::HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-site"),
    );
    resp
}
