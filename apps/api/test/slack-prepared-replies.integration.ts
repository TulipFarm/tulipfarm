import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slackMessagesFixture } from './slack-messages-fixture.ts';

const scenario = (name, run) =>
  test(name, async () => {
    const f = await slackMessagesFixture();
    try {
      await run(f);
    } finally {
      await f.close();
    }
  });
const personal = { accepted: true, duplicate: false, execution: 'personal' };
const unavailable = error => error.code === 'app-unavailable';

scenario('a direct message becomes a draft for the member who opted in, and is sent as them once approved', async f => {
  await f.enable(f.ana);
  await f.say('DANABEN', 'UANA', 'Morning', { quiet: true });
  const { response } = await f.say(
    'DANABEN',
    'UBEN',
    'Is the <https://example.test/r|report> ready &amp; checked, <@UANA>?',
  );
  assert.deepEqual(response.json(), personal);
  const [item, ...others] = await f.cycle(f.ana);
  assert.deepEqual(others, []);
  assert.equal(item.app, 'slack');
  assert.equal(item.status, 'ready');
  assert.deepEqual(item.from, { name: 'Ben Okafor', address: 'UBEN' });
  assert.equal(item.message, 'Is the report (https://example.test/r) ready & checked, @Ana Ruiz?');
  assert.equal(item.url, 'https://app.slack.com/client/TONE/DANABEN');
  assert.deepEqual(
    f.decided[0].input.thread.map(({ from, name, text }) => [from, name, text]),
    [
      ['the person', 'Ana Ruiz', 'Morning'],
      ['the sender', 'Ben Okafor', item.message],
    ],
  );
  assert.deepEqual(f.decided[0].input.ownAddresses, ['@Ana Ruiz']);
  assert.deepEqual(f.posted(), []);
  assert.deepEqual(await f.approve(f.ana, item, 'Yes <!channel> & done'), { outcome: 'sent' });
  assert.deepEqual(f.posted(), [
    {
      channel: 'DANABEN',
      text: 'Yes &lt;!channel&gt; &amp; done',
      mrkdwn: 'false',
      unfurl_links: 'false',
      unfurl_media: 'false',
    },
  ]);
  assert.equal(f.calls.at(-1).token, f.ana.token);
  assert.deepEqual(await f.inbox(f.ana), []);
  assert.deepEqual(await f.rows('tf_slack_events'), []);
});

scenario('nothing is stored or read for a member who has not opted in, turned it off, or unlinked', async f => {
  await f.say('DANABEN', 'UBEN', 'Private question');
  assert.deepEqual(await f.rows('tf_slack_message_pointers'), []);
  await f.enable(f.ana);
  await f.say('DANABEN', 'UBEN', 'Another private question');
  const pointers = await f.rows('tf_slack_message_pointers');
  assert.equal(pointers.length, 1);
  assert.ok(!JSON.stringify(pointers).includes('question'));
  const [source] = await f.rows('tf_message_sources');
  assert.deepEqual([pointers[0].source_id, source.membership_id], [source.id, f.ana.membershipId]);
  await f.disable(f.ana);
  await f.say('DANABEN', 'UBEN', 'While it is off', { thread: f.channels.get('DANABEN').messages[0].ts });
  assert.equal((await f.rows('tf_slack_message_pointers')).length, 1);
  await f.enable(f.ana, 2);
  await f.db.platform.query(
    `UPDATE ${f.table('tf_slack_identities')} SET state='revoked',credential=NULL WHERE id=$1`,
    [f.ana.identityId],
  );
  const reads = f.calls.filter(call => call.token === f.ana.token).length;
  await f.say('DANACHO', 'UCHO', 'After unlinking');
  assert.equal((await f.rows('tf_slack_message_pointers')).length, 1);
  assert.deepEqual(await f.cycle(f.ana), []);
  assert.equal(f.calls.filter(call => call.token === f.ana.token).length, reads);
  assert.equal((await f.settingsOf(f.ana)).state, 'reconnect-required');
});

