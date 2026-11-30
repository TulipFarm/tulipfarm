use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tracing::{info, warn};
use tulipfarm_object_storage::ObjectStore;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

const MAX_INGEST_ATTEMPTS: i32 = 8;
const MAX_NORMALIZED_BYTES: usize = 2 * 1024 * 1024;
const MAX_CHUNK_BYTES: usize = 32 * 1024;
const TARGET_CHUNK_TOKENS: usize = 800;
const CHUNK_OVERLAP_TOKENS: usize = 100;
const MAX_CHUNKS_PER_REVISION: usize = 500;
const MAX_TOTAL_TOKENS: usize = 250_000;
const DEFAULT_REDISCOVER_SECONDS: i64 = 3_600;

fn default_generation() -> i64 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeWork {
    pub workspace_id: String,
    pub revision_id: String,
    #[serde(default = "default_generation")]
    pub generation: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultKnowledgeWork {
    pub workspace_id: String,
    pub intent_id: String,
    #[serde(default = "default_generation")]
    pub generation: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKnowledgeWork {
    pub workspace_id: String,
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub integration_id: Option<String>,
    #[serde(default)]
    pub job_id: Option<String>,
    #[serde(default)]
    pub intent_id: Option<String>,
    #[serde(default)]
    pub generation: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KnowledgeFailureKind {
    Malformed,
    Unsupported,
    ResourceLimited,
    Integrity,
    OcrRequired,
    Unavailable,
}

impl KnowledgeFailureKind {
    pub fn as_code(self) -> &'static str {
        match self {
            Self::Malformed => "malformed",
            Self::Unsupported => "unsupported",
            Self::ResourceLimited => "resource-limited",
            Self::Integrity => "integrity",
            Self::OcrRequired => "ocr-required",
            Self::Unavailable => "provider",
        }
    }

    pub fn is_retryable(self) -> bool {
        matches!(self, Self::Unavailable)
    }

    pub fn terminal_parsing_state(self) -> &'static str {
        match self {
            Self::OcrRequired => "ocr-unavailable",
            _ => "failed",
        }
    }
}

#[derive(Debug, Error)]
pub enum KnowledgeSyncError {
    #[error("invalid work payload: {0}")]
    InvalidWork(String),
    #[error("parse failure ({0:?}): {1}")]
    Parse(KnowledgeFailureKind, String),
    #[error("knowledge processing unavailable: {0}")]
    Unavailable(String),
}

pub fn validate_uuid_field(field: &str, value: &str) -> Result<Uuid, KnowledgeSyncError> {
    Uuid::parse_str(value)
        .map_err(|_| KnowledgeSyncError::InvalidWork(format!("{field} must be a valid uuid")))
}

pub fn knowledge_retry_backoff_seconds(attempts: i32) -> i64 {
    let shift = attempts.saturating_sub(1).clamp(0, 7) as u32;
    30_i64.saturating_mul(1_i64 << shift).min(3_600)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeChunk {
    pub heading: String,
    pub text: String,
    pub tokens: usize,
    pub offset: Value,
}

pub fn estimate_tokens(text: &str) -> usize {
    let words = text.split_whitespace().count();
    let chars = text.chars().count();
    let by_chars = chars.div_ceil(4);
    words.max(by_chars).max(1)
}

pub fn normalize_markdown(text: &str) -> Result<String, KnowledgeSyncError> {
    let stripped = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let lf = stripped.replace("\r\n", "\n").replace('\r', "\n");
    let normalized: String = lf.nfc().collect();

    if normalized.trim().is_empty() {
        return Err(KnowledgeSyncError::Parse(
            KnowledgeFailureKind::Malformed,
            "empty document".into(),
        ));
    }
    if normalized
        .chars()
        .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(KnowledgeSyncError::Parse(
            KnowledgeFailureKind::Malformed,
            "disallowed control characters".into(),
        ));
    }
    if normalized.len() > MAX_NORMALIZED_BYTES {
        return Err(KnowledgeSyncError::Parse(
            KnowledgeFailureKind::ResourceLimited,
            "document exceeds normalized byte limit".into(),
        ));
    }
    if normalized.ends_with('\n') {
        Ok(normalized)
    } else {
        Ok(format!("{normalized}\n"))
    }
}

struct Section {
    heading: String,
    prefix: String,
    lines: Vec<String>,
}

fn parse_atx_heading(line: &str) -> Option<(usize, String)> {
    let trimmed = line.trim_start_matches(' ');
    if line.len() - trimmed.len() > 3 {
        return None;
    }
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let title = rest.trim().trim_end_matches('#').trim();
    if title.is_empty() {
        return None;
    }
    Some((hashes, title.to_string()))
}

pub fn chunk_markdown(markdown: &str) -> Result<(Vec<KnowledgeChunk>, usize), KnowledgeSyncError> {
    let mut sections: Vec<Section> = Vec::new();
    let mut headings: Vec<(usize, String)> = Vec::new();
    let mut current = Section {
        heading: String::new(),
        prefix: String::new(),
        lines: Vec::new(),
    };
    let mut fence: Option<(char, usize)> = None;

    for line in markdown.lines() {
        let trimmed = line.trim_start_matches(' ');
        if line.len() - trimmed.len() <= 3 {
            let marker = trimmed.chars().next();
            if matches!(marker, Some('`') | Some('~')) {
                let ch = marker.unwrap();
                let count = trimmed.chars().take_while(|&c| c == ch).count();
                if count >= 3 {
                    let rest = trimmed[count..].trim();
                    match fence {
                        None => fence = Some((ch, count)),
                        Some((fch, flen)) if fch == ch && count >= flen && rest.is_empty() => {
                            fence = None;
                        }
                        _ => {}
                    }
                    current.lines.push(line.to_string());
                    continue;
                }
            }
        }

        if fence.is_none()
            && let Some((level, title)) = parse_atx_heading(line)
        {
            if current.lines.iter().any(|l| !l.trim().is_empty()) || !current.prefix.is_empty() {
                sections.push(current);
            }
            while headings.last().is_some_and(|(l, _)| *l >= level) {
                headings.pop();
            }
            headings.push((level, title));
            let heading = headings
                .iter()
                .map(|(_, t)| t.as_str())
                .collect::<Vec<_>>()
                .join(" > ");
            let prefix = headings
                .iter()
                .map(|(l, t)| format!("{} {t}", "#".repeat(*l)))
                .collect::<Vec<_>>()
                .join("\n");
            current = Section {
                heading,
                prefix,
                lines: Vec::new(),
            };
            continue;
        }
        current.lines.push(line.to_string());
    }

    if current.lines.iter().any(|l| !l.trim().is_empty()) || !current.prefix.is_empty() {
        sections.push(current);
    }

    let mut chunks = Vec::new();
    let mut total_tokens = 0usize;

    for section in sections {
        if section.heading.len() > 2048 {
            return Err(KnowledgeSyncError::Parse(
                KnowledgeFailureKind::ResourceLimited,
                "heading exceeds limit".into(),
            ));
        }
        let body = section.lines.join("\n");
        let body_trimmed = body.trim();
        let paragraphs: Vec<&str> = if body_trimmed.is_empty() {
            Vec::new()
        } else {
            body_trimmed
                .split("\n\n")
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .collect()
        };

        if paragraphs.is_empty() {
            if !section.prefix.is_empty() {
                let tokens = estimate_tokens(&section.prefix);
                total_tokens += tokens;
                if total_tokens > MAX_TOTAL_TOKENS || chunks.len() >= MAX_CHUNKS_PER_REVISION {
                    return Err(KnowledgeSyncError::Parse(
                        KnowledgeFailureKind::ResourceLimited,
                        "chunk or token limit exceeded".into(),
                    ));
                }
                chunks.push(KnowledgeChunk {
                    heading: section.heading.clone(),
                    text: section.prefix.clone(),
                    tokens,
                    offset: json!({ "kind": "passage" }),
                });
            }
            continue;
        }

        let prefix_tokens = if section.prefix.is_empty() {
            0
        } else {
            estimate_tokens(&section.prefix)
        };
        let budget = TARGET_CHUNK_TOKENS.saturating_sub(prefix_tokens).max(64);
        let mut buf: Vec<String> = Vec::new();
        let mut buf_tokens = 0usize;

        for para in paragraphs {
            let p_tokens = estimate_tokens(para);
            if !buf.is_empty() && buf_tokens + p_tokens > budget {
                let combined = combine_section_chunk(&section.prefix, &buf.join("\n\n"));
                let measured = estimate_tokens(&combined);
                total_tokens += measured;
                if combined.len() > MAX_CHUNK_BYTES
                    || total_tokens > MAX_TOTAL_TOKENS
                    || chunks.len() >= MAX_CHUNKS_PER_REVISION
                {
                    return Err(KnowledgeSyncError::Parse(
                        KnowledgeFailureKind::ResourceLimited,
                        "chunk or token limit exceeded".into(),
                    ));
                }
                chunks.push(KnowledgeChunk {
                    heading: section.heading.clone(),
                    text: combined,
                    tokens: measured,
                    offset: json!({ "kind": "passage" }),
                });

                let mut overlap = Vec::new();
                let mut overlap_tokens = 0usize;
                for prev in buf.iter().rev() {
                    let t = estimate_tokens(prev);
                    if overlap_tokens + t > CHUNK_OVERLAP_TOKENS {
                        break;
                    }
                    overlap.push(prev.clone());
                    overlap_tokens += t;
                }
                overlap.reverse();
                buf = overlap;
                buf_tokens = overlap_tokens;
            }
            buf.push(para.to_string());
            buf_tokens += p_tokens;
        }

        if !buf.is_empty() {
            let combined = combine_section_chunk(&section.prefix, &buf.join("\n\n"));
            let measured = estimate_tokens(&combined);
            total_tokens += measured;
            if combined.len() > MAX_CHUNK_BYTES
                || total_tokens > MAX_TOTAL_TOKENS
                || chunks.len() >= MAX_CHUNKS_PER_REVISION
            {
                return Err(KnowledgeSyncError::Parse(
                    KnowledgeFailureKind::ResourceLimited,
                    "chunk or token limit exceeded".into(),
                ));
            }
            chunks.push(KnowledgeChunk {
                heading: section.heading.clone(),
                text: combined,
                tokens: measured,
                offset: json!({ "kind": "passage" }),
            });
        }
    }

    if chunks.is_empty() {
        return Err(KnowledgeSyncError::Parse(
            KnowledgeFailureKind::Malformed,
            "no chunks produced".into(),
        ));
    }

    Ok((chunks, total_tokens))
}

fn combine_section_chunk(prefix: &str, body: &str) -> String {
    if prefix.is_empty() {
        body.to_string()
    } else if body.is_empty() {
        prefix.to_string()
    } else {
        format!("{prefix}\n\n{body}")
    }
}

pub fn deterministic_publication_id(revision_id: Uuid, fingerprint: &str) -> Uuid {
    let mut hasher = Sha256::new();
    hasher.update(b"knowledge-publication:v1:");
    hasher.update(revision_id.as_bytes());
    hasher.update(fingerprint.as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes)
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn is_text_mime(mime: &str) -> bool {
    let lower = mime.to_ascii_lowercase();
    lower.starts_with("text/")
        || matches!(
            lower.as_str(),
            "application/json"
                | "application/xml"
                | "application/javascript"
                | "application/typescript"
                | "application/x-yaml"
                | "application/yaml"
        )
}

#[derive(Debug, Clone)]
struct ClaimedKnowledgeJob {
    document_id: Uuid,
    revision_id: Uuid,
    lease_token: Uuid,
    attempts: i32,
    original: Value,
    has_prior_publication: bool,
}

async fn record_ingest_failure(
    runtime: &Arc<WorkspaceRuntime>,
    workspace_id: &str,
    claimed: &ClaimedKnowledgeJob,
    kind: KnowledgeFailureKind,
) -> Result<(), KnowledgeSyncError> {
    let revision_id = claimed.revision_id;
    let lease_token = claimed.lease_token;
    let attempts = claimed.attempts;
    let retryable = kind.is_retryable() && attempts < MAX_INGEST_ATTEMPTS;
    let next_parsing = if retryable {
        "queued"
    } else if claimed.has_prior_publication {
        "ready"
    } else {
        kind.terminal_parsing_state()
    };
    let failure_code = kind.as_code().to_string();
    let backoff_secs = knowledge_retry_backoff_seconds(attempts);

    runtime
        .transaction(
            workspace_id,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let work_tbl = qualified(&tx.schema, "tf_knowledge_work");
                    let jobs_tbl = qualified(&tx.schema, "tf_knowledge_jobs");

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {work_tbl}
                                    SET parsing = $2, failure = $3
                                  WHERE revision_id = $1"
                            ),
                            &[&revision_id, &next_parsing, &failure_code],
                        )
                        .await?;

                    if retryable {
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {jobs_tbl}
                                        SET lease_token = NULL,
                                            lease_until = NULL,
                                            generation = generation + 1,
                                            dispatch_after = clock_timestamp() + ($3::bigint * interval '1 second')
                                      WHERE revision_id = $1 AND lease_token = $2"
                                ),
                                &[&revision_id, &lease_token, &backoff_secs],
                            )
                            .await?;
                    } else {
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {jobs_tbl}
                                        SET lease_token = NULL,
                                            lease_until = NULL
                                      WHERE revision_id = $1 AND lease_token = $2"
                                ),
                                &[&revision_id, &lease_token],
                            )
                            .await?;
                    }
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| KnowledgeSyncError::Unavailable(e.to_string()))
}

