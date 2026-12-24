use anyhow::Result;
use serde::Deserialize;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader, stdin};
use tulipfarm_github_verifier::Verifier;
use tulipfarm_workspaces::{
    Store,
    history_sources::{Authority, GitHubCheck},
};

#[derive(Deserialize)]
struct Line {
    id: u64,
    request: GitHubCheck,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let store = Arc::new(Store::configured()?);
    let verifier = Arc::new(match args.as_slice() {
        [] => Verifier::configured(store)?,
        [flag, name] if flag == "--verify-repository" => Verifier::confined(store, name)?,
        _ => anyhow::bail!("usage: github_verifier [--verify-repository owner/repo]"),
    });
    let mut lines = BufReader::new(stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let Line { id, request } = serde_json::from_str(&line)?;
        let verifier = verifier.clone();
        tokio::spawn(async move {
            let decision = verifier.check(&request).await;
            println!("{}", serde_json::json!({"id": id, "decision": decision}));
        });
    }
    Ok(())
}
