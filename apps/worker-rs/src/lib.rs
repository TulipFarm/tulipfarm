//! Library entrypoint for `tulipfarm-worker`.

#![forbid(unsafe_code)]

pub mod activities;
pub mod config;
pub mod sweeps;
pub mod temporal;
pub mod workflows;

use std::sync::Arc;
use std::time::Instant;

use futures::future::join_all;
use tokio::sync::watch;
use tracing::{error, info, warn};
use tulipfarm_db::create_pool;
use tulipfarm_workspace_storage::WorkspaceRuntime;

use crate::activities::email_delivery::{
    list_pending_email_deliveries, verify_restricted_delivery_login,
};
use crate::config::WorkerConfig;

/// Boots the Rust worker using environment configuration and runs until SIGINT/SIGTERM.
pub async fn run() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    tulipfarm_telemetry::init_tracing();

    let started = Instant::now();
    let config =
        WorkerConfig::from_env().map_err(|e| format!("worker configuration error: {e}"))?;

    let workspace_runtime = if let Some(storage) = &config.isolated_storage {
        let pool = create_pool(&storage.authoring_database_url, 8)
            .map_err(|e| format!("failed to configure workspace authoring pool: {e}"))?;
        Some(Arc::new(WorkspaceRuntime::new(
            pool,
            storage.runtime_keyring.clone(),
            storage.runtime_config.clone(),
        )))
    } else {
        None
    };

    let email_pool = if let Some(email_cfg) = &config.email_delivery {
        let pool = create_pool(&email_cfg.database_url, 4)
            .map_err(|e| format!("failed to configure email delivery pool: {e}"))?;
        verify_restricted_delivery_login(&pool)
            .await
            .map_err(|e| e.to_string())?;
        Some(pool)
    } else {
        None
    };

    let built = temporal::build_workers(&config, workspace_runtime.clone()).await?;
    let _runtime = built.runtime;

    if built.workers.is_empty() {
        return Err("no Temporal workers configured for this role".into());
    }

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    let sweep_handle = if config.enable_background_sweeps {
        let sweep_interval = config.sweep_interval;
        let sweep_email_pool = email_pool.clone();
        Some(tokio::spawn(async move {
            let mut ticker = tokio::time::interval(sweep_interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    _ = ticker.tick() => {
                        if let Some(pool) = &sweep_email_pool {
                            match list_pending_email_deliveries(pool).await {
                                Ok(ids) if !ids.is_empty() => {
                                    info!(pending = ids.len(), "email delivery sweep found pending items");
                                }
                                Ok(_) => {}
                                Err(err) => {
                                    error!(error = %err, "email delivery sweep failed");
                                }
                            }
                        }
                    }
                }
            }
        }))
    } else {
        None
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
    if let Some(handle) = sweep_handle {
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
