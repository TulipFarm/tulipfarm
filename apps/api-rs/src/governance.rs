//! Governance endpoints (routes 1–18) and router mounting all 26 Governance & Invitation routes.
//!
//! Full parity with `apps/api/src/governance.ts` and `packages/workspaces/src/governance.ts`:
//!  1. `GET    /v1/workspaces/{workspaceId}/governance`
//!  2. `GET    /v1/workspaces/{workspaceId}/governance/me`
//!  3. `GET    /v1/workspaces/{workspaceId}/governance/directory`
//!  4. `PUT    /v1/workspaces/{workspaceId}/governance/members/{membershipId}/role`
//!  5. `DELETE /v1/workspaces/{workspaceId}/governance/members/{membershipId}`
//!  6. `POST   /v1/workspaces/{workspaceId}/governance/leave`
//!  7. `PUT    /v1/workspaces/{workspaceId}/governance/teams/{teamId}`
//!  8. `PUT    /v1/workspaces/{workspaceId}/governance/teams/{teamId}/name`
//!  9. `DELETE /v1/workspaces/{workspaceId}/governance/teams/{teamId}`
//! 10. `POST   /v1/workspaces/{workspaceId}/governance/teams/{teamId}/leave`
//! 11. `PUT    /v1/workspaces/{workspaceId}/governance/teams/{teamId}/members/{membershipId}/role`
//! 12. `PUT    /v1/workspaces/{workspaceId}/governance/teams/{teamId}/members/{membershipId}`
//! 13. `PUT    /v1/workspaces/{workspaceId}/governance/grants`
//! 14. `PUT    /v1/workspaces/{workspaceId}/governance/policies`
//! 15. `GET    /v1/workspaces/{workspaceId}/governance/members/{membershipId}/access`
//! 16. `GET    /v1/workspaces/{workspaceId}/governance/person-grants`
//! 17. `PUT    /v1/workspaces/{workspaceId}/governance/person-grants`
//! 18. `PUT    /v1/workspaces/{workspaceId}/governance/tables/{tableId}/owner`
//!
//! Invitation routes (19–26) live in `crate::governance_invitations`.

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};
use crate::governance_invitations::{
    SkippedChoices, copy_invitation, create_invitation, list_invitations, redeem_invitation,
    resend_invitation, revoke_invitation, set_invitation_choices, set_invitation_team,
};
use crate::governance_member_links::{
    LinkOpError, MemberLinkError, active_recommendation_members, record_recommendation_change,
    refresh_workspace_member_access,
};
use crate::security::check_origin;
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::pin::Pin;
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, LockMode, ManagerDeparture, Membership, WorkspaceRole, current_member,
    departure_needs_manager_handoff, lock_authorization, qualified_table, require_admin,
    require_team_manager, resolve_human,
};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, WorkspaceRuntime, WorkspaceTx,
};
use uuid::Uuid;

pub const TABLE_GRANT_PERMISSIONS: &[&str] = &[
    "table.schema.manage",
    "table.row.create",
    "table.row.read",
    "table.row.update",
    "table.row.delete",
];

pub const POLICY_PERMISSIONS: &[&str] = &[
    "table.schema.manage",
    "table.row.create",
    "table.row.read",
    "table.row.update",
    "table.row.delete",
    "table.create",
];

#[derive(Debug)]
pub enum GovernanceError {
    Auth(AuthRejection),
    InvalidRequest,
    InvalidTeamName,
    InvalidTeamDescription,
    NotFound,
    Conflict(&'static str),
    MemberLink(MemberLinkError),
    Unavailable,
    Internal,
}

impl From<AuthRejection> for GovernanceError {
    fn from(e: AuthRejection) -> Self {
        Self::Auth(e)
    }
}

impl From<MemberLinkError> for GovernanceError {
    fn from(e: MemberLinkError) -> Self {
        Self::MemberLink(e)
    }
}

impl From<LinkOpError> for GovernanceError {
    fn from(e: LinkOpError) -> Self {
        match e {
            LinkOpError::Domain(m) => Self::MemberLink(m),
            LinkOpError::Db(db) => Self::from(db),
        }
    }
}

impl From<tokio_postgres::Error> for GovernanceError {
    fn from(err: tokio_postgres::Error) -> Self {
        if let Some(db) = err.as_db_error()
            && db.code().code() == "23505"
            && db.constraint() == Some("tf_teams_normalized_name")
        {
            return Self::Conflict("duplicate-team-name");
        }
        Self::Internal
    }
}

impl From<AccessError> for GovernanceError {
    fn from(err: AccessError) -> Self {
        match err {
            AccessError::Database(e) => Self::from(e),
            _ => Self::NotFound,
        }
    }
}

impl From<StorageError> for GovernanceError {
    fn from(err: StorageError) -> Self {
        match err {
            StorageError::WorkspaceNotFound(_) => Self::NotFound,
            StorageError::Unavailable(_) => Self::Unavailable,
            StorageError::Db(e) => Self::from(e),
            _ => Self::Internal,
        }
    }
}

pub struct GovernanceRuntime<'a>(&'a WorkspaceRuntime);

impl<'a> GovernanceRuntime<'a> {
    pub async fn transaction<T, F>(&self, workspace_id: &str, op: F) -> Result<T, GovernanceError>
    where
        F: for<'x, 'y> FnOnce(
            &'x mut WorkspaceTx<'y>,
        ) -> Pin<
            Box<dyn Future<Output = Result<T, GovernanceError>> + Send + 'x>,
        >,
    {
        self.0
            .transaction_try(
                workspace_id,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                op,
            )
            .await
    }
}

impl AppState {
    pub fn runtime(&self) -> Result<GovernanceRuntime<'_>, GovernanceError> {
        self.workspace_runtime
            .as_deref()
            .map(GovernanceRuntime)
            .ok_or(GovernanceError::Unavailable)
    }
}

pub async fn require_workspace_member<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
) -> Result<Membership, AccessError> {
    let actor = resolve_human(client, schema, user_id).await?;
    current_member(client, schema, &actor).await
}

pub async fn require_workspace_admin<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
) -> Result<Membership, AccessError> {
    let actor = resolve_human(client, schema, user_id).await?;
    require_admin(client, schema, &actor).await
}

impl IntoResponse for GovernanceError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(a) => a.into_response(),
            Self::InvalidRequest => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid-request" })),
            )
                .into_response(),
            Self::InvalidTeamName => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid-team-name" })),
            )
                .into_response(),
            Self::InvalidTeamDescription => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid-team-description" })),
            )
                .into_response(),
            Self::NotFound => (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "governance-not-found" })),
            )
                .into_response(),
            Self::Conflict(code) => {
                let status = if matches!(
                    code,
                    "invitations-unavailable" | "teams-unavailable" | "person-grants-unavailable"
                ) {
                    StatusCode::SERVICE_UNAVAILABLE
                } else {
                    StatusCode::CONFLICT
                };
                (status, Json(json!({ "error": code }))).into_response()
            }
            Self::MemberLink(m) => {
                let (code_num, err_str) = m.status_and_code();
                let status = StatusCode::from_u16(code_num).unwrap_or(StatusCode::CONFLICT);
                (status, Json(json!({ "error": err_str }))).into_response()
            }
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "workspace-unavailable" })),
            )
                .into_response(),
            Self::Internal => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "governance-operation-failed" })),
            )
                .into_response(),
        }
    }
}

pub fn parse_uuid(raw: &str) -> Result<Uuid, GovernanceError> {
    Uuid::parse_str(raw).map_err(|_| GovernanceError::InvalidRequest)
}

pub fn not_internal(alias: &str) -> String {
    format!("{alias}.name NOT LIKE '\\_%'")
}

pub async fn audit_log<C: GenericClient>(
    client: &C,
    schema: &str,
    actor_membership_id: Uuid,
    action: &str,
    target_id: &str,
) -> Result<(), GovernanceError> {
    let tbl = qualified_table(schema, "tf_audit_events");
    let exists = client
        .query_one("SELECT to_regclass($1)::text AS rel", &[&tbl])
        .await?;
    let rel: Option<String> = exists.get("rel");
    if rel.is_none() {
        return Ok(());
    }
    let id = Uuid::new_v4();
    let actor_id_str = actor_membership_id.to_string();
    let subject_uuid = Uuid::parse_str(target_id).unwrap_or(actor_membership_id);
    client
        .execute(
            &format!(
                "INSERT INTO {tbl} (id, actor_id, operation, subject_id) \
                 VALUES ($1, $2, $3, $4)"
            ),
            &[&id, &actor_id_str, &action, &subject_uuid],
        )
        .await?;
    Ok(())
}

pub async fn table_person_grants_installed<C: GenericClient>(
    client: &C,
    schema: &str,
) -> Result<bool, GovernanceError> {
    let tbl = qualified_table(schema, "tf_table_person_grants");
    let row = client
        .query_one("SELECT to_regclass($1)::text AS rel", &[&tbl])
        .await?;
    Ok(row.get::<_, Option<String>>("rel").is_some())
}

