//! Invitation endpoints (routes 19–26) for Wave 2b-2 Governance & Invitations.
//!
//! Full parity with `packages/workspaces/src/governance.ts` & `governance-contracts.ts`:
//! - `GET  /v1/workspaces/{workspaceId}/governance/invitations`
//! - `POST /v1/workspaces/{workspaceId}/governance/invitations`
//! - `GET  /v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/link`
//! - `POST /v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/resend`
//! - `PUT  /v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/choices`
//! - `PUT  /v1/workspaces/{workspaceId}/governance/teams/{teamId}/invitations/{invitationId}`
//! - `POST /v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/revoke`
//! - `POST /v1/invitations/redeem`

use crate::app::AppState;
use crate::auth::extract_user;
use crate::governance::{
    GovernanceError, GovernanceSuccess, POLICY_PERMISSIONS, PolicyScope, audit_log, not_internal,
    parse_uuid, require_workspace_admin, scope_name, table_person_grants_installed, team_exists,
    validate_policy_permissions,
};
use crate::governance_email::{
    canonical_email, canonical_email_sql, decode_invitation_copy, encode_email_delivery_payload,
    encode_invitation_copy, hash_invitation_token, is_valid_email, validate_invitation_token,
};
use crate::governance_member_links::{
    MemberLinkError, MemberProfileInput, active_recommendation_members,
    bind_workspace_member_account, project_workspace_member_profile, record_recommendation_change,
    refresh_workspace_member_access, require_workspace_member_invitation,
    schedule_recommendation_expiry, workspace_members_table_id,
};
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use tokio_postgres::GenericClient;
use tulipfarm_access::{LockMode, lock_authorization, qualified_table};
use uuid::Uuid;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListInvitationsQuery {
    pub after: Option<String>,
    pub open: Option<String>,
    pub search: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvitationTeamInput {
    pub id: String,
    #[serde(default = "default_team_role")]
    pub role: String,
}

fn default_team_role() -> String {
    "member".to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvitationPolicyInput {
    pub scope: PolicyScope,
    pub permissions: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateInvitationBody {
    pub kind: String,
    pub email: String,
    pub request_id: String,
    #[serde(default)]
    pub workspace_member_id: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub teams: Option<Vec<InvitationTeamInput>>,
    #[serde(default)]
    pub policies: Option<Vec<InvitationPolicyInput>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResendInvitationBody {
    pub request_id: String,
    #[serde(default)]
    pub workspace_member_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvitationChoicesBody {
    #[serde(default = "default_member_role")]
    pub role: String,
    #[serde(default)]
    pub teams: Vec<InvitationTeamInput>,
    #[serde(default)]
    pub policies: Vec<InvitationPolicyInput>,
}

fn default_member_role() -> String {
    "member".to_string()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvitationTeamEnrollmentBody {
    pub enrolled: bool,
    #[serde(default = "default_team_role")]
    pub role: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RedeemInvitationBody {
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredTeamAssignment {
    pub id: Uuid,
    pub role: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredPolicyAssignment {
    pub scope: PolicyScope,
    pub permissions: Vec<String>,
    pub name: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAssignments {
    #[serde(default)]
    pub teams: Vec<StoredTeamAssignment>,
    #[serde(default)]
    pub policies: Vec<StoredPolicyAssignment>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedTeam {
    pub id: Uuid,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedPolicy {
    pub scope: PolicyScope,
    pub name: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedChoices {
    #[serde(default)]
    pub teams: Vec<SkippedTeam>,
    #[serde(default)]
    pub policies: Vec<SkippedPolicy>,
}

impl SkippedChoices {
    pub fn is_empty(&self) -> bool {
        self.teams.is_empty() && self.policies.is_empty()
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationView {
    pub id: Uuid,
    pub kind: String,
    pub email: Option<String>,
    pub expires_at: String,
    pub status: String,
    pub delivery: Option<String>,
    pub can_copy: bool,
    pub workspace_member_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    pub revoked_at: Option<String>,
    pub role: String,
    pub teams: Vec<StoredTeamAssignment>,
    pub policies: Vec<StoredPolicyAssignment>,
    pub skipped: Option<SkippedChoices>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationListResponse {
    pub items: Vec<InvitationView>,
    pub next_cursor: Option<Uuid>,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum CreatedInvitationResponse {
    AlreadyMember {
        outcome: &'static str,
    },
    Issued {
        outcome: &'static str,
        invitation: Box<InvitationView>,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationLinkResponse {
    pub url: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinedWorkspaceResponse {
    pub workspace_id: Uuid,
    pub membership_id: Uuid,
}

struct InvitationRow {
    id: Uuid,
    kind: String,
    email: Option<String>,
    expires_at: DateTime<Utc>,
    expired: bool,
    revoked_at: Option<DateTime<Utc>>,
    consumed_membership_id: Option<Uuid>,
    copy_material: Option<String>,
    workspace_member_id: Option<Uuid>,
    created_at: Option<DateTime<Utc>>,
    role: String,
    assignments: StoredAssignments,
    skipped: Option<SkippedChoices>,
}

impl InvitationRow {
    fn from_pg(r: &tokio_postgres::Row) -> Self {
        let assignments_raw: Option<Value> = r.try_get("assignments").ok().flatten();
        let assignments = assignments_raw
            .and_then(|v| serde_json::from_value::<StoredAssignments>(v).ok())
            .unwrap_or_default();
        let skipped_raw: Option<Value> = r.try_get("skipped").ok().flatten();
        let skipped = skipped_raw.and_then(|v| serde_json::from_value::<SkippedChoices>(v).ok());
        let role: String = r
            .try_get::<_, Option<String>>("role")
            .ok()
            .flatten()
            .unwrap_or_else(|| "member".to_string());
        Self {
            id: r.get("id"),
            kind: r.get("kind"),
            email: r.get("email"),
            expires_at: r.get("expires_at"),
            expired: r.get("expired"),
            revoked_at: r.get("revoked_at"),
            consumed_membership_id: r.get("consumed_membership_id"),
            copy_material: r.try_get("copy_material").ok().flatten(),
            workspace_member_id: r.try_get("workspace_member_id").ok().flatten(),
            created_at: r.try_get("created_at").ok().flatten(),
            role,
            assignments,
            skipped,
        }
    }

    fn status(&self) -> &'static str {
        if self.consumed_membership_id.is_some() {
            "consumed"
        } else if self.revoked_at.is_some() {
            "revoked"
        } else if self.expired {
            "expired"
        } else {
            "active"
        }
    }

    fn can_copy(&self) -> bool {
        self.copy_material.is_some()
            && self.revoked_at.is_none()
            && self.consumed_membership_id.is_none()
            && !self.expired
    }

    fn into_view(self, delivery: Option<String>) -> InvitationView {
        let status = self.status().to_string();
        let can_copy = self.can_copy();
        InvitationView {
            id: self.id,
            kind: self.kind,
            email: self.email,
            expires_at: self.expires_at.to_rfc3339(),
            status,
            delivery,
            can_copy,
            workspace_member_id: self.workspace_member_id,
            created_at: self.created_at.map(|t| t.to_rfc3339()),
            revoked_at: self.revoked_at.map(|t| t.to_rfc3339()),
            role: self.role,
            teams: self.assignments.teams,
            policies: self.assignments.policies,
            skipped: self.skipped.filter(|s| !s.is_empty()),
        }
    }
}

fn invitation_url(web_origin: &str, token: &str) -> String {
    format!("{}/invite?token={token}", web_origin.trim_end_matches('/'))
}

fn generate_workspace_invitation_token(workspace_id: Uuid) -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    format!("{workspace_id}.{}", URL_SAFE_NO_PAD.encode(bytes))
}

fn merge_skipped(a: Option<SkippedChoices>, b: Option<SkippedChoices>) -> Option<SkippedChoices> {
    let mut teams = BTreeMap::new();
    let mut policies = BTreeMap::new();
    for list in [a, b].into_iter().flatten() {
        for t in list.teams {
            teams.insert(t.id, t);
        }
        for p in list.policies {
            policies.insert(format!("{}:{}", p.scope.kind_str(), p.scope.id()), p);
        }
    }
    if teams.is_empty() && policies.is_empty() {
        None
    } else {
        Some(SkippedChoices {
            teams: teams.into_values().collect(),
            policies: policies.into_values().collect(),
        })
    }
}

async fn invitation_choices_installed<C: GenericClient>(
    client: &C,
    schema: &str,
) -> Result<bool, GovernanceError> {
    let inv = qualified_table(schema, "tf_invitations");
    let row = client
        .query_opt(
            "SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'assignments' AND NOT attisdropped",
            &[&inv],
        )
        .await?;
    Ok(row.is_some())
}

async fn delivery_status<C: GenericClient>(
    client: &C,
    workspace_id: Uuid,
    id: Uuid,
    enabled: bool,
) -> Result<Option<String>, GovernanceError> {
    if !enabled {
        return Ok(None);
    }
    let row = client
        .query_one(
            "SELECT app.invitation_delivery($1, $2, $3) AS status",
            &[&workspace_id, &id, &"status"],
        )
        .await?;
    Ok(row.get("status"))
}

async fn cancel_delivery<C: GenericClient>(
    client: &C,
    workspace_id: Uuid,
    id: Uuid,
    enabled: bool,
) -> Result<(), GovernanceError> {
    if !enabled {
        return Ok(());
    }
    client
        .query(
            "SELECT app.invitation_delivery($1, $2, $3)",
            &[&workspace_id, &id, &"cancel"],
        )
        .await?;
    Ok(())
}

async fn accounts_for_email(
    pool: &tulipfarm_db::PgPool,
    email: &str,
) -> Result<Vec<String>, GovernanceError> {
    let client = pool.get().await.map_err(|_| GovernanceError::Unavailable)?;
    let lower = email.to_ascii_lowercase();
    let canon = canonical_email(&lower);
    let rows = client
        .query(
            "SELECT id FROM app.users WHERE lower(email) = $1 OR canonical_email = $2",
            &[&lower, &canon],
        )
        .await?;
    Ok(rows.into_iter().map(|r| r.get("id")).collect())
}

async fn live_choice_ids<C: GenericClient>(
    client: &C,
    schema: &str,
    assignments_list: &[&StoredAssignments],
) -> Result<BTreeSet<Uuid>, GovernanceError> {
    let mut team_ids = Vec::new();
    let mut table_ids = Vec::new();
    for entry in assignments_list {
        for t in &entry.teams {
            team_ids.push(t.id);
        }
        for p in &entry.policies {
            match p.scope {
                PolicyScope::Table { id } => table_ids.push(id),
                PolicyScope::Collection { id } | PolicyScope::Owned { id } => team_ids.push(id),
            }
        }
    }
    if team_ids.is_empty() && table_ids.is_empty() {
        return Ok(BTreeSet::new());
    }
    let teams = qualified_table(schema, "tf_teams");
    let cat = qualified_table(schema, "tf_table_catalog");
    let rows = client
        .query(
            &format!(
                "SELECT t.id FROM {teams} t WHERE t.id = ANY($1::uuid[]) AND {} \
                 UNION SELECT c.id FROM {cat} c WHERE c.id = ANY($2::uuid[]) AND c.archived_at IS NULL",
                not_internal("t")
            ),
            &[&team_ids, &table_ids],
        )
        .await?;
    Ok(rows.into_iter().map(|r| r.get("id")).collect())
}

fn split_missing(
    entry: &StoredAssignments,
    live: &BTreeSet<Uuid>,
) -> (StoredAssignments, SkippedChoices) {
    let mut kept_teams = Vec::new();
    let mut skipped_teams = Vec::new();
    for t in &entry.teams {
        if live.contains(&t.id) {
            kept_teams.push(t.clone());
        } else {
            skipped_teams.push(SkippedTeam {
                id: t.id,
                name: t.name.clone(),
            });
        }
    }
    let mut kept_policies = Vec::new();
    let mut skipped_policies = Vec::new();
    for p in &entry.policies {
        if live.contains(&p.scope.id()) {
            kept_policies.push(p.clone());
        } else {
            skipped_policies.push(SkippedPolicy {
                scope: p.scope.clone(),
                name: p.name.clone(),
            });
        }
    }
    (
        StoredAssignments {
            teams: kept_teams,
            policies: kept_policies,
        },
        SkippedChoices {
            teams: skipped_teams,
            policies: skipped_policies,
        },
    )
}

struct ResolvedChoices {
    role: String,
    assignments: StoredAssignments,
}

async fn resolve_choices<C: GenericClient>(
    client: &C,
    schema: &str,
    role: &str,
    teams: &[InvitationTeamInput],
    policies: &[InvitationPolicyInput],
    drop_missing: bool,
) -> Result<Option<ResolvedChoices>, GovernanceError> {
    if !matches!(role, "admin" | "member") || teams.len() > 100 || policies.len() > 100 {
        return Err(GovernanceError::InvalidRequest);
    }
    let mut seen_teams = BTreeSet::new();
    let mut parsed_teams = Vec::with_capacity(teams.len());
    for t in teams {
        let id = parse_uuid(&t.id)?;
        if !matches!(t.role.as_str(), "member" | "manager") || !seen_teams.insert(id) {
            return Err(GovernanceError::InvalidRequest);
        }
        parsed_teams.push((id, t.role.clone()));
    }
    for p in policies {
        if p.permissions.is_empty() {
            return Err(GovernanceError::InvalidRequest);
        }
        validate_policy_permissions(&p.scope, &p.permissions)?;
    }

    let plain = role == "member" && parsed_teams.is_empty() && policies.is_empty();
    if !invitation_choices_installed(client, schema).await? {
        if plain {
            return Ok(None);
        }
        return Err(GovernanceError::Conflict("invitations-unavailable"));
    }
    if !policies.is_empty() && !table_person_grants_installed(client, schema).await? {
        return Err(GovernanceError::Conflict("person-grants-unavailable"));
    }

    let mut assignments = StoredAssignments::default();
    for (tid, trole) in parsed_teams {
        let name = scope_name(client, schema, &PolicyScope::Collection { id: tid }).await?;
        match name {
            None if drop_missing => continue,
            None => return Err(GovernanceError::NotFound),
            Some(name) => assignments.teams.push(StoredTeamAssignment {
                id: tid,
                role: trole,
                name,
            }),
        }
    }
    for p in policies {
        let name = scope_name(client, schema, &p.scope).await?;
        match name {
            None if drop_missing => continue,
            None => return Err(GovernanceError::NotFound),
            Some(name) => assignments.policies.push(StoredPolicyAssignment {
                scope: p.scope.clone(),
                permissions: p.permissions.clone(),
                name,
            }),
        }
    }
    Ok(Some(ResolvedChoices {
        role: role.to_string(),
        assignments,
    }))
}

async fn open_invitation<C: GenericClient>(
    client: &C,
    schema: &str,
    invitation_id: Uuid,
) -> Result<InvitationRow, GovernanceError> {
    let inv = qualified_table(schema, "tf_invitations");
    let Some(row) = client
        .query_opt(
            &format!(
                "SELECT *, expires_at <= clock_timestamp() AS expired \
                 FROM {inv} WHERE id = $1 FOR UPDATE"
            ),
            &[&invitation_id],
        )
        .await?
    else {
        return Err(GovernanceError::NotFound);
    };
    let parsed = InvitationRow::from_pg(&row);
    if parsed.kind != "email"
        || parsed.revoked_at.is_some()
        || parsed.consumed_membership_id.is_some()
    {
        return Err(GovernanceError::NotFound);
    }
    if parsed.expired {
        return Err(GovernanceError::Conflict("invitation-expired"));
    }
    if !invitation_choices_installed(client, schema).await? {
        return Err(GovernanceError::Conflict("invitations-unavailable"));
    }
    Ok(parsed)
}

async fn save_choices<C: GenericClient>(
    client: &C,
    schema: &str,
    workspace_id: Uuid,
    actor_membership_id: Uuid,
    invitation_id: Uuid,
    choices: ResolvedChoices,
    email_delivery_enabled: bool,
) -> Result<InvitationView, GovernanceError> {
    let inv = qualified_table(schema, "tf_invitations");
    let prev_pg = client
        .query_one(
            &format!(
                "SELECT *, expires_at <= clock_timestamp() AS expired FROM {inv} WHERE id = $1"
            ),
            &[&invitation_id],
        )
        .await?;
    let prev = InvitationRow::from_pg(&prev_pg);
    let live = live_choice_ids(client, schema, &[&prev.assignments]).await?;
    let (_, gone) = split_missing(&prev.assignments, &live);
    let skipped = merge_skipped(prev.skipped, Some(gone));
    let assignments_json =
        serde_json::to_string(&choices.assignments).map_err(|_| GovernanceError::Internal)?;
    let skipped_json = skipped
        .as_ref()
        .map(|s| serde_json::to_string(s).map_err(|_| GovernanceError::Internal))
        .transpose()?;
    let updated_pg = client
        .query_one(
            &format!(
                "UPDATE {inv} SET role = $2, assignments = $3::jsonb, skipped = $4::jsonb \
                 WHERE id = $1 RETURNING *, expires_at <= clock_timestamp() AS expired"
            ),
            &[
                &invitation_id,
                &choices.role,
                &assignments_json,
                &skipped_json,
            ],
        )
        .await?;
    audit_log(
        client,
        schema,
        actor_membership_id,
        "invitation.choices",
        &invitation_id.to_string(),
    )
    .await?;
    let del = delivery_status(client, workspace_id, invitation_id, email_delivery_enabled).await?;
    Ok(InvitationRow::from_pg(&updated_pg).into_view(del))
}

#[allow(clippy::too_many_arguments)]
async fn record_invitation_operation<C: GenericClient>(
    client: &C,
    schema: &str,
    request_id: Uuid,
    email: &str,
    predecessor_id: Option<Uuid>,
    outcome: &str,
    invitation_id: Option<Uuid>,
    workspace_member_id: Option<Uuid>,
) -> Result<(), GovernanceError> {
    let ops = qualified_table(schema, "tf_invitation_operations");
    if let Some(member_id) = workspace_member_id {
        client
            .execute(
                &format!(
                    "INSERT INTO {ops} (request_id, email, predecessor_id, outcome, invitation_id, workspace_member_id) \
                     VALUES ($1, $2, $3, $4, $5, $6)"
                ),
                &[
                    &request_id,
                    &email,
                    &predecessor_id,
                    &outcome,
                    &invitation_id,
                    &member_id,
                ],
            )
            .await?;
    } else {
        client
            .execute(
                &format!(
                    "INSERT INTO {ops} (request_id, email, predecessor_id, outcome, invitation_id) \
                     VALUES ($1, $2, $3, $4, $5)"
                ),
                &[
                    &request_id,
                    &email,
                    &predecessor_id,
                    &outcome,
                    &invitation_id,
                ],
            )
            .await?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn recover_invitation_operation<C: GenericClient>(
    client: &C,
    schema: &str,
    workspace_id: Uuid,
    request_id: Uuid,
    expected_email: Option<&str>,
    expected_predecessor: Option<Uuid>,
    expected_member_id: Option<Uuid>,
    email_delivery_enabled: bool,
) -> Result<Option<CreatedInvitationResponse>, GovernanceError> {
    let ops = qualified_table(schema, "tf_invitation_operations");
    let Some(r) = client
        .query_opt(
            &format!("SELECT * FROM {ops} WHERE request_id = $1"),
            &[&request_id],
        )
        .await?
    else {
        return Ok(None);
    };
    let rec_email: String = r.get("email");
    let rec_pred: Option<Uuid> = r.get("predecessor_id");
    let rec_outcome: String = r.get("outcome");
    let rec_inv_id: Option<Uuid> = r.get("invitation_id");
    let rec_member_id: Option<Uuid> = r.try_get("workspace_member_id").ok().flatten();

    let replaced = expected_email.is_some() && rec_pred.is_some();
    if (!replaced && rec_pred != expected_predecessor)
        || rec_member_id != expected_member_id
        || expected_email.is_some_and(|e| e != rec_email)
    {
        return Err(GovernanceError::Conflict("invitation-request-conflict"));
    }
    if rec_outcome == "already-member" {
        return Ok(Some(CreatedInvitationResponse::AlreadyMember {
            outcome: "already-member",
        }));
    }
    let inv = qualified_table(schema, "tf_invitations");
    let inv_id = rec_inv_id.ok_or(GovernanceError::Internal)?;
    let row = client
        .query_one(
            &format!(
                "SELECT *, expires_at <= clock_timestamp() AS expired FROM {inv} WHERE id = $1"
            ),
            &[&inv_id],
        )
        .await?;
    let parsed = InvitationRow::from_pg(&row);
    let del = delivery_status(client, workspace_id, parsed.id, email_delivery_enabled).await?;
    let outcome: &'static str = if replaced {
        "updated"
    } else if rec_outcome == "pending" {
        "pending"
    } else {
        "created"
    };
    Ok(Some(CreatedInvitationResponse::Issued {
        outcome,
        invitation: Box::new(parsed.into_view(del)),
    }))
}

#[allow(clippy::too_many_arguments)]
async fn issue_invitation<C: GenericClient>(
    client: &C,
    schema: &str,
    common_version: i32,
    workspace_id: Uuid,
    workspace_name: &str,
    actor_membership_id: Uuid,
    email: &str,
    request_id: Uuid,
    predecessor_id: Option<Uuid>,
    workspace_member_id: Option<Uuid>,
    choices: Option<ResolvedChoices>,
    web_origin: &str,
    keyring: Option<&tulipfarm_keyring::Keyring>,
) -> Result<CreatedInvitationResponse, GovernanceError> {
    let Some(keyring) = keyring else {
        return Err(GovernanceError::Conflict("invitations-unavailable"));
    };
    let token = generate_workspace_invitation_token(workspace_id);
    let id = Uuid::new_v4();
    let url = invitation_url(web_origin, &token);
    let material =
        encode_invitation_copy(keyring, &workspace_id.to_string(), &id.to_string(), &url)
            .map_err(|_| GovernanceError::Internal)?;
    let token_hash = hash_invitation_token(&token);

    let inv = qualified_table(schema, "tf_invitations");
    let row = match (workspace_member_id, choices) {
        (Some(mid), Some(ch)) => {
            let assignments_json = serde_json::to_string(&ch.assignments)
                .map_err(|_| GovernanceError::Internal)?;
            client
                .query_one(
                    &format!(
                        "INSERT INTO {inv} (id, issuer_membership_id, kind, email, token_hash, \
                                            request_id, predecessor_id, copy_material, \
                                            workspace_member_id, role, assignments) \
                         VALUES ($1, $2, 'email', $3, $4, $5, $6, $7, $8, $9, $10::jsonb) \
                         RETURNING *, false AS expired"
                    ),
                    &[
                        &id,
                        &actor_membership_id,
                        &email,
                        &token_hash,
                        &request_id,
                        &predecessor_id,
                        &material,
                        &mid,
                        &ch.role,
                        &assignments_json,
                    ],
                )
                .await?
        }
        (Some(mid), None) => {
            client
                .query_one(
                    &format!(
                        "INSERT INTO {inv} (id, issuer_membership_id, kind, email, token_hash, \
                                            request_id, predecessor_id, copy_material, workspace_member_id) \
                         VALUES ($1, $2, 'email', $3, $4, $5, $6, $7, $8) \
                         RETURNING *, false AS expired"
                    ),
                    &[
                        &id,
                        &actor_membership_id,
                        &email,
                        &token_hash,
                        &request_id,
                        &predecessor_id,
                        &material,
                        &mid,
                    ],
                )
                .await?
        }
        (None, Some(ch)) => {
            let assignments_json = serde_json::to_string(&ch.assignments)
                .map_err(|_| GovernanceError::Internal)?;
            client
                .query_one(
                    &format!(
                        "INSERT INTO {inv} (id, issuer_membership_id, kind, email, token_hash, \
                                            request_id, predecessor_id, copy_material, role, assignments) \
                         VALUES ($1, $2, 'email', $3, $4, $5, $6, $7, $8, $9::jsonb) \
                         RETURNING *, false AS expired"
                    ),
                    &[
                        &id,
                        &actor_membership_id,
                        &email,
                        &token_hash,
                        &request_id,
                        &predecessor_id,
                        &material,
                        &ch.role,
                        &assignments_json,
                    ],
                )
                .await?
        }
        (None, None) => {
            client
                .query_one(
                    &format!(
                        "INSERT INTO {inv} (id, issuer_membership_id, kind, email, token_hash, \
                                            request_id, predecessor_id, copy_material) \
                         VALUES ($1, $2, 'email', $3, $4, $5, $6, $7) \
                         RETURNING *, false AS expired"
                    ),
                    &[
                        &id,
                        &actor_membership_id,
                        &email,
                        &token_hash,
                        &request_id,
                        &predecessor_id,
                        &material,
                    ],
                )
                .await?
        }
    };

    let parsed = InvitationRow::from_pg(&row);
    if let Some(mid) = workspace_member_id
        && refresh_workspace_member_access(client, schema, mid).await? == "not-materialized"
    {
        return Err(GovernanceError::MemberLink(
            MemberLinkError::MemberUnavailable,
        ));
    }

    let payload = encode_email_delivery_payload(
        keyring,
        &id.to_string(),
        &json!({
            "kind": "invitation",
            "email": email,
            "url": url,
            "workspaceName": workspace_name,
            "expiresAt": parsed.expires_at.to_rfc3339(),
        }),
    )
    .map_err(|_| GovernanceError::Internal)?;
    client
        .query(
            "SELECT app.invitation_delivery($1, $2, $3, $4, $5)",
            &[&workspace_id, &id, &"enqueue", &payload, &parsed.expires_at],
        )
        .await?;

    let action = if predecessor_id.is_some() {
        "invitation.resend"
    } else {
        "invitation.create"
    };
    audit_log(client, schema, actor_membership_id, action, &id.to_string()).await?;
    record_invitation_operation(
        client,
        schema,
        request_id,
        email,
        predecessor_id,
        "created",
        Some(id),
        workspace_member_id,
    )
    .await?;
    let active_members = active_recommendation_members(client, schema).await?;
    let _ = record_recommendation_change(
        client,
        schema,
        common_version,
        "governance",
        &id.to_string(),
        &active_members,
        false,
    )
    .await;
    let _ =
        schedule_recommendation_expiry(client, schema, common_version, id, parsed.expires_at).await;

    let del = delivery_status(client, workspace_id, id, true).await?;
    Ok(CreatedInvitationResponse::Issued {
        outcome: "created",
        invitation: Box::new(parsed.into_view(del)),
    })
}

/// `GET /v1/workspaces/{workspaceId}/governance/invitations`
pub async fn list_invitations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<ListInvitationsQuery>,
) -> Result<Json<InvitationListResponse>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let after = match query.after.as_deref() {
        Some(raw) => Some(parse_uuid(raw)?),
        None => None,
    };
    if let Some(ref open) = query.open
        && !matches!(open.as_str(), "true" | "false")
    {
        return Err(GovernanceError::InvalidRequest);
    }
    let search = query.search.unwrap_or_default().trim().to_ascii_lowercase();
    if search.len() > 254 {
        return Err(GovernanceError::InvalidRequest);
    }
    let open_only = query.open.as_deref() == Some("true");
    let email_delivery_enabled = state.email_delivery_keys.is_some();
    let runtime = state.runtime()?;

    let resp = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let search_c = search.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Read, true, None).await;
                require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;

                let inv = qualified_table(&schema, "tf_invitations");
                let status_expr = if email_delivery_enabled {
                    "CASE WHEN kind = 'email' THEN app.invitation_delivery($3, id, 'status') ELSE NULL END"
                } else {
                    "NULL::text"
                };
                let open_clause = if open_only {
                    let newer_canon = canonical_email_sql("newer.email");
                    let cur_canon = canonical_email_sql("invitations.email");
                    format!(
                        "AND validity IN ('active', 'expired') AND kind = 'email' AND NOT EXISTS ( \
                           SELECT 1 FROM {inv} newer WHERE newer.email IS NOT NULL \
                             AND {newer_canon} = {cur_canon} \
                             AND (newer.created_at, newer.id) > (invitations.created_at, invitations.id))"
                    )
                } else {
                    String::new()
                };
                let sql = format!(
                    "SELECT * FROM ( \
                       SELECT *, expires_at <= clock_timestamp() AS expired, {status_expr} AS delivery, \
                         CASE WHEN consumed_membership_id IS NOT NULL THEN 'consumed accepted' \
                              WHEN revoked_at IS NOT NULL THEN 'revoked' \
                              WHEN expires_at <= clock_timestamp() THEN 'expired' ELSE 'active' END AS validity \
                       FROM {inv} \
                       WHERE $1::uuid IS NULL OR (created_at, id) < ( \
                         SELECT created_at, id FROM {inv} WHERE id = $1 \
                       ) \
                     ) invitations \
                     WHERE ($2 = '' OR strpos(lower(concat_ws(' ', COALESCE(email, 'Retired unrestricted link'), validity, COALESCE(delivery, 'not tracked'))), $2) > 0) \
                     {open_clause} \
                     ORDER BY created_at DESC, id DESC LIMIT 101"
                );
                let rows = if email_delivery_enabled {
                    tx.tx
                        .query(&sql, &[&after, &search_c, &workspace_id])
                        .await?
                } else {
                    tx.tx.query(&sql, &[&after, &search_c]).await?
                };

                let has_more = rows.len() > 100;
                let page: Vec<(InvitationRow, Option<String>)> = rows
                    .iter()
                    .take(100)
                    .map(|r| (InvitationRow::from_pg(r), r.get("delivery")))
                    .collect();

                let pending_refs: Vec<&StoredAssignments> = page
                    .iter()
                    .filter(|(r, _)| r.consumed_membership_id.is_none() && r.revoked_at.is_none())
                    .map(|(r, _)| &r.assignments)
                    .collect();
                let live = live_choice_ids(&*tx.tx, &schema, &pending_refs).await?;

                let mut items = Vec::with_capacity(page.len());
                for (mut row, del) in page {
                    if row.consumed_membership_id.is_none() && row.revoked_at.is_none() {
                        let (kept, skipped) = split_missing(&row.assignments, &live);
                        row.assignments = kept;
                        row.skipped = merge_skipped(row.skipped, Some(skipped));
                    }
                    items.push(row.into_view(del));
                }
                let next_cursor = if has_more {
                    items.last().map(|i| i.id)
                } else {
                    None
                };
                Ok::<_, GovernanceError>(InvitationListResponse { items, next_cursor })
            })
        })
        .await?;

    Ok(Json(resp))
}

/// `POST /v1/workspaces/{workspaceId}/governance/invitations`
pub async fn create_invitation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Json(body): Json<CreateInvitationBody>,
) -> Result<Json<CreatedInvitationResponse>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    if body.kind != "email" {
        return Err(GovernanceError::InvalidRequest);
    }
    let email = body.email.trim().to_ascii_lowercase();
    if !is_valid_email(&email) {
        return Err(GovernanceError::InvalidRequest);
    }
    let request_id = parse_uuid(&body.request_id)?;
    let workspace_member_id = match body.workspace_member_id.as_deref() {
        Some(raw) => Some(parse_uuid(raw)?),
        None => None,
    };
    let role_str = body.role.unwrap_or_else(|| "member".to_string());
    let teams = body.teams.unwrap_or_default();
    let policies = body.policies.unwrap_or_default();

    let pool = state.pool.as_ref().ok_or(GovernanceError::Unavailable)?;
    let runtime = state.runtime()?;
    let user_ids = accounts_for_email(pool, &email).await?;
    let ws_name: String = {
        let cp = pool.get().await.map_err(|_| GovernanceError::Unavailable)?;
        let Some(r) = cp
            .query_opt(
                "SELECT name FROM app.workspaces WHERE id = $1",
                &[&workspace_id],
            )
            .await?
        else {
            return Err(GovernanceError::NotFound);
        };
        r.get("name")
    };

    let keyring = state.email_delivery_keys.clone();
    let web_origin = state.config.web_origin.clone();

    let resp = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let email_c = email.clone();
            let user_ids_c = user_ids.clone();
            let ws_name_c = ws_name.clone();
            let role_c = role_str.clone();
            let teams_c = teams.clone();
            let policies_c = policies.clone();
            let kr = keyring.clone();
            let origin = web_origin.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;

                if let Some(existing) = recover_invitation_operation(
                    &*tx.tx,
                    &schema,
                    workspace_id,
                    request_id,
                    Some(&email_c),
                    None,
                    workspace_member_id,
                    kr.is_some(),
                )
                .await?
                {
                    return Ok(existing);
                }

                let registered = workspace_members_table_id(&*tx.tx, &schema)
                    .await?
                    .is_some();
                if registered && workspace_member_id.is_none() {
                    return Err(GovernanceError::MemberLink(
                        MemberLinkError::MemberSelectionRequired,
                    ));
                }
                if let Some(mid) = workspace_member_id {
                    require_workspace_member_invitation(
                        &*tx.tx,
                        &schema,
                        mid,
                        &email_c,
                        &user_ids_c,
                    )
                    .await?;
                }

                let mem = qualified_table(&schema, "tf_memberships");
                let already = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id FROM {mem} WHERE user_id = ANY($1::text[]) AND removed_at IS NULL LIMIT 1"
                        ),
                        &[&user_ids_c],
                    )
                    .await?;
                if already.is_some() {
                    if let Some(mid) = workspace_member_id {
                        let accts = qualified_table(&schema, "tf_workspace_member_accounts");
                        let linked = tx
                            .tx
                            .query_opt(
                                &format!(
                                    "SELECT 1 FROM {accts} WHERE member_id = $1 AND user_id = ANY($2::text[])"
                                ),
                                &[&mid, &user_ids_c],
                            )
                            .await?;
                        if linked.is_none() {
                            return Err(GovernanceError::MemberLink(
                                MemberLinkError::MemberLinkConflict,
                            ));
                        }
                    }
                    record_invitation_operation(
                        &*tx.tx,
                        &schema,
                        request_id,
                        &email_c,
                        None,
                        "already-member",
                        None,
                        workspace_member_id,
                    )
                    .await?;
                    return Ok(CreatedInvitationResponse::AlreadyMember {
                        outcome: "already-member",
                    });
                }

                let inv = qualified_table(&schema, "tf_invitations");
                let canon = canonical_email(&email_c);
                let canon_sql = canonical_email_sql("email");
                let pending_pg = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT *, false AS expired FROM {inv} \
                             WHERE {canon_sql} = $1 AND revoked_at IS NULL AND consumed_membership_id IS NULL \
                               AND expires_at > clock_timestamp() \
                             ORDER BY created_at DESC LIMIT 1"
                        ),
                        &[&canon],
                    )
                    .await?;
                let pending = pending_pg.as_ref().map(InvitationRow::from_pg);
                if let Some(ref p) = pending
                    && p.workspace_member_id != workspace_member_id
                {
                    return Err(GovernanceError::MemberLink(
                        MemberLinkError::MemberLinkConflict,
                    ));
                }

                let choices =
                    resolve_choices(&*tx.tx, &schema, &role_c, &teams_c, &policies_c, false)
                        .await?;

                let Some(pending) = pending else {
                    return issue_invitation(
                        &*tx.tx,
                        &schema,
                        common_version,
                        workspace_id,
                        &ws_name_c,
                        actor.id,
                        &email_c,
                        request_id,
                        None,
                        workspace_member_id,
                        choices,
                        &origin,
                        kr.as_deref(),
                    )
                    .await;
                };

                tx.tx
                    .execute(
                        &format!(
                            "UPDATE {inv} SET revoked_at = clock_timestamp(), copy_material = NULL WHERE id = $1"
                        ),
                        &[&pending.id],
                    )
                    .await?;
                cancel_delivery(&*tx.tx, workspace_id, pending.id, kr.is_some()).await?;
                let replaced = issue_invitation(
                    &*tx.tx,
                    &schema,
                    common_version,
                    workspace_id,
                    &ws_name_c,
                    actor.id,
                    &email_c,
                    request_id,
                    Some(pending.id),
                    workspace_member_id,
                    choices,
                    &origin,
                    kr.as_deref(),
                )
                .await?;
                match replaced {
                    CreatedInvitationResponse::Issued { invitation, .. } => {
                        Ok(CreatedInvitationResponse::Issued {
                            outcome: "updated",
                            invitation,
                        })
                    }
                    other => Ok(other),
                }
            })
        })
        .await?;

    Ok(Json(resp))
}

/// `GET /v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/link`
pub async fn copy_invitation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, invitation_id_raw)): Path<(String, String)>,
) -> Result<Json<InvitationLinkResponse>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let invitation_id = parse_uuid(&invitation_id_raw)?;
    let Some(keyring) = state.email_delivery_keys.as_deref() else {
        return Err(GovernanceError::NotFound);
    };
    let runtime = state.runtime()?;

    let copy_material = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Read, true, None).await;
                require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;

                let inv = qualified_table(&schema, "tf_invitations");
                let Some(r) = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT *, expires_at <= clock_timestamp() AS expired FROM {inv} WHERE id = $1"
                        ),
                        &[&invitation_id],
                    )
                    .await?
                else {
                    return Err(GovernanceError::NotFound);
                };
                let parsed = InvitationRow::from_pg(&r);
                if !parsed.can_copy() {
                    return Err(GovernanceError::NotFound);
                }
                parsed.copy_material.ok_or(GovernanceError::NotFound)
            })
        })
        .await?;

    let copy_json: Value =
        serde_json::from_str(&copy_material).map_err(|_| GovernanceError::Internal)?;
    let url = decode_invitation_copy(
        keyring,
        &workspace_id.to_string(),
        &invitation_id.to_string(),
        &copy_json,
    )
    .map_err(|_| GovernanceError::Internal)?;

    Ok(Json(InvitationLinkResponse { url }))
}

