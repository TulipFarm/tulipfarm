//! Wave 2d-2b: Workspace Files routes (24 routes).
//!
//! Mirrors `apps/api/src/files.ts`, `packages/files/src/index.ts`,
//! `packages/files/src/sharing.ts`, and `packages/files/src/contracts.ts`.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::header::{CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use chrono::{DateTime, Utc};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::Row;
use tulipfarm_access::{AccessError, HumanActor, LockMode, lock_authorization, resolve_human};
use tulipfarm_object_storage::ObjectStore;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, CommonCompatibility, StorageError, WorkspaceAccess, WorkspaceTx,
    qualified,
};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

const MAXIMUM_FILE_BYTES: usize = 100 * 1024 * 1024;
const DEFAULT_QUOTA_BYTES: i64 = 1024 * 1024 * 1024;
const FILE_VERSION_MIN_COMPAT: i32 = 33;

const GRAPH_LIMIT_ITEMS: usize = 2_000;
const GRAPH_LIMIT_GRANTS: usize = 20_000;
const GRAPH_LIMIT_MEMBERSHIPS: usize = 10_000;
const GRAPH_LIMIT_TEAMS: usize = 2_000;
const GRAPH_LIMIT_ENROLLMENTS: usize = 20_000;
const GRAPH_LIMIT_LINEAGE: usize = 128;
const GRAPH_LIMIT_AUDIENCE_ENTRIES: usize = 200_000;
const GRAPH_LIMIT_ROLE_CHECKS: usize = 20_000_000;

const FILENAME_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

pub fn router() -> Router<AppState> {
    let base = "/v1/workspaces/{workspaceId}/files";
    Router::new()
        .route(&format!("{base}/recent"), get(recent_files_handler))
        .route(&format!("{base}/suggestions"), get(suggest_files_handler))
        .route(&format!("{base}/library"), get(file_library_handler))
        .route(&format!("{base}/usage"), get(file_usage_handler))
        .route(base, get(list_files_handler))
        .route(&format!("{base}/summaries"), get(read_summaries_handler))
        .route(
            &format!("{base}/{{fileId}}"),
            get(read_file_handler).patch(rename_file_handler),
        )
        .route(
            &format!("{base}/{{fileId}}/recent-use"),
            post(record_recent_use_handler),
        )
        .route(
            &format!("{base}/{{fileId}}/details"),
            get(read_details_handler),
        )
        .route(
            &format!("{base}/{{fileId}}/directory"),
            get(read_directory_handler),
        )
        .route(
            &format!("{base}/{{fileId}}/folder"),
            put(create_folder_handler),
        )
        .route(
            &format!("{base}/{{fileId}}/content"),
            put(upload_file_handler)
                .get(download_file_handler)
                .layer(DefaultBodyLimit::max(MAXIMUM_FILE_BYTES)),
        )
        .route(
            &format!("{base}/{{fileId}}/versions"),
            get(list_versions_handler),
        )
        .route(
            &format!("{base}/{{fileId}}/versions/{{version}}/content"),
            get(download_version_handler),
        )
        .route(
            &format!("{base}/{{fileId}}/versions/{{version}}/restore"),
            post(restore_version_handler),
        )
        .route(
            &format!("{base}/{{fileId}}/sharing"),
            get(read_sharing_handler).put(write_sharing_handler),
        )
        .route(
            &format!("{base}/{{fileId}}/move-audience"),
            post(preview_move_handler),
        )
        .route(&format!("{base}/{{fileId}}/parent"), put(move_file_handler))
        .route(
            &format!("{base}/{{fileId}}/deletion"),
            get(preview_deletion_handler),
        )
        .route(
            &format!("{base}/{{fileId}}/delete-forever"),
            post(delete_forever_handler),
        )
        .route(&format!("{base}/{{fileId}}/trash"), put(trash_file_handler))
}

#[derive(Debug)]
enum FilesError {
    Auth(AuthRejection),
    InvalidRequest,
    NotFound,
    Unavailable,
    Conflict,
    InvalidMove,
    Integrity,
    Size,
    Quota,
    Busy,
    GraphLimit,
    InvalidCursor,
    NotOwner,
    OwnedByOthers,
    NotTrashed,
    RestoreDestination,
    MediaType,
    Internal(String),
}

impl IntoResponse for FilesError {
    fn into_response(self) -> Response {
        if let Self::Auth(rejection) = self {
            return rejection.into_response();
        }
        let (status, code) = match self {
            Self::Auth(_) => unreachable!(),
            Self::InvalidRequest => (StatusCode::BAD_REQUEST, "invalid-request"),
            Self::NotFound => (StatusCode::NOT_FOUND, "file-not-found"),
            Self::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "files-unavailable"),
            Self::Conflict => (StatusCode::CONFLICT, "file-conflict"),
            Self::InvalidMove => (StatusCode::CONFLICT, "file-invalid-move"),
            Self::Integrity => (StatusCode::BAD_GATEWAY, "file-integrity"),
            Self::Size => (StatusCode::PAYLOAD_TOO_LARGE, "file-size"),
            Self::Quota => (StatusCode::CONFLICT, "file-quota"),
            Self::Busy => (StatusCode::SERVICE_UNAVAILABLE, "file-busy"),
            Self::GraphLimit => (StatusCode::CONFLICT, "file-graph-limit"),
            Self::InvalidCursor => (StatusCode::BAD_REQUEST, "file-invalid-cursor"),
            Self::NotOwner => (StatusCode::FORBIDDEN, "file-not-owner"),
            Self::OwnedByOthers => (StatusCode::CONFLICT, "file-owned-by-others"),
            Self::NotTrashed => (StatusCode::CONFLICT, "file-not-trashed"),
            Self::RestoreDestination => (StatusCode::CONFLICT, "file-restore-destination"),
            Self::MediaType => (StatusCode::UNSUPPORTED_MEDIA_TYPE, "file-media-type"),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "files operation failed");
                (StatusCode::INTERNAL_SERVER_ERROR, "file-operation-failed")
            }
        };
        (status, Json(json!({ "error": code }))).into_response()
    }
}

impl From<AuthRejection> for FilesError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

async fn lock_and_resolve_human<C: tokio_postgres::GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
    mode: LockMode,
) -> Result<HumanActor, AccessError> {
    lock_authorization(client, schema, mode, true, None).await?;
    resolve_human(client, schema, user_id).await
}

impl From<StorageError> for FilesError {
    fn from(err: StorageError) -> Self {
        tracing::warn!(error = %err, "workspace storage unavailable for files");
        Self::Unavailable
    }
}

impl From<AccessError> for FilesError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<tokio_postgres::Error> for FilesError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(format!("{err:?}"))
    }
}

impl From<deadpool_postgres::PoolError> for FilesError {
    fn from(err: deadpool_postgres::PoolError) -> Self {
        Self::Internal(err.to_string())
    }
}

// ---------------------------------------------------------------------------
// Domain models & validation
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum FileRole {
    Viewer,
    Editor,
    Manager,
}

impl FileRole {
    fn level(self) -> i32 {
        match self {
            Self::Viewer => 1,
            Self::Editor => 2,
            Self::Manager => 3,
        }
    }

    fn from_level(level: i32) -> Option<Self> {
        match level {
            3 => Some(Self::Manager),
            2 => Some(Self::Editor),
            1 => Some(Self::Viewer),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Viewer => "viewer",
            Self::Editor => "editor",
            Self::Manager => "manager",
        }
    }

