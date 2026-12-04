#![forbid(unsafe_code)]

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Method, Response, StatusCode, header};
use hyper::body::{Body, Frame, SizeHint};
use tokio::sync::{Mutex, Notify, OnceCell, oneshot};
use tulipfarm_apps::{AppHostError, HostEndpoint};

use crate::forward::{
    Refusal, Upstream, client_headers, is_stale_endpoint_code, is_waking_code, open_upstream,
    refusal_of, upstream_headers,
};
use crate::http::{Client, GatewayBody, GatewayResponse, RateLimiter, empty_body, full_body};

pub const CACHE_ENTRIES: usize = 10_000;
const ENDPOINT_TTL: Duration = Duration::from_secs(30);
const WARM_TTL: Duration = Duration::from_secs(60);
const GATE_WAIT: Duration = Duration::from_secs(1);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub const RETRY_SECONDS: u64 = 5;
const UPGRADES_PER_MINUTE: usize = 120;
pub const DEFAULT_KEEPALIVE: Duration = Duration::from_secs(30);

const BOT_PATTERNS: &[&str] = &[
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    NotFound,
    Unavailable,
    Starting,
    Asleep,
    NotResponding,
    TimedOut,
    RateLimited,
}

impl Answer {
    pub fn status(self) -> StatusCode {
        match self {
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::Unavailable | Self::Starting | Self::Asleep => StatusCode::SERVICE_UNAVAILABLE,
            Self::NotResponding => StatusCode::BAD_GATEWAY,
            Self::TimedOut => StatusCode::GATEWAY_TIMEOUT,
            Self::RateLimited => StatusCode::TOO_MANY_REQUESTS,
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::NotFound => "There is no app at this address",
            Self::Unavailable => "This app is not available right now",
            Self::Starting => "This app is starting. This page will refresh in a few seconds.",
            Self::Asleep => "This app is asleep. Reload the page to wake it.",
            Self::NotResponding => "This app is not responding. Try again later.",
            Self::TimedOut => "This app took too long to respond. Try again later.",
            Self::RateLimited => "Too many requests. Try again in a minute.",
        }
    }

    pub fn json_error(self) -> &'static str {
        match self {
            Self::NotFound => "not-found",
            Self::Unavailable => "app-unavailable",
            Self::Starting => "app-starting",
            Self::Asleep => "app-asleep",
            Self::NotResponding | Self::TimedOut => "app-not-responding",
            Self::RateLimited => "rate-limit-exceeded",
        }
    }
}

pub fn answer_response(
    request_headers: &HeaderMap,
    kind: Answer,
    retry_after_override: Option<u64>,
    frame_ancestors: &str,
) -> GatewayResponse {
    let status = kind.status();
    let retry = match kind {
        Answer::Starting | Answer::Asleep => Some(retry_after_override.unwrap_or(RETRY_SECONDS)),
        _ => None,
    };
    let accepts_html = request_headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|a| a.contains("text/html"));

    let mut builder = Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if let Some(secs) = retry {
        builder = builder.header(header::RETRY_AFTER, secs.to_string());
    }

    if !accepts_html {
        let body = serde_json::json!({ "error": kind.json_error() }).to_string();
        return builder
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .body(full_body(body))
            .unwrap_or_else(|_| Response::new(empty_body()));
    }

    let csp = format!(
        "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors {frame_ancestors}"
    );
    let refresh = if kind == Answer::Starting
        && let Some(secs) = retry
    {
        format!("<meta http-equiv=\"refresh\" content=\"{secs}\">")
    } else {
        String::new()
    };
    let title = kind.title();
    let html = format!(
        "<!doctype html><meta charset=\"utf-8\">{refresh}<title>{title}</title><p>{title}</p>"
    );
    builder
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, csp)
        .body(full_body(html))
        .unwrap_or_else(|_| Response::new(empty_body()))
}

pub fn raw_status_response(status: StatusCode, retry_after: Option<u64>) -> GatewayResponse {
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONNECTION, "close");
    if let Some(secs) = retry_after {
        builder = builder.header(header::RETRY_AFTER, secs.to_string());
    }
    builder
        .body(empty_body())
        .unwrap_or_else(|_| Response::new(empty_body()))
}

