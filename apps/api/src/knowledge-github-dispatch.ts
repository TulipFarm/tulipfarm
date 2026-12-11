import type { FastifyInstance } from 'fastify';
import type { GitHubKnowledge } from '@tulipfarm/knowledge';
import { mergeGitHubKnowledgeChanges, type GitHubKnowledgeEvents } from '@tulipfarm/github/knowledge-events';
import {
  githubKnowledgeWorkSchema,
  type GitHubKnowledgeChanges,
  type GitHubKnowledgeWork,
} from '@tulipfarm/knowledge/github-contracts';
import { workspaceSchemaPending } from '@tulipfarm/workspace-storage/runtime';
import { createKnowledgeSyncMetrics, recordDispatchSkip } from '@tulipfarm/observability';
import { backgroundSweep, readyWorkspaces, sweepIntervals } from './background-sweep.ts';
import { startKnowledgeSyncWorkflow, type KnowledgeDispatchDependencies } from './knowledge-provider-dispatch.ts';
import type { createTemporalClient } from './temporal.ts';

export function startGitHubKnowledgeWorkflow(
  temporal: ReturnType<typeof createTemporalClient>,
  value: GitHubKnowledgeWork,
) {
  return startKnowledgeSyncWorkflow(
    temporal,
    githubKnowledgeWorkSchema,
    {
      workflowType: 'githubKnowledgeSync',
      workflowId: work => `knowledge-github-${work.workspaceId}-${work.sourceId}-${work.generation}`,
    },
    value,
  );
}

export function registerGitHubKnowledgeDispatch(
  app: FastifyInstance,
  dependencies: KnowledgeDispatchDependencies<Pick<GitHubKnowledge, 'due' | 'health'>> & {
    events?: Pick<GitHubKnowledgeEvents, 'pending' | 'settle'> | null;
  },
) {
  let after: string | null = null;
  let deliveries: string[] = [];
  let changes: GitHubKnowledgeChanges | undefined;
  const monitoring = createKnowledgeSyncMetrics();
  const empty = () => ({
    failedItems: 0,
    failedSources: 0,
    stalledSources: 0,
    reconnectSources: 0,
    permissionRepositories: 0,
    lostRepositories: 0,
  });
  let snapshot = empty();
  let scanFailed = false;
  app.addHook('onClose', async () => monitoring.close());
  backgroundSweep(
    app,
    async stopped => {
      if (after === null && dependencies.events) {
        const pending = await dependencies.events.pending();
        deliveries = pending.map(delivery => delivery.deliveryId);
        changes = pending.length ? mergeGitHubKnowledgeChanges(pending) : undefined;
      }
      const rows = await readyWorkspaces(dependencies.pool, after, 100);
      for (const row of rows) {
        if (stopped()) return;
        try {
          const health = await dependencies.service.health(row.workspace_id);
          for (const key of Object.keys(snapshot) as (keyof typeof snapshot)[]) snapshot[key] += health[key];
          for (const work of await dependencies.service.due(row.workspace_id, changes)) {
            if (stopped()) return;
            await startGitHubKnowledgeWorkflow(dependencies.temporal, work);
          }
        } catch (error) {
          scanFailed = true;
          if (workspaceSchemaPending(error)) recordDispatchSkip('github', error.code);
          else app.log.error({ workspaceId: row.workspace_id }, 'GitHub Knowledge dispatch will retry');
        }
        after = row.workspace_id;
      }
      if (rows.length < 100) {
        if (deliveries.length) await dependencies.events?.settle(deliveries);
        deliveries = [];
        changes = undefined;
        if (!scanFailed) monitoring.publish(snapshot);
        after = null;
        snapshot = empty();
        scanFailed = false;
      }
    },
    'GitHub Knowledge discovery will retry',
    'knowledge-github-dispatch',
    { intervalMs: sweepIntervals.sync },
  );
}
