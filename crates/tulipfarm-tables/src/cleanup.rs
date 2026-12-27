use std::collections::HashSet;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use tokio_postgres::Transaction;
use tulipfarm_access::{LockMode, lock_authorization};
use tulipfarm_workspace_storage::{
    MaintenanceCapability, WorkspaceStorageError, escape_identifier, qualified,
    with_maintenance_transaction,
};
use uuid::Uuid;

use crate::canonical::table_proposal_digest;
use crate::error::TableError;
use crate::store::{
    WORKSPACE_MEMBER_PHOTO_FIELD, field_column, lock_catalogs, prune_history_values,
    workspace_members_table_id,
};

const PROPOSAL_COPIES: &[&str] = &[
    "tf_table_proposal_matches",
    "tf_table_proposal_freshness",
    "tf_table_proposal_capture",
];

const GENERATION_DATA_TABLES: &[&str] = &[
    "tf_table_generation_links",
    "tf_table_unique_values",
    "tf_table_generation_conflicts",
    "tf_table_generation_versions",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CleanupResult {
    Completed,
    More,
    Deferred,
}

impl CleanupResult {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::More => "more",
            Self::Deferred => "deferred",
        }
    }
}

pub async fn run_table_cleanup_batch(
    migration_connection_string: &str,
    workspace_id: &str,
    batch_rows: i64,
) -> Result<CleanupResult, TableError> {
    let limit = batch_rows.clamp(1, 1000);
    let database = retry_authorization("database", workspace_id, || {
        run_database_cleanup_tx(migration_connection_string, workspace_id, limit)
    })
    .await?;

    let imports = retry_authorization("import-objects", workspace_id, || {
        run_import_objects_cleanup_tx(migration_connection_string, workspace_id, limit)
    })
    .await?;

    Ok(match (database, imports) {
        (Some(CleanupResult::More), _) | (_, Some(true)) => CleanupResult::More,
        (None, _) | (_, None) => CleanupResult::Deferred,
        (Some(result), Some(false)) => result,
    })
}

async fn retry_authorization<F, Fut, T>(
    stage: &'static str,
    workspace_id: &str,
    mut op: F,
) -> Result<Option<T>, TableError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, TableError>>,
{
    for attempt in 0u64.. {
        let err = match op().await {
            Ok(value) => return Ok(Some(value)),
            Err(err) => err,
        };
        let pg_code = err.pg_code();
        if pg_code != Some("55P03") {
            if !err.is_schema_pending() {
                tracing::warn!(
                    operation = "table.cleanup",
                    %workspace_id,
                    stage,
                    pg_code,
                    "table-cleanup-stage-failed"
                );
            }
            return Err(err);
        }
        if attempt >= 2 {
            tracing::info!(
                operation = "table.cleanup",
                %workspace_id,
                stage,
                "table-cleanup-deferred"
            );
            return Ok(None);
        }
        tokio::time::sleep(Duration::from_millis(50 * (attempt + 1))).await;
    }
    unreachable!()
}

