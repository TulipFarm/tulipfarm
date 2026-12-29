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

#[derive(Clone, Copy, Debug)]
pub struct ReferralProgram {
    pub new_user_credits: i32,
    pub link_reward: i32,
    pub teammate_reward: i32,
    pub reward_limit: i64,
    pub active_days: usize,
}

#[derive(Clone, Debug)]
pub struct ReferralReview {
    pub referral_id: Uuid,
    pub person_name: Option<String>,
    pub person_email: Option<String>,
    pub referrer_name: Option<String>,
    pub referrer_email: Option<String>,
    pub referrer_referrals: i64,
    pub workspace_name: String,
    pub teammate: bool,
    pub shares_address: bool,
    pub person_credits: i32,
    pub referrer_credits: i32,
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

    fn referral_program(&self) -> Option<ReferralProgram> {
        None
    }

    async fn request_referral_review(
        &self,
        _review: ReferralReview,
    ) -> Result<(), WorkspaceStorageError> {
        Err(WorkspaceStorageError::Lifecycle(
            "Reviewing referrals is not supported".to_owned(),
        ))
    }

    async fn add_credits(
        &self,
        _tx: &Transaction<'_>,
        _schema: &str,
        _credits: i32,
    ) -> Result<(), WorkspaceStorageError> {
        Err(WorkspaceStorageError::Lifecycle(
            "Adding credits is not supported".to_owned(),
        ))
    }
}

#[derive(Default)]
pub struct NoopProvisionHooks;

#[async_trait]
impl ProvisionHooks for NoopProvisionHooks {}
