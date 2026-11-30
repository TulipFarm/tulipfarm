//! Security headers, CORS, origin verification, per-IP rate limiting, and
//! request-boundary error mapping.
//!
//! Mirrors `apps/api/src/security.ts` and `apps/api/src/authenticated-routes.ts`.

use crate::config::ProxyMode;
use axum::Json;
use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_CREDENTIALS, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS, CACHE_CONTROL,
    CONTENT_SECURITY_POLICY, HeaderName, HeaderValue, ORIGIN, REFERRER_POLICY, RETRY_AFTER, VARY,
    X_CONTENT_TYPE_OPTIONS, X_FRAME_OPTIONS,
};
use axum::http::{HeaderMap, Method, Request, Response, StatusCode};
use axum::middleware::Next;
use axum::response::IntoResponse;
use serde_json::json;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_postgres::error::SqlState;

pub const DIAGNOSTIC_RATE_LIMIT_PER_MINUTE: u32 = 6;

const CSP_VALUE: &str =
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const PERMISSIONS_POLICY_VALUE: &str = "camera=(), microphone=(), geolocation=()";
const ALLOWED_METHODS: &str = "GET,POST,PUT,PATCH,DELETE,OPTIONS";
const ALLOWED_HEADERS: &str =
    "authorization,content-type,x-captcha-response,x-tulipfarm-expected-session";

#[derive(Debug, Clone)]
pub struct SecurityConfig {
    pub web_origin: String,
    pub proxy_mode: ProxyMode,
    pub rate_limit_per_minute: u32,
}

#[derive(Debug)]
struct WindowCounter {
    count: u32,
    window_start: Instant,
}

/// Fixed-window per-IP rate limiter matching Fastify `@fastify/rate-limit` semantics.
#[derive(Debug, Clone)]
pub struct RateLimiter {
    inner: Arc<Mutex<HashMap<(String, &'static str), WindowCounter>>>,
    window: Duration,
}

impl RateLimiter {
    pub fn new(window: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
            window,
        }
    }

    /// Returns `Ok(())` if allowed, or `Err(retry_after_secs)` if exceeded.
    pub fn check(&self, ip: &str, bucket: &'static str, limit: u32) -> Result<(), u64> {
        let now = Instant::now();
        let mut map = self.inner.lock().expect("rate limiter mutex poisoned");
        if map.len() > 10_000 {
            map.retain(|_, v| now.duration_since(v.window_start) < self.window);
        }
        let entry = map
            .entry((ip.to_string(), bucket))
            .or_insert_with(|| WindowCounter {
                count: 0,
                window_start: now,
            });
        let elapsed = now.duration_since(entry.window_start);
        if elapsed >= self.window {
            entry.count = 1;
            entry.window_start = now;
            return Ok(());
        }
        if entry.count >= limit {
            let remaining = self.window.saturating_sub(elapsed);
            return Err(remaining.as_secs().max(1));
        }
        entry.count += 1;
        Ok(())
    }
}

/// Extract client IP respecting `API_PROXY_MODE`.
pub fn client_ip(headers: &HeaderMap, peer: Option<SocketAddr>, mode: ProxyMode) -> String {
    match mode {
        ProxyMode::Direct => peer
            .map(|a| a.ip().to_string())
            .unwrap_or_else(|| "127.0.0.1".to_string()),
        ProxyMode::ReverseProxy | ProxyMode::AzureContainerApps => {
            if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok())
                && let Some(first) = xff.split(',').next().map(str::trim)
                && first.parse::<IpAddr>().is_ok()
            {
                return first.to_string();
            }
            peer.map(|a| a.ip().to_string())
                .unwrap_or_else(|| "127.0.0.1".to_string())
        }
    }
}

/// Returns true if the request is a state-changing HTTP method.
pub fn is_mutating_method(method: &Method) -> bool {
    matches!(
        *method,
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    )
}

/// Validate `Origin` on mutating browser requests.
/// Allows requests without an `Origin` header (non-browser clients / same-origin CLI)
/// or with `Origin` matching `web_origin`.
pub fn check_origin(headers: &HeaderMap, method: &Method, web_origin: &str) -> bool {
    if !is_mutating_method(method) {
        return true;
    }
    let Some(origin) = headers.get(ORIGIN).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    origin == web_origin
}

fn is_app_data_path(path: &str) -> bool {
    path == "/v1/app-data" || path.starts_with("/v1/app-data/")
}

