use super::*;
use anyhow::{Result, ensure};
use axum::Router;
use axum::body::Bytes;
use axum::http::{HeaderMap, Uri};
use axum::routing::post;
use opentelemetry_proto::tonic::collector::{
    logs::v1::ExportLogsServiceRequest, metrics::v1::ExportMetricsServiceRequest,
    trace::v1::ExportTraceServiceRequest,
};
use opentelemetry_proto::tonic::common::v1::{AnyValue, KeyValue as Attribute, any_value::Value};
use opentelemetry_proto::tonic::metrics::v1::{metric::Data, number_data_point::Value as Number};
use prost::Message;
use std::sync::mpsc;
use tracing_subscriber::prelude::*;

static LOG_BRIDGE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct Collector {
    base: String,
    requests: mpsc::Receiver<(Uri, HeaderMap, Bytes)>,
}

impl Collector {
    async fn bind() -> Result<Self> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let base = format!("http://{}/otlp", listener.local_addr()?);
        let (tx, requests) = mpsc::channel();
        let app = Router::new().fallback(post(
            move |uri: Uri, headers: HeaderMap, body: Bytes| async move {
                let _ = tx.send((uri, headers, body));
                [("content-type", "application/x-protobuf")]
            },
        ));
        tokio::spawn(async move { axum::serve(listener, app).await });
        Ok(Self { base, requests })
    }

    fn start(&self, service: &str, settings: &[(&str, &str)]) -> Result<Arc<TelemetryReporter>> {
        let build = BuildInfo {
            service: service.into(),
            version: "2026.12.1.1".into(),
            commit: "abc1234".into(),
        };
        let env = [
            ("NODE_ENV", "production"),
            ("CLOUD_TELEMETRY_ENABLED", "true"),
            ("CLOUD_TELEMETRY_OTLP_ALLOW_HTTP", "true"),
            (
                "CLOUD_TELEMETRY_OTLP_AUTHORIZATION",
                "Basic dGVzdDp0b2tlbg==",
            ),
            ("CLOUD_TELEMETRY_ENVIRONMENT", "production"),
            ("CLOUD_TELEMETRY_SAMPLE_RATIO", "1"),
        ]
        .into_iter()
        .chain(settings.iter().copied())
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
        start_otlp_metrics(&build, &env).ok_or_else(|| anyhow::anyhow!("missing reporter"))
    }

    fn exports(&self) -> Result<HashMap<String, Bytes>> {
        let mut exports = HashMap::new();
        for (uri, headers, body) in self.requests.try_iter() {
            assert_eq!(headers["authorization"], "Basic dGVzdDp0b2tlbg==");
            assert_eq!(headers["content-type"], "application/x-protobuf");
            ensure!(
                exports.insert(uri.path().to_owned(), body).is_none(),
                "duplicate export to {uri}"
            );
        }
        Ok(exports)
    }
}

fn text(value: &Option<AnyValue>) -> Option<&str> {
    match value.as_ref()?.value.as_ref()? {
        Value::StringValue(s) => Some(s),
        _ => None,
    }
}

fn attribute(attrs: &[Attribute], key: &str, expected: &str) {
    assert_eq!(
        attrs
            .iter()
            .find(|a| a.key == key)
            .and_then(|a| text(&a.value)),
        Some(expected),
        "{key}"
    );
}

