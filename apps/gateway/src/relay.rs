//! HTTP streaming reverse-proxy relay, single-flight endpoint cache, wake gate,
//! retry loop, bot detection, upgrade rate limiter, and HTML/JSON error answers
//! (port of `src/relay.ts`).

#![forbid(unsafe_code)]

use crate::forward::{
    Client, Endpoint, Refusal, UpstreamHeaderOptions, client_headers, is_stale_endpoint_code,
    is_waking_code, refusal_of, upstream_headers,
};
use axum::body::Body;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures_util::TryStreamExt;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, Notify};

const ENDPOINT_TTL: Duration = Duration::from_secs(30);
const WARM_WINDOW: Duration = Duration::from_secs(60);
const WAKE_GATE_WAIT: Duration = Duration::from_secs(1);
const WAKE_BUDGET: Duration = Duration::from_secs(30);
const MAX_CACHE_ENTRIES: usize = 10_000;
const UPGRADE_WINDOW: Duration = Duration::from_secs(60);
const UPGRADE_LIMIT: usize = 120;

const RETRY_DELAYS_MS: &[u64] = &[200, 400, 800, 1_500, 2_000];

/// Detects automated crawlers / link-previewers / uptime monitors that should not wake cold apps.
pub fn is_bot(user_agent: Option<&str>) -> bool {
    let Some(ua) = user_agent else {
        return false;
    };
    let lower = ua.to_ascii_lowercase();
    const NEEDLES: &[&str] = &[
        "bot",
        "crawl",
        "spider",
        "slurp",
        "facebookexternalhit",
        "embedly",
        "preview",
        "uptime",
        "monitor",
    ];
    NEEDLES.iter().any(|n| lower.contains(n))
}

pub fn prefers_html(headers: &HeaderMap) -> bool {
    let Some(accept) = headers.get(header::ACCEPT).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let lower = accept.to_ascii_lowercase();
    lower.contains("text/html") && !lower.starts_with("application/json")
}

/// Options for rendering an HTML or JSON gateway error response.
pub struct AnswerOptions<'a> {
    pub status: StatusCode,
    pub code: &'a str,
    pub title: &'a str,
    pub detail: &'a str,
    pub retry_after: Option<u64>,
    pub refresh: bool,
    pub frame_ancestors: Option<&'a str>,
}

