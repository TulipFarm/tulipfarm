//! Wave 2d-2a: Personal Memory HTTP routes (10 routes).
//!
//! Mirrors `apps/api/src/personal-memory.ts`,
//! `packages/conversations/src/personal-memory.ts`,
//! `packages/conversations/src/keep-personal-memory.ts`,
//! `packages/conversations/src/memory-files.ts`, and
//! `packages/conversations/src/memory-learning.ts`.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;
use tulipfarm_access::{AccessError, LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_keep::{
    ErrorCode, KEEP_PROFILE_PATH, KeepClient, KeepError, ListedFile, MemoryDeleteRequest,
    MemoryForgetRequest, MemoryListRequest, MemoryReadRequest, MemoryRevision, MemoryTarget,
    MemoryUndoRequest, MemoryUpdateMetadataRequest, MemoryWriteRequest, Scope, UnavailableReason,
    WriteOutcome, keep_member_scope,
};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, WorkspaceTx, qualified,
};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::extract_user;

const PERSONAL_MEMORY_MAX_CHARS: usize = 10_000;
const MEMORY_FILE_MAX_BYTES: usize = 8_192;
const MEMORY_DESCRIPTION_MAX_BYTES: usize = 160;
const MAX_REVISION: i64 = 2_147_483_646;
const LIST_MAX_PAGES: usize = 10;
const CONTENT_CONCURRENCY: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryGroup {
    You,
    Topics,
    Areas,
    People,
}

impl MemoryGroup {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::You => "you",
            Self::Topics => "topics",
            Self::Areas => "areas",
            Self::People => "people",
        }
    }

    fn order_index(self) -> usize {
        match self {
            Self::You => 0,
            Self::Topics => 1,
            Self::Areas => 2,
            Self::People => 3,
        }
    }
}

struct YouFileSpec {
    path: &'static str,
    name: &'static str,
    description: &'static str,
}

const YOU_FILES: [YouFileSpec; 2] = [
    YouFileSpec {
        path: "/profile.md",
        name: "Preferences",
        description: "How you want Bud to respond",
    },
    YouFileSpec {
        path: "/you/about.md",
        name: "Profile",
        description: "Who you are and what you do",
    },
];

fn fixed_you(path: &str) -> Option<&'static YouFileSpec> {
    YOU_FILES.iter().find(|f| f.path == path)
}

fn memory_group(path: &str) -> Option<MemoryGroup> {
    if path.len() > 200 {
        return None;
    }
    if fixed_you(path).is_some() {
        return Some(MemoryGroup::You);
    }
    let rest = path.strip_prefix('/')?;
    let (dir, file) = rest.split_once('/')?;
    if file.contains('/') {
        return None;
    }
    let slug = file.strip_suffix(".md")?;
    if slug.is_empty() || slug.len() > 80 || !is_valid_slug(slug) {
        return None;
    }
    match dir {
        "topics" => Some(MemoryGroup::Topics),
        "areas" => Some(MemoryGroup::Areas),
        "people" => Some(MemoryGroup::People),
        _ => None,
    }
}

fn is_valid_slug(s: &str) -> bool {
    let mut prev_hyphen = true;
    for b in s.bytes() {
        if b.is_ascii_lowercase() || b.is_ascii_digit() {
            prev_hyphen = false;
        } else if b == b'-' && !prev_hyphen {
            prev_hyphen = true;
        } else {
            return false;
        }
    }
    !prev_hyphen
}

fn default_memory_name(path: &str) -> String {
    if let Some(y) = fixed_you(path) {
        return y.name.to_string();
    }
    let file = path.rsplit('/').next().unwrap_or(path);
    let stem = file.strip_suffix(".md").unwrap_or(file).replace('-', " ");
    let mut chars = stem.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => stem,
    }
}

fn valid_text(value: &str) -> bool {
    !value.contains('\0')
}

#[derive(Debug)]
enum PersonalMemoryError {
    InvalidRequest,
    NotFound,
    FileNotFound,
    Conflict,
    Rejected,
    Unavailable,
    OperationFailed,
}

impl IntoResponse for PersonalMemoryError {
    fn into_response(self) -> Response {
        let (status, code) = match self {
            Self::InvalidRequest => (StatusCode::BAD_REQUEST, "invalid-request"),
            Self::NotFound => (StatusCode::NOT_FOUND, "personal-memory-not-found"),
            Self::FileNotFound => (StatusCode::NOT_FOUND, "memory-file-not-found"),
            Self::Conflict => (StatusCode::CONFLICT, "personal_memory_conflict"),
            Self::Rejected => (StatusCode::UNPROCESSABLE_ENTITY, "personal-memory-rejected"),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "personal-memory-unavailable",
            ),
            Self::OperationFailed => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "personal-memory-operation-failed",
            ),
        };
        (status, Json(json!({ "error": code }))).into_response()
    }
}

impl From<AccessError> for PersonalMemoryError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::OperationFailed
        }
    }
}

impl From<StorageError> for PersonalMemoryError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

#[derive(Debug, Clone, Serialize)]
struct PersonalMemoryHistory {
    trashed: bool,
    undo: bool,
}

