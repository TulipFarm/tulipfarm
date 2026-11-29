//! Lightweight S3-compatible object storage client (AWS S3, Cloudflare R2, MinIO).
//!
//! Mirrors `@tulipfarm/workspaces/object-storage` and `@tulipfarm/workspaces/chat-objects`
//! using AWS Signature Version 4 over `reqwest` without pulling in the full AWS SDK.

use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use chrono::Utc;
use futures_util::StreamExt;
use hmac::{Hmac, Mac};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::header::{CONTENT_LENGTH, CONTENT_TYPE, HOST, HeaderMap, HeaderName, HeaderValue};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::RwLock;
use url::Url;

type HmacSha256 = Hmac<Sha256>;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);
const AWS_URI_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');
const AWS_PATH_ENCODE_SET: &AsciiSet = &AWS_URI_ENCODE_SET.remove(b'/');

#[derive(Debug, Error)]
pub enum ObjectStorageError {
    #[error("invalid object storage configuration: {0}")]
    InvalidConfig(String),
    #[error("object storage credentials unavailable: {0}")]
    Credentials(String),
    #[error("object size mismatch")]
    SizeMismatch,
    #[error("object write unavailable: {0}")]
    WriteUnavailable(String),
    #[error("object read unavailable: {0}")]
    ReadUnavailable(String),
    #[error("object delete unavailable: {0}")]
    DeleteUnavailable(String),
}

#[derive(Debug, Clone)]
pub struct StaticCredentials {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedCredentials {
    creds: StaticCredentials,
    expires_at: Instant,
}

#[derive(Debug, Clone)]
enum CredentialSource {
    Static(StaticCredentials),
    EcsContainer {
        uri: String,
        auth_token: Option<String>,
        cache: Arc<RwLock<Option<CachedCredentials>>>,
    },
}

#[derive(Debug, Clone)]
pub struct ObjectStorageConfig {
    pub bucket: String,
    pub region: String,
    pub endpoint: Option<String>,
    pub path_style: bool,
    credentials: CredentialSource,
}

impl ObjectStorageConfig {
    /// Load chat/files object storage config from environment variables.
    /// Returns `Ok(None)` when neither `TULIPFARM_OBJECT_STORAGE_FILES_BUCKET` nor `CHAT_R2_*` is set.
    pub fn from_env() -> Result<Option<Self>, ObjectStorageError> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    pub fn from_lookup<F>(get: F) -> Result<Option<Self>, ObjectStorageError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let non_empty = |k: &str| {
            get(k)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };

        if let Some(bucket) = non_empty("TULIPFARM_OBJECT_STORAGE_FILES_BUCKET") {
            if !is_valid_bucket(&bucket) {
                return Err(ObjectStorageError::InvalidConfig(
                    "Invalid private chat object configuration".to_string(),
                ));
            }
            let endpoint = non_empty("TULIPFARM_OBJECT_STORAGE_ENDPOINT");
            let region = non_empty("TULIPFARM_OBJECT_STORAGE_REGION")
                .or_else(|| endpoint.as_ref().map(|_| "auto".to_string()))
                .ok_or_else(|| {
                    ObjectStorageError::InvalidConfig(
                        "TULIPFARM_OBJECT_STORAGE_REGION is required without an endpoint"
                            .to_string(),
                    )
                })?;

            let access_key = non_empty("TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID");
            let secret_key = non_empty("TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY");
            if access_key.is_some() != secret_key.is_some() {
                return Err(ObjectStorageError::InvalidConfig(
                    "Set both object storage keys or neither".to_string(),
                ));
            }

            let credentials = match (access_key, secret_key) {
                (Some(access_key_id), Some(secret_access_key)) => {
                    CredentialSource::Static(StaticCredentials {
                        access_key_id,
                        secret_access_key,
                        session_token: non_empty("TULIPFARM_OBJECT_STORAGE_SESSION_TOKEN"),
                    })
                }
                _ => resolve_default_credentials(&non_empty)?,
            };

            let path_style = match endpoint.as_deref() {
                Some(ep) => {
                    let parsed = Url::parse(ep).map_err(|_| {
                        ObjectStorageError::InvalidConfig(
                            "Invalid TULIPFARM_OBJECT_STORAGE_ENDPOINT URL".to_string(),
                        )
                    })?;
                    !parsed
                        .host_str()
                        .is_some_and(|h| h.ends_with(".amazonaws.com"))
                }
                None => false,
            };

            return Ok(Some(Self {
                bucket,
                region,
                endpoint,
                path_style,
                credentials,
            }));
        }

