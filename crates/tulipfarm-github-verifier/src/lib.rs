#![forbid(unsafe_code)]

mod graphql;
mod mcp;
mod search;

use Decision::{Changed, Granted, Revoked, Unavailable};
use anyhow::{Result, ensure};
use reqwest::{Client, Url, redirect};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env,
    os::unix::fs::{FileTypeExt, PermissionsExt},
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
    bindings: mcp::Bindings,
    store: Store,
    keys: Keyring,
    config_hash: Option<String>,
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
        Binding::Personal { account_id, .. } | Binding::Batch { account_id, .. } => {
            serde_json::to_vec(&(
                "github-personal-account",
                PersonalContext {
                    workspace_id: request.workspace,
                    account_id,
                    membership_id: request.membership,
                    generation: request.generation,
                    purpose: "token",
                },
            ))
        }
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
            .snapshot(&self.store, self.config_hash.as_deref().ok_or(Revoked)?)
            .await
            .map_err(|_| Unavailable)?
            .ok_or(Revoked)
    }

    async fn verify(&self, request: &GitHubCheck) -> Check<()> {
        if matches!(
            request.origin,
            tulipfarm_workspaces::history_sources::Origin::Task { .. }
        ) && matches!(request.binding, Binding::Personal { .. })
        {
            self.snapshot(request).await?;
            let current = request
                .receipt_binding(&self.store)
                .await
                .map_err(|_| Unavailable)?;
            if let Some(binding) = &current {
                let mut effective = request.clone();
                effective.binding = binding.clone();
                self.retained(&effective, &mut 32).await?;
            }
            self.snapshot(request).await?;
            if request
                .receipt_binding(&self.store)
                .await
                .map_err(|_| Unavailable)?
                != current
            {
                return Err(Unavailable);
            }
            return Ok(());
        }
        self.retained(request, &mut 32).await
    }
    async fn retained(&self, request: &GitHubCheck, budget: &mut usize) -> Check<()> {
        *budget = budget.checked_sub(1).ok_or(Unavailable)?;
        let snapshot = self.snapshot(request).await?;
        let token = credential(&self.keys, request, snapshot.envelope).ok_or(Unavailable)?;
        if let Binding::Personal { proof, .. } = &request.binding
            && proof.transport == tulipfarm_workspaces::history_sources::Transport::OfficialMcp
        {
            self.official_read(&proof.operation, &token, &proof.digest)
                .await?;
            self.snapshot(request).await?;
            return Ok(());
        }
        if let Binding::Personal { proof, .. } = &request.binding
            && (proof.project_identity.is_some() || proof.project_list.is_some())
        {
            self.projects(proof, &token).await?;
            self.snapshot(request).await?;
            return Ok(());
        }
        let (original, targets, download) = match &request.binding {
            Binding::Batch { targets, .. } => {
                for dependency in &snapshot.dependencies {
                    Box::pin(self.retained(dependency, budget)).await?;
                }
                for target in targets {
                    if target.nodes.is_some() {
                        self.write_nodes(target, &token).await?;
                        continue;
                    }
                    let op = &target.read;
                    if let Some((kind, id)) = &target.creator {
                        let Read::Repository { owner, .. } = op else {
                            return Err(Unavailable);
                        };
                        let user = kind == "user";
                        let path = if user {
                            "user".to_string()
                        } else {
                            format!("orgs/{owner}")
                        };
                        let current = self
                            .write_get(
                                self.provider.base.join(&path).map_err(|_| Unavailable)?,
                                &token,
                            )
                            .await?;
                        if current["id"] != *id
                            || !current["login"]
                                .as_str()
                                .is_some_and(|s| s.eq_ignore_ascii_case(owner))
                            || current["type"] != if user { "User" } else { "Organization" }
                            || user && snapshot.personal_id.as_ref() != Some(&id.to_string())
                        {
                            return Err(Unavailable);
                        }
                        continue;
                    }
                    if let Some(id) = target.repository {
                        let (owner, repo) = match op {
                            Read::Repository { owner, repo } | Read::Pull { owner, repo, .. } => {
                                (owner, repo)
                            }
                            _ => return Err(Unavailable),
                        };
                        let url = self
                            .provider
                            .base
                            .join(&format!("repos/{owner}/{repo}"))
                            .map_err(|_| Unavailable)?;
                        let r = self.write_get(url, &token).await?;
                        let family = target.family.as_str();
                        if r["id"] != id
                            || !r["full_name"]
                                .as_str()
                                .is_some_and(|s| s.eq_ignore_ascii_case(&format!("{owner}/{repo}")))
                            || !r["archived"].is_boolean()
                            || !r["permissions"]["push"].is_boolean()
                            || family == "release" && r["permissions"]["push"] != true
                            || matches!(family, "file" | "files")
                                && !r["default_branch"].is_string()
                            || matches!(family, "repository" | "branch")
                                && (!r["default_branch"].is_string()
                                    || !r["permissions"]["admin"].is_boolean())
                        {
                            return Err(Unavailable);
                        }
                        if let Some((owner, repo, id)) = &target.fork {
                            let path = format!("repos/{owner}/{repo}");
                            let head = self
                                .write_get(
                                    self.provider.base.join(&path).map_err(|_| Unavailable)?,
                                    &token,
                                )
                                .await?;
                            if head["id"] != *id
                                || !head["full_name"].as_str().is_some_and(|s| {
                                    s.eq_ignore_ascii_case(&format!("{owner}/{repo}"))
                                })
                                || !head["archived"].is_boolean()
                                || !head["permissions"]["push"].is_boolean()
                                || ["parent", "source"]
                                    .iter()
                                    .any(|k| head.get(*k).is_some_and(|v| !v["id"].is_number()))
                            {
                                return Err(Unavailable);
                            }
                        } else if let Read::Pull { number, .. } = op {
                            let p = self.write_get(self.route(op, None)?, &token).await?;
                            if p["number"] != *number
                                || p["id"].as_u64() != target.pull
                                || p["base"]["repo"]["id"] != id
                                || !p["base"]["ref"].is_string()
                                || !p["head"]["sha"].is_string()
                                || !p["head"]["ref"].is_string()
                                || !matches!(p["state"].as_str(), Some("open" | "closed"))
                                || !p["merged"].is_boolean()
                                || !p["draft"].is_boolean()
                                || p.get("user").is_some_and(|u| {
                                    !u.is_null() && !u["id"].as_u64().is_some_and(|n| n > 0)
                                })
                            {
                                return Err(Unavailable);
                            }
                        }
                        continue;
                    }
                    let body = self.get(self.route(op, None)?, &token).await?;
                    if !body["id"]
                        .as_u64()
                        .is_some_and(|id| (1..=9007199254740991).contains(&id))
                        || body.get("pull_request").is_some()
                        || body
                            .get("permissions")
                            .is_some_and(|p| !p["push"].is_boolean())
                    {
                        return Err(Unavailable);
                    }
                }
                if self.snapshot(request).await?.dependencies != snapshot.dependencies {
                    return Err(Unavailable);
                }
                return Ok(());
            }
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
        let scope = snapshot.repository.as_ref();
        let fallback = if targets.as_ref().is_some_and(Vec::is_empty) {
            scope.map(|(owner, repo)| Read::Repository {
                owner: owner.clone(),
                repo: repo.clone(),
            })
        } else {
            None
        };
        let reads = targets
            .as_deref()
            .filter(|v| !v.is_empty())
            .unwrap_or(std::slice::from_ref(fallback.as_ref().unwrap_or(original)));
        let mut seen = std::collections::HashSet::new();
        let routes = reads
            .iter()
            .filter(|op| seen.insert(*op))
            .map(|op| self.route(op, scope).map(|url| (op, url)))
            .collect::<Check<Vec<_>>>()?;
        for (op, url) in routes {
            if matches!(
                op,
                Read::IssueSearch { .. }
                    | Read::PullSearch { .. }
                    | Read::FileSearch { .. }
                    | Read::RepositorySearch { .. }
                    | Read::RepositoryList { .. }
            ) {
                let Binding::Personal { proof, .. } = &request.binding else {
                    return Err(Unavailable);
                };
                let (bytes, next) = self.response(self.client.get(url), &token).await?;
                search::verify(proof, &bytes, next, &token)?;
                continue;
            }
            if matches!(
                op,
                Read::Shipping { .. } | Read::Threads { .. } | Read::ThreadComments { .. }
            ) {
                self.pull_graph(op, &token).await?;
                continue;
            }
            if matches!(
                op,
                Read::DiscussionComments { .. } | Read::DiscussionReplies { .. }
            ) {
                let Binding::Personal { proof, .. } = &request.binding else {
                    return Err(Unavailable);
                };
                self.discussion_page(proof, &token).await?;
                continue;
            }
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
            let body = if let Read::Discussion {
                owner,
                repo,
                number,
            } = op
            {
                let query = "query($owner:String!,$repo:String!,$number:Int!){target:repository(owner:$owner,name:$repo){result:discussion(number:$number){id number title repository{id databaseId owner{id}}}}}";
                let data = self
                    .graphql(
                        query,
                        serde_json::json!({"owner":owner,"repo":repo,"number":number}),
                        &token,
                    )
                    .await?;
                let result = &data["target"]["result"];
                if result.is_null() {
                    return Err(Revoked);
                }
                if !result["id"].is_string()
                    || !result["title"].is_string()
                    || result["number"] != *number
                {
                    return Err(Unavailable);
                }
                if let Binding::Personal { proof, .. } = &request.binding
                    && let Some(id) = &proof.discussion_identity
                    && (id.discussion_id != result["id"]
                        || id.repository_node_id != result["repository"]["id"]
                        || id.repository_id != result["repository"]["databaseId"]
                        || id.owner_node_id != result["repository"]["owner"]["id"])
                {
                    return Err(Revoked);
                }
                continue;
            } else {
                self.get(url, &token).await?
            };
            if let Binding::Personal { proof, .. } = &request.binding
                && let Some(id) = &proof.discussion_identity
                && (body["id"] != id.repository_id
                    || body["node_id"] != id.repository_node_id
                    || body["owner"]["node_id"] != id.owner_node_id)
            {
                return Err(Revoked);
            }
            if let Some((operation, digest)) = download {
                let identity = download_identity(operation, body)?;
                if format!("{:x}", Sha256::digest(identity)) != *digest {
                    return Err(Changed);
                }
            } else {
                match op {
                    Read::Files { .. }
                    | Read::PullComments { .. }
                    | Read::Reviews { .. }
                    | Read::Commits { .. }
                    | Read::Branches { .. }
                        if body.is_array() => {}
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
                    Read::PullChecks {
                        owner,
                        repo,
                        number,
                        page,
                        per_page,
                    }
                    | Read::PullStatus {
                        owner,
                        repo,
                        number,
                        page,
                        per_page,
                    } => {
                        let sha = body["head"]["sha"].as_str().ok_or(Unavailable)?;
                        if body["number"] != *number
                            || sha.len() != 40
                            || !sha
                                .bytes()
                                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
                        {
                            return Err(Unavailable);
                        }
                        let resource = if matches!(op, Read::PullChecks { .. }) {
                            "check-runs"
                        } else {
                            "status"
                        };
                        let url = self.provider.base.join(&format!(
                            "repos/{owner}/{repo}/commits/{sha}/{resource}?per_page={per_page}&page={page}"
                        )).map_err(|_| Revoked)?;
                        self.get(url, &token).await?;
                    }
                    Read::Comments { .. } if body.is_array() => {}
                    Read::Repository { owner, repo }
                        if body["full_name"].as_str().is_some_and(|name| {
                            name.eq_ignore_ascii_case(&format!("{owner}/{repo}"))
                        }) => {}
                    Read::File { path, .. } | Read::FileContent { path, .. }
                        if body["path"] == *path && body["type"] == "file" => {}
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
        if scope.is_none() {
            let search = match op {
                Read::IssueSearch {
                    query,
                    page,
                    per_page,
                }
                | Read::PullSearch {
                    query,
                    page,
                    per_page,
                }
                | Read::FileSearch {
                    query,
                    page,
                    per_page,
                }
                | Read::RepositorySearch {
                    query,
                    page,
                    per_page,
                } => {
                    let path = match op {
                        Read::FileSearch { .. } => "code",
                        Read::RepositorySearch { .. } => "repositories",
                        _ => "issues",
                    };
                    let suffix = if matches!(op, Read::PullSearch { .. }) {
                        " is:pr"
                    } else {
                        ""
                    };
                    let mut url = self
                        .provider
                        .base
                        .join(&format!("search/{path}?per_page={per_page}&page={page}"))
                        .map_err(|_| Unavailable)?;
                    url.query_pairs_mut()
                        .append_pair("q", &format!("{query}{suffix}"));
                    Some(url)
                }
                Read::RepositoryList { page, per_page } => Some(
                    self.provider
                        .base
                        .join(&format!(
                            "user/repos?per_page={per_page}&page={page}&sort=updated"
                        ))
                        .map_err(|_| Unavailable)?,
                ),
                _ => None,
            };
            if let Some(url) = search {
                return Ok(url);
            }
        }
        let (owner, repo, suffix) = match op {
            Read::Shipping { owner, repo, .. }
            | Read::Threads { owner, repo, .. }
            | Read::ThreadComments { owner, repo, .. } => (owner, repo, String::new()),
            Read::Branches {
                owner,
                repo,
                page,
                per_page,
            } => (
                owner,
                repo,
                format!("/branches?per_page={per_page}&page={page}"),
            ),
            Read::Files {
                owner,
                repo,
                number,
                page,
                per_page,
            }
            | Read::PullComments {
                owner,
                repo,
                number,
                page,
                per_page,
            }
            | Read::Reviews {
                owner,
                repo,
                number,
                page,
                per_page,
            }
            | Read::Commits {
                owner,
                repo,
                number,
                page,
                per_page,
            } => {
                let (base, kind) = match op {
                    Read::Files { .. } => ("pulls", "files"),
                    Read::PullComments { .. } => ("issues", "comments"),
                    Read::Reviews { .. } => ("pulls", "reviews"),
                    _ => ("pulls", "commits"),
                };
                (
                    owner,
                    repo,
                    format!("/{base}/{number}/{kind}?per_page={per_page}&page={page}"),
                )
            }
            Read::Discussion { owner, repo, .. }
            | Read::DiscussionComments { owner, repo, .. }
            | Read::DiscussionReplies { owner, repo, .. } => (owner, repo, String::new()),
            Read::Issue {
                owner,
                repo,
                number,
            } => (owner, repo, format!("/issues/{number}")),
            Read::PullChecks {
                owner,
                repo,
                number,
                ..
            }
            | Read::PullStatus {
                owner,
                repo,
                number,
                ..
            }
            | Read::Pull {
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
            Read::File { owner, repo, .. } | Read::FileContent { owner, repo, .. } => {
                (owner, repo, "/contents".into())
            }
            Read::ReleaseAsset { owner, repo, id } => {
                (owner, repo, format!("/releases/assets/{id}"))
            }
            Read::Artifact { owner, repo, id } => (owner, repo, format!("/actions/artifacts/{id}")),
            Read::Run { owner, repo, id } => (owner, repo, format!("/actions/runs/{id}")),
            _ => return Err(Unavailable),
        };
        if scope
            .is_some_and(|(o, r)| !o.eq_ignore_ascii_case(owner) || !r.eq_ignore_ascii_case(repo))
        {
            return Err(Revoked);
        }
        if matches!(
            op,
            Read::Discussion { .. }
                | Read::DiscussionComments { .. }
                | Read::DiscussionReplies { .. }
        ) {
            return self.provider.base.join("graphql").map_err(|_| Revoked);
        }
        let mut url = self
            .provider
            .base
            .join(&format!("repos/{owner}/{repo}{suffix}"))
            .map_err(|_| Revoked)?;
        if let Read::FileContent {
            path, reference, ..
        }
        | Read::File {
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
        self.send(self.client.get(url), token).await
    }

    async fn write_get(&self, url: Url, token: &str) -> Check<Value> {
        let (data, _) = self
            .provider_response(self.client.get(url), token, true)
            .await?;
        serde_json::from_slice(&data).map_err(|_| Unavailable)
    }

    async fn send(&self, builder: reqwest::RequestBuilder, token: &str) -> Check<Value> {
        let (data, _) = self.response(builder, token).await?;
        serde_json::from_slice(&data).map_err(|_| Unavailable)
    }

    async fn response(
        &self,
        builder: reqwest::RequestBuilder,
        token: &str,
    ) -> Check<(Vec<u8>, bool)> {
        self.provider_response(builder, token, false).await
    }

    async fn provider_response(
        &self,
        builder: reqwest::RequestBuilder,
        token: &str,
        write_target: bool,
    ) -> Check<(Vec<u8>, bool)> {
        let request = builder
            .bearer_auth(token)
            .header("accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .build()
            .map_err(|_| Unavailable)?;
        if !self.provider.allows(request.url()) {
            return Err(Unavailable);
        }
        let mut response = self
            .client
            .execute(request)
            .await
            .map_err(|_| Unavailable)?;
        let headers = response.headers();
        let next = headers
            .get("link")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s.contains("rel=\"next\""));
        let status = response.status().as_u16();
        match status {
            403 | 404 if write_target => return Err(Unavailable),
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
        Ok((data, next))
    }

    async fn check(&self, request: &GitHubCheck) -> Decision {
        if self.config_hash.is_none() {
            return Revoked;
        }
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
        if data == b"health" {
            socket.write_all(b"ready").await?;
            return Ok(());
        }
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
    serve(provider, Store::configured()?, env::vars().collect()).await
}

pub async fn serve_production() -> Result<()> {
    ensure!(env::var("NODE_ENV")? == "production" && env::var_os("GITHUB_FIXTURE_PORT").is_none());
    let settings = tulipfarm_config::env_map_with_secret_files(&[
        "DATABASE_URL",
        "INTEGRATION_CREDENTIAL_KEY",
        "INTEGRATION_CREDENTIAL_PREVIOUS_KEYS",
        "GITHUB_CONFIG_HASH",
        "GITHUB_MCP_READ_BINDINGS",
    ])?;
    ensure!(
        settings
            .get("DATABASE_URL")
            .is_some_and(|s| !s.trim().is_empty())
    );
    let provider = Provider {
        base: Url::parse("https://api.github.com/")?,
        repository: None,
    };
    serve(provider, Store::history_worker().await?, settings).await
}

struct SocketGuard(PathBuf);

impl Drop for SocketGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

async fn serve(provider: Provider, store: Store, settings: HashMap<String, String>) -> Result<()> {
    let config_hash = match settings.get("GITHUB_CONFIG_HASH").map(String::as_str) {
        None | Some("disabled") => {
            if let Some(raw) = settings.get("GITHUB_MCP_READ_BINDINGS") {
                ensure!(serde_json::from_str::<Vec<Value>>(raw)?.is_empty());
            }
            None
        }
        Some(hash) if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) => {
            Some(hash.to_owned())
        }
        _ => anyhow::bail!("invalid GitHub configuration hash"),
    };
    let worker = Arc::new(Worker {
        bindings: mcp::Bindings::parse(
            settings
                .get("GITHUB_MCP_READ_BINDINGS")
                .map_or("[]", String::as_str),
        )?,
        pending: Mutex::new(HashMap::new()),
        store,
        keys: parse_keyring(&settings, "INTEGRATION_CREDENTIAL")?,
        config_hash,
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
    let lock = std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path.with_added_extension("lock"))?;
    lock.try_lock()?;
    if let Ok(existing) = path.symlink_metadata() {
        ensure!(existing.file_type().is_socket());
        std::fs::remove_file(&path)?;
    }
    let mut stop = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let listener = UnixListener::bind(&path)?;
    let guard = SocketGuard(path);
    std::fs::set_permissions(&guard.0, std::fs::Permissions::from_mode(0o600))?;
    let limit = Arc::new(Semaphore::new(8));
    println!("ready");
    loop {
        let (socket, _) = tokio::select! {
            result = listener.accept() => result?,
            _ = stop.recv() => return Ok(()),
            _ = tokio::signal::ctrl_c() => return Ok(()),
        };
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
