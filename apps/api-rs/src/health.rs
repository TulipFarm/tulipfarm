//! Root info, liveness (`/v1/health/live`), and dependency health (`/v1/health`).
//!
//! Mirrors `apps/api/src/health.ts` and `apps/api/src/app.ts` so `deploy/release/verify.py`
//! and monitoring probes see the exact `services` contract.

use crate::app::AppState;
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::IntoResponse;
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use uuid::Uuid;

const NO_STORE: (header::HeaderName, HeaderValue) =
    (header::CACHE_CONTROL, HeaderValue::from_static("no-store"));

pub async fn root_info(State(state): State<AppState>) -> impl IntoResponse {
    (
        [NO_STORE],
        Json(json!({
            "name": "TulipFarm API",
            "version": state.config.version,
            "commit": state.config.commit,
            "docs": "/v1/docs",
            "health": "/v1/health",
        })),
    )
}

pub async fn liveness(State(state): State<AppState>) -> impl IntoResponse {
    (
        [NO_STORE],
        Json(json!({
            "status": "ok",
            "version": state.config.version,
            "commit": state.config.commit,
        })),
    )
}

pub async fn health(State(state): State<AppState>) -> impl IntoResponse {
    let isolated_storage = std::env::var("WORKSPACE_STORAGE_CAPABILITY")
        .ok()
        .is_some_and(|v| v == "isolated-v1");

    let (postgres, temporal, workers, temporal_ui, public_web, storage_maintenance) = tokio::join!(
        check_postgres(&state),
        check_temporal(&state),
        check_workers(&state),
        check_temporal_ui(&state),
        check_public_web(&state),
        async {
            if isolated_storage {
                Some(check_storage_maintenance(&state).await)
            } else {
                None
            }
        }
    );

    let mut services = serde_json::Map::new();
    services.insert("api".into(), json!({ "status": "ok" }));
    services.insert("postgres".into(), postgres.to_json());
    services.insert("temporal".into(), temporal.to_json());
    services.insert("workers".into(), workers.to_json());

    let mut healthy = postgres.ok && temporal.ok && workers.ok;
    if let Some(ui) = temporal_ui {
        healthy &= ui.ok;
        services.insert("temporalUi".into(), ui.to_json());
    }
    if let Some(pw) = public_web {
        healthy &= pw.ok;
        services.insert("publicWeb".into(), pw.to_json());
    }
    if let Some(sm) = storage_maintenance {
        healthy &= sm.ok;
        services.insert("storageMaintenance".into(), sm.to_json());
    }

    let status = if healthy {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    let body = json!({
        "status": if healthy { "ok" } else { "degraded" },
        "version": state.config.version,
        "commit": state.config.commit,
        "services": services,
    });
    (status, [NO_STORE], Json(body))
}

struct CheckResult {
    ok: bool,
    latency_ms: u64,
}

impl CheckResult {
    fn to_json(&self) -> Value {
        json!({
            "status": if self.ok { "ok" } else { "unavailable" },
            "latencyMs": self.latency_ms,
        })
    }
}

async fn check_postgres(state: &AppState) -> CheckResult {
    let started = Instant::now();
    let Some(pool) = &state.pool else {
        return CheckResult {
            ok: false,
            latency_ms: 0,
        };
    };
    let res = tokio::time::timeout(Duration::from_secs(2), async {
        let client = pool.get().await.map_err(|e| e.to_string())?;
        client
            .query_one("SELECT 1", &[])
            .await
            .map_err(|e| e.to_string())?;
        Ok::<(), String>(())
    })
    .await;

    let latency_ms = started.elapsed().as_millis() as u64;
    CheckResult {
        ok: matches!(res, Ok(Ok(()))),
        latency_ms,
    }
}

async fn check_temporal(state: &AppState) -> CheckResult {
    let started = Instant::now();
    let ok = state.temporal.describe_namespace().await.is_ok();
    CheckResult {
        ok,
        latency_ms: started.elapsed().as_millis() as u64,
    }
}

async fn check_workers(state: &AppState) -> CheckResult {
    let started = Instant::now();
    let task_queue =
        std::env::var("TEMPORAL_TASK_QUEUE").unwrap_or_else(|_| "tulipfarm".to_string());
    let workflow_id = format!("health-{}", Uuid::new_v4());
    let res = state
        .temporal
        .execute_workflow_json(
            "healthCheck".to_string(),
            workflow_id,
            task_queue,
            Duration::from_secs(5),
            Duration::from_secs(6),
        )
        .await;
    let ok = matches!(res, Ok(Value::String(ref s)) if s == "ok");
    CheckResult {
        ok,
        latency_ms: started.elapsed().as_millis() as u64,
    }
}

async fn check_storage_maintenance(state: &AppState) -> CheckResult {
    let started = Instant::now();
    let task_queue = state.config.temporal_storage_task_queue.clone();
    let workflow_id = format!("storage-health-{}", Uuid::new_v4());
    let res = state
        .temporal
        .execute_workflow_json(
            "storageHealthCheck".to_string(),
            workflow_id,
            task_queue,
            Duration::from_secs(5),
            Duration::from_secs(6),
        )
        .await;
    let ok = matches!(res, Ok(Value::String(ref s)) if s == "isolated-v1");
    CheckResult {
        ok,
        latency_ms: started.elapsed().as_millis() as u64,
    }
}

async fn check_temporal_ui(state: &AppState) -> Option<CheckResult> {
    let url = state.config.temporal_ui_url.as_deref()?;
    let started = Instant::now();
    let res = state
        .http_client
        .get(url)
        .timeout(Duration::from_secs(2))
        .send()
        .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    let ok =
        matches!(res, Ok(resp) if resp.status().is_success() || resp.status().is_redirection());
    Some(CheckResult { ok, latency_ms })
}

async fn check_public_web(state: &AppState) -> Option<CheckResult> {
    let huntsman = std::env::var("HUNTSMAN_ENDPOINT")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let searxng = std::env::var("SEARXNG_ENDPOINT")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if huntsman.is_none() && searxng.is_none() {
        return None;
    }

    let started = Instant::now();
    let mut targets: Vec<(String, Option<String>)> = Vec::new();
    if let Some(ep) = huntsman {
        let token = std::env::var("HUNTSMAN_TOKEN")
            .ok()
            .filter(|s| !s.is_empty());
        targets.push((format!("{}/health", ep.trim_end_matches('/')), token));
    }
    if let Some(ep) = searxng {
        let token = std::env::var("SEARXNG_TOKEN")
            .ok()
            .filter(|s| !s.is_empty());
        targets.push((format!("{}/healthz", ep.trim_end_matches('/')), token));
    }

    let mut all_ok = true;
    for (url, token) in targets {
        let mut req = state.http_client.get(&url).timeout(Duration::from_secs(5));
        if let Some(t) = token {
            req = req.header("authorization", format!("Bearer {t}"));
        }
        match req.send().await {
            Ok(resp) if resp.status().is_success() => {}
            _ => {
                all_ok = false;
                break;
            }
        }
    }

    Some(CheckResult {
        ok: all_ok,
        latency_ms: started.elapsed().as_millis() as u64,
    })
}
