use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};
use thiserror::Error;
use tracing::{info, warn};
use tulipfarm_keyring::Keyring;
use tulipfarm_object_storage::ObjectStore;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

use crate::activities::credentials::{
    decrypt_credential_json, encrypt_credential_json, extract_access_token, extract_expires_at,
    extract_refresh_token, integration_aad, refresh_google_oauth_token, token_needs_refresh,
};

const MAX_SLACK_FILE_BYTES: usize = 10 * 1024 * 1024;
const MAX_SKILL_INSTRUCTIONS_CHARS: usize = 32_000;
const MAX_SKILL_FILE_BYTES: usize = 512 * 1024;
const COMPACTION_TOKEN_THRESHOLD: usize = 4_000;

#[derive(Debug, Error)]
pub enum IntegrationActivityError {
    #[error("invalid identifier for {field}: {value}")]
    InvalidUuid { field: &'static str, value: String },
    #[error("workspace runtime not configured")]
    RuntimeUnavailable,
    #[error("workspace storage error: {0}")]
    Storage(String),
    #[error("external provider error: {0}")]
    External(String),
}

fn parse_uuid(field: &'static str, value: &str) -> Result<Uuid, IntegrationActivityError> {
    Uuid::parse_str(value).map_err(|_| IntegrationActivityError::InvalidUuid {
        field,
        value: value.to_string(),
    })
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuildRecommendationsInput {
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationsResult {
    pub workspace_id: String,
    pub updated: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlackDmFilesInput {
    pub workspace_id: String,
    pub channel_id: String,
    pub message_ts: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlackFileAdmissionResult {
    pub admitted: u32,
    pub unread_fallback_needed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMcpDiscoveryInput {
    pub workspace_id: String,
    pub server_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillImportInput {
    pub workspace_id: String,
    pub import_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMaintenanceInput {
    pub workspace_id: String,
    pub conversation_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecommendationSignals {
    pub table_count: i64,
    pub agent_count: i64,
    pub knowledge_source_count: i64,
    pub conversation_count: i64,
    pub has_google: bool,
    pub has_github: bool,
    pub has_slack: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredMcpTool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub revision: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedSkillPackage {
    pub name: String,
    pub description: String,
    pub instructions: String,
    pub files: BTreeMap<String, Vec<u8>>,
    pub package_digest: String,
}

#[derive(Clone)]
pub struct RecommendationActivities {
    pub workspace_runtime: Option<Arc<WorkspaceRuntime>>,
}

impl RecommendationActivities {
    pub fn new(workspace_runtime: Option<Arc<WorkspaceRuntime>>) -> Self {
        Self { workspace_runtime }
    }
}

#[activities]
impl RecommendationActivities {
    #[activity(name = "generateRecommendations")]
    pub async fn generate_recommendations(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: RebuildRecommendationsInput,
    ) -> Result<RecommendationsResult, ActivityError> {
        generate_recommendations(self.workspace_runtime.as_deref(), &input)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }
}

pub fn build_recommendation_items(signals: &WorkspaceRecommendationSignals) -> Vec<Value> {
    let mut items = Vec::new();
    if signals.table_count == 0 {
        items.push(json!({
            "id": "onboarding-create-table",
            "kind": "onboarding",
            "label": "Create your first structured table",
            "brands": [],
            "action": { "kind": "prompt", "prompt": "Help me design and create a table for tracking our core operational records." },
            "sources": ["workspace:tables"]
        }));
    }
    if signals.knowledge_source_count == 0 {
        items.push(json!({
            "id": "onboarding-add-knowledge",
            "kind": "onboarding",
            "label": "Connect workspace knowledge sources",
            "brands": [],
            "action": { "kind": "prompt", "prompt": "What docs or tools should we connect to Knowledge first so the team can search them here?" },
            "sources": ["workspace:knowledge"]
        }));
    }
    if signals.has_google {
        items.push(json!({
            "id": "prompt-google-triage",
            "kind": "prompt",
            "label": "Summarize recent inbox priorities",
            "brands": ["gmail"],
            "action": { "kind": "prompt", "prompt": "Review my recent emails and draft a prioritized action list for my review." },
            "sources": ["integration:google"]
        }));
    }
    if signals.has_github {
        items.push(json!({
            "id": "prompt-github-digest",
            "kind": "prompt",
            "label": "Review open pull requests and issues",
            "brands": ["github"],
            "action": { "kind": "prompt", "prompt": "Summarize the latest open pull requests and high-priority issues across our connected GitHub repositories." },
            "sources": ["integration:github"]
        }));
    }
    if signals.has_slack {
        items.push(json!({
            "id": "prompt-slack-recap",
            "kind": "prompt",
            "label": "Catch up on key Slack threads",
            "brands": ["slack"],
            "action": { "kind": "prompt", "prompt": "Summarize the latest updates and open questions from our connected Slack channels." },
            "sources": ["integration:slack"]
        }));
    }
    if items.len() < 5 && signals.table_count > 0 {
        items.push(json!({
            "id": "prompt-table-insights",
            "kind": "prompt",
            "label": "Analyze trends across workspace tables",
            "brands": [],
            "action": { "kind": "prompt", "prompt": "Inspect our workspace tables and highlight recent changes, anomalies, or follow-ups." },
            "sources": ["workspace:tables"]
        }));
    }
    if items.len() < 5 && signals.agent_count == 0 {
        items.push(json!({
            "id": "prompt-first-agent",
            "kind": "prompt",
            "label": "Draft a recurring assistant agent",
            "brands": [],
            "action": { "kind": "prompt", "prompt": "Help me design an agent that automates a recurring weekly summary for this workspace." },
            "sources": ["workspace:agents"]
        }));
    }
    items.truncate(5);
    items
}

pub fn fingerprint_recommendation_signals(
    membership_id: Uuid,
    signals: &WorkspaceRecommendationSignals,
) -> String {
    let raw = serde_json::to_vec(&(membership_id, signals)).unwrap_or_default();
    sha256_hex(&raw)
}

pub async fn generate_recommendations(
    runtime: Option<&WorkspaceRuntime>,
    input: &RebuildRecommendationsInput,
) -> Result<RecommendationsResult, IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let user_filter = input.user_id.clone();

    let updated = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let members_tbl = qualified(&tx.schema, "tf_memberships");
                    let refresh_tbl = qualified(&tx.schema, "tf_recommendation_refresh");
                    let snapshots_tbl = qualified(&tx.schema, "tf_recommendation_snapshots");

                    let membership_ids: Vec<Uuid> = if let Some(uid) = user_filter {
                        if let Ok(mid) = Uuid::parse_str(&uid) {
                            let rows = tx
                                .tx
                                .query(
                                    &format!(
                                        "SELECT id FROM {members_tbl}
                                          WHERE (id = $1 OR user_id = $2) AND removed_at IS NULL"
                                    ),
                                    &[&mid, &uid],
                                )
                                .await?;
                            rows.into_iter().map(|r| r.get("id")).collect()
                        } else {
                            let rows = tx
                                .tx
                                .query(
                                    &format!(
                                        "SELECT id FROM {members_tbl}
                                          WHERE user_id = $1 AND removed_at IS NULL"
                                    ),
                                    &[&uid],
                                )
                                .await?;
                            rows.into_iter().map(|r| r.get("id")).collect()
                        }
                    } else {
                        let rows = tx
                            .tx
                            .query(
                                &format!(
                                    "SELECT r.membership_id
                                       FROM {refresh_tbl} r
                                       JOIN {members_tbl} m ON m.id = r.membership_id
                                      WHERE m.removed_at IS NULL
                                        AND r.status IN ('pending', 'failed')
                                        AND (r.due_at IS NULL OR r.due_at <= clock_timestamp())
                                      ORDER BY r.due_at ASC NULLS FIRST
                                      LIMIT 10"
                                ),
                                &[],
                            )
                            .await?;
                        rows.into_iter().map(|r| r.get("membership_id")).collect()
                    };

                    if membership_ids.is_empty() {
                        return Ok(0u32);
                    }

                    let tables_tbl = qualified(&tx.schema, "tf_tables");
                    let agents_tbl = qualified(&tx.schema, "tf_agents");
                    let sources_tbl = qualified(&tx.schema, "tf_knowledge_sources");
                    let convs_tbl = qualified(&tx.schema, "tf_conversations");
                    let google_tbl = qualified(&tx.schema, "tf_google_connections");
                    let github_tbl = qualified(&tx.schema, "tf_github_accounts");
                    let slack_tbl = qualified(&tx.schema, "tf_slack_installations");

                    let table_count: i64 = tx
                        .tx
                        .query_one(&format!("SELECT COUNT(*) FROM {tables_tbl}"), &[])
                        .await
                        .map(|r| r.get(0))
                        .unwrap_or(0);
                    let agent_count: i64 = tx
                        .tx
                        .query_one(&format!("SELECT COUNT(*) FROM {agents_tbl}"), &[])
                        .await
                        .map(|r| r.get(0))
                        .unwrap_or(0);
                    let knowledge_source_count: i64 = tx
                        .tx
                        .query_one(
                            &format!(
                                "SELECT COUNT(*) FROM {sources_tbl} WHERE state = 'active'"
                            ),
                            &[],
                        )
                        .await
                        .map(|r| r.get(0))
                        .unwrap_or(0);
                    let conversation_count: i64 = tx
                        .tx
                        .query_one(&format!("SELECT COUNT(*) FROM {convs_tbl}"), &[])
                        .await
                        .map(|r| r.get(0))
                        .unwrap_or(0);
                    let has_google: bool = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {google_tbl} WHERE status = 'active' LIMIT 1"
                            ),
                            &[],
                        )
                        .await
                        .ok()
                        .flatten()
                        .is_some();
                    let has_github: bool = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {github_tbl} WHERE state = 'active' LIMIT 1"
                            ),
                            &[],
                        )
                        .await
                        .ok()
                        .flatten()
                        .is_some();
                    let has_slack: bool = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {slack_tbl} WHERE state = 'active' LIMIT 1"
                            ),
                            &[],
                        )
                        .await
                        .ok()
                        .flatten()
                        .is_some();

                    let signals = WorkspaceRecommendationSignals {
                        table_count,
                        agent_count,
                        knowledge_source_count,
                        conversation_count,
                        has_google,
                        has_github,
                        has_slack,
                    };

                    let mut updated_count = 0u32;
                    for mid in membership_ids {
                        let fingerprint = fingerprint_recommendation_signals(mid, &signals);
                        let items = Value::Array(build_recommendation_items(&signals));
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {snapshots_tbl}
                                        (membership_id, fingerprint, items, generated_at, refresh_after)
                                     VALUES ($1, $2, $3, clock_timestamp(), clock_timestamp() + interval '1 day')
                                     ON CONFLICT (membership_id)
                                     DO UPDATE SET fingerprint = EXCLUDED.fingerprint,
                                                   items = EXCLUDED.items,
                                                   generated_at = clock_timestamp(),
                                                   refresh_after = clock_timestamp() + interval '1 day'"
                                ),
                                &[&mid, &fingerprint, &items],
                            )
                            .await?;

                        let _ = tx
                            .tx
                            .execute(
                                &format!(
                                    "INSERT INTO {refresh_tbl}
                                        (membership_id, generation, status, due_at, updated_at)
                                     VALUES ($1, 1, 'ready', NULL, clock_timestamp())
                                     ON CONFLICT (membership_id)
                                     DO UPDATE SET status = 'ready',
                                                   due_at = NULL,
                                                   claimed_generation = NULL,
                                                   attempt_id = NULL,
                                                   claimed_at = NULL,
                                                   error_code = NULL,
                                                   updated_at = clock_timestamp()"
                                ),
                                &[&mid],
                            )
                            .await;
                        updated_count += 1;
                    }

                    Ok(updated_count)
                })
            },
        )
        .await
        .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    info!(workspace_id = %ws, updated, "recommendations rebuilt");
    Ok(RecommendationsResult {
        workspace_id: ws.to_string(),
        updated,
    })
}

