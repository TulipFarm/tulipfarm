import { z } from 'zod';
import type { HumanActor } from '@tulipfarm/access';
import { uuidSchema } from '@tulipfarm/access/contracts';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import { canWriteTask, resolveTaskResponders } from '@tulipfarm/tables/task-privacy';
import { agentDefinitionSchema, type AgentEscalationPolicy } from './contracts.ts';
import { relation, type AgentTransaction } from './store.ts';

export async function resolveEscalationRecipients(
  tx: AgentTransaction,
  sponsorMembershipId: string,
  escalationPolicy?: AgentEscalationPolicy,
): Promise<string[]> {
  const recipients: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      recipients.push(id);
    }
  };

  if (escalationPolicy?.targetMembershipIds?.length) {
    const active = z.array(z.object({ id: uuidSchema })).parse(
      (
        await tx.client.query(
          `SELECT id FROM ${relation(tx, 'tf_memberships')}
           WHERE id = ANY($1::uuid[]) AND removed_at IS NULL`,
          [escalationPolicy.targetMembershipIds],
        )
      ).rows,
    );
    const activeSet = new Set(active.map(row => row.id));
    for (const id of escalationPolicy.targetMembershipIds) {
      if (activeSet.has(id)) add(id);
    }
  }

  if (escalationPolicy?.targetTeamId) {
    const teamMembers = z.array(z.object({ id: uuidSchema })).parse(
      (
        await tx.client.query(
          `SELECT m.id
           FROM ${relation(tx, 'tf_member_teams')} mt
           JOIN ${relation(tx, 'tf_memberships')} m ON m.id = mt.membership_id
           WHERE mt.team_id = $1 AND m.removed_at IS NULL
           ORDER BY m.id ASC`,
          [escalationPolicy.targetTeamId],
        )
      ).rows,
    );
    for (const member of teamMembers) add(member.id);
  }

  return recipients.length > 0 ? recipients : [sponsorMembershipId];
}

export async function loadAgentEscalationPolicy(
  tx: AgentTransaction,
  agentId: string,
  revision?: string,
): Promise<AgentEscalationPolicy | undefined> {
  if (!(await relationInstalled(tx.client, relation(tx, 'tf_agent_definitions')))) return undefined;
  let definitionRow: { definition?: unknown } | undefined;
  if (revision) {
    definitionRow = (
      await tx.client.query(
        `SELECT definition FROM ${relation(tx, 'tf_agent_definitions')}
         WHERE agent_id = $1 AND revision = $2`,
        [agentId, revision],
      )
    ).rows[0] as { definition?: unknown } | undefined;
  } else {
    definitionRow = (
      await tx.client.query(
        `SELECT d.definition
         FROM ${relation(tx, 'tf_agent_activations')} a
         JOIN ${relation(tx, 'tf_agent_definitions')} d
           ON d.agent_id = a.agent_id AND d.revision = a.definition_revision
         WHERE a.agent_id = $1 AND a.revoked_at IS NULL AND a.superseded_at IS NULL
         ORDER BY a.activated_at DESC
         LIMIT 1`,
        [agentId],
      )
    ).rows[0] as { definition?: unknown } | undefined;
    if (!definitionRow) {
      definitionRow = (
        await tx.client.query(
          `SELECT definition FROM ${relation(tx, 'tf_agent_definitions')}
           WHERE agent_id = $1
           ORDER BY created_at DESC
           LIMIT 1`,
          [agentId],
        )
      ).rows[0] as { definition?: unknown } | undefined;
    }
  }
  const parsed = agentDefinitionSchema.safeParse(definitionRow?.definition);
  return parsed.success ? parsed.data.escalationPolicy : undefined;
}

export function hasExplicitEscalationTargets(policy?: AgentEscalationPolicy): boolean {
  return Boolean(policy?.targetMembershipIds?.length || policy?.targetTeamId);
}

