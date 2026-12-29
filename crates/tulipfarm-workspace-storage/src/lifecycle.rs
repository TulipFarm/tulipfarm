use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use deadpool_postgres::Pool;
use rand::RngCore;
use tulipfarm_db::{COMMON_COMPATIBILITY_MAX, COMMON_COMPATIBILITY_MIN};
use tulipfarm_keyring::{
    Keyring, VersionedEnvelope, decrypt_versioned, encrypt_versioned, parse_keyring,
    workspace_credential_aad,
};
use tulipfarm_object_storage::{ObjectStorageClient, SoulStorage, SoulStorageMode};
use uuid::Uuid;

use crate::audit::run_audit_purge;
use crate::email_domains::DisposableEmails;
use crate::error::WorkspaceStorageError;
use crate::hooks::{NoopProvisionHooks, ProvisionHooks, WorkspaceCreatedEvent};
use crate::migrations::{Migration, assert_published_target, embedded_common_migrations};
use crate::names::{common_tables, qualified, workspace_names};
use crate::provisioning::{
    ProvisionPasswords, WorkspaceSeed, fence_workspace_access, provision_workspace,
    record_recommendation_change,
};
use crate::referrals::{ReferralSweepResult, sweep_referrals};
use crate::soul::initialize_soul;

#[derive(Clone)]
pub struct WorkspaceMaintenanceConfig {
    pub provisioning_database_url: String,
    pub workspace_database_endpoint: url::Url,
    pub runtime_keyring: Keyring,
    pub migration_keyring: Keyring,
    pub confirmation_keyring: Keyring,
    pub soul_storage: SoulStorage,
    pub migrations: Vec<Migration>,
    pub pool_size: usize,
}

impl WorkspaceMaintenanceConfig {
    pub fn from_env(env: &HashMap<String, String>) -> Result<Self, WorkspaceStorageError> {
        let mode = env
            .get("TULIPFARM_STORAGE_MODE")
            .map(|v| v.trim())
            .unwrap_or("isolated-v1");
        if mode != "isolated-v1" {
            return Err(WorkspaceStorageError::Config(
                "Storage maintenance requires isolated-v1".to_owned(),
            ));
        }
        let provisioning_database_url = env
            .get("WORKSPACE_PROVISIONING_DATABASE_URL")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                WorkspaceStorageError::Config(
                    "WORKSPACE_PROVISIONING_DATABASE_URL is required".to_owned(),
                )
            })?
            .to_owned();
        let endpoint_str = env
            .get("WORKSPACE_DATABASE_ENDPOINT")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                WorkspaceStorageError::Config("WORKSPACE_DATABASE_ENDPOINT is required".to_owned())
            })?;
        let workspace_database_endpoint = url::Url::parse(endpoint_str).map_err(|e| {
            WorkspaceStorageError::Config(format!("invalid WORKSPACE_DATABASE_ENDPOINT: {e}"))
        })?;
        if !workspace_database_endpoint.username().is_empty()
            || workspace_database_endpoint.password().is_some()
        {
            return Err(WorkspaceStorageError::Config(
                "Workspace database endpoint must not include credentials".to_owned(),
            ));
        }
        let runtime_keyring = parse_keyring(env, "WORKSPACE_RUNTIME")?;
        let migration_keyring = parse_keyring(env, "WORKSPACE_MIGRATION")?;
        let confirmation_keyring = parse_keyring(env, "WORKSPACE_CONFIRMATION")?;
        let mut distinct = HashSet::new();
        distinct.insert(runtime_keyring.current.key);
        distinct.insert(migration_keyring.current.key);
        distinct.insert(confirmation_keyring.current.key);
        if distinct.len() != 3 {
            return Err(WorkspaceStorageError::Config(
                "Workspace capability keys must be independent".to_owned(),
            ));
        }
        let soul_storage = ObjectStorageClient::from_soul_env(env, SoulStorageMode::Write)?;
        Ok(Self {
            provisioning_database_url,
            workspace_database_endpoint,
            runtime_keyring,
            migration_keyring,
            confirmation_keyring,
            soul_storage,
            migrations: embedded_common_migrations(),
            pool_size: 2,
        })
    }
}

