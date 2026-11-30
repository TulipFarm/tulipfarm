import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const credentials = {
  CHAT_R2_ACCOUNT_ID: 'a'.repeat(32),
  CHAT_R2_BUCKET: 'synthetic-private-attachments',
  CHAT_R2_ACCESS_KEY_ID: 'synthetic-attachment-access',
  CHAT_R2_SECRET_ACCESS_KEY: 'synthetic-attachment-secret',
};

test('Turbo never forwards attachment credentials to web or build tasks', () => {
  const result = spawnSync('pnpm', ['exec', 'turbo', 'run', 'dev', 'build', '--dry=json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...credentials },
  });
  assert.equal(result.status, 0, result.stderr);
  const tasks = JSON.parse(result.stdout).tasks;
  assert.equal(
    tasks.some((task: { taskId: string }) => task.taskId === '@tulipfarm/web#build'),
    true,
  );
  for (const task of tasks) {
    for (const name of Object.keys(credentials)) {
      assert.equal(JSON.stringify(task.environmentVariables).includes(name), false, `${task.taskId} ${name}`);
    }
  }
});

test('actual strict-mode Turbo dev children do not receive attachment values', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'attachment-turbo-'));
  try {
    const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    await writeFile(
      join(directory, 'package.json'),
      JSON.stringify({ name: 'attachment-env-proof', private: true, packageManager: packageJson.packageManager }),
    );
    await writeFile(join(directory, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    await writeFile(join(directory, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\nimporters:\n  .: {}\n  apps/web: {}\n');
    await copyFile(join(root, 'turbo.json'), join(directory, 'turbo.json'));
    const app = join(directory, 'apps', 'web');
    await mkdir(app, { recursive: true });
    const scripts = { dev: 'node proof.mjs dev', build: 'node proof.mjs build' };
    await writeFile(join(app, 'package.json'), JSON.stringify({ name: '@tulipfarm/web', scripts }));
    await writeFile(
      join(app, 'proof.mjs'),
      `
import assert from 'node:assert/strict';
const expected = ${JSON.stringify(credentials)};
for (const key of Object.keys(expected)) assert.equal(process.env[key], undefined, key);
assert.equal(process.env.CHAT_R2_ENDPOINT, undefined);
console.log('attachment-env-verified-web-' + process.argv[2]);
`,
    );
    const install = spawnSync('pnpm', ['install', '--offline', '--ignore-scripts'], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(install.status, 0, install.stdout + install.stderr);
    const result = spawnSync(join(root, 'node_modules/.bin/turbo'), ['run', 'dev', 'build', '--env-mode=strict'], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, ...credentials, CHAT_R2_ENDPOINT: 'http://must-not-forward.invalid' },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    for (const name of ['web-dev', 'web-build']) {
      assert.ok(result.stdout.includes(`attachment-env-verified-${name}`), name);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
