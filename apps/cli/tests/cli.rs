use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use regex::Regex;
use tempfile::TempDir;
use tulipfarm_cli::discovery::discover_host_credentials;
use tulipfarm_cli::env_file::{
    build_local_model_catalog, format_env_file, mask_secret, parse_env_file,
};
use tulipfarm_cli::run_cli;
use tulipfarm_cli::types::{
    BoxFuture, CliRuntime, DetectedLocalServer, ExecResult, ExecStdio, Executor, HttpClient,
    HttpResponse, LocalServerKind, Output, Platform, PortProber, Prompter,
};

struct SilentPrompter;

fn no_release(url: &str) -> Option<HttpResponse> {
    url.contains("/self-host-releases/").then(|| HttpResponse {
        status: 404,
        body: String::new(),
    })
}

#[test]
fn readiness_allows_slow_initial_startup() {
    assert_eq!(tulipfarm_cli::default_runtime().health_timeout_ms, 300_000);
}

#[tokio::test]
async fn first_pull_retries_until_healthy_then_reuses_cache() -> Result<(), std::io::Error> {
    let home = TempDir::new()?;
    let starts = Arc::new(Mutex::new(Vec::new()));
    let calls = starts.clone();
    let mut runtime = CliRuntime {
        home_dir: home.path().into(),
        env: BTreeMap::new(),
        cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        is_tty: false,
        exec: Arc::new(FnExecutor {
            f: move |_, args, _| {
                let mut code = 0;
                if let Some(index) = args.iter().position(|a| a == "up")
                    && let Ok(mut log) = calls.lock()
                {
                    log.push(args[index..].join(" "));
                    code = i32::from(log.len() == 1);
                }
                ExecResult {
                    code,
                    stdout: "27.0.0".into(),
                    stderr: String::new(),
                }
            },
        }),
        http: Arc::new(FnHttp { f: no_release }),
        ports: Arc::new(FnPortProber { f: |p| p }),
        output: Arc::new(RecordingOutput::new()),
        health_timeout_ms: 10,
        health_poll_interval_ms: 1,
        ..tulipfarm_cli::default_runtime()
    };
    let mut args = s(&["web", "--no-open", "--yes"]);
    assert_eq!(run_cli(&args, &runtime).await, 1);
    assert_eq!(run_cli(&args, &runtime).await, 1);
    runtime.http = Arc::new(FnHttp {
        f: |url| {
            no_release(url).or_else(|| {
                Some(HttpResponse {
                    status: 200,
                    body: "ok".into(),
                })
            })
        },
    });
    assert_eq!(run_cli(&args, &runtime).await, 0);
    assert_eq!(run_cli(&args, &runtime).await, 0);
    args.push("--build-from-source".into());
    assert_eq!(run_cli(&args, &runtime).await, 0);
    assert_eq!(
        starts.lock().unwrap_or_else(|e| e.into_inner()).as_slice(),
        [
            "up -d --pull always",
            "up -d --pull always",
            "up -d --pull always",
            "up -d --pull missing",
            "up -d --build",
        ]
    );
    Ok(())
}

#[test]
fn ollama_setup_requires_one_explicit_model() -> Result<(), std::io::Error> {
    for args in [vec!["ollama-setup"], vec!["ollama-setup", "one", "two"]] {
        let result = std::process::Command::new(env!("CARGO_BIN_EXE_tulipfarm"))
            .args(args)
            .output()?;
        assert!(!result.status.success());
        assert!(String::from_utf8_lossy(&result.stderr).contains("ollama-setup <model>"));
    }
    Ok(())
}

impl Prompter for SilentPrompter {
    fn confirm(&self, _question: &str, default_yes: bool) -> bool {
        default_yes
    }
    fn input(&self, _question: &str, default_value: Option<&str>) -> String {
        default_value.unwrap_or_default().to_string()
    }
    fn secret(&self, _question: &str) -> String {
        String::new()
    }
}

struct RecordingOutput {
    lines: Mutex<Vec<String>>,
}

impl RecordingOutput {
    fn new() -> Self {
        Self {
            lines: Mutex::new(Vec::new()),
        }
    }

    fn snapshot(&self) -> Vec<String> {
        self.lines.lock().map(|g| g.clone()).unwrap_or_default()
    }
}

impl Output for RecordingOutput {
    fn out(&self, line: &str) {
        if let Ok(mut guard) = self.lines.lock() {
            guard.push(line.to_string());
        }
    }
    fn err(&self, line: &str) {
        if let Ok(mut guard) = self.lines.lock() {
            guard.push(line.to_string());
        }
    }
}

struct FnExecutor<F>
where
    F: Fn(&str, &[String], ExecStdio) -> ExecResult + Send + Sync,
{
    f: F,
}

impl<F> Executor for FnExecutor<F>
where
    F: Fn(&str, &[String], ExecStdio) -> ExecResult + Send + Sync,
{
    fn exec<'a>(
        &'a self,
        command: &'a str,
        args: &'a [String],
        stdio: ExecStdio,
    ) -> BoxFuture<'a, ExecResult> {
        let res = (self.f)(command, args, stdio);
        Box::pin(async move { res })
    }
}

struct FnHttp<F>
where
    F: Fn(&str) -> Option<HttpResponse> + Send + Sync,
{
    f: F,
}

impl<F> HttpClient for FnHttp<F>
where
    F: Fn(&str) -> Option<HttpResponse> + Send + Sync,
{
    fn get<'a>(&'a self, url: &'a str, _timeout_ms: u64) -> BoxFuture<'a, Option<HttpResponse>> {
        let res = (self.f)(url);
        Box::pin(async move { res })
    }

    fn post<'a>(
        &'a self,
        url: &'a str,
        json: String,
        _timeout_ms: u64,
    ) -> BoxFuture<'a, Option<HttpResponse>> {
        let res = (self.f)(&format!("POST {url} {json}"));
        Box::pin(async move { res })
    }
}

struct FnPortProber<F>
where
    F: Fn(u16) -> u16 + Send + Sync,
{
    f: F,
}

impl<F> PortProber for FnPortProber<F>
where
    F: Fn(u16) -> u16 + Send + Sync,
{
    fn find_available_port(&self, preferred: u16) -> u16 {
        (self.f)(preferred)
    }
}

fn s(slice: &[&str]) -> Vec<String> {
    slice.iter().map(|v| (*v).to_string()).collect()
}

#[test]
fn mask_secret_and_env_file_round_trip_preserve_values() {
    assert_eq!(mask_secret("sk-ant-api03-abcdefgh1234"), "sk-ant...1234");
    assert_eq!(mask_secret("short"), "****");

    let mut entries = BTreeMap::new();
    entries.insert("SIMPLE".to_string(), Some("abc123".to_string()));
    entries.insert(
        "JSON_VAL".to_string(),
        Some("{\"version\":1,\"models\":[]}".to_string()),
    );
    entries.insert("EMPTY".to_string(), Some(String::new()));
    entries.insert("MISSING".to_string(), None);

    let formatted = format_env_file(&entries);
    let parsed = parse_env_file(&formatted);
    assert_eq!(parsed.get("SIMPLE").map(String::as_str), Some("abc123"));
    assert_eq!(
        parsed.get("JSON_VAL").map(String::as_str),
        Some("{\"version\":1,\"models\":[]}")
    );
    assert!(!parsed.contains_key("EMPTY"));
    assert!(!parsed.contains_key("MISSING"));
}

