import { proxyActivities } from '@temporalio/workflow';
import type { createAssistantNameActivities } from './assistant-name-activities.ts';

const { prepareAssistantNames } = proxyActivities<ReturnType<typeof createAssistantNameActivities>>({
  startToCloseTimeout: '45 seconds',
  retry: { maximumAttempts: 1 },
});
export async function suggestAssistantNames(workspaceId: string, userId: string) {
  await prepareAssistantNames(workspaceId, userId);
}
