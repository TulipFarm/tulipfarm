import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '../../workspaces/dist/table-migrations.js';
import { createGoogleKnowledge } from '../dist/index.js';
import { pdf } from './fixtures/parser-documents.ts';

test('a Google scan waiting for recognition is parsed again from its stored original without a new read', async () => {
  const db = await fixture();
  let runtime;
  try {
    await loadPlatformBaseline(db.platform);
    const ws = await db.create(await workspaceTableMigrations());
    const table = name => qualified(ws.names.schema, name.startsWith('tf_') ? name : `tf_knowledge_${name}`);
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 30,
      resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(ws) }),
    });
    const binding = {
      integrationId: randomUUID(),
      accountId: 'manager-account',
      generation: 1,
      requiredScopes: ['https://www.googleapis.com/auth/drive.readonly'],
    };
    await db.platform.query(
      `INSERT INTO ${table('tf_google_integrations')} (id,user_id,membership_id,generation,status,account_id,email,scopes,credential) VALUES ($1,$2,$3,$4,'connected',$5,'fixture@example.test',$6,'{}')`,
      [
        binding.integrationId,
        ws.userId,
        ws.membershipId,
        binding.generation,
        binding.accountId,
        binding.requiredScopes,
      ],
    );
    const scan = await pdf(['scan']);
    const observation = () => ({
      nativeId: 'scan',
      title: 'Planting calendar',
      canonicalURL: 'https://drive.google.com/file/d/scan',
      sourceRevision: '1',
      accessedAt: new Date().toISOString(),
      kind: 'file',
      mediaType: 'application/pdf',
      parentIds: ['root'],
      coverage: 'supported',
    });
    let reads = 0;
    const provider = {
      discover: async () => ({ binding, items: [], nextCursor: null }),
      inspectSelection: async (_w, _u, s) => ({ binding, selection: s, title: 'Selected folder' }),
      list: async () => ({ observations: [observation()], nextCursor: null }),
      check: async () => observation(),
      read: async () => {
        reads++;
        const o = observation();
        return {
          ...o,
          bytes: scan,
          filename: 'scan.pdf',
          normalizedContent: null,
          metadataBefore: o,
          metadataAfter: o,
        };
      },
    };
    let available = false;
    const calls = [];
    const recognizer = {
      modelId: 'vision-test',
      promptVersion: 'media-v1',
      async recognize(request) {
        calls.push(request.kind);
        return { kind: 'recognized', text: 'Plant tulips in October.', description: 'A planting calendar' };
      },
    };
    const google = createGoogleKnowledge({
      runtime,
      provider,
      recognition: async () => (available ? { recognizer } : undefined),
      recognitionAvailable: async () => available,
    });
    await google.configure(ws.id, ws.userId, {
      commandId: randomUUID(),
      selection: { kind: 'drive-folder', folderId: 'root' },
      memberIds: [],
    });
    const processPage = async () => {
      await db.platform.query(`UPDATE ${table('google_sources')} SET next_attempt_at=clock_timestamp()`);
      const work = (await google.due(ws.id))[0];
      assert.ok(work);
      return (await google.process(work)).disposition;
    };
    const state = async () =>
      (
        await db.platform.query(
          `SELECT w.parsing,d.lexical_publication_id AS publication FROM ${table('documents')} d
            JOIN ${table('work')} w ON w.revision_id=d.observed_revision_id`,
        )
      ).rows[0];

    assert.equal(await processPage(), 'retry');
    assert.equal(await processPage(), 'ready');
    assert.equal((await state()).parsing, 'ocr-unavailable');
    assert.equal(reads, 1);

    available = true;
    await processPage();
    assert.deepEqual(calls, ['page']);
    assert.equal(reads, 1, 'the stored original is parsed again without reading Google');
    const current = await state();
    assert.equal(current.parsing, 'ready');
    const published = await db.platform.query(
      `SELECT p.markdown,f.profile FROM ${table('publications')} p
        JOIN ${table('parse_profiles')} f ON f.publication_id=p.id WHERE p.id=$1`,
      [current.publication],
    );
    assert.match(published.rows[0].markdown, /Plant tulips in October/);
    assert.equal(published.rows[0].profile.ocrModel, 'vision-test');

    await processPage();
    assert.deepEqual(calls, ['page'], 'a recognized revision is not parsed again');
  } finally {
    await runtime?.close();
    await db.close();
  }
});

