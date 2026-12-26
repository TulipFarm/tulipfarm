mod bud;
mod conversations;
mod policy;
mod snapshot;
mod workspaces;
use anyhow::{Context, Result, ensure};
use axum::{
    Router,
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, Version, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use hyper::upgrade;
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioIo, TokioTimer},
};
#[cfg(test)]
use opentelemetry::propagation::TextMapPropagator;
use opentelemetry::{KeyValue, context::FutureExt, trace::TraceContextExt};
#[cfg(test)]
use opentelemetry_http::HeaderExtractor;
#[cfg(test)]
use opentelemetry_sdk::propagation::TraceContextPropagator;
use policy::Policy;
use std::{env, net::SocketAddr, sync::Arc, time::Instant};
use tokio::io::copy_bidirectional;
use uuid::Uuid;

struct Front {
    fallback: Option<(SocketAddr, Client<HttpConnector, Body>)>,
    policy: Policy,
}

pub async fn configure(app: Router, local: SocketAddr) -> Result<Router> {
    let fallback = if let Some(value) = env::var_os("TULIPFARM_API_FALLBACK") {
        let address = value
            .to_str()
            .and_then(|s| s.strip_prefix("http://"))
            .and_then(|s| s.strip_suffix('/').unwrap_or(s).parse::<SocketAddr>().ok())
            .context("TULIPFARM_API_FALLBACK requires an HTTP loopback IP and port")?;
        ensure!(
            address.ip().is_loopback()
                && address.port() != 0
                && address != local
                && !(local.ip().is_unspecified() && local.port() == address.port()),
            "fallback must be a different loopback listener"
        );
        Some(address)
    } else {
        None
    };
    let policy = Policy::configured()?;
    let mut app = app;
    if let Some(address) = fallback {
        let origin = policy.web_origin.to_str()?;
        let auth = snapshot::load(address, snapshot::AUTH_CONFIG, None, snapshot::auth).await?;
        let guide = snapshot::load(
            address,
            snapshot::GUIDE_CONFIG,
            Some(origin),
            snapshot::guide,
        )
        .await?;
        app = snapshot::register(app, snapshot::AUTH, auth);
        app = snapshot::register(app, snapshot::GUIDE, guide);
    }
    if let Some(address) = fallback
        && tulipfarm_config::isolated_storage_enabled(&env::vars().collect())?
    {
        let collection = workspaces::Collection::new(address, &policy)?;
        return Ok(router(app, fallback, policy).layer(axum::Extension(Arc::new(collection))));
    }
    Ok(router(app, fallback, policy))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EntryRoute {
    Detail,
    LastUsed,
    Membership,
}

impl EntryRoute {
    fn label(self) -> &'static str {
        match self {
            Self::Detail => "/v1/workspaces/:slug",
            Self::LastUsed => "/v1/workspaces/:slug/last-used",
            Self::Membership => "/v1/workspaces/:workspaceId/governance/me",
        }
    }
}

fn entry_route(method: &Method, path: &str) -> Option<EntryRoute> {
    let mut parts = path.strip_prefix("/v1/workspaces/")?.split('/');
    parts.next().filter(|part| !part.is_empty())?;
    match (method, parts.next(), parts.next(), parts.next()) {
        (&Method::GET | &Method::HEAD, None, None, None) => Some(EntryRoute::Detail),
        (&Method::PUT, Some("last-used"), None, None) => Some(EntryRoute::LastUsed),
        (&Method::GET | &Method::HEAD, Some("governance"), Some("me"), None) => {
            Some(EntryRoute::Membership)
        }
        _ => None,
    }
}

#[derive(Clone, Copy)]
enum ConversationRoute {
    Native(tulipfarm_workspaces::ConversationRead),
    Messages,
}