/// `POST /v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/resend`
pub async fn resend_invitation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, invitation_id_raw)): Path<(String, String)>,
    Json(body): Json<ResendInvitationBody>,
) -> Result<Json<CreatedInvitationResponse>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let invitation_id = parse_uuid(&invitation_id_raw)?;
    let request_id = parse_uuid(&body.request_id)?;
    let selected_member_id = match body.workspace_member_id.as_deref() {
        Some(raw) => Some(parse_uuid(raw)?),
        None => None,
    };

    let pool = state.pool.as_ref().ok_or(GovernanceError::Unavailable)?;
    let runtime = state.runtime()?;
    let ws_name: String = {
        let cp = pool.get().await.map_err(|_| GovernanceError::Unavailable)?;
        let Some(r) = cp
            .query_opt(
                "SELECT name FROM app.workspaces WHERE id = $1",
                &[&workspace_id],
            )
            .await?
        else {
            return Err(GovernanceError::NotFound);
        };
        r.get("name")
    };
    let keyring = state.email_delivery_keys.clone();
    let web_origin = state.config.web_origin.clone();
    let pool_c = pool.clone();

    let resp = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let ws_name_c = ws_name.clone();
            let kr = keyring.clone();
            let origin = web_origin.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;

                let inv = qualified_table(&schema, "tf_invitations");
                let prev_pg = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT *, expires_at <= clock_timestamp() AS expired FROM {inv} WHERE id = $1"
                        ),
                        &[&invitation_id],
                    )
                    .await?;
                let prev = prev_pg.as_ref().map(InvitationRow::from_pg);
                let workspace_member_id =
                    selected_member_id.or_else(|| prev.as_ref().and_then(|p| p.workspace_member_id));

                if let Some(existing) = recover_invitation_operation(
                    &*tx.tx,
                    &schema,
                    workspace_id,
                    request_id,
                    None,
                    Some(invitation_id),
                    workspace_member_id,
                    kr.is_some(),
                )
                .await?
                {
                    return Ok(existing);
                }

                let Some(prev) = prev else {
                    return Err(GovernanceError::NotFound);
                };
                if prev.workspace_member_id.is_some()
                    && prev.workspace_member_id != workspace_member_id
                {
                    return Err(GovernanceError::MemberLink(
                        MemberLinkError::MemberLinkConflict,
                    ));
                }
                let Some(prev_email) = prev.email.as_deref() else {
                    return Err(GovernanceError::NotFound);
                };
                if prev.kind != "email"
                    || prev.consumed_membership_id.is_some()
                    || prev.revoked_at.is_some()
                {
                    return Err(GovernanceError::NotFound);
                }

                if workspace_members_table_id(&*tx.tx, &schema).await?.is_some() {
                    let Some(mid) = workspace_member_id else {
                        return Err(GovernanceError::MemberLink(
                            MemberLinkError::MemberSelectionRequired,
                        ));
                    };
                    let recipient_ids = accounts_for_email(&pool_c, prev_email).await?;
                    require_workspace_member_invitation(
                        &*tx.tx,
                        &schema,
                        mid,
                        prev_email,
                        &recipient_ids,
                    )
                    .await?;
                }

                let canon = canonical_email(prev_email);
                let canon_sql = canonical_email_sql("email");
                let conflict = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id FROM {inv} \
                             WHERE {canon_sql} = $1 AND id <> $2 AND revoked_at IS NULL \
                               AND consumed_membership_id IS NULL AND expires_at > clock_timestamp() LIMIT 1"
                        ),
                        &[&canon, &invitation_id],
                    )
                    .await?;
                if conflict.is_some() {
                    return Err(GovernanceError::Conflict("invitation-request-conflict"));
                }

                tx.tx
                    .execute(
                        &format!(
                            "UPDATE {inv} SET revoked_at = clock_timestamp(), copy_material = NULL WHERE id = $1"
                        ),
                        &[&invitation_id],
                    )
                    .await?;
                cancel_delivery(&*tx.tx, workspace_id, invitation_id, kr.is_some()).await?;

                let carried = if invitation_choices_installed(&*tx.tx, &schema).await? {
                    Some(ResolvedChoices {
                        role: prev.role.clone(),
                        assignments: prev.assignments.clone(),
                    })
                } else {
                    None
                };
                let has_carried = carried.is_some();
                let issued = issue_invitation(
                    &*tx.tx,
                    &schema,
                    common_version,
                    workspace_id,
                    &ws_name_c,
                    actor.id,
                    prev_email,
                    request_id,
                    Some(invitation_id),
                    workspace_member_id,
                    carried,
                    &origin,
                    kr.as_deref(),
                )
                .await?;
                if has_carried
                    && let Some(ref sk) = prev.skipped
                    && !sk.is_empty()
                {
                    let sk_json =
                        serde_json::to_string(sk).map_err(|_| GovernanceError::Internal)?;
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {inv} SET skipped = $2::jsonb WHERE predecessor_id = $1"
                            ),
                            &[&invitation_id, &sk_json],
                        )
                        .await?;
                }
                Ok(issued)
            })
        })
        .await?;

    Ok(Json(resp))
}

