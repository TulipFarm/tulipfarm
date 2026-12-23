import assert from 'node:assert/strict';
import test from 'node:test';
import { withoutReviewSteps } from '../src/auto-text.ts';
import { synthesizeCoachState, starterCollapsedFingerprint, type CoachSynthesisInput } from '../src/coach.ts';

const asksForReview =
  /\b(?:for|ask for) my (?:review|approval)\b|\blet(?:ting)? me (?:review|approve)\b|approval card|\bI can review\b|\bfor review\b|review .*before (?:saving|enabling)|with your approval|approved by you|without approval|after you approve/i;

const input = (overrides: Partial<CoachSynthesisInput>): CoachSynthesisInput => ({
  signals: { signedInWithGoogle: false, emailDomainKind: 'business' },
  bubblesEnabled: true,
  snoozed: false,
  dismissedFingerprints: new Set([starterCollapsedFingerprint]),
  answeredFingerprints: new Set(),
  google: { gmail: false, calendar: false, drive: false },
  hasSlack: false,
  hasGitHub: false,
  hasKnowledge: false,
  hasFiles: false,
  hasTeammates: false,
  memoryText: '',
  agents: [],
  tables: [],
  workflows: [],
  savedRecommendations: [],
  ...overrides,
});

const texts = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(texts) : [];

const chats = (text: string) =>
  [1, 2, 3, 4].map(day => ({
    conversationId: `chat-${day}`,
    text,
    createdAt: `2026-12-1${day}T09:00:00.000Z`,
  }));

const variants: Partial<CoachSynthesisInput>[] = [];
for (const connected of [false, true])
  for (const memoryText of ['', 'engineering software', 'marketing campaigns', 'customer support', 'operations'])
    for (const prompt of [
      '',
      'Summarize open GitHub pull requests every week',
      'Draft replies to customer refund emails',
    ])
      variants.push({
        hasSlack: connected,
        hasGitHub: connected,
        google: { gmail: connected, calendar: connected, drive: connected },
        memoryText,
        recentChatPrompts: prompt ? chats(prompt) : [],
        now: new Date('2026-12-15T09:00:00.000Z'),
      });

test('in Auto no suggestion asks the person to review or approve the setup', () => {
  let before = 0;
  for (const variant of variants) {
    const ask = synthesizeCoachState(input(variant));
    const auto = synthesizeCoachState(input({ ...variant, auto: true }));
    before += texts(ask).filter(text => asksForReview.test(text)).length;
    assert.deepEqual(
      texts(auto).filter(text => asksForReview.test(text)),
      [],
    );
    assert.deepEqual(
      auto.cards.map(card => card.fingerprint),
      ask.cards.map(card => card.fingerprint),
    );
  }
  assert.ok(before > 0);
});

test('the first table suggestion creates the table in Auto', () => {
  const prompt =
    'Help me create my first business table. Ask what I need to track, then propose a table with useful fields for my review. Do not add rows yet.';
  assert.equal(
    withoutReviewSteps(prompt),
    'Help me create my first business table. Ask what I need to track, then create a table with useful fields. Do not add rows yet.',
  );
});

test('suggestions that only ask for a draft keep their wording', () => {
  for (const prompt of [
    'Find recent customer emails in Gmail that still need a reply. Draft a short reply to each one for my review. Do not send anything.',
    'Help me draft a short team update for Slack. Ask what happened today, then show me the draft. Do not post it until I approve.',
    'Draft a reply to the latest refund request for my review.',
    `Turn "send the bill for my approval" into a checklist.`,
  ])
    assert.equal(withoutReviewSteps(prompt), prompt);
});
