//! Agent and skill permission grant checks.
//!
//! Mirrors `packages/access/src/agent-permissions.ts`.

use crate::contracts::{AgentPermission, HumanActor, SkillPermission, WorkspaceRole};
use crate::error::{AccessError, Result};
use crate::lock::qualified_table;
use crate::members::current_member;
use tokio_postgres::GenericClient;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DefinitionKind {
    Agent,
    Skill,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct AgentGrantOptions {
    pub archived: bool,
    pub deleted: bool,
}

/// Build the SQL predicate checking person or team grants for an agent or skill.
/// `id_expr`, `membership_expr`, and `permission_expr` must be internal SQL expressions
/// or parameter placeholders (`$1`, `$2`, ...), never untrusted values.
pub fn definition_grant_predicate(
    schema: &str,
    kind: DefinitionKind,
    id_expr: &str,
    membership_expr: &str,
    permission_expr: &str,
) -> String {
    let (column, teams_table, people_table) = match kind {
        DefinitionKind::Agent => ("agent_id", "tf_agent_grants", "tf_agent_person_grants"),
        DefinitionKind::Skill => ("skill_id", "tf_skill_team_grants", "tf_skill_person_grants"),
    };
    let people = qualified_table(schema, people_table);
    let teams = qualified_table(schema, teams_table);
    let member_teams = qualified_table(schema, "tf_member_teams");
    format!(
        "(EXISTS (SELECT 1 FROM {people} grant_person \
                  WHERE grant_person.{column}={id_expr} \
                    AND grant_person.membership_id={membership_expr} \
                    AND (grant_person.permission={permission_expr} OR ({permission_expr}='read' AND grant_person.permission='manage'))) \
          OR EXISTS (SELECT 1 FROM {teams} grant_team \
                     JOIN {member_teams} grant_member ON grant_member.team_id=grant_team.team_id \
                     WHERE grant_team.{column}={id_expr} \
                       AND grant_member.membership_id={membership_expr} \
                       AND (grant_team.permission={permission_expr} OR ({permission_expr}='read' AND grant_team.permission='manage'))))"
    )
}

pub async fn require_agent_grant<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    agent_id: Uuid,
    permission: AgentPermission,
    options: AgentGrantOptions,
) -> Result<()> {
    current_member(client, schema, actor).await?;
    let predicate = definition_grant_predicate(schema, DefinitionKind::Agent, "a.id", "$2", "$3");
    let lifecycle = if options.archived {
        "a.archived_at IS NOT NULL"
    } else if options.deleted {
        "TRUE"
    } else {
        "a.deleted_at IS NULL"
    };
    let sql = format!(
        "SELECT 1 FROM {} a WHERE a.id=$1 AND a.saved_revision IS NOT NULL AND {lifecycle} AND {predicate}",
        qualified_table(schema, "tf_agents"),
    );
    let perm_str = permission.as_str();
    let row = client
        .query_opt(&sql, &[&agent_id, &actor.membership_id, &perm_str])
        .await?;
    if row.is_none() {
        return Err(AccessError::Denied);
    }
    Ok(())
}

pub async fn require_skill_grant<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    skill_id: Uuid,
    permission: SkillPermission,
) -> Result<()> {
    current_member(client, schema, actor).await?;
    let predicate = definition_grant_predicate(schema, DefinitionKind::Skill, "s.id", "$2", "$3");
    let sql = format!(
        "SELECT 1 FROM {} s WHERE s.id=$1 AND {predicate}",
        qualified_table(schema, "tf_workspace_skills"),
    );
    let perm_str = permission.as_str();
    let row = client
        .query_opt(&sql, &[&skill_id, &actor.membership_id, &perm_str])
        .await?;
    if row.is_none() {
        return Err(AccessError::Denied);
    }
    Ok(())
}

pub async fn can_manage_skill<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    skill_id: Uuid,
) -> Result<bool> {
    match require_skill_grant(client, schema, actor, skill_id, SkillPermission::Manage).await {
        Ok(()) => Ok(true),
        Err(AccessError::Denied) => Ok(false),
        Err(err) => Err(err),
    }
}

