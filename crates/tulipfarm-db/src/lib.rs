#![forbid(unsafe_code)]

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub use deadpool_postgres::Pool;
pub mod status;
use deadpool_postgres::{Manager, ManagerConfig, RecyclingMethod, Runtime};
use rustls::RootCertStore;
use rustls_pki_types::CertificateDer;
use rustls_pki_types::pem::PemObject;
use thiserror::Error;
use tokio::sync::{Mutex, Semaphore};
use tokio_postgres::NoTls;
use tokio_postgres::config::SslMode;
use tokio_postgres::error::SqlState;
use tokio_postgres_rustls::MakeRustlsConnect;
use tulipfarm_keyring::{Keyring, VersionedEnvelope, decrypt_versioned, workspace_credential_aad};
use uuid::Uuid;

pub const COMMON_COMPATIBILITY_MIN: i32 = 1;
pub const COMMON_COMPATIBILITY_MAX: i32 = 191;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageUnavailableCode {
    Closed,
    QueueFull,
    WaitTimeout,
    CallerLeft,
    PoolCapacity,
    StaleCredential,
    IncompatibleVersion,
    Updating,
    Disabled,
}

#[derive(Debug, Error)]
pub enum DbError {
    #[error("Workspace storage unavailable ({0:?})")]
    Unavailable(StorageUnavailableCode),
    #[error("Database error: {0}")]
    Postgres(#[from] tokio_postgres::Error),
    #[error("Pool error: {0}")]
    Pool(#[from] deadpool_postgres::PoolError),
    #[error("Configuration error: {0}")]
    Config(String),
}

fn is_refused_pg_error(err: &tokio_postgres::Error) -> bool {
    if let Some(state) = err.code() {
        return matches!(
            *state,
            SqlState::T_R_SERIALIZATION_FAILURE
                | SqlState::T_R_DEADLOCK_DETECTED
                | SqlState::LOCK_NOT_AVAILABLE
                | SqlState::QUERY_CANCELED
                | SqlState::CANNOT_CONNECT_NOW
                | SqlState::SQLCLIENT_UNABLE_TO_ESTABLISH_SQLCONNECTION
        );
    }
    err.is_closed()
}

impl DbError {
    pub fn unavailable_code(&self) -> Option<StorageUnavailableCode> {
        match self {
            Self::Unavailable(code) => Some(*code),
            _ => None,
        }
    }

    pub fn is_refused_before_change(&self) -> bool {
        match self {
            Self::Postgres(err) => is_refused_pg_error(err),
            Self::Pool(deadpool_postgres::PoolError::Timeout(_)) => true,
            Self::Pool(deadpool_postgres::PoolError::Backend(err)) => is_refused_pg_error(err),
            _ => false,
        }
    }
}

pub fn workspace_schema(workspace_id: Uuid) -> String {
    format!("ws_{}", workspace_id.simple())
}

pub fn workspace_runtime_role(workspace_id: Uuid) -> String {
    format!("ws_{}_runtime", workspace_id.simple())
}

pub fn qualified_table(schema: &str, relation: &str) -> String {
    let escaped_schema = schema.replace('"', "\"\"");
    let escaped_relation = relation.replace('"', "\"\"");
    format!("\"{escaped_schema}\".\"{escaped_relation}\"")
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedPgUrl {
    sanitized: String,
    ssl_mode: SslMode,
    sslrootcert: Option<String>,
}

fn parse_pg_url(connection_string: &str) -> Result<ParsedPgUrl, DbError> {
    let mut parsed = url::Url::parse(connection_string)
        .map_err(|e| DbError::Config(format!("invalid postgres url: {e}")))?;
    let mut sslmode: Option<String> = None;
    let mut sslrootcert: Option<String> = None;
    let mut kept_pairs: Vec<(String, String)> = Vec::new();
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "sslmode" => sslmode = Some(v.into_owned()),
            "sslrootcert" => sslrootcert = Some(v.into_owned()),
            _ => kept_pairs.push((k.into_owned(), v.into_owned())),
        }
    }
    if kept_pairs.is_empty() {
        parsed.set_query(None);
    } else {
        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in &kept_pairs {
            ser.append_pair(k, v);
        }
        parsed.set_query(Some(&ser.finish()));
    }
    let ssl_mode = match sslmode.as_deref() {
        Some("disable") | None => SslMode::Disable,
        Some("allow" | "prefer") => SslMode::Prefer,
        Some("require" | "verify-ca" | "verify-full") => SslMode::Require,
        Some(other) => {
            return Err(DbError::Config(format!("unsupported sslmode: {other}")));
        }
    };
    let sslrootcert = sslrootcert
        .or_else(|| {
            std::env::var_os("PGSSLROOTCERT")
                .and_then(|v| v.into_string().ok())
                .filter(|v| !v.trim().is_empty())
        })
        .or_else(|| {
            std::env::var_os("NODE_EXTRA_CA_CERTS")
                .and_then(|v| v.into_string().ok())
                .filter(|v| !v.trim().is_empty())
        });
    Ok(ParsedPgUrl {
        sanitized: parsed.to_string(),
        ssl_mode,
        sslrootcert,
    })
}

fn validate_workspace_url(connection_string: &str, expected_role: &str) -> Result<(), DbError> {
    let parsed = url::Url::parse(connection_string)
        .map_err(|e| DbError::Config(format!("invalid workspace postgres url: {e}")))?;
    let username = url::form_urlencoded::parse(parsed.username().as_bytes())
        .next()
        .map(|(k, _)| k.into_owned())
        .unwrap_or_default();
    if username != expected_role {
        return Err(DbError::Config(format!(
            "workspace credential user mismatch: expected {expected_role}"
        )));
    }
    for (k, _) in parsed.query_pairs() {
        if k.eq_ignore_ascii_case("user") || k.eq_ignore_ascii_case("options") {
            return Err(DbError::Config(format!(
                "workspace credential url must not include query parameter '{k}'"
            )));
        }
    }
    Ok(())
}

fn tls_connector(sslrootcert: Option<&str>) -> Result<MakeRustlsConnect, DbError> {
    let mut roots = RootCertStore::empty();
    let certs = rustls_native_certs::load_native_certs();
    for cert in certs.certs {
        let _ = roots.add(cert);
    }
    connector_with_roots(roots, sslrootcert)
}

fn connector_with_roots(
    mut roots: RootCertStore,
    sslrootcert: Option<&str>,
) -> Result<MakeRustlsConnect, DbError> {
    if let Some(path) = sslrootcert {
        let pem_path = Path::new(path);
        let parsed = CertificateDer::pem_file_iter(pem_path)
            .map_err(|e| DbError::Config(format!("failed to read sslrootcert '{path}': {e}")))?;
        for cert_res in parsed {
            let cert = cert_res.map_err(|e| {
                DbError::Config(format!("failed to parse sslrootcert '{path}': {e}"))
            })?;
            roots
                .add(cert)
                .map_err(|e| DbError::Config(format!("failed to add sslrootcert '{path}': {e}")))?;
        }
    }
    let config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(MakeRustlsConnect::new(config))
}

fn build_pg_config(
    parsed: &ParsedPgUrl,
    search_path: Option<&str>,
    connect_timeout: Duration,
    statement_timeout_ms: Option<u64>,
) -> Result<tokio_postgres::Config, DbError> {
    let mut pg_config: tokio_postgres::Config = parsed
        .sanitized
        .parse()
        .map_err(|e| DbError::Config(format!("invalid postgres url: {e}")))?;
    pg_config.ssl_mode(parsed.ssl_mode);
    let mut opts = Vec::new();
    if let Some(sp) = search_path {
        opts.push(format!("-c search_path={sp}"));
    }
    if let Some(ms) = statement_timeout_ms {
        opts.push(format!("-c statement_timeout={ms}"));
    }
    if !opts.is_empty() {
        pg_config.options(opts.join(" "));
    }
    pg_config.connect_timeout(connect_timeout);
    Ok(pg_config)
}

pub fn build_pool(
    connection_string: &str,
    max_size: usize,
    search_path: Option<&str>,
) -> Result<Pool, DbError> {
    build_pool_with_timeouts(
        connection_string,
        max_size,
        search_path,
        Duration::from_secs(5),
        None,
    )
}

pub fn build_pool_with_timeouts(
    connection_string: &str,
    max_size: usize,
    search_path: Option<&str>,
    connect_timeout: Duration,
    statement_timeout_ms: Option<u64>,
) -> Result<Pool, DbError> {
    let parsed = parse_pg_url(connection_string)?;
    let pg_config = build_pg_config(&parsed, search_path, connect_timeout, statement_timeout_ms)?;
    let mgr_config = ManagerConfig {
        recycling_method: RecyclingMethod::Fast,
    };
    let pool = if parsed.ssl_mode != SslMode::Disable {
        let tls = tls_connector(parsed.sslrootcert.as_deref())?;
        let mgr = Manager::from_config(pg_config, tls, mgr_config);
        Pool::builder(mgr)
            .max_size(max_size)
            .runtime(Runtime::Tokio1)
            .wait_timeout(Some(connect_timeout))
            .build()
            .map_err(|e| DbError::Config(format!("pool build failed: {e}")))?
    } else {
        let mgr = Manager::from_config(pg_config, NoTls, mgr_config);
        Pool::builder(mgr)
            .max_size(max_size)
            .runtime(Runtime::Tokio1)
            .wait_timeout(Some(connect_timeout))
            .build()
            .map_err(|e| DbError::Config(format!("pool build failed: {e}")))?
    };
    Ok(pool)
}

pub async fn connect_direct(
    connection_string: &str,
    search_path: Option<&str>,
    connect_timeout: Duration,
    statement_timeout_ms: Option<u64>,
) -> Result<tokio_postgres::Client, DbError> {
    let parsed = parse_pg_url(connection_string)?;
    let pg_config = build_pg_config(&parsed, search_path, connect_timeout, statement_timeout_ms)?;
    if parsed.ssl_mode != SslMode::Disable {
        let tls = tls_connector(parsed.sslrootcert.as_deref())?;
        let (client, connection) = pg_config.connect(tls).await?;
        tokio::spawn(async move {
            if let Err(err) = connection.await {
                tracing::debug!(error = %err, "direct postgres tls connection closed");
            }
        });
        Ok(client)
    } else {
        let (client, connection) = pg_config.connect(NoTls).await?;
        tokio::spawn(async move {
            if let Err(err) = connection.await {
                tracing::debug!(error = %err, "direct postgres connection closed");
            }
        });
        Ok(client)
    }
}

struct CachedPool {
    generation: i64,
    envelope_json: String,
    pool: Pool,
    claims: usize,
    last_used: Instant,
}

struct PoolCache {
    entries: HashMap<Uuid, CachedPool>,
    lru: VecDeque<Uuid>,
}

impl PoolCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            lru: VecDeque::new(),
        }
    }

    fn touch(&mut self, workspace_id: Uuid) {
        self.lru.retain(|id| *id != workspace_id);
        self.lru.push_back(workspace_id);
    }

    fn evict_one_unclaimed(&mut self) -> Option<Pool> {
        let pos = self
            .lru
            .iter()
            .position(|id| self.entries.get(id).is_some_and(|entry| entry.claims == 0))?;
        let evict_id = self.lru.remove(pos)?;
        self.entries.remove(&evict_id).map(|entry| entry.pool)
    }
}

