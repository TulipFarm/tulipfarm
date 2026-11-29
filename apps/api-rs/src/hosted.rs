//! Parity Wave 5: Hosted extension hooks & runtime adapters.
//!
//! Bridges the extension slots registered by hosted deployments into `apps/api-rs`:
//! - PostHog feature flag evaluation (`POSTHOG_PROJECT_TOKEN`, `POSTHOG_HOST`)
//! - Hosted credit pricing (`150` units/pico-USD when hosted vs `100` in OSS)
//! - Workspace prepaid credit account reader (`<schema>.tf_credit_account`)
//! - Hosted MCP host availability (`SPAWNBOX_URL` + `SPAWNBOX_MCP_API_KEY`/`SPAWNBOX_API_KEY`)
//! - Hosted app preview domain (`TULIPFARM_APP_PREVIEW_DOMAIN`)

use async_trait::async_trait;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::time::Duration;
use tokio_postgres::GenericClient;
use tulipfarm_config::{FeatureFlagProvider, FlagUserSubject, FlagWorkspaceSubject};
use tulipfarm_workspace_storage::qualified;

const DEFAULT_POSTHOG_HOST: &str = "https://us.i.posthog.com";
const POSTHOG_TIMEOUT: Duration = Duration::from_secs(2);

/// Parsed hosted extension configuration derived from environment variables.
#[derive(Debug, Clone)]
pub struct HostedExtensionConfig {
    pub is_hosted: bool,
    pub credits_per_usd: f64,
    pub mcp_hosted_enabled: bool,
    pub social_operator_apps_allowed: bool,
    pub app_preview_domain: Option<String>,
    pub posthog_token: Option<String>,
    pub posthog_host: String,
}

impl Default for HostedExtensionConfig {
    fn default() -> Self {
        Self {
            is_hosted: false,
            credits_per_usd: 100.0,
            mcp_hosted_enabled: false,
            social_operator_apps_allowed: true,
            app_preview_domain: None,
            posthog_token: None,
            posthog_host: DEFAULT_POSTHOG_HOST.to_string(),
        }
    }
}

impl HostedExtensionConfig {
    pub fn from_env() -> Self {
        let env: HashMap<String, String> = std::env::vars().collect();
        Self::from_env_map(&env)
    }

    pub fn from_env_map(env: &HashMap<String, String>) -> Self {
        let extensions = env
            .get("TULIPFARM_EXTENSIONS")
            .map(String::as_str)
            .unwrap_or_default();
        let hosted_flag = env
            .get("TULIPFARM_HOSTED")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
        let is_hosted = hosted_flag || extensions.contains("tulipfarm-private");

        let credits_per_usd = env
            .get("CREDIT_UNITS_PER_PICO_USD")
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|v| *v > 0.0)
            .unwrap_or(if is_hosted { 150.0 } else { 100.0 });

        let has_spawnbox_url = env
            .get("SPAWNBOX_URL")
            .is_some_and(|v| !v.trim().is_empty());
        let has_spawnbox_key = env
            .get("SPAWNBOX_MCP_API_KEY")
            .or_else(|| env.get("SPAWNBOX_API_KEY"))
            .is_some_and(|v| !v.trim().is_empty());
        let mcp_hosted_enabled = has_spawnbox_url && has_spawnbox_key;

        let app_preview_domain = env
            .get("TULIPFARM_APP_PREVIEW_DOMAIN")
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());

        let posthog_token = env
            .get("POSTHOG_PROJECT_TOKEN")
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());

        let posthog_host = env
            .get("POSTHOG_HOST")
            .map(|v| v.trim().trim_end_matches('/').to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_POSTHOG_HOST.to_string());

        Self {
            is_hosted,
            credits_per_usd,
            mcp_hosted_enabled,
            social_operator_apps_allowed: !is_hosted,
            app_preview_domain,
            posthog_token,
            posthog_host,
        }
    }

    pub fn build_flag_provider(
        &self,
        http_client: reqwest::Client,
    ) -> Option<std::sync::Arc<dyn FeatureFlagProvider>> {
        let token = self.posthog_token.clone()?;
        Some(std::sync::Arc::new(PostHogFlagProvider {
            http_client,
            token,
            host: self.posthog_host.clone(),
        }))
    }
}

/// PostHog `/decide?v=3` feature flag provider with short timeout and graceful fallback.
pub struct PostHogFlagProvider {
    http_client: reqwest::Client,
    token: String,
    host: String,
}

impl PostHogFlagProvider {
    fn distinct_id(
        user: Option<&FlagUserSubject>,
        workspace: Option<&FlagWorkspaceSubject>,
    ) -> String {
        if let Some(u) = user
            && !u.id.is_empty()
        {
            return u.id.clone();
        }
        if let Some(w) = workspace
            && !w.id.is_empty()
        {
            return format!("workspace:{}", w.id);
        }
        "anonymous".to_string()
    }

