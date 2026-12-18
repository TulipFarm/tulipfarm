use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

use chrono::Utc;
use rand::RngCore;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::Transaction;
use tokio_postgres::types::ToSql;
use tulipfarm_workspace_storage::{
    escape_identifier, escape_literal, qualified, record_recommendation_change,
};
use uuid::Uuid;

use crate::definition::{TableDefinition, TableField, TableValues, validate_record};
use crate::error::TableError;
use crate::transforms::decimal_key;

pub const WORKSPACE_MEMBER_PHOTO_FIELD: &str = "4de907c4-8590-49f1-9c45-694e9fc36102";
pub const WORKSPACE_MEMBER_NAME_FIELD: &str = "4de907c4-8590-49f1-9c45-694e9fc36101";
pub const WORKSPACE_MEMBER_CONTACT_EMAIL_FIELD: &str = "4de907c4-8590-49f1-9c45-694e9fc36103";
pub const WORKSPACE_MEMBER_ACCOUNT_EMAIL_FIELD: &str = "4de907c4-8590-49f1-9c45-694e9fc36104";
pub const WORKSPACE_MEMBER_ACTIVE_FIELD: &str = "4de907c4-8590-49f1-9c45-694e9fc36105";
pub const WORKSPACE_MEMBER_ACCESS_FIELD: &str = "4de907c4-8590-49f1-9c45-694e9fc36106";
pub const WORKSPACE_MEMBER_ACCESS_NONE: &str = "4de907c4-8590-49f1-9c45-694e9fc36109";

static LAST_HISTORY_ORDER: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug)]
pub struct Generation {
    pub id: Uuid,
    pub table_id: Uuid,
    pub revision: String,
    pub definition: TableDefinition,
    pub physical_table: String,
    pub state: String,
}

#[derive(Clone, Debug)]
pub struct LogicalRecord {
    pub id: Uuid,
    pub token: Uuid,
    pub values: TableValues,
}

#[derive(Clone, Debug)]
pub struct ProposalRecord {
    pub id: Uuid,
    pub values: TableValues,
    pub incarnation: Uuid,
    pub field_versions: HashMap<String, Uuid>,
}

#[derive(Clone, Debug)]
pub struct RecordIdentity {
    pub token: Uuid,
    pub live: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Endpoint {
    pub table_id: Uuid,
    pub record_id: Uuid,
}

pub fn field_column(id: &str) -> Result<String, TableError> {
    let parsed =
        Uuid::parse_str(id).map_err(|_| TableError::Invalid(format!("invalid field id {id}")))?;
    Ok(escape_identifier(&format!("f_{}", parsed.simple())))
}

pub fn history_id() -> Uuid {
    let now_ms = u64::try_from(Utc::now().timestamp_millis()).unwrap_or(0);
    let now_shifted = now_ms << 12;
    let order = LAST_HISTORY_ORDER
        .try_update(Ordering::SeqCst, Ordering::SeqCst, |prev| {
            Some(if now_shifted > prev {
                now_shifted
            } else {
                prev + 1
            })
        })
        .map_or(now_shifted, |prev| {
            if now_shifted > prev {
                now_shifted
            } else {
                prev + 1
            }
        });
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    let ts = order >> 12;
    bytes[0] = ((ts >> 40) & 0xff) as u8;
    bytes[1] = ((ts >> 32) & 0xff) as u8;
    bytes[2] = ((ts >> 24) & 0xff) as u8;
    bytes[3] = ((ts >> 16) & 0xff) as u8;
    bytes[4] = ((ts >> 8) & 0xff) as u8;
    bytes[5] = (ts & 0xff) as u8;
    bytes[6] = 0x70 | (((order >> 8) & 0x0f) as u8);
    bytes[7] = (order & 0xff) as u8;
    bytes[8] = 0x80 | (bytes[8] & 0x3f);
    Uuid::from_bytes(bytes)
}

pub async fn lock_catalogs(
    tx: &Transaction<'_>,
    schema: &str,
    ids: &[Uuid],
    exclusive: bool,
) -> Result<(), TableError> {
    let mut unique: Vec<Uuid> = ids.to_vec();
    unique.sort_unstable();
    unique.dedup();
    let fn_name = if exclusive {
        "pg_advisory_xact_lock"
    } else {
        "pg_advisory_xact_lock_shared"
    };
    let sql = format!("SELECT {fn_name}(hashtextextended($1, 7701))");
    for id in unique {
        let key = format!("{schema}/{}", id.hyphenated());
        tx.execute(&sql, &[&key]).await?;
    }
    Ok(())
}

pub async fn lock_identities(
    tx: &Transaction<'_>,
    schema: &str,
    identities: &[Endpoint],
) -> Result<(), TableError> {
    let mut keys: Vec<String> = identities
        .iter()
        .map(|e| format!("{}/{}", e.table_id.hyphenated(), e.record_id.hyphenated()))
        .collect();
    keys.sort();
    keys.dedup();
    for key in keys {
        let full = format!("{schema}/{key}");
        tx.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 7702))",
            &[&full],
        )
        .await?;
    }
    Ok(())
}

pub fn endpoints(
    table_id: Uuid,
    record_id: Uuid,
    snapshots: &[Option<&TableValues>],
) -> Vec<Endpoint> {
    let mut out = vec![Endpoint {
        table_id,
        record_id,
    }];
    for snap in snapshots.iter().flatten() {
        for value in snap.values() {
            if value.get("kind").and_then(Value::as_str) == Some("relationship")
                && let Some(tid) = value
                    .get("tableId")
                    .and_then(Value::as_str)
                    .and_then(|s| Uuid::parse_str(s).ok())
                && let Some(rids) = value.get("recordIds").and_then(Value::as_array)
            {
                for rid_val in rids {
                    if let Some(rid) = rid_val.as_str().and_then(|s| Uuid::parse_str(s).ok()) {
                        out.push(Endpoint {
                            table_id: tid,
                            record_id: rid,
                        });
                    }
                }
            }
        }
    }
    out
}

pub async fn workspace_members_table_id(
    tx: &Transaction<'_>,
    schema: &str,
) -> Result<Option<Uuid>, TableError> {
    let rel = qualified(schema, "tf_system_tables");
    let installed: Option<String> = tx
        .query_one("SELECT to_regclass($1)::text AS rel", &[&rel])
        .await?
        .try_get("rel")?;
    if installed.is_none() {
        return Ok(None);
    }
    let row = tx
        .query_opt(
            &format!(
                "SELECT core_definition->>'id' AS id FROM {rel} WHERE kind='workspace-members'"
            ),
            &[],
        )
        .await?;
    let Some(row) = row else {
        return Err(TableError::WorkspaceMember("member-unavailable".to_owned()));
    };
    let id_str: String = row.try_get("id")?;
    let id = Uuid::parse_str(&id_str)
        .map_err(|_| TableError::WorkspaceMember("member-unavailable".to_owned()))?;
    Ok(Some(id))
}

