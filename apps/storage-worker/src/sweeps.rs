//! Background maintenance sweeps matching `invitation-expiry.ts` and `table-cleanup.ts`.
//! Uses `tulipfarm-db` (`tokio-postgres` + `deadpool-postgres`).

use std::time::Duration;
use tracing::{info, warn};
use tulipfarm_db::{
    CapabilityError, MigrationCredentialResolver, PgPool, create_pool, qualified,
    tokio_postgres::{self, Transaction},
};
use uuid::Uuid;

const INVITATION_WORKSPACE_BATCH: i64 = 100;
const INVITATION_ROW_BATCH: i64 = 1000;
const TABLE_CLEANUP_WORKSPACE_BATCH: i64 = 10;
const CLEANUP_DELETE_BATCH: i64 = 500;
const WORKSPACE_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Default, Clone, Copy)]
pub struct InvitationSweepStats {
    pub workspaces_checked: usize,
    pub cleared_rows: u64,
    pub skipped_workspaces: usize,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct TableCleanupSweepStats {
    pub workspaces_checked: usize,
    pub workspaces_with_candidates: usize,
    pub deleted_rows: u64,
    pub skipped_workspaces: usize,
}

pub fn create_registry_pool(database_url: &str) -> Result<PgPool, String> {
    create_pool(database_url, 4).map_err(|e| e.to_string())
}

async fn apply_safe_session_settings(tx: &Transaction<'_>) -> Result<(), tokio_postgres::Error> {
    tx.batch_execute("SET LOCAL search_path = pg_catalog; SET LOCAL statement_timeout = '10000';")
        .await
}

async fn fence_workspace_access(
    tx: &Transaction<'_>,
    workspace_id: Uuid,
    exclusive: bool,
) -> Result<bool, tokio_postgres::Error> {
    let installed = tx
        .query_opt(
            "SELECT 1 FROM pg_proc p \
             JOIN pg_namespace n ON n.oid = p.pronamespace \
             WHERE n.nspname = 'app' AND p.proname = 'workspace_access'",
            &[],
        )
        .await?;

    if installed.is_none() {
        return Ok(true);
    }

    let row = tx
        .query_one(
            "SELECT app.workspace_access($1::uuid, $2::boolean) AS allowed",
            &[&workspace_id, &exclusive],
        )
        .await?;

    Ok(row.get::<_, bool>("allowed"))
}

async fn list_ready_workspaces_page(
    registry: &PgPool,
    after: Option<Uuid>,
    limit: i64,
) -> Result<Vec<Uuid>, String> {
    let client = registry
        .get()
        .await
        .map_err(|e| format!("registry pool checkout failed: {e}"))?;

    let rows = if let Some(cursor) = after {
        client
            .query(
                "SELECT workspace_id FROM app.workspace_storage \
                 WHERE stage = 'ready' AND workspace_id > $1 \
                 ORDER BY workspace_id LIMIT $2",
                &[&cursor, &limit],
            )
            .await
            .map_err(|e| e.to_string())?
    } else {
        client
            .query(
                "SELECT workspace_id FROM app.workspace_storage \
                 WHERE stage = 'ready' \
                 ORDER BY workspace_id LIMIT $1",
                &[&limit],
            )
            .await
            .map_err(|e| e.to_string())?
    };

    Ok(rows
        .into_iter()
        .map(|r| r.get::<_, Uuid>("workspace_id"))
        .collect())
}

/// Exact port of `sweepExpiredInvitationCopyMaterial` in `packages/workspaces/src/invitation-expiry.ts`.
pub async fn run_invitation_expiry_sweep(
    registry: &PgPool,
    resolver: &MigrationCredentialResolver,
) -> Result<InvitationSweepStats, String> {
    let mut stats = InvitationSweepStats::default();
    let mut after: Option<Uuid> = None;

    loop {
        let workspace_ids =
            list_ready_workspaces_page(registry, after, INVITATION_WORKSPACE_BATCH).await?;
        if workspace_ids.is_empty() {
            break;
        }
        after = workspace_ids.last().copied();

        for workspace_id in workspace_ids {
            stats.workspaces_checked += 1;
            let ws_str = workspace_id.to_string();
            let cred = match resolver.resolve(&ws_str).await {
                Ok(c) => c,
                Err(CapabilityError::WorkspaceUnavailable(_)) => {
                    stats.skipped_workspaces += 1;
                    continue;
                }
                Err(e) => {
                    warn!(workspace_id = %ws_str, error = %e, "invitation-expiry credential resolve failed");
                    stats.skipped_workspaces += 1;
                    continue;
                }
            };

            match clear_expired_invitations_in_workspace(
                &cred.connection_string,
                &cred.schema,
                workspace_id,
            )
            .await
            {
                Ok(cleared) => stats.cleared_rows += cleared,
                Err(e) => {
                    warn!(workspace_id = %ws_str, error = %e, "invitation-expiry workspace sweep failed");
                    stats.skipped_workspaces += 1;
                }
            }
        }
    }

    Ok(stats)
}

async fn clear_expired_invitations_in_workspace(
    connection_string: &str,
    schema: &str,
    workspace_id: Uuid,
) -> Result<u64, String> {
    let pool = create_pool(connection_string, 1).map_err(|e| e.to_string())?;
    let mut client = tokio::time::timeout(WORKSPACE_CONNECT_TIMEOUT, pool.get())
        .await
        .map_err(|_| "workspace connection timed out".to_string())?
        .map_err(|e| format!("workspace connect failed: {e}"))?;

    let table = qualified(schema, "tf_invitations");
    let update_sql = format!(
        "UPDATE {table} SET copy_material = NULL \
         WHERE id IN ( \
           SELECT id FROM {table} \
           WHERE expires_at <= clock_timestamp() AND copy_material IS NOT NULL \
           ORDER BY expires_at, id LIMIT $1 \
         ) AND expires_at <= clock_timestamp()"
    );

    let mut total_cleared = 0u64;
    loop {
        let tx = client.transaction().await.map_err(|e| e.to_string())?;
        apply_safe_session_settings(&tx)
            .await
            .map_err(|e| e.to_string())?;
        if !fence_workspace_access(&tx, workspace_id, false)
            .await
            .map_err(|e| e.to_string())?
        {
            let _ = tx.rollback().await;
            break;
        }

        match tx.execute(&update_sql, &[&INVITATION_ROW_BATCH]).await {
            Ok(affected) => {
                tx.commit().await.map_err(|e| e.to_string())?;
                total_cleared += affected;
                if affected < INVITATION_ROW_BATCH as u64 {
                    break;
                }
            }
            Err(e) => {
                let _ = tx.rollback().await;
                if is_missing_relation_or_column(&e) {
                    break;
                }
                return Err(e.to_string());
            }
        }
    }

    Ok(total_cleared)
}

/// Exact port of `createTableCleanupMaintenance` in `apps/worker/src/table-cleanup.ts`
/// and `packages/tables/src/cleanup.ts`.
pub async fn run_table_cleanup_sweep(
    registry: &PgPool,
    resolver: &MigrationCredentialResolver,
) -> Result<TableCleanupSweepStats, String> {
    let mut stats = TableCleanupSweepStats::default();
    let mut after: Option<Uuid> = None;

    loop {
        let workspace_ids =
            list_ready_workspaces_page(registry, after, TABLE_CLEANUP_WORKSPACE_BATCH).await?;
        if workspace_ids.is_empty() {
            break;
        }
        after = workspace_ids.last().copied();

        for workspace_id in workspace_ids {
            stats.workspaces_checked += 1;
            match cleanup_table_history_for_workspace(resolver, &workspace_id.to_string()).await {
                Ok((had_candidates, deleted)) => {
                    if had_candidates {
                        stats.workspaces_with_candidates += 1;
                    }
                    stats.deleted_rows += deleted;
                }
                Err(e) => {
                    warn!(workspace_id = %workspace_id, error = %e, "table-cleanup workspace sweep failed");
                    stats.skipped_workspaces += 1;
                }
            }
        }
    }

    Ok(stats)
}

pub async fn cleanup_table_history_for_workspace(
    resolver: &MigrationCredentialResolver,
    workspace_id: &str,
) -> Result<(bool, u64), String> {
    let parsed_uuid =
        Uuid::parse_str(workspace_id.trim()).map_err(|e| format!("invalid workspace uuid: {e}"))?;
    let cred = resolver
        .resolve(workspace_id)
        .await
        .map_err(|e| e.to_string())?;

    let pool = create_pool(&cred.connection_string, 1).map_err(|e| e.to_string())?;
    let mut client = tokio::time::timeout(WORKSPACE_CONNECT_TIMEOUT, pool.get())
        .await
        .map_err(|_| "workspace connection timed out".to_string())?
        .map_err(|e| format!("workspace connect failed: {e}"))?;

    let tx = client.transaction().await.map_err(|e| e.to_string())?;
    apply_safe_session_settings(&tx)
        .await
        .map_err(|e| e.to_string())?;

    let allowed = fence_workspace_access(&tx, parsed_uuid, false)
        .await
        .map_err(|e| e.to_string())?;
    if !allowed {
        let _ = tx.rollback().await;
        return Ok((false, 0));
    }

    let proposals = qualified(&cred.schema, "tf_table_proposals");
    let row_history = qualified(&cred.schema, "tf_table_row_history_data");
    let row_requests = qualified(&cred.schema, "tf_table_row_requests");

    let check_sql = format!(
        "SELECT (\
            EXISTS (SELECT 1 FROM {proposals} WHERE status IN ('applied', 'dismissed', 'failed') AND updated_at < clock_timestamp() - interval '30 days') \
            OR EXISTS (SELECT 1 FROM {row_history} WHERE created_at < clock_timestamp() - interval '90 days') \
            OR EXISTS (SELECT 1 FROM {row_requests} WHERE status IN ('completed', 'failed', 'cancelled') AND updated_at < clock_timestamp() - interval '30 days')\
        ) AS has_candidates"
    );

    let has_candidates: bool = match tx.query_one(&check_sql, &[]).await {
        Ok(row) => row.get::<_, bool>("has_candidates"),
        Err(e) if is_missing_relation_or_column(&e) => {
            let _ = tx.rollback().await;
            return Ok((false, 0));
        }
        Err(e) => {
            let _ = tx.rollback().await;
            return Err(e.to_string());
        }
    };

    if !has_candidates {
        tx.commit().await.map_err(|e| e.to_string())?;
        return Ok((false, 0));
    }

    let mut deleted = 0u64;
    let prune_queries = [
        format!(
            "DELETE FROM {row_history} WHERE ctid IN (\
                SELECT ctid FROM {row_history} \
                WHERE created_at < clock_timestamp() - interval '90 days' \
                LIMIT $1\
            )"
        ),
        format!(
            "DELETE FROM {row_requests} WHERE id IN (\
                SELECT id FROM {row_requests} \
                WHERE status IN ('completed', 'failed', 'cancelled') \
                  AND updated_at < clock_timestamp() - interval '30 days' \
                LIMIT $1\
            )"
        ),
    ];

    for q in prune_queries {
        match tx.execute(&q, &[&CLEANUP_DELETE_BATCH]).await {
            Ok(affected) => deleted += affected,
            Err(e) if is_missing_relation_or_column(&e) => {}
            Err(e) => {
                let _ = tx.rollback().await;
                return Err(e.to_string());
            }
        }
    }

    tx.commit().await.map_err(|e| e.to_string())?;
    info!(workspace_id = %workspace_id, deleted, "table cleanup pass completed");
    Ok((true, deleted))
}

fn is_missing_relation_or_column(err: &tokio_postgres::Error) -> bool {
    if let Some(db_err) = err.as_db_error() {
        return matches!(db_err.code().code(), "42P01" | "42703" | "3F000");
    }
    false
}