pub async fn require_agent_run_history<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    run_id: Uuid,
) -> Result<()> {
    let member = current_member(client, schema, actor).await?;
    let sql = format!(
        "SELECT kind, membership_id, user_id, agent_id FROM {} WHERE id = $1",
        qualified_table(schema, "tf_agent_runs"),
    );
    let row = client
        .query_opt(&sql, &[&run_id])
        .await?
        .ok_or(AccessError::Denied)?;
    let kind: String = row.get("kind");
    let membership_id: Option<Uuid> = row.get("membership_id");
    let user_id: Option<String> = row.get("user_id");
    let agent_id: Uuid = row.get("agent_id");

    if kind == "delegated" {
        if membership_id != Some(member.id) || user_id.as_deref() != Some(actor.user_id.as_str()) {
            return Err(AccessError::Denied);
        }
        return Ok(());
    }
    if kind != "scheduled" {
        return Err(AccessError::Denied);
    }

    require_agent_grant(
        client,
        schema,
        actor,
        agent_id,
        AgentPermission::Invoke,
        AgentGrantOptions::default(),
    )
    .await?;

    let aud_sql = format!(
        "SELECT 1 FROM {} WHERE run_id = $1 AND membership_id = $2",
        qualified_table(schema, "tf_agent_run_audience"),
    );
    let aud = client
        .query_opt(&aud_sql, &[&run_id, &actor.membership_id])
        .await?;
    if aud.is_none() {
        return Err(AccessError::Denied);
    }
    Ok(())
}

/// Checks whether a qualified table/relation exists via `to_regclass($1) IS NOT NULL`.
pub async fn relation_installed<C: GenericClient>(
    client: &C,
    qualified_name: &str,
) -> Result<bool> {
    let row = client
        .query_one(
            "SELECT to_regclass($1) IS NOT NULL AS installed",
            &[&qualified_name],
        )
        .await?;
    Ok(row.get("installed"))
}

pub async fn table_person_grants_installed<C: GenericClient>(
    client: &C,
    schema: &str,
) -> Result<bool> {
    relation_installed(client, &qualified_table(schema, "tf_table_person_grants")).await
}

/// Builds the SQL predicate for human table permissions (team grants + team-owned grants + optional direct person grants).
///
/// Expressions must be trusted SQL fragments, never user input.
pub fn build_human_table_grant_predicate(
    schema: &str,
    membership_expr: &str,
    asset_expr: &str,
    permissions_expr: &str,
    include_person_grants: bool,
) -> String {
    let member_teams = qualified_table(schema, "tf_member_teams");
    let grants = qualified_table(schema, "tf_grants");
    let catalog = qualified_table(schema, "tf_table_catalog");

    let team = format!(
        "EXISTS (SELECT 1 FROM {member_teams} mt \
         JOIN {grants} g ON g.team_id = mt.team_id \
         WHERE mt.membership_id = {membership_expr} AND g.asset_id = {asset_expr} AND g.permission = ANY({permissions_expr}))"
    );
    let owned = format!(
        "EXISTS (SELECT 1 FROM {catalog} cat \
         JOIN {grants} og ON og.asset_id = cat.owning_team_id \
         JOIN {member_teams} omt ON omt.team_id = og.team_id \
         WHERE cat.id = {asset_expr} AND omt.membership_id = {membership_expr} \
           AND og.permission <> 'table.create' AND og.permission = ANY({permissions_expr}))"
    );
    let mut alternatives = vec![team, owned];
    if include_person_grants {
        let person_grants = qualified_table(schema, "tf_table_person_grants");
        alternatives.push(format!(
            "EXISTS (SELECT 1 FROM {person_grants} pg \
             WHERE pg.membership_id = {membership_expr} AND pg.asset_id = {asset_expr} AND pg.permission = ANY({permissions_expr}))"
        ));
        alternatives.push(format!(
            "EXISTS (SELECT 1 FROM {catalog} pcat \
             JOIN {person_grants} opg ON opg.asset_id = pcat.owning_team_id \
             WHERE pcat.id = {asset_expr} AND opg.membership_id = {membership_expr} \
               AND opg.permission <> 'table.create' AND opg.permission = ANY({permissions_expr}))"
        ));
    }
    format!("({})", alternatives.join(" OR "))
}

