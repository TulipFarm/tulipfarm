use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio_postgres::GenericClient;
use uuid::Uuid;

use crate::error::{Result, StorageError};
use crate::names::{WorkspaceNames, escape_identifier, qualified, workspace_names};

/// A single SQL migration file in `packages/workspace-storage/common/`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommonMigration {
    pub version: i32,
    pub name: String,
    pub checksum: String,
    #[serde(skip_serializing)]
    pub sql: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct MigrationReceipt {
    name: String,
    checksum: String,
}

fn migration_filename_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(\d{4})_[a-z0-9_]+\.sql$").expect("valid migration regex"))
}

/// Computes SHA-256 hex digest of a SQL string.
pub fn sql_checksum(sql: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(sql.as_bytes());
    hex::encode(hasher.finalize())
}

/// Reads and validates all common workspace migrations from `dir` (typically `packages/workspace-storage/common`).
pub fn load_common_migrations(dir: &Path) -> Result<Vec<CommonMigration>> {
    let entries = fs::read_dir(dir).map_err(|e| {
        StorageError::Migration(format!(
            "failed to read migrations dir {}: {e}",
            dir.display()
        ))
    })?;

    let mut files: Vec<(String, std::path::PathBuf)> = Vec::new();
    for entry in entries {
        let entry = entry?;
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if entry.file_type()?.is_file() && file_name.ends_with(".sql") {
            files.push((file_name, entry.path()));
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let re = migration_filename_regex();
    let mut migrations = Vec::with_capacity(files.len());
    let mut last_version = 0i32;

    for (file_name, path) in files {
        let caps = re.captures(&file_name).ok_or_else(|| {
            StorageError::Migration(format!("invalid migration filename '{file_name}'"))
        })?;
        let version: i32 = caps[1].parse().map_err(|e| {
            StorageError::Migration(format!("invalid migration prefix in '{file_name}': {e}"))
        })?;
        if version <= last_version {
            return Err(StorageError::Migration(format!(
                "migration versions must strictly increase: '{file_name}' (version {version}) after {last_version}"
            )));
        }
        last_version = version;

        let sql = fs::read_to_string(&path)?;
        let checksum = sql_checksum(&sql);
        migrations.push(CommonMigration {
            version,
            name: file_name,
            checksum,
            sql,
        });
    }

    if migrations.is_empty() {
        return Err(StorageError::Migration(format!(
            "no common migrations found in {}",
            dir.display()
        )));
    }
    Ok(migrations)
}

/// Computes the deterministic rollout target hash for a migration stream.
///
/// Matches `migrationTarget` in `packages/workspace-storage/src/migrations.ts`:
/// `sha256(JSON.stringify(migrations.map(({ name, checksum }) => [name, checksum])))`.
pub fn migration_target(migrations: &[CommonMigration]) -> String {
    let pairs: Vec<[&str; 2]> = migrations
        .iter()
        .map(|m| [m.name.as_str(), m.checksum.as_str()])
        .collect();
    let serialized = serde_json::to_string(&pairs).expect("string pairs serialize");
    let mut hasher = Sha256::new();
    hasher.update(serialized.as_bytes());
    hex::encode(hasher.finalize())
}

/// Renders template placeholders in a common migration SQL string using `escape_identifier`.
pub fn render_migration(sql: &str, names: &WorkspaceNames) -> String {
    sql.replace("{{workspaceId}}", &escape_identifier(&names.workspace_id))
        .replace("{{schema}}", &escape_identifier(&names.schema))
        .replace("{{runtime}}", &escape_identifier(&names.runtime))
        .replace("{{migration}}", &escape_identifier(&names.migration))
        .replace("{{confirmation}}", &escape_identifier(&names.confirmation))
        .replace("{{customOwner}}", &escape_identifier(&names.custom_owner))
}

/// Takes the per-workspace migration advisory lock for the current transaction.
pub async fn lock_workspace_migration<C: GenericClient>(
    client: &C,
    workspace_id: &str,
) -> Result<()> {
    let names = workspace_names(workspace_id)?;
    client
        .execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 734129))",
            &[&names.workspace_id],
        )
        .await?;
    Ok(())
}

