use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use opentelemetry::KeyValue;
use opentelemetry::metrics::MeterProvider;
use opentelemetry::trace::TracerProvider;
use opentelemetry_otlp::{
    LogExporter, MetricExporter, Protocol, SpanExporter, WithExportConfig, WithHttpConfig,
};
use opentelemetry_sdk::{Resource, logs, metrics, trace};
use percent_encoding::percent_decode_str;
use reqwest_otlp::blocking::Client;
use reqwest_otlp::header::{AUTHORIZATION, HeaderMap, HeaderName, HeaderValue};
use tulipfarm_config::BuildInfo;
use url::Url;
use uuid::Uuid;

use crate::{SCOPE, TelemetryReporter, logging, metrics::Instruments};

const QUEUE_SIZE: usize = 65_536;
const BATCH_SIZE: usize = 2_048;
const BATCH_DELAY: Duration = Duration::from_millis(200);
const EXPORT_TIMEOUT: Duration = Duration::from_secs(10);
const METRIC_INTERVAL: Duration = Duration::from_secs(60);

pub(super) struct Config {
    metrics: Option<String>,
    logs: Option<String>,
    traces: Option<String>,
    headers: HeaderMap,
    ratio: f64,
    access_logs: bool,
    resource: Resource,
    labels: Vec<KeyValue>,
}

fn headers(raw: Option<&str>, authorization: Option<&str>) -> Option<HeaderMap> {
    let mut result = HeaderMap::new();
    for pair in raw.into_iter().flat_map(|s| s.split(',')) {
        let (key, value) = pair.split_once('=')?;
        let key = HeaderName::from_bytes(key.trim().as_bytes()).ok()?;
        let decoded = percent_decode_str(value.trim()).collect::<Vec<_>>();
        let mut value = HeaderValue::from_bytes(&decoded).ok()?;
        value.set_sensitive(true);
        result.insert(key, value);
    }
    if let Some(auth) = authorization {
        let mut value = HeaderValue::from_str(auth).ok()?;
        value.set_sensitive(true);
        result.insert(AUTHORIZATION, value);
    }
    Some(result)
}

