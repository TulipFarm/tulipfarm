//! Isolated per-workspace Postgres connection runtime.
//!
//! Parity with `packages/workspace-storage/src/runtime.ts` and `packages/workspaces/src/storage.ts`.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use deadpool_postgres::Pool;
use tokio::sync::{Mutex, Semaphore};
use tulipfarm_db::create_pool;
use tulipfarm_keyring::Keyring;
use url::Url;
use uuid::Uuid;

use crate::credentials::{Capability, CredentialBinding, decrypt_credential};
use crate::error::{Result, StorageError, StorageUnavailableCode};
use crate::names::{CommonCompatibility, qualified, workspace_names};

const MAX_CREDENTIAL_CACHE: usize = 1000;

/// Access mode for a workspace transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WorkspaceAccess {
    #[default]
    Shared,
    Exclusive,
}

/// Configuration for `WorkspaceRuntime`, mirroring `createWorkspaceRuntime`.
#[derive(Debug, Clone)]
pub struct WorkspaceRuntimeConfig {
    pub max_pools: usize,
    pub connections_per_pool: usize,
    pub max_concurrent_transactions: usize,
    pub wait_timeout: Duration,
    pub statement_timeout: Duration,
    pub idle_timeout: Duration,
}

impl Default for WorkspaceRuntimeConfig {
    fn default() -> Self {
        Self {
            max_pools: 8,
            connections_per_pool: 2,
            max_concurrent_transactions: 8,
            wait_timeout: Duration::from_secs(5),
            statement_timeout: Duration::from_secs(30),
            idle_timeout: Duration::from_secs(30),
        }
    }
}

impl WorkspaceRuntimeConfig {
    /// Loads runtime limits from standard `WORKSPACE_STORAGE_*` environment variables.
    pub fn from_env_map(env: &HashMap<String, String>) -> Self {
        let mut cfg = Self::default();
        if let Some(v) = parse_usize(env, "WORKSPACE_STORAGE_MAX_POOLS") {
            cfg.max_pools = v.clamp(1, 100);
        }
        if let Some(v) = parse_usize(env, "WORKSPACE_STORAGE_CONNECTIONS_PER_POOL") {
            cfg.connections_per_pool = v.clamp(1, 20);
        }
        if let Some(v) = parse_usize(env, "WORKSPACE_STORAGE_MAX_TRANSACTIONS") {
            cfg.max_concurrent_transactions = v.max(1);
        }
        if let Some(ms) = parse_u64(env, "WORKSPACE_STORAGE_IDLE_TIMEOUT_MS") {
            cfg.idle_timeout = Duration::from_millis(ms.max(1));
        }
        cfg
    }
}

fn parse_usize(env: &HashMap<String, String>, key: &str) -> Option<usize> {
    env.get(key)?.trim().parse::<usize>().ok()
}

fn parse_u64(env: &HashMap<String, String>, key: &str) -> Option<u64> {
    env.get(key)?.trim().parse::<u64>().ok()
}

/// Active isolated workspace transaction passed to callers.
pub struct WorkspaceTx<'a> {
    pub tx: deadpool_postgres::Transaction<'a>,
    pub schema: String,
    pub workspace_id: String,
    pub common_version: i32,
}

#[derive(Clone)]
struct CachedCredential {
    generation: i32,
    envelope: String,
    connection_string: String,
}

struct PoolEntry {
    pool: Pool,
    workspace_id: String,
    generation: i32,
    last_used: Instant,
    retiring: bool,
}

/// Manages per-workspace role pools, decrypted runtime credentials, admission control, and fencing.
pub struct WorkspaceRuntime {
    platform_pool: Pool,
    runtime_keyring: Keyring,
    config: WorkspaceRuntimeConfig,
    admission: Arc<Semaphore>,
    credentials: Mutex<HashMap<String, CachedCredential>>,
    generations: Mutex<HashMap<String, i32>>,
    pools: Mutex<HashMap<String, PoolEntry>>,
    fence_seen: AtomicBool,
    closed: AtomicBool,
}

impl WorkspaceRuntime {
    pub fn new(
        platform_pool: Pool,
        runtime_keyring: Keyring,
        config: WorkspaceRuntimeConfig,
    ) -> Self {
        let admission = Arc::new(Semaphore::new(config.max_concurrent_transactions.max(1)));
        Self {
            platform_pool,
            runtime_keyring,
            config,
            admission,
            credentials: Mutex::new(HashMap::new()),
            generations: Mutex::new(HashMap::new()),
            pools: Mutex::new(HashMap::new()),
            fence_seen: AtomicBool::new(false),
            closed: AtomicBool::new(false),
        }
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.admission.close();
    }

