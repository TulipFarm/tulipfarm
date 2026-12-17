use anyhow::{Result, ensure};
use chrono::NaiveDate;
use regex::Regex;
use serde::Deserialize;
use std::{fs, io::ErrorKind, path::Path};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Identity {
    app: String,
    pub version: String,
    pub commit: String,
}

impl Identity {
    pub fn load(path: Option<&Path>, production: bool) -> Result<Self> {
        let bytes = match fs::read(path.unwrap_or_else(|| Path::new("apps/api/version.json"))) {
            Ok(bytes) => bytes,
            Err(err) if path.is_none() && !production && err.kind() == ErrorKind::NotFound => {
                return Ok(Self {
                    app: "api".into(),
                    version: "development".into(),
                    commit: "development".into(),
                });
            }
            Err(err) => return Err(err.into()),
        };
        let identity: Self = serde_json::from_slice(&bytes)?;
        ensure!(
            identity.app == "api",
            "Build identity does not belong to api"
        );
        if !production && identity.version == "development" && identity.commit == "development" {
            return Ok(identity);
        }
        ensure!(
            Regex::new("^[a-f0-9]{40}$")?.is_match(&identity.commit),
            "Invalid API commit"
        );
        if production || identity.version != "unreleased" {
            let pattern = Regex::new(r"^([0-9]{4})\.([1-9][0-9]?)\.([1-9][0-9]?)\.[1-9][0-9]*$")?;
            let fields = pattern
                .captures(&identity.version)
                .ok_or_else(|| anyhow::anyhow!("Invalid API version"))?;
            let year = fields[1].parse()?;
            ensure!(
                year >= 100
                    && NaiveDate::from_ymd_opt(year, fields[2].parse()?, fields[3].parse()?)
                        .is_some(),
                "Invalid API release date"
            );
        }
        Ok(identity)
    }
}
