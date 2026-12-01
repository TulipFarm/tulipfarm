#![forbid(unsafe_code)]

use tracing::error;

#[tokio::main]
async fn main() {
    if let Err(err) = tulipfarm_worker::run().await {
        error!(error = %err, "worker failed");
        std::process::exit(1);
    }
}
