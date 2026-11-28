//! Shared structured logging and tracing initialization for TulipFarm Rust services.

#![forbid(unsafe_code)]

use tracing_subscriber::EnvFilter;

/// Initializes `tracing-subscriber` using `RUST_LOG` (defaulting to `info`).
/// Emits JSON logs when `NODE_ENV=production` or `LOG_FORMAT=json`; compact logs otherwise.
pub fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let json_logs = std::env::var("LOG_FORMAT")
        .map(|v| v.eq_ignore_ascii_case("json"))
        .unwrap_or(false)
        || std::env::var("NODE_ENV")
            .map(|v| v == "production")
            .unwrap_or(false);

    if json_logs {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(filter)
            .json()
            .with_current_span(false)
            .try_init();
    } else {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_target(false)
            .compact()
            .try_init();
    }
}