pub async fn team_exists<C: GenericClient>(
    client: &C,
    schema: &str,
    team_id: Uuid,
    allow_internal: bool,
) -> Result<(), GovernanceError> {
    let teams = qualified_table(schema, "tf_teams");
    let cond = if allow_internal {
        format!(
            "({} OR t.name IN ('_admin', '_everyone'))",
            not_internal("t")
        )
    } else {
        not_internal("t")
    };
    let row = client
        .query_opt(
            &format!("SELECT id FROM {teams} t WHERE t.id = $1 AND {cond}"),
            &[&team_id],
        )
        .await?;
    if row.is_none() {
        return Err(GovernanceError::NotFound);
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PolicyScope {
    Table { id: Uuid },
    Collection { id: Uuid },
    Owned { id: Uuid },
}

impl PolicyScope {
    pub fn id(&self) -> Uuid {
        match *self {
            Self::Table { id } | Self::Collection { id } | Self::Owned { id } => id,
        }
    }

    pub fn kind_str(&self) -> &'static str {
        match self {
            Self::Table { .. } => "table",
            Self::Collection { .. } => "collection",
            Self::Owned { .. } => "owned",
        }
    }
}

pub fn validate_policy_permissions(
    scope: &PolicyScope,
    permissions: &[String],
) -> Result<(), GovernanceError> {
    if permissions.len() > 6 {
        return Err(GovernanceError::InvalidRequest);
    }
    let mut seen = BTreeSet::new();
    for p in permissions {
        if !POLICY_PERMISSIONS.contains(&p.as_str()) || !seen.insert(p.as_str()) {
            return Err(GovernanceError::InvalidRequest);
        }
        let is_create = p == "table.create";
        let is_collection = matches!(scope, PolicyScope::Collection { .. });
        if is_create != is_collection {
            return Err(GovernanceError::InvalidRequest);
        }
    }
    Ok(())
}

pub async fn scope_name<C: GenericClient>(
    client: &C,
    schema: &str,
    scope: &PolicyScope,
) -> Result<Option<String>, GovernanceError> {
    match scope {
        PolicyScope::Table { id } => {
            let cat = qualified_table(schema, "tf_table_catalog");
            let row = client
                .query_opt(
                    &format!(
                        "SELECT display_name FROM {cat} WHERE id = $1 AND archived_at IS NULL"
                    ),
                    &[id],
                )
                .await?;
            Ok(row.map(|r| r.get("display_name")))
        }
        PolicyScope::Collection { id } | PolicyScope::Owned { id } => {
            let teams = qualified_table(schema, "tf_teams");
            let row = client
                .query_opt(
                    &format!(
                        "SELECT name FROM {teams} t WHERE t.id = $1 AND {}",
                        not_internal("t")
                    ),
                    &[id],
                )
                .await?;
            Ok(row.map(|r| r.get("name")))
        }
    }
}

async fn active_member_row<C: GenericClient>(
    client: &C,
    schema: &str,
    membership_id: Uuid,
) -> Result<(Uuid, String, String), GovernanceError> {
    let mem = qualified_table(schema, "tf_memberships");
    let Some(r) = client
        .query_opt(
            &format!("SELECT id, user_id, role FROM {mem} WHERE id = $1 AND removed_at IS NULL"),
            &[&membership_id],
        )
        .await?
    else {
        return Err(GovernanceError::NotFound);
    };
    Ok((r.get("id"), r.get("user_id"), r.get("role")))
}

async fn is_final_team_manager<C: GenericClient>(
    client: &C,
    schema: &str,
    membership_id: Uuid,
    only_team_id: Option<Uuid>,
) -> Result<bool, GovernanceError> {
    let mt = qualified_table(schema, "tf_member_teams");
    let mem = qualified_table(schema, "tf_memberships");
    let teams = qualified_table(schema, "tf_teams");
    let sql = if only_team_id.is_some() {
        format!(
            "SELECT 1 FROM {mt} own \
             JOIN {teams} t ON t.id = own.team_id AND {} \
             WHERE own.membership_id = $1 AND own.role = 'manager' AND own.team_id = $2 \
               AND NOT EXISTS ( \
                 SELECT 1 FROM {mt} other \
                 JOIN {mem} m ON m.id = other.membership_id AND m.removed_at IS NULL \
                 WHERE other.team_id = own.team_id AND other.role = 'manager' AND other.membership_id <> $1 \
               ) LIMIT 1",
            not_internal("t")
        )
    } else {
        format!(
            "SELECT 1 FROM {mt} own \
             JOIN {teams} t ON t.id = own.team_id AND {} \
             WHERE own.membership_id = $1 AND own.role = 'manager' \
               AND NOT EXISTS ( \
                 SELECT 1 FROM {mt} other \
                 JOIN {mem} m ON m.id = other.membership_id AND m.removed_at IS NULL \
                 WHERE other.team_id = own.team_id AND other.role = 'manager' AND other.membership_id <> $1 \
               ) LIMIT 1",
            not_internal("t")
        )
    };
    let row = if let Some(tid) = only_team_id {
        client.query_opt(&sql, &[&membership_id, &tid]).await?
    } else {
        client.query_opt(&sql, &[&membership_id]).await?
    };
    Ok(row.is_some())
}

async fn protect_final_team_manager<C: GenericClient>(
    client: &C,
    schema: &str,
    membership_id: Uuid,
    only_team_id: Option<Uuid>,
) -> Result<(), GovernanceError> {
    if is_final_team_manager(client, schema, membership_id, only_team_id).await? {
        return Err(GovernanceError::Conflict("final-team-manager"));
    }
    Ok(())
}

async fn protect_manager_handoff<C: GenericClient>(
    client: &C,
    schema: &str,
    departure: ManagerDeparture,
) -> Result<(), GovernanceError> {
    if departure_needs_manager_handoff(client, schema, departure).await? {
        return Err(GovernanceError::Conflict("manager-handoff-required"));
    }
    Ok(())
}

async fn team_member_ids<C: GenericClient>(
    client: &C,
    schema: &str,
    team_id: Uuid,
) -> Result<Vec<Uuid>, GovernanceError> {
    let mt = qualified_table(schema, "tf_member_teams");
    let mem = qualified_table(schema, "tf_memberships");
    let rows = client
        .query(
            &format!(
                "SELECT m.id FROM {mem} m JOIN {mt} mt ON mt.membership_id = m.id \
                 WHERE mt.team_id = $1 AND m.removed_at IS NULL"
            ),
            &[&team_id],
        )
        .await?;
    Ok(rows.into_iter().map(|r| r.get("id")).collect())
}

async fn require_team_administration<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
    team_id: Uuid,
) -> Result<Uuid, GovernanceError> {
    let human = resolve_human(client, schema, user_id)
        .await
        .map_err(|_| GovernanceError::NotFound)?;
    let actor = current_member(client, schema, &human)
        .await
        .map_err(|_| GovernanceError::NotFound)?;
    if actor.role == WorkspaceRole::Admin {
        team_exists(client, schema, team_id, false).await?;
    } else {
        require_team_manager(client, schema, &human, team_id)
            .await
            .map_err(|_| GovernanceError::NotFound)?;
    }
    Ok(actor.id)
}

