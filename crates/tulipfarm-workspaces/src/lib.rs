#![forbid(unsafe_code)]

mod conversation;
mod entry;
mod history;
pub mod history_sources;
pub use conversation::ConversationRead;
pub use entry::EntryError;

use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};
use chrono::{DateTime, SecondsFormat, Utc};
use deadpool_postgres::Transaction;
use futures_util::future::join_all;
use serde_json::{Value, json};
use tokio_postgres::{Row, error::SqlState, types::Type};
use tulipfarm_config::{DEFAULT_DATABASE_URL, env_map_with_secret_files, isolated_storage_enabled};
use tulipfarm_db::{Pool, WorkspaceRuntime, build_pool};
use tulipfarm_keyring::parse_keyring;
use uuid::Uuid;

use hmac::{Hmac, Mac};

pub fn adapter_key() -> Result<String> {
    let env = env_map_with_secret_files(&["BETTER_AUTH_SECRET"])?;
    let secret = env
        .get("BETTER_AUTH_SECRET")
        .filter(|s| !s.is_empty())
        .context("Workspace adapter requires BETTER_AUTH_SECRET")?;
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes())?;
    mac.update(b"workspace-adapter-v1");
    Ok(hex::encode(mac.finalize().into_bytes()))
}

#[derive(Debug, thiserror::Error)]
pub enum Failure {
    #[error("{0}")]
    Denied(String),
    #[error("{0}")]
    Unavailable(String),
    #[error("Workspace not found")]
    NotFound,
    #[error("This creation request was already used. Reload and try again.")]
    Conflict,
    #[error("This workspace URL is already taken.")]
    SlugTaken,
    #[error("internal-server-error")]
    Internal(#[from] anyhow::Error),
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Creation {
    input: Value,
    slug: String,
    max_workspaces_per_user: u64,
    requires_challenge: bool,
    #[serde(default)]
    bypass_user_limit: bool,
}

pub struct Store {
    pool: Pool,
    runtime: WorkspaceRuntime,
}

impl Store {
    pub async fn history_worker() -> Result<Self> {
        let store = Self::configured()?;
        let client = store.pool.get().await?;
        let allowed: bool = client.query_one(
            "SELECT NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
              AND NOT pg_has_role(current_user,d.datdba,'MEMBER')
              AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)
              AND NOT EXISTS (
                SELECT FROM pg_class c WHERE c.relnamespace='app'::regnamespace
                  AND c.relkind IN ('r','v','m','p','f')
                  AND (has_table_privilege(c.oid,'DELETE,TRUNCATE,TRIGGER')
                    OR has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES')
                    OR (c.oid <> 'app.workspace_storage'::regclass
                      AND has_any_column_privilege(c.oid,'SELECT')))
              )
              AND has_schema_privilege('app','USAGE')
              AND NOT has_schema_privilege('app','CREATE')
              AND NOT has_database_privilege(current_database(),'CREATE')
              AND (SELECT array_agg(attname::text ORDER BY attname)
                   FROM pg_attribute WHERE attrelid='app.workspace_storage'::regclass
                     AND attnum > 0 AND NOT attisdropped
                     AND has_column_privilege(attrelid,attnum,'SELECT'))
                  = ARRAY['generation','runtime_credential','stage','workspace_id']
             FROM pg_roles r JOIN pg_database d ON d.datname=current_database() WHERE r.rolname=current_user",
            &[],
        ).await?.try_get(0)?;
        ensure!(allowed, "restricted platform reader required");
        Ok(store)
    }

    pub fn platform_pool(&self) -> Pool {
        self.pool.clone()
    }

    pub fn configured() -> Result<Self> {
        let env = env_map_with_secret_files(&[
            "DATABASE_URL",
            "WORKSPACE_RUNTIME_KEY",
            "WORKSPACE_RUNTIME_PREVIOUS_KEYS",
        ])?;
        ensure!(
            isolated_storage_enabled(&env)?,
            "Workspace storage is unavailable"
        );
        let size = |name: &str, default: usize| -> Result<usize> {
            let Some(value) = env.get(name).filter(|s| !s.trim().is_empty()) else {
                return Ok(default);
            };
            let n = value
                .trim()
                .parse::<usize>()
                .with_context(|| format!("Invalid {name}"))?;
            ensure!(n > 0, "Invalid {name}");
            Ok(n)
        };
        let url = env
            .get("DATABASE_URL")
            .map(String::as_str)
            .unwrap_or(DEFAULT_DATABASE_URL);
        let pool = build_pool(url, 10, Some("app"))?;
        let runtime = WorkspaceRuntime::new(
            pool.clone(),
            parse_keyring(&env, "WORKSPACE_RUNTIME")?,
            size("WORKSPACE_STORAGE_MAX_POOLS", 8)?,
            size("WORKSPACE_STORAGE_CONNECTIONS_PER_POOL", 2)?,
            size("WORKSPACE_STORAGE_MAX_TRANSACTIONS", 8)?,
        );
        Ok(Self { pool, runtime })
    }

    async fn member(&self, id: Uuid, user: Uuid, locked: bool) -> Result<bool> {
        Ok(self
            .runtime
            .transaction(id, move |workspace| {
                Box::pin(async move {
                    if locked {
                        let lock = workspace.table("tf_authorization_lock");
                        workspace
                            .tx
                            .query_one(
                                &format!("SELECT id FROM {lock} WHERE id = 1 FOR SHARE"),
                                &[],
                            )
                            .await?;
                    }
                    Ok(tulipfarm_access::has_active_membership(
                        workspace.tx,
                        workspace.schema,
                        &user.to_string(),
                    )
                    .await?)
                })
            })
            .await?)
    }

    async fn candidates(&self, deadline: Instant, user: Uuid) -> Result<Vec<Row>, Failure> {
        let mut client = self.pool.get().await.map_err(incomplete)?;
        let tx = client
            .build_transaction()
            .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
            .read_only(true)
            .start()
            .await
            .map_err(incomplete)?;
        tx.batch_execute("SET LOCAL statement_timeout = '5s'; SET LOCAL idle_in_transaction_session_timeout = '60s'")
            .await.map_err(incomplete)?;
        check_time(deadline)?;
        let ids = if tx
            .query_one(
                "SELECT to_regprocedure('app.workspace_candidates(uuid)') IS NOT NULL",
                &[],
            )
            .await
            .map_err(incomplete)?
            .try_get::<_, bool>(0)
            .map_err(incomplete)?
        {
            tx.query_one("SELECT app.workspace_candidates($1)", &[&user])
                .await
                .map_err(incomplete)?
                .try_get::<_, Option<Vec<Uuid>>>(0)
                .map_err(incomplete)?
        } else {
            None
        };
        let rows = tx
            .query(
                "SELECT w.id,w.name,w.slug,w.icon,w.created_at,w.soul_commit
                     FROM app.workspaces w JOIN app.workspace_storage s ON s.workspace_id=w.id
                     WHERE s.stage='ready' AND ($1::uuid[] IS NULL OR w.id=ANY($1))
                     ORDER BY w.name,w.id LIMIT 1001",
                &[&ids],
            )
            .await
            .map_err(incomplete)?;
        if rows.len() > 1000 {
            return Err(Failure::Unavailable(
                "Workspace discovery exceeds its 1000-candidate safety limit".into(),
            ));
        }
        tx.commit().await.map_err(incomplete)?;
        Ok(rows)
    }

    pub async fn list(&self, user: &str) -> Result<Value, Failure> {
        let deadline = Instant::now() + Duration::from_secs(30);
        let user = Uuid::parse_str(user).map_err(incomplete)?;
        let rows = self.candidates(deadline, user).await?;
        let mut visible = Vec::new();
        for batch in rows.chunks(4) {
            check_time(deadline)?;
            let results = join_all(batch.iter().map(|row| async move {
                let id = row.try_get("id")?;
                if self.member(id, user, false).await? {
                    Ok::<_, anyhow::Error>(Some(workspace(row)?))
                } else {
                    Ok(None)
                }
            }))
            .await;
            for result in results {
                visible.extend(result.map_err(incomplete)?);
            }
        }
        check_time(deadline)?;
        Ok(Value::Array(visible))
    }

    pub async fn create<F: Future<Output = Result<Value, Failure>> + Send>(
        &self,
        user: &str,
        policy: Creation,
        action: impl Fn(Value) -> F + Sync,
    ) -> Result<Value, Failure> {
        let Creation {
            mut input,
            slug,
            max_workspaces_per_user,
            requires_challenge,
            bypass_user_limit,
        } = policy;
        let generated = input.get("slug").is_none();
        input["slug"] = slug.into();
        let mut verified = !requires_challenge;
        let limit = (!bypass_user_limit).then_some(max_workspaces_per_user);
        for attempt in 0..3 {
            let verify = async {
                if !verified {
                    action(json!({"action":"verify","token":input["challengeToken"]})).await?;
                    verified = true;
                }
                Ok(())
            };
            match self.reserve(user, &input, limit, verify).await {
                Err(Failure::SlugTaken) if generated && attempt < 2 => {
                    let data = action(json!({"action":"slug","name":input["name"]})).await?;
                    input["slug"] = data["slug"].clone();
                }
                other => {
                    let workspace = other?;
                    if workspace["status"] != "ready"
                        && action(json!({"action":"dispatch","id":workspace["id"]}))
                            .await
                            .is_err()
                    {
                        tracing::error!("Workspace setup queued for dispatch retry");
                    }
                    return Ok(workspace);
                }
            }
        }
        Err(Failure::SlugTaken)
    }

    async fn reserve(
        &self,
        user: &str,
        input: &Value,
        default_limit: Option<u64>,
        verify: impl Future<Output = Result<(), Failure>> + Send,
    ) -> Result<Value, Failure> {
        let user = Uuid::parse_str(user).context("Invalid user ID")?;
        let request = Uuid::parse_str(input["requestId"].as_str().context("Missing request ID")?)
            .context("Invalid request ID")?;
        let name = input["name"].as_str().context("Missing workspace name")?;
        let slug = input["slug"].as_str().context("Missing workspace slug")?;
        let icon = input["icon"].as_str();
        let mut client = self.pool.get().await.context("Platform connection")?;
        let tx = client.transaction().await.map_err(reservation_error)?;
        let limit = match default_limit {
            None => 0,
            Some(limit) => user_limit(&tx, user).await?.unwrap_or(limit),
        };
        if limit > 0 {
            lock(&tx, &format!("workspace-create-user:{user}")).await?;
        }
        lock(&tx, &format!("workspace-create:{user}:{request}")).await?;
        let existing = lookup(&tx, user, request).await?;
        let (row, inserted) = if let Some(row) = existing {
            (row, false)
        } else {
            if limit > 0 {
                let count: i64 = tx
                    .query_typed(
                        "SELECT count(*) FROM app.workspaces WHERE created_by = $1",
                        &[(&user, Type::UUID)],
                    )
                    .await
                    .map_err(reservation_error)?
                    .first()
                    .context("Missing workspace count")?
                    .try_get(0)
                    .map_err(reservation_error)?;
                if count as u64 >= limit {
                    return Err(Failure::Denied(
                        "You have reached the maximum number of workspaces for your account."
                            .into(),
                    ));
                }
            }
            verify.await?;
            let inserted = tx
                .query_typed(
                    "WITH created AS (
                    INSERT INTO app.workspaces (request_id, created_by, name, slug, icon)
                    VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING
                    RETURNING id, name, slug, icon, created_at, soul_commit, creation_name
                 ), reserved AS (
                    INSERT INTO app.workspace_storage (workspace_id) SELECT id FROM created
                 )
                 SELECT * FROM created",
                    &[
                        (&request, Type::UUID),
                        (&user, Type::UUID),
                        (&name, Type::TEXT),
                        (&slug, Type::TEXT),
                        (&icon, Type::TEXT),
                    ],
                )
                .await
                .map_err(reservation_error)?
                .pop();
            match inserted {
                Some(row) => (row, true),
                None => (
                    lookup(&tx, user, request)
                        .await?
                        .ok_or(Failure::SlugTaken)?,
                    false,
                ),
            }
        };
        if !inserted
            && matches!(
                row.try_get::<_, Option<&str>>("stage")
                    .map_err(reservation_error)?,
                None | Some("unavailable")
            )
        {
            return Err(not_found());
        }
        if row
            .try_get::<_, &str>("creation_name")
            .map_err(reservation_error)?
            != name
            || row.try_get::<_, &str>("slug").map_err(reservation_error)? != slug
        {
            return Err(Failure::Conflict);
        }
        let result = workspace(&row)?;
        tx.commit().await.map_err(reservation_error)?;
        drop(client);
        if !inserted
            && result["status"] == "ready"
            && !self
                .member(row.try_get("id").map_err(reservation_error)?, user, true)
                .await?
        {
            return Err(not_found());
        }
        Ok(result)
    }
}

