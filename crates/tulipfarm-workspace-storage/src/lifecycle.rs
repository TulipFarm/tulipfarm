use std::sync::Arc;

use chrono::{DateTime, SecondsFormat, Utc};
use deadpool_postgres::Pool;
use tracing::{error, info};
use tulipfarm_db::connect_client;
use uuid::Uuid;

use crate::credentials::{
    Capability, CredentialBinding, KeyringSet, decrypt_credential, encrypt_credential,
    generate_password,
};
use crate::error::{Result, StorageError};
use crate::migrations::{CommonMigration, assert_published_target};
use crate::names::{qualified, workspace_names};
use crate::provisioning::{
    NoopProvisionHooks, ProvisionHooks, ProvisionInput, TransactionTimeouts,
    WorkspaceRolePasswords, build_role_connection_url, provision_workspace,
    with_maintenance_transaction,
};
use crate::recommendations::{
    RecommendationChangeInput, RecommendationChangeKind, record_recommendation_change,
};
use crate::soul::{SoulSeed, SoulStorageConfig, initialize_soul};

/// Outcome of `WorkspaceMaintenance::initialize_workspace_storage`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InitializeWorkspaceStorageResult {
    pub workspace_id: String,
    pub stage: String,
    pub soul_commit: String,
    pub soul_bucket: String,
    pub soul_key: String,
}

/// Configuration for `WorkspaceMaintenance`.
pub struct WorkspaceMaintenanceConfig {
    pub app_pool: Pool,
    pub provisioning_database_url: String,
    pub workspace_database_endpoint: String,
    pub keyrings: KeyringSet,
    pub migrations: Vec<CommonMigration>,
    pub soul_storage: SoulStorageConfig,
    pub publish_rollout_target: bool,
    pub hooks: Arc<dyn ProvisionHooks>,
}

/// Orchestrates workspace storage initialization and lifecycle transitions.
pub struct WorkspaceMaintenance {
    config: WorkspaceMaintenanceConfig,
    http: reqwest::Client,
}

impl WorkspaceMaintenance {
    pub fn new(config: WorkspaceMaintenanceConfig) -> Self {
        Self {
            config,
            http: reqwest::Client::new(),
        }
    }

    pub fn with_noop_hooks(
        app_pool: Pool,
        provisioning_database_url: String,
        workspace_database_endpoint: String,
        keyrings: KeyringSet,
        migrations: Vec<CommonMigration>,
        soul_storage: SoulStorageConfig,
    ) -> Self {
        Self::new(WorkspaceMaintenanceConfig {
            app_pool,
            provisioning_database_url,
            workspace_database_endpoint,
            keyrings,
            migrations,
            soul_storage,
            publish_rollout_target: true,
            hooks: Arc::new(NoopProvisionHooks),
        })
    }

    /// Initializes a workspace's Postgres schema/roles, common migrations, Soul starter bundle,
    /// and marks the workspace ready.
    ///
    /// Exact parity with `initializeWorkspaceStorage` in `packages/workspaces/src/lifecycle.ts`.
    pub async fn initialize_workspace_storage(
        &self,
        workspace_id: &str,
    ) -> Result<InitializeWorkspaceStorageResult> {
        let names = workspace_names(workspace_id)?;
        let ws_uuid = Uuid::parse_str(&names.workspace_id).map_err(|e| {
            StorageError::InvalidInput(format!("invalid workspace UUID '{workspace_id}': {e}"))
        })?;

        let app_client = self.config.app_pool.get().await?;
        let acquired: bool = app_client
            .query_one(
                "SELECT pg_try_advisory_lock(hashtextextended($1, 739)) AS locked",
                &[&names.workspace_id],
            )
            .await?
            .get("locked");
        if !acquired {
            return Err(StorageError::AccessDenied(format!(
                "workspace {} initialization already in progress",
                names.workspace_id
            )));
        }

        let outcome = self
            .run_initialize_locked(&app_client, ws_uuid, &names.workspace_id)
            .await;

        // Always release the session advisory lock before returning.
        let _ = app_client
            .execute(
                "SELECT pg_advisory_unlock(hashtextextended($1, 739))",
                &[&names.workspace_id],
            )
            .await;

        if let Err(ref err) = outcome {
            error!(
                workspace_id = %names.workspace_id,
                error = %err,
                "workspace storage initialization failed; marking setup_failed"
            );
            let _ = app_client
                .execute(
                    "UPDATE app.workspace_storage
                     SET error_code = 'setup_failed', updated_at = now()
                     WHERE workspace_id = $1 AND stage IN ('reserved', 'database')",
                    &[&ws_uuid],
                )
                .await;
        }

        outcome
    }

