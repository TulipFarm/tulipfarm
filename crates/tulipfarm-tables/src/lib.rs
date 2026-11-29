#![forbid(unsafe_code)]

pub mod canonical;
pub mod definition;
pub mod error;
pub mod execution;
pub mod proposals;
pub mod query;
pub mod schema_summary;
pub mod transforms;

pub use canonical::{canonical_json, digest_json};
pub use definition::{
    FieldDefinition, FieldSpec, RelationshipCardinality, RelationshipReverse, SelectOption,
    TableDefinition, TableValues, UniqueKey, trim_decimal, validate_definition, validate_record,
    validate_value,
};
pub use error::{Result, TableError};
pub use execution::{
    AdvanceOutcome, EXECUTION_TIMEOUTS, ProposalGate, advance_table_proposal,
    advance_table_proposal_in_tx, evaluate_proposal_gate, table_policy_receipt_sql,
    table_policy_state_sql,
};
pub use proposals::{
    ProposalManifest, ProposalPlanInput, ProposalSource, ReviewedPlan, effective_proposal_sources,
    is_single_new_table_manifest, table_proposal_digest,
};
pub use schema_summary::summarize_schema_change;
pub use transforms::{
    ConvertTarget, MapCase, TransformExpr, TransformPlan, evaluate_expr, evaluate_transforms,
    validate_transform_plan,
};
