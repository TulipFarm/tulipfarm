import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { escapeIdentifier, escapeLiteral } from 'pg';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { lockRolloutTarget } from '../../../packages/workspace-storage/src/migrations.ts';
import {
  fixture,
  markWorkspaceReady,
  denied,
  connect,
} from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { encryptCredential } from '../../../packages/workspaces/src/credentials.ts';
import { credentialCipher as personalCipher } from '../../../packages/github/src/credentials.ts';
import { credentialCipher as teamCipher } from '../../../packages/integrations/src/credentials.ts';
import { readMigrations } from '../../database/src/migrations.ts';
import { mintAccessToken } from '../src/access-token-secret.ts';
import { rustFront } from './rust-front.ts';
import { chatSchema } from '@tulipfarm/conversations/contracts';
import { planListItemSchema } from '@tulipfarm/agents/plan-contracts';

test('the public listener owns conversation reads and the history candidate matches Fastify', async t => {
  const old = { ...process.env };
  const db = await fixture();
  const url = new URL(db.connectionString);
  url.username = `entry_${randomUUID().replaceAll('-', '')}`;
  url.password = randomBytes(32).toString('hex');
  const role = escapeIdentifier(url.username);
  let app, child, closed, front;
  t.after(async () => {
    try {
      child?.kill();
      await closed;
      await front?.close();
      await app?.close();
    } finally {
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
 GRANT SELECT,INSERT,UPDATE,DELETE ON app.verifications,app.accounts TO ${role};
 GRANT SELECT,INSERT,UPDATE,DELETE ON app.api_rate_limits TO ${role};
 GRANT SELECT ON app.workspaces,app.workspace_storage TO ${role}`);
  const previous = [];
  for (const version of [1, 27, 122]) {
    const stream = db.baseline.slice(0, version);
    if (previous.length) await lockRolloutTarget(db.platform, stream, true);
    previous.push(await db.create(stream));
  }
  await lockRolloutTarget(db.platform, db.baseline, true);
  const item = await db.create();
  const key = randomBytes(32);
  const origin = 'http://localhost:5173';
  const env = {
    NODE_ENV: 'test',
    API_PROXY_MODE: 'direct',
    DATABASE_URL: url.href,
    BETTER_AUTH_SECRET: randomUUID(),
    WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
    WORKSPACE_RUNTIME_KEY_ID: 'test',
    WORKSPACE_RUNTIME_KEY: key.toString('hex'),
    WEB_ORIGIN: origin,
    BETTER_AUTH_URL: 'http://localhost:3001',
    TULIPFARM_EXTENSIONS: '',
    API_RATE_LIMIT_PER_MINUTE: '360',
  };
  Object.assign(process.env, env, {
    ANTHROPIC_API_KEY: 'test-placeholder',
    DEV_AUTO_SIGN_IN: 'false',
    HOST: '127.0.0.1',
    EMAIL_PROVIDER: '',
    SMTP_HOST: '',
    ACS_CONNECTION_STRING: '',
    INTEGRATION_CREDENTIAL_KEY_ID: 'test',
    INTEGRATION_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
    TULIPFARM_APP_KEY_ROOT: randomBytes(32).toString('hex'),
    WORKSPACE_CONFIRMATION_KEY_ID: 'test',
    WORKSPACE_CONFIRMATION_KEY: randomBytes(32).toString('hex'),
    EMAIL_DELIVERY_KEY_ID: 'test',
    EMAIL_DELIVERY_KEY: randomBytes(32).toString('hex'),
    TULIPFARM_API_ROLE: 'requests',
    TEMPORAL_ADDRESS: '127.0.0.1:1',
    WORKSPACE_CONFIRMATION_REGISTRY_DATABASE_URL: db.login(item, 'confirmation'),
  });
  const { buildApp } = await import('../src/app.ts');
  app = buildApp({ agentModel: null });
  let hits = 0;
  app.server.on('request', () => {
    hits++;
  });
  front = await rustFront(app);
  const baseline = app.listeningOrigin;
  const accountId = randomUUID();
  const dir = await mkdtemp('/tmp/history-');
  const socket = `${dir}/verify.sock`;
  const ring = { activeKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('hex') } };
  const personalToken = randomUUID();
  const teamToken = randomUUID();
  const providerCalls: string[] = [];
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const asset = { id: 9, name: 'fixture.zip', size: 32, state: 'uploaded', digest: null };
  const artifact = {
    id: 12,
    name: 'build',
    size_in_bytes: 32,
    expired: false,
    expires_at: '2099-01-01T00:00:00Z',
    workflow_run: { id: 13 },
  };
  const run = { id: 13, status: 'completed', run_attempt: 1, head_sha: 'c'.repeat(40) };
  const provider = createServer(async (req, res) => {
    const path = req.url!;
    providerCalls.push(path);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const token = path.includes('/issues/7') || path.includes('/issues/8') ? teamToken : personalToken;
    if (req.method !== 'GET' || req.headers.authorization !== `Bearer ${token}`) return send(401, {});
    if (path === '/repos/fixture/history/releases/assets/9') return send(200, { extra: true, ...asset });
    if (path === '/repos/fixture/history/actions/artifacts/12') return send(200, artifact);
    if (path === '/repos/fixture/history/actions/runs/13') return send(200, run);
    if (path === '/repos/fixture/history') return send(200, { full_name: 'fixture/history' });
    if (path === '/repos/fixture/history/pulls/2') return send(200, { number: 2 });
    if (path === '/repos/fixture/history/issues/7/comments?per_page=10&page=1') return send(200, []);
    if (path === '/repos/fixture/history/contents/a%20b.txt?ref=main')
      return send(200, { type: 'file', path: 'a b.txt' });
    const match = /^\/repos\/fixture\/history\/issues\/(\d+)$/.exec(path);
    if (!match) return send(404, {});
    const number = Number(match[1]);
    if (number === 3) return send(404, {});
    if (number === 4) return send(500, { message: personalToken });
    if (number === 5) {
      checking.resolve();
      await release.promise;
    }
    if (number === 6) return send(403, { message: 'secondary rate limit' });
    if (number === 8) return send(200, { number, pull_request: {} });
    if (number === 9) return send(200, { number: 99 });
    if (number === 10) {
      res.setHeader('location', '/repos/fixture/history/issues/1');
      return send(302, {});
    }
    if (number === 11) return;
    if (number === 12) {
      started.resolve();
      await finish.promise;
    }
    return send(200, { number, title: 'current title' });
  });
  t.after(async () => {
    release.resolve();
    provider.closeAllConnections();
    provider.close();
    await rm(dir, { recursive: true, force: true });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address === 'object');
  const profile = old.NATIVE_PROFILE === 'release' ? 'release' : 'debug';
  const binary = (name: string) =>
    fileURLToPath(new URL(`../../../target/${profile}/examples/${name}`, import.meta.url));
  async function startVerifier(path: string, repository?: string) {
    const worker = spawn(binary('github_verifier'), repository ? ['--verify-repository', repository] : [], {
      env: {
        NODE_ENV: env.NODE_ENV,
        DATABASE_URL: env.DATABASE_URL,
        WORKSPACE_STORAGE_CAPABILITY: env.WORKSPACE_STORAGE_CAPABILITY,
        WORKSPACE_RUNTIME_KEY_ID: env.WORKSPACE_RUNTIME_KEY_ID,
        WORKSPACE_RUNTIME_KEY: env.WORKSPACE_RUNTIME_KEY,
        INTEGRATION_CREDENTIAL_KEY_ID: ring.activeKeyId,
        INTEGRATION_CREDENTIAL_KEY: ring.keys.fixture,
        GITHUB_CONFIG_HASH: 'fixture',
        GITHUB_FIXTURE_PORT: repository ? undefined : String(address.port),
        GITHUB_VERIFIER_SOCKET: path,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const stopped = once(worker, 'close');
    t.after(async () => {
      worker.kill();
      await stopped;
    });
    assert.deepEqual(
      await Promise.race([
        stopped,
        once(createInterface({ input: worker.stdout }), 'line', { signal: AbortSignal.timeout(10000) }),
      ]),
      ['ready'],
    );
    return { worker, stopped };
  }
  const { worker, stopped } = await startVerifier(socket);
  const apiEnv = { ...env, GITHUB_VERIFIER_SOCKET: socket };
  for (const secret of [personalToken, teamToken, ring.keys.fixture])
    assert.ok(!JSON.stringify(apiEnv).includes(secret));
  child = spawn(binary('native_conversations'), [], {
    env: apiEnv,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  assert.notEqual(child.pid, worker.pid);
  const lines = createInterface({ input: child.stdout });
  closed = once(child, 'close');
  const [native] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
    closed.then(() => {
      throw new Error('listener exited');
    }),
  ]);
  assert.match(native, /^http:\/\/127\.0\.0\.1:\d+$/);
  async function login(email: string) {
    const response = await fetch(`${baseline}/v1/dev/session?email=${email}`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    const cookie = response.headers
      .getSetCookie()
      .map(c => c.split(';')[0])
      .join('; ');
    assert.ok(cookie);
    const {
      rows: [row],
    } = await db.platform.query(
      'SELECT u.id,s.id AS session FROM app.users u JOIN app.sessions s ON s.user_id=u.id WHERE email=$1',
      [email],
    );
    return { ...row, cookie, mid: randomUUID() };
  }
  const member = await login('entry@example.test');
  const other = await login('other@example.test');
  const table = (name: string) => qualified(item.names.schema, name);
  const memberships = table('tf_memberships');
  const registry = await connect(url.href);
  try {
    await denied(registry, `SELECT * FROM ${memberships}`);
  } finally {
    await registry.end();
  }
  for (const user of [member, other])
    await db.platform.query(`INSERT INTO ${memberships}(id,user_id,role) VALUES($1,$2,'member')`, [user.mid, user.id]);
  await markWorkspaceReady(db.platform, item.id);
  await db.platform.query('UPDATE app.workspace_storage SET runtime_credential=$2 WHERE workspace_id=$1', [
    item.id,
    encryptCredential(
      db.login(item),
      { workspaceId: item.id, generation: 1, capability: 'runtime' },
      { key, keyId: 'test' },
    ),
  ]);
  await db.platform.query(
    `UPDATE app.workspaces SET slug='entry',soul_commit=$2,soul_bucket='b',soul_key='k',ready_at=now() WHERE id=$1`,
    [item.id, 'a'.repeat(40)],
  );
  const chat = randomUUID();
  const base = `/v1/workspaces/${item.id}/conversations/${chat}`;
  const plans = `${base}/plans`;
  const messages = `${base}/messages`;
  const paths = [base, plans, messages];
  let comparisons = 0;
  async function read(path: string, status = 200, cookie = member.cookie, method = 'GET', extra = {}) {
    if (path.endsWith('/messages')) return compare(path, status, cookie, method, extra);
    const start = hits;
    const response = await front.inject({ url: path, method, headers: { origin, cookie, ...extra } });
    assert.equal(hits, start, `${method} ${path} contacted Fastify`);
    assert.equal(response.statusCode, status, `${method} ${path}: ${response.statusCode}`);
    assert.ok(response.headers['x-request-id']);
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers.vary, 'Origin');
    assert.equal(response.headers['access-control-allow-origin'], origin);
    assert.equal(response.headers['access-control-allow-credentials'], 'true');
    assert.equal(response.headers['access-control-expose-headers'], 'Retry-After');
    assert.equal(response.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
    assert.equal(response.headers['set-cookie'], undefined);
    if (status === 429) assert.ok(Number(response.headers['retry-after']) > 0);
    else assert.equal(response.headers['retry-after'], undefined);
    if (method === 'HEAD') {
      assert.equal(response.body, '');
      return;
    }
    const data = response.json();
    if (status === 200) {
      if (path.endsWith('/plans')) assert.deepEqual(data, { plans: planListItemSchema.array().parse(data.plans) });
      else {
        assert.deepEqual(data, chatSchema.parse(data));
        assert.equal(data.id, chat);
      }
    }
    if (status === 400) assert.deepEqual(data, { error: 'invalid-request' });
    if (status === 429) assert.deepEqual(data, { error: 'rate-limit-exceeded' });
    return data;
  }
  async function compare(path: string, status = 200, cookie = member.cookie, method = 'GET', extra = {}) {
    assert.equal(path.split('?')[0].endsWith('/messages'), true);
    const options = { headers: { origin, cookie, ...extra }, method };
    const start = hits;
    const expected = await fetch(baseline + path, options);
    const body = await expected.text();
    assert.equal(hits, start + 1);
    assert.equal(expected.status, status, `baseline ${method} ${path}`);
    const actual = await fetch(native + path, options);
    const value = await actual.text();
    assert.equal(hits, start + 1, 'candidate contacted Fastify');
    assert.equal(actual.status, status, `${method} ${path}: ${actual.status}`);
    for (const name of [
      'cache-control',
      'access-control-allow-origin',
      'access-control-allow-credentials',
      'access-control-expose-headers',
      'set-cookie',
      'content-type',
      'retry-after',
      'permissions-policy',
    ])
      assert.equal(actual.headers.get(name), expected.headers.get(name), name);
    comparisons++;
    if (!body) {
      assert.equal(value, '');
      return;
    }
    const data = JSON.parse(value);
    assert.deepEqual(data, JSON.parse(body));
    return data;
  }
  const chats = table('tf_conversations');
  for (const older of previous) {
    const relation = (name: string) => qualified(older.names.schema, name);
    await db.platform.query(`INSERT INTO ${relation('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
      member.mid,
      member.id,
    ]);
    await markWorkspaceReady(db.platform, older.id);
    await db.platform.query('UPDATE app.workspace_storage SET runtime_credential=$2 WHERE workspace_id=$1', [
      older.id,
      encryptCredential(
        db.login(older),
        { workspaceId: older.id, generation: 1, capability: 'runtime' },
        { key, keyId: 'test' },
      ),
    ]);
    await db.platform.query(
      `INSERT INTO ${relation('tf_conversations')}(id,owner_user_id,owner_membership_id,next_message_sequence) VALUES($1,$2,$3,2)`,
      [chat, member.id, member.mid],
    );
    await db.platform.query(
      `WITH m AS (INSERT INTO ${relation('tf_conversation_messages')}(id,conversation_id,sequence,author_kind,membership_id)
       VALUES(gen_random_uuid(),$1,1,'human',$2) RETURNING id)
       INSERT INTO ${relation('tf_conversation_parts')}(conversation_id,message_id,ordinal,kind,text)
       SELECT $1,id,0,'text','previous schema' FROM m`,
      [chat, member.mid],
    );
    const history = await compare(messages.replace(item.id, older.id));
    assert.equal(history.messages[0].parts[0].text, 'previous schema');
  }
  await db.platform.query(
    `INSERT INTO ${chats}(id,owner_user_id,owner_membership_id,next_message_sequence) VALUES($1,$2,$3,54)`,
    [chat, member.id, member.mid],
  );
  const access = mintAccessToken();
  await db.platform.query(
    'INSERT INTO app.workspace_external_access(workspace_id,enabled,changed_by) VALUES($1,true,$2)',
    [item.id, member.id],
  );
  await db.platform.query(
    `INSERT INTO app.access_tokens(id,secret_sha256,workspace_id,user_id,name,scopes)
    VALUES($1,$2,$3,$4,'fixture',ARRAY['tables:read'])`,
    [access.id, access.digest, item.id, other.id],
  );
  const authorization = `Bearer ${access.token}`;
  const expected = { 'x-tulipfarm-expected-session': member.session };
  for (const path of paths) {
    await read(path, 401, '', 'GET', { authorization });
    await read(path, 401, '', 'GET', { authorization, ...expected });
    await read(path, 200, member.cookie, 'HEAD', { authorization, ...expected, origin: 'null' });
  }
  assert.equal(
    (await db.platform.query('SELECT last_used_at FROM app.access_tokens WHERE id=$1', [access.id])).rows[0]
      .last_used_at,
    null,
  );
  await read(base, 200, `${member.cookie}; ${other.cookie}`);
  await read(base, 401, `better-auth.session_token=invalid; ${member.cookie}`);
  await read(base, 401, member.cookie, 'GET', { 'x-tulipfarm-expected-session': '' });
  await db.platform.query('UPDATE app.users SET blocked_at=now() WHERE id=$1', [member.id]);
  await read(base);
  await db.platform.query('UPDATE app.users SET blocked_at=NULL WHERE id=$1', [member.id]);
  const visitor = await login('visitor@example.test');
  const signature = createHmac('sha256', env.BETTER_AUTH_SECRET).update('true').digest('base64');
  const forget = `; better-auth.dont_remember=true.${encodeURIComponent(signature)}`;
  async function lifecycle(hours: number, marker: string, status: number, renewed: boolean, extra = {}) {
    await db.platform.query(
      `UPDATE app.sessions SET expires_at=now()+$2*interval '1 hour',updated_at=now()-interval '2 days' WHERE id=$1`,
      [visitor.session, hours],
    );
    await read(base, status, visitor.cookie + marker, 'GET', extra);
    const rows = await db.platform.query(
      `SELECT updated_at>now()-interval '1 minute' AS touched,
      expires_at BETWEEN now()+interval '167 hours' AND now()+interval '168 hours' AS refreshed
      FROM app.sessions WHERE id=$1`,
      [visitor.session],
    );
    assert.deepEqual(rows.rows, hours < 0 ? [] : [{ touched: renewed, refreshed: renewed }]);
  }
  await lifecycle(150, '', 404, false);
  await lifecycle(1, forget, 404, false);
  await lifecycle(143, forget + 'x', 404, true);
  await lifecycle(1, '', 401, true, expected);
  await lifecycle(-1, forget, 401, false);
  for (const path of paths) {
    await read(path);
    await read(path, 200, member.cookie, 'HEAD');
    await read(path, 401, '');
    await read(path, 401, '', 'HEAD');
    await read(path.replace(item.id, 'invalid'), 404);
    await read(path, 401, member.cookie.replace('session_token=', 'session_token=x'));
    assert.deepEqual(await read(path, 404, other.cookie), {
      error: path === plans ? 'plan-not-found' : 'conversation-not-found',
    });
    await read(path, 401, member.cookie, 'GET', { 'x-tulipfarm-expected-session': 'changed' });
    await read(path, 200, member.cookie, 'GET', {
      'x-tulipfarm-expected-session': member.session,
      origin: 'https://other.example',
    });
    await read(path.replace(chat, 'bad'), 400);
    await read(path.replace(chat, randomUUID()), 404);
  }
  assert.deepEqual(await read(plans), { plans: [] });
  assert.equal((await read(base)).pinned, false);
  assert.deepEqual(await read(base.replace(item.id, randomUUID()), 404), { error: 'not-found' });
  await db.platform.query(`INSERT INTO ${table('tf_conversation_pins')}(membership_id,conversation_id) VALUES($1,$2)`, [
    member.mid,
    chat,
  ]);
  await db.platform.query(
    `WITH p AS (
 INSERT INTO ${table('tf_agent_plans')}(id,conversation_id,starter_user_id,starter_membership_id,title,lifecycle,budget)
 SELECT gen_random_uuid(),$1,$2,$3,state,'completed','{}' FROM unnest(ARRAY['pending','ready','running','verifying','waiting-input','waiting-approval','blocked','completed','failed','cancelled']) state RETURNING id,title)
 INSERT INTO ${table('tf_agent_plan_tasks')}(id,plan_id,key,position,kind,order_mode,title,state,created_version)
 SELECT gen_random_uuid(),id,'review',0,'work','serial','Review',title,0 FROM p`,
    [chat, member.id, member.mid],
  );
  const states = (await read(plans)).plans;
  assert.equal(states.length, 10);
  for (const plan of states) {
    assert.equal(plan.counts[plan.title], 1);
    assert.equal(plan.counts.total, plan.title === 'cancelled' ? 0 : 1);
    assert.equal(plan.canControl, true);
  }
  assert.deepEqual(Object.fromEntries(states.map(plan => [plan.title, plan.outcome])), {
    pending: 'active',
    ready: 'active',
    running: 'active',
    verifying: 'waiting',
    'waiting-input': 'waiting',
    'waiting-approval': 'waiting',
    blocked: 'failed',
    completed: 'completed',
    failed: 'failed',
    cancelled: 'empty',
  });
  await db.platform.query(
    `UPDATE ${table('tf_agent_plans')} SET planning=$2 WHERE conversation_id=$1 AND title='pending'`,
    [
      chat,
      {
        requirements: [{ key: 'report', description: 'Summary', tasks: ['review'] }],
        prerequisites: [
          { key: 'data', title: 'Data', status: 'unknown', reason: 'Waiting', tasks: ['review'], evidence: [] },
        ],
        verificationTask: 'verify',
      },
    ],
  );
  const blockedPlan = (await read(plans)).plans.find(plan => plan.title === 'pending');
  assert.equal(blockedPlan.counts.blocked, 1);
  assert.equal(blockedPlan.counts.pending, 0);
  assert.equal(blockedPlan.outcome, 'waiting');
  await db.platform.query(
    `INSERT INTO ${table('tf_agent_plans')}(id,conversation_id,starter_user_id,starter_membership_id,title,lifecycle,budget,created_at)
    SELECT gen_random_uuid(),$1,$2,$3,'Page '||i,'completed','{}',now() FROM generate_series(1,51) i`,
    [chat, member.id, member.mid],
  );
  const page = (await read(plans)).plans;
  assert.equal(page.length, 50);
  assert.ok(page.every(plan => plan.title.startsWith('Page ')));
  const pageIds = page.map(plan => plan.id);
  assert.deepEqual(pageIds, pageIds.toSorted().reverse());
  await db.platform.query(
    `WITH m AS (
 INSERT INTO ${table('tf_conversation_messages')}(id,conversation_id,sequence,author_kind,membership_id)
 SELECT gen_random_uuid(),$1,i,CASE WHEN i=52 THEN 'assistant' ELSE 'human' END,CASE WHEN i<>52 THEN $2::uuid END FROM generate_series(1,53) i RETURNING *)
 INSERT INTO ${table('tf_conversation_parts')}(conversation_id,message_id,ordinal,kind,text,rich_content)
 SELECT conversation_id,id,0,'text',CASE sequence WHEN 50 THEN 'Rich' WHEN 52 THEN E'Answer\\r\\nTULIPMEM  ' ELSE 'hello 🌷' END,
 CASE WHEN sequence=50 THEN '{"version":1,"doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Rich","marks":[{"type":"bold"}]}]}]}}'::jsonb END FROM m`,
    [chat, member.mid],
  );
  const results = table('tf_conversation_results');
  await db.platform.query(
    `WITH t AS (
 INSERT INTO ${table('tf_conversation_turns')}(id,conversation_id,source_message_id,accepted_sequence,responder,status,attempt_epoch,response_message_id,lease_until)
 SELECT gen_random_uuid(),$1,h.id,h.sequence,'gpt-5',CASE WHEN h.sequence=51 THEN 'completed' ELSE 'processing' END,1,r.id,CASE WHEN h.sequence=53 THEN now()+interval '5 minutes' END
 FROM ${table('tf_conversation_messages')} h LEFT JOIN ${table('tf_conversation_messages')} r ON r.conversation_id=h.conversation_id AND r.sequence=h.sequence+1
 WHERE h.conversation_id=$1 AND h.sequence IN (51,53) RETURNING *)
 INSERT INTO ${results}(conversation_id,turn_id,message_id,sources) SELECT conversation_id,id,response_message_id,'[]' FROM t WHERE response_message_id IS NOT NULL`,
    [chat],
  );
  const metadata = await read(base);
  assert.equal(metadata.model, 'gpt-5');
  assert.equal(metadata.pinned, true);
  assert.equal((await compare(messages)).nextBefore, 4);
  for (const before of ['52', '1', '2147483647']) await compare(`${messages}?before=${before}`);
  for (const before of ['bad', '0', '01', '2147483648', '2&before=3'])
    await compare(`${messages}?before=${before}`, 400);
  const calls = table('tf_conversation_tool_calls');
  const turns = table('tf_conversation_turns');
  const steps = table('tf_conversation_execution_steps');
  await db.platform.query(
    `WITH c AS (
    INSERT INTO ${calls}(id,conversation_id,turn_id,sequence,tool,status)
    SELECT gen_random_uuid(),$1,id,1,'google.read',CASE WHEN accepted_sequence=51 THEN 'completed' ELSE 'running' END FROM ${turns} WHERE conversation_id=$1 RETURNING *)
    INSERT INTO ${steps}(call_id,turn_id,call,sources,output)
    SELECT id,turn_id,'{"tool":"google.read","operation":{"kind":"calendar.events.list","calendarId":"primary"}}','[]','{"result":{},"sources":[]}' FROM c WHERE status='completed'`,
    [chat],
  );
  const callId = (await compare(messages)).messages.at(-3).calendarResults[0].callId;
  const integrations = table('tf_google_integrations');
  const grants = table('tf_google_grants');
  const integrationId = randomUUID();
  const scopes = ['https://www.googleapis.com/auth/calendar'];
  await db.platform.query(
    `INSERT INTO ${integrations}(id,user_id,membership_id,generation,status,account_id,email,credential,scopes)
    VALUES($1,$2,$3,1,'connected','test-google','calendar@example.test','{}',$4)`,
    [integrationId, member.id, member.mid, scopes],
  );
  const event = {
    id: 'meeting1',
    summary: 'Team meeting',
    start: { dateTime: '2026-10-05T09:00:00Z' },
    end: { dateTime: '2026-10-05T10:00:00Z' },
  };
  await db.platform.query(`UPDATE ${steps} SET output=$1 WHERE call_id=$2`, [
    {
      result: { provider: 'google-workspace', untrusted: true, data: { untrusted: true, data: { items: [event] } } },
      sources: [
        {
          kind: 'google-integration',
          integrationId,
          accountId: 'test-google',
          membershipId: member.mid,
          generation: 1,
          scopes,
          requiredScopes: scopes,
        },
      ],
    },
    callId,
  ]);
  const calendar = async () => (await compare(messages)).messages.at(-3).calendarResults[0];
  assert.equal((await calendar()).events[0].title, event.summary);
  await db.platform.query(`UPDATE ${integrations} SET scopes=$2 WHERE id=$1`, [
    integrationId,
    ['https://www.googleapis.com/auth/drive'],
  ]);
  assert.equal((await calendar()).kind, 'unavailable');
  await db.platform.query(`UPDATE ${integrations} SET scopes=$2 WHERE id=$1`, [integrationId, scopes]);
  await db.platform.query(`UPDATE ${integrations} SET ownership='shared' WHERE id=$1`, [integrationId]);
  assert.equal((await calendar()).kind, 'unavailable');
  await db.platform.query(
    `INSERT INTO ${grants}(integration_id,grantee,role,granted_by) VALUES($1,'workspace','use',$2)`,
    [integrationId, member.mid],
  );
  assert.equal((await calendar()).events[0].title, event.summary);
  await db.platform.query(`DELETE FROM ${grants} WHERE integration_id=$1`, [integrationId]);
  assert.equal((await calendar()).kind, 'unavailable');
  await db.platform.query(`UPDATE ${integrations} SET ownership='personal',generation=2 WHERE id=$1`, [integrationId]);
  assert.equal((await calendar()).kind, 'unavailable');
  const setSources = (sources: unknown[], relation = results) =>
    db.platform.query(`UPDATE ${relation} SET sources=$2 WHERE conversation_id=$1`, [chat, JSON.stringify(sources)]);
  const google = {
    kind: 'google-integration',
    integrationId,
    membershipId: member.mid,
    accountId: 'test-google',
    generation: 2,
    scopes,
    requiredScopes: scopes,
  };
  await setSources([google]);
  const granted = await compare(messages);
  assert.match(granted.messages.at(-2).parts[0].text, /Answer/);
  await setSources([{ ...google, generation: 1 }]);
  assert.match((await compare(messages)).messages.at(-2).parts[0].text, /Google account/);
  const protectedPage = async (status = 200) => {
    const start = hits;
    const response = await fetch(native + messages, {
      headers: { cookie: member.cookie },
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(hits, start);
    assert.equal(response.status, status);
    const body = await response.json();
    for (const secret of [personalToken, teamToken, ring.keys.fixture])
      assert.ok(!JSON.stringify(body).includes(secret));
    if (status === 503) {
      assert.equal(response.headers.get('retry-after'), '5');
      assert.deepEqual(body, { error: 'conversations-unavailable' });
      return;
    }
    const { digest, ...page } = body;
    assert.equal(digest, createHash('sha256').update(JSON.stringify(page)).digest('hex'));
    assert.equal(page.nextBefore, 4);
    assert.deepEqual(page.messages.at(-1), granted.messages.at(-1));
    return body;
  };
  await setSources([{ kind: 'unknown' }]);
  assert.match((await protectedPage()).messages.at(-2).parts[0].text, /hidden/);
  await setSources([
    { kind: 'personal-memory', membershipId: member.mid },
    { kind: 'private-conversation', conversationId: chat },
  ]);
  assert.deepEqual(await protectedPage(), granted);
  await setSources([{ kind: 'personal-memory', membershipId: other.mid }]);
  assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  const team = randomUUID();
  const integration = randomUUID();
  const sourceId = randomUUID();
  await db.platform.query(`INSERT INTO ${table('tf_teams')}(id,name) VALUES($1,'Source team')`, [team]);
  await db.platform.query(`INSERT INTO ${table('tf_member_teams')}(team_id,membership_id) VALUES($1,$2)`, [
    team,
    member.mid,
  ]);
  await setSources([{ kind: 'creation-team', authority: 'agent', teamId: team }]);
  assert.deepEqual(await protectedPage(), granted);
  await db.platform.query(
    `INSERT INTO ${table('tf_integrations')}(id,owning_team_id,name,credential,creation_intent,created_by) VALUES ($1,$2,'History','{}','{}','{}')`,
    [integration, team],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_integration_sources')}(id,integration_id,owner,repo) VALUES($1,$2,'fixture','history')`,
    [sourceId, integration],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_integration_grants')}(integration_id,team_id,permission) VALUES($1,$2,'read'),($1,$2,'use')`,
    [integration, team],
  );
  const teamGrants = table('tf_integration_source_grants');
  await db.platform.query(`INSERT INTO ${teamGrants}(integration_id,source_id,team_id) VALUES($1,$2,$3)`, [
    integration,
    sourceId,
    team,
  ]);
  await setSources([{ kind: 'integration-source', integrationId: integration, sourceId }]);
  assert.deepEqual(await protectedPage(), granted);
  await db.platform.query(`DELETE FROM ${teamGrants} WHERE source_id=$1`, [sourceId]);
  assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  const selection = table('tf_github_chat_selection');
  const binding = {
    workspaceId: item.id,
    accountId,
    membershipId: member.mid,
    generation: 1,
    purpose: 'token' as const,
  };
  const encrypted = personalCipher(ring).encrypt(binding, personalToken);
  await db.platform.query(
    `INSERT INTO ${table('tf_github_accounts')}(id,owner_membership_id,generation,state,config_hash,identity,credential,use_for_chat)
     VALUES($1,$2,1,'active','fixture','{"login":"fixture"}',$3,true)`,
    [accountId, member.mid, encrypted],
  );
  await db.platform.query(
    `INSERT INTO ${selection}(conversation_id,account_id,account_generation,version,context_start) VALUES($1,$2,1,1,1)`,
    [chat, accountId],
  );
  const github = (number: number) => ({
    kind: 'github-personal',
    accountId,
    membershipId: member.mid,
    conversationId: chat,
    generation: 1,
    selectionVersion: 1,
    proof: {
      operation: { kind: 'issue.read', owner: 'fixture', repo: 'history', number },
      transport: 'rest',
      digest: 'a'.repeat(64),
    },
  });
  await setSources([google, github(1)]);
  assert.deepEqual(await protectedPage(), granted);
  assert.deepEqual(providerCalls, ['/repos/fixture/history/issues/1']);
  const [{ revision }] = (
    await db.platform.query(
      `SELECT concat_ws(':',s.xmin,a.xmin) AS revision FROM ${selection} s JOIN ${table('tf_github_accounts')} a ON a.id=s.account_id WHERE s.conversation_id=$1`,
      [chat],
    )
  ).rows;
  const request = {
    workspace: item.id,
    user: member.id,
    membership: member.mid,
    generation: 1,
    selection_version: 1,
    revision,
    origin: { kind: 'chat', conversationId: chat },
    binding: { Personal: { account_id: accountId, proof: github(1).proof } },
  };
  async function ipc(input: object, path = socket) {
    const channel = createConnection(path);
    channel.setTimeout(5000, () => channel.destroy(new Error('IPC timeout')));
    channel.end(JSON.stringify(input));
    let reply = '';
    for await (const chunk of channel) reply += chunk;
    return reply;
  }
  assert.equal(await ipc(request), '"Granted"');
  const scopedSocket = `${dir}/scoped.sock`;
  await startVerifier(scopedSocket, 'fixture/other');
  assert.equal(await ipc(request, scopedSocket), '"Unavailable"');
  assert.equal(await ipc({ ...request, user: other.id }), '"Revoked"');
  assert.equal(await ipc({ ...request, selection_version: 2 }), '"Revoked"');
  assert.equal(await ipc({ ...request, revision: 'stale' }), '"Revoked"');
  assert.equal(providerCalls.length, 2);
  const overlap = { ...request, binding: { Personal: { account_id: accountId, proof: github(12).proof } } };
  const firstCheck = ipc(overlap);
  assert.equal(await Promise.race([started.promise, firstCheck]), undefined);
  const secondCheck = ipc(overlap);
  try {
    assert.equal(await ipc({ ...overlap, revision: 'stale' }), '"Revoked"');
    assert.equal(await ipc(request), '"Granted"');
  } finally {
    finish.resolve();
  }
  assert.deepEqual(await Promise.all([firstCheck, secondCheck]), ['"Granted"', '"Granted"']);
  const checks = () => providerCalls.filter(path => path === '/repos/fixture/history/issues/12').length;
  assert.equal(checks(), 1);
  assert.equal(await ipc(overlap), '"Granted"');
  assert.equal(checks(), 2);
  const accounts = table('tf_atlassian_accounts');
  const atlasGrants = table('tf_atlassian_account_team_grants');
  const atlas = {
    kind: 'atlassian-source',
    accountId: randomUUID(),
    sourceId: randomUUID(),
    membershipId: member.mid,
    binding: '{"project":1}',
    generation: 1,
    grantsVersion: 1,
  };
  const personal = randomUUID();
  for (const id of [atlas.accountId, personal])
    await db.platform.query(
      `INSERT INTO ${accounts}(id,protocol,ownership,owner_membership_id,state,config_hash,identity,resources,scopes,credential,expires_at)
       VALUES($1,'atlassian-rest',$2,$3,'active','fixture','{"id":"reader","qualification":"verified"}','[{"id":"site"}]',ARRAY['read:jira-work'],'{}',now()+interval '1 hour')`,
      [id, id === personal ? 'personal' : 'business', id === personal ? member.mid : null],
    );
  await db.platform.query(
    `INSERT INTO ${table('tf_atlassian_sources')}(id,account_id,membership_id,name,binding) VALUES($1,$2,$3,'Fixture',$4)`,
    [atlas.sourceId, atlas.accountId, member.mid, atlas.binding],
  );
  const retain = (sources: object[]) =>
    db.platform.query(`UPDATE ${steps} SET sources=$1 WHERE call_id=$2`, [JSON.stringify(sources), callId]);
  const label = (page: typeof granted) => page.messages.at(-3).tools[0].presentation.label;
  const answer = async () => (await protectedPage()).messages.at(-2).parts[0].text;
  await db.platform.query(`UPDATE ${integrations} SET generation=1 WHERE id=$1`, [integrationId]);
  await retain([atlas]);
  await setSources([atlas]);
  const standalone = await compare(messages);
  assert.match(standalone.messages.at(-2).parts[0].text, /Answer/);
  assert.equal(label(standalone), 'Used a tool');
  await db.platform.query(`INSERT INTO ${atlasGrants} VALUES($1,$2)`, [atlas.accountId, team]);
  assert.notEqual(label(await compare(messages)), 'Used a tool');
  await db.platform.query(`UPDATE ${integrations} SET generation=2 WHERE id=$1`, [integrationId]);
  await retain([]);
  const documents = table('tf_knowledge_documents');
  const revisions = table('tf_knowledge_revisions');
  const archive = randomUUID();
  async function cite(provider: 'note' | 'jira' | 'conversation', sources: object[]) {
    const ref = {
      kind: 'knowledge-document',
      workspaceId: item.id,
      sourceId: randomUUID(),
      documentId: randomUUID(),
      revisionId: randomUUID(),
      publicationId: randomUUID(),
      accessEpoch: 1,
    };
    await db.platform.query(
      `INSERT INTO ${table('tf_knowledge_sources')}(id,provider,account_namespace,selection,owner_membership_id)
       VALUES($1,$2,'site',$3,$4)`,
      [
        ref.sourceId,
        provider,
        provider === 'conversation' ? 'conversations' : provider === 'jira' ? '{}' : ref.documentId,
        member.mid,
      ],
    );
    await db.platform.query(`INSERT INTO ${documents}(id,source_id,native_id) VALUES($1,$2,$3)`, [
      ref.documentId,
      ref.sourceId,
      provider === 'conversation' ? archive : 'issue:1',
    ]);
    await db.platform.query(
      `INSERT INTO ${revisions}(id,document_id,source_revision,title,original,original_bytes,parser_profile,sources,fingerprint)
       VALUES($1,$2,'v1','Test',$3,1,'{}',$4,repeat('a',64))`,
      [
        ref.revisionId,
        ref.documentId,
        { kind: 'object', key: ref.revisionId, bytes: 1, sha256: 'a'.repeat(64) },
        JSON.stringify(sources),
      ],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_knowledge_publications')}(id,document_id,revision_id,markdown,pages,tokens,chunk_count,fingerprint)
       VALUES($1,$2,$3,'x',1,1,1,repeat('a',64))`,
      [ref.publicationId, ref.documentId, ref.revisionId],
    );
    await db.platform.query(`UPDATE ${documents} SET observed_revision_id=$2,lexical_publication_id=$3 WHERE id=$1`, [
      ref.documentId,
      ref.revisionId,
      ref.publicationId,
    ]);
    return ref;
  }
  const leaf = await cite('note', [atlas, google]);
  const middle = await cite('note', [leaf]);
  const root = await cite('conversation', [middle, leaf]);
  await db.platform.query(
    `INSERT INTO ${chats}(id,owner_user_id,owner_membership_id,is_closed) VALUES($1,$2,$3,true)`,
    [archive, member.id, member.mid],
  );
  await db.platform.query(
    `WITH m AS (INSERT INTO ${table('tf_conversation_messages')}(id,conversation_id,sequence,author_kind,membership_id)
       VALUES(gen_random_uuid(),$1,1,'human',$2) RETURNING id)
     INSERT INTO ${table('tf_knowledge_conversation_revisions')}(revision_id,conversation_id,generation,covered_through,coverage_message_id,requester_user_id,requester_membership_id,original_text)
     SELECT $3,c.id,c.activity_generation,1,m.id,$4,$2,'x' FROM m,${chats} c WHERE c.id=$1`,
    [archive, member.mid, root.revisionId, member.id],
  );
  const dependencies = (sources: object[]) =>
    db.platform.query(`UPDATE ${revisions} SET sources=$2 WHERE id=$1`, [leaf.revisionId, JSON.stringify(sources)]);
  await setSources([root]);
  await db.platform.query('BEGIN');
  try {
    await db.platform.query(`SELECT id FROM ${accounts} WHERE id=$1 FOR UPDATE`, [atlas.accountId]);
    await db.platform.query(`SELECT id FROM ${table('tf_atlassian_sources')} WHERE id=$1 FOR UPDATE`, [atlas.sourceId]);
    await db.platform.query(`SELECT id FROM ${chats} WHERE id=$1 FOR UPDATE`, [archive]);
    assert.deepEqual(await protectedPage(), granted);
  } finally {
    await db.platform.query('ROLLBACK');
  }
  await db.platform.query(`UPDATE ${chats} SET is_closed=false WHERE id=$1`, [archive]);
  assert.match(await answer(), /knowledge source/);
  await db.platform.query(`UPDATE ${chats} SET is_closed=true WHERE id=$1`, [archive]);
  await db.platform.query(`DELETE FROM ${atlasGrants} WHERE account_id=$1`, [atlas.accountId]);
  assert.match(await answer(), /knowledge source/);
  await db.platform.query(`INSERT INTO ${table('tf_atlassian_account_member_grants')} VALUES($1,$2)`, [
    atlas.accountId,
    member.mid,
  ]);
  assert.match(await answer(), /Answer/);
  await db.platform.query(`UPDATE ${accounts} SET expires_at=now() WHERE id=$1`, [atlas.accountId]);
  assert.match(await answer(), /knowledge source/);
  await db.platform.query(`UPDATE ${accounts} SET expires_at=now()+interval '1 hour' WHERE id=$1`, [atlas.accountId]);
  await db.platform.query(`UPDATE ${table('tf_atlassian_sources')} SET enabled=false WHERE id=$1`, [atlas.sourceId]);
  assert.match(await answer(), /knowledge source/);
  await db.platform.query(`UPDATE ${table('tf_atlassian_sources')} SET enabled=true WHERE id=$1`, [atlas.sourceId]);
  for (const staleSource of [
    { ...atlas, binding: 'not json' },
    { ...atlas, binding: '{}' },
    { ...atlas, generation: 2 },
    { ...atlas, grantsVersion: 2 },
    { ...atlas, membershipId: other.mid },
    { ...google, generation: 1 },
    { ...middle, workspaceId: randomUUID() },
    { ...middle, revisionId: randomUUID() },
    { ...middle, publicationId: randomUUID() },
    root,
    leaf,
  ]) {
    await dependencies([staleSource]);
    assert.match(await answer(), /knowledge source/);
  }
  const web = { kind: 'public-web', url: 'https://example.test/' };
  await dependencies(Array.from({ length: 1000 }, (_, i) => ({ ...web, url: web.url + i })));
  assert.match(await answer(), /knowledge source/);
  await dependencies(Array(10000).fill(web));
  assert.match(await answer(), /knowledge source/);
  await dependencies([]);
  await db.platform.query(
    `UPDATE ${documents} SET tombstoned_at=now(),retain_until=now()+interval '31 days' WHERE id=$1`,
    [leaf.documentId],
  );
  assert.match(await answer(), /knowledge source/);
  await setSources([leaf]);
  assert.match(await answer(), /removed or replaced by you/);
  await db.platform.query(`UPDATE ${table('tf_knowledge_sources')} SET owner_membership_id=$2 WHERE id=$1`, [
    leaf.sourceId,
    other.mid,
  ]);
  assert.match(await answer(), /knowledge source/);
  await db.platform.query(`UPDATE ${table('tf_knowledge_sources')} SET owner_membership_id=$2 WHERE id=$1`, [
    leaf.sourceId,
    member.mid,
  ]);
  await db.platform.query(`UPDATE ${documents} SET tombstoned_at=NULL,retain_until=NULL WHERE id=$1`, [
    leaf.documentId,
  ]);
  for (const staleRef of [
    { ...leaf, accessEpoch: 2 },
    { ...leaf, publicationId: randomUUID() },
  ]) {
    await setSources([staleRef]);
    assert.match(await answer(), /knowledge source/);
  }
  const jira = await cite('jira', []);
  const site = { cloudId: 'site', accountId: personal, accountGeneration: 1, atlassianAccountId: 'reader' };
  await db.platform.query(
    `INSERT INTO ${table('tf_knowledge_atlassian_sources')}(source_id,product,binding,selection,title,fingerprint,cursor)
     VALUES($1,'jira',$2,'{}','Test','fixture','{}')`,
    [jira.sourceId, site],
  );
  await db.platform.query(`INSERT INTO ${table('tf_knowledge_atlassian_members')} VALUES($1,$2)`, [
    jira.sourceId,
    member.mid,
  ]);
  await db.platform.query(
    `INSERT INTO ${table('tf_knowledge_atlassian_targets')}(source_id,target_id,kind,title) VALUES($1,'project:1','project','Test')`,
    [jira.sourceId],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_knowledge_atlassian_items')}(source_id,native_id,target_id,document_id,source_revision,seen_generation)
    VALUES($1,'issue:1','project:1',$2,'v1',1)`,
    [jira.sourceId, jira.documentId],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_knowledge_atlassian_access')}(source_id,native_id,membership_id,binding,observed_at,expires_at)
    VALUES($1,'issue:1',$2,$3,now(),now()+interval '4 minutes')`,
    [jira.sourceId, member.mid, site],
  );
  const proofs = table('tf_knowledge_access_proofs');
  await db.platform.query(
    `INSERT INTO ${proofs}(id,document_id,membership_id,access_epoch,principal,acl_version,membership_version,acl_checked_at,membership_checked_at,expires_at)
    VALUES(gen_random_uuid(),$1,$2,1,'reader','v1','1',now(),now(),now()+interval '4 minutes')`,
    [jira.documentId, member.mid],
  );
  await dependencies([jira]);
  await setSources([root]);
  assert.match(await answer(), /Answer/);
  await db.platform.query(
    `UPDATE ${proofs} SET acl_checked_at=now()-interval '2 minutes',membership_checked_at=now()-interval '2 minutes',expires_at=now()-interval '1 minute' WHERE document_id=$1`,
    [jira.documentId],
  );
  assert.match(await answer(), /knowledge source/);
  const beforeNested = providerCalls.length;
  await dependencies([github(1)]);
  assert.match(await answer(), /Answer/);
  assert.equal(providerCalls.length, beforeNested + 1);
  await dependencies([github(3)]);
  assert.match(await answer(), /knowledge source/);
  await dependencies([github(4)]);
  await protectedPage(503);
  await dependencies([atlas]);
  await setSources([google, github(2)]);
  assert.deepEqual(await protectedPage(), granted);
  const source = (proof: object) => ({ ...github(1), proof: { ...github(1).proof, ...proof } });
  const repo = { owner: 'fixture', repo: 'history' };
  const download = {
    id: randomUUID(),
    operation: { kind: 'release.download', ...repo, id: 9 },
    filename: asset.name,
    size: asset.size,
    sha256: 'b'.repeat(64),
  };
  const receipt = { operation: { kind: 'release.asset', ...repo, id: 9 }, download };
  await setSources([root]);
  await dependencies([source(receipt)]);
  assert.match(await answer(), /knowledge source/);
  await dependencies([atlas]);
  await setSources([source({ ...receipt, digest: createHash('sha256').update(JSON.stringify(asset)).digest('hex') })]);
  assert.deepEqual(await protectedPage(), granted);
  await setSources([source(receipt)]);
  assert.match((await protectedPage()).messages.at(-2).parts[0].text, /GitHub source it used changed/);
  for (const [kind, read, identity] of [
    ['actions.artifact-download', 'actions.artifact', artifact],
    ['actions.run-logs-download', 'actions.run', run],
  ] as const) {
    await setSources([
      source({
        operation: { kind: read, ...repo, id: identity.id },
        download: { ...download, operation: { kind, ...repo, id: identity.id } },
        digest: createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
      }),
    ]);
    assert.deepEqual(await protectedPage(), granted);
  }
  await setSources([
    source({ operation: { kind: 'repository.read', ...repo } }),
    source({ operation: { kind: 'pull.read', ...repo, number: 2 } }),
  ]);
  assert.deepEqual(await protectedPage(), granted);
  const search = { kind: 'issue.search', query: 'test', page: 1, perPage: 10 };
  await setSources([
    source({ operation: search, accessTargets: [github(1).proof.operation, github(2).proof.operation] }),
  ]);
  assert.deepEqual(await protectedPage(), granted);
  assert.deepEqual(providerCalls.slice(-2), ['/repos/fixture/history/issues/1', '/repos/fixture/history/issues/2']);
  await setSources([source({ operation: { kind: 'file.read', ...repo, path: 'a b.txt', ref: 'main' } })]);
  assert.deepEqual(await protectedPage(), granted);
  const beforeDenied = providerCalls.length;
  await setSources([
    source({ operation: search, accessTargets: Array(30).fill(github(1).proof.operation) }),
    github(1),
    github(2),
    github(3),
  ]);
  await protectedPage(503);
  for (const invalid of [
    source({ transport: 'official-mcp' }),
    source({ transport: 'graphql' }),
    source({ operation: search, accessTargets: [] }),
    source({ operation: search, accessTargets: [{ kind: 'repository.read', ...repo }] }),
    source({ ...receipt, operation: { ...receipt.operation, id: 10 } }),
    source({ accessTargets: null }),
    { ...github(1), membershipId: other.mid },
  ]) {
    await setSources([invalid]);
    assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  }
  await db.platform.query(`UPDATE ${table('tf_github_accounts')} SET credential=$2 WHERE id=$1`, [
    accountId,
    personalCipher(ring).encrypt({ ...binding, membershipId: other.mid }, personalToken),
  ]);
  await setSources([github(1)]);
  await protectedPage(503);
  await db.platform.query(`UPDATE ${table('tf_github_accounts')} SET credential=$2 WHERE id=$1`, [
    accountId,
    encrypted,
  ]);
  assert.equal(providerCalls.length, beforeDenied);
  await setSources([github(3)]);
  assert.match((await protectedPage()).messages.at(-2).parts[0].text, /selected GitHub account/);
  for (const number of [4, 6, 9, 10, 11]) {
    await setSources([github(number)]);
    await protectedPage(503);
    assert.equal(providerCalls.at(-1), `/repos/fixture/history/issues/${number}`);
  }
  await setSources([{ ...github(4), generation: 2 }]);
  assert.match((await protectedPage()).messages.at(-2).parts[0].text, /selected GitHub account/);
  await setSources([{ ...github(1), proof: { ...github(1).proof, digest: 'bad' }, granted: true }]);
  assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  await setSources([github(5)]);
  const pending = protectedPage();
  assert.equal(await Promise.race([checking.promise, pending]), undefined);
  const idle = await db.databaseAdmin.query(
    `SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction' AND pid<>pg_backend_pid()`,
  );
  assert.equal(idle.rowCount, 0);
  await db.platform.query(`UPDATE ${selection} SET version=2 WHERE conversation_id=$1`, [chat]);
  release.resolve();
  assert.match((await pending).messages.at(-2).parts[0].text, /selected GitHub account/);
  await db.platform.query(`UPDATE ${table('tf_integrations')} SET credential=$2 WHERE id=$1`, [
    integration,
    teamCipher(ring).encrypt(item.id, integration, 1, teamToken),
  ]);
  await db.platform.query(
    `UPDATE ${selection} SET account_id=NULL,account_generation=NULL,integration_id=$2,integration_generation=1,investigation=true,version=3 WHERE conversation_id=$1`,
    [chat, integration],
  );
  await db.platform.query(
    `INSERT INTO ${teamGrants}(integration_id,source_id,team_id,permission) VALUES($1,$2,$3,'github.issues.read')`,
    [integration, sourceId, team],
  );
  const teamSource = (operation: object) => ({
    kind: 'github-source',
    integrationId: integration,
    sourceId,
    generation: 1,
    grantsVersion: 1,
    requiredPermissions: ['github.issues.read'],
    investigation: { membershipId: member.mid, selectionVersion: 3, origin: { kind: 'chat', conversationId: chat } },
    readProof: { operation },
  });
  const comments = { kind: 'issue.comments', ...repo, number: 7, page: 1, perPage: 10 };
  await setSources([teamSource(comments)]);
  assert.deepEqual(await protectedPage(), granted);
  assert.deepEqual(providerCalls.slice(-2), [
    '/repos/fixture/history/issues/7',
    '/repos/fixture/history/issues/7/comments?per_page=10&page=1',
  ]);
  await setSources([teamSource(github(8).proof.operation)]);
  assert.match((await protectedPage()).messages.at(-2).parts[0].text, /selected GitHub account/);
  await setSources([root]);
  await dependencies([teamSource(comments)]);
  assert.match(await answer(), /Answer/);
  const beforeTeamDenied = providerCalls.length;
  await setSources([teamSource({ ...comments, repo: 'other' })]);
  assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  await db.platform.query(`DELETE FROM ${teamGrants} WHERE source_id=$1`, [sourceId]);
  await setSources([root]);
  assert.match(await answer(), /knowledge source/);
  await dependencies([atlas]);
  await setSources([teamSource(comments)]);
  assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  assert.equal(providerCalls.length, beforeTeamDenied);
  worker.kill();
  await stopped;
  await db.platform.query(
    `UPDATE ${selection} SET integration_id=NULL,integration_generation=NULL,investigation=false,account_id=$2,account_generation=1,version=4 WHERE conversation_id=$1`,
    [chat, accountId],
  );
  await setSources([{ ...github(1), selectionVersion: 4 }]);
  await protectedPage(503);
  await setSources([]);
  const insert = (name: string, values: Record<string, unknown>) =>
    db.platform.query(
      `INSERT INTO ${table(name)}(${Object.keys(values).join(',')}) VALUES(${Object.keys(values).map((_, index) => `$${index + 1}`)})`,
      Object.values(values),
    );
  const mcpApp = async (owner: string) => {
    const id = randomUUID();
    await insert('tf_mcp_integrations', {
      id,
      ownership: 'personal',
      owner_membership_id: owner,
      name: `Fixture ${id}`,
      endpoint: 'https://example.com/mcp',
      server_identity: 'fixture',
      auth_method: 'none',
      lifecycle: 'active',
      authorization_epoch: 1,
      credential: '{}',
    });
    return { kind: 'mcp-integration', integrationId: id, authorizationEpoch: 1 };
  };
  const drafts: string[] = [];
  const savedAgent = async (definition: object, draftSources?: object[]) => {
    const agentId = randomUUID();
    const command = randomUUID();
    const soul = randomBytes(20).toString('hex');
    const revision = randomBytes(32).toString('hex');
    await insert('tf_agents', { id: agentId, enabled: true, owning_team_id: team, display_name: 'Cited' });
    await insert('tf_agent_definitions', { agent_id: agentId, revision, definition });
    await insert('tf_agent_commands', {
      id: command,
      agent_id: agentId,
      membership_id: member.mid,
      user_id: member.id,
      request_id: command,
      input: '{}',
      status: 'accepted',
      accepted_revision: soul,
    });
    await insert('tf_soul_revisions', {
      revision: soul,
      parent_revision: '0'.repeat(40),
      agent_command_id: command,
      bundle_key: 'fixture',
      bundle_sha256: 'b'.repeat(64),
    });
    await insert('tf_agent_saved_revisions', {
      agent_id: agentId,
      soul_revision: soul,
      definition_revision: revision,
      projection: '{}',
    });
    await db.platform.query(`UPDATE ${table('tf_agents')} SET saved_revision=$2 WHERE id=$1`, [agentId, soul]);
    await insert('tf_agent_grants', { agent_id: agentId, team_id: team, permission: 'read' });
    if (draftSources) {
      const draft = randomUUID();
      drafts.push(draft);
      await db.platform.query(
        `INSERT INTO ${table('tf_conversation_tool_calls')}(id,conversation_id,turn_id,sequence,tool,status)
         SELECT $1,$2,t.id,(SELECT COALESCE(max(sequence),0)+1 FROM ${table('tf_conversation_tool_calls')} WHERE turn_id=t.id),'agents.draft','completed'
         FROM ${turns} t WHERE t.conversation_id=$2 AND t.accepted_sequence=51`,
        [draft, chat],
      );
      await db.platform.query(
        `INSERT INTO ${table('tf_chat_authoring_drafts')}(id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources)
         SELECT $1,$2,id,$3,$4,'{"kind":"agent"}',$5,$6 FROM ${turns} WHERE conversation_id=$2 AND accepted_sequence=51`,
        [draft, chat, member.mid, member.id, 'd'.repeat(64), JSON.stringify(draftSources)],
      );
      await insert('tf_chat_authoring_decisions', {
        draft_id: draft,
        membership_id: member.mid,
        command_id: randomUUID(),
        input: '{}',
        outcome: { kind: 'agent', receipt: { commandId: command } },
      });
    }
    return { kind: 'agent-definition', agentId, revision: soul };
  };
  const usable = await mcpApp(member.mid);
  const lost = await mcpApp(other.mid);
  const viewed = await savedAgent({ sources: [lost] });
  const own = { kind: 'private-conversation', conversationId: chat };
  const gone = await savedAgent({ sources: [usable] });
  await db.platform.query(`UPDATE ${table('tf_agents')} SET deleted_at=now() WHERE id=$1`, [gone.agentId]);
  const revoked = await savedAgent({ sources: [usable] });
  await db.platform.query(`DELETE FROM ${table('tf_agent_grants')} WHERE agent_id=$1`, [revoked.agentId]);
  const output = (await db.platform.query(`SELECT output FROM ${steps} WHERE call_id=$1`, [callId])).rows[0].output;
  const setOutput = (value: object) =>
    db.platform.query(`UPDATE ${steps} SET output=$2 WHERE call_id=$1`, [callId, value]);
  await setOutput({ ...output, sources: [google] });
  for (const [name, cited, shown] of [
    ['an agent whose saved definition uses a lost app', [viewed], false],
    ['an agent drafted with a lost app', [await savedAgent({}, [lost])], false],
    ['an agent whose saved definition uses a usable app', [await savedAgent({ sources: [usable] })], true],
    ['an agent drafted while viewing one that is now private', [await savedAgent({}, [usable, revoked, own])], true],
    ['an agent drafted while viewing one that uses a lost app', [await savedAgent({}, [viewed, own])], false],
    ['a deleted agent that is still granted', [gone], true],
    ['an agent whose grant was removed', [revoked], false],
  ] as const) {
    await setSources([...cited]);
    const text = (await compare(messages)).messages.at(-2).parts[0].text;
    assert.match(text, shown ? /Answer/ : /hidden/, name);
  }
  await setOutput(output);
  for (const [name, column] of [
    ['tf_chat_authoring_decisions', 'draft_id'],
    ['tf_chat_authoring_drafts', 'id'],
    ['tf_conversation_tool_calls', 'id'],
  ])
    await db.databaseAdmin.query(`DELETE FROM ${table(name)} WHERE ${column}=ANY($1)`, [drafts]);
  await setSources([]);
  await db.platform.query(
    `INSERT INTO ${table('tf_follow_ups')}(id,membership_id,user_id,surface,origin,conversation_id,instruction,due_at,status,chain_root_id,chain_depth,chain_started_at,fired_message_id,sources)
     SELECT gen_random_uuid(),$2,$3,'chat','chat',$1,'Follow up',now(),'fired',gen_random_uuid(),1,now(),source_message_id,'[]'
     FROM ${turns} WHERE conversation_id=$1 AND accepted_sequence=51`,
    [chat, member.mid, member.id],
  );
  await compare(messages);
  const followUps = table('tf_follow_ups');
  await setSources([github(1)], followUps);
  const stale = await protectedPage();
  assert.equal(stale.messages.at(-3).followUp.instruction, 'Follow-up unavailable');
  assert.match(stale.messages.at(-2).parts[0].text, /selected GitHub account/);
  await setSources([google], followUps);
  await compare(messages);
  await setSources([{ kind: 'unknown' }], followUps);
  const hidden = await compare(messages);
  assert.equal(hidden.messages.at(-3).followUp.instruction, 'Follow-up unavailable');
  assert.equal(hidden.messages.at(-3).tools[0].presentation.label, 'Used a tool');
  assert.doesNotMatch(JSON.stringify(hidden), /Answer/);
  await setSources([], followUps);
  await compare(messages, 200, member.cookie, 'HEAD');
  const project = randomUUID();
  await db.platform.query(`INSERT INTO ${table('tf_projects')}(id,name,creator_membership_id) VALUES($1,'Shared',$2)`, [
    project,
    member.mid,
  ]);
  await db.platform.query(
    `INSERT INTO ${table('tf_project_members')}(project_id,membership_id,role) VALUES($1,$2,'member')`,
    [project, other.mid],
  );
  await db.platform.query(`UPDATE ${chats} SET project_id=$2 WHERE id=$1`, [chat, project]);
  await db.platform.query(
    `INSERT INTO ${table('tf_project_members')}(project_id,membership_id,role) VALUES($1,$2,'member')`,
    [project, member.mid],
  );
  await setSources([atlas]);
  assert.match((await compare(messages)).messages.at(-2).parts[0].text, /hidden/);
  assert.match((await compare(messages, 200, other.cookie)).messages.at(-2).parts[0].text, /hidden/);
  await setSources([leaf]);
  assert.match(await answer(), /Answer/);
  assert.match((await compare(messages, 200, other.cookie)).messages.at(-2).parts[0].text, /hidden/);
  await setSources([{ kind: 'creation-team', authority: 'agent', teamId: team }]);
  for (const viewer of [member, other])
    assert.match((await compare(messages, 200, viewer.cookie)).messages.at(-2).parts[0].text, /Answer/);
  await setSources([]);
  assert.equal((await read(base, 200, other.cookie)).projectId, project);
  const shared = (await read(plans, 200, other.cookie)).plans;
  assert.deepEqual(
    shared,
    page.map(plan => ({ ...plan, canControl: false })),
  );
  const sharedId = randomUUID();
  await db.platform.query(
    `WITH p AS (
       INSERT INTO ${table('tf_agent_plans')}(id,conversation_id,starter_user_id,starter_membership_id,title,lifecycle,budget)
       VALUES($1,$2,$3,$4,'Build a waitlist','completed','{}') RETURNING id)
     INSERT INTO ${table('tf_agent_plan_tasks')}(id,plan_id,key,position,kind,order_mode,title,state,created_version)
     SELECT gen_random_uuid(),id,step,n,'work','serial',step,'completed',0 FROM p,
       (VALUES ('build',0),('review',1)) AS tasks(step,n)`,
    [sharedId, chat, member.id, member.mid],
  );
  const [latest] = (await read(plans, 200, other.cookie)).plans;
  assert.deepEqual(
    [latest.id, latest.title, latest.counts.total, latest.canControl],
    [sharedId, 'Build a waitlist', 2, false],
  );
  await compare(messages, 200, other.cookie);
  await db.platform.query(`UPDATE ${chats} SET deleted_at=now() WHERE id=$1`, [chat]);
  for (const viewer of [member, other]) {
    assert.deepEqual(await read(base, 404, viewer.cookie), { error: 'conversation-not-found' });
    assert.deepEqual(await read(plans, 404, viewer.cookie), { error: 'plan-not-found' });
  }
  await db.platform.query(`UPDATE ${chats} SET deleted_at=NULL WHERE id=$1`, [chat]);
  await db.platform.query(`UPDATE ${table('tf_project_members')} SET removed_at=now() WHERE project_id=$1`, [project]);
  for (const path of paths) await read(path, 404, other.cookie);
  await db.platform.query(`UPDATE ${chats} SET project_id=NULL WHERE id=$1`, [chat]);
  await db.platform.query(`UPDATE ${memberships} SET removed_at=now() WHERE id=$1`, [member.mid]);
  for (const path of paths) await read(path, 404);
  await read(base.replace(chat, 'bad'), 404);
  await db.platform.query(`UPDATE ${memberships} SET removed_at=NULL WHERE id=$1`, [member.mid]);
  const start = hits;
  for (const path of [`${base}/events`, `${base}/plans/extra`, `${base}/messages/extra`]) {
    const adjacent = await fetch(native + path, { headers: { cookie: member.cookie } });
    assert.equal(adjacent.status, 404);
  }
  for (const path of paths)
    assert.equal((await fetch(native + path, { method: 'POST', headers: { cookie: member.cookie } })).status, 404);
  assert.equal(hits, start);
  await db.platform.query('DELETE FROM app.sessions WHERE id=$1', [other.session]);
  for (const path of paths) await read(path, 401, other.cookie);
  await db.platform.query(
    "UPDATE app.workspace_storage SET stage='unavailable',disabled_at=now(),disabled_operation_id=gen_random_uuid() WHERE workspace_id=$1",
    [item.id],
  );
  for (const path of paths) await read(path, 404);
  const rate = await login('limit@example.test');
  const limit = Number(env.API_RATE_LIMIT_PER_MINUTE);
  for (let i = 0; i < limit; i++) await read(i % 2 ? base : plans, 404, rate.cookie);
  await read(base.replace(item.id, item.id.toUpperCase()), 429, rate.cookie, 'HEAD');
  await read(plans, 429, rate.cookie, 'HEAD');
  await compare(messages, 429, rate.cookie);
  await read(base, 401, rate.cookie, 'GET', expected);
  const second = base.replace(item.id, randomUUID());
  for (let i = 4; i < limit; i++) await read(second, 404, rate.cookie);
  await read(second, 429, rate.cookie);
  t.diagnostic(`${comparisons} history comparisons; zero native read calls to Fastify`);
});
