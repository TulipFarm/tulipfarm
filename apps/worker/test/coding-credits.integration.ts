import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { registerExtension } from '@tulipfarm/extensions';
import { fixture } from '../../../packages/integrations/test/fixture.ts';

Object.assign(process.env, {
  ANTHROPIC_API_KEY: 'deployment-key',
  INTEGRATION_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
  INTEGRATION_CREDENTIAL_KEY_ID: 'test',
  MODEL_CATALOG: JSON.stringify({
    version: 1,
    models: [
      {
        id: 'coder',
        name: 'coder',
        vendor: 'anthropic',
        default: true,
        routes: [{ provider: 'anthropic', model: 'coder-1' }],
        limits: { maxInputTokens: 100000, maxOutputTokens: 10000 },
        pricing: [{ usdPerMillionTokens: { input: 1, output: 2, cacheRead: 0.5, cacheWrite5m: 3, cacheWrite1h: 4 } }],
      },
    ],
  }),
});
delete process.env.MODEL_CATALOG_FILE;

const { runCodingJob } = await import('@tulipfarm/agents/coding-runs');
const { runAppHarnessTurn } = await import('@tulipfarm/agents/app-coding-harness');
const { creditUnitsForProviderCost } = await import('@tulipfarm/workspace-storage/credits');
const { codingRunServices } = await import('../src/coding-runs.ts');

const profile = {
  id: 'small',
  template: 'pi',
  resources: { kind: 'dedicated', cpuMillis: 1000, memoryMiB: 1024, workspaceMiB: 1024 },
};
const configuration = {
  mode: 'extension',
  policyRevision: 'a'.repeat(64),
  policy: {
    version: 1,
    baseRevision: 'b'.repeat(64),
    defaultProfile: 'small',
    profiles: [profile],
    network: 'public-only',
    idleTimeoutSeconds: 300,
    limits: { jobTimeoutSeconds: 3600, stopGraceSeconds: 1 },
  },
};

