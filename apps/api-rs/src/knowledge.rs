//! Wave 2d-3: Core Knowledge (13 routes) & Default Knowledge (2 routes) — 15 routes total.
//!
//! Mirrors `apps/api/src/knowledge.ts`, `apps/api/src/knowledge-defaults.ts`,
//! `apps/api/src/knowledge-original.ts`, and `packages/knowledge/src/internal/{local,defaults,source-failures,media,search,keep,agent-tools}.ts`.

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::Router;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::header::{ACCESS_CONTROL_EXPOSE_HEADERS, CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, HumanActor, LockMode, WorkspaceRole, current_member, lock_authorization,
    resolve_human,
};
use tulipfarm_keep::{KeepMemoryResult, keep_workspace_knowledge_scope};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, WorkspaceTx, qualified,
};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

const MAX_NOTE_BYTES: usize = 10 * 1024 * 1024;
const SAVE_BODY_LIMIT: usize = MAX_NOTE_BYTES + 64 * 1024;
const SOURCE_FAILURE_LIMIT: i64 = 100;
const DOCUMENT_LIST_LIMIT: i64 = 100;
const KNOWLEDGE_GAP_LIMIT: i64 = 20;
const ATTEMPTS_PER_REVISION: i32 = 8;
const PERMISSION_AGE_MS: i64 = 15 * 60 * 1000;
const PASSAGE_CHAR_LIMIT: usize = 4_000;
const KEEP_ALLOWLIST_LIMIT: usize = 1_000;
const KEEP_SEARCH_LIMIT: u32 = 30;
const KEEP_SEARCH_BUDGET_TOKENS: u32 = 8_000;
const MEDIA_STORAGE_VERSION: i32 = 11;
const KEEP_KNOWLEDGE_VERSION: i32 = 93;
const LEARNED_KNOWLEDGE_VERSION: i32 = 105;

const GITHUB_REASONS: &[&str] = &[
    "unsupported",
    "encrypted",
    "malformed",
    "resource-limited",
    "ocr-required",
    "too-large",
    "excluded",
];
const GITHUB_DENIED_MARKER: &str = "denied";
const SKIPPED_FAILURES: &[&str] = &[
    "too-large",
    "unsupported",
    "thread-too-large",
    "item-too-large",
    "excluded",
    "denied",
];
const QUOTA_FAILURES: &[&str] = &["resource-limited", "quota"];
const ALL_PROVIDERS: &[&str] = &[
    "note",
    "file",
    "google",
    "slack",
    "github",
    "confluence",
    "jira",
    "conversation",
];

const FILENAME_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

pub fn router() -> Router<AppState> {
    let base = "/v1/workspaces/{workspaceId}/knowledge";
    Router::new()
        .route(
            &format!("{base}/search"),
            post(search_knowledge_v2_handler).get(search_knowledge_v1_handler),
        )
        .route(
            &format!("{base}/sources/{{sourceId}}/failures"),
            get(list_source_failures_handler),
        )
        .route(
            &format!("{base}/settings"),
            get(read_settings_handler).put(update_settings_handler),
        )
        .route(&format!("{base}/documents"), get(list_documents_handler))
        .route(
            &format!("{base}/documents/{{documentId}}"),
            get(read_document_handler)
                .put(save_document_handler)
                .layer(DefaultBodyLimit::max(SAVE_BODY_LIMIT)),
        )
        .route(
            &format!("{base}/documents/{{documentId}}/retry"),
            post(retry_document_handler),
        )
        .route(
            &format!("{base}/documents/{{documentId}}/remove"),
            post(remove_document_handler),
        )
        .route(&format!("{base}/evidence"), post(read_evidence_handler))
        .route(
            &format!("{base}/citations/{{citationId}}"),
            get(read_citation_handler),
        )
        .route(
            &format!("{base}/documents/{{documentId}}/original"),
            get(download_original_handler),
        )
        .route(
            &format!("{base}/defaults"),
            get(list_default_knowledge_handler),
        )
        .route(
            &format!("{base}/defaults/{{intentId}}/manage"),
            post(manage_default_knowledge_handler),
        )
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[derive(Debug)]
enum KnowledgeError {
    Auth(AuthRejection),
    InvalidRequest,
    NotFound,
    AdminRequired,
    Unavailable,
    SearchUnavailable,
    Conflict,
    Quota,
    Superseded,
    Integrity,
    Internal(String),
}

impl IntoResponse for KnowledgeError {
    fn into_response(self) -> Response {
        if let Self::Auth(rejection) = self {
            return rejection.into_response();
        }
        let (status, code) = match self {
            Self::Auth(_) => unreachable!(),
            Self::InvalidRequest => (StatusCode::BAD_REQUEST, "invalid-request"),
            Self::NotFound => (StatusCode::NOT_FOUND, "knowledge-not-found"),
            Self::AdminRequired => (StatusCode::FORBIDDEN, "knowledge-admin-required"),
            Self::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "knowledge-unavailable"),
            Self::SearchUnavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "knowledge-search-unavailable",
            ),
            Self::Conflict => (StatusCode::CONFLICT, "knowledge-conflict"),
            Self::Quota => (StatusCode::PAYLOAD_TOO_LARGE, "knowledge-quota"),
            Self::Superseded => (StatusCode::CONFLICT, "knowledge-superseded"),
            Self::Integrity => (StatusCode::BAD_GATEWAY, "knowledge-integrity"),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "knowledge operation failed");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "knowledge-operation-failed",
                )
            }
        };
        (status, Json(json!({ "error": code }))).into_response()
    }
}

impl From<AuthRejection> for KnowledgeError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<StorageError> for KnowledgeError {
    fn from(err: StorageError) -> Self {
        tracing::warn!(error = %err, "workspace storage unavailable for knowledge");
        Self::Unavailable
    }
}

impl From<AccessError> for KnowledgeError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<tokio_postgres::Error> for KnowledgeError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(format!("{err:?}"))
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn deterministic_uuid(input: &str) -> Uuid {
    let hex_str = sha256_hex(input.as_bytes());
    let formatted = format!(
        "{}-{}-5{}-a{}-{}",
        &hex_str[0..8],
        &hex_str[8..12],
        &hex_str[13..16],
        &hex_str[17..20],
        &hex_str[20..32]
    );
    Uuid::parse_str(&formatted).expect("deterministic uuid is valid")
}

fn valid_text(value: &str) -> bool {
    !value.contains('\0')
}

fn ktable(schema: &str, name: &str) -> String {
    qualified(schema, &format!("tf_knowledge_{name}"))
}

async fn lock_and_resolve<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
    mode: LockMode,
) -> Result<HumanActor, AccessError> {
    lock_authorization(client, schema, mode, true, None).await?;
    resolve_human(client, schema, user_id).await
}

fn require_runtime(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, KnowledgeError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(KnowledgeError::Unavailable)
}

fn parse_uuid(raw: &str) -> Result<Uuid, KnowledgeError> {
    Uuid::parse_str(raw).map_err(|_| KnowledgeError::InvalidRequest)
}

