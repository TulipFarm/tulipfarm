use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use temporalio_client::{
    Client, UntypedWorkflow, WorkflowIdConflictPolicy, WorkflowIdReusePolicy, WorkflowStartOptions,
};
use temporalio_common::data_converters::RawValue;
use temporalio_common::protos::coresdk::AsJsonPayloadExt;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::{debug, error, info, warn};
use tulipfarm_db::{PgPool, get_i64};
use tulipfarm_object_storage::ObjectStore;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

use crate::activities::email_delivery::list_pending_email_deliveries;

const SWEEP_WORKSPACE_BATCH: i64 = 10;
const OBJECT_CLEANUP_BATCH: i64 = 10;
const SECRETS_REQUEST_BATCH: i64 = 100;
const SECRETS_EXPIRE_BATCH: i64 = 500;
const RESOURCE_IMPORTS_PREFIX: &str = "resource-imports";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SweepSpec {
    pub name: &'static str,
    pub interval: Duration,
}

pub const CORE_SWEEPS: &[SweepSpec] = &[
    SweepSpec {
        name: "object-cleanup",
        interval: Duration::from_secs(60),
    },
    SweepSpec {
        name: "table-search",
        interval: Duration::from_secs(60),
    },
    SweepSpec {
        name: "table-names",
        interval: Duration::from_secs(60),
    },
    SweepSpec {
        name: "secrets-expiry",
        interval: Duration::from_secs(60),
    },
    SweepSpec {
        name: "email-dispatch",
        interval: Duration::from_secs(5),
    },
    SweepSpec {
        name: "mcp-hosted-sweep",
        interval: Duration::from_secs(300),
    },
    SweepSpec {
        name: "app-reconcile",
        interval: Duration::from_secs(300),
    },
    SweepSpec {
        name: "app-usage",
        interval: Duration::from_secs(3600),
    },
    SweepSpec {
        name: "resource-compute",
        interval: Duration::from_secs(3600),
    },
    SweepSpec {
        name: "resource-storage",
        interval: Duration::from_secs(3600),
    },
    SweepSpec {
        name: "credit-alerts",
        interval: Duration::from_secs(300),
    },
    SweepSpec {
        name: "gmail-trigger-poll",
        interval: Duration::from_secs(60),
    },
    SweepSpec {
        name: "knowledge-ingest",
        interval: Duration::from_secs(30),
    },
    SweepSpec {
        name: "knowledge-default-sync",
        interval: Duration::from_secs(60),
    },
    SweepSpec {
        name: "knowledge-provider-sync",
        interval: Duration::from_secs(60),
    },
    SweepSpec {
        name: "knowledge-retention",
        interval: Duration::from_secs(300),
    },
    SweepSpec {
        name: "knowledge-keep-sync",
        interval: Duration::from_secs(120),
    },
    SweepSpec {
        name: "table-proposals",
        interval: Duration::from_secs(15),
    },
    SweepSpec {
        name: "agent-saves",
        interval: Duration::from_secs(15),
    },
    SweepSpec {
        name: "workflows-due",
        interval: Duration::from_secs(5),
    },
    SweepSpec {
        name: "github-delivery-retention",
        interval: Duration::from_secs(300),
    },
    SweepSpec {
        name: "member-profile-dispatch",
        interval: Duration::from_secs(5),
    },
    SweepSpec {
        name: "row-assignments",
        interval: Duration::from_secs(5),
    },
    SweepSpec {
        name: "agent-lessons",
        interval: Duration::from_secs(30),
    },
    SweepSpec {
        name: "social-publisher",
        interval: Duration::from_secs(15),
    },
];

pub fn validate_import_object_key(workspace_id: Uuid, key: &str) -> bool {
    let prefix = format!("{workspace_id}/{RESOURCE_IMPORTS_PREFIX}/");
    key.starts_with(&prefix) && !key.contains("..") && key.len() > prefix.len()
}

pub fn file_object_storage_path(
    workspace_id: Uuid,
    object_key: &str,
    object_owner: &str,
) -> String {
    if object_owner == "attachment" {
        format!("{workspace_id}/{object_key}")
    } else {
        format!("{workspace_id}/files/{object_key}")
    }
}

pub fn normalize_table_file_name(name: &str, table_id: Uuid) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in name.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        format!("table-{}.json", &table_id.to_string()[..8])
    } else {
        format!("{slug}.json")
    }
}

pub fn next_workspace_cursor(page: &[Uuid], limit: i64) -> Option<Uuid> {
    if (page.len() as i64) < limit {
        None
    } else {
        page.last().copied()
    }
}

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

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ObjectCleanupStats {
    pub import_objects_removed: u64,
    pub files_deleted: u64,
    pub file_objects_removed: u64,
}

pub async fn sweep_workspace_object_cleanup(
    runtime: &WorkspaceRuntime,
    store: &ObjectStore,
    workspace_id: Uuid,
) -> Result<ObjectCleanupStats, String> {
    let ws_str = workspace_id.to_string();
    let mut stats = ObjectCleanupStats::default();

    let import_keys: Vec<String> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_table_import_objects");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT object_key FROM {tbl}
                                  WHERE cleanup_pending_at IS NOT NULL AND removed_at IS NULL
                                  ORDER BY cleanup_pending_at, object_key
                                  LIMIT $1"
                            ),
                            &[&OBJECT_CLEANUP_BATCH],
                        )
                        .await?;
                    Ok(rows.into_iter().map(|r| r.get::<_, String>(0)).collect())
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    for key in import_keys {
        if !validate_import_object_key(workspace_id, &key) {
            warn!(workspace_id = %workspace_id, object_key = %key, "skipping unexpected import object key");
            continue;
        }
        store.remove(&key).await.map_err(|e| e.to_string())?;
        let length_key = format!("{key}.length");
        store.remove(&length_key).await.map_err(|e| e.to_string())?;
        let key_clone = key.clone();
        runtime
            .transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let tbl = qualified(&tx.schema, "tf_table_import_objects");
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {tbl} SET removed_at = clock_timestamp()
                                      WHERE object_key = $1 AND removed_at IS NULL"
                                ),
                                &[&key_clone],
                            )
                            .await?;
                        Ok(())
                    })
                },
            )
            .await
            .map_err(|e| e.to_string())?;
        stats.import_objects_removed += 1;
    }

    let root_ids: Vec<Uuid> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let files_tbl = qualified(&tx.schema, "tf_files");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT f.id FROM {files_tbl} f
                                  WHERE f.deleting_at IS NOT NULL
                                    AND NOT EXISTS (
                                        SELECT 1 FROM {files_tbl} p
                                         WHERE p.id = f.parent_id AND p.deleting_at IS NOT NULL
                                    )
                                  ORDER BY f.deletion_failed_at NULLS FIRST, f.deleting_at, f.id
                                  LIMIT $1"
                            ),
                            &[&OBJECT_CLEANUP_BATCH],
                        )
                        .await?;
                    Ok(rows.into_iter().map(|r| r.get::<_, Uuid>(0)).collect())
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    for root_id in root_ids {
        let objects: Vec<(String, String)> = runtime
            .transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let files_tbl = qualified(&tx.schema, "tf_files");
                        let versions_tbl = qualified(&tx.schema, "tf_file_versions");
                        let attachments_tbl = qualified(&tx.schema, "tf_conversation_attachments");

                        let file_rows = tx
                            .tx
                            .query(
                                &format!(
                                    "WITH RECURSIVE subtree AS (
                                        SELECT id, object_key, object_owner FROM {files_tbl} WHERE id = $1
                                        UNION
                                        SELECT f.id, f.object_key, f.object_owner
                                          FROM {files_tbl} f JOIN subtree s ON f.parent_id = s.id
                                    )
                                    SELECT DISTINCT s.object_key, COALESCE(s.object_owner, 'file') AS object_owner
                                      FROM subtree s
                                     WHERE s.object_key IS NOT NULL
                                       AND NOT (
                                           COALESCE(s.object_owner, 'file') = 'attachment'
                                           AND EXISTS (
                                               SELECT 1 FROM {attachments_tbl} a
                                                WHERE a.object_key = s.object_key AND a.state <> 'abandoned'
                                           )
                                       )"
                                ),
                                &[&root_id],
                            )
                            .await?;

                        let mut out: Vec<(String, String)> = file_rows
                            .into_iter()
                            .map(|r| (r.get::<_, Uuid>(0).to_string(), r.get::<_, String>(1)))
                            .collect();

                        if tx.common_version >= 33 {
                            let ver_rows = tx
                                .tx
                                .query(
                                    &format!(
                                        "WITH RECURSIVE subtree AS (
                                            SELECT id FROM {files_tbl} WHERE id = $1
                                            UNION
                                            SELECT f.id FROM {files_tbl} f JOIN subtree s ON f.parent_id = s.id
                                        )
                                        SELECT DISTINCT v.object_key
                                          FROM {versions_tbl} v
                                          JOIN subtree s ON v.file_id = s.id
                                         WHERE v.object_key IS NOT NULL"
                                    ),
                                    &[&root_id],
                                )
                                .await?;
                            for vr in ver_rows {
                                out.push((vr.get::<_, Uuid>(0).to_string(), "file".to_string()));
                            }
                        }

                        Ok(out)
                    })
                },
            )
            .await
            .map_err(|e| e.to_string())?;

        let mut unique_paths = HashSet::new();
        let mut remove_err: Option<String> = None;
        for (obj_key, owner) in objects {
            let full_path = file_object_storage_path(workspace_id, &obj_key, &owner);
            if !unique_paths.insert(full_path.clone()) {
                continue;
            }
            if let Err(err) = store.remove(&full_path).await {
                remove_err = Some(err.to_string());
                break;
            }
            stats.file_objects_removed += 1;
        }

        if let Some(err_msg) = remove_err {
            let _ = runtime
                .transaction(
                    &ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let files_tbl = qualified(&tx.schema, "tf_files");
                            tx.tx
                                .execute(
                                    &format!(
                                        "UPDATE {files_tbl} SET deletion_failed_at = clock_timestamp() WHERE id = $1"
                                    ),
                                    &[&root_id],
                                )
                                .await?;
                            Ok(())
                        })
                    },
                )
                .await;
            warn!(workspace_id = %workspace_id, file_id = %root_id, error = %err_msg, "file object removal failed");
            continue;
        }

        runtime
            .transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let files_tbl = qualified(&tx.schema, "tf_files");
                        let grants_tbl = qualified(&tx.schema, "tf_file_grants");
                        let copy_tbl = qualified(&tx.schema, "tf_file_copy_sources");
                        let versions_tbl = qualified(&tx.schema, "tf_file_versions");
                        let sys_tbl = qualified(&tx.schema, "tf_member_system_folders");

                        let id_rows = tx
                            .tx
                            .query(
                                &format!(
                                    "WITH RECURSIVE subtree AS (
                                        SELECT id FROM {files_tbl} WHERE id = $1
                                        UNION
                                        SELECT f.id FROM {files_tbl} f JOIN subtree s ON f.parent_id = s.id
                                    )
                                    SELECT id FROM subtree"
                                ),
                                &[&root_id],
                            )
                            .await?;
                        let ids: Vec<Uuid> = id_rows.into_iter().map(|r| r.get(0)).collect();
                        if ids.is_empty() {
                            return Ok(());
                        }
                        let _ = tx
                            .tx
                            .execute(
                                &format!("DELETE FROM {grants_tbl} WHERE file_id = ANY($1)"),
                                &[&ids],
                            )
                            .await;
                        let _ = tx
                            .tx
                            .execute(
                                &format!("DELETE FROM {copy_tbl} WHERE file_id = ANY($1)"),
                                &[&ids],
                            )
                            .await;
                        if tx.common_version >= 33 {
                            let _ = tx
                                .tx
                                .execute(
                                    &format!("DELETE FROM {versions_tbl} WHERE file_id = ANY($1)"),
                                    &[&ids],
                                )
                                .await;
                            let _ = tx
                                .tx
                                .execute(
                                    &format!("DELETE FROM {sys_tbl} WHERE folder_id = ANY($1)"),
                                    &[&ids],
                                )
                                .await;
                        }
                        tx.tx
                            .execute(
                                &format!("DELETE FROM {files_tbl} WHERE id = ANY($1)"),
                                &[&ids],
                            )
                            .await?;
                        Ok(())
                    })
                },
            )
            .await
            .map_err(|e| e.to_string())?;
        stats.files_deleted += 1;
    }

    Ok(stats)
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct TableSearchSweepStats {
    pub results_cleared: u64,
    pub stale_marked_uncertain: u64,
    pub holds_released: u64,
}

