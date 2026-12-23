use std::process::Command;

#[test]
fn an_unreadable_previous_keys_file_stops_startup() -> Result<(), std::io::Error> {
    for name in [
        "WORKSPACE_RUNTIME_PREVIOUS_KEYS_FILE",
        "WORKSPACE_MIGRATION_PREVIOUS_KEYS_FILE",
        "WORKSPACE_CONFIRMATION_PREVIOUS_KEYS_FILE",
    ] {
        let result = Command::new(env!("CARGO_BIN_EXE_tulipfarm-storage-worker"))
            .env_clear()
            .env(name, "/missing/previous-keys.json")
            .output()?;
        assert!(!result.status.success());
        let stderr = String::from_utf8_lossy(&result.stderr);
        assert!(
            stderr.contains(&format!("{name} could not be read")),
            "{stderr}"
        );
    }
    Ok(())
}
