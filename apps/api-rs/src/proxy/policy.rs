use anyhow::{Context, Result, ensure};
use axum::{
    extract::{ConnectInfo, Request},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header, uri::Authority},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{
    collections::{BTreeSet, HashMap},
    env,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Mutex,
    time::{Duration, Instant},
};
use url::Url;

const LIVE: &str = "/v1/health/live";
const READY: &str = "/v1/health";

pub(super) struct Policy {
    proxied: bool,
    api_host: Option<String>,
    pub(super) web_origin: HeaderValue,
    headers: HeaderMap,
    general: Budget,
    diagnostics: Budget,
}

fn origin(value: &str) -> Result<Url> {
    let url = Url::parse(value)?;
    ensure!(
        matches!(url.scheme(), "http" | "https") && url.has_host(),
        "expected HTTP origin"
    );
    Ok(url)
}

impl Policy {
    pub(super) fn configured() -> Result<Self> {
        let mode = env::var("API_PROXY_MODE").unwrap_or_else(|_| "direct".into());
        let web = env::var("WEB_ORIGIN").unwrap_or_else(|_| "http://localhost:5173".into());
        let max = env::var("API_RATE_LIMIT_PER_MINUTE").unwrap_or_else(|_| "300".into());
        Self::new(
            &mode,
            env::var("TULIPFARM_API_ORIGIN").ok().as_deref(),
            &web,
            max.parse().context("invalid API_RATE_LIMIT_PER_MINUTE")?,
        )
    }

    pub(super) fn new(mode: &str, api: Option<&str>, web: &str, max: u32) -> Result<Self> {
        ensure!(
            (1..=100_000).contains(&max),
            "invalid API_RATE_LIMIT_PER_MINUTE"
        );
        let proxied = match mode {
            "direct" => false,
            "reverse-proxy" | "azure-container-apps" => true,
            _ => anyhow::bail!("invalid API_PROXY_MODE"),
        };
        let api_host = api
            .map(origin)
            .transpose()
            .context("invalid TULIPFARM_API_ORIGIN")?
            .and_then(|url| url.host_str().map(|s| s.trim_end_matches('.').to_owned()));
        let web_origin = HeaderValue::from_str(
            &origin(web)
                .context("invalid WEB_ORIGIN")?
                .origin()
                .ascii_serialization(),
        )?;
        Ok(Self {
            proxied,
            api_host,
            headers: Self::response_headers(web_origin.clone()),
            web_origin,
            general: Budget::new(max),
            diagnostics: Budget::new(6),
        })
    }

    pub(super) fn client_ip(&self, request: &Request) -> IpAddr {
        if self.proxied
            && let Some(ip) = request
                .headers()
                .get_all("x-forwarded-for")
                .iter()
                .next_back()
                .and_then(|v| v.as_bytes().rsplit(|b| *b == b',').next())
                .and_then(|v| std::str::from_utf8(v.trim_ascii()).ok())
                .and_then(|s| {
                    s.parse::<IpAddr>()
                        .ok()
                        .or_else(|| s.parse::<SocketAddr>().ok().map(|a| a.ip()))
                })
        {
            return ip;
        }
        request
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map_or(Ipv4Addr::LOCALHOST.into(), |peer| peer.0.ip())
    }

    pub(super) fn native(&self, request: &Request, has_fallback: bool) -> bool {
        let path = request.uri().path();
        let auth = has_fallback
            && path == super::snapshot::AUTH
            && matches!(*request.method(), Method::GET | Method::HEAD);
        let guide = has_fallback
            && path == super::snapshot::GUIDE
            && request.method() == Method::GET
            && request
                .headers()
                .get_all(header::ORIGIN)
                .iter()
                .eq([&self.web_origin]);
        if !(matches!(path, "/" | LIVE | READY) || auth || guide)
            || !matches!(
                *request.method(),
                Method::GET | Method::HEAD | Method::OPTIONS
            )
        {
            return false;
        }
        self.matches_host(request, has_fallback)
    }

    pub(super) fn matches_host(&self, request: &Request, has_fallback: bool) -> bool {
        let path = request.uri().path();
        let Some(api) = self.api_host.as_ref().filter(|_| has_fallback) else {
            return true;
        };
        let Some(host) = request
            .headers()
            .get(header::HOST)
            .and_then(|v| Authority::try_from(v.as_bytes()).ok())
        else {
            return false;
        };
        let name = host.host().trim_end_matches('.');
        name.eq_ignore_ascii_case(api)
            || (path == LIVE
                && (name.eq_ignore_ascii_case("localhost")
                    || name.trim_matches(['[', ']']).parse::<IpAddr>().is_ok()))
    }

