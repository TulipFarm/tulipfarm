//! Configuration loader for `tulipfarm-worker`.
//!
//! Mirrors every environment variable read by `apps/worker/src/worker.ts` and
//! enforces the same security boundary (ordinary workers must never receive
//! storage-maintenance credentials).

use std::collections::HashMap;
use std::time::Duration;
use thiserror::Error;
use tulipfarm_config::{load_env_with_secret_files, optional_env, require_env};
use tulipfarm_keyring::{Keyring, parse_keyring};
use tulipfarm_object_storage::ObjectStorageConfig;
use tulipfarm_workspace_storage::{SoulStorageConfig, WorkspaceRuntimeConfig};
use url::Url;

/// Storage maintenance credentials that must never be exposed to ordinary workers.
pub const FORBIDDEN_STORAGE_MAINTENANCE_VARS: &[&str] = &[
    "WORKSPACE_PROVISIONING_DATABASE_URL",
    "WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL",
    "WORKSPACE_MIGRATION_KEY",
    "WORKSPACE_CONFIRMATION_KEY",
    "WORKSPACE_CONFIRMATION_REGISTRY_DATABASE_URL",
    "WORKSPACE_MIGRATION_PREVIOUS_KEYS",
    "WORKSPACE_CONFIRMATION_PREVIOUS_KEYS",
];

#[derive(Debug, Error)]
pub enum WorkerConfigError {
    #[error("failed to load environment: {0}")]
    EnvLoad(String),
    #[error("Ordinary workers must not receive storage maintenance credentials ({0})")]
    ForbiddenMaintenanceCredential(&'static str),
    #[error("invalid value for {name}: {message}")]
    InvalidValue { name: &'static str, message: String },
    #[error("missing required environment variable {0}")]
    MissingEnv(String),
}

/// Process role matching `apps/worker/src/worker-role.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerRole {
    All,
    Core,
    Knowledge,
}

impl WorkerRole {
    pub fn parse(raw: Option<&str>) -> Result<Self, WorkerConfigError> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("all") => Ok(Self::All),
            Some("core") => Ok(Self::Core),
            Some("knowledge") => Ok(Self::Knowledge),
            Some(_) => Err(WorkerConfigError::InvalidValue {
                name: "TULIPFARM_WORKER_ROLE",
                message: "must be all, core or knowledge".to_string(),
            }),
        }
    }

    pub fn telemetry_service(self) -> &'static str {
        match self {
            Self::Knowledge => "tulipfarm-knowledge-worker",
            Self::All | Self::Core => "tulipfarm-worker",
        }
    }

    pub fn runs_core(self) -> bool {
        matches!(self, Self::All | Self::Core)
    }

    pub fn runs_knowledge(self) -> bool {
        matches!(self, Self::All | Self::Knowledge)
    }
}

#[derive(Debug, Clone)]
pub struct IsolatedStorageConfig {
    pub authoring_database_url: String,
    pub runtime_keyring: Keyring,
    pub runtime_config: WorkspaceRuntimeConfig,
}

#[derive(Debug, Clone)]
pub enum EmailTransportConfig {
    Acs {
        connection_string: String,
        sender_address: String,
    },
    Smtp {
        host: String,
        port: u16,
        secure: bool,
        require_tls: bool,
        user: Option<String>,
        password: Option<String>,
        sender_address: String,
    },
    Resend {
        api_key: String,
        sender_address: String,
        api_base_url: String,
    },
}

#[derive(Debug, Clone)]
pub struct EmailDeliveryConfig {
    pub database_url: String,
    pub keyring: Keyring,
    pub transport: EmailTransportConfig,
}

