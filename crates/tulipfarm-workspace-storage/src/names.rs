use std::sync::OnceLock;

use regex::Regex;
use uuid::Uuid;

use crate::error::{Result, StorageError};

/// Supported common migration version range for this binary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommonCompatibility {
    pub minimum: i32,
    pub maximum: i32,
}

pub const COMMON_COMPATIBILITY: CommonCompatibility = CommonCompatibility {
    minimum: 1,
    maximum: 128,
};

pub fn common_compatibility() -> CommonCompatibility {
    COMMON_COMPATIBILITY
}

/// Deterministic Postgres schema and role names for a workspace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceNames {
    pub workspace_id: String,
    pub schema: String,
    pub runtime: String,
    pub migration: String,
    pub confirmation: String,
    pub custom_owner: String,
}

/// All common `tf_*` tables installed in every workspace schema.
pub const COMMON_TABLES: &[&str] = &[
    "tf_action_review",
    "tf_action_review_receipts",
    "tf_agent_grants",
    "tf_agent_memory_entries",
    "tf_agent_memory_files",
    "tf_agent_memory_revisions",
    "tf_agent_run_invocations",
    "tf_agent_runs",
    "tf_agents",
    "tf_authorization_lock",
    "tf_common_migrations",
    "tf_conversation_members",
    "tf_conversation_turns",
    "tf_conversations",
    "tf_file_embeddings",
    "tf_file_versions",
    "tf_files",
    "tf_grants",
    "tf_member_teams",
    "tf_memberships",
    "tf_recommendation_refresh",
    "tf_recommendations",
    "tf_soul_head",
    "tf_system_tables",
    "tf_table_catalog",
    "tf_table_creation_access",
    "tf_table_dirty",
    "tf_table_generation_versions",
    "tf_table_generations",
    "tf_table_identities",
    "tf_table_links",
    "tf_table_person_grants",
    "tf_table_proposal_controls",
    "tf_table_proposal_decisions",
    "tf_table_proposal_results",
    "tf_table_proposals",
    "tf_table_reverse_fields",
    "tf_table_row_history_data",
    "tf_table_triggers",
    "tf_team_members",
    "tf_teams",
    "tf_workspace_settings",
];

pub fn common_tables() -> &'static [&'static str] {
    COMMON_TABLES
}

/// Derives the deterministic Postgres schema and role names for a workspace UUID.
pub fn workspace_names(workspace_id: &str) -> Result<WorkspaceNames> {
    let parsed = Uuid::parse_str(workspace_id).map_err(|e| {
        StorageError::InvalidInput(format!("invalid workspace UUID '{workspace_id}': {e}"))
    })?;
    let normalized = parsed.hyphenated().to_string().to_ascii_lowercase();
    let hex = parsed.simple().to_string().to_ascii_lowercase();
    let schema = format!("ws_{hex}");
    Ok(WorkspaceNames {
        workspace_id: normalized,
        runtime: format!("{schema}_runtime"),
        migration: format!("{schema}_migration"),
        confirmation: format!("{schema}_confirmation"),
        custom_owner: format!("{schema}_owner"),
        schema,
    })
}

/// Parses a `ws_<32hex>` schema name back into a canonical hyphenated workspace UUID.
pub fn workspace_id_from_schema(schema: &str) -> Result<String> {
    let Some(hex) = schema.strip_prefix("ws_") else {
        return Err(StorageError::InvalidSchema(format!(
            "schema '{schema}' does not start with ws_"
        )));
    };
    if hex.len() != 32 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(StorageError::InvalidSchema(format!(
            "schema '{schema}' does not contain 32 hex chars"
        )));
    }
    let parsed = Uuid::parse_str(hex)
        .map_err(|e| StorageError::InvalidSchema(format!("invalid schema UUID '{schema}': {e}")))?;
    Ok(parsed.hyphenated().to_string().to_ascii_lowercase())
}