/// Middleware applying header stripping, rate limiting, CORS, and security headers.
pub async fn security_middleware(
    State((cfg, limiter)): State<(Arc<SecurityConfig>, RateLimiter)>,
    mut req: Request<Body>,
    next: Next,
) -> Response<Body> {
    let path = req.uri().path().to_string();
    let app_data = is_app_data_path(&path);

    // Strip internal app-server headers on all non-app-data routes.
    if !app_data {
        req.headers_mut().remove("tulipfarm-app-key");
        req.headers_mut().remove("tulipfarm-request");
    }

    // Rate limiting (unlimited on /v1/health/live and /v1/app-data/*).
    if path != "/v1/health/live" && !app_data {
        let peer = req
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|c| c.0);
        let ip = client_ip(req.headers(), peer, cfg.proxy_mode);
        let (bucket, limit) = if path == "/v1/health" {
            (
                "health",
                cfg.rate_limit_per_minute
                    .max(DIAGNOSTIC_RATE_LIMIT_PER_MINUTE),
            )
        } else {
            ("general", cfg.rate_limit_per_minute)
        };
        if let Err(retry_after) = limiter.check(&ip, bucket, limit) {
            let mut resp = (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({ "error": "rate-limit-exceeded" })),
            )
                .into_response();
            if let Ok(val) = HeaderValue::from_str(&retry_after.to_string()) {
                resp.headers_mut().insert(RETRY_AFTER, val);
            }
            apply_security_headers(resp.headers_mut());
            return resp;
        }
    }

    let req_origin = req
        .headers()
        .get(ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    // Preflight OPTIONS handling for non-app-data routes.
    if !app_data && req.method() == Method::OPTIONS {
        let mut resp = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .body(Body::empty())
            .unwrap();
        apply_cors_headers(resp.headers_mut(), req_origin.as_deref(), &cfg.web_origin);
        apply_security_headers(resp.headers_mut());
        return resp;
    }

    let mut resp = next.run(req).await;
    if !app_data {
        apply_cors_headers(resp.headers_mut(), req_origin.as_deref(), &cfg.web_origin);
    }
    apply_security_headers(resp.headers_mut());
    resp
}

fn apply_cors_headers(headers: &mut HeaderMap, req_origin: Option<&str>, web_origin: &str) {
    headers.append(VARY, HeaderValue::from_static("Origin"));
    if let Some(origin) = req_origin
        && origin == web_origin
        && let Ok(val) = HeaderValue::from_str(origin)
    {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, val);
        headers.insert(
            ACCESS_CONTROL_ALLOW_CREDENTIALS,
            HeaderValue::from_static("true"),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static(ALLOWED_METHODS),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(ALLOWED_HEADERS),
        );
        headers.insert(
            ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("retry-after"),
        );
    }
}

pub fn apply_security_headers(headers: &mut HeaderMap) {
    headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP_VALUE));
    headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static(PERMISSIONS_POLICY_VALUE),
    );
}

/// Returns true for Postgres transient error codes mapped to `503 temporarily-unavailable`.
pub fn is_transient_pg_error(err: &tokio_postgres::Error) -> bool {
    matches!(
        err.code(),
        Some(
            &SqlState::T_R_SERIALIZATION_FAILURE
                | &SqlState::T_R_DEADLOCK_DETECTED
                | &SqlState::LOCK_NOT_AVAILABLE
                | &SqlState::QUERY_CANCELED
                | &SqlState::CANNOT_CONNECT_NOW
                | &SqlState::SQLCLIENT_UNABLE_TO_ESTABLISH_SQLCONNECTION
        )
    )
}

/// Standard 503 response for transient Postgres failures.
pub fn temporarily_unavailable_response() -> Response<Body> {
    let mut resp = (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({ "error": "temporarily-unavailable" })),
    )
        .into_response();
    resp.headers_mut()
        .insert(RETRY_AFTER, HeaderValue::from_static("1"));
    resp
}

/// Standard 503 response while workspace storage is updating.
pub fn workspace_updating_response() -> Response<Body> {
    let mut resp = (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({ "error": "workspace-updating" })),
    )
        .into_response();
    resp.headers_mut()
        .insert(RETRY_AFTER, HeaderValue::from_static("5"));
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_limiter_enforces_limit_and_resets() {
        let limiter = RateLimiter::new(Duration::from_secs(60));
        assert!(limiter.check("1.2.3.4", "general", 2).is_ok());
        assert!(limiter.check("1.2.3.4", "general", 2).is_ok());
        assert!(limiter.check("1.2.3.4", "general", 2).is_err());
        // Separate bucket is unaffected
        assert!(limiter.check("1.2.3.4", "health", 2).is_ok());
    }

    #[test]
    fn origin_check_blocks_cross_origin_mutations() {
        let mut headers = HeaderMap::new();
        headers.insert(ORIGIN, HeaderValue::from_static("https://evil.example"));
        assert!(!check_origin(
            &headers,
            &Method::POST,
            "https://app.tulipfarm.ai"
        ));
        assert!(check_origin(
            &headers,
            &Method::GET,
            "https://app.tulipfarm.ai"
        ));

        headers.insert(ORIGIN, HeaderValue::from_static("https://app.tulipfarm.ai"));
        assert!(check_origin(
            &headers,
            &Method::POST,
            "https://app.tulipfarm.ai"
        ));
    }

    #[test]
    fn cors_headers_allow_turnstile_captcha_header() {
        let mut headers = HeaderMap::new();
        apply_cors_headers(
            &mut headers,
            Some("https://app.tulipfarm.ai"),
            "https://app.tulipfarm.ai",
        );
        let allowed = headers
            .get(ACCESS_CONTROL_ALLOW_HEADERS)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(
            allowed
                .split(',')
                .any(|h| h.trim().eq_ignore_ascii_case("x-captcha-response")),
            "expected x-captcha-response in Access-Control-Allow-Headers, got: {allowed}"
        );
    }
}
