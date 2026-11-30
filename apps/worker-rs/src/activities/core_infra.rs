use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use chrono::Utc;
use deadpool_postgres::Pool;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tracing::info;
use tulipfarm_keyring::Keyring;
use tulipfarm_tables::{
    ProposalManifest, ProposalPlanInput, canonical_json, table_policy_receipt_sql,
    table_proposal_digest,
};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use url::Url;
use uuid::Uuid;

use crate::activities::email_delivery::{
    EmailDeliveryPayload, decrypt_email_delivery, lease_email_delivery, mark_email_delivery_failed,
    mark_email_delivery_sent,
};
use crate::config::EmailTransportConfig;

const ACS_EMAIL_API_VERSION: &str = "2023-03-31";
const ACS_POLL_MAX_ATTEMPTS: usize = 10;
const ACS_POLL_INTERVAL_MS: u64 = 500;
const AGENT_PREPARE_MAX_ATTEMPTS: i32 = 5;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmailMessage {
    pub subject: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub html: Option<String>,
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub reply_to: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct EmailSenderConfig {
    pub transport: Option<EmailTransportConfig>,
    pub default_from: String,
}

impl EmailSenderConfig {
    pub fn from_env() -> Self {
        let default_from = std::env::var("EMAIL_FROM")
            .or_else(|_| std::env::var("ACS_SENDER_ADDRESS"))
            .or_else(|_| std::env::var("SMTP_FROM_ADDRESS"))
            .or_else(|_| std::env::var("RESEND_FROM_ADDRESS"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "TulipFarm <no-reply@tulipfarm.ai>".to_string());

        let transport = if let (Ok(conn), Ok(sender)) = (
            std::env::var("ACS_CONNECTION_STRING"),
            std::env::var("ACS_SENDER_ADDRESS"),
        ) {
            let conn = conn.trim().to_string();
            let sender = sender.trim().to_string();
            if !conn.is_empty() && !sender.is_empty() {
                Some(EmailTransportConfig::Acs {
                    connection_string: conn,
                    sender_address: sender,
                })
            } else {
                None
            }
        } else if let Ok(api_key) = std::env::var("RESEND_API_KEY") {
            let api_key = api_key.trim().to_string();
            if !api_key.is_empty() {
                let api_base_url = std::env::var("RESEND_API_BASE_URL")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "https://api.resend.com".to_string());
                Some(EmailTransportConfig::Resend {
                    api_key,
                    sender_address: default_from.clone(),
                    api_base_url,
                })
            } else {
                None
            }
        } else if let (Ok(host), Ok(sender)) = (
            std::env::var("SMTP_HOST"),
            std::env::var("SMTP_FROM_ADDRESS"),
        ) {
            let host = host.trim().to_string();
            let sender = sender.trim().to_string();
            if !host.is_empty() && !sender.is_empty() {
                let port = std::env::var("SMTP_PORT")
                    .ok()
                    .and_then(|v| v.trim().parse::<u16>().ok())
                    .unwrap_or(587);
                let secure = std::env::var("SMTP_SECURE")
                    .ok()
                    .map(|v| v.trim() == "true")
                    .unwrap_or(port == 465);
                let require_tls = std::env::var("SMTP_REQUIRE_TLS")
                    .ok()
                    .map(|v| v.trim() == "true")
                    .unwrap_or(true);
                let user = std::env::var("SMTP_USER")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let password = std::env::var("SMTP_PASSWORD")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                Some(EmailTransportConfig::Smtp {
                    host,
                    port,
                    secure,
                    require_tls,
                    user,
                    password,
                    sender_address: sender,
                })
            } else {
                None
            }
        } else {
            None
        };

        Self {
            transport,
            default_from,
        }
    }

    pub fn from_transport(transport: Option<EmailTransportConfig>) -> Self {
        let default_from = match &transport {
            Some(EmailTransportConfig::Acs { sender_address, .. })
            | Some(EmailTransportConfig::Smtp { sender_address, .. })
            | Some(EmailTransportConfig::Resend { sender_address, .. }) => sender_address.clone(),
            None => "TulipFarm <no-reply@tulipfarm.ai>".to_string(),
        };
        Self {
            transport,
            default_from,
        }
    }
}

#[derive(Debug, Error)]
pub enum CoreInfraError {
    #[error("invalid uuid for {0}: {1}")]
    InvalidUuid(&'static str, String),
    #[error("email delivery not configured")]
    EmailDeliveryUnconfigured,
    #[error("email send failed: {0}")]
    EmailSend(String),
    #[error("storage error: {0}")]
    Storage(String),
    #[error("proposal error: {0}")]
    Proposal(String),
    #[error("conflict: {0}")]
    Conflict(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcsConnection {
    pub endpoint: Url,
    pub access_key: Vec<u8>,
}

pub fn parse_acs_connection_string(raw: &str) -> Result<AcsConnection, CoreInfraError> {
    let mut endpoint: Option<String> = None;
    let mut access_key: Option<String> = None;
    for part in raw.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            match k.trim().to_ascii_lowercase().as_str() {
                "endpoint" => endpoint = Some(v.trim().to_string()),
                "accesskey" => access_key = Some(v.trim().to_string()),
                _ => {}
            }
        }
    }
    let endpoint_str = endpoint.ok_or_else(|| {
        CoreInfraError::EmailSend("ACS connection string missing endpoint".into())
    })?;
    let key_b64 = access_key.ok_or_else(|| {
        CoreInfraError::EmailSend("ACS connection string missing accesskey".into())
    })?;
    let endpoint = Url::parse(&endpoint_str)
        .map_err(|e| CoreInfraError::EmailSend(format!("invalid ACS endpoint URL: {e}")))?;
    let access_key = BASE64
        .decode(key_b64.as_bytes())
        .map_err(|e| CoreInfraError::EmailSend(format!("invalid ACS base64 accesskey: {e}")))?;
    Ok(AcsConnection {
        endpoint,
        access_key,
    })
}

pub fn build_acs_send_payload(sender_address: &str, to: &str, message: &EmailMessage) -> Value {
    let mut content = serde_json::Map::new();
    content.insert("subject".into(), json!(message.subject));
    if let Some(html) = &message.html {
        content.insert("html".into(), json!(html));
    }
    if let Some(text) = &message.text {
        content.insert("plainText".into(), json!(text));
    }
    let mut payload = serde_json::Map::new();
    payload.insert("senderAddress".into(), json!(sender_address));
    payload.insert("content".into(), Value::Object(content));
    payload.insert("recipients".into(), json!({ "to": [{ "address": to }] }));
    if let Some(reply_to) = &message.reply_to {
        payload.insert("replyTo".into(), json!([{ "address": reply_to }]));
    }
    Value::Object(payload)
}

pub fn build_resend_payload(from: &str, to: &str, message: &EmailMessage) -> Value {
    let mut body = serde_json::Map::new();
    body.insert("from".into(), json!(from));
    body.insert("to".into(), json!([to]));
    body.insert("subject".into(), json!(message.subject));
    if let Some(text) = &message.text {
        body.insert("text".into(), json!(text));
    }
    if let Some(html) = &message.html {
        body.insert("html".into(), json!(html));
    }
    if let Some(reply_to) = &message.reply_to {
        body.insert("reply_to".into(), json!(reply_to));
    }
    Value::Object(body)
}

pub fn sign_acs_request(
    method: &str,
    url: &Url,
    date_header: &str,
    body: &[u8],
    access_key: &[u8],
) -> Result<(String, String), CoreInfraError> {
    let content_hash = BASE64.encode(Sha256::digest(body));
    let host = match url.port() {
        Some(port) => format!("{}:{port}", url.host_str().unwrap_or_default()),
        None => url.host_str().unwrap_or_default().to_string(),
    };
    let path_and_query = match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_string(),
    };
    let string_to_sign = format!(
        "{}\n{}\n{};{};{}",
        method.to_ascii_uppercase(),
        path_and_query,
        date_header,
        host,
        content_hash
    );
    let mut mac = Hmac::<Sha256>::new_from_slice(access_key)
        .map_err(|e| CoreInfraError::EmailSend(format!("invalid HMAC key: {e}")))?;
    mac.update(string_to_sign.as_bytes());
    let signature = BASE64.encode(mac.finalize().into_bytes());
    let auth = format!(
        "HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature={signature}"
    );
    Ok((content_hash, auth))
}

fn escape_html(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub fn render_email_delivery(payload: &EmailDeliveryPayload) -> (String, EmailMessage) {
    match payload {
        EmailDeliveryPayload::Invitation {
            email,
            url,
            workspace_name,
            expires_at,
        } => {
            let ws = workspace_name.as_deref().unwrap_or("a workspace");
            let exp_text = expires_at
                .as_deref()
                .map(|e| format!(" This invitation expires at {e}."))
                .unwrap_or_default();
            let safe_ws = escape_html(ws);
            let safe_url = escape_html(url);
            let safe_exp = escape_html(&exp_text);
            (
                email.clone(),
                EmailMessage {
                    subject: format!("You're invited to join {ws} on TulipFarm"),
                    text: Some(format!(
                        "You have been invited to join {ws} on TulipFarm.\n\nAccept your invitation: {url}{exp_text}"
                    )),
                    html: Some(format!(
                        "<p>You have been invited to join <strong>{safe_ws}</strong> on TulipFarm.</p><p><a href=\"{safe_url}\">Accept your invitation</a></p><p>{safe_exp}</p>"
                    )),
                    from: None,
                    reply_to: None,
                },
            )
        }
        EmailDeliveryPayload::MagicLink { email, url } => {
            let safe_url = escape_html(url);
            (
                email.clone(),
                EmailMessage {
                    subject: "Sign in to TulipFarm".to_string(),
                    text: Some(format!(
                        "Use this link to sign in to TulipFarm (valid for 15 minutes): {url}"
                    )),
                    html: Some(format!(
                        "<p>Click below to sign in to TulipFarm. This link expires in 15 minutes.</p><p><a href=\"{safe_url}\">Sign in to TulipFarm</a></p>"
                    )),
                    from: None,
                    reply_to: None,
                },
            )
        }
        EmailDeliveryPayload::PasswordReset { email, url } => {
            let safe_url = escape_html(url);
            (
                email.clone(),
                EmailMessage {
                    subject: "Reset your TulipFarm password".to_string(),
                    text: Some(format!(
                        "Use this link to reset your TulipFarm password (valid for 60 minutes): {url}"
                    )),
                    html: Some(format!(
                        "<p>Click below to reset your TulipFarm password. This link expires in 60 minutes.</p><p><a href=\"{safe_url}\">Reset password</a></p>"
                    )),
                    from: None,
                    reply_to: None,
                },
            )
        }
    }
}

pub fn build_smtp_data(from: &str, to: &str, message: &EmailMessage) -> String {
    let boundary = "tulipfarm-alt-boundary-v1";
    let mut out = String::new();
    out.push_str(&format!("From: {from}\r\n"));
    out.push_str(&format!("To: {to}\r\n"));
    out.push_str(&format!("Subject: {}\r\n", message.subject));
    if let Some(reply_to) = &message.reply_to {
        out.push_str(&format!("Reply-To: {reply_to}\r\n"));
    }
    out.push_str("MIME-Version: 1.0\r\n");

    match (&message.text, &message.html) {
        (Some(text), Some(html)) => {
            out.push_str(&format!(
                "Content-Type: multipart/alternative; boundary=\"{boundary}\"\r\n\r\n"
            ));
            out.push_str(&format!("--{boundary}\r\n"));
            out.push_str("Content-Type: text/plain; charset=utf-8\r\n\r\n");
            out.push_str(&dot_stuff(text));
            out.push_str(&format!("\r\n--{boundary}\r\n"));
            out.push_str("Content-Type: text/html; charset=utf-8\r\n\r\n");
            out.push_str(&dot_stuff(html));
            out.push_str(&format!("\r\n--{boundary}--\r\n"));
        }
        (None, Some(html)) => {
            out.push_str("Content-Type: text/html; charset=utf-8\r\n\r\n");
            out.push_str(&dot_stuff(html));
            out.push_str("\r\n");
        }
        (Some(text), None) => {
            out.push_str("Content-Type: text/plain; charset=utf-8\r\n\r\n");
            out.push_str(&dot_stuff(text));
            out.push_str("\r\n");
        }
        (None, None) => {
            out.push_str("Content-Type: text/plain; charset=utf-8\r\n\r\n\r\n");
        }
    }
    out.push_str(".\r\n");
    out
}

fn dot_stuff(body: &str) -> String {
    body.replace("\r\n", "\n")
        .split('\n')
        .map(|line| {
            if line.starts_with('.') {
                format!(".{line}")
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\r\n")
}

async fn send_email_acs(
    http: &reqwest::Client,
    connection_string: &str,
    sender_address: &str,
    to: &str,
    message: &EmailMessage,
) -> Result<(), CoreInfraError> {
    let conn = parse_acs_connection_string(connection_string)?;
    let mut url = conn.endpoint.clone();
    url.set_path("/emails:send");
    url.set_query(Some(&format!("api-version={ACS_EMAIL_API_VERSION}")));

    let payload = build_acs_send_payload(sender_address, to, message);
    let body_bytes = serde_json::to_vec(&payload)
        .map_err(|e| CoreInfraError::EmailSend(format!("serialize ACS payload: {e}")))?;
    let date_header = Utc::now().format("%a, %d %b %Y %H:%M:%S GMT").to_string();
    let (content_hash, auth) =
        sign_acs_request("POST", &url, &date_header, &body_bytes, &conn.access_key)?;

    let resp = http
        .post(url)
        .header("content-type", "application/json")
        .header("x-ms-date", &date_header)
        .header("x-ms-content-sha256", &content_hash)
        .header("authorization", &auth)
        .body(body_bytes)
        .send()
        .await
        .map_err(|e| CoreInfraError::EmailSend(format!("ACS request failed: {e}")))?;

    let status = resp.status();
    let op_location = resp
        .headers()
        .get("operation-location")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);

    if status.as_u16() == 202 {
        if let Some(poll_url_raw) = op_location
            && let Ok(poll_url) = Url::parse(&poll_url_raw)
        {
            for _ in 0..ACS_POLL_MAX_ATTEMPTS {
                tokio::time::sleep(Duration::from_millis(ACS_POLL_INTERVAL_MS)).await;
                let poll_date = Utc::now().format("%a, %d %b %Y %H:%M:%S GMT").to_string();
                let (poll_hash, poll_auth) =
                    sign_acs_request("GET", &poll_url, &poll_date, &[], &conn.access_key)?;
                let poll_resp = http
                    .get(poll_url.clone())
                    .header("x-ms-date", &poll_date)
                    .header("x-ms-content-sha256", &poll_hash)
                    .header("authorization", &poll_auth)
                    .send()
                    .await
                    .map_err(|e| CoreInfraError::EmailSend(format!("ACS poll failed: {e}")))?;
                if !poll_resp.status().is_success() {
                    continue;
                }
                if let Ok(val) = poll_resp.json::<Value>().await {
                    match val.get("status").and_then(Value::as_str) {
                        Some("Succeeded") => return Ok(()),
                        Some("Failed") | Some("Canceled") => {
                            let detail = val
                                .get("error")
                                .and_then(|e| e.get("message"))
                                .and_then(Value::as_str)
                                .unwrap_or("ACS email operation failed");
                            return Err(CoreInfraError::EmailSend(detail.to_string()));
                        }
                        _ => {}
                    }
                }
            }
        }
        return Ok(());
    }

    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(CoreInfraError::EmailSend(format!(
            "ACS returned {status}: {text}"
        )));
    }
    Ok(())
}

async fn send_email_resend(
    http: &reqwest::Client,
    api_base_url: &str,
    api_key: &str,
    from: &str,
    to: &str,
    message: &EmailMessage,
) -> Result<(), CoreInfraError> {
    let url = format!("{}/emails", api_base_url.trim_end_matches('/'));
    let body = build_resend_payload(from, to, message);
    let resp = http
        .post(&url)
        .bearer_auth(api_key)
        .json(&body)
        .send()
        .await
        .map_err(|e| CoreInfraError::EmailSend(e.to_string()))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(CoreInfraError::EmailSend(format!(
            "Resend returned {status}: {text}"
        )));
    }
    Ok(())
}

async fn read_smtp_response<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
) -> Result<(u16, String), CoreInfraError> {
    let mut full = String::new();
    loop {
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .await
            .map_err(|e| CoreInfraError::EmailSend(format!("SMTP read error: {e}")))?;
        if n == 0 {
            return Err(CoreInfraError::EmailSend(
                "SMTP connection closed unexpectedly".into(),
            ));
        }
        full.push_str(&line);
        if line.len() >= 4 && line.as_bytes()[3] == b' ' {
            let code = line[..3]
                .parse::<u16>()
                .map_err(|_| CoreInfraError::EmailSend(format!("invalid SMTP reply: {line}")))?;
            return Ok((code, full));
        }
    }
}

async fn smtp_command<R: AsyncBufReadExt + Unpin, W: AsyncWriteExt + Unpin>(
    reader: &mut R,
    writer: &mut W,
    cmd: &str,
    expected_prefix: u16,
) -> Result<(), CoreInfraError> {
    writer
        .write_all(cmd.as_bytes())
        .await
        .map_err(|e| CoreInfraError::EmailSend(format!("SMTP write error: {e}")))?;
    writer
        .flush()
        .await
        .map_err(|e| CoreInfraError::EmailSend(format!("SMTP flush error: {e}")))?;
    let (code, resp) = read_smtp_response(reader).await?;
    if code / 100 != expected_prefix {
        return Err(CoreInfraError::EmailSend(format!(
            "SMTP unexpected reply {code}: {}",
            resp.trim()
        )));
    }
    Ok(())
}

struct SmtpParams<'a> {
    host: &'a str,
    port: u16,
    secure: bool,
    require_tls: bool,
    user: Option<&'a str>,
    password: Option<&'a str>,
    from: &'a str,
    to: &'a str,
}