pub async fn tasks_table_id(
    tx: &Transaction<'_>,
    schema: &str,
) -> Result<Option<Uuid>, TableError> {
    let rel = qualified(schema, "tf_system_tables");
    let installed: Option<String> = tx
        .query_one("SELECT to_regclass($1)::text AS rel", &[&rel])
        .await?
        .try_get("rel")?;
    if installed.is_none() {
        return Ok(None);
    }
    let row = tx
        .query_opt(
            &format!("SELECT core_definition->>'id' AS id FROM {rel} WHERE kind='tasks'"),
            &[],
        )
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let id_str: String = row.try_get("id")?;
    Ok(Uuid::parse_str(&id_str).ok())
}

pub async fn non_table_asset_ids_sql(
    tx: &Transaction<'_>,
    schema: &str,
) -> Result<String, TableError> {
    let dest_rel = qualified(schema, "tf_slack_destinations");
    let readable: bool = tx
        .query_one(
            "SELECT has_column_privilege($1,'id','SELECT') AS readable",
            &[&dest_rel],
        )
        .await
        .ok()
        .and_then(|r| r.try_get("readable").ok())
        .unwrap_or(false);
    let mut sql = format!(
        "SELECT id FROM {} UNION ALL SELECT asset_id FROM {} WHERE permission NOT LIKE 'table.%'",
        qualified(schema, "tf_teams"),
        qualified(schema, "tf_grants"),
    );
    if readable {
        sql.push_str(&format!(" UNION ALL SELECT id FROM {dest_rel}"));
    }
    Ok(sql)
}

pub async fn active_generation(
    tx: &Transaction<'_>,
    schema: &str,
    table_id: Uuid,
) -> Result<Generation, TableError> {
    let row = tx
        .query_opt(
            &format!(
                "SELECT g.id, g.table_id, g.revision, g.definition, g.physical_table, g.state, c.owning_team_id \
                 FROM {} g JOIN {} c ON c.id=g.table_id \
                 WHERE g.table_id=$1 AND g.state='active' AND c.archived_at IS NULL",
                qualified(schema, "tf_table_generations"),
                qualified(schema, "tf_table_catalog"),
            ),
            &[&table_id],
        )
        .await?
        .ok_or_else(|| TableError::Generation("not-active".to_owned()))?;
    parse_generation_row(&row, true)
}

pub async fn generation_by_id(
    tx: &Transaction<'_>,
    schema: &str,
    generation_id: Uuid,
) -> Result<Generation, TableError> {
    let row = tx
        .query_one(
            &format!(
                "SELECT id, table_id, revision, definition, physical_table, state FROM {} WHERE id=$1",
                qualified(schema, "tf_table_generations")
            ),
            &[&generation_id],
        )
        .await?;
    parse_generation_row(&row, false)
}

pub fn parse_generation_row(
    row: &tokio_postgres::Row,
    with_owner: bool,
) -> Result<Generation, TableError> {
    let id: Uuid = row.try_get("id")?;
    let table_id: Uuid = row.try_get("table_id")?;
    let revision: String = row.try_get("revision")?;
    let def_val: Value = row.try_get("definition")?;
    let mut definition: TableDefinition = serde_json::from_value(def_val)?;
    if with_owner && let Ok(owner) = row.try_get::<_, Uuid>("owning_team_id") {
        definition.owning_team_id = owner;
    }
    let physical_table: String = row.try_get("physical_table")?;
    let state: String = row.try_get("state")?;
    Ok(Generation {
        id,
        table_id,
        revision,
        definition,
        physical_table,
        state,
    })
}

pub async fn identity(
    tx: &Transaction<'_>,
    schema: &str,
    table_id: Uuid,
    record_id: Uuid,
) -> Result<Option<RecordIdentity>, TableError> {
    let row = tx
        .query_opt(
            &format!(
                "SELECT token, live FROM {} WHERE table_id=$1 AND row_id=$2",
                qualified(schema, "tf_table_identities")
            ),
            &[&table_id, &record_id],
        )
        .await?;
    Ok(match row {
        Some(r) => Some(RecordIdentity {
            token: r.try_get("token")?,
            live: r.try_get("live")?,
        }),
        None => None,
    })
}

