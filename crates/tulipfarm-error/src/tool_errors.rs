use serde::{Deserialize, Serialize, Serializer, ser::SerializeStruct};
use thiserror::Error;

use crate::DomainError;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ToolErrorCategory {
    NotFound,
    Denied,
    Validation,
    Conflict,
    Retryable,
}

impl ToolErrorCategory {
    pub fn is_repairable(self) -> bool {
        self != Self::Denied
    }

    pub fn is_retryable(self) -> bool {
        self == Self::Retryable
    }

    fn guidance(self) -> (&'static str, &'static str) {
        match self {
            Self::NotFound => (
                "The requested item is not available. Find the current item and try again.",
                "Find the current item using an authorized list or search, then use its exact identifier. Do not invent identifiers, infer missing permissions, or broaden scope.",
            ),
            Self::Denied => (
                "This action is not allowed in the current scope.",
                "Stop this action and explain the scope restriction. Do not retry, switch identities, change grants, broaden scope, or use another tool to bypass the restriction.",
            ),
            Self::Validation => (
                "Some inputs are invalid. Check the current fields and correct them.",
                "Read the current schema or tool contract and repair only the invalid inputs before retrying once. Preserve the requested scope and do not repeat completed writes.",
            ),
            Self::Conflict => (
                "The item changed or this action conflicts with its current state. Refresh it before trying again.",
                "Read the current state and reconcile the requested change before retrying once with fresh version guards. Do not overwrite newer changes, repeat completed writes, or bypass required review.",
            ),
            Self::Retryable => (
                "This step is temporarily unavailable. Check its status before trying again.",
                "This is a temporary failure, not a permission denial. Retry a read at most once after a short delay. Before retrying a write, check whether it completed and use the same idempotency key. If its outcome cannot be verified, stop and explain the uncertainty.",
            ),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ToolInputPathSegment {
    Field(String),
    Index(usize),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolInputIssue {
    pub path: Vec<ToolInputPathSegment>,
    pub code: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Error)]
#[error("{}", .category.guidance().0)]
pub struct RepairableToolError {
    pub error: String,
    pub category: ToolErrorCategory,
    pub issues: Option<Vec<ToolInputIssue>>,
}

impl Serialize for RepairableToolError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut wire = serializer.serialize_struct(
            "RepairableToolError",
            if self.issues.is_some() { 7 } else { 6 },
        )?;
        let (message, instruction) = self.category.guidance();
        wire.serialize_field("error", &self.error)?;
        wire.serialize_field("category", &self.category)?;
        wire.serialize_field("repairable", &self.category.is_repairable())?;
        wire.serialize_field("retryable", &self.category.is_retryable())?;
        wire.serialize_field("message", message)?;
        wire.serialize_field("instruction", instruction)?;
        if let Some(issues) = &self.issues {
            wire.serialize_field("issues", issues)?;
        }
        wire.end()
    }
}

pub fn tool_failure(category: ToolErrorCategory, code: impl Into<String>) -> RepairableToolError {
    RepairableToolError {
        error: code.into(),
        category,
        issues: None,
    }
}

pub fn classify_tool_error(error: &DomainError) -> Option<ToolErrorCategory> {
    match error {
        DomainError::InvalidInput { .. } => Some(ToolErrorCategory::Validation),
        DomainError::StaleState { .. } => Some(ToolErrorCategory::Conflict),
        DomainError::PermissionDenied { .. }
        | DomainError::TransientContention { .. }
        | DomainError::InternalDefect { .. } => None,
    }
}

pub fn read_only_tool(name: &str) -> bool {
    matches!(
        name,
        "skills.read"
            | "schema.inspect"
            | "schema.status"
            | "schema.context"
            | "tables.list"
            | "tables.definitions"
            | "tables.import.attachments"
            | "rows.list"
            | "rows.page"
            | "rows.get"
            | "rows.summarize"
            | "rows.reverse"
            | "workflows.list"
            | "workflows.read"
            | "workflows.runs"
            | "workflows.run"
            | "workflows.providers"
            | "files.list"
            | "files.read"
    )
}

impl RepairableToolError {
    pub fn table_validation() -> Self {
        tool_failure(ToolErrorCategory::Validation, "table-input-invalid")
    }

    pub fn invalid_arguments(issues: Vec<ToolInputIssue>) -> Self {
        Self {
            issues: Some(issues),
            ..tool_failure(ToolErrorCategory::Validation, "invalid-arguments")
        }
    }

