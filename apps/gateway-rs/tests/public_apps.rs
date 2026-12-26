#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use bytes::Bytes;
use http::{HeaderMap, Method, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use sha1::{Digest, Sha1};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, watch};
use tulipfarm_apps::{
    AppHost, AppHostError, AppRoute, AppRouteKind, AppRouteStatus, CurrentAppRoute, HostEndpoint,
    LiveAppRequest, PreviewAccessResult, PreviewSession, PreviewTarget, PrivateAppMode,
};
use tulipfarm_config::ProxyMode;
use tulipfarm_db::DbError;
use tulipfarm_gateway::gateway::{Gateway, GatewayOptions, Identity};
use tulipfarm_gateway::http::{GatewayBody, ServerOptions, empty_body, full_body};
use tulipfarm_gateway::live_requests::{LiveRequestStore, ServedApp};
use tulipfarm_gateway::preview::{PreviewGatewayDependencies, PreviewObjects, PreviewStore};
use tulipfarm_gateway::public_apps::{
    LiveRequestsConfig, PublicAppsDependencies, ReleaseFiles, RouteLookup, StaticFile,
};
use uuid::Uuid;

const HOST: &str = "acme-api.apps.tulipfarm.test";
const BROWSER: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15";

fn workspace_id() -> Uuid {
    Uuid::from_u128(0x11111111_1111_4111_8111_111111111111)
}
fn app_id() -> Uuid {
    Uuid::from_u128(0x22222222_2222_4222_8222_222222222222)
}
fn release_id() -> Uuid {
    Uuid::from_u128(0x44444444_4444_4444_8444_444444444444)
}

struct UpstreamState {
    running: AtomicBool,
    never_ready: AtomicBool,
    wakes: AtomicUsize,
    requests: AtomicUsize,
    keys: Mutex<HashSet<String>>,
    seen: Mutex<Vec<HeaderMap>>,
}

