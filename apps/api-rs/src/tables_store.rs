//! Shared table storage helpers reused across table read, mutation, query, and proposal routes.
//!
//! Mirrors `packages/tables/src/store.ts` and `packages/agents/src/table-sources.ts`.

use std::collections::{BTreeMap, HashSet};

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio_postgres::{GenericClient, Row};
use tulipfarm_access::{
    AccessError, HumanActor, LockMode, lock_authorization, qualified_table, quote_ident,
    relation_installed,
};
use tulipfarm_tables::definition::{FieldSpec, RelationshipCardinality, TableDefinition};
use tulipfarm_workspace_storage::StorageError;
use uuid::Uuid;

pub const LIST_PAGE_COUNT_LIMIT: i64 = 10_000;
pub const SORTED_LIST_LIMIT: i64 = 500;
pub const PAGE_ARCHIVE_VERSION: i32 = 45;
pub const PAGE_RESTORE_VERSION: i32 = 46;

/// Error type for table HTTP endpoints with exact TS status/code parity.
#[derive(Debug)]
pub enum TableApiError {
    Auth(crate::auth::AuthRejection),
    InvalidRequest,
    Unauthorized,
    NotFound(&'static str),
    Conflict {
        code: &'static str,
        field_ids: Option<Vec<String>>,
    },
    BadRequest(&'static str),
    Validation(String),
    QueryInvalid(Vec<tulipfarm_tables::query::QueryIssue>),
    ServiceUnavailable(&'static str),
    Internal(String),
}

impl TableApiError {
    pub fn table_unavailable() -> Self {
        Self::NotFound("table-unavailable")
    }

    pub fn generation(code: &'static str) -> Self {
        Self::Conflict {
            code,
            field_ids: None,
        }
    }
}

impl From<crate::auth::AuthRejection> for TableApiError {
    fn from(err: crate::auth::AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<StorageError> for TableApiError {
    fn from(err: StorageError) -> Self {
        match err {
            StorageError::Unavailable(_) => {
                Self::ServiceUnavailable("workspace-storage-unavailable")
            }
            other => Self::Internal(other.to_string()),
        }
    }
}

impl From<AccessError> for TableApiError {
    fn from(err: AccessError) -> Self {
        match err {
            AccessError::Database(e) => Self::Internal(e.to_string()),
            other if other.is_denied() => Self::table_unavailable(),
            other => Self::Internal(other.to_string()),
        }
    }
}

impl From<tokio_postgres::Error> for TableApiError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(format!("{err:?}"))
    }
}

impl IntoResponse for TableApiError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(rejection) => rejection.into_response(),
            Self::InvalidRequest => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid-request" })),
            )
                .into_response(),
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "unauthorized" })),
            )
                .into_response(),
            Self::NotFound(code) => {
                (StatusCode::NOT_FOUND, Json(json!({ "error": code }))).into_response()
            }
            Self::Conflict { code, field_ids } => {
                let mut obj = Map::new();
                obj.insert("error".into(), Value::String(code.into()));
                if let Some(ids) = field_ids {
                    obj.insert("fieldIds".into(), json!(ids));
                }
                (StatusCode::CONFLICT, Json(Value::Object(obj))).into_response()
            }
            Self::BadRequest(code) => {
                (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))).into_response()
            }
            Self::Validation(message) => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "validation-error", "message": message })),
            )
                .into_response(),
            Self::QueryInvalid(issues) => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid-query", "issues": issues })),
            )
                .into_response(),
            Self::ServiceUnavailable(code) => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": code })),
            )
                .into_response(),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "table route internal error");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "internal-error" })),
                )
                    .into_response()
            }
        }
    }
}

/// Active applied generation loaded from `tf_table_generations` + `tf_table_catalog`.
#[derive(Debug, Clone)]
pub struct TableGeneration {
    pub id: Uuid,
    pub table_id: Uuid,
    pub revision: String,
    pub physical_table: String,
    pub definition: TableDefinition,
    pub definition_json: Value,
    pub applied_at: DateTime<Utc>,
    pub archived_at: Option<DateTime<Utc>>,
}

/// A single logical record returned by table row read endpoints.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogicalRecord {
    pub id: Uuid,
    pub token: Uuid,
    pub values: BTreeMap<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable_file_ids: Option<Vec<String>>,
}

/// System table IDs registered in `tf_system_tables`.
#[derive(Debug, Default, Clone)]
pub struct SystemTableIds {
    pub workspace_members: Option<Uuid>,
    pub tasks: Option<Uuid>,
}

