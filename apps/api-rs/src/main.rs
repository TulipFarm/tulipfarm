use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tulipfarm_api::app::{AppState, build_app};
use tulipfarm_api::config::ApiConfig;
use tulipfarm_api::events::ConversationEventHub;
use tulipfarm_api::temporal::{
    DisabledTemporalDispatcher, LiveTemporalDispatcher, TemporalDispatcher,
};
use tulipfarm_api::turnstile::{TurnstileConfig, TurnstileVerifier};
use tulipfarm_api::workspaces::spawn_provisioning_dispatcher;
use tulipfarm_config::FeatureFlagEvaluator;
use tulipfarm_db::create_pool;
use tulipfarm_keyring::parse_keyring;
use tulipfarm_telemetry::init_tracing;
use tulipfarm_workspace_storage::{WorkspaceRuntime, WorkspaceRuntimeConfig};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    init_tracing();

    let env_map: HashMap<String, String> = std::env::vars().collect();
    let config = Arc::new(ApiConfig::from_env()?);
    let bind_addr = config.bind_addr()?;

    let pool = create_pool(&config.database_url, 20)?;
    let events = ConversationEventHub::new();
    let _listener_handle = events.clone().spawn_listener(config.database_url.clone());

    let workspace_runtime = match (
        env_map.get("WORKSPACE_RUNTIME_KEY_ID"),
        env_map.get("WORKSPACE_RUNTIME_KEY"),
    ) {
        (Some(key_id), Some(key_hex)) => {
            let prev = env_map
                .get("WORKSPACE_RUNTIME_PREVIOUS_KEYS")
                .map(String::as_str);
            match parse_keyring(key_id, key_hex, prev) {
                Ok(keyring) => {
                    let rt_cfg = WorkspaceRuntimeConfig::from_env_map(&env_map);
                    Some(Arc::new(WorkspaceRuntime::new(
                        pool.clone(),
                        keyring,
                        rt_cfg,
                    )))
                }
                Err(err) => {
                    tracing::warn!(error = %err, "invalid workspace runtime keyring");
                    None
                }
            }
        }
        _ => None,
    };

    let turnstile_cfg = TurnstileConfig::resolve(
        &config.node_env,
        config.turnstile_site_key.as_deref(),
        config.turnstile_secret_key.as_deref(),
    )?;
    let turnstile = TurnstileVerifier::new(turnstile_cfg, &config.web_origin, &config.node_env);

    let temporal: Arc<dyn TemporalDispatcher> = match &config.temporal_address {
        Some(addr) => LiveTemporalDispatcher::new(
            addr.clone(),
            config.temporal_namespace.clone(),
            config.temporal_api_key.clone(),
            config.temporal_tls,
            config.temporal_storage_task_queue.clone(),
        ),
        None => Arc::new(DisabledTemporalDispatcher),
    };

    let email_delivery_keys = match (
        env_map.get("EMAIL_DELIVERY_KEY_ID"),
        env_map.get("EMAIL_DELIVERY_KEY"),
    ) {
        (Some(id), Some(key)) => Some(Arc::new(tulipfarm_keyring::parse_keyring(
            id,
            key,
            env_map
                .get("EMAIL_DELIVERY_PREVIOUS_KEYS")
                .map(String::as_str),
        )?)),
        _ => None,
    };

    let feature_flags = Arc::new(FeatureFlagEvaluator::from_env_map(env_map));
    let keep = tulipfarm_keep::KeepClient::from_env()
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidInput, err))?
        .map(Arc::new);
    let object_store = tulipfarm_object_storage::ObjectStore::from_env()
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidInput, err))?
        .map(Arc::new);

    let state = AppState {
        config: Arc::clone(&config),
        pool: Some(pool),
        workspace_runtime,
        email_delivery_keys,
        keep,
        object_store,
        file_transfers: Arc::new(tokio::sync::Semaphore::new(4)),
        feature_flags,
        turnstile,
        temporal,
        http_client: reqwest::Client::new(),
        events,
    };

    let _provisioning_handle = spawn_provisioning_dispatcher(state.clone());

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
