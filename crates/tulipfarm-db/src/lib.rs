//! Shared Postgres pooling (`tokio-postgres` + `deadpool-postgres`) and workspace storage helpers.

#![forbid(unsafe_code)]

pub mod capabilities;
pub mod names;
pub mod pool;
pub mod row;

pub use capabilities::{CapabilityError, MigrationCredentialResolver, ResolvedMigrationCredential};
pub use deadpool_postgres::{Object as PgConn, Pool as PgPool, PoolError};
pub use names::{WorkspaceNames, qualified, quote_ident, workspace_names};
pub use pool::{
    DbError, build_root_cert_store, connect_client, connect_notification_client, create_pool,
    load_extra_root_certs,
};
pub use row::{get_i64, get_opt_i64, try_get_i64, try_get_opt_i64};
pub use tokio_postgres;
