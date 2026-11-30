use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use chrono::{DateTime, Utc};
use regex::Regex;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tracing::{info, warn};
use tulipfarm_keyring::Keyring;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

use crate::activities::credentials::{
    decrypt_credential_json, encrypt_credential_json, extract_access_token, extract_expires_at,
    extract_refresh_token, integration_aad, parse_retry_after_seconds,
    refresh_atlassian_oauth_token, refresh_google_oauth_token, token_needs_refresh,
};
use crate::activities::knowledge_sync::{
    KnowledgeSyncError, ProviderKnowledgeWork, knowledge_retry_backoff_seconds, validate_uuid_field,
};

const MAX_ORIGINAL_BYTES: usize = 1024 * 1024;
const DEFAULT_GOOGLE_PAGE_SIZE: usize = 25;
const DEFAULT_GITHUB_PAGE_SIZE: usize = 25;
const DEFAULT_ATLASSIAN_PAGE_SIZE: usize = 25;
const DEFAULT_SLACK_PAGE_SIZE: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderSyncOutcome {
    Completed {
        next_cursor: Option<Value>,
        has_more: bool,
        synced_items: usize,
    },
    RateLimited {
        retry_after_secs: i64,
    },
    InvalidCursor,
    CredentialRevoked(String),
    Failed(String),
}

#[derive(Debug, Clone)]
struct ClaimedProviderSource {
    source_id: Uuid,
    owner_membership_id: Option<Uuid>,
    binding: Value,
    selection: Value,
    generation: i32,
    reconciliation: i32,
    cursor: Option<Value>,
    lease_token: Uuid,
    product: Option<String>,
}

#[derive(Debug, Clone)]
pub struct FetchedProviderItem {
    pub native_id: String,
    pub source_revision: String,
    pub title: String,
    pub canonical_url: Option<String>,
    pub markdown: String,
    pub media_type: String,
    pub filename: String,
    pub extra_key: Option<String>,
    pub item_kind: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleDriveFile {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    #[serde(default)]
    pub modified_time: Option<String>,
    #[serde(default)]
    pub web_view_link: Option<String>,
    #[serde(default)]
    pub md5_checksum: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleDriveListResponse {
    #[serde(default)]
    pub files: Vec<GoogleDriveFile>,
    #[serde(default)]
    pub next_page_token: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GithubIssueItem {
    pub id: i64,
    pub number: i64,
    pub title: String,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub html_url: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub user: Option<GithubUser>,
    #[serde(default)]
    pub labels: Vec<GithubLabel>,
    #[serde(default)]
    pub pull_request: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GithubUser {
    pub login: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GithubLabel {
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCursor {
    #[serde(default)]
    pub page_token: Option<String>,
    #[serde(default)]
    pub target_index: usize,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub page: u32,
}

fn source_table_name(provider: &str) -> Result<&'static str, KnowledgeSyncError> {
    match provider {
        "google" => Ok("tf_knowledge_google_sources"),
        "github" => Ok("tf_knowledge_github_sources"),
        "atlassian" => Ok("tf_knowledge_atlassian_sources"),
        "slack" => Ok("tf_knowledge_slack_sources"),
        _ => Err(KnowledgeSyncError::InvalidWork(format!(
            "unsupported provider: {provider}"
        ))),
    }
}

pub fn build_google_drive_query(selection: &Value) -> String {
    let kind = selection
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("my-drive");
    match kind {
        "drive-folder" => {
            if let Some(folder_id) = selection
                .get("folderId")
                .or_else(|| selection.get("folder_id"))
                .and_then(Value::as_str)
            {
                let escaped = folder_id.replace('\'', "\\'");
                return format!("'{escaped}' in parents and trashed = false");
            }
            "trashed = false".to_string()
        }
        _ => "trashed = false and mimeType != 'application/vnd.google-apps.folder'".to_string(),
    }
}

pub fn google_export_mime_type(mime_type: &str) -> Option<&'static str> {
    match mime_type {
        "application/vnd.google-apps.document" => Some("text/plain"),
        "application/vnd.google-apps.spreadsheet" => Some("text/csv"),
        "application/vnd.google-apps.presentation" => Some("text/plain"),
        _ => None,
    }
}

pub fn is_supported_google_download_mime(mime_type: &str) -> bool {
    mime_type.starts_with("text/")
        || mime_type == "application/json"
        || mime_type == "application/xml"
}

pub fn render_github_issue_markdown(repo_full_name: &str, item: &GithubIssueItem) -> String {
    let kind_label = if item.pull_request.is_some() {
        "Pull Request"
    } else {
        "Issue"
    };
    let state = item.state.as_deref().unwrap_or("open");
    let author = item
        .user
        .as_ref()
        .map(|u| u.login.as_str())
        .unwrap_or("unknown");
    let labels: Vec<&str> = item.labels.iter().map(|l| l.name.as_str()).collect();
    let mut out = format!("# {repo_full_name} #{}: {}\n\n", item.number, item.title);
    out.push_str(&format!("- Type: {kind_label}\n"));
    out.push_str(&format!("- State: {state}\n"));
    out.push_str(&format!("- Author: {author}\n"));
    if !labels.is_empty() {
        out.push_str(&format!("- Labels: {}\n", labels.join(", ")));
    }
    if let Some(url) = &item.html_url {
        out.push_str(&format!("- URL: {url}\n"));
    }
    if let Some(updated) = &item.updated_at {
        out.push_str(&format!("- Updated: {updated}\n"));
    }
    if let Some(body) = &item.body {
        let trimmed = body.trim();
        if !trimmed.is_empty() {
            out.push_str("\n## Description\n\n");
            out.push_str(trimmed);
            out.push('\n');
        }
    }
    out
}

pub fn decode_github_base64_content(encoded: &str) -> Option<String> {
    let compact: String = encoded.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = B64.decode(compact).ok()?;
    String::from_utf8(bytes).ok()
}

pub fn strip_confluence_xhtml(html: &str) -> String {
    let block_breaks = Regex::new(r"(?i)</(p|div|h[1-6]|li|tr|blockquote|pre)>|<br\s*/?>")
        .expect("valid block regex");
    let with_newlines = block_breaks.replace_all(html, "\n");
    let tags = Regex::new(r"<[^>]+>").expect("valid tag regex");
    let stripped = tags.replace_all(&with_newlines, "");
    let decoded = stripped
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ");
    let mut lines = Vec::new();
    for line in decoded.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            lines.push(trimmed.to_string());
        }
    }
    lines.join("\n\n")
}

pub fn extract_jira_adf_text(node: &Value) -> String {
    if let Some(s) = node.as_str() {
        return s.to_string();
    }
    let mut parts = Vec::new();
    if let Some(text) = node.get("text").and_then(Value::as_str) {
        parts.push(text.to_string());
    }
    if let Some(children) = node.get("content").and_then(Value::as_array) {
        let is_block = matches!(
            node.get("type").and_then(Value::as_str),
            Some("doc" | "paragraph" | "heading" | "bulletList" | "orderedList" | "listItem")
        );
        let child_parts: Vec<String> = children
            .iter()
            .map(extract_jira_adf_text)
            .filter(|s| !s.is_empty())
            .collect();
        if !child_parts.is_empty() {
            parts.push(child_parts.join(if is_block { "\n" } else { "" }));
        }
    }
    parts.join("")
}

pub fn render_jira_issue_markdown(
    issue: &Value,
    base_url: Option<&str>,
) -> Option<FetchedProviderItem> {
    let id = issue.get("id").and_then(Value::as_str)?;
    let key = issue.get("key").and_then(Value::as_str).unwrap_or(id);
    let fields = issue.get("fields").unwrap_or(&Value::Null);
    let summary = fields
        .get("summary")
        .and_then(Value::as_str)
        .unwrap_or("Untitled issue");
    let status = fields
        .get("status")
        .and_then(|s| s.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("Unknown");
    let updated = fields
        .get("updated")
        .and_then(Value::as_str)
        .unwrap_or("v1");
    let priority = fields
        .get("priority")
        .and_then(|p| p.get("name"))
        .and_then(Value::as_str);
    let assignee = fields
        .get("assignee")
        .and_then(|a| a.get("displayName"))
        .and_then(Value::as_str);
    let desc = fields
        .get("description")
        .map(extract_jira_adf_text)
        .unwrap_or_default();

    let mut md = format!("# {key}: {summary}\n\n- Status: {status}\n");
    if let Some(p) = priority {
        md.push_str(&format!("- Priority: {p}\n"));
    }
    if let Some(a) = assignee {
        md.push_str(&format!("- Assignee: {a}\n"));
    }
    md.push_str(&format!("- Updated: {updated}\n"));
    let trimmed_desc = desc.trim();
    if !trimmed_desc.is_empty() {
        md.push_str("\n## Description\n\n");
        md.push_str(trimmed_desc);
        md.push('\n');
    }

    let canonical_url = base_url.map(|u| format!("{}/browse/{key}", u.trim_end_matches('/')));
    let title = truncate_chars(&format!("{key}: {summary}"), 512);
    Some(FetchedProviderItem {
        native_id: format!("issue:{id}"),
        source_revision: truncate_chars(updated, 128),
        title,
        canonical_url,
        markdown: truncate_utf8(&md, MAX_ORIGINAL_BYTES),
        media_type: "text/markdown".to_string(),
        filename: format!("{key}.md"),
        extra_key: None,
        item_kind: Some("issue".to_string()),
    })
}

pub fn render_slack_messages_markdown(
    channel_title: &str,
    channel_id: &str,
    messages: &[Value],
) -> Option<String> {
    let mut lines = Vec::new();
    for msg in messages {
        let text = msg
            .get("text")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if text.is_empty() {
            continue;
        }
        let user = msg
            .get("user")
            .or_else(|| msg.get("username"))
            .or_else(|| msg.get("bot_id"))
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let ts = msg.get("ts").and_then(Value::as_str).unwrap_or("");
        lines.push(format!("**{user}** ({ts}): {text}"));
    }
    if lines.is_empty() {
        return None;
    }
    let body = format!(
        "# #{channel_title} ({channel_id})\n\n{}\n",
        lines.join("\n\n")
    );
    Some(truncate_utf8(&body, MAX_ORIGINAL_BYTES))
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return "Untitled".to_string();
    }
    trimmed.chars().take(max_chars).collect()
}

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

fn sha256_hex(input: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(input);
    hex::encode(h.finalize())
}

async fn claim_provider_source(
    runtime: &Arc<WorkspaceRuntime>,
    ws_str: &str,
    provider: &'static str,
    requested_source_id: Option<Uuid>,
) -> Result<Option<ClaimedProviderSource>, KnowledgeSyncError> {
    let table = source_table_name(provider)?;
    let lease_token = Uuid::new_v4();
    let is_atlassian = provider == "atlassian";

    runtime
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let provider_tbl = qualified(&tx.schema, table);
                    let sources_tbl = qualified(&tx.schema, "tf_knowledge_sources");
                    let product_col = if is_atlassian {
                        "ps.product"
                    } else {
                        "NULL::text AS product"
                    };

                    let row = if let Some(sid) = requested_source_id {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT ps.source_id, s.owner_membership_id, ps.binding, ps.selection,
                                            ps.generation, ps.reconciliation, ps.cursor, {product_col}
                                       FROM {provider_tbl} ps
                                       JOIN {sources_tbl} s ON s.id = ps.source_id
                                      WHERE ps.source_id = $1
                                        AND s.state = 'active'
                                        AND (ps.lease_token IS NULL OR ps.lease_until <= clock_timestamp())
                                        AND ps.next_attempt_at <= clock_timestamp()
                                      FOR UPDATE OF ps SKIP LOCKED"
                                ),
                                &[&sid],
                            )
                            .await?
                    } else {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT ps.source_id, s.owner_membership_id, ps.binding, ps.selection,
                                            ps.generation, ps.reconciliation, ps.cursor, {product_col}
                                       FROM {provider_tbl} ps
                                       JOIN {sources_tbl} s ON s.id = ps.source_id
                                      WHERE s.state = 'active'
                                        AND (ps.lease_token IS NULL OR ps.lease_until <= clock_timestamp())
                                        AND ps.next_attempt_at <= clock_timestamp()
                                      ORDER BY ps.next_attempt_at ASC, ps.source_id ASC
                                      LIMIT 1
                                      FOR UPDATE OF ps SKIP LOCKED"
                                ),
                                &[],
                            )
                            .await?
                    };

                    let Some(row) = row else {
                        return Ok(None);
                    };

                    let source_id: Uuid = row.get("source_id");
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {provider_tbl}
                                    SET lease_token = $2,
                                        lease_until = clock_timestamp() + interval '15 minutes',
                                        sync_state = 'syncing'
                                  WHERE source_id = $1"
                            ),
                            &[&source_id, &lease_token],
                        )
                        .await?;

                    Ok(Some(ClaimedProviderSource {
                        source_id,
                        owner_membership_id: row.get("owner_membership_id"),
                        binding: row.get("binding"),
                        selection: row.get("selection"),
                        generation: row.get("generation"),
                        reconciliation: row.get("reconciliation"),
                        cursor: row.get("cursor"),
                        lease_token,
                        product: row.get("product"),
                    }))
                })
            },
        )
        .await
        .map_err(|e| KnowledgeSyncError::Unavailable(e.to_string()))
}

