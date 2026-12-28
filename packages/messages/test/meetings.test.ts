import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultMeetingHours, type MeetingHours } from '@tulipfarm/workspace-storage/proactivity-contracts';
import { decisionPrompt, parseDecision, type DecisionInput } from '../src/decisions.ts';
import { freeTimes, searchRange, timesNotOffered, type MeetingRequest } from '../src/meetings.ts';

const monday = new Date('2026-12-28T06:30:00Z');
const kolkata = 'Asia/Kolkata';
const request = (change: Partial<MeetingRequest> = {}): MeetingRequest => ({
  windows: [{ date: '2026-12-30', from: '12:00', to: '18:00' }],
  otherWindows: [],
  minutes: 30,
  timeZone: null,
  ...change,
});
const busy = (...periods: [string, string][]) =>
  periods.map(([start, end]) => ({ start: Date.parse(start), end: Date.parse(end) }));
const find = (
  change: Partial<MeetingRequest> = {},
  periods: [string, string][] = [],
  {
    hours = defaultMeetingHours,
    timeZone = kolkata,
    now = monday,
  }: { hours?: MeetingHours; timeZone?: string; now?: Date } = {},
) =>
  freeTimes({ request: request(change), busy: busy(...periods), hours, timeZone, now }).map(slot =>
    new Date(slot.start).toISOString(),
  );

test('offers times inside the requested hours, in the half-hour zone of the person', () => {
  assert.deepEqual(find(), ['2026-12-30T06:30:00.000Z', '2026-12-30T09:00:00.000Z', '2026-12-30T12:00:00.000Z']);
});

test('never overlaps a busy time, however it is shaped, and treats a touching edge as free', () => {
  const only = [{ date: '2026-12-30', from: '14:00', to: '14:30' }];
  const free = '2026-12-30T08:30:00.000Z';
  assert.deepEqual(find({ windows: only }), [free]);
  assert.deepEqual(find({ windows: only }, [['2026-12-30T08:00:00Z', free]]), [free]);
  assert.deepEqual(find({ windows: only }, [['2026-12-30T09:00:00Z', '2026-12-30T10:00:00Z']]), [free]);
  for (const period of [
    ['2026-12-30T08:59:00Z', '2026-12-30T10:00:00Z'],
    ['2026-12-30T08:00:00Z', '2026-12-30T08:31:00Z'],
    ['2026-12-30T08:40:00Z', '2026-12-30T08:45:00Z'],
    ['2026-12-28T00:00:00Z', '2027-01-20T00:00:00Z'],
  ] as [string, string][])
    assert.ok(!find({ windows: only }, [period]).includes(free), period.join(' to '));
});

test('a full day moves to other days in the week, and a full week offers nothing', () => {
  const day: [string, string] = ['2026-12-29T18:30:00Z', '2026-12-30T18:30:00Z'];
  const other = find({}, [day]);
  assert.deepEqual(other, ['2026-12-31T06:30:00.000Z', '2027-01-01T06:30:00.000Z', '2027-01-04T06:30:00.000Z']);
  assert.deepEqual(find({}, [day, ['2026-12-30T18:30:00Z', '2027-01-08T00:00:00Z']]), []);
});

const restOfWeek = ['2026-12-28', '2026-12-29', '2026-12-31', '2027-01-01'].map(date => ({
  date,
  from: null,
  to: null,
}));

test('offers only the first choice while it has a free time, even when that is one time', () => {
  assert.deepEqual(find({ otherWindows: restOfWeek }), find());
  const nearlyFull: [string, string][] = [
    ['2026-12-30T06:30:00Z', '2026-12-30T09:00:00Z'],
    ['2026-12-30T09:30:00Z', '2026-12-30T12:30:00Z'],
  ];
  assert.deepEqual(find({ otherWindows: restOfWeek }, nearlyFull), ['2026-12-30T09:00:00.000Z']);
});

