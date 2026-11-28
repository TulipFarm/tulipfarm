//! Configuration and build identity loader (port of `src/server.ts` env parsing).

#![forbid(unsafe_code)]

use crate::http::{ProxyMode, ServerOptions};
use crate::names::{PreviewHosts, preview_hosts};
use std::collections::HashMap;
use std::path::Path;
pub use tulipfarm_config::{BuildIdentity, read_build_identity};

#[derive(Debug, Clone)]
pub struct GatewayConfig {
    pub host: String,
    pub port: u16,
    pub shell_origin: String,
    pub database_url: String,
    pub preview_hosts: PreviewHosts,
    pub public_apps_domain: Option<String>,
    pub apps_bucket: String,
    pub server_options: ServerOptions,
    pub preview_server_options: ServerOptions,
    pub identity: BuildIdentity,
    /// Optional direct upstream URL for local testing and benchmarking (`TULIPFARM_BENCH_UPSTREAM`).
    pub bench_upstream: Option<String>,
}

impl GatewayConfig {
    pub fn from_env(
        env: &HashMap<String, String>,
        version_json_path: &Path,
    ) -> Result<Self, String> {
        let production = env.get("NODE_ENV").is_some_and(|v| v == "production");
        let web_origin_raw = match env.get("WEB_ORIGIN") {
            Some(v) if !v.is_empty() => v.clone(),
            _ if production => return Err("Set WEB_ORIGIN in production".to_string()),
            _ => "http://localhost:5173".to_string(),
        };
        let parsed_origin = url::Url::parse(&web_origin_raw)
            .map_err(|e| format!("Invalid WEB_ORIGIN '{web_origin_raw}': {e}"))?;
        let shell_origin = parsed_origin.origin().ascii_serialization();

        let preview_domain = env
            .get("TULIPFARM_APP_PREVIEW_DOMAIN")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "Set TULIPFARM_APP_PREVIEW_DOMAIN and TULIPFARM_OBJECT_STORAGE_APPS_BUCKET"
                    .to_string()
            })?;
        let apps_bucket = env
            .get("TULIPFARM_OBJECT_STORAGE_APPS_BUCKET")
            .filter(|s| !s.is_empty())
            .cloned()
            .ok_or_else(|| {
                "Set TULIPFARM_APP_PREVIEW_DOMAIN and TULIPFARM_OBJECT_STORAGE_APPS_BUCKET"
                    .to_string()
            })?;

        let has_storage_endpoint = env
            .get("TULIPFARM_OBJECT_STORAGE_ENDPOINT")
            .is_some_and(|s| !s.trim().is_empty());
        let has_storage_region = env
            .get("TULIPFARM_OBJECT_STORAGE_REGION")
            .is_some_and(|s| !s.trim().is_empty());
        if !has_storage_endpoint && !has_storage_region {
            return Err(
                "TULIPFARM_OBJECT_STORAGE_REGION is required without an endpoint".to_string(),
            );
        }

        let sites_domain = env
            .get("TULIPFARM_APP_SITES_DOMAIN")
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty());

        let preview_hosts = preview_hosts(preview_domain, sites_domain.as_deref());

        let proxy_mode = ProxyMode::parse(
            env.get("GATEWAY_PROXY_MODE")
                .map(String::as_str)
                .unwrap_or("direct"),
        )?;
        let preview_proxy_mode = ProxyMode::parse(
            env.get("GATEWAY_PREVIEW_PROXY_MODE")
                .or_else(|| env.get("GATEWAY_PROXY_MODE"))
                .map(String::as_str)
                .unwrap_or("direct"),
        )?;

        let port_str = env.get("PORT").map(String::as_str).unwrap_or("3002");
        if !port_str.bytes().all(|b| b.is_ascii_digit()) || port_str.is_empty() {
            return Err("PORT must be an integer between 0 and 65535".to_string());
        }
        let port: u16 = port_str
            .parse()
            .map_err(|_| "PORT must be an integer between 0 and 65535".to_string())?;

        let host = env
            .get("HOST")
            .cloned()
            .unwrap_or_else(|| "127.0.0.1".to_string());

        let database_url = env.get("DATABASE_URL").cloned().unwrap_or_else(|| {
            "postgresql://tulipfarm:local-tulipfarm@127.0.0.1:5432/tulipfarm".to_string()
        });

        let bench_upstream = env
            .get("TULIPFARM_BENCH_UPSTREAM")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        Ok(Self {
            host,
            port,
            shell_origin,
            database_url,
            preview_hosts,
            public_apps_domain: sites_domain,
            apps_bucket,
            server_options: ServerOptions::from_mode(proxy_mode),
            preview_server_options: ServerOptions::from_mode(preview_proxy_mode),
            identity: read_build_identity(version_json_path),
            bench_upstream,
        })
    }
}
