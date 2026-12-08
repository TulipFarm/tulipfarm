use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio_postgres::Transaction;

use crate::error::WorkspaceStorageError;
use crate::names::{escape_identifier, qualified, workspace_names};

include!(concat!(env!("OUT_DIR"), "/embedded_migrations.rs"));

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Migration {
    pub name: String,
    pub sql: String,
    pub checksum: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct MigrationReceipt {
    name: String,
    checksum: String,
}

pub fn embedded_common_migrations() -> Vec<Migration> {
    EMBEDDED_COMMON_MIGRATIONS
        .iter()
        .map(|(_, name, sql)| {
            let checksum = hex::encode(Sha256::digest(sql.as_bytes()));
            Migration {
                name: (*name).to_owned(),
                sql: (*sql).to_owned(),
                checksum,
            }
        })
        .collect()
}

pub fn validate_migrations(migrations: &[Migration]) -> Result<(), WorkspaceStorageError> {
    let mut previous = String::new();
    for item in migrations {
        if item.name.len() < 9 || !item.name.ends_with(".sql") {
            return Err(WorkspaceStorageError::MigrationDrift(format!(
                "Invalid migration filename: {}",
                item.name
            )));
        }
        let prefix = &item.name[..4];
        if !prefix.bytes().all(|b| b.is_ascii_digit()) || prefix <= previous.as_str() {
            return Err(WorkspaceStorageError::MigrationDrift(
                "Applied migration history differs from the supplied stream".to_owned(),
            ));
        }
        let actual = hex::encode(Sha256::digest(item.sql.as_bytes()));
        if actual != item.checksum {
            return Err(WorkspaceStorageError::MigrationDrift(
                "Applied migration history differs from the supplied stream".to_owned(),
            ));
        }
        previous = prefix.to_owned();
    }
    Ok(())
}

pub fn migration_target(migrations: &[Migration]) -> Result<String, WorkspaceStorageError> {
    validate_migrations(migrations)?;
    let pairs: Vec<[&str; 2]> = migrations
        .iter()
        .map(|m| [m.name.as_str(), m.checksum.as_str()])
        .collect();
    let payload = serde_json::to_string(&pairs)
        .map_err(|e| WorkspaceStorageError::Config(format!("failed to serialize target: {e}")))?;
    Ok(hex::encode(Sha256::digest(payload.as_bytes())))
}

pub async fn lock_workspace_migration(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<(), WorkspaceStorageError> {
    let names = workspace_names(workspace_id)?;
    tx.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 734129))",
        &[&names.workspace_id],
    )
    .await?;
    Ok(())
}

async fn initialize_rollout_tables(tx: &Transaction<'_>) -> Result<(), WorkspaceStorageError> {
    tx.batch_execute(
        "CREATE SCHEMA IF NOT EXISTS database_management;
         REVOKE ALL ON SCHEMA database_management FROM PUBLIC;
         CREATE TABLE IF NOT EXISTS database_management.common_target (
           id integer PRIMARY KEY CHECK (id = 1), target text NOT NULL, stream jsonb NOT NULL
         );
         CREATE TABLE IF NOT EXISTS database_management.common_rollouts (
           target text NOT NULL, workspace_id uuid NOT NULL,
           status text NOT NULL CHECK (status IN ('pending', 'applied', 'failed', 'blocked')),
           error_code text, attempts integer NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now(),
           PRIMARY KEY (target, workspace_id)
         );",
    )
    .await?;
    Ok(())
}

