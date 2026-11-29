//! Native Rust `tulipfarm-storage-worker` binary.
//!
//! Runs the isolated workspace storage maintenance sweeps (invitation expiry and
//! table history cleanup) and the `tulipfarm-storage-v1` Temporal task queue.

#![forbid(unsafe_code)]

mod config;
mod sweeps;
mod temporal;

use crate::config::Config;
use crate::sweeps::{create_registry_pool, run_invitation_expiry_sweep, run_table_cleanup_sweep};
use std::time::Instant;
use tokio::sync::watch;
use tracing::{error, info};
use tulipfarm_db::MigrationCredentialResolver;

#[tokio::main]
async fn main() {
    tulipfarm_telemetry::init_tracing();

    let started = Instant::now();
    let config = match Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            error!(error = %e, "storage-worker configuration error");
            std::process::exit(1);
        }
    };

    let registry_pool = match create_registry_pool(&config.registry_database_url) {
        Ok(p) => p,
        Err(e) => {
            error!(error = %e, "failed to configure workspace migration registry pool");
            std::process::exit(1);
        }
    };

    let resolver =
        MigrationCredentialResolver::new(registry_pool.clone(), config.migration_keyring.clone());

    if config.initial_sweep_only {
        let inv = run_invitation_expiry_sweep(&registry_pool, &resolver).await;
        let tbl = run_table_cleanup_sweep(&registry_pool, &resolver).await;
        info!(
            elapsed_ms = started.elapsed().as_millis() as u64,
            inv_ok = inv.is_ok(),
            tbl_ok = tbl.is_ok(),
            "storage-worker initial-sweep-only completed"
        );
        return;
    }

    let (_runtime, mut worker) =
        match temporal::build_worker(&config, registry_pool.clone(), resolver.clone()).await {
            Ok(pair) => pair,
            Err(e) => {
                error!(error = %e, "failed to initialize Temporal storage worker");
                std::process::exit(1);
            }
        };

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    let sweep_pool = registry_pool.clone();
    let sweep_resolver = resolver.clone();
    let sweep_interval = config.sweep_interval;
    let sweep_handle = tokio::spawn(async move {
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
                    let t0 = Instant::now();
                    match run_invitation_expiry_sweep(&sweep_pool, &sweep_resolver).await {
                        Ok(s) => info!(
                            workspaces_checked = s.workspaces_checked,
                            cleared_rows = s.cleared_rows,
                            skipped = s.skipped_workspaces,
                            duration_ms = t0.elapsed().as_millis() as u64,
                            "invitation-expiry sweep completed"
                        ),
                        Err(e) => error!(error = %e, "invitation-expiry sweep failed"),
                    }

                    let t1 = Instant::now();
                    match run_table_cleanup_sweep(&sweep_pool, &sweep_resolver).await {
                        Ok(s) => info!(
                            workspaces_checked = s.workspaces_checked,
                            with_candidates = s.workspaces_with_candidates,
                            deleted_rows = s.deleted_rows,
                            skipped = s.skipped_workspaces,
                            duration_ms = t1.elapsed().as_millis() as u64,
                            "table-cleanup sweep completed"
                        ),
                        Err(e) => error!(error = %e, "table-cleanup sweep failed"),
                    }
                }
            }
        }
    });

    info!(
        task_queue = %config.task_queue,
        temporal_address = %config.temporal_address,
        startup_ms = started.elapsed().as_millis() as u64,
        "storage-worker started"
    );

    let worker_handle = worker.shutdown_handle();
    let sig_tx = shutdown_tx.clone();
    tokio::spawn(async move {
        let _ = wait_for_shutdown_signal().await;
        info!("storage-worker shutting down");
        let _ = sig_tx.send(true);
        worker_handle();
    });

    if let Err(e) = worker.run().await {
        error!(error = %e, "Temporal storage worker exited with error");
    }

    let _ = shutdown_tx.send(true);
    let _ = sweep_handle.await;
    info!("storage-worker stopped");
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
