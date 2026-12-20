import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sandbox } from '../scripts/support-local.ts';

test('only opted-in inbound tickets run; redelivery never repeats a reply', async () => {
  const s = sandbox();
  assert.equal((await s.run()).status, 'disabled');
  s.enabled = true;
  s.ticket.source = 'example';
  assert.equal((await s.run()).status, 'disabled');
  assert.deepEqual(s.effects, []);
  s.ticket.source = 'inbound';
  await Promise.all([s.run(), s.run()]);
  assert.equal((await s.run()).status, 'verified');
  assert.deepEqual(s.effects, ['resolve', 'send']);
  assert.equal(s.case.status, 'resolved');
  assert.match(s.outbox[0].body, /Receipt R-100: USD 25.00/);
  assert.equal(s.outbox[0].to, 'customer-1@example.invalid');
  assert.equal(s.outbox[0].thread, 'thread-1');
});

test('only restoration of resolution authority releases the blocked ticket', async () => {
  const s = sandbox();
  s.enabled = true;
  s.canResolve = false;
  const access = await s.run();
  assert.ok(access.status === 'blocked' && access.recipient === 'access-01');
  assert.deepEqual(s.effects, []);
  s.canResolve = true;
  assert.equal((await s.run()).status, 'verified');
});

test('finance must authorize the exact charge and amount; payment repair requires proof of absence', async () => {
  const s = sandbox('refund');
  s.enabled = true;
  assert.equal((await s.run()).status, 'waiting');
  s.approve('support-01');
  assert.notEqual((await s.run()).status, 'verified');
  s.approve('finance-01', 2600);
  assert.notEqual((await s.run()).status, 'verified');
  s.approve('finance-01');
  s.payment = 'failed';
  const finance = await s.run();
  assert.ok(finance.status === 'blocked' && finance.recipient === 'finance-01');
  s.payment = 'ready';
  assert.equal((await s.run()).status, 'blocked');
  assert.deepEqual(s.effects, []);
  s.confirmAbsent();
  s.lose.add('refund');
  s.lose.add('send');
  assert.equal((await s.run()).status, 'verified');
  assert.deepEqual(s.effects, ['refund', 'resolve', 'send']);
  assert.match(s.outbox[0].body, /refunded USD 25.00/);
  s.ledger[0].cents++;
  assert.equal((await s.run()).status, 'blocked');
});

for (const fault of ['draft', 'wrong thread', 'stale case', 'duplicate', 'missing']) {
  test(`independent readback blocks ${fault} even after dispatch`, async () => {
    const s = sandbox();
    s.enabled = true;
    s.lose.add('send');
    s.afterSend = () => {
      if (fault === 'draft') s.outbox[0].status = 'draft';
      if (fault === 'wrong thread') s.outbox[0].thread = 'other';
      if (fault === 'stale case') s.case.status = 'open';
      if (fault === 'duplicate') s.outbox.push({ ...s.outbox[0], id: 'another' });
      if (fault === 'missing') s.outbox.length = 0;
    };
    assert.equal((await s.run()).status, 'blocked');
    assert.equal((await s.run()).status, 'blocked');
    assert.deepEqual(s.effects, ['resolve', 'send']);
  });
}
