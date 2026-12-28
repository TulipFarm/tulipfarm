import { memberPlanAccess } from '@tulipfarm/agents/member-plans';
import { runImageChoice } from '@tulipfarm/agents/image-generation';
import {
  createTaskRuntime,
  TaskFileUnsupported,
  taskFilesReader,
  taskGoogleFilesReader,
} from '@tulipfarm/agents/task-runtime';
import { fetchPublicFile } from '@tulipfarm/agents/web-fetch';
import { workerKnowledgeRenewal } from './knowledge-renewal-composition.ts';
import { googleOperations } from './google-composition.ts';
import { taskFileRecognition } from './turn-files-composition.ts';
import { createTaskProgress, type TaskProgress } from '@tulipfarm/agents/task-progress';
import { createMemoryRouteHealth } from '@tulipfarm/agents/chat';
import { modelEnvironment } from '@tulipfarm/agents/model-environment';
import type { ModelBundleStore } from '@tulipfarm/agents/model-bundles';
import { createAttachments } from '@tulipfarm/conversations/attachments';
import { createRowAttachments } from '@tulipfarm/agents/row-attachments';
import { createFiles } from '@tulipfarm/files';
import type { GoogleFileReader } from '@tulipfarm/conversations/file-references';
import { chatObjectStore } from '@tulipfarm/workspaces/chat-objects';
import { slackActionsFromEnvironment } from '@tulipfarm/agents/slack-environment';
import { workspaceMcpFromEnvironment } from './workspace-mcp-composition.ts';
import type { McpExecutionFactory } from '@tulipfarm/agents/mcp-runtime';
import { githubTaskTools } from './github-composition.ts';
import { withKnowledgeSourceAuthorization } from '@tulipfarm/knowledge';
import { loadWorkspaceMachineSizes } from '@tulipfarm/workspace-storage/machine-sizes';
import type { KnowledgeToolsFactory } from '@tulipfarm/agents/tools';
import { createKnowledgeTools } from './knowledge-tools-composition.ts';
import { createSkillExecutionFactory } from '@tulipfarm/agents/skill-execution';
import type { SkillClient } from '@tulipfarm/workflow-snippets/skill-protocol';
import { secretsServices, taskBrowserSecrets, taskSecretsAccess } from './secrets-composition.ts';
import { browserSessionId, createBrowserHostClient } from '@tulipfarm/browser';
import { createBrowserLogins } from '@tulipfarm/browser/logins';
import { createTaskBrowserState } from '@tulipfarm/browser/task-state';
import { browserHostConfiguration } from '@tulipfarm/config/browser-host';
import { browserHost as extensionBrowserHost } from '@tulipfarm/extensions';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import type { TaskBrowser, TaskCodingRuns } from '@tulipfarm/agents/task-runtime';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import { autoLoadBrowserLogins, endRunBrowser } from './browser-logins.ts';
import { taskBrowserMeter } from './browser-usage.ts';
import { agentChatToolsComposition } from './agent-chat-tools-composition.ts';
import { conversationModel } from './conversation-model.ts';
import { taskCompactor } from './task-compactor.ts';

