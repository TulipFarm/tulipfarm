import { z } from 'zod';
import { addUsage, emptyUsage, type CaseResult, type Usage } from './contracts.ts';
import { usageCost } from './caps.ts';

export interface CaseSummary {
  caseId: string;
  model: string;
  passed: number;
  total: number;
}
export interface ModelSummary {
  model: string;
  passed: number;
  total: number;
  score: number;
  agentUsage: Usage;
  judgeUsage: Usage;
  durationMs: number;
}

const rate = (passed: number, total: number) => (total ? Math.round((10000 * passed) / total) / 100 : 0);

export function summarize(results: readonly CaseResult[]) {
  const cases = new Map<string, CaseSummary>();
  const models = new Map<string, ModelSummary>();
  for (const result of results) {
    const key = `${result.model}\u0000${result.caseId}`;
    const item = cases.get(key) ?? { caseId: result.caseId, model: result.model, passed: 0, total: 0 };
    item.total++;
    if (result.pass) item.passed++;
    cases.set(key, item);
    const model = models.get(result.model) ?? {
      model: result.model,
      passed: 0,
      total: 0,
      score: 0,
      agentUsage: emptyUsage(),
      judgeUsage: emptyUsage(),
      durationMs: 0,
    };
    model.total++;
    if (result.pass) model.passed++;
    addUsage(model.agentUsage, result.agentUsage);
    addUsage(model.judgeUsage, result.judgeUsage);
    model.durationMs += result.durationMs;
    model.score = rate(model.passed, model.total);
    models.set(result.model, model);
  }
  return { cases: [...cases.values()], models: [...models.values()] };
}

export const baselineSchema = z.strictObject({
  suite: z.string(),
  model: z.string(),
  score: z.number().min(0).max(100),
  runs: z.number().int().positive(),
  recordedAt: z.string(),
  cases: z.record(z.string(), z.strictObject({ passed: z.number().int(), total: z.number().int() })).optional(),
  source: z.string().optional(),
  acceptedDrops: z.array(z.string()).optional(),
});
export type Baseline = z.infer<typeof baselineSchema>;

export function brokenCases(baseline: Baseline | null, cases: readonly CaseSummary[]) {
  return cases
    .filter(item => {
      const before = baseline?.cases?.[item.caseId];
      return before && before.passed === before.total && item.passed * 2 < item.total;
    })
    .map(item => item.caseId);
}

export interface GateInput {
  score: number;
  baseline: Baseline | null;
  tolerance: number;
  failures: number;
}

export function gate({ score, baseline, tolerance, failures }: GateInput) {
  if (tolerance === 0 && failures > 0)
    return { pass: false, reason: `${failures} case run(s) failed and this suite has zero tolerance.` };
  if (!baseline) return { pass: true, reason: 'No baseline is recorded for this model yet.' };
  const floor = Math.max(0, baseline.score - tolerance);
  return score >= floor
    ? { pass: true, reason: `Score ${score} is within ${tolerance} points of baseline ${baseline.score}.` }
    : { pass: false, reason: `Score ${score} is below baseline ${baseline.score} minus ${tolerance} points.` };
}

type ScoredBaseline = Baseline & { cases: NonNullable<Baseline['cases']> };

export function nextBaseline(
  before: Baseline | null,
  run: ScoredBaseline,
  { tolerance, source, accepted }: { tolerance: number; source: string; accepted: readonly string[] },
): { baseline: Baseline | null; dropped: string[] } {
  const known = before?.cases ?? {};
  const share = (item: { passed: number; total: number }) => item.passed / item.total;
  const summaries = Object.entries(run.cases).map(([caseId, item]) => ({ caseId, model: run.model, ...item }));
  const failures = summaries.reduce((sum, item) => sum + item.total - item.passed, 0);
  const passes = gate({ score: run.score, baseline: before, tolerance, failures }).pass;
  const broken = brokenCases(before, summaries);
  const drops = summaries
    .filter(item => {
      const old = known[item.caseId];
      return broken.includes(item.caseId) || (!passes && old && share(item) < share(old));
    })
    .map(item => item.caseId);
  const dropped = drops.filter(id => !accepted.includes(id));
  if (dropped.length) return { baseline: null, dropped };
  if (drops.length) return { baseline: { ...run, source, acceptedDrops: drops }, dropped: [] };
  const common = Object.entries(run.cases).flatMap(([id, now]) => {
    const old = known[id];
    return old ? [{ id, now, old }] : [];
  });
  const change = common.reduce((sum, { now, old }) => sum + share(now) - share(old), 0);
  const cases =
    change < 0 ? { ...run.cases, ...Object.fromEntries(common.map(({ id, old }) => [id, old])) } : run.cases;
  const totals = Object.values(cases);
  const passed = totals.reduce((sum, item) => sum + item.passed, 0);
  const runs = totals.reduce((sum, item) => sum + item.total, 0);
  return { baseline: { ...run, score: rate(passed, runs), runs, cases, source }, dropped: [] };
}

const usd = (usage: Usage) => `$${usageCost(usage).toFixed(4)}`;
const cell = (value: string) => value.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function markdownReport(input: {
  title: string;
  results: readonly CaseResult[];
  gates?: readonly { suite: string; model: string; pass: boolean; reason: string }[];
  stopped?: string | null;
}) {
  const { cases, models } = summarize(input.results);
  const lines = [`# ${input.title}`, ''];
  if (input.stopped) lines.push(`**Stopped:** ${input.stopped}`, '');
  lines.push(
    '| Model | Pass rate | Passed | Requests | Agent cost | Judge cost | Duration |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const model of models)
    lines.push(
      `| ${cell(model.model)} | ${model.score}% | ${model.passed}/${model.total} | ${model.agentUsage.requests + model.judgeUsage.requests} | ${usd(model.agentUsage)} | ${usd(model.judgeUsage)} | ${Math.round(model.durationMs / 1000)}s |`,
    );
  if (input.gates?.length) {
    lines.push('', '| Suite | Model | Gate | Reason |', '| --- | --- | --- | --- |');
    for (const item of input.gates)
      lines.push(
        `| ${cell(item.suite)} | ${cell(item.model)} | ${item.pass ? 'pass' : 'FAIL'} | ${cell(item.reason)} |`,
      );
  }
  const failed = cases.filter(item => item.passed < item.total);
  if (failed.length) {
    lines.push('', '## Failed cases', '');
    for (const item of failed) {
      lines.push(`- **${item.caseId}** on ${item.model}: ${item.passed}/${item.total}`);
      const reasons = new Set(
        input.results
          .filter(result => result.caseId === item.caseId && result.model === item.model && !result.pass)
          .flatMap(result => (result.error ? [result.error] : result.verdicts.filter(v => !v.pass).map(v => v.reason))),
      );
      for (const reason of reasons) lines.push(`  - ${reason}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