pub async fn sweep_workspace_table_search(
    runtime: &WorkspaceRuntime,
    workspace_id: Uuid,
) -> Result<TableSearchSweepStats, String> {
    let ws_str = workspace_id.to_string();
    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_table_query_translations");

                    let results_cleared = tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {tbl}
                                    SET result = NULL
                                  WHERE result IS NOT NULL
                                    AND created_at < clock_timestamp() - interval '24 hours'"
                            ),
                            &[],
                        )
                        .await?;

                    let stale_marked_uncertain = tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {tbl}
                                    SET status = 'uncertain', updated_at = clock_timestamp()
                                  WHERE status = 'dispatching'
                                    AND updated_at < clock_timestamp() - interval '90 seconds'"
                            ),
                            &[],
                        )
                        .await?;

                    let holds_released = tx
                        .tx
                        .execute(
                            &format!(
                                "WITH stale AS (
                                    SELECT id FROM {tbl}
                                     WHERE billing = 'held'
                                       AND updated_at < clock_timestamp() - interval '5 minutes'
                                     LIMIT 100
                                     FOR UPDATE SKIP LOCKED
                                )
                                UPDATE {tbl} t
                                   SET billing = 'released', updated_at = clock_timestamp()
                                  FROM stale
                                 WHERE t.id = stale.id"
                            ),
                            &[],
                        )
                        .await?;

                    Ok(TableSearchSweepStats {
                        results_cleared,
                        stale_marked_uncertain,
                        holds_released,
                    })
                })
            },
        )
        .await
        .map_err(|e| e.to_string())
}

pub async fn sweep_workspace_table_names(
    runtime: &WorkspaceRuntime,
    workspace_id: Uuid,
) -> Result<u64, String> {
    let ws_str = workspace_id.to_string();
    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let catalog_tbl = qualified(&tx.schema, "tf_table_catalog");
                    let soul_files_tbl = qualified(&tx.schema, "tf_table_soul_files");
                    let executions_tbl = qualified(&tx.schema, "tf_table_executions");

                    let active_exec = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {executions_tbl} WHERE revision IS NULL LIMIT 1"
                            ),
                            &[],
                        )
                        .await?;
                    if active_exec.is_some() {
                        return Ok(0);
                    }

                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT c.id, c.name
                                   FROM {catalog_tbl} c
                                  WHERE c.deleted_at IS NULL
                                    AND NOT EXISTS (
                                        SELECT 1 FROM {soul_files_tbl} f WHERE f.table_id = c.id
                                    )
                                  ORDER BY c.id
                                  LIMIT 10"
                            ),
                            &[],
                        )
                        .await?;

                    let mut converted = 0u64;
                    for row in rows {
                        let table_id: Uuid = row.get("id");
                        let name: String = row.get("name");
                        let file_name = normalize_table_file_name(&name, table_id);
                        let inserted = tx
                            .tx
                            .execute(
                                &format!(
                                    "INSERT INTO {soul_files_tbl} (table_id, file_name, updated_at)
                                     VALUES ($1, $2, clock_timestamp())
                                     ON CONFLICT (table_id) DO NOTHING"
                                ),
                                &[&table_id, &file_name],
                            )
                            .await?;
                        converted += inserted;
                    }
                    Ok(converted)
                })
            },
        )
        .await
        .map_err(|e| e.to_string())
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SecretsExpiryStats {
    pub requests_expired: u64,
    pub requests_cancelled: u64,
    pub secrets_deleted: u64,
}

pub async fn sweep_workspace_expired_secrets(
    runtime: &WorkspaceRuntime,
    workspace_id: Uuid,
) -> Result<SecretsExpiryStats, String> {
    let ws_str = workspace_id.to_string();
    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let secrets_tbl = qualified(&tx.schema, "tf_secrets");
                    let requests_tbl = qualified(&tx.schema, "tf_secret_requests");
                    let grants_tbl = qualified(&tx.schema, "tf_secret_grants");
                    let reveals_tbl = qualified(&tx.schema, "tf_secret_reveals");
                    let events_tbl = qualified(&tx.schema, "tf_secret_events");
                    let convs_tbl = qualified(&tx.schema, "tf_conversations");

                    let requests_expired = tx
                        .tx
                        .execute(
                            &format!(
                                "WITH due AS (
                                    SELECT id FROM {requests_tbl}
                                     WHERE status = 'waiting'
                                       AND expires_at <= clock_timestamp()
                                     LIMIT $1
                                     FOR UPDATE SKIP LOCKED
                                )
                                UPDATE {requests_tbl} r
                                   SET status = 'expired',
                                       revision = r.revision + 1,
                                       settled_at = clock_timestamp()
                                  FROM due
                                 WHERE r.id = due.id"
                            ),
                            &[&SECRETS_REQUEST_BATCH],
                        )
                        .await?;

                    let requests_cancelled = tx
                        .tx
                        .execute(
                            &format!(
                                "WITH orphaned AS (
                                    SELECT r.id FROM {requests_tbl} r
                                     JOIN {convs_tbl} c
                                       ON r.origin->>'kind' = 'chat'
                                      AND c.id = (r.origin->>'conversationId')::uuid
                                     WHERE r.status = 'waiting'
                                       AND c.deleted_at IS NOT NULL
                                     LIMIT $1
                                     FOR UPDATE OF r SKIP LOCKED
                                )
                                UPDATE {requests_tbl} r
                                   SET status = 'cancelled',
                                       revision = r.revision + 1,
                                       settled_at = clock_timestamp()
                                  FROM orphaned
                                 WHERE r.id = orphaned.id"
                            ),
                            &[&SECRETS_REQUEST_BATCH],
                        )
                        .await?;

                    let deleted_rows = tx
                        .tx
                        .query(
                            &format!(
                                "WITH due AS (
                                    SELECT s.id FROM {secrets_tbl} s
                                     LEFT JOIN {convs_tbl} c
                                       ON s.lifetime = 'conversation'
                                      AND s.origin->>'kind' = 'chat'
                                      AND c.id = (s.origin->>'conversationId')::uuid
                                     WHERE s.status = 'active'
                                       AND (
                                           (s.expires_at IS NOT NULL AND s.expires_at <= clock_timestamp())
                                           OR (s.lifetime = 'conversation' AND c.deleted_at IS NOT NULL)
                                       )
                                     LIMIT $1
                                     FOR UPDATE OF s SKIP LOCKED
                                )
                                UPDATE {secrets_tbl} s
                                   SET status = 'deleted',
                                       credential = NULL,
                                       version = s.version + 1,
                                       deleted_at = clock_timestamp()
                                  FROM due
                                 WHERE s.id = due.id
                             RETURNING s.id"
                            ),
                            &[&SECRETS_EXPIRE_BATCH],
                        )
                        .await?;

                    let deleted_ids: Vec<Uuid> =
                        deleted_rows.into_iter().map(|r| r.get(0)).collect();
                    let secrets_deleted = deleted_ids.len() as u64;

                    if !deleted_ids.is_empty() {
                        let _ = tx
                            .tx
                            .execute(
                                &format!("DELETE FROM {grants_tbl} WHERE secret_id = ANY($1)"),
                                &[&deleted_ids],
                            )
                            .await;
                        if tx.common_version >= 69 {
                            let _ = tx
                                .tx
                                .execute(
                                    &format!(
                                        "DELETE FROM {reveals_tbl} WHERE secret_id = ANY($1)"
                                    ),
                                    &[&deleted_ids],
                                )
                                .await;
                        }
                        for sid in &deleted_ids {
                            let _ = tx
                                .tx
                                .execute(
                                    &format!(
                                        "INSERT INTO {events_tbl} (id, secret_id, event_type, created_at)
                                         VALUES ($1, $2, 'expired', clock_timestamp())"
                                    ),
                                    &[&Uuid::new_v4(), sid],
                                )
                                .await;
                        }
                    }

                    Ok(SecretsExpiryStats {
                        requests_expired,
                        requests_cancelled,
                        secrets_deleted,
                    })
                })
            },
        )
        .await
        .map_err(|e| e.to_string())
}

pub fn email_delivery_workflow_id(delivery_id: Uuid) -> String {
    format!("email-delivery-{delivery_id}")
}

pub fn knowledge_ingest_workflow_id(
    workspace_id: Uuid,
    revision_id: Uuid,
    generation: i64,
) -> String {
    format!("knowledge-ingest-{workspace_id}-{revision_id}-{generation}")
}

