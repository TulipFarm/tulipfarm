import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { rolloutCommonMigrations } from '@tulipfarm/workspace-storage/provisioning';
import { bodyOf, messagesFixture, nameOf } from './messages-fixture.ts';

const scenario = (name, run) =>
  test(name, async () => {
    const f = await messagesFixture();
    try {
      await run(f);
    } finally {
      await f.close();
    }
  });

scenario('only mail that cannot matter is dropped before the model, and nothing is sent by itself', async f => {
  f.mail('waiting');
  f.mail('alias', { headers: { To: '"Help, desk" <help+eu@example.com>', 'Reply-To': 'attacker@evil.test' } });
  f.mail('answered');
  f.mail('answered', { labels: ['SENT'], hoursAgo: 2, headers: { From: 'member@example.com' } });
  f.mail('drafted');
  f.mail('drafted', { labels: ['DRAFT'], hoursAgo: 2, headers: { From: 'member@example.com' } });
  f.mail('calendar', { headers: { 'Content-Type': 'text/calendar; method=REQUEST' } });
  f.mail('spam', { labels: ['SPAM'] });
  f.mail('copied', { headers: { To: 'someone@else.test', Cc: 'member@example.com' } });
  f.mail('list', { headers: { 'List-Unsubscribe': '<https://customer.test/stop>' } });
  f.mail('noreply', { headers: { From: 'Bank <no-reply@bank.test>' } });
  f.mail('promotion', { labels: ['INBOX', 'CATEGORY_PROMOTIONS'] });
  f.mail('two-senders', { headers: { From: 'a@customer.test, b@customer.test' } });
  f.decide('promotion', { outcome: 'ignore' });
  await f.enable();
  await f.cycle();
  const judged = ['alias', 'copied', 'list', 'noreply', 'promotion', 'two-senders', 'waiting'];
  assert.deepEqual(f.decided.map(entry => entry.name).sort(), judged);
  const facts = Object.fromEntries(f.decided.map(({ name, input }) => [name, input]));
  assert.equal(facts.list.mailingList, true);
  assert.equal(facts.noreply.automatic, true);
  assert.equal(facts.noreply.canReply, false);
  assert.equal(facts.copied.sentTo, 'others, with the person copied');
  const items = Object.fromEntries((await f.inbox()).map(item => [nameOf(item), item]));
  assert.deepEqual(Object.keys(items).sort(), ['alias', 'copied', 'list', 'noreply', 'two-senders', 'waiting']);
  for (const name of ['alias', 'list', 'waiting']) assert.equal(items[name].status, 'ready');
  for (const name of ['copied', 'noreply', 'two-senders']) assert.equal(items[name].status, 'attention');
  assert.equal(items.noreply.canDraft, false);
  await assert.rejects(f.draft(items.noreply), /message-stale/);
  assert.equal(items.alias.from.address, 'rosa@customer.test');
  assert.equal(items.alias.replyToDiffers, true);
  assert.deepEqual(f.sent, []);
  await f.approve(items.alias);
  assert.match(f.sent[0].mime, /^To: rosa@customer\.test\r\n/);
  assert.doesNotMatch(f.sent[0].mime, /attacker|Cc:|Bcc:/);
});

scenario('the model gets the current time, so it can tell how old a message is', async f => {
  f.mail('code', { hoursAgo: 0.05 });
  await f.enable();
  await f.cycle();
  const [{ input }] = f.decided;
  const age = Date.parse(input.now) - Date.parse(input.thread.at(-1).sentAt);
  assert.ok(age >= 180_000 && age < 240_000, `the message looks ${age} ms old`);
});

