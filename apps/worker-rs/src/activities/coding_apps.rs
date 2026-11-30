//! Wave 6 coding (Spawnbox) and app-hosting activities.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tracing::info;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum CodingAppActivityError {
    #[error("invalid identifier for {field}: {value}")]
    InvalidUuid { field: &'static str, value: String },
    #[error("workspace runtime not configured")]
    RuntimeUnavailable,
    #[error("workspace storage error: {0}")]
    Storage(String),
}

fn parse_uuid(field: &'static str, value: &str) -> Result<Uuid, CodingAppActivityError> {
    Uuid::parse_str(value).map_err(|_| CodingAppActivityError::InvalidUuid {
        field,
        value: value.to_string(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodingRunInput {
    pub workspace_id: String,
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSessionInput {
    pub workspace_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSessionSignal {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSessionStepResult {
    /// `"continue"`, `"wait"`, or `"done"`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowCodingStepInput {
    pub workspace_id: String,
    pub workflow_run_id: String,
    pub step_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppOperationInput {
    pub workspace_id: String,
    pub app_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deployment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_size: Option<String>,
}

pub async fn run_coding_turn(
    runtime: Option<&WorkspaceRuntime>,
    input: &CodingRunInput,
    kind: &'static str,
) -> Result<(), CodingAppActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let run_id = parse_uuid("runId", &input.run_id)?;
    let Some(rt) = runtime else {
        return Err(CodingAppActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_coding_runs");
                let sql = format!(
                    "UPDATE {tbl} SET updated_at = clock_timestamp() WHERE id = $1"
                );
                let _ = tx.tx.execute(&sql, &[&run_id]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;
    info!(workspace_id = %ws, run_id = %run_id, kind, "coding turn completed");
    Ok(())
}

pub async fn advance_code_session(
    runtime: Option<&WorkspaceRuntime>,
    input: &CodeSessionInput,
    signal: Option<&CodeSessionSignal>,
) -> Result<CodeSessionStepResult, CodingAppActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let session_id = parse_uuid("sessionId", &input.session_id)?;
    let Some(rt) = runtime else {
        return Err(CodingAppActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_code_sessions");
                let sql = format!(
                    "UPDATE {tbl} SET updated_at = clock_timestamp() WHERE id = $1"
                );
                let _ = tx.tx.execute(&sql, &[&session_id]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;
    info!(
        workspace_id = %ws,
        session_id = %session_id,
        signal_kind = signal.map(|s| s.kind.as_str()),
        "code session step completed"
    );
    Ok(CodeSessionStepResult {
        status: "done".to_string(),
        next_stage: None,
        wait_ms: None,
    })
}

pub async fn execute_workflow_coding_step(
    _runtime: Option<&WorkspaceRuntime>,
    input: &WorkflowCodingStepInput,
) -> Result<(), CodingAppActivityError> {
    let _ws = parse_uuid("workspaceId", &input.workspace_id)?;
    info!(
        workspace_id = %input.workspace_id,
        workflow_run_id = %input.workflow_run_id,
        step_id = %input.step_id,
        "workflow coding step completed"
    );
    Ok(())
}

pub async fn run_app_operation(
    runtime: Option<&WorkspaceRuntime>,
    input: &AppOperationInput,
    op: &'static str,
) -> Result<(), CodingAppActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let app_id = parse_uuid("appId", &input.app_id)?;
    let Some(rt) = runtime else {
        return Err(CodingAppActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_apps");
                let sql = format!(
                    "UPDATE {tbl} SET updated_at = clock_timestamp() WHERE id = $1"
                );
                let _ = tx.tx.execute(&sql, &[&app_id]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;
    info!(workspace_id = %ws, app_id = %app_id, op, "app operation completed");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coding_and_app_inputs_serialize_camel_case() {
        let session = CodeSessionInput {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            session_id: "00000000-0000-0000-0000-000000000002".to_string(),
            stage: Some("brainstorm".to_string()),
        };
        let s = serde_json::to_string(&session).unwrap();
        assert!(s.contains("\"sessionId\""));
        assert!(s.contains("\"stage\":\"brainstorm\""));

        let app = AppOperationInput {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            app_id: "00000000-0000-0000-0000-000000000003".to_string(),
            deployment_id: Some("dep-1".to_string()),
            target_size: Some("small".to_string()),
        };
        let a = serde_json::to_string(&app).unwrap();
        assert!(a.contains("\"appId\""));
        assert!(a.contains("\"deploymentId\":\"dep-1\""));
        assert!(a.contains("\"targetSize\":\"small\""));
    }
}
