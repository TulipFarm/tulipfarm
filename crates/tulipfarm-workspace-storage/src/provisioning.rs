use async_trait::async_trait;
use tokio_postgres::{Client, GenericClient, NoTls, Transaction};
use tracing::debug;

use crate::credentials::Capability;
use crate::error::{Result, StorageError};
use crate::migrations::{CommonMigration, apply_common_migrations, lock_rollout_target};
use crate::names::{
    WorkspaceNames, common_compatibility, escape_identifier, escape_literal, qualified,
    workspace_names,
};

/// Optional extension hooks invoked during workspace provisioning and readiness.
#[async_trait]
pub trait ProvisionHooks: Send + Sync {
    async fn after_common_migrations(
        &self,
        _tx: &Transaction<'_>,
        _names: &WorkspaceNames,
    ) -> Result<()> {
        Ok(())
    }

    async fn on_workspace_ready(&self, _workspace_id: &str) -> Result<()> {
        Ok(())
    }
}

/// Default no-op hooks implementation for OSS deployments.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopProvisionHooks;

#[async_trait]
impl ProvisionHooks for NoopProvisionHooks {}

/// Plaintext role passwords used when provisioning a workspace schema and roles.
#[derive(Debug, Clone)]
pub struct WorkspaceRolePasswords {
    pub runtime: String,
    pub migration: String,
    pub confirmation: String,
}

/// Inputs for `provision_workspace`.
#[derive(Debug, Clone)]
pub struct ProvisionInput<'a> {
    pub workspace_id: &'a str,
    pub passwords: &'a WorkspaceRolePasswords,
    pub migrations: &'a [CommonMigration],
    pub publish_rollout_target: bool,
}

/// Result of `provision_workspace`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvisionResult {
    pub names: WorkspaceNames,
    pub common_version: i32,
}

/// Transaction handle passed to maintenance callbacks.
pub struct MaintenanceTransaction<'a> {
    pub tx: Transaction<'a>,
    pub schema: String,
    pub workspace_id: String,
    pub capability: Capability,
    pub common_version: i32,
}

/// Timeout overrides for a maintenance transaction.
#[derive(Debug, Clone, Copy, Default)]
pub struct TransactionTimeouts {
    pub lock_timeout_ms: Option<u64>,
    pub statement_timeout_ms: Option<u64>,
    pub transaction_timeout_ms: Option<u64>,
}

/// Opens a direct connection to a workspace database using a decrypted role connection string,
/// checks common migration compatibility, runs `f` inside a transaction, and commits.
pub async fn with_maintenance_transaction<F, T>(
    connection_string: &str,
    workspace_id: &str,
    capability: Capability,
    timeouts: TransactionTimeouts,
    f: F,
) -> Result<T>
where
    F: for<'a, 'b> AsyncFnOnce(&'a mut MaintenanceTransaction<'b>) -> Result<T>,
{
    let names = workspace_names(workspace_id)?;
    let (mut client, connection) = tokio_postgres::connect(connection_string, NoTls).await?;
    tokio::spawn(async move {
        if let Err(err) = connection.await {
            debug!(error = %err, "workspace maintenance connection closed");
        }
    });

    let tx = client.transaction().await?;
    if let Some(ms) = timeouts.lock_timeout_ms {
        tx.execute(&format!("SET LOCAL lock_timeout = '{ms}ms'"), &[])
            .await?;
    }
    if let Some(ms) = timeouts.statement_timeout_ms {
        tx.execute(&format!("SET LOCAL statement_timeout = '{ms}ms'"), &[])
            .await?;
    }
    if let Some(ms) = timeouts.transaction_timeout_ms {
        tx.execute(&format!("SET LOCAL transaction_timeout = '{ms}ms'"), &[])
            .await?;
    }

    let common_version = read_common_version(&tx, &names.schema).await?;
    let compat = common_compatibility();
    if common_version < compat.minimum || common_version > compat.maximum {
        return Err(StorageError::IncompatibleVersion {
            version: common_version,
            min: compat.minimum,
            max: compat.maximum,
        });
    }

    let mut mtx = MaintenanceTransaction {
        tx,
        schema: names.schema,
        workspace_id: names.workspace_id,
        capability,
        common_version,
    };
    let output = f(&mut mtx).await?;
    mtx.tx.commit().await?;
    Ok(output)
}