async fn user_limit(tx: &Transaction<'_>, user: Uuid) -> Result<Option<u64>, Failure> {
    let value = tx
        .query_typed(
            "SELECT max_workspaces FROM app.users WHERE id=$1",
            &[(&user, Type::UUID)],
        )
        .await
        .map_err(reservation_error)?
        .pop()
        .map(|row| row.try_get::<_, Option<i32>>(0))
        .transpose()
        .map_err(reservation_error)?
        .flatten();
    Ok(value.and_then(|n| n.try_into().ok()))
}

async fn lock(tx: &Transaction<'_>, key: &str) -> Result<(), Failure> {
    tx.query_typed(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[(&key, Type::TEXT)],
    )
    .await
    .map_err(reservation_error)?;
    Ok(())
}

async fn lookup(tx: &Transaction<'_>, user: Uuid, request: Uuid) -> Result<Option<Row>, Failure> {
    tx.query_typed(
        "SELECT w.id, w.name, w.slug, w.icon, w.created_at, w.soul_commit, w.creation_name, s.stage
         FROM app.workspaces w LEFT JOIN app.workspace_storage s ON s.workspace_id = w.id
         WHERE w.created_by = $1 AND w.request_id = $2",
        &[(&user, Type::UUID), (&request, Type::UUID)],
    )
    .await
    .map(|mut rows| rows.pop())
    .map_err(reservation_error)
}

