import { assistant } from './assistant-name-text.ts';
import type { CoachState } from './coach-contracts.ts';

const buildsSomething =
  /\b(?:create|build|design|set up|turn this into)\b[^."]*\b(?:table|agent|workflow|system|schema|tracker)\b/i;
const draftForReview = /\bdraft(?:s|ing)?\b[^.]*\bfor my (?:review|approval)\.$/i;

const promptEndings: readonly (readonly [RegExp, string])[] = [
  [/, starting with a draft for my review\.$/i, '.'],
  [/,? and propose the setup for my review\.$/i, '.'],
  [/,? (?:and )?let(?:ting)? me (?:review|approve) [\w ]+\.$/i, '.'],
  [/,? and ask for my (?:review|approval) before [\w ]+\.$/i, '.'],
  [
    / (?:Walk me through each approval card|Ask for my approval on each asset|Let me approve each piece) before [\w ]+\.$/i,
    '',
  ],
  [/ I can review and enable\.$/i, '.'],
];
const reviewEnding = / for (?:my )?(?:review|approval)(?: before [\w ]+)?\.$/i;

export function withoutReviewSteps(prompt: string) {
  if (/ and propose a fix I can review\.$/i.test(prompt))
    return prompt.replace(/ and propose a fix I can review\.$/i, ' and fix it.');
  const text = prompt.replace(
    /\bpropose a table with useful fields for my review\. Do not add rows yet\.$/i,
    'create a table with useful fields. Do not add rows yet.',
  );
  if (text !== prompt || !/\breview|\bapprov/i.test(prompt)) return text;
  for (const [ending, replacement] of promptEndings)
    if (ending.test(prompt)) return prompt.replace(ending, replacement);
  return buildsSomething.test(prompt) && !draftForReview.test(prompt) ? prompt.replace(reviewEnding, '.') : prompt;
}

const displayText: Readonly<Record<string, string>> = {
  [`Create a structured table with ${assistant} — review the columns before saving.`]: `Create a structured table with ${assistant}.`,
  [`Design a recurring workflow with ${assistant} — review before enabling.`]: `Design a recurring workflow with ${assistant}.`,
  [`Draft a focused agent with ${assistant} — review instructions before saving.`]: `Create a focused agent with ${assistant}.`,
  'Run automatically on a schedule and deliver updates for your review.':
    'Run automatically on a schedule and deliver updates to you.',
  'Stand up a connected Release Tracker table, Release Notes agent, and weekly digest workflow — each step approved by you.':
    'Stand up a connected Release Tracker table, Release Notes agent, and weekly digest workflow.',
  'Proposed table structure you will review before saving': 'Example table structure',
  'Example recurring run output before you activate it': 'Example recurring run output',
  'Proposed specialist setup reviewed with you first': 'Example specialist setup',
  'Three assets created step-by-step with your approval': 'Three assets created step by step',
  'Sample GitHub → Slack summary posted after you approve': 'Sample GitHub → Slack summary',
  '3. Deliver for review': '3. Deliver the summary',
  'Nothing sends without approval': 'Sent where you choose',
  'Approval guardrails': 'Clear limits',
  'Drafts actions for human sign-off': 'Works only with the access you give it',
  'Prepared for review before sending': 'Written from the email thread',
  'Review before acting': 'Clear limits',
  'No external writes without approval': 'Works only with the access you give it',
};

export function withoutReviewStepsInCoach(state: CoachState): CoachState {
  const visit = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') return key === 'prompt' ? withoutReviewSteps(value) : (displayText[value] ?? value);
    if (Array.isArray(value)) return value.map(item => visit(item));
    if (!value || typeof value !== 'object') return value;
    if ('kind' in value && value.kind === 'live') return value;
    return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, visit(child, name)]));
  };
  return visit(state) as CoachState;
}
