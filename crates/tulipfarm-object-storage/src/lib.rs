#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use chrono::Utc;
use futures_util::Stream;
use hmac::{Hmac, Mac};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::RwLock;

type HmacSha256 = Hmac<Sha256>;

const S3_PATH_ENCODE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~')
    .remove(b'/');

const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

#[derive(Debug, Error)]
pub enum ObjectStorageError {
    #[error("Object storage configuration error: {0}")]
    Config(String),
    #[error("Object storage request error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("Object storage returned unexpected status {0}")]
    Status(u16),
    #[error("Failed to resolve AWS credentials: {0}")]
    Credentials(String),
}

pub type ByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, reqwest::Error>> + Send>>;

pub struct StoredObject {
    pub body: ByteStream,
    pub content_type: String,
    pub content_length: u64,
}

#[derive(Clone)]
struct AwsCredentials {
    access_key_id: String,
    secret_access_key: String,
    session_token: Option<String>,
    expires_at: Option<Instant>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct EcsCredentialsResponse {
    access_key_id: String,
    secret_access_key: String,
    token: Option<String>,
    expiration: Option<String>,
}

#[derive(Clone)]
pub struct ObjectStorageClient {
    http: reqwest::Client,
    region: String,
    endpoint: Option<String>,
    path_style: bool,
    static_creds: Option<AwsCredentials>,
    ecs_creds_url: Option<String>,
    ecs_auth_token: Option<String>,
    cached_creds: Arc<RwLock<Option<AwsCredentials>>>,
}

impl ObjectStorageClient {
    pub fn from_env(env: &HashMap<String, String>) -> Result<Self, ObjectStorageError> {
        let endpoint = env
            .get("TULIPFARM_OBJECT_STORAGE_ENDPOINT")
            .filter(|v| !v.is_empty())
            .cloned();
        let region = env
            .get("TULIPFARM_OBJECT_STORAGE_REGION")
            .filter(|v| !v.is_empty())
            .cloned()
            .or_else(|| endpoint.as_ref().map(|_| "auto".to_owned()))
            .ok_or_else(|| {
                ObjectStorageError::Config(
                    "TULIPFARM_OBJECT_STORAGE_REGION is required without an endpoint".to_owned(),
                )
            })?;
        let access_key_id = env
            .get("TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID")
            .filter(|v| !v.is_empty())
            .cloned();
        let secret_access_key = env
            .get("TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY")
            .filter(|v| !v.is_empty())
            .cloned();
        if access_key_id.is_some() != secret_access_key.is_some() {
            return Err(ObjectStorageError::Config(
                "Set both object storage keys or neither".to_owned(),
            ));
        }
        let path_style = match &endpoint {
            Some(ep) => {
                let parsed = url::Url::parse(ep)
                    .map_err(|e| ObjectStorageError::Config(format!("invalid endpoint: {e}")))?;
                !parsed
                    .host_str()
                    .unwrap_or_default()
                    .ends_with(".amazonaws.com")
            }
            None => false,
        };
        let static_creds = match (access_key_id, secret_access_key) {
            (Some(ak), Some(sk)) => Some(AwsCredentials {
                access_key_id: ak,
                secret_access_key: sk,
                session_token: None,
                expires_at: None,
            }),
            _ => match (
                env.get("AWS_ACCESS_KEY_ID").filter(|v| !v.is_empty()),
                env.get("AWS_SECRET_ACCESS_KEY").filter(|v| !v.is_empty()),
            ) {
                (Some(ak), Some(sk)) => Some(AwsCredentials {
                    access_key_id: ak.clone(),
                    secret_access_key: sk.clone(),
                    session_token: env
                        .get("AWS_SESSION_TOKEN")
                        .filter(|v| !v.is_empty())
                        .cloned(),
                    expires_at: None,
                }),
                _ => None,
            },
        };
        let ecs_creds_url = env
            .get("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI")
            .filter(|v| !v.is_empty())
            .map(|rel| format!("http://169.254.170.2{rel}"))
            .or_else(|| {
                env.get("AWS_CONTAINER_CREDENTIALS_FULL_URI")
                    .filter(|v| !v.is_empty())
                    .cloned()
            });
        let ecs_auth_token = env
            .get("AWS_CONTAINER_AUTHORIZATION_TOKEN")
            .filter(|v| !v.is_empty())
            .cloned();
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self {
            http,
            region,
            endpoint,
            path_style,
            static_creds,
            ecs_creds_url,
            ecs_auth_token,
            cached_creds: Arc::new(RwLock::new(None)),
        })
    }