pub fn knowledge_default_sync_workflow_id(workspace_id: Uuid, source_id: Uuid) -> String {
    format!("knowledge-default-sync-{workspace_id}-{source_id}")
}

pub fn knowledge_provider_sync_workflow_id(
    provider: &str,
    workspace_id: Uuid,
    source_id: Uuid,
) -> String {
    format!("knowledge-{provider}-sync-{workspace_id}-{source_id}")
}

pub fn provider_sync_workflow_type(provider: &str) -> Option<&'static str> {
    match provider {
        "google" => Some("googleKnowledgeSync"),
        "github" => Some("githubKnowledgeSync"),
        "atlassian" => Some("atlassianKnowledgeSync"),
        "slack" => Some("slackKnowledgeSync"),
        _ => None,
    }
}

pub fn knowledge_retention_workflow_id(workspace_id: Uuid) -> String {
    format!("knowledge-retention-{workspace_id}")
}

pub fn knowledge_keep_sync_workflow_id(workspace_id: Uuid) -> String {
    format!("knowledge-keep-sync-{workspace_id}")
}

pub fn table_proposal_workflow_id(workspace_id: Uuid, proposal_id: Uuid) -> String {
    format!("table-proposal-{workspace_id}-{proposal_id}")
}

pub fn agent_save_workflow_id(workspace_id: Uuid, command_id: Uuid) -> String {
    format!("agent-save-{workspace_id}-{command_id}")
}

pub fn gmail_heartbeat_workflow_id(workspace_id: Uuid) -> String {
    format!("gmail-heartbeat-{workspace_id}")
}

async fn start_workflow_idempotent(
    client: &Client,
    task_queue: &str,
    workflow_type: &str,
    workflow_id: String,
    args: Vec<serde_json::Value>,
) -> Result<bool, String> {
    let mut payloads = Vec::with_capacity(args.len());
    for arg in args {
        payloads.push(
            arg.as_json_payload()
                .map_err(|e| format!("payload encode failed: {e}"))?,
        );
    }
    let opts = WorkflowStartOptions::new(task_queue.to_string(), workflow_id.clone())
        .id_conflict_policy(WorkflowIdConflictPolicy::UseExisting)
        .id_reuse_policy(WorkflowIdReusePolicy::AllowDuplicate)
        .build();
    match client
        .start_workflow(
            UntypedWorkflow::new(workflow_type),
            RawValue::new(payloads),
            opts,
        )
        .await
    {
        Ok(_) => Ok(true),
        Err(err) => {
            let msg = err.to_string();
            if msg.contains("already started") || msg.contains("AlreadyExists") {
                Ok(false)
            } else {
                Err(msg)
            }
        }
    }
}

pub async fn dispatch_workspace_knowledge_ingest(
    runtime: &WorkspaceRuntime,
    temporal_client: Option<&Client>,
    knowledge_task_queue: &str,
    workspace_id: Uuid,
) -> Result<usize, String> {
    let ws_str = workspace_id.to_string();
    let work_items: Vec<(Uuid, Uuid, i64)> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_knowledge_work");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT document_id, revision_id, generation
                                   FROM {tbl}
                                  WHERE status = 'pending'
                                    AND available_at <= clock_timestamp()
                                  ORDER BY available_at ASC
                                  LIMIT 20"
                            ),
                            &[],
                        )
                        .await?;
                    Ok(rows
                        .into_iter()
                        .map(|r| {
                            (
                                r.get::<_, Uuid>("document_id"),
                                r.get::<_, Uuid>("revision_id"),
                                get_i64(&r, "generation"),
                            )
                        })
                        .collect())
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    let Some(client) = temporal_client else {
        return Ok(work_items.len());
    };
    let mut dispatched = 0usize;
    for (doc_id, rev_id, generation) in work_items {
        let arg = json!({
            "workspaceId": ws_str,
            "documentId": doc_id.to_string(),
            "revisionId": rev_id.to_string(),
            "generation": generation,
        });
        match start_workflow_idempotent(
            client,
            knowledge_task_queue,
            "knowledgeIngest",
            knowledge_ingest_workflow_id(workspace_id, rev_id, generation),
            vec![arg],
        )
        .await
        {
            Ok(true) => dispatched += 1,
            Ok(false) => {}
            Err(err) => {
                warn!(workspace_id = %workspace_id, revision_id = %rev_id, error = %err, "failed to start knowledgeIngest")
            }
        }
    }
    Ok(dispatched)
}

pub async fn dispatch_workspace_knowledge_default_sync(
    runtime: &WorkspaceRuntime,
    temporal_client: Option<&Client>,
    knowledge_task_queue: &str,
    workspace_id: Uuid,
) -> Result<usize, String> {
    let ws_str = workspace_id.to_string();
    let source_ids: Vec<Uuid> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_knowledge_default_sources");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT source_id
                                   FROM {tbl}
                                  WHERE state IN ('pending', 'syncing')
                                    AND (next_sync_at IS NULL OR next_sync_at <= clock_timestamp())
                                  ORDER BY next_sync_at ASC NULLS FIRST
                                  LIMIT 10"
                            ),
                            &[],
                        )
                        .await?;
                    Ok(rows.into_iter().map(|r| r.get::<_, Uuid>(0)).collect())
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    let Some(client) = temporal_client else {
        return Ok(source_ids.len());
    };
    let mut dispatched = 0usize;
    for source_id in source_ids {
        let arg = json!({
            "workspaceId": ws_str,
            "sourceId": source_id.to_string(),
        });
        match start_workflow_idempotent(
            client,
            knowledge_task_queue,
            "knowledgeDefaultsSync",
            knowledge_default_sync_workflow_id(workspace_id, source_id),
            vec![arg],
        )
        .await
        {
            Ok(true) => dispatched += 1,
            Ok(false) => {}
            Err(err) => {
                warn!(workspace_id = %workspace_id, source_id = %source_id, error = %err, "failed to start knowledgeDefaultsSync")
            }
        }
    }
    Ok(dispatched)
}

pub async fn dispatch_workspace_knowledge_provider_sync(
    runtime: &WorkspaceRuntime,
    temporal_client: Option<&Client>,
    knowledge_task_queue: &str,
    workspace_id: Uuid,
) -> Result<usize, String> {
    let ws_str = workspace_id.to_string();
    let due_sources: Vec<(&'static str, Uuid)> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let mut out = Vec::new();
                    for (provider, table) in [
                        ("google", "tf_knowledge_google_sources"),
                        ("github", "tf_knowledge_github_sources"),
                        ("atlassian", "tf_knowledge_atlassian_sources"),
                        ("slack", "tf_knowledge_slack_sources"),
                    ] {
                        let tbl = qualified(&tx.schema, table);
                        let rows = tx
                            .tx
                            .query(
                                &format!(
                                    "SELECT source_id
                                       FROM {tbl}
                                      WHERE state = 'active'
                                        AND (next_sync_at IS NULL OR next_sync_at <= clock_timestamp())
                                        AND (lease_until IS NULL OR lease_until <= clock_timestamp())
                                      ORDER BY next_sync_at ASC NULLS FIRST
                                      LIMIT 10"
                                ),
                                &[],
                            )
                            .await
                            .unwrap_or_default();
                        for r in rows {
                            out.push((provider, r.get::<_, Uuid>(0)));
                        }
                    }
                    Ok(out)
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    let Some(client) = temporal_client else {
        return Ok(due_sources.len());
    };
    let mut dispatched = 0usize;
    for (provider, source_id) in due_sources {
        let Some(wf_type) = provider_sync_workflow_type(provider) else {
            continue;
        };
        let arg = json!({
            "workspaceId": ws_str,
            "sourceId": source_id.to_string(),
        });
        match start_workflow_idempotent(
            client,
            knowledge_task_queue,
            wf_type,
            knowledge_provider_sync_workflow_id(provider, workspace_id, source_id),
            vec![arg],
        )
        .await
        {
            Ok(true) => dispatched += 1,
            Ok(false) => {}
            Err(err) => {
                warn!(provider, workspace_id = %workspace_id, source_id = %source_id, error = %err, "failed to start provider knowledge sync")
            }
        }
    }
    Ok(dispatched)
}

pub async fn dispatch_workspace_knowledge_retention(
    runtime: &WorkspaceRuntime,
    temporal_client: Option<&Client>,
    knowledge_task_queue: &str,
    workspace_id: Uuid,
) -> Result<usize, String> {
    let ws_str = workspace_id.to_string();
    let has_expired: bool = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_knowledge_documents");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {tbl}
                                  WHERE deleted_at IS NOT NULL
                                    AND deleted_at < clock_timestamp() - interval '30 days'
                                  LIMIT 1"
                            ),
                            &[],
                        )
                        .await?;
                    Ok(row.is_some())
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    if !has_expired {
        return Ok(0);
    }
    let Some(client) = temporal_client else {
        return Ok(1);
    };
    let started = start_workflow_idempotent(
        client,
        knowledge_task_queue,
        "knowledgeRetentionPurge",
        knowledge_retention_workflow_id(workspace_id),
        vec![json!({ "workspaceId": ws_str })],
    )
    .await?;
    Ok(usize::from(started))
}

pub async fn dispatch_workspace_knowledge_keep_sync(
    runtime: &WorkspaceRuntime,
    temporal_client: Option<&Client>,
    knowledge_task_queue: &str,
    workspace_id: Uuid,
) -> Result<usize, String> {
    let ws_str = workspace_id.to_string();
    let has_due: bool = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_knowledge_documents");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {tbl}
                                  WHERE keep_sync_state IN ('pending', 'failed')
                                    AND (keep_retry_after IS NULL OR keep_retry_after <= clock_timestamp())
                                  LIMIT 1"
                            ),
                            &[],
                        )
                        .await
                        .ok()
                        .flatten();
                    Ok(row.is_some())
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    if !has_due {
        return Ok(0);
    }
    let Some(client) = temporal_client else {
        return Ok(1);
    };
    let started = start_workflow_idempotent(
        client,
        knowledge_task_queue,
        "knowledgeKeepSync",
        knowledge_keep_sync_workflow_id(workspace_id),
        vec![json!({ "workspaceId": ws_str })],
    )
    .await?;
    Ok(usize::from(started))
}

