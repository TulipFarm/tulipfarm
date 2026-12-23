#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use async_trait::async_trait;
use http::{Method, Request, StatusCode, header};
use http_body_util::BodyExt;
use tokio::sync::Mutex;
use tulipfarm_apps::{
    AppHost, AppHostError, HostEndpoint, PreviewAccessResult, PreviewBuild, PreviewSession,
    PreviewTarget, PrivateAppMode,
};
use tulipfarm_config::ProxyMode;
use tulipfarm_db::DbError;
use tulipfarm_gateway::gateway::{Gateway, GatewayOptions, Identity};
use tulipfarm_gateway::http::{
    Client, GatewayBody, ServerOptions, empty_body, full_body, header_str,
};
use tulipfarm_gateway::preview::{
    PreviewGateway, PreviewGatewayDependencies, PreviewObjects, PreviewStore,
};
use tulipfarm_gateway::private_api::PrivateApi;
use uuid::Uuid;

const KEY: &str = "abcdefghijklmnopqrstuvwxyz";
const HOST: &str = "abcdefghijklmnopqrstuvwxyz.preview.tulipfarm.test";
const SHELL_ORIGIN: &str = "https://app.tulipfarm.test";
const HTML: &str = "<!doctype html><h1>Draft</h1>";

struct FakePreviewState {
    tickets: Mutex<HashSet<String>>,
    role: Mutex<String>,
    builds: AtomicUsize,
}

struct FakePreviewStore {
    state: Arc<FakePreviewState>,
}

#[async_trait]
impl PreviewStore for FakePreviewStore {
    async fn redeem(&self, preview_key: &str, ticket: &str) -> Result<Option<String>, DbError> {
        let mut tickets = self.state.tickets.lock().await;
        if preview_key == KEY && tickets.remove(ticket) {
            Ok(Some("token-1".to_owned()))
        } else {
            Ok(None)
        }
    }

    async fn session(
        &self,
        preview_key: &str,
        token: &str,
    ) -> Result<Option<PreviewSession>, DbError> {
        if preview_key == KEY && token == "token-1" {
            Ok(Some(PreviewSession {
                workspace_id: Uuid::from_u128(1),
                app_id: Uuid::from_u128(2),
                membership_id: Uuid::from_u128(3),
                preview_key: preview_key.to_owned(),
            }))
        } else {
            Ok(None)
        }
    }

    async fn target(&self, _session: &PreviewSession) -> Result<PreviewAccessResult, DbError> {
        self.state.builds.fetch_add(1, Ordering::SeqCst);
        let role = self.state.role.lock().await;
        if role.as_str() != "edit" {
            return Ok(PreviewAccessResult::Forbidden);
        }
        Ok(PreviewAccessResult::Ok {
            mode: PrivateAppMode::Draft,
            target: PreviewTarget::Files {
                build: Some(PreviewBuild {
                    build_id: "a".repeat(64),
                    manifest_key: "manifests/b1.json".to_owned(),
                }),
            },
        })
    }
}

struct FakeObjects {
    sha: String,
    manifest: String,
}

#[async_trait]
impl PreviewObjects for FakeObjects {
    async fn get_bytes(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        if key == "manifests/b1.json" {
            Ok(Some(self.manifest.as_bytes().to_vec()))
        } else if key == format!("blobs/{}", self.sha) {
            Ok(Some(HTML.as_bytes().to_vec()))
        } else {
            Ok(None)
        }
    }

    async fn get_stream(&self, key: &str) -> Result<Option<GatewayBody>, String> {
        Ok(self.get_bytes(key).await?.map(full_body))
    }
}

struct NoHost;

#[async_trait]
impl AppHost for NoHost {
    async fn connect(&self, _app_id: Uuid) -> Result<HostEndpoint, AppHostError> {
        Err(AppHostError::Unavailable)
    }

    async fn connect_host(
        &self,
        _app_id: Uuid,
        _host_ref: &str,
    ) -> Result<HostEndpoint, AppHostError> {
        Err(AppHostError::Unavailable)
    }
}

