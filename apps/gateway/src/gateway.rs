//! Top-level host router (port of `src/gateway.ts`).

#![forbid(unsafe_code)]

use crate::config::BuildIdentity;
use crate::http::json_response;
use crate::preview::PreviewGateway;
use crate::public_apps::PublicAppsGateway;
use axum::Router;
use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::http::{Method, Request, StatusCode};
use axum::response::Response;
use std::net::SocketAddr;
use std::sync::Arc;

pub struct GatewayState {
    pub identity: BuildIdentity,
    pub health_body: String,
    pub preview: PreviewGateway,
    pub public_apps: Option<PublicAppsGateway>,
}

#[derive(serde::Serialize)]
struct HealthPayload<'a> {
    status: &'a str,
    version: &'a str,
    commit: &'a str,
}

impl GatewayState {
    pub fn new(
        identity: BuildIdentity,
        preview: PreviewGateway,
        public_apps: Option<PublicAppsGateway>,
    ) -> Self {
        let health_body = serde_json::to_string(&HealthPayload {
            status: "ok",
            version: &identity.version,
            commit: &identity.commit,
        })
        .unwrap_or_else(|_| {
            r#"{"status":"ok","version":"development","commit":"development"}"#.to_string()
        });
        Self {
            identity,
            health_body,
            preview,
            public_apps,
        }
    }
}

pub fn build_router(state: Arc<GatewayState>) -> Router {
    Router::new().fallback(dispatch).with_state(state)
}

async fn dispatch(
    State(state): State<Arc<GatewayState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request<Body>,
) -> Response {
    let started = std::time::Instant::now();
    let method = req.method().as_str().to_string();
    let path = req.uri().path().to_string();

    // 1. Preview host routing
    let req = match state.preview.try_handle(req, peer).await {
        Ok(resp) => {
            record_gateway_http(&method, "preview", resp.status().as_u16(), started);
            return resp;
        }
        Err(req) => *req,
    };

    // 2. Public app host routing
    let req = if let Some(public_apps) = &state.public_apps {
        match public_apps.try_handle(req, peer).await {
            Ok(resp) => {
                record_gateway_http(&method, "public-app", resp.status().as_u16(), started);
                return resp;
            }
            Err(req) => *req,
        }
    } else {
        req
    };

    // 3. Default gateway host: GET/HEAD /health/live, else 404 JSON
    if path == "/health/live" {
        if *req.method() == Method::GET {
            return json_response(StatusCode::OK, state.health_body.clone());
        }
        if *req.method() == Method::HEAD {
            let mut resp = json_response(StatusCode::OK, String::new());
            if let Ok(len) = state.health_body.len().to_string().parse() {
                resp.headers_mut()
                    .insert(axum::http::header::CONTENT_LENGTH, len);
            }
            return resp;
        }
    }

    let resp = json_response(
        StatusCode::NOT_FOUND,
        r#"{"error":"not-found"}"#.to_string(),
    );
    record_gateway_http(&method, "unmatched", resp.status().as_u16(), started);
    resp
}

fn record_gateway_http(method: &str, route: &str, status: u16, started: std::time::Instant) {
    let duration_secs = started.elapsed().as_secs_f64();
    if let Some(telemetry) = tulipfarm_telemetry::CloudTelemetry::global() {
        let error_code = if status >= 500 {
            Some("http_5xx")
        } else if status >= 400 {
            Some("http_4xx")
        } else {
            None
        };
        telemetry.record_http_request(method, route, status, duration_secs, error_code);
    }
    if status >= 500 {
        tracing::error!(
            method = %method,
            route = %route,
            status = status,
            duration_ms = (duration_secs * 1000.0) as u64,
            "gateway http request failed"
        );
    }
}