    fn parse(s: &str) -> Result<Self, FilesError> {
        match s {
            "viewer" => Ok(Self::Viewer),
            "editor" => Ok(Self::Editor),
            "manager" => Ok(Self::Manager),
            _ => Err(FilesError::InvalidRequest),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum SubjectKind {
    Individual,
    Team,
}

impl SubjectKind {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Individual => "individual",
            Self::Team => "team",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct FileSubject {
    kind: SubjectKind,
    id: Uuid,
}

#[derive(Debug, Clone, Serialize)]
struct FileItemRow {
    id: Uuid,
    kind: String,
    creator_membership_id: Uuid,
    parent_id: Option<Uuid>,
    name: String,
    trashed_at: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
    object_key: Option<Uuid>,
    media_type: Option<String>,
    size: Option<i64>,
    sha256: Option<String>,
    ready: bool,
    deleting_at: Option<DateTime<Utc>>,
    deletion_failed_at: Option<DateTime<Utc>>,
    modified_at: Option<DateTime<Utc>>,
    object_owner: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    row_version: Option<String>,
}

impl FileItemRow {
    fn from_row(row: &Row) -> Result<Self, FilesError> {
        Ok(Self {
            id: row.try_get("id")?,
            kind: row.try_get("kind")?,
            creator_membership_id: row.try_get("creator_membership_id")?,
            parent_id: row.try_get("parent_id")?,
            name: row.try_get("name")?,
            trashed_at: row.try_get("trashed_at")?,
            created_at: row.try_get("created_at")?,
            object_key: row.try_get("object_key")?,
            media_type: row.try_get("media_type")?,
            size: row.try_get::<_, Option<i32>>("size")?.map(i64::from),
            sha256: row.try_get("sha256")?,
            ready: row.try_get("ready")?,
            deleting_at: row.try_get("deleting_at").unwrap_or(None),
            deletion_failed_at: row.try_get("deletion_failed_at").unwrap_or(None),
            modified_at: row.try_get("modified_at").unwrap_or(None),
            object_owner: row
                .try_get::<_, Option<String>>("object_owner")
                .ok()
                .flatten()
                .unwrap_or_else(|| "files".to_string()),
            row_version: row.try_get("row_version").ok(),
        })
    }

    fn summary(&self, role: FileRole) -> FileSummary {
        let deletion = match (self.deleting_at, self.deletion_failed_at) {
            (None, _) => None,
            (Some(_), None) => Some("deleting".to_string()),
            (Some(_), Some(_)) => Some("failed".to_string()),
        };
        FileSummary {
            id: self.id,
            kind: self.kind.clone(),
            name: self.name.clone(),
            parent_id: self.parent_id,
            creator_membership_id: self.creator_membership_id,
            media_type: self.media_type.clone(),
            size: self.size,
            trashed: self.trashed_at.is_some(),
            role,
            deletion,
        }
    }

    fn object_path(&self, workspace_id: Uuid) -> Option<String> {
        let key = self.object_key?;
        if self.object_owner == "attachment" {
            Some(format!("{workspace_id}/{key}"))
        } else {
            Some(format!("{workspace_id}/files/{key}"))
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileSummary {
    id: Uuid,
    kind: String,
    name: String,
    parent_id: Option<Uuid>,
    creator_membership_id: Uuid,
    media_type: Option<String>,
    size: Option<i64>,
    trashed: bool,
    role: FileRole,
    deletion: Option<String>,
}

#[derive(Debug, Clone)]
struct FileMember {
    membership_id: Uuid,
    user_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FilePerson {
    membership_id: Uuid,
    name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileDirectoryPerson {
    membership_id: Uuid,
    name: String,
    email: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileVersionRow {
    file_id: Uuid,
    version: i32,
    object_key: Uuid,
    object_owner: String,
    size: i64,
    media_type: String,
    sha256: String,
    created_by_membership_id: Uuid,
    source: String,
    created_at: DateTime<Utc>,
}

impl FileVersionRow {
    fn from_row(row: &Row) -> Result<Self, FilesError> {
        Ok(Self {
            file_id: row.try_get("file_id")?,
            version: row.try_get("version")?,
            object_key: row.try_get("object_key")?,
            object_owner: row.try_get("object_owner")?,
            size: i64::from(row.try_get::<_, i32>("size")?),
            media_type: row.try_get("media_type")?,
            sha256: row.try_get("sha256")?,
            created_by_membership_id: row.try_get("created_by_membership_id")?,
            source: row.try_get("source")?,
            created_at: row.try_get("created_at")?,
        })
    }

    fn object_path(&self, workspace_id: Uuid) -> String {
        if self.object_owner == "attachment" {
            format!("{workspace_id}/{}", self.object_key)
        } else {
            format!("{workspace_id}/files/{}", self.object_key)
        }
    }
}

fn validate_file_name(raw: &str) -> Result<String, FilesError> {
    if raw.is_empty() || raw.len() > 255 {
        return Err(FilesError::InvalidRequest);
    }
    for ch in raw.chars() {
        let code = ch as u32;
        if code < 32 || code == 127 || ch == '/' || ch == '\\' {
            return Err(FilesError::InvalidRequest);
        }
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(FilesError::InvalidRequest);
    }
    Ok(trimmed.to_string())
}

fn validate_media_type(raw: &str) -> Result<String, FilesError> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$").expect("valid media type regex")
    });
    if raw.len() > 127 || !re.is_match(raw) {
        return Err(FilesError::InvalidRequest);
    }
    Ok(raw.to_string())
}

fn validate_move_fingerprint(raw: &str) -> Result<&str, FilesError> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re =
        RE.get_or_init(|| Regex::new(r"^files-move-v1:[a-f0-9]{64}$").expect("valid fp regex"));
    if !re.is_match(raw) {
        return Err(FilesError::InvalidRequest);
    }
    Ok(raw)
}

fn parse_uuid(raw: &str) -> Result<Uuid, FilesError> {
    Uuid::parse_str(raw).map_err(|_| FilesError::InvalidRequest)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn runtime_and_pool(
    state: &AppState,
) -> Result<
    (
        std::sync::Arc<tulipfarm_workspace_storage::WorkspaceRuntime>,
        &deadpool_postgres::Pool,
    ),
    FilesError,
> {
    let runtime = state
        .workspace_runtime
        .clone()
        .ok_or(FilesError::Unavailable)?;
    let pool = state.pool.as_ref().ok_or(FilesError::Unavailable)?;
    Ok((runtime, pool))
}

fn require_object_store(state: &AppState) -> Result<&ObjectStore, FilesError> {
    state.object_store.as_deref().ok_or(FilesError::Unavailable)
}

async fn resolve_people(
    pool: &deadpool_postgres::Pool,
    members: &[FileMember],
) -> Result<Vec<FileDirectoryPerson>, FilesError> {
    if members.is_empty() {
        return Ok(Vec::new());
    }
    let user_ids: Vec<String> = members.iter().map(|m| m.user_id.clone()).collect();
    let client = pool.get().await?;
    let rows = client
        .query(
            "SELECT id::text, name, email FROM app.users WHERE id::text = ANY($1::text[])",
            &[&user_ids],
        )
        .await?;
    let mut found: HashMap<String, (String, String)> = HashMap::with_capacity(rows.len());
    for row in rows {
        let id: String = row.try_get("id")?;
        let name: String = row.try_get("name")?;
        let email: String = row.try_get("email")?;
        found.insert(id, (name, email));
    }
    Ok(members
        .iter()
        .map(|member| {
            if let Some((name, email)) = found.get(&member.user_id) {
                let trimmed = name.trim();
                FileDirectoryPerson {
                    membership_id: member.membership_id,
                    name: if trimmed.is_empty() {
                        "Unnamed member".to_string()
                    } else {
                        trimmed.to_string()
                    },
                    email: email.clone(),
                }
            } else {
                FileDirectoryPerson {
                    membership_id: member.membership_id,
                    name: "Former member".to_string(),
                    email: String::new(),
                }
            }
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Database helpers (quota, access, lineage, recommendations)
// ---------------------------------------------------------------------------

async fn relation_installed(tx: &WorkspaceTx<'_>, name: &str) -> Result<bool, FilesError> {
    let qualified = qualified(&tx.schema, name);
    let row = tx
        .tx
        .client()
        .query_one(
            "SELECT to_regclass($1) IS NOT NULL AS present",
            &[&qualified],
        )
        .await?;
    Ok(row.try_get("present")?)
}

async fn lock_storage(tx: &WorkspaceTx<'_>) -> Result<(), FilesError> {
    tx.tx
        .client()
        .query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 209871))",
            &[&tx.schema],
        )
        .await?;
    Ok(())
}

async fn charged_bytes(tx: &WorkspaceTx<'_>) -> Result<i64, FilesError> {
    let files = relation_installed(tx, "tf_files").await?;
    let attachments = relation_installed(tx, "tf_conversation_attachments").await?;
    let packages = relation_installed(tx, "tf_skill_package_objects").await?;
    let file_versions = relation_installed(tx, "tf_file_versions").await?;
    let row_attachments = relation_installed(tx, "tf_row_attachments").await?;

    let t_files = qualified(&tx.schema, "tf_files");
    let t_versions = qualified(&tx.schema, "tf_file_versions");
    let t_attachments = qualified(&tx.schema, "tf_conversation_attachments");
    let t_packages = qualified(&tx.schema, "tf_skill_package_objects");
    let t_row_attachments = qualified(&tx.schema, "tf_row_attachments");

    let mut total: i64 = 0;

    if files {
        let row = tx
            .tx
            .client()
            .query_one(
                &format!("SELECT COALESCE(sum(size), 0)::bigint AS total FROM {t_files}"),
                &[],
            )
            .await?;
        total += row.try_get::<_, i64>("total")?;
    }

    if files && file_versions {
        let attach_filter = if attachments {
            format!(
                "AND NOT (v.object_owner = 'attachment' AND EXISTS (SELECT 1 FROM {t_attachments} a \
                 WHERE a.id = v.file_id AND a.state <> 'abandoned' \
                 AND NOT (a.state = 'bound' AND f.creator_membership_id = a.membership_id AND f.sha256 = a.sha256)))"
            )
        } else {
            String::new()
        };
        let row = tx
            .tx
            .client()
            .query_one(
                &format!(
                    "SELECT COALESCE(sum(v.size), 0)::bigint AS total FROM {t_versions} v \
                     JOIN {t_files} f ON f.id = v.file_id \
                     WHERE v.object_key IS DISTINCT FROM f.object_key {attach_filter}"
                ),
                &[],
            )
            .await?;
        total += row.try_get::<_, i64>("total")?;
    }

    if attachments {
        let files_filter = if files {
            format!(
                "AND NOT (a.state = 'bound' AND EXISTS (SELECT 1 FROM {t_files} f \
                 WHERE f.id = a.id AND f.creator_membership_id = a.membership_id AND f.sha256 = a.sha256))"
            )
        } else {
            String::new()
        };
        let row = tx
            .tx
            .client()
            .query_one(
                &format!(
                    "SELECT COALESCE(sum(a.size), 0)::bigint AS total FROM {t_attachments} a \
                     WHERE a.state <> 'abandoned' {files_filter}"
                ),
                &[],
            )
            .await?;
        total += row.try_get::<_, i64>("total")?;
    }

    if packages {
        let row = tx
            .tx
            .client()
            .query_one(
                &format!("SELECT COALESCE(sum(size), 0)::bigint AS total FROM {t_packages}"),
                &[],
            )
            .await?;
        total += row.try_get::<_, i64>("total")?;
    }

    if row_attachments {
        let row = tx
            .tx
            .client()
            .query_one(
                &format!(
                    "SELECT COALESCE(sum(size), 0)::bigint AS total FROM {t_row_attachments} \
                     WHERE chat_attachment_id IS NULL"
                ),
                &[],
            )
            .await?;
        total += row.try_get::<_, i64>("total")?;
    }

    Ok(total)
}

#[derive(Clone, Copy)]
enum AccessTraversal {
    Ordinary,
    Sharing,
}

#[derive(Clone, Copy)]
enum TrashAccess {
    None,
    SelfOnly,
    Lineage,
}

async fn load_lineage(
    tx: &WorkspaceTx<'_>,
    id: Uuid,
    traversal: AccessTraversal,
) -> Result<Vec<FileItemRow>, FilesError> {
    let t_files = qualified(&tx.schema, "tf_files");
    match traversal {
        AccessTraversal::Sharing => {
            let limit = (GRAPH_LIMIT_LINEAGE + 1) as i64;
            let rows = tx
                .tx
                .client()
                .query(
                    &format!(
                        "WITH RECURSIVE ancestors AS ( \
                            SELECT id, parent_id FROM {t_files} WHERE id = $1 \
                            UNION SELECT parent.id, parent.parent_id FROM {t_files} parent \
                            JOIN ancestors child ON parent.id = child.parent_id \
                        ), bounded_ancestors AS MATERIALIZED (SELECT * FROM ancestors LIMIT $2) \
                        SELECT * FROM bounded_ancestors"
                    ),
                    &[&id, &limit],
                )
                .await?;
            if rows.len() > GRAPH_LIMIT_LINEAGE {
                return Err(FilesError::GraphLimit);
            }
            let mut ids = HashSet::with_capacity(rows.len());
            let mut refs = Vec::with_capacity(rows.len());
            for row in rows {
                let entry_id: Uuid = row.try_get("id")?;
                let parent_id: Option<Uuid> = row.try_get("parent_id")?;
                ids.insert(entry_id);
                refs.push((entry_id, parent_id));
            }
            if refs
                .iter()
                .any(|(_, parent_id)| parent_id.is_some_and(|pid| !ids.contains(&pid)))
            {
                return Err(FilesError::NotFound);
            }
            if !refs.is_empty() && !refs.iter().any(|(_, parent_id)| parent_id.is_none()) {
                return Err(FilesError::InvalidMove);
            }
            let id_vec: Vec<Uuid> = ids.into_iter().collect();
            let full_rows = tx
                .tx
                .client()
                .query(
                    &format!("SELECT * FROM {t_files} WHERE id = ANY($1::uuid[])"),
                    &[&id_vec],
                )
                .await?;
            full_rows.iter().map(FileItemRow::from_row).collect()
        }
        AccessTraversal::Ordinary => {
            let rows = tx
                .tx
                .client()
                .query(
                    &format!(
                        "WITH RECURSIVE ancestors AS ( \
                            SELECT * FROM {t_files} WHERE id = $1 \
                            UNION SELECT parent.* FROM {t_files} parent \
                            JOIN ancestors child ON parent.id = child.parent_id \
                        ) SELECT * FROM ancestors"
                    ),
                    &[&id],
                )
                .await?;
            rows.iter().map(FileItemRow::from_row).collect()
        }
    }
}

async fn check_access(
    tx: &WorkspaceTx<'_>,
    actor: &HumanActor,
    id: Uuid,
    required: FileRole,
    trash: TrashAccess,
    stranded: bool,
    traversal: AccessTraversal,
) -> Result<(FileItemRow, FileRole), FilesError> {
    let chain = load_lineage(tx, id, traversal).await?;
    let item = chain
        .iter()
        .find(|entry| entry.id == id)
        .cloned()
        .ok_or(FilesError::NotFound)?;

    if chain
        .iter()
        .any(|entry| !entry.ready || entry.deleting_at.is_some())
    {
        return Err(FilesError::NotFound);
    }

    let rescue = stranded
        && item.creator_membership_id == actor.membership_id
        && chain
            .iter()
            .any(|entry| entry.id != id && entry.trashed_at.is_some());

    if !rescue
        && chain.iter().any(|entry| {
            entry.trashed_at.is_some()
                && !matches!(trash, TrashAccess::Lineage)
                && !(matches!(trash, TrashAccess::SelfOnly) && entry.id == id)
        })
    {
        return Err(FilesError::NotFound);
    }

    let t_files = qualified(&tx.schema, "tf_files");
    let t_grants = qualified(&tx.schema, "tf_file_grants");
    let t_mt = qualified(&tx.schema, "tf_member_teams");
    let t_teams = qualified(&tx.schema, "tf_teams");

    let level: i32 = match traversal {
        AccessTraversal::Sharing => {
            let chain_ids: Vec<Uuid> = chain.iter().map(|e| e.id).collect();
            let row = tx
                .tx
                .client()
                .query_one(
                    &format!(
                        "WITH ancestors AS (SELECT * FROM {t_files} WHERE id = ANY($1::uuid[])) \
                         SELECT CASE WHEN EXISTS (SELECT 1 FROM ancestors WHERE creator_membership_id = $2) THEN 3 ELSE \
                         COALESCE((SELECT max(CASE g.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END) \
                           FROM {t_grants} g JOIN ancestors a ON a.id = g.item_id \
                           WHERE (g.subject_kind = 'individual' AND g.subject_id = $2) \
                             OR (g.subject_kind = 'team' AND EXISTS (SELECT 1 FROM {t_mt} mt \
                               JOIN {t_teams} t ON t.id = mt.team_id WHERE mt.membership_id = $2 AND mt.team_id = g.subject_id))), 0) END AS level"
                    ),
                    &[&chain_ids, &actor.membership_id],
                )
                .await?;
            row.try_get("level")?
        }
        AccessTraversal::Ordinary => {
            let row = tx
                .tx
                .client()
                .query_one(
                    &format!(
                        "WITH RECURSIVE ancestors AS ( \
                            SELECT * FROM {t_files} WHERE id = $1 \
                            UNION SELECT parent.* FROM {t_files} parent JOIN ancestors child ON parent.id = child.parent_id \
                        ) \
                        SELECT CASE WHEN EXISTS (SELECT 1 FROM ancestors WHERE creator_membership_id = $2) THEN 3 ELSE \
                        COALESCE((SELECT max(CASE g.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END) \
                          FROM {t_grants} g JOIN ancestors a ON a.id = g.item_id \
                          WHERE (g.subject_kind = 'individual' AND g.subject_id = $2) \
                            OR (g.subject_kind = 'team' AND EXISTS (SELECT 1 FROM {t_mt} mt \
                              JOIN {t_teams} t ON t.id = mt.team_id WHERE mt.membership_id = $2 AND mt.team_id = g.subject_id))), 0) END AS level"
                    ),
                    &[&id, &actor.membership_id],
                )
                .await?;
            row.try_get("level")?
        }
    };

    if level < required.level() {
        return Err(FilesError::NotFound);
    }
    let role = FileRole::from_level(level).ok_or(FilesError::NotFound)?;
    Ok((item, role))
}

async fn check_destination(
    tx: &WorkspaceTx<'_>,
    actor: &HumanActor,
    parent_id: Option<Uuid>,
    traversal: AccessTraversal,
) -> Result<(), FilesError> {
    if let Some(pid) = parent_id {
        let (item, _) = check_access(
            tx,
            actor,
            pid,
            FileRole::Editor,
            TrashAccess::None,
            false,
            traversal,
        )
        .await?;
        if item.kind != "folder" {
            return Err(FilesError::InvalidMove);
        }
    }
    Ok(())
}

async fn readable_path(
    tx: &WorkspaceTx<'_>,
    actor: &HumanActor,
    mut parent_id: Option<Uuid>,
) -> Result<Vec<FileSummary>, FilesError> {
    let mut path = Vec::new();
    while let Some(pid) = parent_id {
        if path.len() >= GRAPH_LIMIT_LINEAGE {
            break;
        }
        match check_access(
            tx,
            actor,
            pid,
            FileRole::Viewer,
            TrashAccess::None,
            false,
            AccessTraversal::Ordinary,
        )
        .await
        {
            Ok((item, role)) => {
                parent_id = item.parent_id;
                path.insert(0, item.summary(role));
            }
            Err(FilesError::NotFound) => break,
            Err(e) => return Err(e),
        }
    }
    Ok(path)
}

async fn active_members(
    tx: &WorkspaceTx<'_>,
    ids: Option<&[Uuid]>,
) -> Result<Vec<FileMember>, FilesError> {
    let t_memberships = qualified(&tx.schema, "tf_memberships");
    let rows = tx
        .tx
        .client()
        .query(
            &format!(
                "SELECT id, user_id FROM {t_memberships} \
                 WHERE removed_at IS NULL AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[])) \
                 ORDER BY created_at, id"
            ),
            &[&ids],
        )
        .await?;
    rows.into_iter()
        .map(|row| {
            Ok(FileMember {
                membership_id: row.try_get("id")?,
                user_id: row.try_get("user_id")?,
            })
        })
        .collect()
}

async fn version_rows(
    tx: &WorkspaceTx<'_>,
    file_id: Uuid,
    version: Option<i32>,
) -> Result<Vec<FileVersionRow>, FilesError> {
    let t_versions = qualified(&tx.schema, "tf_file_versions");
    let rows = tx
        .tx
        .client()
        .query(
            &format!(
                "SELECT * FROM {t_versions} WHERE file_id = $1 AND ($2::integer IS NULL OR version = $2) \
                 ORDER BY version DESC"
            ),
            &[&file_id, &version],
        )
        .await?;
    rows.iter().map(FileVersionRow::from_row).collect()
}

async fn record_recommendation_change(
    tx: &WorkspaceTx<'_>,
    kind: &str,
    source_id: Uuid,
    membership_ids: &[Uuid],
    invalidate: bool,
) -> Result<(), FilesError> {
    if membership_ids.is_empty() || !relation_installed(tx, "tf_recommendation_changes").await? {
        return Ok(());
    }
    let t_changes = qualified(&tx.schema, "tf_recommendation_changes");
    let change_id = Uuid::new_v4();
    tx.tx
        .client()
        .execute(
            &format!(
                "INSERT INTO {t_changes} (id, kind, source_id, membership_ids, invalidate) \
                 VALUES ($1, $2, $3, $4, $5)"
            ),
            &[&change_id, &kind, &source_id, &membership_ids, &invalidate],
        )
        .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Sharing graph (mirrors packages/files/src/sharing.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
struct GrantRow {
    item_id: Uuid,
    subject_kind: String,
    subject_id: Uuid,
    role: String,
    row_version: String,
}

#[derive(Debug, Clone, Serialize)]
struct MembershipRow {
    id: Uuid,
    user_id: String,
    role: String,
    created_at: DateTime<Utc>,
    removed_at: Option<DateTime<Utc>>,
    row_version: String,
}

#[derive(Debug, Clone, Serialize)]
struct TeamRow {
    id: Uuid,
    name: String,
    created_at: DateTime<Utc>,
    row_version: String,
}

#[derive(Debug, Clone, Serialize)]
struct EnrollmentRow {
    membership_id: Uuid,
    team_id: Uuid,
    row_version: String,
}

struct SharingGraph {
    items: Vec<FileItemRow>,
    grants: Vec<GrantRow>,
    memberships: Vec<MembershipRow>,
    teams: Vec<TeamRow>,
    enrollments: Vec<EnrollmentRow>,
    by_id: HashMap<Uuid, FileItemRow>,
    active_memberships: HashSet<Uuid>,
    member_teams: HashMap<Uuid, HashSet<Uuid>>,
    grants_by_item: HashMap<Uuid, Vec<GrantRow>>,
}

fn within_limit(val: usize, limit: usize) -> Result<(), FilesError> {
    if val > limit {
        Err(FilesError::GraphLimit)
    } else {
        Ok(())
    }
}

async fn load_sharing_graph(
    tx: &WorkspaceTx<'_>,
    id: Uuid,
    parent_id: Option<Uuid>,
    descendants: bool,
) -> Result<SharingGraph, FilesError> {
    let t_files = qualified(&tx.schema, "tf_files");
    let t_grants = qualified(&tx.schema, "tf_file_grants");
    let t_memberships = qualified(&tx.schema, "tf_memberships");
    let t_teams = qualified(&tx.schema, "tf_teams");
    let t_mt = qualified(&tx.schema, "tf_member_teams");

    let item_limit = (GRAPH_LIMIT_ITEMS + 1) as i64;
    let item_rows = tx
        .tx
        .client()
        .query(
            &format!(
                "WITH RECURSIVE subtree AS ( \
                    SELECT id FROM {t_files} WHERE id = $1 \
                    UNION SELECT f.id FROM {t_files} f JOIN subtree s ON f.parent_id = s.id WHERE $3 \
                ), lineage AS ( \
                    SELECT id, parent_id FROM {t_files} WHERE id = $1 OR id = $2 \
                    UNION SELECT f.id, f.parent_id FROM {t_files} f JOIN lineage a ON a.parent_id = f.id \
                ), subtree_ids AS MATERIALIZED (SELECT id FROM subtree LIMIT $4), \
                   lineage_ids AS MATERIALIZED (SELECT id FROM lineage LIMIT $4) \
                SELECT f.*, f.xmin::text AS row_version FROM {t_files} f \
                WHERE f.id IN (SELECT id FROM subtree_ids UNION SELECT id FROM lineage_ids) \
                ORDER BY f.id LIMIT $4"
            ),
            &[&id, &parent_id, &descendants, &item_limit],
        )
        .await?;
    within_limit(item_rows.len(), GRAPH_LIMIT_ITEMS)?;
    let items: Vec<FileItemRow> = item_rows
        .iter()
        .map(FileItemRow::from_row)
        .collect::<Result<_, _>>()?;
    let item_ids: Vec<Uuid> = items.iter().map(|i| i.id).collect();

    let grant_limit = (GRAPH_LIMIT_GRANTS + 1) as i64;
    let grant_rows = tx
        .tx
        .client()
        .query(
            &format!(
                "SELECT g.item_id, g.subject_kind, g.subject_id, g.role, g.xmin::text AS row_version \
                 FROM {t_grants} g WHERE item_id = ANY($1::uuid[]) \
                 ORDER BY item_id, subject_kind, subject_id LIMIT $2"
            ),
            &[&item_ids, &grant_limit],
        )
        .await?;
    within_limit(grant_rows.len(), GRAPH_LIMIT_GRANTS)?;
    let grants: Vec<GrantRow> = grant_rows
        .into_iter()
        .map(|r| {
            Ok(GrantRow {
                item_id: r.try_get("item_id")?,
                subject_kind: r.try_get("subject_kind")?,
                subject_id: r.try_get("subject_id")?,
                role: r.try_get("role")?,
                row_version: r.try_get("row_version")?,
            })
        })
        .collect::<Result<_, FilesError>>()?;

    let mem_limit = (GRAPH_LIMIT_MEMBERSHIPS + 1) as i64;
    let mem_rows = tx
        .tx
        .client()
        .query(
            &format!(
                "SELECT m.id, m.user_id, m.role, m.created_at, m.removed_at, m.xmin::text AS row_version \
                 FROM {t_memberships} m ORDER BY id LIMIT $1"
            ),
            &[&mem_limit],
        )
        .await?;
    within_limit(mem_rows.len(), GRAPH_LIMIT_MEMBERSHIPS)?;
    let memberships: Vec<MembershipRow> = mem_rows
        .into_iter()
        .map(|r| {
            Ok(MembershipRow {
                id: r.try_get("id")?,
                user_id: r.try_get("user_id")?,
                role: r.try_get("role")?,
                created_at: r.try_get("created_at")?,
                removed_at: r.try_get("removed_at")?,
                row_version: r.try_get("row_version")?,
            })
        })
        .collect::<Result<_, FilesError>>()?;

    let team_limit = (GRAPH_LIMIT_TEAMS + 1) as i64;
    let team_rows = tx
        .tx
        .client()
        .query(
            &format!(
                "SELECT t.id, t.name, t.created_at, t.xmin::text AS row_version \
                 FROM {t_teams} t ORDER BY id LIMIT $1"
            ),
            &[&team_limit],
        )
        .await?;
    within_limit(team_rows.len(), GRAPH_LIMIT_TEAMS)?;
    let teams: Vec<TeamRow> = team_rows
        .into_iter()
        .map(|r| {
            Ok(TeamRow {
                id: r.try_get("id")?,
                name: r.try_get("name")?,
                created_at: r.try_get("created_at")?,
                row_version: r.try_get("row_version")?,
            })
        })
        .collect::<Result<_, FilesError>>()?;

    let enroll_limit = (GRAPH_LIMIT_ENROLLMENTS + 1) as i64;
    let enroll_rows = tx
        .tx
        .client()
        .query(
            &format!(
                "SELECT e.membership_id, e.team_id, e.xmin::text AS row_version \
                 FROM {t_mt} e ORDER BY membership_id, team_id LIMIT $1"
            ),
            &[&enroll_limit],
        )
        .await?;
    within_limit(enroll_rows.len(), GRAPH_LIMIT_ENROLLMENTS)?;
    let enrollments: Vec<EnrollmentRow> = enroll_rows
        .into_iter()
        .map(|r| {
            Ok(EnrollmentRow {
                membership_id: r.try_get("membership_id")?,
                team_id: r.try_get("team_id")?,
                row_version: r.try_get("row_version")?,
            })
        })
        .collect::<Result<_, FilesError>>()?;

    let by_id: HashMap<Uuid, FileItemRow> = items.iter().map(|i| (i.id, i.clone())).collect();
    let active_memberships: HashSet<Uuid> = memberships
        .iter()
        .filter(|m| m.removed_at.is_none())
        .map(|m| m.id)
        .collect();
    let team_ids: HashSet<Uuid> = teams.iter().map(|t| t.id).collect();
    let mut member_teams: HashMap<Uuid, HashSet<Uuid>> = HashMap::new();
    for e in &enrollments {
        if team_ids.contains(&e.team_id) {
            member_teams
                .entry(e.membership_id)
                .or_default()
                .insert(e.team_id);
        }
    }
    let mut grants_by_item: HashMap<Uuid, Vec<GrantRow>> = HashMap::new();
    for g in &grants {
        grants_by_item.entry(g.item_id).or_default().push(g.clone());
    }

    Ok(SharingGraph {
        items,
        grants,
        memberships,
        teams,
        enrollments,
        by_id,
        active_memberships,
        member_teams,
        grants_by_item,
    })
}

impl SharingGraph {
    fn chain(
        &self,
        id: Uuid,
        moved: Option<(Uuid, Option<Uuid>)>,
    ) -> Result<Vec<FileItemRow>, FilesError> {
        let mut result = Vec::new();
        let mut visited = HashSet::new();
        let mut current = Some(id);
        while let Some(cur) = current {
            if !visited.insert(cur) {
                return Err(FilesError::InvalidMove);
            }
            let item = self.by_id.get(&cur).ok_or(FilesError::NotFound)?;
            let mut copy = item.clone();
            if let Some((mid, _)) = moved
                && cur == mid
            {
                copy.trashed_at = None;
            }
            result.push(copy);
            within_limit(result.len(), GRAPH_LIMIT_LINEAGE)?;
            current = if let Some((mid, new_parent)) = moved
                && cur == mid
            {
                new_parent
            } else {
                item.parent_id
            };
        }
        Ok(result)
    }

    fn effective_role(&self, lineage: &[FileItemRow], membership_id: Uuid) -> Option<FileRole> {
        if !self.active_memberships.contains(&membership_id) {
            return None;
        }
        let mut role: Option<FileRole> = None;
        for item in lineage {
            if item.creator_membership_id == membership_id {
                return Some(FileRole::Manager);
            }
            if let Some(grants) = self.grants_by_item.get(&item.id) {
                for g in grants {
                    let applies = if g.subject_kind == "individual" {
                        g.subject_id == membership_id
                    } else {
                        self.member_teams
                            .get(&membership_id)
                            .is_some_and(|set| set.contains(&g.subject_id))
                    };
                    if applies
                        && let Ok(gr) = FileRole::parse(&g.role)
                        && role.is_none_or(|r| gr.level() > r.level())
                    {
                        role = Some(gr);
                    }
                }
            }
        }
        role
    }

    fn available(lineage: &[FileItemRow], trash_id: Option<Uuid>) -> bool {
        lineage
            .iter()
            .all(|item| item.ready && (item.trashed_at.is_none() || Some(item.id) == trash_id))
    }

    fn require_access(
        &self,
        actor: &HumanActor,
        id: Uuid,
        required: FileRole,
        trash: bool,
        stranded: bool,
    ) -> Result<(FileItemRow, FileRole), FilesError> {
        let lineage = self.chain(id, None)?;
        let item = self.by_id.get(&id).ok_or(FilesError::NotFound)?;
        let role = self
            .effective_role(&lineage, actor.membership_id)
            .ok_or(FilesError::NotFound)?;
        let rescue = stranded
            && item.creator_membership_id == actor.membership_id
            && lineage.iter().all(|e| e.ready)
            && lineage.iter().skip(1).any(|e| e.trashed_at.is_some());
        if !(rescue || Self::available(&lineage, if trash { Some(id) } else { None }))
            || role.level() < required.level()
        {
            return Err(FilesError::NotFound);
        }
        Ok((item.clone(), role))
    }

    fn reference(
        &self,
        actor: &HumanActor,
        item: &FileItemRow,
        moved: Option<&[FileItemRow]>,
    ) -> Result<Value, FilesError> {
        let lineage = self.chain(item.id, None)?;
        let reachable = |path: &[FileItemRow]| {
            Self::available(path, None) && self.effective_role(path, actor.membership_id).is_some()
        };
        if reachable(&lineage) || moved.is_some_and(reachable) {
            Ok(json!({ "kind": "readable", "id": item.id, "name": item.name }))
        } else {
            Ok(json!({ "kind": "restricted" }))
        }
    }

    fn audience(&self, lineage: &[FileItemRow]) -> Vec<Value> {
        self.memberships
            .iter()
            .filter_map(|m| {
                self.effective_role(lineage, m.id)
                    .map(|role| json!({ "membershipId": m.id, "role": role.as_str() }))
            })
            .collect()
    }

    fn require_audience_budget(&self, lineages: &[&[FileItemRow]]) -> Result<(), FilesError> {
        within_limit(
            self.memberships.len().saturating_mul(lineages.len()),
            GRAPH_LIMIT_AUDIENCE_ENTRIES,
        )?;
        let checks: usize = lineages
            .iter()
            .map(|lineage| {
                lineage
                    .iter()
                    .map(|item| 1 + self.grants_by_item.get(&item.id).map_or(0, Vec::len))
                    .sum::<usize>()
            })
            .sum();
        within_limit(
            self.memberships.len().saturating_mul(checks),
            GRAPH_LIMIT_ROLE_CHECKS,
        )
    }

    fn sharing_snapshot(&self, actor: &HumanActor, id: Uuid) -> Result<Value, FilesError> {
        let (item, _) = self.require_access(actor, id, FileRole::Manager, false, false)?;
        let lineage = self.chain(id, None)?;
        self.require_audience_budget(&[&lineage])?;
        let ownership = |it: &FileItemRow| {
            json!({
                "membershipId": it.creator_membership_id,
                "active": self.active_memberships.contains(&it.creator_membership_id),
            })
        };
        let mut inherited = Vec::new();
        for ancestor in lineage.iter().skip(1) {
            let source = self.reference(actor, ancestor, None)?;
            inherited.push(json!({
                "kind": "ownership",
                "source": source,
                "owner": ownership(ancestor),
            }));
            if let Some(grants) = self.grants_by_item.get(&ancestor.id) {
                for g in grants {
                    inherited.push(json!({
                        "kind": "grant",
                        "source": source,
                        "grant": {
                            "subject": { "kind": g.subject_kind, "id": g.subject_id },
                            "role": g.role,
                        },
                    }));
                }
            }
        }
        let direct_grants: Vec<Value> = self
            .grants_by_item
            .get(&id)
            .map(|grants| {
                grants
                    .iter()
                    .map(|g| {
                        json!({
                            "subject": { "kind": g.subject_kind, "id": g.subject_id },
                            "role": g.role,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        Ok(json!({
            "item": { "kind": "readable", "id": item.id, "name": item.name },
            "creator": ownership(&item),
            "effectiveRole": "manager",
            "directGrants": direct_grants,
            "inherited": inherited,
            "effectiveAudience": self.audience(&lineage),
        }))
    }

    fn move_preview(
        &self,
        actor: &HumanActor,
        workspace_id: Uuid,
        id: Uuid,
        parent_id: Option<Uuid>,
    ) -> Result<(Value, String), FilesError> {
        let (item, _) = self.require_access(actor, id, FileRole::Manager, true, true)?;
        let destination = if let Some(pid) = parent_id {
            let (target, role) = self.require_access(actor, pid, FileRole::Editor, false, false)?;
            if target.kind != "folder" || self.chain(pid, None)?.iter().any(|a| a.id == id) {
                return Err(FilesError::InvalidMove);
            }
            json!({
                "kind": "folder",
                "item": { "kind": "readable", "id": target.id, "name": target.name },
                "effectiveRole": role.as_str(),
            })
        } else {
            json!({ "kind": "root" })
        };

        let mut changes = Vec::new();
        for child in &self.items {
            let before = self.chain(child.id, None)?;
            if before.iter().any(|a| a.id == id) {
                let after = self.chain(child.id, Some((id, parent_id)))?;
                changes.push((child, before, after));
            }
        }

        let all_lineages: Vec<&[FileItemRow]> = changes
            .iter()
            .flat_map(|(_, b, a)| [b.as_slice(), a.as_slice()])
            .collect();
        self.require_audience_budget(&all_lineages)?;

        let mut subtree = Vec::with_capacity(changes.len());
        for (child, before, after) in &changes {
            subtree.push(json!({
                "item": self.reference(actor, child, Some(after))?,
                "before": {
                    "availability": if Self::available(before, None) { "available" } else { "unavailable" },
                    "audience": self.audience(before),
                },
                "after": {
                    "availability": if Self::available(after, None) { "available" } else { "unavailable" },
                    "audience": self.audience(after),
                },
            }));
        }

        let fp_payload = serde_json::to_vec(&json!([
            "files-move-v1",
            workspace_id,
            actor.membership_id,
            actor.user_id,
            id,
            parent_id,
            self.items,
            self.grants,
            self.memberships,
            self.teams,
            self.enrollments,
        ]))
        .map_err(|e| FilesError::Internal(e.to_string()))?;
        let fingerprint = format!("files-move-v1:{}", sha256_hex(&fp_payload));

        let body = json!({
            "source": { "kind": "readable", "id": item.id, "name": item.name },
            "destination": destination,
            "subtree": subtree,
            "fingerprint": fingerprint,
        });
        Ok((body, fingerprint))
    }
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct RecentQuery {
    after: Option<String>,
}

async fn recent_files_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<RecentQuery>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let after = query.after.as_deref().map(parse_uuid).transpose()?;
    suggestions_impl(&state, workspace_id, &user.id, "", after, true).await
}

#[derive(Deserialize)]
struct SuggestionsQuery {
    query: Option<String>,
    after: Option<String>,
}

async fn suggest_files_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<SuggestionsQuery>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let q = query.query.as_deref().unwrap_or("");
    if q.len() > 255 {
        return Err(FilesError::InvalidRequest);
    }
    let after = query.after.as_deref().map(parse_uuid).transpose()?;
    suggestions_impl(&state, workspace_id, &user.id, q, after, false).await
}

async fn suggestions_impl(
    state: &AppState,
    workspace_id: Uuid,
    user_id: &str,
    search: &str,
    after: Option<Uuid>,
    recent: bool,
) -> Result<Json<Value>, FilesError> {
    let (runtime, _) = runtime_and_pool(state)?;
    let search_owned = search.to_string();
    let user_id_owned = user_id.to_string();
    let limit: i64 = if recent {
        3
    } else if search.is_empty() {
        5
    } else {
        8
    };

    let (items, next) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                let actor =
                    lock_and_resolve_human(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                        .await?;
                let t_files = qualified(&tx.schema, "tf_files");
                let t_grants = qualified(&tx.schema, "tf_file_grants");
                let t_mt = qualified(&tx.schema, "tf_member_teams");
                let t_teams = qualified(&tx.schema, "tf_teams");
                let t_usage = qualified(&tx.schema, "tf_file_usage");

                let fetch_limit = limit + 1;
                let rows = tx
                    .tx
                    .client()
                    .query(
                        &format!(
                            "WITH RECURSIVE ancestry AS ( \
                                SELECT id AS item_id, id AS ancestor_id, parent_id FROM {t_files} \
                                UNION SELECT a.item_id, p.id, p.parent_id FROM ancestry a JOIN {t_files} p ON p.id = a.parent_id \
                            ), authority AS ( \
                                SELECT a.item_id, max(CASE WHEN p.creator_membership_id = $1 THEN 3 \
                                  WHEN g.role = 'manager' THEN 3 WHEN g.role = 'editor' THEN 2 WHEN g.role = 'viewer' THEN 1 ELSE 0 END) AS level, \
                                  bool_and(p.ready AND p.trashed_at IS NULL AND p.deleting_at IS NULL) AS visible \
                                FROM ancestry a JOIN {t_files} p ON p.id = a.ancestor_id \
                                LEFT JOIN {t_grants} g ON g.item_id = p.id AND \
                                  ((g.subject_kind = 'individual' AND g.subject_id = $1) OR \
                                   (g.subject_kind = 'team' AND EXISTS (SELECT 1 FROM {t_mt} mt \
                                     JOIN {t_teams} t ON t.id = mt.team_id WHERE mt.membership_id = $1 AND mt.team_id = g.subject_id))) \
                                GROUP BY a.item_id \
                            ), candidates AS ( \
                                SELECT f.*, a.level, u.used_at FROM {t_files} f \
                                JOIN authority a ON a.item_id = f.id \
                                LEFT JOIN {t_usage} u ON u.file_id = f.id AND u.membership_id = $1 \
                                WHERE f.kind = 'file' AND a.visible AND a.level >= 1 \
                                  AND CASE WHEN $5 THEN true WHEN $2 = '' THEN u.file_id IS NOT NULL ELSE position(lower($2) in lower(f.name)) > 0 END \
                            ), cursor AS ( \
                                SELECT * FROM candidates WHERE id = $3 \
                            ) \
                            SELECT c.* FROM candidates c \
                            WHERE $3::uuid IS NULL OR CASE WHEN $5 \
                              THEN (COALESCE(c.modified_at, c.created_at), c.id) < (SELECT COALESCE(modified_at, created_at), id FROM cursor) \
                              WHEN $2 = '' \
                              THEN (c.used_at, c.id) < (SELECT used_at, id FROM cursor) \
                              ELSE (lower(c.name) COLLATE \"und-x-icu\", c.id) > (SELECT lower(name) COLLATE \"und-x-icu\", id FROM cursor) END \
                            ORDER BY CASE WHEN $5 THEN COALESCE(c.modified_at, c.created_at) END DESC, \
                              CASE WHEN NOT $5 AND $2 = '' THEN c.used_at END DESC, \
                              CASE WHEN $2 <> '' THEN lower(c.name) COLLATE \"und-x-icu\" END ASC, \
                              CASE WHEN $2 = '' THEN c.id END DESC, CASE WHEN $2 <> '' THEN c.id END ASC \
                            LIMIT $4"
                        ),
                        &[
                            &actor.membership_id,
                            &search_owned,
                            &after,
                            &fetch_limit,
                            &recent,
                        ],
                    )
                    .await?;

                let has_more = rows.len() as i64 > limit;
                let page_rows = &rows[..rows.len().min(limit as usize)];
                let mut items = Vec::with_capacity(page_rows.len());
                for row in page_rows {
                    let item = FileItemRow::from_row(row)?;
                    let level: i32 = row.try_get("level")?;
                    let role = FileRole::from_level(level).unwrap_or(FileRole::Viewer);
                    items.push(item.summary(role));
                }
                let next = if has_more {
                    items.last().map(|i| i.id)
                } else {
                    None
                };
                Ok::<_, FilesError>((items, next))
                })
            },
        )
        .await?;

    Ok(Json(json!({ "items": items, "next": next })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LibraryQueryParams {
    section: String,
    folder: Option<String>,
    query: Option<String>,
    after: Option<String>,
    sort: Option<String>,
    order: Option<String>,
    #[serde(rename = "type")]
    file_type: Option<String>,
    owner: Option<String>,
    modified_from: Option<String>,
    modified_before: Option<String>,
}

fn type_of_sql(alias: &str) -> String {
    let media = format!("lower(COALESCE({alias}.media_type, ''))");
    let ext = format!("lower(COALESCE(substring({alias}.name from '\\.([^.]+)$'), ''))");
    format!(
        "CASE WHEN {alias}.kind = 'folder' THEN 'folder' \
         WHEN {media} = ANY(ARRAY['application/pdf']::text[]) OR {ext} = ANY(ARRAY['pdf']::text[]) THEN 'pdf' \
         WHEN starts_with({media}, 'image/') OR {ext} = ANY(ARRAY['png','jpg','jpeg','gif','webp','avif','svg','bmp','heic','heif','tif','tiff']::text[]) THEN 'image' \
         WHEN {media} = ANY(ARRAY['text/csv','text/tab-separated-values','application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','application/vnd.oasis.opendocument.spreadsheet']::text[]) \
           OR {ext} = ANY(ARRAY['csv','tsv','xls','xlsx','ods']::text[]) THEN 'spreadsheet' \
         WHEN {media} = ANY(ARRAY['application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation','application/vnd.oasis.opendocument.presentation']::text[]) \
           OR {ext} = ANY(ARRAY['ppt','pptx','odp','key']::text[]) THEN 'presentation' \
         WHEN {media} = ANY(ARRAY['application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.oasis.opendocument.text','application/rtf']::text[]) \
           OR starts_with({media}, 'text/') OR {ext} = ANY(ARRAY['doc','docx','odt','rtf','txt','md','markdown','pages']::text[]) THEN 'document' \
         ELSE 'other' END"
    )
}

async fn file_library_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Query(params): Query<LibraryQueryParams>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    if !matches!(params.section.as_str(), "mine" | "shared" | "trash") {
        return Err(FilesError::InvalidRequest);
    }
    let folder = params.folder.as_deref().map(parse_uuid).transpose()?;
    let search = params.query.unwrap_or_default();
    if search.len() > 255 {
        return Err(FilesError::InvalidRequest);
    }
    let after = params.after.as_deref().map(parse_uuid).transpose()?;
    let sort_key = params.sort.as_deref().unwrap_or("name");
    if !matches!(sort_key, "name" | "modified") {
        return Err(FilesError::InvalidRequest);
    }
    let sort_dir = params
        .order
        .as_deref()
        .unwrap_or(if sort_key == "modified" {
            "desc"
        } else {
            "asc"
        });
    if !matches!(sort_dir, "asc" | "desc") {
        return Err(FilesError::InvalidRequest);
    }
    if let Some(ft) = params.file_type.as_deref()
        && !matches!(
            ft,
            "folder" | "document" | "spreadsheet" | "presentation" | "pdf" | "image" | "other"
        )
    {
        return Err(FilesError::InvalidRequest);
    }
    if let Some(owner) = params.owner.as_deref()
        && owner != "me"
        && owner != "others"
        && Uuid::parse_str(owner).is_err()
    {
        return Err(FilesError::InvalidRequest);
    }
    let modified_from = params
        .modified_from
        .as_deref()
        .map(|s| DateTime::parse_from_rfc3339(s).map(|d| d.with_timezone(&Utc)))
        .transpose()
        .map_err(|_| FilesError::InvalidRequest)?;
    let modified_before = params
        .modified_before
        .as_deref()
        .map(|s| DateTime::parse_from_rfc3339(s).map(|d| d.with_timezone(&Utc)))
        .transpose()
        .map_err(|_| FilesError::InvalidRequest)?;

    let (runtime, pool) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();
    let section = params.section;
    let sort_key_owned = sort_key.to_string();
    let sort_dir_owned = sort_dir.to_string();
    let file_type = params.file_type;
    let owner_filter = params.owner;

    let (items, next, breadcrumbs, owner_members) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                let actor =
                    lock_and_resolve_human(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                        .await?;
                let t_files = qualified(&tx.schema, "tf_files");
                let t_grants = qualified(&tx.schema, "tf_file_grants");
                let t_mt = qualified(&tx.schema, "tf_member_teams");
                let t_teams = qualified(&tx.schema, "tf_teams");

                let mut breadcrumbs = Vec::new();
                if let Some(fid) = folder {
                    if section == "trash" {
                        return Err(FilesError::NotFound);
                    }
                    let (opened, role) = check_access(
                        tx,
                        &actor,
                        fid,
                        FileRole::Viewer,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    if opened.kind != "folder" {
                        return Err(FilesError::NotFound);
                    }
                    breadcrumbs.extend(readable_path(tx, &actor, opened.parent_id).await?);
                    breadcrumbs.push(opened.summary(role));
                }

                let (cursor_kind, cursor_name, cursor_modified): (
                    Option<String>,
                    Option<String>,
                    Option<DateTime<Utc>>,
                ) = if let Some(after_id) = after {
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "WITH RECURSIVE ancestors AS ( \
                                    SELECT * FROM {t_files} WHERE id = $1 \
                                    UNION SELECT parent.* FROM {t_files} parent JOIN ancestors child ON parent.id = child.parent_id \
                                ) \
                                SELECT f.kind, f.name, f.modified_at FROM {t_files} f WHERE f.id = $1 AND f.ready AND ( \
                                    EXISTS (SELECT 1 FROM ancestors WHERE creator_membership_id = $2) \
                                    OR EXISTS (SELECT 1 FROM {t_grants} g JOIN ancestors a ON a.id = g.item_id \
                                      WHERE (g.subject_kind = 'individual' AND g.subject_id = $2) \
                                        OR (g.subject_kind = 'team' AND EXISTS (SELECT 1 FROM {t_mt} mt WHERE mt.membership_id = $2 AND mt.team_id = g.subject_id))))"
                            ),
                            &[&after_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(FilesError::InvalidCursor)?;
                    (
                        Some(row.try_get("kind")?),
                        Some(row.try_get("name")?),
                        row.try_get("modified_at")?,
                    )
                } else {
                    (None, None, None)
                };

                let (direction, beyond, unknown) = if sort_dir_owned == "asc" {
                    ("ASC", ">", "infinity")
                } else {
                    ("DESC", "<", "-infinity")
                };
                let sort_expr = |alias: &str| -> String {
                    if sort_key_owned == "name" {
                        format!("{alias}.name COLLATE \"und-x-icu\"")
                    } else {
                        format!("COALESCE({alias}.modified_at, '{unknown}'::timestamptz)")
                    }
                };
                let rank_expr = |alias: &str| format!("(CASE {alias}.kind WHEN 'folder' THEN 0 ELSE 1 END)");
                let order_by = |alias: &str| {
                    format!(
                        "{}, {} {direction}, {alias}.id {direction}",
                        rank_expr(alias),
                        sort_expr(alias)
                    )
                };
                let after_pred = format!(
                    "({rc} > {rk} OR ({rc} = {rk} AND ({sc} {beyond} {sk} OR ({sc} = {sk} AND c.id {beyond} k.id))))",
                    rc = rank_expr("c"),
                    rk = rank_expr("k"),
                    sc = sort_expr("c"),
                    sk = sort_expr("k"),
                );

                let sql = format!(
                    "WITH RECURSIVE path AS ( \
                        SELECT id, parent_id FROM {t_files} WHERE id = $3 \
                        UNION SELECT p.id, p.parent_id FROM {t_files} p JOIN path c ON p.id = c.parent_id \
                    ), granted AS ( \
                        SELECT g.item_id, max(CASE g.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END) AS level FROM {t_grants} g \
                        WHERE (g.subject_kind = 'individual' AND g.subject_id = $1) OR \
                          (g.subject_kind = 'team' AND EXISTS (SELECT 1 FROM {t_mt} mt JOIN {t_teams} t ON t.id = mt.team_id WHERE mt.membership_id = $1 AND mt.team_id = g.subject_id)) \
                        GROUP BY g.item_id \
                    ), walk AS ( \
                        SELECT f.id, f.name, 0 AS up_level, false AS up_owned, true AS up_clear, true AS up_ready, false AS up_trashed, false AS parent_visible, NULL::text AS parent_name, \
                          GREATEST(CASE WHEN f.creator_membership_id = $1 THEN 3 ELSE 0 END, COALESCE(g.level, 0)) AS own_level, f.creator_membership_id = $1 AS own_owned, \
                          f.ready, f.trashed_at IS NOT NULL AS trashed \
                        FROM {t_files} f LEFT JOIN granted g ON g.item_id = f.id \
                        WHERE f.parent_id IS NULL AND ($3::uuid IS NULL OR f.id IN (SELECT id FROM path)) \
                        UNION ALL \
                        SELECT c.id, c.name, GREATEST(w.up_level, w.own_level), w.up_owned OR w.own_owned, w.up_clear AND w.ready AND NOT w.trashed, \
                          w.up_ready AND w.ready, w.up_trashed OR w.trashed, w.up_clear AND w.ready AND (NOT w.trashed OR $2 = 'trash'), w.name, \
                          GREATEST(CASE WHEN c.creator_membership_id = $1 THEN 3 ELSE 0 END, COALESCE(g.level, 0)), c.creator_membership_id = $1, \
                          c.ready, c.trashed_at IS NOT NULL \
                        FROM walk w JOIN {t_files} c ON c.parent_id = w.id LEFT JOIN granted g ON g.item_id = c.id \
                        WHERE CASE \
                          WHEN $3::uuid IS NOT NULL THEN w.id = $3 OR c.id IN (SELECT id FROM path) \
                          WHEN $2 = 'trash' THEN true \
                          ELSE w.up_clear AND w.ready AND NOT w.trashed AND ($4 <> '' OR (NOT (w.up_owned OR w.own_owned) AND ($2 = 'mine' OR GREATEST(w.up_level, w.own_level) = 0))) END \
                    ), authority AS ( \
                        SELECT id AS item_id, GREATEST(up_level, own_level) AS level, up_owned OR own_owned AS owned, \
                          up_clear AND ready AND (NOT trashed OR $2 = 'trash') AS visible, up_ready AND ready AND up_trashed AND NOT up_owned AS buried, \
                          CASE WHEN parent_visible THEN up_level ELSE 0 END AS parent_level, parent_visible AND up_owned AS parent_owned, \
                          CASE WHEN parent_visible AND up_level >= 1 THEN parent_name END AS parent_name \
                        FROM walk \
                    ), candidates AS ( \
                        SELECT f.*, a.level, ($2 = 'trash' AND f.creator_membership_id = $1 AND a.buried) AS stranded, a.parent_name \
                        FROM authority a JOIN {t_files} f ON f.id = a.item_id \
                        WHERE CASE WHEN $2 = 'trash' THEN (a.visible AND a.level >= 3 AND f.trashed_at IS NOT NULL) OR (f.creator_membership_id = $1 AND a.buried) \
                            ELSE a.visible AND a.level >= 1 AND f.trashed_at IS NULL END \
                          AND CASE \
                            WHEN $3::uuid IS NOT NULL THEN f.parent_id = $3 \
                            WHEN $2 = 'trash' THEN true \
                            WHEN $4 <> '' THEN a.owned = ($2 = 'mine') \
                            WHEN $2 = 'mine' THEN f.creator_membership_id = $1 AND NOT a.parent_owned \
                            ELSE f.creator_membership_id <> $1 AND a.parent_level = 0 END \
                          AND position(lower($4) in lower(f.name)) > 0 \
                    ), cursor AS (SELECT $9::text AS kind, $10::text AS name, $11::timestamptz AS modified_at, $12::uuid AS id), \
                    page AS (SELECT c.* FROM candidates c CROSS JOIN cursor k \
                      WHERE ($5::text IS NULL OR {type_sql} = $5) \
                        AND ($6::timestamptz IS NULL OR c.modified_at >= $6) AND ($7::timestamptz IS NULL OR c.modified_at < $7) \
                        AND ($8::text IS NULL OR CASE $8 WHEN 'me' THEN c.creator_membership_id = $1 WHEN 'others' THEN c.creator_membership_id <> $1 ELSE c.creator_membership_id::text = $8 END) \
                        AND (k.id IS NULL OR {after_pred}) \
                      ORDER BY {order_c} LIMIT 101), \
                    choices AS (SELECT array(SELECT DISTINCT creator_membership_id FROM candidates LIMIT 200) AS owners) \
                    SELECT p.*, h.owners FROM choices h LEFT JOIN page p ON true ORDER BY {order_p}",
                    type_sql = type_of_sql("c"),
                    order_c = order_by("c"),
                    order_p = order_by("p"),
                );

                let rows = tx
                    .tx
                    .client()
                    .query(
                        &sql,
                        &[
                            &actor.membership_id,
                            &section,
                            &folder,
                            &search,
                            &file_type,
                            &modified_from,
                            &modified_before,
                            &owner_filter,
                            &cursor_kind,
                            &cursor_name,
                            &cursor_modified,
                            &after,
                        ],
                    )
                    .await?;

                let choices: Vec<Uuid> = rows
                    .first()
                    .and_then(|r| r.try_get::<_, Vec<Uuid>>("owners").ok())
                    .unwrap_or_default();

                let mut valid_rows = Vec::new();
                for row in &rows {
                    let id_opt: Option<Uuid> = row.try_get("id")?;
                    if id_opt.is_some() {
                        valid_rows.push(row);
                    }
                }
                let has_more = valid_rows.len() > 100;
                let page_rows = &valid_rows[..valid_rows.len().min(100)];
                let mut items = Vec::with_capacity(page_rows.len());
                let mut owner_id_set: HashSet<Uuid> = choices.into_iter().collect();
                let mut last_id = None;
                for row in page_rows {
                    let item = FileItemRow::from_row(row)?;
                    let level: i32 = row.try_get("level")?;
                    let stranded: bool = row.try_get("stranded")?;
                    let parent_name: Option<String> = row.try_get("parent_name")?;
                    let role = FileRole::from_level(level).unwrap_or(FileRole::Viewer);
                    owner_id_set.insert(item.creator_membership_id);
                    last_id = Some(item.id);
                    let mut obj = serde_json::to_value(item.summary(role))
                        .map_err(|e| FilesError::Internal(e.to_string()))?;
                    if let Some(map) = obj.as_object_mut() {
                        map.insert("stranded".to_string(), json!(stranded));
                        map.insert(
                            "modifiedAt".to_string(),
                            json!(item.modified_at.map(|d| d.to_rfc3339())),
                        );
                        map.insert("parentName".to_string(), json!(parent_name));
                    }
                    items.push(obj);
                }
                let next = if has_more { last_id } else { None };
                let owner_ids: Vec<Uuid> = owner_id_set.into_iter().collect();
                let owners = active_members(tx, Some(&owner_ids)).await?;
                Ok::<_, FilesError>((items, next, breadcrumbs, owners))
                })
            },
        )
        .await?;

    let owners: Vec<FilePerson> = resolve_people(pool, &owner_members)
        .await?
        .into_iter()
        .map(|p| FilePerson {
            membership_id: p.membership_id,
            name: p.name,
        })
        .collect();

    Ok(Json(json!({
        "items": items,
        "next": next,
        "breadcrumbs": breadcrumbs,
        "owners": owners,
    })))
}

async fn file_usage_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let used_bytes = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let _actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    charged_bytes(tx).await
                })
            },
        )
        .await?;

    Ok(Json(json!({
        "usedBytes": used_bytes,
        "quotaBytes": DEFAULT_QUOTA_BYTES,
        "maxFileBytes": MAXIMUM_FILE_BYTES,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListFilesQuery {
    parent_id: Option<String>,
    query: Option<String>,
    trash: Option<String>,
    after: Option<String>,
}

async fn list_files_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Query(params): Query<ListFilesQuery>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let search = params.query.unwrap_or_default();
    if search.len() > 255 {
        return Err(FilesError::InvalidRequest);
    }
    let trash = match params.trash.as_deref() {
        None | Some("false") => false,
        Some("true") => true,
        Some(_) => return Err(FilesError::InvalidRequest),
    };
    let after = params.after.as_deref().map(parse_uuid).transpose()?;
    let (filter_parent, parent_id) = match params.parent_id.as_deref() {
        None => (false, None),
        Some("null") => (true, None),
        Some(raw) => (true, Some(parse_uuid(raw)?)),
    };

    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let (items, next) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                let actor =
                    lock_and_resolve_human(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                        .await?;
                if let Some(pid) = parent_id {
                    check_access(
                        tx,
                        &actor,
                        pid,
                        FileRole::Viewer,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                }
                let t_files = qualified(&tx.schema, "tf_files");
                let t_grants = qualified(&tx.schema, "tf_file_grants");
                let t_mt = qualified(&tx.schema, "tf_member_teams");
                let t_teams = qualified(&tx.schema, "tf_teams");

                let rows = tx
                    .tx
                    .client()
                    .query(
                        &format!(
                            "WITH RECURSIVE ancestry AS ( \
                                SELECT id AS item_id, id AS ancestor_id, parent_id FROM {t_files} \
                                UNION SELECT a.item_id, p.id, p.parent_id FROM ancestry a JOIN {t_files} p ON p.id = a.parent_id \
                            ), authority AS ( \
                                SELECT a.item_id, max(CASE WHEN p.creator_membership_id = $6 THEN 3 \
                                  WHEN g.role = 'manager' THEN 3 WHEN g.role = 'editor' THEN 2 WHEN g.role = 'viewer' THEN 1 ELSE 0 END) AS level, \
                                  bool_and(p.ready AND (p.trashed_at IS NULL OR ($5 AND p.id = a.item_id))) AS visible \
                                FROM ancestry a JOIN {t_files} p ON p.id = a.ancestor_id \
                                LEFT JOIN {t_grants} g ON g.item_id = p.id AND \
                                  ((g.subject_kind = 'individual' AND g.subject_id = $6) OR \
                                   (g.subject_kind = 'team' AND EXISTS (SELECT 1 FROM {t_mt} mt JOIN {t_teams} t ON t.id = mt.team_id WHERE mt.membership_id = $6 AND mt.team_id = g.subject_id))) \
                                GROUP BY a.item_id \
                            ) SELECT f.*, a.level FROM {t_files} f JOIN authority a ON a.item_id = f.id \
                              WHERE a.visible AND a.level >= CASE WHEN $5 THEN 3 ELSE 1 END \
                                AND ($1::uuid IS NULL OR f.id > $1) AND ($2::boolean = false OR f.parent_id IS NOT DISTINCT FROM $3::uuid) \
                                AND position(lower($4) in lower(f.name)) > 0 AND (f.trashed_at IS NOT NULL) = $5 \
                              ORDER BY f.id LIMIT 101"
                        ),
                        &[
                            &after,
                            &filter_parent,
                            &parent_id,
                            &search,
                            &trash,
                            &actor.membership_id,
                        ],
                    )
                    .await?;

                let has_more = rows.len() > 100;
                let page_rows = &rows[..rows.len().min(100)];
                let mut items = Vec::with_capacity(page_rows.len());
                for row in page_rows {
                    let item = FileItemRow::from_row(row)?;
                    let level: i32 = row.try_get("level")?;
                    let role = FileRole::from_level(level).unwrap_or(FileRole::Viewer);
                    items.push(item.summary(role));
                }
                let next = if has_more {
                    items.last().map(|i| i.id)
                } else {
                    None
                };
                Ok::<_, FilesError>((items, next))
                })
            },
        )
        .await?;

    Ok(Json(json!({ "items": items, "next": next })))
}

#[derive(Deserialize)]
struct SummariesQuery {
    ids: String,
}

async fn read_summaries_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<SummariesQuery>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let raw_parts: Vec<&str> = query.ids.split(',').collect();
    if raw_parts.is_empty() || raw_parts.len() > 100 {
        return Err(FilesError::InvalidRequest);
    }
    let mut seen = HashSet::new();
    let mut ids = Vec::with_capacity(raw_parts.len());
    for part in raw_parts {
        let id = parse_uuid(part)?;
        if seen.insert(id) {
            ids.push(id);
        }
    }

    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let mut items = Vec::new();
                    for id in ids {
                        match check_access(
                            tx,
                            &actor,
                            id,
                            FileRole::Viewer,
                            TrashAccess::None,
                            false,
                            AccessTraversal::Ordinary,
                        )
                        .await
                        {
                            Ok((item, role)) => items.push(item.summary(role)),
                            Err(FilesError::NotFound) => {}
                            Err(e) => return Err(e),
                        }
                    }
                    Ok::<_, FilesError>(items)
                })
            },
        )
        .await?;

    Ok(Json(json!({ "items": items })))
}

async fn read_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
) -> Result<Json<FileSummary>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let summary = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let (item, role) = check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Viewer,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    Ok::<_, FilesError>(item.summary(role))
                })
            },
        )
        .await?;

    Ok(Json(summary))
}

