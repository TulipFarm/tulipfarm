/* oxlint-disable tulipfarm/product-copy -- Phrases that people type, not application copy. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { asksForPreview, asksToActivateAgent, asksToHoldSend } from '../src/hold-phrases.ts';

test('a request to wait is a hold wherever the person puts it', () => {
  for (const text of [
    'Here is what I want: preview first, then add the rows.',
    'Prepare the doc for my review.',
    'I want to check the rows before you add them.',
    'I need to review it first.',
    'Show me the rows before adding them.',
    'Note: only add it after I approve.',
    'Add row: Priya, but only after I approve.',
    'Add row: Priya once I confirm.',
    'Add row: Priya after I check it.',
  ])
    assert.equal(asksForPreview(text), true, text);
  for (const text of [
    "Email Priya the summary. To be clear: don't send it.",
    'Write the client email. It should wait for my approval before sending.',
    'Let me check the email first.',
  ])
    assert.equal(asksToHoldSend(text), true, text);
});

test('ordinary words inside the content are not a hold', () => {
  for (const text of [
    'I need to review the PR before Friday, add it to tasks.',
    'Add row: Call Bob when I check in.',
    'Add a task: send the report once I confirm the date.',
    'Create a reminder for when I check out of the hotel.',
    'Create an agent that answers email. It should wait for my approval before sending.',
    'Add a task: preview first.',
  ])
    assert.equal(asksForPreview(text), false, text);
});

test('an activation request counts only when it is about this agent', () => {
  const others = ['Daily Digest', 'Weekly Summary Pro', 'Research and Planning'];
  const asks = text => asksToActivateAgent(text, ['Weekly Summary'], others);
  for (const text of [
    'Activate it.',
    'Activate this agent.',
    'Activate Weekly Summary.',
    'activate weekly summary',
    'The instructions look right. Activate Weekly Summary.',
    'Yes, please activate the Weekly Summary agent now.',
    'Can you activate Weekly Summary?',
    'Turn Weekly Summary on.',
    'Turn on “Weekly Summary”, please.',
    'Update the instructions to be shorter and activate it.',
    'Update Weekly Summary to use bullet points, then enable it.',
    'Activate Weekly Summary and Daily Digest.',
    "Don't activate Daily Digest. Activate Weekly Summary.",
    'Activate Research and Planning, and Weekly Summary.',
  ])
    assert.equal(asks(text), true, text);
  for (const text of [
    "Don't activate it yet.",
    "Don't activate Weekly Summary.",
    'Update Weekly Summary but do not activate it.',
    'Keep Weekly Summary inactive.',
    'Activate Weekly Summary. Actually, not yet.',
    'Activate Weekly Summary after I check the instructions.',
    'If the tests pass, activate Weekly Summary.',
    'Should I activate Weekly Summary?',
    'Did you activate Weekly Summary?',
    'Activate Daily Digest.',
    'Activate Weekly Summary Pro.',
    'Activate Daily Digest, not Weekly Summary.',
    'Update Weekly Summary. Activate Daily Digest.',
    'Update Daily Digest and activate it.',
    'Change the reply to “Activate Weekly Summary.”',
    'Add this line: activate Weekly Summary.',
    'Tell people to open settings and activate it.',
    'Activate the billing workflow.',
    'Make the instructions shorter.',
  ])
    assert.equal(asks(text), false, text);
});
