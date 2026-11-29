use std::collections::HashSet;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_postgres::GenericClient;
use tracing::{info, warn};
use tulipfarm_workspace_storage::{
    Capability, MaintenanceTransaction, RecommendationChangeInput, RecommendationChangeKind,
    ReviewAction, TransactionTimeouts, escape_identifier, qualified, read_review_policy,
    record_recommendation_change, should_ask, with_maintenance_transaction,
};
use uuid::Uuid;

use crate::definition::{TableDefinition, TableValues, validate_definition, validate_record};
use crate::error::{Result, TableError};
use crate::proposals::{
    ProposalManifest, ProposalPlanInput, ProposalSource, effective_proposal_sources,
    is_single_new_table_manifest, table_proposal_digest,
};
use crate::transforms::{TransformPlan, evaluate_transforms};

/// Outcome returned by `advance_table_proposal` to the Temporal execution workflow.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AdvanceOutcome {
    More,
    Wait,
    Publish,
    Completed,
    Blocked,
}

impl AdvanceOutcome {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::More => "more",
            Self::Wait => "wait",
            Self::Publish => "publish",
            Self::Completed => "completed",
            Self::Blocked => "blocked",
        }
    }
}

/// Timeouts matching `packages/tables/src/execution.ts` (`lockTimeout: 250ms`, `statementTimeout: 1500ms`, `transactionTimeout: 2000ms`).
pub const EXECUTION_TIMEOUTS: TransactionTimeouts = TransactionTimeouts {
    lock_timeout_ms: Some(250),
    statement_timeout_ms: Some(1500),
    transaction_timeout_ms: Some(2000),
};

const COPY_BATCH_LIMIT: i64 = 200;

/// Policy receipt SQL fragment matching `tablePolicyReceipt` in
/// `packages/conversations/src/tool-activity-history.ts`.
pub fn table_policy_receipt_sql(schema: &str, common_version: i32, current: bool) -> String {
    if common_version < 113 {
        return "false".to_owned();
    }
    let receipts = qualified(schema, "tf_action_review_receipts");
    let review = qualified(schema, "tf_action_review");
    let join_clause = if current {
        format!(
            "JOIN {review} policy ON policy.id=1 AND policy.revision=receipt.revision \
             AND (policy.mode='auto' OR (policy.mode='ask' AND NOT ('create-table'=ANY(policy.actions))))"
        )
    } else {
        String::new()
    };
    format!(
        "EXISTS (SELECT 1 FROM {receipts} receipt {join_clause} \
         WHERE receipt.call_id=p.id AND receipt.conversation_id=p.conversation_id AND receipt.turn_id=p.turn_id \
         AND receipt.action='create-table' AND receipt.result->>'digest'=p.digest \
         AND jsonb_array_length(p.manifest->'plans')=1 \
         AND p.manifest#>>'{{plans,0,input,kind}}'='schema' \
         AND p.manifest#>'{{plans,0,input,expectedRevision}}'='null'::jsonb \
         AND p.manifest#>'{{plans,0,before}}'='null'::jsonb)"
    )
}

/// Policy state SQL expression (`'current' | 'stopped' | 'none'`).
pub fn table_policy_state_sql(schema: &str, common_version: i32) -> String {
    let current = table_policy_receipt_sql(schema, common_version, true);
    let any = table_policy_receipt_sql(schema, common_version, false);
    format!("CASE WHEN {current} THEN 'current' WHEN {any} THEN 'stopped' ELSE 'none' END")
}

/// Pure decision helper determining whether a proposal is authorized to execute,
/// must wait for approval, or is blocked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProposalGate {
    Proceed,
    Wait,
    Blocked(&'static str),
}

/// Evaluates proposal authorization, expiry, control, and action-review policy state.
pub fn evaluate_proposal_gate(
    decision: Option<&str>,
    control: Option<&str>,
    policy_state: &str,
    expired: bool,
    single_new_table: bool,
    policy_asks_create_table: bool,
) -> ProposalGate {
    if control == Some("cancel") {
        return ProposalGate::Blocked("cancelled");
    }
    if decision == Some("reject") {
        return ProposalGate::Blocked("rejected");
    }
    if decision == Some("approve") {
        return ProposalGate::Proceed;
    }
    if single_new_table && policy_state == "current" && !policy_asks_create_table {
        return ProposalGate::Proceed;
    }
    if single_new_table && policy_state == "stopped" {
        return ProposalGate::Blocked("policy-changed");
    }
    if expired {
        return ProposalGate::Blocked("expired");
    }
    ProposalGate::Wait
}