async fn finish_provider_source(
    runtime: &Arc<WorkspaceRuntime>,
    ws_str: &str,
    provider: &'static str,
    claim: &ClaimedProviderSource,
    outcome: &ProviderSyncOutcome,
) -> Result<(), KnowledgeSyncError> {
    let table = source_table_name(provider)?;
    let source_id = claim.source_id;
    let lease_token = claim.lease_token;
    let outcome = outcome.clone();
    let generation = claim.generation;

    runtime
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let provider_tbl = qualified(&tx.schema, table);
                    let sources_tbl = qualified(&tx.schema, "tf_knowledge_sources");
                    match outcome {
                        ProviderSyncOutcome::Completed {
                            next_cursor,
                            has_more,
                            ..
                        } => {
                            let state = if has_more { "pending" } else { "ready" };
                            let delay_secs: i64 = if has_more { 2 } else { 900 };
                            tx.tx
                                .execute(
                                    &format!(
                                        "UPDATE {provider_tbl}
                                            SET cursor = $3,
                                                sync_state = $4,
                                                failure = NULL,
                                                lease_token = NULL,
                                                lease_until = NULL,
                                                next_attempt_at = clock_timestamp() + ($5::bigint * interval '1 second')
                                          WHERE source_id = $1 AND lease_token = $2"
                                    ),
                                    &[&source_id, &lease_token, &next_cursor, &state, &delay_secs],
                                )
                                .await?;
                        }
                        ProviderSyncOutcome::RateLimited { retry_after_secs } => {
                            let delay = retry_after_secs.clamp(5, 3600);
                            tx.tx
                                .execute(
                                    &format!(
                                        "UPDATE {provider_tbl}
                                            SET sync_state = 'pending',
                                                failure = 'rate-limited',
                                                lease_token = NULL,
                                                lease_until = NULL,
                                                next_attempt_at = clock_timestamp() + ($3::bigint * interval '1 second')
                                          WHERE source_id = $1 AND lease_token = $2"
                                    ),
                                    &[&source_id, &lease_token, &delay],
                                )
                                .await?;
                        }
                        ProviderSyncOutcome::InvalidCursor => {
                            tx.tx
                                .execute(
                                    &format!(
                                        "UPDATE {provider_tbl}
                                            SET cursor = NULL,
                                                reconciliation = reconciliation + 1,
                                                sync_state = 'pending',
                                                failure = NULL,
                                                lease_token = NULL,
                                                lease_until = NULL,
                                                next_attempt_at = clock_timestamp() + interval '5 seconds'
                                          WHERE source_id = $1 AND lease_token = $2"
                                    ),
                                    &[&source_id, &lease_token],
                                )
                                .await?;
                        }
                        ProviderSyncOutcome::CredentialRevoked(reason) => {
                            let truncated = truncate_chars(&reason, 120);
                            tx.tx
                                .execute(
                                    &format!(
                                        "UPDATE {sources_tbl}
                                            SET access_epoch = access_epoch + 1
                                          WHERE id = $1"
                                    ),
                                    &[&source_id],
                                )
                                .await?;
                            tx.tx
                                .execute(
                                    &format!(
                                        "UPDATE {provider_tbl}
                                            SET sync_state = 'failed',
                                                failure = $3,
                                                lease_token = NULL,
                                                lease_until = NULL,
                                                next_attempt_at = clock_timestamp() + interval '1 hour'
                                          WHERE source_id = $1 AND lease_token = $2"
                                    ),
                                    &[&source_id, &lease_token, &truncated],
                                )
                                .await?;
                        }
                        ProviderSyncOutcome::Failed(reason) => {
                            let backoff = knowledge_retry_backoff_seconds(generation.max(1));
                            let truncated = truncate_chars(&reason, 120);
                            tx.tx
                                .execute(
                                    &format!(
                                        "UPDATE {provider_tbl}
                                            SET sync_state = 'failed',
                                                failure = $3,
                                                lease_token = NULL,
                                                lease_until = NULL,
                                                generation = generation + 1,
                                                next_attempt_at = clock_timestamp() + ($4::bigint * interval '1 second')
                                          WHERE source_id = $1 AND lease_token = $2"
                                    ),
                                    &[&source_id, &lease_token, &truncated, &backoff],
                                )
                                .await?;
                        }
                    }
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| KnowledgeSyncError::Unavailable(e.to_string()))
}

