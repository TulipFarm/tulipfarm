import { Runtime } from '@temporalio/worker';
import { createHash } from 'node:crypto';
import { listOpenCodeSessionRequestsForMember } from '@tulipfarm/agents/code-session-store';
import { readAssistantName } from '@tulipfarm/conversations/assistant-name';
import { readCoachState } from '@tulipfarm/recommendations/coach';
import type { WorkflowInboxItem } from '@tulipfarm/workflows/contracts';
import { createInboxPushNotifier, webPushConfigFromEnvironment } from '@tulipfarm/agents/inbox-push';
import { createRowWork } from '@tulipfarm/agents/row-work';
import { commonCompatibility, workspaceSchemaPending } from '@tulipfarm/workspace-storage/runtime';
import { createBackgroundJob } from '@tulipfarm/observability';

type AttentionItem = {
  key: string;
  itemId?: string;
  createdAt?: string;
  payload: { title: string; body: string; url: string; tag: string; kind: 'waiting' | 'failed' };
};

function workflowAttention(item: WorkflowInboxItem, base: string): AttentionItem {
  const waiting = item.kind === 'waiting';
  const state = waiting ? 'waiting' : item.autoPaused ? 'paused' : 'failed';
  const identity = waiting
    ? createHash('sha256')
        .update(JSON.stringify([item.stepId, item.taskId, item.summary]))
        .digest('hex')
    : state;
  const key = `workflow:${item.runId}:${identity}`;
  return {
    key,
    itemId: item.runId,
    createdAt: item.createdAt,
    payload: {
      title: `Workflow ${state}: ${item.workflowName.replace(/\s+/g, ' ').trim().slice(0, 90)}`,
      body: item.summary?.replace(/\s+/g, ' ').trim().slice(0, 180) || 'Review the workflow run.',
      url: `${base}/workflows/${encodeURIComponent(item.workflowId)}?run=${encodeURIComponent(item.runId)}`,
      tag: key,
      kind: waiting ? 'waiting' : 'failed',
    },
  };
}

