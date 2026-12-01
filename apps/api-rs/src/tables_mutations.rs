use std::collections::{BTreeMap, HashSet};

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router, middleware};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::GenericClient;
use tokio_postgres::types::ToSql;
use tulipfarm_access::{
    LockMode, TablePermission, lock_authorization, qualified_table, require_table_permission,
    resolve_human,
};
use tulipfarm_tables::definition::{FieldDefinition, FieldSpec, RelationshipCardinality};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::extract_user;
use crate::governance::governance_origin_guard;
use crate::tables_store::{
    TableApiError, TableGeneration, build_record_projection, decode_logical_record,
    field_column_ident, is_valid_revision, lock_catalogs, readable_generation,
};

type RowValues = BTreeMap<String, Value>;
type PreparedMutation = (Uuid, Option<RowValues>, Option<RowValues>, Vec<String>);

const ROW_REQUEST_LOCK_NAMESPACE: i64 = 81_001;
const RECEIPT_TTL_DAYS: i64 = 30;

pub fn router(state: AppState) -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows",
            post(mutate_row),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/requests/{requestId}",
            get(get_row_request_status),
        )
        .layer(middleware::from_fn_with_state(
            state,
            governance_origin_guard,
        ))
}

struct ParsedRowMutationBody {
    request_id: Uuid,
    mutation: Value,
}

fn parse_row_mutation_body(raw: Value) -> Result<ParsedRowMutationBody, TableApiError> {
    let mut map = match raw {
        Value::Object(m) => m,
        _ => return Err(TableApiError::InvalidRequest),
    };
    let request_id = map
        .remove("requestId")
        .and_then(|v| v.as_str().map(str::to_string))
        .and_then(|s| Uuid::parse_str(&s).ok())
        .ok_or(TableApiError::InvalidRequest)?;
    let mutation = match map.remove("mutation") {
        Some(v) if v.is_object() => v,
        Some(_) => return Err(TableApiError::InvalidRequest),
        None => Value::Object(map),
    };
    Ok(ParsedRowMutationBody {
        request_id,
        mutation,
    })
}

fn canonical_digest(value: &Value) -> String {
    let canonical = canonical_json(value);
    let hash = Sha256::digest(canonical.as_bytes());
    hex::encode(hash)
}

fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap_or_default(),
                        canonical_json(&map[k])
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(arr) => {
            let parts: Vec<String> = arr.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| "null".into()),
    }
}

async fn lock_identities<C: GenericClient>(
    client: &C,
    schema: &str,
    pairs: &[(Uuid, Uuid)],
) -> Result<(), TableApiError> {
    let mut sorted = pairs.to_vec();
    sorted.sort();
    sorted.dedup();
    let ident_rel = qualified_table(schema, "tf_table_identities");
    let sql =
        format!("SELECT row_id FROM {ident_rel} WHERE table_id = $1 AND row_id = $2 FOR UPDATE");
    for (tid, rid) in sorted {
        client.query(&sql, &[&tid, &rid]).await?;
    }
    Ok(())
}

async fn read_physical_record<C: GenericClient>(
    client: &C,
    schema: &str,
    generation: &TableGeneration,
    row_id: Uuid,
) -> Result<Option<(Uuid, BTreeMap<String, Value>)>, TableApiError> {
    let proj = build_record_projection(&generation.definition)?;
    let phys = qualified_table(schema, &generation.physical_table);
    let sql = format!("SELECT {proj} FROM {phys} WHERE id = $1");
    let Some(row) = client.query_opt(&sql, &[&row_id]).await? else {
        return Ok(None);
    };
    let rec = decode_logical_record(&generation.definition, &row)?;
    Ok(Some((rec.token, rec.values)))
}

