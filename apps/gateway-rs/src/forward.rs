#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use http::header::{HeaderName, HeaderValue};
use http::{HeaderMap, Method, Request, Response, StatusCode, header};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::upgrade::Upgraded;
use hyper_rustls::HttpsConnector;
use hyper_util::client::legacy::Client as HyperClient;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use rustls::RootCertStore;
use rustls_pki_types::ServerName;
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tulipfarm_apps::HostEndpoint;
use url::Url;

use crate::http::{Client, GatewayBody, empty_body};

pub const WAKING_CODES: &[&str] = &[
    "wake_busy",
    "not_ready",
    "sandbox_cold",
    "sandbox_paused",
    "too_many_requests",
    "draining",
    "stale_route",
    "rebuilding",
    "no_capacity",
];

pub const STALE_ENDPOINT_CODES: &[&str] = &["unauthorized", "forbidden"];

const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

pub fn is_waking_code(code: &str) -> bool {
    WAKING_CODES.contains(&code)
}

pub fn is_stale_endpoint_code(code: &str) -> bool {
    STALE_ENDPOINT_CODES.contains(&code)
}

fn is_hop_by_hop(name: &str) -> bool {
    HOP_BY_HOP.contains(&name)
}

fn is_tulipfarm_header(name: &str) -> bool {
    name.starts_with("tulipfarm-")
}

fn is_client_forged(name: &str) -> bool {
    name == "host"
        || name == "forwarded"
        || name == "x-real-ip"
        || name.starts_with("x-forwarded-")
        || name.starts_with("x-spawnbox-")
        || is_tulipfarm_header(name)
}

fn connection_tokens(headers: &HeaderMap) -> HashSet<String> {
    let mut set = HashSet::new();
    for val in headers.get_all(header::CONNECTION) {
        if let Ok(s) = val.to_str() {
            for token in s.split(',') {
                let trimmed = token.trim().to_ascii_lowercase();
                if !trimmed.is_empty() {
                    set.insert(trimmed);
                }
            }
        }
    }
    set
}

pub fn app_cookies(cookie_header: Option<&str>) -> Option<String> {
    let kept: Vec<&str> = cookie_header
        .unwrap_or("")
        .split(';')
        .map(str::trim)
        .filter(|pair| {
            if pair.is_empty() {
                return false;
            }
            let name = pair.split('=').next().unwrap_or("").trim();
            !name.starts_with("__Host-tf_")
        })
        .collect();
    if kept.is_empty() {
        None
    } else {
        Some(kept.join("; "))
    }
}

pub fn upstream_headers(
    headers: &HeaderMap,
    client: &Client,
    endpoint: &HostEndpoint,
    wake: bool,
    upgrade: bool,
    request_handle: Option<&str>,
) -> HeaderMap {
    let named = connection_tokens(headers);
    let mut forwarded = HeaderMap::new();
    for (name, value) in headers {
        let lower = name.as_str();
        if is_hop_by_hop(lower)
            || named.contains(lower)
            || is_client_forged(lower)
            || lower == "cookie"
        {
            continue;
        }
        forwarded.append(name.clone(), value.clone());
    }

    let combined_cookies: Vec<&str> = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    let cookie_str = if combined_cookies.is_empty() {
        None
    } else {
        Some(combined_cookies.join("; "))
    };
    if let Some(filtered) = app_cookies(cookie_str.as_deref())
        && let Ok(val) = HeaderValue::from_str(&filtered)
    {
        forwarded.insert(header::COOKIE, val);
    }

    if upgrade {
        forwarded.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
        if let Some(upg) = headers.get(header::UPGRADE) {
            forwarded.insert(header::UPGRADE, upg.clone());
        }
    }

    if let Ok(v) = HeaderValue::from_str(&client.address) {
        forwarded.insert(HeaderName::from_static("x-forwarded-for"), v);
    }
    if let Ok(v) = HeaderValue::from_str(&client.protocol) {
        forwarded.insert(HeaderName::from_static("x-forwarded-proto"), v);
    }
    if let Ok(v) = HeaderValue::from_str(&client.host) {
        forwarded.insert(HeaderName::from_static("x-forwarded-host"), v);
    }
    if !wake {
        forwarded.insert(
            HeaderName::from_static("x-spawnbox-wake"),
            HeaderValue::from_static("never"),
        );
    }
    for (name, value) in &endpoint.headers {
        let lower = name.to_ascii_lowercase();
        if is_tulipfarm_header(&lower) {
            continue;
        }
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(lower.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            forwarded.insert(hn, hv);
        }
    }
    if let Some(handle) = request_handle
        && let Ok(hv) = HeaderValue::from_str(handle)
    {
        forwarded.insert(HeaderName::from_static("tulipfarm-request"), hv);
    }
    forwarded
}

