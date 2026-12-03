#![forbid(unsafe_code)]

use tracing_subscriber::EnvFilter;
use tulipfarm_config::BuildInfo;

pub fn init_telemetry(build_info: &BuildInfo) {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .json()
        .with_env_filter(filter)
        .with_current_span(true)
        .try_init();
    tracing::info!(
        service = %build_info.service,
        version = %build_info.version,
        commit = %build_info.commit,
        event = "telemetry_initialized"
    );
}