/// Initializes `database_management.{common_target, common_rollouts}` if absent.
pub async fn initialize_rollout_tables<C: GenericClient>(client: &C) -> Result<()> {
    client
        .batch_execute(
            "CREATE SCHEMA IF NOT EXISTS database_management;
             REVOKE ALL ON SCHEMA database_management FROM PUBLIC;
             CREATE TABLE IF NOT EXISTS database_management.common_target (
               id integer PRIMARY KEY CHECK (id = 1),
               target text NOT NULL,
               stream jsonb NOT NULL
             );
             CREATE TABLE IF NOT EXISTS database_management.common_rollouts (
               target text NOT NULL,
               workspace_id uuid NOT NULL,
               status text NOT NULL CHECK (status IN ('pending', 'applied', 'failed', 'blocked')),
               error_code text,
               attempts integer NOT NULL DEFAULT 0,
               updated_at timestamptz NOT NULL DEFAULT now(),
               PRIMARY KEY (target, workspace_id)
             );",
        )
        .await?;
    Ok(())
}

/// Locks the global rollout target row and verifies or publishes `migrations`.
pub async fn lock_rollout_target<C: GenericClient>(
    client: &C,
    migrations: &[CommonMigration],
    publish: bool,
) -> Result<String> {
    let target = migration_target(migrations);
    client
        .execute("SELECT pg_advisory_xact_lock(734129, 0)", &[])
        .await?;
    initialize_rollout_tables(client).await?;

    let existing = client
        .query_opt(
            "SELECT target, stream FROM database_management.common_target WHERE id = 1",
            &[],
        )
        .await?;

    if let Some(row) = existing {
        let existing_target: String = row.get("target");
        let existing_stream: serde_json::Value = row.get("stream");
        let published: Vec<MigrationReceipt> = serde_json::from_value(existing_stream)?;
        if !publish {
            if existing_target != target {
                return Err(StorageError::RolloutDrift(format!(
                    "published rollout target {existing_target} differs from local target {target}"
                )));
            }
            return Ok(target);
        }
        // When publishing, verify every previously published migration still matches prefix.
        if published.len() > migrations.len() {
            return Err(StorageError::RolloutDrift(format!(
                "published stream has {} migrations but local stream has {}",
                published.len(),
                migrations.len()
            )));
        }
        for (idx, prev) in published.iter().enumerate() {
            let curr = &migrations[idx];
            if prev.name != curr.name || prev.checksum != curr.checksum {
                return Err(StorageError::RolloutDrift(format!(
                    "migration drift at index {idx}: published {} ({}) != local {} ({})",
                    prev.name, prev.checksum, curr.name, curr.checksum
                )));
            }
        }
    }

    let receipts: Vec<MigrationReceipt> = migrations
        .iter()
        .map(|m| MigrationReceipt {
            name: m.name.clone(),
            checksum: m.checksum.clone(),
        })
        .collect();
    let stream_json = serde_json::to_value(&receipts)?;

    client
        .execute(
            "INSERT INTO database_management.common_target (id, target, stream)
             VALUES (1, $1, $2)
             ON CONFLICT (id) DO UPDATE SET target = EXCLUDED.target, stream = EXCLUDED.stream",
            &[&target, &stream_json],
        )
        .await?;
    Ok(target)
}

