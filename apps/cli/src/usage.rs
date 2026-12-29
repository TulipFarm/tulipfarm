use std::collections::BTreeMap;

use crate::types::{CliRuntime, Platform};

const DEFAULT_EVENTS_URL: &str = "https://tulipfarm.ai/api/cli-events";
const SEND_TIMEOUT_MS: u64 = 3_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UsageEvent {
    Install,
    Upgrade,
}

impl UsageEvent {
    fn as_str(self) -> &'static str {
        match self {
            Self::Install => "Install",
            Self::Upgrade => "Upgrade",
        }
    }
}

fn is_enabled(runtime: &CliRuntime, saved_env: &BTreeMap<String, String>) -> bool {
    let setting = |name: &str| {
        runtime
            .env
            .get(name)
            .or_else(|| saved_env.get(name))
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty())
    };
    let is_off = |value: String| matches!(value.as_str(), "0" | "false" | "off" | "no");
    setting("DO_NOT_TRACK").is_none_or(is_off)
        && !setting("TULIPFARM_TELEMETRY").is_some_and(is_off)
}

pub fn announce(
    runtime: &CliRuntime,
    saved_env: &BTreeMap<String, String>,
    event: UsageEvent,
) -> Option<UsageEvent> {
    if !is_enabled(runtime, saved_env) {
        return None;
    }
    runtime.output.out(
        "After this succeeds, tulipfarm sends TulipFarm one event: install or upgrade, date and time, and OS. To turn it off, stop now and rerun with TULIPFARM_TELEMETRY=0.",
    );
    Some(event)
}

pub async fn send(runtime: &CliRuntime, event: UsageEvent) {
    let os = match runtime.platform {
        Platform::Darwin => "macOS",
        Platform::Linux => "Linux",
        Platform::Win32 => "Windows",
    };
    let url = runtime
        .env
        .get("TULIPFARM_TELEMETRY_URL")
        .map_or(DEFAULT_EVENTS_URL, String::as_str);
    let body = serde_json::json!({"event": event.as_str(), "os": os});
    let _ = runtime
        .http
        .post(url, body.to_string(), SEND_TIMEOUT_MS)
        .await;
}