test('uses only the days named as a fallback when the first choice is full, past or too far ahead', () => {
  const friday = [{ date: '2027-01-01', from: '15:00', to: '16:00' }];
  const times = ['2027-01-01T09:30:00.000Z', '2027-01-01T10:00:00.000Z'];
  assert.deepEqual(find({ otherWindows: friday }, [['2026-12-30T06:30:00Z', '2026-12-30T12:30:00Z']]), times);
  for (const date of ['2026-12-21', '2027-06-01'])
    assert.deepEqual(find({ windows: [{ date, from: null, to: null }], otherWindows: friday }), times);
});

test('reads the calendar as far as the latest fallback, and searches the week when both are full', () => {
  const later = [{ date: '2027-01-20', from: '10:00', to: '11:00' }];
  assert.equal(
    searchRange(request({ otherWindows: later }), kolkata, monday)?.to.toISOString(),
    '2027-01-20T18:30:00.000Z',
  );
  assert.deepEqual(
    find({ otherWindows: later }, [
      ['2026-12-30T06:30:00Z', '2026-12-30T12:30:00Z'],
      ['2027-01-20T04:30:00Z', '2027-01-20T05:30:00Z'],
    ]),
    ['2026-12-30T06:00:00.000Z', '2026-12-31T06:30:00.000Z', '2027-01-01T06:30:00.000Z'],
  );
});

test('never offers the past, the next hour, a day off, or an hour outside meeting hours', () => {
  const today = [{ date: '2026-12-28', from: null, to: null }];
  assert.equal(find({ windows: today })[0], '2026-12-28T07:30:00.000Z');
  const evening = new Date('2026-12-28T12:15:00Z');
  assert.equal(find({ windows: today }, [], { now: evening })[0], '2026-12-29T03:30:00.000Z');
  assert.equal(
    find({ windows: [{ date: '2026-12-21', from: null, to: null }] }).every(time => Date.parse(time) > +monday),
    true,
  );
  assert.equal(find({ windows: [{ date: '2027-01-02', from: null, to: null }] })[0], '2027-01-04T03:30:00.000Z');
  assert.equal(find({ windows: [{ date: '2026-12-30', from: '20:00', to: '21:00' }] })[0], '2026-12-30T12:00:00.000Z');
  const saturday = { days: [6], start: 600, end: 660 };
  assert.deepEqual(find({}, [], { hours: saturday }), ['2027-01-02T04:30:00.000Z', '2027-01-02T05:00:00.000Z']);
  assert.deepEqual(find({ minutes: 90 }, [], { hours: saturday }), []);
});

test('reads the hours in the zone the message names', () => {
  const windows = [{ date: '2026-12-30', from: '10:00', to: null }];
  assert.deepEqual(find({ windows, timeZone: 'Europe/Berlin' }), ['2026-12-30T09:00:00.000Z']);
  assert.deepEqual(find({ windows }), ['2026-12-30T04:30:00.000Z']);
});

test('keeps an exact start that is not on the half hour', () => {
  assert.deepEqual(find({ windows: [{ date: '2026-12-30', from: '15:15', to: null }] }), ['2026-12-30T09:45:00.000Z']);
});

test('holds the local hour when the clock changes, and never offers an hour that does not exist', () => {
  const zone = { timeZone: 'America/New_York', now: new Date('2027-03-12T12:00:00Z') };
  const at = (date: string, from: string) => find({ windows: [{ date, from, to: null }] }, [], zone)[0];
  assert.equal(at('2027-03-12', '14:00'), '2027-03-12T19:00:00.000Z');
  assert.equal(at('2027-03-15', '14:00'), '2027-03-15T18:00:00.000Z');
  const night = find({ windows: [{ date: '2027-03-14', from: '01:00', to: '04:00' }] }, [], {
    ...zone,
    hours: { days: [7], start: 60, end: 240 },
  });
  assert.equal(night[0], '2027-03-14T06:00:00.000Z');
  assert.ok(night.every(time => !time.startsWith('2027-03-14T06:3') || time === '2027-03-14T06:30:00.000Z'));
  assert.equal(new Set(night).size, night.length);
  assert.equal(night.at(-1), '2027-03-14T07:30:00.000Z');
});