#[test]
fn build_local_model_catalog_emits_valid_unmetered_catalog() {
    let built = build_local_model_catalog(&[DetectedLocalServer {
        kind: LocalServerKind::Ollama,
        label: "Ollama",
        port: 11434,
        endpoint_host: "host.docker.internal".to_string(),
        models: vec![
            "llama3.2:latest".to_string(),
            "qwen2.5-coder:7b".to_string(),
        ],
    }]);

    let parsed: serde_json::Value =
        serde_json::from_str(&built.model_catalog_json).unwrap_or(serde_json::Value::Null);
    assert_eq!(parsed["version"], 1);
    let provider = &parsed["providers"]["local-ollama"];
    assert!(provider.get("endpoint").is_none());
    assert_eq!(provider["endpointEnv"], "LOCAL_OLLAMA_BASE_URL");
    assert_eq!(
        built.provider_env["LOCAL_OLLAMA_BASE_URL"],
        "http://host.docker.internal:11434/v1/"
    );
    let models = parsed["models"].as_array().cloned().unwrap_or_default();
    assert_eq!(models.len(), 2);
    for model in &models {
        for key in ["maxInputTokens", "maxOutputTokens"] {
            assert!(model["limits"][key].as_u64().is_some_and(|n| n > 0));
        }
    }
    assert_eq!(models[0]["default"], true);
    assert_eq!(models[0]["pricing"], "unmetered");
    assert_eq!(
        built.model_endpoint_hosts,
        "host.docker.internal:11434;http"
    );
    assert_eq!(
        built
            .provider_env
            .get("LOCAL_OLLAMA_API_KEY")
            .map(String::as_str),
        Some("local-no-key-required")
    );
}

#[tokio::test]
async fn discover_host_credentials_detects_keys_gh_without_token_codex_and_ollama() {
    let Ok(fake_home) = TempDir::new() else {
        return;
    };
    let codex_dir = fake_home.path().join(".codex");
    assert!(fs::create_dir_all(&codex_dir).is_ok());
    assert!(
        fs::write(
            codex_dir.join("auth.json"),
            r#"{"refresh_token":"never-read"}"#
        )
        .is_ok()
    );

    let exec_calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let exec_calls_clone = Arc::clone(&exec_calls);
    let exec = FnExecutor {
        f: move |cmd, args, _stdio| {
            if let Ok(mut guard) = exec_calls_clone.lock() {
                guard.push(format!("{cmd} {}", args.join(" ")));
            }
            if cmd == "gh"
                && args.first().map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("status")
            {
                return ExecResult {
                    code: 0,
                    stdout: "Logged in to github.com account octocat (keyring)".to_string(),
                    stderr: String::new(),
                };
            }
            ExecResult {
                code: 1,
                stdout: String::new(),
                stderr: String::new(),
            }
        },
    };
    let http = FnHttp {
        f: |url| {
            if url.ends_with(":11434/api/version") {
                return Some(HttpResponse {
                    status: 200,
                    body: r#"{"version":"0.6.0"}"#.to_string(),
                });
            }
            if url.ends_with(":11434/api/tags") {
                return Some(HttpResponse {
                    status: 200,
                    body: r#"{"models":[{"name":"llama3.2:latest"}]}"#.to_string(),
                });
            }
            None
        },
    };

    let mut env = BTreeMap::new();
    env.insert(
        "ANTHROPIC_API_KEY".to_string(),
        "sk-ant-api03-secret9999".to_string(),
    );

    let report = discover_host_credentials(&env, fake_home.path(), &exec, &http).await;
    assert_eq!(report.api_keys.len(), 1);
    assert_eq!(report.api_keys[0].masked, "sk-ant...9999");
    assert!(report.copilot.available);
    assert_eq!(report.copilot.account.as_deref(), Some("octocat"));
    let recorded = exec_calls.lock().map(|g| g.clone()).unwrap_or_default();
    assert!(!recorded.iter().any(|c| c == "gh auth token"));
    assert!(report.codex_hint);
    assert_eq!(report.local_servers.len(), 1);
    assert_eq!(report.local_servers[0].models, vec!["llama3.2:latest"]);
}

#[tokio::test]
async fn web_promote_and_reset_manage_home_with_0600_secrets_and_preserve_volumes() {
    let Ok(fake_home) = TempDir::new() else {
        return;
    };
    let docker_commands = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
    let docker_commands_clone = Arc::clone(&docker_commands);
    let output = Arc::new(RecordingOutput::new());

    let mut env = BTreeMap::new();
    env.insert(
        "ANTHROPIC_API_KEY".to_string(),
        "sk-ant-api03-testkey1234".to_string(),
    );

    let runtime = CliRuntime {
        exe: PathBuf::new(),
        env,
        home_dir: fake_home.path().to_path_buf(),
        platform: Platform::Linux,
        cwd: PathBuf::from("."),
        is_tty: false,
        exec: Arc::new(FnExecutor {
            f: move |cmd, args, _stdio| {
                if cmd == "docker" {
                    if let Ok(mut guard) = docker_commands_clone.lock() {
                        guard.push(args.to_vec());
                    }
                    return ExecResult {
                        code: 0,
                        stdout: "27.0.0".to_string(),
                        stderr: String::new(),
                    };
                }
                ExecResult {
                    code: 1,
                    stdout: String::new(),
                    stderr: String::new(),
                }
            },
        }),
        http: Arc::new(FnHttp {
            f: |url| {
                if url.ends_with("/v1/health") {
                    return Some(HttpResponse {
                        status: 200,
                        body: "ok".to_string(),
                    });
                }
                no_release(url)
            },
        }),
        prompt: Arc::new(SilentPrompter),
        ports: Arc::new(FnPortProber { f: |p| p }),
        output: output.clone(),
        health_timeout_ms: 5_000,
        health_poll_interval_ms: 10,
    };

    let up_code = run_cli(
        &s(&["web", "--yes", "--no-open", "--port", "3099"]),
        &runtime,
    )
    .await;
    assert_eq!(up_code, 0);

    let tf_home = fake_home.path().join(".tulipfarm");
    let env_path = tf_home.join(".env");
    assert!(env_path.exists());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&env_path)
            .map(|m| m.permissions().mode() & 0o777)
            .unwrap_or(0);
        assert_eq!(mode, 0o600);
    }

    let initial_env_raw = fs::read_to_string(&env_path).unwrap_or_default();
    let initial_env = parse_env_file(&initial_env_raw);
    assert_eq!(
        initial_env.get("TULIPFARM_LOCAL_MODE").map(String::as_str),
        Some("true")
    );
    assert_eq!(
        initial_env
            .get("TULIPFARM_SITE_ADDRESS")
            .map(String::as_str),
        Some(":80")
    );
    assert_eq!(
        initial_env.get("TULIPFARM_PUBLIC_URL").map(String::as_str),
        Some("http://127.0.0.1:3099")
    );
    assert_eq!(
        initial_env.get("ANTHROPIC_API_KEY").map(String::as_str),
        Some("sk-ant-api03-testkey1234")
    );
    assert!(initial_env.contains_key("POSTGRES_PASSWORD"));

    let compose_source = fs::read_to_string(tf_home.join("compose.yaml")).unwrap_or_default();
    if let Ok(re) = Regex::new(r"\$\{([A-Z0-9_]+):\?") {
        for cap in re.captures_iter(&compose_source) {
            if let Some(m) = cap.get(1) {
                let key = m.as_str();
                assert!(
                    initial_env.get(key).is_some_and(|v| !v.is_empty()),
                    "Missing required compose env var: {key}"
                );
            }
        }
    }

    let local_override =
        fs::read_to_string(tf_home.join("compose.override.yaml")).unwrap_or_default();
    assert!(local_override.contains("127.0.0.1:3099:80"));
    assert!(local_override.contains("127.0.0.1:1455:1455"));

    let promote_code = run_cli(
        &s(&["promote", "--domain", "app.acme.com", "--yes"]),
        &runtime,
    )
    .await;
    assert_eq!(promote_code, 0);

    let promoted_env_raw = fs::read_to_string(&env_path).unwrap_or_default();
    let promoted_env = parse_env_file(&promoted_env_raw);
    assert_eq!(
        promoted_env.get("TULIPFARM_LOCAL_MODE").map(String::as_str),
        Some("false")
    );
    assert_eq!(
        promoted_env
            .get("TULIPFARM_SITE_ADDRESS")
            .map(String::as_str),
        Some("app.acme.com")
    );
    assert_eq!(
        promoted_env.get("TULIPFARM_PUBLIC_URL").map(String::as_str),
        Some("https://app.acme.com")
    );
    assert_eq!(
        promoted_env.get("POSTGRES_PASSWORD"),
        initial_env.get("POSTGRES_PASSWORD")
    );
    assert_eq!(
        promoted_env.get("BETTER_AUTH_SECRET"),
        initial_env.get("BETTER_AUTH_SECRET")
    );

    let team_override =
        fs::read_to_string(tf_home.join("compose.override.yaml")).unwrap_or_default();
    assert!(team_override.contains("80:80"));
    assert!(team_override.contains("443:443"));

    let status_code = run_cli(&s(&["status"]), &runtime).await;
    assert_eq!(status_code, 0);

    let doctor_code = run_cli(&s(&["doctor"]), &runtime).await;
    assert_eq!(doctor_code, 0);

    let blocked_reset = run_cli(&s(&["reset"]), &runtime).await;
    assert_eq!(blocked_reset, 1);
    assert!(tf_home.exists());

    let confirmed_reset = run_cli(&s(&["reset", "--confirm"]), &runtime).await;
    assert_eq!(confirmed_reset, 0);
    assert!(!tf_home.exists());

    let cmds = docker_commands
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    assert!(
        cmds.iter()
            .any(|args| args.iter().any(|a| a == "down") && args.iter().any(|a| a == "-v"))
    );
}

