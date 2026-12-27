import { proxyActivities } from '@temporalio/workflow';
import { resumableRetry } from './resumable-retry.ts';
import { createWorkWake } from './work-wake.ts';
import type { createCodingRunActivities, TaskCodingRunWorkflowInput } from './coding-runs.ts';

type Activities = ReturnType<typeof createCodingRunActivities>;

const { runCodingRun, runTaskCodingRun, performTaskShipping } = proxyActivities<Activities>({
  startToCloseTimeout: '4 hours',
  heartbeatTimeout: '2 minutes',
  retry: resumableRetry,
});
const { interruptCodingRun, interruptTaskCodingRun, reconcileCodingRun, reconcileTaskCodingRun } =
  proxyActivities<Activities>({
    startToCloseTimeout: '30 seconds',
    retry: { maximumAttempts: 5, initialInterval: '2 seconds' },
  });

async function waitForPull(wake: ReturnType<typeof createWorkWake>, check: () => Promise<{ waiting: boolean }>) {
  for (;;) {
    const observed = wake.observe();
    if (!(await check()).waiting) return;
    await observed.wait(15 * 60 * 1000);
  }
}

export async function codingRun(workspaceId: string, runId: string) {
  const wake = createWorkWake('wakeCodingRun');
  try {
    const phase = await runCodingRun(workspaceId, runId);
    if (!phase?.waiting) return;
    await waitForPull(wake, () => reconcileCodingRun(workspaceId, runId));
  } catch (error) {
    await interruptCodingRun(workspaceId, runId);
    throw error;
  }
}

export async function taskCodingRun(input: TaskCodingRunWorkflowInput) {
  const wake = createWorkWake('wakeCodingRun');
  try {
    let phase = await runTaskCodingRun(input);
    while (phase) {
      const observed = wake.observe();
      const result = await reconcileTaskCodingRun(input, phase);
      if (!result.waiting) return;
      if (result.effect) {
        phase = await performTaskShipping(input, phase, result.effect);
        continue;
      }
      await observed.wait(15 * 60 * 1000);
    }
  } catch (error) {
    await interruptTaskCodingRun(input);
    throw error;
  }
}
