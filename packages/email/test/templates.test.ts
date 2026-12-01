import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderEmail } from '../dist/emails.js';
import { renderTemplateArtifacts } from '../dist/generate.js';

const repoRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const templatesDir = path.join(repoRoot, 'crates', 'tulipfarm-email', 'templates');

test('generated Rust email templates match React Email sources', async () => {
  const artifacts = await renderTemplateArtifacts();
  assert.equal(artifacts.size, 10);
  for (const [filename, expected] of artifacts) {
    const actual = await readFile(path.join(templatesDir, filename), 'utf8').catch(() => undefined);
    assert.equal(actual, expected, `${filename} is out of date — run: pnpm --filter @tulipfarm/email generate`);
  }
});

test('normal renderEmail produces clean HTML without codegen markers', async () => {
  const rendered = await renderEmail({
    template: 'invitation',
    props: {
      url: 'https://app.tulipfarm.ai/invite/abc',
      email: 'alice@example.com',
      workspaceName: 'Acme',
    },
  });
  assert.equal(rendered.subject, "You're invited to TulipFarm");
  assert.ok(rendered.html.includes('Join Acme'));
  assert.ok(!rendered.html.includes('@@TF_'));
  assert.ok(!rendered.html.includes('[['));
  assert.ok(!rendered.text.includes('@@TF_'));
  assert.ok(!rendered.text.includes('[['));
});
