import { proxyActivities, sleep } from '@temporalio/workflow';
import { resumableRetry } from './resumable-retry.ts';
import type { createWorkflowCodingActivities } from './workflow-coding-steps.ts';

type Activities = ReturnType<typeof createWorkflowCodingActivities>;

const { runWorkflowCodingStep } = proxyActivities<Activities>({
  startToCloseTimeout: '4 hours',
  heartbeatTimeout: '2 minutes',
  retry: resumableRetry,
});
const { interruptWorkflowCodingStep, reconcileWorkflowCodingStep } = proxyActivities<Activities>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 5, initialInterval: '2 seconds' },
});

export async function workflowCodingStepV1(workspaceId: string, runId: string, stepId: string, jobId: string) {
  try {
    if (!(await runWorkflowCodingStep(workspaceId, runId, stepId, jobId))) return;
    while (await reconcileWorkflowCodingStep(workspaceId, runId, stepId, jobId)) await sleep('15 minutes');
  } catch (error) {
    await interruptWorkflowCodingStep(workspaceId, runId, stepId, jobId);
    throw error;
  }
}
