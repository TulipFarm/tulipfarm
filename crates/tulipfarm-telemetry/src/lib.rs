#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tokio::sync::{Notify, watch};
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::EnvFilter;
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;
use tulipfarm_config::BuildInfo;
use url::Url;
use uuid::Uuid;

const SCOPE: &str = "tulipfarm";
const EXPORT_INTERVAL: Duration = Duration::from_secs(60);
const LOG_EXPORT_INTERVAL: Duration = Duration::from_secs(10);
const INITIAL_EXPORT_DELAY: Duration = Duration::from_secs(5);
const EXPORT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HTTP_BUCKETS: usize = 512;
const MAX_OPERATION_BUCKETS: usize = 128;
const MAX_BUFFERED_LOGS: usize = 512;
const LOG_FLUSH_BATCH_SIZE: usize = 32;

#[derive(Debug, Clone)]
enum LogAttrValue {
    String(String),
    Int(i64),
    Bool(bool),
    Double(f64),
}

impl LogAttrValue {
    fn to_otlp_value(&self) -> Value {
        match self {
            Self::String(s) => json!({ "stringValue": s }),
            Self::Int(i) => json!({ "intValue": i.to_string() }),
            Self::Bool(b) => json!({ "boolValue": b }),
            Self::Double(d) => json!({ "doubleValue": d }),
        }
    }
}

#[derive(Debug, Clone)]
pub struct LogRecord {
    time_unix_nano: String,
    severity_number: u8,
    severity_text: &'static str,
    body: String,
    attributes: Vec<(String, LogAttrValue)>,
}

#[derive(Default)]
struct LogSink {
    records: Mutex<Vec<LogRecord>>,
    notify: Notify,
}

impl LogSink {
    fn push(&self, record: LogRecord) {
        let should_notify = if let Ok(mut buf) = self.records.lock() {
            if buf.len() < MAX_BUFFERED_LOGS {
                buf.push(record);
                buf.len() >= LOG_FLUSH_BATCH_SIZE
            } else {
                false
            }
        } else {
            false
        };
        if should_notify {
            self.notify.notify_one();
        }
    }

    fn drain(&self) -> Vec<LogRecord> {
        self.records
            .lock()
            .map(|mut buf| std::mem::take(&mut *buf))
            .unwrap_or_default()
    }
}

static GLOBAL_LOG_SINK: OnceLock<Mutex<Option<Arc<LogSink>>>> = OnceLock::new();

fn global_log_sink_slot() -> &'static Mutex<Option<Arc<LogSink>>> {
    GLOBAL_LOG_SINK.get_or_init(|| Mutex::new(None))
}

fn attach_global_log_sink(sink: Arc<LogSink>) {
    if let Ok(mut slot) = global_log_sink_slot().lock() {
        *slot = Some(sink);
    }
}

struct FieldCollector {
    message: Option<String>,
    skip: bool,
    attributes: Vec<(String, LogAttrValue)>,
}

impl FieldCollector {
    fn new() -> Self {
        Self {
            message: None,
            skip: false,
            attributes: Vec::new(),
        }
    }
}

impl Visit for FieldCollector {
    fn record_str(&mut self, field: &Field, value: &str) {
        let name = field.name();
        if name == "message" {
            self.message = Some(value.to_owned());
            return;
        }
        if name == "event" && value == "telemetry_export" {
            self.skip = true;
        }
        self.attributes
            .push((name.to_owned(), LogAttrValue::String(value.to_owned())));
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.attributes
            .push((field.name().to_owned(), LogAttrValue::Int(value)));
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        if let Ok(signed) = i64::try_from(value) {
            self.attributes
                .push((field.name().to_owned(), LogAttrValue::Int(signed)));
        } else {
            self.attributes.push((
                field.name().to_owned(),
                LogAttrValue::String(value.to_string()),
            ));
        }
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.attributes
            .push((field.name().to_owned(), LogAttrValue::Bool(value)));
    }

    fn record_f64(&mut self, field: &Field, value: f64) {
        if value.is_finite() {
            self.attributes
                .push((field.name().to_owned(), LogAttrValue::Double(value)));
        }
    }

