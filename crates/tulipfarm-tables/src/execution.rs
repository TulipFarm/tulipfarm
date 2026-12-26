use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_postgres::Transaction;
use tulipfarm_access::{
    AccessError, HumanActor, ImportReference, LockMode, SourceDependency, current_member,
    lock_authorization, read_review_policy, require_no_mcp_derived, require_skill_file_sources,
    require_table_import_reference, require_table_permission, require_table_sources, should_ask,
    skill_file_sources,
};
use tulipfarm_workspace_storage::{
    MaintenanceCapability, WorkspaceStorageError, escape_identifier, qualified,
    with_maintenance_transaction,
};
use uuid::Uuid;

use crate::canonical::{canonical_json, table_proposal_digest};
use crate::definition::{TableDefinition, TableValues, validate_record};
use crate::error::TableError;
use crate::proposal_data::{
    FILE_CHECK_BATCH, added_file_ids, archive_blockers, changed_effect, destination_audience,
    effective_proposal_sources, plan_authority, proposal_freshness, record_effects,
    require_file_batches, require_fixed_table_title, require_proposal_capture_current,
    transformed_effect,
};
use crate::store::{
    Generation, activate_reverse_fields, create_generation, endpoints, generation_by_id, identity,
    lock_catalogs, lock_identities, lock_unique_values, match_unique_record, parse_generation_row,
    persist_mutation, read_proposal_records, read_record, read_records,
    record_table_recommendation_change, require_unique_generation, stage_transform_history,
    write_generation_record,
};
use crate::transforms::{TransformOutcome, evaluate_transforms};

const TABLE_CREATION_ACCESS_VERSION: i32 = 55;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AdvanceOutcome {
    More,
    Wait,
    Publish,
    Completed,
    Blocked,
}

impl AdvanceOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::More => "more",
            Self::Wait => "wait",
            Self::Publish => "publish",
            Self::Completed => "completed",
            Self::Blocked => "blocked",
        }
    }
}

#[derive(Clone, Debug)]
pub struct TableExecutionConfig {
    pub batch_rows: i32,
    pub cutover_rows: i32,
}