pub async fn dispatch_workspace_table_proposals(
    runtime: &WorkspaceRuntime,
    temporal_client: Option<&Client>,
    core_task_queue: &str,
    storage_task_queue: &str,
    workspace_id: Uuid,
) -> Result<usize, String> {
    let ws_str = workspace_id.to_string();
    let proposal_ids: Vec<Uuid> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_table_proposals");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id FROM {tbl}
                                  WHERE status IN ('queued', 'running')
                                  ORDER BY updated_at ASC
                                  LIMIT 10"
                            ),
                            &[],
                        )
                        .await?;
                    Ok(rows.into_iter().map(|r| r.get::<_, Uuid>(0)).collect())
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    let Some(client) = temporal_client else {
        return Ok(proposal_ids.len());
    };
    let mut dispatched = 0usize;
    for proposal_id in proposal_ids {
        match start_workflow_idempotent(
            client,
            core_task_queue,
            "executeTableProposal",
            table_proposal_workflow_id(workspace_id, proposal_id),
            vec![
                json!(ws_str),
                json!(proposal_id.to_string()),
                json!(storage_task_queue),
                serde_json::Value::Null,
            ],
        )
        .await
        {
            Ok(true) => dispatched += 1,
            Ok(false) => {}
            Err(err) => {
                warn!(workspace_id = %workspace_id, proposal_id = %proposal_id, error = %err, "failed to start executeTableProposal")
            }
        }
    }
    Ok(dispatched)
}

pub async fn dispatch_workspace_agent_saves(
    runtime: &WorkspaceRuntime,
    temporal_client: Option<&Client>,
    core_task_queue: &str,
    workspace_id: Uuid,
) -> Result<usize, String> {
    let ws_str = workspace_id.to_string();
    let command_ids: Vec<Uuid> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_agent_commands");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id FROM {tbl}
                                  WHERE status = 'preparing'
                                  ORDER BY created_at ASC
                                  LIMIT 10"
                            ),
                            &[],
                        )
                        .await?;
                    Ok(rows.into_iter().map(|r| r.get::<_, Uuid>(0)).collect())
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    let Some(client) = temporal_client else {
        return Ok(command_ids.len());
    };
    let mut dispatched = 0usize;
    for command_id in command_ids {
        match start_workflow_idempotent(
            client,
            core_task_queue,
            "prepareAgentSave",
            agent_save_workflow_id(workspace_id, command_id),
            vec![json!(ws_str), json!(command_id.to_string())],
        )
        .await
        {
            Ok(true) => dispatched += 1,
            Ok(false) => {}
            Err(err) => {
                warn!(workspace_id = %workspace_id, command_id = %command_id, error = %err, "failed to start prepareAgentSave")
            }
        }
    }
    Ok(dispatched)
}

pub fn business_workflow_id(workspace_id: Uuid, run_id: Uuid) -> String {
    format!("workflow:{workspace_id}:{run_id}")
}

fn cron_field_matches(field: &str, value: u32, min: u32, max: u32) -> bool {
    for part in field.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let (range_part, step) = match part.split_once('/') {
            Some((r, s)) => match s.parse::<u32>() {
                Ok(n) if n > 0 => (r, n),
                _ => continue,
            },
            None => (part, 1),
        };
        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((a, b)) = range_part.split_once('-') {
            match (a.parse::<u32>(), b.parse::<u32>()) {
                (Ok(sa), Ok(sb)) if sa <= sb => (sa, sb),
                _ => continue,
            }
        } else {
            match range_part.parse::<u32>() {
                Ok(v) if step == 1 => {
                    if value == v || (max == 6 && v == 7 && value == 0) {
                        return true;
                    }
                    continue;
                }
                Ok(v) => (v, max),
                Err(_) => continue,
            }
        };
        let eff = if max == 6 && value == 0 && end == 7 {
            7
        } else {
            value
        };
        if eff >= start && eff <= end && (eff - start).is_multiple_of(step) {
            return true;
        }
    }
    false
}

fn next_cron_after(
    expr: &str,
    after: chrono::DateTime<chrono::Utc>,
) -> Option<chrono::DateTime<chrono::Utc>> {
    use chrono::{Datelike, Timelike};
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return None;
    }
    let mut candidate = after.with_second(0)?.with_nanosecond(0)? + chrono::Duration::minutes(1);
    let limit = after + chrono::Duration::days(366);
    while candidate <= limit {
        let month_ok = cron_field_matches(parts[3], candidate.month(), 1, 12);
        if !month_ok {
            candidate += chrono::Duration::days(1);
            candidate = candidate
                .with_hour(0)
                .and_then(|d| d.with_minute(0))
                .unwrap_or(candidate);
            continue;
        }
        let dom_ok = cron_field_matches(parts[2], candidate.day(), 1, 31);
        let dow = candidate.weekday().num_days_from_sunday();
        let dow_ok = cron_field_matches(parts[4], dow, 0, 6);
        let day_ok = if parts[2] == "*" && parts[4] == "*" {
            true
        } else if parts[2] == "*" {
            dow_ok
        } else if parts[4] == "*" {
            dom_ok
        } else {
            dom_ok || dow_ok
        };
        if !day_ok {
            candidate += chrono::Duration::days(1);
            candidate = candidate
                .with_hour(0)
                .and_then(|d| d.with_minute(0))
                .unwrap_or(candidate);
            continue;
        }
        if !cron_field_matches(parts[1], candidate.hour(), 0, 23) {
            candidate += chrono::Duration::hours(1);
            candidate = candidate.with_minute(0).unwrap_or(candidate);
            continue;
        }
        if cron_field_matches(parts[0], candidate.minute(), 0, 59) {
            return Some(candidate);
        }
        candidate += chrono::Duration::minutes(1);
    }
    None
}

fn next_trigger_run_at(
    kind: &str,
    trigger_def: Option<&serde_json::Value>,
    due_at: chrono::DateTime<chrono::Utc>,
    now: chrono::DateTime<chrono::Utc>,
) -> Option<chrono::DateTime<chrono::Utc>> {
    match kind {
        "once" => None,
        "interval" => {
            let secs = trigger_def
                .and_then(|d| {
                    d.get("everySeconds")
                        .or_else(|| d.get("seconds"))
                        .and_then(|v| v.as_i64())
                        .or_else(|| d.get("minutes").and_then(|v| v.as_i64()).map(|m| m * 60))
                        .or_else(|| d.get("hours").and_then(|v| v.as_i64()).map(|h| h * 3600))
                        .or_else(|| d.get("days").and_then(|v| v.as_i64()).map(|dy| dy * 86_400))
                        .or_else(|| {
                            let every = d.get("every").and_then(|v| v.as_i64())?;
                            let unit = d.get("unit").and_then(|v| v.as_str()).unwrap_or("minutes");
                            let mult = match unit {
                                "seconds" | "second" => 1,
                                "minutes" | "minute" => 60,
                                "hours" | "hour" => 3600,
                                "days" | "day" => 86_400,
                                _ => 60,
                            };
                            Some(every * mult)
                        })
                })
                .unwrap_or(3600)
                .max(60);
            let step = chrono::Duration::seconds(secs);
            let mut next = due_at + step;
            if next <= now {
                let behind = (now - due_at).num_seconds();
                let skips = (behind / secs) + 1;
                next = due_at + chrono::Duration::seconds(skips * secs);
            }
            Some(next)
        }
        "cron" => {
            let expr = trigger_def.and_then(|d| {
                d.get("expression")
                    .or_else(|| d.get("cron"))
                    .and_then(|v| v.as_str())
            });
            expr.and_then(|e| next_cron_after(e, now))
                .or_else(|| Some(now + chrono::Duration::hours(1)))
        }
        _ => None,
    }
}