const usage = { input: 1000, output: 100, cacheRead: 2000, cacheWrite: 300, cacheWrite1h: 100, cost: { total: 9 } };
const assistant = {
  type: 'message_end',
  message: { role: 'assistant', model: 'coder-1', usage, content: [{ type: 'text', text: 'Done\u2028now' }] },
};
const callPicoUsd = 1000n * 1_000_000n + 100n * 2_000_000n + 2000n * 500_000n + 200n * 3_000_000n + 100n * 4_000_000n;
const events = {
  start: [
    { type: 'message_end', message: { role: 'user', content: 'hi' } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Do' }, usage },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ne' }, usage },
    assistant,
    { ...assistant, type: 'turn_end' },
  ],
  finish: [
    { type: 'compaction_end', result: { summary: 's', usage } },
    { type: 'agent_end', messages: [assistant.message] },
  ],
};
const lines = items => items.map(item => `'${JSON.stringify(item)}'`).join(' ');

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'coding-credits-'));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const seed = join(root, 'seed');
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'package.json'), '{}\n');
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'seed');
  git(root, 'clone', '-q', '--bare', seed, join(root, 'octo', 'app.git'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const tool = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  tool('timeout', 'shift 2; exec "$@"');
  tool(
    'pi',
    `cat >/dev/null
printf '%s\\n' ${lines(events.start)}
case "$PI_MODE" in
  fail) exit 1 ;;
  timeout) exit 124 ;;
  hang) sleep 60 ;;
esac
echo built >> built.txt
printf '%s\\n' ${lines(events.finish)}`,
  );

  let mode = 'complete';
  let started = 0;
  let child;
  let state;
  let output;
  const stop = next => {
    if (state?.state !== 'running') return;
    state = { state: next };
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
  };
  const backend = {
    descriptor: { capabilities: { secrets: true }, profiles: [profile], templates: ['pi'] },
    prepare: async () => ({ state: 'ready' }),
    inspect: async () => ({ state: 'ready' }),
    async startJob({ command }) {
      started++;
      state = { state: 'running' };
      const chunks = [];
      output = chunks;
      const work = mkdtempSync(join(root, 'work-'));
      child = spawn(
        command.program,
        ['-c', ...command.args.slice(1)].map(arg => arg.replaceAll('/workspace/app', join(work, 'app'))),
        {
          cwd: work,
          detached: true,
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            HOME: root,
            PI_MODE: mode,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: `url.${root}/.insteadOf`,
            GIT_CONFIG_VALUE_0: 'https://github.com/',
          },
        },
      );
      for (const stream of ['stdout', 'stderr'])
        child[stream].on('data', data =>
          chunks.push({ kind: 'chunk', sequence: chunks.length + 1, stream, data: data.toString('base64') }),
        );
      child.on('close', exitCode => {
        chunks.push({ kind: 'end', sequence: chunks.length + 1 });
        if (output === chunks && state.state === 'running') state = { state: 'completed', exitCode };
      });
      return state;
    },
    inspectJob: async () => state,
    async *readOutput({ after }) {
      yield* output.slice(after, after + 64);
    },
    stopJob: async () => (stop('cancelled'), state),
    async *readFile() {},
    writeFile: async () => {},
    async destroy() {
      stop('cancelled');
      return { state: 'absent' };
    },
  };
  return {
    backend,
    started: () => started,
    sawUsage: () => output?.some(item => item.kind === 'chunk' && Buffer.from(item.data, 'base64').includes('_USAGE ')),
    use: value => (mode = value),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

test(
  'coding on the deployment key is charged once per model call, however the run ends',
  { timeout: 300000 },
  async () => {
    let balance = 10n ** 18n;
    await registerExtension(
      {
        name: 'balance-gate',
        register(slots) {
          slots.creditGate({
            available: async () => balance,
            async debit(_tx, units) {
              balance -= units;
            },
          });
        },
      },
      { app: 'worker', env: {} },
    );
    const db = await fixture();
    const box = sandbox();
    try {
      const services = codingRunServices(db.runtime);
      const plan = await services.piPlan(db.workspaceId, db.member.membershipId, 'coder');
      assert.equal(plan.piRoute.model, 'coder-1');
      const meterFor = (flowId, overrides = {}) =>
        services.meter({
          workspaceId: db.workspaceId,
          membershipId: db.member.membershipId,
          flow: { kind: 'flow', id: flowId },
          plan: { ...plan, ...overrides },
          model: 'coder',
        });
      const run = (meter, signal) =>
        runCodingJob(
          box.backend,
          configuration,
          {
            workspaceId: db.workspaceId,
            areaId: randomUUID(),
            repository: 'octo/app',
            task: 'build it',
            branch: null,
            agent: 'pi',
            model: 'coder',
            meter,
            planToken: 'deployment-key',
            githubToken: 'gho_test',
          },
          signal,
        );
      const ledger = async flowId =>
        (
          await db.owner.query(
            `SELECT c.id, c.charged::text, c.provider_pico_usd::text AS cost, m.activity, m.membership_id,
                  m.input_tokens::int AS input, m.output_tokens::int AS output, m.paid_by
           FROM ${db.table('tf_credit_usage')} c JOIN ${db.table('tf_model_usage')} m ON m.id=c.id
           WHERE c.flow_id=$1 ORDER BY c.id`,
            [flowId],
          )
        ).rows;
      const assertCharged = async (flowId, calls, before) => {
        const rows = await ledger(flowId);
        assert.equal(rows.length, calls);
        for (const row of rows) {
          assert.equal(row.cost, callPicoUsd.toString());
          assert.equal(row.activity, 'coding');
          assert.equal(row.paid_by, 'credits');
          assert.equal(row.membership_id, db.member.membershipId);
          assert.equal(row.input, 3300);
          assert.equal(row.output, 100);
        }
        const charged = rows.reduce((sum, row) => sum + BigInt(row.charged), 0n);
        assert.equal(charged, creditUnitsForProviderCost(callPicoUsd * BigInt(calls)));
        assert.equal(before - balance, charged);
      };

      for (const [mode, status, calls] of [
        ['complete', 'completed', 2],
        ['fail', 'failed', 1],
        ['timeout', 'timed-out', 1],
      ]) {
        box.use(mode);
        const flowId = randomUUID();
        const before = balance;
        const result = await run(meterFor(flowId));
        assert.equal(result.status, status, JSON.stringify(result));
        await assertCharged(flowId, calls, before);
      }

      box.use('complete');
      const defaultFlow = randomUUID();
      const beforeDefault = balance;
      assert.equal((await run(meterFor(defaultFlow, { piRoute: undefined }))).status, 'completed');
      await assertCharged(defaultFlow, 2, beforeDefault);

      box.use('hang');
      const cancelledFlow = randomUUID();
      const beforeCancel = balance;
      const stop = new AbortController();
      const cancelled = run(meterFor(cancelledFlow), stop.signal);
      const watch = setInterval(() => box.sawUsage() && stop.abort(), 50);
      await assert.rejects(cancelled);
      clearInterval(watch);
      await assertCharged(cancelledFlow, 1, beforeCancel);

      box.use('complete');
      const replayFlow = randomUUID();
      const beforeReplay = balance;
      const meter = meterFor(replayFlow);
      let lost = true;
      const lossy = {
        admit: meter.admit,
        async record(calls) {
          await meter.record(calls);
          if (lost) {
            lost = false;
            throw new Error('response-lost');
          }
        },
      };
      assert.equal((await run(lossy)).status, 'completed');
      assert.equal(lost, false);
      await assertCharged(replayFlow, 2, beforeReplay);

      const ownFlow = randomUUID();
      const beforeOwn = balance;
      const own = meterFor(ownFlow, { connectionId: randomUUID() });
      assert.equal(own, null);
      assert.equal((await run(own)).status, 'completed');
      await assertCharged(ownFlow, 0, beforeOwn);

      const appFlow = randomUUID();
      const beforeApp = balance;
      const app = await runAppHarnessTurn(box.backend, {
        workspaceId: db.workspaceId,
        appId: randomUUID(),
        appName: 'Orders',
        visibility: 'private',
        harness: 'pi',
        prompt: 'build it',
        configuration,
        meter: meterFor(appFlow),
      });
      assert.equal(app.usage.inputTokens, 2000, JSON.stringify(app));
      assert.match(app.summary, /Done/);
      await assertCharged(appFlow, 2, beforeApp);

      balance = 1n;
      const lastFlow = randomUUID();
      assert.equal((await run(meterFor(lastFlow))).status, 'completed');
      await assertCharged(lastFlow, 2, 1n);
      assert.ok(balance < 0n);

      const started = box.started();
      const refused = await run(meterFor(randomUUID()));
      assert.equal(refused.status, 'failed');
      assert.match(refused.message, /out of credits/);
      assert.equal(box.started(), started);
    } finally {
      box.remove();
      await db.close();
    }
  },
);
