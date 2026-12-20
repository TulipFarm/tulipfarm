import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyOutcome } from '../src/outcome-verifier.ts';

test('independent proof rejects ambiguous, stale, future, unbound and acknowledgement evidence', () => {
  const expected = {
    workspaceId: 'w',
    identity: 'hire',
    generation: 2,
    actor: 'people',
    operation: 'activate',
    record: 'employee',
    state: 'active',
    version: 1,
  };
  const proof = { ...expected, source: 'readback', observedAt: 100_000 };
  const verify = (rows: unknown) => verifyOutcome(expected, rows, 100_000, 100_001);
  assert.deepEqual(verify([proof]), proof);
  for (const key of Object.keys(proof)) assert.equal(verify([{ ...proof, [key]: undefined }]), null);
  for (const rows of [[], null, [proof, proof], [proof, { ...proof, state: 'inactive' }]])
    assert.equal(verify(rows), null);
  for (const diff of [
    { workspaceId: 'other' },
    { identity: 'other' },
    { generation: 1 },
    { actor: 'other' },
    { operation: 'other' },
    { record: 'other' },
    { state: 'inactive' },
    { version: 2 },
    { source: 'ack' },
    { observedAt: 99_999 },
    { observedAt: 100_002 },
  ])
    assert.equal(verify([{ ...proof, ...diff }]), null);
  assert.equal(verifyOutcome(expected, [proof], 100_000, 200_000), null);
});
