import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkNoNewJs, formatErrors, listRepositoryFiles } from './check-no-new-js.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

test('accepts TypeScript files and allowlisted legacy JavaScript files', () => {
  const result = checkNoNewJs(
    ['apps/web/public/sw.js', 'apps/api/test/foo.test.ts', 'packages/config/src/index.ts'],
    ['apps/web/public/sw.js'],
  );
  assert.deepEqual(formatErrors(result), []);
});

test('rejects new .js, .mjs, .cjs, and .jsx files not in the legacy allowlist', () => {
  const result = checkNoNewJs(
    ['apps/web/public/sw.js', 'packages/config/scripts/new.mjs', 'tooling/helper.js', 'apps/web/src/x.jsx', 'a.cjs'],
    ['apps/web/public/sw.js'],
  );
  assert.deepEqual(result.unexpectedFiles, [
    'a.cjs',
    'apps/web/src/x.jsx',
    'packages/config/scripts/new.mjs',
    'tooling/helper.js',
  ]);
  assert.match(formatErrors(result).join('\n'), /Use TypeScript \(\.ts\/\.tsx\) instead/);
});

test('unconditionally rejects unit test .js/.mjs files even if listed in the allowlist', () => {
  const result = checkNoNewJs(
    ['packages/config/test/foo.test.mjs', 'packages/tables/test/integration/bar.test.mjs'],
    ['packages/config/test/foo.test.mjs', 'packages/tables/test/integration/bar.test.mjs'],
  );
  assert.deepEqual(result.forbiddenUnitTests, ['packages/config/test/foo.test.mjs']);
  assert.deepEqual(result.unexpectedFiles, []);
});

test('rejects stale allowlist entries when legacy files are migrated or removed', () => {
  const result = checkNoNewJs(['apps/web/public/sw.js'], ['apps/web/public/sw.js', 'tooling/old.mjs']);
  assert.deepEqual(result.staleAllowlistEntries, ['tooling/old.mjs']);
  assert.match(formatErrors(result).join('\n'), /legacy-js-allowlist\.json/);
});

test('rejects unsorted or duplicate allowlist entries', () => {
  const unsorted = checkNoNewJs(['a.mjs', 'b.mjs'], ['b.mjs', 'a.mjs']);
  assert.equal(unsorted.allowlistOrderError, true);
  const duplicated = checkNoNewJs(['a.mjs'], ['a.mjs', 'a.mjs']);
  assert.equal(duplicated.allowlistOrderError, true);
});

test('unconditionally rejects browser and chromium test .js/.mjs files even if listed in the allowlist', () => {
  const result = checkNoNewJs(
    ['apps/web/test/foo.browser.mjs', 'apps/browser-host/test/host.chromium.mjs'],
    ['apps/web/test/foo.browser.mjs', 'apps/browser-host/test/host.chromium.mjs'],
  );
  assert.deepEqual(result.forbiddenBrowserTests, [
    'apps/browser-host/test/host.chromium.mjs',
    'apps/web/test/foo.browser.mjs',
  ]);
  assert.deepEqual(result.unexpectedFiles, []);
});

test('repository passes the no-new-js gate with zero unit-test or browser-test .js/.mjs files', () => {
  const allowlist = JSON.parse(readFileSync(join(root, 'tooling/legacy-js-allowlist.json'), 'utf8')) as string[];
  const result = checkNoNewJs(listRepositoryFiles(root), allowlist);
  assert.deepEqual(formatErrors(result), []);
});