async fn upsert_provider_item(
    runtime: &Arc<WorkspaceRuntime>,
    ws_str: &str,
    provider: &'static str,
    claim: &ClaimedProviderSource,
    item: &FetchedProviderItem,
) -> Result<bool, KnowledgeSyncError> {
    if item.markdown.trim().is_empty() {
        return Ok(false);
    }
    let source_id = claim.source_id;
    let seen_generation = claim.reconciliation.max(1);
    let item = item.clone();
    let fingerprint = sha256_hex(item.markdown.as_bytes());
    let orig_bytes = (item.markdown.len() as i32).clamp(1, MAX_ORIGINAL_BYTES as i32);

    runtime
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let docs_tbl = qualified(&tx.schema, "tf_knowledge_documents");
                    let revs_tbl = qualified(&tx.schema, "tf_knowledge_revisions");
                    let work_tbl = qualified(&tx.schema, "tf_knowledge_work");

                    let doc_id: Uuid = tx
                        .tx
                        .query_one(
                            &format!(
                                "INSERT INTO {docs_tbl} (id, source_id, native_id)
                                 VALUES ($1, $2, $3)
                                 ON CONFLICT (source_id, native_id)
                                 DO UPDATE SET tombstoned_at = NULL, retain_until = NULL
                                 RETURNING id"
                            ),
                            &[&Uuid::new_v4(), &source_id, &item.native_id],
                        )
                        .await?
                        .get("id");

                    let existing_rev = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {revs_tbl}
                                  WHERE document_id = $1 AND source_revision = $2"
                            ),
                            &[&doc_id, &item.source_revision],
                        )
                        .await?;

                    let mut inserted = false;
                    let revision_id = if let Some(row) = existing_rev {
                        row.get::<_, Uuid>("id")
                    } else {
                        let rev_id = Uuid::new_v4();
                        let original_meta = json!({
                            "provider": provider,
                            "mediaType": item.media_type,
                            "filename": item.filename,
                        });
                        let parser_profile = json!({ "version": 1, "provider": provider });
                        let sources_meta = json!([format!("{provider}:{}", item.native_id)]);
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {revs_tbl}
                                        (id, document_id, source_revision, title, canonical_url,
                                         original, original_bytes, parser_profile, sources, fingerprint)
                                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)"
                                ),
                                &[
                                    &rev_id,
                                    &doc_id,
                                    &item.source_revision,
                                    &truncate_chars(&item.title, 512),
                                    &item.canonical_url,
                                    &original_meta,
                                    &orig_bytes,
                                    &parser_profile,
                                    &sources_meta,
                                    &fingerprint,
                                ],
                            )
                            .await?;

                        match provider {
                            "google" => {
                                let orig_tbl =
                                    qualified(&tx.schema, "tf_knowledge_google_originals");
                                let bytes = item.markdown.as_bytes().to_vec();
                                tx.tx
                                    .execute(
                                        &format!(
                                            "INSERT INTO {orig_tbl}
                                                (revision_id, bytes, filename, media_type, normalized_content)
                                             VALUES ($1, $2, $3, $4, $5)
                                             ON CONFLICT (revision_id) DO NOTHING"
                                        ),
                                        &[
                                            &rev_id,
                                            &bytes,
                                            &truncate_chars(&item.filename, 2048),
                                            &item.media_type,
                                            &item.markdown,
                                        ],
                                    )
                                    .await?;
                            }
                            "github" => {
                                let orig_tbl =
                                    qualified(&tx.schema, "tf_knowledge_github_originals");
                                tx.tx
                                    .execute(
                                        &format!(
                                            "INSERT INTO {orig_tbl} (revision_id, markdown)
                                             VALUES ($1, $2) ON CONFLICT (revision_id) DO NOTHING"
                                        ),
                                        &[&rev_id, &item.markdown],
                                    )
                                    .await?;
                            }
                            "atlassian" => {
                                let orig_tbl =
                                    qualified(&tx.schema, "tf_knowledge_atlassian_originals");
                                tx.tx
                                    .execute(
                                        &format!(
                                            "INSERT INTO {orig_tbl} (revision_id, markdown)
                                             VALUES ($1, $2) ON CONFLICT (revision_id) DO NOTHING"
                                        ),
                                        &[&rev_id, &item.markdown],
                                    )
                                    .await?;
                            }
                            "slack" => {
                                let orig_tbl =
                                    qualified(&tx.schema, "tf_knowledge_slack_originals");
                                tx.tx
                                    .execute(
                                        &format!(
                                            "INSERT INTO {orig_tbl} (revision_id, markdown)
                                             VALUES ($1, $2) ON CONFLICT (revision_id) DO NOTHING"
                                        ),
                                        &[&rev_id, &item.markdown],
                                    )
                                    .await?;
                            }
                            _ => {}
                        }

                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {work_tbl} (revision_id, parsing, embedding, attempts)
                                     VALUES ($1, 'queued', 'pending', 0)
                                     ON CONFLICT (revision_id) DO NOTHING"
                                ),
                                &[&rev_id],
                            )
                            .await?;

                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {docs_tbl} SET observed_revision_id = $2 WHERE id = $1"
                                ),
                                &[&doc_id, &rev_id],
                            )
                            .await?;

                        inserted = true;
                        rev_id
                    };

                    match provider {
                        "google" => {
                            let items_tbl = qualified(&tx.schema, "tf_knowledge_google_items");
                            tx.tx
                                .execute(
                                    &format!(
                                        "INSERT INTO {items_tbl}
                                            (source_id, native_id, document_id, source_revision, seen_generation, failure)
                                         VALUES ($1, $2, $3, $4, $5, NULL)
                                         ON CONFLICT (source_id, native_id)
                                         DO UPDATE SET document_id = EXCLUDED.document_id,
                                                       source_revision = EXCLUDED.source_revision,
                                                       seen_generation = EXCLUDED.seen_generation,
                                                       failure = NULL"
                                    ),
                                    &[&source_id, &item.native_id, &doc_id, &item.source_revision, &seen_generation],
                                )
                                .await?;
                        }
                        "github" => {
                            if let Some(repo_id) = &item.extra_key {
                                let items_tbl = qualified(&tx.schema, "tf_knowledge_github_items");
                                let kind = item.item_kind.as_deref().unwrap_or("doc");
                                tx.tx
                                    .execute(
                                        &format!(
                                            "INSERT INTO {items_tbl}
                                                (source_id, native_id, repository_id, kind, document_id, source_revision, seen_generation, failure)
                                             VALUES ($1, $2, $3, $4, $5, $6, $7, NULL)
                                             ON CONFLICT (source_id, native_id)
                                             DO UPDATE SET document_id = EXCLUDED.document_id,
                                                           source_revision = EXCLUDED.source_revision,
                                                           seen_generation = EXCLUDED.seen_generation,
                                                           failure = NULL"
                                        ),
                                        &[&source_id, &item.native_id, repo_id, &kind, &doc_id, &item.source_revision, &seen_generation],
                                    )
                                    .await?;
                            }
                        }
                        "atlassian" => {
                            if let Some(target_id) = &item.extra_key {
                                let items_tbl =
                                    qualified(&tx.schema, "tf_knowledge_atlassian_items");
                                tx.tx
                                    .execute(
                                        &format!(
                                            "INSERT INTO {items_tbl}
                                                (source_id, native_id, target_id, document_id, source_revision, seen_generation, failure)
                                             VALUES ($1, $2, $3, $4, $5, $6, NULL)
                                             ON CONFLICT (source_id, native_id)
                                             DO UPDATE SET document_id = EXCLUDED.document_id,
                                                           source_revision = EXCLUDED.source_revision,
                                                           seen_generation = EXCLUDED.seen_generation,
                                                           failure = NULL"
                                        ),
                                        &[&source_id, &item.native_id, target_id, &doc_id, &item.source_revision, &seen_generation],
                                    )
                                    .await?;
                            }
                        }
                        "slack" => {
                            if let Some(conv_id) = &item.extra_key {
                                let items_tbl = qualified(&tx.schema, "tf_knowledge_slack_items");
                                tx.tx
                                    .execute(
                                        &format!(
                                            "INSERT INTO {items_tbl}
                                                (source_id, native_id, conversation_id, document_id, source_revision, seen_generation, failure)
                                             VALUES ($1, $2, $3, $4, $5, $6, NULL)
                                             ON CONFLICT (source_id, native_id)
                                             DO UPDATE SET document_id = EXCLUDED.document_id,
                                                           source_revision = EXCLUDED.source_revision,
                                                           seen_generation = EXCLUDED.seen_generation,
                                                           failure = NULL"
                                        ),
                                        &[&source_id, &item.native_id, conv_id, &doc_id, &item.source_revision, &seen_generation],
                                    )
                                    .await?;
                            }
                        }
                        _ => {}
                    }

                    let _ = revision_id;
                    Ok(inserted)
                })
            },
        )
        .await
        .map_err(|e| KnowledgeSyncError::Unavailable(e.to_string()))
}