impl Default for TableExecutionConfig {
    fn default() -> Self {
        Self {
            batch_rows: 100,
            cutover_rows: 16,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ExecutionRow {
    id: Uuid,
    proposal_id: Uuid,
    table_id: Uuid,
    phase: String,
    source_generation: Option<Uuid>,
    target_generation: Option<Uuid>,
    checkpoint: Option<Uuid>,
    checked_effects: i32,
    checked_freshness: i32,
    effect_checkpoint: i32,
    resumed_sequence: i32,
    publication_id: Uuid,
    parent_revision: Option<String>,
    revision: Option<String>,
    created_at: DateTime<Utc>,
    batch_limit: i32,
    timeout_failures: i32,
}

impl ExecutionRow {
    fn from_pg(row: &tokio_postgres::Row) -> Result<Self, TableError> {
        Ok(Self {
            id: row.try_get("id")?,
            proposal_id: row.try_get("proposal_id")?,
            table_id: row.try_get("table_id")?,
            phase: row.try_get("phase")?,
            source_generation: row.try_get("source_generation")?,
            target_generation: row.try_get("target_generation")?,
            checkpoint: row.try_get("checkpoint")?,
            checked_effects: row.try_get("checked_effects")?,
            checked_freshness: row.try_get("checked_freshness")?,
            effect_checkpoint: row.try_get("effect_checkpoint")?,
            resumed_sequence: row.try_get("resumed_sequence")?,
            publication_id: row.try_get("publication_id")?,
            parent_revision: row.try_get("parent_revision")?,
            revision: row.try_get("revision")?,
            created_at: row.try_get("created_at")?,
            batch_limit: row.try_get("batch_limit")?,
            timeout_failures: row.try_get("timeout_failures")?,
        })
    }

    fn canonical_repr(&self) -> Result<String, TableError> {
        canonical_json(&serde_json::to_value(self)?)
    }
}

#[derive(Clone)]
struct RecoverySnapshot {
    xid: String,
    job: Option<ExecutionRow>,
    limit_started: Instant,
}

const TRANSACTION_LIMIT: Duration = Duration::from_secs(2);

pub async fn advance_table_proposal(
    migration_connection_string: &str,
    workspace_id: &str,
    proposal_id: Uuid,
    config: &TableExecutionConfig,
) -> Result<AdvanceOutcome, TableError> {
    let batch_rows = config.batch_rows.clamp(1, 1000);
    let cutover_rows = config.cutover_rows.clamp(0, 100);
    match attempt(
        migration_connection_string,
        workspace_id,
        proposal_id,
        batch_rows,
        cutover_rows,
        1,
    )
    .await
    {
        Ok(outcome) => Ok(outcome),
        Err(err) if err.pg_code() == Some("55P03") => Ok(AdvanceOutcome::Wait),
        Err(err) => Err(err),
    }
}

fn attempt<'a>(
    conn_str: &'a str,
    workspace_id: &'a str,
    proposal_id: Uuid,
    batch_rows: i32,
    cutover_rows: i32,
    activation_attempt: u32,
) -> std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<AdvanceOutcome, TableError>> + Send + 'a>,
> {
    Box::pin(async move {
        let recovery_slot: std::sync::Arc<tokio::sync::Mutex<Option<RecoverySnapshot>>> =
            std::sync::Arc::new(tokio::sync::Mutex::new(None));
        let slot_clone = std::sync::Arc::clone(&recovery_slot);
        let ws_id = workspace_id.to_owned();

        let tx_res = with_maintenance_transaction(
            conn_str,
            workspace_id,
            MaintenanceCapability::Migration,
            move |tx, names| {
                let schema = names.schema.clone();
                let ws_id = ws_id.clone();
                let slot = std::sync::Arc::clone(&slot_clone);
                Box::pin(async move {
                    run_execution_tx(
                        tx,
                        &schema,
                        &ws_id,
                        proposal_id,
                        batch_rows,
                        cutover_rows,
                        slot,
                    )
                    .await
                    .map_err(pack_error)
                })
            },
        )
        .await;

        let err = match tx_res {
            Ok(outcome) => return Ok(outcome),
            Err(ws_err) => unpack_error(ws_err),
        };

        let recovery = recovery_slot.lock().await.clone();
        let closed_at_limit = err.pg_error().is_some_and(tokio_postgres::Error::is_closed)
            && recovery
                .as_ref()
                .is_some_and(|snapshot| snapshot.limit_started.elapsed() >= TRANSACTION_LIMIT);
        let err = if closed_at_limit {
            TableError::BudgetExceeded
        } else {
            err
        };

        if let Some(db) = err.pg_error().and_then(tokio_postgres::Error::as_db_error) {
            let pg_code = db.code().code();
            let pg_message = pg_code.starts_with("42").then(|| db.message());
            tracing::warn!(
                operation = "tables.execution",
                %workspace_id,
                %proposal_id,
                pg_code,
                pg_message,
                pg_schema = db.schema(),
                pg_table = db.table(),
                pg_column = db.column(),
                "table-execution-database-failed"
            );
        }

        if let Some(reason) = creation_guard_reason(&err) {
            tracing::warn!(
                operation = "tables.execution",
                reason = reason,
                attempt = activation_attempt,
                "table creation guard failed"
            );
            if reason == "xmin-mismatch" && activation_attempt < 4 {
                let jitter = rand::thread_rng().gen_range(0..=75);
                tokio::time::sleep(Duration::from_millis(25 + jitter)).await;
                return attempt(
                    conn_str,
                    workspace_id,
                    proposal_id,
                    batch_rows,
                    cutover_rows,
                    activation_attempt + 1,
                )
                .await;
            }
            let mapped = match reason {
                "xmin-mismatch" => TableError::Proposal("table-activation-unavailable".to_owned()),
                "receipt-unattributed" => TableError::Proposal("proposal-conflict".to_owned()),
                "definition-changed" => {
                    TableError::Proposal("table-creation-definition-changed".to_owned())
                }
                _ => TableError::Proposal("proposal-stale".to_owned()),
            };
            return handle_failure(
                conn_str,
                workspace_id,
                proposal_id,
                batch_rows,
                recovery,
                mapped,
            )
            .await;
        }

        let err = if is_import_completion_stale(&err) {
            TableError::Proposal("proposal-stale".to_owned())
        } else {
            err
        };

        handle_failure(
            conn_str,
            workspace_id,
            proposal_id,
            batch_rows,
            recovery,
            err,
        )
        .await
    })
}

async fn run_execution_tx(
    tx: &Transaction<'_>,
    schema: &str,
    workspace_id: &str,
    proposal_id: Uuid,
    batch_rows: i32,
    cutover_rows: i32,
    recovery_slot: std::sync::Arc<tokio::sync::Mutex<Option<RecoverySnapshot>>>,
) -> Result<AdvanceOutcome, TableError> {
    let limit_started = Instant::now();
    tx.batch_execute(
        "SET LOCAL lock_timeout='250ms'; SET LOCAL transaction_timeout='2s'; SET LOCAL statement_timeout='1500ms'",
    )
    .await?;

    let clock = tx
        .query_one(
            &format!(
                "SELECT pg_current_xact_id()::text AS xid, \
                   (extract(epoch FROM clock_timestamp()-transaction_timestamp())*1000)::float8 AS elapsed, \
                   (SELECT count(*)::integer FROM {}) AS common_version",
                qualified(schema, "tf_common_migrations")
            ),
            &[],
        )
        .await?;
    let xid: String = clock.try_get("xid")?;
    let elapsed_ms: f64 = clock.try_get("elapsed")?;
    let common_version: i32 = clock.try_get("common_version")?;

    let remaining_ms = (2000.0 - elapsed_ms).max(0.0);
    let deadline = Instant::now() + Duration::from_secs_f64(remaining_ms / 1000.0);
    let mut slowest_work_ms: f64 = 25.0;

    let has_budget = |slowest: f64| -> bool {
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        let rem = (deadline - now).as_secs_f64() * 1000.0;
        300.0 + (slowest * 2.0).max(100.0) < rem
    };

    let manifest = load_manifest(
        tx,
        schema,
        workspace_id,
        proposal_id,
        common_version >= TABLE_CREATION_ACCESS_VERSION,
    )
    .await?;

    let Some(plan) = select_plan(tx, schema, proposal_id, &manifest).await? else {
        return Ok(AdvanceOutcome::Completed);
    };

    let plan_input = plan
        .get("input")
        .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
    let plan_kind = plan_input
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
    let table_id = parse_uuid_field(plan_input, "tableId")?;

    let prev_row = tx
        .query_opt(
            &format!(
                "SELECT * FROM {} WHERE proposal_id=$1 AND table_id=$2",
                qualified(schema, "tf_table_executions")
            ),
            &[&proposal_id, &table_id],
        )
        .await?;
    let previous = prev_row.as_ref().map(ExecutionRow::from_pg).transpose()?;
    *recovery_slot.lock().await = Some(RecoverySnapshot {
        xid,
        job: previous,
        limit_started,
    });

    admit(tx, schema, common_version, &manifest, &plan).await?;
    let job = ensure_execution(tx, schema, proposal_id, table_id).await?;
    let limit = batch_rows.min(job.batch_limit).max(1);

    if job.phase == "blocked" {
        let Some((seq, _)) = pending_resume(tx, schema, proposal_id, job.resumed_sequence).await?
        else {
            return Ok(AdvanceOutcome::Blocked);
        };
        if let Some(target_gen_id) = job.target_generation {
            let target = generation_by_id(tx, schema, target_gen_id).await?;
            tx.execute(
                &format!("TRUNCATE {}", qualified(schema, &target.physical_table)),
                &[],
            )
            .await?;
            let lim64 = i64::from(limit);
            for name in [
                "tf_table_generation_links",
                "tf_table_unique_values",
                "tf_table_generation_conflicts",
                "tf_table_generation_versions",
                "tf_table_row_history_data",
            ] {
                let rel = qualified(schema, name);
                let deleted = tx
                    .execute(
                        &format!(
                            "DELETE FROM {rel} WHERE ctid IN (SELECT ctid FROM {rel} WHERE generation_id=$1 LIMIT $2)"
                        ),
                        &[&target.id, &lim64],
                    )
                    .await?;
                if deleted > 0 {
                    return Ok(AdvanceOutcome::More);
                }
            }
        }
        let lim64 = i64::from(limit);
        for name in ["tf_table_execution_checks", "tf_table_execution_files"] {
            let rel = qualified(schema, name);
            let deleted = tx
                .execute(
                    &format!(
                        "DELETE FROM {rel} WHERE ctid IN (SELECT ctid FROM {rel} WHERE execution_id=$1 LIMIT $2)"
                    ),
                    &[&job.id, &lim64],
                )
                .await?;
            if deleted > 0 {
                return Ok(AdvanceOutcome::More);
            }
        }
        tx.execute(
            &format!(
                "UPDATE {} SET phase='publishing',checkpoint=NULL,checked_effects=0,checked_freshness=0,target_generation=NULL,error_code=NULL,timeout_failures=0,resumed_sequence=$2 WHERE id=$1",
                qualified(schema, "tf_table_executions")
            ),
            &[&job.id, &seq],
        )
        .await?;
        return Ok(AdvanceOutcome::More);
    }

    let before_def: Option<TableDefinition> = plan
        .get("before")
        .filter(|v| !v.is_null())
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()?;
    let after_def: TableDefinition = serde_json::from_value(
        plan.get("after")
            .cloned()
            .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?,
    )?;
    let requester: HumanActor = serde_json::from_value(
        manifest
            .get("requester")
            .cloned()
            .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?,
    )?;
    let requester_val = manifest.get("requester").cloned().unwrap_or(Value::Null);
    let effect_count = plan
        .get("effectCount")
        .and_then(Value::as_i64)
        .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
    let effects_digest = plan
        .get("effectsDigest")
        .and_then(Value::as_str)
        .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
    let freshness_digest = plan
        .get("freshnessDigest")
        .and_then(Value::as_str)
        .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;

    if job.phase == "publishing" {
        let eff_rows = tx
            .query(
                &format!(
                    "SELECT effect FROM {} WHERE proposal_id=$1 AND table_id=$2 ORDER BY ordinal",
                    qualified(schema, "tf_table_proposal_effects")
                ),
                &[&proposal_id, &job.table_id],
            )
            .await?;
        let effects: Vec<Value> = eff_rows
            .iter()
            .map(|r| r.try_get("effect"))
            .collect::<Result<_, _>>()?;
        if effects.len() as i64 != effect_count
            || table_proposal_digest(&Value::Array(effects))? != effects_digest
        {
            return Err(TableError::Proposal("proposal-conflict".to_owned()));
        }

        let fresh_rows = tx
            .query(
                &format!(
                    "SELECT snapshot FROM {} WHERE proposal_id=$1 AND table_id=$2 ORDER BY row_id",
                    qualified(schema, "tf_table_proposal_freshness")
                ),
                &[&proposal_id, &job.table_id],
            )
            .await?;
        let freshness: Vec<Value> = fresh_rows
            .iter()
            .map(|r| r.try_get("snapshot"))
            .collect::<Result<_, _>>()?;
        if table_proposal_digest(&Value::Array(freshness.clone()))? != freshness_digest {
            return Err(TableError::Proposal("proposal-stale".to_owned()));
        }
        let expected_freshness = i32::try_from(freshness.len()).unwrap_or(i32::MAX);
        tx.execute(
            &format!(
                "UPDATE {} SET expected_freshness=$2 WHERE id=$1",
                qualified(schema, "tf_table_executions")
            ),
            &[&job.id, &expected_freshness],
        )
        .await?;
    }

    if plan_kind == "archive" || plan_kind == "restore" {
        lock_catalogs(tx, schema, &[job.table_id], true).await?;
        let source_row = tx
            .query_opt(
                &format!(
                    "SELECT * FROM {} WHERE table_id=$1 AND state='active'",
                    qualified(schema, "tf_table_generations")
                ),
                &[&job.table_id],
            )
            .await?;
        let source = source_row
            .as_ref()
            .map(|r| parse_generation_row(r, false))
            .transpose()?;
        let expected_rev = plan_input.get("expectedRevision").and_then(Value::as_str);
        let Some(source) = source else {
            return Err(TableError::Proposal("proposal-stale".to_owned()));
        };
        if Some(source.revision.as_str()) != expected_rev {
            return Err(TableError::Proposal("proposal-stale".to_owned()));
        }
        let archived: bool = tx
            .query_one(
                &format!(
                    "SELECT archived_at IS NOT NULL AS archived FROM {} WHERE id=$1 FOR UPDATE",
                    qualified(schema, "tf_table_catalog")
                ),
                &[&job.table_id],
            )
            .await?
            .try_get("archived")?;
        if (plan_kind == "archive" && archived) || (plan_kind == "restore" && !archived) {
            return Err(TableError::Proposal("proposal-stale".to_owned()));
        }
        if plan_kind == "archive"
            && let Some(blocker) = archive_blockers(tx, schema, job.table_id).await?
        {
            return Err(TableError::Proposal(blocker.to_owned()));
        }
        let set_val = if plan_kind == "archive" {
            "clock_timestamp()"
        } else {
            "NULL"
        };
        tx.execute(
            &format!(
                "UPDATE {} SET archived_at={set_val} WHERE id=$1",
                qualified(schema, "tf_table_catalog")
            ),
            &[&job.table_id],
        )
        .await?;
        record_table_recommendation_change(
            tx,
            schema,
            job.table_id,
            "definition",
            plan_kind == "archive",
        )
        .await?;
        complete_execution(tx, schema, &job, &source.revision).await?;
        return Ok(AdvanceOutcome::More);
    }

    if plan_kind == "schema" && job.revision.is_none() {
        return Ok(AdvanceOutcome::Publish);
    }

    let cutover_limit = cutover_rows.min(limit);
    let backlog = if job.phase == "reconciling" {
        let lim64 = i64::from(cutover_limit + 1);
        tx.query(
            &format!(
                "SELECT row_id FROM {} WHERE execution_id=$1 LIMIT $2",
                qualified(schema, "tf_table_execution_dirty")
            ),
            &[&job.id, &lim64],
        )
        .await?
        .len() as i32
    } else {
        0
    };
    let activating = job.phase == "reconciling" && backlog <= cutover_limit;

    let mut lock_ids = vec![job.table_id];
    for f in after_def
        .fields
        .iter()
        .chain(before_def.iter().flat_map(|b| b.fields.iter()))
    {
        if let crate::definition::TableField::Relationship {
            target_table_id, ..
        } = f
        {
            lock_ids.push(*target_table_id);
        }
    }
    let exclusive_lock = plan_kind != "schema" || job.phase == "publishing" || activating;
    lock_catalogs(tx, schema, &lock_ids, exclusive_lock).await?;

    if plan_kind == "import" {
        require_proposal_capture_current(tx, schema, proposal_id, job.table_id).await?;
    }

    let source_row = tx
        .query_opt(
            &format!(
                "SELECT * FROM {} WHERE table_id=$1 AND state='active'",
                qualified(schema, "tf_table_generations")
            ),
            &[&job.table_id],
        )
        .await?;
    let source = source_row
        .as_ref()
        .map(|r| parse_generation_row(r, false))
        .transpose()?;
    let expected_rev = plan_input.get("expectedRevision").and_then(Value::as_str);
    if source.as_ref().map(|s| s.revision.as_str()) != expected_rev {
        return Err(TableError::Proposal("proposal-stale".to_owned()));
    }

    if plan_kind == "records" || plan_kind == "import" {
        let Some(source) = source else {
            return Err(TableError::Proposal("proposal-stale".to_owned()));
        };
        let mut page: Vec<(i32, Value)> = Vec::new();
        if plan_kind == "import" {
            let lim64 = i64::from(limit);
            let rows = tx
                .query(
                    &format!(
                        "SELECT ordinal, effect FROM {} WHERE proposal_id=$1 AND table_id=$2 AND ordinal>$3 ORDER BY ordinal LIMIT $4",
                        qualified(schema, "tf_table_proposal_effects")
                    ),
                    &[&proposal_id, &job.table_id, &job.effect_checkpoint, &lim64],
                )
                .await?;
            for r in rows {
                page.push((r.try_get("ordinal")?, r.try_get("effect")?));
            }
        }

        let target_ids: Vec<Uuid> = if plan_kind == "records" {
            plan_input
                .get("changes")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|c| {
                            c.get("recordId")
                                .and_then(Value::as_str)
                                .and_then(|s| Uuid::parse_str(s).ok())
                        })
                        .collect()
                })
                .unwrap_or_default()
        } else {
            page.iter()
                .filter_map(|(_, eff)| {
                    eff.get("recordId")
                        .and_then(Value::as_str)
                        .and_then(|s| Uuid::parse_str(s).ok())
                })
                .collect()
        };

