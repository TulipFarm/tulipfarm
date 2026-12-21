import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findLocalBinary, packageVersion, resolveBinary, rustTargetTriple } from '../src/cli.ts';

const cliDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(cliDir, '../..');

const asset = 'tulipfarm-x86_64-unknown-linux-musl.tar.gz';
const release = 'https://github.com/TulipFarm/tulipfarm/releases/download/cli-v0.1.5';

function releaseFixture(dir: string) {
  writeFileSync(join(dir, 'tulipfarm'), 'verified');
  const archive = spawnSync('tar', ['-czf', '-', '-C', dir, 'tulipfarm']);
  assert.equal(archive.status, 0);
  const digest = createHash('sha256').update(archive.stdout).digest('hex');
  const entry = `${digest}  ${asset}\n`;
  const invalid = [null, `${entry.trim()}.bak\n`, `bad  ${asset}\n`, entry + entry, `${'0'.repeat(64)}  ${asset}\n`];
  return { bytes: archive.stdout, invalid, valid: `${digest}  other.tar.gz\n${entry}` };
}

test('wrapper verifies the exact release archive before caching', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tf-wrapper-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { bytes, invalid, valid } = releaseFixture(dir);
  let manifest: string | null = null;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === `${release}/${asset}`) return new Response(bytes);
    assert.equal(url, `${release}/SHA256SUMS.txt`);
    return new Response(manifest, { status: manifest === null ? 404 : 200 });
  });
  const download = () =>
    resolveBinary({
      env: {},
      homeDir: dir,
      packageRoot: join(dir, 'apps/cli'),
      version: '0.1.5',
      platform: 'linux',
      arch: 'x64',
    });
  for (manifest of invalid) {
    await assert.rejects(download(), /SHA256/i);
    assert.equal(existsSync(join(dir, '.tulipfarm/bin/0.1.5/tulipfarm')), false);
  }
  manifest = valid;
  assert.equal(readFileSync(await download(), 'utf8'), 'verified');
});

test('installer verifies the exact release archive before replacing an installation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tf-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { bytes, invalid, valid } = releaseFixture(dir);
  writeFileSync(join(dir, asset), bytes);
  const bin = join(dir, 'tulipfarm');
  writeFileSync(bin, 'old');
  const stub = (name: string, body: string) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('uname', 'if [ "$1" = -s ]; then echo Linux; else echo x86_64; fi');
  stub('mktemp', 'mkdir stage && pwd | sed "s|$|/stage|"');
  stub('curl', `case "$2" in ${release}/*) cp "\${2##*/}" "$4";; *) exit 1;; esac`);
  stub('tar', 'touch extracted; exec /usr/bin/tar "$@"');
  if (process.platform === 'darwin') stub('sha256sum', 'exec shasum -a 256 "$@"');
  const install = () =>
    spawnSync('sh', [join(repoRoot, 'scripts/install.sh')], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TULIPFARM_VERSION: '0.1.5', TULIPFARM_BIN_DIR: dir },
    });
  for (const manifest of invalid) {
    if (manifest !== null) writeFileSync(join(dir, 'SHA256SUMS.txt'), manifest);
    assert.notEqual(install().status, 0);
    assert.equal(existsSync(join(dir, 'extracted')), false);
    assert.equal(readFileSync(bin, 'utf8'), 'old');
  }
  writeFileSync(join(dir, 'SHA256SUMS.txt'), valid);
  const result = install();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(bin, 'utf8'), 'verified');
});

test('rustTargetTriple maps supported platforms and rejects unknown targets', () => {
  assert.equal(rustTargetTriple('darwin', 'arm64'), 'aarch64-apple-darwin');
  assert.equal(rustTargetTriple('darwin', 'x64'), 'x86_64-apple-darwin');
  assert.equal(rustTargetTriple('linux', 'x64'), 'x86_64-unknown-linux-musl');
  assert.equal(rustTargetTriple('linux', 'arm64'), 'aarch64-unknown-linux-musl');
  assert.equal(rustTargetTriple('win32', 'x64'), 'x86_64-pc-windows-msvc');
  assert.equal(rustTargetTriple('freebsd', 'x64'), null);
});

test('wrapper forwards arguments and exit code to TULIPFARM_CLI_BIN', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tf-cli-wrapper-'));
  const stub = join(dir, 'tulipfarm-stub');
  writeFileSync(stub, '#!/bin/sh\necho "stub:$*"\nexit 0\n');
  chmodSync(stub, 0o755);
  try {
    const resolved = findLocalBinary({
      env: { TULIPFARM_CLI_BIN: stub },
      homeDir: dir,
      platform: process.platform,
      version: packageVersion(),
      packageRoot: dir,
    });
    assert.equal(resolved, stub);

    const run = spawnSync(process.execPath, [resolve(cliDir, 'src/cli.ts'), 'status', '--no-open'], {
      cwd: cliDir,
      env: { ...process.env, TULIPFARM_CLI_BIN: stub },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), 'stub:status --no-open');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wrapper invokes compiled Rust tulipfarm binary when cargo is available', t => {
  const hasCargo = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
  if (!hasCargo) {
    t.skip('cargo not available in this environment');
    return;
  }

  const build = spawnSync('cargo', ['build', '-p', 'tulipfarm-cli'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(build.status, 0, build.stderr);

  const binPath = findLocalBinary({
    env: {},
    homeDir: '/nonexistent',
    platform: process.platform,
    version: packageVersion(),
    packageRoot: cliDir,
  });
  assert.ok(binPath, 'expected compiled Rust binary to be discovered');

  const versionRun = spawnSync(process.execPath, [resolve(cliDir, 'src/cli.ts'), '--version'], {
    cwd: cliDir,
    env: { ...process.env, TULIPFARM_CLI_BIN: binPath },
    encoding: 'utf8',
  });
  assert.equal(versionRun.status, 0, versionRun.stderr);
  assert.equal(versionRun.stdout.trim(), packageVersion());

  const helpRun = spawnSync(process.execPath, [resolve(cliDir, 'src/cli.ts'), '--help'], {
    cwd: cliDir,
    env: { ...process.env, TULIPFARM_CLI_BIN: binPath },
    encoding: 'utf8',
  });
  assert.equal(helpRun.status, 0, helpRun.stderr);
  assert.match(helpRun.stdout, /TulipFarm CLI v/);
  assert.match(helpRun.stdout, /tulipfarm \[command\] \[options\]/);
});