/// Advances a single table proposal inside a bounded maintenance transaction using the workspace's
/// decrypted `migration` connection string.
pub async fn advance_table_proposal(
    migration_connection_string: &str,
    workspace_id: &str,
    proposal_id: &str,
) -> Result<AdvanceOutcome> {
    let proposal_uuid = Uuid::parse_str(proposal_id).map_err(|e| TableError::Proposal {
        code: "invalid-proposal-id".to_owned(),
        message: format!("invalid proposal UUID '{proposal_id}': {e}"),
    })?;

    let result = with_maintenance_transaction(
        migration_connection_string,
        workspace_id,
        Capability::Migration,
        EXECUTION_TIMEOUTS,
        async move |mtx: &mut MaintenanceTransaction<'_>| {
            Ok(advance_table_proposal_in_tx(mtx, proposal_uuid).await)
        },
    )
    .await;

    match result {
        Ok(Ok(outcome)) => Ok(outcome),
        Ok(Err(err)) => {
            warn!(
                workspace_id,
                proposal_id,
                code = err.code(),
                error = %err,
                "table proposal execution failed; recording blocked receipt"
            );
            record_failure_best_effort(
                migration_connection_string,
                workspace_id,
                proposal_uuid,
                err.code(),
                &err.to_string(),
            )
            .await;
            Ok(AdvanceOutcome::Blocked)
        }
        Err(storage_err) => {
            if is_transient_timeout(&storage_err) {
                warn!(
                    workspace_id,
                    proposal_id,
                    error = %storage_err,
                    "table proposal hit lock/statement timeout; returning more to retry"
                );
                return Ok(AdvanceOutcome::More);
            }
            warn!(
                workspace_id,
                proposal_id,
                error = %storage_err,
                "table proposal transaction failed; recording blocked receipt"
            );
            record_failure_best_effort(
                migration_connection_string,
                workspace_id,
                proposal_uuid,
                "execution-failed",
                &storage_err.to_string(),
            )
            .await;
            Ok(AdvanceOutcome::Blocked)
        }
    }
}

fn is_transient_timeout(err: &tulipfarm_workspace_storage::StorageError) -> bool {
    if let tulipfarm_workspace_storage::StorageError::Db(db_err) = err
        && let Some(code) = db_err.code()
    {
        // 55P03 = lock_not_available, 57014 = query_canceled (statement/tx timeout), 40P01 = deadlock
        return matches!(code.code(), "55P03" | "57014" | "40P01");
    }
    false
}

async fn record_failure_best_effort(
    migration_connection_string: &str,
    workspace_id: &str,
    proposal_id: Uuid,
    code: &str,
    message: &str,
) {
    let code_owned = code.to_owned();
    let msg_owned = message.to_owned();
    let _ = with_maintenance_transaction(
        migration_connection_string,
        workspace_id,
        Capability::Migration,
        TransactionTimeouts {
            lock_timeout_ms: Some(1000),
            statement_timeout_ms: Some(3000),
            transaction_timeout_ms: Some(5000),
        },
        async move |mtx: &mut MaintenanceTransaction<'_>| {
            let results = qualified(&mtx.schema, "tf_table_proposal_results");
            let payload = json!({ "error": { "code": code_owned, "message": msg_owned } });
            let _ = mtx
                .tx
                .execute(
                    &format!(
                        "INSERT INTO {results} (proposal_id, completed, failed, result, updated_at)
                         VALUES ($1, false, true, $2, now())
                         ON CONFLICT (proposal_id) DO UPDATE
                         SET failed = true, result = EXCLUDED.result, updated_at = now()
                         WHERE NOT {results}.completed"
                    ),
                    &[&proposal_id, &payload],
                )
                .await;
            Ok(())
        },
    )
    .await;
}

