import { Runtime } from '@temporalio/worker';
import { createRowAssignments, wakeRow } from '@tulipfarm/agents/row-assignments';
import { createTaskUpkeep } from '@tulipfarm/agents/task-reminders';
import { createLearningRollout, localReplay, localLearningProfile } from '@tulipfarm/agents/learning-rollout';
import { z } from 'zod';
import {
  createWaitConditionEvaluator,
  type EmailWaitCheckInput,
  type EmailWaitCheckResult,
} from '@tulipfarm/agents/wait-conditions';
import type { createAgentTasks } from '@tulipfarm/agents/tasks';
import { createTaskBrowserState } from '@tulipfarm/browser/task-state';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import { createBackgroundJob } from '@tulipfarm/observability';
import { workspaceSchemaPending } from '@tulipfarm/workspace-storage/runtime';

export function createRowAssignmentComposition(options: {
  runtime: Parameters<typeof createRowAssignments>[0]['runtime'];
  agentTasks: ReturnType<typeof createAgentTasks>;
  discover: (after: string | null) => Promise<readonly string[]>;
  wake: (workspaceId: string, taskId: string) => Promise<unknown>;
  checkEmailWait?: (input: EmailWaitCheckInput) => Promise<EmailWaitCheckResult>;
}) {
  const { agentTasks } = options;
  const profile = localLearningProfile();
  const learning = createLearningRollout(options.runtime, profile ? localReplay(profile.port) : undefined);
  let replay: Promise<void> | undefined;
  const engine = createRowAssignments({
    runtime: options.runtime,
    start: (workspaceId, user, value, tableId, rowId) =>
      agentTasks.startForAssignment(workspaceId, user, value, tableId, rowId),
    pause: async (workspaceId, user, id) => {
      const task = await agentTasks.read(workspaceId, user, id);
      return agentTasks.pause(workspaceId, user, id, { expectedGeneration: task.generation });
    },
    wake: options.wake,
  });
  const waitConditions = createWaitConditionEvaluator({
    runtime: options.runtime,
    wakeRow,
    ...(options.checkEmailWait ? { checkEmail: options.checkEmailWait } : {}),
  });
  const upkeep = createTaskUpkeep(options.runtime);
  const taskBrowserState = createTaskBrowserState({
    runtime: options.runtime,
    keyring: () => integrationCredentialKeyring(),
  });
  const job = createBackgroundJob('row-assignments', 30);
  let after: string | null = null;
  let running: Promise<void> | undefined;
  let sweeps = 0;

  async function sweep() {
    const upkeepDue = sweeps++ % 10 === 0;
    const failures: unknown[] = [];
    const workspaces = await options.discover(after);
    for (const workspaceId of workspaces) {
      try {
        await learning.sweep(workspaceId);
        if (profile?.workspaceId === workspaceId && !replay) {
          const id = await learning.nextDraft(workspaceId);
          if (id)
            replay = learning
              .replay(workspaceId, id)
              .then(() => {})
              .catch((error: unknown) => {
                const diagnostic = z
                  .object({
                    code: z.string().regex(/^[A-Z0-9]{5}$/),
                    table: z.string().optional(),
                    column: z.string().optional(),
                    constraint: z.string().optional(),
                  })
                  .safeParse(error);
                Runtime.instance().logger.error(
                  'Local procedure replay unavailable',
                  diagnostic.success ? { sqlstate: diagnostic.data.code, ...diagnostic.data } : { category: 'replay' },
                );
              })
              .finally(() => {
                replay = undefined;
              });
        }
      } catch (error) {
        if (!workspaceSchemaPending(error)) failures.push(error);
      }
      try {
        await waitConditions.step(workspaceId);
        await engine.step(workspaceId);
        if (upkeepDue) {
          await upkeep.step(workspaceId);
          await taskBrowserState.sweepExpired(workspaceId);
        }
      } catch (error) {
        if (!workspaceSchemaPending(error)) failures.push(error);
      }
      after = workspaceId;
    }
    if (workspaces.length < 10) after = null;
    if (failures.length) throw new AggregateError(failures, 'Row assignment sweep incomplete');
  }

  function tick() {
    if (running) return;
    running = job
      .run(sweep)
      .catch(() => Runtime.instance().logger.error('Row assignment sweep failed'))
      .finally(() => {
        running = undefined;
      });
  }
  const timer = setInterval(tick, 30_000);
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