fn extract_payload_uuids(payload: &Value) -> Result<(Uuid, Uuid), IntegrationActivityError> {
    let ws_str = payload
        .get("workspaceId")
        .or_else(|| payload.get("workspace_id"))
        .and_then(Value::as_str)
        .ok_or_else(|| IntegrationActivityError::InvalidUuid {
            field: "workspaceId",
            value: String::new(),
        })?;
    let ev_str = payload
        .get("eventId")
        .or_else(|| payload.get("event_id"))
        .and_then(Value::as_str)
        .ok_or_else(|| IntegrationActivityError::InvalidUuid {
            field: "eventId",
            value: String::new(),
        })?;
    Ok((
        parse_uuid("workspaceId", ws_str)?,
        parse_uuid("eventId", ev_str)?,
    ))
}

async fn slack_post_message(
    http: &reqwest::Client,
    bot_token: &str,
    channel: &str,
    text: &str,
    thread_ts: Option<&str>,
) -> Result<(String, String), String> {
    let api_base =
        std::env::var("SLACK_API_BASE").unwrap_or_else(|_| "https://slack.com/api".to_string());
    let mut body = json!({
        "channel": channel,
        "text": text,
    });
    if let Some(ts) = thread_ts
        && !ts.is_empty()
    {
        body["thread_ts"] = json!(ts);
    }

    let resp = http
        .post(format!(
            "{}/chat.postMessage",
            api_base.trim_end_matches('/')
        ))
        .bearer_auth(bot_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("slack-post-network:{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("slack-post-http-{}", resp.status().as_u16()));
    }
    let parsed: Value = resp
        .json()
        .await
        .map_err(|e| format!("slack-post-json:{e}"))?;
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        let code = parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        return Err(format!("slack-post-{code}"));
    }
    let delivered_channel = parsed
        .get("channel")
        .and_then(Value::as_str)
        .unwrap_or(channel)
        .to_string();
    let delivered_ts = parsed
        .get("ts")
        .and_then(Value::as_str)
        .ok_or_else(|| "slack-post-missing-ts".to_string())?
        .to_string();
    Ok((delivered_channel, delivered_ts))
}

async fn slack_open_dm(
    http: &reqwest::Client,
    bot_token: &str,
    slack_user_id: &str,
) -> Result<String, String> {
    let api_base =
        std::env::var("SLACK_API_BASE").unwrap_or_else(|_| "https://slack.com/api".to_string());
    let resp = http
        .post(format!(
            "{}/conversations.open",
            api_base.trim_end_matches('/')
        ))
        .bearer_auth(bot_token)
        .json(&json!({ "users": slack_user_id }))
        .send()
        .await
        .map_err(|e| format!("slack-open-network:{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("slack-open-http-{}", resp.status().as_u16()));
    }
    let parsed: Value = resp
        .json()
        .await
        .map_err(|e| format!("slack-open-json:{e}"))?;
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        let code = parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        return Err(format!("slack-open-{code}"));
    }
    parsed
        .get("channel")
        .and_then(|c| c.get("id"))
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .ok_or_else(|| "slack-open-missing-channel".to_string())
}

pub(crate) fn decrypt_slack_bot_token(
    integration_keyring: Option<&Keyring>,
    slack_keyring: Option<&Keyring>,
    ws_str: &str,
    install_id: Uuid,
    generation: i32,
    stored: &Value,
) -> Result<String, String> {
    let slack_aad = json!(["slack", ws_str, install_id.to_string(), generation, "bot"])
        .to_string()
        .into_bytes();
    if let Ok(envelope) =
        serde_json::from_value::<tulipfarm_keyring::CompactEnvelope>(stored.clone())
    {
        for kr in [slack_keyring, integration_keyring].into_iter().flatten() {
            if let Ok(plaintext) = tulipfarm_keyring::decrypt_compact(kr, &envelope, &slack_aad) {
                if let Ok(parsed) = serde_json::from_str::<Value>(&plaintext)
                    && let Some(token) = extract_access_token(&parsed)
                {
                    return Ok(token);
                }
                let trimmed = plaintext.trim();
                if !trimmed.is_empty() {
                    return Ok(trimmed.to_string());
                }
            }
        }
    }
    let legacy_aad = integration_aad("connection", ws_str, &install_id.to_string(), generation);
    let cred = decrypt_credential_json(slack_keyring.or(integration_keyring), stored, &legacy_aad)
        .or_else(|_| decrypt_credential_json(integration_keyring, stored, &legacy_aad))?;
    extract_access_token(&cred).ok_or_else(|| "slack-bot-token-missing".to_string())
}

