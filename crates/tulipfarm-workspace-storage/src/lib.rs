#![forbid(unsafe_code)]

pub mod action_review;
pub mod credentials;
pub mod error;
pub mod lifecycle;
pub mod migrations;
pub mod names;
pub mod provisioning;
pub mod recommendations;
pub mod runtime;
pub mod soul;

pub use action_review::{
    ACTION_REVIEW_MIN_VERSION, ReviewAction, ReviewMode, ReviewPolicy, read_review_policy,
    should_ask,
};
pub use credentials::{
    Capability, CredentialBinding, KeyringSet, decrypt_credential, encrypt_credential,
    generate_password, load_keyring_from_env,
};
pub use error::{Result, StorageError, StorageUnavailableCode};
pub use lifecycle::{
    InitializeWorkspaceStorageResult, WorkspaceMaintenance, WorkspaceMaintenanceConfig,
};
pub use migrations::{
    CommonMigration, apply_common_migrations, assert_published_target, load_common_migrations,
    lock_rollout_target, lock_workspace_migration, migration_target, render_migration,
};
pub use names::{
    COMMON_COMPATIBILITY, COMMON_TABLES, CommonCompatibility, WorkspaceNames, common_compatibility,
    common_tables, escape_identifier, escape_literal, qualified, table_table_name,
    workspace_id_from_schema, workspace_names,
};
pub use provisioning::{
    MaintenanceTransaction, NoopProvisionHooks, ProvisionHooks, ProvisionInput, ProvisionResult,
    TransactionTimeouts, WorkspaceRolePasswords, build_role_connection_url,
    grant_workspace_settings_authority, online_capture_ready, pgvector_installed,
    provision_workspace, read_common_version, verify_workspace_isolation,
    with_maintenance_transaction,
};
pub use recommendations::{
    RecommendationChangeInput, RecommendationChangeKind, active_recommendation_members,
    record_recommendation_change,
};
pub use runtime::{WorkspaceAccess, WorkspaceRuntime, WorkspaceRuntimeConfig, WorkspaceTx};
pub use soul::{
    ResolvedAwsCredentials, SoulCredentials, SoulHead, SoulSeed, SoulStorageConfig, StarterBundle,
    create_starter_bundle, initialize_soul, verify_starter_bundle,
};
