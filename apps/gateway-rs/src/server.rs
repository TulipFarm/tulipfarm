#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Context, bail};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tulipfarm_apps::{AppHost, RequestHandleKey, preview_hosts};
use tulipfarm_config::{
    GATEWAY_DATABASE_POOL_MAX, ProxyMode, env_map_with_secret_files, isolated_storage_enabled,
    parse_port, read_build_info,
};
use tulipfarm_db::{WorkspaceRuntime, build_pool};
use tulipfarm_keyring::parse_keyring;
use tulipfarm_object_storage::ObjectStorageClient;
use url::Url;

use crate::gateway::{Gateway, GatewayOptions, Identity};
use crate::http::ServerOptions;
use crate::preview::PreviewGatewayDependencies;
use crate::private_api::PrivateApi;
use crate::public_apps::{LiveRequestsConfig, PublicAppsDependencies};
use crate::runtime::{
    PostgresLiveRequestStore, PostgresPreviewStore, PostgresRouteLookup, S3PreviewObjects,
    S3ReleaseFiles,
};

const SECRET_FILE_VARS: &[&str] = &[
    "DATABASE_URL",
    "TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY",
    "TULIPFARM_PRIVATE_APP_VIEWER_SECRET",
    "WORKSPACE_RUNTIME_KEY",
    "WORKSPACE_RUNTIME_PREVIOUS_KEYS",
    "CLOUD_TELEMETRY_OTLP_AUTHORIZATION",
    "CLOUD_TELEMETRY_OTLP_HEADERS",
];
const DEFAULT_WORKSPACE_POOL_MAX: usize = 8;
const DEFAULT_WORKSPACE_CONNS_PER_POOL: usize = 2;
const DEFAULT_WORKSPACE_MAX_CONCURRENT_TX: usize = 32;

fn parse_positive_usize(
    env: &HashMap<String, String>,
    key: &str,
    default: usize,
) -> anyhow::Result<usize> {
    let Some(raw) = env.get(key).map(|v| v.trim()).filter(|v| !v.is_empty()) else {
        return Ok(default);
    };
    let parsed: usize = raw
        .parse()
        .with_context(|| format!("{key} must be a positive integer"))?;
    if parsed == 0 {
        bail!("{key} must be a positive integer");
    }
    Ok(parsed)
}

fn resolve_version_path(env: &HashMap<String, String>) -> PathBuf {
    if let Some(path) = env
        .get("GATEWAY_VERSION_FILE")
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
    {
        return PathBuf::from(path);
    }
    let local = PathBuf::from("version.json");
    if local.exists() {
        return local;
    }
    PathBuf::from("apps/gateway-rs/version.json")
}

