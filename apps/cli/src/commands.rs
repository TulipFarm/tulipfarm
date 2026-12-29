use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use crate::discovery::{discover_host_credentials, read_github_copilot_token};
use crate::docker::{
    adopt_database_volume, build_compose_args, build_compose_file_args, check_docker,
    has_database_volume, is_service_running, open_browser, wait_for_health,
};
use crate::env_file::build_local_model_catalog;
use crate::home::{
    COMPOSE_PROFILES, DEFAULT_LOCAL_PORT, locate_source_repo_root, materialize_home, prepare_env,
    read_existing_env, read_launcher_config, resolve_tulipfarm_home, unknown_profiles,
};
use crate::release::{has_release_files, resolve_release_files};
use crate::self_update::{InstallMethod, update_and_hand_over};
use crate::types::{
    CliMode, CliRuntime, CommandFlags, DetectedLocalServer, DiscoveryReport, ExecStdio,
    LauncherConfig,
};
use crate::usage::{self, UsageEvent};

const WORKSPACE_ROLLOUT: [&str; 11] = [
    "run",
    "--rm",
    "-T",
    "--entrypoint",
    "node",
    "setup",
    "--env-file=/setup/storage-worker.env",
    "apps/database/src/cli.ts",
    "workspace-rollout",
    "--env",
    "local",
];

const PUBLIC_WEB_ENDPOINTS: [(&str, &str); 2] = [
    ("HUNTSMAN_ENDPOINT", "http://huntsman:8080"),
    ("SEARXNG_ENDPOINT", "http://searxng:8080"),
];

fn has_profile(config: &LauncherConfig, name: &str) -> bool {
    config.profiles.iter().any(|profile| profile == name)
}

fn read_startable_config(runtime: &CliRuntime, tulipfarm_home: &Path) -> Option<LauncherConfig> {
    let mut config = read_launcher_config(tulipfarm_home)?;
    let unknown = unknown_profiles(&config.profiles);
    if !unknown.is_empty() {
        runtime.output.err(&format!(
            "Ignoring unknown Compose profiles: {}. Valid profiles: {}.",
            unknown.join(", "),
            COMPOSE_PROFILES.join(", ")
        ));
        config.profiles.retain(|name| !unknown.contains(name));
    }
    Some(config)
}

fn connect_public_web(
    env: &mut BTreeMap<String, Option<String>>,
    config: &LauncherConfig,
    previous: Option<&LauncherConfig>,
) {
    let enabled = has_profile(config, "public-web");
    let was_enabled = previous.is_some_and(|config| has_profile(config, "public-web"));
    for (name, bundled) in PUBLIC_WEB_ENDPOINTS {
        let current = env.get(name).cloned().flatten().unwrap_or_default();
        if enabled && current.is_empty() {
            env.insert(name.to_string(), Some(bundled.to_string()));
        } else if !enabled && was_enabled && current == bundled {
            env.remove(name);
        }
    }
}

fn public_url_for(config: &LauncherConfig) -> String {
    if config.mode == CliMode::Team
        && let Some(domain) = &config.domain
    {
        return format!("https://{domain}");
    }
    format!("http://127.0.0.1:{}", config.port)
}

async fn wait_until_healthy(runtime: &CliRuntime, url: &str) -> bool {
    runtime.output.out(&format!(
        "Waiting for TulipFarm health check at {url}/v1/health..."
    ));
    let healthy = wait_for_health(
        url,
        runtime.health_timeout_ms,
        runtime.health_poll_interval_ms,
        runtime.http.as_ref(),
    )
    .await;
    if !healthy {
        runtime.output.err(&format!(
            "Timed out waiting for {url}/v1/health. Run `tulipfarm logs api` to inspect startup."
        ));
    }
    healthy
}

struct WizardResult {
    env_patch: BTreeMap<String, Option<String>>,
    providers: Vec<String>,
}