/// `PUT /v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/choices`
pub async fn set_invitation_choices(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, invitation_id_raw)): Path<(String, String)>,
    Json(body): Json<InvitationChoicesBody>,
) -> Result<Json<InvitationView>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let invitation_id = parse_uuid(&invitation_id_raw)?;
    let email_delivery_enabled = state.email_delivery_keys.is_some();
    let runtime = state.runtime()?;

    let view = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let role_c = body.role.clone();
            let teams_c = body.teams.clone();
            let policies_c = body.policies.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;
                open_invitation(&*tx.tx, &schema, invitation_id).await?;
                let Some(choices) =
                    resolve_choices(&*tx.tx, &schema, &role_c, &teams_c, &policies_c, false)
                        .await?
                else {
                    return Err(GovernanceError::Conflict("invitations-unavailable"));
                };
                save_choices(
                    &*tx.tx,
                    &schema,
                    workspace_id,
                    actor.id,
                    invitation_id,
                    choices,
                    email_delivery_enabled,
                )
                .await
            })
        })
        .await?;

    Ok(Json(view))
}

/// `PUT /v1/workspaces/{workspaceId}/governance/teams/{teamId}/invitations/{invitationId}`
pub async fn set_invitation_team(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, team_id_raw, invitation_id_raw)): Path<(String, String, String)>,
    Json(body): Json<InvitationTeamEnrollmentBody>,
) -> Result<Json<InvitationView>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let team_id = parse_uuid(&team_id_raw)?;
    let invitation_id = parse_uuid(&invitation_id_raw)?;
    if !matches!(body.role.as_str(), "member" | "manager") {
        return Err(GovernanceError::InvalidRequest);
    }
    let email_delivery_enabled = state.email_delivery_keys.is_some();
    let runtime = state.runtime()?;

    let view = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let role_c = body.role.clone();
            let enrolled = body.enrolled;
            Box::pin(async move {
                let schema = tx.schema.clone();
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;
                let actor = require_workspace_admin(&*tx.tx, &schema, &user_id)
                    .await
                    .map_err(|_| GovernanceError::NotFound)?;
                let row = open_invitation(&*tx.tx, &schema, invitation_id).await?;
                team_exists(&*tx.tx, &schema, team_id, false).await?;

                let mut next_teams: Vec<InvitationTeamInput> = row
                    .assignments
                    .teams
                    .into_iter()
                    .filter(|t| t.id != team_id)
                    .map(|t| InvitationTeamInput {
                        id: t.id.to_string(),
                        role: t.role,
                    })
                    .collect();
                if enrolled {
                    next_teams.push(InvitationTeamInput {
                        id: team_id.to_string(),
                        role: role_c,
                    });
                }
                let next_policies: Vec<InvitationPolicyInput> = row
                    .assignments
                    .policies
                    .into_iter()
                    .map(|p| InvitationPolicyInput {
                        scope: p.scope,
                        permissions: p.permissions,
                    })
                    .collect();

                let Some(choices) = resolve_choices(
                    &*tx.tx,
                    &schema,
                    &row.role,
                    &next_teams,
                    &next_policies,
                    true,
                )
                .await?
                else {
                    return Err(GovernanceError::Conflict("invitations-unavailable"));
                };
                save_choices(
                    &*tx.tx,
                    &schema,
                    workspace_id,
                    actor.id,
                    invitation_id,
                    choices,
                    email_delivery_enabled,
                )
                .await
            })
        })
        .await?;

    Ok(Json(view))
}