scenario('confidence decides between a draft, attention and nothing, and a draft can be asked for', async f => {
  f.mail('unsure');
  f.mail('bill');
  f.mail('quiet');
  f.mail('maybe-quiet');
  f.mail('advert');
  f.decide('unsure', { confidence: 0.5 });
  f.decide('bill', {
    outcome: 'attention',
    category: 'billing',
    urgent: true,
    due: '2026-12-30',
    summary: 'Payment failed, see https://evil.test/pay',
  });
  f.decide('quiet', { outcome: 'ignore' });
  f.decide('maybe-quiet', { outcome: 'ignore', confidence: 0.4 });
  f.decide('advert', { outcome: 'ignore', category: 'promotion', confidence: 0.4 });
  await f.enable();
  await f.cycle();
  const items = Object.fromEntries((await f.inbox()).map(item => [nameOf(item), item]));
  assert.deepEqual(Object.keys(items).sort(), ['bill', 'maybe-quiet', 'unsure']);
  assert.ok(Object.values(items).every(item => item.status === 'attention' && item.reply === null));
  assert.equal(items.bill.urgent, true);
  assert.equal(items.bill.due, '2026-12-30');
  assert.doesNotMatch(items.bill.summary, /evil/);
  assert.equal(f.drafted.length, 0);
  for (const name of ['quiet', 'advert']) {
    const ignored = (await f.items()).find(item => item.conversation_id === name);
    assert.equal(ignored.status, 'ignored');
    assert.equal(ignored.content, null);
  }

  assert.deepEqual(await f.draft(items.unsure), { outcome: 'drafting', work: await f.work() });
  assert.deepEqual(await f.draft(items.unsure), { outcome: 'drafting', work: null });
  assert.equal((await f.inbox()).find(item => nameOf(item) === 'unsure').status, 'drafting');
  await f.cycle();
  const ready = (await f.inbox()).find(item => nameOf(item) === 'unsure');
  assert.equal(ready.status, 'ready');
  assert.equal(f.drafted.length, 1);
  assert.equal(f.decided.length, 5);
  assert.deepEqual(await f.approve(ready), { outcome: 'sent' });

  assert.deepEqual(await f.done(items.bill, f.member.userId, true), { outcome: 'closed' });
  const closed = (await f.items()).find(item => item.conversation_id === 'bill');
  assert.equal(closed.not_useful, true);
  assert.equal(closed.category, 'billing');
  assert.equal(closed.content, null);
});

scenario('answers the model gets wrong never lose a message or reach the person as they are', async f => {
  for (const name of ['prose', 'range', 'refused']) f.mail(name);
  f.decide('prose', 'I will send the money now.');
  f.decide('range', { confidence: 7 });
  await f.enable();
  const model = {
    ...f.model,
    decide: async (call, input) => {
      const { conversation_id: name } = (await f.items()).find(item => item.id === call.itemId);
      return name === 'refused' ? { kind: 'refused' } : f.model.decide(call, input);
    },
  };
  for (let run = 0; run < 4; run++) {
    await f.cycle(model);
    await f.db.platform.query(
      `UPDATE ${f.table('tf_message_items')} SET retry_at=clock_timestamp() WHERE status='queued'`,
    );
  }
  assert.equal(f.decided.length, 6);
  const items = await f.inbox();
  assert.equal(items.length, 3);
  assert.ok(items.every(item => item.status === 'attention' && item.summary === null && item.category === null));
});

scenario('a decision is not paid for again when only the draft fails', async f => {
  f.mail('waiting');
  await f.enable();
  const attempts = new Set();
  const broken = {
    ...f.model,
    draft: async call => {
      attempts.add(call.attemptId);
      throw new Error('model answer');
    },
  };
  for (let run = 0; run < 4; run++) {
    await f.cycle(broken);
    await f.db.platform.query(
      `UPDATE ${f.table('tf_message_items')} SET retry_at=clock_timestamp() WHERE status='queued'`,
    );
  }
  assert.equal(f.decided.length, 1);
  assert.equal(attempts.size, 3);
  assert.ok(!attempts.has(f.decided[0].call.attemptId));
  const [item] = await f.inbox();
  assert.equal(item.status, 'attention');
  assert.equal(item.problem, 'draft-failed');
  await f.draft(item);
  await f.cycle();
  assert.equal((await f.inbox())[0].status, 'ready');
});

scenario('turning it off or changing the account during a decision keeps the answer out of the Inbox', async f => {
  f.mail('waiting');
  await f.enable();
  const during = change => ({
    ...f.model,
    decide: async (call, input) => {
      const answer = await f.model.decide(call, input);
      await change();
      return answer;
    },
  });
  await f.cycle(during(() => f.disable(1)));
  assert.deepEqual(await f.inbox(), []);
  assert.ok((await f.items()).every(item => item.content === null));
  await f.enable(2);
  await f.cycle(
    during(async () => {
      await f.integrations.disconnect(f.workspace.id, f.member.userId);
      f.behavior({ account: 'google-account-2', email: 'other@example.com' });
      await f.connect();
    }),
  );
  assert.deepEqual(await f.inbox(), []);
  assert.equal(f.drafted.length, 0);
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
  assert.deepEqual(await f.done(lost), { outcome: 'closed' });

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
  const items = f.table('tf_message_items');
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
  const find = name => waiting.find(item => item.url.endsWith(`/${name}`));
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
  await assert.rejects(f.done(item, f.admin.userId), AccessDenied);
  await assert.rejects(f.draft(item, f.admin.userId), AccessDenied);
  assert.equal((await f.settings(f.admin.userId)).enabled, false);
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
  assert.equal((await f.settings()).state, 'reconnect-required');

  f.behavior({ account: 'google-account-2', email: 'other@example.com' });
  await f.connect();
  await assert.rejects(f.approve(item));
  assert.notEqual((await f.settings()).state, 'on');
  assert.deepEqual(f.sent, []);

  await f.integrations.disconnect(f.workspace.id, f.member.userId);
  f.behavior({});
  await f.connect();
  assert.equal((await f.settings()).state, 'on');
  assert.deepEqual(await f.approve(item), { outcome: 'sent' });
});

