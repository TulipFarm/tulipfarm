//! Wave 2c-1: Table catalog, definition state, schema history, row reads, deleted rows,
//! row history, and reverse-link HTTP endpoints.
//!
//! Mirrors `apps/api/src/table-changes.ts` (GET routes) and `apps/api/src/table-schema-history.ts`.

use std::collections::{HashMap, HashSet};

use axum::extract::{Path, Query, State};
use axum::routing::get;
use axum::{Json, Router, middleware};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tulipfarm_access::{
    DefinitionKind, TablePermission, can_access_table, definition_grant_predicate, qualified_table,
    require_table_permission, resolve_human,
};
use tulipfarm_tables::definition::TableDefinition;
use tulipfarm_tables::schema_summary::summarize_schema_change;
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::extract_user;
use crate::governance::governance_origin_guard;
use crate::tables_store::{
    LogicalRecord, PAGE_ARCHIVE_VERSION, PAGE_RESTORE_VERSION, SORTED_LIST_LIMIT, TableApiError,
    build_record_projection, count_up_to, decode_logical_record, format_iso_ms, is_valid_revision,
    like_pattern, load_system_table_ids, lock_catalogs, readable_generation, readable_table_files,
    record_count_sort_key, referenced_file_ids_in_json, referenced_file_ids_in_values,
    unavailable_from,
};

pub fn router(state: AppState) -> Router<AppState> {
    Router::new()
        .route("/v1/workspaces/{workspaceId}/tables", get(list_tables))
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}",
            get(get_table_state),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/schema-history",
            get(list_schema_history),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows",
            get(list_rows),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/deleted-rows",
            get(list_deleted_rows),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/history",
            get(list_row_history),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/reverse-fields",
            get(list_reverse_fields),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/reverse/{fieldId}",
            get(list_reverse_links),
        )
        .layer(middleware::from_fn_with_state(
            state,
            governance_origin_guard,
        ))
}

