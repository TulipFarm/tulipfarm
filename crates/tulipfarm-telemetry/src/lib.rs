//! Shared structured logging, HTTP metrics, and Grafana Cloud OTLP/HTTP export for TulipFarm Rust services.

#![forbid(unsafe_code)]

use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tracing::Level;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Layer};

struct FieldVisitor {
    message: Option<String>,
    fields: Vec<(String, String)>,
}

impl FieldVisitor {
    fn new() -> Self {
        Self {
            message: None,
            fields: Vec::new(),
        }
    }

    fn push(&mut self, name: &str, value: String) {
        if name == "message" {
            self.message = Some(value);
        } else {
            self.fields.push((name.to_string(), value));
        }
    }

    fn body(&self) -> String {
        if let Some(msg) = &self.message {
            return msg.clone();
        }
        self.fields
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join(", ")
    }
}

impl tracing::field::Visit for FieldVisitor {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        self.push(field.name(), format!("{value:?}"));
    }

    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        self.push(field.name(), value.to_string());
    }
}

struct OtlpForwardLayer;

impl<S: tracing::Subscriber> Layer<S> for OtlpForwardLayer {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _ctx: tracing_subscriber::layer::Context<'_, S>,
    ) {
        let meta = event.metadata();
        let level = *meta.level();
        if level > Level::WARN {
            return;
        }
        // Avoid recursive loops on our own OTLP export warnings or HTTP request logs already emitted directly.
        let target = meta.target();
        if target.starts_with("tulipfarm_telemetry") {
            return;
        }
        let Some(telemetry) = CloudTelemetry::global() else {
            return;
        };
        let mut visitor = FieldVisitor::new();
        event.record(&mut visitor);
        let (sev_num, sev_text) = if level == Level::ERROR {
            (17, "ERROR")
        } else {
            (13, "WARN")
        };
        telemetry.record_tracing_log(sev_num, sev_text, target, &visitor.body(), &visitor.fields);
    }
}

/// Initializes `tracing-subscriber` using `RUST_LOG` (defaulting to `info`).
/// Emits JSON logs when `NODE_ENV=production` or `LOG_FORMAT=json`; compact logs otherwise.
/// Also forwards all `WARN` and `ERROR` events to `CloudTelemetry` when OTLP export is active.
pub fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let json_logs = std::env::var("LOG_FORMAT")
        .map(|v| v.eq_ignore_ascii_case("json"))
        .unwrap_or(false)
        || std::env::var("NODE_ENV")
            .map(|v| v == "production")
            .unwrap_or(false);

    if json_logs {
        let _ = tracing_subscriber::registry()
            .with(filter)
            .with(
                tracing_subscriber::fmt::layer()
                    .json()
                    .with_current_span(false),
            )
            .with(OtlpForwardLayer)
            .try_init();
    } else {
        let _ = tracing_subscriber::registry()
            .with(filter)
            .with(
                tracing_subscriber::fmt::layer()
                    .with_target(false)
                    .compact(),
            )
            .with(OtlpForwardLayer)
            .try_init();
    }
}

const DURATION_BUCKETS: &[f64] = &[
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0,
];

#[derive(Clone, Hash, PartialEq, Eq)]
struct HttpMetricKey {
    method: String,
    route: String,
    status_code: String,
    status_class: String,
}

#[derive(Clone, Hash, PartialEq, Eq)]
struct HttpErrorKey {
    method: String,
    route: String,
    status_code: String,
    status_class: String,
    error_code: String,
}

#[derive(Clone)]
struct HistogramAcc {
    count: u64,
    sum: f64,
    buckets: Vec<u64>,
}

impl HistogramAcc {
    fn new() -> Self {
        Self {
            count: 0,
            sum: 0.0,
            buckets: vec![0; DURATION_BUCKETS.len() + 1],
        }
    }

    fn record(&mut self, value: f64) {
        self.count += 1;
        self.sum += value;
        let idx = DURATION_BUCKETS
            .iter()
            .position(|&b| value <= b)
            .unwrap_or(DURATION_BUCKETS.len());
        self.buckets[idx] += 1;
    }
}

