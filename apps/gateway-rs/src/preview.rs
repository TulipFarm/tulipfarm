#![forbid(unsafe_code)]

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use http::header::{HeaderName, HeaderValue};
use http::{HeaderMap, Method, Request, Response, StatusCode, header};
use http_body_util::BodyExt;
use hyper_util::rt::TokioIo;
use rand::RngCore;
use serde::Deserialize;
use tokio::sync::{Mutex, oneshot};
use tulipfarm_apps::{
    AppHost, AppHostError, DraftServer, HostEndpoint, HostMatch, PREVIEW_SESSION_SECONDS,
    PreviewAccessResult, PreviewBuild, PreviewSession, PreviewTarget, PrivateAppMode,
    is_private_app_api_path, preview_key_of,
};
use tulipfarm_db::DbError;
use uuid::Uuid;

use crate::forward::client_headers;
use crate::http::{
    Client, GatewayBody, GatewayResponse, RateLimiter, empty_body, full_body, header_str,
    request_boundary_error,
};
use crate::private_api::{PrivateApi, handle_private_api};
use crate::relay::{
    Answer, CACHE_ENTRIES, DEFAULT_KEEPALIVE, Destination, GuardedBody, Relay, RelayRequest,
    RelayResult, UpgradeRelayResult, answer_response, raw_answer_response, raw_status_response,
};
use crate::websocket::bridge_upgraded;

pub const PREVIEW_COOKIE: &str = "__Host-tf_preview";
pub const PREVIEW_ENTER_PATH: &str = "/__tulipfarm/preview/enter";
pub const PREVIEW_CHECK_PATH: &str = "/__tulipfarm/preview/check";
const BLOCKED_MESSAGE: &str = "preview-blocked";
const EXPIRED_MESSAGE: &str = "preview-expired";
const STARTING_REFRESH_S: u64 = 5;
const ENTER_BODY_LIMIT: usize = 4_096;
const MANIFEST_CACHE_LIMIT: usize = 64;

const PAGE_STYLE: &str = "body{margin:0;padding:16px;font:14px/1.5 ui-sans-serif,system-ui,-apple-system,\"Segoe UI\",Roboto,\"Helvetica Neue\",Arial,sans-serif;color:#737373}p{margin:0}";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewFile {
    path: String,
    sha256: String,
    bytes: u64,
    content_type: String,
}

#[async_trait]
pub trait PreviewStore: Send + Sync {
    async fn redeem(&self, preview_key: &str, ticket: &str) -> Result<Option<String>, DbError>;
    async fn session(
        &self,
        preview_key: &str,
        token: &str,
    ) -> Result<Option<PreviewSession>, DbError>;
    async fn target(&self, session: &PreviewSession) -> Result<PreviewAccessResult, DbError>;
}

#[async_trait]
pub trait PreviewObjects: Send + Sync {
    async fn get_bytes(&self, key: &str) -> Result<Option<Vec<u8>>, String>;
    async fn get_stream(&self, key: &str) -> Result<Option<GatewayBody>, String>;
}

pub struct PreviewGatewayDependencies {
    pub domain: String,
    pub prefix: String,
    pub shell_origin: String,
    pub store: Arc<dyn PreviewStore>,
    pub objects: Arc<dyn PreviewObjects>,
    pub host: Arc<dyn AppHost>,
    pub private_api: Option<PrivateApi>,
    pub wake_budget: Duration,
    pub recheck_interval: Duration,
}

impl PreviewGatewayDependencies {
    pub fn new(
        domain: String,
        prefix: String,
        shell_origin: String,
        store: Arc<dyn PreviewStore>,
        objects: Arc<dyn PreviewObjects>,
        host: Arc<dyn AppHost>,
    ) -> Self {
        Self {
            domain,
            prefix,
            shell_origin,
            store,
            objects,
            host,
            private_api: None,
            wake_budget: Duration::from_secs(30),
            recheck_interval: Duration::from_secs(15),
        }
    }
}