    async fn resolve_credentials(&self) -> Result<AwsCredentials, ObjectStorageError> {
        if let Some(creds) = &self.static_creds {
            return Ok(creds.clone());
        }
        {
            let guard = self.cached_creds.read().await;
            if let Some(creds) = guard.as_ref()
                && creds
                    .expires_at
                    .is_none_or(|exp| exp > Instant::now() + Duration::from_secs(60))
            {
                return Ok(creds.clone());
            }
        }
        let creds = if let Some(url) = &self.ecs_creds_url {
            let mut req = self.http.get(url);
            if let Some(token) = &self.ecs_auth_token {
                req = req.header("Authorization", token);
            }
            let resp = req.send().await?;
            if !resp.status().is_success() {
                return Err(ObjectStorageError::Credentials(format!(
                    "ECS credential endpoint returned {}",
                    resp.status()
                )));
            }
            parse_aws_creds_response(resp.json().await?)
        } else {
            self.fetch_imds_credentials().await?
        };
        let mut guard = self.cached_creds.write().await;
        *guard = Some(creds.clone());
        Ok(creds)
    }

    async fn fetch_imds_credentials(&self) -> Result<AwsCredentials, ObjectStorageError> {
        let token_resp = self
            .http
            .put("http://169.254.169.254/latest/api/token")
            .header("X-aws-ec2-metadata-token-ttl-seconds", "21600")
            .timeout(Duration::from_secs(2))
            .send()
            .await
            .map_err(|_| {
                ObjectStorageError::Credentials(
                    "No object storage credentials configured".to_owned(),
                )
            })?;
        if !token_resp.status().is_success() {
            return Err(ObjectStorageError::Credentials(
                "No object storage credentials configured".to_owned(),
            ));
        }
        let token = token_resp.text().await?;
        let role_resp = self
            .http
            .get("http://169.254.169.254/latest/meta-data/iam/security-credentials/")
            .header("X-aws-ec2-metadata-token", &token)
            .timeout(Duration::from_secs(2))
            .send()
            .await?;
        let role_name = role_resp
            .text()
            .await?
            .lines()
            .next()
            .unwrap_or_default()
            .trim()
            .to_owned();
        if role_name.is_empty() {
            return Err(ObjectStorageError::Credentials(
                "No IAM role found in IMDS".to_owned(),
            ));
        }
        let creds_resp = self
            .http
            .get(format!(
                "http://169.254.169.254/latest/meta-data/iam/security-credentials/{role_name}"
            ))
            .header("X-aws-ec2-metadata-token", &token)
            .timeout(Duration::from_secs(2))
            .send()
            .await?;
        if !creds_resp.status().is_success() {
            return Err(ObjectStorageError::Credentials(format!(
                "IMDS returned {}",
                creds_resp.status()
            )));
        }
        Ok(parse_aws_creds_response(creds_resp.json().await?))
    }