#[derive(Default)]
struct TelemetryBuffer {
    http_requests: HashMap<HttpMetricKey, u64>,
    http_errors: HashMap<HttpErrorKey, u64>,
    http_durations: HashMap<HttpMetricKey, HistogramAcc>,
    background_job_last_success: HashMap<String, u64>,
    metrics_dirty: bool,
    logs: Vec<Value>,
}

struct OtlpConfig {
    metrics_url: Option<String>,
    logs_url: Option<String>,
    authorization: String,
    service_name: String,
    service_version: String,
    environment: String,
    instance_id: String,
    build_commit: String,
}

pub struct CloudTelemetry {
    cfg: Option<OtlpConfig>,
    process_start_unix_nano: u64,
    buf: Mutex<TelemetryBuffer>,
}

static GLOBAL: OnceLock<Arc<CloudTelemetry>> = OnceLock::new();

fn now_unix_nano() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64
}

fn env_non_empty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn env_flag_default_true(key: &str) -> bool {
    !matches!(env_non_empty(key).as_deref(), Some("false") | Some("0"))
}

impl CloudTelemetry {
    /// Initializes global `CloudTelemetry` from the same `CLOUD_TELEMETRY_*` env vars used by
    /// `@tulipfarm/observability`, and spawns a background flush loop when enabled in production.
    pub fn init_global(service_name: &str, version: &str, commit: &str) -> Arc<Self> {
        if let Some(existing) = GLOBAL.get() {
            return existing.clone();
        }
        let is_prod = env_non_empty("NODE_ENV").as_deref() == Some("production");
        let enabled = env_non_empty("CLOUD_TELEMETRY_ENABLED").as_deref() == Some("true");
        let cfg = if is_prod && enabled {
            let base = env_non_empty("CLOUD_TELEMETRY_OTLP_ENDPOINT")
                .map(|s| s.trim_end_matches('/').to_string());
            let auth = env_non_empty("CLOUD_TELEMETRY_OTLP_AUTHORIZATION");
            match (base, auth) {
                (Some(base_url), Some(authorization)) => {
                    let metrics_url = if env_flag_default_true("CLOUD_TELEMETRY_METRICS_ENABLED") {
                        Some(
                            env_non_empty("CLOUD_TELEMETRY_OTLP_METRICS_ENDPOINT")
                                .unwrap_or_else(|| format!("{base_url}/v1/metrics")),
                        )
                    } else {
                        None
                    };
                    let logs_url = if env_flag_default_true("CLOUD_TELEMETRY_LOGS_ENABLED") {
                        Some(
                            env_non_empty("CLOUD_TELEMETRY_OTLP_LOGS_ENDPOINT")
                                .unwrap_or_else(|| format!("{base_url}/v1/logs")),
                        )
                    } else {
                        None
                    };
                    let environment = env_non_empty("CLOUD_TELEMETRY_ENVIRONMENT")
                        .unwrap_or_else(|| "production".to_string());
                    tracing::info!(
                        service = service_name,
                        environment = %environment,
                        metrics = metrics_url.is_some(),
                        logs = logs_url.is_some(),
                        "cloud OTLP telemetry enabled"
                    );
                    Some(OtlpConfig {
                        metrics_url,
                        logs_url,
                        authorization,
                        service_name: service_name.to_string(),
                        service_version: version.to_string(),
                        environment,
                        instance_id: uuid::Uuid::new_v4().to_string(),
                        build_commit: commit.to_string(),
                    })
                }
                _ => {
                    tracing::warn!(
                        "CLOUD_TELEMETRY_ENABLED=true but endpoint or authorization is missing"
                    );
                    None
                }
            }
        } else {
            None
        };

        let telemetry = Arc::new(Self {
            cfg,
            process_start_unix_nano: now_unix_nano(),
            buf: Mutex::new(TelemetryBuffer::default()),
        });

        if telemetry.cfg.is_some() {
            let t = telemetry.clone();
            tokio::spawn(async move {
                let client = reqwest::Client::builder()
                    .timeout(Duration::from_secs(10))
                    .build()
                    .unwrap_or_else(|_| reqwest::Client::new());
                let mut interval = tokio::time::interval(Duration::from_secs(10));
                loop {
                    interval.tick().await;
                    t.flush(&client).await;
                }
            });
        }

        let _ = GLOBAL.set(telemetry.clone());
        telemetry
    }

