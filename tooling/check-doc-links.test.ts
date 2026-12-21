import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkDocumentLinks, headingAnchors } from './check-doc-links.ts';

const script = fileURLToPath(new URL('check-doc-links.ts', import.meta.url));

function docs(t: TestContext, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'doc-links-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test('builds GitHub anchors from punctuation, inline code, links and duplicate headings', () => {
  const anchors = headingAnchors(
    [
      '# Step 1: Run `pnpm dev` (locally)!',
      '## What’s [new](https://example.com) in v0.1.4?',
      '### Setup ###',
      '## Setup',
      '## Setup',
      '## Setup-1',
      '## Use `--port <n>` and `[x](y)` with <kbd>Tab</kbd>',
    ].join('\n'),
  );
  assert.deepEqual(
    [...anchors],
    [
      'step-1-run-pnpm-dev-locally',
      'whats-new-in-v014',
      'setup',
      'setup-1',
      'setup-2',
      'setup-1-1',
      'use---port-n-and-xy-with-tab',
    ],
  );
});

test('ignores heading-like lines inside fenced examples', () => {
  const anchors = headingAnchors(
    ['## Install', '```sh', '# not a heading', '~~~', '```', '~~~~', '## Hidden', '~~~~'].join('\n'),
  );
  assert.deepEqual([...anchors], ['install']);
});

test('reports missing files and headings with line numbers, and accepts valid fragments', async t => {
  const dir = docs(t, {
    'guide.md': [
      '# Guide',
      '',
      '## Duplicate',
      '## Duplicate',
      '```sh',
      '# fenced comment',
      '```',
      '[same page](#guide) [second duplicate](#duplicate-1)',
      '[other file](other.md#usage-notes) [file only](other.md)',
      '[missing heading](#missing)',
      '[fenced](#fenced-comment)',
      '[third duplicate](#duplicate-2)',
      '[wrong file heading](other.md#guide)',
      '[missing file](absent.md#usage-notes)',
      '[external](https://example.com/#anything) [source](code.ts#L3)',
    ].join('\n'),
    'other.md': '## Usage notes\n',
    'code.ts': 'export {};\n',
  });
  const report = await checkDocumentLinks(dir, ['guide.md']);
  assert.deepEqual(report.failures, [
    'guide.md:10: #missing (no matching heading)',
    'guide.md:11: #fenced-comment (no matching heading)',
    'guide.md:12: #duplicate-2 (no matching heading)',
    'guide.md:13: other.md#guide (no matching heading)',
    'guide.md:14: absent.md',
  ]);
  assert.equal(report.checked, 10);
});

test('skips example links inside backtick and tilde fences but keeps source line numbers', async t => {
  const dir = docs(t, {
    'tutorial.md': [
      '# Tutorial',
      '```md',
      '[example](missing.md)',
      '```',
      '~~~markdown',
      '[another example](also-missing.md#nowhere)',
      '```',
      '[still inside the tilde fence](absent.md)',
      '~~~',
      '[real](broken.md) [valid](#tutorial)',
    ].join('\n'),
  });
  const report = await checkDocumentLinks(dir, ['tutorial.md']);
  assert.deepEqual(report.failures, ['tutorial.md:10: broken.md']);
  assert.equal(report.checked, 2);
});

test('reports malformed percent escapes alongside other failures instead of aborting', async t => {
  const dir = docs(t, {
    'guide.md': [
      '# Guide',
      '[malformed](guide%ZZ.md)',
      '[missing](absent.md)',
      '[encoded space](my%20notes.md#usage)',
      '[malformed fragment](#bad%ZZ) [other fragment](my%20notes.md#%E0%A4%A)',
    ].join('\n'),
    'my notes.md': '## Usage\n',
  });
  const report = await checkDocumentLinks(dir, ['guide.md']);
  assert.deepEqual(report.failures, [
    'guide.md:2: guide%ZZ.md (malformed percent escape)',
    'guide.md:3: absent.md',
    'guide.md:5: #bad%ZZ (malformed percent escape)',
    'guide.md:5: my%20notes.md#%E0%A4%A (malformed percent escape)',
  ]);

  const cli = spawnSync(process.execPath, [script, join(dir, 'guide.md')], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /guide%ZZ\.md \(malformed percent escape\)/);
  assert.doesNotMatch(cli.stderr, /URIError/);
});
