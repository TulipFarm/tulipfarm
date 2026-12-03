#![forbid(unsafe_code)]

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::StreamExt;
use http::{HeaderMap, HeaderValue, Response, StatusCode, header};
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Empty, Full, StreamBody};
use hyper::body::Frame;
use tokio::io::AsyncRead;
use tokio_util::io::ReaderStream;
use tulipfarm_config::ProxyMode;
use tulipfarm_db::{DbError, StorageUnavailableCode};

pub type GatewayBody = UnsyncBoxBody<Bytes, std::io::Error>;
pub type GatewayResponse = Response<GatewayBody>;

pub const MAX_BODY_BYTES: usize = 1_048_576;
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
pub const WORKSPACE_UPDATING_RETRY_SECONDS: u64 = 5;

pub fn empty_body() -> GatewayBody {
    Empty::<Bytes>::new()
        .map_err(|never| match never {})
        .boxed_unsync()
}

pub fn full_body(bytes: impl Into<Bytes>) -> GatewayBody {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed_unsync()
}

pub fn stream_body<S>(stream: S) -> GatewayBody
where
    S: futures_util::Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static,
{
    http_body_util::BodyExt::boxed_unsync(StreamBody::new(stream.map(|item| item.map(Frame::data))))
}

pub fn reader_body<R>(reader: R) -> GatewayBody
where
    R: AsyncRead + Send + Unpin + 'static,
{
    stream_body(ReaderStream::new(reader))
}

pub fn json_error_response(
    status: StatusCode,
    error: &str,
    retry_after: Option<u64>,
) -> GatewayResponse {
    let body = serde_json::json!({ "error": error }).to_string();
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if let Some(secs) = retry_after {
        builder = builder.header(header::RETRY_AFTER, secs.to_string());
    }
    builder
        .body(full_body(body))
        .unwrap_or_else(|_| Response::new(empty_body()))
}

pub fn request_boundary_error(err: &DbError) -> Option<GatewayResponse> {
    if let Some(code) = err.unavailable_code() {
        return match code {
            StorageUnavailableCode::Updating => Some(json_error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "workspace-updating",
                Some(WORKSPACE_UPDATING_RETRY_SECONDS),
            )),
            StorageUnavailableCode::Disabled => Some(json_error_response(
                StatusCode::NOT_FOUND,
                "not-found",
                None,
            )),
            _ => None,
        };
    }
    if err.is_refused_before_change() {
        return Some(json_error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "temporarily-unavailable",
            Some(1),
        ));
    }
    None
}

#[derive(Debug, Clone, Copy)]
pub struct ServerOptions {
    pub proxy_mode: ProxyMode,
    pub body_limit: usize,
    pub request_timeout: Duration,
    pub connection_timeout: Duration,
    pub keep_alive_timeout: Duration,
    pub max_requests_per_socket: usize,
}

impl ServerOptions {
    pub fn for_proxy_mode(mode: ProxyMode) -> Self {
        let proxied = mode != ProxyMode::Direct;
        Self {
            proxy_mode: mode,
            body_limit: MAX_BODY_BYTES,
            request_timeout: REQUEST_TIMEOUT,
            connection_timeout: Duration::from_secs(if proxied { 70 } else { 60 }),
            keep_alive_timeout: Duration::from_secs(if proxied { 65 } else { 5 }),
            max_requests_per_socket: 1_000,
        }
    }

    pub fn trusted_hops(&self) -> usize {
        self.proxy_mode.trusted_hops()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Client {
    pub address: String,
    pub protocol: String,
    pub host: String,
}

pub fn client_of(
    headers: &HeaderMap,
    remote_addr: SocketAddr,
    trusted_hops: usize,
    encrypted: bool,
) -> Client {
    let forwarded_for: Vec<String> = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    let mut hops = Vec::with_capacity(forwarded_for.len() + 1);
    hops.push(remote_addr.ip().to_string());
    hops.extend(forwarded_for.into_iter().rev());
    let mut hop = 0;
    while hop < hops.len().saturating_sub(1) && hop < trusted_hops {
        hop += 1;
    }
    let forwarded_proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.split(',').next_back())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let protocol = if hop > 0
        && let Some(proto) = forwarded_proto
    {
        proto.to_owned()
    } else if encrypted {
        "https".to_owned()
    } else {
        "http".to_owned()
    };
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let address = hops.get(hop).cloned().unwrap_or_default();
    Client {
        address,
        protocol,
        host,
    }
}

pub fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

pub fn set_security_defaults(headers: &mut HeaderMap) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
}

struct Window {
    count: usize,
    reset_at: Instant,
}

struct RateLimiterInner {
    entries: HashMap<String, Window>,
    order: VecDeque<String>,
}

pub struct RateLimiter {
    max: usize,
    window: Duration,
    capacity: usize,
    inner: Mutex<RateLimiterInner>,
}

impl RateLimiter {
    pub fn new(max: usize, window: Duration, capacity: usize) -> Self {
        Self {
            max,
            window,
            capacity: capacity.max(1),
            inner: Mutex::new(RateLimiterInner {
                entries: HashMap::new(),
                order: VecDeque::new(),
            }),
        }
    }

    pub fn allow(&self, key: &str) -> bool {
        let now = Instant::now();
        let Ok(mut inner) = self.inner.lock() else {
            return true;
        };
        if let Some(win) = inner.entries.get_mut(key) {
            if win.reset_at > now {
                win.count += 1;
                return win.count <= self.max;
            }
            win.count = 1;
            win.reset_at = now + self.window;
            return true;
        }
        if inner.entries.len() >= self.capacity
            && let Some(oldest) = inner.order.pop_front()
        {
            inner.entries.remove(&oldest);
        }
        inner.order.push_back(key.to_owned());
        inner.entries.insert(
            key.to_owned(),
            Window {
                count: 1,
                reset_at: now + self.window,
            },
        );
        true
    }
}
