import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkDocumentLinks, headingAnchors } from './check-doc-links.ts';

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
