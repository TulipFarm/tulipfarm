import assert from 'node:assert/strict';
import { glob, readFile } from 'node:fs/promises';
import { workspaceTableMigrations } from '../packages/workspaces/dist/table-migrations.js';
import { commonCompatibility } from '../packages/workspaces/dist/storage.js';

const stream = await workspaceTableMigrations();
assert.equal(commonCompatibility.maximum, stream.length);
const rustDbPath = 'crates/tulipfarm-db/src/lib.rs';
const rustDb = await readFile(new URL(`../${rustDbPath}`, import.meta.url), 'utf8');
const rustMax = Number(rustDb.match(/pub const COMMON_COMPATIBILITY_MAX:\s*i32\s*=\s*(\d+);/)?.[1]);
assert.equal(rustMax, stream.length, rustDbPath);
for await (const path of glob(['packages/*/src/**/*.ts', 'apps/api/src/**/*.ts', 'apps/worker/src/**/*.ts'], {
  cwd: new URL('../', import.meta.url),
})) {
  const source = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
  for (const match of source.matchAll(/minimum:\s*\d+,\s*maximum:\s*(\d+)\s*[,})]/g))
    assert.equal(Number(match[1]), stream.length, path);
}
console.log(`Common compatibility matches ${stream.length} immutable migration receipts.`);
