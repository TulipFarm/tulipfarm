#![forbid(unsafe_code)]

pub mod capabilities;
mod departure;
pub use departure::can_leave;
pub mod policy;
pub mod sources;

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio_postgres::Transaction;
use tokio_postgres::types::Type;
use tulipfarm_workspace_storage::qualified;
use uuid::Uuid;

pub use capabilities::{
    AssetGrant, CapabilityTeam, EffectiveCapabilities, TableAsset, TablePermission,
    effective_capabilities, resolve_member_capabilities,
};
pub use policy::{ReviewPolicy, read_review_policy, should_ask};
pub use sources::{
    ImportReference, SourceDependency, chat_erased, current_table_sources, require_no_mcp_derived,
    require_skill_file_sources, require_table_files, require_table_import_reference,
    require_table_sources, skill_file_sources,
};
pub use tulipfarm_error::{DomainError, ErrorClass};

#[derive(Debug, Error)]
pub enum AccessError {
    #[error("Resource not found")]
    Denied,
    #[error("MCP egress denied")]
    McpEgressDenied,
    #[error("invalid policy: {0}")]
    InvalidPolicy(String),
    #[error("postgres error: {0}")]
    Pg(#[from] tokio_postgres::Error),
}

impl From<&AccessError> for DomainError {
    fn from(error: &AccessError) -> Self {
        match error {
            AccessError::Denied => Self::PermissionDenied {
                reason: "Resource not found",
            },
            AccessError::McpEgressDenied => Self::PermissionDenied {
                reason: "MCP egress denied",
            },
            AccessError::InvalidPolicy(diagnostic) => Self::InternalDefect {
                diagnostic: diagnostic.clone(),
            },
            AccessError::Pg(error) => Self::from(error),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HumanActor {
    pub user_id: String,
    pub membership_id: Uuid,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Member {
    pub id: Uuid,
    pub user_id: String,
    pub role: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentPermission {
    Read,
    Edit,
    Delete,
    Invoke,
    Manage,
}

impl AgentPermission {
    fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Edit => "edit",
            Self::Delete => "delete",
            Self::Invoke => "invoke",
            Self::Manage => "manage",
        }
    }
}

pub async fn require_agent_grant(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    agent_id: Uuid,
    permission: AgentPermission,
) -> Result<(), AccessError> {
    agent_grant(tx, schema, actor, agent_id, permission, false).await
}

pub(crate) async fn require_agent_definition_read(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    agent_id: Uuid,
) -> Result<(), AccessError> {
    agent_grant(tx, schema, actor, agent_id, AgentPermission::Read, true).await
}

async fn agent_grant(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    agent_id: Uuid,
    permission: AgentPermission,
    include_deleted: bool,
) -> Result<(), AccessError> {
    current_member(tx, schema, actor).await?;
    let granted = tx
        .query_opt(
            &format!(
                "SELECT 1 FROM {} a \
                 WHERE a.id = $1 AND a.saved_revision IS NOT NULL AND ($4 OR a.deleted_at IS NULL) \
                   AND (EXISTS (SELECT 1 FROM {} gp WHERE gp.agent_id = a.id AND gp.membership_id = $2 \
                         AND (gp.permission = $3 OR ($3 = 'read' AND gp.permission = 'manage'))) \
                     OR EXISTS (SELECT 1 FROM {} gt JOIN {} gm ON gm.team_id = gt.team_id \
                         WHERE gt.agent_id = a.id AND gm.membership_id = $2 \
                         AND (gt.permission = $3 OR ($3 = 'read' AND gt.permission = 'manage'))))",
                qualified(schema, "tf_agents"),
                qualified(schema, "tf_agent_person_grants"),
                qualified(schema, "tf_agent_grants"),
                qualified(schema, "tf_member_teams"),
            ),
            &[&agent_id, &actor.membership_id, &permission.as_str(), &include_deleted],
        )
        .await?;
    granted.map(|_| ()).ok_or(AccessError::Denied)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LockMode {
    Read,
    Write,
}

const LOCK_BUDGET_MS: u64 = 15_000;

pub async fn lock_authorization(
    tx: &Transaction<'_>,
    schema: &str,
    mode: LockMode,
    retry: bool,
) -> Result<(), AccessError> {
    let lock_table = qualified(schema, "tf_authorization_lock");
    let (advisory_fn, row_mode) = match mode {
        LockMode::Read => ("pg_advisory_xact_lock_shared", "SHARE"),
        LockMode::Write => ("pg_advisory_xact_lock", "UPDATE"),
    };
    let sql = format!(
        "SELECT authorization_lock.id \
         FROM (SELECT {advisory_fn}(hashtextextended($1, 518204))) queue, \
              {lock_table} authorization_lock \
         WHERE authorization_lock.id = 1 FOR {row_mode} OF authorization_lock"
    );

    if !retry {
        let row = tx.query_typed_opt(&sql, &[(&schema, Type::TEXT)]).await?;
        if row.is_none() {
            return Err(AccessError::Denied);
        }
        return Ok(());
    }

    let deadline = Instant::now() + Duration::from_millis(LOCK_BUDGET_MS);
    let mut backoff_ms = 25u64;
    loop {
        let params = [(
            &schema as &(dyn tokio_postgres::types::ToSql + Sync),
            Type::TEXT,
        )];
        let (save, lock, release) = tokio::join!(
            biased;
            tx.batch_execute("SAVEPOINT tf_auth_lock"),
            tx.query_typed_opt(&sql, &params),
            tx.batch_execute("RELEASE SAVEPOINT tf_auth_lock"),
        );
        save?;
        match lock {
            Ok(row) => {
                release?;
                return row.map(|_| ()).ok_or(AccessError::Denied);
            }
            Err(err) => {
                let retryable = tulipfarm_error::classify_sqlstate(err.code())
                    == ErrorClass::TransientContention;
                let _ = tx.execute("ROLLBACK TO SAVEPOINT tf_auth_lock", &[]).await;
                let _ = tx.execute("RELEASE SAVEPOINT tf_auth_lock", &[]).await;
                if !retryable || Instant::now() >= deadline {
                    return Err(AccessError::Pg(err));
                }
                tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                backoff_ms = (backoff_ms * 2).min(250);
            }
        }
    }
}

pub async fn has_active_membership(
    tx: &Transaction<'_>,
    schema: &str,
    user: &str,
) -> Result<bool, tokio_postgres::Error> {
    tx.query_typed_opt(
        &format!(
            "SELECT 1 FROM {} WHERE user_id=$1 AND removed_at IS NULL LIMIT 1",
            qualified(schema, "tf_memberships")
        ),
        &[(&user, Type::TEXT)],
    )
    .await
    .map(|row| row.is_some())
}

pub async fn current_member(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
) -> Result<Member, AccessError> {
    let row = tx
        .query_opt(
            &format!(
                "SELECT id, user_id, role FROM {} WHERE id = $1 AND user_id = $2 AND removed_at IS NULL",
                qualified(schema, "tf_memberships")
            ),
            &[&actor.membership_id, &actor.user_id],
        )
        .await?
        .ok_or(AccessError::Denied)?;
    decode_member(row)
}

pub async fn lock_and_resolve_member(
    tx: &Transaction<'_>,
    schema: &str,
    user: &str,
) -> Result<Member, AccessError> {
    lock_authorization(tx, schema, LockMode::Read, true).await?;
    let row = tx
        .query_typed_opt(
            &format!(
                "SELECT id, user_id, role FROM {} WHERE user_id=$1 AND removed_at IS NULL",
                qualified(schema, "tf_memberships")
            ),
            &[(&user, Type::TEXT)],
        )
        .await?
        .ok_or(AccessError::Denied)?;
    decode_member(row)
}

fn decode_member(row: tokio_postgres::Row) -> Result<Member, AccessError> {
    Ok(Member {
        id: row.try_get("id")?,
        user_id: row.try_get("user_id")?,
        role: row.try_get("role")?,
    })
}

async fn relation_installed(
    tx: &Transaction<'_>,
    schema: &str,
    name: &str,
) -> Result<bool, AccessError> {
    let rel = qualified(schema, name);
    let present = tx
        .query_one("SELECT to_regclass($1)::text AS relation", &[&rel])
        .await?
        .try_get::<_, Option<String>>("relation")?
        .is_some();
    Ok(present)
}

pub async fn can_access_table(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    asset_id: Uuid,
    permission: &str,
) -> Result<bool, AccessError> {
    let Some(permission) = TablePermission::parse(permission) else {
        current_member(tx, schema, actor).await?;
        return Ok(false);
    };
    capabilities::can_access_table_permission(tx, schema, actor, asset_id, permission).await
}

pub async fn require_table_permission(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    asset_id: Uuid,
    permission: &str,
) -> Result<(), AccessError> {
    if !can_access_table(tx, schema, actor, asset_id, permission).await? {
        return Err(AccessError::Denied);
    }
    Ok(())
}

pub async fn require_table_creation(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    team_id: Uuid,
) -> Result<(), AccessError> {
    let exists = tx
        .query_opt(
            &format!(
                "SELECT id FROM {} WHERE id = $1",
                qualified(schema, "tf_teams")
            ),
            &[&team_id],
        )
        .await?;
    if exists.is_none() {
        return Err(AccessError::Denied);
    }
    require_table_permission(tx, schema, actor, team_id, "table.create").await
}