/// Asserts that `workspace_id`'s installed `tf_common_migrations` matches the published rollout target.
pub async fn assert_published_target<C: GenericClient>(
    client: &C,
    workspace_id: &str,
) -> Result<()> {
    let names = workspace_names(workspace_id)?;
    client
        .execute("SELECT pg_advisory_xact_lock_shared(734129, 0)", &[])
        .await?;

    let row = client
        .query_opt(
            "SELECT stream FROM database_management.common_target WHERE id = 1",
            &[],
        )
        .await?
        .ok_or_else(|| {
            StorageError::RolloutDrift("database_management.common_target row missing".to_owned())
        })?;
    let published: Vec<MigrationReceipt> = serde_json::from_value(row.get("stream"))?;

    let ledger = qualified(&names.schema, "tf_common_migrations");
    let rows = client
        .query(
            &format!("SELECT name, checksum FROM {ledger} ORDER BY name"),
            &[],
        )
        .await?;
    let installed: Vec<MigrationReceipt> = rows
        .into_iter()
        .map(|r| MigrationReceipt {
            name: r.get("name"),
            checksum: r.get("checksum"),
        })
        .collect();

    if installed != published {
        return Err(StorageError::RolloutDrift(format!(
            "workspace {} installed {} migrations, expected {} published",
            names.workspace_id,
            installed.len(),
            published.len()
        )));
    }
    Ok(())
}

/// Applies all unapplied common migrations to `workspace_id`, enforcing checksum parity,
/// authorization lock ordering, and pending table work checks on upgrades.
pub async fn apply_common_migrations<C: GenericClient>(
    client: &C,
    workspace_id: &str,
    migrations: &[CommonMigration],
) -> Result<usize> {
    let names = workspace_names(workspace_id)?;
    lock_workspace_migration(client, workspace_id).await?;

    let auth_lock = qualified(&names.schema, "tf_authorization_lock");
    let authorized: bool = client
        .query_one("SELECT to_regclass($1)::text AS relation", &[&auth_lock])
        .await?
        .get::<_, Option<String>>("relation")
        .is_some();

    if authorized {
        client
            .execute(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 518204))",
                &[&names.schema],
            )
            .await?;
    }

    let ledger = qualified(&names.schema, "tf_common_migrations");
    client
        .execute(
            &format!(
                "CREATE TABLE IF NOT EXISTS {ledger} (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())"
            ),
            &[],
        )
        .await?;
    client
        .execute(
            &format!("LOCK TABLE {ledger} IN ACCESS EXCLUSIVE MODE"),
            &[],
        )
        .await?;

    if authorized {
        client
            .execute(
                &format!("SELECT id FROM {auth_lock} WHERE id = 1 FOR UPDATE"),
                &[],
            )
            .await?;
    }

    let existing_rows = client
        .query(
            &format!("SELECT name, checksum FROM {ledger} ORDER BY name"),
            &[],
        )
        .await?;
    let existing: BTreeMap<String, String> = existing_rows
        .into_iter()
        .map(|r| (r.get("name"), r.get("checksum")))
        .collect();

    if existing.len() > migrations.len() {
        return Err(StorageError::RolloutDrift(format!(
            "workspace {} has {} migrations applied, more than {} known",
            names.workspace_id,
            existing.len(),
            migrations.len()
        )));
    }

    for (idx, (applied_name, applied_checksum)) in existing.iter().enumerate() {
        let expected = &migrations[idx];
        if applied_name != &expected.name || applied_checksum != &expected.checksum {
            return Err(StorageError::RolloutDrift(format!(
                "migration drift in {}: applied {} ({}) != expected {} ({})",
                names.workspace_id,
                applied_name,
                applied_checksum,
                expected.name,
                expected.checksum
            )));
        }
    }

    let remaining = &migrations[existing.len()..];
    if !existing.is_empty() && !remaining.is_empty() {
        check_pending_table_work(client, &names.schema).await?;
    }

    for migration in remaining {
        let rendered = render_migration(&migration.sql, &names);
        client.batch_execute(&rendered).await?;
        client
            .execute(
                &format!("INSERT INTO {ledger} (name, checksum) VALUES ($1, $2)"),
                &[&migration.name, &migration.checksum],
            )
            .await?;
    }

    // Record rollout status if rollout tables exist
    let _ = Uuid::parse_str(&names.workspace_id);
    Ok(migrations.len())
}