fn conversation_route(method: &Method, path: &str) -> Option<ConversationRoute> {
    use tulipfarm_workspaces::ConversationRead;
    if !matches!(*method, Method::GET | Method::HEAD) {
        return None;
    }
    let rest = path.strip_prefix("/v1/workspaces/")?;
    let mut parts = rest.split('/');
    let (Some(workspace), Some("conversations"), Some(chat)) =
        (parts.next(), parts.next(), parts.next())
    else {
        return None;
    };
    if workspace.is_empty() || chat.is_empty() {
        return None;
    }
    match (parts.next(), parts.next()) {
        (None, None) => Some(ConversationRoute::Native(ConversationRead::Detail)),
        (Some("plans"), None) => Some(ConversationRoute::Native(ConversationRead::Plans)),
        (Some("messages"), None) => Some(ConversationRoute::Messages),
        _ => None,
    }
}

fn router(app: Router, fallback: Option<SocketAddr>, policy: Policy) -> Router {
    let fallback = fallback.map(|address| {
        let mut connector = HttpConnector::new();
        connector.set_nodelay(true);
        let client = Client::builder(TokioExecutor::new())
            .retry_canceled_requests(false)
            .pool_timer(TokioTimer::new())
            .pool_max_idle_per_host(16)
            .build(connector);
        (address, client)
    });
    Router::new()
        .fallback_service(app)
        .layer(middleware::from_fn_with_state(
            Arc::new(Front { fallback, policy }),
            record,
        ))
}

