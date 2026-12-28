import { fileURLToPath } from 'node:url';
import {
  affectedSuites,
  evalModels,
  evalSource,
  isEvalFile,
  recordedRun,
  type RecordedRun,
} from '../packages/evals/suites/affected.ts';
import { bareNone, labelledLines, readPullRequest } from './docs-line.ts';

interface EvalsLine {
  files: readonly string[];
  body: string | null;
  source: string;
  baseline(suite: string, model: string): RecordedRun | null;
}

export function evalsLineProblem({ files, body, source, baseline }: EvalsLine): string | undefined {
  const suites = affectedSuites(files);
  if (!suites.length) return undefined;
  const lines = labelledLines('evals', body ?? '');
  const changed = files.filter(isEvalFile);
  if (!lines.length)
    return [
      'This pull request changes prompts, tools, models or the agent loop, but its description has no evals line. Add one of these:',
      '',
      '  Evals: <suites run, with scores before and after>',
      '  Evals: none, <why no model will behave differently>',
      '',
      `Files changed: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ` and ${changed.length - 5} more` : ''}`,
    ].join('\n');
  if (lines.every(line => bareNone.test(line)))
    return 'The evals line says none without a reason. Write "Evals: none, <why no model will behave differently>".';
  if (lines.every(line => /^(none|n\/a)\s*[^\w\s]/i.test(line))) return undefined;
  const runs = suites.flatMap(suite => evalModels.map(model => ({ suite, model, run: baseline(suite, model) })));
  const missing = runs.filter(({ run }) => run?.source !== source);
  if (missing.length)
    return [
      'These suites have no saved scores for the code in this pull request:',
      '',
      ...missing.map(({ suite, model }) => `  ${suite} on ${model}`),
      '',
      'Run "pnpm --filter @tulipfarm/evals eval --affected --update-baselines" and commit the changed baselines.',
    ].join('\n');
  const unnamed = new Set(
    runs.flatMap(({ run }) => run?.acceptedDrops ?? []).filter(id => !lines.some(line => line.includes(id))),
  );
  if (unnamed.size)
    return `These cases got worse and were accepted. Name each one in the evals line, with the reason: ${[...unnamed].join(', ')}`;
  return undefined;
}

if (import.meta.main) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const problem = evalsLineProblem({
    ...(await readPullRequest(process.argv[2])),
    source: evalSource(root),
    baseline: (suite, model) => recordedRun(root, suite, model),
  });
  if (problem) {
    process.stderr.write(`${problem}\n`);
    process.exitCode = 1;
  } else process.stdout.write('The evals line is in place, or nothing the evals cover changed.\n');
}