    pub async fn get_object(
        &self,
        bucket: &str,
        key: &str,
    ) -> Result<Option<StoredObject>, ObjectStorageError> {
        let creds = self.resolve_credentials().await?;
        let encoded_key =
            utf8_percent_encode(key.trim_start_matches('/'), S3_PATH_ENCODE).to_string();
        let (request_url, host, canonical_uri) = if let Some(ep) = &self.endpoint {
            let trimmed = ep.trim_end_matches('/');
            let parsed = url::Url::parse(trimmed)
                .map_err(|e| ObjectStorageError::Config(format!("invalid endpoint: {e}")))?;
            if self.path_style {
                let host = match parsed.port() {
                    Some(port) => format!("{}:{port}", parsed.host_str().unwrap_or_default()),
                    None => parsed.host_str().unwrap_or_default().to_owned(),
                };
                let uri = format!("/{bucket}/{encoded_key}");
                (format!("{trimmed}{uri}"), host, uri)
            } else {
                let base_host = parsed.host_str().unwrap_or_default();
                let host = match parsed.port() {
                    Some(port) => format!("{bucket}.{base_host}:{port}"),
                    None => format!("{bucket}.{base_host}"),
                };
                let uri = format!("/{encoded_key}");
                (format!("{}://{host}{uri}", parsed.scheme()), host, uri)
            }
        } else {
            let host = format!("{bucket}.s3.{}.amazonaws.com", self.region);
            let uri = format!("/{encoded_key}");
            (format!("https://{host}{uri}"), host, uri)
        };

        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();

        let mut canonical_headers =
            format!("host:{host}\nx-amz-content-sha256:{EMPTY_SHA256}\nx-amz-date:{amz_date}\n");
        let mut signed_headers = "host;x-amz-content-sha256;x-amz-date".to_owned();
        if let Some(token) = &creds.session_token {
            canonical_headers.push_str(&format!("x-amz-security-token:{token}\n"));
            signed_headers.push_str(";x-amz-security-token");
        }

        let canonical_request = format!(
            "GET\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{EMPTY_SHA256}"
        );
        let canonical_hash = hex::encode(Sha256::digest(canonical_request.as_bytes()));
        let scope = format!("{date_stamp}/{}/s3/aws4_request", self.region);
        let string_to_sign = format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{canonical_hash}");

        let signing_key = sigv4_signing_key(&creds.secret_access_key, &date_stamp, &self.region)?;
        let signature = hex::encode(hmac_sha256(&signing_key, string_to_sign.as_bytes())?);
        let authorization = format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
            creds.access_key_id
        );

        let mut req = self
            .http
            .get(&request_url)
            .header("x-amz-date", &amz_date)
            .header("x-amz-content-sha256", EMPTY_SHA256)
            .header("Authorization", authorization);
        if let Some(token) = &creds.session_token {
            req = req.header("x-amz-security-token", token);
        }

        let resp = req.send().await?;
        let status = resp.status();
        if status.as_u16() == 404 {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(ObjectStorageError::Status(status.as_u16()));
        }
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_owned();
        let content_length = resp.content_length().unwrap_or(0);
        Ok(Some(StoredObject {
            body: Box::pin(resp.bytes_stream()),
            content_type,
            content_length,
        }))
    }
}

fn parse_aws_creds_response(body: EcsCredentialsResponse) -> AwsCredentials {
    let expires_at = body.expiration.and_then(|exp| {
        chrono::DateTime::parse_from_rfc3339(&exp)
            .ok()
            .and_then(|dt| {
                let secs = (dt.with_timezone(&Utc) - Utc::now()).num_seconds();
                if secs > 0 {
                    Some(Instant::now() + Duration::from_secs(secs as u64))
                } else {
                    None
                }
            })
    });
    AwsCredentials {
        access_key_id: body.access_key_id,
        secret_access_key: body.secret_access_key,
        session_token: body.token,
        expires_at,
    }
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Result<Vec<u8>, ObjectStorageError> {
    let mut mac = HmacSha256::new_from_slice(key)
        .map_err(|_| ObjectStorageError::Credentials("invalid hmac key".to_owned()))?;
    mac.update(data);
    Ok(mac.finalize().into_bytes().to_vec())
}

fn sigv4_signing_key(
    secret: &str,
    date_stamp: &str,
    region: &str,
) -> Result<Vec<u8>, ObjectStorageError> {
    let k_date = hmac_sha256(format!("AWS4{secret}").as_bytes(), date_stamp.as_bytes())?;
    let k_region = hmac_sha256(&k_date, region.as_bytes())?;
    let k_service = hmac_sha256(&k_region, b"s3")?;
    hmac_sha256(&k_service, b"aws4_request")
}
