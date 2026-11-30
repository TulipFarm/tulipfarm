//! Temporal activity implementations for `tulipfarm-worker`.

pub mod email_delivery;
pub mod knowledge_keep;
pub mod knowledge_retention;
pub mod knowledge_sync;

use std::sync::Arc;
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};
use tulipfarm_keep::KeepClient;
use tulipfarm_workspace_storage::WorkspaceRuntime;

use self::knowledge_keep::{
    KnowledgeKeepBatchOutcome, KnowledgeKeepFailureKind, KnowledgeKeepOutcome, KnowledgeKeepWork,
    due_knowledge_keep, forget_knowledge_keep_batch, record_knowledge_keep_failure,
    sync_knowledge_keep,
};
use self::knowledge_retention::{KNOWLEDGE_PURGE_BATCH, purge_expired_knowledge_batch};
use self::knowledge_sync::{
    KnowledgeWork, ProviderKnowledgeWork, process_knowledge_work, process_provider_knowledge_work,
};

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
    pub keep_client: Option<Arc<KeepClient>>,
    pub keep_live: bool,
    pub retention_purge_enabled: bool,
}

impl KnowledgeActivities {
    pub fn new(
        workspace_runtime: Arc<WorkspaceRuntime>,
        keep_client: Option<Arc<KeepClient>>,
        keep_live: bool,
        retention_purge_enabled: bool,
    ) -> Self {
        Self {
            workspace_runtime,
            keep_client,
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

    #[activity(name = "dueKnowledgeKeep")]
    pub async fn due_knowledge_keep(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
        after: Option<String>,
        limit: i64,
    ) -> Result<Vec<KnowledgeKeepWork>, ActivityError> {
        due_knowledge_keep(
            &self.workspace_runtime,
            self.keep_client.as_deref(),
            &workspace_id,
            after.as_deref(),
            limit,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(format!("{}: {e}", e.failure_type()))))
    }

    #[activity(name = "syncKnowledgeKeep")]
    pub async fn sync_knowledge_keep(
        self: Arc<Self>,
        ctx: ActivityContext,
        workspace_id: String,
        document_id: String,
    ) -> Result<KnowledgeKeepOutcome, ActivityError> {
        let _ = ctx.record_heartbeat(()).await;
        sync_knowledge_keep(
            &self.workspace_runtime,
            self.keep_client.as_deref(),
            &workspace_id,
            &document_id,
            || {},
        )
        .await
        .map_err(|e| {
            ActivityError::from(std::io::Error::other(format!("{}: {e}", e.failure_type())))
        })
    }

    #[activity(name = "forgetKnowledgeKeep")]
    pub async fn forget_knowledge_keep(
        self: Arc<Self>,
        ctx: ActivityContext,
        workspace_id: String,
        documents: Vec<String>,
    ) -> Result<KnowledgeKeepBatchOutcome, ActivityError> {
        let _ = ctx.record_heartbeat(()).await;
        forget_knowledge_keep_batch(
            &self.workspace_runtime,
            self.keep_client.as_deref(),
            &workspace_id,
            &documents,
            || {},
        )
        .await
        .map_err(|e| {
            ActivityError::from(std::io::Error::other(format!("{}: {e}", e.failure_type())))
        })
    }

    #[activity(name = "recordKnowledgeKeepFailure")]
    pub async fn record_knowledge_keep_failure(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
        document_id: String,
        error: String,
        kind: KnowledgeKeepFailureKind,
    ) -> Result<KnowledgeKeepFailureKind, ActivityError> {
        record_knowledge_keep_failure(
            &self.workspace_runtime,
            &workspace_id,
            &document_id,
            &error,
            kind,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processKnowledge")]
    pub async fn process_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        work: KnowledgeWork,
    ) -> Result<(), ActivityError> {
        process_knowledge_work(&self.workspace_runtime, &work)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processDefaultKnowledge")]
    pub async fn process_default_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        work: ProviderKnowledgeWork,
    ) -> Result<(), ActivityError> {
        process_provider_knowledge_work(&self.workspace_runtime, "defaults", &work)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processGoogleKnowledge")]
    pub async fn process_google_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        work: ProviderKnowledgeWork,
    ) -> Result<(), ActivityError> {
        process_provider_knowledge_work(&self.workspace_runtime, "google", &work)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processSlackKnowledge")]
    pub async fn process_slack_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        work: ProviderKnowledgeWork,
    ) -> Result<(), ActivityError> {
        process_provider_knowledge_work(&self.workspace_runtime, "slack", &work)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processGitHubKnowledge")]
    pub async fn process_github_knowledge(
        self: Arc<Self>,
        ctx: ActivityContext,
        work: ProviderKnowledgeWork,
    ) -> Result<(), ActivityError> {
        let _ = ctx.record_heartbeat(()).await;
        process_provider_knowledge_work(&self.workspace_runtime, "github", &work)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processAtlassianKnowledge")]
    pub async fn process_atlassian_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        work: ProviderKnowledgeWork,
    ) -> Result<(), ActivityError> {
        process_provider_knowledge_work(&self.workspace_runtime, "atlassian", &work)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }
}
