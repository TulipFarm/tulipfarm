import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import Fastify from 'fastify';
import { lockAndResolveHuman } from '@tulipfarm/access';
import { createMessages } from '@tulipfarm/messages';
import { parseDecision } from '@tulipfarm/messages/decisions';
import { createSlackEventAudience, createSlackInbox, slackCredentialCipher } from '@tulipfarm/slack';
import { createSlackPersonalEvents, slackMessages, slackSender } from '@tulipfarm/slack/messages';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import { registerSlack } from '../src/slack.ts';

const allScopes = [
  'chat:write',
  'channels:history',
  'groups:history',
  'im:history',
  'mpim:history',
  'channels:read',
  'groups:read',
  'im:read',
  'mpim:read',
  'users:read',
];
const people = {
  UANA: 'Ana Ruiz',
  UBEN: 'Ben Okafor',
  UCHO: 'Cho Tanaka',
  UBOT: 'Bud',
  UAPP: 'Deploys',
};
const bots = new Set(['UBOT', 'UAPP']);

export async function slackMessagesFixture() {
  const f = await conversationFixture();
  const app = Fastify();
  const config = {
    appId: 'ATEST',
    clientId: 'client',
    clientSecret: 'synthetic',
    signingSecret: 'local-test-signing-secret',
    eventToken: 'xapp-synthetic-secret',
    redirectUri: 'https://api.example.test/callback',
    scopeApproval: { reference: 'test', botScopes: ['chat:write'] },
  };
  const cipher = slackCredentialCipher({ activeKeyId: 'fixture', keys: { fixture: 'ab'.repeat(32) } });
  const installationId = randomUUID();
  const transcript = [];
  const channels = new Map();
  const events = new Map();
  const calls = [];
  const failures = new Map();
  const tokens = new Map();
  let clock = Math.floor(Date.now() / 1000) - 3600;
  let duringCall = async () => undefined;
  let busy = async () => ({ kind: 'not-connected' });
  const stamp = () => `${++clock}.000100`;

  const slack = async (raw, init) => {
    const method = String(raw).replace('https://slack.com/api/', '');
    const form = Object.fromEntries(new URLSearchParams(init.body));
    const token = init.headers.Authorization.replace('Bearer ', '');
    calls.push({ method, form, token });
    transcript.push({ slack: method, ...form, as: tokens.get(token)?.user ?? 'app' });
    await duringCall(method, form);
    const failure = failures.get(method);
    if (failure) return failure(form);
    if (method === 'apps.event.authorizations.list') {
      assert.equal(token, config.eventToken);
      const members = channels.get(events.get(form.event_context)).members;
      return Response.json({
        ok: true,
        authorizations: members.map(id => ({ team_id: 'TONE', user_id: id, is_bot: bots.has(id) })),
      });
    }
    const user = tokens.get(token)?.user;
    if (!user) return Response.json({ ok: false, error: 'invalid_auth' });
    if (method === 'users.info')
      return Response.json({
        ok: true,
        user: { id: form.user, is_bot: bots.has(form.user), profile: { display_name: people[form.user] } },
      });
    const channel = channels.get(form.channel);
    if (!channel || (channel.type !== 'channel' && !channel.members.includes(user)))
      return Response.json({ ok: false, error: 'channel_not_found' });
    const { messages } = channel;
    if (method === 'conversations.info')
      return Response.json({
        ok: true,
        channel: {
          id: form.channel,
          is_archived: false,
          ...(channel.type === 'im' ? { is_im: true, user: channel.members.find(id => id !== user) ?? user } : {}),
          ...(channel.type === 'mpim' ? { is_mpim: true, name: 'mpdm-group' } : {}),
          ...(channel.type === 'channel' || channel.type === 'group' ? { name: channel.name } : {}),
        },
      });
    if (method === 'conversations.history')
      return Response.json({
        ok: true,
        messages: messages
          .filter(message => !message.thread_ts || message.thread_ts === message.ts)
          .toReversed()
          .slice(0, Number(form.limit)),
      });
    if (method === 'conversations.replies') {
      const thread = messages.filter(message => message.ts === form.ts || message.thread_ts === form.ts);
      if (!thread.length) return Response.json({ ok: false, error: 'thread_not_found' });
      const start = Number(form.cursor ?? 0);
      const next = start + 2;
      return Response.json({
        ok: true,
        messages: thread.slice(start, next),
        has_more: next < thread.length,
        response_metadata: { next_cursor: next < thread.length ? String(next) : '' },
      });
    }
    if (method === 'chat.postMessage') {
      const message = { type: 'message', user, bot_id: 'BTULIP', ts: stamp(), text: form.text };
      if (form.thread_ts) message.thread_ts = form.thread_ts;
      messages.push(message);
      return Response.json({ ok: true, channel: form.channel, ts: message.ts });
    }
    assert.fail(`unexpected Slack call ${method}`);
  };

  const settings = { appId: config.appId, cipher, teams: ['TONE'], fetcher: slack };
  const make = (options = settings) =>
    createMessages({
      runtime: f.runtime,
      apps: [slackMessages({ runtime: f.runtime, settings: options, busy: (...input) => busy(...input) })],
    });
  const service = make();
  const send = slackSender({ runtime: f.runtime, settings });
  const register = (routes, options = settings) =>
    registerSlack(
      routes,
      { api: { getSession: async () => null } },
      {
        config,
        audience: createSlackEventAudience({ token: config.eventToken, fetcher: slack }),
        personal: createSlackPersonalEvents({ runtime: f.runtime, settings: options }),
        inbox: createSlackInbox(f.runtime),
        installations: { route: async () => ({ workspaceId: f.workspace.id, installationId, generation: 1 }) },
      },
    );
  app.register(async routes => register(routes), { prefix: '/v1' });
  app.register(async routes => register(routes, { ...settings, teams: ['TOTHER'] }), { prefix: '/elsewhere' });

  const post = async (envelope, prefix = '/v1') => {
    const payload = JSON.stringify(envelope);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', config.signingSecret).update(`v0:${timestamp}:${payload}`).digest('hex');
    const response = await app.inject({
      method: 'POST',
      url: `${prefix}/slack/events`,
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': `v0=${signature}`,
      },
      payload,
    });
    transcript.push({ event: envelope.event, answer: response.json() });
    return response;
  };
  const deliver = async (channelId, body, prefix) => {
    const channel = channels.get(channelId);
    const id = randomUUID();
    const eventContext = `EC-${id}`;
    events.set(eventContext, channelId);
    const [viewer] = channel.members;
    const envelope = {
      type: 'event_callback',
      api_app_id: config.appId,
      team_id: 'TONE',
      event_id: `event-${id}`,
      event_time: Math.ceil(Date.now() / 1000) + 1,
      event_context: eventContext,
      authorizations: [{ team_id: 'TONE', user_id: viewer, is_bot: bots.has(viewer) }],
      event: { type: 'message', channel: channelId, channel_type: channel.type, ...body },
    };
    return { envelope, response: await post(envelope, prefix) };
  };
  const say = async (channelId, user, text, { thread, prefix, quiet, ...extra } = {}) => {
    const message = { user, text, ts: stamp(), ...(thread ? { thread_ts: thread } : {}), ...extra };
    const { messages } = channels.get(channelId);
    messages.push(message);
    if (thread) {
      const root = messages.find(entry => entry.ts === thread);
      root.thread_ts = thread;
      root.reply_count = (root.reply_count ?? 0) + 1;
      root.reply_users = [...new Set([...(root.reply_users ?? []), user])];
    }
    const delivered = quiet ? {} : await deliver(channelId, message, prefix);
    return { ts: message.ts, ...delivered };
  };
  const edit = async (channelId, ts, text) => {
    const message = channels.get(channelId).messages.find(entry => entry.ts === ts);
    const previous = { ...message };
    const edited = stamp();
    Object.assign(message, { text, edited: { user: message.user, ts: edited } });
    return deliver(channelId, {
      subtype: 'message_changed',
      ts: edited,
      event_ts: edited,
      message: { type: 'message', ...message },
      previous_message: previous,
    });
  };
  const remove = async (channelId, ts) => {
    const channel = channels.get(channelId);
    const previous = channel.messages.find(entry => entry.ts === ts);
    channel.messages = channel.messages.filter(entry => entry !== previous);
    const at = stamp();
    return deliver(channelId, {
      subtype: 'message_deleted',
      ts: at,
      event_ts: at,
      deleted_ts: ts,
      previous_message: previous,
    });
  };

  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_slack_installations')} (id,app_id,team_id,bot_user_id,generation,state,scopes,bot_credential,accepts_events_after) VALUES ($1,'ATEST','TONE','UBOT',1,'active',ARRAY['chat:write'],'{}',0)`,
    [installationId],
  );
  const link = async (slackUserId, { scopes = allScopes, rotation } = {}) => {
    const member = { kind: 'human', userId: randomUUID(), membershipId: randomUUID() };
    const identityId = randomUUID();
    const token = `xoxp-${slackUserId}`;
    tokens.set(token, { user: slackUserId });
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      member.membershipId,
      member.userId,
    ]);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_slack_installation_grants')} (installation_id,membership_id) VALUES ($1,$2)`,
      [installationId, member.membershipId],
    );
    const binding = {
      workspaceId: f.workspace.id,
      installationId,
      generation: 1,
      kind: 'user',
      identityId,
      membershipId: member.membershipId,
      slackUserId,
    };
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_slack_identities')} (id,installation_id,generation,slack_user_id,user_id,membership_id,state,credential,scopes) VALUES ($1,$2,1,$3,$4,$5,'authorized',$6,$7)`,
      [
        identityId,
        installationId,
        slackUserId,
        member.userId,
        member.membershipId,
        { ...cipher.encrypt(binding, token), ...(rotation ? { rotation } : {}) },
        scopes,
      ],
    );
    return { ...member, identityId, slackUserId, token };
  };
  const ana = await link('UANA');
  const ben = await link('UBEN');
  channels.set('DANABEN', { type: 'im', members: ['UANA', 'UBEN'], messages: [] });
  channels.set('DANABUD', { type: 'im', members: ['UBOT', 'UANA'], messages: [] });
  channels.set('DANACHO', { type: 'im', members: ['UANA', 'UCHO'], messages: [] });
  channels.set('CGROUP', { type: 'mpim', members: ['UANA', 'UBEN', 'UCHO'], messages: [] });
  channels.set('CGROUPBUD', { type: 'mpim', members: ['UBOT', 'UANA', 'UCHO'], messages: [] });
  channels.set('CTEAM', { type: 'channel', name: 'team', members: ['UBOT', 'UANA', 'UBEN', 'UCHO'], messages: [] });
  channels.set('CSECRET', { type: 'group', name: 'secret', members: ['UBOT', 'UCHO'], messages: [] });
  await app.ready();

  const decided = [];
  const drafted = [];
  const decision = {
    outcome: 'reply',
    category: 'question',
    confidence: 0.95,
    urgent: false,
    due: null,
    summary: 'A colleague asks a question.',
    action: 'Answer it.',
    meeting: null,
  };
  let answer = {};
  let reply = 'Yes, it is ready.';
  const model = {
    async decide(call, input) {
      await call.authorize();
      return call.dispatch(async () => {
        decided.push({ membershipId: call.membershipId, input });
        return { kind: 'decided', decision: parseDecision(JSON.stringify({ ...decision, ...answer })) };
      });
    },
    async draft(call, input) {
      await call.authorize();
      return call.dispatch(async () => {
        drafted.push({ membershipId: call.membershipId, input });
        return { kind: 'drafted', reply, check: null };
      });
    },
  };
  const rows = async (name, where = 'true', values = []) =>
    (await f.db.platform.query(`SELECT * FROM ${f.table(name)} WHERE ${where}`, values)).rows;
  const inbox = member =>
    f.runtime.transaction(f.workspace.id, commonCompatibility, async tx =>
      service.inbox(tx, await lockAndResolveHuman(tx, member.userId)),
    );
  return {
    ...f,
    installationId,
    ana,
    ben,
    link,
    service,
    make,
    settings,
    channels,
    calls,
    decided,
    drafted,
    post,
    say,
    edit,
    remove,
    rows,
    inbox,
    transcript,
    enable: (member, revision = 0, target = service) =>
      target.configure(f.workspace.id, member.userId, 'slack', { enabled: true, revision }),
    disable: (member, revision = 1) =>
      service.configure(f.workspace.id, member.userId, 'slack', { enabled: false, revision }),
    async cycle(member) {
      const [source] = await rows('tf_message_sources', 'membership_id=$1', [member.membershipId]);
      const work = { workspaceId: f.workspace.id, sourceId: source.id };
      await service.find(work);
      await service.prepare(work, model);
      const items = await inbox(member);
      transcript.push({
        inbox: people[member.slackUserId],
        items: items.map(({ status, from, subject, message, reply: draft }) => ({
          status,
          from: from.name,
          subject,
          message,
          draft,
        })),
      });
      return items;
    },
    async approve(member, item, text = item.reply) {
      const result = await service.approve(
        f.workspace.id,
        member.userId,
        item.id,
        { revision: item.revision, reply: text },
        { slack: send },
      );
      transcript.push({ approve: people[member.slackUserId], reply: text, ...result });
      return result;
    },
    settingsOf: member => service.read(f.workspace.id, member.userId, 'slack'),
    posted: () => calls.filter(call => call.method === 'chat.postMessage').map(call => call.form),
    fail: (method, value) => (value ? failures.set(method, value) : failures.delete(method)),
    during(value) {
      duringCall = value ?? (async () => undefined);
    },
    calendar(value) {
      busy = value;
    },
    decide(value) {
      answer = value;
    },
    draftAs(value) {
      reply = value;
    },
    async close() {
      if (process.env.SLACK_REPLIES_TRANSCRIPT)
        await writeFile(process.env.SLACK_REPLIES_TRANSCRIPT, `${JSON.stringify(transcript, null, 2)}\n`);
      await app.close();
      await f.close();
    },
  };
}
