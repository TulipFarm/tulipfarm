use std::collections::HashMap;

use chrono::{DateTime, Duration, Utc};
use reqwest::header::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tulipfarm_keyring::{
    CompactEnvelope, Keyring, decrypt_compact, encrypt_compact, parse_keyring,
    parse_keyring_from_env,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthTokenRefresh {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
    pub scope: Option<String>,
}

pub fn load_integration_keyring_from_env() -> Option<Keyring> {
    parse_keyring_from_env("INTEGRATION_CREDENTIAL").ok()
}

pub fn load_slack_keyring_from_env() -> Option<Keyring> {
    let raw = std::env::var("SLACK_CREDENTIAL_KEYS").ok()?;
    parse_slack_keyring_json(&raw).ok()
}

pub fn parse_slack_keyring_json(raw: &str) -> Result<Keyring, String> {
    let parsed: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| "slack keyring must be a JSON object".to_string())?;
    if let (Some(current), Some(keys_val)) = (
        obj.get("activeKeyId")
            .or_else(|| obj.get("current"))
            .and_then(Value::as_str),
        obj.get("keys").and_then(Value::as_object),
    ) {
        let current_hex = keys_val
            .get(current)
            .and_then(Value::as_str)
            .ok_or_else(|| format!("missing current slack key '{current}'"))?;
        let mut previous = HashMap::new();
        for (k, v) in keys_val {
            if k != current
                && let Some(hex_str) = v.as_str()
            {
                previous.insert(k.clone(), hex_str.to_string());
            }
        }
        let prev_json = if previous.is_empty() {
            None
        } else {
            Some(serde_json::to_string(&previous).map_err(|e| e.to_string())?)
        };
        return parse_keyring(current, current_hex, prev_json.as_deref())
            .map_err(|e| e.to_string());
    }
    let mut entries: Vec<(String, String)> = obj
        .iter()
        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let (current_id, current_hex) = entries
        .pop()
        .ok_or_else(|| "slack keyring JSON is empty".to_string())?;
    let prev_json = if entries.is_empty() {
        None
    } else {
        let prev_map: HashMap<String, String> = entries.into_iter().collect();
        Some(serde_json::to_string(&prev_map).map_err(|e| e.to_string())?)
    };
    parse_keyring(&current_id, &current_hex, prev_json.as_deref()).map_err(|e| e.to_string())
}

pub fn integration_aad(
    purpose: &str,
    workspace_id: &str,
    integration_id: &str,
    generation: i32,
) -> Vec<u8> {
    json!([purpose, workspace_id, integration_id, generation])
        .to_string()
        .into_bytes()
}

pub fn decrypt_credential_json(
    keyring: Option<&Keyring>,
    stored: &Value,
    aad: &[u8],
) -> Result<Value, String> {
    if let Ok(envelope) = serde_json::from_value::<CompactEnvelope>(stored.clone()) {
        let kr = keyring.ok_or_else(|| "credential-keyring-unavailable".to_string())?;
        let plaintext =
            decrypt_compact(kr, &envelope, aad).map_err(|e| format!("credential-decrypt:{e}"))?;
        return serde_json::from_str(&plaintext)
            .map_err(|e| format!("credential-json-invalid:{e}"));
    }
    if stored.is_object() {
        return Ok(stored.clone());
    }
    Err("credential-envelope-invalid".to_string())
}

pub fn encrypt_credential_json(
    keyring: Option<&Keyring>,
    payload: &Value,
    aad: &[u8],
) -> Result<Value, String> {
    let kr = keyring.ok_or_else(|| "credential-keyring-unavailable".to_string())?;
    let plaintext = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    let envelope =
        encrypt_compact(kr, &plaintext, aad).map_err(|e| format!("credential-encrypt:{e}"))?;
    serde_json::to_value(envelope).map_err(|e| e.to_string())
}

pub fn extract_access_token(cred: &Value) -> Option<String> {
    for key in [
        "accessToken",
        "access_token",
        "botToken",
        "bot_token",
        "token",
    ] {
        if let Some(tok) = cred.get(key).and_then(Value::as_str)
            && !tok.trim().is_empty()
        {
            return Some(tok.to_string());
        }
    }
    None
}