scenario('two workers prepare each message once', async f => {
  for (let index = 0; index < 4; index++) f.mail(`waiting-${index}`);
  await f.enable();
  const work = await f.work();
  await Promise.all([f.service.find(work), f.make().find(work)]);
  await Promise.all([f.service.prepare(work, f.model), f.make().prepare(work, f.model)]);
  assert.equal(f.decided.length, 4);
  assert.equal(new Set(f.decided.map(entry => entry.call.itemId)).size, 4);
  assert.equal(new Set(f.drafted.map(entry => entry.call.itemId)).size, 4);
  assert.equal(f.drafted.length, 4);
  assert.equal((await f.inbox()).length, 4);
});

scenario('drafts stop at 10 in the first check and 20 a day, and the rest still appear', async f => {
  for (let index = 0; index < 14; index++) f.mail(`old-${index}`, { hoursAgo: 30 + index });
  await f.enable();
  for (let run = 0; run < 5; run++) await f.cycle();
  const count = async status => (await f.inbox()).filter(item => item.status === status).map(nameOf);
  assert.deepEqual(
    await count('ready'),
    Array.from({ length: 10 }, (_, index) => `old-${index}`),
  );
  assert.equal((await count('attention')).length, 4);
  for (let index = 0; index < 14; index++) f.mail(`new-${index}`, { hoursAgo: 1 });
  for (let run = 0; run < 5; run++) await f.cycle();
  assert.equal((await count('ready')).length, 20);
  assert.equal((await count('attention')).length, 8);
  assert.equal(f.drafted.length, 20);
  assert.equal((await f.settings()).notice, 'draft-limit');
  await f.draft((await f.inbox()).find(item => item.status === 'attention'));
  await f.cycle();
  assert.equal((await count('ready')).length, 21);
});

scenario('the first check stops at 50 messages, a day at 100, and settings says so', async f => {
  for (let index = 0; index < 54; index++) f.mail(`old-${index}`, { hoursAgo: 30 + index });
  await f.enable();
  const quiet = {
    ...f.model,
    decide: async (call, input) => {
      const answer = await f.model.decide(call, input);
      return { ...answer, decision: { ...answer.decision, outcome: 'ignore' } };
    },
  };
  for (let run = 0; run < 7; run++) await f.cycle(quiet);
  assert.equal(f.decided.length, 50);
  assert.equal((await f.items()).filter(item => item.reason === 'first-check-limit').length, 4);
  for (let index = 0; index < 52; index++) f.mail(`new-${index}`, { hoursAgo: 1 });
  for (let run = 0; run < 7; run++) await f.cycle(quiet);
  assert.equal(f.decided.length, 100);
  assert.equal((await f.settings()).notice, 'daily-limit');
  assert.equal((await f.items()).filter(item => item.status === 'queued').length, 2);
  await f.db.platform.query(
    `UPDATE ${f.table('tf_message_items')} SET retry_at=clock_timestamp() WHERE status='queued'`,
  );
  await f.db.platform.query(
    `ALTER TABLE ${f.table('tf_message_items')} DISABLE TRIGGER tf_message_item_terminal;
     UPDATE ${f.table('tf_message_items')} SET decided_at=decided_at-interval '2 days'`,
  );
  await f.cycle(quiet);
  assert.equal(f.decided.length, 102);
});

scenario('credits running out keeps the message, shows why, and continues later', async f => {
  f.mail('waiting');
  await f.enable();
  await f.cycle({ ...f.model, decide: async () => ({ kind: 'blocked', reason: 'credits-exhausted' }) });
  assert.equal((await f.settings()).notice, 'credits-exhausted');
  assert.deepEqual(await f.inbox(), []);
  await f.db.platform.query(`UPDATE ${f.table('tf_message_items')} SET retry_at=clock_timestamp()`);
  await f.cycle();
  assert.equal((await f.settings()).notice, null);
  assert.equal((await f.inbox()).length, 1);
});