fn projection_sql(generation: &Generation) -> Result<String, TableError> {
    let mut cols = vec!["id".to_owned(), "token".to_owned()];
    for field in &generation.definition.fields {
        let fid = field.id().hyphenated().to_string();
        let col = field_column(&fid)?;
        let expr = match field {
            TableField::Numeric { .. } | TableField::Date { .. } => format!("{col}::text"),
            TableField::Timestamp { .. } => {
                format!("to_char({col} AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
            }
            _ => col,
        };
        cols.push(format!("{expr} AS {}", escape_identifier(&fid)));
    }
    Ok(cols.join(","))
}

fn decode_logical_record(
    generation: &Generation,
    row: &tokio_postgres::Row,
) -> Result<LogicalRecord, TableError> {
    let id: Uuid = row.try_get("id")?;
    let token: Uuid = row.try_get("token")?;
    let mut values = TableValues::new();

    for field in &generation.definition.fields {
        let fid = field.id().hyphenated().to_string();
        let val = match field {
            TableField::Text { .. } => match row.try_get::<_, Option<String>>(fid.as_str())? {
                Some(s) => json!({ "kind": "text", "value": s }),
                None => Value::Null,
            },
            TableField::Numeric { .. } => match row.try_get::<_, Option<String>>(fid.as_str())? {
                Some(s) => json!({ "kind": "numeric", "value": s }),
                None => Value::Null,
            },
            TableField::Boolean { .. } => match row.try_get::<_, Option<bool>>(fid.as_str())? {
                Some(b) => json!({ "kind": "boolean", "value": b }),
                None => Value::Null,
            },
            TableField::Date { .. } => match row.try_get::<_, Option<String>>(fid.as_str())? {
                Some(s) => json!({ "kind": "date", "value": s }),
                None => Value::Null,
            },
            TableField::Timestamp { .. } => match row.try_get::<_, Option<String>>(fid.as_str())? {
                Some(s) => json!({ "kind": "timestamp", "value": s }),
                None => Value::Null,
            },
            TableField::SingleSelect { .. } => {
                match row.try_get::<_, Option<Uuid>>(fid.as_str())? {
                    Some(u) => {
                        json!({ "kind": "single-select", "optionId": u.hyphenated().to_string() })
                    }
                    None => Value::Null,
                }
            }
            TableField::MultiSelect { .. } => {
                match row.try_get::<_, Option<Vec<Uuid>>>(fid.as_str())? {
                    Some(ids) => {
                        let list: Vec<String> = ids
                            .into_iter()
                            .map(|u| u.hyphenated().to_string())
                            .collect();
                        json!({ "kind": "multi-select", "optionIds": list })
                    }
                    None => Value::Null,
                }
            }
            TableField::Relationship {
                target_table_id,
                cardinality,
                ..
            } => {
                let rids: Option<Vec<String>> = if cardinality == "one" {
                    row.try_get::<_, Option<Uuid>>(fid.as_str())?
                        .map(|u| vec![u.hyphenated().to_string()])
                } else {
                    row.try_get::<_, Option<Vec<Uuid>>>(fid.as_str())?
                        .map(|ids| {
                            ids.into_iter()
                                .map(|u| u.hyphenated().to_string())
                                .collect()
                        })
                };
                match rids {
                    Some(list) => json!({
                        "kind": "relationship",
                        "tableId": target_table_id.hyphenated().to_string(),
                        "recordIds": list,
                    }),
                    None => Value::Null,
                }
            }
            TableField::File { cardinality, .. } => {
                let fids: Option<Vec<String>> = if cardinality == "one" {
                    row.try_get::<_, Option<Uuid>>(fid.as_str())?
                        .map(|u| vec![u.hyphenated().to_string()])
                } else {
                    row.try_get::<_, Option<Vec<Uuid>>>(fid.as_str())?
                        .map(|ids| {
                            ids.into_iter()
                                .map(|u| u.hyphenated().to_string())
                                .collect()
                        })
                };
                match fids {
                    Some(list) => json!({ "kind": "file", "fileIds": list }),
                    None => Value::Null,
                }
            }
            TableField::Actor { .. } => match row.try_get::<_, Option<String>>(fid.as_str())? {
                Some(s) => {
                    let mut parts = s.splitn(2, ':');
                    let ty = parts.next().unwrap_or("");
                    let aid = parts.next().unwrap_or("");
                    json!({ "kind": "actor", "actor": { "type": ty, "id": aid } })
                }
                None => Value::Null,
            },
        };
        values.insert(fid, val);
    }

    Ok(LogicalRecord { id, token, values })
}

pub async fn read_record(
    tx: &Transaction<'_>,
    schema: &str,
    generation: &Generation,
    record_id: Uuid,
) -> Result<Option<LogicalRecord>, TableError> {
    let proj = projection_sql(generation)?;
    let row = tx
        .query_opt(
            &format!(
                "SELECT {proj} FROM {} WHERE id=$1",
                qualified(schema, &generation.physical_table)
            ),
            &[&record_id],
        )
        .await?;
    match row {
        Some(r) => Ok(Some(decode_logical_record(generation, &r)?)),
        None => Ok(None),
    }
}

pub async fn read_records(
    tx: &Transaction<'_>,
    schema: &str,
    generation: &Generation,
    after: Option<Uuid>,
    ids: Option<&[Uuid]>,
    limit: i64,
) -> Result<Vec<LogicalRecord>, TableError> {
    let proj = projection_sql(generation)?;
    let clamped = limit.clamp(1, 1000);
    let rows = tx
        .query(
            &format!(
                "SELECT {proj} FROM {} WHERE ($1::uuid IS NULL OR id>$1) AND ($2::uuid[] IS NULL OR id=ANY($2)) ORDER BY id LIMIT $3",
                qualified(schema, &generation.physical_table)
            ),
            &[&after, &ids, &clamped],
        )
        .await?;
    rows.iter()
        .map(|r| decode_logical_record(generation, r))
        .collect()
}

pub async fn read_proposal_records(
    tx: &Transaction<'_>,
    schema: &str,
    table_id: Uuid,
    ids: &[Uuid],
) -> Result<Vec<ProposalRecord>, TableError> {
    let generation = active_generation(tx, schema, table_id).await?;
    let records = read_records(tx, schema, &generation, None, Some(ids), 1000).await?;
    let rec_ids: Vec<Uuid> = records.iter().map(|r| r.id).collect();
    let rows = tx
        .query(
            &format!(
                "SELECT i.row_id, i.incarnation, COALESCE(v.field_versions, i.field_versions) AS field_versions \
                 FROM {} i LEFT JOIN {} v ON v.generation_id=$3 AND v.row_id=i.row_id AND v.base_token=i.token \
                 WHERE i.table_id=$1 AND i.row_id=ANY($2::uuid[]) AND i.live",
                qualified(schema, "tf_table_identities"),
                qualified(schema, "tf_table_generation_versions"),
            ),
            &[&table_id, &rec_ids, &generation.id],
        )
        .await?;
    let mut by_id: HashMap<Uuid, (Uuid, HashMap<String, Uuid>)> = HashMap::new();
    for row in rows {
        let row_id: Uuid = row.try_get("row_id")?;
        let incarnation: Uuid = row.try_get("incarnation")?;
        let fv_val: Value = row.try_get("field_versions")?;
        let fv: HashMap<String, Uuid> = serde_json::from_value(fv_val).unwrap_or_default();
        by_id.insert(row_id, (incarnation, fv));
    }
    let mut out = Vec::with_capacity(records.len());
    for rec in records {
        let (incarnation, field_versions) = by_id
            .remove(&rec.id)
            .ok_or_else(|| TableError::Generation("stale-record".to_owned()))?;
        out.push(ProposalRecord {
            id: rec.id,
            values: rec.values,
            incarnation,
            field_versions,
        });
    }
    Ok(out)
}

struct UniqueKeyEntry {
    key_id: Uuid,
    serialized: String,
    digest: String,
}

fn unique_values(
    generation: &Generation,
    values: &TableValues,
) -> Result<Vec<UniqueKeyEntry>, TableError> {
    let mut out = Vec::new();
    for key in &generation.definition.unique_keys {
        let mut parts = Vec::with_capacity(key.field_ids.len());
        let mut has_null = false;
        for fid in &key.field_ids {
            let key_str = fid.hyphenated().to_string();
            let Some(val) = values.get(&key_str) else {
                has_null = true;
                break;
            };
            if val.is_null() {
                has_null = true;
                break;
            }
            let kind = val.get("kind").and_then(Value::as_str).unwrap_or("");
            let part = match kind {
                "numeric" => Value::String(decimal_key(
                    val.get("value").and_then(Value::as_str).unwrap_or(""),
                )),
                "text" | "date" | "timestamp" => val.get("value").cloned().unwrap_or(Value::Null),
                "boolean" => val.get("value").cloned().unwrap_or(Value::Null),
                "single-select" => val.get("optionId").cloned().unwrap_or(Value::Null),
                "relationship" => val
                    .get("recordIds")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .cloned()
                    .unwrap_or(Value::Null),
                _ => return Err(TableError::Generation("invalid-generation".to_owned())),
            };
            parts.push(part);
        }
        if has_null {
            continue;
        }
        let serialized = serde_json::to_string(&Value::Array(parts))?;
        let digest = hex::encode(Sha256::digest(serialized.as_bytes()));
        out.push(UniqueKeyEntry {
            key_id: key.id,
            serialized,
            digest,
        });
    }
    Ok(out)
}

pub async fn lock_unique_values(
    tx: &Transaction<'_>,
    schema: &str,
    generation: &Generation,
    snapshots: &[Option<&TableValues>],
) -> Result<(), TableError> {
    let mut keys = Vec::new();
    for snap in snapshots.iter().flatten() {
        for entry in unique_values(generation, snap)? {
            keys.push(format!(
                "{}/{}/{}",
                generation.id.hyphenated(),
                entry.key_id.hyphenated(),
                entry.digest
            ));
        }
    }
    keys.sort();
    keys.dedup();
    for key in keys {
        let full = format!("{schema}/{key}");
        tx.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,7703))",
            &[&full],
        )
        .await?;
    }
    Ok(())
}

