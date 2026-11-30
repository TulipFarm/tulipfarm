//! Wave 1 Temporal activity implementations for `tulipfarm-worker`.

pub mod email_delivery;
pub mod knowledge_retention;

use std::sync::Arc;
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};
use tulipfarm_workspace_storage::WorkspaceRuntime;

use self::knowledge_retention::{KNOWLEDGE_PURGE_BATCH, purge_expired_knowledge_batch};

#[derive(Clone)]
pub struct CoreActivities {
    pub workspace_runtime: Option<Arc<WorkspaceRuntime>>,
}

impl CoreActivities {
    pub fn new(workspace_runtime: Option<Arc<WorkspaceRuntime>>) -> Self {
        Self { workspace_runtime }
    }
}

#[activities]
impl CoreActivities {
    /// Parity with `apps/worker/src/activities.ts#ping`.
    #[activity(name = "ping")]
    pub async fn ping(self: Arc<Self>, _ctx: ActivityContext) -> Result<String, ActivityError> {
        Ok("ok".to_string())
    }
}

#[derive(Clone)]
pub struct KnowledgeActivities {
    pub workspace_runtime: Arc<WorkspaceRuntime>,
    pub keep_live: bool,
    pub retention_purge_enabled: bool,
}

impl KnowledgeActivities {
    pub fn new(
        workspace_runtime: Arc<WorkspaceRuntime>,
        keep_live: bool,
        retention_purge_enabled: bool,
    ) -> Self {
        Self {
            workspace_runtime,
            keep_live,
            retention_purge_enabled,
        }
    }
}

#[activities]
impl KnowledgeActivities {
    /// Parity with `apps/worker/src/knowledge-retention-activities.ts#purgeExpiredKnowledge`.
    #[activity(name = "purgeExpiredKnowledge")]
    pub async fn purge_expired_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
    ) -> Result<i64, ActivityError> {
        if !self.retention_purge_enabled {
            return Ok(0);
        }
        purge_expired_knowledge_batch(
            &self.workspace_runtime,
            &workspace_id,
            KNOWLEDGE_PURGE_BATCH,
            self.keep_live,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }
}
