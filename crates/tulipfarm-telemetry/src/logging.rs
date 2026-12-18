use std::sync::{Arc, RwLock, Weak};

use opentelemetry_appender_tracing::layer::OpenTelemetryTracingBridge;
use opentelemetry_sdk::logs::{SdkLogger, SdkLoggerProvider};
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Metadata, Subscriber};
use tracing_subscriber::EnvFilter;
use tracing_subscriber::layer::{Context, Filter, Layer, SubscriberExt};
use tracing_subscriber::registry::LookupSpan;
use tracing_subscriber::util::SubscriberInitExt;
use tulipfarm_config::BuildInfo;

pub(super) struct Bridge {
    layer: OpenTelemetryTracingBridge<SdkLoggerProvider, SdkLogger>,
    access_logs: bool,
}
static ACTIVE: RwLock<Weak<Bridge>> = RwLock::new(Weak::new());

pub(super) fn attach(provider: &SdkLoggerProvider, access_logs: bool) -> Arc<Bridge> {
    let bridge = Arc::new(Bridge {
        layer: OpenTelemetryTracingBridge::new(provider),
        access_logs,
    });
    if let Ok(mut active) = ACTIVE.write() {
        *active = Arc::downgrade(&bridge);
    }
    bridge
}

#[derive(Default)]
struct EventName {
    access: bool,
    exporter: bool,
}

impl Visit for EventName {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "event" {
            self.access = value == "api.request";
            self.exporter = value == "telemetry_export";
        }
    }

    fn record_debug(&mut self, _: &Field, _: &dyn std::fmt::Debug) {}
}

fn name(event: &Event<'_>) -> EventName {
    let mut name = EventName::default();
    event.record(&mut name);
    name
}

fn access_target(event: &Event<'_>) -> bool {
    event.metadata().target() == "http.access"
}

pub(super) struct Stdout;

impl<S> Filter<S> for Stdout {
    fn enabled(&self, _: &Metadata<'_>, _: &Context<'_, S>) -> bool {
        true
    }

    fn event_enabled(&self, event: &Event<'_>, _: &Context<'_, S>) -> bool {
        !access_target(event)
            || !name(event).access
            || !ACTIVE
                .read()
                .ok()
                .and_then(|active| active.upgrade())
                .is_some_and(|bridge| bridge.access_logs)
    }
}

pub(super) struct OtlpLogLayer;

impl<S: Subscriber + for<'a> LookupSpan<'a>> Layer<S> for OtlpLogLayer {
    fn on_event(&self, event: &Event<'_>, ctx: Context<'_, S>) {
        let meta = event.metadata();
        let important = matches!(*meta.level(), Level::WARN | Level::ERROR);
        if !(important || (*meta.level() == Level::INFO && access_target(event)))
            || ["opentelemetry", "reqwest", "hyper", "rustls", "h2"]
                .iter()
                .any(|prefix| meta.target().starts_with(prefix))
            || opentelemetry::Context::is_current_telemetry_suppressed()
        {
            return;
        }
        let Some(bridge) = ACTIVE.read().ok().and_then(|active| active.upgrade()) else {
            return;
        };
        let name = name(event);
        if !name.exporter && (important || (name.access && bridge.access_logs)) {
            bridge.layer.on_event(event, ctx);
        }
    }
}

pub fn init_telemetry(build_info: &BuildInfo) {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::registry()
        .with(filter)
        .with(
            tracing_subscriber::fmt::layer()
                .json()
                .with_current_span(true)
                .with_filter(Stdout),
        )
        .with(OtlpLogLayer)
        .try_init();
    tracing::info!(
        service = %build_info.service,
        version = %build_info.version,
        commit = %build_info.commit,
        event = "telemetry_initialized"
    );
}