    pub fn global() -> Option<Arc<Self>> {
        GLOBAL.get().cloned()
    }

    pub fn record_http_request(
        &self,
        method: &str,
        route: &str,
        status: u16,
        duration_secs: f64,
        error_code: Option<&str>,
    ) {
        let duration_ms = (duration_secs * 1000.0 * 100.0).round() / 100.0;
        let is_health = route.starts_with("/v1/health") || route.starts_with("/health");
        if !is_health || status >= 400 {
            if status >= 500 {
                tracing::error!(
                    http.request.method = method,
                    http.route = route,
                    http.response.status_code = status,
                    duration_ms = duration_ms,
                    error.code = error_code.unwrap_or("unclassified"),
                    "http.request_completed"
                );
            } else if status >= 400 {
                tracing::warn!(
                    http.request.method = method,
                    http.route = route,
                    http.response.status_code = status,
                    duration_ms = duration_ms,
                    error.code = error_code.unwrap_or("unclassified"),
                    "http.request_completed"
                );
            } else {
                tracing::info!(
                    http.request.method = method,
                    http.route = route,
                    http.response.status_code = status,
                    duration_ms = duration_ms,
                    "http.request_completed"
                );
            }
        }

        let Some(cfg) = &self.cfg else {
            return;
        };

        let status_code = status.to_string();
        let status_class = format!("{}xx", status / 100);
        let key = HttpMetricKey {
            method: method.to_string(),
            route: route.to_string(),
            status_code: status_code.clone(),
            status_class: status_class.clone(),
        };

        let mut buf = self.buf.lock().unwrap_or_else(|e| e.into_inner());
        *buf.http_requests.entry(key.clone()).or_insert(0) += 1;
        buf.http_durations
            .entry(key)
            .or_insert_with(HistogramAcc::new)
            .record(duration_secs);
        if status >= 400 {
            let err_key = HttpErrorKey {
                method: method.to_string(),
                route: route.to_string(),
                status_code,
                status_class,
                error_code: error_code.unwrap_or("unclassified").to_string(),
            };
            *buf.http_errors.entry(err_key).or_insert(0) += 1;
        }
        buf.metrics_dirty = true;

        if (!is_health || status >= 400) && buf.logs.len() < 500 {
            let (sev_num, sev_text) = if status >= 500 {
                (17, "ERROR")
            } else if status >= 400 {
                (13, "WARN")
            } else {
                (9, "INFO")
            };
            let mut attrs = vec![
                kv_str("http.request.method", method),
                kv_str("http.route", route),
                kv_int("http.response.status_code", status as i64),
                kv_double("duration_ms", duration_ms),
                kv_str("build.commit", &cfg.build_commit),
                kv_str("event.domain", "http"),
            ];
            if let Some(code) = error_code {
                attrs.push(kv_str("error.code", code));
            }
            buf.logs.push(json!({
                "timeUnixNano": now_unix_nano().to_string(),
                "severityNumber": sev_num,
                "severityText": sev_text,
                "body": { "stringValue": "http.request_completed" },
                "attributes": attrs,
            }));
        }
    }

    pub fn record_background_job_success(&self, job: &str) {
        if self.cfg.is_none() {
            return;
        }
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let mut buf = self.buf.lock().unwrap_or_else(|e| e.into_inner());
        buf.background_job_last_success
            .insert(job.to_string(), now_secs);
    }

