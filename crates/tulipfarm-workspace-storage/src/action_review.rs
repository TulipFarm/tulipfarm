use serde::{Deserialize, Serialize};
use tokio_postgres::GenericClient;

use crate::error::{Result, StorageError};
use crate::names::qualified;

/// Minimum common migration version that installs `tf_action_review`.
pub const ACTION_REVIEW_MIN_VERSION: i32 = 113;

/// Actions subject to workspace action-review policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReviewAction {
    CreateTable,
    CreateAgent,
    CreateSkill,
    CreateWorkflow,
    CreateRow,
    UpdateRow,
    DeleteRow,
}

impl ReviewAction {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CreateTable => "create-table",
            Self::CreateAgent => "create-agent",
            Self::CreateSkill => "create-skill",
            Self::CreateWorkflow => "create-workflow",
            Self::CreateRow => "create-row",
            Self::UpdateRow => "update-row",
            Self::DeleteRow => "delete-row",
        }
    }

    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "create-table" => Ok(Self::CreateTable),
            "create-agent" => Ok(Self::CreateAgent),
            "create-skill" => Ok(Self::CreateSkill),
            "create-workflow" => Ok(Self::CreateWorkflow),
            "create-row" => Ok(Self::CreateRow),
            "update-row" => Ok(Self::UpdateRow),
            "delete-row" => Ok(Self::DeleteRow),
            _ => Err(StorageError::ReviewPolicy(format!(
                "unknown review action '{value}'"
            ))),
        }
    }

    pub const fn is_row_action(self) -> bool {
        matches!(self, Self::CreateRow | Self::UpdateRow | Self::DeleteRow)
    }
}

/// Workspace action-review policy mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReviewMode {
    Legacy,
    Auto,
    Ask,
}

impl ReviewMode {
    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "legacy" => Ok(Self::Legacy),
            "auto" => Ok(Self::Auto),
            "ask" => Ok(Self::Ask),
            _ => Err(StorageError::ReviewPolicy(format!(
                "unknown review mode '{value}'"
            ))),
        }
    }
}

/// Workspace action-review policy row from `tf_action_review`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewPolicy {
    pub mode: ReviewMode,
    pub revision: i32,
    pub rule: Option<String>,
    pub interpretation: Option<String>,
    pub actions: Vec<ReviewAction>,
}

impl ReviewPolicy {
    pub fn legacy_default() -> Self {
        Self {
            mode: ReviewMode::Legacy,
            revision: 0,
            rule: None,
            interpretation: None,
            actions: Vec::new(),
        }
    }

    /// Validates row invariants matching `packages/workspace-storage/src/action-review.ts`.
    pub fn validate(&self) -> Result<()> {
        match self.mode {
            ReviewMode::Ask => {
                let has_rule = self.rule.as_deref().is_some_and(|s| !s.trim().is_empty());
                let has_interp = self
                    .interpretation
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty());
                if !has_rule || !has_interp || self.actions.is_empty() {
                    return Err(StorageError::ReviewPolicy(
                        "ask policy requires non-empty rule, interpretation, and actions"
                            .to_owned(),
                    ));
                }
            }
            ReviewMode::Auto | ReviewMode::Legacy => {
                if self.rule.is_some() || self.interpretation.is_some() || !self.actions.is_empty()
                {
                    return Err(StorageError::ReviewPolicy(
                        "auto/legacy policy must have null rule/interpretation and empty actions"
                            .to_owned(),
                    ));
                }
            }
        }
        Ok(())
    }
}

/// Evaluates whether the given action requires human confirmation under `policy`.
///
/// Exact parity with `shouldAsk` in `packages/workspace-storage/src/action-review.ts`:
/// - `Auto` -> `false`
/// - `Ask` -> `policy.actions.contains(&action)`
/// - `Legacy` -> `!action.is_row_action()`
pub fn should_ask(policy: &ReviewPolicy, action: ReviewAction) -> bool {
    match policy.mode {
        ReviewMode::Auto => false,
        ReviewMode::Ask => policy.actions.contains(&action),
        ReviewMode::Legacy => !action.is_row_action(),
    }
}

