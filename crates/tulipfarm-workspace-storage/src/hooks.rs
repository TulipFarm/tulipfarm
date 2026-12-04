use async_trait::async_trait;
use chrono::{DateTime, Utc};
use tokio_postgres::Transaction;
use uuid::Uuid;

use crate::error::WorkspaceStorageError;

#[derive(Clone, Debug)]
pub struct WorkspaceCreatedEvent {
    pub workspace_id: Uuid,
    pub workspace_name: String,
    pub workspace_slug: String,
    pub created_at: DateTime<Utc>,
    pub user_id: Uuid,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
}

#[async_trait]
pub trait ProvisionHooks: Send + Sync {
    async fn on_provision_schema(
        &self,
        _tx: &Transaction<'_>,
        _schema: &str,
    ) -> Result<(), WorkspaceStorageError> {
        Ok(())
    }

    async fn on_workspace_created(&self, _event: WorkspaceCreatedEvent) {}
}

#[derive(Default)]
pub struct NoopProvisionHooks;

#[async_trait]
impl ProvisionHooks for NoopProvisionHooks {}