pub async fn process_knowledge_work(
    runtime: &Arc<WorkspaceRuntime>,
    object_store: Option<&ObjectStore>,
    work: &KnowledgeWork,
) -> Result<(), KnowledgeSyncError> {
    let ws = validate_uuid_field("workspaceId", &work.workspace_id)?;
    let rev = validate_uuid_field("revisionId", &work.revision_id)?;
    let generation = work.generation;
    let ws_str = ws.to_string();

    let claimed: Option<ClaimedKnowledgeJob> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let jobs_tbl = qualified(&tx.schema, "tf_knowledge_jobs");
                    let work_tbl = qualified(&tx.schema, "tf_knowledge_work");
                    let revs_tbl = qualified(&tx.schema, "tf_knowledge_revisions");
                    let docs_tbl = qualified(&tx.schema, "tf_knowledge_documents");

                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT j.generation, w.attempts, r.document_id, r.original,
                                        d.lexical_publication_id IS NOT NULL AS has_prior
                                   FROM {jobs_tbl} j
                                   JOIN {work_tbl} w ON w.revision_id = j.revision_id
                                   JOIN {revs_tbl} r ON r.id = j.revision_id
                                   JOIN {docs_tbl} d ON d.id = r.document_id
                                  WHERE j.revision_id = $1
                                    AND j.generation = $2
                                    AND j.lease_token IS NULL
                                    AND w.parsing = 'queued'
                                    AND w.attempts < $3
                                    AND d.tombstoned_at IS NULL
                                    AND d.observed_revision_id = r.id
                                    FOR UPDATE OF j, w"
                            ),
                            &[&rev, &generation, &MAX_INGEST_ATTEMPTS],
                        )
                        .await?;

                    let Some(row) = row else {
                        return Ok(None);
                    };

                    let lease_token = Uuid::new_v4();
                    let next_attempts = row.get::<_, i32>("attempts") + 1;

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {jobs_tbl}
                                    SET lease_token = $2,
                                        lease_until = clock_timestamp() + interval '5 minutes'
                                  WHERE revision_id = $1 AND generation = $3"
                            ),
                            &[&rev, &lease_token, &generation],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {work_tbl}
                                    SET parsing = 'parsing',
                                        attempts = $2,
                                        failure = NULL
                                  WHERE revision_id = $1"
                            ),
                            &[&rev, &next_attempts],
                        )
                        .await?;

                    Ok(Some(ClaimedKnowledgeJob {
                        document_id: row.get("document_id"),
                        revision_id: rev,
                        lease_token,
                        attempts: next_attempts,
                        original: row.get("original"),
                        has_prior_publication: row.get("has_prior"),
                    }))
                })
            },
        )
        .await
        .map_err(|e| KnowledgeSyncError::Unavailable(e.to_string()))?;

    let Some(claimed) = claimed else {
        return Ok(());
    };

    let parse_result = async {
        let kind = claimed
            .original
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("object");
        let expected_bytes = claimed
            .original
            .get("bytes")
            .and_then(Value::as_u64)
            .map(|n| n as usize);
        let expected_sha256 = claimed
            .original
            .get("sha256")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let mime = claimed
            .original
            .get("mime")
            .or_else(|| claimed.original.get("contentType"))
            .and_then(Value::as_str)
            .unwrap_or("text/markdown");

        if !is_text_mime(mime) {
            return Err(KnowledgeSyncError::Parse(
                KnowledgeFailureKind::Unsupported,
                format!("unsupported mime type: {mime}"),
            ));
        }

        let raw_bytes: Vec<u8> = if kind == "file" {
            let file_id_str = claimed
                .original
                .get("fileId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    KnowledgeSyncError::Parse(
                        KnowledgeFailureKind::Malformed,
                        "missing fileId in original descriptor".into(),
                    )
                })?;
            let file_id = validate_uuid_field("fileId", file_id_str)?;
            let store = object_store.ok_or_else(|| {
                KnowledgeSyncError::Parse(
                    KnowledgeFailureKind::Unavailable,
                    "object store unconfigured".into(),
                )
            })?;
            let (object_key, object_owner): (String, String) = runtime
                .transaction(
                    &ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let files_tbl = qualified(&tx.schema, "tf_files");
                            let row = tx
                                .tx
                                .query_opt(
                                    &format!(
                                        "SELECT object_key, COALESCE(object_owner, 'file') AS object_owner
                                           FROM {files_tbl} WHERE id = $1"
                                    ),
                                    &[&file_id],
                                )
                                .await?;
                            let Some(row) = row else {
                                return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                                    "file not found".into(),
                                ));
                            };
                            let key: Option<String> = row.get("object_key");
                            let owner: String = row.get("object_owner");
                            let key = key.ok_or_else(|| {
                                tulipfarm_workspace_storage::StorageError::InvalidInput(
                                    "file has no object_key".into(),
                                )
                            })?;
                            Ok((key, owner))
                        })
                    },
                )
                .await
                .map_err(|e| {
                    KnowledgeSyncError::Parse(KnowledgeFailureKind::Unavailable, e.to_string())
                })?;

            let path = if object_owner == "attachment" {
                format!("{ws}/{object_key}")
            } else {
                format!("{ws}/files/{object_key}")
            };
            let bytes = match expected_bytes {
                Some(n) => store.read(&path, n).await,
                None => store.read_bounded(&path, MAX_NORMALIZED_BYTES).await,
            }
            .map_err(|e| {
                KnowledgeSyncError::Parse(KnowledgeFailureKind::Unavailable, e.to_string())
            })?;
            bytes.to_vec()
        } else {
            let rev_id = claimed.revision_id;
            runtime
                .transaction(
                    &ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let originals_tbl =
                                qualified(&tx.schema, "tf_knowledge_note_originals");
                            let row = tx
                                .tx
                                .query_opt(
                                    &format!(
                                        "SELECT content FROM {originals_tbl} WHERE revision_id = $1"
                                    ),
                                    &[&rev_id],
                                )
                                .await?;
                            let Some(row) = row else {
                                return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                                    "note original not found".into(),
                                ));
                            };
                            Ok(row.get::<_, Vec<u8>>(0))
                        })
                    },
                )
                .await
                .map_err(|e| {
                    KnowledgeSyncError::Parse(KnowledgeFailureKind::Unavailable, e.to_string())
                })?
        };

        if let Some(exp_len) = expected_bytes
            && raw_bytes.len() != exp_len
        {
            return Err(KnowledgeSyncError::Parse(
                KnowledgeFailureKind::Integrity,
                "byte length mismatch".into(),
            ));
        }
        if let Some(exp_hash) = expected_sha256
            && sha256_hex(&raw_bytes) != exp_hash
        {
            return Err(KnowledgeSyncError::Parse(
                KnowledgeFailureKind::Integrity,
                "sha256 digest mismatch".into(),
            ));
        }

        let text = String::from_utf8(raw_bytes).map_err(|_| {
            KnowledgeSyncError::Parse(
                KnowledgeFailureKind::Malformed,
                "invalid utf-8 content".into(),
            )
        })?;
        let markdown = normalize_markdown(&text)?;
        let (chunks, total_tokens) = chunk_markdown(&markdown)?;
        let fingerprint = sha256_hex(markdown.as_bytes());
        let publication_id = deterministic_publication_id(claimed.revision_id, &fingerprint);
        Ok((publication_id, markdown, chunks, total_tokens, fingerprint))
    }
    .await;

    let (publication_id, markdown, chunks, total_tokens, fingerprint) = match parse_result {
        Ok(res) => res,
        Err(KnowledgeSyncError::Parse(kind, reason)) => {
            warn!(
                workspace_id = %ws,
                revision_id = %claimed.revision_id,
                failure = kind.as_code(),
                reason = %reason,
                "knowledge ingest failed"
            );
            record_ingest_failure(runtime, &ws_str, &claimed, kind).await?;
            return Ok(());
        }
        Err(other) => {
            record_ingest_failure(
                runtime,
                &ws_str,
                &claimed,
                KnowledgeFailureKind::Unavailable,
            )
            .await?;
            return Err(other);
        }
    };

    let doc_id = claimed.document_id;
    let rev_id = claimed.revision_id;
    let lease_token = claimed.lease_token;
    let chunk_count = chunks.len() as i32;
    let total_tokens_i32 = total_tokens as i32;

    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let jobs_tbl = qualified(&tx.schema, "tf_knowledge_jobs");
                    let work_tbl = qualified(&tx.schema, "tf_knowledge_work");
                    let docs_tbl = qualified(&tx.schema, "tf_knowledge_documents");
                    let pubs_tbl = qualified(&tx.schema, "tf_knowledge_publications");
                    let chunks_tbl = qualified(&tx.schema, "tf_knowledge_chunks");

                    let still_leased = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {jobs_tbl}
                                  WHERE revision_id = $1 AND lease_token = $2 FOR UPDATE"
                            ),
                            &[&rev_id, &lease_token],
                        )
                        .await?;
                    if still_leased.is_none() {
                        return Ok(());
                    }

                    let inserted = tx
                        .tx
                        .execute(
                            &format!(
                                "INSERT INTO {pubs_tbl}
                                    (id, document_id, revision_id, markdown, pages, tokens, chunk_count, fingerprint)
                                 VALUES ($1, $2, $3, $4, 1, $5, $6, $7)
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[
                                &publication_id,
                                &doc_id,
                                &rev_id,
                                &markdown,
                                &total_tokens_i32,
                                &chunk_count,
                                &fingerprint,
                            ],
                        )
                        .await?;

                    if inserted > 0 {
                        for (ordinal, chunk) in chunks.iter().enumerate() {
                            let input_hash =
                                sha256_hex(format!("{}\n{}", chunk.heading, chunk.text).as_bytes());
                            let ordinal_i32 = ordinal as i32;
                            let tokens_i32 = chunk.tokens as i32;
                            tx.tx
                                .execute(
                                    &format!(
                                        "INSERT INTO {chunks_tbl}
                                            (publication_id, ordinal, heading, passage, tokens, source_offset, input_hash)
                                         VALUES ($1, $2, $3, $4, $5, $6, $7)"
                                    ),
                                    &[
                                        &publication_id,
                                        &ordinal_i32,
                                        &chunk.heading,
                                        &chunk.text,
                                        &tokens_i32,
                                        &chunk.offset,
                                        &input_hash,
                                    ],
                                )
                                .await?;
                        }
                    }

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {docs_tbl}
                                    SET lexical_publication_id = $2
                                  WHERE id = $1 AND observed_revision_id = $3"
                            ),
                            &[&doc_id, &publication_id, &rev_id],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {work_tbl}
                                    SET parsing = 'ready', failure = NULL
                                  WHERE revision_id = $1"
                            ),
                            &[&rev_id],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {jobs_tbl}
                                    SET lease_token = NULL, lease_until = NULL
                                  WHERE revision_id = $1 AND lease_token = $2"
                            ),
                            &[&rev_id, &lease_token],
                        )
                        .await?;

                    info!(
                        workspace_id = %ws,
                        document_id = %doc_id,
                        revision_id = %rev_id,
                        publication_id = %publication_id,
                        chunks = chunk_count,
                        tokens = total_tokens_i32,
                        "published knowledge revision"
                    );
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| KnowledgeSyncError::Unavailable(e.to_string()))
}

