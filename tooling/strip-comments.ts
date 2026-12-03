import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';
import { directivePattern } from './no-comments-lint.ts';

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const IGNORED_DIRS = new Set(['node_modules', '.git', '.turbo', 'dist', 'coverage', '.next', '.vite']);

interface Span {
  start: number;
  end: number;
  replacement: string;
}

interface StripResult {
  code: string;
  removedCount: number;
  preservedCount: number;
  changed: boolean;
}

function collectEmptyJsxContainers(node: unknown, out: Array<{ start: number; end: number }>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectEmptyJsxContainers(item, out);
    return;
  }
  const record = node as Record<string, unknown>;
  if (
    record.type === 'JSXExpressionContainer' &&
    record.expression &&
    typeof record.expression === 'object' &&
    (record.expression as Record<string, unknown>).type === 'JSXEmptyExpression' &&
    typeof record.start === 'number' &&
    typeof record.end === 'number'
  ) {
    out.push({ start: record.start, end: record.end });
    return;
  }
  for (const key of Object.keys(record)) {
    if (key === 'start' || key === 'end' || key === 'type') continue;
    collectEmptyJsxContainers(record[key], out);
  }
}

function needsSpaceBetween(beforeChar: string | undefined, afterChar: string | undefined): boolean {
  if (!beforeChar || !afterChar) return false;
  const wordOrDollar = /[A-Za-z0-9_$]/;
  if (wordOrDollar.test(beforeChar) && wordOrDollar.test(afterChar)) return true;
  if (beforeChar === '/' && (afterChar === '/' || afterChar === '*')) return true;
  if (beforeChar === '+' && afterChar === '+') return true;
  if (beforeChar === '-' && afterChar === '-') return true;
  return false;
}

function expandToWholeLineIfBlank(source: string, start: number, end: number): { start: number; end: number } | null {
  let lineStart = start;
  while (lineStart > 0 && source[lineStart - 1] !== '\n' && source[lineStart - 1] !== '\r') {
    if (source[lineStart - 1] !== ' ' && source[lineStart - 1] !== '\t') return null;
    lineStart--;
  }
  let lineEnd = end;
  while (lineEnd < source.length && source[lineEnd] !== '\n' && source[lineEnd] !== '\r') {
    if (source[lineEnd] !== ' ' && source[lineEnd] !== '\t') return null;
    lineEnd++;
  }
  if (source[lineEnd] === '\r' && source[lineEnd + 1] === '\n') {
    lineEnd += 2;
  } else if (source[lineEnd] === '\n' || source[lineEnd] === '\r') {
    lineEnd += 1;
  }
  return { start: lineStart, end: lineEnd };
}

