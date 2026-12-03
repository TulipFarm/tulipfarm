#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::fs;
use std::path::Path;

use serde::Deserialize;
use thiserror::Error;

pub const DEFAULT_DATABASE_URL: &str =
    "postgresql://tulipfarm:local-tulipfarm@127.0.0.1:5432/tulipfarm";
pub const GATEWAY_DATABASE_POOL_MAX: usize = 10;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("{variable}_FILE could not be read: {path}")]
    SecretFileRead { variable: String, path: String },
    #[error("{variable} and {variable}_FILE are both set with different values; set only one")]
    SecretFileConflict { variable: String },
    #[error("Invalid proxy mode: {0}")]
    InvalidProxyMode(String),
    #[error("Invalid port: {0}")]
    InvalidPort(String),
    #[error("Missing required setting: {0}")]
    MissingSetting(String),
    #[error("Invalid {key}: {value}")]
    InvalidValue { key: String, value: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildInfo {
    pub service: String,
    pub version: String,
    pub commit: String,
}

#[derive(Debug, Deserialize)]
struct VersionFile {
    version: Option<String>,
    commit: Option<String>,
}

pub fn read_build_info(service: &str, path: Option<&Path>) -> BuildInfo {
    let parsed = path
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<VersionFile>(&raw).ok());
    BuildInfo {
        service: service.to_owned(),
        version: parsed
            .as_ref()
            .and_then(|v| v.version.clone())
            .unwrap_or_else(|| "dev".to_owned()),
        commit: parsed
            .as_ref()
            .and_then(|v| v.commit.clone())
            .unwrap_or_else(|| "unknown".to_owned()),
    }
}

pub fn load_secret_files_map(
    env: &mut HashMap<String, String>,
    names: &[&str],
) -> Result<Vec<String>, ConfigError> {
    let mut loaded = Vec::new();
    for &name in names {
        let file_key = format!("{name}_FILE");
        let Some(path) = env.get(&file_key).cloned() else {
            continue;
        };
        if path.is_empty() {
            continue;
        }
        let raw = fs::read_to_string(&path).map_err(|_| ConfigError::SecretFileRead {
            variable: name.to_owned(),
            path: path.clone(),
        })?;
        let value = raw.trim_end_matches(['\r', '\n']).to_owned();
        if let Some(direct) = env.get(name)
            && !direct.is_empty()
            && direct != &value
        {
            return Err(ConfigError::SecretFileConflict {
                variable: name.to_owned(),
            });
        }
        env.insert(name.to_owned(), value);
        loaded.push(name.to_owned());
    }
    Ok(loaded)
}

pub fn env_map_with_secret_files(names: &[&str]) -> Result<HashMap<String, String>, ConfigError> {
    let mut env: HashMap<String, String> = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect();
    load_secret_files_map(&mut env, names)?;
    Ok(env)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyMode {
    Direct,
    ReverseProxy,
    CloudFront,
}

impl ProxyMode {
    pub fn parse(value: &str) -> Result<Self, ConfigError> {
        match value {
            "direct" => Ok(Self::Direct),
            "reverse-proxy" => Ok(Self::ReverseProxy),
            "cloudfront" => Ok(Self::CloudFront),
            other => Err(ConfigError::InvalidProxyMode(other.to_owned())),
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

pub fn parse_port(value: &str) -> Result<u16, ConfigError> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ConfigError::InvalidPort(value.to_owned()));
    }
    value
        .parse::<u16>()
        .map_err(|_| ConfigError::InvalidPort(value.to_owned()))
}

pub fn isolated_storage_enabled(env: &HashMap<String, String>) -> Result<bool, ConfigError> {
    match env
        .get("WORKSPACE_STORAGE_CAPABILITY")
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
    {
        None | Some("disabled") => Ok(false),
        Some("isolated-v1") => Ok(true),
        Some(other) => Err(ConfigError::InvalidValue {
            key: "WORKSPACE_STORAGE_CAPABILITY".to_owned(),
            value: other.to_owned(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_mode_hops() {
        assert_eq!(
            ProxyMode::parse("direct").ok().map(ProxyMode::trusted_hops),
            Some(0)
        );
        assert_eq!(
            ProxyMode::parse("reverse-proxy")
                .ok()
                .map(ProxyMode::trusted_hops),
            Some(1)
        );
        assert_eq!(
            ProxyMode::parse("cloudfront")
                .ok()
                .map(ProxyMode::trusted_hops),
            Some(2)
        );
        assert!(ProxyMode::parse("invalid").is_err());
    }

    #[test]
    fn parse_port_rejects_non_digits() {
        assert_eq!(parse_port("3002").ok(), Some(3002));
        assert!(parse_port("3002a").is_err());
        assert!(parse_port("70000").is_err());
        assert!(parse_port("").is_err());
    }
}
