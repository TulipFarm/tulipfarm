//! Table query & reference-lookup endpoints (Wave 2c-2):
//! - `GET  /v1/workspaces/{workspaceId}/tables/{tableId}/rows/page`
//! - `GET  /v1/workspaces/{workspaceId}/tables/{tableId}/query-capabilities`
//! - `POST /v1/workspaces/{workspaceId}/tables/{tableId}/query/validate`
//! - `POST /v1/workspaces/{workspaceId}/tables/{tableId}/query`
//! - `GET  /v1/workspaces/{workspaceId}/tables/{tableId}/query/references`

use std::collections::{BTreeMap, HashMap};

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router, middleware};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_postgres::GenericClient;
use tokio_postgres::types::ToSql;
use tulipfarm_access::{
    LockMode, TablePermission, lock_authorization, qualified_table, quote_ident,
    require_table_permission, resolve_human,
};
use tulipfarm_tables::definition::{FieldDefinition, FieldSpec, RelationshipCardinality};
use tulipfarm_tables::query::{
    GroupKind, MetricFunction, QueryIssue, QueryMetric, QueryNode, QueryOp, QuerySort, RuleTag,
    SORT_KEYS_LIMIT, SortDirection, TableQuery, TableRowsQuery, TableSummaryQuery, decode_cursor,
    emit_rsql, encode_cursor, field_column, is_scalar_kind, order_expression, parse_rsql,
    query_capabilities, query_digest, validate_query_node,
};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::extract_user;
use crate::governance::governance_origin_guard;
use crate::tables_store::{
    LIST_PAGE_COUNT_LIMIT, LogicalRecord, TableApiError, TableGeneration, build_record_projection,
    decode_logical_record, is_valid_revision, like_pattern, load_system_table_ids, lock_catalogs,
    readable_generation,
};