impl SystemTableIds {
    pub fn kind_for(&self, table_id: Uuid) -> Option<&'static str> {
        if self.workspace_members == Some(table_id) {
            Some("workspace-members")
        } else if self.tasks == Some(table_id) {
            Some("tasks")
        } else {
            None
        }
    }
}

/// Load registered system table IDs (`workspace-members`, `tasks`) if `tf_system_tables` is installed.
pub async fn load_system_table_ids<C: GenericClient>(
    client: &C,
    schema: &str,
) -> Result<SystemTableIds, TableApiError> {
    let rel = qualified_table(schema, "tf_system_tables");
    if !relation_installed(client, &rel).await? {
        return Ok(SystemTableIds::default());
    }
    let sql = format!("SELECT kind, core_definition->>'id' AS table_id FROM {rel}");
    let rows = client.query(&sql, &[]).await?;
    let mut ids = SystemTableIds::default();
    for row in rows {
        let kind: String = row.get("kind");
        let table_id: Option<String> = row.get("table_id");
        if let Some(parsed) = table_id.and_then(|s| Uuid::parse_str(&s).ok()) {
            match kind.as_str() {
                "workspace-members" => ids.workspace_members = Some(parsed),
                "tasks" => ids.tasks = Some(parsed),
                _ => {}
            }
        }
    }
    Ok(ids)
}