pub fn preview_file_path(pathname: &str) -> Option<String> {
    let decoded = percent_decode(pathname)?;
    if !decoded.starts_with('/') || decoded.contains('\0') {
        return None;
    }
    let normalized = if decoded.ends_with('/') {
        format!("{decoded}index.html")
    } else {
        decoded
    };
    let segments: Vec<&str> = normalized[1..].split('/').collect();
    if segments
        .iter()
        .any(|s| s.is_empty() || *s == "." || *s == "..")
    {
        return None;
    }
    Some(segments.join("/"))
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    for hdr in headers.get_all(header::COOKIE) {
        let Ok(raw) = hdr.to_str() else {
            continue;
        };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some((k, v)) = trimmed.split_once('=')
                && k == name
            {
                return Some(v.to_owned());
            }
        }
    }
    None
}

fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&#38;"),
            '<' => out.push_str("&#60;"),
            '>' => out.push_str("&#62;"),
            '"' => out.push_str("&#34;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn page_response(
    shell_origin: &str,
    status: StatusCode,
    title: &str,
    script: Option<&str>,
    refresh_s: Option<u64>,
    extra_headers: &[(HeaderName, HeaderValue)],
) -> GatewayResponse {
    let mut nonce_bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let nonce = BASE64.encode(nonce_bytes);
    let csp = format!(
        "default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors {shell_origin}"
    );
    let refresh_tag = match refresh_s {
        Some(s) => format!("<meta http-equiv=\"refresh\" content=\"{s}\">"),
        None => String::new(),
    };
    let script_tag = match script {
        Some(s) => format!("<script nonce=\"{nonce}\">{s}</script>"),
        None => String::new(),
    };
    let escaped = escape_html(title);
    let html = format!(
        "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><style nonce=\"{nonce}\">{PAGE_STYLE}</style>{refresh_tag}<title>{escaped}</title><p>{escaped}</p>{script_tag}"
    );
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, csp)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer");
    for (k, v) in extra_headers {
        builder = builder.header(k.clone(), v.clone());
    }
    builder
        .body(full_body(html))
        .unwrap_or_else(|_| Response::new(empty_body()))
}

fn notify_script(shell_origin: &str, msg_type: &str) -> String {
    let type_json = serde_json::to_string(msg_type).unwrap_or_else(|_| "\"\"".to_owned());
    let origin_json = serde_json::to_string(shell_origin).unwrap_or_else(|_| "\"\"".to_owned());
    format!(
        "if (window.parent !== window) window.parent.postMessage({{ type: {type_json} }}, {origin_json});"
    )
}

pub fn is_allowed_draft_cookie(cookie: &str) -> bool {
    let mut parts = cookie.split(';');
    let pair = parts.next().unwrap_or("");
    let name = pair.split('=').next().unwrap_or("").trim();
    if name.len() >= 10 && name[..10].eq_ignore_ascii_case("__host-tf_") {
        return false;
    }
    !parts.any(|attr| {
        let trimmed = attr.trim_start();
        trimmed.len() >= 6
            && trimmed[..6].eq_ignore_ascii_case("domain")
            && trimmed[6..].trim_start().starts_with('=')
    })
}

pub fn filter_draft_cookies(headers: HeaderMap) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (name, value) in headers {
        let Some(name) = name else { continue };
        if name == header::SET_COOKIE {
            if let Ok(s) = value.to_str()
                && is_allowed_draft_cookie(s)
            {
                out.append(name, value);
            }
        } else {
            out.append(name, value);
        }
    }
    out
}

pub fn draft_response_headers(upstream_headers: &HeaderMap, shell_origin: &str) -> HeaderMap {
    let mut kept = filter_draft_cookies(client_headers(upstream_headers, false));
    if let Ok(frame_ancestors) = HeaderValue::from_str(&format!("frame-ancestors {shell_origin}")) {
        kept.append(header::CONTENT_SECURITY_POLICY, frame_ancestors);
    }
    kept.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    kept.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    kept.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    kept
}