async fn record_recent_use_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                let actor =
                    lock_and_resolve_human(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                        .await?;
                let (item, _) = check_access(
                    tx,
                    &actor,
                    file_id,
                    FileRole::Viewer,
                    TrashAccess::None,
                    false,
                    AccessTraversal::Ordinary,
                )
                .await?;
                if item.kind != "file" {
                    return Err(FilesError::NotFound);
                }
                let t_usage = qualified(&tx.schema, "tf_file_usage");
                tx.tx
                    .client()
                    .execute(
                        &format!(
                            "INSERT INTO {t_usage} (membership_id, file_id, used_at) \
                             VALUES ($1, $2, clock_timestamp()) \
                             ON CONFLICT (membership_id, file_id) DO UPDATE SET used_at = clock_timestamp()"
                        ),
                        &[&actor.membership_id, &item.id],
                    )
                    .await?;
                Ok::<_, FilesError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({ "id": file_id })))
}

async fn read_details_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, pool) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let (summary, owner_member, path, path_restricted, generation) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                let actor =
                    lock_and_resolve_human(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                        .await?;
                let (item, role) = check_access(
                    tx,
                    &actor,
                    file_id,
                    FileRole::Viewer,
                    TrashAccess::None,
                    false,
                    AccessTraversal::Ordinary,
                )
                .await?;
                let path = readable_path(tx, &actor, item.parent_id).await?;
                let owner = active_members(tx, Some(&[item.creator_membership_id]))
                    .await?
                    .into_iter()
                    .next();
                let path_restricted = path
                    .first()
                    .map(|first| first.parent_id)
                    .unwrap_or(item.parent_id)
                    .is_some();

                let mut generation: Option<Value> = None;
                if item.kind == "file" && relation_installed(tx, "tf_image_generations").await? {
                    let t_gen = qualified(&tx.schema, "tf_image_generations");
                    if let Some(row) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT prompt, image_model_id, catalog_revision, origin_kind, origin_id, conversation_id, sources \
                                 FROM {t_gen} WHERE id = $1 AND state = 'saved'"
                            ),
                            &[&file_id],
                        )
                        .await?
                    {
                        let prompt: String = row.try_get("prompt")?;
                        let image_model_id: String = row.try_get("image_model_id")?;
                        let catalog_revision: Option<String> = row.try_get("catalog_revision")?;
                        let origin_kind: String = row.try_get("origin_kind")?;
                        let origin_id: Uuid = row.try_get("origin_id")?;
                        let conversation_id: Option<Uuid> = row.try_get("conversation_id")?;
                        let raw_sources: Value = row.try_get("sources")?;
                        let mut visible_sources = Vec::new();
                        let mut total_sources = 0usize;
                        if let Some(arr) = raw_sources.as_array() {
                            total_sources = arr.len();
                            for entry in arr {
                                if entry.get("kind").and_then(Value::as_str) == Some("file")
                                    && let Some(sid) = entry
                                        .get("id")
                                        .and_then(Value::as_str)
                                        .and_then(|s| Uuid::parse_str(s).ok())
                                    && check_access(
                                        tx,
                                        &actor,
                                        sid,
                                        FileRole::Viewer,
                                        TrashAccess::None,
                                        false,
                                        AccessTraversal::Ordinary,
                                    )
                                    .await
                                    .is_ok()
                                {
                                    visible_sources.push(json!({ "kind": "file", "id": sid }));
                                }
                            }
                        }
                        let hidden_sources = total_sources.saturating_sub(visible_sources.len());
                        let origin = if origin_kind == "turn" {
                            json!({
                                "kind": "turn",
                                "conversationId": conversation_id,
                                "turnId": origin_id,
                            })
                        } else {
                            json!({ "kind": "run", "runId": origin_id })
                        };
                        generation = Some(json!({
                            "prompt": prompt,
                            "imageModelId": image_model_id,
                            "catalogRevision": catalog_revision,
                            "origin": origin,
                            "sources": visible_sources,
                            "hiddenSources": hidden_sources,
                        }));
                    }
                }

                Ok::<_, FilesError>((
                    item.summary(role),
                    owner,
                    path,
                    path_restricted,
                    generation,
                ))
                })
            },
        )
        .await?;

    let owner_name = if let Some(member) = owner_member {
        resolve_people(pool, &[member])
            .await?
            .into_iter()
            .next()
            .map(|p| p.name)
            .unwrap_or_else(|| "Former member".to_string())
    } else {
        "Former member".to_string()
    };

    let mut resp = json!({
        "item": summary,
        "owner": {
            "membershipId": summary.creator_membership_id,
            "name": owner_name,
        },
        "path": path,
        "pathRestricted": path_restricted,
    });
    if let Some(gen_val) = generation
        && let Some(map) = resp.as_object_mut()
    {
        map.insert("generation".to_string(), gen_val);
    }

    Ok(Json(resp))
}

