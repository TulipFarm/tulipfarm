#![forbid(unsafe_code)]

use std::{path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
};
use tulipfarm_workspaces::history_sources::{Authority, Decision, GitHubCheck};

pub struct GitHubVerifierClient(pub Option<PathBuf>);

impl GitHubVerifierClient {
    async fn query(&self, request: &GitHubCheck) -> Option<Decision> {
        let data = serde_json::to_vec(request).ok()?;
        if data.len() > 65536 {
            return None;
        }
        let mut socket = UnixStream::connect(self.0.as_ref()?).await.ok()?;
        socket.write_all(&data).await.ok()?;
        socket.shutdown().await.ok()?;
        let mut result = Vec::new();
        socket.take(32).read_to_end(&mut result).await.ok()?;
        if result.len() >= 32 {
            return None;
        }
        serde_json::from_slice(&result).ok()
    }
}

impl Authority for GitHubVerifierClient {
    async fn check(&self, request: &GitHubCheck) -> Decision {
        tokio::time::timeout(Duration::from_secs(8), self.query(request))
            .await
            .ok()
            .flatten()
            .unwrap_or(Decision::Unavailable)
    }
}

pub fn cursor(query: Option<&str>) -> Option<Option<i32>> {
    let mut before = None;
    for (key, v) in url::form_urlencoded::parse(query.unwrap_or_default().as_bytes()) {
        if key != "before"
            || before.is_some()
            || v.starts_with('0')
            || !v.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        before = Some(v.parse().ok()?);
    }
    Some(before)
}