        let rows = read_proposal_records(tx, schema, source.table_id, &target_ids).await?;
        let effects: Vec<Value> = if plan_kind == "records" {
            record_effects(plan_input, &source.definition, &rows)?
        } else {
            page.iter().map(|(_, eff)| eff.clone()).collect()
        };

        if plan_kind == "records" {
            if table_proposal_digest(&Value::Array(effects.clone()))? != effects_digest {
                return Err(TableError::Proposal("proposal-stale".to_owned()));
            }
            let fresh = proposal_freshness(plan_input, before_def.as_ref(), &effects, &rows);
            if table_proposal_digest(&Value::Array(fresh))? != freshness_digest {
                return Err(TableError::Proposal("proposal-stale".to_owned()));
            }
        }

        plan_authority(
            tx,
            schema,
            &requester,
            plan_input,
            before_def.as_ref(),
            &after_def,
            &effects,
        )
        .await?;

        let mut applied: usize = 0;
        for effect in &effects {
            if plan_kind == "import" && !has_budget(slowest_work_ms) {
                break;
            }
            let work_start = Instant::now();
            set_dynamic_statement_timeout(tx, deadline).await?;

            let record_id = parse_uuid_field(effect, "recordId")?;
            let eff_kind = effect
                .get("kind")
                .and_then(Value::as_str)
                .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
            let row = rows.iter().find(|r| r.id == record_id);

            if plan_kind == "import" {
                let match_field_ids = parse_uuid_array_field(plan_input, "matchFieldIds")?;
                let eff_after_map = effect
                    .get("after")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let matched =
                    match_unique_record(tx, schema, &source, &match_field_ids, &eff_after_map)
                        .await?;
                let expected_match = if eff_kind == "create" {
                    None
                } else {
                    Some(record_id)
                };
                if matched != expected_match {
                    return Err(TableError::Proposal("proposal-stale".to_owned()));
                }
                let after_validated = if effect.get("after").is_none_or(Value::is_null) {
                    None
                } else {
                    let mut merged = row.map(|r| r.values.clone()).unwrap_or_default();
                    for (k, v) in &eff_after_map {
                        merged.insert(k.clone(), v.clone());
                    }
                    Some(validate_record(&source.definition, &merged)?)
                };
                let match_str_ids: Vec<String> = match_field_ids
                    .iter()
                    .map(|u| u.hyphenated().to_string())
                    .collect();
                let recomputed = changed_effect(
                    record_id,
                    row.map(|r| &r.values),
                    after_validated.as_ref(),
                    &match_str_ids,
                )?;
                let recomputed_val = recomputed.unwrap_or(Value::Null);
                if canonical_json(&recomputed_val)? != canonical_json(effect)? {
                    return Err(TableError::Proposal("proposal-stale".to_owned()));
                }
                let approved: Value = tx
                    .query_one(
                        &format!(
                            "SELECT snapshot FROM {} WHERE proposal_id=$1 AND table_id=$2 AND row_id=$3",
                            qualified(schema, "tf_table_proposal_freshness")
                        ),
                        &[&proposal_id, &job.table_id, &record_id],
                    )
                    .await?
                    .try_get("snapshot")?;
                let row_slice: Vec<_> = row.into_iter().cloned().collect();
                let computed_fresh = proposal_freshness(
                    plan_input,
                    before_def.as_ref(),
                    std::slice::from_ref(effect),
                    &row_slice,
                );
                let first_fresh = computed_fresh.first().cloned().unwrap_or(Value::Null);
                if canonical_json(&first_fresh)? != canonical_json(&approved)? {
                    return Err(TableError::Proposal("proposal-stale".to_owned()));
                }
            }

            let before_vals = row.map(|r| &r.values);
            if eff_kind == "create"
                && identity(tx, schema, job.table_id, record_id)
                    .await?
                    .is_some()
            {
                return Err(TableError::Proposal("proposal-stale".to_owned()));
            }
            let values = if effect.get("after").is_none_or(Value::is_null) {
                None
            } else {
                let mut merged = before_vals.cloned().unwrap_or_default();
                if let Some(after_obj) = effect.get("after").and_then(Value::as_object) {
                    for (k, v) in after_obj {
                        merged.insert(k.clone(), v.clone());
                    }
                }
                Some(validate_record(&source.definition, &merged)?)
            };

            lock_unique_values(tx, schema, &source, &[before_vals, values.as_ref()]).await?;
            check_values(
                tx,
                schema,
                &requester,
                job.table_id,
                record_id,
                before_vals,
                values.as_ref(),
            )
            .await?;

            let written_fields: Option<Vec<String>> = if plan_kind == "records" {
                plan_input
                    .get("changes")
                    .and_then(Value::as_array)
                    .and_then(|arr| {
                        arr.iter().find(|c| {
                            c.get("recordId").and_then(Value::as_str)
                                == Some(record_id.hyphenated().to_string().as_str())
                        })
                    })
                    .filter(|c| c.get("kind").and_then(Value::as_str) == Some("update"))
                    .and_then(|c| c.get("values").and_then(Value::as_object))
                    .map(|m| m.keys().cloned().collect())
            } else {
                plan_input
                    .get("mappings")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|m| {
                                m.get("fieldId")
                                    .and_then(Value::as_str)
                                    .map(ToOwned::to_owned)
                            })
                            .collect()
                    })
            };

            let token = persist_mutation(
                tx,
                schema,
                &source,
                record_id,
                before_vals,
                values.as_ref(),
                &requester_val,
                eff_kind,
                written_fields.as_deref(),
                plan_kind == "import",
            )
            .await?;

            if plan_kind == "import"
                && let Some((ordinal, _)) = page.iter().find(|(_, e)| {
                    e.get("recordId").and_then(Value::as_str)
                        == Some(record_id.hyphenated().to_string().as_str())
                })
            {
                tx.execute(
                    &format!(
                        "INSERT INTO {}(execution_id,ordinal,row_id,token) VALUES($1,$2,$3,$4)",
                        qualified(schema, "tf_table_import_receipts")
                    ),
                    &[&job.id, ordinal, &record_id, &token],
                )
                .await?;
            }

            let elapsed_work = work_start.elapsed().as_secs_f64() * 1000.0;
            slowest_work_ms = slowest_work_ms.max(elapsed_work);
            applied += 1;
        }

        if plan_kind == "import" && !effects.is_empty() && applied == 0 {
            return Err(TableError::BudgetExceeded);
        }
        admit(tx, schema, common_version, &manifest, &plan).await?;
        if plan_kind == "import" {
            let last_ordinal: Option<i32> = applied
                .checked_sub(1)
                .and_then(|idx| page.get(idx).map(|(ord, _)| *ord));
            let applied_i32 = i32::try_from(applied).unwrap_or(i32::MAX);
            tx.execute(
                &format!(
                    "UPDATE {} SET phase='copying',effect_checkpoint=COALESCE($2,effect_checkpoint),timeout_failures=CASE WHEN $3>0 THEN 0 ELSE timeout_failures END WHERE id=$1",
                    qualified(schema, "tf_table_executions")
                ),
                &[&job.id, &last_ordinal, &applied_i32],
            )
            .await?;
            if applied < page.len() || page.len() as i32 == limit {
                return Ok(AdvanceOutcome::More);
            }
        }
        complete_execution(tx, schema, &job, &source.revision).await?;
        if plan_kind == "import" {
            record_table_recommendation_change(tx, schema, job.table_id, "rows", false).await?;
        }
        return Ok(AdvanceOutcome::More);
    }

    let Some(ref job_revision) = job.revision else {
        return Ok(AdvanceOutcome::Publish);
    };

    let Some(target_gen_id) = job.target_generation else {
        let target = create_generation(tx, schema, &after_def, job_revision).await?;
        let source_id = source.as_ref().map(|s| s.id);
        let next_phase = if source.is_some() {
            "copying"
        } else {
            "reconciling"
        };
        tx.execute(
            &format!(
                "UPDATE {} SET target_generation=$2,source_generation=$3,phase=$4 WHERE id=$1",
                qualified(schema, "tf_table_executions")
            ),
            &[&job.id, &target.id, &source_id, &next_phase],
        )
        .await?;
        return Ok(AdvanceOutcome::More);
    };

    let target = generation_by_id(tx, schema, target_gen_id).await?;
    if source.as_ref().map(|s| s.id) != job.source_generation {
        return Err(TableError::Proposal("proposal-stale".to_owned()));
    }

    if job.phase == "copying"
        && let Some(ref src) = source
    {
        let rows = read_records(tx, schema, src, job.checkpoint, None, i64::from(limit)).await?;
        let mut copied: usize = 0;
        for row in &rows {
            if !has_budget(slowest_work_ms) {
                break;
            }
            let work_start = Instant::now();
            set_dynamic_statement_timeout(tx, deadline).await?;
            copy_record(
                tx,
                schema,
                &job,
                plan_input,
                before_def.as_ref(),
                &after_def,
                src,
                &target,
                row.id,
                &requester,
                &requester_val,
            )
            .await?;
            slowest_work_ms = slowest_work_ms.max(work_start.elapsed().as_secs_f64() * 1000.0);
            copied += 1;
        }
        if !rows.is_empty() && copied == 0 {
            return Err(TableError::BudgetExceeded);
        }
        let next_checkpoint: Option<Uuid> = copied
            .checked_sub(1)
            .and_then(|idx| rows.get(idx).map(|r| r.id));
        let next_phase = if copied == rows.len() && (rows.len() as i32) < limit {
            "reconciling"
        } else {
            "copying"
        };
        let copied_i32 = i32::try_from(copied).unwrap_or(i32::MAX);
        tx.execute(
            &format!(
                "UPDATE {} SET checkpoint=COALESCE($2,checkpoint),phase=$3,timeout_failures=CASE WHEN $4>0 THEN 0 ELSE timeout_failures END WHERE id=$1",
                qualified(schema, "tf_table_executions")
            ),
            &[&job.id, &next_checkpoint, &next_phase, &copied_i32],
        )
        .await?;
        return Ok(AdvanceOutcome::More);
    }

    let dirty_limit = i64::from(if activating { cutover_limit + 1 } else { limit });
    let dirty_rows = tx
        .query(
            &format!(
                "SELECT row_id, version FROM {} WHERE execution_id=$1 ORDER BY row_id LIMIT $2",
                qualified(schema, "tf_table_execution_dirty")
            ),
            &[&job.id, &dirty_limit],
        )
        .await?;
    if activating && (dirty_rows.len() as i32) > cutover_limit {
        return Ok(AdvanceOutcome::More);
    }

    let mut reconciled = 0usize;
    for drow in &dirty_rows {
        if !has_budget(slowest_work_ms) {
            if reconciled == 0 {
                return Err(TableError::BudgetExceeded);
            }
            return Ok(AdvanceOutcome::More);
        }
        let Some(ref src) = source else {
            return Err(TableError::Proposal("proposal-stale".to_owned()));
        };
        let row_id: Uuid = drow.try_get("row_id")?;
        let version: i64 = drow.try_get("version")?;
        let work_start = Instant::now();
        set_dynamic_statement_timeout(tx, deadline).await?;
        copy_record(
            tx,
            schema,
            &job,
            plan_input,
            before_def.as_ref(),
            &after_def,
            src,
            &target,
            row_id,
            &requester,
            &requester_val,
        )
        .await?;
        tx.execute(
            &format!(
                "DELETE FROM {} WHERE execution_id=$1 AND row_id=$2 AND version=$3",
                qualified(schema, "tf_table_execution_dirty")
            ),
            &[&job.id, &row_id, &version],
        )
        .await?;
        if job.timeout_failures > 0 {
            tx.execute(
                &format!(
                    "UPDATE {} SET timeout_failures=0 WHERE id=$1",
                    qualified(schema, "tf_table_executions")
                ),
                &[&job.id],
            )
            .await?;
        }
        slowest_work_ms = slowest_work_ms.max(work_start.elapsed().as_secs_f64() * 1000.0);
        reconciled += 1;
    }

    if !activating {
        return Ok(AdvanceOutcome::More);
    }
    if !has_budget(slowest_work_ms) {
        if reconciled == 0 {
            return Err(TableError::BudgetExceeded);
        }
        return Ok(AdvanceOutcome::More);
    }

    let checked_effects: i32 = tx
        .query_one(
            &format!(
                "SELECT checked_effects FROM {} WHERE id=$1",
                qualified(schema, "tf_table_executions")
            ),
            &[&job.id],
        )
        .await?
        .try_get("checked_effects")?;
    if i64::from(checked_effects) != effect_count {
        return Err(TableError::Proposal("proposal-stale".to_owned()));
    }
    let fresh_ok = tx
        .query_opt(
            &format!(
                "SELECT 1 FROM {} WHERE id=$1 AND checked_freshness=expected_freshness",
                qualified(schema, "tf_table_executions")
            ),
            &[&job.id],
        )
        .await?;
    if fresh_ok.is_none() {
        return Err(TableError::Proposal("proposal-stale".to_owned()));
    }

    admit(tx, schema, common_version, &manifest, &plan).await?;

    let file_limit = i64::from((FILE_CHECK_BATCH as i32).min(job.batch_limit).max(1));
    let stale_files = tx
        .query(
            &format!(
                "SELECT row_id, file_id FROM {} \
                 WHERE execution_id=$1 AND authority_epoch<(SELECT lock_version FROM {} WHERE id=1) \
                 ORDER BY authority_epoch LIMIT $2",
                qualified(schema, "tf_table_execution_files"),
                qualified(schema, "tf_authorization_lock"),
            ),
            &[&job.id, &file_limit],
        )
        .await?;
    if !stale_files.is_empty() {
        let mut fids = Vec::with_capacity(stale_files.len());
        let mut pairs = Vec::with_capacity(stale_files.len());
        for r in &stale_files {
            let rid: Uuid = r.try_get("row_id")?;
            let fid: Uuid = r.try_get("file_id")?;
            fids.push(fid);
            pairs.push(json!({
                "row_id": rid.hyphenated().to_string(),
                "file_id": fid.hyphenated().to_string(),
            }));
        }
        require_file_batches(tx, schema, &requester, &fids).await?;
        let pairs_json = serde_json::to_string(&pairs)?;
        tx.execute(
            &format!(
                "UPDATE {} f SET authority_epoch=a.lock_version \
                 FROM {} a, jsonb_to_recordset($2::text::jsonb) AS checked(row_id uuid,file_id uuid) \
                 WHERE a.id=1 AND f.execution_id=$1 AND f.row_id=checked.row_id AND f.file_id=checked.file_id",
                qualified(schema, "tf_table_execution_files"),
                qualified(schema, "tf_authorization_lock"),
            ),
            &[&job.id, &pairs_json],
        )
        .await?;
        if job.timeout_failures > 0 {
            tx.execute(
                &format!(
                    "UPDATE {} SET timeout_failures=0 WHERE id=$1",
                    qualified(schema, "tf_table_executions")
                ),
                &[&job.id],
            )
            .await?;
        }
        return Ok(AdvanceOutcome::More);
    }

    switch_generation(tx, schema, common_version, &job, &target, source.as_ref()).await?;
    Ok(AdvanceOutcome::More)
}