async fn send_email_smtp(
    params: SmtpParams<'_>,
    message: &EmailMessage,
) -> Result<(), CoreInfraError> {
    let SmtpParams {
        host,
        port,
        secure,
        require_tls,
        user,
        password,
        from,
        to,
    } = params;
    let is_loopback = matches!(host, "localhost" | "127.0.0.1" | "::1");
    if (secure || require_tls) && !is_loopback {
        return Err(CoreInfraError::EmailSend(
            "TLS SMTP transport requires ACS or Resend HTTPS transport on non-loopback hosts"
                .into(),
        ));
    }

    let stream = TcpStream::connect((host, port))
        .await
        .map_err(|e| CoreInfraError::EmailSend(format!("SMTP connect failed: {e}")))?;
    let (read_half, mut writer) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    let (code, resp) = read_smtp_response(&mut reader).await?;
    if code != 220 {
        return Err(CoreInfraError::EmailSend(format!(
            "SMTP greeting failed ({code}): {}",
            resp.trim()
        )));
    }

    smtp_command(&mut reader, &mut writer, "EHLO tulipfarm.local\r\n", 2).await?;
    if let (Some(u), Some(p)) = (user, password) {
        let token = BASE64.encode(format!("\0{u}\0{p}").as_bytes());
        smtp_command(
            &mut reader,
            &mut writer,
            &format!("AUTH PLAIN {token}\r\n"),
            2,
        )
        .await?;
    }
    smtp_command(
        &mut reader,
        &mut writer,
        &format!("MAIL FROM:<{from}>\r\n"),
        2,
    )
    .await?;
    smtp_command(&mut reader, &mut writer, &format!("RCPT TO:<{to}>\r\n"), 2).await?;
    smtp_command(&mut reader, &mut writer, "DATA\r\n", 3).await?;
    let data = build_smtp_data(from, to, message);
    smtp_command(&mut reader, &mut writer, &data, 2).await?;
    let _ = smtp_command(&mut reader, &mut writer, "QUIT\r\n", 2).await;
    Ok(())
}