export async function resolveTaskWaitingRecipients(
  tx: AgentTransaction,
  input: {
    tableId: string;
    rowId: string;
    sponsorMembershipId: string;
    agentId?: string;
    definitionRevision?: string;
  },
): Promise<{ recipients: string[]; hasWatchers: boolean }> {
  const { watchers, responders, hasMutedWatchers } = await resolveTaskResponders(tx, input.tableId, input.rowId);
  if (watchers.length > 0) {
    return { recipients: responders, hasWatchers: true };
  }
  if (hasMutedWatchers) {
    return { recipients: [], hasWatchers: true };
  }
  const policy = input.agentId
    ? await loadAgentEscalationPolicy(tx, input.agentId, input.definitionRevision)
    : undefined;
  const candidates = await resolveEscalationRecipients(tx, input.sponsorMembershipId, policy);
  const recipients: string[] = [];
  for (const candidate of candidates) {
    if (await canWriteTask(tx, candidate, input.tableId, input.rowId)) recipients.push(candidate);
  }
  return { recipients, hasWatchers: false };
}

export async function isAuthorizedEscalationResponder(
  tx: AgentTransaction,
  actor: HumanActor,
  input: {
    sponsorMembershipId: string;
    agentId: string;
    definitionRevision?: string;
    tableId?: string;
    rowId?: string;
    sourceId?: string;
    preResolved?: { recipients: string[]; hasWatchers: boolean };
  },
): Promise<{ authorized: boolean; hasExplicitTargets: boolean }> {
  if (input.tableId && input.rowId) {
    if (!(await canWriteTask(tx, actor.membershipId, input.tableId, input.rowId))) {
      return { authorized: false, hasExplicitTargets: true };
    }
    const resolved =
      input.preResolved ??
      (await resolveTaskWaitingRecipients(tx, {
        tableId: input.tableId,
        rowId: input.rowId,
        sponsorMembershipId: input.sponsorMembershipId,
        agentId: input.agentId,
        ...(input.definitionRevision ? { definitionRevision: input.definitionRevision } : {}),
      }));
    if (resolved.recipients.includes(actor.membershipId)) {
      return { authorized: true, hasExplicitTargets: true };
    }
    if (resolved.hasWatchers) {
      return { authorized: false, hasExplicitTargets: true };
    }
    if (await relationInstalled(tx.client, relation(tx, 'tf_inbox_items'))) {
      const openInbox = (
        await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_inbox_items')}
           WHERE membership_id = $1
             AND kind = 'waiting'
             AND resolved_at IS NULL
             AND (
               (table_id = $2 AND row_id = $3)
               OR ($4::uuid IS NOT NULL AND source_id = $4)
             )
           LIMIT 1`,
          [actor.membershipId, input.tableId, input.rowId, input.sourceId ?? null],
        )
      ).rowCount;
      if (openInbox) return { authorized: true, hasExplicitTargets: true };
    }
    return { authorized: false, hasExplicitTargets: true };
  }
  const policy = await loadAgentEscalationPolicy(tx, input.agentId, input.definitionRevision);
  const explicit = hasExplicitEscalationTargets(policy);
  if (actor.membershipId === input.sponsorMembershipId) {
    return { authorized: true, hasExplicitTargets: explicit };
  }
  if (await relationInstalled(tx.client, relation(tx, 'tf_inbox_items'))) {
    const openInbox = (
      await tx.client.query(
        `SELECT 1 FROM ${relation(tx, 'tf_inbox_items')}
         WHERE membership_id = $1
           AND kind = 'waiting'
           AND resolved_at IS NULL
           AND ($2::uuid IS NOT NULL AND source_id = $2)
         LIMIT 1`,
        [actor.membershipId, input.sourceId ?? null],
      )
    ).rowCount;
    if (openInbox) return { authorized: true, hasExplicitTargets: explicit };
  }
  if (explicit && policy) {
    const recipients = await resolveEscalationRecipients(tx, input.sponsorMembershipId, policy);
    if (recipients.includes(actor.membershipId)) {
      return { authorized: true, hasExplicitTargets: true };
    }
  }
  return { authorized: false, hasExplicitTargets: explicit };
}
