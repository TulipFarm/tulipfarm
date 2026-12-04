#![forbid(unsafe_code)]

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use http::{HeaderMap, Method, Request, Response, StatusCode, header};
use http_body_util::BodyExt;
use hyper_util::rt::TokioIo;
use tulipfarm_apps::{
    AppHost, AppHostError, AppRouteKind, AppRouteStatus, CurrentAppRoute, HostEndpoint, HostMatch,
    app_name_of,
};
use tulipfarm_db::DbError;
use uuid::Uuid;

use crate::forward::client_headers;
use crate::http::{
    Client, GatewayBody, GatewayResponse, RateLimiter, empty_body, header_str,
    request_boundary_error,
};
use crate::live_requests::{LiveRequest, LiveRequestStore, ServedApp};
use crate::relay::{
    Answer, CACHE_ENTRIES, DEFAULT_KEEPALIVE, Destination, GuardedBody, Relay, RelayRequest,
    RelayResult, TtlCache, UpgradeRelayResult, answer_response, raw_answer_response,
};
use crate::websocket::bridge_upgraded;

const LOOKUP_TTL: Duration = Duration::from_secs(15);
const DEFAULT_RENEW: Duration = Duration::from_secs(20);
const DEFAULT_SWEEP: Duration = Duration::from_secs(60);
const UNFRAMED: &str = "'none'";

pub struct StaticFile {
    pub content_type: String,
    pub bytes: u64,
    pub body: GatewayBody,
}

#[async_trait]
pub trait RouteLookup: Send + Sync {
    async fn route(&self, name: &str) -> Result<Option<CurrentAppRoute>, DbError>;
}

#[async_trait]
pub trait ReleaseFiles: Send + Sync {
    async fn read(&self, release_id: Uuid, path: &str) -> Result<Option<StaticFile>, String>;
}

pub struct LiveRequestsConfig {
    pub store: Arc<dyn LiveRequestStore>,
    pub renew_interval: Duration,
    pub sweep_interval: Duration,
}

impl LiveRequestsConfig {
    pub fn new(store: Arc<dyn LiveRequestStore>) -> Self {
        Self {
            store,
            renew_interval: DEFAULT_RENEW,
            sweep_interval: DEFAULT_SWEEP,
        }
    }
}

pub struct PublicAppsDependencies {
    pub domain: String,
    pub routes: Arc<dyn RouteLookup>,
    pub host: Arc<dyn AppHost>,
    pub files: Option<Arc<dyn ReleaseFiles>>,
    pub wake_budget: Duration,
    pub keepalive: Duration,
    pub live_requests: Option<LiveRequestsConfig>,
}

impl PublicAppsDependencies {
    pub fn new(domain: String, routes: Arc<dyn RouteLookup>, host: Arc<dyn AppHost>) -> Self {
        Self {
            domain,
            routes,
            host,
            files: None,
            wake_budget: Duration::from_secs(30),
            keepalive: DEFAULT_KEEPALIVE,
            live_requests: None,
        }
    }
}

#[derive(Clone)]
enum PublicApp {
    Static { release_id: Uuid },
    Missing,
    Unavailable,
    Server { app: ServedApp, data_views: bool },
}

struct ServerDestination {
    app_id: Uuid,
    key: String,
    host: Arc<dyn AppHost>,
}

#[async_trait]
impl Destination for ServerDestination {
    fn key(&self) -> &str {
        &self.key
    }

    async fn connect(&self) -> Result<HostEndpoint, AppHostError> {
        self.host.connect(self.app_id).await
    }
}

pub struct PublicAppsGateway {
    domain: String,
    routes: Arc<dyn RouteLookup>,
    host: Arc<dyn AppHost>,
    files: Option<Arc<dyn ReleaseFiles>>,
    live_requests: Option<LiveRequestsConfig>,
    lookups: TtlCache<PublicApp>,
    relay: Arc<Relay>,
    rate_limiter: RateLimiter,
    sweep_task: Option<tokio::task::JoinHandle<()>>,
}