async fn set_dynamic_statement_timeout(
    tx: &Transaction<'_>,
    deadline: Instant,
) -> Result<(), TableError> {
    let rem_ms = deadline
        .saturating_duration_since(Instant::now())
        .as_millis()
        .saturating_sub(300)
        .max(1);
    let timeout_str = format!("{rem_ms}ms");
    tx.execute(
        "SELECT set_config('statement_timeout',$1,true)",
        &[&timeout_str],
    )
    .await?;
    Ok(())
}

async fn load_manifest(
    tx: &Transaction<'_>,
    schema: &str,
    workspace_id: &str,
    proposal_id: Uuid,
    write_creation_access: bool,
) -> Result<Value, TableError> {
    let creates_table = if write_creation_access {
        tx.query_opt(
            &format!(
                "SELECT 1 FROM {} p, LATERAL jsonb_array_elements(p.manifest->'plans') plan \
                 WHERE p.id=$1 AND plan->'input'->>'kind'='schema' AND plan->'before'='null'::jsonb LIMIT 1",
                qualified(schema, "tf_table_proposals")
            ),
            &[&proposal_id],
        )
        .await?
        .is_some()
    } else {
        false
    };
    lock_authorization(
        tx,
        schema,
        if creates_table {
            LockMode::Write
        } else {
            LockMode::Read
        },
        false,
    )
    .await?;

    let lock_key = format!("{schema}:{}", proposal_id.hyphenated());
    tx.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,761031))",
        &[&lock_key],
    )
    .await?;

    let row = tx
        .query_opt(
            &format!(
                "SELECT manifest, digest, redacted_at FROM {} WHERE id=$1",
                qualified(schema, "tf_table_proposals")
            ),
            &[&proposal_id],
        )
        .await?
        .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
    let redacted_at: Option<DateTime<Utc>> = row.try_get("redacted_at")?;
    if redacted_at.is_some() {
        return Err(TableError::Proposal("proposal-redacted".to_owned()));
    }
    let manifest: Value = row.try_get("manifest")?;
    let digest: String = row.try_get("digest")?;
    if table_proposal_digest(&manifest)? != digest
        || manifest.get("workspaceId").and_then(Value::as_str) != Some(workspace_id)
    {
        return Err(TableError::Proposal("proposal-conflict".to_owned()));
    }
    Ok(manifest)
}

async fn select_plan(
    tx: &Transaction<'_>,
    schema: &str,
    proposal_id: Uuid,
    manifest: &Value,
) -> Result<Option<Value>, TableError> {
    let plans = manifest
        .get("plans")
        .and_then(Value::as_array)
        .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
    let receipts_rel = qualified(schema, "tf_table_proposal_receipts");
    for plan in plans {
        let tid = plan
            .get("input")
            .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))
            .and_then(|i| parse_uuid_field(i, "tableId"))?;
        let completed = tx
            .query_opt(
                &format!(
                    "SELECT 1 FROM {receipts_rel} WHERE proposal_id=$1 AND table_id=$2 AND receipt->>'status'='completed'"
                ),
                &[&proposal_id, &tid],
            )
            .await?;
        if completed.is_none() {
            return Ok(Some(plan.clone()));
        }
    }
    Ok(None)
}

