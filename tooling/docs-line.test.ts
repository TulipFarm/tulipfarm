import assert from 'node:assert/strict';
import { test } from 'node:test';
import { docsLineProblem, docsLines, isProductFile } from './docs-line.ts';

const product = ['apps/web/src/pages/files.tsx'];

test('reads docs lines from descriptions and squashed commit messages', () => {
  const cases: [string, string[]][] = [
    ['Docs: files can be up to 10 MB', ['files can be up to 10 MB']],
    ['## Why\r\n\r\nx\r\n\r\nDocs: none, internal refactor\r\n', ['none, internal refactor']],
    ['- **Docs:** the button is now **Save**', ['the button is now **Save**']],
    ['docs: lower case works', ['lower case works']],
    [
      'Docs: a long line that GitHub\nwraps when it squashes\n\nNext paragraph',
      ['a long line that GitHub wraps when it squashes'],
    ],
    ['Docs: first change\nDocs: second change', ['first change', 'second change']],
    ['- Docs: first change\n- Closes an issue', ['first change']],
    ['Docs:\nadds a referral page', ['adds a referral page']],
  ];
  for (const [body, expected] of cases) assert.deepEqual(docsLines(body), expected, body);
});

test('ignores empty, hidden and quoted docs lines', () => {
  for (const body of [
    '',
    'Docs:',
    'Docs:\n\n## Testing\n\nRan it.',
    'Docs:\n## Testing',
    '<!-- Docs: what people will notice -->',
    '<!--\nDocs: what people will notice\n-->\nDocs:',
    '```\nDocs: example\n```',
    'The docs: line is described here',
    'Read https://tulipfarm.ai/docs: it helps',
  ])
    assert.deepEqual(docsLines(body), [], body);
});

test('requires a docs line, with a reason for none, when product code changes', () => {
  assert.equal(docsLineProblem(product, 'Docs: files can be up to 10 MB'), undefined);
  assert.equal(docsLineProblem(product, 'Docs: none, only renames a variable'), undefined);
  assert.equal(docsLineProblem(product, 'Docs: none of the limits apply to admins now'), undefined);
  assert.equal(docsLineProblem(['tooling/check.ts'], null), undefined);
  assert.match(docsLineProblem(product, null) ?? '', /apps\/web\/src\/pages\/files\.tsx/);
  for (const bare of ['Docs: none', 'Docs: None.', 'Docs: n/a', 'Docs: no', 'Docs: none -'])
    assert.match(docsLineProblem(product, bare) ?? '', /reason/, bare);
});

test('separates product files from tests, guides and tooling', () => {
  for (const file of [
    'apps/web/src/pages/files.tsx',
    'apps/cli/src/main.rs',
    'crates/tulipfarm-tables/src/lib.rs',
    'packages/agents/skills/google-docs/SKILL.md',
    'packages/config/catalog/models.json',
    'packages/workspace-storage/common/0176_workflow_recovery.sql',
    'self-host/compose.yaml',
  ])
    assert.equal(isProductFile(file), true, file);
  for (const file of [
    'AGENTS.md',
    'apps/web/README.md',
    'apps/web/package.json',
    'apps/web/test/files.browser.ts',
    'crates/tulipfarm-tables/tests/rows.rs',
    'crates/tulipfarm-tables/Cargo.toml',
    'packages/tables/src/imports.test.ts',
    'packages/evals/src/run.ts',
    'packages/typescript-config/base.json',
    'apps/dev-seed/src/index.ts',
    'pnpm-lock.yaml',
    'tooling/check.ts',
    '.github/workflows/ci.yml',
  ])
    assert.equal(isProductFile(file), false, file);
});
