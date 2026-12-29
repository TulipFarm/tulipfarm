pub mod commands;
pub mod discovery;
pub mod docker;
pub mod env_file;
pub mod home;
mod ollama;
mod release;
mod self_update;
pub mod types;
mod usage;

use std::collections::BTreeMap;
use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use commands::{
    run_auth_command, run_doctor_command, run_logs_command, run_promote_command, run_reset_command,
    run_status_command, run_stop_command, run_up_command, run_upgrade_command,
};
use types::{
    BoxFuture, CliRuntime, CommandFlags, ExecResult, ExecStdio, Executor, HttpClient, HttpResponse,
    Output, Platform, PortProber, Prompter,
};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

fn help_text() -> String {
    format!(
        "TulipFarm CLI v{VERSION}

Usage:
  tulipfarm [command] [options]

Commands:
  web, up         Start TulipFarm locally and open the browser (default)
  stop, down      Stop containers (preserves all data volumes)
  status          Show mode, URL, health, and container status
  logs [service]  Tail container logs
  auth            Re-run credential discovery and update AI providers
  ollama-setup <model>  Create a separate local model for chat (uses more memory)
  promote         Promote local single-user setup to small-team HTTPS mode
  upgrade         Update this CLI, pull latest images, restart, and upgrade workspace databases
  doctor          Check Docker, permissions, and health
  reset           Stop and delete all local data and volumes (requires --confirm)

Options:
  --port <n>            Local port for web UI (default: 3080)
  --no-open             Do not open the browser after startup
  --profiles <list>     Comma-separated Compose profiles (e.g. public-web,render)
  --yes, -y             Accept defaults without interactive prompts
  --reconfigure         Re-run credential wizard on start
  --build-from-source   Build images from local TulipFarm git checkout
  --domain <host>       Target domain for `tulipfarm promote`
  --confirm             Confirm destructive `tulipfarm reset`
  -h, --help            Show this help message
  -v, --version         Show version"
    )
}

pub struct SystemExecutor;

impl Executor for SystemExecutor {
    fn exec<'a>(
        &'a self,
        command: &'a str,
        args: &'a [String],
        stdio: ExecStdio,
    ) -> BoxFuture<'a, ExecResult> {
        Box::pin(async move {
            let mut cmd = tokio::process::Command::new(command);
            cmd.args(args);
            match stdio {
                ExecStdio::Inherit => {
                    cmd.stdin(Stdio::inherit())
                        .stdout(Stdio::inherit())
                        .stderr(Stdio::inherit());
                    match cmd.status().await {
                        Ok(status) => ExecResult {
                            code: status.code().unwrap_or(1),
                            stdout: String::new(),
                            stderr: String::new(),
                        },
                        Err(err) => ExecResult {
                            code: 1,
                            stdout: String::new(),
                            stderr: err.to_string(),
                        },
                    }
                }
                ExecStdio::Pipe => {
                    cmd.stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped());
                    match cmd.output().await {
                        Ok(output) => ExecResult {
                            code: output.status.code().unwrap_or(1),
                            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
                            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
                        },
                        Err(err) => ExecResult {
                            code: 1,
                            stdout: String::new(),
                            stderr: err.to_string(),
                        },
                    }
                }
            }
        })
    }
}

pub struct ReqwestHttpClient {
    client: reqwest::Client,
}

impl Default for ReqwestHttpClient {
    fn default() -> Self {
        Self::new()
    }
}

impl ReqwestHttpClient {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self { client }
    }
}

async fn respond(request: reqwest::RequestBuilder, timeout_ms: u64) -> Option<HttpResponse> {
    let resp = request
        .timeout(Duration::from_millis(timeout_ms))
        .send()
        .await
        .ok()?;
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    Some(HttpResponse { status, body })
}

impl HttpClient for ReqwestHttpClient {
    fn get<'a>(&'a self, url: &'a str, timeout_ms: u64) -> BoxFuture<'a, Option<HttpResponse>> {
        Box::pin(respond(self.client.get(url), timeout_ms))
    }

