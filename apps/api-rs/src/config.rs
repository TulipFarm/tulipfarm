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
    pub database_url: String,
    pub better_auth_secret: String,
    pub web_origin: String,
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
        let database_url = require_env(&env, "DATABASE_URL")?;
        let better_auth_secret = require_env(&env, "BETTER_AUTH_SECRET")?;
        let web_origin =
            optional_env(&env, "WEB_ORIGIN").unwrap_or_else(|| "http://localhost:5173".to_string());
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
            database_url,
            better_auth_secret,
            web_origin,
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
