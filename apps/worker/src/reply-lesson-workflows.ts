import { proxyActivities } from '@temporalio/workflow';
import type { ReplyLessonWork } from '@tulipfarm/conversations/reply-lessons';
import type { createReplyLessonActivities } from './reply-lesson-activities.ts';

type Activities = ReturnType<typeof createReplyLessonActivities>;
const { learnReplyLesson } = proxyActivities<Activities>({
  startToCloseTimeout: '60 seconds',
  retry: { maximumAttempts: 2 },
});
const { failReplyLesson } = proxyActivities<Activities>({
  startToCloseTimeout: '15 seconds',
  retry: { maximumAttempts: 3 },
});

export async function learnFromRating(work: ReplyLessonWork) {
  try {
    await learnReplyLesson(work);
  } catch {
    await failReplyLesson(work);
  }
}
