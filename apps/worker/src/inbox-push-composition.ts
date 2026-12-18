import { Runtime } from '@temporalio/worker';
import { createInboxPushNotifier, webPushConfigFromEnvironment } from '@tulipfarm/agents/inbox-push';
import { createBackgroundJob } from '@tulipfarm/observability';
import { workspaceSchemaPending } from '@tulipfarm/workspace-storage/runtime';

export function createInboxPushComposition(options: {
  runtime: Parameters<typeof createInboxPushNotifier>[0]['runtime'];
  discover: (after: string | null) => Promise<readonly string[]>;
  workspaceSlug: (workspaceId: string) => Promise<string | undefined>;
}) {
  const vapid = webPushConfigFromEnvironment();
  if (!vapid) return undefined;

  const notifier = createInboxPushNotifier({
    runtime: options.runtime,
    vapid,
    rowLink: async (workspaceId, tableId, rowId) => {
      const slug = await options.workspaceSlug(workspaceId);
      if (!slug) return undefined;
      return `/${encodeURIComponent(slug)}/tables/${encodeURIComponent(tableId)}?row=${encodeURIComponent(rowId)}`;
    },
    taskLink: async (workspaceId, key) => {
      const slug = await options.workspaceSlug(workspaceId);
      return slug ? `/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(key)}` : undefined;
    },
    workflowLink: async (workspaceId, workflowId, runId) => {
      const slug = await options.workspaceSlug(workspaceId);
      if (!slug) return undefined;
      const base = `/${encodeURIComponent(slug)}/workflows/${encodeURIComponent(workflowId)}`;
      return runId ? `${base}?run=${encodeURIComponent(runId)}` : base;
    },
  });

  const job = createBackgroundJob('inbox-web-push', 10);
  let after: string | null = null;
  let running: Promise<void> | undefined;

  async function sweep() {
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
