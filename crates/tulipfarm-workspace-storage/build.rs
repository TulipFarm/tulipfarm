use std::env;
use std::fs;
use std::path::PathBuf;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap_or_default());
    let common_dir = manifest_dir.join("../../packages/workspace-storage/common");
    println!("cargo:rerun-if-changed={}", common_dir.display());

    let mut entries: Vec<(u32, String, PathBuf)> = Vec::new();
    for entry in fs::read_dir(&common_dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".sql") {
            continue;
        }
        let version_str = name.split('_').next().unwrap_or("");
        let version: u32 = version_str
            .parse()
            .map_err(|_| format!("Invalid migration filename: {name}"))?;
        if version == 0 {
            return Err(format!("Invalid migration filename: {name}").into());
        }
        let path = entry.path();
        println!("cargo:rerun-if-changed={}", path.display());
        entries.push((version, name, path));
    }
    entries.sort_by_key(|(v, _, _)| *v);

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap_or_default());
    let out_file = out_dir.join("embedded_migrations.rs");
    let mut code =
        String::from("pub static EMBEDDED_COMMON_MIGRATIONS: &[(u32, &str, &str)] = &[\n");
    for (version, name, path) in entries {
        let abs = fs::canonicalize(&path).unwrap_or(path);
        code.push_str(&format!(
            "    ({version}, {name:?}, include_str!({:?})),\n",
            abs.to_string_lossy()
        ));
    }
    code.push_str("];\n");
    fs::write(&out_file, code)?;
    Ok(())
}
