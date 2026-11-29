use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};
use hmac::{Hmac, Mac};
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;

use crate::error::{Result, StorageError};

type HmacSha256 = Hmac<Sha256>;

const DEFAULT_R2_ENDPOINT: &str =
    "https://8814d00cb5fea3365054df9cee16776b.r2.cloudflarestorage.com";
const ECS_METADATA_HOST: &str = "http://169.254.170.2";
const ECS_CREDENTIAL_REFRESH_SKEW_SECS: i64 = 300;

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

/// Resolved AWS/S3 credentials ready for SigV4 signing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAwsCredentials {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedEcsCredentials {
    creds: ResolvedAwsCredentials,
    expiration: DateTime<Utc>,
}

/// Shared cache for ECS task IAM role credentials.
#[derive(Debug, Default, Clone)]
pub struct EcsCredentialCache(Arc<RwLock<Option<CachedEcsCredentials>>>);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct EcsCredentialsResponse {
    access_key_id: String,
    secret_access_key: String,
    token: Option<String>,
    expiration: Option<String>,
}

/// Credential source for S3 / R2 Soul object storage.
#[derive(Debug, Clone)]
pub enum SoulCredentials {
    Static(ResolvedAwsCredentials),
    EcsContainer {
        endpoint: String,
        auth_token: Option<String>,
        cache: EcsCredentialCache,
    },
}

impl SoulCredentials {
    pub fn static_keys(
        access_key_id: impl Into<String>,
        secret_access_key: impl Into<String>,
        session_token: Option<String>,
    ) -> Self {
        Self::Static(ResolvedAwsCredentials {
            access_key_id: access_key_id.into(),
            secret_access_key: secret_access_key.into(),
            session_token,
        })
    }

    pub fn ecs_container(endpoint: impl Into<String>, auth_token: Option<String>) -> Self {
        Self::EcsContainer {
            endpoint: endpoint.into(),
            auth_token,
            cache: EcsCredentialCache::default(),
        }
    }

    /// Resolves active credentials, fetching and caching from the ECS task metadata endpoint when needed.
    pub async fn resolve(&self, http: &reqwest::Client) -> Result<ResolvedAwsCredentials> {
        match self {
            Self::Static(creds) => Ok(creds.clone()),
            Self::EcsContainer {
                endpoint,
                auth_token,
                cache,
            } => {
                let now = Utc::now();
                let refresh_cutoff = now + Duration::seconds(ECS_CREDENTIAL_REFRESH_SKEW_SECS);
                {
                    let guard = cache.0.read().await;
                    if let Some(entry) = guard.as_ref()
                        && entry.expiration > refresh_cutoff
                    {
                        return Ok(entry.creds.clone());
                    }
                }

                let mut req = http.get(endpoint);
                if let Some(token) = auth_token {
                    req = req.header("authorization", token);
                }
                let resp = req.send().await.map_err(|e| {
                    StorageError::ObjectStorage(format!(
                        "failed to fetch ECS task credentials from {endpoint}: {e}"
                    ))
                })?;
                if !resp.status().is_success() {
                    return Err(StorageError::ObjectStorage(format!(
                        "ECS task credentials endpoint returned status {}",
                        resp.status()
                    )));
                }
                let body = resp.bytes().await?;
                let parsed: EcsCredentialsResponse =
                    serde_json::from_slice(&body).map_err(|e| {
                        StorageError::ObjectStorage(format!(
                            "invalid ECS task credentials JSON: {e}"
                        ))
                    })?;

                let expiration = parsed
                    .expiration
                    .as_deref()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .map(|dt| dt.with_timezone(&Utc))
                    .unwrap_or_else(|| now + Duration::minutes(15));

                let creds = ResolvedAwsCredentials {
                    access_key_id: parsed.access_key_id,
                    secret_access_key: parsed.secret_access_key,
                    session_token: parsed.token,
                };
                let mut guard = cache.0.write().await;
                *guard = Some(CachedEcsCredentials {
                    creds: creds.clone(),
                    expiration,
                });
                Ok(creds)
            }
        }
    }
}

/// S3-compatible / R2 object storage configuration for Soul bundles.
#[derive(Debug, Clone)]
pub struct SoulStorageConfig {
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub credentials: SoulCredentials,
    pub force_path_style: bool,
}

fn non_empty(env: &HashMap<String, String>, key: &str) -> Option<String> {
    env.get(key)
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
}

