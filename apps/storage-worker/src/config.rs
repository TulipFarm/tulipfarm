//! Configuration loader for `tulipfarm-storage-worker`.

use std::collections::HashMap;
use std::time::Duration;
use tulipfarm_config::{load_env_with_secret_files, optional_env, require_env};
use tulipfarm_keyring::{Keyring, parse_keyring};

#[derive(Debug, Clone)]
pub struct Config {
    pub registry_database_url: String,
    pub migration_keyring: Keyring,
    pub temporal_address: String,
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

        let raw_temporal =
            optional_env(env, "TEMPORAL_ADDRESS").unwrap_or_else(|| "127.0.0.1:7233".to_string());
        let temporal_address =
            if raw_temporal.starts_with("http://") || raw_temporal.starts_with("https://") {
                raw_temporal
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
            temporal_address,
            temporal_namespace,
            task_queue,
            sweep_interval: Duration::from_millis(sweep_interval_ms),
            initial_sweep_only,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(cfg.temporal_namespace, "default");
        assert_eq!(cfg.task_queue, "tulipfarm-storage-v1");
        assert_eq!(cfg.sweep_interval, Duration::from_secs(60));
        assert!(!cfg.initial_sweep_only);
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
