//! Wave 5 Temporal workflows:
//! - `conversationReply` (with `patched("title-after-reply")` & `patched("title-retry-later")`)
//! - `boundedAgentTool` (with `resumeAgentTool` signal)
//! - `businessWorkflowV1` (with `wakeBusinessWorkflow` signal)
//! - `agentTaskStep` (with `patched(...)` & `wakeAgentTask` signal)
//! - `agentTaskRecovery`
//! - `agentPlanStep` (with `wakeAgentPlan` signal + concurrent specialists)
//! - `agentPlanRecovery`
//! - `planDocument` (prepare -> cross-queue render -> publish / fail)
//! - `agentEvalRun`

use std::time::Duration;

use serde_json::Value;
use temporalio_common::RetryPolicy;
use temporalio_macros::{workflow, workflow_methods};
use temporalio_workflow::{
    ActivityOptions, ContinueAsNewOptions, SyncWorkflowContext, WorkflowContext, WorkflowResult,
};

use crate::activities::CoreActivities;
use crate::activities::agents::{
    AgentEvalRunInput, AgentPlanStepInput, AgentTaskStepInput, BoundedAgentToolInput,
    BusinessWorkflowInput, ConversationReplyInput, PlanDocumentInput,
};

const TITLE_RETRY_DELAYS_SECS: &[u64] = &[1, 30, 120, 300];
const BOUNDED_TOOL_MAX_WAITS: u32 = 120;
const BUSINESS_WORKFLOW_MAX_STEPS: u32 = 500;
const AGENT_TASK_MAX_STEPS: u32 = 100;
const AGENT_PLAN_MAX_STEPS: u32 = 200;

#[workflow]
#[derive(Default)]
pub struct ConversationReplyWorkflow;

#[workflow_methods]
impl ConversationReplyWorkflow {
    #[run(name = "conversationReply")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: ConversationReplyInput,
    ) -> WorkflowResult<()> {
        let title_after_reply = ctx.patched("title-after-reply");
        let title_retry_later = ctx.patched("title-retry-later");

        let mut reply_opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(9 * 60));
        reply_opts.heartbeat_timeout = Some(Duration::from_secs(60));
        reply_opts.retry_policy = Some(
            RetryPolicy::builder()
                .initial_interval(Duration::from_secs(2))
                .maximum_attempts(3)
                .build(),
        );

        if title_after_reply {
            ctx.execute_activity(
                CoreActivities::deliver_conversation_reply,
                input.clone(),
                reply_opts,
            )
            .await?;
        } else {
            ctx.execute_activity(
                CoreActivities::process_conversation_reply,
                input.clone(),
                reply_opts,
            )
            .await?;
        }

        if input.needs_title {
            let mut title_opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(30));
            title_opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());

            let delays: &[u64] = if title_retry_later {
                TITLE_RETRY_DELAYS_SECS
            } else {
                &[1]
            };

            for (idx, &delay_secs) in delays.iter().enumerate() {
                if idx > 0 {
                    ctx.timer(Duration::from_secs(delay_secs)).await;
                }
                if let Ok(true) = ctx
                    .execute_activity(
                        CoreActivities::generate_conversation_title,
                        (input.workspace_id.clone(), input.conversation_id.clone()),
                        title_opts.clone(),
                    )
                    .await
                {
                    break;
                }
            }
        }

        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct BoundedAgentToolWorkflow {
    resumed: bool,
    resume_payload: Option<Value>,
}

#[workflow_methods]
impl BoundedAgentToolWorkflow {
    #[signal(name = "resumeAgentTool")]
    pub fn resume(&mut self, _ctx: &mut SyncWorkflowContext<Self>, payload: Value) {
        self.resumed = true;
        self.resume_payload = Some(payload);
    }

    #[run(name = "boundedAgentTool")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        mut input: BoundedAgentToolInput,
    ) -> WorkflowResult<Option<Value>> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(5).build());

        for _ in 0..BOUNDED_TOOL_MAX_WAITS {
            let res = ctx
                .execute_activity(
                    CoreActivities::execute_agent_tool,
                    input.clone(),
                    opts.clone(),
                )
                .await?;
            if res.status != "waiting" {
                return Ok(res.output);
            }
            ctx.state_mut(|s| s.resumed = false);
            tokio::select! {
                biased;
                _ = ctx.wait_condition(|s| s.resumed) => {}
                _ = ctx.timer(Duration::from_secs(30)) => {}
            }
            if let Some(p) = ctx.state_mut(|s| s.resume_payload.take()) {
                input.payload = p;
            }
        }
        Ok(None)
    }
}

