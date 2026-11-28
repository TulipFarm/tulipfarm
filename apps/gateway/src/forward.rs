//! Header filtering, cookie stripping, and Spawnbox refusal parsing
//! (idiomatic Rust port of `src/forward.ts`, matching the gate-passed `forward-rs` behavior).

#![forbid(unsafe_code)]

use http::HeaderMap;
use indexmap::IndexMap;
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub url: String,
    pub headers: IndexMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Client {
    pub address: String,
    pub protocol: String,
    pub host: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub code: String,
    pub retry_after_seconds: Option<u64>,
}

pub const WAKING_CODES: &[&str] = &[
    "wake_busy",
    "not_ready",
    "sandbox_cold",
    "sandbox_paused",
    "too_many_requests",
    "draining",
    "stale_route",
    "rebuilding",
    "no_capacity",
];

pub const STALE_ENDPOINT_CODES: &[&str] = &["unauthorized", "forbidden"];

const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

pub fn is_waking_code(code: &str) -> bool {
    WAKING_CODES.contains(&code)
}

pub fn is_stale_endpoint_code(code: &str) -> bool {
    STALE_ENDPOINT_CODES.contains(&code)
}

fn is_hop_by_hop(name: &str) -> bool {
    HOP_BY_HOP.contains(&name)
}

fn is_tulipfarm_header(name: &str) -> bool {
    name.starts_with("tulipfarm-")
}

fn is_client_forged(name: &str) -> bool {
    name == "host"
        || name == "forwarded"
        || name == "x-real-ip"
        || name.starts_with("x-forwarded-")
        || name.starts_with("x-spawnbox-")
        || is_tulipfarm_header(name)
}

fn connection_tokens(headers: &HeaderMap) -> HashSet<String> {
    let mut set = HashSet::new();
    for val in headers.get_all("connection") {
        if let Ok(s) = val.to_str() {
            for token in s.split(',') {
                let t = token.trim().to_ascii_lowercase();
                if !t.is_empty() {
                    set.insert(t);
                }
            }
        }
    }
    set
}

/// Cookies without TulipFarm's own (`__Host-tf_*`), or `None` when none remain.
pub fn app_cookies(cookie: Option<&str>) -> Option<String> {
    let raw = cookie?;
    let kept: Vec<&str> = raw
        .split(';')
        .map(str::trim)
        .filter(|pair| {
            if pair.is_empty() {
                return false;
            }
            let name = pair.split('=').next().unwrap_or("").trim();
            !name.starts_with("__Host-tf_")
        })
        .collect();
    if kept.is_empty() {
        None
    } else {
        Some(kept.join("; "))
    }
}

pub struct UpstreamHeaderOptions<'a> {
    pub client: &'a Client,
    pub endpoint: &'a Endpoint,
    pub wake: bool,
    pub upgrade: bool,
    pub request_handle: Option<&'a str>,
}

/// Headers to send upstream: client's own minus hop-by-hop/forged/TulipFarm headers,
/// plus `X-Forwarded-*`, endpoint credentials, and optional `tulipfarm-request` handle.
pub fn upstream_headers(
    headers: &HeaderMap,
    opts: UpstreamHeaderOptions<'_>,
) -> Vec<(String, String)> {
    let named = connection_tokens(headers);
    let mut forwarded: Vec<(String, String)> = Vec::with_capacity(headers.len() + 8);
    let mut cookie_parts: Vec<&str> = Vec::new();

    for (name, value) in headers {
        let lower = name.as_str();
        let Ok(val_str) = value.to_str() else {
            continue;
        };
        if lower == "cookie" {
            cookie_parts.push(val_str);
            continue;
        }
        if is_hop_by_hop(lower) || named.contains(lower) || is_client_forged(lower) {
            continue;
        }
        forwarded.push((lower.to_string(), val_str.to_string()));
    }

    if !cookie_parts.is_empty() {
        let joined = cookie_parts.join("; ");
        if let Some(kept) = app_cookies(Some(&joined)) {
            forwarded.push(("cookie".to_string(), kept));
        }
    }

    if opts.upgrade {
        forwarded.push(("connection".to_string(), "Upgrade".to_string()));
        if let Some(up) = headers.get("upgrade").and_then(|v| v.to_str().ok())
            && !up.is_empty()
        {
            forwarded.push(("upgrade".to_string(), up.to_string()));
        }
    }

    forwarded.push(("x-forwarded-for".to_string(), opts.client.address.clone()));
    forwarded.push((
        "x-forwarded-proto".to_string(),
        opts.client.protocol.clone(),
    ));
    forwarded.push(("x-forwarded-host".to_string(), opts.client.host.clone()));
    if !opts.wake {
        forwarded.push(("x-spawnbox-wake".to_string(), "never".to_string()));
    }
    for (name, value) in &opts.endpoint.headers {
        if !is_tulipfarm_header(&name.to_ascii_lowercase()) {
            forwarded.push((name.clone(), value.clone()));
        }
    }
    if let Some(handle) = opts.request_handle
        && !handle.is_empty()
    {
        forwarded.push(("tulipfarm-request".to_string(), handle.to_string()));
    }
    forwarded
}