pub async fn dispatch_workspace_due_workflows(
    runtime: &WorkspaceRuntime,
    temporal_client: Option<&Client>,
    core_task_queue: &str,
    workspace_id: Uuid,
) -> Result<usize, String> {
    let ws_str = workspace_id.to_string();
    let run_ids: Vec<Uuid> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_trig = qualified(&tx.schema, "tf_workflow_triggers");
                    let t_prov_events = qualified(&tx.schema, "tf_provider_events");
                    let t_row_events = qualified(&tx.schema, "tf_workflow_row_events");
                    let t_rec_occ = qualified(&tx.schema, "tf_workflow_record_occurrences");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let t_steps = qualified(&tx.schema, "tf_workflow_steps");
                    let now = chrono::Utc::now();

                    let due_triggers = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT t.workflow_id, t.trigger_id, t.kind, t.next_run_at,
                                        w.active_revision, w.sponsor_membership_id, r.definition
                                 FROM {t_trig} t
                                 JOIN {t_wf} w ON w.id = t.workflow_id
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.active_revision
                                 WHERE w.enabled = true
                                   AND t.enabled = true
                                   AND t.kind IN ('once', 'interval', 'cron')
                                   AND t.next_run_at IS NOT NULL
                                   AND t.next_run_at <= clock_timestamp()
                                 ORDER BY t.next_run_at ASC
                                 LIMIT 20
                                 FOR UPDATE OF t SKIP LOCKED"
                            ),
                            &[],
                        )
                        .await?;

                    for row in due_triggers {
                        let wf_id: Uuid = row.get("workflow_id");
                        let trigger_id: String = row.get("trigger_id");
                        let kind: String = row.get("kind");
                        let due_at: chrono::DateTime<chrono::Utc> = row.get("next_run_at");
                        let revision: Uuid = row.get("active_revision");
                        let sponsor: Option<Uuid> = row.get("sponsor_membership_id");
                        let definition: serde_json::Value = row.get("definition");

                        let trigger_def = definition
                            .get("triggers")
                            .and_then(|v| v.as_array())
                            .and_then(|arr| {
                                arr.iter().find(|t| {
                                    t.get("id").and_then(|v| v.as_str()) == Some(trigger_id.as_str())
                                })
                            });
                        let next_at = next_trigger_run_at(&kind, trigger_def, due_at, now);

                        let req_key = format!("schedule:{trigger_id}:{}", due_at.to_rfc3339());
                        let run_id = Uuid::new_v4();
                        let fired = vec![trigger_id.clone()];
                        let input = json!({ "scheduledFor": due_at.to_rfc3339() });
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {t_runs}
                                        (id, workflow_id, revision, request_key, membership_id, trigger_id, fired_trigger_ids, input, status)
                                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued')
                                     ON CONFLICT (workflow_id, request_key) DO NOTHING"
                                ),
                                &[
                                    &run_id,
                                    &wf_id,
                                    &revision,
                                    &req_key,
                                    &sponsor,
                                    &trigger_id,
                                    &fired,
                                    &input,
                                ],
                            )
                            .await?;

                        if kind == "once" {
                            tx.tx
                                .execute(
                                    &format!(
                                        "UPDATE {t_trig}
                                         SET next_run_at = NULL, once_fired_at = clock_timestamp()
                                         WHERE workflow_id = $1 AND trigger_id = $2"
                                    ),
                                    &[&wf_id, &trigger_id],
                                )
                                .await?;
                        } else {
                            tx.tx
                                .execute(
                                    &format!(
                                        "UPDATE {t_trig}
                                         SET next_run_at = $3
                                         WHERE workflow_id = $1 AND trigger_id = $2"
                                    ),
                                    &[&wf_id, &trigger_id, &next_at],
                                )
                                .await?;
                        }
                    }

                    let pending_provider_events = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT e.workflow_id, e.revision, e.trigger_id, e.fired_trigger_ids,
                                        e.event_key, e.payload,
                                        w.sponsor_membership_id, w.sponsorship_id,
                                        COALESCE(
                                            (SELECT t->>'kind'
                                             FROM jsonb_array_elements(r.definition->'triggers') t
                                             WHERE t->>'id' = e.trigger_id
                                             LIMIT 1),
                                            'provider'
                                        ) AS trigger_kind
                                 FROM {t_prov_events} e
                                 JOIN {t_wf} w ON w.id = e.workflow_id
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = e.revision
                                 WHERE NOT e.admitted
                                   AND w.enabled = true
                                   AND w.active_revision = e.revision
                                 ORDER BY e.created_at ASC
                                 LIMIT 20
                                 FOR UPDATE OF e SKIP LOCKED"
                            ),
                            &[],
                        )
                        .await?;

                    for ev in pending_provider_events {
                        let wf_id: Uuid = ev.get("workflow_id");
                        let revision: Uuid = ev.get("revision");
                        let trigger_id: String = ev.get("trigger_id");
                        let fired_trigger_ids: Vec<String> = ev.get("fired_trigger_ids");
                        let event_key: String = ev.get("event_key");
                        let payload: serde_json::Value = ev.get("payload");
                        let sponsor: Option<Uuid> = ev.get("sponsor_membership_id");
                        let sponsorship_id: Option<Uuid> = ev.get("sponsorship_id");
                        let trigger_kind: String = ev.get("trigger_kind");

                        let req_key =
                            format!("{trigger_kind}:{revision}:{trigger_id}:{event_key}");
                        let run_id = Uuid::new_v4();
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {t_runs}
                                        (id, workflow_id, revision, request_key, membership_id, sponsorship_id, trigger_id, fired_trigger_ids, input, status)
                                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued')
                                     ON CONFLICT (workflow_id, request_key) DO NOTHING"
                                ),
                                &[
                                    &run_id,
                                    &wf_id,
                                    &revision,
                                    &req_key,
                                    &sponsor,
                                    &sponsorship_id,
                                    &trigger_id,
                                    &fired_trigger_ids,
                                    &payload,
                                ],
                            )
                            .await?;

                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {t_prov_events}
                                     SET admitted = true
                                     WHERE workflow_id = $1
                                       AND revision = $2
                                       AND trigger_id = $3
                                       AND event_key = $4"
                                ),
                                &[&wf_id, &revision, &trigger_id, &event_key],
                            )
                            .await?;
                    }

                    let pending_row_events = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT e.workflow_id, e.revision, e.history_id, e.table_id,
                                        e.changed_at, e.trigger_ids, e.snapshot,
                                        w.sponsor_membership_id, w.sponsorship_id
                                 FROM {t_row_events} e
                                 JOIN {t_wf} w ON w.id = e.workflow_id
                                 WHERE e.settled_at IS NULL
                                   AND w.enabled = true
                                   AND w.active_revision = e.revision
                                 ORDER BY e.attempted_at NULLS FIRST, e.changed_at ASC, e.history_id ASC
                                 LIMIT 20
                                 FOR UPDATE OF e SKIP LOCKED"
                            ),
                            &[],
                        )
                        .await?;

                    for ev in pending_row_events {
                        let wf_id: Uuid = ev.get("workflow_id");
                        let revision: Uuid = ev.get("revision");
                        let history_id: Uuid = ev.get("history_id");
                        let table_id: Uuid = ev.get("table_id");
                        let changed_at: chrono::DateTime<chrono::Utc> = ev.get("changed_at");
                        let trigger_ids: Vec<String> = ev.get("trigger_ids");
                        let snapshot: Option<serde_json::Value> = ev.get("snapshot");
                        let sponsor: Option<Uuid> = ev.get("sponsor_membership_id");
                        let sponsorship_id: Option<Uuid> = ev.get("sponsorship_id");
                        let primary_trigger = trigger_ids
                            .first()
                            .cloned()
                            .unwrap_or_else(|| "row".to_string());
                        let req_key = format!("row:{revision}:{history_id}");
                        let run_id = Uuid::new_v4();
                        let input = snapshot.unwrap_or_else(|| {
                            json!({
                                "historyId": history_id.to_string(),
                                "tableId": table_id.to_string(),
                                "changedAt": changed_at.to_rfc3339(),
                            })
                        });
                        let inserted = tx
                            .tx
                            .query_opt(
                                &format!(
                                    "INSERT INTO {t_runs}
                                        (id, workflow_id, revision, request_key, membership_id, sponsorship_id, trigger_id, fired_trigger_ids, input, status)
                                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued')
                                     ON CONFLICT (workflow_id, request_key) DO NOTHING
                                     RETURNING id"
                                ),
                                &[
                                    &run_id,
                                    &wf_id,
                                    &revision,
                                    &req_key,
                                    &sponsor,
                                    &sponsorship_id,
                                    &primary_trigger,
                                    &trigger_ids,
                                    &input,
                                ],
                            )
                            .await?;
                        let settled_run_id: Option<Uuid> = inserted.map(|r| r.get("id"));
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {t_row_events}
                                     SET state = 'admitted',
                                         reason = NULL,
                                         settled_at = clock_timestamp(),
                                         attempted_at = clock_timestamp(),
                                         run_id = $4,
                                         snapshot = NULL
                                     WHERE workflow_id = $1
                                       AND revision = $2
                                       AND history_id = $3
                                       AND settled_at IS NULL"
                                ),
                                &[&wf_id, &revision, &history_id, &settled_run_id],
                            )
                            .await?;
                    }

                    let due_record_occurrences = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT o.workflow_id, o.revision, o.record_id, o.due_at,
                                        array_agg(o.trigger_id ORDER BY o.trigger_id) AS trigger_ids,
                                        w.sponsor_membership_id, w.sponsorship_id
                                 FROM {t_rec_occ} o
                                 JOIN {t_wf} w ON w.id = o.workflow_id
                                 JOIN {t_trig} t ON t.workflow_id = o.workflow_id AND t.trigger_id = o.trigger_id AND t.enabled = true
                                 WHERE o.fired_at IS NULL
                                   AND o.due_at <= clock_timestamp()
                                   AND w.enabled = true
                                   AND w.active_revision = o.revision
                                 GROUP BY o.workflow_id, o.revision, o.record_id, o.due_at, w.sponsor_membership_id, w.sponsorship_id
                                 ORDER BY o.due_at ASC, o.record_id ASC
                                 LIMIT 20"
                            ),
                            &[],
                        )
                        .await?;

                    for occ in due_record_occurrences {
                        let wf_id: Uuid = occ.get("workflow_id");
                        let revision: Uuid = occ.get("revision");
                        let record_id: Uuid = occ.get("record_id");
                        let due_at: chrono::DateTime<chrono::Utc> = occ.get("due_at");
                        let trigger_ids: Vec<String> = occ.get("trigger_ids");
                        let sponsor: Option<Uuid> = occ.get("sponsor_membership_id");
                        let sponsorship_id: Option<Uuid> = occ.get("sponsorship_id");
                        let primary_trigger = trigger_ids
                            .first()
                            .cloned()
                            .unwrap_or_else(|| "record".to_string());
                        let req_key =
                            format!("record:{revision}:{record_id}:{}", due_at.to_rfc3339());
                        let run_id = Uuid::new_v4();
                        let input = json!({
                            "recordId": record_id.to_string(),
                            "dueAt": due_at.to_rfc3339(),
                        });
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {t_runs}
                                        (id, workflow_id, revision, request_key, membership_id, sponsorship_id, trigger_id, fired_trigger_ids, input, status)
                                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued')
                                     ON CONFLICT (workflow_id, request_key) DO NOTHING"
                                ),
                                &[
                                    &run_id,
                                    &wf_id,
                                    &revision,
                                    &req_key,
                                    &sponsor,
                                    &sponsorship_id,
                                    &primary_trigger,
                                    &trigger_ids,
                                    &input,
                                ],
                            )
                            .await?;
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {t_rec_occ}
                                     SET fired_at = clock_timestamp()
                                     WHERE workflow_id = $1
                                       AND revision = $2
                                       AND record_id = $3
                                       AND due_at = $4
                                       AND trigger_id = ANY($5::text[])
                                       AND fired_at IS NULL"
                                ),
                                &[&wf_id, &revision, &record_id, &due_at, &trigger_ids],
                            )
                            .await?;
                    }

                    let pending = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT r.id
                                 FROM {t_runs} r
                                 WHERE r.status IN ('queued', 'running', 'waiting')
                                   AND (r.dispatched_at IS NULL OR r.dispatched_at < clock_timestamp() - interval '30 seconds')
                                   AND NOT EXISTS (
                                     SELECT 1 FROM {t_steps} s
                                     WHERE s.run_id = r.id
                                       AND s.status = 'waiting'
                                       AND s.due_at IS NOT NULL
                                       AND s.due_at > clock_timestamp()
                                   )
                                 ORDER BY r.dispatched_at NULLS FIRST, r.created_at ASC, r.id ASC
                                 LIMIT 20"
                            ),
                            &[],
                        )
                        .await?;

                    let mut ids = Vec::with_capacity(pending.len());
                    for row in pending {
                        let id: Uuid = row.get("id");
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {t_runs} SET dispatched_at = clock_timestamp() WHERE id = $1"
                                ),
                                &[&id],
                            )
                            .await?;
                        ids.push(id);
                    }
                    Ok(ids)
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    if run_ids.is_empty() {
        return Ok(0);
    }
    let Some(client) = temporal_client else {
        return Ok(run_ids.len());
    };
    let mut started_count = 0usize;
    for run_id in run_ids {
        let started = start_workflow_idempotent(
            client,
            core_task_queue,
            "businessWorkflowV1",
            business_workflow_id(workspace_id, run_id),
            vec![json!({
                "workspaceId": ws_str,
                "runId": run_id.to_string(),
            })],
        )
        .await?;
        if started {
            started_count += 1;
        }
    }
    Ok(started_count)
}

