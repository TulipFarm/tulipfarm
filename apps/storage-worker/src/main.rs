#![forbid(unsafe_code)]

use std::sync::Arc;
use tracing::error;
use tulipfarm_workspace_storage::NoopProvisionHooks;

#[tokio::main]
async fn main() {
    if let Err(e) = tulipfarm_storage_worker::run_with_hooks(Arc::new(NoopProvisionHooks)).await {
        error!(error = %e, "storage-worker failed");
        std::process::exit(1);
    }
}