pub struct WorkspaceMaintenance {
    config: WorkspaceMaintenanceConfig,
    pool: Pool,
    hooks: Arc<dyn ProvisionHooks>,
}

struct StorageRow {
    initial_membership_id: Uuid,
    generation: i64,
    stage: String,
    runtime_credential: Option<serde_json::Value>,
    migration_credential: Option<serde_json::Value>,
    confirmation_credential: Option<serde_json::Value>,
}

impl WorkspaceMaintenance {
    pub fn new(
        config: WorkspaceMaintenanceConfig,
        hooks: Option<Arc<dyn ProvisionHooks>>,
    ) -> Result<Self, WorkspaceStorageError> {
        let pool = tulipfarm_db::build_pool_with_timeouts(
            &config.provisioning_database_url,
            config.pool_size,
            Some("pg_catalog"),
            Duration::from_secs(5),
            Some(60_000),
        )?;
        Ok(Self {
            config,
            pool,
            hooks: hooks.unwrap_or_else(|| Arc::new(NoopProvisionHooks)),
        })
    }

    pub async fn initialize_workspace_storage(
        &self,
        workspace_id_input: &str,
    ) -> Result<(), WorkspaceStorageError> {
        let names = workspace_names(workspace_id_input)?;
        let workspace_id = names.workspace_id.clone();
        let workspace_uuid = names.uuid;
        let mut client = self.pool.get().await?;
        let lock_row = client
            .query_one(
                "SELECT pg_try_advisory_lock(hashtextextended($1, 739)) AS locked",
                &[&workspace_id],
            )
            .await?;
        let locked: bool = lock_row.try_get("locked")?;
        if !locked {
            return Err(WorkspaceStorageError::Lifecycle(
                "Workspace setup already running".to_owned(),
            ));
        }

        let result = self
            .run_initialize_locked(&mut client, workspace_uuid, &workspace_id)
            .await;

        if result.is_err() {
            let _ = client
                .execute(
                    "UPDATE app.workspace_storage SET error_code = 'setup_failed', updated_at = CURRENT_TIMESTAMP \
                     WHERE workspace_id = $1 AND stage IN ('reserved', 'database')",
                    &[&workspace_uuid],
                )
                .await;
        }
        let _ = client
            .execute(
                "SELECT pg_advisory_unlock(hashtextextended($1, 739))",
                &[&workspace_id],
            )
            .await;

        match result {
            Ok(()) => Ok(()),
            Err(err) => {
                tracing::error!(workspace_id = %workspace_id, error = ?err, "workspace setup failed");
                Err(WorkspaceStorageError::Lifecycle(
                    "Workspace setup failed; retry the same setup".to_owned(),
                ))
            }
        }
    }