async fn read_directory_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, pool) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let (members, teams) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Manager,
                        TrashAccess::SelfOnly,
                        true,
                        AccessTraversal::Sharing,
                    )
                    .await?;
                    let t_teams = qualified(&tx.schema, "tf_teams");
                    let team_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!("SELECT id, name FROM {t_teams} ORDER BY lower(name), id"),
                            &[],
                        )
                        .await?;
                    let teams: Vec<Value> = team_rows
                        .into_iter()
                        .map(|r| {
                            Ok(json!({
                                "id": r.try_get::<_, Uuid>("id")?,
                                "name": r.try_get::<_, String>("name")?,
                            }))
                        })
                        .collect::<Result<_, FilesError>>()?;
                    let members = active_members(tx, None).await?;
                    Ok::<_, FilesError>((members, teams))
                })
            },
        )
        .await?;

    let people = resolve_people(pool, &members).await?;
    Ok(Json(json!({ "members": people, "teams": teams })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NewFolderBody {
    name: String,
    parent_id: Option<Uuid>,
}

async fn create_folder_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
    Json(body): Json<NewFolderBody>,
) -> Result<Json<FileSummary>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let name = validate_file_name(&body.name)?;
    let parent_id = body.parent_id;
    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let summary = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                let actor = lock_and_resolve_human(
                    tx.tx.client(),
                    &tx.schema,
                    &user_id_owned,
                    LockMode::Write,
                )
                .await?;
                check_destination(tx, &actor, parent_id, AccessTraversal::Ordinary).await?;
                let t_files = qualified(&tx.schema, "tf_files");
                if let Some(row) = tx
                    .tx
                    .client()
                    .query_opt(
                        &format!("SELECT * FROM {t_files} WHERE id = $1"),
                        &[&file_id],
                    )
                    .await?
                {
                    let existing = FileItemRow::from_row(&row)?;
                    if existing.creator_membership_id != actor.membership_id {
                        return Err(FilesError::NotFound);
                    }
                    if existing.kind != "folder"
                        || existing.name != name
                        || existing.parent_id != parent_id
                        || existing.trashed_at.is_some()
                    {
                        return Err(FilesError::Conflict);
                    }
                    return Ok(existing.summary(FileRole::Manager));
                }
                let row = tx
                    .tx
                    .client()
                    .query_one(
                        &format!(
                            "INSERT INTO {t_files} (id, kind, creator_membership_id, parent_id, name, ready) \
                             VALUES ($1, 'folder', $2, $3, $4, true) RETURNING *"
                        ),
                        &[&file_id, &actor.membership_id, &parent_id, &name],
                    )
                    .await?;
                let item = FileItemRow::from_row(&row)?;
                Ok::<_, FilesError>(item.summary(FileRole::Manager))
                })
            },
        )
        .await?;

    Ok(Json(summary))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadQuery {
    name: String,
    media_type: String,
    parent_id: Option<String>,
}