#[derive(Debug, Clone)]
pub struct KeepConfig {
    pub endpoint: Url,
    pub token: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SlackFlags {
    pub link_prompts_enabled: bool,
    pub direct_messages_enabled: bool,
    pub channel_agents_enabled: bool,
    pub public_delivery_enabled: bool,
}

#[derive(Debug, Clone, Default)]
pub struct WorkspaceMcpFlags {
    pub admission_enabled: bool,
    pub dispatch_enabled: bool,
}

#[derive(Debug, Clone)]
pub struct WorkerConfig {
    pub role: WorkerRole,
    pub node_env: String,
    pub temporal_address: String,
    pub temporal_tls: bool,
    pub temporal_api_key: Option<String>,
    pub temporal_namespace: String,
    pub base_task_queue: String,
    /// Optional isolated queue override for staged Rust rollout (e.g. `tulipfarm-rust-v1`).
    /// When set, Wave 1 workflows/activities register on this queue instead of `base_task_queue`,
    /// preventing Rust from polling TS-only workflows during staged migration.
    pub rust_task_queue_override: Option<String>,
    pub isolated_storage: Option<IsolatedStorageConfig>,
    pub email_delivery: Option<EmailDeliveryConfig>,
    pub keep: Option<KeepConfig>,
    pub browser_host: Option<tulipfarm_browser::BrowserHostConfig>,
    pub files_storage: Option<ObjectStorageConfig>,
    pub soul_storage: Option<SoulStorageConfig>,
    pub web_origin: Option<String>,
    pub support_email: Option<String>,
    pub slack_flags: SlackFlags,
    pub mcp_flags: WorkspaceMcpFlags,
    pub sweep_interval: Duration,
    pub enable_background_sweeps: bool,
    pub shutdown_grace: Duration,
}

impl WorkerConfig {
    pub fn from_env() -> Result<Self, WorkerConfigError> {
        let env =
            load_env_with_secret_files().map_err(|e| WorkerConfigError::EnvLoad(e.to_string()))?;
        Self::from_map(&env)
    }