pub async fn send_email(
    http: &reqwest::Client,
    cfg: &EmailSenderConfig,
    to: &str,
    message: &EmailMessage,
) -> Result<(), CoreInfraError> {
    let from = message
        .from
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&cfg.default_from);

    match &cfg.transport {
        Some(EmailTransportConfig::Acs {
            connection_string,
            sender_address,
        }) => {
            let sender = message
                .from
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(sender_address);
            send_email_acs(http, connection_string, sender, to, message).await
        }
        Some(EmailTransportConfig::Resend {
            api_key,
            sender_address,
            api_base_url,
        }) => {
            let sender = message
                .from
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(sender_address);
            send_email_resend(http, api_base_url, api_key, sender, to, message).await
        }
        Some(EmailTransportConfig::Smtp {
            host,
            port,
            secure,
            require_tls,
            user,
            password,
            sender_address,
        }) => {
            let sender = message
                .from
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(sender_address);
            send_email_smtp(
                SmtpParams {
                    host,
                    port: *port,
                    secure: *secure,
                    require_tls: *require_tls,
                    user: user.as_deref(),
                    password: password.as_deref(),
                    from: sender,
                    to,
                },
                message,
            )
            .await
        }
        None => {
            info!(
                to = %to,
                from = %from,
                subject = %message.subject,
                "no email transport configured; logged email locally"
            );
            Ok(())
        }
    }
}

