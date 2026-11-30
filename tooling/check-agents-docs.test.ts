import assert from 'node:assert/strict';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const rootLimit = 12_000;
const chainLimit = 30_000;
const ignoredDirs = new Set(['.git', 'node_modules', 'dist', 'target', '.turbo', 'coverage']);

async function findAgentsFiles(dir: string, acc: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!ignoredDirs.has(entry.name)) await findAgentsFiles(join(dir, entry.name), acc);
    } else if (entry.name === 'AGENTS.md') {
      acc.push(join(dir, entry.name));
    }
  }
  return acc;
}

test('AGENTS.md files stay within size budgets and have CLAUDE.md symlinks', async () => {
  const files = (await findAgentsFiles(root)).sort();
  const rootPath = join(root, 'AGENTS.md');
  assert.ok(files.includes(rootPath), 'root AGENTS.md must exist');

  const rootText = await readFile(rootPath, 'utf8');
  assert.ok(
    rootText.length <= rootLimit,
    `root AGENTS.md is ${rootText.length} chars (limit ${rootLimit}); move area details to nested AGENTS.md or docs`,
  );

  for (const file of files) {
    const rel = relative(root, file);
    if (file !== rootPath) {
      const areaText = await readFile(file, 'utf8');
      const total = rootText.length + areaText.length;
      assert.ok(total <= chainLimit, `root AGENTS.md + ${rel} is ${total} chars (limit ${chainLimit})`);
    }

    const symlinkPath = join(dirname(file), 'CLAUDE.md');
    let stat;
    try {
      stat = await lstat(symlinkPath);
    } catch {
      assert.fail(`missing CLAUDE.md symlink next to ${rel}`);
    }
    assert.ok(stat.isSymbolicLink(), `${relative(root, symlinkPath)} must be a symlink to AGENTS.md`);
    assert.equal(await readlink(symlinkPath), 'AGENTS.md', `${relative(root, symlinkPath)} must point to AGENTS.md`);
  }
});