pub async fn require_unique_generation(
    tx: &Transaction<'_>,
    schema: &str,
    generation_id: Uuid,
) -> Result<(), TableError> {
    let row = tx
        .query_opt(
            &format!(
                "SELECT 1 FROM {} WHERE generation_id=$1 LIMIT 1",
                qualified(schema, "tf_table_generation_conflicts")
            ),
            &[&generation_id],
        )
        .await?;
    if row.is_some() {
        return Err(TableError::Generation("duplicate-key".to_owned()));
    }
    Ok(())
}

pub async fn match_unique_record(
    tx: &Transaction<'_>,
    schema: &str,
    generation: &Generation,
    field_ids: &[Uuid],
    values: &TableValues,
) -> Result<Option<Uuid>, TableError> {
    let mut sorted_ids = field_ids.to_vec();
    sorted_ids.sort_unstable();
    let def_key = generation.definition.unique_keys.iter().find(|k| {
        let mut ks = k.field_ids.clone();
        ks.sort_unstable();
        ks == sorted_ids
    });
    let Some(def_key) = def_key else {
        return Err(TableError::Generation("invalid-generation".to_owned()));
    };
    let entry = unique_values(generation, values)?
        .into_iter()
        .find(|u| u.key_id == def_key.id)
        .ok_or_else(|| TableError::Generation("invalid-generation".to_owned()))?;
    let rows = tx
        .query(
            &format!(
                "SELECT row_id FROM {} WHERE generation_id=$1 AND key_id=$2 AND digest=$3 AND value=$4::text::jsonb LIMIT 2",
                qualified(schema, "tf_table_unique_values")
            ),
            &[&generation.id, &entry.key_id, &entry.digest, &entry.serialized],
        )
        .await?;
    if rows.len() > 1 {
        return Err(TableError::Generation("duplicate-key".to_owned()));
    }
    Ok(match rows.first() {
        Some(r) => Some(r.try_get("row_id")?),
        None => None,
    })
}

async fn replace_unique_values(
    tx: &Transaction<'_>,
    schema: &str,
    generation: &Generation,
    record_id: Uuid,
    values: Option<&TableValues>,
) -> Result<(), TableError> {
    let rel = qualified(schema, "tf_table_unique_values");
    let prev_rows = tx
        .query(
            &format!(
                "DELETE FROM {rel} WHERE generation_id=$1 AND row_id=$2 RETURNING key_id,digest"
            ),
            &[&generation.id, &record_id],
        )
        .await?;
    let mut check_pairs: Vec<(Uuid, String)> = Vec::new();
    for r in prev_rows {
        check_pairs.push((r.try_get("key_id")?, r.try_get("digest")?));
    }

    let keys = match values {
        Some(v) => unique_values(generation, v)?,
        None => Vec::new(),
    };
    for key in &keys {
        if generation.state != "building" {
            let dup = tx
                .query_opt(
                    &format!(
                        "SELECT 1 FROM {rel} WHERE generation_id=$1 AND key_id=$2 AND digest=$3 AND value=$4::text::jsonb AND row_id<>$5 LIMIT 1"
                    ),
                    &[&generation.id, &key.key_id, &key.digest, &key.serialized, &record_id],
                )
                .await?;
            if dup.is_some() {
                return Err(TableError::Generation("duplicate-key".to_owned()));
            }
        }
        tx.execute(
            &format!(
                "INSERT INTO {rel}(generation_id,key_id,row_id,digest,value) VALUES($1,$2,$3,$4,$5::text::jsonb)"
            ),
            &[&generation.id, &key.key_id, &record_id, &key.digest, &key.serialized],
        )
        .await?;
        check_pairs.push((key.key_id, key.digest.clone()));
    }

    if generation.state == "building" {
        let conflicts_rel = qualified(schema, "tf_table_generation_conflicts");
        for (kid, dig) in check_pairs {
            let rows = tx
                .query(
                    &format!("SELECT 1 FROM {rel} WHERE generation_id=$1 AND key_id=$2 AND digest=$3 LIMIT 2"),
                    &[&generation.id, &kid, &dig],
                )
                .await?;
            if rows.len() > 1 {
                tx.execute(
                    &format!(
                        "INSERT INTO {conflicts_rel}(generation_id,key_id,digest) VALUES($1,$2,$3) ON CONFLICT DO NOTHING"
                    ),
                    &[&generation.id, &kid, &dig],
                )
                .await?;
            } else {
                tx.execute(
                    &format!(
                        "DELETE FROM {conflicts_rel} WHERE generation_id=$1 AND key_id=$2 AND digest=$3"
                    ),
                    &[&generation.id, &kid, &dig],
                )
                .await?;
            }
        }
    }
    Ok(())
}