fn parse_location(offset: &Value) -> Option<Value> {
    let obj = offset.as_object()?;
    match obj.get("kind")?.as_str()? {
        "page" => {
            let page = obj.get("page")?.as_i64()?;
            if page >= 1 {
                Some(json!({ "kind": "page", "page": page }))
            } else {
                None
            }
        }
        "slide" => {
            let slide = obj.get("slide")?.as_i64()?;
            if slide >= 1 {
                Some(json!({ "kind": "slide", "slide": slide }))
            } else {
                None
            }
        }
        "sheet" => {
            let sheet = obj.get("sheet")?.as_i64()?;
            let name = obj.get("name")?.as_str()?;
            if sheet >= 1 && name.len() <= 256 {
                Some(json!({ "kind": "sheet", "sheet": sheet, "name": name }))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn location_text(location: &Value) -> Option<String> {
    let obj = location.as_object()?;
    match obj.get("kind")?.as_str()? {
        "page" => Some(format!("page {}", obj.get("page")?.as_i64()?)),
        "slide" => Some(format!("slide {}", obj.get("slide")?.as_i64()?)),
        "sheet" => {
            let name = obj.get("name").and_then(Value::as_str).unwrap_or("");
            if !name.is_empty() {
                Some(format!("sheet '{name}'"))
            } else {
                Some(format!("sheet {}", obj.get("sheet")?.as_i64()?))
            }
        }
        _ => None,
    }
}

fn clip_chars(text: &str, max_chars: usize) -> (String, bool) {
    let count = text.chars().count();
    if count <= max_chars {
        return (text.to_string(), false);
    }
    let truncated: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    (format!("{truncated}…"), true)
}

async fn publication_gaps(
    tx: &WorkspaceTx<'_>,
    publication_id: Option<Uuid>,
) -> Result<Option<Value>, KnowledgeError> {
    let Some(pub_id) = publication_id else {
        return Ok(None);
    };
    if tx.common_version < MEDIA_STORAGE_VERSION {
        return Ok(None);
    }
    let t_gaps = ktable(&tx.schema, "coverage_gaps");
    let count_row = tx
        .tx
        .client()
        .query_one(
            &format!("SELECT count(*)::int AS n FROM {t_gaps} WHERE publication_id = $1"),
            &[&pub_id],
        )
        .await?;
    let count: i32 = count_row.get("n");
    if count <= 0 {
        return Ok(None);
    }
    let rows = tx
        .tx
        .client()
        .query(
            &format!(
                "SELECT kind, reason, location, label FROM {t_gaps} \
                 WHERE publication_id = $1 ORDER BY ordinal LIMIT $2"
            ),
            &[&pub_id, &KNOWLEDGE_GAP_LIMIT],
        )
        .await?;
    let items: Vec<Value> = rows
        .iter()
        .map(|row| {
            let kind: String = row.get("kind");
            let reason: String = row.get("reason");
            let loc: Option<Value> = row.get("location");
            let label: String = row.get("label");
            let mut obj = serde_json::Map::new();
            obj.insert("kind".into(), json!(kind));
            obj.insert("reason".into(), json!(reason));
            if let Some(parsed) = loc.as_ref().and_then(parse_location) {
                obj.insert("location".into(), parsed);
            }
            obj.insert("label".into(), json!(label));
            Value::Object(obj)
        })
        .collect();
    Ok(Some(json!({ "count": count, "items": items })))
}

async fn gapped_publications(
    tx: &WorkspaceTx<'_>,
    pub_ids: &[Uuid],
) -> Result<HashSet<Uuid>, KnowledgeError> {
    if tx.common_version < MEDIA_STORAGE_VERSION || pub_ids.is_empty() {
        return Ok(HashSet::new());
    }
    let t_gaps = ktable(&tx.schema, "coverage_gaps");
    let rows = tx
        .tx
        .client()
        .query(
            &format!(
                "SELECT DISTINCT publication_id FROM {t_gaps} WHERE publication_id = ANY($1::uuid[])"
            ),
            &[&pub_ids],
        )
        .await?;
    Ok(rows.iter().map(|r| r.get("publication_id")).collect())
}

// ---------------------------------------------------------------------------
// Local document context & DTO
// ---------------------------------------------------------------------------

struct LocalDocContext {
    document_id: Uuid,
    source_id: Uuid,
    revision_id: Uuid,
    title: String,
    original: Value,
    lexical_publication_id: Option<Uuid>,
    tombstoned_at: Option<DateTime<Utc>>,
    filename: String,
}

async fn load_local_context(
    tx: &WorkspaceTx<'_>,
    actor: &HumanActor,
    document_id: Uuid,
    include_trash: bool,
) -> Result<LocalDocContext, KnowledgeError> {
    let t_docs = ktable(&tx.schema, "documents");
    let t_sources = ktable(&tx.schema, "sources");
    let t_revs = ktable(&tx.schema, "revisions");
    let t_local = ktable(&tx.schema, "local_revisions");

    let doc_row = tx
        .tx
        .client()
        .query_opt(
            &format!(
                "SELECT d.id, d.source_id, d.observed_revision_id, d.lexical_publication_id, d.tombstoned_at, \
                        s.provider, s.owner_membership_id, s.state AS source_state, \
                        r.title, r.original, l.owner_membership_id AS local_owner_mid, \
                        l.owner_user_id AS local_owner_uid, l.filename \
                 FROM {t_docs} d \
                 JOIN {t_sources} s ON s.id = d.source_id \
                 JOIN {t_revs} r ON r.id = d.observed_revision_id \
                 JOIN {t_local} l ON l.revision_id = d.observed_revision_id \
                 WHERE d.id = $1"
            ),
            &[&document_id],
        )
        .await?;
    let Some(row) = doc_row else {
        return Err(KnowledgeError::NotFound);
    };

    let provider: String = row.get("provider");
    let source_owner: Uuid = row.get("owner_membership_id");
    let source_state: String = row.get("source_state");
    let local_owner_mid: Uuid = row.get("local_owner_mid");
    let local_owner_uid: String = row.get("local_owner_uid");
    let tombstoned_at: Option<DateTime<Utc>> = row.get("tombstoned_at");

    if tombstoned_at.is_some()
        || (provider != "note" && provider != "file")
        || source_owner != actor.membership_id
        || (source_state != "active" && source_state != "paused")
        || local_owner_mid != actor.membership_id
        || local_owner_uid != actor.user_id
    {
        return Err(KnowledgeError::NotFound);
    }

    let original: Value = row.get("original");
    if original.get("kind").and_then(Value::as_str) == Some("file") {
        let file_id = original
            .get("fileId")
            .and_then(Value::as_str)
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or(KnowledgeError::NotFound)?;
        let expected_sha = original
            .get("sha256")
            .and_then(Value::as_str)
            .ok_or(KnowledgeError::NotFound)?;
        let expected_bytes = original
            .get("bytes")
            .and_then(Value::as_i64)
            .ok_or(KnowledgeError::NotFound)?;

        let t_files = qualified(&tx.schema, "tf_files");
        let file_row = tx
            .tx
            .client()
            .query_opt(
                &format!(
                    "SELECT sha256, size, trashed_at, deleting_at FROM {t_files} WHERE id = $1"
                ),
                &[&file_id],
            )
            .await?;
        let Some(frow) = file_row else {
            return Err(KnowledgeError::NotFound);
        };
        let deleting_at: Option<DateTime<Utc>> = frow.get("deleting_at");
        let trashed_at: Option<DateTime<Utc>> = frow.get("trashed_at");
        let f_sha: Option<String> = frow.get("sha256");
        let f_size: Option<i64> = frow.get::<_, Option<i32>>("size").map(i64::from);
        if deleting_at.is_some()
            || (!include_trash && trashed_at.is_some())
            || f_sha.as_deref() != Some(expected_sha)
            || f_size != Some(expected_bytes)
        {
            return Err(KnowledgeError::NotFound);
        }
    }

    Ok(LocalDocContext {
        document_id,
        source_id: row.get("source_id"),
        revision_id: row.get("observed_revision_id"),
        title: row.get("title"),
        original,
        lexical_publication_id: row.get("lexical_publication_id"),
        tombstoned_at,
        filename: row.get("filename"),
    })
}

async fn read_note_bytes(
    tx: &WorkspaceTx<'_>,
    revision_id: Uuid,
    original: &Value,
) -> Result<Vec<u8>, KnowledgeError> {
    if original.get("kind").and_then(Value::as_str) != Some("object")
        || original.get("key").and_then(Value::as_str) != Some(&revision_id.to_string())
    {
        return Err(KnowledgeError::NotFound);
    }
    let expected_bytes = original
        .get("bytes")
        .and_then(Value::as_i64)
        .ok_or(KnowledgeError::Integrity)?;
    let expected_sha = original
        .get("sha256")
        .and_then(Value::as_str)
        .ok_or(KnowledgeError::Integrity)?;

    let t_notes = ktable(&tx.schema, "note_originals");
    let row = tx
        .tx
        .client()
        .query_opt(
            &format!("SELECT bytes FROM {t_notes} WHERE revision_id = $1"),
            &[&revision_id],
        )
        .await?;
    let Some(row) = row else {
        return Err(KnowledgeError::Integrity);
    };
    let bytes: Vec<u8> = row.get("bytes");
    if bytes.len() as i64 != expected_bytes || sha256_hex(&bytes) != expected_sha {
        return Err(KnowledgeError::Integrity);
    }
    Ok(bytes)
}

async fn build_document_dto(
    tx: &WorkspaceTx<'_>,
    actor: &HumanActor,
    document_id: Uuid,
    include_text: bool,
    include_trash: bool,
) -> Result<Value, KnowledgeError> {
    let ctx = load_local_context(tx, actor, document_id, include_trash).await?;
    let t_work = ktable(&tx.schema, "work");
    let work_row = tx
        .tx
        .client()
        .query_one(
            &format!("SELECT parsing, failure, attempts FROM {t_work} WHERE revision_id = $1"),
            &[&ctx.revision_id],
        )
        .await?;
    let parsing: String = work_row.get("parsing");
    let failure: Option<String> = work_row.get("failure");
    let attempts: i32 = work_row.get("attempts");
    let can_retry = parsing == "failed"
        && failure.as_deref() == Some("provider")
        && attempts < ATTEMPTS_PER_REVISION;

    let mut obj = serde_json::Map::new();
    obj.insert("documentId".into(), json!(ctx.document_id));
    obj.insert("revisionId".into(), json!(ctx.revision_id));
    obj.insert("title".into(), json!(ctx.title));
    obj.insert("parsing".into(), json!(parsing));
    obj.insert("failure".into(), json!(failure));
    obj.insert("publicationId".into(), json!(ctx.lexical_publication_id));
    obj.insert("canRetry".into(), json!(can_retry));

    if let Some(gaps) = publication_gaps(tx, ctx.lexical_publication_id).await? {
        obj.insert("gaps".into(), gaps);
    }

    if ctx.original.get("kind").and_then(Value::as_str) == Some("file") {
        let file_id = ctx
            .original
            .get("fileId")
            .and_then(Value::as_str)
            .ok_or(KnowledgeError::NotFound)?;
        obj.insert("kind".into(), json!("file"));
        obj.insert("fileId".into(), json!(file_id));
        return Ok(Value::Object(obj));
    }

    obj.insert("kind".into(), json!("note"));
    if tx.common_version >= LEARNED_KNOWLEDGE_VERSION {
        let t_learned = ktable(&tx.schema, "learned");
        if let Some(lrow) = tx
            .tx
            .client()
            .query_opt(
                &format!(
                    "SELECT source_kind, source_id, run_id, learned_at FROM {t_learned} \
                     WHERE document_id = $1 AND owner_membership_id = $2"
                ),
                &[&document_id, &actor.membership_id],
            )
            .await?
        {
            let source_kind: String = lrow.get("source_kind");
            let source_id: Uuid = lrow.get("source_id");
            let run_id: Option<Uuid> = lrow.get("run_id");
            let learned_at: DateTime<Utc> = lrow.get("learned_at");
            obj.insert(
                "learned".into(),
                json!({
                    "from": source_kind,
                    "sourceId": source_id,
                    "runId": run_id,
                    "learnedAt": learned_at.to_rfc3339(),
                }),
            );
        }
    }
    if include_text {
        let bytes = read_note_bytes(tx, ctx.revision_id, &ctx.original).await?;
        let text = String::from_utf8(bytes).map_err(|_| KnowledgeError::Integrity)?;
        obj.insert("noteText".into(), json!(text));
    }

    Ok(Value::Object(obj))
}

// ---------------------------------------------------------------------------
// 1 & 10. Knowledge Search (POST /search & GET /search)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchFiltersInput {
    #[serde(default)]
    kinds: Option<Vec<String>>,
    #[serde(default)]
    source_ids: Vec<Uuid>,
    #[serde(default)]
    document_ids: Vec<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum SearchV2Request {
    Typing {
        query: String,
        #[serde(default)]
        filters: Option<SearchFiltersInput>,
    },
    Submitted {
        #[serde(rename = "commandId")]
        #[allow(dead_code)]
        command_id: Uuid,
        query: String,
        #[serde(default)]
        filters: Option<SearchFiltersInput>,
    },
    Continue {
        #[allow(dead_code)]
        continuation: String,
    },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchV1Query {
    query: String,
}

async fn run_knowledge_search(
    state: &AppState,
    workspace_id: Uuid,
    user_id: &str,
    query: &str,
    kinds: Vec<String>,
    source_ids: Vec<Uuid>,
    document_ids: Vec<Uuid>,
) -> Result<Value, KnowledgeError> {
    let trimmed = query.trim();
    if trimmed.is_empty() || trimmed.len() > 512 || !valid_text(trimmed) {
        return Err(KnowledgeError::InvalidRequest);
    }
    for k in &kinds {
        if !ALL_PROVIDERS.contains(&k.as_str()) {
            return Err(KnowledgeError::InvalidRequest);
        }
    }
    if source_ids.len() > 20 || document_ids.len() > 100 {
        return Err(KnowledgeError::InvalidRequest);
    }

    let keep = state
        .keep
        .as_deref()
        .ok_or(KnowledgeError::SearchUnavailable)?;
    let runtime = require_runtime(state)?;
    let user_id_owned = user_id.to_string();
    let ws_str = workspace_id.to_string();

    // Phase 1: enumerate authorized document IDs & their current lexical publication IDs.
    let kinds_clone = kinds.clone();
    let source_ids_clone = source_ids.clone();
    let document_ids_clone = document_ids.clone();
    let eligible_docs: Vec<(Uuid, Uuid)> = runtime
        .transaction_try(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    let t_docs = ktable(&tx.schema, "documents");
                    let t_sources = ktable(&tx.schema, "sources");
                    let t_local = ktable(&tx.schema, "local_revisions");
                    let t_keep = qualified(&tx.schema, "tf_keep_knowledge");

                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT d.id, d.lexical_publication_id \
                                 FROM {t_docs} d \
                                 JOIN {t_sources} s ON s.id = d.source_id \
                                 LEFT JOIN {t_local} l ON l.revision_id = d.observed_revision_id \
                                 WHERE d.tombstoned_at IS NULL \
                                   AND d.lexical_publication_id IS NOT NULL \
                                   AND s.state IN ('active', 'paused') \
                                   AND s.provider = ANY($1::text[]) \
                                   AND (cardinality($2::uuid[]) = 0 OR d.source_id = ANY($2::uuid[])) \
                                   AND (cardinality($3::uuid[]) = 0 OR d.id = ANY($3::uuid[])) \
                                   AND ( \
                                     (s.provider IN ('note', 'file') AND s.owner_membership_id = $4 AND l.owner_membership_id = $4 AND l.owner_user_id = $5) \
                                     OR (s.provider NOT IN ('note', 'file') AND s.owner_membership_id = $4) \
                                   ) \
                                 ORDER BY d.id \
                                 LIMIT 2000"
                            ),
                            &[
                                &kinds_clone,
                                &source_ids_clone,
                                &document_ids_clone,
                                &actor.membership_id,
                                &actor.user_id,
                            ],
                        )
                        .await?;

                    let mut docs: Vec<(Uuid, Uuid)> = rows
                        .iter()
                        .filter_map(|r| {
                            let doc_id: Uuid = r.get("id");
                            let pub_id: Option<Uuid> = r.get("lexical_publication_id");
                            pub_id.map(|p| (doc_id, p))
                        })
                        .collect();

                    // Filter out documents held in Keep if table is installed.
                    if tx.common_version >= KEEP_KNOWLEDGE_VERSION && !docs.is_empty() {
                        let d_ids: Vec<Uuid> = docs.iter().map(|(d, _)| *d).collect();
                        let p_ids: Vec<Uuid> = docs.iter().map(|(_, p)| *p).collect();
                        let held_rows = tx
                            .tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT k.document_id FROM {t_keep} k \
                                     JOIN unnest($1::uuid[], $2::uuid[]) AS p(document_id, publication_id) \
                                       ON p.document_id = k.document_id AND p.publication_id = k.publication_id \
                                     WHERE k.held"
                                ),
                                &[&d_ids, &p_ids],
                            )
                            .await?;
                        let held: HashSet<Uuid> =
                            held_rows.iter().map(|r| r.get("document_id")).collect();
                        if !held.is_empty() {
                            docs.retain(|(d, _)| !held.contains(d));
                        }
                    }

                    Ok::<_, KnowledgeError>(docs)
                })
            },
        )
        .await?;

    let valid_until = (Utc::now() + ChronoDuration::milliseconds(PERMISSION_AGE_MS)).to_rfc3339();
    if eligible_docs.is_empty() {
        return Ok(json!({
            "mode": "hybrid",
            "reason": null,
            "hits": [],
            "validUntil": valid_until,
            "continuation": null,
            "coverage": "complete",
            "bounded": true,
        }));
    }

    let allowed: HashMap<Uuid, Uuid> = eligible_docs.iter().copied().collect();
    let doc_id_strings: Vec<String> = eligible_docs.iter().map(|(d, _)| d.to_string()).collect();

    // Phase 2: query Keep in batches of KEEP_ALLOWLIST_LIMIT.
    let scope = keep_workspace_knowledge_scope(workspace_id);
    let mut raw_hits: Vec<(Uuid, Uuid, i32, f64)> = Vec::new();
    for chunk in doc_id_strings.chunks(KEEP_ALLOWLIST_LIMIT) {
        match keep
            .search_knowledge(
                &scope,
                trimmed,
                Some(chunk),
                None,
                Some(u64::from(KEEP_SEARCH_LIMIT)),
                Some(u64::from(KEEP_SEARCH_BUDGET_TOKENS)),
            )
            .await
        {
            KeepMemoryResult::Ok(resp) => {
                for hit in resp.hits {
                    let doc_str = hit
                        .source_id
                        .as_deref()
                        .or_else(|| hit.citation.as_ref().map(|c| c.source_id.as_str()));
                    let Some(doc_id) = doc_str.and_then(|s| Uuid::parse_str(s).ok()) else {
                        continue;
                    };
                    let Some(&expected_pub) = allowed.get(&doc_id) else {
                        continue;
                    };
                    let meta_pub = hit
                        .citation
                        .as_ref()
                        .and_then(|c| c.source_metadata.get("publicationId"))
                        .and_then(|s| Uuid::parse_str(s).ok());
                    if meta_pub != Some(expected_pub) {
                        continue;
                    }
                    let ordinal = hit
                        .citation
                        .as_ref()
                        .and_then(|c| c.episode_id.as_deref())
                        .and_then(|ep| ep.rsplit('#').next())
                        .and_then(|n| n.parse::<i32>().ok());
                    let Some(ordinal) = ordinal else {
                        continue;
                    };
                    if !(0..=4095).contains(&ordinal) {
                        continue;
                    }
                    raw_hits.push((doc_id, expected_pub, ordinal, hit.score));
                }
            }
            _ => return Err(KnowledgeError::SearchUnavailable),
        }
    }

    raw_hits.sort_by(|a, b| b.3.partial_cmp(&a.3).unwrap_or(std::cmp::Ordering::Equal));
    raw_hits.truncate(20);

    if raw_hits.is_empty() {
        return Ok(json!({
            "mode": "hybrid",
            "reason": null,
            "hits": [],
            "validUntil": valid_until,
            "continuation": null,
            "coverage": "complete",
            "bounded": true,
        }));
    }

    // Phase 3: hydrate chunks & reauthorize inside a read transaction.
    let user_id_owned2 = user_id.to_string();
    let hits: Vec<Value> = runtime
        .transaction_try(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let _actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned2,
                        LockMode::Read,
                    )
                    .await?;
                    let t_pubs = ktable(&tx.schema, "publications");
                    let t_revs = ktable(&tx.schema, "revisions");
                    let t_docs = ktable(&tx.schema, "documents");
                    let t_sources = ktable(&tx.schema, "sources");
                    let t_chunks = ktable(&tx.schema, "chunks");

                    let pub_ids: Vec<Uuid> = raw_hits.iter().map(|(_, p, _, _)| *p).collect();
                    let gapped = gapped_publications(tx, &pub_ids).await?;

                    let mut out = Vec::new();
                    for (doc_id, pub_id, ordinal, _score) in raw_hits {
                        let row = tx
                            .tx
                            .client()
                            .query_opt(
                                &format!(
                                    "SELECT d.source_id, s.access_epoch, s.provider, s.synced_at, \
                                            p.revision_id, p.created_at AS indexed_at, \
                                            r.title, r.created_at AS observed_at, left(r.source_revision, 200) AS source_revision, \
                                            c.heading, c.passage, c.source_offset \
                                     FROM {t_pubs} p \
                                     JOIN {t_docs} d ON d.id = p.document_id \
                                     JOIN {t_sources} s ON s.id = d.source_id \
                                     JOIN {t_revs} r ON r.id = p.revision_id \
                                     JOIN {t_chunks} c ON c.publication_id = p.id AND c.ordinal = $2 \
                                     WHERE p.id = $1 AND d.id = $3 AND d.tombstoned_at IS NULL \
                                       AND d.lexical_publication_id = p.id"
                                ),
                                &[&pub_id, &ordinal, &doc_id],
                            )
                            .await?;
                        let Some(row) = row else {
                            continue;
                        };
                        let source_id: Uuid = row.get("source_id");
                        let access_epoch: i32 = row.get("access_epoch");
                        let provider: String = row.get("provider");
                        let synced_at: Option<DateTime<Utc>> = row.get("synced_at");
                        let revision_id: Uuid = row.get("revision_id");
                        let indexed_at: DateTime<Utc> = row.get("indexed_at");
                        let title: String = row.get("title");
                        let observed_at: DateTime<Utc> = row.get("observed_at");
                        let source_revision: String = row.get("source_revision");
                        let heading: String = row.get("heading");
                        let passage: String = row.get("passage");
                        let source_offset: Value = row.get("source_offset");

                        let external = matches!(
                            provider.as_str(),
                            "google" | "slack" | "github" | "confluence" | "jira"
                        );
                        let mut hit_obj = serde_json::Map::new();
                        hit_obj.insert("title".into(), json!(title));
                        hit_obj.insert("text".into(), json!(passage));
                        hit_obj.insert("heading".into(), json!(heading));
                        hit_obj.insert(
                            "citation".into(),
                            json!({
                                "kind": "knowledge-document",
                                "workspaceId": workspace_id,
                                "sourceId": source_id,
                                "documentId": doc_id,
                                "revisionId": revision_id,
                                "publicationId": pub_id,
                                "accessEpoch": access_epoch,
                                "ordinal": ordinal,
                            }),
                        );
                        hit_obj.insert(
                            "freshness".into(),
                            json!({
                                "indexedAt": indexed_at.to_rfc3339(),
                                "observedAt": observed_at.to_rfc3339(),
                                "sourceRevision": if external { Some(source_revision) } else { None },
                                "sourceSyncedAt": synced_at.map(|t| t.to_rfc3339()),
                            }),
                        );
                        if let Some(loc) = parse_location(&source_offset) {
                            hit_obj.insert("location".into(), loc);
                        }
                        if gapped.contains(&pub_id) {
                            hit_obj.insert("coverageGaps".into(), json!(true));
                        }
                        out.push(Value::Object(hit_obj));
                    }
                    Ok::<_, KnowledgeError>(out)
                })
            },
        )
        .await?;

    Ok(json!({
        "mode": "hybrid",
        "reason": null,
        "hits": hits,
        "validUntil": valid_until,
        "continuation": null,
        "coverage": "complete",
        "bounded": true,
    }))
}