async fn run_credential_wizard(
    runtime: &CliRuntime,
    report: &DiscoveryReport,
    flags: &CommandFlags,
    existing_env: &BTreeMap<String, String>,
) -> WizardResult {
    let mut env_patch: BTreeMap<String, Option<String>> = BTreeMap::new();
    let mut providers: Vec<String> = Vec::new();

    if flags.yes || !runtime.is_tty {
        for key in &report.api_keys {
            env_patch.insert(key.env_var.to_string(), Some(key.value.clone()));
            providers.push(key.provider.as_str().to_string());
        }
        let ready_local_servers: Vec<DetectedLocalServer> = report
            .local_servers
            .iter()
            .filter(|server| !server.models.is_empty())
            .cloned()
            .collect();
        if !ready_local_servers.is_empty() {
            let built = build_local_model_catalog(&ready_local_servers);
            env_patch.insert("MODEL_CATALOG".to_string(), Some(built.model_catalog_json));
            env_patch.insert(
                "MODEL_ENDPOINT_HOSTS".to_string(),
                Some(built.model_endpoint_hosts),
            );
            for (k, v) in built.provider_env {
                env_patch.insert(k, Some(v));
            }
            for server in &ready_local_servers {
                providers.push(server.kind.as_str().to_string());
            }
        }
        if providers.is_empty() {
            env_patch.insert(
                "TULIPFARM_ALLOW_PLAN_ONLY_MODELS".to_string(),
                Some("true".to_string()),
            );
        }
        return WizardResult {
            env_patch,
            providers,
        };
    }

    runtime.output.out("");
    runtime
        .output
        .out("Scanning local environment for AI credentials and model servers...");

    for key in &report.api_keys {
        let question = format!(
            "Found {} API key in {} ({}). Use it with TulipFarm?",
            key.label, key.env_var, key.masked
        );
        if runtime.prompt.confirm(&question, true) {
            env_patch.insert(key.env_var.to_string(), Some(key.value.clone()));
            providers.push(key.provider.as_str().to_string());
        }
    }

    if report.copilot.available {
        let account_label = report
            .copilot
            .account
            .as_deref()
            .map(|acct| format!(" ({acct})"))
            .unwrap_or_default();
        let question = format!(
            "Found GitHub CLI session{account_label}. Connect GitHub Copilot using `gh auth token`? (Note: gh tokens carry your full gh CLI scopes; you can instead paste a scoped GitHub PAT in Settings later.)"
        );
        if runtime.prompt.confirm(&question, false) {
            if let Some(token) = read_github_copilot_token(runtime.exec.as_ref()).await {
                env_patch.insert("TULIPFARM_LOCAL_COPILOT_TOKEN".to_string(), Some(token));
                env_patch.insert(
                    "TULIPFARM_ALLOW_PLAN_ONLY_MODELS".to_string(),
                    Some("true".to_string()),
                );
                providers.push("copilot".to_string());
            } else {
                runtime
                    .output
                    .out("Could not read token from `gh auth token`; skipping GitHub Copilot.");
            }
        }
    }

    let mut selected_local_servers = Vec::new();
    for server in &report.local_servers {
        let model_summary = if server.models.is_empty() {
            "no models pulled yet".to_string()
        } else {
            server
                .models
                .iter()
                .take(4)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ")
        };
        let question = format!(
            "Found local {} on port {} ({model_summary}). Connect it?",
            server.label, server.port
        );
        let ok = runtime.prompt.confirm(&question, !server.models.is_empty());
        if ok && !server.models.is_empty() {
            selected_local_servers.push(server.clone());
            providers.push(server.kind.as_str().to_string());
        } else if ok {
            runtime.output.out(&format!(
                "Pull a model in {} first (e.g. `ollama pull llama3.2`), then run `tulipfarm auth`.",
                server.label
            ));
        }
    }

    if !selected_local_servers.is_empty() {
        let built = build_local_model_catalog(&selected_local_servers);
        env_patch.insert("MODEL_CATALOG".to_string(), Some(built.model_catalog_json));
        env_patch.insert(
            "MODEL_ENDPOINT_HOSTS".to_string(),
            Some(built.model_endpoint_hosts),
        );
        for (k, v) in built.provider_env {
            env_patch.insert(k, Some(v));
        }
    }

    if report.codex_hint {
        runtime.output.out(
            "Detected local ChatGPT/Codex CLI session. For safety, TulipFarm never copies Codex refresh tokens; click \"Sign in with ChatGPT\" in Settings -> Models once TulipFarm opens.",
        );
    }

    let has_existing_key = [
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "GEMINI_API_KEY",
        "XAI_API_KEY",
    ]
    .iter()
    .any(|k| existing_env.get(*k).is_some_and(|v| !v.is_empty()));

    if providers.is_empty() && !has_existing_key {
        runtime.output.out("");
        runtime.output.out(
            "No AI provider selected yet. You can paste an API key now or connect ChatGPT / Copilot / BYOK in the UI.",
        );
        if runtime
            .prompt
            .confirm("Paste an Anthropic or OpenAI API key now?", false)
        {
            let choice = runtime
                .prompt
                .input("Provider (anthropic/openai/google/xai)", Some("anthropic"))
                .trim()
                .to_ascii_lowercase();
            let target_var = match choice.as_str() {
                "anthropic" => Some("ANTHROPIC_API_KEY"),
                "openai" => Some("OPENAI_API_KEY"),
                "google" => Some("GEMINI_API_KEY"),
                "xai" => Some("XAI_API_KEY"),
                _ => None,
            };
            if let Some(var_name) = target_var {
                let key_val = runtime
                    .prompt
                    .secret(&format!("Enter {var_name}"))
                    .trim()
                    .to_string();
                if !key_val.is_empty() {
                    env_patch.insert(var_name.to_string(), Some(key_val));
                    providers.push(choice);
                }
            }
        }
        if providers.is_empty() {
            env_patch.insert(
                "TULIPFARM_ALLOW_PLAN_ONLY_MODELS".to_string(),
                Some("true".to_string()),
            );
        }
    }

    WizardResult {
        env_patch,
        providers,
    }
}

