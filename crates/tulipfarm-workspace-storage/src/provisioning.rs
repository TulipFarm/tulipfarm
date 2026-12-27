use std::time::{Duration, Instant};

use regex::Regex;
use tokio_postgres::Transaction;
use uuid::Uuid;

use crate::error::WorkspaceStorageError;
use crate::hooks::ProvisionHooks;
use crate::migrations::{
    Migration, apply_common_migrations, lock_rollout_target, lock_workspace_migration,
};
use crate::names::{
    WorkspaceNames, common_tables, escape_identifier, escape_literal, qualified, workspace_names,
};

const PGVECTOR_SIGNATURES: &[&str] = &[
    "extensions.vector_in(cstring,oid,integer)",
    "extensions.vector_out(extensions.vector)",
    "extensions.vector_typmod_in(cstring[])",
    "extensions.vector(extensions.vector,integer,boolean)",
    "extensions.cosine_distance(extensions.vector,extensions.vector)",
];

#[derive(Clone, Debug)]
pub struct ProvisionPasswords {
    pub runtime: String,
    pub migration: String,
    pub confirmation: String,
}

#[derive(Clone, Debug)]
pub struct WorkspaceSeed {
    pub workspace_id: String,
    pub created_by: String,
    pub created_at: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MaintenanceCapability {
    Migration,
    Confirmation,
}

impl MaintenanceCapability {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Migration => "migration",
            Self::Confirmation => "confirmation",
        }
    }
}

pub fn online_capture_body(
    schema: &str,
    source: &str,
    dirty: &str,
) -> Result<String, WorkspaceStorageError> {
    Ok(format!(
        "\nBEGIN\n  IF TG_TABLE_SCHEMA <> {} OR TG_TABLE_NAME <> {} THEN\n    RAISE EXCEPTION 'inactive-table-generation';\n  END IF;\n  IF TG_OP = 'UPDATE' AND OLD.id <> NEW.id THEN\n    RAISE EXCEPTION 'record-identity-immutable';\n  END IF;\n  INSERT INTO {} (id, version)\n    VALUES (CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END, 1)\n    ON CONFLICT (id) DO UPDATE SET version = {}.version + 1;\n  RETURN NULL;\nEND\n",
        escape_literal(schema),
        escape_literal(source),
        qualified(schema, dirty),
        qualified(schema, dirty),
    ))
}

async fn audited_online_capture_functions(
    tx: &Transaction<'_>,
    schema: &str,
    owner: &str,
) -> Result<Vec<u32>, WorkspaceStorageError> {
    let rows = tx
        .query(
            "SELECT p.oid, p.proname, p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace \
             JOIN pg_language l ON l.oid=p.prolang \
             WHERE n.nspname=$1 AND p.proowner=$2::text::regrole AND p.proname ~ '^on_f_[a-f0-9]{32}$' \
               AND p.prosecdef AND p.prorettype='pg_catalog.trigger'::regtype AND p.pronargs=0 \
               AND p.proconfig=ARRAY['search_path=pg_catalog'] AND l.lanname='plpgsql' \
               AND p.provolatile='v' AND NOT p.proleakproof AND NOT p.proisstrict AND NOT p.proretset",
            &[&schema, &owner],
        )
        .await?;
    let source_re = Regex::new(r"TG_TABLE_NAME <> '(r_[a-f0-9]{32})'")
        .map_err(|e| WorkspaceStorageError::Config(e.to_string()))?;
    let mut oids = Vec::new();
    for row in rows {
        let oid: u32 = row.try_get("oid")?;
        let proname: String = row.try_get("proname")?;
        let prosrc: String = row.try_get("prosrc")?;
        if let Some(caps) = source_re.captures(&prosrc)
            && let Some(source) = caps.get(1)
        {
            let dirty = proname.replacen("on_f_", "on_d_", 1);
            if prosrc == online_capture_body(schema, source.as_str(), &dirty)? {
                oids.push(oid);
            }
        }
    }
    Ok(oids)
}

async fn audited_pgvector_functions(
    tx: &Transaction<'_>,
) -> Result<Vec<u32>, WorkspaceStorageError> {
    let installed = tx
        .query_opt(
            "SELECT 1 FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace \
             WHERE e.extname='vector' AND n.nspname='extensions' AND pg_catalog.string_to_array(e.extversion,'.')::int[] >= ARRAY[0,8,0]",
            &[],
        )
        .await?;
    if installed.is_none() {
        return Ok(Vec::new());
    }
    let sigs: Vec<String> = PGVECTOR_SIGNATURES
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    let rows = tx
        .query(
            "SELECT p.oid FROM pg_catalog.pg_proc p \
             JOIN pg_catalog.pg_depend d ON d.classid='pg_catalog.pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e' \
             JOIN pg_catalog.pg_extension e ON d.refclassid='pg_catalog.pg_extension'::regclass AND d.refobjid=e.oid \
             JOIN pg_catalog.pg_language l ON l.oid=p.prolang \
             WHERE e.extname='vector' AND p.pronamespace=e.extnamespace AND NOT p.prosecdef \
               AND l.lanname='c' AND p.probin='$libdir/vector' \
               AND p.prosrc=p.proname AND p.provolatile='i' AND p.proisstrict AND p.proparallel='s' \
               AND p.oid=ANY(SELECT pg_catalog.to_regprocedure(signature)::oid FROM unnest($1::text[]) signature)",
            &[&sigs],
        )
        .await?;
    if rows.len() != PGVECTOR_SIGNATURES.len() {
        return Err(WorkspaceStorageError::Isolation(
            "Unexpected pgvector function definitions".to_owned(),
        ));
    }
    let mut oids = Vec::with_capacity(rows.len());
    for row in rows {
        oids.push(row.try_get("oid")?);
    }
    Ok(oids)
}

