import { z } from 'zod';
import { readModelCatalog } from '@tulipfarm/config';

export const guideLimits = {
  messageCharacters: 1200,
  historyBytes: 8000,
  modelInputBytes: 16_000,
  outputTokens: 800,
  classifierTokens: 96,
  responseBytes: 128_000,
  timeoutMs: 45_000,
  dailyBudgetMicroUsd: 10_000_000,
  concurrent: 8,
} as const;

export function guideBudget(env: NodeJS.ProcessEnv = process.env) {
  const { models } = readModelCatalog(env).catalog;
  const model = models.find(item => item.roles.includes('public-guide')) ?? models.find(item => item.default);
  if (model?.pricing === 'unmetered') return { turnMicroUsd: 0, dailyTurns: 2000 };
  const prices = model?.pricing;
  if (!prices?.length) return { turnMicroUsd: 0, dailyTurns: 0 };
  const turnMicroUsd = Math.ceil(
    2 * (guideLimits.modelInputBytes + 1024) * Math.max(...prices.map(rate => rate.usdPerMillionTokens.input)) +
      (guideLimits.outputTokens + guideLimits.classifierTokens) *
        Math.max(...prices.map(rate => rate.usdPerMillionTokens.output)),
  );
  const dailyTurns = turnMicroUsd ? Math.min(2000, Math.floor(guideLimits.dailyBudgetMicroUsd / turnMicroUsd)) : 2000;
  return { turnMicroUsd, dailyTurns };
}
export const { turnMicroUsd: guideTurnMicroUsd, dailyTurns: guideDailyTurns } = guideBudget();

export function publicGuideOrigins(env: NodeJS.ProcessEnv = process.env) {
  const origins = (env.PUBLIC_GUIDE_ORIGINS ?? 'http://localhost:5100,http://127.0.0.1:5100')
    .split(',')
    .map(value => value.trim());
  return z
    .array(
      z.url().refine(value => {
        const url = new URL(value);
        return (
          url.origin === value &&
          (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
        );
      }),
    )
    .min(1)
    .parse(origins);
}

export const guideMessageSchema = z.strictObject({
  message: z.string().trim().min(1).max(guideLimits.messageCharacters),
  conversation: z.string().max(16_000).optional(),
});
export type GuideMessage = { role: 'user' | 'assistant'; content: string };