#[derive(Debug, Serialize)]
pub struct GovernanceSuccess {
    pub ok: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MemberRoleBody {
    role: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TeamInputBody {
    name: String,
    #[serde(default)]
    description: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TeamExpected {
    name: String,
    description: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TeamUpdateBody {
    name: String,
    #[serde(default)]
    description: String,
    expected: TeamExpected,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TeamRoleBody {
    role: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EnrollmentBody {
    enrolled: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum GrantTarget {
    Table { id: Uuid, permission: String },
    Collection { id: Uuid, permission: String },
    Owned { id: Uuid, permission: String },
}

impl GrantTarget {
    fn validate(&self) -> Result<(), GovernanceError> {
        match self {
            Self::Table { permission, .. } | Self::Owned { permission, .. } => {
                if !TABLE_GRANT_PERMISSIONS.contains(&permission.as_str()) {
                    return Err(GovernanceError::InvalidRequest);
                }
            }
            Self::Collection { permission, .. } => {
                if permission != "table.create" {
                    return Err(GovernanceError::InvalidRequest);
                }
            }
        }
        Ok(())
    }

    fn scope(&self) -> PolicyScope {
        match *self {
            Self::Table { id, .. } => PolicyScope::Table { id },
            Self::Collection { id, .. } => PolicyScope::Collection { id },
            Self::Owned { id, .. } => PolicyScope::Owned { id },
        }
    }

    fn asset_id(&self) -> Uuid {
        match *self {
            Self::Table { id, .. } | Self::Collection { id, .. } | Self::Owned { id, .. } => id,
        }
    }

    fn permission(&self) -> &str {
        match self {
            Self::Table { permission, .. }
            | Self::Collection { permission, .. }
            | Self::Owned { permission, .. } => permission,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GrantInputBody {
    team_id: String,
    target: GrantTarget,
    granted: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PersonGrantInputBody {
    membership_id: String,
    target: GrantTarget,
    granted: bool,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum PolicySubject {
    Team { id: Uuid },
    Member { id: Uuid },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PolicyInputBody {
    subject: PolicySubject,
    scope: PolicyScope,
    permissions: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnershipInputBody {
    team_id: String,
}

fn validate_team_fields(
    name: &str,
    description: &str,
) -> Result<(String, String), GovernanceError> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() || trimmed_name.chars().count() > 80 || trimmed_name.starts_with('_')
    {
        return Err(GovernanceError::InvalidTeamName);
    }
    let trimmed_desc = description.trim();
    if trimmed_desc.chars().count() > 1000 {
        return Err(GovernanceError::InvalidTeamDescription);
    }
    Ok((trimmed_name.to_string(), trimmed_desc.to_string()))
}

struct IdentityProfile {
    name: String,
    email: String,
    image: Option<String>,
}

async fn load_profiles(
    pool: &tulipfarm_db::PgPool,
    user_ids: &[String],
) -> Result<BTreeMap<String, IdentityProfile>, GovernanceError> {
    if user_ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let cp = pool.get().await.map_err(|_| GovernanceError::Unavailable)?;
    let rows = cp
        .query(
            "SELECT id::text AS id, name, email, image FROM app.users WHERE id::text = ANY($1::text[])",
            &[&user_ids],
        )
        .await?;
    let mut map = BTreeMap::new();
    for r in rows {
        map.insert(
            r.get::<_, String>("id"),
            IdentityProfile {
                name: r.get("name"),
                email: r.get("email"),
                image: r.get("image"),
            },
        );
    }
    Ok(map)
}

fn target_from_row(asset_id: Uuid, permission: String, owned: bool) -> GrantTarget {
    if permission == "table.create" {
        GrantTarget::Collection {
            id: asset_id,
            permission,
        }
    } else if owned {
        GrantTarget::Owned {
            id: asset_id,
            permission,
        }
    } else {
        GrantTarget::Table {
            id: asset_id,
            permission,
        }
    }
}

/// 1. `GET /v1/workspaces/{workspaceId}/governance`
async fn get_governance(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Result<Json<Value>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let pool = state.pool.as_ref().ok_or(GovernanceError::Unavailable)?;
    let runtime = state.runtime()?;

    let raw = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Read, true, None).await;
                let actor = require_workspace_member(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;
                let is_admin = actor.role == WorkspaceRole::Admin;

                let mem = qualified_table(&schema, "tf_memberships");
                let teams_tbl = qualified_table(&schema, "tf_teams");
                let mt = qualified_table(&schema, "tf_member_teams");
                let grants_tbl = qualified_table(&schema, "tf_grants");
                let cat = qualified_table(&schema, "tf_table_catalog");
                let accts = qualified_table(&schema, "tf_workspace_member_accounts");

                let members_rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT m.id, m.user_id, m.role, a.member_id AS workspace_member_id \
                             FROM {mem} m \
                             LEFT JOIN {accts} a ON a.membership_id = m.id \
                             WHERE m.removed_at IS NULL ORDER BY m.created_at, m.id"
                        ),
                        &[],
                    )
                    .await?;

                let owned_sql = format!(
                    "EXISTS (SELECT 1 FROM {teams_tbl} ot WHERE ot.id = g.asset_id)"
                );
                let team_rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT t.id, t.name, t.description, \
                               COALESCE(array_agg(DISTINCT mt.membership_id) FILTER (WHERE m.id IS NOT NULL), '{{}}') AS membership_ids, \
                               COALESCE(array_agg(DISTINCT mt.membership_id) FILTER (WHERE m.id IS NOT NULL AND mt.role = 'manager'), '{{}}') AS manager_ids, \
                               (SELECT count(DISTINCT g.asset_id)::int FROM {grants_tbl} g \
                                WHERE g.team_id = t.id AND g.permission = ANY($1::text[])) AS policy_count \
                             FROM {teams_tbl} t \
                             LEFT JOIN {mt} mt ON mt.team_id = t.id \
                             LEFT JOIN {mem} m ON m.id = mt.membership_id AND m.removed_at IS NULL \
                             WHERE {} \
                             GROUP BY t.id ORDER BY t.name, t.id",
                            not_internal("t")
                        ),
                        &[&POLICY_PERMISSIONS],
                    )
                    .await?;

                let internal_rows = if is_admin {
                    tx.tx
                        .query(
                            &format!(
                                "SELECT id, name FROM {teams_tbl} WHERE name IN ('_admin', '_everyone')"
                            ),
                            &[],
                        )
                        .await?
                } else {
                    Vec::new()
                };

                let table_rows = if is_admin {
                    tx.tx
                        .query(
                            &format!(
                                "SELECT id, display_name AS name, owning_team_id FROM {cat} \
                                 WHERE archived_at IS NULL ORDER BY display_name, id"
                            ),
                            &[],
                        )
                        .await?
                } else {
                    Vec::new()
                };

                let grant_rows = if is_admin {
                    tx.tx
                        .query(
                            &format!(
                                "SELECT g.team_id, g.asset_id, g.permission, {owned_sql} AS owned \
                                 FROM {grants_tbl} g WHERE g.permission = ANY($1::text[]) \
                                 ORDER BY g.team_id, g.asset_id, g.permission"
                            ),
                            &[&POLICY_PERMISSIONS],
                        )
                        .await?
                } else {
                    Vec::new()
                };

                let person_grant_rows =
                    if is_admin && table_person_grants_installed(&*tx.tx, &schema).await? {
                        let pg_tbl = qualified_table(&schema, "tf_table_person_grants");
                        tx.tx
                            .query(
                                &format!(
                                    "SELECT g.membership_id, g.asset_id, g.permission, {owned_sql} AS owned \
                                     FROM {pg_tbl} g \
                                     JOIN {mem} m ON m.id = g.membership_id AND m.removed_at IS NULL \
                                     WHERE g.permission = ANY($1::text[]) \
                                     ORDER BY g.membership_id, g.asset_id, g.permission"
                                ),
                                &[&POLICY_PERMISSIONS],
                            )
                            .await?
                    } else {
                        Vec::new()
                    };

                // Compute per-team canLeave for the actor.
                let mut teams_out = Vec::with_capacity(team_rows.len());
                let mut team_names = Vec::new();
                for r in &team_rows {
                    let tid: Uuid = r.get("id");
                    let tname: String = r.get("name");
                    let desc: String = r.get("description");
                    let member_ids: Vec<Uuid> = r.get("membership_ids");
                    let manager_ids: Vec<Uuid> = r.get("manager_ids");
                    let policy_count: i32 = r.get("policy_count");
                    let is_in_team = member_ids.contains(&actor.id);
                    let is_mgr = manager_ids.contains(&actor.id);
                    let can_manage = is_admin || is_mgr;
                    let can_leave = is_in_team
                        && !(is_mgr && manager_ids.len() == 1)
                        && !departure_needs_manager_handoff(
                            &*tx.tx,
                            &schema,
                            ManagerDeparture::Enrollment {
                                membership_id: actor.id,
                                team_id: tid,
                            },
                        )
                        .await?;
                    team_names.push(json!({ "id": tid, "name": tname }));
                    teams_out.push(json!({
                        "id": tid,
                        "name": tname,
                        "description": desc,
                        "membershipIds": member_ids,
                        "managerIds": manager_ids,
                        "canManage": can_manage,
                        "canLeave": can_leave,
                        "policyCount": policy_count,
                    }));
                }

                let mut admin_team_id: Option<Uuid> = None;
                let mut everyone_team_id: Option<Uuid> = None;
                for r in &internal_rows {
                    let id: Uuid = r.get("id");
                    let name: String = r.get("name");
                    if name == "_admin" {
                        admin_team_id = Some(id);
                    } else if name == "_everyone" {
                        everyone_team_id = Some(id);
                    }
                    team_names.push(json!({ "id": id, "name": name }));
                }

                let members_raw: Vec<(Uuid, String, String, Option<Uuid>)> = members_rows
                    .iter()
                    .map(|r| {
                        (
                            r.get("id"),
                            r.get("user_id"),
                            r.get("role"),
                            r.get("workspace_member_id"),
                        )
                    })
                    .collect();

                let tables_out: Vec<Value> = table_rows
                    .iter()
                    .map(|r| {
                        json!({
                            "id": r.get::<_, Uuid>("id"),
                            "name": r.get::<_, String>("name"),
                            "owningTeamId": r.get::<_, Uuid>("owning_team_id"),
                        })
                    })
                    .collect();

                let grants_out: Vec<Value> = grant_rows
                    .iter()
                    .map(|r| {
                        let target = target_from_row(
                            r.get("asset_id"),
                            r.get("permission"),
                            r.get("owned"),
                        );
                        json!({
                            "teamId": r.get::<_, Uuid>("team_id"),
                            "target": target,
                        })
                    })
                    .collect();

                let person_grants_out: Vec<Value> = person_grant_rows
                    .iter()
                    .map(|r| {
                        let target = target_from_row(
                            r.get("asset_id"),
                            r.get("permission"),
                            r.get("owned"),
                        );
                        json!({
                            "membershipId": r.get::<_, Uuid>("membership_id"),
                            "target": target,
                        })
                    })
                    .collect();

                let table_team_ids: Vec<Uuid> = if is_admin {
                    let mut ids: Vec<Uuid> = team_rows.iter().map(|r| r.get("id")).collect();
                    if let Some(a) = admin_team_id {
                        ids.push(a);
                    }
                    if let Some(e) = everyone_team_id {
                        ids.push(e);
                    }
                    ids
                } else {
                    team_rows
                        .iter()
                        .filter(|r| {
                            let mids: Vec<Uuid> = r.get("membership_ids");
                            mids.contains(&actor.id)
                        })
                        .map(|r| r.get("id"))
                        .collect()
                };

                Ok::<_, GovernanceError>((
                    actor.id,
                    is_admin,
                    members_raw,
                    teams_out,
                    table_team_ids,
                    admin_team_id,
                    everyone_team_id,
                    tables_out,
                    grants_out,
                    team_names,
                    person_grants_out,
                ))
            })
        })
        .await?;

    let (
        actor_membership_id,
        is_admin,
        members_raw,
        teams_out,
        table_team_ids,
        admin_team_id,
        everyone_team_id,
        tables_out,
        grants_out,
        team_names,
        person_grants_out,
    ) = raw;

    let user_ids: Vec<String> = members_raw.iter().map(|(_, u, _, _)| u.clone()).collect();
    let profiles = load_profiles(pool, &user_ids).await?;

    let mut members_out = Vec::new();
    let mut directory_out = Vec::new();
    for (id, uid, role, ws_member_id) in members_raw {
        let Some(p) = profiles.get(&uid) else {
            continue;
        };
        if is_admin {
            members_out.push(json!({
                "id": id,
                "userId": uid,
                "role": role,
                "name": p.name,
                "email": p.email,
            }));
        }
        directory_out.push(json!({
            "id": id,
            "name": p.name,
            "email": p.email,
            "image": p.image,
            "role": role,
            "workspaceMemberId": ws_member_id,
        }));
    }

    Ok(Json(json!({
        "actorMembershipId": actor_membership_id,
        "members": members_out,
        "teams": teams_out,
        "directory": directory_out,
        "tableTeamIds": table_team_ids,
        "adminTeamId": admin_team_id,
        "everyoneTeamId": everyone_team_id,
        "tables": tables_out,
        "grants": grants_out,
        "teamNames": team_names,
        "personGrants": person_grants_out,
    })))
}

/// 2. `GET /v1/workspaces/{workspaceId}/governance/me`
async fn get_own_membership(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Result<Json<Value>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let runtime = state.runtime()?;

    let payload = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Read, true, None).await;
                let actor = require_workspace_member(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;

                let teams_tbl = qualified_table(&schema, "tf_teams");
                let mt = qualified_table(&schema, "tf_member_teams");
                let mem = qualified_table(&schema, "tf_memberships");

                let team_rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT t.id, t.name, mt.role FROM {teams_tbl} t \
                             JOIN {mt} mt ON mt.team_id = t.id \
                             WHERE mt.membership_id = $1 AND {} ORDER BY t.name, t.id",
                            not_internal("t")
                        ),
                        &[&actor.id],
                    )
                    .await?;
                let admin_row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT t.id FROM {teams_tbl} t JOIN {mt} mt ON mt.team_id = t.id \
                             WHERE mt.membership_id = $1 AND t.name = '_admin'"
                        ),
                        &[&actor.id],
                    )
                    .await?;
                let admin_team_id: Option<Uuid> = admin_row.map(|r| r.get("id"));

                let is_admin = actor.role == WorkspaceRole::Admin;
                let other_admin = if is_admin {
                    tx.tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {mem} WHERE role = 'admin' AND removed_at IS NULL AND id <> $1 LIMIT 1"
                            ),
                            &[&actor.id],
                        )
                        .await?
                        .is_some()
                } else {
                    true
                };
                let can_leave = other_admin
                    && !is_final_team_manager(&*tx.tx, &schema, actor.id, None).await?
                    && !departure_needs_manager_handoff(
                        &*tx.tx,
                        &schema,
                        ManagerDeparture::Member {
                            membership_id: actor.id,
                        },
                    )
                    .await?;

                let teams: Vec<Value> = team_rows
                    .iter()
                    .map(|r| {
                        json!({
                            "id": r.get::<_, Uuid>("id"),
                            "name": r.get::<_, String>("name"),
                            "role": r.get::<_, String>("role"),
                        })
                    })
                    .collect();

                Ok::<_, GovernanceError>(json!({
                    "membershipId": actor.id,
                    "role": if is_admin { "admin" } else { "member" },
                    "teams": teams,
                    "adminTeamId": admin_team_id,
                    "capabilities": {
                        "manageGovernance": is_admin,
                        "canLeave": can_leave,
                    },
                }))
            })
        })
        .await?;

    Ok(Json(payload))
}