/// Response headers to return to the client, minus hop-by-hop, `x-spawnbox-*`, and `tulipfarm-*`.
pub fn client_headers(headers: &HeaderMap, upgrade: bool) -> Vec<(String, String)> {
    let named = connection_tokens(headers);
    let mut kept = Vec::with_capacity(headers.len());
    for (name, value) in headers {
        let lower = name.as_str();
        if lower.starts_with("x-spawnbox-") || is_tulipfarm_header(lower) {
            continue;
        }
        let switching = upgrade && (lower == "upgrade" || lower == "connection");
        if !switching && (is_hop_by_hop(lower) || named.contains(lower)) {
            continue;
        }
        if let Ok(val_str) = value.to_str() {
            kept.push((lower.to_string(), val_str.to_string()));
        }
    }
    kept
}

/// Parses a Spawnbox forwarding-layer refusal from upstream response headers.
pub fn refusal_of(headers: &HeaderMap) -> Option<Refusal> {
    let code = headers.get("x-spawnbox-error")?.to_str().ok()?.to_string();
    let retry_after_seconds = headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());
    Some(Refusal {
        code,
        retry_after_seconds,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::{HeaderName, HeaderValue};

    #[test]
    fn app_cookies_strips_tulipfarm_prefix_only() {
        assert_eq!(app_cookies(None), None);
        assert_eq!(app_cookies(Some("__Host-tf_preview=tok")), None);
        assert_eq!(
            app_cookies(Some("__Host-tf_preview=tok; session=abc; theme=dark")),
            Some("session=abc; theme=dark".to_string())
        );
    }

    #[test]
    fn upstream_headers_strips_forged_and_adds_forwarding_and_wake_never() {
        let mut incoming = HeaderMap::new();
        incoming.insert("x-forwarded-for", HeaderValue::from_static("9.9.9.9"));
        incoming.insert("x-spawnbox-key", HeaderValue::from_static("spoof"));
        incoming.insert("tulipfarm-request", HeaderValue::from_static("spoof"));
        incoming.insert("x-custom", HeaderValue::from_static("keep"));
        incoming.insert(
            "cookie",
            HeaderValue::from_static("__Host-tf_preview=a; b=2"),
        );

        let mut ep_headers = IndexMap::new();
        ep_headers.insert("X-Spawnbox-Key".to_string(), "real-key".to_string());
        ep_headers.insert("TulipFarm-Ignored".to_string(), "no".to_string());
        let endpoint = Endpoint {
            url: "http://127.0.0.1:9999/".to_string(),
            headers: ep_headers,
        };
        let client = Client {
            address: "10.0.0.1".to_string(),
            protocol: "https".to_string(),
            host: "acme.apps.tulipfarm.test".to_string(),
        };

        let out = upstream_headers(
            &incoming,
            UpstreamHeaderOptions {
                client: &client,
                endpoint: &endpoint,
                wake: false,
                upgrade: false,
                request_handle: Some("tfr_real"),
            },
        );
        assert!(out.contains(&("x-custom".to_string(), "keep".to_string())));
        assert!(out.contains(&("cookie".to_string(), "b=2".to_string())));
        assert!(out.contains(&("x-forwarded-for".to_string(), "10.0.0.1".to_string())));
        assert!(out.contains(&("x-spawnbox-wake".to_string(), "never".to_string())));
        assert!(out.contains(&("X-Spawnbox-Key".to_string(), "real-key".to_string())));
        assert!(out.contains(&("tulipfarm-request".to_string(), "tfr_real".to_string())));
        assert!(
            !out.iter()
                .any(|(k, v)| k == "x-spawnbox-key" && v == "spoof")
        );
        assert!(
            !out.iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("tulipfarm-ignored"))
        );
    }

    #[test]
    fn client_headers_strips_spawnbox_tulipfarm_and_hop_by_hop() {
        let mut upstream = HeaderMap::new();
        upstream.insert("content-type", HeaderValue::from_static("application/json"));
        upstream.insert("x-app", HeaderValue::from_static("menu"));
        upstream.insert(
            HeaderName::from_static("x-spawnbox-route"),
            HeaderValue::from_static("internal"),
        );
        upstream.insert(
            HeaderName::from_static("tulipfarm-request"),
            HeaderValue::from_static("tfr_echoed"),
        );
        upstream.insert(
            HeaderName::from_static("tulipfarm-anything"),
            HeaderValue::from_static("leaked"),
        );
        upstream.insert(
            "connection",
            HeaderValue::from_static("keep-alive, x-drop-me"),
        );
        upstream.insert(
            HeaderName::from_static("x-drop-me"),
            HeaderValue::from_static("bye"),
        );

        let kept = client_headers(&upstream, false);
        assert!(kept.contains(&("content-type".to_string(), "application/json".to_string())));
        assert!(kept.contains(&("x-app".to_string(), "menu".to_string())));
        assert!(!kept.iter().any(|(k, _)| k.starts_with("x-spawnbox-")));
        assert!(!kept.iter().any(|(k, _)| k.starts_with("tulipfarm-")));
        assert!(
            !kept
                .iter()
                .any(|(k, _)| k == "connection" || k == "x-drop-me")
        );
    }

    #[test]
    fn refusal_of_parses_code_and_retry_after() {
        let mut headers = HeaderMap::new();
        assert_eq!(refusal_of(&headers), None);
        headers.insert(
            HeaderName::from_static("x-spawnbox-error"),
            HeaderValue::from_static("sandbox_paused"),
        );
        headers.insert("retry-after", HeaderValue::from_static("3"));
        assert_eq!(
            refusal_of(&headers),
            Some(Refusal {
                code: "sandbox_paused".to_string(),
                retry_after_seconds: Some(3),
            })
        );
        assert!(is_waking_code("sandbox_paused"));
        assert!(is_stale_endpoint_code("unauthorized"));
    }
}
