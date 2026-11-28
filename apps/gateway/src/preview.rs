//! Preview host sub-router (port of `src/preview.ts`).

#![forbid(unsafe_code)]

use crate::app_host::AppHost;
use crate::http::{client_of, json_response};
use crate::names::{PreviewHosts, preview_file_path, preview_key_of};
use crate::relay::{AnswerOptions, RateLimiter, Relay, answer};
use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode, header};
use axum::response::{IntoResponse, Response};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

const PREVIEW_COOKIE_NAME: &str = "__Host-tf_preview";
const PREVIEW_RATE_LIMIT: usize = 1_200;

pub struct PreviewGateway {
    pub hosts: PreviewHosts,
    pub shell_origin: String,
    pub trusted_hops: usize,
    pub app_host: Arc<dyn AppHost>,
    pub relay: Arc<Relay>,
    pub rate_limiter: RateLimiter,
}

impl PreviewGateway {
    pub fn new(
        hosts: PreviewHosts,
        shell_origin: String,
        trusted_hops: usize,
        app_host: Arc<dyn AppHost>,
        relay: Arc<Relay>,
    ) -> Self {
        Self {
            hosts,
            shell_origin,
            trusted_hops,
            app_host,
            relay,
            rate_limiter: RateLimiter::new(Duration::from_secs(60), PREVIEW_RATE_LIMIT),
        }
    }

    /// Returns `Ok(Response)` if the request's `Host` belongs to the preview gateway;
    /// returns `Err(Box<Request>)` if it does not match the preview domain/prefix.
    pub async fn try_handle(
        &self,
        req: Request<Body>,
        peer: SocketAddr,
    ) -> Result<Response, Box<Request<Body>>> {
        let host = req
            .headers()
            .get(header::HOST)
            .and_then(|v| v.to_str().ok());
        let Some(key_opt) = preview_key_of(host, &self.hosts) else {
            return Err(Box::new(req));
        };

        let Some(preview_key) = key_opt else {
            // Invalid preview key under preview domain: return 404 matching Node gateway.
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
                    detail: "Please slow down and try again shortly.",
                    retry_after: Some(5),
                    refresh: false,
                    frame_ancestors: Some(&self.shell_origin),
                },
            ));
        }

        let path = req.uri().path();
        if path == "/__tulipfarm/preview/check" && req.method() == Method::GET {
            let has_cookie = extract_cookie(req.headers(), PREVIEW_COOKIE_NAME).is_some();
            if has_cookie {
                return Ok(StatusCode::NO_CONTENT.into_response());
            }
            return Ok(json_response(
                StatusCode::UNAUTHORIZED,
                r#"{"error":"unauthorized"}"#.to_string(),
            ));
        }

        // Block service-worker registration on preview hosts.
        if req.headers().get("service-worker").is_some() {
            return Ok(json_response(
                StatusCode::FORBIDDEN,
                r#"{"error":"service-worker-blocked"}"#.to_string(),
            ));
        }

        // CSRF origin check on unsafe methods.
        if !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS)
            && let Some(origin) = req
                .headers()
                .get(header::ORIGIN)
                .and_then(|v| v.to_str().ok())
        {
            let expected = format!("{}://{}", client.protocol, client.host);
            if origin != expected && origin != self.shell_origin {
                return Ok(json_response(
                    StatusCode::FORBIDDEN,
                    r#"{"error":"origin-mismatch"}"#.to_string(),
                ));
            }
        }

        // Require preview cookie for draft access.
        if extract_cookie(req.headers(), PREVIEW_COOKIE_NAME).is_none() {
            let mut resp = answer(
                req.headers(),
                AnswerOptions {
                    status: StatusCode::UNAUTHORIZED,
                    code: "preview-unauthorized",
                    title: "Preview sign-in required",
                    detail: "Open this preview from TulipFarm to view it.",
                    retry_after: None,
                    refresh: false,
                    frame_ancestors: Some(&self.shell_origin),
                },
            );
            resp.headers_mut()
                .insert(header::VARY, HeaderValue::from_static("Cookie, Accept"));
            return Ok(resp);
        }

        if preview_file_path(path).is_none() {
            return Ok(json_response(
                StatusCode::BAD_REQUEST,
                r#"{"error":"invalid-path"}"#.to_string(),
            ));
        }

        let path_and_query = req
            .uri()
            .path_and_query()
            .map(|pq| pq.as_str().to_string())
            .unwrap_or_else(|| "/".to_string());
        let method = req.method().clone();
        let headers = req.headers().clone();
        let body = req.into_body();
        let app_host = Arc::clone(&self.app_host);
        let key_clone = preview_key.clone();

        let resp = self
            .relay
            .forward_http(
                &format!("preview:{preview_key}"),
                method,
                &path_and_query,
                &headers,
                body,
                &client,
                None,
                Some(&self.shell_origin),
                || {
                    let ah = Arc::clone(&app_host);
                    let k = key_clone.clone();
                    async move { ah.connect_host(&k, &k).await.map_err(|e| e.to_string()) }
                },
            )
            .await;

        Ok(resp)
    }
}

fn extract_cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    for val in headers.get_all(header::COOKIE) {
        let Ok(s) = val.to_str() else {
            continue;
        };
        for pair in s.split(';') {
            let trimmed = pair.trim();
            if let Some((k, v)) = trimmed.split_once('=')
                && k.trim() == name
            {
                return Some(v.trim());
            }
        }
    }
    None
}
