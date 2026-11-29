use std::env;
use std::fs;
use std::path::Path;
use std::process::Command;

use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{Result, StorageError};

type HmacSha256 = Hmac<Sha256>;

const GIT_AUTHOR_NAME: &str = "TulipFarm";
const GIT_AUTHOR_EMAIL: &str = "system@tulipfarm.invalid";
const STARTER_DIRECTORIES: &[&str] = &[
    "tables",
    "workflows",
    "agents",
    "skills",
    "integrations",
    "roles",
];

/// Seed metadata written into `soul.json` inside a workspace's starter Soul git bundle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoulSeed {
    pub workspace_id: String,
    pub created_by: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SoulManifest {
    template_version: u32,
    workspace_id: String,
    created_by: String,
    created_at: String,
}

/// Generated starter git bundle bytes and its deterministic commit SHA and SHA-256 digest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StarterBundle {
    pub commit: String,
    pub bytes: Vec<u8>,
    pub sha256: String,
}

/// Result of `initialize_soul` persisted onto `app.workspaces` and `tf_soul_head`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SoulHead {
    pub commit: String,
    pub bucket: String,
    pub key: String,
}

/// S3-compatible / R2 object storage configuration for Soul bundles.
#[derive(Debug, Clone)]
pub struct SoulStorageConfig {
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub force_path_style: bool,
}

impl SoulStorageConfig {
    /// Loads object storage configuration from `TULIPFARM_OBJECT_STORAGE_*` or `R2_*` env vars.
    pub fn from_env() -> Result<Self> {
        let endpoint = env::var("TULIPFARM_OBJECT_STORAGE_ENDPOINT")
            .or_else(|_| env::var("R2_ENDPOINT"))
            .map_err(|_| {
                StorageError::ObjectStorage(
                    "missing TULIPFARM_OBJECT_STORAGE_ENDPOINT / R2_ENDPOINT".to_owned(),
                )
            })?;
        let bucket = env::var("TULIPFARM_OBJECT_STORAGE_BUCKET")
            .or_else(|_| env::var("R2_BUCKET"))
            .map_err(|_| {
                StorageError::ObjectStorage(
                    "missing TULIPFARM_OBJECT_STORAGE_BUCKET / R2_BUCKET".to_owned(),
                )
            })?;
        let access_key_id = env::var("TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID")
            .or_else(|_| env::var("R2_ACCESS_KEY_ID"))
            .map_err(|_| {
                StorageError::ObjectStorage(
                    "missing TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID / R2_ACCESS_KEY_ID".to_owned(),
                )
            })?;
        let secret_access_key = env::var("TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY")
            .or_else(|_| env::var("R2_SECRET_ACCESS_KEY"))
            .map_err(|_| {
                StorageError::ObjectStorage(
                    "missing TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY / R2_SECRET_ACCESS_KEY"
                        .to_owned(),
                )
            })?;
        let region = env::var("TULIPFARM_OBJECT_STORAGE_REGION")
            .or_else(|_| env::var("R2_REGION"))
            .unwrap_or_else(|_| "auto".to_owned());
        let force_path_style = env::var("TULIPFARM_OBJECT_STORAGE_FORCE_PATH_STYLE")
            .map(|v| v != "false" && v != "0")
            .unwrap_or(true);
        Ok(Self {
            endpoint: endpoint.trim_end_matches('/').to_owned(),
            region,
            bucket,
            access_key_id,
            secret_access_key,
            force_path_style,
        })
    }

    pub fn soul_object_key(workspace_id: &str) -> String {
        format!("workspaces/{workspace_id}/soul/starter.bundle")
    }
}

