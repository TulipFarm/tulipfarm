import { proxyActivities } from '@temporalio/workflow';
import { createWorkWake } from './work-wake.ts';
import type { createCodingRunActivities, TaskCodingRunWorkflowInput } from './coding-runs.ts';

type Activities = ReturnType<typeof createCodingRunActivities>;

const { runCodingRun, runTaskCodingRun } = proxyActivities<Activities>({
  startToCloseTimeout: '4 hours',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 1 },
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
    const phase = await runTaskCodingRun(input);
    if (phase) await waitForPull(wake, () => reconcileTaskCodingRun(input, phase));
  } catch (error) {
    await interruptTaskCodingRun(input);
    throw error;
  }
}
