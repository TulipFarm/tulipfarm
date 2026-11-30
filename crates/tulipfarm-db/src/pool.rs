//! Lazy Postgres connection pool builder backed by `tokio-postgres` + `deadpool-postgres` + `rustls`.

use deadpool_postgres::{Config, ManagerConfig, Pool, RecyclingMethod, Runtime};
use futures_util::StreamExt as _;
use rustls::ClientConfig;
use rustls::pki_types::CertificateDer;
use rustls::pki_types::pem::PemObject;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use thiserror::Error;
use tokio::sync::mpsc;
use tokio_postgres::{AsyncMessage, Client, NoTls};
use tokio_postgres_rustls::MakeRustlsConnect;

const DEFAULT_RDS_CA_BUNDLE: &str = "/etc/ssl/certs/aws-rds-bundle.pem";

#[derive(Debug, Error)]
pub enum DbError {
    #[error("invalid postgres connection string: {0}")]
    InvalidUrl(String),
    #[error("failed to create postgres pool: {0}")]
    PoolBuild(String),
    #[error("failed to configure postgres TLS: {0}")]
    TlsConfig(String),
    #[error("failed to connect to postgres: {0}")]
    Connect(String),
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

/// tokio-postgres accepts only `disable`, `prefer` and `require` for `sslmode`. The rustls
/// connector always verifies the certificate chain and host name, so libpq's `verify-ca` and
/// `verify-full` are mapped to `require` without weakening the check.
fn tokio_postgres_url(database_url: &str) -> String {
    let Some((base, query)) = database_url.split_once('?') else {
        return database_url.to_string();
    };
    let query = query
        .split('&')
        .map(|pair| match pair.split_once('=') {
            Some((k, v))
                if k == "sslmode"
                    && (v.eq_ignore_ascii_case("verify-full")
                        || v.eq_ignore_ascii_case("verify-ca")) =>
            {
                "sslmode=require"
            }
            _ => pair,
        })
        .collect::<Vec<_>>()
        .join("&");
    format!("{base}?{query}")
}

/// Parses PEM-encoded X.509 certificates from `pem_bytes` and adds them to `root_store`.
pub fn load_extra_root_certs(
    root_store: &mut rustls::RootCertStore,
    pem_bytes: &[u8],
) -> Result<usize, DbError> {
    let mut certs = Vec::new();
    for item in CertificateDer::pem_slice_iter(pem_bytes) {
        let cert = item.map_err(|e| DbError::TlsConfig(format!("invalid PEM certificate: {e}")))?;
        certs.push(cert);
    }
    if certs.is_empty() {
        return Err(DbError::TlsConfig(
            "no PEM certificates found in CA bundle".to_string(),
        ));
    }
    let (added, _ignored) = root_store.add_parsable_certificates(certs);
    if added == 0 {
        return Err(DbError::TlsConfig(
            "no valid X.509 certificates could be added from CA bundle".to_string(),
        ));
    }
    Ok(added)
}

/// Builds a `RootCertStore` seeded with `webpki_roots` plus optional extra PEM root certs.
pub fn build_root_cert_store(
    extra_pem_path: Option<&Path>,
) -> Result<rustls::RootCertStore, DbError> {
    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    if let Some(path) = extra_pem_path {
        let pem_bytes = std::fs::read(path).map_err(|e| {
            DbError::TlsConfig(format!(
                "failed to read CA bundle '{}': {e}",
                path.display()
            ))
        })?;
        load_extra_root_certs(&mut root_store, &pem_bytes)?;
    }
    Ok(root_store)
}

fn default_ca_bundle_path() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("PGSSLROOTCERT") {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    let fallback = Path::new(DEFAULT_RDS_CA_BUNDLE);
    if fallback.is_file() {
        return Some(fallback.to_path_buf());
    }
    None
}

fn rustls_connector() -> Result<MakeRustlsConnect, DbError> {
    let root_store = build_root_cert_store(default_ca_bundle_path().as_deref())?;
    let tls_config = ClientConfig::builder_with_provider(std::sync::Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|e| DbError::TlsConfig(format!("failed to configure TLS protocol versions: {e}")))?
    .with_root_certificates(root_store)
    .with_no_client_auth();
    Ok(MakeRustlsConnect::new(tls_config))
}

/// Opens a direct `tokio_postgres::Client` using the same TLS rules as `create_pool`.
pub async fn connect_client(database_url: &str) -> Result<tokio_postgres::Client, DbError> {
    let database_url = &tokio_postgres_url(database_url);
    if tls_mode_from_url(database_url) {
        let tls = rustls_connector()?;
        let (client, connection) = tokio_postgres::connect(database_url, tls)
            .await
            .map_err(|e| DbError::Connect(e.to_string()))?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok(client)
    } else {
        let (client, connection) = tokio_postgres::connect(database_url, NoTls)
            .await
            .map_err(|e| DbError::Connect(e.to_string()))?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok(client)
    }
}

/// Builds a lazy `deadpool_postgres::Pool` from a standard PostgreSQL URI.
/// Does not open a socket until the first `.get().await`, matching Node `pg.Pool` behavior.
pub fn create_pool(database_url: &str, max_size: usize) -> Result<Pool, DbError> {
    let database_url = &tokio_postgres_url(database_url);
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
        let tls = rustls_connector()?;
        cfg.create_pool(Some(Runtime::Tokio1), tls)
            .map_err(|e| DbError::PoolBuild(e.to_string()))
    } else {
        cfg.create_pool(Some(Runtime::Tokio1), NoTls)
            .map_err(|e| DbError::PoolBuild(e.to_string()))
    }
}