scenario('it stays off for every Slack workspace that is not allowed', async f => {
  const blocked = f.make({ ...f.settings, teams: [] });
  await assert.rejects(f.enable(f.ana, 0, blocked), unavailable);
  await assert.rejects(f.enable(f.ana, 0, f.make(null)), unavailable);
  await f.enable(f.ana);
  await f.say('DANABEN', 'UBEN', 'Hello?', { prefix: '/elsewhere' });
  assert.deepEqual(await f.rows('tf_slack_message_pointers'), []);
});

scenario('one group message gives each opted-in member their own item', async f => {
  await f.enable(f.ana);
  await f.enable(f.ben);
  await f.say('CGROUP', 'UCHO', 'Can both of you join the review?');
  const [ana] = await f.cycle(f.ana);
  const [ben] = await f.cycle(f.ben);
  assert.notEqual(ana.id, ben.id);
  assert.deepEqual(
    f.decided.map(call => call.membershipId),
    [f.ana.membershipId, f.ben.membershipId],
  );
  await assert.rejects(f.approve(f.ben, ana));
  assert.deepEqual(f.posted(), []);
  await f.say('CGROUP', 'UCHO', '<@UBEN> can you bring the slides?');
  f.decided.length = 0;
  assert.equal((await f.cycle(f.ana))[0].status, 'attention');
  assert.equal(f.decided[0].input.sentTo, 'others, with the person copied');
  assert.equal((await f.cycle(f.ben))[0].status, 'ready');
});

scenario('messages to Bud, from apps, from the member, and without a mention are left alone', async f => {
  await f.enable(f.ana);
  const { response } = await f.say('DANABUD', 'UANA', 'Bud, what is due today?');
  assert.notEqual(response.json().execution, 'personal');
  await f.say('CTEAM', 'UBEN', 'Lunch is here');
  assert.deepEqual(await f.rows('tf_slack_message_pointers'), []);
  await f.say('CGROUPBUD', 'UCHO', '<@UBOT> summarise this');
  await f.say('CTEAM', 'UAPP', 'Build failed <@UANA>', { bot_id: 'BAPP' });
  await f.say('DANABEN', 'UANA', 'I will look at it');
  await f.say('CSECRET', 'UCHO', 'Do not tell <@UANA>');
  assert.deepEqual(await f.cycle(f.ana), []);
  assert.deepEqual(f.decided, []);
});

scenario('a mention in a channel is answered in its thread, and Bud never runs for a personal message', async f => {
  await f.enable(f.ana);
  const { ts } = await f.say('CTEAM', 'UBEN', '<@UANA> which version did we ship?');
  await f.say('CTEAM', 'UCHO', 'I would like to know too', { thread: ts });
  await f.say('CTEAM', 'UAPP', 'Deploy finished', { thread: ts, bot_id: 'BAPP' });
  const [item] = await f.cycle(f.ana);
  assert.equal(item.subject, '#team');
  assert.equal(item.message, '@Ana Ruiz which version did we ship?');
  assert.equal(item.url, `https://app.slack.com/client/TONE/CTEAM/thread/CTEAM-${ts}`);
  assert.deepEqual(await f.approve(f.ana, item), { outcome: 'sent' });
  assert.equal(f.posted()[0].thread_ts, ts);
  const before = (await f.rows('tf_slack_events')).length;
  await f.say('DANABEN', 'UBEN', 'Between us: is it ready?');
  await f.say('CGROUP', 'UCHO', 'And here?');
  assert.equal((await f.rows('tf_slack_events')).length, before);
});

