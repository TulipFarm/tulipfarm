#![forbid(unsafe_code)]

mod activities;
mod config;
mod sweeps;
mod workflows;

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use temporalio_client::{Client, ClientOptions, Connection};
use temporalio_sdk::runtime::worker_tuner::{FixedSizeSlotSupplier, TunerHolder};
use temporalio_sdk::{Runtime, Worker, WorkerOptions};
use tokio::sync::watch;
use tulipfarm_config::{env_map_with_secret_files, read_build_info};
use tulipfarm_db::build_pool_with_timeouts;
use tulipfarm_telemetry::{TelemetryReporter, init_telemetry, start_otlp_metrics};
use tulipfarm_workspace_storage::{ProvisionHooks, WorkspaceMaintenance};

use crate::activities::StorageActivities;
use crate::config::{MIGRATION_REGISTRY_POOL_MAX, SECRET_FILE_VARS, StorageWorkerConfig};
use crate::sweeps::BackgroundSweeps;
use crate::workflows::{
    InitializeIsolatedWorkspaceWorkflow, ReconcileTableCleanupWorkflow, StorageHealthCheckWorkflow,
};

const DEFAULT_FIXED_SLOTS: usize = 100;

pub async fn run_with_hooks(hooks: Arc<dyn ProvisionHooks>) -> Result<()> {
    let build_info = read_build_info("storage-maintenance", Some(Path::new("version.json")));
    init_telemetry(&build_info);
    let env_map = env_map_with_secret_files(SECRET_FILE_VARS)?;
    let telemetry = start_otlp_metrics(&build_info, &env_map);

    let config = StorageWorkerConfig::from_env_and_args(env_map)?;

    let maintenance = Arc::new(
        WorkspaceMaintenance::new(config.maintenance.clone(), Some(hooks))
            .context("failed to initialize workspace maintenance")?,
    );

    let registry = build_pool_with_timeouts(
        &config.migration_registry_database_url,
        MIGRATION_REGISTRY_POOL_MAX,
        Some("pg_catalog"),
        Duration::from_secs(5),
        Some(10_000),
    )
    .context("failed to initialize migration registry pool")?;

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let sweeps = BackgroundSweeps::new(
        maintenance.clone(),
        registry.clone(),
        config.migration_keyring.clone(),
        config.table_cleanup_batch_rows,
        config.disposable_emails.clone(),
    );
    let audit_handle = tokio::spawn(maintenance.clone().run_audit_purge(shutdown_rx.clone()));
    let sweep_handle = tokio::spawn(sweeps.run_loop(shutdown_rx));

    let run_result = run_temporal_worker(
        &config,
        maintenance.clone(),
        registry.clone(),
        telemetry.clone(),
    )
    .await;

    let _ = shutdown_tx.send(true);
    let _ = audit_handle.await;
    let _ = sweep_handle.await;
    if let Some(reporter) = telemetry {
        reporter.flush().await;
    }
    registry.close();
    maintenance.close();

    run_result
}

async fn run_temporal_worker(
    config: &StorageWorkerConfig,
    maintenance: Arc<WorkspaceMaintenance>,
    registry: deadpool_postgres::Pool,
    telemetry: Option<Arc<TelemetryReporter>>,
) -> Result<()> {
    let runtime = Runtime::from_current_tokio(Default::default())
        .context("failed to initialize Temporal runtime")?;
    let conn_opts = config.temporal_connection_options()?;
    let connection = Connection::connect(conn_opts)
        .await
        .context("failed to connect to Temporal")?;
    let client = Client::new(
        connection,
        ClientOptions::new(config.temporal_namespace.clone()).build(),
    )
    .context("failed to build Temporal client")?;

    let tuner = TunerHolder::builder()
        .workflow_task_slot_supplier(FixedSizeSlotSupplier::new(DEFAULT_FIXED_SLOTS))
        .activity_task_slot_supplier(FixedSizeSlotSupplier::new(1))
        .local_activity_task_slot_supplier(FixedSizeSlotSupplier::new(DEFAULT_FIXED_SLOTS))
        .nexus_task_slot_supplier(FixedSizeSlotSupplier::new(DEFAULT_FIXED_SLOTS))
        .build();

    let activities = StorageActivities {
        maintenance,
        registry,
        migration_keyring: config.migration_keyring.clone(),
        cleanup_batch_rows: config.table_cleanup_batch_rows,
        execution_batch_rows: config.table_execution_batch_rows,
        execution_cutover_rows: config.table_execution_cutover_rows,
        telemetry,
    };

    let worker_options = WorkerOptions::new(config.temporal_task_queue.clone())
        .tuner(tuner)
        .graceful_shutdown_period(Duration::from_secs(60))
        .register_workflow::<InitializeIsolatedWorkspaceWorkflow>()
        .context("failed to register initializeIsolatedWorkspace")?
        .register_workflow::<StorageHealthCheckWorkflow>()
        .context("failed to register storageHealthCheck")?
        .register_workflow::<ReconcileTableCleanupWorkflow>()
        .context("failed to register reconcileTableCleanup")?
        .register_activities(activities)
        .build();

    let mut worker = Worker::new(&runtime, client, worker_options)
        .context("failed to create Temporal worker")?;

    tracing::info!(
        namespace = %config.temporal_namespace,
        task_queue = %config.temporal_task_queue,
        "Storage maintenance worker started"
    );

    let shutdown_handle = worker.shutdown_handle();
    tokio::spawn(async move {
        let ctrl_c = tokio::signal::ctrl_c();
        #[cfg(unix)]
        {
            if let Ok(mut sigterm) =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            {
                tokio::select! {
                    _ = ctrl_c => {}
                    _ = sigterm.recv() => {}
                }
            } else {
                let _ = ctrl_c.await;
            }
        }
        #[cfg(not(unix))]
        {
            let _ = ctrl_c.await;
        }
        tracing::info!("Shutting down storage maintenance worker");
        shutdown_handle();
    });

    worker
        .run()
        .await
        .context("Temporal worker exited with error")?;
    Ok(())
}