fn is_safe_method(method: &Method) -> bool {
    *method == Method::GET || *method == Method::HEAD || *method == Method::OPTIONS
}

enum Access {
    Denied {
        status: StatusCode,
        title: &'static str,
    },
    Files {
        session: PreviewSession,
        mode: PrivateAppMode,
        build: Option<PreviewBuild>,
    },
    Server {
        session: PreviewSession,
        mode: PrivateAppMode,
        host: DraftServer,
    },
}

struct DraftDestination {
    app_id: Uuid,
    host_ref: String,
    key: String,
    host: Arc<dyn AppHost>,
}

#[async_trait]
impl Destination for DraftDestination {
    fn key(&self) -> &str {
        &self.key
    }

    async fn connect(&self) -> Result<HostEndpoint, AppHostError> {
        self.host.connect_host(self.app_id, &self.host_ref).await
    }
}

struct WatchGuard {
    task: tokio::task::JoinHandle<()>,
}

impl Drop for WatchGuard {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct ManifestCache {
    entries: HashMap<String, Arc<HashMap<String, PreviewFile>>>,
    order: VecDeque<String>,
}

pub struct PreviewGateway {
    domain: String,
    prefix: String,
    shell_origin: String,
    store: Arc<dyn PreviewStore>,
    objects: Arc<dyn PreviewObjects>,
    host: Arc<dyn AppHost>,
    private_api: Option<PrivateApi>,
    recheck_interval: Duration,
    check_timeout: Duration,
    manifests: Mutex<ManifestCache>,
    relay: Arc<Relay>,
    rate_limiter: RateLimiter,
}

impl PreviewGateway {
    pub fn new(deps: PreviewGatewayDependencies) -> Self {
        let check_timeout = deps.recheck_interval.min(Duration::from_secs(5));
        Self {
            domain: deps.domain.to_ascii_lowercase(),
            prefix: deps.prefix.to_ascii_lowercase(),
            shell_origin: deps.shell_origin,
            store: deps.store,
            objects: deps.objects,
            host: deps.host,
            private_api: deps.private_api,
            recheck_interval: deps.recheck_interval,
            check_timeout,
            manifests: Mutex::new(ManifestCache {
                entries: HashMap::new(),
                order: VecDeque::new(),
            }),
            relay: Arc::new(Relay::new(deps.wake_budget, DEFAULT_KEEPALIVE)),
            rate_limiter: RateLimiter::new(1_200, Duration::from_secs(60), CACHE_ENTRIES),
        }
    }

    pub fn matches_host(&self, host: Option<&str>) -> bool {
        !matches!(
            preview_key_of(host, &self.domain, &self.prefix),
            HostMatch::NotForDomain
        )
    }

    pub fn valid_preview_key(&self, host: Option<&str>) -> Option<String> {
        match preview_key_of(host, &self.domain, &self.prefix) {
            HostMatch::Matched(key) => Some(key),
            _ => None,
        }
    }

    async fn session_of(&self, headers: &HeaderMap) -> Result<Option<PreviewSession>, DbError> {
        let host = header_str(headers, "host");
        let Some(key) = self.valid_preview_key(host) else {
            return Ok(None);
        };
        let Some(token) = cookie_value(headers, PREVIEW_COOKIE) else {
            return Ok(None);
        };
        self.store.session(&key, &token).await
    }

    async fn check_access(&self, headers: &HeaderMap) -> Result<Access, DbError> {
        let Some(session) = self.session_of(headers).await? else {
            return Ok(Access::Denied {
                status: StatusCode::NOT_FOUND,
                title: "There is no app at this address",
            });
        };
        match self.store.target(&session).await? {
            PreviewAccessResult::Forbidden => Ok(Access::Denied {
                status: StatusCode::FORBIDDEN,
                title: "You can no longer open this app",
            }),
            PreviewAccessResult::NotFound => Ok(Access::Denied {
                status: StatusCode::NOT_FOUND,
                title: "There is no app at this address",
            }),
            PreviewAccessResult::Ok { mode, target } => Ok(match target {
                PreviewTarget::Files { build } => Access::Files {
                    session,
                    mode,
                    build,
                },
                PreviewTarget::Server { host } => Access::Server {
                    session,
                    mode,
                    host,
                },
            }),
        }
    }