pub async fn deliver_email_by_id(
    pool: Option<&Pool>,
    keyring: Option<&Keyring>,
    http: &reqwest::Client,
    sender_cfg: &EmailSenderConfig,
    delivery_id: &str,
) -> Result<(), CoreInfraError> {
    let (Some(pool), Some(keyring)) = (pool, keyring) else {
        return Err(CoreInfraError::EmailDeliveryUnconfigured);
    };
    let id = Uuid::parse_str(delivery_id)
        .map_err(|_| CoreInfraError::InvalidUuid("deliveryId", delivery_id.to_string()))?;

    let leased = lease_email_delivery(pool, id)
        .await
        .map_err(|e| CoreInfraError::Storage(e.to_string()))?;
    let Some(leased) = leased else {
        return Ok(());
    };

    let payload = match decrypt_email_delivery(id, &leased.payload_json, keyring) {
        Ok(p) => p,
        Err(err) => {
            tracing::error!(
                category = "dependency",
                provider = "email",
                operation = "send",
                outcome = "error",
                delivery_id = %id,
                attempts = leased.attempts,
                error = %err,
                "call_failed"
            );
            let _ = mark_email_delivery_failed(pool, id, leased.attempts).await;
            return Err(CoreInfraError::EmailSend(err.to_string()));
        }
    };

    let (to, msg) = render_email_delivery(&payload);

    match send_email(http, sender_cfg, &to, &msg).await {
        Ok(()) => {
            mark_email_delivery_sent(pool, id, leased.attempts)
                .await
                .map_err(|e| CoreInfraError::Storage(e.to_string()))?;
            info!(
                category = "dependency",
                provider = "email",
                operation = "send",
                outcome = "ok",
                delivery_id = %id,
                "email delivered"
            );
            Ok(())
        }
        Err(err) => {
            tracing::error!(
                category = "dependency",
                provider = "email",
                operation = "send",
                outcome = "error",
                delivery_id = %id,
                attempts = leased.attempts,
                error = %err,
                "call_failed"
            );
            let _ = mark_email_delivery_failed(pool, id, leased.attempts).await;
            Err(err)
        }
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn deterministic_soul_revision(
    parent_revision: &str,
    entity_id: Uuid,
    payload: &Value,
) -> Result<(String, String, String), CoreInfraError> {
    let canonical = canonical_json(payload)
        .map_err(|e| CoreInfraError::Proposal(format!("canonical json failed: {e}")))?;
    let mut hasher = Sha256::new();
    hasher.update(parent_revision.as_bytes());
    hasher.update(b":");
    hasher.update(entity_id.to_string().as_bytes());
    hasher.update(b":");
    hasher.update(canonical.as_bytes());
    let full = hex::encode(hasher.finalize());
    let revision = full[..40].to_string();
    let bundle_sha256 = sha256_hex(canonical.as_bytes());
    let bundle_key = format!("revisions/{revision}.bundle");
    Ok((revision, bundle_key, bundle_sha256))
}

#[derive(Debug, Clone)]
struct PendingTablePublication {
    execution_id: Uuid,
    publication_id: Uuid,
    table_id: Uuid,
    head: String,
    projection: Value,
    table_name: Option<String>,
}

pub async fn publish_table_proposal(
    runtime: &Arc<WorkspaceRuntime>,
    workspace_id: &str,
    proposal_id: &str,
) -> Result<(), CoreInfraError> {
    let ws = Uuid::parse_str(workspace_id)
        .map_err(|_| CoreInfraError::InvalidUuid("workspaceId", workspace_id.to_string()))?;
    let prop = Uuid::parse_str(proposal_id)
        .map_err(|_| CoreInfraError::InvalidUuid("proposalId", proposal_id.to_string()))?;
    let ws_str = ws.to_string();

    let pending: Option<PendingTablePublication> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let lock_key = format!("{}:{prop}", tx.schema);
                    tx.tx
                        .execute(
                            "SELECT pg_advisory_xact_lock(hashtextextended($1, 761031))",
                            &[&lock_key],
                        )
                        .await?;

                    let proposals_tbl = qualified(&tx.schema, "tf_table_proposals");
                    let policy_sql = table_policy_receipt_sql(&tx.schema, tx.common_version, true);
                    let decisions_tbl = qualified(&tx.schema, "tf_table_proposal_decisions");
                    let controls_tbl = qualified(&tx.schema, "tf_table_proposal_controls");
                    let receipts_tbl = qualified(&tx.schema, "tf_table_proposal_receipts");
                    let executions_tbl = qualified(&tx.schema, "tf_table_executions");
                    let soul_head_tbl = qualified(&tx.schema, "tf_soul_head");

                    let prop_sql = format!(
                        "SELECT p.manifest, p.digest, p.redacted_at IS NOT NULL AS redacted,
                                p.expires_at <= clock_timestamp() AS expired,
                                EXISTS(SELECT 1 FROM {decisions_tbl} d WHERE d.proposal_id = p.id AND d.decision = 'approve') AS approved,
                                ({policy_sql}) AS policy_approved,
                                COALESCE((SELECT c.control FROM {controls_tbl} c WHERE c.proposal_id = p.id ORDER BY c.created_at DESC LIMIT 1), '') AS latest_control
                           FROM {proposals_tbl} p
                          WHERE p.id = $1"
                    );
                    let Some(row) = tx.tx.query_opt(&prop_sql, &[&prop]).await? else {
                        return Ok(None);
                    };

                    let redacted: bool = row.get("redacted");
                    if redacted {
                        return Ok(None);
                    }
                    let manifest_val: Value = row.get("manifest");
                    let stored_digest: String = row.get("digest");
                    let computed = table_proposal_digest(&manifest_val).map_err(|e| {
                        tulipfarm_workspace_storage::StorageError::InvalidInput(e.to_string())
                    })?;
                    if computed != stored_digest {
                        return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                            "table proposal digest mismatch".into(),
                        ));
                    }
                    let manifest: ProposalManifest =
                        serde_json::from_value(manifest_val.clone()).map_err(|e| {
                            tulipfarm_workspace_storage::StorageError::InvalidInput(e.to_string())
                        })?;
                    if let Some(manifest_ws) =
                        manifest.extra.get("workspaceId").and_then(Value::as_str)
                        && manifest_ws != ws.to_string()
                    {
                        return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                            "table proposal workspace mismatch".into(),
                        ));
                    }

                    let expired: bool = row.get("expired");
                    let approved: bool = row.get("approved");
                    let policy_approved: bool = row.get("policy_approved");
                    let latest_control: String = row.get("latest_control");
                    if expired || (!approved && !policy_approved) || latest_control == "cancel" {
                        return Ok(None);
                    }

                    let completed_rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT table_id FROM {receipts_tbl}
                                  WHERE proposal_id = $1 AND receipt->>'status' = 'completed'"
                            ),
                            &[&prop],
                        )
                        .await?;
                    let completed: HashSet<String> = completed_rows
                        .iter()
                        .map(|r| r.get::<_, Uuid>(0).to_string())
                        .collect();

                    let Some(plan) = manifest
                        .plans
                        .iter()
                        .find(|p| !completed.contains(p.input.table_id()))
                    else {
                        return Ok(None);
                    };

                    let (table_id, table_name, projection) = match &plan.input {
                        ProposalPlanInput::Schema {
                            table_id,
                            definition,
                            ..
                        } => {
                            let parsed_table_id = Uuid::parse_str(table_id).map_err(|e| {
                                tulipfarm_workspace_storage::StorageError::InvalidInput(
                                    e.to_string(),
                                )
                            })?;
                            let name = definition
                                .as_ref()
                                .and_then(|d| d.get("name"))
                                .and_then(Value::as_str)
                                .map(ToString::to_string);
                            let proj = json!({
                                "tableId": table_id,
                                "definition": definition,
                            });
                            (parsed_table_id, name, proj)
                        }
                        _ => return Ok(None),
                    };

                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {executions_tbl} (id, proposal_id, table_id)
                                 VALUES ($1, $2, $3)
                                 ON CONFLICT (proposal_id, table_id) DO NOTHING"
                            ),
                            &[&Uuid::new_v4(), &prop, &table_id],
                        )
                        .await?;

                    let job_row = tx
                        .tx
                        .query_one(
                            &format!(
                                "SELECT id, revision, parent_revision, publication_id
                                   FROM {executions_tbl}
                                  WHERE proposal_id = $1 AND table_id = $2
                                    FOR NO KEY UPDATE"
                            ),
                            &[&prop, &table_id],
                        )
                        .await?;
                    let execution_id: Uuid = job_row.get("id");
                    let existing_revision: Option<String> = job_row.get("revision");
                    if existing_revision.is_some() {
                        return Ok(None);
                    }

                    let head_row = tx
                        .tx
                        .query_one(
                            &format!("SELECT revision FROM {soul_head_tbl} WHERE id = 1 FOR UPDATE"),
                            &[],
                        )
                        .await?;
                    let head: String = head_row.get("revision");
                    let current_parent: Option<String> = job_row.get("parent_revision");
                    let current_pub: Option<Uuid> = job_row.get("publication_id");

                    let publication_id = match current_pub {
                        Some(existing) if current_parent.as_deref() == Some(head.as_str()) => {
                            existing
                        }
                        _ => {
                            let next_pub = Uuid::new_v4();
                            tx.tx
                                .execute(
                                    &format!(
                                        "UPDATE {executions_tbl}
                                            SET parent_revision = $2, publication_id = $3
                                          WHERE id = $1"
                                    ),
                                    &[&execution_id, &head, &next_pub],
                                )
                                .await?;
                            next_pub
                        }
                    };

                    Ok(Some(PendingTablePublication {
                        execution_id,
                        publication_id,
                        table_id,
                        head,
                        projection,
                        table_name,
                    }))
                })
            },
        )
        .await
        .map_err(|e| CoreInfraError::Storage(e.to_string()))?;

    let Some(pending) = pending else {
        return Ok(());
    };

    let (revision, bundle_key, bundle_sha256) =
        deterministic_soul_revision(&pending.head, pending.publication_id, &pending.projection)?;

    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let lock_key = format!("{}:{prop}", tx.schema);
                    tx.tx
                        .execute(
                            "SELECT pg_advisory_xact_lock(hashtextextended($1, 761031))",
                            &[&lock_key],
                        )
                        .await?;

                    let executions_tbl = qualified(&tx.schema, "tf_table_executions");
                    let soul_head_tbl = qualified(&tx.schema, "tf_soul_head");
                    let soul_revs_tbl = qualified(&tx.schema, "tf_soul_revisions");
                    let catalog_tbl = qualified(&tx.schema, "tf_table_catalog");

                    let head_row = tx
                        .tx
                        .query_one(
                            &format!("SELECT revision FROM {soul_head_tbl} WHERE id = 1 FOR UPDATE"),
                            &[],
                        )
                        .await?;
                    let current_head: String = head_row.get("revision");
                    if current_head != pending.head {
                        return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                            "soul head advanced during table publication".into(),
                        ));
                    }

                    let job_row = tx
                        .tx
                        .query_one(
                            &format!(
                                "SELECT publication_id, revision FROM {executions_tbl} WHERE id = $1 FOR UPDATE"
                            ),
                            &[&pending.execution_id],
                        )
                        .await?;
                    let current_pub: Option<Uuid> = job_row.get("publication_id");
                    let existing_rev: Option<String> = job_row.get("revision");
                    if existing_rev.is_some() {
                        return Ok(());
                    }
                    if current_pub != Some(pending.publication_id) {
                        return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                            "table publication superseded".into(),
                        ));
                    }

                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {soul_revs_tbl}
                                    (revision, parent_revision, table_execution_id, bundle_key, bundle_sha256)
                                 VALUES ($1, $2, $3, $4, $5)
                                 ON CONFLICT (revision) DO NOTHING"
                            ),
                            &[
                                &revision,
                                &pending.head,
                                &pending.execution_id,
                                &bundle_key,
                                &bundle_sha256,
                            ],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {soul_head_tbl}
                                    SET revision = $1, updated_at = clock_timestamp()
                                  WHERE id = 1"
                            ),
                            &[&revision],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {executions_tbl}
                                    SET revision = $2, projection = $3
                                  WHERE id = $1"
                            ),
                            &[&pending.execution_id, &revision, &pending.projection],
                        )
                        .await?;

                    if let Some(table_name) = &pending.table_name {
                        let soul_files_tbl = qualified(&tx.schema, "tf_table_soul_files");
                        let _ = tx
                            .tx
                            .execute(
                                &format!(
                                    "INSERT INTO {soul_files_tbl} (table_id, file_name, updated_at)
                                     VALUES ($1, $2, clock_timestamp())
                                     ON CONFLICT (table_id) DO UPDATE
                                       SET file_name = EXCLUDED.file_name,
                                           updated_at = clock_timestamp()"
                                ),
                                &[&pending.table_id, table_name],
                            )
                            .await;
                    }

                    let _ = tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {catalog_tbl}
                                    SET target_revision = $2
                                  WHERE id = $1"
                            ),
                            &[&pending.table_id, &revision],
                        )
                        .await;

                    info!(
                        workspace_id = %ws,
                        proposal_id = %prop,
                        table_id = %pending.table_id,
                        revision = %revision,
                        "published table proposal revision"
                    );
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| CoreInfraError::Storage(e.to_string()))
}

