use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::process::Command;
use tulipfarm_object_storage::SoulStorage;

use crate::error::WorkspaceStorageError;
use crate::provisioning::WorkspaceSeed;

const MAX_SOUL_BUNDLE_BYTES: usize = 1024 * 1024;
const STARTER_DIRS: &[&str] = &[
    "tables",
    "workflows",
    "agents",
    "skills",
    "integrations",
    "roles",
];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SoulManifest {
    template_version: u8,
    workspace_id: String,
    created_by: String,
    created_at: String,
}

#[derive(Clone, Debug)]
pub struct SoulResult {
    pub commit: String,
    pub bucket: String,
    pub key: String,
}

async fn run_git(
    dir: &Path,
    args: &[&str],
    seed: Option<&WorkspaceSeed>,
) -> Result<String, WorkspaceStorageError> {
    let mut cmd = Command::new("git");
    cmd.current_dir(dir)
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgSign=false",
        ])
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HOME", dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0");
    if let Some(s) = seed {
        cmd.env("GIT_AUTHOR_NAME", "TulipFarm")
            .env("GIT_AUTHOR_EMAIL", "system@tulipfarm.invalid")
            .env("GIT_COMMITTER_NAME", "TulipFarm")
            .env("GIT_COMMITTER_EMAIL", "system@tulipfarm.invalid")
            .env("GIT_AUTHOR_DATE", &s.created_at)
            .env("GIT_COMMITTER_DATE", &s.created_at);
    }
    let output = tokio::time::timeout(Duration::from_secs(30), cmd.output())
        .await
        .map_err(|_| WorkspaceStorageError::Soul("git command timed out".to_owned()))??;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(WorkspaceStorageError::Soul(format!(
            "git {:?} failed: {stderr}",
            args
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub async fn create_starter_bundle(
    seed: &WorkspaceSeed,
) -> Result<(String, Vec<u8>), WorkspaceStorageError> {
    let tmp = tempfile::Builder::new()
        .prefix("tulipfarm-soul-")
        .tempdir()?;
    let repo_dir = tmp.path().join("repository");
    tokio::fs::create_dir(&repo_dir).await?;
    run_git(
        &repo_dir,
        &["init", "--initial-branch=main", "--object-format=sha1"],
        None,
    )
    .await?;

    let manifest = SoulManifest {
        template_version: 1,
        workspace_id: seed.workspace_id.to_lowercase(),
        created_by: seed.created_by.to_lowercase(),
        created_at: seed.created_at.clone(),
    };
    let manifest_json = format!(
        "{}\n",
        serde_json::to_string_pretty(&manifest)
            .map_err(|e| WorkspaceStorageError::Soul(e.to_string()))?
    );
    tokio::fs::write(repo_dir.join("soul.json"), manifest_json.as_bytes()).await?;
    tokio::fs::write(repo_dir.join("skills-lock.json"), b"{}\n").await?;
    for dir_name in STARTER_DIRS {
        let sub = repo_dir.join(dir_name);
        tokio::fs::create_dir(&sub).await?;
        tokio::fs::write(sub.join(".gitkeep"), b"").await?;
    }
    run_git(&repo_dir, &["add", "--all"], None).await?;
    let msg = format!(
        "Initialize workspace Soul\n\nCreated-by: {}\nWorkspace: {}\nTemplate-version: 1",
        manifest.created_by, manifest.workspace_id
    );
    run_git(&repo_dir, &["commit", "-m", &msg], Some(seed)).await?;
    let commit = run_git(&repo_dir, &["rev-parse", "HEAD"], None)
        .await?
        .trim()
        .to_owned();
    let bundle_path = tmp.path().join("starter.bundle");
    let bundle_path_str = bundle_path.to_string_lossy().into_owned();
    run_git(
        &repo_dir,
        &["bundle", "create", &bundle_path_str, "--all"],
        None,
    )
    .await?;
    let body = tokio::fs::read(&bundle_path).await?;
    Ok((commit, body))
}

pub async fn verify_starter_bundle(
    body: &[u8],
    seed: &WorkspaceSeed,
) -> Result<String, WorkspaceStorageError> {
    let tmp = tempfile::Builder::new()
        .prefix("tulipfarm-soul-verify-")
        .tempdir()?;
    let bundle_path = tmp.path().join("starter.bundle");
    tokio::fs::write(&bundle_path, body).await?;
    run_git(
        tmp.path(),
        &["clone", "--bare", "starter.bundle", "repository"],
        None,
    )
    .await?;
    let repo_dir = tmp.path().join("repository");
    run_git(&repo_dir, &["fsck", "--full", "--strict"], None).await?;
    let soul_json = run_git(&repo_dir, &["show", "refs/heads/main:soul.json"], None).await?;
    let manifest: SoulManifest = serde_json::from_str(&soul_json)
        .map_err(|e| WorkspaceStorageError::Soul(format!("invalid soul.json: {e}")))?;
    if manifest.template_version != 1
        || manifest.workspace_id != seed.workspace_id.to_lowercase()
        || manifest.created_by != seed.created_by.to_lowercase()
        || manifest.created_at != seed.created_at
    {
        return Err(WorkspaceStorageError::Soul(
            "Stored Soul belongs to a different workspace creation".to_owned(),
        ));
    }
    let commit = run_git(&repo_dir, &["rev-parse", "refs/heads/main"], None)
        .await?
        .trim()
        .to_owned();
    Ok(commit)
}

async fn read_and_verify_stored(
    storage: &SoulStorage,
    key: &str,
    seed: &WorkspaceSeed,
) -> Result<Option<SoulResult>, WorkspaceStorageError> {
    let Some((bytes, metadata)) = storage
        .client
        .get_object_bytes(&storage.bucket, key)
        .await?
    else {
        return Ok(None);
    };
    if bytes.is_empty() || bytes.len() > MAX_SOUL_BUNDLE_BYTES {
        return Err(WorkspaceStorageError::Soul(
            "Invalid Soul object size".to_owned(),
        ));
    }
    let digest = hex::encode(Sha256::digest(&bytes));
    if metadata.get("sha256").map(String::as_str) != Some(digest.as_str()) {
        return Err(WorkspaceStorageError::Soul(
            "Stored Soul checksum mismatch".to_owned(),
        ));
    }
    let commit = verify_starter_bundle(&bytes, seed).await?;
    Ok(Some(SoulResult {
        commit,
        bucket: storage.bucket.clone(),
        key: key.to_owned(),
    }))
}

pub async fn initialize_soul(
    storage: &SoulStorage,
    seed: &WorkspaceSeed,
) -> Result<SoulResult, WorkspaceStorageError> {
    let workspace_id = seed.workspace_id.to_lowercase();
    let key = format!("workspaces/{workspace_id}/soul/initial.bundle");
    if let Some(existing) = read_and_verify_stored(storage, &key, seed).await? {
        return Ok(existing);
    }
    let (commit, body) = create_starter_bundle(seed).await?;
    let digest = hex::encode(Sha256::digest(&body));
    let created = storage
        .client
        .put_object_if_none_match(
            &storage.bucket,
            &key,
            &body,
            "application/octet-stream",
            &[("sha256", &digest)],
        )
        .await?;
    if !created {
        return read_and_verify_stored(storage, &key, seed)
            .await?
            .ok_or_else(|| {
                WorkspaceStorageError::Soul(
                    "Stored Soul disappeared after precondition conflict".to_owned(),
                )
            });
    }
    Ok(SoulResult {
        commit,
        bucket: storage.bucket.clone(),
        key,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::names::workspace_names;

    #[tokio::test]
    async fn starter_bundle_matches_typescript_commit_sha1()
    -> Result<(), Box<dyn std::error::Error>> {
        let ws_id = "11111111-2222-4333-8444-555555555555";
        let names = workspace_names(ws_id)?;
        assert_eq!(names.schema, "ws_11111111222243338444555555555555");
        assert_eq!(names.runtime, "ws_11111111222243338444555555555555_runtime");
        assert_eq!(
            names.migration,
            "ws_11111111222243338444555555555555_migration"
        );
        assert_eq!(
            names.confirmation,
            "ws_11111111222243338444555555555555_confirmation"
        );
        assert_eq!(
            names.custom_owner,
            "ws_11111111222243338444555555555555_owner"
        );

        let seed = WorkspaceSeed {
            workspace_id: ws_id.to_owned(),
            created_by: "22222222-3333-4444-8555-666666666666".to_owned(),
            created_at: "2026-01-01T00:00:00.000Z".to_owned(),
        };
        let (commit, bytes) = create_starter_bundle(&seed).await?;
        assert_eq!(commit, "c0763af9ae060142403dc3350d1f8ac1f73a4e12");
        let verified = verify_starter_bundle(&bytes, &seed).await?;
        assert_eq!(verified, commit);
        Ok(())
    }
}