    async fn load_manifest(
        &self,
        build: &PreviewBuild,
    ) -> Result<Option<Arc<HashMap<String, PreviewFile>>>, String> {
        {
            let cache = self.manifests.lock().await;
            if let Some(hit) = cache.entries.get(&build.build_id) {
                return Ok(Some(hit.clone()));
            }
        }
        let Some(bytes) = self.objects.get_bytes(&build.manifest_key).await? else {
            return Ok(None);
        };
        let parsed: Vec<PreviewFile> =
            serde_json::from_slice(&bytes).map_err(|e| format!("invalid manifest json: {e}"))?;
        let mut map = HashMap::with_capacity(parsed.len());
        for file in parsed {
            if file.sha256.len() != 64
                || !file
                    .sha256
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                || file.content_type.is_empty()
            {
                return Err("invalid manifest entry".to_owned());
            }
            map.insert(file.path.clone(), file);
        }
        let arc = Arc::new(map);
        let mut cache = self.manifests.lock().await;
        if cache.entries.len() >= MANIFEST_CACHE_LIMIT
            && let Some(oldest) = cache.order.pop_front()
        {
            cache.entries.remove(&oldest);
        }
        cache.order.push_back(build.build_id.clone());
        cache.entries.insert(build.build_id.clone(), arc.clone());
        Ok(Some(arc))
    }

    fn spawn_watcher(
        &self,
        headers: HeaderMap,
        host_ref: String,
        revoke_tx: oneshot::Sender<()>,
    ) -> WatchGuard {
        let store = self.store.clone();
        let domain = self.domain.clone();
        let prefix = self.prefix.clone();
        let recheck_interval = self.recheck_interval;
        let check_timeout = self.check_timeout;
        let task = tokio::spawn(async move {
            loop {
                tokio::time::sleep(recheck_interval).await;
                let still_valid = tokio::time::timeout(check_timeout, async {
                    let host = header_str(&headers, "host");
                    let HostMatch::Matched(key) = preview_key_of(host, &domain, &prefix) else {
                        return false;
                    };
                    let Some(token) = cookie_value(&headers, PREVIEW_COOKIE) else {
                        return false;
                    };
                    let Ok(Some(session)) = store.session(&key, &token).await else {
                        return false;
                    };
                    match store.target(&session).await {
                        Ok(PreviewAccessResult::Ok {
                            target:
                                PreviewTarget::Server {
                                    host: DraftServer::Ready { host_ref: current },
                                },
                            ..
                        }) => current == host_ref,
                        _ => false,
                    }
                })
                .await
                .unwrap_or(false);
                if !still_valid {
                    let _ = revoke_tx.send(());
                    break;
                }
            }
        });
        WatchGuard { task }
    }

