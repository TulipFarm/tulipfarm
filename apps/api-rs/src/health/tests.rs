use super::*;
use axum::body::to_bytes;

#[tokio::test]
async fn invalid_configuration_degrades_without_disabling_liveness() -> Result<()> {
    let env = Env::from([
        ("DATABASE_URL".into(), String::new()),
        ("TEMPORAL_TLS".into(), "invalid".into()),
        ("TEMPORAL_UI_URL".into(), String::new()),
        ("SEARXNG_ENDPOINT".into(), "https://example.org/path".into()),
        ("WORKSPACE_STORAGE_CAPABILITY".into(), " disabled ".into()),
    ]);
    let state = Arc::new(Health::new("test", "revision", env));
    assert!(state.pool.is_none());
    let alive = response(live(State(state.clone())).await, StatusCode::OK).await?;
    assert_eq!(alive["status"], "ok");
    let report = response(ready(State(state)).await, StatusCode::SERVICE_UNAVAILABLE).await?;
    let services = &report["services"];
    assert!(services.get("temporalUi").is_none());
    for name in [
        "postgres",
        "temporal",
        "workers",
        "storageMaintenance",
        "publicWeb",
    ] {
        assert_eq!(services[name]["status"], "unavailable");
    }
    Ok(())
}

#[tokio::test]
async fn optional_secret_error_does_not_poison_database_or_storage() -> Result<()> {
    let env = Env::from([
        ("WORKSPACE_STORAGE_CAPABILITY".into(), "isolated-v1".into()),
        ("HUNTSMAN_TOKEN_FILE".into(), "Cargo.toml".into()),
        ("HUNTSMAN_TOKEN".into(), "conflicting".into()),
    ]);
    let state = Health::new("test", "revision", env);
    assert!(state.pool.is_some());
    assert!(state.storage?);
    assert!(state.web.is_err());
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn an_unresponsive_temporal_is_reported_within_one_probe_limit() -> Result<()> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?.to_string();
    let env = Env::from([
        ("DATABASE_URL".into(), String::new()),
        ("TEMPORAL_ADDRESS".into(), address),
        ("TEMPORAL_UI_URL".into(), String::new()),
        ("WORKSPACE_STORAGE_CAPABILITY".into(), "isolated-v1".into()),
    ]);
    let state = Arc::new(Health::new("test", "revision", env));
    let started = Instant::now();
    let report = response(ready(State(state)).await, StatusCode::SERVICE_UNAVAILABLE).await?;
    assert!(started.elapsed() < Duration::from_secs(7));
    for name in ["temporal", "workers", "storageMaintenance"] {
        assert_eq!(report["services"][name]["status"], "unavailable");
    }
    Ok(())
}

#[test]
fn absent_and_disabled_capabilities_are_not_probed() -> Result<()> {
    let mut env = Env::new();
    assert!(!storage_enabled(&env)?);
    env.insert("WORKSPACE_STORAGE_CAPABILITY".into(), "disabled".into());
    assert!(!storage_enabled(&env)?);
    env.insert("SEARXNG_TOKEN".into(), "unused".into());
    assert!(web::PublicWeb::configured(&mut env)?.is_none());
    env.insert("FIRECRAWL_ENDPOINT".into(), "removed".into());
    assert!(web::PublicWeb::configured(&mut env).is_err());
    Ok(())
}

async fn response(result: impl IntoResponse, expected: StatusCode) -> Result<Value> {
    let response = result.into_response();
    assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
    assert_eq!(
        response.headers()[CONTENT_TYPE],
        "application/json; charset=utf-8"
    );
    let (parts, body) = response.into_parts();
    let body = to_bytes(body, 4096).await?;
    let value: Value = serde_json::from_slice(&body)?;
    assert_eq!(parts.status, expected, "{value}");
    assert_eq!(value["version"], "test");
    assert_eq!(value["commit"], "revision");
    Ok(value)
}

#[tokio::test]
async fn healthy_omits_disabled_dependencies() -> Result<()> {
    let ok = check(1, async { Ok(()) }).await;
    let report = readiness("test", "revision", [&ok, &ok, &ok], [None, None, None]);
    let healthy = response(report, StatusCode::OK).await?;
    assert_eq!(healthy["status"], "ok");
    let services = &healthy["services"];
    assert_eq!(services.as_object().context("services")?.len(), 4);
    assert_eq!(services["api"], json!({"status":"ok"}));
    for name in ["postgres", "temporal", "workers"] {
        assert_eq!(services[name]["status"], "ok");
        assert!(services[name]["latencyMs"].is_u64());
    }
    Ok(())
}

#[tokio::test]
async fn worker_failure_preserves_healthy_dependencies() -> Result<()> {
    let ok = check(1, async { Ok(()) }).await;
    let failed = check(1, async { anyhow::bail!("internal error") }).await;
    let report = readiness("test", "revision", [&ok, &ok, &failed], [None, None, None]);
    let body = response(report, StatusCode::SERVICE_UNAVAILABLE).await?;
    assert_eq!(body["status"], "degraded");
    assert_eq!(body["services"]["workers"]["status"], "unavailable");
    assert!(body["services"]["workers"]["latencyMs"].is_u64());
    assert_eq!(body["services"]["temporal"], ok);
    assert_eq!(body["services"]["postgres"], ok);
    assert!(!body.to_string().contains("internal error"));
    Ok(())
}

#[tokio::test]
async fn each_enabled_optional_dependency_gates_readiness() -> Result<()> {
    let ok = check(1, async { Ok(()) }).await;
    let failed = check(1, async { anyhow::bail!("offline") }).await;
    let report = readiness("test", "revision", [&ok; 3], [Some(&ok); 3]);
    let healthy = response(report, StatusCode::OK).await?;
    for (index, name) in ["temporalUi", "publicWeb", "storageMaintenance"]
        .into_iter()
        .enumerate()
    {
        assert_eq!(healthy["services"][name], ok);
        let mut optional = [Some(&ok); 3];
        optional[index] = Some(&failed);
        let report = readiness("test", "revision", [&ok; 3], optional);
        let body = response(report, StatusCode::SERVICE_UNAVAILABLE).await?;
        assert_eq!(body["status"], "degraded");
        assert_eq!(body["services"][name], failed);
    }
    Ok(())
}