pub async fn deliver_slack_link_prompt(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    integration_keyring: Option<&Keyring>,
    slack_keyring: Option<&Keyring>,
    payload: &Value,
) -> Result<(), IntegrationActivityError> {
    let (ws, event_id) = extract_payload_uuids(payload)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let attempt_id = Uuid::new_v4();

    let claimed = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let prompts_tbl = qualified(&tx.schema, "tf_slack_link_prompts");
                    let installs_tbl = qualified(&tx.schema, "tf_slack_installations");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT p.event_id, p.installation_id, p.slack_user_id,
                                        i.generation AS install_generation, i.bot_credential
                                   FROM {prompts_tbl} p
                                   JOIN {installs_tbl} i ON i.id = p.installation_id
                                  WHERE p.event_id = $1
                                    AND p.state IN ('pending', 'retry')
                                    AND i.state = 'active'
                                    AND i.bot_credential IS NOT NULL
                                  FOR UPDATE OF p SKIP LOCKED"
                            ),
                            &[&event_id],
                        )
                        .await?;
                    let Some(row) = row else {
                        return Ok(None);
                    };
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {prompts_tbl}
                                    SET state = 'sending', attempt_id = $2
                                  WHERE event_id = $1"
                            ),
                            &[&event_id, &attempt_id],
                        )
                        .await?;
                    Ok(Some((
                        row.get::<_, Uuid>("installation_id"),
                        row.get::<_, i32>("install_generation"),
                        row.get::<_, String>("slack_user_id"),
                        row.get::<_, Value>("bot_credential"),
                    )))
                })
            },
        )
        .await
        .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    let Some((install_id, install_gen, slack_user_id, bot_cred)) = claimed else {
        return Ok(());
    };

    let bot_token = decrypt_slack_bot_token(
        integration_keyring,
        slack_keyring,
        &ws_str,
        install_id,
        install_gen,
        &bot_cred,
    )
    .map_err(IntegrationActivityError::External)?;

    let web_origin =
        std::env::var("WEB_ORIGIN").unwrap_or_else(|_| "https://app.tulipfarm.ai".to_string());
    let link_text = format!(
        "Link your Slack account to TulipFarm to continue: {}/integrations/slack",
        web_origin.trim_end_matches('/')
    );

    let delivery = match slack_open_dm(http, &bot_token, &slack_user_id).await {
        Ok(channel) => slack_post_message(http, &bot_token, &channel, &link_text, None).await,
        Err(err) => Err(err),
    };

    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let prompts_tbl = qualified(&tx.schema, "tf_slack_link_prompts");
                match delivery {
                    Ok((channel, ts)) => {
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {prompts_tbl}
                                        SET state = 'sent',
                                            delivered_channel = $3,
                                            delivered_ts = $4
                                      WHERE event_id = $1 AND attempt_id = $2"
                                ),
                                &[&event_id, &attempt_id, &channel, &ts],
                            )
                            .await?;
                    }
                    Err(_) => {
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {prompts_tbl}
                                        SET state = 'retry',
                                            next_attempt_at = clock_timestamp() + interval '60 seconds'
                                      WHERE event_id = $1 AND attempt_id = $2"
                                ),
                                &[&event_id, &attempt_id],
                            )
                            .await?;
                    }
                }
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    info!(workspace_id = %ws, event_id = %event_id, "deliverSlackLinkPrompt processed");
    Ok(())
}

pub async fn deliver_slack_direct_message(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    integration_keyring: Option<&Keyring>,
    slack_keyring: Option<&Keyring>,
    payload: &Value,
) -> Result<(), IntegrationActivityError> {
    let (ws, event_id) = extract_payload_uuids(payload)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let attempt_id = Uuid::new_v4();

    let claimed = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let dm_tbl = qualified(&tx.schema, "tf_slack_dm_events");
                    let events_tbl = qualified(&tx.schema, "tf_slack_events");
                    let installs_tbl = qualified(&tx.schema, "tf_slack_installations");
                    let msgs_tbl = qualified(&tx.schema, "tf_conversation_messages");
                    let parts_tbl = qualified(&tx.schema, "tf_conversation_parts");

                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT d.conversation_id, d.turn_id, e.installation_id,
                                        e.payload AS event_payload,
                                        i.generation AS install_generation, i.bot_credential
                                   FROM {dm_tbl} d
                                   JOIN {events_tbl} e ON e.id = d.event_id
                                   JOIN {installs_tbl} i ON i.id = e.installation_id
                                  WHERE d.event_id = $1
                                    AND d.state IN ('pending', 'retry')
                                    AND i.state = 'active'
                                    AND i.bot_credential IS NOT NULL
                                  FOR UPDATE OF d SKIP LOCKED"
                            ),
                            &[&event_id],
                        )
                        .await?;
                    let Some(row) = row else {
                        return Ok(None);
                    };

                    let conv_id: Uuid = row.get("conversation_id");
                    let reply_rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT p.content
                                   FROM {msgs_tbl} m
                                   JOIN {parts_tbl} p ON p.message_id = m.id
                                  WHERE m.conversation_id = $1 AND m.role = 'assistant'
                                  ORDER BY m.created_at DESC, p.ordinal ASC
                                  LIMIT 8"
                            ),
                            &[&conv_id],
                        )
                        .await
                        .unwrap_or_default();

                    let reply_text: String = reply_rows
                        .into_iter()
                        .filter_map(|r| {
                            let c: Value = r.get("content");
                            c.get("text")
                                .and_then(Value::as_str)
                                .map(ToString::to_string)
                                .or_else(|| c.as_str().map(ToString::to_string))
                        })
                        .collect::<Vec<_>>()
                        .join("\n");

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {dm_tbl}
                                    SET state = 'sending', attempt_id = $2
                                  WHERE event_id = $1"
                            ),
                            &[&event_id, &attempt_id],
                        )
                        .await?;

                    Ok(Some((
                        row.get::<_, Uuid>("installation_id"),
                        row.get::<_, i32>("install_generation"),
                        row.get::<_, Value>("bot_credential"),
                        row.get::<_, Value>("event_payload"),
                        reply_text,
                    )))
                })
            },
        )
        .await
        .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    let Some((install_id, install_gen, bot_cred, event_payload, reply_text)) = claimed else {
        return Ok(());
    };

    if reply_text.trim().is_empty() {
        return Ok(());
    }

    let channel = event_payload
        .get("channel")
        .or_else(|| event_payload.get("event").and_then(|e| e.get("channel")))
        .and_then(Value::as_str)
        .unwrap_or("");
    let thread_ts = event_payload
        .get("thread_ts")
        .or_else(|| event_payload.get("event").and_then(|e| e.get("thread_ts")))
        .and_then(Value::as_str);

    let bot_token = decrypt_slack_bot_token(
        integration_keyring,
        slack_keyring,
        &ws_str,
        install_id,
        install_gen,
        &bot_cred,
    )
    .map_err(IntegrationActivityError::External)?;

    let delivery = if channel.is_empty() {
        Err("slack-dm-missing-channel".to_string())
    } else {
        slack_post_message(http, &bot_token, channel, &reply_text, thread_ts).await
    };

    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let dm_tbl = qualified(&tx.schema, "tf_slack_dm_events");
                match delivery {
                    Ok((_, ts)) => {
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {dm_tbl}
                                        SET state = 'sent', delivered_ts = $3
                                      WHERE event_id = $1 AND attempt_id = $2"
                                ),
                                &[&event_id, &attempt_id, &ts],
                            )
                            .await?;
                    }
                    Err(_) => {
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {dm_tbl}
                                        SET state = 'retry',
                                            next_attempt_at = clock_timestamp() + interval '60 seconds'
                                      WHERE event_id = $1 AND attempt_id = $2"
                                ),
                                &[&event_id, &attempt_id],
                            )
                            .await?;
                    }
                }
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    info!(workspace_id = %ws, event_id = %event_id, "deliverSlackDirectMessage processed");
    Ok(())
}

pub fn extract_slack_event_files(event_payload: &Value) -> Vec<(String, String, String, String)> {
    let files = event_payload
        .get("files")
        .or_else(|| event_payload.get("event").and_then(|e| e.get("files")))
        .and_then(Value::as_array);
    let Some(list) = files else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|f| {
            let id = f.get("id").and_then(Value::as_str)?.to_string();
            let name = f
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("attachment")
                .to_string();
            let mime = f
                .get("mimetype")
                .and_then(Value::as_str)
                .unwrap_or("application/octet-stream")
                .to_string();
            let url = f
                .get("url_private_download")
                .or_else(|| f.get("url_private"))
                .and_then(Value::as_str)?
                .to_string();
            Some((id, name, mime, url))
        })
        .collect()
}