/// Opens a dedicated Postgres connection suitable for `LISTEN`/`NOTIFY`.
/// Returns the client, an unbounded channel of `(channel, payload)` notifications,
/// and the connection driver task handle.
pub async fn connect_notification_client(
    database_url: &str,
) -> Result<
    (
        Client,
        mpsc::UnboundedReceiver<(String, String)>,
        tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>,
    ),
    DbError,
> {
    let database_url = &tokio_postgres_url(database_url);
    let pg_cfg = tokio_postgres::Config::from_str(database_url)
        .map_err(|e| DbError::InvalidUrl(e.to_string()))?;
    let (tx, rx) = mpsc::unbounded_channel();

    if tls_mode_from_url(database_url) {
        let tls = rustls_connector()?;
        let (client, mut conn) = pg_cfg
            .connect(tls)
            .await
            .map_err(|e| DbError::Connect(e.to_string()))?;
        let handle = tokio::spawn(async move {
            let mut stream = futures_util::stream::poll_fn(move |cx| conn.poll_message(cx));
            while let Some(item) = stream.next().await {
                match item {
                    Ok(AsyncMessage::Notification(n)) => {
                        let _ = tx.send((n.channel().to_string(), n.payload().to_string()));
                    }
                    Ok(_) => {}
                    Err(err) => return Err(err),
                }
            }
            Ok(())
        });
        Ok((client, rx, handle))
    } else {
        let (client, mut conn) = pg_cfg
            .connect(NoTls)
            .await
            .map_err(|e| DbError::Connect(e.to_string()))?;
        let handle = tokio::spawn(async move {
            let mut stream = futures_util::stream::poll_fn(move |cx| conn.poll_message(cx));
            while let Some(item) = stream.next().await {
                match item {
                    Ok(AsyncMessage::Notification(n)) => {
                        let _ = tx.send((n.channel().to_string(), n.payload().to_string()));
                    }
                    Ok(_) => {}
                    Err(err) => return Err(err),
                }
            }
            Ok(())
        });
        Ok((client, rx, handle))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Minimal valid self-signed X.509 v3 CA certificate for unit testing PEM loading.
    const TEST_CA_PEM: &str = "\
-----BEGIN CERTIFICATE-----
MIIBdjCCARygAwIBAgIUF4iFp7LhgZGbVQE+G8stJSSggcgwCgYIKoZIzj0EAwIw
ITEfMB0GA1UEAwwWVHVsaXBGYXJtIFRlc3QgUm9vdCBDQTAeFw0yNjExMjkwNjAx
MDBaFw0zNjExMjYwNjAxMDBaMCExHzAdBgNVBAMMFlR1bGlwRmFybSBUZXN0IFJv
b3QgQ0EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQR78xj7Pap9CAvCFrf9R38
feZjtiBYRDnuFEzpOBh3NH+XUunI/jgRvjdVeTmDimzXYkSmD3oJEQ15XqLjA3ll
ozIwMDAdBgNVHQ4EFgQUWVjRa0UmYSExBozYeQ3D99J+/CowDwYDVR0TAQH/BAUw
AwEB/zAKBggqhkjOPQQDAgNIADBFAiAZiQA/ncTTwwR1FlzPM6P/0oh9vMeH47oB
DhsfXwxyAwIhANctPcrICo9fVhVzfdImkRZhmf+sggFulr5vOPpeou03
-----END CERTIFICATE-----
";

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
    fn accepts_libpq_verify_sslmodes() {
        for mode in ["verify-full", "verify-ca"] {
            let url = format!(
                "postgresql://u:p@db.example.com:5432/tf?sslmode={mode}&application_name=x"
            );
            assert_eq!(
                tokio_postgres_url(&url),
                "postgresql://u:p@db.example.com:5432/tf?sslmode=require&application_name=x"
            );
            create_pool(&url, 1).expect("verify sslmode accepted");
        }
        assert_eq!(
            tokio_postgres_url("postgres://u:p@127.0.0.1/tf?sslmode=disable"),
            "postgres://u:p@127.0.0.1/tf?sslmode=disable"
        );
    }

    #[test]
    fn creates_lazy_pool_without_connecting() {
        let pool = create_pool("postgres://u:p@127.0.0.1:5432/tulipfarm", 4).expect("lazy pool");
        assert_eq!(pool.status().max_size, 4);
    }

    #[test]
    fn loads_extra_pem_ca_into_root_store() {
        let base_store = build_root_cert_store(None).expect("base root store");
        let base_len = base_store.len();
        assert!(base_len > 0);

        let mut store = base_store;
        let added =
            load_extra_root_certs(&mut store, TEST_CA_PEM.as_bytes()).expect("loads test CA PEM");
        assert_eq!(added, 1);
        assert_eq!(store.len(), base_len + 1);
    }

    #[test]
    fn rejects_empty_or_invalid_pem_ca() {
        let mut store = rustls::RootCertStore::empty();
        assert!(load_extra_root_certs(&mut store, b"").is_err());
        assert!(load_extra_root_certs(&mut store, b"not a pem").is_err());
        assert!(build_root_cert_store(Some(Path::new("/nonexistent/ca-bundle.pem"))).is_err());
    }
}