fn auto_applied_plans_sql(common_version: i32) -> &'static str {
    if common_version < 175 {
        "jsonb_array_length(p.manifest->'plans')=1 \
         AND p.manifest#>>'{plans,0,input,kind}' IN ('schema','import')"
    } else {
        "NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p.manifest->'plans') item \
         WHERE COALESCE(item#>>'{input,kind}','') NOT IN ('schema','import'))"
    }
}

fn table_plan_approval_receipt_sql(schema: &str, common_version: i32) -> String {
    if common_version < 149 {
        return "false".to_owned();
    }
    format!(
        "EXISTS (SELECT 1 FROM {} receipt \
         WHERE receipt.call_id=p.id AND receipt.conversation_id=p.conversation_id AND receipt.turn_id=p.turn_id \
           AND receipt.action='create-table' AND receipt.result->>'digest'=p.digest \
           AND receipt.result->>'decision'='plan-approval' \
           AND {} \
           AND EXISTS (SELECT 1 FROM {} ap \
             JOIN {} apa ON apa.plan_id=ap.id AND apa.revision=ap.content_revision \
             WHERE ap.conversation_id=p.conversation_id AND ap.starter_user_id=p.user_id \
               AND ap.starter_membership_id=p.membership_id AND ap.lifecycle='active'))",
        qualified(schema, "tf_action_review_receipts"),
        auto_applied_plans_sql(common_version),
        qualified(schema, "tf_agent_plans"),
        qualified(schema, "tf_agent_plan_approvals"),
    )
}

fn table_policy_receipt_sql(schema: &str, common_version: i32) -> String {
    if common_version < 113 {
        return "false".to_owned();
    }
    let plans = auto_applied_plans_sql(common_version);
    let plans = if common_version < 175 {
        plans.to_owned()
    } else {
        format!("(policy.mode='auto' OR {plans})")
    };
    let workspace_policy = format!(
        "EXISTS (SELECT 1 FROM {} receipt \
         JOIN {} policy ON policy.id=1 AND policy.revision=receipt.revision \
           AND (policy.mode IN ('auto','risk') OR (policy.mode='ask' AND NOT ('create-table'=ANY(policy.actions)))) \
         WHERE receipt.call_id=p.id AND receipt.conversation_id=p.conversation_id AND receipt.turn_id=p.turn_id \
           AND receipt.action='create-table' AND receipt.result->>'digest'=p.digest \
           AND {plans})",
        qualified(schema, "tf_action_review_receipts"),
        qualified(schema, "tf_action_review"),
    );
    if common_version < 149 {
        return workspace_policy;
    }
    let plan_approval = table_plan_approval_receipt_sql(schema, common_version);
    format!("({workspace_policy} OR {plan_approval})")
}

async fn admit(
    tx: &Transaction<'_>,
    schema: &str,
    common_version: i32,
    manifest: &Value,
    plan: &Value,
) -> Result<(), TableError> {
    let proposal_id = parse_uuid_field(manifest, "id")?;
    let requester: HumanActor = serde_json::from_value(
        manifest
            .get("requester")
            .cloned()
            .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?,
    )?;
    let manifest_sources: Vec<SourceDependency> = serde_json::from_value(
        manifest
            .get("sources")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new())),
    )?;
    let import_sources: Vec<SourceDependency> = serde_json::from_value(
        plan.get("importSources")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new())),
    )?;
    let mut combined_sources = manifest_sources;
    combined_sources.extend(import_sources);

    require_no_mcp_derived(tx, &combined_sources).await?;
    current_member(tx, schema, &requester).await?;

    let expired = tx
        .query_opt(
            &format!(
                "SELECT 1 FROM {} WHERE id=$1 AND expires_at<=clock_timestamp()",
                qualified(schema, "tf_table_proposals")
            ),
            &[&proposal_id],
        )
        .await?;
    if expired.is_some() {
        return Err(TableError::Proposal("proposal-expired".to_owned()));
    }

    let policy_sql = table_policy_receipt_sql(schema, common_version);
    let plan_sql = table_plan_approval_receipt_sql(schema, common_version);
    let admission = tx
        .query_opt(
            &format!(
                "SELECT d.decision IS NULL AND NOT {plan_sql} AS policy FROM {} p \
                 LEFT JOIN {} d ON d.proposal_id=p.id AND d.digest=p.digest AND d.membership_id=p.membership_id \
                 WHERE p.id=$1 AND p.expires_at>clock_timestamp() \
                   AND (d.decision='approve' OR (d.decision IS NULL AND {policy_sql}))",
                qualified(schema, "tf_table_proposals"),
                qualified(schema, "tf_table_proposal_decisions"),
            ),
            &[&proposal_id],
        )
        .await?;
    let Some(admission) = admission else {
        return Err(TableError::Proposal("proposal-not-approved".to_owned()));
    };
    let is_policy: bool = admission.try_get("policy")?;
    if is_policy {
        let policy = read_review_policy(tx, schema, Some(i64::from(common_version))).await?;
        if should_ask(&policy, "create-table")? {
            return Err(TableError::Proposal("proposal-not-approved".to_owned()));
        }
    }

    let control: Option<String> = tx
        .query_opt(
            &format!(
                "SELECT operation FROM {} WHERE proposal_id=$1 ORDER BY sequence DESC LIMIT 1",
                qualified(schema, "tf_table_proposal_controls")
            ),
            &[&proposal_id],
        )
        .await?
        .and_then(|r| r.try_get("operation").ok());
    if control.as_deref() == Some("cancel") {
        return Err(TableError::Proposal("proposal-cancelled".to_owned()));
    }

    let plans_arr = manifest
        .get("plans")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let eff_sources =
        effective_proposal_sources(tx, schema, proposal_id, plans_arr, &combined_sources).await?;
    let workspace_id = parse_uuid_field(manifest, "workspaceId")?;
    let conversation_id = manifest
        .get("conversationId")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok());
    require_table_sources(tx, schema, workspace_id, &requester, &eff_sources).await?;
    if common_version >= 186 {
        let behind = skill_file_sources(tx, schema, &requester, &eff_sources).await?;
        require_skill_file_sources(tx, schema, workspace_id, &requester, &behind).await?;
    }

    let plan_input = plan
        .get("input")
        .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
    let plan_kind = plan_input.get("kind").and_then(Value::as_str).unwrap_or("");
    let before_def: Option<TableDefinition> = plan
        .get("before")
        .filter(|v| !v.is_null())
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()?;
    let after_def: TableDefinition = serde_json::from_value(
        plan.get("after")
            .cloned()
            .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?,
    )?;

    plan_authority(
        tx,
        schema,
        &requester,
        plan_input,
        before_def.as_ref(),
        &after_def,
        &[],
    )
    .await?;

    if plan_kind == "schema" {
        require_fixed_table_title(tx, schema, &after_def, before_def.as_ref()).await?;
    }

    if plan_kind == "import" {
        let Some(conv_id) = conversation_id else {
            return Err(TableError::Access(AccessError::Denied));
        };
        let reference: ImportReference = serde_json::from_value(
            plan_input
                .get("reference")
                .cloned()
                .ok_or(TableError::Access(AccessError::Denied))?,
        )?;
        require_table_import_reference(tx, schema, &requester, conv_id, &reference).await?;
        let aud = destination_audience(tx, schema, after_def.id).await?;
        let plan_aud = plan.get("audience").cloned().unwrap_or(Value::Null);
        if canonical_json(&aud)? != canonical_json(&plan_aud)? {
            return Err(TableError::Proposal("proposal-stale".to_owned()));
        }
        let match_ids = parse_uuid_array_field(plan_input, "matchFieldIds")?;
        let mut sorted_match = match_ids.clone();
        sorted_match.sort_unstable();
        let unique_len = sorted_match.iter().collect::<HashSet<_>>().len();
        let has_matching_uk = after_def.unique_keys.iter().any(|k| {
            let mut ks = k.field_ids.clone();
            ks.sort_unstable();
            ks == sorted_match
        });
        let mapped_ids: HashSet<Uuid> = plan_input
            .get("mappings")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| {
                        m.get("fieldId")
                            .and_then(Value::as_str)
                            .and_then(|s| Uuid::parse_str(s).ok())
                    })
                    .collect()
            })
            .unwrap_or_default();
        if unique_len != sorted_match.len()
            || !has_matching_uk
            || sorted_match.iter().any(|id| !mapped_ids.contains(id))
        {
            return Err(TableError::Proposal("invalid-import".to_owned()));
        }
        for kind in ["create", "update"] {
            let has_kind = tx
                .query_opt(
                    &format!(
                        "SELECT 1 FROM {} WHERE proposal_id=$1 AND table_id=$2 AND effect->>'kind'=$3 LIMIT 1",
                        qualified(schema, "tf_table_proposal_effects")
                    ),
                    &[&proposal_id, &after_def.id, &kind],
                )
                .await?;
            if has_kind.is_some() {
                require_table_permission(
                    tx,
                    schema,
                    &requester,
                    after_def.id,
                    &format!("table.row.{kind}"),
                )
                .await?;
            }
        }
    }

    let effect_count = plan.get("effectCount").and_then(Value::as_i64).unwrap_or(0);
    if plan_kind == "schema" && effect_count > 0 {
        require_table_permission(tx, schema, &requester, after_def.id, "table.row.update").await?;
        if let Some(ref b) = before_def
            && b.fields
                .iter()
                .any(|f| !after_def.fields.iter().any(|n| n.id() == f.id()))
        {
            require_table_permission(tx, schema, &requester, after_def.id, "table.row.delete")
                .await?;
        }
    }

    if let Some(deps) = plan_input.get("dependsOn").and_then(Value::as_array) {
        let receipts_rel = qualified(schema, "tf_table_proposal_receipts");
        for dep in deps {
            let dep_id = dep
                .as_str()
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
            let done = tx
                .query_opt(
                    &format!(
                        "SELECT 1 FROM {receipts_rel} WHERE proposal_id=$1 AND table_id=$2 AND receipt->>'status'='completed'"
                    ),
                    &[&proposal_id, &dep_id],
                )
                .await?;
            if done.is_none() {
                return Err(TableError::Proposal("dependency-unfinished".to_owned()));
            }
        }
    }

    Ok(())
}

