use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tulipfarm_api::app::{AppState, build_app};
use tulipfarm_api::config::ApiConfig;
use tulipfarm_api::events::ConversationEventHub;
use tulipfarm_db::create_pool;
use tulipfarm_telemetry::init_tracing;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    init_tracing();

    let config = Arc::new(ApiConfig::from_env()?);
    let bind_addr = config.bind_addr()?;

    let pool = create_pool(&config.database_url, 20)?;
    let events = ConversationEventHub::new();
    let _listener_handle = events.clone().spawn_listener(config.database_url.clone());

    let state = AppState {
        config: Arc::clone(&config),
        pool: Some(pool),
        http_client: reqwest::Client::new(),
        events,
    };

    let router = build_app(state);
    let listener = TcpListener::bind(bind_addr).await?;
    tracing::info!(addr = %bind_addr, version = %config.version, "tulipfarm-api listening");

    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;

    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
    tracing::info!("tulipfarm-api shutting down");
}
