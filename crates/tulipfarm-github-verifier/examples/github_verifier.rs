#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let repository = match args.as_slice() {
        [] => None,
        [flag, name] if flag == "--verify-repository" => Some(name.as_str()),
        _ => anyhow::bail!("usage: github_verifier [--verify-repository owner/repo]"),
    };
    tulipfarm_github_verifier::serve_local(repository).await
}
