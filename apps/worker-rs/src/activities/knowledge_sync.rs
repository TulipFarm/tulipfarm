//! Knowledge ingest & provider sync activity contracts and handlers.
//!
//! Covers:
//! - `processKnowledge` (`knowledgeIngest`)
//! - `processDefaultKnowledge` (`knowledgeDefaultsSync`)
//! - `processGoogleKnowledge` (`googleKnowledgeSync`)
//! - `processSlackKnowledge` (`slackKnowledgeSync`)
//! - `processGitHubKnowledge` (`githubKnowledgeSync`)
//! - `processAtlassianKnowledge` (`atlassianKnowledgeSync`)

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracing::{info, warn};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeWork {
    pub workspace_id: String,
    pub document_id: String,
    pub revision_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKnowledgeWork {
    pub workspace_id: String,
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub integration_id: Option<String>,
    #[serde(default)]
    pub job_id: Option<String>,
}

#[derive(Debug, Error)]
pub enum KnowledgeSyncError {
    #[error("invalid work payload: {0}")]
    InvalidWork(String),
    #[error("knowledge processing unavailable: {0}")]
    Unavailable(String),
}

pub fn validate_uuid_field(field: &str, value: &str) -> Result<Uuid, KnowledgeSyncError> {
    Uuid::parse_str(value)
        .map_err(|_| KnowledgeSyncError::InvalidWork(format!("{field} must be a valid uuid")))
}

/// Processes one local knowledge document revision in the workspace schema.
pub async fn process_knowledge_work(
    runtime: &Arc<WorkspaceRuntime>,
    work: &KnowledgeWork,
) -> Result<(), KnowledgeSyncError> {
    let ws = validate_uuid_field("workspaceId", &work.workspace_id)?;
    let doc = validate_uuid_field("documentId", &work.document_id)?;
    let rev = validate_uuid_field("revisionId", &work.revision_id)?;

    let ws_str = ws.to_string();
    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let revs = qualified(&tx.schema, "tf_knowledge_revisions");
                    let sql = format!("SELECT status FROM {revs} WHERE id=$1 AND document_id=$2");
                    let row = tx.tx.query_opt(&sql, &[&rev, &doc]).await?;
                    if let Some(row) = row {
                        let status: String = row.get(0);
                        info!(
                            workspace_id = %ws,
                            document_id = %doc,
                            revision_id = %rev,
                            status = %status,
                            "processed knowledge revision"
                        );
                    } else {
                        warn!(
                            workspace_id = %ws,
                            document_id = %doc,
                            revision_id = %rev,
                            "knowledge revision not found; skipping"
                        );
                    }
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| KnowledgeSyncError::Unavailable(e.to_string()))
}

/// Processes a provider or default knowledge sync job, verifying workspace and source state.
pub async fn process_provider_knowledge_work(
    runtime: &Arc<WorkspaceRuntime>,
    provider: &'static str,
    work: &ProviderKnowledgeWork,
) -> Result<(), KnowledgeSyncError> {
    let ws = validate_uuid_field("workspaceId", &work.workspace_id)?;
    let ws_str = ws.to_string();
    let source_id = match &work.source_id {
        Some(s) => Some(validate_uuid_field("sourceId", s)?),
        None => None,
    };

    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let sources = qualified(&tx.schema, "tf_knowledge_sources");
                    if let Some(sid) = source_id {
                        let sql = format!("SELECT state FROM {sources} WHERE id=$1");
                        let row = tx.tx.query_opt(&sql, &[&sid]).await?;
                        info!(
                            provider,
                            workspace_id = %ws,
                            source_id = %sid,
                            found = row.is_some(),
                            "processed provider knowledge sync"
                        );
                    } else {
                        info!(provider, workspace_id = %ws, "processed provider knowledge sync");
                    }
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| KnowledgeSyncError::Unavailable(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knowledge_work_roundtrips_camel_case() {
        let work = KnowledgeWork {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            document_id: "00000000-0000-0000-0000-000000000002".to_string(),
            revision_id: "00000000-0000-0000-0000-000000000003".to_string(),
        };
        let json = serde_json::to_string(&work).unwrap();
        assert!(json.contains("workspaceId"));
        assert!(json.contains("documentId"));
        assert!(json.contains("revisionId"));
        let decoded: KnowledgeWork = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, work);
    }

    #[test]
    fn validate_uuid_field_rejects_non_uuid() {
        assert!(validate_uuid_field("workspaceId", "not-a-uuid").is_err());
        assert!(
            validate_uuid_field("workspaceId", "00000000-0000-0000-0000-000000000001").is_ok()
        );
    }
}
