//! Lazy Postgres connection pool builder backed by `tokio-postgres` + `deadpool-postgres` + `rustls`.

use deadpool_postgres::{Config, ManagerConfig, Pool, RecyclingMethod, Runtime};
use rustls::ClientConfig;
use std::str::FromStr;
use thiserror::Error;
use tokio_postgres::NoTls;
use tokio_postgres_rustls::MakeRustlsConnect;

#[derive(Debug, Error)]
pub enum DbError {
    #[error("invalid postgres connection string: {0}")]
    InvalidUrl(String),
    #[error("failed to create postgres pool: {0}")]
    PoolBuild(String),
}

fn tls_mode_from_url(database_url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(database_url) else {
        return false;
    };
    for (k, v) in parsed.query_pairs() {
        if k.eq_ignore_ascii_case("sslmode") {
            return !v.eq_ignore_ascii_case("disable");
        }
    }
    // Default to non-TLS for loopback addresses, TLS otherwise.
    !matches!(
        parsed.host_str(),
        Some("127.0.0.1" | "localhost" | "::1" | "host.docker.internal")
    )
}

fn rustls_connector() -> MakeRustlsConnect {
    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let tls_config = ClientConfig::builder()
        .with_root_certificates(root_store)
        .with_no_client_auth();
    MakeRustlsConnect::new(tls_config)
}

/// Builds a lazy `deadpool_postgres::Pool` from a standard PostgreSQL URI.
/// Does not open a socket until the first `.get().await`, matching Node `pg.Pool` behavior.
pub fn create_pool(database_url: &str, max_size: usize) -> Result<Pool, DbError> {
    // Validate syntax upfront via tokio-postgres URI parser.
    let _ = tokio_postgres::Config::from_str(database_url)
        .map_err(|e| DbError::InvalidUrl(e.to_string()))?;

    let mut cfg = Config::new();
    cfg.url = Some(database_url.to_string());
    cfg.manager = Some(ManagerConfig {
        recycling_method: RecyclingMethod::Fast,
    });
    cfg.pool = Some(deadpool_postgres::PoolConfig::new(max_size.max(1)));

    if tls_mode_from_url(database_url) {
        cfg.create_pool(Some(Runtime::Tokio1), rustls_connector())
            .map_err(|e| DbError::PoolBuild(e.to_string()))
    } else {
        cfg.create_pool(Some(Runtime::Tokio1), NoTls)
            .map_err(|e| DbError::PoolBuild(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_tls_mode_from_url() {
        assert!(!tls_mode_from_url(
            "postgres://u:p@127.0.0.1:5432/tulipfarm"
        ));
        assert!(!tls_mode_from_url(
            "postgres://u:p@db.example.com:5432/tf?sslmode=disable"
        ));
        assert!(tls_mode_from_url(
            "postgres://u:p@db.example.com:5432/tf?sslmode=require"
        ));
        assert!(tls_mode_from_url(
            "postgres://u:p@rds.amazonaws.com:5432/tf"
        ));
    }

    #[test]
    fn creates_lazy_pool_without_connecting() {
        let pool = create_pool("postgres://u:p@127.0.0.1:5432/tulipfarm", 4).expect("lazy pool");
        assert_eq!(pool.status().max_size, 4);
    }
}