async fn run_database_cleanup_tx(
    conn_str: &str,
    workspace_id: &str,
    limit: i64,
) -> Result<CleanupResult, TableError> {
    let ws_id = workspace_id.to_owned();
    with_maintenance_transaction(
        conn_str,
        workspace_id,
        MaintenanceCapability::Migration,
        move |tx, names| {
            let schema = names.schema.clone();
            let ws_id = ws_id.clone();
            Box::pin(async move {
                tx.batch_execute(
                    "SET LOCAL lock_timeout='250ms'; SET LOCAL transaction_timeout='2s'; SET LOCAL statement_timeout='1500ms'",
                )
                .await?;

                if !has_cleanup_candidates(tx, &schema)
                    .await
                    .map_err(map_to_ws_err)?
                {
                    return Ok(CleanupResult::Completed);
                }

                if prune_proposals(tx, &schema, limit)
                    .await
                    .map_err(map_to_ws_err)?
                {
                    return Ok(CleanupResult::More);
                }

                let pruned = prune_history_values(tx, &schema, limit)
                    .await
                    .map_err(map_to_ws_err)?;
                if pruned > 0 {
                    return Ok(CleanupResult::More);
                }

                let receipts = tx
                    .execute(
                        &format!(
                            "WITH expired AS ( \
                               SELECT r.membership_id,r.table_id,r.request_id FROM {} r \
                               WHERE r.created_at<=clock_timestamp()-interval '30 days' AND r.input IS NOT NULL \
                                 AND NOT EXISTS(SELECT 1 FROM {} h \
                                   JOIN {} hold ON hold.history_id=h.id \
                                   WHERE h.table_id=r.table_id AND h.row_id=(r.result->>'id')::uuid) \
                               ORDER BY r.created_at,r.membership_id,r.table_id,r.request_id LIMIT $1 FOR UPDATE OF r SKIP LOCKED \
                             ) UPDATE {} r \
                               SET input=NULL,result=jsonb_build_object('kind','expired','id',r.result->'id','token',r.result->'token') \
                               FROM expired e WHERE (r.membership_id,r.table_id,r.request_id)=(e.membership_id,e.table_id,e.request_id)",
                            qualified(&schema, "tf_table_row_requests"),
                            qualified(&schema, "tf_table_row_history_data"),
                            qualified(&schema, "tf_table_history_holds"),
                            qualified(&schema, "tf_table_row_requests"),
                        ),
                        &[&limit],
                    )
                    .await?;
                if receipts > 0 {
                    return Ok(CleanupResult::More);
                }

                let eligible = eligible_retired_generation_sql(&schema);
                let gen_row = tx
                    .query_opt(
                        &format!(
                            "SELECT g.id, g.table_id, g.state, g.physical_table \
                             FROM {} g WHERE {eligible} ORDER BY g.created_at, g.id LIMIT 1 FOR UPDATE OF g",
                            qualified(&schema, "tf_table_generations")
                        ),
                        &[],
                    )
                    .await?;
                let Some(gen_row) = gen_row else {
                    let pruned_imgs = prune_member_images(tx, &schema, &ws_id, limit)
                        .await
                        .map_err(map_to_ws_err)?;
                    return Ok(if pruned_imgs > 0 {
                        CleanupResult::More
                    } else {
                        CleanupResult::Completed
                    });
                };

                let gen_id: Uuid = gen_row.try_get("id")?;
                let table_id: Uuid = gen_row.try_get("table_id")?;
                let gen_state: String = gen_row.try_get("state")?;
                let physical_table: String = gen_row.try_get("physical_table")?;

                lock_catalogs(tx, &schema, &[table_id], true)
                    .await
                    .map_err(map_to_ws_err)?;

                let still_eligible = tx
                    .query_opt(
                        &format!(
                            "SELECT 1 FROM {} g WHERE g.id=$1 AND {eligible}",
                            qualified(&schema, "tf_table_generations")
                        ),
                        &[&gen_id],
                    )
                    .await?;
                if still_eligible.is_none() {
                    return Ok(CleanupResult::More);
                }

                for name in GENERATION_DATA_TABLES {
                    let rel = qualified(&schema, name);
                    let deleted = tx
                        .execute(
                            &format!(
                                "DELETE FROM {rel} WHERE ctid IN (SELECT ctid FROM {rel} WHERE generation_id=$1 LIMIT $2)"
                            ),
                            &[&gen_id, &limit],
                        )
                        .await?;
                    if deleted > 0 {
                        return Ok(CleanupResult::More);
                    }
                }

                if gen_state == "building" {
                    let hist_rel = qualified(&schema, "tf_table_row_history_data");
                    let deleted = tx
                        .execute(
                            &format!(
                                "DELETE FROM {hist_rel} WHERE id IN (SELECT id FROM {hist_rel} WHERE generation_id=$1 LIMIT $2)"
                            ),
                            &[&gen_id, &limit],
                        )
                        .await?;
                    if deleted > 0 {
                        return Ok(CleanupResult::More);
                    }
                }

                tx.execute(
                    &format!("DROP TABLE IF EXISTS {}", qualified(&schema, &physical_table)),
                    &[],
                )
                .await?;
                tx.execute(
                    &format!(
                        "UPDATE {} SET physical_removed_at=clock_timestamp() WHERE id=$1",
                        qualified(&schema, "tf_table_generations")
                    ),
                    &[&gen_id],
                )
                .await?;
                Ok(CleanupResult::More)
            })
        },
    )
    .await
    .map_err(TableError::from)
}

