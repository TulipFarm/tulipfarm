//! Wave 3 Core infrastructure workflows:
//! - `sendEmailWorkflow`
//! - `deliverEmailWorkflow`
//! - `executeTableProposal` (cross-queue activity dispatch to `storageQueue`)
//! - `prepareAgentSave`

use std::time::Duration;

use temporalio_common::RetryPolicy;
use temporalio_macros::{workflow, workflow_methods};
use temporalio_workflow::{ActivityOptions, ContinueAsNewOptions, WorkflowContext, WorkflowResult};

use crate::activities::CoreActivities;
use crate::activities::core_infra::EmailMessage;

/// Delay after `waits` consecutive no-progress attempts: 250 ms doubling up to 60 s.
pub fn table_proposal_wait_ms(waits: u32) -> u64 {
    let shift = waits.saturating_sub(1).min(10);
    250u64.saturating_mul(1u64 << shift).min(60_000)
}

#[workflow]
#[derive(Default)]
pub struct SendEmailWorkflow;

#[workflow_methods]
impl SendEmailWorkflow {
    #[run(name = "sendEmailWorkflow")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: (String, EmailMessage),
    ) -> WorkflowResult<()> {
        let (to, message) = input;
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(60));
        opts.retry_policy = Some(
            RetryPolicy::builder()
                .initial_interval(Duration::from_secs(2))
                .maximum_attempts(5)
                .build(),
        );
        ctx.execute_activity(CoreActivities::send_email, (to, message), opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct DeliverEmailWorkflow;

#[workflow_methods]
impl DeliverEmailWorkflow {
    #[run(name = "deliverEmailWorkflow")]
    pub async fn run(ctx: &mut WorkflowContext<Self>, id: String) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::deliver_email, id, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct ExecuteTableProposalWorkflow;

#[workflow_methods]
impl ExecuteTableProposalWorkflow {
    #[run(name = "executeTableProposal")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: (String, String, String, Option<u32>),
    ) -> WorkflowResult<()> {
        let (workspace_id, proposal_id, storage_queue, waits) = input;
        let mut publish_opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(120));
        publish_opts.retry_policy = Some(
            RetryPolicy::builder()
                .initial_interval(Duration::from_secs(1))
                .maximum_interval(Duration::from_secs(30))
                .maximum_attempts(5)
                .build(),
        );

        let mut advance_opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(30));
        advance_opts.task_queue = Some(storage_queue.clone());
        advance_opts.retry_policy = Some(
            RetryPolicy::builder()
                .initial_interval(Duration::from_secs(1))
                .maximum_interval(Duration::from_secs(10))
                .maximum_attempts(10)
                .build(),
        );

        let mut current_waits = waits.unwrap_or(0);
        for _ in 0..100 {
            let status = ctx
                .execute_activity(
                    CoreActivities::advance_table_proposal,
                    (workspace_id.clone(), proposal_id.clone()),
                    advance_opts.clone(),
                )
                .await?;
            if status == "completed" || status == "blocked" {
                return Ok(());
            }
            if status == "publish" {
                ctx.execute_activity(
                    CoreActivities::publish_table_proposal,
                    (workspace_id.clone(), proposal_id.clone()),
                    publish_opts.clone(),
                )
                .await?;
            }
            current_waits = if status == "wait" {
                current_waits.saturating_add(1)
            } else {
                0
            };
            let sleep_ms = if current_waits > 0 {
                table_proposal_wait_ms(current_waits)
            } else {
                100
            };
            ctx.timer(Duration::from_millis(sleep_ms)).await;
        }

        Err(ctx
            .continue_as_new(
                (
                    workspace_id,
                    proposal_id,
                    storage_queue,
                    Some(current_waits),
                ),
                ContinueAsNewOptions::default(),
            )
            .unwrap_err())
    }
}

#[workflow]
#[derive(Default)]
pub struct PrepareAgentSaveWorkflow;

#[workflow_methods]
impl PrepareAgentSaveWorkflow {
    #[run(name = "prepareAgentSave")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: (String, String),
    ) -> WorkflowResult<String> {
        let (workspace_id, command_id) = input;
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(120));
        opts.retry_policy = Some(
            RetryPolicy::builder()
                .initial_interval(Duration::from_secs(2))
                .maximum_attempts(5)
                .build(),
        );
        let res = ctx
            .execute_activity(
                CoreActivities::prepare_agent_definition,
                (workspace_id, command_id),
                opts,
            )
            .await?;
        Ok(res)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_proposal_wait_backoff_matches_typescript() {
        assert_eq!(table_proposal_wait_ms(1), 250);
        assert_eq!(table_proposal_wait_ms(2), 500);
        assert_eq!(table_proposal_wait_ms(3), 1_000);
        assert_eq!(table_proposal_wait_ms(9), 60_000);
        assert_eq!(table_proposal_wait_ms(20), 60_000);
    }
}
