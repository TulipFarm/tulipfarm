//! Public app host sub-router (port of `src/public-apps.ts`).

#![forbid(unsafe_code)]

use crate::app_host::AppHost;
use crate::http::{client_of, json_response};
use crate::live_requests::{LiveRequestStore, ServedApp, open_live_request};
use crate::names::app_name_of;
use crate::relay::{AnswerOptions, RateLimiter, Relay, TtlCache, answer};
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use axum::response::Response;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

const PUBLIC_RATE_LIMIT: usize = 1_200;
const ROUTE_CACHE_TTL: Duration = Duration::from_secs(15);

#[derive(Debug, Clone)]
pub struct PublicAppRoute {
    pub app_id: String,
    pub workspace_id: String,
    pub has_approved_views: bool,
}

pub struct PublicAppsGateway {
    pub domain: String,
    pub trusted_hops: usize,
    pub app_host: Arc<dyn AppHost>,
    pub relay: Arc<Relay>,
    pub rate_limiter: RateLimiter,
    pub route_cache: TtlCache<Option<PublicAppRoute>>,
    pub live_requests: Option<Arc<dyn LiveRequestStore>>,
    /// When set (e.g. local benchmarking), routes every valid app name directly to `app_host`.
    pub direct_bench_mode: bool,
}

impl PublicAppsGateway {
    pub fn new(
        domain: String,
        trusted_hops: usize,
        app_host: Arc<dyn AppHost>,
        relay: Arc<Relay>,
        live_requests: Option<Arc<dyn LiveRequestStore>>,
        direct_bench_mode: bool,
    ) -> Self {
        Self {
            domain,
            trusted_hops,
            app_host,
            relay,
            rate_limiter: RateLimiter::new(Duration::from_secs(60), PUBLIC_RATE_LIMIT),
            route_cache: TtlCache::new(ROUTE_CACHE_TTL, 10_000),
            live_requests,
            direct_bench_mode,
        }
    }

    pub async fn try_handle(
        &self,
        req: Request<Body>,
        peer: SocketAddr,
    ) -> Result<Response, Box<Request<Body>>> {
        let host = req
            .headers()
            .get(header::HOST)
            .and_then(|v| v.to_str().ok());
        let Some(name_opt) = app_name_of(host, &self.domain) else {
            return Err(Box::new(req));
        };

        let Some(app_name) = name_opt else {
            return Ok(json_response(
                StatusCode::NOT_FOUND,
                r#"{"error":"not-found"}"#.to_string(),
            ));
        };

        let client = client_of(req.headers(), peer, self.trusted_hops);
        if !self.rate_limiter.allow(&client.address).await {
            return Ok(answer(
                req.headers(),
                AnswerOptions {
                    status: StatusCode::TOO_MANY_REQUESTS,
                    code: "rate-limited",
                    title: "Too many requests",
                    detail: "Too many requests. Please retry shortly.",
                    retry_after: Some(5),
                    refresh: false,
                    frame_ancestors: None,
                },
            ));
        }

        let route = if self.direct_bench_mode {
            Some(PublicAppRoute {
                app_id: app_name.clone(),
                workspace_id: "bench".to_string(),
                has_approved_views: false,
            })
        } else {
            self.route_cache.get(&app_name).await.flatten()
        };

        let Some(route) = route else {
            return Ok(json_response(
                StatusCode::NOT_FOUND,
                r#"{"error":"not-found"}"#.to_string(),
            ));
        };

        let live_guard = if let Some(store) = &self.live_requests {
            let served = ServedApp {
                workspace_id: route.workspace_id.clone(),
                app_id: route.app_id.clone(),
                has_approved_views: route.has_approved_views,
            };
            match open_live_request(store, &served).await {
                Ok(g) => g,
                Err(err) => {
                    tracing::warn!(error = %err, "failed to mint live request handle");
                    return Ok(answer(
                        req.headers(),
                        AnswerOptions {
                            status: StatusCode::SERVICE_UNAVAILABLE,
                            code: "live-request-failed",
                            title: "Service unavailable",
                            detail: "Could not initialize app session.",
                            retry_after: Some(1),
                            refresh: false,
                            frame_ancestors: None,
                        },
                    ));
                }
            }
        } else {
            None
        };

        let path_and_query = req
            .uri()
            .path_and_query()
            .map(|pq| pq.as_str().to_string())
            .unwrap_or_else(|| "/".to_string());
        let method = req.method().clone();
        let headers = req.headers().clone();
        let body = req.into_body();
        let app_host = Arc::clone(&self.app_host);
        let app_id = route.app_id.clone();

        let resp = self
            .relay
            .forward_http(
                &format!("app:{app_id}"),
                method,
                &path_and_query,
                &headers,
                body,
                &client,
                live_guard.as_ref().map(|g| g.handle.as_str()),
                None,
                || {
                    let ah = Arc::clone(&app_host);
                    let id = app_id.clone();
                    async move { ah.connect(&id).await.map_err(|e| e.to_string()) }
                },
            )
            .await;

        if let Some(guard) = live_guard {
            guard.close().await;
        }
        Ok(resp)
    }
}
