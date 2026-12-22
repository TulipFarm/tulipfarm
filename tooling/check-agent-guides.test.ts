import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { agentGuideProblems } from './check-agent-guides.ts';

const guide = `# Guide

\`\`\`
apps/
  web/        App
packages/
  tables/     Tables
crates/
  farm-db/    Database
\`\`\`

\`\`\`sh
pnpm install
pnpm lint
pnpm --filter @farm/web test
\`\`\`

[Tables](packages/tables/AGENTS.md)
`;

const base = {
  'AGENTS.md': guide,
  'package.json': JSON.stringify({ scripts: { lint: 'x' } }),
  'apps/web/package.json': JSON.stringify({ name: '@farm/web', scripts: { test: 'x' } }),
  'packages/tables/package.json': JSON.stringify({ name: '@farm/tables' }),
  'packages/tables/src/rows.ts': '',
  'packages/tables/AGENTS.md': 'See `src/rows.ts`, `rows.ts` and `packages/tables/src/rows.ts`.',
  'crates/farm-db/Cargo.toml': '',
};

async function problems(t: TestContext, changes: Record<string, string | undefined>) {
  const root = mkdtempSync(join(tmpdir(), 'agent-guides-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = Object.entries({ ...base, ...changes }).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  for (const [name, text] of files) {
    mkdirSync(join(root, dirname(name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return agentGuideProblems(
    root,
    files.map(([name]) => name),
  );
}

test('accepts guides that match the repository', async t => {
  assert.deepEqual(await problems(t, {}), []);
});

test('reports workspaces that are missing from the layout or gone', async t => {
  assert.deepEqual(await problems(t, { 'apps/api/package.json': '{}', 'crates/farm-db/Cargo.toml': undefined }), [
    'AGENTS.md: apps/api is not in the repository layout',
    'AGENTS.md: the repository layout lists crates/farm-db, which does not exist',
  ]);
});

test('reports missing files, broken links and unrouted guides', async t => {
  assert.deepEqual(
    await problems(t, {
      'packages/tables/AGENTS.md': 'See `src/gone.ts`, `packages/old/index.ts` and [notes](notes.md).',
      'apps/web/AGENTS.md': 'Web',
    }),
    [
      'AGENTS.md: apps/web/AGENTS.md is not linked from the routing table',
      'packages/tables/AGENTS.md:1: notes.md does not exist',
      'packages/tables/AGENTS.md:1: src/gone.ts does not exist',
      'packages/tables/AGENTS.md:1: packages/old/index.ts does not exist',
    ],
  );
});

test('reports pnpm scripts that no longer exist', async t => {
  assert.deepEqual(
    await problems(t, {
      'packages/tables/AGENTS.md':
        'Run `pnpm check`, `pnpm exec turbo run build`, `pnpm --filter @farm/web e2e` and `pnpm --filter @farm/old test`.',
    }),
    [
      'packages/tables/AGENTS.md:1: `pnpm check` is not a script in package.json',
      'packages/tables/AGENTS.md:1: `pnpm --filter @farm/web e2e` is not a script in apps/web/package.json',
      'packages/tables/AGENTS.md:1: `pnpm --filter @farm/old test` names a package that does not exist',
    ],
  );
});

test('ignores rule names, package names, placeholders and globs', async t => {
  assert.deepEqual(
    await problems(t, {
      'packages/tables/AGENTS.md':
        'Rules `farm/no-comments` and `shadcn/no-restyle`, `@farm/tables/send`, `src/NNNN_name.sql`, `src/<name>.ts`, `src/*.ts`, `pnpm --filter @farm/<pkg> test`.',
    }),
    [],
  );
});
