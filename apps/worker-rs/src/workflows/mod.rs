//! Temporal workflows for `tulipfarm-worker`.

pub mod agents;
pub mod coding_apps;
pub mod core_infra;
pub mod integrations;
pub mod knowledge;

use std::time::Duration;

use temporalio_common::RetryPolicy;
use temporalio_macros::{workflow, workflow_methods};
use temporalio_workflow::{ActivityOptions, WorkflowContext, WorkflowResult};

use crate::activities::CoreActivities;

pub use agents::{
    AgentEvalRunWorkflow, AgentPlanRecoveryWorkflow, AgentPlanStepWorkflow,
    AgentTaskRecoveryWorkflow, AgentTaskStepWorkflow, BoundedAgentToolWorkflow,
    BusinessWorkflowV1, ConversationReplyWorkflow, PlanDocumentWorkflow,
};
pub use coding_apps::{
    AppBuildWorkflow, AppDraftHostWorkflow, AppProjectEdgeWorkflow, AppPublishWorkflow,
    AppRollbackWorkflow, AppServerPublishWorkflow, AppServerResizeWorkflow,
    AppServerRollbackWorkflow, CodeSessionWorkflow, CodingRunWorkflow, TaskCodingRunWorkflow,
    WorkflowCodingStepV1Workflow,
};

pub use core_infra::{
    DeliverEmailWorkflow, ExecuteTableProposalWorkflow, PrepareAgentSaveWorkflow,
    SendEmailWorkflow,
};
pub use integrations::{
    ConversationMaintenanceWorkflow, GmailHeartbeatWorkflow, RebuildRecommendationsWorkflow,
    SkillImportWorkflow, SlackChannelAgentWorkflow, SlackDirectMessageFilesWorkflow,
    SlackDirectMessageWorkflow, SlackLinkPromptWorkflow, WorkspaceMcpDiscoveryWorkflow,
};
pub use knowledge::{
    AtlassianKnowledgeSyncWorkflow, GithubKnowledgeSyncWorkflow, GoogleKnowledgeSyncWorkflow,
    KnowledgeDefaultsSyncWorkflow, KnowledgeIngestWorkflow, KnowledgeKeepSyncInput,
    KnowledgeKeepSyncWorkflow, KnowledgeRetentionPurgeInput, KnowledgeRetentionPurgeWorkflow,
    SlackKnowledgeSyncWorkflow,
};

/// Parity with `apps/worker/src/workflows.ts#healthCheck`.
#[workflow]
#[derive(Default)]
pub struct HealthCheckWorkflow;

#[workflow_methods]
impl HealthCheckWorkflow {
    #[run(name = "healthCheck")]
    pub async fn run(ctx: &mut WorkflowContext<Self>) -> WorkflowResult<String> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(2));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        let res = ctx.execute_activity(CoreActivities::ping, (), opts).await?;
        Ok(res)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retention_input_serializes_camel_case_workspace_id() {
        let input = KnowledgeRetentionPurgeInput {
            workspace_id: "11111111-2222-4333-8444-555555555555".to_string(),
        };
        let json = serde_json::to_string(&input).expect("serialize");
        assert_eq!(
            json,
            r#"{"workspaceId":"11111111-2222-4333-8444-555555555555"}"#
        );
        let decoded: KnowledgeRetentionPurgeInput =
            serde_json::from_str(&json).expect("deserialize");
        assert_eq!(decoded, input);
    }
}
