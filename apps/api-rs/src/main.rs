use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use tokio::net::TcpListener;
use tulipfarm_api::app::{AppState, build_app, build_jobs_app};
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ApiRole {
    All,
    Requests,
    Jobs,
}

impl ApiRole {
    fn from_env(env: &HashMap<String, String>) -> Result<Self, String> {
        match env.get("TULIPFARM_API_ROLE").map(|s| s.trim()) {
            None | Some("") | Some("all") => Ok(Self::All),
            Some("requests") => Ok(Self::Requests),
            Some("jobs") => Ok(Self::Jobs),
            Some(other) => Err(format!(
                "Invalid TULIPFARM_API_ROLE={other:?}; expected all, requests, or jobs"
            )),
        }
    }
}

fn load_cli_env_files() -> Result<(), Box<dyn std::error::Error>> {
    for arg in std::env::args().skip(1) {
        let (path, required) = if let Some(p) = arg.strip_prefix("--env-file=") {
            (p, true)
        } else if let Some(p) = arg.strip_prefix("--env-file-if-exists=") {
            (p, false)
        } else {
            continue;
        };
        if !Path::new(path).exists() {
            if required {
                return Err(format!("env file not found: {path}").into());
            }
            continue;
        }
        let contents = std::fs::read_to_string(path)?;
        for raw_line in contents.lines() {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let line = line.strip_prefix("export ").unwrap_or(line);
            let Some((k, v)) = line.split_once('=') else {
                continue;
            };
            let key = k.trim();
            if key.is_empty() || std::env::var_os(key).is_some() {
                continue;
            }
            let mut val = v.trim();
            if ((val.starts_with('"') && val.ends_with('"'))
                || (val.starts_with('\'') && val.ends_with('\'')))
                && val.len() >= 2
            {
                val = &val[1..val.len() - 1];
            }
            // SAFETY: invoked at process startup before the Tokio runtime spawns worker threads
            // (and before any concurrent env readers).
            unsafe {
                std::env::set_var(key, val);
            }
        }
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    load_cli_env_files()?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async_main())
}

async fn async_main() -> Result<(), Box<dyn std::error::Error>> {
    init_tracing();

    let env_map: HashMap<String, String> = std::env::vars().collect();
    let role = ApiRole::from_env(&env_map)
        .map_err(|msg| std::io::Error::new(std::io::ErrorKind::InvalidInput, msg))?;
    let config = Arc::new(ApiConfig::from_env()?);
    let service_name = match role {
        ApiRole::Jobs => "tulipfarm-api-jobs",
        _ => "tulipfarm-api",
    };
    let _telemetry = tulipfarm_telemetry::CloudTelemetry::init_global(
        service_name,
        &config.version,
        &config.commit,
    );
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

    let http_client = reqwest::Client::new();
    let hosted = tulipfarm_api::hosted::HostedExtensionConfig::from_env_map(&env_map);
    let browser_host = tulipfarm_browser::BrowserHostConfig::from_env_map(&env_map)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidInput, err))?
        .map(|cfg| {
            Arc::new(tulipfarm_browser::BrowserHostClient::new(
                cfg,
                http_client.clone(),
            ))
        });
    let mut feature_flags_eval = FeatureFlagEvaluator::from_env_map(env_map);
    if let Some(provider) = hosted.build_flag_provider(http_client.clone()) {
        feature_flags_eval = feature_flags_eval.with_provider(provider);
    }
    let feature_flags = Arc::new(feature_flags_eval);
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
        browser_host,
        object_store,
        file_transfers: Arc::new(tokio::sync::Semaphore::new(4)),
        feature_flags,
        turnstile,
        temporal,
        http_client,
        events,
        dev_links: Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        hosted: Arc::new(hosted),
    };

    let _provisioning_handle = if role != ApiRole::Requests {
        Some(spawn_provisioning_dispatcher(state.clone()))
    } else {
        None
    };

    let router = if role == ApiRole::Jobs {
        build_jobs_app(state)
    } else {
        build_app(state)
    };
    let listener = TcpListener::bind(bind_addr).await?;
    tracing::info!(addr = %bind_addr, version = %config.version, role = ?role, "tulipfarm-api listening");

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