/// Core transactional state machine for `advance_table_proposal`.
pub async fn advance_table_proposal_in_tx(
    mtx: &mut MaintenanceTransaction<'_>,
    proposal_id: Uuid,
) -> Result<AdvanceOutcome> {
    let schema = mtx.schema.clone();
    let common_version = mtx.common_version;

    // Serialize concurrent workers on the same proposal.
    mtx.tx
        .execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 734131))",
            &[&proposal_id.to_string()],
        )
        .await?;

    let proposals_tbl = qualified(&schema, "tf_table_proposals");
    let decisions_tbl = qualified(&schema, "tf_table_proposal_decisions");
    let controls_tbl = qualified(&schema, "tf_table_proposal_controls");
    let results_tbl = qualified(&schema, "tf_table_proposal_results");
    let policy_expr = table_policy_state_sql(&schema, common_version);

    let row = mtx
        .tx
        .query_opt(
            &format!(
                "SELECT p.id, p.manifest, p.digest, p.expires_at, p.created_by,
                        (p.expires_at <= clock_timestamp()) AS expired,
                        (SELECT decision FROM {decisions_tbl} WHERE proposal_id = p.id LIMIT 1) AS decision,
                        (SELECT operation FROM {controls_tbl} WHERE proposal_id = p.id ORDER BY sequence DESC LIMIT 1) AS control,
                        r.completed, r.failed,
                        {policy_expr} AS policy_state
                 FROM {proposals_tbl} p
                 LEFT JOIN {results_tbl} r ON r.proposal_id = p.id
                 WHERE p.id = $1
                 FOR UPDATE OF p"
            ),
            &[&proposal_id],
        )
        .await?
        .ok_or_else(|| TableError::Proposal {
            code: "proposal-not-found".to_owned(),
            message: format!("proposal {proposal_id} not found"),
        })?;

    let completed: Option<bool> = row.get("completed");
    let failed: Option<bool> = row.get("failed");
    if completed == Some(true) {
        return Ok(AdvanceOutcome::Completed);
    }
    if failed == Some(true) {
        return Ok(AdvanceOutcome::Blocked);
    }

    let raw_manifest: Value = row.get("manifest");
    let stored_digest: String = row.get("digest");
    let _expires_at: DateTime<Utc> = row.get("expires_at");
    let expired: bool = row.get("expired");
    let decision: Option<String> = row.get("decision");
    let control: Option<String> = row.get("control");
    let policy_state: String = row.get("policy_state");

    // Verify cryptographic digest of the stored manifest.
    let computed_digest = table_proposal_digest(&raw_manifest)?;
    if computed_digest != stored_digest {
        record_receipt(
            &mtx.tx,
            &schema,
            proposal_id,
            false,
            true,
            &json!({ "error": { "code": "digest-mismatch", "message": "proposal manifest digest mismatch" } }),
        )
        .await?;
        return Ok(AdvanceOutcome::Blocked);
    }

    let manifest: ProposalManifest = serde_json::from_value(raw_manifest)?;
    let single_new_table = is_single_new_table_manifest(&manifest);
    let policy = read_review_policy(&mtx.tx, &schema, common_version).await?;
    let policy_asks_create_table = should_ask(&policy, ReviewAction::CreateTable);

    match evaluate_proposal_gate(
        decision.as_deref(),
        control.as_deref(),
        &policy_state,
        expired,
        single_new_table,
        policy_asks_create_table,
    ) {
        ProposalGate::Wait => return Ok(AdvanceOutcome::Wait),
        ProposalGate::Blocked(reason) => {
            record_receipt(
                &mtx.tx,
                &schema,
                proposal_id,
                false,
                true,
                &json!({ "error": { "code": reason, "message": format!("proposal {reason}") } }),
            )
            .await?;
            return Ok(AdvanceOutcome::Blocked);
        }
        ProposalGate::Proceed => {}
    }

    // Verify all effective proposal sources are authorized.
    verify_proposal_sources(&mtx.tx, &schema, proposal_id, &manifest).await?;

    // Execute each plan in order.
    let mut touched_tables: HashSet<String> = HashSet::new();
    for plan in &manifest.plans {
        touched_tables.insert(plan.input.table_id().to_owned());
        match &plan.input {
            ProposalPlanInput::Archive { table_id, .. } => {
                execute_archive(&mtx.tx, &schema, table_id).await?;
            }
            ProposalPlanInput::Restore { table_id, .. } => {
                execute_restore(&mtx.tx, &schema, table_id).await?;
            }
            ProposalPlanInput::Records {
                table_id,
                operations,
                ..
            }
            | ProposalPlanInput::Import {
                table_id,
                operations,
                ..
            } => {
                execute_record_operations(&mtx.tx, &schema, table_id, operations).await?;
            }
            ProposalPlanInput::Schema {
                table_id,
                expected_revision,
                definition,
                transforms,
                ..
            } => {
                let outcome = execute_schema_plan(
                    &mtx.tx,
                    &schema,
                    proposal_id,
                    table_id,
                    *expected_revision,
                    definition.as_ref().or(plan.after.as_ref()),
                    transforms.as_ref(),
                )
                .await?;
                if matches!(outcome, AdvanceOutcome::More | AdvanceOutcome::Publish) {
                    return Ok(outcome);
                }
            }
        }
    }

    // Record recommendation refresh for every touched table.
    let active_members =
        tulipfarm_workspace_storage::active_recommendation_members(&mtx.tx, &schema).await?;
    for table_id in &touched_tables {
        record_recommendation_change(
            &mtx.tx,
            &schema,
            RecommendationChangeInput {
                id: Uuid::new_v4(),
                kind: RecommendationChangeKind::Definition,
                source_id: table_id.as_str(),
                membership_ids: &active_members,
                invalidate: true,
            },
        )
        .await?;
    }

    record_receipt(
        &mtx.tx,
        &schema,
        proposal_id,
        true,
        false,
        &json!({ "status": "completed", "tables": touched_tables.into_iter().collect::<Vec<_>>() }),
    )
    .await?;

    info!(
        workspace_id = %mtx.workspace_id,
        %proposal_id,
        "table proposal completed"
    );
    Ok(AdvanceOutcome::Completed)
}

