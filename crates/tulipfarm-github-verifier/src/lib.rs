#![forbid(unsafe_code)]

use Decision::{Changed, Granted, Revoked, Unavailable};
use anyhow::{Result, ensure};
use reqwest::{Client, Url, redirect};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env,
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    sync::{Semaphore, broadcast},
    time::timeout,
};
use tulipfarm_keyring::{Keyring, VersionedEnvelope, decrypt_versioned, parse_keyring};
use tulipfarm_workspaces::{
    Store,
    history_sources::{
        Binding, Decision, DownloadKind, DownloadOperation, GitHubCheck, Read, WorkerSnapshot,
    },
};
use uuid::Uuid;

struct Provider {
    base: Url,
    repository: Option<String>,
}

impl Provider {
    fn local(repository: Option<&str>, port: Option<&str>) -> Result<Self> {
        match (repository, port) {
            (None, Some(port)) => Ok(Self {
                base: Url::parse(&format!("http://127.0.0.1:{}/", port.parse::<u16>()?))?,
                repository: None,
            }),
            (Some(repository), None) => {
                let valid = |s: &str| {
                    !matches!(s, "" | "." | "..")
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
                };
                ensure!(
                    repository
                        .split_once('/')
                        .is_some_and(|(o, r)| valid(o) && valid(r))
                );
                Ok(Self {
                    base: Url::parse("https://api.github.com/")?,
                    repository: Some(format!("/repos/{repository}/")),
                })
            }
            _ => anyhow::bail!("choose one local fixture port or verification repository"),
        }
    }

    fn allows(&self, url: &Url) -> bool {
        if url.origin() != self.base.origin()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return false;
        }
        let Some(prefix) = &self.repository else {
            return true;
        };
        let Some((repo, resource)) = url.path().split_at_checked(prefix.len()) else {
            return false;
        };
        repo.eq_ignore_ascii_case(prefix)
            && match resource.split_once('/') {
                Some(("issues" | "pulls", number)) => number.parse::<u64>().is_ok_and(|n| n > 0),
                Some(("contents", path)) => !path.is_empty(),
                _ => false,
            }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_reads_are_confined_to_one_repository() -> Result<()> {
        let scope = Provider::local(Some("example/history"), None)?;
        for path in [
            "issues/1",
            "pulls/2",
            "contents/calendar.json?ref=fixture%2Fcalendar",
        ] {
            let url = Url::parse(&format!(
                "https://api.github.com/repos/example/history/{path}"
            ))?;
            assert!(scope.allows(&url));
        }
        for url in [
            "https://api.github.com/repos/example/history-other/issues/1",
            "https://api.github.com/repos/other/history/issues/1",
            "https://api.github.com/repos/example/history/actions/runs/1",
            "http://api.github.com/repos/example/history/issues/1",
            "https://example.org/repos/example/history/issues/1",
        ] {
            assert!(!scope.allows(&Url::parse(url)?));
        }
        assert!(Provider::local(Some("example/history"), Some("3000")).is_err());
        assert!(Provider::local(Some("example/.."), None).is_err());
        assert!(Provider::local(None, None).is_err());
        Ok(())
    }
}

struct Worker {
    store: Store,
    keys: Keyring,
    config_hash: String,
    client: Client,
    provider: Provider,
    pending: Mutex<HashMap<GitHubCheck, broadcast::Sender<Decision>>>,
}