async fn pending_resume(
    tx: &Transaction<'_>,
    schema: &str,
    proposal_id: Uuid,
    resumed_sequence: i32,
) -> Result<Option<(i32, String)>, TableError> {
    let row = tx
        .query_opt(
            &format!(
                "SELECT sequence, operation FROM {} WHERE proposal_id=$1 ORDER BY sequence DESC LIMIT 1",
                qualified(schema, "tf_table_proposal_controls")
            ),
            &[&proposal_id],
        )
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let seq: i32 = row.try_get("sequence")?;
    let op: String = row.try_get("operation")?;
    if op == "resume" && seq > resumed_sequence {
        Ok(Some((seq, op)))
    } else {
        Ok(None)
    }
}

async fn ensure_execution(
    tx: &Transaction<'_>,
    schema: &str,
    proposal_id: Uuid,
    table_id: Uuid,
) -> Result<ExecutionRow, TableError> {
    let rel = qualified(schema, "tf_table_executions");
    let id = Uuid::new_v4();
    let pub_id = Uuid::new_v4();
    tx.execute(
        &format!(
            "INSERT INTO {rel}(proposal_id,table_id,id,publication_id) VALUES($1,$2,$3,$4) ON CONFLICT(proposal_id,table_id) DO NOTHING"
        ),
        &[&proposal_id, &table_id, &id, &pub_id],
    )
    .await?;
    let row = tx
        .query_one(
            &format!("SELECT * FROM {rel} WHERE proposal_id=$1 AND table_id=$2 FOR NO KEY UPDATE"),
            &[&proposal_id, &table_id],
        )
        .await?;
    ExecutionRow::from_pg(&row)
}

async fn complete_execution(
    tx: &Transaction<'_>,
    schema: &str,
    job: &ExecutionRow,
    revision: &str,
) -> Result<(), TableError> {
    let receipt = json!({
        "status": "completed",
        "executionId": job.id.hyphenated().to_string(),
        "revision": revision,
    });
    tx.execute(
        &format!(
            "INSERT INTO {}(proposal_id,table_id,attempt,receipt) \
             SELECT $1,$2,COALESCE(max(attempt)+1,0),$3 FROM {} WHERE proposal_id=$1 AND table_id=$2",
            qualified(schema, "tf_table_proposal_receipts"),
            qualified(schema, "tf_table_proposal_receipts"),
        ),
        &[&job.proposal_id, &job.table_id, &receipt],
    )
    .await?;
    tx.execute(
        &format!(
            "UPDATE {} SET phase='completed' WHERE id=$1",
            qualified(schema, "tf_table_executions")
        ),
        &[&job.id],
    )
    .await?;
    Ok(())
}

async fn check_values(
    tx: &Transaction<'_>,
    schema: &str,
    requester: &HumanActor,
    table_id: Uuid,
    record_id: Uuid,
    before: Option<&TableValues>,
    values: Option<&TableValues>,
) -> Result<Vec<Uuid>, TableError> {
    let eps = endpoints(table_id, record_id, &[before, values]);
    let mut table_ids: Vec<Uuid> = eps.iter().map(|e| e.table_id).collect();
    lock_catalogs(tx, schema, &table_ids, false).await?;
    table_ids.sort_unstable();
    table_ids.dedup();
    for tid in table_ids {
        if tid != table_id {
            require_table_permission(tx, schema, requester, tid, "table.row.read").await?;
        }
    }
    lock_identities(tx, schema, &eps).await?;

    let target_eps = endpoints(table_id, record_id, &[values]);
    for ep in target_eps.iter().skip(1) {
        if ep.table_id == table_id && ep.record_id == record_id {
            continue;
        }
        let live = identity(tx, schema, ep.table_id, ep.record_id)
            .await?
            .is_some_and(|i| i.live);
        if !live {
            return Err(TableError::Generation("linked-record".to_owned()));
        }
    }
    let files = added_file_ids(before, values);
    require_file_batches(tx, schema, requester, &files).await?;
    Ok(files)
}

#[allow(clippy::too_many_arguments)]
async fn copy_record(
    tx: &Transaction<'_>,
    schema: &str,
    job: &ExecutionRow,
    plan_input: &Value,
    before_def: Option<&TableDefinition>,
    after_def: &TableDefinition,
    source: &Generation,
    target: &Generation,
    record_id: Uuid,
    requester: &HumanActor,
    requester_val: &Value,
) -> Result<(), TableError> {
    if plan_input.get("kind").and_then(Value::as_str) != Some("schema") {
        return Err(TableError::Proposal("proposal-conflict".to_owned()));
    }
    let row = read_record(tx, schema, source, record_id).await?;
    let rid_str = record_id.hyphenated().to_string();
    let expected: Value = tx
        .query_opt(
            &format!(
                "SELECT effect FROM {} WHERE proposal_id=$1 AND table_id=$2 AND effect->>'recordId'=$3",
                qualified(schema, "tf_table_proposal_effects")
            ),
            &[&job.proposal_id, &job.table_id, &rid_str],
        )
        .await?
        .and_then(|r| r.try_get("effect").ok())
        .unwrap_or(Value::Null);

    let effect = match &row {
        Some(r) => transformed_effect(plan_input, after_def, r.id, &r.values)?,
        None => None,
    };
    let effect_val = effect.clone().unwrap_or(Value::Null);
    if canonical_json(&effect_val)? != canonical_json(&expected)? {
        return Err(TableError::Proposal("proposal-stale".to_owned()));
    }

    let approved: Value = tx
        .query_opt(
            &format!(
                "SELECT snapshot FROM {} WHERE proposal_id=$1 AND table_id=$2 AND row_id=$3",
                qualified(schema, "tf_table_proposal_freshness")
            ),
            &[&job.proposal_id, &job.table_id, &record_id],
        )
        .await?
        .and_then(|r| r.try_get("snapshot").ok())
        .unwrap_or(Value::Null);

    let records = read_proposal_records(tx, schema, source.table_id, &[record_id]).await?;
    let eff_slice: Vec<Value> = effect.iter().cloned().collect();
    let fresh_list = proposal_freshness(plan_input, before_def, &eff_slice, &records);
    let fresh_val = fresh_list.first().cloned().unwrap_or(Value::Null);
    if canonical_json(&fresh_val)? != canonical_json(&approved)? {
        return Err(TableError::Proposal("proposal-stale".to_owned()));
    }

    let current = identity(tx, schema, source.table_id, record_id)
        .await?
        .ok_or_else(|| TableError::Generation("stale-record".to_owned()))?;

    let transforms = plan_input
        .get("transforms")
        .ok_or_else(|| TableError::Proposal("invalid-transform".to_owned()))?;
    let next_values = match &row {
        Some(r) => {
            match evaluate_transforms(transforms, &r.values, &target.definition, Some(&rid_str)) {
                TransformOutcome::Ok(v) => Some(v),
                TransformOutcome::Err { .. } => {
                    return Err(TableError::Proposal("invalid-transform".to_owned()));
                }
            }
        }
        None => None,
    };

    let row_size = match &row {
        Some(r) => canonical_json(&Value::Object(r.values.clone()))?.len(),
        None => 4,
    };
    let next_size = match &next_values {
        Some(v) => canonical_json(&Value::Object(v.clone()))?.len(),
        None => 4,
    };
    if row_size + next_size > 1_048_576 {
        return Err(TableError::Proposal("proposal-too-large".to_owned()));
    }

    let files = check_values(
        tx,
        schema,
        requester,
        source.table_id,
        record_id,
        row.as_ref().map(|r| &r.values),
        next_values.as_ref(),
    )
    .await?;

    let exec_files_rel = qualified(schema, "tf_table_execution_files");
    tx.execute(
        &format!("DELETE FROM {exec_files_rel} WHERE execution_id=$1 AND row_id=$2"),
        &[&job.id, &record_id],
    )
    .await?;
    if !files.is_empty() {
        tx.execute(
            &format!(
                "INSERT INTO {exec_files_rel}(execution_id,row_id,file_id,authority_epoch) \
                 SELECT $1,$2,unnest($3::uuid[]),lock_version FROM {} WHERE id=1",
                qualified(schema, "tf_authorization_lock")
            ),
            &[&job.id, &record_id, &files],
        )
        .await?;
    }

    let tok = row.as_ref().map_or(current.token, |r| r.token);
    write_generation_record(tx, schema, target.id, record_id, tok, next_values.as_ref()).await?;

    let mut versions: HashMap<String, String> = records
        .first()
        .map(|r| {
            r.field_versions
                .iter()
                .map(|(k, v)| (k.clone(), v.hyphenated().to_string()))
                .collect()
        })
        .unwrap_or_default();
    let mut written: HashSet<String> = HashSet::new();
    if let Some(outputs) = transforms.get("outputs").and_then(Value::as_array) {
        for o in outputs {
            if let Some(fid) = o.get("fieldId").and_then(Value::as_str) {
                written.insert(fid.to_ascii_lowercase());
            }
        }
    }
    let mut all_keys: HashSet<String> = HashSet::new();
    if let Some(r) = &row {
        all_keys.extend(r.values.keys().cloned());
    }
    if let Some(nv) = &next_values {
        all_keys.extend(nv.keys().cloned());
    }
    for k in all_keys {
        let bv = row
            .as_ref()
            .and_then(|r| r.values.get(&k))
            .unwrap_or(&Value::Null);
        let av = next_values
            .as_ref()
            .and_then(|v| v.get(&k))
            .unwrap_or(&Value::Null);
        if canonical_json(bv)? != canonical_json(av)? {
            written.insert(k);
        }
    }
    if let Some(b) = before_def {
        for f in &b.fields {
            if !after_def.fields.iter().any(|n| n.id() == f.id()) {
                written.insert(f.id().hyphenated().to_string());
            }
        }
    }
    let target_id_str = target.id.hyphenated().to_string();
    for f in written {
        versions.insert(f, target_id_str.clone());
    }
    let versions_json = serde_json::to_value(&versions)?;
    tx.execute(
        &format!(
            "INSERT INTO {}(generation_id,row_id,base_token,field_versions) VALUES($1,$2,$3,$4) \
             ON CONFLICT(generation_id,row_id) DO UPDATE SET base_token=EXCLUDED.base_token,field_versions=EXCLUDED.field_versions",
            qualified(schema, "tf_table_generation_versions")
        ),
        &[&target.id, &record_id, &tok, &versions_json],
    )
    .await?;

    if let (Some(r), Some(nv)) = (&row, &next_values) {
        stage_transform_history(
            tx,
            schema,
            target,
            record_id,
            r.token,
            &r.values,
            nv,
            requester_val,
        )
        .await?;
    } else {
        tx.execute(
            &format!(
                "DELETE FROM {} WHERE generation_id=$1 AND row_id=$2 AND operation='transform'",
                qualified(schema, "tf_table_row_history_data")
            ),
            &[&target.id, &record_id],
        )
        .await?;
    }

    let checks_rel = qualified(schema, "tf_table_execution_checks");
    let prior = tx
        .query_opt(
            &format!(
                "SELECT has_effect, has_freshness FROM {checks_rel} WHERE execution_id=$1 AND row_id=$2"
            ),
            &[&job.id, &record_id],
        )
        .await?;
    let prior_eff: bool = prior
        .as_ref()
        .and_then(|r| r.try_get("has_effect").ok())
        .unwrap_or(false);
    let prior_fresh: bool = prior
        .as_ref()
        .and_then(|r| r.try_get("has_freshness").ok())
        .unwrap_or(false);
    let has_eff = effect.is_some();
    let has_fresh = !fresh_val.is_null();

    tx.execute(
        &format!(
            "INSERT INTO {checks_rel}(execution_id,row_id,has_effect,has_freshness) VALUES($1,$2,$3,$4) \
             ON CONFLICT(execution_id,row_id) DO UPDATE SET has_effect=EXCLUDED.has_effect,has_freshness=EXCLUDED.has_freshness"
        ),
        &[&job.id, &record_id, &has_eff, &has_fresh],
    )
    .await?;
    let eff_delta = i32::from(has_eff) - i32::from(prior_eff);
    let fresh_delta = i32::from(has_fresh) - i32::from(prior_fresh);
    tx.execute(
        &format!(
            "UPDATE {} SET checked_effects=checked_effects+$2,checked_freshness=checked_freshness+$3 WHERE id=$1",
            qualified(schema, "tf_table_executions")
        ),
        &[&job.id, &eff_delta, &fresh_delta],
    )
    .await?;
    Ok(())
}