pub async fn admit_slack_direct_message_files(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    object_store: Option<&ObjectStore>,
    integration_keyring: Option<&Keyring>,
    slack_keyring: Option<&Keyring>,
    input: &SlackDmFilesInput,
) -> Result<SlackFileAdmissionResult, IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let channel_id = input.channel_id.clone();
    let message_ts = input.message_ts.clone();

    let found = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let events_tbl = qualified(&tx.schema, "tf_slack_events");
                    let installs_tbl = qualified(&tx.schema, "tf_slack_installations");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT e.id, e.installation_id, e.payload,
                                        i.generation AS install_generation, i.bot_credential
                                   FROM {events_tbl} e
                                   JOIN {installs_tbl} i ON i.id = e.installation_id
                                  WHERE (e.payload->>'channel' = $1 OR e.payload->'event'->>'channel' = $1)
                                    AND (e.payload->>'ts' = $2 OR e.payload->'event'->>'ts' = $2)
                                    AND i.state = 'active'
                                    AND i.bot_credential IS NOT NULL
                                  ORDER BY e.received_at DESC
                                  LIMIT 1"
                            ),
                            &[&channel_id, &message_ts],
                        )
                        .await?;
                    Ok(row.map(|r| {
                        (
                            r.get::<_, Uuid>("installation_id"),
                            r.get::<_, i32>("install_generation"),
                            r.get::<_, Value>("bot_credential"),
                            r.get::<_, Value>("payload"),
                        )
                    }))
                })
            },
        )
        .await
        .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    let Some((install_id, install_gen, bot_cred, event_payload)) = found else {
        return Ok(SlackFileAdmissionResult {
            admitted: 0,
            unread_fallback_needed: false,
        });
    };

    let files = extract_slack_event_files(&event_payload);
    if files.is_empty() {
        return Ok(SlackFileAdmissionResult {
            admitted: 0,
            unread_fallback_needed: false,
        });
    }

    let bot_token = decrypt_slack_bot_token(
        integration_keyring,
        slack_keyring,
        &ws_str,
        install_id,
        install_gen,
        &bot_cred,
    )
    .map_err(IntegrationActivityError::External)?;

    let mut admitted = 0u32;
    let mut unread_fallback_needed = false;

    for (file_id, name, mime, url) in files {
        let resp = match http.get(&url).bearer_auth(&bot_token).send().await {
            Ok(r) if r.status().is_success() => r,
            _ => {
                unread_fallback_needed = true;
                continue;
            }
        };
        let bytes = match resp.bytes().await {
            Ok(b) if !b.is_empty() && b.len() <= MAX_SLACK_FILE_BYTES => b,
            _ => {
                unread_fallback_needed = true;
                continue;
            }
        };
        if let Some(store) = object_store {
            let key = format!("{ws}/slack-dm-files/{file_id}");
            if store.put_if_absent(&key, bytes.clone()).await.is_err() {
                unread_fallback_needed = true;
                continue;
            }
        }
        info!(
            workspace_id = %ws,
            file_id = %file_id,
            filename = %name,
            mime = %mime,
            bytes = bytes.len(),
            "admitted Slack DM file"
        );
        admitted += 1;
    }

    Ok(SlackFileAdmissionResult {
        admitted,
        unread_fallback_needed,
    })
}

pub async fn admit_slack_direct_message_unread_files(
    runtime: Option<&WorkspaceRuntime>,
    input: &SlackDmFilesInput,
) -> Result<u32, IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let channel_id = input.channel_id.clone();
    let message_ts = input.message_ts.clone();

    let count = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let events_tbl = qualified(&tx.schema, "tf_slack_events");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT payload FROM {events_tbl}
                                  WHERE (payload->>'channel' = $1 OR payload->'event'->>'channel' = $1)
                                    AND (payload->>'ts' = $2 OR payload->'event'->>'ts' = $2)
                                  ORDER BY received_at DESC LIMIT 1"
                            ),
                            &[&channel_id, &message_ts],
                        )
                        .await?;
                    let files_len = row
                        .map(|r| extract_slack_event_files(&r.get::<_, Value>("payload")).len())
                        .unwrap_or(0);
                    Ok(files_len as u32)
                })
            },
        )
        .await
        .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    info!(
        workspace_id = %ws,
        channel_id = %input.channel_id,
        unread_files = count,
        "recorded unread Slack DM file fallback"
    );
    Ok(count)
}

pub async fn deliver_slack_channel_agent(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    integration_keyring: Option<&Keyring>,
    slack_keyring: Option<&Keyring>,
    payload: &Value,
) -> Result<(), IntegrationActivityError> {
    let (ws, event_id) = extract_payload_uuids(payload)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let found = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let turns_tbl = qualified(&tx.schema, "tf_slack_agent_turns");
                    let events_tbl = qualified(&tx.schema, "tf_slack_events");
                    let installs_tbl = qualified(&tx.schema, "tf_slack_installations");
                    let runs_tbl = qualified(&tx.schema, "tf_agent_runs");

                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT t.run_id, e.installation_id, e.payload AS event_payload,
                                        i.generation AS install_generation, i.bot_credential,
                                        r.output AS run_output
                                   FROM {turns_tbl} t
                                   JOIN {events_tbl} e ON e.id = t.event_id
                                   JOIN {installs_tbl} i ON i.id = e.installation_id
                                   JOIN {runs_tbl} r ON r.id = t.run_id
                                  WHERE t.event_id = $1
                                    AND i.state = 'active'
                                    AND i.bot_credential IS NOT NULL"
                            ),
                            &[&event_id],
                        )
                        .await?;
                    Ok(row.map(|r| {
                        (
                            r.get::<_, Uuid>("installation_id"),
                            r.get::<_, i32>("install_generation"),
                            r.get::<_, Value>("bot_credential"),
                            r.get::<_, Value>("event_payload"),
                            r.get::<_, Option<Value>>("run_output"),
                        )
                    }))
                })
            },
        )
        .await
        .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    let Some((install_id, install_gen, bot_cred, event_payload, run_output)) = found else {
        return Ok(());
    };

    let channel = event_payload
        .get("channel")
        .or_else(|| event_payload.get("event").and_then(|e| e.get("channel")))
        .and_then(Value::as_str)
        .unwrap_or("");
    let thread_ts = event_payload
        .get("thread_ts")
        .or_else(|| event_payload.get("ts"))
        .or_else(|| event_payload.get("event").and_then(|e| e.get("thread_ts")))
        .or_else(|| event_payload.get("event").and_then(|e| e.get("ts")))
        .and_then(Value::as_str);

    let reply_text = run_output
        .as_ref()
        .and_then(|v| {
            v.get("text")
                .or_else(|| v.get("summary"))
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .or_else(|| v.as_str().map(ToString::to_string))
        })
        .unwrap_or_default();

    if channel.is_empty() || reply_text.trim().is_empty() {
        return Ok(());
    }

    let bot_token = decrypt_slack_bot_token(
        integration_keyring,
        slack_keyring,
        &ws_str,
        install_id,
        install_gen,
        &bot_cred,
    )
    .map_err(IntegrationActivityError::External)?;

    let _ = slack_post_message(http, &bot_token, channel, &reply_text, thread_ts)
        .await
        .map_err(IntegrationActivityError::External)?;

    info!(workspace_id = %ws, event_id = %event_id, "deliverSlackChannelAgent delivered");
    Ok(())
}

pub fn decode_gmail_base64url(data: &str) -> Option<String> {
    let trimmed = data.trim().trim_end_matches('=');
    let bytes = URL_SAFE_NO_PAD.decode(trimmed).ok()?;
    String::from_utf8(bytes).ok()
}

