//! Proxy mode configuration, trusted-hop client extraction, and JSON response helpers
//! (port of `src/http.ts` and `clientOf` from `src/relay.ts`).

#![forbid(unsafe_code)]

use crate::forward::Client;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use std::net::SocketAddr;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyMode {
    Direct,
    ReverseProxy,
    CloudFront,
}

impl ProxyMode {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "direct" => Ok(Self::Direct),
            "reverse-proxy" => Ok(Self::ReverseProxy),
            "cloudfront" => Ok(Self::CloudFront),
            other => Err(format!(
                "Invalid proxy mode '{other}': expected direct, reverse-proxy, or cloudfront"
            )),
        }
    }

    pub fn trusted_hops(self) -> usize {
        match self {
            Self::Direct => 0,
            Self::ReverseProxy => 1,
            Self::CloudFront => 2,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ServerOptions {
    pub mode: ProxyMode,
    pub trusted_hops: usize,
    pub body_limit: usize,
    pub request_timeout_ms: u64,
    pub connection_timeout_ms: u64,
    pub keep_alive_timeout_ms: u64,
    pub max_requests_per_socket: u64,
}

impl ServerOptions {
    pub fn from_mode(mode: ProxyMode) -> Self {
        let proxied = mode != ProxyMode::Direct;
        Self {
            mode,
            trusted_hops: mode.trusted_hops(),
            body_limit: 1_048_576,
            request_timeout_ms: 30_000,
            connection_timeout_ms: if proxied { 70_000 } else { 60_000 },
            keep_alive_timeout_ms: if proxied { 65_000 } else { 5_000 },
            max_requests_per_socket: 1_000,
        }
    }
}

/// Extracts originating client address, protocol, and routed host using trusted proxy hops.
pub fn client_of(headers: &HeaderMap, peer: SocketAddr, trusted_hops: usize) -> Client {
    let mut hops = vec![peer.ip().to_string()];
    if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        let mut forwarded: Vec<String> = xff
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect();
        forwarded.reverse();
        hops.extend(forwarded);
    }
    let mut hop = 0usize;
    while hop < hops.len().saturating_sub(1) && hop < trusted_hops {
        hop += 1;
    }
    let forwarded_proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next_back())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let protocol = if hop > 0 {
        forwarded_proto.unwrap_or("http").to_string()
    } else {
        "http".to_string()
    };
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    Client {
        address: hops[hop].clone(),
        protocol,
        host,
    }
}

/// Builds a JSON response matching Fastify's exact headers (`application/json; charset=utf-8`,
/// `cache-control: no-store`, `x-content-type-options: nosniff`).
pub fn json_response(status: StatusCode, body: String) -> Response {
    let mut resp = (status, body).into_response();
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr};

    #[test]
    fn client_of_respects_trusted_hops() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("9.9.9.9, 1.2.3.4, 10.0.0.2"),
        );
        headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));
        headers.insert("host", HeaderValue::from_static("app.example"));
        let peer = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), 5000);

        let direct = client_of(&headers, peer, 0);
        assert_eq!(direct.address, "127.0.0.1");
        assert_eq!(direct.protocol, "http");

        let rev = client_of(&headers, peer, 1);
        assert_eq!(rev.address, "10.0.0.2");
        assert_eq!(rev.protocol, "https");

        let cf = client_of(&headers, peer, 2);
        assert_eq!(cf.address, "1.2.3.4");
        assert_eq!(cf.protocol, "https");
    }
}