async fn discard_unpublished_object(state: &AppState, workspace_id: Uuid, key: Uuid) {
    let Some(runtime) = &state.workspace_runtime else {
        return;
    };
    let Some(store) = &state.object_store else {
        return;
    };
    let referenced = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let t_files = qualified(&tx.schema, "tf_files");
                    let in_files = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT 1 FROM {t_files} WHERE object_key = $1 LIMIT 1"),
                            &[&key],
                        )
                        .await?
                        .is_some();
                    if in_files {
                        return Ok::<_, FilesError>(true);
                    }
                    if relation_installed(tx, "tf_file_versions").await? {
                        let t_versions = qualified(&tx.schema, "tf_file_versions");
                        let in_versions = tx
                            .tx
                            .client()
                            .query_opt(
                                &format!(
                                    "SELECT 1 FROM {t_versions} WHERE object_key = $1 LIMIT 1"
                                ),
                                &[&key],
                            )
                            .await?
                            .is_some();
                        return Ok(in_versions);
                    }
                    Ok(false)
                })
            },
        )
        .await
        .unwrap_or(true);
    if !referenced {
        let object_key = format!("{workspace_id}/files/{key}");
        if let Err(err) = store.remove(&object_key).await {
            tracing::warn!(
                event = "files.discard_failed",
                %workspace_id,
                object_key = %object_key,
                error = %err,
                "Files could not remove an unpublished object"
            );
        }
    }
}

