import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import JSZip from 'jszip';
import { createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { createFiles } from '@tulipfarm/files';
import { createWorkflows } from '@tulipfarm/workflows';
import { fixture } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { createTableWithRows, tableDefinition, textField, text } from '../../../packages/tables/test/fixture.ts';
import { savedTaskAgent } from '../../../packages/agents/test/task-fixture.ts';
import { origin } from './audit-fixture.ts';
import { createWorkspaceExports, registerWorkspaceExports } from '../src/workspace-export.ts';

test(
  'portable snapshots require current grants, retained history and durable audit receipts',
  { timeout: 60000 },
  async t => {
    const db = await fixture();
    const app = Fastify();
    let runtime;
    t.after(async () => {
      await app.close();
      await runtime?.close();
      await db.close();
    });
    const w = await db.create();
    const table = name => qualified(w.names.schema, name);
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 30,
      connectionsPerPool: 3,
      resolveCredential: async () => ({ workspaceId: w.id, generation: 1, connectionString: db.login(w) }),
    });
    const objects = new Map();
    let bufferedReads = 0;
    const files = createFiles(runtime, {
      putIfAbsent: async (key, value) => {
        objects.set(key, value);
      },
      read: async key => {
        bufferedReads++;
        return objects.get(key);
      },
      async *stream(key) {
        const value = objects.get(key);
        for (let offset = 0; offset < value.length; offset += 16384) yield value.subarray(offset, offset + 16384);
      },
      remove: async key => objects.delete(key),
    });
    const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
    const fileId = randomUUID(),
      recordId = randomUUID(),
      workflowId = randomUUID();
    const bytes = Buffer.from('Synthetic packing slip\nBatch 27\n');
    await files.upload(
      w.id,
      w.userId,
      fileId,
      { name: 'packing-slip.txt', parentId: null, mediaType: 'text/plain' },
      bytes,
    );
    const title = textField('Batch'),
      attachment = {
        id: randomUUID(),
        kind: 'file',
        label: 'Packing slip',
        required: false,
        cardinality: 'many',
        access: 'independent',
      };
    const definition = tableDefinition({ owningTeamId: agent.teamId, label: 'Shipments', fields: [title, attachment] });
    await createTableWithRows({
      db,
      workspace: w,
      runtime,
      definition,
      records: [
        {
          id: recordId,
          values: { [title.id]: text('Batch 27'), [attachment.id]: { kind: 'file', fileIds: [fileId] } },
        },
      ],
      hooks: { readableFiles: async () => new Set([fileId]) },
    });
    await db.platform.query(
      `INSERT INTO ${table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
      [agent.teamId, definition.id],
    );
    const workflows = createWorkflows(runtime, { agentSteps: true });
    await workflows.save(w.id, w.userId, workflowId, {
      revision: randomUUID(),
      expectedRevision: null,
      definition: {
        version: 1,
        name: 'Review shipment',
        triggers: [],
        steps: [
          {
            id: 'review',
            kind: 'agent',
            agentId: agent.agentId,
            prompt: { kind: 'literal', value: `Review shipment ${recordId}` },
          },
        ],
      },
    });
    const user = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_memberships')}(id,user_id,role) VALUES(gen_random_uuid(),$1,'member')`,
      [user],
    );
    let viewer = user;
    const parts = new Map();
    let rejectPut = false;
    let rejectDelete = false;
    let rejectRead = false;
    const archives = {
      async putIfAbsent(key, value) {
        assert.ok(!parts.has(key));
        assert.ok(value.length <= 1024 * 1024);
        parts.set(key, Buffer.from(value));
        if (rejectPut) throw new Error('Lost PUT response');
      },
      async read(key) {
        if (rejectRead) throw new Error('Storage unavailable');
        return parts.get(key);
      },
      async remove(key) {
        if (rejectDelete) throw new Error('Storage unavailable');
        parts.delete(key);
      },
    };
    const service = createWorkspaceExports({ runtime, files, workflows, archives });
    registerWorkspaceExports(app, { service, auth: { api: { getSession: async () => ({ user: { id: viewer } }) } } });
    const call = (path = '', method = 'GET', payload = undefined, headers = { origin }) =>
      app.inject({ url: `/workspaces/${w.id}/exports${path}`, method, payload, headers });
    assert.equal((await call('', 'POST', {})).statusCode, 404);
    viewer = w.userId;
    assert.equal((await call('', 'POST', { includeAudit: 'true' })).statusCode, 400);
    for (const headers of [{}, { origin: 'https://other.example.test' }])
      assert.equal((await call('', 'POST', {}, headers)).statusCode, 403);
    assert.equal((await call()).json().latest, null);
    async function build(payload) {
      const started = await call('', 'POST', payload);
      assert.equal(started.statusCode, 202, started.body);
      assert.equal(started.json().status, 'queued');
      assert.equal((await call('', 'POST', payload)).statusCode, 409);
      await service.run(w.id);
      const result = await call();
      assert.equal(result.json().latest.status, 'ready', result.body);
      const path = `/${started.json().id}/download`;
      assert.equal((await call(path, 'HEAD')).statusCode, 200);
      const response = await call(path);
      assert.equal(response.statusCode, 200, response.statusCode === 200 ? '' : response.body);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.equal(Number(response.headers['content-length']), response.rawPayload.length);
      const zip = await JSZip.loadAsync(response.rawPayload, { checkCRC32: true });
      const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
      for (const entry of manifest.entries) {
        const data = await zip.file(entry.path).async('nodebuffer');
        assert.equal(createHash('sha256').update(data).digest('hex'), entry.sha256);
      }
      return { zip, path, id: started.json().id };
    }
    async function stored(id) {
      return (
        await db.platform.query(
          `SELECT status,stream_id IS NULL AND archive_digest IS NULL AND fingerprint IS NULL AS cleared,
          (SELECT count(*)::int FROM ${table('tf_audit_history')} WHERE target_id=$1 AND action='audit.workspace-export.invalidated') AS invalidations
          FROM ${table('tf_workspace_exports')} WHERE id=$1`,
          [id],
        )
      ).rows[0];
    }
    const ready = { status: 'ready', cleared: false, invalidations: 0 };
    const invalidated = { status: 'failed', cleared: true, invalidations: 1 };
    bufferedReads = 0;
    const ordinary = await build({});
    assert.equal(parts.size, 1);
    assert.equal(bufferedReads, 0);
    rejectRead = true;
    assert.equal((await call(ordinary.path)).statusCode, 503);
    rejectRead = false;
    assert.deepEqual(await stored(ordinary.id), ready);
    assert.equal(ordinary.zip.file('audit.jsonl'), null);
    assert.deepEqual(await ordinary.zip.file(`files/${fileId}`).async('nodebuffer'), bytes);
    const record = JSON.parse(await ordinary.zip.file(`tables/${definition.id}.jsonl`).async('string'));
    assert.equal(record.id, recordId);
    assert.deepEqual(record.values[attachment.id].fileIds, [fileId]);
    assert.ok(ordinary.zip.file(`agents/${agent.agentId}.json`));
    assert.ok(ordinary.zip.file(`workflows/${workflowId}.json`));
    viewer = user;
    assert.equal((await call(ordinary.path)).statusCode, 404);
    await db.platform.query(`UPDATE ${table('tf_memberships')} SET role='admin' WHERE user_id=$1`, [user]);
    assert.equal((await call(ordinary.path)).statusCode, 404);
    assert.equal((await call()).json().latest, null);
    assert.deepEqual(await stored(ordinary.id), ready);
    viewer = w.userId;
    const age = async (days: number) => {
      const id = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_audit_history')}(id,occurred_at,actor_id,action,target_id,outcome,correlation_id)
        VALUES($1,clock_timestamp()-interval '90 days'+make_interval(days=>$2),'system','synthetic.age',$1,'completed',$1)`,
        [id, days],
      );
      return id;
    };
    const expiring = await age(1);
    const retained = await age(2);
    const audited = await build({ includeAudit: true });
    const history = await audited.zip.file('audit.jsonl').async('string');
    assert.match(history, /audit.workspace-export.download/);
    assert.ok(history.includes(retained));
    assert.ok(!history.includes(expiring));
    await db.platform.query(`DELETE FROM ${table('tf_audit_history')} WHERE id=$1`, [expiring]);
    assert.equal((await call(audited.path)).statusCode, 200);
    await db.platform.query(`UPDATE ${table('tf_audit_policy')} SET expired_before=clock_timestamp()`);
    const attempts = await Promise.all([call(audited.path), call(audited.path)]);
    assert.deepEqual(
      attempts.map(attempt => attempt.statusCode),
      [404, 404],
    );
    assert.deepEqual(await stored(audited.id), invalidated);
    assert.equal((await call()).json().latest.status, 'failed');
    await db.platform.query(`DELETE FROM ${table('tf_grants')} WHERE asset_id=$1`, [definition.id]);
    viewer = user;
    assert.equal((await call(ordinary.path)).statusCode, 404);
    assert.deepEqual(await stored(ordinary.id), ready);
    viewer = w.userId;
    await db.platform.query(`ALTER TABLE ${table('tf_audit_events')} DISABLE TRIGGER tf_capture_access`);
    assert.equal((await call(ordinary.path)).statusCode, 503);
    assert.deepEqual(await stored(ordinary.id), ready);
    await db.platform.query(`ALTER TABLE ${table('tf_audit_events')} ENABLE TRIGGER tf_capture_access`);
    assert.equal((await call(ordinary.path)).statusCode, 404);
    assert.deepEqual(await stored(ordinary.id), invalidated);
    await db.platform.query(
      `INSERT INTO ${table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
      [agent.teamId, definition.id],
    );
    assert.equal((await call(ordinary.path)).statusCode, 404);
    await db.platform.query(`DELETE FROM ${table('tf_grants')} WHERE asset_id=$1`, [definition.id]);
    const restricted = await build({});
    assert.equal(restricted.zip.file(`tables/${definition.id}.jsonl`), null);
    await db.platform.query(`ALTER TABLE ${table('tf_audit_events')} DISABLE TRIGGER tf_capture_access`);
    assert.notEqual((await call(restricted.path)).statusCode, 200);
    assert.notEqual((await call('', 'POST', {})).statusCode, 202);
    await db.platform.query(`ALTER TABLE ${table('tf_audit_events')} ENABLE TRIGGER tf_capture_access`);
    assert.deepEqual(await stored(restricted.id), ready);
    assert.equal((await call(restricted.path)).statusCode, 200);
    await db.platform.query(`DELETE FROM ${table('tf_workflow_grants')} WHERE workflow_id=$1`, [workflowId]);
    assert.equal((await call(restricted.path)).statusCode, 404);
    await db.platform.query(`DELETE FROM ${table('tf_agent_grants')} WHERE agent_id=$1`, [agent.agentId]);
    await db.platform.query(`DELETE FROM ${table('tf_agent_person_grants')} WHERE agent_id=$1`, [agent.agentId]);
    const filesOnly = await build({});
    assert.equal(filesOnly.zip.file(`workflows/${workflowId}.json`), null);
    assert.equal(filesOnly.zip.file(`agents/${agent.agentId}.json`), null);
    await db.platform.query(`UPDATE ${table('tf_files')} SET name='changed.txt' WHERE id=$1`, [fileId]);
    assert.equal((await call(filesOnly.path)).statusCode, 404);
    assert.deepEqual(await stored(filesOnly.id), invalidated);
    const next = await build({});
    await db.platform.query(`UPDATE ${table('tf_workspace_exports')} SET expires_at=now()-interval '1 second'`);
    assert.equal((await call(next.path)).statusCode, 404);
    await service.run(w.id);
    assert.equal((await db.platform.query(`SELECT 1 FROM ${table('tf_workspace_exports')}`)).rowCount, 0);
    assert.equal(parts.size, 0);
    const noise = randomBytes(1024 * 1024 + 128);
    const noisyId = randomUUID();
    await files.upload(
      w.id,
      w.userId,
      noisyId,
      { name: 'noise.bin', parentId: null, mediaType: 'application/octet-stream' },
      noise,
    );
    bufferedReads = 0;
    const large = await build({});
    assert.equal(parts.size, 2);
    assert.deepEqual(await large.zip.file(`files/${noisyId}`).async('nodebuffer'), noise);
    assert.equal(bufferedReads, 0);
    parts.values().next().value[0] ^= 1;
    assert.equal((await call(large.path)).statusCode, 404);
    assert.deepEqual(await stored(large.id), invalidated);
    await service.run(w.id);
    assert.equal(parts.size, 0);
    const failed = (await call('', 'POST', {})).json();
    rejectPut = true;
    await assert.rejects(service.run(w.id));
    rejectPut = false;
    assert.equal((await stored(failed.id)).status, 'failed');
    assert.equal((await call(`/${failed.id}/download`)).statusCode, 404);
    await db.platform.query(`UPDATE ${table('tf_workspace_export_parts')} SET cleanup_after=now()-interval '1 minute'`);
    rejectDelete = true;
    await assert.rejects(service.run(w.id));
    assert.equal(parts.size, 1);
    rejectDelete = false;
    await db.platform.query(`UPDATE ${table('tf_workspace_export_parts')} SET cleanup_after=now()-interval '1 minute'`);
    const restarted = createWorkspaceExports({ runtime, files, workflows, archives });
    await restarted.run(w.id);
    assert.equal(parts.size, 0);
    assert.equal((await db.platform.query(`SELECT 1 FROM ${table('tf_workspace_export_parts')}`)).rowCount, 0);
  },
);
