//! Docker-isolated skill runner matching `packages/workflow-snippets/src/index.ts`.

#![forbid(unsafe_code)]

use crate::protocol::{
    FailureCode, MAX_OUTPUT_FILES_BYTES, MAX_SKILL_JOB_BYTES, SkillJob, SkillResult,
    validate_skill_job, validate_skill_result,
};
use async_trait::async_trait;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerRuntime {
    Runsc,
    Runc,
}

impl ContainerRuntime {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Runsc => "runsc",
            Self::Runc => "runc",
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{code:?}")]
pub struct SnippetError {
    pub code: FailureCode,
}

impl SnippetError {
    pub fn new(code: FailureCode) -> Self {
        Self { code }
    }
}

#[async_trait]
pub trait SkillRunner: Send + Sync {
    async fn reconcile(&self) -> Result<(), SnippetError>;
    async fn execute_skill(&self, job: &SkillJob) -> Result<SkillResult, SnippetError>;
}

pub struct DockerRunnerConfig {
    pub image: String,
    pub runtime: ContainerRuntime,
    pub allow_local_runc: bool,
    pub timeout_ms: u64,
    pub owner: String,
    pub production: bool,
}

struct RunnerState {
    active: HashSet<String>,
    uncertain: HashSet<String>,
    reconciling: bool,
}

pub struct DockerSkillRunner {
    image: String,
    runtime: ContainerRuntime,
    timeout: Duration,
    owner: String,
    package_root: PathBuf,
    state: Mutex<RunnerState>,
}

pub fn is_valid_image_ref(image: &str) -> bool {
    let Some((prefix, digest)) = image.split_once("sha256:") else {
        return false;
    };
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return false;
    }
    if prefix.is_empty() {
        return true;
    }
    let Some(repo) = prefix.strip_suffix('@') else {
        return false;
    };
    !repo.is_empty()
        && repo
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'/' | b':' | b'_' | b'-'))
}

impl DockerSkillRunner {
    pub fn new(config: DockerRunnerConfig) -> Result<Self, SnippetError> {
        if !is_valid_image_ref(&config.image) {
            return Err(SnippetError::new(FailureCode::InvalidInput));
        }
        if config.production && !config.image.contains("@sha256:") {
            return Err(SnippetError::new(FailureCode::Unavailable));
        }
        if config.runtime == ContainerRuntime::Runc
            && (!config.allow_local_runc || config.production)
        {
            return Err(SnippetError::new(FailureCode::Unavailable));
        }
        if !(100..=30_000).contains(&config.timeout_ms) {
            return Err(SnippetError::new(FailureCode::InvalidInput));
        }
        if uuid::Uuid::parse_str(&config.owner).is_err() {
            return Err(SnippetError::new(FailureCode::InvalidInput));
        }
        let package_root = std::env::temp_dir().join(format!("tf-skills-{}", config.owner));
        Ok(Self {
            image: config.image,
            runtime: config.runtime,
            timeout: Duration::from_millis(config.timeout_ms),
            owner: config.owner,
            package_root,
            state: Mutex::new(RunnerState {
                active: HashSet::new(),
                uncertain: HashSet::new(),
                reconciling: false,
            }),
        })
    }

    async fn docker(&self, args: &[&str]) -> Result<String, SnippetError> {
        let mut cmd = Command::new("docker");
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_clear();
        if let Ok(path) = std::env::var("PATH") {
            cmd.env("PATH", path);
        }
        if let Ok(home) = std::env::var("HOME") {
            cmd.env("HOME", home);
        }
        let mut child = cmd
            .spawn()
            .map_err(|_| SnippetError::new(FailureCode::Unavailable))?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| SnippetError::new(FailureCode::Unavailable))?;