async fn resolve_temporal_ui_port(
    runtime: &CliRuntime,
    tulipfarm_home: &Path,
    existing_config: Option<&LauncherConfig>,
    existing_env: &BTreeMap<String, String>,
) -> String {
    if let Some(explicit) = runtime.env.get("TEMPORAL_UI_PORT") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let preferred_temporal_ui_port = existing_env
        .get("TEMPORAL_UI_PORT")
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|p| *p > 0)
        .unwrap_or(8233);
    let temporal_ui_running = match existing_config {
        Some(cfg) => {
            is_service_running(tulipfarm_home, cfg, "temporal-ui", runtime.exec.as_ref()).await
        }
        None => false,
    };
    let temporal_ui_port = if temporal_ui_running {
        preferred_temporal_ui_port
    } else {
        runtime
            .ports
            .find_available_port(preferred_temporal_ui_port)
    };
    if temporal_ui_port != preferred_temporal_ui_port {
        runtime.output.out(&format!(
            "Temporal UI port {preferred_temporal_ui_port} is in use; using {temporal_ui_port}."
        ));
    }
    temporal_ui_port.to_string()
}

pub async fn run_up_command(runtime: &CliRuntime, flags: &CommandFlags) -> i32 {
    let docker = check_docker(runtime.exec.as_ref()).await;
    if !docker.ok {
        runtime
            .output
            .err(docker.error.unwrap_or("Docker check failed."));
        return 1;
    }

    let tulipfarm_home = resolve_tulipfarm_home(&runtime.env, &runtime.home_dir);
    let existing_config = read_startable_config(runtime, &tulipfarm_home);
    let existing_env = read_existing_env(&tulipfarm_home);
    let first_run = existing_config.is_none();

    let mode = existing_config
        .as_ref()
        .map_or(CliMode::Local, |cfg| cfg.mode);
    let preferred_port = flags
        .port
        .or_else(|| existing_config.as_ref().map(|cfg| cfg.port))
        .unwrap_or(DEFAULT_LOCAL_PORT);
    let web_already_running = match (&existing_config, flags.port) {
        (Some(cfg), None) => {
            is_service_running(&tulipfarm_home, cfg, "web", runtime.exec.as_ref()).await
        }
        _ => false,
    };
    let port = if mode == CliMode::Local && flags.port.is_none() && !web_already_running {
        runtime.ports.find_available_port(preferred_port)
    } else {
        preferred_port
    };
    if mode == CliMode::Local && flags.port.is_none() && port != preferred_port {
        runtime
            .output
            .out(&format!("Port {preferred_port} is in use; using {port}."));
    }

    let requested_profiles = if !flags.profiles.is_empty() {
        flags.profiles.clone()
    } else {
        existing_config
            .as_ref()
            .map_or_else(|| vec!["temporal".to_string()], |cfg| cfg.profiles.clone())
    };
    let has_temporal_address = existing_env
        .get("TEMPORAL_ADDRESS")
        .is_some_and(|v| !v.is_empty());
    let profiles = if has_temporal_address || requested_profiles.iter().any(|p| p == "temporal") {
        requested_profiles
    } else {
        let mut next = vec!["temporal".to_string()];
        next.extend(requested_profiles);
        next
    };

    let build_from_source = flags.build_from_source
        || existing_config
            .as_ref()
            .and_then(|cfg| cfg.build_from_source)
            .unwrap_or(false);
    let repo_root = if build_from_source {
        existing_config
            .as_ref()
            .and_then(|cfg| cfg.repo_root.clone())
            .or_else(|| {
                locate_source_repo_root(&runtime.cwd).map(|p| p.to_string_lossy().into_owned())
            })
    } else {
        None
    };
    if build_from_source && repo_root.is_none() {
        runtime
            .output
            .err("--build-from-source requires running inside a TulipFarm git checkout.");
        return 1;
    }

    let mut env_entries = prepare_env(&existing_env);
    let mut configured_providers = existing_config
        .as_ref()
        .map_or_else(Vec::new, |cfg| cfg.configured_providers.clone());

    if first_run || flags.reconfigure {
        let report = discover_host_credentials(
            &runtime.env,
            &runtime.home_dir,
            runtime.exec.as_ref(),
            runtime.http.as_ref(),
        )
        .await;
        let wizard = run_credential_wizard(runtime, &report, flags, &existing_env).await;
        for (k, v) in wizard.env_patch {
            env_entries.insert(k, v);
        }
        configured_providers = wizard.providers;
    }

    if profiles.iter().any(|p| p == "temporal") {
        let temporal_ui_port = resolve_temporal_ui_port(
            runtime,
            &tulipfarm_home,
            existing_config.as_ref(),
            &existing_env,
        )
        .await;
        env_entries.insert("TEMPORAL_UI_PORT".to_string(), Some(temporal_ui_port));
    }

    let config = LauncherConfig {
        version: 1,
        mode,
        port,
        domain: existing_config.as_ref().and_then(|cfg| cfg.domain.clone()),
        profiles,
        build_from_source: Some(build_from_source),
        repo_root,
        configured_providers,
        installed_with: Some(InstallMethod::detect(runtime).await.name().to_string()),
    };
    connect_public_web(&mut env_entries, &config, existing_config.as_ref());

    if mode == CliMode::Local {
        env_entries.insert("TULIPFARM_LOCAL_MODE".to_string(), Some("true".to_string()));
        env_entries.insert(
            "TULIPFARM_SITE_ADDRESS".to_string(),
            Some(":80".to_string()),
        );
        env_entries.insert(
            "TULIPFARM_PUBLIC_URL".to_string(),
            Some(format!("http://127.0.0.1:{port}")),
        );
        env_entries.insert(
            "CHATGPT_OAUTH_CALLBACK_HOST".to_string(),
            Some("0.0.0.0".to_string()),
        );
    }

    let pending = tulipfarm_home.join(".initial-pull-pending");
    let release = if build_from_source
        || first_run
        || pending.exists()
        || !has_release_files(&tulipfarm_home)
    {
        match resolve_release_files(runtime, &existing_env, config.repo_root.as_deref()).await {
            Ok(release) => Some(release),
            Err(err) => {
                runtime.output.err(&err);
                return 1;
            }
        }
    } else {
        None
    };
    if first_run
        && !build_from_source
        && let Err(err) = fs::create_dir_all(&tulipfarm_home).and_then(|()| fs::write(&pending, []))
    {
        runtime
            .output
            .err(&format!("Failed to record initial setup: {err}"));
        return 1;
    }
    let initial_pull = !build_from_source && pending.exists();
    let usage_event = if first_run || initial_pull {
        usage::announce(runtime, &existing_env, UsageEvent::Install)
    } else {
        None
    };
    if let Err(err) = materialize_home(&tulipfarm_home, &config, &env_entries, release.as_ref()) {
        runtime.output.err(&format!(
            "Failed to write TulipFarm home at {}: {err}",
            tulipfarm_home.display()
        ));
        return 1;
    }

    let password_may_differ =
        first_run || pending.exists() || !existing_env.contains_key("POSTGRES_PASSWORD");
    if password_may_differ && has_database_volume(runtime.exec.as_ref()).await {
        runtime
            .output
            .out("Found data from an earlier TulipFarm install. Reconnecting to it...");
        if !adopt_database_volume(&tulipfarm_home, &config, runtime.exec.as_ref()).await {
            runtime.output.err(
                "Could not open the data from an earlier TulipFarm install. Your data was not changed. Run `tulipfarm logs postgres` for details.",
            );
            return 1;
        }
    }

    let up_subcommand: &[&str] = if build_from_source {
        &["up", "-d", "--build"]
    } else if initial_pull {
        &["up", "-d", "--pull", "always"]
    } else {
        &["up", "-d", "--pull", "missing"]
    };
    runtime.output.out(&format!(
        "Starting TulipFarm ({} mode) from {}...",
        mode.as_str(),
        tulipfarm_home.display()
    ));
    let up_args = build_compose_args(&tulipfarm_home, &config, up_subcommand);
    let up_result = runtime
        .exec
        .exec("docker", &up_args, ExecStdio::Inherit)
        .await;
    if up_result.code != 0 {
        runtime
            .output
            .err("Failed to start TulipFarm containers. Run `tulipfarm logs` for details.");
        return up_result.code;
    }

    let url = public_url_for(&config);
    if !wait_until_healthy(runtime, &url).await {
        return 1;
    }

    if initial_pull && let Err(err) = fs::remove_file(pending) {
        runtime
            .output
            .err(&format!("Failed to complete initial setup: {err}"));
        return 1;
    }
    if let Some(event) = usage_event {
        usage::send(runtime, event).await;
    }
    runtime.output.out("");
    runtime.output.out(&format!("TulipFarm is ready at {url}"));
    if mode == CliMode::Local {
        runtime.output.out(
            "Signed in automatically as local owner. To share with a team later, run `tulipfarm promote`.",
        );
    }
    if !flags.no_open {
        open_browser(&url, runtime.platform, runtime.exec.as_ref()).await;
    }
    0
}

