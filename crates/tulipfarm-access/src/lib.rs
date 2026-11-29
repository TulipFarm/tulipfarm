//! Workspace authorization, actor types, advisory/row locking, and RBAC grants.
//!
//! Mirrors `packages/access/src/` in TypeScript.

pub mod contracts;
pub mod error;
pub mod grants;
pub mod lock;
pub mod members;

pub use contracts::{
    Actor, AgentPermission, AppActor, AssetPermission, HumanActor, IntegrationPermission,
    Membership, SkillPermission, SlackPermission, TablePermission, TeamRole, WorkspaceRole,
};
pub use error::{AccessError, Result};
pub use grants::{
    AgentGrantOptions, DefinitionKind, ManagerDeparture, build_human_table_grant_predicate,
    build_manager_handoff_sql, can_access_table, can_manage_skill, definition_grant_predicate,
    departure_needs_manager_handoff, relation_installed, require_agent_grant,
    require_agent_run_history, require_skill_grant, require_table_permission,
    table_person_grants_installed,
};
pub use lock::{LockMode, lock_authorization, qualified_table, quote_ident};
pub use members::{
    can_assign_team, can_manage_team, current_member, require_admin, require_team_assignment,
    require_team_manager, require_team_member, resolve_human,
};
