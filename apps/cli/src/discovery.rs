use std::collections::BTreeMap;
use std::path::Path;
use std::sync::OnceLock;

use regex::Regex;
use serde::Deserialize;

use crate::env_file::mask_secret;
use crate::types::{
    ApiKeyProviderId, DetectedApiKey, DetectedCopilot, DetectedLocalServer, DiscoveryReport,
    ExecStdio, Executor, HttpClient, LocalServerKind,
};

struct ApiKeyProviderSpec {
    provider: ApiKeyProviderId,
    label: &'static str,
    env_var: &'static str,
}

const API_KEY_PROVIDERS: [ApiKeyProviderSpec; 4] = [
    ApiKeyProviderSpec {
        provider: ApiKeyProviderId::Anthropic,
        label: "Anthropic",
        env_var: "ANTHROPIC_API_KEY",
    },
    ApiKeyProviderSpec {
        provider: ApiKeyProviderId::Openai,
        label: "OpenAI",
        env_var: "OPENAI_API_KEY",
    },
    ApiKeyProviderSpec {
        provider: ApiKeyProviderId::Google,
        label: "Google Gemini",
        env_var: "GEMINI_API_KEY",
    },
    ApiKeyProviderSpec {
        provider: ApiKeyProviderId::Xai,
        label: "xAI",
        env_var: "XAI_API_KEY",
    },
];

pub fn detect_env_api_keys(env: &BTreeMap<String, String>) -> Vec<DetectedApiKey> {
    let mut detected = Vec::new();
    for item in &API_KEY_PROVIDERS {
        let Some(raw) = env.get(item.env_var) else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        detected.push(DetectedApiKey {
            provider: item.provider,
            label: item.label,
            env_var: item.env_var,
            value: trimmed.to_string(),
            masked: mask_secret(trimmed),
        });
    }
    detected
}

fn gh_account_regex() -> Option<&'static Regex> {
    static RE: OnceLock<Option<Regex>> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)Logged in to [^\s]+ account ([^\s(]+)").ok())
        .as_ref()
}

pub async fn detect_github_copilot(exec: &dyn Executor) -> DetectedCopilot {
    let args = vec!["auth".to_string(), "status".to_string()];
    let result = exec.exec("gh", &args, ExecStdio::Pipe).await;
    if result.code != 0 {
        return DetectedCopilot {
            available: false,
            account: None,
        };
    }
    let combined = format!("{}\n{}", result.stdout, result.stderr);
    let account = gh_account_regex()
        .and_then(|re| re.captures(&combined))
        .and_then(|caps| caps.get(1))
        .map(|m| m.as_str().to_string());
    DetectedCopilot {
        available: true,
        account,
    }
}

pub async fn read_github_copilot_token(exec: &dyn Executor) -> Option<String> {
    let args = vec!["auth".to_string(), "token".to_string()];
    let result = exec.exec("gh", &args, ExecStdio::Pipe).await;
    if result.code != 0 {
        return None;
    }
    let token = result.stdout.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

pub fn detect_codex_hint(home_dir: &Path) -> bool {
    home_dir.join(".codex").join("auth.json").exists()
}

#[derive(Deserialize)]
struct OllamaTagsPayload {
    models: Option<Vec<OllamaModelEntry>>,
}

#[derive(Deserialize)]
struct OllamaModelEntry {
    name: Option<String>,
}

async fn probe_ollama(http: &dyn HttpClient) -> Option<DetectedLocalServer> {
    let version = http.get("http://127.0.0.1:11434/api/version", 1500).await?;
    if !version.is_ok() {
        return None;
    }
    let mut models = Vec::new();
    if let Some(tags) = http.get("http://127.0.0.1:11434/api/tags", 1500).await
        && tags.is_ok()
        && let Ok(payload) = serde_json::from_str::<OllamaTagsPayload>(&tags.body)
    {
        for entry in payload.models.unwrap_or_default() {
            if let Some(name) = entry.name {
                let trimmed = name.trim();
                if !trimmed.is_empty() {
                    models.push(trimmed.to_string());
                }
            }
        }
    }
    Some(DetectedLocalServer {
        kind: LocalServerKind::Ollama,
        label: "Ollama",
        port: 11434,
        endpoint_host: "host.docker.internal".to_string(),
        models,
    })
}

#[derive(Deserialize)]
struct LmStudioModelsPayload {
    data: Option<Vec<LmStudioModelEntry>>,
}

#[derive(Deserialize)]
struct LmStudioModelEntry {
    id: Option<String>,
}

async fn probe_lmstudio(http: &dyn HttpClient) -> Option<DetectedLocalServer> {
    let models_res = http.get("http://127.0.0.1:1234/v1/models", 1500).await?;
    if !models_res.is_ok() {
        return None;
    }
    let payload = serde_json::from_str::<LmStudioModelsPayload>(&models_res.body).ok()?;
    let mut models = Vec::new();
    for entry in payload.data.unwrap_or_default() {
        if let Some(id) = entry.id {
            let trimmed = id.trim();
            if !trimmed.is_empty() {
                models.push(trimmed.to_string());
            }
        }
    }
    Some(DetectedLocalServer {
        kind: LocalServerKind::LmStudio,
        label: "LM Studio",
        port: 1234,
        endpoint_host: "host.docker.internal".to_string(),
        models,
    })
}

pub async fn detect_local_model_servers(http: &dyn HttpClient) -> Vec<DetectedLocalServer> {
    let (ollama, lmstudio) = tokio::join!(probe_ollama(http), probe_lmstudio(http));
    let mut servers = Vec::new();
    if let Some(server) = ollama {
        servers.push(server);
    }
    if let Some(server) = lmstudio {
        servers.push(server);
    }
    servers
}

pub async fn discover_host_credentials(
    env: &BTreeMap<String, String>,
    home_dir: &Path,
    exec: &dyn Executor,
    http: &dyn HttpClient,
) -> DiscoveryReport {
    let (copilot, local_servers) = tokio::join!(
        detect_github_copilot(exec),
        detect_local_model_servers(http)
    );
    DiscoveryReport {
        api_keys: detect_env_api_keys(env),
        copilot,
        codex_hint: detect_codex_hint(home_dir),
        local_servers,
    }
}