pub async fn run_stop_command(runtime: &CliRuntime) -> i32 {
    let tulipfarm_home = resolve_tulipfarm_home(&runtime.env, &runtime.home_dir);
    let Some(config) = read_launcher_config(&tulipfarm_home) else {
        runtime.output.out(&format!(
            "No TulipFarm installation found in {}.",
            tulipfarm_home.display()
        ));
        return 0;
    };
    let args = build_compose_args(&tulipfarm_home, &config, &["down"]);
    let result = runtime.exec.exec("docker", &args, ExecStdio::Inherit).await;
    result.code
}

pub async fn run_status_command(runtime: &CliRuntime) -> i32 {
    let tulipfarm_home = resolve_tulipfarm_home(&runtime.env, &runtime.home_dir);
    let Some(config) = read_launcher_config(&tulipfarm_home) else {
        runtime.output.out(&format!(
            "TulipFarm is not initialized in {}. Run `tulipfarm web` to start.",
            tulipfarm_home.display()
        ));
        return 1;
    };
    let url = public_url_for(&config);
    runtime
        .output
        .out(&format!("Home:      {}", tulipfarm_home.display()));
    runtime
        .output
        .out(&format!("Mode:      {}", config.mode.as_str()));
    runtime.output.out(&format!("URL:       {url}"));
    let profiles_label = if config.profiles.is_empty() {
        "(core)".to_string()
    } else {
        config.profiles.join(", ")
    };
    runtime.output.out(&format!("Profiles:  {profiles_label}"));
    let providers_label = if config.configured_providers.is_empty() {
        "(in-app / plan-only)".to_string()
    } else {
        config.configured_providers.join(", ")
    };
    runtime.output.out(&format!("Providers: {providers_label}"));

    let health_label = match runtime.http.get(&format!("{url}/v1/health"), 2000).await {
        Some(res) if res.is_ok() => "healthy (200)".to_string(),
        Some(res) => format!("unhealthy ({})", res.status),
        None => "unreachable".to_string(),
    };
    runtime.output.out(&format!("Health:    {health_label}"));
    let ps_args = build_compose_args(&tulipfarm_home, &config, &["ps"]);
    let ps = runtime
        .exec
        .exec("docker", &ps_args, ExecStdio::Inherit)
        .await;
    ps.code
}

