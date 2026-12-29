use std::collections::HashMap;
use std::path::Path;

use anyhow::{Context, Result, bail};
use temporalio_client::{ConnectionOptions, TlsOptions, Url};
use tulipfarm_keyring::{Keyring, parse_keyring};
use tulipfarm_workspace_storage::{DisposableEmails, WorkspaceMaintenanceConfig};

pub const SECRET_FILE_VARS: &[&str] = &[
    "DATABASE_URL",
    "DATABASE_ADMIN_URL",
    "WORKSPACE_PROVISIONING_DATABASE_URL",
    "WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL",
    "WORKSPACE_AUTHORING_DATABASE_URL",
    "WORKSPACE_RUNTIME_KEY",
    "WORKSPACE_RUNTIME_PREVIOUS_KEYS",
    "WORKSPACE_MIGRATION_KEY",
    "WORKSPACE_MIGRATION_PREVIOUS_KEYS",
    "WORKSPACE_CONFIRMATION_KEY",
    "WORKSPACE_CONFIRMATION_PREVIOUS_KEYS",
    "EMAIL_DELIVERY_KEY",
    "EMAIL_DELIVERY_PREVIOUS_KEYS",
    "INTEGRATION_CREDENTIAL_KEY",
    "INTEGRATION_CREDENTIAL_PREVIOUS_KEYS",
    "TEMPORAL_API_KEY",
    "TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID",
    "TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY",
    "TULIPFARM_SOUL_WRITE_ACCESS_KEY_ID",
    "TULIPFARM_SOUL_WRITE_SECRET_ACCESS_KEY",
    "TULIPFARM_SOUL_READ_ACCESS_KEY_ID",
    "TULIPFARM_SOUL_READ_SECRET_ACCESS_KEY",
    "R2_SECRET_ACCESS_KEY",
    "R2_SOUL_READ_SECRET_ACCESS_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "XAI_API_KEY",
    "GEMINI_API_KEY",
    "GITHUB_COPILOT_TOKEN",
    "TYPESAFE_API_KEY",
    "AZURE_FOUNDRY_API_KEY",
    "GITHUB_OAUTH_CLIENT_SECRET",
    "GOOGLE_WORKSPACE_CLIENT_SECRET",
    "CLOUD_TELEMETRY_OTLP_AUTHORIZATION",
    "CLOUD_TELEMETRY_OTLP_HEADERS",
    "OTEL_EXPORTER_OTLP_HEADERS",
];

pub const MIGRATION_REGISTRY_POOL_MAX: usize = 2;

#[derive(Clone)]
pub struct StorageWorkerConfig {
    pub maintenance: WorkspaceMaintenanceConfig,
    pub migration_registry_database_url: String,
    pub migration_keyring: Keyring,
    pub temporal_address: String,
    pub temporal_tls: Option<bool>,
    pub temporal_api_key: Option<String>,
    pub temporal_namespace: String,
    pub temporal_task_queue: String,
    pub table_cleanup_batch_rows: usize,
    pub table_execution_batch_rows: usize,
    pub table_execution_cutover_rows: usize,
    pub disposable_emails: DisposableEmails,
}

fn parse_env_file_into(path: &Path, env: &mut HashMap<String, String>) -> Result<()> {
    let contents = std::fs::read_to_string(path)
        .with_context(|| format!("failed to read env file {}", path.display()))?;
    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").map(str::trim).unwrap_or(line);
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() || env.contains_key(key) {
            continue;
        }
        let mut value = value.trim();
        if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value = &value[1..value.len() - 1];
        }
        env.insert(key.to_owned(), value.to_owned());
    }
    Ok(())
}

fn load_cli_env_files(
    args: impl IntoIterator<Item = String>,
    env: &mut HashMap<String, String>,
) -> Result<()> {
    let mut iter = args.into_iter().skip(1);
    while let Some(arg) = iter.next() {
        if let Some(path) = arg.strip_prefix("--env-file=") {
            parse_env_file_into(Path::new(path), env)?;
        } else if arg == "--env-file" {
            let path = iter
                .next()
                .ok_or_else(|| anyhow::anyhow!("--env-file requires a path"))?;
            parse_env_file_into(Path::new(&path), env)?;
        } else if let Some(path) = arg.strip_prefix("--env-file-if-exists=") {
            let path = Path::new(path);
            if path.exists() {
                parse_env_file_into(path, env)?;
            }
        } else if arg == "--env-file-if-exists" {
            let path = iter
                .next()
                .ok_or_else(|| anyhow::anyhow!("--env-file-if-exists requires a path"))?;
            let path = Path::new(&path);
            if path.exists() {
                parse_env_file_into(path, env)?;
            }
        }
    }
    Ok(())
}

