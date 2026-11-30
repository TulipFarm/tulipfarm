import { Client, Connection, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { temporalConnectionOptions } from '@tulipfarm/config/temporal';
import { temporalClientInterceptor } from '@tulipfarm/observability/temporal';

export function createTemporalClient() {
  const connection = Connection.lazy(temporalConnectionOptions());
  const namespace = process.env.TEMPORAL_NAMESPACE ?? 'default';
  return {
    connection,
    namespace,
    client: new Client({ connection, namespace, interceptors: { workflow: [temporalClientInterceptor()] } }),
  };
}

export type TemporalTestClient = Pick<ReturnType<typeof createTemporalClient>, 'client' | 'connection'>;

export async function dispatchGmailHeartbeat<TWork>(
  service: { due: (workspaceId: string) => Promise<TWork[]> },
  workspaceId: string,
  start: (work: TWork) => Promise<void>,
) {
  for (const work of await service.due(workspaceId)) await start(work);
}

export async function startKnowledgeWorkflow(
  temporal: TemporalTestClient,
  work: { workspaceId: string; revisionId: string; generation: number },
) {
  try {
    await temporal.connection.withDeadline(Date.now() + 10000, () =>
      temporal.client.workflow.start('knowledgeIngest', {
        workflowId: `knowledge-${work.workspaceId}-${work.revisionId}-${work.generation}`,
        taskQueue: `${process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm'}-knowledge`,
        args: [work],
        workflowIdConflictPolicy: 'USE_EXISTING',
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      }),
    );
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
}

export async function startDefaultKnowledgeWorkflow(
  temporal: TemporalTestClient,
  work: { workspaceId: string; intentId: string; generation: number },
) {
  try {
    await temporal.connection.withDeadline(Date.now() + 10000, () =>
      temporal.client.workflow.start('knowledgeDefaultsSync', {
        workflowId: `knowledge-defaults-${work.workspaceId}-${work.intentId}-${work.generation}`,
        taskQueue: `${process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm'}-knowledge`,
        args: [work],
        workflowIdConflictPolicy: 'USE_EXISTING',
        workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      }),
    );
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
}

export async function startGitHubKnowledgeWorkflow(
  temporal: TemporalTestClient,
  work: { workspaceId: string; sourceId: string; generation: number },
) {
  try {
    await temporal.connection.withDeadline(Date.now() + 10000, () =>
      temporal.client.workflow.start('githubKnowledgeSync', {
        workflowId: `knowledge-github-${work.workspaceId}-${work.sourceId}-${work.generation}`,
        taskQueue: `${process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm'}-knowledge`,
        args: [work],
        workflowIdConflictPolicy: 'USE_EXISTING',
        workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      }),
    );
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
}

export async function startAtlassianKnowledgeWorkflow(
  temporal: TemporalTestClient,
  work: { workspaceId: string; sourceId: string; generation: number },
) {
  try {
    await temporal.connection.withDeadline(Date.now() + 10000, () =>
      temporal.client.workflow.start('atlassianKnowledgeSync', {
        workflowId: `knowledge-atlassian-${work.workspaceId}-${work.sourceId}-${work.generation}`,
        taskQueue: `${process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm'}-knowledge`,
        args: [work],
        workflowIdConflictPolicy: 'USE_EXISTING',
        workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      }),
    );
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
}

export async function startGoogleKnowledgeWorkflow(
  temporal: TemporalTestClient,
  work: { workspaceId: string; sourceId: string; generation: number },
) {
  try {
    await temporal.connection.withDeadline(Date.now() + 10000, () =>
      temporal.client.workflow.start('googleKnowledgeSync', {
        workflowId: `knowledge-google-${work.workspaceId}-${work.sourceId}-${work.generation}`,
        taskQueue: `${process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm'}-knowledge`,
        args: [work],
        workflowIdConflictPolicy: 'USE_EXISTING',
        workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      }),
    );
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
}

export async function startSlackKnowledgeWorkflow(
  temporal: TemporalTestClient,
  work: { workspaceId: string; sourceId: string; generation: number },
) {
  try {
    await temporal.connection.withDeadline(Date.now() + 10000, () =>
      temporal.client.workflow.start('slackKnowledgeSync', {
        workflowId: `knowledge-slack-${work.workspaceId}-${work.sourceId}-${work.generation}`,
        taskQueue: `${process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm'}-knowledge`,
        args: [work],
        workflowIdConflictPolicy: 'USE_EXISTING',
        workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      }),
    );
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
}

export async function startKnowledgeKeepWorkflow(temporal: TemporalTestClient, workspaceId: string) {
  try {
    await temporal.connection.withDeadline(Date.now() + 10000, () =>
      temporal.client.workflow.start('knowledgeKeepSync', {
        workflowId: `knowledge-keep-${workspaceId}`,
        taskQueue: `${process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm'}-knowledge`,
        args: [{ workspaceId }],
        workflowIdConflictPolicy: 'USE_EXISTING',
        workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      }),
    );
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
}

export async function startKnowledgeRetentionWorkflow(temporal: TemporalTestClient, workspaceId: string) {
  try {
    await temporal.connection.withDeadline(Date.now() + 10000, () =>
      temporal.client.workflow.start('knowledgeRetentionPurge', {
        workflowId: `knowledge-retention-${workspaceId}`,
        taskQueue: `${process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm'}-knowledge`,
        args: [{ workspaceId }],
        workflowIdConflictPolicy: 'USE_EXISTING',
        workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      }),
    );
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
}
