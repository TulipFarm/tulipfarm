import { access, readFile } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const defaultDocuments = [
  'AGENTS.md',
  'README.md',
  'CONTRIBUTING.md',
  'DEVELOPMENT.md',
  'SECURITY.md',
  'CHANGELOG.md',
  'apps/web/README.md',
  'apps/web/DESIGN.md',
  'apps/web/src/lib/query/README.md',
  'packages/extensions/README.md',
  'self-host/README.md',
];

const linkPattern = /\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g;
const fencePattern = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const headingPattern = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const codeSpanPattern = /(`+[^`]*`+)/;

function renderedText(markdown: string): string {
  return markdown
    .split(codeSpanPattern)
    .map((part, index) =>
      index % 2 ? part : part.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<\/?[a-z][^>]*>/gi, ''),
    )
    .join('');
}

function slug(heading: string): string {
  return renderedText(heading)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

export function headingAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const occurrences = new Map<string, number>();
  let openFence: string | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    const fence = fencePattern.exec(line);
    if (fence) {
      const [, marker, rest] = fence;
      if (!openFence) openFence = marker;
      else if (marker[0] === openFence[0] && marker.length >= openFence.length && !rest.trim()) openFence = undefined;
      continue;
    }
    if (openFence) continue;
    const heading = headingPattern.exec(line);
    if (!heading) continue;
    const base = slug(heading[1] ?? '');
    let anchor = base;
    while (anchors.has(anchor)) {
      const next = (occurrences.get(base) ?? 0) + 1;
      occurrences.set(base, next);
      anchor = `${base}-${next}`;
    }
    anchors.add(anchor);
  }
  return anchors;
}

export interface DocumentLinkReport {
  checked: number;
  failures: string[];
}

function memoize<T>(load: (path: string) => Promise<T>): (path: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  return path => {
    let value = cache.get(path);
    if (!value) {
      value = load(path);
      cache.set(path, value);
    }
    return value;
  };
}

export async function checkDocumentLinks(root: string, files: readonly string[]): Promise<DocumentLinkReport> {
  const read = memoize(path => readFile(path, 'utf8'));
  const anchorsOf = memoize(async path => headingAnchors(await read(path)));

  const failures: string[] = [];
  let checked = 0;
  for (const file of files) {
    const path = resolve(root, file);
    const text = await read(path);
    for (const match of text.matchAll(linkPattern)) {
      const link = match[1];
      const hashIndex = link.indexOf('#');
      const target = hashIndex === -1 ? link : link.slice(0, hashIndex);
      const fragment = hashIndex === -1 ? '' : link.slice(hashIndex + 1);
      if (/^[a-z]+:/i.test(target) || (!target && !fragment)) continue;
      checked++;
      const line = text.slice(0, match.index).split('\n').length;
      const destination = target ? resolve(dirname(path), decodeURIComponent(target)) : path;
      try {
        await access(destination);
      } catch {
        failures.push(`${file}:${line}: ${target}`);
        continue;
      }
      if (!fragment || extname(destination).toLowerCase() !== '.md') continue;
      if (!(await anchorsOf(destination)).has(decodeURIComponent(fragment)))
        failures.push(`${file}:${line}: ${link} (no matching heading)`);
    }
  }
  return { checked, failures };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = process.argv.length > 2 ? process.argv.slice(2) : defaultDocuments;
  const { checked, failures } = await checkDocumentLinks(root, files);
  if (failures.length) {
    process.stderr.write(`Missing documentation targets:\n${failures.join('\n')}\n`);
    process.exitCode = 1;
  } else
    process.stdout.write(`Checked ${checked} local documentation targets in ${files.length} entry-point documents.\n`);
}