    pub fn record_tracing_log(
        &self,
        sev_num: i32,
        sev_text: &str,
        target: &str,
        body: &str,
        fields: &[(String, String)],
    ) {
        let Some(cfg) = &self.cfg else {
            return;
        };
        let mut buf = self.buf.lock().unwrap_or_else(|e| e.into_inner());
        if buf.logs.len() >= 500 {
            return;
        }
        let mut attrs = Vec::with_capacity(fields.len() + 2);
        attrs.push(kv_str("code.namespace", target));
        attrs.push(kv_str("build.commit", &cfg.build_commit));
        for (k, v) in fields {
            attrs.push(kv_str(k, v));
        }
        buf.logs.push(json!({
            "timeUnixNano": now_unix_nano().to_string(),
            "severityNumber": sev_num,
            "severityText": sev_text,
            "body": { "stringValue": body },
            "attributes": attrs,
        }));
    }

    pub fn record_error_log(&self, target: &str, message: &str, detail: &str) {
        let Some(cfg) = &self.cfg else {
            return;
        };
        let mut buf = self.buf.lock().unwrap_or_else(|e| e.into_inner());
        if buf.logs.len() >= 500 {
            return;
        }
        buf.logs.push(json!({
            "timeUnixNano": now_unix_nano().to_string(),
            "severityNumber": 17,
            "severityText": "ERROR",
            "body": { "stringValue": message },
            "attributes": [
                kv_str("code.namespace", target),
                kv_str("error.message", detail),
                kv_str("build.commit", &cfg.build_commit),
            ],
        }));
    }