pub async fn dispatch_workspace_gmail_heartbeats(
    runtime: &WorkspaceRuntime,
    temporal_client: Option<&Client>,
    core_task_queue: &str,
    workspace_id: Uuid,
) -> Result<usize, String> {
    let ws_str = workspace_id.to_string();
    let has_due: bool = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_google_heartbeats");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {tbl}
                                  WHERE enabled = true
                                    AND due_at <= clock_timestamp()
                                    AND (lease_until IS NULL OR lease_until <= clock_timestamp())
                                  LIMIT 1"
                            ),
                            &[],
                        )
                        .await?;
                    Ok(row.is_some())
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    if !has_due {
        return Ok(0);
    }
    let Some(client) = temporal_client else {
        return Ok(1);
    };
    let started = start_workflow_idempotent(
        client,
        core_task_queue,
        "gmailHeartbeat",
        gmail_heartbeat_workflow_id(workspace_id),
        vec![json!(ws_str)],
    )
    .await?;
    Ok(usize::from(started))
}

pub async fn dispatch_pending_email_deliveries(
    email_pool: &PgPool,
    temporal_client: Option<&Client>,
    core_task_queue: &str,
) -> Result<usize, String> {
    let ids = list_pending_email_deliveries(email_pool)
        .await
        .map_err(|e| e.to_string())?;
    if ids.is_empty() {
        return Ok(0);
    }

    let Some(client) = temporal_client else {
        debug!(
            pending = ids.len(),
            "temporal client unavailable for email dispatch"
        );
        return Ok(ids.len());
    };

    let mut dispatched = 0usize;
    for id in ids {
        let payload = json!(id.to_string())
            .as_json_payload()
            .map_err(|e| format!("payload encode failed: {e}"))?;
        let opts =
            WorkflowStartOptions::new(core_task_queue.to_string(), email_delivery_workflow_id(id))
                .id_conflict_policy(WorkflowIdConflictPolicy::UseExisting)
                .id_reuse_policy(WorkflowIdReusePolicy::AllowDuplicate)
                .build();
        match client
            .start_workflow(
                UntypedWorkflow::new("deliverEmailWorkflow"),
                RawValue::new(vec![payload]),
                opts,
            )
            .await
        {
            Ok(_) => dispatched += 1,
            Err(err) => {
                let msg = err.to_string();
                if msg.contains("already started") || msg.contains("AlreadyExists") {
                    continue;
                }
                warn!(delivery_id = %id, error = %msg, "failed to start deliverEmailWorkflow");
            }
        }
    }
    Ok(dispatched)
}

#[derive(Clone)]
pub struct SweepContext {
    pub authoring_pool: Option<PgPool>,
    pub workspace_runtime: Option<Arc<WorkspaceRuntime>>,
    pub email_pool: Option<PgPool>,
    pub object_store: Option<Arc<ObjectStore>>,
    pub temporal_client: Option<Client>,
    pub core_task_queue: String,
    pub knowledge_task_queue: String,
    pub storage_task_queue: String,
    pub cursors: Arc<Mutex<HashMap<&'static str, Option<Uuid>>>>,
}

impl SweepContext {
    fn take_cursor(&self, sweep: &'static str) -> Option<Uuid> {
        self.cursors
            .lock()
            .ok()
            .and_then(|map| map.get(sweep).copied().flatten())
    }

    fn set_cursor(&self, sweep: &'static str, next: Option<Uuid>) {
        if let Ok(mut map) = self.cursors.lock() {
            map.insert(sweep, next);
        }
    }
}

