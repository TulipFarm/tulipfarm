#![forbid(unsafe_code)]

use std::sync::Arc;
use tulipfarm_apps::UnavailableAppHost;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tulipfarm_gateway::run(Arc::new(UnavailableAppHost)).await
}