async fn spawn_sandbox(
    running: bool,
    never_ready: bool,
) -> Result<(String, Arc<UpstreamState>, watch::Sender<bool>), Box<dyn std::error::Error>> {
    let mut keys = HashSet::new();
    keys.insert("key-1".to_owned());
    let state = Arc::new(UpstreamState {
        running: AtomicBool::new(running),
        never_ready: AtomicBool::new(never_ready),
        wakes: AtomicUsize::new(0),
        requests: AtomicUsize::new(0),
        keys: Mutex::new(keys),
        seen: Mutex::new(Vec::new()),
    });

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let (stop_tx, mut stop_rx) = watch::channel(false);

    let st = state.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = tokio::select! {
                res = listener.accept() => match res {
                    Ok(v) => v,
                    Err(_) => break,
                },
                _ = stop_rx.changed() => break,
            };
            let st_conn = st.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |mut req: Request<Incoming>| {
                    let st_req = st_conn.clone();
                    async move {
                        st_req.requests.fetch_add(1, Ordering::SeqCst);
                        st_req.seen.lock().await.push(req.headers().clone());

                        let key_ok = req
                            .headers()
                            .get("x-spawnbox-key")
                            .and_then(|v| v.to_str().ok())
                            .is_some_and(|k| {
                                st_req
                                    .keys
                                    .try_lock()
                                    .map(|g| g.contains(k))
                                    .unwrap_or(false)
                            });
                        let target_ok = req
                            .headers()
                            .get("x-spawnbox-target")
                            .and_then(|v| v.to_str().ok())
                            == Some(&app_id().to_string());

                        let refused = if !key_ok {
                            Some(("unauthorized", StatusCode::UNAUTHORIZED))
                        } else if !target_ok {
                            Some(("forbidden", StatusCode::SERVICE_UNAVAILABLE))
                        } else if !st_req.running.load(Ordering::SeqCst) {
                            if req
                                .headers()
                                .get("x-spawnbox-wake")
                                .and_then(|v| v.to_str().ok())
                                == Some("never")
                            {
                                Some(("sandbox_paused", StatusCode::SERVICE_UNAVAILABLE))
                            } else if st_req.never_ready.load(Ordering::SeqCst) {
                                Some(("not_ready", StatusCode::SERVICE_UNAVAILABLE))
                            } else {
                                st_req.wakes.fetch_add(1, Ordering::SeqCst);
                                tokio::time::sleep(Duration::from_millis(120)).await;
                                st_req.running.store(true, Ordering::SeqCst);
                                None
                            }
                        } else {
                            None
                        };

                        if let Some((code, status)) = refused {
                            let resp = Response::builder()
                                .status(status)
                                .header("x-spawnbox-error", code)
                                .header("retry-after", "1")
                                .body(empty_body())
                                .unwrap_or_else(|_| Response::new(empty_body()));
                            return Ok::<Response<GatewayBody>, Infallible>(resp);
                        }

                        if req.headers().get(header::UPGRADE).is_some() {
                            let ws_key = req
                                .headers()
                                .get("sec-websocket-key")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_owned();
                            let mut sha = Sha1::new();
                            sha.update(ws_key.as_bytes());
                            sha.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
                            let accept = BASE64.encode(sha.finalize());
                            let on_upgrade = hyper::upgrade::on(&mut req);
                            tokio::spawn(async move {
                                if let Ok(upgraded) = on_upgrade.await {
                                    let mut io = TokioIo::new(upgraded);
                                    let mut buf = [0u8; 1024];
                                    if let Ok(n) = io.read(&mut buf).await
                                        && n >= 6
                                        && (buf[0] & 0x0f) == 1
                                    {
                                        let len = (buf[1] & 0x7f) as usize;
                                        let mask = &buf[2..6];
                                        let mut payload = vec![0u8; len];
                                        for i in 0..len {
                                            payload[i] = buf[6 + i] ^ mask[i % 4];
                                        }
                                        let mut reply = Vec::with_capacity(2 + len);
                                        reply.push(0x81);
                                        reply.push(len as u8);
                                        reply.extend_from_slice(&payload);
                                        if payload == b"slow" {
                                            let _ = io.write_all(&reply[..4]).await;
                                            tokio::time::sleep(Duration::from_millis(250)).await;
                                            let _ = io.write_all(&reply[4..]).await;
                                        } else {
                                            let _ = io.write_all(&reply).await;
                                        }
                                    }
                                    let _ = io.shutdown().await;
                                }
                            });
                            let resp = Response::builder()
                                .status(StatusCode::SWITCHING_PROTOCOLS)
                                .header(header::UPGRADE, "websocket")
                                .header(header::CONNECTION, "Upgrade")
                                .header("sec-websocket-accept", accept)
                                .header("x-app", "live")
                                .header("tulipfarm-request", "tfr_echoed")
                                .header("tulipfarm-anything", "leaked")
                                .body(empty_body())
                                .unwrap_or_else(|_| Response::new(empty_body()));
                            return Ok(resp);
                        }

                        let uri_str = req
                            .uri()
                            .path_and_query()
                            .map(|pq| pq.as_str().to_owned())
                            .unwrap_or_else(|| "/".to_owned());
                        let method = req.method().as_str().to_owned();

                        if uri_str == "/events" {
                            let stream = async_stream::stream! {
                                loop {
                                    tokio::time::sleep(Duration::from_millis(20)).await;
                                    yield Ok::<Frame<Bytes>, std::io::Error>(Frame::data(Bytes::from_static(b"data: tick\n\n")));
                                }
                            };
                            let resp = Response::builder()
                                .status(StatusCode::OK)
                                .header(header::CONTENT_TYPE, "text/event-stream")
                                .body(StreamBody::new(stream).boxed_unsync())
                                .unwrap_or_else(|_| Response::new(empty_body()));
                            return Ok(resp);
                        }

                        let body_bytes = req
                            .into_body()
                            .collect()
                            .await
                            .map(|c| c.to_bytes())
                            .unwrap_or_default();
                        let body_str = String::from_utf8_lossy(&body_bytes).into_owned();
                        let payload = serde_json::json!({
                            "method": method,
                            "url": uri_str,
                            "body": body_str,
                        })
                        .to_string();
                        let resp = Response::builder()
                            .status(StatusCode::CREATED)
                            .header(header::CONTENT_TYPE, "application/json")
                            .header("x-app", "menu")
                            .header("x-spawnbox-route", "internal")
                            .header("tulipfarm-request", "tfr_echoed")
                            .header("tulipfarm-anything", "leaked")
                            .body(full_body(payload))
                            .unwrap_or_else(|_| Response::new(empty_body()));
                        Ok(resp)
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(io, svc)
                    .with_upgrades()
                    .await;
            });
        }
    });

    Ok((format!("http://127.0.0.1:{port}/"), state, stop_tx))
}