    async fn resolve_credential(&self, workspace_id: &str) -> Result<(i32, String)> {
        let ws_uuid = Uuid::parse_str(workspace_id)
            .map_err(|e| StorageError::InvalidInput(format!("invalid workspace id: {e}")))?;
        let client = self.platform_pool.get().await?;
        let row = client
            .query_opt(
                "SELECT generation, runtime_credential::text AS runtime_credential, stage \
                 FROM app.workspace_storage WHERE workspace_id = $1",
                &[&ws_uuid],
            )
            .await?;

        let Some(row) = row else {
            return Err(StorageError::Unavailable(StorageUnavailableCode::Disabled));
        };
        let stage: String = row.get("stage");
        if stage != "ready" {
            return Err(StorageError::Unavailable(StorageUnavailableCode::Disabled));
        }
        let generation: i32 = row.get("generation");
        let envelope: String = row
            .get::<_, Option<String>>("runtime_credential")
            .ok_or(StorageError::Unavailable(StorageUnavailableCode::Disabled))?;

        let connection_string = {
            let mut cache = self.credentials.lock().await;
            if let Some(cached) = cache.get(workspace_id)
                && cached.generation == generation
                && cached.envelope == envelope
            {
                cached.connection_string.clone()
            } else {
                let decrypted = decrypt_credential(
                    &self.runtime_keyring,
                    &CredentialBinding {
                        workspace_id: workspace_id.to_owned(),
                        capability: Capability::Runtime,
                        generation,
                    },
                    &envelope,
                )?;
                validate_runtime_url(workspace_id, &decrypted)?;
                if cache.len() >= MAX_CREDENTIAL_CACHE
                    && let Some(first_key) = cache.keys().next().cloned()
                {
                    cache.remove(&first_key);
                }
                cache.insert(
                    workspace_id.to_owned(),
                    CachedCredential {
                        generation,
                        envelope,
                        connection_string: decrypted.clone(),
                    },
                );
                decrypted
            }
        };

        let mut gens = self.generations.lock().await;
        if let Some(&latest) = gens.get(workspace_id)
            && generation < latest
        {
            return Err(StorageError::Unavailable(
                StorageUnavailableCode::StaleCredential,
            ));
        }
        gens.insert(workspace_id.to_owned(), generation);
        drop(gens);

        let mut pools = self.pools.lock().await;
        for entry in pools.values_mut() {
            if entry.workspace_id == workspace_id && entry.generation != generation {
                entry.retiring = true;
            }
        }

        Ok((generation, connection_string))
    }

    async fn pool_for(&self, workspace_id: &str, generation: i32, url: &str) -> Result<Pool> {
        let key = format!("{workspace_id}:{generation}");
        let mut pools = self.pools.lock().await;
        let now = Instant::now();

        // Evict retiring or idle pools.
        pools.retain(|_, entry| {
            !entry.retiring && now.duration_since(entry.last_used) < self.config.idle_timeout
        });

        if let Some(entry) = pools.get_mut(&key) {
            entry.last_used = now;
            return Ok(entry.pool.clone());
        }

        if pools.len() >= self.config.max_pools {
            let oldest_key = pools
                .iter()
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest_key {
                pools.remove(&k);
            } else {
                return Err(StorageError::Unavailable(
                    StorageUnavailableCode::PoolCapacity,
                ));
            }
        }

        let pool = create_pool(url, self.config.connections_per_pool)?;
        pools.insert(
            key,
            PoolEntry {
                pool: pool.clone(),
                workspace_id: workspace_id.to_owned(),
                generation,
                last_used: now,
                retiring: false,
            },
        );
        Ok(pool)
    }

