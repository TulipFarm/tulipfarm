use std::time::Duration;

use deadpool_postgres::Pool;
use tokio::sync::watch;
use uuid::Uuid;

use crate::{WorkspaceStorageError, qualified, workspace_names_from_uuid};

const WORKSPACES: i64 = 100;
const ROWS: i64 = 1000;
const INTERVAL: Duration = Duration::from_secs(60);

pub async fn run_audit_purge(pool: &Pool, mut shutdown: watch::Receiver<bool>) {
    let mut after = None;
    let mut backlog = false;
    while !*shutdown.borrow() {
        let delay = match sweep_audit_history(pool, after).await {
            Ok(page) => {
                if page.failures > 0 {
                    tracing::error!(
                        job = "audit-purge",
                        failures = page.failures,
                        "Audit purge incomplete"
                    );
                }
                after = page.next_after;
                backlog |= page.backlog;
                if after.is_some() {
                    continue;
                }
                if std::mem::take(&mut backlog) {
                    Duration::from_secs(1)
                } else {
                    INTERVAL
                }
            }
            Err(error) => {
                tracing::error!(job = "audit-purge", %error, "Audit purge sweep failed");
                INTERVAL
            }
        };
        if tokio::time::timeout(delay, shutdown.changed())
            .await
            .is_ok()
        {
            break;
        }
    }
}

#[derive(Default)]
pub struct AuditSweepResult {
    pub next_after: Option<Uuid>,
    pub deleted: u64,
    pub backlog: bool,
    pub failures: usize,
}

pub async fn sweep_audit_history(
    pool: &Pool,
    after: Option<Uuid>,
) -> Result<AuditSweepResult, WorkspaceStorageError> {
    let rows = pool
        .get()
        .await?
        .query(
            "SELECT workspace_id FROM app.workspace_storage
         WHERE stage='ready' AND ($1::uuid IS NULL OR workspace_id > $1)
         ORDER BY workspace_id LIMIT $2",
            &[&after, &WORKSPACES],
        )
        .await?;
    let mut result = AuditSweepResult::default();
    for row in &rows {
        let workspace_id: Uuid = row.try_get("workspace_id")?;
        match purge_batch(pool, workspace_id).await {
            Ok(deleted) => {
                result.deleted += deleted;
                result.backlog |= deleted == ROWS as u64;
            }
            Err(error) => {
                result.failures += 1;
                tracing::warn!(%workspace_id, pg_code = error.pg_code(), %error, "Audit history purge failed");
            }
        }
        if rows.len() == WORKSPACES as usize {
            result.next_after = Some(workspace_id);
        }
    }
    Ok(result)
}

async fn purge_batch(pool: &Pool, workspace_id: Uuid) -> Result<u64, WorkspaceStorageError> {
    let schema = workspace_names_from_uuid(workspace_id).schema;
    let ledger = qualified(&schema, "tf_common_migrations");
    let history = qualified(&schema, "tf_audit_history");
    let policy = qualified(&schema, "tf_audit_policy");
    let client = pool.get().await?;
    if client
        .query_opt(
            &format!("SELECT 1 FROM {ledger} WHERE name='0189_workspace_audit.sql'"),
            &[],
        )
        .await?
        .is_none()
    {
        return Ok(0);
    }
    Ok(client
        .execute(
            &format!(
                "WITH expired AS (
               SELECT id FROM {history}
               WHERE occurred_at < (
                 SELECT greatest(expired_before, now()-make_interval(days=>retention_days))
                 FROM {policy} WHERE id=1
               )
               ORDER BY occurred_at,id LIMIT $1 FOR UPDATE SKIP LOCKED
             )
             DELETE FROM {history} h USING expired e WHERE h.id=e.id"
            ),
            &[&ROWS],
        )
        .await?)
}