    async fn flush(&self, client: &reqwest::Client) {
        let Some(cfg) = &self.cfg else {
            return;
        };
        let (requests, errors, durations, job_successes, logs) = {
            let mut buf = self.buf.lock().unwrap_or_else(|e| e.into_inner());
            let (reqs, errs, durs) = if buf.metrics_dirty {
                buf.metrics_dirty = false;
                (
                    buf.http_requests.clone(),
                    buf.http_errors.clone(),
                    buf.http_durations.clone(),
                )
            } else {
                (HashMap::new(), HashMap::new(), HashMap::new())
            };
            (
                reqs,
                errs,
                durs,
                buf.background_job_last_success.clone(),
                std::mem::take(&mut buf.logs),
            )
        };

        let resource = json!({
            "attributes": [
                kv_str("service.name", &cfg.service_name),
                kv_str("service.namespace", "tulipfarm"),
                kv_str("service.version", &cfg.service_version),
                kv_str("service.instance.id", &cfg.instance_id),
                kv_str("deployment.environment", &cfg.environment),
            ]
        });

        let now_ns = now_unix_nano().to_string();
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let start_ns = self.process_start_unix_nano.to_string();

        if let Some(url) = &cfg.metrics_url
            && (!requests.is_empty()
                || !errors.is_empty()
                || !durations.is_empty()
                || !job_successes.is_empty())
        {
            let mut metrics = Vec::new();
            if !job_successes.is_empty() {
                let data_points: Vec<Value> = job_successes
                    .into_iter()
                    .map(|(job, last_ok)| {
                        json!({
                            "attributes": [
                                kv_str("background_job", &job),
                                kv_str("deployment.environment", &cfg.environment),
                                kv_str("service.name", &cfg.service_name),
                            ],
                            "timeUnixNano": now_ns,
                            "asDouble": now_secs.saturating_sub(last_ok) as f64,
                        })
                    })
                    .collect();
                metrics.push(json!({
                    "name": "cloud_background_job_success_age_seconds",
                    "unit": "s",
                    "gauge": {
                        "dataPoints": data_points,
                    }
                }));
            }
            if !requests.is_empty() {
                let data_points: Vec<Value> = requests
                    .into_iter()
                    .map(|(k, v)| {
                        json!({
                            "attributes": base_metric_attrs(cfg, &k.method, &k.route, &k.status_code, &k.status_class, None),
                            "startTimeUnixNano": start_ns,
                            "timeUnixNano": now_ns,
                            "asInt": v.to_string(),
                        })
                    })
                    .collect();
                metrics.push(json!({
                    "name": "cloud_http_requests",
                    "sum": {
                        "aggregationTemporality": 2,
                        "isMonotonic": true,
                        "dataPoints": data_points,
                    }
                }));
            }
            if !errors.is_empty() {
                let data_points: Vec<Value> = errors
                    .into_iter()
                    .map(|(k, v)| {
                        json!({
                            "attributes": base_metric_attrs(cfg, &k.method, &k.route, &k.status_code, &k.status_class, Some(&k.error_code)),
                            "startTimeUnixNano": start_ns,
                            "timeUnixNano": now_ns,
                            "asInt": v.to_string(),
                        })
                    })
                    .collect();
                metrics.push(json!({
                    "name": "cloud_http_errors",
                    "sum": {
                        "aggregationTemporality": 2,
                        "isMonotonic": true,
                        "dataPoints": data_points,
                    }
                }));
            }
            if !durations.is_empty() {
                let data_points: Vec<Value> = durations
                    .into_iter()
                    .map(|(k, h)| {
                        json!({
                            "attributes": base_metric_attrs(cfg, &k.method, &k.route, &k.status_code, &k.status_class, None),
                            "startTimeUnixNano": start_ns,
                            "timeUnixNano": now_ns,
                            "count": h.count.to_string(),
                            "sum": h.sum,
                            "explicitBounds": DURATION_BUCKETS,
                            "bucketCounts": h.buckets.iter().map(|c| c.to_string()).collect::<Vec<_>>(),
                        })
                    })
                    .collect();
                metrics.push(json!({
                    "name": "cloud_http_request_duration",
                    "unit": "s",
                    "histogram": {
                        "aggregationTemporality": 2,
                        "dataPoints": data_points,
                    }
                }));
            }

            let payload = json!({
                "resourceMetrics": [{
                    "resource": resource,
                    "scopeMetrics": [{
                        "scope": { "name": "tulipfarm" },
                        "metrics": metrics,
                    }]
                }]
            });
            match client
                .post(url)
                .header("Authorization", &cfg.authorization)
                .header("Content-Type", "application/json")
                .body(payload.to_string())
                .send()
                .await
            {
                Ok(resp) if !resp.status().is_success() => {
                    let status = resp.status();
                    let body = resp.text().await.unwrap_or_default();
                    tracing::warn!(status = %status, body = %body, "OTLP metrics export rejected");
                }
                Err(err) => {
                    tracing::warn!(error = %err, "failed to export OTLP metrics");
                }
                Ok(_) => {}
            }
        }

        if let Some(url) = &cfg.logs_url
            && !logs.is_empty()
        {
            let payload = json!({
                "resourceLogs": [{
                    "resource": resource,
                    "scopeLogs": [{
                        "scope": { "name": "tulipfarm" },
                        "logRecords": logs,
                    }]
                }]
            });
            match client
                .post(url)
                .header("Authorization", &cfg.authorization)
                .header("Content-Type", "application/json")
                .body(payload.to_string())
                .send()
                .await
            {
                Ok(resp) if !resp.status().is_success() => {
                    let status = resp.status();
                    let body = resp.text().await.unwrap_or_default();
                    tracing::warn!(status = %status, body = %body, "OTLP logs export rejected");
                }
                Err(err) => {
                    tracing::warn!(error = %err, "failed to export OTLP logs");
                }
                Ok(_) => {}
            }
        }
    }
}

fn kv_str(k: &str, v: &str) -> Value {
    json!({ "key": k, "value": { "stringValue": v } })
}

fn kv_int(k: &str, v: i64) -> Value {
    json!({ "key": k, "value": { "intValue": v.to_string() } })
}

fn kv_double(k: &str, v: f64) -> Value {
    json!({ "key": k, "value": { "doubleValue": v } })
}

fn base_metric_attrs(
    cfg: &OtlpConfig,
    method: &str,
    route: &str,
    status_code: &str,
    status_class: &str,
    error_code: Option<&str>,
) -> Vec<Value> {
    let mut attrs = vec![
        kv_str("application", "tulipfarm"),
        kv_str("environment", &cfg.environment),
        kv_str("service", &cfg.service_name),
        kv_str("service_version", &cfg.service_version),
        kv_str("method", method),
        kv_str("route", route),
        kv_str("status_code", status_code),
        kv_str("status_class", status_class),
    ];
    if let Some(code) = error_code {
        attrs.push(kv_str("error_code", code));
    }
    attrs
}
