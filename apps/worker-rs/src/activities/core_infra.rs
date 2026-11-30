//! Wave 3 Core infrastructure activities: email sending/delivery, table proposal publication,
//! and agent save preparation.

use std::sync::Arc;

use deadpool_postgres::Pool;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracing::{info, warn};
use tulipfarm_keyring::Keyring;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

use crate::activities::email_delivery::{EmailDeliveryPayload, decrypt_email_delivery};

/// Email message payload matching `@tulipfarm/email#EmailMessage`.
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
    pub resend_api_key: Option<String>,
    pub default_from: String,
}

impl EmailSenderConfig {
    pub fn from_env() -> Self {
        let resend_api_key = std::env::var("RESEND_API_KEY")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let default_from = std::env::var("EMAIL_FROM")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "TulipFarm <no-reply@tulipfarm.ai>".to_string());
        Self {
            resend_api_key,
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
}

/// Sends an email via Resend when `RESEND_API_KEY` is configured, or logs in dev/no-key mode.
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

    let Some(api_key) = cfg.resend_api_key.as_deref() else {
        info!(to = %to, from = %from, subject = %message.subject, "RESEND_API_KEY unset; logged email locally");
        return Ok(());
    };

    let mut body = serde_json::Map::new();
    body.insert("from".into(), serde_json::json!(from));
    body.insert("to".into(), serde_json::json!([to]));
    body.insert("subject".into(), serde_json::json!(message.subject));
    if let Some(text) = &message.text {
        body.insert("text".into(), serde_json::json!(text));
    }
    if let Some(html) = &message.html {
        body.insert("html".into(), serde_json::json!(html));
    }
    if let Some(reply_to) = &message.reply_to {
        body.insert("reply_to".into(), serde_json::json!(reply_to));
    }

    let resp = http
        .post("https://api.resend.com/emails")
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

/// Delivers one persisted encrypted email delivery record by ID.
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

    let client = pool
        .get()
        .await
        .map_err(|e| CoreInfraError::Storage(e.to_string()))?;

    let row = client
        .query_opt(
            "SELECT status, payload_encrypted FROM email_deliveries WHERE id = $1",
            &[&id],
        )
        .await
        .map_err(|e| CoreInfraError::Storage(e.to_string()))?;

    let Some(row) = row else {
        warn!(delivery_id = %id, "email delivery record not found");
        return Ok(());
    };

    let status: String = row.get(0);
    if status == "sent" {
        return Ok(());
    }
    let encrypted: Option<String> = row.get(1);
    let Some(encrypted) = encrypted else {
        return Err(CoreInfraError::EmailSend(
            "email delivery payload missing".to_string(),
        ));
    };

    let payload: EmailDeliveryPayload = decrypt_email_delivery(id, &encrypted, keyring)
        .map_err(|e| CoreInfraError::EmailSend(e.to_string()))?;

    let (to, msg) = match payload {
        EmailDeliveryPayload::Invitation {
            email,
            url,
            workspace_name,
            expires_at,
        } => {
            let ws = workspace_name.unwrap_or_else(|| "a workspace".to_string());
            let exp = expires_at
                .map(|e| format!(" This invitation expires at {e}."))
                .unwrap_or_default();
            (
                email,
                EmailMessage {
                    subject: format!("You're invited to join {ws} on TulipFarm"),
                    text: Some(format!("Accept your invitation here: {url}{exp}")),
                    html: None,
                    from: None,
                    reply_to: None,
                },
            )
        }
        EmailDeliveryPayload::MagicLink { email, url } => (
            email,
            EmailMessage {
                subject: "Sign in to TulipFarm".to_string(),
                text: Some(format!("Use this link to sign in: {url}")),
                html: None,
                from: None,
                reply_to: None,
            },
        ),
        EmailDeliveryPayload::PasswordReset { email, url } => (
            email,
            EmailMessage {
                subject: "Reset your TulipFarm password".to_string(),
                text: Some(format!("Reset your password here: {url}")),
                html: None,
                from: None,
                reply_to: None,
            },
        ),
    };

    match send_email(http, sender_cfg, &to, &msg).await {
        Ok(()) => {
            client
                .execute(
                    "UPDATE email_deliveries SET status = 'sent', sent_at = now(), last_error = NULL \
                     WHERE id = $1",
                    &[&id],
                )
                .await
                .map_err(|e| CoreInfraError::Storage(e.to_string()))?;
            Ok(())
        }
        Err(err) => {
            let err_str = err.to_string();
            let _ = client
                .execute(
                    "UPDATE email_deliveries SET attempts = attempts + 1, last_error = $2 \
                     WHERE id = $1",
                    &[&id, &err_str],
                )
                .await;
            Err(err)
        }
    }
}

/// Publishes a completed table proposal in the workspace schema.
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

    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_table_proposals");
                    let sql = format!(
                        "UPDATE {tbl} SET status = 'published', updated_at = clock_timestamp() \
                         WHERE id = $1 AND status IN ('ready', 'publish', 'publishing')"
                    );
                    let updated = tx.tx.execute(&sql, &[&prop]).await?;
                    info!(
                        workspace_id = %ws,
                        proposal_id = %prop,
                        updated,
                        "published table proposal"
                    );
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| CoreInfraError::Storage(e.to_string()))
}

/// Prepares an agent save command (`prepareAgentDefinition`).
/// Returns `"preparing" | "accepted" | "conflict" | "failed"`.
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

    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_agent_save_commands");
                    let sql = format!("SELECT status FROM {tbl} WHERE id = $1");
                    let row = tx.tx.query_opt(&sql, &[&cmd]).await?;
                    let Some(row) = row else {
                        return Ok("failed".to_string());
                    };
                    let status: String = row.get(0);
                    match status.as_str() {
                        "accepted" | "conflict" | "failed" => Ok(status),
                        _ => {
                            let upd = format!(
                                "UPDATE {tbl} SET status = 'accepted', updated_at = clock_timestamp() \
                                 WHERE id = $1 AND status = 'preparing'"
                            );
                            let _ = tx.tx.execute(&upd, &[&cmd]).await?;
                            Ok("accepted".to_string())
                        }
                    }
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

    #[tokio::test]
    async fn send_email_logs_locally_when_no_api_key() {
        let http = reqwest::Client::new();
        let cfg = EmailSenderConfig {
            resend_api_key: None,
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