async fn search_knowledge_v2_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Json(body): Json<SearchV2Request>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    match body {
        SearchV2Request::Typing { query, filters }
        | SearchV2Request::Submitted { query, filters, .. } => {
            let kinds = filters
                .as_ref()
                .and_then(|f| f.kinds.clone())
                .unwrap_or_else(|| ALL_PROVIDERS.iter().map(|s| (*s).to_string()).collect());
            let source_ids = filters
                .as_ref()
                .map(|f| f.source_ids.clone())
                .unwrap_or_default();
            let document_ids = filters
                .as_ref()
                .map(|f| f.document_ids.clone())
                .unwrap_or_default();
            let result = run_knowledge_search(
                &state,
                workspace_id,
                &user.id,
                &query,
                kinds,
                source_ids,
                document_ids,
            )
            .await?;
            Ok(Json(result))
        }
        SearchV2Request::Continue { .. } => {
            let valid_until =
                (Utc::now() + ChronoDuration::milliseconds(PERMISSION_AGE_MS)).to_rfc3339();
            Ok(Json(json!({
                "mode": "hybrid",
                "reason": null,
                "hits": [],
                "validUntil": valid_until,
                "continuation": null,
                "coverage": "complete",
                "bounded": true,
            })))
        }
    }
}

async fn search_knowledge_v1_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<SearchV1Query>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let result = run_knowledge_search(
        &state,
        workspace_id,
        &user.id,
        &query.query,
        vec!["note".to_string(), "file".to_string()],
        Vec::new(),
        Vec::new(),
    )
    .await?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 2. Source Failures (GET /sources/{sourceId}/failures)