/// 3. `GET /v1/workspaces/{workspaceId}/governance/directory`
async fn get_directory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Result<Json<Value>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let pool = state.pool.as_ref().ok_or(GovernanceError::Unavailable)?;
    let runtime = state.runtime()?;

    let rows = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Read, true, None).await;
                require_workspace_member(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;

                let mem = qualified_table(&schema, "tf_memberships");
                let accts = qualified_table(&schema, "tf_workspace_member_accounts");
                let rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT m.id, m.user_id, m.role, a.member_id AS workspace_member_id \
                             FROM {mem} m LEFT JOIN {accts} a ON a.membership_id = m.id \
                             WHERE m.removed_at IS NULL ORDER BY m.created_at, m.id"
                        ),
                        &[],
                    )
                    .await?;
                Ok::<_, GovernanceError>(
                    rows.into_iter()
                        .map(|r| {
                            (
                                r.get::<_, Uuid>("id"),
                                r.get::<_, String>("user_id"),
                                r.get::<_, String>("role"),
                                r.get::<_, Option<Uuid>>("workspace_member_id"),
                            )
                        })
                        .collect::<Vec<_>>(),
                )
            })
        })
        .await?;

    let user_ids: Vec<String> = rows.iter().map(|(_, u, _, _)| u.clone()).collect();
    let profiles = load_profiles(pool, &user_ids).await?;
    let members: Vec<Value> = rows
        .into_iter()
        .filter_map(|(id, uid, role, ws_member_id)| {
            let p = profiles.get(&uid)?;
            Some(json!({
                "id": id,
                "name": p.name,
                "email": p.email,
                "image": p.image,
                "role": role,
                "workspaceMemberId": ws_member_id,
            }))
        })
        .collect();

    Ok(Json(json!({ "members": members })))
}

/// 4. `PUT /v1/workspaces/{workspaceId}/governance/members/{membershipId}/role`
async fn set_member_role(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, membership_id_raw)): Path<(String, String)>,
    Json(body): Json<MemberRoleBody>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let membership_id = parse_uuid(&membership_id_raw)?;
    if !matches!(body.role.as_str(), "admin" | "member") {
        return Err(GovernanceError::InvalidRequest);
    }
    let runtime = state.runtime()?;

    runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let role = body.role.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;

                let (_, _, cur_role) = active_member_row(&*tx.tx, &schema, membership_id).await?;
                let mem = qualified_table(&schema, "tf_memberships");
                let mt = qualified_table(&schema, "tf_member_teams");
                let teams_tbl = qualified_table(&schema, "tf_teams");

                if cur_role == "admin" && role == "member" {
                    let other = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {mem} WHERE role = 'admin' AND removed_at IS NULL AND id <> $1 LIMIT 1"
                            ),
                            &[&membership_id],
                        )
                        .await?;
                    if other.is_none() {
                        return Err(GovernanceError::Conflict("final-admin"));
                    }
                }

                tx.tx
                    .execute(
                        &format!("UPDATE {mem} SET role = $2 WHERE id = $1"),
                        &[&membership_id, &role],
                    )
                    .await?;
                if role == "admin" {
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {mt} (membership_id, team_id) \
                                 SELECT $1, id FROM {teams_tbl} WHERE name = '_admin' \
                                 ON CONFLICT DO NOTHING"
                            ),
                            &[&membership_id],
                        )
                        .await?;
                } else {
                    tx.tx
                        .execute(
                            &format!(
                                "DELETE FROM {mt} WHERE membership_id = $1 \
                                 AND team_id = (SELECT id FROM {teams_tbl} WHERE name = '_admin')"
                            ),
                            &[&membership_id],
                        )
                        .await?;
                }

                audit_log(
                    &*tx.tx,
                    &schema,
                    actor.id,
                    &format!("member.role.{role}"),
                    &membership_id.to_string(),
                )
                .await?;
                if cur_role != role {
                    let _ = record_recommendation_change(
                        &*tx.tx,
                        &schema,
                        common_version,
                        "governance",
                        &membership_id.to_string(),
                        &[membership_id],
                        true,
                    )
                    .await;
                }
                Ok::<_, GovernanceError>(())
            })
        })
        .await?;

    Ok(Json(GovernanceSuccess { ok: true }))
}

async fn remove_membership_tx<C: GenericClient>(
    client: &C,
    schema: &str,
    common_version: i32,
    actor_membership_id: Uuid,
    target_membership_id: Uuid,
    audit_action: &str,
) -> Result<String, GovernanceError> {
    let (_, target_user_id, target_role) =
        active_member_row(client, schema, target_membership_id).await?;
    let mem = qualified_table(schema, "tf_memberships");
    let mt = qualified_table(schema, "tf_member_teams");
    let accts = qualified_table(schema, "tf_workspace_member_accounts");

    if target_role == "admin" {
        let other = client
            .query_opt(
                &format!(
                    "SELECT id FROM {mem} WHERE role = 'admin' AND removed_at IS NULL AND id <> $1 LIMIT 1"
                ),
                &[&target_membership_id],
            )
            .await?;
        if other.is_none() {
            return Err(GovernanceError::Conflict("final-admin"));
        }
    }
    protect_final_team_manager(client, schema, target_membership_id, None).await?;
    protect_manager_handoff(
        client,
        schema,
        ManagerDeparture::Member {
            membership_id: target_membership_id,
        },
    )
    .await?;

    client
        .execute(
            &format!("UPDATE {mem} SET removed_at = clock_timestamp() WHERE id = $1"),
            &[&target_membership_id],
        )
        .await?;
    client
        .execute(
            &format!("DELETE FROM {mt} WHERE membership_id = $1"),
            &[&target_membership_id],
        )
        .await?;
    if table_person_grants_installed(client, schema).await? {
        let pg_tbl = qualified_table(schema, "tf_table_person_grants");
        client
            .execute(
                &format!("DELETE FROM {pg_tbl} WHERE membership_id = $1"),
                &[&target_membership_id],
            )
            .await?;
    }

    let linked = client
        .query_opt(
            &format!("SELECT member_id FROM {accts} WHERE membership_id = $1"),
            &[&target_membership_id],
        )
        .await?;
    if let Some(l) = linked {
        let mid: Uuid = l.get("member_id");
        let _ = refresh_workspace_member_access(client, schema, mid).await?;
    }

    audit_log(
        client,
        schema,
        actor_membership_id,
        audit_action,
        &target_membership_id.to_string(),
    )
    .await?;
    let remaining = active_recommendation_members(client, schema).await?;
    let _ = record_recommendation_change(
        client,
        schema,
        common_version,
        "governance",
        &target_membership_id.to_string(),
        &remaining,
        true,
    )
    .await;
    Ok(target_user_id)
}

/// 5. `DELETE /v1/workspaces/{workspaceId}/governance/members/{membershipId}`
async fn remove_member(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, membership_id_raw)): Path<(String, String)>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let membership_id = parse_uuid(&membership_id_raw)?;
    let runtime = state.runtime()?;

    let removed_user_id = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;
                remove_membership_tx(
                    &*tx.tx,
                    &schema,
                    common_version,
                    actor.id,
                    membership_id,
                    "member.remove",
                )
                .await
            })
        })
        .await?;

    if let Some(pool) = state.pool.as_ref()
        && let Ok(cp) = pool.get().await
    {
        let _ = cp
            .execute(
                "DELETE FROM app.workspace_memberships WHERE workspace_id = $1 AND user_id = $2",
                &[&workspace_id, &removed_user_id],
            )
            .await;
    }

    Ok(Json(GovernanceSuccess { ok: true }))
}

