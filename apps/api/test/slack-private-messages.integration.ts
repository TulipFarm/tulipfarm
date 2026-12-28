import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createSlackEventAudience, createSlackInbox } from '@tulipfarm/slack';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import { registerSlack } from '../src/slack.ts';

test('a member’s private messages never reach Bud, and messages to Bud still do', async () => {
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
  const installationId = randomUUID();
  const lookups = [];
  const welcomed = [];
  let viewers = async () => Response.json({ ok: false, error: 'internal_error' });
  const audience = createSlackEventAudience({
    token: config.eventToken,
    fetcher: async (url, init) => {
      const form = new URLSearchParams(init.body);
      lookups.push([String(url), init.headers.Authorization, form.get('event_context'), form.get('cursor')]);
      return viewers(form);
    },
  });
  app.register(
    async routes =>
      registerSlack(
        routes,
        { api: { getSession: async () => null } },
        {
          config,
          audience,
          inbox: createSlackInbox(f.runtime),
          welcome: { handle: async (_route, envelope) => void welcomed.push(envelope.event_id) },
          installations: { route: async () => ({ workspaceId: f.workspace.id, installationId, generation: 1 }) },
        },
      ),
    { prefix: '/v1' },
  );
  const send = envelope => {
    const payload = JSON.stringify(envelope);
    const timestamp = String(Math.floor(Date.now() / 1000));
    return app.inject({
      method: 'POST',
      url: '/v1/slack/events',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': `v0=${createHmac('sha256', config.signingSecret).update(`v0:${timestamp}:${payload}`).digest('hex')}`,
      },
      payload,
    });
  };
  const event = (id, body) => ({
    type: 'event_callback',
    api_app_id: config.appId,
    team_id: 'TONE',
    event_id: id,
    event_time: Math.ceil(Date.now() / 1000) + 1,
    event: body,
  });
  try {
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_slack_installations')} (id,app_id,team_id,bot_user_id,generation,state,scopes,bot_credential,accepts_events_after) VALUES ($1,'ATEST','TONE','UBOT',1,'active',ARRAY['chat:write'],'{}',0)`,
      [installationId],
    );
    await app.ready();
    const person = { team_id: 'TONE', user_id: 'UPERSON', is_bot: false };
    const bot = { team_id: 'TONE', user_id: 'UBOT', is_bot: true };
    const direct = (id, ts, authorizations = [person], extra = {}) => ({
      ...event(id, { type: 'message', channel: 'DPRIVATE', user: 'UPERSON', ts, text: 'salary talk', ...extra }),
      event_context: `EC-${id}`,
      authorizations,
    });
    const stored = async () =>
      (
        await f.db.platform.query(
          `SELECT event_id FROM ${f.table('tf_slack_events')} WHERE event_id LIKE 'dm-%' ORDER BY event_id`,
        )
      ).rows.map(row => row.event_id);
    const changes = async () =>
      Number(
        (
          await f.db.platform.query(
            `SELECT count(*) FROM ${f.table('tf_slack_message_changes')} WHERE channel='DPRIVATE'`,
          )
        ).rows[0].count,
      );
    const personal = { accepted: true, duplicate: false, execution: 'personal' };
    lookups.length = 0;
    welcomed.length = 0;

    viewers = async () => Response.json({ ok: true, authorizations: [person, { ...person, user_id: 'UOTHER' }] });
    assert.deepEqual((await send(direct('dm-private', '1234567900.000001'))).json(), personal);
    assert.deepEqual(lookups, [
      ['https://slack.com/api/apps.event.authorizations.list', 'Bearer xapp-synthetic-secret', 'EC-dm-private', null],
    ]);
    for (const [id, body] of Object.entries({
      'dm-edited': {
        subtype: 'message_changed',
        event_ts: '1234567900.000003',
        message: { user: 'UPERSON', ts: '1234567900.000001', text: 'salary talk, edited' },
      },
      'dm-deleted': {
        subtype: 'message_deleted',
        event_ts: '1234567900.000004',
        deleted_ts: '1234567900.000001',
      },
    }))
      assert.deepEqual((await send(direct(id, '1234567900.000002', [person], body))).json(), personal);
    const { event_context: _context, ...unlisted } = direct('dm-no-context', '1234567900.000005');
    assert.deepEqual((await send(unlisted)).json(), personal);
    assert.deepEqual(await stored(), []);
    assert.equal(await changes(), 0);
    assert.deepEqual(welcomed, []);

    viewers = async () => Response.json({ ok: false, error: 'internal_error' });
    assert.equal((await send(direct('dm-retried', '1234567901.000001'))).statusCode, 503);
    viewers = async () => Response.json({ ok: true });
    assert.equal((await send(direct('dm-retried', '1234567901.000001'))).statusCode, 503);
    viewers = async () => new Response(null, { status: 429, headers: { 'retry-after': '30' } });
    assert.equal((await send(direct('dm-retried', '1234567901.000001'))).statusCode, 503);
    viewers = async () =>
      Response.json({ ok: true, authorizations: [person], response_metadata: { next_cursor: 'always-more' } });
    assert.equal((await send(direct('dm-retried', '1234567901.000001'))).statusCode, 503);
    assert.deepEqual(await stored(), []);

    viewers = async form =>
      Response.json(
        form.get('cursor') === 'page-2'
          ? { ok: true, authorizations: [bot] }
          : { ok: true, authorizations: [person], response_metadata: { next_cursor: 'page-2' } },
      );
    assert.equal((await send(direct('dm-retried', '1234567901.000001'))).json().execution, 'disabled');

    lookups.length = 0;
    assert.equal((await send(direct('dm-to-bud', '1234567902.000001', [bot]))).json().execution, 'disabled');
    const mention = direct('dm-mention', '1234567903.000001', [person], { type: 'app_mention', channel: 'CONE' });
    assert.equal((await send(mention)).json().execution, 'disabled');
    assert.deepEqual(lookups, []);
    assert.deepEqual(await stored(), ['dm-mention', 'dm-retried', 'dm-to-bud']);
    assert.deepEqual(welcomed.sort(), ['dm-mention', 'dm-retried', 'dm-to-bud']);

    lookups.length = 0;
    const { authorizations: _named, ...unnamed } = direct('dm-unnamed', '1234567905.000001');
    viewers = async () => Response.json({ ok: true, authorizations: [person] });
    assert.deepEqual((await send(unnamed)).json(), personal);
    assert.equal(lookups.length, 1);
    const reaction = direct('dm-reaction', '1234567906.000001', [person], {
      type: 'reaction_added',
      reaction: 'eyes',
      item: { type: 'message', channel: 'DPRIVATE', ts: '1234567906.000001' },
    });
    assert.deepEqual((await send(reaction)).json(), personal);
    assert.deepEqual(await stored(), ['dm-mention', 'dm-retried', 'dm-to-bud']);

    const withoutToken = createSlackEventAudience({
      fetcher: async () => assert.fail('no lookup without an event token'),
    });
    assert.equal(await withoutToken.includesBot(direct('dm-unconfigured', '1234567904.000001')), true);
  } finally {
    await app.close();
    await f.close();
  }
});