export function createInboxPushComposition(options: {
  runtime: Parameters<typeof createInboxPushNotifier>[0]['runtime'];
  discover: (after: string | null) => Promise<readonly string[]>;
  workflowItems: (workspaceId: string, userId: string) => Promise<readonly WorkflowInboxItem[]>;
  codeSessionsEnabled: (workspaceId: string, userId: string) => Promise<boolean>;
  workspaceSlug: (workspaceId: string) => Promise<string | undefined>;
}) {
  const vapid = webPushConfigFromEnvironment();
  if (!vapid) return undefined;

  const work = createRowWork(options.runtime, commonCompatibility);
  const emptyCoachUntil = new Map<string, number>();
  const notifier = createInboxPushNotifier({
    runtime: options.runtime,
    vapid,
    attentionItems: async (workspaceId, userId, membershipId) => {
      const slug = await options.workspaceSlug(workspaceId);
      if (!slug) return [];
      const base = `/${encodeURIComponent(slug)}`;
      const actor = { kind: 'human' as const, userId, membershipId };
      const events: AttentionItem[] = [];
      const workflows = await options.workflowItems(workspaceId, userId);
      const rowWaiting = new Set<string>();
      if (workflows.some(item => item.kind === 'waiting' && item.taskId)) {
        const { items } = await work.inbox(workspaceId, userId);
        for (const row of items) {
          if (row.kind === 'waiting' && row.taskId) rowWaiting.add(row.taskId);
        }
      }
      const failures = new Set<string>();
      for (const item of workflows) {
        if (item.kind === 'waiting' && item.taskId && rowWaiting.has(item.taskId)) continue;
        if (item.kind === 'action_required') failures.add(`ops-workflow-failed-${item.workflowId}`);
        events.push(workflowAttention(item, base));
      }
      if (await options.codeSessionsEnabled(workspaceId, userId)) {
        const requests = await listOpenCodeSessionRequestsForMember(options.runtime, workspaceId, actor);
        for (const { request } of requests) {
          const key = `code-request:${request.id}`;
          events.push({
            key,
            createdAt: request.createdAt,
            payload: {
              title: 'Code session waiting for you',
              body: `Review the ${request.kind.replaceAll('-', ' ')} request in your inbox.`,
              url: `${base}/inbox`,
              tag: key,
              kind: 'waiting',
            },
          });
        }
      }
      const memberKey = `${workspaceId}:${membershipId}`;
      if ((emptyCoachUntil.get(memberKey) ?? 0) > Date.now()) return events;
      const coach = await options.runtime.transaction(workspaceId, commonCompatibility, tx =>
        readCoachState(tx, actor, {
          signedInWithGoogle: false,
          emailDomainKind: 'business',
        }),
      );
      const cards = coach.mode === 'quiet' ? [] : coach.cards.filter(card => card.category === 'attention');
      if (!cards.length) emptyCoachUntil.set(memberKey, Date.now() + 60_000);
      let assistantName: string | undefined;
      for (const card of cards) {
        if (failures.has(card.id)) continue;
        assistantName ??= await options.runtime.transaction(workspaceId, commonCompatibility, tx =>
          readAssistantName(tx, actor),
        );
        const key = `bud:${card.fingerprint}`;
        events.push({
          key,
          payload: {
            title: `${assistantName} needs your attention`,
            body: card.title,
            url: `${base}/inbox`,
            tag: key,
            kind: 'waiting',
          },
        });
      }
      return events;
    },
    snoozeLink: async (workspaceId, userId, itemId) => {
      const { items } = await work.inbox(workspaceId, userId);
      if (
        !items.some(item => item.id === itemId) &&
        !(await options.workflowItems(workspaceId, userId)).some(item => item.id === itemId)
      )
        return;
      const slug = await options.workspaceSlug(workspaceId);
      return slug ? `/${encodeURIComponent(slug)}/inbox` : undefined;
    },
    chatLink: async (workspaceId, chatId) => {
      const slug = await options.workspaceSlug(workspaceId);
      return slug ? `/${encodeURIComponent(slug)}/chat/${encodeURIComponent(chatId)}` : undefined;
    },
    rowLink: async (workspaceId, tableId, rowId) => {
      const slug = await options.workspaceSlug(workspaceId);
      if (!slug) return undefined;
      return `/${encodeURIComponent(slug)}/tables/${encodeURIComponent(tableId)}?row=${encodeURIComponent(rowId)}`;
    },
    taskLink: async (workspaceId, key) => {
      const slug = await options.workspaceSlug(workspaceId);
      return slug ? `/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(key)}` : undefined;
    },
  });

  const job = createBackgroundJob('inbox-web-push', 10);
  let after: string | null = null;
  let running: Promise<void> | undefined;

  async function sweep() {
    for (const [key, until] of emptyCoachUntil) if (until <= Date.now()) emptyCoachUntil.delete(key);
    const failures: unknown[] = [];
    const workspaces = await options.discover(after);
    for (const workspaceId of workspaces) {
      try {
        await notifier.notify(workspaceId);
      } catch (error) {
        if (!workspaceSchemaPending(error)) failures.push(error);
      }
      after = workspaceId;
    }
    if (workspaces.length < 10) after = null;
    if (failures.length) throw new AggregateError(failures, 'Inbox Web Push sweep incomplete');
  }

  function tick() {
    if (running) return;
    running = job
      .run(sweep)
      .catch(() => Runtime.instance().logger.error('Inbox Web Push sweep failed'))
      .finally(() => {
        running = undefined;
      });
  }

  const timer = setInterval(tick, 10_000);
  timer.unref();
  tick();

  return {
    async close() {
      clearInterval(timer);
      await running;
      job.close();
    },
  };
}