/// Quotes a PostgreSQL identifier, doubling embedded double quotes.
pub fn escape_identifier(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

/// Quotes a PostgreSQL string literal, matching `pg.escapeLiteral` semantics.
///
/// If the string contains a backslash, uses PostgreSQL `E'...'` syntax and doubles backslashes.
pub fn escape_literal(value: &str) -> String {
    let mut has_backslash = false;
    let mut escaped = String::with_capacity(value.len() + 2);
    escaped.push('\'');
    for ch in value.chars() {
        match ch {
            '\'' => escaped.push_str("''"),
            '\\' => {
                escaped.push_str("\\\\");
                has_backslash = true;
            }
            _ => escaped.push(ch),
        }
    }
    escaped.push('\'');
    if has_backslash {
        format!("E{escaped}")
    } else {
        escaped
    }
}

/// Qualifies a relation name inside a schema: `"schema"."relation"`.
pub fn qualified(schema: &str, relation: &str) -> String {
    format!(
        "{}.{}",
        escape_identifier(schema),
        escape_identifier(relation)
    )
}

fn table_name_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z][a-z0-9_]{0,47}$").expect("valid table name regex"))
}

/// Validates a physical table name (`^[a-z][a-z0-9_]{0,47}$`, excluding `tf_` and `pg_` prefixes).
pub fn table_table_name(name: &str) -> Result<String> {
    if !table_name_regex().is_match(name) || name.starts_with("tf_") || name.starts_with("pg_") {
        return Err(StorageError::InvalidTableName(name.to_owned()));
    }
    Ok(name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_names_derives_deterministic_identifiers() {
        let id = "D66CDE96-892C-42E8-9307-14801BCCE8CD";
        let names = workspace_names(id).expect("valid UUID");
        assert_eq!(names.workspace_id, "d66cde96-892c-42e8-9307-14801bcce8cd");
        assert_eq!(names.schema, "ws_d66cde96892c42e8930714801bcce8cd");
        assert_eq!(names.runtime, "ws_d66cde96892c42e8930714801bcce8cd_runtime");
        assert_eq!(
            names.migration,
            "ws_d66cde96892c42e8930714801bcce8cd_migration"
        );
        assert_eq!(
            names.confirmation,
            "ws_d66cde96892c42e8930714801bcce8cd_confirmation"
        );
        assert_eq!(
            names.custom_owner,
            "ws_d66cde96892c42e8930714801bcce8cd_owner"
        );
        assert_eq!(
            workspace_id_from_schema(&names.schema).unwrap(),
            names.workspace_id
        );
    }

    #[test]
    fn workspace_names_rejects_non_uuid() {
        assert!(workspace_names("not-a-uuid").is_err());
        assert!(workspace_id_from_schema("public").is_err());
        assert!(workspace_id_from_schema("ws_short").is_err());
    }

    #[test]
    fn escaping_matches_postgres_rules() {
        assert_eq!(escape_identifier("foo"), "\"foo\"");
        assert_eq!(escape_identifier("a\"b"), "\"a\"\"b\"");
        assert_eq!(qualified("ws_abc", "tf_files"), "\"ws_abc\".\"tf_files\"");
        assert_eq!(escape_literal("hello"), "'hello'");
        assert_eq!(escape_literal("it's"), "'it''s'");
        assert_eq!(escape_literal(r"a\b'c"), r"E'a\\b''c'");
    }

    #[test]
    fn table_table_name_validates_pattern_and_prefixes() {
        assert_eq!(table_table_name("contacts_v1").unwrap(), "contacts_v1");
        assert!(table_table_name("tf_contacts").is_err());
        assert!(table_table_name("pg_catalog").is_err());
        assert!(table_table_name("Upper").is_err());
        assert!(table_table_name("1abc").is_err());
        assert!(table_table_name(&"a".repeat(49)).is_err());
        assert!(table_table_name(&"a".repeat(48)).is_ok());
    }
}
