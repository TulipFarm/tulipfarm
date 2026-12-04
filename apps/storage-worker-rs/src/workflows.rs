use std::time::Duration;

use temporalio_common::RetryPolicy;
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{ActivityOptions, WorkflowContext, WorkflowResult};

use crate::activities::StorageActivities;

#[workflow]
#[derive(Default)]
pub struct InitializeIsolatedWorkspaceWorkflow;

#[workflow_methods]
impl InitializeIsolatedWorkspaceWorkflow {
    #[run(name = "initializeIsolatedWorkspace")]
    pub async fn run(ctx: &mut WorkflowContext<Self>, workspace_id: String) -> WorkflowResult<()> {
        let retry = RetryPolicy::builder()
            .initial_interval(Duration::from_secs(5))
            .maximum_interval(Duration::from_secs(300))
            .maximum_attempts(5)
            .build();
        let opts = ActivityOptions::with_start_to_close_timeout(Duration::from_secs(300))
            .retry_policy(retry)
            .build();
        ctx.execute_activity(
            StorageActivities::initialize_workspace_storage,
            workspace_id,
            opts,
        )
        .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct StorageHealthCheckWorkflow;

#[workflow_methods]
impl StorageHealthCheckWorkflow {
    #[run(name = "storageHealthCheck")]
    pub async fn run(_ctx: &mut WorkflowContext<Self>) -> WorkflowResult<String> {
        Ok("isolated-v1".to_owned())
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
        let retry = RetryPolicy::builder()
            .initial_interval(Duration::from_secs(1))
            .maximum_interval(Duration::from_secs(10))
            .maximum_attempts(5)
            .build();
        for _batch in 0..20 {
            let opts = ActivityOptions::with_start_to_close_timeout(Duration::from_secs(30))
                .retry_policy(retry.clone())
                .build();
            let result = ctx
                .execute_activity(
                    StorageActivities::cleanup_table_history,
                    workspace_id.clone(),
                    opts,
                )
                .await?;
            if result == "completed" {
                return Ok("completed".to_owned());
            }
        }
        Ok("more".to_owned())
    }
}