/// Reads the workspace action-review policy with `FOR SHARE`, returning the legacy default
/// for workspaces below common migration version 113.
pub async fn read_review_policy<C: GenericClient>(
    client: &C,
    schema: &str,
    common_version: i32,
) -> Result<ReviewPolicy> {
    if common_version < ACTION_REVIEW_MIN_VERSION {
        return Ok(ReviewPolicy::legacy_default());
    }
    let table = qualified(schema, "tf_action_review");
    let sql = format!(
        "SELECT mode, revision, rule, interpretation, actions FROM {table} WHERE id = 1 FOR SHARE"
    );
    let row = client.query_opt(&sql, &[]).await?.ok_or_else(|| {
        StorageError::ReviewPolicy("tf_action_review row id=1 missing".to_owned())
    })?;

    let mode_str: String = row.get("mode");
    let revision: i32 = row.get("revision");
    let rule: Option<String> = row.get("rule");
    let interpretation: Option<String> = row.get("interpretation");
    let raw_actions: Vec<String> = row.get("actions");

    let mode = ReviewMode::parse(&mode_str)?;
    let actions = raw_actions
        .iter()
        .map(|s| ReviewAction::parse(s))
        .collect::<Result<Vec<_>>>()?;

    let policy = ReviewPolicy {
        mode,
        revision,
        rule,
        interpretation,
        actions,
    };
    policy.validate()?;
    Ok(policy)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_ask_matrix_matches_ts() {
        let all_actions = [
            ReviewAction::CreateTable,
            ReviewAction::CreateAgent,
            ReviewAction::CreateSkill,
            ReviewAction::CreateWorkflow,
            ReviewAction::CreateRow,
            ReviewAction::UpdateRow,
            ReviewAction::DeleteRow,
        ];

        // Legacy: asks for creation actions, auto-allows row actions
        let legacy = ReviewPolicy::legacy_default();
        assert!(legacy.validate().is_ok());
        assert!(should_ask(&legacy, ReviewAction::CreateTable));
        assert!(should_ask(&legacy, ReviewAction::CreateAgent));
        assert!(should_ask(&legacy, ReviewAction::CreateSkill));
        assert!(should_ask(&legacy, ReviewAction::CreateWorkflow));
        assert!(!should_ask(&legacy, ReviewAction::CreateRow));
        assert!(!should_ask(&legacy, ReviewAction::UpdateRow));
        assert!(!should_ask(&legacy, ReviewAction::DeleteRow));

        // Auto: never asks
        let auto = ReviewPolicy {
            mode: ReviewMode::Auto,
            revision: 3,
            rule: None,
            interpretation: None,
            actions: vec![],
        };
        assert!(auto.validate().is_ok());
        for action in all_actions {
            assert!(!should_ask(&auto, action));
        }

        // Ask: asks only for listed actions
        let ask = ReviewPolicy {
            mode: ReviewMode::Ask,
            revision: 4,
            rule: Some("Ask before deleting rows or creating tables".to_owned()),
            interpretation: Some("Confirm table creation and row deletion".to_owned()),
            actions: vec![ReviewAction::CreateTable, ReviewAction::DeleteRow],
        };
        assert!(ask.validate().is_ok());
        assert!(should_ask(&ask, ReviewAction::CreateTable));
        assert!(should_ask(&ask, ReviewAction::DeleteRow));
        assert!(!should_ask(&ask, ReviewAction::CreateRow));
        assert!(!should_ask(&ask, ReviewAction::UpdateRow));
        assert!(!should_ask(&ask, ReviewAction::CreateAgent));
    }

    #[test]
    fn policy_validation_rejects_inconsistent_rows() {
        let bad_ask = ReviewPolicy {
            mode: ReviewMode::Ask,
            revision: 1,
            rule: None,
            interpretation: Some("interp".to_owned()),
            actions: vec![ReviewAction::CreateTable],
        };
        assert!(bad_ask.validate().is_err());

        let bad_auto = ReviewPolicy {
            mode: ReviewMode::Auto,
            revision: 1,
            rule: Some("extra".to_owned()),
            interpretation: None,
            actions: vec![],
        };
        assert!(bad_auto.validate().is_err());
    }
}
