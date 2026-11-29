//! Native Rust Temporal worker for `tulipfarm-storage-v1` using `temporalio-sdk 1.3`.

use crate::config::Config;
use crate::sweeps::cleanup_table_history_for_workspace;
use deadpool_postgres::Pool;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;
use temporalio_client::{Client, ClientOptions, Connection, ConnectionOptions, TlsOptions, Url};
use temporalio_common::worker::{WorkerDeploymentOptions, WorkerDeploymentVersion};
use temporalio_macros::{activities, workflow, workflow_methods};
use temporalio_sdk::{
    Runtime, Worker, WorkerOptions,
    activities::{ActivityContext, ActivityError},
};
use temporalio_workflow::{ActivityOptions, WorkflowContext, WorkflowResult};
use tulipfarm_db::MigrationCredentialResolver;
use tulipfarm_tables::advance_table_proposal as execute_advance_table_proposal;
use tulipfarm_workspace_storage::{
    ProvisionHooks, WorkspaceMaintenance, WorkspaceMaintenanceConfig, load_common_migrations,
};

const MAX_RECONCILE_CLEANUP_BATCHES: usize = 20;

#[derive(Clone)]
pub struct StorageActivities {
    resolver: MigrationCredentialResolver,
    maintenance: Option<Arc<WorkspaceMaintenance>>,
}

impl StorageActivities {
    pub fn new(
        resolver: MigrationCredentialResolver,
        maintenance: Option<Arc<WorkspaceMaintenance>>,
    ) -> Self {
        Self {
            resolver,
            maintenance,
        }
    }
}

#[activities]
impl StorageActivities {
    #[activity(name = "cleanupTableHistory")]
    pub async fn cleanup_table_history(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
    ) -> Result<String, ActivityError> {
        let (_had, deleted) = cleanup_table_history_for_workspace(&self.resolver, &workspace_id)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))?;
        if deleted > 0 {
            Ok("more".to_string())
        } else {
            Ok("completed".to_string())
        }
    }

    #[activity(name = "initializeWorkspaceStorage")]
    pub async fn initialize_workspace_storage(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
    ) -> Result<String, ActivityError> {
        let maintenance = self.maintenance.as_ref().ok_or_else(|| {
            ActivityError::from(std::io::Error::other(
                "workspace provisioning not configured (set WORKSPACE_PROVISIONING_DATABASE_URL, runtime/confirmation keyrings, and object storage)",
            ))
        })?;
        let res = maintenance
            .initialize_workspace_storage(&workspace_id)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e.to_string())))?;
        Ok(res.stage)
    }

    #[allow(dead_code)]
    #[activity(name = "advanceTableProposal")]
    pub async fn advance_table_proposal(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: (String, String),
    ) -> Result<String, ActivityError> {
        let (workspace_id, proposal_id) = input;
        let cred = self
            .resolver
            .resolve(&workspace_id)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e.to_string())))?;
        let outcome =
            execute_advance_table_proposal(&cred.connection_string, &workspace_id, &proposal_id)
                .await
                .map_err(|e| ActivityError::from(std::io::Error::other(e.to_string())))?;
        Ok(outcome.as_str().to_string())
    }
}

#[workflow]
#[derive(Default)]
pub struct StorageHealthCheckWorkflow;

#[workflow_methods]
impl StorageHealthCheckWorkflow {
    #[run(name = "storageHealthCheck")]
    pub async fn run(_ctx: &mut WorkflowContext<Self>) -> WorkflowResult<String> {
        Ok("isolated-v1".to_string())
    }
}

#[workflow]
#[derive(Default)]
pub struct InitializeIsolatedWorkspaceWorkflow;

#[workflow_methods]
impl InitializeIsolatedWorkspaceWorkflow {
    #[run(name = "initializeIsolatedWorkspace")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        workspace_id: String,
    ) -> WorkflowResult<String> {
        let res = ctx
            .execute_activity(
                StorageActivities::initialize_workspace_storage,
                workspace_id,
                ActivityOptions::start_to_close_timeout(Duration::from_secs(120)),
            )
            .await?;
        Ok(res)
    }
}

#[workflow]
#[derive(Default)]
pub struct ReconcileTableCleanupWorkflow;

#[workflow_methods]
impl ReconcileTableCleanupWorkflow {
    #[run(name = "reconcileTableCleanup")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        workspace_id: String,
    ) -> WorkflowResult<String> {
        for _ in 0..MAX_RECONCILE_CLEANUP_BATCHES {
            let status = ctx
                .execute_activity(
                    StorageActivities::cleanup_table_history,
                    workspace_id.clone(),
                    ActivityOptions::start_to_close_timeout(Duration::from_secs(300)),
                )
                .await?;
            if status == "completed" {
                return Ok("completed".to_string());
            }
        }
        Ok("more".to_string())
    }
}

pub async fn build_worker(
    config: &Config,
    registry_pool: Pool,
    resolver: MigrationCredentialResolver,
    hooks: Arc<dyn ProvisionHooks>,
) -> Result<(Runtime, Worker), Box<dyn std::error::Error + Send + Sync>> {
    let maintenance = if let Some(prov) = &config.provisioning {
        let migrations = load_common_migrations(&prov.common_migrations_dir)?;
        Some(Arc::new(WorkspaceMaintenance::new(
            WorkspaceMaintenanceConfig {
                app_pool: registry_pool,
                provisioning_database_url: prov.provisioning_database_url.clone(),
                workspace_database_endpoint: prov.workspace_database_endpoint.clone(),
                keyrings: prov.keyrings.clone(),
                migrations,
                soul_storage: prov.soul_storage.clone(),
                publish_rollout_target: true,
                hooks,
            },
        )))
    } else {
        None
    };

    let url = Url::from_str(&config.temporal_address)?;
    let tls_options = if config.temporal_tls || config.temporal_address.starts_with("https://") {
        Some(TlsOptions::default())
    } else {
        None
    };
    let connection_options = ConnectionOptions::new(url)
        .maybe_tls_options(tls_options)
        .maybe_api_key(config.temporal_api_key.clone())
        .build();
    let runtime = Runtime::from_current_tokio(Default::default())?;
    let connection = Connection::connect(connection_options).await?;
    let client = Client::new(
        connection,
        ClientOptions::new(config.temporal_namespace.clone()).build(),
    )?;

    let worker_options = WorkerOptions::new(config.task_queue.clone())
        .deployment_options(
            WorkerDeploymentOptions::new(
                WorkerDeploymentVersion::builder()
                    .deployment_name("tulipfarm-storage-worker-rust")
                    .build_id("0.1.0")
                    .build(),
            )
            .build(),
        )
        .register_activities(StorageActivities::new(resolver, maintenance))
        .register_workflow::<StorageHealthCheckWorkflow>()?
        .register_workflow::<InitializeIsolatedWorkspaceWorkflow>()?
        .register_workflow::<ReconcileTableCleanupWorkflow>()?
        .build();

    let worker = Worker::new(&runtime, client, worker_options)?;
    Ok((runtime, worker))
}