// ---------------------------------------------------------------------------

async fn list_source_failures_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, source_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let source_id = parse_uuid(&source_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    let t_sources = ktable(&tx.schema, "sources");
                    let t_docs = ktable(&tx.schema, "documents");
                    let t_revs = ktable(&tx.schema, "revisions");
                    let t_work = ktable(&tx.schema, "work");
                    let t_profiles = ktable(&tx.schema, "parse_profiles");
                    let t_gh_items = ktable(&tx.schema, "github_items");

                    let source_row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT owner_membership_id, state, synced_at FROM {t_sources} WHERE id = $1"
                            ),
                            &[&source_id],
                        )
                        .await?;
                    let Some(srow) = source_row else {
                        return Err(KnowledgeError::NotFound);
                    };
                    let owner_mid: Uuid = srow.get("owner_membership_id");
                    let state_str: String = srow.get("state");
                    let synced_at: Option<DateTime<Utc>> = srow.get("synced_at");
                    if owner_mid != actor.membership_id || state_str == "removed" {
                        return Err(KnowledgeError::NotFound);
                    }

                    let limit_plus_one = SOURCE_FAILURE_LIMIT + 1;
                    let gh_reasons: Vec<String> =
                        GITHUB_REASONS.iter().map(|s| (*s).to_string()).collect();
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "WITH docs AS ( \
                                   SELECT d.id::text AS id, d.id AS document_id, r.title, r.canonical_url, \
                                          r.created_at AS observed_at, w.attempts, \
                                          CASE WHEN w.parsing IN ('failed', 'ocr-unavailable') THEN w.parsing ELSE 'raw-text' END AS status, \
                                          CASE WHEN w.parsing IN ('failed', 'ocr-unavailable') THEN COALESCE(w.failure, 'provider') ELSE f.profile->>'fallback' END AS reason \
                                   FROM {t_docs} d \
                                   JOIN {t_revs} r ON r.id = d.observed_revision_id \
                                   JOIN {t_work} w ON w.revision_id = r.id \
                                   LEFT JOIN {t_profiles} f ON f.publication_id = d.lexical_publication_id \
                                   WHERE d.source_id = $1 AND d.tombstoned_at IS NULL \
                                     AND (w.parsing IN ('failed', 'ocr-unavailable') OR f.profile ? 'fallback') \
                                 ), github AS ( \
                                   SELECT 'github:' || i.native_id AS id, d.id AS document_id, \
                                          COALESCE(r.title, i.native_id) AS title, r.canonical_url, \
                                          r.created_at AS observed_at, 0 AS attempts, 'failed' AS status, \
                                          CASE WHEN i.failure = ANY($3::text[]) THEN i.failure ELSE 'provider' END AS reason \
                                   FROM {t_gh_items} i \
                                   LEFT JOIN {t_docs} d ON d.id = i.document_id AND d.tombstoned_at IS NULL \
                                   LEFT JOIN {t_revs} r ON r.id = d.observed_revision_id \
                                   WHERE i.source_id = $1 AND i.failure IS NOT NULL AND i.failure <> $4 \
                                     AND (i.document_id IS NULL OR d.id IS NOT NULL) \
                                     AND NOT EXISTS (SELECT 1 FROM docs WHERE docs.document_id = i.document_id) \
                                 ) \
                                 SELECT * FROM (SELECT * FROM docs UNION ALL SELECT * FROM github) failures \
                                 ORDER BY (status <> 'raw-text') DESC, observed_at DESC NULLS LAST, id \
                                 LIMIT $2"
                            ),
                            &[&source_id, &limit_plus_one, &gh_reasons, &GITHUB_DENIED_MARKER],
                        )
                        .await?;

                    let truncated = rows.len() as i64 > SOURCE_FAILURE_LIMIT;
                    let items: Vec<Value> = rows
                        .iter()
                        .take(SOURCE_FAILURE_LIMIT as usize)
                        .map(|r| {
                            let id: String = r.get("id");
                            let document_id: Option<Uuid> = r.get("document_id");
                            let title: String = r.get("title");
                            let canonical_url: Option<String> = r.get("canonical_url");
                            let status: String = r.get("status");
                            let reason: String = r.get("reason");
                            let attempts: i32 = r.get("attempts");
                            let observed_at: Option<DateTime<Utc>> = r.get("observed_at");
                            json!({
                                "id": id,
                                "documentId": document_id,
                                "title": title,
                                "canonicalUrl": canonical_url,
                                "status": status,
                                "reason": reason,
                                "attempts": attempts,
                                "observedAt": observed_at.map(|t| t.to_rfc3339()),
                            })
                        })
                        .collect();

                    Ok::<_, KnowledgeError>(json!({
                        "sourceId": source_id,
                        "syncedAt": synced_at.map(|t| t.to_rfc3339()),
                        "items": items,
                        "truncated": truncated,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 3 & 4. Knowledge Settings (GET & PUT /settings)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateSettingsBody {
    media_recognition: bool,
}

async fn read_settings_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let installed = tx.common_version >= MEDIA_STORAGE_VERSION;
                    let media_recognition = if installed {
                        let t_settings = ktable(&tx.schema, "settings");
                        tx.tx
                            .client()
                            .query_opt(
                                &format!(
                                    "SELECT media_recognition FROM {t_settings} WHERE version = 1"
                                ),
                                &[],
                            )
                            .await?
                            .map(|r| r.get::<_, bool>("media_recognition"))
                            .unwrap_or(true)
                    } else {
                        true
                    };
                    Ok::<_, KnowledgeError>(json!({
                        "mediaRecognition": media_recognition,
                        "canManage": member.role == WorkspaceRole::Admin && installed,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn update_settings_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Json(body): Json<UpdateSettingsBody>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    if member.role != WorkspaceRole::Admin || tx.common_version < MEDIA_STORAGE_VERSION {
                        return Err(KnowledgeError::AdminRequired);
                    }
                    let t_settings = ktable(&tx.schema, "settings");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_settings} SET media_recognition = $1, updated_at = clock_timestamp() \
                                 WHERE version = 1"
                            ),
                            &[&body.media_recognition],
                        )
                        .await?;
                    Ok::<_, KnowledgeError>(json!({
                        "mediaRecognition": body.media_recognition,
                        "canManage": true,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 5 & 6. List & Read Documents (GET /documents & GET /documents/{documentId})
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListDocumentsQuery {
    cursor: Option<Uuid>,
    filter: Option<String>,
}

async fn list_documents_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<ListDocumentsQuery>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    if let Some(ref f) = query.filter
        && f != "learned"
    {
        return Err(KnowledgeError::InvalidRequest);
    }
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let learned_only = query.filter.as_deref() == Some("learned");
                    if learned_only && tx.common_version < LEARNED_KNOWLEDGE_VERSION {
                        return Ok::<_, KnowledgeError>(json!({
                            "items": [],
                            "nextCursor": null,
                        }));
                    }
                    let t_docs = ktable(&tx.schema, "documents");
                    let t_local = ktable(&tx.schema, "local_revisions");
                    let t_sources = ktable(&tx.schema, "sources");
                    let learned_clause = if learned_only {
                        let t_learned = ktable(&tx.schema, "learned");
                        format!(
                            "AND EXISTS (SELECT 1 FROM {t_learned} k \
                             WHERE k.document_id = d.id AND k.owner_membership_id = $1)"
                        )
                    } else {
                        String::new()
                    };
                    let limit_plus_one = DOCUMENT_LIST_LIMIT + 1;
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT d.id FROM {t_docs} d \
                                 JOIN {t_local} l ON l.revision_id = d.observed_revision_id \
                                 JOIN {t_sources} s ON s.id = d.source_id \
                                 WHERE l.owner_membership_id = $1 AND l.owner_user_id = $2 \
                                   AND s.owner_membership_id = $1 \
                                   AND d.tombstoned_at IS NULL AND s.state IN ('active', 'paused') \
                                   AND ($3::uuid IS NULL OR d.id > $3) {learned_clause} \
                                 ORDER BY d.id LIMIT $4"
                            ),
                            &[
                                &actor.membership_id,
                                &actor.user_id,
                                &query.cursor,
                                &limit_plus_one,
                            ],
                        )
                        .await?;

                    let has_more = rows.len() as i64 > DOCUMENT_LIST_LIMIT;
                    let page_ids: Vec<Uuid> = rows
                        .iter()
                        .take(DOCUMENT_LIST_LIMIT as usize)
                        .map(|r| r.get("id"))
                        .collect();

                    let mut items = Vec::with_capacity(page_ids.len());
                    for id in &page_ids {
                        match build_document_dto(tx, &actor, *id, false, true).await {
                            Ok(dto) => items.push(dto),
                            Err(KnowledgeError::NotFound) => {}
                            Err(err) => return Err(err),
                        }
                    }
                    let next_cursor = if has_more {
                        page_ids.last().copied()
                    } else {
                        None
                    };
                    Ok::<_, KnowledgeError>(json!({
                        "items": items,
                        "nextCursor": next_cursor,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn read_document_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, document_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let document_id = parse_uuid(&document_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let dto = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    build_document_dto(tx, &actor, document_id, true, true).await
                })
            },
        )
        .await?;

    Ok(Json(dto))
}

// ---------------------------------------------------------------------------
// 7. Save Document (PUT /documents/{documentId})
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum SaveInput {
    Note {
        text: String,
    },
    File {
        #[serde(rename = "fileId")]
        file_id: Uuid,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveDocumentBody {
    command_id: Uuid,
    expected_revision_id: Option<Uuid>,
    title: String,
    input: SaveInput,
}

async fn save_document_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, document_id_raw)): Path<(String, String)>,
    Json(body): Json<SaveDocumentBody>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let document_id = parse_uuid(&document_id_raw)?;
    let title = body.title.trim().to_string();
    if title.is_empty() || title.len() > 512 || !valid_text(&title) {
        return Err(KnowledgeError::InvalidRequest);
    }

    let (kind_str, note_bytes_opt, file_id_opt, canonical_input_json) = match &body.input {
        SaveInput::Note { text } => {
            if text.is_empty() || text.len() > MAX_NOTE_BYTES || !valid_text(text) {
                return Err(KnowledgeError::Quota);
            }
            let bytes = text.as_bytes().to_vec();
            let j = json!({
                "commandId": body.command_id,
                "documentId": document_id,
                "expectedRevisionId": body.expected_revision_id,
                "title": title,
                "input": { "kind": "note", "text": text },
            });
            ("note", Some(bytes), None, j)
        }
        SaveInput::File { file_id } => {
            let j = json!({
                "commandId": body.command_id,
                "documentId": document_id,
                "expectedRevisionId": body.expected_revision_id,
                "title": title,
                "input": { "kind": "file", "fileId": file_id },
            });
            ("file", None, Some(*file_id), j)
        }
    };

    let fingerprint = sha256_hex(canonical_input_json.to_string().as_bytes());
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let dto = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let t_docs = ktable(&tx.schema, "documents");
                    let t_sources = ktable(&tx.schema, "sources");
                    let t_revs = ktable(&tx.schema, "revisions");
                    let t_local = ktable(&tx.schema, "local_revisions");
                    let t_commands = ktable(&tx.schema, "commands");
                    let t_work = ktable(&tx.schema, "work");
                    let t_notes = ktable(&tx.schema, "note_originals");
                    let t_jobs = ktable(&tx.schema, "jobs");

                    let existing_doc = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT observed_revision_id FROM {t_docs} WHERE id = $1 FOR UPDATE"
                            ),
                            &[&document_id],
                        )
                        .await?;
                    if existing_doc.is_some() {
                        load_local_context(tx, &actor, document_id, false).await?;
                    } else if body.expected_revision_id.is_some() {
                        return Err(KnowledgeError::NotFound);
                    }

                    // Check command replay
                    if let Some(replay) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT owner_membership_id, owner_user_id, command_fingerprint \
                                 FROM {t_local} WHERE revision_id = $1"
                            ),
                            &[&body.command_id],
                        )
                        .await?
                    {
                        let r_mid: Uuid = replay.get("owner_membership_id");
                        let r_uid: String = replay.get("owner_user_id");
                        let r_fp: String = replay.get("command_fingerprint");
                        if r_mid != actor.membership_id || r_uid != actor.user_id {
                            return Err(KnowledgeError::NotFound);
                        }
                        if r_fp != fingerprint {
                            return Err(KnowledgeError::Conflict);
                        }
                        let current = load_local_context(tx, &actor, document_id, false).await?;
                        if current.revision_id != body.command_id {
                            return Err(KnowledgeError::Superseded);
                        }
                        return build_document_dto(tx, &actor, document_id, true, false).await;
                    }

                    if tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT 1 FROM {t_commands} WHERE command_id = $1"),
                            &[&body.command_id],
                        )
                        .await?
                        .is_some()
                    {
                        return Err(KnowledgeError::Conflict);
                    }

                    // Deduplicate file promotions per member & file
                    if let Some(file_id) = file_id_opt
                        && existing_doc.is_none()
                    {
                        let lock_key = format!("knowledge-file:{}:{file_id}", actor.membership_id);
                        tx.tx
                            .client()
                            .execute(
                                "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
                                &[&lock_key],
                            )
                            .await?;
                        if let Some(dup) = tx
                            .tx
                            .client()
                            .query_opt(
                                &format!(
                                    "SELECT d.id FROM {t_docs} d \
                                     JOIN {t_revs} r ON r.id = d.observed_revision_id \
                                     JOIN {t_local} l ON l.revision_id = d.observed_revision_id \
                                     JOIN {t_sources} s ON s.id = d.source_id \
                                     WHERE l.owner_membership_id = $1 AND l.owner_user_id = $2 \
                                       AND s.owner_membership_id = $1 \
                                       AND d.tombstoned_at IS NULL AND s.state IN ('active', 'paused') \
                                       AND r.original->>'kind' = 'file' AND r.original->>'fileId' = $3 \
                                     ORDER BY d.id LIMIT 1"
                                ),
                                &[&actor.membership_id, &actor.user_id, &file_id.to_string()],
                            )
                            .await?
                        {
                            let dup_id: Uuid = dup.get("id");
                            if let Ok(dto) = build_document_dto(tx, &actor, dup_id, true, false).await
                            {
                                return Ok(dto);
                            }
                        }
                    }

                    // Verify optimistic lock on existing doc
                    if let Some(ref existing) = existing_doc {
                        let current_rev: Option<Uuid> = existing.get("observed_revision_id");
                        if current_rev != body.expected_revision_id {
                            return Err(KnowledgeError::Conflict);
                        }
                    }

                    // Resolve file metadata if promoting a file
                    let (filename, media_type, original_bytes, original_json) = if let Some(file_id) = file_id_opt {
                        let t_files = qualified(&tx.schema, "tf_files");
                        let frow = tx
                            .tx
                            .client()
                            .query_opt(
                                &format!(
                                    "SELECT name, media_type, sha256, size, trashed_at, deleting_at \
                                     FROM {t_files} WHERE id = $1"
                                ),
                                &[&file_id],
                            )
                            .await?
                            .ok_or(KnowledgeError::NotFound)?;
                        let deleting_at: Option<DateTime<Utc>> = frow.get("deleting_at");
                        let trashed_at: Option<DateTime<Utc>> = frow.get("trashed_at");
                        if deleting_at.is_some() || trashed_at.is_some() {
                            return Err(KnowledgeError::NotFound);
                        }
                        let name: String = frow.get("name");
                        let mtype: String = frow
                            .get::<_, Option<String>>("media_type")
                            .unwrap_or_else(|| "application/octet-stream".to_string());
                        let sha: String = frow
                            .get::<_, Option<String>>("sha256")
                            .ok_or(KnowledgeError::Integrity)?;
                        let size: i32 = frow
                            .get::<_, Option<i32>>("size")
                            .ok_or(KnowledgeError::Integrity)?;
                        if size < 1 || size as usize > MAX_NOTE_BYTES {
                            return Err(KnowledgeError::Quota);
                        }
                        (
                            name,
                            mtype,
                            size,
                            json!({
                                "kind": "file",
                                "fileId": file_id,
                                "sha256": sha,
                                "bytes": size,
                            }),
                        )
                    } else {
                        let bytes = note_bytes_opt.as_ref().expect("note bytes present");
                        let size = bytes.len() as i32;
                        (
                            "note.md".to_string(),
                            "text/markdown".to_string(),
                            size,
                            json!({
                                "kind": "object",
                                "key": body.command_id,
                                "sha256": sha256_hex(bytes),
                                "bytes": size,
                            }),
                        )
                    };

                    // Ensure per-member local source exists
                    let source_id =
                        deterministic_uuid(&format!("local:{}:{kind_str}", actor.membership_id));
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_sources} (id, provider, account_namespace, selection, owner_membership_id) \
                                 VALUES ($1, $2, $3, 'local', $4) ON CONFLICT (id) DO NOTHING"
                            ),
                            &[
                                &source_id,
                                &kind_str,
                                &actor.membership_id.to_string(),
                                &actor.membership_id,
                            ],
                        )
                        .await?;

                    // Upsert document
                    if existing_doc.is_none() {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_docs} (id, source_id, native_id, observed_revision_id) \
                                     VALUES ($1, $2, $3, NULL)"
                                ),
                                &[&document_id, &source_id, &document_id.to_string()],
                            )
                            .await?;
                    }

                    // Insert revision
                    let parser_profile = json!({
                        "id": "local-ingestion-v1",
                        "engine": "text",
                        "version": "1",
                        "normalization": "pending",
                        "ocr": "disabled",
                    });
                    let empty_sources = json!([]);
                    let rev_fingerprint = sha256_hex(
                        json!({
                            "title": title,
                            "original": original_json,
                            "parserProfile": parser_profile,
                            "sources": empty_sources,
                        })
                        .to_string()
                        .as_bytes(),
                    );
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_revs} \
                                   (id, document_id, source_revision, title, canonical_url, original, original_bytes, parser_profile, sources, fingerprint) \
                                 VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8, $9)"
                            ),
                            &[
                                &body.command_id,
                                &document_id,
                                &body.command_id.to_string(),
                                &title,
                                &original_json,
                                &original_bytes,
                                &parser_profile,
                                &empty_sources,
                                &rev_fingerprint,
                            ],
                        )
                        .await?;

                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_docs} SET observed_revision_id = $2 WHERE id = $1"
                            ),
                            &[&document_id, &body.command_id],
                        )
                        .await?;

                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_work} (revision_id, parsing, failure, attempts) \
                                 VALUES ($1, 'queued', NULL, 0)"
                            ),
                            &[&body.command_id],
                        )
                        .await?;

                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_local} \
                                   (revision_id, owner_membership_id, owner_user_id, filename, media_type, command_fingerprint) \
                                 VALUES ($1, $2, $3, $4, $5, $6)"
                            ),
                            &[
                                &body.command_id,
                                &actor.membership_id,
                                &actor.user_id,
                                &filename,
                                &media_type,
                                &fingerprint,
                            ],
                        )
                        .await?;

                    if let Some(bytes) = note_bytes_opt {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_notes} (revision_id, bytes) VALUES ($1, $2)"
                                ),
                                &[&body.command_id, &bytes],
                            )
                            .await?;
                    }

                    tx.tx
                        .client()
                        .execute(
                            &format!("INSERT INTO {t_jobs} (revision_id) VALUES ($1)"),
                            &[&body.command_id],
                        )
                        .await?;

                    build_document_dto(tx, &actor, document_id, true, false).await
                })
            },
        )
        .await?;

    Ok(Json(dto))
}

