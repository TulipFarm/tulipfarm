use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Component, Path};

use serde::Deserialize;

use crate::types::CliRuntime;

const DEFAULT_RELEASES_URL: &str =
    "https://raw.githubusercontent.com/TulipFarm/tulipfarm/self-host-releases";
const DOWNLOAD_TIMEOUT_MS: u64 = 30_000;
const COMPOSE: &str = "compose.yaml";
const STAGED_COMPOSE: &str = "compose.next.yaml";
const BUILT_IN: [(&str, &str); 3] = [
    (COMPOSE, include_str!("../../../self-host/compose.yaml")),
    ("Caddyfile", include_str!("../../../self-host/Caddyfile")),
    (
        "searxng/settings.yml",
        include_str!("../../../self-host/searxng/settings.yml"),
    ),
];

#[derive(Debug, Deserialize)]
pub struct ReleaseFiles {
    pub version: String,
    files: BTreeMap<String, String>,
}

impl ReleaseFiles {
    fn built_in() -> Self {
        Self {
            version: "built-in".to_string(),
            files: BUILT_IN
                .map(|(path, content)| (path.to_string(), content.to_string()))
                .into(),
        }
    }

    fn from_checkout(root: &Path) -> io::Result<Self> {
        let mut files = BTreeMap::new();
        for (path, _) in BUILT_IN {
            let content = fs::read_to_string(root.join("self-host").join(path))?;
            files.insert(path.to_string(), content);
        }
        Ok(Self {
            version: "checkout".to_string(),
            files,
        })
    }

    fn is_valid(&self) -> bool {
        self.files.contains_key(COMPOSE)
            && self.files.keys().all(|path| {
                Path::new(path)
                    .components()
                    .all(|part| matches!(part, Component::Normal(_)))
            })
    }

    pub fn install(&self, home: &Path) -> io::Result<()> {
        for (path, content) in &self.files {
            let target = home.join(path);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(target, content)?;
        }
        Ok(())
    }

    pub fn stage_compose(&self, home: &Path) -> io::Result<&'static str> {
        let compose = self.files.get(COMPOSE).ok_or(io::ErrorKind::NotFound)?;
        fs::write(home.join(STAGED_COMPOSE), compose)?;
        Ok(STAGED_COMPOSE)
    }
}

pub fn has_release_files(home: &Path) -> bool {
    home.join(COMPOSE).exists()
}

fn is_image_tag(tag: &str) -> bool {
    !tag.starts_with('.')
        && tag
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

pub async fn resolve_release_files(
    runtime: &CliRuntime,
    existing_env: &BTreeMap<String, String>,
    checkout: Option<&str>,
) -> Result<ReleaseFiles, String> {
    if let Some(root) = checkout {
        return ReleaseFiles::from_checkout(Path::new(root))
            .map_err(|err| format!("Failed to read self-host files from {root}: {err}"));
    }

    let setting = |name: &str| {
        runtime
            .env
            .get(name)
            .or_else(|| existing_env.get(name))
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
    };
    let tag = setting("TULIPFARM_IMAGE_TAG").unwrap_or("latest");
    if !is_image_tag(tag) {
        return Err(format!("Invalid TULIPFARM_IMAGE_TAG \"{tag}\"."));
    }
    let base = setting("TULIPFARM_RELEASES_URL")
        .unwrap_or(DEFAULT_RELEASES_URL)
        .trim_end_matches('/');
    let url = format!("{base}/{tag}.json");

    let Some(response) = runtime.http.get(&url, DOWNLOAD_TIMEOUT_MS).await else {
        return Err(format!(
            "Could not download the TulipFarm release from {url}. Check your connection and try again."
        ));
    };
    if response.status == 404 {
        runtime.output.out(&format!(
            "No release files are published for \"{tag}\"; using the ones built into this CLI."
        ));
        return Ok(ReleaseFiles::built_in());
    }
    if !response.is_ok() {
        return Err(format!(
            "Could not download the TulipFarm release from {url} (HTTP {}). Try again later.",
            response.status
        ));
    }
    serde_json::from_str::<ReleaseFiles>(&response.body)
        .ok()
        .filter(ReleaseFiles::is_valid)
        .inspect(|release| {
            runtime
                .output
                .out(&format!("Using TulipFarm {}.", release.version));
        })
        .ok_or_else(|| format!("The TulipFarm release at {url} is not valid."))
}