pub async fn run(app_host: Arc<dyn AppHost>) -> anyhow::Result<()> {
    let env = env_map_with_secret_files(SECRET_FILE_VARS)?;
    let version_path = resolve_version_path(&env);
    let build_info = read_build_info("gateway", Some(version_path.as_path()));
    tulipfarm_telemetry::init_telemetry(&build_info);
    let telemetry = tulipfarm_telemetry::start_otlp_metrics(&build_info, &env);

    let production = env.get("NODE_ENV").map(String::as_str) == Some("production");
    let web_origin_raw = match env.get("WEB_ORIGIN") {
        Some(v) if !v.trim().is_empty() => v.as_str(),
        _ if production => bail!("Set WEB_ORIGIN in production"),
        _ => "http://localhost:5173",
    };
    let shell_origin = Url::parse(web_origin_raw)
        .context("Invalid WEB_ORIGIN")?
        .origin()
        .ascii_serialization();

    let db_url = env
        .get("DATABASE_URL")
        .map(String::as_str)
        .unwrap_or("postgresql://tulipfarm:local-tulipfarm@127.0.0.1:5432/tulipfarm");
    let platform_pool = build_pool(db_url, GATEWAY_DATABASE_POOL_MAX, Some("app"))
        .context("Failed to create platform database pool")?;

    let isolated_enabled = isolated_storage_enabled(&env)?;
    let runtime_keyring = if isolated_enabled {
        Some(
            parse_keyring(&env, "WORKSPACE_RUNTIME")
                .context("WORKSPACE_RUNTIME encryption key configuration is invalid")?,
        )
    } else {
        None
    };
    let workspace_pool_max = parse_positive_usize(
        &env,
        "WORKSPACE_STORAGE_MAX_POOLS",
        DEFAULT_WORKSPACE_POOL_MAX,
    )?;
    let workspace_conns_per_pool = parse_positive_usize(
        &env,
        "WORKSPACE_STORAGE_CONNECTIONS_PER_POOL",
        DEFAULT_WORKSPACE_CONNS_PER_POOL,
    )?;
    let workspace_max_tx = parse_positive_usize(
        &env,
        "WORKSPACE_STORAGE_MAX_TRANSACTIONS",
        DEFAULT_WORKSPACE_MAX_CONCURRENT_TX,
    )?;
    let workspace_runtime = runtime_keyring.as_ref().map(|keyring| {
        WorkspaceRuntime::new(
            platform_pool.clone(),
            keyring.clone(),
            workspace_pool_max,
            workspace_conns_per_pool,
            workspace_max_tx,
        )
    });

    let preview_domain_raw = env
        .get("TULIPFARM_APP_PREVIEW_DOMAIN")
        .filter(|v| !v.trim().is_empty())
        .context("Set TULIPFARM_APP_PREVIEW_DOMAIN and TULIPFARM_OBJECT_STORAGE_APPS_BUCKET")?;
    let bucket = env
        .get("TULIPFARM_OBJECT_STORAGE_APPS_BUCKET")
        .filter(|v| !v.trim().is_empty())
        .context("Set TULIPFARM_APP_PREVIEW_DOMAIN and TULIPFARM_OBJECT_STORAGE_APPS_BUCKET")?
        .clone();
    let sites_domain = env
        .get("TULIPFARM_APP_SITES_DOMAIN")
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let host_spec = preview_hosts(preview_domain_raw, sites_domain.as_deref());
    let s3 = Arc::new(
        ObjectStorageClient::from_env(&env).context("Failed to configure object storage client")?,
    );

    let mut preview_deps = PreviewGatewayDependencies::new(
        host_spec.domain,
        host_spec.prefix,
        shell_origin,
        Arc::new(PostgresPreviewStore::new(
            platform_pool.clone(),
            workspace_runtime.clone(),
        )),
        Arc::new(S3PreviewObjects::new(s3.clone(), bucket.clone())),
        app_host.clone(),
    );
    let setting = |key: &str| env.get(key).map(|v| v.trim()).filter(|v| !v.is_empty());
    match (
        setting("TULIPFARM_INTERNAL_API_ORIGIN"),
        setting("TULIPFARM_PRIVATE_APP_VIEWER_SECRET"),
    ) {
        (Some(origin), Some(secret)) => {
            preview_deps.private_api = Some(
                PrivateApi::new(origin, secret)
                    .context("Failed to configure the private app API client")?,
            );
        }
        _ => tracing::warn!(
            "Private apps cannot reach workspace data: set TULIPFARM_INTERNAL_API_ORIGIN and TULIPFARM_PRIVATE_APP_VIEWER_SECRET"
        ),
    }

    let apps_deps = if let Some(domain) = sites_domain {
        let mut deps = PublicAppsDependencies::new(
            domain,
            Arc::new(PostgresRouteLookup::new(platform_pool.clone())),
            app_host,
        );
        deps.files = Some(Arc::new(S3ReleaseFiles::new(s3, bucket)));
        if let (Some(rt), Some(keyring)) = (workspace_runtime, runtime_keyring.as_ref()) {
            let key = RequestHandleKey::from_keyring(keyring);
            let store = Arc::new(PostgresLiveRequestStore::new(
                platform_pool.clone(),
                rt,
                key,
            ));
            deps.live_requests = Some(LiveRequestsConfig::new(store));
        }
        Some(deps)
    } else {
        None
    };

    let proxy_mode = ProxyMode::parse(
        env.get("GATEWAY_PROXY_MODE")
            .map(String::as_str)
            .unwrap_or("direct"),
    )?;
    let preview_proxy_mode = ProxyMode::parse(
        env.get("GATEWAY_PREVIEW_PROXY_MODE")
            .or_else(|| env.get("GATEWAY_PROXY_MODE"))
            .map(String::as_str)
            .unwrap_or("direct"),
    )?;

    let gateway = Arc::new(
        Gateway::new(GatewayOptions {
            preview: preview_deps,
            apps: apps_deps,
            server_options: ServerOptions::for_proxy_mode(proxy_mode),
            preview_server_options: ServerOptions::for_proxy_mode(preview_proxy_mode),
            identity: Identity {
                version: build_info.version,
                commit: build_info.commit,
            },
        })
        .with_telemetry(telemetry.clone()),
    );

    let port = parse_port(env.get("PORT").map(String::as_str).unwrap_or("3002"))?;
    let host = env.get("HOST").map(String::as_str).unwrap_or("127.0.0.1");
    let addr: SocketAddr = format!("{host}:{port}")
        .parse()
        .context("Invalid HOST/PORT bind address")?;
    let listener = TcpListener::bind(addr)
        .await
        .with_context(|| format!("Failed to bind {addr}"))?;

    tracing::info!(%addr, "tulipfarm-gateway listening");

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    tokio::spawn(async move {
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
            _ = ctrl_c => {}
            _ = terminate => {}
        }
        let _ = shutdown_tx.send(true);
    });

    gateway.serve(listener, shutdown_rx).await?;
    if let Some(telemetry) = telemetry {
        telemetry.flush().await;
    }
    platform_pool.close();
    Ok(())
}
