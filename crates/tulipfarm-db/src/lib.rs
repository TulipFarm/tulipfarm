//! Shared Postgres pooling (`tokio-postgres` + `deadpool-postgres`) and workspace storage helpers.

#![forbid(unsafe_code)]

pub mod capabilities;
pub mod names;
pub mod pool;

pub use capabilities::{CapabilityError, MigrationCredentialResolver, ResolvedMigrationCredential};
pub use deadpool_postgres::{Object as PgConn, Pool as PgPool, PoolError};
pub use names::{WorkspaceNames, qualified, quote_ident, workspace_names};
pub use pool::{DbError, create_pool};
pub use tokio_postgres;