pub fn router(state: AppState) -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/page",
            get(list_rows_page),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/query-capabilities",
            get(get_query_capabilities),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/query/validate",
            post(validate_query),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/query",
            post(run_query),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/query/references",
            get(list_query_references),
        )
        .layer(middleware::from_fn_with_state(
            state,
            governance_origin_guard,
        ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RowsPageQuery {
    revision: Option<String>,
    after: Option<String>,
    limit: Option<i64>,
    search: Option<String>,
    sort: Option<String>,
    direction: Option<String>,
    filters: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SimpleFilter {
    field_id: String,
    op: String,
    value: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct PageCursor {
    #[serde(default)]
    key: Option<String>,
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryBody {
    revision: String,
    request: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReferencesQuery {
    field_id: String,
    search: Option<String>,
    ids: Option<String>,
    limit: Option<i64>,
}

struct SqlParams {
    values: Vec<Box<dyn ToSql + Sync + Send>>,
}

impl SqlParams {
    fn new() -> Self {
        Self { values: Vec::new() }
    }

    fn push<T: ToSql + Sync + Send + 'static>(&mut self, value: T) -> String {
        self.values.push(Box::new(value));
        format!("${}", self.values.len())
    }

    fn as_slice(&self) -> Vec<&(dyn ToSql + Sync)> {
        self.values
            .iter()
            .map(|b| &**b as &(dyn ToSql + Sync))
            .collect()
    }
}

async fn set_query_timeouts<C: GenericClient>(client: &C) -> Result<(), TableApiError> {
    client
        .batch_execute("SET LOCAL statement_timeout = '2s'; SET LOCAL lock_timeout = '250ms'")
        .await?;
    Ok(())
}

fn compile_search_clause(
    definition: &tulipfarm_tables::definition::TableDefinition,
    search: &str,
    params: &mut SqlParams,
) -> String {
    let text_cols: Vec<String> = definition
        .fields
        .iter()
        .filter(|f| matches!(f.spec, FieldSpec::Text { .. }))
        .map(|f| field_column(&f.id))
        .collect();
    if text_cols.is_empty() {
        return "FALSE".to_string();
    }
    let pat = params.push(like_pattern(search));
    let parts: Vec<String> = text_cols
        .into_iter()
        .map(|col| format!("{col} ILIKE {pat} ESCAPE '\\'"))
        .collect();
    format!("({})", parts.join(" OR "))
}

fn compile_rule_sql(
    field: &FieldDefinition,
    op: QueryOp,
    values: &[String],
    params: &mut SqlParams,
    current_member_id: Option<Uuid>,
    current_member_row_id: Option<Uuid>,
) -> Result<String, TableApiError> {
    let col = field_column(&field.id);
    match op {
        QueryOp::Empty => {
            if matches!(
                field.spec,
                FieldSpec::MultiSelect { .. }
                    | FieldSpec::Relationship {
                        cardinality: RelationshipCardinality::Many,
                        ..
                    }
                    | FieldSpec::File { multiple: true, .. }
            ) {
                Ok(format!("({col} IS NULL OR cardinality({col}) = 0)"))
            } else {
                Ok(format!("{col} IS NULL"))
            }
        }
        QueryOp::NotEmpty => {
            if matches!(
                field.spec,
                FieldSpec::MultiSelect { .. }
                    | FieldSpec::Relationship {
                        cardinality: RelationshipCardinality::Many,
                        ..
                    }
                    | FieldSpec::File { multiple: true, .. }
            ) {
                Ok(format!("({col} IS NOT NULL AND cardinality({col}) > 0)"))
            } else {
                Ok(format!("{col} IS NOT NULL"))
            }
        }
        QueryOp::IsPerson => Ok(format!("{col} LIKE 'member:%'")),
        QueryOp::IsAgent => Ok(format!("{col} LIKE 'agent:%'")),
        QueryOp::IsMe => match &field.spec {
            FieldSpec::Actor { .. } => {
                let Some(mid) = current_member_id else {
                    return Ok("FALSE".into());
                };
                let p = params.push(format!("member:{mid}"));
                Ok(format!("{col} = {p}"))
            }
            FieldSpec::Relationship { cardinality, .. } => {
                let Some(row_id) = current_member_row_id else {
                    return Ok("FALSE".into());
                };
                let p = params.push(row_id);
                if *cardinality == RelationshipCardinality::Many {
                    Ok(format!("{p} = ANY({col})"))
                } else {
                    Ok(format!("{col} = {p}"))
                }
            }
            _ => Ok("FALSE".into()),
        },
        QueryOp::Contains => {
            let v = values.first().map(String::as_str).unwrap_or("");
            let p = params.push(like_pattern(v));
            Ok(format!("{col} ILIKE {p} ESCAPE '\\'"))
        }
        QueryOp::In | QueryOp::Out => {
            let negate = op == QueryOp::Out;
            let expr = match &field.spec {
                FieldSpec::Text { .. } | FieldSpec::Actor { .. } => {
                    let p = params.push(values.to_vec());
                    format!("{col} = ANY({p}::text[])")
                }
                FieldSpec::Numeric { .. } => {
                    let p = params.push(values.to_vec());
                    format!("{col}::text = ANY({p}::text[])")
                }
                FieldSpec::Date {} => {
                    let p = params.push(values.to_vec());
                    format!("{col}::text = ANY({p}::text[])")
                }
                FieldSpec::Timestamp {} => {
                    let p = params.push(values.to_vec());
                    format!("{col} = ANY({p}::timestamptz[])")
                }
                FieldSpec::SingleSelect { .. }
                | FieldSpec::Relationship {
                    cardinality: RelationshipCardinality::One,
                    ..
                } => {
                    let uuids: Vec<Uuid> = values
                        .iter()
                        .filter_map(|s| Uuid::parse_str(s).ok())
                        .collect();
                    let p = params.push(uuids);
                    format!("{col} = ANY({p}::uuid[])")
                }
                FieldSpec::MultiSelect { .. }
                | FieldSpec::Relationship {
                    cardinality: RelationshipCardinality::Many,
                    ..
                } => {
                    let uuids: Vec<Uuid> = values
                        .iter()
                        .filter_map(|s| Uuid::parse_str(s).ok())
                        .collect();
                    let p = params.push(uuids);
                    format!("{col} && {p}::uuid[]")
                }
                _ => "FALSE".into(),
            };
            if negate {
                Ok(format!("({col} IS NULL OR NOT ({expr}))"))
            } else {
                Ok(expr)
            }
        }
        QueryOp::Eq | QueryOp::Ne | QueryOp::Lt | QueryOp::Lte | QueryOp::Gt | QueryOp::Gte => {
            let sql_op = match op {
                QueryOp::Eq => "=",
                QueryOp::Ne => "<>",
                QueryOp::Lt => "<",
                QueryOp::Lte => "<=",
                QueryOp::Gt => ">",
                QueryOp::Gte => ">=",
                _ => unreachable!(),
            };
            let v = values.first().map(String::as_str).unwrap_or("");
            let cmp = match &field.spec {
                FieldSpec::Text { .. } | FieldSpec::Actor { .. } => {
                    let p = params.push(v.to_string());
                    format!("{col} {sql_op} {p}")
                }
                FieldSpec::Numeric { .. } => {
                    let p = params.push(v.to_string());
                    format!("{col} {sql_op} ({p}::text)::numeric")
                }
                FieldSpec::Boolean {} => {
                    let b = v == "true";
                    let p = params.push(b);
                    format!("{col} {sql_op} {p}")
                }
                FieldSpec::Date {} => {
                    let p = params.push(v.to_string());
                    format!("{col} {sql_op} ({p}::text)::date")
                }
                FieldSpec::Timestamp {} => {
                    let p = params.push(v.to_string());
                    format!("{col} {sql_op} ({p}::text)::timestamptz")
                }
                FieldSpec::SingleSelect { .. }
                | FieldSpec::Relationship {
                    cardinality: RelationshipCardinality::One,
                    ..
                } => {
                    let u = Uuid::parse_str(v).map_err(|_| TableApiError::InvalidRequest)?;
                    let p = params.push(u);
                    format!("{col} {sql_op} {p}")
                }
                _ => "FALSE".into(),
            };
            if op == QueryOp::Ne {
                Ok(format!("({col} IS NULL OR {cmp})"))
            } else {
                Ok(cmp)
            }
        }
    }
}

fn compile_where_node(
    definition: &tulipfarm_tables::definition::TableDefinition,
    node: &QueryNode,
    params: &mut SqlParams,
    current_member_id: Option<Uuid>,
    current_member_row_id: Option<Uuid>,
) -> Result<String, TableApiError> {
    match node {
        QueryNode::Rule {
            field_id,
            op,
            values,
            ..
        } => {
            let field = definition
                .fields
                .iter()
                .find(|f| f.id == *field_id)
                .ok_or(TableApiError::InvalidRequest)?;
            compile_rule_sql(
                field,
                *op,
                values,
                params,
                current_member_id,
                current_member_row_id,
            )
        }
        QueryNode::Group { kind, nodes } => {
            if nodes.is_empty() {
                return Ok("TRUE".into());
            }
            let joiner = match kind {
                GroupKind::All => " AND ",
                GroupKind::Any => " OR ",
            };
            let mut parts = Vec::with_capacity(nodes.len());
            for child in nodes {
                parts.push(compile_where_node(
                    definition,
                    child,
                    params,
                    current_member_id,
                    current_member_row_id,
                )?);
            }
            Ok(format!("({})", parts.join(joiner)))
        }
    }
}

fn normalize_request(
    definition: &tulipfarm_tables::definition::TableDefinition,
    request: &Value,
) -> Result<(TableQuery, String), Vec<QueryIssue>> {
    let obj = request.as_object().ok_or_else(|| {
        vec![QueryIssue {
            code: "syntax".into(),
            message: "Query request must be an object.".into(),
            selector: None,
            value: None,
            position: None,
            field_id: None,
        }]
    })?;

    if let Some(rsql_val) = obj.get("rsql") {
        let rsql_str = rsql_val.as_str().ok_or_else(|| {
            vec![QueryIssue {
                code: "syntax".into(),
                message: "`rsql` must be a string.".into(),
                selector: None,
                value: None,
                position: None,
                field_id: None,
            }]
        })?;
        let parsed_where = parse_rsql(definition, rsql_str)?;
        if let Some(ref w) = parsed_where {
            let mut counts = (0, 0);
            validate_query_node(definition, w, 1, &mut counts)?;
        }
        let opts = obj.get("options").and_then(Value::as_object);
        let mode = opts
            .and_then(|o| o.get("mode"))
            .and_then(Value::as_str)
            .unwrap_or("rows");
        let search = opts
            .and_then(|o| o.get("search"))
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let after = opts
            .and_then(|o| o.get("after"))
            .and_then(Value::as_str)
            .map(String::from);
        let limit = opts
            .and_then(|o| o.get("limit"))
            .and_then(Value::as_u64)
            .map(|n| (n as usize).clamp(1, 100))
            .unwrap_or(50);

        let query = if mode == "summary" {
            let group_by: Vec<String> = opts
                .and_then(|o| o.get("groupBy"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            let metrics: Vec<QueryMetric> = opts
                .and_then(|o| o.get("metrics"))
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_else(|| {
                    vec![QueryMetric {
                        r#fn: MetricFunction::Count,
                        field_id: None,
                    }]
                });
            TableQuery::Summary(TableSummaryQuery {
                version: 2,
                mode: "summary".into(),
                r#where: parsed_where,
                search,
                after,
                group_by,
                metrics,
                order: opts
                    .and_then(|o| o.get("order"))
                    .and_then(|v| serde_json::from_value(v.clone()).ok()),
                limit,
            })
        } else {
            let sort: Vec<QuerySort> = opts
                .and_then(|o| o.get("sort"))
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let select: Option<Vec<String>> = opts
                .and_then(|o| o.get("select"))
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            TableQuery::Rows(TableRowsQuery {
                version: 2,
                mode: "rows".into(),
                r#where: parsed_where,
                search,
                after,
                select,
                sort,
                limit,
            })
        };
        let canonical = emit_rsql(definition, query.r#where());
        return Ok((query, canonical));
    }

    let raw_query = obj.get("query").unwrap_or(request);
    let mode = raw_query
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("rows");
    let query = if mode == "summary" {
        let q: TableSummaryQuery = serde_json::from_value(raw_query.clone()).map_err(|e| {
            vec![QueryIssue {
                code: "syntax".into(),
                message: format!("Invalid summary query: {e}"),
                selector: None,
                value: None,
                position: None,
                field_id: None,
            }]
        })?;
        if let Some(ref w) = q.r#where {
            let mut counts = (0, 0);
            validate_query_node(definition, w, 1, &mut counts)?;
        }
        TableQuery::Summary(q)
    } else {
        let mut q: TableRowsQuery = serde_json::from_value(raw_query.clone()).map_err(|e| {
            vec![QueryIssue {
                code: "syntax".into(),
                message: format!("Invalid rows query: {e}"),
                selector: None,
                value: None,
                position: None,
                field_id: None,
            }]
        })?;
        q.limit = q.limit.clamp(1, 100);
        if q.sort.len() > SORT_KEYS_LIMIT {
            return Err(vec![QueryIssue {
                code: "too-many-sort-keys".into(),
                message: format!("Sort exceeds {SORT_KEYS_LIMIT} keys."),
                selector: None,
                value: None,
                position: None,
                field_id: None,
            }]);
        }
        if let Some(ref w) = q.r#where {
            let mut counts = (0, 0);
            validate_query_node(definition, w, 1, &mut counts)?;
        }
        TableQuery::Rows(q)
    };
    let canonical = emit_rsql(definition, query.r#where());
    Ok((query, canonical))
}

async fn current_member_row_id<C: GenericClient>(
    client: &C,
    schema: &str,
    member_table_id: Option<Uuid>,
    membership_id: Uuid,
) -> Result<Option<Uuid>, TableApiError> {
    let Some(table_id) = member_table_id else {
        return Ok(None);
    };
    let rel = qualified_table(schema, "tf_workspace_member_accounts");
    let sql = format!("SELECT member_id FROM {rel} WHERE table_id = $1 AND membership_id = $2");
    Ok(client
        .query_opt(&sql, &[&table_id, &membership_id])
        .await?
        .map(|r| r.get("member_id")))
}

async fn list_rows_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(Uuid, Uuid)>,
    Query(query): Query<RowsPageQuery>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let limit = query.limit.unwrap_or(50).clamp(1, 100);
    if let Some(ref rev) = query.revision
        && !is_valid_revision(rev)
    {
        return Err(TableApiError::InvalidRequest);
    }
    let direction = match query.direction.as_deref() {
        None | Some("asc") => SortDirection::Asc,
        Some("desc") => SortDirection::Desc,
        _ => return Err(TableApiError::InvalidRequest),
    };
    let parsed_filters: Vec<SimpleFilter> = if let Some(ref raw) = query.filters {
        if raw.len() > 4000 {
            return Err(TableApiError::InvalidRequest);
        }
        serde_json::from_str(raw).map_err(|_| TableApiError::InvalidRequest)?
    } else {
        Vec::new()
    };

    let result = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable("workspace-storage-unavailable"))?
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    require_table_permission(client, &tx.schema, &actor, table_id, TablePermission::RowRead).await?;
                    lock_catalogs(client, &tx.schema, &[table_id], "FOR KEY SHARE").await?;
                    let generation = readable_generation(client, &tx.schema, table_id, false)
                        .await?
                        .ok_or_else(TableApiError::table_unavailable)?;
                    if let Some(ref rev) = query.revision
                        && generation.revision != *rev
                    {
                        return Err(TableApiError::generation("stale-revision"));
                    }

                    let system = load_system_table_ids(client, &tx.schema).await?;
                    let member_row = current_member_row_id(
                        client,
                        &tx.schema,
                        system.workspace_members,
                        actor.membership_id,
                    )
                    .await?;

                    let mut params = SqlParams::new();
                    let mut clauses = Vec::new();
                    if let Some(ref search) = query.search {
                        let trimmed = search.trim();
                        if !trimmed.is_empty() {
                            clauses.push(compile_search_clause(
                                &generation.definition,
                                trimmed,
                                &mut params,
                            ));
                        }
                    }
                    for f in &parsed_filters {
                        let field = generation
                            .definition
                            .fields
                            .iter()
                            .find(|fd| fd.id == f.field_id)
                            .ok_or(TableApiError::InvalidRequest)?;
                        let op = match f.op.as_str() {
                            "eq" => QueryOp::Eq,
                            "neq" | "ne" => QueryOp::Ne,
                            "contains" => QueryOp::Contains,
                            "empty" => QueryOp::Empty,
                            "not-empty" => QueryOp::NotEmpty,
                            "lt" => QueryOp::Lt,
                            "lte" => QueryOp::Lte,
                            "gt" => QueryOp::Gt,
                            "gte" => QueryOp::Gte,
                            "in" => QueryOp::In,
                            "out" => QueryOp::Out,
                            "is-me" => QueryOp::IsMe,
                            _ => return Err(TableApiError::InvalidRequest),
                        };
                        let vals = f.value.clone().map(|v| vec![v]).unwrap_or_default();
                        clauses.push(compile_rule_sql(
                            field,
                            op,
                            &vals,
                            &mut params,
                            Some(actor.membership_id),
                            member_row,
                        )?);
                    }

                    let where_sql = if clauses.is_empty() {
                        String::new()
                    } else {
                        format!(" WHERE {}", clauses.join(" AND "))
                    };
                    let phys = qualified_table(&tx.schema, &generation.physical_table);

                    // Bounded count (up to LIST_PAGE_COUNT_LIMIT).
                    let count_sql = format!(
                        "SELECT count(*)::bigint AS c FROM (SELECT 1 FROM {phys}{where_sql} LIMIT {LIST_PAGE_COUNT_LIMIT}) s"
                    );
                    let p_refs = params.as_slice();
                    let total: i64 = client.query_one(&count_sql, &p_refs).await?.get("c");

                    // Apply sort + cursor pagination.
                    let sort_field = if let Some(ref sort_id) = query.sort {
                        let f = generation
                            .definition
                            .fields
                            .iter()
                            .find(|fd| fd.id == *sort_id)
                            .ok_or(TableApiError::InvalidRequest)?;
                        if !is_scalar_kind(&f.spec) {
                            return Err(TableApiError::InvalidRequest);
                        }
                        Some(f)
                    } else {
                        None
                    };

                    if let Some(ref after) = query.after {
                        let cursor: PageCursor = decode_cursor(after)
                            .map_err(|_| TableApiError::InvalidRequest)?;
                        let cursor_id = Uuid::parse_str(&cursor.id)
                            .map_err(|_| TableApiError::InvalidRequest)?;
                        let cmp = if direction == SortDirection::Asc {
                            ">"
                        } else {
                            "<"
                        };
                        if let Some(sf) = sort_field {
                            let (expr, cast, _) = order_expression(sf);
                            let id_p = params.push(cursor_id);
                            if let Some(k) = cursor.key {
                                let kp = params.push(k);
                                clauses.push(format!(
                                    "(({expr} {cmp} ({kp}::text)::{cast}) OR ({expr} = ({kp}::text)::{cast} AND id {cmp} {id_p}) OR {expr} IS NULL)"
                                ));
                            } else {
                                clauses.push(format!("({expr} IS NULL AND id {cmp} {id_p})"));
                            }
                        } else {
                            let id_p = params.push(cursor_id);
                            clauses.push(format!("id > {id_p}"));
                        }
                    }

                    let page_where = if clauses.is_empty() {
                        String::new()
                    } else {
                        format!(" WHERE {}", clauses.join(" AND "))
                    };
                    let proj = build_record_projection(&generation.definition)?;
                    let (extra_col, order_by) = if let Some(sf) = sort_field {
                        let (expr, _, key_expr) = order_expression(sf);
                        let dir = direction.sql();
                        (
                            format!(", {key_expr} AS _sort_key"),
                            format!("{expr} {dir} NULLS LAST, id {dir}"),
                        )
                    } else {
                        (", NULL::text AS _sort_key".to_string(), "id ASC".to_string())
                    };
                    let fetch_limit = limit + 1;
                    let page_sql = format!(
                        "SELECT {proj}{extra_col} FROM {phys}{page_where} ORDER BY {order_by} LIMIT {fetch_limit}"
                    );
                    let p_refs = params.as_slice();
                    let rows = client.query(&page_sql, &p_refs).await?;
                    let has_more = rows.len() > limit as usize;
                    let page_rows = if has_more {
                        &rows[..limit as usize]
                    } else {
                        &rows[..]
                    };
                    let mut records = Vec::with_capacity(page_rows.len());
                    let mut last_key: Option<String> = None;
                    let mut last_id: Option<Uuid> = None;
                    for row in page_rows {
                        last_key = row.get("_sort_key");
                        let rec = decode_logical_record(&generation.definition, row)?;
                        last_id = Some(rec.id);
                        records.push(rec);
                    }
                    let next_cursor = if has_more {
                        last_id.map(|id| {
                            encode_cursor(&PageCursor {
                                key: last_key,
                                id: id.to_string(),
                            })
                        })
                    } else {
                        None
                    };
                    Ok(json!({
                        "records": records,
                        "total": total,
                        "nextCursor": next_cursor,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

async fn get_query_capabilities(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(Uuid, Uuid)>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let result = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    require_table_permission(
                        client,
                        &tx.schema,
                        &actor,
                        table_id,
                        TablePermission::RowRead,
                    )
                    .await?;
                    lock_catalogs(client, &tx.schema, &[table_id], "FOR KEY SHARE").await?;
                    let generation = readable_generation(client, &tx.schema, table_id, false)
                        .await?
                        .ok_or_else(TableApiError::table_unavailable)?;
                    let system = load_system_table_ids(client, &tx.schema).await?;
                    let member_id_str = system.workspace_members.map(|u| u.to_string());
                    let caps = query_capabilities(&generation.definition, member_id_str.as_deref());
                    Ok::<_, TableApiError>(json!({
                        "tableId": generation.table_id,
                        "revision": generation.revision,
                        "fields": caps.fields,
                        "limits": caps.limits,
                        "rsqlOperators": caps.rsql_operators,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn validate_query(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<QueryBody>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    if !is_valid_revision(&body.revision) {
        return Err(TableApiError::InvalidRequest);
    }
    let result = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    require_table_permission(
                        client,
                        &tx.schema,
                        &actor,
                        table_id,
                        TablePermission::RowRead,
                    )
                    .await?;
                    lock_catalogs(client, &tx.schema, &[table_id], "FOR KEY SHARE").await?;
                    let generation = readable_generation(client, &tx.schema, table_id, false)
                        .await?
                        .ok_or_else(TableApiError::table_unavailable)?;
                    if generation.revision != body.revision {
                        return Err(TableApiError::generation("stale-revision"));
                    }
                    let (query, rsql) = normalize_request(&generation.definition, &body.request)
                        .map_err(TableApiError::QueryInvalid)?;
                    Ok(json!({
                        "query": query,
                        "rsql": rsql,
                        "references": [],
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn run_query(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<QueryBody>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    if !is_valid_revision(&body.revision) {
        return Err(TableApiError::InvalidRequest);
    }
    let result = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable(
            "workspace-storage-unavailable",
        ))?
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    require_table_permission(
                        client,
                        &tx.schema,
                        &actor,
                        table_id,
                        TablePermission::RowRead,
                    )
                    .await?;
                    lock_catalogs(client, &tx.schema, &[table_id], "FOR KEY SHARE").await?;
                    let generation = readable_generation(client, &tx.schema, table_id, false)
                        .await?
                        .ok_or_else(TableApiError::table_unavailable)?;
                    if generation.revision != body.revision {
                        return Err(TableApiError::generation("stale-revision"));
                    }
                    let (query, rsql) = normalize_request(&generation.definition, &body.request)
                        .map_err(TableApiError::QueryInvalid)?;
                    let system = load_system_table_ids(client, &tx.schema).await?;
                    let member_row = current_member_row_id(
                        client,
                        &tx.schema,
                        system.workspace_members,
                        actor.membership_id,
                    )
                    .await?;

                    set_query_timeouts(client).await?;
                    let digest = query_digest(
                        generation.table_id,
                        &generation.revision,
                        &query,
                        Some(&actor.membership_id.to_string()),
                    );

                    match &query {
                        TableQuery::Rows(rows_q) => {
                            let page = execute_rows_query(
                                client,
                                &tx.schema,
                                &generation,
                                rows_q,
                                &digest,
                                actor.membership_id,
                                member_row,
                            )
                            .await?;
                            Ok(json!({
                                "mode": "rows",
                                "query": query,
                                "rsql": rsql,
                                "references": [],
                                "records": page.0,
                                "total": page.1,
                                "nextCursor": page.2,
                            }))
                        }
                        TableQuery::Summary(sum_q) => {
                            let page = execute_summary_query(
                                client,
                                &tx.schema,
                                &generation,
                                sum_q,
                                actor.membership_id,
                                member_row,
                            )
                            .await?;
                            Ok(json!({
                                "mode": "summary",
                                "query": query,
                                "rsql": rsql,
                                "references": [],
                                "groups": page.0,
                                "totalRows": page.1,
                                "nextCursor": Value::Null,
                            }))
                        }
                    }
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn execute_rows_query<C: GenericClient>(
    client: &C,
    schema: &str,
    generation: &TableGeneration,
    q: &TableRowsQuery,
    _digest: &str,
    member_id: Uuid,
    member_row: Option<Uuid>,
) -> Result<(Vec<LogicalRecord>, i64, Option<String>), TableApiError> {
    let mut params = SqlParams::new();
    let mut clauses = Vec::new();
    if let Some(ref w) = q.r#where {
        clauses.push(compile_where_node(
            &generation.definition,
            w,
            &mut params,
            Some(member_id),
            member_row,
        )?);
    }
    if let Some(ref search) = q.search {
        let trimmed = search.trim();
        if !trimmed.is_empty() {
            clauses.push(compile_search_clause(
                &generation.definition,
                trimmed,
                &mut params,
            ));
        }
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };
    let phys = qualified_table(schema, &generation.physical_table);
    let count_sql = format!(
        "SELECT count(*)::bigint AS c FROM (SELECT 1 FROM {phys}{where_sql} LIMIT {LIST_PAGE_COUNT_LIMIT}) s"
    );
    let p_refs = params.as_slice();
    let total: i64 = client.query_one(&count_sql, &p_refs).await?.get("c");

    let mut order_parts = Vec::new();
    for s in &q.sort {
        let field = generation
            .definition
            .fields
            .iter()
            .find(|f| f.id == s.field_id)
            .ok_or(TableApiError::InvalidRequest)?;
        let (expr, _, _) = order_expression(field);
        order_parts.push(format!("{expr} {} NULLS LAST", s.direction.sql()));
    }
    order_parts.push("id ASC".into());
    let proj = build_record_projection(&generation.definition)?;
    let fetch_limit = (q.limit.clamp(1, 100) + 1) as i64;
    let page_sql = format!(
        "SELECT {proj} FROM {phys}{where_sql} ORDER BY {} LIMIT {fetch_limit}",
        order_parts.join(", ")
    );
    let p_refs = params.as_slice();
    let rows = client.query(&page_sql, &p_refs).await?;
    let has_more = rows.len() > q.limit;
    let slice = if has_more {
        &rows[..q.limit]
    } else {
        &rows[..]
    };
    let mut records = Vec::with_capacity(slice.len());
    for row in slice {
        records.push(decode_logical_record(&generation.definition, row)?);
    }
    let next_cursor = if has_more {
        records.last().map(|r| {
            encode_cursor(&PageCursor {
                key: None,
                id: r.id.to_string(),
            })
        })
    } else {
        None
    };
    Ok((records, total, next_cursor))
}

async fn execute_summary_query<C: GenericClient>(
    client: &C,
    schema: &str,
    generation: &TableGeneration,
    q: &TableSummaryQuery,
    member_id: Uuid,
    member_row: Option<Uuid>,
) -> Result<(Vec<Value>, i64), TableApiError> {
    let mut params = SqlParams::new();
    let mut clauses = Vec::new();
    if let Some(ref w) = q.r#where {
        clauses.push(compile_where_node(
            &generation.definition,
            w,
            &mut params,
            Some(member_id),
            member_row,
        )?);
    }
    if let Some(ref search) = q.search {
        let trimmed = search.trim();
        if !trimmed.is_empty() {
            clauses.push(compile_search_clause(
                &generation.definition,
                trimmed,
                &mut params,
            ));
        }
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };
    let phys = qualified_table(schema, &generation.physical_table);
    let count_sql = format!("SELECT count(*)::bigint AS c FROM {phys}{where_sql}");
    let p_refs = params.as_slice();
    let total_rows: i64 = client.query_one(&count_sql, &p_refs).await?.get("c");

    let mut select_cols = Vec::new();
    let mut group_cols = Vec::new();
    for (idx, fid) in q.group_by.iter().enumerate() {
        let col = field_column(fid);
        select_cols.push(format!("to_jsonb({col}) AS g_{idx}"));
        group_cols.push(col);
    }
    for (idx, m) in q.metrics.iter().enumerate() {
        let expr = match m.r#fn {
            MetricFunction::Count => "count(*)::bigint".to_string(),
            MetricFunction::Sum => {
                let col = field_column(m.field_id.as_deref().unwrap_or_default());
                format!("sum({col})::text")
            }
            MetricFunction::Avg => {
                let col = field_column(m.field_id.as_deref().unwrap_or_default());
                format!("avg({col})::text")
            }
            MetricFunction::Min => {
                let col = field_column(m.field_id.as_deref().unwrap_or_default());
                format!("min({col})::text")
            }
            MetricFunction::Max => {
                let col = field_column(m.field_id.as_deref().unwrap_or_default());
                format!("max({col})::text")
            }
        };
        select_cols.push(format!("to_jsonb({expr}) AS m_{idx}"));
    }
    let group_clause = if group_cols.is_empty() {
        String::new()
    } else {
        format!(" GROUP BY {}", group_cols.join(", "))
    };
    let limit = q.limit.clamp(1, 100);
    let sql = format!(
        "SELECT {} FROM {phys}{where_sql}{group_clause} LIMIT {limit}",
        select_cols.join(", ")
    );
    let p_refs = params.as_slice();
    let rows = client.query(&sql, &p_refs).await?;
    let mut groups = Vec::with_capacity(rows.len());
    for row in rows {
        let mut keys = Vec::with_capacity(q.group_by.len());
        for idx in 0..q.group_by.len() {
            let v: Option<Value> = row.get(format!("g_{idx}").as_str());
            keys.push(v.unwrap_or(Value::Null));
        }
        let mut metrics = Vec::with_capacity(q.metrics.len());
        for idx in 0..q.metrics.len() {
            let v: Option<Value> = row.get(format!("m_{idx}").as_str());
            metrics.push(v.unwrap_or(Value::Null));
        }
        groups.push(json!({ "keys": keys, "metrics": metrics }));
    }
    Ok((groups, total_rows))
}

async fn list_query_references(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(Uuid, Uuid)>,
    Query(query): Query<ReferencesQuery>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let field_uuid = Uuid::parse_str(&query.field_id).map_err(|_| TableApiError::InvalidRequest)?;
    let limit = query.limit.unwrap_or(20).clamp(1, 50);
    let filter_ids: Vec<Uuid> = query
        .ids
        .as_deref()
        .map(|s| {
            s.split(',')
                .filter_map(|part| Uuid::parse_str(part.trim()).ok())
                .collect()
        })
        .unwrap_or_default();

    let result = state
        .workspace_runtime
        .as_ref()
        .ok_or(TableApiError::ServiceUnavailable("workspace-storage-unavailable"))?
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, false, None).await?;
                    let actor = resolve_human(client, &tx.schema, &user.id).await?;
                    require_table_permission(client, &tx.schema, &actor, table_id, TablePermission::RowRead).await?;
                    lock_catalogs(client, &tx.schema, &[table_id], "FOR KEY SHARE").await?;
                    let generation = readable_generation(client, &tx.schema, table_id, false)
                        .await?
                        .ok_or_else(TableApiError::table_unavailable)?;
                    let field = generation
                        .definition
                        .fields
                        .iter()
                        .find(|f| f.id == field_uuid.to_string())
                        .ok_or(TableApiError::InvalidRequest)?;

                    match &field.spec {
                        FieldSpec::Relationship {
                            target_table_id, ..
                        } => {
                            let target_id = Uuid::parse_str(target_table_id)
                                .map_err(|_| TableApiError::table_unavailable())?;
                            let target_gen =
                                readable_generation(client, &tx.schema, target_id, false)
                                    .await?
                                    .ok_or_else(TableApiError::table_unavailable)?;
                            let label_field = target_gen
                                .definition
                                .fields
                                .iter()
                                .find(|f| matches!(f.spec, FieldSpec::Text { .. }))
                                .or_else(|| target_gen.definition.fields.first());
                            let phys = qualified_table(&tx.schema, &target_gen.physical_table);
                            let label_expr = label_field
                                .map(|f| format!("COALESCE({}::text, id::text)", field_column(&f.id)))
                                .unwrap_or_else(|| "id::text".to_string());
                            let mut params = SqlParams::new();
                            let mut clauses = Vec::new();
                            if !filter_ids.is_empty() {
                                let p = params.push(filter_ids);
                                clauses.push(format!("id = ANY({p}::uuid[])"));
                            }
                            if let Some(ref s) = query.search {
                                let trimmed = s.trim();
                                if !trimmed.is_empty() {
                                    let p = params.push(like_pattern(trimmed));
                                    clauses.push(format!("{label_expr} ILIKE {p} ESCAPE '\\'"));
                                }
                            }
                            let where_sql = if clauses.is_empty() {
                                String::new()
                            } else {
                                format!(" WHERE {}", clauses.join(" AND "))
                            };
                            let sql = format!(
                                "SELECT id, {label_expr} AS label FROM {phys}{where_sql} ORDER BY id ASC LIMIT {limit}"
                            );
                            let p_refs = params.as_slice();
                            let rows = client.query(&sql, &p_refs).await?;
                            let choices: Vec<Value> = rows
                                .into_iter()
                                .map(|r| {
                                    let id: Uuid = r.get("id");
                                    let label: String = r.get("label");
                                    json!({ "id": id, "label": label })
                                })
                                .collect();
                            Ok::<_, TableApiError>(json!({ "choices": choices }))
                        }
                        FieldSpec::Actor { .. } => {
                            let memberships = qualified_table(&tx.schema, "tf_memberships");
                            let agents = qualified_table(&tx.schema, "tf_agents");
                            let mut choices = Vec::new();
                            let m_rows = client
                                .query(
                                    &format!(
                                        "SELECT id, COALESCE(display_name, email, id::text) AS label FROM {memberships} WHERE removed_at IS NULL ORDER BY id ASC LIMIT {limit}"
                                    ),
                                    &[],
                                )
                                .await?;
                            for r in m_rows {
                                let id: Uuid = r.get("id");
                                let label: String = r.get("label");
                                choices.push(json!({
                                    "id": format!("member:{id}"),
                                    "label": label,
                                    "kind": "member",
                                }));
                            }
                            let a_rows = client
                                .query(
                                    &format!(
                                        "SELECT id, COALESCE(name, id::text) AS label FROM {agents} WHERE deleted_at IS NULL AND saved_revision IS NOT NULL ORDER BY id ASC LIMIT {limit}"
                                    ),
                                    &[],
                                )
                                .await?;
                            for r in a_rows {
                                let id: Uuid = r.get("id");
                                let label: String = r.get("label");
                                choices.push(json!({
                                    "id": format!("agent:{id}"),
                                    "label": label,
                                    "kind": "agent",
                                }));
                            }
                            if let Some(ref s) = query.search {
                                let needle = s.trim().to_lowercase();
                                if !needle.is_empty() {
                                    choices.retain(|c| {
                                        c.get("label")
                                            .and_then(Value::as_str)
                                            .map(|l| l.to_lowercase().contains(&needle))
                                            .unwrap_or(false)
                                    });
                                }
                            }
                            choices.truncate(limit as usize);
                            Ok(json!({ "choices": choices }))
                        }
                        _ => Ok(json!({ "choices": [] })),
                    }
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[allow(dead_code)]
fn _unused_imports_guard(_: BTreeMap<String, Value>, _: HashMap<String, String>, _: RuleTag) {
    let _ = quote_ident;
}
