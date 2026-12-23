use std::sync::Arc;
use std::time::Instant;

use deadpool_postgres::Pool;
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};
use tulipfarm_keyring::Keyring;
use tulipfarm_tables::{
    AdvanceOutcome, CleanupResult, TableExecutionConfig, advance_table_proposal,
    run_table_cleanup_batch,
};
use tulipfarm_telemetry::TelemetryReporter;
use tulipfarm_workspace_storage::{WorkspaceMaintenance, resolve_migration_credential};
use uuid::Uuid;

pub struct StorageActivities {
    pub maintenance: Arc<WorkspaceMaintenance>,
    pub registry: Pool,
    pub migration_keyring: Keyring,
    pub cleanup_batch_rows: usize,
    pub execution_batch_rows: usize,
    pub execution_cutover_rows: usize,
    pub telemetry: Option<Arc<TelemetryReporter>>,
}

#[activities]
impl StorageActivities {
    #[activity(name = "initializeWorkspaceStorage")]
    pub async fn initialize_workspace_storage(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
    ) -> Result<(), ActivityError> {
        let started = Instant::now();
        let result = self
            .maintenance
            .initialize_workspace_storage(&workspace_id)
            .await;
        let duration_ms = started.elapsed().as_secs_f64() * 1000.0;
        match result {
            Ok(()) => {
                if let Some(reporter) = &self.telemetry {
                    reporter.record_operation_duration(
                        "workspace.storage.initialize",
                        "ok",
                        duration_ms,
                    );
                }
                tracing::info!(
                    operation = "workspace.storage.initialize",
                    %workspace_id,
                    duration_ms = started.elapsed().as_millis(),
                    "call_succeeded"
                );
                Ok(())
            }
            Err(err) => {
                if let Some(reporter) = &self.telemetry {
                    reporter.record_operation_duration(
                        "workspace.storage.initialize",
                        "error",
                        duration_ms,
                    );
                }
                tracing::error!(
                    operation = "workspace.storage.initialize",
                    %workspace_id,
                    duration_ms = started.elapsed().as_millis(),
                    error = %err,
                    "call_failed"
                );
                Err(ActivityError::from(anyhow::Error::new(err)))
            }
        }
    }

    #[activity(name = "cleanupTableHistory")]
    pub async fn cleanup_table_history(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
    ) -> Result<String, ActivityError> {
        let resolved =
            resolve_migration_credential(&self.registry, &self.migration_keyring, &workspace_id)
                .await
                .map_err(|err| {
                    tracing::error!(
                        operation = "table.cleanup",
                        %workspace_id,
                        error = %err,
                        "call_failed"
                    );
                    ActivityError::from(anyhow::anyhow!("table-cleanup-retry"))
                })?;

        let limit = i64::try_from(self.cleanup_batch_rows).unwrap_or(100);
        let outcome = run_table_cleanup_batch(&resolved.connection_string, &workspace_id, limit)
            .await
            .map_err(|err| {
                tracing::error!(
                    operation = "table.cleanup",
                    %workspace_id,
                    pg_code = err.pg_code(),
                    error = %err,
                    "call_failed"
                );
                ActivityError::from(anyhow::anyhow!("table-cleanup-retry"))
            })?;

        let status = match outcome {
            CleanupResult::Completed => "completed",
            CleanupResult::More => "more",
            CleanupResult::Deferred => {
                return Err(ActivityError::from(anyhow::anyhow!("table-cleanup-retry")));
            }
        };
        Ok(status.to_owned())
    }

    #[allow(dead_code)]
    #[activity(name = "advanceTableProposal")]
    pub async fn advance_table_proposal(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
        proposal_id: String,
    ) -> Result<String, ActivityError> {
        let started = Instant::now();
        let proposal_uuid = Uuid::parse_str(&proposal_id).map_err(|err| {
            if let Some(reporter) = &self.telemetry {
                reporter.record_operation_duration(
                    "table.proposal.advance",
                    "error",
                    started.elapsed().as_secs_f64() * 1000.0,
                );
            }
            tracing::error!(
                operation = "table.proposal.advance",
                %workspace_id,
                %proposal_id,
                error = %err,
                "table-execution-retry"
            );
            ActivityError::from(anyhow::anyhow!("table-execution-retry"))
        })?;
        let resolved =
            resolve_migration_credential(&self.registry, &self.migration_keyring, &workspace_id)
                .await
                .map_err(|err| {
                    if let Some(reporter) = &self.telemetry {
                        reporter.record_operation_duration(
                            "table.proposal.advance",
                            "error",
                            started.elapsed().as_secs_f64() * 1000.0,
                        );
                    }
                    tracing::error!(
                        operation = "table.proposal.advance",
                        %workspace_id,
                        %proposal_id,
                        error = %err,
                        "table-execution-retry"
                    );
                    ActivityError::from(anyhow::anyhow!("table-execution-retry"))
                })?;

        let exec_config = TableExecutionConfig {
            batch_rows: i32::try_from(self.execution_batch_rows).unwrap_or(100),
            cutover_rows: i32::try_from(self.execution_cutover_rows).unwrap_or(16),
        };
        let outcome = advance_table_proposal(
            &resolved.connection_string,
            &workspace_id,
            proposal_uuid,
            &exec_config,
        )
        .await
        .map_err(|err| {
            if let Some(reporter) = &self.telemetry {
                reporter.record_operation_duration(
                    "table.proposal.advance",
                    "error",
                    started.elapsed().as_secs_f64() * 1000.0,
                );
            }
            tracing::error!(
                operation = "table.proposal.advance",
                %workspace_id,
                %proposal_id,
                error = %err,
                "table-execution-retry"
            );
            ActivityError::from(anyhow::anyhow!("table-execution-retry"))
        })?;

        let status = match outcome {
            AdvanceOutcome::Completed => "completed",
            AdvanceOutcome::More => "more",
            AdvanceOutcome::Wait => "wait",
            AdvanceOutcome::Blocked => "blocked",
            AdvanceOutcome::Publish => "publish",
        };
        if let Some(reporter) = &self.telemetry {
            reporter.record_operation_duration(
                "table.proposal.advance",
                status,
                started.elapsed().as_secs_f64() * 1000.0,
            );
        }
        Ok(status.to_owned())
    }
}