pub async fn lock_rollout_target(
    tx: &Transaction<'_>,
    migrations: &[Migration],
    publish: bool,
) -> Result<String, WorkspaceStorageError> {
    let target = migration_target(migrations)?;
    tx.execute("SELECT pg_advisory_xact_lock(734129, 0)", &[])
        .await?;
    initialize_rollout_tables(tx).await?;
    let existing = tx
        .query_opt(
            "SELECT target, stream FROM database_management.common_target WHERE id = 1",
            &[],
        )
        .await?;
    if let Some(row) = existing {
        let current_target: String = row.try_get("target")?;
        let stream_val: serde_json::Value = row.try_get("stream")?;
        let current_stream: Vec<MigrationReceipt> = serde_json::from_value(stream_val)
            .map_err(|e| WorkspaceStorageError::MigrationDrift(e.to_string()))?;
        if current_target != target {
            if !publish {
                return Err(WorkspaceStorageError::StaleRolloutTarget(
                    "The supplied common stream is not the current rollout target".to_owned(),
                ));
            }
            for (index, prior) in current_stream.iter().enumerate() {
                let Some(next) = migrations.get(index) else {
                    return Err(WorkspaceStorageError::MigrationDrift(
                        "Applied migration history differs from the supplied stream".to_owned(),
                    ));
                };
                if next.name != prior.name || next.checksum != prior.checksum {
                    return Err(WorkspaceStorageError::MigrationDrift(
                        "Applied migration history differs from the supplied stream".to_owned(),
                    ));
                }
            }
        }
    }
    let stream_json: Vec<MigrationReceipt> = migrations
        .iter()
        .map(|m| MigrationReceipt {
            name: m.name.clone(),
            checksum: m.checksum.clone(),
        })
        .collect();
    let stream_value = serde_json::to_value(&stream_json)
        .map_err(|e| WorkspaceStorageError::Config(e.to_string()))?;
    tx.execute(
        "INSERT INTO database_management.common_target (id, target, stream) VALUES (1, $1, $2) \
         ON CONFLICT (id) DO UPDATE SET target = EXCLUDED.target, stream = EXCLUDED.stream",
        &[&target, &stream_value],
    )
    .await?;
    Ok(target)
}