async fn record(State(front): State<Arc<Front>>, mut request: Request, next: Next) -> Response {
    let start = Instant::now();
    let id = Uuid::new_v4();
    let value = HeaderValue::from_maybe_shared(id.to_string());
    if let Ok(value) = &value {
        request.headers_mut().insert("x-request-id", value.clone());
    }
    let policy = &front.policy;
    let ip = policy.client_ip(&request);
    let metrics = request
        .extensions()
        .get::<Arc<tulipfarm_telemetry::TelemetryReporter>>()
        .cloned();
    let method = request.method().clone();
    request.headers_mut().remove(workspaces::HEADER);
    if matches!(
        request.uri().path(),
        snapshot::AUTH_CONFIG | snapshot::GUIDE_CONFIG | snapshot::GUIDE_ORIGIN
    ) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let workspace_request = front.fallback.is_some()
        && request.uri().path() == workspaces::PATH
        && matches!(method, Method::GET | Method::HEAD | Method::POST)
        && policy.matches_host(&request, true);
    let collection = request
        .extensions()
        .get::<Arc<workspaces::Collection>>()
        .cloned();
    let native = policy.native(&request, front.fallback.is_some());
    let entry = entry_route(&method, request.uri().path());
    let guide_policy = !native
        && front.fallback.is_some()
        && request.uri().path() == snapshot::GUIDE
        && matches!(method, Method::GET | Method::HEAD)
        && policy.matches_host(&request, true);
    let conversation = conversation_route(&method, request.uri().path());
    let bud = bud::matches(&method, request.uri().path());
    let route = match (native, request.uri().path()) {
        _ if workspace_request => workspaces::PATH,
        (true, "/") => "/",
        (true, "/v1/health") => "/v1/health",
        (true, "/v1/health/live") => "/v1/health/live",
        (true, snapshot::AUTH) => snapshot::AUTH,
        (_, snapshot::GUIDE) if native || guide_policy => snapshot::GUIDE,
        _ if bud => bud::LABEL,
        _ => entry.map_or_else(|| conversations::label(conversation), EntryRoute::label),
    };
    let label = method.as_str();
    let context = metrics
        .as_ref()
        .and_then(|metrics| metrics.http_span(label, route, request.headers()));
    let dispatch = async {
        if native {
            (policy.respond(request, ip, next).await, "rust")
        } else if let Some((address, client)) = &front.fallback {
            if bud || conversation.is_some() {
                let collection = collection.as_deref();
                let mut response = match conversation {
                    Some(read) => conversations::respond(collection, request, ip, read).await,
                    None => bud::respond(collection, request, ip).await,
                };
                policy.decorate(&mut response);
                response.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/json; charset=utf-8"),
                );
                if method == Method::HEAD {
                    *response.body_mut() = Body::empty();
                }
                return (response, "rust");
            }
            if workspace_request || (entry.is_some() && policy.matches_host(&request, true)) {
                let mut response = if let Some(collection) = collection {
                    *request.method_mut() = if method == Method::HEAD {
                        Method::GET
                    } else {
                        method.clone()
                    };
                    collection
                        .handle(client.clone(), request, ip, context.as_ref(), entry)
                        .await
                } else {
                    let mut response = (
                        StatusCode::SERVICE_UNAVAILABLE,
                        axum::Json(serde_json::json!({"error":"Workspace storage is unavailable"})),
                    )
                        .into_response();
                    policy.decorate(&mut response);
                    response
                };
                if method == Method::HEAD {
                    *response.body_mut() = Body::empty();
                }
                return (response, "rust");
            }
            if guide_policy {
                let mut check = Request::new(Body::empty());
                *check.method_mut() = method.clone();
                *check.uri_mut() = Uri::from_static(snapshot::GUIDE_ORIGIN);
                *check.headers_mut() = request.headers().clone();
                check.headers_mut().remove(header::CONTENT_LENGTH);
                check.headers_mut().remove(header::ACCEPT_ENCODING);
                let mut response =
                    match forward(client.clone(), *address, check, ip, context.as_ref()).await {
                        Ok(admission) if admission.status() == StatusCode::NO_CONTENT => {
                            let mut response = next.run(request).await;
                            let (mut parts, _) = admission.into_parts();
                            parts.headers.remove(header::CONTENT_LENGTH);
                            parts.headers.remove(header::CONTENT_TYPE);
                            response.headers_mut().extend(parts.headers);
                            response
                        }
                        Ok(denial) => denial,
                        Err(status) => status.into_response(),
                    };
                response
                    .headers_mut()
                    .remove(header::ACCESS_CONTROL_ALLOW_CREDENTIALS);
                return (response, "rust");
            }
            match forward(client.clone(), *address, request, ip, context.as_ref()).await {
                Ok(response) => (response, "typescript"),
                Err(status) => {
                    let mut response = status.into_response();
                    policy.decorate(&mut response);
                    (response, "rust")
                }
            }
        } else {
            (next.run(request).await, "rust")
        }
    };
    let (mut response, owner) = match &context {
        Some(cx) => dispatch.with_context(cx.clone()).await,
        None => dispatch.await,
    };
    let elapsed = start.elapsed();
    let status = response.status().as_u16();
    if let Ok(value) = value {
        response.headers_mut().insert("x-request-id", value);
    }
    if let Some(metrics) = metrics {
        let outcome = if response.status().is_server_error() {
            "error"
        } else {
            "ok"
        };
        metrics.record_http_request_duration(label, route, status, elapsed);
        metrics.record_operation_duration(route, outcome, elapsed.as_secs_f64() * 1000.0);
    }
    let _guard = context.as_ref().map(|cx| {
        let span = cx.span();
        span.set_attribute(KeyValue::new("route_owner", owner));
        span.set_attribute(KeyValue::new("request_id", id.to_string()));
        cx.clone().attach()
    });
    tracing::info!(
        target: "http.access",
        event = "api.request",
        method = label,
        route,
        request_id = %id,
        route_owner = owner,
        status,
        headers_us = elapsed.as_micros() as u64,
    );
    if let Some(cx) = context {
        tulipfarm_telemetry::finish_http_span(cx, response.status());
    }
    response
}