pub async fn run_logs_command(runtime: &CliRuntime, flags: &CommandFlags) -> i32 {
    let tulipfarm_home = resolve_tulipfarm_home(&runtime.env, &runtime.home_dir);
    let Some(config) = read_launcher_config(&tulipfarm_home) else {
        runtime.output.err(&format!(
            "No TulipFarm installation found in {}.",
            tulipfarm_home.display()
        ));
        return 1;
    };
    let args = match flags.service.as_deref() {
        Some(service) => build_compose_args(&tulipfarm_home, &config, &["logs", "-f", service]),
        None => build_compose_args(&tulipfarm_home, &config, &["logs", "-f"]),
    };
    let result = runtime.exec.exec("docker", &args, ExecStdio::Inherit).await;
    result.code
}

pub async fn run_auth_command(runtime: &CliRuntime, flags: &CommandFlags) -> i32 {
    let mut next_flags = flags.clone();
    next_flags.reconfigure = true;
    next_flags.no_open = true;
    run_up_command(runtime, &next_flags).await
}

fn is_valid_domain(domain: &str) -> bool {
    if domain.is_empty() || !domain.contains('.') {
        return false;
    }
    let bytes = domain.as_bytes();
    let Some(first) = bytes.first() else {
        return false;
    };
    let Some(last) = bytes.last() else {
        return false;
    };
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return false;
    }
    if !last.is_ascii_lowercase() && !last.is_ascii_digit() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'.' || *b == b'-')
}