pub fn extract_gmail_message_summary(msg: &Value) -> Value {
    let payload = msg.get("payload").unwrap_or(&Value::Null);
    let headers = payload
        .get("headers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let snippet = msg.get("snippet").and_then(Value::as_str).unwrap_or("");
    let mut text = payload
        .get("body")
        .and_then(|b| b.get("data"))
        .and_then(Value::as_str)
        .and_then(decode_gmail_base64url)
        .unwrap_or_default();
    if text.is_empty()
        && let Some(parts) = payload.get("parts").and_then(Value::as_array)
    {
        for part in parts {
            let mime = part.get("mimeType").and_then(Value::as_str).unwrap_or("");
            if mime == "text/plain"
                && let Some(decoded) = part
                    .get("body")
                    .and_then(|b| b.get("data"))
                    .and_then(Value::as_str)
                    .and_then(decode_gmail_base64url)
            {
                text = decoded;
                break;
            }
        }
    }
    json!({
        "id": msg.get("id").and_then(Value::as_str).unwrap_or(""),
        "threadId": msg.get("threadId").and_then(Value::as_str).unwrap_or(""),
        "snippet": snippet,
        "headers": headers,
        "text": truncate_chars(&text, 32_000),
    })
}

pub fn parse_gmail_history_message_ids(body: &Value) -> (Vec<String>, Option<String>) {
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    if let Some(history) = body.get("history").and_then(Value::as_array) {
        for entry in history {
            if let Some(added) = entry.get("messagesAdded").and_then(Value::as_array) {
                for item in added {
                    if let Some(mid) = item
                        .get("message")
                        .and_then(|m| m.get("id"))
                        .and_then(Value::as_str)
                        && seen.insert(mid.to_string())
                    {
                        ids.push(mid.to_string());
                    }
                }
            }
        }
    }
    let next_history_id = body.get("historyId").and_then(|v| {
        v.as_str()
            .map(ToString::to_string)
            .or_else(|| v.as_u64().map(|n| n.to_string()))
    });
    (ids, next_history_id)
}

struct DueGmailHeartbeat {
    id: Uuid,
    membership_id: Uuid,
    user_id: String,
    connection_id: Uuid,
    account_id: String,
    generation: i32,
    revision: i32,
    settings: Value,
    checkpoint: Value,
    conn_generation: i32,
    credential: Value,
}

pub async fn process_gmail_heartbeat(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    integration_keyring: Option<&Keyring>,
    workspace_id: &str,
) -> Result<(), IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", workspace_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let heartbeats: Vec<DueGmailHeartbeat> = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let hb_tbl = qualified(&tx.schema, "tf_google_heartbeats");
                    let conn_tbl = qualified(&tx.schema, "tf_google_connections");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT h.id, h.membership_id, h.user_id, h.connection_id,
                                        h.account_id, h.generation, h.revision, h.settings,
                                        h.checkpoint, c.generation AS conn_generation, c.credential
                                   FROM {hb_tbl} h
                                   JOIN {conn_tbl} c ON c.id = h.connection_id
                                  WHERE h.enabled = true
                                    AND h.due_at <= clock_timestamp()
                                    AND (h.lease_until IS NULL OR h.lease_until <= clock_timestamp())
                                    AND c.status = 'active'
                                    AND c.credential IS NOT NULL
                                  ORDER BY h.due_at ASC
                                  LIMIT 10"
                            ),
                            &[],
                        )
                        .await?;
                    Ok(rows
                        .into_iter()
                        .map(|r| DueGmailHeartbeat {
                            id: r.get("id"),
                            membership_id: r.get("membership_id"),
                            user_id: r.get("user_id"),
                            connection_id: r.get("connection_id"),
                            account_id: r.get("account_id"),
                            generation: r.get("generation"),
                            revision: r.get("revision"),
                            settings: r.get("settings"),
                            checkpoint: r.get("checkpoint"),
                            conn_generation: r.get("conn_generation"),
                            credential: r.get("credential"),
                        })
                        .collect())
                })
            },
        )
        .await
        .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    let gmail_base = std::env::var("GMAIL_API_BASE")
        .unwrap_or_else(|_| "https://gmail.googleapis.com/gmail/v1".to_string());

    for DueGmailHeartbeat {
        id: hb_id,
        membership_id,
        user_id,
        connection_id: conn_id,
        account_id,
        generation,
        revision,
        settings,
        checkpoint,
        conn_generation: conn_gen,
        credential: stored_cred,
    } in heartbeats
    {
        let aad = integration_aad("connection", &ws_str, &conn_id.to_string(), conn_gen);
        let mut cred = match decrypt_credential_json(integration_keyring, &stored_cred, &aad) {
            Ok(c) => c,
            Err(err) => {
                warn!(workspace_id = %ws, heartbeat_id = %hb_id, error = %err, "gmail heartbeat credential decrypt failed");
                continue;
            }
        };

        let mut token = extract_access_token(&cred);
        if token_needs_refresh(extract_expires_at(&cred), Utc::now())
            && let Some(rt_tok) = extract_refresh_token(&cred)
            && let Ok(refreshed) = refresh_google_oauth_token(http, &rt_tok).await
        {
            if let Some(obj) = cred.as_object_mut() {
                obj.insert("accessToken".to_string(), json!(refreshed.access_token));
                if let Some(new_rt) = refreshed.refresh_token {
                    obj.insert("refreshToken".to_string(), json!(new_rt));
                }
                if let Some(exp) = refreshed.expires_at {
                    obj.insert("expiresAt".to_string(), json!(exp.to_rfc3339()));
                }
            }
            if let Ok(re_encrypted) = encrypt_credential_json(integration_keyring, &cred, &aad) {
                let _ = rt
                    .transaction(
                        &ws_str,
                        COMMON_COMPATIBILITY,
                        WorkspaceAccess::Shared,
                        move |tx| {
                            Box::pin(async move {
                                let conn_tbl = qualified(&tx.schema, "tf_google_connections");
                                tx.tx
                                    .execute(
                                        &format!(
                                            "UPDATE {conn_tbl} SET credential = $2 WHERE id = $1 AND generation = $3"
                                        ),
                                        &[&conn_id, &re_encrypted, &conn_gen],
                                    )
                                    .await?;
                                Ok(())
                            })
                        },
                    )
                    .await;
            }
            token = Some(refreshed.access_token);
        }

        let Some(access_token) = token else {
            continue;
        };

        let instructions = settings
            .get("instructions")
            .and_then(Value::as_str)
            .unwrap_or("Summarize important incoming messages.")
            .to_string();
        let start_history_id = checkpoint
            .get("historyId")
            .and_then(Value::as_str)
            .map(ToString::to_string);

        let mut message_ids = Vec::new();
        let mut next_history_id = start_history_id.clone();

        if let Some(hid) = &start_history_id {
            let hist_url = format!("{}/users/me/history", gmail_base.trim_end_matches('/'));
            if let Ok(resp) = http
                .get(&hist_url)
                .bearer_auth(&access_token)
                .query(&[
                    ("startHistoryId", hid.as_str()),
                    ("historyTypes", "messageAdded"),
                    ("maxResults", "25"),
                ])
                .send()
                .await
                && resp.status().is_success()
                && let Ok(body) = resp.json::<Value>().await
            {
                let (ids, new_hid) = parse_gmail_history_message_ids(&body);
                message_ids = ids;
                if new_hid.is_some() {
                    next_history_id = new_hid;
                }
            }
        }

        if start_history_id.is_none() || message_ids.is_empty() {
            let list_url = format!("{}/users/me/messages", gmail_base.trim_end_matches('/'));
            if let Ok(resp) = http
                .get(&list_url)
                .bearer_auth(&access_token)
                .query(&[("maxResults", "10"), ("q", "in:inbox")])
                .send()
                .await
                && resp.status().is_success()
                && let Ok(body) = resp.json::<Value>().await
                && let Some(msgs) = body.get("messages").and_then(Value::as_array)
            {
                for m in msgs {
                    if let Some(id) = m.get("id").and_then(Value::as_str) {
                        message_ids.push(id.to_string());
                    }
                }
            }
        }

        let mut fetched_messages: Vec<(String, Value)> = Vec::new();
        for mid in message_ids.into_iter().take(15) {
            let msg_url = format!(
                "{}/users/me/messages/{mid}",
                gmail_base.trim_end_matches('/')
            );
            if let Ok(resp) = http
                .get(&msg_url)
                .bearer_auth(&access_token)
                .query(&[("format", "full")])
                .send()
                .await
                && resp.status().is_success()
                && let Ok(body) = resp.json::<Value>().await
            {
                if next_history_id.is_none() {
                    next_history_id = body
                        .get("historyId")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                }
                fetched_messages.push((mid, extract_gmail_message_summary(&body)));
            }
        }

        let next_checkpoint = match next_history_id {
            Some(hid) => json!({ "historyId": hid }),
            None => checkpoint.clone(),
        };

        let _ = rt
            .transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let hb_tbl = qualified(&tx.schema, "tf_google_heartbeats");
                        let items_tbl = qualified(&tx.schema, "tf_google_heartbeat_items");
                        let instr = truncate_chars(&instructions, 8000);
                        for (msg_id, msg_json) in fetched_messages {
                            tx.tx
                                .execute(
                                    &format!(
                                        "INSERT INTO {items_tbl}
                                            (id, heartbeat_id, membership_id, user_id, connection_id,
                                             account_id, generation, message_id, revision, instructions, message)
                                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
                                         ON CONFLICT (connection_id, account_id, message_id) DO NOTHING"
                                    ),
                                    &[
                                        &Uuid::new_v4(),
                                        &hb_id,
                                        &membership_id,
                                        &user_id,
                                        &conn_id,
                                        &account_id,
                                        &generation,
                                        &msg_id,
                                        &revision,
                                        &instr,
                                        &msg_json,
                                    ],
                                )
                                .await?;
                        }
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {hb_tbl}
                                        SET checkpoint = $2,
                                            due_at = clock_timestamp() + interval '5 minutes',
                                            lease_until = NULL,
                                            last_error = NULL
                                      WHERE id = $1"
                                ),
                                &[&hb_id, &next_checkpoint],
                            )
                            .await?;
                        Ok(())
                    })
                },
            )
            .await;
    }

    Ok(())
}

