#![forbid(unsafe_code)]

use std::sync::Arc;

use anyhow::Result;
use tulipfarm_workspace_storage::NoopProvisionHooks;

#[tokio::main]
async fn main() -> Result<()> {
    tulipfarm_storage_worker::run_with_hooks(Arc::new(NoopProvisionHooks)).await
}