    pub fn from_map(env: &HashMap<String, String>) -> Result<Self, WorkerConfigError> {
        for &forbidden in FORBIDDEN_STORAGE_MAINTENANCE_VARS {
            if optional_env(env, forbidden).is_some() {
                return Err(WorkerConfigError::ForbiddenMaintenanceCredential(forbidden));
            }
        }

        let role = WorkerRole::parse(optional_env(env, "TULIPFARM_WORKER_ROLE").as_deref())?;
        let node_env = optional_env(env, "NODE_ENV").unwrap_or_default();
        let production = node_env == "production";

        let temporal_tls = parse_optional_bool(env, "TEMPORAL_TLS", false)?;
        let temporal_api_key = optional_env(env, "TEMPORAL_API_KEY");
        let raw_temporal =
            optional_env(env, "TEMPORAL_ADDRESS").unwrap_or_else(|| "127.0.0.1:7233".to_string());
        let temporal_address = normalize_temporal_address(&raw_temporal, temporal_tls);
        let temporal_namespace =
            optional_env(env, "TEMPORAL_NAMESPACE").unwrap_or_else(|| "default".to_string());
        let base_task_queue =
            optional_env(env, "TEMPORAL_TASK_QUEUE").unwrap_or_else(|| "tulipfarm".to_string());
        let rust_task_queue_override = optional_env(env, "TEMPORAL_RUST_TASK_QUEUE");

        let isolated_storage = parse_isolated_storage(env)?;
        if role == WorkerRole::Knowledge && isolated_storage.is_none() {
            return Err(WorkerConfigError::InvalidValue {
                name: "WORKSPACE_AUTHORING_DATABASE_URL",
                message: "The knowledge worker requires isolated workspace storage".to_string(),
            });
        }

        let slack_flags = parse_slack_flags(env)?;
        if (slack_flags.link_prompts_enabled || slack_flags.direct_messages_enabled)
            && isolated_storage.is_none()
        {
            return Err(WorkerConfigError::InvalidValue {
                name: "SLACK_LINK_PROMPTS_ENABLED",
                message: "Slack requires isolated workspace storage".to_string(),
            });
        }

        let email_delivery = if role.runs_core() {
            parse_email_delivery(env, production)?
        } else {
            None
        };

        let keep = parse_keep_config(env)?;
        let browser_host =
            tulipfarm_browser::BrowserHostConfig::from_env_map(env).map_err(|e| {
                WorkerConfigError::InvalidValue {
                    name: "BROWSER_HOST_RUNTIME",
                    message: e.to_string(),
                }
            })?;
        let files_storage =
            ObjectStorageConfig::from_lookup(|k| env.get(k).cloned()).map_err(|e| {
                WorkerConfigError::InvalidValue {
                    name: "TULIPFARM_OBJECT_STORAGE_FILES_BUCKET",
                    message: e.to_string(),
                }
            })?;

        let web_origin = optional_env(env, "WEB_ORIGIN");
        if let Some(origin) = &web_origin
            && Url::parse(origin).is_err()
        {
            return Err(WorkerConfigError::InvalidValue {
                name: "WEB_ORIGIN",
                message: "must be a valid URL".to_string(),
            });
        }

        let support_email = optional_env(env, "SUPPORT_EMAIL");
        let mcp_flags = WorkspaceMcpFlags {
            admission_enabled: parse_optional_bool(env, "WORKSPACE_MCP_ADMISSION_ENABLED", false)?,
            dispatch_enabled: parse_optional_bool(env, "WORKSPACE_MCP_DISPATCH_ENABLED", false)?,
        };

        let sweep_interval_ms = optional_env(env, "WORKER_SWEEP_INTERVAL_MS")
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(60_000);
        let enable_background_sweeps =
            parse_optional_bool(env, "WORKER_ENABLE_BACKGROUND_SWEEPS", true)?;
        let default_grace = if role == WorkerRole::Knowledge { 40 } else { 5 };
        let shutdown_grace_secs = optional_env(env, "WORKER_SHUTDOWN_GRACE_SECS")
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(default_grace);

        Ok(Self {
            role,
            node_env,
            temporal_address,
            temporal_tls,
            temporal_api_key,
            temporal_namespace,
            base_task_queue,
            rust_task_queue_override,
            isolated_storage,
            email_delivery,
            keep,
            browser_host,
            files_storage,
            soul_storage: SoulStorageConfig::from_map(env).ok(),
            web_origin,
            support_email,
            slack_flags,
            mcp_flags,
            sweep_interval: Duration::from_millis(sweep_interval_ms),
            enable_background_sweeps,
            shutdown_grace: Duration::from_secs(shutdown_grace_secs),
        })
    }

    pub fn core_task_queue(&self) -> String {
        self.rust_task_queue_override
            .clone()
            .unwrap_or_else(|| self.base_task_queue.clone())
    }

    pub fn knowledge_task_queue(&self) -> String {
        if let Some(override_q) = &self.rust_task_queue_override {
            format!("{override_q}-knowledge")
        } else {
            format!("{}-knowledge", self.base_task_queue)
        }
    }

    pub fn recommendations_task_queue(&self) -> String {
        if let Some(override_q) = &self.rust_task_queue_override {
            format!("{override_q}-recommendations")
        } else {
            format!("{}-recommendations", self.base_task_queue)
        }
    }

