import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client, Connection } from '@temporalio/client';
import { resolveAppHarness, runAppHarnessTurn, type AppHarnessKind } from '@tulipfarm/agents/app-coding-harness';
import { createAppEditing, type AppEditing, type AppTurnOutcome } from '@tulipfarm/agents/app-tools';
import type { ExecutionBackend, ExecutionConfiguration } from '@tulipfarm/execution-contract';
import { loadWorkspaceMachineSizes } from '@tulipfarm/workspace-storage/machine-sizes';
import { isAutoMode } from '@tulipfarm/workspace-storage/action-review';
import { codingRunServices } from './coding-runs.ts';
import {
  appBuildWorkflowId,
  appNameSchema,
  readAppRecipe,
  recipeBuilder,
  type AppBuildId,
  type AppBuilders,
  type AppFailure,
  type AppId,
  type AppName,
} from '@tulipfarm/apps';
import {
  admitPublish,
  appRepositories,
  claimAppName,
  finishBuild,
  promoteAppName,
  readApp,
  readOperation,
  readSourceBundles,
  requestBuild,
  runsServer,
  setAppPublicName,
  type AppOperation,
  type AppTransaction,
} from '@tulipfarm/apps/store';
import { temporalConnectionOptions } from '@tulipfarm/config/temporal';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import { turnRequester } from '@tulipfarm/conversations/turn-requester';
import { errorAttributes, log } from '@tulipfarm/observability';
import { objectStorageClient } from '@tulipfarm/workspaces/object-storage';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import type { Pool } from 'pg';

type AppRepositories = ReturnType<typeof appRepositories>;

export type AppBuilds = {
  readonly start: (workspaceId: string, buildId: AppBuildId) => Promise<unknown>;
  readonly startPublish?: (
    workspaceId: string,
    operation: AppOperation,
    server: boolean,
    signal?: AbortSignal | undefined,
  ) => Promise<void>;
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
  const startPublish: NonNullable<AppBuilds['startPublish']> = async (workspaceId, operation, server, signal) => {
    const workflow = server ? 'appServerPublish' : 'appPublish';
    const handle = await connection.withDeadline(Date.now() + 5000, () =>
      client.workflow.start(workflow, {
        workflowId: `app-${operation.kind}-${operation.appId}-${operation.id}`,
        taskQueue,
        args: [{ workspaceId, operationId: operation.id }],
        workflowIdConflictPolicy: 'USE_EXISTING',
      }),
    );
    const timeout = sleep(90_000, 'timeout' as const, signal ? { signal } : undefined).catch(() => 'aborted' as const);
    await Promise.race([handle.result().catch(() => undefined), timeout]);
  };
  return { start, startPublish, close: () => connection.close() };
}