#[derive(Debug, Clone)]
struct PendingAgentSave {
    command_id: Uuid,
    agent_id: Uuid,
    membership_id: Uuid,
    expected_soul_revision: String,
    expected_saved_revision: Option<String>,
    owning_team_id: Option<Uuid>,
    display_name: String,
    definition: Value,
    is_new: bool,
}

enum AgentPreparePhase1 {
    Terminal(String),
    Ready(PendingAgentSave),
}

pub async fn prepare_agent_definition(
    runtime: &Arc<WorkspaceRuntime>,
    workspace_id: &str,
    command_id: &str,
) -> Result<String, CoreInfraError> {
    let ws = Uuid::parse_str(workspace_id)
        .map_err(|_| CoreInfraError::InvalidUuid("workspaceId", workspace_id.to_string()))?;
    let cmd = Uuid::parse_str(command_id)
        .map_err(|_| CoreInfraError::InvalidUuid("commandId", command_id.to_string()))?;
    let ws_str = ws.to_string();

    let phase1: AgentPreparePhase1 = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let cmds_tbl = qualified(&tx.schema, "tf_agent_commands");
                    let memberships_tbl = qualified(&tx.schema, "tf_memberships");
                    let agents_tbl = qualified(&tx.schema, "tf_agents");
                    let grants_tbl = qualified(&tx.schema, "tf_agent_person_grants");

                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "UPDATE {cmds_tbl}
                                    SET attempts = attempts + 1,
                                        status = CASE WHEN attempts >= $2 THEN 'failed' ELSE status END
                                  WHERE id = $1 AND status = 'preparing'
                              RETURNING id, agent_id, membership_id, expected_soul_revision,
                                        expected_saved_revision, owning_team_id, display_name,
                                        definition, status"
                            ),
                            &[&cmd, &AGENT_PREPARE_MAX_ATTEMPTS],
                        )
                        .await?;

                    let Some(row) = row else {
                        let existing = tx
                            .tx
                            .query_opt(&format!("SELECT status FROM {cmds_tbl} WHERE id = $1"), &[&cmd])
                            .await?;
                        let status = existing
                            .map(|r| r.get::<_, String>(0))
                            .unwrap_or_else(|| "failed".to_string());
                        return Ok(AgentPreparePhase1::Terminal(status));
                    };

                    let status: String = row.get("status");
                    if status != "preparing" {
                        return Ok(AgentPreparePhase1::Terminal(status));
                    }

                    let agent_id: Uuid = row.get("agent_id");
                    let membership_id: Uuid = row.get("membership_id");
                    let expected_soul_revision: String = row.get("expected_soul_revision");
                    let expected_saved_revision: Option<String> = row.get("expected_saved_revision");
                    let owning_team_id: Option<Uuid> = row.get("owning_team_id");
                    let display_name: String = row.get("display_name");
                    let definition: Value = row.get("definition");

                    let active_member = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {memberships_tbl}
                                  WHERE id = $1 AND status = 'active'"
                            ),
                            &[&membership_id],
                        )
                        .await?;
                    if active_member.is_none() {
                        tx.tx
                            .execute(
                                &format!("UPDATE {cmds_tbl} SET status = 'failed' WHERE id = $1"),
                                &[&cmd],
                            )
                            .await?;
                        return Ok(AgentPreparePhase1::Terminal("failed".to_string()));
                    }

                    let existing_agent = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id, deleted_at FROM {agents_tbl} WHERE id = $1"
                            ),
                            &[&agent_id],
                        )
                        .await?;

                    let is_new = existing_agent.is_none();
                    if !is_new {
                        let has_edit = tx
                            .tx
                            .query_opt(
                                &format!(
                                    "SELECT 1 FROM {grants_tbl}
                                      WHERE agent_id = $1 AND membership_id = $2
                                        AND 'edit' = ANY(permissions)"
                                ),
                                &[&agent_id, &membership_id],
                            )
                            .await?;
                        if has_edit.is_none() {
                            tx.tx
                                .execute(
                                    &format!("UPDATE {cmds_tbl} SET status = 'failed' WHERE id = $1"),
                                    &[&cmd],
                                )
                                .await?;
                            return Ok(AgentPreparePhase1::Terminal("failed".to_string()));
                        }
                    }

                    Ok(AgentPreparePhase1::Ready(PendingAgentSave {
                        command_id: cmd,
                        agent_id,
                        membership_id,
                        expected_soul_revision,
                        expected_saved_revision,
                        owning_team_id,
                        display_name,
                        definition,
                        is_new,
                    }))
                })
            },
        )
        .await
        .map_err(|e| CoreInfraError::Storage(e.to_string()))?;

    let pending = match phase1 {
        AgentPreparePhase1::Terminal(status) => return Ok(status),
        AgentPreparePhase1::Ready(p) => p,
    };

    let (revision, bundle_key, bundle_sha256) = deterministic_soul_revision(
        &pending.expected_soul_revision,
        pending.command_id,
        &pending.definition,
    )?;

    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let cmds_tbl = qualified(&tx.schema, "tf_agent_commands");
                    let soul_head_tbl = qualified(&tx.schema, "tf_soul_head");
                    let soul_revs_tbl = qualified(&tx.schema, "tf_soul_revisions");
                    let agents_tbl = qualified(&tx.schema, "tf_agents");
                    let grants_tbl = qualified(&tx.schema, "tf_agent_person_grants");
                    let defs_tbl = qualified(&tx.schema, "tf_agent_definitions");
                    let saved_revs_tbl = qualified(&tx.schema, "tf_agent_saved_revisions");
                    let audit_tbl = qualified(&tx.schema, "tf_audit_events");

                    let head_row = tx
                        .tx
                        .query_one(
                            &format!("SELECT revision FROM {soul_head_tbl} WHERE id = 1 FOR UPDATE"),
                            &[],
                        )
                        .await?;
                    let current_head: String = head_row.get("revision");

                    let cmd_row = tx
                        .tx
                        .query_one(
                            &format!("SELECT status FROM {cmds_tbl} WHERE id = $1 FOR UPDATE"),
                            &[&pending.command_id],
                        )
                        .await?;
                    let cmd_status: String = cmd_row.get("status");
                    if cmd_status != "preparing" {
                        return Ok(cmd_status);
                    }

                    let agent_row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT saved_revision, deleted_at FROM {agents_tbl} WHERE id = $1 FOR UPDATE"
                            ),
                            &[&pending.agent_id],
                        )
                        .await?;

                    let conflict = if current_head != pending.expected_soul_revision {
                        true
                    } else if let Some(ar) = &agent_row {
                        let saved: Option<String> = ar.get("saved_revision");
                        let deleted: Option<chrono::DateTime<Utc>> = ar.get("deleted_at");
                        deleted.is_some() || saved != pending.expected_saved_revision
                    } else {
                        pending.expected_saved_revision.is_some()
                    };

                    if conflict {
                        tx.tx
                            .execute(
                                &format!("UPDATE {cmds_tbl} SET status = 'conflict' WHERE id = $1"),
                                &[&pending.command_id],
                            )
                            .await?;
                        return Ok("conflict".to_string());
                    }

                    if agent_row.is_none() || pending.is_new {
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {agents_tbl}
                                        (id, display_name, owning_team_id, saved_revision, created_at, updated_at)
                                     VALUES ($1, $2, $3, $4, clock_timestamp(), clock_timestamp())
                                     ON CONFLICT (id) DO NOTHING"
                                ),
                                &[
                                    &pending.agent_id,
                                    &pending.display_name,
                                    &pending.owning_team_id,
                                    &revision,
                                ],
                            )
                            .await?;
                        let perms: &[&str] = &["read", "edit", "delete", "invoke", "manage"];
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {grants_tbl} (agent_id, membership_id, permissions)
                                     VALUES ($1, $2, $3)
                                     ON CONFLICT (agent_id, membership_id) DO NOTHING"
                                ),
                                &[&pending.agent_id, &pending.membership_id, &perms],
                            )
                            .await?;
                    }

                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {defs_tbl} (revision, agent_id, definition)
                                 VALUES ($1, $2, $3)
                                 ON CONFLICT (revision, agent_id) DO NOTHING"
                            ),
                            &[&revision, &pending.agent_id, &pending.definition],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {soul_revs_tbl}
                                    (revision, parent_revision, agent_command_id, bundle_key, bundle_sha256)
                                 VALUES ($1, $2, $3, $4, $5)
                                 ON CONFLICT (revision) DO NOTHING"
                            ),
                            &[
                                &revision,
                                &pending.expected_soul_revision,
                                &pending.command_id,
                                &bundle_key,
                                &bundle_sha256,
                            ],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {saved_revs_tbl} (agent_id, revision, created_at)
                                 VALUES ($1, $2, clock_timestamp())
                                 ON CONFLICT DO NOTHING"
                            ),
                            &[&pending.agent_id, &revision],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {agents_tbl}
                                    SET saved_revision = $2,
                                        display_name = $3,
                                        updated_at = clock_timestamp()
                                  WHERE id = $1"
                            ),
                            &[&pending.agent_id, &revision, &pending.display_name],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {soul_head_tbl}
                                    SET revision = $1, updated_at = clock_timestamp()
                                  WHERE id = 1"
                            ),
                            &[&revision],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {cmds_tbl}
                                    SET status = 'accepted', accepted_revision = $2
                                  WHERE id = $1"
                            ),
                            &[&pending.command_id, &revision],
                        )
                        .await?;

                    let audit_payload = json!({
                        "agentId": pending.agent_id,
                        "commandId": pending.command_id,
                        "revision": revision,
                    });
                    let _ = tx
                        .tx
                        .execute(
                            &format!(
                                "INSERT INTO {audit_tbl}
                                    (id, event_type, actor_membership_id, payload, created_at)
                                 VALUES ($1, 'agent.definition.accepted', $2, $3, clock_timestamp())"
                            ),
                            &[&Uuid::new_v4(), &pending.membership_id, &audit_payload],
                        )
                        .await;

                    Ok("accepted".to_string())
                })
            },
        )
        .await
        .map_err(|e| CoreInfraError::Storage(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn email_message_serializes_camel_case() {
        let msg = EmailMessage {
            subject: "Welcome".to_string(),
            text: Some("Hello".to_string()),
            html: None,
            from: None,
            reply_to: Some("support@tulipfarm.ai".to_string()),
        };
        let raw = serde_json::to_string(&msg).unwrap();
        assert!(raw.contains("\"replyTo\":\"support@tulipfarm.ai\""));
        let decoded: EmailMessage = serde_json::from_str(&raw).unwrap();
        assert_eq!(decoded, msg);
    }

    #[test]
    fn parses_acs_connection_string_and_signs_request() {
        let key_b64 = BASE64.encode(b"0123456789abcdef0123456789abcdef");
        let conn_str = format!("endpoint=https://tf.communication.azure.com/;accesskey={key_b64}");
        let conn = parse_acs_connection_string(&conn_str).expect("parse acs");
        assert_eq!(
            conn.endpoint.as_str(),
            "https://tf.communication.azure.com/"
        );
        assert_eq!(conn.access_key, b"0123456789abcdef0123456789abcdef");

        let mut url = conn.endpoint.clone();
        url.set_path("/emails:send");
        url.set_query(Some("api-version=2023-03-31"));
        let (hash, auth) = sign_acs_request(
            "POST",
            &url,
            "Mon, 01 Jan 2026 00:00:00 GMT",
            br#"{"ok":true}"#,
            &conn.access_key,
        )
        .expect("sign");
        assert!(!hash.is_empty());
        assert!(auth.starts_with(
            "HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature="
        ));
    }

    #[test]
    fn builds_acs_and_resend_provider_payloads() {
        let msg = EmailMessage {
            subject: "Invite".to_string(),
            text: Some("Plain".to_string()),
            html: Some("<p>Rich</p>".to_string()),
            from: None,
            reply_to: Some("help@tulipfarm.ai".to_string()),
        };

        let acs = build_acs_send_payload("noreply@tulipfarm.ai", "u@example.com", &msg);
        assert_eq!(acs["senderAddress"], "noreply@tulipfarm.ai");
        assert_eq!(acs["recipients"]["to"][0]["address"], "u@example.com");
        assert_eq!(acs["content"]["plainText"], "Plain");
        assert_eq!(acs["content"]["html"], "<p>Rich</p>");
        assert_eq!(acs["replyTo"][0]["address"], "help@tulipfarm.ai");

        let resend = build_resend_payload("noreply@tulipfarm.ai", "u@example.com", &msg);
        assert_eq!(resend["from"], "noreply@tulipfarm.ai");
        assert_eq!(resend["to"][0], "u@example.com");
        assert_eq!(resend["reply_to"], "help@tulipfarm.ai");
    }

    #[test]
    fn renders_all_email_delivery_templates_with_escaped_html() {
        let (to, invite) = render_email_delivery(&EmailDeliveryPayload::Invitation {
            email: "a@b.com".into(),
            url: "https://app.tulipfarm.ai/i?x=1&y=2".into(),
            workspace_name: Some("A <B> & Co".into()),
            expires_at: None,
        });
        assert_eq!(to, "a@b.com");
        assert!(
            invite
                .html
                .as_deref()
                .unwrap()
                .contains("A &lt;B&gt; &amp; Co")
        );
        assert!(invite.html.as_deref().unwrap().contains("x=1&amp;y=2"));

        let (_, magic) = render_email_delivery(&EmailDeliveryPayload::MagicLink {
            email: "b@c.com".into(),
            url: "https://app.tulipfarm.ai/m".into(),
        });
        assert_eq!(magic.subject, "Sign in to TulipFarm");
        assert!(magic.text.as_deref().unwrap().contains("15 minutes"));

        let (_, reset) = render_email_delivery(&EmailDeliveryPayload::PasswordReset {
            email: "c@d.com".into(),
            url: "https://app.tulipfarm.ai/r".into(),
        });
        assert_eq!(reset.subject, "Reset your TulipFarm password");
        assert!(reset.text.as_deref().unwrap().contains("60 minutes"));
    }

    #[test]
    fn smtp_data_dot_stuffs_and_terminates_correctly() {
        let msg = EmailMessage {
            subject: "Hi".into(),
            text: Some(".leading dot\nnormal".into()),
            html: None,
            from: None,
            reply_to: None,
        };
        let data = build_smtp_data("from@a.com", "to@b.com", &msg);
        assert!(data.contains("..leading dot\r\nnormal"));
        assert!(data.ends_with("\r\n.\r\n"));
    }

    #[test]
    fn deterministic_soul_revision_is_stable_and_40_hex_chars() {
        let id = Uuid::parse_str("11111111-2222-4333-8444-555555555555").unwrap();
        let (r1, k1, h1) =
            deterministic_soul_revision("parent0", id, &json!({"b": 2, "a": 1})).unwrap();
        let (r2, k2, h2) =
            deterministic_soul_revision("parent0", id, &json!({"a": 1, "b": 2})).unwrap();
        assert_eq!(r1.len(), 40);
        assert_eq!(r1, r2);
        assert_eq!(k1, k2);
        assert_eq!(h1, h2);
    }

    #[tokio::test]
    async fn send_email_logs_locally_when_no_transport() {
        let http = reqwest::Client::new();
        let cfg = EmailSenderConfig {
            transport: None,
            default_from: "TulipFarm <no-reply@tulipfarm.ai>".to_string(),
        };
        let msg = EmailMessage {
            subject: "Test".to_string(),
            text: Some("Body".to_string()),
            html: None,
            from: None,
            reply_to: None,
        };
        assert!(
            send_email(&http, &cfg, "user@example.com", &msg)
                .await
                .is_ok()
        );
    }
}