    pub(super) async fn respond(&self, mut request: Request, ip: IpAddr, next: Next) -> Response {
        let path = request.uri().path();
        let options = request.method() == Method::OPTIONS;
        let guide = path == super::snapshot::GUIDE;
        let invalid = options
            && [header::ORIGIN, header::ACCESS_CONTROL_REQUEST_METHOD]
                .iter()
                .any(|h| request.headers().get(h).is_none_or(HeaderValue::is_empty));
        let mut response = if invalid {
            (StatusCode::BAD_REQUEST, "Invalid Preflight Request").into_response()
        } else if let Some(retry) = self.retry(ip, path, options) {
            (
                StatusCode::TOO_MANY_REQUESTS,
                [
                    (header::RETRY_AFTER, HeaderValue::from(retry)),
                    (
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/json; charset=utf-8"),
                    ),
                ],
                r#"{"error":"rate-limit-exceeded"}"#,
            )
                .into_response()
        } else if options {
            StatusCode::NO_CONTENT.into_response()
        } else {
            request.headers_mut().remove("tulipfarm-app-key");
            request.headers_mut().remove("tulipfarm-request");
            next.run(request).await
        };
        self.decorate(&mut response);
        if guide {
            response
                .headers_mut()
                .remove(header::ACCESS_CONTROL_ALLOW_CREDENTIALS);
        }
        if options && !invalid {
            let headers = response.headers_mut();
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"),
            );
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static(
                    "authorization, content-type, x-captcha-response, x-tulipfarm-expected-session",
                ),
            );
            headers.insert(
                header::ACCESS_CONTROL_MAX_AGE,
                HeaderValue::from_static("600"),
            );
        }
        response
    }

    fn retry(&self, ip: IpAddr, path: &str, options: bool) -> Option<u64> {
        if !options && path == LIVE {
            return None;
        }
        let key = match ip.to_canonical() {
            IpAddr::V6(addr) => IpAddr::V6((u128::from(addr) & (u128::MAX << 64)).into()),
            addr => addr,
        };
        self.general.retry(key).or_else(|| {
            if !options && path == READY {
                self.diagnostics.retry(key)
            } else {
                None
            }
        })
    }

    pub(super) fn decorate(&self, response: &mut Response) {
        let headers = response.headers_mut();
        headers.reserve(self.headers.len());
        for (name, value) in &self.headers {
            headers.insert(name, value.clone());
        }
    }

    fn response_headers(web_origin: HeaderValue) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, web_origin);
        for (name, value) in [
            ("vary", "Origin"),
            ("access-control-allow-credentials", "true"),
            ("access-control-expose-headers", "Retry-After"),
            ("cache-control", "no-store"),
            (
                "permissions-policy",
                "camera=(), microphone=(), geolocation=()",
            ),
            (
                "content-security-policy",
                "default-src 'none';frame-ancestors 'none';base-uri 'none';form-action 'none'",
            ),
            ("cross-origin-opener-policy", "same-origin"),
            ("cross-origin-resource-policy", "same-origin"),
            ("origin-agent-cluster", "?1"),
            ("referrer-policy", "no-referrer"),
            ("x-content-type-options", "nosniff"),
            ("x-dns-prefetch-control", "off"),
            ("x-download-options", "noopen"),
            ("x-frame-options", "DENY"),
            ("x-permitted-cross-domain-policies", "none"),
            ("x-xss-protection", "0"),
        ] {
            headers.insert(name, HeaderValue::from_static(value));
        }
        headers
    }
}

struct Budget {
    max: u32,
    cache: Mutex<Cache>,
}

#[derive(Default)]
struct Cache {
    windows: HashMap<IpAddr, Window>,
    recency: BTreeSet<(Instant, IpAddr)>,
}

struct Window {
    reset: Instant,
    touched: Instant,
    used: u32,
}

impl Budget {
    fn new(max: u32) -> Self {
        Self {
            max,
            cache: Mutex::default(),
        }
    }

    fn retry(&self, ip: IpAddr) -> Option<u64> {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if let Some(touched) = cache.windows.get(&ip).map(|w| w.touched) {
            cache.recency.remove(&(touched, ip));
        } else if cache.windows.len() >= 10_000
            && let Some((_, oldest)) = cache.recency.pop_first()
        {
            cache.windows.remove(&oldest);
        }
        cache.recency.insert((now, ip));
        let window = cache.windows.entry(ip).or_insert(Window {
            reset: now,
            touched: now,
            used: 0,
        });
        window.touched = now;
        if now >= window.reset {
            window.reset = now + Duration::from_secs(60);
            window.used = 0;
        }
        if window.used >= self.max {
            return Some((window.reset - now).as_secs_f64().ceil() as u64);
        }
        window.used += 1;
        None
    }
}