fn resolve_credentials_from_map(env: &HashMap<String, String>) -> Result<(SoulCredentials, bool)> {
    let tf_ak = non_empty(env, "TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID");
    let tf_sk = non_empty(env, "TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY");
    if tf_ak.is_some() != tf_sk.is_some() {
        return Err(StorageError::ObjectStorage(
            "set both TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID and TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY or neither".to_owned(),
        ));
    }
    if let (Some(ak), Some(sk)) = (tf_ak, tf_sk) {
        let token = non_empty(env, "TULIPFARM_OBJECT_STORAGE_SESSION_TOKEN")
            .or_else(|| non_empty(env, "AWS_SESSION_TOKEN"));
        return Ok((SoulCredentials::static_keys(ak, sk, token), false));
    }

    let aws_ak = non_empty(env, "AWS_ACCESS_KEY_ID");
    let aws_sk = non_empty(env, "AWS_SECRET_ACCESS_KEY");
    if aws_ak.is_some() != aws_sk.is_some() {
        return Err(StorageError::ObjectStorage(
            "set both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY or neither".to_owned(),
        ));
    }
    if let (Some(ak), Some(sk)) = (aws_ak, aws_sk) {
        let token = non_empty(env, "AWS_SESSION_TOKEN");
        return Ok((SoulCredentials::static_keys(ak, sk, token), false));
    }

    let r2_ak = non_empty(env, "R2_ACCESS_KEY_ID");
    let r2_sk = non_empty(env, "R2_SECRET_ACCESS_KEY");
    if r2_ak.is_some() != r2_sk.is_some() {
        return Err(StorageError::ObjectStorage(
            "set both R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY or neither".to_owned(),
        ));
    }
    if let (Some(ak), Some(sk)) = (r2_ak, r2_sk) {
        return Ok((SoulCredentials::static_keys(ak, sk, None), true));
    }

    if let Some(rel_uri) = non_empty(env, "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI") {
        let endpoint = if rel_uri.starts_with('/') {
            format!("{ECS_METADATA_HOST}{rel_uri}")
        } else {
            format!("{ECS_METADATA_HOST}/{rel_uri}")
        };
        return Ok((SoulCredentials::ecs_container(endpoint, None), false));
    }

    if let Some(full_uri) = non_empty(env, "AWS_CONTAINER_CREDENTIALS_FULL_URI") {
        let auth_token = if let Some(tok) = non_empty(env, "AWS_CONTAINER_AUTHORIZATION_TOKEN") {
            Some(tok)
        } else if let Some(tok_file) = non_empty(env, "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE") {
            let raw = fs::read_to_string(&tok_file).map_err(|e| {
                StorageError::ObjectStorage(format!(
                    "failed to read AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE '{tok_file}': {e}"
                ))
            })?;
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            }
        } else {
            None
        };
        return Ok((SoulCredentials::ecs_container(full_uri, auth_token), false));
    }

    Err(StorageError::ObjectStorage(
        "missing object storage credentials (set TULIPFARM_OBJECT_STORAGE_*, AWS_*, R2_*, or ECS container credentials)".to_owned(),
    ))
}

impl SoulStorageConfig {
    /// Loads object storage configuration from process environment variables.
    pub fn from_env() -> Result<Self> {
        let map: HashMap<String, String> = env::vars().collect();
        Self::from_map(&map)
    }