fn is_single_email_address(value: &str) -> bool {
    let valid = |part: &str| {
        !part.is_empty()
            && !part.contains(|c: char| c.is_whitespace() || matches!(c, '<' | '>' | '@'))
    };
    value
        .split_once('@')
        .is_some_and(|(local, host)| valid(local) && valid(host))
}

fn ask_email_settings(
    runtime: &CliRuntime,
    domain: &str,
) -> Result<Vec<(String, Option<String>)>, &'static str> {
    let ask = |question: &str, default: Option<&str>| {
        runtime.prompt.input(question, default).trim().to_string()
    };
    match ask(
        "Email delivery for magic-link sign-in (smtp/skip)",
        Some("smtp"),
    )
    .to_ascii_lowercase()
    .as_str()
    {
        "smtp" => {}
        "skip" => return Ok(Vec::new()),
        _ => return Err("Choose smtp or skip for email delivery."),
    }

    let host = ask("SMTP_HOST", None);
    if host.is_empty() {
        return Err("SMTP_HOST is required to send email.");
    }
    let port = ask("SMTP_PORT", Some("587"));
    if !port.parse::<u16>().is_ok_and(|port| port > 0) {
        return Err("SMTP_PORT must be a number from 1 to 65535.");
    }
    let user = ask("SMTP_USER", None);
    let password = runtime.prompt.secret("SMTP_PASSWORD").trim().to_string();
    if user.is_empty() != password.is_empty() {
        return Err("Enter both SMTP_USER and SMTP_PASSWORD, or leave both empty.");
    }
    let from = ask("SMTP_FROM_ADDRESS", Some(&format!("noreply@{domain}")));
    if !is_single_email_address(&from) {
        return Err("SMTP_FROM_ADDRESS must be a single email address.");
    }

    Ok([
        ("EMAIL_PROVIDER", "smtp".to_string()),
        ("SMTP_HOST", host),
        ("SMTP_PORT", port),
        ("SMTP_USER", user),
        ("SMTP_PASSWORD", password),
        ("SMTP_FROM_ADDRESS", from),
    ]
    .into_iter()
    .map(|(name, value)| (name.to_string(), Some(value)))
    .collect())
}