struct PoolLease {
    cache: Arc<Mutex<PoolCache>>,
    workspace_id: Uuid,
    generation: i64,
    pool: Pool,
}

impl Drop for PoolLease {
    fn drop(&mut self) {
        let cache = self.cache.clone();
        let workspace_id = self.workspace_id;
        let generation = self.generation;
        if let Ok(mut guard) = cache.try_lock() {
            if let Some(entry) = guard.entries.get_mut(&workspace_id)
                && entry.generation == generation
                && entry.claims > 0
            {
                entry.claims -= 1;
            }
        } else {
            tokio::spawn(async move {
                let mut guard = cache.lock().await;
                if let Some(entry) = guard.entries.get_mut(&workspace_id)
                    && entry.generation == generation
                    && entry.claims > 0
                {
                    entry.claims -= 1;
                }
            });
        }
    }
}

const STORED_CREDENTIAL_AGE: Duration = Duration::from_secs(1);

pub struct StoredCredential {
    generation: i64,
    value: serde_json::Value,
    stage: String,
    read_at: Instant,
}

impl StoredCredential {
    pub fn from_row(row: &tokio_postgres::Row, read_at: Instant) -> Result<Self, DbError> {
        Ok(Self {
            generation: i64::from(row.try_get::<_, i32>("generation")?),
            value: row.try_get("runtime_credential")?,
            stage: row.try_get("stage")?,
            read_at,
        })
    }
}