/// Checks whether a human actor has `permission` on `asset_id` (a table or owning team for `table.create`).
pub async fn can_access_table<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    asset_id: Uuid,
    permission: crate::contracts::TablePermission,
) -> Result<bool> {
    if permission.is_row_write() {
        let sys_pkg = qualified_table(schema, "tf_system_package_installations");
        if relation_installed(client, &sys_pkg).await? {
            let locked = client
                .query_opt(
                    &format!(
                        "SELECT 1 FROM {sys_pkg} i, \
                         LATERAL jsonb_array_elements(i.nodes) node \
                         WHERE node->>'kind'='table' AND node->>'resourceId'=$1 \
                           AND node->>'state'<>'completed' LIMIT 1"
                    ),
                    &[&asset_id.to_string()],
                )
                .await?;
            if locked.is_some() {
                return Ok(false);
            }
        }
    }

    let member = current_member(client, schema, actor).await?;
    if member.role == WorkspaceRole::Admin {
        return Ok(true);
    }

    let has_person_grants = table_person_grants_installed(client, schema).await?;
    let predicate =
        build_human_table_grant_predicate(schema, "$1", "$2", "$3::text[]", has_person_grants);
    let perms: Vec<&str> = vec![permission.as_str()];
    let row = client
        .query_opt(
            &format!("SELECT 1 WHERE {predicate}"),
            &[&actor.membership_id, &asset_id, &perms],
        )
        .await?;
    Ok(row.is_some())
}

pub async fn require_table_permission<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    asset_id: Uuid,
    permission: crate::contracts::TablePermission,
) -> Result<()> {
    if !can_access_table(client, schema, actor, asset_id, permission).await? {
        return Err(AccessError::Denied);
    }
    Ok(())
}

/// Mirrors `packages/access/src/manager-handoff.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagerDeparture {
    Member { membership_id: Uuid },
    Enrollment { membership_id: Uuid, team_id: Uuid },
    Team { team_id: Uuid },
}

#[derive(Debug, Clone, Copy)]
enum PrincipalScope {
    Person,
    Team,
    Both,
}

struct ManagerSource {
    kind: &'static str,
    table: &'static str,
    item: &'static str,
    manages: &'static str,
    principals: PrincipalScope,
    live: Option<(&'static str, &'static str)>,
}

const MANAGER_SOURCES: &[ManagerSource] = &[
    ManagerSource {
        kind: "project",
        table: "tf_project_members",
        item: "project_id",
        manages: "g.role='manager' AND g.removed_at IS NULL",
        principals: PrincipalScope::Person,
        live: None,
    },
    ManagerSource {
        kind: "agent",
        table: "tf_agent_person_grants",
        item: "agent_id",
        manages: "g.permission='manage'",
        principals: PrincipalScope::Person,
        live: Some(("tf_agents", "i.deleted_at IS NULL")),
    },
    ManagerSource {
        kind: "agent",
        table: "tf_agent_grants",
        item: "agent_id",
        manages: "g.permission='manage'",
        principals: PrincipalScope::Team,
        live: Some(("tf_agents", "i.deleted_at IS NULL")),
    },
    ManagerSource {
        kind: "skill",
        table: "tf_skill_person_grants",
        item: "skill_id",
        manages: "g.permission='manage'",
        principals: PrincipalScope::Person,
        live: None,
    },
    ManagerSource {
        kind: "skill",
        table: "tf_skill_team_grants",
        item: "skill_id",
        manages: "g.permission='manage'",
        principals: PrincipalScope::Team,
        live: None,
    },
    ManagerSource {
        kind: "workflow",
        table: "tf_workflow_grants",
        item: "workflow_id",
        manages: "g.permission='manage'",
        principals: PrincipalScope::Both,
        live: Some(("tf_workflows", "to_jsonb(i)->>'archived_at' IS NULL")),
    },
    ManagerSource {
        kind: "workflow-provider",
        table: "tf_workflow_provider_grants",
        item: "integration_id",
        manages: "g.permission='manage'",
        principals: PrincipalScope::Both,
        live: None,
    },
    ManagerSource {
        kind: "integration",
        table: "tf_integration_person_grants",
        item: "integration_id",
        manages: "g.permission='manage'",
        principals: PrincipalScope::Person,
        live: Some(("tf_integrations", "i.deleted_at IS NULL")),
    },
    ManagerSource {
        kind: "integration",
        table: "tf_integration_grants",
        item: "integration_id",
        manages: "g.permission='manage'",
        principals: PrincipalScope::Team,
        live: Some(("tf_integrations", "i.deleted_at IS NULL")),
    },
    ManagerSource {
        kind: "mcp-integration",
        table: "tf_mcp_managers",
        item: "integration_id",
        manages: "true",
        principals: PrincipalScope::Both,
        live: Some((
            "tf_mcp_integrations",
            "i.ownership='shared' AND i.lifecycle<>'deleted'",
        )),
    },
    ManagerSource {
        kind: "atlassian-account",
        table: "tf_atlassian_account_managers",
        item: "account_id",
        manages: "true",
        principals: PrincipalScope::Both,
        live: Some(("tf_atlassian_accounts", "i.ownership='business'")),
    },
    ManagerSource {
        kind: "slack-installation",
        table: "tf_slack_installation_managers",
        item: "installation_id",
        manages: "true",
        principals: PrincipalScope::Both,
        live: Some(("tf_slack_installations", "i.state<>'revoked'")),
    },
];