pub async fn run_promote_command(runtime: &CliRuntime, flags: &CommandFlags) -> i32 {
    let tulipfarm_home = resolve_tulipfarm_home(&runtime.env, &runtime.home_dir);
    let Some(config) = read_startable_config(runtime, &tulipfarm_home) else {
        runtime.output.err(&format!(
            "No local TulipFarm installation found in {}. Run `tulipfarm web` first.",
            tulipfarm_home.display()
        ));
        return 1;
    };

    let raw_domain = match &flags.domain {
        Some(d) => d.clone(),
        None => runtime
            .prompt
            .input("Public domain (e.g. app.acme.com)", None),
    };
    let domain = raw_domain.trim().to_ascii_lowercase();
    if !is_valid_domain(&domain) {
        runtime.output.err(&format!(
            "Invalid domain \"{domain}\". Provide a fully-qualified domain name such as app.acme.com."
        ));
        return 1;
    }

    let existing_env = read_existing_env(&tulipfarm_home);
    let mut env_entries = prepare_env(&existing_env);
    connect_public_web(&mut env_entries, &config, None);
    env_entries.insert(
        "TULIPFARM_LOCAL_MODE".to_string(),
        Some("false".to_string()),
    );
    env_entries.insert("TULIPFARM_SITE_ADDRESS".to_string(), Some(domain.clone()));
    env_entries.insert(
        "TULIPFARM_PUBLIC_URL".to_string(),
        Some(format!("https://{domain}")),
    );
    env_entries.insert("TULIPFARM_LOCAL_COPILOT_TOKEN".to_string(), None);
    env_entries.insert("TULIPFARM_LOCAL_CLAUDE_TOKEN".to_string(), None);
    env_entries.insert("CHATGPT_OAUTH_CALLBACK_HOST".to_string(), None);

    if !flags.yes && runtime.is_tty {
        match ask_email_settings(runtime, &domain) {
            Ok(settings) => env_entries.extend(settings),
            Err(message) => {
                runtime
                    .output
                    .err(&format!("{message} Nothing was changed."));
                return 1;
            }
        }
    }

    let next_config = LauncherConfig {
        mode: CliMode::Team,
        domain: Some(domain.clone()),
        ..config
    };

    if let Err(err) = materialize_home(&tulipfarm_home, &next_config, &env_entries, None) {
        runtime.output.err(&format!(
            "Failed to write TulipFarm home at {}: {err}",
            tulipfarm_home.display()
        ));
        return 1;
    }

    runtime.output.out(&format!(
        "Promoting TulipFarm to team mode at https://{domain} (preserving all Postgres, Garage, and Temporal volumes)..."
    ));
    let up_args = build_compose_args(&tulipfarm_home, &next_config, &["up", "-d"]);
    let up = runtime
        .exec
        .exec("docker", &up_args, ExecStdio::Inherit)
        .await;
    if up.code != 0 {
        runtime.output.err(
            "Failed to restart TulipFarm in team mode. Check `tulipfarm logs web` for Caddy TLS details.",
        );
        return up.code;
    }

    runtime.output.out(&format!(
        "TulipFarm promoted to https://{domain}. Ensure DNS A/AAAA points here and ports 80/443 are open."
    ));
    0
}

pub async fn run_upgrade_command(runtime: &CliRuntime) -> i32 {
    let tulipfarm_home = resolve_tulipfarm_home(&runtime.env, &runtime.home_dir);
    let Some(mut config) = read_startable_config(runtime, &tulipfarm_home) else {
        runtime.output.err(&format!(
            "No TulipFarm installation found in {}.",
            tulipfarm_home.display()
        ));
        return 1;
    };
    let method = InstallMethod::detect(runtime).await;
    if let Some(code) = update_and_hand_over(runtime, &method).await {
        return code;
    }
    config.installed_with = Some(method.name().to_string());
    let existing_env = read_existing_env(&tulipfarm_home);
    let build_from_source = config.build_from_source.unwrap_or(false);
    let checkout = config.repo_root.as_deref().filter(|_| build_from_source);
    let release = match resolve_release_files(runtime, &existing_env, checkout).await {
        Ok(release) => release,
        Err(err) => {
            runtime.output.err(&err);
            return 1;
        }
    };
    let usage_event = usage::announce(runtime, &existing_env, UsageEvent::Upgrade);
    let mut env_entries = prepare_env(&existing_env);
    connect_public_web(&mut env_entries, &config, None);
    if has_profile(&config, "temporal") {
        let temporal_ui_port =
            resolve_temporal_ui_port(runtime, &tulipfarm_home, Some(&config), &existing_env).await;
        env_entries.insert("TEMPORAL_UI_PORT".to_string(), Some(temporal_ui_port));
    }
    if let Err(err) = materialize_home(&tulipfarm_home, &config, &env_entries, None) {
        runtime.output.err(&format!(
            "Failed to write TulipFarm home at {}: {err}",
            tulipfarm_home.display()
        ));
        return 1;
    }

    if !build_from_source {
        let staged = match release.stage_compose(&tulipfarm_home) {
            Ok(staged) => staged,
            Err(err) => {
                runtime
                    .output
                    .err(&format!("Failed to write the new release files: {err}"));
                return 1;
            }
        };
        let pull_args = build_compose_file_args(&tulipfarm_home, staged, &config, &["pull"]);
        let pull = runtime
            .exec
            .exec("docker", &pull_args, ExecStdio::Inherit)
            .await;
        let _ = fs::remove_file(tulipfarm_home.join(staged));
        if pull.code != 0 {
            return pull.code;
        }
    }
    if let Err(err) = release.install(&tulipfarm_home) {
        runtime
            .output
            .err(&format!("Failed to write the new release files: {err}"));
        return 1;
    }
    let up_sub: &[&str] = if build_from_source {
        &["up", "-d", "--build"]
    } else {
        &["up", "-d"]
    };
    let up_args = build_compose_args(&tulipfarm_home, &config, up_sub);
    let up = runtime
        .exec
        .exec("docker", &up_args, ExecStdio::Inherit)
        .await;
    if up.code != 0 {
        return up.code;
    }

    if !wait_until_healthy(runtime, &public_url_for(&config)).await {
        return 1;
    }

    runtime.output.out("Upgrading workspace databases...");
    let rollout_args = build_compose_args(&tulipfarm_home, &config, &WORKSPACE_ROLLOUT);
    let rollout = runtime
        .exec
        .exec("docker", &rollout_args, ExecStdio::Inherit)
        .await;
    if rollout.code != 0 {
        if !rollout.stderr.is_empty() {
            runtime.output.err(&rollout.stderr);
        }
        runtime.output.err(
            "TulipFarm is running the new version, but upgrading the workspace databases failed. Fix the error above. Run `tulipfarm upgrade` again to retry; it is safe to repeat.",
        );
        return rollout.code;
    }

    if let Some(event) = usage_event {
        usage::send(runtime, event).await;
    }
    runtime.output.out("TulipFarm upgraded successfully.");
    0
}

