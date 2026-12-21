import assert from 'node:assert/strict';
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../scripts/install.sh', import.meta.url));
const hostTools = ['sh', 'cat', 'mkdir', 'rm', 'tar', 'gzip', 'install', 'awk', 'shasum'];
const releases = 'https://github.com/TulipFarm/tulipfarm/releases';
const release = `${releases}/download/cli-v0.1.5`;
const skip = process.platform === 'win32' && 'scripts/install.sh needs a POSIX shell';

type Download = 'complete' | 'fail' | 'truncated';

interface Sandbox {
  home: string;
  curlLog: string;
  run(os: string, arch: string, download?: Download): SpawnSyncReturns<string>;
}

function locate(tool: string): string {
  return execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function sandbox(t: TestContext, omit: readonly string[] = []): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'install-script-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const curlLog = join(root, 'curl.log');
  const archive = join(root, 'tulipfarm.tar.gz');
  const truncatedArchive = join(root, 'truncated.tar.gz');
  mkdirSync(bin);
  mkdirSync(home);

  const payload = join(root, 'payload');
  mkdirSync(payload);
  writeExecutable(join(payload, 'tulipfarm'), '#!/bin/sh\necho fixture-cli\n');
  execFileSync('tar', ['-czf', archive, '-C', payload, 'tulipfarm']);
  const archiveBytes = readFileSync(archive);
  const digest = createHash('sha256').update(archiveBytes).digest('hex');
  const sums = platforms.map(({ target }) => `${digest}  tulipfarm-${target}.tar.gz`).join('\n');
  writeFileSync(truncatedArchive, archiveBytes.subarray(0, Math.floor(archiveBytes.length / 2)));

  for (const tool of hostTools) if (!omit.includes(tool)) symlinkSync(locate(tool), join(bin, tool));
  writeExecutable(join(bin, 'mktemp'), '#!/bin/sh\nmkdir "$HOME/stage" && echo "$HOME/stage"\n');
  if (process.platform === 'darwin') writeExecutable(join(bin, 'sha256sum'), '#!/bin/sh\nexec shasum -a 256 "$@"\n');
  else symlinkSync(locate('sha256sum'), join(bin, 'sha256sum'));
  writeExecutable(join(bin, 'uname'), '#!/bin/sh\ncase "$1" in -s) echo "$FAKE_OS" ;; -m) echo "$FAKE_ARCH" ;; esac\n');
  if (!omit.includes('curl'))
    writeExecutable(
      join(bin, 'curl'),
      `#!/bin/sh
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -*) ;;
    *) url="$1" ;;
  esac
  shift
done
echo "$url" >> "${curlLog}"
case "$url" in
  ${releases}/latest) echo "${releases}/tag/cli-v0.1.5"; exit 0 ;;
  ${release}/SHA256SUMS.txt) echo "${sums}" > "$out"; exit 0 ;;
esac
case "$FAKE_DOWNLOAD" in
  fail) exit 22 ;;
  truncated) cat "${truncatedArchive}" > "$out" ;;
  *) cat "${archive}" > "$out" ;;
esac
`,
    );

  return {
    home,
    curlLog,
    run: (os, arch, download = 'complete') =>
      spawnSync(join(bin, 'sh'), [installer], {
        encoding: 'utf8',
        env: { HOME: home, TMPDIR: root, PATH: bin, FAKE_OS: os, FAKE_ARCH: arch, FAKE_DOWNLOAD: download },
      }),
  };
}

const platforms = [
  { os: 'Darwin', arch: 'arm64', target: 'aarch64-apple-darwin' },
  { os: 'Darwin', arch: 'x86_64', target: 'x86_64-apple-darwin' },
  { os: 'Linux', arch: 'x86_64', target: 'x86_64-unknown-linux-musl' },
  { os: 'Linux', arch: 'aarch64', target: 'aarch64-unknown-linux-musl' },
];

for (const { os, arch, target } of platforms) {
  test(`installs the ${target} release on ${os}/${arch}`, { skip }, t => {
    const box = sandbox(t);
    const result = box.run(os, arch);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(box.curlLog, 'utf8'),
      `${releases}/latest\n${release}/tulipfarm-${target}.tar.gz\n${release}/SHA256SUMS.txt\n`,
    );
    const installed = join(box.home, '.local/bin/tulipfarm');
    assert.equal(execFileSync(installed, { encoding: 'utf8' }), 'fixture-cli\n');
  });
}

for (const { os, arch } of [
  { os: 'Linux', arch: 'riscv64' },
  { os: 'FreeBSD', arch: 'x86_64' },
]) {
  test(`rejects the unsupported platform ${os}/${arch} before downloading`, { skip }, t => {
    const box = sandbox(t);
    const result = box.run(os, arch);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`^Error: Unsupported platform ${os}/${arch}\\.$`, 'm'));
    assert.equal(existsSync(box.curlLog), false);
    assert.equal(existsSync(join(box.home, '.local')), false);
  });
}

for (const [download, problem] of [
  ['fail', 'fails'],
  ['truncated', 'is truncated'],
] as const) {
  test(`keeps the existing executable when the download ${problem}`, { skip }, t => {
    const box = sandbox(t);
    const installed = join(box.home, '.local/bin/tulipfarm');
    mkdirSync(join(box.home, '.local/bin'), { recursive: true });
    writeExecutable(installed, '#!/bin/sh\necho previous-cli\n');

    const result = box.run('Linux', 'x86_64', download);
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(box.curlLog), true);
    assert.doesNotMatch(result.stdout, /Installed tulipfarm/);
    assert.equal(execFileSync(installed, { encoding: 'utf8' }), 'previous-cli\n');
  });
}

test('names every missing prerequisite before downloading', { skip }, t => {
  const box = sandbox(t, ['tar', 'install']);
  const result = box.run('Linux', 'x86_64');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Error: Required commands not found: tar install$/m);
  assert.equal(existsSync(box.curlLog), false);
  assert.equal(existsSync(join(box.home, '.local')), false);
});
