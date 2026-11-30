//! Knowledge retention purge matching `packages/knowledge/src/internal/retention.ts`
//! and `apps/worker/src/knowledge-retention-activities.ts`.

use tulipfarm_access::{LockMode, lock_authorization};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

/// Common migration version that installs `tf_knowledge_purge_expired`.
pub const KNOWLEDGE_PURGE_MIN_VERSION: i32 = 125;
/// Default documents deleted per transaction.
pub const KNOWLEDGE_PURGE_BATCH: i32 = 250;

/// Deletes one batch of expired Knowledge in `workspace_id`.
/// Returns `0` if the workspace has not reached migration 125 or nothing is ready to purge.
pub async fn purge_expired_knowledge_batch(
    runtime: &WorkspaceRuntime,
    workspace_id: &str,
    batch_size: i32,
    keep_live: bool,
) -> Result<i64, String> {
    let ws_uuid = Uuid::parse_str(workspace_id)
        .map_err(|e| format!("invalid workspace_id '{workspace_id}': {e}"))?;
    if !(1..=1000).contains(&batch_size) {
        return Err(format!(
            "batch_size must be between 1 and 1000, got {batch_size}"
        ));
    }

    let ws_str = ws_uuid.to_string();
    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    if tx.common_version < KNOWLEDGE_PURGE_MIN_VERSION {
                        return Ok(0i64);
                    }
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await
                        .map_err(|e| {
                            tulipfarm_workspace_storage::StorageError::InvalidInput(e.to_string())
                        })?;
                    let fn_name = qualified(&tx.schema, "tf_knowledge_purge_expired");
                    let sql = format!("SELECT {fn_name}($1::int, $2::boolean)::bigint AS removed");
                    let row = tx.tx.query_one(&sql, &[&batch_size, &keep_live]).await?;
                    let removed: i64 = row.get("removed");
                    Ok(removed.max(0))
                })
            },
        )
        .await
        .map_err(|e| e.to_string())
}

/// Returns whether the workspace has expired documents or removed sources ready to purge.
pub async fn has_pending_expired_knowledge(
    runtime: &WorkspaceRuntime,
    workspace_id: &str,
    keep_live: bool,
) -> Result<bool, String> {
    let ws_uuid = Uuid::parse_str(workspace_id)
        .map_err(|e| format!("invalid workspace_id '{workspace_id}': {e}"))?;
    let ws_str = ws_uuid.to_string();
    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    if tx.common_version < KNOWLEDGE_PURGE_MIN_VERSION {
                        return Ok(false);
                    }
                    let docs = qualified(&tx.schema, "tf_knowledge_documents");
                    let keep = qualified(&tx.schema, "tf_keep_knowledge");
                    let sources = qualified(&tx.schema, "tf_knowledge_sources");
                    let sql = format!(
                        "SELECT EXISTS ( \
                            SELECT 1 FROM {docs} d \
                            WHERE d.tombstoned_at IS NOT NULL AND d.retain_until <= clock_timestamp() \
                              AND NOT EXISTS ( \
                                SELECT 1 FROM {keep} k WHERE k.document_id = d.id \
                                  AND (($1::boolean AND k.held) OR k.lease_until > clock_timestamp()) \
                              ) \
                        ) OR EXISTS ( \
                            SELECT 1 FROM {sources} s \
                            WHERE s.state = 'removed' AND s.retain_until <= clock_timestamp() \
                              AND NOT EXISTS (SELECT 1 FROM {docs} d WHERE d.source_id = s.id) \
                        ) AS pending"
                    );
                    let row = tx.tx.query_one(&sql, &[&keep_live]).await?;
                    Ok(row.get::<_, bool>("pending"))
                })
            },
        )
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constants_match_typescript_retention_contract() {
        assert_eq!(KNOWLEDGE_PURGE_MIN_VERSION, 125);
        assert_eq!(KNOWLEDGE_PURGE_BATCH, 250);
    }
}