fn replaced_credential(error: &DbError) -> bool {
    let refused = |error: &tokio_postgres::Error| {
        matches!(
            error.code(),
            Some(&SqlState::INVALID_PASSWORD | &SqlState::INVALID_AUTHORIZATION_SPECIFICATION)
        )
    };
    match error {
        DbError::Unavailable(StorageUnavailableCode::StaleCredential) => true,
        DbError::Postgres(error) => refused(error),
        DbError::Pool(deadpool_postgres::PoolError::Backend(error)) => refused(error),
        _ => false,
    }
}

#[derive(Clone)]
pub struct WorkspaceRuntime {
    platform_pool: Pool,
    keyring: Arc<Keyring>,
    cache: Arc<Mutex<PoolCache>>,
    permits: Arc<Semaphore>,
    max_pools: usize,
    connections_per_pool: usize,
    wait_timeout: Duration,
    fenced: Arc<AtomicBool>,
}

impl WorkspaceRuntime {
    pub fn new(
        platform_pool: Pool,
        keyring: Keyring,
        max_pools: usize,
        connections_per_pool: usize,
        max_concurrent_transactions: usize,
    ) -> Self {
        Self {
            platform_pool,
            keyring: Arc::new(keyring),
            cache: Arc::new(Mutex::new(PoolCache::new())),
            permits: Arc::new(Semaphore::new(max_concurrent_transactions.max(1))),
            max_pools: max_pools.max(1),
            connections_per_pool: connections_per_pool.max(1),
            wait_timeout: Duration::from_secs(5),
            fenced: Arc::new(AtomicBool::new(false)),
        }
    }