async fn run_import_objects_cleanup_tx(
    conn_str: &str,
    workspace_id: &str,
    limit: i64,
) -> Result<bool, TableError> {
    with_maintenance_transaction(
        conn_str,
        workspace_id,
        MaintenanceCapability::Migration,
        move |tx, names| {
            let schema = names.schema.clone();
            Box::pin(async move {
                tx.batch_execute(
                    "SET LOCAL lock_timeout='250ms'; SET LOCAL transaction_timeout='2s'; SET LOCAL statement_timeout='1500ms'",
                )
                .await?;

                let imports_rel = qualified(&schema, "tf_table_import_objects");
                let needed: bool = tx
                    .query_one(
                        &format!(
                            "SELECT EXISTS( \
                               SELECT 1 FROM {imports_rel} \
                               WHERE cleanup_pending_at IS NULL AND last_used_at<=clock_timestamp()-interval '30 days' \
                             ) AS needed"
                        ),
                        &[],
                    )
                    .await?
                    .try_get("needed")?;
                if !needed {
                    return Ok(false);
                }

                lock_authorization(tx, &schema, LockMode::Write, false)
                    .await
                    .map_err(|e| map_to_ws_err(e.into()))?;

                let marked = tx
                    .execute(
                        &format!(
                            "UPDATE {imports_rel} o SET cleanup_pending_at=clock_timestamp() \
                             WHERE o.object_key IN (SELECT o.object_key FROM {imports_rel} o \
                               WHERE cleanup_pending_at IS NULL AND last_used_at<=clock_timestamp()-interval '30 days' \
                               AND NOT EXISTS(SELECT 1 FROM {} p, jsonb_array_elements(p.manifest->'plans') plan \
                                 WHERE p.redacted_at IS NULL AND p.membership_id=o.membership_id AND p.conversation_id=o.conversation_id \
                                   AND replace(plan->'input'->'reference'->>'kind','stored-file','file')=o.kind \
                                   AND COALESCE(plan->'input'->'reference'->>'attachmentId',plan->'input'->'reference'->>'fileId',plan->'input'->'reference'->>'resultId')=o.reference_id::text) \
                               AND NOT EXISTS(SELECT 1 FROM {} t WHERE t.id=o.turn_id AND t.status IN ('queued','processing','waiting','reconciling','failed')) \
                               LIMIT $1 FOR UPDATE OF o SKIP LOCKED)",
                            qualified(&schema, "tf_table_proposals"),
                            qualified(&schema, "tf_conversation_turns"),
                        ),
                        &[&limit],
                    )
                    .await?;
                Ok(marked > 0)
            })
        },
    )
    .await
    .map_err(TableError::from)
}

