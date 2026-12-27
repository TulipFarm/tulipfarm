import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '../../workspaces/dist/table-migrations.js';
import { createFiles } from '@tulipfarm/files';
import { createLocalKnowledge, KnowledgeAdminRequired } from '../dist/index.js';
import { keepBackedSearch } from './fake-keep.ts';
import { pdf } from './fixtures/parser-documents.ts';
import { png, scannedPages } from '../../memory-core/test/fixtures/parser-media.ts';
import { MediaRecognitionUnavailable } from '../../memory-core/dist/parser.js';

test('local knowledge reads images through the injected recognizer, caches them and honors the switch', async t => {
  const db = await fixture();
  let runtime;
  try {
    await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
    const one = await db.create(await workspaceTableMigrations());
    const table = name => qualified(one.names.schema, name.startsWith('tf_') ? name : `tf_knowledge_${name}`);
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      maxPools: 2,
      connectionsPerPool: 4,
      reservedConnections: 2,
      databaseConnectionBudget: 20,
      resolveCredential: async id => {
        const workspace = db.workspaces.find(item => item.id === id);
        assert.ok(workspace);
        return { workspaceId: id, generation: 1, connectionString: db.login(workspace) };
      },
    });
    const member = { userId: randomUUID(), membershipId: randomUUID() };
    const admin = { userId: randomUUID(), membershipId: randomUUID() };
    for (const [person, role] of [
      [member, 'member'],
      [admin, 'admin'],
    ])
      await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,$3)`, [
        person.membershipId,
        person.userId,
        role,
      ]);
    const objects = new Map();
    const files = createFiles(runtime, {
      putIfAbsent: async (key, bytes) => {
        if (!objects.has(key)) objects.set(key, Buffer.from(bytes));
      },
      read: async key => Buffer.from(objects.get(key)),
    });
    const scopes = [];
    const calls = [];
    let available = false;
    let answer = () => ({ kind: 'recognized', text: 'Plant tulips in October.', description: 'A planting calendar' });
    const recognizer = {
      modelId: 'vision-test',
      promptVersion: 'media-v1',
      async recognize(request) {
        calls.push(request.kind);
        return answer(request);
      },
    };
    const api = createLocalKnowledge({
      runtime,
      files,
      recognition: async scope => {
        scopes.push(scope);
        return available ? { recognizer } : {};
      },
      recognitionAvailable: async () => available,
    });
    const indexed = keepBackedSearch({ runtime });
    const upload = async (title, bytes, name = `${title}.pdf`, mediaType = 'application/pdf') => {
      const fileId = randomUUID();
      await files.upload(one.id, member.userId, fileId, { name, parentId: null, mediaType }, bytes);
      const command = {
        commandId: randomUUID(),
        documentId: randomUUID(),
        expectedRevisionId: null,
        title,
        input: { kind: 'file', fileId },
      };
      await api.save(one.id, member.userId, command);
      return command;
    };
    const process = async revisionId => {
      const work = (await api.due(one.id)).find(item => item.revisionId === revisionId);
      assert.ok(work, 'revision is due');
      await api.acknowledge(work);
      return (await api.process(work)).disposition;
    };
    const count = async name => (await db.platform.query(`SELECT count(*)::int AS n FROM ${table(name)}`)).rows[0].n;

    await t.test('the switch is on by default and only admins change it', async () => {
      assert.deepEqual(await api.settings(one.id, member.userId), { mediaRecognition: true, canManage: false });
      assert.deepEqual(await api.settings(one.id, admin.userId), { mediaRecognition: true, canManage: true });
      await assert.rejects(
        api.updateSettings(one.id, member.userId, { mediaRecognition: false }),
        KnowledgeAdminRequired,
      );
    });

    const scan = await upload('Planting calendar', await pdf(['scan']));
    await t.test('without a recognizer a scan waits for recognition', async () => {
      assert.equal(await process(scan.commandId), 'failed');
      const current = await api.get(one.id, member.userId, scan.documentId);
      assert.equal(current.parsing, 'ocr-unavailable');
      assert.equal(scopes.at(-1).revisionId, scan.commandId);
      assert.equal(scopes.at(-1).membershipId, member.membershipId);
      assert.ok(!(await api.due(one.id)).some(item => item.revisionId === scan.commandId));
    });

    await t.test('when recognition becomes available the scan is parsed again with a vision profile', async () => {
      available = true;
      assert.equal(await process(scan.commandId), 'ready');
      assert.deepEqual(calls, ['page']);
      const current = await api.get(one.id, member.userId, scan.documentId);
      assert.equal(current.parsing, 'ready');
      assert.equal(current.gaps, undefined);
      const profile = (
        await db.platform.query(`SELECT profile FROM ${table('parse_profiles')} WHERE publication_id=$1`, [
          current.publicationId,
        ])
      ).rows[0].profile;
      assert.equal(profile.ocr, 'vision');
      assert.equal(profile.ocrModel, 'vision-test');
      const hit = (await indexed.query(one.id, member.userId, 'tulips October')).hits.find(
        item => item.citation.documentId === scan.documentId,
      );
      assert.ok(hit);
      assert.deepEqual(hit.location, { kind: 'page', page: 1 });
      assert.equal(await count('recognitions'), 1);
    });

    await t.test('the workspace cache answers the same image without calling the model', async () => {
      const copy = await upload('Planting calendar copy', await pdf(['scan']));
      assert.equal(await process(copy.commandId), 'ready');
      assert.equal(calls.length, 1);
      assert.equal(await count('recognitions'), 1);
    });

    await t.test('model failures are retried and recognition off leaves gaps that come back when on', async () => {
      answer = () => {
        throw new Error('vision model unavailable');
      };
      const failing = await upload('Failing scan', await pdf(['text', 'scan', 'scan']));
      await db.platform.query(`DELETE FROM ${table('recognitions')}`);
      const disposition = await process(failing.commandId);
      assert.notEqual(disposition, 'ready');
      const retried = await api.get(one.id, member.userId, failing.documentId);
      assert.equal(retried.failure, 'provider');
      assert.equal(retried.parsing, 'queued');

      answer = () => ({ kind: 'recognized', text: 'Plant tulips in October.', description: 'A planting calendar' });
      assert.deepEqual(await api.updateSettings(one.id, admin.userId, { mediaRecognition: false }), {
        mediaRecognition: false,
        canManage: true,
      });
      await db.platform.query(`UPDATE ${table('jobs')} SET dispatch_after=clock_timestamp() WHERE revision_id=$1`, [
        failing.commandId,
      ]);
      const before = calls.length;
      assert.equal(await process(failing.commandId), 'ready');
      assert.equal(calls.length, before);
      const gapped = await api.get(one.id, member.userId, failing.documentId);
      assert.equal(gapped.gaps.count, 2);
      assert.ok(gapped.gaps.items.every(gap => gap.reason === 'recognition-unavailable'));
      assert.equal(await count('coverage_gaps'), 2);

      await api.updateSettings(one.id, admin.userId, { mediaRecognition: true });
      assert.equal(await process(failing.commandId), 'ready');
      const complete = await api.get(one.id, member.userId, failing.documentId);
      assert.equal(complete.gaps, undefined);
      assert.notEqual(complete.publicationId, gapped.publicationId);
      assert.ok(!(await api.due(one.id)).some(item => item.revisionId === failing.commandId));
    });

    await t.test('a Files image is searchable by text only the image holds', async () => {
      answer = () => ({ kind: 'recognized', text: 'Greenhouse vents open at 28 degrees.', description: '' });
      const photo = await upload('Greenhouse sign', await png(120, 80, '#4a6'), 'sign.png', 'image/png');
      assert.equal(await process(photo.commandId), 'ready');
      const hit = (await indexed.query(one.id, member.userId, 'greenhouse vents degrees')).hits.find(
        item => item.citation.documentId === photo.documentId,
      );
      assert.ok(hit, 'the recognised text is indexed for Files search');
      const profile = (
        await db.platform.query(`SELECT profile FROM ${table('parse_profiles')} WHERE publication_id=$1`, [
          (await api.get(one.id, member.userId, photo.documentId)).publicationId,
        ])
      ).rows[0].profile;
      assert.equal(profile.engine, 'image');
      assert.equal(profile.ocrModel, 'vision-test');
      const outsider = (await indexed.query(one.id, admin.userId, 'greenhouse vents degrees')).hits;
      assert.ok(
        !outsider.some(item => item.citation.documentId === photo.documentId),
        'recognised text never reaches someone who cannot open the file',
      );
    });

    await t.test('the sweep keeps every recognition and a new write prunes those past 180 days', async () => {
      const stored = (await db.platform.query(`SELECT recognition FROM ${table('recognitions')}`)).rows;
      assert.ok(stored.length >= 2);
      assert.ok(
        stored.every(row => !('source' in row.recognition)),
        'a cached recognition holds only what readers see',
      );
      const old = `${'f'.repeat(64)}:vision-test:media-v1`;
      const unheld = `${'e'.repeat(64)}:vision-test:media-v1`;
      await db.platform.query(
        `INSERT INTO ${table('recognitions')} (key,recognition,created_at) VALUES
          ($1,$2,clock_timestamp()-interval '181 days'),($3,$2,clock_timestamp()-interval '2 days')`,
        [old, { kind: 'empty' }, unheld],
      );
      const before = await count('recognitions');
      await api.due(one.id);
      assert.equal(await count('recognitions'), before, 'scheduling work deletes no recognition');

      answer = () => ({ kind: 'recognized', text: 'Seed trays go under the bench.', description: '' });
      const tray = await upload('Seed tray', await png(90, 60, '#a64'), 'tray.png', 'image/png');
      assert.equal(await process(tray.commandId), 'ready');
      const kept = (await db.platform.query(`SELECT key FROM ${table('recognitions')}`)).rows.map(row => row.key);
      assert.equal(kept.length, before);
      assert.ok(!kept.includes(old), 'a recognition past 180 days is pruned when a new one is written');
      assert.ok(kept.includes(unheld), 'a younger recognition is kept whether or not a file holds it');
    });

    await t.test('a scan refused for credits is retried, not marked ocr-unavailable', async () => {
      answer = () => {
        throw new MediaRecognitionUnavailable('Credits are exhausted');
      };
      await db.platform.query(`DELETE FROM ${table('recognitions')}`);
      const unpaid = await upload('Unpaid scan', await pdf(['scan', 'scan']));
      assert.equal(await process(unpaid.commandId), 'failed');
      const waiting = await api.get(one.id, member.userId, unpaid.documentId);
      assert.equal(waiting.parsing, 'failed');
      assert.equal(waiting.failure, 'credits');
      const requeued = (await api.due(one.id)).find(item => item.revisionId === unpaid.commandId);
      assert.ok(requeued, 'the sweep queues it again while a model reads images');

      answer = () => ({ kind: 'recognized', text: 'Water the bulbs weekly.', description: '' });
      await api.acknowledge(requeued);
      assert.equal((await api.process(requeued)).disposition, 'ready');
      assert.equal((await api.get(one.id, member.userId, unpaid.documentId)).parsing, 'ready');
    });

    await t.test('a stop during recognition queues the file again and keeps what was already read', async () => {
      await db.platform.query(`DELETE FROM ${table('recognitions')}`);
      const ledger = await upload('Orchard ledger', await scannedPages(['#36c', '#c63']));
      const stored = async () =>
        (
          await db.platform.query(
            `SELECT j.generation::int AS generation,j.lease_token,w.parsing,w.failure,w.attempts FROM ${table('jobs')} j
              JOIN ${table('work')} w ON w.revision_id=j.revision_id WHERE j.revision_id=$1`,
            [ledger.commandId],
          )
        ).rows[0];
      let readBeforeStop;
      const stop = async () => {
        const controller = new AbortController();
        const reason = new Error('worker stopping');
        let first = true;
        answer = async request => {
          if (first) {
            first = false;
            readBeforeStop = request.sha256;
            return { kind: 'recognized', text: 'Ledger of apple crates.', description: '' };
          }
          while ((await count('recognitions')) === 0) await new Promise(resolve => setTimeout(resolve, 20));
          controller.abort(reason);
          request.signal.throwIfAborted();
          assert.fail('the stop signal reaches the recognizer');
        };
        const work = (await api.due(one.id)).find(item => item.revisionId === ledger.commandId);
        assert.ok(work);
        await api.acknowledge(work);
        return (await api.process(work, { signal: controller.signal })).disposition;
      };

      const before = await stored();
      assert.equal(await stop(), 'retry');
      assert.deepEqual(await stored(), {
        generation: before.generation + 1,
        lease_token: null,
        parsing: 'queued',
        failure: null,
        attempts: before.attempts,
      });
      assert.equal(await count('recognitions'), 1);

      const resumed = [];
      answer = request => {
        resumed.push(request.sha256);
        return { kind: 'recognized', text: 'Shelf of pears.', description: '' };
      };
      assert.equal(await process(ledger.commandId), 'ready');
      assert.ok(resumed.length > 0);
      assert.ok(!resumed.includes(readBeforeStop), 'the image read before the stop is not read again');
    });

    await t.test('a stopped worker that lost its lease changes nothing', async () => {
      await db.platform.query(`DELETE FROM ${table('recognitions')}`);
      const lost = await upload('Lost lease', await pdf(['scan']));
      const row = async () =>
        (
          await db.platform.query(
            `SELECT j.generation::int AS generation,j.lease_token,w.parsing,w.attempts FROM ${table('jobs')} j
              JOIN ${table('work')} w ON w.revision_id=j.revision_id WHERE j.revision_id=$1`,
            [lost.commandId],
          )
        ).rows[0];
      const controller = new AbortController();
      let taken;
      answer = async request => {
        await db.platform.query(
          `UPDATE ${table('jobs')} SET generation=generation+1,lease_token=$2 WHERE revision_id=$1`,
          [lost.commandId, randomUUID()],
        );
        taken = await row();
        controller.abort(new Error('worker stopping'));
        request.signal.throwIfAborted();
      };
      const work = (await api.due(one.id)).find(item => item.revisionId === lost.commandId);
      assert.equal((await api.process(work, { signal: controller.signal })).disposition, 'stale');
      assert.deepEqual(await row(), taken);
    });
  } finally {
    await runtime?.close();
    await db.close();
  }
});
