use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::env_file::{MANAGED_SECRET_KEYS, format_env_file, generate_secrets, parse_env_file};
use crate::types::{CliMode, LauncherConfig};

pub const DEFAULT_LOCAL_PORT: u16 = 3080;
pub const COMPOSE_PROFILES: [&str; 3] = ["temporal", "public-web", "render"];

pub fn unknown_profiles(names: &[String]) -> Vec<String> {
    names
        .iter()
        .filter(|name| !COMPOSE_PROFILES.contains(&name.as_str()))
        .cloned()
        .collect()
}

const TEMPLATE_COMPOSE_YAML: &str = include_str!("../../../self-host/compose.yaml");
const TEMPLATE_CADDYFILE: &str = include_str!("../../../self-host/Caddyfile");
const TEMPLATE_SEARXNG_SETTINGS: &str = include_str!("../../../self-host/searxng/settings.yml");

pub fn resolve_tulipfarm_home(env: &BTreeMap<String, String>, home_dir: &Path) -> PathBuf {
    if let Some(raw) = env.get("TULIPFARM_HOME") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    home_dir.join(".tulipfarm")
}

pub fn locate_source_repo_root(cwd: &Path) -> Option<PathBuf> {
    if cwd.join("apps/api/Dockerfile").exists() {
        return Some(cwd.to_path_buf());
    }
    for ancestor in cwd.ancestors() {
        if ancestor.join("apps/api/Dockerfile").exists() {
            return Some(ancestor.to_path_buf());
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            if ancestor.join("apps/api/Dockerfile").exists() {
                return Some(ancestor.to_path_buf());
            }
        }
    }
    None
}

pub fn read_existing_env(tulipfarm_home: &Path) -> BTreeMap<String, String> {
    let env_path = tulipfarm_home.join(".env");
    match fs::read_to_string(env_path) {
        Ok(content) => parse_env_file(&content),
        Err(_) => BTreeMap::new(),
    }
}

pub fn read_launcher_config(tulipfarm_home: &Path) -> Option<LauncherConfig> {
    let config_path = tulipfarm_home.join("config.json");
    let content = fs::read_to_string(config_path).ok()?;
    serde_json::from_str(&content).ok()
}

fn json_quote(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""))
}

pub fn build_compose_override_yaml(config: &LauncherConfig) -> String {
    let repo_root = config
        .build_from_source
        .unwrap_or(false)
        .then_some(config.repo_root.as_deref())
        .flatten();

    let mut lines = Vec::new();
    lines.push("services:".to_string());
    lines.push("  web:".to_string());
    if config.mode == CliMode::Local {
        lines.push("    ports: !override".to_string());
        lines.push(format!("      - '127.0.0.1:{}:80'", config.port));
    } else {
        lines.push("    ports: !override".to_string());
        lines.push("      - '80:80'".to_string());
        lines.push("      - '443:443'".to_string());
        lines.push("      - '443:443/udp'".to_string());
    }
    if let Some(root) = repo_root {
        lines.push("    build:".to_string());
        lines.push(format!("      context: {}", json_quote(root)));
        lines.push("      dockerfile: apps/web/Dockerfile".to_string());
    } else {
        lines.push("    build: !reset null".to_string());
    }

    lines.push("  api:".to_string());
    if config.mode == CliMode::Local {
        lines.push("    ports:".to_string());
        lines.push("      - '127.0.0.1:1455:1455'".to_string());
    }
    if let Some(root) = repo_root {
        lines.push("    build:".to_string());
        lines.push(format!("      context: {}", json_quote(root)));
        lines.push("      dockerfile: apps/api/Dockerfile".to_string());
    } else {
        lines.push("    build: !reset null".to_string());
    }

    let extra_services = [
        ("setup", ".", "apps/database/Dockerfile"),
        ("history-config", ".", "apps/worker/Dockerfile"),
        ("history-worker", ".", "apps/api/Dockerfile"),
        ("worker", ".", "apps/worker/Dockerfile"),
        ("storage-worker", ".", "apps/storage-worker-rs/Dockerfile"),
        ("render-worker", ".", "apps/render-worker/Dockerfile"),
        ("temporal-schema", "infra/temporal/admin", "Dockerfile"),
        ("temporal-namespace", "infra/temporal/admin", "Dockerfile"),
    ];

    for (service, rel_context, dockerfile) in extra_services {
        lines.push(format!("  {service}:"));
        if let Some(root) = repo_root {
            let ctx = if rel_context == "." {
                root.to_string()
            } else {
                Path::new(root)
                    .join(rel_context)
                    .to_string_lossy()
                    .into_owned()
            };
            lines.push("    build:".to_string());
            lines.push(format!("      context: {}", json_quote(&ctx)));
            lines.push(format!("      dockerfile: {dockerfile}"));
        } else {
            lines.push("    build: !reset null".to_string());
        }
    }

    format!("{}\n", lines.join("\n"))
}