async fn has_cleanup_candidates(tx: &Transaction<'_>, schema: &str) -> Result<bool, TableError> {
    let copies_sql = PROPOSAL_COPIES
        .iter()
        .map(|name| {
            format!(
                "EXISTS(SELECT 1 FROM {} v JOIN {} p ON p.id=v.proposal_id WHERE p.redacted_at IS NOT NULL)",
                qualified(schema, name),
                qualified(schema, "tf_table_proposals"),
            )
        })
        .collect::<Vec<_>>()
        .join(" OR ");

    let sql = format!(
        "SELECT EXISTS( \
           SELECT 1 FROM {} p WHERE p.redacted_at IS NULL AND p.expires_at<=clock_timestamp()-interval '30 days' \
         ) OR EXISTS( \
           SELECT 1 FROM {} e JOIN {} p ON p.id=e.proposal_id \
           WHERE p.redacted_at IS NOT NULL AND NOT(e.effect ? 'redacted') \
         ) OR {copies_sql} OR EXISTS( \
           SELECT 1 FROM {} d WHERE d.created_at<=clock_timestamp()-interval '30 days' \
         ) OR EXISTS( \
           SELECT 1 FROM {} h JOIN {} g ON g.id=h.generation_id \
           WHERE (CASE WHEN h.operation='transform' THEN g.activated_at+interval '30 days' ELSE h.recoverable_until END)<=clock_timestamp() \
             AND (h.values IS NOT NULL OR h.before_values IS NOT NULL) \
             AND NOT EXISTS(SELECT 1 FROM {} hold WHERE hold.history_id=h.id) \
         ) OR EXISTS( \
           SELECT 1 FROM {} r WHERE r.created_at<=clock_timestamp()-interval '30 days' AND r.input IS NOT NULL \
         ) OR EXISTS( \
           SELECT 1 FROM {} g WHERE g.state<>'active' AND g.physical_table ~ '^g_' AND g.physical_removed_at IS NULL \
             AND COALESCE(g.retired_at,g.created_at)<clock_timestamp()-interval '30 days' \
         ) AS needed",
        qualified(schema, "tf_table_proposals"),
        qualified(schema, "tf_table_proposal_effects"),
        qualified(schema, "tf_table_proposals"),
        qualified(schema, "tf_table_proposal_changes"),
        qualified(schema, "tf_table_row_history_data"),
        qualified(schema, "tf_table_generations"),
        qualified(schema, "tf_table_history_holds"),
        qualified(schema, "tf_table_row_requests"),
        qualified(schema, "tf_table_generations"),
    );

    let needed: bool = tx.query_one(&sql, &[]).await?.try_get("needed")?;
    if needed {
        return Ok(true);
    }

    let Some(table_id) = workspace_members_table_id(tx, schema).await? else {
        return Ok(false);
    };
    let img = tx
        .query_opt(
            &format!(
                "SELECT 1 FROM {} WHERE table_id=$1 AND created_at<=clock_timestamp()-interval '30 days' LIMIT 1",
                qualified(schema, "tf_workspace_member_images")
            ),
            &[&table_id],
        )
        .await?;
    Ok(img.is_some())
}

