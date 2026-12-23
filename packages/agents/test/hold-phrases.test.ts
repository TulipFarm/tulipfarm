/* oxlint-disable tulipfarm/product-copy -- Phrases that people type, not application copy. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { asksForPreview, asksToHoldSend } from '../src/hold-phrases.ts';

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
