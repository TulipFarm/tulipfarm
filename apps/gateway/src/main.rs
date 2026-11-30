#![forbid(unsafe_code)]

use axum::serve::ListenerExt;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tulipfarm_config::load_env_with_secret_files;
use tulipfarm_gateway::app_host::{AppHost, DirectAppHost, UnavailableAppHost};
use tulipfarm_gateway::config::GatewayConfig;
use tulipfarm_gateway::gateway::{GatewayState, build_router};
use tulipfarm_gateway::live_requests::{LiveRequestStore, PostgresLiveRequestStore};
use tulipfarm_gateway::preview::PreviewGateway;
use tulipfarm_gateway::public_apps::PublicAppsGateway;
use tulipfarm_gateway::relay::Relay;

#[tokio::main]
async fn main() {
    tulipfarm_telemetry::init_tracing();

    let env_map = match load_env_with_secret_files() {
        Ok(m) => m,
        Err(err) => {
            eprintln!("gateway secret-file error: {err}");
            std::process::exit(1);
        }
    };
    let version_path = PathBuf::from("version.json");
    let cfg = match GatewayConfig::from_env(&env_map, &version_path) {
        Ok(c) => c,
        Err(err) => {
            eprintln!("gateway configuration error: {err}");
            std::process::exit(1);
        }
    };
    let build = tulipfarm_config::read_build_identity(&version_path);
    let _telemetry = tulipfarm_telemetry::CloudTelemetry::init_global(
        "tulipfarm-gateway",
        &build.version,
        &build.commit,
    );

    // Lazy pool matches Node pg.Pool semantics: does not fail startup if Postgres is unreachable.
    let live_requests: Option<Arc<dyn LiveRequestStore>> =
        tulipfarm_db::create_pool(&cfg.database_url, 10)
            .ok()
            .map(|pool| Arc::new(PostgresLiveRequestStore::new(pool)) as Arc<dyn LiveRequestStore>);

    let bench_mode = cfg.bench_upstream.is_some();
    let app_host: Arc<dyn AppHost> = match &cfg.bench_upstream {
        Some(url) => Arc::new(DirectAppHost::new(url.clone())),
        None => Arc::new(UnavailableAppHost),
    };

    let relay = Arc::new(Relay::new());
    let preview = PreviewGateway::new(
        cfg.preview_hosts.clone(),
        cfg.shell_origin.clone(),
        cfg.preview_server_options.trusted_hops,
        Arc::clone(&app_host),
        Arc::clone(&relay),
    );
    let public_apps = cfg.public_apps_domain.clone().map(|domain| {
        PublicAppsGateway::new(
            domain,
            cfg.server_options.trusted_hops,
            Arc::clone(&app_host),
            Arc::clone(&relay),
            live_requests,
            bench_mode,
        )
    });

    let state = Arc::new(GatewayState::new(
        cfg.identity.clone(),
        preview,
        public_apps,
    ));
    let app = build_router(state);

    let bind_addr = format!("{}:{}", cfg.host, cfg.port);
    let listener = tokio::net::TcpListener::bind(&bind_addr)
        .await
        .unwrap_or_else(|e| {
            eprintln!("failed to bind {bind_addr}: {e}");
            std::process::exit(1);
        });
    let listener = listener.tap_io(|tcp| {
        let _ = tcp.set_nodelay(true);
    });

    tracing::info!(
        addr = %bind_addr,
        version = %cfg.identity.version,
        commit = %cfg.identity.commit,
        "tulipfarm-gateway (rust) listening"
    );

    if let Err(err) = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    {
        eprintln!("gateway server error: {err}");
        std::process::exit(1);
    }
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
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[cfg(test)]
mod integration_tests {
    use super::*;
    use axum::Router;
    use axum::routing::get;
    use tulipfarm_gateway::config::BuildIdentity;
    use tulipfarm_gateway::names::preview_hosts;

    #[tokio::test]
    async fn gateway_health_404_and_reverse_proxy_relay_end_to_end() {
        // Start a mock upstream HTTP server
        let upstream_app = Router::new().route(
            "/api/ping",
            get(|headers: axum::http::HeaderMap| async move {
                let xff = headers
                    .get("x-forwarded-for")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                let cookie = headers
                    .get("cookie")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                let forged = headers.get("x-spawnbox-forged").is_some();
                serde_json::json!({
                    "ok": true,
                    "xff": xff,
                    "cookie": cookie,
                    "forged": forged
                })
                .to_string()
            }),
        );
        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream_app).await;
        });

        let relay = Arc::new(Relay::new());
        let app_host: Arc<dyn AppHost> =
            Arc::new(DirectAppHost::new(format!("http://{upstream_addr}")));
        let preview = PreviewGateway::new(
            preview_hosts("preview.tulipfarm.local", Some("apps.tulipfarm.local")),
            "http://localhost:5173".to_string(),
            0,
            Arc::clone(&app_host),
            Arc::clone(&relay),
        );
        let public_apps = PublicAppsGateway::new(
            "apps.tulipfarm.local".to_string(),
            0,
            Arc::clone(&app_host),
            Arc::clone(&relay),
            None,
            true,
        );
        let state = Arc::new(GatewayState::new(
            BuildIdentity {
                version: "development".to_string(),
                commit: "development".to_string(),
            },
            preview,
            Some(public_apps),
        ));
        let gw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gw_addr = gw_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(
                gw_listener,
                build_router(state).into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });

        let client = reqwest::Client::new();

        // 1. /health/live
        let r = client
            .get(format!("http://{gw_addr}/health/live"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        assert_eq!(
            r.headers().get("content-type").unwrap(),
            "application/json; charset=utf-8"
        );
        assert_eq!(r.headers().get("cache-control").unwrap(), "no-store");
        assert_eq!(
            r.text().await.unwrap(),
            r#"{"status":"ok","version":"development","commit":"development"}"#
        );

        // 2. 404 on unknown route
        let r = client
            .get(format!("http://{gw_addr}/unknown"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 404);
        assert_eq!(r.text().await.unwrap(), r#"{"error":"not-found"}"#);

        // 3. Reverse-proxy relay strips __Host-tf_* cookies and forged x-spawnbox-* headers
        let r = client
            .get(format!("http://{gw_addr}/api/ping"))
            .header("host", "demo-app.apps.tulipfarm.local")
            .header("cookie", "__Host-tf_session=secret; app_sid=abc")
            .header("x-spawnbox-forged", "evil")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        let json: serde_json::Value = serde_json::from_str(&r.text().await.unwrap()).unwrap();
        assert_eq!(json["ok"], true);
        assert_eq!(json["xff"], "127.0.0.1");
        assert_eq!(json["cookie"], "app_sid=abc");
        assert_eq!(json["forged"], false);
    }
}
