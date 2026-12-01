//! Configuration for the Rust API server (`tulipfarm-api`).
//!
//! Uses only environment variables already registered in the TulipFarm settings registry.

use std::net::SocketAddr;
use std::path::Path;
use thiserror::Error;
use tulipfarm_config::{
    ConfigError, load_env_with_secret_files, optional_env, read_build_identity, require_env,
};

#[derive(Debug, Error)]
pub enum ApiConfigError {
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error("invalid value for {name}: {message}")]
    InvalidValue { name: String, message: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyMode {
    Direct,
    ReverseProxy,
    AzureContainerApps,
}

impl ProxyMode {
    pub fn parse(raw: &str) -> Result<Self, ApiConfigError> {
        match raw.trim() {
            "" | "direct" => Ok(Self::Direct),
            "reverse-proxy" => Ok(Self::ReverseProxy),
            "azure-container-apps" => Ok(Self::AzureContainerApps),
            other => Err(ApiConfigError::InvalidValue {
                name: "API_PROXY_MODE".into(),
                message: format!(
                    "expected direct, reverse-proxy, or azure-container-apps; got {other}"
                ),
            }),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ApiConfig {
    pub host: String,
    pub port: u16,
    pub node_env: String,
    pub database_url: String,
    pub better_auth_secret: String,
    pub web_origin: String,
    pub website_origin: String,
    pub google_enabled: bool,
    pub accept_unverified_email: bool,
    pub turnstile_site_key: Option<String>,
    pub turnstile_secret_key: Option<String>,
    pub temporal_address: Option<String>,
    pub temporal_namespace: String,
    pub temporal_api_key: Option<String>,
    pub temporal_tls: bool,
    pub temporal_task_queue: String,
    pub temporal_storage_task_queue: String,
    pub proxy_mode: ProxyMode,
    pub rate_limit_per_minute: u32,
    pub temporal_ui_url: Option<String>,
    pub version: String,
    pub commit: String,
}

impl ApiConfig {
    pub fn from_env() -> Result<Self, ApiConfigError> {
        let env = load_env_with_secret_files()?;
        let host = optional_env(&env, "HOST").unwrap_or_else(|| "0.0.0.0".to_string());
        let port: u16 = match optional_env(&env, "PORT") {
            Some(raw) => raw.parse().map_err(|_| ApiConfigError::InvalidValue {
                name: "PORT".into(),
                message: format!("invalid port: {raw}"),
            })?,
            None => 3001,
        };
        let node_env = optional_env(&env, "NODE_ENV").unwrap_or_default();
        let production = node_env == "production";
        let database_url = require_env(&env, "DATABASE_URL")?;
        let better_auth_secret = if production {
            require_env(&env, "BETTER_AUTH_SECRET")?
        } else {
            optional_env(&env, "BETTER_AUTH_SECRET")
                .unwrap_or_else(|| "tulipfarm-development-auth-secret-do-not-use-in-prod".into())
        };
        let web_origin =
            optional_env(&env, "WEB_ORIGIN").unwrap_or_else(|| "http://localhost:5173".to_string());
        let website_origin = optional_env(&env, "WEBSITE_ORIGIN").unwrap_or_else(|| {
            if production {
                web_origin.clone()
            } else {
                "http://localhost:5100".to_string()
            }
        });
        let google_id = optional_env(&env, "GOOGLE_CLIENT_ID");
        let google_secret = optional_env(&env, "GOOGLE_CLIENT_SECRET");
        if google_id.is_some() != google_secret.is_some() {
            return Err(ApiConfigError::InvalidValue {
                name: "GOOGLE_CLIENT_ID".into(),
                message: "Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET".into(),
            });
        }
        let auth_methods = optional_env(&env, "AUTH_METHODS");
        let google_allowed = match &auth_methods {
            Some(raw) if !raw.trim().is_empty() => raw
                .split(',')
                .any(|m| m.trim().eq_ignore_ascii_case("google")),
            _ => true,
        };
        let google_enabled = google_id.is_some() && google_secret.is_some() && google_allowed;
        let accept_unverified_email = match &auth_methods {
            Some(raw) if !raw.trim().is_empty() => raw
                .split(',')
                .any(|m| m.trim().eq_ignore_ascii_case("password")),
            _ => false,
        };

        let turnstile_site_key = optional_env(&env, "TURNSTILE_SITE_KEY");
        let turnstile_secret_key = optional_env(&env, "TURNSTILE_SECRET_KEY");
        if turnstile_site_key.is_some() != turnstile_secret_key.is_some() {
            return Err(ApiConfigError::InvalidValue {
                name: "TURNSTILE_SITE_KEY".into(),
                message: "Set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY".into(),
            });
        }

        let temporal_address = optional_env(&env, "TEMPORAL_ADDRESS");
        let temporal_namespace =
            optional_env(&env, "TEMPORAL_NAMESPACE").unwrap_or_else(|| "default".to_string());
        let temporal_api_key = optional_env(&env, "TEMPORAL_API_KEY");
        let temporal_tls = optional_env(&env, "TEMPORAL_TLS")
            .is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
        let temporal_task_queue =
            optional_env(&env, "TEMPORAL_TASK_QUEUE").unwrap_or_else(|| "tulipfarm".to_string());
        let temporal_storage_task_queue = optional_env(&env, "TEMPORAL_STORAGE_TASK_QUEUE")
            .unwrap_or_else(|| "tulipfarm-storage-v1".to_string());

        let proxy_mode =
            ProxyMode::parse(&optional_env(&env, "API_PROXY_MODE").unwrap_or_default())?;
        let rate_limit_per_minute: u32 = match optional_env(&env, "API_RATE_LIMIT_PER_MINUTE") {
            Some(raw) => raw.parse().map_err(|_| ApiConfigError::InvalidValue {
                name: "API_RATE_LIMIT_PER_MINUTE".into(),
                message: format!("invalid integer: {raw}"),
            })?,
            None => 300,
        };
        if !(1..=100_000).contains(&rate_limit_per_minute) {
            return Err(ApiConfigError::InvalidValue {
                name: "API_RATE_LIMIT_PER_MINUTE".into(),
                message: "must be between 1 and 100000".into(),
            });
        }
        let temporal_ui_url = optional_env(&env, "TEMPORAL_UI_URL");
        let build = read_build_identity(Path::new("version.json"));

        Ok(Self {
            host,
            port,
            node_env,
            database_url,
            better_auth_secret,
            web_origin,
            website_origin,
            google_enabled,
            accept_unverified_email,
            turnstile_site_key,
            turnstile_secret_key,
            temporal_address,
            temporal_namespace,
            temporal_api_key,
            temporal_tls,
            temporal_task_queue,
            temporal_storage_task_queue,
            proxy_mode,
            rate_limit_per_minute,
            temporal_ui_url,
            version: build.version,
            commit: build.commit,
        })
    }

    pub fn bind_addr(&self) -> Result<SocketAddr, ApiConfigError> {
        format!("{}:{}", self.host, self.port)
            .parse()
            .map_err(|err| ApiConfigError::InvalidValue {
                name: "HOST/PORT".into(),
                message: format!("{err}"),
            })
    }
}