fn workspace(row: &Row) -> Result<Value> {
    let created: DateTime<Utc> = row.try_get("created_at")?;
    let commit: Option<&str> = row.try_get("soul_commit")?;
    let mut value = json!({
        "id": row.try_get::<_, Uuid>("id")?,
        "name": row.try_get::<_, &str>("name")?,
        "slug": row.try_get::<_, &str>("slug")?,
        "icon": row.try_get::<_, Option<&str>>("icon")?,
        "createdAt": created.to_rfc3339_opts(SecondsFormat::Millis, true),
        "status": "provisioning",
    });
    if let Some(commit) = commit.filter(|s| !s.is_empty()) {
        value["status"] = "ready".into();
        value["soulCommit"] = commit.into();
    }
    Ok(value)
}

fn check_time(deadline: Instant) -> Result<(), Failure> {
    if Instant::now() >= deadline {
        return Err(Failure::Unavailable(
            "Workspace discovery exceeded its time budget. Retry.".into(),
        ));
    }
    Ok(())
}

fn incomplete(error: impl Into<anyhow::Error>) -> Failure {
    let error = error.into();
    if let Some(db) = error.downcast_ref::<tokio_postgres::Error>()
        && !tulipfarm_error::DomainError::from(db).is_retryable()
    {
        return Failure::Internal(error);
    }
    log_failure(&error);
    Failure::Unavailable("Workspace discovery is incomplete. Retry.".into())
}