    /// Loads object storage configuration from a key-value map.
    ///
    /// Supports AWS S3 (`TULIPFARM_OBJECT_STORAGE_SOUL_BUCKET`, `AWS_REGION`, ECS task IAM roles),
    /// MinIO / custom S3 endpoints (`TULIPFARM_OBJECT_STORAGE_ENDPOINT`), and Cloudflare R2 (`R2_*`).
    pub fn from_map(env: &HashMap<String, String>) -> Result<Self> {
        let s3_soul_bucket = non_empty(env, "TULIPFARM_OBJECT_STORAGE_SOUL_BUCKET");
        let s3_bucket = non_empty(env, "TULIPFARM_OBJECT_STORAGE_BUCKET");
        let has_s3_bucket = s3_soul_bucket.is_some() || s3_bucket.is_some();

        let bucket = s3_soul_bucket
            .or_else(|| non_empty(env, "R2_SOUL_BUCKET"))
            .or(s3_bucket)
            .or_else(|| non_empty(env, "R2_BUCKET"))
            .ok_or_else(|| {
                StorageError::ObjectStorage(
                    "missing TULIPFARM_OBJECT_STORAGE_SOUL_BUCKET / R2_SOUL_BUCKET / TULIPFARM_OBJECT_STORAGE_BUCKET / R2_BUCKET".to_owned(),
                )
            })?;

        let (credentials, is_r2_creds) = resolve_credentials_from_map(env)?;

        let explicit_endpoint = non_empty(env, "TULIPFARM_OBJECT_STORAGE_ENDPOINT")
            .or_else(|| non_empty(env, "R2_ENDPOINT"));

        let use_aws_s3 = explicit_endpoint.is_none() && (has_s3_bucket || !is_r2_creds);

        let region = non_empty(env, "TULIPFARM_OBJECT_STORAGE_REGION")
            .or_else(|| non_empty(env, "AWS_REGION"))
            .or_else(|| non_empty(env, "R2_REGION"))
            .unwrap_or_else(|| {
                if use_aws_s3 {
                    "us-east-1".to_owned()
                } else {
                    "auto".to_owned()
                }
            });

        let endpoint = match explicit_endpoint {
            Some(ep) => ep.trim_end_matches('/').to_owned(),
            None if use_aws_s3 => format!("https://s3.{region}.amazonaws.com"),
            None => DEFAULT_R2_ENDPOINT.to_owned(),
        };

        let is_amazonaws = url::Url::parse(&endpoint)
            .ok()
            .and_then(|u| u.host_str().map(|h| h.ends_with(".amazonaws.com")))
            .unwrap_or(false);

        let force_path_style = non_empty(env, "TULIPFARM_OBJECT_STORAGE_FORCE_PATH_STYLE")
            .map(|v| v != "false" && v != "0")
            .unwrap_or(!is_amazonaws);

        Ok(Self {
            endpoint,
            region,
            bucket,
            credentials,
            force_path_style,
        })
    }

    pub fn soul_object_key(workspace_id: &str) -> String {
        format!("workspaces/{workspace_id}/soul/initial.bundle")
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

struct SigV4Request<'a> {
    method: &'a str,
    host: &'a str,
    canonical_uri: &'a str,
    payload_hash: &'a str,
    extra_headers: &'a [(&'a str, &'a str)],
}

fn sign_sigv4(
    creds: &ResolvedAwsCredentials,
    region: &str,
    req: &SigV4Request<'_>,
    now: DateTime<Utc>,
) -> (String, String) {
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();

    let mut headers: Vec<(&str, &str)> = vec![
        ("host", req.host),
        ("x-amz-content-sha256", req.payload_hash),
        ("x-amz-date", amz_date.as_str()),
    ];
    if let Some(token) = creds.session_token.as_deref() {
        headers.push(("x-amz-security-token", token));
    }
    headers.extend_from_slice(req.extra_headers);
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
        "{}\n{}\n\n{canonical_headers}\n{signed_headers}\n{}",
        req.method, req.canonical_uri, req.payload_hash
    );
    let request_hash = sha256_hex(canonical_request.as_bytes());
    let credential_scope = format!("{date_stamp}/{region}/s3/aws4_request");
    let string_to_sign =
        format!("AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{request_hash}");

