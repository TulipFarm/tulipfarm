//! Canonical email deduplication, invitation token validation, and envelope encryption
//! for email delivery & invitation copy links.
//!
//! Mirrors:
//! - `packages/workspaces/src/canonical-email.ts`
//! - `packages/workspaces/src/email-delivery.ts`
//! - `packages/workspaces/src/invitation-copy.ts`
//! - `packages/workspaces/src/invitation-token.ts`

use serde::{Deserialize, Serialize};
use tulipfarm_keyring::{EncryptedEnvelope, Keyring, decrypt_with_aad, encrypt_with_aad};
use uuid::Uuid;

/// Dedupe key for an email address. Keep the typed address for delivery.
/// Gmail ignores dots and `+tag` in the local part and treats `googlemail.com` as `gmail.com`.
pub fn canonical_email(address: &str) -> String {
    let email = address.trim().to_ascii_lowercase();
    let Some((local, domain)) = email.split_once('@') else {
        return email;
    };
    if domain != "gmail.com" && domain != "googlemail.com" {
        return email;
    }
    let before_plus = local.split('+').next().unwrap_or("");
    let name: String = before_plus.chars().filter(|&c| c != '.').collect();
    if name.is_empty() {
        email
    } else {
        format!("{name}@gmail.com")
    }
}

/// SQL form of `canonical_email` for a column holding a trimmed, lowercased address.
pub fn canonical_email_sql(column: &str) -> String {
    format!(
        "CASE WHEN split_part({column}, '@', 2) IN ('gmail.com', 'googlemail.com') \
         AND replace(split_part(split_part({column}, '@', 1), '+', 1), '.', '') <> '' \
         THEN replace(split_part(split_part({column}, '@', 1), '+', 1), '.', '') || '@gmail.com' \
         ELSE {column} END"
    )
}

