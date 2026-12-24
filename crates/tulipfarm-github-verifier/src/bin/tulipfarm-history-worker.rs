#![forbid(unsafe_code)]

use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn healthcheck() -> anyhow::Result<()> {
    let path = std::env::var("GITHUB_VERIFIER_SOCKET")?;
    let mut socket = tokio::net::UnixStream::connect(path).await?;
    socket.write_all(b"health").await?;
    socket.shutdown().await?;
    let mut response = [0; 5];
    socket.read_exact(&mut response).await?;
    anyhow::ensure!(&response == b"ready");
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    if std::env::args_os().skip(1).eq(["--healthcheck"]) {
        return tokio::time::timeout(std::time::Duration::from_secs(2), healthcheck()).await?;
    }
    anyhow::ensure!(std::env::args_os().len() == 1);
    tulipfarm_github_verifier::serve_production().await
}