pub fn raw_answer_response(kind: Answer) -> GatewayResponse {
    let retry = match kind {
        Answer::Starting | Answer::Asleep => Some(RETRY_SECONDS),
        _ => None,
    };
    raw_status_response(kind.status(), retry)
}

pub fn wakes(method: &Method, headers: &HeaderMap) -> bool {
    if *method == Method::HEAD {
        return false;
    }
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    !BOT_PATTERNS.iter().any(|p| ua.contains(p))
}

pub fn has_body(headers: &HeaderMap) -> bool {
    if headers.contains_key(header::TRANSFER_ENCODING) {
        return true;
    }
    headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .is_some_and(|n| n > 0)
}

struct CacheSlot<V> {
    cell: Arc<OnceCell<V>>,
    until: Instant,
    seq: u64,
}

struct TtlCacheInner<V> {
    entries: HashMap<String, CacheSlot<V>>,
    order: VecDeque<(String, u64)>,
    next_seq: u64,
}

impl<V> TtlCacheInner<V> {
    fn evict_to_fit(&mut self, capacity: usize) {
        while self.entries.len() >= capacity {
            let Some((oldest, seq)) = self.order.pop_front() else {
                break;
            };
            if self.entries.get(&oldest).is_some_and(|s| s.seq == seq) {
                self.entries.remove(&oldest);
            }
        }
        if self.order.len() > capacity.saturating_mul(2) {
            self.order
                .retain(|(k, seq)| self.entries.get(k).is_some_and(|s| s.seq == *seq));
        }
    }
}

pub struct TtlCache<V> {
    ttl: Duration,
    capacity: usize,
    inner: Mutex<TtlCacheInner<V>>,
}

impl<V: Clone + Send + Sync + 'static> TtlCache<V> {
    pub fn new(ttl: Duration, capacity: usize) -> Self {
        Self {
            ttl,
            capacity: capacity.max(1),
            inner: Mutex::new(TtlCacheInner {
                entries: HashMap::new(),
                order: VecDeque::new(),
                next_seq: 0,
            }),
        }
    }

    pub async fn get_or_load<F, Fut, E>(&self, key: &str, load: F) -> Result<V, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, E>>,
    {
        let now = Instant::now();
        let cell = {
            let mut inner = self.inner.lock().await;
            if let Some(slot) = inner.entries.get(key)
                && slot.until > now
            {
                slot.cell.clone()
            } else {
                inner.entries.remove(key);
                inner.evict_to_fit(self.capacity);
                let seq = inner.next_seq;
                inner.next_seq = inner.next_seq.wrapping_add(1);
                let cell = Arc::new(OnceCell::new());
                inner.order.push_back((key.to_owned(), seq));
                inner.entries.insert(
                    key.to_owned(),
                    CacheSlot {
                        cell: cell.clone(),
                        until: now + self.ttl,
                        seq,
                    },
                );
                cell
            }
        };

        match cell.get_or_try_init(load).await {
            Ok(val) => Ok(val.clone()),
            Err(err) => {
                let mut inner = self.inner.lock().await;
                if let Some(slot) = inner.entries.get(key)
                    && Arc::ptr_eq(&slot.cell, &cell)
                {
                    inner.entries.remove(key);
                }
                Err(err)
            }
        }
    }

    pub async fn forget(&self, key: &str) {
        let mut inner = self.inner.lock().await;
        inner.entries.remove(key);
    }
}

#[async_trait]
pub trait Destination: Send + Sync {
    fn key(&self) -> &str;
    async fn connect(&self) -> Result<HostEndpoint, AppHostError>;
}

enum Outcome {
    Answered(Upstream),
    Refused(Refusal),
    Unreachable,
}

pub enum RelayResult {
    Response(Response<GatewayBody>),
    Answer {
        answer: Answer,
        retry_after_seconds: Option<u64>,
    },
}

pub enum UpgradeRelayResult {
    Upgraded {
        status: StatusCode,
        headers: HeaderMap,
        upstream: hyper::upgrade::Upgraded,
        is_websocket: bool,
    },
    Response(Response<GatewayBody>),
    Answer {
        answer: Answer,
    },
}