fn make_deps() -> (Arc<FakePreviewState>, PreviewGatewayDependencies) {
    let sha = "a".repeat(64);
    let manifest = format!(
        r#"[{{"path":"index.html","sha256":"{sha}","bytes":{},"contentType":"text/html"}}]"#,
        HTML.len()
    );
    let mut tickets = HashSet::new();
    tickets.insert("ticket-1".to_owned());
    let state = Arc::new(FakePreviewState {
        tickets: Mutex::new(tickets),
        role: Mutex::new("edit".to_owned()),
        builds: AtomicUsize::new(0),
    });
    let deps = PreviewGatewayDependencies::new(
        "preview.tulipfarm.test".to_owned(),
        String::new(),
        SHELL_ORIGIN.to_owned(),
        Arc::new(FakePreviewStore {
            state: state.clone(),
        }),
        Arc::new(FakeObjects { sha, manifest }),
        Arc::new(NoHost),
    );
    (state, deps)
}

fn client() -> Client {
    Client {
        address: "127.0.0.1".to_owned(),
        protocol: "http".to_owned(),
        host: HOST.to_owned(),
    }
}

async fn read_body(
    resp: http::Response<GatewayBody>,
) -> Result<(StatusCode, http::HeaderMap, String), Box<dyn std::error::Error>> {
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp.into_body().collect().await?.to_bytes();
    let text = String::from_utf8(bytes.to_vec())?;
    Ok((status, headers, text))
}

