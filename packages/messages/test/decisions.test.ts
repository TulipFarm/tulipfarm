import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDecision, resultOf, type MessageDecision } from '../src/decisions.ts';

const base: MessageDecision = {
  outcome: 'reply',
  category: 'question',
  confidence: 0.95,
  urgent: false,
  due: null,
  summary: 'Rohan asks how to add five people.',
  action: null,
  meeting: null,
};
const answer = (change: Record<string, unknown> = {}) => JSON.stringify({ ...base, ...change });
const facts = { direct: true, canReply: true };

test('rejects answers that are not one valid decision', () => {
  for (const text of [
    '',
    'reply',
    '[]',
    `${answer()} ${answer()}`,
    `The message says ${answer({ outcome: 'ignore' })}\n\n${answer()}`,
    `[${answer()}]`,
    `Thursday is 2026-12-31.\n\n${answer().slice(0, -1)}`,
    answer({ outcome: 'send' }),
    answer({ confidence: 1.2 }),
    answer({ confidence: -0.1 }),
    answer({ confidence: '0.9' }),
    answer({ confidence: null }),
    answer({ summary: '   ' }),
  ])
    assert.throws(() => parseDecision(text), undefined, text);
});

test('accepts a fenced answer and drops fields the model added', () => {
  assert.deepEqual(parseDecision(`\`\`\`json\n${answer({ to: 'someone@example.org' })}\n\`\`\``), base);
});

test('accepts working written before the one decision', () => {
  const working = 'Today is Sunday 2026-12-27, so the next Thursday is 2026-12-31.\n\n';
  assert.deepEqual(parseDecision(`${working}${answer()}`), base);
  assert.deepEqual(parseDecision(`${working}\`\`\`json\n${answer()}\n\`\`\``), base);
});

test('keeps a valid decision when only its category is unknown', () => {
  assert.deepEqual(parseDecision(answer({ category: 'complaint' })), { ...base, category: 'other' });
});

test('drops a date that does not exist', () => {
  assert.equal(parseDecision(answer({ due: '2026-02-30' })).due, null);
  assert.equal(parseDecision(answer({ due: 'Friday' })).due, null);
  assert.equal(parseDecision(answer({ due: '2027-01-04' })).due, '2027-01-04');
});

test('never repeats a link, address or phone number from the message', () => {
  for (const contact of [
    'https://pay.example.org/x?y=1',
    'HTTP://PAY.EXAMPLE.ORG',
    'www.example.org/pay',
    'pay-now.example.org',
    'help@example.org',
    'javascript:alert(1)',
    '+1 (415) 555-0134',
  ]) {
    const decision = parseDecision(
      answer({ summary: `Your account is locked, see ${contact}.`, action: `Use ${contact}` }),
    );
    assert.ok(!decision.summary.toLowerCase().includes(contact.toLowerCase()), contact);
    assert.ok(!decision.action?.toLowerCase().includes(contact.toLowerCase()), contact);
  }
});

test('keeps amounts, dates and version numbers readable', () => {
  const summary = 'A payment of $1,240.50 for plan v2.14.1 failed on 24 December 2026.';
  assert.equal(parseDecision(answer({ summary })).summary, summary);
});

test('drafts only a confident reply to someone who wrote to the person and can be answered', () => {
  assert.equal(resultOf(base, facts), 'draft');
  assert.equal(resultOf({ ...base, confidence: 0.3 }, facts), 'attention');
  assert.equal(resultOf(base, { ...facts, canReply: false }), 'attention');
  assert.equal(resultOf(base, { ...facts, direct: false }), 'attention');
});

test('hides only a confident ignore', () => {
  assert.equal(resultOf({ ...base, outcome: 'ignore' }, facts), 'ignore');
  assert.equal(resultOf({ ...base, outcome: 'ignore', confidence: 0.3 }, facts), 'attention');
  assert.equal(resultOf({ ...base, outcome: 'attention', confidence: 0.1 }, facts), 'attention');
});

test('hides a promotion the model would ignore, however unsure it is, and never one that needs the person', () => {
  const promotion = { ...base, category: 'promotion' as const };
  for (const confidence of [0, 0.58, 0.95])
    assert.equal(resultOf({ ...promotion, outcome: 'ignore', confidence }, facts), 'ignore');
  assert.equal(resultOf({ ...promotion, outcome: 'attention' }, facts), 'attention');
  assert.equal(resultOf({ ...promotion, outcome: 'reply' }, facts), 'draft');
});
