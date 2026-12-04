use thiserror::Error;
use tulipfarm_access::AccessError;
use tulipfarm_workspace_storage::WorkspaceStorageError;

#[derive(Debug, Error)]
pub enum TableError {
    #[error("table proposal error: {0}")]
    Proposal(String),
    #[error("table generation error: {0}")]
    Generation(String),
    #[error("workspace member error: {0}")]
    WorkspaceMember(String),
    #[error("execution budget exceeded")]
    BudgetExceeded,
    #[error("access error: {0}")]
    Access(#[from] AccessError),
    #[error("workspace storage error: {0}")]
    WorkspaceStorage(#[from] WorkspaceStorageError),
    #[error("postgres error: {0}")]
    Pg(#[from] tokio_postgres::Error),
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid data: {0}")]
    Invalid(String),
}

impl TableError {
    pub fn pg_error(&self) -> Option<&tokio_postgres::Error> {
        match self {
            Self::Pg(e) => Some(e),
            Self::Access(AccessError::Pg(e)) => Some(e),
            Self::WorkspaceStorage(WorkspaceStorageError::Pg(e)) => Some(e),
            Self::WorkspaceStorage(WorkspaceStorageError::Db(tulipfarm_db::DbError::Postgres(
                e,
            ))) => Some(e),
            _ => None,
        }
    }

    pub fn pg_code(&self) -> Option<&str> {
        self.pg_error().and_then(|e| e.code().map(|c| c.code()))
    }

    pub fn is_schema_pending(&self) -> bool {
        matches!(
            self,
            Self::WorkspaceStorage(WorkspaceStorageError::SchemaPending(_))
        ) || matches!(self.pg_code(), Some("42P01" | "42703"))
    }
}