/// Reads the highest installed common migration number from `tf_common_migrations`.
pub async fn read_common_version<C: GenericClient>(client: &C, schema: &str) -> Result<i32> {
    let ledger = qualified(schema, "tf_common_migrations");
    let row = client
        .query_opt(
            &format!("SELECT name FROM {ledger} ORDER BY name DESC LIMIT 1"),
            &[],
        )
        .await?;
    let Some(row) = row else {
        return Ok(0);
    };
    let name: String = row.get("name");
    let prefix = name.split('_').next().unwrap_or("0");
    prefix.parse::<i32>().map_err(|e| {
        StorageError::Migration(format!("invalid migration name '{name}' in ledger: {e}"))
    })
}

/// Builds a Postgres URL overriding the username and password for a workspace role.
pub fn build_role_connection_url(endpoint_url: &str, role: &str, password: &str) -> Result<String> {
    let mut parsed = url::Url::parse(endpoint_url).map_err(|e| {
        StorageError::InvalidInput(format!("invalid workspace database endpoint URL: {e}"))
    })?;
    parsed.set_username(role).map_err(|()| {
        StorageError::InvalidInput("failed to set role username on URL".to_owned())
    })?;
    parsed.set_password(Some(password)).map_err(|()| {
        StorageError::InvalidInput("failed to set role password on URL".to_owned())
    })?;
    Ok(parsed.to_string())
}

/// Checks whether pgvector (`vector` extension) is installed in the database.
pub async fn pgvector_installed<C: GenericClient>(client: &C) -> Result<bool> {
    let row = client
        .query_opt("SELECT 1 FROM pg_extension WHERE extname = 'vector'", &[])
        .await?;
    Ok(row.is_some())
}

/// Checks whether online capture prerequisites (`tf_table_dirty` & `tf_table_triggers`) are installed.
pub async fn online_capture_ready<C: GenericClient>(client: &C, schema: &str) -> Result<bool> {
    let dirty = qualified(schema, "tf_table_dirty");
    let triggers = qualified(schema, "tf_table_triggers");
    let row = client
        .query_one(
            "SELECT to_regclass($1)::text IS NOT NULL AND to_regclass($2)::text IS NOT NULL AS ready",
            &[&dirty, &triggers],
        )
        .await?;
    Ok(row.get("ready"))
}

/// Provisions a workspace's Postgres roles, schema, grants, and common migrations idempotently.
pub async fn provision_workspace(
    client: &mut Client,
    input: &ProvisionInput<'_>,
    hooks: &dyn ProvisionHooks,
) -> Result<ProvisionResult> {
    let names = workspace_names(input.workspace_id)?;
    let tx = client.transaction().await?;

    if input.publish_rollout_target {
        lock_rollout_target(&tx, input.migrations, true).await?;
    } else {
        lock_rollout_target(&tx, input.migrations, false).await?;
    }

    ensure_role(&tx, &names.runtime, Some(&input.passwords.runtime), true).await?;
    ensure_role(
        &tx,
        &names.migration,
        Some(&input.passwords.migration),
        true,
    )
    .await?;
    ensure_role(
        &tx,
        &names.confirmation,
        Some(&input.passwords.confirmation),
        true,
    )
    .await?;
    ensure_role(&tx, &names.custom_owner, None, false).await?;

    let schema_ident = escape_identifier(&names.schema);
    let runtime_ident = escape_identifier(&names.runtime);
    let migration_ident = escape_identifier(&names.migration);
    let confirmation_ident = escape_identifier(&names.confirmation);
    let owner_ident = escape_identifier(&names.custom_owner);

    tx.batch_execute(&format!(
        "CREATE SCHEMA IF NOT EXISTS {schema_ident};
         REVOKE ALL ON SCHEMA {schema_ident} FROM PUBLIC;
         REVOKE CREATE ON SCHEMA public FROM {runtime_ident}, {migration_ident}, {confirmation_ident}, {owner_ident};
         GRANT USAGE ON SCHEMA {schema_ident} TO {runtime_ident}, {migration_ident}, {confirmation_ident}, {owner_ident};
         GRANT CREATE ON SCHEMA {schema_ident} TO {migration_ident}, {owner_ident};
         GRANT {owner_ident} TO {migration_ident};
         ALTER ROLE {runtime_ident} SET search_path = {schema_ident};
         ALTER ROLE {migration_ident} SET search_path = {schema_ident};
         ALTER ROLE {confirmation_ident} SET search_path = {schema_ident};"
    ))
    .await?;

    let applied_count = apply_common_migrations(&tx, &names.workspace_id, input.migrations).await?;
    grant_workspace_settings_authority(&tx, &names).await?;
    hooks.after_common_migrations(&tx, &names).await?;

    tx.commit().await?;

    let common_version = input
        .migrations
        .last()
        .map(|m| m.version)
        .unwrap_or(applied_count as i32);

    Ok(ProvisionResult {
        names,
        common_version,
    })
}