impl StorageWorkerConfig {
    pub fn from_env_and_args(mut env: HashMap<String, String>) -> Result<Self> {
        load_cli_env_files(std::env::args(), &mut env)?;
        Self::from_env_map(env)
    }

    pub fn from_env_map(env: HashMap<String, String>) -> Result<Self> {
        let disposable_emails = DisposableEmails::new(
            env.get("BLOCK_DISPOSABLE_EMAILS").map(String::as_str),
            env.get("DISPOSABLE_EMAIL_DOMAINS").map(String::as_str),
        );
        let maintenance = WorkspaceMaintenanceConfig::from_env(&env)
            .context("invalid workspace maintenance configuration")?;
        let migration_registry_database_url = env
            .get("WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                anyhow::anyhow!("WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL is required")
            })?
            .to_owned();
        url::Url::parse(&migration_registry_database_url)
            .context("WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL must be a valid URL")?;
        let migration_keyring = parse_keyring(&env, "WORKSPACE_MIGRATION")
            .context("invalid WORKSPACE_MIGRATION keyring")?;

        let temporal_tls = match env
            .get("TEMPORAL_TLS")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
        {
            None => None,
            Some("true") => Some(true),
            Some("false") => Some(false),
            Some(_) => bail!("TEMPORAL_TLS must be true or false"),
        };

        let temporal_address = env
            .get("TEMPORAL_ADDRESS")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .unwrap_or("127.0.0.1:7233")
            .to_owned();
        let temporal_api_key = env
            .get("TEMPORAL_API_KEY")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .map(ToOwned::to_owned);
        let temporal_namespace = env
            .get("TEMPORAL_NAMESPACE")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .unwrap_or("default")
            .to_owned();
        let temporal_task_queue = env
            .get("TEMPORAL_STORAGE_TASK_QUEUE")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .unwrap_or("tulipfarm-storage-v1")
            .to_owned();

        let table_cleanup_batch_rows = parse_positive_usize(&env, "TABLE_CLEANUP_BATCH_ROWS", 100)?;
        let table_execution_batch_rows =
            parse_positive_usize(&env, "TABLE_EXECUTION_BATCH_ROWS", 100)?;
        let table_execution_cutover_rows =
            parse_positive_usize(&env, "TABLE_EXECUTION_CUTOVER_ROWS", 16)?;

        Ok(Self {
            maintenance,
            migration_registry_database_url,
            migration_keyring,
            temporal_address,
            temporal_tls,
            temporal_api_key,
            temporal_namespace,
            temporal_task_queue,
            table_cleanup_batch_rows,
            table_execution_batch_rows,
            table_execution_cutover_rows,
            disposable_emails,
        })
    }

    pub fn temporal_connection_options(&self) -> Result<ConnectionOptions> {
        let use_tls = self.temporal_tls.unwrap_or(self.temporal_api_key.is_some());
        let raw_url = if self.temporal_address.contains("://") {
            self.temporal_address.clone()
        } else if use_tls {
            format!("https://{}", self.temporal_address)
        } else {
            format!("http://{}", self.temporal_address)
        };
        let target = Url::parse(&raw_url)
            .with_context(|| format!("invalid TEMPORAL_ADDRESS: {}", self.temporal_address))?;

        let tls_options = (self.temporal_tls == Some(true)).then(|| TlsOptions::builder().build());
        Ok(ConnectionOptions::new(target)
            .maybe_tls_options(tls_options)
            .maybe_api_key(self.temporal_api_key.clone())
            .build())
    }
}

