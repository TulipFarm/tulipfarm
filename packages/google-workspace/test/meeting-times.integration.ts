import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rolloutCommonMigrations } from '@tulipfarm/workspace-storage/provisioning';
import { googleWorkspaceScopes } from '../src/contracts.ts';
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
const day = 86_400_000;
const everyDay = { days: [1, 2, 3, 4, 5, 6, 7], start: 0, end: 1440 };
const dateIn = days => new Date(Date.now() + days * day).toISOString().slice(0, 10);
const at = (days, time) => `${dateIn(days)}T${time}:00.000Z`;
const meeting = (windows = [{ date: dateIn(2), from: '14:00', to: '14:30' }]) => ({
  windows,
  minutes: 30,
  timeZone: null,
});
const free =
  (...busy) =>
  async () =>
    Response.json({ calendars: { primary: { busy: busy.map(([start, end]) => ({ start, end })) } } });
async function ready(f, name = 'call', change = {}) {
  f.mail(name, { text: 'Can we talk on Wednesday?' });
  f.decide(name, { category: 'request', meeting: meeting(), ...change });
  await f.enable();
  await f.hours(everyDay);
  await f.cycle();
  return (await f.inbox()).find(item => nameOf(item) === name);
}

scenario('a meeting request gets calculated times, and any other message never reads the calendar', async f => {
  f.mail('question');
  f.calendar(free([at(2, '14:00'), at(2, '14:30')]));
  const item = await ready(f, 'call', { meeting: meeting([{ date: dateIn(2), from: '14:00', to: '15:00' }]) });
  assert.equal(f.busyReads.length, 1);
  const [read] = f.busyReads;
  assert.deepEqual(read.items, [{ id: 'primary' }]);
  assert.equal(read.authorization, 'Bearer initial-private-access');
  assert.equal(item.status, 'ready');
  assert.equal(item.meeting.state, 'free');
  assert.deepEqual(item.meeting.times, [{ start: at(2, '14:30'), end: at(2, '15:00'), taken: false }]);
  assert.ok(Date.now() - Date.parse(item.meeting.checkedAt) < 60_000);
  const inputs = Object.fromEntries(f.drafted.map(({ name, input }) => [name, input]));
  assert.equal(inputs.question.meeting, null);
  assert.equal(inputs.call.meeting.freeTimes.length, 1);
  assert.match(inputs.call.meeting.freeTimes[0].time, /2:30/);
  assert.equal(inputs.call.meeting.timeZone, 'Coordinated Universal Time');
  assert.equal((await f.inbox()).find(entry => nameOf(entry) === 'question').meeting, undefined);
});

scenario('the first choice is offered alone, and a fallback day only when the first choice is full', async f => {
  const wanted = [{ date: dateIn(3), from: '14:00', to: '16:00' }];
  const otherWindows = [1, 2, 4].map(days => ({ date: dateIn(days), from: '09:00', to: '09:30' }));
  const change = { meeting: { ...meeting(wanted), otherWindows } };
  const item = await ready(f, 'call', change);
  assert.deepEqual(
    item.meeting.times.map(time => time.start),
    [at(3, '14:00'), at(3, '14:30'), at(3, '15:30')],
  );
  assert.equal(f.drafted.at(-1).input.meeting.freeTimes.length, 3);
  f.calendar(free([at(3, '14:00'), at(3, '16:00')]));
  f.mail('full');
  f.decide('full', change);
  await f.cycle();
  const full = (await f.inbox()).find(entry => nameOf(entry) === 'full');
  assert.deepEqual(
    full.meeting.times.map(time => time.start),
    [at(1, '09:00'), at(2, '09:00'), at(4, '09:00')],
  );
});