#[tokio::test]
async fn exports_otlp_heartbeat_and_http_counter() -> Result<()> {
    let collector = Collector::bind().await?;
    let reporter = collector.start(
        "gateway",
        &[
            ("CLOUD_TELEMETRY_OTLP_ENDPOINT", &collector.base),
            ("CLOUD_TELEMETRY_LOGS_ENABLED", "false"),
            ("CLOUD_TELEMETRY_TRACES_ENABLED", "false"),
        ],
    )?;
    assert!(reporter.tracer.is_none());
    reporter.record_http_request("GET", "public-app", 502);
    reporter.record_http_request("GET", "public-app", 502);
    reporter.record_operation_duration("workspace.storage.initialize", "ok", 1250.5);
    reporter.record_operation_duration("workspace.storage.initialize", "ok", 2500.0);
    reporter.flush().await;

    let exports = collector.exports()?;
    assert_eq!(exports.len(), 1);
    let export = ExportMetricsServiceRequest::decode(&exports["/otlp/v1/metrics"][..])?;
    let resource = &export.resource_metrics[0];
    let attrs = &resource
        .resource
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("missing resource"))?
        .attributes;
    attribute(attrs, "service.name", "tulipfarm-gateway");
    attribute(attrs, "deployment.environment", "production");
    let metrics: HashMap<_, _> = resource
        .scope_metrics
        .iter()
        .flat_map(|s| &s.metrics)
        .map(|m| (m.name.as_str(), m.data.as_ref()))
        .collect();
    assert!(
        matches!(metrics["cloud_process_heartbeat"], Some(Data::Gauge(g)) if !g.data_points.is_empty())
    );
    let Some(Data::Sum(http)) = metrics["cloud_http_requests"] else {
        anyhow::bail!("missing request counter");
    };
    let point = &http.data_points[0];
    attribute(&point.attributes, "status_class", "5xx");
    assert_eq!(point.value, Some(Number::AsInt(2)));
    for (name, expected) in [
        ("cloud_operation_runs", Number::AsInt(2)),
        ("cloud_operation_duration_ms_sum", Number::AsDouble(3750.5)),
        ("cloud_operation_duration_ms_last", Number::AsDouble(2500.0)),
        ("cloud_operation_duration_ms_max", Number::AsDouble(2500.0)),
    ] {
        let point = match metrics[name] {
            Some(Data::Sum(s)) => &s.data_points[0],
            Some(Data::Gauge(g)) => &g.data_points[0],
            _ => anyhow::bail!("missing {name}"),
        };
        attribute(
            &point.attributes,
            "operation",
            "workspace.storage.initialize",
        );
        assert_eq!(point.value, Some(expected));
    }
    Ok(())
}

#[tokio::test]
async fn exports_otlp_warn_and_error_logs_and_skips_info_and_self_events() -> Result<()> {
    let _guard = LOG_BRIDGE.lock().await;
    let collector = Collector::bind().await?;
    let reporter = collector.start(
        "storage-maintenance",
        &[(
            "CLOUD_TELEMETRY_OTLP_LOGS_ENDPOINT",
            &format!("{}/v1/logs", collector.base),
        )],
    )?;
    assert!(reporter.metrics.is_none() && reporter.tracer.is_none());
    let subscriber = tracing_subscriber::registry().with(logging::OtlpLogLayer);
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
    reporter.flush().await;
    let exports = collector.exports()?;
    assert_eq!(exports.len(), 1);
    let export = ExportLogsServiceRequest::decode(&exports["/otlp/v1/logs"][..])?;
    let resource = &export.resource_logs[0];
    attribute(
        &resource
            .resource
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("missing resource"))?
            .attributes,
        "service.name",
        "tulipfarm-storage-maintenance",
    );
    let records: Vec<_> = resource
        .scope_logs
        .iter()
        .flat_map(|s| &s.log_records)
        .collect();
    assert_eq!(records.len(), 2);
    assert_eq!(records[0].severity_number, 13);
    assert_eq!(records[0].severity_text, "WARN");
    assert_eq!(text(&records[0].body), Some("table-execution-blocked"));
    attribute(&records[0].attributes, "error_code", "access-denied");
    assert_eq!(records[1].severity_number, 17);
    assert_eq!(records[1].severity_text, "ERROR");
    assert_eq!(text(&records[1].body), Some("table-execution-retry"));
    Ok(())
}

