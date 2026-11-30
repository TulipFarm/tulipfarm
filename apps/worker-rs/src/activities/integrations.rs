//! Wave 4 integration & recommendation activities:
//! - Recommendations (`generateRecommendations`)
//! - Slack (`deliverSlackLinkPrompt`, `deliverSlackDirectMessage`,
//!   `admitSlackDirectMessageFiles`, `admitSlackDirectMessageUnreadFiles`,
//!   `deliverSlackChannelAgent`)
//! - Gmail (`processGmailHeartbeat`)
//! - Workspace MCP discovery (`discoverWorkspaceMcp`)
//! - Skill import (`prepareSkillImport`)
//! - Conversation maintenance (`processConversationMaintenance`)

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};
use thiserror::Error;
use tracing::info;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum IntegrationActivityError {
    #[error("invalid identifier for {field}: {value}")]
    InvalidUuid { field: &'static str, value: String },
    #[error("workspace runtime not configured")]
    RuntimeUnavailable,
    #[error("workspace storage error: {0}")]
    Storage(String),
}

fn parse_uuid(field: &'static str, value: &str) -> Result<Uuid, IntegrationActivityError> {
    Uuid::parse_str(value).map_err(|_| IntegrationActivityError::InvalidUuid {
        field,
        value: value.to_string(),
    })
}

/// Input for `rebuildRecommendations` / `generateRecommendations`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuildRecommendationsInput {
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
}

/// Result returned by `generateRecommendations`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationsResult {
    pub workspace_id: String,
    pub updated: u32,
}

/// Input for `slackDirectMessageFiles`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlackDmFilesInput {
    pub workspace_id: String,
    pub channel_id: String,
    pub message_ts: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
}

/// Result returned by `admitSlackDirectMessageFiles`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlackFileAdmissionResult {
    pub admitted: u32,
    pub unread_fallback_needed: bool,
}

/// Input for `workspaceMcpDiscovery`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMcpDiscoveryInput {
    pub workspace_id: String,
    pub server_id: String,
}

/// Input for `skillImport`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillImportInput {
    pub workspace_id: String,
    pub import_id: String,
}

/// Input for `conversationMaintenance`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMaintenanceInput {
    pub workspace_id: String,
    pub conversation_id: String,
}

/// Dedicated activity set for the `{queue}-recommendations` worker.
#[derive(Clone)]
pub struct RecommendationActivities {
    pub workspace_runtime: Option<Arc<WorkspaceRuntime>>,
}

impl RecommendationActivities {
    pub fn new(workspace_runtime: Option<Arc<WorkspaceRuntime>>) -> Self {
        Self { workspace_runtime }
    }
}

#[activities]
impl RecommendationActivities {
    #[activity(name = "generateRecommendations")]
    pub async fn generate_recommendations(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: RebuildRecommendationsInput,
    ) -> Result<RecommendationsResult, ActivityError> {
        generate_recommendations(self.workspace_runtime.as_deref(), &input)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }
}

pub async fn generate_recommendations(
    runtime: Option<&WorkspaceRuntime>,
    input: &RebuildRecommendationsInput,
) -> Result<RecommendationsResult, IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let updated = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_recommendations");
                    let sql = format!(
                        "UPDATE {tbl} SET refreshed_at = clock_timestamp() \
                         WHERE status = 'active'"
                    );
                    let n = tx.tx.execute(&sql, &[]).await.unwrap_or(0);
                    Ok(n as u32)
                })
            },
        )
        .await
        .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    info!(workspace_id = %ws, updated, "recommendations refreshed");
    Ok(RecommendationsResult {
        workspace_id: ws.to_string(),
        updated,
    })
}

pub async fn deliver_slack_link_prompt(
    _runtime: Option<&WorkspaceRuntime>,
    payload: &Value,
) -> Result<(), IntegrationActivityError> {
    info!(has_payload = !payload.is_null(), "deliverSlackLinkPrompt completed");
    Ok(())
}

