use thiserror::Error;

#[derive(Debug, Error)]
pub enum WorkspaceStorageError {
    #[error("configuration error: {0}")]
    Config(String),
    #[error("validation error: {0}")]
    Validation(String),
    #[error("database error: {0}")]
    Db(#[from] tulipfarm_db::DbError),
    #[error("postgres error: {0}")]
    Pg(#[from] tokio_postgres::Error),
    #[error("pool error: {0}")]
    Pool(#[from] deadpool_postgres::PoolError),
    #[error("keyring error: {0}")]
    Keyring(#[from] tulipfarm_keyring::KeyringError),
    #[error("object storage error: {0}")]
    ObjectStorage(#[from] tulipfarm_object_storage::ObjectStorageError),
    #[error("migration drift: {0}")]
    MigrationDrift(String),
    #[error("stale rollout target: {0}")]
    StaleRolloutTarget(String),
    #[error("workspace schema pending: {0}")]
    SchemaPending(String),
    #[error("isolation check failed: {0}")]
    Isolation(String),
    #[error("soul error: {0}")]
    Soul(String),
    #[error("lifecycle error: {0}")]
    Lifecycle(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl WorkspaceStorageError {
    pub fn pg_code(&self) -> Option<&str> {
        match self {
            Self::Pg(err) => err.code().map(|c| c.code()),
            Self::Db(tulipfarm_db::DbError::Postgres(err)) => err.code().map(|c| c.code()),
            _ => None,
        }
    }

    pub fn is_schema_pending(&self) -> bool {
        matches!(self, Self::SchemaPending(_)) || matches!(self.pg_code(), Some("42P01" | "42703"))
    }
}