    async fn stored_credential(&self, workspace_id: Uuid) -> Result<StoredCredential, DbError> {
        let client = self.platform_pool.get().await?;
        let read_at = Instant::now();
        let row = client
            .query_typed_opt(
                "SELECT generation, runtime_credential, stage FROM app.workspace_storage WHERE workspace_id = $1",
                &[(&workspace_id, tokio_postgres::types::Type::UUID)],
            )
            .await?;
        row.as_ref()
            .map(|row| StoredCredential::from_row(row, read_at))
            .transpose()?
            .ok_or(DbError::Unavailable(StorageUnavailableCode::Disabled))
    }

    async fn connect(
        &self,
        workspace_id: Uuid,
        stored: Option<StoredCredential>,
    ) -> Result<(PoolLease, deadpool_postgres::Object), DbError> {
        if let Some(stored) = stored.filter(|s| s.read_at.elapsed() < STORED_CREDENTIAL_AGE) {
            match self.open(workspace_id, stored).await {
                Err(error) if replaced_credential(&error) => {}
                result => return result,
            }
        }
        let stored = self.stored_credential(workspace_id).await?;
        self.open(workspace_id, stored).await
    }

    async fn open(
        &self,
        workspace_id: Uuid,
        stored: StoredCredential,
    ) -> Result<(PoolLease, deadpool_postgres::Object), DbError> {
        let lease = self.resolve_pool(workspace_id, stored).await?;
        let client = lease.pool.get().await?;
        Ok((lease, client))
    }

