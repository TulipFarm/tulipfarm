import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client, Connection, defaultPayloadConverter } from '@temporalio/client';
import { escapeIdentifier, escapeLiteral } from 'pg';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { lockRolloutTarget } from '../../../packages/workspace-storage/src/migrations.ts';
import { connect, fixture, markWorkspaceReady } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { encryptCredential } from '../../../packages/workspaces/src/credentials.ts';
import { readMigrations } from '../../database/src/migrations.ts';
import { rustFront } from './rust-front.ts';

const origin = 'http://localhost:5173';
const temporalAddress = process.env.TEST_TEMPORAL_ADDRESS;
const varying = new Set(['date', 'connection', 'keep-alive', 'content-length', 'transfer-encoding', 'x-request-id']);

test('the public listener owns the bud read and matches Fastify', async t => {
  const old = { ...process.env };
  const db = await fixture();
  const url = new URL(db.connectionString);
  url.username = `entry_${randomUUID().replaceAll('-', '')}`;
  url.password = randomBytes(32).toString('hex');
  const role = escapeIdentifier(url.username);
  const held = new Set<Socket>();
  const silent = createServer(socket => held.add(socket.on('error', () => {})));
  let app, front;
  t.after(async () => {
    try {
      await front?.close();
      await app?.close();
    } finally {
      silent.close();
      for (const socket of held) socket.destroy();
      process.env = old;
      await db.close();
      const admin = await connect(old.TEST_ADMIN_DATABASE_URL);
      try {
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
      } finally {
        await admin.end();
      }
    }
  });
  await db.platform.query('SET search_path TO app; DROP TABLE app.accounts');
  for (const migration of await readMigrations(fileURLToPath(new URL('../../database/migrations', import.meta.url))))
    await db.platform.query(migration.sql);
  await db.databaseAdmin.query(`CREATE ROLE ${role} LOGIN PASSWORD ${escapeLiteral(url.password)};
 GRANT CONNECT ON DATABASE ${escapeIdentifier(url.pathname.slice(1))} TO ${role};
 GRANT USAGE ON SCHEMA app TO ${role};
 GRANT SELECT,INSERT,UPDATE ON app.users,app.sessions TO ${role};
 GRANT DELETE ON app.sessions TO ${role};
 GRANT SELECT,INSERT,UPDATE,DELETE ON app.verifications,app.accounts,app.api_rate_limits TO ${role};
 GRANT SELECT ON app.workspaces,app.workspace_storage TO ${role}`);
  const historical: Awaited<ReturnType<typeof db.create>>[] = [];
  for (const version of [1, 27, 122]) {
    const stream = db.baseline.slice(0, version);
    if (historical.length) await lockRolloutTarget(db.platform, stream, true);
    historical.push(await db.create(stream));
  }
  await lockRolloutTarget(db.platform, db.baseline, true);
  const item = await db.create();
  silent.listen(0, '127.0.0.1');
  await once(silent, 'listening');
  const key = randomBytes(32);
  const secret = () => randomBytes(32).toString('hex');
  const taskQueue = `bud-${randomUUID()}`;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    ANTHROPIC_API_KEY: 'test-placeholder',
    API_PROXY_MODE: 'direct',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    DATABASE_URL: url.href,
    BETTER_AUTH_SECRET: randomUUID(),
    BETTER_AUTH_URL: 'http://localhost:3001',
    WEB_ORIGIN: origin,
    WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
    WORKSPACE_RUNTIME_KEY_ID: 'test',
    WORKSPACE_RUNTIME_KEY: key.toString('hex'),
    INTEGRATION_CREDENTIAL_KEY_ID: 'test',
    INTEGRATION_CREDENTIAL_KEY: secret(),
    TULIPFARM_APP_KEY_ROOT: secret(),
    WORKSPACE_CONFIRMATION_KEY_ID: 'test',
    WORKSPACE_CONFIRMATION_KEY: secret(),
    EMAIL_DELIVERY_KEY_ID: 'test',
    EMAIL_DELIVERY_KEY: secret(),
    DEV_AUTO_SIGN_IN: 'false',
    HOST: '127.0.0.1',
    TULIPFARM_EXTENSIONS: '',
    EMAIL_PROVIDER: '',
    SMTP_HOST: '',
    ACS_CONNECTION_STRING: '',
    TULIPFARM_API_ROLE: 'requests',
    TEMPORAL_TASK_QUEUE: taskQueue,
    TEMPORAL_ADDRESS: temporalAddress ?? `127.0.0.1:${(silent.address() as { port: number }).port}`,
    WORKSPACE_CONFIRMATION_REGISTRY_DATABASE_URL: db.login(item, 'confirmation'),
  });
  const { buildApp } = await import('../src/app.ts');
  app = buildApp({ agentModel: null });
  const reached: string[] = [];
  app.server.on('request', request => reached.push(`${request.method} ${request.url}`));
  front = await rustFront(app);

  async function login(email: string) {
    const response = await fetch(`${front.address}/v1/dev/session?email=${email}`, { redirect: 'manual' });
    assert.equal(response.status, 302, await response.text());
    const cookie = response.headers
      .getSetCookie()
      .map(value => value.split(';')[0])
      .join('; ');
    const { rows } = await db.platform.query('SELECT id FROM app.users WHERE email=$1', [email]);
    return { cookie, id: rows[0].id as string };
  }
  const table = (workspace: typeof item, name: string) => qualified(workspace.names.schema, name);
  async function enable(workspace: typeof item) {
    await markWorkspaceReady(db.platform, workspace.id);
    await db.platform.query('UPDATE app.workspace_storage SET runtime_credential=$2 WHERE workspace_id=$1', [
      workspace.id,
      encryptCredential(
        db.login(workspace),
        { workspaceId: workspace.id, generation: 1, capability: 'runtime' },
        { key, keyId: 'test' },
      ),
    ]);
  }
  async function join(workspace: typeof item, userId: string) {
    const id = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table(workspace, 'tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`,
      [id, userId],
    );
    return id;
  }
  await db.platform.query(
    `UPDATE app.workspaces SET slug='bud-read',soul_commit=$2,soul_bucket='b',soul_key='k',ready_at=now() WHERE id=$1`,
    [item.id, 'a'.repeat(40)],
  );
  await enable(item);
  const path = (id: string) => `/v1/workspaces/${id}/bud`;
  const member = await login('member@example.test');
  const outsider = await login('outsider@example.test');

  async function native(url: string, cookie: string, extra: Record<string, string> = {}, method = 'GET') {
    const before = reached.length;
    const response = await front.inject({ url, method, headers: { origin, cookie, ...extra } });
    assert.deepEqual(reached.slice(before), [], 'the bud read contacted Fastify');
    return response;
  }
  async function same(url: string, cookie: string, status: number, extra: Record<string, string> = {}) {
    const headers = { origin, cookie, ...extra };
    const expected = await app.inject({ url, headers });
    const actual = await native(url, cookie, extra);
    assert.equal(expected.statusCode, status, `TypeScript: ${expected.body}`);
    assert.equal(actual.statusCode, status, `Rust: ${actual.body}`);
    assert.equal(actual.body, expected.body);
    const visible = (all: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(all)
          .filter(([name]) => !varying.has(name))
          .map(([name, value]) => [name, String(value)]),
      );
    assert.deepEqual(visible(actual.headers), visible(expected.headers));
    const head = await native(url, cookie, extra, 'HEAD');
    assert.equal(head.statusCode, status);
    assert.equal(head.body, '');
    return actual.json();
  }

  await t.test('identity and input boundaries', async () => {
    const here = path(item.id);
    await same(here, '', 401);
    await same(path('nope'), '', 401);
    await same(here, member.cookie, 401, { 'x-tulipfarm-expected-session': randomUUID() });
    await same(here, member.cookie, 404);
    await same(path(randomUUID()), member.cookie, 404);
    await same(path('nope'), member.cookie, 404);
    await same(path(item.id.replaceAll('-', '')), member.cookie, 404);
  });

  const membership = await join(item, member.id);
  const state = (sql: string, values: unknown[] = []) =>
    db.platform.query(`UPDATE ${table(item, 'tf_bud_state')} SET ${sql} WHERE membership_id=$1`, [
      membership,
      ...values,
    ]);

  await t.test('state belongs to one member', async () => {
    assert.deepEqual(await same(path(item.id), member.cookie, 200), { initialized: false });
    await db.platform.query(
      `INSERT INTO ${table(item, 'tf_bud_state')}(membership_id,conversation_id,onboarding,naming,assistant_name)
       VALUES($1,gen_random_uuid(),'completed','named','Zoë 2')`,
      [membership],
    );
    const own = await same(path(item.id), member.cookie, 200);
    assert.equal(own.name, 'Zoë 2');
    assert.equal(own.naming, 'named');
    await same(path(item.id.toUpperCase()), member.cookie, 200);
    await same(path(item.id), outsider.cookie, 404);
    await join(item, outsider.id);
    assert.deepEqual(await same(path(item.id), outsider.cookie, 200), { initialized: false });
    await db.platform.query(`UPDATE ${table(item, 'tf_memberships')} SET removed_at=now() WHERE user_id=$1`, [
      outsider.id,
    ]);
    await same(path(item.id), outsider.cookie, 404);
  });

  await t.test('style, snooze and preferences', async () => {
    await state(
      `output_style='custom',output_style_custom='Short “words”',snoozed_until='2999-01-02 03:04:05.678912+00'`,
    );
    assert.equal((await same(path(item.id), member.cookie, 200)).snoozedUntil, '2999-01-02T03:04:05.678Z');
    await state(`snoozed_until=NULL`);
    await db.platform.query(
      `INSERT INTO ${table(item, 'tf_bud_preferences')}
       (id,membership_id,conversation_id,turn_id,topic,question,value,status,expected_revision,saved_revision,created_at)
       SELECT gen_random_uuid(),$1,gen_random_uuid(),gen_random_uuid(),'goals','Question '||n,'Value '||n,
         CASE WHEN n%5=0 THEN 'dismissed' ELSE 'saved' END,n,n+1,'2026-01-01'::timestamptz+(n/2)*interval '1 second'
       FROM generate_series(1,30) n`,
      [membership],
    );
    assert.equal((await same(path(item.id), member.cookie, 200)).preferences.length, 20);
  });

  const items = [
    { id: 'support', label: 'Filler', action: { kind: 'prompt', prompt: 'x' } },
    {
      id: 'connect',
      label: 'Éxamine "quotes" \\ \u0001\u007f\u2028 🚀 / </b>',
      action: { sourcePicker: 'github', destination: 'integrations', kind: 'open' },
      facts: 'line\nbreak\t',
      ignored: true,
    },
    { id: 'astral', label: '𐐀stral', action: { prompt: 'Go', kind: 'prompt' } },
  ];
  const publish = (value: unknown, generation = 7) =>
    db.platform.query(
      `WITH refresh AS (INSERT INTO ${table(item, 'tf_recommendation_refresh')}(membership_id,generation,status)
         VALUES($1,7,'ready') ON CONFLICT(membership_id) DO UPDATE SET generation=7,status='ready')
       INSERT INTO ${table(item, 'tf_recommendation_snapshots')}(membership_id,fingerprint,items,generation,policy)
       VALUES($1,repeat('a',64),$2,$3,'event-driven-v1')
       ON CONFLICT(membership_id) DO UPDATE SET items=EXCLUDED.items,generation=EXCLUDED.generation`,
      [membership, JSON.stringify(value), generation],
    );
  const nudge = async () => (await same(path(item.id), member.cookie, 200)).nudge;
  const mark = (fingerprint: string, status: string) =>
    db.platform.query(
      `INSERT INTO ${table(item, 'tf_bud_nudges')}(membership_id,fingerprint,suggestion_id,status)
       VALUES($1,$2,'x',$3) ON CONFLICT(membership_id,fingerprint) DO UPDATE SET status=EXCLUDED.status`,
      [membership, fingerprint, status],
    );

  await t.test('nudge selection', async () => {
    await publish(items, 6);
    assert.equal(await nudge(), null);
    await publish([]);
    assert.equal(await nudge(), null);
    await publish(items);
    const first = await nudge();
    assert.equal(first.suggestionId, 'connect');
    assert.match(first.question, /^Would you like to éxamine/);
    await publish([items[2]]);
    const second = await nudge();
    assert.equal(second.question, 'Would you like to 𐐀stral?');
    await publish(items);
    for (const [elapsed, found] of [
      ['29 minutes 50 seconds', false],
      ['30 minutes', true],
    ] as const) {
      await state(`last_presented_at=now()-$2::interval`, [elapsed]);
      assert.equal(!!(await nudge()), found, elapsed);
    }
    await state(`active_nudge=$2,last_presented_at=now()`, [first.fingerprint]);
    await mark(first.fingerprint, 'presented');
    assert.equal((await nudge()).presented, true);
    await state(`last_presented_at=NULL`);
    await mark(first.fingerprint, 'opened');
    assert.equal(await nudge(), null);
    await mark(first.fingerprint, 'dismissed');
    assert.equal((await nudge()).suggestionId, 'astral');
    await state(`active_nudge=$2`, [second.fingerprint]);
    await mark(first.fingerprint, 'presented');
    assert.equal((await nudge()).suggestionId, 'astral');
    for (const quiet of [`bubbles_enabled=false`, `onboarding='active'`, `snoozed_until=now()+interval '1 hour'`]) {
      await state(quiet);
      assert.equal(await nudge(), null);
      await state(`bubbles_enabled=true,onboarding='completed',snoozed_until=now()-interval '1 second'`);
      assert.ok(await nudge());
    }
    await db.platform.query(
      `INSERT INTO ${table(item, 'tf_bud_preferences')}
       (id,membership_id,conversation_id,turn_id,topic,question,status,expected_revision,created_at)
       VALUES(gen_random_uuid(),$1,gen_random_uuid(),gen_random_uuid(),'role','What’s your "role"?','asking',0,'2020-01-01')`,
      [membership],
    );
    const asked = await nudge();
    assert.equal(asked.question, 'What’s your "role"?');
    assert.match(asked.suggestionId, /^preference-/);
    await db.platform.query(`DELETE FROM ${table(item, 'tf_bud_preferences')} WHERE status='asking'`);
  });

  await t.test('stored text follows the shared contract', async () => {
    const here = path(item.id);
    const rejected = async (reason: string) => {
      const expected = await app.inject({ url: here, headers: { origin, cookie: member.cookie } });
      assert.equal(expected.statusCode, 400, `TypeScript, ${reason}: ${expected.body}`);
      const actual = await native(here, member.cookie);
      assert.equal(actual.statusCode, 500, `Rust, ${reason}: ${actual.body}`);
      assert.deepEqual(actual.json(), { error: 'bud-operation-failed' });
    };
    for (const [saved, shown] of [
      ['  Fern ', 'Fern'],
      ['\ufeffFern\u00a0', 'Fern'],
      ["D’Arcy O'Neil-2", "D’Arcy O'Neil-2"],
      ['e\u0301lan', 'e\u0301lan'],
      ['𐐀'.repeat(24), '𐐀'.repeat(24)],
    ] as const) {
      await state(`assistant_name=$2`, [saved]);
      assert.equal((await same(here, member.cookie, 200)).name, shown);
    }
    for (const saved of ['   ', '-Fern', 'Fern!', 'Fe\nrn', 'Fern\u0085', '\u0301a']) {
      await state(`assistant_name=$2`, [saved]);
      await rejected(JSON.stringify(saved));
    }
    await state(`assistant_name='Fern'`);
    await state(`name_suggestions=$2`, [JSON.stringify([' Sage ', 'Élan', '𐐀'.repeat(6)])]);
    assert.deepEqual((await same(here, member.cookie, 200)).nameSuggestions, ['Sage', 'Élan', '𐐀'.repeat(6)]);
    for (const saved of [['Clovers'], ['R2'], ['A b'], [''], [null], [1], ['𐐀'.repeat(7)]]) {
      await state(`name_suggestions=$2`, [JSON.stringify(saved)]);
      await rejected(JSON.stringify(saved));
    }
    await state(`name_suggestions=NULL`);
    const preference = (question: string, value: string) =>
      db.platform.query(
        `UPDATE ${table(item, 'tf_bud_preferences')} SET question=$2,value=$3
         WHERE id=(SELECT id FROM ${table(item, 'tf_bud_preferences')}
           WHERE membership_id=$1 AND status='saved' ORDER BY created_at DESC,id LIMIT 1)`,
        [membership, question, value],
      );
    await preference(' Which goals? ', '\ufeff Grow\n');
    const [first] = (await same(here, member.cookie, 200)).preferences;
    assert.deepEqual([first.question, first.value], ['Which goals?', 'Grow']);
    for (const [question, value] of [
      [' ', 'Grow'],
      ['Which goals?', '\t'],
    ] as const) {
      await preference(question, value);
      await rejected(JSON.stringify([question, value]));
    }
    await preference('Which goals?', 'Grow');
    const prompt = { id: 'one', label: 'One', action: { kind: 'prompt', prompt: 'Go' } };
    const open = { kind: 'open', destination: 'files' };
    await publish([{ ...prompt, facts: null }]);
    await rejected('null facts');
    await publish([{ ...prompt, action: { ...open, sourcePicker: null } }]);
    await rejected('null source picker');
    await publish([{ ...prompt, action: open }]);
    assert.deepEqual((await nudge()).action, open);
    await publish(items);
  });

  await t.test('older workspace schemas', async () => {
    for (const workspace of historical) {
      await enable(workspace);
      const id = await join(workspace, member.id);
      assert.deepEqual(await same(path(workspace.id), member.cookie, 200), { initialized: false });
      await db.platform.query(
        `INSERT INTO ${table(workspace, 'tf_bud_state')}(membership_id,onboarding) VALUES($1,'completed')`,
        [id],
      );
      const read = await same(path(workspace.id), member.cookie, 200);
      assert.equal(read.name, 'Bud');
      assert.equal(read.naming, 'skipped');
      assert.equal(read.outputStyle, 'plain');
    }
    const [oldest] = historical;
    await db.platform.query(`ALTER TABLE ${table(oldest!, 'tf_bud_preferences')} RENAME TO moved`);
    assert.deepEqual(await same(path(oldest!.id), member.cookie, 503), { error: 'workspace-updating' });
  });

  await t.test('storage failures', async () => {
    const preferences = table(item, 'tf_bud_preferences');
    await db.platform.query(`ALTER TABLE ${preferences} RENAME TO moved`);
    assert.deepEqual(await same(path(item.id), member.cookie, 500), { error: 'bud-operation-failed' });
    await db.platform.query(`ALTER TABLE ${table(item, 'moved')} RENAME TO tf_bud_preferences`);
    await db.platform.query('BEGIN');
    await db.platform.query(`LOCK TABLE ${preferences} IN ACCESS EXCLUSIVE MODE`);
    try {
      assert.deepEqual(await same(path(item.id), member.cookie, 503), { error: 'temporarily-unavailable' });
    } finally {
      await db.platform.query('ROLLBACK');
    }
    await publish([{ id: 'bad', label: 'Bad', action: { kind: 'prompt' } }]);
    const corrupt = await native(path(item.id), member.cookie);
    assert.equal(corrupt.statusCode, 500);
    assert.deepEqual(corrupt.json(), { error: 'bud-operation-failed' });
    await publish(items);
    const disabled = historical[2]!;
    await same(path(disabled.id), member.cookie, 200);
    await db.platform.query(
      `UPDATE app.workspace_storage SET stage='unavailable',disabled_at=now(),disabled_operation_id=gen_random_uuid()
       WHERE workspace_id=$1`,
      [disabled.id],
    );
    await same(path(disabled.id), member.cookie, 404);
    await same(path(item.id), member.cookie, 200);
  });

  await t.test('neighbouring routes stay in TypeScript and share the allowance', async () => {
    for (const [method, suffix] of [
      ['POST', ''],
      ['POST', '/onboarding'],
      ['GET', '/'],
      ['GET', '/onboarding'],
    ] as const) {
      const before = reached.length;
      await front.inject({
        url: path(item.id) + suffix,
        method,
        headers: { origin, cookie: member.cookie },
        ...(method === 'POST' && !suffix ? { payload: { kind: 'sync' } } : {}),
      });
      assert.deepEqual(reached.slice(before), [`${method} ${path(item.id)}${suffix}`]);
    }
    await db.platform.query(`DELETE FROM app.api_rate_limits`);
    await native(path(item.id), member.cookie);
    const once = await db.platform.query(`SELECT hits FROM app.api_rate_limits`);
    assert.deepEqual(
      once.rows.map(row => row.hits),
      [1, 1, 1],
    );
    await app.inject({ url: path(item.id), headers: { origin, cookie: member.cookie } });
    const twice = await db.platform.query(`SELECT hits FROM app.api_rate_limits`);
    assert.deepEqual(
      twice.rows.map(row => row.hits),
      [2, 2, 2],
    );
  });

  await t.test('an unresponsive Temporal never delays the read', { skip: !!temporalAddress }, async () => {
    await state(`naming='pending',assistant_name=NULL`);
    const start = performance.now();
    const read = (await native(path(item.id), member.cookie)).json();
    assert.equal(read.naming, 'pending');
    assert.ok(performance.now() - start < 2000);
    const warned = () => front.logs.some(line => line.includes('bud.name_suggestions_not_started'));
    for (let i = 0; i < 80 && !warned(); i++) await sleep(100);
    assert.ok(warned());
  });

  await t.test('naming starts one matching workflow', { skip: !temporalAddress }, async () => {
    const connection = await Connection.connect({ address: temporalAddress! });
    try {
      const client = new Client({ connection });
      const workflow = (user: string) => client.workflow.getHandle(`assistant-names:${item.id}:${user}`);
      const started = async (user: string) => {
        for (let i = 0; i < 50; i++) {
          try {
            return await workflow(user).describe();
          } catch (error) {
            if ((error as Error).name !== 'WorkflowNotFoundError') throw error;
            await sleep(100);
          }
        }
        throw new Error('workflow did not start');
      };
      const absent = async (user: string) => {
        await sleep(1500);
        await assert.rejects(workflow(user).describe(), { name: 'WorkflowNotFoundError' });
      };
      const newcomer = async (naming: string, names: string | null) => {
        const user = await login(`${randomUUID()}@example.test`);
        const id = await join(item, user.id);
        assert.deepEqual((await native(path(item.id), user.cookie)).json(), { initialized: false });
        await db.platform.query(
          `INSERT INTO ${table(item, 'tf_bud_state')}(membership_id,onboarding,naming,assistant_name,name_suggestions)
           VALUES($1,'completed',$2,$3,$4)`,
          [id, naming, naming === 'named' ? 'Fern' : null, names],
        );
        return user;
      };
      for (const [naming, names] of [
        ['named', null],
        ['skipped', null],
        ['pending', '[]'],
        ['asked', '["Sage"]'],
      ] as const) {
        const user = await newcomer(naming, names);
        await native(path(item.id), user.cookie);
        await absent(user.id);
      }
      const contract = async (user: string) => {
        const { type, taskQueue: queue, raw } = await started(user);
        const history = await workflow(user).fetchHistory();
        const event = history.events![0]!.workflowExecutionStartedEventAttributes!;
        return {
          type,
          queue,
          status: raw.workflowExecutionInfo?.status,
          input: event.input!.payloads!.map(payload => ({
            encoding: Buffer.from(payload.metadata!.encoding!).toString(),
            value: defaultPayloadConverter.fromPayload<string>(payload).replace(user, 'user'),
          })),
          timeouts: [event.workflowExecutionTimeout, event.workflowRunTimeout, event.workflowTaskTimeout].map(String),
          retry: event.retryPolicy ?? null,
        };
      };
      const typescript = await newcomer('pending', null);
      await app.inject({ url: path(item.id), headers: { origin, cookie: typescript.cookie } });
      const rust = await newcomer('asked', null);
      const reads = await Promise.all(Array.from({ length: 20 }, () => native(path(item.id), rust.cookie)));
      assert.ok(reads.every(read => read.statusCode === 200));
      assert.deepEqual(await contract(rust.id), await contract(typescript.id));
      const { runId } = await started(rust.id);
      await workflow(rust.id).terminate();
      await native(path(item.id), rust.cookie, {}, 'HEAD');
      await sleep(1500);
      assert.equal((await started(rust.id)).runId, runId, 'a finished suggestion must not run again');
      assert.ok(!front.logs.some(line => line.includes('bud.name_suggestions_not_started')));
      await workflow(typescript.id).terminate();
    } finally {
      await connection.close();
    }
  });
});
