use uuid::Uuid;

use crate::error::WorkspaceStorageError;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceNames {
    pub workspace_id: String,
    pub uuid: Uuid,
    pub schema: String,
    pub runtime: String,
    pub migration: String,
    pub confirmation: String,
    pub custom_owner: String,
}

pub fn workspace_names(id: &str) -> Result<WorkspaceNames, WorkspaceStorageError> {
    let uuid = Uuid::parse_str(id)
        .map_err(|_| WorkspaceStorageError::Validation(format!("Invalid workspace id: {id}")))?;
    Ok(workspace_names_from_uuid(uuid))
}

pub fn workspace_names_from_uuid(uuid: Uuid) -> WorkspaceNames {
    let workspace_id = uuid.hyphenated().to_string().to_lowercase();
    let schema = format!("ws_{}", uuid.simple());
    WorkspaceNames {
        workspace_id,
        uuid,
        runtime: format!("{schema}_runtime"),
        migration: format!("{schema}_migration"),
        confirmation: format!("{schema}_confirmation"),
        custom_owner: format!("{schema}_owner"),
        schema,
    }
}

pub fn escape_identifier(ident: &str) -> String {
    let mut out = String::with_capacity(ident.len() + 2);
    out.push('"');
    for ch in ident.chars() {
        if ch == '"' {
            out.push('"');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

pub fn escape_literal(value: &str) -> String {
    let has_backslash = value.contains('\\');
    let mut out = String::with_capacity(value.len() + 4);
    if has_backslash {
        out.push('E');
    }
    out.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            out.push('\'');
            out.push('\'');
        } else if ch == '\\' {
            out.push('\\');
            out.push('\\');
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

pub fn qualified(schema: &str, relation: &str) -> String {
    format!(
        "{}.{}",
        escape_identifier(schema),
        escape_identifier(relation)
    )
}

pub fn validate_table_name(value: &str) -> Result<&str, WorkspaceStorageError> {
    if value.is_empty() || value.len() > 48 {
        return Err(WorkspaceStorageError::Validation(
            "Invalid table name length".to_owned(),
        ));
    }
    let bytes = value.as_bytes();
    if !bytes[0].is_ascii_lowercase() {
        return Err(WorkspaceStorageError::Validation(
            "Table name must start with a lowercase letter".to_owned(),
        ));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
    {
        return Err(WorkspaceStorageError::Validation(
            "Table name contains invalid characters".to_owned(),
        ));
    }
    if value.starts_with("tf_") || value.starts_with("pg_") {
        return Err(WorkspaceStorageError::Validation(
            "Reserved table prefix".to_owned(),
        ));
    }
    Ok(value)
}

pub mod common_tables {
    pub const MIGRATIONS: &str = "tf_common_migrations";
    pub const PROVISIONING: &str = "tf_provisioning";
    pub const MEMBERSHIPS: &str = "tf_memberships";
    pub const KEEP_KNOWLEDGE: &str = "tf_keep_knowledge";
    pub const CONVERSATION_KEEP: &str = "tf_conversation_keep";
    pub const MEMORY_LEARNING: &str = "tf_memory_learning";
    pub const BUD_STATE: &str = "tf_bud_state";
    pub const BUD_NUDGES: &str = "tf_bud_nudges";
    pub const BUD_PREFERENCES: &str = "tf_bud_preferences";
    pub const AUTHORIZATION_LOCK: &str = "tf_authorization_lock";
    pub const TEAMS: &str = "tf_teams";
    pub const MEMBER_TEAMS: &str = "tf_member_teams";
    pub const GRANTS: &str = "tf_grants";
    pub const GITHUB_EVENT_SOURCES: &str = "tf_github_event_sources";
    pub const GITHUB_EVENT_SOURCE_GRANTS: &str = "tf_github_event_source_grants";
    pub const WORKFLOW_AUTOMATION_DRAFTS: &str = "tf_workflow_automation_drafts";
    pub const WORKFLOW_AUTOMATION_DECISIONS: &str = "tf_workflow_automation_decisions";
    pub const WORKFLOW_AUTOMATION_GRANTS: &str = "tf_workflow_automation_grants";
    pub const WORKFLOW_AUTOMATION_EVENTS: &str = "tf_workflow_automation_events";
    pub const WORKFLOW_AUTOMATION_RESERVATIONS: &str = "tf_workflow_automation_reservations";
    pub const SOUL_HEAD: &str = "tf_soul_head";
    pub const AUTHORING_COMMANDS: &str = "tf_authoring_commands";
    pub const SOUL_REVISIONS: &str = "tf_soul_revisions";
    pub const TABLE_CATALOG: &str = "tf_table_catalog";
    pub const TABLE_CREATION_ACCESS_RECEIPTS: &str = "tf_table_creation_access_receipts";
    pub const SYSTEM_TABLES: &str = "tf_system_tables";
    pub const WORKSPACE_MEMBER_ACCOUNTS: &str = "tf_workspace_member_accounts";
    pub const WORKSPACE_MEMBER_IMAGES: &str = "tf_workspace_member_images";
    pub const MEMBER_EXTERNAL_HANDLES: &str = "tf_member_external_handles";
    pub const MEMBER_EXTERNAL_HANDLE_OBSERVATIONS: &str = "tf_member_external_handle_observations";
    pub const MEMBER_VERIFIED_LINKS: &str = "tf_member_verified_links";
    pub const MIGRATION_JOBS: &str = "tf_migration_jobs";
    pub const CONFIRMATIONS: &str = "tf_confirmations";
    pub const MIGRATION_LEDGER: &str = "tf_migration_ledger";
    pub const OUTBOX: &str = "tf_outbox";
    pub const AUDIT_EVENTS: &str = "tf_audit_events";
    pub const RECOMMENDATION_SNAPSHOTS: &str = "tf_recommendation_snapshots";
    pub const RECOMMENDATION_REFRESH: &str = "tf_recommendation_refresh";
    pub const RECOMMENDATION_EVENTS: &str = "tf_recommendation_events";
    pub const RECOMMENDATION_EXPIRIES: &str = "tf_recommendation_expiries";
    pub const RECOMMENDATION_RESULTS: &str = "tf_recommendation_results";
    pub const RECOMMENDATION_DEPENDENCIES: &str = "tf_recommendation_dependencies";

    pub const ALL: &[&str] = &[
        MIGRATIONS,
        PROVISIONING,
        MEMBERSHIPS,
        KEEP_KNOWLEDGE,
        CONVERSATION_KEEP,
        MEMORY_LEARNING,
        BUD_STATE,
        BUD_NUDGES,
        BUD_PREFERENCES,
        AUTHORIZATION_LOCK,
        TEAMS,
        MEMBER_TEAMS,
        GRANTS,
        GITHUB_EVENT_SOURCES,
        GITHUB_EVENT_SOURCE_GRANTS,
        WORKFLOW_AUTOMATION_DRAFTS,
        WORKFLOW_AUTOMATION_DECISIONS,
        WORKFLOW_AUTOMATION_GRANTS,
        WORKFLOW_AUTOMATION_EVENTS,
        WORKFLOW_AUTOMATION_RESERVATIONS,
        SOUL_HEAD,
        AUTHORING_COMMANDS,
        SOUL_REVISIONS,
        TABLE_CATALOG,
        TABLE_CREATION_ACCESS_RECEIPTS,
        SYSTEM_TABLES,
        WORKSPACE_MEMBER_ACCOUNTS,
        WORKSPACE_MEMBER_IMAGES,
        MEMBER_EXTERNAL_HANDLES,
        MEMBER_EXTERNAL_HANDLE_OBSERVATIONS,
        MEMBER_VERIFIED_LINKS,
        MIGRATION_JOBS,
        CONFIRMATIONS,
        MIGRATION_LEDGER,
        OUTBOX,
        AUDIT_EVENTS,
        RECOMMENDATION_SNAPSHOTS,
        RECOMMENDATION_REFRESH,
        RECOMMENDATION_EVENTS,
        RECOMMENDATION_EXPIRIES,
        RECOMMENDATION_RESULTS,
        RECOMMENDATION_DEPENDENCIES,
    ];
}