#[derive(Debug, Clone, Serialize)]
struct PersonalMemoryResponse {
    content: String,
    revision: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    history: Option<PersonalMemoryHistory>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryFileResponse {
    path: String,
    name: String,
    description: String,
    group: String,
    revision_id: Option<String>,
    updated_at: Option<String>,
    size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MemoryFileContentResponse {
    path: String,
    name: String,
    description: String,
    group: String,
    revision_id: Option<String>,
    updated_at: Option<String>,
    size: u64,
    content: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SavePersonalMemoryBody {
    content: String,
    expected_revision: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RevisionOnlyBody {
    expected_revision: i64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadMemoryFileQuery {
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveMemoryFileBody {
    path: String,
    content: String,
    expected_revision_id: Option<String>,
    name: Option<String>,
    description: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteMemoryFileBody {
    path: String,
    expected_revision_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MemoryInstructionBody {
    #[allow(dead_code)]
    request_id: Uuid,
    instruction: String,
}

#[derive(Debug)]
enum KeepProfile {
    Empty,
    Active {
        head: MemoryRevision,
        text: String,
        revisions: usize,
    },
    Trashed {
        head: MemoryRevision,
    },
}

fn keep_revision(profile: &KeepProfile) -> Result<i64, PersonalMemoryError> {
    let rev = match profile {
        KeepProfile::Empty => 0,
        KeepProfile::Active { head, .. } => head.seq * 2,
        KeepProfile::Trashed { head, .. } => head.seq * 2 + 1,
    };
    if rev > MAX_REVISION {
        return Err(PersonalMemoryError::Rejected);
    }
    Ok(rev)
}

fn keep_memory_state(profile: &KeepProfile) -> Result<PersonalMemoryResponse, PersonalMemoryError> {
    let revision = keep_revision(profile)?;
    let (content, trashed, undo) = match profile {
        KeepProfile::Empty => (String::new(), false, false),
        KeepProfile::Active {
            text, revisions, ..
        } => (text.clone(), false, *revisions > 1),
        KeepProfile::Trashed { .. } => (String::new(), true, true),
    };
    Ok(PersonalMemoryResponse {
        content,
        revision,
        history: Some(PersonalMemoryHistory { trashed, undo }),
    })
}

fn map_keep_err<T>(res: Result<T, KeepError>, op: &str) -> Result<T, PersonalMemoryError> {
    match res {
        Ok(v) => Ok(v),
        Err(KeepError::Api {
            code: ErrorCode::Conflict,
            ..
        }) => {
            tracing::warn!(operation = %format!("keep.memory.{op}"), outcome = "conflict", "keep call failed");
            Err(PersonalMemoryError::Conflict)
        }
        Err(KeepError::Api {
            code: ErrorCode::NotFound,
            ..
        }) => {
            tracing::warn!(operation = %format!("keep.memory.{op}"), outcome = "not_found", "keep call failed");
            Err(PersonalMemoryError::Conflict)
        }
        Err(KeepError::Api {
            code: code @ (ErrorCode::Unavailable | ErrorCode::Internal | ErrorCode::Unknown),
            ..
        }) => {
            tracing::warn!(operation = %format!("keep.memory.{op}"), outcome = "unavailable", ?code, "keep call failed");
            Err(PersonalMemoryError::Unavailable)
        }
        Err(KeepError::Api { code, .. }) => {
            tracing::warn!(operation = %format!("keep.memory.{op}"), outcome = "rejected", ?code, "keep call failed");
            Err(PersonalMemoryError::Rejected)
        }
        Err(KeepError::Unavailable { reason, .. }) => {
            tracing::warn!(operation = %format!("keep.memory.{op}"), outcome = "unavailable", ?reason, "keep call failed");
            Err(PersonalMemoryError::Unavailable)
        }
        Err(other) => {
            tracing::warn!(operation = %format!("keep.memory.{op}"), outcome = "error", error = %other, "keep call failed");
            Err(PersonalMemoryError::Unavailable)
        }
    }
}

async fn write_once(
    keep: &KeepClient,
    scope: &Scope,
    path: &str,
    text: &str,
    expected_revision_id: Option<&str>,
    idempotency_key: &str,
) -> Result<WriteOutcome, KeepError> {
    let build_req = || {
        let mut req = MemoryWriteRequest::text(path, text).idempotency_key(idempotency_key);
        if let Some(rev) = expected_revision_id {
            req = req.expected_revision_id(rev);
        }
        req
    };
    let res = keep.scope(scope.clone()).memory().write(build_req()).await;
    if let Err(KeepError::Unavailable { reason, .. }) = &res
        && matches!(
            reason,
            UnavailableReason::Timeout | UnavailableReason::Unreachable
        )
    {
        return keep.scope(scope.clone()).memory().write(build_req()).await;
    }
    res
}

async fn read_keep_profile(
    keep: &KeepClient,
    scope: &Scope,
) -> Result<KeepProfile, PersonalMemoryError> {
    for _ in 0..3 {
        let history = match keep
            .scope(scope.clone())
            .memory()
            .history(MemoryTarget::path(KEEP_PROFILE_PATH))
            .await
        {
            Err(err) if err.is_not_found() => return Ok(KeepProfile::Empty),
            other => map_keep_err(other, "history")?,
        };
        let revisions = history.revisions.len();
        let Some(head) = history.revisions.into_iter().find(|r| r.is_head) else {
            return Err(PersonalMemoryError::Unavailable);
        };
        match keep
            .scope(scope.clone())
            .memory()
            .read(MemoryReadRequest::path(KEEP_PROFILE_PATH))
            .await
        {
            Err(err) if err.is_not_found() => {
                return Ok(KeepProfile::Trashed { head });
            }
            Ok(file) => {
                if file.head.revision_id == head.revision_id {
                    return Ok(KeepProfile::Active {
                        head,
                        text: file.text,
                        revisions,
                    });
                }
            }
            other => {
                let _ = map_keep_err(other, "read")?;
            }
        }
    }
    Err(PersonalMemoryError::Conflict)
}

async fn list_keep_raw(
    keep: &KeepClient,
    scope: &Scope,
    include_trashed: bool,
) -> Result<Vec<ListedFile>, PersonalMemoryError> {
    let mut files = Vec::new();
    let mut after: Option<String> = None;
    for _ in 0..LIST_MAX_PAGES {
        let mut req = MemoryListRequest::new().include_trashed(include_trashed);
        if let Some(ref cursor) = after {
            req = req.after(cursor);
        }
        let page = map_keep_err(keep.scope(scope.clone()).memory().list(req).await, "list")?;
        files.extend(page.files);
        match page.next_after {
            Some(next) => after = Some(next),
            None => break,
        }
    }
    Ok(files)
}

fn describe_file(file: &ListedFile) -> Option<MemoryFileResponse> {
    let group = memory_group(&file.path)?;
    if file.trashed {
        return None;
    }
    let you = fixed_you(&file.path);
    let name = match you {
        Some(y) => y.name.to_string(),
        None => file
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| default_memory_name(&file.path)),
    };
    let description = match you {
        Some(y) => y.description.to_string(),
        None => file.description.clone().unwrap_or_default(),
    };
    Some(MemoryFileResponse {
        path: file.path.clone(),
        name,
        description,
        group: group.as_str().to_string(),
        revision_id: Some(file.revision_id.clone()),
        updated_at: file.updated_at.clone(),
        size: file.size_bytes.unwrap_or(0),
    })
}

fn group_sort_key(file: &MemoryFileResponse) -> usize {
    if file.group == "you" {
        YOU_FILES
            .iter()
            .position(|y| y.path == file.path)
            .unwrap_or(0)
    } else {
        let g = memory_group(&file.path)
            .map(|g| g.order_index())
            .unwrap_or(9);
        10 + g
    }
}

async fn list_memory_files(
    keep: &KeepClient,
    scope: &Scope,
) -> Result<Vec<MemoryFileResponse>, PersonalMemoryError> {
    let raw = list_keep_raw(keep, scope, false).await?;
    let mut files: Vec<MemoryFileResponse> = raw.iter().filter_map(describe_file).collect();
    for you in &YOU_FILES {
        if !files.iter().any(|f| f.path == you.path) {
            files.push(MemoryFileResponse {
                path: you.path.to_string(),
                name: you.name.to_string(),
                description: you.description.to_string(),
                group: "you".to_string(),
                revision_id: None,
                updated_at: None,
                size: 0,
            });
        }
    }
    files.sort_by(|a, b| {
        group_sort_key(a)
            .cmp(&group_sort_key(b))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.path.cmp(&b.path))
    });
    Ok(files)
}

async fn read_head(
    keep: &KeepClient,
    scope: &Scope,
    path: &str,
) -> Result<Option<(String, String)>, PersonalMemoryError> {
    match keep
        .scope(scope.clone())
        .memory()
        .read(MemoryReadRequest::path(path))
        .await
    {
        Err(err) if err.is_not_found() => Ok(None),
        other => {
            let file = map_keep_err(other, "read")?;
            Ok(Some((file.text, file.head.revision_id)))
        }
    }
}

async fn read_memory_file(
    keep: &KeepClient,
    scope: &Scope,
    path: &str,
) -> Result<MemoryFileContentResponse, PersonalMemoryError> {
    if memory_group(path).is_none() {
        return Err(PersonalMemoryError::InvalidRequest);
    }
    let files = list_memory_files(keep, scope).await?;
    let Some(file) = files.into_iter().find(|f| f.path == path) else {
        return Err(PersonalMemoryError::FileNotFound);
    };
    let head = if file.revision_id.is_some() {
        read_head(keep, scope, path).await?
    } else {
        None
    };
    if file.revision_id.is_some() && head.is_none() {
        return Err(PersonalMemoryError::FileNotFound);
    }
    let (content, revision_id) = match head {
        Some((text, rev)) => (text, Some(rev)),
        None => (String::new(), file.revision_id),
    };
    Ok(MemoryFileContentResponse {
        path: file.path,
        name: file.name,
        description: file.description,
        group: file.group,
        revision_id,
        updated_at: file.updated_at,
        size: file.size,
        content,
    })
}

async fn list_memory_files_with_content(
    keep: &KeepClient,
    scope: &Scope,
) -> Result<Vec<MemoryFileContentResponse>, PersonalMemoryError> {
    let files = list_memory_files(keep, scope).await?;
    let sem = Arc::new(Semaphore::new(CONTENT_CONCURRENCY));
    let mut handles = Vec::with_capacity(files.len());
    for file in files {
        let keep = keep.clone();
        let scope = scope.clone();
        let sem = Arc::clone(&sem);
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            if file.revision_id.is_none() {
                return Ok::<Option<MemoryFileContentResponse>, PersonalMemoryError>(Some(
                    MemoryFileContentResponse {
                        path: file.path,
                        name: file.name,
                        description: file.description,
                        group: file.group,
                        revision_id: None,
                        updated_at: file.updated_at,
                        size: file.size,
                        content: String::new(),
                    },
                ));
            }
            let head = read_head(&keep, &scope, &file.path).await?;
            match head {
                Some((text, rev)) => Ok(Some(MemoryFileContentResponse {
                    path: file.path,
                    name: file.name,
                    description: file.description,
                    group: file.group,
                    revision_id: Some(rev),
                    updated_at: file.updated_at,
                    size: file.size,
                    content: text,
                })),
                None if fixed_you(&file.path).is_some() => Ok(Some(MemoryFileContentResponse {
                    path: file.path,
                    name: file.name,
                    description: file.description,
                    group: file.group,
                    revision_id: None,
                    updated_at: None,
                    size: 0,
                    content: String::new(),
                })),
                None => Ok(None),
            }
        }));
    }
    let mut out = Vec::new();
    for handle in handles {
        let item = handle
            .await
            .map_err(|_| PersonalMemoryError::OperationFailed)??;
        if let Some(f) = item {
            out.push(f);
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Workspace SQL side effects (lock, recommendations, bud preferences, learning)
// ---------------------------------------------------------------------------

async fn lock_memory_learning(
    tx: &WorkspaceTx<'_>,
    membership_id: Uuid,
) -> Result<(), PersonalMemoryError> {
    let key = format!("{}:{membership_id}", tx.schema);
    tx.tx
        .client()
        .execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 761041))",
            &[&key],
        )
        .await
        .map_err(|_| PersonalMemoryError::OperationFailed)?;
    Ok(())
}

async fn relation_installed(
    tx: &WorkspaceTx<'_>,
    table_name: &str,
) -> Result<bool, PersonalMemoryError> {
    let qual = qualified(&tx.schema, table_name);
    let row = tx
        .tx
        .client()
        .query_one("SELECT to_regclass($1) IS NOT NULL AS exists", &[&qual])
        .await
        .map_err(|_| PersonalMemoryError::OperationFailed)?;
    Ok(row.get::<_, bool>("exists"))
}

async fn record_recommendation_memory_change(
    tx: &WorkspaceTx<'_>,
    membership_id: Uuid,
) -> Result<(), PersonalMemoryError> {
    if !relation_installed(tx, "tf_recommendation_refresh").await? {
        return Ok(());
    }
    let id = Uuid::new_v4();
    let source_id = membership_id.to_string();
    let members = vec![membership_id];
    let sql = format!(
        "SELECT {}($1, $2, $3, $4, $5)",
        qualified(&tx.schema, "record_recommendation_change")
    );
    tx.tx
        .client()
        .execute(&sql, &[&id, &"memory", &source_id, &members, &true])
        .await
        .map_err(|_| PersonalMemoryError::OperationFailed)?;
    Ok(())
}

async fn clear_bud_preferences(
    tx: &WorkspaceTx<'_>,
    membership_id: Uuid,
) -> Result<(), PersonalMemoryError> {
    if !relation_installed(tx, "tf_bud_preferences").await? {
        return Ok(());
    }
    let sql = format!(
        "DELETE FROM {} WHERE membership_id = $1",
        qualified(&tx.schema, "tf_bud_preferences")
    );
    tx.tx
        .client()
        .execute(&sql, &[&membership_id])
        .await
        .map_err(|_| PersonalMemoryError::OperationFailed)?;
    Ok(())
}

async fn record_direct_memory_change(
    tx: &WorkspaceTx<'_>,
    membership_id: Uuid,
) -> Result<(), PersonalMemoryError> {
    if !relation_installed(tx, "tf_memory_learning").await? {
        return Ok(());
    }
    let sql = format!(
        "INSERT INTO {} (membership_id, manual_at) VALUES ($1, clock_timestamp()) \
         ON CONFLICT (membership_id) DO UPDATE SET manual_at = EXCLUDED.manual_at",
        qualified(&tx.schema, "tf_memory_learning")
    );
    tx.tx
        .client()
        .execute(&sql, &[&membership_id])
        .await
        .map_err(|_| PersonalMemoryError::OperationFailed)?;
    Ok(())
}

async fn record_direct_side_effects(
    tx: &WorkspaceTx<'_>,
    membership_id: Uuid,
    changed: bool,
) -> Result<(), PersonalMemoryError> {
    if changed {
        record_recommendation_memory_change(tx, membership_id).await?;
    }
    clear_bud_preferences(tx, membership_id).await?;
    record_direct_memory_change(tx, membership_id).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Auth + runtime helper
// ---------------------------------------------------------------------------

#[allow(clippy::result_large_err)]
async fn require_context(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id_raw: &str,
    mutating: bool,
) -> Result<
    (
        Uuid,
        String,
        Arc<tulipfarm_workspace_storage::WorkspaceRuntime>,
        Arc<KeepClient>,
    ),
    Response,
> {
    if mutating
        && let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok())
        && origin != state.config.web_origin
    {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "forbidden-origin" })),
        )
            .into_response());
    }
    let user = extract_user(state, headers)
        .await
        .map_err(|r| r.into_response())?;
    let workspace_id = Uuid::parse_str(workspace_id_raw)
        .map_err(|_| PersonalMemoryError::InvalidRequest.into_response())?;
    let runtime = state
        .workspace_runtime
        .as_ref()
        .cloned()
        .ok_or_else(|| PersonalMemoryError::Unavailable.into_response())?;
    let keep = state
        .keep
        .as_ref()
        .cloned()
        .ok_or_else(|| PersonalMemoryError::Unavailable.into_response())?;
    Ok((workspace_id, user.id, runtime, keep))
}

