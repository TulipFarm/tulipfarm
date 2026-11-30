//! Encrypted email delivery queue store matching `packages/workspaces/src/email-delivery.ts`.
//!
//! Uses the exact same AES-256-GCM versioned envelope format and AAD binding
//! `["email-delivery",1,"<uuid>","<keyId>"]` so Rust and TypeScript workers can
//! read and write `app.email_deliveries` rows interchangeably.

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tulipfarm_db::PgPool;
use tulipfarm_keyring::{EncryptedEnvelope, Keyring, decrypt_with_aad, encrypt_with_aad};
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum EmailDeliveryError {
    #[error("invalid email delivery id: {0}")]
    InvalidId(String),
    #[error("email payload unavailable")]
    PayloadUnavailable,
    #[error("email worker requires a restricted delivery database login")]
    UnrestrictedLogin,
    #[error("database error: {0}")]
    Database(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum EmailDeliveryPayload {
    Invitation {
        email: String,
        url: String,
        #[serde(rename = "workspaceName", skip_serializing_if = "Option::is_none")]
        workspace_name: Option<String>,
        #[serde(rename = "expiresAt", skip_serializing_if = "Option::is_none")]
        expires_at: Option<String>,
    },
    MagicLink {
        email: String,
        url: String,
    },
    PasswordReset {
        email: String,
        url: String,
    },
}

fn email_delivery_aad(id: Uuid, key_id: &str) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!([
        "email-delivery",
        1,
        id.to_string(),
        key_id
    ]))
    .expect("serializing static JSON array cannot fail")
}

pub fn encrypt_email_delivery(
    id: Uuid,
    payload: &EmailDeliveryPayload,
    keyring: &Keyring,
) -> Result<EncryptedEnvelope, EmailDeliveryError> {
    let plaintext =
        serde_json::to_string(payload).map_err(|_| EmailDeliveryError::PayloadUnavailable)?;
    encrypt_with_aad(keyring, &plaintext, |key_id| email_delivery_aad(id, key_id))
        .map_err(|_| EmailDeliveryError::PayloadUnavailable)
}

pub fn decrypt_email_delivery(
    id: Uuid,
    envelope_json: &str,
    keyring: &Keyring,
) -> Result<EmailDeliveryPayload, EmailDeliveryError> {
    let envelope: EncryptedEnvelope =
        serde_json::from_str(envelope_json).map_err(|_| EmailDeliveryError::PayloadUnavailable)?;
    let plaintext = decrypt_with_aad(keyring, &envelope, |key_id| email_delivery_aad(id, key_id))
        .map_err(|_| EmailDeliveryError::PayloadUnavailable)?;
    serde_json::from_str(&plaintext).map_err(|_| EmailDeliveryError::PayloadUnavailable)
}

/// Verifies the email delivery Postgres role cannot SELECT from `app.users`,
/// `app.sessions`, `app.accounts`, or `app.verifications`.
pub async fn verify_restricted_delivery_login(pool: &PgPool) -> Result<(), EmailDeliveryError> {
    let client = pool
        .get()
        .await
        .map_err(|e| EmailDeliveryError::Database(e.to_string()))?;
    let row = client
        .query_opt(
            "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = 'app' AND c.relname IN ('users', 'sessions', 'accounts', 'verifications') \
             AND has_any_column_privilege(current_user, c.oid, 'SELECT') LIMIT 1",
            &[],
        )
        .await
        .map_err(|e| EmailDeliveryError::Database(e.to_string()))?;
    if row.is_some() {
        return Err(EmailDeliveryError::UnrestrictedLogin);
    }
    Ok(())
}