pub fn parse_mcp_jsonrpc_response(content_type: &str, body: &str) -> Result<Value, String> {
    if content_type.contains("text/event-stream") {
        let mut last_json = None;
        for line in body.lines() {
            let trimmed = line.trim();
            if let Some(data) = trimmed.strip_prefix("data:") {
                let data = data.trim();
                if !data.is_empty()
                    && data != "[DONE]"
                    && let Ok(val) = serde_json::from_str::<Value>(data)
                    && (val.get("result").is_some() || val.get("error").is_some())
                {
                    last_json = Some(val);
                }
            }
        }
        last_json.ok_or_else(|| "mcp-sse-empty-response".to_string())
    } else {
        serde_json::from_str(body).map_err(|e| format!("mcp-json-parse:{e}"))
    }
}

pub fn parse_mcp_tools_list(response: &Value) -> Result<Vec<DiscoveredMcpTool>, String> {
    if let Some(err) = response.get("error") {
        return Err(format!("mcp-rpc-error:{err}"));
    }
    let tools = response
        .get("result")
        .and_then(|r| r.get("tools"))
        .and_then(Value::as_array)
        .ok_or_else(|| "mcp-tools-list-missing".to_string())?;
    let mut out = Vec::with_capacity(tools.len());
    for tool in tools {
        let Some(name) = tool.get("name").and_then(Value::as_str) else {
            continue;
        };
        if name.trim().is_empty() {
            continue;
        }
        let description = tool
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let input_schema = tool
            .get("inputSchema")
            .cloned()
            .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
        let canonical = serde_json::to_vec(&json!({
            "name": name,
            "description": description,
            "inputSchema": input_schema,
        }))
        .unwrap_or_default();
        let revision = sha256_hex(&canonical);
        out.push(DiscoveredMcpTool {
            name: name.to_string(),
            description,
            input_schema,
            revision,
        });
    }
    Ok(out)
}

async fn send_mcp_jsonrpc(
    http: &reqwest::Client,
    endpoint: &str,
    headers: &HeaderMap,
    session_id: Option<&str>,
    body: &Value,
) -> Result<(Value, Option<String>), String> {
    let mut req = http
        .post(endpoint)
        .headers(headers.clone())
        .header(CONTENT_TYPE, "application/json")
        .header(ACCEPT, "application/json, text/event-stream")
        .json(body);
    if let Some(sid) = session_id {
        req = req.header("Mcp-Session-Id", sid);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("mcp-http-network:{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("mcp-http-{}", resp.status().as_u16()));
    }
    let next_session = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);
    let ct = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_string();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("mcp-http-body:{e}"))?;
    let parsed = parse_mcp_jsonrpc_response(&ct, &text)?;
    Ok((parsed, next_session))
}

pub async fn discover_workspace_mcp(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    integration_keyring: Option<&Keyring>,
    input: &WorkspaceMcpDiscoveryInput,
) -> Result<(), IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let server = parse_uuid("serverId", &input.server_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let conn = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_mcp_connections");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT endpoint, auth_method, secret_version, credential, lifecycle
                                   FROM {tbl}
                                  WHERE id = $1"
                            ),
                            &[&server],
                        )
                        .await?;
                    Ok(row.map(|r| {
                        (
                            r.get::<_, String>("endpoint"),
                            r.get::<_, String>("auth_method"),
                            r.get::<_, i32>("secret_version"),
                            r.get::<_, Option<Value>>("credential"),
                            r.get::<_, String>("lifecycle"),
                        )
                    }))
                })
            },
        )
        .await
        .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    let Some((endpoint, auth_method, secret_version, stored_cred, lifecycle)) = conn else {
        return Ok(());
    };
    if matches!(lifecycle.as_str(), "deleted" | "disabled" | "disconnected") {
        return Ok(());
    }

    let mut headers = HeaderMap::new();
    if auth_method != "none"
        && let Some(cred_val) = stored_cred
    {
        let aad = integration_aad("connection", &ws_str, &server.to_string(), secret_version);
        if let Ok(cred) = decrypt_credential_json(integration_keyring, &cred_val, &aad) {
            if let Some(tok) = extract_access_token(&cred)
                && let Ok(val) = HeaderValue::from_str(&format!("Bearer {tok}"))
            {
                headers.insert(AUTHORIZATION, val);
            }
            if let Some(hdrs) = cred.get("headers").and_then(Value::as_object) {
                for (k, v) in hdrs {
                    if let (Some(vs), Ok(hn)) = (v.as_str(), HeaderName::from_bytes(k.as_bytes()))
                        && let Ok(hv) = HeaderValue::from_str(vs)
                    {
                        headers.insert(hn, hv);
                    }
                }
            }
        }
    }

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": { "name": "tulipfarm-worker", "version": "1.0.0" }
        }
    });
    let (_, session_id) = send_mcp_jsonrpc(http, &endpoint, &headers, None, &init_req)
        .await
        .map_err(IntegrationActivityError::External)?;

    let list_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list",
        "params": {}
    });
    let (tools_resp, _) =
        send_mcp_jsonrpc(http, &endpoint, &headers, session_id.as_deref(), &list_req)
            .await
            .map_err(IntegrationActivityError::External)?;
    let discovered =
        parse_mcp_tools_list(&tools_resp).map_err(IntegrationActivityError::External)?;
    let tool_count = discovered.len();

    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let rev_tbl = qualified(&tx.schema, "tf_mcp_tool_revisions");
                let pol_tbl = qualified(&tx.schema, "tf_mcp_tool_policies");
                let conn_tbl = qualified(&tx.schema, "tf_mcp_connections");

                let mut seen_names: Vec<String> = Vec::with_capacity(discovered.len());
                for tool in discovered {
                    let tool_json = json!({
                        "name": tool.name,
                        "description": tool.description,
                        "inputSchema": tool.input_schema,
                    });
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {rev_tbl} (connection_id, name, revision, tool)
                                 VALUES ($1, $2, $3, $4)
                                 ON CONFLICT (connection_id, name, revision) DO NOTHING"
                            ),
                            &[&server, &tool.name, &tool.revision, &tool_json],
                        )
                        .await?;
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {pol_tbl} (connection_id, name, discovered_revision, present)
                                 VALUES ($1, $2, $3, true)
                                 ON CONFLICT (connection_id, name)
                                 DO UPDATE SET discovered_revision = EXCLUDED.discovered_revision,
                                               present = true,
                                               policy_version = {pol_tbl}.policy_version + 1"
                            ),
                            &[&server, &tool.name, &tool.revision],
                        )
                        .await?;
                    seen_names.push(tool.name);
                }

                if seen_names.is_empty() {
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {pol_tbl} SET present = false WHERE connection_id = $1"
                            ),
                            &[&server],
                        )
                        .await?;
                } else {
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {pol_tbl}
                                    SET present = false
                                  WHERE connection_id = $1 AND NOT (name = ANY($2))"
                            ),
                            &[&server, &seen_names],
                        )
                        .await?;
                }

                tx.tx
                    .execute(
                        &format!("UPDATE {conn_tbl} SET version = version + 1 WHERE id = $1"),
                        &[&server],
                    )
                    .await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    info!(workspace_id = %ws, server_id = %server, tools = tool_count, "workspace MCP discovery completed");
    Ok(())
}

pub fn validate_skill_relative_path(path: &str) -> bool {
    if path.is_empty() || path.starts_with('/') || path.contains('\\') || path.contains('\0') {
        return false;
    }
    !path
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
}

pub fn validate_skill_manifest(
    name: &str,
    description: &str,
    instructions: &str,
    files: BTreeMap<String, Vec<u8>>,
) -> Result<ValidatedSkillPackage, String> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() || trimmed_name.len() > 128 {
        return Err("invalid-skill-name".to_string());
    }
    let trimmed_instructions = instructions.trim();
    if trimmed_instructions.is_empty()
        || trimmed_instructions.chars().count() > MAX_SKILL_INSTRUCTIONS_CHARS
    {
        return Err("invalid-skill-instructions".to_string());
    }
    let mut digest_input = Vec::new();
    digest_input.extend_from_slice(trimmed_name.as_bytes());
    digest_input.push(0);
    digest_input.extend_from_slice(trimmed_instructions.as_bytes());
    for (path, bytes) in &files {
        if !validate_skill_relative_path(path) {
            return Err(format!("unsafe-skill-path:{path}"));
        }
        if bytes.len() > MAX_SKILL_FILE_BYTES {
            return Err(format!("skill-file-too-large:{path}"));
        }
        digest_input.push(0);
        digest_input.extend_from_slice(path.as_bytes());
        digest_input.push(0);
        digest_input.extend_from_slice(bytes);
    }
    let package_digest = sha256_hex(&digest_input);
    Ok(ValidatedSkillPackage {
        name: trimmed_name.to_string(),
        description: truncate_chars(description.trim(), 512),
        instructions: trimmed_instructions.to_string(),
        files,
        package_digest,
    })
}