// ---------------------------------------------------------------------------
// 8 & 9. Retry & Remove Document (POST /documents/{documentId}/{retry,remove})
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocumentCommandBody {
    command_id: Uuid,
    expected_revision_id: Uuid,
}

async fn execute_document_command(
    state: &AppState,
    workspace_id: Uuid,
    user_id: &str,
    document_id: Uuid,
    body: DocumentCommandBody,
    action: &'static str,
) -> Result<(), KnowledgeError> {
    let fingerprint = sha256_hex(
        json!({
            "action": action,
            "commandId": body.command_id,
            "documentId": document_id,
            "expectedRevisionId": body.expected_revision_id,
        })
        .to_string()
        .as_bytes(),
    );
    let runtime = require_runtime(state)?;
    let user_id_owned = user_id.to_string();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let t_local = ktable(&tx.schema, "local_revisions");
                    let t_commands = ktable(&tx.schema, "commands");
                    let t_revs = ktable(&tx.schema, "revisions");
                    let t_docs = ktable(&tx.schema, "documents");
                    let t_work = ktable(&tx.schema, "work");
                    let t_jobs = ktable(&tx.schema, "jobs");

                    // Verify ownership of expected revision
                    let local_owner = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT owner_membership_id, owner_user_id FROM {t_local} WHERE revision_id = $1"
                            ),
                            &[&body.expected_revision_id],
                        )
                        .await?;
                    let Some(lrow) = local_owner else {
                        return Err(KnowledgeError::NotFound);
                    };
                    if lrow.get::<_, Uuid>("owner_membership_id") != actor.membership_id
                        || lrow.get::<_, String>("owner_user_id") != actor.user_id
                    {
                        return Err(KnowledgeError::NotFound);
                    }

                    // Check command replay
                    if let Some(replay) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT fingerprint FROM {t_commands} WHERE command_id = $1"),
                            &[&body.command_id],
                        )
                        .await?
                    {
                        if replay.get::<_, String>("fingerprint") != fingerprint {
                            return Err(KnowledgeError::Conflict);
                        }
                        return Ok(());
                    }

                    if tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT 1 FROM {t_revs} WHERE id = $1"),
                            &[&body.command_id],
                        )
                        .await?
                        .is_some()
                    {
                        return Err(KnowledgeError::Conflict);
                    }

                    let ctx = load_local_context(tx, &actor, document_id, false).await?;
                    if ctx.revision_id != body.expected_revision_id {
                        return Err(KnowledgeError::Conflict);
                    }

                    if action == "remove" {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_docs} \
                                     SET tombstoned_at = clock_timestamp(), \
                                         retain_until = clock_timestamp() + interval '30 days', \
                                         lexical_publication_id = NULL \
                                     WHERE id = $1"
                                ),
                                &[&document_id],
                            )
                            .await?;
                        let _ = ctx.tombstoned_at;
                        let _ = ctx.source_id;
                    } else {
                        let wrow = tx
                            .tx
                            .client()
                            .query_one(
                                &format!(
                                    "SELECT parsing, failure, attempts FROM {t_work} WHERE revision_id = $1"
                                ),
                                &[&body.expected_revision_id],
                            )
                            .await?;
                        let parsing: String = wrow.get("parsing");
                        let failure: Option<String> = wrow.get("failure");
                        let attempts: i32 = wrow.get("attempts");
                        if !(parsing == "failed"
                            && failure.as_deref() == Some("provider")
                            && attempts < ATTEMPTS_PER_REVISION)
                        {
                            return Err(KnowledgeError::Conflict);
                        }
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_work} SET parsing = 'queued', failure = NULL \
                                     WHERE revision_id = $1"
                                ),
                                &[&body.expected_revision_id],
                            )
                            .await?;
                    }

                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_jobs} \
                                 SET generation = generation + 1, lease_token = NULL, lease_until = NULL, \
                                     dispatched_at = NULL, dispatch_after = clock_timestamp() \
                                 WHERE revision_id = $1"
                            ),
                            &[&body.expected_revision_id],
                        )
                        .await?;

                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_commands} (command_id, revision_id, action, fingerprint) \
                                 VALUES ($1, $2, $3, $4)"
                            ),
                            &[
                                &body.command_id,
                                &body.expected_revision_id,
                                &action,
                                &fingerprint,
                            ],
                        )
                        .await?;

                    Ok::<_, KnowledgeError>(())
                })
            },
        )
        .await
}

