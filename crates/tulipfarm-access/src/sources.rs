use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_postgres::Transaction;
use tulipfarm_workspace_storage::qualified;
use uuid::Uuid;

use crate::{AccessError, HumanActor, LockMode, can_access_table, lock_authorization};

pub type SourceDependency = Value;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ImportReference {
    File {
        #[serde(rename = "attachmentId")]
        attachment_id: Uuid,
        #[serde(rename = "contentDigest")]
        content_digest: String,
    },
    Result {
        #[serde(rename = "resultId")]
        result_id: Uuid,
    },
}

pub async fn require_no_mcp_derived(
    _tx: &Transaction<'_>,
    sources: &[SourceDependency],
) -> Result<(), AccessError> {
    for src in sources {
        if let Some(kind) = src.get("kind").and_then(Value::as_str)
            && kind == "mcp-integration"
            && !src.get("catalog").and_then(Value::as_bool).unwrap_or(false)
        {
            return Err(AccessError::McpEgressDenied);
        }
    }
    Ok(())
}

pub async fn require_table_sources(
    tx: &Transaction<'_>,
    schema: &str,
    workspace_id: Uuid,
    actor: &HumanActor,
    sources: &[SourceDependency],
) -> Result<(), AccessError> {
    lock_authorization(tx, schema, LockMode::Read, true).await?;
    require_no_mcp_derived(tx, sources).await?;

    let allowed_fn = qualified(schema, "tf_table_source_allowed");
    let knowledge_fn = qualified(schema, "tf_table_knowledge_sources");
    let workflow_fn = qualified(schema, "tf_table_workflow_source");
    let ws_str = workspace_id.hyphenated().to_string().to_lowercase();

    for source in sources {
        let Some(kind) = source.get("kind").and_then(Value::as_str) else {
            return Err(AccessError::Denied);
        };
        match kind {
            "github-personal" | "unknown" | "unavailable" | "personal-memory" => {
                return Err(AccessError::Denied);
            }
            "table-rows" | "table-schema" => {
                let table_id = source
                    .get("tableId")
                    .and_then(Value::as_str)
                    .and_then(|s| Uuid::parse_str(s).ok())
                    .ok_or(AccessError::Denied)?;
                if !can_access_table(tx, schema, actor, table_id, "table.row.read").await? {
                    return Err(AccessError::Denied);
                }
            }
            "knowledge-document" => {
                if source.get("workspaceId").and_then(Value::as_str) != Some(ws_str.as_str()) {
                    return Err(AccessError::Denied);
                }
                let row = tx
                    .query_one(
                        &format!("SELECT {knowledge_fn}($1,$2,$3) AS sources"),
                        &[&actor.membership_id, &actor.user_id, source],
                    )
                    .await?;
                let nested: Option<Value> = row.try_get("sources")?;
                let Some(Value::Array(items)) = nested else {
                    return Err(AccessError::Denied);
                };
                for item in &items {
                    if item.get("kind").and_then(Value::as_str) != Some("knowledge-document") {
                        let allowed: bool = tx
                            .query_one(
                                &format!("SELECT {allowed_fn}($1,$2,$3) AS allowed"),
                                &[&actor.membership_id, &actor.user_id, item],
                            )
                            .await?
                            .try_get("allowed")?;
                        if !allowed {
                            return Err(AccessError::Denied);
                        }
                    }
                }
            }
            "workflow-definition" | "workflow-provider" => {
                let row = tx
                    .query_one(
                        &format!("SELECT {workflow_fn}($1,$2,$3) AS targets"),
                        &[&actor.membership_id, &actor.user_id, source],
                    )
                    .await?;
                let targets: Option<Value> = row.try_get("targets")?;
                let Some(ids) = targets
                    .as_ref()
                    .and_then(|v| v.get("tableIds"))
                    .and_then(Value::as_array)
                else {
                    return Err(AccessError::Denied);
                };
                for id_val in ids {
                    let tid = id_val
                        .as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                        .ok_or(AccessError::Denied)?;
                    if !can_access_table(tx, schema, actor, tid, "table.row.read").await? {
                        return Err(AccessError::Denied);
                    }
                }
            }
            _ => {
                let allowed: bool = tx
                    .query_one(
                        &format!("SELECT {allowed_fn}($1,$2,$3) AS allowed"),
                        &[&actor.membership_id, &actor.user_id, source],
                    )
                    .await?
                    .try_get("allowed")?;
                if !allowed {
                    return Err(AccessError::Denied);
                }
            }
        }
    }
    Ok(())
}

