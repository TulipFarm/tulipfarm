#![forbid(unsafe_code)]

mod audit;
pub mod email_domains;
pub mod error;
pub mod hooks;
pub mod invitation_expiry;
pub mod lifecycle;
pub mod migrations;
pub mod names;
pub mod provisioning;
pub mod referrals;
pub mod soul;

pub use audit::{AuditSweepResult, run_audit_purge, sweep_audit_history};
pub use email_domains::DisposableEmails;
pub use error::WorkspaceStorageError;
pub use hooks::{NoopProvisionHooks, ProvisionHooks, ReferralProgram, WorkspaceCreatedEvent};
pub use invitation_expiry::{
    InvitationExpiryConfig, InvitationExpirySweepResult, ResolvedCapabilityCredential,
    expire_invitations_sweep, resolve_migration_credential,
};
pub use lifecycle::{WorkspaceMaintenance, WorkspaceMaintenanceConfig};
pub use migrations::{
    Migration, apply_common_migrations, assert_published_target, embedded_common_migrations,
    lock_rollout_target, lock_workspace_migration, migration_target,
};
pub use names::{
    WorkspaceNames, common_tables, escape_identifier, escape_literal, qualified,
    validate_table_name, workspace_names, workspace_names_from_uuid,
};
pub use provisioning::{
    MaintenanceCapability, ProvisionPasswords, WorkspaceSeed, fence_workspace_access,
    grant_workspace_settings_authority, provision_workspace, record_recommendation_change,
    verify_workspace_isolation, with_maintenance_transaction,
};
pub use referrals::{ReferralSweepResult, sweep_referrals};
pub use soul::{SoulResult, create_starter_bundle, initialize_soul, verify_starter_bundle};
