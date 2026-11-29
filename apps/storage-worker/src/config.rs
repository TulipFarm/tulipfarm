//! Configuration loader for `tulipfarm-storage-worker`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;
use tulipfarm_config::{load_env_with_secret_files, optional_env, require_env};
use tulipfarm_keyring::{Keyring, parse_keyring};
use tulipfarm_workspace_storage::{KeyringSet, SoulStorageConfig};

#[derive(Debug, Clone)]
pub struct ProvisioningConfig {
    pub provisioning_database_url: String,
    pub workspace_database_endpoint: String,
    pub keyrings: KeyringSet,
    pub soul_storage: SoulStorageConfig,
    pub common_migrations_dir: PathBuf,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub registry_database_url: String,
    pub migration_keyring: Keyring,
    pub provisioning: Option<ProvisioningConfig>,
    pub temporal_address: String,
    pub temporal_tls: bool,
    pub temporal_api_key: Option<String>,
    pub temporal_namespace: String,
    pub task_queue: String,
    pub sweep_interval: Duration,
    pub initial_sweep_only: bool,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let env = load_env_with_secret_files().map_err(|e| e.to_string())?;
        Self::from_map(&env)
    }

    pub fn from_map(env: &HashMap<String, String>) -> Result<Self, String> {
        let registry_database_url = require_env(env, "WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL")
            .map_err(|e| e.to_string())?;
        let key_id = require_env(env, "WORKSPACE_MIGRATION_KEY_ID").map_err(|e| e.to_string())?;
        let key_hex = require_env(env, "WORKSPACE_MIGRATION_KEY").map_err(|e| e.to_string())?;
        let previous_keys_json = optional_env(env, "WORKSPACE_MIGRATION_PREVIOUS_KEYS");

        let migration_keyring = parse_keyring(&key_id, &key_hex, previous_keys_json.as_deref())
            .map_err(|e| format!("Invalid workspace migration keyring: {e}"))?;

        let provisioning = parse_provisioning_config(env, &migration_keyring)?;

        let temporal_tls = match optional_env(env, "TEMPORAL_TLS").as_deref() {
            Some("true") => true,
            Some("false") | None => false,
            Some(other) => {
                return Err(format!("TEMPORAL_TLS must be true or false, got '{other}'"));
            }
        };
        let temporal_api_key = optional_env(env, "TEMPORAL_API_KEY");

        let raw_temporal =
            optional_env(env, "TEMPORAL_ADDRESS").unwrap_or_else(|| "127.0.0.1:7233".to_string());
        let temporal_address =
            if raw_temporal.starts_with("http://") || raw_temporal.starts_with("https://") {
                raw_temporal
            } else if temporal_tls {
                format!("https://{raw_temporal}")
            } else {
                format!("http://{raw_temporal}")
            };

        let temporal_namespace =
            optional_env(env, "TEMPORAL_NAMESPACE").unwrap_or_else(|| "default".to_string());

        let task_queue = optional_env(env, "TEMPORAL_STORAGE_TASK_QUEUE")
            .unwrap_or_else(|| "tulipfarm-storage-v1".to_string());

        let sweep_interval_ms: u64 = optional_env(env, "STORAGE_SWEEP_INTERVAL_MS")
            .and_then(|s| s.parse().ok())
            .filter(|&v| v > 0)
            .unwrap_or(60_000);

        let initial_sweep_only = optional_env(env, "STORAGE_INITIAL_SWEEP_ONLY")
            .map(|s| s == "1" || s.eq_ignore_ascii_case("true"))
            .unwrap_or(false);

        Ok(Self {
            registry_database_url,
            migration_keyring,
            provisioning,
            temporal_address,
            temporal_tls,
            temporal_api_key,
            temporal_namespace,
            task_queue,
            sweep_interval: Duration::from_millis(sweep_interval_ms),
            initial_sweep_only,
        })
    }
}

