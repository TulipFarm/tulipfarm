//! Shared environment, secret-file (`*_FILE`), and build-identity helpers.

#![forbid(unsafe_code)]

pub mod feature_flags;
pub mod model_catalog;

pub use feature_flags::{
    FeatureFlagDefinition, FeatureFlagEvaluator, FeatureFlagProvider, FeatureFlagScope,
    FlagUserSubject, FlagWorkspaceSubject, configured_feature_flag, configured_feature_flags,
};
pub use model_catalog::{
    ProjectedCatalog, RawModelCatalog, is_valid_selectable_model_family, load_model_catalog,
    project_model_catalog,
};

use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("failed to read secret file '{path}' for {var}: {source}")]
    SecretFileRead {
        var: String,
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("missing required environment variable {0}")]
    MissingEnv(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildIdentity {
    pub version: String,
    pub commit: String,
}

#[derive(Debug, Deserialize)]
struct VersionFile {
    version: Option<String>,
    commit: Option<String>,
}

/// Reads `version.json` written by `packages/build-info/generate.mjs`, falling back to `development`.
pub fn read_build_identity(version_json_path: &Path) -> BuildIdentity {
    if let Ok(raw) = std::fs::read_to_string(version_json_path)
        && let Ok(parsed) = serde_json::from_str::<VersionFile>(&raw)
    {
        return BuildIdentity {
            version: parsed.version.unwrap_or_else(|| "development".to_string()),
            commit: parsed.commit.unwrap_or_else(|| "development".to_string()),
        };
    }
    BuildIdentity {
        version: "development".to_string(),
        commit: "development".to_string(),
    }
}

/// Collects process environment variables and hydrates `FOO` from `FOO_FILE` when `FOO` is unset or empty.
/// Matches `@tulipfarm/config/load-secret-files` without mutating global process state.
pub fn load_env_with_secret_files() -> Result<HashMap<String, String>, ConfigError> {
    let raw: HashMap<String, String> = std::env::vars().collect();
    resolve_secret_files(raw)
}

pub fn resolve_secret_files(
    mut env: HashMap<String, String>,
) -> Result<HashMap<String, String>, ConfigError> {
    let file_vars: Vec<(String, String)> = env
        .iter()
        .filter_map(|(k, v)| {
            let target = k.strip_suffix("_FILE")?;
            let path = v.trim();
            if target.is_empty() || path.is_empty() {
                return None;
            }
            Some((target.to_string(), path.to_string()))
        })
        .collect();

    for (target, path) in file_vars {
        let already_set = env.get(&target).is_some_and(|v| !v.is_empty());
        if already_set {
            continue;
        }
        let content =
            std::fs::read_to_string(&path).map_err(|source| ConfigError::SecretFileRead {
                var: format!("{target}_FILE"),
                path: path.clone(),
                source,
            })?;
        let trimmed = content.trim_end_matches(['\r', '\n']).to_string();
        env.insert(target, trimmed);
    }

    Ok(env)
}

pub fn require_env(env: &HashMap<String, String>, key: &str) -> Result<String, ConfigError> {
    env.get(key)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ConfigError::MissingEnv(key.to_string()))
}

pub fn optional_env(env: &HashMap<String, String>, key: &str) -> Option<String> {
    env.get(key)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn hydrates_secret_file_without_overwriting_existing_env() {
        let dir = std::env::temp_dir();
        let path = dir.join(format!("tf-config-test-{}.txt", std::process::id()));
        let mut f = std::fs::File::create(&path).expect("create temp secret");
        writeln!(f, "super-secret-value").expect("write secret");

        let mut env = HashMap::new();
        env.insert(
            "MY_TOKEN_FILE".to_string(),
            path.to_string_lossy().to_string(),
        );
        env.insert(
            "EXISTING_FILE".to_string(),
            path.to_string_lossy().to_string(),
        );
        env.insert("EXISTING".to_string(), "keep-me".to_string());

        let resolved = resolve_secret_files(env).expect("resolve");
        assert_eq!(
            resolved.get("MY_TOKEN").map(String::as_str),
            Some("super-secret-value")
        );
        assert_eq!(
            resolved.get("EXISTING").map(String::as_str),
            Some("keep-me")
        );

        let _ = std::fs::remove_file(path);
    }
}