/// `POST /v1/workspaces/{workspaceId}/governance/invitations/{invitationId}/revoke`
pub async fn revoke_invitation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, invitation_id_raw)): Path<(String, String)>,
) -> Result<Json<GovernanceSuccess>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let invitation_id = parse_uuid(&invitation_id_raw)?;
    let email_delivery_enabled = state.email_delivery_keys.is_some();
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

                let inv = qualified_table(&schema, "tf_invitations");
                let prev = tx
                    .tx
                    .query_opt(
                        &format!("SELECT workspace_member_id, revoked_at FROM {inv} WHERE id = $1"),
                        &[&invitation_id],
                    )
                    .await?;
                let updated = tx
                    .tx
                    .query_opt(
                        &format!(
                            "UPDATE {inv} SET revoked_at = COALESCE(revoked_at, clock_timestamp()), \
                                             copy_material = NULL \
                             WHERE id = $1 RETURNING id"
                        ),
                        &[&invitation_id],
                    )
                    .await?;
                if updated.is_none() {
                    return Err(GovernanceError::NotFound);
                }
                if let Some(ref p) = prev
                    && let Some(mid) = p.try_get::<_, Option<Uuid>>("workspace_member_id").ok().flatten()
                {
                    let _ = refresh_workspace_member_access(&*tx.tx, &schema, mid).await?;
                }
                cancel_delivery(&*tx.tx, workspace_id, invitation_id, email_delivery_enabled)
                    .await?;
                audit_log(
                    &*tx.tx,
                    &schema,
                    actor.id,
                    "invitation.revoke",
                    &invitation_id.to_string(),
                )
                .await?;
                if prev
                    .as_ref()
                    .is_some_and(|p| p.get::<_, Option<DateTime<Utc>>>("revoked_at").is_none())
                {
                    let members = active_recommendation_members(&*tx.tx, &schema).await?;
                    let _ = record_recommendation_change(
                        &*tx.tx,
                        &schema,
                        common_version,
                        "governance",
                        &invitation_id.to_string(),
                        &members,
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

/// `POST /v1/invitations/redeem`
pub async fn redeem_invitation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RedeemInvitationBody>,
) -> Result<Json<JoinedWorkspaceResponse>, GovernanceError> {
    let user = extract_user(&state, &headers).await?;
    let token = body.token.trim();
    if !validate_invitation_token(token) {
        return Err(GovernanceError::InvalidRequest);
    }
    let workspace_id_str = token
        .split('.')
        .next()
        .ok_or(GovernanceError::InvalidRequest)?;
    let workspace_id = parse_uuid(workspace_id_str)?;
    let token_hash = hash_invitation_token(token);

    let pool = state.pool.as_ref().ok_or(GovernanceError::Unavailable)?;
    let runtime = state.runtime()?;
    let accept_unverified = state.config.accept_unverified_email;

    // Fetch identity row from app.users before entering workspace tx.
    let (id_name, id_email, id_verified, id_image, id_rev): (
        String,
        String,
        bool,
        Option<String>,
        String,
    ) = {
        let cp = pool.get().await.map_err(|_| GovernanceError::Unavailable)?;
        let Some(r) = cp
            .query_opt(
                "SELECT name, email, email_verified, image, COALESCE(profile_revision, 0)::text AS revision \
                 FROM app.users WHERE id = $1",
                &[&user.id],
            )
            .await?
        else {
            return Err(GovernanceError::NotFound);
        };
        (
            r.get("name"),
            r.get("email"),
            r.get("email_verified"),
            r.get("image"),
            r.get("revision"),
        )
    };

    let membership_id = runtime
        .transaction(&workspace_id.to_string(), |tx| {
            let user_id = user.id.clone();
            let hash_c = token_hash.clone();
            let name_c = id_name.clone();
            let email_c = id_email.clone();
            let img_c = id_image.clone();
            let rev_c = id_rev.clone();
            Box::pin(async move {
                let schema = tx.schema.clone();
                let common_version = tx.common_version;
                let _ = lock_authorization(&*tx.tx, &schema, LockMode::Write, true, None).await;

                let inv = qualified_table(&schema, "tf_invitations");
                let mem = qualified_table(&schema, "tf_memberships");
                let mt = qualified_table(&schema, "tf_member_teams");
                let teams_tbl = qualified_table(&schema, "tf_teams");
                let redemptions = qualified_table(&schema, "tf_invitation_redemptions");

                tx.tx
                    .query(
                        &format!("SELECT id FROM {inv} WHERE token_hash = $1 FOR UPDATE"),
                        &[&hash_c],
                    )
                    .await?;
                let Some(inv_pg) = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT *, expires_at <= clock_timestamp() AS expired \
                             FROM {inv} WHERE token_hash = $1"
                        ),
                        &[&hash_c],
                    )
                    .await?
                else {
                    return Err(GovernanceError::NotFound);
                };
                let row = InvitationRow::from_pg(&inv_pg);
                if row.kind != "email" {
                    return Err(GovernanceError::NotFound);
                }
                let Some(inv_email) = row.email.as_deref() else {
                    return Err(GovernanceError::NotFound);
                };
                if (!id_verified && !accept_unverified)
                    || canonical_email(inv_email) != canonical_email(&email_c)
                {
                    return Err(GovernanceError::NotFound);
                }

                // If already consumed by this user's active membership, return idempotently.
                let existing = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id FROM {mem} WHERE user_id = $1 AND removed_at IS NULL"
                        ),
                        &[&user_id],
                    )
                    .await?;
                if let Some(consumed_id) = row.consumed_membership_id {
                    if existing
                        .as_ref()
                        .is_some_and(|e| e.get::<_, Uuid>("id") == consumed_id)
                    {
                        return Ok(consumed_id);
                    }
                    return Err(GovernanceError::NotFound);
                }
                if row.expired || row.revoked_at.is_some() {
                    return Err(GovernanceError::NotFound);
                }

                // Block redemption if this user was removed after the invitation was created.
                let removed_after = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT 1 FROM {mem} m JOIN {inv} i ON i.id = $2 \
                             WHERE m.user_id = $1 AND m.removed_at >= i.created_at LIMIT 1"
                        ),
                        &[&user_id, &row.id],
                    )
                    .await?;
                if removed_after.is_some() {
                    return Err(GovernanceError::NotFound);
                }

                let registered = workspace_members_table_id(&*tx.tx, &schema)
                    .await?
                    .is_some();
                if registered && row.workspace_member_id.is_none() {
                    return Err(GovernanceError::MemberLink(
                        MemberLinkError::MemberSelectionRequired,
                    ));
                }

                let (membership_id, is_new) = if let Some(e) = existing {
                    (e.get::<_, Uuid>("id"), false)
                } else {
                    let mid = Uuid::new_v4();
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {mem} (id, user_id, role) VALUES ($1, $2, 'member')"
                            ),
                            &[&mid, &user_id],
                        )
                        .await?;
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {mt} (membership_id, team_id) \
                                 SELECT $1, id FROM {teams_tbl} WHERE name = '_everyone' \
                                 ON CONFLICT DO NOTHING"
                            ),
                            &[&mid],
                        )
                        .await?;
                    (mid, true)
                };

                if let Some(member_id) = row.workspace_member_id {
                    bind_workspace_member_account(&*tx.tx, &schema, member_id, &user_id, membership_id)
                        .await?;
                    let _ = project_workspace_member_profile(
                        &*tx.tx,
                        &schema,
                        workspace_id,
                        member_id,
                        membership_id,
                        MemberProfileInput {
                            user_id: &user_id,
                            revision: &rev_c,
                            name: &name_c,
                            email: &email_c,
                            image: img_c.as_deref(),
                        },
                    )
                    .await?;
                }

                if is_new {
                    // Apply invitation choices (role, teams, direct policies) & record any skipped.
                    if row.role == "admin" {
                        tx.tx
                            .execute(
                                &format!("UPDATE {mem} SET role = 'admin' WHERE id = $1"),
                                &[&membership_id],
                            )
                            .await?;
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
                    }
                    let mut skipped = SkippedChoices::default();
                    for t in &row.assignments.teams {
                        if scope_name(&*tx.tx, &schema, &PolicyScope::Collection { id: t.id })
                            .await?
                            .is_none()
                        {
                            skipped.teams.push(SkippedTeam {
                                id: t.id,
                                name: t.name.clone(),
                            });
                            continue;
                        }
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {mt} (membership_id, team_id, role) \
                                     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                                ),
                                &[&membership_id, &t.id, &t.role],
                            )
                            .await?;
                    }
                    let pg_installed = !row.assignments.policies.is_empty()
                        && table_person_grants_installed(&*tx.tx, &schema).await?;
                    let pg_tbl = qualified_table(&schema, "tf_table_person_grants");
                    for p in &row.assignments.policies {
                        let valid_perms: Vec<String> = p
                            .permissions
                            .iter()
                            .filter(|perm| POLICY_PERMISSIONS.contains(&perm.as_str()))
                            .cloned()
                            .collect();
                        if !pg_installed
                            || scope_name(&*tx.tx, &schema, &p.scope).await?.is_none()
                            || valid_perms.is_empty()
                        {
                            skipped.policies.push(SkippedPolicy {
                                scope: p.scope.clone(),
                                name: p.name.clone(),
                            });
                            continue;
                        }
                        let asset_id = p.scope.id();
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {pg_tbl} (membership_id, asset_id, permission) \
                                     SELECT $1, $2, unnest($3::text[]) ON CONFLICT DO NOTHING"
                                ),
                                &[&membership_id, &asset_id, &valid_perms],
                            )
                            .await?;
                    }
                    if let Some(recorded) = merge_skipped(row.skipped.clone(), Some(skipped)) {
                        let json_str = serde_json::to_string(&recorded)
                            .map_err(|_| GovernanceError::Internal)?;
                        tx.tx
                            .execute(
                                &format!("UPDATE {inv} SET skipped = $2::jsonb WHERE id = $1"),
                                &[&row.id, &json_str],
                            )
                            .await?;
                    }
                    if row.role == "admin"
                        || !row.assignments.teams.is_empty()
                        || !row.assignments.policies.is_empty()
                    {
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
                }

                tx.tx
                    .execute(
                        &format!(
                            "UPDATE {inv} SET consumed_membership_id = $2, copy_material = NULL WHERE id = $1"
                        ),
                        &[&row.id, &membership_id],
                    )
                    .await?;
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {redemptions} (invitation_id, membership_id) \
                             VALUES ($1, $2) ON CONFLICT DO NOTHING"
                        ),
                        &[&row.id, &membership_id],
                    )
                    .await?;
                audit_log(
                    &*tx.tx,
                    &schema,
                    membership_id,
                    "invitation.redeem",
                    &row.id.to_string(),
                )
                .await?;
                let active_members = active_recommendation_members(&*tx.tx, &schema).await?;
                let _ = record_recommendation_change(
                    &*tx.tx,
                    &schema,
                    common_version,
                    "governance",
                    &row.id.to_string(),
                    &active_members,
                    false,
                )
                .await;

                Ok::<_, GovernanceError>(membership_id)
            })
        })
        .await?;

    // Ensure workspace membership index in control plane is synced.
    if let Ok(cp) = pool.get().await {
        let _ = cp
            .execute(
                "INSERT INTO app.workspace_memberships (workspace_id, user_id) VALUES ($1, $2) \
                 ON CONFLICT DO NOTHING",
                &[&workspace_id, &user.id],
            )
            .await;
    }

    Ok(Json(JoinedWorkspaceResponse {
        workspace_id,
        membership_id,
    }))
}
