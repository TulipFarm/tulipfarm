import type { FastifyInstance } from 'fastify';
import { knowledgeWorkSchema, type createLocalKnowledge, type KnowledgeWork } from '@tulipfarm/knowledge';
import {
  registerWorkspaceKnowledgeSweep,
  startKnowledgeSyncWorkflow,
  type KnowledgeDispatchDependencies,
} from './knowledge-provider-dispatch.ts';
import type { createTemporalClient } from './temporal.ts';

export function startKnowledgeWorkflow(temporal: ReturnType<typeof createTemporalClient>, value: KnowledgeWork) {
  return startKnowledgeSyncWorkflow(
    temporal,
    knowledgeWorkSchema,
    {
      workflowType: 'knowledgeIngest',
      workflowId: work => `knowledge-${work.workspaceId}-${work.revisionId}-${work.generation}`,
      reusePolicy: 'REJECT_DUPLICATE',
    },
    value,
  );
}

export async function dispatchKnowledge(
  service: Pick<ReturnType<typeof createLocalKnowledge>, 'due' | 'acknowledge'>,
  workspaceId: string,
  start: (work: KnowledgeWork) => Promise<void>,
  stopped: () => boolean = () => false,
) {
  for (const work of await service.due(workspaceId)) {
    if (stopped()) return;
    await start(work);
    await service.acknowledge(work);
  }
}

export function registerKnowledgeDispatch(
  app: FastifyInstance,
  dependencies: KnowledgeDispatchDependencies<ReturnType<typeof createLocalKnowledge>>,
) {
  registerWorkspaceKnowledgeSweep(app, dependencies.pool, {
    dispatcher: 'knowledge',
    job: 'knowledge-dispatch',
    discoveryError: 'Knowledge discovery will retry',
    dispatchError: 'Knowledge dispatch will retry',
    forWorkspace: (workspaceId, stopped) =>
      dispatchKnowledge(
        dependencies.service,
        workspaceId,
        work => startKnowledgeWorkflow(dependencies.temporal, work),
        stopped,
      ),
  });
}
