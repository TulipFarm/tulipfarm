import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(cliDir, '../..');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const tagIndex = args.indexOf('--tag');
const tag = tagIndex >= 0 ? args[tagIndex + 1] : undefined;

if (tagIndex >= 0 && (!tag || tag.startsWith('-'))) {
  console.error('Missing value for --tag');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(resolve(cliDir, 'package.json'), 'utf8')) as {
  name: string;
  version: string;
};

function run(command: string, commandArgs: string[], cwd: string): void {
  const result = spawnSync(command, commandArgs, { cwd, stdio: 'inherit' });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function capture(command: string, commandArgs: string[], cwd: string): { ok: boolean; stdout: string } {
  const result = spawnSync(command, commandArgs, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: result.status === 0, stdout: (result.stdout ?? '').trim() };
}

function ensureNpmAuth(): void {
  const whoami = capture('npm', ['whoami'], cliDir);
  if (whoami.ok && whoami.stdout) {
    console.log(`Authenticated with npm as ${whoami.stdout}`);
    return;
  }
  if (dryRun) {
    console.log('Not authenticated with npm (skipping npm login for --dry-run).');
    return;
  }
  console.log('Not authenticated with npm. Running npm login...');
  run('npm', ['login'], cliDir);
  const verified = capture('npm', ['whoami'], cliDir);
  if (!verified.ok || !verified.stdout) {
    console.error('npm login did not complete successfully.');
    process.exit(1);
  }
  console.log(`Authenticated with npm as ${verified.stdout}`);
}

const published = capture('npm', ['view', `${pkg.name}@${pkg.version}`, 'version'], cliDir);
if (published.ok && published.stdout === pkg.version) {
  const message = `${pkg.name}@${pkg.version} is already published on npm. Bump version in apps/cli/package.json first.`;
  if (!dryRun) {
    console.error(message);
    process.exit(1);
  }
  console.log(`Note: ${message}`);
}

ensureNpmAuth();

run('pnpm', ['--filter', pkg.name, 'typecheck'], repoRoot);
run('pnpm', ['--filter', pkg.name, 'build'], repoRoot);
run('pnpm', ['--filter', pkg.name, 'test'], repoRoot);

const publishArgs = ['publish', '--access', 'public'];
if (tag) publishArgs.push('--tag', tag);
if (dryRun) publishArgs.push('--dry-run');

run('npm', publishArgs, cliDir);

if (dryRun) {
  console.log(`\nDry run complete for ${pkg.name}@${pkg.version}.`);
} else {
  console.log(`\nPublished ${pkg.name}@${pkg.version}.`);
  console.log(`Try it: npx ${pkg.name}@${pkg.version} web`);
}
