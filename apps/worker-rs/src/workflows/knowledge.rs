//! All 8 Temporal workflows for the Knowledge worker queue (`{queue}-knowledge`).
//!
//! Exact parity with `apps/worker/src/knowledge-all-workflows.ts`:
//! 1. `knowledgeRetentionPurge`
//! 2. `knowledgeKeepSync` (with `patched("keep-forget-batch")` & `continue_as_new`)
//! 3. `knowledgeIngest`
//! 4. `knowledgeDefaultsSync`
//! 5. `googleKnowledgeSync`
//! 6. `slackKnowledgeSync`
//! 7. `githubKnowledgeSync`
//! 8. `atlassianKnowledgeSync`

use std::time::Duration;

use serde::{Deserialize, Serialize};
use temporalio_common::RetryPolicy;
use temporalio_macros::{workflow, workflow_methods};
use temporalio_workflow::{ActivityOptions, ContinueAsNewOptions, WorkflowContext, WorkflowResult};

use crate::activities::KnowledgeActivities;
use crate::activities::knowledge_keep::{
    FAILURE_BUSY, FAILURE_KEEP, FAILURE_PERMANENT, KnowledgeKeepAction, KnowledgeKeepBatchOutcome,
    KnowledgeKeepFailureKind, KnowledgeKeepOutcome,
};
use crate::activities::knowledge_sync::{KnowledgeWork, ProviderKnowledgeWork};

/// Input payload matching `knowledgeRetentionPurge(input: { workspaceId: string })`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeRetentionPurgeInput {
    pub workspace_id: String,
}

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

        for _ in 0..200 {
            let purged = ctx
                .execute_activity(
                    KnowledgeActivities::purge_expired_knowledge,
                    input.workspace_id.clone(),
                    opts.clone(),
                )
                .await?;
            if purged == 0 {
                return Ok(());
            }
            ctx.timer(Duration::from_secs(1)).await;
        }

        Err(ctx
            .continue_as_new(input, ContinueAsNewOptions::default())
            .unwrap_err())
    }
}

/// Input payload matching `knowledgeKeepSync(input)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeKeepSyncInput {
    pub workspace_id: String,
    #[serde(default)]
    pub after: Option<String>,
    #[serde(default)]
    pub wait: Option<u64>,
    #[serde(default)]
    pub outage_wait: Option<u64>,
}

const KEEP_PAGE: i64 = 100;
const KEEP_BATCH_PAGE: i64 = 250;
const KEEP_STEPS_PER_RUN: usize = 2000;
const KEEP_LONGEST_WAIT_MS: u64 = 30 * 60_000;

fn classify_keep_error(err: &str) -> KnowledgeKeepFailureKind {
    if err.contains(FAILURE_KEEP) {
        KnowledgeKeepFailureKind::Keep
    } else if err.contains(FAILURE_BUSY) {
        KnowledgeKeepFailureKind::Busy
    } else if err.contains(FAILURE_PERMANENT) {
        KnowledgeKeepFailureKind::Permanent
    } else {
        KnowledgeKeepFailureKind::Document
    }
}

#[workflow]
#[derive(Default)]
pub struct KnowledgeKeepSyncWorkflow;

