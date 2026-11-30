//! Wave 4 Temporal workflows:
//! - `rebuildRecommendations` (with `wakeRecommendations` signal, on recommendations queue)
//! - `slackLinkPrompt`
//! - `slackDirectMessage`
//! - `slackDirectMessageFiles` (with unread-files fallback)
//! - `slackChannelAgent`
//! - `gmailHeartbeat`
//! - `workspaceMcpDiscovery`
//! - `skillImport`
//! - `conversationMaintenance`

use std::time::Duration;

use serde_json::Value;
use temporalio_common::RetryPolicy;
use temporalio_macros::{workflow, workflow_methods};
use temporalio_workflow::{
    ActivityOptions, ContinueAsNewOptions, SyncWorkflowContext, WorkflowContext, WorkflowResult,
};

use crate::activities::CoreActivities;
use crate::activities::integrations::{
    ConversationMaintenanceInput, RebuildRecommendationsInput, RecommendationActivities,
    SkillImportInput, SlackDmFilesInput, WorkspaceMcpDiscoveryInput,
};

const MAX_RECOMMENDATION_LOOPS: u32 = 100;

#[workflow]
#[derive(Default)]
pub struct RebuildRecommendationsWorkflow {
    woken: bool,
}

#[workflow_methods]
impl RebuildRecommendationsWorkflow {
    #[signal(name = "wakeRecommendations")]
    pub fn wake(&mut self, _ctx: &mut SyncWorkflowContext<Self>) {
        self.woken = true;
    }

    #[run(name = "rebuildRecommendations")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: RebuildRecommendationsInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(120));
        opts.retry_policy = Some(
            RetryPolicy::builder()
                .initial_interval(Duration::from_secs(2))
                .maximum_interval(Duration::from_secs(10))
                .maximum_attempts(3)
                .build(),
        );

        let mut loops = 0u32;
        loop {
            ctx.state_mut(|s| s.woken = false);
            let _ = ctx
                .execute_activity(
                    RecommendationActivities::generate_recommendations,
                    input.clone(),
                    opts.clone(),
                )
                .await?;

            loops += 1;
            let should_rerun = ctx.state(|s| s.woken);
            if !should_rerun {
                return Ok(());
            }
            if loops >= MAX_RECOMMENDATION_LOOPS || ctx.continue_as_new_suggested() {
                return Err(ctx
                    .continue_as_new(input, ContinueAsNewOptions::default())
                    .unwrap_err());
            }
        }
    }
}

#[workflow]
#[derive(Default)]
pub struct SlackLinkPromptWorkflow;

#[workflow_methods]
impl SlackLinkPromptWorkflow {
    #[run(name = "slackLinkPrompt")]
    pub async fn run(ctx: &mut WorkflowContext<Self>, payload: Value) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(30));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::deliver_slack_link_prompt, payload, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct SlackDirectMessageWorkflow;

#[workflow_methods]
impl SlackDirectMessageWorkflow {
    #[run(name = "slackDirectMessage")]
    pub async fn run(ctx: &mut WorkflowContext<Self>, payload: Value) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(30));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::deliver_slack_direct_message, payload, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct SlackDirectMessageFilesWorkflow;

#[workflow_methods]
impl SlackDirectMessageFilesWorkflow {
    #[run(name = "slackDirectMessageFiles")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: SlackDmFilesInput,
    ) -> WorkflowResult<()> {
        let mut admit_opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(90));
        admit_opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(10).build());

        match ctx
            .execute_activity(
                CoreActivities::admit_slack_direct_message_files,
                input.clone(),
                admit_opts,
            )
            .await
        {
            Ok(res) if !res.unread_fallback_needed => Ok(()),
            _ => {
                let mut fallback_opts =
                    ActivityOptions::start_to_close_timeout(Duration::from_secs(30));
                fallback_opts.retry_policy =
                    Some(RetryPolicy::builder().maximum_attempts(10).build());
                ctx.execute_activity(
                    CoreActivities::admit_slack_direct_message_unread_files,
                    input,
                    fallback_opts,
                )
                .await?;
                Ok(())
            }
        }
    }
}

#[workflow]
#[derive(Default)]
pub struct SlackChannelAgentWorkflow;

#[workflow_methods]
impl SlackChannelAgentWorkflow {
    #[run(name = "slackChannelAgent")]
    pub async fn run(ctx: &mut WorkflowContext<Self>, payload: Value) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(120));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::deliver_slack_channel_agent, payload, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct GmailHeartbeatWorkflow;

#[workflow_methods]
impl GmailHeartbeatWorkflow {
    #[run(name = "gmailHeartbeat")]
    pub async fn run(ctx: &mut WorkflowContext<Self>, workspace_id: String) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(8 * 60));
        opts.retry_policy = Some(
            RetryPolicy::builder()
                .initial_interval(Duration::from_secs(5 * 60))
                .maximum_attempts(3)
                .build(),
        );
        ctx.execute_activity(CoreActivities::process_gmail_heartbeat, workspace_id, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct WorkspaceMcpDiscoveryWorkflow;

#[workflow_methods]
impl WorkspaceMcpDiscoveryWorkflow {
    #[run(name = "workspaceMcpDiscovery")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: WorkspaceMcpDiscoveryInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(16 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::discover_workspace_mcp, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct SkillImportWorkflow;

#[workflow_methods]
impl SkillImportWorkflow {
    #[run(name = "skillImport")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: SkillImportInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(20 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::prepare_skill_import, input, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct ConversationMaintenanceWorkflow;

#[workflow_methods]
impl ConversationMaintenanceWorkflow {
    #[run(name = "conversationMaintenance")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: ConversationMaintenanceInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(9 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(
            CoreActivities::process_conversation_maintenance,
            input,
            opts,
        )
        .await?;
        Ok(())
    }
}