scenario('a request saved before fallback days existed still gets its times', async f => {
  const item = await ready(f, 'unsure', { confidence: 0.5 });
  await f.db.platform.query(
    `UPDATE ${f.table('tf_message_items')} SET meeting=meeting #- '{request,otherWindows}' WHERE id=$1`,
    [item.id],
  );
  await f.draft(item);
  await f.cycle();
  const [drafted] = await f.inbox();
  assert.equal(drafted.meeting.state, 'free');
  assert.deepEqual(drafted.meeting.times, [{ start: at(2, '14:00'), end: at(2, '14:30'), taken: false }]);
});

scenario('a failed or missing calendar never counts as free and never costs the reply', async f => {
  const broken = {
    error: async () => Response.json({ calendars: { primary: { errors: [{ reason: 'notFound' }], busy: [] } } }),
    missing: async () => Response.json({ calendars: {} }),
    refused: async () => Response.json({ error: { code: 403 } }, { status: 403 }),
    garbled: async () => Response.json({ calendars: { primary: { busy: [{ start: 'soon', end: 'later' }] } } }),
    lost: async () => {
      throw new Error('connection reset');
    },
  };
  await f.enable();
  await f.hours(everyDay);
  for (const [name, answer] of Object.entries(broken)) {
    f.mail(name);
    f.decide(name, { meeting: meeting() });
    f.calendar(answer);
    await f.cycle();
    const item = (await f.inbox()).find(entry => nameOf(entry) === name);
    assert.equal(item.status, 'ready', name);
    assert.equal(item.meeting.state, 'unavailable', name);
    assert.deepEqual(item.meeting.times, [], name);
    assert.deepEqual(f.drafted.at(-1).input.meeting, null, name);
    assert.deepEqual(await f.approve(item), { outcome: 'sent' }, name);
  }
  f.calendar(free([at(-1, '00:00'), at(30, '00:00')]));
  f.mail('full');
  f.decide('full', { meeting: meeting() });
  await f.cycle();
  assert.equal((await f.inbox())[0].meeting.state, 'full');
});

scenario('an account without calendar permission still gets a reply and is told to connect it', async f => {
  f.behavior({ scopes: googleWorkspaceScopes.filter(scope => !scope.includes('calendar')) });
  await f.connect();
  const item = await ready(f);
  assert.equal(item.status, 'ready');
  assert.equal(item.meeting.state, 'not-connected');
  assert.equal(f.busyReads.length, 0);
});

scenario('a time taken before approval stops the send once, then the edited reply goes out once', async f => {
  const item = await ready(f);
  f.calendar(free([at(2, '14:15'), at(2, '15:00')]));
  assert.deepEqual(await f.approve(item), { outcome: 'time-taken' });
  assert.equal(f.sent.length, 0);
  const [warned] = await f.inbox();
  assert.equal(warned.status, 'ready');
  assert.equal(warned.problem, null);
  assert.equal(warned.meeting.times[0].taken, true);
  await assert.rejects(f.approve(item), /message-conflict/);
  const outcomes = await Promise.all([f.approve(warned, 'Another day?'), f.approve(warned, 'Another day?')]);
  assert.ok(outcomes.some(({ outcome }) => outcome === 'sent'));
  assert.equal(f.sent.length, 1);
  assert.equal(bodyOf(f.sent[0].mime), 'Another day?');
  const [closed] = await f.items();
  assert.equal(closed.meeting, null);
});

scenario('a calendar that cannot be checked at approval stops the send once', async f => {
  const item = await ready(f);
  f.calendar(async () => new Response(null, { status: 500 }));
  assert.deepEqual(await f.approve(item), { outcome: 'calendar-unavailable' });
  assert.equal(f.sent.length, 0);
  const [warned] = await f.inbox();
  assert.equal(warned.meeting.unconfirmed, true);
  assert.deepEqual(await f.approve(warned), { outcome: 'sent' });
  assert.equal(f.sent.length, 1);
});

