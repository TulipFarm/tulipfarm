use std::path::{Path, PathBuf};

use crate::VERSION;
use crate::home::resolve_tulipfarm_home;
use crate::types::{CliRuntime, ExecStdio, HttpResponse, Platform};

const LAUNCHER_PATH_ENV: &str = "TULIPFARM_LAUNCHER_PATH";
const UPDATED_ENV: &str = "TULIPFARM_CLI_UPDATED";
const NPM_PACKAGE: &str = "@tulipfarm/cli";
const NPM_LATEST_URL: &str = "https://registry.npmjs.org/@tulipfarm/cli/latest";
const RELEASE_SUMS_URL: &str =
    "https://github.com/TulipFarm/tulipfarm/releases/latest/download/SHA256SUMS.txt";
const INSTALL_SCRIPT: &str = "curl -fsSL https://tulipfarm.ai/install.sh | sh";
const CHECK_TIMEOUT_MS: u64 = 10_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallMethod {
    Script { exe: PathBuf },
    Apt { exe: PathBuf },
    Npm { package: PathBuf },
    Npx,
    Source,
    Other,
}

fn args(items: &[&str]) -> Vec<String> {
    items.iter().map(ToString::to_string).collect()
}

fn has_component(path: &Path, name: &str) -> bool {
    path.components().any(|part| part.as_os_str() == name)
}

fn parent_dir(exe: &Path) -> String {
    exe.parent().unwrap_or(exe).display().to_string()
}

impl InstallMethod {
    pub async fn detect(runtime: &CliRuntime) -> Self {
        if let Some(package) = runtime.env.get(LAUNCHER_PATH_ENV).map(PathBuf::from) {
            return Self::detect_node(runtime, package).await;
        }
        let exe = runtime.exe.clone();
        if has_component(&exe, "target") {
            return Self::Source;
        }
        let home = resolve_tulipfarm_home(&runtime.env, &runtime.home_dir);
        let npm_cache = home.canonicalize().unwrap_or(home).join("bin");
        if !exe.is_absolute() || exe.starts_with(npm_cache) {
            return Self::Other;
        }
        if runtime.platform == Platform::Linux {
            let query = args(&["-S", &exe.to_string_lossy()]);
            let owner = runtime.exec.exec("dpkg", &query, ExecStdio::Pipe).await;
            if owner.code == 0 {
                return Self::Apt { exe };
            }
        }
        Self::Script { exe }
    }

    async fn detect_node(runtime: &CliRuntime, package: PathBuf) -> Self {
        if !has_component(&package, "node_modules") {
            return Self::Source;
        }
        if has_component(&package, "_npx") {
            return Self::Npx;
        }
        let root = runtime
            .exec
            .exec("npm", &args(&["root", "-g"]), ExecStdio::Pipe)
            .await;
        let global = Path::new(root.stdout.trim()).join(NPM_PACKAGE);
        if root.code == 0 && global.canonicalize().is_ok_and(|path| path == package) {
            Self::Npm { package }
        } else {
            Self::Other
        }
    }

    pub fn name(&self) -> &'static str {
        match self {
            Self::Script { .. } => "install-script",
            Self::Apt { .. } => "apt",
            Self::Npm { .. } => "npm",
            Self::Npx => "npx",
            Self::Source => "source",
            Self::Other => "other",
        }
    }

    fn manual_update(&self) -> String {
        match self {
            Self::Script { exe } => {
                let dir = parent_dir(exe).replace('\'', r"'\''");
                let download = INSTALL_SCRIPT.trim_end_matches("sh");
                format!("run: {download}TULIPFARM_BIN_DIR='{dir}' sh")
            }
            Self::Apt { .. } => {
                "run: sudo apt-get update && sudo apt-get install --only-upgrade tulipfarm".into()
            }
            Self::Npm { .. } => format!("run: npm install -g {NPM_PACKAGE}@latest"),
            Self::Npx => format!("run: npx {NPM_PACKAGE}@latest upgrade"),
            Self::Source | Self::Other => "use the package manager you installed it with.".into(),
        }
    }

    fn command(&self, version: &str) -> Vec<String> {
        match self {
            Self::Npm { package } => {
                args(&["node", &package.join("dist/cli.js").to_string_lossy()])
            }
            Self::Npx => args(&["npx", "-y", &format!("{NPM_PACKAGE}@{version}")]),
            Self::Script { exe } | Self::Apt { exe } => args(&[&exe.to_string_lossy()]),
            Self::Source | Self::Other => Vec::new(),
        }
    }
}