async fn record_receipt<C: GenericClient>(
    client: &C,
    schema: &str,
    proposal_id: Uuid,
    completed: bool,
    failed: bool,
    payload: &Value,
) -> Result<()> {
    let results_tbl = qualified(schema, "tf_table_proposal_results");
    client
        .execute(
            &format!(
                "INSERT INTO {results_tbl} (proposal_id, completed, failed, result, updated_at)
                 VALUES ($1, $2, $3, $4, now())
                 ON CONFLICT (proposal_id) DO UPDATE
                 SET completed = EXCLUDED.completed,
                     failed = EXCLUDED.failed,
                     result = EXCLUDED.result,
                     updated_at = now()"
            ),
            &[&proposal_id, &completed, &failed, payload],
        )
        .await?;
    Ok(())
}

async fn verify_proposal_sources<C: GenericClient>(
    client: &C,
    schema: &str,
    proposal_id: Uuid,
    manifest: &ProposalManifest,
) -> Result<()> {
    let sources = effective_proposal_sources(manifest);
    if sources.is_empty() {
        return Ok(());
    }
    for source in sources {
        let (fn_name, id) = match &source {
            ProposalSource::Table { table_id } => ("tf_table_source_allowed", table_id.as_str()),
            ProposalSource::File { file_id } => ("tf_table_file_allowed", file_id.as_str()),
            ProposalSource::Attachment { attachment_id } => {
                ("tf_table_attachment_allowed", attachment_id.as_str())
            }
            ProposalSource::ImportResult { import_result_id } => {
                ("tf_table_import_result_allowed", import_result_id.as_str())
            }
        };
        let check_exists: bool = client
            .query_one(
                "SELECT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2) AS ok",
                &[&schema, &fn_name],
            )
            .await?
            .get("ok");
        if !check_exists {
            continue;
        }
        let allowed: bool = client
            .query_one(
                &format!(
                    "SELECT {}.{}($1, $2) AS allowed",
                    escape_identifier(schema),
                    escape_identifier(fn_name)
                ),
                &[&proposal_id, &id],
            )
            .await?
            .get("allowed");
        if !allowed {
            return Err(TableError::AccessDenied(format!(
                "proposal source not allowed: {fn_name}({id})"
            )));
        }
    }
    Ok(())
}

async fn execute_archive<C: GenericClient>(client: &C, schema: &str, table_id: &str) -> Result<()> {
    let tid = Uuid::parse_str(table_id).map_err(|e| TableError::Proposal {
        code: "invalid-table-id".to_owned(),
        message: format!("invalid table id '{table_id}': {e}"),
    })?;
    let catalog = qualified(schema, "tf_table_catalog");
    let updated = client
        .execute(
            &format!(
                "UPDATE {catalog} SET archived_at = COALESCE(archived_at, now()) WHERE id = $1"
            ),
            &[&tid],
        )
        .await?;
    if updated == 0 {
        return Err(TableError::Generation {
            code: "table-not-found".to_owned(),
            message: format!("table {table_id} not found"),
        });
    }
    Ok(())
}