    fn record_error(&mut self, field: &Field, value: &(dyn std::error::Error + 'static)) {
        self.attributes.push((
            field.name().to_owned(),
            LogAttrValue::String(value.to_string()),
        ));
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        let name = field.name();
        let formatted = format!("{value:?}");
        if name == "message" {
            self.message = Some(formatted);
            return;
        }
        if name == "event" && formatted == "\"telemetry_export\"" {
            self.skip = true;
        }
        self.attributes
            .push((name.to_owned(), LogAttrValue::String(formatted)));
    }
}

struct OtlpLogLayer {
    sink: Option<Arc<LogSink>>,
}

impl OtlpLogLayer {
    fn global() -> Self {
        Self { sink: None }
    }

    #[cfg(test)]
    fn with_sink(sink: Arc<LogSink>) -> Self {
        Self { sink: Some(sink) }
    }

    fn target_sink(&self) -> Option<Arc<LogSink>> {
        if let Some(sink) = &self.sink {
            return Some(sink.clone());
        }
        global_log_sink_slot()
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
    }
}

impl<S: Subscriber> Layer<S> for OtlpLogLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let level = *event.metadata().level();
        let (severity_number, severity_text) = match level {
            Level::ERROR => (17, "ERROR"),
            Level::WARN => (13, "WARN"),
            _ => return,
        };
        let Some(sink) = self.target_sink() else {
            return;
        };

        let mut collector = FieldCollector::new();
        event.record(&mut collector);
        if collector.skip {
            return;
        }

        let target = event.metadata().target();
        collector
            .attributes
            .push(("target".to_owned(), LogAttrValue::String(target.to_owned())));
        let body = collector.message.unwrap_or_else(|| target.to_owned());
        let time_unix_nano = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
            .to_string();

        sink.push(LogRecord {
            time_unix_nano,
            severity_number,
            severity_text,
            body,
            attributes: collector.attributes,
        });
    }
}

