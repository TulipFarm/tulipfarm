import { proxyActivities } from '@temporalio/workflow';
import type { createCodingRunActivities, TaskCodingRunWorkflowInput } from './coding-runs.ts';

type Activities = ReturnType<typeof createCodingRunActivities>;

const { runCodingRun, runTaskCodingRun } = proxyActivities<Activities>({
  startToCloseTimeout: '40 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 1 },
});
const { interruptCodingRun, interruptTaskCodingRun } = proxyActivities<Activities>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 5, initialInterval: '2 seconds' },
});

export async function codingRun(workspaceId: string, runId: string) {
  try {
    await runCodingRun(workspaceId, runId);
  } catch (error) {
    await interruptCodingRun(workspaceId, runId);
    throw error;
  }
}

export async function taskCodingRun(input: TaskCodingRunWorkflowInput) {
  try {
    await runTaskCodingRun(input);
  } catch (error) {
    await interruptTaskCodingRun(input);
    throw error;
  }
}