async fn prune_proposals(
    tx: &Transaction<'_>,
    schema: &str,
    limit: i64,
) -> Result<bool, TableError> {
    lock_authorization(tx, schema, LockMode::Write, false).await?;

    let row = tx
        .query_opt(
            &format!(
                "SELECT p.id, p.manifest, p.digest, p.input_digest, p.created_at FROM {} p \
                 WHERE p.redacted_at IS NULL AND GREATEST(p.expires_at, \
                   COALESCE((SELECT max(created_at) FROM {} WHERE proposal_id=p.id),p.created_at), \
                   COALESCE((SELECT max(created_at) FROM {} WHERE proposal_id=p.id),p.created_at), \
                   COALESCE((SELECT max(created_at) FROM {} WHERE proposal_id=p.id),p.created_at), \
                   COALESCE((SELECT max(created_at) FROM {} WHERE proposal_id=p.id),p.created_at))<=clock_timestamp()-interval '30 days' \
                 AND NOT EXISTS(SELECT 1 FROM {} h JOIN {} g ON g.id=h.generation_id \
                   WHERE (EXISTS(SELECT 1 FROM {} e WHERE e.proposal_id=p.id AND e.table_id=h.table_id AND e.effect->>'recordId'=h.row_id::text) \
                     OR EXISTS(SELECT 1 FROM {} f WHERE f.proposal_id=p.id AND f.table_id=h.table_id AND f.row_id=h.row_id) \
                     OR EXISTS(SELECT 1 FROM {} m WHERE m.proposal_id=p.id AND m.table_id=h.table_id AND m.row_id=h.row_id) \
                     OR EXISTS(SELECT 1 FROM {} e WHERE e.proposal_id=p.id AND h.generation_id IN (e.source_generation,e.target_generation))) \
                   AND (EXISTS(SELECT 1 FROM {} hold WHERE hold.history_id=h.id) \
                     OR (CASE WHEN h.operation='transform' THEN g.activated_at+interval '30 days' ELSE h.recoverable_until END)>clock_timestamp())) \
                 ORDER BY p.created_at,p.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED",
                qualified(schema, "tf_table_proposals"),
                qualified(schema, "tf_table_proposal_decisions"),
                qualified(schema, "tf_table_proposal_receipts"),
                qualified(schema, "tf_table_proposal_controls"),
                qualified(schema, "tf_table_executions"),
                qualified(schema, "tf_table_row_history_data"),
                qualified(schema, "tf_table_generations"),
                qualified(schema, "tf_table_proposal_effects"),
                qualified(schema, "tf_table_proposal_freshness"),
                qualified(schema, "tf_table_proposal_matches"),
                qualified(schema, "tf_table_executions"),
                qualified(schema, "tf_table_history_holds"),
            ),
            &[],
        )
        .await?;

    if let Some(row) = row {
        let proposal_id: Uuid = row.try_get("id")?;
        let manifest: Value = row.try_get("manifest")?;
        let digest: String = row.try_get("digest")?;
        let input_digest: String = row.try_get("input_digest")?;
        let created_at: DateTime<Utc> = row.try_get("created_at")?;

        let lock_key = format!("{schema}:{}", proposal_id.hyphenated());
        tx.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,761031))",
            &[&lock_key],
        )
        .await?;

        if table_proposal_digest(&manifest)? != digest {
            return Err(TableError::Proposal(
                "proposal-retention-integrity".to_owned(),
            ));
        }

        let redacted_at = Utc::now();
        let redacted_at_iso = redacted_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let created_at_iso = created_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

        let plans = manifest
            .get("plans")
            .and_then(Value::as_array)
            .ok_or_else(|| TableError::Proposal("invalid-manifest".to_owned()))?;
        let mut redacted_plans = Vec::with_capacity(plans.len());
        for plan in plans {
            let mut field_ids = Vec::new();
            let mut seen = HashSet::new();
            for side in ["after", "before"] {
                if let Some(fields) = plan
                    .get(side)
                    .and_then(|v| v.get("fields"))
                    .and_then(Value::as_array)
                {
                    for f in fields {
                        if let Some(fid) = f.get("id").and_then(Value::as_str)
                            && seen.insert(fid.to_owned())
                        {
                            field_ids.push(Value::String(fid.to_owned()));
                        }
                    }
                }
            }
            let mut obj = serde_json::Map::new();
            obj.insert(
                "input".to_owned(),
                json!({
                    "tableId": plan.get("input").and_then(|i| i.get("tableId")).cloned().unwrap_or(Value::Null),
                    "kind": plan.get("input").and_then(|i| i.get("kind")).cloned().unwrap_or(Value::Null),
                }),
            );
            obj.insert("fieldIds".to_owned(), Value::Array(field_ids));
            obj.insert(
                "effectCount".to_owned(),
                plan.get("effectCount").cloned().unwrap_or(Value::Null),
            );
            obj.insert(
                "effectsDigest".to_owned(),
                plan.get("effectsDigest").cloned().unwrap_or(Value::Null),
            );
            obj.insert(
                "freshnessDigest".to_owned(),
                plan.get("freshnessDigest").cloned().unwrap_or(Value::Null),
            );
            if let Some(imd) = plan.get("importMatchesDigest")
                && !imd.is_null()
            {
                obj.insert("importMatchesDigest".to_owned(), imd.clone());
            }
            redacted_plans.push(Value::Object(obj));
        }

        let metadata = json!({
            "version": 1,
            "id": manifest.get("id").cloned().unwrap_or(Value::Null),
            "workspaceId": manifest.get("workspaceId").cloned().unwrap_or(Value::Null),
            "requester": manifest.get("requester").cloned().unwrap_or(Value::Null),
            "conversationId": manifest.get("conversationId").cloned().unwrap_or(Value::Null),
            "turnId": manifest.get("turnId").cloned().unwrap_or(Value::Null),
            "expiresAt": manifest.get("expiresAt").cloned().unwrap_or(Value::Null),
            "createdAt": created_at_iso,
            "redactedAt": redacted_at_iso,
            "originalDigest": digest,
            "originalInputDigest": input_digest,
            "plans": redacted_plans,
        });
        let redacted_digest = table_proposal_digest(&metadata)?;

        tx.execute(
            &format!(
                "UPDATE {} SET manifest=$2,redacted_at=$3,redacted_digest=$4 WHERE id=$1",
                qualified(schema, "tf_table_proposals")
            ),
            &[&proposal_id, &metadata, &redacted_at, &redacted_digest],
        )
        .await?;
        tx.execute(
            &format!(
                "UPDATE {} SET phase='blocked',error_code=COALESCE(error_code,'proposal-redacted') WHERE proposal_id=$1 AND phase<>'completed'",
                qualified(schema, "tf_table_executions")
            ),
            &[&proposal_id],
        )
        .await?;
        return Ok(true);
    }

    let effects_rel = qualified(schema, "tf_table_proposal_effects");
    let props_rel = qualified(schema, "tf_table_proposals");
    let effects_updated = tx
        .execute(
            &format!(
                "WITH expired AS ( \
                   SELECT e.proposal_id,e.table_id,e.ordinal FROM {effects_rel} e \
                   JOIN {props_rel} p ON p.id=e.proposal_id \
                   WHERE p.redacted_at IS NOT NULL AND NOT(e.effect ? 'redacted') LIMIT $1 \
                 ) UPDATE {effects_rel} e SET effect=jsonb_build_object( \
                   'redacted',true,'recordId',e.effect->'recordId','kind',e.effect->'kind', \
                   'fieldIds',(SELECT COALESCE(jsonb_agg(field),'[]'::jsonb) FROM ( \
                     SELECT jsonb_object_keys(COALESCE(NULLIF(e.effect->'before','null'::jsonb),'{{}}'::jsonb)) field \
                     UNION SELECT jsonb_object_keys(COALESCE(NULLIF(e.effect->'after','null'::jsonb),'{{}}'::jsonb)) field) fields)) \
                   FROM expired x WHERE (e.proposal_id,e.table_id,e.ordinal)=(x.proposal_id,x.table_id,x.ordinal)"
            ),
            &[&limit],
        )
        .await?;
    if effects_updated > 0 {
        return Ok(true);
    }

    for name in PROPOSAL_COPIES {
        let rel = qualified(schema, name);
        let deleted = tx
            .execute(
                &format!(
                    "DELETE FROM {rel} WHERE ctid IN ( \
                       SELECT v.ctid FROM {rel} v JOIN {props_rel} p ON p.id=v.proposal_id WHERE p.redacted_at IS NOT NULL LIMIT $1)"
                ),
                &[&limit],
            )
            .await?;
        if deleted > 0 {
            return Ok(true);
        }
    }

    let changes_rel = qualified(schema, "tf_table_proposal_changes");
    let capture_rel = qualified(schema, "tf_table_proposal_capture");
    let deleted_changes = tx
        .execute(
            &format!(
                "DELETE FROM {changes_rel} WHERE ctid IN ( \
                   SELECT d.ctid FROM {changes_rel} d WHERE d.created_at<=clock_timestamp()-interval '30 days' \
                   AND NOT EXISTS(SELECT 1 FROM {capture_rel} c JOIN {props_rel} p ON p.id=c.proposal_id \
                     WHERE p.redacted_at IS NULL AND c.table_id=d.table_id AND d.xid>=pg_snapshot_xmin(c.snapshot) AND NOT pg_visible_in_snapshot(d.xid,c.snapshot)) LIMIT $1)"
            ),
            &[&limit],
        )
        .await?;
    Ok(deleted_changes > 0)
}