struct WarmTracker {
    entries: HashMap<String, (Instant, u64)>,
    order: VecDeque<(String, u64)>,
    next_seq: u64,
}

impl WarmTracker {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            next_seq: 0,
        }
    }

    fn mark(&mut self, key: &str, until: Instant) {
        self.entries.remove(key);
        while self.entries.len() >= CACHE_ENTRIES {
            let Some((oldest, seq)) = self.order.pop_front() else {
                break;
            };
            if self.entries.get(&oldest).is_some_and(|&(_, s)| s == seq) {
                self.entries.remove(&oldest);
            }
        }
        let seq = self.next_seq;
        self.next_seq = self.next_seq.wrapping_add(1);
        self.order.push_back((key.to_owned(), seq));
        self.entries.insert(key.to_owned(), (until, seq));
        if self.order.len() > self.entries.len().saturating_mul(2).saturating_add(64) {
            self.order
                .retain(|(k, s)| self.entries.get(k).is_some_and(|&(_, cur)| cur == *s));
        }
    }
}

struct WakeGateGuard<'a> {
    waking: &'a std::sync::Mutex<HashMap<String, Arc<Notify>>>,
    key: String,
    gate: Arc<Notify>,
}

impl Drop for WakeGateGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.waking.lock()
            && guard
                .get(&self.key)
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.gate))
        {
            guard.remove(&self.key);
        }
        self.gate.notify_waiters();
    }
}

pub struct Relay {
    wake_budget: Duration,
    pub keepalive: Duration,
    endpoints: TtlCache<HostEndpoint>,
    warm_until: Mutex<WarmTracker>,
    waking: std::sync::Mutex<HashMap<String, Arc<Notify>>>,
    upgrade_limiter: RateLimiter,
}

impl Relay {
    pub fn new(wake_budget: Duration, keepalive: Duration) -> Self {
        Self {
            wake_budget,
            keepalive,
            endpoints: TtlCache::new(ENDPOINT_TTL, CACHE_ENTRIES),
            warm_until: Mutex::new(WarmTracker::new()),
            waking: std::sync::Mutex::new(HashMap::new()),
            upgrade_limiter: RateLimiter::new(
                UPGRADES_PER_MINUTE,
                Duration::from_secs(60),
                CACHE_ENTRIES,
            ),
        }
    }

    pub fn allow_upgrade(&self, address: &str) -> bool {
        self.upgrade_limiter.allow(address)
    }

    async fn is_warm(&self, key: &str) -> bool {
        let guard = self.warm_until.lock().await;
        guard
            .entries
            .get(key)
            .is_some_and(|&(until, _)| until > Instant::now())
    }

    async fn mark_warm(&self, key: &str) {
        let mut guard = self.warm_until.lock().await;
        guard.mark(key, Instant::now() + WARM_TTL);
    }

    async fn clear_warm(&self, key: &str) {
        let mut guard = self.warm_until.lock().await;
        guard.entries.remove(key);
    }

    fn refusal_answer(refusal: &Refusal, wake: bool) -> Answer {
        if is_waking_code(&refusal.code) {
            return if wake {
                Answer::Starting
            } else {
                Answer::Asleep
            };
        }
        if refusal.code == "upstream_timeout" {
            return Answer::TimedOut;
        }
        if refusal.code == "upstream_unreachable" || refusal.code == "internal" {
            return Answer::NotResponding;
        }
        Answer::Unavailable
    }
}

pub struct RelayRequest<'a> {
    pub method: &'a Method,
    pub path_and_query: &'a str,
    pub headers: &'a HeaderMap,
    pub client: &'a Client,
    pub request_handle: Option<&'a str>,
}

#[derive(Clone, Copy)]
struct DeliveryFlags {
    wake: bool,
    upgrade: bool,
    replayable: bool,
}

