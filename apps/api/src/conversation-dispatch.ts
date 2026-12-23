import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { backgroundSweep, readyWorkspaces, sweepIntervals } from './background-sweep.ts';
import { createConversationDispatch, defaultDispatchGraceMs } from '@tulipfarm/conversations/dispatch';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import type { createTemporalClient } from './temporal.ts';
import type { createAttachments } from '@tulipfarm/conversations/attachments';
import { createConversationRequests } from '@tulipfarm/conversations/requests';
import { workspaceSchemaPending } from '@tulipfarm/workspace-storage/runtime';
import { registerChatLatency } from './chat-latency.ts';
import { createConversationMaintenance, maintenanceCompatibility } from '@tulipfarm/conversations/maintenance';
import type { createConversationErasure } from '@tulipfarm/conversations/erasure';
import { createKeepChatRecallDelivery } from '@tulipfarm/conversations/keep-chat-recall';
import { errorAttributes, log } from '@tulipfarm/observability';

const sendStartDeadlineMs = 2000;
const sweepStartDeadlineMs = 10000;

export function dispatchGraceMs(value = process.env.CHAT_DISPATCH_GRACE_MS) {
  if (value === undefined || value === '') return defaultDispatchGraceMs;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 300_000)
    throw new Error('CHAT_DISPATCH_GRACE_MS must be an integer from 1 to 300000');
  return parsed;
}

export type ReplyDispatch = ReturnType<typeof createReplyDispatch>;

export function createReplyDispatch(dependencies: {
  runtime: ConversationRuntime;
  temporal: Pick<ReturnType<typeof createTemporalClient>, 'connection' | 'client'>;
  graceMs?: number;
}) {
  const { temporal } = dependencies;
  const dispatch = createConversationDispatch({
    runtime: dependencies.runtime,
    graceMs: dependencies.graceMs ?? dispatchGraceMs(),
    start: async (work, source) => {
      const deadline = source === 'send' ? sendStartDeadlineMs : sweepStartDeadlineMs;
      await bounded(deadline, () =>
        temporal.connection.withDeadline(Date.now() + deadline, () =>
          temporal.client.workflow.start('conversationReply', {
            workflowId: `conversation-reply-v1-${work.workspaceId}-${work.turnId}-${work.generation}`,
            taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm',
            args: [work],
            workflowIdConflictPolicy: 'USE_EXISTING',
            workflowIdReusePolicy: 'ALLOW_DUPLICATE',
          }),
        ),
      );
    },
  });
  const pending = new Set<Promise<void>>();
  return {
    dispatch,
    sent(workspaceId: string, conversationId: string) {
      const task: Promise<void> = dispatch(workspaceId, { conversationId, source: 'send' })
        .catch(error =>
          log('warn', 'dependency', 'dispatch_failed', {
            ...errorAttributes(error),
            'error.code': errorAttributes(error)['error.code'] ?? 'failed',
            operation: 'chat.dispatch',
            dispatch_source: 'send',
          }),
        )
        .finally(() => pending.delete(task));
      pending.add(task);
    },
    async settle() {
      await Promise.all(pending);
    },
  };
}

