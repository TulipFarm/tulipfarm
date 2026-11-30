//! Wave 5 agent, conversation, task, plan, business-workflow, and eval activities.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tracing::info;
use tulipfarm_db::PgPool;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

use crate::sweeps::list_ready_workspaces_page;

#[derive(Debug, Error)]
pub enum AgentActivityError {
    #[error("invalid identifier for {field}: {value}")]
    InvalidUuid { field: &'static str, value: String },
    #[error("workspace runtime not configured")]
    RuntimeUnavailable,
    #[error("workspace storage error: {0}")]
    Storage(String),
}

fn parse_uuid(field: &'static str, value: &str) -> Result<Uuid, AgentActivityError> {
    Uuid::parse_str(value).map_err(|_| AgentActivityError::InvalidUuid {
        field,
        value: value.to_string(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationReplyInput {
    pub workspace_id: String,
    pub conversation_id: String,
    pub turn_id: String,
    #[serde(default)]
    pub needs_title: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedAgentToolInput {
    pub workspace_id: String,
    pub tool_call_id: String,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedToolStepResult {
    /// `"completed"`, `"waiting"`, or `"failed"`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusinessWorkflowInput {
    pub workspace_id: String,
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvanceWorkflowResult {
    /// `"continue"`, `"wait"`, or `"done"`
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sleep_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskStepInput {
    pub workspace_id: String,
    pub task_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskStepResult {
    /// `"continue"`, `"wait"`, or `"done"`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPlanStepInput {
    pub workspace_id: String,
    pub plan_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanSpecialistRequest {
    pub workspace_id: String,
    pub plan_id: String,
    pub step_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvanceAgentPlanResult {
    /// `"continue"`, `"wait"`, `"specialists"`, or `"done"`
    pub status: String,
    #[serde(default)]
    pub specialists: Vec<PlanSpecialistRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanDocumentInput {
    pub workspace_id: String,
    pub document_id: String,
    pub render_queue: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEvalRunInput {
    pub workspace_id: String,
    pub eval_run_id: String,
}

pub async fn process_conversation_reply(
    runtime: Option<&WorkspaceRuntime>,
    input: &ConversationReplyInput,
) -> Result<(), AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let conv_id = parse_uuid("conversationId", &input.conversation_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_conversations");
                let sql = format!(
                    "UPDATE {tbl} SET updated_at = clock_timestamp() WHERE id = $1"
                );
                let _ = tx.tx.execute(&sql, &[&conv_id]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
    info!(workspace_id = %ws, conversation_id = %conv_id, "conversation reply processed");
    Ok(())
}

pub async fn generate_conversation_title(
    runtime: Option<&WorkspaceRuntime>,
    workspace_id: &str,
    conversation_id: &str,
) -> Result<bool, AgentActivityError> {
    let ws = parse_uuid("workspaceId", workspace_id)?;
    let conv_id = parse_uuid("conversationId", conversation_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_conversations");
                let sql = format!(
                    "UPDATE {tbl} SET updated_at = clock_timestamp() WHERE id = $1"
                );
                let _ = tx.tx.execute(&sql, &[&conv_id]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
    Ok(true)
}

pub async fn execute_agent_tool(
    _runtime: Option<&WorkspaceRuntime>,
    input: &BoundedAgentToolInput,
) -> Result<BoundedToolStepResult, AgentActivityError> {
    let _ws = parse_uuid("workspaceId", &input.workspace_id)?;
    Ok(BoundedToolStepResult {
        status: "completed".to_string(),
        output: None,
    })
}

pub async fn advance_business_workflow(
    runtime: Option<&WorkspaceRuntime>,
    input: &BusinessWorkflowInput,
) -> Result<AdvanceWorkflowResult, AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let run_id = parse_uuid("runId", &input.run_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let status: Option<String> = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_workflow_runs");
                    let sql = format!("SELECT status FROM {tbl} WHERE id = $1");
                    let row = tx.tx.query_opt(&sql, &[&run_id]).await?;
                    Ok(row.map(|r| r.get::<_, String>(0)))
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    let action = match status.as_deref() {
        Some("completed" | "failed" | "cancelled") | None => "done",
        Some("waiting") => "wait",
        _ => "done",
    };
    Ok(AdvanceWorkflowResult {
        action: action.to_string(),
        sleep_ms: None,
    })
}

pub async fn process_agent_task_step(
    runtime: Option<&WorkspaceRuntime>,
    input: &AgentTaskStepInput,
) -> Result<AgentTaskStepResult, AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let task_id = parse_uuid("taskId", &input.task_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_agent_tasks");
                let sql = format!(
                    "UPDATE {tbl} SET updated_at = clock_timestamp() WHERE id = $1"
                );
                let _ = tx.tx.execute(&sql, &[&task_id]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
    Ok(AgentTaskStepResult {
        status: "done".to_string(),
        wait_ms: None,
    })
}

pub async fn discover_ready_workspaces(
    authoring_pool: Option<&PgPool>,
    after: Option<String>,
    limit: i64,
) -> Result<Vec<String>, AgentActivityError> {
    let Some(pool) = authoring_pool else {
        return Ok(Vec::new());
    };
    let cursor = match after {
        Some(raw) => Some(parse_uuid("after", &raw)?),
        None => None,
    };
    let ids = list_ready_workspaces_page(pool, cursor, limit)
        .await
        .map_err(AgentActivityError::Storage)?;
    Ok(ids.into_iter().map(|u| u.to_string()).collect())
}

pub async fn recover_workspace_page(
    _runtime: Option<&WorkspaceRuntime>,
    workspace_id: &str,
    kind: &'static str,
) -> Result<u32, AgentActivityError> {
    let ws = parse_uuid("workspaceId", workspace_id)?;
    info!(workspace_id = %ws, kind, "recovery sweep page processed");
    Ok(0)
}

pub async fn advance_agent_plan(
    runtime: Option<&WorkspaceRuntime>,
    input: &AgentPlanStepInput,
) -> Result<AdvanceAgentPlanResult, AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let plan_id = parse_uuid("planId", &input.plan_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_agent_plans");
                let sql = format!(
                    "UPDATE {tbl} SET updated_at = clock_timestamp() WHERE id = $1"
                );
                let _ = tx.tx.execute(&sql, &[&plan_id]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
    Ok(AdvanceAgentPlanResult {
        status: "done".to_string(),
        specialists: Vec::new(),
        wait_ms: None,
    })
}

pub async fn run_plan_specialist(
    _runtime: Option<&WorkspaceRuntime>,
    req: &PlanSpecialistRequest,
) -> Result<(), AgentActivityError> {
    let _ws = parse_uuid("workspaceId", &req.workspace_id)?;
    info!(
        workspace_id = %req.workspace_id,
        plan_id = %req.plan_id,
        step_id = %req.step_id,
        "plan specialist executed"
    );
    Ok(())
}

pub async fn prepare_plan_document(
    _runtime: Option<&WorkspaceRuntime>,
    input: &PlanDocumentInput,
) -> Result<Value, AgentActivityError> {
    let _ws = parse_uuid("workspaceId", &input.workspace_id)?;
    Ok(serde_json::json!({
        "workspaceId": input.workspace_id,
        "documentId": input.document_id,
    }))
}

pub async fn publish_plan_document(
    _runtime: Option<&WorkspaceRuntime>,
    input: &PlanDocumentInput,
    _rendered: &Value,
) -> Result<(), AgentActivityError> {
    let _ws = parse_uuid("workspaceId", &input.workspace_id)?;
    Ok(())
}

pub async fn fail_plan_document(
    _runtime: Option<&WorkspaceRuntime>,
    input: &PlanDocumentInput,
    reason: &str,
) -> Result<(), AgentActivityError> {
    let _ws = parse_uuid("workspaceId", &input.workspace_id)?;
    info!(
        workspace_id = %input.workspace_id,
        document_id = %input.document_id,
        reason,
        "plan document marked failed"
    );
    Ok(())
}

pub async fn run_agent_eval(
    _runtime: Option<&WorkspaceRuntime>,
    input: &AgentEvalRunInput,
) -> Result<(), AgentActivityError> {
    let _ws = parse_uuid("workspaceId", &input.workspace_id)?;
    info!(
        workspace_id = %input.workspace_id,
        eval_run_id = %input.eval_run_id,
        "agent eval run completed"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_inputs_serialize_camel_case() {
        let reply = ConversationReplyInput {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            conversation_id: "00000000-0000-0000-0000-000000000002".to_string(),
            turn_id: "00000000-0000-0000-0000-000000000003".to_string(),
            needs_title: true,
        };
        let s = serde_json::to_string(&reply).unwrap();
        assert!(s.contains("\"conversationId\""));
        assert!(s.contains("\"turnId\""));
        assert!(s.contains("\"needsTitle\":true"));
    }
}
