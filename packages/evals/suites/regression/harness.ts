import { EvalCapReached } from '../../src/caps.ts';
import { runEvals } from '../../src/runner.ts';
import { addUsage, emptyUsage } from '../../src/contracts.ts';
import { regressionDriver } from './driver.ts';
import { gradeRules } from './rules.ts';

export { toEvalCase } from './define.ts';

process.env.SLACK_OUTBOUND_ENABLED ??= 'true';

const lanes = Number(process.env.EVALS_LANES ?? 4);
if (!(Number.isInteger(lanes) && lanes > 0)) throw new Error('EVALS_LANES must be a whole number above 0');
const caseLimitMs = 360_000;

const withinLimit = driver => input => {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`The case did not finish in ${caseLimitMs / 1000} seconds`)),
      caseLimitMs,
    );
  });
  return Promise.race([driver(input), limit]).finally(() => clearTimeout(timer));
};

export const retryWithoutReply = driver => async input => {
  try {
    return await driver(input);
  } catch (error) {
    if (error instanceof EvalCapReached) throw error;
    return { ...(await driver(input)), retriedAfter: error?.message ?? String(error) };
  }
};

export function baselineFrom(suite, model, caseIds, recorded) {
  const found = recorded.filter(Boolean);
  const known = Object.assign({}, ...found.map(item => item.cases));
  if (!caseIds.every(id => known[id])) return null;
  const cases = Object.fromEntries(caseIds.map(id => [id, known[id]]));
  const passed = Object.values(cases).reduce((sum, item) => sum + item.passed, 0);
  const runs = Object.values(cases).reduce((sum, item) => sum + item.total, 0);
  return {
    suite,
    model,
    score: Math.round((10000 * passed) / runs) / 100,
    runs,
    recordedAt: found.map(item => item.recordedAt).sort()[0],
    cases,
  };
}

export function regressionHarness(suite) {
  const byId = new Map(suite.cases.map(item => [item.id, item]));
  return {
    driver: retryWithoutReply(withinLimit(regressionDriver(new Map(suite.cases.map(item => [item.id, item.context]))))),
    grade(result) {
      if (result.error || !result.transcript) return;
      for (const { pass, reason } of gradeRules(byId.get(result.caseId).rules, result.transcript)) {
        result.verdicts.push({ check: { kind: 'rule' }, pass, reason });
        if (!pass) result.pass = false;
      }
    },
    close: async () => {},
  };
}

export async function runInLanes(input) {
  const outcomes = await Promise.all(
    Array.from({ length: Math.min(lanes, input.cases.length) }, (_, lane) =>
      runEvals({ ...input, cases: input.cases.filter((_, index) => index % lanes === lane) }),
    ),
  );
  const agentUsage = emptyUsage();
  const judgeUsage = emptyUsage();
  for (const outcome of outcomes) {
    addUsage(agentUsage, outcome.agentUsage);
    addUsage(judgeUsage, outcome.judgeUsage);
  }
  return {
    results: outcomes.flatMap(outcome => outcome.results),
    stopped: outcomes.find(outcome => outcome.stopped)?.stopped ?? null,
    agentUsage,
    judgeUsage,
  };
}