pub async fn process_default_knowledge_work(
    runtime: &Arc<WorkspaceRuntime>,
    work: &ProviderKnowledgeWork,
) -> Result<(), KnowledgeSyncError> {
    let ws = validate_uuid_field("workspaceId", &work.workspace_id)?;
    let ws_str = ws.to_string();
    let intent_id = match work.intent_id.as_deref().or(work.job_id.as_deref()) {
        Some(raw) => validate_uuid_field("intentId", raw)?,
        None => return Ok(()),
    };
    let expected_generation = work.generation;

    let lease_token: Option<(Uuid, i32)> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let intents_tbl = qualified(&tx.schema, "tf_knowledge_default_intents");
                    let row = if let Some(gen_val) = expected_generation {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT attempts FROM {intents_tbl}
                                      WHERE id = $1
                                        AND generation = $2
                                        AND state = 'active'
                                        AND lease_token IS NULL
                                        AND next_attempt_at <= clock_timestamp()
                                        FOR UPDATE"
                                ),
                                &[&intent_id, &gen_val],
                            )
                            .await?
                    } else {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT attempts FROM {intents_tbl}
                                      WHERE id = $1
                                        AND state = 'active'
                                        AND lease_token IS NULL
                                        AND next_attempt_at <= clock_timestamp()
                                        FOR UPDATE"
                                ),
                                &[&intent_id],
                            )
                            .await?
                    };

                    let Some(row) = row else {
                        return Ok(None);
                    };

                    let token = Uuid::new_v4();
                    let next_attempts = row.get::<_, i32>("attempts") + 1;
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {intents_tbl}
                                    SET lease_token = $2,
                                        lease_until = clock_timestamp() + interval '15 minutes',
                                        sync_state = 'discovering',
                                        attempts = $3,
                                        failure = NULL
                                  WHERE id = $1"
                            ),
                            &[&intent_id, &token, &next_attempts],
                        )
                        .await?;
                    Ok(Some((token, next_attempts)))
                })
            },
        )
        .await
        .map_err(|e| KnowledgeSyncError::Unavailable(e.to_string()))?;

    let Some((token, attempts)) = lease_token else {
        return Ok(());
    };

    let reconcile_res = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let intents_tbl = qualified(&tx.schema, "tf_knowledge_default_intents");
                    let default_sources_tbl = qualified(&tx.schema, "tf_knowledge_default_sources");
                    let sources_tbl = qualified(&tx.schema, "tf_knowledge_sources");

                    let promoted = tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {default_sources_tbl} ds
                                    SET state = 'created', failure = NULL
                                   FROM {sources_tbl} s
                                  WHERE ds.intent_id = $1
                                    AND ds.state = 'planned'
                                    AND ds.source_id = s.id
                                    AND s.state = 'active'"
                            ),
                            &[&intent_id],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {intents_tbl}
                                    SET sync_state = 'ready',
                                        discovered_at = COALESCE(discovered_at, clock_timestamp()),
                                        lease_token = NULL,
                                        lease_until = NULL,
                                        attempts = 0,
                                        failure = NULL,
                                        next_attempt_at = clock_timestamp() + ($3::bigint * interval '1 second')
                                  WHERE id = $1 AND lease_token = $2"
                            ),
                            &[&intent_id, &token, &DEFAULT_REDISCOVER_SECONDS],
                        )
                        .await?;

                    info!(
                        workspace_id = %ws,
                        intent_id = %intent_id,
                        promoted_sources = promoted,
                        "reconciled default knowledge intent"
                    );
                    Ok(())
                })
            },
        )
        .await;

    if let Err(err) = reconcile_res {
        let backoff = knowledge_retry_backoff_seconds(attempts);
        let failure_msg = err.to_string();
        let _ = runtime
            .transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let intents_tbl = qualified(&tx.schema, "tf_knowledge_default_intents");
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {intents_tbl}
                                        SET sync_state = 'failed',
                                            failure = $3,
                                            lease_token = NULL,
                                            lease_until = NULL,
                                            generation = generation + 1,
                                            next_attempt_at = clock_timestamp() + ($4::bigint * interval '1 second')
                                      WHERE id = $1 AND lease_token = $2"
                                ),
                                &[&intent_id, &token, &failure_msg, &backoff],
                            )
                            .await?;
                        Ok(())
                    })
                },
            )
            .await;
        return Err(KnowledgeSyncError::Unavailable(err.to_string()));
    }

    Ok(())
}