async fn prune_member_images(
    tx: &Transaction<'_>,
    schema: &str,
    workspace_id: &str,
    limit: i64,
) -> Result<u64, TableError> {
    let Some(table_id) = workspace_members_table_id(tx, schema).await? else {
        return Ok(0);
    };
    lock_catalogs(tx, schema, &[table_id], true).await?;
    let gen_rows = tx
        .query(
            &format!(
                "SELECT physical_table FROM {} WHERE table_id=$1 AND physical_removed_at IS NULL",
                qualified(schema, "tf_table_generations")
            ),
            &[&table_id],
        )
        .await?;
    let photo_col = field_column(WORKSPACE_MEMBER_PHOTO_FIELD)?;
    let reference = "($3 || i.member_id::text || '/photos/' || i.digest)";
    let mut retained: Vec<String> = Vec::new();
    for row in gen_rows {
        let physical_table: String = row.try_get("physical_table")?;
        retained.push(format!(
            "NOT EXISTS(SELECT 1 FROM {} r WHERE r.id=i.member_id AND r.{photo_col}={reference})",
            qualified(schema, &physical_table)
        ));
    }
    retained.push(format!(
        "NOT EXISTS(SELECT 1 FROM {} h WHERE h.table_id=i.table_id AND h.row_id=i.member_id \
         AND (strpos(h.values::text,{reference})>0 OR strpos(h.before_values::text,{reference})>0))",
        qualified(schema, "tf_table_row_history_data")
    ));
    retained.push(format!(
        "NOT EXISTS(SELECT 1 FROM {} r WHERE r.table_id=i.table_id \
         AND (strpos(r.input::text,{reference})>0 OR strpos(r.result::text,{reference})>0))",
        qualified(schema, "tf_table_row_requests")
    ));
    retained.push(format!(
        "NOT EXISTS(SELECT 1 FROM {} p WHERE p.redacted_at IS NULL AND strpos(p.manifest::text,{reference})>0)",
        qualified(schema, "tf_table_proposals")
    ));
    for (name, col) in [
        ("tf_table_proposal_effects", "effect"),
        ("tf_table_proposal_freshness", "snapshot"),
        ("tf_table_proposal_matches", "mapped"),
        ("tf_table_proposal_changes", "key_value"),
    ] {
        retained.push(format!(
            "NOT EXISTS(SELECT 1 FROM {} r WHERE r.table_id=i.table_id AND strpos(r.{col}::text,{reference})>0)",
            qualified(schema, name)
        ));
    }

    let images_rel = qualified(schema, "tf_workspace_member_images");
    let prefix = format!("/v1/workspaces/{workspace_id}/workspace-members/");
    let sql = format!(
        "WITH expired AS ( \
           SELECT i.member_id,i.digest FROM {images_rel} i \
           WHERE i.table_id=$1 AND i.created_at<=clock_timestamp()-interval '30 days' AND {} \
           ORDER BY i.created_at,i.member_id,i.digest LIMIT $2 \
         ) DELETE FROM {images_rel} i USING expired e \
           WHERE i.member_id=e.member_id AND i.digest=e.digest",
        retained.join(" AND ")
    );
    let _ = escape_identifier;
    let deleted = tx.execute(&sql, &[&table_id, &limit, &prefix]).await?;
    Ok(deleted)
}