struct StubPreviewStore;
#[async_trait]
impl PreviewStore for StubPreviewStore {
    async fn redeem(&self, _k: &str, _t: &str) -> Result<Option<String>, DbError> {
        Ok(None)
    }
    async fn session(&self, _k: &str, _t: &str) -> Result<Option<PreviewSession>, DbError> {
        Ok(None)
    }
    async fn target(&self, _s: &PreviewSession) -> Result<PreviewAccessResult, DbError> {
        Ok(PreviewAccessResult::Ok {
            mode: PrivateAppMode::Draft,
            target: PreviewTarget::Files { build: None },
        })
    }
}

struct StubPreviewObjects;
#[async_trait]
impl PreviewObjects for StubPreviewObjects {
    async fn get_bytes(&self, _k: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(None)
    }
    async fn get_stream(&self, _k: &str) -> Result<Option<GatewayBody>, String> {
        Ok(None)
    }
}

struct FakeRouteLookup {
    route: CurrentAppRoute,
    calls: AtomicUsize,
}

#[async_trait]
impl RouteLookup for FakeRouteLookup {
    async fn route(&self, name: &str) -> Result<Option<CurrentAppRoute>, DbError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if name == "acme-api" {
            Ok(Some(self.route.clone()))
        } else {
            Ok(None)
        }
    }
}

struct FakeAppHost {
    url: String,
    connects: AtomicUsize,
    unavailable: bool,
}

#[async_trait]
impl AppHost for FakeAppHost {
    async fn connect(&self, id: Uuid) -> Result<HostEndpoint, AppHostError> {
        let n = self.connects.fetch_add(1, Ordering::SeqCst) + 1;
        if self.unavailable {
            return Err(AppHostError::Unavailable);
        }
        let mut headers = HashMap::new();
        headers.insert("X-Spawnbox-Key".to_owned(), format!("key-{n}"));
        headers.insert("X-Spawnbox-Target".to_owned(), id.to_string());
        Ok(HostEndpoint {
            url: self.url.clone(),
            headers,
        })
    }

    async fn connect_host(&self, _id: Uuid, _r: &str) -> Result<HostEndpoint, AppHostError> {
        Err(AppHostError::Unavailable)
    }
}

struct FakeLiveStore {
    open: Mutex<HashMap<String, Instant>>,
    mints: AtomicUsize,
    renews: AtomicUsize,
    sweeps: AtomicUsize,
    ttl: Duration,
}

#[async_trait]
impl LiveRequestStore for FakeLiveStore {
    async fn data_release(&self, _app: ServedApp) -> Result<Option<Uuid>, String> {
        Ok(Some(release_id()))
    }

    async fn mint(&self, _request: LiveAppRequest) -> Result<String, String> {
        let n = self.mints.fetch_add(1, Ordering::SeqCst) + 1;
        let handle = format!("tfr_handle_{n}");
        self.open
            .lock()
            .await
            .insert(handle.clone(), Instant::now() + self.ttl);
        Ok(handle)
    }

    async fn renew(&self, handle: &str) -> Result<bool, String> {
        self.renews.fetch_add(1, Ordering::SeqCst);
        let mut guard = self.open.lock().await;
        if let Some(until) = guard.get_mut(handle)
            && *until > Instant::now()
        {
            *until = Instant::now() + self.ttl;
            return Ok(true);
        }
        Ok(false)
    }

    async fn close(&self, handle: &str) -> Result<(), String> {
        self.open.lock().await.remove(handle);
        Ok(())
    }

    async fn sweep(&self) -> Result<u64, String> {
        self.sweeps.fetch_add(1, Ordering::SeqCst);
        Ok(0)
    }
}