pub fn extract_refresh_token(cred: &Value) -> Option<String> {
    for key in ["refreshToken", "refresh_token"] {
        if let Some(tok) = cred.get(key).and_then(Value::as_str)
            && !tok.trim().is_empty()
        {
            return Some(tok.to_string());
        }
    }
    None
}

pub fn extract_expires_at(cred: &Value) -> Option<DateTime<Utc>> {
    for key in ["expiresAt", "expires_at", "expiryDate", "expiry_date"] {
        if let Some(v) = cred.get(key) {
            if let Some(s) = v.as_str()
                && let Ok(dt) = DateTime::parse_from_rfc3339(s)
            {
                return Some(dt.with_timezone(&Utc));
            }
            if let Some(ms) = v.as_i64() {
                let secs = if ms > 10_000_000_000 { ms / 1000 } else { ms };
                if let Some(dt) = DateTime::<Utc>::from_timestamp(secs, 0) {
                    return Some(dt);
                }
            }
        }
    }
    None
}

pub fn token_needs_refresh(expires_at: Option<DateTime<Utc>>, now: DateTime<Utc>) -> bool {
    match expires_at {
        Some(exp) => exp <= now + Duration::minutes(5),
        None => false,
    }
}

pub async fn refresh_google_oauth_token(
    http: &reqwest::Client,
    refresh_token: &str,
) -> Result<OAuthTokenRefresh, String> {
    let client_id = std::env::var("GOOGLE_CLIENT_ID")
        .or_else(|_| std::env::var("GOOGLE_OAUTH_CLIENT_ID"))
        .map_err(|_| "google-oauth-client-id-missing".to_string())?;
    let client_secret = std::env::var("GOOGLE_CLIENT_SECRET")
        .or_else(|_| std::env::var("GOOGLE_OAUTH_CLIENT_SECRET"))
        .map_err(|_| "google-oauth-client-secret-missing".to_string())?;
    let token_url = std::env::var("GOOGLE_OAUTH_TOKEN_URL")
        .unwrap_or_else(|_| "https://oauth2.googleapis.com/token".to_string());

    let resp = http
        .post(&token_url)
        .form(&[
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("refresh_token", refresh_token),
            ("grant_type", "refresh_token"),
        ])
        .send()
        .await
        .map_err(|e| format!("google-token-refresh-network:{e}"))?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        if status == 400 && body.contains("invalid_grant") {
            return Err("credential-revoked".to_string());
        }
        return Err(format!("google-token-refresh-http-{status}"));
    }

    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("google-token-refresh-parse:{e}"))?;
    let access_token = body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "google-token-refresh-missing-access-token".to_string())?
        .to_string();
    let expires_at = body
        .get("expires_in")
        .and_then(Value::as_i64)
        .map(|secs| Utc::now() + Duration::seconds(secs));
    let scope = body
        .get("scope")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let new_refresh = body
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    Ok(OAuthTokenRefresh {
        access_token,
        refresh_token: new_refresh,
        expires_at,
        scope,
    })
}

pub async fn refresh_atlassian_oauth_token(
    http: &reqwest::Client,
    refresh_token: &str,
) -> Result<OAuthTokenRefresh, String> {
    let client_id = std::env::var("ATLASSIAN_CLIENT_ID")
        .or_else(|_| std::env::var("ATLASSIAN_OAUTH_CLIENT_ID"))
        .map_err(|_| "atlassian-oauth-client-id-missing".to_string())?;
    let client_secret = std::env::var("ATLASSIAN_CLIENT_SECRET")
        .or_else(|_| std::env::var("ATLASSIAN_OAUTH_CLIENT_SECRET"))
        .map_err(|_| "atlassian-oauth-client-secret-missing".to_string())?;
    let token_url = std::env::var("ATLASSIAN_OAUTH_TOKEN_URL")
        .unwrap_or_else(|_| "https://auth.atlassian.com/oauth/token".to_string());

    let resp = http
        .post(&token_url)
        .json(&json!({
            "grant_type": "refresh_token",
            "client_id": client_id,
            "client_secret": client_secret,
            "refresh_token": refresh_token,
        }))
        .send()
        .await
        .map_err(|e| format!("atlassian-token-refresh-network:{e}"))?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        if (status == 400 || status == 401 || status == 403)
            && (body.contains("invalid_grant") || status == 401 || status == 403)
        {
            return Err("credential-revoked".to_string());
        }
        return Err(format!("atlassian-token-refresh-http-{status}"));
    }

    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("atlassian-token-refresh-parse:{e}"))?;
    let access_token = body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "atlassian-token-refresh-missing-access-token".to_string())?
        .to_string();
    let expires_at = body
        .get("expires_in")
        .and_then(Value::as_i64)
        .map(|secs| Utc::now() + Duration::seconds(secs));
    let scope = body
        .get("scope")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let new_refresh = body
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    Ok(OAuthTokenRefresh {
        access_token,
        refresh_token: new_refresh,
        expires_at,
        scope,
    })
}