test('looks up only the weeks it can offer, and nothing for a date months away', () => {
  const range = searchRange(request(), kolkata, monday);
  assert.equal(range?.from.toISOString(), monday.toISOString());
  assert.equal(range?.to.toISOString(), '2027-01-05T18:30:00.000Z');
  const far = request({ windows: [{ date: '2027-06-01', from: null, to: null }] });
  assert.equal(searchRange(far, kolkata, monday), null);
});

const answer = (meeting: unknown) =>
  JSON.stringify({
    outcome: 'reply',
    category: 'request',
    confidence: 0.95,
    urgent: false,
    due: null,
    summary: 'Muskan asks for a call.',
    action: null,
    meeting,
  });

test('drops only the bad parts of a meeting request, and never the decision', () => {
  const good = { date: '2026-12-30', from: '12:00', to: '18:00' };
  assert.deepEqual(parseDecision(answer({ windows: [good], minutes: 30, timeZone: 'Asia/Kolkata' })).meeting, {
    windows: [good],
    otherWindows: [],
    minutes: 30,
    timeZone: 'Asia/Kolkata',
  });
  assert.deepEqual(
    parseDecision(
      answer({
        windows: [good, { ...good, date: '2026-02-30' }, { ...good, from: '25:00' }, { ...good, to: '09:00' }, 'soon'],
        otherWindows: ['later', { ...good, date: '2026-12-31' }],
        minutes: -5,
        timeZone: 'Mars/Base',
      }),
    ).meeting,
    { windows: [good], otherWindows: [{ ...good, date: '2026-12-31' }], minutes: 30, timeZone: null },
  );
  assert.deepEqual(parseDecision(answer({})).meeting, {
    windows: [],
    otherWindows: [],
    minutes: 30,
    timeZone: null,
  });
  assert.equal(parseDecision(answer({ windows: [], minutes: 100_000 })).meeting?.minutes, 30);
  for (const meeting of [null, undefined, 'Wednesday', 7, []]) {
    const decision = parseDecision(answer(meeting));
    assert.equal(decision.outcome, 'reply');
    assert.equal(decision.meeting, null);
  }
});

test('gives the model the day a message was sent in the zone of the person', () => {
  const input: DecisionInput = {
    app: 'Gmail',
    today: '2026-12-29',
    now: '2026-12-28T19:35:00Z',
    timeZone: kolkata,
    ownAddresses: [],
    sender: { name: 'Muskan', address: 'muskan@example.com' },
    sentTo: 'the person',
    automatic: false,
    mailingList: false,
    canReply: true,
    subject: 'Call',
    thread: [{ from: 'the sender', name: 'Muskan', sentAt: '2026-12-28T19:30:00Z', text: 'Free tomorrow?' }],
  };
  assert.equal(JSON.parse(decisionPrompt(input)).thread[0].sentOn, 'Tue 2026-12-29');
});

test('finds a time in the reply that was not offered', () => {
  const times = [{ start: Date.parse('2026-12-30T08:30:00Z'), end: Date.parse('2026-12-30T09:00:00Z') }];
  const check = (reply: string, zones = [kolkata]) => timesNotOffered(reply, times, zones);
  assert.deepEqual(check('I am free Wednesday at 2:00 PM India Standard Time.'), []);
  assert.deepEqual(check('Wednesday 2–2:30 pm works. It is also 14:00.'), []);
  assert.deepEqual(check('How about 2:00 PM or 4 pm?'), ['4 pm']);
  assert.deepEqual(check('How about 16:30?'), ['16:30']);
  assert.deepEqual(check('That is 9:30 AM for you.'), ['9:30 AM']);
  assert.deepEqual(check('That is 9:30 AM for you.', [kolkata, 'Europe/Berlin']), []);
  assert.deepEqual(check('The plan has 14 seats and costs $20.'), []);
});