fn parse_version(text: &str) -> Option<[u64; 3]> {
    let parts = text
        .trim()
        .split('.')
        .map(|part| part.parse().ok())
        .collect::<Option<Vec<u64>>>()?;
    parts.try_into().ok()
}

fn is_newer(candidate: &str) -> bool {
    parse_version(candidate) > parse_version(VERSION)
}

async fn latest_version(runtime: &CliRuntime, method: &InstallMethod) -> Option<String> {
    let from_npm = matches!(method, InstallMethod::Npm { .. } | InstallMethod::Npx);
    let url = if from_npm {
        NPM_LATEST_URL
    } else {
        RELEASE_SUMS_URL
    };
    let response = runtime
        .http
        .get(url, CHECK_TIMEOUT_MS)
        .await
        .filter(HttpResponse::is_ok)?;
    let version = if from_npm {
        let package: serde_json::Value = serde_json::from_str(&response.body).ok()?;
        package.get("version")?.as_str()?.to_string()
    } else {
        response
            .body
            .split_whitespace()
            .find_map(|word| word.strip_prefix("tulipfarm_")?.strip_suffix("_amd64.deb"))?
            .to_string()
    };
    parse_version(&version).map(|_| version)
}

async fn install_with_apt(runtime: &CliRuntime) {
    let user = runtime
        .exec
        .exec("id", &args(&["-u"]), ExecStdio::Pipe)
        .await;
    let prefix: &[&str] = match (user.stdout.trim(), runtime.is_tty) {
        ("0", _) => &[],
        (_, true) => &["sudo"],
        (_, false) => &["sudo", "-n"],
    };
    for step in [
        &["apt-get", "update"][..],
        &["apt-get", "install", "-y", "--only-upgrade", "tulipfarm"][..],
    ] {
        let line = args(&[prefix, step].concat());
        let result = runtime
            .exec
            .exec(&line[0], &line[1..], ExecStdio::Inherit)
            .await;
        if result.code != 0 {
            return;
        }
    }
}

async fn install(runtime: &CliRuntime, method: &InstallMethod, version: &str) {
    match method {
        InstallMethod::Script { exe } => {
            let script = args(&[
                &format!("TULIPFARM_BIN_DIR={}", parent_dir(exe)),
                &format!("TULIPFARM_VERSION={version}"),
                "sh",
                "-c",
                INSTALL_SCRIPT,
            ]);
            let result = runtime.exec.exec("env", &script, ExecStdio::Pipe).await;
            if !result.stderr.trim().is_empty() {
                runtime.output.err(result.stderr.trim());
            }
        }
        InstallMethod::Apt { .. } => install_with_apt(runtime).await,
        InstallMethod::Npm { .. } => {
            let package = format!("{NPM_PACKAGE}@{version}");
            runtime
                .exec
                .exec(
                    "npm",
                    &args(&["install", "-g", &package]),
                    ExecStdio::Inherit,
                )
                .await;
        }
        InstallMethod::Npx | InstallMethod::Source | InstallMethod::Other => {}
    }
}

pub async fn update_and_hand_over(runtime: &CliRuntime, method: &InstallMethod) -> Option<i32> {
    if runtime.env.contains_key(UPDATED_ENV)
        || runtime.platform == Platform::Win32
        || *method == InstallMethod::Source
    {
        return None;
    }
    let Some(latest) = latest_version(runtime, method).await else {
        runtime.output.err(&format!(
            "Could not check for a newer tulipfarm CLI. Continuing with {VERSION}."
        ));
        return None;
    };
    if !is_newer(&latest) {
        return None;
    }

    let command = method.command(&latest);
    if !command.is_empty() {
        runtime.output.out(&format!(
            "Updating the tulipfarm CLI from {VERSION} to {latest}..."
        ));
        install(runtime, method, &latest).await;
        let version_args = [&command[1..], &args(&["--version"])].concat();
        let installed = runtime
            .exec
            .exec(&command[0], &version_args, ExecStdio::Pipe)
            .await;
        if installed.code == 0 && is_newer(&installed.stdout) {
            let handover = [
                args(&[&format!("{UPDATED_ENV}=1")]),
                command,
                args(&["upgrade"]),
            ]
            .concat();
            let result = runtime
                .exec
                .exec("env", &handover, ExecStdio::Inherit)
                .await;
            return Some(result.code);
        }
    }
    runtime.output.err(&format!(
        "The tulipfarm CLI is still {VERSION}, and {latest} is available. Upgrading the app with {VERSION}. To update the CLI, {}",
        method.manual_update()
    ));
    None
}