        let r2_account = non_empty("CHAT_R2_ACCOUNT_ID");
        let r2_bucket = non_empty("CHAT_R2_BUCKET");
        let r2_key = non_empty("CHAT_R2_ACCESS_KEY_ID");
        let r2_secret = non_empty("CHAT_R2_SECRET_ACCESS_KEY");

        if r2_account.is_none() && r2_bucket.is_none() && r2_key.is_none() && r2_secret.is_none() {
            return Ok(None);
        }

        let (Some(account), Some(bucket), Some(access_key_id), Some(secret_access_key)) =
            (r2_account, r2_bucket, r2_key, r2_secret)
        else {
            return Err(ObjectStorageError::InvalidConfig(
                "Invalid private chat object configuration".to_string(),
            ));
        };

        if account.len() != 32
            || !account
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || !is_valid_bucket(&bucket)
        {
            return Err(ObjectStorageError::InvalidConfig(
                "Invalid private chat object configuration".to_string(),
            ));
        }

        Ok(Some(Self {
            bucket,
            region: "auto".to_string(),
            endpoint: Some(format!("https://{account}.r2.cloudflarestorage.com")),
            path_style: true,
            credentials: CredentialSource::Static(StaticCredentials {
                access_key_id,
                secret_access_key,
                session_token: None,
            }),
        }))
    }
}

fn is_valid_bucket(bucket: &str) -> bool {
    let bytes = bucket.as_bytes();
    if bytes.len() < 3 || bytes.len() > 63 {
        return false;
    }
    let first = bytes[0];
    let last = bytes[bytes.len() - 1];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    if !(last.is_ascii_lowercase() || last.is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'.' || *b == b'-')
}

fn resolve_default_credentials<F>(non_empty: &F) -> Result<CredentialSource, ObjectStorageError>
where
    F: Fn(&str) -> Option<String>,
{
    if let (Some(access_key_id), Some(secret_access_key)) = (
        non_empty("AWS_ACCESS_KEY_ID"),
        non_empty("AWS_SECRET_ACCESS_KEY"),
    ) {
        return Ok(CredentialSource::Static(StaticCredentials {
            access_key_id,
            secret_access_key,
            session_token: non_empty("AWS_SESSION_TOKEN"),
        }));
    }

    if let Some(rel) = non_empty("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI") {
        let uri = if rel.starts_with('/') {
            format!("http://169.254.170.2{rel}")
        } else {
            format!("http://169.254.170.2/{rel}")
        };
        return Ok(CredentialSource::EcsContainer {
            uri,
            auth_token: non_empty("AWS_CONTAINER_AUTHORIZATION_TOKEN"),
            cache: Arc::new(RwLock::new(None)),
        });
    }

    if let Some(full) = non_empty("AWS_CONTAINER_CREDENTIALS_FULL_URI") {
        return Ok(CredentialSource::EcsContainer {
            uri: full,
            auth_token: non_empty("AWS_CONTAINER_AUTHORIZATION_TOKEN"),
            cache: Arc::new(RwLock::new(None)),
        });
    }

    Err(ObjectStorageError::Credentials(
        "No object storage credentials configured".to_string(),
    ))
}

#[derive(Debug, Clone)]
pub struct ObjectStore {
    config: ObjectStorageConfig,
    http: reqwest::Client,
}

