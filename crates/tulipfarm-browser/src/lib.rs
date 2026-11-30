#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use reqwest::{Client, Method, Response, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::Mutex;
use url::Url;

pub const BROWSER_HOST_PORT: u16 = 3010;
pub const DEFAULT_VCPU: u32 = 1;
pub const DEFAULT_MEMORY_MIB: u32 = 1536;
pub const DEFAULT_DISK_GIB: u32 = 4;
pub const DEFAULT_IDLE_PAUSE_S: u64 = 600;
pub const DEFAULT_POLL_MS: u64 = 500;
pub const DEFAULT_READY_TIMEOUT_S: u64 = 60;
pub const DEFAULT_TEMPLATE_TIMEOUT_S: u64 = 600;
pub const BROWSER_SESSION_LABEL: &str = "tulipfarm.browser_session";
pub const BROWSER_WORKSPACE_LABEL: &str = "tulipfarm.workspace";
pub const BROWSER_KIND_LABEL: &str = "tulipfarm.kind";
pub const BROWSER_KIND_VALUE: &str = "browser-session";
pub const BROWSER_SERVICE_NAME: &str = "browser-host";

#[derive(Debug, Error)]
pub enum BrowserHostError {
    #[error("invalid browser host configuration: {0}")]
    InvalidConfig(String),
    #[error("browser host unavailable: {0}")]
    Unavailable(String),
    #[error("browser host error ({status}, {code}): {message}")]
    Remote {
        status: u16,
        code: String,
        message: String,
        position: Option<u64>,
    },
    #[error("browser session not found")]
    SessionNotFound,
}

impl BrowserHostError {
    pub fn status_code(&self) -> u16 {
        match self {
            Self::InvalidConfig(_) => 500,
            Self::Unavailable(_) => 503,
            Self::Remote { status, .. } => *status,
            Self::SessionNotFound => 404,
        }
    }

    pub fn code(&self) -> &str {
        match self {
            Self::InvalidConfig(_) => "invalid-config",
            Self::Unavailable(_) => "unavailable",
            Self::Remote { code, .. } => code.as_str(),
            Self::SessionNotFound => "session-not-found",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectBrowserHostConfig {
    pub endpoint: String,
    pub token: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnboxBrowserHostConfig {
    pub api_url: String,
    pub api_key: String,
    pub forward_url: String,
    pub forward_key: String,
    pub image: String,
    pub registry_secrets: Vec<String>,
    pub token: String,
    pub vcpu: u32,
    pub memory_mib: u32,
    pub idle_pause_s: u64,
    pub poll_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BrowserHostConfig {
    Direct(DirectBrowserHostConfig),
    Spawnbox(SpawnboxBrowserHostConfig),
}

impl BrowserHostConfig {
    pub fn from_env_map(env: &HashMap<String, String>) -> Result<Option<Self>, BrowserHostError> {
        let runtime = env
            .get("BROWSER_HOST_RUNTIME")
            .map(|v| v.trim().to_ascii_lowercase())
            .filter(|v| !v.is_empty());

        let token = env
            .get("BROWSER_HOST_TOKEN")
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());

        let want_spawnbox = runtime.as_deref() == Some("spawnbox")
            || (runtime.is_none()
                && env
                    .get("BROWSER_HOST_IMAGE")
                    .is_some_and(|v| !v.trim().is_empty())
                && env
                    .get("BROWSER_HOST_ENDPOINT")
                    .is_none_or(|v| v.trim().is_empty()));

        if want_spawnbox {
            let api_url = env
                .get("SPAWNBOX_URL")
                .map(|v| v.trim())
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    BrowserHostError::InvalidConfig(
                        "SPAWNBOX_URL is required when BROWSER_HOST_RUNTIME=spawnbox".to_owned(),
                    )
                })?;
            let api_key = env
                .get("SPAWNBOX_BROWSER_API_KEY")
                .or_else(|| env.get("SPAWNBOX_API_KEY"))
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    BrowserHostError::InvalidConfig(
                        "SPAWNBOX_BROWSER_API_KEY or SPAWNBOX_API_KEY is required".to_owned(),
                    )
                })?;
            let forward_url = env
                .get("SPAWNBOX_BROWSER_FORWARD_URL")
                .or_else(|| env.get("SPAWNBOX_APP_FORWARD_URL"))
                .map(|v| v.trim())
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    BrowserHostError::InvalidConfig(
                        "SPAWNBOX_BROWSER_FORWARD_URL or SPAWNBOX_APP_FORWARD_URL is required"
                            .to_owned(),
                    )
                })?;
            let forward_key = env
                .get("SPAWNBOX_BROWSER_FORWARD_API_KEY")
                .or_else(|| env.get("SPAWNBOX_APP_FORWARD_API_KEY"))
                .or_else(|| env.get("SPAWNBOX_API_KEY"))
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    BrowserHostError::InvalidConfig(
                        "SPAWNBOX_BROWSER_FORWARD_API_KEY, SPAWNBOX_APP_FORWARD_API_KEY, or SPAWNBOX_API_KEY is required"
                            .to_owned(),
                    )
                })?;
            let image = env
                .get("BROWSER_HOST_IMAGE")
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    BrowserHostError::InvalidConfig(
                        "BROWSER_HOST_IMAGE is required when BROWSER_HOST_RUNTIME=spawnbox"
                            .to_owned(),
                    )
                })?;
            let token = token.ok_or_else(|| {
                BrowserHostError::InvalidConfig("BROWSER_HOST_TOKEN is required".to_owned())
            })?;

            return Ok(Some(Self::Spawnbox(SpawnboxBrowserHostConfig {
                api_url: validate_http_url(api_url, "SPAWNBOX_URL")?,
                api_key,
                forward_url: validate_http_url(forward_url, "SPAWNBOX_BROWSER_FORWARD_URL")?,
                forward_key,
                image,
                registry_secrets: parse_csv_list(env, "BROWSER_HOST_REGISTRY_SECRETS"),
                token,
                vcpu: parse_positive_u32(env, "BROWSER_HOST_SANDBOX_VCPU", DEFAULT_VCPU)?,
                memory_mib: parse_positive_u32(
                    env,
                    "BROWSER_HOST_SANDBOX_MEMORY_MIB",
                    DEFAULT_MEMORY_MIB,
                )?,
                idle_pause_s: parse_positive_u64(
                    env,
                    "BROWSER_HOST_IDLE_PAUSE_SECONDS",
                    DEFAULT_IDLE_PAUSE_S,
                )?,
                poll_ms: DEFAULT_POLL_MS,
            })));
        }

        if let Some(other) = runtime.as_deref()
            && other != "ecs"
            && other != "direct"
        {
            return Err(BrowserHostError::InvalidConfig(format!(
                "unsupported BROWSER_HOST_RUNTIME: {other}"
            )));
        }

        let Some(endpoint) = env
            .get("BROWSER_HOST_ENDPOINT")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
        else {
            return Ok(None);
        };
        let token = token.ok_or_else(|| {
            BrowserHostError::InvalidConfig(
                "BROWSER_HOST_TOKEN is required when BROWSER_HOST_ENDPOINT is set".to_owned(),
            )
        })?;
        Ok(Some(Self::Direct(DirectBrowserHostConfig {
            endpoint: validate_http_url(endpoint, "BROWSER_HOST_ENDPOINT")?,
            token,
        })))
    }
}