/// Creates a deterministic git bundle containing the starter Soul repository for `seed`.
pub fn create_starter_bundle(seed: &SoulSeed) -> Result<StarterBundle> {
    let tmp = tempfile::tempdir()?;
    let repo_dir = tmp.path().join("repo");
    let bundle_path = tmp.path().join("starter.bundle");
    fs::create_dir_all(&repo_dir)?;

    run_git(
        &repo_dir,
        &["init", "--initial-branch=main", "--object-format=sha1"],
        &[],
    )?;

    let manifest = SoulManifest {
        template_version: 1,
        workspace_id: seed.workspace_id.clone(),
        created_by: seed.created_by.clone(),
        created_at: seed.created_at.clone(),
    };
    let manifest_json = format!("{}\n", serde_json::to_string_pretty(&manifest)?);
    fs::write(repo_dir.join("soul.json"), manifest_json)?;
    fs::write(repo_dir.join("skills-lock.json"), "{}\n")?;

    for dir in STARTER_DIRECTORIES {
        let dir_path = repo_dir.join(dir);
        fs::create_dir_all(&dir_path)?;
        fs::write(dir_path.join(".gitkeep"), "")?;
    }

    run_git(&repo_dir, &["add", "-A"], &[])?;

    let git_env = [
        ("GIT_AUTHOR_NAME", GIT_AUTHOR_NAME),
        ("GIT_AUTHOR_EMAIL", GIT_AUTHOR_EMAIL),
        ("GIT_COMMITTER_NAME", GIT_AUTHOR_NAME),
        ("GIT_COMMITTER_EMAIL", GIT_AUTHOR_EMAIL),
        ("GIT_AUTHOR_DATE", seed.created_at.as_str()),
        ("GIT_COMMITTER_DATE", seed.created_at.as_str()),
    ];
    run_git(
        &repo_dir,
        &["commit", "-m", "Initialize workspace soul"],
        &git_env,
    )?;

    let commit = run_git(&repo_dir, &["rev-parse", "refs/heads/main"], &[])?
        .trim()
        .to_owned();
    let bundle_str = bundle_path
        .to_str()
        .ok_or_else(|| StorageError::Soul("non-utf8 bundle path".to_owned()))?;
    run_git(
        &repo_dir,
        &["bundle", "create", bundle_str, "refs/heads/main"],
        &[],
    )?;

    let bytes = fs::read(&bundle_path)?;
    let sha256 = sha256_hex(&bytes);
    Ok(StarterBundle {
        commit,
        bytes,
        sha256,
    })
}

/// Verifies a starter Soul git bundle by bare-cloning it, running `git fsck --full --strict`,
/// and confirming `soul.json` matches `seed`. Returns the `refs/heads/main` commit SHA.
pub fn verify_starter_bundle(bundle_bytes: &[u8], seed: &SoulSeed) -> Result<String> {
    let tmp = tempfile::tempdir()?;
    let bundle_path = tmp.path().join("starter.bundle");
    let bare_dir = tmp.path().join("bare.git");
    fs::write(&bundle_path, bundle_bytes)?;

    let bundle_str = bundle_path
        .to_str()
        .ok_or_else(|| StorageError::Soul("non-utf8 bundle path".to_owned()))?;
    let bare_str = bare_dir
        .to_str()
        .ok_or_else(|| StorageError::Soul("non-utf8 bare repo path".to_owned()))?;

    run_git(tmp.path(), &["clone", "--bare", bundle_str, bare_str], &[])?;
    run_git(
        tmp.path(),
        &["--git-dir", bare_str, "fsck", "--full", "--strict"],
        &[],
    )?;

    let commit = run_git(
        tmp.path(),
        &["--git-dir", bare_str, "rev-parse", "refs/heads/main"],
        &[],
    )?
    .trim()
    .to_owned();
    let raw_manifest = run_git(
        tmp.path(),
        &["--git-dir", bare_str, "show", "refs/heads/main:soul.json"],
        &[],
    )?;
    let manifest: SoulManifest = serde_json::from_str(&raw_manifest)
        .map_err(|e| StorageError::Soul(format!("invalid soul.json in starter bundle: {e}")))?;

    if manifest.template_version != 1
        || manifest.workspace_id != seed.workspace_id
        || manifest.created_by != seed.created_by
        || manifest.created_at != seed.created_at
    {
        return Err(StorageError::Soul(
            "starter bundle soul.json does not match workspace seed".to_owned(),
        ));
    }

    Ok(commit)
}