pub fn build_manager_handoff_sql(schema: &str) -> String {
    let mut rows = Vec::new();
    let member_teams = qualified_table(schema, "tf_member_teams");
    for source in MANAGER_SOURCES {
        let tbl = qualified_table(schema, source.table);
        let live = match source.live {
            Some((live_tbl, cond)) => format!(
                " AND EXISTS (SELECT 1 FROM {} i WHERE i.id=g.{} AND {cond})",
                qualified_table(schema, live_tbl),
                source.item
            ),
            None => String::new(),
        };
        let kind = format!("'{}'::text", source.kind);
        if !matches!(source.principals, PrincipalScope::Team) {
            rows.push(format!(
                "SELECT {kind} AS kind,g.{item} AS item_id,g.membership_id,NULL::uuid AS team_id \
                 FROM {tbl} g WHERE g.membership_id IS NOT NULL AND {manages}{live}",
                item = source.item,
                manages = source.manages,
            ));
        }
        if !matches!(source.principals, PrincipalScope::Person) {
            rows.push(format!(
                "SELECT {kind} AS kind,g.{item} AS item_id,mt.membership_id,g.team_id \
                 FROM {tbl} g JOIN {member_teams} mt ON mt.team_id=g.team_id WHERE {manages}{live}",
                item = source.item,
                manages = source.manages,
            ));
        }
    }
    let memberships = qualified_table(schema, "tf_memberships");
    format!(
        "WITH managers AS (\
          SELECT r.kind,r.item_id,r.membership_id,r.team_id,\
            (($1::uuid IS NULL OR r.membership_id=$1) AND ($2::uuid IS NULL OR r.team_id IS NOT DISTINCT FROM $2)) AS departing \
          FROM ({union}) r \
          JOIN {memberships} m ON m.id=r.membership_id AND m.removed_at IS NULL\
        ) \
        SELECT 1 FROM managers WHERE (kind,item_id) IN (SELECT kind,item_id FROM managers WHERE departing) \
        GROUP BY kind,item_id HAVING bool_and(departing) LIMIT 1",
        union = rows.join(" UNION ALL "),
    )
}

/// True when the departure would leave a currently managed item without any current manager.
pub async fn departure_needs_manager_handoff<C: GenericClient>(
    client: &C,
    schema: &str,
    departure: ManagerDeparture,
) -> Result<bool> {
    let (membership_id, team_id) = match departure {
        ManagerDeparture::Member { membership_id } => (Some(membership_id), None),
        ManagerDeparture::Enrollment {
            membership_id,
            team_id,
        } => (Some(membership_id), Some(team_id)),
        ManagerDeparture::Team { team_id } => (None, Some(team_id)),
    };
    let sql = build_manager_handoff_sql(schema);
    let row = client.query_opt(&sql, &[&membership_id, &team_id]).await?;
    Ok(row.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_agent_and_skill_grant_predicates() {
        let agent_pred =
            definition_grant_predicate("ws_a", DefinitionKind::Agent, "a.id", "$2", "$3");
        assert!(agent_pred.contains("\"ws_a\".\"tf_agent_person_grants\""));
        assert!(agent_pred.contains("\"ws_a\".\"tf_agent_grants\""));
        assert!(agent_pred.contains("grant_person.agent_id=a.id"));
        assert!(agent_pred.contains("$3='read' AND grant_person.permission='manage'"));

        let skill_pred =
            definition_grant_predicate("ws_a", DefinitionKind::Skill, "s.id", "$2", "$3");
        assert!(skill_pred.contains("\"ws_a\".\"tf_skill_person_grants\""));
        assert!(skill_pred.contains("\"ws_a\".\"tf_skill_team_grants\""));
        assert!(skill_pred.contains("grant_person.skill_id=s.id"));
    }

    #[test]
    fn builds_human_table_grant_predicate_with_and_without_person_grants() {
        let without = build_human_table_grant_predicate("ws_a", "$1", "$2", "$3::text[]", false);
        assert!(without.contains("\"ws_a\".\"tf_grants\""));
        assert!(without.contains("\"ws_a\".\"tf_table_catalog\""));
        assert!(!without.contains("tf_table_person_grants"));

        let with = build_human_table_grant_predicate("ws_a", "$1", "$2", "$3::text[]", true);
        assert!(with.contains("\"ws_a\".\"tf_table_person_grants\""));
    }
}
