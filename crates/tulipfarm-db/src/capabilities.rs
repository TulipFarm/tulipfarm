//! Port of `createMigrationCredentialResolver` from `packages/workspaces/src/capabilities.ts`.

use crate::names::workspace_names;
use deadpool_postgres::Pool;
use thiserror::Error;
use tulipfarm_keyring::{Keyring, decrypt_credential};
use url::Url;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum CapabilityError {
    #[error("workspace '{0}' is not ready in app.workspace_storage")]
    WorkspaceUnavailable(String),
    #[error("invalid workspace id: {0}")]
    InvalidWorkspaceId(String),
    #[error("pool error: {0}")]
    Pool(#[from] deadpool_postgres::PoolError),
    #[error("database error: {0}")]
    Database(#[from] tokio_postgres::Error),
    #[error("credential decryption failed: {0}")]
    Decryption(String),
    #[error("credential URL invalid or role mismatch: {0}")]
    RoleMismatch(String),
}

#[derive(Debug, Clone)]
pub struct ResolvedMigrationCredential {
    pub connection_string: String,
    pub schema: String,
}

#[derive(Clone)]
pub struct MigrationCredentialResolver {
    registry: Pool,
    keyring: Keyring,
}

impl MigrationCredentialResolver {
    pub fn new(registry: Pool, keyring: Keyring) -> Self {
        Self { registry, keyring }
    }

    pub async fn resolve(
        &self,
        workspace_id: &str,
    ) -> Result<ResolvedMigrationCredential, CapabilityError> {
        let parsed_uuid = Uuid::parse_str(workspace_id.trim())
            .map_err(|e| CapabilityError::InvalidWorkspaceId(e.to_string()))?;
        let names = workspace_names(workspace_id).map_err(CapabilityError::InvalidWorkspaceId)?;

        let client = self.registry.get().await?;
        let row = client
            .query_opt(
                "SELECT generation, migration_credential::text AS credential \
                 FROM app.workspace_storage \
                 WHERE workspace_id = $1 AND stage = 'ready'",
                &[&parsed_uuid],
            )
            .await?;

        let Some(row) = row else {
            return Err(CapabilityError::WorkspaceUnavailable(
                workspace_id.to_string(),
            ));
        };

        let generation: i32 = row.try_get("generation")?;
        let encrypted: String = row.try_get("credential")?;

        let connection_string = decrypt_credential(
            &self.keyring,
            &encrypted,
            &parsed_uuid.to_string(),
            "migration",
            generation,
        )
        .map_err(|e| CapabilityError::Decryption(e.to_string()))?;

        let parsed_url = Url::parse(&connection_string)
            .map_err(|e| CapabilityError::RoleMismatch(e.to_string()))?;
        let decoded_user = percent_decode_username(parsed_url.username());
        if decoded_user != names.migration {
            return Err(CapabilityError::RoleMismatch(format!(
                "expected role '{}', got '{}'",
                names.migration, decoded_user
            )));
        }

        Ok(ResolvedMigrationCredential {
            connection_string,
            schema: names.schema,
        })
    }
}

fn percent_decode_username(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(val) = u8::from_str_radix(&raw[i + 1..i + 3], 16)
        {
            out.push(val as char);
            i += 3;
            continue;
        }
        out.push(bytes[i] as char);
        i += 1;
    }
    out
}