#[cfg(unix)]
fn file_mode(path: &Path) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path)
        .ok()
        .map(|m| m.permissions().mode() & 0o777)
}

#[cfg(not(unix))]
fn file_mode(path: &Path) -> Option<u32> {
    path.exists().then_some(0o600)
}

pub async fn run_doctor_command(runtime: &CliRuntime) -> i32 {
    let mut ok = true;
    let docker = check_docker(runtime.exec.as_ref()).await;
    if docker.ok {
        runtime.output.out("Docker:      OK");
    } else {
        runtime.output.out(&format!(
            "Docker:      FAIL — {}",
            docker.error.unwrap_or("Docker check failed.")
        ));
        ok = false;
    }

    let tulipfarm_home = resolve_tulipfarm_home(&runtime.env, &runtime.home_dir);
    let env_path = tulipfarm_home.join(".env");
    if env_path.exists() {
        if let Some(mode) = file_mode(&env_path) {
            if mode == 0o600 {
                runtime.output.out(".env perms:  OK (0600)");
            } else {
                runtime
                    .output
                    .out(&format!(".env perms:  WARN (0{mode:o}, expected 0600)"));
            }
        }
    } else {
        runtime.output.out(&format!(
            ".env perms:  not initialized yet ({})",
            tulipfarm_home.display()
        ));
    }

    if let Some(config) = read_launcher_config(&tulipfarm_home) {
        let url = public_url_for(&config);
        runtime
            .output
            .out(&format!("Mode:        {} ({url})", config.mode.as_str()));
        match runtime.http.get(&format!("{url}/v1/health"), 2000).await {
            Some(res) if res.is_ok() => runtime.output.out("Health:      OK (200)"),
            Some(res) => {
                runtime
                    .output
                    .out(&format!("Health:      FAIL ({})", res.status));
                ok = false;
            }
            None => runtime.output.out("Health:      not running"),
        }
    }

    if ok { 0 } else { 1 }
}

pub async fn run_reset_command(runtime: &CliRuntime, flags: &CommandFlags) -> i32 {
    let tulipfarm_home = resolve_tulipfarm_home(&runtime.env, &runtime.home_dir);
    if !flags.confirm {
        if !runtime.is_tty {
            runtime
                .output
                .err("Refusing to reset without --confirm in non-interactive mode.");
            return 1;
        }
        let typed = runtime
            .prompt
            .input(
                "This deletes ALL local TulipFarm data and volumes. Type \"reset\" to continue",
                None,
            )
            .trim()
            .to_string();
        if typed != "reset" {
            runtime.output.out("Reset cancelled.");
            return 1;
        }
    }
    if let Some(config) = read_launcher_config(&tulipfarm_home) {
        let args = build_compose_args(&tulipfarm_home, &config, &["down", "-v"]);
        let _ = runtime.exec.exec("docker", &args, ExecStdio::Inherit).await;
    }
    if tulipfarm_home.exists() {
        let _ = fs::remove_dir_all(&tulipfarm_home);
    }
    runtime.output.out(&format!(
        "Removed {} and all local TulipFarm volumes.",
        tulipfarm_home.display()
    ));
    0
}
