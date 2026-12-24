import { z } from 'zod';
import { AccessDenied, SourceAuthorizationUnavailable, uuidSchema, type HumanActor } from '@tulipfarm/access';
import { hasGrant } from '@tulipfarm/workflows/authorization';
import { requireAgentPermission } from './saved-policy.ts';
import { relation, type AgentTransaction } from './store.ts';
import { taskRequestTitle, untitledTask } from './task-contracts.ts';

const workflowTriggersVersion = 48;
const startSchema = z.object({
  workflowId: uuidSchema,
  agentOwned: z.boolean(),
  name: z.string(),
  triggerLabel: z.string().nullable(),
});
type Transaction = AgentTransaction & { commonVersion: number };
type Task = { id: string; agentId: string };

async function startedBy(tx: Transaction, actor: HumanActor, taskId: string) {
  if (tx.commonVersion < workflowTriggersVersion) return undefined;
  const { rows } = await tx.client.query(
    `SELECT r.workflow_id AS "workflowId",w.agent_id IS NOT NULL AS "agentOwned",d.definition->>'name' AS name,
       (SELECT t.value->>'label' FROM jsonb_array_elements(d.definition->'triggers') t WHERE t.value->>'id'=r.trigger_id LIMIT 1) AS "triggerLabel"
     FROM ${relation(tx, 'tf_workflow_steps')} s
     JOIN ${relation(tx, 'tf_workflow_runs')} r ON r.id=s.run_id AND r.membership_id=$2
     JOIN ${relation(tx, 'tf_workflows')} w ON w.id=r.workflow_id
     JOIN ${relation(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision
     WHERE s.output->>'taskId'=$1
       AND d.definition->'steps' @> jsonb_build_array(jsonb_build_object('id',s.step_id,'kind','agent'))
     ORDER BY r.created_at,r.id LIMIT 1`,
    [taskId, actor.membershipId],
  );
  return startSchema.optional().parse(rows[0]);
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
  const start = await startedBy(tx, actor, task.id);
  if (!start && request === undefined) return undefined;
  if (!start) return taskRequestTitle(request ?? '') ?? (await agentName(tx, actor, task.agentId)) ?? untitledTask;
  if (!(await hasGrant(tx, actor.membershipId, start.workflowId, 'read')))
    return (await agentName(tx, actor, task.agentId)) ?? untitledTask;
  if (!start.agentOwned) return start.name;
  return start.triggerLabel ?? (await agentName(tx, actor, task.agentId)) ?? start.name;
}
