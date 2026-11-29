//! Better Auth session cookie verification and Postgres lookup.
//!
//! Better Auth signs session cookies using standard Base64-encoded HMAC-SHA256
//! (`<token>.<base64(hmac_sha256(secret, token))>`), stored in either
//! `__Secure-better-auth.session_token` (HTTPS) or `better-auth.session_token`.

use crate::error::{AuthError, Result};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac as _};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tokio_postgres::GenericClient;

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_COOKIE_NAME: &str = "better-auth.session_token";
pub const SECURE_SESSION_COOKIE_NAME: &str = "__Secure-better-auth.session_token";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUser {
    pub id: String,
    pub email: String,
    pub name: String,
    pub email_verified: bool,
    pub image: Option<String>,
    pub last_model_family_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecord {
    pub id: String,
    pub user_id: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthenticatedSession {
    pub session: SessionRecord,
    pub user: SessionUser,
}

/// Sign a Better Auth session token using standard Base64 HMAC-SHA256.
pub fn sign_session_token(token: &str, secret: &str) -> String {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key size");
    mac.update(token.as_bytes());
    let sig = STANDARD.encode(mac.finalize().into_bytes());
    format!("{token}.{sig}")
}

/// Verify a Better Auth signed cookie value (`<token>.<base64_sig>`) in constant time
/// and return the raw session token stored in the `sessions.token` column.
pub fn verify_signed_session_token(signed: &str, secret: &str) -> Option<String> {
    let decoded = percent_decode(signed);
    let (token, sig_b64) = decoded.rsplit_once('.')?;
    if token.is_empty() || sig_b64.is_empty() {
        return None;
    }
    let presented_sig = STANDARD.decode(sig_b64.as_bytes()).ok()?;
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(token.as_bytes());
    mac.verify_slice(&presented_sig).ok()?;
    Some(token.to_string())
}

/// Extract the Better Auth session cookie value from a `Cookie` header,
/// preferring `__Secure-better-auth.session_token` over `better-auth.session_token`.
pub fn extract_session_token(cookie_header: &str, secret: &str) -> Option<String> {
    let mut secure_val: Option<&str> = None;
    let mut plain_val: Option<&str> = None;

    for part in cookie_header.split(';') {
        let trimmed = part.trim();
        let Some((name, value)) = trimmed.split_once('=') else {
            continue;
        };
        let name = name.trim();
        let value = value.trim();
        if name == SECURE_SESSION_COOKIE_NAME {
            secure_val = Some(value);
        } else if name == SESSION_COOKIE_NAME {
            plain_val = Some(value);
        }
    }

    if let Some(val) = secure_val
        && let Some(token) = verify_signed_session_token(val, secret)
    {
        return Some(token);
    }
    if let Some(val) = plain_val
        && let Some(token) = verify_signed_session_token(val, secret)
    {
        return Some(token);
    }
    None
}

/// Look up an active Better Auth session and its user from Postgres using the
/// raw `Cookie` header and optional `x-tulipfarm-expected-session` header.
pub async fn get_session_from_headers<C: GenericClient>(
    client: &C,
    cookie_header: Option<&str>,
    expected_session: Option<&str>,
    secret: &str,
    now: DateTime<Utc>,
) -> Result<Option<AuthenticatedSession>> {
    let Some(cookie_header) = cookie_header else {
        return Ok(None);
    };
    let Some(token) = extract_session_token(cookie_header, secret) else {
        return Ok(None);
    };

    let row = client
        .query_opt(
            "SELECT s.id::text AS session_id, s.user_id::text AS user_id, s.expires_at,
                    u.email, u.name, u.email_verified, u.image, u.last_model_family_id
             FROM app.sessions s
             JOIN app.users u ON u.id = s.user_id
             WHERE s.token = $1 AND s.expires_at > $2",
            &[&token, &now],
        )
        .await?;

    let Some(row) = row else {
        return Ok(None);
    };

    let session_id: String = row.get("session_id");
    if let Some(expected) = expected_session
        && expected != session_id
    {
        return Err(AuthError::SessionChanged);
    }

    Ok(Some(AuthenticatedSession {
        session: SessionRecord {
            id: session_id,
            user_id: row.get("user_id"),
            expires_at: row.get("expires_at"),
        },
        user: SessionUser {
            id: row.get("user_id"),
            email: row.get("email"),
            name: row.get("name"),
            email_verified: row.get("email_verified"),
            image: row.get("image"),
            last_model_family_id: row.get("last_model_family_id"),
        },
    }))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(h1), Some(h2)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((h1 << 4) | h2);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_and_verify_session_cookie() {
        let secret = "super-secret-better-auth-key-32-chars-minimum";
        let signed = sign_session_token("tok_abc123", secret);
        assert_eq!(
            verify_signed_session_token(&signed, secret).as_deref(),
            Some("tok_abc123")
        );
        assert_eq!(verify_signed_session_token(&signed, "wrong-secret"), None);
    }

    #[test]
    fn verifies_url_encoded_cookie_signature() {
        let secret = "super-secret-better-auth-key-32-chars-minimum";
        let signed = sign_session_token("tok_with_padding", secret);
        let encoded = signed
            .replace('+', "%2B")
            .replace('/', "%2F")
            .replace('=', "%3D");
        let header = format!("other=1; {SESSION_COOKIE_NAME}={encoded}; foo=bar");
        assert_eq!(
            extract_session_token(&header, secret).as_deref(),
            Some("tok_with_padding")
        );
    }

    #[test]
    fn prefers_secure_cookie_over_plain() {
        let secret = "super-secret-better-auth-key-32-chars-minimum";
        let plain = sign_session_token("plain_tok", secret);
        let secure = sign_session_token("secure_tok", secret);
        let header =
            format!("{SESSION_COOKIE_NAME}={plain}; {SECURE_SESSION_COOKIE_NAME}={secure}");
        assert_eq!(
            extract_session_token(&header, secret).as_deref(),
            Some("secure_tok")
        );
    }

    #[test]
    fn rejects_tampered_cookie() {
        let secret = "super-secret-better-auth-key-32-chars-minimum";
        let signed = sign_session_token("tok_1", secret);
        let tampered = signed.replacen("tok_1", "tok_2", 1);
        assert_eq!(verify_signed_session_token(&tampered, secret), None);
    }
}