async fn resolve_member_in_tx(
    tx: &WorkspaceTx<'_>,
    user_id: &str,
) -> Result<Uuid, PersonalMemoryError> {
    let client = tx.tx.client();
    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
    let actor = resolve_human(client, &tx.schema, user_id).await?;
    let _member = current_member(client, &tx.schema, &actor).await?;
    Ok(actor.membership_id)
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/// `GET /v1/workspaces/{workspaceId}/personal-memory`
async fn get_personal_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Response {
    let (workspace_id, user_id, runtime, keep) =
        match require_context(&state, &headers, &workspace_id_raw, false).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let res: Result<PersonalMemoryResponse, PersonalMemoryError> = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let keep = Arc::clone(&keep);
                Box::pin(async move {
                    let membership_id = resolve_member_in_tx(tx, &user_id).await?;
                    let scope = keep_member_scope(workspace_id, membership_id);
                    let profile = read_keep_profile(&keep, &scope).await?;
                    keep_memory_state(&profile)
                })
            },
        )
        .await;
    match res {
        Ok(body) => (StatusCode::OK, Json(body)).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `PUT /v1/workspaces/{workspaceId}/personal-memory`
async fn save_personal_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    body: Result<Json<SavePersonalMemoryBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let (workspace_id, user_id, runtime, keep) =
        match require_context(&state, &headers, &workspace_id_raw, true).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Ok(Json(input)) = body else {
        return PersonalMemoryError::InvalidRequest.into_response();
    };
    if !valid_text(&input.content)
        || input.content.chars().count() > PERSONAL_MEMORY_MAX_CHARS
        || input.expected_revision < 0
        || input.expected_revision > MAX_REVISION
    {
        return PersonalMemoryError::InvalidRequest.into_response();
    }
    let res: Result<PersonalMemoryResponse, PersonalMemoryError> = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let keep = Arc::clone(&keep);
                let content = input.content.clone();
                let expected_revision = input.expected_revision;
                Box::pin(async move {
                    let membership_id = resolve_member_in_tx(tx, &user_id).await?;
                    lock_memory_learning(tx, membership_id).await?;
                    let scope = keep_member_scope(workspace_id, membership_id);
                    let changed =
                        replace_keep_memory(&keep, &scope, &content, expected_revision).await?;
                    record_direct_side_effects(tx, membership_id, changed).await?;
                    let profile = read_keep_profile(&keep, &scope).await?;
                    keep_memory_state(&profile)
                })
            },
        )
        .await;
    match res {
        Ok(body) => (StatusCode::OK, Json(body)).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `DELETE /v1/workspaces/{workspaceId}/personal-memory`
async fn delete_personal_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    body: Result<Json<RevisionOnlyBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let (workspace_id, user_id, runtime, keep) =
        match require_context(&state, &headers, &workspace_id_raw, true).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Ok(Json(input)) = body else {
        return PersonalMemoryError::InvalidRequest.into_response();
    };
    if input.expected_revision < 0 || input.expected_revision > MAX_REVISION {
        return PersonalMemoryError::InvalidRequest.into_response();
    }
    let res: Result<PersonalMemoryResponse, PersonalMemoryError> = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let keep = Arc::clone(&keep);
                let expected_revision = input.expected_revision;
                Box::pin(async move {
                    let membership_id = resolve_member_in_tx(tx, &user_id).await?;
                    lock_memory_learning(tx, membership_id).await?;
                    let scope = keep_member_scope(workspace_id, membership_id);
                    let changed = replace_keep_memory(&keep, &scope, "", expected_revision).await?;
                    record_direct_side_effects(tx, membership_id, changed).await?;
                    let profile = read_keep_profile(&keep, &scope).await?;
                    keep_memory_state(&profile)
                })
            },
        )
        .await;
    match res {
        Ok(body) => (StatusCode::OK, Json(body)).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn replace_keep_memory(
    keep: &KeepClient,
    scope: &Scope,
    next_content: &str,
    expected_revision: i64,
) -> Result<bool, PersonalMemoryError> {
    let normalized = if next_content.trim().is_empty() {
        ""
    } else {
        next_content
    };
    let profile = read_keep_profile(keep, scope).await?;
    if keep_revision(&profile)? != expected_revision {
        return Err(PersonalMemoryError::Conflict);
    }
    let previous = match &profile {
        KeepProfile::Active { text, .. } => text.as_str(),
        _ => "",
    };
    if normalized.is_empty() {
        if let KeepProfile::Active { head, .. } = &profile {
            map_keep_err(
                keep.scope(scope.clone())
                    .memory()
                    .delete(MemoryDeleteRequest::new(
                        MemoryTarget::path(KEEP_PROFILE_PATH),
                        &head.revision_id,
                    ))
                    .await,
                "delete",
            )?;
            return Ok(!previous.is_empty());
        }
        return Ok(false);
    }
    if matches!(&profile, KeepProfile::Active { .. }) && previous == normalized {
        return Ok(false);
    }
    let (expected_rev_id, was_trashed) = match &profile {
        KeepProfile::Empty => (None, false),
        KeepProfile::Active { head, .. } => (Some(head.revision_id.clone()), false),
        KeepProfile::Trashed { .. } => {
            let restored = map_keep_err(
                keep.scope(scope.clone())
                    .memory()
                    .restore(MemoryTarget::path(KEEP_PROFILE_PATH))
                    .await,
                "restore",
            )?;
            (Some(restored.head.revision_id), true)
        }
    };
    let key = Uuid::new_v4().to_string();
    let written = write_once(
        keep,
        scope,
        KEEP_PROFILE_PATH,
        normalized,
        expected_rev_id.as_deref(),
        &key,
    )
    .await;
    if written.is_err() {
        if was_trashed && let Some(ref rev) = expected_rev_id {
            let _ = keep
                .scope(scope.clone())
                .memory()
                .delete(MemoryDeleteRequest::new(
                    MemoryTarget::path(KEEP_PROFILE_PATH),
                    rev,
                ))
                .await;
        }
        let _ = map_keep_err(written, "write")?;
    }
    Ok(previous != normalized)
}

/// `POST /v1/workspaces/{workspaceId}/personal-memory/undo`
async fn undo_personal_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    body: Result<Json<RevisionOnlyBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let (workspace_id, user_id, runtime, keep) =
        match require_context(&state, &headers, &workspace_id_raw, true).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Ok(Json(input)) = body else {
        return PersonalMemoryError::InvalidRequest.into_response();
    };
    if input.expected_revision < 0 || input.expected_revision > MAX_REVISION {
        return PersonalMemoryError::InvalidRequest.into_response();
    }
    let res: Result<PersonalMemoryResponse, PersonalMemoryError> = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let keep = Arc::clone(&keep);
                let expected_revision = input.expected_revision;
                Box::pin(async move {
                    let membership_id = resolve_member_in_tx(tx, &user_id).await?;
                    lock_memory_learning(tx, membership_id).await?;
                    let scope = keep_member_scope(workspace_id, membership_id);
                    let profile = read_keep_profile(&keep, &scope).await?;
                    if keep_revision(&profile)? != expected_revision {
                        return Err(PersonalMemoryError::Conflict);
                    }
                    let previous = match &profile {
                        KeepProfile::Empty => return Err(PersonalMemoryError::Conflict),
                        KeepProfile::Trashed { .. } => {
                            map_keep_err(
                                keep.scope(scope.clone())
                                    .memory()
                                    .restore(MemoryTarget::path(KEEP_PROFILE_PATH))
                                    .await,
                                "restore",
                            )?;
                            String::new()
                        }
                        KeepProfile::Active { head, text, .. } => {
                            map_keep_err(
                                keep.scope(scope.clone())
                                    .memory()
                                    .undo(MemoryUndoRequest::new(
                                        MemoryTarget::path(KEEP_PROFILE_PATH),
                                        &head.revision_id,
                                    ))
                                    .await,
                                "undo",
                            )?;
                            text.clone()
                        }
                    };
                    let after = read_keep_profile(&keep, &scope).await?;
                    let after_text = match &after {
                        KeepProfile::Active { text, .. } => text.as_str(),
                        _ => "",
                    };
                    record_direct_side_effects(tx, membership_id, previous != after_text).await?;
                    keep_memory_state(&after)
                })
            },
        )
        .await;
    match res {
        Ok(body) => (StatusCode::OK, Json(body)).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `POST /v1/workspaces/{workspaceId}/personal-memory/forget`
async fn forget_personal_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    body: Result<Json<RevisionOnlyBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let (workspace_id, user_id, runtime, keep) =
        match require_context(&state, &headers, &workspace_id_raw, true).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Ok(Json(input)) = body else {
        return PersonalMemoryError::InvalidRequest.into_response();
    };
    if input.expected_revision < 0 || input.expected_revision > MAX_REVISION {
        return PersonalMemoryError::InvalidRequest.into_response();
    }
    let res: Result<PersonalMemoryResponse, PersonalMemoryError> = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let keep = Arc::clone(&keep);
                let expected_revision = input.expected_revision;
                Box::pin(async move {
                    let membership_id = resolve_member_in_tx(tx, &user_id).await?;
                    lock_memory_learning(tx, membership_id).await?;
                    let scope = keep_member_scope(workspace_id, membership_id);
                    let profile = read_keep_profile(&keep, &scope).await?;
                    if keep_revision(&profile)? != expected_revision {
                        return Err(PersonalMemoryError::Conflict);
                    }
                    let previous = match &profile {
                        KeepProfile::Empty => String::new(),
                        KeepProfile::Active { text, .. } => {
                            map_keep_err(
                                keep.scope(scope.clone())
                                    .memory()
                                    .forget(MemoryForgetRequest::file(MemoryTarget::path(
                                        KEEP_PROFILE_PATH,
                                    )))
                                    .await,
                                "forget",
                            )?;
                            text.clone()
                        }
                        KeepProfile::Trashed { .. } => {
                            map_keep_err(
                                keep.scope(scope.clone())
                                    .memory()
                                    .forget(MemoryForgetRequest::file(MemoryTarget::path(
                                        KEEP_PROFILE_PATH,
                                    )))
                                    .await,
                                "forget",
                            )?;
                            String::new()
                        }
                    };
                    let after = read_keep_profile(&keep, &scope).await?;
                    let after_text = match &after {
                        KeepProfile::Active { text, .. } => text.as_str(),
                        _ => "",
                    };
                    record_direct_side_effects(tx, membership_id, previous != after_text).await?;
                    keep_memory_state(&after)
                })
            },
        )
        .await;
    match res {
        Ok(body) => (StatusCode::OK, Json(body)).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `GET /v1/workspaces/{workspaceId}/personal-memory/files`
async fn list_memory_files_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Response {
    let (workspace_id, user_id, runtime, keep) =
        match require_context(&state, &headers, &workspace_id_raw, false).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let res: Result<Vec<MemoryFileContentResponse>, PersonalMemoryError> = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let keep = Arc::clone(&keep);
                Box::pin(async move {
                    let membership_id = resolve_member_in_tx(tx, &user_id).await?;
                    let scope = keep_member_scope(workspace_id, membership_id);
                    list_memory_files_with_content(&keep, &scope).await
                })
            },
        )
        .await;
    match res {
        Ok(files) => (StatusCode::OK, Json(json!({ "files": files }))).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `GET /v1/workspaces/{workspaceId}/personal-memory/files/read?path=...`
async fn read_memory_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    query: Result<Query<ReadMemoryFileQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let (workspace_id, user_id, runtime, keep) =
        match require_context(&state, &headers, &workspace_id_raw, false).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Ok(Query(q)) = query else {
        return PersonalMemoryError::InvalidRequest.into_response();
    };
    if memory_group(&q.path).is_none() {
        return PersonalMemoryError::InvalidRequest.into_response();
    }
    let res: Result<MemoryFileContentResponse, PersonalMemoryError> = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let keep = Arc::clone(&keep);
                let path = q.path.clone();
                Box::pin(async move {
                    let membership_id = resolve_member_in_tx(tx, &user_id).await?;
                    let scope = keep_member_scope(workspace_id, membership_id);
                    read_memory_file(&keep, &scope, &path).await
                })
            },
        )
        .await;
    match res {
        Ok(file) => (StatusCode::OK, Json(file)).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `PUT /v1/workspaces/{workspaceId}/personal-memory/files`
async fn save_memory_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    body: Result<Json<SaveMemoryFileBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let (workspace_id, user_id, runtime, keep) =
        match require_context(&state, &headers, &workspace_id_raw, true).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Ok(Json(input)) = body else {
        return PersonalMemoryError::InvalidRequest.into_response();
    };
    if memory_group(&input.path).is_none()
        || !valid_text(&input.content)
        || input.content.len() > MEMORY_FILE_MAX_BYTES
    {
        return PersonalMemoryError::InvalidRequest.into_response();
    }
    if let Some(ref rev) = input.expected_revision_id
        && (rev.is_empty() || rev.len() > 200)
    {
        return PersonalMemoryError::InvalidRequest.into_response();
    }
    let name = match input.name {
        Some(n) => {
            let t = n.trim().to_string();
            if t.is_empty() || t.chars().count() > 120 {
                return PersonalMemoryError::InvalidRequest.into_response();
            }
            Some(t)
        }
        None => None,
    };
    let description = match input.description {
        Some(d) => {
            let t = d.trim().to_string();
            if t.len() > MEMORY_DESCRIPTION_MAX_BYTES {
                return PersonalMemoryError::InvalidRequest.into_response();
            }
            Some(t)
        }
        None => None,
    };
    let res: Result<MemoryFileContentResponse, PersonalMemoryError> = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let keep = Arc::clone(&keep);
                let path = input.path.clone();
                let content = input.content.clone();
                let expected_revision_id = input.expected_revision_id.clone();
                let name = name.clone();
                let description = description.clone();
                Box::pin(async move {
                    let membership_id = resolve_member_in_tx(tx, &user_id).await?;
                    lock_memory_learning(tx, membership_id).await?;
                    let scope = keep_member_scope(workspace_id, membership_id);
                    let (changed, file) = write_memory_file(
                        &keep,
                        &scope,
                        &path,
                        &content,
                        expected_revision_id.as_deref(),
                        name.as_deref(),
                        description.as_deref(),
                    )
                    .await?;
                    if changed {
                        record_direct_side_effects(tx, membership_id, true).await?;
                    }
                    Ok(file)
                })
            },
        )
        .await;
    match res {
        Ok(file) => (StatusCode::OK, Json(file)).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn write_memory_file(
    keep: &KeepClient,
    scope: &Scope,
    path: &str,
    raw_content: &str,
    expected_revision_id: Option<&str>,
    name: Option<&str>,
    description: Option<&str>,
) -> Result<(bool, MemoryFileContentResponse), PersonalMemoryError> {
    let you = fixed_you(path);
    let content = if raw_content.trim().is_empty() {
        ""
    } else {
        raw_content
    };
    let all = list_keep_raw(keep, scope, true).await?;
    let entry = all.into_iter().find(|f| f.path == path);
    let live = entry.as_ref().filter(|f| !f.trashed);
    match expected_revision_id {
        None => {
            if live.is_some() {
                return Err(PersonalMemoryError::Conflict);
            }
        }
        Some(expected) => {
            if live.map(|f| f.revision_id.as_str()) != Some(expected) {
                return Err(PersonalMemoryError::Conflict);
            }
        }
    }
    let previous = if live.is_some() {
        read_head(keep, scope, path)
            .await?
            .map(|(t, _)| t)
            .unwrap_or_default()
    } else {
        String::new()
    };
    if content.is_empty() {
        if you.is_none() {
            return Err(PersonalMemoryError::Rejected);
        }
        let changed = if let Some(l) = live {
            map_keep_err(
                keep.scope(scope.clone())
                    .memory()
                    .delete(MemoryDeleteRequest::new(
                        MemoryTarget::path(path),
                        &l.revision_id,
                    ))
                    .await,
                "delete",
            )?;
            true
        } else {
            false
        };
        let file = read_memory_file(keep, scope, path).await?;
        return Ok((changed, file));
    }
    let mut base = live.map(|f| f.revision_id.clone());
    let restored = live.is_none() && entry.as_ref().is_some_and(|f| f.trashed);
    if restored {
        let back = map_keep_err(
            keep.scope(scope.clone())
                .memory()
                .restore(MemoryTarget::path(path))
                .await,
            "restore",
        )?;
        base = Some(back.head.revision_id);
    }
    if live.is_none() || previous != content {
        let key = Uuid::new_v4().to_string();
        let written = write_once(keep, scope, path, content, base.as_deref(), &key).await;
        if written.is_err() {
            if restored && let Some(ref b) = base {
                let _ = keep
                    .scope(scope.clone())
                    .memory()
                    .delete(MemoryDeleteRequest::new(MemoryTarget::path(path), b))
                    .await;
            }
            let _ = map_keep_err(written, "write")?;
        }
    }
    let target_name = you
        .map(|y| y.name.to_string())
        .or_else(|| name.map(ToString::to_string))
        .or_else(|| {
            if live.is_none() {
                Some(default_memory_name(path))
            } else {
                None
            }
        });
    let target_desc = you
        .map(|y| y.description.to_string())
        .or_else(|| description.map(ToString::to_string));

    let next_display = target_name
        .as_deref()
        .filter(|n| Some(*n) != live.and_then(|l| l.display_name.as_deref()));
    let next_desc = target_desc
        .as_deref()
        .filter(|d| *d != live.and_then(|l| l.description.as_deref()).unwrap_or(""));
    if (next_display.is_some() || next_desc.is_some())
        && let Ok(Some((_, rev))) = read_head(keep, scope, path).await
    {
        let mut req = MemoryUpdateMetadataRequest::new(MemoryTarget::path(path), &rev);
        if let Some(d) = next_display {
            req = req.display_name(d);
        }
        if let Some(desc) = next_desc {
            req = req.description(desc);
        }
        let _ = keep
            .scope(scope.clone())
            .memory()
            .update_metadata(req)
            .await;
    }

    let file = read_memory_file(keep, scope, path).await?;
    let changed = live.is_none() || previous != content;
    Ok((changed, file))
}

/// `DELETE /v1/workspaces/{workspaceId}/personal-memory/files`
async fn delete_memory_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    body: Result<Json<DeleteMemoryFileBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let (workspace_id, user_id, runtime, keep) =
        match require_context(&state, &headers, &workspace_id_raw, true).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Ok(Json(input)) = body else {
        return PersonalMemoryError::InvalidRequest.into_response();
    };
    if memory_group(&input.path).is_none()
        || input.expected_revision_id.is_empty()
        || input.expected_revision_id.len() > 200
    {
        return PersonalMemoryError::InvalidRequest.into_response();
    }
    let res: Result<Vec<MemoryFileContentResponse>, PersonalMemoryError> = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let keep = Arc::clone(&keep);
                let path = input.path.clone();
                let expected_revision_id = input.expected_revision_id.clone();
                Box::pin(async move {
                    let membership_id = resolve_member_in_tx(tx, &user_id).await?;
                    lock_memory_learning(tx, membership_id).await?;
                    let scope = keep_member_scope(workspace_id, membership_id);
                    let Some((_, rev)) = read_head(&keep, &scope, &path).await? else {
                        return Err(PersonalMemoryError::FileNotFound);
                    };
                    if rev != expected_revision_id {
                        return Err(PersonalMemoryError::Conflict);
                    }
                    map_keep_err(
                        keep.scope(scope.clone())
                            .memory()
                            .delete(MemoryDeleteRequest::new(
                                MemoryTarget::path(&path),
                                &expected_revision_id,
                            ))
                            .await,
                        "delete",
                    )?;
                    record_direct_side_effects(tx, membership_id, true).await?;
                    list_memory_files_with_content(&keep, &scope).await
                })
            },
        )
        .await;
    match res {
        Ok(files) => (StatusCode::OK, Json(json!({ "files": files }))).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `POST /v1/workspaces/{workspaceId}/personal-memory/instruct`
async fn instruct_personal_memory_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    body: Result<Json<MemoryInstructionBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let (workspace_id, user_id, runtime, keep) =
        match require_context(&state, &headers, &workspace_id_raw, true).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Ok(Json(input)) = body else {
        return PersonalMemoryError::InvalidRequest.into_response();
    };
    let trimmed = input.instruction.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 2000 {
        return PersonalMemoryError::InvalidRequest.into_response();
    }
    // Validate membership and Keep availability; LLM provider wiring lands with Wave 2e/2f authoring client.
    let res: Result<(Vec<MemoryFileResponse>, u32), PersonalMemoryError> = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let keep = Arc::clone(&keep);
                Box::pin(async move {
                    let membership_id = resolve_member_in_tx(tx, &user_id).await?;
                    let scope = keep_member_scope(workspace_id, membership_id);
                    let files = list_memory_files(&keep, &scope).await?;
                    let fp = memory_fingerprint(&files);
                    Ok((files, fp))
                })
            },
        )
        .await;
    match res {
        Ok(_) => PersonalMemoryError::Unavailable.into_response(),
        Err(e) => e.into_response(),
    }
}

