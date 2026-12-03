import { continueAsNew, proxyActivities, sleep } from '@temporalio/workflow';
import type { createKnowledgeRetentionActivities } from './knowledge-retention-activities.ts';

type Activities = ReturnType<typeof createKnowledgeRetentionActivities>;
const { purgeExpiredKnowledge } = proxyActivities<Activities>({
  startToCloseTimeout: '2 minutes',
  retry: { initialInterval: '10 seconds', backoffCoefficient: 2, maximumInterval: '1 minute', maximumAttempts: 3 },
});
const batchesPerRun = 200;
const pause = '1 second';

export async function knowledgeRetentionPurge(input: { workspaceId: string }): Promise<void> {
  for (let batch = 0; batch < batchesPerRun; batch++) {
    if ((await purgeExpiredKnowledge(input.workspaceId)) === 0) return;
    await sleep(pause);
  }
  await continueAsNew<typeof knowledgeRetentionPurge>(input);
}