    /// Lightweight unlocked membership check (no admission slot consumed), matching `hasCurrentMember`.
    pub async fn has_current_member(&self, workspace_id: &str, user_id: &str) -> Result<bool> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(StorageError::Unavailable(StorageUnavailableCode::Closed));
        }
        let ws_id = workspace_id.to_lowercase();
        let names = workspace_names(&ws_id)?;
        let user_uuid = Uuid::parse_str(user_id)
            .map_err(|e| StorageError::InvalidInput(format!("invalid user id: {e}")))?;
        let (generation, url) = self.resolve_credential(&ws_id).await?;
        let pool = self.pool_for(&ws_id, generation, &url).await?;
        let client = pool.get().await?;
        let table = qualified(&names.schema, "tf_memberships");
        let row = client
            .query_opt(
                &format!("SELECT 1 FROM {table} WHERE user_id = $1 AND removed_at IS NULL LIMIT 1"),
                &[&user_uuid],
            )
            .await?;
        Ok(row.is_some())
    }

    /// Executes `op` inside a fenced, schema-verified, isolated workspace transaction.
    /// Execute an operation inside a fenced, compatibility-checked workspace transaction.
    pub async fn transaction<T, F>(
        &self,
        workspace_id: &str,
        compatibility: CommonCompatibility,
        access: WorkspaceAccess,
        op: F,
    ) -> Result<T>
    where
        F: for<'a, 'b> FnOnce(
            &'a mut WorkspaceTx<'b>,
        ) -> Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>,
    {
        match self
            .transaction_try(workspace_id, compatibility, access, op)
            .await
        {
            Err(StorageError::Db(ref pg_err)) if is_missing_schema_object(pg_err) => {
                Err(StorageError::Unavailable(StorageUnavailableCode::Updating))
            }
            other => other,
        }
    }

    /// Execute an operation returning a custom domain error inside a fenced workspace transaction.
    /// Any `Err(E)` rolls back the transaction before returning.
    pub async fn transaction_try<T, E, F>(
        &self,
        workspace_id: &str,
        compatibility: CommonCompatibility,
        access: WorkspaceAccess,
        op: F,
    ) -> std::result::Result<T, E>
    where
        E: From<StorageError>,
        F: for<'a, 'b> FnOnce(
            &'a mut WorkspaceTx<'b>,
        ) -> Pin<
            Box<dyn Future<Output = std::result::Result<T, E>> + Send + 'a>,
        >,
    {
        if self.closed.load(Ordering::SeqCst) {
            return Err(StorageError::Unavailable(StorageUnavailableCode::Closed).into());
        }

        let _permit = tokio::time::timeout(self.config.wait_timeout, self.admission.acquire())
            .await
            .map_err(|_| StorageError::Unavailable(StorageUnavailableCode::WaitTimeout))?
            .map_err(|_| StorageError::Unavailable(StorageUnavailableCode::Closed))?;

        let ws_id = workspace_id.to_lowercase();
        let ws_uuid = Uuid::parse_str(&ws_id)
            .map_err(|e| StorageError::InvalidInput(format!("invalid workspace id: {e}")))?;
        let names = workspace_names(&ws_id)?;
        let (generation, url) = self.resolve_credential(&ws_id).await?;
        let pool = self.pool_for(&ws_id, generation, &url).await?;
        let mut client = pool.get().await.map_err(StorageError::from)?;
        let tx = client.transaction().await.map_err(StorageError::from)?;

        let stmt_ms = self.config.statement_timeout.as_millis();
        tx.batch_execute(&format!(
            "SET LOCAL search_path = pg_catalog; SET LOCAL statement_timeout = '{stmt_ms}ms';"
        ))
        .await
        .map_err(StorageError::from)?;

        // Verify runtime login identity and check fence function existence.
        let identity_row = tx
            .query_one(
                "SELECT session_user::text AS session_user, current_user::text AS current_user, \
                 EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
                         WHERE n.nspname = 'app' AND p.proname = 'workspace_access') AS fenced",
                &[],
            )
            .await
            .map_err(StorageError::from)?;
        let session_user: String = identity_row.get("session_user");
        let current_user: String = identity_row.get("current_user");
        let fenced: bool = identity_row.get("fenced");
        if session_user != names.runtime || current_user != names.runtime {
            return Err(
                StorageError::Isolation("Runtime login identity mismatch".to_owned()).into(),
            );
        }

        if fenced || self.fence_seen.load(Ordering::Relaxed) {
            let exclusive = access == WorkspaceAccess::Exclusive;
            let allowed_row = tx
                .query_one(
                    "SELECT app.workspace_access($1::uuid, $2::boolean) AS allowed",
                    &[&ws_uuid, &exclusive],
                )
                .await;
            match allowed_row {
                Ok(row) => {
                    self.fence_seen.store(true, Ordering::Relaxed);
                    let allowed: bool = row.get("allowed");
                    if !allowed {
                        return Err(
                            StorageError::Unavailable(StorageUnavailableCode::Disabled).into()
                        );
                    }
                }
                Err(err) if err.code().is_some_and(|c| c.code() == "42883") => {
                    self.fence_seen.store(false, Ordering::Relaxed);
                }
                Err(err) => return Err(StorageError::Db(err).into()),
            }
        }

        let migrations_table = qualified(&names.schema, "tf_common_migrations");
        let version: i32 = tx
            .query_one(
                &format!("SELECT count(*)::integer AS version FROM {migrations_table}"),
                &[],
            )
            .await
            .map_err(StorageError::from)?
            .get("version");

        if version < compatibility.minimum || version > compatibility.maximum {
            return Err(
                StorageError::Unavailable(StorageUnavailableCode::IncompatibleVersion).into(),
            );
        }

        let mut wtx = WorkspaceTx {
            tx,
            schema: names.schema,
            workspace_id: ws_id,
            common_version: version,
        };

        let result = op(&mut wtx).await;
        match result {
            Ok(val) => {
                wtx.tx.commit().await.map_err(StorageError::from)?;
                Ok(val)
            }
            Err(err) => {
                let _ = wtx.tx.rollback().await;
                Err(err)
            }
        }
    }
}