async fn resolve_google_access_token(
    runtime: &Arc<WorkspaceRuntime>,
    http: &reqwest::Client,
    keyring: Option<&Keyring>,
    ws_str: &str,
    claim: &ClaimedProviderSource,
) -> Result<String, ProviderSyncOutcome> {
    let conn_id_hint = claim
        .binding
        .get("connectionId")
        .or_else(|| claim.binding.get("connection_id"))
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok());
    let owner_membership_id = claim.owner_membership_id;

    let row = runtime
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_google_connections");
                    let row = if let Some(cid) = conn_id_hint {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, generation, credential FROM {tbl}
                                      WHERE id = $1 AND status = 'active' AND credential IS NOT NULL"
                                ),
                                &[&cid],
                            )
                            .await?
                    } else if let Some(mid) = owner_membership_id {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, generation, credential FROM {tbl}
                                      WHERE membership_id = $1 AND status = 'active' AND credential IS NOT NULL
                                      ORDER BY generation DESC LIMIT 1"
                                ),
                                &[&mid],
                            )
                            .await?
                    } else {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, generation, credential FROM {tbl}
                                      WHERE status = 'active' AND credential IS NOT NULL
                                      ORDER BY generation DESC LIMIT 1"
                                ),
                                &[],
                            )
                            .await?
                    };
                    Ok(row)
                })
            },
        )
        .await
        .map_err(|e| ProviderSyncOutcome::Failed(e.to_string()))?;

    let Some(row) = row else {
        return Err(ProviderSyncOutcome::CredentialRevoked(
            "google-connection-missing".to_string(),
        ));
    };

    let conn_id: Uuid = row.get("id");
    let generation: i32 = row.get("generation");
    let stored: Value = row.get("credential");
    let aad = integration_aad("connection", ws_str, &conn_id.to_string(), generation);
    let mut cred = decrypt_credential_json(keyring, &stored, &aad)
        .map_err(ProviderSyncOutcome::CredentialRevoked)?;

    let expires_at = extract_expires_at(&cred);
    if token_needs_refresh(expires_at, Utc::now())
        && let Some(refresh_tok) = extract_refresh_token(&cred)
    {
        match refresh_google_oauth_token(http, &refresh_tok).await {
            Ok(refreshed) => {
                if let Some(obj) = cred.as_object_mut() {
                    obj.insert("accessToken".to_string(), json!(refreshed.access_token));
                    if let Some(rt) = refreshed.refresh_token {
                        obj.insert("refreshToken".to_string(), json!(rt));
                    }
                    if let Some(exp) = refreshed.expires_at {
                        obj.insert("expiresAt".to_string(), json!(exp.to_rfc3339()));
                    }
                }
                if let Ok(re_encrypted) = encrypt_credential_json(keyring, &cred, &aad) {
                    let _ = runtime
                        .transaction(
                            ws_str,
                            COMMON_COMPATIBILITY,
                            WorkspaceAccess::Shared,
                            move |tx| {
                                Box::pin(async move {
                                    let tbl = qualified(&tx.schema, "tf_google_connections");
                                    tx.tx
                                        .execute(
                                            &format!(
                                                "UPDATE {tbl} SET credential = $2
                                                  WHERE id = $1 AND generation = $3"
                                            ),
                                            &[&conn_id, &re_encrypted, &generation],
                                        )
                                        .await?;
                                    Ok(())
                                })
                            },
                        )
                        .await;
                }
                return Ok(refreshed.access_token);
            }
            Err(err) if err == "credential-revoked" => {
                return Err(ProviderSyncOutcome::CredentialRevoked(err));
            }
            Err(err) => {
                warn!(workspace_id = %ws_str, error = %err, "google token refresh failed, using existing token");
            }
        }
    }

    extract_access_token(&cred)
        .ok_or_else(|| ProviderSyncOutcome::CredentialRevoked("google-token-missing".to_string()))
}

async fn sync_google_source(
    runtime: &Arc<WorkspaceRuntime>,
    http: &reqwest::Client,
    keyring: Option<&Keyring>,
    ws_str: &str,
    claim: &ClaimedProviderSource,
) -> ProviderSyncOutcome {
    let token = match resolve_google_access_token(runtime, http, keyring, ws_str, claim).await {
        Ok(tok) => tok,
        Err(outcome) => return outcome,
    };

    let cursor: ProviderCursor = claim
        .cursor
        .clone()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let api_base = std::env::var("GOOGLE_DRIVE_API_BASE")
        .unwrap_or_else(|_| "https://www.googleapis.com/drive/v3".to_string());
    let query = build_google_drive_query(&claim.selection);

    let mut params = vec![
        ("q", query),
        ("pageSize", DEFAULT_GOOGLE_PAGE_SIZE.to_string()),
        (
            "fields",
            "nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,md5Checksum,version)"
                .to_string(),
        ),
        ("supportsAllDrives", "true".to_string()),
        ("includeItemsFromAllDrives", "true".to_string()),
    ];
    if let Some(pt) = &cursor.page_token {
        params.push(("pageToken", pt.clone()));
    }

    let list_url = format!("{}/files", api_base.trim_end_matches('/'));
    let resp = match http
        .get(&list_url)
        .bearer_auth(&token)
        .query(&params)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return ProviderSyncOutcome::Failed(format!("google-drive-list:{e}")),
    };

    let status = resp.status();
    if status == StatusCode::TOO_MANY_REQUESTS {
        let retry = parse_retry_after_seconds(resp.headers(), Utc::now()).unwrap_or(60);
        return ProviderSyncOutcome::RateLimited {
            retry_after_secs: retry,
        };
    }
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        return ProviderSyncOutcome::CredentialRevoked(format!(
            "google-drive-http-{}",
            status.as_u16()
        ));
    }
    if status == StatusCode::BAD_REQUEST || status == StatusCode::GONE {
        return ProviderSyncOutcome::InvalidCursor;
    }
    if !status.is_success() {
        return ProviderSyncOutcome::Failed(format!("google-drive-list-http-{}", status.as_u16()));
    }

    let list: GoogleDriveListResponse = match resp.json().await {
        Ok(parsed) => parsed,
        Err(e) => return ProviderSyncOutcome::Failed(format!("google-drive-list-json:{e}")),
    };

    let mut synced = 0usize;
    for file in &list.files {
        let content = if let Some(export_mime) = google_export_mime_type(&file.mime_type) {
            let export_url = format!(
                "{}/files/{}/export",
                api_base.trim_end_matches('/'),
                file.id
            );
            match http
                .get(&export_url)
                .bearer_auth(&token)
                .query(&[("mimeType", export_mime)])
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => r.text().await.ok(),
                Ok(r) if r.status() == StatusCode::TOO_MANY_REQUESTS => {
                    let retry = parse_retry_after_seconds(r.headers(), Utc::now()).unwrap_or(60);
                    return ProviderSyncOutcome::RateLimited {
                        retry_after_secs: retry,
                    };
                }
                _ => None,
            }
        } else if is_supported_google_download_mime(&file.mime_type) {
            let media_url = format!("{}/files/{}", api_base.trim_end_matches('/'), file.id);
            match http
                .get(&media_url)
                .bearer_auth(&token)
                .query(&[("alt", "media"), ("supportsAllDrives", "true")])
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => r.text().await.ok(),
                _ => None,
            }
        } else {
            None
        };

        let Some(body) = content.filter(|c| !c.trim().is_empty()) else {
            continue;
        };

        let source_rev = file
            .md5_checksum
            .clone()
            .or_else(|| file.version.clone())
            .or_else(|| file.modified_time.clone())
            .unwrap_or_else(|| sha256_hex(body.as_bytes()));
        let item = FetchedProviderItem {
            native_id: file.id.clone(),
            source_revision: source_rev,
            title: file.name.clone(),
            canonical_url: file.web_view_link.clone(),
            markdown: truncate_utf8(&body, MAX_ORIGINAL_BYTES),
            media_type: "text/plain".to_string(),
            filename: file.name.clone(),
            extra_key: None,
            item_kind: None,
        };
        if upsert_provider_item(runtime, ws_str, "google", claim, &item)
            .await
            .unwrap_or(false)
        {
            synced += 1;
        }
    }

    let has_more = list.next_page_token.is_some();
    let next_cursor = list.next_page_token.map(|pt| {
        json!(ProviderCursor {
            page_token: Some(pt),
            target_index: 0,
            phase: Some("listing".to_string()),
            page: cursor.page.saturating_add(1),
        })
    });
    ProviderSyncOutcome::Completed {
        next_cursor,
        has_more,
        synced_items: synced,
    }
}