/// A deterministic u32 fingerprint across memory files (matches `memoryFingerprint` in TS).
pub fn memory_fingerprint(files: &[MemoryFileResponse]) -> u32 {
    let mut hasher = Sha256::new();
    let joined = files
        .iter()
        .map(|f| format!("{}\0{}", f.path, f.revision_id.as_deref().unwrap_or("")))
        .collect::<Vec<_>>()
        .join("\n");
    hasher.update(joined.as_bytes());
    let digest = hasher.finalize();
    let raw = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    raw % 2_147_483_646
}

/// Apply a single add/change/remove edit to memory markdown text (mirrors `applyMemoryEdit`).
pub fn apply_memory_edit(
    text: &str,
    kind: &str,
    before: Option<&str>,
    after: Option<&str>,
) -> Option<String> {
    let next = if kind == "add" {
        let added = after?.trim();
        if added.is_empty() || text.contains(added) {
            return None;
        }
        let kept = text.trim_end();
        if kept.is_empty() {
            added.to_string()
        } else {
            format!("{kept}\n{added}")
        }
    } else {
        let target = before?;
        if target.is_empty() || text.matches(target).count() != 1 {
            return None;
        }
        let at = text.find(target)?;
        let line_start = text[..at].rfind('\n').map(|i| i + 1).unwrap_or(0);
        let line_end = text[at + target.len()..]
            .find('\n')
            .map(|i| at + target.len() + i);
        let end = line_end.unwrap_or(text.len());
        let line = format!(
            "{}{}{}",
            &text[line_start..at],
            after.unwrap_or(""),
            &text[at + target.len()..end]
        );
        let bare = line.trim().is_empty()
            || line.trim() == "-"
            || line.trim() == "*"
            || line.trim() == "•";
        let removed = kind == "remove" && bare;
        let combined = if removed {
            let tail_start = line_end.map(|i| i + 1).unwrap_or(end);
            format!("{}{}", &text[..line_start], &text[tail_start..])
        } else {
            format!("{}{}{}", &text[..line_start], line, &text[end..])
        };
        collapse_blank_lines(&combined).trim_end().to_string()
    };
    if next == text || !valid_text(&next) || next.chars().count() > PERSONAL_MEMORY_MAX_CHARS {
        return None;
    }
    Some(next)
}