export function stripCommentsFromSource(filename: string, source: string): StripResult {
  const parsed = parseSync(filename, source);
  if (parsed.errors.length > 0) {
    throw new Error(`Failed to parse ${filename}: ${parsed.errors[0]?.message ?? 'unknown syntax error'}`);
  }

  const allComments = parsed.comments;
  if (allComments.length === 0) {
    return { code: source, removedCount: 0, preservedCount: 0, changed: false };
  }

  const removable = [];
  const preserved = [];
  for (const comment of allComments) {
    if (directivePattern.test(comment.value)) {
      preserved.push(comment);
    } else {
      removable.push(comment);
    }
  }

  if (removable.length === 0) {
    return { code: source, removedCount: 0, preservedCount: preserved.length, changed: false };
  }

  const emptyJsxContainers: Array<{ start: number; end: number }> = [];
  collectEmptyJsxContainers(parsed.program, emptyJsxContainers);

  const removableContainers = emptyJsxContainers.filter(container => {
    const hasPreservedInside = preserved.some(c => c.start >= container.start && c.end <= container.end);
    const hasRemovableInside = removable.some(c => c.start >= container.start && c.end <= container.end);
    return hasRemovableInside && !hasPreservedInside;
  });

  const spans: Span[] = [];
  for (const container of removableContainers) {
    spans.push({ start: container.start, end: container.end, replacement: '' });
  }

  for (const comment of removable) {
    const insideRemovedContainer = removableContainers.some(
      container => comment.start >= container.start && comment.end <= container.end,
    );
    if (insideRemovedContainer) continue;
    spans.push({ start: comment.start, end: comment.end, replacement: '' });
  }

  spans.sort((a, b) => a.start - b.start);

  const merged: Span[] = [];
  for (const span of spans) {
    const prev = merged.at(-1);
    if (prev && span.start <= prev.end) {
      prev.end = Math.max(prev.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }

  const expanded: Span[] = [];
  for (const span of merged) {
    const wholeLine = expandToWholeLineIfBlank(source, span.start, span.end);
    if (wholeLine) {
      expanded.push({ start: wholeLine.start, end: wholeLine.end, replacement: '' });
      continue;
    }

    let start = span.start;
    let end = span.end;

    const restOfLineBlank = (() => {
      let i = end;
      while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i++;
      return i === source.length || source[i] === '\n' || source[i] === '\r';
    })();

    if (restOfLineBlank) {
      while (start > 0 && (source[start - 1] === ' ' || source[start - 1] === '\t')) start--;
      while (end < source.length && (source[end] === ' ' || source[end] === '\t')) end++;
      expanded.push({ start, end, replacement: '' });
      continue;
    }

    const beforeChar = start > 0 ? source[start - 1] : undefined;
    const afterChar = end < source.length ? source[end] : undefined;
    const replacement = needsSpaceBetween(beforeChar, afterChar) ? ' ' : '';
    expanded.push({ start, end, replacement });
  }

  const finalSpans: Span[] = [];
  for (const span of expanded) {
    const prev = finalSpans.at(-1);
    if (prev && span.start <= prev.end) {
      prev.end = Math.max(prev.end, span.end);
      prev.replacement = prev.replacement || span.replacement;
    } else {
      finalSpans.push({ ...span });
    }
  }

  let output = '';
  let cursor = 0;
  for (const span of finalSpans) {
    output += source.slice(cursor, span.start) + span.replacement;
    cursor = span.end;
  }
  output += source.slice(cursor);

  const reparsed = parseSync(filename, output);
  if (reparsed.errors.length > 0) {
    throw new Error(
      `Stripping comments produced invalid syntax in ${filename}: ${reparsed.errors[0]?.message ?? 'unknown error'}`,
    );
  }

  return {
    code: output,
    removedCount: removable.length,
    preservedCount: preserved.length,
    changed: output !== source,
  };
}

async function collectFiles(targetPath: string, files: string[]): Promise<void> {
  const info = await stat(targetPath);
  if (info.isFile()) {
    if (SOURCE_EXTENSIONS.has(path.extname(targetPath))) {
      files.push(targetPath);
    }
    return;
  }
  const entries = await readdir(targetPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await collectFiles(path.join(targetPath, entry.name), files);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      files.push(path.join(targetPath, entry.name));
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run') || args.includes('--check');
  const rawTargets = args.filter(arg => !arg.startsWith('--'));
  const targets = rawTargets.length > 0 ? rawTargets.map(t => path.resolve(t)) : [repoRoot];

  const files: string[] = [];
  for (const target of targets) {
    await collectFiles(target, files);
  }
  files.sort();

  let filesChanged = 0;
  let totalRemoved = 0;
  let totalPreserved = 0;

  for (const file of files) {
    const source = await readFile(file, 'utf8');
    const result = stripCommentsFromSource(file, source);
    totalRemoved += result.removedCount;
    totalPreserved += result.preservedCount;
    if (result.changed) {
      filesChanged++;
      if (!dryRun) {
        await writeFile(file, result.code, 'utf8');
      }
    }
  }

  const mode = dryRun ? 'Dry run' : 'Updated';
  console.log(
    `${mode}: ${filesChanged} files changed (scanned ${files.length}), ${totalRemoved} comments removed, ${totalPreserved} directives preserved.`,
  );

  if (args.includes('--check') && filesChanged > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
