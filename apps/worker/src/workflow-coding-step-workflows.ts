import { proxyActivities } from '@temporalio/workflow';
import type { createWorkflowCodingActivities } from './workflow-coding-steps.ts';

type Activities = ReturnType<typeof createWorkflowCodingActivities>;

const { runWorkflowCodingStep } = proxyActivities<Activities>({
  startToCloseTimeout: '40 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 1 },
});
const { interruptWorkflowCodingStep } = proxyActivities<Activities>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 5, initialInterval: '2 seconds' },
});

export async function workflowCodingStepV1(workspaceId: string, runId: string, stepId: string, jobId: string) {
  try {
    await runWorkflowCodingStep(workspaceId, runId, stepId, jobId);
  } catch (error) {
    await interruptWorkflowCodingStep(workspaceId, runId, stepId, jobId);
    throw error;
  }
}
