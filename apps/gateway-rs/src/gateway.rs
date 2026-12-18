#![forbid(unsafe_code)]

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use http::{Method, Request, Response, StatusCode, header};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use opentelemetry::{KeyValue, context::FutureExt, trace::TraceContextExt};
use tokio::net::TcpListener;
use tokio::sync::{Notify, watch};

const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(10);

struct ActiveConnections {
    count: AtomicUsize,
    drained: Notify,
}

impl ActiveConnections {
    fn new() -> Self {
        Self {
            count: AtomicUsize::new(0),
            drained: Notify::new(),
        }
    }

    fn track(self: &Arc<Self>) -> ConnectionGuard {
        self.count.fetch_add(1, Ordering::AcqRel);
        ConnectionGuard {
            tracker: self.clone(),
        }
    }

    async fn wait_for_drain(&self) {
        loop {
            let notified = self.drained.notified();
            if self.count.load(Ordering::Acquire) == 0 {
                return;
            }
            notified.await;
        }
    }
}

struct ConnectionGuard {
    tracker: Arc<ActiveConnections>,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        if self.tracker.count.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.tracker.drained.notify_waiters();
        }
    }
}

use crate::http::{
    GatewayBody, GatewayResponse, ServerOptions, client_of, empty_body, full_body, header_str,
    json_error_response, set_security_defaults,
};
use crate::preview::{PreviewGateway, PreviewGatewayDependencies};
use crate::public_apps::{PublicAppsDependencies, PublicAppsGateway};
use crate::relay::{Answer, raw_answer_response};

#[derive(Debug, Clone)]
pub struct Identity {
    pub version: String,
    pub commit: String,
}

pub struct GatewayOptions {
    pub preview: PreviewGatewayDependencies,
    pub apps: Option<PublicAppsDependencies>,
    pub server_options: ServerOptions,
    pub preview_server_options: ServerOptions,
    pub identity: Identity,
}

pub struct Gateway {
    preview: Arc<PreviewGateway>,
    apps: Option<Arc<PublicAppsGateway>>,
    server_options: ServerOptions,
    preview_server_options: ServerOptions,
    identity: Identity,
    telemetry: Option<Arc<tulipfarm_telemetry::TelemetryReporter>>,
}

impl Gateway {
    pub fn new(options: GatewayOptions) -> Self {
        Self {
            preview: Arc::new(PreviewGateway::new(options.preview)),
            apps: options
                .apps
                .map(|deps| Arc::new(PublicAppsGateway::new(deps))),
            server_options: options.server_options,
            preview_server_options: options.preview_server_options,
            identity: options.identity,
            telemetry: None,
        }
    }

    pub fn with_telemetry(
        mut self,
        telemetry: Option<Arc<tulipfarm_telemetry::TelemetryReporter>>,
    ) -> Self {
        self.telemetry = telemetry;
        self
    }

    pub async fn handle(
        &self,
        mut req: Request<GatewayBody>,
        remote_addr: SocketAddr,
    ) -> GatewayResponse {
        let started = std::time::Instant::now();
        let Some(telemetry) = &self.telemetry else {
            return self.dispatch(req, remote_addr).await.1;
        };
        let method = req.method().clone();
        let (route, resp) =
            if let Some(cx) = telemetry.http_span(method.as_str(), "gateway", req.headers()) {
                tulipfarm_telemetry::inject_http_context(&cx, req.headers_mut());
                let (route, resp) = self
                    .dispatch(req, remote_addr)
                    .with_context(cx.clone())
                    .await;
                cx.span().update_name(format!("gateway {route}"));
                cx.span().set_attribute(KeyValue::new("http.route", route));
                tulipfarm_telemetry::finish_http_span(cx, resp.status());
                (route, resp)
            } else {
                self.dispatch(req, remote_addr).await
            };
        telemetry.record_http_request_duration(
            method.as_str(),
            route,
            resp.status().as_u16(),
            started.elapsed(),
        );
        resp
    }

    async fn dispatch(
        &self,
        req: Request<GatewayBody>,
        remote_addr: SocketAddr,
    ) -> (&'static str, GatewayResponse) {
        let host = header_str(req.headers(), "host").map(ToOwned::to_owned);
        let is_upgrade = req.headers().get(header::UPGRADE).is_some();

        if self.preview.matches_host(host.as_deref()) {
            let client = client_of(
                req.headers(),
                remote_addr,
                self.preview_server_options.trusted_hops(),
                false,
            );
            return ("preview", self.preview.handle(req, client).await);
        }

        if let Some(apps) = &self.apps
            && apps.matches_host(host.as_deref())
        {
            let client = client_of(
                req.headers(),
                remote_addr,
                self.server_options.trusted_hops(),
                false,
            );
            return ("public-app", apps.handle(req, client).await);
        }

        if is_upgrade {
            return ("unknown", raw_answer_response(Answer::NotFound));
        }

        if *req.method() == Method::GET && req.uri().path() == "/health/live" {
            let body = serde_json::json!({
                "status": "ok",
                "version": self.identity.version,
                "commit": self.identity.commit,
            })
            .to_string();
            let mut resp = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                .body(full_body(body))
                .unwrap_or_else(|_| Response::new(empty_body()));
            set_security_defaults(resp.headers_mut());
            return ("/health/live", resp);
        }

        (
            "unknown",
            json_error_response(StatusCode::NOT_FOUND, "not-found", None),
        )
    }

    pub async fn serve(
        self: Arc<Self>,
        listener: TcpListener,
        mut shutdown_rx: watch::Receiver<bool>,
    ) -> std::io::Result<()> {
        let active = Arc::new(ActiveConnections::new());
        loop {
            let (stream, remote_addr) = tokio::select! {
                res = listener.accept() => match res {
                    Ok(accepted) => accepted,
                    Err(err) => {
                        tracing::warn!(error = %err, "Failed to accept TCP connection");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    }
                },
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                    continue;
                }
            };
            let _ = stream.set_nodelay(true);
            let gw = self.clone();
            let mut conn_shutdown = shutdown_rx.clone();
            let guard = active.track();
            let header_read_timeout = self
                .server_options
                .keep_alive_timeout
                .max(self.server_options.request_timeout);
            tokio::spawn(async move {
                let _guard = guard;
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req: Request<Incoming>| {
                    let gw = gw.clone();
                    async move {
                        let mapped = req.map(|body| {
                            body.map_err(|e| std::io::Error::other(e.to_string()))
                                .boxed_unsync()
                        });
                        Ok::<GatewayResponse, Infallible>(gw.handle(mapped, remote_addr).await)
                    }
                });
                let conn = hyper::server::conn::http1::Builder::new()
                    .timer(TokioTimer::new())
                    .header_read_timeout(header_read_timeout)
                    .keep_alive(true)
                    .serve_connection(io, svc)
                    .with_upgrades();
                tokio::pin!(conn);
                tokio::select! {
                    res = conn.as_mut() => {
                        if let Err(err) = res {
                            tracing::debug!(error = %err, "HTTP connection closed");
                        }
                    }
                    _ = conn_shutdown.changed() => {
                        conn.as_mut().graceful_shutdown();
                        let _ = tokio::time::timeout(SHUTDOWN_DRAIN_TIMEOUT, conn).await;
                    }
                }
            });
        }
        let _ = tokio::time::timeout(SHUTDOWN_DRAIN_TIMEOUT, active.wait_for_drain()).await;
        Ok(())
    }
}