    fn post<'a>(
        &'a self,
        url: &'a str,
        json: String,
        timeout_ms: u64,
    ) -> BoxFuture<'a, Option<HttpResponse>> {
        let request = self
            .client
            .post(url)
            .header("Content-Type", "application/json")
            .body(json);
        Box::pin(respond(request, timeout_ms))
    }
}

pub struct TerminalPrompter;

impl TerminalPrompter {
    fn ask(label: &str) -> String {
        let mut stdout = io::stdout();
        let _ = write!(stdout, "{label}");
        let _ = stdout.flush();
        let mut line = String::new();
        let _ = io::stdin().read_line(&mut line);
        line.trim_end_matches(['\r', '\n']).to_string()
    }
}

impl Prompter for TerminalPrompter {
    fn confirm(&self, question: &str, default_yes: bool) -> bool {
        let hint = if default_yes { "[Y/n]" } else { "[y/N]" };
        let answer = Self::ask(&format!("{question} {hint} "))
            .trim()
            .to_ascii_lowercase();
        if answer.is_empty() {
            return default_yes;
        }
        answer == "y" || answer == "yes"
    }

    fn input(&self, question: &str, default_value: Option<&str>) -> String {
        let suffix = match default_value {
            Some(val) if !val.is_empty() => format!(" [{val}]"),
            _ => String::new(),
        };
        let answer = Self::ask(&format!("{question}{suffix}: "))
            .trim()
            .to_string();
        if !answer.is_empty() {
            answer
        } else {
            default_value.unwrap_or_default().to_string()
        }
    }

    fn secret(&self, question: &str) -> String {
        Self::ask(&format!("{question}: ")).trim().to_string()
    }
}

pub struct SystemPortProber;

impl PortProber for SystemPortProber {
    fn find_available_port(&self, preferred: u16) -> u16 {
        docker::find_available_port(preferred, "127.0.0.1", 100)
    }
}

pub struct StdOutput;

impl Output for StdOutput {
    fn out(&self, line: &str) {
        println!("{line}");
    }

    fn err(&self, line: &str) {
        eprintln!("{line}");
    }
}