    async fn run_initialize_locked(
        &self,
        app_client: &deadpool_postgres::Object,
        ws_uuid: Uuid,
        workspace_id: &str,
    ) -> Result<InitializeWorkspaceStorageResult> {
        let row = app_client
            .query_opt(
                "SELECT ws.stage, ws.generation,
                        ws.runtime_credential::text AS runtime_credential,
                        ws.migration_credential::text AS migration_credential,
                        ws.confirmation_credential::text AS confirmation_credential,
                        w.created_by, w.created_at, w.soul_commit, w.soul_bucket, w.soul_key
                 FROM app.workspace_storage ws
                 JOIN app.workspaces w ON w.id = ws.workspace_id
                 WHERE ws.workspace_id = $1",
                &[&ws_uuid],
            )
            .await?
            .ok_or_else(|| StorageError::WorkspaceNotFound(workspace_id.to_owned()))?;

        let stage: String = row.get("stage");
        let generation: i32 = row.get("generation");
        let runtime_cred: Option<String> = row.get("runtime_credential");
        let migration_cred: Option<String> = row.get("migration_credential");
        let confirmation_cred: Option<String> = row.get("confirmation_credential");
        let created_by: String = row.get("created_by");
        let created_at: DateTime<Utc> = row.get("created_at");
        let existing_commit: Option<String> = row.get("soul_commit");
        let existing_bucket: Option<String> = row.get("soul_bucket");
        let existing_key: Option<String> = row.get("soul_key");

        if stage == "unavailable" {
            return Err(StorageError::AccessDenied(
                "workspace is permanently disabled".to_owned(),
            ));
        }

        if stage == "ready"
            && let (Some(commit), Some(bucket), Some(key)) =
                (existing_commit, existing_bucket, existing_key)
        {
            return Ok(InitializeWorkspaceStorageResult {
                workspace_id: workspace_id.to_owned(),
                stage,
                soul_commit: commit,
                soul_bucket: bucket,
                soul_key: key,
            });
        }

        let names = workspace_names(workspace_id)?;
        let (runtime_url, migration_url, confirmation_url) =
            match (runtime_cred, migration_cred, confirmation_cred) {
                (Some(rt), Some(mig), Some(conf)) => (
                    decrypt_credential(
                        &self.config.keyrings.runtime,
                        &CredentialBinding {
                            workspace_id: workspace_id.to_owned(),
                            capability: Capability::Runtime,
                            generation,
                        },
                        &rt,
                    )?,
                    decrypt_credential(
                        &self.config.keyrings.migration,
                        &CredentialBinding {
                            workspace_id: workspace_id.to_owned(),
                            capability: Capability::Migration,
                            generation,
                        },
                        &mig,
                    )?,
                    decrypt_credential(
                        &self.config.keyrings.confirmation,
                        &CredentialBinding {
                            workspace_id: workspace_id.to_owned(),
                            capability: Capability::Confirmation,
                            generation,
                        },
                        &conf,
                    )?,
                ),
                _ => {
                    let rt_url = build_role_connection_url(
                        &self.config.workspace_database_endpoint,
                        &names.runtime,
                        &generate_password(),
                    )?;
                    let mig_url = build_role_connection_url(
                        &self.config.workspace_database_endpoint,
                        &names.migration,
                        &generate_password(),
                    )?;
                    let conf_url = build_role_connection_url(
                        &self.config.workspace_database_endpoint,
                        &names.confirmation,
                        &generate_password(),
                    )?;

                    let sealed_runtime = encrypt_credential(
                        &self.config.keyrings.runtime,
                        &CredentialBinding {
                            workspace_id: workspace_id.to_owned(),
                            capability: Capability::Runtime,
                            generation,
                        },
                        &rt_url,
                    )?;
                    let sealed_migration = encrypt_credential(
                        &self.config.keyrings.migration,
                        &CredentialBinding {
                            workspace_id: workspace_id.to_owned(),
                            capability: Capability::Migration,
                            generation,
                        },
                        &mig_url,
                    )?;
                    let sealed_confirmation = encrypt_credential(
                        &self.config.keyrings.confirmation,
                        &CredentialBinding {
                            workspace_id: workspace_id.to_owned(),
                            capability: Capability::Confirmation,
                            generation,
                        },
                        &conf_url,
                    )?;

                    app_client
                        .execute(
                            "UPDATE app.workspace_storage
                             SET runtime_credential = $2::jsonb,
                                 migration_credential = $3::jsonb,
                                 confirmation_credential = $4::jsonb,
                                 updated_at = now()
                             WHERE workspace_id = $1 AND runtime_credential IS NULL",
                            &[
                                &ws_uuid,
                                &sealed_runtime,
                                &sealed_migration,
                                &sealed_confirmation,
                            ],
                        )
                        .await?;

                    (rt_url, mig_url, conf_url)
                }
            };

        let passwords = WorkspaceRolePasswords {
            runtime: extract_url_password(&runtime_url)?,
            migration: extract_url_password(&migration_url)?,
            confirmation: extract_url_password(&confirmation_url)?,
        };

        // 1. Provision schema, roles, and common migrations using the provisioning DB connection.
        let mut prov_client = connect_client(&self.config.provisioning_database_url).await?;

        let prov_result = provision_workspace(
            &mut prov_client,
            &ProvisionInput {
                workspace_id,
                passwords: &passwords,
                migrations: &self.config.migrations,
                publish_rollout_target: self.config.publish_rollout_target,
            },
            self.config.hooks.as_ref(),
        )
        .await?;

        // Transition reserved -> database
        app_client
            .execute(
                "UPDATE app.workspace_storage
                 SET stage = 'database', error_code = NULL, updated_at = now()
                 WHERE workspace_id = $1 AND stage = 'reserved'",
                &[&ws_uuid],
            )
            .await?;

        // 2. Initialize starter Soul bundle in object storage
        let seed = SoulSeed {
            workspace_id: workspace_id.to_owned(),
            created_by: created_by.clone(),
            created_at: created_at.to_rfc3339_opts(SecondsFormat::Millis, true),
        };
        let soul = initialize_soul(&self.http, &self.config.soul_storage, &seed).await?;

        // 3. Seed tf_soul_head, recommendation change, and verify admin membership with runtime role
        let soul_commit = soul.commit.clone();
        let created_by_check = created_by.clone();
        with_maintenance_transaction(
            &runtime_url,
            workspace_id,
            Capability::Runtime,
            TransactionTimeouts::default(),
            async move |mtx: &mut crate::provisioning::MaintenanceTransaction<'_>| {
                let soul_head_table = qualified(&mtx.schema, "tf_soul_head");
                mtx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {soul_head_table} (id, revision, updated_at)
                             VALUES (1, $1, now())
                             ON CONFLICT (id) DO UPDATE SET revision = EXCLUDED.revision, updated_at = now()"
                        ),
                        &[&soul_commit],
                    )
                    .await?;