fn collapse_blank_lines(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut newlines = 0usize;
    for ch in s.chars() {
        if ch == '\n' {
            newlines += 1;
            if newlines <= 2 {
                out.push('\n');
            }
        } else {
            newlines = 0;
            out.push(ch);
        }
    }
    out
}

pub fn router(_state: AppState) -> Router<AppState> {
    let base = "/v1/workspaces/{workspaceId}/personal-memory";
    let files = "/v1/workspaces/{workspaceId}/personal-memory/files";
    let _unused: (HashMap<String, Value>, HashSet<String>) = (HashMap::new(), HashSet::new());
    Router::new()
        .route(
            base,
            get(get_personal_memory)
                .put(save_personal_memory)
                .delete(delete_personal_memory),
        )
        .route(&format!("{base}/undo"), post(undo_personal_memory))
        .route(&format!("{base}/forget"), post(forget_personal_memory))
        .route(
            files,
            get(list_memory_files_handler)
                .put(save_memory_file_handler)
                .delete(delete_memory_file_handler),
        )
        .route(&format!("{files}/read"), get(read_memory_file_handler))
        .route(
            &format!("{base}/instruct"),
            post(instruct_personal_memory_handler),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_group_and_names_match_ts_rules() {
        assert_eq!(memory_group("/profile.md"), Some(MemoryGroup::You));
        assert_eq!(memory_group("/you/about.md"), Some(MemoryGroup::You));
        assert_eq!(
            memory_group("/topics/rust-migration.md"),
            Some(MemoryGroup::Topics)
        );
        assert_eq!(memory_group("/areas/billing.md"), Some(MemoryGroup::Areas));
        assert_eq!(memory_group("/people/alice.md"), Some(MemoryGroup::People));
        assert_eq!(memory_group("/other/foo.md"), None);
        assert_eq!(memory_group("/topics/Bad_Slug.md"), None);
        assert_eq!(memory_group("/topics/nested/a.md"), None);

        assert_eq!(default_memory_name("/profile.md"), "Preferences");
        assert_eq!(default_memory_name("/you/about.md"), "Profile");
        assert_eq!(
            default_memory_name("/topics/rust-migration.md"),
            "Rust migration"
        );
    }

    #[test]
    fn apply_memory_edit_handles_add_change_and_remove() {
        assert_eq!(
            apply_memory_edit("", "add", None, Some("- Prefers Rust")),
            Some("- Prefers Rust".to_string())
        );
        assert_eq!(
            apply_memory_edit(
                "- Prefers Rust\n- Short answers",
                "change",
                Some("Short answers"),
                Some("Concise answers")
            ),
            Some("- Prefers Rust\n- Concise answers".to_string())
        );
        assert_eq!(
            apply_memory_edit(
                "- Prefers Rust\n- Short answers",
                "remove",
                Some("Short answers"),
                None
            ),
            Some("- Prefers Rust".to_string())
        );
    }
}