scenario('a draft goes away when the message is answered, edited or deleted', async f => {
  await f.enable(f.ana);
  const first = await f.say('DANABEN', 'UBEN', 'Ready?');
  const [item] = await f.cycle(f.ana);
  await f.say('DANABEN', 'UANA', 'Yes', { quiet: true });
  assert.deepEqual(await f.approve(f.ana, item), { outcome: 'answered' });

  const second = await f.say('DANABEN', 'UBEN', 'And the invite?');
  const [asked] = await f.cycle(f.ana);
  await f.edit('DANABEN', second.ts, 'And the invite for Friday?');
  assert.deepEqual(await f.approve(f.ana, asked), { outcome: 'newer-message' });
  const [edited] = await f.cycle(f.ana);
  assert.equal(edited.message, 'And the invite for Friday?');
  await f.say('DANABEN', 'UANA', 'Sent!', { thread: second.ts });
  assert.deepEqual(await f.cycle(f.ana), []);

  const third = await f.say('CTEAM', 'UBEN', '<@UANA> ready?');
  assert.equal((await f.cycle(f.ana)).length, 1);
  await f.remove('CTEAM', third.ts);
  assert.deepEqual(await f.cycle(f.ana), []);
  const fourth = await f.say('CTEAM', 'UBEN', '<@UANA> now?');
  const [late] = await f.cycle(f.ana);
  f.channels.get('CTEAM').messages.length = 0;
  assert.deepEqual(await f.approve(f.ana, late), { outcome: 'message-gone' });
  assert.deepEqual(f.posted(), []);
  assert.ok(first.ts < fourth.ts);
});

scenario('a follow-up in a direct message thread is one item, answered in that thread', async f => {
  await f.enable(f.ana);
  const { ts } = await f.say('DANABEN', 'UBEN', 'Question about the plan');
  await f.say('DANABEN', 'UBEN', 'It is about page two', { thread: ts });
  const items = await f.cycle(f.ana);
  assert.deepEqual(
    items.map(item => item.message),
    ['It is about page two'],
  );
  await f.approve(f.ana, items[0]);
  assert.equal(f.posted()[0].thread_ts, ts);
});

scenario('a double click sends once, and an unclear result is never sent again', async f => {
  await f.enable(f.ana);
  await f.say('DANABEN', 'UBEN', 'Ready?');
  const [item] = await f.cycle(f.ana);
  const outcomes = await Promise.all([f.approve(f.ana, item), f.approve(f.ana, item)]);
  assert.equal(f.posted().length, 1);
  assert.ok(outcomes.some(({ outcome }) => outcome === 'sent'));

  for (const lost of [
    () => {
      throw new TypeError('socket closed');
    },
    () => Response.json({ ok: false, error: 'fatal_error' }),
  ]) {
    await f.say('DANACHO', 'UCHO', 'Still there?');
    const [next] = (await f.cycle(f.ana)).filter(entry => entry.status === 'ready');
    const before = f.posted().length;
    f.fail('chat.postMessage', lost);
    assert.deepEqual(await f.approve(f.ana, next), { outcome: 'unknown' });
    f.fail('chat.postMessage');
    assert.deepEqual(await f.approve(f.ana, next), { outcome: 'unknown' });
    assert.equal(f.posted().length, before + 1);
    const [unclear] = (await f.inbox(f.ana)).filter(entry => entry.id === next.id);
    await f.service.close(f.workspace.id, f.ana.userId, unclear.id, { revision: unclear.revision });
  }
});

scenario('a refused send stays ready, and missing permission or a revoked link sends nothing', async f => {
  await f.enable(f.ana);
  await f.say('DANABEN', 'UBEN', 'Ready?');
  const [item] = await f.cycle(f.ana);
  f.fail('chat.postMessage', () => Response.json({ ok: false, error: 'restricted_action' }));
  assert.deepEqual(await f.approve(f.ana, item), { outcome: 'not-sent' });
  f.fail('chat.postMessage');
  const [again] = await f.inbox(f.ana);
  assert.deepEqual([again.status, again.problem], ['ready', 'not-sent']);
  const sent = f.posted().length;
  const revoke = () =>
    f.db.platform.query(`UPDATE ${f.table('tf_slack_identities')} SET scopes=array_remove(scopes,'chat:write')`);
  f.during(async method => {
    if (method === 'conversations.history') await revoke();
  });
  await assert.rejects(f.approve(f.ana, again), unavailable);
  f.during();
  assert.equal(f.posted().length, sent);
  const [blocked] = await f.inbox(f.ana);
  assert.equal(blocked.needsReconnect, true);
  await assert.rejects(f.approve(f.ana, blocked), unavailable);
  await assert.rejects(f.enable(await f.link('UCHO', { scopes: ['im:history'] })), unavailable);
  const expired = {
    state: 'ready',
    expiresAt: Date.now() - 1000,
    refresh: { keyId: 'a', nonce: 'b', tag: 'c', ciphertext: 'd' },
  };
  await assert.rejects(f.enable(await f.link('UEXPIRED', { rotation: expired })), unavailable);
  assert.equal(f.posted().length, sent);
});