/// 6. `POST /v1/workspaces/{workspaceId}/governance/leave`
async fn leave_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let runtime = state.runtime()?;

    let removed_user_id = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_member(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;
                remove_membership_tx(
                    &*tx.tx,
                    &schema,
                    common_version,
                    actor.id,
                    actor.id,
                    "member.leave",
                )
                .await
            })
        })
        .await?;

    if let Some(pool) = state.pool.as_ref()
        && let Ok(cp) = pool.get().await
    {
        let _ = cp
            .execute(
                "DELETE FROM app.workspace_memberships WHERE workspace_id = $1 AND user_id = $2",
                &[&workspace_id, &removed_user_id],
            )
            .await;
    }

    Ok(Json(GovernanceSuccess { ok: true }))
}

/// 7. `PUT /v1/workspaces/{workspaceId}/governance/teams/{teamId}`
async fn create_team(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, team_id_raw)): Path<(String, String)>,
    Json(body): Json<TeamInputBody>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let team_id = parse_uuid(&team_id_raw)?;
    let (name, description) = validate_team_fields(&body.name, &body.description)?;
    let runtime = state.runtime()?;

    runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let name_c = name.clone();
            let desc_c = description.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_member(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;

                let retired = qualified_table(&schema, "tf_retired_teams");
                if tx
                    .tx
                    .query_opt(
                        &format!("SELECT id FROM {retired} WHERE id = $1"),
                        &[&team_id],
                    )
                    .await?
                    .is_some()
                {
                    return Err(GovernanceError::Conflict("team-id-retired"));
                }

                let teams = qualified_table(&schema, "tf_teams");
                let inserted = tx
                    .tx
                    .query_opt(
                        &format!(
                            "INSERT INTO {teams} (id, name, description, creator_membership_id) \
                             VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING RETURNING id"
                        ),
                        &[&team_id, &name_c, &desc_c, &actor.id],
                    )
                    .await?;
                if inserted.is_none() {
                    let existing = tx
                        .tx
                        .query_one(
                            &format!("SELECT name, description FROM {teams} WHERE id = $1"),
                            &[&team_id],
                        )
                        .await?;
                    let ex_name: String = existing.get("name");
                    let ex_desc: String = existing.get("description");
                    if ex_name != name_c || ex_desc != desc_c {
                        return Err(GovernanceError::Conflict("team-id-conflict"));
                    }
                } else {
                    let mt = qualified_table(&schema, "tf_member_teams");
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {mt} (team_id, membership_id, role) \
                                 VALUES ($1, $2, 'manager')"
                            ),
                            &[&team_id, &actor.id],
                        )
                        .await?;
                    audit_log(
                        &*tx.tx,
                        &schema,
                        actor.id,
                        "team.create",
                        &team_id.to_string(),
                    )
                    .await?;
                    let _ = record_recommendation_change(
                        &*tx.tx,
                        &schema,
                        common_version,
                        "governance",
                        &team_id.to_string(),
                        &[actor.id],
                        false,
                    )
                    .await;
                }
                Ok::<_, GovernanceError>(())
            })
        })
        .await?;

    Ok(Json(GovernanceSuccess { ok: true }))
}

/// 8. `PUT /v1/workspaces/{workspaceId}/governance/teams/{teamId}/name`
async fn rename_team(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, team_id_raw)): Path<(String, String)>,
    Json(body): Json<TeamUpdateBody>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let team_id = parse_uuid(&team_id_raw)?;
    let (name, description) = validate_team_fields(&body.name, &body.description)?;
    let runtime = state.runtime()?;

    runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let name_c = name.clone();
            let desc_c = description.clone();
            let exp_name = body.expected.name.clone();
            let exp_desc = body.expected.description.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor_id =
                    require_team_administration(&*tx.tx, &schema, &user_id, team_id).await?;
                let teams = qualified_table(&schema, "tf_teams");
                let updated = tx
                    .tx
                    .query_opt(
                        &format!(
                            "UPDATE {teams} SET name = $2, description = $3 \
                             WHERE id = $1 AND name = $4 AND description = $5 RETURNING id"
                        ),
                        &[&team_id, &name_c, &desc_c, &exp_name, &exp_desc],
                    )
                    .await?;
                if updated.is_none() {
                    let matching = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {teams} WHERE id = $1 AND name = $2 AND description = $3"
                            ),
                            &[&team_id, &name_c, &desc_c],
                        )
                        .await?;
                    if matching.is_some() {
                        return Ok(());
                    }
                    return Err(GovernanceError::Conflict("team-details-conflict"));
                }
                audit_log(
                    &*tx.tx,
                    &schema,
                    actor_id,
                    "team.rename",
                    &team_id.to_string(),
                )
                .await?;
                Ok::<_, GovernanceError>(())
            })
        })
        .await?;

    Ok(Json(GovernanceSuccess { ok: true }))
}

/// 9. `DELETE /v1/workspaces/{workspaceId}/governance/teams/{teamId}`
async fn delete_team(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, team_id_raw)): Path<(String, String)>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let team_id = parse_uuid(&team_id_raw)?;
    let runtime = state.runtime()?;

    runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor_id =
                    require_team_administration(&*tx.tx, &schema, &user_id, team_id).await?;
                let affected = team_member_ids(&*tx.tx, &schema, team_id).await?;

                let cat = qualified_table(&schema, "tf_table_catalog");
                if let Some(owned) = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT archived_at IS NOT NULL AS archived FROM {cat} \
                             WHERE owning_team_id = $1 ORDER BY archived_at IS NOT NULL LIMIT 1"
                        ),
                        &[&team_id],
                    )
                    .await?
                {
                    let archived: bool = owned.get("archived");
                    return Err(GovernanceError::Conflict(if archived {
                        "team-owns-archived-tables"
                    } else {
                        "team-owns-tables"
                    }));
                }

                protect_manager_handoff(&*tx.tx, &schema, ManagerDeparture::Team { team_id })
                    .await?;

                let agents = qualified_table(&schema, "tf_agents");
                if tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id FROM {agents} WHERE owning_team_id = $1 AND deleted_at IS NULL LIMIT 1"
                        ),
                        &[&team_id],
                    )
                    .await?
                    .is_some()
                {
                    return Err(GovernanceError::Conflict("team-owns-agents"));
                }

                let agent_teams = qualified_table(&schema, "tf_agent_teams");
                let agent_grants = qualified_table(&schema, "tf_agent_grants");
                tx.tx
                    .execute(
                        &format!(
                            "UPDATE {agents} SET policy_version = policy_version + 1 \
                             WHERE id IN (SELECT agent_id FROM {agent_teams} WHERE team_id = $1 \
                                          UNION SELECT agent_id FROM {agent_grants} WHERE team_id = $1)"
                        ),
                        &[&team_id],
                    )
                    .await?;
                tx.tx
                    .execute(
                        &format!("DELETE FROM {agent_teams} WHERE team_id = $1"),
                        &[&team_id],
                    )
                    .await?;

                let integrations = qualified_table(&schema, "tf_integrations");
                let has_int: Option<String> = tx
                    .tx
                    .query_one("SELECT to_regclass($1)::text AS rel", &[&integrations])
                    .await?
                    .get("rel");
                if has_int.is_some() {
                    if tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {integrations} WHERE owning_team_id = $1 AND deleted_at IS NULL LIMIT 1"
                            ),
                            &[&team_id],
                        )
                        .await?
                        .is_some()
                    {
                        return Err(GovernanceError::Conflict("team-owns-integrations"));
                    }
                    let ig = qualified_table(&schema, "tf_integration_grants");
                    let isg = qualified_table(&schema, "tf_integration_source_grants");
                    let icg = qualified_table(&schema, "tf_integration_creation_grants");
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {integrations} SET grants_version = grants_version + 1 \
                                 WHERE id IN (SELECT integration_id FROM {ig} WHERE team_id = $1 \
                                              UNION SELECT integration_id FROM {isg} WHERE team_id = $1)"
                            ),
                            &[&team_id],
                        )
                        .await?;
                    tx.tx
                        .execute(&format!("DELETE FROM {ig} WHERE team_id = $1"), &[&team_id])
                        .await?;
                    tx.tx
                        .execute(&format!("DELETE FROM {isg} WHERE team_id = $1"), &[&team_id])
                        .await?;
                    tx.tx
                        .execute(
                            &format!(
                                "DELETE FROM {icg} WHERE team_id = $1 OR owning_team_id = $1"
                            ),
                            &[&team_id],
                        )
                        .await?;
                }

                let grants = qualified_table(&schema, "tf_grants");
                tx.tx
                    .execute(
                        &format!(
                            "DELETE FROM {grants} WHERE team_id = $1 OR (asset_id = $1 AND permission = ANY($2::text[]))"
                        ),
                        &[&team_id, &POLICY_PERMISSIONS],
                    )
                    .await?;
                if table_person_grants_installed(&*tx.tx, &schema).await? {
                    let pg_tbl = qualified_table(&schema, "tf_table_person_grants");
                    tx.tx
                        .execute(
                            &format!("DELETE FROM {pg_tbl} WHERE asset_id = $1"),
                            &[&team_id],
                        )
                        .await?;
                }
                let mt = qualified_table(&schema, "tf_member_teams");
                tx.tx
                    .execute(&format!("DELETE FROM {mt} WHERE team_id = $1"), &[&team_id])
                    .await?;
                let retired = qualified_table(&schema, "tf_retired_teams");
                tx.tx
                    .execute(
                        &format!("INSERT INTO {retired} (id) VALUES ($1) ON CONFLICT DO NOTHING"),
                        &[&team_id],
                    )
                    .await?;
                let teams = qualified_table(&schema, "tf_teams");
                tx.tx
                    .execute(&format!("DELETE FROM {teams} WHERE id = $1"), &[&team_id])
                    .await?;

                audit_log(
                    &*tx.tx,
                    &schema,
                    actor_id,
                    "team.delete",
                    &team_id.to_string(),
                )
                .await?;
                let _ = record_recommendation_change(
                    &*tx.tx,
                    &schema,
                    common_version,
                    "governance",
                    &team_id.to_string(),
                    &affected,
                    true,
                )
                .await;
                Ok::<_, GovernanceError>(())
            })
        })
        .await?;

    Ok(Json(GovernanceSuccess { ok: true }))
}

