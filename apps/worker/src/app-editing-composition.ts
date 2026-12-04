import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Connection } from '@temporalio/client';
import { createAppPages, type AppPages } from '@tulipfarm/agents/app-page-tools';
import { createAppEditing, type AppEditing, type AppTurnOutcome } from '@tulipfarm/agents/app-tools';
import {
  appBuildWorkflowId,
  readAppRecipe,
  recipeBuilder,
  type AppBuildId,
  type AppBuilders,
  type AppFailure,
} from '@tulipfarm/apps';
import {
  appRepositories,
  finishBuild,
  readSourceBundles,
  requestBuild,
  type AppTransaction,
} from '@tulipfarm/apps/store';
import { temporalConnectionOptions } from '@tulipfarm/config/temporal';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import { turnRequester } from '@tulipfarm/conversations/turn-requester';
import { errorAttributes, log } from '@tulipfarm/observability';
import { objectStorageClient } from '@tulipfarm/workspaces/object-storage';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';

type AppRepositories = ReturnType<typeof appRepositories>;

export type AppBuilds = {
  readonly start: (workspaceId: string, buildId: AppBuildId) => Promise<unknown>;
  readonly builders: () => AppBuilders;
};

export function createAppBuildDispatcher() {
  const connection = Connection.lazy(temporalConnectionOptions());
  const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? 'default' });
  const taskQueue = process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm';
  const start: AppBuilds['start'] = (workspaceId, buildId) =>
    connection.withDeadline(Date.now() + 5000, () =>
      client.workflow.start('appBuild', {
        workflowId: appBuildWorkflowId(buildId),
        taskQueue,
        args: [{ workspaceId, buildId }],
        workflowIdConflictPolicy: 'USE_EXISTING',
      }),
    );
  return { start, close: () => connection.close() };
}

export function workerAppEditing(
  runtime: ConversationRuntime,
  repositories: AppRepositories,
  builds: AppBuilds,
): AppEditing {
  const transact = <T>(workspaceId: string, action: (tx: AppTransaction) => Promise<T>) =>
    runtime.transaction(workspaceId, commonCompatibility, tx => action({ client: tx.client, schema: tx.schema }));
  return createAppEditing(runtime, {
    repositories,
    async requestBuild({ workspaceId, appId, commit, requestedBy }) {
      const repository = await repositories.open(
        workspaceId,
        appId,
        commit,
        await transact(workspaceId, tx => readSourceBundles(tx, appId)),
      );
      const appJson = await repositories.file(repository, commit, 'app.json');
      const read = readAppRecipe(appJson && new TextDecoder().decode(appJson));
      const chosen = read.ok ? recipeBuilder(read.recipe, builds.builders()) : read;
      const refused: AppFailure | null = chosen.ok ? null : chosen.failure;
      const build = await transact(workspaceId, async tx => {
        const queued = await requestBuild(tx, {
          appId,
          commit,
          recipe: read.ok ? read.recipe : { kind: 'copy', root: '.' },
          builder: chosen.ok ? chosen.builder : 'none',
          requestedBy,
        });
        return refused ? finishBuild(tx, queued.id, { ok: false, failure: refused }) : queued;
      });
      if (build.status.status === 'queued' || build.status.status === 'running')
        await builds.start(workspaceId, build.id);
      return build.id;
    },
  });
}

export function workerAppPages(runtime: ConversationRuntime): AppPages {
  return createAppPages(runtime);
}

export function appEditingFromEnvironment(
  runtime: ConversationRuntime,
  builds: AppBuilds,
  env: NodeJS.ProcessEnv = process.env,
) {
  const bucket = env.TULIPFARM_OBJECT_STORAGE_APPS_BUCKET;
  if (!bucket) return undefined;
  const root = join(tmpdir(), 'tulipfarm-app-drafts');
  return workerAppEditing(
    runtime,
    appRepositories({ root, storage: { client: objectStorageClient(env), bucket } }),
    builds,
  );
}

const turnEndings: Partial<Record<string, AppTurnOutcome>> = {
  completed: 'completed',
  waiting: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
  blocked: 'cancelled',
};

export async function finishAppTurn(
  runtime: ConversationRuntime,
  editing: { readonly apps?: AppEditing | undefined; readonly pages?: AppPages | undefined },
  work: { readonly workspaceId: string; readonly conversationId: string; readonly turnId: string },
) {
  try {
    if (!editing.apps && !editing.pages) return;
    const settled = await runtime.transaction(work.workspaceId, commonCompatibility, async tx => {
      const [turn] = (
        await tx.client.query(
          `SELECT t.status FROM ${qualified(tx.schema, 'tf_conversation_turns')} t
           JOIN ${qualified(tx.schema, 'tf_conversations')} c ON c.id = t.conversation_id
           WHERE t.id = $1 AND t.conversation_id = $2
             AND (
               c.app_id IS NOT NULL
               OR EXISTS (
                 SELECT 1 FROM ${qualified(tx.schema, 'tf_app_drafts')} d
                 WHERE d.lease_conversation_id = c.id
               )
             )`,
          [work.turnId, work.conversationId],
        )
      ).rows as { status: string }[];
      const outcome = turn && turnEndings[turn.status];
      return outcome ? { outcome, actor: await turnRequester(tx, work.conversationId, work.turnId) } : null;
    });
    if (!settled) return;
    const chat = { workspaceId: work.workspaceId, actor: settled.actor, conversationId: work.conversationId };
    const finished = await editing.apps?.finishTurn(chat, settled.outcome);
    if (finished && 'error' in finished)
      log('warn', 'activity', 'call_failed', { operation: 'app.finish-turn', 'error.code': finished.error });
    await editing.pages?.finishTurn(chat);
  } catch (error) {
    log('warn', 'activity', 'call_failed', { ...errorAttributes(error), operation: 'app.finish-turn' });
  }
}