#[derive(Debug, Deserialize)]
struct EcsCredentialResponse {
    #[serde(rename = "AccessKeyId")]
    access_key_id: String,
    #[serde(rename = "SecretAccessKey")]
    secret_access_key: String,
    #[serde(rename = "Token")]
    token: Option<String>,
    #[serde(rename = "Expiration")]
    expiration: Option<String>,
}

impl ObjectStore {
    pub fn new(config: ObjectStorageConfig) -> Result<Self, ObjectStorageError> {
        let http = reqwest::Client::builder()
            .timeout(DEFAULT_TIMEOUT)
            .build()
            .map_err(|e| ObjectStorageError::InvalidConfig(e.to_string()))?;
        Ok(Self { config, http })
    }

    pub fn from_env() -> Result<Option<Self>, ObjectStorageError> {
        match ObjectStorageConfig::from_env()? {
            Some(cfg) => Ok(Some(Self::new(cfg)?)),
            None => Ok(None),
        }
    }

    async fn resolve_credentials(&self) -> Result<StaticCredentials, ObjectStorageError> {
        match &self.config.credentials {
            CredentialSource::Static(c) => Ok(c.clone()),
            CredentialSource::EcsContainer {
                uri,
                auth_token,
                cache,
            } => {
                {
                    let guard = cache.read().await;
                    if let Some(cached) = guard.as_ref()
                        && cached.expires_at > Instant::now() + Duration::from_secs(60)
                    {
                        return Ok(cached.creds.clone());
                    }
                }
                let mut req = self.http.get(uri);
                if let Some(token) = auth_token {
                    req = req.header("Authorization", token);
                }
                let resp = req
                    .send()
                    .await
                    .map_err(|e| ObjectStorageError::Credentials(e.to_string()))?;
                if !resp.status().is_success() {
                    return Err(ObjectStorageError::Credentials(format!(
                        "ECS metadata returned {}",
                        resp.status()
                    )));
                }
                let body: EcsCredentialResponse = resp
                    .json()
                    .await
                    .map_err(|e| ObjectStorageError::Credentials(e.to_string()))?;
                let ttl = body
                    .expiration
                    .as_deref()
                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                    .map(|dt| {
                        let secs = (dt.with_timezone(&Utc) - Utc::now()).num_seconds();
                        Duration::from_secs(secs.max(120) as u64)
                    })
                    .unwrap_or_else(|| Duration::from_secs(600));
                let creds = StaticCredentials {
                    access_key_id: body.access_key_id,
                    secret_access_key: body.secret_access_key,
                    session_token: body.token,
                };
                *cache.write().await = Some(CachedCredentials {
                    creds: creds.clone(),
                    expires_at: Instant::now() + ttl,
                });
                Ok(creds)
            }
        }
    }

    fn build_object_url(&self, key: &str) -> Result<Url, ObjectStorageError> {
        let encoded_key = utf8_percent_encode(key.trim_start_matches('/'), AWS_PATH_ENCODE_SET);
        let raw = if let Some(endpoint) = &self.config.endpoint {
            let base = endpoint.trim_end_matches('/');
            if self.config.path_style {
                format!("{base}/{}/{encoded_key}", self.config.bucket)
            } else {
                let mut parsed = Url::parse(base)
                    .map_err(|e| ObjectStorageError::InvalidConfig(e.to_string()))?;
                let host = parsed
                    .host_str()
                    .ok_or_else(|| ObjectStorageError::InvalidConfig("missing host".to_string()))?
                    .to_string();
                parsed
                    .set_host(Some(&format!("{}.{host}", self.config.bucket)))
                    .map_err(|e| ObjectStorageError::InvalidConfig(e.to_string()))?;
                let trimmed = parsed.as_str().trim_end_matches('/');
                format!("{trimmed}/{encoded_key}")
            }
        } else {
            format!(
                "https://{}.s3.{}.amazonaws.com/{encoded_key}",
                self.config.bucket, self.config.region
            )
        };
        Url::parse(&raw).map_err(|e| ObjectStorageError::InvalidConfig(e.to_string()))
    }