/// 10. `POST /v1/workspaces/{workspaceId}/governance/teams/{teamId}/leave`
async fn leave_team(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, team_id_raw)): Path<(String, String)>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let team_id = parse_uuid(&team_id_raw)?;
    let runtime = state.runtime()?;

    runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_member(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;
                team_exists(&*tx.tx, &schema, team_id, false).await?;
                protect_final_team_manager(&*tx.tx, &schema, actor.id, Some(team_id)).await?;
                protect_manager_handoff(
                    &*tx.tx,
                    &schema,
                    ManagerDeparture::Enrollment {
                        membership_id: actor.id,
                        team_id,
                    },
                )
                .await?;

                let mt = qualified_table(&schema, "tf_member_teams");
                let removed = tx
                    .tx
                    .execute(
                        &format!("DELETE FROM {mt} WHERE team_id = $1 AND membership_id = $2"),
                        &[&team_id, &actor.id],
                    )
                    .await?;
                audit_log(
                    &*tx.tx,
                    &schema,
                    actor.id,
                    "team.leave",
                    &team_id.to_string(),
                )
                .await?;
                if removed > 0 {
                    let _ = record_recommendation_change(
                        &*tx.tx,
                        &schema,
                        common_version,
                        "governance",
                        &team_id.to_string(),
                        &[actor.id],
                        true,
                    )
                    .await;
                }
                Ok::<_, GovernanceError>(())
            })
        })
        .await?;

    Ok(Json(GovernanceSuccess { ok: true }))
}

/// 11. `PUT /v1/workspaces/{workspaceId}/governance/teams/{teamId}/members/{membershipId}/role`
async fn set_team_role(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, team_id_raw, membership_id_raw)): Path<(String, String, String)>,
    Json(body): Json<TeamRoleBody>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let team_id = parse_uuid(&team_id_raw)?;
    let membership_id = parse_uuid(&membership_id_raw)?;
    if !matches!(body.role.as_str(), "member" | "manager") {
        return Err(GovernanceError::InvalidRequest);
    }
    let runtime = state.runtime()?;

    runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let role = body.role.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor_id =
                    require_team_administration(&*tx.tx, &schema, &user_id, team_id).await?;
                active_member_row(&*tx.tx, &schema, membership_id).await?;

                let mt = qualified_table(&schema, "tf_member_teams");
                let prev = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT role FROM {mt} WHERE team_id = $1 AND membership_id = $2"
                        ),
                        &[&team_id, &membership_id],
                    )
                    .await?
                    .map(|r| r.get::<_, String>("role"));

                if role == "member" {
                    protect_final_team_manager(&*tx.tx, &schema, membership_id, Some(team_id))
                        .await?;
                }
                let updated = tx
                    .tx
                    .query_opt(
                        &format!(
                            "UPDATE {mt} SET role = $3 WHERE team_id = $1 AND membership_id = $2 RETURNING team_id"
                        ),
                        &[&team_id, &membership_id, &role],
                    )
                    .await?;
                if updated.is_none() {
                    return Err(GovernanceError::NotFound);
                }
                audit_log(
                    &*tx.tx,
                    &schema,
                    actor_id,
                    &format!("team.role.{role}"),
                    &team_id.to_string(),
                )
                .await?;
                if prev.as_deref() != Some(role.as_str()) {
                    let _ = record_recommendation_change(
                        &*tx.tx,
                        &schema,
                        common_version,
                        "governance",
                        &team_id.to_string(),
                        &[membership_id],
                        true,
                    )
                    .await;
                }
                Ok::<_, GovernanceError>(())
            })
        })
        .await?;

    Ok(Json(GovernanceSuccess { ok: true }))
}

/// 12. `PUT /v1/workspaces/{workspaceId}/governance/teams/{teamId}/members/{membershipId}`
async fn set_team_enrollment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, team_id_raw, membership_id_raw)): Path<(String, String, String)>,
    Json(body): Json<EnrollmentBody>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let team_id = parse_uuid(&team_id_raw)?;
    let membership_id = parse_uuid(&membership_id_raw)?;
    let enrolled = body.enrolled;
    let runtime = state.runtime()?;

    runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor_id =
                    require_team_administration(&*tx.tx, &schema, &user_id, team_id).await?;
                active_member_row(&*tx.tx, &schema, membership_id).await?;
                if !enrolled {
                    protect_final_team_manager(&*tx.tx, &schema, membership_id, Some(team_id))
                        .await?;
                    protect_manager_handoff(
                        &*tx.tx,
                        &schema,
                        ManagerDeparture::Enrollment {
                            membership_id,
                            team_id,
                        },
                    )
                    .await?;
                }
                let mt = qualified_table(&schema, "tf_member_teams");
                let changed = if enrolled {
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {mt} (team_id, membership_id) VALUES ($1, $2) ON CONFLICT DO NOTHING"
                            ),
                            &[&team_id, &membership_id],
                        )
                        .await?
                } else {
                    tx.tx
                        .execute(
                            &format!(
                                "DELETE FROM {mt} WHERE team_id = $1 AND membership_id = $2"
                            ),
                            &[&team_id, &membership_id],
                        )
                        .await?
                };
                audit_log(
                    &*tx.tx,
                    &schema,
                    actor_id,
                    if enrolled {
                        "team.enroll"
                    } else {
                        "team.unenroll"
                    },
                    &membership_id.to_string(),
                )
                .await?;
                if changed > 0 {
                    let _ = record_recommendation_change(
                        &*tx.tx,
                        &schema,
                        common_version,
                        "governance",
                        &team_id.to_string(),
                        &[membership_id],
                        true,
                    )
                    .await;
                }
                Ok::<_, GovernanceError>(())
            })
        })
        .await?;

    Ok(Json(GovernanceSuccess { ok: true }))
}

/// 13. `PUT /v1/workspaces/{workspaceId}/governance/grants`
async fn set_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Json(body): Json<GrantInputBody>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let team_id = parse_uuid(&body.team_id)?;
    body.target.validate()?;
    let runtime = state.runtime()?;

    runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let target = body.target.clone();
            let granted = body.granted;
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;
                team_exists(&*tx.tx, &schema, team_id, true).await?;
                if scope_name(&*tx.tx, &schema, &target.scope()).await?.is_none() {
                    return Err(GovernanceError::NotFound);
                }

                let grants = qualified_table(&schema, "tf_grants");
                let asset_id = target.asset_id();
                let perm = target.permission();
                let changed = if granted {
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {grants} (team_id, asset_id, permission) \
                                 VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                            ),
                            &[&team_id, &asset_id, &perm],
                        )
                        .await?
                } else {
                    tx.tx
                        .execute(
                            &format!(
                                "DELETE FROM {grants} WHERE team_id = $1 AND asset_id = $2 AND permission = $3"
                            ),
                            &[&team_id, &asset_id, &perm],
                        )
                        .await?
                };
                audit_log(
                    &*tx.tx,
                    &schema,
                    actor.id,
                    if granted { "grant.add" } else { "grant.remove" },
                    &asset_id.to_string(),
                )
                .await?;
                if changed > 0 {
                    let members = team_member_ids(&*tx.tx, &schema, team_id).await?;
                    let _ = record_recommendation_change(
                        &*tx.tx,
                        &schema,
                        common_version,
                        "governance",
                        &asset_id.to_string(),
                        &members,
                        true,
                    )
                    .await;
                }
                Ok::<_, GovernanceError>(())
            })
        })
        .await?;

    Ok(Json(GovernanceSuccess { ok: true }))
}

/// 14. `PUT /v1/workspaces/{workspaceId}/governance/policies`
async fn set_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Json(body): Json<PolicyInputBody>,
) -> Result<Json<Value>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    validate_policy_permissions(&body.scope, &body.permissions)?;
    let runtime = state.runtime()?;

    let (added, removed) = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let subject = body.subject;
            let scope = body.scope.clone();
            let desired: Vec<String> = body.permissions.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;

                let (relation, subject_col, subject_id, affected) = match subject {
                    PolicySubject::Team { id } => {
                        team_exists(&*tx.tx, &schema, id, true).await?;
                        let members = team_member_ids(&*tx.tx, &schema, id).await?;
                        (qualified_table(&schema, "tf_grants"), "team_id", id, members)
                    }
                    PolicySubject::Member { id } => {
                        if !table_person_grants_installed(&*tx.tx, &schema).await? {
                            return Err(GovernanceError::Conflict("person-grants-unavailable"));
                        }
                        active_member_row(&*tx.tx, &schema, id).await?;
                        (
                            qualified_table(&schema, "tf_table_person_grants"),
                            "membership_id",
                            id,
                            vec![id],
                        )
                    }
                };

                if scope_name(&*tx.tx, &schema, &scope).await?.is_none() {
                    return Err(GovernanceError::NotFound);
                }

                let asset_id = scope.id();
                let allowed_for_scope: &[&str] = match scope {
                    PolicyScope::Collection { .. } => &["table.create"],
                    PolicyScope::Table { .. } | PolicyScope::Owned { .. } => {
                        TABLE_GRANT_PERMISSIONS
                    }
                };

                let cur_rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT permission FROM {relation} \
                             WHERE {subject_col} = $1 AND asset_id = $2 AND permission = ANY($3::text[])"
                        ),
                        &[&subject_id, &asset_id, &allowed_for_scope],
                    )
                    .await?;
                let current: BTreeSet<String> =
                    cur_rows.into_iter().map(|r| r.get("permission")).collect();
                let desired_set: BTreeSet<String> = desired.iter().cloned().collect();

                let added: Vec<String> = desired
                    .iter()
                    .filter(|p| !current.contains(*p))
                    .cloned()
                    .collect();
                let removed: Vec<String> = current
                    .iter()
                    .filter(|p| !desired_set.contains(*p))
                    .cloned()
                    .collect();

                for p in &added {
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {relation} ({subject_col}, asset_id, permission) \
                                 VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                            ),
                            &[&subject_id, &asset_id, p],
                        )
                        .await?;
                }
                for p in &removed {
                    tx.tx
                        .execute(
                            &format!(
                                "DELETE FROM {relation} \
                                 WHERE {subject_col} = $1 AND asset_id = $2 AND permission = $3"
                            ),
                            &[&subject_id, &asset_id, p],
                        )
                        .await?;
                }

                if !added.is_empty() || !removed.is_empty() {
                    audit_log(
                        &*tx.tx,
                        &schema,
                        actor.id,
                        "policy.set",
                        &asset_id.to_string(),
                    )
                    .await?;
                    let _ = record_recommendation_change(
                        &*tx.tx,
                        &schema,
                        common_version,
                        "governance",
                        &asset_id.to_string(),
                        &affected,
                        true,
                    )
                    .await;
                }
                Ok::<_, GovernanceError>((added, removed))
            })
        })
        .await?;

    Ok(Json(json!({ "added": added, "removed": removed })))
}