async fn retry_document_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, document_id_raw)): Path<(String, String)>,
    Json(body): Json<DocumentCommandBody>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let document_id = parse_uuid(&document_id_raw)?;
    execute_document_command(&state, workspace_id, &user.id, document_id, body, "retry").await?;

    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();
    let dto = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    build_document_dto(tx, &actor, document_id, true, true).await
                })
            },
        )
        .await?;
    Ok(Json(dto))
}

async fn remove_document_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, document_id_raw)): Path<(String, String)>,
    Json(body): Json<DocumentCommandBody>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let document_id = parse_uuid(&document_id_raw)?;
    let expected_revision_id = body.expected_revision_id;
    execute_document_command(&state, workspace_id, &user.id, document_id, body, "remove").await?;
    Ok(Json(json!({
        "documentId": document_id,
        "revisionId": expected_revision_id,
        "removed": true,
    })))
}

// ---------------------------------------------------------------------------
// 11 & 12. Evidence & Citations (POST /evidence & GET /citations/{citationId})
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KnowledgeCitationBody {
    kind: String,
    workspace_id: Uuid,
    source_id: Uuid,
    document_id: Uuid,
    revision_id: Uuid,
    publication_id: Uuid,
    access_epoch: i32,
    ordinal: i32,
}

async fn read_evidence_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Json(citation): Json<KnowledgeCitationBody>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    if citation.kind != "knowledge-document"
        || citation.workspace_id != workspace_id
        || citation.access_epoch < 1
        || !(0..=4095).contains(&citation.ordinal)
    {
        return Err(KnowledgeError::InvalidRequest);
    }
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    let t_pubs = ktable(&tx.schema, "publications");
                    let t_revs = ktable(&tx.schema, "revisions");
                    let t_docs = ktable(&tx.schema, "documents");
                    let t_sources = ktable(&tx.schema, "sources");
                    let t_chunks = ktable(&tx.schema, "chunks");

                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT d.source_id, s.provider, s.owner_membership_id, s.state AS source_state, \
                                        s.access_epoch, r.title, r.original, \
                                        c.heading, c.passage, c.source_offset \
                                 FROM {t_pubs} p \
                                 JOIN {t_docs} d ON d.id = p.document_id \
                                 JOIN {t_sources} s ON s.id = d.source_id \
                                 JOIN {t_revs} r ON r.id = p.revision_id \
                                 JOIN {t_chunks} c ON c.publication_id = p.id AND c.ordinal = $4 \
                                 WHERE p.id = $1 AND d.id = $2 AND p.revision_id = $3 \
                                   AND d.tombstoned_at IS NULL AND d.lexical_publication_id = p.id"
                            ),
                            &[
                                &citation.publication_id,
                                &citation.document_id,
                                &citation.revision_id,
                                &citation.ordinal,
                            ],
                        )
                        .await?;
                    let Some(row) = row else {
                        return Err(KnowledgeError::NotFound);
                    };

                    let source_id: Uuid = row.get("source_id");
                    let provider: String = row.get("provider");
                    let owner_mid: Uuid = row.get("owner_membership_id");
                    let source_state: String = row.get("source_state");
                    let access_epoch: i32 = row.get("access_epoch");
                    if source_id != citation.source_id
                        || access_epoch != citation.access_epoch
                        || owner_mid != actor.membership_id
                        || (source_state != "active" && source_state != "paused")
                    {
                        return Err(KnowledgeError::NotFound);
                    }

                    let title: String = row.get("title");
                    let original_val: Value = row.get("original");
                    let heading: String = row.get("heading");
                    let passage: String = row.get("passage");
                    let source_offset: Value = row.get("source_offset");

                    let original_desc = match provider.as_str() {
                        "file" => {
                            let file_id = original_val
                                .get("fileId")
                                .and_then(Value::as_str)
                                .ok_or(KnowledgeError::NotFound)?;
                            json!({ "kind": "file", "fileId": file_id })
                        }
                        "conversation" => {
                            let conv_id = original_val
                                .get("conversationId")
                                .and_then(Value::as_str)
                                .ok_or(KnowledgeError::NotFound)?;
                            json!({ "kind": "conversation", "conversationId": conv_id })
                        }
                        other => json!({ "kind": other }),
                    };

                    let gapped = gapped_publications(tx, &[citation.publication_id]).await?;
                    let valid_until =
                        (Utc::now() + ChronoDuration::milliseconds(PERMISSION_AGE_MS)).to_rfc3339();
                    let mut out = serde_json::Map::new();
                    out.insert("title".into(), json!(title));
                    out.insert("text".into(), json!(passage));
                    out.insert("heading".into(), json!(heading));
                    out.insert("citation".into(), json!(citation));
                    if let Some(loc) = parse_location(&source_offset) {
                        out.insert("location".into(), loc);
                    }
                    if !gapped.is_empty() {
                        out.insert("coverageGaps".into(), json!(true));
                    }
                    out.insert("original".into(), original_desc);
                    out.insert("validUntil".into(), json!(valid_until));
                    Ok::<_, KnowledgeError>(Value::Object(out))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn read_citation_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, citation_id)): Path<(String, String)>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let (pub_str, ord_str) = citation_id
        .split_once(':')
        .ok_or(KnowledgeError::InvalidRequest)?;
    let publication_id = parse_uuid(pub_str)?;
    let ordinal: i32 = ord_str
        .parse()
        .map_err(|_| KnowledgeError::InvalidRequest)?;
    if !(0..=4095).contains(&ordinal) {
        return Err(KnowledgeError::InvalidRequest);
    }

    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    let t_pubs = ktable(&tx.schema, "publications");
                    let t_revs = ktable(&tx.schema, "revisions");
                    let t_docs = ktable(&tx.schema, "documents");
                    let t_sources = ktable(&tx.schema, "sources");
                    let t_chunks = ktable(&tx.schema, "chunks");

                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT s.provider, s.owner_membership_id, s.state AS source_state, \
                                        r.title, c.heading, c.passage, c.source_offset \
                                 FROM {t_pubs} p \
                                 JOIN {t_docs} d ON d.id = p.document_id \
                                 JOIN {t_sources} s ON s.id = d.source_id \
                                 JOIN {t_revs} r ON r.id = p.revision_id \
                                 JOIN {t_chunks} c ON c.publication_id = p.id AND c.ordinal = $2 \
                                 WHERE p.id = $1 AND d.tombstoned_at IS NULL \
                                   AND d.lexical_publication_id = p.id"
                            ),
                            &[&publication_id, &ordinal],
                        )
                        .await?;
                    let Some(row) = row else {
                        return Err(KnowledgeError::NotFound);
                    };

                    let owner_mid: Uuid = row.get("owner_membership_id");
                    let source_state: String = row.get("source_state");
                    if owner_mid != actor.membership_id
                        || (source_state != "active" && source_state != "paused")
                    {
                        return Err(KnowledgeError::NotFound);
                    }

                    let provider: String = row.get("provider");
                    let title: String = row.get("title");
                    let heading: String = row.get("heading");
                    let passage: String = row.get("passage");
                    let source_offset: Value = row.get("source_offset");
                    let (text, truncated) = clip_chars(&passage, PASSAGE_CHAR_LIMIT);

                    let mut out = serde_json::Map::new();
                    out.insert("citationId".into(), json!(citation_id));
                    out.insert("title".into(), json!(title));
                    out.insert("heading".into(), json!(heading));
                    out.insert("text".into(), json!(text));
                    out.insert("truncated".into(), json!(truncated));
                    if let Some(loc_str) = parse_location(&source_offset).as_ref().and_then(location_text) {
                        out.insert("location".into(), json!(loc_str));
                    }
                    out.insert("source".into(), json!(provider));
                    Ok::<_, KnowledgeError>(Value::Object(out))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 13. Download Original (GET /documents/{documentId}/original)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OriginalQuery {
    revision_id: Uuid,
}

