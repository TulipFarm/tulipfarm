use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value, json};
use tokio_postgres::Transaction;
use tulipfarm_access::{
    HumanActor, SourceDependency, require_table_creation, require_table_files,
    require_table_permission,
};
use tulipfarm_workspace_storage::qualified;
use uuid::Uuid;

use crate::canonical::canonical_json;
use crate::definition::{TableDefinition, TableField, TableValues, validate_record};
use crate::error::TableError;
use crate::store::{
    ProposalRecord, non_table_asset_ids_sql, tasks_table_id, workspace_members_table_id,
};
use crate::transforms::{TransformOutcome, evaluate_transforms};

pub const FILE_CHECK_BATCH: usize = 256;

fn field_file_ids(val: &Value) -> Vec<String> {
    if val.get("kind").and_then(Value::as_str) != Some("file") {
        return Vec::new();
    }
    val.get("fileIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

pub fn added_file_ids(before: Option<&TableValues>, after: Option<&TableValues>) -> Vec<Uuid> {
    let existing: HashMap<&String, Vec<String>> = before
        .map(|b| b.iter().map(|(k, v)| (k, field_file_ids(v))).collect())
        .unwrap_or_default();
    let mut added: Vec<String> = Vec::new();
    if let Some(after) = after {
        for (fid, val) in after {
            let prev = existing.get(fid);
            for id in field_file_ids(val) {
                if !prev.is_some_and(|p| p.contains(&id)) {
                    added.push(id);
                }
            }
        }
    }
    added.sort();
    added.dedup();
    added
        .into_iter()
        .filter_map(|s| Uuid::parse_str(&s).ok())
        .collect()
}

pub async fn require_file_batches(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    file_ids: &[Uuid],
) -> Result<(), TableError> {
    if file_ids.is_empty() {
        return Ok(());
    }
    let mut ids = file_ids.to_vec();
    ids.sort_unstable();
    ids.dedup();
    for chunk in ids.chunks(FILE_CHECK_BATCH) {
        require_table_files(tx, schema, actor, chunk).await?;
    }
    Ok(())
}

pub fn changed_effect(
    record_id: Uuid,
    before: Option<&TableValues>,
    after: Option<&TableValues>,
    observed: &[String],
) -> Result<Option<Value>, TableError> {
    let rid = record_id.hyphenated().to_string();
    let Some(before) = before else {
        return Ok(Some(json!({
            "recordId": rid,
            "kind": "create",
            "before": Value::Null,
            "after": after.map(|v| Value::Object(v.clone())).unwrap_or(Value::Null),
        })));
    };
    let Some(after) = after else {
        return Ok(Some(json!({
            "recordId": rid,
            "kind": "delete",
            "before": Value::Object(before.clone()),
            "after": Value::Null,
        })));
    };
    let mut all_keys: HashSet<String> = HashSet::new();
    all_keys.extend(before.keys().cloned());
    all_keys.extend(after.keys().cloned());

    let mut changed = Vec::new();
    for id in all_keys {
        let b_val = before.get(&id).unwrap_or(&Value::Null);
        let a_val = after.get(&id).unwrap_or(&Value::Null);
        if canonical_json(b_val)? != canonical_json(a_val)?
            || before.contains_key(&id) != after.contains_key(&id)
        {
            changed.push(id);
        }
    }
    if changed.is_empty() {
        return Ok(None);
    }
    let mut relevant: Vec<String> = changed;
    relevant.extend(observed.iter().cloned());
    relevant.sort();
    relevant.dedup();

    let mut b_obj = Map::new();
    let mut a_obj = Map::new();
    for id in &relevant {
        if let Some(v) = before.get(id) {
            b_obj.insert(id.clone(), v.clone());
        }
        if let Some(v) = after.get(id) {
            a_obj.insert(id.clone(), v.clone());
        }
    }
    Ok(Some(json!({
        "recordId": rid,
        "kind": "update",
        "before": Value::Object(b_obj),
        "after": Value::Object(a_obj),
    })))
}

pub fn collect_transform_field_refs(value: &Value, out: &mut HashSet<String>) {
    match value {
        Value::Object(map) => {
            if map.get("op").and_then(Value::as_str) == Some("field")
                && let Some(fid) = map.get("fieldId").and_then(Value::as_str)
            {
                out.insert(fid.to_ascii_lowercase());
            }
            for child in map.values() {
                collect_transform_field_refs(child, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_transform_field_refs(item, out);
            }
        }
        _ => {}
    }
}

pub fn transformed_effect(
    plan_input: &Value,
    target: &TableDefinition,
    record_id: Uuid,
    values: &TableValues,
) -> Result<Option<Value>, TableError> {
    if plan_input
        .get("expectedRevision")
        .is_none_or(Value::is_null)
    {
        return Err(TableError::Proposal("proposal-stale".to_owned()));
    }
    let transforms = plan_input
        .get("transforms")
        .ok_or_else(|| TableError::Proposal("invalid-transform".to_owned()))?;
    let rid = record_id.hyphenated().to_string();
    let next_values = match evaluate_transforms(transforms, values, target, Some(&rid)) {
        TransformOutcome::Ok(v) => v,
        TransformOutcome::Err { .. } => {
            return Err(TableError::Proposal("invalid-transform".to_owned()));
        }
    };
    let mut refs = HashSet::new();
    collect_transform_field_refs(transforms, &mut refs);
    let observed: Vec<String> = refs.into_iter().collect();
    changed_effect(record_id, Some(values), Some(&next_values), &observed)
}

pub fn record_effects(
    plan_input: &Value,
    definition: &TableDefinition,
    records: &[ProposalRecord],
) -> Result<Vec<Value>, TableError> {
    let current: HashMap<Uuid, &TableValues> = records.iter().map(|r| (r.id, &r.values)).collect();
    let changes = plan_input
        .get("changes")
        .and_then(Value::as_array)
        .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
    let mut effects = Vec::new();
    for change in changes {
        let rid_str = change
            .get("recordId")
            .and_then(Value::as_str)
            .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
        let rid = Uuid::parse_str(rid_str)
            .map_err(|_| TableError::Proposal("proposal-conflict".to_owned()))?;
        let kind = change
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| TableError::Proposal("proposal-conflict".to_owned()))?;
        let before = current.get(&rid).copied();
        if (kind == "create") != before.is_none() {
            return Err(TableError::Proposal("proposal-stale".to_owned()));
        }
        let after = if kind == "delete" {
            None
        } else {
            let mut merged = if kind == "update" {
                before.cloned().unwrap_or_default()
            } else {
                TableValues::new()
            };
            if let Some(vals) = change.get("values").and_then(Value::as_object) {
                for (k, v) in vals {
                    merged.insert(k.clone(), v.clone());
                }
            }
            Some(validate_record(definition, &merged)?)
        };
        if let Some(eff) = changed_effect(rid, before, after.as_ref(), &[])? {
            effects.push(eff);
        }
    }
    effects.sort_by(|a, b| {
        let ka = a.get("recordId").and_then(Value::as_str).unwrap_or("");
        let kb = b.get("recordId").and_then(Value::as_str).unwrap_or("");
        ka.cmp(kb)
    });
    Ok(effects)
}

pub fn proposal_freshness(
    plan_input: &Value,
    before: Option<&TableDefinition>,
    changes: &[Value],
    observed: &[ProposalRecord],
) -> Vec<Value> {
    let mut scope: HashMap<String, HashSet<String>> = HashMap::new();
    for effect in changes {
        if let Some(rid) = effect.get("recordId").and_then(Value::as_str) {
            let entry = scope.entry(rid.to_owned()).or_default();
            if let Some(b) = effect.get("before").and_then(Value::as_object) {
                for k in b.keys() {
                    entry.insert(k.clone());
                }
            }
        }
    }

    let kind = plan_input.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "import"
        && let Some(mappings) = plan_input.get("mappings").and_then(Value::as_array)
    {
        let mapped_ids: Vec<String> = mappings
            .iter()
            .filter_map(|m| {
                m.get("fieldId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
            .collect();
        for fields in scope.values_mut() {
            for fid in &mapped_ids {
                fields.insert(fid.clone());
            }
        }
    }
    if kind == "records"
        && let Some(plan_changes) = plan_input.get("changes").and_then(Value::as_array)
    {
        for change in plan_changes {
            if let Some(rid) = change.get("recordId").and_then(Value::as_str) {
                let entry = scope.entry(rid.to_owned()).or_default();
                if change.get("kind").and_then(Value::as_str) == Some("update")
                    && let Some(vals) = change.get("values").and_then(Value::as_object)
                {
                    for k in vals.keys() {
                        entry.insert(k.clone());
                    }
                }
            }
        }
    }
    if kind == "schema" {
        let mut fields = HashSet::new();
        if let Some(outputs) = plan_input
            .get("transforms")
            .and_then(|t| t.get("outputs"))
            .and_then(Value::as_array)
        {
            for o in outputs {
                if let Some(fid) = o.get("fieldId").and_then(Value::as_str) {
                    fields.insert(fid.to_ascii_lowercase());
                }
            }
        }
        if let Some(before_def) = before {
            let target_ids: HashSet<String> = plan_input
                .get("target")
                .and_then(|t| t.get("fields"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|f| {
                            f.get("id")
                                .and_then(Value::as_str)
                                .map(str::to_ascii_lowercase)
                        })
                        .collect()
                })
                .unwrap_or_default();
            for f in &before_def.fields {
                let fid = f.id().hyphenated().to_string();
                if !target_ids.contains(&fid) {
                    fields.insert(fid);
                }
            }
        }
        if let Some(t) = plan_input.get("transforms") {
            collect_transform_field_refs(t, &mut fields);
        }
        if !fields.is_empty() {
            for row in observed {
                let entry = scope.entry(row.id.hyphenated().to_string()).or_default();
                for f in &fields {
                    entry.insert(f.clone());
                }
            }
        }
    }

    let by_id: HashMap<String, &ProposalRecord> = observed
        .iter()
        .map(|r| (r.id.hyphenated().to_string(), r))
        .collect();
    let mut sorted_ids: Vec<String> = scope.keys().cloned().collect();
    sorted_ids.sort();

    sorted_ids
        .into_iter()
        .map(|id| {
            let row = by_id.get(&id).copied();
            let mut f_list: Vec<String> = scope.remove(&id).unwrap_or_default().into_iter().collect();
            f_list.sort();
            let mut f_map = Map::new();
            for f in f_list {
                let ver = row.and_then(|r| {
                    r.field_versions
                        .get(&f)
                        .copied()
                        .or(Some(r.incarnation))
                });
                f_map.insert(
                    f,
                    ver.map(|u| Value::String(u.hyphenated().to_string()))
                        .unwrap_or(Value::Null),
                );
            }
            json!({
                "id": id,
                "incarnation": row.map(|r| Value::String(r.incarnation.hyphenated().to_string())).unwrap_or(Value::Null),
                "fields": Value::Object(f_map),
            })
        })
        .collect()
}

pub async fn require_proposal_capture_current(
    tx: &Transaction<'_>,
    schema: &str,
    proposal_id: Uuid,
    table_id: Uuid,
) -> Result<(), TableError> {
    let current: bool = tx
        .query_one(
            &format!(
                "SELECT {}($1,$2) AS current",
                qualified(schema, "tf_table_proposal_capture_current")
            ),
            &[&proposal_id, &table_id],
        )
        .await?
        .try_get("current")?;
    if !current {
        return Err(TableError::Proposal("proposal-stale".to_owned()));
    }
    Ok(())
}

pub async fn destination_audience(
    tx: &Transaction<'_>,
    schema: &str,
    table_id: Uuid,
) -> Result<Value, TableError> {
    let team_rows = tx
        .query(
            &format!(
                "SELECT DISTINCT team_id FROM {} WHERE permission='table.row.read' \
                 AND (asset_id=$1 OR asset_id=(SELECT owning_team_id FROM {} WHERE id=$1)) ORDER BY team_id",
                qualified(schema, "tf_grants"),
                qualified(schema, "tf_table_catalog"),
            ),
            &[&table_id],
        )
        .await?;
    let mut teams = Vec::with_capacity(team_rows.len());
    for r in team_rows {
        let tid: Uuid = r.try_get("team_id")?;
        teams.push(tid.hyphenated().to_string());
    }

    let member_rows = tx
        .query(
            &format!(
                "SELECT m.id AS membership_id FROM {} m WHERE m.removed_at IS NULL \
                 AND (m.role='admin' OR EXISTS( \
                   SELECT 1 FROM {} g WHERE g.permission = ANY(ARRAY['table.row.read']::text[]) \
                     AND (g.asset_id=$1 OR g.asset_id=(SELECT owning_team_id FROM {} WHERE id=$1)) \
                     AND EXISTS(SELECT 1 FROM {} tm WHERE tm.team_id=g.team_id AND tm.membership_id=m.id) \
                 )) ORDER BY membership_id",
                qualified(schema, "tf_memberships"),
                qualified(schema, "tf_grants"),
                qualified(schema, "tf_table_catalog"),
                qualified(schema, "tf_member_teams"),
            ),
            &[&table_id],
        )
        .await?;
    let mut members = Vec::with_capacity(member_rows.len());
    for r in member_rows {
        let mid: Uuid = r.try_get("membership_id")?;
        members.push(mid.hyphenated().to_string());
    }

    Ok(json!({
        "policy": "table-permissions",
        "administrators": true,
        "teams": teams,
        "members": members,
    }))
}

pub async fn plan_authority(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    plan_input: &Value,
    before: Option<&TableDefinition>,
    after: &TableDefinition,
    effects: &[Value],
) -> Result<(), TableError> {
    let kind = plan_input.get("kind").and_then(Value::as_str).unwrap_or("");
    let table_id = after.id;

    if kind == "schema" && before.is_none() {
        require_table_creation(tx, schema, actor, after.owning_team_id).await?;
        let non_table = non_table_asset_ids_sql(tx, schema).await?;
        let reserved = tx
            .query_opt(
                &format!("SELECT 1 FROM ({non_table}) reserved WHERE id=$1"),
                &[&table_id],
            )
            .await?;
        if reserved.is_some() {
            return Err(TableError::Proposal("proposal-conflict".to_owned()));
        }
    } else {
        require_table_permission(tx, schema, actor, table_id, "table.row.read").await?;
        if kind == "schema" {
            require_table_permission(tx, schema, actor, table_id, "table.schema.manage").await?;
        }
        let owner: Uuid = tx
            .query_one(
                &format!(
                    "SELECT owning_team_id FROM {} WHERE id=$1 FOR SHARE",
                    qualified(schema, "tf_table_catalog")
                ),
                &[&table_id],
            )
            .await?
            .try_get("owning_team_id")?;
        if let Some(before_def) = before
            && before_def.owning_team_id != owner
        {
            return Err(TableError::Proposal("proposal-stale".to_owned()));
        }
    }

    if kind == "schema" {
        if let Some(before_def) = before
            && before_def.owning_team_id != after.owning_team_id
        {
            return Err(TableError::Proposal("proposal-conflict".to_owned()));
        }
        let all_fields = before
            .map(|b| b.fields.as_slice())
            .unwrap_or(&[])
            .iter()
            .chain(after.fields.iter());
        for field in all_fields {
            if let TableField::Relationship {
                target_table_id,
                reverse,
                ..
            } = field
            {
                require_table_permission(tx, schema, actor, *target_table_id, "table.row.read")
                    .await?;
                if reverse.is_some() {
                    require_table_permission(
                        tx,
                        schema,
                        actor,
                        *target_table_id,
                        "table.schema.manage",
                    )
                    .await?;
                }
            }
        }
    }

    if kind == "archive" || kind == "restore" {
        require_table_permission(tx, schema, actor, table_id, "table.schema.manage").await?;
        if workspace_members_table_id(tx, schema).await? == Some(table_id) {
            return Err(TableError::WorkspaceMember(
                "member-table-protected".to_owned(),
            ));
        }
        if tasks_table_id(tx, schema).await? == Some(table_id) {
            return Err(TableError::Proposal("tasks-table-protected".to_owned()));
        }
    }

    if kind == "records"
        && let Some(changes) = plan_input.get("changes").and_then(Value::as_array)
    {
        let mut kinds: HashSet<&str> = HashSet::new();
        for c in changes {
            if let Some(k) = c.get("kind").and_then(Value::as_str) {
                kinds.insert(k);
            }
        }
        for k in kinds {
            require_table_permission(tx, schema, actor, table_id, &format!("table.row.{k}"))
                .await?;
        }
    }

    let mut effect_kinds: HashSet<&str> = HashSet::new();
    for eff in effects {
        if let Some(k) = eff.get("kind").and_then(Value::as_str) {
            effect_kinds.insert(k);
        }
    }
    for k in effect_kinds {
        require_table_permission(tx, schema, actor, table_id, &format!("table.row.{k}")).await?;
    }

    if kind == "schema"
        && let Some(before_def) = before
        && !effects.is_empty()
        && before_def
            .fields
            .iter()
            .any(|f| !after.fields.iter().any(|n| n.id() == f.id()))
    {
        require_table_permission(tx, schema, actor, table_id, "table.row.delete").await?;
    }
    Ok(())
}

pub async fn archive_blockers(
    tx: &Transaction<'_>,
    schema: &str,
    table_id: Uuid,
) -> Result<Option<&'static str>, TableError> {
    let id_str = table_id.hyphenated().to_string();
    let linked = tx
        .query_opt(
            &format!(
                "SELECT 1 FROM {} g JOIN {} c ON c.id=g.table_id \
                 WHERE g.state='active' AND c.archived_at IS NULL AND g.table_id<>$1 AND g.definition::text LIKE '%' || $2 || '%' LIMIT 1",
                qualified(schema, "tf_table_generations"),
                qualified(schema, "tf_table_catalog"),
            ),
            &[&table_id, &id_str],
        )
        .await?;
    if linked.is_some() {
        return Ok(Some("table-linked"));
    }

    let check = qualified(schema, "tf_table_workflow_active");
    let sig = format!("{check}(uuid)");
    let checked: Option<bool> = tx
        .query_one(
            &format!("SELECT CASE WHEN to_regprocedure($2) IS NULL THEN NULL ELSE {check}($1::uuid) END AS active"),
            &[&table_id, &sig],
        )
        .await?
        .try_get("active")?;
    if let Some(active) = checked {
        return Ok(if active {
            Some("workflow-active")
        } else {
            None
        });
    }

    let wf = tx
        .query_opt(
            &format!(
                "SELECT 1 FROM {} w JOIN {} r ON r.workflow_id=w.id AND r.id=w.active_revision \
                 WHERE w.enabled AND r.definition::text LIKE '%' || $1 || '%' LIMIT 1",
                qualified(schema, "tf_workflows"),
                qualified(schema, "tf_workflow_revisions"),
            ),
            &[&id_str],
        )
        .await?;
    Ok(if wf.is_some() {
        Some("workflow-active")
    } else {
        None
    })
}

pub async fn require_fixed_table_title(
    tx: &Transaction<'_>,
    schema: &str,
    after: &TableDefinition,
    before: Option<&TableDefinition>,
) -> Result<(), TableError> {
    let rel = qualified(schema, "tf_table_names");
    let installed: Option<String> = tx
        .query_one("SELECT to_regclass($1)::text AS rel", &[&rel])
        .await?
        .try_get("rel")?;
    if installed.is_none() {
        return Ok(());
    }
    if let Some(before_def) = before
        && before_def.label != after.label
    {
        return Err(TableError::Proposal("table-title-immutable".to_owned()));
    }
    let row = tx
        .query_opt(
            &format!("SELECT title FROM {rel} WHERE table_id=$1"),
            &[&after.id],
        )
        .await?;
    if let Some(row) = row {
        let title: String = row.try_get("title")?;
        if title != after.label {
            return Err(TableError::Proposal("table-title-immutable".to_owned()));
        }
    }
    Ok(())
}

pub async fn effective_proposal_sources(
    tx: &Transaction<'_>,
    schema: &str,
    proposal_id: Uuid,
    manifest_plans: &[Value],
    sources: &[SourceDependency],
) -> Result<Vec<SourceDependency>, TableError> {
    let has_table_src = sources.iter().any(|s| {
        matches!(
            s.get("kind").and_then(Value::as_str),
            Some("table-rows" | "table-schema")
        )
    });
    if !has_table_src {
        return Ok(sources.to_vec());
    }

    let rows = tx
        .query(
            &format!(
                "SELECT kind,e.table_id,old.revision AS old_revision,active.revision \
                 FROM {} e \
                 JOIN {} r ON r.proposal_id=e.proposal_id AND r.table_id=e.table_id \
                   AND r.receipt->>'status'='completed' AND r.receipt->>'executionId'=e.id::text AND r.receipt->>'revision'=e.revision \
                 JOIN {} old ON old.id=e.source_generation AND old.table_id=e.table_id \
                 JOIN {} active ON active.id=e.target_generation AND active.table_id=e.table_id \
                   AND active.revision=e.revision AND active.state='active' \
                 JOIN {} c ON c.id=e.table_id AND c.applied_revision=active.revision AND c.physical_table=active.physical_table \
                 CROSS JOIN unnest(ARRAY['table-rows','table-schema']) AS kind \
                 WHERE e.proposal_id=$1 AND e.phase='completed' \
                   AND NOT EXISTS(SELECT 1 FROM {} later \
                     WHERE later.proposal_id=r.proposal_id AND later.table_id=r.table_id AND later.attempt>r.attempt) \
                 UNION ALL \
                 SELECT 'table-schema',e.table_id,active.revision,e.revision \
                 FROM {} e \
                 JOIN {} c ON c.id=e.table_id AND c.target_revision=e.revision \
                 JOIN {} active ON active.table_id=e.table_id AND active.state='active' \
                 WHERE e.proposal_id=$1 AND e.phase<>'completed'",
                qualified(schema, "tf_table_executions"),
                qualified(schema, "tf_table_proposal_receipts"),
                qualified(schema, "tf_table_generations"),
                qualified(schema, "tf_table_generations"),
                qualified(schema, "tf_table_catalog"),
                qualified(schema, "tf_table_proposal_receipts"),
                qualified(schema, "tf_table_executions"),
                qualified(schema, "tf_table_catalog"),
                qualified(schema, "tf_table_generations"),
            ),
            &[&proposal_id],
        )
        .await?;

    let mut steps: Vec<(Uuid, String, String, bool)> = Vec::new();
    for r in tx
        .query(
            &format!(
                "SELECT e.table_id,plan->'input'->>'expectedRevision' AS old_revision,e.revision,e.phase='completed' AS completed \
                 FROM {} own \
                 JOIN {} earlier ON earlier.conversation_id=own.conversation_id \
                   AND earlier.membership_id=own.membership_id AND earlier.id<>own.id \
                 JOIN {} e ON e.proposal_id=earlier.id AND e.revision IS NOT NULL \
                 CROSS JOIN jsonb_array_elements(earlier.manifest->'plans') AS plan \
                 WHERE own.id=$1 AND plan->'input'->>'kind'='schema' AND plan->'input'->>'tableId'=e.table_id::text \
                   AND plan->'input'->>'expectedRevision' IS NOT NULL",
                qualified(schema, "tf_table_proposals"),
                qualified(schema, "tf_table_proposals"),
                qualified(schema, "tf_table_executions"),
            ),
            &[&proposal_id],
        )
        .await?
    {
        steps.push((
            r.try_get("table_id")?,
            r.try_get("old_revision")?,
            r.try_get("revision")?,
            r.try_get("completed")?,
        ));
    }

    let mut transitions: Vec<(String, Uuid, String, String)> = Vec::with_capacity(rows.len());
    for r in rows {
        transitions.push((
            r.try_get("kind")?,
            r.try_get("table_id")?,
            r.try_get("old_revision")?,
            r.try_get("revision")?,
        ));
    }

    let mut out = Vec::with_capacity(sources.len());
    for src in sources {
        let kind = src.get("kind").and_then(Value::as_str);
        if matches!(kind, Some("table-rows" | "table-schema"))
            && let Some(kind_str) = kind
            && let Some(table_id_str) = src.get("tableId").and_then(Value::as_str)
            && let Ok(table_id) = Uuid::parse_str(table_id_str)
            && let Some(pinned) = src.get("revision").and_then(Value::as_str)
        {
            let revision = steps.iter().fold(pinned, |current, _| {
                steps
                    .iter()
                    .find(|(tid, old, _, completed)| {
                        *tid == table_id
                            && old == current
                            && (*completed || kind_str == "table-schema")
                    })
                    .map_or(current, |(_, _, next, _)| next.as_str())
            });
            let matching_plan = manifest_plans.iter().any(|p| {
                p.get("input").is_some_and(|i| {
                    i.get("kind").and_then(Value::as_str) == Some("schema")
                        && i.get("tableId").and_then(Value::as_str) == Some(table_id_str)
                        && i.get("expectedRevision").and_then(Value::as_str) == Some(revision)
                })
            });
            let next_rev = if matching_plan {
                transitions
                    .iter()
                    .find(|(k, tid, old, _)| k == kind_str && *tid == table_id && old == revision)
                    .map(|(_, _, _, next)| next.clone())
            } else {
                None
            }
            .or_else(|| (revision != pinned).then(|| revision.to_owned()));
            if let Some(next) = next_rev
                && let Some(mut obj) = src.as_object().cloned()
            {
                obj.insert("revision".to_owned(), Value::String(next));
                out.push(Value::Object(obj));
                continue;
            }
        }
        out.push(src.clone());
    }
    Ok(out)
}
