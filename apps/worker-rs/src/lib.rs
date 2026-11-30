//! Library entrypoint for `tulipfarm-worker`.

#![forbid(unsafe_code)]

pub mod activities;
pub mod config;
pub mod sweeps;
pub mod temporal;
pub mod workflows;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use futures::future::join_all;
use tokio::sync::watch;
use tracing::{error, info, warn};
use tulipfarm_db::create_pool;
use tulipfarm_object_storage::ObjectStore;
use tulipfarm_workspace_storage::WorkspaceRuntime;

use crate::activities::email_delivery::verify_restricted_delivery_login;
use crate::config::WorkerConfig;
use crate::sweeps::{SweepContext, spawn_core_sweeps};

/// Boots the Rust worker using environment configuration and runs until SIGINT/SIGTERM.
pub async fn run() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    tulipfarm_telemetry::init_tracing();

    let started = Instant::now();
    let config =
        WorkerConfig::from_env().map_err(|e| format!("worker configuration error: {e}"))?;
    let build = tulipfarm_config::read_build_identity(std::path::Path::new("version.json"));
    let _telemetry = tulipfarm_telemetry::CloudTelemetry::init_global(
        "tulipfarm-worker",
        &build.version,
        &build.commit,
    );

    let (authoring_pool, workspace_runtime) = if let Some(storage) = &config.isolated_storage {
        let pool = create_pool(&storage.authoring_database_url, 8)
            .map_err(|e| format!("failed to configure workspace authoring pool: {e}"))?;
        let rt = Arc::new(WorkspaceRuntime::new(
            pool.clone(),
            storage.runtime_keyring.clone(),
            storage.runtime_config.clone(),
        ));
        (Some(pool), Some(rt))
    } else {
        (None, None)
    };

    let (email_pool, email_keyring) = if let Some(email_cfg) = &config.email_delivery {
        let pool = create_pool(&email_cfg.database_url, 4)
            .map_err(|e| format!("failed to configure email delivery pool: {e}"))?;
        verify_restricted_delivery_login(&pool)
            .await
            .map_err(|e| e.to_string())?;
        (Some(pool), Some(Arc::new(email_cfg.keyring.clone())))
    } else {
        (None, None)
    };

    let object_store = match &config.files_storage {
        Some(cfg) => {
            Some(Arc::new(ObjectStore::new(cfg.clone()).map_err(|e| {
                format!("failed to configure object storage: {e}")
            })?))
        }
        None => None,
    };

    let built = temporal::build_workers(
        &config,
        authoring_pool.clone(),
        workspace_runtime.clone(),
        email_pool.clone(),
        email_keyring,
        object_store.clone(),
    )
    .await?;
    let _runtime = built.runtime;

    if built.workers.is_empty() {
        return Err("no Temporal workers configured for this role".into());
    }

    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let sweep_handles = if config.enable_background_sweeps && config.role.runs_core() {
        let handles = spawn_core_sweeps(
            SweepContext {
                authoring_pool,
                workspace_runtime: workspace_runtime.clone(),
                email_pool,
                object_store,
                temporal_client: Some(built.client.clone()),
                core_task_queue: config.core_task_queue(),
                knowledge_task_queue: config.knowledge_task_queue(),
                storage_task_queue: std::env::var("TEMPORAL_STORAGE_TASK_QUEUE")
                    .unwrap_or_else(|_| format!("{}-storage", config.core_task_queue())),
                cursors: Arc::new(Mutex::new(HashMap::new())),
            },
            shutdown_rx,
        );
        info!(
            service = config.role.telemetry_service(),
            sweeps = handles.len(),
            "background sweeps started"
        );
        handles
    } else {
        if config.role.runs_core() {
            warn!(
                service = config.role.telemetry_service(),
                "background sweeps disabled by WORKER_ENABLE_BACKGROUND_SWEEPS=false"
            );
        }
        Vec::new()
    };

    let mut shutdown_handles = Vec::with_capacity(built.workers.len());
    for (kind, queue, worker) in &built.workers {
        shutdown_handles.push(worker.shutdown_handle());
        info!(
            service = config.role.telemetry_service(),
            worker_kind = *kind,
            task_queue = %queue,
            temporal_address = %config.temporal_address,
            namespace = %config.temporal_namespace,
            startup_ms = started.elapsed().as_millis() as u64,
            "worker started"
        );
    }

    let sig_tx = shutdown_tx.clone();
    tokio::spawn(async move {
        let _ = wait_for_shutdown_signal().await;
        info!("worker shutting down");
        let _ = sig_tx.send(true);
        for handle in shutdown_handles {
            handle();
        }
    });

    let results = join_all(built.workers.into_iter().map(|(kind, queue, mut worker)| {
        async move {
            let res = worker.run().await;
            if let Err(err) = &res {
                error!(worker_kind = kind, task_queue = %queue, error = %err, "worker exited with error");
            }
            res
        }
    }))
    .await;

    let _ = shutdown_tx.send(true);
    for handle in sweep_handles {
        let _ = handle.await;
    }
    if let Some(ws_rt) = workspace_runtime {
        ws_rt.close();
    }

    let first_err = results.into_iter().find_map(Result::err);
    info!("worker stopped");
    if let Some(err) = first_err {
        warn!(error = %err, "worker terminated abnormally");
        return Err(format!("Temporal worker exited with error: {err}").into());
    }
    Ok(())
}

async fn wait_for_shutdown_signal() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate())?;
        tokio::select! {
            res = tokio::signal::ctrl_c() => res,
            _ = sigterm.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await
    }
}
