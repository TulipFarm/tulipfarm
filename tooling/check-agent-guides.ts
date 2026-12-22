import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDocumentLinks } from './check-doc-links.ts';

const roots = ['apps', 'packages', 'crates'];
const pathPattern = /^[\w.-]+(\/[\w.-]+)+\/?$/;
const placeholder = /NNNN|(^|\/)(dist|out|target|node_modules)(\/|$)/;
const pnpmCommands = new Set(['install', 'exec', 'add', 'remove', 'update', 'dlx', 'run', 'store', 'why']);

function listedWorkspaces(guide: string): string[] {
  const listed: string[] = [];
  let parent: string | undefined;
  for (const line of guide.split('\n')) {
    const top = /^([a-z][\w-]*)\/(\s|$)/.exec(line);
    if (top) parent = roots.includes(top[1]) ? top[1] : undefined;
    else if (/^(```|#)/.test(line)) parent = undefined;
    const child = /^ {2}([a-z][\w-]*)\/(\s|$)/.exec(line);
    if (parent && child) listed.push(`${parent}/${child[1]}`);
  }
  return listed;
}

function layoutProblems(guide: string, files: readonly string[]): string[] {
  const actual = new Set(
    files.flatMap(file => /^((?:apps|packages|crates)\/[^/]+)\/(?:package\.json|Cargo\.toml)$/.exec(file)?.[1] ?? []),
  );
  const listed = new Set(listedWorkspaces(guide));
  return [
    ...[...actual].filter(name => !listed.has(name)).map(name => `AGENTS.md: ${name} is not in the repository layout`),
    ...[...listed]
      .filter(name => !actual.has(name))
      .map(name => `AGENTS.md: the repository layout lists ${name}, which does not exist`),
  ];
}

function commandProblem(command: string, scripts: Map<string, { path: string; scripts: Set<string> }>) {
  const [, first, ...rest] = command.split(/\s+/);
  if (!first || /[<|]/.test(first)) return undefined;
  if (first === '--filter') {
    const [name, script] = rest;
    if (!name || !script || /[<*^.]/.test(name)) return undefined;
    const target = scripts.get(name);
    if (!target) return `\`pnpm --filter ${name} ${script}\` names a package that does not exist`;
    if (pnpmCommands.has(script) || target.scripts.has(script)) return undefined;
    return `\`pnpm --filter ${name} ${script}\` is not a script in ${target.path}`;
  }
  if (first.startsWith('-') || pnpmCommands.has(first) || scripts.get('')?.scripts.has(first)) return undefined;
  return `\`pnpm ${first}\` is not a script in package.json`;
}

export async function agentGuideProblems(root: string, files: readonly string[]): Promise<string[]> {
  const guides = files.filter(file => file === 'AGENTS.md' || file.endsWith('/AGENTS.md')).sort();
  const known = new Set(files);
  for (const file of files) for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) known.add(dir);
  const topLevel = new Set(files.map(file => file.split('/')[0]));

  const scripts = new Map<string, { path: string; scripts: Set<string> }>();
  for (const path of files.filter(file => /^((apps|packages)\/[^/]+\/)?package\.json$/.test(file))) {
    const manifest = JSON.parse(await readFile(join(root, path), 'utf8'));
    scripts.set(path === 'package.json' ? '' : manifest.name, {
      path,
      scripts: new Set(Object.keys(manifest.scripts ?? {})),
    });
  }

  const guide = await readFile(join(root, 'AGENTS.md'), 'utf8');
  const problems = layoutProblems(guide, files);
  for (const nested of guides)
    if (nested !== 'AGENTS.md' && !guide.includes(`](${nested})`))
      problems.push(`AGENTS.md: ${nested} is not linked from the routing table`);

  for (const file of guides) {
    const { failures } = await checkDocumentLinks(root, [file]);
    problems.push(...failures.map(failure => (failure.endsWith(')') ? failure : `${failure} does not exist`)));

    const dir = dirname(file);
    const text = file === 'AGENTS.md' ? guide : await readFile(join(root, file), 'utf8');
    for (const [index, line] of text.split('\n').entries()) {
      const at = `${file}:${index + 1}`;
      const spans = [...line.matchAll(/`([^`]+)`/g)].map(match => match[1]);
      for (const span of spans) {
        if (!pathPattern.test(span) || placeholder.test(span)) continue;
        const candidates = [span, join(dir, span), join(dir, 'src', span)].map(path =>
          normalize(path).replace(/\/$/, ''),
        );
        const first = span.split('/')[0];
        const isPath = topLevel.has(first) || known.has(join(dir, first)) || known.has(join(dir, 'src', first));
        if (isPath && !candidates.some(path => known.has(path))) problems.push(`${at}: ${span} does not exist`);
      }
      const commands = line.startsWith('pnpm ') ? [line.split('#')[0]] : spans.filter(span => span.startsWith('pnpm '));
      for (const command of commands) {
        const problem = commandProblem(command.trim(), scripts);
        if (problem) problems.push(`${at}: ${problem}`);
      }
    }
  }
  return problems;
}

if (import.meta.main) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--deduplicate'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .trim()
    .split('\n');
  const problems = await agentGuideProblems(root, files);
  if (problems.length) {
    process.stderr.write(`Agent guides are out of date:\n${problems.join('\n')}\n`);
    process.exitCode = 1;
  } else process.stdout.write('Agent guides match the repository.\n');
}
