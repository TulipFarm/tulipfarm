//! Cloudflare Turnstile verification matching `apps/api/src/turnstile.ts`.

use reqwest::redirect::Policy;
use serde::Deserialize;
use std::time::Duration;
use thiserror::Error;
use url::Url;

pub const TURNSTILE_TEST_SITE_KEY: &str = "1x00000000000000000000AA";
pub const TURNSTILE_TEST_SECRET_KEY: &str = "1x0000000000000000000000000000000AA";

const TEST_SITE_KEYS: &[&str] = &[
    TURNSTILE_TEST_SITE_KEY,
    "2x00000000000000000000AB",
    "1x00000000000000000000BB",
    "2x00000000000000000000BB",
    "3x00000000000000000000FF",
];

const TEST_SECRET_KEYS: &[&str] = &[
    TURNSTILE_TEST_SECRET_KEY,
    "2x0000000000000000000000000000000AA",
    "3x0000000000000000000000000000000AA",
];

#[derive(Debug, Clone)]
pub struct TurnstileConfig {
    pub site_key: String,
    pub secret_key: String,
}

#[derive(Debug, Error)]
pub enum TurnstileError {
    #[error("{0}")]
    InvalidConfig(String),
    #[error("Verification failed. Please complete a new challenge.")]
    ChallengeFailed,
}

impl TurnstileConfig {
    pub fn resolve(
        node_env: &str,
        site_key: Option<&str>,
        secret_key: Option<&str>,
    ) -> Result<Option<Self>, TurnstileError> {
        let site = site_key.map(str::trim).filter(|s| !s.is_empty());
        let secret = secret_key.map(str::trim).filter(|s| !s.is_empty());
        if site.is_some() != secret.is_some() {
            return Err(TurnstileError::InvalidConfig(
                "Set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY".into(),
            ));
        }
        let local = node_env.is_empty() || matches!(node_env, "development" | "test");
        if !local
            && (site.is_some_and(|s| TEST_SITE_KEYS.contains(&s))
                || secret.is_some_and(|s| TEST_SECRET_KEYS.contains(&s)))
        {
            return Err(TurnstileError::InvalidConfig(
                "Turnstile test keys are only allowed in development and test".into(),
            ));
        }
        if local && site.is_none() && secret.is_none() {
            return Ok(Some(Self {
                site_key: TURNSTILE_TEST_SITE_KEY.to_string(),
                secret_key: TURNSTILE_TEST_SECRET_KEY.to_string(),
            }));
        }
        match (site, secret) {
            (Some(site_key), Some(secret_key)) => Ok(Some(Self {
                site_key: site_key.to_string(),
                secret_key: secret_key.to_string(),
            })),
            _ => Ok(None),
        }
    }
}

const DEFAULT_SITEVERIFY_URL: &str = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

#[derive(Clone)]
pub struct TurnstileVerifier {
    config: Option<TurnstileConfig>,
    hostname: String,
    test_keys: bool,
    siteverify_url: String,
    client: reqwest::Client,
}

#[derive(Deserialize)]
struct SiteVerifyResponse {
    success: bool,
    hostname: Option<String>,
    action: Option<String>,
    metadata: Option<SiteVerifyMetadata>,
}

#[derive(Deserialize)]
struct SiteVerifyMetadata {
    result_with_testing_key: Option<bool>,
}

impl TurnstileVerifier {
    pub fn new(config: Option<TurnstileConfig>, web_origin: &str, node_env: &str) -> Self {
        let hostname = Url::parse(web_origin)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_default();
        let local = node_env.is_empty() || matches!(node_env, "development" | "test");
        let test_keys = local
            && config.as_ref().is_some_and(|c| {
                TEST_SITE_KEYS.contains(&c.site_key.as_str())
                    && TEST_SECRET_KEYS.contains(&c.secret_key.as_str())
            });
        let siteverify_url = if local {
            std::env::var("TURNSTILE_SITEVERIFY_URL")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| DEFAULT_SITEVERIFY_URL.to_string())
        } else {
            DEFAULT_SITEVERIFY_URL.to_string()
        };
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .redirect(Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            config,
            hostname,
            test_keys,
            siteverify_url,
            client,
        }
    }

    pub fn disabled() -> Self {
        Self::new(None, "http://localhost:5173", "production")
    }

    pub async fn verify(&self, token: Option<&str>, action: &str) -> Result<(), TurnstileError> {
        let Some(cfg) = &self.config else {
            return Ok(());
        };
        let Some(token) = token
            .map(str::trim)
            .filter(|t| !t.is_empty() && t.len() <= 2048)
        else {
            return Err(TurnstileError::ChallengeFailed);
        };

        let resp = self
            .client
            .post(&self.siteverify_url)
            .form(&[("secret", cfg.secret_key.as_str()), ("response", token)])
            .send()
            .await
            .map_err(|_| TurnstileError::ChallengeFailed)?;

        if !resp.status().is_success() {
            return Err(TurnstileError::ChallengeFailed);
        }

        let bytes = resp
            .bytes()
            .await
            .map_err(|_| TurnstileError::ChallengeFailed)?;
        let body: SiteVerifyResponse =
            serde_json::from_slice(&bytes).map_err(|_| TurnstileError::ChallengeFailed)?;

        let valid = if self.test_keys {
            token == "XXXX.DUMMY.TOKEN.XXXX"
                && body.success
                && body
                    .metadata
                    .and_then(|m| m.result_with_testing_key)
                    .unwrap_or(false)
        } else {
            body.success
                && body.hostname.as_deref() == Some(self.hostname.as_str())
                && body.action.as_deref() == Some(action)
        };

        if valid {
            Ok(())
        } else {
            Err(TurnstileError::ChallengeFailed)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_test_keys_locally_and_rejects_in_production() {
        let local = TurnstileConfig::resolve("development", None, None)
            .unwrap()
            .unwrap();
        assert_eq!(local.site_key, TURNSTILE_TEST_SITE_KEY);

        let prod_none = TurnstileConfig::resolve("production", None, None).unwrap();
        assert!(prod_none.is_none());

        let prod_test = TurnstileConfig::resolve(
            "production",
            Some(TURNSTILE_TEST_SITE_KEY),
            Some(TURNSTILE_TEST_SECRET_KEY),
        );
        assert!(prod_test.is_err());
    }

    #[tokio::test]
    async fn disabled_verifier_allows_any_token() {
        let v = TurnstileVerifier::disabled();
        assert!(v.verify(None, "create_workspace").await.is_ok());
    }

    #[test]
    fn siteverify_url_override_is_ignored_in_production() {
        let prod = TurnstileVerifier::new(None, "https://app.example.com", "production");
        assert_eq!(prod.siteverify_url, DEFAULT_SITEVERIFY_URL);
    }
}