async function bounded<T>(ms: number, call: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'timeout' })), ms);
  });
  try {
    return await Promise.race([call(), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export function registerConversationDispatch(
  app: FastifyInstance,
  dependencies: {
    pool: Pool;
    runtime: ConversationRuntime;
    temporal: ReturnType<typeof createTemporalClient>;
    attachments?: ReturnType<typeof createAttachments> | undefined;
    rowAttachments?: { cleanup: (workspaceId: string) => Promise<unknown> } | undefined;
    erasure?: ReturnType<typeof createConversationErasure>;
    expireApprovals?: (workspaceId: string) => Promise<void>;
    fireFollowUps?: (workspaceId: string) => Promise<unknown>;
    replies: ReplyDispatch;
  },
) {
  const { pool, runtime, temporal, replies } = dependencies;
  app.addHook('onClose', () => replies.settle());
  registerChatLatency(app, pool, runtime);
  const requests = createConversationRequests(runtime);
  const maintenance = createConversationMaintenance(runtime);
  let after: string | null = null;
  async function sweep(stopped: () => boolean) {
    const rows = await readyWorkspaces(pool, after, 100);
    for (const row of rows) {
      if (stopped()) return;
      try {
        await requests.expire(row.workspace_id);
      } catch (error) {
        if (!workspaceSchemaPending(error))
          app.log.error({ workspaceId: row.workspace_id }, 'Request expiry will retry');
      }
      try {
        await dependencies.expireApprovals?.(row.workspace_id);
      } catch (error) {
        if (!workspaceSchemaPending(error))
          app.log.error({ workspaceId: row.workspace_id }, 'Approval expiry will retry');
      }
      try {
        await dependencies.fireFollowUps?.(row.workspace_id);
      } catch (error) {
        if (!workspaceSchemaPending(error)) app.log.error({ workspaceId: row.workspace_id }, 'Follow-ups will retry');
      }
      try {
        await replies.dispatch(row.workspace_id);
      } catch {
        app.log.error({ workspaceId: row.workspace_id }, 'Conversation dispatch will retry');
      }
      try {
        if (stopped()) return;
        const outcome = await maintenance.sweep(row.workspace_id);
        if (outcome.closed || outcome.queued)
          app.log.info({ workspaceId: row.workspace_id, ...outcome }, 'Conversation maintenance sweep');
        await maintenance.dispatch(
          row.workspace_id,
          work =>
            temporal.connection.withDeadline(Date.now() + 10000, async () => {
              await temporal.client.workflow.start('conversationMaintenance', {
                workflowId: `conversation-maintenance-v1-${work.workspaceId}-${work.jobId}-${work.dispatchEpoch}`,
                taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm',
                args: [work],
                workflowIdConflictPolicy: 'USE_EXISTING',
                workflowIdReusePolicy: 'ALLOW_DUPLICATE',
              });
            }),
          stopped,
        );
      } catch (error) {
        if (!workspaceSchemaPending(error))
          app.log.error({ workspaceId: row.workspace_id }, 'Conversation maintenance will retry');
      }
      try {
        await dependencies.attachments?.cleanup(row.workspace_id);
        await dependencies.rowAttachments?.cleanup(row.workspace_id);
      } catch {
        app.log.error({ workspaceId: row.workspace_id }, 'Attachment cleanup will retry');
      }
      after = row.workspace_id;
    }
    if (rows.length < 100) after = null;
  }
  backgroundSweep(app, sweep, 'Conversation discovery will retry', 'conversation-discovery', {
    intervalMs: sweepIntervals.recovery,
  });
  const recall = createKeepChatRecallDelivery(runtime, maintenanceCompatibility);
  let recallAfter: string | null = null;
  backgroundSweep(
    app,
    async stopped => {
      const rows = await readyWorkspaces(pool, recallAfter, 100);
      for (const row of rows) {
        if (stopped()) return;
        try {
          await recall.sync(row.workspace_id, stopped);
        } catch (error) {
          if (!workspaceSchemaPending(error))
            app.log.error(
              { workspaceId: row.workspace_id, ...errorAttributes(error) },
              'Chat recall delivery will retry',
            );
        }
        recallAfter = row.workspace_id;
      }
      if (rows.length < 100) recallAfter = null;
    },
    'Chat recall delivery will retry',
    'chat-recall-delivery',
    { intervalMs: sweepIntervals.sync },
  );
  const { erasure } = dependencies;
  if (!erasure) return;
  let erasureAfter: string | null = null;
  backgroundSweep(
    app,
    async stopped => {
      const rows = await readyWorkspaces(pool, erasureAfter, 100);
      for (const row of rows) {
        if (stopped()) return;
        try {
          await erasure.sweep(row.workspace_id, stopped);
        } catch (error) {
          if (!workspaceSchemaPending(error))
            app.log.error({ workspaceId: row.workspace_id, ...errorAttributes(error) }, 'Chat erasure will retry');
        }
        erasureAfter = row.workspace_id;
      }
      if (rows.length < 100) erasureAfter = null;
    },
    'Chat erasure will retry',
    'chat-erasure',
    { intervalMs: sweepIntervals.sync },
  );
}
