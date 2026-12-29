use std::net::TcpListener;
use std::path::Path;
use std::time::{Duration, Instant};

use crate::types::{ExecStdio, Executor, HttpClient, LauncherConfig, Platform};

const COMPOSE_PROJECT: &str = "tulipfarm-self-host";

pub fn find_available_port(preferred_port: u16, host: &str, max_offset: u16) -> u16 {
    for offset in 0..=max_offset {
        let Some(candidate) = preferred_port.checked_add(offset) else {
            break;
        };
        if TcpListener::bind((host, candidate)).is_ok() {
            return candidate;
        }
    }
    preferred_port
}

pub fn build_compose_args(
    tulipfarm_home: &Path,
    config: &LauncherConfig,
    subcommand: &[&str],
) -> Vec<String> {
    build_compose_file_args(tulipfarm_home, "compose.yaml", config, subcommand)
}

pub fn build_compose_file_args(
    tulipfarm_home: &Path,
    compose_file: &str,
    config: &LauncherConfig,
    subcommand: &[&str],
) -> Vec<String> {
    let mut args = vec![
        "compose".to_string(),
        "-p".to_string(),
        COMPOSE_PROJECT.to_string(),
        "-f".to_string(),
        tulipfarm_home
            .join(compose_file)
            .to_string_lossy()
            .into_owned(),
        "-f".to_string(),
        tulipfarm_home
            .join("compose.override.yaml")
            .to_string_lossy()
            .into_owned(),
        "--env-file".to_string(),
        tulipfarm_home.join(".env").to_string_lossy().into_owned(),
    ];
    for profile in &config.profiles {
        args.push("--profile".to_string());
        args.push(profile.clone());
    }
    for part in subcommand {
        args.push((*part).to_string());
    }
    args
}

pub async fn is_service_running(
    tulipfarm_home: &Path,
    config: &LauncherConfig,
    service: &str,
    exec: &dyn Executor,
) -> bool {
    let args = build_compose_args(
        tulipfarm_home,
        config,
        &["ps", "--status", "running", "-q", service],
    );
    let result = exec.exec("docker", &args, ExecStdio::Pipe).await;
    result.code == 0 && !result.stdout.trim().is_empty()
}

const SET_POSTGRES_PASSWORD: &str = r#"echo "ALTER ROLE postgres PASSWORD :'password'" | psql -q -U postgres -v ON_ERROR_STOP=1 -v password="$POSTGRES_PASSWORD""#;

pub async fn has_database_volume(exec: &dyn Executor) -> bool {
    let name = format!("{COMPOSE_PROJECT}_postgres-data");
    let args = ["volume", "ls", "-q", "--filter", &format!("name={name}")].map(String::from);
    let result = exec.exec("docker", &args, ExecStdio::Pipe).await;
    result.code == 0 && result.stdout.lines().any(|line| line.trim() == name)
}

pub async fn adopt_database_volume(
    tulipfarm_home: &Path,
    config: &LauncherConfig,
    exec: &dyn Executor,
) -> bool {
    for subcommand in [
        &["up", "-d", "--wait", "postgres"][..],
        &["exec", "-T", "postgres", "sh", "-c", SET_POSTGRES_PASSWORD][..],
    ] {
        let args = build_compose_args(tulipfarm_home, config, subcommand);
        if exec.exec("docker", &args, ExecStdio::Inherit).await.code != 0 {
            return false;
        }
    }
    true
}

pub struct DockerCheck {
    pub ok: bool,
    pub error: Option<&'static str>,
}

pub async fn check_docker(exec: &dyn Executor) -> DockerCheck {
    let info_args = vec![
        "info".to_string(),
        "--format".to_string(),
        "{{.ServerVersion}}".to_string(),
    ];
    let info = exec.exec("docker", &info_args, ExecStdio::Pipe).await;
    if info.code != 0 {
        if info.stderr.contains("No such file or directory")
            || info.stderr.contains("not found")
            || info.stderr.contains("program not found")
        {
            return DockerCheck {
                ok: false,
                error: Some(
                    "Docker is not installed or not on PATH. Install Docker Desktop, OrbStack, or Docker Engine with Compose v2.",
                ),
            };
        }
        return DockerCheck {
            ok: false,
            error: Some(
                "Docker daemon is not running. Start Docker Desktop, OrbStack, or Colima (Linux: sudo systemctl start docker) and retry.",
            ),
        };
    }

    let compose_args = vec!["compose".to_string(), "version".to_string()];
    let compose = exec.exec("docker", &compose_args, ExecStdio::Pipe).await;
    if compose.code != 0 {
        return DockerCheck {
            ok: false,
            error: Some(
                "Docker Compose v2 plugin is required (`docker compose version` failed). Update Docker and retry.",
            ),
        };
    }

    DockerCheck {
        ok: true,
        error: None,
    }
}

pub async fn wait_for_health(
    base_url: &str,
    timeout_ms: u64,
    poll_interval_ms: u64,
    http: &dyn HttpClient,
) -> bool {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let health_url = format!("{}/v1/health", base_url.trim_end_matches('/'));
    loop {
        if let Some(resp) = http.get(&health_url, 2000).await
            && resp.is_ok()
        {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(poll_interval_ms)).await;
    }
}

pub async fn open_browser(url: &str, platform: Platform, exec: &dyn Executor) {
    match platform {
        Platform::Darwin => {
            let args = vec![url.to_string()];
            let _ = exec.exec("open", &args, ExecStdio::Pipe).await;
        }
        Platform::Win32 => {
            let args = vec![
                "/c".to_string(),
                "start".to_string(),
                String::new(),
                url.to_string(),
            ];
            let _ = exec.exec("cmd.exe", &args, ExecStdio::Pipe).await;
        }
        Platform::Linux => {
            let args = vec![url.to_string()];
            let _ = exec.exec("xdg-open", &args, ExecStdio::Pipe).await;
        }
    }
}
