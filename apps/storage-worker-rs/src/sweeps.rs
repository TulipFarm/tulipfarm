use std::sync::Arc;
use std::time::Duration;

use deadpool_postgres::Pool;
use tokio::sync::watch;
use tulipfarm_keyring::Keyring;
use tulipfarm_tables::run_table_cleanup_batch;
use tulipfarm_workspace_storage::{
    DisposableEmails, WorkspaceMaintenance, expire_invitations_sweep, resolve_migration_credential,
};
use uuid::Uuid;

const SWEEP_INTERVAL: Duration = Duration::from_secs(60);
const INVITATION_WORKSPACE_BATCH: i64 = 100;
const INVITATION_EXPIRY_BATCH: i64 = 1000;
const TABLE_CLEANUP_WORKSPACE_BATCH: i64 = 10;
const REFERRAL_BATCH: i64 = 100;

pub struct BackgroundSweeps {
    maintenance: Arc<WorkspaceMaintenance>,
    registry: Pool,
    migration_keyring: Keyring,
    cleanup_batch_rows: usize,
    disposable: DisposableEmails,
    invitation_after: Option<Uuid>,
    table_after: Option<Uuid>,
    referral_after: Option<Uuid>,
}

impl BackgroundSweeps {
    pub fn new(
        maintenance: Arc<WorkspaceMaintenance>,
        registry: Pool,
        migration_keyring: Keyring,
        cleanup_batch_rows: usize,
        disposable: DisposableEmails,
    ) -> Self {
        Self {
            maintenance,
            registry,
            migration_keyring,
            cleanup_batch_rows,
            disposable,
            invitation_after: None,
            table_after: None,
            referral_after: None,
        }
    }

    pub async fn run_once(&mut self) {
        if let Err(err) = self.sweep_invitations().await {
            tracing::error!(job = "invitation-expiry", error = %err, "Invitation expiry sweep failed");
        }
        if let Err(err) = self.sweep_table_cleanup().await {
            tracing::error!(job = "table-cleanup", error = %err, "Table cleanup sweep failed");
        }
        if let Err(err) = self.sweep_referrals().await {
            tracing::error!(job = "referral-payout", error = %err, "Referral payout sweep failed");
        }
    }

    async fn sweep_referrals(&mut self) -> Result<(), String> {
        let result = self
            .maintenance
            .sweep_referrals(&self.disposable, self.referral_after, REFERRAL_BATCH)
            .await
            .map_err(|e| e.to_string())?;
        self.referral_after = result.next_after;
        if result.failures > 0 {
            return Err(format!(
                "Referral payout sweep incomplete ({} failures)",
                result.failures
            ));
        }
        Ok(())
    }

    async fn sweep_invitations(&mut self) -> Result<(), String> {
        let res = expire_invitations_sweep(
            &self.registry,
            &self.migration_keyring,
            self.invitation_after,
            INVITATION_WORKSPACE_BATCH,
            INVITATION_EXPIRY_BATCH,
        )
        .await
        .map_err(|e| e.to_string())?;
        self.invitation_after = res.next_after;
        if res.failures > 0 {
            return Err(format!(
                "Invitation expiry sweep incomplete ({} failures)",
                res.failures
            ));
        }
        Ok(())
    }

    async fn sweep_table_cleanup(&mut self) -> Result<(), String> {
        let client = self.registry.get().await.map_err(|e| e.to_string())?;
        let rows = client
            .query(
                "SELECT workspace_id \
                 FROM app.workspace_storage \
                 WHERE stage = 'ready' AND ($1::uuid IS NULL OR workspace_id > $1) \
                 ORDER BY workspace_id LIMIT $2",
                &[&self.table_after, &TABLE_CLEANUP_WORKSPACE_BATCH],
            )
            .await
            .map_err(|e| e.to_string())?;

        let mut failures = 0usize;
        for row in &rows {
            let workspace_id: Uuid = row.try_get("workspace_id").map_err(|e| e.to_string())?;
            let ws_str = workspace_id.hyphenated().to_string().to_lowercase();
            match resolve_migration_credential(&self.registry, &self.migration_keyring, &ws_str)
                .await
            {
                Ok(resolved) => {
                    let limit = i64::try_from(self.cleanup_batch_rows).unwrap_or(100);
                    if let Err(err) =
                        run_table_cleanup_batch(&resolved.connection_string, &ws_str, limit).await
                        && !err.is_schema_pending()
                    {
                        failures += 1;
                        tracing::warn!(%workspace_id, pg_code = err.pg_code(), error = %err, "table cleanup workspace failed");
                    }
                }
                Err(err) => {
                    failures += 1;
                    tracing::warn!(%workspace_id, error = %err, "table cleanup credential resolve failed");
                }
            }
            self.table_after = Some(workspace_id);
        }

        if (rows.len() as i64) < TABLE_CLEANUP_WORKSPACE_BATCH {
            self.table_after = None;
        }
        if failures > 0 {
            return Err(format!(
                "Table cleanup sweep incomplete ({failures} failures)"
            ));
        }
        Ok(())
    }

    pub async fn run_loop(mut self, mut shutdown: watch::Receiver<bool>) {
        let mut interval = tokio::time::interval(SWEEP_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = interval.tick() => {
                    if *shutdown.borrow() {
                        break;
                    }
                    self.run_once().await;
                }
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
            }
        }
    }
}