pub fn default_runtime() -> CliRuntime {
    let env: BTreeMap<String, String> = std::env::vars().collect();
    let home_dir = env
        .get("HOME")
        .or_else(|| env.get("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let is_tty = io::stdin().is_terminal() && io::stdout().is_terminal();

    let exe = std::env::current_exe()
        .and_then(|path| path.canonicalize())
        .unwrap_or_default();

    CliRuntime {
        env,
        exe,
        home_dir,
        platform: Platform::current(),
        cwd,
        is_tty,
        exec: Arc::new(SystemExecutor),
        http: Arc::new(ReqwestHttpClient::new()),
        prompt: Arc::new(TerminalPrompter),
        ports: Arc::new(SystemPortProber),
        output: Arc::new(StdOutput),
        health_timeout_ms: 300_000,
        health_poll_interval_ms: 1_500,
    }
}

struct ParsedArgs {
    help: bool,
    version: bool,
    port_raw: Option<String>,
    no_open: bool,
    profiles_raw: Option<String>,
    yes: bool,
    reconfigure: bool,
    build_from_source: bool,
    domain: Option<String>,
    confirm: bool,
    positionals: Vec<String>,
}

fn parse_argv(argv: &[String]) -> Result<ParsedArgs, String> {
    let mut parsed = ParsedArgs {
        help: false,
        version: false,
        port_raw: None,
        no_open: false,
        profiles_raw: None,
        yes: false,
        reconfigure: false,
        build_from_source: false,
        domain: None,
        confirm: false,
        positionals: Vec::new(),
    };

    let mut i = 0;
    let mut positional_only = false;
    while i < argv.len() {
        let arg = &argv[i];
        if positional_only {
            parsed.positionals.push(arg.clone());
            i += 1;
            continue;
        }
        if arg == "--" {
            positional_only = true;
            i += 1;
            continue;
        }

        let (flag, inline_val) = match arg.split_once('=') {
            Some((k, v)) if k.starts_with("--") => (k, Some(v.to_string())),
            _ => (arg.as_str(), None),
        };

        let take_value =
            |i: &mut usize, inline: Option<String>, name: &str| -> Result<String, String> {
                if let Some(val) = inline {
                    return Ok(val);
                }
                *i += 1;
                argv.get(*i)
                    .cloned()
                    .ok_or_else(|| format!("Option '{name}' argument missing"))
            };

        match flag {
            "-h" | "--help" => parsed.help = true,
            "-v" | "--version" => parsed.version = true,
            "--no-open" => parsed.no_open = true,
            "-y" | "--yes" => parsed.yes = true,
            "--reconfigure" => parsed.reconfigure = true,
            "--build-from-source" => parsed.build_from_source = true,
            "--confirm" => parsed.confirm = true,
            "--port" => parsed.port_raw = Some(take_value(&mut i, inline_val, "--port")?),
            "--profiles" => {
                parsed.profiles_raw = Some(take_value(&mut i, inline_val, "--profiles")?)
            }
            "--domain" => parsed.domain = Some(take_value(&mut i, inline_val, "--domain")?),
            other if other.starts_with('-') => {
                return Err(format!("Unknown option '{other}'"));
            }
            other => parsed.positionals.push(other.to_string()),
        }
        i += 1;
    }

    Ok(parsed)
}

pub async fn run_cli(argv: &[String], runtime: &CliRuntime) -> i32 {
    let parsed = match parse_argv(argv) {
        Ok(p) => p,
        Err(err) => {
            runtime.output.err(&err);
            return 1;
        }
    };

    if parsed.help {
        runtime.output.out(&help_text());
        return 0;
    }
    if parsed.version {
        runtime.output.out(VERSION);
        return 0;
    }

    let port = match &parsed.port_raw {
        Some(raw) => match raw.parse::<u16>() {
            Ok(p) if p >= 1 => Some(p),
            _ => {
                runtime
                    .output
                    .err(&format!("Invalid --port value \"{raw}\"."));
                return 1;
            }
        },
        None => None,
    };

    let profiles = parsed
        .profiles_raw
        .map(|raw| {
            raw.split(',')
                .map(|item| item.trim().to_string())
                .filter(|item| !item.is_empty())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let unknown = home::unknown_profiles(&profiles);
    if !unknown.is_empty() {
        runtime.output.err(&format!(
            "Unknown Compose profiles: {}. Valid profiles: {}.",
            unknown.join(", "),
            home::COMPOSE_PROFILES.join(", ")
        ));
        return 1;
    }

    let command = parsed
        .positionals
        .first()
        .map(String::as_str)
        .unwrap_or("web");
    let sub_arg = parsed.positionals.get(1).cloned();

    let flags = CommandFlags {
        no_open: parsed.no_open,
        yes: parsed.yes,
        port,
        profiles,
        build_from_source: parsed.build_from_source,
        reconfigure: parsed.reconfigure,
        confirm: parsed.confirm,
        domain: parsed.domain,
        service: sub_arg,
    };

    match command {
        "web" | "up" => run_up_command(runtime, &flags).await,
        "stop" | "down" => run_stop_command(runtime).await,
        "status" => run_status_command(runtime).await,
        "logs" => run_logs_command(runtime, &flags).await,
        "auth" => run_auth_command(runtime, &flags).await,
        "ollama-setup" => match ollama::setup(&parsed.positionals[1..]).await {
            Ok(alias) => {
                runtime.output.out(&format!(
                    "Created {alias}. Run `tulipfarm web --reconfigure`, connect Ollama, then select {alias} in chat."
                ));
                0
            }
            Err(error) => {
                runtime.output.err(&format!("Ollama setup failed: {error}"));
                1
            }
        },
        "promote" => run_promote_command(runtime, &flags).await,
        "upgrade" => run_upgrade_command(runtime).await,
        "doctor" => run_doctor_command(runtime).await,
        "reset" => run_reset_command(runtime, &flags).await,
        other => {
            runtime.output.err(&format!(
                "Unknown command \"{other}\". Run `tulipfarm --help` for usage."
            ));
            1
        }
    }
}
