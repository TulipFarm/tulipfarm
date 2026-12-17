import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { formatUnpublishedTableSignal, unpublishedTableSignal } from '../src/unpublished-table-signal.ts';
import type { AgentStorage } from '../src/store.ts';

test('formatUnpublishedTableSignal reports blocked creation failures with actionable guidance', () => {
  const tableId = randomUUID();
  const proposalId = randomUUID();
  const definitionMismatch = formatUnpublishedTableSignal(tableId, {
    proposalId,
    phase: 'blocked',
    errorCode: 'table-creation-definition-changed',
    displayName: 'TulipFarm Users',
  });
  assert.equal(definitionMismatch.error, 'table-creation-failed');
  assert.equal(definitionMismatch.tableId, tableId);
  assert.equal(definitionMismatch.proposalId, proposalId);
  assert.equal(definitionMismatch.phase, 'blocked');
  assert.equal(definitionMismatch.executionErrorCode, 'table-creation-definition-changed');
  assert.match(definitionMismatch.instruction, /table-creation-definition-changed/);
  assert.match(definitionMismatch.instruction, /TulipFarm Users/);

  const activationConflict = formatUnpublishedTableSignal(tableId, {
    proposalId,
    phase: 'blocked',
    errorCode: 'table-activation-unavailable',
    displayName: 'TulipFarm Users',
  });
  assert.equal(activationConflict.error, 'table-creation-failed');
  assert.equal(activationConflict.executionErrorCode, 'table-activation-unavailable');
  assert.match(activationConflict.instruction, /Resume unfinished work/);
});

test('formatUnpublishedTableSignal distinguishes still-applying tables from failures', () => {
  const tableId = randomUUID();
  const proposalId = randomUUID();
  const applying = formatUnpublishedTableSignal(tableId, {
    proposalId,
    phase: 'building',
    errorCode: null,
    displayName: 'TulipFarm Workspaces',
  });
  assert.equal(applying.error, 'table-still-applying');
  assert.equal(applying.phase, 'building');
  assert.match(applying.instruction, /still being created and applied/);
});

test('unpublishedTableSignal skips non-UUID tableIds and returns null when no unapplied execution exists', async () => {
  const actor = { kind: 'human' as const, userId: randomUUID(), membershipId: randomUUID() };
  let queried = false;
  const runtime = {
    async transaction(_workspaceId: string, _compat: unknown, action: (tx: unknown) => Promise<unknown>) {
      queried = true;
      return await action({
        schema: 'ws_test',
        client: {
          async query() {
            return { rows: [] };
          },
        },
      });
    },
  } as unknown as AgentStorage;

  assert.equal(await unpublishedTableSignal(runtime, randomUUID(), actor, 'not-a-uuid'), null);
  assert.equal(queried, false);
  assert.equal(await unpublishedTableSignal(runtime, randomUUID(), actor, randomUUID()), null);
  assert.equal(queried, true);
});