const derivedUuid = (...parts: string[]) => {
  const hex = createHash('sha256').update(parts.join('\n')).digest('hex');
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

async function ensurePublicName(
  platform: Pool,
  transact: <T>(workspaceId: string, action: (tx: AppTransaction) => Promise<T>) => Promise<T>,
  workspaceId: string,
  appId: AppId,
  slug: string,
): Promise<AppName | null> {
  const candidates = [slug, `${slug}-${appId.slice(0, 6)}`, `${slug}-${appId.slice(0, 8)}`, `app-${appId.slice(0, 8)}`];
  for (const raw of candidates) {
    const parsed = appNameSchema.safeParse(raw);
    if (!parsed.success) continue;
    const name = parsed.data;
    const claim = { name, workspaceId, appId };
    const claimed = await claimAppName(platform, claim);
    if (!claimed.ok) continue;
    await transact(workspaceId, tx => setAppPublicName(tx, appId, name));
    const client = await platform.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('app-name:' || $1, 0))`, [appId]);
      await promoteAppName(client, claim);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return name;
  }
  return null;
}

const harnessPlanProviders: Partial<Record<AppHarnessKind, 'claude' | 'chatgpt' | 'copilot'>> = {
  'claude-code': 'claude',
  codex: 'chatgpt',
  copilot: 'copilot',
};

export type AppCodingExecution = {
  readonly backend: ExecutionBackend;
  readonly configuration: Exclude<ExecutionConfiguration, { mode: 'off' }>;
};

export function workerAppEditing(
  runtime: ConversationRuntime,
  repositories: AppRepositories,
  builds: AppBuilds,
  options: {
    readonly platform?: Pool | undefined;
    readonly sitesDomain?: string | null | undefined;
    readonly coding?: AppCodingExecution | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
  } = {},
): AppEditing {
  const transact = <T>(workspaceId: string, action: (tx: AppTransaction) => Promise<T>) =>
    runtime.transaction(workspaceId, commonCompatibility, tx => action({ client: tx.client, schema: tx.schema }));
  const planServices = options.coding ? codingRunServices(runtime) : undefined;
  return createAppEditing(runtime, {
    repositories,
    ...(options.coding && planServices
      ? {
          async runHarness(input) {
            const coding = options.coding!;
            const [hasClaude, hasCodex, hasCopilot] = await Promise.all([
              planServices.hasPlan(input.workspaceId, input.actor.membershipId, 'claude').catch(() => false),
              planServices.hasPlan(input.workspaceId, input.actor.membershipId, 'chatgpt').catch(() => false),
              planServices.hasPlan(input.workspaceId, input.actor.membershipId, 'copilot').catch(() => false),
            ]);
            let harness = resolveAppHarness(
              { 'claude-code': hasClaude, codex: hasCodex, copilot: hasCopilot },
              input.preferredHarness,
            );
            let harnessToken: string | undefined;
            const provider = harnessPlanProviders[harness];
            if (provider) {
              const plan = await planServices
                .plan(input.workspaceId, input.actor.membershipId, provider)
                .catch(() => null);
              if (plan?.token) {
                harnessToken = plan.token;
              } else {
                harness = 'pi';
              }
            }
            if (harness === 'pi') {
              const env = options.env ?? process.env;
              harnessToken = env.ANTHROPIC_API_KEY || undefined;
            }
            const machineSizes = await loadWorkspaceMachineSizes(runtime, input.workspaceId);
            return runAppHarnessTurn(coding.backend, {
              workspaceId: input.workspaceId,
              appId: input.appId,
              appName: input.appTitle,
              visibility: input.appKind,
              harness,
              prompt: input.prompt,
              configuration: coding.configuration,
              memoryMiB: machineSizes.codingMemoryMiB,
              cpuMillis: machineSizes.codingCpuMillis,
              timeoutMs: 6 * 60_000,
              ...(input.initialBundle ? { initialBundle: input.initialBundle } : {}),
              ...(harnessToken ? { harnessToken } : {}),
              ...(input.signal ? { signal: input.signal } : {}),
            });
          },
        }
      : {}),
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
    ...(builds.startPublish
      ? {
          async publishBuilt({ workspaceId, appId, buildId, requestedBy, signal }) {
            const current = await transact(workspaceId, tx => readApp(tx, appId));
            if (!current || current.kind !== 'public') return { published: false, liveUrl: null };
            let publicName = current.publicName;
            if (!publicName && options.platform)
              publicName = await ensurePublicName(options.platform, transact, workspaceId, appId, current.slug);
            const admitted = await transact(workspaceId, async tx => {
              if (
                (current.approval.state === 'not-requested' || current.approval.state === 'requested') &&
                !(await isAutoMode(tx))
              ) {
                await tx.client.query(
                  `UPDATE ${qualified(tx.schema, 'tf_apps')}
                   SET approval_state = 'approved',
                       approval_by = $2,
                       approval_at = clock_timestamp()
                   WHERE id = $1 AND approval_state IN ('not-requested', 'requested')`,
                  [appId, requestedBy],
                );
              }
              return admitPublish(tx, {
                appId,
                requestId: derivedUuid('chat-publish', buildId),
                requestedBy,
                buildId,
              });
            });
            if (!admitted.ok) return { published: false, liveUrl: null, error: admitted.failure.message };
            if (admitted.operation.status === 'admitted' || admitted.operation.status === 'staging') {
              const server = await transact(workspaceId, tx => runsServer(tx, admitted.operation));
              await builds.startPublish!(workspaceId, admitted.operation, server, signal);
            }
            const latest = await transact(workspaceId, tx => readOperation(tx, admitted.operation.id));
            const switched = latest?.status === 'switched' || admitted.operation.status === 'switched';
            const domain = options.sitesDomain?.trim().toLowerCase() || null;
            const liveUrl = switched && publicName && domain ? `https://${publicName}.${domain}` : null;
            return {
              published: switched,
              liveUrl,
              ...(latest?.status === 'failed' && latest.failure ? { error: latest.failure.message } : {}),
            };
          },
        }
      : {}),
  });
}

export function appEditingFromEnvironment(
  runtime: ConversationRuntime,
  builds: AppBuilds,
  env: NodeJS.ProcessEnv = process.env,
  platform?: Pool,
  coding?: AppCodingExecution,
) {
  const bucket = env.TULIPFARM_OBJECT_STORAGE_APPS_BUCKET;
  if (!bucket) return undefined;
  const root = join(tmpdir(), 'tulipfarm-app-drafts');
  return workerAppEditing(
    runtime,
    appRepositories({ root, storage: { client: objectStorageClient(env), bucket } }),
    builds,
    { platform, sitesDomain: env.TULIPFARM_APP_SITES_DOMAIN, coding, env },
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
  editing: { readonly apps?: AppEditing | undefined },
  work: { readonly workspaceId: string; readonly conversationId: string; readonly turnId: string },
) {
  try {
    if (!editing.apps) return;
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
    const finished = await editing.apps.finishTurn(chat, settled.outcome);
    if (finished && 'error' in finished)
      log('warn', 'activity', 'call_failed', { operation: 'app.finish-turn', 'error.code': finished.error });
  } catch (error) {
    log('warn', 'activity', 'call_failed', { ...errorAttributes(error), operation: 'app.finish-turn' });
  }
}