/// 15. `GET /v1/workspaces/{workspaceId}/governance/members/{membershipId}/access`
async fn get_member_access(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, membership_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let membership_id = parse_uuid(&membership_id_raw)?;
    let pool = state.pool.as_ref().ok_or(GovernanceError::Unavailable)?;
    let runtime = state.runtime()?;

    let data = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Read, true, None).await;
                let viewer = require_workspace_member(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;
                let admin = viewer.role == WorkspaceRole::Admin;
                if !admin && membership_id != viewer.id {
                    return Err(GovernanceError::NotFound);
                }

                let (mid, m_user_id, m_role) =
                    active_member_row(&*tx.tx, &schema, membership_id).await?;
                let mt = qualified_table(&schema, "tf_member_teams");
                let teams_tbl = qualified_table(&schema, "tf_teams");
                let grants_tbl = qualified_table(&schema, "tf_grants");
                let cat = qualified_table(&schema, "tf_table_catalog");
                let mem = qualified_table(&schema, "tf_memberships");
                let accts = qualified_table(&schema, "tf_workspace_member_accounts");

                let team_rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT t.id, t.name, mt.role, own.role AS viewer_role \
                             FROM {mt} mt \
                             JOIN {teams_tbl} t ON t.id = mt.team_id \
                             LEFT JOIN {mt} own ON own.team_id = t.id AND own.membership_id = $2 \
                             WHERE mt.membership_id = $1 AND {} ORDER BY t.name, t.id",
                            not_internal("t")
                        ),
                        &[&membership_id, &viewer.id],
                    )
                    .await?;

                let scope_cols = "CASE WHEN g.permission = 'table.create' THEN 'collection' \
                                       WHEN dt.id IS NOT NULL THEN 'owned' ELSE 'table' END AS kind, \
                                  COALESCE(c.display_name, dt.name) AS scope_name";
                let scope_joins = format!(
                    "LEFT JOIN {cat} c ON c.id = g.asset_id AND g.permission <> 'table.create' \
                     LEFT JOIN {teams_tbl} dt ON dt.id = g.asset_id"
                );
                let visible = "g.permission = ANY($2::text[]) AND (c.id IS NOT NULL AND c.archived_at IS NULL OR dt.id IS NOT NULL)";

                let team_grants = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT g.team_id, t.name AS team_name, g.asset_id, g.permission, {scope_cols} \
                             FROM {grants_tbl} g \
                             JOIN {mt} mt ON mt.team_id = g.team_id AND mt.membership_id = $1 \
                             JOIN {teams_tbl} t ON t.id = g.team_id {scope_joins} \
                             WHERE {visible} ORDER BY t.name, scope_name, g.asset_id"
                        ),
                        &[&membership_id, &POLICY_PERMISSIONS],
                    )
                    .await?;

                let direct_grants = if table_person_grants_installed(&*tx.tx, &schema).await? {
                    let pg_tbl = qualified_table(&schema, "tf_table_person_grants");
                    tx.tx
                        .query(
                            &format!(
                                "SELECT g.asset_id, g.permission, {scope_cols} \
                                 FROM {pg_tbl} g {scope_joins} \
                                 WHERE g.membership_id = $1 AND {visible} ORDER BY scope_name, g.asset_id"
                            ),
                            &[&membership_id, &POLICY_PERMISSIONS],
                        )
                        .await?
                } else {
                    Vec::new()
                };

                struct PolicyAcc {
                    scope: Value,
                    owned_team_id: Option<Uuid>,
                    source: Value,
                    permissions: Vec<String>,
                    tables: Vec<Value>,
                }
                let mut policies: BTreeMap<String, PolicyAcc> = BTreeMap::new();
                let mut owned_teams: Vec<Uuid> = Vec::new();

                if m_role == "admin" {
                    policies.insert(
                        "0:admin".to_string(),
                        PolicyAcc {
                            scope: json!({ "kind": "all" }),
                            owned_team_id: None,
                            source: json!({ "kind": "admin" }),
                            permissions: POLICY_PERMISSIONS.iter().map(|s| s.to_string()).collect(),
                            tables: Vec::new(),
                        },
                    );
                }

                for r in &team_grants {
                    let tid: Uuid = r.get("team_id");
                    let tname: String = r.get("team_name");
                    let asset_id: Uuid = r.get("asset_id");
                    let perm: String = r.get("permission");
                    let kind: String = r.get("kind");
                    let sname: String = r.get("scope_name");
                    if kind == "owned" {
                        owned_teams.push(asset_id);
                    }
                    let (key, source) = if tname == "_admin" {
                        (format!("1:admin:{asset_id}:{kind}"), json!({ "kind": "admin" }))
                    } else {
                        (
                            format!("2:team:{tid}:{asset_id}:{kind}"),
                            json!({ "kind": "team", "teamId": tid, "teamName": tname }),
                        )
                    };
                    let acc = policies.entry(key).or_insert_with(|| PolicyAcc {
                        scope: json!({ "kind": kind, "id": asset_id, "name": sname }),
                        owned_team_id: if kind == "owned" { Some(asset_id) } else { None },
                        source,
                        permissions: Vec::new(),
                        tables: Vec::new(),
                    });
                    acc.permissions.push(perm);
                }

                for r in &direct_grants {
                    let asset_id: Uuid = r.get("asset_id");
                    let perm: String = r.get("permission");
                    let kind: String = r.get("kind");
                    let sname: String = r.get("scope_name");
                    if kind == "owned" {
                        owned_teams.push(asset_id);
                    }
                    let key = format!("3:direct:{asset_id}:{kind}");
                    let acc = policies.entry(key).or_insert_with(|| PolicyAcc {
                        scope: json!({ "kind": kind, "id": asset_id, "name": sname }),
                        owned_team_id: if kind == "owned" { Some(asset_id) } else { None },
                        source: json!({ "kind": "direct" }),
                        permissions: Vec::new(),
                        tables: Vec::new(),
                    });
                    acc.permissions.push(perm);
                }

                if !owned_teams.is_empty() {
                    let covered = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id, display_name AS name, owning_team_id FROM {cat} \
                                 WHERE owning_team_id = ANY($1::uuid[]) AND archived_at IS NULL \
                                 ORDER BY display_name, id"
                            ),
                            &[&owned_teams],
                        )
                        .await?;
                    for acc in policies.values_mut() {
                        if let Some(owner) = acc.owned_team_id {
                            acc.tables = covered
                                .iter()
                                .filter(|c| c.get::<_, Uuid>("owning_team_id") == owner)
                                .map(|c| {
                                    json!({
                                        "id": c.get::<_, Uuid>("id"),
                                        "name": c.get::<_, String>("name"),
                                    })
                                })
                                .collect();
                        }
                    }
                }

                let skipped: Option<SkippedChoices> = if admin {
                    let inv = qualified_table(&schema, "tf_invitations");
                    tx.tx
                        .query_opt(
                            &format!(
                                "SELECT skipped FROM {inv} WHERE consumed_membership_id = $1 \
                                 ORDER BY created_at DESC LIMIT 1"
                            ),
                            &[&membership_id],
                        )
                        .await?
                        .and_then(|r| r.get::<_, Option<Value>>("skipped"))
                        .and_then(|v| serde_json::from_value::<SkippedChoices>(v).ok())
                        .filter(|s| !s.is_empty())
                } else {
                    None
                };

                let is_self = membership_id == viewer.id;
                let other_admin = if m_role == "admin" {
                    tx.tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {mem} WHERE role = 'admin' AND removed_at IS NULL AND id <> $1 LIMIT 1"
                            ),
                            &[&membership_id],
                        )
                        .await?
                        .is_some()
                } else {
                    true
                };
                let can_leave = is_self
                    && other_admin
                    && !is_final_team_manager(&*tx.tx, &schema, membership_id, None).await?
                    && !departure_needs_manager_handoff(
                        &*tx.tx,
                        &schema,
                        ManagerDeparture::Member { membership_id },
                    )
                    .await?;

                let ws_member_id: Option<Uuid> = tx
                    .tx
                    .query_opt(
                        &format!("SELECT member_id FROM {accts} WHERE membership_id = $1"),
                        &[&membership_id],
                    )
                    .await?
                    .map(|r| r.get("member_id"));

                let teams_out: Vec<Value> = team_rows
                    .iter()
                    .map(|r| {
                        let viewer_role: Option<String> = r.get("viewer_role");
                        json!({
                            "id": r.get::<_, Uuid>("id"),
                            "name": r.get::<_, String>("name"),
                            "role": r.get::<_, String>("role"),
                            "canManage": admin || viewer_role.as_deref() == Some("manager"),
                        })
                    })
                    .collect();

                let policies_out: Vec<Value> = policies
                    .into_values()
                    .map(|p| {
                        json!({
                            "scope": p.scope,
                            "permissions": p.permissions,
                            "source": p.source,
                            "tables": p.tables,
                        })
                    })
                    .collect();

                Ok::<_, GovernanceError>((
                    mid,
                    m_user_id,
                    m_role,
                    ws_member_id,
                    is_self,
                    admin,
                    can_leave,
                    !other_admin,
                    teams_out,
                    policies_out,
                    skipped,
                ))
            })
        })
        .await?;

    let (
        mid,
        m_user_id,
        m_role,
        ws_member_id,
        is_self,
        can_manage,
        can_leave,
        final_admin,
        teams_out,
        policies_out,
        skipped,
    ) = data;

    let profiles = load_profiles(pool, std::slice::from_ref(&m_user_id)).await?;
    let Some(p) = profiles.get(&m_user_id) else {
        return Err(GovernanceError::Internal);
    };

    Ok(Json(json!({
        "member": {
            "id": mid,
            "name": p.name,
            "email": p.email,
            "image": p.image,
            "role": m_role,
            "workspaceMemberId": ws_member_id,
        },
        "self": is_self,
        "canManage": can_manage,
        "canLeave": can_leave,
        "finalAdmin": final_admin,
        "teams": teams_out,
        "policies": policies_out,
        "skipped": skipped,
    })))
}

