pub(crate) mod temporal;
#[cfg(test)]
mod tests;
mod web;

use std::{collections::HashMap, sync::Arc, time::Duration};

use anyhow::{Context, Result, ensure};
use axum::{
    Router,
    extract::State,
    http::{
        StatusCode,
        header::{CACHE_CONTROL, CONTENT_TYPE, HeaderName},
    },
    response::IntoResponse,
    routing::get,
};
use serde_json::{Value, json};
use tokio::time::{Instant, timeout};
use tulipfarm_config::{DEFAULT_DATABASE_URL, isolated_storage_enabled, load_secret_files_map};
use tulipfarm_db::{Pool, build_pool_with_timeouts};

type Env = HashMap<String, String>;

const HEADERS: [(HeaderName, &str); 2] = [
    (CACHE_CONTROL, "no-store"),
    (CONTENT_TYPE, "application/json; charset=utf-8"),
];

struct Health {
    version: String,
    commit: String,
    pool: Option<Pool>,
    temporal: temporal::Temporal,
    ui: String,
    web: Result<Option<web::PublicWeb>>,
    storage: Result<bool>,
}

fn setting<'a>(env: &'a Env, name: &str, default: &'a str) -> &'a str {
    env.get(name).map_or(default, String::as_str)
}

fn storage_enabled(env: &Env) -> Result<bool> {
    // The TS capability contract is exact, whereas shared config trims values.
    let raw = setting(env, "WORKSPACE_STORAGE_CAPABILITY", "");
    ensure!(raw == raw.trim(), "invalid storage capability");
    Ok(isolated_storage_enabled(env)?)
}

fn database(env: &mut Env) -> Result<Pool> {
    load_secret_files_map(env, &["DATABASE_URL"])?;
    let url = setting(env, "DATABASE_URL", DEFAULT_DATABASE_URL);
    Ok(build_pool_with_timeouts(
        url,
        3,
        None,
        Duration::from_secs(2),
        Some(2000),
    )?)
}

pub fn routes(version: &str, commit: &str) -> Router {
    let env = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect();
    Router::new()
        .route("/v1/health/live", get(live))
        .route("/v1/health", get(ready))
        .with_state(Arc::new(Health::new(version, commit, env)))
}

impl Health {
    fn new(version: &str, commit: &str, mut env: Env) -> Self {
        // Resolve secrets independently so a bad file only fails its own probe.
        Self {
            version: version.to_owned(),
            commit: commit.to_owned(),
            pool: database(&mut env).ok(),
            temporal: temporal::Temporal::new(&mut env),
            ui: setting(&env, "TEMPORAL_UI_URL", "http://127.0.0.1:8233").to_owned(),
            web: web::PublicWeb::configured(&mut env),
            storage: storage_enabled(&env),
        }
    }
}

async fn live(State(state): State<Arc<Health>>) -> impl IntoResponse {
    (
        HEADERS,
        json!({"status":"ok", "version":state.version, "commit":state.commit}).to_string(),
    )
}

async fn check(seconds: u64, probe: impl Future<Output = Result<()>>) -> Value {
    let start = Instant::now();
    let ok = matches!(
        timeout(Duration::from_secs(seconds), probe).await,
        Ok(Ok(()))
    );
    json!({
        "status": if ok { "ok" } else { "unavailable" },
        "latencyMs": (start.elapsed().as_micros() + 500) / 1000,
    })
}

async fn ready(State(state): State<Arc<Health>>) -> impl IntoResponse {
    let (postgres, temporal, workers, ui, web, storage) = tokio::join!(
        check(4, async {
            let pool = state.pool.as_ref().context("database configuration")?;
            let client = timeout(Duration::from_secs(2), pool.get()).await??;
            timeout(Duration::from_secs(2), client.query_one("SELECT 1", &[])).await??;
            Ok(())
        }),
        check(2, state.temporal.describe()),
        check(6, state.temporal.worker()),
        async {
            if state.ui.is_empty() {
                return None;
            }
            Some(check(2, web::ui(&state.ui)).await)
        },
        async {
            match &state.web {
                Ok(None) => None,
                Ok(Some(web)) => Some(check(5, web.probe()).await),
                Err(_) => Some(check(5, async { anyhow::bail!("public web configuration") }).await),
            }
        },
        async {
            if matches!(state.storage, Ok(false)) {
                return None;
            }
            let probe = async {
                ensure!(state.storage.is_ok(), "unsupported storage");
                state.temporal.storage().await
            };
            Some(check(6, probe).await)
        }
    );
    readiness(
        &state.version,
        &state.commit,
        [&postgres, &temporal, &workers],
        [ui.as_ref(), web.as_ref(), storage.as_ref()],
    )
    .into_response()
}

fn readiness(
    version: &str,
    commit: &str,
    [postgres, temporal, workers]: [&Value; 3],
    [ui, web, storage]: [Option<&Value>; 3],
) -> impl IntoResponse {
    let mut services = json!({
        "api": {"status":"ok"},
        "postgres": postgres,
        "temporal": temporal,
        "workers": workers,
    });
    if let Some(ui) = ui {
        services["temporalUi"] = ui.clone();
    }
    if let Some(web) = web {
        services["publicWeb"] = web.clone();
    }
    if let Some(storage) = storage {
        services["storageMaintenance"] = storage.clone();
    }
    let healthy = services
        .as_object()
        .is_some_and(|map| map.values().all(|service| service["status"] == "ok"));
    (
        if healthy {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        HEADERS,
        json!({
            "status": if healthy { "ok" } else { "degraded" },
            "version": version,
            "commit": commit,
            "services": services,
        })
        .to_string(),
    )
}
