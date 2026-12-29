import { type HumanActor } from '@tulipfarm/access';
import { type ToolRuntime } from '@tulipfarm/observability';
import { isBudAgent } from '@tulipfarm/tables/tasks-table';
import { privateTaskOwner } from '@tulipfarm/tables/task-privacy';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import { relation, type AgentStorage } from './store.ts';
import { createChatTools, type FrameworkCall } from './tools.ts';

export type AgentChatToolsOptions = NonNullable<Parameters<typeof createChatTools>[1]>;

const chatOriginRequiredTools = new Set<string>([
  'conversation.messages.read',
  'slack.member.notify',
  'slack.thread.react',
  'tables.import.attachments',
  'tables.import.file',
  'drafts.decide',
  'plans.create',
  'plans.read',
  'plans.pdf',
  'plans.update',
  'plans.claim',
  'plans.report',
  'plans.start',
  'agents.delegate',
  'integrations.connect',
  'integrations.mcp.connect',
]);

async function personalMemoryPermitted(
  runtime: AgentStorage,
  workspaceId: string,
  taskId: string | null,
  agentId: string,
) {
  if (!taskId || !isBudAgent(agentId)) return true;
  return runtime.transaction(workspaceId, commonCompatibility, async tx => {
    if (!(await relationInstalled(tx.client, relation(tx, 'tf_row_assignments')))) return true;
    const row = (
      await tx.client.query<{ table_id: string; row_id: string }>(
        `SELECT table_id,row_id FROM ${relation(tx, 'tf_row_assignments')} WHERE current_task_id=$1
         UNION ALL
         SELECT table_id,row_id FROM ${relation(tx, 'tf_row_assignment_runs')} WHERE task_id=$1
         LIMIT 1`,
        [taskId],
      )
    ).rows[0];
    if (!row) return true;
    return (await privateTaskOwner(tx, row.table_id, row.row_id)) !== null;
  });
}

export async function invokeAgentChatTool(input: {
  runtime: AgentStorage;
  chatTools?: AgentChatToolsOptions | undefined;
  telemetryRuntime: ToolRuntime;
  workspaceId: string;
  actor: HumanActor;
  callId: string;
  agentId: string;
  taskId: string | null;
  call: FrameworkCall;
}): Promise<unknown> {
  const { runtime, chatTools, telemetryRuntime, workspaceId, actor, callId, agentId, taskId, call } = input;
  if (call.tool === 'present.choice') {
    return {
      status: 'choice-requested',
      prompt: call.prompt,
      choices: call.choices ?? [],
      instruction:
        'No interactive chat card is available in this runtime. Present these choices clearly in your reply so the person can answer.',
    };
  }
  if (call.tool === 'bud.preference.ask' || call.tool === 'bud.preference.propose' || call.tool === 'bud.name.set') {
    return {
      status: 'preference-unavailable',
      tool: call.tool,
      instruction: 'The personal assistant’s name and preferences can be changed only in a direct chat with it.',
    };
  }
  if (call.tool === 'memory.read' || call.tool === 'memory.edit' || call.tool === 'memory.forget') {
    if (!(await personalMemoryPermitted(runtime, workspaceId, taskId, agentId))) {
      return {
        error: 'personal-memory-unavailable',
        instruction: 'Personal memory is not available on a shared task.',
      };
    }
  }
  if (chatOriginRequiredTools.has(call.tool)) {
    return {
      error: 'context-unavailable',
      tool: call.tool,
      instruction: `${call.tool} requires an active direct chat conversation and cannot run in this background runtime.`,
    };
  }
  const tools = createChatTools(runtime, { ...chatTools, telemetryRuntime, shareExistingTasks: false });
  const { result } = await tools.invokeWithSources({ workspaceId, actor, callId, agentId, task: true }, call);
  return result;
}
