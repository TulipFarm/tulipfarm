use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::canonical::digest_json;
use crate::error::Result;

/// Computes the deterministic SHA-256 digest of a table proposal manifest.
///
/// Matches `tableProposalDigest` in `packages/tables/src/proposals.ts` (`digestJson(manifest)`).
pub fn table_proposal_digest(manifest: &Value) -> Result<String> {
    digest_json(manifest)
}

/// Typed representation of a table proposal manifest stored in `tf_table_proposals.manifest`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalManifest {
    pub plans: Vec<ReviewedPlan>,
    #[serde(default)]
    pub sources: Vec<ProposalSource>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// A single reviewed plan entry inside `ProposalManifest.plans`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedPlan {
    pub input: ProposalPlanInput,
    #[serde(default)]
    pub before: Option<Value>,
    #[serde(default)]
    pub after: Option<Value>,
    #[serde(default)]
    pub effect: Option<Value>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// Discriminated plan input matching `packages/tables/src/proposal-contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ProposalPlanInput {
    Schema {
        #[serde(rename = "tableId")]
        table_id: String,
        #[serde(default, rename = "expectedRevision")]
        expected_revision: Option<i64>,
        #[serde(default)]
        definition: Option<Value>,
        #[serde(default)]
        transforms: Option<Value>,
        #[serde(flatten)]
        extra: serde_json::Map<String, Value>,
    },
    Records {
        #[serde(rename = "tableId")]
        table_id: String,
        #[serde(default, rename = "expectedRevision")]
        expected_revision: Option<i64>,
        #[serde(default)]
        operations: Vec<Value>,
        #[serde(flatten)]
        extra: serde_json::Map<String, Value>,
    },
    Import {
        #[serde(rename = "tableId")]
        table_id: String,
        #[serde(default, rename = "expectedRevision")]
        expected_revision: Option<i64>,
        #[serde(default)]
        operations: Vec<Value>,
        #[serde(default, rename = "fileId")]
        file_id: Option<String>,
        #[serde(default, rename = "attachmentId")]
        attachment_id: Option<String>,
        #[serde(default, rename = "importResultId")]
        import_result_id: Option<String>,
        #[serde(flatten)]
        extra: serde_json::Map<String, Value>,
    },
    Archive {
        #[serde(rename = "tableId")]
        table_id: String,
        #[serde(default, rename = "expectedRevision")]
        expected_revision: Option<i64>,
        #[serde(flatten)]
        extra: serde_json::Map<String, Value>,
    },
    Restore {
        #[serde(rename = "tableId")]
        table_id: String,
        #[serde(default, rename = "expectedRevision")]
        expected_revision: Option<i64>,
        #[serde(flatten)]
        extra: serde_json::Map<String, Value>,
    },
}

impl ProposalPlanInput {
    pub fn table_id(&self) -> &str {
        match self {
            Self::Schema { table_id, .. }
            | Self::Records { table_id, .. }
            | Self::Import { table_id, .. }
            | Self::Archive { table_id, .. }
            | Self::Restore { table_id, .. } => table_id,
        }
    }

    pub fn kind_str(&self) -> &'static str {
        match self {
            Self::Schema { .. } => "schema",
            Self::Records { .. } => "records",
            Self::Import { .. } => "import",
            Self::Archive { .. } => "archive",
            Self::Restore { .. } => "restore",
        }
    }
}

/// Source provenance entry attached to a proposal (table, file, attachment, import result).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ProposalSource {
    Table {
        #[serde(rename = "tableId")]
        table_id: String,
    },
    File {
        #[serde(rename = "fileId")]
        file_id: String,
    },
    Attachment {
        #[serde(rename = "attachmentId")]
        attachment_id: String,
    },
    ImportResult {
        #[serde(rename = "importResultId")]
        import_result_id: String,
    },
}

/// Collects the deduplicated set of effective sources referenced by a proposal manifest.
///
/// Mirrors `effectiveProposalSources` in `packages/tables/src/proposal-sources.ts`.
pub fn effective_proposal_sources(manifest: &ProposalManifest) -> Vec<ProposalSource> {
    let mut set = BTreeSet::new();
    for src in &manifest.sources {
        set.insert(src.clone());
    }
    for plan in &manifest.plans {
        if let ProposalPlanInput::Import {
            file_id,
            attachment_id,
            import_result_id,
            ..
        } = &plan.input
        {
            if let Some(id) = file_id {
                set.insert(ProposalSource::File {
                    file_id: id.clone(),
                });
            }
            if let Some(id) = attachment_id {
                set.insert(ProposalSource::Attachment {
                    attachment_id: id.clone(),
                });
            }
            if let Some(id) = import_result_id {
                set.insert(ProposalSource::ImportResult {
                    import_result_id: id.clone(),
                });
            }
        }
    }
    set.into_iter().collect()
}

/// Returns `true` when `manifest` is a single new-table creation schema proposal
/// (`plans.len() == 1`, `kind == "schema"`, `expectedRevision == null`, `before == null`).
pub fn is_single_new_table_manifest(manifest: &ProposalManifest) -> bool {
    if manifest.plans.len() != 1 {
        return false;
    }
    let plan = &manifest.plans[0];
    matches!(
        &plan.input,
        ProposalPlanInput::Schema {
            expected_revision: None,
            ..
        }
    ) && plan.before.is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn proposal_digest_is_order_independent_for_object_keys() {
        let m1 = json!({
            "sources": [],
            "plans": [{
                "before": null,
                "input": {
                    "tableId": "11111111-1111-4111-8111-111111111111",
                    "kind": "schema",
                    "expectedRevision": null
                }
            }]
        });
        let m2 = json!({
            "plans": [{
                "input": {
                    "expectedRevision": null,
                    "kind": "schema",
                    "tableId": "11111111-1111-4111-8111-111111111111"
                },
                "before": null
            }],
            "sources": []
        });
        let d1 = table_proposal_digest(&m1).unwrap();
        let d2 = table_proposal_digest(&m2).unwrap();
        assert_eq!(d1, d2);
        // Exact SHA-256 golden vector verified against Node/TypeScript canonicalJson.
        assert_eq!(
            d1,
            "00bed0f4bf7b036c296cf81203c47370c5496402a0e731d6b6ac68d7fbb1433f"
        );
    }

    #[test]
    fn effective_sources_deduplicates_manifest_and_import_sources() {
        let manifest: ProposalManifest = serde_json::from_value(json!({
            "plans": [{
                "input": {
                    "kind": "import",
                    "tableId": "11111111-1111-4111-8111-111111111111",
                    "fileId": "file-1",
                    "operations": []
                }
            }],
            "sources": [
                { "kind": "file", "fileId": "file-1" },
                { "kind": "table", "tableId": "22222222-2222-4222-8222-222222222222" }
            ]
        }))
        .unwrap();

        let sources = effective_proposal_sources(&manifest);
        assert_eq!(sources.len(), 2);
        assert!(!is_single_new_table_manifest(&manifest));
    }
}
