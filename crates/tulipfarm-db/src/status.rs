use super::{
    DbError, RootCertStore, SslMode, build_pg_config, connector_with_roots, parse_pg_url,
    tls_connector,
};
use serde::Serialize;
use std::{env, time::Duration};
use tokio::time::timeout;
use tokio_postgres::{Client, NoTls};
use url::Url;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const STATEMENT_TIMEOUT_MS: u64 = 60_000;

#[derive(Serialize)]
pub struct Status {
    server: String,
    database: String,
    role: String,
    version: String,
    tls: Option<bool>,
    extensions: Vec<Extension>,
}

#[derive(Serialize)]
struct Extension {
    name: String,
    version: String,
}

async fn read_status(client: Client, server: String) -> Result<Status, DbError> {
    let identity = client.query_one(
        "SELECT current_database() AS database, current_user AS role, current_setting('server_version') AS version, (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS tls",
        &[],
    ).await?;
    let rows = client
        .query(
            "SELECT extname AS name, extversion AS version FROM pg_extension ORDER BY extname",
            &[],
        )
        .await?;
    let mut extensions = Vec::with_capacity(rows.len());
    for row in rows {
        extensions.push(Extension {
            name: row.try_get("name")?,
            version: row.try_get("version")?,
        });
    }
    Ok(Status {
        server,
        database: identity.try_get("database")?,
        role: identity.try_get("role")?,
        version: identity.try_get("version")?,
        tls: identity.try_get("tls")?,
        extensions,
    })
}

pub async fn local_status(database_url: &str) -> Result<Status, DbError> {
    let invalid = || DbError::Config("Unsupported local database URL".into());
    let url = Url::parse(database_url).map_err(|_| invalid())?;
    let server = url.host_str().ok_or_else(invalid)?;
    if !matches!(url.scheme(), "postgres" | "postgresql")
        || !matches!(server, "localhost" | "127.0.0.1" | "[::1]")
    {
        return Err(invalid());
    }
    let mut sslmode = None;
    let mut sslrootcert = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "sslmode" if sslmode.is_none() => sslmode = Some(value.into_owned()),
            "sslrootcert" if sslrootcert.is_none() && !value.is_empty() => {
                sslrootcert = Some(value)
            }
            _ => return Err(invalid()),
        }
    }
    let mut parsed = parse_pg_url(database_url)?;
    let mode = sslmode.or_else(|| env::var("PGSSLMODE").ok());
    parsed.ssl_mode = match mode.as_deref() {
        Some("verify-full" | "require" | "verify-ca") => SslMode::Require,
        None if sslrootcert.is_some() => SslMode::Require,
        Some("disable") | None if sslrootcert.is_none() => SslMode::Disable,
        _ => return Err(invalid()),
    };
    let config = build_pg_config(&parsed, None, CONNECT_TIMEOUT, Some(STATEMENT_TIMEOUT_MS))?;
    let connect = async {
        if parsed.ssl_mode == SslMode::Disable {
            let (client, driver) = config.connect(NoTls).await?;
            Ok::<_, DbError>((client, tokio::spawn(driver)))
        } else {
            let tls = match sslrootcert {
                Some(path) => connector_with_roots(RootCertStore::empty(), Some(&path))?,
                None => tls_connector(env::var("NODE_EXTRA_CA_CERTS").ok().as_deref())?,
            };
            let (client, driver) = config.connect(tls).await?;
            Ok((client, tokio::spawn(driver)))
        }
    };
    let (client, driver) = timeout(CONNECT_TIMEOUT, connect)
        .await
        .map_err(|_| DbError::Config("Connection timed out".into()))??;
    let result = read_status(client, server.to_owned()).await;
    let closed = driver
        .await
        .map_err(|_| DbError::Config("Connection interrupted".into()))?;
    let status = result?;
    closed?;
    Ok(status)
}
