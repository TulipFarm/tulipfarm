import { patched, proxyActivities, sleep } from '@temporalio/workflow';
import type { ReplyWork } from '@tulipfarm/conversations/runtime';
import type { createConversationActivities } from './conversation-activities.ts';

const { processConversationReply, deliverConversationReply } = proxyActivities<
  ReturnType<typeof createConversationActivities>
>({
  startToCloseTimeout: '60 minutes',
  heartbeatTimeout: '1 minute',
  retry: { maximumAttempts: 1 },
});
const { generateConversationTitle } = proxyActivities<ReturnType<typeof createConversationActivities>>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 1 },
});
const titleRetryDelays = ['1 second', '30 seconds', '2 minutes', '5 minutes'] as const;

export async function conversationReply(work: ReplyWork) {
  if (!patched('title-after-reply')) return processConversationReply(work);
  const { outcome, title } = await deliverConversationReply(work);
  if (title) {
    const delays = patched('title-retry-later') ? titleRetryDelays : titleRetryDelays.slice(0, 1);
    for (let attempt = 1; ; attempt++) {
      const delay = delays[attempt - 1];
      const final = delay === undefined;
      const result = await generateConversationTitle({ ...work, ...title, attempt, final }).catch(() => 'retry');
      if (result !== 'retry' || final) break;
      await sleep(delay);
    }
  }
  return outcome;
}
