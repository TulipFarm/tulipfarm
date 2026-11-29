use thiserror::Error;

/// Errors returned by workspace storage operations.
#[derive(Debug, Error)]
pub enum StorageError {
    #[error("invalid identifier or input: {0}")]
    InvalidInput(String),

    #[error("invalid table name: {0}")]
    InvalidTableName(String),

    #[error("workspace schema mismatch: {0}")]
    InvalidSchema(String),

    #[error("keyring error: {0}")]
    Keyring(#[from] tulipfarm_keyring::KeyringError),

    #[error("database error: {0}")]
    Db(#[from] tokio_postgres::Error),

    #[error("database pool error: {0}")]
    Pool(#[from] deadpool_postgres::PoolError),

    #[error("db utility error: {0}")]
    TulipDb(#[from] tulipfarm_db::DbError),

    #[error("migration error: {0}")]
    Migration(String),

    #[error("incompatible workspace schema version {version} (supported {min}..={max})")]
    IncompatibleVersion { version: i32, min: i32, max: i32 },

    #[error("workspace rollout drift: {0}")]
    RolloutDrift(String),

    #[error("isolation check failed: {0}")]
    Isolation(String),

    #[error("review policy error: {0}")]
    ReviewPolicy(String),

    #[error("soul bundle error: {0}")]
    Soul(String),

    #[error("object storage error: {0}")]
    ObjectStorage(String),

    #[error("workspace not found: {0}")]
    WorkspaceNotFound(String),

    #[error("workspace setup denied: {0}")]
    AccessDenied(String),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),
}

pub type Result<T> = std::result::Result<T, StorageError>;