async fn require_actor_values<C: GenericClient>(
    client: &C,
    schema: &str,
    generation: &TableGeneration,
    before: Option<&BTreeMap<String, Value>>,
    values: Option<&BTreeMap<String, Value>>,
) -> Result<(), TableApiError> {
    let Some(values) = values else {
        return Ok(());
    };
    let mut member_ids = Vec::new();
    let mut agent_ids = Vec::new();
    for field in &generation.definition.fields {
        if !matches!(field.spec, FieldSpec::Actor { .. }) {
            continue;
        }
        let Some(val) = values.get(&field.id) else {
            continue;
        };
        if val.is_null() {
            continue;
        }
        if let Some(prev) = before.and_then(|b| b.get(&field.id))
            && prev == val
        {
            continue;
        }
        let actor = val.get("actor").and_then(Value::as_object);
        let Some(actor) = actor else {
            return Err(TableApiError::Validation("Invalid actor value".into()));
        };
        let kind = actor.get("type").and_then(Value::as_str);
        let id = actor
            .get("id")
            .and_then(Value::as_str)
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or_else(|| TableApiError::Validation("Invalid actor id".into()))?;
        match kind {
            Some("member") => member_ids.push(id),
            Some("agent") => agent_ids.push(id),
            _ => return Err(TableApiError::Validation("Invalid actor type".into())),
        }
    }
    if !member_ids.is_empty() {
        let unique: HashSet<Uuid> = member_ids.iter().copied().collect();
        let rel = qualified_table(schema, "tf_memberships");
        let rows = client
            .query(
                &format!("SELECT id FROM {rel} WHERE id = ANY($1::uuid[]) AND removed_at IS NULL"),
                &[&member_ids],
            )
            .await?;
        if rows.len() != unique.len() {
            return Err(TableApiError::Validation(
                "Person is not a current member".into(),
            ));
        }
    }
    if !agent_ids.is_empty() {
        let unique: HashSet<Uuid> = agent_ids.iter().copied().collect();
        let rel = qualified_table(schema, "tf_agents");
        let rows = client
            .query(
                &format!(
                    "SELECT id FROM {rel} WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL AND saved_revision IS NOT NULL"
                ),
                &[&agent_ids],
            )
            .await?;
        if rows.len() != unique.len() {
            return Err(TableApiError::Validation(
                "Agent is not a saved agent".into(),
            ));
        }
    }
    Ok(())
}

async fn write_physical_record<C: GenericClient>(
    client: &C,
    schema: &str,
    generation: &TableGeneration,
    row_id: Uuid,
    token: Uuid,
    values: Option<&BTreeMap<String, Value>>,
) -> Result<(), TableApiError> {
    let phys = qualified_table(schema, &generation.physical_table);
    let Some(values) = values else {
        client
            .execute(&format!("DELETE FROM {phys} WHERE id = $1"), &[&row_id])
            .await?;
        return Ok(());
    };

    let mut cols = vec!["id".to_string(), "token".to_string()];
    let mut placeholders = vec!["$1".to_string(), "$2".to_string()];
    let mut updates = vec!["token = EXCLUDED.token".to_string()];
    let mut params: Vec<Box<dyn ToSql + Sync + Send>> = vec![Box::new(row_id), Box::new(token)];

    for field in &generation.definition.fields {
        let col = field_column_ident(&field.id)?;
        cols.push(col.clone());
        updates.push(format!("{col} = EXCLUDED.{col}"));
        let raw = values.get(&field.id).filter(|v| !v.is_null());
        let ph = push_field_param(&mut params, field, raw)?;
        placeholders.push(ph);
    }

    let sql = format!(
        "INSERT INTO {phys} ({}) VALUES ({}) ON CONFLICT (id) DO UPDATE SET {}",
        cols.join(", "),
        placeholders.join(", "),
        updates.join(", ")
    );
    let refs: Vec<&(dyn ToSql + Sync)> =
        params.iter().map(|b| &**b as &(dyn ToSql + Sync)).collect();
    client.execute(&sql, &refs).await?;
    Ok(())
}