async fn pgvector_extension_functions(
    tx: &Transaction<'_>,
) -> Result<Vec<u32>, WorkspaceStorageError> {
    if audited_pgvector_functions(tx).await?.is_empty() {
        return Ok(Vec::new());
    }
    let rows = tx
        .query(
            "SELECT p.oid FROM pg_catalog.pg_proc p \
             JOIN pg_catalog.pg_depend d ON d.classid='pg_catalog.pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e' \
             JOIN pg_catalog.pg_extension e ON d.refclassid='pg_catalog.pg_extension'::regclass AND d.refobjid=e.oid \
             WHERE e.extname='vector' AND p.pronamespace=e.extnamespace AND NOT p.prosecdef",
            &[],
        )
        .await?;
    let mut oids = Vec::with_capacity(rows.len());
    for row in rows {
        oids.push(row.try_get("oid")?);
    }
    Ok(oids)
}

pub async fn grant_workspace_settings_authority(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<(), WorkspaceStorageError> {
    let names = workspace_names(workspace_id)?;
    let owner: String = tx
        .query_one(
            "SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE oid = to_regprocedure('app.workspace_settings(uuid,uuid,uuid,jsonb)')",
            &[],
        )
        .await?
        .try_get("owner")?;
    let role = escape_identifier(&owner);
    tx.execute(
        &format!(
            "GRANT USAGE ON SCHEMA {} TO {role}",
            escape_identifier(&names.schema)
        ),
        &[],
    )
    .await?;
    tx.execute(
        &format!(
            "GRANT SELECT ON {}, {} TO {role}",
            qualified(&names.schema, common_tables::MEMBERSHIPS),
            qualified(&names.schema, common_tables::AUTHORIZATION_LOCK),
        ),
        &[],
    )
    .await?;
    tx.execute(
        &format!(
            "GRANT TRIGGER ON {} TO {role}",
            qualified(&names.schema, common_tables::MEMBERSHIPS)
        ),
        &[],
    )
    .await?;
    tx.execute(
        &format!(
            "GRANT UPDATE(lock_version) ON {} TO {role}",
            qualified(&names.schema, common_tables::AUTHORIZATION_LOCK),
        ),
        &[],
    )
    .await?;

    if let Some(receipt_row) = tx
        .query_opt(
            "SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE oid = to_regprocedure('app.model_availability_receipt()')",
            &[],
        )
        .await?
    {
        let avail_rel = qualified(&names.schema, "tf_model_availability");
        let has_avail = tx
            .query_one("SELECT to_regclass($1)::text AS relation", &[&avail_rel])
            .await?
            .try_get::<_, Option<String>>("relation")?
            .is_some();
        if has_avail {
            let receipt_owner: String = receipt_row.try_get("owner")?;
            let receipt_role = escape_identifier(&receipt_owner);
            tx.execute(
                &format!(
                    "GRANT USAGE ON SCHEMA {} TO {receipt_role}",
                    escape_identifier(&names.schema)
                ),
                &[],
            )
            .await?;
            tx.execute(
                &format!(
                    "GRANT SELECT ON {}, {}, {avail_rel} TO {receipt_role}",
                    qualified(&names.schema, common_tables::MEMBERSHIPS),
                    qualified(&names.schema, common_tables::AUTHORIZATION_LOCK),
                ),
                &[],
            )
            .await?;
            tx.execute(
                &format!(
                    "GRANT UPDATE(lock_version) ON {} TO {receipt_role}",
                    qualified(&names.schema, common_tables::AUTHORIZATION_LOCK),
                ),
                &[],
            )
            .await?;
        }
    }

    if let Some(profile_row) = tx
        .query_opt(
            "SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE oid=to_regprocedure('app.workspace_member_profiles(uuid,uuid[])')",
            &[],
        )
        .await?
    {
        let accounts_rel = qualified(&names.schema, common_tables::WORKSPACE_MEMBER_ACCOUNTS);
        let has_accounts = tx
            .query_one("SELECT to_regclass($1)::text AS relation", &[&accounts_rel])
            .await?
            .try_get::<_, Option<String>>("relation")?
            .is_some();
        if has_accounts {
            let profile_owner: String = profile_row.try_get("owner")?;
            let profile_role = escape_identifier(&profile_owner);
            tx.execute(
                &format!(
                    "GRANT USAGE ON SCHEMA {} TO {profile_role}",
                    escape_identifier(&names.schema)
                ),
                &[],
            )
            .await?;
            tx.execute(
                &format!(
                    "GRANT SELECT ON {}, {accounts_rel}, {} TO {profile_role}",
                    qualified(&names.schema, common_tables::MEMBERSHIPS),
                    qualified(&names.schema, common_tables::AUTHORIZATION_LOCK),
                ),
                &[],
            )
            .await?;
            tx.execute(
                &format!(
                    "GRANT UPDATE(lock_version) ON {} TO {profile_role}",
                    qualified(&names.schema, common_tables::AUTHORIZATION_LOCK),
                ),
                &[],
            )
            .await?;
        }
    }
    Ok(())
}

pub async fn verify_workspace_isolation(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<(), WorkspaceStorageError> {
    let names = workspace_names(workspace_id)?;
    let online_capture =
        audited_online_capture_functions(tx, &names.schema, &names.custom_owner).await?;
    let pgvector_fns = audited_pgvector_functions(tx).await?;
    let pgvector_ext = pgvector_extension_functions(tx).await?;
    let common_list: Vec<String> = common_tables::ALL.iter().map(|s| (*s).to_owned()).collect();
    let ownership = tx
        .query_opt(
            "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) AND c.relowner <> n.nspowner LIMIT 1",
            &[&names.schema, &common_list],
        )
        .await?;
    if ownership.is_some() {
        return Err(WorkspaceStorageError::Isolation(
            "Common object owner differs from the workspace schema owner".to_owned(),
        ));
    }

    for role in [
        &names.runtime,
        &names.migration,
        &names.confirmation,
        &names.custom_owner,
    ] {
        let violation = tx
            .query_opt(
                "SELECT 'relation' AS kind, n.nspname || '.' || c.relname AS object FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', $2) AND n.nspname NOT LIKE 'pg_toast%' \
                   AND ((c.relkind IN ('r', 'p', 'v', 'm', 'f') AND (has_table_privilege($1, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') \
                     OR (c.oid IN (SELECT attrelid FROM pg_attribute WHERE attacl IS NOT NULL) AND has_any_column_privilege($1, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')))) \
                     OR (c.relkind = 'S' AND has_sequence_privilege($1, c.oid, 'USAGE,SELECT,UPDATE'))) \
                 UNION ALL \
                 SELECT 'schema', n.nspname FROM pg_namespace n WHERE n.nspname <> $2 AND has_schema_privilege($1, n.oid, 'CREATE') \
                 UNION ALL \
                 SELECT 'function', n.nspname || '.' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
                 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND (p.prosecdef OR n.nspname <> $2) \
                   AND has_schema_privilege($1, n.oid, 'USAGE') AND has_function_privilege($1, p.oid, 'EXECUTE') \
                   AND NOT ($1=$3 AND p.oid=ANY($6::oid[]) AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION')) \
                   AND NOT (p.oid=ANY($7::oid[]) AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION')) \
                   AND NOT ($1 = $4 AND n.nspname = $2 AND p.proname = 'tf_row_token_changed' \
                     AND p.proowner = n.nspowner AND p.prorettype = 'pg_catalog.trigger'::regtype AND p.pronargs = 0) \
                   AND NOT ($1 = $4 AND n.nspname = $2 AND p.oid = ANY($5::oid[])) \
                   AND NOT (n.nspname = $2 AND p.proowner = n.nspowner \
                     AND p.prorettype = 'pg_catalog.bool'::regtype AND NOT p.proretset \
                     AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND ((p.proname = 'tf_table_proposal_capture_current' AND pg_get_function_identity_arguments(p.oid) = 'proposal uuid, resource uuid') \
                       OR (p.proname = 'tf_table_source_allowed' AND pg_get_function_identity_arguments(p.oid) = 'member_id uuid, actor_user text, source jsonb') \
                       OR (p.proname = 'tf_table_workflow_active' AND pg_get_function_identity_arguments(p.oid) = 'table_id uuid') \
                       OR (p.proname = 'tf_table_file_allowed' AND pg_get_function_identity_arguments(p.oid) = 'member_id uuid, actor_user text, file_id uuid') \
                       OR (p.proname = 'tf_table_attachment_allowed' AND pg_get_function_identity_arguments(p.oid) = 'member_id uuid, actor_user text, chat_id uuid, attachment_id uuid, content_digest text') \
                       OR (p.proname = 'tf_table_import_result_allowed' AND pg_get_function_identity_arguments(p.oid) = 'member_id uuid, actor_user text, chat_id uuid, result_id uuid'))) \
                   AND NOT (n.nspname = $2 AND p.proowner = n.nspowner AND p.proname = 'tf_table_knowledge_sources' \
                     AND p.prorettype = 'pg_catalog.jsonb'::regtype AND NOT p.proretset \
                     AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND pg_get_function_identity_arguments(p.oid) = 'member_id uuid, actor_user text, source jsonb') \
                   AND NOT (n.nspname = $2 AND p.proowner = n.nspowner AND p.proname = 'tf_table_workflow_source' \
                     AND p.prorettype = 'pg_catalog.jsonb'::regtype AND NOT p.proretset \
                     AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND pg_get_function_identity_arguments(p.oid) = 'member_id uuid, actor_user text, source jsonb') \
                   AND NOT ($1 = $4 AND n.nspname = $2 AND p.proowner = n.nspowner \
                     AND p.proname = 'tf_table_creation_access' AND p.prorettype = 'pg_catalog.void'::regtype \
                     AND NOT p.proretset AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND pg_get_function_identity_arguments(p.oid) = 'execution_id uuid' \
                     AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION')) \
                   AND NOT ($1 = $3 AND n.nspname = $2 AND p.proowner = n.nspowner \
                     AND p.proname = 'tf_clear_memory_forget' AND p.prorettype = 'pg_catalog.void'::regtype \
                     AND NOT p.proretset AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND pg_get_function_identity_arguments(p.oid) = 'target uuid' \
                     AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION')) \
                   AND NOT ($1 = $3 AND n.nspname = $2 AND p.proowner = n.nspowner \
                     AND p.proname = 'tf_knowledge_prune_revisions' AND p.prorettype = 'pg_catalog.int4'::regtype \
                     AND NOT p.proretset AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND pg_get_function_identity_arguments(p.oid) = 'target uuid' \
                     AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION')) \
                   AND NOT ($1 = $3 AND n.nspname = $2 AND p.proowner = n.nspowner \
                     AND p.proname = 'tf_knowledge_purge_expired' AND p.prorettype = 'pg_catalog.int4'::regtype \
                     AND NOT p.proretset AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND pg_get_function_identity_arguments(p.oid) = 'batch integer, keep_live boolean' \
                     AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION')) \
                   AND NOT ($1 = $3 AND n.nspname = $2 AND p.proowner = n.nspowner \
                     AND p.proname = 'tf_erase_conversation_files' AND p.prorettype = 'pg_catalog.jsonb'::regtype \
                     AND NOT p.proretset AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND pg_get_function_identity_arguments(p.oid) = 'target uuid, copied uuid[]' \
                     AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION')) \
                   AND NOT ($1 = $3 AND n.nspname = $2 AND p.proowner = n.nspowner \
                     AND p.proname = 'tf_erase_conversation' AND p.prorettype = 'pg_catalog.bool'::regtype \
                     AND NOT p.proretset AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND pg_get_function_identity_arguments(p.oid) = 'target uuid' \
                     AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION')) \
                   AND NOT ($1 = $3 AND n.nspname = $2 AND p.proowner = n.nspowner AND p.proname = 'tf_set_action_review' \
                     AND p.prorettype = 'pg_catalog.bool'::regtype AND NOT p.proretset \
                     AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND pg_get_function_identity_arguments(p.oid) = 'actor text, member uuid, expected integer, choice text, rule_text text, reviewed_actions text[], summary text' \
                     AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION')) \
                   AND NOT ($1 = $3 AND n.nspname = $2 AND p.proowner = n.nspowner AND p.proname = 'tf_set_machine_sizes' \
                     AND p.prorettype = 'pg_catalog.bool'::regtype AND NOT p.proretset \
                     AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND pg_get_function_identity_arguments(p.oid) IN ('actor text, member uuid, expected integer, next_coding_memory_mib integer, next_browser_memory_mib integer, next_execution_memory_mib integer, next_coding_cpu_millis integer, next_browser_cpu_millis integer, next_execution_cpu_millis integer', 'actor text, member uuid, expected integer, next_coding_memory_mib integer, next_browser_memory_mib integer, next_execution_memory_mib integer, next_coding_cpu_millis integer, next_browser_cpu_millis integer, next_execution_cpu_millis integer, next_sandbox_limit integer') \
                     AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION')) \
                   AND NOT ($1 = $3 AND n.nspname = $2 AND p.proowner = n.nspowner AND p.proname = 'tf_set_audit_policy' \
                     AND p.prorettype = 'pg_catalog.bool'::regtype AND NOT p.proretset \
                     AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION') \
                     AND pg_get_function_identity_arguments(p.oid) = 'actor text, member uuid, target uuid, assign boolean, days integer') \
                   AND NOT ($1 = $3 AND n.nspname = $2 AND p.proowner = n.nspowner AND p.proname = 'tf_set_execution_budgets' \
                     AND p.prorettype = 'pg_catalog.bool'::regtype AND NOT p.proretset \
                     AND p.proconfig = ARRAY['search_path=pg_catalog'] \
                     AND pg_get_function_identity_arguments(p.oid) = 'actor text, member uuid, expected integer, next_task_tool_calls integer, next_task_active_milliseconds integer, next_task_credits integer, next_plan_slice_tool_calls integer' \
                     AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION')) \
                   AND NOT ($1 = $3 AND n.nspname = 'app' AND p.proname = 'invitation_delivery' \
                     AND pg_get_function_identity_arguments(p.oid) = 'workspace uuid, invitation uuid, action text, envelope jsonb, expiry timestamp with time zone' \
                     AND p.proowner = (SELECT nspowner FROM pg_namespace WHERE nspname = 'app')) \
                   AND NOT (n.nspname = 'app' AND p.proowner = (SELECT nspowner FROM pg_namespace WHERE nspname = 'app') \
                     AND ((p.proname = 'workspace_access' AND pg_get_function_identity_arguments(p.oid) = 'workspace uuid, exclusive_access boolean') \
                       OR ($1 = $3 AND p.proname = 'workspace_settings' AND pg_get_function_identity_arguments(p.oid) = 'workspace uuid, actor uuid, membership uuid, command jsonb'))) \
                 LIMIT 1",
                &[
                    role,
                    &names.schema,
                    &names.runtime,
                    &names.custom_owner,
                    &online_capture,
                    &pgvector_fns,
                    &pgvector_ext,
                ],
            )
            .await?;
        if let Some(row) = violation {
            let kind: String = row.try_get("kind")?;
            let object: String = row.try_get("object")?;
            return Err(WorkspaceStorageError::Isolation(format!(
                "Workspace principal has ambient privileges outside its capability boundary: {role} {kind} {object}"
            )));
        }
    }

    let confirmations = qualified(&names.schema, common_tables::CONFIRMATIONS);
    for role in [&names.runtime, &names.migration, &names.custom_owner] {
        let allowed: bool = tx
            .query_one(
                "SELECT has_any_column_privilege($1, $2, 'INSERT') AS allowed",
                &[role, &confirmations],
            )
            .await?
            .try_get("allowed")?;
        if allowed {
            return Err(WorkspaceStorageError::Isolation(
                "Workspace principal can forge confirmation receipts".to_owned(),
            ));
        }
    }

    let protected: &[(&str, &[&str])] = &[
        (
            common_tables::TABLE_CATALOG,
            &["applied_revision", "applied_definition", "maintenance"],
        ),
        (
            common_tables::MIGRATION_JOBS,
            &[
                "status",
                "plan",
                "plan_digest",
                "planner_version",
                "common_version",
                "error_code",
            ],
        ),
        (common_tables::CONFIRMATIONS, &["consumed_at"]),
    ];
    let ledger = qualified(&names.schema, common_tables::MIGRATION_LEDGER);
    for role in [&names.runtime, &names.confirmation] {
        for (table, cols) in protected {
            let col_vec: Vec<String> = cols.iter().map(|c| (*c).to_owned()).collect();
            let qual = qualified(&names.schema, table);
            let writes = tx
                .query_opt(
                    "SELECT 1 FROM unnest($3::text[]) AS column_name WHERE has_column_privilege($1, $2, column_name, 'INSERT,UPDATE') LIMIT 1",
                    &[role, &qual, &col_vec],
                )
                .await?;
            if writes.is_some() {
                return Err(WorkspaceStorageError::Isolation(
                    "Workspace principal can forge protected migration state".to_owned(),
                ));
            }
        }
        let applied_writes: bool = tx
            .query_one(
                "SELECT has_any_column_privilege($1, $2, 'INSERT,UPDATE') OR has_table_privilege($1, $2, 'DELETE,TRUNCATE') AS allowed",
                &[role, &ledger],
            )
            .await?
            .try_get("allowed")?;
        if applied_writes {
            return Err(WorkspaceStorageError::Isolation(
                "Workspace principal can forge applied receipts".to_owned(),
            ));
        }
    }
    Ok(())
}

