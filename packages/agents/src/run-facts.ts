import { timeZoneSchema } from '@tulipfarm/conversations/contracts';
import { errorAttributes, log } from '@tulipfarm/observability';
import { activeMembers, unnamedMember } from './members.ts';
import type { RunFacts } from './run-facts-contracts.ts';
import { relation, type AgentTransaction } from './store.ts';

export function logMissingFacts(operation: 'agent.person_facts' | 'agent.workspace_details') {
  return (error: unknown): undefined => {
    log('error', 'dependency', 'call_failed', { operation, ...errorAttributes(error) });
  };
}

export async function readPersonFacts(
  tx: AgentTransaction,
  membershipId: string,
): Promise<Pick<RunFacts, 'person' | 'timeZone'>> {
  const [member] = await activeMembers(tx, [membershipId]);
  if (!member) return {};
  const { rows } = await tx.client.query<{ role: string; chosen: string | null; workspace: string | null }>(
    `SELECT m.role,
       (SELECT outcome->>'timeZone' FROM ${relation(tx, 'tf_conversation_commands')}
        WHERE membership_id=m.id AND operation='send' AND outcome->>'timeZone' IS NOT NULL
        ORDER BY created_at DESC LIMIT 1) AS chosen,
       (SELECT time_zone FROM ${relation(tx, 'tf_workspace_assignment_limits')} WHERE time_zone<>'UTC' LIMIT 1) AS workspace
     FROM ${relation(tx, 'tf_memberships')} m WHERE m.id=$1`,
    [membershipId],
  );
  const row = rows[0];
  if (!row) return {};
  const named = member.name !== unnamedMember && member.name !== member.email;
  const timeZone = timeZoneSchema.safeParse(row.chosen ?? row.workspace);
  return {
    person: { ...(named ? { name: member.name.slice(0, 200) } : {}), role: row.role },
    ...(timeZone.success ? { timeZone: timeZone.data } : {}),
  };
}