pub fn client_headers(headers: &HeaderMap, upgrade: bool) -> HeaderMap {
    let named = connection_tokens(headers);
    let mut kept = HeaderMap::new();
    for (name, value) in headers {
        let lower = name.as_str();
        if lower.starts_with("x-spawnbox-") || is_tulipfarm_header(lower) {
            continue;
        }
        let switching = upgrade && (lower == "upgrade" || lower == "connection");
        if !switching && (is_hop_by_hop(lower) || named.contains(lower)) {
            continue;
        }
        kept.append(name.clone(), value.clone());
    }
    kept
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub code: String,
    pub retry_after_seconds: Option<u64>,
}

pub fn refusal_of(headers: &HeaderMap) -> Option<Refusal> {
    let code = headers
        .get("x-spawnbox-error")
        .and_then(|v| v.to_str().ok())?
        .to_owned();
    let retry_after_seconds = headers
        .get(header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());
    Some(Refusal {
        code,
        retry_after_seconds,
    })
}

pub enum Upstream {
    Response(Response<GatewayBody>),
    Upgraded {
        status: StatusCode,
        headers: HeaderMap,
        upgraded: Upgraded,
    },
}

fn tls_config() -> Arc<rustls::ClientConfig> {
    static CONFIG: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let mut roots = RootCertStore::empty();
            let certs = rustls_native_certs::load_native_certs();
            for cert in certs.certs {
                let _ = roots.add(cert);
            }
            let config = rustls::ClientConfig::builder()
                .with_root_certificates(roots)
                .with_no_client_auth();
            Arc::new(config)
        })
        .clone()
}

fn tls_connector() -> &'static TlsConnector {
    static CONNECTOR: OnceLock<TlsConnector> = OnceLock::new();
    CONNECTOR.get_or_init(|| TlsConnector::from(tls_config()))
}

fn pooled_http_client() -> &'static HyperClient<HttpsConnector<HttpConnector>, GatewayBody> {
    static CLIENT: OnceLock<HyperClient<HttpsConnector<HttpConnector>, GatewayBody>> =
        OnceLock::new();
    CLIENT.get_or_init(|| {
        let mut http = HttpConnector::new();
        http.enforce_http(false);
        http.set_nodelay(true);
        http.set_connect_timeout(Some(Duration::from_secs(10)));
        let https = hyper_rustls::HttpsConnectorBuilder::new()
            .with_tls_config((*tls_config()).clone())
            .https_or_http()
            .enable_http1()
            .wrap_connector(http);
        HyperClient::builder(TokioExecutor::new())
            .pool_timer(TokioTimer::new())
            .pool_idle_timeout(Duration::from_secs(4))
            .pool_max_idle_per_host(128)
            .build(https)
    })
}

pub async fn open_upstream(
    endpoint: &HostEndpoint,
    method: Method,
    path_and_query: &str,
    mut headers: HeaderMap,
    body: Option<GatewayBody>,
    upgrade: bool,
) -> Result<Upstream, String> {
    let target = Url::parse(&endpoint.url).map_err(|e| format!("invalid endpoint url: {e}"))?;
    let host = target
        .host_str()
        .ok_or_else(|| "endpoint url missing host".to_owned())?;
    let is_https = target.scheme() == "https";
    let port = target
        .port_or_known_default()
        .ok_or_else(|| "endpoint url unsupported scheme".to_owned())?;

    let host_header = match target.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.to_owned(),
    };
    let host_val =
        HeaderValue::from_str(&host_header).map_err(|e| format!("invalid host header: {e}"))?;
    headers.insert(header::HOST, host_val);

    let base_path = target.path().trim_end_matches('/');
    let full_path = format!("{base_path}{path_and_query}");

    if !upgrade {
        let full_uri = format!("{}://{host_header}{full_path}", target.scheme());
        let mut req_builder = Request::builder().method(method).uri(full_uri);
        if let Some(hdrs) = req_builder.headers_mut() {
            *hdrs = headers;
        }
        let req = req_builder
            .body(body.unwrap_or_else(empty_body))
            .map_err(|e| format!("request build error: {e}"))?;
        let res = pooled_http_client()
            .request(req)
            .await
            .map_err(|e| format!("upstream request error: {e}"))?;
        let mapped = res.map(|incoming| {
            incoming
                .map_err(|e| std::io::Error::other(e.to_string()))
                .boxed_unsync()
        });
        return Ok(Upstream::Response(mapped));
    }

    let mut req_builder = Request::builder().method(method).uri(full_path);
    if let Some(hdrs) = req_builder.headers_mut() {
        *hdrs = headers;
    }
    let req = req_builder
        .body(body.unwrap_or_else(empty_body))
        .map_err(|e| format!("request build error: {e}"))?;

    let addr = format!("{host}:{port}");
    let upgrade_future = async {
        let tcp = TcpStream::connect(&addr)
            .await
            .map_err(|e| format!("upstream connect error: {e}"))?;
        let _ = tcp.set_nodelay(true);

        if is_https {
            let server_name = ServerName::try_from(host.to_owned())
                .map_err(|e| format!("invalid tls server name: {e}"))?;
            let tls = tls_connector()
                .connect(server_name, tcp)
                .await
                .map_err(|e| format!("upstream tls error: {e}"))?;
            drive_http1_client(TokioIo::new(tls), req, true).await
        } else {
            drive_http1_client(TokioIo::new(tcp), req, true).await
        }
    };

    tokio::time::timeout(Duration::from_secs(10), upgrade_future)
        .await
        .map_err(|_| "upstream upgrade timeout".to_owned())?
}