    pub async fn handle(&self, mut req: Request<GatewayBody>, client: Client) -> GatewayResponse {
        if req.headers().get(header::UPGRADE).is_some() {
            return self.handle_upgrade(req, client).await;
        }

        if !self.rate_limiter.allow(&client.address) {
            return answer_response(req.headers(), Answer::RateLimited, None, &self.shell_origin);
        }

        let host = header_str(req.headers(), "host").map(ToOwned::to_owned);
        let Some(preview_key) = self.valid_preview_key(host.as_deref()) else {
            return page_response(
                &self.shell_origin,
                StatusCode::NOT_FOUND,
                "There is no app at this address",
                None,
                None,
                &[],
            );
        };

        if header_str(req.headers(), "sec-fetch-dest") == Some("document") {
            return page_response(
                &self.shell_origin,
                StatusCode::NOT_FOUND,
                "There is no app at this address",
                None,
                None,
                &[],
            );
        }

        if header_str(req.headers(), "service-worker") == Some("script") {
            return page_response(
                &self.shell_origin,
                StatusCode::FORBIDDEN,
                "Apps cannot install service workers",
                None,
                None,
                &[],
            );
        }

        let path = req.uri().path().to_owned();
        let method = req.method().clone();

        if method == Method::POST && path == PREVIEW_ENTER_PATH {
            return self.handle_enter(&preview_key, req).await;
        }

        if method == Method::GET && path == PREVIEW_CHECK_PATH {
            return match self.session_of(req.headers()).await {
                Ok(Some(_)) => Response::builder()
                    .status(StatusCode::NO_CONTENT)
                    .header(header::CACHE_CONTROL, "no-store")
                    .header(
                        header::CONTENT_SECURITY_POLICY,
                        format!("frame-ancestors {}", self.shell_origin),
                    )
                    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .header(header::REFERRER_POLICY, "no-referrer")
                    .body(empty_body())
                    .unwrap_or_else(|_| Response::new(empty_body())),
                Ok(None) => Response::builder()
                    .status(StatusCode::UNAUTHORIZED)
                    .header(header::CACHE_CONTROL, "no-store")
                    .header(
                        header::CONTENT_SECURITY_POLICY,
                        format!("frame-ancestors {}", self.shell_origin),
                    )
                    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .header(header::REFERRER_POLICY, "no-referrer")
                    .body(empty_body())
                    .unwrap_or_else(|_| Response::new(empty_body())),
                Err(err) => self.error_response(&err),
            };
        }

        if !is_safe_method(&method) {
            let expected_origin = format!("{}://{}", client.protocol, client.host);
            if header_str(req.headers(), "origin") != Some(expected_origin.as_str()) {
                return page_response(
                    &self.shell_origin,
                    StatusCode::FORBIDDEN,
                    "This app cannot accept requests from other sites",
                    None,
                    None,
                    &[],
                );
            }
        }

        let found = match self.check_access(req.headers()).await {
            Ok(a) => a,
            Err(err) => return self.error_response(&err),
        };

        if is_private_app_api_path(&path)
            && let Access::Files { session, mode, .. } | Access::Server { session, mode, .. } =
                &found
        {
            return handle_private_api(
                self.private_api.as_ref(),
                req,
                session,
                *mode,
                &self.shell_origin,
            )
            .await;
        }

        match found {
            Access::Denied { status, title } => {
                page_response(&self.shell_origin, status, title, None, None, &[])
            }
            Access::Server { session, host, .. } => {
                let app_id = session.app_id;
                let host_ref = match host {
                    DraftServer::Ready { host_ref } => host_ref,
                    DraftServer::Starting => {
                        let retry_hdr = (header::RETRY_AFTER, HeaderValue::from_static("5"));
                        return page_response(
                            &self.shell_origin,
                            StatusCode::SERVICE_UNAVAILABLE,
                            "This app's server is starting. This page will refresh in a few seconds.",
                            None,
                            Some(STARTING_REFRESH_S),
                            &[retry_hdr],
                        );
                    }
                    DraftServer::Failed { failure } => {
                        let title =
                            format!("This app's server could not start. {}", failure.message);
                        return page_response(
                            &self.shell_origin,
                            StatusCode::SERVICE_UNAVAILABLE,
                            &title,
                            None,
                            None,
                            &[],
                        );
                    }
                    DraftServer::Stopped => {
                        return page_response(
                            &self.shell_origin,
                            StatusCode::SERVICE_UNAVAILABLE,
                            "This app's server is stopped. Reload the app in TulipFarm to start it.",
                            None,
                            None,
                            &[],
                        );
                    }
                };

                let dest = DraftDestination {
                    app_id,
                    host_ref: host_ref.clone(),
                    key: format!("{app_id}/{host_ref}"),
                    host: self.host.clone(),
                };
                let req_headers = req.headers().clone();
                let path_and_query = req
                    .uri()
                    .path_and_query()
                    .map(|pq| pq.as_str().to_owned())
                    .unwrap_or_else(|| "/".to_owned());
                let body = std::mem::replace(req.body_mut(), empty_body());
                let forwarded = match self
                    .relay
                    .request(
                        &method,
                        &path_and_query,
                        &req_headers,
                        body,
                        &client,
                        &dest,
                        None,
                    )
                    .await
                {
                    Ok(r) => r,
                    Err(AppHostError::Unavailable) => {
                        return page_response(
                            &self.shell_origin,
                            StatusCode::SERVICE_UNAVAILABLE,
                            "The app could not be loaded. Reload it to try again.",
                            None,
                            None,
                            &[],
                        );
                    }
                    Err(err) => {
                        tracing::error!(error = %err, "Draft server request failed");
                        return page_response(
                            &self.shell_origin,
                            StatusCode::SERVICE_UNAVAILABLE,
                            "The app could not be loaded. Reload it to try again.",
                            None,
                            None,
                            &[],
                        );
                    }
                };
                match forwarded {
                    RelayResult::Answer {
                        answer,
                        retry_after_seconds,
                    } => answer_response(
                        &req_headers,
                        answer,
                        retry_after_seconds,
                        &self.shell_origin,
                    ),
                    RelayResult::Response(resp) => {
                        let status = resp.status();
                        let hdrs = draft_response_headers(resp.headers(), &self.shell_origin);
                        let (revoke_tx, revoke_rx) = oneshot::channel();
                        let guard = self.spawn_watcher(req_headers, host_ref, revoke_tx);
                        let resp_body =
                            GuardedBody::with_revoke(resp.into_body(), guard, revoke_rx)
                                .boxed_unsync();
                        let mut out = Response::new(resp_body);
                        *out.status_mut() = status;
                        *out.headers_mut() = hdrs;
                        out
                    }
                }
            }
            Access::Files { build, .. } => {
                if method != Method::GET && method != Method::HEAD {
                    return page_response(
                        &self.shell_origin,
                        StatusCode::NOT_FOUND,
                        "There is no app at this address",
                        None,
                        None,
                        &[],
                    );
                }
                let Some(build) = build else {
                    return page_response(
                        &self.shell_origin,
                        StatusCode::NOT_FOUND,
                        "This app has not been built yet",
                        None,
                        None,
                        &[],
                    );
                };
                let files = match self.load_manifest(&build).await {
                    Ok(f) => f,
                    Err(err) => {
                        tracing::error!(error = %err, "Draft manifest load failed");
                        return page_response(
                            &self.shell_origin,
                            StatusCode::SERVICE_UNAVAILABLE,
                            "The app could not be loaded. Reload it to try again.",
                            None,
                            None,
                            &[],
                        );
                    }
                };
                let rel_path = preview_file_path(&path);
                let file = rel_path
                    .as_deref()
                    .and_then(|p| files.as_ref().and_then(|m| m.get(p)));
                let Some(file) = file else {
                    return page_response(
                        &self.shell_origin,
                        StatusCode::NOT_FOUND,
                        "This file is not in the app",
                        None,
                        None,
                        &[],
                    );
                };
                let blob_key = format!("blobs/{}", file.sha256);
                let body = if method == Method::HEAD {
                    match self.objects.get_stream(&blob_key).await {
                        Ok(Some(_)) => empty_body(),
                        Ok(None) => {
                            return page_response(
                                &self.shell_origin,
                                StatusCode::NOT_FOUND,
                                "This file is not in the app",
                                None,
                                None,
                                &[],
                            );
                        }
                        Err(err) => {
                            tracing::error!(error = %err, "Draft object read failed");
                            return page_response(
                                &self.shell_origin,
                                StatusCode::SERVICE_UNAVAILABLE,
                                "The app could not be loaded. Reload it to try again.",
                                None,
                                None,
                                &[],
                            );
                        }
                    }
                } else {
                    match self.objects.get_stream(&blob_key).await {
                        Ok(Some(stream)) => stream,
                        Ok(None) => {
                            return page_response(
                                &self.shell_origin,
                                StatusCode::NOT_FOUND,
                                "This file is not in the app",
                                None,
                                None,
                                &[],
                            );
                        }
                        Err(err) => {
                            tracing::error!(error = %err, "Draft object read failed");
                            return page_response(
                                &self.shell_origin,
                                StatusCode::SERVICE_UNAVAILABLE,
                                "The app could not be loaded. Reload it to try again.",
                                None,
                                None,
                                &[],
                            );
                        }
                    }
                };
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, &file.content_type)
                    .header(header::CONTENT_LENGTH, file.bytes.to_string())
                    .header(header::CACHE_CONTROL, "no-store")
                    .header(
                        header::CONTENT_SECURITY_POLICY,
                        format!("frame-ancestors {}", self.shell_origin),
                    )
                    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .header(header::REFERRER_POLICY, "no-referrer")
                    .body(body)
                    .unwrap_or_else(|_| Response::new(empty_body()))
            }
        }
    }