    fn build_payload(
        &self,
        user: Option<&FlagUserSubject>,
        workspace: Option<&FlagWorkspaceSubject>,
    ) -> Value {
        let mut person_props = Map::new();
        if let Some(u) = user
            && let Some(email) = &u.email
        {
            person_props.insert("email".into(), Value::String(email.clone()));
            if let Some((_, domain)) = email.split_once('@') {
                person_props.insert(
                    "email_domain".into(),
                    Value::String(domain.to_ascii_lowercase()),
                );
            }
        }

        let mut body = Map::new();
        body.insert("api_key".into(), Value::String(self.token.clone()));
        body.insert(
            "distinct_id".into(),
            Value::String(Self::distinct_id(user, workspace)),
        );
        if !person_props.is_empty() {
            body.insert("person_properties".into(), Value::Object(person_props));
        }
        if let Some(w) = workspace {
            body.insert("groups".into(), json!({ "workspace": w.id }));
            let mut ws_props = Map::new();
            if let Some(slug) = &w.slug {
                ws_props.insert("slug".into(), Value::String(slug.clone()));
            }
            if let Some(name) = &w.name {
                ws_props.insert("name".into(), Value::String(name.clone()));
            }
            if let Some(created_at) = &w.created_at {
                ws_props.insert("created_at".into(), Value::String(created_at.clone()));
            }
            if !ws_props.is_empty() {
                body.insert(
                    "group_properties".into(),
                    json!({ "workspace": Value::Object(ws_props) }),
                );
            }
        }
        Value::Object(body)
    }

    async fn fetch_decide_flags(
        &self,
        user: Option<&FlagUserSubject>,
        workspace: Option<&FlagWorkspaceSubject>,
    ) -> Option<HashMap<String, bool>> {
        let url = format!("{}/decide?v=3", self.host);
        let payload = self.build_payload(user, workspace);
        let resp = self
            .http_client
            .post(&url)
            .timeout(POSTHOG_TIMEOUT)
            .json(&payload)
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body: Value = resp.json().await.ok()?;
        let flags_obj = body.get("featureFlags")?.as_object()?;
        let mut parsed = HashMap::with_capacity(flags_obj.len());
        for (k, v) in flags_obj {
            let decision = match v {
                Value::Bool(b) => *b,
                Value::String(_) => true,
                _ => continue,
            };
            parsed.insert(k.clone(), decision);
        }
        Some(parsed)
    }
}

#[async_trait]
impl FeatureFlagProvider for PostHogFlagProvider {
    async fn evaluate(
        &self,
        flag: &str,
        user: Option<&FlagUserSubject>,
        workspace: Option<&FlagWorkspaceSubject>,
    ) -> Option<bool> {
        let flags = self.fetch_decide_flags(user, workspace).await?;
        flags.get(flag).copied()
    }

    async fn evaluate_many(
        &self,
        flags: &[&str],
        user: Option<&FlagUserSubject>,
        workspace: Option<&FlagWorkspaceSubject>,
    ) -> HashMap<String, Option<bool>> {
        let fetched = self.fetch_decide_flags(user, workspace).await;
        let mut out = HashMap::with_capacity(flags.len());
        for &flag in flags {
            let val = fetched.as_ref().and_then(|m| m.get(flag).copied());
            out.insert(flag.to_owned(), val);
        }
        out
    }
}

/// Snapshot of a workspace's prepaid credit account (`<schema>.tf_credit_account`), if installed.
#[derive(Debug, Clone)]
pub struct WorkspaceCreditAccount {
    pub available: String,
    pub granted: String,
    pub grace: String,
}

/// Reads `<schema>.tf_credit_account` if the table has been installed in the workspace schema.
/// Returns `Ok(None)` cleanly on OSS workspaces that do not have a hosted credit account table.
pub async fn read_workspace_credit_account<C: GenericClient>(
    client: &C,
    schema: &str,
) -> Result<Option<WorkspaceCreditAccount>, tokio_postgres::Error> {
    let table = qualified(schema, "tf_credit_account");
    let present: bool = client
        .query_one("SELECT to_regclass($1) IS NOT NULL AS present", &[&table])
        .await?
        .get("present");
    if !present {
        return Ok(None);
    }
    let row = client
        .query_opt(
            &format!(
                "SELECT available::text AS available, granted::text AS granted, \
                 COALESCE(to_jsonb(account)->>'grace', '0') AS grace \
                 FROM {table} account WHERE id = 1 FOR SHARE"
            ),
            &[],
        )
        .await?;
    Ok(row.map(|r| WorkspaceCreditAccount {
        available: r.get("available"),
        granted: r.get("granted"),
        grace: r.get("grace"),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosted_config_defaults_and_overrides() {
        let oss = HostedExtensionConfig::from_env_map(&HashMap::new());
        assert!(!oss.is_hosted);
        assert_eq!(oss.credits_per_usd, 100.0);
        assert!(!oss.mcp_hosted_enabled);
        assert!(oss.social_operator_apps_allowed);

        let mut hosted_env = HashMap::new();
        hosted_env.insert(
            "TULIPFARM_EXTENSIONS".into(),
            "@tulipfarm-private/extension".into(),
        );
        hosted_env.insert("SPAWNBOX_URL".into(), "https://sbx.internal".into());
        hosted_env.insert("SPAWNBOX_API_KEY".into(), "sbx_key".into());
        let hosted = HostedExtensionConfig::from_env_map(&hosted_env);
        assert!(hosted.is_hosted);
        assert_eq!(hosted.credits_per_usd, 150.0);
        assert!(hosted.mcp_hosted_enabled);
        assert!(!hosted.social_operator_apps_allowed);
    }
}