        let read_fut = async {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let n = stdout
                    .read(&mut chunk)
                    .await
                    .map_err(|_| SnippetError::new(FailureCode::Unavailable))?;
                if n == 0 {
                    break;
                }
                if buf.len() + n > 65_536 {
                    let _ = child.kill().await;
                    return Err(SnippetError::new(FailureCode::Unavailable));
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            let status = child
                .wait()
                .await
                .map_err(|_| SnippetError::new(FailureCode::Unavailable))?;
            if status.success() {
                Ok(String::from_utf8_lossy(&buf).into_owned())
            } else {
                Err(SnippetError::new(FailureCode::Unavailable))
            }
        };

        match tokio::time::timeout(Duration::from_secs(10), read_fut).await {
            Ok(res) => res,
            Err(_) => {
                let _ = child.kill().await;
                Err(SnippetError::new(FailureCode::Unavailable))
            }
        }
    }
}

#[async_trait]
impl SkillRunner for DockerSkillRunner {
    async fn reconcile(&self) -> Result<(), SnippetError> {
        {
            let mut st = self.state.lock().expect("lock poisoned");
            if !st.active.is_empty() || st.reconciling {
                return Err(SnippetError::new(FailureCode::Unavailable));
            }
            st.reconciling = true;
        }
        let res = async {
            let filter = format!("label=ai.tulipfarm.snippet-owner={}", self.owner);
            let ids = self.docker(&["ps", "-aq", "--filter", &filter]).await?;
            for id in ids.split_whitespace() {
                if !(12..=64).contains(&id.len())
                    || !id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                {
                    return Err(SnippetError::new(FailureCode::Unavailable));
                }
                self.docker(&["rm", "-f", id]).await?;
            }
            let remaining = self.docker(&["ps", "-aq", "--filter", &filter]).await?;
            if !remaining.trim().is_empty() {
                return Err(SnippetError::new(FailureCode::CleanupFailed));
            }
            tokio::fs::create_dir_all(&self.package_root)
                .await
                .map_err(|_| SnippetError::new(FailureCode::Unavailable))?;
            let mut entries = tokio::fs::read_dir(&self.package_root)
                .await
                .map_err(|_| SnippetError::new(FailureCode::Unavailable))?;
            while let Some(entry) = entries
                .next_entry()
                .await
                .map_err(|_| SnippetError::new(FailureCode::Unavailable))?
            {
                let _ = tokio::fs::remove_dir_all(entry.path()).await;
            }
            Ok(())
        }
        .await;

        let mut st = self.state.lock().expect("lock poisoned");
        st.reconciling = false;
        if res.is_ok() {
            st.uncertain.clear();
        }
        res
    }

