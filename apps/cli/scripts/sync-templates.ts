import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(root, '../..');
const templatesDir = resolve(root, 'templates');

const files = [
  ['self-host/compose.yaml', 'compose.yaml'],
  ['self-host/Caddyfile', 'Caddyfile'],
  ['self-host/searxng/settings.yml', 'searxng/settings.yml'],
] as const;

for (const [sourceRel, targetRel] of files) {
  const source = resolve(repoRoot, sourceRel);
  if (!existsSync(source)) continue;
  const target = resolve(templatesDir, targetRel);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

const cliEntry = resolve(root, 'dist/cli.js');
if (existsSync(cliEntry)) chmodSync(cliEntry, 0o755);