    async fn handle_enter(&self, preview_key: &str, req: Request<GatewayBody>) -> GatewayResponse {
        let is_form = header_str(req.headers(), "content-type").is_some_and(|ct| {
            ct.to_ascii_lowercase()
                .starts_with("application/x-www-form-urlencoded")
        });
        if !is_form {
            return page_response(
                &self.shell_origin,
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Unsupported media type",
                None,
                None,
                &[],
            );
        }
        let limited = http_body_util::Limited::new(req.into_body(), ENTER_BODY_LIMIT);
        let collected = match limited.collect().await {
            Ok(c) => c.to_bytes(),
            Err(_) => {
                return page_response(
                    &self.shell_origin,
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Request too large",
                    None,
                    None,
                    &[],
                );
            }
        };
        let ticket = url::form_urlencoded::parse(&collected)
            .find(|(k, _)| k == "ticket")
            .map(|(_, v)| v.into_owned());
        let redeemed = match ticket {
            Some(ref t) if !t.is_empty() => match self.store.redeem(preview_key, t).await {
                Ok(r) => r,
                Err(err) => return self.error_response(&err),
            },
            _ => None,
        };
        let Some(token) = redeemed else {
            let script = notify_script(&self.shell_origin, EXPIRED_MESSAGE);
            return page_response(
                &self.shell_origin,
                StatusCode::NOT_FOUND,
                "There is no app at this address",
                Some(&script),
                None,
                &[],
            );
        };
        let cookie_val = format!(
            "{PREVIEW_COOKIE}={token}; Path=/; Max-Age={PREVIEW_SESSION_SECONDS}; Secure; HttpOnly; SameSite=None; Partitioned"
        );
        let check_json =
            serde_json::to_string(PREVIEW_CHECK_PATH).unwrap_or_else(|_| "\"\"".to_owned());
        let blocked = notify_script(&self.shell_origin, BLOCKED_MESSAGE);
        let script = format!(
            "fetch({check_json}, {{ credentials: 'same-origin' }})\n    .then(response => {{ if (!response.ok) throw new Error('blocked'); window.location.replace('/'); }})\n    .catch(() => {{ {blocked} }});"
        );
        let extra = HeaderValue::from_str(&cookie_val)
            .map(|v| vec![(header::SET_COOKIE, v)])
            .unwrap_or_default();
        page_response(
            &self.shell_origin,
            StatusCode::OK,
            "Opening app\u{2026}",
            Some(&script),
            None,
            &extra,
        )
    }