impl PublicAppsGateway {
    pub fn new(deps: PublicAppsDependencies) -> Self {
        let sweep_task = deps.live_requests.as_ref().map(|cfg| {
            let store = cfg.store.clone();
            let interval = cfg.sweep_interval;
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(interval);
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    if let Err(err) = store.sweep().await {
                        tracing::error!(error = %err, "App request handle sweep failed");
                    }
                }
            })
        });

        Self {
            domain: deps.domain.to_ascii_lowercase(),
            routes: deps.routes,
            host: deps.host,
            files: deps.files,
            live_requests: deps.live_requests,
            lookups: TtlCache::new(LOOKUP_TTL, CACHE_ENTRIES),
            relay: Arc::new(Relay::new(deps.wake_budget, deps.keepalive)),
            rate_limiter: RateLimiter::new(1_200, Duration::from_secs(60), CACHE_ENTRIES),
            sweep_task,
        }
    }

    pub fn matches_host(&self, host: Option<&str>) -> bool {
        !matches!(app_name_of(host, &self.domain), HostMatch::NotForDomain)
    }

    async fn has_data_views(&self, app: ServedApp) -> bool {
        let Some(cfg) = &self.live_requests else {
            return false;
        };
        match cfg.store.data_release(app).await {
            Ok(Some(_)) => true,
            Ok(None) => false,
            Err(err) => {
                tracing::error!(error = %err, "App data views check failed");
                false
            }
        }
    }

    async fn find_app(&self, name: &str) -> Result<PublicApp, DbError> {
        let found = self.routes.route(name).await?;
        let Some(found) = found else {
            return Ok(PublicApp::Missing);
        };
        let Some(route) = found.route else {
            return Ok(PublicApp::Missing);
        };
        let served = match route.kind {
            AppRouteKind::Server => true,
            AppRouteKind::Static { .. } => self.files.is_some(),
        };
        if !served {
            return Ok(PublicApp::Missing);
        }
        if route.status != AppRouteStatus::Active {
            return Ok(PublicApp::Unavailable);
        }
        match route.kind {
            AppRouteKind::Static { release_id } => match release_id {
                Some(release_id) => Ok(PublicApp::Static { release_id }),
                None => Ok(PublicApp::Unavailable),
            },
            AppRouteKind::Server => {
                let app = ServedApp {
                    workspace_id: found.workspace_id,
                    app_id: found.app_id,
                };
                let data_views = self.has_data_views(app).await;
                Ok(PublicApp::Server { app, data_views })
            }
        }
    }

    async fn resolve(&self, host: Option<&str>) -> Result<PublicApp, DbError> {
        let HostMatch::Matched(name) = app_name_of(host, &self.domain) else {
            return Ok(PublicApp::Missing);
        };
        self.lookups
            .get_or_load(&name, || self.find_app(&name))
            .await
    }

    async fn open_live(&self, app: ServedApp, data_views: bool) -> Option<(LiveRequest, String)> {
        if !data_views {
            return None;
        }
        let cfg = self.live_requests.as_ref()?;
        LiveRequest::open(cfg.store.clone(), app, cfg.renew_interval).await
    }

    async fn serve_static(
        &self,
        method: &Method,
        path: &str,
        req_headers: &HeaderMap,
        release_id: Uuid,
    ) -> GatewayResponse {
        if *method != Method::GET && *method != Method::HEAD {
            return Response::builder()
                .status(StatusCode::METHOD_NOT_ALLOWED)
                .header(header::ALLOW, "GET, HEAD")
                .header(header::CACHE_CONTROL, "no-store")
                .body(empty_body())
                .unwrap_or_else(|_| Response::new(empty_body()));
        }
        let Some(files) = &self.files else {
            return answer_response(req_headers, Answer::NotFound, None, UNFRAMED);
        };
        let file = match files.read(release_id, path).await {
            Ok(Some(f)) => f,
            Ok(None) => return answer_response(req_headers, Answer::NotFound, None, UNFRAMED),
            Err(err) => {
                tracing::error!(error = %err, "Static release file read failed");
                return answer_response(req_headers, Answer::Unavailable, None, UNFRAMED);
            }
        };
        let body = if *method == Method::HEAD {
            empty_body()
        } else {
            file.body
        };
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, file.content_type)
            .header(header::CONTENT_LENGTH, file.bytes.to_string())
            .header(header::CACHE_CONTROL, "public, max-age=60")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(body)
            .unwrap_or_else(|_| Response::new(empty_body()))
    }

    pub async fn handle(&self, mut req: Request<GatewayBody>, client: Client) -> GatewayResponse {
        let is_upgrade = req.headers().get(header::UPGRADE).is_some();

        if is_upgrade {
            return self.handle_upgrade(req, client).await;
        }

        if !self.rate_limiter.allow(&client.address) {
            return answer_response(req.headers(), Answer::RateLimited, None, UNFRAMED);
        }

        let host = header_str(req.headers(), "host").map(ToOwned::to_owned);
        let app = match self.resolve(host.as_deref()).await {
            Ok(app) => app,
            Err(err) => {
                if let Some(resp) = request_boundary_error(&err) {
                    return resp;
                }
                tracing::error!(error = %err, "App route resolution failed");
                return answer_response(req.headers(), Answer::Unavailable, None, UNFRAMED);
            }
        };

        let method = req.method().clone();
        let path_and_query = req
            .uri()
            .path_and_query()
            .map(|pq| pq.as_str().to_owned())
            .unwrap_or_else(|| "/".to_owned());
        let path_only = req.uri().path().to_owned();

        match app {
            PublicApp::Static { release_id } => {
                self.serve_static(&method, &path_only, req.headers(), release_id)
                    .await
            }
            PublicApp::Missing => answer_response(req.headers(), Answer::NotFound, None, UNFRAMED),
            PublicApp::Unavailable => {
                answer_response(req.headers(), Answer::Unavailable, None, UNFRAMED)
            }
            PublicApp::Server { app, data_views } => {
                let opened = self.open_live(app, data_views).await;
                let handle_str = opened.as_ref().map(|(_, h)| h.clone());
                let dest = ServerDestination {
                    app_id: app.app_id,
                    key: app.app_id.to_string(),
                    host: self.host.clone(),
                };
                let req_headers = req.headers().clone();
                let body = std::mem::replace(req.body_mut(), empty_body());
                let result = match self
                    .relay
                    .request(
                        &method,
                        &path_and_query,
                        &req_headers,
                        body,
                        &client,
                        &dest,
                        handle_str.as_deref(),
                    )
                    .await
                {
                    Ok(r) => r,
                    Err(AppHostError::Unavailable) => {
                        return answer_response(&req_headers, Answer::Unavailable, None, UNFRAMED);
                    }
                    Err(err) => {
                        tracing::error!(error = %err, "App request failed");
                        return answer_response(&req_headers, Answer::Unavailable, None, UNFRAMED);
                    }
                };
                match result {
                    RelayResult::Answer {
                        answer,
                        retry_after_seconds,
                    } => answer_response(&req_headers, answer, retry_after_seconds, UNFRAMED),
                    RelayResult::Response(resp) => {
                        let status = resp.status();
                        let hdrs = client_headers(resp.headers(), false);
                        let resp_body = match opened {
                            Some((live, _)) => {
                                GuardedBody::new(resp.into_body(), live).boxed_unsync()
                            }
                            None => resp.into_body(),
                        };
                        let mut out = Response::new(resp_body);
                        *out.status_mut() = status;
                        *out.headers_mut() = hdrs;
                        out
                    }
                }
            }
        }
    }

    async fn handle_upgrade(
        &self,
        mut req: Request<GatewayBody>,
        client: Client,
    ) -> GatewayResponse {
        if !self.relay.allow_upgrade(&client.address) {
            return raw_answer_response(Answer::RateLimited);
        }
        let host = header_str(req.headers(), "host").map(ToOwned::to_owned);
        let app = match self.resolve(host.as_deref()).await {
            Ok(app) => app,
            Err(err) => {
                tracing::error!(error = %err, "App upgrade resolution failed");
                return raw_answer_response(Answer::Unavailable);
            }
        };
        let PublicApp::Server { app, data_views } = app else {
            return raw_answer_response(match app {
                PublicApp::Unavailable => Answer::Unavailable,
                _ => Answer::NotFound,
            });
        };

        let opened = self.open_live(app, data_views).await;
        let handle_str = opened.as_ref().map(|(_, h)| h.clone());
        let dest = ServerDestination {
            app_id: app.app_id,
            key: app.app_id.to_string(),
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
                    request_handle: handle_str.as_deref(),
                },
                &dest,
                |h| h,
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
                let on_upgrade = hyper::upgrade::on(&mut req);
                tokio::spawn(async move {
                    let _live_guard = opened.map(|(live, _)| live);
                    if let Ok(client_upgraded) = on_upgrade.await {
                        bridge_upgraded(
                            TokioIo::new(client_upgraded),
                            TokioIo::new(upstream),
                            is_websocket,
                            keepalive,
                            None,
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
}

impl Drop for PublicAppsGateway {
    fn drop(&mut self) {
        if let Some(task) = self.sweep_task.take() {
            task.abort();
        }
    }
}
