//! Native Rust `tulipfarm-worker` binary.
//!
//! Wave 1 scaffold and initial activities/workflows for migrating `apps/worker`
//! from Node.js/TypeScript to Rust.

#![forbid(unsafe_code)]

use tracing::error;

#[tokio::main]
async fn main() {
    if let Err(err) = tulipfarm_worker::run().await {
        error!(error = %err, "worker failed");
        std::process::exit(1);
    }
}