async fn write_physical_record_unchecked(
    tx: &Transaction<'_>,
    schema: &str,
    generation: &Generation,
    record_id: Uuid,
    token: Option<Uuid>,
    values: Option<&TableValues>,
) -> Result<(), TableError> {
    replace_unique_values(tx, schema, generation, record_id, values).await?;
    let phys = qualified(schema, &generation.physical_table);
    let Some(values) = values else {
        tx.execute(&format!("DELETE FROM {phys} WHERE id=$1"), &[&record_id])
            .await?;
        return Ok(());
    };
    let tok = token.ok_or_else(|| TableError::Invalid("missing token".to_owned()))?;

    let mut columns = vec!["id".to_owned(), "token".to_owned()];
    let mut casts: Vec<&'static str> = vec!["", ""];
    let mut owned_params: Vec<SqlParam> = vec![SqlParam::Uuid(record_id), SqlParam::Uuid(tok)];

    for field in &generation.definition.fields {
        let fid = field.id().hyphenated().to_string();
        columns.push(field_column(&fid)?);
        let val = values.get(&fid).unwrap_or(&Value::Null);
        let (param, cast) = encode_storage_param(field, val)?;
        owned_params.push(param);
        casts.push(cast);
    }

    let placeholders: Vec<String> = (0..columns.len())
        .map(|i| format!("${}{}", i + 1, casts[i]))
        .collect();
    let updates: Vec<String> = columns[1..]
        .iter()
        .map(|c| format!("{c}=EXCLUDED.{c}"))
        .collect();
    let sql = format!(
        "INSERT INTO {phys} ({}) VALUES({}) ON CONFLICT(id) DO UPDATE SET {}",
        columns.join(","),
        placeholders.join(","),
        updates.join(",")
    );
    let param_refs: Vec<&(dyn ToSql + Sync)> =
        owned_params.iter().map(SqlParam::as_tosql).collect();
    tx.execute(&sql, &param_refs).await?;
    Ok(())
}

enum SqlParam {
    Uuid(Uuid),
    OptUuid(Option<Uuid>),
    OptUuidVec(Option<Vec<Uuid>>),
    OptText(Option<String>),
    OptBool(Option<bool>),
}

impl SqlParam {
    fn as_tosql(&self) -> &(dyn ToSql + Sync) {
        match self {
            Self::Uuid(u) => u,
            Self::OptUuid(u) => u,
            Self::OptUuidVec(v) => v,
            Self::OptText(s) => s,
            Self::OptBool(b) => b,
        }
    }
}

fn encode_storage_param(
    field: &TableField,
    val: &Value,
) -> Result<(SqlParam, &'static str), TableError> {
    if val.is_null() {
        return Ok(match field {
            TableField::Boolean { .. } => (SqlParam::OptBool(None), ""),
            TableField::SingleSelect { .. } => (SqlParam::OptUuid(None), ""),
            TableField::MultiSelect { .. } => (SqlParam::OptUuidVec(None), ""),
            TableField::Relationship { cardinality, .. } | TableField::File { cardinality, .. } => {
                if cardinality == "one" {
                    (SqlParam::OptUuid(None), "")
                } else {
                    (SqlParam::OptUuidVec(None), "")
                }
            }
            TableField::Numeric { .. } => (SqlParam::OptText(None), "::text::numeric"),
            TableField::Date { .. } => (SqlParam::OptText(None), "::text::date"),
            TableField::Timestamp { .. } => (SqlParam::OptText(None), "::text::timestamptz"),
            TableField::Text { .. } | TableField::Actor { .. } => (SqlParam::OptText(None), ""),
        });
    }

    match field {
        TableField::Text { .. } => Ok((
            SqlParam::OptText(
                val.get("value")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            ),
            "",
        )),
        TableField::Numeric { .. } => Ok((
            SqlParam::OptText(
                val.get("value")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            ),
            "::text::numeric",
        )),
        TableField::Date { .. } => Ok((
            SqlParam::OptText(
                val.get("value")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            ),
            "::text::date",
        )),
        TableField::Timestamp { .. } => Ok((
            SqlParam::OptText(
                val.get("value")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            ),
            "::text::timestamptz",
        )),
        TableField::Boolean { .. } => Ok((
            SqlParam::OptBool(val.get("value").and_then(Value::as_bool)),
            "",
        )),
        TableField::SingleSelect { .. } => {
            let u = val
                .get("optionId")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok());
            Ok((SqlParam::OptUuid(u), ""))
        }
        TableField::MultiSelect { .. } => {
            let mut ids = parse_uuid_array(val.get("optionIds"))?;
            ids.sort_unstable();
            Ok((SqlParam::OptUuidVec(Some(ids)), ""))
        }
        TableField::Relationship { cardinality, .. } => {
            let mut ids = parse_uuid_array(val.get("recordIds"))?;
            if cardinality == "one" {
                Ok((SqlParam::OptUuid(ids.first().copied()), ""))
            } else {
                ids.sort_unstable();
                Ok((SqlParam::OptUuidVec(Some(ids)), ""))
            }
        }
        TableField::File { cardinality, .. } => {
            let mut ids = parse_uuid_array(val.get("fileIds"))?;
            if cardinality == "one" {
                Ok((SqlParam::OptUuid(ids.first().copied()), ""))
            } else {
                ids.sort_unstable();
                Ok((SqlParam::OptUuidVec(Some(ids)), ""))
            }
        }
        TableField::Actor { .. } => {
            let actor = val.get("actor");
            let ty = actor
                .and_then(|a| a.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let id = actor
                .and_then(|a| a.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            Ok((SqlParam::OptText(Some(format!("{ty}:{id}"))), ""))
        }
    }
}

fn parse_uuid_array(val: Option<&Value>) -> Result<Vec<Uuid>, TableError> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    arr.iter()
        .map(|v| {
            v.as_str()
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or_else(|| TableError::Invalid("invalid uuid in array".to_owned()))
        })
        .collect()
}

pub async fn replace_links(
    tx: &Transaction<'_>,
    schema: &str,
    generation: &Generation,
    record_id: Uuid,
    values: Option<&TableValues>,
) -> Result<(), TableError> {
    let rel = qualified(schema, "tf_table_generation_links");
    tx.execute(
        &format!("DELETE FROM {rel} WHERE generation_id=$1 AND source_row=$2"),
        &[&generation.id, &record_id],
    )
    .await?;
    let Some(values) = values else {
        return Ok(());
    };
    for field in &generation.definition.fields {
        if let TableField::Relationship {
            id: field_id,
            target_table_id,
            inverse_cardinality,
            ..
        } = field
        {
            let fid = field_id.hyphenated().to_string();
            let Some(val) = values.get(&fid) else {
                continue;
            };
            if val.get("kind").and_then(Value::as_str) != Some("relationship") {
                continue;
            }
            let rids = parse_uuid_array(val.get("recordIds"))?;
            let inv_one = inverse_cardinality == "one";
            for target in rids {
                tx.execute(
                    &format!(
                        "INSERT INTO {rel}(source_table,source_row,field_id,target_table,target_row,inverse_one,generation_id) \
                         VALUES($1,$2,$3,$4,$5,$6,$7)"
                    ),
                    &[
                        &generation.table_id,
                        &record_id,
                        field_id,
                        target_table_id,
                        &target,
                        &inv_one,
                        &generation.id,
                    ],
                )
                .await?;
            }
        }
    }
    Ok(())
}

