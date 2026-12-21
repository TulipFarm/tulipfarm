import { z } from 'zod';
import {
  AccessDenied,
  protectedSourceClosure,
  requireGitHubTaskExecution,
  requireTaskInvocation,
  sourceDependenciesSchema,
  type HumanActor,
} from '@tulipfarm/access';
import { resolveRunProcedures } from './workspace-skills.ts';
import { codingRunCallSchema } from './coding-run-contracts.ts';
import { requireTaskDefinitionSources } from './draft-sources.ts';
import { verifiedMerge, type MergeProvider } from './repository-merge.ts';
import { requireAgentPermission, withHuman } from './saved-policy.ts';
import { currentActivation, relation, type AgentStorage, type AgentTransaction } from './store.ts';

const providerId = z.string().regex(/^[1-9][0-9]{0,19}$/);
const scope = z.strictObject({
  agentId: z.uuid(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  repositoryId: providerId,
  identityId: providerId,
});
const action = z.enum(['repair', 'review', 'resolve', 'approve', 'merge']);
const taskBinding = z.strictObject({
  taskId: z.uuid(),
  generation: z.int32().nonnegative(),
  runId: z.uuid(),
  callId: z.uuid(),
  repositoryId: z.int().positive(),
  identityId: providerId,
});
const taskAction = taskBinding.extend({ action });
const taskMerge = taskBinding.extend({
  pullRequestId: z.int().positive(),
  number: z.int().positive(),
  headSha: z.string().regex(/^[a-f0-9]{40}$/),
});
export const repositoryGrantScope = scope;
export const repositoryGrantSelection = z.strictObject({ actions: z.array(action).max(action.options.length) });
type Scope = z.infer<typeof scope>;
type Action = z.infer<typeof action>;

async function current(tx: AgentTransaction, actor: HumanActor, target: Scope) {
  await requireAgentPermission(tx, actor, target.agentId, 'manage');
  const active = await tx.client.query(
    `SELECT 1 FROM ${relation(tx, 'tf_agents')} a
     JOIN ${relation(tx, 'tf_agent_saved_revisions')} s ON s.agent_id=a.id AND s.soul_revision=a.saved_revision
     JOIN ${relation(tx, 'tf_agent_activations')} x ON x.agent_id=a.id AND x.definition_revision=s.definition_revision
     WHERE a.id=$1 AND s.definition_revision=$2 AND a.enabled AND a.archived_at IS NULL AND a.deleted_at IS NULL
       AND x.revoked_at IS NULL AND ${currentActivation(tx, 'x')}`,
    [target.agentId, target.revision],
  );
  return Boolean(active.rowCount);
}

export function repositoryGrants(runtime: AgentStorage) {
  async function allowedForTask(workspaceId: string, user: HumanActor, input: z.infer<typeof taskAction>) {
    const parsed = taskAction.safeParse(input);
    if (!parsed.success) return false;
    const target = parsed.data;
    try {
      return await withHuman(runtime, workspaceId, user, 'read', async (tx, actor) => {
        if (tx.commonVersion < 169) return false;
        const result = await tx.client.query(
          `SELECT t.agent_id FROM ${relation(tx, 'tf_agent_tasks')} t
           JOIN ${relation(tx, 'tf_agent_task_runs')} b ON b.task_id=t.id AND b.generation=t.generation
           JOIN ${relation(tx, 'tf_agent_runs')} r ON r.id=b.run_id AND r.task_id=t.id AND r.task_generation=t.generation
             AND r.agent_id=t.agent_id AND r.activation_id=t.activation_id AND r.definition_revision=t.definition_revision
             AND r.membership_id=t.owner_membership_id AND r.user_id=t.owner_user_id
           JOIN ${relation(tx, 'tf_agent_tool_calls')} c ON c.run_id=r.id
           JOIN ${relation(tx, 'tf_agents')} a ON a.id=t.agent_id
           JOIN ${relation(tx, 'tf_agent_saved_revisions')} s ON s.agent_id=a.id AND s.soul_revision=a.saved_revision
             AND s.definition_revision=t.definition_revision
           JOIN ${relation(tx, 'tf_agent_definitions')} d ON d.agent_id=a.id AND d.revision=s.definition_revision
           JOIN ${relation(tx, 'tf_agent_activations')} x ON x.id=t.activation_id AND x.agent_id=a.id AND x.definition_revision=d.revision
           JOIN ${relation(tx, 'tf_agent_repository_grants')} g ON g.agent_id=a.id AND g.revision=d.revision AND g.membership_id=t.owner_membership_id
           WHERE t.id=$1 AND t.generation=$2 AND r.id=$3 AND c.id=$4 AND t.owner_membership_id=$5 AND t.owner_user_id=$6
             AND g.repository_id=$7 AND g.identity_id=$8 AND g.action=$9
             AND t.status IN ('pending','waiting-approval') AND r.status='waiting' AND c.status='waiting' AND c.call->>'tool'='coding.run'
             AND a.enabled AND a.archived_at IS NULL AND a.deleted_at IS NULL
             AND x.revoked_at IS NULL AND ${currentActivation(tx, 'x')}
             AND d.definition->'tools' @> '["coding.run"]'::jsonb
             AND (t.delegation_tools IS NULL OR t.delegation_tools ? 'coding.run')`,
          [
            target.taskId,
            target.generation,
            target.runId,
            target.callId,
            actor.membershipId,
            actor.userId,
            String(target.repositoryId),
            target.identityId,
            target.action,
          ],
        );
        const row = result.rows[0];
        if (!row) return false;
        await requireAgentPermission(tx, actor, row.agent_id, 'manage');
        await requireTaskInvocation(tx, actor, row.agent_id);
        await requireTaskDefinitionSources(tx, actor, target.taskId, target.runId);
        return true;
      });
    } catch (error) {
      if (error instanceof AccessDenied) return false;
      throw error;
    }
  }

  return {
    allowedForTask,
    async reviewContext(
      workspaceId: string,
      user: HumanActor,
      binding: Pick<z.infer<typeof taskBinding>, 'taskId' | 'generation' | 'runId' | 'callId'>,
    ) {
      const { taskId, generation, runId, callId } = binding;
      return withHuman(runtime, workspaceId, user, 'read', async (tx, actor) => {
        if (tx.commonVersion < 169) return null;
        const result = await tx.client.query(
          `SELECT e.payload,c.call FROM ${relation(tx, 'tf_agent_tasks')} t
           JOIN ${relation(tx, 'tf_agent_task_runs')} b ON b.task_id=t.id AND b.generation=t.generation
           JOIN ${relation(tx, 'tf_agent_tool_calls')} c ON c.run_id=b.run_id
           JOIN ${relation(tx, 'tf_workflow_steps')} s ON s.output->>'taskId'=t.id::text AND s.status='waiting'
           JOIN ${relation(tx, 'tf_workflow_runs')} r ON r.id=s.run_id AND r.membership_id=t.owner_membership_id
           JOIN ${relation(tx, 'tf_workflows')} w ON w.id=r.workflow_id AND w.enabled AND w.active_revision=r.revision AND w.sponsorship_id=r.sponsorship_id
           JOIN ${relation(tx, 'tf_workflow_triggers')} tr ON tr.workflow_id=w.id AND tr.trigger_id=r.trigger_id AND tr.enabled AND tr.kind='github'
           JOIN ${relation(tx, 'tf_provider_events')} e ON e.workflow_id=w.id AND e.revision=r.revision AND e.admitted
             AND r.request_key='github:'||e.revision::text||':'||e.trigger_id||':'||e.event_key AND r.input=e.payload
           WHERE t.id=$1 AND t.generation=$2 AND b.run_id=$3 AND c.id=$4 AND t.owner_membership_id=$5
             AND c.status='waiting' AND c.call->>'tool'='coding.run' AND r.status IN ('running','waiting')
             AND w.sponsor_membership_id=t.owner_membership_id AND w.sponsorship_revision=w.active_revision
             AND (t.delegation_tools IS NULL OR t.delegation_tools ? 'github.personal.propose')
             AND e.github_repository_id=e.payload->'pullRequest'->>'repositoryId'
             AND lower(c.call->>'repository')=lower(e.payload->>'repository')
             AND EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_repository_grants')} g WHERE g.agent_id=t.agent_id
               AND g.membership_id=t.owner_membership_id AND g.revision=t.definition_revision AND g.action='review'
               AND g.repository_id=e.github_repository_id)`,
          [taskId, generation, runId, callId, actor.membershipId],
        );
        if (result.rows.length !== 1) return null;
        const row = result.rows[0]!;
        const call = codingRunCallSchema.parse(row.call);
        if (call.pullRequest || call.githubSecret) return null;
        const event = z
          .object({
            event: z.enum(['pull_request', 'pull_request_review_comment']),
            repository: z.string(),
            action: z.string(),
            pullRequest: z.object({
              repositoryId: z.int().positive(),
              pullRequestId: z.int().positive(),
              number: z.int().positive(),
              headSha: z.string().regex(/^[a-f0-9]{40}$/),
            }),
            comment: z.object({ id: z.int().positive(), replyToId: z.int().positive(), body: z.string() }).optional(),
          })
          .safeParse(row.payload);
        if (
          !event.success ||
          (event.data.event === 'pull_request'
            ? !['opened', 'reopened', 'synchronize', 'ready_for_review', 'review_requested'].includes(event.data.action)
            : event.data.action !== 'created' || !event.data.comment)
        )
          return null;
        if ((await requireGitHubTaskExecution(tx, actor, taskId, generation, 'github.personal.propose')) !== runId)
          throw new AccessDenied();
        const procedures = await resolveRunProcedures(tx, runId);
        const sources = sourceDependenciesSchema
          .parse(await protectedSourceClosure(tx, [{ kind: 'private-task', taskId }]))
          .filter(source => source.kind !== 'private-task');
        return { event: event.data, call, procedures: procedures.map(item => item.instructions), sources };
      });
    },
    async mergeForTask(
      workspaceId: string,
      actor: HumanActor,
      input: z.infer<typeof taskMerge>,
      provider: MergeProvider,
    ) {
      const { pullRequestId, number, headSha, ...binding } = taskMerge.parse(input);
      return verifiedMerge(
        { repositoryId: binding.repositoryId, pullRequestId, number, headSha },
        () => allowedForTask(workspaceId, actor, { ...binding, action: 'merge' }),
        provider,
      );
    },
    async read(workspaceId: string, user: string | HumanActor, input: Scope) {
      const target = scope.parse(input);
      return withHuman(runtime, workspaceId, user, 'read', async (tx, actor) => {
        if (tx.commonVersion < 169 || !(await current(tx, actor, target))) return { actions: [] };
        const result = await tx.client.query(
          `SELECT action FROM ${relation(tx, 'tf_agent_repository_grants')} WHERE membership_id=$1 AND agent_id=$2 AND repository_id=$3 AND identity_id=$4 AND revision=$5 ORDER BY action`,
          [actor.membershipId, target.agentId, target.repositoryId, target.identityId, target.revision],
        );
        return repositoryGrantSelection.parse({ actions: result.rows.map(row => row.action) });
      });
    },
    async replace(workspaceId: string, user: string | HumanActor, input: Scope, actions: readonly Action[]) {
      const target = scope.parse(input);
      const selected = z
        .array(action)
        .max(action.options.length)
        .refine(items => new Set(items).size === items.length)
        .parse(actions);
      return withHuman(runtime, workspaceId, user, 'write', async (tx, actor) => {
        if (tx.commonVersion < 169 || (selected.length && !(await current(tx, actor, target))))
          throw new AccessDenied();
        const table = relation(tx, 'tf_agent_repository_grants');
        const key = [actor.membershipId, target.agentId, target.repositoryId, target.identityId];
        await tx.client.query(
          `DELETE FROM ${table} WHERE membership_id=$1 AND agent_id=$2 AND repository_id=$3 AND identity_id=$4`,
          key,
        );
        if (selected.length)
          await tx.client.query(
            `INSERT INTO ${table} (membership_id,agent_id,repository_id,identity_id,revision,action) SELECT $1,$2,$3,$4,$5,unnest($6::text[])`,
            [...key, target.revision, selected],
          );
      });
    },
    async allowed(workspaceId: string, user: string | HumanActor, input: Scope, requested: Action) {
      const target = scope.parse(input);
      return withHuman(runtime, workspaceId, user, 'read', async (tx, actor) => {
        if (tx.commonVersion < 169 || !(await current(tx, actor, target))) return false;
        const result = await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_agent_repository_grants')} WHERE membership_id=$1 AND agent_id=$2 AND repository_id=$3 AND identity_id=$4 AND revision=$5 AND action=$6`,
          [
            actor.membershipId,
            target.agentId,
            target.repositoryId,
            target.identityId,
            target.revision,
            action.parse(requested),
          ],
        );
        return Boolean(result.rowCount);
      });
    },
  };
}