pub async fn assert_published_target(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<(), WorkspaceStorageError> {
    let names = workspace_names(workspace_id)?;
    tx.execute("SELECT pg_advisory_xact_lock_shared(734129, 0)", &[])
        .await?;
    let published_row = tx
        .query_opt(
            "SELECT stream FROM database_management.common_target WHERE id = 1",
            &[],
        )
        .await?
        .ok_or_else(|| {
            WorkspaceStorageError::StaleRolloutTarget("No published rollout target".to_owned())
        })?;
    let published: Vec<MigrationReceipt> = serde_json::from_value(published_row.try_get("stream")?)
        .map_err(|e| WorkspaceStorageError::StaleRolloutTarget(e.to_string()))?;
    let installed_rows = tx
        .query(
            &format!(
                "SELECT name, checksum FROM {} ORDER BY name",
                qualified(&names.schema, "tf_common_migrations")
            ),
            &[],
        )
        .await?;
    let mut installed = Vec::with_capacity(installed_rows.len());
    for row in installed_rows {
        installed.push(MigrationReceipt {
            name: row.try_get("name")?,
            checksum: row.try_get("checksum")?,
        });
    }
    if installed != published {
        return Err(WorkspaceStorageError::StaleRolloutTarget(
            "The supplied common stream is not the current rollout target".to_owned(),
        ));
    }
    Ok(())
}

pub async fn apply_common_migrations(
    tx: &Transaction<'_>,
    workspace_id: &str,
    migrations: &[Migration],
) -> Result<usize, WorkspaceStorageError> {
    validate_migrations(migrations)?;
    let names = workspace_names(workspace_id)?;
    lock_workspace_migration(tx, workspace_id).await?;
    let authorization_lock = qualified(&names.schema, "tf_authorization_lock");
    let authorized = tx
        .query_one(
            "SELECT to_regclass($1)::text AS relation",
            &[&authorization_lock],
        )
        .await?
        .try_get::<_, Option<String>>("relation")?
        .is_some();
    if authorized {
        tx.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 518204))",
            &[&names.schema],
        )
        .await?;
    }
    let ledger = qualified(&names.schema, "tf_common_migrations");
    tx.execute(
        &format!(
            "CREATE TABLE IF NOT EXISTS {ledger} (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())"
        ),
        &[],
    )
    .await?;
    tx.execute(
        &format!("LOCK TABLE {ledger} IN ACCESS EXCLUSIVE MODE"),
        &[],
    )
    .await?;
    if authorized {
        tx.execute(
            &format!("SELECT id FROM {authorization_lock} WHERE id = 1 FOR UPDATE"),
            &[],
        )
        .await?;
    }

    let installed_rows = tx
        .query(
            &format!("SELECT name, checksum FROM {ledger} ORDER BY name"),
            &[],
        )
        .await?;
    for (index, row) in installed_rows.iter().enumerate() {
        let name: String = row.try_get("name")?;
        let checksum: String = row.try_get("checksum")?;
        let Some(migration) = migrations.get(index) else {
            return Err(WorkspaceStorageError::MigrationDrift(
                "Applied migration history differs from the supplied stream".to_owned(),
            ));
        };
        if migration.name != name || migration.checksum != checksum {
            return Err(WorkspaceStorageError::MigrationDrift(
                "Applied migration history differs from the supplied stream".to_owned(),
            ));
        }
    }

    if !installed_rows.is_empty() && installed_rows.len() < migrations.len() {
        let pending = tx
            .query_opt(
                &format!(
                    "SELECT 1 FROM {} WHERE status = 'preparing' \
                     UNION ALL SELECT 1 FROM {} WHERE status NOT IN ('applied', 'rejected', 'superseded') LIMIT 1",
                    qualified(&names.schema, "tf_authoring_commands"),
                    qualified(&names.schema, "tf_migration_jobs"),
                ),
                &[],
            )
            .await?;
        if pending.is_some() {
            return Err(WorkspaceStorageError::Lifecycle(
                "Common upgrade refused because unfinished table work must drain first".to_owned(),
            ));
        }
        let executions = qualified(&names.schema, "tf_table_executions");
        let has_execs = tx
            .query_one("SELECT to_regclass($1)::text AS relation", &[&executions])
            .await?
            .try_get::<_, Option<String>>("relation")?
            .is_some();
        if has_execs {
            let active = tx
                .query_opt(
                    &format!(
                        "SELECT 1 FROM {executions} WHERE phase IN ('publishing','copying','reconciling') LIMIT 1"
                    ),
                    &[],
                )
                .await?;
            if active.is_some() {
                return Err(WorkspaceStorageError::Lifecycle(
                    "Common upgrade refused because unfinished table work must drain first"
                        .to_owned(),
                ));
            }
        }
    }

    for migration in &migrations[installed_rows.len()..] {
        let rendered = render_migration_sql(&migration.sql, &names);
        tx.batch_execute(&rendered).await?;
        tx.execute(
            &format!("INSERT INTO {ledger} (name, checksum) VALUES ($1, $2)"),
            &[&migration.name, &migration.checksum],
        )
        .await?;
    }
    Ok(migrations.len())
}

fn render_migration_sql(sql: &str, names: &crate::names::WorkspaceNames) -> String {
    sql.replace("{{workspaceId}}", &escape_identifier(&names.workspace_id))
        .replace("{{schema}}", &escape_identifier(&names.schema))
        .replace("{{runtime}}", &escape_identifier(&names.runtime))
        .replace("{{migration}}", &escape_identifier(&names.migration))
        .replace("{{confirmation}}", &escape_identifier(&names.confirmation))
        .replace("{{customOwner}}", &escape_identifier(&names.custom_owner))
}

#[cfg(test)]
mod tests {
    use super::EMBEDDED_COMMON_MIGRATIONS;
    use tulipfarm_db::COMMON_COMPATIBILITY_MAX;

    #[test]
    fn common_compatibility_max_matches_embedded_migrations() {
        assert_eq!(
            i32::try_from(EMBEDDED_COMMON_MIGRATIONS.len()),
            Ok(COMMON_COMPATIBILITY_MAX)
        );
    }
}