test('a stop during a Google scan leaves the source queued and starts no further file', async () => {
  const db = await fixture();
  let runtime;
  try {
    await loadPlatformBaseline(db.platform);
    const ws = await db.create(await workspaceTableMigrations());
    const table = name => qualified(ws.names.schema, name.startsWith('tf_') ? name : `tf_knowledge_${name}`);
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 30,
      resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(ws) }),
    });
    const binding = {
      integrationId: randomUUID(),
      accountId: 'manager-account',
      generation: 1,
      requiredScopes: ['https://www.googleapis.com/auth/drive.readonly'],
    };
    await db.platform.query(
      `INSERT INTO ${table('tf_google_integrations')} (id,user_id,membership_id,generation,status,account_id,email,scopes,credential) VALUES ($1,$2,$3,$4,'connected',$5,'fixture@example.test',$6,'{}')`,
      [binding.integrationId, ws.userId, ws.membershipId, 1, binding.accountId, binding.requiredScopes],
    );
    const originals = new Map([
      ['calendar', await pdf(['scan'])],
      ['notes', await pdf(['text'])],
    ]);
    const observation = nativeId => ({
      nativeId,
      title: nativeId,
      canonicalURL: `https://drive.google.com/file/d/${nativeId}`,
      sourceRevision: '1',
      accessedAt: new Date().toISOString(),
      kind: 'file',
      mediaType: 'application/pdf',
      parentIds: ['root'],
      coverage: 'supported',
    });
    const reads = [];
    const controller = new AbortController();
    let stopping = true;
    const google = createGoogleKnowledge({
      runtime,
      provider: {
        discover: async () => ({ binding, items: [], nextCursor: null }),
        inspectSelection: async (_w, _u, s) => ({ binding, selection: s, title: 'Selected folder' }),
        list: async () => ({ observations: [...originals.keys()].map(observation), nextCursor: null }),
        check: async (_w, _u, _b, _s, nativeId) => observation(nativeId),
        read: async (_w, _u, _b, _s, value) => {
          const nativeId = typeof value === 'string' ? value : value.nativeId;
          reads.push(nativeId);
          const o = observation(nativeId);
          return {
            ...o,
            bytes: originals.get(nativeId),
            filename: `${nativeId}.pdf`,
            normalizedContent: null,
            metadataBefore: o,
            metadataAfter: o,
          };
        },
      },
      recognition: async scope => ({
        ...(scope.signal ? { signal: scope.signal } : {}),
        recognizer: {
          modelId: 'vision-test',
          promptVersion: 'media-v1',
          async recognize(request) {
            if (stopping) {
              controller.abort(new Error('worker stopping'));
              request.signal.throwIfAborted();
            }
            return { kind: 'recognized', text: 'Plant tulips in October.', description: '' };
          },
        },
      }),
      recognitionAvailable: async () => true,
    });
    await google.configure(ws.id, ws.userId, {
      commandId: randomUUID(),
      selection: { kind: 'drive-folder', folderId: 'root' },
      memberIds: [],
    });
    const source = async () =>
      (
        await db.platform.query(
          `SELECT generation::int AS generation,lease_token,sync_state,failure,cursor,next_attempt_at<=clock_timestamp() AS due FROM ${table('google_sources')}`,
        )
      ).rows[0];
    const states = async () =>
      (
        await db.platform.query(
          `SELECT w.parsing,w.failure FROM ${table('documents')} d JOIN ${table('work')} w ON w.revision_id=d.observed_revision_id`,
        )
      ).rows;
    const before = await source();
    const [work] = await google.due(ws.id);
    assert.equal((await google.process(work, { signal: controller.signal })).disposition, 'retry');
    assert.deepEqual(await source(), {
      ...before,
      generation: before.generation + 1,
      lease_token: null,
      sync_state: 'queued',
      due: true,
    });
    assert.deepEqual(reads, ['calendar'], 'no further file is read after the stop');
    assert.deepEqual(await states(), [{ parsing: 'queued', failure: null }]);

    stopping = false;
    for (let pass = 0; pass < 4; pass++) {
      await db.platform.query(`UPDATE ${table('google_sources')} SET next_attempt_at=clock_timestamp()`);
      const [next] = await google.due(ws.id);
      if ((await google.process(next)).disposition === 'ready') break;
    }
    assert.deepEqual(
      (await states()).map(state => state.parsing),
      ['ready', 'ready'],
    );
  } finally {
    await runtime?.close();
    await db.close();
  }
});