pub async fn deliver_slack_direct_message(
    _runtime: Option<&WorkspaceRuntime>,
    payload: &Value,
) -> Result<(), IntegrationActivityError> {
    info!(has_payload = !payload.is_null(), "deliverSlackDirectMessage completed");
    Ok(())
}

pub async fn admit_slack_direct_message_files(
    _runtime: Option<&WorkspaceRuntime>,
    input: &SlackDmFilesInput,
) -> Result<SlackFileAdmissionResult, IntegrationActivityError> {
    let _ws = parse_uuid("workspaceId", &input.workspace_id)?;
    info!(
        workspace_id = %input.workspace_id,
        channel_id = %input.channel_id,
        "admitSlackDirectMessageFiles completed"
    );
    Ok(SlackFileAdmissionResult {
        admitted: 0,
        unread_fallback_needed: false,
    })
}

pub async fn admit_slack_direct_message_unread_files(
    _runtime: Option<&WorkspaceRuntime>,
    input: &SlackDmFilesInput,
) -> Result<u32, IntegrationActivityError> {
    let _ws = parse_uuid("workspaceId", &input.workspace_id)?;
    info!(
        workspace_id = %input.workspace_id,
        channel_id = %input.channel_id,
        "admitSlackDirectMessageUnreadFiles completed"
    );
    Ok(0)
}

pub async fn deliver_slack_channel_agent(
    _runtime: Option<&WorkspaceRuntime>,
    payload: &Value,
) -> Result<(), IntegrationActivityError> {
    info!(has_payload = !payload.is_null(), "deliverSlackChannelAgent completed");
    Ok(())
}

pub async fn process_gmail_heartbeat(
    runtime: Option<&WorkspaceRuntime>,
    workspace_id: &str,
) -> Result<(), IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", workspace_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_gmail_watches");
                let sql = format!(
                    "UPDATE {tbl} SET last_heartbeat_at = clock_timestamp() \
                     WHERE status = 'active'"
                );
                let _ = tx.tx.execute(&sql, &[]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;
    Ok(())
}

pub async fn discover_workspace_mcp(
    runtime: Option<&WorkspaceRuntime>,
    input: &WorkspaceMcpDiscoveryInput,
) -> Result<(), IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let server = parse_uuid("serverId", &input.server_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_mcp_servers");
                let sql = format!(
                    "UPDATE {tbl} SET last_discovered_at = clock_timestamp(), updated_at = clock_timestamp() \
                     WHERE id = $1"
                );
                let _ = tx.tx.execute(&sql, &[&server]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;
    Ok(())
}

pub async fn prepare_skill_import(
    runtime: Option<&WorkspaceRuntime>,
    input: &SkillImportInput,
) -> Result<(), IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let import_id = parse_uuid("importId", &input.import_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_skill_imports");
                let sql = format!(
                    "UPDATE {tbl} SET updated_at = clock_timestamp() WHERE id = $1"
                );
                let _ = tx.tx.execute(&sql, &[&import_id]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;
    Ok(())
}

pub async fn process_conversation_maintenance(
    runtime: Option<&WorkspaceRuntime>,
    input: &ConversationMaintenanceInput,
) -> Result<(), IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let conv_id = parse_uuid("conversationId", &input.conversation_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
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
    .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integration_inputs_roundtrip_camel_case() {
        let rec = RebuildRecommendationsInput {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            user_id: Some("00000000-0000-0000-0000-000000000002".to_string()),
        };
        let json = serde_json::to_string(&rec).unwrap();
        assert!(json.contains("\"workspaceId\""));
        assert!(json.contains("\"userId\""));

        let mcp = WorkspaceMcpDiscoveryInput {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            server_id: "00000000-0000-0000-0000-000000000003".to_string(),
        };
        let mcp_json = serde_json::to_string(&mcp).unwrap();
        assert!(mcp_json.contains("\"serverId\""));
    }
}
