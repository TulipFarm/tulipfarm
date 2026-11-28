//! Native Rust Temporal worker for `tulipfarm-storage-v1` using `temporalio-sdk 1.3`.

use crate::config::Config;
use crate::sweeps::cleanup_table_history_for_workspace;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;
use temporalio_client::{Client, ClientOptions, Connection, ConnectionOptions, Url};
use temporalio_common::worker::{WorkerDeploymentOptions, WorkerDeploymentVersion};
use temporalio_macros::{activities, workflow, workflow_methods};
use temporalio_sdk::{
    Runtime, Worker, WorkerOptions,
    activities::{ActivityContext, ActivityError},
};
use temporalio_workflow::{ActivityOptions, WorkflowContext, WorkflowResult};
use tulipfarm_db::MigrationCredentialResolver;

const MAX_RECONCILE_CLEANUP_BATCHES: usize = 20;

#[derive(Clone)]
pub struct StorageActivities {
    resolver: MigrationCredentialResolver,
}

impl StorageActivities {
    pub fn new(resolver: MigrationCredentialResolver) -> Self {
        Self { resolver }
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
        let _ = workspace_id;
        Err(ActivityError::from(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "initializeWorkspaceStorage is not yet ported to Rust; keep TS storage-maintenance active until workspace provisioning migrates",
        )))
    }

    #[allow(dead_code)]
    #[activity(name = "advanceTableProposal")]
    pub async fn advance_table_proposal(
        self: Arc<Self>,
        _ctx: ActivityContext,
        _input: (String, String),
    ) -> Result<String, ActivityError> {
        Err(ActivityError::from(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "advanceTableProposal is not yet ported to Rust; keep TS storage-maintenance active until table execution migrates",
        )))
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
    resolver: MigrationCredentialResolver,
) -> Result<(Runtime, Worker), Box<dyn std::error::Error + Send + Sync>> {
    let url = Url::from_str(&config.temporal_address)?;
    let connection_options = ConnectionOptions::new(url).build();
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
        .register_activities(StorageActivities::new(resolver))
        .register_workflow::<StorageHealthCheckWorkflow>()?
        .register_workflow::<InitializeIsolatedWorkspaceWorkflow>()?
        .register_workflow::<ReconcileTableCleanupWorkflow>()?
        .build();

    let worker = Worker::new(&runtime, client, worker_options)?;
    Ok((runtime, worker))
}