fn push_field_param(
    params: &mut Vec<Box<dyn ToSql + Sync + Send>>,
    field: &FieldDefinition,
    raw: Option<&Value>,
) -> Result<String, TableApiError> {
    let Some(val) = raw else {
        return Ok("NULL".to_string());
    };
    match &field.spec {
        FieldSpec::Text { .. } => {
            let s = val
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| TableApiError::Validation("Expected text value".into()))?;
            params.push(Box::new(s.to_string()));
            Ok(format!("${}", params.len()))
        }
        FieldSpec::Numeric { .. } => {
            let s = val
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| TableApiError::Validation("Expected numeric string".into()))?;
            params.push(Box::new(s.to_string()));
            Ok(format!("(${}::text)::numeric", params.len()))
        }
        FieldSpec::Boolean {} => {
            let b = val
                .get("value")
                .and_then(Value::as_bool)
                .ok_or_else(|| TableApiError::Validation("Expected boolean value".into()))?;
            params.push(Box::new(b));
            Ok(format!("${}", params.len()))
        }
        FieldSpec::Date {} => {
            let s = val
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| TableApiError::Validation("Expected date string".into()))?;
            params.push(Box::new(s.to_string()));
            Ok(format!("(${}::text)::date", params.len()))
        }
        FieldSpec::Timestamp {} => {
            let s = val
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| TableApiError::Validation("Expected timestamp string".into()))?;
            params.push(Box::new(s.to_string()));
            Ok(format!("(${}::text)::timestamptz", params.len()))
        }
        FieldSpec::SingleSelect { .. } => {
            let id = val
                .get("optionId")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or_else(|| TableApiError::Validation("Expected optionId UUID".into()))?;
            params.push(Box::new(id));
            Ok(format!("${}", params.len()))
        }
        FieldSpec::MultiSelect { .. } => {
            let ids: Vec<Uuid> = val
                .get("optionIds")
                .and_then(Value::as_array)
                .ok_or_else(|| TableApiError::Validation("Expected optionIds array".into()))?
                .iter()
                .map(|v| {
                    v.as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                        .ok_or_else(|| TableApiError::Validation("Invalid option UUID".into()))
                })
                .collect::<Result<Vec<_>, _>>()?;
            params.push(Box::new(ids));
            Ok(format!("${}::uuid[]", params.len()))
        }
        FieldSpec::Relationship { cardinality, .. } => {
            let ids: Vec<Uuid> = val
                .get("recordIds")
                .and_then(Value::as_array)
                .ok_or_else(|| TableApiError::Validation("Expected recordIds array".into()))?
                .iter()
                .map(|v| {
                    v.as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                        .ok_or_else(|| TableApiError::Validation("Invalid record UUID".into()))
                })
                .collect::<Result<Vec<_>, _>>()?;
            if *cardinality == RelationshipCardinality::One {
                if let Some(first) = ids.first().copied() {
                    params.push(Box::new(first));
                    Ok(format!("${}", params.len()))
                } else {
                    Ok("NULL".to_string())
                }
            } else {
                params.push(Box::new(ids));
                Ok(format!("${}::uuid[]", params.len()))
            }
        }
        FieldSpec::File {
            multiple,
            cardinality,
        } => {
            let is_many = match cardinality {
                Some(RelationshipCardinality::Many) => true,
                Some(RelationshipCardinality::One) => false,
                None => *multiple,
            };
            let ids: Vec<Uuid> = val
                .get("fileIds")
                .and_then(Value::as_array)
                .ok_or_else(|| TableApiError::Validation("Expected fileIds array".into()))?
                .iter()
                .map(|v| {
                    v.as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                        .ok_or_else(|| TableApiError::Validation("Invalid file UUID".into()))
                })
                .collect::<Result<Vec<_>, _>>()?;
            if !is_many {
                if let Some(first) = ids.first().copied() {
                    params.push(Box::new(first));
                    Ok(format!("${}", params.len()))
                } else {
                    Ok("NULL".to_string())
                }
            } else {
                params.push(Box::new(ids));
                Ok(format!("${}::uuid[]", params.len()))
            }
        }
        FieldSpec::Actor { .. } => {
            let actor = val
                .get("actor")
                .and_then(Value::as_object)
                .ok_or_else(|| TableApiError::Validation("Expected actor object".into()))?;
            let kind = actor
                .get("type")
                .and_then(Value::as_str)
                .ok_or_else(|| TableApiError::Validation("Expected actor type".into()))?;
            let id = actor
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| TableApiError::Validation("Expected actor id".into()))?;
            params.push(Box::new(format!("{kind}:{id}")));
            Ok(format!("${}", params.len()))
        }
    }
}