fn strip_hop_headers(headers: &mut HeaderMap) -> bool {
    let mut websocket = headers
        .get(header::UPGRADE)
        .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket"));
    let named: Vec<_> = headers
        .get_all(header::CONNECTION)
        .iter()
        .flat_map(|v| v.as_bytes().split(|b| *b == b','))
        .filter_map(|token| HeaderName::from_bytes(token.trim_ascii()).ok())
        .collect();
    websocket &= named.contains(&header::UPGRADE);
    for name in named {
        headers.remove(name);
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        headers.remove(name);
    }
    websocket
}

fn websocket_headers(headers: &mut HeaderMap) {
    headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
    headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
}

async fn forward(
    client: Client<HttpConnector, Body>,
    address: SocketAddr,
    mut request: Request,
    ip: std::net::IpAddr,
    context: Option<&opentelemetry::Context>,
) -> Result<Response, StatusCode> {
    if request.method() == Method::CONNECT {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    let path = request
        .uri()
        .path_and_query()
        .cloned()
        .ok_or(StatusCode::BAD_REQUEST)?;
    *request.uri_mut() = Uri::builder()
        .scheme("http")
        .authority(address.to_string())
        .path_and_query(path)
        .build()
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    *request.version_mut() = Version::HTTP_11;
    let host = request
        .headers_mut()
        .remove(header::HOST)
        .ok_or(StatusCode::BAD_REQUEST)?;
    let request_id = request.headers_mut().remove("x-request-id");
    let downstream = if strip_hop_headers(request.headers_mut()) && request.method() == Method::GET
    {
        websocket_headers(request.headers_mut());
        Some(upgrade::on(&mut request))
    } else {
        None
    };
    request.headers_mut().insert(header::HOST, host);
    request.headers_mut().insert(
        "x-forwarded-for",
        HeaderValue::from_str(&ip.to_string()).map_err(|_| StatusCode::BAD_REQUEST)?,
    );
    if let Some(id) = request_id {
        request.headers_mut().insert("x-request-id", id);
    }
    if let Some(cx) = context {
        tulipfarm_telemetry::inject_http_context(cx, request.headers_mut());
    }
    request.extensions_mut().clear();
    let mut response = client
        .request(request)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let websocket = strip_hop_headers(response.headers_mut());
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        let downstream = downstream
            .filter(|_| websocket)
            .ok_or(StatusCode::BAD_GATEWAY)?;
        websocket_headers(response.headers_mut());
        let upstream = upgrade::on(&mut response);
        tokio::spawn(async move {
            if let Ok((a, b)) = tokio::try_join!(downstream, upstream) {
                let _ = copy_bidirectional(&mut TokioIo::new(a), &mut TokioIo::new(b)).await;
            }
        });
    }
    Ok(response.map(Body::new))
}

