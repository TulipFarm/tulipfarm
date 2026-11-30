//! Wave 6 Temporal workflows (Coding / Spawnbox / App hosting):
//! - `codingRun`
//! - `taskCodingRun`
//! - `codeSession` (with `codeSessionSignal`)
//! - `workflowCodingStepV1`
//! - `appBuild`
//! - `appPublish`
//! - `appRollback`
//! - `appProjectEdge`
//! - `appServerPublish`
//! - `appServerRollback`
//! - `appServerResize`
//! - `appDraftHost`

use std::time::Duration;

use temporalio_common::RetryPolicy;
use temporalio_macros::{workflow, workflow_methods};
use temporalio_workflow::{
    ActivityOptions, ContinueAsNewOptions, SyncWorkflowContext, WorkflowContext, WorkflowResult,
};

use crate::activities::CoreActivities;
use crate::activities::coding_apps::{
    AppOperationInput, CodeSessionInput, CodeSessionSignal, CodingRunInput, WorkflowCodingStepInput,
};

const CODE_SESSION_MAX_STEPS: u32 = 200;

#[workflow]
#[derive(Default)]
pub struct CodingRunWorkflow;

#[workflow_methods]
impl CodingRunWorkflow {
    #[run(name = "codingRun")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: CodingRunInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(30 * 60));
        opts.heartbeat_timeout = Some(Duration::from_secs(60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::run_coding_turn, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct TaskCodingRunWorkflow;

#[workflow_methods]
impl TaskCodingRunWorkflow {
    #[run(name = "taskCodingRun")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: CodingRunInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(30 * 60));
        opts.heartbeat_timeout = Some(Duration::from_secs(60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::run_task_coding_turn, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct CodeSessionWorkflow {
    pending_signals: Vec<CodeSessionSignal>,
}

#[workflow_methods]
impl CodeSessionWorkflow {
    #[signal(name = "codeSessionSignal")]
    pub fn on_signal(&mut self, _ctx: &mut SyncWorkflowContext<Self>, signal: CodeSessionSignal) {
        self.pending_signals.push(signal);
    }

    #[run(name = "codeSession")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        mut input: CodeSessionInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(15 * 60));
        opts.heartbeat_timeout = Some(Duration::from_secs(60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());

        for _ in 0..CODE_SESSION_MAX_STEPS {
            let next_sig = ctx.state_mut(|s| {
                if s.pending_signals.is_empty() {
                    None
                } else {
                    Some(s.pending_signals.remove(0))
                }
            });

            let step = ctx
                .execute_activity(
                    CoreActivities::advance_code_session,
                    (input.clone(), next_sig),
                    opts.clone(),
                )
                .await?;

            if let Some(stage) = step.next_stage {
                input.stage = Some(stage);
            }

            match step.status.as_str() {
                "done" => return Ok(()),
                "wait" => {
                    let delay = Duration::from_millis(step.wait_ms.unwrap_or(60_000));
                    tokio::select! {
                        biased;
                        _ = ctx.wait_condition(|s| !s.pending_signals.is_empty()) => {}
                        _ = ctx.timer(delay) => {}
                    }
                }
                _ => {}
            }

            if ctx.continue_as_new_suggested() {
                return Err(ctx
                    .continue_as_new(input, ContinueAsNewOptions::default())
                    .unwrap_err());
            }
        }

        Err(ctx
            .continue_as_new(input, ContinueAsNewOptions::default())
            .unwrap_err())
    }
}

#[workflow]
#[derive(Default)]
pub struct WorkflowCodingStepV1Workflow;

#[workflow_methods]
impl WorkflowCodingStepV1Workflow {
    #[run(name = "workflowCodingStepV1")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: WorkflowCodingStepInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(30 * 60));
        opts.heartbeat_timeout = Some(Duration::from_secs(60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::execute_workflow_coding_step, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct AppBuildWorkflow;

#[workflow_methods]
impl AppBuildWorkflow {
    #[run(name = "appBuild")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: AppOperationInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(20 * 60));
        opts.heartbeat_timeout = Some(Duration::from_secs(60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::run_app_build, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct AppPublishWorkflow;

#[workflow_methods]
impl AppPublishWorkflow {
    #[run(name = "appPublish")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: AppOperationInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(15 * 60));
        opts.heartbeat_timeout = Some(Duration::from_secs(60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::run_app_publish, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct AppRollbackWorkflow;

#[workflow_methods]
impl AppRollbackWorkflow {
    #[run(name = "appRollback")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: AppOperationInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(10 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::run_app_rollback, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct AppProjectEdgeWorkflow;

#[workflow_methods]
impl AppProjectEdgeWorkflow {
    #[run(name = "appProjectEdge")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: AppOperationInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(10 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::run_app_project_edge, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct AppServerPublishWorkflow;

#[workflow_methods]
impl AppServerPublishWorkflow {
    #[run(name = "appServerPublish")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: AppOperationInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(15 * 60));
        opts.heartbeat_timeout = Some(Duration::from_secs(60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::run_app_server_publish, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct AppServerRollbackWorkflow;

#[workflow_methods]
impl AppServerRollbackWorkflow {
    #[run(name = "appServerRollback")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: AppOperationInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(10 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::run_app_server_rollback, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct AppServerResizeWorkflow;

#[workflow_methods]
impl AppServerResizeWorkflow {
    #[run(name = "appServerResize")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: AppOperationInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(10 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::run_app_server_resize, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct AppDraftHostWorkflow;

#[workflow_methods]
impl AppDraftHostWorkflow {
    #[run(name = "appDraftHost")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: AppOperationInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(15 * 60));
        opts.heartbeat_timeout = Some(Duration::from_secs(60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::run_app_draft_host, input, opts)
            .await?;
        Ok(())
    }
}