impl Relay {
    async fn attempt(
        &self,
        destination: &dyn Destination,
        req: &RelayRequest<'_>,
        flags: DeliveryFlags,
        body: Option<GatewayBody>,
    ) -> Result<Outcome, AppHostError> {
        let key = destination.key();
        let endpoint = self
            .endpoints
            .get_or_load(key, || async {
                tokio::time::timeout(CONNECT_TIMEOUT, destination.connect())
                    .await
                    .map_err(|_| AppHostError::Unavailable)?
            })
            .await?;

        let fwd_headers = upstream_headers(
            req.headers,
            req.client,
            &endpoint,
            flags.wake,
            flags.upgrade,
            req.request_handle,
        );
        let upstream = match open_upstream(
            &endpoint,
            req.method.clone(),
            req.path_and_query,
            fwd_headers,
            body,
            flags.upgrade,
        )
        .await
        {
            Ok(u) => u,
            Err(_) => return Ok(Outcome::Unreachable),
        };

        let resp_headers = match &upstream {
            Upstream::Response(res) => res.headers(),
            Upstream::Upgraded { headers, .. } => headers,
        };
        if let Some(refusal) = refusal_of(resp_headers) {
            if is_stale_endpoint_code(&refusal.code) {
                self.endpoints.forget(key).await;
            }
            if is_waking_code(&refusal.code) {
                self.clear_warm(key).await;
            }
            return Ok(Outcome::Refused(refusal));
        }

        self.mark_warm(key).await;
        Ok(Outcome::Answered(upstream))
    }

    async fn exchange(
        &self,
        destination: &dyn Destination,
        req: &RelayRequest<'_>,
        flags: DeliveryFlags,
        mut body: Option<GatewayBody>,
        deadline: Instant,
    ) -> Result<Outcome, AppHostError> {
        let mut renewed = false;
        loop {
            let attempt_body = if flags.replayable { None } else { body.take() };
            let outcome = self.attempt(destination, req, flags, attempt_body).await?;
            let Outcome::Refused(ref refusal) = outcome else {
                return Ok(outcome);
            };
            if !flags.replayable {
                return Ok(outcome);
            }
            if is_stale_endpoint_code(&refusal.code) && !renewed {
                renewed = true;
                continue;
            }
            let wait = Duration::from_secs(refusal.retry_after_seconds.unwrap_or(1).max(1));
            if !flags.wake || !is_waking_code(&refusal.code) || Instant::now() + wait >= deadline {
                return Ok(outcome);
            }
            tokio::time::sleep(wait).await;
        }
    }