pub fn parse_retry_after_seconds(headers: &HeaderMap, now: DateTime<Utc>) -> Option<i64> {
    if let Some(val) = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        && let Ok(secs) = val.trim().parse::<i64>()
    {
        return Some(secs.clamp(5, 3600));
    }
    if let Some(remaining) = headers
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<i64>().ok())
        && remaining == 0
        && let Some(reset) = headers
            .get("x-ratelimit-reset")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<i64>().ok())
    {
        let diff = reset - now.timestamp();
        return Some(diff.clamp(5, 3600));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::HeaderValue;

    #[test]
    fn compact_credential_envelope_roundtrips_with_integration_aad() {
        let hex_key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let kr = parse_keyring("k1", hex_key, None).unwrap();
        let aad = integration_aad("connection", "ws-1", "conn-1", 3);
        let payload = json!({
            "accessToken": "ya29.test",
            "refreshToken": "1//refresh",
            "expiresAt": "2030-01-01T00:00:00Z"
        });
        let encrypted = encrypt_credential_json(Some(&kr), &payload, &aad).unwrap();
        assert!(encrypted.get("ciphertext").is_some());
        let decrypted = decrypt_credential_json(Some(&kr), &encrypted, &aad).unwrap();
        assert_eq!(
            extract_access_token(&decrypted).as_deref(),
            Some("ya29.test")
        );
        assert_eq!(
            extract_refresh_token(&decrypted).as_deref(),
            Some("1//refresh")
        );

        let wrong_aad = integration_aad("connection", "ws-1", "conn-1", 4);
        assert!(decrypt_credential_json(Some(&kr), &encrypted, &wrong_aad).is_err());
    }

    #[test]
    fn parses_slack_keyring_nested_and_flat_formats() {
        let k1 = "1111111111111111111111111111111111111111111111111111111111111111";
        let k2 = "2222222222222222222222222222222222222222222222222222222222222222";
        let active_nested =
            json!({ "activeKeyId": "v1", "keys": { "v1": k1, "v2": k2 } }).to_string();
        let kr_active = parse_slack_keyring_json(&active_nested).unwrap();
        assert_eq!(kr_active.current_id(), "v1");

        let nested = json!({ "current": "v2", "keys": { "v1": k1, "v2": k2 } }).to_string();
        let kr = parse_slack_keyring_json(&nested).unwrap();
        assert_eq!(kr.current_id(), "v2");

        let flat = json!({ "v1": k1, "v2": k2 }).to_string();
        let kr_flat = parse_slack_keyring_json(&flat).unwrap();
        assert_eq!(kr_flat.current_id(), "v2");
    }

    #[test]
    fn parses_retry_after_and_github_ratelimit_reset() {
        let now = DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let mut h1 = HeaderMap::new();
        h1.insert(reqwest::header::RETRY_AFTER, HeaderValue::from_static("42"));
        assert_eq!(parse_retry_after_seconds(&h1, now), Some(42));

        let mut h2 = HeaderMap::new();
        h2.insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
        h2.insert(
            "x-ratelimit-reset",
            HeaderValue::from_str(&(now.timestamp() + 120).to_string()).unwrap(),
        );
        assert_eq!(parse_retry_after_seconds(&h2, now), Some(120));
    }
}
