use std::collections::BTreeSet;

use tokio_postgres::GenericClient;
use uuid::Uuid;

use crate::error::{Result, StorageError};
use crate::names::{escape_identifier, qualified};

/// Kinds of recommendation refresh changes matching `packages/workspace-storage/src/recommendations.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecommendationChangeKind {
    Definition,
    Integration,
    Memory,
    Knowledge,
    File,
    Rows,
    Membership,
    Project,
    Settings,
    Seed,
    Repair,
}

impl RecommendationChangeKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Definition => "definition",
            Self::Integration => "integration",
            Self::Memory => "memory",
            Self::Knowledge => "knowledge",
            Self::File => "file",
            Self::Rows => "rows",
            Self::Membership => "membership",
            Self::Project => "project",
            Self::Settings => "settings",
            Self::Seed => "seed",
            Self::Repair => "repair",
        }
    }
}

/// Parameters for `record_recommendation_change`.
#[derive(Debug, Clone)]
pub struct RecommendationChangeInput<'a> {
    pub id: Uuid,
    pub kind: RecommendationChangeKind,
    pub source_id: &'a str,
    pub membership_ids: &'a [String],
    pub invalidate: bool,
}

/// Returns all active (non-removed) membership UUIDs in a workspace schema.
pub async fn active_recommendation_members<C: GenericClient>(
    client: &C,
    schema: &str,
) -> Result<Vec<String>> {
    let table = qualified(schema, "tf_memberships");
    let rows = client
        .query(
            &format!("SELECT id::text AS id FROM {table} WHERE removed_at IS NULL ORDER BY id"),
            &[],
        )
        .await?;
    Ok(rows.into_iter().map(|r| r.get::<_, String>("id")).collect())
}

/// Records a workspace recommendation change if `tf_recommendation_refresh` is installed.
///
/// Matches `record_recommendation_change(uuid, text, text, uuid[], boolean)` in `0001_baseline.sql`
/// and `packages/workspace-storage/src/recommendations.ts`.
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

    if input.source_id.is_empty() || input.source_id.len() > 256 {
        return Err(StorageError::InvalidInput(
            "recommendation source_id must be 1..=256 characters".to_owned(),
        ));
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
        "SELECT {}.record_recommendation_change($1::uuid, $2::text, $3::text, $4::uuid[], $5::boolean) AS recorded",
        escape_identifier(schema)
    );
    let row = client
        .query_one(
            &fn_call,
            &[
                &input.id,
                &input.kind.as_str(),
                &input.source_id,
                &membership_uuids,
                &input.invalidate,
            ],
        )
        .await?;
    Ok(row.get::<_, Option<bool>>("recorded").unwrap_or(false))
}
