use serde::{Deserialize, Serialize};
use tokio_postgres::Transaction;
use tulipfarm_workspace_storage::qualified;

use crate::AccessError;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewPolicy {
    pub mode: String,
    pub revision: i32,
    pub rule: Option<String>,
    pub interpretation: Option<String>,
    pub actions: Vec<String>,
}

pub async fn read_review_policy(
    tx: &Transaction<'_>,
    schema: &str,
    common_version: Option<i64>,
) -> Result<ReviewPolicy, AccessError> {
    if let Some(v) = common_version
        && (1..113).contains(&v)
    {
        return Ok(ReviewPolicy {
            mode: "legacy".to_owned(),
            revision: 0,
            rule: None,
            interpretation: None,
            actions: Vec::new(),
        });
    }
    let rel = qualified(schema, "tf_action_review");
    let has_table = tx
        .query_one("SELECT to_regclass($1)::text AS relation", &[&rel])
        .await?
        .try_get::<_, Option<String>>("relation")?
        .is_some();
    if !has_table {
        return Ok(ReviewPolicy {
            mode: "legacy".to_owned(),
            revision: 0,
            rule: None,
            interpretation: None,
            actions: Vec::new(),
        });
    }
    let row = tx
        .query_opt(
            &format!("SELECT mode, revision, rule, interpretation, actions FROM {rel} WHERE id = 1 FOR SHARE"),
            &[],
        )
        .await?
        .ok_or_else(|| AccessError::InvalidPolicy("Invalid workspace action review policy".to_owned()))?;
    let mode: String = row.try_get("mode")?;
    let revision: i32 = row.try_get("revision")?;
    let rule: Option<String> = row.try_get("rule")?;
    let interpretation: Option<String> = row.try_get("interpretation")?;
    let actions: Vec<String> = row.try_get("actions")?;

    let valid = if mode == "ask" {
        rule.is_some() && interpretation.is_some() && !actions.is_empty()
    } else if matches!(mode.as_str(), "auto" | "legacy" | "risk") {
        rule.is_none() && interpretation.is_none() && actions.is_empty()
    } else {
        false
    };
    if !valid {
        return Err(AccessError::InvalidPolicy(
            "Inconsistent workspace action review policy".to_owned(),
        ));
    }
    Ok(ReviewPolicy {
        mode,
        revision,
        rule,
        interpretation,
        actions,
    })
}

pub fn should_ask(policy: &ReviewPolicy, action: &str) -> Result<bool, AccessError> {
    match policy.mode.as_str() {
        "auto" => Ok(false),
        "ask" => Ok(policy.actions.iter().any(|a| a == action)),
        "risk" => Ok(action == "delete-row"),
        "legacy" => Ok(!matches!(
            action,
            "create-row" | "update-row" | "delete-row"
        )),
        _ => Err(AccessError::InvalidPolicy(
            "Invalid workspace action review mode".to_owned(),
        )),
    }
}