    async fn sign_request(
        &self,
        method: &str,
        url: &Url,
        payload_hash: &str,
        extra_headers: &[(&str, &str)],
    ) -> Result<HeaderMap, ObjectStorageError> {
        let creds = self.resolve_credentials().await?;
        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();

        let host = match url.port() {
            Some(port) => format!("{}:{port}", url.host_str().unwrap_or_default()),
            None => url.host_str().unwrap_or_default().to_string(),
        };

        let mut canonical_headers_vec: Vec<(String, String)> = vec![
            ("host".to_string(), host.clone()),
            ("x-amz-content-sha256".to_string(), payload_hash.to_string()),
            ("x-amz-date".to_string(), amz_date.clone()),
        ];
        if let Some(token) = &creds.session_token {
            canonical_headers_vec.push(("x-amz-security-token".to_string(), token.clone()));
        }
        for (k, v) in extra_headers {
            canonical_headers_vec.push((k.to_ascii_lowercase(), v.trim().to_string()));
        }
        canonical_headers_vec.sort_by(|a, b| a.0.cmp(&b.0));

        let canonical_headers: String = canonical_headers_vec
            .iter()
            .map(|(k, v)| format!("{k}:{v}\n"))
            .collect();
        let signed_headers: String = canonical_headers_vec
            .iter()
            .map(|(k, _)| k.as_str())
            .collect::<Vec<_>>()
            .join(";");

        let canonical_uri = if url.path().is_empty() {
            "/"
        } else {
            url.path()
        };
        let canonical_query = url.query().unwrap_or("");
        let canonical_request = format!(
            "{method}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
        );
        let canonical_request_hash = sha256_hex(canonical_request.as_bytes());
        let credential_scope = format!("{date_stamp}/{}/s3/aws4_request", self.config.region);
        let string_to_sign =
            format!("AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{canonical_request_hash}");

        let signing_key =
            derive_signing_key(&creds.secret_access_key, &date_stamp, &self.config.region);
        let signature = hex::encode(hmac_sha256(&signing_key, string_to_sign.as_bytes()));
        let auth_header = format!(
            "AWS4-HMAC-SHA256 Credential={}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}",
            creds.access_key_id
        );

        let mut headers = HeaderMap::new();
        headers.insert(
            HOST,
            HeaderValue::from_str(&host)
                .map_err(|e| ObjectStorageError::InvalidConfig(e.to_string()))?,
        );
        headers.insert(
            HeaderName::from_static("x-amz-date"),
            HeaderValue::from_str(&amz_date)
                .map_err(|e| ObjectStorageError::InvalidConfig(e.to_string()))?,
        );
        headers.insert(
            HeaderName::from_static("x-amz-content-sha256"),
            HeaderValue::from_str(payload_hash)
                .map_err(|e| ObjectStorageError::InvalidConfig(e.to_string()))?,
        );
        if let Some(token) = &creds.session_token {
            headers.insert(
                HeaderName::from_static("x-amz-security-token"),
                HeaderValue::from_str(token)
                    .map_err(|e| ObjectStorageError::InvalidConfig(e.to_string()))?,
            );
        }
        for (k, v) in extra_headers {
            let name = HeaderName::from_bytes(k.as_bytes())
                .map_err(|e| ObjectStorageError::InvalidConfig(e.to_string()))?;
            let val = HeaderValue::from_str(v)
                .map_err(|e| ObjectStorageError::InvalidConfig(e.to_string()))?;
            headers.insert(name, val);
        }
        headers.insert(
            reqwest::header::AUTHORIZATION,
            HeaderValue::from_str(&auth_header)
                .map_err(|e| ObjectStorageError::InvalidConfig(e.to_string()))?,
        );
        Ok(headers)
    }