async fn replace_links<C: GenericClient>(
    client: &C,
    schema: &str,
    generation: &TableGeneration,
    row_id: Uuid,
    values: &BTreeMap<String, Value>,
) -> Result<(), TableApiError> {
    let links = qualified_table(schema, "tf_table_generation_links");
    client
        .execute(
            &format!("DELETE FROM {links} WHERE generation_id = $1 AND source_row = $2"),
            &[&generation.id, &row_id],
        )
        .await?;
    for field in &generation.definition.fields {
        let FieldSpec::Relationship {
            target_table_id,
            inverse_cardinality,
            ..
        } = &field.spec
        else {
            continue;
        };
        let Some(val) = values.get(&field.id) else {
            continue;
        };
        let Some(arr) = val.get("recordIds").and_then(Value::as_array) else {
            continue;
        };
        let target_table = Uuid::parse_str(target_table_id)
            .map_err(|_| TableApiError::Internal("invalid targetTableId".into()))?;
        let field_uuid = Uuid::parse_str(&field.id)
            .map_err(|_| TableApiError::Internal("invalid field id".into()))?;
        let inverse_one = *inverse_cardinality == Some(RelationshipCardinality::One);
        for item in arr {
            if let Some(target_row) = item.as_str().and_then(|s| Uuid::parse_str(s).ok()) {
                client
                    .execute(
                        &format!(
                            "INSERT INTO {links}(source_table,source_row,field_id,target_table,target_row,inverse_one,generation_id) \
                             VALUES($1,$2,$3,$4,$5,$6,$7)"
                        ),
                        &[
                            &generation.table_id,
                            &row_id,
                            &field_uuid,
                            &target_table,
                            &target_row,
                            &inverse_one,
                            &generation.id,
                        ],
                    )
                    .await?;
            }
        }
    }
    Ok(())
}

async fn prepare_record_deletion<C: GenericClient>(
    client: &C,
    schema: &str,
    table_id: Uuid,
    row_id: Uuid,
) -> Result<(), TableApiError> {
    let links = qualified_table(schema, "tf_table_generation_links");
    let gens = qualified_table(schema, "tf_table_generations");
    let execs = qualified_table(schema, "tf_table_executions");
    let ctrls = qualified_table(schema, "tf_table_proposal_controls");
    let check_sql = format!(
        "SELECT 1 FROM {links} l JOIN {gens} g ON g.id = l.generation_id \
         WHERE l.target_table = $1 AND l.target_row = $2 \
         AND (g.state = 'active' OR EXISTS( \
           SELECT 1 FROM {execs} e WHERE e.target_generation = g.id \
           AND e.phase IN ('copying','reconciling') \
           AND COALESCE((SELECT c.operation FROM {ctrls} c WHERE c.proposal_id = e.proposal_id ORDER BY c.sequence DESC LIMIT 1),'resume') <> 'cancel' \
         )) AND NOT (l.source_table = $1 AND l.source_row = $2) LIMIT 1"
    );
    if client
        .query_opt(&check_sql, &[&table_id, &row_id])
        .await?
        .is_some()
    {
        return Err(TableApiError::generation("linked-record"));
    }
    client
        .execute(
            &format!("DELETE FROM {links} WHERE source_table = $1 AND source_row = $2"),
            &[&table_id, &row_id],
        )
        .await?;
    client
        .execute(
            &format!("DELETE FROM {links} WHERE target_table = $1 AND target_row = $2"),
            &[&table_id, &row_id],
        )
        .await?;
    Ok(())
}