    async fn run_initialize_locked(
        &self,
        client: &mut deadpool_postgres::Object,
        workspace_uuid: Uuid,
        workspace_id: &str,
    ) -> Result<(), WorkspaceStorageError> {
        let mut row = fetch_storage_row(client, workspace_uuid).await?;
        if row.stage == "unavailable" {
            return Err(WorkspaceStorageError::Lifecycle(
                "Workspace is permanently disabled".to_owned(),
            ));
        }
        if row.stage == "ready" {
            return Ok(());
        }

        let seed_row = client
            .query_one(
                "SELECT id, created_by, created_at FROM app.workspaces WHERE id = $1",
                &[&workspace_uuid],
            )
            .await?;
        let created_by: Uuid = seed_row.try_get("created_by")?;
        let created_at: DateTime<Utc> = seed_row.try_get("created_at")?;
        let seed = WorkspaceSeed {
            workspace_id: workspace_id.to_owned(),
            created_by: created_by.hyphenated().to_string().to_lowercase(),
            created_at: created_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        };

        let names = workspace_names(workspace_id)?;
        if row.runtime_credential.is_none() {
            let runtime_env = encrypt_new_credential(
                &self.config.workspace_database_endpoint,
                &names.runtime,
                workspace_id,
                "runtime",
                row.generation,
                &self.config.runtime_keyring,
            )?;
            let migration_env = encrypt_new_credential(
                &self.config.workspace_database_endpoint,
                &names.migration,
                workspace_id,
                "migration",
                row.generation,
                &self.config.migration_keyring,
            )?;
            let confirmation_env = encrypt_new_credential(
                &self.config.workspace_database_endpoint,
                &names.confirmation,
                workspace_id,
                "confirmation",
                row.generation,
                &self.config.confirmation_keyring,
            )?;
            let updated = client
                .query_one(
                    "UPDATE app.workspace_storage \
                     SET runtime_credential = $2, migration_credential = $3, confirmation_credential = $4, updated_at = CURRENT_TIMESTAMP \
                     WHERE workspace_id = $1 AND runtime_credential IS NULL \
                     RETURNING initial_membership_id, generation, stage, runtime_credential, migration_credential, confirmation_credential",
                    &[&workspace_uuid, &runtime_env, &migration_env, &confirmation_env],
                )
                .await?;
            row = parse_storage_row(&updated)?;
        }

        let runtime_conn = decrypt_envelope(
            row.runtime_credential.as_ref(),
            workspace_id,
            "runtime",
            row.generation,
            &self.config.runtime_keyring,
        )?;
        let migration_conn = decrypt_envelope(
            row.migration_credential.as_ref(),
            workspace_id,
            "migration",
            row.generation,
            &self.config.migration_keyring,
        )?;
        let confirmation_conn = decrypt_envelope(
            row.confirmation_credential.as_ref(),
            workspace_id,
            "confirmation",
            row.generation,
            &self.config.confirmation_keyring,
        )?;

        let passwords = ProvisionPasswords {
            runtime: extract_password(&runtime_conn)?,
            migration: extract_password(&migration_conn)?,
            confirmation: extract_password(&confirmation_conn)?,
        };

        provision_workspace(
            &self.config.provisioning_database_url,
            workspace_id,
            &passwords,
            &seed.created_by,
            row.initial_membership_id,
            &self.config.migrations,
            self.hooks.as_ref(),
        )
        .await?;

        client
            .execute(
                "UPDATE app.workspace_storage SET stage = 'database', error_code = NULL, updated_at = CURRENT_TIMESTAMP \
                 WHERE workspace_id = $1 AND stage = 'reserved'",
                &[&workspace_uuid],
            )
            .await?;

        let soul = initialize_soul(&self.config.soul_storage, &seed).await?;

        let mut ws_client = tulipfarm_db::connect_direct(
            &runtime_conn,
            Some("pg_catalog"),
            Duration::from_secs(5),
            Some(30_000),
        )
        .await?;

        {
            let ws_tx = ws_client.transaction().await?;
            setup_runtime_tx(&ws_tx, workspace_uuid, &names.runtime, &names.schema).await?;
            let lock = ws_tx
                .query_opt(
                    &format!(
                        "SELECT id FROM {} WHERE id = 1 FOR UPDATE",
                        qualified(&names.schema, common_tables::AUTHORIZATION_LOCK)
                    ),
                    &[],
                )
                .await?;
            if lock.is_none() {
                return Err(WorkspaceStorageError::Lifecycle(
                    "Workspace authorization lock is missing".to_owned(),
                ));
            }
            ws_tx
                .execute(
                    &format!(
                        "UPDATE {} SET revision = $1 WHERE id = 1 AND revision IS NULL",
                        qualified(&names.schema, common_tables::SOUL_HEAD)
                    ),
                    &[&soul.commit],
                )
                .await?;
            let head_rev: Option<String> = ws_tx
                .query_one(
                    &format!(
                        "SELECT revision FROM {} WHERE id = 1",
                        qualified(&names.schema, common_tables::SOUL_HEAD)
                    ),
                    &[],
                )
                .await?
                .try_get("revision")?;
            if head_rev.as_deref() != Some(soul.commit.as_str()) {
                return Err(WorkspaceStorageError::Lifecycle(
                    "Workspace initial Soul head mismatch".to_owned(),
                ));
            }
            record_recommendation_change(
                &ws_tx,
                &names.schema,
                row.initial_membership_id,
                "seed",
                workspace_id,
                &[row.initial_membership_id],
                false,
            )
            .await?;
            ws_tx.commit().await?;
        }

        let mut created_event: Option<WorkspaceCreatedEvent> = None;
        {
            let ws_tx = ws_client.transaction().await?;
            setup_runtime_tx(&ws_tx, workspace_uuid, &names.runtime, &names.schema).await?;
            ws_tx
                .execute(
                    &format!(
                        "SELECT id FROM {} WHERE id = 1 FOR SHARE",
                        qualified(&names.schema, common_tables::AUTHORIZATION_LOCK)
                    ),
                    &[],
                )
                .await?;
            let member = ws_tx
                .query_opt(
                    &format!(
                        "SELECT id FROM {} WHERE id = $1 AND user_id = $2 AND role = 'admin' AND removed_at IS NULL",
                        qualified(&names.schema, common_tables::MEMBERSHIPS)
                    ),
                    &[&row.initial_membership_id, &seed.created_by],
                )
                .await?;
            if member.is_none() {
                return Err(WorkspaceStorageError::Lifecycle(
                    "Initial workspace admission is no longer active".to_owned(),
                ));
            }

            let platform_tx = client.transaction().await?;
            platform_tx
                .execute(
                    "SELECT set_config('search_path', 'pg_catalog', true), \
                            set_config('lock_timeout', '5000', true), \
                            set_config('statement_timeout', '30000', true)",
                    &[],
                )
                .await?;
            assert_published_target(&platform_tx, workspace_id).await?;
            let ready = platform_tx
                .query_opt(
                    "UPDATE app.workspaces SET soul_commit = $2, soul_bucket = $3, soul_key = $4, ready_at = CURRENT_TIMESTAMP \
                     WHERE id = $1 AND ready_at IS NULL RETURNING name, slug, created_at",
                    &[&workspace_uuid, &soul.commit, &soul.bucket, &soul.key],
                )
                .await?;
            if let Some(created_row) = ready {
                let ws_name: String = created_row.try_get("name")?;
                let ws_slug: String = created_row.try_get("slug")?;
                let ws_created_at: DateTime<Utc> = created_row.try_get("created_at")?;
                let creator = platform_tx
                    .query_opt(
                        "SELECT name, email FROM app.users WHERE id = $1",
                        &[&created_by],
                    )
                    .await?;
                let (user_name, user_email) = match creator {
                    Some(r) => (r.try_get("name").ok(), r.try_get("email").ok()),
                    None => (None, None),
                };
                created_event = Some(WorkspaceCreatedEvent {
                    workspace_id: workspace_uuid,
                    workspace_name: ws_name,
                    workspace_slug: ws_slug,
                    created_at: ws_created_at,
                    user_id: created_by,
                    user_name,
                    user_email,
                });
            }
            let gen_i32 = i32::try_from(row.generation)
                .map_err(|_| WorkspaceStorageError::Lifecycle("generation overflow".to_owned()))?;
            platform_tx
                .execute(
                    "UPDATE app.workspace_storage SET stage = 'ready', error_code = NULL, updated_at = CURRENT_TIMESTAMP \
                     WHERE workspace_id = $1 AND generation = $2",
                    &[&workspace_uuid, &gen_i32],
                )
                .await?;
            platform_tx.commit().await?;
            ws_tx.commit().await?;
        }

        if let Some(event) = created_event {
            self.hooks.on_workspace_created(event).await;
        }
        Ok(())
    }

