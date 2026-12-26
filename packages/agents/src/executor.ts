import { createHash } from 'node:crypto';
import { z } from 'zod';
import { errorType, log, observeTool, transientFailure, type ToolRuntime } from '@tulipfarm/observability';
import { denyMcpEgress, requireAgentRunHistory } from '@tulipfarm/access';
import { createApiCallGuard, apiRefusedReply } from './api-call-guard.ts';
import { isOwnServiceUrl, ownServiceDomains, ownServiceRefusal } from './own-service.ts';
import { readOfficialSkillEntry } from './official-skills.ts';
import { isWorkspaceSkillId } from './skill-ids.ts';
import {
  apiCallLedger,
  apiCallWaitingSchema,
  proposeApiCall,
  readMethods,
  resumeApiCall,
  sendApiCall,
  type ApiCallSecrets,
  type SendApiCallOptions,
} from '@tulipfarm/api-calls';
import type { TaskSecretTools } from '@tulipfarm/secrets';
import {
  keepTaskApiFile,
  readTaskApiFile,
  readTaskRowFile,
  taskFileResultChars,
  type TaskFileReading,
} from './task-files.ts';
import {
  AccessDenied,
  AuthorizationLockUpgradeError,
  canAccessAsset,
  canAccessTable,
  currentMember,
  deferRemoteSourceChecks,
  flushDeferredRemoteSourceChecks,
  lockAuthorization,
  protectedSourceClosure,
  requireTablePermission,
  withMcpSourceContext,
  withRemoteSourceCheckMemo,
  type Actor,
  type HumanActor,
  type AuthorizationTransaction,
} from '@tulipfarm/access';
import { IntegrationError, type IntegrationService } from '@tulipfarm/integrations';
import { createAgentRecordTools, markAgentRecordResult } from './record-tools.ts';
import { TableError } from '@tulipfarm/tables/service-contracts';
import { TableValidationError } from '@tulipfarm/tables/definition';
import { GenerationError } from '@tulipfarm/tables/store';
import { TaskTableError } from '@tulipfarm/tables/tasks-table';
import { WorkspaceMemberError } from '@tulipfarm/tables/workspace-members';
import {
  agentDefinitionSchema,
  agentRowClassificationResultSchema,
  executionIdsSchema,
  deletionNeedsApproval,
  recordConflict,
  toolNameSchema,
  toolResultSchema,
  type ExecutionIds,
  type ExecutionStatus,
} from './contracts.ts';
import { frameworkCallSchema, type FrameworkCall } from './tools-catalog.ts';
import { invokeAgentChatTool, type AgentChatToolsOptions } from './agent-chat-tools.ts';
export type { AgentChatToolsOptions } from './agent-chat-tools.ts';
import { classifyTableRows, DecisionUnavailableError } from './decisions.ts';
import { agentCompatibility, createAgentStore, relation, type AgentStorage } from './store.ts';
import { createToolRegistry } from './registry.ts';
import { taskTableRefusal } from './task-tools.ts';
import { requireHumanRun } from './internal-privacy.ts';
import { requireExternalRun, type ExternalRunGuard } from './external-run.ts';
import { listSkills, readSkill } from './skills.ts';
import { fetchPublicText, searchPublicWeb } from './web-fetch.ts';
import { resolveRunProcedure, resolveRunProcedures } from './workspace-skills.ts';
import {
  admitTaskCall,
  executeTaskCall,
  hasTaskProposalAction,
  taskActionEligibility,
  taskRun,
  lockTask,
  taskOutputAllowed,
  boundRuntime,
} from './task-approval-gate.ts';
import { readReviewPolicy } from '@tulipfarm/workspace-storage/action-review';
import { TaskApprovalError } from './task-approval-contracts.ts';
import {
  invokeGoogleTool,
  requireGoogleAgentOwner,
  googleToolError,
  type GoogleOperationsFactory,
} from './google-tools.ts';
import { GoogleOperationError } from '@tulipfarm/google-workspace/operation-contracts';
import { GoogleWorkspaceError } from '@tulipfarm/google-workspace/contracts';
import { GoogleLifecycleError } from '@tulipfarm/google-workspace/operations';
import { googleToolErrorSchema } from './google-tool-contracts.ts';
import { providerSources, queryTargetTables, resultSources } from './tool-sources.ts';
import { sourceDependenciesSchema, type SourceDependency } from '@tulipfarm/access';
import { createIntegrationService, integrationCredentialKeyring } from '@tulipfarm/integrations';
import type { SlackActionsFactory } from './slack-actions.ts';
import { activeTaskWork, reserveTaskWork, withTaskWork, type TaskWork } from './task-activity.ts';
import { isMcpCall } from './mcp-contracts.ts';
import type { McpExecutionFactory } from './mcp-runtime.ts';
import { taskMcpSources, authorizeMcpSources } from './mcp-authority.ts';
import { githubTaskResultSchema, isGitHubTaskCall } from './github-task-contracts.ts';
import { requireInvestigationToolBoundary } from './investigation-boundary.ts';
import { taskGitHubWaiting, type GitHubTaskFactory } from './github-tasks.ts';
import { requireDraftSources, requireTaskResultSources } from './draft-sources.ts';
import { taskCodingRunResultSchema, type CodingRunCall, type TaskCodingRunResult } from './coding-run-contracts.ts';
import {
  knowledgeCallUsesQuery,
  knowledgeToolResultSchema,
  knowledgeToolsUnavailable,
} from './knowledge-tool-contracts.ts';
import { readOnlyCall, toolObservation, type KnowledgeToolsFactory } from './tools.ts';
import { invokeBoundedKnowledge, withKnowledgeRetrieveGrant } from './knowledge-retrieval.ts';
import { withBrowserGrant } from './tool-capabilities.ts';
import { browserSessionId, type BrowserHostClient } from '@tulipfarm/browser';
import {
  runBrowserCall,
  findBrowserFolder,
  saveBrowserDownload,
  type BrowserFiles,
  type FolderLibrary,
  type BrowserMeter,
  type BrowserSecrets,
} from './browser-tools.ts';
import type { FileOutputStore } from '@tulipfarm/conversations/file-outputs';
import { FileError } from '@tulipfarm/files';
import { browserToolResultSchema, type AgentBrowserSettings } from './contracts.ts';
import { knowledgeTaskSpend } from '@tulipfarm/workspace-storage/knowledge-credits';
import { createAgentTasks } from './tasks.ts';
import { withTaskTelemetry } from './task-telemetry.ts';
import type { SkillExecutionFactory } from './skill-execution.ts';
import { skillExecutionResultSchema } from './skill-execution-contracts.ts';
import { imageGenerationOffered } from './image-generation.ts';
import {
  generateImageOutputs,
  type ImageGenerator,
  type ImageModelChoice,
  type ImageOutputStore,
} from '@tulipfarm/conversations/image-outputs';

export { createAgentStore } from './store.ts';

async function taskFileAllowed(tx: Transaction, taskId: string, fileId: string): Promise<boolean> {
  const found = await tx.client.query(
    `SELECT 1 FROM ${relation(tx, 'tf_agent_task_messages')} m CROSS JOIN LATERAL jsonb_array_elements(m.sources) s
       WHERE m.task_id=$1 AND m.role='owner' AND s->>'kind'='file' AND s->>'fileId'=$2
     UNION ALL
     SELECT 1 FROM ${relation(tx, 'tf_agent_task_runs')} b JOIN ${relation(tx, 'tf_agent_tool_calls')} c ON c.run_id=b.run_id
       WHERE b.task_id=$1 AND c.status='completed' AND (
         (c.call->>'tool' IN ('browser.act','browser.signIn','browser.upload')
           AND jsonb_path_exists(c.result, '$.browser.files[*] ? (@.id == $id)', jsonb_build_object('id', $2::text)))
         OR (c.call->>'tool'='images.generate'
           AND jsonb_path_exists(c.result, '$.images[*].file ? (@.id == $id)', jsonb_build_object('id', $2::text))))
     LIMIT 1`,
    [taskId, fileId],
  );
  return found.rows.length > 0;
}
export { toolCallSchema, executionIdsSchema } from './contracts.ts';

type Runtime = AgentStorage;
const imageHeartbeatMs = 3_000;
type Transaction = Parameters<Parameters<Runtime['transaction']>[2]>[0];
type Options = {
  runtime: Runtime;
  telemetryRuntime?: ToolRuntime;
  skills?: SkillExecutionFactory | undefined;
  github?: GitHubTaskFactory | undefined;
  mcp?: McpExecutionFactory | undefined;
  integrations?: Pick<IntegrationService, 'readIssue'>;
  google?: GoogleOperationsFactory;
  slack?: SlackActionsFactory | undefined;
  externalGuard?: ExternalRunGuard | undefined;
  internalActivity?: (transaction: Transaction, ids: ExecutionIds) => Promise<void>;
  knowledge?: KnowledgeToolsFactory | undefined;
  images?: RunImages | undefined;
  reading?: TaskFileReading | undefined;
  taskSecrets?: TaskSecretsAccess | undefined;
  browser?: TaskBrowser | undefined;
  codingRuns?: TaskCodingRuns | undefined;
  chatTools?: AgentChatToolsOptions | undefined;
};
export type TaskCodingRuns = {
  run(input: {
    workspaceId: string;
    taskId: string;
    generation: number;
    runId: string;
    callId: string;
    actor: HumanActor;
    call: CodingRunCall;
  }): Promise<{ kind: 'waiting' } | TaskCodingRunResult>;
};
export type TaskBrowser = {
  client: BrowserHostClient;
  secrets?:
    | ((holder: { workspaceId: string; actor: HumanActor; origin: TaskSecretOrigin }) => BrowserSecrets)
    | undefined;
  meter?: ((run: { workspaceId: string; taskId: string; sessionId: string }) => BrowserMeter | undefined) | undefined;
  files?: (FileOutputStore & FolderLibrary) | undefined;
  loadLogin?:
    | ((input: {
        workspaceId: string;
        actor: HumanActor;
        sessionId: string;
        loginId: string;
      }) => Promise<string | void>)
    | undefined;
  loadAvailableLogins?:
    | ((input: {
        workspaceId: string;
        actor: HumanActor;
        sessionId: string;
        skipSites?: readonly string[] | undefined;
        skipLoginIds?: readonly string[] | undefined;
        allowedSites?: readonly string[] | undefined;
      }) => Promise<void>)
    | undefined;
  loadTaskState?: ((input: { workspaceId: string; taskId: string; sessionId: string }) => Promise<void>) | undefined;
  resolveMemoryMiB?: ((workspaceId: string) => Promise<number | undefined>) | undefined;
  resolveCpuMillis?: ((workspaceId: string) => Promise<number | undefined>) | undefined;
};
export type TaskSecretsAccess = {
  tools: TaskSecretTools;
  privateHosts: SendApiCallOptions['privateHosts'];
  held?: (holder: { workspaceId: string; actor: HumanActor; origin: TaskSecretOrigin }) => ApiCallSecrets;
};
type TaskSecretOrigin = { kind: 'task'; taskId: string; runId: string };
export type RunImages = {
  files: ImageOutputStore;
  choose(tx: Transaction, runId: string): Promise<{ model: ImageModelChoice; generate: ImageGenerator }>;
};
const callRowSchema = z.object({
  id: z.uuid(),
  run_id: z.uuid(),
  sequence: z.number().int(),
  call: frameworkCallSchema,
  status: z.enum(['pending', 'completed', 'waiting', 'blocked', 'failed']),
  result: toolResultSchema,
});
const runRowSchema = z.object({
  agent_id: z.uuid(),
  definition_revision: z.string(),
  membership_id: z.uuid().nullable(),
  user_id: z.string().nullable(),
  kind: z.enum(['delegated', 'scheduled']),
  status: z.string(),
});
const githubTaskHandoffs = {
  'selection-required': {
    status: 'waiting-clarification',
    text: 'Choose a GitHub account or team connection for this investigation, then continue.',
  },
  'tool-limit': {
    status: 'paused',
    text: 'The task reached its tool limit before every approved GitHub change ran. Increase the tool limit before the approved batch expires to run the remaining changes.',
  },
} as const;

class TaskWorkFenced extends AccessDenied {}

async function requireIssueAccess(
  transaction: AuthorizationTransaction,
  actor: Actor,
  call: Extract<FrameworkCall, { tool: 'github.issue.read' }>,
) {
  for (const permission of ['integration.read', 'integration.use'] as const)
    if (!(await canAccessAsset(transaction, actor, call.integrationId, permission))) throw new AccessDenied();
  if (!(await canAccessAsset(transaction, actor, call.sourceId, 'github.issue.read'))) throw new AccessDenied();
  const source = await transaction.client.query(
    `SELECT 1 FROM ${relation(transaction, 'tf_integration_sources')} s JOIN ${relation(transaction, 'tf_integrations')} c ON c.id = s.integration_id WHERE c.id = $1 AND s.id = $2 AND c.enabled AND c.deleted_at IS NULL`,
    [call.integrationId, call.sourceId],
  );
  if (!source.rowCount) throw new AccessDenied();
}

function executionUnavailable(error: unknown) {
  return new Error('Agent tool execution unavailable', transientFailure(error) ? { cause: error } : undefined);
}

