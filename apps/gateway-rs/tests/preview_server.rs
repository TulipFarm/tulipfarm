#![forbid(unsafe_code)]

use std::collections::HashMap;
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
    AppHost, AppHostError, DraftServer, HostEndpoint, PreviewAccessResult, PreviewSession,
    PreviewTarget, PrivateAppMode,
};
use tulipfarm_config::ProxyMode;
use tulipfarm_db::{DbError, StorageUnavailableCode};
use tulipfarm_gateway::gateway::{Gateway, GatewayOptions, Identity};
use tulipfarm_gateway::http::{GatewayBody, ServerOptions, empty_body, full_body};
use tulipfarm_gateway::preview::{PreviewGatewayDependencies, PreviewObjects, PreviewStore};
use uuid::Uuid;

const KEY: &str = "abcdefghijklmnopqrstuvwxyz";
const HOST: &str = "abcdefghijklmnopqrstuvwxyz.preview.tulipfarm.test";
const ORIGIN: &str = "http://abcdefghijklmnopqrstuvwxyz.preview.tulipfarm.test";
const SHELL_ORIGIN: &str = "https://app.tulipfarm.test";
const COOKIE: &str = "__Host-tf_preview=token-1; theme=dark";

fn app_id() -> Uuid {
    Uuid::from_u128(0x22222222_2222_4222_8222_222222222222)
}

struct DraftUpstreamState {
    requests: AtomicUsize,
    sockets: AtomicUsize,
    seen: Mutex<Vec<HeaderMap>>,
}