async fn resolve_github_access_token(
    runtime: &Arc<WorkspaceRuntime>,
    keyring: Option<&Keyring>,
    ws_str: &str,
    claim: &ClaimedProviderSource,
) -> Result<String, ProviderSyncOutcome> {
    let acct_id_hint = claim
        .binding
        .get("accountId")
        .or_else(|| claim.binding.get("account_id"))
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok());
    let owner_membership_id = claim.owner_membership_id;

    let row = runtime
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_github_accounts");
                    let row = if let Some(aid) = acct_id_hint {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, generation, credential FROM {tbl}
                                      WHERE id = $1 AND state = 'active' AND credential IS NOT NULL"
                                ),
                                &[&aid],
                            )
                            .await?
                    } else if let Some(mid) = owner_membership_id {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, generation, credential FROM {tbl}
                                      WHERE owner_membership_id = $1 AND state = 'active' AND credential IS NOT NULL
                                      ORDER BY generation DESC LIMIT 1"
                                ),
                                &[&mid],
                            )
                            .await?
                    } else {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, generation, credential FROM {tbl}
                                      WHERE state = 'active' AND credential IS NOT NULL
                                      ORDER BY generation DESC LIMIT 1"
                                ),
                                &[],
                            )
                            .await?
                    };
                    Ok(row)
                })
            },
        )
        .await
        .map_err(|e| ProviderSyncOutcome::Failed(e.to_string()))?;

    let Some(row) = row else {
        return Err(ProviderSyncOutcome::CredentialRevoked(
            "github-account-missing".to_string(),
        ));
    };

    let acct_id: Uuid = row.get("id");
    let generation: i32 = row.get("generation");
    let stored: Value = row.get("credential");
    let aad = integration_aad("connection", ws_str, &acct_id.to_string(), generation);
    let cred = decrypt_credential_json(keyring, &stored, &aad)
        .map_err(ProviderSyncOutcome::CredentialRevoked)?;
    extract_access_token(&cred)
        .ok_or_else(|| ProviderSyncOutcome::CredentialRevoked("github-token-missing".to_string()))
}

async fn sync_github_source(
    runtime: &Arc<WorkspaceRuntime>,
    http: &reqwest::Client,
    keyring: Option<&Keyring>,
    ws_str: &str,
    claim: &ClaimedProviderSource,
) -> ProviderSyncOutcome {
    let token = match resolve_github_access_token(runtime, keyring, ws_str, claim).await {
        Ok(tok) => tok,
        Err(outcome) => return outcome,
    };

    let source_id = claim.source_id;
    let repos: Vec<(String, String)> = match runtime
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_knowledge_github_repositories");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT repository_id, full_name FROM {tbl}
                                  WHERE source_id = $1 AND state = 'active'
                                  ORDER BY repository_id ASC"
                            ),
                            &[&source_id],
                        )
                        .await?;
                    Ok(rows
                        .into_iter()
                        .map(|r| (r.get("repository_id"), r.get("full_name")))
                        .collect())
                })
            },
        )
        .await
    {
        Ok(r) => r,
        Err(e) => return ProviderSyncOutcome::Failed(e.to_string()),
    };

    if repos.is_empty() {
        return ProviderSyncOutcome::Completed {
            next_cursor: None,
            has_more: false,
            synced_items: 0,
        };
    }

    let cursor: ProviderCursor = claim
        .cursor
        .clone()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let repo_idx = cursor.target_index.min(repos.len().saturating_sub(1));
    let (repo_id, full_name) = &repos[repo_idx];
    let phase = cursor.phase.as_deref().unwrap_or("docs");
    let page = cursor.page.max(1);
    let api_base =
        std::env::var("GITHUB_API_BASE").unwrap_or_else(|_| "https://api.github.com".to_string());

    let mut synced = 0usize;
    if phase == "docs" {
        let readme_url = format!(
            "{}/repos/{full_name}/readme",
            api_base.trim_end_matches('/')
        );
        let resp = match http
            .get(&readme_url)
            .bearer_auth(&token)
            .header("User-Agent", "tulipfarm-worker")
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => return ProviderSyncOutcome::Failed(format!("github-readme:{e}")),
        };
        let status = resp.status();
        if status == StatusCode::TOO_MANY_REQUESTS
            || (status == StatusCode::FORBIDDEN
                && parse_retry_after_seconds(resp.headers(), Utc::now()).is_some())
        {
            let retry = parse_retry_after_seconds(resp.headers(), Utc::now()).unwrap_or(60);
            return ProviderSyncOutcome::RateLimited {
                retry_after_secs: retry,
            };
        }
        if status == StatusCode::UNAUTHORIZED {
            return ProviderSyncOutcome::CredentialRevoked("github-http-401".to_string());
        }
        if status.is_success()
            && let Ok(body) = resp.json::<Value>().await
            && let Some(encoded) = body.get("content").and_then(Value::as_str)
            && let Some(markdown) = decode_github_base64_content(encoded)
        {
            let sha = body
                .get("sha")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| sha256_hex(markdown.as_bytes()));
            let path = body
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("README.md");
            let html_url = body
                .get("html_url")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let item = FetchedProviderItem {
                native_id: format!("doc:{repo_id}:{path}"),
                source_revision: sha,
                title: format!("{full_name} / {path}"),
                canonical_url: html_url,
                markdown: truncate_utf8(&markdown, MAX_ORIGINAL_BYTES),
                media_type: "text/markdown".to_string(),
                filename: path.to_string(),
                extra_key: Some(repo_id.clone()),
                item_kind: Some("doc".to_string()),
            };
            if upsert_provider_item(runtime, ws_str, "github", claim, &item)
                .await
                .unwrap_or(false)
            {
                synced += 1;
            }
        }

        return ProviderSyncOutcome::Completed {
            next_cursor: Some(json!(ProviderCursor {
                page_token: None,
                target_index: repo_idx,
                phase: Some("issues".to_string()),
                page: 1,
            })),
            has_more: true,
            synced_items: synced,
        };
    }

    let issues_url = format!(
        "{}/repos/{full_name}/issues",
        api_base.trim_end_matches('/')
    );
    let resp = match http
        .get(&issues_url)
        .bearer_auth(&token)
        .header("User-Agent", "tulipfarm-worker")
        .header("Accept", "application/vnd.github+json")
        .query(&[
            ("state", "all".to_string()),
            ("sort", "updated".to_string()),
            ("direction", "desc".to_string()),
            ("per_page", DEFAULT_GITHUB_PAGE_SIZE.to_string()),
            ("page", page.to_string()),
        ])
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return ProviderSyncOutcome::Failed(format!("github-issues:{e}")),
    };

    let status = resp.status();
    if status == StatusCode::TOO_MANY_REQUESTS
        || (status == StatusCode::FORBIDDEN
            && parse_retry_after_seconds(resp.headers(), Utc::now()).is_some())
    {
        let retry = parse_retry_after_seconds(resp.headers(), Utc::now()).unwrap_or(60);
        return ProviderSyncOutcome::RateLimited {
            retry_after_secs: retry,
        };
    }
    if status == StatusCode::UNAUTHORIZED {
        return ProviderSyncOutcome::CredentialRevoked("github-http-401".to_string());
    }
    if !status.is_success() {
        return ProviderSyncOutcome::Failed(format!("github-issues-http-{}", status.as_u16()));
    }

    let issues: Vec<GithubIssueItem> = match resp.json().await {
        Ok(list) => list,
        Err(e) => return ProviderSyncOutcome::Failed(format!("github-issues-json:{e}")),
    };

    for issue in &issues {
        let is_pr = issue.pull_request.is_some();
        let kind = if is_pr { "pull" } else { "issue" };
        let markdown = render_github_issue_markdown(full_name, issue);
        let rev = issue
            .updated_at
            .clone()
            .unwrap_or_else(|| sha256_hex(markdown.as_bytes()));
        let item = FetchedProviderItem {
            native_id: format!("{kind}:{repo_id}:{}", issue.number),
            source_revision: rev,
            title: format!("{full_name} #{}: {}", issue.number, issue.title),
            canonical_url: issue.html_url.clone(),
            markdown: truncate_utf8(&markdown, MAX_ORIGINAL_BYTES),
            media_type: "text/markdown".to_string(),
            filename: format!("{kind}-{}.md", issue.number),
            extra_key: Some(repo_id.clone()),
            item_kind: Some(kind.to_string()),
        };
        if upsert_provider_item(runtime, ws_str, "github", claim, &item)
            .await
            .unwrap_or(false)
        {
            synced += 1;
        }
    }

    if issues.len() >= DEFAULT_GITHUB_PAGE_SIZE && page < 10 {
        ProviderSyncOutcome::Completed {
            next_cursor: Some(json!(ProviderCursor {
                page_token: None,
                target_index: repo_idx,
                phase: Some("issues".to_string()),
                page: page + 1,
            })),
            has_more: true,
            synced_items: synced,
        }
    } else if repo_idx + 1 < repos.len() {
        ProviderSyncOutcome::Completed {
            next_cursor: Some(json!(ProviderCursor {
                page_token: None,
                target_index: repo_idx + 1,
                phase: Some("docs".to_string()),
                page: 1,
            })),
            has_more: true,
            synced_items: synced,
        }
    } else {
        ProviderSyncOutcome::Completed {
            next_cursor: None,
            has_more: false,
            synced_items: synced,
        }
    }
}