async function withAuthorizationUpgrade<T>(attempt: (mode: 'read' | 'write') => Promise<T>) {
  try {
    return await attempt('read');
  } catch (error) {
    if (!(error instanceof AuthorizationLockUpgradeError)) throw error;
    return attempt('write');
  }
}

export function createAgentExecutor(options: Options) {
  const runtime = withTaskTelemetry(options.runtime);
  const store = createAgentStore(runtime, options.externalGuard);
  const taskFileLinks = options.reading?.links;
  async function captureExternalSources(tx: Transaction, ids: ExecutionIds, actor: HumanActor, call: FrameworkCall) {
    if (
      !(await tx.client.query(`SELECT 1 FROM ${relation(tx, 'tf_slack_agent_turns')} WHERE run_id=$1`, [ids.runId]))
        .rowCount
    )
      return;
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_slack_tool_sources')} (call_id,sources) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [ids.callId, JSON.stringify(await providerSources(tx, actor, call))],
    );
  }

  async function executionTransaction<T>(
    ids: ExecutionIds,
    operation: (tx: Transaction) => Promise<T>,
    publish = true,
    parallel = false,
  ): Promise<T> {
    return deferRemoteSourceChecks(() =>
      runtime.transaction(ids.workspaceId, agentCompatibility, async tx => {
        await lockAuthorization(tx);
        const binding = await taskRun(tx, ids.runId);
        if (binding && !parallel) await lockTask(tx, binding.task_id);
        await tx.client.query(
          `SELECT id FROM ${relation(tx, 'tf_agent_runs')} WHERE id=$1${parallel ? '' : ' FOR UPDATE'}`,
          [ids.runId],
        );
        if (!options.internalActivity) await requireHumanRun(tx, ids.runId);
        const result = await operation(tx);
        if (publish) await options.internalActivity?.(tx, ids);
        return result;
      }),
    );
  }

  async function runTaskBrowser(
    ids: ExecutionIds,
    call: Extract<FrameworkCall, { tool: `browser.${string}` }>,
    actor: HumanActor,
    task: {
      taskId: string;
      settings: AgentBrowserSettings | undefined;
      waitingUntil: string | undefined;
    },
  ): Promise<ExecutionStatus> {
    const browser = options.browser;
    const sessionId = browserSessionId(ids.workspaceId, { runId: task.taskId });
    const meter = browser?.meter?.({ workspaceId: ids.workspaceId, taskId: task.taskId, sessionId });
    const settle = (
      status: 'completed' | 'waiting',
      result: unknown,
      waitingUntil?: string,
      failure?: string,
      ask?: string,
    ) =>
      executionTransaction(ids, async tx => {
        await taskOutputAllowed(tx, ids.workspaceId, ids.runId, true);
        const changed = await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status=$2,result=$3 WHERE id=$1 AND status='waiting'`,
          [
            ids.callId,
            failure ? 'failed' : status,
            JSON.stringify(toolResultSchema.parse({ browser: result, ...(waitingUntil ? { waitingUntil } : {}) })),
          ],
        );
        await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_runs')} SET status=$2 WHERE id=$1`, [
          ids.runId,
          status === 'waiting' ? 'waiting' : 'running',
        ]);
        if (ask && changed.rowCount) {
          const asked = await tx.client.query(
            `UPDATE ${relation(tx, 'tf_agent_tasks')} SET status='waiting-clarification',pause_reason=NULL WHERE id=$1 AND status IN ('pending','waiting-approval')`,
            [task.taskId],
          );
          if (asked.rowCount)
            await tx.client.query(
              `INSERT INTO ${relation(tx, 'tf_agent_task_messages')} (task_id,sequence,generation,role,text,sources) SELECT t.id,COALESCE((SELECT max(sequence)+1 FROM ${relation(tx, 'tf_agent_task_messages')} WHERE task_id=t.id),0),t.generation,'agent',$2,'[]'::jsonb FROM ${relation(tx, 'tf_agent_tasks')} t WHERE t.id=$1`,
              [task.taskId, ask],
            );
        }
        if (failure && changed.rowCount) {
          const failed = await tx.client.query(
            `UPDATE ${relation(tx, 'tf_agent_tasks')} SET status='failed',pause_reason=NULL WHERE id=$1 AND status IN ('pending','waiting-approval')`,
            [task.taskId],
          );
          if (failed.rowCount)
            await tx.client.query(
              `INSERT INTO ${relation(tx, 'tf_agent_task_messages')} (task_id,sequence,generation,role,text,sources) SELECT t.id,COALESCE((SELECT max(sequence)+1 FROM ${relation(tx, 'tf_agent_task_messages')} WHERE task_id=t.id),0),t.generation,'agent',$2,'[]'::jsonb FROM ${relation(tx, 'tf_agent_tasks')} t WHERE t.id=$1`,
              [task.taskId, failure],
            );
          if (failed.rowCount)
            await options.taskSecrets?.tools.endRun(tx, { kind: 'task', taskId: task.taskId, runId: ids.runId });
        }
        return failure ? ('failed' as const) : status;
      });
    if (!browser)
      return settle('completed', {
        error: 'browser-unavailable',
        instruction: 'Browser use is not available here. Finish without the browser and say why.',
      });
    if (call.tool === 'browser.handoff' && task.waitingUntil) {
      if (Date.parse(task.waitingUntil) > Date.now()) return 'waiting';
      await browser.client.close(sessionId).catch(() => undefined);
      await meter?.end();
      return settle(
        'completed',
        { error: 'needs-a-person', instruction: 'No person did the step in time.' },
        undefined,
        'No one did the browser step within 24 hours, so the run stopped and its browser closed.',
      );
    }
    const holder = browser.secrets;
    const files = browser.files;
    const step = await runBrowserCall(
      {
        client: browser.client,
        sessionId,
        workspaceId: ids.workspaceId,
        meter,
        mode: 'task',
        imageInput: false,
        files: files ? taskBrowserFiles(files, ids, actor, task.taskId) : undefined,
        resolveMemoryMiB: browser.resolveMemoryMiB ? () => browser.resolveMemoryMiB!(ids.workspaceId) : undefined,
        resolveCpuMillis: browser.resolveCpuMillis ? () => browser.resolveCpuMillis!(ids.workspaceId) : undefined,
        allowedSites: task.settings?.sites,
        secrets: holder
          ? () =>
              holder({
                workspaceId: ids.workspaceId,
                actor,
                origin: { kind: 'task', taskId: task.taskId, runId: ids.runId },
              })
          : undefined,
        opened: async () => {
          await browser
            .loadTaskState?.({ workspaceId: ids.workspaceId, taskId: task.taskId, sessionId })
            .catch(() => undefined);
          const loadedSites: string[] = [];
          const explicitIds = task.settings?.logins ?? [];
          for (const loginId of explicitIds) {
            const site = await browser
              .loadLogin?.({ workspaceId: ids.workspaceId, actor, sessionId, loginId })
              .catch(() => undefined);
            if (site) loadedSites.push(site);
          }
          await browser
            .loadAvailableLogins?.({
              workspaceId: ids.workspaceId,
              actor,
              sessionId,
              skipSites: loadedSites,
              skipLoginIds: explicitIds,
              allowedSites: task.settings?.sites,
            })
            .catch(() => undefined);
        },
      },
      call,
    );
    const handedOff =
      call.tool === 'browser.handoff' && (step.result as { status?: unknown } | null)?.status === 'waiting-for-person';
    return handedOff
      ? settle(
          'completed',
          step.result,
          undefined,
          undefined,
          `${call.reason} Do this in the browser below, then reply here to continue.`,
        )
      : settle('completed', step.result);
  }

  function taskBrowserFiles(
    files: FileOutputStore & FolderLibrary,
    ids: ExecutionIds,
    actor: HumanActor,
    taskId: string,
  ): BrowserFiles {
    const { workspaceId } = ids;
    return {
      read: async source => {
        const fileId = z.uuid().safeParse(source);
        if (!fileId.success) return { error: 'file-not-found' };
        const allowed = await runtime.transaction(workspaceId, agentCompatibility, tx =>
          taskFileAllowed(tx, taskId, fileId.data),
        );
        if (!allowed) return { error: 'file-not-allowed' };
        try {
          const file = await files.download(workspaceId, actor.userId, fileId.data);
          return {
            name: file.name,
            mediaType: file.mediaType ?? 'application/octet-stream',
            bytes: file.bytes,
            sources: [
              {
                kind: 'library-file',
                fileId: fileId.data,
                membershipId: actor.membershipId,
                read: {
                  readAt: new Date().toISOString(),
                  sha256: createHash('sha256').update(file.bytes).digest('hex'),
                  representation: 'extracted',
                },
              },
            ],
          };
        } catch (error) {
          if (error instanceof AccessDenied || (error instanceof FileError && error.code === 'integrity'))
            return { error: 'file-not-found' };
          if (error instanceof FileError && error.code === 'busy') return { error: 'file-busy' };
          throw error;
        }
      },
      save: (download, folderId) =>
        saveBrowserDownload(
          files,
          { workspaceId, actor, autonomous: true, callId: ids.callId, inputs: [] },
          download,
          folderId,
        ),
      folder: name => findBrowserFolder(files, workspaceId, actor.userId, name),
    };
  }

  async function execute(input: ExecutionIds, batch?: { work: TaskWork }): Promise<ExecutionStatus> {
    const parsed = executionIdsSchema.safeParse(input);
    if (!parsed.success) return 'failed';
    const call = await runtime
      .transaction(parsed.data.workspaceId, agentCompatibility, async tx => {
        const row = (
          await tx.client.query(`SELECT call FROM ${relation(tx, 'tf_agent_tool_calls')} WHERE id=$1 AND run_id=$2`, [
            parsed.data.callId,
            parsed.data.runId,
          ])
        ).rows[0];
        return frameworkCallSchema.optional().parse(row?.call);
      })
      .catch(() => undefined);
    if (!call) return perform(input, batch);
    let observation: ReturnType<typeof toolObservation> = { outcome: 'error' };
    let failure: string | undefined;
    return observeTool(
      call.tool,
      options.telemetryRuntime ?? 'agent',
      async () => {
        const status = await perform(input, batch, type => {
          failure = type;
        });
        observation = { outcome: status === 'completed' ? 'success' : status === 'failed' ? 'error' : status };
        if (status === 'completed' || status === 'failed' || status === 'blocked') {
          const result = await runtime
            .transaction(
              parsed.data.workspaceId,
              agentCompatibility,
              async tx =>
                (
                  await tx.client.query(
                    `SELECT result FROM ${relation(tx, 'tf_agent_tool_calls')} WHERE id=$1 AND run_id=$2`,
                    [parsed.data.callId, parsed.data.runId],
                  )
                ).rows[0]?.result,
            )
            .catch(error => {
              log('warn', 'dependency', 'call_failed', {
                operation: 'tool-telemetry-result',
                'error.type': errorType(error),
              });
              return undefined;
            });
          const reported = toolObservation(result, call.tool);
          observation =
            status === 'completed'
              ? reported
              : { ...reported, outcome: observation.outcome, ...(failure ? { errorType: failure } : {}) };
        }
        return status;
      },
      () => observation,
    );
  }

  async function perform(
    input: ExecutionIds,
    batch?: { work: TaskWork },
    failed?: (type: string) => void,
  ): Promise<ExecutionStatus> {
    const parsed = executionIdsSchema.safeParse(input);
    if (!parsed.success) return 'failed';
    const ids = parsed.data;
    return withRemoteSourceCheckMemo(() =>
      withTaskWork(
        operation => executionTransaction(ids, operation),
        async work => {
          try {
            const admitted = await work.admit(() =>
              executionTransaction(
                ids,
                async tx => {
                  const binding = await taskRun(tx, ids.runId);
                  if (!binding) return 'legacy';
                  const row = callRowSchema
                    .optional()
                    .parse(
                      (
                        await tx.client.query(
                          `SELECT * FROM ${relation(tx, 'tf_agent_tool_calls')} WHERE id=$1 AND run_id=$2`,
                          [ids.callId, ids.runId],
                        )
                      ).rows[0],
                    );
                  if (!row) throw new AccessDenied();
                  if (['completed', 'failed', 'blocked'].includes(row.status)) return 'legacy';
                  if (row.call.tool === 'github.personal.propose' && (await taskGitHubWaiting(tx, ids.callId)))
                    return null;
                  if (
                    row.call.tool === 'mcp.call' &&
                    (
                      await tx.client.query(
                        `SELECT 1 FROM ${relation(tx, 'tf_mcp_actions')} a LEFT JOIN ${relation(tx, 'tf_mcp_claims')} c ON c.action_id=a.id LEFT JOIN ${relation(tx, 'tf_mcp_receipts')} r ON r.action_id=a.id WHERE a.id=$1 AND ((c.action_id IS NULL AND a.expires_at>clock_timestamp() AND NOT EXISTS(SELECT 1 FROM ${relation(tx, 'tf_mcp_decisions')} d WHERE d.action_id=a.id) AND NOT EXISTS(SELECT 1 FROM ${relation(tx, 'tf_mcp_policy_evaluations')} p WHERE p.action_id=a.id) AND NOT EXISTS(SELECT 1 FROM ${relation(tx, 'tf_mcp_cancellations')} x WHERE x.action_id=a.id)) OR (r.status='outcome-unknown' AND NOT EXISTS(SELECT 1 FROM ${relation(tx, 'tf_mcp_reconciliations')} x WHERE x.action_id=a.id AND x.observation<>'still-unknown')) OR (c.deadline>clock_timestamp() AND r.action_id IS NULL))`,
                        [ids.callId],
                      )
                    ).rowCount
                  )
                    return null;
                  const owner = await taskOutputAllowed(tx, ids.workspaceId, ids.runId, true);
                  if (
                    (
                      await tx.client.query(
                        `SELECT 1 FROM ${relation(tx, 'tf_agent_tool_calls')} WHERE run_id=$1 AND sequence<$2 AND status<>'completed'`,
                        [ids.runId, row.sequence],
                      )
                    ).rowCount &&
                    row.call.tool.startsWith('slack.')
                  )
                    return null;
                  if (
                    row.call.tool.startsWith('slack.') &&
                    (
                      await tx.client.query(
                        `SELECT 1 FROM ${relation(tx, 'tf_slack_actions')} a JOIN ${relation(tx, 'tf_slack_action_effects')} e ON e.action_id=a.id LEFT JOIN ${relation(tx, 'tf_slack_action_decisions')} d ON d.action_id=a.id WHERE a.id=$1 AND a.expires_at>clock_timestamp() AND ((e.state='pending' AND a.approval_required AND d.decision IS NULL) OR (e.state IN ('retry','sending') AND e.next_attempt_at>clock_timestamp()))`,
                        [ids.callId],
                      )
                    ).rowCount
                  )
                    return null;
                  if (
                    ['rows.create', 'rows.update', 'rows.delete'].includes(row.call.tool) &&
                    (await hasTaskProposalAction(tx, ids.runId, ids.callId)) &&
                    typeof (await taskActionEligibility(tx, owner, ids.runId, ids.callId, row.call, false)) === 'string'
                  )
                    return null;
                  if (
                    (
                      await tx.client.query(
                        `SELECT 1 FROM ${relation(tx, 'tf_model_attempts')} WHERE run_id=$1 AND status='running' AND lease_until>clock_timestamp()`,
                        [ids.runId],
                      )
                    ).rowCount
                  )
                    return null;
                  if (batch) {
                    if (
                      !(await batch.work.live(tx, binding.task_id)) ||
                      !(
                        await tx.client.query(
                          `SELECT 1 FROM ${relation(tx, 'tf_agent_task_tool_usage')} WHERE task_id=$1 AND call_id=$2`,
                          [binding.task_id, ids.callId],
                        )
                      ).rowCount
                    )
                      return null;
                    return batch.work;
                  }
                  if (await activeTaskWork(tx, binding.task_id)) return null;
                  if (!(await admitTaskCall(tx, binding.task_id, ids.callId))) return null;
                  return reserveTaskWork(tx, binding.task_id, 'tool');
                },
                false,
                Boolean(batch),
              ),
            );
            if (!admitted) return 'waiting';
            const outcome = await executionTransaction(
              ids,
              async transaction => {
                if (!(await work.live(transaction))) return 'waiting';
                const executeCall = async () => {
                  await lockAuthorization(transaction);
                  const run = runRowSchema
                    .optional()
                    .parse(
                      (
                        await transaction.client.query(
                          `SELECT * FROM ${relation(transaction, 'tf_agent_runs')} WHERE id = $1${batch ? '' : ' FOR UPDATE'}`,
                          [ids.runId],
                        )
                      ).rows[0],
                    );
                  if (!run || !['ready', 'running', 'waiting'].includes(run.status)) throw new AccessDenied();
                  const row = callRowSchema
                    .optional()
                    .parse(
                      (
                        await transaction.client.query(
                          `SELECT * FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE id = $1 AND run_id = $2 FOR UPDATE`,
                          [ids.callId, ids.runId],
                        )
                      ).rows[0],
                    );
                  if (!row) throw new AccessDenied();
                  const definition = agentDefinitionSchema.parse(
                    (
                      await transaction.client.query(
                        `SELECT definition FROM ${relation(transaction, 'tf_agent_definitions')} WHERE agent_id = $1 AND revision = $2`,
                        [run.agent_id, run.definition_revision],
                      )
                    ).rows[0]?.definition,
                  );
                  const binding = await taskRun(transaction, ids.runId);
                  const delegationTools = binding
                    ? z
                        .array(toolNameSchema)
                        .nullable()
                        .parse(
                          (
                            await transaction.client.query(
                              `SELECT delegation_tools FROM ${relation(transaction, 'tf_agent_tasks')} WHERE id=$1`,
                              [binding.task_id],
                            )
                          ).rows[0]?.delegation_tools ?? null,
                        )
                    : null;
                  const automaticSkillRead = row.call.tool === 'skills.read' && (definition.skills?.length ?? 0) > 0;
                  if (
                    row.call.tool === 'api.request' ||
                    row.call.tool === 'files.read' ||
                    row.call.tool === 'secrets.request' ||
                    row.call.tool === 'secrets.list'
                  ) {
                    if (!binding) throw new AccessDenied();
                  } else if (isMcpCall(row.call)) {
                    if (!definition.mcp?.length || delegationTools !== null) throw new AccessDenied();
                  } else if (
                    !new Set<string>(
                      withBrowserGrant(
                        withKnowledgeRetrieveGrant(
                          definition.tools.filter(tool => delegationTools === null || delegationTools.includes(tool)),
                        ),
                      ),
                    ).has(row.call.tool) &&
                    !automaticSkillRead
                  )
                    throw new AccessDenied();
                  if (automaticSkillRead && delegationTools !== null && !delegationTools.includes('skills.read'))
                    throw new AccessDenied();
                  const actor: Actor = { kind: 'agent', runId: ids.runId };
                  await requireExternalRun(transaction, ids.workspaceId, ids.runId, options.externalGuard);
                  const procedures = await resolveRunProcedures(transaction, ids.runId);
                  if (row.call.tool === 'skills.read') {
                    const { skillId } = row.call;
                    const selected = procedures.find(selection => selection.id === skillId);
                    if (automaticSkillRead && (!selected || selected.revision !== row.call.revision))
                      throw new AccessDenied();
                    if (
                      z.uuid().safeParse(row.call.skillId).success &&
                      (!selected || selected.revision !== row.call.revision)
                    )
                      throw new AccessDenied();
                    if (selected && row.call.revision !== undefined && selected.revision !== row.call.revision)
                      throw new AccessDenied();
                    if (z.uuid().safeParse(row.call.skillId).success && !/^[a-f0-9]{64}$/.test(row.call.revision ?? ''))
                      throw new AccessDenied();
                  }
                  const taskAssociated = await executeTaskCall(
                    transaction,
                    ids.workspaceId,
                    ids.runId,
                    ids.callId,
                    row.call,
                    row.status === 'completed',
                    work.reserved ? work : null,
                    Boolean(batch),
                  );
                  if (typeof taskAssociated === 'string') return taskAssociated;
                  if (row.call.tool === 'agents.task.start' || row.call.tool === 'agents.task.read') {
                    if (!binding || run.kind !== 'delegated' || !run.user_id || !run.membership_id)
                      throw new AccessDenied();
                    if (row.status === 'completed') return 'completed';
                    if (row.status === 'failed' || row.status === 'blocked') return row.status;
                    if (
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id=$1 AND sequence<$2 AND status<>'completed' LIMIT 1`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    const local = boundRuntime(transaction, ids.workspaceId);
                    const tasks = createAgentTasks(local);
                    let output: unknown;
                    if (row.call.tool === 'agents.task.start') {
                      const result = await tasks.delegate(
                        ids.workspaceId,
                        run.user_id,
                        binding.task_id,
                        ids.runId,
                        ids.callId,
                        {
                          agentId: row.call.agentId,
                          ...(row.call.activationId ? { activationId: row.call.activationId } : {}),
                          ...(row.call.scope ? { scope: row.call.scope } : {}),
                          limits: row.call.limits,
                          text: row.call.text,
                        },
                      );
                      output = { taskId: result.id, status: result.status };
                    } else {
                      output = await tasks.readResult(ids.workspaceId, run.user_id, row.call.taskId, binding.task_id);
                    }
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='completed',result=$2 WHERE id=$1`,
                      [ids.callId, JSON.stringify(toolResultSchema.parse(output))],
                    );
                    await transaction.client.query(
                      `INSERT INTO ${relation(transaction, 'tf_agent_task_action_receipts')} (call_id,status) VALUES ($1,'completed') ON CONFLICT DO NOTHING`,
                      [ids.callId],
                    );
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_runs')} SET status='running' WHERE id=$1`,
                      [ids.runId],
                    );
                    return 'completed';
                  }
                  if (row.call.tool === 'images.generate') {
                    if (!options.images || !imageGenerationOffered(definition.tools)) throw new AccessDenied();
                    if (row.status === 'completed' || row.status === 'failed' || row.status === 'blocked')
                      return row.status;
                    if (
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id=$1 AND sequence<$2 AND status NOT IN ('completed','failed','blocked')`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    const owner = z.object({ user_id: z.string(), membership_id: z.uuid() }).parse(
                      (
                        await transaction.client.query(
                          `SELECT m.user_id,m.id AS membership_id FROM ${relation(transaction, 'tf_agent_runs')} r
            JOIN ${relation(transaction, 'tf_memberships')} m ON m.id=COALESCE(r.membership_id,r.sponsor_membership_id) AND m.removed_at IS NULL WHERE r.id=$1`,
                          [ids.runId],
                        )
                      ).rows[0],
                    );
                    const task = binding
                      ? z
                          .object({
                            flow_id: z.uuid(),
                            limits: z.object({ credits: z.number().int().nonnegative().optional() }),
                          })
                          .parse(
                            (
                              await transaction.client.query(
                                `SELECT flow_id,limits FROM ${relation(transaction, 'tf_agent_tasks')} WHERE id=$1`,
                                [binding.task_id],
                              )
                            ).rows[0],
                          )
                      : null;
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    return {
                      call: row.call,
                      actor: { kind: 'human' as const, userId: owner.user_id, membershipId: owner.membership_id },
                      images: {
                        agentId: run.agent_id,
                        flowId: task?.flow_id ?? ids.runId,
                        allowanceCredits: task?.limits.credits === undefined ? undefined : String(task.limits.credits),
                      },
                    };
                  }
                  if (row.call.tool === 'skills.execute' || row.call.tool === 'skills.files.read') {
                    const call = row.call;
                    const official =
                      call.tool === 'skills.execute' && !isWorkspaceSkillId(call.skillId)
                        ? readOfficialSkillEntry(call.skillId)
                        : undefined;
                    const officialAllowed = Boolean(
                      official && (call.revision === official.digest || call.revision === official.revision),
                    );
                    if (
                      !options.skills ||
                      (!officialAllowed &&
                        !procedures.some(skill => skill.id === call.skillId && skill.revision === call.revision))
                    )
                      throw new AccessDenied();
                    if (row.status === 'completed' || row.status === 'failed' || row.status === 'blocked')
                      return row.status;
                    if (
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id=$1 AND sequence<$2 AND status NOT IN ('completed','failed','blocked')`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    const owner = z.object({ user_id: z.string(), membership_id: z.uuid() }).parse(
                      (
                        await transaction.client.query(
                          `SELECT m.user_id,m.id AS membership_id FROM ${relation(transaction, 'tf_agent_runs')} r
            JOIN ${relation(transaction, 'tf_memberships')} m ON m.id=COALESCE(r.membership_id,r.sponsor_membership_id) AND m.removed_at IS NULL WHERE r.id=$1`,
                          [ids.runId],
                        )
                      ).rows[0],
                    );
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    return {
                      call,
                      actor: { kind: 'human' as const, userId: owner.user_id, membershipId: owner.membership_id },
                    };
                  }
                  if (isGitHubTaskCall(row.call)) {
                    const binding = await taskRun(transaction, ids.runId);
                    if (!options.github || !binding || run.kind !== 'delegated' || !run.user_id || !run.membership_id)
                      throw new AccessDenied();
                    if (row.status === 'completed' || row.status === 'failed' || row.status === 'blocked')
                      return row.status;
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    return {
                      call: row.call,
                      actor: { kind: 'human' as const, userId: run.user_id, membershipId: run.membership_id },
                      taskId: binding.task_id,
                      generation: binding.generation,
                    };
                  }
                  if (
                    row.call.tool === 'mcp.call' ||
                    row.call.tool === 'mcp.search' ||
                    row.call.tool === 'mcp.describe'
                  ) {
                    const binding = await taskRun(transaction, ids.runId);
                    if (!options.mcp || !binding || run.kind !== 'delegated' || !run.user_id || !run.membership_id)
                      throw new AccessDenied();
                    if (row.status === 'completed' || row.status === 'failed' || row.status === 'blocked')
                      return row.status;
                    if (
                      !batch &&
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id=$1 AND sequence<$2 AND status NOT IN ('completed','failed','blocked')`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    return {
                      call: row.call,
                      actor: { kind: 'human' as const, userId: run.user_id, membershipId: run.membership_id },
                      taskId: binding.task_id,
                    };
                  }
                  if (
                    row.call.tool === 'knowledge.search' ||
                    row.call.tool === 'knowledge.read' ||
                    row.call.tool === 'knowledge.retrieve'
                  ) {
                    const binding = await taskRun(transaction, ids.runId);
                    if (!binding || run.kind !== 'delegated' || !run.user_id || !run.membership_id)
                      throw new AccessDenied();
                    if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed')
                      return row.status;
                    if (
                      !batch &&
                      !taskAssociated &&
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id=$1 AND sequence<$2 AND status<>'completed'`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    const task = z
                      .object({
                        flow_id: z.uuid(),
                        limits: z.object({ credits: z.number().int().nonnegative().optional() }),
                      })
                      .parse(
                        (
                          await transaction.client.query(
                            `SELECT flow_id,limits FROM ${relation(transaction, 'tf_agent_tasks')} WHERE id=$1`,
                            [binding.task_id],
                          )
                        ).rows[0],
                      );
                    let exhausted = false;
                    if (task.limits.credits !== undefined && knowledgeCallUsesQuery(row.call)) {
                      const { spent } = z
                        .object({ spent: z.string() })
                        .parse(
                          (
                            await transaction.client.query(
                              `SELECT COALESCE(sum(COALESCE(charged,reserved)),0)::text AS spent FROM ${relation(transaction, 'tf_credit_usage')} WHERE flow_id=$1`,
                              [task.flow_id],
                            )
                          ).rows[0],
                        );
                      exhausted =
                        BigInt(spent) + (await knowledgeTaskSpend(transaction, task.flow_id)) >=
                        BigInt(task.limits.credits) * 1000000000000n;
                    }
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    return {
                      call: row.call,
                      actor: { kind: 'human' as const, userId: run.user_id, membershipId: run.membership_id },
                      knowledge: { taskId: binding.task_id, flowId: task.flow_id, exhausted },
                    };
                  }
                  if (
                    row.call.tool === 'slack.message.send' ||
                    row.call.tool === 'slack.thread.reply' ||
                    row.call.tool === 'slack.reaction.add'
                  ) {
                    if (!options.slack || !run.user_id || !run.membership_id) throw new AccessDenied();
                    if (
                      !(
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_slack_actions')} WHERE id=$1`,
                          [ids.callId],
                        )
                      ).rowCount &&
                      !(await canAccessAsset(transaction, actor, row.call.destinationId, row.call.tool))
                    )
                      throw new AccessDenied();
                    if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed')
                      return row.status;
                    if (
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id=$1 AND sequence<$2 AND status<>'completed'`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    return {
                      call: row.call,
                      actor: { kind: 'human' as const, userId: run.user_id, membershipId: run.membership_id },
                    };
                  }
                  if (
                    row.call.tool === 'google.read' ||
                    row.call.tool === 'google.propose' ||
                    row.call.tool === 'google.status' ||
                    row.call.tool === 'google.execute'
                  ) {
                    const owner = await requireGoogleAgentOwner(transaction, ids.runId);
                    await captureExternalSources(transaction, ids, owner, row.call);
                    if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed')
                      return row.status;
                    if (
                      !batch &&
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id=$1 AND sequence<$2 AND status<>'completed'`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    return { call: row.call, actor: owner };
                  }
                  if (row.call.tool === 'api.request') {
                    const binding = await taskRun(transaction, ids.runId);
                    if (!binding || !run.user_id || !run.membership_id) throw new AccessDenied();
                    if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed')
                      return row.status;
                    if (
                      !batch &&
                      !taskAssociated &&
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id = $1 AND sequence < $2 AND status <> 'completed'`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    return {
                      call: row.call,
                      actor: { kind: 'human' as const, userId: run.user_id, membershipId: run.membership_id },
                      apiCall: { taskId: binding.task_id },
                    };
                  }
                  if (row.call.tool === 'secrets.request' || row.call.tool === 'secrets.list') {
                    const binding = await taskRun(transaction, ids.runId);
                    if (!binding || !run.user_id || !run.membership_id) throw new AccessDenied();
                    if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed')
                      return row.status;
                    if (
                      !batch &&
                      !taskAssociated &&
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id = $1 AND sequence < $2 AND status <> 'completed'`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    return {
                      call: row.call,
                      actor: { kind: 'human' as const, userId: run.user_id, membershipId: run.membership_id },
                      secretTask: { taskId: binding.task_id },
                    };
                  }
                  if (
                    row.call.tool === 'browser.act' ||
                    row.call.tool === 'browser.handoff' ||
                    row.call.tool === 'browser.signIn' ||
                    row.call.tool === 'browser.upload'
                  ) {
                    if (!binding || !run.user_id || !run.membership_id) throw new AccessDenied();
                    if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed')
                      return row.status;
                    if (
                      !batch &&
                      !taskAssociated &&
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id = $1 AND sequence < $2 AND status <> 'completed'`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    const waiting = row.status === 'waiting' ? browserToolResultSchema.safeParse(row.result) : null;
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    return {
                      call: row.call,
                      actor: { kind: 'human' as const, userId: run.user_id, membershipId: run.membership_id },
                      browserTask: {
                        taskId: binding.task_id,
                        settings: definition.browser,
                        waitingUntil: waiting?.success ? waiting.data.waitingUntil : undefined,
                      },
                    };
                  }
                  if (row.call.tool === 'coding.run') {
                    if (!binding || !run.user_id || !run.membership_id || !options.codingRuns) throw new AccessDenied();
                    if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed')
                      return row.status;
                    if (
                      !batch &&
                      !taskAssociated &&
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id = $1 AND sequence < $2 AND status <> 'completed'`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_runs')} SET status='waiting' WHERE id=$1`,
                      [ids.runId],
                    );
                    return {
                      call: row.call,
                      actor: { kind: 'human' as const, userId: run.user_id, membershipId: run.membership_id },
                      codingTask: { taskId: binding.task_id, generation: binding.generation },
                    };
                  }
                  if (
                    row.call.tool === 'tables.list' ||
                    row.call.tool === 'skills.list' ||
                    row.call.tool === 'skills.read' ||
                    row.call.tool === 'web.fetch' ||
                    row.call.tool === 'web.search' ||
                    row.call.tool === 'files.read'
                  ) {
                    if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed')
                      return row.status;
                    if (
                      !batch &&
                      !taskAssociated &&
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id = $1 AND sequence < $2 AND status <> 'completed'`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    const local: Runtime = { transaction: async (_workspace, _range, action) => action(transaction) };
                    let result;
                    switch (row.call.tool) {
                      case 'tables.list':
                        result = await createAgentRecordTools(local).list(ids.workspaceId, actor, row.call);
                        break;
                      case 'skills.list':
                        result = listSkills();
                        break;
                      case 'skills.read':
                        if (z.uuid().safeParse(row.call.skillId).success) {
                          if (row.call.resource) throw new AccessDenied();
                          const { sources: _sources, ...procedure } = await resolveRunProcedure(
                            transaction,
                            ids.runId,
                            row.call.skillId,
                            row.call.revision ?? '',
                          );
                          result = procedure;
                        } else result = readSkill(row.call.skillId, row.call.revision, row.call.resource);
                        break;
                      case 'web.fetch':
                        try {
                          result = await fetchPublicText(row.call.url, { scope: ids.runId });
                        } catch {
                          throw new TableError('web-fetch-failed', 400);
                        }
                        break;
                      case 'web.search':
                        result = await searchPublicWeb(row.call);
                        break;
                      case 'files.read':
                        result = await readTaskApiFile(
                          taskFileLinks?.objects,
                          { workspaceId: ids.workspaceId, taskId: binding!.task_id },
                          row.call,
                          taskFileResultChars,
                        );
                        if ('error' in result && run.user_id && run.membership_id)
                          result =
                            (await readTaskRowFile(
                              transaction,
                              { kind: 'human', userId: run.user_id, membershipId: run.membership_id },
                              taskFileLinks?.objects,
                              ids.workspaceId,
                              row.call,
                              taskFileResultChars,
                            )) ?? result;
                        break;
                    }
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status = 'completed', result = $2 WHERE id = $1`,
                      [ids.callId, JSON.stringify(toolResultSchema.parse(result))],
                    );
                    return 'completed';
                  }
                  if (row.call.tool === 'github.issue.read') {
                    await requireIssueAccess(transaction, actor, row.call);
                    if (run.user_id && run.membership_id)
                      await captureExternalSources(
                        transaction,
                        ids,
                        { kind: 'human', userId: run.user_id, membershipId: run.membership_id },
                        row.call,
                      );
                    if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed')
                      return row.status;
                    const predecessor = await transaction.client.query(
                      `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id = $1 AND sequence < $2 AND status <> 'completed' LIMIT 1`,
                      [ids.runId, row.sequence],
                    );
                    if (!batch && predecessor.rowCount) return 'waiting';
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status = 'waiting' WHERE id = $1`,
                      [ids.callId],
                    );
                    return { call: row.call, actor };
                  }
                  const directRecordReadTools = new Set<string>([
                    'schema.inspect',
                    'schema.status',
                    'rows.list',
                    'rows.summarize',
                    'rows.classify',
                    'rows.resolveReference',
                    'rows.reverse',
                    'rows.get',
                  ]);
                  if (!directRecordReadTools.has(row.call.tool)) {
                    if (
                      row.call.tool === 'rows.create' ||
                      row.call.tool === 'rows.update' ||
                      row.call.tool === 'rows.delete' ||
                      row.call.tool === 'rows.create.batch' ||
                      row.call.tool === 'rows.update.batch'
                    ) {
                      const writePermission =
                        row.call.tool === 'rows.create' || row.call.tool === 'rows.create.batch'
                          ? 'table.row.create'
                          : row.call.tool === 'rows.update' || row.call.tool === 'rows.update.batch'
                            ? 'table.row.update'
                            : 'table.row.delete';
                      await requireTablePermission(transaction, actor, row.call.tableId, writePermission);
                    }
                    if (row.status === 'completed' || row.status === 'failed' || row.status === 'blocked')
                      return row.status;
                    if (row.call.tool === 'rows.delete' && (await readReviewPolicy(transaction)).mode === 'risk')
                      throw new TaskApprovalError('deletion-needs-approval');
                    if (
                      !batch &&
                      !taskAssociated &&
                      (
                        await transaction.client.query(
                          `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id = $1 AND sequence < $2 AND status <> 'completed'`,
                          [ids.runId, row.sequence],
                        )
                      ).rowCount
                    )
                      return 'waiting';
                    const ownerRow = (
                      await transaction.client.query(
                        `SELECT m.user_id,m.id AS membership_id FROM ${relation(transaction, 'tf_agent_runs')} r
          JOIN ${relation(transaction, 'tf_memberships')} m ON m.id=COALESCE(r.membership_id,r.sponsor_membership_id) AND m.removed_at IS NULL WHERE r.id=$1`,
                        [ids.runId],
                      )
                    ).rows[0];
                    if (!ownerRow) throw new AccessDenied();
                    const owner = z.object({ user_id: z.string(), membership_id: z.uuid() }).parse(ownerRow);
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`,
                      [ids.callId],
                    );
                    return {
                      kind: 'chat-tool' as const,
                      call: row.call,
                      actor: { kind: 'human' as const, userId: owner.user_id, membershipId: owner.membership_id },
                      agentId: run.agent_id,
                      taskId: binding?.task_id ?? null,
                      taskAssociated,
                    };
                  }
                  const recordCall = row.call as Extract<
                    FrameworkCall,
                    {
                      tool:
                        | 'schema.inspect'
                        | 'schema.status'
                        | 'rows.list'
                        | 'rows.summarize'
                        | 'rows.classify'
                        | 'rows.resolveReference'
                        | 'rows.reverse'
                        | 'rows.get';
                    }
                  >;
                  if (recordCall.tool !== 'schema.inspect' && recordCall.tool !== 'schema.status') {
                    await requireTablePermission(transaction, actor, recordCall.tableId, 'table.row.read');
                  } else if (!(await canAccessTable(transaction, actor, recordCall.tableId, 'table.schema.manage'))) {
                    await requireTablePermission(transaction, actor, recordCall.tableId, 'table.row.read');
                  }
                  const boundResourceRuntime: Options['runtime'] = {
                    ...runtime,
                    transaction: async (workspaceId, compatibility, operation) => {
                      if (
                        workspaceId !== ids.workspaceId ||
                        transaction.commonVersion < compatibility.minimum ||
                        transaction.commonVersion > compatibility.maximum
                      )
                        throw new Error('Incompatible resource transaction');
                      return operation(transaction);
                    },
                  };
                  const resources = { records: createAgentRecordTools(boundResourceRuntime) };
                  const registry = createToolRegistry(resources);
                  if (row.status === 'completed') {
                    if (recordCall.tool === 'schema.inspect' || recordCall.tool === 'schema.status')
                      await resources.records.status(ids.workspaceId, actor, recordCall.tableId);
                    return 'completed';
                  }
                  if (row.status === 'failed' || row.status === 'blocked') return row.status;
                  const predecessor = await transaction.client.query(
                    `SELECT 1 FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE run_id = $1 AND sequence < $2 AND status <> 'completed' AND NOT (status = 'failed' AND result = $3::jsonb) LIMIT 1`,
                    [ids.runId, row.sequence, JSON.stringify(recordConflict)],
                  );
                  if (!batch && !taskAssociated && predecessor.rowCount) return 'waiting';
                  if (recordCall.tool === 'rows.classify') {
                    const fetched = await resources.records.fetchRowsForClassification(
                      ids.workspaceId,
                      actor,
                      recordCall.tableId,
                      recordCall.expectedAppliedRevision,
                      { recordIds: recordCall.recordIds, limit: recordCall.limit },
                    );
                    if (Array.isArray(fetched)) {
                      await transaction.client.query(
                        `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status = 'waiting' WHERE id = $1`,
                        [ids.callId],
                      );
                      return {
                        kind: 'rows-classify' as const,
                        actor,
                        call: recordCall,
                        rows: fetched,
                        taskAssociated,
                      };
                    }
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status = 'completed', result = $2 WHERE id = $1`,
                      [ids.callId, JSON.stringify(toolResultSchema.parse(fetched))],
                    );
                    if (taskAssociated)
                      await transaction.client.query(
                        `INSERT INTO ${relation(transaction, 'tf_agent_task_action_receipts')} (call_id,status) VALUES ($1,'completed') ON CONFLICT DO NOTHING`,
                        [ids.callId],
                      );
                    await transaction.client.query(
                      `UPDATE ${relation(transaction, 'tf_agent_runs')} SET status = 'running' WHERE id = $1`,
                      [ids.runId],
                    );
                    return 'completed';
                  }
                  const result = await registry.invoke(
                    { workspaceId: ids.workspaceId, actor, callId: ids.callId },
                    recordCall,
                  );
                  await transaction.client.query(
                    `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status = 'completed', result = $2 WHERE id = $1`,
                    [ids.callId, JSON.stringify(toolResultSchema.parse(result ?? null))],
                  );
                  if (taskAssociated)
                    await transaction.client.query(
                      `INSERT INTO ${relation(transaction, 'tf_agent_task_action_receipts')} (call_id,status) VALUES ($1,'completed') ON CONFLICT DO NOTHING`,
                      [ids.callId],
                    );
                  await transaction.client.query(
                    `UPDATE ${relation(transaction, 'tf_agent_runs')} SET status = 'running' WHERE id = $1`,
                    [ids.runId],
                  );
                  return 'completed';
                };
                const binding = await taskRun(transaction, ids.runId);
                const persisted = callRowSchema
                  .optional()
                  .parse(
                    (
                      await transaction.client.query(
                        `SELECT * FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE id=$1 AND run_id=$2`,
                        [ids.callId, ids.runId],
                      )
                    ).rows[0],
                  );
                if (binding && persisted)
                  await requireInvestigationToolBoundary(
                    transaction,
                    { taskId: binding.task_id, generation: binding.generation },
                    persisted.call.tool,
                  );
                if (
                  binding &&
                  persisted &&
                  !isGitHubTaskCall(persisted.call) &&
                  ![
                    'tables.list',
                    'rows.list',
                    'rows.summarize',
                    'rows.classify',
                    'rows.resolveReference',
                    'rows.reverse',
                    'rows.get',
                    'schema.inspect',
                    'schema.status',
                    'skills.list',
                    'skills.read',
                    'coding.run',
                  ].includes(persisted.call.tool) &&
                  (await protectedSourceClosure(transaction, [{ kind: 'private-task', taskId: binding.task_id }])).some(
                    source => source.kind === 'github-personal',
                  )
                )
                  throw new AccessDenied();
                const owner = binding
                  ? await taskOutputAllowed(transaction, ids.workspaceId, ids.runId, persisted?.status !== 'completed')
                  : null;
                const sources =
                  owner && binding ? await taskMcpSources(transaction, owner, binding.task_id, ids.runId) : [];
                if (owner) await authorizeMcpSources({ transaction, actor: owner, sources });
                if (
                  persisted &&
                  !isMcpCall(persisted.call) &&
                  sources.some(source => String(source.kind) === 'mcp-integration') &&
                  (persisted.call.tool.startsWith('web.') ||
                    persisted.call.tool === 'api.request' ||
                    ((persisted.call.tool === 'knowledge.search' || persisted.call.tool === 'knowledge.retrieve') &&
                      knowledgeCallUsesQuery(persisted.call)) ||
                    persisted.call.tool.startsWith('slack.') ||
                    persisted.call.tool.startsWith('google.') ||
                    persisted.call.tool.startsWith('github.'))
                )
                  throw new AccessDenied();
                const result =
                  persisted && isMcpCall(persisted.call)
                    ? await executeCall()
                    : await withMcpSourceContext(transaction, sources, executeCall);
                if (typeof result === 'string') await work.settle(transaction);
                return result;
              },
              true,
              Boolean(batch),
            );
            if (typeof outcome === 'string')
              return z.enum(['completed', 'waiting', 'blocked', 'failed']).parse(outcome);
            if ('kind' in outcome && outcome.kind === 'chat-tool') {
              const result = await invokeAgentChatTool({
                runtime,
                chatTools: options.chatTools,
                telemetryRuntime: options.telemetryRuntime ?? 'task',
                workspaceId: ids.workspaceId,
                actor: outcome.actor,
                callId: ids.callId,
                agentId: outcome.agentId,
                taskId: outcome.taskId,
                call: outcome.call,
              });
              return await executionTransaction(ids, async transaction => {
                await lockAuthorization(transaction);
                const run = runRowSchema
                  .optional()
                  .parse(
                    (
                      await transaction.client.query(
                        `SELECT * FROM ${relation(transaction, 'tf_agent_runs')} WHERE id = $1 FOR UPDATE`,
                        [ids.runId],
                      )
                    ).rows[0],
                  );
                if (!run || !['ready', 'running', 'waiting'].includes(run.status)) throw new AccessDenied();
                const row = callRowSchema.parse(
                  (
                    await transaction.client.query(
                      `SELECT * FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE id = $1 AND run_id = $2 FOR UPDATE`,
                      [ids.callId, ids.runId],
                    )
                  ).rows[0],
                );
                if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed')
                  return row.status;
                await transaction.client.query(
                  `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status = 'completed', result = $2 WHERE id = $1`,
                  [ids.callId, JSON.stringify(toolResultSchema.parse(result ?? null))],
                );
                if (outcome.taskAssociated)
                  await transaction.client.query(
                    `INSERT INTO ${relation(transaction, 'tf_agent_task_action_receipts')} (call_id,status) VALUES ($1,'completed') ON CONFLICT DO NOTHING`,
                    [ids.callId],
                  );
                await transaction.client.query(
                  `UPDATE ${relation(transaction, 'tf_agent_runs')} SET status = 'running' WHERE id = $1`,
                  [ids.runId],
                );
                return 'completed';
              });
            }
            if ('kind' in outcome && outcome.kind === 'rows-classify') {
              const classified = await classifyTableRows({
                workspaceId: ids.workspaceId,
                rows: outcome.rows,
                question: outcome.call.question,
                labels: outcome.call.labels,
                criteria: outcome.call.criteria,
                minConfidence: outcome.call.minConfidence,
              });
              const result = agentRowClassificationResultSchema.parse({
                tableId: outcome.call.tableId,
                results: classified.results,
                fallbackUsed: classified.fallbackUsed,
              });
              return await executionTransaction(ids, async transaction => {
                await lockAuthorization(transaction);
                const run = runRowSchema
                  .optional()
                  .parse(
                    (
                      await transaction.client.query(
                        `SELECT * FROM ${relation(transaction, 'tf_agent_runs')} WHERE id = $1 FOR UPDATE`,
                        [ids.runId],
                      )
                    ).rows[0],
                  );
                if (!run || !['ready', 'running', 'waiting'].includes(run.status)) throw new AccessDenied();
                await requireTablePermission(transaction, outcome.actor, outcome.call.tableId, 'table.row.read');
                const row = callRowSchema.parse(
                  (
                    await transaction.client.query(
                      `SELECT * FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE id = $1 AND run_id = $2 FOR UPDATE`,
                      [ids.callId, ids.runId],
                    )
                  ).rows[0],
                );
                if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed')
                  return row.status;
                await transaction.client.query(
                  `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status = 'completed', result = $2 WHERE id = $1`,
                  [ids.callId, JSON.stringify(toolResultSchema.parse(result))],
                );
                if (outcome.taskAssociated)
                  await transaction.client.query(
                    `INSERT INTO ${relation(transaction, 'tf_agent_task_action_receipts')} (call_id,status) VALUES ($1,'completed') ON CONFLICT DO NOTHING`,
                    [ids.callId],
                  );
                await transaction.client.query(
                  `UPDATE ${relation(transaction, 'tf_agent_runs')} SET status = 'running' WHERE id = $1`,
                  [ids.runId],
                );
                return 'completed';
              });
            }
            if (isGitHubTaskCall(outcome.call)) {
              if (
                !options.github ||
                !('taskId' in outcome) ||
                !('generation' in outcome) ||
                outcome.actor.kind !== 'human'
              )
                throw new AccessDenied();
              const guarded: Runtime = {
                transaction: (workspaceId, range, action) =>
                  withAuthorizationUpgrade(mode =>
                    deferRemoteSourceChecks(() =>
                      runtime.transaction(workspaceId, range, async tx => {
                        if (workspaceId !== ids.workspaceId) throw new AccessDenied();
                        await lockAuthorization(tx, mode);
                        const binding = await taskRun(tx, ids.runId);
                        if (!binding) throw new AccessDenied();
                        await lockTask(tx, binding.task_id);
                        await taskOutputAllowed(tx, workspaceId, ids.runId, true);
                        await resolveRunProcedures(tx, ids.runId);
                        if (!(await work.live(tx))) throw new TaskWorkFenced();
                        flushDeferredRemoteSourceChecks();
                        return action(tx);
                      }),
                    ),
                  ),
              };
              const response = await options.github(guarded).execute({
                workspaceId: ids.workspaceId,
                actor: outcome.actor,
                taskId: outcome.taskId,
                generation: outcome.generation,
                callId: ids.callId,
                call: outcome.call,
              });
              const status =
                response.state === 'waiting-approval' ||
                response.state === 'unresolved' ||
                response.state === 'tool-limit'
                  ? 'waiting'
                  : 'completed';
              const handoff =
                response.state === 'tool-limit'
                  ? githubTaskHandoffs['tool-limit']
                  : response.state === 'selection-required' && response.provider === 'github-investigation'
                    ? githubTaskHandoffs['selection-required']
                    : null;
              await executionTransaction(ids, async tx => {
                const owner = await taskOutputAllowed(tx, ids.workspaceId, ids.runId, true);
                await requireTaskResultSources(tx, owner, response.sources, ids.runId, { execute: true });
                flushDeferredRemoteSourceChecks();
                await tx.client.query(
                  `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status=$2,result=$3 WHERE id=$1 AND status='waiting'`,
                  [ids.callId, status, JSON.stringify(response)],
                );
                await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_runs')} SET status=$2 WHERE id=$1`, [
                  ids.runId,
                  status === 'waiting' ? 'waiting' : 'running',
                ]);
                if (handoff) {
                  await tx.client.query(
                    `UPDATE ${relation(tx, 'tf_agent_tasks')} SET status=$2,pause_reason=$3 WHERE id=$1`,
                    [outcome.taskId, handoff.status, response.state === 'tool-limit' ? 'limit.toolCalls' : null],
                  );
                  await tx.client.query(
                    `INSERT INTO ${relation(tx, 'tf_agent_task_messages')} (task_id,sequence,generation,role,text,sources) SELECT $1,COALESCE(max(sequence)+1,0),$2,'agent',$3,'[]'::jsonb FROM ${relation(tx, 'tf_agent_task_messages')} WHERE task_id=$1`,
                    [outcome.taskId, outcome.generation, handoff.text],
                  );
                }
              });
              return status;
            }
            if (
              outcome.call.tool === 'mcp.call' ||
              outcome.call.tool === 'mcp.search' ||
              outcome.call.tool === 'mcp.describe'
            ) {
              if (!options.mcp || !('taskId' in outcome) || outcome.actor.kind !== 'human') throw new AccessDenied();
              const guarded: Runtime = {
                transaction: (workspaceId, range, action) =>
                  deferRemoteSourceChecks(() =>
                    runtime.transaction(workspaceId, range, async tx => {
                      if (workspaceId !== ids.workspaceId) throw new AccessDenied();
                      await lockAuthorization(tx);
                      const binding = await taskRun(tx, ids.runId);
                      if (!binding) throw new AccessDenied();
                      await lockTask(tx, binding.task_id);
                      await taskOutputAllowed(tx, workspaceId, ids.runId, true);
                      await resolveRunProcedures(tx, ids.runId);
                      if (!(await work.live(tx))) throw new TaskWorkFenced();
                      flushDeferredRemoteSourceChecks();
                      return action(tx);
                    }),
                  ),
              };
              const response = await options.mcp(guarded).execute(
                {
                  workspaceId: ids.workspaceId,
                  actor: outcome.actor,
                  origin: { kind: 'named-task', taskId: outcome.taskId, stepId: ids.callId },
                },
                ids.callId,
                outcome.call,
              );
              const status = response.result.kind === 'waiting' ? 'waiting' : 'completed';
              await executionTransaction(ids, async tx => {
                await taskOutputAllowed(tx, ids.workspaceId, ids.runId, true);
                await tx.client.query(
                  `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status=$2,result=$3 WHERE id=$1 AND status='waiting'`,
                  [ids.callId, status, JSON.stringify(toolResultSchema.parse(response.result))],
                );
                await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_runs')} SET status=$2 WHERE id=$1`, [
                  ids.runId,
                  status === 'waiting' ? 'waiting' : 'running',
                ]);
                if (status === 'completed')
                  await tx.client.query(
                    `INSERT INTO ${relation(tx, 'tf_agent_task_action_receipts')} (call_id,status) VALUES ($1,'completed') ON CONFLICT DO NOTHING`,
                    [ids.callId],
                  );
              });
              return status;
            }
            if (outcome.call.tool === 'api.request') {
              if (!('apiCall' in outcome) || outcome.actor.kind !== 'human') throw new AccessDenied();
              denyMcpEgress();
              const history = await executionTransaction(ids, async tx => {
                await taskOutputAllowed(tx, ids.workspaceId, ids.runId, true);
                return (
                  await tx.client.query(
                    `SELECT call,result FROM ${relation(tx, 'tf_agent_tool_calls')} WHERE run_id=$1 AND call->>'tool'='api.request' AND status='completed' AND sequence<(SELECT sequence FROM ${relation(tx, 'tf_agent_tool_calls')} WHERE id=$2) ORDER BY sequence`,
                    [ids.runId, ids.callId],
                  )
                ).rows;
              });
              const guard = createApiCallGuard(
                history.map(row => row.call),
                history.map(row => ({ call: row.call, output: row.result })),
              );
              if (guard.stoppingReply) {
                await executionTransaction(ids, tx =>
                  tx.client.query(
                    `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status='blocked',result=NULL WHERE id=$1 AND status='waiting'`,
                    [ids.callId],
                  ),
                );
                return 'blocked';
              }
              const origin = { kind: 'task' as const, taskId: outcome.apiCall.taskId, runId: ids.runId };
              const membershipId = outcome.actor.membershipId;
              const access = options.taskSecrets;
              const held = access?.held?.({ workspaceId: ids.workspaceId, actor: outcome.actor, origin });
              const reach = { secrets: held, privateHosts: access?.privateHosts };
              const task = { workspaceId: ids.workspaceId, taskId: origin.taskId, callId: ids.callId };
              const files = taskFileLinks
                ? {
                    files: {
                      save: async (file: Parameters<typeof keepTaskApiFile>[2]) =>
                        (await keepTaskApiFile(taskFileLinks, task, file)) ? { source: ids.callId } : null,
                    },
                  }
                : {};
              let response: unknown;
              if (guard.refused(outcome.call))
                response = {
                  status: 'failed',
                  code: 'address-denied',
                  message: apiRefusedReply,
                };
              else if (isOwnServiceUrl(outcome.call.url, ownServiceDomains())) response = ownServiceRefusal;
              else if (readMethods.has(outcome.call.method))
                response = await sendApiCall(outcome.call, {
                  workspaceId: ids.workspaceId,
                  calls: apiCallLedger(runtime, { workspaceId: ids.workspaceId, membershipId, origin }),
                  ...files,
                  ...reach,
                });
              else {
                const proposed = await proposeApiCall(runtime, {
                  workspaceId: ids.workspaceId,
                  membershipId,
                  origin,
                  callId: ids.callId,
                  call: outcome.call,
                  ...reach,
                });
                if ('provider' in proposed) {
                  const resumed = await resumeApiCall(runtime, ids.workspaceId, ids.callId, {
                    ...files,
                    ...reach,
                    withoutAsking: true,
                  });
                  response = resumed.state === 'waiting' ? proposed : resumed.result;
                } else response = proposed;
              }
              const status = apiCallWaitingSchema.safeParse(response).success ? 'waiting' : 'completed';
              await executionTransaction(ids, async tx => {
                await taskOutputAllowed(tx, ids.workspaceId, ids.runId, true);
                await tx.client.query(
                  `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status=$2,result=$3 WHERE id=$1 AND status='waiting'`,
                  [ids.callId, status, JSON.stringify(toolResultSchema.parse(response))],
                );
                await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_runs')} SET status=$2 WHERE id=$1`, [
                  ids.runId,
                  status === 'waiting' ? 'waiting' : 'running',
                ]);
              });
              return status;
            }
            if (outcome.call.tool === 'secrets.request' || outcome.call.tool === 'secrets.list') {
              if (!('secretTask' in outcome) || outcome.actor.kind !== 'human') throw new AccessDenied();
              const call = outcome.call;
              const membershipId = outcome.actor.membershipId;
              const origin = { kind: 'task' as const, taskId: outcome.secretTask.taskId, runId: ids.runId };
              const tools = options.taskSecrets?.tools;
              return executionTransaction(ids, async tx => {
                await taskOutputAllowed(tx, ids.workspaceId, ids.runId, true);
                let result: unknown;
                let status: 'completed' | 'waiting' = 'completed';
                if (!tools?.enabled())
                  result = {
                    error: 'secrets-unavailable',
                    instruction:
                      'Secrets are turned off in this workspace. Tell the owner, and do not ask for the secret in a message.',
                  };
                else if (call.tool === 'secrets.list') result = await tools.list(tx, membershipId, origin);
                else {
                  const answered = await tools.outcome(tx, ids.workspaceId, ids.callId);
                  if (answered?.status === 'waiting') return 'waiting';
                  if (answered) result = answered;
                  else {
                    const prepared = tools.prepare(call);
                    if (!prepared.ok) result = prepared.result;
                    else {
                      result = await tools.create(tx, {
                        id: ids.callId,
                        membershipId,
                        origin,
                        request: prepared.request,
                      });
                      status = 'waiting';
                    }
                  }
                }
                await tx.client.query(
                  `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status=$2,result=$3 WHERE id=$1 AND status='waiting'`,
                  [ids.callId, status, JSON.stringify(toolResultSchema.parse(result))],
                );
                await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_runs')} SET status=$2 WHERE id=$1`, [
                  ids.runId,
                  status === 'waiting' ? 'waiting' : 'running',
                ]);
                return status;
              });
            }
            if (
              outcome.call.tool === 'browser.act' ||
              outcome.call.tool === 'browser.handoff' ||
              outcome.call.tool === 'browser.signIn' ||
              outcome.call.tool === 'browser.upload'
            ) {
              if (!('browserTask' in outcome) || outcome.actor.kind !== 'human') throw new AccessDenied();
              return runTaskBrowser(ids, outcome.call, outcome.actor, outcome.browserTask);
            }
            if (outcome.call.tool === 'coding.run') {
              if (!('codingTask' in outcome) || !options.codingRuns || outcome.actor.kind !== 'human')
                throw new AccessDenied();
              const result = await options.codingRuns.run({
                workspaceId: ids.workspaceId,
                taskId: outcome.codingTask.taskId,
                generation: outcome.codingTask.generation,
                runId: ids.runId,
                callId: ids.callId,
                actor: outcome.actor,
                call: outcome.call,
              });
              if ('kind' in result) return 'waiting' as const;
              await settleTaskCodingRun(runtime, {
                workspaceId: ids.workspaceId,
                taskId: outcome.codingTask.taskId,
                runId: ids.runId,
                callId: ids.callId,
                result,
              });
              return 'completed' as const;
            }
            if (outcome.call.tool === 'images.generate') {
              const call = outcome.call,
                actor = outcome.actor;
              const billing = 'images' in outcome ? outcome.images : undefined;
              if (!options.images || actor.kind !== 'human' || !billing) throw new AccessDenied();
              const images = options.images;
              const transaction = <T>(operation: (tx: Transaction) => Promise<T>) =>
                runtime.transaction(ids.workspaceId, agentCompatibility, async tx => {
                  await lockAuthorization(tx);
                  await requireExternalRun(tx, ids.workspaceId, ids.runId, options.externalGuard);
                  if (!(await work.live(tx))) throw new AccessDenied();
                  return operation(tx);
                });
              const ledger = <T>(operation: (tx: Transaction) => Promise<T>) =>
                runtime.transaction(ids.workspaceId, agentCompatibility, operation);
              const chosen = await transaction(async tx => images.choose(tx, ids.runId));
              const live = new AbortController();
              let beating = false;
              const heartbeat = setInterval(() => {
                if (beating || live.signal.aborted) return;
                beating = true;
                transaction(async () => {})
                  .catch(error => {
                    if (error instanceof AccessDenied) live.abort(error);
                  })
                  .finally(() => {
                    beating = false;
                  });
              }, imageHeartbeatMs);
              heartbeat.unref?.();
              const result = await generateImageOutputs(
                { files: images.files, transaction, ledger },
                {
                  workspaceId: ids.workspaceId,
                  actor,
                  autonomous: true,
                  origin: { kind: 'run', runId: ids.runId },
                  model: chosen.model,
                  generate: chosen.generate,
                  credits: {
                    flowId: billing.flowId,
                    activity: 'agent',
                    agentId: billing.agentId,
                    allowanceCredits: billing.allowanceCredits,
                  },
                  signal: live.signal,
                },
                call,
              ).finally(() => clearInterval(heartbeat));
              return transaction(async tx => {
                await tx.client.query(
                  `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status='completed',result=$2 WHERE id=$1 AND status='waiting'`,
                  [ids.callId, JSON.stringify(toolResultSchema.parse(result))],
                );
                await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_runs')} SET status='running' WHERE id=$1`, [
                  ids.runId,
                ]);
                if (work.reserved)
                  await tx.client.query(
                    `INSERT INTO ${relation(tx, 'tf_agent_task_action_receipts')} (call_id,status) VALUES ($1,'completed') ON CONFLICT DO NOTHING`,
                    [ids.callId],
                  );
                return 'completed' as const;
              });
            }
            if (outcome.call.tool === 'skills.execute' || outcome.call.tool === 'skills.files.read') {
              const call = outcome.call,
                actor = outcome.actor;
              if (!options.skills || actor.kind !== 'human') throw new AccessDenied();
              const guarded: Runtime = {
                transaction: (workspaceId, range, operation) =>
                  withAuthorizationUpgrade(mode =>
                    deferRemoteSourceChecks(() =>
                      runtime.transaction(workspaceId, range, async tx => {
                        if (workspaceId !== ids.workspaceId) throw new AccessDenied();
                        await lockAuthorization(tx, mode);
                        await requireExternalRun(tx, workspaceId, ids.runId, options.externalGuard);
                        const pinned = await resolveRunProcedures(tx, ids.runId);
                        const official =
                          call.tool === 'skills.execute' && !isWorkspaceSkillId(call.skillId)
                            ? readOfficialSkillEntry(call.skillId)
                            : undefined;
                        const officialAllowed = Boolean(
                          official && (call.revision === official.digest || call.revision === official.revision),
                        );
                        if (
                          !officialAllowed &&
                          !pinned.some(skill => skill.id === call.skillId && skill.revision === call.revision)
                        )
                          throw new AccessDenied();
                        const binding = await taskRun(tx, ids.runId);
                        if (binding) await taskOutputAllowed(tx, workspaceId, ids.runId, true);
                        if (!(await work.live(tx))) throw new TaskWorkFenced();
                        const persisted = await tx.client.query(
                          `SELECT 1 FROM ${relation(tx, 'tf_agent_tool_calls')} c JOIN ${relation(tx, 'tf_agent_runs')} r ON r.id=c.run_id
            JOIN ${relation(tx, 'tf_agent_definitions')} d ON d.agent_id=r.agent_id AND d.revision=r.definition_revision
            WHERE c.id=$1 AND c.run_id=$2 AND c.call=$3::jsonb AND c.status='waiting' AND d.definition->'tools' ? $4`,
                          [ids.callId, ids.runId, JSON.stringify(call), call.tool],
                        );
                        if (!persisted.rowCount) throw new AccessDenied();
                        flushDeferredRemoteSourceChecks();
                        return operation(tx);
                      }),
                    ),
                  ),
              };
              const sources = await guarded.transaction(ids.workspaceId, agentCompatibility, async tx => {
                const binding = await taskRun(tx, ids.runId);
                if (binding) return [{ kind: 'private-task' as const, taskId: binding.task_id }];
                const rows = (
                  await tx.client.query(
                    `SELECT c.call,c.result,s.sources FROM ${relation(tx, 'tf_agent_tool_calls')} c LEFT JOIN ${relation(tx, 'tf_slack_tool_sources')} s ON s.call_id=c.id WHERE c.run_id=$1 AND c.status='completed' ORDER BY c.sequence`,
                    [ids.runId],
                  )
                ).rows;
                const sources: SourceDependency[] = [];
                for (const row of rows) {
                  const previous = frameworkCallSchema.parse(row.call);
                  sources.push(
                    ...sourceDependenciesSchema.parse(row.sources ?? []),
                    ...(await resultSources(tx, previous, row.result, undefined, { runId: ids.runId })),
                  );
                }
                return sourceDependenciesSchema.parse(sources);
              });
              const context = {
                workspaceId: ids.workspaceId,
                actor,
                callId: ids.callId,
                scope: { kind: 'run' as const, id: ids.runId },
                sources,
              };
              const service = options.skills(guarded);
              const result =
                call.tool === 'skills.execute'
                  ? await service.execute(context, call)
                  : await service.readFile(context, call);
              return guarded.transaction(ids.workspaceId, agentCompatibility, async tx => {
                await tx.client.query(
                  `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status='completed',result=$2 WHERE id=$1`,
                  [ids.callId, JSON.stringify(toolResultSchema.parse(result))],
                );
                await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_runs')} SET status='running' WHERE id=$1`, [
                  ids.runId,
                ]);
                if (work.reserved)
                  await tx.client.query(
                    `INSERT INTO ${relation(tx, 'tf_agent_task_action_receipts')} (call_id,status) VALUES ($1,'completed') ON CONFLICT DO NOTHING`,
                    [ids.callId],
                  );
                return 'completed' as const;
              });
            }
            if (
              outcome.call.tool === 'knowledge.search' ||
              outcome.call.tool === 'knowledge.read' ||
              outcome.call.tool === 'knowledge.retrieve'
            ) {
              const call = outcome.call,
                owner = outcome.actor;
              const knowledge = 'knowledge' in outcome ? outcome.knowledge : undefined;
              if (owner.kind !== 'human' || !knowledge) throw new AccessDenied();
              const guarded: Runtime = {
                transaction: (workspaceId, range, action) =>
                  deferRemoteSourceChecks(() =>
                    runtime.transaction(workspaceId, range, async tx => {
                      if (workspaceId !== ids.workspaceId) throw new AccessDenied();
                      await lockAuthorization(tx);
                      const binding = await taskRun(tx, ids.runId);
                      if (!binding || binding.task_id !== knowledge.taskId) throw new AccessDenied();
                      await taskOutputAllowed(tx, workspaceId, ids.runId, true);
                      if (!(await work.live(tx))) throw new TaskWorkFenced();
                      flushDeferredRemoteSourceChecks();
                      return action(tx);
                    }),
                  ),
              };
              let output: {
                result: Record<string, unknown>;
                sources: z.infer<typeof knowledgeToolResultSchema>['sources'];
              };
              if (!options.knowledge) output = { result: knowledgeToolsUnavailable, sources: [] };
              else if (knowledge.exhausted)
                output = {
                  result: {
                    ...knowledgeToolsUnavailable,
                    instruction:
                      'The task credit limit is reached, so knowledge search did not run. Report the limit; do not invent knowledge evidence.',
                  },
                  sources: [],
                };
              else
                try {
                  output = await invokeBoundedKnowledge(
                    guarded,
                    options.knowledge,
                    ids.workspaceId,
                    owner,
                    call,
                    {
                      commandId: ids.callId,
                      runId: ids.runId,
                      deadlineAt: Math.min(Date.now() + 90_000, work.deadlineAt ?? Infinity),
                    },
                    runtime,
                  );
                } catch (error) {
                  if (error instanceof AccessDenied) throw error;
                  output = { result: knowledgeToolsUnavailable, sources: [] };
                }
              const result = knowledgeToolResultSchema.parse({ ...output.result, sources: output.sources });
              await executionTransaction(ids, async tx => {
                const current = await taskOutputAllowed(tx, ids.workspaceId, ids.runId, true);
                await requireDraftSources(tx, current, result.sources, new Set(), ids.runId);
                flushDeferredRemoteSourceChecks();
                await tx.client.query(
                  `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status='completed',result=$2 WHERE id=$1 AND status='waiting'`,
                  [ids.callId, JSON.stringify(result)],
                );
                await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_runs')} SET status='running' WHERE id=$1`, [
                  ids.runId,
                ]);
                await tx.client.query(
                  `INSERT INTO ${relation(tx, 'tf_agent_task_action_receipts')} (call_id,status) VALUES ($1,'completed') ON CONFLICT DO NOTHING`,
                  [ids.callId],
                );
              });
              return 'completed';
            }
            if (
              outcome.call.tool === 'slack.message.send' ||
              outcome.call.tool === 'slack.thread.reply' ||
              outcome.call.tool === 'slack.reaction.add'
            ) {
              if (!options.slack) throw new AccessDenied();
              const guarded: Runtime = {
                transaction: (workspaceId, range, action) =>
                  deferRemoteSourceChecks(() =>
                    runtime.transaction(workspaceId, range, async tx => {
                      if (workspaceId !== ids.workspaceId) throw new AccessDenied();
                      await lockAuthorization(tx);
                      const binding = await taskRun(tx, ids.runId);
                      if (binding) await lockTask(tx, binding.task_id);
                      await requireExternalRun(tx, workspaceId, ids.runId, options.externalGuard);
                      await resolveRunProcedures(tx, ids.runId);
                      if (await taskRun(tx, ids.runId)) await taskOutputAllowed(tx, workspaceId, ids.runId, true);
                      flushDeferredRemoteSourceChecks();
                      return action(tx);
                    }),
                  ),
              };
              const service = options.slack(guarded);
              const result = await service.execute(
                ids.workspaceId,
                ids.runId,
                ids.callId,
                outcome.call,
                work.reserved
                  ? async tx => {
                      if (!(await work.live(tx))) throw new AccessDenied();
                    }
                  : undefined,
              );
              const status =
                result.status === 'sent'
                  ? 'completed'
                  : ['pending', 'approved', 'retry', 'sending'].includes(result.status)
                    ? 'waiting'
                    : 'failed';
              await executionTransaction(ids, async tx => {
                await tx.client.query(
                  `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status=$2,result=$3 WHERE id=$1 AND status='waiting'`,
                  [ids.callId, status, JSON.stringify(result)],
                );
                await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_runs')} SET status=$2 WHERE id=$1`, [
                  ids.runId,
                  status === 'waiting' ? 'waiting' : 'running',
                ]);
                if (work.reserved && status !== 'waiting')
                  await tx.client.query(
                    `INSERT INTO ${relation(tx, 'tf_agent_task_action_receipts')} (call_id,status) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
                    [ids.callId, status === 'completed' ? 'completed' : 'failed'],
                  );
              });
              try {
                await service.notify(ids.workspaceId, ids.callId);
              } catch {}
              return status;
            }
            if (outcome.call.tool !== 'github.issue.read') {
              const owner = outcome.actor;
              if (owner.kind !== 'human') throw new AccessDenied();
              const guarded: Runtime = {
                transaction: (workspaceId, range, action) =>
                  runtime.transaction(workspaceId, range, async tx => {
                    if (workspaceId !== ids.workspaceId) throw new AccessDenied();
                    await lockAuthorization(tx);
                    await requireExternalRun(tx, workspaceId, ids.runId, options.externalGuard);
                    const current = await requireGoogleAgentOwner(tx, ids.runId);
                    if (current.userId !== owner.userId || current.membershipId !== owner.membershipId)
                      throw new AccessDenied();
                    await resolveRunProcedures(tx, ids.runId);
                    const persisted = await tx.client.query(
                      `SELECT 1 FROM ${relation(tx, 'tf_agent_tool_calls')} c JOIN ${relation(tx, 'tf_agent_runs')} r ON r.id=c.run_id JOIN ${relation(tx, 'tf_agent_definitions')} d ON d.agent_id=r.agent_id AND d.revision=r.definition_revision WHERE c.id=$1 AND c.run_id=$2 AND c.call=$3::jsonb AND c.status IN ('waiting','completed') AND d.definition->'tools' ? $4 AND ($5::boolean OR NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_tool_calls')} p WHERE p.run_id=c.run_id AND p.sequence<c.sequence AND p.status<>'completed'))`,
                      [ids.callId, ids.runId, JSON.stringify(outcome.call), outcome.call.tool, Boolean(batch)],
                    );
                    if (!persisted.rowCount) throw new AccessDenied();
                    await options.internalActivity?.(tx, ids);
                    return action(tx);
                  }),
              };
              const googleConnection = await guarded.transaction(ids.workspaceId, agentCompatibility, async tx => {
                const row = (
                  await tx.client.query(
                    `SELECT d.definition FROM ${relation(tx, 'tf_agent_runs')} r JOIN ${relation(tx, 'tf_agent_definitions')} d ON d.agent_id=r.agent_id AND d.revision=r.definition_revision WHERE r.id=$1`,
                    [ids.runId],
                  )
                ).rows[0] as { definition?: unknown } | undefined;
                const parsed = agentDefinitionSchema.safeParse(row?.definition);
                return parsed.success ? parsed.data.defaults?.googleConnection : undefined;
              });
              const result = await invokeGoogleTool(
                guarded,
                options.google,
                { workspaceId: ids.workspaceId, actor: owner, callId: ids.callId, googleConnection, task: true },
                outcome.call,
              );
              return await guarded.transaction(ids.workspaceId, agentCompatibility, async tx => {
                const status = 'error' in result ? 'failed' : 'completed';
                await tx.client.query(
                  `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status=$3, result=$2 WHERE id=$1 AND status='waiting'`,
                  [ids.callId, JSON.stringify(result), status],
                );
                await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_runs')} SET status='running' WHERE id=$1`, [
                  ids.runId,
                ]);
                await options.internalActivity?.(tx, ids);
                return status;
              });
            }
            const issueCall = outcome.call;
            if (!options.integrations) throw new IntegrationError('provider-failed');
            const guarded: Runtime = {
              transaction: (workspaceId, range, action) =>
                runtime.transaction(workspaceId, range, async tx => {
                  if (workspaceId !== ids.workspaceId) throw new AccessDenied();
                  await lockAuthorization(tx);
                  await requireExternalRun(tx, workspaceId, ids.runId, options.externalGuard);
                  return action(tx);
                }),
            };
            const integrations = options.externalGuard
              ? createIntegrationService({ runtime: guarded, keyring: integrationCredentialKeyring() })
              : options.integrations;
            let result;
            try {
              result = await integrations.readIssue(ids.workspaceId, outcome.actor, {
                requestId: ids.callId,
                integrationId: outcome.call.integrationId,
                sourceId: outcome.call.sourceId,
                issueNumber: outcome.call.issueNumber,
              });
            } catch (error) {
              if (
                error instanceof IntegrationError &&
                (error.code === 'in-progress' || error.code === 'provider-retryable')
              )
                return 'waiting';
              throw error;
            }
            return await executionTransaction(ids, async transaction => {
              await lockAuthorization(transaction);
              const run = runRowSchema
                .optional()
                .parse(
                  (
                    await transaction.client.query(
                      `SELECT * FROM ${relation(transaction, 'tf_agent_runs')} WHERE id = $1 FOR UPDATE`,
                      [ids.runId],
                    )
                  ).rows[0],
                );
              if (!run || !['ready', 'running', 'waiting'].includes(run.status)) throw new AccessDenied();
              await requireIssueAccess(transaction, outcome.actor, issueCall);
              await requireExternalRun(transaction, ids.workspaceId, ids.runId, options.externalGuard);
              await resolveRunProcedures(transaction, ids.runId);
              const row = callRowSchema.parse(
                (
                  await transaction.client.query(
                    `SELECT * FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE id = $1 AND run_id = $2 FOR UPDATE`,
                    [ids.callId, ids.runId],
                  )
                ).rows[0],
              );
              if (row.status === 'completed' || row.status === 'blocked' || row.status === 'failed') return row.status;
              await transaction.client.query(
                `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status = 'completed', result = $2 WHERE id = $1`,
                [ids.callId, JSON.stringify(toolResultSchema.parse(result))],
              );
              await transaction.client.query(
                `UPDATE ${relation(transaction, 'tf_agent_runs')} SET status = 'running' WHERE id = $1`,
                [ids.runId],
              );
              return 'completed';
            });
          } catch (error) {
            if (error instanceof TaskApprovalError && error.code === 'approval-required') return 'waiting';
            if (error instanceof TaskWorkFenced) return 'waiting';
            if (
              !(error instanceof TaskApprovalError) &&
              !(error instanceof AccessDenied) &&
              !(error instanceof GoogleLifecycleError) &&
              !(error instanceof GoogleOperationError) &&
              !(error instanceof GoogleWorkspaceError) &&
              !(error instanceof TableError) &&
              !(error instanceof IntegrationError) &&
              !(error instanceof z.ZodError) &&
              !(error instanceof TableValidationError) &&
              !(error instanceof GenerationError) &&
              !(error instanceof WorkspaceMemberError) &&
              !(error instanceof DecisionUnavailableError) &&
              !(error instanceof TaskTableError)
            )
              throw executionUnavailable(error);
            const status = error instanceof AccessDenied ? 'blocked' : 'failed';
            if (failed) failed(errorType(error));
            else
              log('error', 'tool', 'call_failed', {
                runtime: options.telemetryRuntime ?? 'agent',
                operation: 'agent.tool',
                outcome: status === 'blocked' ? 'blocked' : 'error',
                'error.type': errorType(error),
              });
            await executionTransaction(ids, async transaction => {
              await lockAuthorization(transaction);
              const task = await taskRun(transaction, ids.runId);
              const tool = (
                await transaction.client.query(
                  `SELECT call->>'tool' AS tool FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE id = $1 AND run_id = $2`,
                  [ids.callId, ids.runId],
                )
              ).rows[0]?.tool;
              const conflict =
                !task &&
                (tool === 'rows.update' || tool === 'rows.delete') &&
                error instanceof GenerationError &&
                error.code === 'stale-record'
                  ? recordConflict
                  : null;
              const deletion =
                error instanceof TaskApprovalError && error.code === 'deletion-needs-approval'
                  ? deletionNeedsApproval
                  : null;
              const memberError = error instanceof WorkspaceMemberError ? { code: error.code } : null;
              const taskRefusal = error instanceof TaskTableError ? taskTableRefusal(error) : null;
              const decisionError = error instanceof DecisionUnavailableError ? { code: error.code } : null;
              await transaction.client.query(
                `UPDATE ${relation(transaction, 'tf_agent_tool_calls')} SET status = $3, result = $4 WHERE id = $1 AND run_id = $2 AND status <> 'completed'`,
                [
                  ids.callId,
                  ids.runId,
                  status,
                  JSON.stringify(
                    conflict ??
                      deletion ??
                      taskRefusal ??
                      memberError ??
                      decisionError ??
                      googleToolError(error) ?? { code: status === 'blocked' ? 'access-denied' : 'tool-failed' },
                  ),
                ],
              );
              if (task)
                await transaction.client.query(
                  `INSERT INTO ${relation(transaction, 'tf_agent_task_action_receipts')} (call_id,status) SELECT id,'failed' FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE id=$1 AND run_id=$2 AND status<>'completed' ON CONFLICT DO NOTHING`,
                  [ids.callId, ids.runId],
                );
            });
            return status;
          }
        },
      ),
    );
  }

  async function executeBatch(input: readonly ExecutionIds[]): Promise<ExecutionStatus[]> {
    const ids = z.array(executionIdsSchema).min(2).max(8).parse(input);
    const first = ids[0];
    if (!first) throw new AccessDenied();
    const { workspaceId, runId } = first;
    if (
      ids.some(item => item.workspaceId !== workspaceId || item.runId !== runId) ||
      new Set(ids.map(item => item.callId)).size !== ids.length
    )
      throw new AccessDenied();
    const admitted = await runtime.transaction(workspaceId, agentCompatibility, async tx => {
      await lockAuthorization(tx);
      await tx.client.query(`SELECT id FROM ${relation(tx, 'tf_agent_runs')} WHERE id=$1 FOR UPDATE`, [runId]);
      const rows = callRowSchema
        .array()
        .parse(
          (
            await tx.client.query(
              `SELECT * FROM ${relation(tx, 'tf_agent_tool_calls')} WHERE run_id=$1 AND id=ANY($2::uuid[]) ORDER BY sequence`,
              [runId, ids.map(item => item.callId)],
            )
          ).rows,
        );
      if (rows.length !== ids.length || rows.some(row => !readOnlyCall(row.call))) throw new AccessDenied();
      const binding = await taskRun(tx, runId);
      if (!binding) return { activity: null, api: rows.some(row => row.call.tool === 'api.request') };
      await lockTask(tx, binding.task_id);
      if (await activeTaskWork(tx, binding.task_id)) return null;
      for (const row of rows) if (!(await admitTaskCall(tx, binding.task_id, row.id))) return null;
      const activity = await reserveTaskWork(tx, binding.task_id, 'tool');
      return activity ? { activity, api: rows.some(row => row.call.tool === 'api.request') } : null;
    });
    if (!admitted) return ids.map(() => 'waiting');
    return withRemoteSourceCheckMemo(() =>
      withTaskWork(
        operation => executionTransaction(first, operation),
        async work => {
          const pending = ids.entries();
          const statuses: ExecutionStatus[] = [];
          let blocked = false;
          await work.admit(admitted.activity ?? 'legacy');
          const run = async () => {
            for (const [index, item] of pending) {
              if (blocked) return;
              const status = await execute(item, { work });
              statuses[index] = status;
              if (status === 'blocked') blocked = true;
            }
          };
          const settled = await Promise.allSettled(admitted.api ? [run()] : [run(), run()]);
          for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
          if (blocked) {
            const unstarted = ids.filter((_item, index) => !statuses[index]);
            if (unstarted.length)
              await runtime.transaction(workspaceId, agentCompatibility, tx =>
                tx.client.query(
                  `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status='blocked',result=CASE WHEN $3 THEN NULL ELSE '{"code":"access-denied"}'::jsonb END WHERE run_id=$1 AND id=ANY($2::uuid[]) AND status='pending'`,
                  [runId, unstarted.map(item => item.callId), admitted.api],
                ),
              );
          }
          return ids.map((_item, index) => statuses[index] ?? 'blocked');
        },
      ),
    );
  }

  async function readResult(input: ExecutionIds, human: HumanActor) {
    const ids = executionIdsSchema.parse(input);
    return runtime.transaction(ids.workspaceId, agentCompatibility, async transaction => {
      await lockAuthorization(transaction);
      await currentMember(transaction, human);
      await requireHumanRun(transaction, ids.runId);
      await requireExternalRun(transaction, ids.workspaceId, ids.runId, options.externalGuard);
      const run = runRowSchema
        .optional()
        .parse(
          (
            await transaction.client.query(`SELECT * FROM ${relation(transaction, 'tf_agent_runs')} WHERE id = $1`, [
              ids.runId,
            ])
          ).rows[0],
        );
      if (!run) throw new AccessDenied();
      await requireAgentRunHistory(transaction, human, ids.runId);
      const row = callRowSchema
        .optional()
        .parse(
          (
            await transaction.client.query(
              `SELECT * FROM ${relation(transaction, 'tf_agent_tool_calls')} WHERE id = $1 AND run_id = $2`,
              [ids.callId, ids.runId],
            )
          ).rows[0],
        );
      if (!row) throw new AccessDenied();
      if (await taskRun(transaction, ids.runId))
        await taskOutputAllowed(transaction, ids.workspaceId, ids.runId, false);
      await resolveRunProcedures(transaction, ids.runId);
      if (isGitHubTaskCall(row.call)) {
        if (!(await taskRun(transaction, ids.runId))) throw new AccessDenied();
        const github = githubTaskResultSchema.safeParse(row.result);
        if (github.success)
          await requireTaskResultSources(transaction, human, github.data.sources, ids.runId, { execute: false });
        return { status: row.status, result: row.result };
      }
      if (row.call.tool === 'agents.task.start' || row.call.tool === 'agents.task.read') {
        const binding = await taskRun(transaction, ids.runId);
        if (!binding) throw new AccessDenied();
        const taskId =
          row.call.tool === 'agents.task.start'
            ? z.object({ taskId: z.uuid() }).parse(row.result).taskId
            : row.call.taskId;
        const result = await createAgentTasks(boundRuntime(transaction, ids.workspaceId)).readResult(
          ids.workspaceId,
          human.userId,
          taskId,
          binding.task_id,
        );
        return { status: row.status, result };
      }
      if (row.call.tool === 'mcp.call' || row.call.tool === 'mcp.search' || row.call.tool === 'mcp.describe') {
        if (!(await taskRun(transaction, ids.runId))) throw new AccessDenied();
        return { status: row.status, result: row.result };
      }
      if (
        row.call.tool === 'knowledge.search' ||
        row.call.tool === 'knowledge.read' ||
        row.call.tool === 'knowledge.retrieve'
      ) {
        if (!(await taskRun(transaction, ids.runId))) throw new AccessDenied();
        const parsed = knowledgeToolResultSchema.safeParse(row.result);
        if (!parsed.success) return { status: row.status, result: row.result };
        try {
          await requireDraftSources(transaction, human, parsed.data.sources);
        } catch (error) {
          if (!(error instanceof AccessDenied)) throw error;
          return {
            status: row.status,
            result: {
              ...knowledgeToolsUnavailable,
              instruction: 'This knowledge result is unavailable because a cited source changed or your access ended.',
              sources: [],
            },
          };
        }
        return { status: row.status, result: row.result };
      }
      if (
        row.call.tool === 'slack.message.send' ||
        row.call.tool === 'slack.thread.reply' ||
        row.call.tool === 'slack.reaction.add'
      ) {
        if (
          !(await canAccessAsset(
            transaction,
            { kind: 'agent', runId: ids.runId },
            row.call.destinationId,
            row.call.tool,
          ))
        )
          throw new AccessDenied();
        return { status: row.status, result: row.result };
      }
      if (
        row.call.tool === 'google.read' ||
        row.call.tool === 'google.propose' ||
        row.call.tool === 'google.status' ||
        row.call.tool === 'google.execute'
      ) {
        const owner = await requireGoogleAgentOwner(
          transaction,
          ids.runId,
          googleToolErrorSchema.safeParse(row.result).success ? 'optional' : 'required',
        );
        if (owner.userId !== human.userId || owner.membershipId !== human.membershipId) throw new AccessDenied();
        return { status: row.status, result: row.result };
      }
      if (row.call.tool === 'images.generate') return { status: row.status, result: row.result };
      if (
        row.call.tool === 'secrets.request' ||
        row.call.tool === 'secrets.list' ||
        row.call.tool === 'browser.act' ||
        row.call.tool === 'browser.handoff' ||
        row.call.tool === 'browser.signIn' ||
        row.call.tool === 'browser.upload' ||
        row.call.tool === 'coding.run'
      ) {
        const owner = z
          .object({ membership_id: z.uuid().nullable() })
          .safeParse(
            (
              await transaction.client.query(
                `SELECT membership_id FROM ${relation(transaction, 'tf_agent_runs')} WHERE id=$1`,
                [ids.runId],
              )
            ).rows[0],
          );
        if (!owner.success || owner.data.membership_id !== human.membershipId) throw new AccessDenied();
        return { status: row.status, result: row.result };
      }
      if (row.call.tool === 'skills.execute' || row.call.tool === 'skills.files.read') {
        const output = skillExecutionResultSchema.safeParse(row.result);
        if (output.success) await requireDraftSources(transaction, human, output.data.sources);
        return { status: row.status, result: row.result };
      }
      if (
        row.call.tool === 'tables.list' ||
        row.call.tool === 'skills.list' ||
        row.call.tool === 'skills.read' ||
        row.call.tool === 'web.fetch' ||
        row.call.tool === 'web.search' ||
        row.call.tool === 'api.request' ||
        row.call.tool === 'files.read'
      ) {
        if (row.call.tool === 'tables.list') {
          const local: Runtime = { transaction: async (_workspace, _range, action) => action(transaction) };
          return {
            status: row.status,
            result: await createAgentRecordTools(local).list(
              ids.workspaceId,
              { kind: 'agent', runId: ids.runId },
              row.call,
            ),
          };
        }
        return { status: row.status, result: row.result };
      }
      if (row.call.tool === 'github.issue.read') {
        for (const principal of [human, { kind: 'agent', runId: ids.runId } satisfies Actor])
          await requireIssueAccess(transaction, principal, row.call);
        return { status: row.status, result: row.result };
      }
      if (!('tableId' in row.call) || typeof row.call.tableId !== 'string')
        return { status: row.status, result: row.result };
      const schemaReadable = row.call.tool === 'schema.inspect' || row.call.tool === 'schema.status';
      const permission = row.call.tool === 'rows.delete' ? 'table.row.delete' : 'table.row.read';
      const assetId = row.call.tableId;
      const linked = await queryTargetTables(transaction, { tool: row.call.tool, tableId: assetId }, row.result);
      for (const principal of [human, { kind: 'agent', runId: ids.runId } satisfies Actor]) {
        if (!schemaReadable || !(await canAccessTable(transaction, principal, assetId, 'table.schema.manage')))
          await requireTablePermission(transaction, principal, assetId, permission);
        for (const tableId of linked) await requireTablePermission(transaction, principal, tableId, 'table.row.read');
      }
      return { status: row.status, result: await markAgentRecordResult(transaction, human, row.result) };
    });
  }

  async function executeAgentTool(ids: ExecutionIds) {
    try {
      return await execute(ids);
    } catch (error) {
      throw executionUnavailable(error);
    }
  }

  return { ...store, execute, executeBatch, readResult, activities: { executeAgentTool } };
}

