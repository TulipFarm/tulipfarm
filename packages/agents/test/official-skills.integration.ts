import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import {
  getActiveOfficialSkillsBundle,
  loadVendoredOfficialSkillsBundle,
  readOfficialSkillEntry,
  resetActiveOfficialSkillsBundle,
  setActiveOfficialSkillsBundle,
} from '../src/official-skills.ts';
import {
  readStoredOfficialSkillsMeta,
  refreshOfficialSkillsFromStore,
  syncOfficialSkillsToStore,
} from '../src/official-skills-store.ts';

function sha256(text: string | Buffer) {
  return createHash('sha256').update(text).digest('hex');
}

function makeBundle(id: string, body: string) {
  const skillMd = `---\nname: ${id}\ndescription: Integration test skill ${id}.\n---\n\n${body}\n`;
  const skillMdSha = sha256(skillMd);
  const skillMdBytes = Buffer.byteLength(skillMd, 'utf8');
  const digest = sha256(JSON.stringify([{ path: 'SKILL.md', sha256: skillMdSha, bytes: skillMdBytes }]));
  const commitSha = 'a'.repeat(40);
  const raw = {
    schemaVersion: 1 as const,
    commitSha,
    skills: [
      {
        id,
        category: 'engineering',
        digest,
        metadata: { name: id, description: `Integration test skill ${id}.` },
        skillMd: { text: skillMd, sha256: skillMdSha, bytes: skillMdBytes },
        references: [],
      },
    ],
  };
  const bytes = Buffer.from(JSON.stringify(raw), 'utf8');
  const bundleSha256 = sha256(bytes);
  const manifest = {
    schemaVersion: 1 as const,
    publishedAt: '2026-12-21T00:00:00Z',
    commitSha,
    bundleUrl: `/bundles/${bundleSha256}.json`,
    bundleSha256,
    bundleBytes: bytes.byteLength,
    skillCount: 1,
    skills: [{ id, category: 'engineering', description: `Integration test skill ${id}.`, digest, fileCount: 1 }],
  };
  return { raw, bytes, bundleSha256, manifest };
}

