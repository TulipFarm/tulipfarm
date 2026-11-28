//! TulipFarm Snippet Broker — isolated skill-runtime job broker.

#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tulipfarm_config::{load_env_with_secret_files, optional_env, require_env};
use tulipfarm_snippet_broker::broker::{BrokerConfig, SnippetBroker};
use tulipfarm_snippet_broker::runner::{ContainerRuntime, DockerRunnerConfig, DockerSkillRunner};
use tulipfarm_telemetry::init_tracing;

#[tokio::main]
async fn main() {
    if let Err(err) = run().await {
        tracing::error!(error = %err, "snippet-broker-startup-failed");
        eprintln!("snippet-broker-startup-failed");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    init_tracing();
    let env = load_env_with_secret_files().map_err(|e| e.to_string())?;

    let image = require_env(&env, "SNIPPET_IMAGE").map_err(|e| e.to_string())?;
    let token_file = require_env(&env, "SNIPPET_BROKER_TOKEN_FILE").map_err(|e| e.to_string())?;
    let token = tokio::fs::read_to_string(&token_file)
        .await
        .map_err(|e| format!("read token file: {e}"))?
        .trim()
        .to_string();
    let database =
        optional_env(&env, "SNIPPET_DATABASE").unwrap_or_else(|| "/data/jobs.sqlite".into());
    let runtime = match optional_env(&env, "SNIPPET_RUNTIME")
        .as_deref()
        .unwrap_or("runsc")
    {
        "runsc" => ContainerRuntime::Runsc,
        "runc" => ContainerRuntime::Runc,
        other => return Err(format!("invalid SNIPPET_RUNTIME: {other}")),
    };
    let allow_local_runc =
        optional_env(&env, "SNIPPET_ALLOW_LOCAL_RUNC").as_deref() == Some("true");
    let enable_skill_jobs = optional_env(&env, "SKILL_SCRIPTS_ENABLED").as_deref() == Some("true");
    let host = optional_env(&env, "HOST").unwrap_or_else(|| "127.0.0.1".into());
    let port: u16 = optional_env(&env, "PORT")
        .unwrap_or_else(|| "8090".into())
        .parse()
        .map_err(|e| format!("invalid PORT: {e}"))?;
    let production = optional_env(&env, "NODE_ENV").as_deref() == Some("production");

    let broker = SnippetBroker::start(
        BrokerConfig {
            database,
            token,
            enable_skill_jobs,
        },
        move |owner| {
            let runner = DockerSkillRunner::new(DockerRunnerConfig {
                image,
                runtime,
                allow_local_runc,
                timeout_ms: 30_000,
                owner,
                production,
            })?;
            Ok(Arc::new(runner))
        },
    )
    .await?;

    let addr: SocketAddr = format!("{host}:{port}")
        .parse()
        .map_err(|e| format!("invalid bind address: {e}"))?;
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| format!("bind {addr}: {e}"))?;
    tracing::info!(%addr, enable_skill_jobs, "tulipfarm-snippet-broker listening");

    let shutdown_broker = broker.clone();
    axum::serve(listener, broker.router())
        .with_graceful_shutdown(async move {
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
            shutdown_broker.close();
        })
        .await
        .map_err(|e| format!("serve: {e}"))?;

    Ok(())
}
