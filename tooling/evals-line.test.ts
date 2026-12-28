import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evalModels } from '../packages/evals/suites/affected.ts';
import { evalsLineProblem } from './evals-line.ts';

const prompt = ['packages/agents/src/prompts.ts'];
const recorded = (source = 'now', acceptedDrops?: string[]) => ({ source, acceptedDrops });
const check = (files: string[], body: string | null, baseline = (_suite: string, _model: string) => recorded()) =>
  evalsLineProblem({ files, body, source: 'now', baseline });

test('asks for an evals line only when a file the evals cover changes', () => {
  assert.equal(check(['apps/web/src/pages/files.tsx', 'packages/agents/test/prompts.test.ts'], null), undefined);
  assert.match(check(prompt, null) ?? '', /packages\/agents\/src\/prompts\.ts/);
  assert.match(check(prompt, 'Docs: none, wording only') ?? '', /no evals line/);
});

test('accepts none only with a reason', () => {
  assert.equal(
    check(prompt, 'Evals: none, only moves a constant', () => recorded('old')),
    undefined,
  );
  assert.match(check(prompt, 'Evals: none of the cases broke', () => recorded('old')) ?? '', /no saved scores/);
  for (const bare of ['Evals: none', 'Evals: n/a', 'Evals: No.'])
    assert.match(check(prompt, bare) ?? '', /reason/, bare);
});

test('a line that reports scores needs saved scores for this exact code, on every eval model', () => {
  const line = 'Evals: shared set 97% before, 98% after';
  assert.equal(check(prompt, line), undefined);
  assert.match(check(prompt, line, () => recorded('old')) ?? '', /regression-shared/);
  assert.match(
    evalsLineProblem({ files: prompt, body: line, source: 'now', baseline: () => null }) ?? '',
    /regression-shared/,
  );
  const oneModel = check(prompt, line, (_suite, model) => recorded(model === evalModels[0] ? 'now' : 'old')) ?? '';
  assert.match(oneModel, new RegExp(evalModels[1]));
  assert.doesNotMatch(oneModel, new RegExp(evalModels[0]));
});

test('a file with its own piece set needs that set too', () => {
  const onlyShared = (suite: string) => recorded(suite === 'regression-shared' ? 'now' : 'old');
  assert.match(
    check(['packages/agents/src/slack-render.ts'], 'Evals: no change', onlyShared) ?? '',
    /piece-slack-replies/,
  );
});

test('an accepted drop must be named in the line', () => {
  const dropped = () => recorded('now', ['no-false-success']);
  assert.match(check(prompt, 'Evals: 95% before, 93% after', dropped) ?? '', /no-false-success/);
  assert.equal(
    check(prompt, 'Evals: 95% to 93%; no-false-success drops, approved, the rule was removed', dropped),
    undefined,
  );
});