fn parse_provisioning_config(
    env: &HashMap<String, String>,
    migration_keyring: &Keyring,
) -> Result<Option<ProvisioningConfig>, String> {
    let Some(provisioning_database_url) = optional_env(env, "WORKSPACE_PROVISIONING_DATABASE_URL")
    else {
        return Ok(None);
    };

    let workspace_database_endpoint = optional_env(env, "WORKSPACE_DATABASE_ENDPOINT")
        .unwrap_or_else(|| provisioning_database_url.clone());

    let rt_id = require_env(env, "WORKSPACE_RUNTIME_KEY_ID").map_err(|e| e.to_string())?;
    let rt_key = require_env(env, "WORKSPACE_RUNTIME_KEY").map_err(|e| e.to_string())?;
    let rt_prev = optional_env(env, "WORKSPACE_RUNTIME_PREVIOUS_KEYS");
    let runtime_keyring = parse_keyring(&rt_id, &rt_key, rt_prev.as_deref())
        .map_err(|e| format!("Invalid workspace runtime keyring: {e}"))?;

    let conf_id = require_env(env, "WORKSPACE_CONFIRMATION_KEY_ID").map_err(|e| e.to_string())?;
    let conf_key = require_env(env, "WORKSPACE_CONFIRMATION_KEY").map_err(|e| e.to_string())?;
    let conf_prev = optional_env(env, "WORKSPACE_CONFIRMATION_PREVIOUS_KEYS");
    let confirmation_keyring = parse_keyring(&conf_id, &conf_key, conf_prev.as_deref())
        .map_err(|e| format!("Invalid workspace confirmation keyring: {e}"))?;

    let soul_storage = SoulStorageConfig::from_map(env).map_err(|e| e.to_string())?;

    let common_migrations_dir = optional_env(env, "WORKSPACE_COMMON_MIGRATIONS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("packages/workspace-storage/common"));

    Ok(Some(ProvisioningConfig {
        provisioning_database_url,
        workspace_database_endpoint,
        keyrings: KeyringSet {
            runtime: runtime_keyring,
            migration: migration_keyring.clone(),
            confirmation: confirmation_keyring,
        },
        soul_storage,
        common_migrations_dir,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tulipfarm_workspace_storage::SoulCredentials;

    const TEST_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn parses_defaults_and_normalizes_temporal_address() {
        let mut env = HashMap::new();
        env.insert(
            "WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL".to_string(),
            "postgres://u:p@127.0.0.1:5432/tulipfarm".to_string(),
        );
        env.insert("WORKSPACE_MIGRATION_KEY_ID".to_string(), "v1".to_string());
        env.insert("WORKSPACE_MIGRATION_KEY".to_string(), TEST_KEY.to_string());
        env.insert(
            "TEMPORAL_ADDRESS".to_string(),
            "temporal.internal:7233".to_string(),
        );

        let cfg = Config::from_map(&env).expect("config parses");
        assert_eq!(cfg.temporal_address, "http://temporal.internal:7233");
        assert!(!cfg.temporal_tls);
        assert!(cfg.temporal_api_key.is_none());
        assert_eq!(cfg.temporal_namespace, "default");
        assert_eq!(cfg.task_queue, "tulipfarm-storage-v1");
        assert_eq!(cfg.sweep_interval, Duration::from_secs(60));
        assert!(!cfg.initial_sweep_only);
    }

    #[test]
    fn parses_temporal_tls_and_s3_soul_bucket_without_static_keys() {
        let mut env = HashMap::new();
        env.insert(
            "WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL".to_string(),
            "postgres://u:p@rds.internal:5432/tulipfarm?sslmode=require".to_string(),
        );
        env.insert("WORKSPACE_MIGRATION_KEY_ID".to_string(), "v1".to_string());
        env.insert("WORKSPACE_MIGRATION_KEY".to_string(), TEST_KEY.to_string());
        env.insert(
            "WORKSPACE_PROVISIONING_DATABASE_URL".to_string(),
            "postgres://prov:p@rds.internal:5432/tulipfarm?sslmode=require".to_string(),
        );
        env.insert("WORKSPACE_RUNTIME_KEY_ID".to_string(), "v1".to_string());
        env.insert("WORKSPACE_RUNTIME_KEY".to_string(), TEST_KEY.to_string());
        env.insert(
            "WORKSPACE_CONFIRMATION_KEY_ID".to_string(),
            "v1".to_string(),
        );
        env.insert(
            "WORKSPACE_CONFIRMATION_KEY".to_string(),
            TEST_KEY.to_string(),
        );
        env.insert(
            "TULIPFARM_OBJECT_STORAGE_SOUL_BUCKET".to_string(),
            "tulipfarm-soul-prod".to_string(),
        );
        env.insert("AWS_REGION".to_string(), "us-east-1".to_string());
        env.insert(
            "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI".to_string(),
            "/v2/credentials/task-role".to_string(),
        );
        env.insert(
            "TEMPORAL_ADDRESS".to_string(),
            "us-east-1.aws.api.temporal.io:7233".to_string(),
        );
        env.insert("TEMPORAL_TLS".to_string(), "true".to_string());
        env.insert("TEMPORAL_API_KEY".to_string(), "secret-api-key".to_string());

        let cfg = Config::from_map(&env).expect("config parses");
        assert_eq!(
            cfg.temporal_address,
            "https://us-east-1.aws.api.temporal.io:7233"
        );
        assert!(cfg.temporal_tls);
        assert_eq!(cfg.temporal_api_key.as_deref(), Some("secret-api-key"));
        let prov = cfg.provisioning.expect("provisioning enabled");
        assert_eq!(prov.soul_storage.bucket, "tulipfarm-soul-prod");
        assert_eq!(
            prov.soul_storage.endpoint,
            "https://s3.us-east-1.amazonaws.com"
        );
        assert!(!prov.soul_storage.force_path_style);
        assert!(matches!(
            prov.soul_storage.credentials,
            SoulCredentials::EcsContainer { .. }
        ));
    }

    #[test]
    fn rejects_missing_migration_key() {
        let mut env = HashMap::new();
        env.insert(
            "WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL".to_string(),
            "postgres://u:p@127.0.0.1:5432/tulipfarm".to_string(),
        );
        assert!(Config::from_map(&env).is_err());
    }
}
