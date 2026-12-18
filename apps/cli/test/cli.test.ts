import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findLocalBinary, packageVersion, rustTargetTriple } from '../src/cli.ts';

const cliDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(cliDir, '../..');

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
