mod identity;

use anyhow::Result;
use axum::{Router, body::Bytes, http::header, routing::get};
use identity::Identity;
use serde::Serialize;
use std::{env, path::PathBuf};
use tokio::{net::TcpListener, signal};

#[derive(Serialize)]
struct Metadata<'a> {
    name: &'static str,
    version: &'a str,
    commit: &'a str,
    docs: &'static str,
    health: &'static str,
}

fn router(identity: &Identity) -> Result<Router> {
    let body = Bytes::from(serde_json::to_vec(&Metadata {
        name: "TulipFarm API",
        version: &identity.version,
        commit: &identity.commit,
        docs: "/v1/docs",
        health: "/v1/health",
    })?);
    Ok(Router::new().route(
        "/",
        get(move || async move {
            (
                [
                    (header::CACHE_CONTROL, "no-store"),
                    (header::CONTENT_TYPE, "application/json; charset=utf-8"),
                ],
                body,
            )
        }),
    ))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let path = env::var_os("TULIPFARM_API_VERSION_FILE").map(PathBuf::from);
    let app = router(&Identity::load(
        path.as_deref(),
        env::var("NODE_ENV").as_deref() == Ok("production"),
    )?)?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    #[cfg(unix)]
    let mut terminate = signal::unix::signal(signal::unix::SignalKind::terminate())?;
    println!("http://{}", listener.local_addr()?);
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            #[cfg(unix)]
            tokio::select! {
                _ = signal::ctrl_c() => {},
                _ = terminate.recv() => {},
            }
            #[cfg(not(unix))]
            let _ = signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, time::Duration};

    #[test]
    fn identity_requires_valid_release_metadata_in_production() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let file = directory.path().join("version.json");
        assert!(Identity::load(Some(&file), false).is_err());
        assert!(Identity::load(Some(&file), true).is_err());
        for (app, version, valid_local) in [
            ("api", "unreleased", true),
            ("api", "2026.2.29.1", false),
            ("worker", "2026.2.28.1", false),
        ] {
            fs::write(
                &file,
                serde_json::json!({"app":app,"version":version,"commit":"a".repeat(40)})
                    .to_string(),
            )?;
            assert_eq!(Identity::load(Some(&file), false).is_ok(), valid_local);
            assert!(Identity::load(Some(&file), true).is_err());
        }
        Ok(())
    }

    #[tokio::test]
    async fn release_metadata_survives_concurrent_connections_and_shutdown() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let file = directory.path().join("version.json");
        let commit = "b".repeat(40);
        fs::write(
            &file,
            serde_json::json!({"app":"api","version":"2024.2.29.1","commit":commit}).to_string(),
        )?;
        let app = router(&Identity::load(Some(&file), true)?)?;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let url = format!("http://{}/", listener.local_addr()?);
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = stopped.await;
                })
                .await
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()?;
        let (first, second) = tokio::try_join!(client.get(&url).send(), client.get(&url).send())?;
        for response in [first, second] {
            assert_eq!(response.status(), 200);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            assert_eq!(
                response.headers()[header::CONTENT_TYPE],
                "application/json; charset=utf-8"
            );
            assert_eq!(
                response.text().await?,
                format!(
                    r#"{{"name":"TulipFarm API","version":"2024.2.29.1","commit":"{commit}","docs":"/v1/docs","health":"/v1/health"}}"#
                )
            );
        }
        assert!(stop.send(()).is_ok());
        tokio::time::timeout(Duration::from_secs(5), server).await???;
        Ok(())
    }
}
