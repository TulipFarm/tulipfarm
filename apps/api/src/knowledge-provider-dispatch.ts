import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { z } from 'zod';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import type { AtlassianKnowledge, GoogleKnowledge, SlackKnowledge } from '@tulipfarm/knowledge';
import { atlassianKnowledgeWorkSchema, type AtlassianKnowledgeWork } from '@tulipfarm/knowledge/atlassian-contracts';
import { googleKnowledgeWorkSchema, type GoogleKnowledgeWork } from '@tulipfarm/knowledge/google-contracts';
import { slackKnowledgeWorkSchema, type SlackKnowledgeWork } from '@tulipfarm/knowledge/slack-contracts';
import { workspaceSchemaPending } from '@tulipfarm/workspace-storage/runtime';
import { recordDispatchSkip, type BackgroundJob } from '@tulipfarm/observability';
import { backgroundSweep, readyWorkspaces, sweepIntervals } from './background-sweep.ts';
import type { createTemporalClient } from './temporal.ts';

type TemporalClient = ReturnType<typeof createTemporalClient>;
type DispatchSkipper = Parameters<typeof recordDispatchSkip>[0];

export type KnowledgeSyncWorkflowType =
  | 'knowledgeIngest'
  | 'githubKnowledgeSync'
  | 'googleKnowledgeSync'
  | 'slackKnowledgeSync'
  | 'atlassianKnowledgeSync';

export type KnowledgeDispatchDependencies<Service> = {
  pool: Pick<Pool, 'query'>;
  service: Service;
  temporal: TemporalClient;
};

export async function startKnowledgeSyncWorkflow<T>(
  temporal: TemporalClient,
  schema: z.ZodType<T>,
  options: {
    workflowType: KnowledgeSyncWorkflowType;
    workflowId: (work: T) => string;
    reusePolicy?: 'ALLOW_DUPLICATE' | 'REJECT_DUPLICATE';
  },
  value: T,
) {
  const work = schema.parse(value);
  try {
    await temporal.connection.withDeadline(Date.now() + 10000, () =>
      temporal.client.workflow.start(options.workflowType, {
        workflowId: options.workflowId(work),
        taskQueue: `${process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm'}-knowledge`,
        args: [work],
        workflowIdConflictPolicy: 'USE_EXISTING',
        workflowIdReusePolicy: options.reusePolicy ?? 'ALLOW_DUPLICATE',
      }),
    );
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
}

export function registerWorkspaceKnowledgeSweep(
  app: FastifyInstance,
  pool: Pick<Pool, 'query'>,
  options: {
    dispatcher: DispatchSkipper;
    job: BackgroundJob;
    discoveryError: string;
    dispatchError: string;
    forWorkspace: (workspaceId: string, stopped: () => boolean) => Promise<void>;
  },
) {
  let after: string | null = null;
  backgroundSweep(
    app,
    async stopped => {
      const rows = await readyWorkspaces(pool, after, 100);
      for (const row of rows) {
        if (stopped()) return;
        try {
          await options.forWorkspace(row.workspace_id, stopped);
        } catch (error) {
          if (workspaceSchemaPending(error)) recordDispatchSkip(options.dispatcher, error.code);
          else app.log.error({ workspaceId: row.workspace_id }, options.dispatchError);
        }
        after = row.workspace_id;
      }
      if (rows.length < 100) after = null;
    },
    options.discoveryError,
    options.job,
    { intervalMs: sweepIntervals.sync },
  );
}

function registerProviderKnowledgeDispatch<T>(
  app: FastifyInstance,
  dependencies: KnowledgeDispatchDependencies<{ due: (workspaceId: string) => Promise<T[]> }>,
  options: {
    dispatcher: DispatchSkipper;
    job: BackgroundJob;
    label: string;
    start: (temporal: TemporalClient, work: T) => Promise<void>;
  },
) {
  registerWorkspaceKnowledgeSweep(app, dependencies.pool, {
    dispatcher: options.dispatcher,
    job: options.job,
    discoveryError: `${options.label} Knowledge discovery will retry`,
    dispatchError: `${options.label} Knowledge dispatch will retry`,
    forWorkspace: async (workspaceId, stopped) => {
      for (const work of await dependencies.service.due(workspaceId)) {
        if (stopped()) return;
        await options.start(dependencies.temporal, work);
      }
    },
  });
}

export function startGoogleKnowledgeWorkflow(temporal: TemporalClient, value: GoogleKnowledgeWork) {
  return startKnowledgeSyncWorkflow(
    temporal,
    googleKnowledgeWorkSchema,
    {
      workflowType: 'googleKnowledgeSync',
      workflowId: work => `knowledge-google-${work.workspaceId}-${work.sourceId}-${work.generation}`,
    },
    value,
  );
}

export function registerGoogleKnowledgeDispatch(
  app: FastifyInstance,
  dependencies: KnowledgeDispatchDependencies<Pick<GoogleKnowledge, 'due'>>,
) {
  registerProviderKnowledgeDispatch(app, dependencies, {
    dispatcher: 'google',
    job: 'knowledge-google-dispatch',
    label: 'Google',
    start: startGoogleKnowledgeWorkflow,
  });
}

export function startSlackKnowledgeWorkflow(temporal: TemporalClient, value: SlackKnowledgeWork) {
  return startKnowledgeSyncWorkflow(
    temporal,
    slackKnowledgeWorkSchema,
    {
      workflowType: 'slackKnowledgeSync',
      workflowId: work => `knowledge-slack-${work.workspaceId}-${work.sourceId}-${work.generation}`,
    },
    value,
  );
}

export function registerSlackKnowledgeDispatch(
  app: FastifyInstance,
  dependencies: KnowledgeDispatchDependencies<Pick<SlackKnowledge, 'due'>>,
) {
  registerProviderKnowledgeDispatch(app, dependencies, {
    dispatcher: 'slack',
    job: 'knowledge-slack-dispatch',
    label: 'Slack',
    start: startSlackKnowledgeWorkflow,
  });
}

export function startAtlassianKnowledgeWorkflow(temporal: TemporalClient, value: AtlassianKnowledgeWork) {
  return startKnowledgeSyncWorkflow(
    temporal,
    atlassianKnowledgeWorkSchema,
    {
      workflowType: 'atlassianKnowledgeSync',
      workflowId: work => `knowledge-atlassian-${work.workspaceId}-${work.sourceId}-${work.generation}`,
    },
    value,
  );
}

export function registerAtlassianKnowledgeDispatch(
  app: FastifyInstance,
  dependencies: KnowledgeDispatchDependencies<Pick<AtlassianKnowledge, 'due'>>,
) {
  registerProviderKnowledgeDispatch(app, dependencies, {
    dispatcher: 'atlassian',
    job: 'knowledge-atlassian-dispatch',
    label: 'Atlassian',
    start: startAtlassianKnowledgeWorkflow,
  });
}