/// Idempotently initializes the workspace's starter Soul bundle in S3/R2 object storage.
///
/// Mirrors `initializeSoul` in `packages/workspaces/src/soul.ts`:
/// 1. `GET` existing bundle; if found, verifies `x-amz-meta-sha256` and git bundle integrity.
/// 2. If 404, creates starter bundle and `PUT`s with `If-None-Match: *` and `x-amz-meta-sha256`.
/// 3. On 412 (concurrent creation), re-fetches and verifies the stored bundle.
pub async fn initialize_soul(
    http: &reqwest::Client,
    config: &SoulStorageConfig,
    seed: &SoulSeed,
) -> Result<SoulHead> {
    let key = SoulStorageConfig::soul_object_key(&seed.workspace_id);

    if let Some((existing_bytes, meta_sha256)) = s3_get_object(http, config, &key).await? {
        let actual_sha = sha256_hex(&existing_bytes);
        if let Some(expected_sha) = meta_sha256
            && expected_sha != actual_sha
        {
            return Err(StorageError::Soul(format!(
                "stored starter bundle sha256 mismatch: metadata {expected_sha} != actual {actual_sha}"
            )));
        }
        let commit = verify_starter_bundle(&existing_bytes, seed)?;
        return Ok(SoulHead {
            commit,
            bucket: config.bucket.clone(),
            key,
        });
    }

    let bundle = create_starter_bundle(seed)?;
    let put_status =
        s3_put_object_if_absent(http, config, &key, &bundle.bytes, &bundle.sha256).await?;
    if put_status == reqwest::StatusCode::PRECONDITION_FAILED {
        let (existing_bytes, meta_sha256) =
            s3_get_object(http, config, &key).await?.ok_or_else(|| {
                StorageError::Soul(
                    "starter bundle vanished after 412 precondition failed".to_owned(),
                )
            })?;
        let actual_sha = sha256_hex(&existing_bytes);
        if let Some(expected_sha) = meta_sha256
            && expected_sha != actual_sha
        {
            return Err(StorageError::Soul(format!(
                "concurrent starter bundle sha256 mismatch: {expected_sha} != {actual_sha}"
            )));
        }
        let commit = verify_starter_bundle(&existing_bytes, seed)?;
        return Ok(SoulHead {
            commit,
            bucket: config.bucket.clone(),
            key,
        });
    }

    Ok(SoulHead {
        commit: bundle.commit,
        bucket: config.bucket.clone(),
        key,
    })
}