struct FakeFiles {
    files: HashMap<String, String>,
}

#[async_trait]
impl ReleaseFiles for FakeFiles {
    async fn read(&self, _release_id: Uuid, path: &str) -> Result<Option<StaticFile>, String> {
        let key = path.trim_start_matches('/');
        let key = if key.is_empty() { "index.html" } else { key };
        Ok(self.files.get(key).map(|body| StaticFile {
            content_type: "text/plain".to_owned(),
            bytes: body.len() as u64,
            body: full_body(body.clone()),
        }))
    }
}

struct Harness {
    port: u16,
    upstream: Arc<UpstreamState>,
    host: Arc<FakeAppHost>,
    routes: Arc<FakeRouteLookup>,
    _gw_stop: watch::Sender<bool>,
    _up_stop: watch::Sender<bool>,
}

async fn start_gateway(
    running: bool,
    never_ready: bool,
    mode: ProxyMode,
    keepalive: Duration,
    live: Option<Arc<FakeLiveStore>>,
) -> Result<Harness, Box<dyn std::error::Error>> {
    start_gateway_for(
        running,
        never_ready,
        mode,
        keepalive,
        live,
        AppRouteStatus::Active,
        false,
    )
    .await
}

async fn start_gateway_for(
    running: bool,
    never_ready: bool,
    mode: ProxyMode,
    keepalive: Duration,
    live: Option<Arc<FakeLiveStore>>,
    status: AppRouteStatus,
    unavailable: bool,
) -> Result<Harness, Box<dyn std::error::Error>> {
    let (up_url, upstream, up_stop) = spawn_sandbox(running, never_ready).await?;
    let host = Arc::new(FakeAppHost {
        url: up_url,
        connects: AtomicUsize::new(0),
        unavailable,
    });
    let routes = Arc::new(FakeRouteLookup {
        route: CurrentAppRoute {
            workspace_id: workspace_id(),
            app_id: app_id(),
            route: Some(AppRoute {
                name: "acme-api".to_owned(),
                kind: AppRouteKind::Server,
                status,
                version: 3,
            }),
        },
        calls: AtomicUsize::new(0),
    });

    let mut apps_deps = PublicAppsDependencies::new(
        "apps.tulipfarm.test".to_owned(),
        routes.clone(),
        host.clone(),
    );
    apps_deps.wake_budget = Duration::from_millis(1500);
    apps_deps.keepalive = keepalive;
    if let Some(store) = live {
        let mut cfg = LiveRequestsConfig::new(store);
        cfg.renew_interval = Duration::from_millis(40);
        cfg.sweep_interval = Duration::from_millis(40);
        apps_deps.live_requests = Some(cfg);
    }

    let preview_deps = PreviewGatewayDependencies::new(
        "preview.tulipfarm.test".to_owned(),
        String::new(),
        "https://app.tulipfarm.test".to_owned(),
        Arc::new(StubPreviewStore),
        Arc::new(StubPreviewObjects),
        host.clone(),
    );

    let gw = Arc::new(Gateway::new(GatewayOptions {
        preview: preview_deps,
        apps: Some(apps_deps),
        server_options: ServerOptions::for_proxy_mode(mode),
        preview_server_options: ServerOptions::for_proxy_mode(mode),
        identity: Identity {
            version: "dev".to_owned(),
            commit: "dev".to_owned(),
        },
    }));

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let (gw_stop, gw_rx) = watch::channel(false);
    tokio::spawn(async move {
        let _ = gw.serve(listener, gw_rx).await;
    });

    Ok(Harness {
        port,
        upstream,
        host,
        routes,
        _gw_stop: gw_stop,
        _up_stop: up_stop,
    })
}

async fn send_http(
    port: u16,
    method: Method,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: &str,
) -> Result<(StatusCode, HeaderMap, String), Box<dyn std::error::Error>> {
    let stream = TcpStream::connect(("127.0.0.1", port)).await?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, HOST);
    for &(k, v) in extra_headers {
        builder = builder.header(k, v);
    }
    let req = builder.body(Full::new(Bytes::from(body.to_owned())))?;
    let resp = sender.send_request(req).await?;
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp.into_body().collect().await?.to_bytes();
    Ok((status, headers, String::from_utf8(bytes.to_vec())?))
}

