#![forbid(unsafe_code)]

pub mod canonical;
pub mod cleanup;
pub mod definition;
pub mod error;
pub mod execution;
pub mod proposal_data;
pub mod store;
pub mod transforms;

pub use canonical::{canonical_json, table_proposal_digest};
pub use cleanup::{CleanupResult, run_table_cleanup_batch};
pub use error::TableError;
pub use execution::{AdvanceOutcome, TableExecutionConfig, advance_table_proposal};