fn parse_positive_usize(env: &HashMap<String, String>, key: &str, default: usize) -> Result<usize> {
    let Some(raw) = env.get(key).map(|v| v.trim()).filter(|v| !v.is_empty()) else {
        return Ok(default);
    };
    let parsed: usize = raw
        .parse()
        .with_context(|| format!("{key} must be a positive integer"))?;
    if parsed == 0 {
        bail!("{key} must be a positive integer");
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tulipfarm_config::load_secret_files_map;
    use tulipfarm_keyring::{decrypt_versioned, encrypt_versioned};

    #[test]
    fn credentials_saved_before_a_key_rotation_decrypt_with_keys_from_files() -> Result<()> {
        let mut env: HashMap<String, String> = [
            ("WORKSPACE_PROVISIONING_DATABASE_URL", "postgres://db/app"),
            (
                "WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL",
                "postgres://db/app",
            ),
            ("WORKSPACE_DATABASE_ENDPOINT", "postgres://db"),
            ("TULIPFARM_OBJECT_STORAGE_SOUL_BUCKET", "souls"),
            ("TULIPFARM_OBJECT_STORAGE_REGION", "us-east-1"),
        ]
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .into();
        let prefixes = [
            "WORKSPACE_RUNTIME",
            "WORKSPACE_MIGRATION",
            "WORKSPACE_CONFIRMATION",
        ];
        for (index, prefix) in prefixes.into_iter().enumerate() {
            env.insert(format!("{prefix}_KEY_ID"), "old".to_owned());
            env.insert(format!("{prefix}_KEY"), format!("{:064x}", index + 1));
        }
        let before = StorageWorkerConfig::from_env_map(env.clone())?;
        let saved = [
            &before.maintenance.runtime_keyring,
            &before.maintenance.migration_keyring,
            &before.maintenance.confirmation_keyring,
            &before.migration_keyring,
        ]
        .map(|keyring| encrypt_versioned("password", &keyring.current, b"aad"));

        let dir = std::env::temp_dir().join(format!(
            "tulipfarm-storage-worker-rotation-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir)?;
        for (index, prefix) in prefixes.into_iter().enumerate() {
            let path = dir.join(prefix);
            std::fs::write(&path, format!("{{\"old\":\"{:064x}\"}}\n", index + 1))?;
            env.insert(format!("{prefix}_KEY_ID"), "new".to_owned());
            env.insert(format!("{prefix}_KEY"), format!("{:064x}", index + 11));
            env.insert(
                format!("{prefix}_PREVIOUS_KEYS_FILE"),
                path.display().to_string(),
            );
        }
        load_secret_files_map(&mut env, SECRET_FILE_VARS)?;
        std::fs::remove_dir_all(&dir)?;
        let after = StorageWorkerConfig::from_env_map(env)?;
        let keyrings = [
            &after.maintenance.runtime_keyring,
            &after.maintenance.migration_keyring,
            &after.maintenance.confirmation_keyring,
            &after.migration_keyring,
        ];
        for (keyring, saved) in keyrings.into_iter().zip(saved) {
            assert_eq!(decrypt_versioned(&saved?, keyring, b"aad")?, "password");
        }
        Ok(())
    }

    #[test]
    fn load_cli_env_files_parses_values_without_overriding_existing_env() -> Result<()> {
        let dir = std::env::temp_dir().join(format!(
            "tulipfarm-storage-worker-env-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir)?;
        let env_path = dir.join(".env.storage.local");
        std::fs::write(
            &env_path,
            "# comment\n\nDATABASE_URL=\"postgres://from-file\"\nexport TEMPORAL_ADDRESS='127.0.0.1:7233'\nEXISTING=from-file\n",
        )?;

        let mut env = HashMap::from([("EXISTING".to_owned(), "from-process".to_owned())]);
        let missing = dir.join("missing.env");
        load_cli_env_files(
            [
                "tulipfarm-storage-worker".to_owned(),
                format!("--env-file-if-exists={}", missing.display()),
                format!("--env-file={}", env_path.display()),
            ],
            &mut env,
        )?;

        assert_eq!(
            env.get("DATABASE_URL").map(String::as_str),
            Some("postgres://from-file")
        );
        assert_eq!(
            env.get("TEMPORAL_ADDRESS").map(String::as_str),
            Some("127.0.0.1:7233")
        );
        assert_eq!(
            env.get("EXISTING").map(String::as_str),
            Some("from-process")
        );

        let result = load_cli_env_files(
            [
                "tulipfarm-storage-worker".to_owned(),
                "--env-file".to_owned(),
                missing.display().to_string(),
            ],
            &mut env,
        );
        let err = match result {
            Ok(()) => bail!("expected missing --env-file to fail"),
            Err(err) => err,
        };
        assert!(err.to_string().contains("failed to read env file"));

        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }
}