    async fn execute_skill(&self, job: &SkillJob) -> Result<SkillResult, SnippetError> {
        validate_skill_job(job).map_err(|_| SnippetError::new(FailureCode::InvalidInput))?;
        let container_name = format!("tf-snippet-{}", uuid::Uuid::new_v4());
        {
            let mut st = self.state.lock().expect("lock poisoned");
            if !st.uncertain.is_empty() {
                return Err(SnippetError::new(FailureCode::CleanupFailed));
            }
            if st.reconciling || st.active.len() >= 4 {
                return Err(SnippetError::new(FailureCode::Unavailable));
            }
            st.active.insert(container_name.clone());
        }

        let package_dir = match materialize_package(&self.package_root, job).await {
            Ok(dir) => dir,
            Err(err) => {
                self.state
                    .lock()
                    .expect("lock poisoned")
                    .active
                    .remove(&container_name);
                return Err(err);
            }
        };

        let outcome = run_skill_container(
            &container_name,
            &self.owner,
            self.runtime,
            &self.image,
            &package_dir,
            job,
            self.timeout,
        )
        .await;

        let cleanup_res: Result<(), SnippetError> = async {
            let _ = self.docker(&["rm", "-f", &container_name]).await;
            let name_filter = format!("name=^/{container_name}$");
            for attempt in 0..=20 {
                let ps = self
                    .docker(&["ps", "-aq", "--filter", &name_filter])
                    .await?;
                if ps.trim().is_empty() {
                    break;
                }
                if attempt == 20 {
                    return Err(SnippetError::new(FailureCode::CleanupFailed));
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            tokio::fs::remove_dir_all(&package_dir)
                .await
                .map_err(|_| SnippetError::new(FailureCode::CleanupFailed))?;
            Ok(())
        }
        .await;

        {
            let mut st = self.state.lock().expect("lock poisoned");
            st.active.remove(&container_name);
            if cleanup_res.is_err() {
                st.uncertain.insert(container_name);
            }
        }
        cleanup_res?;
        outcome
    }
}

async fn materialize_package(package_root: &Path, job: &SkillJob) -> Result<PathBuf, SnippetError> {
    tokio::fs::create_dir_all(package_root)
        .await
        .map_err(|_| SnippetError::new(FailureCode::Unavailable))?;
    let pkg_dir = tempfile::Builder::new()
        .prefix("package-")
        .tempdir_in(package_root)
        .map_err(|_| SnippetError::new(FailureCode::Unavailable))?
        .keep();

    let res: Result<(), SnippetError> = async {
        let mut paths = HashSet::new();
        let mut total_bytes = 0usize;
        for file in &job.files {
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(&file.content)
                .map_err(|_| SnippetError::new(FailureCode::InvalidInput))?;
            total_bytes += decoded.len();
            let lower = file.path.to_ascii_lowercase();
            let digest = hex::encode(Sha256::digest(&decoded));
            if total_bytes > MAX_OUTPUT_FILES_BYTES || !paths.insert(lower) || digest != file.digest
            {
                return Err(SnippetError::new(FailureCode::InvalidInput));
            }
            let target = pkg_dir.join(&file.path);
            if let Some(parent) = target.parent() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(|_| SnippetError::new(FailureCode::Unavailable))?;
            }
            tokio::fs::write(&target, &decoded)
                .await
                .map_err(|_| SnippetError::new(FailureCode::Unavailable))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = tokio::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o444))
                    .await;
            }
        }
        if !paths.contains(&job.entrypoint.to_ascii_lowercase()) {
            return Err(SnippetError::new(FailureCode::InvalidInput));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                tokio::fs::set_permissions(&pkg_dir, std::fs::Permissions::from_mode(0o755)).await;
        }
        Ok(())
    }
    .await;

    if let Err(err) = res {
        let _ = tokio::fs::remove_dir_all(&pkg_dir).await;
        return Err(err);
    }
    Ok(pkg_dir)
}

