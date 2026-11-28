//! Skill runtime job and result schemas matching `packages/workflow-snippets/src/{protocol,skill-protocol}.ts`.

#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

pub const SKILL_RUNTIME_PROFILE: &str = "skill-runtime-v1";
pub const MAX_SKILL_JOB_BYTES: usize = 15 * 1024 * 1024;
pub const MAX_PAYLOAD_BYTES: usize = 32_768;
pub const MAX_ENCODED_FILE_BYTES: usize = 14 * 1024 * 1024;
pub const MAX_OUTPUT_FILES_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_OUTPUT_STREAM_BYTES: usize = 131_072;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SkillLanguage {
    Bash,
    Python,
    Node,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EncodedFile {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SkillInputFile {
    pub path: String,
    pub content: String,
    pub digest: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SkillJob {
    pub kind: String,
    pub version: u64,
    pub workspace_id: String,
    pub invocation_id: String,
    pub package_digest: String,
    pub language: SkillLanguage,
    pub entrypoint: String,
    pub args: Vec<String>,
    pub input: Value,
    pub files: Vec<SkillInputFile>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FailureCode {
    InvalidInput,
    Unavailable,
    Deadline,
    OutputLimit,
    ExecutionFailed,
    InvalidOutput,
    Interrupted,
    CleanupFailed,
    BrokerRejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum SkillResult {
    Pending,
    #[serde(rename_all = "camelCase")]
    Completed {
        exit_code: u8,
        stdout: String,
        stderr: String,
        files: Vec<EncodedFile>,
    },
    Failed {
        error: FailureCode,
    },
}

pub fn is_valid_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_base64(s: &str) -> bool {
    if !s.len().is_multiple_of(4) {
        return false;
    }
    let stripped = s
        .strip_suffix("==")
        .or_else(|| s.strip_suffix('='))
        .unwrap_or(s);
    stripped
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

pub fn decoded_base64_len(s: &str) -> usize {
    let padding = if s.ends_with("==") {
        2
    } else if s.ends_with('=') {
        1
    } else {
        0
    };
    (s.len() / 4) * 3 - padding
}

pub fn is_valid_skill_runtime_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 512 {
        return false;
    }
    if path.nfc().collect::<String>() != path {
        return false;
    }
    if path.contains('\\') || path.contains(':') {
        return false;
    }
    if path.chars().any(|c| (c as u32) <= 31 || c == '\u{007f}') {
        return false;
    }
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() > 8 {
        return false;
    }
    parts.into_iter().all(|part| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && !part.ends_with('.')
            && !part.ends_with(' ')
            && !matches!(part.to_ascii_lowercase().as_str(), ".git" | "node_modules")
    })
}

fn has_storage_incompatible_string(value: &str) -> bool {
    value.contains('\0')
}

fn has_storage_compatibility_issue(value: &Value) -> bool {
    match value {
        Value::String(s) => has_storage_incompatible_string(s),
        Value::Array(items) => items.iter().any(has_storage_compatibility_issue),
        Value::Object(map) => map
            .iter()
            .any(|(k, v)| has_storage_incompatible_string(k) || has_storage_compatibility_issue(v)),
        _ => false,
    }
}

pub fn validate_snippet_payload(value: &Value) -> Result<(), &'static str> {
    if has_storage_compatibility_issue(value) {
        return Err("Payload contains storage-incompatible text");
    }
    let bytes = serde_json::to_vec(value)
        .map_err(|_| "Payload serialization failed")?
        .len();
    if bytes > MAX_PAYLOAD_BYTES {
        return Err("Payload exceeds 32 KiB");
    }
    Ok(())
}

pub fn validate_skill_job(job: &SkillJob) -> Result<(), &'static str> {
    if job.kind != "skill" || job.version != 1 {
        return Err("invalid kind or version");
    }
    if uuid::Uuid::parse_str(&job.workspace_id).is_err()
        || uuid::Uuid::parse_str(&job.invocation_id).is_err()
    {
        return Err("invalid uuid");
    }
    if !is_valid_hex64(&job.package_digest) {
        return Err("invalid packageDigest");
    }
    if !is_valid_skill_runtime_path(&job.entrypoint) {
        return Err("invalid entrypoint");
    }
    if job.args.len() > 32 || job.args.iter().any(|a| a.len() > 4096 || a.contains('\0')) {
        return Err("invalid args");
    }
    validate_snippet_payload(&job.input)?;
    if job.files.is_empty() || job.files.len() > 256 {
        return Err("invalid files count");
    }
    for file in &job.files {
        if !is_valid_skill_runtime_path(&file.path)
            || file.content.len() > MAX_ENCODED_FILE_BYTES
            || !is_valid_base64(&file.content)
            || !is_valid_hex64(&file.digest)
        {
            return Err("invalid file entry");
        }
    }
    let serialized = serde_json::to_vec(job)
        .map_err(|_| "serialization failed")?
        .len();
    if serialized > MAX_SKILL_JOB_BYTES {
        return Err("Skill job exceeds its byte limit");
    }
    Ok(())
}

pub fn validate_skill_result(result: &SkillResult) -> Result<(), &'static str> {
    if let SkillResult::Completed {
        stdout,
        stderr,
        files,
        ..
    } = result
    {
        if stdout.len() > MAX_OUTPUT_STREAM_BYTES
            || stderr.len() > MAX_OUTPUT_STREAM_BYTES
            || stdout.len() + stderr.len() > MAX_OUTPUT_STREAM_BYTES
            || files.len() > 64
        {
            return Err("Output limit exceeded");
        }
        let mut seen = HashSet::new();
        let mut decoded_bytes = 0usize;
        for file in files {
            if !is_valid_skill_runtime_path(&file.path)
                || file.content.len() > MAX_ENCODED_FILE_BYTES
                || !is_valid_base64(&file.content)
            {
                return Err("Invalid output file");
            }
            let lower = file.path.to_ascii_lowercase();
            if !seen.insert(lower) {
                return Err("Duplicate output path");
            }
            decoded_bytes += decoded_base64_len(&file.content);
        }
        if decoded_bytes > MAX_OUTPUT_FILES_BYTES {
            return Err("Output limit exceeded");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    #[test]
    fn skill_paths_reject_host_paths_traversal_and_ambiguity() {
        for bad in [
            "/tmp/x",
            "../x",
            "a/../x",
            "a\\b",
            "a//b",
            "file:",
            "a. ",
            ".git/config",
            "node_modules/a",
            "a\0",
        ] {
            assert!(!is_valid_skill_runtime_path(bad), "expected reject: {bad}");
        }
        assert!(is_valid_skill_runtime_path("scripts/process.py"));
    }

    #[test]
    fn skill_outputs_enforce_decoded_byte_budget_and_unique_paths() {
        let dup = SkillResult::Completed {
            exit_code: 0,
            stdout: String::new(),
            stderr: String::new(),
            files: vec![
                EncodedFile {
                    path: "a".into(),
                    content: String::new(),
                },
                EncodedFile {
                    path: "A".into(),
                    content: String::new(),
                },
            ],
        };
        assert!(validate_skill_result(&dup).is_err());

        let big = base64::engine::general_purpose::STANDARD.encode(vec![0u8; 6 * 1024 * 1024]);
        let over_budget = SkillResult::Completed {
            exit_code: 0,
            stdout: String::new(),
            stderr: String::new(),
            files: vec![
                EncodedFile {
                    path: "a".into(),
                    content: big.clone(),
                },
                EncodedFile {
                    path: "b".into(),
                    content: big,
                },
            ],
        };
        assert!(validate_skill_result(&over_budget).is_err());

        let ok = SkillResult::Completed {
            exit_code: 0,
            stdout: String::new(),
            stderr: String::new(),
            files: vec![EncodedFile {
                path: "a".into(),
                content: "AQI=".into(),
            }],
        };
        assert!(validate_skill_result(&ok).is_ok());
    }
}