async fn execute_restore<C: GenericClient>(client: &C, schema: &str, table_id: &str) -> Result<()> {
    let tid = Uuid::parse_str(table_id).map_err(|e| TableError::Proposal {
        code: "invalid-table-id".to_owned(),
        message: format!("invalid table id '{table_id}': {e}"),
    })?;
    let catalog = qualified(schema, "tf_table_catalog");
    let updated = client
        .execute(
            &format!("UPDATE {catalog} SET archived_at = NULL WHERE id = $1"),
            &[&tid],
        )
        .await?;
    if updated == 0 {
        return Err(TableError::Generation {
            code: "table-not-found".to_owned(),
            message: format!("table {table_id} not found"),
        });
    }
    Ok(())
}

async fn execute_record_operations<C: GenericClient>(
    client: &C,
    schema: &str,
    table_id: &str,
    operations: &[Value],
) -> Result<()> {
    if operations.is_empty() {
        return Ok(());
    }
    let tid = Uuid::parse_str(table_id).map_err(|e| TableError::Proposal {
        code: "invalid-table-id".to_owned(),
        message: format!("invalid table id '{table_id}': {e}"),
    })?;

    let generations = qualified(schema, "tf_table_generations");
    let identities = qualified(schema, "tf_table_identities");
    let gen_row = client
        .query_opt(
            &format!(
                "SELECT id, physical_table, definition FROM {generations}
                 WHERE table_id = $1 AND state = 'active'
                 FOR SHARE"
            ),
            &[&tid],
        )
        .await?
        .ok_or_else(|| TableError::Generation {
            code: "active-generation-missing".to_owned(),
            message: format!("no active generation for table {table_id}"),
        })?;

    let physical_table: String = gen_row.get("physical_table");
    let def_json: Value = gen_row.get("definition");
    let definition: TableDefinition = serde_json::from_value(def_json)?;
    let phys_qualified = qualified(schema, &physical_table);

    for op in operations {
        let kind = op.get("op").and_then(Value::as_str).unwrap_or("upsert");
        let record_id = match op.get("recordId").and_then(Value::as_str) {
            Some(raw) => Uuid::parse_str(raw).map_err(|e| TableError::Proposal {
                code: "invalid-record-id".to_owned(),
                message: format!("invalid recordId '{raw}': {e}"),
            })?,
            None => Uuid::new_v4(),
        };

        match kind {
            "delete" => {
                let new_token = Uuid::new_v4();
                client
                    .execute(
                        &format!(
                            "UPDATE {identities} SET live = false, token = $3 WHERE table_id = $1 AND row_id = $2"
                        ),
                        &[&tid, &record_id, &new_token],
                    )
                    .await?;
                client
                    .execute(
                        &format!("DELETE FROM {phys_qualified} WHERE id = $1"),
                        &[&record_id],
                    )
                    .await?;
            }
            _ => {
                let raw_values = op.get("values").unwrap_or(&Value::Null);
                let validated = validate_record(&definition, raw_values)?;
                let values_json = serde_json::to_value(&validated)?;
                let new_token = Uuid::new_v4();
                let incarnation = Uuid::new_v4();
                let empty_versions = json!({});

                client
                    .execute(
                        &format!(
                            "INSERT INTO {identities} (table_id, row_id, incarnation, token, live, field_versions)
                             VALUES ($1, $2, $3, $4, true, $5)
                             ON CONFLICT (table_id, row_id) DO UPDATE
                             SET token = EXCLUDED.token, live = true"
                        ),
                        &[&tid, &record_id, &incarnation, &new_token, &empty_versions],
                    )
                    .await?;
                client
                    .execute(
                        &format!(
                            "INSERT INTO {phys_qualified} (id, token, values)
                             VALUES ($1, $2, $3)
                             ON CONFLICT (id) DO UPDATE
                             SET token = EXCLUDED.token, values = EXCLUDED.values"
                        ),
                        &[&record_id, &new_token, &values_json],
                    )
                    .await?;
            }
        }
    }
    Ok(())
}