pub async fn provision_workspace(
    connection_string: &str,
    workspace_id: &str,
    passwords: &ProvisionPasswords,
    initial_admin_user_id: &str,
    initial_admin_membership_id: Uuid,
    migrations: &[Migration],
    hooks: &dyn ProvisionHooks,
) -> Result<WorkspaceNames, WorkspaceStorageError> {
    if passwords.runtime.len() < 24
        || passwords.migration.len() < 24
        || passwords.confirmation.len() < 24
    {
        return Err(WorkspaceStorageError::Validation(
            "Workspace passwords must be at least 24 characters".to_owned(),
        ));
    }
    if initial_admin_user_id.is_empty() {
        return Err(WorkspaceStorageError::Validation(
            "Initial admin user id is required".to_owned(),
        ));
    }
    let total_start = Instant::now();
    let names = workspace_names(workspace_id)?;
    let mut client = tulipfarm_db::connect_direct(
        connection_string,
        Some("pg_catalog"),
        Duration::from_secs(10),
        Some(60_000),
    )
    .await?;
    let tx = client.transaction().await?;
    tx.execute(
        "SELECT set_config('search_path', 'pg_catalog', true), \
                set_config('lock_timeout', '5000', true), \
                set_config('statement_timeout', '60000', true), \
                set_config('idle_in_transaction_session_timeout', '30000', true)",
        &[],
    )
    .await?;

    lock_rollout_target(&tx, migrations, false).await?;
    lock_workspace_migration(&tx, &names.workspace_id).await?;

    let id_row = tx
        .query_one(
            "SELECT current_user::text AS current_user, current_database()::text AS database",
            &[],
        )
        .await?;
    let current_user: String = id_row.try_get("current_user")?;
    let db_name: String = id_row.try_get("database")?;
    let owner = escape_identifier(&current_user);
    let database = escape_identifier(&db_name);
    let schema = escape_identifier(&names.schema);
    let marker = format!("tulipfarm.workspace.{}", names.workspace_id);

    let role_specs: [(&str, &str, Option<&str>); 4] = [
        ("runtime", &names.runtime, Some(&passwords.runtime)),
        ("migration", &names.migration, Some(&passwords.migration)),
        (
            "confirmation",
            &names.confirmation,
            Some(&passwords.confirmation),
        ),
        ("customOwner", &names.custom_owner, None),
    ];

    for (capability, role_name, password) in role_specs {
        let role = escape_identifier(role_name);
        let existing = tx
            .query(
                "SELECT rolname, shobj_description(oid, 'pg_authid') AS marker, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls \
                 FROM pg_roles WHERE rolname = $1",
                &[&role_name],
            )
            .await?;
        for row in &existing {
            let role_marker: Option<String> = row.try_get("marker")?;
            let rolsuper: bool = row.try_get("rolsuper")?;
            let rolcreatedb: bool = row.try_get("rolcreatedb")?;
            let rolcreaterole: bool = row.try_get("rolcreaterole")?;
            let rolreplication: bool = row.try_get("rolreplication")?;
            let rolbypassrls: bool = row.try_get("rolbypassrls")?;
            if role_marker.as_deref() != Some(marker.as_str())
                || rolsuper
                || rolcreatedb
                || rolcreaterole
                || rolreplication
                || rolbypassrls
            {
                return Err(WorkspaceStorageError::Isolation(
                    "Unexpected workspace role ownership or elevated attributes".to_owned(),
                ));
            }
        }
        if existing.is_empty() {
            tx.execute(
                &format!(
                    "CREATE ROLE {role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT"
                ),
                &[],
            )
            .await?;
            tx.execute(
                &format!("COMMENT ON ROLE {role} IS {}", escape_literal(&marker)),
                &[],
            )
            .await?;
        }
        let memberships = tx
            .query(
                "SELECT parent.rolname FROM pg_auth_members membership \
                 JOIN pg_roles child ON child.oid = membership.member \
                 JOIN pg_roles parent ON parent.oid = membership.roleid \
                 WHERE child.rolname = $1",
                &[&role_name],
            )
            .await?;
        for row in memberships {
            let parent: String = row.try_get("rolname")?;
            if capability != "migration" || parent != names.custom_owner {
                return Err(WorkspaceStorageError::Isolation(
                    "Unexpected workspace role membership".to_owned(),
                ));
            }
        }
        if let Some(pw) = password {
            tx.execute(
                &format!(
                    "ALTER ROLE {role} LOGIN NOINHERIT PASSWORD {}",
                    escape_literal(pw)
                ),
                &[],
            )
            .await?;
            tx.execute(
                &format!("ALTER ROLE {role} SET search_path TO pg_catalog"),
                &[],
            )
            .await?;
            tx.execute(
                &format!("GRANT CONNECT ON DATABASE {database} TO {role}"),
                &[],
            )
            .await?;
        } else {
            tx.execute(&format!("ALTER ROLE {role} NOLOGIN NOINHERIT"), &[])
                .await?;
        }
        tx.execute(
            &format!("REVOKE CREATE, TEMPORARY ON DATABASE {database} FROM {role}"),
            &[],
        )
        .await?;
    }

    tx.execute(
        &format!(
            "GRANT {} TO {owner} WITH INHERIT TRUE, SET TRUE",
            escape_identifier(&names.custom_owner)
        ),
        &[],
    )
    .await?;
    tx.execute(
        &format!(
            "GRANT {} TO {} WITH ADMIN FALSE, INHERIT FALSE, SET TRUE",
            escape_identifier(&names.custom_owner),
            escape_identifier(&names.migration)
        ),
        &[],
    )
    .await?;
    tx.execute(
        &format!("REVOKE CREATE, TEMPORARY ON DATABASE {database} FROM PUBLIC"),
        &[],
    )
    .await?;
    tx.execute("REVOKE CREATE ON SCHEMA public FROM PUBLIC", &[])
        .await?;

    if let Some(ns_row) = tx
        .query_opt(
            "SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = $1",
            &[&names.schema],
        )
        .await?
    {
        let ns_owner: String = ns_row.try_get("owner")?;
        if ns_owner != current_user {
            return Err(WorkspaceStorageError::Isolation(
                "Unexpected workspace schema owner".to_owned(),
            ));
        }
    }

    tx.execute(
        &format!("CREATE SCHEMA IF NOT EXISTS {schema} AUTHORIZATION {owner}"),
        &[],
    )
    .await?;
    tx.execute(&format!("REVOKE ALL ON SCHEMA {schema} FROM PUBLIC"), &[])
        .await?;
    for role_name in [
        &names.runtime,
        &names.migration,
        &names.confirmation,
        &names.custom_owner,
    ] {
        let r = escape_identifier(role_name);
        tx.execute(&format!("REVOKE ALL ON SCHEMA {schema} FROM {r}"), &[])
            .await?;
        tx.execute(&format!("GRANT USAGE ON SCHEMA {schema} TO {r}"), &[])
            .await?;
    }
    tx.execute(
        &format!(
            "GRANT CREATE ON SCHEMA {schema} TO {}",
            escape_identifier(&names.custom_owner)
        ),
        &[],
    )
    .await?;

    let all_roles = [
        names.runtime.as_str(),
        names.migration.as_str(),
        names.confirmation.as_str(),
        names.custom_owner.as_str(),
    ];
    for creator in [current_user.as_str(), names.custom_owner.as_str()] {
        let mut recipient_parts = vec!["PUBLIC".to_owned()];
        for r in all_roles {
            if r != creator {
                recipient_parts.push(escape_identifier(r));
            }
        }
        let recipients = recipient_parts.join(", ");
        let creator_ident = escape_identifier(creator);
        for objects in ["TABLES", "SEQUENCES", "FUNCTIONS", "TYPES"] {
            tx.execute(
                &format!("ALTER DEFAULT PRIVILEGES FOR ROLE {creator_ident} REVOKE ALL ON {objects} FROM {recipients}"),
                &[],
            )
            .await?;
            tx.execute(
                &format!("ALTER DEFAULT PRIVILEGES FOR ROLE {creator_ident} IN SCHEMA {schema} REVOKE ALL ON {objects} FROM {recipients}"),
                &[],
            )
            .await?;
        }
    }
    tx.execute(
        &format!(
            "ALTER DEFAULT PRIVILEGES FOR ROLE {} IN SCHEMA {schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO {}",
            escape_identifier(&names.custom_owner),
            escape_identifier(&names.runtime)
        ),
        &[],
    )
    .await?;
    tx.execute(
        &format!(
            "ALTER DEFAULT PRIVILEGES FOR ROLE {} IN SCHEMA {schema} GRANT USAGE, SELECT ON SEQUENCES TO {}",
            escape_identifier(&names.custom_owner),
            escape_identifier(&names.runtime)
        ),
        &[],
    )
    .await?;

    let creators = vec![current_user.clone(), names.custom_owner.clone()];
    let unexpected_defaults = tx
        .query_opt(
            "SELECT 1 FROM pg_default_acl d \
             JOIN pg_roles creator ON creator.oid = d.defaclrole \
             CROSS JOIN LATERAL aclexplode(d.defaclacl) acl \
             WHERE creator.rolname = ANY($1::text[]) AND (d.defaclnamespace = 0 OR d.defaclnamespace = $2::text::regnamespace) \
               AND acl.grantee <> d.defaclrole \
               AND NOT (creator.rolname = $3 AND d.defaclnamespace = $2::text::regnamespace \
                 AND acl.grantee = $4::text::regrole AND NOT acl.is_grantable \
                 AND ((d.defaclobjtype = 'r' AND acl.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) \
                   OR (d.defaclobjtype = 'S' AND acl.privilege_type IN ('USAGE', 'SELECT')))) LIMIT 1",
            &[&creators, &names.schema, &names.custom_owner, &names.runtime],
        )
        .await?;
    if unexpected_defaults.is_some() {
        return Err(WorkspaceStorageError::Isolation(
            "Unexpected creator default privileges require explicit reconciliation".to_owned(),
        ));
    }

    let roles_and_schema_ms = total_start.elapsed().as_millis();
    let migrations_start = Instant::now();
    let applied_migrations = apply_common_migrations(&tx, &names.workspace_id, migrations).await?;
    let common_migrations_ms = migrations_start.elapsed().as_millis();

    let app_grants_start = Instant::now();
    let has_workspace_access = tx
        .query_opt(
            "SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app' AND p.proname = 'workspace_access'",
            &[],
        )
        .await?
        .is_some();
    if has_workspace_access {
        for role in [&names.runtime, &names.migration, &names.confirmation] {
            let r = escape_identifier(role);
            tx.execute(&format!("GRANT USAGE ON SCHEMA app TO {r}"), &[])
                .await?;
            tx.execute(
                &format!("GRANT EXECUTE ON FUNCTION app.workspace_access(uuid, boolean) TO {r}"),
                &[],
            )
            .await?;
        }
        tx.execute(
            &format!(
                "GRANT EXECUTE ON FUNCTION app.workspace_settings(uuid, uuid, uuid, jsonb) TO {}",
                escape_identifier(&names.runtime)
            ),
            &[],
        )
        .await?;
        grant_workspace_settings_authority(&tx, &names.workspace_id).await?;
    }
    let app_grants_ms = app_grants_start.elapsed().as_millis();

    let hooks_start = Instant::now();
    hooks.on_provision_schema(&tx, &names.schema).await?;
    let hooks_ms = hooks_start.elapsed().as_millis();

    let isolation_start = Instant::now();
    verify_workspace_isolation(&tx, &names.workspace_id).await?;
    let verify_isolation_ms = isolation_start.elapsed().as_millis();

    let seed_start = Instant::now();
    let initialized = tx
        .query_opt(
            &format!(
                "INSERT INTO {} (id, workspace_id) VALUES (1, $1) ON CONFLICT (id) DO NOTHING RETURNING id",
                qualified(&names.schema, common_tables::PROVISIONING)
            ),
            &[&names.uuid],
        )
        .await?;
    if initialized.is_some() {
        tx.execute(
            &format!(
                "INSERT INTO {} (id, user_id, role) VALUES ($1, $2, 'admin')",
                qualified(&names.schema, common_tables::MEMBERSHIPS)
            ),
            &[&initial_admin_membership_id, &initial_admin_user_id],
        )
        .await?;
        tx.execute(
            &format!(
                "INSERT INTO {} (membership_id, team_id) SELECT $1, id FROM {} WHERE name = '_admin'",
                qualified(&names.schema, common_tables::MEMBER_TEAMS),
                qualified(&names.schema, common_tables::TEAMS)
            ),
            &[&initial_admin_membership_id],
        )
        .await?;
    }

    tx.commit().await?;
    let seed_and_commit_ms = seed_start.elapsed().as_millis();
    let total_ms = total_start.elapsed().as_millis();
    tracing::info!(
        event = "workspace_provision_phases",
        workspace_id = %names.workspace_id,
        roles_and_schema_ms,
        common_migrations_ms,
        applied_migrations,
        app_grants_ms,
        hooks_ms,
        verify_isolation_ms,
        seed_and_commit_ms,
        total_ms,
        "Provisioned isolated workspace"
    );
    Ok(names)
}