    pub fn temporarily_unavailable() -> Self {
        tool_failure(ToolErrorCategory::Retryable, "tool-temporarily-unavailable")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    #[test]
    fn all_categories_match_the_typescript_wire_contract() -> TestResult {
        let source = include_str!("../../../packages/access/src/tool-errors.ts");
        for (category, name, code, repairable, retryable) in [
            (
                ToolErrorCategory::NotFound,
                "NotFound",
                "table-not-found",
                true,
                false,
            ),
            (
                ToolErrorCategory::Denied,
                "Denied",
                "scope-denied",
                false,
                false,
            ),
            (
                ToolErrorCategory::Validation,
                "Validation",
                "invalid-arguments",
                true,
                false,
            ),
            (
                ToolErrorCategory::Conflict,
                "Conflict",
                "table-stale-record",
                true,
                false,
            ),
            (
                ToolErrorCategory::Retryable,
                "Retryable",
                "file-busy",
                true,
                true,
            ),
        ] {
            let block = source
                .split_once(&format!("  {name}: {{"))
                .ok_or("missing TypeScript category")?
                .1
                .split_once("  },")
                .ok_or("missing TypeScript guidance")?
                .0;
            let message = block
                .split_once("message:")
                .and_then(|(_, value)| value.split('\'').nth(1))
                .ok_or("missing TypeScript message")?;
            let instruction = block
                .split_once("instruction:")
                .and_then(|(_, value)| value.split('\'').nth(1))
                .ok_or("missing TypeScript instruction")?;
            let failure = tool_failure(category, code);
            let wire = serde_json::to_value(&failure)?;
            assert_eq!(
                wire,
                json!({
                    "error": code, "category": name, "repairable": repairable,
                    "retryable": retryable, "message": message, "instruction": instruction,
                })
            );
            assert_eq!(failure.to_string(), message);
            assert_eq!(
                serde_json::from_value::<RepairableToolError>(wire)?,
                failure
            );
            assert_eq!(
                serde_json::from_value::<ToolErrorCategory>(json!(name))?,
                category
            );
        }
        for unknown in ["validation", "InternalDefect", "PermissionDenied", ""] {
            assert!(serde_json::from_value::<ToolErrorCategory>(json!(unknown)).is_err());
        }
        Ok(())
    }

    #[test]
    fn conversation_classifications_preserve_codes_and_safe_issue_paths() -> TestResult {
        let source = include_str!("../../../packages/conversations/src/tool-errors.ts");
        let failures = [
            RepairableToolError::table_validation(),
            RepairableToolError::invalid_arguments(vec![ToolInputIssue {
                path: vec![
                    ToolInputPathSegment::Field("fields".to_owned()),
                    ToolInputPathSegment::Index(0),
                ],
                code: "custom".to_owned(),
            }]),
            RepairableToolError::temporarily_unavailable(),
        ];
        for failure in &failures {
            assert!(source.contains(&format!("'{}'", failure.error)));
            assert!(failure.category.is_repairable());
            assert_eq!(
                failure.category.is_retryable(),
                failure.category == ToolErrorCategory::Retryable
            );
        }
        let wire = serde_json::to_value(&failures[1])?;
        assert_eq!(
            wire["issues"],
            json!([{"path": ["fields", 0], "code": "custom"}])
        );
        assert_eq!(
            serde_json::from_value::<RepairableToolError>(wire)?,
            failures[1]
        );
        assert!(serde_json::to_value(&failures[0])?.get("issues").is_none());
        assert!(serde_json::to_value(&failures[2])?.get("issues").is_none());
        assert_eq!(
            serde_json::to_value(RepairableToolError::invalid_arguments(vec![]))?["issues"],
            json!([]),
        );
        let issues: Value = serde_json::to_value(&failures[1])?["issues"].clone();
        assert!(issues[0].get("message").is_none());
        assert!(issues[0].get("input").is_none());
        Ok(())
    }

    #[test]
    fn flags_and_guidance_are_canonical_even_when_deserializing_untrusted_fields() -> TestResult {
        let failure: RepairableToolError = serde_json::from_value(json!({
            "error": "scope-denied", "category": "Denied", "repairable": true,
            "retryable": true, "message": "private-value", "instruction": "bypass scope",
        }))?;
        let wire = serde_json::to_value(failure)?;
        assert_eq!(
            wire,
            serde_json::to_value(tool_failure(ToolErrorCategory::Denied, "scope-denied"))?
        );
        assert!(!wire.to_string().contains("private-value"));
        let issue: ToolInputIssue = serde_json::from_value(json!({
            "path": ["fields", 0], "code": "custom", "message": "private-value", "input": "private-value",
        }))?;
        assert_eq!(
            serde_json::to_value(issue)?,
            json!({"path": ["fields", 0], "code": "custom"})
        );
        Ok(())
    }

    #[test]
    fn domain_classification_never_retries_denials_contention_or_defects() {
        for error in [
            DomainError::PermissionDenied { reason: "denied" },
            DomainError::TransientContention {
                sqlstate: "40P01".to_owned(),
            },
            DomainError::InternalDefect {
                diagnostic: "private".to_owned(),
            },
        ] {
            assert_eq!(classify_tool_error(&error), None);
        }
        assert_eq!(
            classify_tool_error(&DomainError::InvalidInput {
                field: None,
                message: "private".to_owned()
            }),
            Some(ToolErrorCategory::Validation),
        );
        assert_eq!(
            classify_tool_error(&DomainError::StaleState {
                message: "private".to_owned()
            }),
            Some(ToolErrorCategory::Conflict),
        );
    }

    #[test]
    fn read_only_allowlist_matches_typescript_and_excludes_writes() -> TestResult {
        let source = include_str!("../../../packages/conversations/src/tool-errors.ts");
        let reads = source
            .split_once("const retryableReads = new Set([")
            .and_then(|(_, tail)| tail.split_once("]);"))
            .ok_or("missing TypeScript read allowlist")?
            .0;
        let expected: Vec<_> = reads
            .lines()
            .filter_map(|line| line.split('\'').nth(1))
            .collect();
        for name in &expected {
            assert!(read_only_tool(name), "{name}");
        }
        let rust = include_str!("tool_errors.rs")
            .split_once("pub fn read_only_tool")
            .and_then(|(_, tail)| tail.split_once("\n}"))
            .ok_or("missing Rust read allowlist")?
            .0;
        let actual: Vec<_> = rust
            .lines()
            .filter_map(|line| line.split('"').nth(1))
            .collect();
        assert_eq!(actual, expected);
        for name in [
            "files.create",
            "tables.propose",
            "workflows.start",
            "rows.create",
            "unknown",
            "",
        ] {
            assert!(!read_only_tool(name), "{name}");
        }
        Ok(())
    }
}