    /// Put bytes only if the key does not already exist (`If-None-Match: *`).
    /// HTTP 412 Precondition Failed is treated as idempotent success, matching `@tulipfarm/workspaces/chat-objects`.
    pub async fn put_if_absent(&self, key: &str, body: Bytes) -> Result<(), ObjectStorageError> {
        let url = self.build_object_url(key)?;
        let payload_hash = sha256_hex(&body);
        let len_str = body.len().to_string();
        let headers = self
            .sign_request(
                "PUT",
                &url,
                &payload_hash,
                &[
                    ("content-type", "application/octet-stream"),
                    ("if-none-match", "*"),
                ],
            )
            .await?;

        let resp = self
            .http
            .put(url)
            .headers(headers)
            .header(CONTENT_LENGTH, len_str)
            .header(CONTENT_TYPE, "application/octet-stream")
            .body(body)
            .send()
            .await
            .map_err(|e| ObjectStorageError::WriteUnavailable(e.to_string()))?;

        let status = resp.status();
        if status.is_success() || status.as_u16() == 412 {
            Ok(())
        } else {
            Err(ObjectStorageError::WriteUnavailable(format!(
                "S3 PUT failed with status {status}"
            )))
        }
    }

    /// Read exact `expected_bytes` from `key`, aborting if Content-Length or streamed length mismatches.
    pub async fn read(
        &self,
        key: &str,
        expected_bytes: usize,
    ) -> Result<Bytes, ObjectStorageError> {
        let url = self.build_object_url(key)?;
        let payload_hash = sha256_hex(&[]);
        let headers = self.sign_request("GET", &url, &payload_hash, &[]).await?;

        let resp = self
            .http
            .get(url)
            .headers(headers)
            .send()
            .await
            .map_err(|e| ObjectStorageError::ReadUnavailable(e.to_string()))?;

        if !resp.status().is_success() {
            return Err(ObjectStorageError::ReadUnavailable(format!(
                "S3 GET failed with status {}",
                resp.status()
            )));
        }

        if let Some(len) = resp.content_length()
            && len as usize != expected_bytes
        {
            return Err(ObjectStorageError::SizeMismatch);
        }

        let mut buf = Vec::with_capacity(expected_bytes.min(8 * 1024 * 1024));
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| ObjectStorageError::ReadUnavailable(e.to_string()))?;
            if buf.len() + chunk.len() > expected_bytes {
                return Err(ObjectStorageError::SizeMismatch);
            }
            buf.extend_from_slice(&chunk);
        }
        if buf.len() != expected_bytes {
            return Err(ObjectStorageError::SizeMismatch);
        }
        Ok(Bytes::from(buf))
    }

    /// Read an object up to `max_bytes` without requiring an exact pre-known size.
    pub async fn read_bounded(
        &self,
        key: &str,
        max_bytes: usize,
    ) -> Result<Bytes, ObjectStorageError> {
        let url = self.build_object_url(key)?;
        let payload_hash = sha256_hex(&[]);
        let headers = self.sign_request("GET", &url, &payload_hash, &[]).await?;

        let resp = self
            .http
            .get(url)
            .headers(headers)
            .send()
            .await
            .map_err(|e| ObjectStorageError::ReadUnavailable(e.to_string()))?;

        if !resp.status().is_success() {
            return Err(ObjectStorageError::ReadUnavailable(format!(
                "S3 GET failed with status {}",
                resp.status()
            )));
        }

        if let Some(len) = resp.content_length()
            && len as usize > max_bytes
        {
            return Err(ObjectStorageError::SizeMismatch);
        }

        let cap = resp
            .content_length()
            .map(|l| (l as usize).min(max_bytes))
            .unwrap_or(0)
            .min(8 * 1024 * 1024);
        let mut buf = Vec::with_capacity(cap);
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| ObjectStorageError::ReadUnavailable(e.to_string()))?;
            if buf.len() + chunk.len() > max_bytes {
                return Err(ObjectStorageError::SizeMismatch);
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(Bytes::from(buf))
    }

    /// Delete an object. Missing keys (404) are treated as success.
    pub async fn remove(&self, key: &str) -> Result<(), ObjectStorageError> {
        let url = self.build_object_url(key)?;
        let payload_hash = sha256_hex(&[]);
        let headers = self
            .sign_request("DELETE", &url, &payload_hash, &[])
            .await?;

        let resp = self
            .http
            .delete(url)
            .headers(headers)
            .send()
            .await
            .map_err(|e| ObjectStorageError::DeleteUnavailable(e.to_string()))?;

        let status = resp.status();
        if status.is_success() || status.as_u16() == 404 {
            Ok(())
        } else {
            Err(ObjectStorageError::DeleteUnavailable(format!(
                "S3 DELETE failed with status {status}"
            )))
        }
    }
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn derive_signing_key(secret: &str, date_stamp: &str, region: &str) -> Vec<u8> {
    let k_date = hmac_sha256(format!("AWS4{secret}").as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    hmac_sha256(&k_service, b"aws4_request")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn config_none_when_unset() {
        let cfg = ObjectStorageConfig::from_lookup(|_| None).unwrap();
        assert!(cfg.is_none());
    }

    #[test]
    fn config_parses_minio_endpoint_as_path_style() {
        let map: HashMap<&str, &str> = [
            ("TULIPFARM_OBJECT_STORAGE_FILES_BUCKET", "tulipfarm-dev"),
            ("TULIPFARM_OBJECT_STORAGE_ENDPOINT", "http://127.0.0.1:9000"),
            ("TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID", "minioadmin"),
            ("TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY", "minioadmin"),
        ]
        .into_iter()
        .collect();
        let cfg = ObjectStorageConfig::from_lookup(|k| map.get(k).map(|s| (*s).to_string()))
            .unwrap()
            .unwrap();
        assert_eq!(cfg.bucket, "tulipfarm-dev");
        assert_eq!(cfg.region, "auto");
        assert!(cfg.path_style);

        let store = ObjectStore::new(cfg).unwrap();
        let url = store.build_object_url("ws/files/abc").unwrap();
        assert_eq!(
            url.as_str(),
            "http://127.0.0.1:9000/tulipfarm-dev/ws/files/abc"
        );
    }

    #[test]
    fn config_parses_aws_s3_virtual_hosted() {
        let map: HashMap<&str, &str> = [
            ("TULIPFARM_OBJECT_STORAGE_FILES_BUCKET", "tf-prod-files"),
            ("TULIPFARM_OBJECT_STORAGE_REGION", "us-east-1"),
            ("TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID", "AKIA123"),
            ("TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY", "secret"),
        ]
        .into_iter()
        .collect();
        let cfg = ObjectStorageConfig::from_lookup(|k| map.get(k).map(|s| (*s).to_string()))
            .unwrap()
            .unwrap();
        assert!(!cfg.path_style);

        let store = ObjectStore::new(cfg).unwrap();
        let url = store.build_object_url("ws/files/abc").unwrap();
        assert_eq!(
            url.as_str(),
            "https://tf-prod-files.s3.us-east-1.amazonaws.com/ws/files/abc"
        );
    }

    #[test]
    fn config_parses_r2_fallback() {
        let map: HashMap<&str, &str> = [
            ("CHAT_R2_ACCOUNT_ID", "0123456789abcdef0123456789abcdef"),
            ("CHAT_R2_BUCKET", "chat-files"),
            ("CHAT_R2_ACCESS_KEY_ID", "key"),
            ("CHAT_R2_SECRET_ACCESS_KEY", "secret"),
        ]
        .into_iter()
        .collect();
        let cfg = ObjectStorageConfig::from_lookup(|k| map.get(k).map(|s| (*s).to_string()))
            .unwrap()
            .unwrap();
        assert_eq!(cfg.bucket, "chat-files");
        assert_eq!(cfg.region, "auto");
        assert!(cfg.path_style);
        assert_eq!(
            cfg.endpoint.as_deref(),
            Some("https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com")
        );
    }

    #[test]
    fn sigv4_derives_deterministic_signing_key() {
        let key = derive_signing_key(
            "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            "20120215",
            "us-east-1",
        );
        assert_eq!(key.len(), 32);
    }
}
