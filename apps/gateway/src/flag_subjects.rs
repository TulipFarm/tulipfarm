//! Workspace flag subject lookup (port of `src/flag-subjects.ts`).

#![forbid(unsafe_code)]

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceFlagSubjects {
    pub workspace_id: String,
    pub slug: String,
}

pub async fn lookup_workspace_flag_subjects(
    pool: &tulipfarm_db::PgPool,
    workspace_id: &str,
) -> Result<Option<WorkspaceFlagSubjects>, String> {
    let parsed_id = uuid::Uuid::parse_str(workspace_id).map_err(|e| e.to_string())?;
    let client = pool.get().await.map_err(|e| e.to_string())?;
    let row = client
        .query_opt(
            "SELECT id::text, slug FROM app.workspaces WHERE id = $1",
            &[&parsed_id],
        )
        .await
        .map_err(|e| e.to_string())?;
    Ok(row.map(|r| WorkspaceFlagSubjects {
        workspace_id: r.get::<_, String>("id"),
        slug: r.get::<_, String>("slug"),
    }))
}