async fn download_original_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, document_id_raw)): Path<(String, String)>,
    Query(query): Query<OriginalQuery>,
) -> Result<Response, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let document_id = parse_uuid(&document_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let (filename, expected_sha, expected_bytes, bytes_or_key): (
        String,
        String,
        i64,
        Result<Vec<u8>, String>,
    ) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let ctx = load_local_context(tx, &actor, document_id, false).await?;
                    if ctx.revision_id != query.revision_id {
                        return Err(KnowledgeError::Superseded);
                    }
                    let expected_sha = ctx
                        .original
                        .get("sha256")
                        .and_then(Value::as_str)
                        .ok_or(KnowledgeError::Integrity)?
                        .to_string();
                    let expected_bytes = ctx
                        .original
                        .get("bytes")
                        .and_then(Value::as_i64)
                        .ok_or(KnowledgeError::Integrity)?;

                    if ctx.original.get("kind").and_then(Value::as_str) == Some("object") {
                        let bytes = read_note_bytes(tx, ctx.revision_id, &ctx.original).await?;
                        return Ok((ctx.filename, expected_sha, expected_bytes, Ok(bytes)));
                    }

                    let file_id = ctx
                        .original
                        .get("fileId")
                        .and_then(Value::as_str)
                        .and_then(|s| Uuid::parse_str(s).ok())
                        .ok_or(KnowledgeError::NotFound)?;
                    let t_files = qualified(&tx.schema, "tf_files");
                    let frow = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT object_key FROM {t_files} WHERE id = $1"),
                            &[&file_id],
                        )
                        .await?
                        .ok_or(KnowledgeError::NotFound)?;
                    let object_key: String = frow
                        .get::<_, Option<String>>("object_key")
                        .ok_or(KnowledgeError::Integrity)?;
                    Ok::<_, KnowledgeError>((
                        ctx.filename,
                        expected_sha,
                        expected_bytes,
                        Err(object_key),
                    ))
                })
            },
        )
        .await?;

    let bytes = match bytes_or_key {
        Ok(b) => b,
        Err(object_key) => {
            let store = state
                .object_store
                .as_deref()
                .ok_or(KnowledgeError::Unavailable)?;
            let read = store
                .read(&object_key, expected_bytes as usize)
                .await
                .map_err(|_| KnowledgeError::Integrity)?;
            read.to_vec()
        }
    };

    if bytes.len() as i64 != expected_bytes || sha256_hex(&bytes) != expected_sha {
        return Err(KnowledgeError::Integrity);
    }

    let encoded = utf8_percent_encode(&filename, FILENAME_ENCODE_SET)
        .to_string()
        .replace('\'', "%27");
    let disposition = format!("attachment; filename=\"document\"; filename*=UTF-8''{encoded}");

    let mut resp = Response::new(axum::body::Body::from(bytes));
    *resp.status_mut() = StatusCode::OK;
    let h = resp.headers_mut();
    h.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    h.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("Content-Disposition"),
    );
    if let Ok(val) = HeaderValue::from_str(&disposition) {
        h.insert(CONTENT_DISPOSITION, val);
    }
    Ok(resp)
}

// ---------------------------------------------------------------------------
// 14 & 15. Default Knowledge (GET /defaults & POST /defaults/{intentId}/manage)
// ---------------------------------------------------------------------------

fn provider_kind_for_product(product: &str) -> Result<&'static str, KnowledgeError> {
    match product {
        "google-drive" | "gmail" => Ok("google"),
        "slack" => Ok("slack"),
        "github" => Ok("github"),
        "jira" | "confluence" => Ok("atlassian"),
        _ => Err(KnowledgeError::Internal(format!(
            "unknown default knowledge product: {product}"
        ))),
    }
}