async fn ensure_role<C: GenericClient>(
    client: &C,
    role: &str,
    password: Option<&str>,
    can_login: bool,
) -> Result<()> {
    let role_ident = escape_identifier(role);
    let login_clause = if can_login { "LOGIN" } else { "NOLOGIN" };
    let password_clause = match password {
        Some(pw) => format!(" PASSWORD {}", escape_literal(pw)),
        None => String::new(),
    };
    let exists = client
        .query_opt("SELECT 1 FROM pg_roles WHERE rolname = $1", &[&role])
        .await?
        .is_some();
    if exists {
        client
            .execute(
                &format!("ALTER ROLE {role_ident} WITH {login_clause} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT{password_clause}"),
                &[],
            )
            .await?;
    } else {
        client
            .execute(
                &format!("CREATE ROLE {role_ident} WITH {login_clause} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT{password_clause}"),
                &[],
            )
            .await?;
    }
    Ok(())
}

/// Grants workspace settings authority to the runtime role if `tf_workspace_settings` exists.
pub async fn grant_workspace_settings_authority<C: GenericClient>(
    client: &C,
    names: &WorkspaceNames,
) -> Result<()> {
    let settings = qualified(&names.schema, "tf_workspace_settings");
    let exists: bool = client
        .query_one("SELECT to_regclass($1)::text AS rel", &[&settings])
        .await?
        .get::<_, Option<String>>("rel")
        .is_some();
    if !exists {
        return Ok(());
    }
    let runtime_ident = escape_identifier(&names.runtime);
    client
        .execute(
            &format!("GRANT SELECT, INSERT, UPDATE ON TABLE {settings} TO {runtime_ident}"),
            &[],
        )
        .await?;
    Ok(())
}

/// Verifies that a workspace's roles are isolated (no superuser/createdb/createrole,
/// no CREATE on public, and schema privileges properly scoped).
pub async fn verify_workspace_isolation<C: GenericClient>(
    client: &C,
    workspace_id: &str,
) -> Result<()> {
    let names = workspace_names(workspace_id)?;
    let roles = [
        names.runtime.as_str(),
        names.migration.as_str(),
        names.confirmation.as_str(),
        names.custom_owner.as_str(),
    ];

    for role in roles {
        let row = client
            .query_opt(
                "SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
                 FROM pg_roles WHERE rolname = $1",
                &[&role],
            )
            .await?
            .ok_or_else(|| StorageError::Isolation(format!("missing role {role}")))?;
        let rolsuper: bool = row.get("rolsuper");
        let rolcreatedb: bool = row.get("rolcreatedb");
        let rolcreaterole: bool = row.get("rolcreaterole");
        let rolbypassrls: bool = row.get("rolbypassrls");
        if rolsuper || rolcreatedb || rolcreaterole || rolbypassrls {
            return Err(StorageError::Isolation(format!(
                "role {role} has forbidden elevated privileges"
            )));
        }

        let public_create: bool = client
            .query_one(
                "SELECT has_schema_privilege($1, 'public', 'CREATE') AS ok",
                &[&role],
            )
            .await?
            .get("ok");
        if public_create {
            return Err(StorageError::Isolation(format!(
                "role {role} must not have CREATE on public schema"
            )));
        }

        let schema_usage: bool = client
            .query_one(
                "SELECT has_schema_privilege($1, $2, 'USAGE') AS ok",
                &[&role, &names.schema],
            )
            .await?
            .get("ok");
        if !schema_usage {
            return Err(StorageError::Isolation(format!(
                "role {role} missing USAGE on {}",
                names.schema
            )));
        }
    }

    let _ = pgvector_installed(client).await?;
    let _ = online_capture_ready(client, &names.schema).await?;
    Ok(())
}