pub fn browser_template_name(image: &str, vcpu: u32, memory_mib: u32) -> String {
    let serialized = format!("{image}|{vcpu}|{memory_mib}|{DEFAULT_DISK_GIB}");
    let digest = hex::encode(Sha256::digest(serialized.as_bytes()));
    format!("browser-host-{}", &digest[..20])
}

pub fn workspace_tenant(workspace_id: &str) -> String {
    format!("ws-{}", workspace_id.to_ascii_lowercase())
}

fn validate_http_url(raw: &str, name: &str) -> Result<String, BrowserHostError> {
    let parsed =
        Url::parse(raw).map_err(|_| BrowserHostError::InvalidConfig(format!("invalid {name}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(BrowserHostError::InvalidConfig(format!(
            "{name} must be an http(s) URL"
        )));
    }
    Ok(raw.trim_end_matches('/').to_owned())
}

fn parse_positive_u32(
    env: &HashMap<String, String>,
    key: &str,
    default: u32,
) -> Result<u32, BrowserHostError> {
    match env.get(key).map(|v| v.trim()).filter(|v| !v.is_empty()) {
        None => Ok(default),
        Some(raw) => raw
            .parse::<u32>()
            .ok()
            .filter(|v| *v > 0)
            .ok_or_else(|| BrowserHostError::InvalidConfig(format!("invalid {key}: {raw}"))),
    }
}

fn parse_positive_u64(
    env: &HashMap<String, String>,
    key: &str,
    default: u64,
) -> Result<u64, BrowserHostError> {
    match env.get(key).map(|v| v.trim()).filter(|v| !v.is_empty()) {
        None => Ok(default),
        Some(raw) => raw
            .parse::<u64>()
            .ok()
            .filter(|v| *v > 0)
            .ok_or_else(|| BrowserHostError::InvalidConfig(format!("invalid {key}: {raw}"))),
    }
}