#[workflow]
#[derive(Default)]
pub struct BusinessWorkflowV1 {
    woken: bool,
}

#[workflow_methods]
impl BusinessWorkflowV1 {
    #[signal(name = "wakeBusinessWorkflow")]
    pub fn wake(&mut self, _ctx: &mut SyncWorkflowContext<Self>) {
        self.woken = true;
    }

    #[run(name = "businessWorkflowV1")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: BusinessWorkflowInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(30));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(5).build());

        for _ in 0..BUSINESS_WORKFLOW_MAX_STEPS {
            ctx.state_mut(|s| s.woken = false);
            let step = ctx
                .execute_activity(
                    CoreActivities::advance_workflow,
                    input.clone(),
                    opts.clone(),
                )
                .await?;
            match step.action.as_str() {
                "done" => return Ok(()),
                "wait" => {
                    let wait = Duration::from_millis(step.sleep_ms.unwrap_or(30_000));
                    tokio::select! {
                        biased;
                        _ = ctx.wait_condition(|s| s.woken) => {}
                        _ = ctx.timer(wait) => {}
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
pub struct AgentTaskStepWorkflow {
    woken: bool,
}

#[workflow_methods]
impl AgentTaskStepWorkflow {
    #[signal(name = "wakeAgentTask")]
    pub fn wake(&mut self, _ctx: &mut SyncWorkflowContext<Self>) {
        self.woken = true;
    }

    #[run(name = "agentTaskStep")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: AgentTaskStepInput,
    ) -> WorkflowResult<()> {
        let durable_progress = ctx.patched("agent-task-durable-progress-v1");
        let signal_wake = ctx.patched("agent-task-signal-wake-v1");

        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(4 * 60));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(3).build());

        for _ in 0..AGENT_TASK_MAX_STEPS {
            ctx.state_mut(|s| s.woken = false);
            let res = if durable_progress {
                ctx.execute_activity(
                    CoreActivities::process_agent_task_step,
                    input.clone(),
                    opts.clone(),
                )
                .await?
            } else {
                ctx.execute_activity(
                    CoreActivities::process_agent_task,
                    input.clone(),
                    opts.clone(),
                )
                .await?
            };

            match res.status.as_str() {
                "done" => return Ok(()),
                "wait" => {
                    let delay = Duration::from_millis(res.wait_ms.unwrap_or(15_000));
                    if signal_wake {
                        tokio::select! {
                            biased;
                            _ = ctx.wait_condition(|s| s.woken) => {}
                            _ = ctx.timer(delay) => {}
                        }
                    } else {
                        ctx.timer(delay).await;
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
pub struct AgentTaskRecoveryWorkflow;

#[workflow_methods]
impl AgentTaskRecoveryWorkflow {
    #[run(name = "agentTaskRecovery")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        cursor: Option<String>,
    ) -> WorkflowResult<()> {
        let opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(60));
        let workspaces = ctx
            .execute_activity(
                CoreActivities::discover_agent_task_workspaces,
                (cursor, 50i64),
                opts.clone(),
            )
            .await?;

        let next_cursor = workspaces.last().cloned();
        for ws in workspaces {
            let _ = ctx
                .execute_activity(CoreActivities::recover_agent_task_page, ws, opts.clone())
                .await;
        }

        ctx.timer(Duration::from_secs(60)).await;
        Err(ctx
            .continue_as_new(next_cursor, ContinueAsNewOptions::default())
            .unwrap_err())
    }
}

#[workflow]
#[derive(Default)]
pub struct AgentPlanStepWorkflow {
    woken: bool,
}

#[workflow_methods]
impl AgentPlanStepWorkflow {
    #[signal(name = "wakeAgentPlan")]
    pub fn wake(&mut self, _ctx: &mut SyncWorkflowContext<Self>) {
        self.woken = true;
    }

    #[run(name = "agentPlanStep")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: AgentPlanStepInput,
    ) -> WorkflowResult<()> {
        let mut advance_opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(120));
        advance_opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(3).build());

        let mut specialist_opts =
            ActivityOptions::start_to_close_timeout(Duration::from_secs(15 * 60));
        specialist_opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());

        for _ in 0..AGENT_PLAN_MAX_STEPS {
            ctx.state_mut(|s| s.woken = false);
            let res = ctx
                .execute_activity(
                    CoreActivities::advance_agent_plan,
                    input.clone(),
                    advance_opts.clone(),
                )
                .await?;

            match res.status.as_str() {
                "done" => return Ok(()),
                "specialists" => {
                    let futs: Vec<_> = res
                        .specialists
                        .into_iter()
                        .map(|req| {
                            ctx.execute_activity(
                                CoreActivities::run_plan_specialist,
                                req,
                                specialist_opts.clone(),
                            )
                        })
                        .collect();
                    for fut in futs {
                        let _ = fut.await;
                    }
                }
                "wait" => {
                    let delay = Duration::from_millis(res.wait_ms.unwrap_or(15_000));
                    tokio::select! {
                        biased;
                        _ = ctx.wait_condition(|s| s.woken) => {}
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
pub struct AgentPlanRecoveryWorkflow;

#[workflow_methods]
impl AgentPlanRecoveryWorkflow {
    #[run(name = "agentPlanRecovery")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        cursor: Option<String>,
    ) -> WorkflowResult<()> {
        let opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(60));
        let workspaces = ctx
            .execute_activity(
                CoreActivities::discover_agent_plan_workspaces,
                (cursor, 50i64),
                opts.clone(),
            )
            .await?;

        let next_cursor = workspaces.last().cloned();
        for ws in workspaces {
            let _ = ctx
                .execute_activity(CoreActivities::recover_agent_plan_page, ws, opts.clone())
                .await;
        }

        ctx.timer(Duration::from_secs(60)).await;
        Err(ctx
            .continue_as_new(next_cursor, ContinueAsNewOptions::default())
            .unwrap_err())
    }
}

#[workflow]
#[derive(Default)]
pub struct PlanDocumentWorkflow;

#[workflow_methods]
impl PlanDocumentWorkflow {
    #[run(name = "planDocument")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: PlanDocumentInput,
    ) -> WorkflowResult<()> {
        let prep_opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(60));
        let prepared = match ctx
            .execute_activity(
                CoreActivities::prepare_plan_document,
                input.clone(),
                prep_opts.clone(),
            )
            .await
        {
            Ok(v) => v,
            Err(err) => {
                let _ = ctx
                    .execute_activity(
                        CoreActivities::fail_plan_document,
                        (input, err.to_string()),
                        prep_opts,
                    )
                    .await;
                return Err(err.into());
            }
        };

        let mut render_opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(3 * 60));
        render_opts.heartbeat_timeout = Some(Duration::from_secs(60));
        render_opts.task_queue = Some(input.render_queue.clone());

        let rendered = match ctx
            .execute_activity(CoreActivities::render_plan_document, prepared, render_opts)
            .await
        {
            Ok(v) => v,
            Err(err) => {
                let _ = ctx
                    .execute_activity(
                        CoreActivities::fail_plan_document,
                        (input, err.to_string()),
                        prep_opts,
                    )
                    .await;
                return Err(err.into());
            }
        };

        ctx.execute_activity(
            CoreActivities::publish_plan_document,
            (input, rendered),
            prep_opts,
        )
        .await?;
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct AgentEvalRunWorkflow;

#[workflow_methods]
impl AgentEvalRunWorkflow {
    #[run(name = "agentEvalRun")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: AgentEvalRunInput,
    ) -> WorkflowResult<()> {
        let mut opts = ActivityOptions::start_to_close_timeout(Duration::from_secs(4 * 3600));
        opts.retry_policy = Some(RetryPolicy::builder().maximum_attempts(1).build());
        ctx.execute_activity(CoreActivities::run_agent_eval, input, opts)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_retry_delays_match_typescript() {
        assert_eq!(TITLE_RETRY_DELAYS_SECS, &[1, 30, 120, 300]);
    }
}