struct Pending<'a> {
    worker: &'a Worker,
    request: &'a GitHubCheck,
    decision: Decision,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        let mut pending = self
            .worker
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(sender) = pending.remove(self.request) {
            let _ = sender.send(self.decision);
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PersonalContext {
    workspace_id: Uuid,
    account_id: Uuid,
    membership_id: Uuid,
    generation: i32,
    purpose: &'static str,
}

fn credential(keys: &Keyring, request: &GitHubCheck, mut envelope: Value) -> Option<String> {
    let aad = match request.binding {
        Binding::Personal { account_id, .. } => serde_json::to_vec(&(
            "github-personal-account",
            PersonalContext {
                workspace_id: request.workspace,
                account_id,
                membership_id: request.membership,
                generation: request.generation,
                purpose: "token",
            },
        )),
        Binding::Team { integration_id, .. } => serde_json::to_vec(&(
            "connection",
            request.workspace,
            integration_id,
            request.generation,
        )),
    }
    .ok()?;
    let fields = envelope.as_object_mut()?;
    if fields.len() != 4 || fields.insert("version".into(), 1.into()).is_some() {
        return None;
    }
    let encrypted: VersionedEnvelope = serde_json::from_value(envelope).ok()?;
    if encrypted.ciphertext.len() > 65536 {
        return None;
    }
    let token = decrypt_versioned(&encrypted, keys, &aad).ok()?;
    (!token.is_empty() && token.len() <= 4096 && token.bytes().all(|b| b.is_ascii_graphic()))
        .then_some(token)
}

type Check<T> = Result<T, Decision>;

impl Worker {
    async fn snapshot(&self, request: &GitHubCheck) -> Check<WorkerSnapshot> {
        request
            .snapshot(&self.store, &self.config_hash)
            .await
            .map_err(|_| Unavailable)?
            .ok_or(Revoked)
    }

    async fn verify(&self, request: &GitHubCheck) -> Check<()> {
        let snapshot = self.snapshot(request).await?;
        let token = credential(&self.keys, request, snapshot.envelope).ok_or(Unavailable)?;
        let (original, targets, download) = match &request.binding {
            Binding::Personal { proof, .. } => (
                &proof.operation,
                &proof.access_targets,
                proof
                    .download
                    .as_ref()
                    .map(|receipt| (&receipt.operation, &proof.digest)),
            ),
            Binding::Team { proof, .. } => (&proof.operation, &proof.access_targets, None),
        };
        let reads = targets.as_deref().unwrap_or(std::slice::from_ref(original));
        let scope = snapshot.repository.as_ref();
        let routes = reads
            .iter()
            .map(|op| self.route(op, scope))
            .collect::<Check<Vec<_>>>()?;
        for (op, url) in reads.iter().zip(routes) {
            if scope.is_some()
                && let Read::Comments {
                    owner,
                    repo,
                    number,
                    ..
                } = op
            {
                let parent = self
                    .provider
                    .base
                    .join(&format!("repos/{owner}/{repo}/issues/{number}"))
                    .map_err(|_| Revoked)?;
                issue(&self.get(parent, &token).await?, *number)?;
            }
            let body = self.get(url, &token).await?;
            if let Some((operation, digest)) = download {
                let identity = download_identity(operation, body)?;
                if format!("{:x}", Sha256::digest(identity)) != *digest {
                    return Err(Changed);
                }
            } else {
                match op {
                    Read::Issue { number, .. } => {
                        if scope.is_some() && !matches!(original, Read::PullSearch { .. }) {
                            issue(&body, *number)?;
                        } else if body["number"] != *number
                            || (matches!(original, Read::PullSearch { .. })
                                && body.get("pull_request").is_none())
                        {
                            return Err(Unavailable);
                        }
                    }
                    Read::Pull { number, .. } if body["number"] == *number => {}
                    Read::Comments { .. } if body.is_array() => {}
                    Read::Repository { owner, repo }
                        if body["full_name"].as_str().is_some_and(|name| {
                            name.eq_ignore_ascii_case(&format!("{owner}/{repo}"))
                        }) => {}
                    Read::File { path, .. } if body["path"] == *path && body["type"] == "file" => {}
                    Read::ReleaseAsset { id, .. }
                    | Read::Artifact { id, .. }
                    | Read::Run { id, .. }
                        if body["id"] == *id => {}
                    _ => return Err(Unavailable),
                }
            }
        }
        self.snapshot(request).await?;
        Ok(())
    }

    fn route(&self, op: &Read, scope: Option<&(String, String)>) -> Check<Url> {
        let (owner, repo, suffix) = match op {
            Read::Issue {
                owner,
                repo,
                number,
            } => (owner, repo, format!("/issues/{number}")),
            Read::Pull {
                owner,
                repo,
                number,
            } => (owner, repo, format!("/pulls/{number}")),
            Read::Comments {
                owner,
                repo,
                number,
                page,
                per_page,
            } => (
                owner,
                repo,
                format!("/issues/{number}/comments?per_page={per_page}&page={page}"),
            ),
            Read::Repository { owner, repo } => (owner, repo, String::new()),
            Read::File { owner, repo, .. } => (owner, repo, "/contents".into()),
            Read::ReleaseAsset { owner, repo, id } => {
                (owner, repo, format!("/releases/assets/{id}"))
            }
            Read::Artifact { owner, repo, id } => (owner, repo, format!("/actions/artifacts/{id}")),
            Read::Run { owner, repo, id } => (owner, repo, format!("/actions/runs/{id}")),
            _ => return Err(Revoked),
        };
        if scope
            .is_some_and(|(o, r)| !o.eq_ignore_ascii_case(owner) || !r.eq_ignore_ascii_case(repo))
        {
            return Err(Revoked);
        }
        let mut url = self
            .provider
            .base
            .join(&format!("repos/{owner}/{repo}{suffix}"))
            .map_err(|_| Revoked)?;
        if let Read::File {
            path, reference, ..
        } = op
        {
            url.path_segments_mut()
                .map_err(|_| Revoked)?
                .extend(path.split('/'));
            if let Some(reference) = reference {
                url.query_pairs_mut().append_pair("ref", reference);
            }
        }
        Ok(url)
    }

    async fn get(&self, url: Url, token: &str) -> Check<Value> {
        if !self.provider.allows(&url) {
            return Err(Unavailable);
        }
        let mut response = self
            .client
            .get(url)
            .bearer_auth(token)
            .header("accept", "application/vnd.github+json")
            .send()
            .await
            .map_err(|_| Unavailable)?;
        let headers = response.headers();
        let status = response.status().as_u16();
        match status {
            401 | 404 => return Err(Revoked),
            403 if headers.contains_key("retry-after")
                || headers
                    .get("x-ratelimit-remaining")
                    .is_some_and(|v| v == "0") =>
            {
                return Err(Unavailable);
            }
            200 | 403 => {}
            _ => return Err(Unavailable),
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| Unavailable)? {
            if chunk.len() + data.len() > 1048576 {
                return Err(Unavailable);
            }
            data.extend_from_slice(&chunk);
        }
        if status == 403 {
            let reason = String::from_utf8_lossy(&data).to_ascii_lowercase();
            return Err(
                if ["rate limit", "rate-limit", "abuse detection"]
                    .iter()
                    .any(|s| reason.contains(s))
                {
                    Unavailable
                } else {
                    Revoked
                },
            );
        }
        serde_json::from_slice(&data).map_err(|_| Unavailable)
    }

    async fn check(&self, request: &GitHubCheck) -> Decision {
        let waiting = {
            let Ok(mut pending) = self.pending.lock() else {
                return Unavailable;
            };
            if let Some(sender) = pending.get(request) {
                Some(sender.subscribe())
            } else {
                pending.insert(request.clone(), broadcast::Sender::new(1));
                None
            }
        };
        if let Some(mut receiver) = waiting {
            return receiver.recv().await.unwrap_or(Unavailable);
        }
        let mut guard = Pending {
            worker: self,
            request,
            decision: Unavailable,
        };
        guard.decision = self.verify(request).await.map_or_else(|d| d, |()| Granted);
        guard.decision
    }

    async fn serve(&self, mut socket: UnixStream) -> Result<()> {
        let mut data = Vec::new();
        (&mut socket).take(65537).read_to_end(&mut data).await?;
        ensure!(data.len() <= 65536);
        let request: GitHubCheck = serde_json::from_slice(&data)?;
        let decision = self.check(&request).await;
        socket.write_all(&serde_json::to_vec(&decision)?).await?;
        Ok(())
    }
}

fn issue(body: &Value, number: u64) -> Check<()> {
    if body["number"] != number {
        return Err(Unavailable);
    }
    if body.get("pull_request").is_some() {
        return Err(Revoked);
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
struct Run {
    id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    head_sha: Option<String>,
}

#[derive(Serialize)]
struct Identity<'a> {
    id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    created_at: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    updated_at: Option<&'a str>,
    #[serde(flatten)]
    metadata: Metadata<'a>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Metadata<'a> {
    Release {
        name: &'a str,
        size: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        state: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        digest: Option<&'a Value>,
    },
    Artifact {
        name: &'a str,
        size_in_bytes: u64,
        expired: bool,
        expires_at: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        digest: Option<&'a Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        workflow_run: Option<Run>,
    },
    Logs {
        status: &'a str,
        run_attempt: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        head_sha: Option<&'a str>,
    },
}

fn download_identity(op: &DownloadOperation, body: Value) -> Check<Vec<u8>> {
    if body["id"] != op.id {
        return Err(Unavailable);
    }
    let text = |key: &str| body[key].as_str().ok_or(Unavailable);
    let optional = |key: &str| body.get(key).map(|_| text(key)).transpose();
    let number = |key: &str| {
        body[key]
            .as_u64()
            .filter(|n| *n <= 9007199254740991)
            .ok_or(Unavailable)
    };
    let digest = body.get("digest");
    if digest.is_some_and(|v| !v.is_null() && !v.is_string()) {
        return Err(Unavailable);
    }
    let metadata = match op.kind {
        DownloadKind::Release => Metadata::Release {
            name: text("name")?,
            size: number("size")?,
            state: optional("state")?,
            digest,
        },
        DownloadKind::Artifact => {
            let expires_at = text("expires_at")?;
            if body["expired"] != false
                || !expires_at.ends_with('Z')
                || chrono::DateTime::parse_from_rfc3339(expires_at).map_err(|_| Unavailable)?
                    <= chrono::Utc::now()
            {
                return Err(Unavailable);
            }
            let workflow_run = body
                .get("workflow_run")
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|_| Unavailable)?;
            Metadata::Artifact {
                name: text("name")?,
                size_in_bytes: number("size_in_bytes")?,
                expired: false,
                expires_at,
                digest,
                workflow_run,
            }
        }
        DownloadKind::Logs => {
            let run_attempt = number("run_attempt")?;
            if body["status"] != "completed" || run_attempt == 0 {
                return Err(Unavailable);
            }
            Metadata::Logs {
                status: "completed",
                run_attempt,
                head_sha: optional("head_sha")?,
            }
        }
    };
    serde_json::to_vec(&Identity {
        id: op.id,
        created_at: optional("created_at")?,
        updated_at: optional("updated_at")?,
        metadata,
    })
    .map_err(|_| Unavailable)
}

pub async fn serve_local(repository: Option<&str>) -> Result<()> {
    let db = Url::parse(&env::var("DATABASE_URL")?)?;
    ensure!(
        env::var("NODE_ENV")? == "test"
            && db.host_str() == Some("127.0.0.1")
            && db.username().starts_with("entry_")
            && db.path().starts_with("/storage_test_")
            && db.query().is_none()
            && env::var_os("DATABASE_URL_FILE").is_none()
    );
    let provider = Provider::local(repository, env::var("GITHUB_FIXTURE_PORT").ok().as_deref())?;
    let worker = Arc::new(Worker {
        pending: Mutex::new(HashMap::new()),
        store: Store::configured()?,
        keys: parse_keyring(&env::vars().collect(), "INTEGRATION_CREDENTIAL")?,
        config_hash: env::var("GITHUB_CONFIG_HASH")?,
        client: Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            .user_agent("native-history-verifier")
            .timeout(Duration::from_secs(2))
            .build()?,
        provider,
    });
    let path = PathBuf::from(env::var("GITHUB_VERIFIER_SOCKET")?);
    let directory = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("missing directory"))?
        .symlink_metadata()?;
    ensure!(
        path.is_absolute() && directory.is_dir() && directory.permissions().mode() & 0o077 == 0
    );
    let listener = UnixListener::bind(path)?;
    let limit = Arc::new(Semaphore::new(8));
    println!("ready");
    loop {
        let (socket, _) = listener.accept().await?;
        let Ok(permit) = limit.clone().try_acquire_owned() else {
            continue;
        };
        let worker = worker.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let _ = timeout(Duration::from_secs(8), worker.serve(socket)).await;
        });
    }
}
