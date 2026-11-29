//! Root info, liveness (`/v1/health/live`), and dependency health (`/v1/health`).
//!
//! Mirrors `apps/api/src/health.ts` and `apps/api/src/app.ts`.

use crate::app::AppState;
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

pub async fn root_info(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "name": "tulipfarm-api",
        "version": state.config.version,
        "commit": state.config.commit,
        "docs": "/docs",
        "health": "/v1/health",
    }))
}

pub async fn liveness(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "status": "ok",
        "version": state.config.version,
        "commit": state.config.commit,
    }))
}

pub async fn health(State(state): State<AppState>) -> impl IntoResponse {
    let db_fut = check_database(&state);
    let temporal_fut = check_temporal_ui(&state);
    let (db_check, temporal_check) = tokio::join!(db_fut, temporal_fut);

    let mut checks = serde_json::Map::new();
    let mut healthy = db_check.ok;
    checks.insert("database".into(), db_check.to_json());
    if let Some(t) = temporal_check {
        healthy &= t.ok;
        checks.insert("temporal".into(), t.to_json());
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
        "checks": checks,
    });
    (status, Json(body))
}

struct CheckResult {
    ok: bool,
    latency_ms: u64,
    error: Option<String>,
}

impl CheckResult {
    fn to_json(&self) -> Value {
        if self.ok {
            json!({ "status": "ok", "latencyMs": self.latency_ms })
        } else {
            json!({
                "status": "error",
                "latencyMs": self.latency_ms,
                "error": self.error.as_deref().unwrap_or("unavailable"),
            })
        }
    }
}

async fn check_database(state: &AppState) -> CheckResult {
    let started = Instant::now();
    let Some(pool) = &state.pool else {
        return CheckResult {
            ok: false,
            latency_ms: 0,
            error: Some("database pool not configured".into()),
        };
    };
    let res = tokio::time::timeout(Duration::from_secs(3), async {
        let client = pool.get().await.map_err(|e| e.to_string())?;
        client
            .query_one("SELECT 1", &[])
            .await
            .map_err(|e| e.to_string())?;
        Ok::<(), String>(())
    })
    .await;

    let latency_ms = started.elapsed().as_millis() as u64;
    match res {
        Ok(Ok(())) => CheckResult {
            ok: true,
            latency_ms,
            error: None,
        },
        Ok(Err(err)) => CheckResult {
            ok: false,
            latency_ms,
            error: Some(err),
        },
        Err(_) => CheckResult {
            ok: false,
            latency_ms,
            error: Some("timeout".into()),
        },
    }
}

async fn check_temporal_ui(state: &AppState) -> Option<CheckResult> {
    let url = state.config.temporal_ui_url.as_deref()?;
    let started = Instant::now();
    let res = state
        .http_client
        .get(url)
        .timeout(Duration::from_secs(3))
        .send()
        .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    match res {
        Ok(resp) if resp.status().is_success() || resp.status().is_redirection() => {
            Some(CheckResult {
                ok: true,
                latency_ms,
                error: None,
            })
        }
        Ok(resp) => Some(CheckResult {
            ok: false,
            latency_ms,
            error: Some(format!("HTTP {}", resp.status().as_u16())),
        }),
        Err(err) => Some(CheckResult {
            ok: false,
            latency_ms,
            error: Some(err.to_string()),
        }),
    }
}
