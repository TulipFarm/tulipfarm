use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use opentelemetry::KeyValue;
use opentelemetry::metrics::{Counter, Gauge, Histogram, Meter};

const MAX_HTTP_BUCKETS: usize = 512;
const MAX_OPERATION_BUCKETS: usize = 128;

type HttpKey = (&'static str, &'static str, u16);
type OperationKey = (&'static str, &'static str);

pub(super) struct Instruments {
    labels: Vec<KeyValue>,
    requests: Counter<u64>,
    duration: Histogram<f64>,
    http_labels: Mutex<HashMap<HttpKey, Arc<[KeyValue]>>>,
    runs: Counter<u64>,
    sum: Counter<f64>,
    last: Gauge<f64>,
    max: Gauge<f64>,
    operations: Mutex<HashMap<OperationKey, (Vec<KeyValue>, f64)>>,
}

impl Instruments {
    pub(super) fn new(meter: Meter, labels: Vec<KeyValue>) -> Self {
        let heartbeat_labels = labels.clone();
        meter
            .f64_observable_gauge("cloud_process_heartbeat")
            .with_unit("s")
            .with_callback(move |observer| {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default();
                observer.observe(now.as_secs_f64(), &heartbeat_labels);
            })
            .build();
        let memory_labels = labels.clone();
        meter
            .u64_observable_gauge("cloud_process_memory")
            .with_unit("By")
            .with_callback(move |observer| observer.observe(process_rss_bytes(), &memory_labels))
            .build();
        Self {
            labels,
            requests: meter.u64_counter("cloud_http_requests").build(),
            duration: meter
                .f64_histogram("cloud_http_request_duration")
                .with_unit("s")
                .with_boundaries(vec![0.05, 0.25, 0.5, 1.0, 2.5, 10.0, 60.0])
                .build(),
            http_labels: Mutex::default(),
            runs: meter.u64_counter("cloud_operation_runs").build(),
            sum: meter
                .f64_counter("cloud_operation_duration_ms_sum")
                .with_unit("ms")
                .build(),
            last: meter
                .f64_gauge("cloud_operation_duration_ms_last")
                .with_unit("ms")
                .build(),
            max: meter
                .f64_gauge("cloud_operation_duration_ms_max")
                .with_unit("ms")
                .build(),
            operations: Mutex::default(),
        }
    }

    pub(super) fn http(
        &self,
        method: &str,
        route: &'static str,
        status: u16,
        duration: Option<Duration>,
    ) {
        let method = crate::method_label(method);
        let key = (method, route, status);
        let labels = {
            let Ok(mut map) = self.http_labels.lock() else {
                return;
            };
            if map.len() >= MAX_HTTP_BUCKETS && !map.contains_key(&key) {
                return;
            }
            map.entry(key)
                .or_insert_with(|| {
                    let mut labels = self.labels.clone();
                    labels.extend([
                        KeyValue::new("method", method),
                        KeyValue::new("route", route),
                        KeyValue::new("status_code", status.to_string()),
                        KeyValue::new("status_class", format!("{}xx", status / 100)),
                    ]);
                    labels.into()
                })
                .clone()
        };
        self.requests.add(1, &labels);
        if let Some(duration) = duration {
            self.duration.record(duration.as_secs_f64(), &labels);
        }
    }

    pub(super) fn operation(&self, operation: &'static str, outcome: &'static str, ms: f64) {
        let ms = if ms.is_finite() { ms.max(0.0) } else { 0.0 };
        let Ok(mut map) = self.operations.lock() else {
            return;
        };
        let key = (operation, outcome);
        if map.len() >= MAX_OPERATION_BUCKETS && !map.contains_key(&key) {
            return;
        }
        let (labels, maximum) = map.entry(key).or_insert_with(|| {
            let mut labels = self.labels.clone();
            labels.extend([
                KeyValue::new("operation", operation),
                KeyValue::new("outcome", outcome),
            ]);
            (labels, 0.0)
        });
        *maximum = maximum.max(ms);
        self.runs.add(1, labels);
        self.sum.add(ms, labels);
        self.last.record(ms, labels);
        self.max.record(*maximum, labels);
    }
}

fn process_rss_bytes() -> u64 {
    #[cfg(target_os = "linux")]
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
    0
}