test('official skills platform Postgres sync, restricted runtime role grants, 304 no-op, corrupt rollback, and offline fallback', async t => {
  const adminUrl = new URL(
    process.env.TEST_ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5432/postgres',
  );
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const dbName = `tf_os_${suffix}`;
  const runtimeRole = `tf_os_rt_${suffix}`;
  const adminPool = new Pool({ connectionString: adminUrl.toString() });
  let dbPool: Pool | undefined;
  let runtimePool: Pool | undefined;
  let server: ReturnType<typeof createServer> | undefined;

  t.after(async () => {
    resetActiveOfficialSkillsBundle();
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    await runtimePool?.end();
    await dbPool?.end();
    await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await adminPool.query(`DROP ROLE IF EXISTS "${runtimeRole}"`).catch(() => undefined);
    await adminPool.end();
  });

  await adminPool.query(`CREATE DATABASE "${dbName}"`);
  const dbUrl = new URL(adminUrl.toString());
  dbUrl.pathname = `/${dbName}`;
  dbPool = new Pool({ connectionString: dbUrl.toString() });

  const migrationSql = await readFile(
    new URL('../../../apps/database/migrations/0026_official_skills.sql', import.meta.url),
    'utf8',
  );
  await dbPool.query(`CREATE SCHEMA IF NOT EXISTS app`);
  await dbPool.query(
    `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'tulipfarm') THEN CREATE ROLE tulipfarm; END IF; END $$`,
  );
  await dbPool.query(migrationSql);
  await dbPool.query(`CREATE ROLE "${runtimeRole}" LOGIN PASSWORD 'test-password' IN ROLE tulipfarm`);
  await dbPool.query(`GRANT USAGE ON SCHEMA app TO tulipfarm`);

  const runtimeUrl = new URL(dbUrl.toString());
  runtimeUrl.username = runtimeRole;
  runtimeUrl.password = 'test-password';
  runtimePool = new Pool({ connectionString: runtimeUrl.toString() });

  const v1 = makeBundle('release-checklist', 'Verify migrations before deploy.');
  let mode: 'v1' | 'corrupt' = 'v1';
  let bundleRequests = 0;

  server = createServer((req, res) => {
    if (req.url === '/manifest.json') {
      if (mode === 'v1' && req.headers['if-none-match'] === '"v1"') {
        res.writeHead(304).end();
        return;
      }
      if (mode === 'corrupt') {
        res.writeHead(200, { 'content-type': 'application/json', etag: '"corrupt"' });
        res.end(JSON.stringify({ ...v1.manifest, bundleSha256: '0'.repeat(64) }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', etag: '"v1"' });
      res.end(JSON.stringify(v1.manifest));
      return;
    }
    if (req.url === v1.manifest.bundleUrl) {
      bundleRequests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(v1.bytes);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const manifestUrl = `http://127.0.0.1:${address.port}/manifest.json`;

  const synced = await syncOfficialSkillsToStore({
    pool: runtimePool,
    env: {
      TULIPFARM_OFFICIAL_SKILLS_SYNC_ENABLED: 'true',
      TULIPFARM_OFFICIAL_SKILLS_MANIFEST_URL: manifestUrl,
    },
    allowInsecureLocalhost: true,
  });
  assert.equal(synced.status, 'updated');
  assert.equal(synced.bundleSha256, v1.bundleSha256);
  assert.equal(bundleRequests, 1);

  const meta = await readStoredOfficialSkillsMeta(runtimePool);
  assert.equal(meta?.bundleSha256, v1.bundleSha256);
  assert.equal(meta?.etag, '"v1"');

  const notModified = await syncOfficialSkillsToStore({
    pool: runtimePool,
    env: {
      TULIPFARM_OFFICIAL_SKILLS_SYNC_ENABLED: 'true',
      TULIPFARM_OFFICIAL_SKILLS_MANIFEST_URL: manifestUrl,
    },
    allowInsecureLocalhost: true,
  });
  assert.equal(notModified.status, 'not-modified');
  assert.equal(bundleRequests, 1);

  mode = 'corrupt';
  await assert.rejects(() =>
    syncOfficialSkillsToStore({
      pool: runtimePool!,
      env: {
        TULIPFARM_OFFICIAL_SKILLS_SYNC_ENABLED: 'true',
        TULIPFARM_OFFICIAL_SKILLS_MANIFEST_URL: manifestUrl,
      },
      allowInsecureLocalhost: true,
    }),
  );
  assert.equal(getActiveOfficialSkillsBundle().bundleSha256, v1.bundleSha256);
  assert.equal((await readStoredOfficialSkillsMeta(runtimePool))?.bundleSha256, v1.bundleSha256);

  setActiveOfficialSkillsBundle(loadVendoredOfficialSkillsBundle());
  assert.equal(readOfficialSkillEntry('release-checklist', {}), undefined);
  const reloaded = await refreshOfficialSkillsFromStore({ pool: runtimePool, env: {} });
  assert.equal(reloaded.status, 'reloaded');
  assert.equal(readOfficialSkillEntry('release-checklist', {})?.id, 'release-checklist');
  assert.equal(
    readOfficialSkillEntry('release-checklist', { TULIPFARM_OFFICIAL_SKILLS_DISABLED: 'release-checklist' }),
    undefined,
  );

  const offline = await syncOfficialSkillsToStore({
    pool: runtimePool,
    env: { TULIPFARM_OFFICIAL_SKILLS_SYNC_ENABLED: 'false' },
  });
  assert.equal(offline.status, 'disabled');
  assert.equal(offline.bundleSha256, loadVendoredOfficialSkillsBundle().bundleSha256);
  assert.equal(readOfficialSkillEntry('release-checklist', {}), undefined);
  assert.ok(readOfficialSkillEntry('code-review', {}));
});