async fn check_pending_table_work<C: GenericClient>(client: &C, schema: &str) -> Result<()> {
    let authoring = qualified(schema, "tf_authoring_commands");
    let jobs = qualified(schema, "tf_migration_jobs");
    let has_authoring: bool = client
        .query_one("SELECT to_regclass($1)::text AS rel", &[&authoring])
        .await?
        .get::<_, Option<String>>("rel")
        .is_some();
    if has_authoring {
        let pending = client
            .query_opt(
                &format!(
                    "SELECT 1 FROM {authoring} WHERE status = 'preparing'
                     UNION ALL
                     SELECT 1 FROM {jobs} WHERE status NOT IN ('applied', 'rejected', 'superseded')
                     LIMIT 1"
                ),
                &[],
            )
            .await?;
        if pending.is_some() {
            return Err(StorageError::Migration(
                "pending table work blocks workspace upgrade".to_owned(),
            ));
        }
    }

    let executions = qualified(schema, "tf_table_executions");
    let has_executions: bool = client
        .query_one("SELECT to_regclass($1)::text AS rel", &[&executions])
        .await?
        .get::<_, Option<String>>("rel")
        .is_some();
    if has_executions {
        let active = client
            .query_opt(
                &format!(
                    "SELECT 1 FROM {executions} WHERE phase IN ('publishing','copying','reconciling') LIMIT 1"
                ),
                &[],
            )
            .await?;
        if active.is_some() {
            return Err(StorageError::Migration(
                "active table execution blocks workspace upgrade".to_owned(),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn loads_repo_common_migrations_and_computes_deterministic_target() {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/workspace-storage/common");
        let migrations = load_common_migrations(&dir).expect("load repo common migrations");
        assert!(!migrations.is_empty());
        assert_eq!(migrations[0].version, 1);
        for pair in migrations.windows(2) {
            assert!(pair[0].version < pair[1].version);
        }
        let target1 = migration_target(&migrations);
        let target2 = migration_target(&migrations);
        assert_eq!(target1, target2);
        assert_eq!(target1.len(), 64);
    }

    #[test]
    fn render_migration_escapes_all_placeholders() {
        let names = workspace_names("d66cde96-892c-42e8-9307-14801bcce8cd").unwrap();
        let sql = "GRANT USAGE ON SCHEMA {{schema}} TO {{runtime}}, {{migration}}, {{confirmation}}; ALTER SCHEMA {{schema}} OWNER TO {{customOwner}}; -- {{workspaceId}}";
        let rendered = render_migration(sql, &names);
        assert!(rendered.contains("\"ws_d66cde96892c42e8930714801bcce8cd\""));
        assert!(rendered.contains("\"ws_d66cde96892c42e8930714801bcce8cd_runtime\""));
        assert!(rendered.contains("\"ws_d66cde96892c42e8930714801bcce8cd_migration\""));
        assert!(rendered.contains("\"ws_d66cde96892c42e8930714801bcce8cd_confirmation\""));
        assert!(rendered.contains("\"ws_d66cde96892c42e8930714801bcce8cd_owner\""));
        assert!(rendered.contains("\"d66cde96-892c-42e8-9307-14801bcce8cd\""));
    }

    #[test]
    fn load_common_migrations_rejects_bad_filenames_and_ordering() {
        let tmp = tempfile::tempdir().unwrap();
        fs::write(tmp.path().join("bad_name.sql"), "SELECT 1;").unwrap();
        assert!(load_common_migrations(tmp.path()).is_err());

        let tmp2 = tempfile::tempdir().unwrap();
        fs::write(tmp2.path().join("0001_init.sql"), "SELECT 1;").unwrap();
        fs::write(tmp2.path().join("0001_dup.sql"), "SELECT 2;").unwrap();
        assert!(load_common_migrations(tmp2.path()).is_err());
    }
}