async fn upload_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
    Query(query): Query<UploadQuery>,
    body: Bytes,
) -> Result<Json<FileSummary>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let _permit = state
        .file_transfers
        .clone()
        .try_acquire_owned()
        .map_err(|_| FilesError::Busy)?;

    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let name = validate_file_name(&query.name)?;
    let media_type = validate_media_type(&query.media_type)?;
    let parent_id = match query.parent_id.as_deref() {
        None | Some("null") => None,
        Some(raw) => Some(parse_uuid(raw)?),
    };
    if body.is_empty() || body.len() > MAXIMUM_FILE_BYTES {
        return Err(FilesError::Size);
    }

    let (runtime, _) = runtime_and_pool(&state)?;
    let store = require_object_store(&state)?;
    let hash = sha256_hex(&body);
    let size = body.len() as i64;

    // Pre-check replay or quota before writing to S3
    let user_id_check = user.id.clone();
    let name_check = name.clone();
    let media_check = media_type.clone();
    let hash_check = hash.clone();
    let pre = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_check,
                        LockMode::Read,
                    )
                    .await?;
                    check_destination(tx, &actor, parent_id, AccessTraversal::Ordinary).await?;
                    let t_files = qualified(&tx.schema, "tf_files");
                    if let Some(row) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT * FROM {t_files} WHERE id = $1"),
                            &[&file_id],
                        )
                        .await?
                    {
                        let existing = FileItemRow::from_row(&row)?;
                        if existing.creator_membership_id != actor.membership_id {
                            return Err(FilesError::NotFound);
                        }
                        let same = existing.kind == "file"
                            && existing.ready
                            && existing.trashed_at.is_none()
                            && existing.name == name_check
                            && existing.parent_id == parent_id
                            && existing.sha256.as_deref() == Some(hash_check.as_str())
                            && existing.media_type.as_deref() == Some(media_check.as_str());
                        if !same {
                            return Err(FilesError::Conflict);
                        }
                        let (item, role) = check_access(
                            tx,
                            &actor,
                            file_id,
                            FileRole::Viewer,
                            TrashAccess::None,
                            false,
                            AccessTraversal::Ordinary,
                        )
                        .await?;
                        return Ok::<_, FilesError>(Either::Left(item.summary(role)));
                    }
                    let used = charged_bytes(tx).await?;
                    Ok(Either::Right(used))
                })
            },
        )
        .await?;

    let used = match pre {
        Either::Left(summary) => return Ok(Json(summary)),
        Either::Right(used) => used,
    };
    if used + size > DEFAULT_QUOTA_BYTES {
        return Err(FilesError::Quota);
    }

    let key = Uuid::new_v4();
    let object_key = format!("{workspace_id}/files/{key}");

    let write_res: Result<(Option<Uuid>, FileSummary), FilesError> = async {
        store
            .put_if_absent(&object_key, body)
            .await
            .map_err(|_| FilesError::Unavailable)?;
        let stored = store
            .read(&object_key, size as usize)
            .await
            .map_err(|_| FilesError::Integrity)?;
        if stored.len() as i64 != size || sha256_hex(&stored) != hash {
            return Err(FilesError::Integrity);
        }

        let user_id_pub = user.id.clone();
        runtime
            .transaction_try(
            &workspace_id.to_string(),
                COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
                |tx| {
                    Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_pub,
                        LockMode::Write,
                    )
                    .await?;
                    lock_storage(tx).await?;
                    check_destination(tx, &actor, parent_id, AccessTraversal::Ordinary).await?;
                    let t_files = qualified(&tx.schema, "tf_files");
                    if let Some(row) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT * FROM {t_files} WHERE id = $1"),
                            &[&file_id],
                        )
                        .await?
                    {
                        let existing = FileItemRow::from_row(&row)?;
                        if existing.creator_membership_id != actor.membership_id {
                            return Err(FilesError::NotFound);
                        }
                        let same = existing.kind == "file"
                            && existing.ready
                            && existing.trashed_at.is_none()
                            && existing.name == name
                            && existing.parent_id == parent_id
                            && existing.sha256.as_deref() == Some(hash.as_str())
                            && existing.media_type.as_deref() == Some(media_type.as_str());
                        if !same {
                            return Err(FilesError::Conflict);
                        }
                        let (item, role) = check_access(
                            tx,
                            &actor,
                            file_id,
                            FileRole::Viewer,
                            TrashAccess::None,
                            false,
                            AccessTraversal::Ordinary,
                        )
                        .await?;
                        return Ok::<_, FilesError>((existing.object_key, item.summary(role)));
                    }

                    let size_i32 = size as i32;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_files} \
                                 (id, kind, creator_membership_id, parent_id, name, object_key, media_type, size, sha256, ready) \
                                 VALUES ($1, 'file', $2, $3, $4, $5, $6, $7, $8, true)"
                            ),
                            &[
                                &file_id,
                                &actor.membership_id,
                                &parent_id,
                                &name,
                                &key,
                                &media_type,
                                &size_i32,
                                &hash,
                            ],
                        )
                        .await?;

                    if charged_bytes(tx).await? > DEFAULT_QUOTA_BYTES {
                        return Err(FilesError::Quota);
                    }
                    let (item, role) = check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Viewer,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    record_recommendation_change(
                        tx,
                        "file",
                        file_id,
                        &[actor.membership_id],
                        false,
                    )
                    .await?;
                    Ok((Some(key), item.summary(role)))
                    })
                },
            )
            .await
    }
    .await;

    match write_res {
        Ok((stored_key, summary)) => {
            if stored_key != Some(key) {
                discard_unpublished_object(&state, workspace_id, key).await;
            }
            Ok(Json(summary))
        }
        Err(err) => {
            discard_unpublished_object(&state, workspace_id, key).await;
            Err(err)
        }
    }
}

enum Either<L, R> {
    Left(L),
    Right(R),
}

fn binary_download_response(name: &str, bytes: Bytes) -> Result<Response, FilesError> {
    let encoded = utf8_percent_encode(name, FILENAME_ENCODE_SET).to_string();
    let disposition = format!("attachment; filename=\"file\"; filename*=UTF-8''{encoded}");
    let mut resp = Response::new(axum::body::Body::from(bytes));
    let headers = resp.headers_mut();
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        CONTENT_DISPOSITION,
        HeaderValue::from_str(&disposition).map_err(|e| FilesError::Internal(e.to_string()))?,
    );
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    Ok(resp)
}

async fn download_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
) -> Result<Response, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let _permit = state
        .file_transfers
        .clone()
        .try_acquire_owned()
        .map_err(|_| FilesError::Busy)?;

    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, _) = runtime_and_pool(&state)?;
    let store = require_object_store(&state)?;

    let user_id_1 = user.id.clone();
    let item = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_1,
                        LockMode::Read,
                    )
                    .await?;
                    let (item, _) = check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Viewer,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    Ok::<_, FilesError>(item)
                })
            },
        )
        .await?;

    let (Some(path), Some(size), Some(expected_sha)) = (
        item.object_path(workspace_id),
        item.size,
        item.sha256.as_deref(),
    ) else {
        return Err(FilesError::NotFound);
    };
    if item.kind != "file" || size < 0 {
        return Err(FilesError::NotFound);
    }

    let bytes = store
        .read(&path, size as usize)
        .await
        .map_err(|_| FilesError::Integrity)?;
    if bytes.len() as i64 != size || sha256_hex(&bytes) != expected_sha {
        return Err(FilesError::Integrity);
    }

    // Re-authorize after read to ensure access was not revoked mid-transfer
    let user_id_2 = user.id.clone();
    let current = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_2,
                        LockMode::Read,
                    )
                    .await?;
                    let (item, _) = check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Viewer,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    Ok::<_, FilesError>(item)
                })
            },
        )
        .await?;

    binary_download_response(&current.name, bytes)
}

async fn list_versions_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, pool) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let range = CommonCompatibility {
        minimum: FILE_VERSION_MIN_COMPAT,
        maximum: COMMON_COMPATIBILITY.maximum,
    };

    let (role, rows, creators) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            range,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let (item, role) = check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Viewer,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    if item.kind != "file" {
                        return Err(FilesError::NotFound);
                    }
                    let rows = version_rows(tx, file_id, None).await?;
                    let creator_ids: Vec<Uuid> = rows
                        .iter()
                        .map(|r| r.created_by_membership_id)
                        .collect::<HashSet<_>>()
                        .into_iter()
                        .collect();
                    let creators = active_members(tx, Some(&creator_ids)).await?;
                    Ok::<_, FilesError>((role, rows, creators))
                })
            },
        )
        .await?;

    let names: HashMap<Uuid, String> = resolve_people(pool, &creators)
        .await?
        .into_iter()
        .map(|p| (p.membership_id, p.name))
        .collect();
    let current = rows.first().map(|r| r.version).unwrap_or(0);
    let versions: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            let name = names
                .get(&r.created_by_membership_id)
                .cloned()
                .unwrap_or_else(|| "Former member".to_string());
            json!({
                "version": r.version,
                "size": r.size,
                "mediaType": r.media_type,
                "sha256": r.sha256,
                "source": r.source,
                "createdAt": r.created_at.to_rfc3339(),
                "createdBy": {
                    "membershipId": r.created_by_membership_id,
                    "name": name,
                },
                "current": r.version == current,
            })
        })
        .collect();

    Ok(Json(json!({ "role": role.as_str(), "versions": versions })))
}