async fn switch_generation(
    tx: &Transaction<'_>,
    schema: &str,
    common_version: i32,
    job: &ExecutionRow,
    target: &Generation,
    source: Option<&Generation>,
) -> Result<(), TableError> {
    require_unique_generation(tx, schema, target.id).await?;
    activate_reverse_fields(tx, schema, target).await?;
    let runtime_role = escape_identifier(&format!("{schema}_runtime"));
    if let Some(src) = source {
        tx.execute(
            &format!(
                "UPDATE {} SET state='retired',retired_at=clock_timestamp() WHERE id=$1",
                qualified(schema, "tf_table_generations")
            ),
            &[&src.id],
        )
        .await?;
        tx.execute(
            &format!(
                "REVOKE ALL ON {} FROM {runtime_role}",
                qualified(schema, &src.physical_table)
            ),
            &[],
        )
        .await?;
    }
    tx.execute(
        &format!(
            "UPDATE {} SET state='active',activated_at=clock_timestamp() WHERE id=$1",
            qualified(schema, "tf_table_generations")
        ),
        &[&target.id],
    )
    .await?;
    tx.execute(
        &format!(
            "GRANT SELECT,INSERT,UPDATE,DELETE ON {} TO {runtime_role}",
            qualified(schema, &target.physical_table)
        ),
        &[],
    )
    .await?;
    let def_json = serde_json::to_value(&target.definition)?;
    tx.execute(
        &format!(
            "UPDATE {} SET physical_table=$2,display_name=$3,target_revision=$4,applied_revision=$4,applied_definition=$5 WHERE id=$1",
            qualified(schema, "tf_table_catalog")
        ),
        &[
            &job.table_id,
            &target.physical_table,
            &target.definition.label,
            &target.revision,
            &def_json,
        ],
    )
    .await?;
    if source.is_none() && common_version >= TABLE_CREATION_ACCESS_VERSION {
        tx.execute(
            &format!(
                "SELECT {}($1)",
                qualified(schema, "tf_table_creation_access")
            ),
            &[&job.id],
        )
        .await?;
    }
    record_table_recommendation_change(
        tx,
        schema,
        job.table_id,
        "definition",
        job.source_generation.is_some(),
    )
    .await?;
    complete_execution(tx, schema, job, &target.revision).await?;
    Ok(())
}