#[tokio::test]
async fn ticket_opens_one_preview_session_and_cannot_be_reused()
-> Result<(), Box<dyn std::error::Error>> {
    let (_state, deps) = make_deps();
    let gw = PreviewGateway::new(deps);

    let req1 = Request::builder()
        .method(Method::POST)
        .uri("/__tulipfarm/preview/enter")
        .header(header::HOST, HOST)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(full_body("ticket=ticket-1"))?;
    let (status1, headers1, body1) = read_body(gw.handle(req1, client()).await).await?;
    assert_eq!(status1, StatusCode::OK);
    assert_eq!(
        header_str(&headers1, "set-cookie"),
        Some(
            "__Host-tf_preview=token-1; Path=/; Max-Age=43200; Secure; HttpOnly; SameSite=None; Partitioned"
        )
    );
    assert_eq!(header_str(&headers1, "cache-control"), Some("no-store"));
    assert!(
        header_str(&headers1, "content-security-policy")
            .is_some_and(|v| v.ends_with("frame-ancestors https://app.tulipfarm.test"))
    );
    assert!(body1.contains(r#"fetch("/__tulipfarm/preview/check""#));
    assert!(body1.contains(r#""preview-blocked" }, "https://app.tulipfarm.test""#));

    let req2 = Request::builder()
        .method(Method::POST)
        .uri("/__tulipfarm/preview/enter")
        .header(header::HOST, HOST)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(full_body("ticket=ticket-1"))?;
    let (status2, headers2, body2) = read_body(gw.handle(req2, client()).await).await?;
    assert_eq!(status2, StatusCode::NOT_FOUND);
    assert!(header_str(&headers2, "set-cookie").is_none());
    assert!(body2.contains(r#""preview-expired" }, "https://app.tulipfarm.test""#));
    Ok(())
}

#[tokio::test]
async fn serves_draft_build_without_caching_and_stops_when_revoked()
-> Result<(), Box<dyn std::error::Error>> {
    let (state, deps) = make_deps();
    let gw = PreviewGateway::new(deps);

    let req = Request::builder()
        .uri("/")
        .header(header::HOST, HOST)
        .header(header::COOKIE, "__Host-tf_preview=token-1")
        .body(empty_body())?;
    let (status, headers, body) = read_body(gw.handle(req, client()).await).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, HTML);
    assert_eq!(header_str(&headers, "content-type"), Some("text/html"));
    assert_eq!(
        header_str(&headers, "content-length"),
        Some(HTML.len().to_string().as_str())
    );
    assert_eq!(header_str(&headers, "cache-control"), Some("no-store"));
    assert_eq!(
        header_str(&headers, "content-security-policy"),
        Some("frame-ancestors https://app.tulipfarm.test")
    );
    assert_eq!(
        header_str(&headers, "x-content-type-options"),
        Some("nosniff")
    );
    assert!(header_str(&headers, "set-cookie").is_none());

    let missing = Request::builder()
        .uri("/missing.js")
        .header(header::HOST, HOST)
        .header(header::COOKIE, "__Host-tf_preview=token-1")
        .body(empty_body())?;
    assert_eq!(
        gw.handle(missing, client()).await.status(),
        StatusCode::NOT_FOUND
    );

    let no_cookie = Request::builder()
        .uri("/")
        .header(header::HOST, HOST)
        .body(empty_body())?;
    assert_eq!(
        gw.handle(no_cookie, client()).await.status(),
        StatusCode::NOT_FOUND
    );

    let post_req = Request::builder()
        .method(Method::POST)
        .uri("/")
        .header(header::HOST, HOST)
        .header(header::COOKIE, "__Host-tf_preview=token-1")
        .header(header::ORIGIN, format!("http://{HOST}"))
        .body(full_body("a=1"))?;
    assert_eq!(
        gw.handle(post_req, client()).await.status(),
        StatusCode::NOT_FOUND
    );

    *state.role.lock().await = "use".to_owned();
    let revoked = Request::builder()
        .uri("/")
        .header(header::HOST, HOST)
        .header(header::COOKIE, "__Host-tf_preview=token-1")
        .body(empty_body())?;
    let (r_status, r_headers, _) = read_body(gw.handle(revoked, client()).await).await?;
    assert_eq!(r_status, StatusCode::FORBIDDEN);
    assert_eq!(header_str(&r_headers, "cache-control"), Some("no-store"));
    Ok(())
}

#[tokio::test]
async fn gateway_routes_previews_and_liveness_and_rate_limits()
-> Result<(), Box<dyn std::error::Error>> {
    let (_state, deps) = make_deps();
    let gw = Gateway::new(GatewayOptions {
        preview: deps,
        apps: None,
        server_options: ServerOptions::for_proxy_mode(ProxyMode::Direct),
        preview_server_options: ServerOptions::for_proxy_mode(ProxyMode::Direct),
        identity: Identity {
            version: "development".to_owned(),
            commit: "development".to_owned(),
        },
    });
    let remote = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 12345);

    let live_req = Request::builder()
        .uri("/health/live")
        .header(header::HOST, "10.0.0.5:3002")
        .body(empty_body())?;
    let (status, headers, body) = read_body(gw.handle(live_req, remote).await).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(header_str(&headers, "cache-control"), Some("no-store"));
    let json: serde_json::Value = serde_json::from_str(&body)?;
    assert_eq!(
        json,
        serde_json::json!({ "status": "ok", "version": "development", "commit": "development" })
    );

    let preview_health = Request::builder()
        .uri("/health/live")
        .header(header::HOST, HOST)
        .body(empty_body())?;
    let (ph_status, ph_headers, _) = read_body(gw.handle(preview_health, remote).await).await?;
    assert_eq!(ph_status, StatusCode::NOT_FOUND);
    assert_eq!(
        header_str(&ph_headers, "content-type"),
        Some("text/html; charset=utf-8")
    );

    let stray = Request::builder()
        .uri("/")
        .header(header::HOST, "www.preview.tulipfarm.test")
        .body(empty_body())?;
    assert_eq!(
        gw.handle(stray, remote).await.status(),
        StatusCode::NOT_FOUND
    );

    let other = Request::builder()
        .uri("/")
        .header(header::HOST, "api.tulipfarm.test")
        .body(empty_body())?;
    let (o_status, _, o_body) = read_body(gw.handle(other, remote).await).await?;
    assert_eq!(o_status, StatusCode::NOT_FOUND);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&o_body)?,
        serde_json::json!({ "error": "not-found" })
    );

    let (_s2, deps2) = make_deps();
    let preview_only = PreviewGateway::new(deps2);
    for _ in 0..1_200 {
        let r = Request::builder()
            .uri("/")
            .header(header::HOST, HOST)
            .header(header::COOKIE, "__Host-tf_preview=token-1")
            .body(empty_body())?;
        assert_eq!(
            preview_only.handle(r, client()).await.status(),
            StatusCode::OK
        );
    }
    let over = Request::builder()
        .uri("/")
        .header(header::HOST, HOST)
        .header(header::COOKIE, "__Host-tf_preview=token-1")
        .body(empty_body())?;
    let (lim_status, _, lim_body) = read_body(preview_only.handle(over, client()).await).await?;
    assert_eq!(lim_status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&lim_body)?,
        serde_json::json!({ "error": "rate-limit-exceeded" })
    );
    Ok(())
}

struct ApiCall {
    line: String,
    headers: http::HeaderMap,
    body: Vec<u8>,
}

async fn spawn_api() -> Result<(String, Arc<Mutex<Vec<ApiCall>>>), Box<dyn std::error::Error>> {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let origin = format!("http://{}", listener.local_addr()?);
    let seen = calls.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let seen = seen.clone();
            let service = hyper::service::service_fn(move |req: Request<hyper::body::Incoming>| {
                let seen = seen.clone();
                async move {
                    let (parts, body) = req.into_parts();
                    let body = body.collect().await?.to_bytes().to_vec();
                    seen.lock().await.push(ApiCall {
                        line: format!("{} {}", parts.method, parts.uri),
                        headers: parts.headers,
                        body,
                    });
                    let response = http::Response::builder()
                        .status(StatusCode::CREATED)
                        .header("content-type", "application/json")
                        .header("retry-after", "7")
                        .header("set-cookie", "leak=1")
                        .header("x-internal", "secret")
                        .body(full_body(r#"{"ok":true}"#))
                        .unwrap_or_else(|_| http::Response::new(empty_body()));
                    Ok::<_, hyper::Error>(response)
                }
            });
            tokio::spawn(async move {
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(hyper_util::rt::TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    Ok((origin, calls))
}

fn api_request(method: Method, uri: &str, body: &str) -> Result<Request<GatewayBody>, http::Error> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(header::HOST, HOST)
        .header(header::COOKIE, "__Host-tf_preview=token-1")
        .header(header::ORIGIN, format!("http://{HOST}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, "Bearer app-supplied")
        .header("idempotency-key", "row-1")
        .header("tulipfarm-private-app-viewer", "forged")
        .body(full_body(body.to_owned()))
}

#[tokio::test]
async fn private_api_requests_reach_the_api_as_the_signed_in_viewer()
-> Result<(), Box<dyn std::error::Error>> {
    let (origin, calls) = spawn_api().await?;
    let (_state, mut deps) = make_deps();
    deps.private_api = Some(PrivateApi::new(&origin, "viewer-secret")?);
    let gw = PreviewGateway::new(deps);

    let req = api_request(
        Method::POST,
        "/_tulipfarm/v1/tables/t%31/rows?limit=2&after=a%2Fb",
        r#"{"rows":[]}"#,
    )?;
    let (status, headers, body) = read_body(gw.handle(req, client()).await).await?;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(body, r#"{"ok":true}"#);
    assert_eq!(header_str(&headers, "retry-after"), Some("7"));
    assert_eq!(header_str(&headers, "cache-control"), Some("no-store"));
    assert_eq!(
        header_str(&headers, "x-content-type-options"),
        Some("nosniff")
    );
    assert!(header_str(&headers, "set-cookie").is_none());
    assert!(header_str(&headers, "x-internal").is_none());

    let calls = calls.lock().await;
    let call = calls.first().ok_or("the API was not called")?;
    assert_eq!(
        call.line,
        "POST /v1/private-app-api/tables/t%31/rows?limit=2&after=a%2Fb"
    );
    assert_eq!(call.body, br#"{"rows":[]}"#);
    assert_eq!(header_str(&call.headers, "idempotency-key"), Some("row-1"));
    assert_eq!(
        header_str(&call.headers, "content-type"),
        Some("application/json")
    );
    assert!(header_str(&call.headers, "cookie").is_none());
    assert!(header_str(&call.headers, "authorization").is_none());
    let claims: Vec<_> = call
        .headers
        .get_all("tulipfarm-private-app-viewer")
        .iter()
        .collect();
    assert_eq!(claims.len(), 1);
    let (payload, _) = claims[0]
        .to_str()?
        .split_once('.')
        .ok_or("unsigned claim")?;
    let claim: serde_json::Value = serde_json::from_slice(&base64::Engine::decode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        payload,
    )?)?;
    assert_eq!(claim["workspaceId"], Uuid::from_u128(1).to_string());
    assert_eq!(claim["appId"], Uuid::from_u128(2).to_string());
    assert_eq!(claim["membershipId"], Uuid::from_u128(3).to_string());
    assert_eq!(claim["mode"], "draft");
    Ok(())
}

#[tokio::test]
async fn private_api_refuses_what_an_app_may_not_do() -> Result<(), Box<dyn std::error::Error>> {
    let (origin, calls) = spawn_api().await?;
    let (state, mut deps) = make_deps();
    deps.private_api = Some(PrivateApi::new(&origin, "viewer-secret")?);
    let gw = PreviewGateway::new(deps);

    for (method, uri) in [
        (Method::GET, "/_tulipfarm/v1/billing"),
        (Method::GET, "/_tulipfarm/v1/me/x"),
        (Method::DELETE, "/_tulipfarm/v1/workflows/w"),
        (
            Method::GET,
            "/_tulipfarm/v1/tables/%2e%2e/%2e%2e/workspaces",
        ),
        (Method::GET, "/_tulipfarm/v1/tables/..%2f..%2fworkspaces"),
        (Method::GET, "/_tulipfarm/v1/tables//rows"),
        (Method::GET, "/_tulipfarm/v1"),
    ] {
        let (status, _, body) =
            read_body(gw.handle(api_request(method, uri, "")?, client()).await).await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{uri}");
        assert_eq!(
            body, r#"{"error":"private-app-capability-denied"}"#,
            "{uri}"
        );
    }

    let mut cross_site = api_request(Method::POST, "/_tulipfarm/v1/tables/t/rows", "{}")?;
    cross_site
        .headers_mut()
        .insert(header::ORIGIN, "https://evil.test".parse()?);
    assert_eq!(
        gw.handle(cross_site, client()).await.status(),
        StatusCode::FORBIDDEN
    );

    let mut signed_out = api_request(Method::GET, "/_tulipfarm/v1/me", "")?;
    signed_out.headers_mut().remove(header::COOKIE);
    assert_eq!(
        gw.handle(signed_out, client()).await.status(),
        StatusCode::NOT_FOUND
    );

    let large = "x".repeat(10 * 1024 * 1024 + 1);
    let too_large = api_request(Method::POST, "/_tulipfarm/v1/files", &large)?;
    assert_eq!(
        gw.handle(too_large, client()).await.status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );

    *state.role.lock().await = "use".to_owned();
    assert_eq!(
        gw.handle(api_request(Method::GET, "/_tulipfarm/v1/me", "")?, client())
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert!(calls.lock().await.is_empty());
    Ok(())
}

#[tokio::test]
async fn private_api_says_when_it_is_unavailable() -> Result<(), Box<dyn std::error::Error>> {
    let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let origin = format!("http://{}", closed.local_addr()?);
    drop(closed);
    for private_api in [None, Some(PrivateApi::new(&origin, "viewer-secret")?)] {
        let (_state, mut deps) = make_deps();
        deps.private_api = private_api;
        let gw = PreviewGateway::new(deps);
        let req = api_request(Method::GET, "/_tulipfarm/v1/tables", "")?;
        let (status, _, body) = read_body(gw.handle(req, client()).await).await?;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body, r#"{"error":"private-app-api-unavailable"}"#);
    }
    Ok(())
}