async fn download_version_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw, version)): Path<(String, String, i32)>,
) -> Result<Response, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let _permit = state
        .file_transfers
        .clone()
        .try_acquire_owned()
        .map_err(|_| FilesError::Busy)?;

    if version < 1 {
        return Err(FilesError::InvalidRequest);
    }
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, _) = runtime_and_pool(&state)?;
    let store = require_object_store(&state)?;
    let range = CommonCompatibility {
        minimum: FILE_VERSION_MIN_COMPAT,
        maximum: COMMON_COMPATIBILITY.maximum,
    };

    let user_id_1 = user.id.clone();
    let vrow = runtime
        .transaction_try(
            &workspace_id.to_string(),
            range,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_1,
                        LockMode::Read,
                    )
                    .await?;
                    let (item, _) = check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Viewer,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    if item.kind != "file" {
                        return Err(FilesError::NotFound);
                    }
                    version_rows(tx, file_id, Some(version))
                        .await?
                        .into_iter()
                        .next()
                        .ok_or(FilesError::NotFound)
                })
            },
        )
        .await?;

    let bytes = store
        .read(&vrow.object_path(workspace_id), vrow.size as usize)
        .await
        .map_err(|_| FilesError::Integrity)?;
    if bytes.len() as i64 != vrow.size || sha256_hex(&bytes) != vrow.sha256 {
        return Err(FilesError::Integrity);
    }

    let user_id_2 = user.id.clone();
    let current = runtime
        .transaction_try(
            &workspace_id.to_string(),
            range,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_2,
                        LockMode::Read,
                    )
                    .await?;
                    let (item, _) = check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Viewer,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    Ok::<_, FilesError>(item)
                })
            },
        )
        .await?;

    binary_download_response(&current.name, bytes)
}

async fn restore_version_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw, version)): Path<(String, String, i32)>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let _permit = state
        .file_transfers
        .clone()
        .try_acquire_owned()
        .map_err(|_| FilesError::Busy)?;

    if version < 1 {
        return Err(FilesError::InvalidRequest);
    }
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, _) = runtime_and_pool(&state)?;
    let store = require_object_store(&state)?;
    let range = CommonCompatibility {
        minimum: FILE_VERSION_MIN_COMPAT,
        maximum: COMMON_COMPATIBILITY.maximum,
    };

    let user_id_1 = user.id.clone();
    let (vrow, current_latest, used_before) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            range,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_1,
                        LockMode::Read,
                    )
                    .await?;
                    let (item, _) = check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Manager,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    if item.kind != "file" {
                        return Err(FilesError::NotFound);
                    }
                    let all = version_rows(tx, file_id, None).await?;
                    let latest = all.first().cloned().ok_or(FilesError::NotFound)?;
                    let target = all
                        .into_iter()
                        .find(|r| r.version == version)
                        .ok_or(FilesError::NotFound)?;
                    if item.media_type.as_deref() != Some(target.media_type.as_str()) {
                        return Err(FilesError::MediaType);
                    }
                    let used = charged_bytes(tx).await?;
                    Ok::<_, FilesError>((target, latest, used))
                })
            },
        )
        .await?;

    if current_latest.sha256 == vrow.sha256 {
        return Ok(Json(json!({
            "version": current_latest.version,
            "size": current_latest.size,
            "mediaType": current_latest.media_type,
            "sha256": current_latest.sha256,
            "source": current_latest.source,
            "createdAt": current_latest.created_at.to_rfc3339(),
            "current": true,
        })));
    }

    if used_before + vrow.size > DEFAULT_QUOTA_BYTES {
        return Err(FilesError::Quota);
    }

    let content = store
        .read(&vrow.object_path(workspace_id), vrow.size as usize)
        .await
        .map_err(|_| FilesError::Integrity)?;
    if content.len() as i64 != vrow.size || sha256_hex(&content) != vrow.sha256 {
        return Err(FilesError::Integrity);
    }

    let key = Uuid::new_v4();
    let object_key = format!("{workspace_id}/files/{key}");

    let added_res: Result<(Option<Uuid>, FileVersionRow), FilesError> = async {
        store
            .put_if_absent(&object_key, content)
            .await
            .map_err(|_| FilesError::Unavailable)?;
        let stored = store
            .read(&object_key, vrow.size as usize)
            .await
            .map_err(|_| FilesError::Integrity)?;
        if stored.len() as i64 != vrow.size || sha256_hex(&stored) != vrow.sha256 {
            return Err(FilesError::Integrity);
        }

        let user_id_2 = user.id.clone();
        let media_type = vrow.media_type.clone();
        let sha256 = vrow.sha256.clone();
        let size = vrow.size;

        runtime
            .transaction_try(
            &workspace_id.to_string(), range,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                let actor = lock_and_resolve_human(
                    tx.tx.client(),
                    &tx.schema,
                    &user_id_2,
                    LockMode::Write,
                )
                .await?;
                lock_storage(tx).await?;
                let (item, _) = check_access(
                    tx,
                    &actor,
                    file_id,
                    FileRole::Manager,
                    TrashAccess::None,
                    false,
                    AccessTraversal::Ordinary,
                )
                .await?;
                if item.kind != "file" {
                    return Err(FilesError::NotFound);
                }
                if item.media_type.as_deref() != Some(media_type.as_str()) {
                    return Err(FilesError::MediaType);
                }
                let latest = version_rows(tx, file_id, None)
                    .await?
                    .into_iter()
                    .next()
                    .ok_or(FilesError::NotFound)?;
                if latest.sha256 == sha256 {
                    return Ok::<_, FilesError>((None, latest));
                }
                let t_versions = qualified(&tx.schema, "tf_file_versions");
                let next_ver = latest.version + 1;
                let size_i32 = size as i32;
                let row = tx
                    .tx
                    .client()
                    .query_one(
                        &format!(
                            "INSERT INTO {t_versions} \
                             (file_id, version, object_key, object_owner, size, media_type, sha256, created_by_membership_id, source) \
                             VALUES ($1, $2, $3, 'files', $4, $5, $6, $7, 'restore') RETURNING *"
                        ),
                        &[
                            &file_id,
                            &next_ver,
                            &key,
                            &size_i32,
                            &media_type,
                            &sha256,
                            &actor.membership_id,
                        ],
                    )
                    .await?;
                if charged_bytes(tx).await? > DEFAULT_QUOTA_BYTES {
                    return Err(FilesError::Quota);
                }
                Ok((Some(key), FileVersionRow::from_row(&row)?))
                })
            })
            .await
    }
    .await;

    match added_res {
        Ok((stored_key, row)) => {
            if stored_key != Some(key) {
                discard_unpublished_object(&state, workspace_id, key).await;
            }
            Ok(Json(json!({
                "version": row.version,
                "size": row.size,
                "mediaType": row.media_type,
                "sha256": row.sha256,
                "source": row.source,
                "createdAt": row.created_at.to_rfc3339(),
                "current": true,
            })))
        }
        Err(err) => {
            discard_unpublished_object(&state, workspace_id, key).await;
            Err(err)
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenameBody {
    name: String,
}

async fn rename_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
    Json(body): Json<RenameBody>,
) -> Result<Json<FileSummary>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let name = validate_file_name(&body.name)?;
    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let summary = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Manager,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    let t_files = qualified(&tx.schema, "tf_files");
                    tx.tx
                        .client()
                        .execute(
                            &format!("UPDATE {t_files} SET name = $2 WHERE id = $1"),
                            &[&file_id, &name],
                        )
                        .await?;
                    let (item, role) = check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Viewer,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    Ok::<_, FilesError>(item.summary(role))
                })
            },
        )
        .await?;

    Ok(Json(summary))
}

async fn read_sharing_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let snapshot = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Manager,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Sharing,
                    )
                    .await?;
                    let graph = load_sharing_graph(tx, file_id, None, false).await?;
                    graph.sharing_snapshot(&actor, file_id)
                })
            },
        )
        .await?;

    Ok(Json(snapshot))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ShareBody {
    subject: FileSubject,
    role: Option<FileRole>,
}

async fn write_sharing_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
    Json(body): Json<ShareBody>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Manager,
                        TrashAccess::None,
                        false,
                        AccessTraversal::Ordinary,
                    )
                    .await?;
                    let t_grants = qualified(&tx.schema, "tf_file_grants");
                    if let Some(role) = body.role {
                        let exists = match body.subject.kind {
                            SubjectKind::Individual => {
                                let t_mem = qualified(&tx.schema, "tf_memberships");
                                tx.tx
                                .client()
                                .query_opt(
                                    &format!(
                                        "SELECT 1 FROM {t_mem} WHERE id = $1 AND removed_at IS NULL"
                                    ),
                                    &[&body.subject.id],
                                )
                                .await?
                                .is_some()
                            }
                            SubjectKind::Team => {
                                let t_teams = qualified(&tx.schema, "tf_teams");
                                tx.tx
                                    .client()
                                    .query_opt(
                                        &format!("SELECT 1 FROM {t_teams} WHERE id = $1"),
                                        &[&body.subject.id],
                                    )
                                    .await?
                                    .is_some()
                            }
                        };
                        if !exists {
                            return Err(FilesError::NotFound);
                        }
                        let origin_clause = if relation_installed(tx, "tf_file_versions").await? {
                            ", origin = NULL"
                        } else {
                            ""
                        };
                        tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_grants} (item_id, subject_kind, subject_id, role) \
                                 VALUES ($1, $2, $3, $4) \
                                 ON CONFLICT (item_id, subject_kind, subject_id) \
                                 DO UPDATE SET role = EXCLUDED.role{origin_clause}"
                            ),
                            &[
                                &file_id,
                                &body.subject.kind.as_str(),
                                &body.subject.id,
                                &role.as_str(),
                            ],
                        )
                        .await?;
                    } else {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "DELETE FROM {t_grants} \
                                 WHERE item_id = $1 AND subject_kind = $2 AND subject_id = $3"
                                ),
                                &[&file_id, &body.subject.kind.as_str(), &body.subject.id],
                            )
                            .await?;
                    }
                    Ok::<_, FilesError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({ "id": file_id })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DestinationBody {
    parent_id: Option<Uuid>,
}

async fn preview_move_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
    Json(body): Json<DestinationBody>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let parent_id = body.parent_id;
    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let preview = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Manager,
                        TrashAccess::SelfOnly,
                        true,
                        AccessTraversal::Sharing,
                    )
                    .await?;
                    check_destination(tx, &actor, parent_id, AccessTraversal::Sharing).await?;
                    let graph = load_sharing_graph(tx, file_id, parent_id, true).await?;
                    let (val, _) = graph.move_preview(&actor, workspace_id, file_id, parent_id)?;
                    Ok::<_, FilesError>(val)
                })
            },
        )
        .await?;

    Ok(Json(preview))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveBody {
    parent_id: Option<Uuid>,
    fingerprint: String,
}

async fn move_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
    Json(body): Json<MoveBody>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    validate_move_fingerprint(&body.fingerprint)?;
    let parent_id = body.parent_id;
    let expected_fp = body.fingerprint;
    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve_human(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    check_access(
                        tx,
                        &actor,
                        file_id,
                        FileRole::Manager,
                        TrashAccess::SelfOnly,
                        true,
                        AccessTraversal::Sharing,
                    )
                    .await?;
                    check_destination(tx, &actor, parent_id, AccessTraversal::Sharing).await?;
                    let graph = load_sharing_graph(tx, file_id, parent_id, true).await?;
                    let (_, fp) = graph.move_preview(&actor, workspace_id, file_id, parent_id)?;
                    if fp != expected_fp {
                        return Err(FilesError::Conflict);
                    }
                    let t_files = qualified(&tx.schema, "tf_files");
                    tx.tx
                    .client()
                    .execute(
                        &format!(
                            "UPDATE {t_files} SET parent_id = $2, trashed_at = NULL WHERE id = $1"
                        ),
                        &[&file_id, &parent_id],
                    )
                    .await?;
                    Ok::<_, FilesError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({ "id": file_id, "parentId": parent_id })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TrashBody {
    trashed: bool,
}

async fn trash_file_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
    Json(body): Json<TrashBody>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let trashed = body.trashed;
    let (runtime, _) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                let actor = lock_and_resolve_human(
                    tx.tx.client(),
                    &tx.schema,
                    &user_id_owned,
                    LockMode::Write,
                )
                .await?;
                let (item, _) = check_access(
                    tx,
                    &actor,
                    file_id,
                    FileRole::Manager,
                    TrashAccess::SelfOnly,
                    false,
                    AccessTraversal::Ordinary,
                )
                .await?;
                if !trashed && item.trashed_at.is_some()
                    && let Err(err) =
                        check_destination(tx, &actor, item.parent_id, AccessTraversal::Ordinary)
                            .await
                    {
                        return match err {
                            FilesError::NotFound => Err(FilesError::RestoreDestination),
                            other => Err(other),
                        };
                    }
                let t_files = qualified(&tx.schema, "tf_files");
                tx.tx
                    .client()
                    .execute(
                        &format!(
                            "UPDATE {t_files} SET trashed_at = CASE WHEN $2 THEN COALESCE(trashed_at, clock_timestamp()) ELSE NULL END WHERE id = $1"
                        ),
                        &[&file_id, &trashed],
                    )
                    .await?;
                Ok::<_, FilesError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({ "id": file_id, "trashed": trashed })))
}

struct DeletableInfo {
    item: FileSummary,
    files: i64,
    bytes: i64,
    blockers: Vec<FileItemRow>,
    blocker_count: i64,
}

async fn check_deletable(
    tx: &WorkspaceTx<'_>,
    actor: &HumanActor,
    file_id: Uuid,
) -> Result<DeletableInfo, FilesError> {
    let (item, role) = check_access(
        tx,
        actor,
        file_id,
        FileRole::Manager,
        TrashAccess::SelfOnly,
        false,
        AccessTraversal::Ordinary,
    )
    .await?;
    if item.trashed_at.is_none() {
        return Err(FilesError::NotTrashed);
    }
    if item.creator_membership_id != actor.membership_id {
        return Err(FilesError::NotOwner);
    }
    let t_files = qualified(&tx.schema, "tf_files");
    let versions_term = if relation_installed(tx, "tf_file_versions").await? {
        let t_versions = qualified(&tx.schema, "tf_file_versions");
        format!(
            " + (SELECT COALESCE(sum(v.size), 0)::bigint FROM {t_versions} v JOIN subtree s ON s.id = v.file_id \
             WHERE v.object_key IS DISTINCT FROM s.object_key)"
        )
    } else {
        String::new()
    };

    let totals = tx
        .tx
        .client()
        .query_one(
            &format!(
                "WITH RECURSIVE subtree AS ( \
                    SELECT * FROM {t_files} WHERE id = $1 \
                    UNION SELECT f.* FROM {t_files} f JOIN subtree s ON f.parent_id = s.id \
                ) SELECT count(*) FILTER (WHERE kind = 'file')::bigint AS files, \
                         (COALESCE(sum(size), 0)::bigint{versions_term}) AS bytes, \
                         count(*) FILTER (WHERE creator_membership_id <> $2)::bigint AS blockers \
                  FROM subtree"
            ),
            &[&file_id, &actor.membership_id],
        )
        .await?;

    let files_count: i64 = totals.try_get("files")?;
    let bytes: i64 = totals.try_get("bytes")?;
    let blocker_count: i64 = totals.try_get("blockers")?;

    let blockers = if blocker_count == 0 {
        Vec::new()
    } else {
        let rows = tx
            .tx
            .client()
            .query(
                &format!(
                    "WITH RECURSIVE subtree AS ( \
                        SELECT * FROM {t_files} WHERE id = $1 \
                        UNION SELECT f.* FROM {t_files} f JOIN subtree s ON f.parent_id = s.id \
                    ) SELECT * FROM subtree WHERE creator_membership_id <> $2 \
                      ORDER BY CASE kind WHEN 'folder' THEN 0 ELSE 1 END, lower(name) COLLATE \"C\", id LIMIT 20"
                ),
                &[&file_id, &actor.membership_id],
            )
            .await?;
        rows.iter()
            .map(FileItemRow::from_row)
            .collect::<Result<Vec<_>, _>>()?
    };

    Ok(DeletableInfo {
        item: item.summary(role),
        files: files_count,
        bytes,
        blockers,
        blocker_count,
    })
}