export async function settleTaskCodingRun(
  runtime: AgentStorage,
  input: {
    workspaceId: string;
    taskId: string;
    runId: string;
    callId: string;
    result: TaskCodingRunResult;
  },
): Promise<boolean> {
  const result = taskCodingRunResultSchema.parse(input.result);
  return runtime.transaction(z.uuid().parse(input.workspaceId), agentCompatibility, async tx => {
    await lockAuthorization(tx);
    await lockTask(tx, z.uuid().parse(input.taskId));
    const updated = await tx.client.query(
      `UPDATE ${relation(tx, 'tf_agent_tool_calls')} SET status='completed', result=$2 WHERE id=$1 AND run_id=$3 AND status='waiting'
       AND EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_task_runs')} b JOIN ${relation(tx, 'tf_agent_tasks')} t ON t.id=b.task_id AND t.generation=b.generation
       WHERE b.run_id=$3 AND b.task_id=$4 AND t.status IN ('pending','waiting-approval')) RETURNING id`,
      [
        z.uuid().parse(input.callId),
        JSON.stringify(toolResultSchema.parse(result)),
        z.uuid().parse(input.runId),
        input.taskId,
      ],
    );
    if (!updated.rowCount) return false;
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_agent_task_action_receipts')} (call_id,status) VALUES ($1,'completed') ON CONFLICT DO NOTHING`,
      [z.uuid().parse(input.callId)],
    );
    const remaining = await tx.client.query(
      `SELECT 1 FROM ${relation(tx, 'tf_agent_tool_calls')} WHERE run_id=$1 AND status='waiting'`,
      [z.uuid().parse(input.runId)],
    );
    if (!remaining.rowCount) {
      await tx.client.query(
        `UPDATE ${relation(tx, 'tf_agent_runs')} SET status='running' WHERE id=$1 AND status='waiting'`,
        [z.uuid().parse(input.runId)],
      );
      await tx.client.query(
        `UPDATE ${relation(tx, 'tf_agent_tasks')} SET status='pending' WHERE id=$1 AND status='waiting-approval'`,
        [z.uuid().parse(input.taskId)],
      );
    }
    return true;
  });
}