    async fn resolve_pool(
        &self,
        workspace_id: Uuid,
        stored: StoredCredential,
    ) -> Result<PoolLease, DbError> {
        let StoredCredential {
            generation,
            value: credential_value,
            stage,
            ..
        } = stored;
        if stage != "ready" {
            return Err(DbError::Unavailable(StorageUnavailableCode::Disabled));
        }
        let envelope_json = serde_json::to_string(&credential_value)
            .map_err(|e| DbError::Config(format!("invalid credential json: {e}")))?;

        {
            let mut cache = self.cache.lock().await;
            if let Some(existing) = cache.entries.get_mut(&workspace_id) {
                if generation < existing.generation {
                    return Err(DbError::Unavailable(
                        StorageUnavailableCode::StaleCredential,
                    ));
                }
                if existing.generation == generation && existing.envelope_json == envelope_json {
                    existing.claims += 1;
                    existing.last_used = Instant::now();
                    let pool = existing.pool.clone();
                    cache.touch(workspace_id);
                    return Ok(PoolLease {
                        cache: self.cache.clone(),
                        workspace_id,
                        generation,
                        pool,
                    });
                }
            }
        }

        let envelope: VersionedEnvelope = serde_json::from_value(credential_value)
            .map_err(|e| DbError::Config(format!("invalid credential envelope: {e}")))?;
        let aad = workspace_credential_aad(
            &workspace_id.to_string(),
            "runtime",
            generation,
            &envelope.key_id,
        )
        .map_err(|e| DbError::Config(e.to_string()))?;
        let conn_str = decrypt_versioned(&envelope, &self.keyring, &aad)
            .map_err(|e| DbError::Config(e.to_string()))?;
        let expected_role = workspace_runtime_role(workspace_id);
        validate_workspace_url(&conn_str, &expected_role)?;
        let new_pool = build_pool(&conn_str, self.connections_per_pool, Some("pg_catalog"))?;

        let mut displaced_pools: Vec<Pool> = Vec::new();
        let lease = {
            let mut cache = self.cache.lock().await;
            if let Some(existing) = cache.entries.get_mut(&workspace_id) {
                if generation < existing.generation {
                    displaced_pools.push(new_pool);
                    drop(cache);
                    for p in displaced_pools {
                        p.close();
                    }
                    return Err(DbError::Unavailable(
                        StorageUnavailableCode::StaleCredential,
                    ));
                }
                if existing.generation == generation && existing.envelope_json == envelope_json {
                    existing.claims += 1;
                    existing.last_used = Instant::now();
                    let pool = existing.pool.clone();
                    cache.touch(workspace_id);
                    displaced_pools.push(new_pool);
                    PoolLease {
                        cache: self.cache.clone(),
                        workspace_id,
                        generation,
                        pool,
                    }
                } else {
                    let old = std::mem::replace(
                        existing,
                        CachedPool {
                            generation,
                            envelope_json,
                            pool: new_pool.clone(),
                            claims: 1,
                            last_used: Instant::now(),
                        },
                    );
                    if old.claims == 0 {
                        displaced_pools.push(old.pool);
                    }
                    cache.touch(workspace_id);
                    PoolLease {
                        cache: self.cache.clone(),
                        workspace_id,
                        generation,
                        pool: new_pool,
                    }
                }
            } else {
                if cache.entries.len() >= self.max_pools {
                    if let Some(evicted) = cache.evict_one_unclaimed() {
                        displaced_pools.push(evicted);
                    } else {
                        displaced_pools.push(new_pool);
                        drop(cache);
                        for p in displaced_pools {
                            p.close();
                        }
                        return Err(DbError::Unavailable(StorageUnavailableCode::PoolCapacity));
                    }
                }
                cache.entries.insert(
                    workspace_id,
                    CachedPool {
                        generation,
                        envelope_json,
                        pool: new_pool.clone(),
                        claims: 1,
                        last_used: Instant::now(),
                    },
                );
                cache.touch(workspace_id);
                PoolLease {
                    cache: self.cache.clone(),
                    workspace_id,
                    generation,
                    pool: new_pool,
                }
            }
        };

        for p in displaced_pools {
            p.close();
        }
        Ok(lease)
    }