async fn retire_file_knowledge(tx: &WorkspaceTx<'_>, file_id: Uuid) -> Result<(), FilesError> {
    if !relation_installed(tx, "tf_knowledge_documents").await? {
        return Ok(());
    }
    let t_files = qualified(&tx.schema, "tf_files");
    let t_docs = qualified(&tx.schema, "tf_knowledge_documents");
    let t_sources = qualified(&tx.schema, "tf_knowledge_sources");
    let t_revs = qualified(&tx.schema, "tf_knowledge_revisions");
    let t_jobs = qualified(&tx.schema, "tf_knowledge_jobs");

    let rows = tx
        .tx
        .client()
        .query(
            &format!(
                "WITH RECURSIVE subtree AS ( \
                    SELECT * FROM {t_files} WHERE id = $1 \
                    UNION SELECT f.* FROM {t_files} f JOIN subtree s ON f.parent_id = s.id \
                ) SELECT d.id, s.owner_membership_id FROM {t_docs} d \
                  JOIN {t_sources} s ON s.id = d.source_id AND s.provider = 'file' \
                  JOIN {t_revs} r ON r.id = d.observed_revision_id \
                  JOIN subtree f ON r.original->>'kind' = 'file' AND r.original->>'fileId' = f.id::text \
                  WHERE d.tombstoned_at IS NULL"
            ),
            &[&file_id],
        )
        .await?;
    if rows.is_empty() {
        return Ok(());
    }
    let mut ids = Vec::with_capacity(rows.len());
    let mut entries = Vec::with_capacity(rows.len());
    for row in rows {
        let doc_id: Uuid = row.try_get("id")?;
        let owner_id: Uuid = row.try_get("owner_membership_id")?;
        ids.push(doc_id);
        entries.push((doc_id, owner_id));
    }

    tx.tx
        .client()
        .execute(
            &format!(
                "UPDATE {t_docs} SET tombstoned_at = clock_timestamp(), \
                 retain_until = clock_timestamp() + interval '30 days', lexical_publication_id = NULL \
                 WHERE id = ANY($1::uuid[])"
            ),
            &[&ids],
        )
        .await?;
    tx.tx
        .client()
        .execute(
            &format!(
                "UPDATE {t_jobs} j SET generation = generation + 1, lease_token = NULL, lease_until = NULL, \
                 dispatched_at = NULL, dispatch_after = clock_timestamp() \
                 FROM {t_revs} r WHERE r.id = j.revision_id AND r.document_id = ANY($1::uuid[])"
            ),
            &[&ids],
        )
        .await?;
    for (doc_id, owner_id) in entries {
        record_recommendation_change(tx, "knowledge", doc_id, &[owner_id], true).await?;
    }
    Ok(())
}

async fn preview_deletion_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, pool) = runtime_and_pool(&state)?;
    let user_id_owned = user.id.clone();

    let (info, owners, knowledge_entries) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                let actor =
                    lock_and_resolve_human(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                        .await?;
                let info = check_deletable(tx, &actor, file_id).await?;
                let blocker_owner_ids: Vec<Uuid> = info
                    .blockers
                    .iter()
                    .map(|b| b.creator_membership_id)
                    .collect::<HashSet<_>>()
                    .into_iter()
                    .collect();
                let owners = active_members(tx, Some(&blocker_owner_ids)).await?;

                let mut knowledge_entries = 0i64;
                if relation_installed(tx, "tf_knowledge_documents").await? {
                    let t_files = qualified(&tx.schema, "tf_files");
                    let t_docs = qualified(&tx.schema, "tf_knowledge_documents");
                    let t_sources = qualified(&tx.schema, "tf_knowledge_sources");
                    let t_revs = qualified(&tx.schema, "tf_knowledge_revisions");
                    let t_local = qualified(&tx.schema, "tf_knowledge_local_revisions");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "WITH RECURSIVE subtree AS ( \
                                    SELECT * FROM {t_files} WHERE id = $1 \
                                    UNION SELECT f.* FROM {t_files} f JOIN subtree s ON f.parent_id = s.id \
                                ) SELECT r.original FROM {t_docs} d \
                                  JOIN {t_sources} s ON s.id = d.source_id AND s.provider = 'file' \
                                  JOIN {t_revs} r ON r.id = d.observed_revision_id \
                                  JOIN subtree f ON r.original->>'kind' = 'file' AND r.original->>'fileId' = f.id::text \
                                  WHERE d.tombstoned_at IS NULL AND s.owner_membership_id = $2 \
                                    AND s.state IN ('active', 'paused') \
                                    AND EXISTS (SELECT 1 FROM {t_local} l WHERE l.revision_id = r.id \
                                      AND l.owner_membership_id = $2 AND l.owner_user_id = $3)"
                            ),
                            &[&file_id, &actor.membership_id, &actor.user_id],
                        )
                        .await?;
                    for row in rows {
                        let orig: Value = row.try_get("original")?;
                        if let (Some(fid), Some(sha), Some(bytes)) = (
                            orig.get("fileId")
                                .and_then(Value::as_str)
                                .and_then(|s| Uuid::parse_str(s).ok()),
                            orig.get("sha256").and_then(Value::as_str),
                            orig.get("bytes").and_then(Value::as_i64),
                        ) && let Ok((f, _)) = check_access(
                            tx,
                            &actor,
                            fid,
                            FileRole::Viewer,
                            TrashAccess::Lineage,
                            false,
                            AccessTraversal::Ordinary,
                        )
                        .await
                            && f.kind == "file"
                            && f.sha256.as_deref() == Some(sha)
                            && f.size == Some(bytes)
                        {
                            knowledge_entries += 1;
                        }
                    }
                }

                Ok::<_, FilesError>((info, owners, knowledge_entries))
                })
            },
        )
        .await?;

    let names: HashMap<Uuid, String> = resolve_people(pool, &owners)
        .await?
        .into_iter()
        .map(|p| (p.membership_id, p.name))
        .collect();
    let blockers: Vec<Value> = info
        .blockers
        .into_iter()
        .map(|b| {
            let name = names
                .get(&b.creator_membership_id)
                .cloned()
                .unwrap_or_else(|| "Former member".to_string());
            json!({
                "id": b.id,
                "name": b.name,
                "kind": b.kind,
                "owner": {
                    "membershipId": b.creator_membership_id,
                    "name": name,
                },
            })
        })
        .collect();

    Ok(Json(json!({
        "item": info.item,
        "files": info.files,
        "knowledgeEntries": knowledge_entries,
        "bytes": info.bytes,
        "blockerCount": info.blocker_count,
        "blockers": blockers,
    })))
}

async fn purge_subtree(state: &AppState, workspace_id: Uuid, file_id: Uuid) -> &'static str {
    let Some(runtime) = &state.workspace_runtime else {
        return "failed";
    };
    let Some(store) = &state.object_store else {
        return "failed";
    };

    let attempt: Result<(), FilesError> = async {
        let doomed = runtime
            .transaction_try(
            &workspace_id.to_string(),
                COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
                |tx| {
                    Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None)
                        .await?;
                    retire_file_knowledge(tx, file_id).await?;
                    lock_storage(tx).await?;
                    let t_files = qualified(&tx.schema, "tf_files");
                    let versions_union = if relation_installed(tx, "tf_file_versions").await? {
                        let t_versions = qualified(&tx.schema, "tf_file_versions");
                        format!(
                            " UNION SELECT v.file_id, v.object_key, v.object_owner FROM {t_versions} v \
                              JOIN subtree s ON s.id = v.file_id WHERE s.deleting_at IS NOT NULL"
                        )
                    } else {
                        String::new()
                    };
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "WITH RECURSIVE subtree AS ( \
                                    SELECT * FROM {t_files} WHERE id = $1 \
                                    UNION SELECT f.* FROM {t_files} f JOIN subtree s ON f.parent_id = s.id \
                                ) SELECT id, object_key, object_owner FROM subtree \
                                  WHERE deleting_at IS NOT NULL AND object_key IS NOT NULL{versions_union}"
                            ),
                            &[&file_id],
                        )
                        .await?;
                    let mut objects = Vec::with_capacity(rows.len());
                    let mut borrowed_ids = Vec::new();
                    for row in rows {
                        let id: Uuid = row.try_get("id")?;
                        let key: Uuid = row.try_get("object_key")?;
                        let owner: String = row.try_get("object_owner")?;
                        if owner == "attachment" {
                            borrowed_ids.push(id);
                        }
                        objects.push((id, key, owner));
                    }
                    let mut kept = HashSet::new();
                    if !borrowed_ids.is_empty()
                        && relation_installed(tx, "tf_conversation_attachments").await?
                    {
                        let t_att = qualified(&tx.schema, "tf_conversation_attachments");
                        let att_rows = tx
                            .tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT id FROM {t_att} WHERE id = ANY($1::uuid[]) AND state <> 'abandoned'"
                                ),
                                &[&borrowed_ids],
                            )
                            .await?;
                        for r in att_rows {
                            kept.insert(r.try_get::<_, Uuid>("id")?);
                        }
                    }
                    Ok::<_, FilesError>(
                        objects
                            .into_iter()
                            .filter(|(id, _, owner)| !(owner == "attachment" && kept.contains(id)))
                            .collect::<Vec<_>>(),
                    )
                    })
                },
            )
            .await?;

        for (_, key, owner) in doomed {
            let path = if owner == "attachment" {
                format!("{workspace_id}/{key}")
            } else {
                format!("{workspace_id}/files/{key}")
            };
            store
                .remove(&path)
                .await
                .map_err(|e| FilesError::Internal(e.to_string()))?;
        }

        runtime
            .transaction_try(
            &workspace_id.to_string(),
                COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
                |tx| {
                    Box::pin(async move {
                    let t_files = qualified(&tx.schema, "tf_files");
                    let id_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "WITH RECURSIVE subtree AS ( \
                                    SELECT * FROM {t_files} WHERE id = $1 \
                                    UNION SELECT f.* FROM {t_files} f JOIN subtree s ON f.parent_id = s.id \
                                ) SELECT id FROM subtree WHERE deleting_at IS NOT NULL"
                            ),
                            &[&file_id],
                        )
                        .await?;
                    let ids: Vec<Uuid> = id_rows
                        .into_iter()
                        .map(|r| r.try_get("id"))
                        .collect::<Result<_, _>>()?;
                    if ids.is_empty() {
                        return Ok::<_, FilesError>(());
                    }
                    let t_grants = qualified(&tx.schema, "tf_file_grants");
                    let t_copy = qualified(&tx.schema, "tf_file_copy_sources");
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_grants} WHERE item_id = ANY($1::uuid[])"),
                            &[&ids],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_copy} WHERE file_id = ANY($1::uuid[])"),
                            &[&ids],
                        )
                        .await?;
                    if relation_installed(tx, "tf_file_versions").await? {
                        let t_versions = qualified(&tx.schema, "tf_file_versions");
                        let t_sys = qualified(&tx.schema, "tf_member_system_folders");
                        tx.tx
                            .client()
                            .execute(
                                &format!("DELETE FROM {t_versions} WHERE file_id = ANY($1::uuid[])"),
                                &[&ids],
                            )
                            .await?;
                        tx.tx
                            .client()
                            .execute(
                                &format!("DELETE FROM {t_sys} WHERE file_id = ANY($1::uuid[])"),
                                &[&ids],
                            )
                            .await?;
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "DELETE FROM {t_files} WHERE id = ANY($1::uuid[]) AND deleting_at IS NOT NULL"
                            ),
                            &[&ids],
                        )
                        .await?;
                    Ok(())
                    })
                },
            )
            .await?;
        Ok(())
    }
    .await;

    if attempt.is_ok() {
        "deleted"
    } else {
        let _ = runtime
            .transaction_try(
                &workspace_id.to_string(),
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                |tx| {
                    Box::pin(async move {
                        let t_files = qualified(&tx.schema, "tf_files");
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_files} SET deletion_failed_at = clock_timestamp() \
                                 WHERE id = $1 AND deleting_at IS NOT NULL"
                                ),
                                &[&file_id],
                            )
                            .await?;
                        Ok::<_, FilesError>(())
                    })
                },
            )
            .await;
        "failed"
    }
}

async fn delete_forever_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, file_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, FilesError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let file_id = parse_uuid(&file_id_raw)?;
    let (runtime, _) = runtime_and_pool(&state)?;
    let _ = require_object_store(&state)?;
    let user_id_owned = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                let actor = lock_and_resolve_human(
                    tx.tx.client(),
                    &tx.schema,
                    &user_id_owned,
                    LockMode::Write,
                )
                .await?;
                let t_files = qualified(&tx.schema, "tf_files");
                if let Some(row) = tx
                    .tx
                    .client()
                    .query_opt(
                        &format!("SELECT * FROM {t_files} WHERE id = $1"),
                        &[&file_id],
                    )
                    .await?
                {
                    let existing = FileItemRow::from_row(&row)?;
                    if existing.deleting_at.is_some() {
                        if existing.creator_membership_id != actor.membership_id {
                            return Err(FilesError::NotOwner);
                        }
                        retire_file_knowledge(tx, file_id).await?;
                        return Ok::<_, FilesError>(());
                    }
                }
                let info = check_deletable(tx, &actor, file_id).await?;
                if info.blocker_count > 0 {
                    return Err(FilesError::OwnedByOthers);
                }
                retire_file_knowledge(tx, file_id).await?;
                tx.tx
                    .client()
                    .execute(
                        &format!(
                            "WITH RECURSIVE subtree AS ( \
                                SELECT * FROM {t_files} WHERE id = $1 \
                                UNION SELECT f.* FROM {t_files} f JOIN subtree s ON f.parent_id = s.id \
                            ) UPDATE {t_files} SET deleting_at = clock_timestamp() \
                              WHERE id IN (SELECT id FROM subtree)"
                        ),
                        &[&file_id],
                    )
                    .await?;
                Ok(())
                })
            },
        )
        .await?;

    for _ in 0..2 {
        if purge_subtree(&state, workspace_id, file_id).await == "deleted" {
            return Ok(Json(json!({ "id": file_id, "state": "deleted" })));
        }
    }
    Ok(Json(json!({ "id": file_id, "state": "failed" })))
}

// Keep AuthError referenced so unused-import lints never trip if auth helpers evolve