                let members =
                    crate::recommendations::active_recommendation_members(&mtx.tx, &mtx.schema)
                        .await?;
                record_recommendation_change(
                    &mtx.tx,
                    &mtx.schema,
                    RecommendationChangeInput {
                        id: Uuid::new_v4(),
                        kind: RecommendationChangeKind::Seed,
                        source_id: workspace_id,
                        membership_ids: &members,
                        invalidate: false,
                    },
                )
                .await?;

                // Recheck admin membership under shared authorization lock
                let auth_lock = qualified(&mtx.schema, "tf_authorization_lock");
                let has_auth_lock: bool = mtx
                    .tx
                    .query_one("SELECT to_regclass($1)::text AS rel", &[&auth_lock])
                    .await?
                    .get::<_, Option<String>>("rel")
                    .is_some();
                if has_auth_lock {
                    mtx.tx
                        .execute(
                            &format!("SELECT id FROM {auth_lock} WHERE id = 1 FOR SHARE"),
                            &[],
                        )
                        .await?;
                    let memberships = qualified(&mtx.schema, "tf_memberships");
                    let admin = mtx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id FROM {memberships} WHERE user_id = $1 AND role = 'admin' AND removed_at IS NULL"
                            ),
                            &[&created_by_check],
                        )
                        .await?;
                    if admin.is_none() {
                        // Ensure creator membership exists when bootstrapping a fresh workspace
                        let new_id = Uuid::new_v4();
                        mtx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {memberships} (id, user_id, role)
                                     VALUES ($1, $2, 'admin')
                                     ON CONFLICT DO NOTHING"
                                ),
                                &[&new_id, &created_by_check],
                            )
                            .await?;
                    }
                }

                Ok(())
            },
        )
        .await?;

        // 4. Verify published rollout target on provisioning connection
        let check_tx = prov_client.transaction().await?;
        assert_published_target(&check_tx, workspace_id).await?;
        check_tx.commit().await?;

        // 5. Mark workspace ready
        app_client
            .execute(
                "UPDATE app.workspaces
                 SET soul_commit = $2,
                     soul_bucket = $3,
                     soul_key = $4,
                     ready_at = COALESCE(ready_at, now())
                 WHERE id = $1",
                &[&ws_uuid, &soul.commit, &soul.bucket, &soul.key],
            )
            .await?;

        app_client
            .execute(
                "UPDATE app.workspace_storage
                 SET stage = 'ready', error_code = NULL, updated_at = now()
                 WHERE workspace_id = $1 AND generation = $2",
                &[&ws_uuid, &generation],
            )
            .await?;

        self.config.hooks.on_workspace_ready(workspace_id).await?;

        info!(
            workspace_id = %prov_result.names.workspace_id,
            common_version = prov_result.common_version,
            soul_commit = %soul.commit,
            "workspace storage initialized"
        );

        Ok(InitializeWorkspaceStorageResult {
            workspace_id: workspace_id.to_owned(),
            stage: "ready".to_owned(),
            soul_commit: soul.commit,
            soul_bucket: soul.bucket,
            soul_key: soul.key,
        })
    }
}

fn extract_url_password(conn_url: &str) -> Result<String> {
    let parsed = url::Url::parse(conn_url).map_err(|e| {
        StorageError::InvalidInput(format!("invalid workspace credential URL: {e}"))
    })?;
    let raw = parsed.password().ok_or_else(|| {
        StorageError::InvalidInput("workspace credential URL missing password".to_owned())
    })?;
    Ok(percent_encoding::percent_decode_str(raw)
        .decode_utf8_lossy()
        .into_owned())
}