/// Validates `<uuid>.<43-char-base64url>` invitation tokens.
pub fn is_valid_invitation_token(token: &str) -> bool {
    let Some((ws_part, secret_part)) = token.split_once('.') else {
        return false;
    };
    if ws_part.len() != 36 || secret_part.len() != 43 {
        return false;
    }
    // Strict lowercase hex UUID check matching `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/`
    let ws_bytes = ws_part.as_bytes();
    for (i, &b) in ws_bytes.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !matches!(b, b'0'..=b'9' | b'a'..=b'f') {
            return false;
        }
    }
    secret_part
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Basic RFC-practical email validation matching Zod `z.email().max(254)`.
pub fn is_valid_email(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > 254 {
        return false;
    }
    let Some((local, domain)) = raw.split_once('@') else {
        return false;
    };
    if local.is_empty() || domain.is_empty() || domain.contains('@') {
        return false;
    }
    if local.starts_with('.') || local.ends_with('.') || local.contains("..") {
        return false;
    }
    if domain.starts_with('.') || domain.ends_with('.') || !domain.contains('.') {
        return false;
    }
    if raw.bytes().any(|b| b.is_ascii_whitespace() || b < 0x21) {
        return false;
    }
    domain
        .split('.')
        .all(|label| !label.is_empty() && !label.starts_with('-') && !label.ends_with('-'))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum EmailDeliveryPayload {
    #[serde(rename = "invitation", rename_all = "camelCase")]
    Invitation {
        email: String,
        url: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        workspace_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        expires_at: Option<String>,
    },
    #[serde(rename = "magic-link")]
    MagicLink { email: String, url: String },
    #[serde(rename = "password-reset")]
    PasswordReset { email: String, url: String },
}

fn email_delivery_aad(id: Uuid, key_id: &str) -> Vec<u8> {
    serde_json::json!(["email-delivery", 1, id.to_string(), key_id])
        .to_string()
        .into_bytes()
}

pub fn encrypt_email_delivery(
    id: Uuid,
    payload: &EmailDeliveryPayload,
    keys: &Keyring,
) -> Result<serde_json::Value, String> {
    let plaintext = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    let envelope = encrypt_with_aad(keys, &plaintext, |key_id| email_delivery_aad(id, key_id))
        .map_err(|e| e.to_string())?;
    serde_json::to_value(envelope).map_err(|e| e.to_string())
}

fn invitation_copy_aad(workspace_id: Uuid, invitation_id: Uuid, key_id: &str) -> Vec<u8> {
    serde_json::json!([
        "invitation-copy",
        1,
        workspace_id.to_string().to_ascii_lowercase(),
        invitation_id.to_string().to_ascii_lowercase(),
        key_id
    ])
    .to_string()
    .into_bytes()
}

pub fn encrypt_invitation_copy(
    workspace_id: Uuid,
    invitation_id: Uuid,
    url: &str,
    keys: &Keyring,
) -> Result<serde_json::Value, String> {
    let envelope = encrypt_with_aad(keys, url, |key_id| {
        invitation_copy_aad(workspace_id, invitation_id, key_id)
    })
    .map_err(|e| e.to_string())?;
    serde_json::to_value(envelope).map_err(|e| e.to_string())
}

pub fn decrypt_invitation_copy(
    workspace_id: Uuid,
    invitation_id: Uuid,
    input: &serde_json::Value,
    keys: &Keyring,
) -> Result<String, String> {
    let envelope: EncryptedEnvelope =
        serde_json::from_value(input.clone()).map_err(|_| "Invitation copy unavailable")?;
    decrypt_with_aad(keys, &envelope, |key_id| {
        invitation_copy_aad(workspace_id, invitation_id, key_id)
    })
    .map_err(|_| "Invitation copy unavailable".to_string())
}

pub fn validate_invitation_token(token: &str) -> bool {
    is_valid_invitation_token(token)
}

pub fn hash_invitation_token(token: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn encode_email_delivery_payload(
    keys: &Keyring,
    id: &str,
    payload: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let uid = Uuid::parse_str(id).map_err(|e| e.to_string())?;
    let plaintext = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    let envelope = encrypt_with_aad(keys, &plaintext, |key_id| email_delivery_aad(uid, key_id))
        .map_err(|e| e.to_string())?;
    serde_json::to_value(envelope).map_err(|e| e.to_string())
}

pub fn encode_invitation_copy(
    keys: &Keyring,
    workspace_id: &str,
    invitation_id: &str,
    url: &str,
) -> Result<serde_json::Value, String> {
    let ws_id = Uuid::parse_str(workspace_id).map_err(|e| e.to_string())?;
    let inv_id = Uuid::parse_str(invitation_id).map_err(|e| e.to_string())?;
    encrypt_invitation_copy(ws_id, inv_id, url, keys)
}

pub fn decode_invitation_copy(
    keys: &Keyring,
    workspace_id: &str,
    invitation_id: &str,
    input: &serde_json::Value,
) -> Result<String, String> {
    let ws_id = Uuid::parse_str(workspace_id).map_err(|e| e.to_string())?;
    let inv_id = Uuid::parse_str(invitation_id).map_err(|e| e.to_string())?;
    decrypt_invitation_copy(ws_id, inv_id, input, keys)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tulipfarm_keyring::parse_keyring;

    #[test]
    fn canonical_email_normalizes_gmail_and_preserves_other_domains() {
        assert_eq!(
            canonical_email("  Alice.Smith+work@GoogleMail.com "),
            "alicesmith@gmail.com"
        );
        assert_eq!(
            canonical_email("a.b+tag@example.com"),
            "a.b+tag@example.com"
        );
        assert_eq!(canonical_email("...+tag@gmail.com"), "...+tag@gmail.com");
    }

    #[test]
    fn invitation_token_validation_matches_regex() {
        let ws = "01234567-89ab-4def-8123-456789abcdef";
        let secret = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_";
        assert_eq!(secret.len(), 43);
        assert!(is_valid_invitation_token(&format!("{ws}.{secret}")));
        assert!(!is_valid_invitation_token(&format!(
            "{}.{secret}",
            ws.to_ascii_uppercase()
        )));
        assert!(!is_valid_invitation_token(&format!("{ws}.short")));
    }

    #[test]
    fn invitation_copy_roundtrips_and_rejects_wrong_binding() {
        let key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let keys = parse_keyring("k1", key, None).unwrap();
        let ws = Uuid::new_v4();
        let inv = Uuid::new_v4();
        let url = "https://app.tulipfarm.ai/invite?token=abc";
        let enc = encrypt_invitation_copy(ws, inv, url, &keys).unwrap();
        let dec = decrypt_invitation_copy(ws, inv, &enc, &keys).unwrap();
        assert_eq!(dec, url);
        assert!(decrypt_invitation_copy(Uuid::new_v4(), inv, &enc, &keys).is_err());
    }
}