    let k_date = hmac_sha256(
        format!("AWS4{}", creds.secret_access_key).as_bytes(),
        date_stamp.as_bytes(),
    );
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}",
        creds.access_key_id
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
    let creds = config.credentials.resolve(http).await?;
    let (host, canonical_uri, full_url) = build_object_url(config, key)?;
    let empty_hash = sha256_hex(b"");
    let (amz_date, auth) = sign_sigv4(
        &creds,
        &config.region,
        &SigV4Request {
            method: "GET",
            host: &host,
            canonical_uri: &canonical_uri,
            payload_hash: &empty_hash,
            extra_headers: &[],
        },
        Utc::now(),
    );

    let mut req = http
        .get(&full_url)
        .header("host", &host)
        .header("x-amz-content-sha256", &empty_hash)
        .header("x-amz-date", &amz_date)
        .header("authorization", &auth);
    if let Some(token) = creds.session_token.as_deref() {
        req = req.header("x-amz-security-token", token);
    }
    let resp = req.send().await?;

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
    let creds = config.credentials.resolve(http).await?;
    let (host, canonical_uri, full_url) = build_object_url(config, key)?;
    let extra = [
        ("content-type", "application/x-git-bundle"),
        ("if-none-match", "*"),
        ("x-amz-meta-sha256", sha256),
    ];
    let (amz_date, auth) = sign_sigv4(
        &creds,
        &config.region,
        &SigV4Request {
            method: "PUT",
            host: &host,
            canonical_uri: &canonical_uri,
            payload_hash: sha256,
            extra_headers: &extra,
        },
        Utc::now(),
    );

    let mut req = http
        .put(&full_url)
        .header("host", &host)
        .header("content-type", "application/x-git-bundle")
        .header("if-none-match", "*")
        .header("x-amz-meta-sha256", sha256)
        .header("x-amz-content-sha256", sha256)
        .header("x-amz-date", &amz_date)
        .header("authorization", &auth);
    if let Some(token) = creds.session_token.as_deref() {
        req = req.header("x-amz-security-token", token);
    }
    let resp = req.body(bytes.to_vec()).send().await?;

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
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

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

    #[test]
    fn parses_aws_s3_soul_bucket_without_static_keys() {
        let mut env = HashMap::new();
        env.insert(
            "TULIPFARM_OBJECT_STORAGE_SOUL_BUCKET".to_owned(),
            "tulipfarm-prod-soul".to_owned(),
        );
        env.insert("AWS_REGION".to_owned(), "us-east-1".to_owned());
        env.insert(
            "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI".to_owned(),
            "/v2/credentials/abc-123".to_owned(),
        );

        let cfg = SoulStorageConfig::from_map(&env).expect("parse AWS S3 ECS config");
        assert_eq!(cfg.bucket, "tulipfarm-prod-soul");
        assert_eq!(cfg.region, "us-east-1");
        assert_eq!(cfg.endpoint, "https://s3.us-east-1.amazonaws.com");
        assert!(!cfg.force_path_style);
        assert_eq!(
            SoulStorageConfig::soul_object_key("ws-1"),
            "workspaces/ws-1/soul/initial.bundle"
        );
        match cfg.credentials {
            SoulCredentials::EcsContainer {
                ref endpoint,
                ref auth_token,
                ..
            } => {
                assert_eq!(endpoint, "http://169.254.170.2/v2/credentials/abc-123");
                assert!(auth_token.is_none());
            }
            SoulCredentials::Static(_) => panic!("expected ECS container credentials"),
        }
    }

    #[test]
    fn sigv4_includes_security_token_when_session_token_present() {
        let now = DateTime::parse_from_rfc3339("2026-11-29T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let payload_hash = sha256_hex(b"");

        let without_token = ResolvedAwsCredentials {
            access_key_id: "AKIAEXAMPLE".to_owned(),
            secret_access_key: "secret-key".to_owned(),
            session_token: None,
        };
        let with_token = ResolvedAwsCredentials {
            session_token: Some("session-tok-123".to_owned()),
            ..without_token.clone()
        };

        let req = SigV4Request {
            method: "GET",
            host: "bucket.s3.us-east-1.amazonaws.com",
            canonical_uri: "/workspaces/ws/soul/initial.bundle",
            payload_hash: &payload_hash,
            extra_headers: &[],
        };
        let (_, auth_no_tok) = sign_sigv4(&without_token, "us-east-1", &req, now);
        let (_, auth_with_tok) = sign_sigv4(&with_token, "us-east-1", &req, now);

        assert!(!auth_no_tok.contains("x-amz-security-token"));
        assert!(
            auth_with_tok.contains(
                "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token"
            )
        );
        assert_ne!(auth_no_tok, auth_with_tok);
    }

    #[tokio::test]
    async fn resolves_and_caches_ecs_container_credentials() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");

        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            let mut buf = [0u8; 1024];
            let n = socket.read(&mut buf).await.expect("read");
            let req_text = String::from_utf8_lossy(&buf[..n]).to_lowercase();
            assert!(req_text.contains("authorization: bearer test-ecs-token"));

            let body = r#"{"AccessKeyId":"ASIA123","SecretAccessKey":"sec456","Token":"tok789","Expiration":"2099-01-01T00:00:00Z"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            socket.write_all(resp.as_bytes()).await.expect("write");
        });

        let creds = SoulCredentials::ecs_container(
            format!("http://{addr}/creds"),
            Some("Bearer test-ecs-token".to_owned()),
        );
        let http = reqwest::Client::new();

        let first = creds.resolve(&http).await.expect("first resolve");
        assert_eq!(first.access_key_id, "ASIA123");
        assert_eq!(first.secret_access_key, "sec456");
        assert_eq!(first.session_token.as_deref(), Some("tok789"));

        // Second call must hit the cache (the mock server only accepts one connection).
        let second = creds.resolve(&http).await.expect("cached resolve");
        assert_eq!(second, first);

        server.await.expect("mock server exited cleanly");
    }
}
