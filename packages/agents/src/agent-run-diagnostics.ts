import { z } from 'zod';
import { AccessDenied, type HumanActor } from '@tulipfarm/access';
import { requireAgentPermission, withHuman } from './saved-policy.ts';
import { relation, type AgentStorage } from './store.ts';
import { recordsTaskFailure } from './task-pause.ts';

const clipText = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const runRowSchema = z.object({
  taskId: z.uuid(),
  agentId: z.uuid(),
  definitionRevision: z.string(),
  generation: z.number().int(),
  status: z.string(),
  pauseReason: z.string().nullable(),
  failureReason: z.string().nullable(),
  toolCalls: z.number().int(),
  activeMilliseconds: z.string(),
  createdAt: z.string(),
});

const toolCallRowSchema = z.object({
  sequence: z.number().int(),
  status: z.string(),
  call: z.unknown(),
  result: z.unknown(),
});

function summarizeToolCall(row: z.infer<typeof toolCallRowSchema>) {
  const callObj = row.call && typeof row.call === 'object' ? (row.call as Record<string, unknown>) : null;
  const tool = typeof callObj?.tool === 'string' ? callObj.tool : 'unknown';
  const resultObj = row.result && typeof row.result === 'object' ? (row.result as Record<string, unknown>) : null;
  const errorValue = resultObj?.error;
  const messageValue = resultObj?.message ?? resultObj?.instruction;
  const error =
    typeof errorValue === 'string'
      ? clipText(errorValue, 400)
      : errorValue && typeof errorValue === 'object'
        ? clipText(JSON.stringify(errorValue), 400)
        : undefined;
  const detail = typeof messageValue === 'string' ? clipText(messageValue, 400) : undefined;
  return {
    sequence: row.sequence,
    tool,
    status: row.status,
    ...(error ? { error } : {}),
    ...(detail ? { detail } : {}),
  };
}

export async function listAgentRuns(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  input: { agentId: string; limit?: number | undefined; status?: string | undefined },
) {
  return withHuman(runtime, workspaceId, actor, 'read', async (tx, human) => {
    await requireAgentPermission(tx, human, input.agentId, 'read');
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 25);
    const failureColumn = recordsTaskFailure(tx) ? 'failure_reason' : 'NULL::text';
    const params: unknown[] = [input.agentId, human.membershipId];
    const statusFilter = input.status ? ` AND status = $${params.push(input.status)}` : '';
    const limitParam = `$${params.push(limit)}`;
    const rows = (
      await tx.client.query(
        `SELECT id AS "taskId", agent_id AS "agentId", definition_revision AS "definitionRevision",
                generation, status, pause_reason AS "pauseReason", ${failureColumn} AS "failureReason",
                tool_calls AS "toolCalls", active_milliseconds::text AS "activeMilliseconds",
                created_at::text AS "createdAt"
         FROM ${relation(tx, 'tf_agent_tasks')}
         WHERE agent_id = $1 AND owner_membership_id = $2${statusFilter}
         ORDER BY created_at DESC, id DESC
         LIMIT ${limitParam}`,
        params,
      )
    ).rows.map(row => runRowSchema.parse(row));
    return {
      agentId: input.agentId,
      scope: 'owner-only' as const,
      runs: rows.map(row => ({
        taskId: row.taskId,
        status: row.status,
        definitionRevision: row.definitionRevision,
        generation: row.generation,
        pauseReason: row.pauseReason,
        failureReason: row.failureReason ? clipText(row.failureReason, 500) : null,
        toolCalls: row.toolCalls,
        activeMilliseconds: Number(row.activeMilliseconds),
        createdAt: row.createdAt,
      })),
    };
  });
}

export async function readAgentRun(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  input: { agentId: string; taskId: string },
) {
  return withHuman(runtime, workspaceId, actor, 'read', async (tx, human) => {
    await requireAgentPermission(tx, human, input.agentId, 'read');
    const failureColumn = recordsTaskFailure(tx) ? 'failure_reason' : 'NULL::text';
    const raw = (
      await tx.client.query(
        `SELECT id AS "taskId", agent_id AS "agentId", definition_revision AS "definitionRevision",
                generation, status, pause_reason AS "pauseReason", ${failureColumn} AS "failureReason",
                tool_calls AS "toolCalls", active_milliseconds::text AS "activeMilliseconds",
                created_at::text AS "createdAt"
         FROM ${relation(tx, 'tf_agent_tasks')}
         WHERE id = $1 AND agent_id = $2 AND owner_membership_id = $3`,
        [input.taskId, input.agentId, human.membershipId],
      )
    ).rows[0];
    if (!raw) throw new AccessDenied();
    const run = runRowSchema.parse(raw);
    const callRows = (
      await tx.client.query(
        `SELECT c.sequence, c.status, c.call, c.result
         FROM ${relation(tx, 'tf_agent_task_runs')} b
         JOIN ${relation(tx, 'tf_agent_tool_calls')} c ON c.run_id = b.run_id
         WHERE b.task_id = $1 AND b.generation = $2
         ORDER BY c.sequence DESC
         LIMIT 50`,
        [run.taskId, run.generation],
      )
    ).rows
      .map(row => toolCallRowSchema.parse(row))
      .reverse();
    return {
      scope: 'owner-only' as const,
      run: {
        taskId: run.taskId,
        agentId: run.agentId,
        status: run.status,
        definitionRevision: run.definitionRevision,
        generation: run.generation,
        pauseReason: run.pauseReason,
        failureReason: run.failureReason ? clipText(run.failureReason, 1000) : null,
        toolCalls: run.toolCalls,
        activeMilliseconds: Number(run.activeMilliseconds),
        createdAt: run.createdAt,
      },
      recentToolCalls: callRows.map(summarizeToolCall),
    };
  });
}