    pub async fn run_audit_purge(self: Arc<Self>, shutdown: tokio::sync::watch::Receiver<bool>) {
        run_audit_purge(&self.pool, shutdown).await;
    }

    pub async fn sweep_referrals(
        &self,
        disposable: &DisposableEmails,
        after: Option<Uuid>,
        batch: i64,
    ) -> Result<ReferralSweepResult, WorkspaceStorageError> {
        sweep_referrals(&self.pool, self.hooks.as_ref(), disposable, after, batch).await
    }

    pub fn close(&self) {
        self.pool.close();
    }
}

async fn setup_runtime_tx(
    tx: &tokio_postgres::Transaction<'_>,
    workspace_id: Uuid,
    expected_role: &str,
    schema: &str,
) -> Result<(), WorkspaceStorageError> {
    tx.execute(
        "SELECT set_config('search_path', 'pg_catalog', true), \
                set_config('statement_timeout', '30000', true), \
                set_config('lock_timeout', '5000', true), \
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
    if session_user != expected_role || current_user != expected_role {
        return Err(WorkspaceStorageError::Isolation(
            "Runtime login identity mismatch".to_owned(),
        ));
    }
    fence_workspace_access(tx, workspace_id, false).await?;
    let version_row = tx
        .query_one(
            &format!(
                "SELECT count(*)::bigint AS version FROM {}",
                qualified(schema, common_tables::MIGRATIONS)
            ),
            &[],
        )
        .await?;
    let version: i64 = version_row.try_get("version")?;
    if version < i64::from(COMMON_COMPATIBILITY_MIN)
        || version > i64::from(COMMON_COMPATIBILITY_MAX)
    {
        return Err(WorkspaceStorageError::SchemaPending(format!(
            "common schema version {version} out of supported range [{COMMON_COMPATIBILITY_MIN}, {COMMON_COMPATIBILITY_MAX}]"
        )));
    }
    Ok(())
}

async fn fetch_storage_row(
    client: &deadpool_postgres::Object,
    workspace_id: Uuid,
) -> Result<StorageRow, WorkspaceStorageError> {
    let row = client
        .query_one(
            "SELECT initial_membership_id, generation, stage, runtime_credential, migration_credential, confirmation_credential \
             FROM app.workspace_storage WHERE workspace_id = $1",
            &[&workspace_id],
        )
        .await?;
    parse_storage_row(&row)
}

fn parse_storage_row(row: &tokio_postgres::Row) -> Result<StorageRow, WorkspaceStorageError> {
    let gen_i32: i32 = row.try_get("generation")?;
    Ok(StorageRow {
        initial_membership_id: row.try_get("initial_membership_id")?,
        generation: i64::from(gen_i32),
        stage: row.try_get("stage")?,
        runtime_credential: row.try_get("runtime_credential")?,
        migration_credential: row.try_get("migration_credential")?,
        confirmation_credential: row.try_get("confirmation_credential")?,
    })
}

fn encrypt_new_credential(
    endpoint: &url::Url,
    username: &str,
    workspace_id: &str,
    capability: &str,
    generation: i64,
    keyring: &Keyring,
) -> Result<serde_json::Value, WorkspaceStorageError> {
    let mut pw_bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut pw_bytes);
    let password = URL_SAFE_NO_PAD.encode(pw_bytes);
    let mut url = endpoint.clone();
    url.set_username(username)
        .map_err(|()| WorkspaceStorageError::Config("failed to set username".to_owned()))?;
    url.set_password(Some(&password))
        .map_err(|()| WorkspaceStorageError::Config("failed to set password".to_owned()))?;
    let aad = workspace_credential_aad(
        workspace_id,
        capability,
        generation,
        &keyring.current.key_id,
    )?;
    let envelope = encrypt_versioned(url.as_str(), &keyring.current, &aad)?;
    serde_json::to_value(&envelope).map_err(|e| WorkspaceStorageError::Config(e.to_string()))
}