async fn mutate_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(Uuid, Uuid)>,
    Json(raw_body): Json<Value>,
) -> Result<impl IntoResponse, TableApiError> {
    let body = parse_row_mutation_body(raw_body)?;
    let user = extract_user(&state, &headers).await?;
    let kind = body
        .mutation
        .get("kind")
        .and_then(Value::as_str)
        .ok_or(TableApiError::InvalidRequest)?
        .to_string();
    let revision = body
        .mutation
        .get("revision")
        .and_then(Value::as_str)
        .filter(|r| is_valid_revision(r))
        .ok_or(TableApiError::InvalidRequest)?
        .to_string();
    let permission = match kind.as_str() {
        "create" => TablePermission::RowCreate,
        "update" | "restore" => TablePermission::RowUpdate,
        "delete" => TablePermission::RowDelete,
        _ => return Err(TableApiError::InvalidRequest),
    };
    let digest = canonical_digest(&body.mutation);

    let (status, payload) = state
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
                    require_table_permission(client, &tx.schema, &actor, table_id, permission).await?;

                    let lock_key = format!("{table_id}:{}", body.request_id);
                    client
                        .execute(
                            "SELECT pg_advisory_xact_lock(hashtextextended($1, $2))",
                            &[&lock_key, &ROW_REQUEST_LOCK_NAMESPACE],
                        )
                        .await?;

                    let req_rel = qualified_table(&tx.schema, "tf_table_row_requests");
                    if let Some(existing) = client
                        .query_opt(
                            &format!(
                                "SELECT input_digest, result FROM {req_rel} WHERE membership_id = $1 AND table_id = $2 AND request_id = $3"
                            ),
                            &[&actor.membership_id, &table_id, &body.request_id],
                        )
                        .await?
                    {
                        let stored_digest: String = existing.get("input_digest");
                        if stored_digest != digest {
                            return Err(TableApiError::generation("idempotency-conflict"));
                        }
                        let raw_result: Value = existing.get("result");
                        return Ok((StatusCode::OK, normalize_mutation_result(raw_result)));
                    }

                    lock_catalogs(client, &tx.schema, &[table_id], "FOR KEY SHARE").await?;
                    let generation = readable_generation(client, &tx.schema, table_id, false)
                        .await?
                        .ok_or_else(TableApiError::table_unavailable)?;
                    if generation.revision != revision {
                        return Err(TableApiError::generation("stale-revision"));
                    }

                    let actor_json = json!({
                        "kind": "human",
                        "userId": user.id,
                        "membershipId": actor.membership_id,
                    });

                    let (row_id, before_vals, next_vals, written_fields): PreparedMutation =
                        match kind.as_str() {
                        "create" => {
                            let id = body
                                .mutation
                                .get("recordId")
                                .and_then(Value::as_str)
                                .map(|s| Uuid::parse_str(s).map_err(|_| TableApiError::InvalidRequest))
                                .transpose()?
                                .unwrap_or_else(Uuid::new_v4);
                            let vals: BTreeMap<String, Value> = body
                                .mutation
                                .get("values")
                                .cloned()
                                .map(serde_json::from_value)
                                .transpose()
                                .map_err(|_| TableApiError::InvalidRequest)?
                                .unwrap_or_default();
                            lock_identities(client, &tx.schema, &[(table_id, id)]).await?;
                            let all_fields: Vec<String> = generation
                                .definition
                                .fields
                                .iter()
                                .map(|f| f.id.clone())
                                .collect();
                            (id, None, Some(vals), all_fields)
                        }
                        "update" => {
                            let id = body
                                .mutation
                                .get("recordId")
                                .and_then(Value::as_str)
                                .and_then(|s| Uuid::parse_str(s).ok())
                                .ok_or(TableApiError::InvalidRequest)?;
                            let expected_token = body
                                .mutation
                                .get("expectedToken")
                                .or_else(|| body.mutation.get("token"))
                                .and_then(Value::as_str)
                                .and_then(|s| Uuid::parse_str(s).ok())
                                .ok_or(TableApiError::InvalidRequest)?;
                            let patch: BTreeMap<String, Value> = body
                                .mutation
                                .get("values")
                                .cloned()
                                .map(serde_json::from_value)
                                .transpose()
                                .map_err(|_| TableApiError::InvalidRequest)?
                                .unwrap_or_default();
                            lock_identities(client, &tx.schema, &[(table_id, id)]).await?;
                            let Some((current_token, before)) =
                                read_physical_record(client, &tx.schema, &generation, id).await?
                            else {
                                return Err(TableApiError::NotFound("record-not-found"));
                            };
                            if current_token != expected_token {
                                return Err(TableApiError::generation("stale-token"));
                            }
                            let written: Vec<String> = patch.keys().cloned().collect();
                            let mut merged = before.clone();
                            for (k, v) in patch {
                                if v.is_null() {
                                    merged.remove(&k);
                                } else {
                                    merged.insert(k, v);
                                }
                            }
                            (id, Some(before), Some(merged), written)
                        }
                        "delete" => {
                            let id = body
                                .mutation
                                .get("recordId")
                                .and_then(Value::as_str)
                                .and_then(|s| Uuid::parse_str(s).ok())
                                .ok_or(TableApiError::InvalidRequest)?;
                            let expected_token = body
                                .mutation
                                .get("expectedToken")
                                .or_else(|| body.mutation.get("token"))
                                .and_then(Value::as_str)
                                .and_then(|s| Uuid::parse_str(s).ok())
                                .ok_or(TableApiError::InvalidRequest)?;
                            lock_identities(client, &tx.schema, &[(table_id, id)]).await?;
                            let Some((current_token, before)) =
                                read_physical_record(client, &tx.schema, &generation, id).await?
                            else {
                                return Err(TableApiError::NotFound("record-not-found"));
                            };
                            if current_token != expected_token {
                                return Err(TableApiError::generation("stale-token"));
                            }
                            prepare_record_deletion(client, &tx.schema, table_id, id).await?;
                            let all_fields: Vec<String> = generation
                                .definition
                                .fields
                                .iter()
                                .map(|f| f.id.clone())
                                .collect();
                            (id, Some(before), None, all_fields)
                        }
                        "restore" => {
                            let id = body
                                .mutation
                                .get("recordId")
                                .and_then(Value::as_str)
                                .and_then(|s| Uuid::parse_str(s).ok())
                                .ok_or(TableApiError::InvalidRequest)?;
                            lock_identities(client, &tx.schema, &[(table_id, id)]).await?;
                            let hist_rel =
                                qualified_table(&tx.schema, "tf_table_row_history");
                            let hist_row = client
                                .query_opt(
                                    &format!(
                                        "SELECT values FROM {hist_rel} WHERE table_id = $1 AND row_id = $2 AND operation = 'delete' ORDER BY created_at DESC LIMIT 1"
                                    ),
                                    &[&table_id, &id],
                                )
                                .await?
                                .ok_or(TableApiError::NotFound("record-not-found"))?;
                            let restored_json: Value = hist_row.get("values");
                            let restored: BTreeMap<String, Value> =
                                serde_json::from_value(restored_json).unwrap_or_default();
                            let all_fields: Vec<String> = generation
                                .definition
                                .fields
                                .iter()
                                .map(|f| f.id.clone())
                                .collect();
                            (id, None, Some(restored), all_fields)
                        }
                        _ => return Err(TableApiError::InvalidRequest),
                    };

                    require_actor_values(
                        client,
                        &tx.schema,
                        &generation,
                        before_vals.as_ref(),
                        next_vals.as_ref(),
                    )
                    .await?;

                    let new_token = Uuid::new_v4();
                    let mut versions_map = Map::new();
                    for fid in &written_fields {
                        versions_map.insert(fid.clone(), Value::String(new_token.to_string()));
                    }
                    let versions_json = Value::Object(versions_map);
                    let live = next_vals.is_some();

                    let ident_rel = qualified_table(&tx.schema, "tf_table_identities");
                    let vers_rel = qualified_table(&tx.schema, "tf_table_generation_versions");
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {ident_rel} AS i(table_id,row_id,token,live,incarnation,field_versions) \
                                 VALUES($1,$2,$3,$4,$3,$5) \
                                 ON CONFLICT(table_id,row_id) DO UPDATE SET \
                                   token = EXCLUDED.token, \
                                   live = EXCLUDED.live, \
                                   incarnation = CASE WHEN i.live AND EXCLUDED.live THEN i.incarnation ELSE EXCLUDED.incarnation END, \
                                   field_versions = COALESCE((SELECT v.field_versions FROM {vers_rel} v WHERE v.generation_id = $6 AND v.row_id = i.row_id AND v.base_token = i.token), i.field_versions) || EXCLUDED.field_versions, \
                                   updated_at = clock_timestamp()"
                            ),
                            &[&table_id, &row_id, &new_token, &live, &versions_json, &generation.id],
                        )
                        .await?;

                    write_physical_record(
                        client,
                        &tx.schema,
                        &generation,
                        row_id,
                        new_token,
                        next_vals.as_ref(),
                    )
                    .await?;

                    if let Some(ref vals) = next_vals {
                        replace_links(client, &tx.schema, &generation, row_id, vals).await?;
                    }

                    let hist_rel = qualified_table(&tx.schema, "tf_table_row_history_data");
                    let hist_id = Uuid::new_v4();
                    let stored_values = serde_json::to_value(
                        next_vals.as_ref().or(before_vals.as_ref()),
                    )
                    .unwrap_or(json!({}));
                    let before_json = before_vals
                        .as_ref()
                        .map(|b| serde_json::to_value(b).unwrap_or(Value::Null));
                    let written_field_uuids: Vec<Uuid> = written_fields
                        .iter()
                        .filter_map(|s| Uuid::parse_str(s).ok())
                        .collect();
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {hist_rel}(id,table_id,row_id,generation_id,token,actor,operation,field_ids,values,before_values) \
                                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)"
                            ),
                            &[
                                &hist_id,
                                &table_id,
                                &row_id,
                                &generation.id,
                                &new_token,
                                &actor_json,
                                &kind,
                                &written_field_uuids,
                                &stored_values,
                                &before_json,
                            ],
                        )
                        .await?;

                    let response_payload = if let Some(vals) = next_vals {
                        json!({
                            "kind": "available",
                            "id": row_id,
                            "token": new_token,
                            "values": vals,
                        })
                    } else {
                        json!({
                            "kind": "available",
                            "id": row_id,
                            "token": new_token,
                            "values": Value::Null,
                        })
                    };

                    let perm_str = match kind.as_str() {
                        "create" => "table.row.create",
                        "delete" => "table.row.delete",
                        _ => "table.row.update",
                    };
                    let stored_receipt = json!({
                        "kind": "available",
                        "payload": response_payload,
                    });
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {req_rel}(membership_id,table_id,request_id,input_digest,input,permission,result) VALUES($1,$2,$3,$4,$5,$6,$7)"
                            ),
                            &[
                                &actor.membership_id,
                                &table_id,
                                &body.request_id,
                                &digest,
                                &body.mutation,
                                &perm_str,
                                &stored_receipt,
                            ],
                        )
                        .await?;

                    let code = if kind == "create" {
                        StatusCode::CREATED
                    } else {
                        StatusCode::OK
                    };
                    Ok((code, response_payload))
                })
            },
        )
        .await?;

    Ok((status, Json(payload)))
}