/// Cancels expired deliveries and returns up to 100 pending delivery IDs ready to lease.
pub async fn list_pending_email_deliveries(pool: &PgPool) -> Result<Vec<Uuid>, EmailDeliveryError> {
    let client = pool
        .get()
        .await
        .map_err(|e| EmailDeliveryError::Database(e.to_string()))?;
    client
        .execute(
            "UPDATE app.email_deliveries \
             SET status = 'cancelled', payload = NULL, lease_until = NULL \
             WHERE expires_at <= clock_timestamp() AND payload IS NOT NULL",
            &[],
        )
        .await
        .map_err(|e| EmailDeliveryError::Database(e.to_string()))?;
    let rows = client
        .query(
            "SELECT id FROM app.email_deliveries \
             WHERE payload IS NOT NULL AND (lease_until IS NULL OR lease_until <= clock_timestamp()) \
             ORDER BY created_at, id LIMIT 100",
            &[],
        )
        .await
        .map_err(|e| EmailDeliveryError::Database(e.to_string()))?;
    Ok(rows.into_iter().map(|r| r.get::<_, Uuid>("id")).collect())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeasedEmailDelivery {
    pub payload_json: String,
    pub attempts: i32,
}

pub fn retry_backoff_seconds(attempts: i32) -> i64 {
    let shift = attempts.saturating_sub(1).clamp(0, 7) as u32;
    30_i64.saturating_mul(1_i64 << shift).min(3_600)
}

pub async fn lease_email_delivery(
    pool: &PgPool,
    id: Uuid,
) -> Result<Option<LeasedEmailDelivery>, EmailDeliveryError> {
    let client = pool
        .get()
        .await
        .map_err(|e| EmailDeliveryError::Database(e.to_string()))?;
    let row = client
        .query_opt(
            "UPDATE app.email_deliveries
                SET status = 'sending',
                    attempts = attempts + 1,
                    lease_until = clock_timestamp() + interval '2 minutes'
              WHERE id = $1
                AND payload IS NOT NULL
                AND expires_at > clock_timestamp()
                AND (lease_until IS NULL OR lease_until <= clock_timestamp())
          RETURNING payload::text AS payload_text, attempts",
            &[&id],
        )
        .await
        .map_err(|e| EmailDeliveryError::Database(e.to_string()))?;

    Ok(row.map(|r| LeasedEmailDelivery {
        payload_json: r.get("payload_text"),
        attempts: r.get("attempts"),
    }))
}

pub async fn mark_email_delivery_sent(
    pool: &PgPool,
    id: Uuid,
    attempts: i32,
) -> Result<u64, EmailDeliveryError> {
    let client = pool
        .get()
        .await
        .map_err(|e| EmailDeliveryError::Database(e.to_string()))?;
    client
        .execute(
            "UPDATE app.email_deliveries
                SET status = 'sent',
                    payload = NULL,
                    lease_until = NULL,
                    sent_at = clock_timestamp()
              WHERE id = $1
                AND status = 'sending'
                AND attempts = $2",
            &[&id, &attempts],
        )
        .await
        .map_err(|e| EmailDeliveryError::Database(e.to_string()))
}

pub async fn mark_email_delivery_failed(
    pool: &PgPool,
    id: Uuid,
    attempts: i32,
) -> Result<u64, EmailDeliveryError> {
    let client = pool
        .get()
        .await
        .map_err(|e| EmailDeliveryError::Database(e.to_string()))?;
    client
        .execute(
            "UPDATE app.email_deliveries
                SET status = 'failed',
                    lease_until = clock_timestamp() + least(3600, 30 * power(2, least(attempts - 1, 7))) * interval '1 second'
              WHERE id = $1
                AND status = 'sending'
                AND attempts = $2",
            &[&id, &attempts],
        )
        .await
        .map_err(|e| EmailDeliveryError::Database(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tulipfarm_keyring::parse_keyring;

    const TEST_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn roundtrips_email_delivery_payload_with_exact_aad() {
        let keyring = parse_keyring("e1", TEST_KEY, None).expect("keyring");
        let id = Uuid::parse_str("11111111-2222-4333-8444-555555555555").unwrap();
        let payloads = [
            EmailDeliveryPayload::Invitation {
                email: "alice@example.com".to_string(),
                url: "https://app.tulipfarm.ai/invite/abc".to_string(),
                workspace_name: Some("Acme".to_string()),
                expires_at: Some("2026-12-01T00:00:00Z".to_string()),
            },
            EmailDeliveryPayload::MagicLink {
                email: "bob@example.com".to_string(),
                url: "https://app.tulipfarm.ai/login/xyz".to_string(),
            },
            EmailDeliveryPayload::PasswordReset {
                email: "carol@example.com".to_string(),
                url: "https://app.tulipfarm.ai/reset/123".to_string(),
            },
        ];

        for payload in payloads {
            let envelope = encrypt_email_delivery(id, &payload, &keyring).expect("encrypt");
            let envelope_json = serde_json::to_string(&envelope).expect("json");
            let decoded = decrypt_email_delivery(id, &envelope_json, &keyring).expect("decrypt");
            assert_eq!(decoded, payload);

            let other_id = Uuid::parse_str("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee").unwrap();
            assert!(decrypt_email_delivery(other_id, &envelope_json, &keyring).is_err());
        }
    }

    #[test]
    fn retry_backoff_matches_sql_formula() {
        assert_eq!(retry_backoff_seconds(1), 30);
        assert_eq!(retry_backoff_seconds(2), 60);
        assert_eq!(retry_backoff_seconds(3), 120);
        assert_eq!(retry_backoff_seconds(7), 1_920);
        assert_eq!(retry_backoff_seconds(8), 3_600);
        assert_eq!(retry_backoff_seconds(20), 3_600);
    }
}