scenario('a time that has passed counts as taken, and a free one is sent without a stop', async f => {
  const item = await ready(f);
  assert.deepEqual(await f.approve(item), { outcome: 'sent' });
  f.mail('late');
  f.decide('late', { meeting: meeting() });
  await f.cycle();
  const [late] = await f.inbox();
  await f.db.platform.query(
    `UPDATE ${f.table('tf_message_items')} SET meeting=jsonb_set(meeting,'{times}',$2) WHERE id=$1`,
    [late.id, JSON.stringify([{ start: at(-1, '10:00'), end: at(-1, '10:30'), taken: false }])],
  );
  assert.deepEqual(await f.approve(late), { outcome: 'time-taken' });
});

scenario('a draft asked for later checks the calendar at that moment', async f => {
  const item = await ready(f, 'unsure', { confidence: 0.5 });
  assert.equal(item.status, 'attention');
  assert.equal(item.meeting, undefined);
  assert.equal(f.busyReads.length, 0);
  f.calendar(free([at(2, '14:00'), at(2, '14:30')]));
  await f.draft(item);
  await f.cycle();
  const [drafted] = await f.inbox();
  assert.equal(f.busyReads.length, 1);
  assert.equal(drafted.meeting.state, 'free');
  assert.ok(drafted.meeting.times.every(time => time.start !== at(2, '14:00')));
});

scenario('a time the model made up is pointed out on the card', async f => {
  f.reply('call', 'I am free at 2:00 PM or 9:45 PM.');
  const item = await ready(f);
  assert.match(item.check, /9:45 PM/);
  assert.doesNotMatch(item.check, /2:00/);
});

scenario('meeting hours belong to one person and survive every other setting', async f => {
  await f.enable();
  assert.deepEqual((await f.settings()).meetingHours, { days: [1, 2, 3, 4, 5], start: 540, end: 1080 });
  const mine = { days: [2, 4], start: 600, end: 900 };
  assert.deepEqual((await f.hours(mine, 'Asia/Kolkata')).meetingHours, mine);
  assert.equal((await f.settings()).proactivity.timeZone, 'Asia/Kolkata');
  await f.service.setProactivity(f.workspace.id, f.member.userId, 'gmail', { mode: 'daily', timeZone: 'UTC' });
  await f.disable(1);
  await f.enable(2);
  const saved = await f.settings();
  assert.deepEqual(saved.meetingHours, mine);
  assert.equal(saved.proactivity.mode, 'daily');
  assert.notDeepEqual((await f.settings(f.admin.userId)).meetingHours, mine);
  await assert.rejects(f.hours(mine, 'UTC', f.admin.userId), /message-stale/);
  for (const bad of [
    { ...mine, days: [] },
    { ...mine, days: [8] },
    { ...mine, start: 900 },
    { ...mine, end: 1500 },
    { ...mine, start: 601 },
  ])
    await assert.rejects(f.hours(bad));
});

test('a workspace that has not been migrated keeps the replies it has today', async () => {
  let rest;
  const f = await messagesFixture(async stream => {
    const cut = stream.findIndex(({ name }) => name === '0201_meeting_times.sql');
    rest = stream;
    return stream.slice(0, cut);
  });
  try {
    f.mail('call');
    f.decide('call', { meeting: meeting() });
    await f.enable();
    assert.equal((await f.settings()).meetingHours, undefined);
    await assert.rejects(f.hours(everyDay), /messages-unavailable/);
    await f.cycle();
    const [item] = await f.inbox();
    assert.equal(item.status, 'ready');
    assert.equal(item.meeting, undefined);
    assert.equal(f.busyReads.length, 0);
    const rollout = await rolloutCommonMigrations({
      connectionString: f.db.connectionString,
      migrations: rest,
      listWorkspaceIds: async () => [f.workspace.id],
    });
    assert.equal(rollout.results[0].status, 'applied');
    assert.ok((await f.settings()).meetingHours);
    assert.deepEqual(await f.approve(item), { outcome: 'sent' });
  } finally {
    await f.close();
  }
});
