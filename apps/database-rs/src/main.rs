use std::{env, error::Error, io, process::ExitCode};
use tulipfarm_db::{DbError, status::local_status};

fn diagnostic(error: &DbError) -> String {
    let mut cause: Option<&dyn Error> = Some(error);
    let mut code = None;
    if let DbError::Postgres(pg) = error {
        code = pg.code().map(|state| state.code());
    }
    while let Some(err) = cause {
        if let Some(io) = err.downcast_ref::<io::Error>() {
            code = match io.kind() {
                io::ErrorKind::ConnectionRefused => Some("ECONNREFUSED"),
                io::ErrorKind::NotFound => Some("ENOENT"),
                io::ErrorKind::PermissionDenied => Some("EACCES"),
                _ => code,
            };
        }
        cause = err.source();
    }
    let suffix = code.map(|c| format!(" ({c})")).unwrap_or_default();
    format!(
        "Database operation failed{suffix}. Inspect resource state and retry; credentials were not printed."
    )
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args != ["status", "--env", "local"]
        && args != ["status", "--env=local"]
        && args != ["--env", "local", "status"]
        && args != ["--env=local", "status"]
    {
        eprintln!("Usage: tulipfarm-database status --env local");
        return ExitCode::FAILURE;
    }
    let Some(url) = env::var("DATABASE_URL").ok().filter(|s| !s.is_empty()) else {
        eprintln!("Set DATABASE_URL for local database access.");
        return ExitCode::FAILURE;
    };
    match local_status(&url).await.and_then(|status| {
        serde_json::to_string_pretty(&status).map_err(|err| DbError::Config(err.to_string()))
    }) {
        Ok(json) => {
            println!("{json}");
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("{}", diagnostic(&err));
            ExitCode::FAILURE
        }
    }
}