pub async fn prepare_skill_import(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    input: &SkillImportInput,
) -> Result<(), IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let import_id = parse_uuid("importId", &input.import_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let claimed = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_skill_imports");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT membership_id, input, sources
                                   FROM {tbl}
                                  WHERE id = $1
                                    AND status IN ('pending', 'preparing')
                                    AND expires_at > clock_timestamp()
                                  FOR UPDATE SKIP LOCKED"
                            ),
                            &[&import_id],
                        )
                        .await?;
                    let Some(row) = row else {
                        return Ok(None);
                    };
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {tbl}
                                    SET status = 'preparing', started_at = COALESCE(started_at, clock_timestamp())
                                  WHERE id = $1"
                            ),
                            &[&import_id],
                        )
                        .await?;
                    Ok(Some((
                        row.get::<_, Uuid>("membership_id"),
                        row.get::<_, Value>("input"),
                        row.get::<_, Value>("sources"),
                    )))
                })
            },
        )
        .await
        .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    let Some((membership_id, import_input, sources)) = claimed else {
        return Ok(());
    };

    let mut files = BTreeMap::new();
    let mut name = import_input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Imported Skill")
        .to_string();
    let mut description = import_input
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut instructions = import_input
        .get("instructions")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    if let Some(inline_files) = import_input.get("files").and_then(Value::as_object) {
        for (path, content) in inline_files {
            if let Some(s) = content.as_str() {
                files.insert(path.clone(), s.as_bytes().to_vec());
            }
        }
    }

    if instructions.trim().is_empty()
        && let Some(raw_url) = import_input.get("url").and_then(Value::as_str)
        && let Ok(parsed) = url::Url::parse(raw_url)
        && matches!(parsed.scheme(), "https" | "http")
        && let Ok(resp) = http.get(parsed.as_str()).send().await
        && resp.status().is_success()
        && let Ok(text) = resp.text().await
    {
        if let Ok(manifest) = serde_json::from_str::<Value>(&text) {
            if let Some(n) = manifest.get("name").and_then(Value::as_str) {
                name = n.to_string();
            }
            if let Some(d) = manifest.get("description").and_then(Value::as_str) {
                description = d.to_string();
            }
            if let Some(i) = manifest.get("instructions").and_then(Value::as_str) {
                instructions = i.to_string();
            }
        } else {
            instructions = text.clone();
            files.insert("SKILL.md".to_string(), text.into_bytes());
        }
    }

    if instructions.trim().is_empty()
        && let Some(skill_md) = files.get("SKILL.md")
        && let Ok(text) = String::from_utf8(skill_md.clone())
    {
        instructions = text;
    }

    let validated = validate_skill_manifest(&name, &description, &instructions, files);

    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let imports_tbl = qualified(&tx.schema, "tf_skill_imports");
                let pkg_tbl = qualified(&tx.schema, "tf_skill_packages");
                let obj_tbl = qualified(&tx.schema, "tf_skill_package_objects");
                let files_tbl = qualified(&tx.schema, "tf_skill_package_files");

                match validated {
                    Ok(pkg) => {
                        let pkg_id = Uuid::new_v4();
                        let manifest = json!({
                            "name": pkg.name,
                            "description": pkg.description,
                            "fileCount": pkg.files.len(),
                        });
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {pkg_tbl}
                                        (id, membership_id, digest, manifest, instructions, sources, ready)
                                     VALUES ($1, $2, $3, $4, $5, $6, true)"
                                ),
                                &[
                                    &pkg_id,
                                    &membership_id,
                                    &pkg.package_digest,
                                    &manifest,
                                    &pkg.instructions,
                                    &sources,
                                ],
                            )
                            .await?;

                        for (path, bytes) in &pkg.files {
                            let file_digest = sha256_hex(bytes);
                            let byte_len = bytes.len() as i32;
                            let _ = tx
                                .tx
                                .execute(
                                    &format!(
                                        "INSERT INTO {obj_tbl} (digest, bytes)
                                         VALUES ($1, $2)
                                         ON CONFLICT (digest) DO NOTHING"
                                    ),
                                    &[&file_digest, &byte_len],
                                )
                                .await;
                            let _ = tx
                                .tx
                                .execute(
                                    &format!(
                                        "INSERT INTO {files_tbl} (package_id, path, digest)
                                         VALUES ($1, $2, $3)
                                         ON CONFLICT (package_id, path) DO NOTHING"
                                    ),
                                    &[&pkg_id, path, &file_digest],
                                )
                                .await;
                        }

                        let candidates = json!([{
                            "packageId": pkg_id.to_string(),
                            "name": pkg.name,
                            "description": pkg.description,
                            "digest": pkg.package_digest,
                        }]);
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {imports_tbl}
                                        SET status = 'ready',
                                            digest = $2,
                                            candidates = $3,
                                            error = NULL
                                      WHERE id = $1"
                                ),
                                &[&import_id, &pkg.package_digest, &candidates],
                            )
                            .await?;
                    }
                    Err(reason) => {
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {imports_tbl}
                                        SET status = 'failed', error = $2
                                      WHERE id = $1"
                                ),
                                &[&import_id, &reason],
                            )
                            .await?;
                    }
                }
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    info!(workspace_id = %ws, import_id = %import_id, "prepareSkillImport completed");
    Ok(())
}

pub fn estimate_conversation_tokens(messages: &[(String, String)]) -> usize {
    messages
        .iter()
        .map(|(role, text)| (role.len() + text.len()).div_ceil(4).max(1))
        .sum()
}

pub fn build_compaction_summary(
    messages: &[(String, String)],
    keep_tail: usize,
) -> Option<(String, usize)> {
    if messages.len() <= keep_tail {
        return None;
    }
    let cover_count = messages.len() - keep_tail;
    let mut lines = Vec::new();
    for (idx, (role, text)) in messages[..cover_count].iter().enumerate() {
        let excerpt = truncate_chars(text.trim(), 240);
        if !excerpt.is_empty() {
            lines.push(format!("{}. [{}] {}", idx + 1, role, excerpt));
        }
    }
    if lines.is_empty() {
        return None;
    }
    let summary = format!(
        "Compacted conversation summary ({cover_count} messages):\n{}",
        lines.join("\n")
    );
    Some((truncate_chars(&summary, 16_000), cover_count))
}

