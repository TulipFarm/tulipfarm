//! Personal access tokens (`tfp_<32 hex>_<43 base64url>`).
//!
//! Matches `apps/api/src/access-token-secret.ts` and `apps/api/src/access-tokens.ts`.

use crate::error::{AuthError, Result};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use rand::RngCore as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use std::collections::HashSet;
use std::sync::OnceLock;
use tokio_postgres::GenericClient;
use uuid::Uuid;

const PREFIX: &str = "tfp_";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AccessTokenScope {
    #[serde(rename = "tables:read")]
    TablesRead,
    #[serde(rename = "tables:write")]
    TablesWrite,
    #[serde(rename = "files:read")]
    FilesRead,
    #[serde(rename = "files:write")]
    FilesWrite,
    #[serde(rename = "agents:run")]
    AgentsRun,
    #[serde(rename = "webhooks:manage")]
    WebhooksManage,
}

impl AccessTokenScope {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "tables:read" => Some(Self::TablesRead),
            "tables:write" => Some(Self::TablesWrite),
            "files:read" => Some(Self::FilesRead),
            "files:write" => Some(Self::FilesWrite),
            "agents:run" => Some(Self::AgentsRun),
            "webhooks:manage" => Some(Self::WebhooksManage),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::TablesRead => "tables:read",
            Self::TablesWrite => "tables:write",
            Self::FilesRead => "files:read",
            Self::FilesWrite => "files:write",
            Self::AgentsRun => "agents:run",
            Self::WebhooksManage => "webhooks:manage",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MintedAccessToken {
    pub id: Uuid,
    pub token: String,
    pub digest: [u8; 32],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedAccessToken {
    pub id: Uuid,
    pub digest: [u8; 32],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenPrincipal {
    pub token_id: Uuid,
    pub workspace_id: Uuid,
    pub user_id: String,
    pub scopes: HashSet<AccessTokenScope>,
    pub table_ids: Option<HashSet<Uuid>>,
}

fn token_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"^tfp_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$").unwrap())
}

fn bearer_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"(?i)^Bearer\s+(\S+)\s*$").unwrap())
}

/// SHA-256 digest of the entire presented token string.
pub fn access_token_digest(token: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hasher.finalize().into()
}

/// Mint a new personal access token. The plain token is returned once and never stored.
pub fn mint_access_token() -> MintedAccessToken {
    let id = Uuid::new_v4();
    let mut secret = [0u8; 32];
    rand::rng().fill_bytes(&mut secret);
    let token = format!("{PREFIX}{}_{}", id.simple(), URL_SAFE_NO_PAD.encode(secret));
    let digest = access_token_digest(&token);
    MintedAccessToken { id, token, digest }
}

/// Parse a presented bearer value into its token UUID and SHA-256 digest.
pub fn parse_access_token(value: &str) -> Option<ParsedAccessToken> {
    let caps = token_regex().captures(value)?;
    let hex = caps.get(1)?.as_str();
    let id = Uuid::parse_str(hex).ok()?;
    Some(ParsedAccessToken {
        id,
        digest: access_token_digest(value),
    })
}

/// Extract the bearer token value from an `Authorization` header.
pub fn bearer_value(header: Option<&str>) -> Option<&str> {
    let value = header?;
    bearer_regex().captures(value)?.get(1).map(|m| m.as_str())
}

pub fn looks_like_access_token(value: &str) -> bool {
    value.starts_with(PREFIX)
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Verify a presented `tfp_...` access token against `app.access_tokens` and
/// `app.workspace_external_access`. Callers must still check workspace membership
/// and the `external-access` feature flag.
pub async fn verify_access_token<C: GenericClient>(
    client: &C,
    presented: &str,
    now: DateTime<Utc>,
) -> Result<TokenPrincipal> {
    let parsed = parse_access_token(presented).ok_or(AuthError::InvalidAccessToken)?;
    let row = client
        .query_opt(
            "SELECT t.id, t.secret_sha256, t.workspace_id, t.user_id, t.scopes, t.table_ids,
                    t.expires_at, t.revoked_at, COALESCE(ea.enabled, false) AS external_enabled
             FROM app.access_tokens t
             LEFT JOIN app.workspace_external_access ea ON ea.workspace_id = t.workspace_id
             WHERE t.id = $1",
            &[&parsed.id],
        )
        .await?
        .ok_or(AuthError::InvalidAccessToken)?;

    let stored_digest: Vec<u8> = row.get("secret_sha256");
    if !ct_eq(&stored_digest, &parsed.digest) {
        return Err(AuthError::InvalidAccessToken);
    }

    let revoked_at: Option<DateTime<Utc>> = row.get("revoked_at");
    if revoked_at.is_some() {
        return Err(AuthError::InvalidAccessToken);
    }

    let expires_at: Option<DateTime<Utc>> = row.get("expires_at");
    if let Some(exp) = expires_at
        && exp <= now
    {
        return Err(AuthError::InvalidAccessToken);
    }

    let external_enabled: bool = row.get("external_enabled");
    if !external_enabled {
        return Err(AuthError::ExternalAccessDisabled);
    }

    let raw_scopes: Vec<String> = row.get("scopes");
    let mut scopes = HashSet::with_capacity(raw_scopes.len());
    for raw in raw_scopes {
        let scope = AccessTokenScope::parse(&raw).ok_or(AuthError::InvalidAccessToken)?;
        scopes.insert(scope);
    }

    let raw_tables: Option<Vec<Uuid>> = row.get("table_ids");
    let table_ids = raw_tables.map(|v| v.into_iter().collect());

    Ok(TokenPrincipal {
        token_id: row.get("id"),
        workspace_id: row.get("workspace_id"),
        user_id: row.get::<_, Uuid>("user_id").to_string(),
        scopes,
        table_ids,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mint_and_parse_roundtrip() {
        let minted = mint_access_token();
        assert!(looks_like_access_token(&minted.token));
        let parsed = parse_access_token(&minted.token).expect("must parse minted token");
        assert_eq!(parsed.id, minted.id);
        assert_eq!(parsed.digest, minted.digest);
    }

    #[test]
    fn rejects_malformed_tokens() {
        assert!(parse_access_token("tfp_short_abc").is_none());
        assert!(parse_access_token("not_a_token").is_none());
        let minted = mint_access_token();
        let upper = minted.token.to_uppercase();
        assert!(parse_access_token(&upper).is_none());
    }

    #[test]
    fn bearer_extraction() {
        assert_eq!(bearer_value(Some("Bearer tfp_abc")), Some("tfp_abc"));
        assert_eq!(bearer_value(Some("bearer   abc123  ")), Some("abc123"));
        assert_eq!(bearer_value(Some("Basic xyz")), None);
        assert_eq!(bearer_value(None), None);
    }
}