/// Renders either an HTML error page (for browsers) or a JSON error object (for APIs).
pub fn answer(headers: &HeaderMap, opts: AnswerOptions<'_>) -> Response {
    let AnswerOptions {
        status,
        code,
        title,
        detail,
        retry_after,
        refresh,
        frame_ancestors,
    } = opts;
    let mut resp = if prefers_html(headers) {
        let meta_refresh = if refresh {
            let secs = retry_after.unwrap_or(2);
            format!(r#"<meta http-equiv="refresh" content="{secs}">"#)
        } else {
            String::new()
        };
        let html = format!(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
             <title>{title}</title>{meta_refresh}</head>\
             <body><h1>{title}</h1><p>{detail}</p></body></html>"
        );
        let mut r = (status, html).into_response();
        r.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        r
    } else {
        let payload = serde_json::json!({ "error": code }).to_string();
        let mut r = (status, payload).into_response();
        r.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        r
    };

    let h = resp.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if let Some(secs) = retry_after
        && let Ok(val) = HeaderValue::from_str(&secs.to_string())
    {
        h.insert(header::RETRY_AFTER, val);
    }
    if let Some(ancestors) = frame_ancestors
        && let Ok(val) = HeaderValue::from_str(&format!("frame-ancestors {ancestors}"))
    {
        h.insert(header::CONTENT_SECURITY_POLICY, val);
    }
    resp
}

/// Bounded in-memory TTL cache with oldest-entry eviction.
pub struct TtlCache<V: Clone> {
    ttl: Duration,
    max_entries: usize,
    inner: Mutex<TtlCacheInner<V>>,
}

struct TtlCacheInner<V> {
    map: HashMap<String, (Instant, V)>,
    order: VecDeque<String>,
}

impl<V: Clone> TtlCache<V> {
    pub fn new(ttl: Duration, max_entries: usize) -> Self {
        Self {
            ttl,
            max_entries,
            inner: Mutex::new(TtlCacheInner {
                map: HashMap::new(),
                order: VecDeque::new(),
            }),
        }
    }

    pub async fn get(&self, key: &str) -> Option<V> {
        let mut guard = self.inner.lock().await;
        let now = Instant::now();
        if let Some((expires_at, val)) = guard.map.get(key) {
            if *expires_at > now {
                return Some(val.clone());
            }
            guard.map.remove(key);
        }
        None
    }

    pub async fn insert(&self, key: String, value: V) {
        let mut guard = self.inner.lock().await;
        if guard.map.len() >= self.max_entries
            && !guard.map.contains_key(&key)
            && let Some(oldest) = guard.order.pop_front()
        {
            guard.map.remove(&oldest);
        }
        if !guard.map.contains_key(&key) {
            guard.order.push_back(key.clone());
        }
        guard.map.insert(key, (Instant::now() + self.ttl, value));
    }

    pub async fn invalidate(&self, key: &str) {
        let mut guard = self.inner.lock().await;
        guard.map.remove(key);
    }
}

/// Sliding-window per-key rate limiter with O(1) bounded eviction.
pub struct RateLimiter {
    window: Duration,
    limit: usize,
    inner: Mutex<RateLimiterInner>,
}

struct RateLimiterInner {
    buckets: HashMap<String, VecDeque<Instant>>,
    order: VecDeque<String>,
}

impl RateLimiter {
    pub fn new(window: Duration, limit: usize) -> Self {
        Self {
            window,
            limit,
            inner: Mutex::new(RateLimiterInner {
                buckets: HashMap::new(),
                order: VecDeque::new(),
            }),
        }
    }

    pub async fn allow(&self, key: &str) -> bool {
        let now = Instant::now();
        let cutoff = now.checked_sub(self.window).unwrap_or(now);
        let mut guard = self.inner.lock().await;
        if !guard.buckets.contains_key(key) {
            if guard.buckets.len() >= MAX_CACHE_ENTRIES
                && let Some(oldest) = guard.order.pop_front()
            {
                guard.buckets.remove(&oldest);
            }
            guard.order.push_back(key.to_string());
        }
        let entries = guard.buckets.entry(key.to_string()).or_default();
        while entries.front().is_some_and(|t| *t <= cutoff) {
            entries.pop_front();
        }
        if entries.len() >= self.limit {
            return false;
        }
        entries.push_back(now);
        true
    }
}

/// Shared relay state: connection-pooled `reqwest::Client`, endpoint cache, warm tracker,
/// single-flight wake gates, and upgrade rate limiter.
pub struct Relay {
    http_client: reqwest::Client,
    endpoints: TtlCache<Endpoint>,
    warm: Mutex<HashMap<String, Instant>>,
    wakes: Mutex<HashMap<String, Arc<Notify>>>,
    upgrade_limiter: RateLimiter,
}

impl Relay {
    pub fn new() -> Self {
        let http_client = reqwest::Client::builder()
            .pool_max_idle_per_host(128)
            .pool_idle_timeout(Duration::from_secs(60))
            .tcp_nodelay(true)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("reqwest client builds");
        Self {
            http_client,
            endpoints: TtlCache::new(ENDPOINT_TTL, MAX_CACHE_ENTRIES),
            warm: Mutex::new(HashMap::new()),
            wakes: Mutex::new(HashMap::new()),
            upgrade_limiter: RateLimiter::new(UPGRADE_WINDOW, UPGRADE_LIMIT),
        }
    }

    pub async fn allow_upgrade(&self, client_ip: &str) -> bool {
        self.upgrade_limiter.allow(client_ip).await
    }

    async fn is_warm(&self, key: &str) -> bool {
        let guard = self.warm.lock().await;
        guard.get(key).is_some_and(|until| *until > Instant::now())
    }

    async fn mark_warm(&self, key: &str) {
        let mut guard = self.warm.lock().await;
        guard.insert(key.to_string(), Instant::now() + WARM_WINDOW);
    }

    async fn acquire_wake_gate(&self, key: &str) -> Option<Arc<Notify>> {
        let existing = {
            let mut guard = self.wakes.lock().await;
            if let Some(n) = guard.get(key) {
                Some(Arc::clone(n))
            } else {
                let notify = Arc::new(Notify::new());
                guard.insert(key.to_string(), Arc::clone(&notify));
                return Some(notify);
            }
        };
        if let Some(notify) = existing {
            let _ = tokio::time::timeout(WAKE_GATE_WAIT, notify.notified()).await;
        }
        None
    }

    async fn release_wake_gate(&self, key: &str, notify: Arc<Notify>) {
        let mut guard = self.wakes.lock().await;
        guard.remove(key);
        notify.notify_waiters();
    }

    /// Forwards an HTTP request to the upstream endpoint resolved by `connect`,
    /// handling endpoint caching, single-flight waking, refusal retries, and streaming response.
    #[allow(clippy::too_many_arguments)]
    pub async fn forward_http<F, Fut>(
        &self,
        cache_key: &str,
        method: Method,
        path_and_query: &str,
        req_headers: &HeaderMap,
        body: Body,
        client: &Client,
        request_handle: Option<&str>,
        frame_ancestors: Option<&str>,
        connect: F,
    ) -> Response
    where
        F: Fn() -> Fut,
        Fut: Future<Output = Result<Endpoint, String>>,
    {
        let ua = req_headers
            .get(header::USER_AGENT)
            .and_then(|v| v.to_str().ok());
        let wake = method != Method::HEAD && !is_bot(ua);
        let replayable = method == Method::GET || method == Method::HEAD;

        // If cold and request is allowed to wake, coordinate via single-flight wake gate.
        let wake_guard = if wake && !self.is_warm(cache_key).await {
            self.acquire_wake_gate(cache_key).await
        } else {
            None
        };

        let start = Instant::now();
        let mut refreshed = false;
        let mut attempt = 0usize;
        let mut body_opt = Some(body);

        let result = loop {
            let endpoint = match self.endpoints.get(cache_key).await {
                Some(ep) => ep,
                None => match connect().await {
                    Ok(ep) => {
                        self.endpoints
                            .insert(cache_key.to_string(), ep.clone())
                            .await;
                        ep
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, key = cache_key, "upstream connect failed");
                        break answer(
                            req_headers,
                            AnswerOptions {
                                status: StatusCode::SERVICE_UNAVAILABLE,
                                code: "app-unavailable",
                                title: "App unavailable",
                                detail: "This app is temporarily unavailable. Please try again shortly.",
                                retry_after: Some(2),
                                refresh: true,
                                frame_ancestors,
                            },
                        );
                    }
                },
            };

            let target_url = build_target_url(&endpoint.url, path_and_query);
            let fwd_headers = upstream_headers(
                req_headers,
                UpstreamHeaderOptions {
                    client,
                    endpoint: &endpoint,
                    wake,
                    upgrade: false,
                    request_handle,
                },
            );

            let req_method = reqwest::Method::from_bytes(method.as_str().as_bytes())
                .unwrap_or(reqwest::Method::GET);
            let mut builder = self.http_client.request(req_method, &target_url);
            for (k, v) in fwd_headers {
                if let (Ok(name), Ok(val)) = (
                    reqwest::header::HeaderName::from_bytes(k.as_bytes()),
                    reqwest::header::HeaderValue::from_str(&v),
                ) {
                    builder = builder.header(name, val);
                }
            }

            if !replayable && let Some(b) = body_opt.take() {
                let stream = b.into_data_stream().map_err(std::io::Error::other);
                builder = builder.body(reqwest::Body::wrap_stream(stream));
            }

            let upstream_resp = match builder.send().await {
                Ok(r) => r,
                Err(err) => {
                    tracing::warn!(error = %err, url = %target_url, "upstream HTTP request failed");
                    break answer(
                        req_headers,
                        AnswerOptions {
                            status: StatusCode::BAD_GATEWAY,
                            code: "upstream-error",
                            title: "Bad gateway",
                            detail: "Could not reach the app server.",
                            retry_after: Some(2),
                            refresh: false,
                            frame_ancestors,
                        },
                    );
                }
            };

            let status = StatusCode::from_u16(upstream_resp.status().as_u16())
                .unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = upstream_resp.headers().clone();

            if let Some(Refusal {
                code,
                retry_after_seconds,
            }) = refusal_of(&resp_headers)
            {
                if is_stale_endpoint_code(&code) && !refreshed && replayable {
                    refreshed = true;
                    self.endpoints.invalidate(cache_key).await;
                    continue;
                }
                if is_waking_code(&code) && wake && replayable && start.elapsed() < WAKE_BUDGET {
                    let delay_ms = RETRY_DELAYS_MS
                        .get(attempt)
                        .copied()
                        .unwrap_or(*RETRY_DELAYS_MS.last().unwrap_or(&2_000));
                    attempt += 1;
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    continue;
                }
                break answer(
                    req_headers,
                    AnswerOptions {
                        status: StatusCode::SERVICE_UNAVAILABLE,
                        code: &code,
                        title: "Starting app",
                        detail: "This app is waking up. Please retry in a moment.",
                        retry_after: retry_after_seconds.or(Some(2)),
                        refresh: true,
                        frame_ancestors,
                    },
                );
            }

            self.mark_warm(cache_key).await;

            let filtered = client_headers(&resp_headers, false);
            let stream = upstream_resp.bytes_stream().map_err(std::io::Error::other);
            let mut resp = Response::new(Body::from_stream(stream));
            *resp.status_mut() = status;
            let out_headers = resp.headers_mut();
            for (k, v) in filtered {
                if let (Ok(name), Ok(val)) = (
                    HeaderName::from_bytes(k.as_bytes()),
                    HeaderValue::from_str(&v),
                ) {
                    out_headers.append(name, val);
                }
            }
            if let Some(ancestors) = frame_ancestors
                && let Ok(val) = HeaderValue::from_str(&format!("frame-ancestors {ancestors}"))
            {
                out_headers.insert(header::CONTENT_SECURITY_POLICY, val);
            }
            break resp;
        };

        if let Some(notify) = wake_guard {
            self.release_wake_gate(cache_key, notify).await;
        }
        result
    }
}

impl Default for Relay {
    fn default() -> Self {
        Self::new()
    }
}

fn build_target_url(base: &str, path_and_query: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    if path_and_query.starts_with('/') {
        format!("{trimmed}{path_and_query}")
    } else {
        format!("{trimmed}/{path_and_query}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bot_detection_matches_known_crawlers() {
        assert!(is_bot(Some("Mozilla/5.0 (compatible; Googlebot/2.1)")));
        assert!(is_bot(Some("UptimeRobot/2.0")));
        assert!(!is_bot(Some("Mozilla/5.0 (Macintosh; Intel Mac OS X)")));
        assert!(!is_bot(None));
    }

    #[tokio::test]
    async fn rate_limiter_enforces_window_limit() {
        let limiter = RateLimiter::new(Duration::from_secs(60), 2);
        assert!(limiter.allow("1.2.3.4").await);
        assert!(limiter.allow("1.2.3.4").await);
        assert!(!limiter.allow("1.2.3.4").await);
        assert!(limiter.allow("5.6.7.8").await);
    }
}
