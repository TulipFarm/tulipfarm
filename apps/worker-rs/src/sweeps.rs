//! Background sweep primitives for `tulipfarm-worker`.

use tulipfarm_db::PgPool;
use uuid::Uuid;

/// Lists a cursor-paginated batch of workspaces whose isolated storage stage is `ready`.
/// Parity with `readyTaskWorkspaces` in `packages/workspaces/src/table-authoring.ts`.
pub async fn list_ready_workspaces_page(
    authoring_pool: &PgPool,
    after: Option<Uuid>,
    limit: i64,
) -> Result<Vec<Uuid>, String> {
    let client = authoring_pool
        .get()
        .await
        .map_err(|e| format!("authoring pool checkout failed: {e}"))?;

    let rows = if let Some(cursor) = after {
        client
            .query(
                "SELECT workspace_id FROM app.workspace_storage \
                 WHERE stage = 'ready' AND workspace_id > $1 \
                 ORDER BY workspace_id LIMIT $2",
                &[&cursor, &limit],
            )
            .await
            .map_err(|e| e.to_string())?
    } else {
        client
            .query(
                "SELECT workspace_id FROM app.workspace_storage \
                 WHERE stage = 'ready' \
                 ORDER BY workspace_id LIMIT $1",
                &[&limit],
            )
            .await
            .map_err(|e| e.to_string())?
    };

    Ok(rows
        .into_iter()
        .map(|r| r.get::<_, Uuid>("workspace_id"))
        .collect())
}
