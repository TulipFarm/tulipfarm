import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadModelCatalog } from '@tulipfarm/config';
import { createCaps, internalCaps } from '../src/caps.ts';
import { evalCaseSchema, evalLimits } from '../src/contracts.ts';
import { baselineSchema, brokenCases, gate, markdownReport, nextBaseline, summarize } from '../src/report.ts';
import { runEvals } from '../src/runner.ts';
import { affectedSuites, changedFiles, evalJudge, evalModels, evalSource, fullSuites } from './affected.ts';
import { chatHarness, chatJudge } from './harness.ts';
import { list, selectSuites } from './index.ts';
import { requireCandidate } from './regression/candidate.ts';
import { baselineFrom, regressionHarness, runInLanes, toEvalCase } from './regression/harness.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const baselineUrl = (suite, model) => new URL(`../baselines/${suite}/${model}.json`, import.meta.url);

async function readBaseline(suite, model) {
  try {
    return baselineSchema.parse(JSON.parse(await readFile(baselineUrl(suite, model), 'utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function baselineOf(suite, model) {
  const own = await readBaseline(suite.name, model);
  if (own || !suite.baselineSuites) return own;
  const recorded = await Promise.all(suite.baselineSuites.map(name => readBaseline(name, model)));
  return baselineFrom(
    suite.name,
    model,
    suite.cases.map(item => item.id),
    recorded,
  );
}

function quietRuntimeLogs() {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) =>
    typeof chunk === 'string' && chunk.startsWith('{"level":"info"') ? true : write(chunk, ...rest);
}

async function main() {
  if (process.env.EVALS_VERBOSE !== '1') quietRuntimeLogs();
  const { values } = parseArgs({
    options: {
      'update-baselines': { type: 'boolean', default: false },
      affected: { type: 'boolean', default: false },
      full: { type: 'boolean', default: false },
      'accept-drop': { type: 'string', multiple: true, default: [] },
    },
  });
  const chosen = values.full ? fullSuites : values.affected ? affectedSuites(changedFiles(root)) : null;
  const selected = chosen?.length === 0 ? [] : selectSuites(chosen ? { EVALS_SUITES: chosen.join() } : process.env);
  if (!selected.length) {
    process.stdout.write('No eval suite is affected by this change.\n');
    return 0;
  }
  if (values['update-baselines'] && process.env.EVALS_CASES)
    throw new Error('Baselines need every case. Unset EVALS_CASES.');
  requireCandidate();
  if (values['update-baselines'] && process.env.EVALS_CANDIDATE)
    throw new Error('Baselines record the live prompts. Unset EVALS_CANDIDATE.');
  if (!process.env.TEST_ADMIN_DATABASE_URL) throw new Error('Set TEST_ADMIN_DATABASE_URL to a disposable Postgres');
  const models = list(process.env.EVALS_MODELS);
  if (!models.length) models.push(...(chosen ? evalModels : [loadModelCatalog().defaultModel.id]));
  const repeats = Number(process.env.EVALS_REPEATS ?? 3);
  if (!evalLimits.repeats.includes(repeats)) throw new Error('EVALS_REPEATS must be 1 or 3');
  const judge = chatJudge(process.env.EVALS_JUDGE_MODEL?.trim() || (chosen ? evalJudge : models[0]));
  const caps = createCaps(
    internalCaps({
      requests: Number(process.env.EVALS_MAX_REQUESTS ?? (chosen ? 3000 : 500)),
      usd: Number(process.env.EVALS_MAX_COST ?? 5),
    }),
  );
  const reportDir = new URL(
    process.env.EVALS_REPORT_DIR ? `file://${process.env.EVALS_REPORT_DIR}/` : '../../../reports/evals/',
    import.meta.url,
  );
  await mkdir(reportDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const source = evalSource(root);
  const unsaved = [];
  const gates = [];
  const allResults = [];
  let stopped = null;
  for (const suite of selected) {
    process.stdout.write(
      `\n# ${suite.name}: ${suite.cases.length} cases × ${repeats} repeats × ${models.join(', ')}\n`,
    );
    const cases = suite.cases.map(item =>
      evalCaseSchema.parse({ priorTurns: [], ...(suite.regression ? toEvalCase(item) : item) }),
    );
    const harness = suite.regression ? regressionHarness(suite) : await chatHarness(suite.harness);
    let outcome;
    try {
      outcome = await (suite.regression ? runInLanes : runEvals)({
        cases,
        models,
        repeats,
        driver: harness.driver,
        caps,
        judge,
        onResult: result => {
          harness.grade?.(result);
          process.stdout.write(
            `${result.pass ? 'pass' : 'FAIL'} ${result.model} ${result.caseId}#${result.repeat} ${Math.round(result.durationMs / 1000)}s${
              result.error ? ` error=${result.error}` : ''
            }${result.transcript?.retriedAfter ? ` retried after: ${result.transcript.retriedAfter}` : ''}${result.verdicts
              .filter(verdict => !verdict.pass)
              .map(verdict => ` [${verdict.reason}]`)
              .join('')}\n`,
          );
        },
      });
    } finally {
      await harness.close();
    }
    allResults.push(...outcome.results.map(result => ({ ...result, caseId: `${suite.name}/${result.caseId}` })));
    const summaries = summarize(outcome.results);
    for (const summary of summaries.models) {
      const cases = summaries.cases.filter(item => item.model === summary.model);
      const baseline = await baselineOf(suite, summary.model);
      const verdict = gate({
        score: summary.score,
        baseline,
        tolerance: suite.tolerance,
        failures: summary.total - summary.passed,
      });
      const broken = brokenCases(baseline, cases);
      gates.push({
        suite: suite.name,
        model: summary.model,
        pass: verdict.pass && !broken.length,
        reason: broken.length ? `${verdict.reason} Broken since the baseline: ${broken.join(', ')}.` : verdict.reason,
      });
      const silent = outcome.results.filter(result => result.error && result.model === summary.model);
      if (values['update-baselines'] && suite.regression && silent.length)
        process.stdout.write(
          `Baseline not saved for ${suite.name} on ${summary.model}: ${silent.length} runs gave no reply (${[...new Set(silent.map(result => result.caseId))].join(', ')}).\n`,
        );
      else if (values['update-baselines'] && !outcome.stopped) {
        await mkdir(new URL('.', baselineUrl(suite.name, summary.model)), { recursive: true });
        const recorded = {
          suite: suite.name,
          model: summary.model,
          score: summary.score,
          runs: summary.total,
          recordedAt: new Date().toISOString().slice(0, 10),
        };
        const next = suite.regression
          ? nextBaseline(
              baseline,
              {
                ...recorded,
                cases: Object.fromEntries(cases.map(({ caseId, passed, total }) => [caseId, { passed, total }])),
              },
              { tolerance: suite.tolerance, source, accepted: values['accept-drop'] },
            )
          : { baseline: recorded, dropped: [] };
        if (next.baseline)
          await writeFile(baselineUrl(suite.name, summary.model), `${JSON.stringify(next.baseline, null, 2)}\n`);
        else unsaved.push(`${suite.name} on ${summary.model}: ${next.dropped.join(', ')}`);
      }
    }
    await writeFile(
      new URL(`${stamp}-${suite.name}.json`, reportDir),
      `${JSON.stringify({ suite: suite.name, models, repeats, stopped: outcome.stopped, ...outcome }, null, 2)}\n`,
    );
    if (outcome.stopped) {
      stopped = outcome.stopped.reason === 'cap' ? outcome.stopped.message : 'Cancelled';
      break;
    }
  }
  const markdown = markdownReport({ title: 'Agent evals', results: allResults, gates, stopped });
  await writeFile(new URL(`${stamp}.md`, reportDir), markdown);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown);
  process.stdout.write(`\n${markdown}`);
  if (unsaved.length)
    process.stdout.write(
      `\nBaseline not saved, because these cases got worse:\n${unsaved.map(item => `- ${item}\n`).join('')}Fix them, or get approval for the drop and pass --accept-drop <case>.\n`,
    );
  if (values['update-baselines'] && stopped)
    process.stdout.write('Baselines were not updated for the stopped suite.\n');
  return stopped || gates.some(item => !item.pass) ? 1 : 0;
}

if (import.meta.main)
  main().then(
    code => process.exit(code),
    error => {
      process.stderr.write(`${error?.stack ?? error}\n`);
      process.exit(1);
    },
  );
