import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { operationCommandSchema, operationDraftSchema, quoteRule, suggestedRule } from '../src/operation-contracts.ts';
import { saveOnboardingDetailsSchema } from '../src/onboarding-contracts.ts';

test('quote requests need an explicit percentage before a sample run or onboarding', () => {
  const command = { id: randomUUID(), revision: 0, preview: true };
  const details = { name: 'Purchasing', accountType: 'business' };
  for (const title of [
    'Review supplier quotes',
    'Purchasing: flag a VENDOR QUOTE',
    'Flag expensive quotes from suppliers',
    'Review suppliers’ quotes',
    'Compare supplier price quotes',
  ]) {
    const definition = { kind: 'custom', title, ...suggestedRule };
    assert.equal(operationCommandSchema.safeParse({ ...command, definition }).success, false);
    const quoted = { ...command, revision: 1, definition, quoteId: randomUUID() };
    assert.equal(operationCommandSchema.safeParse({ ...quoted, decision: 'confirm' }).success, false);
    assert.ok(operationCommandSchema.safeParse({ ...quoted, decision: 'cancel' }).success);
    assert.equal(saveOnboardingDetailsSchema.safeParse({ ...details, operation: definition }).success, false);
    for (const threshold of [0, 12.5]) {
      const operation = { ...definition, ...quoteRule, threshold };
      assert.equal(operationCommandSchema.parse({ ...command, definition: operation }).definition.threshold, threshold);
      assert.equal(saveOnboardingDetailsSchema.parse({ ...details, operation }).operation?.threshold, threshold);
    }
    assert.ok(
      operationDraftSchema.safeParse({ id: command.id, revision: 1, definition, preview: null, previousPreview: null })
        .success,
    );
  }
  const definition = { kind: 'custom', title: 'Sort expense reports', ...suggestedRule };
  assert.ok(operationCommandSchema.safeParse({ ...command, definition }).success);
});