#[tokio::test]
async fn web_auto_selects_free_ports_when_3080_or_8233_in_use() {
    let Ok(fake_home) = TempDir::new() else {
        return;
    };
    let output = Arc::new(RecordingOutput::new());

    let runtime = CliRuntime {
        exe: PathBuf::new(),
        env: BTreeMap::new(),
        home_dir: fake_home.path().to_path_buf(),
        platform: Platform::Linux,
        cwd: PathBuf::from("."),
        is_tty: false,
        exec: Arc::new(FnExecutor {
            f: |cmd, args, _stdio| {
                if cmd == "docker" {
                    if args.iter().any(|a| a == "ps") {
                        return ExecResult {
                            code: 0,
                            stdout: String::new(),
                            stderr: String::new(),
                        };
                    }
                    return ExecResult {
                        code: 0,
                        stdout: "27.0.0".to_string(),
                        stderr: String::new(),
                    };
                }
                ExecResult {
                    code: 1,
                    stdout: String::new(),
                    stderr: String::new(),
                }
            },
        }),
        http: Arc::new(FnHttp {
            f: |url| {
                if url == "http://127.0.0.1:3081/v1/health" {
                    return Some(HttpResponse {
                        status: 200,
                        body: "ok".to_string(),
                    });
                }
                no_release(url)
            },
        }),
        prompt: Arc::new(SilentPrompter),
        ports: Arc::new(FnPortProber {
            f: |preferred| match preferred {
                3080 => 3081,
                8233 => 8234,
                other => other,
            },
        }),
        output: output.clone(),
        health_timeout_ms: 5_000,
        health_poll_interval_ms: 10,
    };

    let code = run_cli(&s(&["web", "--yes", "--no-open"]), &runtime).await;
    assert_eq!(code, 0);

    let tf_home = fake_home.path().join(".tulipfarm");
    let env_raw = fs::read_to_string(tf_home.join(".env")).unwrap_or_default();
    let env_parsed = parse_env_file(&env_raw);
    assert_eq!(
        env_parsed.get("TULIPFARM_PUBLIC_URL").map(String::as_str),
        Some("http://127.0.0.1:3081")
    );
    assert_eq!(
        env_parsed.get("TEMPORAL_UI_PORT").map(String::as_str),
        Some("8234")
    );

    let override_yaml =
        fs::read_to_string(tf_home.join("compose.override.yaml")).unwrap_or_default();
    assert!(override_yaml.contains("127.0.0.1:3081:80"));

    let logs = output.snapshot();
    assert!(
        logs.iter()
            .any(|line| line.contains("Port 3080 is in use; using 3081."))
    );
    assert!(
        logs.iter()
            .any(|line| line.contains("Temporal UI port 8233 is in use; using 8234."))
    );
}

#[tokio::test]
async fn help_version_invalid_port_and_unknown_command() {
    let Ok(fake_home) = TempDir::new() else {
        return;
    };
    let output = Arc::new(RecordingOutput::new());
    let runtime = CliRuntime {
        exe: PathBuf::new(),
        env: BTreeMap::new(),
        home_dir: fake_home.path().to_path_buf(),
        platform: Platform::Linux,
        cwd: PathBuf::from("."),
        is_tty: false,
        exec: Arc::new(FnExecutor {
            f: |_, _, _| ExecResult {
                code: 1,
                stdout: String::new(),
                stderr: String::new(),
            },
        }),
        http: Arc::new(FnHttp { f: |_| None }),
        prompt: Arc::new(SilentPrompter),
        ports: Arc::new(FnPortProber { f: |p| p }),
        output: output.clone(),
        health_timeout_ms: 100,
        health_poll_interval_ms: 10,
    };

    assert_eq!(run_cli(&s(&["--help"]), &runtime).await, 0);
    assert_eq!(run_cli(&s(&["--version"]), &runtime).await, 0);
    assert_eq!(run_cli(&s(&["--port", "0"]), &runtime).await, 1);
    assert_eq!(run_cli(&s(&["--port", "abc"]), &runtime).await, 1);
    assert_eq!(run_cli(&s(&["nope"]), &runtime).await, 1);

    let logs = output.snapshot();
    assert!(logs.iter().any(|l| l.contains("TulipFarm CLI v")));
    assert!(
        logs.iter()
            .any(|l| l.contains("Invalid --port value \"0\"."))
    );
    assert!(logs.iter().any(|l| l.contains("Unknown command \"nope\".")));
}

struct Stack {
    _home: TempDir,
    dir: PathBuf,
    calls: Arc<Mutex<Vec<String>>>,
    failing: Arc<Mutex<Option<&'static str>>>,
    healthy: Arc<AtomicBool>,
    release: Arc<Mutex<Option<HttpResponse>>>,
    runtime: CliRuntime,
}