pub async fn process_conversation_maintenance(
    runtime: Option<&WorkspaceRuntime>,
    input: &ConversationMaintenanceInput,
) -> Result<(), IntegrationActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let conv_id = parse_uuid("conversationId", &input.conversation_id)?;
    let Some(rt) = runtime else {
        return Err(IntegrationActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let maint_tbl = qualified(&tx.schema, "tf_conversation_maintenance");
                let msgs_tbl = qualified(&tx.schema, "tf_conversation_messages");
                let parts_tbl = qualified(&tx.schema, "tf_conversation_parts");
                let turns_tbl = qualified(&tx.schema, "tf_conversation_turns");
                let comp_tbl = qualified(&tx.schema, "tf_conversation_compactions");
                let sum_tbl = qualified(&tx.schema, "tf_conversation_working_summaries");

                let maint_row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id, previous_compaction_id
                               FROM {maint_tbl}
                              WHERE conversation_id = $1
                                AND state IN ('queued', 'running')
                                AND (lease_until IS NULL OR lease_until <= clock_timestamp())
                              ORDER BY generation DESC
                              LIMIT 1
                              FOR UPDATE SKIP LOCKED"
                        ),
                        &[&conv_id],
                    )
                    .await?;

                let Some(maint_row) = maint_row else {
                    let _ = tx
                        .tx
                        .execute(
                            &format!(
                                "DELETE FROM {maint_tbl}
                                  WHERE conversation_id = $1
                                    AND state IN ('stale', 'ready')
                                    AND next_attempt_at < clock_timestamp() - interval '7 days'"
                            ),
                            &[&conv_id],
                        )
                        .await;
                    return Ok(());
                };

                let maint_id: Uuid = maint_row.get("id");
                let prev_comp_id: Option<Uuid> = maint_row.get("previous_compaction_id");

                tx.tx
                    .execute(
                        &format!(
                            "UPDATE {maint_tbl}
                                SET state = 'running',
                                    attempts = attempts + 1,
                                    lease_until = clock_timestamp() + interval '5 minutes'
                              WHERE id = $1"
                        ),
                        &[&maint_id],
                    )
                    .await?;

                let msg_rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT m.role, p.content
                               FROM {msgs_tbl} m
                               JOIN {parts_tbl} p ON p.message_id = m.id
                              WHERE m.conversation_id = $1
                              ORDER BY m.created_at ASC, p.ordinal ASC"
                        ),
                        &[&conv_id],
                    )
                    .await
                    .unwrap_or_default();

                let messages: Vec<(String, String)> = msg_rows
                    .into_iter()
                    .filter_map(|r| {
                        let role: String = r.get("role");
                        let content: Value = r.get("content");
                        let text = content
                            .get("text")
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                            .or_else(|| content.as_str().map(ToString::to_string))?;
                        Some((role, text))
                    })
                    .collect();

                let before_tokens = estimate_conversation_tokens(&messages) as i32;
                let latest_turn: Option<Uuid> = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id FROM {turns_tbl}
                              WHERE conversation_id = $1
                              ORDER BY created_at DESC LIMIT 1"
                        ),
                        &[&conv_id],
                    )
                    .await
                    .ok()
                    .flatten()
                    .map(|r| r.get("id"));

                let mut compaction_id: Option<Uuid> = None;
                let mut covered_through: Option<i32> = None;

                if let Some(turn_id) = latest_turn {
                    let comp_id = Uuid::new_v4();
                    if before_tokens as usize >= COMPACTION_TOKEN_THRESHOLD
                        && let Some((summary_text, covered)) =
                            build_compaction_summary(&messages, 4)
                    {
                        let after_tokens = (summary_text.len().div_ceil(4)) as i32;
                        let covered_i32 = covered.max(1) as i32;
                        let inserted = tx
                            .tx
                            .execute(
                                &format!(
                                    "INSERT INTO {comp_tbl}
                                        (id, conversation_id, turn_id, trigger, state, previous_id,
                                         covered_through, policy_revision, before_tokens, after_tokens,
                                         window_tokens, trigger_percent, target_percent)
                                     VALUES ($1, $2, $3, 'automatic', 'compacted', $4, $5, 1, $6, $7, 128000, 80, 50)"
                                ),
                                &[
                                    &comp_id,
                                    &conv_id,
                                    &turn_id,
                                    &prev_comp_id,
                                    &covered_i32,
                                    &before_tokens,
                                    &after_tokens,
                                ],
                            )
                            .await;
                        if inserted.is_ok() {
                            let _ = tx
                                .tx
                                .execute(
                                    &format!(
                                        "INSERT INTO {sum_tbl} (compaction_id, conversation_id, summary)
                                         VALUES ($1, $2, $3)
                                         ON CONFLICT (compaction_id) DO NOTHING"
                                    ),
                                    &[&comp_id, &conv_id, &summary_text],
                                )
                                .await;
                            compaction_id = Some(comp_id);
                            covered_through = Some(covered_i32);
                        }
                    }
                }

                tx.tx
                    .execute(
                        &format!(
                            "UPDATE {maint_tbl}
                                SET state = 'ready',
                                    compaction_id = COALESCE($2, compaction_id),
                                    covered_through = COALESCE($3, covered_through),
                                    lease_until = NULL,
                                    error_code = NULL
                              WHERE id = $1"
                        ),
                        &[&maint_id, &compaction_id, &covered_through],
                    )
                    .await?;

                Ok(())
            })
        },
    )
    .await
    .map_err(|e| IntegrationActivityError::Storage(e.to_string()))?;

    info!(workspace_id = %ws, conversation_id = %conv_id, "conversation maintenance completed");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decrypt_slack_bot_token_uses_slack_aad_and_raw_token() {
        let hex_key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let kr = tulipfarm_keyring::parse_keyring("k1", hex_key, None).unwrap();
        let ws = "9f36e942-e410-41d2-b521-bc1f7382598e";
        let install_id = Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();
        let aad = json!(["slack", ws, install_id.to_string(), 1, "bot"])
            .to_string()
            .into_bytes();
        let envelope = tulipfarm_keyring::encrypt_compact(&kr, "xoxb-live-token", &aad).unwrap();
        let stored = serde_json::to_value(&envelope).unwrap();
        let token = decrypt_slack_bot_token(None, Some(&kr), ws, install_id, 1, &stored).unwrap();
        assert_eq!(token, "xoxb-live-token");
    }

    #[test]
    fn integration_inputs_roundtrip_camel_case() {
        let rec = RebuildRecommendationsInput {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            user_id: Some("00000000-0000-0000-0000-000000000002".to_string()),
        };
        let json = serde_json::to_string(&rec).unwrap();
        assert!(json.contains("\"workspaceId\""));
        assert!(json.contains("\"userId\""));

        let mcp = WorkspaceMcpDiscoveryInput {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            server_id: "00000000-0000-0000-0000-000000000003".to_string(),
        };
        let mcp_json = serde_json::to_string(&mcp).unwrap();
        assert!(mcp_json.contains("\"serverId\""));
    }

    #[test]
    fn builds_contextual_recommendations_and_deterministic_fingerprint() {
        let mid = Uuid::parse_str("11111111-2222-4333-8444-555555555555").unwrap();
        let signals = WorkspaceRecommendationSignals {
            table_count: 0,
            agent_count: 0,
            knowledge_source_count: 0,
            conversation_count: 2,
            has_google: true,
            has_github: true,
            has_slack: true,
        };
        let items = build_recommendation_items(&signals);
        assert_eq!(items.len(), 5);
        assert_eq!(items[0]["kind"], "onboarding");
        assert_eq!(items[2]["brands"][0], "gmail");
        assert_eq!(items[3]["brands"][0], "github");
        assert_eq!(items[4]["brands"][0], "slack");

        let fp1 = fingerprint_recommendation_signals(mid, &signals);
        let fp2 = fingerprint_recommendation_signals(mid, &signals);
        assert_eq!(fp1.len(), 64);
        assert_eq!(fp1, fp2);
    }

    #[test]
    fn parses_mcp_json_and_sse_discovery_responses() {
        let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"search_docs\",\"description\":\"Search docs\",\"inputSchema\":{\"type\":\"object\"}}]}}\n\n";
        let resp = parse_mcp_jsonrpc_response("text/event-stream", sse).unwrap();
        let tools = parse_mcp_tools_list(&resp).unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "search_docs");
        assert_eq!(tools[0].revision.len(), 64);

        let err_resp = parse_mcp_jsonrpc_response(
            "application/json",
            r#"{"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"not found"}}"#,
        )
        .unwrap();
        assert!(parse_mcp_tools_list(&err_resp).is_err());
    }

    #[test]
    fn parses_slack_files_and_gmail_history_payloads() {
        let slack_event = json!({
            "event": {
                "channel": "D123",
                "ts": "1717200000.000100",
                "files": [
                    {
                        "id": "F01",
                        "name": "report.pdf",
                        "mimetype": "application/pdf",
                        "url_private_download": "https://files.slack.com/files-pri/T1-F01/download/report.pdf"
                    }
                ]
            }
        });
        let files = extract_slack_event_files(&slack_event);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].0, "F01");
        assert_eq!(files[0].1, "report.pdf");

        let history = json!({
            "historyId": "9001",
            "history": [
                { "messagesAdded": [{ "message": { "id": "m1" } }, { "message": { "id": "m2" } }] },
                { "messagesAdded": [{ "message": { "id": "m1" } }] }
            ]
        });
        let (ids, next_hid) = parse_gmail_history_message_ids(&history);
        assert_eq!(ids, vec!["m1", "m2"]);
        assert_eq!(next_hid.as_deref(), Some("9001"));

        let decoded = decode_gmail_base64url("SGVsbG8gd29ybGQ").unwrap();
        assert_eq!(decoded, "Hello world");
    }

    #[test]
    fn validates_skill_manifest_paths_and_conversation_compaction() {
        assert!(validate_skill_relative_path("SKILL.md"));
        assert!(validate_skill_relative_path("scripts/check.py"));
        assert!(!validate_skill_relative_path("../escape.sh"));
        assert!(!validate_skill_relative_path("/etc/passwd"));

        let mut files = BTreeMap::new();
        files.insert("SKILL.md".to_string(), b"# Skill\nDo work.".to_vec());
        let pkg = validate_skill_manifest("my-skill", "Desc", "Run steps", files).unwrap();
        assert_eq!(pkg.package_digest.len(), 64);

        let msgs: Vec<(String, String)> = (0..8)
            .map(|i| ("user".to_string(), format!("Message {i} content")))
            .collect();
        let (summary, covered) = build_compaction_summary(&msgs, 4).unwrap();
        assert_eq!(covered, 4);
        assert!(summary.contains("Compacted conversation summary (4 messages):"));
        assert!(estimate_conversation_tokens(&msgs) > 0);
    }
}
