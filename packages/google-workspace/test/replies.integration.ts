import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { bodyOf, repliesFixture } from './replies-fixture.ts';

const scenario = (name, run) =>
  test(name, async () => {
    const f = await repliesFixture();
    try {
      await run(f);
    } finally {
      await f.close();
    }
  });

scenario('only unanswered mail addressed to the person gets a reply, and nothing is sent by itself', async f => {
  f.mail('waiting');
  f.mail('alias', { headers: { To: '"Help, desk" <help+eu@example.com>', 'Reply-To': 'attacker@evil.test' } });
  f.mail('answered');
  f.mail('answered', { labels: ['SENT'], hoursAgo: 2, headers: { From: 'member@example.com' } });
  f.mail('drafted');
  f.mail('drafted', { labels: ['DRAFT'], hoursAgo: 2, headers: { From: 'member@example.com' } });
  f.mail('copied', { headers: { To: 'someone@else.test', Cc: 'member@example.com' } });
  f.mail('newsletter', { headers: { 'List-Unsubscribe': '<https://customer.test/stop>' } });
  f.mail('automatic', { headers: { 'Auto-Submitted': 'auto-replied' } });
  f.mail('noreply', { headers: { From: 'Store <no-reply@customer.test>' } });
  f.mail('calendar', { headers: { 'Content-Type': 'text/calendar; method=REQUEST' } });
  f.mail('promotion', { labels: ['INBOX', 'CATEGORY_PROMOTIONS'] });
  f.mail('two-senders', { headers: { From: 'a@customer.test, b@customer.test' } });
  f.mail('own-name', { headers: { From: '"member@example.com" <rosa@customer.test>' } });
  await f.enable();
  await f.cycle();
  const items = await f.items();
  assert.deepEqual(items.map(item => item.thread_id).sort(), ['alias', 'own-name', 'waiting']);
  assert.deepEqual(new Set(items.map(item => item.status)), new Set(['ready']));
  const alias = (await f.inbox()).find(item => item.threadUrl.endsWith('/alias'));
  assert.equal(alias.from.address, 'rosa@customer.test');
  assert.equal(alias.replyToDiffers, true);
  assert.deepEqual(f.sent, []);
  await f.approve(alias);
  assert.match(f.sent[0].mime, /^To: rosa@customer\.test\r\n/);
  assert.doesNotMatch(f.sent[0].mime, /attacker|Cc:|Bcc:/);
});

scenario('approval sends the edited text once, whatever is clicked at the same time', async f => {
  f.mail('waiting');
  await f.enable();
  await f.cycle();
  const [item] = await f.inbox();
  const outcomes = await Promise.all([f.approve(item, 'Edited answer'), f.approve(item, 'Edited answer')]);
  assert.ok(outcomes.some(({ outcome }) => outcome === 'sent'));
  assert.deepEqual(await f.approve(item, 'Third click'), { outcome: 'sent' });
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].threadId, 'waiting');
  assert.match(f.sent[0].mime, /In-Reply-To: <waiting-m1@customer\.test>/);
  assert.equal(bodyOf(f.sent[0].mime), 'Edited answer');
  assert.deepEqual(await f.inbox(), []);
  const [closed] = await f.items();
  assert.equal(closed.content, null);
  assert.equal(closed.sending_body, null);
  await f.cycle();
  assert.equal((await f.items()).length, 1);
});

scenario('an unknown Gmail result is never sent again, and a refused one can be', async f => {
  f.mail('lost');
  await f.enable();
  await f.cycle();
  const [lost] = await f.inbox();
  f.sender(async () => {
    throw new Error('connection reset');
  });
  assert.deepEqual(await f.approve(lost), { outcome: 'unknown' });
  assert.deepEqual(await f.approve(lost), { outcome: 'unknown' });
  assert.equal(f.sent.length, 1);
  assert.equal((await f.inbox())[0].status, 'unknown');
  assert.deepEqual(await f.dismiss(lost), { outcome: 'closed' });

  f.mail('refused');
  await f.cycle();
  const [refused] = await f.inbox();
  f.sender(async () => Response.json({ error: { code: 400 } }, { status: 400 }));
  assert.deepEqual(await f.approve(refused), { outcome: 'not-sent' });
  const [again] = await f.inbox();
  assert.equal(again.problem, 'not-sent');
  f.sender(async () => Response.json({ id: 'sent-2', threadId: 'refused' }));
  assert.deepEqual(await f.approve(again), { outcome: 'sent' });
  assert.equal(f.sent.length, 3);
});