async fn handle_failure(
    conn_str: &str,
    workspace_id: &str,
    proposal_id: Uuid,
    batch_rows: i32,
    recovery: Option<RecoverySnapshot>,
    error: TableError,
) -> Result<AdvanceOutcome, TableError> {
    let is_timeout = matches!(error, TableError::BudgetExceeded)
        || matches!(error.pg_code(), Some("25P03" | "25P04" | "57014"));

    if is_timeout
        && let Some(RecoverySnapshot {
            xid,
            job: Some(failed_job),
            ..
        }) = recovery.clone()
    {
        let ws_id = workspace_id.to_owned();
        let res = with_maintenance_transaction(
            conn_str,
            workspace_id,
            MaintenanceCapability::Migration,
            move |tx, names| {
                let schema = names.schema.clone();
                let ws_id = ws_id.clone();
                let xid = xid.clone();
                let failed_job = failed_job.clone();
                Box::pin(async move {
                    tx.batch_execute("SET LOCAL lock_timeout='250ms'; SET LOCAL transaction_timeout='2s'")
                        .await?;
                    load_manifest(tx, &schema, &ws_id, proposal_id, false)
                        .await
                        .map_err(pack_error)?;
                    let status: Option<String> = tx
                        .query_one("SELECT pg_xact_status($1::text::xid8) AS status", &[&xid])
                        .await?
                        .try_get("status")?;
                    let cur_row = tx
                        .query_one(
                            &format!(
                                "SELECT * FROM {} WHERE id=$1 FOR UPDATE",
                                qualified(&schema, "tf_table_executions")
                            ),
                            &[&failed_job.id],
                        )
                        .await?;
                    let current = ExecutionRow::from_pg(&cur_row).map_err(pack_error)?;
                    if status.as_deref() != Some("aborted")
                        || current.canonical_repr().map_err(pack_error)?
                            != failed_job.canonical_repr().map_err(pack_error)?
                    {
                        return Err(WorkspaceStorageError::Lifecycle("timeout-race".to_owned()));
                    }
                    if current.phase == "blocked"
                        && pending_resume(tx, &schema, proposal_id, current.resumed_sequence)
                            .await
                            .map_err(pack_error)?
                            .is_none()
                    {
                        return Ok(AdvanceOutcome::Blocked);
                    }
                    let failures = current.timeout_failures + 1;
                    let blocked = failures >= 8;
                    let next_limit = (batch_rows.min(current.batch_limit) / 2).max(1);
                    tx.execute(
                        &format!(
                            "UPDATE {} SET batch_limit=$2, \
                               timeout_failures=CASE WHEN $4 THEN 0 ELSE $3 END, \
                               phase=CASE WHEN $4 THEN 'blocked' ELSE phase END, \
                               error_code=CASE WHEN $4 THEN 'execution-timeout' ELSE error_code END, \
                               resumed_sequence=CASE WHEN $4 THEN COALESCE((SELECT max(sequence) FROM {} WHERE proposal_id=$5),-1) ELSE resumed_sequence END \
                             WHERE id=$1",
                            qualified(&schema, "tf_table_executions"),
                            qualified(&schema, "tf_table_proposal_controls"),
                        ),
                        &[&current.id, &next_limit, &failures, &blocked, &proposal_id],
                    )
                    .await?;
                    if blocked {
                        let receipt = json!({
                            "status": "failed",
                            "executionId": current.id.hyphenated().to_string(),
                            "code": "execution-timeout",
                        });
                        tx.execute(
                            &format!(
                                "INSERT INTO {}(proposal_id,table_id,attempt,receipt) \
                                 SELECT $1,$2,COALESCE(max(attempt)+1,0),$3 FROM {} WHERE proposal_id=$1 AND table_id=$2",
                                qualified(&schema, "tf_table_proposal_receipts"),
                                qualified(&schema, "tf_table_proposal_receipts"),
                            ),
                            &[&proposal_id, &current.table_id, &receipt],
                        )
                        .await?;
                    }
                    Ok(if blocked {
                        AdvanceOutcome::Blocked
                    } else {
                        AdvanceOutcome::More
                    })
                })
            },
        )
        .await;
        return match res {
            Ok(outcome) => Ok(outcome),
            Err(recovery_error) if recovery_error.pg_code() == Some("55P03") => {
                Ok(AdvanceOutcome::Wait)
            }
            Err(recovery_error) => {
                tracing::warn!(
                    operation = "tables.execution",
                    %workspace_id,
                    %proposal_id,
                    pg_code = recovery_error.pg_code(),
                    error = %recovery_error,
                    "table-execution-recovery-failed"
                );
                Err(error)
            }
        };
    }

    if let Some(pg) = error.pg_error()
        && let Some(db) = pg.as_db_error()
        && db.code().code() == "23505"
        && db.constraint() == Some("tf_table_execution_live")
    {
        return Ok(AdvanceOutcome::Wait);
    }

    if matches!(&error, TableError::Generation(code) if code == "stale-record") {
        return Ok(AdvanceOutcome::Wait);
    }

    let constraint_failure = matches!(error.pg_code(), Some("23505" | "23503" | "23514" | "23502"));
    let storage_fault = error
        .pg_code()
        .is_some_and(|c| c.len() == 5 && c.starts_with("42"));

    let blockable = matches!(
        error,
        TableError::Access(_)
            | TableError::Proposal(_)
            | TableError::Generation(_)
            | TableError::WorkspaceMember(_)
    ) || constraint_failure
        || storage_fault;

    if !blockable {
        return Err(error);
    }

    if let TableError::Proposal(ref code) = error
        && matches!(
            code.as_str(),
            "proposal-redacted" | "proposal-not-approved" | "dependency-unfinished"
        )
    {
        tracing::warn!(
            operation = "table.proposal.advance",
            %workspace_id,
            %proposal_id,
            error_code = %code,
            "table-execution-blocked"
        );
        return Ok(AdvanceOutcome::Blocked);
    }

    let err_code: String = match &error {
        TableError::Access(AccessError::McpEgressDenied) => "mcp-egress-denied".to_owned(),
        TableError::Access(_) => "access-denied".to_owned(),
        TableError::Proposal(c) | TableError::Generation(c) | TableError::WorkspaceMember(c) => {
            c.clone()
        }
        _ if storage_fault => "storage-fault".to_owned(),
        _ => "invalid-transform".to_owned(),
    };

    tracing::warn!(
        operation = "table.proposal.advance",
        %workspace_id,
        %proposal_id,
        error_code = %err_code,
        pg_code = error.pg_code().unwrap_or(""),
        error = %error,
        "table-execution-blocked"
    );

    let ws_id = workspace_id.to_owned();
    let blocked = with_maintenance_transaction(
        conn_str,
        workspace_id,
        MaintenanceCapability::Migration,
        move |tx, names| {
            let schema = names.schema.clone();
            let ws_id = ws_id.clone();
            let recovery = recovery.clone();
            let err_code = err_code.clone();
            Box::pin(async move {
                let manifest = load_manifest(tx, &schema, &ws_id, proposal_id, false)
                    .await
                    .map_err(pack_error)?;
                let Some(plan) = select_plan(tx, &schema, proposal_id, &manifest)
                    .await
                    .map_err(pack_error)?
                else {
                    return Ok(false);
                };
                let table_id = plan
                    .get("input")
                    .ok_or_else(|| WorkspaceStorageError::Lifecycle("missing input".to_owned()))
                    .and_then(|i| parse_uuid_field(i, "tableId").map_err(pack_error))?;
                let exec_rel = qualified(&schema, "tf_table_executions");
                let existing_row = tx
                    .query_opt(
                        &format!(
                            "SELECT * FROM {exec_rel} WHERE proposal_id=$1 AND table_id=$2 FOR UPDATE"
                        ),
                        &[&proposal_id, &table_id],
                    )
                    .await?;
                let existing = existing_row
                    .as_ref()
                    .map(ExecutionRow::from_pg)
                    .transpose()
                    .map_err(pack_error)?;
                if let Some(ref rec) = recovery {
                    let status: Option<String> = tx
                        .query_one("SELECT pg_xact_status($1::text::xid8) AS status", &[&rec.xid])
                        .await?
                        .try_get("status")?;
                    let cur_repr = existing
                        .as_ref()
                        .map(ExecutionRow::canonical_repr)
                        .transpose()
                        .map_err(pack_error)?;
                    let rec_repr = rec
                        .job
                        .as_ref()
                        .map(ExecutionRow::canonical_repr)
                        .transpose()
                        .map_err(pack_error)?;
                    if status.as_deref() != Some("aborted") || cur_repr != rec_repr {
                        return Ok(false);
                    }
                }
                if let Some(ref ex) = existing
                    && ex.phase == "blocked"
                    && pending_resume(tx, &schema, proposal_id, ex.resumed_sequence)
                        .await
                        .map_err(pack_error)?
                        .is_none()
                {
                    return Ok(true);
                }
                let job = match existing {
                    Some(j) => j,
                    None => {
                        let id = Uuid::new_v4();
                        let pub_id = Uuid::new_v4();
                        let row = tx
                            .query_one(
                                &format!(
                                    "INSERT INTO {exec_rel}(proposal_id,table_id,id,publication_id,phase) \
                                     VALUES($1,$2,$3,$4,'blocked') RETURNING *"
                                ),
                                &[&proposal_id, &table_id, &id, &pub_id],
                            )
                            .await?;
                        ExecutionRow::from_pg(&row).map_err(pack_error)?
                    }
                };
                tx.execute(
                    &format!(
                        "UPDATE {exec_rel} SET phase='blocked',error_code=$2,timeout_failures=0, \
                           resumed_sequence=COALESCE((SELECT max(sequence) FROM {} WHERE proposal_id=$3),-1) \
                         WHERE id=$1",
                        qualified(&schema, "tf_table_proposal_controls")
                    ),
                    &[&job.id, &err_code, &proposal_id],
                )
                .await?;
                let receipt = json!({
                    "status": "failed",
                    "executionId": job.id.hyphenated().to_string(),
                    "code": err_code,
                });
                tx.execute(
                    &format!(
                        "INSERT INTO {}(proposal_id,table_id,attempt,receipt) \
                         SELECT $1,$2,COALESCE(max(attempt)+1,0),$3 FROM {} WHERE proposal_id=$1 AND table_id=$2",
                        qualified(&schema, "tf_table_proposal_receipts"),
                        qualified(&schema, "tf_table_proposal_receipts"),
                    ),
                    &[&proposal_id, &job.table_id, &receipt],
                )
                .await?;
                Ok(true)
            })
        },
    )
    .await?;

    Ok(if blocked {
        AdvanceOutcome::Blocked
    } else {
        AdvanceOutcome::Wait
    })
}

fn creation_guard_reason(err: &TableError) -> Option<&'static str> {
    let db = err.pg_error()?.as_db_error()?;
    if db.code().code() != "42501" {
        return None;
    }
    if !db
        .where_()
        .is_some_and(|w| w.contains(".tf_table_creation_access(uuid)"))
    {
        return None;
    }
    match db.detail()? {
        "receipt-unattributed" => Some("receipt-unattributed"),
        "owner-changed" => Some("owner-changed"),
        "definition-changed" => Some("definition-changed"),
        "generation-superseded" => Some("generation-superseded"),
        "xmin-mismatch" => Some("xmin-mismatch"),
        _ => None,
    }
}

fn is_import_completion_stale(err: &TableError) -> bool {
    let Some(db) = err.pg_error().and_then(tokio_postgres::Error::as_db_error) else {
        return false;
    };
    db.code().code() == "P0001"
        && db.message() == "proposal-stale"
        && db
            .where_()
            .is_some_and(|w| w.contains(".tf_table_import_completion_current()"))
}

fn parse_uuid_field(obj: &Value, key: &str) -> Result<Uuid, TableError> {
    obj.get(key)
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))
}

fn parse_uuid_array_field(obj: &Value, key: &str) -> Result<Vec<Uuid>, TableError> {
    let arr = obj
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
    arr.iter()
        .map(|v| {
            v.as_str()
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))
        })
        .collect()
}

fn pack_error(err: TableError) -> WorkspaceStorageError {
    match err {
        TableError::WorkspaceStorage(e) => e,
        TableError::Pg(e) => WorkspaceStorageError::Pg(e),
        TableError::Access(AccessError::Pg(e)) => WorkspaceStorageError::Pg(e),
        TableError::Access(AccessError::McpEgressDenied) => {
            WorkspaceStorageError::Lifecycle("TF_ERR:mcp-egress-denied".to_owned())
        }
        TableError::Access(AccessError::Denied) => {
            WorkspaceStorageError::Lifecycle("TF_ERR:access-denied".to_owned())
        }
        TableError::Proposal(c) => WorkspaceStorageError::Lifecycle(format!("TF_PROP:{c}")),
        TableError::Generation(c) => WorkspaceStorageError::Lifecycle(format!("TF_GEN:{c}")),
        TableError::WorkspaceMember(c) => WorkspaceStorageError::Lifecycle(format!("TF_MEM:{c}")),
        TableError::BudgetExceeded => WorkspaceStorageError::Lifecycle("TF_BUDGET".to_owned()),
        other => WorkspaceStorageError::Lifecycle(other.to_string()),
    }
}

fn unpack_error(err: WorkspaceStorageError) -> TableError {
    if let WorkspaceStorageError::Lifecycle(ref msg) = err {
        if msg == "TF_BUDGET" {
            return TableError::BudgetExceeded;
        }
        if msg == "TF_ERR:mcp-egress-denied" {
            return TableError::Access(AccessError::McpEgressDenied);
        }
        if msg == "TF_ERR:access-denied" {
            return TableError::Access(AccessError::Denied);
        }
        if let Some(code) = msg.strip_prefix("TF_PROP:") {
            return TableError::Proposal(code.to_owned());
        }
        if let Some(code) = msg.strip_prefix("TF_GEN:") {
            return TableError::Generation(code.to_owned());
        }
        if let Some(code) = msg.strip_prefix("TF_MEM:") {
            return TableError::WorkspaceMember(code.to_owned());
        }
    }
    TableError::WorkspaceStorage(err)
}
