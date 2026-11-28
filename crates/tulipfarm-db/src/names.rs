//! Exact port of `packages/workspace-storage/src/names.ts`.

use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceNames {
    pub schema: String,
    pub migration: String,
}

pub fn workspace_names(workspace_id: &str) -> Result<WorkspaceNames, String> {
    let parsed = Uuid::parse_str(workspace_id.trim())
        .map_err(|e| format!("invalid workspace uuid '{workspace_id}': {e}"))?;
    let hex = parsed.simple().to_string();
    let schema = format!("ws_{hex}");
    let migration = format!("{schema}_migration");
    Ok(WorkspaceNames { schema, migration })
}

pub fn quote_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

pub fn qualified(schema: &str, relation: &str) -> String {
    format!("{}.{}", quote_ident(schema), quote_ident(relation))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_schema_and_migration_role() {
        let names = workspace_names("D66CDE96-892C-42E8-9307-14801BCCE8CD").expect("valid uuid");
        assert_eq!(names.schema, "ws_d66cde96892c42e8930714801bcce8cd");
        assert_eq!(
            names.migration,
            "ws_d66cde96892c42e8930714801bcce8cd_migration"
        );
        assert_eq!(
            qualified(&names.schema, "tf_invitations"),
            "\"ws_d66cde96892c42e8930714801bcce8cd\".\"tf_invitations\""
        );
    }
}