#[derive(Clone, Default)]
struct Output(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Output {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0
            .lock()
            .map_err(|_| std::io::Error::other("output poisoned"))?
            .write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn access(reporter: &TelemetryReporter) -> Result<String> {
    let output = Output::default();
    let writer = output.clone();
    let subscriber = tracing_subscriber::registry()
        .with(
            tracing_subscriber::fmt::layer()
                .json()
                .with_writer(move || writer.clone())
                .with_filter(logging::Stdout),
        )
        .with(logging::OtlpLogLayer);
    tracing::subscriber::with_default(subscriber, || {
        let _guard = reporter
            .http_span("GET", "/health", &http::HeaderMap::new())
            .map(|cx| cx.attach());
        tracing::info!(target: "http.access", event = "api.request", "access-record");
        tracing::info!(target: "http.access", event = "other", "ordinary-record");
    });
    let bytes = output
        .0
        .lock()
        .map_err(|_| anyhow::anyhow!("output poisoned"))?
        .clone();
    Ok(String::from_utf8(bytes)?)
}

#[tokio::test]
async fn access_is_exported_once_with_the_active_trace_and_span() -> Result<()> {
    let _guard = LOG_BRIDGE.lock().await;
    let collector = Collector::bind().await?;
    let reporter = collector.start(
        "api",
        &[
            ("CLOUD_TELEMETRY_OTLP_ENDPOINT", &collector.base),
            ("CLOUD_TELEMETRY_METRICS_ENABLED", "false"),
            ("CLOUD_TELEMETRY_TRACES_ENABLED", "true"),
            ("CLOUD_TELEMETRY_ACCESS_LOGS_ENABLED", "true"),
        ],
    )?;
    assert!(reporter.metrics.is_none());
    let stdout = access(&reporter)?;
    assert!(stdout.contains("ordinary-record"));
    assert!(!stdout.contains("access-record"));
    reporter.flush().await;
    let exports = collector.exports()?;
    assert_eq!(exports.len(), 2);
    let logs = ExportLogsServiceRequest::decode(&exports["/otlp/v1/logs"][..])?;
    let traces = ExportTraceServiceRequest::decode(&exports["/otlp/v1/traces"][..])?;
    let records: Vec<_> = logs
        .resource_logs
        .iter()
        .flat_map(|r| &r.scope_logs)
        .flat_map(|s| &s.log_records)
        .collect();
    assert_eq!(records.len(), 1);
    let record = records[0];
    attribute(&record.attributes, "event", "api.request");
    let span = &traces.resource_spans[0].scope_spans[0].spans[0];
    assert_eq!(span.name, "GET /health");
    assert_eq!(span.trace_id.len(), 16);
    assert_eq!(span.span_id.len(), 8);
    assert_eq!(record.trace_id, span.trace_id);
    assert_eq!(record.span_id, span.span_id);
    Ok(())
}

#[tokio::test]
async fn traces_only_preserves_access_on_stdout() -> Result<()> {
    let _guard = LOG_BRIDGE.lock().await;
    let collector = Collector::bind().await?;
    let reporter = collector.start(
        "api",
        &[
            (
                "CLOUD_TELEMETRY_OTLP_TRACES_ENDPOINT",
                &format!("{}/custom", collector.base),
            ),
            ("CLOUD_TELEMETRY_OTLP_LOGS_ENDPOINT", &collector.base),
            ("CLOUD_TELEMETRY_LOGS_ENABLED", "false"),
        ],
    )?;
    assert!(reporter.metrics.is_none());
    reporter.record_http_request("GET", "/health", 200);
    let stdout = access(&reporter)?;
    assert_eq!(stdout.matches("access-record").count(), 1);
    reporter.flush().await;
    let exports = collector.exports()?;
    assert_eq!(exports.len(), 1);
    let traces = ExportTraceServiceRequest::decode(&exports["/otlp/custom"][..])?;
    assert_eq!(
        traces.resource_spans[0].scope_spans[0].spans[0].name,
        "GET /health"
    );
    Ok(())
}

#[tokio::test]
async fn no_reporter_without_an_enabled_endpoint() -> Result<()> {
    let collector = Collector::bind().await?;
    assert!(collector.start("api", &[]).is_err());
    assert!(
        collector
            .start(
                "api",
                &[
                    ("CLOUD_TELEMETRY_OTLP_ENDPOINT", &collector.base),
                    ("CLOUD_TELEMETRY_METRICS_ENABLED", "false"),
                    ("CLOUD_TELEMETRY_LOGS_ENABLED", "false"),
                    ("CLOUD_TELEMETRY_TRACES_ENABLED", "false"),
                ]
            )
            .is_err()
    );
    Ok(())
}