#[cfg(test)]
mod tests {
    fn conversation_label(method: &axum::http::Method, path: &str) -> &'static str {
        super::conversations::label(super::conversation_route(method, path))
    }
    use super::*;
    use axum::routing::get;
    use std::time::Duration;
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        net::{TcpListener, TcpStream},
        time::timeout,
    };

    const LIMIT: Duration = Duration::from_secs(5);

    #[test]
    fn only_conversation_reads_receive_fixed_timing_labels() -> Result<()> {
        let path = "/v1/workspaces/w/conversations/c";
        let template = "/v1/workspaces/:workspaceId/conversations/:chatId";
        for suffix in ["", "/messages", "/plans"] {
            let uri = format!("{path}{suffix}?before=cursor").parse::<Uri>()?;
            assert_eq!(
                conversation_label(&Method::GET, uri.path()),
                format!("{template}{suffix}")
            );
            assert_eq!(conversation_label(&Method::POST, uri.path()), "fallback");
            assert_eq!(
                conversation_label(&Method::HEAD, uri.path()),
                conversation_label(&Method::GET, uri.path())
            );
            assert!(entry_route(&Method::GET, uri.path()).is_none());
        }
        for other in [
            "/v1/workspaces//conversations/c",
            "/v1/workspaces/w/conversations/",
            "/v1/workspaces/w/conversations/c/events",
            "/v1/workspaces/w/conversations/c/messages/pages",
            "/v1/workspaces/w/conversations/c/plans/",
        ] {
            assert_eq!(conversation_label(&Method::GET, other), "fallback");
        }
        Ok(())
    }

    #[test]
    fn only_the_bud_read_is_native() {
        let path = "/v1/workspaces/w/bud";
        assert!(bud::matches(&Method::GET, path));
        assert!(bud::matches(&Method::HEAD, path));
        assert!(!bud::matches(&Method::POST, path));
        for other in [
            "/v1/workspaces//bud",
            "/v1/workspaces/bud",
            "/v1/workspaces/w/bud/",
            "/v1/workspaces/w/bud/onboarding",
            "/v1/workspaces/w/x/bud",
        ] {
            assert!(!bud::matches(&Method::GET, other), "{other}");
        }
    }

    async fn fixture() -> Result<(SocketAddr, TcpListener, reqwest::Client)> {
        start(Policy::new("direct", None, "https://web.example", 300)?).await
    }

    async fn hosted(max: u32) -> Result<(SocketAddr, TcpListener, reqwest::Client)> {
        start(Policy::new(
            "reverse-proxy",
            Some("https://api.tulipfarm.ai"),
            "https://web.example",
            max,
        )?)
        .await
    }

    async fn start(policy: Policy) -> Result<(SocketAddr, TcpListener, reqwest::Client)> {
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        let front = TcpListener::bind("127.0.0.1:0").await?;
        let addr = front.local_addr()?;
        let app = Router::new()
            .route("/", get(|| async { "native" }))
            .route("/v1/health", get(|| async { "ready" }))
            .route("/v1/health/live", get(|| async { "live" }));
        let app = router(app, Some(upstream.local_addr()?), policy);
        tokio::spawn(async move {
            axum::serve(
                front,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(LIMIT)
            .build()?;
        Ok((addr, upstream, client))
    }

    async fn head(stream: &mut BufReader<TcpStream>) -> Result<String> {
        let mut text = String::new();
        while !text.ends_with("\r\n\r\n") {
            ensure!(stream.read_line(&mut text).await? != 0, "incomplete head");
        }
        Ok(text)
    }

    #[tokio::test]
    async fn missing_storage_never_forwards_workspace_operations() -> Result<()> {
        let (addr, upstream, client) = fixture().await?;
        for (method, path) in [
            (Method::GET, "/v1/workspaces"),
            (Method::POST, "/v1/workspaces"),
            (Method::GET, "/v1/workspaces/demo"),
            (Method::HEAD, "/v1/workspaces/demo"),
            (Method::PUT, "/v1/workspaces/demo/last-used"),
            (Method::GET, "/v1/workspaces/id/governance/me"),
            (Method::GET, "/v1/workspaces/id/bud"),
            (Method::HEAD, "/v1/workspaces/id/bud"),
        ] {
            let send = client
                .request(method, format!("http://{addr}{path}"))
                .send();
            tokio::select! {
                result = send => assert_eq!(result?.status(), StatusCode::SERVICE_UNAVAILABLE),
                _ = upstream.accept() => anyhow::bail!("forwarded {path}"),
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn fallback_injects_current_trace_after_hop_header_cleanup() -> Result<()> {
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        let addr = upstream.local_addr()?;
        let parent = "00-11111111111111111111111111111111-2222222222222222-01";
        let mut headers = HeaderMap::new();
        headers.insert("traceparent", HeaderValue::from_static(parent));
        let cx = TraceContextPropagator::new().extract(&HeaderExtractor(&headers));
        let request = Request::builder()
            .uri("/health/live")
            .header("host", "localhost")
            .header("connection", "traceparent")
            .header("traceparent", "stale")
            .header("tracestate", "old=value")
            .body(Body::empty())?;
        let client = Client::builder(TokioExecutor::new()).build_http();
        let send = forward(client, addr, request, addr.ip(), Some(&cx));
        let receive = async {
            let mut stream = BufReader::new(upstream.accept().await?.0);
            let text = head(&mut stream).await?;
            stream
                .get_mut()
                .write_all(b"HTTP/1.1 204 No Content\r\n\r\n")
                .await?;
            Ok::<_, anyhow::Error>(text)
        };
        let (response, text) = timeout(LIMIT, async { tokio::join!(send, receive) }).await?;
        assert_eq!(
            response.map_err(|s| anyhow::anyhow!("{s}"))?.status(),
            StatusCode::NO_CONTENT
        );
        let text = text?;
        assert!(text.contains(&format!("traceparent: {parent}\r\n")));
        assert!(!text.contains("old=value"));
        Ok(())
    }

    #[tokio::test]
    async fn method_fallback_preserves_headers_cookies_and_query() -> Result<()> {
        let (addr, upstream, client) = fixture().await?;
        let url = format!("http://{addr}/?q=a%2Fb&q=2");
        assert_eq!(client.get(&url).send().await?.text().await?, "native");
        let send = client
            .post(url)
            .header("cookie", "a=1; b=2")
            .header("connection", "x-hop, X-Request-Id, Host")
            .header("x-forwarded-for", "192.0.2.1")
            .header("x-hop", "discard")
            .header("x-request-id", "client")
            .send();
        let serve = async {
            let mut peer = BufReader::new(upstream.accept().await?.0);
            let request = head(&mut peer).await?;
            assert!(request.starts_with("POST /?q=a%2Fb&q=2 HTTP/1.1\r\n"));
            assert!(request.contains(&format!("host: {addr}\r\n")));
            assert!(request.contains("x-forwarded-for: 127.0.0.1\r\n"));
            assert!(request.contains("cookie: a=1; b=2\r\n"));
            assert!(!request.contains("discard"));
            peer.write_all(
                b"HTTP/1.1 201 Created\r\nConnection: x-private\r\nX-Private: drop\r\n\
                  Set-Cookie: a=3; Path=/\r\nSet-Cookie: b=4; HttpOnly\r\n\
                  X-End: keep\r\nContent-Length: 2\r\n\r\nok",
            )
            .await?;
            Ok::<_, anyhow::Error>(request)
        };
        let (response, request) = timeout(LIMIT, async { tokio::join!(send, serve) }).await?;
        let response = response?;
        assert_eq!(response.status(), StatusCode::CREATED);
        let headers = response.headers();
        let id = headers["x-request-id"].to_str()?;
        Uuid::parse_str(id)?;
        assert!(request?.contains(&format!("x-request-id: {id}\r\n")));
        assert!(!headers.contains_key("allow"));
        assert!(!headers.contains_key("x-private"));
        assert_eq!(headers["x-end"], "keep");
        let cookies: Vec<_> = headers.get_all("set-cookie").iter().collect();
        assert_eq!(cookies, ["a=3; Path=/", "b=4; HttpOnly"]);
        assert_eq!(response.text().await?, "ok");
        Ok(())
    }

    #[tokio::test]
    async fn site_root_preserves_host_and_one_trusted_hop() -> Result<()> {
        let (addr, upstream, client) = hosted(1).await?;
        let send = client
            .get(format!("http://{addr}/"))
            .header("host", "site.example:443")
            .header("x-forwarded-for", "192.0.2.1, 198.51.100.2")
            .header("x-forwarded-proto", "https")
            .header("connection", "x-forwarded-for")
            .send();
        let serve = async {
            let mut peer = BufReader::new(upstream.accept().await?.0);
            let request = head(&mut peer).await?;
            assert!(request.contains("host: site.example:443\r\n"));
            assert!(request.contains("x-forwarded-for: 198.51.100.2\r\n"));
            assert!(request.contains("x-forwarded-proto: https\r\n"));
            peer.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 4\r\n\r\nsite")
                .await?;
            Ok::<_, anyhow::Error>(())
        };
        let (response, served) = timeout(LIMIT, async { tokio::join!(send, serve) }).await?;
        served?;
        let response = response?;
        assert!(
            !response
                .headers()
                .contains_key("access-control-allow-origin")
        );
        assert_eq!(response.text().await?, "site");
        Ok(())
    }

    #[tokio::test]
    async fn diagnostics_limit_by_rightmost_subnet_and_leave_liveness_available() -> Result<()> {
        let (addr, _upstream, client) = hosted(300).await?;
        let get = |path: &str, ip: &str| {
            client
                .get(format!("http://{addr}{path}"))
                .header("host", "API.tulipfarm.ai:443")
                .header("x-forwarded-for", ip)
        };
        for i in 1..=6 {
            let ip = format!("192.0.2.{i}, 2001:db8::{i}");
            assert_eq!(get("/v1/health", &ip).send().await?.text().await?, "ready");
        }
        let blocked = get("/v1/health?q=1", "2001:db8::7").send().await?;
        assert_eq!(blocked.status(), 429);
        assert!(blocked.headers()["retry-after"].to_str()?.parse::<u64>()? > 0);
        assert_eq!(blocked.headers()["x-frame-options"], "DENY");
        assert_eq!(
            blocked.headers()["access-control-allow-origin"],
            "https://web.example"
        );
        assert_eq!(blocked.text().await?, r#"{"error":"rate-limit-exceeded"}"#);
        assert_eq!(
            get("/v1/health", "2001:db8:1::1").send().await?.status(),
            200
        );
        assert_eq!(get("/", "2001:db8::7").send().await?.status(), 200);
        assert_eq!(
            client
                .get(format!("http://{addr}/v1/health/live"))
                .header("host", "10.0.1.5:3001")
                .send()
                .await?
                .text()
                .await?,
            "live"
        );
        Ok(())
    }

    #[tokio::test]
    async fn native_preflight_and_readiness_share_general_budget() -> Result<()> {
        let (addr, _upstream, client) = hosted(1).await?;
        let send = |method, path: &str| {
            client
                .request(method, format!("http://{addr}{path}"))
                .header("host", "api.tulipfarm.ai")
                .header("origin", "https://web.example")
                .header("access-control-request-method", "GET")
                .send()
        };
        let response = send(Method::OPTIONS, "/").await?;
        assert_eq!(response.status(), 204);
        assert_eq!(response.headers()["access-control-max-age"], "600");
        assert_eq!(send(Method::GET, "/v1/health").await?.status(), 429);
        assert_eq!(send(Method::HEAD, "/").await?.status(), 429);
        assert_eq!(send(Method::GET, "/v1/health/live").await?.status(), 200);
        Ok(())
    }

    #[tokio::test]
    async fn streams_upload_before_client_finishes() -> Result<()> {
        let (addr, upstream, _) = fixture().await?;
        timeout(LIMIT, async {
            let mut client = BufReader::new(TcpStream::connect(addr).await?);
            client
                .write_all(b"PUT /upload HTTP/1.1\r\nHost: local\r\nContent-Length: 6\r\n\r\nabc")
                .await?;
            let mut peer = BufReader::new(upstream.accept().await?.0);
            assert!(head(&mut peer).await?.starts_with("PUT /upload HTTP/1.1"));
            let mut part = [0; 3];
            peer.read_exact(&mut part).await?;
            assert_eq!(&part, b"abc");
            client.write_all(b"def").await?;
            peer.read_exact(&mut part).await?;
            assert_eq!(&part, b"def");
            peer.write_all(b"HTTP/1.1 204 No Content\r\n\r\n").await?;
            assert!(head(&mut client).await?.starts_with("HTTP/1.1 204"));
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn streams_error_response_without_retry() -> Result<()> {
        let (addr, upstream, client) = fixture().await?;
        let send = tokio::spawn(client.get(format!("http://{addr}/download")).send());
        timeout(LIMIT, async {
            let mut peer = BufReader::new(upstream.accept().await?.0);
            assert!(head(&mut peer).await?.starts_with("GET /download HTTP/1.1"));
            peer.write_all(
                b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 4\r\nRetry-After: 0\r\n\r\n\xff",
            )
            .await?;
            let mut response = send.await??;
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(response.headers()["retry-after"], "0");
            assert_eq!(response.chunk().await?.context("missing byte")?[..], [255]);
            peer.write_all(b"end").await?;
            assert_eq!(response.bytes().await?[..], *b"end");
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn streams_sse_before_upstream_finishes() -> Result<()> {
        let (addr, upstream, client) = fixture().await?;
        let send = tokio::spawn(client.get(format!("http://{addr}/events")).send());
        timeout(LIMIT, async {
            let mut peer = BufReader::new(upstream.accept().await?.0);
            assert!(head(&mut peer).await?.starts_with("GET /events HTTP/1.1"));
            peer.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\
                  Transfer-Encoding: chunked\r\n\r\n9\r\ndata: 1\n\n\r\n",
            )
            .await?;
            let mut response = send.await??;
            assert_eq!(response.headers()["content-type"], "text/event-stream");
            let mut first = Vec::new();
            while first.len() < 9 {
                first.extend(response.chunk().await?.context("missing event")?);
            }
            assert_eq!(first, b"data: 1\n\n");
            peer.write_all(b"9\r\ndata: 2\n\n\r\n0\r\n\r\n").await?;
            assert_eq!(response.text().await?, "data: 2\n\n");
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn tunnels_websocket_frames_in_both_directions() -> Result<()> {
        let (addr, upstream, client) = fixture().await?;
        let request = client
            .get(format!("http://{addr}/socket"))
            .header("connection", "keep-alive, Upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13")
            .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==");
        let send = tokio::spawn(request.send());
        timeout(LIMIT, async {
            let mut peer = BufReader::new(upstream.accept().await?.0);
            let request = head(&mut peer).await?;
            assert!(request.contains("connection: Upgrade\r\n"));
            assert!(request.contains("upgrade: websocket\r\n"));
            assert!(request.contains("sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n"));
            peer.write_all(
                b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n\
                  Upgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n",
            )
            .await?;
            let response = send.await??;
            assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);
            assert_eq!(response.headers()["upgrade"], "websocket");
            assert_eq!(
                response.headers()["sec-websocket-accept"],
                "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
            );
            let mut socket = response.upgrade().await?;
            let frame = b"\x81\x82\x01\x02\x03\x04ik";
            socket.write_all(frame).await?;
            let mut received = [0; 8];
            peer.read_exact(&mut received).await?;
            assert_eq!(&received, frame);
            peer.write_all(b"\x81\x02hi").await?;
            socket.read_exact(&mut received[..4]).await?;
            assert_eq!(&received[..4], b"\x81\x02hi");
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn dropped_upstream_does_not_replay_post() -> Result<()> {
        let (addr, upstream, client) = fixture().await?;
        let request = client.post(format!("http://{addr}/write")).body("once");
        let mut send = tokio::spawn(request.send());
        timeout(LIMIT, async {
            let mut peer = BufReader::new(upstream.accept().await?.0);
            assert!(head(&mut peer).await?.starts_with("POST /write HTTP/1.1"));
            let mut body = [0; 4];
            peer.read_exact(&mut body).await?;
            assert_eq!(&body, b"once");
            drop(peer);
            tokio::select! {
                biased;
                _ = upstream.accept() => anyhow::bail!("unexpected second attempt"),
                response = &mut send => {
                    let response = response??;
                    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
                    Uuid::parse_str(response.headers()["x-request-id"].to_str()?)?;
                    assert_eq!(response.headers()["cache-control"], "no-store");
                },
            }
            Ok(())
        })
        .await?
    }
}