async fn drive_http1_client<IO>(
    io: IO,
    req: Request<GatewayBody>,
    upgrade: bool,
) -> Result<Upstream, String>
where
    IO: hyper::rt::Read + hyper::rt::Write + Unpin + Send + 'static,
{
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io)
        .await
        .map_err(|e| format!("upstream handshake error: {e}"))?;

    if upgrade {
        tokio::spawn(async move {
            let _ = conn.with_upgrades().await;
        });
    } else {
        tokio::spawn(async move {
            let _ = conn.await;
        });
    }

    let mut res: Response<Incoming> = sender
        .send_request(req)
        .await
        .map_err(|e| format!("upstream request error: {e}"))?;

    if upgrade && res.status() == StatusCode::SWITCHING_PROTOCOLS {
        let status = res.status();
        let headers = res.headers().clone();
        let upgraded = hyper::upgrade::on(&mut res)
            .await
            .map_err(|e| format!("upstream upgrade error: {e}"))?;
        return Ok(Upstream::Upgraded {
            status,
            headers,
            upgraded,
        });
    }

    let mapped = res.map(|incoming| {
        incoming
            .map_err(|e| std::io::Error::other(e.to_string()))
            .boxed_unsync()
    });
    Ok(Upstream::Response(mapped))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_tulipfarm_cookies_and_forged_headers() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            app_cookies(Some("__Host-tf_preview=secret; session=abc; other=1")),
            Some("session=abc; other=1".to_owned())
        );
        assert_eq!(app_cookies(Some("__Host-tf_preview=secret")), None);

        let mut incoming = HeaderMap::new();
        incoming.insert("x-forwarded-for", HeaderValue::from_static("1.2.3.4"));
        incoming.insert("x-spawnbox-wake", HeaderValue::from_static("always"));
        incoming.insert("tulipfarm-request", HeaderValue::from_static("forged"));
        incoming.insert("x-custom", HeaderValue::from_static("ok"));
        incoming.insert(
            "cookie",
            HeaderValue::from_static("__Host-tf_preview=1; a=2"),
        );

        let client = Client {
            address: "10.0.0.1".to_owned(),
            protocol: "https".to_owned(),
            host: "app.example.com".to_owned(),
        };
        let mut ep_headers = std::collections::HashMap::new();
        ep_headers.insert("authorization".to_owned(), "Bearer tok".to_owned());
        ep_headers.insert("tulipfarm-injected".to_owned(), "nope".to_owned());
        let endpoint = HostEndpoint {
            url: "http://127.0.0.1:8080".to_owned(),
            headers: ep_headers,
        };

        let out = upstream_headers(&incoming, &client, &endpoint, false, false, Some("tfr_123"));
        assert_eq!(
            out.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
            Some("10.0.0.1")
        );
        assert_eq!(
            out.get("x-spawnbox-wake").and_then(|v| v.to_str().ok()),
            Some("never")
        );
        assert_eq!(
            out.get("tulipfarm-request").and_then(|v| v.to_str().ok()),
            Some("tfr_123")
        );
        assert_eq!(
            out.get("authorization").and_then(|v| v.to_str().ok()),
            Some("Bearer tok")
        );
        assert!(out.get("tulipfarm-injected").is_none());
        assert_eq!(out.get("cookie").and_then(|v| v.to_str().ok()), Some("a=2"));
        assert_eq!(
            out.get("x-custom").and_then(|v| v.to_str().ok()),
            Some("ok")
        );
        Ok(())
    }
}