pub fn init_telemetry(build_info: &BuildInfo) {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::registry()
        .with(filter)
        .with(
            tracing_subscriber::fmt::layer()
                .json()
                .with_current_span(true),
        )
        .with(OtlpLogLayer::global())
        .try_init();
    tracing::info!(
        service = %build_info.service,
        version = %build_info.version,
        commit = %build_info.commit,
        event = "telemetry_initialized"
    );
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct HttpKey {
    method: String,
    route: &'static str,
    status_code: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct OperationKey {
    operation: &'static str,
    outcome: &'static str,
}

#[derive(Debug, Clone, Copy)]
struct OperationStats {
    count: u64,
    duration_ms_sum: f64,
    duration_ms_last: f64,
    duration_ms_max: f64,
}

#[derive(Debug, Clone)]
struct OtlpMetricsConfig {
    endpoint: String,
    logs_endpoint: Option<String>,
    authorization: Option<String>,
    service_name: String,
    service_version: String,
    service_instance_id: String,
    environment: String,
}

pub struct TelemetryReporter {
    config: OtlpMetricsConfig,
    client: reqwest::Client,
    start_time_unix_nano: u128,
    http_requests: Mutex<HashMap<HttpKey, u64>>,
    operations: Mutex<HashMap<OperationKey, OperationStats>>,
    log_sink: Option<Arc<LogSink>>,
    shutdown_tx: watch::Sender<bool>,
}

impl TelemetryReporter {
    pub fn record_operation_duration(
        &self,
        operation: &'static str,
        outcome: &'static str,
        duration_ms: f64,
    ) {
        let clamped = if duration_ms.is_finite() && duration_ms >= 0.0 {
            duration_ms
        } else {
            0.0
        };
        let key = OperationKey { operation, outcome };
        if let Ok(mut map) = self.operations.lock() {
            if let Some(stats) = map.get_mut(&key) {
                stats.count = stats.count.saturating_add(1);
                stats.duration_ms_sum += clamped;
                stats.duration_ms_last = clamped;
                if clamped > stats.duration_ms_max {
                    stats.duration_ms_max = clamped;
                }
            } else if map.len() < MAX_OPERATION_BUCKETS {
                map.insert(
                    key,
                    OperationStats {
                        count: 1,
                        duration_ms_sum: clamped,
                        duration_ms_last: clamped,
                        duration_ms_max: clamped,
                    },
                );
            }
        }
    }
    pub fn record_http_request(&self, method: &str, route: &'static str, status_code: u16) {
        let normalized_method = match method {
            "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" => method,
            _ => "OTHER",
        };
        let key = HttpKey {
            method: normalized_method.to_owned(),
            route,
            status_code,
        };
        if let Ok(mut map) = self.http_requests.lock() {
            if let Some(count) = map.get_mut(&key) {
                *count = count.saturating_add(1);
            } else if map.len() < MAX_HTTP_BUCKETS {
                map.insert(key, 1);
            }
        }
    }

    pub async fn export_once(&self) -> Result<(), String> {
        let payload = self.build_otlp_payload();
        let mut req = self
            .client
            .post(&self.config.endpoint)
            .header("content-type", "application/json")
            .json(&payload);
        if let Some(auth) = &self.config.authorization {
            req = req.header("authorization", auth);
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status().as_u16()));
        }
        Ok(())
    }

    pub async fn export_logs_once(&self) -> Result<(), String> {
        let Some(endpoint) = &self.config.logs_endpoint else {
            return Ok(());
        };
        let Some(sink) = &self.log_sink else {
            return Ok(());
        };
        let records = sink.drain();
        if records.is_empty() {
            return Ok(());
        }
        let payload = self.build_otlp_logs_payload(records);
        let mut req = self
            .client
            .post(endpoint)
            .header("content-type", "application/json")
            .json(&payload);
        if let Some(auth) = &self.config.authorization {
            req = req.header("authorization", auth);
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status().as_u16()));
        }
        Ok(())
    }

    pub async fn flush(&self) {
        let _ = self.shutdown_tx.send(true);
        if let Err(err) = self.export_once().await {
            tracing::warn!(
                event = "telemetry_export",
                signal = "metrics",
                error = %err,
                "Failed to flush OTLP metrics"
            );
        }
        if let Err(err) = self.export_logs_once().await {
            tracing::warn!(
                event = "telemetry_export",
                signal = "logs",
                error = %err,
                "Failed to flush OTLP logs"
            );
        }
    }

    fn build_otlp_logs_payload(&self, records: Vec<LogRecord>) -> Value {
        let log_records: Vec<Value> = records
            .into_iter()
            .map(|rec| {
                let attrs: Vec<Value> = rec
                    .attributes
                    .into_iter()
                    .map(|(k, v)| json!({ "key": k, "value": v.to_otlp_value() }))
                    .collect();
                json!({
                    "timeUnixNano": rec.time_unix_nano,
                    "observedTimeUnixNano": rec.time_unix_nano,
                    "severityNumber": rec.severity_number,
                    "severityText": rec.severity_text,
                    "body": { "stringValue": rec.body },
                    "attributes": attrs,
                })
            })
            .collect();

        json!({
            "resourceLogs": [{
                "resource": {
                    "attributes": [
                        kv("service.name", &self.config.service_name),
                        kv("service.namespace", SCOPE),
                        kv("service.version", &self.config.service_version),
                        kv("service.instance.id", &self.config.service_instance_id),
                        kv("deployment.environment", &self.config.environment),
                    ]
                },
                "scopeLogs": [{
                    "scope": { "name": SCOPE },
                    "logRecords": log_records,
                }]
            }]
        })
    }

    fn build_otlp_payload(&self) -> Value {
        let now_dur = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let now_secs = now_dur.as_secs_f64();
        let now_nanos = now_dur.as_nanos().to_string();
        let start_nanos = self.start_time_unix_nano.to_string();
        let rss_bytes = process_rss_bytes();

        let base_attrs = vec![
            kv("application", SCOPE),
            kv("environment", &self.config.environment),
            kv("service", &self.config.service_name),
            kv("service_version", &self.config.service_version),
        ];

        let mut metrics = vec![
            json!({
                "name": "cloud_process_heartbeat",
                "unit": "s",
                "gauge": {
                    "dataPoints": [{
                        "attributes": base_attrs,
                        "timeUnixNano": now_nanos,
                        "asDouble": now_secs,
                    }]
                }
            }),
            json!({
                "name": "cloud_process_memory",
                "unit": "By",
                "gauge": {
                    "dataPoints": [{
                        "attributes": base_attrs,
                        "timeUnixNano": now_nanos,
                        "asInt": rss_bytes.to_string(),
                    }]
                }
            }),
        ];

        let snapshot: Vec<(HttpKey, u64)> = self
            .http_requests
            .lock()
            .map(|map| map.iter().map(|(k, v)| (k.clone(), *v)).collect())
            .unwrap_or_default();

        if !snapshot.is_empty() {
            let data_points: Vec<Value> = snapshot
                .into_iter()
                .map(|(key, count)| {
                    let status_class = format!("{}xx", key.status_code / 100);
                    let mut attrs = base_attrs.clone();
                    attrs.push(kv("method", &key.method));
                    attrs.push(kv("route", key.route));
                    attrs.push(kv("status_code", &key.status_code.to_string()));
                    attrs.push(kv("status_class", &status_class));
                    json!({
                        "attributes": attrs,
                        "startTimeUnixNano": start_nanos,
                        "timeUnixNano": now_nanos,
                        "asInt": count.to_string(),
                    })
                })
                .collect();
            metrics.push(json!({
                "name": "cloud_http_requests",
                "sum": {
                    "dataPoints": data_points,
                    "aggregationTemporality": 2,
                    "isMonotonic": true,
                }
            }));
        }

        let op_snapshot: Vec<(OperationKey, OperationStats)> = self
            .operations
            .lock()
            .map(|map| map.iter().map(|(k, v)| (k.clone(), *v)).collect())
            .unwrap_or_default();

        if !op_snapshot.is_empty() {
            let mut run_points = Vec::with_capacity(op_snapshot.len());
            let mut sum_points = Vec::with_capacity(op_snapshot.len());
            let mut last_points = Vec::with_capacity(op_snapshot.len());
            let mut max_points = Vec::with_capacity(op_snapshot.len());
            for (key, stats) in op_snapshot {
                let mut attrs = base_attrs.clone();
                attrs.push(kv("operation", key.operation));
                attrs.push(kv("outcome", key.outcome));
                run_points.push(json!({
                    "attributes": attrs,
                    "startTimeUnixNano": start_nanos,
                    "timeUnixNano": now_nanos,
                    "asInt": stats.count.to_string(),
                }));
                sum_points.push(json!({
                    "attributes": attrs,
                    "startTimeUnixNano": start_nanos,
                    "timeUnixNano": now_nanos,
                    "asDouble": stats.duration_ms_sum,
                }));
                last_points.push(json!({
                    "attributes": attrs,
                    "timeUnixNano": now_nanos,
                    "asDouble": stats.duration_ms_last,
                }));
                max_points.push(json!({
                    "attributes": attrs,
                    "timeUnixNano": now_nanos,
                    "asDouble": stats.duration_ms_max,
                }));
            }
            metrics.push(json!({
                "name": "cloud_operation_runs",
                "sum": {
                    "dataPoints": run_points,
                    "aggregationTemporality": 2,
                    "isMonotonic": true,
                }
            }));
            metrics.push(json!({
                "name": "cloud_operation_duration_ms_sum",
                "unit": "ms",
                "sum": {
                    "dataPoints": sum_points,
                    "aggregationTemporality": 2,
                    "isMonotonic": true,
                }
            }));
            metrics.push(json!({
                "name": "cloud_operation_duration_ms_last",
                "unit": "ms",
                "gauge": { "dataPoints": last_points }
            }));
            metrics.push(json!({
                "name": "cloud_operation_duration_ms_max",
                "unit": "ms",
                "gauge": { "dataPoints": max_points }
            }));
        }

        json!({
            "resourceMetrics": [{
                "resource": {
                    "attributes": [
                        kv("service.name", &self.config.service_name),
                        kv("service.namespace", SCOPE),
                        kv("service.version", &self.config.service_version),
                        kv("service.instance.id", &self.config.service_instance_id),
                        kv("deployment.environment", &self.config.environment),
                    ]
                },
                "scopeMetrics": [{
                    "scope": { "name": SCOPE },
                    "metrics": metrics,
                }]
            }]
        })
    }
}