impl Config {
    pub(super) fn parse(build: &BuildInfo, env: &HashMap<String, String>) -> Option<Self> {
        let get = |key: &str| env.get(key).map(|s| s.trim()).filter(|s| !s.is_empty());
        if get("NODE_ENV") != Some("production") || get("CLOUD_TELEMETRY_ENABLED") != Some("true") {
            return None;
        }
        let base = get("CLOUD_TELEMETRY_OTLP_ENDPOINT");
        let allow_http = get("CLOUD_TELEMETRY_OTLP_ALLOW_HTTP") == Some("true");
        let endpoint = |signal: &str| {
            let key = signal.to_ascii_uppercase();
            if get(&format!("CLOUD_TELEMETRY_{key}_ENABLED")) == Some("false") {
                return None;
            }
            let raw = get(&format!("CLOUD_TELEMETRY_OTLP_{key}_ENDPOINT"))
                .map(str::to_owned)
                .or_else(|| base.map(|b| format!("{}/v1/{signal}", b.trim_end_matches('/'))))?;
            let url = Url::parse(&raw).ok().filter(|url| {
                (url.scheme() == "https" || (allow_http && url.scheme() == "http"))
                    && url.has_host()
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.query().is_none()
                    && url.fragment().is_none()
            });
            if url.is_none() {
                tracing::warn!(
                    event = "telemetry_export",
                    signal,
                    "Missing or invalid OTLP endpoint"
                );
            }
            url.map(String::from)
        };
        let metrics = endpoint("metrics");
        let logs = endpoint("logs");
        let traces = if get("CLOUD_TELEMETRY_TRACES_ENABLED") == Some("true")
            || get("CLOUD_TELEMETRY_OTLP_TRACES_ENDPOINT").is_some()
        {
            endpoint("traces")
        } else {
            None
        };
        if metrics.is_none() && logs.is_none() && traces.is_none() {
            return None;
        }
        let headers = headers(
            get("CLOUD_TELEMETRY_OTLP_HEADERS"),
            get("CLOUD_TELEMETRY_OTLP_AUTHORIZATION"),
        )
        .or_else(|| {
            tracing::warn!(event = "telemetry_export", "Invalid OTLP headers");
            None
        })?;
        let service = format!(
            "tulipfarm-{}",
            build
                .service
                .strip_prefix("tulipfarm-")
                .unwrap_or(&build.service)
        );
        let environment = get("CLOUD_TELEMETRY_ENVIRONMENT")
            .unwrap_or("production")
            .to_owned();
        let ratio = get("CLOUD_TELEMETRY_SAMPLE_RATIO")
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|ratio| (0.0..=1.0).contains(ratio))
            .unwrap_or(0.1);
        let resource = Resource::builder_empty()
            .with_attributes([
                KeyValue::new("service.name", service.clone()),
                KeyValue::new("service.namespace", SCOPE),
                KeyValue::new("service.version", build.version.clone()),
                KeyValue::new("service.instance.id", Uuid::new_v4().to_string()),
                KeyValue::new("deployment.environment", environment.clone()),
            ])
            .build();
        Some(Self {
            metrics,
            logs,
            traces,
            headers,
            ratio,
            access_logs: get("CLOUD_TELEMETRY_ACCESS_LOGS_ENABLED") == Some("true"),
            resource,
            labels: vec![
                KeyValue::new("application", SCOPE),
                KeyValue::new("environment", environment),
                KeyValue::new("service", service),
                KeyValue::new("service_version", build.version.clone()),
            ],
        })
    }

    pub(super) fn start(self) -> Option<TelemetryReporter> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = Client::builder()
            .default_headers(self.headers)
            .redirect(reqwest_otlp::redirect::Policy::none())
            .timeout(EXPORT_TIMEOUT)
            .build()
            .ok()?;
        macro_rules! exporter {
            ($kind:ident, $endpoint:expr) => {
                $kind::builder()
                    .with_http()
                    .with_protocol(Protocol::HttpBinary)
                    .with_http_client(client.clone())
                    .with_endpoint($endpoint)
                    .with_timeout(EXPORT_TIMEOUT)
                    .build()
                    .map_err(|_| {
                        tracing::warn!(
                            event = "telemetry_export",
                            exporter = stringify!($kind),
                            "Failed to build OTLP exporter"
                        )
                    })
                    .ok()
            };
        }
        let meters = self.metrics.and_then(|endpoint| {
            let reader = metrics::PeriodicReader::builder(exporter!(MetricExporter, endpoint)?)
                .with_interval(METRIC_INTERVAL)
                .build();
            Some(
                metrics::SdkMeterProvider::builder()
                    .with_resource(self.resource.clone())
                    .with_reader(reader)
                    .build(),
            )
        });
        let metrics = meters
            .as_ref()
            .map(|provider| Instruments::new(provider.meter(SCOPE), self.labels));
        let logs = self.logs.and_then(|endpoint| {
            let processor = logs::BatchLogProcessor::builder(exporter!(LogExporter, endpoint)?)
                .with_batch_config(
                    logs::BatchConfigBuilder::default()
                        .with_max_queue_size(QUEUE_SIZE)
                        .with_max_export_batch_size(BATCH_SIZE)
                        .with_scheduled_delay(BATCH_DELAY)
                        .build(),
                )
                .build();
            let provider = logs::SdkLoggerProvider::builder()
                .with_resource(self.resource.clone())
                .with_log_processor(processor)
                .build();
            let bridge = logging::attach(&provider, self.access_logs);
            Some((provider, bridge))
        });
        let traces = self.traces.and_then(|endpoint| {
            let processor = trace::BatchSpanProcessor::builder(exporter!(SpanExporter, endpoint)?)
                .with_batch_config(
                    trace::BatchConfigBuilder::default()
                        .with_max_queue_size(QUEUE_SIZE)
                        .with_max_export_batch_size(BATCH_SIZE)
                        .with_scheduled_delay(BATCH_DELAY)
                        .build(),
                )
                .build();
            let root = trace::Sampler::TraceIdRatioBased(self.ratio);
            Some(
                trace::SdkTracerProvider::builder()
                    .with_resource(self.resource)
                    .with_sampler(root)
                    .with_span_processor(processor)
                    .build(),
            )
        });
        if meters.is_none() && logs.is_none() && traces.is_none() {
            return None;
        }
        let tracer = traces.as_ref().map(|provider| provider.tracer(SCOPE));
        Some(TelemetryReporter {
            providers: Mutex::new(Some(Providers {
                meters,
                logs,
                traces,
            })),
            metrics,
            tracer,
        })
    }
}

pub(super) struct Providers {
    meters: Option<metrics::SdkMeterProvider>,
    logs: Option<(logs::SdkLoggerProvider, Arc<logging::Bridge>)>,
    traces: Option<trace::SdkTracerProvider>,
}

impl Providers {
    pub(super) fn shutdown(self) {
        if let Some((provider, bridge)) = self.logs {
            drop(bridge);
            if provider.shutdown_with_timeout(EXPORT_TIMEOUT).is_err() {
                tracing::warn!(event = "telemetry_export", "OTLP log shutdown failed");
            }
        }
        if let Some(provider) = self.traces
            && provider.shutdown_with_timeout(EXPORT_TIMEOUT).is_err()
        {
            tracing::warn!(event = "telemetry_export", "OTLP trace shutdown failed");
        }
        if let Some(provider) = self.meters
            && provider.shutdown_with_timeout(EXPORT_TIMEOUT).is_err()
        {
            tracing::warn!(event = "telemetry_export", "OTLP metric shutdown failed");
        }
    }
}
