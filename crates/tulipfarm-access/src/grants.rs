//! Agent and skill permission grant checks.
//!
//! Mirrors `packages/access/src/agent-permissions.ts`.

use crate::contracts::{AgentPermission, HumanActor, SkillPermission};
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
}