fn kv(key: &str, value: &str) -> Value {
    json!({
        "key": key,
        "value": { "stringValue": value }
    })
}

fn process_rss_bytes() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmRSS:")
                    && let Some(kb) = rest.split_whitespace().next()
                    && let Ok(val) = kb.parse::<u64>()
                {
                    return val.saturating_mul(1024);
                }
            }
        }
    }
    0
}

fn non_empty<'a>(env: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    env.get(key).map(|v| v.trim()).filter(|v| !v.is_empty())
}

fn parse_metrics_config(
    build_info: &BuildInfo,
    env: &HashMap<String, String>,
) -> Option<OtlpMetricsConfig> {
    if non_empty(env, "NODE_ENV") != Some("production") {
        return None;
    }
    if non_empty(env, "CLOUD_TELEMETRY_ENABLED") != Some("true") {
        return None;
    }
    if non_empty(env, "CLOUD_TELEMETRY_METRICS_ENABLED") == Some("false") {
        return None;
    }
    let allow_http = non_empty(env, "CLOUD_TELEMETRY_OTLP_ALLOW_HTTP") == Some("true");
    let raw_endpoint = if let Some(own) = non_empty(env, "CLOUD_TELEMETRY_OTLP_METRICS_ENDPOINT") {
        own.to_owned()
    } else if let Some(base) = non_empty(env, "CLOUD_TELEMETRY_OTLP_ENDPOINT") {
        format!("{}/v1/metrics", base.trim_end_matches('/'))
    } else {
        tracing::warn!(
            event = "telemetry_export",
            signal = "metrics",
            "CLOUD_TELEMETRY_OTLP_ENDPOINT is missing; skipping OTLP metrics"
        );
        return None;
    };

    let parsed = match Url::parse(&raw_endpoint) {
        Ok(url) => url,
        Err(err) => {
            tracing::warn!(
                event = "telemetry_export",
                signal = "metrics",
                error = %err,
                "Invalid OTLP metrics endpoint; skipping OTLP metrics"
            );
            return None;
        }
    };
    let valid_scheme = parsed.scheme() == "https" || (allow_http && parsed.scheme() == "http");
    if !valid_scheme {
        tracing::warn!(
            event = "telemetry_export",
            signal = "metrics",
            scheme = parsed.scheme(),
            "Disallowed OTLP metrics scheme; skipping OTLP metrics"
        );
        return None;
    }

    let logs_endpoint = if non_empty(env, "CLOUD_TELEMETRY_LOGS_ENABLED") == Some("false") {
        None
    } else {
        let raw_logs = if let Some(own) = non_empty(env, "CLOUD_TELEMETRY_OTLP_LOGS_ENDPOINT") {
            Some(own.to_owned())
        } else {
            non_empty(env, "CLOUD_TELEMETRY_OTLP_ENDPOINT")
                .map(|base| format!("{}/v1/logs", base.trim_end_matches('/')))
        };
        raw_logs.and_then(|url_str| match Url::parse(&url_str) {
            Ok(url) if url.scheme() == "https" || (allow_http && url.scheme() == "http") => {
                Some(url_str)
            }
            _ => {
                tracing::warn!(
                    event = "telemetry_export",
                    signal = "logs",
                    "Invalid or disallowed OTLP logs endpoint; skipping OTLP logs"
                );
                None
            }
        })
    };

    let service_name = if build_info.service.starts_with("tulipfarm-") {
        build_info.service.clone()
    } else {
        format!("tulipfarm-{}", build_info.service)
    };
    let environment = non_empty(env, "CLOUD_TELEMETRY_ENVIRONMENT")
        .unwrap_or("production")
        .to_owned();

    Some(OtlpMetricsConfig {
        endpoint: raw_endpoint,
        logs_endpoint,
        authorization: non_empty(env, "CLOUD_TELEMETRY_OTLP_AUTHORIZATION").map(ToOwned::to_owned),
        service_name,
        service_version: build_info.version.clone(),
        service_instance_id: Uuid::new_v4().to_string(),
        environment,
    })
}

