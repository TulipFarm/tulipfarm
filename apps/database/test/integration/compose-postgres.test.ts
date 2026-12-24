import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function withComposePostgres(
  name: string,
  run: (compose: (...args: string[]) => Promise<{ stdout: string }>) => Promise<void>,
) {
  const file = fileURLToPath(new URL(`../../../../${name}`, import.meta.url));
  const project = `compose-postgres-${randomUUID().slice(0, 8)}`;
  const directory = await mkdtemp(join(tmpdir(), 'compose-postgres-'));
  const override = join(directory, 'override.yaml');
  await writeFile(override, 'services:\n  postgres:\n    ports: !reset []\n');
  const placeholderEnv = [...(await readFile(file, 'utf8')).matchAll(/\$\{([A-Z0-9_]+):?\?/g)].map(match => [
    match[1]!,
    'disposable',
  ]);
  const compose = (...args: string[]) =>
    exec('docker', ['compose', '-p', project, '-f', file, '-f', override, ...args], {
      env: { ...process.env, ...Object.fromEntries(placeholderEnv) },
    });
  try {
    await compose('up', '--detach', '--wait', '--no-deps', 'postgres');
    for (let attempt = 0; ; attempt++)
      try {
        await compose('exec', '-T', 'postgres', 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
        break;
      } catch (error) {
        if (attempt === 60) throw error;
        await setTimeout(500);
      }
    await run(compose);
  } finally {
    await compose('down', '--volumes');
    await rm(directory, { recursive: true, force: true });
  }
}

for (const name of ['compose.yaml', 'self-host/compose.yaml']) {
  test(`${name}: Postgres keeps connections open when a timed-out health check is killed`, { timeout: 120_000 }, () =>
    withComposePostgres(name, async compose => {
      const query = compose('exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-Atc', "SELECT pg_sleep(6),'alive'");
      await setTimeout(1500);
      await compose('exec', '-T', 'postgres', 'sh', '-c', 'sh -c "sleep 1; kill -9 \\$\\$" & exit 0');
      assert.match((await query).stdout, /alive/);
      assert.doesNotMatch((await compose('logs', 'postgres')).stdout, /untracked child process/);
    }),
  );

  test(`${name}: Postgres has room for the locks of three workspaces created at once`, { timeout: 120_000 }, () =>
    withComposePostgres(name, async compose => {
      const locks = 3 * 6_100;
      const taken = await compose(
        'exec',
        '-T',
        'postgres',
        'psql',
        '-U',
        'postgres',
        '-Atc',
        `SELECT count(*) FROM (SELECT pg_advisory_lock(id) FROM generate_series(1, ${locks}) id) held`,
      );
      assert.equal(taken.stdout.trim(), String(locks));
    }),
  );
}