pub async fn create_generation(
    tx: &Transaction<'_>,
    schema: &str,
    definition: &TableDefinition,
    revision: &str,
) -> Result<Generation, TableError> {
    lock_catalogs(tx, schema, &[definition.id], true).await?;
    let existing = tx
        .query_opt(
            &format!(
                "SELECT id, table_id, revision, definition, physical_table, state FROM {} WHERE table_id=$1 AND revision=$2",
                qualified(schema, "tf_table_generations")
            ),
            &[&definition.id, &revision],
        )
        .await?;
    if let Some(row) = existing {
        return parse_generation_row(&row, false);
    }

    let id = Uuid::new_v4();
    let physical = format!("g_{}", id.simple());
    let non_table = non_table_asset_ids_sql(tx, schema).await?;
    let reserved = format!("EXISTS (SELECT 1 FROM ({non_table}) reserved WHERE id=$1)");
    tx.execute(
        &format!(
            "INSERT INTO {} (id,owning_team_id,physical_table,display_name,target_revision) \
             SELECT $1,$2,$3,$4,$5 WHERE NOT {reserved} ON CONFLICT(id) DO NOTHING",
            qualified(schema, "tf_table_catalog")
        ),
        &[
            &definition.id,
            &definition.owning_team_id,
            &physical,
            &definition.label,
            &revision,
        ],
    )
    .await?;
    let owner: Option<Uuid> = tx
        .query_opt(
            &format!(
                "SELECT owning_team_id FROM {} WHERE id=$1 AND NOT {reserved}",
                qualified(schema, "tf_table_catalog")
            ),
            &[&definition.id],
        )
        .await?
        .and_then(|r| r.try_get("owning_team_id").ok());
    if owner != Some(definition.owning_team_id) {
        return Err(TableError::Generation("invalid-generation".to_owned()));
    }
    let def_json = serde_json::to_value(definition)?;
    tx.execute(
        &format!(
            "INSERT INTO {} (id,table_id,revision,definition,physical_table) VALUES ($1,$2,$3,$4,$5)",
            qualified(schema, "tf_table_generations")
        ),
        &[&id, &definition.id, &revision, &def_json, &physical],
    )
    .await?;
    let mut col_defs = vec![
        "id uuid PRIMARY KEY".to_owned(),
        "token uuid NOT NULL".to_owned(),
    ];
    for field in &definition.fields {
        col_defs.push(field_ddl(field)?);
    }
    let phys_rel = qualified(schema, &physical);
    tx.execute(
        &format!("CREATE TABLE {phys_rel} ({})", col_defs.join(", ")),
        &[],
    )
    .await?;
    tx.execute(
        &format!(
            "REVOKE ALL ON {phys_rel} FROM {}",
            escape_identifier(&format!("{schema}_runtime"))
        ),
        &[],
    )
    .await?;
    Ok(Generation {
        id,
        table_id: definition.id,
        revision: revision.to_owned(),
        definition: definition.clone(),
        physical_table: physical,
        state: "building".to_owned(),
    })
}

fn field_ddl(field: &TableField) -> Result<String, TableError> {
    let fid = field.id().hyphenated().to_string();
    let name = field_column(&fid)?;
    let sql_type = match field {
        TableField::Text { max_length, .. } => format!("varchar({max_length}) COLLATE \"C\""),
        TableField::Numeric {
            precision, scale, ..
        } => format!("numeric({precision},{scale})"),
        TableField::Boolean { .. } => "boolean".to_owned(),
        TableField::Date { .. } => "date".to_owned(),
        TableField::Timestamp { .. } => "timestamptz(3)".to_owned(),
        TableField::SingleSelect { .. } => "uuid".to_owned(),
        TableField::MultiSelect { .. } => "uuid[]".to_owned(),
        TableField::Relationship { cardinality, .. } | TableField::File { cardinality, .. } => {
            if cardinality == "one" {
                "uuid".to_owned()
            } else {
                "uuid[]".to_owned()
            }
        }
        TableField::Actor { .. } => "varchar(43) COLLATE \"C\"".to_owned(),
    };
    let mut checks = Vec::new();
    match field {
        TableField::SingleSelect { options, .. } => {
            let opts = options
                .iter()
                .filter(|o| !o.retired)
                .map(|o| format!("{}::uuid", escape_literal(&o.id.hyphenated().to_string())))
                .collect::<Vec<_>>()
                .join(",");
            checks.push(format!("{name}=ANY(ARRAY[{opts}]::uuid[])"));
        }
        TableField::MultiSelect {
            options, required, ..
        } => {
            let opts = options
                .iter()
                .filter(|o| !o.retired)
                .map(|o| format!("{}::uuid", escape_literal(&o.id.hyphenated().to_string())))
                .collect::<Vec<_>>()
                .join(",");
            checks.push(format!("{name}<@ARRAY[{opts}]::uuid[]"));
            checks.push(format!("cardinality({name})<=256"));
            checks.push(format!("array_position({name}, NULL) IS NULL"));
            if *required {
                checks.push(format!("cardinality({name})>0"));
            }
        }
        TableField::Relationship {
            cardinality,
            required,
            ..
        }
        | TableField::File {
            cardinality,
            required,
            ..
        } if cardinality == "many" => {
            checks.push(format!("cardinality({name})<=256"));
            checks.push(format!("array_position({name}, NULL) IS NULL"));
            if *required {
                checks.push(format!("cardinality({name})>0"));
            }
        }
        TableField::Actor { .. } => {
            checks.push(format!(
                "{name} ~ '^(member|agent):[0-9a-f]{{8}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{12}}$'"
            ));
        }
        TableField::Date { .. } => {
            checks.push(format!(
                "{name} BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'"
            ));
        }
        TableField::Timestamp { .. } => {
            checks.push(format!(
                "{name} BETWEEN TIMESTAMPTZ '0001-01-01 00:00:00+00' AND TIMESTAMPTZ '9999-12-31 23:59:59.999+00'"
            ));
        }
        _ => {}
    }
    let not_null = if field.required() { " NOT NULL" } else { "" };
    let check_sql: String = checks
        .into_iter()
        .map(|c| format!(" CHECK ({c})"))
        .collect();
    Ok(format!("{name} {sql_type}{not_null}{check_sql}"))
}