#[tokio::test]
async fn burst_wakes_stopped_app_once_and_strips_forged_headers()
-> Result<(), Box<dyn std::error::Error>> {
    let h = start_gateway(
        false,
        false,
        ProxyMode::Direct,
        Duration::from_secs(30),
        None,
    )
    .await?;

    let mut handles = Vec::new();
    for i in 0..20 {
        let port = h.port;
        handles.push(tokio::spawn(async move {
            send_http(port, Method::GET, &format!("/orders?page={i}"), &[], "")
                .await
                .map(|(s, _, b)| (s, b))
                .ok()
        }));
    }
    for (i, jh) in handles.into_iter().enumerate() {
        let (status, body) = jh.await?.ok_or("request failed")?;
        assert_eq!(status, StatusCode::CREATED);
        let parsed: serde_json::Value = serde_json::from_str(&body)?;
        assert_eq!(parsed["url"], format!("/orders?page={i}"));
    }
    assert_eq!(h.host.connects.load(Ordering::SeqCst), 1);
    assert_eq!(h.routes.calls.load(Ordering::SeqCst), 1);
    assert_eq!(h.upstream.wakes.load(Ordering::SeqCst), 1);
    assert_eq!(h.upstream.requests.load(Ordering::SeqCst), 20);

    let (status, resp_headers, body) = send_http(
        h.port,
        Method::POST,
        "/orders",
        &[
            ("content-type", "application/json"),
            (
                "cookie",
                "__Host-tf_session=secret; theme=dark; __Host-tf_preview=token",
            ),
            ("x-spawnbox-target", "33333333-3333-4333-8333-333333333333"),
            ("x-spawnbox-key", "forged"),
            ("x-spawnbox-wake", "never"),
            ("tulipfarm-request", "tfr_forged"),
            ("tulipfarm-anything", "forged"),
            ("x-forwarded-for", "203.0.113.9"),
            ("x-forwarded-host", "evil.test"),
            ("user-agent", BROWSER),
        ],
        r#"{"item":"tea"}"#,
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body)?["body"],
        r#"{"item":"tea"}"#
    );
    assert_eq!(
        resp_headers.get("x-app").and_then(|v| v.to_str().ok()),
        Some("menu")
    );
    assert!(resp_headers.get("x-spawnbox-route").is_none());
    assert!(resp_headers.get("tulipfarm-request").is_none());
    assert!(resp_headers.get("tulipfarm-anything").is_none());

    let seen = h.upstream.seen.lock().await;
    let last = seen.last().ok_or("no upstream request seen")?;
    assert_eq!(
        last.get("x-spawnbox-target").and_then(|v| v.to_str().ok()),
        Some(app_id().to_string().as_str())
    );
    assert_eq!(
        last.get("x-spawnbox-key").and_then(|v| v.to_str().ok()),
        Some("key-1")
    );
    assert!(last.get("x-spawnbox-wake").is_none());
    assert!(last.get("tulipfarm-request").is_none());
    assert!(last.get("tulipfarm-anything").is_none());
    assert_eq!(
        last.get("cookie").and_then(|v| v.to_str().ok()),
        Some("theme=dark")
    );
    assert_eq!(
        last.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
        Some("127.0.0.1")
    );
    assert_eq!(
        last.get("x-forwarded-host").and_then(|v| v.to_str().ok()),
        Some(HOST)
    );
    assert_eq!(
        last.get("x-forwarded-proto").and_then(|v| v.to_str().ok()),
        Some("http")
    );
    Ok(())
}