pub fn start_otlp_metrics(
    build_info: &BuildInfo,
    env: &HashMap<String, String>,
) -> Option<Arc<TelemetryReporter>> {
    let config = parse_metrics_config(build_info, env)?;
    let client = match reqwest::Client::builder().timeout(EXPORT_TIMEOUT).build() {
        Ok(client) => client,
        Err(err) => {
            tracing::warn!(
                event = "telemetry_export",
                signal = "metrics",
                error = %err,
                "Failed to build OTLP HTTP client"
            );
            return None;
        }
    };
    let start_time_unix_nano = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let log_sink = config.logs_endpoint.as_ref().map(|_| {
        let sink = Arc::new(LogSink::default());
        attach_global_log_sink(sink.clone());
        sink
    });
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let mut logs_shutdown_rx = shutdown_tx.subscribe();
    let reporter = Arc::new(TelemetryReporter {
        config,
        client,
        start_time_unix_nano,
        http_requests: Mutex::new(HashMap::new()),
        operations: Mutex::new(HashMap::new()),
        log_sink: log_sink.clone(),
        shutdown_tx,
    });

    let bg = reporter.clone();
    tokio::spawn(async move {
        let mut delay = tokio::time::interval_at(
            tokio::time::Instant::now() + INITIAL_EXPORT_DELAY,
            EXPORT_INTERVAL,
        );
        delay.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = delay.tick() => {
                    if let Err(err) = bg.export_once().await {
                        tracing::warn!(
                            event = "telemetry_export",
                            signal = "metrics",
                            error = %err,
                            "OTLP metrics export failed"
                        );
                    }
                }
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        break;
                    }
                }
            }
        }
    });

    if let Some(sink) = log_sink {
        let bg_logs = reporter.clone();
        tokio::spawn(async move {
            let mut delay = tokio::time::interval_at(
                tokio::time::Instant::now() + LOG_EXPORT_INTERVAL,
                LOG_EXPORT_INTERVAL,
            );
            delay.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = delay.tick() => {
                        if let Err(err) = bg_logs.export_logs_once().await {
                            tracing::warn!(
                                event = "telemetry_export",
                                signal = "logs",
                                error = %err,
                                "OTLP logs export failed"
                            );
                        }
                    }
                    _ = sink.notify.notified() => {
                        if let Err(err) = bg_logs.export_logs_once().await {
                            tracing::warn!(
                                event = "telemetry_export",
                                signal = "logs",
                                error = %err,
                                "OTLP logs export failed"
                            );
                        }
                    }
                    res = logs_shutdown_rx.changed() => {
                        if res.is_err() || *logs_shutdown_rx.borrow() {
                            break;
                        }
                    }
                }
            }
        });
    }

    Some(reporter)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn exports_otlp_heartbeat_and_http_counter() {
        let listener = TcpListener::bind("127.0.0.1:0").await.ok();
        let Some(listener) = listener else {
            return;
        };
        let addr = listener.local_addr().ok();
        let Some(addr) = addr else {
            return;
        };

        let server = tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return String::new();
            };
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                match tokio::time::timeout(Duration::from_secs(2), stream.read(&mut chunk)).await {
                    Ok(Ok(0)) | Err(_) => break,
                    Ok(Ok(n)) => {
                        buf.extend_from_slice(&chunk[..n]);
                        let s = String::from_utf8_lossy(&buf);
                        if let Some(idx) = s.find("\r\n\r\n") {
                            let headers = &s[..idx];
                            let body_len = headers
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    if k.eq_ignore_ascii_case("content-length") {
                                        v.trim().parse::<usize>().ok()
                                    } else {
                                        None
                                    }
                                })
                                .unwrap_or(0);
                            if buf.len() >= idx + 4 + body_len {
                                break;
                            }
                        }
                    }
                    Ok(Err(_)) => break,
                }
            }
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await;
            String::from_utf8_lossy(&buf).into_owned()
        });

        let build = BuildInfo {
            service: "gateway".to_owned(),
            version: "2026.12.1.1".to_owned(),
            commit: "abc1234".to_owned(),
        };
        let mut env = HashMap::new();
        env.insert("NODE_ENV".to_owned(), "production".to_owned());
        env.insert("CLOUD_TELEMETRY_ENABLED".to_owned(), "true".to_owned());
        env.insert(
            "CLOUD_TELEMETRY_OTLP_ALLOW_HTTP".to_owned(),
            "true".to_owned(),
        );
        env.insert(
            "CLOUD_TELEMETRY_OTLP_ENDPOINT".to_owned(),
            format!("http://{addr}/otlp"),
        );
        env.insert(
            "CLOUD_TELEMETRY_OTLP_AUTHORIZATION".to_owned(),
            "Basic dGVzdDp0b2tlbg==".to_owned(),
        );
        env.insert(
            "CLOUD_TELEMETRY_ENVIRONMENT".to_owned(),
            "production".to_owned(),
        );

        let reporter = start_otlp_metrics(&build, &env);
        assert!(reporter.is_some());
        if let Some(reporter) = reporter {
            reporter.record_http_request("GET", "public-app", 502);
            reporter.record_http_request("GET", "public-app", 502);
            reporter.record_operation_duration("workspace.storage.initialize", "ok", 1250.5);
            reporter.record_operation_duration("workspace.storage.initialize", "ok", 2500.0);
            let res = reporter.export_once().await;
            assert!(res.is_ok());
            let _ = reporter.shutdown_tx.send(true);
        }

        let raw = server.await.unwrap_or_default();
        assert!(raw.starts_with("POST /otlp/v1/metrics HTTP/1.1"));
        assert!(
            raw.to_ascii_lowercase().contains(
                "authorization: basic dGVzdDp0b2tlbg=="
                    .to_ascii_lowercase()
                    .as_str()
            )
        );
        let body_start = raw.find("\r\n\r\n").map(|i| i + 4).unwrap_or(0);
        let parsed: Value = serde_json::from_str(&raw[body_start..]).unwrap_or(Value::Null);
        let resource_attrs = &parsed["resourceMetrics"][0]["resource"]["attributes"];
        assert!(resource_attrs.to_string().contains("tulipfarm-gateway"));
        assert!(
            resource_attrs
                .to_string()
                .contains("deployment.environment")
        );
        let metrics = &parsed["resourceMetrics"][0]["scopeMetrics"][0]["metrics"];
        assert!(metrics.to_string().contains("cloud_process_heartbeat"));
        assert!(metrics.to_string().contains("cloud_http_requests"));
        assert!(metrics.to_string().contains("cloud_operation_runs"));
        assert!(
            metrics
                .to_string()
                .contains("cloud_operation_duration_ms_sum")
        );
        assert!(
            metrics
                .to_string()
                .contains("cloud_operation_duration_ms_last")
        );
        assert!(
            metrics
                .to_string()
                .contains("cloud_operation_duration_ms_max")
        );
        assert!(metrics.to_string().contains("workspace.storage.initialize"));
        assert!(metrics.to_string().contains("5xx"));
        assert!(metrics.to_string().contains("\"asInt\":\"2\""));
    }

    #[tokio::test]
    async fn exports_otlp_warn_and_error_logs_and_skips_info_and_self_events() {
        let listener = TcpListener::bind("127.0.0.1:0").await.ok();
        let Some(listener) = listener else {
            return;
        };
        let addr = listener.local_addr().ok();
        let Some(addr) = addr else {
            return;
        };

        let server = tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return String::new();
            };
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                match tokio::time::timeout(Duration::from_secs(2), stream.read(&mut chunk)).await {
                    Ok(Ok(0)) | Err(_) => break,
                    Ok(Ok(n)) => {
                        buf.extend_from_slice(&chunk[..n]);
                        let s = String::from_utf8_lossy(&buf);
                        if let Some(idx) = s.find("\r\n\r\n") {
                            let headers = &s[..idx];
                            let body_len = headers
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    if k.eq_ignore_ascii_case("content-length") {
                                        v.trim().parse::<usize>().ok()
                                    } else {
                                        None
                                    }
                                })
                                .unwrap_or(0);
                            if buf.len() >= idx + 4 + body_len {
                                break;
                            }
                        }
                    }
                    Ok(Err(_)) => break,
                }
            }
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await;
            String::from_utf8_lossy(&buf).into_owned()
        });

        let build = BuildInfo {
            service: "storage-maintenance".to_owned(),
            version: "2026.12.1.1".to_owned(),
            commit: "abc1234".to_owned(),
        };
        let mut env = HashMap::new();
        env.insert("NODE_ENV".to_owned(), "production".to_owned());
        env.insert("CLOUD_TELEMETRY_ENABLED".to_owned(), "true".to_owned());
        env.insert(
            "CLOUD_TELEMETRY_OTLP_ALLOW_HTTP".to_owned(),
            "true".to_owned(),
        );
        env.insert(
            "CLOUD_TELEMETRY_OTLP_ENDPOINT".to_owned(),
            format!("http://{addr}/otlp"),
        );
        env.insert(
            "CLOUD_TELEMETRY_OTLP_AUTHORIZATION".to_owned(),
            "Basic dGVzdDp0b2tlbg==".to_owned(),
        );
        env.insert(
            "CLOUD_TELEMETRY_ENVIRONMENT".to_owned(),
            "production".to_owned(),
        );

        let reporter = start_otlp_metrics(&build, &env);
        assert!(reporter.is_some());
        if let Some(reporter) = reporter {
            let sink = reporter.log_sink.clone();
            assert!(sink.is_some());
            if let Some(sink) = sink {
                let subscriber = tracing_subscriber::registry().with(OtlpLogLayer::with_sink(sink));
                tracing::subscriber::with_default(subscriber, || {
                    tracing::info!(operation = "table.proposal.advance", "ignored-info");
                    tracing::warn!(
                        event = "telemetry_export",
                        signal = "logs",
                        "ignored-self-event"
                    );
                    tracing::warn!(
                        operation = "table.proposal.advance",
                        error_code = "access-denied",
                        workspace_id = "ws-1",
                        proposal_id = "prop-1",
                        "table-execution-blocked"
                    );
                    tracing::error!(
                        operation = "table.proposal.advance",
                        workspace_id = "ws-1",
                        proposal_id = "prop-1",
                        "table-execution-retry"
                    );
                });
            }
            let res = reporter.export_logs_once().await;
            assert!(res.is_ok());
            let _ = reporter.shutdown_tx.send(true);
        }

        let raw = server.await.unwrap_or_default();
        assert!(raw.starts_with("POST /otlp/v1/logs HTTP/1.1"));
        let body_start = raw.find("\r\n\r\n").map(|i| i + 4).unwrap_or(0);
        let parsed: Value = serde_json::from_str(&raw[body_start..]).unwrap_or(Value::Null);
        let resource_attrs = &parsed["resourceLogs"][0]["resource"]["attributes"];
        assert!(
            resource_attrs
                .to_string()
                .contains("tulipfarm-storage-maintenance")
        );
        let records = parsed["resourceLogs"][0]["scopeLogs"][0]["logRecords"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0]["severityNumber"], 13);
        assert_eq!(records[0]["severityText"], "WARN");
        assert_eq!(records[0]["body"]["stringValue"], "table-execution-blocked");
        assert!(
            records[0]["attributes"]
                .to_string()
                .contains("access-denied")
        );
        assert_eq!(records[1]["severityNumber"], 17);
        assert_eq!(records[1]["severityText"], "ERROR");
        assert_eq!(records[1]["body"]["stringValue"], "table-execution-retry");
    }
}