/// Validate a 40-character lowercase hexadecimal SHA-1 table revision.
pub fn is_valid_revision(rev: &str) -> bool {
    rev.len() == 40 && rev.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Physical column name for a table field (`f_<uuid_without_hyphens>`).
pub fn field_column_ident(field_id: &str) -> Result<String, TableApiError> {
    let parsed = Uuid::parse_str(field_id).map_err(|_| TableApiError::InvalidRequest)?;
    Ok(quote_ident(&format!("f_{}", parsed.simple())))
}

/// Escape `%`, `_`, and `\` for Postgres `LIKE ... ESCAPE '\'`.
pub fn like_pattern(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('%');
    for ch in text.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

/// Format a timestamp as ISO-8601 UTC with millisecond precision (`YYYY-MM-DDTHH:MM:SS.sssZ`),
/// matching JS `Date.prototype.toISOString()`.
pub fn format_iso_ms(dt: DateTime<Utc>) -> String {
    dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// Load the current readable (applied) generation for a table.
pub async fn readable_generation<C: GenericClient>(
    client: &C,
    schema: &str,
    table_id: Uuid,
    include_archived: bool,
) -> Result<Option<TableGeneration>, TableApiError> {
    let catalog = qualified_table(schema, "tf_table_catalog");
    let gens = qualified_table(schema, "tf_table_generations");
    let archived_clause = if include_archived {
        ""
    } else {
        " AND c.archived_at IS NULL"
    };
    let sql = format!(
        "SELECT g.id AS generation_id, c.id, c.applied_revision AS revision, g.physical_table, g.definition, \
         COALESCE(g.activated_at, g.created_at) AS applied_at, c.archived_at \
         FROM {catalog} c \
         JOIN {gens} g ON g.table_id = c.id AND g.revision = c.applied_revision \
         WHERE c.id = $1 AND c.applied_revision IS NOT NULL{archived_clause}"
    );
    let Some(row) = client.query_opt(&sql, &[&table_id]).await? else {
        return Ok(None);
    };
    generation_from_row(&row).map(Some)
}

/// Lock one or more catalog rows in deterministic UUID order (`FOR KEY SHARE` / `FOR NO KEY UPDATE`).
pub async fn lock_catalogs<C: GenericClient>(
    client: &C,
    schema: &str,
    table_ids: &[Uuid],
    mode: &str,
) -> Result<(), TableApiError> {
    let mut unique: Vec<Uuid> = table_ids.to_vec();
    unique.sort();
    unique.dedup();
    if unique.is_empty() {
        return Ok(());
    }
    let catalog = qualified_table(schema, "tf_table_catalog");
    let sql = format!("SELECT id FROM {catalog} WHERE id = ANY($1::uuid[]) ORDER BY id {mode}");
    client.query(&sql, &[&unique]).await?;
    Ok(())
}

fn generation_from_row(row: &Row) -> Result<TableGeneration, TableApiError> {
    let definition_json: Value = row.get("definition");
    let definition: TableDefinition = serde_json::from_value(definition_json.clone())
        .map_err(|e| TableApiError::Internal(format!("invalid table definition: {e}")))?;
    Ok(TableGeneration {
        id: row.get("generation_id"),
        table_id: row.get("id"),
        revision: row.get("revision"),
        physical_table: row.get("physical_table"),
        definition,
        definition_json,
        applied_at: row.get("applied_at"),
        archived_at: row.get("archived_at"),
    })
}

/// Build a SQL projection returning `(id, token, fields_json)` where `fields_json` is a JSONB object
/// keyed by field ID with properly formatted values for every field kind.
pub fn build_record_projection(definition: &TableDefinition) -> Result<String, TableApiError> {
    if definition.fields.is_empty() {
        return Ok("id, token, '{}'::jsonb AS fields_json".to_string());
    }
    let mut pairs = Vec::with_capacity(definition.fields.len() * 2);
    for field in &definition.fields {
        let col = field_column_ident(&field.id)?;
        let expr = match &field.spec {
            FieldSpec::Numeric { .. } | FieldSpec::Date {} => format!("{col}::text"),
            FieldSpec::Timestamp {} => {
                format!("to_char({col} AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
            }
            _ => col,
        };
        // Field IDs are validated UUIDs in `field_column_ident`, safe inside single quotes.
        pairs.push(format!("'{}'", field.id));
        pairs.push(format!("to_jsonb({expr})"));
    }
    Ok(format!(
        "id, token, jsonb_build_object({}) AS fields_json",
        pairs.join(", ")
    ))
}

fn parse_actor_key(raw: &str) -> Result<Value, TableApiError> {
    let mut parts = raw.splitn(2, ':');
    let actor_type = parts
        .next()
        .ok_or_else(|| TableApiError::Internal("malformed actor key".into()))?;
    let actor_id = parts
        .next()
        .ok_or_else(|| TableApiError::Internal("malformed actor key".into()))?;
    Ok(json!({ "type": actor_type, "id": actor_id }))
}

fn file_is_one(multiple: bool, cardinality: Option<RelationshipCardinality>) -> bool {
    match cardinality {
        Some(RelationshipCardinality::One) => true,
        Some(RelationshipCardinality::Many) => false,
        None => !multiple,
    }
}

/// Decode a projected `(id, token, fields_json)` row into a `LogicalRecord` matching TS `logicalRecord`.
pub fn decode_logical_record(
    definition: &TableDefinition,
    row: &Row,
) -> Result<LogicalRecord, TableApiError> {
    let id: Uuid = row.get("id");
    let token: Uuid = row.get("token");
    let fields_json: Value = row.get("fields_json");
    let map = fields_json
        .as_object()
        .ok_or_else(|| TableApiError::Internal("fields_json is not an object".into()))?;

    let mut values = BTreeMap::new();
    for field in &definition.fields {
        let raw = map.get(&field.id).unwrap_or(&Value::Null);
        if raw.is_null() {
            values.insert(field.id.clone(), Value::Null);
            continue;
        }
        let encoded = match &field.spec {
            FieldSpec::Text { .. } => json!({ "kind": "text", "value": raw }),
            FieldSpec::Numeric { .. } => json!({ "kind": "numeric", "value": raw }),
            FieldSpec::Boolean {} => json!({ "kind": "boolean", "value": raw }),
            FieldSpec::Date {} => json!({ "kind": "date", "value": raw }),
            FieldSpec::Timestamp {} => json!({ "kind": "timestamp", "value": raw }),
            FieldSpec::SingleSelect { .. } => json!({ "kind": "single-select", "optionId": raw }),
            FieldSpec::MultiSelect { .. } => json!({ "kind": "multi-select", "optionIds": raw }),
            FieldSpec::Relationship {
                target_table_id,
                cardinality,
                ..
            } => {
                let record_ids = match cardinality {
                    RelationshipCardinality::One => json!([raw]),
                    RelationshipCardinality::Many => raw.clone(),
                };
                json!({
                    "kind": "relationship",
                    "tableId": target_table_id,
                    "recordIds": record_ids,
                })
            }
            FieldSpec::Actor { .. } => {
                let key = raw
                    .as_str()
                    .ok_or_else(|| TableApiError::Internal("actor column is not text".into()))?;
                json!({ "kind": "actor", "actor": parse_actor_key(key)? })
            }
            FieldSpec::File {
                multiple,
                cardinality,
            } => {
                let file_ids = if file_is_one(*multiple, *cardinality) {
                    json!([raw])
                } else {
                    raw.clone()
                };
                json!({ "kind": "file", "fileIds": file_ids })
            }
        };
        values.insert(field.id.clone(), encoded);
    }

    Ok(LogicalRecord {
        id,
        token,
        values,
        unavailable_file_ids: None,
    })
}

/// Collect all file IDs referenced inside a map of logical table values.
pub fn referenced_file_ids_in_values(values: &BTreeMap<String, Value>) -> Vec<String> {
    let mut ids = Vec::new();
    for val in values.values() {
        if val.get("kind").and_then(Value::as_str) == Some("file")
            && let Some(arr) = val.get("fileIds").and_then(Value::as_array)
        {
            for item in arr {
                if let Some(s) = item.as_str() {
                    ids.push(s.to_string());
                }
            }
        }
    }
    ids
}

/// Collect all file IDs referenced inside a JSON object of logical table values (from history JSONB).
pub fn referenced_file_ids_in_json(values: &Value) -> Vec<String> {
    let Some(map) = values.as_object() else {
        return Vec::new();
    };
    let mut ids = Vec::new();
    for val in map.values() {
        if val.get("kind").and_then(Value::as_str) == Some("file")
            && let Some(arr) = val.get("fileIds").and_then(Value::as_array)
        {
            for item in arr {
                if let Some(s) = item.as_str() {
                    ids.push(s.to_string());
                }
            }
        }
    }
    ids
}

/// Query `tf_table_file_allowed` in one round-trip to determine which file IDs the human actor can open.
pub async fn readable_table_files<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    file_ids: &[String],
) -> Result<HashSet<String>, TableApiError> {
    let mut uuids: Vec<Uuid> = Vec::new();
    let mut seen = HashSet::new();
    for id in file_ids {
        if let Ok(u) = Uuid::parse_str(id)
            && seen.insert(u)
        {
            uuids.push(u);
        }
    }
    if uuids.is_empty() {
        return Ok(HashSet::new());
    }
    lock_authorization(client, schema, LockMode::Read, false, None).await?;
    let func = qualified_table(schema, "tf_table_file_allowed");
    let sql = format!("SELECT id FROM unnest($3::uuid[]) AS id WHERE {func}($1, $2, id)");
    let rows = client
        .query(&sql, &[&actor.membership_id, &actor.user_id, &uuids])
        .await?;
    Ok(rows
        .into_iter()
        .map(|r| r.get::<_, Uuid>("id").to_string())
        .collect())
}

/// Compute the sorted deduplicated list of unavailable file IDs from a set of referenced IDs.
pub fn unavailable_from(ids: &[String], readable: &HashSet<String>) -> Option<Vec<String>> {
    let mut missing = Vec::new();
    let mut seen = HashSet::new();
    for id in ids {
        if !readable.contains(id) && seen.insert(id.clone()) {
            missing.push(id.clone());
        }
    }
    if missing.is_empty() {
        None
    } else {
        Some(missing)
    }
}

/// Count rows in a physical table capped at `LIST_PAGE_COUNT_LIMIT` (returning `"10000+"` if exceeded).
pub async fn count_up_to<C: GenericClient>(
    client: &C,
    schema: &str,
    physical_table: &str,
) -> Result<String, TableApiError> {
    let phys = qualified_table(schema, physical_table);
    let cap = LIST_PAGE_COUNT_LIMIT + 1;
    let sql = format!("SELECT count(*) AS total FROM (SELECT 1 FROM {phys} LIMIT {cap}) capped");
    let row = client.query_one(&sql, &[]).await?;
    let total: i64 = row.get("total");
    if total > LIST_PAGE_COUNT_LIMIT {
        Ok(format!("{LIST_PAGE_COUNT_LIMIT}+"))
    } else {
        Ok(total.to_string())
    }
}

/// Parse a `recordCount` string (`"42"` or `"10000+"`) into a sortable integer.
pub fn record_count_sort_key(count: &str) -> i64 {
    if count.ends_with('+') {
        LIST_PAGE_COUNT_LIMIT + 1
    } else {
        count.parse::<i64>().unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_sha1_revisions() {
        assert!(is_valid_revision(
            "0123456789abcdef0123456789abcdef01234567"
        ));
        assert!(!is_valid_revision("short"));
        assert!(!is_valid_revision(
            "0123456789ABCDEF0123456789abcdef01234567"
        ));
    }

    #[test]
    fn escapes_like_pattern() {
        assert_eq!(like_pattern("50%_off\\x"), "%50\\%\\_off\\\\x%");
    }

    #[test]
    fn record_count_sort_key_orders_capped_highest() {
        assert!(record_count_sort_key("10000+") > record_count_sort_key("10000"));
        assert_eq!(record_count_sort_key("42"), 42);
    }
}