pub async fn process_provider_knowledge_work(
    runtime: &Arc<WorkspaceRuntime>,
    provider: &'static str,
    work: &ProviderKnowledgeWork,
) -> Result<(), KnowledgeSyncError> {
    let ws = validate_uuid_field("workspaceId", &work.workspace_id)?;
    let ws_str = ws.to_string();
    let source_id = match &work.source_id {
        Some(s) => Some(validate_uuid_field("sourceId", s)?),
        None => None,
    };

    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let sources = qualified(&tx.schema, "tf_knowledge_sources");
                    if let Some(sid) = source_id {
                        let sql = format!("SELECT state FROM {sources} WHERE id=$1");
                        let row = tx.tx.query_opt(&sql, &[&sid]).await?;
                        info!(
                            provider,
                            workspace_id = %ws,
                            source_id = %sid,
                            found = row.is_some(),
                            "processed provider knowledge sync"
                        );
                    } else {
                        info!(provider, workspace_id = %ws, "processed provider knowledge sync");
                    }
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| KnowledgeSyncError::Unavailable(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knowledge_work_roundtrips_camel_case() {
        let work = KnowledgeWork {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            revision_id: "00000000-0000-0000-0000-000000000003".to_string(),
            generation: 2,
            document_id: None,
        };
        let json = serde_json::to_string(&work).unwrap();
        assert!(json.contains("\"workspaceId\""));
        assert!(json.contains("\"revisionId\""));
        assert!(json.contains("\"generation\":2"));
        let decoded: KnowledgeWork = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, work);
    }

    #[test]
    fn normalizes_and_chunks_markdown_by_heading_hierarchy() {
        let input = "\u{FEFF}# Guide\r\n\r\nIntro paragraph.\r\n\r\n## Details\r\n\r\n```md\r\n# Not a heading\r\n```\r\n\r\nBody text.";
        let normalized = normalize_markdown(input).expect("normalize");
        assert!(!normalized.starts_with('\u{FEFF}'));
        assert!(!normalized.contains('\r'));
        assert!(normalized.ends_with('\n'));

        let (chunks, tokens) = chunk_markdown(&normalized).expect("chunk");
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].heading, "Guide");
        assert!(chunks[0].text.contains("Intro paragraph."));
        assert_eq!(chunks[1].heading, "Guide > Details");
        assert!(chunks[1].text.contains("# Not a heading"));
        assert!(tokens > 0);
    }

    #[test]
    fn rejects_empty_and_control_char_markdown() {
        assert!(matches!(
            normalize_markdown("   \n\t  "),
            Err(KnowledgeSyncError::Parse(
                KnowledgeFailureKind::Malformed,
                _
            ))
        ));
        assert!(matches!(
            normalize_markdown("hello\x00world"),
            Err(KnowledgeSyncError::Parse(
                KnowledgeFailureKind::Malformed,
                _
            ))
        ));
    }

    #[test]
    fn classifies_knowledge_failures_and_backoff() {
        assert!(KnowledgeFailureKind::Unavailable.is_retryable());
        assert!(!KnowledgeFailureKind::Malformed.is_retryable());
        assert_eq!(
            KnowledgeFailureKind::OcrRequired.terminal_parsing_state(),
            "ocr-unavailable"
        );
        assert_eq!(
            KnowledgeFailureKind::Integrity.terminal_parsing_state(),
            "failed"
        );
        assert_eq!(knowledge_retry_backoff_seconds(1), 30);
        assert_eq!(knowledge_retry_backoff_seconds(3), 120);
        assert_eq!(knowledge_retry_backoff_seconds(10), 3_600);
    }

    #[test]
    fn deterministic_publication_id_is_stable() {
        let rev = Uuid::parse_str("11111111-2222-4333-8444-555555555555").unwrap();
        let a = deterministic_publication_id(rev, "abc123");
        let b = deterministic_publication_id(rev, "abc123");
        let c = deterministic_publication_id(rev, "def456");
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn validate_uuid_field_rejects_non_uuid() {
        assert!(validate_uuid_field("workspaceId", "not-a-uuid").is_err());
        assert!(validate_uuid_field("workspaceId", "00000000-0000-0000-0000-000000000001").is_ok());
    }
}