async fn run_table_tx<T, F>(state: &AppState, workspace_id: Uuid, op: F) -> Result<T, TableApiError>
where
    T: Send,
    F: for<'x, 'y> FnOnce(
        &'x mut tulipfarm_workspace_storage::WorkspaceTx<'y>,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<T, TableApiError>> + Send + 'x>,
    >,
{
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?;
    runtime
        .transaction_try(
            &workspace_id.to_string(),
            tulipfarm_workspace_storage::COMMON_COMPATIBILITY,
            tulipfarm_workspace_storage::WorkspaceAccess::Shared,
            op,
        )
        .await
}

fn parse_uuid_param(raw: &str) -> Result<Uuid, TableApiError> {
    Uuid::parse_str(raw).map_err(|_| TableApiError::InvalidRequest)
}

fn clamp_limit(limit: Option<i64>) -> Result<i64, TableApiError> {
    match limit {
        None => Ok(50),
        Some(n) if (1..=100).contains(&n) => Ok(n),
        Some(_) => Err(TableApiError::InvalidRequest),
    }
}

async fn resolve_user_names(
    state: &AppState,
    user_ids: &[String],
) -> Result<HashMap<String, String>, TableApiError> {
    if user_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let Some(pool) = state.pool.as_ref() else {
        return Ok(HashMap::new());
    };
    let client = pool
        .get()
        .await
        .map_err(|e| TableApiError::Internal(e.to_string()))?;
    let rows = client
        .query(
            "SELECT id::text, COALESCE(NULLIF(BTRIM(name), ''), email) AS display_name \
             FROM app.users WHERE id::text = ANY($1::text[])",
            &[&user_ids],
        )
        .await?;
    Ok(rows
        .into_iter()
        .map(|r| (r.get::<_, String>("id"), r.get::<_, String>("display_name")))
        .collect())
}

// ---------------------------------------------------------------------------
// 1. GET /v1/workspaces/{workspaceId}/tables
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListTablesQuery {
    after: Option<String>,
    limit: Option<i64>,
    search: Option<String>,
    archived: Option<String>,
    sort: Option<String>,
    direction: Option<String>,
    exclude_system: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TableListItem {
    id: Uuid,
    revision: String,
    definition: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    system_kind: Option<&'static str>,
    applied_at: String,
    record_count: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TableListResponse {
    tables: Vec<TableListItem>,
    next_cursor: Option<String>,
}

fn parse_bool_query(raw: Option<&str>) -> Result<bool, TableApiError> {
    match raw {
        None => Ok(false),
        Some("true") => Ok(true),
        Some("false") => Ok(false),
        Some(_) => Err(TableApiError::InvalidRequest),
    }
}

fn parse_exclude_system(raw: Option<&str>) -> Result<Vec<&'static str>, TableApiError> {
    let Some(value) = raw else {
        return Ok(Vec::new());
    };
    let mut kinds = Vec::new();
    for part in value.split(',') {
        match part {
            "tasks" => {
                if !kinds.contains(&"tasks") {
                    kinds.push("tasks");
                }
            }
            "workspace-members" => {
                if !kinds.contains(&"workspace-members") {
                    kinds.push("workspace-members");
                }
            }
            _ => return Err(TableApiError::InvalidRequest),
        }
    }
    Ok(kinds)
}

async fn list_tables(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<ListTablesQuery>,
    headers: axum::http::HeaderMap,
) -> Result<Json<TableListResponse>, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid_param(&workspace_id_raw)?;
    let limit = clamp_limit(query.limit)?;
    let archived = parse_bool_query(query.archived.as_deref())?;
    let exclude_system = parse_exclude_system(query.exclude_system.as_deref())?;

    let search = match query.search.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(s) if s.len() <= 255 => Some(s.to_string()),
        Some(_) => return Err(TableApiError::InvalidRequest),
    };

    let sort = match query.sort.as_deref() {
        None => None,
        Some("name" | "records" | "changed") => query.sort.clone(),
        Some(_) => return Err(TableApiError::InvalidRequest),
    };
    let direction = match query.direction.as_deref() {
        None | Some("asc") => "asc",
        Some("desc") => "desc",
        Some(_) => return Err(TableApiError::InvalidRequest),
    };

    if let Some(after) = &query.after
        && after.len() > 40
    {
        return Err(TableApiError::InvalidRequest);
    }

    let sorted_offset: Option<usize> = if sort.is_some() {
        match query.after.as_deref() {
            None => Some(0),
            Some(s) if s.chars().all(|c| c.is_ascii_digit()) => Some(
                s.parse::<usize>()
                    .map_err(|_| TableApiError::InvalidRequest)?,
            ),
            Some(_) => return Err(TableApiError::InvalidRequest),
        }
    } else {
        None
    };
    let cursor_uuid: Option<Uuid> = if sort.is_none() {
        match query.after.as_deref() {
            None => None,
            Some(s) => Some(Uuid::parse_str(s).map_err(|_| TableApiError::InvalidRequest)?),
        }
    } else {
        None
    };

    let user_id = user.id.clone();

    let response = run_table_tx(&state, workspace_id, move |tx| {
        Box::pin(async move {
            let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
            let system_ids = load_system_table_ids(tx.tx.client(), &tx.schema).await?;
            let mut excluded_ids: Vec<Uuid> = Vec::new();
            if exclude_system.contains(&"tasks")
                && let Some(id) = system_ids.tasks
            {
                excluded_ids.push(id);
            }
            if exclude_system.contains(&"workspace-members")
                && let Some(id) = system_ids.workspace_members
            {
                excluded_ids.push(id);
            }

            let catalog = qualified_table(&tx.schema, "tf_table_catalog");
            let gens = qualified_table(&tx.schema, "tf_table_generations");
            let archived_cond = if archived {
                "c.archived_at IS NOT NULL"
            } else {
                "c.archived_at IS NULL"
            };

            if let Some(sort_key) = sort {
                let mut conds = vec![
                    "c.applied_revision IS NOT NULL".to_string(),
                    archived_cond.to_string(),
                ];
                let mut params: Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>> =
                    Vec::new();
                if let Some(ref s) = search {
                    params.push(Box::new(like_pattern(s)));
                    conds.push(format!(
                        "LOWER(g.definition->>'label') LIKE LOWER(${}) ESCAPE '\\'",
                        params.len()
                    ));
                }
                if !excluded_ids.is_empty() {
                    params.push(Box::new(excluded_ids.clone()));
                    conds.push(format!("NOT (c.id = ANY(${}::uuid[]))", params.len()));
                }
                let sql = format!(
                    "SELECT c.id, c.applied_revision AS revision, g.physical_table, \
                         g.definition, COALESCE(g.activated_at, g.created_at) AS applied_at \
                         FROM {catalog} c \
                         JOIN {gens} g ON g.table_id = c.id AND g.revision = c.applied_revision \
                         WHERE {} \
                         ORDER BY c.id ASC \
                         LIMIT {SORTED_LIST_LIMIT}",
                    conds.join(" AND ")
                );
                let param_refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                    params.iter().map(|p| p.as_ref() as _).collect();
                let rows = tx.tx.client().query(&sql, &param_refs).await?;

                let mut items: Vec<(TableListItem, String, DateTime<Utc>)> = Vec::new();
                for row in rows {
                    let id: Uuid = row.get("id");
                    if !can_access_table(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        id,
                        TablePermission::RowRead,
                    )
                    .await?
                    {
                        continue;
                    }
                    let physical_table: String = row.get("physical_table");
                    let definition: Value = row.get("definition");
                    let label = definition
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_lowercase();
                    let applied_at: DateTime<Utc> = row.get("applied_at");
                    let record_count =
                        count_up_to(tx.tx.client(), &tx.schema, &physical_table).await?;
                    items.push((
                        TableListItem {
                            id,
                            revision: row.get("revision"),
                            definition,
                            system_kind: system_ids.kind_for(id),
                            applied_at: format_iso_ms(applied_at),
                            record_count,
                        },
                        label,
                        applied_at,
                    ));
                }

                let desc = direction == "desc";
                items.sort_by(|a, b| {
                    let ord = match sort_key.as_str() {
                        "name" => a.1.cmp(&b.1),
                        "records" => record_count_sort_key(&a.0.record_count)
                            .cmp(&record_count_sort_key(&b.0.record_count)),
                        "changed" => a.2.cmp(&b.2),
                        _ => std::cmp::Ordering::Equal,
                    };
                    let ord = if desc { ord.reverse() } else { ord };
                    ord.then_with(|| a.0.id.cmp(&b.0.id))
                });

                let offset = sorted_offset.unwrap_or(0);
                let page_size = limit as usize;
                let total = items.len();
                let page: Vec<TableListItem> = items
                    .into_iter()
                    .skip(offset)
                    .take(page_size)
                    .map(|(item, _, _)| item)
                    .collect();
                let next_cursor = if offset + page.len() < total {
                    Some((offset + page.len()).to_string())
                } else {
                    None
                };
                return Ok(TableListResponse {
                    tables: page,
                    next_cursor,
                });
            }

            // Unsorted keyset pagination by table UUID.
            let mut collected = Vec::new();
            let mut current_after = cursor_uuid;
            let batch_limit = (limit + 1).max(20);
            let mut has_more = false;

            loop {
                let mut conds = vec![
                    "c.applied_revision IS NOT NULL".to_string(),
                    archived_cond.to_string(),
                ];
                let mut params: Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>> =
                    Vec::new();
                if let Some(after_id) = current_after {
                    params.push(Box::new(after_id));
                    conds.push(format!("c.id > ${}", params.len()));
                }
                if let Some(ref s) = search {
                    params.push(Box::new(like_pattern(s)));
                    conds.push(format!(
                        "LOWER(g.definition->>'label') LIKE LOWER(${}) ESCAPE '\\'",
                        params.len()
                    ));
                }
                if !excluded_ids.is_empty() {
                    params.push(Box::new(excluded_ids.clone()));
                    conds.push(format!("NOT (c.id = ANY(${}::uuid[]))", params.len()));
                }
                params.push(Box::new(batch_limit));
                let sql = format!(
                    "SELECT c.id, c.applied_revision AS revision, g.physical_table, \
                         g.definition, COALESCE(g.activated_at, g.created_at) AS applied_at \
                         FROM {catalog} c \
                         JOIN {gens} g ON g.table_id = c.id AND g.revision = c.applied_revision \
                         WHERE {} \
                         ORDER BY c.id ASC \
                         LIMIT ${}",
                    conds.join(" AND "),
                    params.len()
                );
                let param_refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                    params.iter().map(|p| p.as_ref() as _).collect();
                let rows = tx.tx.client().query(&sql, &param_refs).await?;
                let fetched_len = rows.len() as i64;
                if rows.is_empty() {
                    break;
                }
                for row in rows {
                    let id: Uuid = row.get("id");
                    current_after = Some(id);
                    if !can_access_table(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        id,
                        TablePermission::RowRead,
                    )
                    .await?
                    {
                        continue;
                    }
                    if collected.len() >= limit as usize {
                        has_more = true;
                        break;
                    }
                    let physical_table: String = row.get("physical_table");
                    let definition: Value = row.get("definition");
                    let applied_at: DateTime<Utc> = row.get("applied_at");
                    let record_count =
                        count_up_to(tx.tx.client(), &tx.schema, &physical_table).await?;
                    collected.push(TableListItem {
                        id,
                        revision: row.get("revision"),
                        definition,
                        system_kind: system_ids.kind_for(id),
                        applied_at: format_iso_ms(applied_at),
                        record_count,
                    });
                }
                if has_more || fetched_len < batch_limit {
                    break;
                }
            }

            let next_cursor = if has_more {
                collected.last().map(|t| t.id.to_string())
            } else {
                None
            };
            Ok(TableListResponse {
                tables: collected,
                next_cursor,
            })
        })
    })
    .await?;

    Ok(Json(response))
}

