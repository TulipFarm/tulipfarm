import { Context } from '@temporalio/activity';
import { AccessDenied, lockAuthorization } from '@tulipfarm/access';
import { containsSecretPattern } from '@tulipfarm/agents/decisions';
import { inferWithSystem } from '@tulipfarm/agents/inference';
import { isPlanProvider } from '@tulipfarm/config';
import { latestChatModel } from '@tulipfarm/conversations/compaction';
import { withFileSources } from '@tulipfarm/conversations/file-references';
import {
  createReplyLessons,
  parseLearnedRule,
  replyLessonPrompt,
  ReplyLessonInvalid,
  replyLessonWorkSchema,
  type PreparedLesson,
  type ReplyLessonWork,
} from '@tulipfarm/conversations/reply-lessons';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import { withGitHubSourceAuthorization } from '@tulipfarm/github/source-runtime';
import { withKnowledgeSourceAuthorization } from '@tulipfarm/knowledge';
import { errorAttributes, log } from '@tulipfarm/observability';
import { CreditAttemptAlreadyDispatched, CreditsExhausted } from '@tulipfarm/workspace-storage/credits';
import { workerKnowledgeRenewal } from './knowledge-renewal-composition.ts';
import { compactionMeter, compactionPlans, type PlanConnection } from './compaction-inference.ts';
import { conversationCompactor } from './conversation-compactor.ts';
import { conversationModel, type ConversationModel } from './conversation-model.ts';

const answerTokens = 2_000;
const answerTimeoutMs = 25_000;

export type LessonAnswer = (work: ReplyLessonWork, prepared: PreparedLesson, attempt: number) => Promise<string>;

export function createReplyLessonActivities(storage: ConversationRuntime, options: { answer?: LessonAnswer } = {}) {
  const runtime = withFileSources(
    withKnowledgeSourceAuthorization(withGitHubSourceAuthorization(storage), workerKnowledgeRenewal(storage)),
  );
  const lessons = createReplyLessons(runtime);
  const compactor = conversationCompactor(runtime, family => conversationModel(family));
  const plans = compactionPlans(runtime, false);

  const askModel: LessonAnswer = async (work, prepared, attempt) => {
    let failure: unknown = new Error('reply-lesson-model-unavailable');
    for (const family of prepared.families) {
      const model = conversationModel(family);
      if (!model) continue;
      const id = `reply-lesson:${work.revision}:${family}:${attempt}`;
      const generate = (chosen: ConversationModel, callId: string, connection: PlanConnection | null) =>
        inferWithSystem(
          {
            ...chosen.route,
            maxOutputTokens: Math.min(answerTokens, chosen.price.maxOutputTokens),
            timeoutMs: Math.min(chosen.route.timeoutMs ?? answerTimeoutMs, answerTimeoutMs),
          },
          replyLessonPrompt,
          [{ role: 'user', text: prepared.input }],
          compactionMeter({
            runtime,
            fence: prepared.fence,
            id: callId,
            model: chosen,
            authorize: async tx => {
              await lockAuthorization(tx);
              await lessons.authorize(tx, work);
            },
            membershipId: work.membershipId,
            connection,
            fallback: null,
          }),
        );
      try {
        if (!isPlanProvider(model.route.provider)) return await generate(model, id, null);
        const text = await plans.answer(prepared.fence, model, id, generate);
        if (text !== null) return text;
      } catch (error) {
        if (
          error instanceof CreditsExhausted ||
          error instanceof CreditAttemptAlreadyDispatched ||
          error instanceof AccessDenied
        )
          throw error;
        failure = error;
      }
    }
    throw failure;
  };
  const answer = options.answer ?? askModel;

  return {
    async learnReplyLesson(input: unknown) {
      const work = replyLessonWorkSchema.parse(input);
      try {
        const prepared = await lessons.prepare(work, async tx => {
          const { families } = await compactor.policy(tx, await latestChatModel(tx, work.conversationId));
          return families;
        });
        if (!prepared) return;
        const lesson = parseLearnedRule(await answer(work, prepared, Context.current().info.attempt));
        if (lesson && containsSecretPattern(`${lesson.rule}\n${lesson.summary}`)) throw new ReplyLessonInvalid();
        await lessons.apply(work, lesson && !prepared.hasAgent ? { ...lesson, scope: 'all' } : lesson);
      } catch (error) {
        log('warn', 'activity', 'call_failed', { ...errorAttributes(error), operation: 'reply-lesson.learn' });
        throw error;
      }
    },
    async failReplyLesson(input: unknown) {
      await lessons.fail(replyLessonWorkSchema.parse(input));
    },
  };
}
