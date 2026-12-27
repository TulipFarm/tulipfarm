import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withAssistantName } from '@tulipfarm/agents/assistant-actor';
import {
  AccessDenied,
  type AuthorizationTransaction,
  currentMember,
  definitionGrantPredicate,
  type HumanActor,
  lockAndResolveHuman,
  WorkspaceMembershipDenied,
} from '@tulipfarm/access';
import { hasMessages, hasPreparedReplies } from '@tulipfarm/workspace-storage/proactivity';
import { creditSummary } from '@tulipfarm/workspace-storage/credits';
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
  if (hasPreparedReplies(tx))
    owners.push(
      `EXISTS (SELECT 1 FROM ${qualified(tx.schema, 'tf_google_prepared_replies')} p WHERE p.id::text=u.flow_id AND p.membership_id=$1 AND p.user_id=$2)`,
    );
  if (hasMessages(tx))
    owners.push(
      `EXISTS (SELECT 1 FROM ${qualified(tx.schema, 'tf_message_items')} m WHERE m.id::text=u.flow_id AND m.membership_id=$1 AND m.user_id=$2)`,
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
  const named = agents.map(agent => ({ id: agent.id, name: agent.display_name }));
  const names = new Map(
    (reader ? await withAssistantName(tx, reader, named) : named).map(agent => [agent.id, agent.name]),
  );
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

export function registerCredits(
  app: FastifyInstance,
  dependencies: { runtime: WorkspaceRuntime; auth: ReturnType<typeof registerAuth>['auth'] },
) {
  const error = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] };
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