fn eligible_retired_generation_sql(schema: &str) -> String {
    format!(
        "g.state<>'active' AND g.physical_table ~ '^g_' AND g.physical_removed_at IS NULL \
         AND COALESCE(g.retired_at,g.created_at)<clock_timestamp()-interval '30 days' \
         AND NOT EXISTS(SELECT 1 FROM {} c WHERE c.physical_table=g.physical_table) \
         AND NOT EXISTS(SELECT 1 FROM {} e JOIN {} p ON p.id=e.proposal_id \
           WHERE (e.source_generation=g.id OR e.target_generation=g.id) \
             AND p.redacted_at IS NULL AND (e.phase IN ('publishing','copying','reconciling') OR (e.phase='blocked' AND p.expires_at>clock_timestamp()))) \
         AND NOT EXISTS(SELECT 1 FROM {} h WHERE h.generation_id=g.id \
           AND ((CASE WHEN h.operation='transform' THEN g.activated_at+interval '30 days' ELSE h.recoverable_until END)>clock_timestamp() \
             OR EXISTS(SELECT 1 FROM {} hold WHERE hold.history_id=h.id)))",
        qualified(schema, "tf_table_catalog"),
        qualified(schema, "tf_table_executions"),
        qualified(schema, "tf_table_proposals"),
        qualified(schema, "tf_table_row_history_data"),
        qualified(schema, "tf_table_history_holds"),
    )
}

fn map_to_ws_err(err: TableError) -> WorkspaceStorageError {
    match err {
        TableError::WorkspaceStorage(e) => e,
        TableError::Pg(e) => WorkspaceStorageError::Pg(e),
        TableError::Access(tulipfarm_access::AccessError::Pg(e)) => WorkspaceStorageError::Pg(e),
        other => WorkspaceStorageError::Lifecycle(other.to_string()),
    }
}