fn validate_runtime_url(workspace_id: &str, connection_string: &str) -> Result<()> {
    let url = Url::parse(connection_string)
        .map_err(|e| StorageError::Isolation(format!("invalid runtime connection URL: {e}")))?;
    if !matches!(url.scheme(), "postgres" | "postgresql") {
        return Err(StorageError::Isolation(
            "runtime connection URL must use postgres scheme".to_owned(),
        ));
    }
    let names = workspace_names(workspace_id)?;
    let username = percent_encoding::percent_decode_str(url.username()).decode_utf8_lossy();
    if username != names.runtime {
        return Err(StorageError::Isolation(
            "Runtime credential does not match the workspace login".to_owned(),
        ));
    }
    for (k, _) in url.query_pairs() {
        if k == "user" || k == "options" {
            return Err(StorageError::Isolation(
                "Runtime credential contains a role or session override".to_owned(),
            ));
        }
    }
    Ok(())
}

/// Undefined table (`42P01`), column (`42703`), object (`42704`), or function (`42883`).
fn is_missing_schema_object(err: &tokio_postgres::Error) -> bool {
    err.code()
        .is_some_and(|c| matches!(c.code(), "42P01" | "42703" | "42704" | "42883"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_runtime_url_username_and_forbids_overrides() {
        let ws = "d66cde96-892c-42e8-9307-14801bcce8cd";
        let names = workspace_names(ws).expect("names");
        let ok_url = format!(
            "postgresql://{}:secret@127.0.0.1:5432/tulipfarm",
            names.runtime
        );
        assert!(validate_runtime_url(ws, &ok_url).is_ok());

        let wrong_user = "postgresql://other_role:secret@127.0.0.1:5432/tulipfarm";
        assert!(validate_runtime_url(ws, wrong_user).is_err());

        let with_options = format!(
            "postgresql://{}:secret@127.0.0.1:5432/tulipfarm?options=-c+search_path%3Dpublic",
            names.runtime
        );
        assert!(validate_runtime_url(ws, &with_options).is_err());
    }

    #[test]
    fn parses_runtime_config_from_env() {
        let mut env = HashMap::new();
        env.insert("WORKSPACE_STORAGE_MAX_POOLS".into(), "16".into());
        env.insert("WORKSPACE_STORAGE_CONNECTIONS_PER_POOL".into(), "4".into());
        env.insert("WORKSPACE_STORAGE_MAX_TRANSACTIONS".into(), "12".into());
        env.insert("WORKSPACE_STORAGE_IDLE_TIMEOUT_MS".into(), "15000".into());
        let cfg = WorkspaceRuntimeConfig::from_env_map(&env);
        assert_eq!(cfg.max_pools, 16);
        assert_eq!(cfg.connections_per_pool, 4);
        assert_eq!(cfg.max_concurrent_transactions, 12);
        assert_eq!(cfg.idle_timeout, Duration::from_secs(15));
    }
}
