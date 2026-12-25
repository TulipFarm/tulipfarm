import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { CreateBucketCommand, GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { pinnedRequest } from '@tulipfarm/workspace-mcp-transport';
import { createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { connect, fixture } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { auditFixture, origin } from '../../api/test/audit-fixture.ts';
import { createAuditDeliverySweep } from '../src/audit-delivery.ts';

async function setup(t) {
  const endpoint = process.env.TEST_AUDIT_S3_ENDPOINT;
  if (!endpoint) return t.skip('Set TEST_AUDIT_S3_ENDPOINT to disposable local RustFS');
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  const credentials = {
    accessKeyId: process.env.TEST_AUDIT_S3_ID,
    secretAccessKey: process.env.TEST_AUDIT_S3_KEY,
  };
  const env = { INTEGRATION_CREDENTIAL_KEY_ID: 'test', INTEGRATION_CREDENTIAL_KEY: randomBytes(32).toString('hex') };
  const client = new S3Client({ endpoint, forcePathStyle: true, region: 'us-east-1', credentials, maxAttempts: 1 });
  const bucket = `audit-${randomUUID()}`;
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
  const db = await fixture();
  let runtime, writer, app;
  t.after(async () => {
    client.destroy();
    await app?.close();
    await writer?.end();
    await runtime?.close();
    await db.close();
  });
  const w = await db.create();
  let other;
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 30,
    connectionsPerPool: 3,
    resolveCredential: async id => ({
      workspaceId: id,
      generation: 1,
      connectionString: db.login(id === w.id ? w : other),
    }),
  });
  const table = name => qualified(w.names.schema, name);
  const query = (sql, values = []) => db.platform.query(sql, values);
  const admin = randomUUID();
  const member = randomUUID();
  await query(
    `INSERT INTO ${table('tf_memberships')}(id,user_id,role)
    VALUES(gen_random_uuid(),$1,'admin'),(gen_random_uuid(),$2,'member')`,
    [admin, member],
  );
  let viewer = w.userId;
  const apiEnvironment = { ...env };
  app = auditFixture(runtime, () => viewer, apiEnvironment);
  const call = (method, path, payload, workspace = w.id) =>
    app.inject({ method, url: `/workspaces/${workspace}/audit/${path}`, payload, headers: { origin } });
  const settings = async () => (await call('GET', 'delivery')).json();
  const destination = { endpoint: 'https://audit.example.test', region: 'us-east-1', bucket, prefix: 'first' };
  const create = async spec => {
    const result = await call('POST', 'delivery-secrets', { ...spec, ...credentials });
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(Object.keys(result.json()), ['secretId']);
    return result.json().secretId;
  };
  const event = async (connection = db.platform) => {
    const target = randomUUID();
    await connection.query(
      `INSERT INTO ${table('tf_audit_events')}(id,actor_id,operation,subject_id)
       VALUES(gen_random_uuid(),$1,'team.create',$2)`,
      [w.membershipId, target],
    );
    return target;
  };
  const due = () => query(`UPDATE ${table('tf_audit_delivery')} SET next_at=now()-interval '1 second'`);
  const files = async prefix => {
    const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${prefix}/${w.id}/` }));
    return listed.Contents ?? [];
  };
  const read = async prefix => {
    const rows = [];
    for (const file of await files(prefix)) {
      const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: file.Key }));
      const text = await result.Body.transformToString();
      assert.ok(text.endsWith('\n'));
      rows.push(
        ...text
          .trimEnd()
          .split('\n')
          .map(line => JSON.parse(line)),
      );
    }
    assert.ok(rows.every(row => row.workspaceId === w.id));
    for (const row of rows)
      assert.deepEqual(Object.keys(row).sort(), [
        'action',
        'actorId',
        'correlationId',
        'id',
        'outcome',
        'targetId',
        'timestamp',
        'workspaceId',
      ]);
    for (const value of Object.values(credentials)) assert.ok(!JSON.stringify(rows).includes(value));
    return rows.map(row => row.targetId);
  };
  return {
    env,
    apiEnvironment,
    w,
    credentials,
    endpoint,
    destination,
    runtime,
    event,
    create,
    call,
    settings,
    due,
    files,
    read,
    table,
    query,
    admin,
    member,
    as(userId) {
      viewer = userId;
    },
    async another() {
      other = await db.create();
      return other;
    },
    async openWriter() {
      writer = await connect(db.login(w));
      return writer;
    },
  };
}

test('workspace-owned audit delivery survives departure and retries immutable, retained JSONL without gaps', async t => {
  const fixture = await setup(t);
  if (!fixture) return;
  const {
    env,
    w,
    credentials,
    endpoint,
    destination,
    runtime,
    event,
    create,
    call,
    settings,
    due,
    files,
    read,
    table,
    query,
    admin,
    member,
  } = fixture;
  const other = await fixture.another();
  const old = await event();
  const expired = await event();
  await query(`UPDATE ${table('tf_audit_history')} SET occurred_at=now()-interval '100 days' WHERE target_id=$1`, [
    expired,
  ]);
  for (const invalid of [
    'http://audit.example.test',
    'https://127.0.0.1',
    'https://a:b@audit.example.test',
    'https://audit.example.test/?token=x',
  ])
    assert.equal(
      (await call('POST', 'delivery-secrets', { ...destination, ...credentials, endpoint: invalid })).statusCode,
      400,
    );
  const secretId = await create(destination);
  const stored = (await query(`SELECT * FROM ${table('tf_audit_signing_secrets')}`)).rows;
  for (const value of Object.values(credentials)) assert.ok(!JSON.stringify(stored).includes(value));
  fixture.as(other.userId);
  assert.equal((await call('PUT', 'delivery', { secretId }, other.id)).statusCode, 404);
  fixture.as(member);
  assert.equal((await call('GET', 'delivery-secrets')).statusCode, 404);
  assert.equal((await call('POST', 'delivery-secrets', { ...destination, ...credentials })).statusCode, 404);
  assert.equal((await call('GET', 'delivery')).statusCode, 404);
  assert.equal((await call('PUT', 'delivery', { secretId })).statusCode, 404);
  assert.equal((await call('DELETE', `delivery-secrets/${secretId}`)).statusCode, 404);
  fixture.as(w.userId);
  assert.equal((await call('PUT', 'delivery', { secretId })).statusCode, 200);
  assert.equal((await settings()).cadence, 'hourly');
  await query(`UPDATE ${table('tf_memberships')} SET removed_at=now() WHERE id=$1`, [w.membershipId]);
  fixture.as(admin);
  assert.deepEqual((await call('GET', 'delivery-secrets')).json(), [{ secretId, destination }]);
  const writer = await fixture.openWriter();
  await writer.query('BEGIN');
  const late = await event(writer);
  const recent = await event();
  let loseReply = true;
  let duringLookup;
  let address = '93.184.216.34';
  const statuses = [];
  const send = async (url, init, policy) => {
    assert.equal(new URL(url).origin, destination.endpoint);
    const result = await pinnedRequest(url, init, {
      ...policy,
      dependencies: {
        lookup: async () => {
          await duringLookup?.();
          return [{ address, family: 4 }];
        },
        request: (target, options, respond) =>
          request(`${endpoint}${target.pathname}${target.search}`, { ...options, lookup: undefined }, respond),
      },
    });
    statuses.push(result.status);
    if (loseReply) {
      loseReply = false;
      await result.body?.cancel();
      throw new Error('response lost');
    }
    return result;
  };
  const sweep = createAuditDeliverySweep(runtime, async after => (after ? [] : [w.id]), env, send);
  await sweep();
  assert.deepEqual(statuses, []);
  address = '127.0.0.1';
  await due();
  await sweep();
  assert.equal((await settings()).status, 'retrying');
  assert.deepEqual(statuses, []);
  address = '93.184.216.34';
  await due();
  await sweep();
  assert.equal((await settings()).status, 'retrying');
  assert.equal((await files('first')).length, 1);
  await writer.query('COMMIT');
  await due();
  await sweep();
  assert.ok(statuses.includes(412));
  assert.equal((await settings()).status, 'delivered');
  await due();
  await sweep();
  const first = await read('first');
  assert.equal(first.filter(id => id === recent).length, 1);
  assert.equal(first.filter(id => id === late).length, 1);
  assert.ok(!first.includes(old) && !first.includes(expired));
  const count = statuses.length;
  await due();
  await sweep();
  assert.equal(statuses.length, count);
  const next = await create({ ...destination, prefix: 'second' });
  assert.equal((await call('PUT', 'delivery', { secretId: next, cadence: 'daily' })).statusCode, 200);
  assert.equal((await settings()).cadence, 'daily');
  const second = await event();
  await due();
  await sweep();
  assert.ok((await read('second')).includes(second));
  assert.ok(!(await read('second')).includes(recent));
  const backfill = await create({ ...destination, prefix: 'history' });
  assert.equal((await call('PUT', 'delivery', { secretId: backfill, includeRetained: true })).statusCode, 200);
  await due();
  await sweep();
  const history = await read('history');
  assert.ok(history.includes(old) && !history.includes(expired));
  const publicData = JSON.stringify([await settings(), (await call('GET', 'export')).body]);
  for (const value of Object.values(credentials)) assert.ok(!publicData.includes(value));
  const beforeRevoke = statuses.length;
  duringLookup = async () => assert.equal((await call('DELETE', `delivery-secrets/${backfill}`)).statusCode, 200);
  await due();
  await sweep();
  assert.equal(statuses.length, beforeRevoke);
  assert.equal((await settings()).status, 'disabled');
  await event();
  await due();
  await sweep();
  assert.deepEqual(await read('history'), history);
});

test('development audit delivery only reaches the configured loopback port and refuses redirects', async t => {
  const fixture = await setup(t);
  if (!fixture) return;
  const {
    env,
    apiEnvironment,
    w,
    credentials,
    endpoint,
    destination,
    runtime,
    event,
    create,
    call,
    settings,
    due,
    files,
    read,
  } = fixture;
  const old = await event();
  const port = new URL(endpoint).port;
  const local = { ...destination, endpoint, prefix: 'local' };
  const development = { ...env, NODE_ENV: 'development', TULIPFARM_AUDIT_TEST_S3_PORT: port };
  const postLocal = origin => call('POST', 'delivery-secrets', { ...local, ...credentials, endpoint: origin });
  const useEnvironment = environment => {
    apiEnvironment.NODE_ENV = environment.NODE_ENV;
    apiEnvironment.TULIPFARM_AUDIT_TEST_S3_PORT = environment.TULIPFARM_AUDIT_TEST_S3_PORT;
  };
  for (const environment of [
    env,
    { ...env, NODE_ENV: 'development' },
    { ...development, NODE_ENV: undefined },
    { ...development, NODE_ENV: 'test' },
    { ...development, NODE_ENV: 'production' },
    ...['0', '65536', '09000', '9000/path', 'localhost:9000'].map(value => ({
      ...development,
      TULIPFARM_AUDIT_TEST_S3_PORT: value,
    })),
  ]) {
    useEnvironment(environment);
    assert.equal((await settings()).testEndpoint, undefined);
    assert.equal((await postLocal(endpoint)).statusCode, 400);
  }
  useEnvironment(development);
  assert.equal((await settings()).testEndpoint, endpoint);
  for (const invalid of [
    `http://localhost:${port}`,
    `http://127.1:${port}`,
    `http://127.0.0.2:${port}`,
    `http://[::1]:${port}`,
    `http://127.0.0.1:${port === '9000' ? '9001' : '9000'}`,
    `https://127.0.0.1:${port}`,
    `${endpoint}/`,
    `${endpoint}/bucket`,
    `${endpoint}?q=1`,
    `${endpoint}#test`,
    `http://user@127.0.0.1:${port}`,
  ])
    assert.equal((await postLocal(invalid)).statusCode, 400);
  const localSecret = await create(local);
  assert.equal((await call('PUT', 'delivery', { secretId: localSecret })).statusCode, 200);
  const localEvent = await event();
  const discover = async after => (after ? [] : [w.id]);
  for (const environment of [
    { ...development, NODE_ENV: 'production' },
    { ...development, TULIPFARM_AUDIT_TEST_S3_PORT: '0' },
  ]) {
    useEnvironment(environment);
    assert.equal((await call('PUT', 'delivery', { secretId: localSecret })).statusCode, 400);
    assert.equal((await createAuditDeliverySweep(runtime, discover, environment)()).failed, true);
    assert.equal((await files('local')).length, 0);
    await due();
  }
  useEnvironment(development);
  assert.equal((await createAuditDeliverySweep(runtime, discover, development)()).failed, false);
  const delivered = await read('local');
  assert.ok(delivered.includes(localEvent));
  assert.ok(!delivered.includes(old));
  const redirectRequests = [];
  const redirect = createServer((req, res) => {
    redirectRequests.push(req.url);
    res.writeHead(307, { Location: '/redirected' });
    res.end();
  });
  redirect.listen(0, '127.0.0.1');
  await once(redirect, 'listening');
  t.after(() => new Promise(resolve => redirect.close(resolve)));
  const redirectEnv = { ...development, TULIPFARM_AUDIT_TEST_S3_PORT: String(redirect.address().port) };
  useEnvironment(redirectEnv);
  const redirectId = await create({ ...local, endpoint: `http://127.0.0.1:${redirect.address().port}` });
  assert.equal((await call('PUT', 'delivery', { secretId: redirectId })).statusCode, 200);
  assert.equal((await createAuditDeliverySweep(runtime, discover, redirectEnv)()).failed, true);
  assert.equal(redirectRequests.length, 1);
  assert.equal((await settings()).status, 'retrying');
});