fn run_git(cwd: &Path, args: &[&str], envs: &[(&str, &str)]) -> Result<String> {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd).args(args);
    cmd.env("GIT_CONFIG_NOSYSTEM", "1");
    cmd.env("GIT_CONFIG_GLOBAL", "/dev/null");
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let output = cmd
        .output()
        .map_err(|e| StorageError::Soul(format!("failed to spawn git {}: {e}", args.join(" "))))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(StorageError::Soul(format!(
            "git {} failed ({}): {}",
            args.join(" "),
            output.status,
            stderr.trim()
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

// Lightweight AWS Signature Version 4 for S3/R2 GetObject and PutObject.
const URI_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'`')
    .add(b'{')
    .add(b'}')
    .add(b'+')
    .add(b':')
    .add(b'=')
    .add(b'@')
    .add(b'[')
    .add(b']')
    .add(b'\\')
    .add(b'^')
    .add(b'|');

fn build_object_url(config: &SoulStorageConfig, key: &str) -> Result<(String, String, String)> {
    let parsed = url::Url::parse(&config.endpoint).map_err(|e| {
        StorageError::ObjectStorage(format!("invalid object storage endpoint: {e}"))
    })?;
    let encoded_key = key
        .split('/')
        .map(|seg| utf8_percent_encode(seg, URI_ENCODE_SET).to_string())
        .collect::<Vec<_>>()
        .join("/");

    let (host, canonical_uri, full_url) = if config.force_path_style {
        let host = match parsed.port() {
            Some(p) => format!("{}:{p}", parsed.host_str().unwrap_or_default()),
            None => parsed.host_str().unwrap_or_default().to_owned(),
        };
        let uri = format!("/{}/{encoded_key}", config.bucket);
        let full = format!("{}{uri}", config.endpoint);
        (host, uri, full)
    } else {
        let base_host = parsed.host_str().unwrap_or_default();
        let host = match parsed.port() {
            Some(p) => format!("{}.{base_host}:{p}", config.bucket),
            None => format!("{}.{base_host}", config.bucket),
        };
        let uri = format!("/{encoded_key}");
        let full = format!("{}://{host}{uri}", parsed.scheme());
        (host, uri, full)
    };
    Ok((host, canonical_uri, full_url))
}

fn sign_sigv4(
    config: &SoulStorageConfig,
    method: &str,
    host: &str,
    canonical_uri: &str,
    payload_hash: &str,
    extra_headers: &[(&str, &str)],
    now: DateTime<Utc>,
) -> (String, String) {
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();

    let mut headers: Vec<(&str, &str)> = vec![
        ("host", host),
        ("x-amz-content-sha256", payload_hash),
        ("x-amz-date", amz_date.as_str()),
    ];
    headers.extend_from_slice(extra_headers);
    headers.sort_by(|a, b| a.0.cmp(b.0));

    let canonical_headers = headers
        .iter()
        .map(|(k, v)| format!("{k}:{}\n", v.trim()))
        .collect::<String>();
    let signed_headers = headers
        .iter()
        .map(|(k, _)| *k)
        .collect::<Vec<_>>()
        .join(";");

    let canonical_request = format!(
        "{method}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );
    let request_hash = sha256_hex(canonical_request.as_bytes());
    let credential_scope = format!("{date_stamp}/{}/s3/aws4_request", config.region);
    let string_to_sign =
        format!("AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{request_hash}");

    let k_date = hmac_sha256(
        format!("AWS4{}", config.secret_access_key).as_bytes(),
        date_stamp.as_bytes(),
    );
    let k_region = hmac_sha256(&k_date, config.region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}",
        config.access_key_id
    );
    (amz_date, authorization)
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key size");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

async fn s3_get_object(
    http: &reqwest::Client,
    config: &SoulStorageConfig,
    key: &str,
) -> Result<Option<(Vec<u8>, Option<String>)>> {
    let (host, canonical_uri, full_url) = build_object_url(config, key)?;
    let empty_hash = sha256_hex(b"");
    let (amz_date, auth) = sign_sigv4(
        config,
        "GET",
        &host,
        &canonical_uri,
        &empty_hash,
        &[],
        Utc::now(),
    );

    let resp = http
        .get(&full_url)
        .header("host", &host)
        .header("x-amz-content-sha256", &empty_hash)
        .header("x-amz-date", &amz_date)
        .header("authorization", &auth)
        .send()
        .await?;

    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(StorageError::ObjectStorage(format!(
            "S3 GET {key} failed with status {}",
            resp.status()
        )));
    }
    let meta_sha = resp
        .headers()
        .get("x-amz-meta-sha256")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let bytes = resp.bytes().await?.to_vec();
    Ok(Some((bytes, meta_sha)))
}

async fn s3_put_object_if_absent(
    http: &reqwest::Client,
    config: &SoulStorageConfig,
    key: &str,
    bytes: &[u8],
    sha256: &str,
) -> Result<reqwest::StatusCode> {
    let (host, canonical_uri, full_url) = build_object_url(config, key)?;
    let extra = [
        ("content-type", "application/octet-stream"),
        ("if-none-match", "*"),
        ("x-amz-meta-sha256", sha256),
    ];
    let (amz_date, auth) = sign_sigv4(
        config,
        "PUT",
        &host,
        &canonical_uri,
        sha256,
        &extra,
        Utc::now(),
    );

    let resp = http
        .put(&full_url)
        .header("host", &host)
        .header("content-type", "application/octet-stream")
        .header("if-none-match", "*")
        .header("x-amz-meta-sha256", sha256)
        .header("x-amz-content-sha256", sha256)
        .header("x-amz-date", &amz_date)
        .header("authorization", &auth)
        .body(bytes.to_vec())
        .send()
        .await?;

    let status = resp.status();
    if status.is_success() || status == reqwest::StatusCode::PRECONDITION_FAILED {
        return Ok(status);
    }
    Err(StorageError::ObjectStorage(format!(
        "S3 PUT {key} failed with status {status}"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starter_bundle_creation_is_deterministic_and_verifies() {
        let seed = SoulSeed {
            workspace_id: "d66cde96-892c-42e8-9307-14801bcce8cd".to_owned(),
            created_by: "user_123".to_owned(),
            created_at: "2026-01-15T12:00:00.000Z".to_owned(),
        };

        let bundle1 = create_starter_bundle(&seed).expect("create starter bundle 1");
        let bundle2 = create_starter_bundle(&seed).expect("create starter bundle 2");

        assert_eq!(bundle1.commit, bundle2.commit);
        assert_eq!(bundle1.commit.len(), 40);
        assert_eq!(bundle1.sha256, bundle2.sha256);

        let verified_commit = verify_starter_bundle(&bundle1.bytes, &seed).expect("verify bundle");
        assert_eq!(verified_commit, bundle1.commit);

        // Mismatched seed must fail verification
        let wrong_seed = SoulSeed {
            created_by: "user_other".to_owned(),
            ..seed
        };
        assert!(verify_starter_bundle(&bundle1.bytes, &wrong_seed).is_err());
    }
}
