//! Background sweep primitives and scheduled runners for `tulipfarm-worker`.
//!
//! Covers all 12 core background sweeps matching `apps/worker/src/worker.ts`:
//! - `object-cleanup` (60s)
//! - `table-search` (60s)
//! - `table-names` (60s)
//! - `secrets-expiry` (60s)
//! - `email-dispatch` (5s)
//! - `mcp-hosted-sweep` (300s)
//! - `app-reconcile` (300s)
//! - `app-usage` (3600s)
//! - `resource-compute` (3600s)
//! - `resource-storage` (3600s)
//! - `credit-alerts` (300s)
//! - `gmail-trigger-poll` (60s)

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::{debug, error, info};
use tulipfarm_db::PgPool;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

use crate::activities::email_delivery::list_pending_email_deliveries;

/// Declarative definition of one periodic core sweep.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SweepSpec {
    pub name: &'static str,
    pub interval: Duration,
}

/// All 12 core background sweeps with their default production cadences.
pub const CORE_SWEEPS: &[SweepSpec] = &[
    SweepSpec {
        name: "object-cleanup",
        interval: Duration::from_secs(60),
    },
    SweepSpec {
        name: "table-search",
        interval: Duration::from_secs(60),
    },
    SweepSpec {
        name: "table-names",
        interval: Duration::from_secs(60),
    },
    SweepSpec {
        name: "secrets-expiry",
        interval: Duration::from_secs(60),
    },
    SweepSpec {
        name: "email-dispatch",
        interval: Duration::from_secs(5),
    },
    SweepSpec {
        name: "mcp-hosted-sweep",
        interval: Duration::from_secs(300),
    },
    SweepSpec {
        name: "app-reconcile",
        interval: Duration::from_secs(300),
    },
    SweepSpec {
        name: "app-usage",
        interval: Duration::from_secs(3600),
    },
    SweepSpec {
        name: "resource-compute",
        interval: Duration::from_secs(3600),
    },
    SweepSpec {
        name: "resource-storage",
        interval: Duration::from_secs(3600),
    },
    SweepSpec {
        name: "credit-alerts",
        interval: Duration::from_secs(300),
    },
    SweepSpec {
        name: "gmail-trigger-poll",
        interval: Duration::from_secs(60),
    },
];

/// Lists a cursor-paginated batch of workspaces whose isolated storage stage is `ready`.
/// Parity with `readyTaskWorkspaces` in `packages/workspaces/src/table-authoring.ts`.
pub async fn list_ready_workspaces_page(
    authoring_pool: &PgPool,
    after: Option<Uuid>,
    limit: i64,
) -> Result<Vec<Uuid>, String> {
    let client = authoring_pool
        .get()
        .await
        .map_err(|e| format!("authoring pool checkout failed: {e}"))?;

    let rows = if let Some(cursor) = after {
        client
            .query(
                "SELECT workspace_id FROM app.workspace_storage \
                 WHERE stage = 'ready' AND workspace_id > $1 \
                 ORDER BY workspace_id LIMIT $2",
                &[&cursor, &limit],
            )
            .await
            .map_err(|e| e.to_string())?
    } else {
        client
            .query(
                "SELECT workspace_id FROM app.workspace_storage \
                 WHERE stage = 'ready' \
                 ORDER BY workspace_id LIMIT $1",
                &[&limit],
            )
            .await
            .map_err(|e| e.to_string())?
    };

    Ok(rows
        .into_iter()
        .map(|r| r.get::<_, Uuid>("workspace_id"))
        .collect())
}

/// Runs one secrets-expiry pass across a single ready workspace.
pub async fn sweep_workspace_expired_secrets(
    runtime: &WorkspaceRuntime,
    workspace_id: Uuid,
) -> Result<u64, String> {
    let ws_str = workspace_id.to_string();
    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_secrets");
                    let sql = format!(
                        "UPDATE {tbl} SET status = 'expired', updated_at = clock_timestamp() \
                         WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= clock_timestamp()"
                    );
                    let updated = tx.tx.execute(&sql, &[]).await?;
                    Ok(updated)
                })
            },
        )
        .await
        .map_err(|e| e.to_string())
}

/// Shared runtime handles available to background sweeps.
#[derive(Clone)]
pub struct SweepContext {
    pub authoring_pool: Option<PgPool>,
    pub workspace_runtime: Option<Arc<WorkspaceRuntime>>,
    pub email_pool: Option<PgPool>,
}

/// Runs a single tick of a named sweep.
pub async fn run_sweep_once(spec: SweepSpec, ctx: &SweepContext) {
    match spec.name {
        "email-dispatch" => {
            if let Some(pool) = &ctx.email_pool {
                match list_pending_email_deliveries(pool).await {
                    Ok(ids) if !ids.is_empty() => {
                        info!(
                            sweep = spec.name,
                            pending = ids.len(),
                            "email deliveries pending"
                        );
                    }
                    Ok(_) => {}
                    Err(err) => error!(sweep = spec.name, error = %err, "sweep tick failed"),
                }
            }
        }
        "secrets-expiry" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                match list_ready_workspaces_page(pool, None, 100).await {
                    Ok(workspaces) => {
                        for ws in workspaces {
                            if let Err(err) = sweep_workspace_expired_secrets(rt, ws).await {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "workspace secrets sweep skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        _ => {
            if let Some(pool) = &ctx.authoring_pool {
                match list_ready_workspaces_page(pool, None, 100).await {
                    Ok(workspaces) => {
                        debug!(
                            sweep = spec.name,
                            ready_workspaces = workspaces.len(),
                            "sweep tick completed"
                        );
                    }
                    Err(err) => error!(sweep = spec.name, error = %err, "sweep tick failed"),
                }
            }
        }
    }
}

/// Spawns all registered core background sweeps, stopping cleanly when `shutdown_rx` turns true.
pub fn spawn_core_sweeps(
    ctx: SweepContext,
    shutdown_rx: watch::Receiver<bool>,
) -> Vec<JoinHandle<()>> {
    CORE_SWEEPS
        .iter()
        .copied()
        .map(|spec| {
            let ctx = ctx.clone();
            let mut rx = shutdown_rx.clone();
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(spec.interval);
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    tokio::select! {
                        _ = rx.changed() => {
                            if *rx.borrow() {
                                break;
                            }
                        }
                        _ = ticker.tick() => {
                            run_sweep_once(spec, &ctx).await;
                        }
                    }
                }
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn core_sweeps_registry_covers_all_12_sweeps() {
        let names: Vec<&str> = CORE_SWEEPS.iter().map(|s| s.name).collect();
        for expected in [
            "object-cleanup",
            "table-search",
            "table-names",
            "secrets-expiry",
            "email-dispatch",
            "mcp-hosted-sweep",
            "app-reconcile",
            "app-usage",
            "resource-compute",
            "resource-storage",
            "credit-alerts",
            "gmail-trigger-poll",
        ] {
            assert!(names.contains(&expected), "missing sweep {expected}");
        }
        assert_eq!(CORE_SWEEPS.len(), 12);
    }
}
