use std::collections::{BTreeMap, HashSet};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore;
use serde::Serialize;

use crate::types::{DetectedLocalServer, LocalServerKind};

pub const MANAGED_SECRET_KEYS: [&str; 7] = [
    "POSTGRES_PASSWORD",
    "OBJECT_STORAGE_ACCESS_KEY_ID",
    "OBJECT_STORAGE_SECRET_ACCESS_KEY",
    "BETTER_AUTH_SECRET",
    "APP_SECRET_KEY",
    "WORKSPACE_SECRET_KEY",
    "SEARXNG_SECRET",
];

pub fn mask_secret(value: &str) -> String {
    let trimmed = value.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "****".to_string();
    }
    let head: String = chars.iter().take(6).collect();
    let tail: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{head}...{tail}")
}

fn random_hex(len: usize) -> String {
    let mut bytes = vec![0u8; len];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn random_base64url(len: usize) -> String {
    let mut bytes = vec![0u8; len];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn generate_secrets() -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    map.insert("POSTGRES_PASSWORD".to_string(), random_hex(24));
    map.insert(
        "OBJECT_STORAGE_ACCESS_KEY_ID".to_string(),
        format!("tf_{}", random_hex(12)),
    );
    map.insert(
        "OBJECT_STORAGE_SECRET_ACCESS_KEY".to_string(),
        random_hex(24),
    );
    map.insert("BETTER_AUTH_SECRET".to_string(), random_base64url(32));
    map.insert("APP_SECRET_KEY".to_string(), random_base64url(32));
    map.insert("WORKSPACE_SECRET_KEY".to_string(), random_base64url(32));
    map.insert("SEARXNG_SECRET".to_string(), random_hex(32));
    map
}

pub fn parse_env_file(content: &str) -> BTreeMap<String, String> {
    let mut result = BTreeMap::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some(idx) = line.find('=') else {
            continue;
        };
        if idx == 0 {
            continue;
        }
        let key = line[..idx].trim();
        let raw_val = line[idx + 1..].trim();
        let val = if raw_val.len() >= 2 && raw_val.starts_with('\'') && raw_val.ends_with('\'') {
            raw_val[1..raw_val.len() - 1].to_string()
        } else if raw_val.len() >= 2 && raw_val.starts_with('"') && raw_val.ends_with('"') {
            decode_double_quoted(&raw_val[1..raw_val.len() - 1])
        } else {
            raw_val.to_string()
        };
        result.insert(key.to_string(), val);
    }
    result
}

fn decode_double_quoted(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some(escaped @ ('"' | '\\' | '$')) => out.push(escaped),
            Some(other) => out.extend(['\\', other]),
            None => out.push('\\'),
        }
    }
    out
}

fn is_plain_env_value(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b':' | b'@' | b'+' | b'-')
        })
}

fn encode_env_value(value: &str) -> String {
    if is_plain_env_value(value) {
        return value.to_string();
    }
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('$', "\\$")
        .replace('\n', "\\n");
    format!("\"{escaped}\"")
}

pub fn format_env_file(entries: &BTreeMap<String, Option<String>>) -> String {
    let mut lines = Vec::new();
    for (key, maybe_val) in entries {
        let Some(value) = maybe_val else {
            continue;
        };
        if value.is_empty() {
            continue;
        }
        lines.push(format!("{key}={}", encode_env_value(value)));
    }
    format!("{}\n", lines.join("\n"))
}

fn slugify_model_id(prefix: &str, raw_name: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw_name.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    let truncated: String = trimmed.chars().take(64).collect();
    if truncated.is_empty() {
        format!("{prefix}-model")
    } else {
        format!("{prefix}-{truncated}")
    }
}

#[derive(Serialize)]
struct CatalogProvider {
    #[serde(rename = "type")]
    provider_type: &'static str,
    #[serde(rename = "apiKeyEnv")]
    api_key_env: &'static str,
    #[serde(rename = "endpointEnv")]
    endpoint_env: &'static str,
}

#[derive(Serialize)]
struct CatalogRoute {
    provider: String,
    model: String,
}

#[derive(Serialize)]
struct CatalogModel {
    id: String,
    name: String,
    vendor: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    default: Option<bool>,
    routes: [CatalogRoute; 1],
    limits: serde_json::Value,
    pricing: &'static str,
}

#[derive(Serialize)]
struct LocalModelCatalog {
    version: u8,
    #[serde(rename = "missingKeys")]
    missing_keys: &'static str,
    providers: BTreeMap<String, CatalogProvider>,
    models: Vec<CatalogModel>,
    #[serde(rename = "imageModels")]
    image_models: Vec<serde_json::Value>,
}

pub struct BuiltLocalModelCatalog {
    pub model_catalog_json: String,
    pub model_endpoint_hosts: String,
    pub provider_env: BTreeMap<String, String>,
}

pub fn build_local_model_catalog(servers: &[DetectedLocalServer]) -> BuiltLocalModelCatalog {
    let mut providers = BTreeMap::new();
    let mut models = Vec::new();
    let mut host_rules = Vec::new();
    let mut provider_env = BTreeMap::new();

    for server in servers {
        let kind_str = server.kind.as_str();
        let provider_key = format!("local-{kind_str}");
        let (api_key_env, endpoint_env) = match server.kind {
            LocalServerKind::Ollama => ("LOCAL_OLLAMA_API_KEY", "LOCAL_OLLAMA_BASE_URL"),
            LocalServerKind::LmStudio => ("LOCAL_LMSTUDIO_API_KEY", "LOCAL_LMSTUDIO_BASE_URL"),
        };
        providers.insert(
            provider_key.clone(),
            CatalogProvider {
                provider_type: "openai-compatible",
                api_key_env,
                endpoint_env,
            },
        );
        host_rules.push(format!("{}:{};http", server.endpoint_host, server.port));
        provider_env.insert(api_key_env.to_string(), "local-no-key-required".to_string());
        provider_env.insert(
            endpoint_env.to_string(),
            format!("http://{}:{}/v1/", server.endpoint_host, server.port),
        );

        let mut seen = HashSet::new();
        for model_name in &server.models {
            let id = slugify_model_id(kind_str, model_name);
            if !seen.insert(id.clone()) {
                continue;
            }
            let is_first = models.is_empty();
            models.push(CatalogModel {
                id,
                name: format!("{model_name} ({})", server.label),
                vendor: kind_str,
                default: if is_first { Some(true) } else { None },
                routes: [CatalogRoute {
                    provider: provider_key.clone(),
                    model: model_name.clone(),
                }],
                limits: serde_json::json!({"maxInputTokens": 24576, "maxOutputTokens": 4096}),
                pricing: "unmetered",
            });
        }
    }

    let catalog = LocalModelCatalog {
        version: 1,
        missing_keys: "skip",
        providers,
        models,
        image_models: Vec::new(),
    };
    let model_catalog_json = serde_json::to_string(&catalog).unwrap_or_else(|_| "{}".to_string());

    BuiltLocalModelCatalog {
        model_catalog_json,
        model_endpoint_hosts: host_rules.join(","),
        provider_env,
    }
}