    pub fn keep_live(&self) -> bool {
        self.keep.is_some()
    }
}

fn normalize_temporal_address(raw: &str, tls: bool) -> String {
    if raw.starts_with("http://") || raw.starts_with("https://") {
        raw.to_string()
    } else if tls {
        format!("https://{raw}")
    } else {
        format!("http://{raw}")
    }
}

fn parse_optional_bool(
    env: &HashMap<String, String>,
    name: &'static str,
    default: bool,
) -> Result<bool, WorkerConfigError> {
    match optional_env(env, name).as_deref() {
        None => Ok(default),
        Some("true") => Ok(true),
        Some("false") => Ok(false),
        Some(other) => Err(WorkerConfigError::InvalidValue {
            name,
            message: format!("must be true or false, got '{other}'"),
        }),
    }
}

fn parse_isolated_storage(
    env: &HashMap<String, String>,
) -> Result<Option<IsolatedStorageConfig>, WorkerConfigError> {
    let Some(authoring_database_url) = optional_env(env, "WORKSPACE_AUTHORING_DATABASE_URL") else {
        return Ok(None);
    };
    let key_id = require_env(env, "WORKSPACE_RUNTIME_KEY_ID")
        .map_err(|_| WorkerConfigError::MissingEnv("WORKSPACE_RUNTIME_KEY_ID".to_string()))?;
    let key_hex = require_env(env, "WORKSPACE_RUNTIME_KEY")
        .map_err(|_| WorkerConfigError::MissingEnv("WORKSPACE_RUNTIME_KEY".to_string()))?;
    let prev = optional_env(env, "WORKSPACE_RUNTIME_PREVIOUS_KEYS");
    let runtime_keyring = parse_keyring(&key_id, &key_hex, prev.as_deref()).map_err(|e| {
        WorkerConfigError::InvalidValue {
            name: "WORKSPACE_RUNTIME_KEY",
            message: e.to_string(),
        }
    })?;
    let runtime_config = WorkspaceRuntimeConfig::from_env_map(env);
    Ok(Some(IsolatedStorageConfig {
        authoring_database_url,
        runtime_keyring,
        runtime_config,
    }))
}

fn parse_slack_flags(env: &HashMap<String, String>) -> Result<SlackFlags, WorkerConfigError> {
    let link_prompts_enabled = parse_optional_bool(env, "SLACK_LINK_PROMPTS_ENABLED", false)?;
    let direct_messages_enabled = parse_optional_bool(env, "SLACK_DIRECT_MESSAGES_ENABLED", false)?;
    let channel_agents_enabled = parse_optional_bool(env, "SLACK_CHANNEL_AGENTS_ENABLED", false)?;
    let public_delivery_enabled = parse_optional_bool(env, "SLACK_PUBLIC_DELIVERY_ENABLED", false)?;

    if direct_messages_enabled && !link_prompts_enabled {
        return Err(WorkerConfigError::InvalidValue {
            name: "SLACK_DIRECT_MESSAGES_ENABLED",
            message: "requires SLACK_LINK_PROMPTS_ENABLED=true".to_string(),
        });
    }
    if channel_agents_enabled && !link_prompts_enabled {
        return Err(WorkerConfigError::InvalidValue {
            name: "SLACK_CHANNEL_AGENTS_ENABLED",
            message: "requires SLACK_LINK_PROMPTS_ENABLED=true".to_string(),
        });
    }
    if public_delivery_enabled && !channel_agents_enabled {
        return Err(WorkerConfigError::InvalidValue {
            name: "SLACK_PUBLIC_DELIVERY_ENABLED",
            message: "requires SLACK_CHANNEL_AGENTS_ENABLED=true".to_string(),
        });
    }

    Ok(SlackFlags {
        link_prompts_enabled,
        direct_messages_enabled,
        channel_agents_enabled,
        public_delivery_enabled,
    })
}

fn parse_email_delivery(
    env: &HashMap<String, String>,
    production: bool,
) -> Result<Option<EmailDeliveryConfig>, WorkerConfigError> {
    let provider_hint = optional_env(env, "EMAIL_PROVIDER");
    let acs_conn = optional_env(env, "ACS_CONNECTION_STRING");
    let smtp_host = optional_env(env, "SMTP_HOST");
    let resend_api_key = optional_env(env, "RESEND_API_KEY");

    if provider_hint.is_none()
        && acs_conn.is_none()
        && smtp_host.is_none()
        && resend_api_key.is_none()
    {
        return Ok(None);
    }

    let selected = provider_hint
        .as_deref()
        .or(if acs_conn.is_some() {
            Some("acs")
        } else if resend_api_key.is_some() {
            Some("resend")
        } else {
            Some("smtp")
        })
        .unwrap_or("smtp");

    let transport = match selected {
        "acs" => {
            let connection_string = acs_conn.ok_or_else(|| WorkerConfigError::InvalidValue {
                name: "ACS_CONNECTION_STRING",
                message: "ACS_CONNECTION_STRING and ACS_SENDER_ADDRESS must be set".to_string(),
            })?;
            let sender_address = optional_env(env, "ACS_SENDER_ADDRESS").ok_or_else(|| {
                WorkerConfigError::InvalidValue {
                    name: "ACS_SENDER_ADDRESS",
                    message: "ACS_CONNECTION_STRING and ACS_SENDER_ADDRESS must be set".to_string(),
                }
            })?;
            EmailTransportConfig::Acs {
                connection_string,
                sender_address,
            }
        }
        "smtp" => {
            let host = smtp_host.ok_or_else(|| WorkerConfigError::InvalidValue {
                name: "SMTP_HOST",
                message: "SMTP_HOST and SMTP_FROM_ADDRESS must be set".to_string(),
            })?;
            let sender_address = optional_env(env, "SMTP_FROM_ADDRESS").ok_or_else(|| {
                WorkerConfigError::InvalidValue {
                    name: "SMTP_FROM_ADDRESS",
                    message: "SMTP_HOST and SMTP_FROM_ADDRESS must be set".to_string(),
                }
            })?;
            let raw_port = optional_env(env, "SMTP_PORT");
            let secure =
                parse_optional_bool(env, "SMTP_SECURE", raw_port.as_deref() == Some("465"))?;
            let port: u16 = match raw_port {
                Some(p) => p.parse::<u16>().ok().filter(|&n| n > 0).ok_or_else(|| {
                    WorkerConfigError::InvalidValue {
                        name: "SMTP_PORT",
                        message: "must be a valid TCP port (1-65535)".to_string(),
                    }
                })?,
                None => {
                    if secure {
                        465
                    } else {
                        587
                    }
                }
            };
            let require_tls = parse_optional_bool(env, "SMTP_REQUIRE_TLS", true)?;
            let user = optional_env(env, "SMTP_USER");
            let password = optional_env(env, "SMTP_PASSWORD");
            if user.is_some() != password.is_some() {
                return Err(WorkerConfigError::InvalidValue {
                    name: "SMTP_USER",
                    message: "SMTP_USER and SMTP_PASSWORD must be set together".to_string(),
                });
            }
            EmailTransportConfig::Smtp {
                host,
                port,
                secure,
                require_tls,
                user,
                password,
                sender_address,
            }
        }
        "resend" => {
            let api_key = resend_api_key.ok_or_else(|| WorkerConfigError::InvalidValue {
                name: "RESEND_API_KEY",
                message: "RESEND_API_KEY and RESEND_FROM_ADDRESS must be set".to_string(),
            })?;
            let sender_address = optional_env(env, "RESEND_FROM_ADDRESS")
                .or_else(|| optional_env(env, "SMTP_FROM_ADDRESS"))
                .ok_or_else(|| WorkerConfigError::InvalidValue {
                    name: "RESEND_FROM_ADDRESS",
                    message: "RESEND_API_KEY and RESEND_FROM_ADDRESS must be set".to_string(),
                })?;
            let api_base_url = optional_env(env, "RESEND_API_BASE_URL")
                .unwrap_or_else(|| "https://api.resend.com".to_string());
            EmailTransportConfig::Resend {
                api_key,
                sender_address,
                api_base_url,
            }
        }
        other => {
            return Err(WorkerConfigError::InvalidValue {
                name: "EMAIL_PROVIDER",
                message: format!("must be acs, smtp or resend, got '{other}'"),
            });
        }
    };

    let Some(database_url) = optional_env(env, "EMAIL_DELIVERY_DATABASE_URL") else {
        if production {
            return Err(WorkerConfigError::MissingEnv(
                "EMAIL_DELIVERY_DATABASE_URL".to_string(),
            ));
        }
        return Ok(None);
    };

    let key_id = require_env(env, "EMAIL_DELIVERY_KEY_ID")
        .map_err(|_| WorkerConfigError::MissingEnv("EMAIL_DELIVERY_KEY_ID".to_string()))?;
    let key_hex = require_env(env, "EMAIL_DELIVERY_KEY")
        .map_err(|_| WorkerConfigError::MissingEnv("EMAIL_DELIVERY_KEY".to_string()))?;
    let prev = optional_env(env, "EMAIL_DELIVERY_PREVIOUS_KEYS");
    let keyring = parse_keyring(&key_id, &key_hex, prev.as_deref()).map_err(|e| {
        WorkerConfigError::InvalidValue {
            name: "EMAIL_DELIVERY_KEY",
            message: e.to_string(),
        }
    })?;

    Ok(Some(EmailDeliveryConfig {
        database_url,
        keyring,
        transport,
    }))
}

fn parse_keep_config(
    env: &HashMap<String, String>,
) -> Result<Option<KeepConfig>, WorkerConfigError> {
    let Some(raw) = optional_env(env, "KEEP_ENDPOINT") else {
        return Ok(None);
    };
    let endpoint = Url::parse(&raw).map_err(|_| WorkerConfigError::InvalidValue {
        name: "KEEP_ENDPOINT",
        message: "must be an HTTP(S) origin without credentials or a path".to_string(),
    })?;
    if !matches!(endpoint.scheme(), "http" | "https")
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
        || endpoint.path() != "/"
    {
        return Err(WorkerConfigError::InvalidValue {
            name: "KEEP_ENDPOINT",
            message: "must be an HTTP(S) origin without credentials or a path".to_string(),
        });
    }
    Ok(Some(KeepConfig {
        endpoint,
        token: optional_env(env, "KEEP_TOKEN"),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn parses_minimal_defaults_and_production_queues() {
        let env = HashMap::new();
        let cfg = WorkerConfig::from_map(&env).expect("minimal config parses");
        assert_eq!(cfg.role, WorkerRole::All);
        assert_eq!(cfg.temporal_address, "http://127.0.0.1:7233");
        assert_eq!(cfg.temporal_namespace, "default");
        assert_eq!(cfg.base_task_queue, "tulipfarm");
        assert_eq!(cfg.core_task_queue(), "tulipfarm");
        assert_eq!(cfg.knowledge_task_queue(), "tulipfarm-knowledge");
        assert_eq!(
            cfg.recommendations_task_queue(),
            "tulipfarm-recommendations"
        );
        assert!(!cfg.keep_live());
        assert!(cfg.enable_background_sweeps);
        assert_eq!(cfg.shutdown_grace, Duration::from_secs(5));

        let mut sweeps_off_env = HashMap::new();
        sweeps_off_env.insert(
            "WORKER_ENABLE_BACKGROUND_SWEEPS".to_string(),
            "false".to_string(),
        );
        let sweeps_off = WorkerConfig::from_map(&sweeps_off_env).expect("sweeps override parses");
        assert!(!sweeps_off.enable_background_sweeps);

        let mut override_env = HashMap::new();
        override_env.insert(
            "TEMPORAL_RUST_TASK_QUEUE".to_string(),
            "tulipfarm-canary".to_string(),
        );
        let canary = WorkerConfig::from_map(&override_env).expect("override config parses");
        assert_eq!(canary.core_task_queue(), "tulipfarm-canary");
        assert_eq!(canary.knowledge_task_queue(), "tulipfarm-canary-knowledge");
        assert_eq!(
            canary.recommendations_task_queue(),
            "tulipfarm-canary-recommendations"
        );
    }

    #[test]
    fn rejects_storage_maintenance_credentials() {
        for &var in FORBIDDEN_STORAGE_MAINTENANCE_VARS {
            let mut env = HashMap::new();
            env.insert(var.to_string(), "secret".to_string());
            let err = WorkerConfig::from_map(&env).expect_err("must reject maintenance cred");
            assert!(
                matches!(err, WorkerConfigError::ForbiddenMaintenanceCredential(v) if v == var),
                "unexpected error for {var}: {err}"
            );
        }
    }

    #[test]
    fn knowledge_role_requires_isolated_storage_and_uses_40s_grace() {
        let mut env = HashMap::new();
        env.insert("TULIPFARM_WORKER_ROLE".to_string(), "knowledge".to_string());
        assert!(WorkerConfig::from_map(&env).is_err());

        env.insert(
            "WORKSPACE_AUTHORING_DATABASE_URL".to_string(),
            "postgres://u:p@127.0.0.1:5432/tulipfarm".to_string(),
        );
        env.insert("WORKSPACE_RUNTIME_KEY_ID".to_string(), "v1".to_string());
        env.insert("WORKSPACE_RUNTIME_KEY".to_string(), TEST_KEY.to_string());

        let cfg = WorkerConfig::from_map(&env).expect("knowledge config parses");
        assert_eq!(cfg.role, WorkerRole::Knowledge);
        assert_eq!(cfg.role.telemetry_service(), "tulipfarm-knowledge-worker");
        assert_eq!(cfg.shutdown_grace, Duration::from_secs(40));
        assert!(cfg.isolated_storage.is_some());
    }

    #[test]
    fn validates_keep_origin_and_slack_flag_hierarchy() {
        let mut env = HashMap::new();
        env.insert(
            "KEEP_ENDPOINT".to_string(),
            "https://keep.internal/path".to_string(),
        );
        assert!(WorkerConfig::from_map(&env).is_err());

        env.insert(
            "KEEP_ENDPOINT".to_string(),
            "https://keep.internal".to_string(),
        );
        env.insert(
            "SLACK_DIRECT_MESSAGES_ENABLED".to_string(),
            "true".to_string(),
        );
        assert!(WorkerConfig::from_map(&env).is_err());
    }

    #[test]
    fn parses_email_delivery_and_temporal_tls() {
        let mut env = HashMap::new();
        env.insert(
            "TEMPORAL_ADDRESS".to_string(),
            "temporal.prod:7233".to_string(),
        );
        env.insert("TEMPORAL_TLS".to_string(), "true".to_string());
        env.insert("TEMPORAL_API_KEY".to_string(), "tok".to_string());
        env.insert(
            "TEMPORAL_RUST_TASK_QUEUE".to_string(),
            "tf-canary".to_string(),
        );
        env.insert("EMAIL_PROVIDER".to_string(), "smtp".to_string());
        env.insert("SMTP_HOST".to_string(), "smtp.example.com".to_string());
        env.insert(
            "SMTP_FROM_ADDRESS".to_string(),
            "no-reply@tulipfarm.ai".to_string(),
        );
        env.insert(
            "EMAIL_DELIVERY_DATABASE_URL".to_string(),
            "postgres://mail:p@127.0.0.1:5432/tulipfarm".to_string(),
        );
        env.insert("EMAIL_DELIVERY_KEY_ID".to_string(), "e1".to_string());
        env.insert("EMAIL_DELIVERY_KEY".to_string(), TEST_KEY.to_string());

        let cfg = WorkerConfig::from_map(&env).expect("full config parses");
        assert_eq!(cfg.temporal_address, "https://temporal.prod:7233");
        assert_eq!(cfg.core_task_queue(), "tf-canary");
        assert_eq!(cfg.knowledge_task_queue(), "tf-canary-knowledge");
        let email = cfg.email_delivery.expect("email delivery configured");
        assert!(matches!(
            email.transport,
            EmailTransportConfig::Smtp {
                port: 587,
                secure: false,
                require_tls: true,
                ..
            }
        ));
    }
}