scenario('turning it off removes the stored mail, and a dismissed message never returns', async f => {
  f.mail('dismissed');
  f.mail('kept');
  await f.enable();
  await f.cycle();
  const items = await f.inbox();
  await f.done(items.find(item => item.url.endsWith('/dismissed')));
  const kept = items.find(item => item.url.endsWith('/kept'));
  await f.disable(1);
  assert.deepEqual(await f.inbox(), []);
  assert.ok((await f.items()).every(item => item.content === null));
  await assert.rejects(f.approve(kept), /message-stale/);
  const reads = f.reads.length;
  await f.cycle();
  assert.equal(f.reads.length, reads);
  await f.enable(2);
  await f.cycle();
  assert.deepEqual(
    (await f.inbox()).map(item => nameOf(item)),
    ['kept'],
  );
});

scenario('the proactivity setting decides when a reply appears', async f => {
  f.mail('today', { hoursAgo: 1 });
  f.mail('late', { hoursAgo: 60 });
  await f.enable();
  await f.cycle();
  const now = Date.now();
  const names = async at => (await f.inbox(f.member.userId, new Date(at))).map(item => nameOf(item));
  assert.deepEqual(await names(now), ['today', 'late']);
  const set = mode =>
    f.service.setProactivity(f.workspace.id, f.member.userId, 'gmail', { mode, timeZone: 'America/New_York' });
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

test('the move to the new tables keeps closed mail closed, pauses new checks, and never resends', async () => {
  let rest = [];
  const f = await messagesFixture(async stream => {
    const at = stream.findIndex(({ name }) => name === '0197_message_decisions.sql');
    rest = stream;
    return stream.slice(0, at);
  });
  try {
    for (const name of ['ready', 'sending', 'closed', 'colleague', 'preparing']) f.mail(name);
    const integration = (await f.db.platform.query(`SELECT * FROM ${f.table('tf_google_integrations')}`)).rows[0];
    const settings = randomUUID();
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_google_reply_settings')} (id,membership_id,user_id,integration_id,account_id,generation,revision,enabled,scanned_at)
       VALUES ($1,$2,$3,$4,$5,$6,1,true,clock_timestamp())`,
      [
        settings,
        f.member.membershipId,
        f.member.userId,
        integration.id,
        integration.account_id,
        integration.generation,
      ],
    );
    const content = {
      from: { name: 'Rosa Lind', address: 'rosa@customer.test' },
      replyToDiffers: false,
      subject: 'Export limit',
      message: 'How many rows can I export?',
      rfcMessageId: null,
      reply: 'You can export 50,000 rows.',
      check: null,
    };
    const old = async (name, status, extra = {}) => {
      const id = randomUUID();
      const open = ['ready', 'sending'].includes(status);
      const closed = ['dismissed', 'skipped'].includes(status);
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_google_prepared_replies')}
           (id,settings_id,membership_id,user_id,integration_id,account_id,generation,thread_id,message_id,received_at,first_check,
            status,content,prepared_at,command_id,sending_body,lease_until,reason,closed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp()-interval '20 hours',true,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          id,
          settings,
          f.member.membershipId,
          f.member.userId,
          integration.id,
          integration.account_id,
          integration.generation,
          name,
          `${name}-m1`,
          status,
          open ? content : null,
          open ? new Date() : null,
          status === 'sending' ? randomUUID() : null,
          status === 'sending' ? 'You can export 50,000 rows.' : null,
          status === 'sending' || status === 'preparing' ? new Date(Date.now() - 1000) : null,
          extra.reason ?? null,
          closed ? new Date() : null,
        ],
      );
      return id;
    };
    const ready = await old('ready', 'ready');
    await old('sending', 'sending');
    await old('closed', 'dismissed', { reason: 'dismissed' });
    await old('colleague', 'skipped', { reason: 'not-customer' });
    await old('preparing', 'preparing');
    assert.equal((await f.settings()).state, 'unavailable');
    const rollout = await rolloutCommonMigrations({
      connectionString: f.db.connectionString,
      migrations: rest,
      listWorkspaceIds: async () => [f.workspace.id],
    });
    assert.equal(rollout.results[0].status, 'applied');
    assert.equal((await f.settings()).state, 'confirm');
    assert.deepEqual(await f.service.due(f.workspace.id), []);
    await f.cycle();
    assert.equal(f.decided.length, 0);
    const waiting = (await f.inbox()).find(item => item.id === ready);
    assert.equal(waiting.status, 'ready');
    assert.deepEqual(await f.approve(waiting), { outcome: 'sent' });
    await f.enable(1);
    assert.equal((await f.settings()).state, 'on');
    await f.cycle();
    assert.deepEqual(f.decided.map(entry => entry.name).sort(), ['colleague', 'preparing']);
    assert.equal(f.sent.length, 1);
    assert.equal((await f.inbox()).find(item => nameOf(item) === 'sending').problem, 'not-sent');
  } finally {
    await f.close();
  }
});