    async fn handle_upgrade(
        &self,
        mut req: Request<GatewayBody>,
        client: Client,
    ) -> GatewayResponse {
        if !self.relay.allow_upgrade(&client.address) {
            return raw_answer_response(Answer::RateLimited);
        }
        let expected_origin = format!("{}://{}", client.protocol, client.host);
        if header_str(req.headers(), "origin") != Some(expected_origin.as_str()) {
            return raw_status_response(StatusCode::FORBIDDEN, None);
        }
        let found = match self.check_access(req.headers()).await {
            Ok(a) => a,
            Err(err) => {
                tracing::error!(error = %err, "Draft upgrade access check failed");
                return raw_status_response(StatusCode::SERVICE_UNAVAILABLE, None);
            }
        };
        let (session, host_ref) = match found {
            Access::Denied { status, .. } => return raw_status_response(status, None),
            Access::Files { .. } => return raw_status_response(StatusCode::NOT_FOUND, None),
            Access::Server {
                session,
                host: DraftServer::Ready { host_ref },
                ..
            } => (session, host_ref),
            Access::Server { .. } => {
                return raw_status_response(StatusCode::SERVICE_UNAVAILABLE, None);
            }
        };
        let app_id = session.app_id;

        let dest = DraftDestination {
            app_id,
            host_ref: host_ref.clone(),
            key: format!("{app_id}/{host_ref}"),
            host: self.host.clone(),
        };
        let method = req.method().clone();
        let path_and_query = req
            .uri()
            .path_and_query()
            .map(|pq| pq.as_str().to_owned())
            .unwrap_or_else(|| "/".to_owned());
        let req_headers = req.headers().clone();

        match self
            .relay
            .upgrade(
                RelayRequest {
                    method: &method,
                    path_and_query: &path_and_query,
                    headers: &req_headers,
                    client: &client,
                    request_handle: None,
                },
                &dest,
                filter_draft_cookies,
            )
            .await
        {
            UpgradeRelayResult::Answer { answer } => raw_answer_response(answer),
            UpgradeRelayResult::Response(resp) => resp,
            UpgradeRelayResult::Upgraded {
                status,
                headers,
                upstream,
                is_websocket,
            } => {
                let keepalive = self.relay.keepalive;
                let (revoke_tx, revoke_rx) = oneshot::channel();
                let watch_guard = self.spawn_watcher(req_headers, host_ref, revoke_tx);
                let on_upgrade = hyper::upgrade::on(&mut req);
                tokio::spawn(async move {
                    let _watch = watch_guard;
                    if let Ok(client_upgraded) = on_upgrade.await {
                        bridge_upgraded(
                            TokioIo::new(client_upgraded),
                            TokioIo::new(upstream),
                            is_websocket,
                            keepalive,
                            Some(revoke_rx),
                        )
                        .await;
                    }
                });
                let mut out = Response::new(empty_body());
                *out.status_mut() = status;
                *out.headers_mut() = headers;
                out
            }
        }
    }

