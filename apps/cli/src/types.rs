use std::collections::BTreeMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CliMode {
    Local,
    Team,
}

impl CliMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Team => "team",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApiKeyProviderId {
    Anthropic,
    Openai,
    Google,
    Xai,
}

impl ApiKeyProviderId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Anthropic => "anthropic",
            Self::Openai => "openai",
            Self::Google => "google",
            Self::Xai => "xai",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedApiKey {
    pub provider: ApiKeyProviderId,
    pub label: &'static str,
    pub env_var: &'static str,
    pub value: String,
    pub masked: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedCopilot {
    pub available: bool,
    pub account: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalServerKind {
    Ollama,
    LmStudio,
}

impl LocalServerKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ollama => "ollama",
            Self::LmStudio => "lmstudio",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedLocalServer {
    pub kind: LocalServerKind,
    pub label: &'static str,
    pub port: u16,
    pub endpoint_host: String,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveryReport {
    pub api_keys: Vec<DetectedApiKey>,
    pub copilot: DetectedCopilot,
    pub codex_hint: bool,
    pub local_servers: Vec<DetectedLocalServer>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherConfig {
    pub version: u8,
    pub mode: CliMode,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    pub profiles: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_from_source: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_root: Option<String>,
    pub configured_providers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_with: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExecStdio {
    Pipe,
    Inherit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Darwin,
    Linux,
    Win32,
}

impl Platform {
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::Darwin
        } else if cfg!(target_os = "windows") {
            Self::Win32
        } else {
            Self::Linux
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CommandFlags {
    pub no_open: bool,
    pub yes: bool,
    pub port: Option<u16>,
    pub profiles: Vec<String>,
    pub build_from_source: bool,
    pub reconfigure: bool,
    pub confirm: bool,
    pub domain: Option<String>,
    pub service: Option<String>,
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

impl HttpResponse {
    pub fn is_ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait Executor: Send + Sync {
    fn exec<'a>(
        &'a self,
        command: &'a str,
        args: &'a [String],
        stdio: ExecStdio,
    ) -> BoxFuture<'a, ExecResult>;
}

pub trait HttpClient: Send + Sync {
    fn get<'a>(&'a self, url: &'a str, timeout_ms: u64) -> BoxFuture<'a, Option<HttpResponse>>;
    fn post<'a>(
        &'a self,
        url: &'a str,
        json: String,
        timeout_ms: u64,
    ) -> BoxFuture<'a, Option<HttpResponse>>;
}

pub trait Prompter: Send + Sync {
    fn confirm(&self, question: &str, default_yes: bool) -> bool;
    fn input(&self, question: &str, default_value: Option<&str>) -> String;
    fn secret(&self, question: &str) -> String;
}

pub trait PortProber: Send + Sync {
    fn find_available_port(&self, preferred: u16) -> u16;
}

pub trait Output: Send + Sync {
    fn out(&self, line: &str);
    fn err(&self, line: &str);
}

pub struct CliRuntime {
    pub env: BTreeMap<String, String>,
    pub exe: PathBuf,
    pub home_dir: PathBuf,
    pub platform: Platform,
    pub cwd: PathBuf,
    pub is_tty: bool,
    pub exec: Arc<dyn Executor>,
    pub http: Arc<dyn HttpClient>,
    pub prompt: Arc<dyn Prompter>,
    pub ports: Arc<dyn PortProber>,
    pub output: Arc<dyn Output>,
    pub health_timeout_ms: u64,
    pub health_poll_interval_ms: u64,
}