async fn run_skill_container(
    container_name: &str,
    owner: &str,
    runtime: ContainerRuntime,
    image: &str,
    package_dir: &Path,
    job: &SkillJob,
    timeout: Duration,
) -> Result<SkillResult, SnippetError> {
    let mount_arg = format!(
        "type=bind,source={},target=/package,readonly",
        package_dir.display()
    );
    let label_arg = format!("ai.tulipfarm.snippet-owner={owner}");

    let mut cmd = Command::new("docker");
    cmd.args([
        "run",
        "--rm",
        "--pull=never",
        "--name",
        container_name,
        "--label",
        &label_arg,
        "--runtime",
        runtime.as_str(),
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory=256m",
        "--memory-swap=256m",
        "--cpus=1",
        "--pids-limit=32",
        "--ulimit=nofile=64:64",
        "--user=65534:65534",
        "--tmpfs=/tmp:rw,noexec,nosuid,size=64m",
        "--log-driver=none",
        "--mount",
        &mount_arg,
        "-i",
        image,
        "skill-package-v1",
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .env_clear();

    if let Ok(path) = std::env::var("PATH") {
        cmd.env("PATH", path);
    }
    if let Ok(home) = std::env::var("HOME") {
        cmd.env("HOME", home);
    }

    let mut child = cmd
        .spawn()
        .map_err(|_| SnippetError::new(FailureCode::Unavailable))?;

    let payload = serde_json::json!({
        "language": job.language,
        "entrypoint": job.entrypoint,
        "args": job.args,
        "input": job.input,
    });
    let payload_bytes =
        serde_json::to_vec(&payload).map_err(|_| SnippetError::new(FailureCode::InvalidInput))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(&payload_bytes).await;
        let _ = stdin.shutdown().await;
    }

    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| SnippetError::new(FailureCode::Unavailable))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| SnippetError::new(FailureCode::Unavailable))?;

    let run_fut = async {
        let mut out_buf = Vec::new();
        let mut err_len = 0usize;
        let mut out_chunk = [0u8; 8192];
        let mut err_chunk = [0u8; 4096];
        let mut out_done = false;
        let mut err_done = false;

        while !out_done || !err_done {
            tokio::select! {
                res = stdout.read(&mut out_chunk), if !out_done => {
                    let n = res.map_err(|_| SnippetError::new(FailureCode::ExecutionFailed))?;
                    if n == 0 {
                        out_done = true;
                    } else if out_buf.len() + err_len + n > MAX_SKILL_JOB_BYTES {
                        let _ = child.kill().await;
                        return Err(SnippetError::new(FailureCode::OutputLimit));
                    } else {
                        out_buf.extend_from_slice(&out_chunk[..n]);
                    }
                }
                res = stderr.read(&mut err_chunk), if !err_done => {
                    let n = res.map_err(|_| SnippetError::new(FailureCode::ExecutionFailed))?;
                    if n == 0 {
                        err_done = true;
                    } else if out_buf.len() + err_len + n > MAX_SKILL_JOB_BYTES {
                        let _ = child.kill().await;
                        return Err(SnippetError::new(FailureCode::OutputLimit));
                    } else {
                        err_len += n;
                    }
                }
            }
        }

        let status = child
            .wait()
            .await
            .map_err(|_| SnippetError::new(FailureCode::Unavailable))?;
        if !status.success() {
            return Err(SnippetError::new(if status.code() == Some(125) {
                FailureCode::Unavailable
            } else {
                FailureCode::ExecutionFailed
            }));
        }
        let parsed: SkillResult = serde_json::from_slice(&out_buf)
            .map_err(|_| SnippetError::new(FailureCode::InvalidOutput))?;
        validate_skill_result(&parsed).map_err(|_| SnippetError::new(FailureCode::OutputLimit))?;
        Ok(parsed)
    };

    match tokio::time::timeout(timeout, run_fut).await {
        Ok(res) => res,
        Err(_) => {
            let _ = child.kill().await;
            Err(SnippetError::new(FailureCode::Deadline))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_ref_validation_matches_digest_contract() {
        let digest = format!("sha256:{}", "a".repeat(64));
        assert!(is_valid_image_ref(&digest));
        assert!(is_valid_image_ref(&format!(
            "123456.dkr.ecr.us-east-1.amazonaws.com/snippet@{digest}"
        )));
        assert!(!is_valid_image_ref("alpine:latest"));
        assert!(!is_valid_image_ref("sha256:1234"));
    }

    #[test]
    fn runner_rejects_runc_in_production_and_unqualified_prod_image() {
        let digest = format!("sha256:{}", "a".repeat(64));
        assert!(
            DockerSkillRunner::new(DockerRunnerConfig {
                image: digest.clone(),
                runtime: ContainerRuntime::Runsc,
                allow_local_runc: false,
                timeout_ms: 10_000,
                owner: uuid::Uuid::new_v4().to_string(),
                production: true,
            })
            .is_err()
        );
        assert!(
            DockerSkillRunner::new(DockerRunnerConfig {
                image: format!("repo/img@{digest}"),
                runtime: ContainerRuntime::Runc,
                allow_local_runc: true,
                timeout_ms: 10_000,
                owner: uuid::Uuid::new_v4().to_string(),
                production: true,
            })
            .is_err()
        );
    }
}