scenario('a server that stops in the middle of sending never causes a second send', async f => {
  f.mail('waiting');
  await f.enable();
  await f.cycle();
  const [item] = await f.inbox();
  const items = f.table('tf_google_prepared_replies');
  await f.db.platform.query(
    `UPDATE ${items} SET status='sending',command_id=gen_random_uuid(),sending_body='x',lease_until=clock_timestamp()+interval '1 minute'`,
  );
  assert.deepEqual(await f.approve(item), { outcome: 'sending' });
  await f.db.platform.query(`UPDATE ${items} SET lease_until=clock_timestamp()-interval '1 second'`);
  assert.deepEqual(await f.approve(item), { outcome: 'sent' });
  assert.equal(f.sent.length, 1);

  f.mail('second');
  await f.cycle();
  const [second] = await f.inbox();
  let release;
  const sending = new Promise(resolve => {
    f.sender(async () => {
      resolve();
      await new Promise(done => (release = done));
      return Response.json({ id: 'late', threadId: 'second' });
    });
  });
  const slow = f.approve(second);
  await sending;
  await f.db.platform.query(
    `UPDATE ${items} SET lease_until=clock_timestamp()-interval '1 second' WHERE status='sending'`,
  );
  assert.deepEqual(await f.approve(second), { outcome: 'unknown' });
  release();
  await slow.catch(() => undefined);
  assert.equal(f.sent.length, 2);
});

scenario('mail that changes before approval stops the send', async f => {
  f.mail('answered');
  f.mail('newer', { hoursAgo: 10 });
  f.mail('deleted', { hoursAgo: 8 });
  await f.enable();
  await f.cycle();
  const waiting = await f.inbox();
  const find = name => waiting.find(item => item.threadUrl.endsWith(`/${name}`));
  f.mail('answered', { labels: ['SENT'], hoursAgo: 0, headers: { From: 'member@example.com' } });
  f.mail('newer', { hoursAgo: 0, text: 'Never mind, a different question.' });
  f.threads.delete('deleted');
  assert.deepEqual(await f.approve(find('answered')), { outcome: 'answered' });
  assert.deepEqual(await f.approve(find('newer')), { outcome: 'newer-message' });
  assert.deepEqual(await f.approve(find('deleted')), { outcome: 'message-gone' });
  assert.deepEqual(f.sent, []);
  await f.cycle();
  const [replacement, ...others] = await f.inbox();
  assert.equal(others.length, 0);
  assert.equal(replacement.message, 'Never mind, a different question.');

  f.mail('newer', { labels: ['SENT'], hoursAgo: -0.01, headers: { From: 'member@example.com' } });
  await f.cycle();
  assert.deepEqual(await f.inbox(), []);
});

scenario('another member and an admin can neither see nor act on the reply', async f => {
  f.mail('waiting');
  await f.enable();
  await f.cycle();
  const [item] = await f.inbox();
  assert.deepEqual(await f.inbox(f.admin.userId), []);
  await assert.rejects(f.approve(item, item.reply, f.admin.userId), AccessDenied);
  await assert.rejects(f.dismiss(item, f.admin.userId), AccessDenied);
  assert.equal((await f.service.read(f.workspace.id, f.admin.userId)).enabled, false);
  assert.deepEqual(f.sent, []);
});

scenario('a disconnected or changed account cannot send, and the same account continues', async f => {
  f.mail('waiting');
  await f.enable();
  await f.cycle();
  const [item] = await f.inbox();
  await f.integrations.disconnect(f.workspace.id, f.member.userId);
  assert.equal((await f.inbox())[0].needsReconnect, true);
  await assert.rejects(f.approve(item));
  assert.equal((await f.service.read(f.workspace.id, f.member.userId)).state, 'reconnect-required');

  f.behavior({ account: 'google-account-2', email: 'other@example.com' });
  await f.connect();
  await assert.rejects(f.approve(item));
  assert.notEqual((await f.service.read(f.workspace.id, f.member.userId)).state, 'on');
  assert.deepEqual(f.sent, []);

  await f.integrations.disconnect(f.workspace.id, f.member.userId);
  f.behavior({});
  await f.connect();
  assert.equal((await f.service.read(f.workspace.id, f.member.userId)).state, 'on');
  assert.deepEqual(await f.approve(item), { outcome: 'sent' });
});

scenario('two workers prepare each message once', async f => {
  for (let index = 0; index < 4; index++) f.mail(`waiting-${index}`);
  await f.enable();
  const work = await f.work();
  await Promise.all([f.service.find(work), f.make().find(work)]);
  await Promise.all([f.service.prepare(work, f.processor), f.make().prepare(work, f.processor)]);
  assert.equal(f.prepared.length, 4);
  assert.equal(new Set(f.prepared.map(input => input.itemId)).size, 4);
  assert.equal((await f.inbox()).length, 4);
});