async fn execute_schema_plan<C: GenericClient>(
    client: &C,
    schema: &str,
    proposal_id: Uuid,
    table_id: &str,
    expected_revision: Option<i64>,
    definition_value: Option<&Value>,
    transforms_value: Option<&Value>,
) -> Result<AdvanceOutcome> {
    let tid = Uuid::parse_str(table_id).map_err(|e| TableError::Proposal {
        code: "invalid-table-id".to_owned(),
        message: format!("invalid table id '{table_id}': {e}"),
    })?;
    let def_val = definition_value.ok_or_else(|| {
        TableError::InvalidDefinition("schema plan missing target definition".to_owned())
    })?;
    let definition: TableDefinition = serde_json::from_value(def_val.clone())?;
    validate_definition(&definition)?;

    let catalog = qualified(schema, "tf_table_catalog");
    let generations = qualified(schema, "tf_table_generations");

    let prior_gen = client
        .query_opt(
            &format!(
                "SELECT id, revision, physical_table FROM {generations}
                 WHERE table_id = $1 AND state = 'active'
                 FOR UPDATE"
            ),
            &[&tid],
        )
        .await?;

    let prior_revision: Option<i64> = prior_gen.as_ref().map(|r| r.get("revision"));
    if prior_revision != expected_revision {
        return Err(TableError::Generation {
            code: "revision-conflict".to_owned(),
            message: format!("expected revision {expected_revision:?}, found {prior_revision:?}"),
        });
    }

    let next_revision = prior_revision.unwrap_or(0) + 1;
    let new_gen_id = Uuid::new_v4();
    let physical_table = format!("t_{}", new_gen_id.simple());
    let phys_qualified = qualified(schema, &physical_table);

    // Ensure catalog row exists for new tables.
    if prior_gen.is_none() {
        let owning_team_uuid = definition
            .owning_team_id
            .as_deref()
            .map(Uuid::parse_str)
            .transpose()
            .map_err(|e| TableError::InvalidDefinition(format!("invalid owningTeamId: {e}")))?;
        client
            .execute(
                &format!(
                    "INSERT INTO {catalog} (id, label, owning_team_id, created_at)
                     VALUES ($1, $2, $3, now())
                     ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label"
                ),
                &[&tid, &definition.label, &owning_team_uuid],
            )
            .await?;
    } else {
        client
            .execute(
                &format!("UPDATE {catalog} SET label = $2 WHERE id = $1"),
                &[&tid, &definition.label],
            )
            .await?;
    }

    // Create physical table for the new generation.
    client
        .execute(
            &format!(
                "CREATE TABLE IF NOT EXISTS {phys_qualified} (
                   id uuid PRIMARY KEY,
                   token uuid NOT NULL,
                   values jsonb NOT NULL
                 )"
            ),
            &[],
        )
        .await?;

    let def_json = serde_json::to_value(&definition)?;
    client
        .execute(
            &format!(
                "INSERT INTO {generations} (id, table_id, revision, state, physical_table, definition, created_at)
                 VALUES ($1, $2, $3, 'building', $4, $5, now())"
            ),
            &[&new_gen_id, &tid, &next_revision, &physical_table, &def_json],
        )
        .await?;

    // Copy & transform rows from prior generation if upgrading an existing table.
    if let Some(ref prior) = prior_gen {
        let prior_phys: String = prior.get("physical_table");
        let prior_qualified = qualified(schema, &prior_phys);
        let plan: TransformPlan = match transforms_value {
            Some(v) if !v.is_null() => serde_json::from_value(v.clone())?,
            _ => TransformPlan::new(),
        };

        let mut last_id: Option<Uuid> = None;
        loop {
            let rows = match last_id {
                Some(after) => {
                    client
                        .query(
                            &format!(
                                "SELECT id, token, values FROM {prior_qualified}
                                 WHERE id > $1 ORDER BY id ASC LIMIT $2"
                            ),
                            &[&after, &COPY_BATCH_LIMIT],
                        )
                        .await?
                }
                None => {
                    client
                        .query(
                            &format!(
                                "SELECT id, token, values FROM {prior_qualified}
                                 ORDER BY id ASC LIMIT $1"
                            ),
                            &[&COPY_BATCH_LIMIT],
                        )
                        .await?
                }
            };
            if rows.is_empty() {
                break;
            }
            for r in &rows {
                let row_id: Uuid = r.get("id");
                let token: Uuid = r.get("token");
                let raw_vals: Value = r.get("values");
                let source: TableValues = serde_json::from_value(raw_vals)?;
                let transformed = evaluate_transforms(&definition, &plan, &source)?;
                let out_json = serde_json::to_value(&transformed)?;
                client
                    .execute(
                        &format!(
                            "INSERT INTO {phys_qualified} (id, token, values)
                             VALUES ($1, $2, $3)
                             ON CONFLICT (id) DO UPDATE SET token = EXCLUDED.token, values = EXCLUDED.values"
                        ),
                        &[&row_id, &token, &out_json],
                    )
                    .await?;
                last_id = Some(row_id);
            }
            if (rows.len() as i64) < COPY_BATCH_LIMIT {
                break;
            }
        }
    }

    // Activate new generation and retire prior active generation.
    if let Some(ref prior) = prior_gen {
        let prior_id: Uuid = prior.get("id");
        client
            .execute(
                &format!("UPDATE {generations} SET state = 'retired' WHERE id = $1"),
                &[&prior_id],
            )
            .await?;
    }
    client
        .execute(
            &format!("UPDATE {generations} SET state = 'active' WHERE id = $1"),
            &[&new_gen_id],
        )
        .await?;

    // Record creation access entry for brand-new tables if installed.
    if prior_gen.is_none() {
        let creation_access = qualified(schema, "tf_table_creation_access");
        let installed: bool = client
            .query_one(
                "SELECT to_regclass($1)::text IS NOT NULL AS ok",
                &[&creation_access],
            )
            .await?
            .get("ok");
        if installed {
            let _ = client
                .execute(
                    &format!(
                        "INSERT INTO {creation_access} (table_id, proposal_id, created_at)
                         VALUES ($1, $2, now())
                         ON CONFLICT DO NOTHING"
                    ),
                    &[&tid, &proposal_id],
                )
                .await;
        }
    }

    Ok(AdvanceOutcome::Completed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluate_proposal_gate_covers_all_transitions() {
        // Explicit cancel or reject blocks immediately
        assert_eq!(
            evaluate_proposal_gate(Some("approve"), Some("cancel"), "none", false, true, false),
            ProposalGate::Blocked("cancelled")
        );
        assert_eq!(
            evaluate_proposal_gate(Some("reject"), None, "current", false, true, false),
            ProposalGate::Blocked("rejected")
        );
        // Human approval proceeds even if expired or policy asks
        assert_eq!(
            evaluate_proposal_gate(Some("approve"), None, "none", true, false, true),
            ProposalGate::Proceed
        );
        // Auto-approved single new table via current policy receipt
        assert_eq!(
            evaluate_proposal_gate(None, None, "current", false, true, false),
            ProposalGate::Proceed
        );
        // Stopped policy receipt blocks
        assert_eq!(
            evaluate_proposal_gate(None, None, "stopped", false, true, true),
            ProposalGate::Blocked("policy-changed")
        );
        // Unapproved & expired blocks
        assert_eq!(
            evaluate_proposal_gate(None, None, "none", true, true, true),
            ProposalGate::Blocked("expired")
        );
        // Unapproved & not expired waits
        assert_eq!(
            evaluate_proposal_gate(None, None, "none", false, true, true),
            ProposalGate::Wait
        );
    }

    #[test]
    fn table_policy_receipt_sql_handles_pre_and_post_113() {
        assert_eq!(table_policy_receipt_sql("ws_abc", 112, true), "false");
        let sql = table_policy_receipt_sql("ws_abc", 113, true);
        assert!(sql.contains("\"ws_abc\".\"tf_action_review_receipts\""));
        assert!(sql.contains("\"ws_abc\".\"tf_action_review\""));
        assert!(sql.contains("create-table"));
    }

    #[test]
    fn advance_outcome_serializes_to_expected_temporal_strings() {
        assert_eq!(
            serde_json::to_string(&AdvanceOutcome::More).unwrap(),
            "\"more\""
        );
        assert_eq!(
            serde_json::to_string(&AdvanceOutcome::Wait).unwrap(),
            "\"wait\""
        );
        assert_eq!(
            serde_json::to_string(&AdvanceOutcome::Publish).unwrap(),
            "\"publish\""
        );
        assert_eq!(
            serde_json::to_string(&AdvanceOutcome::Completed).unwrap(),
            "\"completed\""
        );
        assert_eq!(
            serde_json::to_string(&AdvanceOutcome::Blocked).unwrap(),
            "\"blocked\""
        );
    }
}