scenario('repeated and late events, rate limits and a rejected token are handled', async f => {
  await f.enable(f.ana);
  const { envelope } = await f.say('DANABEN', 'UBEN', 'Ready?');
  assert.equal((await f.post(envelope)).statusCode, 200);
  assert.equal((await f.cycle(f.ana)).length, 1);
  assert.equal((await f.post(envelope)).statusCode, 200);
  assert.equal((await f.cycle(f.ana)).length, 1);
  assert.equal(f.decided.length, 1);

  await f.say('DANACHO', 'UCHO', 'Hello?');
  f.fail('conversations.history', () => new Response(null, { status: 429, headers: { 'retry-after': '30' } }));
  await f.cycle(f.ana);
  assert.equal((await f.settingsOf(f.ana)).notice, 'app-unavailable');
  f.fail('conversations.history');
  assert.equal((await f.cycle(f.ana)).length, 2);
  assert.equal((await f.settingsOf(f.ana)).notice, null);

  await f.say('DANACHO', 'UCHO', 'Hello again?');
  f.fail('conversations.info', () => Response.json({ ok: false, error: 'token_revoked' }));
  await f.cycle(f.ana);
  assert.equal((await f.settingsOf(f.ana)).state, 'reconnect-required');
  const [identity] = await f.rows('tf_slack_identities', 'id=$1', [f.ana.identityId]);
  assert.deepEqual(identity.credential.rotation, { state: 'reconnect-required' });
});

scenario('no database transaction is open while Slack answers', async f => {
  await f.enable(f.ana);
  const open = [];
  f.during(async method => {
    const { rows } = await f.db.platform.query(
      `SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction'`,
    );
    open.push([method, rows[0].open]);
  });
  await f.say('DANABEN', 'UBEN', 'Ready?');
  const [item] = await f.cycle(f.ana);
  await f.approve(f.ana, item);
  assert.ok(open.some(([method]) => method === 'chat.postMessage'));
  assert.deepEqual(
    open.filter(([, count]) => count > 0),
    [],
  );
});

scenario('a request to meet uses the member’s own calendar when it is connected', async f => {
  await f.enable(f.ana);
  const date = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  const windows = [{ date, from: '10:00', to: '11:00' }];
  f.decide({ meeting: { windows, minutes: 30, timeZone: null } });
  await f.service.setMeetingHours(f.workspace.id, f.ana.userId, 'slack', {
    days: [1, 2, 3, 4, 5, 6, 7],
    start: 0,
    end: 1440,
    timeZone: 'UTC',
  });
  await f.say('DANABEN', 'UBEN', 'Can we talk?');
  assert.equal((await f.cycle(f.ana))[0].meeting.state, 'not-connected');
  const asked = [];
  f.calendar(async (workspaceId, actor) => {
    asked.push([workspaceId, actor.membershipId]);
    return { kind: 'busy', periods: [] };
  });
  await f.say('DANABEN', 'UBEN', 'Can we talk soon?');
  assert.equal((await f.cycle(f.ana))[0].meeting.state, 'free');
  assert.deepEqual(asked[0], [f.workspace.id, f.ana.membershipId]);
});
