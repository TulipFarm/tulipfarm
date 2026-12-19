use tokio_postgres::{Error, Transaction};
use tulipfarm_workspace_storage::escape_identifier;

use crate::Member;

pub async fn can_leave(tx: &Transaction<'_>, schema: &str, member: &Member) -> Result<bool, Error> {
    let s = escape_identifier(schema);
    let params = [(
        &member.id as &(dyn tokio_postgres::types::ToSql + Sync),
        tokio_postgres::types::Type::UUID,
    )];
    if member.role == "admin"
        && tx
            .query_typed_opt(
                &format!(
                    "SELECT 1 FROM {s}.tf_memberships
                     WHERE role='admin' AND removed_at IS NULL AND id<>$1 LIMIT 1"
                ),
                &params,
            )
            .await?
            .is_none()
    {
        return Ok(false);
    }
    let final_manager = format!(
        "SELECT 1 FROM {s}.tf_member_teams mt
         WHERE mt.membership_id=$1 AND mt.role='manager' AND NOT EXISTS (
             SELECT 1 FROM {s}.tf_member_teams other
             JOIN {s}.tf_memberships m ON m.id=other.membership_id AND m.removed_at IS NULL
             WHERE other.team_id=mt.team_id AND other.role='manager' AND other.membership_id<>$1
         ) LIMIT 1"
    );
    if tx.query_typed_opt(&final_manager, &params).await?.is_some() {
        return Ok(false);
    }
    let handoff = format!(
        "WITH grants(kind,item_id,membership_id,team_id) AS (
            SELECT 'project', project_id, membership_id, NULL::uuid
            FROM {s}.tf_project_members WHERE role='manager' AND removed_at IS NULL
            UNION ALL
            SELECT 'agent', g.agent_id, g.membership_id, NULL
            FROM {s}.tf_agent_person_grants g JOIN {s}.tf_agents i ON i.id=g.agent_id
            WHERE g.permission='manage' AND i.deleted_at IS NULL
            UNION ALL
            SELECT 'agent', g.agent_id, NULL, g.team_id
            FROM {s}.tf_agent_grants g JOIN {s}.tf_agents i ON i.id=g.agent_id
            WHERE g.permission='manage' AND i.deleted_at IS NULL
            UNION ALL
            SELECT 'skill', skill_id, membership_id, NULL
            FROM {s}.tf_skill_person_grants WHERE permission='manage'
            UNION ALL
            SELECT 'skill', skill_id, NULL, team_id
            FROM {s}.tf_skill_team_grants WHERE permission='manage'
            UNION ALL
            SELECT 'workflow', g.workflow_id, g.membership_id, g.team_id
            FROM {s}.tf_workflow_grants g JOIN {s}.tf_workflows i ON i.id=g.workflow_id
            WHERE g.permission='manage' AND to_jsonb(i)->>'archived_at' IS NULL
            UNION ALL
            SELECT 'workflow-provider', integration_id, membership_id, team_id
            FROM {s}.tf_workflow_provider_grants WHERE permission='manage'
            UNION ALL
            SELECT 'integration', g.integration_id, g.membership_id, NULL
            FROM {s}.tf_integration_person_grants g JOIN {s}.tf_integrations i ON i.id=g.integration_id
            WHERE g.permission='manage' AND i.deleted_at IS NULL
            UNION ALL
            SELECT 'integration', g.integration_id, NULL, g.team_id
            FROM {s}.tf_integration_grants g JOIN {s}.tf_integrations i ON i.id=g.integration_id
            WHERE g.permission='manage' AND i.deleted_at IS NULL
            UNION ALL
            SELECT 'mcp-integration', g.integration_id, g.membership_id, g.team_id
            FROM {s}.tf_mcp_managers g JOIN {s}.tf_mcp_integrations i ON i.id=g.integration_id
            WHERE i.ownership='shared' AND i.lifecycle<>'deleted'
            UNION ALL
            SELECT 'atlassian-account', g.account_id, g.membership_id, g.team_id
            FROM {s}.tf_atlassian_account_managers g JOIN {s}.tf_atlassian_accounts i ON i.id=g.account_id
            WHERE i.ownership='business'
            UNION ALL
            SELECT 'slack-installation', g.installation_id, g.membership_id, g.team_id
            FROM {s}.tf_slack_installation_managers g JOIN {s}.tf_slack_installations i ON i.id=g.installation_id
            WHERE i.state<>'revoked'
        ), managers AS (
            SELECT kind,item_id,membership_id FROM grants WHERE membership_id IS NOT NULL
            UNION ALL
            SELECT g.kind,g.item_id,mt.membership_id FROM grants g
            JOIN {s}.tf_member_teams mt ON mt.team_id=g.team_id
        )
        SELECT 1 FROM managers r
        JOIN {s}.tf_memberships m ON m.id=r.membership_id AND m.removed_at IS NULL
        GROUP BY r.kind,r.item_id HAVING bool_and(r.membership_id=$1) LIMIT 1"
    );
    Ok(tx.query_typed_opt(&handoff, &params).await?.is_none())
}
