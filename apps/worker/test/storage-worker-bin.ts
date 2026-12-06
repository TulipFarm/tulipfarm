import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
let resolved: string | undefined;

export function storageWorkerBin(): string {
  if (resolved) return resolved;
  const fromEnv = process.env.STORAGE_WORKER_BIN?.trim();
  if (fromEnv) {
    resolved = fromEnv;
    return resolved;
  }
  const releaseBin = fileURLToPath(new URL('../../../target/release/tulipfarm-storage-worker', import.meta.url));
  if (existsSync(releaseBin)) {
    resolved = releaseBin;
    return resolved;
  }
  const debugBin = fileURLToPath(new URL('../../../target/debug/tulipfarm-storage-worker', import.meta.url));
  if (!existsSync(debugBin)) {
    const build = spawnSync('cargo', ['build', '--bin', 'tulipfarm-storage-worker'], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
    if (build.status !== 0) throw new Error(`cargo build --bin tulipfarm-storage-worker failed (${build.status})`);
  }
  resolved = debugBin;
  return resolved;
}
