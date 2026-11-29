use thiserror::Error;

#[derive(Debug, Error)]
pub enum AuthError {
    #[error("sign-in-required")]
    SignInRequired,

    #[error("session-changed")]
    SessionChanged,

    #[error("invalid-access-token")]
    InvalidAccessToken,

    #[error("external-access-disabled")]
    ExternalAccessDisabled,

    #[error("database error: {0}")]
    Database(#[from] tokio_postgres::Error),

    #[error("pool error: {0}")]
    Pool(#[from] deadpool_postgres::PoolError),
}

pub type Result<T> = std::result::Result<T, AuthError>;
