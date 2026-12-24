import { z } from 'zod';
import { AccessDenied, SourceAuthorizationUnavailable, uuidSchema, type HumanActor } from '@tulipfarm/access';
import { requireGrant } from '@tulipfarm/workflows/authorization';
import { definitionSchema } from '@tulipfarm/workflows/contracts';
import { createDefinitionAccess } from '@tulipfarm/workflows/definition-access';
import { verifyGmailTriggerAccess } from '@tulipfarm/workflows/gmail-trigger-access';
import { requireAgentPermission } from './saved-policy.ts';
import { relation, type AgentTransaction } from './store.ts';
import { taskRequestTitle, untitledTask } from './task-contracts.ts';

const workflowTriggersVersion = 48;
export const indexedTitlesVersion = 188;
const definitionAccess = createDefinitionAccess(verifyGmailTriggerAccess);
const startSchema = z.object({
  workflowId: uuidSchema,
  revision: uuidSchema,
  definition: definitionSchema,
  agentOwned: z.boolean(),
  triggerId: z.string().nullable(),
});
type Start = z.infer<typeof startSchema>;
type Transaction = AgentTransaction & { commonVersion: number };
type Task = { id: string; agentId: string };

const stepRequestId = String.raw`(overlay(overlay(left(encode(sha256(replace(s.run_id::text || ':' || s.step_id, '\', '\\')::bytea), 'hex'), 32) placing '4' from 13) placing '8' from 17)::uuid)`;

async function provenance(tx: Transaction, actor: HumanActor, taskId: string) {
  if (tx.commonVersion < workflowTriggersVersion) return { recorded: false, start: null };
  const { rows } = await tx.client.query(
    `SELECT true AS recorded,l.start
     FROM ${relation(tx, 'tf_agent_task_commands')} c
     LEFT JOIN LATERAL (
       SELECT jsonb_build_object('workflowId',r.workflow_id,'revision',r.revision,'definition',d.definition,'agentOwned',w.agent_id IS NOT NULL,'triggerId',r.trigger_id) AS start
       FROM ${relation(tx, 'tf_workflow_steps')} s
       JOIN ${relation(tx, 'tf_workflow_runs')} r ON r.id=s.run_id AND r.membership_id=c.membership_id
       JOIN ${relation(tx, 'tf_workflows')} w ON w.id=r.workflow_id
       JOIN ${relation(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision
       WHERE ${stepRequestId}=c.request_id
         AND d.definition->'steps' @> jsonb_build_array(jsonb_build_object('id',s.step_id,'kind','agent'))
       LIMIT 1
     ) l ON true
     WHERE c.membership_id=$2 AND c.receipt->>'id'=$1
     ORDER BY l.start IS NULL LIMIT 1`,
    [taskId, actor.membershipId],
  );
  return (
    z.object({ recorded: z.boolean(), start: startSchema.nullable() }).optional().parse(rows[0]) ?? {
      recorded: false,
      start: null,
    }
  );
}

async function readable(tx: Transaction, actor: HumanActor, { workflowId, revision, definition }: Start) {
  try {
    await requireGrant(tx, actor.membershipId, workflowId, 'read');
    await definitionAccess.requireDefinitionSources(tx, definition, actor.membershipId);
    await definitionAccess.requireDefinitionProvenance(tx, actor, workflowId, revision);
    return true;
  } catch (error) {
    if (error instanceof AccessDenied) return false;
    throw error;
  }
}

async function agentName(tx: Transaction, actor: HumanActor, agentId: string) {
  try {
    await requireAgentPermission(tx, actor, agentId, 'read');
  } catch (error) {
    if (error instanceof AccessDenied && !(error instanceof SourceAuthorizationUnavailable)) return null;
    throw error;
  }
  const { rows } = await tx.client.query(`SELECT display_name AS name FROM ${relation(tx, 'tf_agents')} WHERE id=$1`, [
    agentId,
  ]);
  return z.object({ name: z.string() }).optional().parse(rows[0])?.name ?? null;
}

export async function taskTitle(tx: Transaction, actor: HumanActor, task: Task, request?: string) {
  const { recorded, start } = await provenance(tx, actor, task.id);
  if (!start) {
    if (request === undefined) return undefined;
    return taskRequestTitle(request, recorded) ?? (await agentName(tx, actor, task.agentId)) ?? untitledTask;
  }
  if (!(await readable(tx, actor, start))) return (await agentName(tx, actor, task.agentId)) ?? untitledTask;
  if (!start.agentOwned) return start.definition.name;
  const label = start.definition.triggers.find(trigger => trigger.id === start.triggerId)?.label;
  return label ?? (await agentName(tx, actor, task.agentId)) ?? start.definition.name;
}