    async fn deliver(
        &self,
        destination: &dyn Destination,
        req: &RelayRequest<'_>,
        flags: DeliveryFlags,
        body: Option<GatewayBody>,
    ) -> Result<Outcome, AppHostError> {
        let key = destination.key().to_owned();
        let deadline = Instant::now() + self.wake_budget;
        if !flags.wake || self.is_warm(&key).await {
            return self.exchange(destination, req, flags, body, deadline).await;
        }

        let existing_gate = self
            .waking
            .lock()
            .ok()
            .and_then(|guard| guard.get(&key).cloned());
        if let Some(gate) = existing_gate {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let _ = tokio::time::timeout(GATE_WAIT.min(remaining), gate.notified()).await;
            return self.exchange(destination, req, flags, body, deadline).await;
        }

        if !flags.replayable {
            return self.exchange(destination, req, flags, body, deadline).await;
        }

        let gate = Arc::new(Notify::new());
        if let Ok(mut guard) = self.waking.lock() {
            guard.insert(key.clone(), gate.clone());
        }
        let _gate_guard = WakeGateGuard {
            waking: &self.waking,
            key,
            gate,
        };
        self.exchange(destination, req, flags, body, deadline).await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn request(
        &self,
        method: &Method,
        path_and_query: &str,
        req_headers: &HeaderMap,
        body: GatewayBody,
        client: &Client,
        destination: &dyn Destination,
        request_handle: Option<&str>,
    ) -> Result<RelayResult, AppHostError> {
        let wake = wakes(method, req_headers);
        let replayable = !has_body(req_headers);
        let req = RelayRequest {
            method,
            path_and_query,
            headers: req_headers,
            client,
            request_handle,
        };
        let flags = DeliveryFlags {
            wake,
            upgrade: false,
            replayable,
        };
        let outcome = self
            .deliver(
                destination,
                &req,
                flags,
                if replayable { None } else { Some(body) },
            )
            .await?;
        match outcome {
            Outcome::Unreachable => Ok(RelayResult::Answer {
                answer: Answer::NotResponding,
                retry_after_seconds: None,
            }),
            Outcome::Refused(refusal) => Ok(RelayResult::Answer {
                answer: Self::refusal_answer(&refusal, wake),
                retry_after_seconds: refusal.retry_after_seconds,
            }),
            Outcome::Answered(Upstream::Response(resp)) => Ok(RelayResult::Response(resp)),
            Outcome::Answered(Upstream::Upgraded { .. }) => Ok(RelayResult::Answer {
                answer: Answer::NotResponding,
                retry_after_seconds: None,
            }),
        }
    }

    pub async fn upgrade(
        &self,
        req: RelayRequest<'_>,
        destination: &dyn Destination,
        transform_headers: impl Fn(HeaderMap) -> HeaderMap,
    ) -> UpgradeRelayResult {
        let flags = DeliveryFlags {
            wake: true,
            upgrade: true,
            replayable: true,
        };
        let outcome = match self.deliver(destination, &req, flags, None).await {
            Ok(o) => o,
            Err(AppHostError::Unavailable) => {
                return UpgradeRelayResult::Answer {
                    answer: Answer::Unavailable,
                };
            }
            Err(err) => {
                tracing::error!(error = %err, "Upgrade destination connect failed");
                return UpgradeRelayResult::Answer {
                    answer: Answer::Unavailable,
                };
            }
        };

        match outcome {
            Outcome::Unreachable => UpgradeRelayResult::Answer {
                answer: Answer::NotResponding,
            },
            Outcome::Refused(refusal) => UpgradeRelayResult::Answer {
                answer: Self::refusal_answer(&refusal, true),
            },
            Outcome::Answered(Upstream::Response(resp)) => {
                let status = resp.status();
                let mut hdrs = transform_headers(client_headers(resp.headers(), false));
                hdrs.insert(header::CONNECTION, HeaderValue::from_static("close"));
                let mut out = Response::new(resp.into_body());
                *out.status_mut() = status;
                *out.headers_mut() = hdrs;
                UpgradeRelayResult::Response(out)
            }
            Outcome::Answered(Upstream::Upgraded {
                status,
                headers,
                upgraded,
            }) => {
                let is_websocket = headers
                    .get(header::UPGRADE)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
                let out_headers = transform_headers(client_headers(&headers, true));
                UpgradeRelayResult::Upgraded {
                    status,
                    headers: out_headers,
                    upstream: upgraded,
                    is_websocket,
                }
            }
        }
    }
}

pub struct GuardedBody<G> {
    inner: Option<GatewayBody>,
    _guard: G,
    revoke_rx: Option<oneshot::Receiver<()>>,
}

impl<G> GuardedBody<G> {
    pub fn new(inner: GatewayBody, guard: G) -> Self {
        Self {
            inner: Some(inner),
            _guard: guard,
            revoke_rx: None,
        }
    }

    pub fn with_revoke(inner: GatewayBody, guard: G, revoke_rx: oneshot::Receiver<()>) -> Self {
        Self {
            inner: Some(inner),
            _guard: guard,
            revoke_rx: Some(revoke_rx),
        }
    }
}

impl<G: Unpin> Body for GuardedBody<G> {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        if let Some(rx) = self.revoke_rx.as_mut() {
            match Pin::new(rx).poll(cx) {
                Poll::Ready(Ok(())) => {
                    self.inner = None;
                    self.revoke_rx = None;
                    return Poll::Ready(Some(Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionAborted,
                        "preview revoked",
                    ))));
                }
                Poll::Ready(Err(_)) => {
                    self.revoke_rx = None;
                }
                Poll::Pending => {}
            }
        }
        match self.inner.as_mut() {
            Some(inner) => Pin::new(inner).poll_frame(cx),
            None => Poll::Ready(None),
        }
    }

    fn is_end_stream(&self) -> bool {
        self.inner.as_ref().is_none_or(Body::is_end_stream)
    }

    fn size_hint(&self) -> SizeHint {
        self.inner
            .as_ref()
            .map(Body::size_hint)
            .unwrap_or_else(|| SizeHint::with_exact(0))
    }
}
