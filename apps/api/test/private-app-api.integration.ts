import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WorkflowClient } from '@temporalio/client';
import { s3AppStorage } from '@tulipfarm/apps/sites';
import { finishBuild, requestBuild, setPreviewBuild } from '@tulipfarm/apps/store';
import { objectStorageClient } from '@tulipfarm/workspaces/object-storage';
import { createWorkflows } from '@tulipfarm/workflows';
import { commonCompatibility, createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { fixture, markWorkspaceReady } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { createTableWithRows, tableDefinition, textField, textValues } from '../../../packages/tables/test/fixture.ts';
import { activate } from '../../../packages/workflows/test/commands.fixture.ts';
import { encryptCredential } from '../../../packages/workspaces/src/credentials.ts';
import { filesObjectFixture } from '../../../packages/workspaces/test/files-object-fixture.ts';
import { readMigrations } from '../../database/src/migrations.ts';
import { createAppActivities, type AppWork } from '../../worker/src/app-activities.ts';
import { rustGateway } from './gateway-bin.ts';
import { rustFront } from './rust-front.ts';

const previewDomain = 'drafts.example.test';
const webOrigin = 'http://localhost:5173';

test('a private app opens, publishes and reaches workspace data as the person using it', async t => {
  const old = { ...process.env };
  const db = await fixture();
  const cleanup: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      process.env = old;
      await db.close();
    }
  });
  await db.platform.query('SET search_path TO app; DROP TABLE app.accounts');
  for (const migration of await readMigrations(fileURLToPath(new URL('../../database/migrations', import.meta.url))))
    await db.platform.query(migration.sql);
  const objects = await filesObjectFixture();
  cleanup.push(() => objects.close());
  const key = randomBytes(32);
  const workspace = await db.create();
  Object.assign(process.env, {
    NODE_ENV: 'test',
    API_PROXY_MODE: 'direct',
    DATABASE_URL: db.connectionString,
    BETTER_AUTH_SECRET: randomUUID(),
    BETTER_AUTH_URL: 'http://localhost:3001',
    WEB_ORIGIN: webOrigin,
    WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
    WORKSPACE_RUNTIME_KEY_ID: 'test',
    WORKSPACE_RUNTIME_KEY: key.toString('hex'),
    WORKSPACE_CONFIRMATION_KEY_ID: 'test',
    WORKSPACE_CONFIRMATION_KEY: randomBytes(32).toString('hex'),
    WORKSPACE_CONFIRMATION_REGISTRY_DATABASE_URL: db.login(workspace, 'confirmation'),
    INTEGRATION_CREDENTIAL_KEY_ID: 'test',
    INTEGRATION_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
    EMAIL_DELIVERY_KEY_ID: 'test',
    EMAIL_DELIVERY_KEY: randomBytes(32).toString('hex'),
    TULIPFARM_APP_KEY_ROOT: randomBytes(32).toString('hex'),
    TULIPFARM_APP_PREVIEW_DOMAIN: previewDomain,
    TULIPFARM_OBJECT_STORAGE_ENDPOINT: objects.endpoint,
    TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID: 'local-fixture',
    TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY: 'local-fixture-secret',
    TULIPFARM_OBJECT_STORAGE_APPS_BUCKET: 'private-apps-fixture',
    TULIPFARM_OBJECT_STORAGE_FILES_BUCKET: 'private-files-fixture',
    TULIPFARM_PRIVATE_APP_VIEWER_SECRET: 'private-app-viewer-test-secret-32b',
    TULIPFARM_EXTENSIONS: '',
    TULIPFARM_API_ROLE: 'requests',
    TEMPORAL_ADDRESS: '127.0.0.1:1',
    ANTHROPIC_API_KEY: 'test-placeholder',
    API_RATE_LIMIT_PER_MINUTE: '360',
    DEV_AUTO_SIGN_IN: 'false',
    HOST: '127.0.0.1',
    EMAIL_PROVIDER: '',
    SMTP_HOST: '',
    ACS_CONNECTION_STRING: '',
  });
  const { buildApp } = await import('../src/app.ts');
  const app = buildApp({ agentModel: null });
  cleanup.push(() => app.close());
  const front = await rustFront(app);
  cleanup.push(() => front.close());
  const gateway = await rustGateway({ ...process.env, TULIPFARM_INTERNAL_API_ORIGIN: front.address });
  cleanup.push(() => gateway.close());

  const signIn = async (email: string) => {
    const response = await fetch(`${front.address}/v1/dev/session?email=${email}`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    const cookie = response.headers
      .getSetCookie()
      .map(value => value.split(';')[0])
      .join('; ');
    const { rows } = await db.platform.query('SELECT id FROM app.users WHERE email = $1', [email]);
    return { id: rows[0].id as string, cookie };
  };
  const member = await signIn('member@example.test');
  const memberMembership = randomUUID();
  const s = `"${workspace.names.schema}"`;
  const viewer = await signIn('viewer@example.test');
  const viewerMembership = randomUUID();
  await db.platform.query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'member'),($3,$4,'member')`, [
    memberMembership,
    member.id,
    viewerMembership,
    viewer.id,
  ]);
  const [ops, finance] = [randomUUID(), randomUUID()];
  await db.platform.query(`INSERT INTO ${s}.tf_teams(id,name) VALUES($1,'Ops'),($2,'Finance')`, [ops, finance]);
  await db.platform.query(`INSERT INTO ${s}.tf_member_teams(membership_id,team_id) VALUES($1,$2)`, [
    memberMembership,
    ops,
  ]);
  await markWorkspaceReady(db.platform, workspace.id);
  await db.platform.query('UPDATE app.workspace_storage SET runtime_credential=$2 WHERE workspace_id=$1', [
    workspace.id,
    encryptCredential(
      db.login(workspace),
      { workspaceId: workspace.id, generation: 1, capability: 'runtime' },
      { key, keyId: 'test' },
    ),
  ]);
  const runtime = createWorkspaceRuntime({
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(workspace) }),
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
  });
  cleanup.push(() => runtime.close());
  const name = textField('Name');
  const [leads, salaries] = await Promise.all(
    [
      { owningTeamId: ops, label: 'Leads', value: 'Ada' },
      { owningTeamId: finance, label: 'Salaries', value: 'Private' },
    ].map(({ value, ...table }) =>
      createTableWithRows({
        db,
        workspace,
        runtime,
        definition: tableDefinition({ ...table, fields: [name] }),
        records: [{ values: textValues(name, value) }],
      }),
    ),
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_grants(team_id,asset_id,permission)
     SELECT $1,$2,unnest(ARRAY['table.row.read','table.row.create','table.row.update','table.row.delete'])`,
    [ops, leads!.tableId],
  );
  const workflows = createWorkflows(runtime);
  const workflowId = randomUUID(),
    revision = randomUUID();
  await workflows.save(workspace.id, member.id, workflowId, {
    revision,
    expectedRevision: null,
    definition: {
      version: 1,
      name: 'Welcome',
      triggers: [],
      steps: [{ id: 'note', kind: 'transform', fields: { note: { kind: 'literal', value: 'hi' } } }],
    },
  });
  await activate(workflows, workspace.id, member.id, workflowId, revision, true);

  const request = async (person: { cookie: string }, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${front.address}/v1/workspaces/${workspace.id}/apps${path}`, {
      method,
      headers: { cookie: person.cookie, origin: webOrigin, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) : null };
  };
  const post = async (path: string, body: unknown) => {
    const response = await request(member, 'POST', path, body);
    assert.ok(response.status < 300, `${path}: ${response.status} ${response.text}`);
    return response.json;
  };
  const createApp = async (kind: 'private' | 'public' = 'private'): Promise<string> =>
    (await post('', { requestId: randomUUID(), kind, title: `Desk ${randomUUID()}` })).id;
  const ticketFor = (appId: string, person: { cookie: string }, mode: 'draft' | 'live') =>
    // oxlint-disable-next-line tulipfarm/product-copy -- This is the API path.
    request(person, 'POST', `/${appId}/preview-tickets`, { mode });
  const issue = async (appId: string, person = member, mode: 'draft' | 'live' = 'draft') => {
    const issued = await ticketFor(appId, person, mode);
    assert.ok(issued.status < 300, `${mode} ticket: ${issued.status} ${issued.text}`);
    const entry = new URL(issued.json.entryUrl);
    const send = (
      path: string,
      { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: Buffer } = {},
    ) =>
      new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }>(
        (resolve, reject) => {
          const sent = httpRequest(
            {
              host: '127.0.0.1',
              port: gateway.port,
              path,
              method,
              headers: { host: entry.host, ...(body ? { 'content-length': String(body.length) } : {}), ...headers },
            },
            async response => {
              const chunks: Buffer[] = [];
              for await (const chunk of response) chunks.push(chunk);
              resolve({
                status: response.statusCode!,
                headers: response.headers,
                text: Buffer.concat(chunks).toString('utf8'),
              });
            },
          );
          sent.on('error', reject);
          sent.end(body);
        },
      );
    const redeem = (ticket: string = issued.json.ticket) =>
      send(entry.pathname, {
        method: 'POST',
        headers: { origin: webOrigin, 'content-type': 'application/x-www-form-urlencoded' },
        body: Buffer.from(new URLSearchParams({ ticket }).toString()),
      });
    return { entry, send, redeem, ticket: issued.json.ticket as string };
  };
  const enter = async (appId: string, person = member, mode: 'draft' | 'live' = 'draft') => {
    const { entry, send, redeem } = await issue(appId, person, mode);
    const entered = await redeem();
    assert.equal(entered.status, 200, entered.text);
    const cookie = String(entered.headers['set-cookie']).split(';')[0]!;
    const call = async (
      path: string,
      { method = 'GET', key: idempotencyKey, body }: { method?: string; key?: string; body?: unknown } = {},
    ) => {
      const raw = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      const response = await send(`/_tulipfarm/v1${path}`, {
        method,
        headers: {
          cookie,
          origin: `http://${entry.host}`,
          ...(raw ? { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' } : {}),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        ...(raw ? { body: raw } : {}),
      });
      let json;
      try {
        json = JSON.parse(response.text);
      } catch {
        json = response.text;
      }
      return { ...response, json };
    };
    return { id: appId, host: entry.host, call, page: (path = '/') => send(path, { headers: { cookie } }) };
  };
  const openApp = async (kind: 'private' | 'public' = 'private') => enter(await createApp(kind));
  const expect = (result: { status: number; text: string }, status: number) =>
    assert.equal(result.status, status, `expected ${status}, got ${result.status}: ${result.text}`);
  const desk = await openApp();

  await t.test('the app knows who is using it', async () => {
    const me = await desk.call('/me');
    expect(me, 200);
    assert.deepEqual(me.json, {
      userId: member.id,
      membershipId: memberMembership,
      workspaceId: workspace.id,
      appId: desk.id,
      appRole: 'edit',
      mode: 'draft',
    });
  });

  await t.test('it lists, adds, changes and deletes rows', async () => {
    const tables = await desk.call('/tables');
    expect(tables, 200);
    const labels = tables.json.tables.map((table: { name: string }) => table.name);
    assert.ok(labels.includes('Leads') && !labels.includes('Salaries'), JSON.stringify(labels));
    const rows = `/tables/${leads!.tableId}/rows`;
    const values = async () =>
      (await desk.call(rows)).json.rows
        .map((row: { values: Record<string, { value: string }> }) => row.values[name.id]!.value)
        .sort();
    const add = { method: 'POST', key: 'add-1', body: { rows: [{ values: textValues(name, 'Bob') }] } };
    const added = await desk.call(rows, add);
    expect(added, 200);
    assert.deepEqual((await desk.call(rows, add)).json.results[0].row.id, added.json.results[0].row.id);
    assert.deepEqual(await values(), ['Ada', 'Bob']);
    const status = await desk.call(`/tables/${leads!.tableId}/requests?key=add-1&kind=create&index=0`);
    expect(status, 200);
    assert.equal(status.json.status, 'applied');
    const { id, token } = added.json.results[0].row;
    expect(
      await desk.call(`${rows}/${id}`, {
        method: 'PATCH',
        key: 'change-1',
        body: { expectedToken: token, values: textValues(name, 'Bobby') },
      }),
      200,
    );
    assert.deepEqual(await values(), ['Ada', 'Bobby']);
    const current = await desk.call(`${rows}/${id}`);
    expect(
      await desk.call(`${rows}/${id}`, {
        method: 'DELETE',
        key: 'delete-1',
        body: { expectedToken: current.json.token },
      }),
      200,
    );
    assert.deepEqual(await values(), ['Ada']);
    const unkeyed = await desk.call(rows, { method: 'POST', body: add.body });
    expect(unkeyed, 400);
    assert.equal(unkeyed.json.error.code, 'idempotency-key-required');
  });

  await t.test('two apps can use the same key without colliding', async () => {
    const other = await openApp();
    const rows = `/tables/${leads!.tableId}/rows`;
    const add = (value: string) => ({
      method: 'POST',
      key: 'shared-key',
      body: { rows: [{ values: textValues(name, value) }] },
    });
    expect(await desk.call(rows, add('From desk')), 200);
    const second = await other.call(rows, add('From other'));
    expect(second, 200);
    assert.equal(second.json.results[0].status, 'created', second.text);
  });

  await t.test('it saves and reads files', async () => {
    const saved = await desk.call('/files?name=notes.md&mediaType=text/markdown', {
      method: 'POST',
      key: 'file-1',
      body: Buffer.from('# hello'),
    });
    expect(saved, 201);
    const content = await desk.call(`/files/${saved.json.id}/content`);
    expect(content, 200);
    assert.equal(content.text, '# hello');
  });

  await t.test('it lists agents, and starts and follows a workflow', async () => {
    const agents = await desk.call('/agents');
    expect(agents, 200);
    assert.ok(Array.isArray(agents.json.agents));
    const listed = await desk.call('/workflows');
    expect(listed, 200);
    assert.deepEqual(listed.json.workflows, [{ id: workflowId, name: 'Welcome', enabled: true, canRun: true }]);
    const start = { method: 'POST', key: 'run-1', body: { input: {} } };
    const started = await desk.call(`/workflows/${workflowId}/runs`, start);
    expect(started, 202);
    assert.equal((await desk.call(`/workflows/${workflowId}/runs`, start)).json.runId, started.json.runId);
    const history = await desk.call(`/workflows/${workflowId}/runs`);
    expect(history, 200);
    assert.deepEqual(
      history.json.runs.map((run: { id: string }) => run.id),
      [started.json.runId],
    );
    expect(await desk.call(`/workflows/${workflowId}/runs/${started.json.runId}`), 200);
    expect(await desk.call(`/workflows/${workflowId}`), 200);
    expect(await desk.call(`/workflows/${workflowId}/runs`, { method: 'POST', body: { input: {} } }), 400);
    const oversized = await desk.call(`/workflows/${workflowId}/runs`, {
      method: 'POST',
      key: 'run-large',
      body: { input: { text: 'a'.repeat(33_000) } },
    });
    expect(oversized, 413);
    assert.equal(oversized.json.error.code, 'run-input-too-large');
  });

  await t.test('it cannot pass the person’s own access or leave the allowed paths', async () => {
    const hidden = await desk.call(`/tables/${salaries!.tableId}/rows`);
    expect(hidden, 404);
    assert.ok(!hidden.text.includes('Private'));
    expect(
      await desk.call(`/tables/${salaries!.tableId}/rows`, {
        method: 'POST',
        key: 'sneak',
        body: { rows: [{ values: textValues(name, 'x') }] },
      }),
      404,
    );
    for (const path of ['/members', '/access-tokens', '/tables/../members', '/tables/%2e%2e/members'])
      expect(await desk.call(path), 403);
    expect(await desk.call(`/workflows/${workflowId}`, { method: 'DELETE' }), 403);
    expect(await desk.call(`/workflows/${workflowId}/sharing`), 404);
    const forged = await fetch(`${front.address}/v1/private-app-api/me`, {
      headers: { 'tulipfarm-private-app-viewer': 'forged' },
    });
    assert.equal(forged.status, 404);
  });

  await t.test('a public app’s draft cannot use it', async () => {
    const site = await openApp('public');
    for (const path of ['/me', '/tables']) expect(await site.call(path), 403);
  });

  await t.test('each person has their own request limit, not one shared by the gateway', async () => {
    const busy = await openApp();
    const statuses: number[] = [];
    for (let sent = 0; sent < 610; sent += 10)
      statuses.push(
        ...(await Promise.all(Array.from({ length: 10 }, () => busy.call('/me')))).map(({ status }) => status),
      );
    assert.deepEqual([...new Set(statuses)], [200, 429]);
    assert.equal(statuses.filter(status => status === 200).length, 600);
    expect(await desk.call('/me'), 200);
  });

  await t.test('publishing makes it live for the people who can use it, and only for them', async () => {
    const started = mock.method(WorkflowClient.prototype, 'start', async () => ({}));
    const inWorkspace = <T>(action: Parameters<typeof runtime.transaction<T>>[2]) =>
      runtime.transaction(workspace.id, commonCompatibility, action);
    const storage = objectStorageClient(process.env);
    const releases = createAppActivities({
      transact: (_workspaceId, action) => inWorkspace(action),
      platform: db.platform,
      objects: s3AppStorage(storage, 'private-apps-fixture'),
      publisher: undefined,
    } as unknown as AppWork);
    try {
      const appId = await createApp();
      const build = async (commit: string, text: string) => {
        const body = Buffer.from(`<h1>${text}</h1>`);
        const sha256 = createHash('sha256').update(body).digest('hex');
        const manifest = Buffer.from(
          JSON.stringify([{ path: 'index.html', sha256, bytes: body.length, contentType: 'text/html' }]),
        );
        await db.platform.query(`UPDATE ${s}.tf_app_drafts SET head_commit = $2 WHERE app_id = $1`, [appId, commit]);
        return inWorkspace(async tx => {
          const { id } = await requestBuild(tx, {
            appId: appId as never,
            commit: commit as never,
            recipe: { kind: 'copy', root: '.' },
            builder: 'copy@1',
            requestedBy: memberMembership as never,
          });
          const manifestKey = `builds/${id}/manifest.json`;
          objects.objects.set(`/private-apps-fixture/${manifestKey}`, manifest);
          objects.objects.set(`/private-apps-fixture/blobs/${sha256}`, body);
          await finishBuild(tx, id, {
            ok: true,
            manifestKey,
            manifestDigest: createHash('sha256').update(manifest).digest('hex'),
            files: 1,
            bytes: body.length,
          });
          await setPreviewBuild(tx, id);
          return id as string;
        });
      };
      const publish = async (buildId: string) => {
        const admitted = await request(member, 'POST', `/${appId}/publish`, { requestId: randomUUID(), buildId });
        expect(admitted, 202);
        assert.equal(started.mock.calls.at(-1)!.arguments[0], 'appPublish');
        const input = { workspaceId: workspace.id, operationId: admitted.json.operation.id };
        assert.equal(await releases.stageAppRelease(input), true);
        assert.deepEqual(await releases.switchAppRelease(input), { appId, status: 'switched', switched: true });
        const settled = await request(member, 'GET', `/${appId}/operations/${input.operationId}`);
        expect(settled, 200);
        assert.equal(settled.json.operation.status, 'switched');
      };

      const first = await build('a'.repeat(40), 'First');
      await db.platform.query(
        `INSERT INTO ${s}.tf_app_grants(app_id,grantee,membership_id,role,granted_by)
         VALUES($1,'member:' || $2::uuid,$2::uuid,'use',$3)`,
        [appId, viewerMembership, memberMembership],
      );
      expect(await request(viewer, 'POST', `/${appId}/publish`, { requestId: randomUUID(), buildId: first }), 403);
      expect(await (await enter(appId, viewer, 'live')).call('/me'), 403);
      await publish(first);
      const live = await enter(appId, viewer, 'live');
      const shown = await live.page();
      expect(shown, 200);
      assert.equal(shown.text, '<h1>First</h1>');
      const me = await live.call('/me');
      expect(me, 200);
      assert.equal(me.json.membershipId, viewerMembership);
      assert.deepEqual([me.json.appRole, me.json.mode], ['use', 'live']);
      expect(await ticketFor(appId, viewer, 'draft'), 403);

      const second = await build('b'.repeat(40), 'Second');
      assert.equal((await live.page()).text, '<h1>First</h1>');
      const draft = await enter(appId, member, 'draft');
      assert.equal((await draft.page()).text, '<h1>Second</h1>');
      assert.equal((await draft.call('/me')).json.mode, 'draft');
      assert.notEqual(draft.host, live.host);
      await publish(second);
      assert.equal((await live.page()).text, '<h1>Second</h1>');

      const change = async (kind: 'pause' | 'resume') =>
        expect(await request(member, 'POST', `/${appId}/${kind}`, { requestId: randomUUID() }), 200);
      await change('pause');
      expect(await live.page(), 404);
      expect(await live.call('/me'), 404);
      expect(await draft.page(), 200);
      expect(await draft.call('/me'), 200);
      await change('resume');
      expect(await live.page(), 200);
      expect(await live.call('/me'), 200);
      const disable = (at: string) =>
        db.platform.query(`UPDATE ${s}.tf_apps SET disabled_at = ${at} WHERE id = $1`, [appId]);
      await disable('now()');
      for (const page of [live, draft]) {
        expect(await page.page(), 404);
        expect(await page.call('/me'), 404);
      }
      await disable('NULL');

      const listed = await request(member, 'GET', `/${appId}/releases`);
      expect(listed, 200);
      assert.deepEqual(
        listed.json.releases.map((release: { number: number; live: boolean }) => [release.number, release.live]),
        [
          [2, true],
          [1, false],
        ],
      );
      expect(await request(viewer, 'GET', `/${appId}/releases`), 403);
      const { rows } = await db.platform.query('SELECT 1 FROM app.app_hostnames WHERE app_id = $1', [appId]);
      assert.equal(rows.length, 0);
      await db.platform.query(`DELETE FROM ${s}.tf_app_grants WHERE app_id = $1 AND membership_id = $2`, [
        appId,
        viewerMembership,
      ]);
      expect(await live.page(), 403);
      expect(await live.call('/me'), 403);
    } finally {
      started.mock.restore();
      storage.destroy();
    }
  });

  await t.test('a ticket opens one session, on its own host, within 60 seconds', async () => {
    const appId = await createApp();
    const first = await issue(appId);
    const elsewhere = await issue(await createApp());
    const refused = async (attempt: ReturnType<typeof first.redeem>) => {
      const response = await attempt;
      assert.ok(response.status >= 400 && response.status < 500, `${response.status}: ${response.text}`);
      assert.equal(response.headers['set-cookie'], undefined);
    };
    await refused(elsewhere.redeem(first.ticket));
    assert.equal((await first.redeem()).status, 200);
    await refused(first.redeem());

    const late = await issue(appId);
    await db.platform.query(
      `UPDATE app.app_preview_sessions SET created_at = created_at - interval '61 seconds',
         ticket_expires_at = ticket_expires_at - interval '61 seconds'
       WHERE ticket_sha256 = encode(sha256(convert_to($1, 'UTF8')), 'hex')`,
      [late.ticket],
    );
    await refused(late.redeem());
  });

  await t.test('signing out ends the open app', async () => {
    const guest = await signIn('member@example.test');
    const open = await enter(await createApp(), guest);
    expect(await open.call('/me'), 200);
    const signedOut = await db.platform.query(
      `DELETE FROM app.sessions WHERE id = (SELECT id FROM app.sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1)`,
      [guest.id],
    );
    assert.equal(signedOut.rowCount, 1);
    expect(await open.call('/me'), 404);
    expect(await open.page(), 404);
    expect(await desk.call('/me'), 200);
  });

  await t.test('a server draft says why it is not running', async () => {
    const draft = await openApp();
    const commit = 'c'.repeat(40);
    await db.platform.query(`UPDATE ${s}.tf_app_drafts SET head_commit = $2 WHERE app_id = $1`, [draft.id, commit]);
    const buildId = await runtime.transaction(workspace.id, commonCompatibility, async tx => {
      const { id } = await requestBuild(tx, {
        appId: draft.id as never,
        commit: commit as never,
        recipe: { kind: 'server', runtime: 'node26', serve: { port: 3000, start: 'node server.js' } } as never,
        builder: 'server@1',
        requestedBy: memberMembership as never,
      });
      return id;
    });
    const shows = async (message: string) => {
      const page = await draft.page();
      expect(page, 503);
      assert.ok(page.text.includes(message), page.text);
    };
    await shows('server is stopped');
    await db.platform.query(
      `INSERT INTO ${s}.tf_app_draft_hosts(app_id,generation,build_id,state,opened_at) VALUES($1,1,$2,'starting',now())`,
      [draft.id, buildId],
    );
    await shows('server is starting');
    await db.platform.query(`UPDATE ${s}.tf_app_draft_hosts SET state = 'failed', failure = $2 WHERE app_id = $1`, [
      draft.id,
      JSON.stringify({ code: 'host-unavailable', message: 'It never answered.', retryable: true }),
    ]);
    await shows('It never answered.');
  });

  await t.test('losing access to the app ends its access to data', async () => {
    await db.platform.query(`DELETE FROM ${s}.tf_app_grants WHERE app_id = $1`, [desk.id]);
    expect(await desk.call('/tables'), 403);
    expect(await desk.page(), 403);
  });
});
