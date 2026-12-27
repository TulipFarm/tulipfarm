import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { createConversations } from '@tulipfarm/conversations';
import { conversationFixture } from '../../conversations/test/fixture.ts';
import { readPersonFacts, logMissingFacts } from '../src/run-facts.ts';

test('person facts give the role and the newest chosen time zone, then the workspace one', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const read = (membershipId: string) =>
    f.runtime.transaction(f.workspace.id, commonCompatibility, tx => readPersonFacts(tx, membershipId));
  const { rows } = await f.db.platform.query(`SELECT role FROM ${f.table('tf_memberships')} WHERE id=$1`, [
    f.workspace.membershipId,
  ]);

  const before = await read(f.workspace.membershipId);
  assert.equal(before.person?.role, rows[0].role);
  assert.equal(before.timeZone, undefined);

  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_workspace_assignment_limits')} (concurrent,time_zone) VALUES (5,'Asia/Kolkata')`,
  );
  assert.equal((await read(f.workspace.membershipId)).timeZone, 'Asia/Kolkata');

  const chats = createConversations(f.runtime);
  const chatId = randomUUID();
  await chats.create(f.workspace.id, f.workspace.userId, { chatId, commandId: randomUUID() });
  for (const [timeZone, minute] of [
    ['Europe/Paris', 2],
    ['America/New_York', 1],
  ] as const)
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_commands')}
       (membership_id,command_id,operation,conversation_id,input_digest,outcome,created_at)
       VALUES ($1,$2,'send',$3,$4,$5,$6)`,
      [
        f.workspace.membershipId,
        randomUUID(),
        chatId,
        'a'.repeat(64),
        { timeZone },
        new Date(Date.UTC(2026, 0, 1, 0, minute)),
      ],
    );
  assert.equal((await read(f.workspace.membershipId)).timeZone, 'Europe/Paris');

  assert.deepEqual(await read(randomUUID()), {});
});

test('a schema defect in person facts is logged with its SQLSTATE and never stops the reply', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  await f.db.platform.query(
    `ALTER TABLE ${f.table('tf_workspace_assignment_limits')} RENAME COLUMN time_zone TO moved_time_zone`,
  );
  const lines: string[] = [];
  const write = t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  const facts = await f.runtime
    .transaction(f.workspace.id, commonCompatibility, tx => readPersonFacts(tx, f.workspace.membershipId))
    .catch(logMissingFacts('agent.person_facts'));
  write.mock.restore();
  assert.equal(facts, undefined);
  assert.match(lines.join(''), /"operation":"agent\.person_facts".*42703/u);
});
