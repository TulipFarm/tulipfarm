use std::{env, error::Error, process::Command};

fn cli() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_tulipfarm-database"));
    command.env_clear().args(["status", "--env", "local"]);
    command
}

#[test]
fn missing_url_is_actionable() -> Result<(), Box<dyn Error>> {
    let output = cli().output()?;
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert_eq!(
        output.stderr,
        b"Set DATABASE_URL for local database access.\n"
    );
    Ok(())
}

#[test]
fn refuses_unsupported_settings_without_printing_the_url() -> Result<(), Box<dyn Error>> {
    for settings in [
        "sslmode=disable&sslmode=require",
        "sslmode=disable&sslrootcert=unused",
        "host=localhost",
    ] {
        let output = cli()
            .env(
                "DATABASE_URL",
                format!("postgres://user:sentinel@localhost/db?{settings}"),
            )
            .output()?;
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        assert!(!String::from_utf8(output.stderr)?.contains("sentinel"));
    }
    Ok(())
}

#[test]
#[ignore = "requires a loopback PostgreSQL instance and psql"]
fn status_matches_postgres() -> Result<(), Box<dyn Error>> {
    let url = env::var("TEST_ADMIN_DATABASE_URL")?;
    let output = cli().env("DATABASE_URL", &url).output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let actual: serde_json::Value = serde_json::from_slice(&output.stdout)?;
    let mut target = url::Url::parse(&url)?;
    let mut psql = Command::new("psql");
    if let Some(password) = target.password() {
        psql.env("PGPASSWORD", password);
        target
            .set_password(None)
            .map_err(|_| "invalid database URL")?;
    }
    let expected = psql.args(["-XAt", "-d", target.as_str(), "-c",
        "SELECT json_build_object('database',current_database(),'role',current_user,
        'version',current_setting('server_version'),
        'tls',(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),
        'extensions',(SELECT json_agg(json_build_object('name',extname,'version',extversion) ORDER BY extname) FROM pg_extension))"
    ]).output()?;
    assert!(expected.status.success());
    let mut reference: serde_json::Value = serde_json::from_slice(&expected.stdout)?;
    reference["server"] = target.host_str().ok_or("missing server")?.into();
    assert_eq!(actual, reference);
    Ok(())
}
