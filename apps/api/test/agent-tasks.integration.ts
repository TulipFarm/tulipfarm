import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkflowClient } from '@temporalio/client';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { authConfig, createAuth } from '../src/auth.ts';
import { registerAgentTasks } from '../src/agent-tasks.ts';
import { protectWorkspaceRequests } from '../src/business.ts';
import { workspaceMcpCatalog } from '../src/workspace-mcp-catalog.ts';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { encryptCredential } from '../../../packages/workspaces/src/credentials.ts';
import { connect, fixture } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { createAttachments } from '@tulipfarm/conversations/attachments';
import { createConversations } from '@tulipfarm/conversations';
import { savedTaskAgent } from '../../../packages/agents/test/task-fixture.ts';
import { createTaskApprovalDecision } from '@tulipfarm/agents/task-approvals';
import { createTableWithRows, tableDefinition, textField, textValues } from '../../../packages/tables/test/fixture.ts';
import { createAgentRecordTools } from '../../../packages/agents/src/record-tools.ts';
import { createAgentExecutor } from '@tulipfarm/agents';
import { createTaskRuntime } from '@tulipfarm/agents/task-runtime';
import { createAgentTasks } from '@tulipfarm/agents/tasks';

test('concurrent task GETs read GitHub sources without taking task or account write locks', async t => {
  const db = await fixture();
  let runtime, holder;
  const app = Fastify();
  t.after(async () => {
    await holder?.end();
    await app.close();
    await runtime?.close();
    await db.close();
  });
  const w = await db.create(await workspaceTableMigrations());
  const table = name => `"${w.names.schema}".${name}`;
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    maxPools: 1,
    connectionsPerPool: 4,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async () => ({ workspaceId: w.id, generation: 1, connectionString: db.login(w) }),
  });
  const reads = {
    transaction: (id, range, operation) =>
      runtime.transaction(id, range, async tx => {
        await tx.client.query(`SET LOCAL lock_timeout='100ms'`);
        return operation({ ...tx, requireGitHubSource: async () => {} });
      }),
  };
  const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
  const tasks = createAgentTasks(reads);
  const ids = [];
  const accountId = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_github_accounts')} (id,owner_membership_id,state,config_hash,identity,credential)
    VALUES ($1,$2,'active','fixture','{"id":1}','{}')`,
    [accountId, w.membershipId],
  );
  for (let index = 0; index < 2; index++) {
    const task = await tasks.start(w.id, w.userId, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      text: 'Read my repository.',
    });
    ids.push(task.id);
    await db.platform.query(
      `INSERT INTO ${table('tf_github_task_selection')} (task_id,account_id,account_generation,task_generation,version)
      VALUES ($1,$2,1,0,1)`,
      [task.id, accountId],
    );
    const source = {
      kind: 'github-personal',
      origin: 'task',
      taskId: task.id,
      taskGeneration: 0,
      accountId,
      membershipId: w.membershipId,
      generation: 1,
      selectionVersion: 1,
      proof: {
        operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
        transport: 'rest',
        digest: 'a'.repeat(64),
      },
    };
    await db.platform.query(`UPDATE ${table('tf_agent_task_messages')} SET sources=$2 WHERE task_id=$1`, [
      task.id,
      JSON.stringify([source]),
    ]);
  }
  registerAgentTasks(app, {
    runtime: reads,
    auth: { api: { getSession: async () => ({ user: { id: w.userId }, session: { id: 'fixture-session' } }) } },
  });
  const base = `/workspaces/${w.id}/agent-tasks`;
  holder = await connect(db.login(w));
  for (const lock of ['task', 'account']) {
    await holder.query('BEGIN');
    try {
      if (lock === 'task')
        for (const id of ids)
          await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 648291))', [`${w.names.schema}:${id}`]);
      else await holder.query(`SELECT id FROM ${table('tf_github_accounts')} WHERE id=$1 FOR UPDATE`, [accountId]);
      const responses = await Promise.all(
        [base, `${base}?search=repository`, ...ids.map(id => `${base}/${id}`), `${base}/${ids[0]}/history`].map(url =>
          app.inject(url),
        ),
      );
      for (const response of responses) assert.equal(response.statusCode, 200, response.body);
      assert.equal(responses[0].json().tasks.length, 2);
      assert.equal(responses[1].json().tasks.length, 2);
    } finally {
      await holder.query('ROLLBACK');
    }
  }
  await db.platform.query(`UPDATE ${table('tf_github_task_selection')} SET version=version+1`);
  assert.equal((await app.inject(`${base}/${ids[0]}`)).statusCode, 404);
  assert.deepEqual((await app.inject(base)).json().tasks, []);
});

test('task list HTTP validates opaque cursors and preserves newest-first page boundaries', async t => {
  const db = await fixture();
  let runtime;
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await runtime?.close();
    await db.close();
  });
  const w = await db.create(await workspaceTableMigrations());
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
  registerAgentTasks(app, {
    runtime,
    auth: { api: { getSession: async () => ({ user: { id: w.userId }, session: { id: 'fixture-session' } }) } },
  });
  const base = `/workspaces/${w.id}/agent-tasks`;
  for (const after of [
    randomUUID(),
    'invalid-cursor',
    'a'.repeat(257),
    Buffer.from(JSON.stringify({ createdAt: '0000-01-01T00:00:00.000000Z', id: randomUUID() })).toString('base64url'),
  ]) {
    const response = await app.inject(`${base}?after=${after}`);
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().error, 'invalid-request');
  }
  const ids = [];
  for (const createdAt of ['2026-11-01T00:00:00.123455Z', '2026-11-01T00:00:00.123456Z']) {
    const response = await app.inject({
      method: 'POST',
      url: base,
      headers: { origin: authConfig().webOrigin },
      payload: { requestId: randomUUID(), agentId: agent.agentId, text: 'Find my request.' },
    });
    assert.equal(response.statusCode, 200, response.body);
    const { id } = response.json();
    ids.unshift(id);
    await db.platform.query(
      `UPDATE "${w.names.schema}".tf_agent_tasks SET status='completed',created_at=$2 WHERE id=$1`,
      [id, createdAt],
    );
  }
  for (const search of ['', '&search=my+request']) {
    const first = await app.inject(`${base}?limit=1${search}`);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().tasks[0].id, ids[0]);
    const after = first.json().nextCursor;
    assert.equal(typeof after, 'string');
    const second = await app.inject(`${base}?limit=1&after=${encodeURIComponent(after)}${search}`);
    assert.equal(second.statusCode, 200, second.body);
    assert.deepEqual(
      second.json().tasks.map(task => task.id),
      [ids[1]],
    );
    assert.equal(second.json().nextCursor, null);
  }
});

test(
  'default app authenticates private tasks through real HTTP and retains explicitly attached bytes across continuation',
  { timeout: 120000 },
  async t => {
    const previous = process.env;
    process.env = {
      PATH: previous.PATH,
      NODE_ENV: 'test',
      TULIPFARM_API_ROLE: 'requests',
      ANTHROPIC_API_KEY: 'test-placeholder',
      TEST_ADMIN_DATABASE_URL: previous.TEST_ADMIN_DATABASE_URL,
      BETTER_AUTH_SECRET: 'synthetic-task-foundation-secret-at-least-32-characters',
      BETTER_AUTH_URL: 'http://127.0.0.1:3001',
      WEB_ORIGIN: 'http://localhost:5173',
      TEMPORAL_ADDRESS: '127.0.0.1:1',
      WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
      WORKSPACE_RUNTIME_REPLICAS: '1',
      WORKSPACE_DATABASE_CONNECTION_BUDGET: '120',
      WORKSPACE_RUNTIME_KEY_ID: 'test',
      WORKSPACE_RUNTIME_KEY: '11'.repeat(32),
      WORKSPACE_CONFIRMATION_KEY_ID: 'test',
      WORKSPACE_CONFIRMATION_KEY: '22'.repeat(32),
      INTEGRATION_CREDENTIAL_KEY_ID: 'test',
      INTEGRATION_CREDENTIAL_KEY: '33'.repeat(32),
      EMAIL_DELIVERY_KEY_ID: 'test',
      EMAIL_DELIVERY_KEY: '44'.repeat(32),
    };
    t.mock.method(WorkflowClient.prototype, 'signalWithStart', async () => ({}));
    t.mock.module('../src/workspace-mcp-catalog.ts', {
      namedExports: { workspaceMcpCatalog, registerWorkspaceMcpCatalogRefresh: () => {} },
    });
    const { buildApp } = await import('../src/app.ts');
    let db, identity, runtime, app, attachmentApp, directory;
    t.after(async () => {
      await attachmentApp?.close();
      await app?.close();
      await runtime?.close();
      await identity?.end();
      await db?.close();
      if (directory) await rm(directory, { recursive: true, force: true });
      process.env = previous;
    });
    db = await fixture();
    await db.platform.query('DROP TABLE app.accounts; SET search_path TO app');
    for (const name of ['0001_baseline.sql'])
      await db.platform.query(await readFile(new URL(`../../database/migrations/${name}`, import.meta.url), 'utf8'));
    identity = new Pool({ connectionString: db.connectionString, options: '-c search_path=app' });
    const links = [],
      auth = createAuth(
        identity,
        async ({ url }) => links.push(url),
        async () => {},
      );
    async function signIn(name) {
      await auth.api.signInMagicLink({
        headers: new Headers({ origin: process.env.WEB_ORIGIN }),
        body: { email: `${randomUUID()}@example.com`, name },
      });
      const response = await auth.handler(new Request(links.pop()));
      const cookie = response.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ');
      return { id: (await auth.api.getSession({ headers: new Headers({ cookie }) })).user.id, cookie };
    }
    const admin = await signIn('Admin'),
      owner = await signIn('Owner'),
      stranger = await signIn('Stranger');
    const migrations = await workspaceTableMigrations();
    const w = await db.create(migrations, { userId: admin.id }),
      other = await db.create(migrations);
    const table = name => `"${w.names.schema}".${name}`;
    const membershipId = randomUUID(),
      strangerMembershipId = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member'),($3,$4,'member')`,
      [membershipId, owner.id, strangerMembershipId, stranger.id],
    );
    process.env.DATABASE_URL = db.connectionString;
    process.env.WORKSPACE_CONFIRMATION_REGISTRY_DATABASE_URL = db.login(w, 'confirmation');
    for (const [workspace, slug] of [
      [w, 'tasks-proof'],
      [other, 'other-task-proof'],
    ]) {
      await identity.query(
        `INSERT INTO app.workspaces (id,request_id,created_by,name,slug,soul_commit,soul_bucket,soul_key,ready_at) VALUES ($1,$2,$3,'Tasks proof',$4,$5,'fixture','fixture',now()) ON CONFLICT (id) DO UPDATE SET soul_commit=excluded.soul_commit, soul_bucket='fixture', soul_key='fixture', ready_at=now()`,
        [workspace.id, randomUUID(), admin.id, slug, 'a'.repeat(40)],
      );
      const credential = encryptCredential(
        db.login(workspace),
        { workspaceId: workspace.id, generation: 1, capability: 'runtime' },
        { keyId: 'test', key: Buffer.from('11'.repeat(32), 'hex') },
      );
      const confirmation = encryptCredential(
        db.login(workspace, 'confirmation'),
        { workspaceId: workspace.id, generation: 1, capability: 'confirmation' },
        { keyId: 'test', key: Buffer.from('22'.repeat(32), 'hex') },
      );
      await identity.query(
        `INSERT INTO app.workspace_storage (workspace_id,stage,runtime_credential,migration_credential,confirmation_credential) VALUES ($1,'ready',$2,'{}',$3) ON CONFLICT (workspace_id) DO UPDATE SET stage='ready', runtime_credential=excluded.runtime_credential, migration_credential=excluded.migration_credential, confirmation_credential=excluded.confirmation_credential`,
        [workspace.id, credential, confirmation],
      );
    }
    await db.platform.query(
      `GRANT USAGE ON SCHEMA app TO "${w.names.confirmation}"; GRANT SELECT(workspace_id,generation,stage,confirmation_credential) ON app.workspace_storage TO "${w.names.confirmation}"`,
    );
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 20,
      resolveCredential: async id => ({
        workspaceId: id,
        generation: 1,
        connectionString: db.login(id === w.id ? w : other),
      }),
    });
    const agent = await savedTaskAgent(db, w, runtime, owner.id, membershipId);
    app = buildApp({ agentModel: null });
    const address = await app.listen({ host: '127.0.0.1', port: 0 }),
      base = `/v1/workspaces/${w.id}/agent-tasks`;
    async function http(who, method, path, body, status = 200, host = address, origin = process.env.WEB_ORIGIN) {
      const response = await fetch(`${host}${path}`, {
        method,
        headers: { cookie: who?.cookie ?? '', origin, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return result;
    }
    async function notFound(who, path, host = address, error = 'task-not-found') {
      assert.deepEqual(await http(who, 'GET', path, undefined, 404, host), { error });
    }
    await http(null, 'GET', base, undefined, 401);
    const input = { requestId: randomUUID(), agentId: agent.agentId, text: 'Private cleanup request' };
    await http(owner, 'POST', base, input, 403, address, 'https://foreign.example');
    await http(owner, 'POST', base, { ...input, approved: true }, 400);
    const first = await http(owner, 'POST', base, input);
    assert.deepEqual(await http(owner, 'POST', base, input), first);
    await http(owner, 'POST', base, { ...input, text: 'Changed' }, 409);
    assert.deepEqual(
      (await http(owner, 'GET', base)).tasks.map(task => task.id),
      [first.id],
    );
    const detail = await http(owner, 'GET', `${base}/${first.id}`);
    assert.equal(detail.definitionRevision, agent.revision);
    assert.equal(detail.flowId, first.id);
    assert.deepEqual(detail.cost, { chargedCreditUnits: '0', heldCreditUnits: '0' });
    assert.equal((await http(owner, 'GET', `${base}/${first.id}/history`)).messages[0].text, input.text);
    for (const who of [admin, stranger]) {
      await http(who, 'GET', `${base}/${first.id}`, undefined, 404);
      await http(who, 'GET', `${base}/${first.id}/history`, undefined, 404);
      await http(
        who,
        'POST',
        `${base}/${first.id}/reopen`,
        { requestId: randomUUID(), expectedGeneration: 0, text: 'Steal' },
        404,
      );
      assert.deepEqual((await http(who, 'GET', base)).tasks, []);
    }
    await http(owner, 'GET', `/v1/workspaces/${other.id}/agent-tasks/${first.id}`, undefined, 404);
    await http(
      owner,
      'POST',
      `${base}/${first.id}/reopen`,
      { requestId: randomUUID(), expectedGeneration: 0, text: 'Too soon' },
      409,
    );
    for (const name of ['tf_agent_runs', 'tf_agent_tool_calls'])
      assert.equal((await db.platform.query(`SELECT count(*)::integer AS count FROM ${table(name)}`)).rows[0].count, 0);
    await createAgentExecutor({ runtime }).configure(
      w.id,
      { kind: 'human', userId: admin.id, membershipId: w.membershipId },
      { agentId: agent.agentId, version: 0, enabled: true, teamIds: [agent.teamId], limits: [] },
    );
    await createTaskRuntime(runtime, null).process(w.id, first.id);
    assert.equal((await http(owner, 'GET', `${base}/${first.id}`)).status, 'paused');
    assert.equal((await http(owner, 'GET', `${base}/${first.id}`)).pauseReason, 'model');
    assert.equal((await http(owner, 'GET', base)).tasks.find(task => task.id === first.id).pauseReason, 'model');
    const pausedHistory = await http(owner, 'GET', `${base}/${first.id}/history`);
    const continuation = {
      requestId: randomUUID(),
      expectedGeneration: 0,
      expectedSequence: pausedHistory.messages.at(-1).sequence,
      text: 'Continue when configured.',
    };
    await http(admin, 'POST', `${base}/${first.id}/continue`, continuation, 404);
    const resumed = await http(owner, 'POST', `${base}/${first.id}/continue`, continuation);
    assert.equal(resumed.status, 'pending');
    assert.equal((await http(owner, 'GET', `${base}/${first.id}`)).pauseReason, null);
    assert.deepEqual(await http(owner, 'POST', `${base}/${first.id}/continue`, continuation), resumed);

    await t.test('real HTTP requires selected invocation teams for admins and members', async () => {
      for (const who of [admin, stranger]) await http(who, 'POST', base, { ...input, requestId: randomUUID() }, 404);
      await db.platform.query(`INSERT INTO ${table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2)`, [
        w.membershipId,
        agent.teamId,
      ]);
      try {
        const selected = await http(admin, 'POST', base, { ...input, requestId: randomUUID() });
        assert.equal(selected.status, 'pending');
        const history = await http(admin, 'GET', `${base}/${selected.id}/history`);
        assert.equal(history.messages[0].text, input.text);
        await db.platform.query(`DELETE FROM ${table('tf_member_teams')} WHERE membership_id=$1 AND team_id=$2`, [
          w.membershipId,
          agent.teamId,
        ]);
        await http(admin, 'POST', base, { ...input, requestId: randomUUID() }, 404);
        assert.deepEqual(await http(admin, 'GET', `${base}/${selected.id}/history`), history);
        assert.equal((await http(admin, 'GET', `${base}/${selected.id}`)).status, 'pending');
        await createTaskRuntime(runtime, null).process(w.id, selected.id);
        assert.equal((await http(admin, 'GET', `${base}/${selected.id}`)).status, 'failed');
        await http(
          admin,
          'POST',
          `${base}/${selected.id}/continue`,
          { requestId: randomUUID(), expectedGeneration: 0, expectedSequence: 0, text: 'Cannot resume' },
          404,
        );
        await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [selected.id]);
        await http(
          admin,
          'POST',
          `${base}/${selected.id}/reopen`,
          { requestId: randomUUID(), expectedGeneration: 0, text: 'Cannot reopen' },
          404,
        );
      } finally {
        await db.platform.query(`DELETE FROM ${table('tf_member_teams')} WHERE membership_id=$1 AND team_id=$2`, [
          w.membershipId,
          agent.teamId,
        ]);
      }
    });

    directory = await mkdtemp(join(tmpdir(), 'agent-task-attachments-'));
    const pathFor = key => join(directory, createHash('sha256').update(key).digest('hex'));
    const bytes = {
      putIfAbsent: async (key, content) => {
        try {
          await writeFile(pathFor(key), content, { flag: 'wx' });
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      },
      read: key => readFile(pathFor(key)),
      remove: key => rm(pathFor(key), { force: true }),
    };
    const attachments = createAttachments(runtime, bytes),
      conversations = createConversations(runtime);
    const conversationId = randomUUID(),
      attachmentId = randomUUID(),
      content = Buffer.from('Private attached report.');
    await conversations.create(w.id, owner.id, { chatId: conversationId, commandId: randomUUID() });
    await attachments.reserve(w.id, owner.id, conversationId, attachmentId, {
      filename: 'report.txt',
      mediaType: 'text/plain',
      size: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
    });
    await attachments.upload(w.id, owner.id, conversationId, attachmentId, content);
    await conversations.send(w.id, owner.id, conversationId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'attachment', attachmentId }],
    });
    const source = { kind: 'attachment', conversationId, attachmentId };
    const attached = await http(owner, 'POST', base, { ...input, requestId: randomUUID(), sources: [source] });
    attachmentApp = Fastify();
    attachmentApp.register(
      async routes => {
        protectWorkspaceRequests(routes, auth, runtime);
        registerAgentTasks(routes, {
          auth,
          runtime,
          attachments,
          decide: createTaskApprovalDecision({
            runtime,
            resolveConfirmationCredential: async () => db.login(w, 'confirmation'),
          }),
        });
      },
      { prefix: '/v1' },
    );
    const attachmentAddress = await attachmentApp.listen({ host: '127.0.0.1', port: 0 });
    let proposalPath;
    await t.test(
      'real owner HTTP decisions bind exact immutable changes and produce actual record effects',
      async proposalTest => {
        await db.platform.query(
          `UPDATE ${table('tf_action_review')} SET mode='ask', rule='Ask first', interpretation='Ask first', actions=ARRAY['create-table'] WHERE id=1`,
        );
        const name = textField(),
          recordId = randomUUID(),
          revision = 'b'.repeat(40);
        const { definition } = await createTableWithRows({
          db,
          workspace: w,
          runtime,
          revision,
          definition: tableDefinition({ owningTeamId: agent.teamId, label: 'Names', fields: [name] }),
          records: [{ id: recordId, values: textValues(name, ' eve ') }],
        });
        const tableId = definition.id,
          fieldId = name.id;
        const permissions = ['table.row.read', 'table.row.update', 'table.row.create'];
        for (const permission of permissions)
          await db.platform.query(`INSERT INTO ${table('tf_grants')} (team_id,asset_id,permission) VALUES ($1,$2,$3)`, [
            agent.teamId,
            tableId,
            permission,
          ]);
        const scope = [{ assetId: tableId, permissions }];
        await db.platform.query(`UPDATE ${table('tf_agent_activations')} SET scope=$2 WHERE id=$1`, [
          agent.activationId,
          JSON.stringify(scope),
        ]);
        await createAgentExecutor({ runtime }).configure(
          w.id,
          { kind: 'human', userId: admin.id, membershipId: w.membershipId },
          { agentId: agent.agentId, version: 1, enabled: true, teamIds: [agent.teamId], limits: scope },
        );
        const records = createAgentRecordTools(runtime);
        const task = await http(owner, 'POST', base, {
          requestId: randomUUID(),
          agentId: agent.agentId,
          text: 'Clean Eve',
          scope,
        });
        const unread = {
          tool: 'rows.update',
          tableId,
          expectedAppliedRevision: revision,
          recordId,
          values: { [fieldId]: { kind: 'text', value: 'Eve' } },
        };
        assert.deepEqual(
          await http(
            owner,
            'POST',
            `${base}/${task.id}/proposals`,
            { requestId: randomUUID(), generation: 0, calls: [unread] },
            409,
          ),
          { error: 'record-conflict' },
        );
        const call = {
          ...unread,
          expectedToken: (await records.getRecord(w.id, owner.id, tableId, revision, recordId)).token,
        };
        const proposal = await http(owner, 'POST', `${base}/${task.id}/proposals`, {
          requestId: randomUUID(),
          generation: 0,
          calls: [call],
        });
        const root = `${base}/${task.id}/proposals/${proposal.id}`;
        proposalPath = root;
        assert.equal(proposal.actions[0].before.values[fieldId].value, ' eve ');
        assert.equal(proposal.actions[0].after.values[fieldId].value, 'Eve');
        const execution = { actionId: proposal.actions[0].id };
        assert.equal((await http(owner, 'POST', `${root}/execute`, execution)).actions[0].status, 'unattempted');
        assert.equal(
          (await records.getRecord(w.id, owner.id, tableId, revision, recordId)).values[fieldId].value,
          ' eve ',
        );
        for (const person of [admin, stranger]) {
          await notFound(person, root);
          await notFound(person, `${base}/${task.id}/history`);
          await http(person, 'POST', `${root}/decision`, { digest: proposal.digest, decision: 'approve' }, 404);
        }
        await http(
          owner,
          'POST',
          `${root}/decision`,
          { digest: proposal.digest, decision: 'approve', calls: [call] },
          400,
        );
        await http(owner, 'POST', `${root}/decision`, { digest: 'f'.repeat(64), decision: 'approve' }, 409);
        const decision = await http(owner, 'POST', `${root}/decision`, {
          digest: proposal.digest,
          decision: 'approve',
        });
        assert.deepEqual(
          await http(owner, 'POST', `${root}/decision`, { digest: proposal.digest, decision: 'approve' }),
          decision,
        );
        const result = await http(owner, 'POST', `${root}/execute`, execution);
        assert.equal(result.actions[0].status, 'completed');
        assert.deepEqual(await http(owner, 'POST', `${root}/execute`, execution), result);
        assert.equal(
          (await records.getRecord(w.id, owner.id, tableId, revision, recordId)).values[fieldId].value,
          'Eve',
        );
        assert.equal(
          (
            await db.platform.query(
              `SELECT count(*)::integer AS count FROM ${table('tf_agent_task_action_receipts')} WHERE call_id=$1`,
              [proposal.actions[0].id],
            )
          ).rows[0].count,
          1,
        );
        const retained = await http(owner, 'GET', root);
        const history = await http(owner, 'GET', `${base}/${task.id}/history`);
        const sourceTask = await http(owner, 'POST', base, {
          ...input,
          requestId: randomUUID(),
          sources: [{ kind: 'table', tableId }],
        });
        const linked = await http(owner, 'POST', base, {
          ...input,
          requestId: randomUUID(),
          sources: [{ kind: 'task', taskId: sourceTask.id, throughSequence: 0 }],
        });
        await proposalTest.test(
          'table read revocation hides proposal content and referenced task history',
          async () => {
            assert.equal((await http(owner, 'GET', `${base}/${linked.id}/history`)).messages.length, 1);
            await db.platform.query(
              `DELETE FROM ${table('tf_grants')} WHERE team_id=$1 AND asset_id=$2 AND permission='table.row.read'`,
              [agent.teamId, tableId],
            );
            try {
              await notFound(owner, root);
              await notFound(owner, `${base}/${sourceTask.id}/history`);
              await notFound(owner, `${base}/${linked.id}/history`);
              assert.equal((await http(owner, 'GET', `${root}/status`)).actions[0].status, 'completed');
            } finally {
              await db.platform.query(
                `INSERT INTO ${table('tf_grants')} (team_id,asset_id,permission) VALUES ($1,$2,'table.row.read')`,
                [agent.teamId, tableId],
              );
            }
            assert.deepEqual(await http(owner, 'GET', root), retained);
            assert.deepEqual(await http(owner, 'GET', `${base}/${task.id}/history`), history);
          },
        );
        await proposalTest.test(
          'invoke-only revocation retains proposal content without allowing new work',
          async () => {
            await db.platform.query(
              `DELETE FROM ${table('tf_agent_grants')} WHERE agent_id=$1 AND permission='invoke'`,
              [agent.agentId],
            );
            try {
              assert.deepEqual(await http(owner, 'GET', root), retained);
              assert.deepEqual(await http(owner, 'GET', `${base}/${task.id}/history`), history);
              assert.equal((await http(owner, 'GET', `${root}/status`)).actions[0].status, 'completed');
              assert.equal((await http(owner, 'GET', `${base}/${task.id}`)).id, task.id);
              await http(owner, 'POST', base, { ...input, requestId: randomUUID() }, 404);
            } finally {
              await db.platform.query(
                `INSERT INTO ${table('tf_agent_grants')} (agent_id,team_id,permission) VALUES ($1,$2,'invoke')`,
                [agent.agentId, agent.teamId],
              );
            }
          },
        );
      },
    );
    const filePath = `${base}/${attached.id}/attachments/${attachmentId}/content`;
    async function download() {
      const response = await fetch(`${attachmentAddress}${filePath}`, { headers: { cookie: owner.cookie } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(await response.text(), 'Private attached report.');
    }
    await download();
    for (const person of [admin, stranger]) {
      await notFound(person, filePath, attachmentAddress);
      await notFound(person, `${base}/${attached.id}/history`);
    }
    await notFound(owner, `${base}/${first.id}/attachments/${attachmentId}/content`, attachmentAddress);
    await t.test('losing the attached conversation hides attachment bytes and task history', async () => {
      const history = await http(owner, 'GET', `${base}/${attached.id}/history`);
      await db.platform.query(
        `UPDATE ${table('tf_conversations')} SET owner_user_id=$2,owner_membership_id=$3 WHERE id=$1`,
        [conversationId, stranger.id, strangerMembershipId],
      );
      try {
        await notFound(owner, filePath, attachmentAddress);
        await notFound(owner, `${base}/${attached.id}/history`);
        await notFound(stranger, filePath, attachmentAddress);
      } finally {
        await db.platform.query(
          `UPDATE ${table('tf_conversations')} SET owner_user_id=$2,owner_membership_id=$3 WHERE id=$1`,
          [conversationId, owner.id, membershipId],
        );
      }
      await download();
      assert.deepEqual(await http(owner, 'GET', `${base}/${attached.id}/history`), history);
    });
    await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [attached.id]);
    const reopen = { requestId: randomUUID(), expectedGeneration: 0, text: 'Use the same attachment next time.' };
    assert.deepEqual(await http(owner, 'POST', `${base}/${attached.id}/reopen`, reopen), {
      id: attached.id,
      generation: 1,
      status: 'pending',
    });
    assert.deepEqual(await http(owner, 'POST', `${base}/${attached.id}/reopen`, reopen), {
      id: attached.id,
      generation: 1,
      status: 'pending',
    });
    await download();
    const page = await http(owner, 'GET', `${base}/${attached.id}/history?limit=1`);
    assert.deepEqual(page.messages[0].sources, [source]);
    assert.equal(page.nextCursor, 0);
    assert.equal(
      (await http(owner, 'GET', `${base}/${attached.id}/history?after=0&limit=1`)).messages[0].text,
      reopen.text,
    );
    await t.test('invoke-only revocation retains attachments and history but denies a fresh reopen', async () => {
      const history = await http(owner, 'GET', `${base}/${attached.id}/history`);
      await db.platform.query(`DELETE FROM ${table('tf_agent_grants')} WHERE agent_id=$1 AND permission='invoke'`, [
        agent.agentId,
      ]);
      try {
        await download();
        assert.deepEqual(await http(owner, 'GET', `${base}/${attached.id}/history`), history);
        assert.equal((await http(owner, 'GET', `${base}/${attached.id}`)).generation, 1);
        assert.deepEqual(await http(owner, 'POST', `${base}/${attached.id}/reopen`, reopen), {
          id: attached.id,
          generation: 1,
          status: 'pending',
        });
        await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [attached.id]);
        await http(
          owner,
          'POST',
          `${base}/${attached.id}/reopen`,
          { requestId: randomUUID(), expectedGeneration: 1, text: 'Cannot start another generation.' },
          404,
        );
      } finally {
        await db.platform.query(
          `INSERT INTO ${table('tf_agent_grants')} (agent_id,team_id,permission) VALUES ($1,$2,'invoke')`,
          [agent.agentId, agent.teamId],
        );
        await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='pending' WHERE id=$1`, [attached.id]);
      }
      await download();
    });
    await t.test('membership removal and rejoining cannot expose the previous owner incarnation', async () => {
      assert.ok(proposalPath);
      const paths = [
        [`${base}/${attached.id}`, address],
        [`${base}/${attached.id}/history`, address],
        [filePath, attachmentAddress],
        [proposalPath, address],
      ];
      const replacementMembershipId = randomUUID();
      await db.platform.query(`UPDATE ${table('tf_memberships')} SET removed_at=now() WHERE id=$1`, [membershipId]);
      try {
        for (const [path, host] of paths) await notFound(owner, path, host, 'not-found');
        await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'admin')`, [
          replacementMembershipId,
          owner.id,
        ]);
        for (const [path, host] of paths) await notFound(owner, path, host);
      } finally {
        await db.platform.query(`UPDATE ${table('tf_memberships')} SET removed_at=now() WHERE id=$1`, [
          replacementMembershipId,
        ]);
        await db.platform.query(`UPDATE ${table('tf_memberships')} SET removed_at=NULL WHERE id=$1`, [membershipId]);
      }
    });
  },
);
