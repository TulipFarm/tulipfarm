import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { conversationFixture } from '../../conversations/test/fixture.ts';
import { unpublishedTableSignal } from '../src/unpublished-table-signal.ts';

test('unpublishedTableSignal executes against real Postgres for missing and blocked table executions', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const w = f.workspace;
  const actor = { kind: 'human' as const, userId: w.userId, membershipId: w.membershipId };

  assert.equal(await unpublishedTableSignal(f.runtime, w.id, actor, randomUUID()), null);

  const chatId = randomUUID();
  await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  const sent = await f.store.send(w.id, w.userId, chatId, {
    commandId: randomUUID(),
    messageId: randomUUID(),
    parts: [{ kind: 'text', text: 'Create Customer Accounts table' }],
  });

  const proposalId = randomUUID();
  const tableId = randomUUID();
  const digest = 'a'.repeat(64);
  const manifest = {
    plans: [
      {
        kind: 'create',
        input: { tableId },
        after: { label: 'Customer Accounts' },
      },
    ],
  };
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_table_proposals')} (id, conversation_id, turn_id, membership_id, user_id, input_digest, digest, manifest, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, clock_timestamp() + interval '1 hour')`,
    [proposalId, chatId, sent.turnId, w.membershipId, w.userId, digest, digest, JSON.stringify(manifest)],
  );
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_table_executions')} (proposal_id, table_id, id, publication_id, phase, error_code)
     VALUES ($1, $2, $3, $4, 'blocked', 'table-activation-unavailable')`,
    [proposalId, tableId, randomUUID(), randomUUID()],
  );

  const signal = await unpublishedTableSignal(f.runtime, w.id, actor, tableId);
  assert.ok(signal);
  assert.equal(signal.error, 'table-creation-failed');
  assert.equal(signal.tableId, tableId);
  assert.equal(signal.proposalId, proposalId);
  assert.equal(signal.tableName, 'Customer Accounts');
  assert.equal(signal.executionErrorCode, 'table-activation-unavailable');
});