    fn error_response(&self, err: &DbError) -> GatewayResponse {
        if let Some(resp) = request_boundary_error(err) {
            return resp;
        }
        tracing::error!(error = %err, "Draft request failed");
        page_response(
            &self.shell_origin,
            StatusCode::SERVICE_UNAVAILABLE,
            "The app could not be loaded. Reload it to try again.",
            None,
            None,
            &[],
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_file_path_rejects_traversal_and_resolves_index() {
        assert_eq!(preview_file_path("/"), Some("index.html".to_owned()));
        assert_eq!(
            preview_file_path("/sub/"),
            Some("sub/index.html".to_owned())
        );
        assert_eq!(
            preview_file_path("/app%20v1.js"),
            Some("app v1.js".to_owned())
        );
        assert_eq!(preview_file_path("/../secret"), None);
        assert_eq!(preview_file_path("/%2e%2e/secret"), None);
        assert_eq!(preview_file_path("/a//b"), None);
        assert_eq!(preview_file_path("/bad%ZZ"), None);
    }

    #[test]
    fn filters_reserved_and_domain_draft_cookies() {
        assert!(is_allowed_draft_cookie("session=abc; Path=/; HttpOnly"));
        assert!(!is_allowed_draft_cookie("__Host-tf_preview=1; Path=/"));
        assert!(!is_allowed_draft_cookie("__HOST-TF_foo=1; Path=/"));
        assert!(!is_allowed_draft_cookie("session=abc; Domain=example.com"));
    }
}
