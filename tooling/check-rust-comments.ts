#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const defaultRatchetPath = path.join(repoRoot, 'tooling/rust-comment-ratchet.json');

export function countRustComments(source: string): { count: number; lines: number } {
  let i = 0;
  const len = source.length;
  let count = 0;
  let lines = 0;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if ((ch === 'r' || (ch === 'b' && next === 'r')) && isRawStringStart(source, i)) {
      i = skipRawString(source, i);
      continue;
    }

    if (ch === 'b' && next === '"') {
      i = skipQuoted(source, i + 1, '"');
      continue;
    }

    if (ch === '"') {
      i = skipQuoted(source, i, '"');
      continue;
    }

    if (ch === 'b' && next === "'" && isCharLiteral(source, i + 1)) {
      i = skipQuoted(source, i + 1, "'");
      continue;
    }

    if (ch === "'" && isCharLiteral(source, i)) {
      i = skipQuoted(source, i, "'");
      continue;
    }

    if (ch === '/' && next === '/') {
      count++;
      lines++;
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      count++;
      lines++;
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (source[i] === '\n') lines++;
        if (source[i] === '/' && i + 1 < len && source[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    i++;
  }

  return { count, lines };
}

function isRawStringStart(source: string, index: number): boolean {
  let j = source[index] === 'b' ? index + 2 : index + 1;
  while (j < source.length && source[j] === '#') j++;
  return j < source.length && source[j] === '"';
}

function skipRawString(source: string, index: number): number {
  let j = source[index] === 'b' ? index + 2 : index + 1;
  let hashes = 0;
  while (j < source.length && source[j] === '#') {
    hashes++;
    j++;
  }
  j++;
  const closing = '"' + '#'.repeat(hashes);
  const end = source.indexOf(closing, j);
  return end === -1 ? source.length : end + closing.length;
}

function skipQuoted(source: string, index: number, quote: string): number {
  let j = index + 1;
  while (j < source.length) {
    if (source[j] === '\\') {
      j += 2;
      continue;
    }
    if (source[j] === quote) return j + 1;
    j++;
  }
  return source.length;
}

function isCharLiteral(source: string, index: number): boolean {
  if (index + 2 >= source.length) return false;
  if (source[index + 1] === '\\') {
    let j = index + 2;
    while (j < source.length && j < index + 12 && source[j] !== "'" && source[j] !== '\n') j++;
    return j < source.length && source[j] === "'";
  }
  return source[index + 1] !== "'" && source[index + 1] !== '\n' && source[index + 2] === "'";
}

export function checkRustCommentRatchet(
  actualCounts: Record<string, number>,
  ratchet: Record<string, number>,
): string[] {
  const problems: string[] = [];
  const allFiles = new Set([...Object.keys(actualCounts), ...Object.keys(ratchet)]);
  for (const file of [...allFiles].sort()) {
    const actual = actualCounts[file] ?? 0;
    const hasEntry = Object.hasOwn(ratchet, file);
    const allowed = hasEntry ? ratchet[file] : 0;

    if (actual > allowed) {
      problems.push(
        `${file}: found ${actual} Rust comment(s), ratchet allows ${allowed}. Remove comments or record decisions in docs/adr/.`,
      );
    } else if (hasEntry && actual < allowed) {
      problems.push(
        `${file}: ratchet allows ${allowed} Rust comment(s), but only ${actual} remain. Run \`node tooling/check-rust-comments.ts --update\` to ratchet down.`,
      );
    }
  }
  return problems;
}

function listTrackedRustFiles(root: string): string[] {
  const output = execFileSync('git', ['ls-files', '*.rs'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return output.split('\n').filter(Boolean).sort();
}

function scanRustFiles(root: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of listTrackedRustFiles(root)) {
    const source = readFileSync(path.join(root, file), 'utf8');
    const { count } = countRustComments(source);
    if (count > 0) counts[file] = count;
  }
  return counts;
}

function main(argv: string[]) {
  const update = argv.includes('--update');
  const counts = scanRustFiles(repoRoot);

  if (update) {
    const existing: Record<string, number> = (() => {
      try {
        return JSON.parse(readFileSync(defaultRatchetPath, 'utf8'));
      } catch {
        return {};
      }
    })();
    const init = argv.includes('--init');
    if (!init) {
      for (const [file, count] of Object.entries(counts)) {
        const prev = existing[file] ?? 0;
        if (count > prev) {
          console.error(
            `Cannot ratchet up ${file} from ${prev} to ${count}. Remove new comments instead of raising the baseline.`,
          );
          process.exitCode = 1;
          return;
        }
      }
    }
    writeFileSync(defaultRatchetPath, `${JSON.stringify(counts, null, 2)}\n`, 'utf8');
    console.log(`Updated tooling/rust-comment-ratchet.json (${Object.keys(counts).length} files).`);
    return;
  }

  const ratchet = JSON.parse(readFileSync(defaultRatchetPath, 'utf8'));
  const problems = checkRustCommentRatchet(counts, ratchet);
  if (problems.length > 0) {
    console.error('Rust comment ratchet check failed:');
    for (const problem of problems) console.error(`  ${problem}`);
    process.exitCode = 1;
  } else {
    console.log(`Rust comment ratchet passed (${Object.keys(counts).length} files remaining).`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
