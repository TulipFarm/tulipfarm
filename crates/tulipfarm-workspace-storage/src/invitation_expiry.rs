use std::collections::HashMap;
use std::time::Duration;

use deadpool_postgres::Pool;
use percent_encoding::percent_decode_str;
use tulipfarm_keyring::{
    Keyring, VersionedEnvelope, decrypt_versioned, parse_keyring, workspace_credential_aad,
};
use uuid::Uuid;

use crate::error::WorkspaceStorageError;
use crate::names::{qualified, workspace_names, workspace_names_from_uuid};
use crate::provisioning::fence_workspace_access;

#[derive(Clone)]
pub struct InvitationExpiryConfig {
    pub registry_database_url: String,
    pub migration_keyring: Keyring,
    pub workspace_batch_size: i64,
    pub expiry_batch_size: i64,
}

impl InvitationExpiryConfig {
    pub fn from_env(env: &HashMap<String, String>) -> Result<Self, WorkspaceStorageError> {
        let registry_database_url = env
            .get("WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL")
            .or_else(|| env.get("WORKSPACE_PROVISIONING_DATABASE_URL"))
            .or_else(|| env.get("DATABASE_URL"))
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                WorkspaceStorageError::Config(
                    "WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL is required".to_owned(),
                )
            })?
            .to_owned();
        let migration_keyring = parse_keyring(env, "WORKSPACE_MIGRATION")?;
        Ok(Self {
            registry_database_url,
            migration_keyring,
            workspace_batch_size: 100,
            expiry_batch_size: 1000,
        })
    }
}

pub struct ResolvedCapabilityCredential {
    pub connection_string: String,
    pub generation: i64,
}

pub async fn resolve_migration_credential(
    pool: &Pool,
    keyring: &Keyring,
    workspace_id: &str,
) -> Result<ResolvedCapabilityCredential, WorkspaceStorageError> {
    let names = workspace_names(workspace_id)?;
    let ws_uuid = Uuid::parse_str(&names.workspace_id).map_err(|_| {
        WorkspaceStorageError::Lifecycle(format!("Invalid workspace id: {workspace_id}"))
    })?;
    let client = pool.get().await?;
    let row = client
        .query_opt(
            "SELECT generation, migration_credential AS credential \
             FROM app.workspace_storage \
             WHERE workspace_id = $1 AND stage = 'ready'",
            &[&ws_uuid],
        )
        .await?
        .ok_or_else(|| {
            WorkspaceStorageError::Lifecycle(format!(
                "Workspace {} storage is not ready",
                names.workspace_id
            ))
        })?;
    let gen_i32: i32 = row.try_get("generation")?;
    let generation = i64::from(gen_i32);
    if generation <= 0 {
        return Err(WorkspaceStorageError::Lifecycle(
            "Invalid workspace generation".to_owned(),
        ));
    }
    let cred_val: serde_json::Value = row.try_get("credential")?;
    let envelope: VersionedEnvelope = serde_json::from_value(cred_val)
        .map_err(|e| WorkspaceStorageError::Lifecycle(e.to_string()))?;
    let aad = workspace_credential_aad(
        &names.workspace_id,
        "migration",
        generation,
        &envelope.key_id,
    )?;
    let connection_string = decrypt_versioned(&envelope, keyring, &aad)?;
    let parsed = url::Url::parse(&connection_string)
        .map_err(|e| WorkspaceStorageError::Lifecycle(format!("invalid credential url: {e}")))?;
    let username = percent_decode_str(parsed.username())
        .decode_utf8()
        .map_err(|e| WorkspaceStorageError::Lifecycle(format!("invalid credential user: {e}")))?;
    if username.as_ref() != names.migration {
        return Err(WorkspaceStorageError::Lifecycle(
            "Workspace capability login mismatch".to_owned(),
        ));
    }
    Ok(ResolvedCapabilityCredential {
        connection_string,
        generation,
    })
}

pub struct InvitationExpirySweepResult {
    pub workspaces_checked: usize,
    pub invitations_cleared: u64,
    pub failures: usize,
    pub next_after: Option<Uuid>,
}

pub async fn expire_invitations_sweep(
    pool: &Pool,
    keyring: &Keyring,
    after: Option<Uuid>,
    workspace_batch_size: i64,
    expiry_batch_size: i64,
) -> Result<InvitationExpirySweepResult, WorkspaceStorageError> {
    let client = pool.get().await?;
    let rows = client
        .query(
            "SELECT workspace_id \
             FROM app.workspace_storage \
             WHERE stage = 'ready' AND ($1::uuid IS NULL OR workspace_id > $1) \
             ORDER BY workspace_id LIMIT $2",
            &[&after, &workspace_batch_size],
        )
        .await?;

    let mut checked = 0usize;
    let mut cleared = 0u64;
    let mut failures = 0usize;
    let mut last_id: Option<Uuid> = after;

    for row in &rows {
        let workspace_id: Uuid = row.try_get("workspace_id")?;
        let ws_str = workspace_id.hyphenated().to_string().to_lowercase();
        match resolve_migration_credential(pool, keyring, &ws_str).await {
            Ok(resolved) => {
                match expire_workspace_invitations(
                    &resolved.connection_string,
                    workspace_id,
                    expiry_batch_size,
                )
                .await
                {
                    Ok(count) => {
                        checked += 1;
                        cleared += count;
                    }
                    Err(err) => {
                        failures += 1;
                        tracing::warn!(%workspace_id, error = %err, "invitation expiry workspace sweep failed");
                    }
                }
            }
            Err(err) => {
                failures += 1;
                tracing::warn!(%workspace_id, error = %err, "invitation expiry credential resolve failed");
            }
        }
        last_id = Some(workspace_id);
    }

    let next_after = if (rows.len() as i64) < workspace_batch_size {
        None
    } else {
        last_id
    };

    Ok(InvitationExpirySweepResult {
        workspaces_checked: checked,
        invitations_cleared: cleared,
        failures,
        next_after,
    })
}

async fn expire_workspace_invitations(
    conn_str: &str,
    workspace_id: Uuid,
    limit: i64,
) -> Result<u64, WorkspaceStorageError> {
    let names = workspace_names_from_uuid(workspace_id);
    let mut client = tulipfarm_db::connect_direct(
        conn_str,
        Some("pg_catalog"),
        Duration::from_secs(5),
        Some(10_000),
    )
    .await?;
    let tx = client.transaction().await?;
    tx.execute("SELECT set_config('search_path', 'pg_catalog', true)", &[])
        .await?;
    fence_workspace_access(&tx, workspace_id, false).await?;

    let invitations = qualified(&names.schema, "tf_invitations");
    let count = tx
        .execute(
            &format!(
                "UPDATE {invitations} SET copy_material = NULL \
                 WHERE id IN (SELECT id FROM {invitations} WHERE expires_at <= clock_timestamp() AND copy_material IS NOT NULL ORDER BY expires_at, id LIMIT $1) \
                   AND expires_at <= clock_timestamp()"
            ),
            &[&limit],
        )
        .await?;

    tx.commit().await?;
    Ok(count)
}