pub async fn fence_workspace_access(
    tx: &Transaction<'_>,
    workspace_id: Uuid,
    exclusive: bool,
) -> Result<(), WorkspaceStorageError> {
    let has_fn = tx
        .query_opt(
            "SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
             WHERE n.nspname = 'app' AND p.proname = 'workspace_access'",
            &[],
        )
        .await?
        .is_some();
    if !has_fn {
        return Ok(());
    }
    let allowed: bool = tx
        .query_one(
            "SELECT app.workspace_access($1, $2) AS allowed",
            &[&workspace_id, &exclusive],
        )
        .await?
        .try_get("allowed")?;
    if !allowed {
        return Err(WorkspaceStorageError::Lifecycle(
            "Workspace access fenced".to_owned(),
        ));
    }
    Ok(())
}

pub async fn with_maintenance_transaction<F, T>(
    connection_string: &str,
    workspace_id: &str,
    capability: MaintenanceCapability,
    operation: F,
) -> Result<T, WorkspaceStorageError>
where
    F: for<'tx> FnOnce(
        &'tx Transaction<'tx>,
        &'tx WorkspaceNames,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<T, WorkspaceStorageError>> + Send + 'tx>,
    >,
{
    let names = workspace_names(workspace_id)?;
    let expected_user = match capability {
        MaintenanceCapability::Migration => &names.migration,
        MaintenanceCapability::Confirmation => &names.confirmation,
    };
    let parsed = url::Url::parse(connection_string)
        .map_err(|e| WorkspaceStorageError::Config(format!("invalid connection url: {e}")))?;
    let username = url::form_urlencoded::parse(parsed.username().as_bytes())
        .next()
        .map(|(k, _)| k.into_owned())
        .unwrap_or_default();
    if username != *expected_user {
        return Err(WorkspaceStorageError::Isolation(
            "Maintenance credential does not match the workspace capability".to_owned(),
        ));
    }
    let mut client = tulipfarm_db::connect_direct(
        connection_string,
        Some("pg_catalog"),
        Duration::from_secs(10),
        Some(60_000),
    )
    .await?;
    let tx = client.transaction().await?;
    tx.execute(
        "SELECT set_config('search_path', 'pg_catalog', true), \
                set_config('lock_timeout', '5000', true), \
                set_config('statement_timeout', '60000', true), \
                set_config('idle_in_transaction_session_timeout', '30000', true)",
        &[],
    )
    .await?;
    let id_row = tx
        .query_one(
            "SELECT session_user::text AS session_user, current_user::text AS current_user",
            &[],
        )
        .await?;
    let session_user: String = id_row.try_get("session_user")?;
    let current_user: String = id_row.try_get("current_user")?;
    if session_user != *expected_user || current_user != session_user {
        return Err(WorkspaceStorageError::Isolation(
            "Maintenance login identity mismatch".to_owned(),
        ));
    }
    fence_workspace_access(&tx, names.uuid, false).await?;
    if capability == MaintenanceCapability::Migration {
        lock_workspace_migration(&tx, &names.workspace_id).await?;
        tx.execute(
            &format!("SET LOCAL ROLE {}", escape_identifier(&names.custom_owner)),
            &[],
        )
        .await?;
    }
    let result = operation(&tx, &names).await?;
    tx.commit().await?;
    Ok(result)
}

pub async fn record_recommendation_change(
    tx: &Transaction<'_>,
    schema: &str,
    id: Uuid,
    kind: &str,
    source_id: &str,
    membership_ids: &[Uuid],
    invalidate: bool,
) -> Result<bool, WorkspaceStorageError> {
    let refresh_rel = qualified(schema, common_tables::RECOMMENDATION_REFRESH);
    let installed = tx
        .query_one("SELECT to_regclass($1)::text AS relation", &[&refresh_rel])
        .await?
        .try_get::<_, Option<String>>("relation")?
        .is_some();
    if !installed {
        return Ok(false);
    }
    let mut unique: Vec<Uuid> = membership_ids.to_vec();
    unique.sort();
    unique.dedup();
    let recorded: bool = tx
        .query_one(
            &format!(
                "SELECT {}($1,$2,$3,$4,$5) AS recorded",
                qualified(schema, "record_recommendation_change")
            ),
            &[&id, &kind, &source_id, &unique, &invalidate],
        )
        .await?
        .try_get("recorded")?;
    Ok(recorded)
}