#[workflow_methods]
impl KnowledgeKeepSyncWorkflow {
    #[run(name = "knowledgeKeepSync")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: KnowledgeKeepSyncInput,
    ) -> WorkflowResult<()> {
        let mut due_opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(60));
        due_opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(3).build());

        let mut sync_opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(30 * 60));
        sync_opts.heartbeat_timeout = Some(Duration::from_secs(120));
        sync_opts.retry_policy = Some(
            RetryPolicy::builder()
                .initial_interval(Duration::from_secs(10))
                .backoff_coefficient(2.0)
                .maximum_interval(Duration::from_secs(60))
                .maximum_attempts(3)
                .build(),
        );

        let mut forget_opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(120));
        forget_opts.heartbeat_timeout = Some(Duration::from_secs(60));
        forget_opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());

        let mut after = input.after.clone();
        let mut wait = input.wait.unwrap_or(0);
        let first_wait = input.outage_wait.unwrap_or(60_000);
        let mut steps = 0usize;
        let mut batches = true;

        while steps < KEEP_STEPS_PER_RUN {
            let batching = ctx.patched("keep-forget-batch");
            let limit = if batching { KEEP_BATCH_PAGE } else { KEEP_PAGE };
            let due = ctx
                .execute_activity(
                    KnowledgeActivities::due_knowledge_keep,
                    (input.workspace_id.clone(), after.clone(), limit),
                    due_opts.clone(),
                )
                .await?;
            steps += 1;
            let mut outage = false;
            let mut index = 0usize;

            while index < due.len() {
                if batching && batches && due[index].action == KnowledgeKeepAction::Forget {
                    let mut end = index;
                    while end < due.len() && due[end].action == KnowledgeKeepAction::Forget {
                        end += 1;
                    }
                    let docs: Vec<String> = due[index..end]
                        .iter()
                        .map(|w| w.document_id.clone())
                        .collect();
                    steps += 1;
                    if let Ok(outcome) = ctx
                        .execute_activity(
                            KnowledgeActivities::forget_knowledge_keep,
                            (input.workspace_id.clone(), docs.clone()),
                            forget_opts.clone(),
                        )
                        .await
                    {
                        match outcome {
                            KnowledgeKeepBatchOutcome::Disabled => return Ok(()),
                            KnowledgeKeepBatchOutcome::Forgotten { .. } => {
                                wait = 0;
                                after = docs.last().cloned();
                                index = end;
                                continue;
                            }
                            KnowledgeKeepBatchOutcome::Unsupported => {
                                batches = false;
                            }
                        }
                    }
                }

                let work = &due[index];
                index += 1;
                steps += 1;
                match ctx
                    .execute_activity(
                        KnowledgeActivities::sync_knowledge_keep,
                        (input.workspace_id.clone(), work.document_id.clone()),
                        sync_opts.clone(),
                    )
                    .await
                {
                    Ok(KnowledgeKeepOutcome::Disabled) => return Ok(()),
                    Ok(_) => {
                        wait = 0;
                    }
                    Err(err) => {
                        let msg = err.to_string();
                        let kind = classify_keep_error(&msg);
                        let recorded = ctx
                            .execute_activity(
                                KnowledgeActivities::record_knowledge_keep_failure,
                                (
                                    input.workspace_id.clone(),
                                    work.document_id.clone(),
                                    msg,
                                    kind,
                                ),
                                due_opts.clone(),
                            )
                            .await?;
                        if recorded == KnowledgeKeepFailureKind::Keep {
                            wait =
                                (wait.saturating_mul(2).max(first_wait)).min(KEEP_LONGEST_WAIT_MS);
                            ctx.timer(Duration::from_millis(wait)).await;
                            outage = true;
                            break;
                        }
                    }
                }
                after = Some(work.document_id.clone());
            }

            if !outage && (due.len() as i64) < limit {
                return Ok(());
            }
        }

        Err(ctx
            .continue_as_new(
                KnowledgeKeepSyncInput {
                    workspace_id: input.workspace_id,
                    after,
                    wait: Some(wait),
                    outage_wait: input.outage_wait,
                },
                ContinueAsNewOptions::default(),
            )
            .unwrap_err())
    }
}

#[workflow]
#[derive(Default)]
pub struct KnowledgeIngestWorkflow;

#[workflow_methods]
impl KnowledgeIngestWorkflow {
    #[run(name = "knowledgeIngest")]
    pub async fn run(ctx: &mut WorkflowContext<Self>, work: KnowledgeWork) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(4 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(KnowledgeActivities::process_knowledge, work, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct KnowledgeDefaultsSyncWorkflow;

#[workflow_methods]
impl KnowledgeDefaultsSyncWorkflow {
    #[run(name = "knowledgeDefaultsSync")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        work: ProviderKnowledgeWork,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(15 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(KnowledgeActivities::process_default_knowledge, work, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct GoogleKnowledgeSyncWorkflow;

#[workflow_methods]
impl GoogleKnowledgeSyncWorkflow {
    #[run(name = "googleKnowledgeSync")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        work: ProviderKnowledgeWork,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(15 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(KnowledgeActivities::process_google_knowledge, work, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct SlackKnowledgeSyncWorkflow;

#[workflow_methods]
impl SlackKnowledgeSyncWorkflow {
    #[run(name = "slackKnowledgeSync")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        work: ProviderKnowledgeWork,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(15 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(KnowledgeActivities::process_slack_knowledge, work, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct GithubKnowledgeSyncWorkflow;

#[workflow_methods]
impl GithubKnowledgeSyncWorkflow {
    #[run(name = "githubKnowledgeSync")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        work: ProviderKnowledgeWork,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(15 * 60));
        opts.heartbeat_timeout = Some(Duration::from_secs(5 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(KnowledgeActivities::process_github_knowledge, work, opts)
            .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct AtlassianKnowledgeSyncWorkflow;

#[workflow_methods]
impl AtlassianKnowledgeSyncWorkflow {
    #[run(name = "atlassianKnowledgeSync")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        work: ProviderKnowledgeWork,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(15 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(KnowledgeActivities::process_atlassian_knowledge, work, opts)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knowledge_keep_sync_input_serializes_camel_case() {
        let input = KnowledgeKeepSyncInput {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            after: None,
            wait: Some(60_000),
            outage_wait: Some(30_000),
        };
        let raw = serde_json::to_string(&input).unwrap();
        assert!(raw.contains("\"workspaceId\""));
        assert!(raw.contains("\"outageWait\":30000"));
        let back: KnowledgeKeepSyncInput = serde_json::from_str(&raw).unwrap();
        assert_eq!(back, input);
    }

    #[test]
    fn classify_keep_error_detects_application_failure_types() {
        assert_eq!(
            classify_keep_error("Activity failed: KnowledgeKeepUnavailable"),
            KnowledgeKeepFailureKind::Keep
        );
        assert_eq!(
            classify_keep_error("KnowledgeKeepBusy timeout"),
            KnowledgeKeepFailureKind::Busy
        );
        assert_eq!(
            classify_keep_error("KnowledgeKeepPermanent invalid"),
            KnowledgeKeepFailureKind::Permanent
        );
        assert_eq!(
            classify_keep_error("unknown error"),
            KnowledgeKeepFailureKind::Document
        );
    }
}
