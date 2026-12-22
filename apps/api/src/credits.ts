import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AccessDenied,
  type AuthorizationTransaction,
  currentMember,
  definitionGrantPredicate,
  type HumanActor,
  lockAndResolveHuman,
  WorkspaceMembershipDenied,
} from '@tulipfarm/access';
import {
  creditSummary,
  governanceSummary,
  saveCreditPolicy,
  lockCredits,
  creditPolicy,
} from '@tulipfarm/workspace-storage/credits';
import { readableWorkflow } from '@tulipfarm/workflows';
import { creditSummarySchema, type CreditSummary } from '@tulipfarm/workspace-storage/credits-contracts';
import { qualified, StorageUnavailableError, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import type { registerAuth } from './auth.ts';
import { requestSession } from './request-session.ts';

async function ownFlowIds(tx: AuthorizationTransaction, actor: HumanActor) {
  const owners = [
    `EXISTS (SELECT 1 FROM ${qualified(tx.schema, 'tf_conversations')} c WHERE c.id::text=u.flow_id AND c.owner_membership_id=$1 AND c.owner_user_id=$2)`,
    `EXISTS (SELECT 1 FROM ${qualified(tx.schema, 'tf_agent_runs')} r WHERE r.id::text=u.flow_id AND r.kind='delegated' AND r.membership_id=$1 AND r.user_id=$2)`,
  ];
  owners.push(
    `EXISTS (SELECT 1 FROM ${qualified(tx.schema, 'tf_agent_tasks')} t WHERE t.flow_id::text=u.flow_id AND t.owner_membership_id=$1 AND t.owner_user_id=$2)`,
  );
  owners.push(
    `EXISTS (SELECT 1 FROM ${qualified(tx.schema, 'tf_agent_runs')} r WHERE r.id::text=u.flow_id AND r.kind='scheduled' AND r.sponsor_membership_id=$1)`,
  );
  owners.push(
    `EXISTS (SELECT 1 FROM ${qualified(tx.schema, 'tf_google_heartbeat_items')} h WHERE h.id::text=u.flow_id AND h.membership_id=$1 AND h.user_id=$2)`,
  );
  owners.push(
    `EXISTS (SELECT 1 FROM ${qualified(tx.schema, 'tf_table_query_translations')} q WHERE q.billing_flow_id=u.flow_id AND q.membership_id=$1 AND q.user_id=$2)`,
  );
  const rows = z
    .array(z.object({ flow_id: z.string() }))
    .parse(
      (
        await tx.client.query(
          `SELECT DISTINCT u.flow_id FROM ${qualified(tx.schema, 'tf_credit_usage')} u WHERE ${owners.join(' OR ')}`,
          [actor.membershipId, actor.userId],
        )
      ).rows,
    );
  return rows.map(row => row.flow_id);
}

async function namedUsage(
  tx: AuthorizationTransaction,
  summary: CreditSummary,
  reader?: HumanActor,
): Promise<CreditSummary> {
  const used = [
    ...new Set([...summary.breakdown, ...summary.series].flatMap(row => (row.agentId ? [row.agentId] : []))),
  ];
  const predicate = reader ? `AND ${definitionGrantPredicate(tx, 'agent', 'a.id', '$2', "'read'")}` : '';
  const agents = z
    .array(z.object({ id: z.string(), display_name: z.string().nullable() }))
    .parse(
      (
        await tx.client.query(
          `SELECT a.id::text AS id,a.display_name FROM ${qualified(tx.schema, 'tf_agents')} a WHERE a.id::text = ANY($1::text[]) ${predicate}`,
          reader ? [used, reader.membershipId] : [used],
        )
      ).rows,
    );
  const names = new Map(agents.map(agent => [agent.id, agent.display_name]));
  const name = <Row extends { agentId: string | null }>(row: Row) =>
    row.agentId && names.has(row.agentId)
      ? { ...row, agentName: names.get(row.agentId) ?? null }
      : { ...row, agentId: null, agentName: null };
  const breakdown = new Map<string, CreditSummary['breakdown'][number]>();
  for (const row of summary.breakdown.map(name)) {
    const key = JSON.stringify([row.modelId, row.agentId, row.activity]);
    const previous = breakdown.get(key);
    breakdown.set(
      key,
      previous ? { ...previous, credits: previous.credits + row.credits, calls: previous.calls + row.calls } : row,
    );
  }
  const series = new Map<string, CreditSummary['series'][number]>();
  for (const row of summary.series.map(name)) {
    const key = JSON.stringify([row.date, row.modelId, row.agentId, row.activity]);
    const previous = series.get(key);
    series.set(
      key,
      previous ? { ...previous, credits: previous.credits + row.credits, calls: previous.calls + row.calls } : row,
    );
  }
  return { ...summary, breakdown: [...breakdown.values()], series: [...series.values()] };
}

async function creditDirectory(tx: AuthorizationTransaction, actor: HumanActor) {
  const table = (name: string) => qualified(tx.schema, name);
  const { rows } = await tx.client.query(
    `SELECT 'agent' kind,a.id,coalesce(a.display_name,'Unnamed agent') name FROM ${table('tf_agents')} a
      WHERE a.enabled AND ${definitionGrantPredicate(tx, 'agent', 'a.id', '$1', "'read'")}
    UNION ALL SELECT 'team',id,name FROM ${table('tf_teams')}
    UNION ALL SELECT 'project',p.id,p.name FROM ${table('tf_projects')} p JOIN ${table('tf_project_members')} pm ON pm.project_id=p.id
      WHERE p.archived_at IS NULL AND pm.membership_id=$1 AND pm.removed_at IS NULL
    UNION ALL SELECT 'workflow',w.id,r.definition->>'name' FROM ${table('tf_workflows')} w JOIN ${table('tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.active_revision
      WHERE w.enabled AND w.archived_at IS NULL AND ${readableWorkflow(tx, 'w', '$1')} ORDER BY name,id`,
    [actor.membershipId],
  );
  return z.array(z.object({ kind: z.string(), id: z.uuid(), name: z.string() })).parse(rows);
}

export function registerCredits(
  app: FastifyInstance,
  dependencies: { runtime: WorkspaceRuntime; auth: ReturnType<typeof registerAuth>['auth'] },
) {
  const error = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] };
  const amounts = { held: z.string(), settled: z.string() };
  const governance = z.toJSONSchema(
    z.object({
      policy: creditPolicy,
      version: z.string().optional(),
      directory: z.array(z.object({ kind: z.string(), id: z.uuid(), name: z.string() })),
      usage: z.array(
        z.looseObject({ id: z.string(), lineage: z.array(z.uuid()), scopes: z.array(z.string()), ...amounts }),
      ),
      balances: z.array(z.object({ scope: z.string(), ...amounts })),
      changes: z.array(
        z.object({ version: z.string(), operator: z.uuid(), created_at: z.string(), enabled: z.boolean() }),
      ),
      queue: z.array(z.looseObject({ run_id: z.uuid(), scope: z.string(), queued_at: z.string() })),
      refusals: z.array(
        z.looseObject({ sequence: z.string(), reason: z.string(), queued: z.boolean(), decided_at: z.string() }),
      ),
    }),
  );
  for (const method of ['GET', 'PUT'] as const)
    app.route({
      method,
      url: '/workspaces/:workspaceId/credits/governance',
      schema: {
        operationId: method === 'GET' ? 'getWorkspaceCreditGovernanceV1' : 'updateWorkspaceCreditGovernanceV1',
        summary: method === 'GET' ? 'Read workspace credit limits and usage' : 'Update workspace credit limits',
        tags: ['Workspace settings'],
        params: {
          type: 'object',
          properties: { workspaceId: { type: 'string', format: 'uuid' } },
          required: ['workspaceId'],
        },
        response: { 200: governance, 400: error, 401: error, 404: error, 503: error },
      },
      async handler(request, reply) {
        reply.header('Cache-Control', 'no-store');
        const session = await requestSession(request, dependencies.auth);
        if (!session) return reply.code(401).send({ error: 'sign-in-required' });
        const params = z.object({ workspaceId: z.uuid() }).safeParse(request.params);
        if (!params.success) return reply.code(400).send({ error: 'invalid-workspace' });
        try {
          const result = await dependencies.runtime.transaction(
            params.data.workspaceId,
            commonCompatibility,
            async tx => {
              const actor = await lockAndResolveHuman(tx, session.user.id);
              if ((await currentMember(tx, actor)).role !== 'admin') return 404;
              if (tx.commonVersion < 178) return 503;
              const directory = await creditDirectory(tx, actor);
              if (method === 'PUT') {
                await lockCredits(tx);
                const parsed = creditPolicy.safeParse(request.body);
                if (!parsed.success) return 400;
                const previous = (await governanceSummary(tx)).policy;
                const visible = new Set(directory.map(d => `${d.kind}:${d.id}`));
                const accessible = (b: {
                  agentId: string;
                  workflowId?: string | undefined;
                  projectId?: string | undefined;
                }) =>
                  visible.has(`agent:${b.agentId}`) &&
                  visible.has(b.projectId ? `project:${b.projectId}` : `workflow:${b.workflowId}`);
                const old = previous.enabled ? previous.bindings : [];
                const next = parsed.data.enabled ? parsed.data.bindings : [];
                const unchanged = (b: (typeof old)[number], list: typeof old) =>
                  list.some(
                    a =>
                      a.agentId === b.agentId &&
                      a.sponsorId === b.sponsorId &&
                      a.teamId === b.teamId &&
                      a.projectId === b.projectId &&
                      a.workflowId === b.workflowId,
                  );
                if (
                  next.some(b => !accessible(b) && !unchanged(b, old)) ||
                  old.some(b => !accessible(b) && !unchanged(b, next))
                )
                  return 400;
                if (!(await saveCreditPolicy(tx, actor.membershipId, parsed.data))) return 400;
              }
              return { ...(await governanceSummary(tx)), directory };
            },
          );
          if (typeof result === 'number')
            return reply.code(result).send({
              error: result === 404 ? 'not-found' : result === 400 ? 'invalid-credit-policy' : 'credits-unavailable',
            });
          return result;
        } catch (cause) {
          if (cause instanceof WorkspaceMembershipDenied || cause instanceof AccessDenied)
            return reply.code(404).send({ error: 'not-found' });
          if (cause instanceof StorageUnavailableError) return reply.code(503).send({ error: 'credits-unavailable' });
          throw cause;
        }
      },
    });
  app.get(
    '/workspaces/:workspaceId/credits',
    {
      schema: {
        operationId: 'getWorkspaceCreditsV1',
        summary: 'Read the workspace credit balance and 30 days of usage visible to the caller',
        tags: ['Workspace settings'],
        params: {
          type: 'object',
          properties: { workspaceId: { type: 'string', format: 'uuid' } },
          required: ['workspaceId'],
        },
        response: {
          200: z.toJSONSchema(creditSummarySchema),
          400: error,
          401: error,
          404: error,
          500: error,
          503: error,
        },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const session = await requestSession(request, dependencies.auth);
      if (!session) return reply.code(401).send({ error: 'sign-in-required' });
      const { workspaceId } = z.object({ workspaceId: z.uuid() }).parse(request.params);
      try {
        return await dependencies.runtime.transaction(workspaceId, commonCompatibility, async tx => {
          const actor = await lockAndResolveHuman(tx, session.user.id);
          if ((await currentMember(tx, actor)).role === 'admin')
            return namedUsage(tx, await creditSummary(tx, { kind: 'workspace' }));
          return namedUsage(
            tx,
            await creditSummary(tx, { kind: 'personal', flowIds: await ownFlowIds(tx, actor) }),
            actor,
          );
        });
      } catch (cause) {
        if (cause instanceof WorkspaceMembershipDenied && cause.userId === session.user.id)
          return reply.code(404).send({ error: 'not-found' });
        if (cause instanceof AccessDenied) return reply.code(404).send({ error: 'workspace-not-found' });
        if (cause instanceof StorageUnavailableError) return reply.code(503).send({ error: 'credits-unavailable' });
        return reply.code(500).send({ error: 'credits-read-failed' });
      }
    },
  );
}
