use std::collections::BTreeSet;

use tokio_postgres::GenericClient;
use uuid::Uuid;

use crate::error::{Result, StorageError};
use crate::names::{escape_identifier, qualified};

/// Kinds of recommendation refresh changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecommendationChangeKind {
    Seed,
    Table,
    Agent,
    Workflow,
    File,
    Integration,
    Membership,
}

impl RecommendationChangeKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Seed => "seed",
            Self::Table => "table",
            Self::Agent => "agent",
            Self::Workflow => "workflow",
            Self::File => "file",
            Self::Integration => "integration",
            Self::Membership => "membership",
        }
    }
}

/// Parameters for `record_recommendation_change`.
#[derive(Debug, Clone)]
pub struct RecommendationChangeInput<'a> {
    pub kind: RecommendationChangeKind,
    pub subject_id: Option<&'a str>,
    pub membership_ids: &'a [String],
    pub all_members: bool,
    pub major: bool,
}

/// Records a workspace recommendation change if `tf_recommendation_refresh` is installed.
///
/// Mirrors `recordRecommendationChange` in `packages/workspace-storage/src/recommendations.ts`.
pub async fn record_recommendation_change<C: GenericClient>(
    client: &C,
    schema: &str,
    input: RecommendationChangeInput<'_>,
) -> Result<bool> {
    let refresh_table = qualified(schema, "tf_recommendation_refresh");
    let installed: Option<String> = client
        .query_one("SELECT to_regclass($1)::text AS name", &[&refresh_table])
        .await?
        .get("name");
    if installed.is_none() {
        return Ok(false);
    }

    let mut deduped = BTreeSet::new();
    for id in input.membership_ids {
        let parsed = Uuid::parse_str(id).map_err(|e| {
            StorageError::InvalidInput(format!("invalid membership UUID '{id}': {e}"))
        })?;
        deduped.insert(parsed);
    }
    let membership_uuids: Vec<Uuid> = deduped.into_iter().collect();

    let fn_call = format!(
        "SELECT {}.record_recommendation_change($1, $2, $3::uuid[], $4, $5) AS recorded",
        escape_identifier(schema)
    );
    let row = client
        .query_one(
            &fn_call,
            &[
                &input.kind.as_str(),
                &input.subject_id,
                &membership_uuids,
                &input.all_members,
                &input.major,
            ],
        )
        .await?;
    Ok(row.get::<_, Option<bool>>("recorded").unwrap_or(false))
}