fn decrypt_envelope(
    value: Option<&serde_json::Value>,
    workspace_id: &str,
    capability: &str,
    generation: i64,
    keyring: &Keyring,
) -> Result<String, WorkspaceStorageError> {
    let val = value.ok_or_else(|| {
        WorkspaceStorageError::Lifecycle(format!("missing {capability} credential"))
    })?;
    let envelope: VersionedEnvelope = serde_json::from_value(val.clone()).map_err(|e| {
        WorkspaceStorageError::Lifecycle(format!("invalid credential envelope: {e}"))
    })?;
    let aad = workspace_credential_aad(workspace_id, capability, generation, &envelope.key_id)?;
    Ok(decrypt_versioned(&envelope, keyring, &aad)?)
}

fn extract_password(conn_str: &str) -> Result<String, WorkspaceStorageError> {
    let parsed = url::Url::parse(conn_str)
        .map_err(|e| WorkspaceStorageError::Config(format!("invalid credential url: {e}")))?;
    let raw = parsed
        .password()
        .ok_or_else(|| WorkspaceStorageError::Config("credential missing password".to_owned()))?;
    let decoded = url::form_urlencoded::parse(raw.as_bytes())
        .next()
        .map(|(k, _)| k.into_owned())
        .unwrap_or_else(|| raw.to_owned());
    Ok(decoded)
}