fn normalize_mutation_result(raw: Value) -> Value {
    let mut payload = raw.get("payload").cloned().unwrap_or(raw);
    if let Some(obj) = payload.as_object_mut() {
        obj.entry("kind".to_string())
            .or_insert_with(|| Value::String("available".to_string()));
        if obj.remove("deleted").is_some() {
            obj.entry("values".to_string()).or_insert(Value::Null);
        }
    }
    payload
}

async fn get_row_request_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, request_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<impl IntoResponse, TableApiError> {
    let user = extract_user(&state, &headers).await?;
    let payload = state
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
                    let req_rel = qualified_table(&tx.schema, "tf_table_row_requests");
                    let Some(row) = client
                        .query_opt(
                            &format!(
                                "SELECT result, created_at FROM {req_rel} WHERE membership_id = $1 AND table_id = $2 AND request_id = $3"
                            ),
                            &[&actor.membership_id, &table_id, &request_id],
                        )
                        .await?
                    else {
                        return Ok::<_, TableApiError>(json!({ "status": "unknown" }));
                    };
                    let recorded_at: DateTime<Utc> = row.get("created_at");
                    let age = Utc::now().signed_duration_since(recorded_at);
                    if age.num_days() > RECEIPT_TTL_DAYS {
                        return Ok(json!({ "status": "unknown" }));
                    }
                    let raw_result: Value = row.get("result");
                    let result = normalize_mutation_result(raw_result);
                    Ok(json!({
                        "status": "applied",
                        "result": result,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(payload))
}