// ---------------------------------------------------------------------------
// 2. GET /v1/workspaces/{workspaceId}/tables/{tableId}
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppliedTableInfo {
    revision: String,
    definition: Value,
    applied_at: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RowPermissions {
    create: bool,
    update: bool,
    delete: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TableDefinitionStateResponse {
    id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    system_kind: Option<&'static str>,
    saved: Option<serde_json::Value>,
    applied: Option<AppliedTableInfo>,
    row_permissions: RowPermissions,
    archived: bool,
    can_archive: bool,
    can_restore: bool,
}

async fn get_table_state(
    State(state): State<AppState>,
    Path((workspace_id_raw, table_id_raw)): Path<(String, String)>,
    headers: axum::http::HeaderMap,
) -> Result<Json<TableDefinitionStateResponse>, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid_param(&workspace_id_raw)?;
    let table_id = parse_uuid_param(&table_id_raw)?;
    let user_id = user.id.clone();

    let response = run_table_tx(&state, workspace_id, move |tx| {
        Box::pin(async move {
            let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
            let can_read = can_access_table(
                tx.tx.client(),
                &tx.schema,
                &actor,
                table_id,
                TablePermission::RowRead,
            )
            .await?;
            let can_manage = can_access_table(
                tx.tx.client(),
                &tx.schema,
                &actor,
                table_id,
                TablePermission::SchemaManage,
            )
            .await?;
            if !can_read && !can_manage {
                return Err(TableApiError::table_unavailable());
            }

            let system_ids = load_system_table_ids(tx.tx.client(), &tx.schema).await?;
            let catalog = qualified_table(&tx.schema, "tf_table_catalog");
            let gens = qualified_table(&tx.schema, "tf_table_generations");
            let sql = format!(
                "SELECT c.id, COALESCE(c.applied_revision, g.revision) AS applied_revision, \
                     COALESCE(g.activated_at, g.created_at) AS applied_at, c.archived_at, \
                     g.definition \
                     FROM {catalog} c \
                     LEFT JOIN {gens} g ON g.table_id = c.id AND (g.revision = c.applied_revision OR (c.applied_revision IS NULL AND g.state = 'active')) \
                     WHERE c.id = $1"
            );
            let Some(row) = tx.tx.client().query_opt(&sql, &[&table_id]).await? else {
                return Err(TableApiError::table_unavailable());
            };

            let applied_revision: Option<String> = row.get("applied_revision");
            let applied_at: Option<DateTime<Utc>> = row.get("applied_at");
            let archived_at: Option<DateTime<Utc>> = row.get("archived_at");
            let definition: Option<Value> = row.get("definition");

            let applied = match (applied_revision, applied_at, definition) {
                (Some(rev), Some(at), Some(def)) => Some(AppliedTableInfo {
                    revision: rev,
                    definition: def,
                    applied_at: format_iso_ms(at),
                }),
                _ => None,
            };

            let row_permissions = RowPermissions {
                create: can_access_table(
                    tx.tx.client(),
                    &tx.schema,
                    &actor,
                    table_id,
                    TablePermission::RowCreate,
                )
                .await?,
                update: can_access_table(
                    tx.tx.client(),
                    &tx.schema,
                    &actor,
                    table_id,
                    TablePermission::RowUpdate,
                )
                .await?,
                delete: can_access_table(
                    tx.tx.client(),
                    &tx.schema,
                    &actor,
                    table_id,
                    TablePermission::RowDelete,
                )
                .await?,
            };

            let archived = archived_at.is_some();
            let is_system = system_ids.kind_for(table_id).is_some();
            let has_applied = applied.is_some();
            let can_archive = has_applied
                && !archived
                && !is_system
                && tx.common_version >= PAGE_ARCHIVE_VERSION
                && can_manage;
            let can_restore = has_applied
                && archived
                && !is_system
                && tx.common_version >= PAGE_RESTORE_VERSION
                && can_manage;

            Ok(TableDefinitionStateResponse {
                id: table_id,
                system_kind: system_ids.kind_for(table_id),
                saved: None,
                applied,
                row_permissions,
                archived,
                can_archive,
                can_restore,
            })
        })
    })
    .await?;

    Ok(Json(response))
}

// ---------------------------------------------------------------------------
// 3. GET /v1/workspaces/{workspaceId}/tables/{tableId}/schema-history
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct CursorPageQuery {
    after: Option<String>,
    limit: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SchemaHistoryEntry {
    id: Uuid,
    execution_id: Uuid,
    proposal_id: Uuid,
    conversation_id: Option<Uuid>,
    status: String,
    origin_kind: String,
    revision: Option<String>,
    previous_revision: Option<String>,
    summary: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    withheld_reason: Option<&'static str>,
    reverted_from_execution_id: Option<Uuid>,
    reverted_by_execution_id: Option<Uuid>,
    approver_user_id: Option<String>,
    approver_name: Option<String>,
    created_at: String,
    completed_at: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SchemaHistoryResponse {
    entries: Vec<SchemaHistoryEntry>,
    next_cursor: Option<String>,
}

async fn list_schema_history(
    State(state): State<AppState>,
    Path((workspace_id_raw, table_id_raw)): Path<(String, String)>,
    Query(query): Query<CursorPageQuery>,
    headers: axum::http::HeaderMap,
) -> Result<Json<SchemaHistoryResponse>, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid_param(&workspace_id_raw)?;
    let table_id = parse_uuid_param(&table_id_raw)?;
    let limit = clamp_limit(query.limit)?;
    let after = match query.after.as_deref() {
        None => None,
        Some(s) => Some(Uuid::parse_str(s).map_err(|_| TableApiError::InvalidRequest)?),
    };

    let user_id = user.id.clone();

    struct RawHistoryRow {
        id: Uuid,
        proposal_id: Uuid,
        conversation_id: Option<Uuid>,
        status: String,
        origin_kind: String,
        revision: Option<String>,
        previous_revision: Option<String>,
        definition: Option<Value>,
        previous_definition: Option<Value>,
        recomputed_field_ids: Vec<String>,
        saved_at: Option<DateTime<Utc>>,
        approver_user_id: Option<String>,
        created_at: DateTime<Utc>,
        completed_at: Option<DateTime<Utc>>,
    }

    let (raw_rows, revert_links, has_more) = run_table_tx(&state, workspace_id, move |tx| {
            Box::pin(async move {
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                let can_read = can_access_table(
                    tx.tx.client(),
                    &tx.schema,
                    &actor,
                    table_id,
                    TablePermission::RowRead,
                )
                .await?;
                let can_manage = can_access_table(
                    tx.tx.client(),
                    &tx.schema,
                    &actor,
                    table_id,
                    TablePermission::SchemaManage,
                )
                .await?;
                if !can_read && !can_manage {
                    return Err(TableApiError::table_unavailable());
                }

                let execs = qualified_table(&tx.schema, "tf_table_executions");
                let props = qualified_table(&tx.schema, "tf_table_proposals");
                let gens = qualified_table(&tx.schema, "tf_table_generations");
                let decisions = qualified_table(&tx.schema, "tf_table_proposal_decisions");
                let memberships = qualified_table(&tx.schema, "tf_memberships");

                let after_clause = if after.is_some() {
                    " AND e.id < $2"
                } else {
                    ""
                };
                let limit_param = if after.is_some() { "$3" } else { "$2" };
                let sql = format!(
                    "SELECT e.id, e.proposal_id, p.conversation_id, e.status, \
                     COALESCE(p.origin_kind, 'proposal') AS origin_kind, \
                     e.target_revision AS revision, e.base_revision AS previous_revision, \
                     g_after.definition AS after_def, g_before.definition AS before_def, \
                     COALESCE(e.recomputed_field_ids, ARRAY[]::text[]) AS recomputed_field_ids, \
                     e.saved_at, m.user_id AS approver_user_id, e.created_at, e.completed_at \
                     FROM {execs} e \
                     JOIN {props} p ON p.id = e.proposal_id \
                     LEFT JOIN {gens} g_after ON g_after.table_id = e.table_id AND g_after.revision = e.target_revision \
                     LEFT JOIN {gens} g_before ON g_before.table_id = e.table_id AND g_before.revision = e.base_revision \
                     LEFT JOIN {decisions} d ON d.proposal_id = e.proposal_id AND d.decision = 'approve' \
                     LEFT JOIN {memberships} m ON m.id = d.membership_id \
                     WHERE e.table_id = $1{after_clause} \
                     ORDER BY e.id DESC \
                     LIMIT {limit_param}"
                );
                let fetch_limit = limit + 1;
                let rows = if let Some(after_id) = after {
                    tx.tx.client()
                        .query(&sql, &[&table_id, &after_id, &fetch_limit])
                        .await?
                } else {
                    tx.tx.client()
                        .query(&sql, &[&table_id, &fetch_limit])
                        .await?
                };

                let has_more = rows.len() as i64 > limit;
                let mut raw = Vec::with_capacity(rows.len().min(limit as usize));
                let mut exec_ids = Vec::new();
                for row in rows.into_iter().take(limit as usize) {
                    let id: Uuid = row.get("id");
                    exec_ids.push(id);
                    raw.push(RawHistoryRow {
                        id,
                        proposal_id: row.get("proposal_id"),
                        conversation_id: row.get("conversation_id"),
                        status: row.get("status"),
                        origin_kind: row.get("origin_kind"),
                        revision: row.get("revision"),
                        previous_revision: row.get("previous_revision"),
                        definition: row.get("after_def"),
                        previous_definition: row.get("before_def"),
                        recomputed_field_ids: row.get("recomputed_field_ids"),
                        saved_at: row.get("saved_at"),
                        approver_user_id: row.get("approver_user_id"),
                        created_at: row.get("created_at"),
                        completed_at: row.get("completed_at"),
                    });
                }

                // Load revert links if `tf_table_schema_reverts` is installed.
                let mut revert_links: HashMap<Uuid, (Option<Uuid>, Option<Uuid>)> = HashMap::new();
                let reverts_rel = qualified_table(&tx.schema, "tf_table_schema_reverts");
                if !exec_ids.is_empty()
                    && tulipfarm_access::relation_installed(tx.tx.client(), &reverts_rel).await?
                {
                    let rev_sql = format!(
                        "SELECT execution_id, reverted_from_execution_id \
                         FROM {reverts_rel} \
                         WHERE execution_id = ANY($1::uuid[]) \
                            OR reverted_from_execution_id = ANY($1::uuid[])"
                    );
                    for r in tx.tx.client().query(&rev_sql, &[&exec_ids]).await? {
                        let exec_id: Uuid = r.get("execution_id");
                        let from_id: Uuid = r.get("reverted_from_execution_id");
                        revert_links.entry(exec_id).or_default().0 = Some(from_id);
                        revert_links.entry(from_id).or_default().1 = Some(exec_id);
                    }
                }

                Ok((raw, revert_links, has_more))
            })
        })
        .await?;

    let approver_ids: Vec<String> = raw_rows
        .iter()
        .filter_map(|r| r.approver_user_id.clone())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let user_names = resolve_user_names(&state, &approver_ids).await?;

    let entries: Vec<SchemaHistoryEntry> = raw_rows
        .into_iter()
        .map(|row| {
            let (reverted_from, reverted_by) =
                revert_links.get(&row.id).copied().unwrap_or((None, None));
            let (summary, withheld_reason) = if row.saved_at.is_none() && row.definition.is_none() {
                (Vec::new(), Some("source-access"))
            } else {
                let before_def: Option<TableDefinition> = row
                    .previous_definition
                    .and_then(|v| serde_json::from_value(v).ok());
                let after_def: Option<TableDefinition> =
                    row.definition.and_then(|v| serde_json::from_value(v).ok());
                let lines = match after_def {
                    Some(after) => summarize_schema_change(
                        before_def.as_ref(),
                        &after,
                        &row.recomputed_field_ids,
                    ),
                    None => Vec::new(),
                };
                (lines, None)
            };
            let approver_name = row
                .approver_user_id
                .as_deref()
                .and_then(|id| user_names.get(id).cloned());
            SchemaHistoryEntry {
                id: row.id,
                execution_id: row.id,
                proposal_id: row.proposal_id,
                conversation_id: row.conversation_id,
                status: row.status,
                origin_kind: row.origin_kind,
                revision: row.revision,
                previous_revision: row.previous_revision,
                summary,
                withheld_reason,
                reverted_from_execution_id: reverted_from,
                reverted_by_execution_id: reverted_by,
                approver_user_id: row.approver_user_id,
                approver_name,
                created_at: format_iso_ms(row.created_at),
                completed_at: row.completed_at.map(format_iso_ms),
            }
        })
        .collect();

    let next_cursor = if has_more {
        entries.last().map(|e| e.id.to_string())
    } else {
        None
    };

    Ok(Json(SchemaHistoryResponse {
        entries,
        next_cursor,
    }))
}

// ---------------------------------------------------------------------------
// 4. GET /v1/workspaces/{workspaceId}/tables/{tableId}/rows
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ListRowsQuery {
    revision: Option<String>,
    after: Option<String>,
    limit: Option<i64>,
    ids: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ListRowsResponse {
    revision: String,
    records: Vec<LogicalRecord>,
    next_cursor: Option<String>,
}

async fn list_rows(
    State(state): State<AppState>,
    Path((workspace_id_raw, table_id_raw)): Path<(String, String)>,
    Query(query): Query<ListRowsQuery>,
    headers: axum::http::HeaderMap,
) -> Result<Json<ListRowsResponse>, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid_param(&workspace_id_raw)?;
    let table_id = parse_uuid_param(&table_id_raw)?;
    let limit = clamp_limit(query.limit)?;

    let expected_revision = match query.revision.as_deref() {
        Some(rev) if is_valid_revision(rev) => rev.to_string(),
        _ => return Err(TableApiError::InvalidRequest),
    };
    let after = match query.after.as_deref() {
        None => None,
        Some(s) => Some(Uuid::parse_str(s).map_err(|_| TableApiError::InvalidRequest)?),
    };
    let explicit_ids: Option<Vec<Uuid>> = match query.ids.as_deref() {
        None => None,
        Some(raw) => {
            let parts: Vec<&str> = raw.split(',').collect();
            if parts.is_empty() || parts.len() > 100 {
                return Err(TableApiError::InvalidRequest);
            }
            let mut parsed = Vec::with_capacity(parts.len());
            for p in parts {
                parsed.push(Uuid::parse_str(p).map_err(|_| TableApiError::InvalidRequest)?);
            }
            Some(parsed)
        }
    };
    if explicit_ids.is_some() && after.is_some() {
        return Err(TableApiError::InvalidRequest);
    }

    let user_id = user.id.clone();

    let response = run_table_tx(&state, workspace_id, move |tx| {
        Box::pin(async move {
            let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
            require_table_permission(
                tx.tx.client(),
                &tx.schema,
                &actor,
                table_id,
                TablePermission::RowRead,
            )
            .await?;

            let Some(generation) =
                readable_generation(tx.tx.client(), &tx.schema, table_id, false).await?
            else {
                return Err(TableApiError::table_unavailable());
            };
            if generation.revision != expected_revision {
                return Err(TableApiError::generation("stale-generation"));
            }

            let proj = build_record_projection(&generation.definition)?;
            let phys = qualified_table(&tx.schema, &generation.physical_table);

            let (rows, has_more) = if let Some(ids) = explicit_ids {
                let sql =
                    format!("SELECT {proj} FROM {phys} WHERE id = ANY($1::uuid[]) ORDER BY id ASC");
                let rows = tx.tx.client().query(&sql, &[&ids]).await?;
                (rows, false)
            } else {
                let fetch_limit = limit + 1;
                let rows = if let Some(after_id) = after {
                    let sql =
                        format!("SELECT {proj} FROM {phys} WHERE id > $1 ORDER BY id ASC LIMIT $2");
                    tx.tx
                        .client()
                        .query(&sql, &[&after_id, &fetch_limit])
                        .await?
                } else {
                    let sql = format!("SELECT {proj} FROM {phys} ORDER BY id ASC LIMIT $1");
                    tx.tx.client().query(&sql, &[&fetch_limit]).await?
                };
                let has_more = rows.len() as i64 > limit;
                (rows.into_iter().take(limit as usize).collect(), has_more)
            };

            let mut records = Vec::with_capacity(rows.len());
            let mut all_file_ids = Vec::new();
            for row in &rows {
                let rec = decode_logical_record(&generation.definition, row)?;
                all_file_ids.extend(referenced_file_ids_in_values(&rec.values));
                records.push(rec);
            }

            if !all_file_ids.is_empty() {
                let readable =
                    readable_table_files(tx.tx.client(), &tx.schema, &actor, &all_file_ids).await?;
                for rec in &mut records {
                    let ids = referenced_file_ids_in_values(&rec.values);
                    rec.unavailable_file_ids = unavailable_from(&ids, &readable);
                }
            }

            let next_cursor = if has_more {
                records.last().map(|r| r.id.to_string())
            } else {
                None
            };

            Ok(ListRowsResponse {
                revision: generation.revision,
                records,
                next_cursor,
            })
        })
    })
    .await?;

    Ok(Json(response))
}

// ---------------------------------------------------------------------------
// 5. GET /v1/workspaces/{workspaceId}/tables/{tableId}/deleted-rows
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeletedRecordItem {
    id: Uuid,
    deleted_at: Option<String>,
    recoverable_until: Option<String>,
    last_values: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unavailable_file_ids: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeletedRowsResponse {
    records: Vec<DeletedRecordItem>,
    next_cursor: Option<String>,
}

async fn list_deleted_rows(
    State(state): State<AppState>,
    Path((workspace_id_raw, table_id_raw)): Path<(String, String)>,
    Query(query): Query<CursorPageQuery>,
    headers: axum::http::HeaderMap,
) -> Result<Json<DeletedRowsResponse>, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid_param(&workspace_id_raw)?;
    let table_id = parse_uuid_param(&table_id_raw)?;
    let limit = clamp_limit(query.limit)?;
    let after = match query.after.as_deref() {
        None => None,
        Some(s) => Some(Uuid::parse_str(s).map_err(|_| TableApiError::InvalidRequest)?),
    };

    let user_id = user.id.clone();

    let response = run_table_tx(&state, workspace_id, move |tx| {
            Box::pin(async move {
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                require_table_permission(
                    tx.tx.client(),
                    &tx.schema,
                    &actor,
                    table_id,
                    TablePermission::RowRead,
                )
                .await?;
                if readable_generation(tx.tx.client(), &tx.schema, table_id, false)
                    .await?
                    .is_none()
                {
                    return Err(TableApiError::table_unavailable());
                }

                let identities = qualified_table(&tx.schema, "tf_table_identities");
                let history = qualified_table(&tx.schema, "tf_table_row_history");
                let after_clause = if after.is_some() {
                    " AND i.row_id > $2"
                } else {
                    ""
                };
                let limit_param = if after.is_some() { "$3" } else { "$2" };
                let sql = format!(
                    "SELECT i.row_id AS id, \
                     h.created_at AS deleted_at, \
                     h.recoverable_until, \
                     CASE WHEN h.recoverable_until > clock_timestamp() THEN h.before_values ELSE NULL END AS last_values \
                     FROM {identities} i \
                     LEFT JOIN LATERAL ( \
                       SELECT created_at, recoverable_until, before_values \
                       FROM {history} \
                       WHERE table_id = i.table_id AND row_id = i.row_id AND operation = 'delete' \
                       ORDER BY id DESC LIMIT 1 \
                     ) h ON true \
                     WHERE i.table_id = $1 AND NOT i.live{after_clause} \
                     ORDER BY i.row_id ASC \
                     LIMIT {limit_param}"
                );
                let fetch_limit = limit + 1;
                let rows = if let Some(after_id) = after {
                    tx.tx.client()
                        .query(&sql, &[&table_id, &after_id, &fetch_limit])
                        .await?
                } else {
                    tx.tx.client()
                        .query(&sql, &[&table_id, &fetch_limit])
                        .await?
                };
                let has_more = rows.len() as i64 > limit;

                let mut items = Vec::with_capacity(rows.len().min(limit as usize));
                let mut all_file_ids = Vec::new();
                for row in rows.into_iter().take(limit as usize) {
                    let last_values: Option<Value> = row.get("last_values");
                    if let Some(ref lv) = last_values {
                        all_file_ids.extend(referenced_file_ids_in_json(lv));
                    }
                    let deleted_at: Option<DateTime<Utc>> = row.get("deleted_at");
                    let recoverable_until: Option<DateTime<Utc>> = row.get("recoverable_until");
                    items.push(DeletedRecordItem {
                        id: row.get("id"),
                        deleted_at: deleted_at.map(format_iso_ms),
                        recoverable_until: recoverable_until.map(format_iso_ms),
                        last_values,
                        unavailable_file_ids: None,
                    });
                }

                if !all_file_ids.is_empty() {
                    let readable =
                        readable_table_files(tx.tx.client(), &tx.schema, &actor, &all_file_ids)
                            .await?;
                    for item in &mut items {
                        if let Some(ref lv) = item.last_values {
                            let ids = referenced_file_ids_in_json(lv);
                            item.unavailable_file_ids = unavailable_from(&ids, &readable);
                        }
                    }
                }

                let next_cursor = if has_more {
                    items.last().map(|r| r.id.to_string())
                } else {
                    None
                };
                Ok(DeletedRowsResponse {
                    records: items,
                    next_cursor,
                })
            })
        })
        .await?;

    Ok(Json(response))
}

// ---------------------------------------------------------------------------
// 6. GET /v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/history
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RowHistoryEntry {
    id: Uuid,
    action: String,
    actor_kind: String,
    actor_id: String,
    actor_name: Option<String>,
    revision: String,
    created_at: String,
    recoverable_until: Option<String>,
    before_values: Option<Value>,
    values: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unavailable_file_ids: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RowHistoryResponse {
    entries: Vec<RowHistoryEntry>,
    next_cursor: Option<String>,
}

async fn list_row_history(
    State(state): State<AppState>,
    Path((workspace_id_raw, table_id_raw, row_id_raw)): Path<(String, String, String)>,
    Query(query): Query<CursorPageQuery>,
    headers: axum::http::HeaderMap,
) -> Result<Json<RowHistoryResponse>, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid_param(&workspace_id_raw)?;
    let table_id = parse_uuid_param(&table_id_raw)?;
    let row_id = parse_uuid_param(&row_id_raw)?;
    let limit = clamp_limit(query.limit)?;
    let after = match query.after.as_deref() {
        None => None,
        Some(s) => Some(Uuid::parse_str(s).map_err(|_| TableApiError::InvalidRequest)?),
    };

    let user_id = user.id.clone();

    let (mut entries, has_more) = run_table_tx(&state, workspace_id, move |tx| {
            Box::pin(async move {
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                require_table_permission(
                    tx.tx.client(),
                    &tx.schema,
                    &actor,
                    table_id,
                    TablePermission::RowRead,
                )
                .await?;
                if readable_generation(tx.tx.client(), &tx.schema, table_id, false)
                    .await?
                    .is_none()
                {
                    return Err(TableApiError::table_unavailable());
                }

                let history = qualified_table(&tx.schema, "tf_table_row_history");
                let after_clause = if after.is_some() { " AND id < $3" } else { "" };
                let limit_param = if after.is_some() { "$4" } else { "$3" };
                let sql = format!(
                    "SELECT id, operation AS action, \
                     COALESCE(actor->>'kind', 'member') AS actor_kind, \
                     COALESCE(actor->>'id', actor->>'membershipId', '') AS actor_id, \
                     generation_id::text AS revision, created_at, recoverable_until, \
                     CASE WHEN recoverable_until > clock_timestamp() THEN before_values ELSE NULL END AS before_values, \
                     CASE WHEN recoverable_until > clock_timestamp() THEN values ELSE NULL END AS values \
                     FROM {history} \
                     WHERE table_id = $1 AND row_id = $2{after_clause} \
                     ORDER BY id DESC \
                     LIMIT {limit_param}"
                );
                let fetch_limit = limit + 1;
                let rows = if let Some(after_id) = after {
                    tx.tx.client()
                        .query(&sql, &[&table_id, &row_id, &after_id, &fetch_limit])
                        .await?
                } else {
                    tx.tx.client()
                        .query(&sql, &[&table_id, &row_id, &fetch_limit])
                        .await?
                };
                let has_more = rows.len() as i64 > limit;

                let mut entries = Vec::with_capacity(rows.len().min(limit as usize));
                let mut all_file_ids = Vec::new();
                let mut agent_ids: Vec<Uuid> = Vec::new();
                for row in rows.into_iter().take(limit as usize) {
                    let before_values: Option<Value> = row.get("before_values");
                    let values: Option<Value> = row.get("values");
                    if let Some(ref v) = before_values {
                        all_file_ids.extend(referenced_file_ids_in_json(v));
                    }
                    if let Some(ref v) = values {
                        all_file_ids.extend(referenced_file_ids_in_json(v));
                    }
                    let actor_kind: String = row.get("actor_kind");
                    let actor_id: String = row.get("actor_id");
                    if actor_kind == "agent"
                        && let Ok(aid) = Uuid::parse_str(&actor_id)
                        && !agent_ids.contains(&aid)
                    {
                        agent_ids.push(aid);
                    }
                    let created_at: DateTime<Utc> = row.get("created_at");
                    let recoverable_until: Option<DateTime<Utc>> = row.get("recoverable_until");
                    entries.push(RowHistoryEntry {
                        id: row.get("id"),
                        action: row.get("action"),
                        actor_kind,
                        actor_id,
                        actor_name: None,
                        revision: row.get("revision"),
                        created_at: format_iso_ms(created_at),
                        recoverable_until: recoverable_until.map(format_iso_ms),
                        before_values,
                        values,
                        unavailable_file_ids: None,
                    });
                }

                // Resolve readable agent names using definition_grant_predicate.
                if !agent_ids.is_empty() {
                    let agents_rel = qualified_table(&tx.schema, "tf_agents");
                    let pred = definition_grant_predicate(
                        &tx.schema,
                        DefinitionKind::Agent,
                        "a.id",
                        "$2",
                        "'agent.read'",
                    );
                    let agent_sql = format!(
                        "SELECT a.id, COALESCE(a.display_name, '') AS name FROM {agents_rel} a \
                         WHERE a.id = ANY($1::uuid[]) AND ({pred})"
                    );
                    let agent_rows = tx
                        .tx
                        .client()
                        .query(&agent_sql, &[&agent_ids, &actor.membership_id])
                        .await?;
                    let agent_names: HashMap<String, String> = agent_rows
                        .into_iter()
                        .map(|r| (r.get::<_, Uuid>("id").to_string(), r.get::<_, String>("name")))
                        .collect();
                    for entry in &mut entries {
                        if entry.actor_kind == "agent" {
                            entry.actor_name = agent_names.get(&entry.actor_id).cloned();
                        }
                    }
                }

                if !all_file_ids.is_empty() {
                    let readable =
                        readable_table_files(tx.tx.client(), &tx.schema, &actor, &all_file_ids)
                            .await?;
                    for entry in &mut entries {
                        let mut ids = Vec::new();
                        if let Some(ref v) = entry.before_values {
                            ids.extend(referenced_file_ids_in_json(v));
                        }
                        if let Some(ref v) = entry.values {
                            ids.extend(referenced_file_ids_in_json(v));
                        }
                        entry.unavailable_file_ids = unavailable_from(&ids, &readable);
                    }
                }

                Ok((entries, has_more))
            })
        })
        .await?;

    let human_ids: Vec<String> = entries
        .iter()
        .filter(|e| e.actor_kind == "human")
        .map(|e| e.actor_id.clone())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let user_names = resolve_user_names(&state, &human_ids).await?;
    for entry in &mut entries {
        if entry.actor_kind == "human" {
            entry.actor_name = user_names.get(&entry.actor_id).cloned();
        }
    }

    let next_cursor = if has_more {
        entries.last().map(|e| e.id.to_string())
    } else {
        None
    };
    Ok(Json(RowHistoryResponse {
        entries,
        next_cursor,
    }))
}

// ---------------------------------------------------------------------------
// 7. GET /v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/reverse-fields
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReverseFieldItem {
    field_id: Uuid,
    table_id: Uuid,
    label: String,
    cardinality: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReverseFieldsResponse {
    fields: Vec<ReverseFieldItem>,
    next_cursor: Option<Uuid>,
}

async fn list_reverse_fields(
    State(state): State<AppState>,
    Path((workspace_id_raw, table_id_raw, row_id_raw)): Path<(String, String, String)>,
    headers: axum::http::HeaderMap,
) -> Result<Json<ReverseFieldsResponse>, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid_param(&workspace_id_raw)?;
    let table_id = parse_uuid_param(&table_id_raw)?;
    let _row_id = parse_uuid_param(&row_id_raw)?;
    let user_id = user.id.clone();

    let fields = run_table_tx(&state, workspace_id, move |tx| {
        Box::pin(async move {
            let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
            require_table_permission(
                tx.tx.client(),
                &tx.schema,
                &actor,
                table_id,
                TablePermission::RowRead,
            )
            .await?;
            if readable_generation(tx.tx.client(), &tx.schema, table_id, false)
                .await?
                .is_none()
            {
                return Err(TableApiError::table_unavailable());
            }

            let rev_rel = qualified_table(&tx.schema, "tf_table_reverse_fields");
            let sql = format!(
                "SELECT field_id, label, source_table, cardinality \
                     FROM {rev_rel} \
                     WHERE target_table = $1 \
                     ORDER BY field_id ASC"
            );
            let rows = tx.tx.client().query(&sql, &[&table_id]).await?;
            let mut fields = Vec::new();
            for row in rows {
                let source_table_id: Uuid = row.get("source_table");
                if !can_access_table(
                    tx.tx.client(),
                    &tx.schema,
                    &actor,
                    source_table_id,
                    TablePermission::RowRead,
                )
                .await?
                {
                    continue;
                }
                fields.push(ReverseFieldItem {
                    field_id: row.get("field_id"),
                    table_id: source_table_id,
                    label: row.get("label"),
                    cardinality: row.get("cardinality"),
                });
            }
            Ok(fields)
        })
    })
    .await?;

    Ok(Json(ReverseFieldsResponse {
        fields,
        next_cursor: None,
    }))
}

// ---------------------------------------------------------------------------
// 8. GET /v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/reverse/{fieldId}
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReverseLinksResponse {
    kind: &'static str,
    table_id: Uuid,
    cardinality: String,
    record_ids: Vec<Uuid>,
    next_cursor: Option<String>,
}

async fn list_reverse_links(
    State(state): State<AppState>,
    Path((workspace_id_raw, table_id_raw, row_id_raw, field_id_raw)): Path<(
        String,
        String,
        String,
        String,
    )>,
    Query(query): Query<CursorPageQuery>,
    headers: axum::http::HeaderMap,
) -> Result<Json<ReverseLinksResponse>, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid_param(&workspace_id_raw)?;
    let table_id = parse_uuid_param(&table_id_raw)?;
    let row_id = parse_uuid_param(&row_id_raw)?;
    let reverse_field_id = parse_uuid_param(&field_id_raw)?;
    let limit = clamp_limit(query.limit)?;
    let after = match query.after.as_deref() {
        None => None,
        Some(s) => Some(Uuid::parse_str(s).map_err(|_| TableApiError::InvalidRequest)?),
    };
    let user_id = user.id.clone();

    let response = run_table_tx(&state, workspace_id, move |tx| {
            Box::pin(async move {
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                require_table_permission(
                    tx.tx.client(),
                    &tx.schema,
                    &actor,
                    table_id,
                    TablePermission::RowRead,
                )
                .await?;

                let rev_rel = qualified_table(&tx.schema, "tf_table_reverse_fields");
                let lookup_sql = format!(
                    "SELECT source_table, source_field, cardinality \
                     FROM {rev_rel} \
                     WHERE target_table = $1 AND field_id = $2"
                );
                let Some(rev_row) = tx
                    .tx
                    .client()
                    .query_opt(&lookup_sql, &[&table_id, &reverse_field_id])
                    .await?
                else {
                    return Err(TableApiError::table_unavailable());
                };
                let source_table_id: Uuid = rev_row.get("source_table");
                let source_field_id: Uuid = rev_row.get("source_field");
                let cardinality: String = rev_row.get("cardinality");

                lock_catalogs(
                    tx.tx.client(),
                    &tx.schema,
                    &[table_id, source_table_id],
                    "FOR KEY SHARE",
                )
                .await?;
                require_table_permission(
                    tx.tx.client(),
                    &tx.schema,
                    &actor,
                    source_table_id,
                    TablePermission::RowRead,
                )
                .await?;
                if readable_generation(tx.tx.client(), &tx.schema, table_id, false)
                    .await?
                    .is_none()
                    || readable_generation(tx.tx.client(), &tx.schema, source_table_id, false)
                        .await?
                        .is_none()
                {
                    return Err(TableApiError::table_unavailable());
                }

                let links_rel = qualified_table(&tx.schema, "tf_table_links");
                let after_clause = if after.is_some() {
                    " AND source_row_id > $4"
                } else {
                    ""
                };
                let limit_param = if after.is_some() { "$5" } else { "$4" };
                let sql = format!(
                    "SELECT source_row_id \
                     FROM {links_rel} \
                     WHERE source_table_id = $1 AND source_field_id = $2 AND target_row_id = $3{after_clause} \
                     ORDER BY source_row_id ASC \
                     LIMIT {limit_param}"
                );
                let fetch_limit = limit + 1;
                let rows = if let Some(after_id) = after {
                    tx.tx.client()
                        .query(
                            &sql,
                            &[
                                &source_table_id,
                                &source_field_id,
                                &row_id,
                                &after_id,
                                &fetch_limit,
                            ],
                        )
                        .await?
                } else {
                    tx.tx.client()
                        .query(
                            &sql,
                            &[&source_table_id, &source_field_id, &row_id, &fetch_limit],
                        )
                        .await?
                };
                let has_more = rows.len() as i64 > limit;
                let record_ids: Vec<Uuid> = rows
                    .into_iter()
                    .take(limit as usize)
                    .map(|r| r.get("source_row_id"))
                    .collect();
                let next_cursor = if has_more {
                    record_ids.last().map(ToString::to_string)
                } else {
                    None
                };
                Ok(ReverseLinksResponse {
                    kind: "relationship",
                    table_id: source_table_id,
                    cardinality,
                    record_ids,
                    next_cursor,
                })
            })
        })
        .await?;

    Ok(Json(response))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_exclude_system_values() {
        assert_eq!(parse_exclude_system(None).unwrap(), Vec::<&str>::new());
        assert_eq!(parse_exclude_system(Some("tasks")).unwrap(), vec!["tasks"]);
        assert_eq!(
            parse_exclude_system(Some("tasks,workspace-members")).unwrap(),
            vec!["tasks", "workspace-members"]
        );
        assert!(parse_exclude_system(Some("unknown")).is_err());
    }

    #[test]
    fn clamps_limit_bounds() {
        assert_eq!(clamp_limit(None).unwrap(), 50);
        assert_eq!(clamp_limit(Some(1)).unwrap(), 1);
        assert_eq!(clamp_limit(Some(100)).unwrap(), 100);
        assert!(clamp_limit(Some(0)).is_err());
        assert!(clamp_limit(Some(101)).is_err());
    }
}
