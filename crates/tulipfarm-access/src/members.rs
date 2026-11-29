//! Workspace membership and team permission checks.

use crate::contracts::{HumanActor, Membership, TeamRole, WorkspaceRole};
use crate::error::{AccessError, Result};
use crate::lock::qualified_table;
use tokio_postgres::GenericClient;
use uuid::Uuid;

pub async fn resolve_human<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
) -> Result<HumanActor> {
    let sql = format!(
        "SELECT id, user_id, role FROM {} WHERE user_id = $1 AND removed_at IS NULL",
        qualified_table(schema, "tf_memberships")
    );
    let row = client.query_opt(&sql, &[&user_id]).await?.ok_or_else(|| {
        AccessError::WorkspaceMembershipDenied {
            user_id: user_id.to_string(),
        }
    })?;
    let role_str: String = row.get("role");
    let _ = WorkspaceRole::parse(&role_str).ok_or(AccessError::Denied)?;
    Ok(HumanActor {
        user_id: row.get("user_id"),
        membership_id: row.get("id"),
    })
}

pub async fn current_member<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
) -> Result<Membership> {
    let sql = format!(
        "SELECT id, user_id, role FROM {} WHERE id = $1 AND user_id = $2 AND removed_at IS NULL",
        qualified_table(schema, "tf_memberships")
    );
    let row = client
        .query_opt(&sql, &[&actor.membership_id, &actor.user_id])
        .await?
        .ok_or(AccessError::Denied)?;
    let role_str: String = row.get("role");
    let role = WorkspaceRole::parse(&role_str).ok_or(AccessError::Denied)?;
    Ok(Membership {
        id: row.get("id"),
        user_id: row.get("user_id"),
        role,
    })
}

pub async fn require_admin<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
) -> Result<Membership> {
    let member = current_member(client, schema, actor).await?;
    if member.role != WorkspaceRole::Admin {
        return Err(AccessError::Denied);
    }
    Ok(member)
}

struct TeamMembership {
    role: TeamRole,
    name: String,
    workspace_role: WorkspaceRole,
}

async fn team_membership<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    team_id: Uuid,
) -> Result<Option<TeamMembership>> {
    let member = current_member(client, schema, actor).await?;
    let sql = format!(
        "SELECT mt.role, t.name \
         FROM {} mt \
         JOIN {} t ON t.id = mt.team_id \
         WHERE mt.team_id = $1 AND mt.membership_id = $2",
        qualified_table(schema, "tf_member_teams"),
        qualified_table(schema, "tf_teams"),
    );
    let Some(row) = client
        .query_opt(&sql, &[&team_id, &actor.membership_id])
        .await?
    else {
        return Ok(None);
    };
    let role_str: String = row.get("role");
    let role = TeamRole::parse(&role_str).ok_or(AccessError::Denied)?;
    Ok(Some(TeamMembership {
        role,
        name: row.get("name"),
        workspace_role: member.role,
    }))
}

pub async fn can_manage_team<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    team_id: Uuid,
) -> Result<bool> {
    Ok(matches!(
        team_membership(client, schema, actor, team_id).await?,
        Some(m) if m.role == TeamRole::Manager
    ))
}

pub async fn require_team_manager<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    team_id: Uuid,
) -> Result<()> {
    if !can_manage_team(client, schema, actor, team_id).await? {
        return Err(AccessError::Denied);
    }
    Ok(())
}

/// Sharing an asset with a team requires its manager, except `_everyone` (any member)
/// and `_admin` (any workspace admin).
pub async fn can_assign_team<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    team_id: Uuid,
) -> Result<bool> {
    let Some(m) = team_membership(client, schema, actor, team_id).await? else {
        return Ok(false);
    };
    Ok(m.name == "_everyone"
        || if m.name == "_admin" {
            m.workspace_role == WorkspaceRole::Admin
        } else {
            m.role == TeamRole::Manager
        })
}

pub async fn require_team_assignment<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    team_id: Uuid,
) -> Result<()> {
    if !can_assign_team(client, schema, actor, team_id).await? {
        return Err(AccessError::Denied);
    }
    Ok(())
}

pub async fn require_team_member<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    team_id: Uuid,
) -> Result<()> {
    if team_membership(client, schema, actor, team_id)
        .await?
        .is_none()
    {
        return Err(AccessError::Denied);
    }
    Ok(())
}