async fn resolve_atlassian_access_token(
    runtime: &Arc<WorkspaceRuntime>,
    http: &reqwest::Client,
    keyring: Option<&Keyring>,
    ws_str: &str,
    claim: &ClaimedProviderSource,
) -> Result<(String, String, Option<String>), ProviderSyncOutcome> {
    let acct_id_hint = claim
        .binding
        .get("accountId")
        .or_else(|| claim.binding.get("account_id"))
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok());
    let owner_membership_id = claim.owner_membership_id;

    let row = runtime
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_atlassian_accounts");
                    let row = if let Some(aid) = acct_id_hint {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, generation, credential, resources, expires_at FROM {tbl}
                                      WHERE id = $1 AND state = 'active' AND credential IS NOT NULL"
                                ),
                                &[&aid],
                            )
                            .await?
                    } else if let Some(mid) = owner_membership_id {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, generation, credential, resources, expires_at FROM {tbl}
                                      WHERE owner_membership_id = $1 AND state = 'active' AND credential IS NOT NULL
                                      ORDER BY generation DESC LIMIT 1"
                                ),
                                &[&mid],
                            )
                            .await?
                    } else {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, generation, credential, resources, expires_at FROM {tbl}
                                      WHERE state = 'active' AND credential IS NOT NULL
                                      ORDER BY generation DESC LIMIT 1"
                                ),
                                &[],
                            )
                            .await?
                    };
                    Ok(row)
                })
            },
        )
        .await
        .map_err(|e| ProviderSyncOutcome::Failed(e.to_string()))?;

    let Some(row) = row else {
        return Err(ProviderSyncOutcome::CredentialRevoked(
            "atlassian-account-missing".to_string(),
        ));
    };

    let acct_id: Uuid = row.get("id");
    let generation: i32 = row.get("generation");
    let stored: Value = row.get("credential");
    let resources: Value = row.get("resources");
    let db_expires_at: Option<DateTime<Utc>> = row.get("expires_at");

    let cloud_id = claim
        .binding
        .get("cloudId")
        .or_else(|| claim.binding.get("cloud_id"))
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .or_else(|| {
            resources
                .as_array()
                .and_then(|arr| arr.first())
                .and_then(|r| r.get("id").and_then(Value::as_str))
                .map(ToString::to_string)
        })
        .ok_or_else(|| ProviderSyncOutcome::Failed("atlassian-cloud-id-missing".to_string()))?;

    let site_url = resources
        .as_array()
        .and_then(|arr| {
            arr.iter()
                .find(|r| r.get("id").and_then(Value::as_str) == Some(cloud_id.as_str()))
                .or_else(|| arr.first())
        })
        .and_then(|r| r.get("url").and_then(Value::as_str))
        .map(ToString::to_string);

    let aad = integration_aad("connection", ws_str, &acct_id.to_string(), generation);
    let mut cred = decrypt_credential_json(keyring, &stored, &aad)
        .map_err(ProviderSyncOutcome::CredentialRevoked)?;

    let expires_at = db_expires_at.or_else(|| extract_expires_at(&cred));
    if token_needs_refresh(expires_at, Utc::now())
        && let Some(refresh_tok) = extract_refresh_token(&cred)
    {
        match refresh_atlassian_oauth_token(http, &refresh_tok).await {
            Ok(refreshed) => {
                if let Some(obj) = cred.as_object_mut() {
                    obj.insert("accessToken".to_string(), json!(refreshed.access_token));
                    if let Some(rt) = refreshed.refresh_token {
                        obj.insert("refreshToken".to_string(), json!(rt));
                    }
                    if let Some(exp) = refreshed.expires_at {
                        obj.insert("expiresAt".to_string(), json!(exp.to_rfc3339()));
                    }
                }
                if let Ok(re_encrypted) = encrypt_credential_json(keyring, &cred, &aad) {
                    let new_exp = refreshed.expires_at;
                    let _ = runtime
                        .transaction(
                            ws_str,
                            COMMON_COMPATIBILITY,
                            WorkspaceAccess::Shared,
                            move |tx| {
                                Box::pin(async move {
                                    let tbl = qualified(&tx.schema, "tf_atlassian_accounts");
                                    tx.tx
                                        .execute(
                                            &format!(
                                                "UPDATE {tbl}
                                                    SET credential = $2,
                                                        expires_at = COALESCE($3, expires_at)
                                                  WHERE id = $1 AND generation = $4"
                                            ),
                                            &[&acct_id, &re_encrypted, &new_exp, &generation],
                                        )
                                        .await?;
                                    Ok(())
                                })
                            },
                        )
                        .await;
                }
                return Ok((refreshed.access_token, cloud_id, site_url));
            }
            Err(err) if err == "credential-revoked" => {
                return Err(ProviderSyncOutcome::CredentialRevoked(err));
            }
            Err(err) => {
                warn!(workspace_id = %ws_str, error = %err, "atlassian token refresh failed, using existing token");
            }
        }
    }

    let token = extract_access_token(&cred).ok_or_else(|| {
        ProviderSyncOutcome::CredentialRevoked("atlassian-token-missing".to_string())
    })?;
    Ok((token, cloud_id, site_url))
}

async fn sync_atlassian_source(
    runtime: &Arc<WorkspaceRuntime>,
    http: &reqwest::Client,
    keyring: Option<&Keyring>,
    ws_str: &str,
    claim: &ClaimedProviderSource,
) -> ProviderSyncOutcome {
    let (token, cloud_id, site_url) =
        match resolve_atlassian_access_token(runtime, http, keyring, ws_str, claim).await {
            Ok(v) => v,
            Err(outcome) => return outcome,
        };

    let source_id = claim.source_id;
    let targets: Vec<(String, String, Option<String>)> = match runtime
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_knowledge_atlassian_targets");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT target_id, kind, key FROM {tbl}
                                  WHERE source_id = $1 AND state = 'active'
                                  ORDER BY target_id ASC"
                            ),
                            &[&source_id],
                        )
                        .await?;
                    Ok(rows
                        .into_iter()
                        .map(|r| (r.get("target_id"), r.get("kind"), r.get("key")))
                        .collect())
                })
            },
        )
        .await
    {
        Ok(t) => t,
        Err(e) => return ProviderSyncOutcome::Failed(e.to_string()),
    };

    if targets.is_empty() {
        return ProviderSyncOutcome::Completed {
            next_cursor: None,
            has_more: false,
            synced_items: 0,
        };
    }

    let cursor: ProviderCursor = claim
        .cursor
        .clone()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let idx = cursor.target_index.min(targets.len().saturating_sub(1));
    let (target_id, kind, target_key) = &targets[idx];
    let raw_id = target_id.split(':').nth(1).unwrap_or("");
    let api_base = std::env::var("ATLASSIAN_API_BASE")
        .unwrap_or_else(|_| "https://api.atlassian.com".to_string());
    let product = claim.product.as_deref().unwrap_or_else(|| {
        if kind == "project" {
            "jira"
        } else {
            "confluence"
        }
    });

    let mut synced = 0usize;
    let mut next_page_token: Option<String> = None;

    if product == "confluence" || kind == "space" || kind == "page" {
        let url = if kind == "page" {
            format!(
                "{}/ex/confluence/{cloud_id}/wiki/api/v2/pages/{raw_id}?body-format=storage",
                api_base.trim_end_matches('/')
            )
        } else {
            let mut u = format!(
                "{}/ex/confluence/{cloud_id}/wiki/api/v2/spaces/{raw_id}/pages?body-format=storage&limit={DEFAULT_ATLASSIAN_PAGE_SIZE}",
                api_base.trim_end_matches('/')
            );
            if let Some(pt) = &cursor.page_token {
                u.push_str(&format!("&cursor={pt}"));
            }
            u
        };

        let resp = match http
            .get(&url)
            .bearer_auth(&token)
            .header("Accept", "application/json")
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => return ProviderSyncOutcome::Failed(format!("confluence-fetch:{e}")),
        };
        let status = resp.status();
        if status == StatusCode::TOO_MANY_REQUESTS {
            let retry = parse_retry_after_seconds(resp.headers(), Utc::now()).unwrap_or(60);
            return ProviderSyncOutcome::RateLimited {
                retry_after_secs: retry,
            };
        }
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return ProviderSyncOutcome::CredentialRevoked(format!(
                "confluence-http-{}",
                status.as_u16()
            ));
        }
        if !status.is_success() {
            return ProviderSyncOutcome::Failed(format!("confluence-http-{}", status.as_u16()));
        }

        let body: Value = match resp.json().await {
            Ok(v) => v,
            Err(e) => return ProviderSyncOutcome::Failed(format!("confluence-json:{e}")),
        };

        let pages: Vec<Value> = if kind == "page" {
            vec![body.clone()]
        } else {
            next_page_token = body
                .get("_links")
                .and_then(|l| l.get("next"))
                .and_then(Value::as_str)
                .and_then(|next| {
                    url::Url::parse(&format!("https://placeholder.local{next}"))
                        .ok()
                        .and_then(|u| {
                            u.query_pairs()
                                .find(|(k, _)| k == "cursor")
                                .map(|(_, v)| v.to_string())
                        })
                });
            body.get("results")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };

        for page in &pages {
            let Some(pid) = page.get("id").and_then(Value::as_str) else {
                continue;
            };
            let title = page
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Untitled page");
            let version = page
                .get("version")
                .and_then(|v| v.get("number"))
                .and_then(Value::as_i64)
                .map(|n| n.to_string())
                .unwrap_or_else(|| "1".to_string());
            let storage_html = page
                .get("body")
                .and_then(|b| b.get("storage"))
                .and_then(|s| s.get("value"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let text = strip_confluence_xhtml(storage_html);
            if text.is_empty() {
                continue;
            }
            let md = format!("# {title}\n\n{text}\n");
            let webui = page
                .get("_links")
                .and_then(|l| l.get("webui"))
                .and_then(Value::as_str);
            let canonical_url = match (&site_url, webui) {
                (Some(base), Some(path)) => {
                    Some(format!("{}/wiki{path}", base.trim_end_matches('/')))
                }
                _ => None,
            };
            let item = FetchedProviderItem {
                native_id: format!("page:{pid}"),
                source_revision: version,
                title: title.to_string(),
                canonical_url,
                markdown: truncate_utf8(&md, MAX_ORIGINAL_BYTES),
                media_type: "text/markdown".to_string(),
                filename: format!("page-{pid}.md"),
                extra_key: Some(target_id.clone()),
                item_kind: Some("page".to_string()),
            };
            if upsert_provider_item(runtime, ws_str, "atlassian", claim, &item)
                .await
                .unwrap_or(false)
            {
                synced += 1;
            }
        }
    } else {
        let project_expr = target_key.as_deref().unwrap_or(raw_id);
        let jql = format!(
            "project = \"{}\" ORDER BY updated DESC",
            project_expr.replace('"', "")
        );
        let search_url = format!(
            "{}/ex/jira/{cloud_id}/rest/api/3/search/jql",
            api_base.trim_end_matches('/')
        );
        let mut req_body = json!({
            "jql": jql,
            "maxResults": DEFAULT_ATLASSIAN_PAGE_SIZE,
            "fields": ["summary", "description", "status", "priority", "assignee", "updated"],
        });
        if let Some(pt) = &cursor.page_token {
            req_body["nextPageToken"] = json!(pt);
        }

        let resp = match http
            .post(&search_url)
            .bearer_auth(&token)
            .header("Accept", "application/json")
            .json(&req_body)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => return ProviderSyncOutcome::Failed(format!("jira-search:{e}")),
        };
        let status = resp.status();
        if status == StatusCode::TOO_MANY_REQUESTS {
            let retry = parse_retry_after_seconds(resp.headers(), Utc::now()).unwrap_or(60);
            return ProviderSyncOutcome::RateLimited {
                retry_after_secs: retry,
            };
        }
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return ProviderSyncOutcome::CredentialRevoked(format!(
                "jira-http-{}",
                status.as_u16()
            ));
        }
        if !status.is_success() {
            return ProviderSyncOutcome::Failed(format!("jira-search-http-{}", status.as_u16()));
        }

        let body: Value = match resp.json().await {
            Ok(v) => v,
            Err(e) => return ProviderSyncOutcome::Failed(format!("jira-json:{e}")),
        };
        next_page_token = body
            .get("nextPageToken")
            .and_then(Value::as_str)
            .map(ToString::to_string);

        if let Some(issues) = body.get("issues").and_then(Value::as_array) {
            for issue in issues {
                if let Some(mut item) = render_jira_issue_markdown(issue, site_url.as_deref()) {
                    item.extra_key = Some(target_id.clone());
                    if upsert_provider_item(runtime, ws_str, "atlassian", claim, &item)
                        .await
                        .unwrap_or(false)
                    {
                        synced += 1;
                    }
                }
            }
        }
    }

    if let Some(pt) = next_page_token {
        ProviderSyncOutcome::Completed {
            next_cursor: Some(json!(ProviderCursor {
                page_token: Some(pt),
                target_index: idx,
                phase: Some("listing".to_string()),
                page: cursor.page.saturating_add(1),
            })),
            has_more: true,
            synced_items: synced,
        }
    } else if idx + 1 < targets.len() {
        ProviderSyncOutcome::Completed {
            next_cursor: Some(json!(ProviderCursor {
                page_token: None,
                target_index: idx + 1,
                phase: Some("listing".to_string()),
                page: 0,
            })),
            has_more: true,
            synced_items: synced,
        }
    } else {
        ProviderSyncOutcome::Completed {
            next_cursor: None,
            has_more: false,
            synced_items: synced,
        }
    }
}