pub async fn current_table_sources(
    tx: &Transaction<'_>,
    schema: &str,
    sources: &[SourceDependency],
) -> Result<Vec<SourceDependency>, AccessError> {
    let mut ids: Vec<Uuid> = Vec::new();
    for s in sources {
        if matches!(
            s.get("kind").and_then(Value::as_str),
            Some("table-rows" | "table-schema")
        ) && let Some(tid) = s
            .get("tableId")
            .and_then(Value::as_str)
            .and_then(|v| Uuid::parse_str(v).ok())
        {
            ids.push(tid);
        }
    }
    ids.sort();
    ids.dedup();
    if ids.is_empty() {
        return Ok(sources.to_vec());
    }
    let rows = tx
        .query(
            &format!(
                "SELECT id, applied_revision AS applied, target_revision AS target \
                 FROM {} WHERE id = ANY($1::uuid[])",
                qualified(schema, "tf_table_catalog")
            ),
            &[&ids],
        )
        .await?;
    let mut map: HashMap<Uuid, (Option<String>, String)> = HashMap::new();
    for row in rows {
        let id: Uuid = row.try_get("id")?;
        let applied: Option<String> = row.try_get("applied")?;
        let target: String = row.try_get("target")?;
        map.insert(id, (applied, target));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(sources.len());
    for source in sources {
        let mut updated = source.clone();
        if let Some(kind) = updated.get("kind").and_then(Value::as_str)
            && matches!(kind, "table-rows" | "table-schema")
            && let Some(tid) = updated
                .get("tableId")
                .and_then(Value::as_str)
                .and_then(|v| Uuid::parse_str(v).ok())
            && let Some((applied, target)) = map.get(&tid)
        {
            let rev = if kind == "table-schema" {
                Some(target.clone())
            } else {
                applied.clone()
            };
            if let (Some(r), Some(obj)) = (rev, updated.as_object_mut()) {
                obj.insert("revision".to_owned(), Value::String(r));
            }
        }
        let key = serde_json::to_string(&updated).unwrap_or_default();
        if seen.insert(key) {
            out.push(updated);
        }
    }
    Ok(out)
}

pub async fn require_table_files(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    file_ids: &[Uuid],
) -> Result<(), AccessError> {
    if file_ids.is_empty() {
        return Ok(());
    }
    if file_ids.len() > 256 {
        return Err(AccessError::Denied);
    }
    lock_authorization(tx, schema, LockMode::Read, true).await?;
    let mut unique = file_ids.to_vec();
    unique.sort();
    unique.dedup();
    let file_fn = qualified(schema, "tf_table_file_allowed");
    let rows = tx
        .query(
            &format!("SELECT id FROM unnest($3::uuid[]) AS id WHERE {file_fn}($1,$2,id)"),
            &[&actor.membership_id, &actor.user_id, &unique],
        )
        .await?;
    let mut readable = HashSet::with_capacity(rows.len());
    for row in rows {
        readable.insert(row.try_get::<_, Uuid>("id")?);
    }
    if unique.iter().any(|id| !readable.contains(id)) {
        return Err(AccessError::Denied);
    }
    Ok(())
}

pub async fn require_table_import_reference(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    conversation_id: Uuid,
    reference: &ImportReference,
) -> Result<(), AccessError> {
    lock_authorization(tx, schema, LockMode::Read, true).await?;
    let allowed: bool = match reference {
        ImportReference::File {
            attachment_id,
            content_digest,
        } => {
            if content_digest.len() != 64
                || !content_digest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return Err(AccessError::Denied);
            }
            let att_fn = qualified(schema, "tf_table_attachment_allowed");
            tx.query_one(
                &format!("SELECT {att_fn}($1,$2,$3,$4,$5) AS allowed"),
                &[
                    &actor.membership_id,
                    &actor.user_id,
                    &conversation_id,
                    attachment_id,
                    content_digest,
                ],
            )
            .await?
            .try_get("allowed")?
        }
        ImportReference::Result { result_id } => {
            let res_fn = qualified(schema, "tf_table_import_result_allowed");
            tx.query_one(
                &format!("SELECT {res_fn}($1,$2,$3,$4) AS allowed"),
                &[
                    &actor.membership_id,
                    &actor.user_id,
                    &conversation_id,
                    result_id,
                ],
            )
            .await?
            .try_get("allowed")?
        }
    };
    if !allowed {
        return Err(AccessError::Denied);
    }
    Ok(())
}