export function createTaskComposition(
  storage: Parameters<typeof createTaskRuntime>[0],
  mcp: McpExecutionFactory | undefined = workspaceMcpFromEnvironment(),
  knowledge: KnowledgeToolsFactory = createKnowledgeTools({ runtime: storage }),
  bundles?: ModelBundleStore,
  objects: ReturnType<typeof chatObjectStore> = chatObjectStore(),
  codingRuns?: TaskCodingRuns,
  skillClient?: SkillClient,
  workspaceName?: (workspaceId: string) => Promise<string | undefined>,
) {
  const runtime = withKnowledgeSourceAuthorization(storage, workerKnowledgeRenewal(storage));
  const environment = modelEnvironment();
  const model = environment?.continuity(createMemoryRouteHealth, bundles, memberPlanAccess(runtime)) ?? null;
  const attachments = objects ? createAttachments(runtime, objects) : null;
  const files = objects ? createFiles(runtime, objects) : null;
  let google: ReturnType<typeof googleOperations> | undefined;
  const drive: GoogleFileReader = {
    fileText: (...args) => (google ??= googleOperations(runtime)).fileText(...args),
    fileDocument: (...args) => (google ??= googleOperations(runtime)).fileDocument(...args),
  };
  const secrets = secretsServices(runtime);
  const browserHost = extensionBrowserHost() ?? browserHostConfiguration();
  const browserLogins = createBrowserLogins({ runtime, keyring: () => integrationCredentialKeyring() });
  const taskBrowserState = createTaskBrowserState({ runtime, keyring: () => integrationCredentialKeyring() });
  async function assignedRowForTask(workspaceId: string, taskId: string) {
    return runtime.transaction(workspaceId, commonCompatibility, async tx => {
      const row = await tx.client.query<{
        table_id: string;
        row_id: string;
        sponsor_membership_id: string;
      }>(
        `SELECT table_id, row_id, sponsor_membership_id
         FROM ${qualified(tx.schema, 'tf_row_assignments')}
         WHERE current_task_id = $1`,
        [taskId],
      );
      return row.rows[0] ?? null;
    });
  }
  const browser: TaskBrowser | undefined = browserHost
    ? {
        client: createBrowserHostClient(browserHost),
        secrets: taskBrowserSecrets(secrets),
        meter: taskBrowserMeter(runtime),
        files: files ?? undefined,
        resolveMemoryMiB: workspaceId =>
          loadWorkspaceMachineSizes(runtime, workspaceId).then(settings => settings.browserMemoryMiB),
        resolveCpuMillis: workspaceId =>
          loadWorkspaceMachineSizes(runtime, workspaceId).then(settings => settings.browserCpuMillis),
        loadLogin: async ({ workspaceId, actor, sessionId, loginId }) => {
          const login = await browserLogins.use(workspaceId, actor, loginId);
          await browser!.client.loadLogin(sessionId, { id: login.id, site: login.site, state: login.state });
          return login.site;
        },
        loadAvailableLogins: async ({ workspaceId, actor, sessionId, skipSites, skipLoginIds, allowedSites }) => {
          await autoLoadBrowserLogins({
            client: browser!.client,
            logins: browserLogins,
            workspaceId,
            sessionId,
            actor,
            skipSites,
            skipLoginIds,
            allowedSites,
          });
        },
        loadTaskState: async ({ workspaceId, taskId, sessionId }) => {
          if (!taskBrowserState.enabled()) return;
          const assigned = await assignedRowForTask(workspaceId, taskId);
          if (!assigned) return;
          const saved = await taskBrowserState.load(workspaceId, {
            tableId: assigned.table_id,
            rowId: assigned.row_id,
            sponsorMembershipId: assigned.sponsor_membership_id,
          });
          if (saved) await browser!.client.loadStorageState(sessionId, saved);
        },
      }
    : undefined;
  const skillExecution = objects ? createSkillExecutionFactory(objects, skillClient) : undefined;
  const tasks = createTaskRuntime(
    runtime,
    model,
    attachments
      ? async input => {
          const file = await attachments.download(
            input.workspaceId,
            input.userId,
            input.conversationId,
            input.attachmentId,
          );
          if (
            !['text/plain', 'text/csv', 'application/json', 'text/markdown'].includes(file.mediaType) ||
            file.bytes.byteLength > 16000
          )
            throw new TaskFileUnsupported();
          try {
            return { filename: file.filename, text: new TextDecoder('utf-8', { fatal: true }).decode(file.bytes) };
          } catch {
            throw new TaskFileUnsupported();
          }
        }
      : undefined,
    slackActionsFromEnvironment(),
    mcp,
    githubTaskTools,
    knowledge,
    files ? taskFilesReader(files) : undefined,
    taskGoogleFilesReader(drive),
    skillExecution,
    {
      attachments: attachments ?? undefined,
      files: files ?? undefined,
      google: drive,
      rowFiles: objects ? createRowAttachments(runtime, commonCompatibility, objects) : undefined,
      recognition: taskFileRecognition(runtime),
      links: objects && attachments ? { fetch: fetchPublicFile, objects, hasRoom: attachments.hasRoom } : undefined,
    },
    files ? { files, choose: runImageChoice } : undefined,
    taskSecretsAccess(secrets),
    browser,
    codingRuns,
    agentChatToolsComposition(runtime, {
      knowledge,
      ...(objects ? { objects: { attachments: objects, snapshots: objects }, fileBytes: objects } : {}),
      ...(files ? { outputs: files } : {}),
      ...(skillExecution ? { skillExecution } : {}),
    }),
    taskCompactor(runtime, family => conversationModel(family)),
    workspaceName,
  );
  async function endTaskBrowser(workspaceId: string, taskId: string) {
    if (!browser) return;
    const sessionId = browserSessionId(workspaceId, { runId: taskId });
    await endRunBrowser({
      client: browser.client,
      logins: browserLogins,
      workspaceId,
      sessionId,
      owner: () =>
        runtime.transaction(workspaceId, commonCompatibility, async tx => {
          const row = await tx.client.query<{ owner_user_id: string }>(
            `SELECT owner_user_id FROM ${qualified(tx.schema, 'tf_agent_tasks')} WHERE id=$1`,
            [taskId],
          );
          return row.rows[0]?.owner_user_id;
        }),
      saveTaskState: async () => {
        if (!taskBrowserState.enabled()) return;
        const assigned = await assignedRowForTask(workspaceId, taskId);
        if (!assigned) return;
        const snapshot = await browser.client.storageState(sessionId);
        await taskBrowserState.save(workspaceId, {
          tableId: assigned.table_id,
          rowId: assigned.row_id,
          sponsorMembershipId: assigned.sponsor_membership_id,
          state: snapshot,
        });
      },
    });
    await browser.meter?.({ workspaceId, taskId, sessionId })?.end();
  }
  const progress = createTaskProgress(runtime);
  async function processAgentTaskStep(workspaceId: string, taskId: string): Promise<TaskProgress> {
    try {
      await mcp?.(runtime).recover(workspaceId);
      await tasks.process(workspaceId, taskId);
      const next = await progress(workspaceId, taskId);
      if (next.kind === 'terminal') await endTaskBrowser(workspaceId, taskId);
      return next;
    } catch {
      throw new Error('task-step-unavailable');
    }
  }
  return {
    model,
    registerModelBundle: async () => {
      if (environment && bundles) await bundles.register(environment.bundle);
    },
    activities: {
      processAgentTaskStep,
      processAgentTask: async (workspaceId: string, taskId: string) => {
        await processAgentTaskStep(workspaceId, taskId);
      },
    },
    close: async () => {
      objects?.close();
    },
  };
}