async fn resolve_slack_access_token(
    runtime: &Arc<WorkspaceRuntime>,
    keyring: Option<&Keyring>,
    slack_keyring: Option<&Keyring>,
    ws_str: &str,
    claim: &ClaimedProviderSource,
) -> Result<String, ProviderSyncOutcome> {
    let install_id_hint = claim
        .binding
        .get("installationId")
        .or_else(|| claim.binding.get("installation_id"))
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok());

    let row = runtime
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_slack_installations");
                    let row = if let Some(iid) = install_id_hint {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, generation, bot_credential FROM {tbl}
                                      WHERE id = $1 AND state = 'active' AND bot_credential IS NOT NULL"
                                ),
                                &[&iid],
                            )
                            .await?
                    } else {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, generation, bot_credential FROM {tbl}
                                      WHERE state = 'active' AND bot_credential IS NOT NULL
                                      ORDER BY generation DESC LIMIT 1"
                                ),
                                &[],
                            )
                            .await?
                    };
                    Ok(row)
                })
            },
        )
        .await
        .map_err(|e| ProviderSyncOutcome::Failed(e.to_string()))?;

    let Some(row) = row else {
        return Err(ProviderSyncOutcome::CredentialRevoked(
            "slack-installation-missing".to_string(),
        ));
    };

    let install_id: Uuid = row.get("id");
    let generation: i32 = row.get("generation");
    let stored: Value = row.get("bot_credential");
    let aad = integration_aad("connection", ws_str, &install_id.to_string(), generation);
    let active_kr = slack_keyring.or(keyring);
    let cred = decrypt_credential_json(active_kr, &stored, &aad)
        .or_else(|_| decrypt_credential_json(keyring, &stored, &aad))
        .map_err(ProviderSyncOutcome::CredentialRevoked)?;
    extract_access_token(&cred)
        .ok_or_else(|| ProviderSyncOutcome::CredentialRevoked("slack-token-missing".to_string()))
}

