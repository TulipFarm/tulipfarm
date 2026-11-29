use thiserror::Error;

/// Errors returned by table schema validation, transforms, proposals, and execution.
#[derive(Debug, Error)]
pub enum TableError {
    #[error("invalid canonical json value: {0}")]
    InvalidCanonicalJson(String),

    #[error("invalid table definition: {0}")]
    InvalidDefinition(String),

    #[error("invalid record value for field '{field}': {message}")]
    InvalidRecordValue { field: String, message: String },

    #[error("transform error ({code}): {message}")]
    Transform { code: String, message: String },

    #[error("generation error ({code}): {message}")]
    Generation { code: String, message: String },

    #[error("proposal error ({code}): {message}")]
    Proposal { code: String, message: String },

    #[error("access denied: {0}")]
    AccessDenied(String),

    #[error("storage error: {0}")]
    Storage(#[from] tulipfarm_workspace_storage::StorageError),

    #[error("database error: {0}")]
    Db(#[from] tokio_postgres::Error),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

impl TableError {
    pub fn code(&self) -> &str {
        match self {
            Self::InvalidCanonicalJson(_) => "invalid-json",
            Self::InvalidDefinition(_) => "invalid-definition",
            Self::InvalidRecordValue { .. } => "invalid-record",
            Self::Transform { code, .. } => code,
            Self::Generation { code, .. } => code,
            Self::Proposal { code, .. } => code,
            Self::AccessDenied(_) => "access-denied",
            Self::Storage(_) => "storage-error",
            Self::Db(_) => "database-error",
            Self::Json(_) => "json-error",
        }
    }
}

pub type Result<T> = std::result::Result<T, TableError>;
