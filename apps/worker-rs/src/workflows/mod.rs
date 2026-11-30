//! Wave 1 Temporal workflows for `tulipfarm-worker`.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use temporalio_common::RetryPolicy;
use temporalio_macros::{workflow, workflow_methods};
use temporalio_workflow::{ActivityOptions, ContinueAsNewOptions, WorkflowContext, WorkflowResult};

use crate::activities::{CoreActivities, KnowledgeActivities};

const RETENTION_BATCHES_PER_RUN: usize = 200;
const RETENTION_PAUSE: Duration = Duration::from_secs(1);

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

/// Input payload matching `knowledgeRetentionPurge(input: { workspaceId: string })`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeRetentionPurgeInput {
    pub workspace_id: String,
}

/// Parity with `apps/worker/src/knowledge-retention-workflows.ts#knowledgeRetentionPurge`.
#[workflow]
#[derive(Default)]
pub struct KnowledgeRetentionPurgeWorkflow;

#[workflow_methods]
impl KnowledgeRetentionPurgeWorkflow {
    #[run(name = "knowledgeRetentionPurge")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: KnowledgeRetentionPurgeInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(120));
        opts.retry_policy = Some(
            RetryPolicy::builder()
                .initial_interval(Duration::from_secs(10))
                .backoff_coefficient(2.0)
                .maximum_interval(Duration::from_secs(60))
                .maximum_attempts(3)
                .build(),
        );

        for _ in 0..RETENTION_BATCHES_PER_RUN {
            let removed = ctx
                .execute_activity(
                    KnowledgeActivities::purge_expired_knowledge,
                    input.workspace_id.clone(),
                    opts.clone(),
                )
                .await?;
            if removed == 0 {
                return Ok(());
            }
            ctx.timer(RETENTION_PAUSE).await;
        }

        Err(ctx
            .continue_as_new(input, ContinueAsNewOptions::default())
            .unwrap_err())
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
