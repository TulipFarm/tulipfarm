#![forbid(unsafe_code)]

pub mod policy;
pub mod sources;

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio_postgres::Transaction;
use tulipfarm_workspace_storage::qualified;
use uuid::Uuid;

pub use policy::{ReviewPolicy, read_review_policy, should_ask};
pub use sources::{
    ImportReference, SourceDependency, current_table_sources, require_no_mcp_derived,
    require_table_files, require_table_import_reference, require_table_sources,
};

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
        let row = tx.query_opt(&sql, &[&schema]).await?;
        if row.is_none() {
            return Err(AccessError::Denied);
        }
        return Ok(());
    }

    let deadline = Instant::now() + Duration::from_millis(LOCK_BUDGET_MS);
    let mut backoff_ms = 25u64;
    loop {
        tx.execute("SAVEPOINT tf_auth_lock", &[]).await?;
        match tx.query_opt(&sql, &[&schema]).await {
            Ok(Some(_)) => {
                tx.execute("RELEASE SAVEPOINT tf_auth_lock", &[]).await?;
                return Ok(());
            }
            Ok(None) => {
                tx.execute("RELEASE SAVEPOINT tf_auth_lock", &[]).await?;
                return Err(AccessError::Denied);
            }
            Err(err) => {
                let code = err.code().map(|c| c.code());
                let retryable = matches!(code, Some("55P03"));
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
    Ok(Member {
        id: row.try_get("id")?,
        user_id: row.try_get("user_id")?,
        role: row.try_get("role")?,
    })
}

async fn table_person_grants_installed(
    tx: &Transaction<'_>,
    schema: &str,
) -> Result<bool, AccessError> {
    let rel = qualified(schema, "tf_table_person_grants");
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
    let member = current_member(tx, schema, actor).await?;
    if member.role == "admin" {
        return Ok(true);
    }
    let permissions = implied_table_permissions(permission);
    let mt = qualified(schema, "tf_member_teams");
    let grants = qualified(schema, "tf_grants");
    let catalog = qualified(schema, "tf_table_catalog");

    let mut alternatives = vec![
        format!(
            "EXISTS (SELECT 1 FROM {mt} mt JOIN {grants} g ON g.team_id = mt.team_id \
             WHERE mt.membership_id = $1 AND g.asset_id = $2 AND g.permission = ANY($3::text[]))"
        ),
        format!(
            "EXISTS (SELECT 1 FROM {catalog} cat JOIN {grants} og ON og.asset_id = cat.owning_team_id \
             JOIN {mt} omt ON omt.team_id = og.team_id \
             WHERE cat.id = $2 AND omt.membership_id = $1 \
               AND og.permission <> 'table.create' AND og.permission = ANY($3::text[]))"
        ),
    ];

    if table_person_grants_installed(tx, schema).await? {
        let pg = qualified(schema, "tf_table_person_grants");
        alternatives.push(format!(
            "EXISTS (SELECT 1 FROM {pg} pg \
             WHERE pg.membership_id = $1 AND pg.asset_id = $2 AND pg.permission = ANY($3::text[]))"
        ));
        alternatives.push(format!(
            "EXISTS (SELECT 1 FROM {catalog} pcat JOIN {pg} opg ON opg.asset_id = pcat.owning_team_id \
             WHERE pcat.id = $2 AND opg.membership_id = $1 \
               AND opg.permission <> 'table.create' AND opg.permission = ANY($3::text[]))"
        ));
    }

    let sql = format!("SELECT ({}) AS allowed", alternatives.join(" OR "));
    let allowed: bool = tx
        .query_one(&sql, &[&actor.membership_id, &asset_id, &permissions])
        .await?
        .try_get("allowed")?;
    Ok(allowed)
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

fn implied_table_permissions(permission: &str) -> Vec<String> {
    let list: &[&str] = match permission {
        "table.row.read" => &[
            "table.row.read",
            "table.row.write",
            "table.schema.write",
            "table.admin",
        ],
        "table.row.write" => &["table.row.write", "table.schema.write", "table.admin"],
        "table.schema.write" => &["table.schema.write", "table.admin"],
        "table.admin" => &["table.admin"],
        other => &[other],
    };
    list.iter().map(|s| (*s).to_owned()).collect()
}
