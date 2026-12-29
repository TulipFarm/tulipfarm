import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { createFiles } from '@tulipfarm/files';
import { workspaceTableMigrations } from '../../workspaces/dist/table-migrations.js';
import { createGoogleKnowledge, createLocalKnowledge } from '../dist/index.js';
import { keepBackedSearch } from './fake-keep.ts';
import { compareSearchAccess } from './search-access.ts';

const documents = 12;

test('search checks a whole page of access at once', { timeout: 300_000 }, async t => {
  const db = await fixture();
  let runtime;
  try {
    await loadPlatformBaseline(db.platform);
    const ws = await db.create(await workspaceTableMigrations());
    const table = name => qualified(ws.names.schema, name);
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 30,
      resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(ws) }),
    });
    const reader = { userId: randomUUID(), membershipId: randomUUID() };
    await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      reader.membershipId,
      reader.userId,
    ]);
    const requiredScopes = ['https://www.googleapis.com/auth/drive.readonly'];
    const binding = { integrationId: randomUUID(), accountId: 'manager-account', generation: 1, requiredScopes };
    const readerBinding = { ...binding, integrationId: randomUUID(), accountId: 'reader-account' };
    for (const [who, own] of [
      [ws, binding],
      [reader, readerBinding],
    ] as const)
      await db.platform.query(
        `INSERT INTO ${table('tf_google_integrations')} (id,user_id,membership_id,generation,status,account_id,email,scopes,credential) VALUES ($1,$2,$3,1,'connected',$4,'fixture@example.test',$5,'{}')`,
        [own.integrationId, who.userId, who.membershipId, own.accountId, own.requiredScopes],
      );
    const observation = nativeId => ({
      nativeId,
      title: `Google ${nativeId}`,
      canonicalURL: `https://drive.google.com/file/d/${nativeId}`,
      sourceRevision: '1',
      accessedAt: new Date().toISOString(),
      kind: 'file',
      mediaType: 'text/plain',
      parentIds: ['root'],
      coverage: 'supported',
    });
    const names = Array.from({ length: documents }, (_, index) => `file-${index}`);
    const google = createGoogleKnowledge({
      runtime,
      provider: {
        discover: async () => ({ binding, items: [], nextCursor: null }),
        inspectSelection: async (_w, _u, selection) => ({ binding, selection, title: 'Selected folder' }),
        list: async () => ({ observations: names.map(observation), nextCursor: null }),
        check: async (_w, _u, _b, _s, id) => observation(id),
        read: async (_w, _u, _b, _s, id) => ({
          ...observation(id),
          bytes: Buffer.from(`orchid supplier terms ${id}`),
          filename: `${id}.txt`,
          normalizedContent: null,
          metadataBefore: observation(id),
          metadataAfter: observation(id),
        }),
      },
    });
    const source = await google.configure(ws.id, ws.userId, {
      commandId: randomUUID(),
      selection: { kind: 'drive-folder', folderId: 'root' },
      memberIds: [reader.membershipId],
    });
    const published = async () =>
      (
        await db.platform.query(
          `SELECT count(*)::int AS n FROM ${table('tf_knowledge_documents')} WHERE lexical_publication_id IS NOT NULL`,
        )
      ).rows[0].n;
    for (let pass = 0; (await published()) < documents; pass++) {
      assert.ok(pass < documents * 3, 'the folder is published');
      await db.platform.query(`UPDATE ${table('tf_knowledge_google_sources')} SET next_attempt_at=clock_timestamp()`);
      for (const work of await google.due(ws.id)) await google.process(work);
    }
    await google.refresh(ws.id, reader.userId, source.sourceId);
    const local = createLocalKnowledge({
      runtime,
      files: createFiles(runtime, { putIfAbsent: async () => {}, read: async () => assert.fail('unexpected read') }),
    });
    for (let index = 0; index < 6; index++)
      await local.save(ws.id, ws.userId, {
        commandId: randomUUID(),
        documentId: randomUUID(),
        expectedRevisionId: null,
        title: `Note ${index}`,
        input: { kind: 'note', text: `orchid note ${index}` },
      });
    for (const work of await local.due(ws.id)) await local.process(work);

    const queries: string[] = [];
    const counting = {
      ...runtime,
      transaction: (id, options, operation) =>
        runtime.transaction(id, options, tx => {
          const query = tx.client.query.bind(tx.client);
          const client = new Proxy(tx.client, {
            get: (target, key) =>
              key === 'query'
                ? (...args) => {
                    queries.push(typeof args[0] === 'string' ? args[0] : args[0].text);
                    return query(...args);
                  }
                : Reflect.get(target, key),
          });
          return operation({ ...tx, client });
        }),
    };
    const keep = keepBackedSearch({ runtime, google });
    await keep.deliver(ws.id);
    const { search } = keepBackedSearch({ runtime: counting, google });
    const find = (who, filters = {}) =>
      search.search(ws.id, who.userId, { kind: 'submitted', commandId: randomUUID(), query: 'orchid', filters });

    await t.test('one query per kind of source matches the check of each document', () =>
      compareSearchAccess(
        db,
        ws,
        [ws, reader].map(({ userId, membershipId }) => ({ userId, membershipId })),
        {
          family: 'google',
          revokeLogin: granted =>
            db.platform.query(
              `UPDATE ${table('tf_google_integrations')} SET status='disconnected',generation=generation+1,credential=NULL WHERE membership_id=ANY($1)`,
              [granted.map(actor => actor.membershipId)],
            ),
        },
      ),
    );

    await t.test('a full page takes as many queries as one result', async () => {
      const full = await find(ws);
      assert.equal(full.hits.length, documents + 6);
      assert.equal((await find(reader)).hits.length, documents, "another member's notes stay private");
      const pick = kind => full.hits.find(hit => hit.title.startsWith(kind)).citation.documentId;
      queries.length = 0;
      assert.equal((await find(ws, { documentIds: [pick('Google'), pick('Note')] })).hits.length, 2);
      const two = queries.length;
      queries.length = 0;
      assert.equal((await find(ws)).hits.length, documents + 6);
      assert.equal(queries.length, two);
    });
  } finally {
    await runtime?.close();
    await db.close();
  }
});