#[tokio::test]
async fn head_and_bots_do_not_wake_and_never_ready_returns_starting()
-> Result<(), Box<dyn std::error::Error>> {
    let h = start_gateway(
        false,
        false,
        ProxyMode::Direct,
        Duration::from_secs(30),
        None,
    )
    .await?;
    let (head_status, head_hdrs, _) = send_http(h.port, Method::HEAD, "/", &[], "").await?;
    assert_eq!(head_status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        head_hdrs.get("retry-after").and_then(|v| v.to_str().ok()),
        Some("1")
    );
    let (bot_status, _, bot_body) = send_http(
        h.port,
        Method::GET,
        "/",
        &[
            ("user-agent", "Slackbot-LinkExpanding 1.0"),
            ("accept", "text/html"),
        ],
        "",
    )
    .await?;
    assert_eq!(bot_status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(bot_body.contains("This app is asleep"));
    assert_eq!(h.upstream.wakes.load(Ordering::SeqCst), 0);

    let h2 = start_gateway(
        false,
        true,
        ProxyMode::Direct,
        Duration::from_secs(30),
        None,
    )
    .await?;
    let (page_status, page_hdrs, page_body) = send_http(
        h2.port,
        Method::GET,
        "/",
        &[("accept", "text/html"), ("user-agent", BROWSER)],
        "",
    )
    .await?;
    assert_eq!(page_status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        page_hdrs.get("cache-control").and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert!(page_body.contains("This app is starting"));

    let (json_status, _, json_body) = send_http(
        h2.port,
        Method::GET,
        "/",
        &[("accept", "application/json")],
        "",
    )
    .await?;
    assert_eq!(json_status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&json_body)?,
        serde_json::json!({ "error": "app-starting" })
    );
    Ok(())
}

#[tokio::test]
async fn stale_endpoint_replaces_once_and_reuses_live_handle()
-> Result<(), Box<dyn std::error::Error>> {
    let live = Arc::new(FakeLiveStore {
        open: Mutex::new(HashMap::new()),
        mints: AtomicUsize::new(0),
        renews: AtomicUsize::new(0),
        sweeps: AtomicUsize::new(0),
        ttl: Duration::from_secs(60),
    });
    let h = start_gateway(
        true,
        false,
        ProxyMode::Direct,
        Duration::from_secs(30),
        Some(live.clone()),
    )
    .await?;

    {
        let mut keys = h.upstream.keys.lock().await;
        keys.clear();
        keys.insert("key-2".to_owned());
    }
    let (status, resp_hdrs, _) = send_http(h.port, Method::GET, "/", &[], "").await?;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(h.host.connects.load(Ordering::SeqCst), 2);
    assert_eq!(live.mints.load(Ordering::SeqCst), 1);
    assert!(resp_hdrs.get("tulipfarm-request").is_none());

    let seen = h.upstream.seen.lock().await;
    assert_eq!(seen.len(), 2);
    let first_h = seen[0]
        .get("tulipfarm-request")
        .and_then(|v| v.to_str().ok());
    let second_h = seen[1]
        .get("tulipfarm-request")
        .and_then(|v| v.to_str().ok());
    assert_eq!(first_h, Some("tfr_handle_1"));
    assert_eq!(second_h, Some("tfr_handle_1"));

    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(live.open.lock().await.is_empty());
    Ok(())
}

#[tokio::test]
async fn websocket_echo_and_keepalive_never_splits_frame() -> Result<(), Box<dyn std::error::Error>>
{
    let h = start_gateway(
        true,
        false,
        ProxyMode::CloudFront,
        Duration::from_millis(100),
        None,
    )
    .await?;

    let mut stream = TcpStream::connect(("127.0.0.1", h.port)).await?;
    let req = format!(
        "GET /live HTTP/1.1\r\nHost: {HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nCookie: __Host-tf_session=secret\r\nX-Forwarded-For: 198.51.100.66, 203.0.113.7, 192.0.2.10\r\nX-Forwarded-Proto: https\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await?;
    let mut resp_buf = vec![0u8; 1024];
    let n = stream.read(&mut resp_buf).await?;
    let head = String::from_utf8_lossy(&resp_buf[..n]);
    assert!(head.starts_with("HTTP/1.1 101"));
    assert!(!head.to_ascii_lowercase().contains("tulipfarm-request"));

    let seen = h.upstream.seen.lock().await;
    let first = seen.first().ok_or("no ws upgrade seen")?;
    assert!(first.get("cookie").is_none());
    assert_eq!(
        first.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
        Some("203.0.113.7")
    );
    assert_eq!(
        first.get("x-forwarded-proto").and_then(|v| v.to_str().ok()),
        Some("https")
    );
    drop(seen);

    tokio::time::sleep(Duration::from_millis(160)).await;

    let mask = [0x11u8, 0x22, 0x33, 0x44];
    let payload: Vec<u8> = b"slow"
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ mask[i % 4])
        .collect();
    let mut frame = vec![0x81, 0x80 | 4];
    frame.extend_from_slice(&mask);
    frame.extend_from_slice(&payload);
    stream.write_all(&frame).await?;

    let mut received = Vec::new();
    let _ = tokio::time::timeout(Duration::from_millis(450), async {
        let mut buf = [0u8; 256];
        while let Ok(n) = stream.read(&mut buf).await {
            if n == 0 {
                break;
            }
            received.extend_from_slice(&buf[..n]);
        }
    })
    .await;

    let hex: String = received.iter().map(|b| format!("{b:02x}")).collect();
    assert!(
        hex.contains("8a00"),
        "expected at least one keepalive pong frame (8a00), got: {hex}"
    );
    let stripped = hex.trim_start_matches("8a00").trim_end_matches("8a00");
    assert_eq!(stripped, "8104736c6f77");
    Ok(())
}

#[tokio::test]
async fn static_app_serves_files_and_rejects_post_with_405()
-> Result<(), Box<dyn std::error::Error>> {
    let mut files = HashMap::new();
    files.insert("index.html".to_owned(), "home".to_owned());
    files.insert("assets/app.js".to_owned(), "code".to_owned());

    let routes = Arc::new(FakeRouteLookup {
        route: CurrentAppRoute {
            workspace_id: workspace_id(),
            app_id: app_id(),
            route: Some(AppRoute {
                name: "acme-api".to_owned(),
                kind: AppRouteKind::Static {
                    release_id: Some(release_id()),
                },
                status: AppRouteStatus::Active,
                version: 4,
            }),
        },
        calls: AtomicUsize::new(0),
    });
    let host = Arc::new(FakeAppHost {
        url: "http://127.0.0.1:1/".to_owned(),
        connects: AtomicUsize::new(0),
        unavailable: true,
    });
    let mut apps_deps =
        PublicAppsDependencies::new("apps.tulipfarm.test".to_owned(), routes, host.clone());
    apps_deps.files = Some(Arc::new(FakeFiles { files }));

    let gw = Arc::new(Gateway::new(GatewayOptions {
        preview: PreviewGatewayDependencies::new(
            "preview.tulipfarm.test".to_owned(),
            String::new(),
            "https://app.tulipfarm.test".to_owned(),
            Arc::new(StubPreviewStore),
            Arc::new(StubPreviewObjects),
            host,
        ),
        apps: Some(apps_deps),
        server_options: ServerOptions::for_proxy_mode(ProxyMode::Direct),
        preview_server_options: ServerOptions::for_proxy_mode(ProxyMode::Direct),
        identity: Identity {
            version: "dev".to_owned(),
            commit: "dev".to_owned(),
        },
    }));

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let (_stop_tx, stop_rx) = watch::channel(false);
    tokio::spawn(async move {
        let _ = gw.serve(listener, stop_rx).await;
    });

    let (status, hdrs, body) = send_http(port, Method::GET, "/?q=1", &[], "").await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, "home");
    assert_eq!(
        hdrs.get("cache-control").and_then(|v| v.to_str().ok()),
        Some("public, max-age=60")
    );

    let (s2, _, b2) = send_http(port, Method::GET, "/assets/app.js", &[], "").await?;
    assert_eq!(s2, StatusCode::OK);
    assert_eq!(b2, "code");

    let (s3, _, _) = send_http(port, Method::GET, "/missing.js", &[], "").await?;
    assert_eq!(s3, StatusCode::NOT_FOUND);

    let (s4, _, _) = send_http(port, Method::POST, "/", &[], "").await?;
    assert_eq!(s4, StatusCode::METHOD_NOT_ALLOWED);
    Ok(())
}

