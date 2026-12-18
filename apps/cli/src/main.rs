use std::process::ExitCode;

use tulipfarm_cli::{default_runtime, run_cli};

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let runtime = default_runtime();
    let code = run_cli(&args, &runtime).await;
    let clamped = u8::try_from(code.clamp(0, 255)).unwrap_or(1);
    ExitCode::from(clamped)
}
