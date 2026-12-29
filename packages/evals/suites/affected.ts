import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const evalModels = ['copilot-gpt-6--1-sol', 'copilot-claude-sonnet-5--6'];
export const evalJudge = 'copilot-gemini-4-carbon';

const agents = 'packages/agents/src/';
const conversations = 'packages/conversations/src/';
const evalFiles = [
  ...[
    'app-data-tools.ts',
    'app-tools.ts',
    'calendar-text-check.ts',
    'chat-row-guard.ts',
    'chat-table-lookup.ts',
    'compact-schema.ts',
    'compaction-policy',
    'inference',
    'model.ts',
    'native-tools.ts',
    'other-table-matches.ts',
    'plan-sessions.ts',
    'prompts.ts',
    'reply-context.ts',
    'reply-render.ts',
    'slack-actions.ts',
    'slack-render.ts',
    'task-compaction.ts',
    'task-runtime.ts',
    'tool-capabilities.ts',
    'tools',
    'workspace-directory.ts',
  ].map(name => agents + name),
  ...['compaction.ts', 'runtime-tool-execution.ts', 'tool-recovery.ts'].map(name => conversations + name),
  'packages/config/catalog/models.json',
];

const pieceFiles: Record<string, string[]> = {
  'piece-agent-task': [`${agents}task-runtime.ts`],
  'piece-completion-check': [`${agents}inference-claims.ts`, `${agents}prompts.ts`],
  'piece-slack-replies': [`${agents}slack-actions.ts`, `${agents}slack-render.ts`],
  'piece-table-search': [`${agents}chat-table-lookup.ts`, `${agents}other-table-matches.ts`],
  'piece-tool-use': [
    `${agents}app-data-tools.ts`,
    `${agents}app-tools.ts`,
    `${agents}native-tools.ts`,
    `${agents}tool-capabilities.ts`,
    `${agents}tools-catalog.ts`,
  ],
  'regression-background': [
    `${agents}compaction-policy`,
    `${agents}task-compaction.ts`,
    `${conversations}compaction.ts`,
  ],
};

export const fullSuites = ['data', 'work', 'sources', 'replies', 'safety', 'background'].map(
  name => `regression-${name}`,
);

export const isEvalFile = (file: string) =>
  !file.endsWith('.test.ts') && evalFiles.some(prefix => file.startsWith(prefix));

export function affectedSuites(files: readonly string[]): string[] {
  const watched = files.filter(isEvalFile);
  if (!watched.length) return [];
  const pieces = Object.entries(pieceFiles)
    .filter(([, prefixes]) => watched.some(file => prefixes.some(prefix => file.startsWith(prefix))))
    .map(([name]) => name);
  return ['regression-shared', ...pieces];
}

export function evalSource(root: string): string {
  const hash = createHash('sha256');
  const folders = [agents, conversations, 'packages/config/catalog/'];
  const files = folders
    .filter(folder => existsSync(join(root, folder)))
    .flatMap(folder => readdirSync(join(root, folder)).map(name => folder + name))
    .filter(isEvalFile)
    .sort();
  for (const file of files)
    hash
      .update(`${file}\0`)
      .update(readFileSync(join(root, file)))
      .update('\0');
  return hash.digest('hex').slice(0, 16);
}

export type RecordedRun = { source?: string; acceptedDrops?: string[] };

export function recordedRun(root: string, suite: string, model: string): RecordedRun | null {
  const file = join(root, `packages/evals/baselines/${suite}/${model}.json`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as RecordedRun) : null;
}

export function changedFiles(root: string): string[] {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  const base = git('merge-base', 'origin/main', 'HEAD').trim();
  return [git('diff', '--name-only', base), git('ls-files', '--others', '--exclude-standard')]
    .join('\n')
    .split('\n')
    .filter(Boolean);
}

if (import.meta.main) {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const source = evalSource(root);
  const stale = fullSuites.filter(suite =>
    evalModels.some(model => recordedRun(root, suite, model)?.source !== source),
  );
  const affected = affectedSuites(changedFiles(root));
  process.stdout.write(
    [
      `Changed since main, needs: ${affected.join(', ') || 'nothing'}`,
      stale.length
        ? `Full run needed. Not scored on this code: ${stale.join(', ')}`
        : 'Full run not needed. Every suite was scored on this code.',
      '',
    ].join('\n'),
  );
}