/// 16. `GET /v1/workspaces/{workspaceId}/governance/person-grants`
async fn list_person_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Result<Json<Value>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let runtime = state.runtime()?;

    let grants = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Read, true, None).await;
                require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;

                if !table_person_grants_installed(&*tx.tx, &schema).await? {
                    return Ok::<_, GovernanceError>(Vec::new());
                }
                let pg_tbl = qualified_table(&schema, "tf_table_person_grants");
                let mem = qualified_table(&schema, "tf_memberships");
                let teams_tbl = qualified_table(&schema, "tf_teams");
                let rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT g.membership_id, g.asset_id, g.permission, \
                               EXISTS (SELECT 1 FROM {teams_tbl} ot WHERE ot.id = g.asset_id) AS owned \
                             FROM {pg_tbl} g \
                             JOIN {mem} m ON m.id = g.membership_id AND m.removed_at IS NULL \
                             WHERE g.permission = ANY($1::text[]) \
                             ORDER BY g.membership_id, g.asset_id, g.permission"
                        ),
                        &[&POLICY_PERMISSIONS],
                    )
                    .await?;
                Ok(rows
                    .into_iter()
                    .map(|r| {
                        let target = target_from_row(
                            r.get("asset_id"),
                            r.get("permission"),
                            r.get("owned"),
                        );
                        json!({
                            "membershipId": r.get::<_, Uuid>("membership_id"),
                            "target": target,
                        })
                    })
                    .collect())
            })
        })
        .await?;

    Ok(Json(json!({ "grants": grants })))
}

/// 17. `PUT /v1/workspaces/{workspaceId}/governance/person-grants`
async fn set_person_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Json(body): Json<PersonGrantInputBody>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let membership_id = parse_uuid(&body.membership_id)?;
    body.target.validate()?;
    let runtime = state.runtime()?;

    runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let target = body.target.clone();
            let granted = body.granted;
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;
                if !table_person_grants_installed(&*tx.tx, &schema).await? {
                    return Err(GovernanceError::Conflict("person-grants-unavailable"));
                }
                active_member_row(&*tx.tx, &schema, membership_id).await?;
                if scope_name(&*tx.tx, &schema, &target.scope())
                    .await?
                    .is_none()
                {
                    return Err(GovernanceError::NotFound);
                }

                let pg_tbl = qualified_table(&schema, "tf_table_person_grants");
                let asset_id = target.asset_id();
                let perm = target.permission();
                let changed = if granted {
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {pg_tbl} (membership_id, asset_id, permission) \
                                 VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                            ),
                            &[&membership_id, &asset_id, &perm],
                        )
                        .await?
                } else {
                    tx.tx
                        .execute(
                            &format!(
                                "DELETE FROM {pg_tbl} \
                                 WHERE membership_id = $1 AND asset_id = $2 AND permission = $3"
                            ),
                            &[&membership_id, &asset_id, &perm],
                        )
                        .await?
                };
                audit_log(
                    &*tx.tx,
                    &schema,
                    actor.id,
                    if granted {
                        "person-grant.add"
                    } else {
                        "person-grant.remove"
                    },
                    &asset_id.to_string(),
                )
                .await?;
                if changed > 0 {
                    let _ = record_recommendation_change(
                        &*tx.tx,
                        &schema,
                        common_version,
                        "governance",
                        &asset_id.to_string(),
                        &[membership_id],
                        true,
                    )
                    .await;
                }
                Ok::<_, GovernanceError>(())
            })
        })
        .await?;

    Ok(Json(GovernanceSuccess { ok: true }))
}

/// 18. `PUT /v1/workspaces/{workspaceId}/governance/tables/{tableId}/owner`
async fn transfer_table(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, table_id_raw)): Path<(String, String)>,
    Json(body): Json<OwnershipInputBody>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let table_id = parse_uuid(&table_id_raw)?;
    let team_id = parse_uuid(&body.team_id)?;
    let runtime = state.runtime()?;

    runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;
                team_exists(&*tx.tx, &schema, team_id, true).await?;

                let cat = qualified_table(&schema, "tf_table_catalog");
                let Some(existing) = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT owning_team_id FROM {cat} WHERE id = $1 AND archived_at IS NULL FOR UPDATE"
                        ),
                        &[&table_id],
                    )
                    .await?
                else {
                    return Err(GovernanceError::NotFound);
                };
                let prev_team: Uuid = existing.get("owning_team_id");
                tx.tx
                    .execute(
                        &format!("UPDATE {cat} SET owning_team_id = $2 WHERE id = $1"),
                        &[&table_id, &team_id],
                    )
                    .await?;
                audit_log(
                    &*tx.tx,
                    &schema,
                    actor.id,
                    "table.transfer",
                    &table_id.to_string(),
                )
                .await?;
                if prev_team != team_id {
                    let mut affected = team_member_ids(&*tx.tx, &schema, prev_team).await?;
                    affected.extend(team_member_ids(&*tx.tx, &schema, team_id).await?);
                    let _ = record_recommendation_change(
                        &*tx.tx,
                        &schema,
                        common_version,
                        "governance",
                        &table_id.to_string(),
                        &affected,
                        true,
                    )
                    .await;
                }
                Ok::<_, GovernanceError>(())
            })
        })
        .await?;

    Ok(Json(GovernanceSuccess { ok: true }))
}

pub(crate) async fn governance_origin_guard(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    if !check_origin(req.headers(), req.method(), &state.config.web_origin) {
        return AuthRejection::UntrustedOrigin.into_response();
    }
    next.run(req).await
}

/// Mounts all 26 Governance & Invitation routes under `/v1`.
pub fn router(state: AppState) -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/governance",
            get(get_governance),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/me",
            get(get_own_membership),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/directory",
            get(get_directory),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/members/{membershipId}/role",
            put(set_member_role),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/members/{membershipId}",
            delete(remove_member),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/leave",
            post(leave_workspace),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/teams/{teamId}",
            put(create_team).delete(delete_team),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/teams/{teamId}/name",
            put(rename_team),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/teams/{teamId}/leave",
            post(leave_team),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/teams/{teamId}/members/{membershipId}/role",
            put(set_team_role),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/teams/{teamId}/members/{membershipId}",
            put(set_team_enrollment),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/grants",
            put(set_grant),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/policies",
            put(set_policy),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/members/{membershipId}/access",
            get(get_member_access),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/person-grants",
            get(list_person_grants).put(set_person_grant),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/tables/{tableId}/owner",
            put(transfer_table),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/invitations",
            get(list_invitations).post(create_invitation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/link",
            get(copy_invitation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/resend",
            post(resend_invitation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/choices",
            put(set_invitation_choices),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/teams/{teamId}/invitations/{invitationId}",
            put(set_invitation_team),
        )
        .route(
            "/v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/revoke",
            post(revoke_invitation),
        )
        .route("/v1/invitations/redeem", post(redeem_invitation))
        .layer(middleware::from_fn_with_state(
            state,
            governance_origin_guard,
        ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn team_validation_rejects_reserved_prefix_and_limits() {
        assert!(matches!(
            validate_team_fields("_admin", ""),
            Err(GovernanceError::InvalidTeamName)
        ));
        assert!(matches!(
            validate_team_fields("   ", ""),
            Err(GovernanceError::InvalidTeamName)
        ));
        assert!(matches!(
            validate_team_fields(&"a".repeat(81), ""),
            Err(GovernanceError::InvalidTeamName)
        ));
        assert!(matches!(
            validate_team_fields("Engineering", &"b".repeat(1001)),
            Err(GovernanceError::InvalidTeamDescription)
        ));
        let (n, d) = validate_team_fields("  Engineering ", " Core team ").unwrap();
        assert_eq!(n, "Engineering");
        assert_eq!(d, "Core team");
    }

    #[test]
    fn policy_permission_validation_matches_scope_rules() {
        let id = Uuid::new_v4();
        assert!(
            validate_policy_permissions(
                &PolicyScope::Collection { id },
                &["table.create".to_string()]
            )
            .is_ok()
        );
        assert!(
            validate_policy_permissions(&PolicyScope::Table { id }, &["table.create".to_string()])
                .is_err()
        );
        assert!(
            validate_policy_permissions(
                &PolicyScope::Collection { id },
                &["table.row.read".to_string()]
            )
            .is_err()
        );
        assert!(
            validate_policy_permissions(
                &PolicyScope::Table { id },
                &["table.row.read".to_string(), "table.row.read".to_string()]
            )
            .is_err()
        );
    }

    #[test]
    fn conflict_status_codes_match_ts_mapping() {
        let r1 = GovernanceError::Conflict("invitations-unavailable").into_response();
        assert_eq!(r1.status(), StatusCode::SERVICE_UNAVAILABLE);
        let r2 = GovernanceError::Conflict("final-admin").into_response();
        assert_eq!(r2.status(), StatusCode::CONFLICT);
        let r3 = GovernanceError::Conflict("duplicate-team-name").into_response();
        assert_eq!(r3.status(), StatusCode::CONFLICT);
    }
}