impl Stack {
    fn new() -> Result<Self, std::io::Error> {
        let home = TempDir::new()?;
        let calls = Arc::new(Mutex::new(Vec::new()));
        let failing = Arc::new(Mutex::new(None::<&'static str>));
        let healthy = Arc::new(AtomicBool::new(true));
        let release = Arc::new(Mutex::new(no_release("/self-host-releases/")));
        let runtime = CliRuntime {
            home_dir: home.path().into(),
            env: BTreeMap::new(),
            cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            is_tty: false,
            exec: Arc::new(FnExecutor {
                f: {
                    let (calls, failing) = (calls.clone(), failing.clone());
                    move |command, args, _| {
                        let line = args.join(" ");
                        if command == "docker"
                            && let Ok(mut log) = calls.lock()
                        {
                            log.push(line.clone());
                        }
                        let failed = failing
                            .lock()
                            .is_ok_and(|f| f.is_some_and(|part| line.contains(part)));
                        ExecResult {
                            code: if failed { 7 } else { 0 },
                            stdout: "27.0.0".into(),
                            stderr: String::new(),
                        }
                    }
                },
            }),
            http: Arc::new(FnHttp {
                f: {
                    let (calls, healthy, release) =
                        (calls.clone(), healthy.clone(), release.clone());
                    move |url| {
                        if no_release(url).is_some() {
                            return release.lock().ok().and_then(|r| r.clone());
                        }
                        if url.starts_with("POST ") {
                            if let Ok(mut log) = calls.lock() {
                                log.push(url.to_string());
                            }
                            return None;
                        }
                        if url.ends_with("/v1/health")
                            && let Ok(mut log) = calls.lock()
                        {
                            log.push(format!("GET {url}"));
                        }
                        healthy.load(Ordering::SeqCst).then(|| HttpResponse {
                            status: 200,
                            body: "ok".into(),
                        })
                    }
                },
            }),
            prompt: Arc::new(SilentPrompter),
            ports: Arc::new(FnPortProber { f: |p| p }),
            health_timeout_ms: 10,
            health_poll_interval_ms: 1,
            ..tulipfarm_cli::default_runtime()
        };
        Ok(Self {
            dir: home.path().join(".tulipfarm"),
            _home: home,
            calls,
            failing,
            healthy,
            release,
            runtime,
        })
    }

    fn publish(&self, response: Option<HttpResponse>) {
        if let Ok(mut release) = self.release.lock() {
            *release = response;
        }
    }

    fn compose(&self) -> String {
        fs::read_to_string(self.dir.join("compose.yaml")).unwrap_or_default()
    }

    fn fail_when(&self, part: Option<&'static str>) {
        if let Ok(mut failing) = self.failing.lock() {
            *failing = part;
        }
    }

    async fn run(&mut self, args: &[&str]) -> (i32, String, Vec<String>) {
        let output = Arc::new(RecordingOutput::new());
        self.runtime.output = output.clone();
        if let Ok(mut calls) = self.calls.lock() {
            calls.clear();
        }
        let code = run_cli(&s(args), &self.runtime).await;
        let calls = self.calls.lock().map(|c| c.clone()).unwrap_or_default();
        (code, output.snapshot().join("\n"), calls)
    }

    fn env(&self) -> BTreeMap<String, String> {
        parse_env_file(&fs::read_to_string(self.dir.join(".env")).unwrap_or_default())
    }
}

fn position(calls: &[String], part: &str) -> Option<usize> {
    calls.iter().position(|call| call.contains(part))
}

#[tokio::test]
async fn upgrade_succeeds_only_after_the_api_is_healthy() -> Result<(), std::io::Error> {
    for source in [&[][..], &["--build-from-source"][..]] {
        let mut stack = Stack::new()?;
        let start = [&["web", "--yes", "--no-open"][..], source].concat();
        assert_eq!(stack.run(&start).await.0, 0);

        stack.healthy.store(false, Ordering::SeqCst);
        let (code, output, calls) = stack.run(&["upgrade"]).await;
        assert!(position(&calls, " up -d").is_some());
        assert_eq!(code, 1, "{output}");
        assert!(output.contains("http://127.0.0.1:3080/v1/health"));
        assert!(output.contains("tulipfarm logs api"));
        assert!(!output.contains("successfully"));

        stack.healthy.store(true, Ordering::SeqCst);
        let (code, output, calls) = stack.run(&["upgrade"]).await;
        assert_eq!(code, 0, "{output}");
        assert!(output.contains("upgraded successfully"));
        assert!(position(&calls, " up -d") < position(&calls, "GET "));
    }
    Ok(())
}

#[tokio::test]
async fn upgrade_rolls_out_workspace_databases_once_healthy() -> Result<(), std::io::Error> {
    const ROLLOUT: &str = "run --rm -T --entrypoint node setup --env-file=/setup/storage-worker.env apps/database/src/cli.ts workspace-rollout --env local";
    let mut stack = Stack::new()?;
    assert_eq!(stack.run(&["web", "--yes", "--no-open"]).await.0, 0);

    stack.healthy.store(false, Ordering::SeqCst);
    let (_, _, calls) = stack.run(&["upgrade"]).await;
    assert_eq!(position(&calls, "workspace-rollout"), None);

    stack.healthy.store(true, Ordering::SeqCst);
    stack.fail_when(Some("workspace-rollout"));
    let (code, output, calls) = stack.run(&["upgrade"]).await;
    assert_eq!(code, 7, "{output}");
    assert!(position(&calls, "GET ") < position(&calls, ROLLOUT));
    assert!(output.contains("workspace databases"));
    assert!(output.contains("Run `tulipfarm upgrade` again"));
    assert!(!output.contains("successfully"));

    stack.fail_when(None);
    for _ in 0..2 {
        let (code, output, calls) = stack.run(&["upgrade"]).await;
        assert_eq!(code, 0, "{output}");
        assert!(position(&calls, ROLLOUT).is_some());
        assert!(output.contains("upgraded successfully"));
    }
    Ok(())
}

struct ScriptedPrompter {
    answers: BTreeMap<&'static str, &'static str>,
    asked: Mutex<Vec<String>>,
}

impl ScriptedPrompter {
    fn new(answers: &[(&'static str, &'static str)]) -> Arc<Self> {
        Arc::new(Self {
            answers: answers.iter().copied().collect(),
            asked: Mutex::new(Vec::new()),
        })
    }

    fn answer(&self, question: &str) -> Option<String> {
        if let Ok(mut asked) = self.asked.lock() {
            asked.push(question.to_string());
        }
        self.answers
            .iter()
            .find(|(part, _)| question.starts_with(**part))
            .map(|(_, answer)| (*answer).to_string())
    }
}

impl Prompter for ScriptedPrompter {
    fn confirm(&self, _question: &str, default_yes: bool) -> bool {
        default_yes
    }
    fn input(&self, question: &str, default_value: Option<&str>) -> String {
        self.answer(question)
            .unwrap_or_else(|| default_value.unwrap_or_default().to_string())
    }
    fn secret(&self, question: &str) -> String {
        self.answer(question).unwrap_or_default()
    }
}

const PROMOTE: [&str; 3] = ["promote", "--domain", "farm.example.com"];
const SMTP_ANSWERS: [(&str, &str); 4] = [
    ("Email delivery", "smtp"),
    ("SMTP_HOST", "smtp.example.com"),
    ("SMTP_USER", "mailer"),
    ("SMTP_PASSWORD", "pa$HOME\\n\"x'"),
];

async fn promotable(answers: &[(&'static str, &'static str)]) -> Result<Stack, std::io::Error> {
    let mut stack = Stack::new()?;
    assert_eq!(stack.run(&["web", "--yes", "--no-open"]).await.0, 0);
    stack.runtime.is_tty = true;
    stack.runtime.prompt = ScriptedPrompter::new(answers);
    Ok(stack)
}

#[tokio::test]
async fn promote_saves_the_smtp_settings_the_worker_reads() -> Result<(), std::io::Error> {
    let mut stack = promotable(&SMTP_ANSWERS).await?;
    let before = stack.env();
    let (code, output, _) = stack.run(&PROMOTE).await;
    assert_eq!(code, 0, "{output}");
    let env = stack.env();
    for (name, value) in [
        ("EMAIL_PROVIDER", "smtp"),
        ("SMTP_HOST", "smtp.example.com"),
        ("SMTP_PORT", "587"),
        ("SMTP_USER", "mailer"),
        ("SMTP_PASSWORD", "pa$HOME\\n\"x'"),
        ("SMTP_FROM_ADDRESS", "noreply@farm.example.com"),
    ] {
        assert_eq!(env.get(name).map(String::as_str), Some(value), "{name}");
    }

    let compose = fs::read_to_string(stack.dir.join("compose.yaml"))?;
    let (_, worker) = compose.split_once("\n  worker:\n").unwrap_or_default();
    let (worker, _) = worker
        .split_once("\n  storage-worker:\n")
        .unwrap_or_default();
    for name in env.keys().filter(|name| !before.contains_key(*name)) {
        assert!(worker.contains(&format!("{name}: ${{{name}")), "{name}");
    }

    let raw = fs::read_to_string(stack.dir.join(".env"))?;
    assert!(raw.contains(r#"SMTP_PASSWORD="pa\$HOME\\n\"x'""#), "{raw}");
    Ok(())
}

#[tokio::test]
async fn promote_refuses_email_settings_that_cannot_send() -> Result<(), std::io::Error> {
    for (question, answer, message) in [
        ("Email delivery", "resend", "smtp or skip"),
        ("SMTP_HOST", "", "SMTP_HOST"),
        ("SMTP_PORT", "70000", "SMTP_PORT"),
        ("SMTP_PASSWORD", "", "SMTP_USER and SMTP_PASSWORD"),
        ("SMTP_FROM_ADDRESS", "Farm <a@b.test>", "SMTP_FROM_ADDRESS"),
    ] {
        let mut answers = SMTP_ANSWERS.to_vec();
        answers.retain(|(name, _)| *name != question);
        answers.push((question, answer));
        let mut stack = promotable(&answers).await?;
        let before = stack.env();
        let (code, output, calls) = stack.run(&PROMOTE).await;
        assert_eq!(code, 1, "{question}: {output}");
        assert!(output.contains(message), "{output}");
        assert_eq!(stack.env(), before);
        assert_eq!(position(&calls, " up -d"), None);
    }

    let mut stack = promotable(&[("Email delivery", "skip")]).await?;
    assert_eq!(stack.run(&PROMOTE).await.0, 0);
    assert!(!stack.env().contains_key("EMAIL_PROVIDER"));
    Ok(())
}

#[tokio::test]
async fn saved_smtp_settings_move_to_the_names_the_worker_reads() -> Result<(), std::io::Error> {
    let old = "SMTP_HOST=smtp.example.com\nSMTP_PORT=587\nSMTP_USER=mailer\nSMTP_PASS=\"pa$HOME\"\nEMAIL_FROM=\"Farm <noreply@farm.example.com>\"\n";
    for command in [
        &["upgrade"][..],
        &["web", "--yes", "--no-open"],
        &["promote", "--domain", "farm.example.com", "--yes"],
    ] {
        let mut stack = promotable(&[]).await?;
        let path = stack.dir.join(".env");
        let base = fs::read_to_string(&path)?;
        fs::write(&path, format!("{base}{old}"))?;
        let (code, output, _) = stack.run(command).await;
        assert_eq!(code, 0, "{output}");
        let env = stack.env();
        for (name, value) in [
            ("EMAIL_PROVIDER", Some("smtp")),
            ("SMTP_PASSWORD", Some("pa$HOME")),
            ("SMTP_FROM_ADDRESS", Some("noreply@farm.example.com")),
            ("SMTP_PASS", None),
            ("EMAIL_FROM", None),
        ] {
            assert_eq!(env.get(name).map(String::as_str), value, "{name}");
        }

        fs::write(
            &path,
            format!("{base}{old}SMTP_PASSWORD=new\nSMTP_FROM_ADDRESS=new@farm.example.com\n"),
        )?;
        assert_eq!(stack.run(command).await.0, 0);
        let env = stack.env();
        assert_eq!(env.get("SMTP_PASSWORD").map(String::as_str), Some("new"));
        assert_eq!(
            env.get("SMTP_FROM_ADDRESS").map(String::as_str),
            Some("new@farm.example.com")
        );
    }

    let mut stack = promotable(&[]).await?;
    let path = stack.dir.join(".env");
    let base = fs::read_to_string(&path)?;
    for saved in [
        "RESEND_API_KEY=re_1\nEMAIL_FROM=a@b.test\n",
        "SMTP_HOST=smtp.example.com\nSMTP_PASS=\nEMAIL_FROM=\n",
    ] {
        fs::write(&path, format!("{base}{saved}"))?;
        assert_eq!(stack.run(&["upgrade"]).await.0, 0);
        let env = stack.env();
        assert!(
            !env.contains_key("EMAIL_PROVIDER") && !env.contains_key("SMTP_FROM_ADDRESS"),
            "{saved}"
        );
    }
    Ok(())
}

fn saved_profiles(stack: &Stack) -> Result<Vec<String>, std::io::Error> {
    let raw = fs::read_to_string(stack.dir.join("config.json"))?;
    let config: tulipfarm_cli::types::LauncherConfig = serde_json::from_str(&raw)?;
    Ok(config.profiles)
}

#[tokio::test]
async fn profile_names_match_compose_and_unknown_ones_are_refused() -> Result<(), std::io::Error> {
    let mut stack = Stack::new()?;
    let (code, output, calls) = stack
        .run(&[
            "web",
            "--yes",
            "--no-open",
            "--profiles",
            "render,search,browser",
        ])
        .await;
    assert_eq!(code, 1, "{output}");
    assert!(calls.is_empty());
    assert!(!stack.dir.exists());
    assert!(output.contains("search, browser"));

    let compose = include_str!("../../../self-host/compose.yaml");
    let defined: BTreeSet<&str> = compose
        .lines()
        .filter_map(|line| line.trim().strip_prefix("profiles: ["))
        .flat_map(|list| list.trim_end_matches(']').split(','))
        .map(str::trim)
        .collect();
    let (_, listed) = output.split_once("Valid profiles: ").unwrap_or_default();
    let listed: BTreeSet<&str> = listed.trim().trim_end_matches('.').split(", ").collect();
    assert_eq!(listed, defined);

    let (_, help, _) = stack.run(&["--help"]).await;
    let (_, examples) = help
        .split_once("Compose profiles (e.g. ")
        .unwrap_or_default();
    let (examples, _) = examples.split_once(')').unwrap_or_default();
    for name in examples.split(',') {
        assert!(defined.contains(name), "{name}");
    }
    Ok(())
}

#[tokio::test]
async fn saved_unknown_profiles_are_dropped_with_a_message() -> Result<(), std::io::Error> {
    for command in [
        &["web", "--yes", "--no-open"][..],
        &["upgrade"],
        &["promote", "--domain", "farm.example.com", "--yes"],
    ] {
        let mut stack = Stack::new()?;
        assert_eq!(stack.run(&["web", "--yes", "--no-open"]).await.0, 0);
        let path = stack.dir.join("config.json");
        let saved = fs::read_to_string(&path)?;
        fs::write(
            &path,
            saved.replace("\"temporal\"", "\"temporal\", \"search\", \"render\""),
        )?;
        let (code, output, calls) = stack.run(command).await;
        assert_eq!(code, 0, "{output}");
        assert!(output.contains("Ignoring unknown Compose profiles: search."));
        assert_eq!(saved_profiles(&stack)?, ["temporal", "render"]);
        assert!(position(&calls, "--profile search").is_none());
    }
    Ok(())
}

#[tokio::test]
async fn public_web_profile_connects_agents_to_its_services() -> Result<(), std::io::Error> {
    let start = ["web", "--yes", "--no-open", "--profiles"];
    let endpoints = |stack: &Stack| {
        let env = stack.env();
        ["HUNTSMAN_ENDPOINT", "SEARXNG_ENDPOINT"].map(|name| env.get(name).cloned())
    };
    let bundled = [
        Some("http://huntsman:8080".to_string()),
        Some("http://searxng:8080".to_string()),
    ];
    let mut stack = Stack::new()?;
    let public_web = [&start[..], &["public-web"]].concat();
    assert_eq!(stack.run(&public_web).await.0, 0);
    assert_eq!(endpoints(&stack), bundled);

    let render = [&start[..], &["render"]].concat();
    assert_eq!(stack.run(&render).await.0, 0);
    assert_eq!(endpoints(&stack), [None, None]);

    let path = stack.dir.join(".env");
    let base = fs::read_to_string(&path)?;
    fs::write(
        &path,
        format!("{base}HUNTSMAN_ENDPOINT=https://pages.example.com\n"),
    )?;
    assert_eq!(stack.run(&public_web).await.0, 0);
    let own = Some("https://pages.example.com".to_string());
    assert_eq!(endpoints(&stack), [own.clone(), bundled[1].clone()]);
    assert_eq!(stack.run(&render).await.0, 0);
    assert_eq!(endpoints(&stack), [own, None]);

    assert_eq!(stack.run(&public_web).await.0, 0);
    fs::write(&path, &base)?;
    assert_eq!(stack.run(&["upgrade"]).await.0, 0);
    assert_eq!(endpoints(&stack), bundled);
    Ok(())
}

#[tokio::test]
async fn upgrade_stops_when_images_cannot_be_pulled() -> Result<(), std::io::Error> {
    let mut stack = Stack::new()?;
    assert_eq!(stack.run(&["web", "--yes", "--no-open"]).await.0, 0);
    let env = stack.env();
    let config = fs::read_to_string(stack.dir.join("config.json"))?;

    stack.fail_when(Some(".env --profile temporal pull"));
    let (code, output, calls) = stack.run(&["upgrade"]).await;
    assert_eq!(code, 7, "{output}");
    assert!(!output.contains("successfully"));
    assert!(position(&calls, " pull").is_some());
    for forbidden in [" up ", " down", " rm ", " -v", "workspace-rollout"] {
        assert_eq!(position(&calls, forbidden), None, "{forbidden}");
    }
    assert_eq!(stack.env(), env);
    assert_eq!(fs::read_to_string(stack.dir.join("config.json"))?, config);
    Ok(())
}

fn usage_events(calls: &[String]) -> Vec<&String> {
    calls.iter().filter(|c| c.starts_with("POST ")).collect()
}

#[tokio::test]
async fn a_finished_install_or_upgrade_sends_one_event_and_ignores_failures()
-> Result<(), std::io::Error> {
    const URL: &str = "POST https://tulipfarm.ai/api/cli-events";
    let mut stack = Stack::new()?;
    stack.runtime.platform = Platform::Linux;
    let start = ["web", "--yes", "--no-open"];

    stack.fail_when(Some(" up -d"));
    let (code, _, calls) = stack.run(&start).await;
    assert_eq!((code, usage_events(&calls).len()), (7, 0));

    stack.fail_when(None);
    let (code, output, calls) = stack.run(&start).await;
    assert_eq!(code, 0, "{output}");
    assert!(output.contains("TULIPFARM_TELEMETRY=0"));
    assert_eq!(
        usage_events(&calls),
        [&format!(r#"{URL} {{"event":"Install","os":"Linux"}}"#)]
    );

    let (code, output, calls) = stack.run(&start).await;
    assert_eq!((code, usage_events(&calls).len()), (0, 0));
    assert!(!output.contains("TULIPFARM_TELEMETRY"));

    stack.fail_when(Some("workspace-rollout"));
    let (_, _, calls) = stack.run(&["upgrade"]).await;
    assert_eq!(usage_events(&calls).len(), 0);

    stack.fail_when(None);
    let (code, output, calls) = stack.run(&["upgrade"]).await;
    assert_eq!(code, 0, "{output}");
    assert_eq!(
        usage_events(&calls),
        [&format!(r#"{URL} {{"event":"Upgrade","os":"Linux"}}"#)]
    );
    Ok(())
}

#[tokio::test]
async fn usage_events_can_be_turned_off_in_the_shell_or_the_env_file() -> Result<(), std::io::Error>
{
    for (name, value, sent) in [
        ("TULIPFARM_TELEMETRY", "0", 0),
        ("TULIPFARM_TELEMETRY", "false", 0),
        ("DO_NOT_TRACK", "1", 0),
        ("DO_NOT_TRACK", "0", 1),
    ] {
        let mut stack = Stack::new()?;
        stack.runtime.env.insert(name.into(), value.into());
        let (code, output, calls) = stack.run(&["web", "--yes", "--no-open"]).await;
        assert_eq!(
            (code, usage_events(&calls).len()),
            (0, sent),
            "{name}={value}"
        );
        assert_eq!(output.contains("TULIPFARM_TELEMETRY=0"), sent == 1);

        stack.runtime.env.clear();
        let env_file = stack.dir.join(".env");
        let saved = fs::read_to_string(&env_file)?;
        fs::write(&env_file, format!("{saved}\n{name}={value}\n"))?;
        let (code, _, calls) = stack.run(&["upgrade"]).await;
        assert_eq!(
            (code, usage_events(&calls).len()),
            (0, sent),
            "{name}={value}"
        );
    }
    Ok(())
}

fn release_with(compose: &str) -> Option<HttpResponse> {
    Some(HttpResponse {
        status: 200,
        body: serde_json::json!({"version": "2026.1.2.1", "files": {"compose.yaml": compose}})
            .to_string(),
    })
}

#[tokio::test]
async fn published_files_change_only_on_install_and_after_an_upgrade_pull()
-> Result<(), std::io::Error> {
    let mut stack = Stack::new()?;
    stack.publish(release_with("first"));
    let start = ["web", "--yes", "--no-open"];
    assert_eq!(stack.run(&start).await.0, 0);
    assert_eq!(stack.compose(), "first");

    stack.publish(release_with("second"));
    assert_eq!(stack.run(&start).await.0, 0);
    assert_eq!(stack.compose(), "first");

    stack.fail_when(Some(".env --profile temporal pull"));
    assert_eq!(stack.run(&["upgrade"]).await.0, 7);
    assert_eq!(stack.compose(), "first");
    assert!(!stack.dir.join("compose.next.yaml").exists());

    stack.fail_when(None);
    let (code, output, _) = stack.run(&["upgrade"]).await;
    assert_eq!(code, 0, "{output}");
    assert!(output.contains("2026.1.2.1"));
    assert_eq!(stack.compose(), "second");
    Ok(())
}

#[tokio::test]
async fn upgrade_changes_nothing_when_the_release_cannot_be_read() -> Result<(), std::io::Error> {
    let mut stack = Stack::new()?;
    stack.publish(release_with("first"));
    assert_eq!(stack.run(&["web", "--yes", "--no-open"]).await.0, 0);

    let escaping = r#"{"version":"1","files":{"compose.yaml":"x","../escape":"x"}}"#;
    for response in [
        None,
        Some((503, "")),
        Some((200, "not json")),
        Some((200, escaping)),
    ] {
        stack.publish(response.map(|(status, body)| HttpResponse {
            status,
            body: body.into(),
        }));
        let (code, output, calls) = stack.run(&["upgrade"]).await;
        assert_eq!(code, 1, "{output}");
        assert_eq!(position(&calls, " pull"), None);
        assert_eq!(position(&calls, " up "), None);
        assert_eq!(stack.compose(), "first");
    }
    Ok(())
}

#[tokio::test]
async fn doctor_and_web_name_the_missing_docker_prerequisite() -> Result<(), std::io::Error> {
    for (failing, message, other) in [
        (
            "info --format",
            "Docker daemon is not running",
            "Compose v2 plugin",
        ),
        (
            "compose version",
            "Docker Compose v2 plugin is required",
            "daemon is not running",
        ),
    ] {
        let mut stack = Stack::new()?;
        stack.fail_when(Some(failing));
        for command in [&["doctor"][..], &["web", "--yes", "--no-open"]] {
            let (code, output, calls) = stack.run(command).await;
            assert_eq!(code, 1, "{output}");
            assert!(output.contains(message), "{output}");
            assert!(!output.contains(other), "{output}");
            assert_eq!(position(&calls, " up "), None);
            assert!(!stack.dir.exists());
        }
    }

    let mut stack = Stack::new()?;
    stack.runtime.exec = Arc::new(FnExecutor {
        f: |_, _, _| ExecResult {
            code: 1,
            stdout: String::new(),
            stderr: "No such file or directory (os error 2)".into(),
        },
    });
    let (code, output, _) = stack.run(&["doctor"]).await;
    assert_eq!(code, 1);
    assert!(output.contains("Docker is not installed or not on PATH"));
    Ok(())
}

#[tokio::test]
async fn web_startup_timeout_keeps_the_stack_and_points_to_logs() -> Result<(), std::io::Error> {
    let mut stack = Stack::new()?;
    stack.healthy.store(false, Ordering::SeqCst);
    let (code, output, calls) = stack
        .run(&["web", "--yes", "--no-open", "--port", "3099"])
        .await;
    assert_eq!(code, 1, "{output}");
    assert!(position(&calls, " up -d") < position(&calls, "GET http://127.0.0.1:3099/v1/health"));
    assert!(output.contains("Timed out waiting for http://127.0.0.1:3099/v1/health"));
    assert!(output.contains("tulipfarm logs api"));
    assert!(!output.contains("is ready"));
    for forbidden in [" down", " stop", " rm ", " -v"] {
        assert_eq!(position(&calls, forbidden), None, "{forbidden}");
    }
    assert!(stack.env().contains_key("POSTGRES_PASSWORD"));
    Ok(())
}

const RELEASED: &str = "99.0.0";

struct Launcher {
    _dir: TempDir,
    exe: PathBuf,
    env: BTreeMap<String, String>,
    npm_root: PathBuf,
    owned_by_dpkg: bool,
}

impl Launcher {
    fn new(kind: &str) -> Result<Self, std::io::Error> {
        let dir = TempDir::new()?;
        let root = dir.path().canonicalize()?;
        let npm_root = root.join("lib/node_modules");
        fs::create_dir_all(&npm_root)?;
        let mut env = BTreeMap::new();
        let package = match kind {
            "npm" => Some(npm_root.join("@tulipfarm/cli")),
            "npx" => Some(root.join("_npx/abc/node_modules/@tulipfarm/cli")),
            "other" => Some(root.join("project/node_modules/@tulipfarm/cli")),
            "source" => Some(root.join("checkout/apps/cli")),
            _ => None,
        };
        if let Some(package) = package {
            fs::create_dir_all(&package)?;
            env.insert(
                "TULIPFARM_LAUNCHER_PATH".into(),
                package.display().to_string(),
            );
        }
        Ok(Self {
            exe: root.join("bin/tulipfarm"),
            env,
            npm_root,
            owned_by_dpkg: kind == "apt",
            _dir: dir,
        })
    }

    async fn upgrade(
        &self,
        latest: Option<&'static str>,
        installed: &'static str,
    ) -> Result<(i32, String, Vec<String>, String), std::io::Error> {
        let mut stack = Stack::new()?;
        assert_eq!(stack.run(&["web", "--yes", "--no-open"]).await.0, 0);
        stack.runtime.exe = self.exe.clone();
        stack.runtime.env = self.env.clone();
        stack.runtime.platform = Platform::Linux;
        let log = stack.calls.clone();
        let (npm_root, owned) = (self.npm_root.display().to_string(), self.owned_by_dpkg);
        stack.runtime.exec = Arc::new(FnExecutor {
            f: move |command, args, _| {
                let line = format!("{command} {}", args.join(" "));
                let (code, stdout) = match line.as_str() {
                    "npm root -g" => (0, npm_root.clone()),
                    "id -u" => (0, "1000".into()),
                    _ if command == "dpkg" => (i32::from(!owned), String::new()),
                    _ if line.ends_with("--version") => (0, installed.to_string()),
                    _ if line.contains("TULIPFARM_CLI_UPDATED=1") => (9, String::new()),
                    _ => (0, "27.0.0".into()),
                };
                if let Ok(mut log) = log.lock() {
                    log.push(line);
                }
                ExecResult {
                    code,
                    stdout,
                    stderr: String::new(),
                }
            },
        });
        stack.runtime.http = Arc::new(FnHttp {
            f: move |url| {
                let body = if url.contains("registry.npmjs.org") {
                    serde_json::json!({ "version": latest? }).to_string()
                } else if url.ends_with("SHA256SUMS.txt") {
                    let version = latest?;
                    format!("aa  tulipfarm-x.tar.gz\nbb  tulipfarm_{version}_amd64.deb\n")
                } else if no_release(url).is_some() {
                    return no_release(url);
                } else {
                    "ok".into()
                };
                Some(HttpResponse { status: 200, body })
            },
        });
        let (code, output, calls) = stack.run(&["upgrade"]).await;
        let config = fs::read_to_string(stack.dir.join("config.json"))?;
        Ok((code, output, calls, config))
    }
}

#[tokio::test]
async fn upgrade_updates_the_cli_the_way_it_was_installed_then_hands_over()
-> Result<(), std::io::Error> {
    let updaters = [
        ("script", "install.sh | sh"),
        ("apt", "sudo -n apt-get install -y --only-upgrade tulipfarm"),
        ("npm", "npm install -g @tulipfarm/cli@99.0.0"),
        ("npx", "npx -y @tulipfarm/cli@99.0.0 --version"),
    ];
    for (kind, _) in updaters {
        let launcher = Launcher::new(kind)?;
        let (code, output, calls, _) = launcher.upgrade(Some(RELEASED), RELEASED).await?;
        assert_eq!(code, 9, "{kind}: {output}");
        let handover = position(&calls, "TULIPFARM_CLI_UPDATED=1");
        assert_eq!(handover, Some(calls.len() - 1), "{kind}: {calls:?}");
        assert_eq!(position(&calls, " up -d"), None, "{kind}: {calls:?}");
        for (other, command) in updaters {
            let used = position(&calls, command);
            assert_eq!(used.is_some(), other == kind, "{kind}: {calls:?}");
            assert!(used < handover, "{kind}: {calls:?}");
        }
    }
    Ok(())
}

#[tokio::test]
async fn upgrade_still_upgrades_the_app_when_the_cli_does_not_change() -> Result<(), std::io::Error>
{
    for (kind, name, advice) in [
        (
            "script",
            "install-script",
            "install.sh | TULIPFARM_BIN_DIR=",
        ),
        ("apt", "apt", "sudo apt-get install"),
        ("npm", "npm", "npm install -g @tulipfarm/cli@latest"),
        ("npx", "npx", "npx @tulipfarm/cli@latest upgrade"),
        ("other", "other", "package manager"),
    ] {
        let (code, output, calls, config) = Launcher::new(kind)?
            .upgrade(Some(RELEASED), tulipfarm_cli::VERSION)
            .await?;
        assert_eq!(code, 0, "{kind}: {output}");
        assert!(output.contains(advice), "{kind}: {output}");
        assert!(output.contains("upgraded successfully"), "{kind}");
        assert_eq!(position(&calls, "TULIPFARM_CLI_UPDATED=1"), None);
        let config: serde_json::Value = serde_json::from_str(&config)?;
        assert_eq!(config["installedWith"], name);
    }
    Ok(())
}

#[tokio::test]
async fn upgrade_leaves_the_cli_alone_unless_a_newer_one_is_published() -> Result<(), std::io::Error>
{
    let updated = |calls: &[String]| {
        ["| sh", "apt-get", "npm install", "npx", "UPDATED"]
            .iter()
            .any(|part| position(calls, part).is_some())
    };
    for kind in ["script", "apt", "npm", "npx"] {
        let current = tulipfarm_cli::VERSION;
        for latest in [Some(current), Some("0.0.9"), Some("99.0.0-x"), None] {
            let launcher = Launcher::new(kind)?;
            let (code, output, calls, _) = launcher.upgrade(latest, RELEASED).await?;
            assert_eq!(code, 0, "{kind} {latest:?}: {output}");
            assert!(!updated(&calls), "{kind} {latest:?}: {calls:?}");
        }
        let mut launcher = Launcher::new(kind)?;
        launcher
            .env
            .insert("TULIPFARM_CLI_UPDATED".into(), "1".into());
        let (code, _, calls, _) = launcher.upgrade(Some(RELEASED), RELEASED).await?;
        assert_eq!(code, 0);
        assert!(!updated(&calls), "{kind}: {calls:?}");
    }
    let launcher = Launcher::new("source")?;
    let (code, _, calls, _) = launcher.upgrade(Some(RELEASED), RELEASED).await?;
    assert_eq!(code, 0);
    assert!(!updated(&calls), "{calls:?}");
    Ok(())
}

struct LeftoverData {
    home: TempDir,
    calls: Arc<Mutex<Vec<String>>>,
    output: Arc<RecordingOutput>,
    runtime: CliRuntime,
}

impl LeftoverData {
    fn new(volumes: &'static str, failing: &'static str) -> Result<Self, std::io::Error> {
        let home = TempDir::new()?;
        let calls = Arc::new(Mutex::new(Vec::new()));
        let log = calls.clone();
        let output = Arc::new(RecordingOutput::new());
        let runtime = CliRuntime {
            home_dir: home.path().into(),
            env: BTreeMap::new(),
            cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            is_tty: false,
            exec: Arc::new(FnExecutor {
                f: move |command, args, _| {
                    let call = format!("{command} {}", args.join(" "));
                    let result = ExecResult {
                        code: i32::from(!failing.is_empty() && call.contains(failing)),
                        stdout: if call.contains("volume ls") {
                            volumes.into()
                        } else {
                            "27.0.0".into()
                        },
                        stderr: String::new(),
                    };
                    if let Ok(mut log) = log.lock() {
                        log.push(call);
                    }
                    result
                },
            }),
            http: Arc::new(FnHttp {
                f: |url| {
                    no_release(url).or_else(|| {
                        Some(HttpResponse {
                            status: 200,
                            body: "ok".into(),
                        })
                    })
                },
            }),
            ports: Arc::new(FnPortProber { f: |p| p }),
            output: output.clone(),
            health_timeout_ms: 10,
            health_poll_interval_ms: 1,
            ..tulipfarm_cli::default_runtime()
        };
        Ok(Self {
            home,
            calls,
            output,
            runtime,
        })
    }

    async fn web(&self) -> (i32, Vec<String>) {
        if let Ok(mut calls) = self.calls.lock() {
            calls.clear();
        }
        let code = run_cli(&s(&["web", "--no-open", "--yes"]), &self.runtime).await;
        let calls = self.calls.lock().map(|c| c.clone()).unwrap_or_default();
        (code, calls)
    }

    fn file(&self, name: &str) -> PathBuf {
        self.home.path().join(".tulipfarm").join(name)
    }
}

const DATA_VOLUME: &str = "tulipfarm-self-host_postgres-data\n";
const START_DATABASE: &str = "up -d --wait postgres";
const SET_PASSWORD: &str = "exec -T postgres";
const START_ALL: &str = "up -d --pull";

#[tokio::test]
async fn web_keeps_data_whose_password_was_lost() -> Result<(), std::io::Error> {
    let stack = LeftoverData::new(DATA_VOLUME, "")?;
    let (code, calls) = stack.web().await;
    assert_eq!(code, 0);
    let steps = [START_DATABASE, SET_PASSWORD, START_ALL].map(|step| position(&calls, step));
    assert!(steps[0].is_some() && steps.is_sorted(), "{calls:#?}");
    assert!(!calls.iter().any(|call| call.contains("down")));

    let password = parse_env_file(&fs::read_to_string(stack.file(".env"))?)
        .remove("POSTGRES_PASSWORD")
        .unwrap_or_default();
    assert!(!password.is_empty());
    assert!(!calls.iter().any(|call| call.contains(&password)));

    let (code, calls) = stack.web().await;
    assert_eq!(code, 0);
    assert_eq!(position(&calls, SET_PASSWORD), None);

    fs::remove_file(stack.file(".env"))?;
    let (code, calls) = stack.web().await;
    assert_eq!(code, 0);
    assert!(position(&calls, SET_PASSWORD).is_some());

    fs::write(stack.file(".initial-pull-pending"), "")?;
    let (code, calls) = stack.web().await;
    assert_eq!(code, 0);
    assert!(position(&calls, SET_PASSWORD).is_some());
    Ok(())
}

#[tokio::test]
async fn web_leaves_the_database_alone_without_leftover_data() -> Result<(), std::io::Error> {
    for volumes in ["", "other_tulipfarm-self-host_postgres-data-old\n"] {
        let (code, calls) = LeftoverData::new(volumes, "")?.web().await;
        assert_eq!(code, 0);
        assert_eq!(position(&calls, START_DATABASE), None);
        assert_eq!(position(&calls, SET_PASSWORD), None);
    }
    Ok(())
}

#[tokio::test]
async fn web_stops_before_changing_anything_when_leftover_data_cannot_be_opened()
-> Result<(), std::io::Error> {
    for failing in [START_DATABASE, SET_PASSWORD] {
        let stack = LeftoverData::new(DATA_VOLUME, failing)?;
        let (code, calls) = stack.web().await;
        assert_eq!(code, 1);
        assert_eq!(position(&calls, START_ALL), None);
        assert!(!calls.iter().any(|call| call.contains("down")));
        let output = stack.output.snapshot().join("\n");
        assert!(output.contains("Your data was not changed"), "{output}");
        assert!(stack.file(".initial-pull-pending").exists());
    }
    Ok(())
}