pub fn log_failure(error: &anyhow::Error) {
    let db = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<tokio_postgres::Error>());
    let state = db.and_then(|e| e.code()).map_or("", SqlState::code);
    let diagnostic = db
        .filter(|_| state.starts_with("42"))
        .and_then(|e| e.as_db_error())
        .map(|e| e.message());
    let reason = error
        .downcast_ref::<tulipfarm_db::DbError>()
        .and_then(|e| e.unavailable_code());
    tracing::error!(
        sqlstate = state,
        diagnostic,
        ?reason,
        "Workspace request failed"
    );
}

fn reservation_error(error: tokio_postgres::Error) -> Failure {
    Failure::Internal(error.into())
}

fn not_found() -> Failure {
    Failure::NotFound
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reservation_lock_serializes_retries_but_not_other_requests() -> Result<()> {
        let url = match std::env::var("TEST_ADMIN_DATABASE_URL") {
            Ok(url) => url,
            Err(std::env::VarError::NotPresent)
                if std::env::var("REQUIRE_POSTGRES_PARITY").as_deref() != Ok("1") =>
            {
                return Ok(());
            }
            Err(err) => return Err(err.into()),
        };
        let pool = build_pool(&url, 2, None)?;
        let mut first = pool.get().await?;
        let second = pool.get().await?;
        let tx = first.transaction().await?;
        let key = format!("workspace-create:{}:{}", Uuid::new_v4(), Uuid::new_v4());
        lock(&tx, &key).await?;
        let probe = "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))";
        assert!(
            !second
                .query_one(probe, &[&key])
                .await?
                .try_get::<_, bool>(0)?
        );
        assert!(
            second
                .query_one(probe, &[&format!("{key}:other")])
                .await?
                .try_get::<_, bool>(0)?
        );
        tx.commit().await?;
        assert!(
            second
                .query_one(probe, &[&key])
                .await?
                .try_get::<_, bool>(0)?
        );
        Ok(())
    }
}
