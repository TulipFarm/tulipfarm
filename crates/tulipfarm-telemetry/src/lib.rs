#![forbid(unsafe_code)]

mod export;
mod logging;
mod metrics;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use opentelemetry::propagation::TextMapPropagator;
use opentelemetry::trace::{SpanKind, Status, TraceContextExt, Tracer};
use opentelemetry::{Context, KeyValue};
use opentelemetry_http::{HeaderExtractor, HeaderInjector};
use opentelemetry_sdk::propagation::TraceContextPropagator;
use opentelemetry_sdk::trace::SdkTracer;
use tulipfarm_config::BuildInfo;

pub use logging::init_telemetry;

const SCOPE: &str = "tulipfarm";

pub struct TelemetryReporter {
    providers: Mutex<Option<export::Providers>>,
    metrics: Option<metrics::Instruments>,
    tracer: Option<SdkTracer>,
}

pub fn start_otlp_metrics(
    build_info: &BuildInfo,
    env: &HashMap<String, String>,
) -> Option<Arc<TelemetryReporter>> {
    let config = export::Config::parse(build_info, env)?;
    let reporter = std::thread::Builder::new()
        .name("telemetry-init".into())
        .spawn(move || config.start())
        .ok()
        .and_then(|thread| thread.join().ok())
        .flatten();
    if reporter.is_none() {
        tracing::warn!(event = "telemetry_export", "Failed to initialize OTLP");
    }
    reporter.map(Arc::new)
}

fn method_label(method: &str) -> &'static str {
    match method {
        "GET" => "GET",
        "HEAD" => "HEAD",
        "POST" => "POST",
        "PUT" => "PUT",
        "PATCH" => "PATCH",
        "DELETE" => "DELETE",
        "OPTIONS" => "OPTIONS",
        _ => "OTHER",
    }
}

impl TelemetryReporter {
    pub fn http_span(
        &self,
        method: &str,
        route: &'static str,
        headers: &http::HeaderMap,
    ) -> Option<Context> {
        let tracer = self.tracer.as_ref()?;
        let parent = TraceContextPropagator::new()
            .extract_with_context(&Context::new(), &HeaderExtractor(headers));
        let method = method_label(method);
        let span = tracer
            .span_builder(format!("{method} {route}"))
            .with_kind(SpanKind::Server)
            .with_attributes([
                KeyValue::new("http.request.method", method),
                KeyValue::new("http.route", route),
            ])
            .start_with_context(tracer, &parent);
        Some(parent.with_span(span))
    }

    #[cfg(test)]
    fn record_http_request(&self, method: &str, route: &'static str, status_code: u16) {
        if let Some(metrics) = &self.metrics {
            metrics.http(method, route, status_code, None);
        }
    }

    pub fn record_http_request_duration(
        &self,
        method: &str,
        route: &'static str,
        status_code: u16,
        duration: Duration,
    ) {
        if let Some(metrics) = &self.metrics {
            metrics.http(method, route, status_code, Some(duration));
        }
    }

    pub fn record_operation_duration(
        &self,
        operation: &'static str,
        outcome: &'static str,
        duration_ms: f64,
    ) {
        if let Some(metrics) = &self.metrics {
            metrics.operation(operation, outcome, duration_ms);
        }
    }

    pub async fn flush(&self) {
        let providers = self.providers.lock().ok().and_then(|mut p| p.take());
        if let Some(providers) = providers
            && tokio::task::spawn_blocking(move || providers.shutdown())
                .await
                .is_err()
        {
            tracing::warn!(event = "telemetry_export", "OTLP shutdown failed");
        }
    }
}

impl Drop for TelemetryReporter {
    fn drop(&mut self) {
        if let Ok(slot) = self.providers.get_mut()
            && let Some(providers) = slot.take()
        {
            let _ = std::thread::Builder::new()
                .name("telemetry-shutdown".into())
                .spawn(move || providers.shutdown());
        }
    }
}

pub fn inject_http_context(cx: &Context, headers: &mut http::HeaderMap) {
    headers.remove("tracestate");
    TraceContextPropagator::new().inject_context(cx, &mut HeaderInjector(headers));
}

pub fn finish_http_span(cx: Context, status: http::StatusCode) {
    let span = cx.span();
    span.set_attribute(KeyValue::new(
        "http.response.status_code",
        i64::from(status.as_u16()),
    ));
    if status.is_server_error() {
        span.set_status(Status::error("HTTP server error"));
    }
    span.end();
}

#[cfg(test)]
mod tests;
