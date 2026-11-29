//! Axum router assembly for `tulipfarm-api` (Wave 1 foundation).

use crate::config::ApiConfig;
use crate::events::ConversationEventHub;
use crate::health;
use crate::security::{RateLimiter, SecurityConfig, security_middleware};
use axum::Json;
use axum::Router;
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::get;
use deadpool_postgres::Pool;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<ApiConfig>,
    pub pool: Option<Pool>,
    pub http_client: reqwest::Client,
    pub events: ConversationEventHub,
}

pub fn build_app(state: AppState) -> Router {
    let sec_cfg = Arc::new(SecurityConfig {
        web_origin: state.config.web_origin.clone(),
        proxy_mode: state.config.proxy_mode,
        rate_limit_per_minute: state.config.rate_limit_per_minute,
    });
    let limiter = RateLimiter::new(Duration::from_secs(60));

    Router::new()
        .route("/", get(health::root_info))
        .route("/v1/health/live", get(health::liveness))
        .route("/v1/health", get(health::health))
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(json!({ "error": "not-found" }))) })
        .layer(middleware::from_fn_with_state(
            (sec_cfg, limiter),
            security_middleware,
        ))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ProxyMode;
    use axum::body::Body;
    use axum::http::{HeaderValue, Method, Request};
    use http_body_util::BodyExt as _;
    use tower::ServiceExt as _;

    fn test_state() -> AppState {
        AppState {
            config: Arc::new(ApiConfig {
                host: "127.0.0.1".into(),
                port: 3001,
                database_url: "postgres://localhost/test".into(),
                better_auth_secret: "test-secret-at-least-32-characters-long".into(),
                web_origin: "http://localhost:5173".into(),
                proxy_mode: ProxyMode::Direct,
                rate_limit_per_minute: 300,
                temporal_ui_url: None,
                version: "0.1.0-test".into(),
                commit: "abc1234".into(),
            }),
            pool: None,
            http_client: reqwest::Client::new(),
            events: ConversationEventHub::new(),
        }
    }

    #[tokio::test]
    async fn liveness_returns_ok_and_security_headers() {
        let app = build_app(test_state());
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/v1/health/live")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers().get("x-frame-options").unwrap(), "DENY");
        assert_eq!(
            resp.headers().get("referrer-policy").unwrap(),
            "no-referrer"
        );
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["status"], "ok");
        assert_eq!(json["commit"], "abc1234");
    }

    #[tokio::test]
    async fn health_returns_503_when_db_unconfigured() {
        let app = build_app(test_state());
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/v1/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn cors_allows_configured_web_origin_and_blocks_others() {
        let app = build_app(test_state());
        let ok_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::OPTIONS)
                    .uri("/v1/health/live")
                    .header("origin", HeaderValue::from_static("http://localhost:5173"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            ok_resp
                .headers()
                .get("access-control-allow-origin")
                .unwrap(),
            "http://localhost:5173"
        );

        let blocked_resp = app
            .oneshot(
                Request::builder()
                    .method(Method::OPTIONS)
                    .uri("/v1/health/live")
                    .header("origin", HeaderValue::from_static("https://evil.example"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(
            blocked_resp
                .headers()
                .get("access-control-allow-origin")
                .is_none()
        );
    }

    #[tokio::test]
    async fn fallback_returns_404_not_found() {
        let app = build_app(test_state());
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/v1/does-not-exist")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }
}