async fn sync_slack_source(
    runtime: &Arc<WorkspaceRuntime>,
    http: &reqwest::Client,
    keyring: Option<&Keyring>,
    slack_keyring: Option<&Keyring>,
    ws_str: &str,
    claim: &ClaimedProviderSource,
) -> ProviderSyncOutcome {
    let token =
        match resolve_slack_access_token(runtime, keyring, slack_keyring, ws_str, claim).await {
            Ok(tok) => tok,
            Err(outcome) => return outcome,
        };

    let source_id = claim.source_id;
    let convs: Vec<(String, String)> = match runtime
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_knowledge_slack_conversations");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT conversation_id, title FROM {tbl}
                                  WHERE source_id = $1 AND state = 'active'
                                  ORDER BY conversation_id ASC"
                            ),
                            &[&source_id],
                        )
                        .await?;
                    Ok(rows
                        .into_iter()
                        .map(|r| (r.get("conversation_id"), r.get("title")))
                        .collect())
                })
            },
        )
        .await
    {
        Ok(c) => c,
        Err(e) => return ProviderSyncOutcome::Failed(e.to_string()),
    };

    if convs.is_empty() {
        return ProviderSyncOutcome::Completed {
            next_cursor: None,
            has_more: false,
            synced_items: 0,
        };
    }

    let cursor: ProviderCursor = claim
        .cursor
        .clone()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let idx = cursor.target_index.min(convs.len().saturating_sub(1));
    let (channel_id, channel_title) = &convs[idx];
    let api_base =
        std::env::var("SLACK_API_BASE").unwrap_or_else(|_| "https://slack.com/api".to_string());

    let mut params = vec![
        ("channel", channel_id.clone()),
        ("limit", DEFAULT_SLACK_PAGE_SIZE.to_string()),
    ];
    if let Some(pt) = &cursor.page_token {
        params.push(("cursor", pt.clone()));
    }

    let url = format!("{}/conversations.history", api_base.trim_end_matches('/'));
    let resp = match http
        .get(&url)
        .bearer_auth(&token)
        .query(&params)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return ProviderSyncOutcome::Failed(format!("slack-history:{e}")),
    };

    let status = resp.status();
    if status == StatusCode::TOO_MANY_REQUESTS {
        let retry = parse_retry_after_seconds(resp.headers(), Utc::now()).unwrap_or(30);
        return ProviderSyncOutcome::RateLimited {
            retry_after_secs: retry,
        };
    }
    if !status.is_success() {
        return ProviderSyncOutcome::Failed(format!("slack-history-http-{}", status.as_u16()));
    }

    let body: Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => return ProviderSyncOutcome::Failed(format!("slack-history-json:{e}")),
    };

    if body.get("ok").and_then(Value::as_bool) != Some(true) {
        let err_code = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        if matches!(
            err_code,
            "invalid_auth" | "token_revoked" | "account_inactive" | "not_authed"
        ) {
            return ProviderSyncOutcome::CredentialRevoked(format!("slack-{err_code}"));
        }
        if err_code == "invalid_cursor" {
            return ProviderSyncOutcome::InvalidCursor;
        }
        return ProviderSyncOutcome::Failed(format!("slack-api-{err_code}"));
    }

    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut synced = 0usize;
    if let Some(markdown) = render_slack_messages_markdown(channel_title, channel_id, &messages) {
        let latest_ts = messages
            .first()
            .and_then(|m| m.get("ts"))
            .and_then(Value::as_str)
            .unwrap_or("0");
        let native_id = format!("channel:{channel_id}:p{}", cursor.page);
        let item = FetchedProviderItem {
            native_id,
            source_revision: format!("{latest_ts}:{}", &sha256_hex(markdown.as_bytes())[..16]),
            title: format!("#{channel_title}"),
            canonical_url: None,
            markdown,
            media_type: "text/markdown".to_string(),
            filename: format!("{channel_id}.md"),
            extra_key: Some(channel_id.clone()),
            item_kind: Some("channel".to_string()),
        };
        if upsert_provider_item(runtime, ws_str, "slack", claim, &item)
            .await
            .unwrap_or(false)
        {
            synced += 1;
        }
    }

    let next_token = body
        .get("response_metadata")
        .and_then(|m| m.get("next_cursor"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    if let Some(pt) = next_token {
        ProviderSyncOutcome::Completed {
            next_cursor: Some(json!(ProviderCursor {
                page_token: Some(pt),
                target_index: idx,
                phase: Some("history".to_string()),
                page: cursor.page.saturating_add(1),
            })),
            has_more: true,
            synced_items: synced,
        }
    } else if idx + 1 < convs.len() {
        ProviderSyncOutcome::Completed {
            next_cursor: Some(json!(ProviderCursor {
                page_token: None,
                target_index: idx + 1,
                phase: Some("history".to_string()),
                page: 0,
            })),
            has_more: true,
            synced_items: synced,
        }
    } else {
        ProviderSyncOutcome::Completed {
            next_cursor: None,
            has_more: false,
            synced_items: synced,
        }
    }
}

pub async fn run_provider_knowledge_sync(
    runtime: &Arc<WorkspaceRuntime>,
    http: &reqwest::Client,
    integration_keyring: Option<&Keyring>,
    slack_keyring: Option<&Keyring>,
    provider: &'static str,
    work: &ProviderKnowledgeWork,
) -> Result<(), KnowledgeSyncError> {
    let ws = validate_uuid_field("workspaceId", &work.workspace_id)?;
    let ws_str = ws.to_string();
    let requested_source_id = match &work.source_id {
        Some(s) => Some(validate_uuid_field("sourceId", s)?),
        None => None,
    };

    let Some(claim) =
        claim_provider_source(runtime, &ws_str, provider, requested_source_id).await?
    else {
        return Ok(());
    };

    let outcome = match provider {
        "google" => sync_google_source(runtime, http, integration_keyring, &ws_str, &claim).await,
        "github" => sync_github_source(runtime, http, integration_keyring, &ws_str, &claim).await,
        "atlassian" => {
            sync_atlassian_source(runtime, http, integration_keyring, &ws_str, &claim).await
        }
        "slack" => {
            sync_slack_source(
                runtime,
                http,
                integration_keyring,
                slack_keyring,
                &ws_str,
                &claim,
            )
            .await
        }
        _ => ProviderSyncOutcome::Failed(format!("unsupported-provider:{provider}")),
    };

    finish_provider_source(runtime, &ws_str, provider, &claim, &outcome).await?;

    match &outcome {
        ProviderSyncOutcome::Completed {
            synced_items,
            has_more,
            ..
        } => {
            info!(
                provider,
                workspace_id = %ws,
                source_id = %claim.source_id,
                synced_items,
                has_more,
                "provider knowledge sync completed"
            );
        }
        ProviderSyncOutcome::RateLimited { retry_after_secs } => {
            warn!(
                provider,
                workspace_id = %ws,
                source_id = %claim.source_id,
                retry_after_secs,
                "provider knowledge sync rate-limited"
            );
        }
        ProviderSyncOutcome::InvalidCursor => {
            warn!(
                provider,
                workspace_id = %ws,
                source_id = %claim.source_id,
                "provider knowledge sync cursor reset"
            );
        }
        ProviderSyncOutcome::CredentialRevoked(reason) => {
            warn!(
                provider,
                workspace_id = %ws,
                source_id = %claim.source_id,
                reason,
                "provider knowledge sync credential revoked"
            );
        }
        ProviderSyncOutcome::Failed(reason) => {
            warn!(
                provider,
                workspace_id = %ws,
                source_id = %claim.source_id,
                reason,
                "provider knowledge sync failed"
            );
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_google_drive_queries_and_export_mimes() {
        let folder = json!({ "kind": "drive-folder", "folderId": "abc'123" });
        assert_eq!(
            build_google_drive_query(&folder),
            "'abc\\'123' in parents and trashed = false"
        );
        let my_drive = json!({ "kind": "my-drive" });
        assert!(build_google_drive_query(&my_drive).contains("trashed = false"));

        assert_eq!(
            google_export_mime_type("application/vnd.google-apps.document"),
            Some("text/plain")
        );
        assert_eq!(
            google_export_mime_type("application/vnd.google-apps.spreadsheet"),
            Some("text/csv")
        );
        assert_eq!(google_export_mime_type("application/pdf"), None);
        assert!(is_supported_google_download_mime("text/markdown"));
        assert!(!is_supported_google_download_mime("image/png"));
    }

    #[test]
    fn parses_google_drive_list_response() {
        let payload = json!({
            "nextPageToken": "tok-2",
            "files": [
                {
                    "id": "file-1",
                    "name": "Roadmap.gdoc",
                    "mimeType": "application/vnd.google-apps.document",
                    "modifiedTime": "2026-06-01T10:00:00Z",
                    "webViewLink": "https://docs.google.com/document/d/file-1"
                }
            ]
        });
        let parsed: GoogleDriveListResponse = serde_json::from_value(payload).unwrap();
        assert_eq!(parsed.next_page_token.as_deref(), Some("tok-2"));
        assert_eq!(parsed.files.len(), 1);
        assert_eq!(parsed.files[0].id, "file-1");
        assert_eq!(parsed.files[0].name, "Roadmap.gdoc");
    }

    #[test]
    fn renders_github_issue_and_pr_markdown_and_decodes_base64() {
        let pr: GithubIssueItem = serde_json::from_value(json!({
            "id": 99,
            "number": 42,
            "title": "Add Rust sync",
            "body": "Implements provider sync.",
            "state": "open",
            "html_url": "https://github.com/acme/repo/pull/42",
            "updated_at": "2026-06-01T00:00:00Z",
            "user": { "login": "alice" },
            "labels": [{ "name": "backend" }],
            "pull_request": { "url": "https://api.github.com/repos/acme/repo/pulls/42" }
        }))
        .unwrap();
        let md = render_github_issue_markdown("acme/repo", &pr);
        assert!(md.contains("# acme/repo #42: Add Rust sync"));
        assert!(md.contains("- Type: Pull Request"));
        assert!(md.contains("- Author: alice"));
        assert!(md.contains("- Labels: backend"));
        assert!(md.contains("Implements provider sync."));

        let decoded = decode_github_base64_content("IyBIZWxsbwo=\n").unwrap();
        assert_eq!(decoded, "# Hello\n");
    }

    #[test]
    fn converts_confluence_xhtml_and_jira_adf_to_markdown() {
        let xhtml = "<h1>Runbook</h1><p>Step 1 &amp; Step 2</p><ul><li>Check logs</li></ul>";
        let md = strip_confluence_xhtml(xhtml);
        assert!(md.contains("Runbook"));
        assert!(md.contains("Step 1 & Step 2"));
        assert!(md.contains("Check logs"));

        let jira_issue = json!({
            "id": "10001",
            "key": "ENG-12",
            "fields": {
                "summary": "Fix timeout",
                "status": { "name": "In Progress" },
                "priority": { "name": "High" },
                "assignee": { "displayName": "Bob" },
                "updated": "2026-06-01T12:00:00.000+0000",
                "description": {
                    "type": "doc",
                    "content": [
                        {
                            "type": "paragraph",
                            "content": [{ "type": "text", "text": "Details here." }]
                        }
                    ]
                }
            }
        });
        let item =
            render_jira_issue_markdown(&jira_issue, Some("https://acme.atlassian.net")).unwrap();
        assert_eq!(item.native_id, "issue:10001");
        assert_eq!(
            item.canonical_url.as_deref(),
            Some("https://acme.atlassian.net/browse/ENG-12")
        );
        assert!(item.markdown.contains("# ENG-12: Fix timeout"));
        assert!(item.markdown.contains("Details here."));
    }

    #[test]
    fn renders_slack_channel_messages_markdown() {
        let msgs = vec![
            json!({ "user": "U123", "ts": "1717200000.000100", "text": "Shipped v2" }),
            json!({ "user": "U456", "ts": "1717200005.000200", "text": "   " }),
        ];
        let md = render_slack_messages_markdown("engineering", "C01ABC", &msgs).unwrap();
        assert!(md.contains("# #engineering (C01ABC)"));
        assert!(md.contains("**U123** (1717200000.000100): Shipped v2"));
        assert!(!md.contains("U456"));
    }
}