async fn build_default_intent_dto(
    tx: &WorkspaceTx<'_>,
    intent_id: Uuid,
) -> Result<(Uuid, String, Value), KnowledgeError> {
    let t_intents = ktable(&tx.schema, "default_intents");
    let t_memberships = qualified(&tx.schema, "tf_memberships");
    let t_scopes = ktable(&tx.schema, "default_scopes");
    let t_dsources = ktable(&tx.schema, "default_sources");
    let t_sources = ktable(&tx.schema, "sources");
    let t_docs = ktable(&tx.schema, "documents");

    let irow = tx
        .tx
        .client()
        .query_opt(
            &format!(
                "SELECT i.id, i.product, i.membership_id, i.account_key, i.account_label, \
                        i.state, i.sync_state, i.failure, i.discovered_at, i.next_attempt_at, \
                        i.group_failures, m.user_id \
                 FROM {t_intents} i \
                 JOIN {t_memberships} m ON m.id = i.membership_id \
                 WHERE i.id = $1"
            ),
            &[&intent_id],
        )
        .await?
        .ok_or(KnowledgeError::NotFound)?;

    let membership_id: Uuid = irow.get("membership_id");
    let user_id: String = irow.get("user_id");
    let product: String = irow.get("product");
    let account_key: String = irow.get("account_key");
    let account_label: String = irow.get("account_label");
    let state_str: String = irow.get("state");
    let sync_state: String = irow.get("sync_state");
    let failure: Option<String> = irow.get("failure");
    let discovered_at: Option<DateTime<Utc>> = irow.get("discovered_at");
    let next_attempt_at: DateTime<Utc> = irow.get("next_attempt_at");
    let group_failures: Value = irow.get("group_failures");

    let srow = tx
        .tx
        .client()
        .query_one(
            &format!(
                "SELECT count(*)::int AS discovered, \
                        count(*) FILTER (WHERE disposition = 'assigned')::int AS included, \
                        count(*) FILTER (WHERE disposition = 'existing')::int AS manual \
                 FROM {t_scopes} WHERE intent_id = $1"
            ),
            &[&intent_id],
        )
        .await?;
    let discovered: i32 = srow.get("discovered");
    let included: i32 = srow.get("included");
    let manual: i32 = srow.get("manual");

    let providers_union = ["google", "slack", "github", "atlassian"]
        .iter()
        .map(|p| {
            format!(
                "SELECT source_id, sync_state, failure, reconciliation FROM {}",
                ktable(&tx.schema, &format!("{p}_sources"))
            )
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ");

    let source_rows = tx
        .tx
        .client()
        .query(
            &format!(
                "SELECT d.source_id, d.state, d.failure, s.state AS source_state, \
                        p.sync_state, p.failure AS sync_failure, p.reconciliation \
                 FROM {t_dsources} d \
                 LEFT JOIN {t_sources} s ON s.id = d.source_id \
                 LEFT JOIN ({providers_union}) p ON p.source_id = d.source_id \
                 WHERE d.intent_id = $1 ORDER BY d.ordinal"
            ),
            &[&intent_id],
        )
        .await?;

    let mut sources_json = Vec::with_capacity(source_rows.len());
    let mut active_count = 0usize;
    let mut pending_count = 0usize;
    let mut failed_count = 0usize;
    let mut first_failure: Option<String> = None;

    for sr in &source_rows {
        let source_id: Uuid = sr.get("source_id");
        let st: String = sr.get("state");
        let fl: Option<String> = sr.get("failure");
        let src_st: Option<String> = sr.get("source_state");
        let syn_st: Option<String> = sr.get("sync_state");
        let syn_fl: Option<String> = sr.get("sync_failure");
        let recon: Option<i32> = sr.get("reconciliation");

        if st == "created"
            && src_st.as_deref() == Some("active")
            && let Some(ref ss) = syn_st
        {
            active_count += 1;
            if ss == "failed" {
                failed_count += 1;
                if first_failure.is_none() {
                    first_failure = syn_fl.clone();
                }
            } else if ss != "ready" && recon == Some(1) {
                pending_count += 1;
            }
        }
        sources_json.push(json!({
            "sourceId": source_id,
            "state": st,
            "failure": fl,
            "sourceState": src_st,
            "syncState": syn_st,
            "syncFailure": syn_fl,
        }));
    }

    let items_union = ["google", "slack", "github", "atlassian"]
        .iter()
        .map(|p| {
            format!(
                "SELECT source_id, document_id, failure FROM {}",
                ktable(&tx.schema, &format!("{p}_items"))
            )
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ");
    let skipped: Vec<String> = SKIPPED_FAILURES.iter().map(|s| (*s).to_string()).collect();
    let quota: Vec<String> = QUOTA_FAILURES.iter().map(|s| (*s).to_string()).collect();
    let crow = tx
        .tx
        .client()
        .query_one(
            &format!(
                "SELECT count(*)::int AS total, \
                        count(*) FILTER (WHERE d.lexical_publication_id IS NOT NULL)::int AS ready, \
                        count(*) FILTER (WHERE x.failure = ANY($2::text[]))::int AS skipped, \
                        count(*) FILTER (WHERE x.failure = ANY($3::text[]))::int AS quota_limited, \
                        count(*) FILTER (WHERE x.failure IS NOT NULL AND NOT x.failure = ANY($2::text[]) AND NOT x.failure = ANY($3::text[]))::int AS failed, \
                        count(*) FILTER (WHERE x.failure IS NULL AND d.lexical_publication_id IS NULL)::int AS queued \
                 FROM ({items_union}) x \
                 JOIN {t_dsources} ds ON ds.source_id = x.source_id \
                 LEFT JOIN {t_docs} d ON d.id = x.document_id \
                 WHERE ds.intent_id = $1 AND d.tombstoned_at IS NULL"
            ),
            &[&intent_id, &skipped, &quota],
        )
        .await?;

    let ingestion_state = if failed_count > 0 {
        "failed"
    } else if pending_count > 0 {
        "pending"
    } else if active_count > 0 {
        "ready"
    } else {
        "idle"
    };

    let dto = json!({
        "intentId": intent_id,
        "product": product,
        "accountKey": account_key,
        "accountLabel": account_label,
        "state": state_str,
        "syncState": sync_state,
        "failure": failure,
        "discoveredAt": discovered_at.map(|t| t.to_rfc3339()),
        "nextAttemptAt": next_attempt_at.to_rfc3339(),
        "scopes": {
            "discovered": discovered,
            "included": included,
            "manual": manual,
        },
        "sources": sources_json,
        "counts": {
            "total": crow.get::<_, i32>("total"),
            "ready": crow.get::<_, i32>("ready"),
            "queued": crow.get::<_, i32>("queued"),
            "failed": crow.get::<_, i32>("failed"),
            "skipped": crow.get::<_, i32>("skipped"),
            "quotaLimited": crow.get::<_, i32>("quota_limited"),
        },
        "ingestion": {
            "state": ingestion_state,
            "pending": pending_count,
            "failed": failed_count,
            "failure": first_failure,
        },
        "groupFailures": group_failures,
    });

    Ok((membership_id, user_id, dto))
}

async fn list_default_knowledge_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let t_intents = ktable(&tx.schema, "default_intents");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id FROM {t_intents} WHERE membership_id = $1 \
                                 ORDER BY product, created_at, id LIMIT 100"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    let mut out = Vec::with_capacity(rows.len());
                    for row in rows {
                        let id: Uuid = row.get("id");
                        let (_, _, dto) = build_default_intent_dto(tx, id).await?;
                        out.push(dto);
                    }
                    Ok::<_, KnowledgeError>(out)
                })
            },
        )
        .await?;

    Ok(Json(json!({
        "enabled": true,
        "items": items,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ManageDefaultBody {
    action: String,
}

async fn manage_default_knowledge_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, intent_id_raw)): Path<(String, String)>,
    Json(body): Json<ManageDefaultBody>,
) -> Result<Json<Value>, KnowledgeError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let intent_id = parse_uuid(&intent_id_raw)?;
    if !matches!(
        body.action.as_str(),
        "opt-out" | "resume" | "retry" | "narrow"
    ) {
        return Err(KnowledgeError::InvalidRequest);
    }
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();
    let action = body.action;

    let dto = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let t_intents = ktable(&tx.schema, "default_intents");
                    let t_memberships = qualified(&tx.schema, "tf_memberships");
                    let t_scopes = ktable(&tx.schema, "default_scopes");
                    let t_dsources = ktable(&tx.schema, "default_sources");
                    let t_sources = ktable(&tx.schema, "sources");
                    let t_docs = ktable(&tx.schema, "documents");
                    let t_proofs = ktable(&tx.schema, "access_proofs");

                    let irow = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT i.id, i.product, i.membership_id, i.state, i.restore_coverage, m.user_id \
                                 FROM {t_intents} i \
                                 JOIN {t_memberships} m ON m.id = i.membership_id \
                                 WHERE i.id = $1 FOR UPDATE"
                            ),
                            &[&intent_id],
                        )
                        .await?
                        .ok_or(KnowledgeError::NotFound)?;

                    let membership_id: Uuid = irow.get("membership_id");
                    let owner_uid: String = irow.get("user_id");
                    if membership_id != actor.membership_id || owner_uid != actor.user_id {
                        return Err(KnowledgeError::NotFound);
                    }
                    let product: String = irow.get("product");
                    let current_state: String = irow.get("state");
                    let restore_coverage: bool = irow.get("restore_coverage");
                    let provider_kind = provider_kind_for_product(&product)?;
                    let t_provider_sources =
                        ktable(&tx.schema, &format!("{provider_kind}_sources"));

                    if action == "opt-out" || action == "narrow" {
                        let is_narrow = action == "narrow";
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_intents} \
                                     SET state = 'opted-out', restore_coverage = restore_coverage OR $2, \
                                         generation = generation + 1, lease_token = NULL, lease_until = NULL \
                                     WHERE id = $1"
                                ),
                                &[&intent_id, &is_narrow],
                            )
                            .await?;

                        let target_state = if is_narrow { "removed" } else { "paused" };
                        let prior_states: Vec<String> = if is_narrow {
                            vec![
                                "active".to_string(),
                                "paused".to_string(),
                                "disconnected".to_string(),
                            ]
                        } else {
                            vec!["active".to_string()]
                        };
                        let changed = tx
                            .tx
                            .client()
                            .query(
                                &format!(
                                    "UPDATE {t_sources} s \
                                     SET state = $3, \
                                         access_epoch = access_epoch + CASE WHEN $3 = 'removed' THEN 1 ELSE 0 END, \
                                         removed_at = CASE WHEN $3 = 'removed' THEN clock_timestamp() ELSE removed_at END, \
                                         retain_until = CASE WHEN $3 = 'removed' THEN clock_timestamp() + interval '30 days' ELSE retain_until END \
                                     WHERE s.owner_membership_id = $2 AND s.state = ANY($4::text[]) \
                                       AND EXISTS (SELECT 1 FROM {t_dsources} d WHERE d.intent_id = $1 AND d.source_id = s.id) \
                                     RETURNING s.id"
                                ),
                                &[&intent_id, &membership_id, &target_state, &prior_states],
                            )
                            .await?;
                        let ids: Vec<Uuid> = changed.iter().map(|r| r.get("id")).collect();
                        if !ids.is_empty() {
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "UPDATE {t_provider_sources} \
                                         SET generation = generation + 1, lease_token = NULL, lease_until = NULL, \
                                             next_attempt_at = clock_timestamp(), \
                                             sync_state = CASE WHEN sync_state = 'syncing' THEN 'queued' ELSE sync_state END \
                                         WHERE source_id = ANY($1::uuid[])"
                                    ),
                                    &[&ids],
                                )
                                .await?;
                            if is_narrow {
                                tx.tx
                                    .client()
                                    .execute(
                                        &format!(
                                            "UPDATE {t_docs} \
                                             SET tombstoned_at = clock_timestamp(), \
                                                 retain_until = clock_timestamp() + interval '30 days', \
                                                 lexical_publication_id = NULL \
                                             WHERE source_id = ANY($1::uuid[])"
                                        ),
                                        &[&ids],
                                    )
                                    .await?;
                                tx.tx
                                    .client()
                                    .execute(
                                        &format!(
                                            "DELETE FROM {t_proofs} \
                                             WHERE document_id IN (SELECT id FROM {t_docs} WHERE source_id = ANY($1::uuid[]))"
                                        ),
                                        &[&ids],
                                    )
                                    .await?;
                            }
                        }
                        if is_narrow {
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "UPDATE {t_dsources} \
                                         SET state = 'failed', failure = 'excluded' \
                                         WHERE intent_id = $1 AND (state = 'planned' OR source_id = ANY($2::uuid[]))"
                                    ),
                                    &[&intent_id, &ids],
                                )
                                .await?;
                        }
                    } else {
                        if action != "resume" && current_state != "active" {
                            return Err(KnowledgeError::Conflict);
                        }
                        if action == "resume" && current_state == "opted-out" && restore_coverage {
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "UPDATE {t_scopes} SET disposition = 'pending', source_id = NULL \
                                         WHERE intent_id = $1"
                                    ),
                                    &[&intent_id],
                                )
                                .await?;
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "UPDATE {t_intents} \
                                         SET restore_coverage = true, cursor = NULL, sync_state = 'queued' \
                                         WHERE id = $1"
                                    ),
                                    &[&intent_id],
                                )
                                .await?;
                        }
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_intents} \
                                     SET state = 'active', generation = generation + 1, \
                                         lease_token = NULL, lease_until = NULL, \
                                         next_attempt_at = clock_timestamp(), attempts = 0, \
                                         sync_state = CASE WHEN sync_state = 'failed' THEN 'queued' ELSE sync_state END \
                                     WHERE id = $1"
                                ),
                                &[&intent_id],
                            )
                            .await?;
                        if action == "resume" {
                            let prior = vec!["paused".to_string()];
                            let changed = tx
                                .tx
                                .client()
                                .query(
                                    &format!(
                                        "UPDATE {t_sources} s SET state = 'active' \
                                         WHERE s.owner_membership_id = $2 AND s.state = ANY($3::text[]) \
                                           AND EXISTS (SELECT 1 FROM {t_dsources} d WHERE d.intent_id = $1 AND d.source_id = s.id) \
                                         RETURNING s.id"
                                    ),
                                    &[&intent_id, &membership_id, &prior],
                                )
                                .await?;
                            let ids: Vec<Uuid> = changed.iter().map(|r| r.get("id")).collect();
                            if !ids.is_empty() {
                                tx.tx
                                    .client()
                                    .execute(
                                        &format!(
                                            "UPDATE {t_provider_sources} \
                                             SET generation = generation + 1, lease_token = NULL, lease_until = NULL, \
                                                 next_attempt_at = clock_timestamp(), \
                                                 sync_state = CASE WHEN sync_state = 'syncing' THEN 'queued' ELSE sync_state END \
                                             WHERE source_id = ANY($1::uuid[])"
                                        ),
                                        &[&ids],
                                    )
                                    .await?;
                            }
                        }
                    }

                    let (_, _, dto) = build_default_intent_dto(tx, intent_id).await?;
                    Ok::<_, KnowledgeError>(dto)
                })
            },
        )
        .await?;

    Ok(Json(dto))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_uuid_is_stable_and_v5_shaped() {
        let a = deterministic_uuid("local:00000000-0000-4000-8000-000000000001:note");
        let b = deterministic_uuid("local:00000000-0000-4000-8000-000000000001:note");
        assert_eq!(a, b);
        assert_eq!(a.to_string().chars().nth(14), Some('5'));
    }

    #[test]
    fn parses_knowledge_locations_and_formats_text() {
        let page = parse_location(&json!({ "kind": "page", "page": 3 })).unwrap();
        assert_eq!(location_text(&page).as_deref(), Some("page 3"));
        let slide = parse_location(&json!({ "kind": "slide", "slide": 4 })).unwrap();
        assert_eq!(location_text(&slide).as_deref(), Some("slide 4"));
        let sheet = parse_location(&json!({ "kind": "sheet", "sheet": 2, "name": "Q4" })).unwrap();
        assert_eq!(location_text(&sheet).as_deref(), Some("sheet 'Q4'"));
        assert!(parse_location(&json!({ "kind": "page", "page": 0 })).is_none());
    }

    #[test]
    fn clips_passages_on_character_boundaries() {
        let (s, truncated) = clip_chars("hello", 5);
        assert_eq!(s, "hello");
        assert!(!truncated);
        let (s2, truncated2) = clip_chars("hello world", 5);
        assert_eq!(s2, "hell…");
        assert!(truncated2);
    }
}