fn parse_csv_list(env: &HashMap<String, String>, key: &str) -> Vec<String> {
    env.get(key)
        .map(|raw| {
            raw.split(',')
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn encode_segment(value: &str) -> String {
    percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC).to_string()
}

#[derive(Debug, Deserialize)]
struct RemoteErrorBody {
    error: String,
    message: String,
    position: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct BuildInfo {
    id: String,
    state: String,
}

#[derive(Debug, Deserialize)]
struct TemplateInfo {
    current_build: Option<String>,
    latest_build: Option<BuildInfo>,
}

#[derive(Debug, Deserialize)]
struct SandboxInfo {
    id: String,
    state: String,
    #[serde(default)]
    labels: HashMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct SandboxListResponse {
    sandboxes: Vec<SandboxInfo>,
}

#[derive(Debug, Deserialize)]
struct ReadyResponse {
    ready: bool,
    state: String,
}

#[derive(Clone)]
pub struct BrowserHostClient {
    http: Client,
    config: BrowserHostConfig,
    sandboxes: Arc<Mutex<HashMap<String, String>>>,
    template_ready: Arc<Mutex<Option<String>>>,
}

impl BrowserHostClient {
    pub fn new(config: BrowserHostConfig, http: Client) -> Self {
        Self {
            http,
            config,
            sandboxes: Arc::new(Mutex::new(HashMap::new())),
            template_ready: Arc::new(Mutex::new(None)),
        }
    }

    pub fn is_spawnbox(&self) -> bool {
        matches!(self.config, BrowserHostConfig::Spawnbox(_))
    }

    pub fn config(&self) -> &BrowserHostConfig {
        &self.config
    }

    pub async fn open(
        &self,
        session_id: &str,
        workspace_id: Option<&str>,
        allowed_sites: Option<&[String]>,
    ) -> Result<Value, BrowserHostError> {
        let mut payload = json!({ "sessionId": session_id });
        if let Some(wid) = workspace_id {
            payload["workspaceId"] = json!(wid);
        }
        if let Some(sites) = allowed_sites
            && !sites.is_empty()
        {
            payload["allowedSites"] = json!(sites);
        }

        match &self.config {
            BrowserHostConfig::Direct(cfg) => {
                self.direct_json(cfg, Method::POST, "/v1/sessions", Some(payload))
                    .await
            }
            BrowserHostConfig::Spawnbox(cfg) => {
                let sandbox_id = self
                    .ensure_sandbox(cfg, session_id, workspace_id, allowed_sites)
                    .await?;
                self.forward_json(
                    cfg,
                    &sandbox_id,
                    Method::POST,
                    "/v1/sessions",
                    Some(payload),
                )
                .await
            }
        }
    }

    pub async fn state(&self, session_id: &str) -> Result<Value, BrowserHostError> {
        let path = format!("/v1/sessions/{}", encode_segment(session_id));
        self.session_json(session_id, Method::GET, &path, None)
            .await
    }

    pub async fn act(&self, session_id: &str, action: Value) -> Result<Value, BrowserHostError> {
        let path = format!("/v1/sessions/{}/actions", encode_segment(session_id));
        self.session_json(session_id, Method::POST, &path, Some(action))
            .await
    }

    pub async fn input(&self, session_id: &str, body: Value) -> Result<(), BrowserHostError> {
        let path = format!("/v1/sessions/{}/input", encode_segment(session_id));
        self.session_empty(session_id, Method::POST, &path, Some(body))
            .await
    }

    pub async fn type_secret(
        &self,
        session_id: &str,
        body: Value,
    ) -> Result<Value, BrowserHostError> {
        let path = format!("/v1/sessions/{}/secrets", encode_segment(session_id));
        self.session_json(session_id, Method::POST, &path, Some(body))
            .await
    }

    pub async fn load_login(
        &self,
        session_id: &str,
        body: Value,
    ) -> Result<Value, BrowserHostError> {
        let path = format!("/v1/sessions/{}/logins", encode_segment(session_id));
        self.session_json(session_id, Method::POST, &path, Some(body))
            .await
    }

    pub async fn site_state(
        &self,
        session_id: &str,
        site: &str,
    ) -> Result<Value, BrowserHostError> {
        let path = format!("/v1/sessions/{}/site-state", encode_segment(session_id));
        self.session_json(
            session_id,
            Method::POST,
            &path,
            Some(json!({ "site": site })),
        )
        .await
    }

    pub async fn needs_person(
        &self,
        session_id: &str,
        body: Value,
    ) -> Result<Value, BrowserHostError> {
        let path = format!("/v1/sessions/{}/needs-person", encode_segment(session_id));
        self.session_json(session_id, Method::POST, &path, Some(body))
            .await
    }

    pub async fn frames_stream(&self, session_id: &str) -> Result<Response, BrowserHostError> {
        let path = format!("/v1/sessions/{}/frames", encode_segment(session_id));
        let response = match &self.config {
            BrowserHostConfig::Direct(cfg) => {
                let url = format!("{}{path}", cfg.endpoint);
                self.http
                    .get(&url)
                    .header("authorization", format!("Bearer {}", cfg.token))
                    .header("accept", "text/event-stream")
                    .send()
                    .await
                    .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?
            }
            BrowserHostConfig::Spawnbox(cfg) => {
                let sandbox_id = self
                    .resolve_sandbox(cfg, session_id)
                    .await?
                    .ok_or(BrowserHostError::SessionNotFound)?;
                let url = format!("{}{path}", cfg.forward_url);
                self.http
                    .get(&url)
                    .header("x-spawnbox-key", &cfg.forward_key)
                    .header(
                        "x-spawnbox-target",
                        format!("{sandbox_id}:{BROWSER_HOST_PORT}"),
                    )
                    .header("authorization", format!("Bearer {}", cfg.token))
                    .header("accept", "text/event-stream")
                    .send()
                    .await
                    .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?
            }
        };

        if response.status().is_success() {
            Ok(response)
        } else {
            Err(parse_error_response(response).await)
        }
    }

    pub async fn close(&self, session_id: &str) -> Result<(), BrowserHostError> {
        let path = format!("/v1/sessions/{}", encode_segment(session_id));
        match &self.config {
            BrowserHostConfig::Direct(cfg) => {
                let res = self.direct_empty(cfg, Method::DELETE, &path, None).await;
                if matches!(res, Err(BrowserHostError::SessionNotFound)) {
                    return Ok(());
                }
                res
            }
            BrowserHostConfig::Spawnbox(cfg) => {
                let sandbox_id = self.resolve_sandbox(cfg, session_id).await?;
                if let Some(sandbox_id) = sandbox_id {
                    let _ = self
                        .forward_empty(cfg, &sandbox_id, Method::DELETE, &path, None)
                        .await;
                    self.delete_sandbox(cfg, &sandbox_id).await?;
                    self.sandboxes.lock().await.remove(session_id);
                }
                Ok(())
            }
        }
    }

    async fn session_json(
        &self,
        session_id: &str,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, BrowserHostError> {
        match &self.config {
            BrowserHostConfig::Direct(cfg) => self.direct_json(cfg, method, path, body).await,
            BrowserHostConfig::Spawnbox(cfg) => {
                let sandbox_id = self
                    .resolve_sandbox(cfg, session_id)
                    .await?
                    .ok_or(BrowserHostError::SessionNotFound)?;
                self.forward_json(cfg, &sandbox_id, method, path, body)
                    .await
            }
        }
    }

    async fn session_empty(
        &self,
        session_id: &str,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<(), BrowserHostError> {
        match &self.config {
            BrowserHostConfig::Direct(cfg) => self.direct_empty(cfg, method, path, body).await,
            BrowserHostConfig::Spawnbox(cfg) => {
                let sandbox_id = self
                    .resolve_sandbox(cfg, session_id)
                    .await?
                    .ok_or(BrowserHostError::SessionNotFound)?;
                self.forward_empty(cfg, &sandbox_id, method, path, body)
                    .await
            }
        }
    }

    async fn direct_json(
        &self,
        cfg: &DirectBrowserHostConfig,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, BrowserHostError> {
        let mut req = self
            .http
            .request(method, format!("{}{path}", cfg.endpoint))
            .header("authorization", format!("Bearer {}", cfg.token))
            .timeout(Duration::from_secs(60));
        if let Some(payload) = body {
            req = req.json(&payload);
        }
        let response = req
            .send()
            .await
            .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
        decode_json_response(response).await
    }

    async fn direct_empty(
        &self,
        cfg: &DirectBrowserHostConfig,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<(), BrowserHostError> {
        let mut req = self
            .http
            .request(method, format!("{}{path}", cfg.endpoint))
            .header("authorization", format!("Bearer {}", cfg.token))
            .timeout(Duration::from_secs(60));
        if let Some(payload) = body {
            req = req.json(&payload);
        }
        let response = req
            .send()
            .await
            .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
        if response.status().is_success() {
            Ok(())
        } else {
            Err(parse_error_response(response).await)
        }
    }

    async fn forward_json(
        &self,
        cfg: &SpawnboxBrowserHostConfig,
        sandbox_id: &str,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, BrowserHostError> {
        let mut req = self
            .http
            .request(method, format!("{}{path}", cfg.forward_url))
            .header("x-spawnbox-key", &cfg.forward_key)
            .header(
                "x-spawnbox-target",
                format!("{sandbox_id}:{BROWSER_HOST_PORT}"),
            )
            .header("authorization", format!("Bearer {}", cfg.token))
            .timeout(Duration::from_secs(60));
        if let Some(payload) = body {
            req = req.json(&payload);
        }
        let response = req
            .send()
            .await
            .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
        decode_json_response(response).await
    }

    async fn forward_empty(
        &self,
        cfg: &SpawnboxBrowserHostConfig,
        sandbox_id: &str,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<(), BrowserHostError> {
        let mut req = self
            .http
            .request(method, format!("{}{path}", cfg.forward_url))
            .header("x-spawnbox-key", &cfg.forward_key)
            .header(
                "x-spawnbox-target",
                format!("{sandbox_id}:{BROWSER_HOST_PORT}"),
            )
            .header("authorization", format!("Bearer {}", cfg.token))
            .timeout(Duration::from_secs(60));
        if let Some(payload) = body {
            req = req.json(&payload);
        }
        let response = req
            .send()
            .await
            .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
        if response.status().is_success() {
            Ok(())
        } else {
            Err(parse_error_response(response).await)
        }
    }

    async fn ensure_template(
        &self,
        cfg: &SpawnboxBrowserHostConfig,
    ) -> Result<String, BrowserHostError> {
        let name = browser_template_name(&cfg.image, cfg.vcpu, cfg.memory_mib);
        if self.template_ready.lock().await.as_deref() == Some(name.as_str()) {
            return Ok(name);
        }

        let get_url = format!("{}/v1/templates/{}", cfg.api_url, encode_segment(&name));
        let existing = self
            .http
            .get(&get_url)
            .header("authorization", format!("Bearer {}", cfg.api_key))
            .send()
            .await
            .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;

        let build_id = if existing.status() == StatusCode::OK {
            let info: TemplateInfo = existing
                .json()
                .await
                .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
            if info.current_build.is_some() {
                *self.template_ready.lock().await = Some(name.clone());
                return Ok(name);
            }
            info.latest_build.map(|b| b.id)
        } else if existing.status() == StatusCode::NOT_FOUND {
            let create_url = format!("{}/v1/templates", cfg.api_url);
            let mut spec = json!({
                "name": name,
                "base": cfg.image,
                "resources": {
                    "vcpus": cfg.vcpu,
                    "memory_mib": cfg.memory_mib,
                    "disk_gib": DEFAULT_DISK_GIB,
                },
            });
            if !cfg.registry_secrets.is_empty() {
                spec["registry_secrets"] = json!(cfg.registry_secrets);
            }
            let created = self
                .http
                .post(&create_url)
                .header("authorization", format!("Bearer {}", cfg.api_key))
                .json(&spec)
                .send()
                .await
                .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
            if !created.status().is_success() && created.status() != StatusCode::CONFLICT {
                return Err(BrowserHostError::Unavailable(format!(
                    "spawnbox template create failed with {}",
                    created.status()
                )));
            }
            let body: Value = created.json().await.unwrap_or(Value::Null);
            body.get("build")
                .and_then(|b| b.get("id"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        } else {
            return Err(BrowserHostError::Unavailable(format!(
                "spawnbox template lookup failed with {}",
                existing.status()
            )));
        };

        let deadline =
            tokio::time::Instant::now() + Duration::from_secs(DEFAULT_TEMPLATE_TIMEOUT_S);
        while tokio::time::Instant::now() < deadline {
            if let Some(ref bid) = build_id {
                let b_url = format!("{}/v1/builds/{}", cfg.api_url, encode_segment(bid));
                let res = self
                    .http
                    .get(&b_url)
                    .header("authorization", format!("Bearer {}", cfg.api_key))
                    .send()
                    .await
                    .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
                if res.status() == StatusCode::OK {
                    let info: BuildInfo = res
                        .json()
                        .await
                        .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
                    if info.state == "ready" {
                        *self.template_ready.lock().await = Some(name.clone());
                        return Ok(name);
                    }
                    if info.state == "failed" {
                        return Err(BrowserHostError::Unavailable(
                            "spawnbox browser-host template build failed".to_owned(),
                        ));
                    }
                }
            } else {
                let res = self
                    .http
                    .get(&get_url)
                    .header("authorization", format!("Bearer {}", cfg.api_key))
                    .send()
                    .await
                    .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
                if res.status() == StatusCode::OK {
                    let info: TemplateInfo = res
                        .json()
                        .await
                        .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
                    if info.current_build.is_some() {
                        *self.template_ready.lock().await = Some(name.clone());
                        return Ok(name);
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(cfg.poll_ms)).await;
        }
        Err(BrowserHostError::Unavailable(
            "timed out waiting for spawnbox browser-host template".to_owned(),
        ))
    }

    async fn resolve_sandbox(
        &self,
        cfg: &SpawnboxBrowserHostConfig,
        session_id: &str,
    ) -> Result<Option<String>, BrowserHostError> {
        if let Some(cached) = self.sandboxes.lock().await.get(session_id).cloned() {
            return Ok(Some(cached));
        }

        let list_url = format!("{}/v1/sandboxes", cfg.api_url);
        let res = self
            .http
            .get(&list_url)
            .header("authorization", format!("Bearer {}", cfg.api_key))
            .send()
            .await
            .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
        if !res.status().is_success() {
            return Err(BrowserHostError::Unavailable(format!(
                "spawnbox list sandboxes failed with {}",
                res.status()
            )));
        }
        let listed: SandboxListResponse = res
            .json()
            .await
            .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
        let found = listed
            .sandboxes
            .into_iter()
            .find(|sbx| {
                sbx.state != "deleted"
                    && sbx.state != "failed"
                    && sbx.labels.get(BROWSER_SESSION_LABEL).map(String::as_str) == Some(session_id)
            })
            .map(|sbx| sbx.id);
        if let Some(ref id) = found {
            self.sandboxes
                .lock()
                .await
                .insert(session_id.to_owned(), id.clone());
        }
        Ok(found)
    }

    async fn ensure_sandbox(
        &self,
        cfg: &SpawnboxBrowserHostConfig,
        session_id: &str,
        workspace_id: Option<&str>,
        allowed_sites: Option<&[String]>,
    ) -> Result<String, BrowserHostError> {
        if let Some(existing) = self.resolve_sandbox(cfg, session_id).await? {
            return Ok(existing);
        }

        let template = self.ensure_template(cfg).await?;
        let mut labels = json!({
            BROWSER_KIND_LABEL: BROWSER_KIND_VALUE,
            BROWSER_SESSION_LABEL: session_id,
        });
        if let Some(wid) = workspace_id {
            labels[BROWSER_WORKSPACE_LABEL] = json!(wid);
        }

        let mut spec = json!({
            "template": template,
            "persistent": true,
            "idle_pause_seconds": cfg.idle_pause_s,
            "ports": [BROWSER_HOST_PORT],
            "labels": labels,
            "env": {
                "NODE_ENV": "production",
                "BROWSER_HOST_PORT": BROWSER_HOST_PORT.to_string(),
                "BROWSER_HOST_MAX_SESSIONS": "1",
                "BROWSER_HOST_TOKEN": cfg.token,
                "CHROMIUM_EXECUTABLE_PATH": "/usr/bin/chromium",
                "CHROMIUM_SANDBOX": "false",
                "BROWSER_HOST_ALLOW_PRIVATE_NETWORKS": "false",
            },
            "services": [{
                "name": BROWSER_SERVICE_NAME,
                "command": ["node", "/app/dist/main.js"],
                "port": BROWSER_HOST_PORT,
            }],
        });
        if let Some(wid) = workspace_id {
            spec["tenant"] = json!(workspace_tenant(wid));
        }
        if let Some(sites) = allowed_sites
            && !sites.is_empty()
        {
            spec["egress"] = json!({
                "allow": sites,
            });
        }

        let create_url = format!("{}/v1/sandboxes", cfg.api_url);
        let res = self
            .http
            .post(&create_url)
            .header("authorization", format!("Bearer {}", cfg.api_key))
            .json(&spec)
            .send()
            .await
            .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
        if !res.status().is_success() {
            return Err(BrowserHostError::Unavailable(format!(
                "spawnbox sandbox create failed with {}",
                res.status()
            )));
        }
        let created: SandboxInfo = res
            .json()
            .await
            .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
        let sandbox_id = created.id;

        self.wait_for_port_ready(cfg, &sandbox_id).await?;
        self.sandboxes
            .lock()
            .await
            .insert(session_id.to_owned(), sandbox_id.clone());
        Ok(sandbox_id)
    }

    async fn wait_for_port_ready(
        &self,
        cfg: &SpawnboxBrowserHostConfig,
        sandbox_id: &str,
    ) -> Result<(), BrowserHostError> {
        let ready_url = format!(
            "{}/v1/sandboxes/{}/ready?port={BROWSER_HOST_PORT}",
            cfg.api_url,
            encode_segment(sandbox_id)
        );
        let deadline = tokio::time::Instant::now() + Duration::from_secs(DEFAULT_READY_TIMEOUT_S);
        while tokio::time::Instant::now() < deadline {
            let res = self
                .http
                .get(&ready_url)
                .header("authorization", format!("Bearer {}", cfg.api_key))
                .send()
                .await
                .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
            if res.status() == StatusCode::OK {
                let body: ReadyResponse = res
                    .json()
                    .await
                    .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
                if body.ready {
                    return Ok(());
                }
                if body.state == "failed" || body.state == "deleted" {
                    return Err(BrowserHostError::Unavailable(format!(
                        "browser sandbox entered state {}",
                        body.state
                    )));
                }
            }
            tokio::time::sleep(Duration::from_millis(cfg.poll_ms)).await;
        }
        Err(BrowserHostError::Unavailable(
            "timed out waiting for browser sandbox port".to_owned(),
        ))
    }

    async fn delete_sandbox(
        &self,
        cfg: &SpawnboxBrowserHostConfig,
        sandbox_id: &str,
    ) -> Result<(), BrowserHostError> {
        let url = format!(
            "{}/v1/sandboxes/{}",
            cfg.api_url,
            encode_segment(sandbox_id)
        );
        let res = self
            .http
            .delete(&url)
            .header("authorization", format!("Bearer {}", cfg.api_key))
            .send()
            .await
            .map_err(|err| BrowserHostError::Unavailable(err.to_string()))?;
        if res.status().is_success() || res.status() == StatusCode::NOT_FOUND {
            Ok(())
        } else {
            Err(BrowserHostError::Unavailable(format!(
                "spawnbox sandbox delete failed with {}",
                res.status()
            )))
        }
    }
}

async fn decode_json_response(response: Response) -> Result<Value, BrowserHostError> {
    if response.status().is_success() {
        response
            .json::<Value>()
            .await
            .map_err(|err| BrowserHostError::Unavailable(err.to_string()))
    } else {
        Err(parse_error_response(response).await)
    }
}

async fn parse_error_response(response: Response) -> BrowserHostError {
    let status = response.status();
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        return BrowserHostError::Unavailable("browser host refused credentials".to_owned());
    }
    if let Ok(parsed) = response.json::<RemoteErrorBody>().await {
        if parsed.error == "session-not-found" {
            return BrowserHostError::SessionNotFound;
        }
        return BrowserHostError::Remote {
            status: status.as_u16(),
            code: parsed.error,
            message: parsed.message,
            position: parsed.position,
        };
    }
    if status == StatusCode::NOT_FOUND {
        return BrowserHostError::SessionNotFound;
    }
    BrowserHostError::Unavailable(format!("browser host answered {status}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::{Path, State};
    use axum::http::HeaderMap;
    use axum::routing::{delete, get, post};
    use axum::{Json, Router};

    #[test]
    fn parses_direct_and_spawnbox_configs() {
        let mut direct_env = HashMap::new();
        direct_env.insert(
            "BROWSER_HOST_ENDPOINT".to_owned(),
            "http://127.0.0.1:3010/".to_owned(),
        );
        direct_env.insert("BROWSER_HOST_TOKEN".to_owned(), "tok-123".to_owned());
        let direct = BrowserHostConfig::from_env_map(&direct_env)
            .unwrap()
            .unwrap();
        assert_eq!(
            direct,
            BrowserHostConfig::Direct(DirectBrowserHostConfig {
                endpoint: "http://127.0.0.1:3010".to_owned(),
                token: "tok-123".to_owned(),
            })
        );

        let mut sbx_env = HashMap::new();
        sbx_env.insert("BROWSER_HOST_RUNTIME".to_owned(), "spawnbox".to_owned());
        sbx_env.insert(
            "SPAWNBOX_URL".to_owned(),
            "http://10.42.10.58:8080".to_owned(),
        );
        sbx_env.insert(
            "SPAWNBOX_APP_FORWARD_URL".to_owned(),
            "http://10.42.10.58:8082".to_owned(),
        );
        sbx_env.insert("SPAWNBOX_API_KEY".to_owned(), "sbx-key".to_owned());
        sbx_env.insert(
            "SPAWNBOX_APP_FORWARD_API_KEY".to_owned(),
            "fwd-key".to_owned(),
        );
        sbx_env.insert(
            "BROWSER_HOST_IMAGE".to_owned(),
            "123456.dkr.ecr.us-east-1.amazonaws.com/browser-host@sha256:abc".to_owned(),
        );
        sbx_env.insert("BROWSER_HOST_TOKEN".to_owned(), "bh-tok".to_owned());
        let sbx = BrowserHostConfig::from_env_map(&sbx_env).unwrap().unwrap();
        assert!(matches!(sbx, BrowserHostConfig::Spawnbox(_)));
    }

    #[tokio::test]
    async fn spawnbox_client_creates_forwards_streams_and_deletes_sandbox() {
        #[derive(Clone, Default)]
        struct MockState {
            deleted: Arc<Mutex<Vec<String>>>,
            created_egress: Arc<Mutex<Option<Value>>>,
            forwarded_targets: Arc<Mutex<Vec<String>>>,
        }

        let state = MockState::default();
        let app =
            Router::new()
                .route(
                    "/v1/templates/{name}",
                    get(|| async {
                        Json(json!({
                            "current_build": "bld_1",
                            "latest_build": { "id": "bld_1", "state": "ready" }
                        }))
                    }),
                )
                .route(
                    "/v1/sandboxes",
                    get(|| async { Json(json!({ "sandboxes": [] })) }).post(
                        |State(st): State<MockState>, Json(body): Json<Value>| async move {
                            *st.created_egress.lock().await = body.get("egress").cloned();
                            Json(json!({
                                "id": "sbx_0123456789abcdef",
                                "state": "running",
                                "labels": body["labels"],
                            }))
                        },
                    ),
                )
                .route(
                    "/v1/sandboxes/{id}/ready",
                    get(|| async { Json(json!({ "ready": true, "state": "running" })) }),
                )
                .route(
                    "/v1/sandboxes/{id}",
                    delete(
                        |State(st): State<MockState>, Path(id): Path<String>| async move {
                            st.deleted.lock().await.push(id);
                            StatusCode::NO_CONTENT
                        },
                    ),
                )
                .route(
                    "/v1/sessions",
                    post(
                        |State(st): State<MockState>,
                         headers: HeaderMap,
                         Json(body): Json<Value>| async move {
                            if let Some(target) = headers
                                .get("x-spawnbox-target")
                                .and_then(|v| v.to_str().ok())
                            {
                                st.forwarded_targets.lock().await.push(target.to_owned());
                            }
                            Json(json!({
                                "sessionId": body["sessionId"],
                                "url": "about:blank",
                                "title": "",
                            }))
                        },
                    ),
                )
                .route(
                    "/v1/sessions/{id}/frames",
                    get(|| async {
                        (
                            [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                            ": connected\nevent: state\ndata: {\"ok\":true}\n\n",
                        )
                    }),
                )
                .route(
                    "/v1/sessions/{id}",
                    delete(|| async { StatusCode::NO_CONTENT }),
                )
                .with_state(state.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let base = format!("http://{addr}");
        let client = BrowserHostClient::new(
            BrowserHostConfig::Spawnbox(SpawnboxBrowserHostConfig {
                api_url: base.clone(),
                api_key: "api-key".to_owned(),
                forward_url: base,
                forward_key: "fwd-key".to_owned(),
                image: "example.com/browser-host:latest".to_owned(),
                registry_secrets: Vec::new(),
                token: "bh-secret-token".to_owned(),
                vcpu: 1,
                memory_mib: 1536,
                idle_pause_s: 600,
                poll_ms: 10,
            }),
            Client::new(),
        );

        let opened = client
            .open("sess-1", Some("ws-1"), Some(&["example.com".to_owned()]))
            .await
            .unwrap();
        assert_eq!(opened["sessionId"], "sess-1");
        assert_eq!(
            *state.created_egress.lock().await,
            Some(json!({ "allow": ["example.com"] }))
        );
        assert_eq!(
            *state.forwarded_targets.lock().await,
            vec!["sbx_0123456789abcdef:3010".to_owned()]
        );

        let stream = client.frames_stream("sess-1").await.unwrap();
        let text = stream.text().await.unwrap();
        assert!(text.contains("event: state"));

        client.close("sess-1").await.unwrap();
        assert_eq!(
            *state.deleted.lock().await,
            vec!["sbx_0123456789abcdef".to_owned()]
        );
    }

    #[test]
    fn parses_browser_host_registry_secrets() {
        let base_env = || {
            let mut env = HashMap::new();
            env.insert("BROWSER_HOST_RUNTIME".to_owned(), "spawnbox".to_owned());
            env.insert(
                "SPAWNBOX_URL".to_owned(),
                "http://10.42.10.58:8080".to_owned(),
            );
            env.insert(
                "SPAWNBOX_APP_FORWARD_URL".to_owned(),
                "http://10.42.10.58:8082".to_owned(),
            );
            env.insert("SPAWNBOX_API_KEY".to_owned(), "sbx-key".to_owned());
            env.insert(
                "BROWSER_HOST_IMAGE".to_owned(),
                "123456.dkr.ecr.us-east-1.amazonaws.com/browser-host@sha256:abc".to_owned(),
            );
            env.insert("BROWSER_HOST_TOKEN".to_owned(), "bh-tok".to_owned());
            env
        };

        let extract = |env: &HashMap<String, String>| match BrowserHostConfig::from_env_map(env)
            .unwrap()
            .unwrap()
        {
            BrowserHostConfig::Spawnbox(cfg) => cfg.registry_secrets,
            BrowserHostConfig::Direct(_) => panic!("expected spawnbox config"),
        };

        assert!(extract(&base_env()).is_empty());

        let mut empty_env = base_env();
        empty_env.insert(
            "BROWSER_HOST_REGISTRY_SECRETS".to_owned(),
            " ,  , ".to_owned(),
        );
        assert!(extract(&empty_env).is_empty());

        let mut list_env = base_env();
        list_env.insert(
            "BROWSER_HOST_REGISTRY_SECRETS".to_owned(),
            " ecr-pull ,  ghcr-pull ,, dockerhub ".to_owned(),
        );
        assert_eq!(
            extract(&list_env),
            vec![
                "ecr-pull".to_owned(),
                "ghcr-pull".to_owned(),
                "dockerhub".to_owned(),
            ]
        );
    }

    #[tokio::test]
    async fn ensure_template_sends_registry_secrets_only_when_configured() {
        let captured = Arc::new(Mutex::new(Vec::<Value>::new()));
        let captured_handler = captured.clone();

        let app = Router::new()
            .route(
                "/v1/templates/{name}",
                get(|| async { StatusCode::NOT_FOUND }),
            )
            .route(
                "/v1/templates",
                post(move |Json(body): Json<Value>| {
                    let captured_handler = captured_handler.clone();
                    async move {
                        captured_handler.lock().await.push(body);
                        Json(json!({ "build": { "id": "bld_1" } }))
                    }
                }),
            )
            .route(
                "/v1/builds/{id}",
                get(|| async { Json(json!({ "id": "bld_1", "state": "ready" })) }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let base = format!("http://{addr}");
        let make_cfg = |registry_secrets: Vec<String>| SpawnboxBrowserHostConfig {
            api_url: base.clone(),
            api_key: "api-key".to_owned(),
            forward_url: base.clone(),
            forward_key: "fwd-key".to_owned(),
            image: "example.com/browser-host:latest".to_owned(),
            registry_secrets,
            token: "bh-secret-token".to_owned(),
            vcpu: 1,
            memory_mib: 1536,
            idle_pause_s: 600,
            poll_ms: 10,
        };

        let cfg_with = make_cfg(vec!["ecr-pull".to_owned(), "ghcr-pull".to_owned()]);
        let client_with =
            BrowserHostClient::new(BrowserHostConfig::Spawnbox(cfg_with.clone()), Client::new());
        client_with.ensure_template(&cfg_with).await.unwrap();

        let cfg_without = make_cfg(Vec::new());
        let client_without = BrowserHostClient::new(
            BrowserHostConfig::Spawnbox(cfg_without.clone()),
            Client::new(),
        );
        client_without.ensure_template(&cfg_without).await.unwrap();

        let bodies = captured.lock().await;
        assert_eq!(bodies.len(), 2);
        assert_eq!(
            bodies[0].get("registry_secrets"),
            Some(&json!(["ecr-pull", "ghcr-pull"]))
        );
        assert!(bodies[1].get("registry_secrets").is_none());
    }
}