    pub async fn transaction<F, T>(&self, workspace_id: Uuid, f: F) -> Result<T, DbError>
    where
        F: for<'tx> FnOnce(
            WorkspaceTx<'tx>,
        ) -> std::pin::Pin<
            Box<dyn Future<Output = Result<T, DbError>> + Send + 'tx>,
        >,
    {
        self.transaction_with_error(workspace_id, f).await
    }

    pub async fn transaction_with_error<F, T, E>(&self, workspace_id: Uuid, f: F) -> Result<T, E>
    where
        E: From<DbError>,
        F: for<'tx> FnOnce(
            WorkspaceTx<'tx>,
        )
            -> std::pin::Pin<Box<dyn Future<Output = Result<T, E>> + Send + 'tx>>,
    {
        self.transaction_with_credential(workspace_id, None, f)
            .await
    }

    pub async fn transaction_with_credential<F, T, E>(
        &self,
        workspace_id: Uuid,
        stored: Option<StoredCredential>,
        f: F,
    ) -> Result<T, E>
    where
        E: From<DbError>,
        F: for<'tx> FnOnce(
            WorkspaceTx<'tx>,
        )
            -> std::pin::Pin<Box<dyn Future<Output = Result<T, E>> + Send + 'tx>>,
    {
        let _permit = tokio::time::timeout(self.wait_timeout, self.permits.acquire())
            .await
            .map_err(|_| DbError::Unavailable(StorageUnavailableCode::WaitTimeout))?
            .map_err(|_| DbError::Unavailable(StorageUnavailableCode::Closed))?;

        let (_lease, mut client) = self.connect(workspace_id, stored).await?;
        let tx = client.transaction().await.map_err(DbError::from)?;
        let schema = workspace_schema(workspace_id);
        let version = self.prepare_workspace(&tx, workspace_id, &schema).await?;
        let result = f(WorkspaceTx {
            tx: &tx,
            schema: &schema,
            version,
        })
        .await?;
        tx.commit().await.map_err(DbError::from)?;
        Ok(result)
    }

    async fn prepare_workspace(
        &self,
        tx: &deadpool_postgres::Transaction<'_>,
        workspace_id: Uuid,
        schema: &str,
    ) -> Result<i32, DbError> {
        let expected_role = workspace_runtime_role(workspace_id);
        let identity_sql = format!("SELECT {TRANSACTION_IDENTITY}");
        let access_params = [(
            &workspace_id as &(dyn tokio_postgres::types::ToSql + Sync),
            tokio_postgres::types::Type::UUID,
        )];
        let access = tx.query_typed_one(
            "SELECT app.workspace_access($1::uuid, false) AS allowed",
            &access_params,
        );
        let version_sql = format!(
            "SELECT count(*)::int AS version FROM {}",
            qualified_table(schema, "tf_common_migrations")
        );
        let version = tx.query_typed_one(&version_sql, &[]);

        let version = if self.fenced.load(Ordering::Relaxed) {
            let (identity, access, version) = tokio::join!(
                biased;
                tx.query_typed_one(&identity_sql, &[]),
                access,
                version,
            );
            require_identity(&identity?, &expected_role)?;
            if access
                .as_ref()
                .is_err_and(|error| error.code() == Some(&SqlState::UNDEFINED_FUNCTION))
            {
                self.fenced.store(false, Ordering::Relaxed);
            }
            require_access(&access?)?;
            version
        } else {
            let identity = tx
                .query_typed_one(&format!("{identity_sql}, {FENCE_INSTALLED}"), &[])
                .await?;
            require_identity(&identity, &expected_role)?;
            if identity.try_get("fenced")? {
                require_access(&access.await?)?;
                self.fenced.store(true, Ordering::Relaxed);
            }
            version.await
        };
        let version: i32 = version
            .map_err(|error| match error.code() {
                Some(&SqlState::UNDEFINED_TABLE | &SqlState::UNDEFINED_COLUMN) => {
                    DbError::Unavailable(StorageUnavailableCode::Updating)
                }
                _ => DbError::Postgres(error),
            })?
            .try_get("version")?;
        if !(COMMON_COMPATIBILITY_MIN..=COMMON_COMPATIBILITY_MAX).contains(&version) {
            return Err(DbError::Unavailable(
                StorageUnavailableCode::IncompatibleVersion,
            ));
        }

        Ok(version)
    }
}

