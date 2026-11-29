//! Workspace authorization lock: advisory queue + `tf_authorization_lock` row lock
//! with savepoint retry on `55P03` (lock_not_available) and `40P01` (deadlock_detected).

use crate::error::{AccessError, Result};
use rand::Rng as _;
use std::time::{Duration, Instant};
use tokio_postgres::GenericClient;
use tokio_postgres::error::SqlState;

const DEFAULT_LOCK_BUDGET_MS: u64 = 15_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockMode {
    Read,
    Write,
}

pub fn quote_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

pub fn qualified_table(schema: &str, name: &str) -> String {
    format!("{}.{}", quote_ident(schema), quote_ident(name))
}

fn is_retryable_lock_error(err: &tokio_postgres::Error) -> bool {
    matches!(
        err.code(),
        Some(&SqlState::LOCK_NOT_AVAILABLE) | Some(&SqlState::T_R_DEADLOCK_DETECTED)
    )
}

/// Acquire the workspace authorization lock inside an active Postgres transaction.
pub async fn lock_authorization<C: GenericClient>(
    client: &C,
    schema: &str,
    mode: LockMode,
    retry: bool,
    budget_ms: Option<u64>,
) -> Result<()> {
    let lock_table = qualified_table(schema, "tf_authorization_lock");
    let wait_sql = match mode {
        LockMode::Write => format!(
            "SELECT authorization_lock.id \
             FROM (SELECT pg_advisory_xact_lock(hashtextextended($1, 518204))) queue, \
                  {lock_table} authorization_lock \
             WHERE authorization_lock.id = 1 FOR UPDATE OF authorization_lock"
        ),
        LockMode::Read => format!(
            "SELECT authorization_lock.id \
             FROM (SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 518204))) queue, \
                  {lock_table} authorization_lock \
             WHERE authorization_lock.id = 1 FOR SHARE OF authorization_lock"
        ),
    };

    if !retry {
        let rows = client.query(&wait_sql, &[&schema]).await?;
        if rows.len() != 1 {
            return Err(AccessError::Denied);
        }
        return Ok(());
    }

    if mode == LockMode::Read {
        let try_sql = format!(
            "SELECT authorization_lock.id \
             FROM (SELECT pg_try_advisory_xact_lock_shared(hashtextextended($1, 518204)) AS taken) queue, \
                  {lock_table} authorization_lock \
             WHERE queue.taken AND authorization_lock.id = 1 FOR SHARE OF authorization_lock SKIP LOCKED"
        );
        let rows = client.query(&try_sql, &[&schema]).await?;
        if rows.len() == 1 {
            return Ok(());
        }
    }

    let budget = Duration::from_millis(budget_ms.unwrap_or(DEFAULT_LOCK_BUDGET_MS));
    let started = Instant::now();
    let mut retries: u32 = 0;

    loop {
        client
            .batch_execute("SAVEPOINT tf_authorization_lock")
            .await?;
        match client.query(&wait_sql, &[&schema]).await {
            Ok(rows) => {
                client
                    .batch_execute("RELEASE SAVEPOINT tf_authorization_lock")
                    .await?;
                if rows.len() != 1 {
                    return Err(AccessError::Denied);
                }
                return Ok(());
            }
            Err(err) if is_retryable_lock_error(&err) => {
                let base_ms = (50u64.saturating_mul(1u64 << retries.min(10))).min(1_000) as f64;
                let jitter: f64 = rand::rng().random_range(0.5..1.5);
                let backoff = Duration::from_millis((base_ms * jitter) as u64);
                if started.elapsed() + backoff >= budget {
                    return Err(AccessError::Database(err));
                }
                client
                    .batch_execute(
                        "ROLLBACK TO SAVEPOINT tf_authorization_lock; \
                         RELEASE SAVEPOINT tf_authorization_lock;",
                    )
                    .await?;
                tokio::time::sleep(backoff).await;
                retries = retries.saturating_add(1);
            }
            Err(err) => return Err(AccessError::Database(err)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_identifiers_safely() {
        assert_eq!(quote_ident("ws_123"), "\"ws_123\"");
        assert_eq!(quote_ident("weird\"name"), "\"weird\"\"name\"");
        assert_eq!(
            qualified_table("ws_123", "tf_memberships"),
            "\"ws_123\".\"tf_memberships\""
        );
    }
}