pub async fn write_generation_record(
    tx: &Transaction<'_>,
    schema: &str,
    generation_id: Uuid,
    record_id: Uuid,
    token: Uuid,
    values: Option<&TableValues>,
) -> Result<(), TableError> {
    let generation = generation_by_id(tx, schema, generation_id).await?;
    lock_catalogs(tx, schema, &[generation.table_id], false).await?;
    let state: Option<String> = tx
        .query_opt(
            &format!(
                "SELECT state FROM {} WHERE id=$1",
                qualified(schema, "tf_table_generations")
            ),
            &[&generation.id],
        )
        .await?
        .and_then(|r| r.try_get("state").ok());
    if state.as_deref() != Some("building") {
        return Err(TableError::Generation("invalid-generation".to_owned()));
    }
    let validated = match values {
        Some(v) => Some(validate_record(&generation.definition, v)?),
        None => None,
    };
    let before = read_record(tx, schema, &generation, record_id).await?;
    lock_unique_values(
        tx,
        schema,
        &generation,
        &[before.as_ref().map(|b| &b.values), validated.as_ref()],
    )
    .await?;
    lock_identities(
        tx,
        schema,
        &[Endpoint {
            table_id: generation.table_id,
            record_id,
        }],
    )
    .await?;
    let current = identity(tx, schema, generation.table_id, record_id).await?;
    let Some(current) = current else {
        return Err(TableError::Generation("stale-record".to_owned()));
    };
    if current.token != token || current.live != validated.is_some() {
        return Err(TableError::Generation("stale-record".to_owned()));
    }
    write_physical_record_unchecked(
        tx,
        schema,
        &generation,
        record_id,
        validated.as_ref().map(|_| token),
        validated.as_ref(),
    )
    .await?;
    replace_links(tx, schema, &generation, record_id, validated.as_ref()).await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn stage_transform_history(
    tx: &Transaction<'_>,
    schema: &str,
    generation: &Generation,
    record_id: Uuid,
    token: Uuid,
    before: &TableValues,
    values: &TableValues,
    actor: &Value,
) -> Result<(), TableError> {
    let mut keys: HashSet<&String> = HashSet::new();
    keys.extend(before.keys());
    keys.extend(values.keys());
    let mut changed: Vec<Uuid> = Vec::new();
    for k in keys {
        if before.get(k) != values.get(k) {
            changed.push(
                Uuid::parse_str(k)
                    .map_err(|_| TableError::Invalid(format!("invalid field id {k}")))?,
            );
        }
    }
    let rel = qualified(schema, "tf_table_row_history_data");
    if changed.is_empty() {
        tx.execute(
            &format!(
                "DELETE FROM {rel} WHERE generation_id=$1 AND row_id=$2 AND operation='transform'"
            ),
            &[&generation.id, &record_id],
        )
        .await?;
        return Ok(());
    }
    let id = Uuid::new_v4();
    let vals_json = Value::Object(values.clone());
    let before_json = Value::Object(before.clone());
    tx.execute(
        &format!(
            "INSERT INTO {rel}(id,table_id,row_id,generation_id,token,actor,operation,field_ids,values,before_values) \
             VALUES($1,$2,$3,$4,$5,$6,'transform',$7,$8,$9) \
             ON CONFLICT(generation_id,row_id) WHERE operation='transform' \
             DO UPDATE SET token=EXCLUDED.token,field_ids=EXCLUDED.field_ids,values=EXCLUDED.values,before_values=EXCLUDED.before_values"
        ),
        &[
            &id,
            &generation.table_id,
            &record_id,
            &generation.id,
            &token,
            actor,
            &changed,
            &vals_json,
            &before_json,
        ],
    )
    .await?;
    Ok(())
}

pub async fn activate_reverse_fields(
    tx: &Transaction<'_>,
    schema: &str,
    generation: &Generation,
) -> Result<(), TableError> {
    let reverses = qualified(schema, "tf_table_reverse_fields");
    tx.execute(
        &format!("DELETE FROM {reverses} WHERE source_table=$1"),
        &[&generation.table_id],
    )
    .await?;
    for field in &generation.definition.fields {
        let fid = field.id();
        let conflict = tx
            .query_opt(
                &format!("SELECT 1 FROM {reverses} WHERE target_table=$1 AND field_id=$2"),
                &[&generation.table_id, &fid],
            )
            .await?;
        if conflict.is_some() {
            return Err(TableError::Generation("reverse-conflict".to_owned()));
        }
        if let TableField::Relationship {
            target_table_id,
            inverse_cardinality,
            reverse: Some(rev),
            ..
        } = field
        {
            let target = if *target_table_id == generation.table_id {
                generation.clone()
            } else {
                active_generation(tx, schema, *target_table_id).await?
            };
            if target
                .definition
                .fields
                .iter()
                .any(|c| c.id() == rev.field_id)
            {
                return Err(TableError::Generation("reverse-conflict".to_owned()));
            }
            tx.execute(
                &format!(
                    "INSERT INTO {reverses}(target_table,field_id,source_table,source_field,label,cardinality) \
                     VALUES($1,$2,$3,$4,$5,$6)"
                ),
                &[
                    target_table_id,
                    &rev.field_id,
                    &generation.table_id,
                    &fid,
                    &rev.label,
                    inverse_cardinality,
                ],
            )
            .await?;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn persist_mutation(
    tx: &Transaction<'_>,
    schema: &str,
    generation: &Generation,
    record_id: Uuid,
    before: Option<&TableValues>,
    values: Option<&TableValues>,
    actor: &Value,
    operation: &str,
    written_field_ids: Option<&[String]>,
    imported: bool,
) -> Result<Uuid, TableError> {
    let cardinality_changed = before.is_some() != values.is_some();
    let phys = qualified(schema, &generation.physical_table);
    let was_empty = cardinality_changed
        && !imported
        && tx
            .query_opt(&format!("SELECT 1 FROM {phys} LIMIT 1"), &[])
            .await?
            .is_none();

    if values.is_none() {
        prepare_record_deletion(tx, schema, generation.table_id, record_id).await?;
    }

    let token = Uuid::new_v4();
    let written: Vec<String> = if operation == "update"
        && let Some(w) = written_field_ids
    {
        w.to_vec()
    } else {
        generation
            .definition
            .fields
            .iter()
            .map(|f| f.id().hyphenated().to_string())
            .collect()
    };
    let mut versions_map = serde_json::Map::new();
    for id in &written {
        versions_map.insert(id.clone(), Value::String(token.hyphenated().to_string()));
    }
    let versions_json = Value::Object(versions_map);
    let live = values.is_some();
    tx.execute(
        &format!(
            "INSERT INTO {} AS i(table_id,row_id,token,live,incarnation,field_versions) \
             VALUES($1,$2,$3,$4,$3,$5) \
             ON CONFLICT(table_id,row_id) DO UPDATE SET \
               token=EXCLUDED.token, \
               live=EXCLUDED.live, \
               incarnation=CASE WHEN i.live AND EXCLUDED.live THEN i.incarnation ELSE EXCLUDED.incarnation END, \
               field_versions=COALESCE((SELECT v.field_versions FROM {} v WHERE v.generation_id=$6 AND v.row_id=i.row_id AND v.base_token=i.token),i.field_versions) || EXCLUDED.field_versions, \
               updated_at=clock_timestamp()",
            qualified(schema, "tf_table_identities"),
            qualified(schema, "tf_table_generation_versions"),
        ),
        &[&generation.table_id, &record_id, &token, &live, &versions_json, &generation.id],
    )
    .await?;

    write_physical_record_unchecked(
        tx,
        schema,
        generation,
        record_id,
        values.map(|_| token),
        values,
    )
    .await?;
    if values.is_some() {
        replace_links(tx, schema, generation, record_id, values).await?;
    }

    let mut all_keys: HashSet<String> = HashSet::new();
    if let Some(b) = before {
        all_keys.extend(b.keys().cloned());
    }
    if let Some(v) = values {
        all_keys.extend(v.keys().cloned());
    }
    let changed_fields: Vec<Uuid> = all_keys
        .into_iter()
        .filter(|id| {
            before.is_none()
                || values.is_none()
                || !equal_values(
                    before.and_then(|b| b.get(id)),
                    values.and_then(|v| v.get(id)),
                )
        })
        .map(|id| {
            Uuid::parse_str(&id).map_err(|_| TableError::Invalid(format!("invalid field id {id}")))
        })
        .collect::<Result<_, _>>()?;
    let hid = history_id();
    let values_json = Value::Object(values.or(before).cloned().unwrap_or_default());
    let before_json = before.map(|b| Value::Object(b.clone()));
    tx.execute(
        &format!(
            "INSERT INTO {}(id,table_id,row_id,generation_id,token,actor,operation,field_ids,values,before_values) \
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
            qualified(schema, "tf_table_row_history_data")
        ),
        &[
            &hid,
            &generation.table_id,
            &record_id,
            &generation.id,
            &token,
            actor,
            &operation,
            &changed_fields,
            &values_json,
            &before_json,
        ],
    )
    .await?;

    if cardinality_changed
        && !imported
        && (was_empty
            || tx
                .query_opt(&format!("SELECT 1 FROM {phys} LIMIT 1"), &[])
                .await?
                .is_none())
    {
        record_table_recommendation_change(tx, schema, generation.table_id, "rows", false).await?;
    }
    Ok(token)
}

async fn prepare_record_deletion(
    tx: &Transaction<'_>,
    schema: &str,
    table_id: Uuid,
    record_id: Uuid,
) -> Result<(), TableError> {
    let links_rel = qualified(schema, "tf_table_generation_links");
    let linked = tx
        .query_opt(
            &format!(
                "SELECT 1 FROM {links_rel} l JOIN {} g ON g.id=l.generation_id \
                 WHERE l.target_table=$1 AND l.target_row=$2 \
                   AND (g.state='active' OR EXISTS(SELECT 1 FROM {} e WHERE e.target_generation=g.id \
                     AND e.phase IN ('copying','reconciling') \
                     AND COALESCE((SELECT c.operation FROM {} c WHERE c.proposal_id=e.proposal_id ORDER BY c.sequence DESC LIMIT 1),'resume')<>'cancel')) \
                   AND NOT(l.source_table=$1 AND l.source_row=$2) LIMIT 1",
                qualified(schema, "tf_table_generations"),
                qualified(schema, "tf_table_executions"),
                qualified(schema, "tf_table_proposal_controls"),
            ),
            &[&table_id, &record_id],
        )
        .await?;
    if linked.is_some() {
        return Err(TableError::Generation("linked-record".to_owned()));
    }
    tx.execute(
        &format!("DELETE FROM {links_rel} WHERE source_table=$1 AND source_row=$2"),
        &[&table_id, &record_id],
    )
    .await?;
    tx.execute(
        &format!("DELETE FROM {links_rel} WHERE target_table=$1 AND target_row=$2"),
        &[&table_id, &record_id],
    )
    .await?;
    Ok(())
}

fn equal_values(a: Option<&Value>, b: Option<&Value>) -> bool {
    let a = a.unwrap_or(&Value::Null);
    let b = b.unwrap_or(&Value::Null);
    if a.get("kind").and_then(Value::as_str) == Some("numeric")
        && b.get("kind").and_then(Value::as_str) == Some("numeric")
    {
        return decimal_key(a.get("value").and_then(Value::as_str).unwrap_or(""))
            == decimal_key(b.get("value").and_then(Value::as_str).unwrap_or(""));
    }
    a == b
}

pub async fn prune_history_values(
    tx: &Transaction<'_>,
    schema: &str,
    limit: i64,
) -> Result<u64, TableError> {
    let clamped = limit.clamp(1, 1000);
    let hist_rel = qualified(schema, "tf_table_row_history_data");
    let count = tx
        .execute(
            &format!(
                "WITH expired AS ( \
                   SELECT h.id FROM {hist_rel} h JOIN {} g ON g.id=h.generation_id \
                   WHERE (CASE WHEN h.operation='transform' THEN g.activated_at+interval '30 days' ELSE h.recoverable_until END)<=clock_timestamp() \
                     AND (h.values IS NOT NULL OR h.before_values IS NOT NULL) \
                     AND NOT EXISTS(SELECT 1 FROM {} p WHERE p.history_id=h.id) \
                   ORDER BY h.id LIMIT $1 FOR UPDATE OF h SKIP LOCKED \
                 ) UPDATE {hist_rel} h SET values=NULL,before_values=NULL FROM expired WHERE h.id=expired.id",
                qualified(schema, "tf_table_generations"),
                qualified(schema, "tf_table_history_holds"),
            ),
            &[&clamped],
        )
        .await?;
    Ok(count)
}

pub async fn record_table_recommendation_change(
    tx: &Transaction<'_>,
    schema: &str,
    table_id: Uuid,
    kind: &str,
    invalidate: bool,
) -> Result<(), TableError> {
    let members_rows = tx
        .query(
            &format!(
                "SELECT m.id FROM {} m WHERE m.removed_at IS NULL \
                 AND (m.role='admin' OR EXISTS( \
                   SELECT 1 FROM {} g WHERE g.permission = ANY(ARRAY['table.row.read']::text[]) \
                     AND (g.asset_id=$1 OR g.asset_id=(SELECT owning_team_id FROM {} WHERE id=$1)) \
                     AND EXISTS(SELECT 1 FROM {} tm WHERE tm.team_id=g.team_id AND tm.membership_id=m.id) \
                 )) ORDER BY m.id",
                qualified(schema, "tf_memberships"),
                qualified(schema, "tf_grants"),
                qualified(schema, "tf_table_catalog"),
                qualified(schema, "tf_member_teams"),
            ),
            &[&table_id],
        )
        .await?;
    let mut membership_ids = Vec::with_capacity(members_rows.len());
    for row in members_rows {
        membership_ids.push(row.try_get::<_, Uuid>("id")?);
    }
    let source_id = table_id.hyphenated().to_string();
    record_recommendation_change(
        tx,
        schema,
        Uuid::new_v4(),
        kind,
        &source_id,
        &membership_ids,
        invalidate,
    )
    .await?;
    Ok(())
}