const TRANSACTION_IDENTITY: &str = "pg_catalog.set_config('search_path', 'pg_catalog', true), \
    pg_catalog.set_config('statement_timeout', '30000', true), \
    pg_catalog.set_config('lock_timeout', '5000', true), \
    pg_catalog.set_config('idle_in_transaction_session_timeout', '30000', true), \
    session_user::text AS session_user, current_user::text AS current_user";

const FENCE_INSTALLED: &str = "EXISTS ( \
    SELECT 1 FROM pg_catalog.pg_proc p \
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
    WHERE n.nspname = 'app' AND p.proname = 'workspace_access' \
    ) AS fenced";

fn require_identity(row: &tokio_postgres::Row, expected_role: &str) -> Result<(), DbError> {
    let session_user: String = row.try_get("session_user")?;
    let current_user: String = row.try_get("current_user")?;
    if session_user != expected_role || current_user != expected_role {
        return Err(DbError::Config(format!(
            "workspace role mismatch: session={session_user}, current={current_user}, expected={expected_role}"
        )));
    }
    Ok(())
}

fn require_access(row: &tokio_postgres::Row) -> Result<(), DbError> {
    if row.try_get("allowed")? {
        Ok(())
    } else {
        Err(DbError::Unavailable(StorageUnavailableCode::Disabled))
    }
}

pub struct WorkspaceTx<'a> {
    pub tx: &'a deadpool_postgres::Transaction<'a>,
    pub schema: &'a str,
    pub version: i32,
}

impl<'a> WorkspaceTx<'a> {
    pub fn table(&self, relation: &str) -> String {
        qualified_table(self.schema, relation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sslmode_verify_full_and_rootcert() -> Result<(), Box<dyn std::error::Error>> {
        let parsed = parse_pg_url(
            "postgres://user:pass@db.example.com:5432/app?sslmode=verify-full&sslrootcert=/etc/ssl/rds.pem&application_name=gateway",
        )?;
        assert_eq!(parsed.ssl_mode, SslMode::Require);
        assert_eq!(parsed.sslrootcert.as_deref(), Some("/etc/ssl/rds.pem"));
        assert!(!parsed.sanitized.contains("sslmode"));
        assert!(!parsed.sanitized.contains("sslrootcert"));
        assert!(parsed.sanitized.contains("application_name=gateway"));
        let cfg = build_pg_config(&parsed, Some("app"), Duration::from_secs(5), None)?;
        assert_eq!(cfg.get_ssl_mode(), SslMode::Require);

        let local = parse_pg_url("postgres://user:pass@127.0.0.1:5432/app")?;
        assert_eq!(local.ssl_mode, SslMode::Disable);
        let local_cfg = build_pg_config(&local, None, Duration::from_secs(5), None)?;
        assert_eq!(local_cfg.get_ssl_mode(), SslMode::Disable);
        Ok(())
    }

    #[test]
    fn validates_workspace_url_role_and_params() -> Result<(), Box<dyn std::error::Error>> {
        let ws = Uuid::nil();
        let role = workspace_runtime_role(ws);
        let good = format!("postgres://{role}:secret@127.0.0.1:5432/postgres");
        validate_workspace_url(&good, &role)?;

        let wrong_user = "postgres://postgres:secret@127.0.0.1:5432/postgres";
        assert!(validate_workspace_url(wrong_user, &role).is_err());

        let with_options = format!(
            "postgres://{role}:secret@127.0.0.1:5432/postgres?options=-c%20search_path=app"
        );
        assert!(validate_workspace_url(&with_options, &role).is_err());
        Ok(())
    }
}