fn move_old_smtp_settings(env: &mut BTreeMap<String, String>) {
    let filled = |env: &BTreeMap<String, String>, name: &str| {
        env.get(name).is_some_and(|value| !value.is_empty())
    };
    if !filled(env, "SMTP_HOST") {
        return;
    }
    let mut take = |name| env.remove(name).filter(|value| !value.is_empty());
    let password = take("SMTP_PASS");
    let from = take("EMAIL_FROM").map(|value| {
        value
            .split_once('<')
            .and_then(|(_, rest)| rest.split_once('>'))
            .map_or(value.as_str(), |(address, _)| address)
            .trim()
            .to_string()
    });
    if password.is_none() && from.is_none() {
        return;
    }
    if !filled(env, "ACS_CONNECTION_STRING") && !filled(env, "EMAIL_PROVIDER") {
        env.insert("EMAIL_PROVIDER".to_string(), "smtp".to_string());
    }
    for (name, value) in [("SMTP_PASSWORD", password), ("SMTP_FROM_ADDRESS", from)] {
        if !filled(env, name)
            && let Some(value) = value
        {
            env.insert(name.to_string(), value);
        }
    }
}

pub fn prepare_env(existing: &BTreeMap<String, String>) -> BTreeMap<String, Option<String>> {
    let generated = generate_secrets();
    let mut current = existing.clone();
    move_old_smtp_settings(&mut current);
    let mut merged: BTreeMap<String, Option<String>> = current
        .iter()
        .map(|(k, v)| (k.clone(), Some(v.clone())))
        .collect();
    for key in MANAGED_SECRET_KEYS {
        let missing = merged
            .get(key)
            .and_then(|v| v.as_ref())
            .is_none_or(|v| v.is_empty());
        if missing && let Some(secret) = generated.get(key) {
            merged.insert(key.to_string(), Some(secret.clone()));
        }
    }
    merged
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) -> io::Result<()> {
    Ok(())
}

pub fn materialize_home(
    tulipfarm_home: &Path,
    config: &LauncherConfig,
    env_entries: &BTreeMap<String, Option<String>>,
) -> io::Result<()> {
    fs::create_dir_all(tulipfarm_home)?;
    set_mode(tulipfarm_home, 0o700)?;

    let searxng_dir = tulipfarm_home.join("searxng");
    fs::create_dir_all(&searxng_dir)?;
    set_mode(&searxng_dir, 0o700)?;

    fs::write(tulipfarm_home.join("compose.yaml"), TEMPLATE_COMPOSE_YAML)?;
    fs::write(tulipfarm_home.join("Caddyfile"), TEMPLATE_CADDYFILE)?;
    fs::write(searxng_dir.join("settings.yml"), TEMPLATE_SEARXNG_SETTINGS)?;

    let override_path = tulipfarm_home.join("compose.override.yaml");
    fs::write(&override_path, build_compose_override_yaml(config))?;
    set_mode(&override_path, 0o600)?;

    let env_path = tulipfarm_home.join(".env");
    fs::write(&env_path, format_env_file(env_entries))?;
    set_mode(&env_path, 0o600)?;

    let config_path = tulipfarm_home.join("config.json");
    let config_json = serde_json::to_string_pretty(config)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    fs::write(&config_path, format!("{config_json}\n"))?;
    set_mode(&config_path, 0o600)?;

    Ok(())
}
