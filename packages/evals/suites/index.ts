import completion from './completion/index.ts';
import guardrails from './guardrails/index.ts';
import { regressionSuites } from './regression/index.ts';
import tables from './tables/index.ts';
import toolChoice from './tool-choice/index.ts';

export const suites = [tables, completion, toolChoice, guardrails];

export const list = value =>
  (value ?? '')
    .split(/[,\n]/)
    .map(item => item.trim())
    .filter(Boolean);

export function selectSuites(env = process.env) {
  const named = list(env.EVALS_SUITES);
  const known = [...suites, ...regressionSuites];
  for (const name of named)
    if (!known.some(suite => suite.name === name)) throw new Error(`Unknown eval suite ${name}`);
  const changed = env.EVALS_CHANGED_FILES === undefined ? null : list(env.EVALS_CHANGED_FILES);
  const wanted = list(env.EVALS_CASES);
  const only = suite => ({ ...suite, cases: suite.cases.filter(item => wanted.includes(item.id)) });
  const selected = (named.length ? known : suites).filter(
    suite =>
      (!named.length || named.includes(suite.name)) &&
      (!changed || changed.some(file => suite.paths.some(path => file.startsWith(path)))),
  );
  return wanted.length ? selected.map(only).filter(suite => suite.cases.length) : selected;
}