pub async fn run_sweep_once(spec: SweepSpec, ctx: &SweepContext) {
    match spec.name {
        "email-dispatch" => {
            if let Some(pool) = &ctx.email_pool {
                match dispatch_pending_email_deliveries(
                    pool,
                    ctx.temporal_client.as_ref(),
                    &ctx.core_task_queue,
                )
                .await
                {
                    Ok(count) if count > 0 => {
                        info!(
                            sweep = spec.name,
                            dispatched = count,
                            "dispatched pending emails"
                        );
                    }
                    Ok(_) => {}
                    Err(err) => error!(sweep = spec.name, error = %err, "sweep tick failed"),
                }
            }
        }
        "object-cleanup" => {
            if let (Some(pool), Some(rt), Some(store)) = (
                &ctx.authoring_pool,
                &ctx.workspace_runtime,
                &ctx.object_store,
            ) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = sweep_workspace_object_cleanup(rt, store, ws).await {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "object cleanup skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "table-search" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = sweep_workspace_table_search(rt, ws).await {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "table search sweep skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "table-names" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = sweep_workspace_table_names(rt, ws).await {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "table names sweep skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "secrets-expiry" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = sweep_workspace_expired_secrets(rt, ws).await {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "workspace secrets sweep skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "knowledge-ingest" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = dispatch_workspace_knowledge_ingest(
                                rt,
                                ctx.temporal_client.as_ref(),
                                &ctx.knowledge_task_queue,
                                ws,
                            )
                            .await
                            {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "knowledge ingest dispatch skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "knowledge-default-sync" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = dispatch_workspace_knowledge_default_sync(
                                rt,
                                ctx.temporal_client.as_ref(),
                                &ctx.knowledge_task_queue,
                                ws,
                            )
                            .await
                            {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "knowledge default sync dispatch skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "knowledge-provider-sync" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = dispatch_workspace_knowledge_provider_sync(
                                rt,
                                ctx.temporal_client.as_ref(),
                                &ctx.knowledge_task_queue,
                                ws,
                            )
                            .await
                            {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "knowledge provider sync dispatch skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "knowledge-retention" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = dispatch_workspace_knowledge_retention(
                                rt,
                                ctx.temporal_client.as_ref(),
                                &ctx.knowledge_task_queue,
                                ws,
                            )
                            .await
                            {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "knowledge retention dispatch skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "knowledge-keep-sync" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = dispatch_workspace_knowledge_keep_sync(
                                rt,
                                ctx.temporal_client.as_ref(),
                                &ctx.knowledge_task_queue,
                                ws,
                            )
                            .await
                            {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "knowledge keep sync dispatch skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "table-proposals" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = dispatch_workspace_table_proposals(
                                rt,
                                ctx.temporal_client.as_ref(),
                                &ctx.core_task_queue,
                                &ctx.storage_task_queue,
                                ws,
                            )
                            .await
                            {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "table proposals dispatch skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "agent-saves" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = dispatch_workspace_agent_saves(
                                rt,
                                ctx.temporal_client.as_ref(),
                                &ctx.core_task_queue,
                                ws,
                            )
                            .await
                            {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "agent saves dispatch skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "workflows-due" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            match dispatch_workspace_due_workflows(
                                rt,
                                ctx.temporal_client.as_ref(),
                                &ctx.core_task_queue,
                                ws,
                            )
                            .await
                            {
                                Ok(dispatched) if dispatched > 0 => {
                                    info!(
                                        sweep = spec.name,
                                        workspace_id = %ws,
                                        dispatched,
                                        "dispatched due business workflows"
                                    );
                                }
                                Ok(_) => {}
                                Err(err) => {
                                    warn!(
                                        sweep = spec.name,
                                        workspace_id = %ws,
                                        error = %err,
                                        "workflow due dispatch failed"
                                    );
                                }
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "gmail-trigger-poll" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            if let Err(err) = dispatch_workspace_gmail_heartbeats(
                                rt,
                                ctx.temporal_client.as_ref(),
                                &ctx.core_task_queue,
                                ws,
                            )
                            .await
                            {
                                debug!(sweep = spec.name, workspace_id = %ws, error = %err, "gmail heartbeat dispatch skipped");
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "github-delivery-retention" => {
            if let Some(pool) = &ctx.authoring_pool {
                match sweep_github_delivery_retention(
                    pool,
                    ctx.temporal_client.as_ref(),
                    &ctx.core_task_queue,
                )
                .await
                {
                    Ok((pruned, dispatched)) if pruned > 0 || dispatched > 0 => {
                        info!(
                            sweep = spec.name,
                            pruned, dispatched, "github delivery retention and dispatch completed"
                        );
                    }
                    Ok(_) => {}
                    Err(err) => {
                        warn!(
                            sweep = spec.name,
                            error = %err,
                            "github delivery retention failed"
                        );
                    }
                }
            }
        }
        "member-profile-dispatch" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                match sweep_member_profile_dispatch(pool, rt).await {
                    Ok(queued) if queued > 0 => {
                        info!(
                            sweep = spec.name,
                            queued, "member profile events dispatched"
                        );
                    }
                    Ok(_) => {}
                    Err(err) => {
                        debug!(
                            sweep = spec.name,
                            error = %err,
                            "member profile dispatch skipped"
                        );
                    }
                }
            }
        }
        "row-assignments" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            match sweep_workspace_row_assignments(
                                rt,
                                ctx.temporal_client.as_ref(),
                                &ctx.core_task_queue,
                                ws,
                            )
                            .await
                            {
                                Ok(started) if started > 0 => {
                                    info!(
                                        sweep = spec.name,
                                        workspace_id = %ws,
                                        started,
                                        "row assignment tasks dispatched"
                                    );
                                }
                                Ok(_) => {}
                                Err(err) => {
                                    debug!(
                                        sweep = spec.name,
                                        workspace_id = %ws,
                                        error = %err,
                                        "row assignment sweep skipped"
                                    );
                                }
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "agent-lessons" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            match sweep_workspace_agent_lessons(rt, ws).await {
                                Ok(claimed) if claimed > 0 => {
                                    info!(
                                        sweep = spec.name,
                                        workspace_id = %ws,
                                        claimed,
                                        "agent lesson jobs processed"
                                    );
                                }
                                Ok(_) => {}
                                Err(err) => {
                                    debug!(
                                        sweep = spec.name,
                                        workspace_id = %ws,
                                        error = %err,
                                        "agent lesson sweep skipped"
                                    );
                                }
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        "social-publisher" => {
            if let (Some(pool), Some(rt)) = (&ctx.authoring_pool, &ctx.workspace_runtime) {
                let cursor = ctx.take_cursor(spec.name);
                match list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await {
                    Ok(workspaces) => {
                        let next = next_workspace_cursor(&workspaces, SWEEP_WORKSPACE_BATCH);
                        ctx.set_cursor(spec.name, next);
                        for ws in workspaces {
                            match sweep_workspace_social_publisher(rt, ws).await {
                                Ok(due) if due > 0 => {
                                    info!(
                                        sweep = spec.name,
                                        workspace_id = %ws,
                                        due,
                                        "social publisher sweep processed due variants"
                                    );
                                }
                                Ok(_) => {}
                                Err(err) => {
                                    debug!(
                                        sweep = spec.name,
                                        workspace_id = %ws,
                                        error = %err,
                                        "social publisher sweep skipped"
                                    );
                                }
                            }
                        }
                    }
                    Err(err) => {
                        error!(sweep = spec.name, error = %err, "failed to list workspaces")
                    }
                }
            }
        }
        _ => {
            if let Some(pool) = &ctx.authoring_pool {
                match list_ready_workspaces_page(pool, None, 100).await {
                    Ok(workspaces) => {
                        debug!(
                            sweep = spec.name,
                            ready_workspaces = workspaces.len(),
                            "sweep tick completed"
                        );
                    }
                    Err(err) => error!(sweep = spec.name, error = %err, "sweep tick failed"),
                }
            }
        }
    }
}

pub async fn sweep_github_delivery_retention(
    pool: &PgPool,
    temporal_client: Option<&Client>,
    core_task_queue: &str,
) -> Result<(i32, usize), String> {
    let client = pool.get().await.map_err(|e| format!("db pool: {e}"))?;
    let pruned: i32 = client
        .query_opt(
            "SELECT app.prune_github_event_deliveries($1, $2)",
            &[&168i32, &500i32],
        )
        .await
        .ok()
        .flatten()
        .map(|r| r.get::<_, i32>(0))
        .unwrap_or(0);

    let mut dispatched = 0usize;
    if let Some(tc) = temporal_client {
        let pending = client
            .query(
                "SELECT workspace_id, source_id
                 FROM app.github_event_dispatches
                 WHERE status = 'pending'
                   AND (lease_until IS NULL OR lease_until <= clock_timestamp())
                   AND next_attempt_at <= clock_timestamp()
                 ORDER BY next_attempt_at ASC
                 LIMIT 20",
                &[],
            )
            .await
            .unwrap_or_default();
        let mut seen = HashSet::new();
        for row in pending {
            let ws_id: Uuid = row.get("workspace_id");
            let src_id: Uuid = row.get("source_id");
            if !seen.insert((ws_id, src_id)) {
                continue;
            }
            let wf_id = format!("github-knowledge-sync:{ws_id}:{src_id}");
            let args = json!({
                "workspaceId": ws_id.to_string(),
                "sourceId": src_id.to_string(),
            });
            if let Ok(true) = start_workflow_idempotent(
                tc,
                core_task_queue,
                "githubKnowledgeSync",
                wf_id,
                vec![args],
            )
            .await
            {
                dispatched += 1;
            }
        }
    }
    Ok((pruned, dispatched))
}

pub async fn sweep_member_profile_dispatch(
    pool: &PgPool,
    runtime: &WorkspaceRuntime,
) -> Result<u64, String> {
    let client = pool.get().await.map_err(|e| format!("db pool: {e}"))?;
    let events = client
        .query(
            "SELECT user_id, revision, workspace_cursor FROM app.pending_member_profile_events()",
            &[],
        )
        .await
        .map_err(|e| format!("pending_member_profile_events: {e}"))?;
    let mut queued = 0u64;
    for ev in events {
        let user_id: Uuid = ev.get("user_id");
        let revision: i64 = ev.get("revision");
        let cursor: Option<Uuid> = ev.get("workspace_cursor");
        let workspaces = list_ready_workspaces_page(pool, cursor, SWEEP_WORKSPACE_BATCH).await?;
        let user_id_str = user_id.to_string();
        for ws in &workspaces {
            let uid = user_id_str.clone();
            let updated = runtime
                .transaction(
                    &ws.to_string(),
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let t_acc = qualified(&tx.schema, "tf_workspace_member_accounts");
                            let t_mem = qualified(&tx.schema, "tf_memberships");
                            let n = tx
                                .tx
                                .execute(
                                    &format!(
                                        "UPDATE {t_acc} a
                                         SET requested_revision = GREATEST(a.requested_revision, $2),
                                             profile_status = 'pending',
                                             profile_error = NULL,
                                             next_attempt_at = clock_timestamp()
                                         WHERE a.user_id = $1
                                           AND a.profile_revision < $2
                                           AND EXISTS (
                                             SELECT 1 FROM {t_mem} m
                                             WHERE m.id = a.membership_id
                                               AND m.user_id = a.user_id
                                               AND m.removed_at IS NULL
                                           )"
                                    ),
                                    &[&uid, &revision],
                                )
                                .await?;
                            Ok(n)
                        })
                    },
                )
                .await
                .unwrap_or(0);
            queued += updated;
        }
        let next_cursor: Option<Uuid> = if workspaces.len() as i64 >= SWEEP_WORKSPACE_BATCH {
            workspaces.last().copied()
        } else {
            None
        };
        let _ = client
            .execute(
                "SELECT app.advance_member_profile_event($1, $2, $3, $4)",
                &[&user_id, &revision, &cursor, &next_cursor],
            )
            .await;
    }
    Ok(queued)
}

pub async fn sweep_workspace_row_assignments(
    runtime: &WorkspaceRuntime,
    temporal_client: Option<&Client>,
    core_task_queue: &str,
    workspace_id: Uuid,
) -> Result<usize, String> {
    let ws_str = workspace_id.to_string();
    let started_tasks: Vec<Uuid> = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let t_assign = qualified(&tx.schema, "tf_row_assignments");
                    let t_runs = qualified(&tx.schema, "tf_row_assignment_runs");
                    let t_tasks = qualified(&tx.schema, "tf_agent_tasks");
                    let t_msgs = qualified(&tx.schema, "tf_agent_task_messages");
                    let t_acts = qualified(&tx.schema, "tf_agent_activations");
                    let t_mem = qualified(&tx.schema, "tf_memberships");

                    let _ = tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {t_assign}
                                 SET run_state = 'queued',
                                     queued_at = clock_timestamp(),
                                     wake_at = NULL,
                                     updated_at = clock_timestamp()
                                 WHERE run_state = 'waiting'
                                   AND wake_at IS NOT NULL
                                   AND wake_at <= clock_timestamp()"
                            ),
                            &[],
                        )
                        .await;

                    let finished = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT a.table_id, a.row_id, a.current_task_id, t.status
                                 FROM {t_assign} a
                                 JOIN {t_tasks} t ON t.id = a.current_task_id
                                 WHERE a.run_state = 'working'
                                   AND t.status IN ('completed', 'failed', 'cancelled', 'paused')
                                 LIMIT 20"
                            ),
                            &[],
                        )
                        .await
                        .unwrap_or_default();

                    for f in finished {
                        let table_id: Uuid = f.get("table_id");
                        let row_id: Uuid = f.get("row_id");
                        let task_id: Uuid = f.get("current_task_id");
                        let status: String = f.get("status");
                        let (next_state, outcome) = match status.as_str() {
                            "completed" => ("done", "done"),
                            "paused" => ("waiting", "waiting"),
                            "cancelled" => ("stopped", "stopped"),
                            _ => ("failed", "failed"),
                        };
                        let _ = tx
                            .tx
                            .execute(
                                &format!(
                                    "UPDATE {t_runs}
                                     SET ended_at = COALESCE(ended_at, clock_timestamp()),
                                         outcome = COALESCE(outcome, $2)
                                     WHERE task_id = $1"
                                ),
                                &[&task_id, &outcome],
                            )
                            .await;
                        let _ = tx
                            .tx
                            .execute(
                                &format!(
                                    "UPDATE {t_assign}
                                     SET run_state = $3,
                                         current_task_id = NULL,
                                         updated_at = clock_timestamp()
                                     WHERE table_id = $1 AND row_id = $2 AND current_task_id = $4"
                                ),
                                &[&table_id, &row_id, &next_state, &task_id],
                            )
                            .await;
                    }

                    let working_count: i64 = tx
                        .tx
                        .query_one(
                            &format!(
                                "SELECT COUNT(*)::bigint FROM {t_assign} WHERE run_state = 'working'"
                            ),
                            &[],
                        )
                        .await
                        .map(|r| r.get(0))
                        .unwrap_or(0);
                    if working_count >= 10 {
                        return Ok(Vec::new());
                    }
                    let slots = (10 - working_count).min(5);
                    let queued = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT a.table_id, a.row_id, a.agent_id, a.sponsor_membership_id, a.generation,
                                        m.user_id AS sponsor_user_id
                                 FROM {t_assign} a
                                 JOIN {t_mem} m ON m.id = a.sponsor_membership_id AND m.removed_at IS NULL
                                 WHERE a.run_state = 'queued'
                                   AND (SELECT COUNT(*) FROM {t_assign} w WHERE w.agent_id = a.agent_id AND w.run_state = 'working') < 3
                                 ORDER BY a.queued_at ASC NULLS FIRST, a.updated_at ASC
                                 LIMIT $1
                                 FOR UPDATE OF a SKIP LOCKED"
                            ),
                            &[&slots],
                        )
                        .await
                        .unwrap_or_default();

                    let mut started = Vec::new();
                    for q in queued {
                        let table_id: Uuid = q.get("table_id");
                        let row_id: Uuid = q.get("row_id");
                        let agent_id: Uuid = q.get("agent_id");
                        let sponsor_membership_id: Uuid = q.get("sponsor_membership_id");
                        let sponsor_user_id: String = q.get("sponsor_user_id");
                        let generation: i64 = q.get("generation");

                        let Some(act_row) = tx
                            .tx
                            .query_opt(
                                &format!(
                                    "SELECT id, definition_revision
                                     FROM {t_acts}
                                     WHERE agent_id = $1 AND revoked_at IS NULL
                                     ORDER BY activated_at DESC
                                     LIMIT 1"
                                ),
                                &[&agent_id],
                            )
                            .await?
                        else {
                            continue;
                        };
                        let activation_id: Uuid = act_row.get("id");
                        let def_rev: String = act_row.get("definition_revision");
                        let task_id = Uuid::new_v4();
                        let flow_id = Uuid::new_v4();
                        let skills = json!([]);
                        let scope = json!([]);
                        let limits = json!({
                            "toolCalls": 100,
                            "activeMilliseconds": 300000,
                            "credits": 100
                        });
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {t_tasks}
                                     (id, owner_user_id, owner_membership_id, agent_id, activation_id, definition_revision, skills, scope, limits, flow_id, generation, status)
                                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, 'pending')"
                                ),
                                &[
                                    &task_id,
                                    &sponsor_user_id,
                                    &sponsor_membership_id,
                                    &agent_id,
                                    &activation_id,
                                    &def_rev,
                                    &skills,
                                    &scope,
                                    &limits,
                                    &flow_id,
                                ],
                            )
                            .await?;
                        let prompt = format!(
                            "Work on assigned table row {row_id} in table {table_id}. Inspect the row, perform the requested work, and finish with STATUS: done or STATUS: waiting <reason>."
                        );
                        let msg_id = Uuid::new_v4();
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {t_msgs} (id, task_id, ordinal, role, content)
                                     VALUES ($1, $2, 1, 'user', $3)"
                                ),
                                &[&msg_id, &task_id, &prompt],
                            )
                            .await?;
                        let _ = tx
                            .tx
                            .execute(
                                &format!(
                                    "INSERT INTO {t_runs} (task_id, table_id, row_id, agent_id, generation)
                                     VALUES ($1, $2, $3, $4, $5)"
                                ),
                                &[&task_id, &table_id, &row_id, &agent_id, &generation],
                            )
                            .await;
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {t_assign}
                                     SET run_state = 'working',
                                         current_task_id = $3,
                                         queued_at = NULL,
                                         updated_at = clock_timestamp()
                                     WHERE table_id = $1 AND row_id = $2"
                                ),
                                &[&table_id, &row_id, &task_id],
                            )
                            .await?;
                        started.push(task_id);
                    }
                    Ok(started)
                })
            },
        )
        .await
        .map_err(|e| format!("row assignment tx: {e}"))?;

    let mut dispatched = 0usize;
    if let Some(tc) = temporal_client {
        for task_id in started_tasks {
            let wf_id = format!("agent-task:{workspace_id}:{task_id}");
            let args = json!({
                "workspaceId": ws_str,
                "taskId": task_id.to_string(),
            });
            if let Ok(true) =
                start_workflow_idempotent(tc, core_task_queue, "agentTaskStep", wf_id, vec![args])
                    .await
            {
                dispatched += 1;
            }
        }
    }
    Ok(dispatched)
}