#[tokio::test]
async fn post_with_a_body_still_arriving_does_not_hold_back_other_requests()
-> Result<(), Box<dyn std::error::Error>> {
    let h = start_gateway(
        true,
        false,
        ProxyMode::Direct,
        Duration::from_secs(30),
        None,
    )
    .await?;
    let mut slow = TcpStream::connect(("127.0.0.1", h.port)).await?;
    slow.write_all(
        format!("POST /orders HTTP/1.1\r\nHost: {HOST}\r\nConnection: close\r\nContent-Length: 14\r\n\r\n{{\"item\"")
            .as_bytes(),
    )
    .await?;
    tokio::time::timeout(Duration::from_secs(2), async {
        while h.upstream.requests.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await?;
    for _ in 0..5 {
        let (status, _, _) = tokio::time::timeout(
            Duration::from_secs(1),
            send_http(h.port, Method::GET, "/menu", &[], ""),
        )
        .await??;
        assert_eq!(status, StatusCode::CREATED);
    }
    slow.write_all(b":\"tea\"}").await?;
    let mut response = String::new();
    tokio::time::timeout(Duration::from_secs(2), slow.read_to_string(&mut response)).await??;
    assert!(response.starts_with("HTTP/1.1 201"));
    assert_eq!(h.upstream.wakes.load(Ordering::SeqCst), 0);
    Ok(())
}

#[tokio::test]
async fn unknown_paused_and_hostless_apps_never_reach_a_server()
-> Result<(), Box<dyn std::error::Error>> {
    for (status, unavailable, host, expected) in [
        (
            AppRouteStatus::Active,
            false,
            "acme-web.apps.tulipfarm.test",
            404,
        ),
        (AppRouteStatus::Paused, false, HOST, 503),
        (AppRouteStatus::Disabled, false, HOST, 503),
        (AppRouteStatus::Active, true, HOST, 503),
    ] {
        let h = start_gateway_for(
            true,
            false,
            ProxyMode::Direct,
            Duration::from_secs(30),
            None,
            status,
            unavailable,
        )
        .await?;
        let mut stream = TcpStream::connect(("127.0.0.1", h.port)).await?;
        stream
            .write_all(
                format!("GET / HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").as_bytes(),
            )
            .await?;
        let mut response = String::new();
        stream.read_to_string(&mut response).await?;
        assert!(
            response.starts_with(&format!("HTTP/1.1 {expected}")),
            "{response}"
        );
        assert_eq!(h.upstream.requests.load(Ordering::SeqCst), 0);
    }
    Ok(())
}

#[tokio::test]
async fn clients_behind_one_edge_have_separate_limits() -> Result<(), Box<dyn std::error::Error>> {
    let h = start_gateway_for(
        true,
        false,
        ProxyMode::CloudFront,
        Duration::from_secs(30),
        None,
        AppRouteStatus::Paused,
        false,
    )
    .await?;
    let send = |client: &str| {
        let hops = format!("198.51.100.66, {client}, 192.0.2.10");
        async move {
            send_http(
                h.port,
                Method::GET,
                "/",
                &[("x-forwarded-for", hops.as_str())],
                "",
            )
            .await
            .map(|(status, _, _)| status)
        }
    };
    for _ in 0..1_200 {
        assert_eq!(send("203.0.113.7").await?, StatusCode::SERVICE_UNAVAILABLE);
    }
    assert_eq!(send("203.0.113.7").await?, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(send("203.0.113.8").await?, StatusCode::SERVICE_UNAVAILABLE);
    Ok(())
}

#[tokio::test]
async fn expired_handles_are_swept_on_a_timer() -> Result<(), Box<dyn std::error::Error>> {
    let store = Arc::new(FakeLiveStore {
        open: Mutex::new(HashMap::new()),
        mints: AtomicUsize::new(0),
        renews: AtomicUsize::new(0),
        sweeps: AtomicUsize::new(0),
        ttl: Duration::from_secs(1),
    });
    let _h = start_gateway(
        true,
        false,
        ProxyMode::Direct,
        Duration::from_secs(30),
        Some(store.clone()),
    )
    .await?;
    tokio::time::timeout(Duration::from_secs(2), async {
        while store.sweeps.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await?;
    Ok(())
}