async fn spawn_draft_server()
-> Result<(String, Arc<DraftUpstreamState>, watch::Sender<bool>), Box<dyn std::error::Error>> {
    let state = Arc::new(DraftUpstreamState {
        requests: AtomicUsize::new(0),
        sockets: AtomicUsize::new(0),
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
                        st_req.seen.lock().await.push(req.headers().clone());
                        let path = req.uri().path().to_owned();

                        if req.headers().get(header::UPGRADE).is_some() {
                            st_req.sockets.fetch_add(1, Ordering::SeqCst);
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
                            let frame_to_send: Option<Vec<u8>> = match path.as_str() {
                                "/whole" => Some(vec![0x81, 0x02, 0x68, 0x69]),
                                "/partial" => Some(vec![0x82, 0x7e, 0x01, 0x00, 0x01, 0x02, 0x03]),
                                _ => None,
                            };
                            let on_upgrade = hyper::upgrade::on(&mut req);
                            tokio::spawn(async move {
                                if let Ok(upgraded) = on_upgrade.await {
                                    let mut io = TokioIo::new(upgraded);
                                    if let Some(frame) = frame_to_send {
                                        tokio::time::sleep(Duration::from_millis(20)).await;
                                        let _ = io.write_all(&frame).await;
                                    }
                                    let mut buf = [0u8; 64];
                                    while let Ok(n) = io.read(&mut buf).await {
                                        if n == 0 {
                                            break;
                                        }
                                    }
                                }
                            });
                            let resp = Response::builder()
                                .status(StatusCode::SWITCHING_PROTOCOLS)
                                .header(header::UPGRADE, "websocket")
                                .header(header::CONNECTION, "Upgrade")
                                .header("sec-websocket-accept", accept)
                                .header(header::SET_COOKIE, "cart=3; Path=/; Secure")
                                .header(
                                    header::SET_COOKIE,
                                    "__Host-tf_session=forged; Path=/; Secure",
                                )
                                .header(
                                    header::SET_COOKIE,
                                    "wide=1; Domain=preview.tulipfarm.test; Path=/",
                                )
                                .body(empty_body())
                                .unwrap_or_else(|_| Response::new(empty_body()));
                            return Ok::<Response<GatewayBody>, Infallible>(resp);
                        }

                        st_req.requests.fetch_add(1, Ordering::SeqCst);
                        if path == "/events" {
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

                        let uri = req
                            .uri()
                            .path_and_query()
                            .map(|pq| pq.as_str().to_owned())
                            .unwrap_or_else(|| "/".to_owned());
                        let method = req.method().as_str().to_owned();
                        let body = req
                            .into_body()
                            .collect()
                            .await
                            .map(|c| c.to_bytes())
                            .unwrap_or_default();
                        let payload = serde_json::json!({
                            "method": method,
                            "url": uri,
                            "body": String::from_utf8_lossy(&body),
                        })
                        .to_string();

                        let resp = Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_TYPE, "application/json")
                            .header(header::CONTENT_SECURITY_POLICY, "default-src 'self'")
                            .header(header::CACHE_CONTROL, "public, max-age=3600")
                            .header(header::SET_COOKIE, "cart=3; Path=/; Secure")
                            .header(
                                header::SET_COOKIE,
                                "__Host-tf_session=forged; Path=/; Secure",
                            )
                            .header(
                                header::SET_COOKIE,
                                "__host-TF_preview=forged; Path=/; Secure",
                            )
                            .header(
                                header::SET_COOKIE,
                                "wide=1; Domain=preview.tulipfarm.test; Path=/",
                            )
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

struct AccessState {
    allow_edit: AtomicBool,
    failing: AtomicBool,
    host: Mutex<DraftServer>,
}

struct FakeDraftPreviewStore {
    access: Arc<AccessState>,
}

#[async_trait]
impl PreviewStore for FakeDraftPreviewStore {
    async fn redeem(&self, _k: &str, _t: &str) -> Result<Option<String>, DbError> {
        Ok(None)
    }

    async fn session(
        &self,
        preview_key: &str,
        token: &str,
    ) -> Result<Option<PreviewSession>, DbError> {
        if preview_key == KEY && token == "token-1" {
            Ok(Some(PreviewSession {
                workspace_id: Uuid::from_u128(1),
                app_id: app_id(),
                membership_id: Uuid::from_u128(3),
                preview_key: preview_key.to_owned(),
            }))
        } else {
            Ok(None)
        }
    }

    async fn target(&self, _session: &PreviewSession) -> Result<PreviewAccessResult, DbError> {
        if self.access.failing.load(Ordering::SeqCst) {
            return Err(DbError::Unavailable(StorageUnavailableCode::Closed));
        }
        if !self.access.allow_edit.load(Ordering::SeqCst) {
            return Ok(PreviewAccessResult::Forbidden);
        }
        let host = self.access.host.lock().await.clone();
        Ok(PreviewAccessResult::Ok {
            mode: PrivateAppMode::Draft,
            target: PreviewTarget::Server { host },
        })
    }
}

struct EmptyObjects;
#[async_trait]
impl PreviewObjects for EmptyObjects {
    async fn get_bytes(&self, _k: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(None)
    }
    async fn get_stream(&self, _k: &str) -> Result<Option<GatewayBody>, String> {
        Ok(None)
    }
}

struct DraftAppHost {
    url: String,
}

#[async_trait]
impl AppHost for DraftAppHost {
    async fn connect(&self, _id: Uuid) -> Result<HostEndpoint, AppHostError> {
        Err(AppHostError::Unavailable)
    }

    async fn connect_host(&self, _id: Uuid, host_ref: &str) -> Result<HostEndpoint, AppHostError> {
        let mut headers = HashMap::new();
        headers.insert("X-Spawnbox-Target".to_owned(), host_ref.to_owned());
        Ok(HostEndpoint {
            url: self.url.clone(),
            headers,
        })
    }
}

struct NoAppHost;

#[async_trait]
impl AppHost for NoAppHost {
    async fn connect(&self, _id: Uuid) -> Result<HostEndpoint, AppHostError> {
        Err(AppHostError::Unavailable)
    }

    async fn connect_host(&self, _id: Uuid, _host_ref: &str) -> Result<HostEndpoint, AppHostError> {
        Err(AppHostError::Unavailable)
    }
}

type PreviewServer = (
    u16,
    Arc<DraftUpstreamState>,
    Arc<AccessState>,
    watch::Sender<bool>,
    watch::Sender<bool>,
);

async fn start_preview_server(
    mode: ProxyMode,
) -> Result<PreviewServer, Box<dyn std::error::Error>> {
    start_preview_server_with(mode, mode, true).await
}

async fn start_preview_server_with(
    mode: ProxyMode,
    preview_mode: ProxyMode,
    hosted: bool,
) -> Result<PreviewServer, Box<dyn std::error::Error>> {
    let (up_url, upstream, up_stop) = spawn_draft_server().await?;
    let host: Arc<dyn AppHost> = if hosted {
        Arc::new(DraftAppHost { url: up_url })
    } else {
        Arc::new(NoAppHost)
    };
    let access = Arc::new(AccessState {
        allow_edit: AtomicBool::new(true),
        failing: AtomicBool::new(false),
        host: Mutex::new(DraftServer::Ready {
            host_ref: "host-1".to_owned(),
        }),
    });

    let mut preview_deps = PreviewGatewayDependencies::new(
        "preview.tulipfarm.test".to_owned(),
        String::new(),
        SHELL_ORIGIN.to_owned(),
        Arc::new(FakeDraftPreviewStore {
            access: access.clone(),
        }),
        Arc::new(EmptyObjects),
        host,
    );
    preview_deps.recheck_interval = Duration::from_millis(80);

    let gw = Arc::new(Gateway::new(GatewayOptions {
        preview: preview_deps,
        apps: None,
        server_options: ServerOptions::for_proxy_mode(mode),
        preview_server_options: ServerOptions::for_proxy_mode(preview_mode),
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

    Ok((port, upstream, access, gw_stop, up_stop))
}

async fn send_preview(
    port: u16,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> Result<(StatusCode, HeaderMap, String), Box<dyn std::error::Error>> {
    send_preview_as(port, COOKIE, method, path, headers, body).await
}

async fn open_socket(
    port: u16,
    headers: &[(&str, &str)],
) -> Result<(u16, TcpStream), Box<dyn std::error::Error>> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
    let mut request = format!(
        "GET /live HTTP/1.1\r\nHost: {HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n"
    );
    for (name, value) in headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request.push_str("\r\n");
    stream.write_all(request.as_bytes()).await?;
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(stream.read_u8().await?);
    }
    let status = String::from_utf8(head)?
        .split(' ')
        .nth(1)
        .ok_or("missing status")?
        .parse()?;
    Ok((status, stream))
}

fn forwarding(headers: &HeaderMap) -> Vec<Option<&str>> {
    ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"]
        .into_iter()
        .map(|name| headers.get(name).and_then(|value| value.to_str().ok()))
        .collect()
}

async fn send_preview_as(
    port: u16,
    cookie: &str,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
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
        .header(header::HOST, HOST)
        .header(header::COOKIE, cookie);
    for &(k, v) in headers {
        builder = builder.header(k, v);
    }
    let req = builder.body(Full::new(Bytes::from(body.to_owned())))?;
    let resp = sender.send_request(req).await?;
    let status = resp.status();
    let hdrs = resp.headers().clone();
    let bytes = resp.into_body().collect().await?.to_bytes();
    Ok((status, hdrs, String::from_utf8(bytes.to_vec())?))
}

#[tokio::test]
async fn draft_server_proxies_filters_cookies_and_enforces_origin()
-> Result<(), Box<dyn std::error::Error>> {
    let (port, upstream, _access, _gw_stop, _up_stop) =
        start_preview_server(ProxyMode::Direct).await?;

    let (status, hdrs, body) = send_preview(
        port,
        Method::POST,
        "/orders?x=1",
        &[("origin", ORIGIN)],
        "item=tea",
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let parsed: serde_json::Value = serde_json::from_str(&body)?;
    assert_eq!(
        parsed,
        serde_json::json!({ "method": "POST", "url": "/orders?x=1", "body": "item=tea" })
    );
    assert_eq!(
        hdrs.get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let cookies: Vec<&str> = hdrs
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    assert_eq!(cookies, vec!["cart=3; Path=/; Secure"]);

    let csp: Vec<&str> = hdrs
        .get_all(header::CONTENT_SECURITY_POLICY)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    assert!(csp.contains(&"default-src 'self'"));
    assert!(csp.contains(&"frame-ancestors https://app.tulipfarm.test"));

    let (evil_status, _, _) = send_preview(
        port,
        Method::POST,
        "/",
        &[("origin", "https://evil.test")],
        "a=1",
    )
    .await?;
    assert_eq!(evil_status, StatusCode::FORBIDDEN);
    assert_eq!(upstream.requests.load(Ordering::SeqCst), 1);
    Ok(())
}

#[tokio::test]
async fn revoking_access_closes_websocket_with_1008_and_cuts_off_mid_frame()
-> Result<(), Box<dyn std::error::Error>> {
    let (port, _upstream, access, _gw_stop, _up_stop) =
        start_preview_server(ProxyMode::Direct).await?;

    let mut ws1 = TcpStream::connect(("127.0.0.1", port)).await?;
    let req1 = format!(
        "GET /whole HTTP/1.1\r\nHost: {HOST}\r\nCookie: {COOKIE}\r\nOrigin: {ORIGIN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    ws1.write_all(req1.as_bytes()).await?;
    let mut buf = vec![0u8; 1024];
    let n = ws1.read(&mut buf).await?;
    let head_end = buf[..n]
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("missing HTTP header terminator")?
        + 4;
    let head = String::from_utf8_lossy(&buf[..head_end]);
    assert!(head.starts_with("HTTP/1.1 101"));
    assert!(head.contains("cart=3; Path=/; Secure"));
    assert!(!head.contains("__Host-tf_session"));

    let mut frames1 = buf[head_end..n].to_vec();
    tokio::time::sleep(Duration::from_millis(120)).await;
    let revoked_at = Instant::now();
    access.allow_edit.store(false, Ordering::SeqCst);
    let _ = tokio::time::timeout(Duration::from_secs(2), ws1.read_to_end(&mut frames1)).await?;
    assert!(revoked_at.elapsed() < Duration::from_secs(1));
    let hex1: String = frames1.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(hex1, "81026869880203f0");

    access.allow_edit.store(true, Ordering::SeqCst);
    let mut ws2 = TcpStream::connect(("127.0.0.1", port)).await?;
    let req2 = format!(
        "GET /partial HTTP/1.1\r\nHost: {HOST}\r\nCookie: {COOKIE}\r\nOrigin: {ORIGIN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    ws2.write_all(req2.as_bytes()).await?;
    let mut buf2 = vec![0u8; 1024];
    let n2 = ws2.read(&mut buf2).await?;
    let head_end2 = buf2[..n2]
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("missing HTTP header terminator")?
        + 4;
    let mut frames2 = buf2[head_end2..n2].to_vec();
    tokio::time::sleep(Duration::from_millis(120)).await;
    access.allow_edit.store(false, Ordering::SeqCst);
    let _ = tokio::time::timeout(Duration::from_secs(2), ws2.read_to_end(&mut frames2)).await?;
    let hex2: String = frames2.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(hex2, "827e0100010203");
    Ok(())
}

#[tokio::test]
async fn revoking_access_ends_streamed_sse_response_within_one_second()
-> Result<(), Box<dyn std::error::Error>> {
    let (port, _upstream, access, _gw_stop, _up_stop) =
        start_preview_server(ProxyMode::Direct).await?;

    let stream = TcpStream::connect(("127.0.0.1", port)).await?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let req = Request::builder()
        .uri("/events")
        .header(header::HOST, HOST)
        .header(header::COOKIE, COOKIE)
        .body(Full::new(Bytes::new()))?;
    let mut resp = sender.send_request(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    let mut ticks = 0usize;
    let mut revoked_at: Option<Instant> = None;
    let mut ended = false;
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(frame) = resp.frame().await {
            match frame {
                Ok(f) => {
                    if let Some(data) = f.data_ref() {
                        let s = String::from_utf8_lossy(data);
                        ticks += s.matches("data: tick").count();
                        if ticks >= 3 && revoked_at.is_none() {
                            access.allow_edit.store(false, Ordering::SeqCst);
                            revoked_at = Some(Instant::now());
                        }
                    }
                }
                Err(_) => {
                    break;
                }
            }
        }
        ended = true;
    })
    .await;

    let elapsed = revoked_at.ok_or("never reached 3 ticks")?.elapsed();
    assert!(ended, "stream did not end after revocation");
    assert!(
        elapsed < Duration::from_secs(1),
        "stream ended too slowly: {elapsed:?}"
    );
    Ok(())
}

#[tokio::test]
async fn failing_access_check_denies_http_and_draft_server_states_return_expected_statuses()
-> Result<(), Box<dyn std::error::Error>> {
    let (port, _upstream, access, _gw_stop, _up_stop) =
        start_preview_server(ProxyMode::Direct).await?;

    access.failing.store(true, Ordering::SeqCst);
    let (status, _, _) = send_preview(
        port,
        Method::GET,
        "/app",
        &[("cookie", "tf_preview_abcdefghijklmnopqrstuvwxyz=token-1")],
        "",
    )
    .await?;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

    access.failing.store(false, Ordering::SeqCst);
    *access.host.lock().await = DraftServer::Starting;
    let (status, _, _) = send_preview(
        port,
        Method::GET,
        "/app",
        &[("cookie", "tf_preview_abcdefghijklmnopqrstuvwxyz=token-1")],
        "",
    )
    .await?;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

    *access.host.lock().await = DraftServer::Stopped;
    let (status, _, _) = send_preview(
        port,
        Method::GET,
        "/app",
        &[("cookie", "tf_preview_abcdefghijklmnopqrstuvwxyz=token-1")],
        "",
    )
    .await?;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

    *access.host.lock().await = DraftServer::Failed {
        failure: tulipfarm_apps::AppFailure {
            code: "crashed".to_owned(),
            message: "Draft server exited".to_owned(),
            retryable: false,
        },
    };
    let (status, _, _) = send_preview(
        port,
        Method::GET,
        "/app",
        &[("cookie", "tf_preview_abcdefghijklmnopqrstuvwxyz=token-1")],
        "",
    )
    .await?;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    Ok(())
}

#[tokio::test]
async fn requests_without_a_valid_session_never_reach_the_draft()
-> Result<(), Box<dyn std::error::Error>> {
    let (port, upstream, _access, _gw_stop, _up_stop) =
        start_preview_server(ProxyMode::Direct).await?;
    for cookie in ["", "__Host-tf_preview=other"] {
        let (status, _, _) = send_preview_as(port, cookie, Method::GET, "/", &[], "").await?;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
    let (status, _socket) = open_socket(port, &[("Origin", ORIGIN)]).await?;
    assert_eq!(status, 404);
    assert!(upstream.seen.lock().await.is_empty());
    Ok(())
}

#[tokio::test]
async fn other_sites_and_service_workers_never_reach_the_draft()
-> Result<(), Box<dyn std::error::Error>> {
    let (port, upstream, _access, _gw_stop, _up_stop) =
        start_preview_server(ProxyMode::Direct).await?;
    let https = format!("https://{HOST}");
    for (method, origin) in [
        (Method::POST, Some("https://evil.test")),
        (Method::DELETE, None),
        (Method::PUT, Some(https.as_str())),
    ] {
        let headers: Vec<_> = origin.map(|value| ("origin", value)).into_iter().collect();
        let (status, _, _) = send_preview(port, method, "/", &headers, "").await?;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    let (status, _socket) =
        open_socket(port, &[("Cookie", COOKIE), ("Origin", "https://evil.test")]).await?;
    assert_eq!(status, 403);
    let (status, _socket) = open_socket(port, &[("Cookie", COOKIE)]).await?;
    assert_eq!(status, 403);
    let (status, _, _) = send_preview(
        port,
        Method::GET,
        "/sw.js",
        &[("service-worker", "script")],
        "",
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(upstream.seen.lock().await.is_empty());
    Ok(())
}

#[tokio::test]
async fn forged_forwarded_host_neither_passes_the_origin_check_nor_reaches_the_draft()
-> Result<(), Box<dyn std::error::Error>> {
    let (port, upstream, _access, _gw_stop, _up_stop) =
        start_preview_server(ProxyMode::ReverseProxy).await?;
    let origin = format!("https://{HOST}");
    let balancer = |origin| {
        [
            ("x-forwarded-for", "192.0.2.10"),
            ("x-forwarded-proto", "https"),
            ("x-forwarded-host", "evil.test"),
            ("origin", origin),
        ]
    };
    let (status, _, _) = send_preview(
        port,
        Method::POST,
        "/",
        &balancer("https://evil.test"),
        "a=1",
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(upstream.seen.lock().await.is_empty());

    let (status, _, _) = send_preview(port, Method::POST, "/", &balancer(&origin), "a=1").await?;
    assert_eq!(status, StatusCode::OK);
    let mut headers = balancer(&origin).to_vec();
    headers.push(("cookie", COOKIE));
    let (status, _socket) = open_socket(port, &headers).await?;
    assert_eq!(status, 101);
    let expected = vec![Some("192.0.2.10"), Some(HOST), Some("https")];
    let seen = upstream.seen.lock().await;
    assert_eq!(
        seen.iter().map(forwarding).collect::<Vec<_>>(),
        vec![expected.clone(), expected]
    );
    Ok(())
}

#[tokio::test]
async fn preview_hosts_trust_the_hops_of_their_own_proxy_chain()
-> Result<(), Box<dyn std::error::Error>> {
    for (preview_mode, expected) in [
        (ProxyMode::ReverseProxy, "203.0.113.7"),
        (ProxyMode::CloudFront, "198.51.100.66"),
    ] {
        let (port, upstream, _access, _gw_stop, _up_stop) =
            start_preview_server_with(ProxyMode::CloudFront, preview_mode, true).await?;
        let hops = ("x-forwarded-for", "198.51.100.66, 203.0.113.7");
        let (status, _, _) = send_preview(port, Method::GET, "/", &[hops], "").await?;
        assert_eq!(status, StatusCode::OK);
        let seen = upstream.seen.lock().await;
        assert_eq!(
            seen.first().and_then(|headers| forwarding(headers)[0]),
            Some(expected)
        );
    }
    Ok(())
}

#[tokio::test]
async fn sockets_are_refused_without_access_and_closed_when_the_check_fails()
-> Result<(), Box<dyn std::error::Error>> {
    let (port, upstream, access, _gw_stop, _up_stop) =
        start_preview_server(ProxyMode::Direct).await?;
    let headers = [("Cookie", COOKIE), ("Origin", ORIGIN)];
    access.allow_edit.store(false, Ordering::SeqCst);
    let (status, _, _) = send_preview(port, Method::GET, "/", &[], "").await?;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _socket) = open_socket(port, &headers).await?;
    assert_eq!(status, 403);
    assert!(upstream.seen.lock().await.is_empty());

    access.allow_edit.store(true, Ordering::SeqCst);
    let (status, mut socket) = open_socket(port, &headers).await?;
    assert_eq!(status, 101);
    access.failing.store(true, Ordering::SeqCst);
    let mut rest = Vec::new();
    tokio::time::timeout(Duration::from_secs(2), socket.read_to_end(&mut rest)).await??;
    assert_eq!(rest.first(), Some(&0x88));
    Ok(())
}

#[tokio::test]
async fn draft_without_a_host_is_unavailable() -> Result<(), Box<dyn std::error::Error>> {
    let (port, upstream, _access, _gw_stop, _up_stop) =
        start_preview_server_with(ProxyMode::Direct, ProxyMode::Direct, false).await?;
    let (status, _, _) = send_preview(port, Method::GET, "/", &[], "").await?;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let (status, _socket) = open_socket(port, &[("Cookie", COOKIE), ("Origin", ORIGIN)]).await?;
    assert_eq!(status, 503);
    assert!(upstream.seen.lock().await.is_empty());
    Ok(())
}