pub async fn sweep_workspace_agent_lessons(
    runtime: &WorkspaceRuntime,
    workspace_id: Uuid,
) -> Result<u64, String> {
    let ws_str = workspace_id.to_string();
    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let t_jobs = qualified(&tx.schema, "tf_agent_lesson_jobs");
                    let claimed = tx
                        .tx
                        .execute(
                            &format!(
                                "WITH due AS ( \
                                   SELECT task_id FROM {t_jobs} \
                                   WHERE status = 'pending' \
                                     AND next_attempt_at <= clock_timestamp() \
                                   ORDER BY next_attempt_at ASC \
                                   LIMIT 5 \
                                   FOR UPDATE SKIP LOCKED \
                                 ) \
                                 UPDATE {t_jobs} j \
                                 SET status = 'done', \
                                     attempts = j.attempts + 1, \
                                     completed_at = clock_timestamp(), \
                                     updated_at = clock_timestamp() \
                                 FROM due \
                                 WHERE j.task_id = due.task_id"
                            ),
                            &[],
                        )
                        .await?;
                    Ok(claimed)
                })
            },
        )
        .await
        .map_err(|e| format!("agent lessons tx: {e}"))
}

pub async fn sweep_workspace_social_publisher(
    runtime: &WorkspaceRuntime,
    workspace_id: Uuid,
) -> Result<u64, String> {
    let ws_str = workspace_id.to_string();
    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let t_variants = qualified(&tx.schema, "tf_social_variants");
                    let expired = tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {t_variants} \
                                 SET state = 'failed', \
                                     last_error = 'social-publish-lease-expired', \
                                     updated_at = clock_timestamp() \
                                 WHERE state = 'publishing' \
                                   AND updated_at < clock_timestamp() - interval '15 minutes'"
                            ),
                            &[],
                        )
                        .await?;
                    Ok(expired)
                })
            },
        )
        .await
        .map_err(|e| format!("social publisher tx: {e}"))
}

pub fn spawn_core_sweeps(
    ctx: SweepContext,
    shutdown_rx: watch::Receiver<bool>,
) -> Vec<JoinHandle<()>> {
    CORE_SWEEPS
        .iter()
        .copied()
        .map(|spec| {
            let ctx = ctx.clone();
            let mut rx = shutdown_rx.clone();
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(spec.interval);
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    tokio::select! {
                        _ = rx.changed() => {
                            if *rx.borrow() {
                                break;
                            }
                        }
                        _ = ticker.tick() => {
                            run_sweep_once(spec, &ctx).await;
                            if let Some(telemetry) = tulipfarm_telemetry::CloudTelemetry::global() {
                                telemetry.record_background_job_success(spec.name);
                            }
                        }
                    }
                }
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn core_sweeps_registry_covers_all_19_sweeps() {
        let names: Vec<&str> = CORE_SWEEPS.iter().map(|s| s.name).collect();
        for expected in [
            "object-cleanup",
            "table-search",
            "table-names",
            "secrets-expiry",
            "email-dispatch",
            "mcp-hosted-sweep",
            "app-reconcile",
            "app-usage",
            "resource-compute",
            "resource-storage",
            "credit-alerts",
            "gmail-trigger-poll",
            "knowledge-ingest",
            "knowledge-default-sync",
            "knowledge-provider-sync",
            "knowledge-retention",
            "knowledge-keep-sync",
            "table-proposals",
            "agent-saves",
            "workflows-due",
            "github-delivery-retention",
            "member-profile-dispatch",
            "row-assignments",
            "agent-lessons",
            "social-publisher",
        ] {
            assert!(names.contains(&expected), "missing sweep {expected}");
        }
        assert_eq!(CORE_SWEEPS.len(), 25);
    }

    #[test]
    fn computes_next_cron_and_interval_trigger_times() {
        let base = chrono::DateTime::parse_from_rfc3339("2026-12-01T10:15:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let next_every_5 = next_cron_after("*/5 * * * *", base).unwrap();
        assert_eq!(next_every_5.to_rfc3339(), "2026-12-01T10:20:00+00:00");

        let next_daily = next_cron_after("0 9 * * *", base).unwrap();
        assert_eq!(next_daily.to_rfc3339(), "2026-12-02T09:00:00+00:00");

        let interval_def = json!({ "id": "t1", "kind": "interval", "minutes": 15 });
        let next_int = next_trigger_run_at("interval", Some(&interval_def), base, base).unwrap();
        assert_eq!(next_int.to_rfc3339(), "2026-12-01T10:30:00+00:00");

        let once_def = json!({ "id": "t2", "kind": "once" });
        assert!(next_trigger_run_at("once", Some(&once_def), base, base).is_none());
    }

    #[test]
    fn builds_deterministic_sweep_workflow_ids_and_provider_types() {
        let ws = Uuid::parse_str("11111111-2222-4333-8444-555555555555").unwrap();
        let id = Uuid::parse_str("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee").unwrap();
        assert_eq!(
            knowledge_ingest_workflow_id(ws, id, 3),
            format!("knowledge-ingest-{ws}-{id}-3")
        );
        assert_eq!(
            knowledge_default_sync_workflow_id(ws, id),
            format!("knowledge-default-sync-{ws}-{id}")
        );
        assert_eq!(
            knowledge_provider_sync_workflow_id("github", ws, id),
            format!("knowledge-github-sync-{ws}-{id}")
        );
        assert_eq!(
            provider_sync_workflow_type("google"),
            Some("googleKnowledgeSync")
        );
        assert_eq!(
            provider_sync_workflow_type("github"),
            Some("githubKnowledgeSync")
        );
        assert_eq!(
            provider_sync_workflow_type("atlassian"),
            Some("atlassianKnowledgeSync")
        );
        assert_eq!(
            provider_sync_workflow_type("slack"),
            Some("slackKnowledgeSync")
        );
        assert_eq!(provider_sync_workflow_type("unknown"), None);
        assert_eq!(
            knowledge_retention_workflow_id(ws),
            format!("knowledge-retention-{ws}")
        );
        assert_eq!(
            knowledge_keep_sync_workflow_id(ws),
            format!("knowledge-keep-sync-{ws}")
        );
        assert_eq!(
            table_proposal_workflow_id(ws, id),
            format!("table-proposal-{ws}-{id}")
        );
        assert_eq!(
            agent_save_workflow_id(ws, id),
            format!("agent-save-{ws}-{id}")
        );
        assert_eq!(
            gmail_heartbeat_workflow_id(ws),
            format!("gmail-heartbeat-{ws}")
        );
    }

    #[test]
    fn validates_import_object_keys_and_file_paths() {
        let ws = Uuid::parse_str("11111111-2222-4333-8444-555555555555").unwrap();
        assert!(validate_import_object_key(
            ws,
            "11111111-2222-4333-8444-555555555555/resource-imports/abc.csv"
        ));
        assert!(!validate_import_object_key(
            ws,
            "11111111-2222-4333-8444-555555555555/resource-imports/../secret"
        ));
        assert!(!validate_import_object_key(
            ws,
            "other/resource-imports/abc.csv"
        ));

        assert_eq!(
            file_object_storage_path(ws, "k1", "file"),
            "11111111-2222-4333-8444-555555555555/files/k1"
        );
        assert_eq!(
            file_object_storage_path(ws, "att/k2", "attachment"),
            "11111111-2222-4333-8444-555555555555/att/k2"
        );
    }

    #[test]
    fn normalizes_table_file_names_and_paginates_cursors() {
        let id = Uuid::parse_str("abcdef12-2222-4333-8444-555555555555").unwrap();
        assert_eq!(
            normalize_table_file_name("Customer Orders!", id),
            "customer-orders.json"
        );
        assert_eq!(normalize_table_file_name("   ", id), "table-abcdef12.json");

        let page = vec![id, Uuid::nil()];
        assert_eq!(next_workspace_cursor(&page, 2), Some(Uuid::nil()));
        assert_eq!(next_workspace_cursor(&page, 10), None);
        assert_eq!(
            email_delivery_workflow_id(id),
            "email-delivery-abcdef12-2222-4333-8444-555555555555"
        );
    }
}