scenario('the first check stops at 10 replies, newest first, and a day stops at 20', async f => {
  for (let index = 0; index < 14; index++) f.mail(`old-${index}`, { hoursAgo: 30 + index });
  await f.enable();
  for (let run = 0; run < 5; run++) await f.cycle();
  assert.deepEqual(
    (await f.inbox()).map(item => item.threadUrl.split('/').at(-1)),
    Array.from({ length: 10 }, (_, index) => `old-${index}`),
  );
  for (let index = 0; index < 14; index++) f.mail(`new-${index}`, { hoursAgo: 1 });
  for (let run = 0; run < 5; run++) await f.cycle();
  assert.equal((await f.inbox()).length, 20);
  assert.equal(f.prepared.length, 20);
});

scenario('a message that has to be tried again keeps its place in the first check', async f => {
  for (let index = 0; index < 14; index++) f.mail(`old-${index}`, { hoursAgo: 30 + index });
  await f.enable();
  let failures = 0;
  const flaky = async input => {
    const { thread_id: thread } = (await f.items()).find(item => item.id === input.itemId);
    if (thread === 'old-1' && failures++ === 0) throw new SyntaxError('model answer');
    return f.processor(input);
  };
  for (let run = 0; run < 5; run++) await f.cycle(flaky);
  assert.equal((await f.inbox()).length, 9);
  const work = await f.work();
  const due = async () =>
    (await f.db.platform.query(`SELECT due_at>clock_timestamp() AS later FROM ${f.table('tf_google_reply_settings')}`))
      .rows[0].later;
  await f.service.prepare(work, flaky);
  assert.equal(await due(), true);
  await f.db.platform.query(`UPDATE ${f.table('tf_google_prepared_replies')} SET retry_at=clock_timestamp()`);
  await f.cycle(flaky);
  assert.deepEqual(
    (await f.inbox()).map(item => item.threadUrl.split('/').at(-1)),
    Array.from({ length: 10 }, (_, index) => `old-${index}`),
  );
  await f.disable(1);
  f.mail('newest', { hoursAgo: 1 });
  await f.enable(2);
  for (let run = 0; run < 5; run++) await f.cycle();
  assert.equal((await f.inbox())[0].threadUrl.split('/').at(-1), 'newest');
});

scenario('credits running out keeps the message, shows why, and continues later', async f => {
  f.mail('waiting');
  await f.enable();
  await f.cycle(async () => ({ kind: 'blocked', reason: 'credits-exhausted' }));
  assert.equal((await f.service.read(f.workspace.id, f.member.userId)).notice, 'credits-exhausted');
  assert.deepEqual(await f.inbox(), []);
  await f.db.platform.query(`UPDATE ${f.table('tf_google_prepared_replies')} SET retry_at=clock_timestamp()`);
  await f.cycle();
  assert.equal((await f.service.read(f.workspace.id, f.member.userId)).notice, null);
  assert.equal((await f.inbox()).length, 1);
});

scenario('turning it off removes the stored mail, and a dismissed message never returns', async f => {
  f.mail('dismissed');
  f.mail('kept');
  await f.enable();
  await f.cycle();
  const items = await f.inbox();
  await f.dismiss(items.find(item => item.threadUrl.endsWith('/dismissed')));
  const kept = items.find(item => item.threadUrl.endsWith('/kept'));
  await f.disable(1);
  assert.deepEqual(await f.inbox(), []);
  assert.ok((await f.items()).every(item => item.content === null));
  await assert.rejects(f.approve(kept), /reply-stale/);
  const reads = f.reads.length;
  await f.cycle();
  assert.equal(f.reads.length, reads);
  await f.enable(2);
  await f.cycle();
  assert.deepEqual(
    (await f.inbox()).map(item => item.threadUrl.split('/').at(-1)),
    ['kept'],
  );
});

scenario('the proactivity setting decides when a reply appears', async f => {
  f.mail('today', { hoursAgo: 1 });
  f.mail('late', { hoursAgo: 60 });
  await f.enable();
  await f.cycle();
  const now = Date.now();
  const names = async at =>
    (await f.inbox(f.member.userId, new Date(at))).map(item => item.threadUrl.split('/').at(-1));
  assert.deepEqual(await names(now), ['today', 'late']);
  const set = mode => f.service.setProactivity(f.workspace.id, f.member.userId, { mode, timeZone: 'America/New_York' });
  await set('blockers');
  assert.deepEqual(await names(now), ['late']);
  await set('daily');
  const local = at =>
    Number(
      new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(at),
    );
  let next = Math.ceil(now / 3_600_000) * 3_600_000;
  while (local(next) !== 9) next += 3_600_000;
  assert.deepEqual(await names(next - 1000), []);
  assert.deepEqual(await names(next + 1000), ['today', 'late']);
});
