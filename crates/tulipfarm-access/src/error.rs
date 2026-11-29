use thiserror::Error;

#[derive(Debug, Error)]
pub enum AccessError {
    #[error("Resource not found")]
    Denied,

    #[error("Resource not found")]
    WorkspaceMembershipDenied { user_id: String },

    #[error("Resource not found")]
    SourceAuthorizationUnavailable,

    #[error("skill-unavailable")]
    SkillUnavailable,

    #[error("Resource not found")]
    PersonalMemoryDenied,

    #[error("mcp-egress-denied")]
    McpEgressDenied,

    #[error("database error: {0}")]
    Database(#[from] tokio_postgres::Error),
}

impl AccessError {
    pub fn is_denied(&self) -> bool {
        !matches!(self, Self::Database(_))
    }
}

pub type Result<T> = std::result::Result<T, AccessError>;
