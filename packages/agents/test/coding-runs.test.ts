import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatExecution } from '../src/chat-execution.ts';
import {
  codingPlanSecret,
  codingRunCallSchema,
  codingRunDigest,
  codingRunScript,
  copilotTokenPrefix,
  createCodingRuns,
  planRequiredMessage,
  resolveCodingModel,
  runCodingJob,
  truncateCodingMessage,
} from '../src/coding-runs.ts';
import { discoverToolNames } from '../src/tools.ts';

const profile = { id: 'small', resources: { kind: 'limited', cpuMillis: 1000, memoryMiB: 512, diskBytes: 1048576 } };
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
const descriptor = {
  capabilities: { secrets: true },
  templates: ['claude-code', 'codex', 'copilot'],
};
const planToken = 'plan-token-real-value';
const githubToken = 'gho_github-real-value';
const actor = { kind: 'human', userId: randomUUID(), membershipId: randomUUID() };
const context = () => ({
  workspaceId: randomUUID(),
  actor,
  conversationId: randomUUID(),
  turnId: randomUUID(),
  generation: 1,
  callId: randomUUID(),
});
const call = { tool: 'coding.run', repository: 'octo/app', task: 'Fix the failing test', agent: 'claude-code' };

test('completion policy cannot widen an approved coding job or report shipping at PR creation', async () => {
  const open = { ...call, pullRequest: true };
  const owner = randomUUID();
  assert.equal(codingRunDigest(open, owner), codingRunDigest({ ...open, completion: 'open' }, owner));
  assert.equal(codingRunCallSchema.safeParse({ ...call, completion: 'merge' }).success, false);
  for (const completion of ['ready', 'merge']) {
    const request = codingRunCallSchema.parse({ ...open, completion });
    assert.notEqual(codingRunDigest(request, owner), codingRunDigest(open, owner));
    const { backend } = fakeBackend({ stdout: summary({ base: 'main', pushed: true }) });
    const fake = fakeServices({
      pullRequest: {
        preparePush: async () => ({ ok: true }),
        openPullRequest: async () => ({
          ok: true,
          number: 42,
          url: 'https://github.com/octo/app/pull/42',
          headSha: 'a'.repeat(40),
          repositoryId: 1,
          pullRequestId: 7,
        }),
      },
    });
    const result = await approvedRun(backend, fake, request);
    assert.equal(fake.proposals[0].completion, completion);
    assert.equal(result.status, 'waiting-for-pull-request');
    const changed = await createCodingRuns(backend, configuration, fake.services).execute(randomUUID(), {
      ...fake.proposals[0],
      completion: 'open',
    });
    assert.equal(changed.status, 'plan-changed');
  }
});

function fakeBackend({ stdout = '', finish = { state: 'completed', exitCode: 0 }, templates } = {}) {
  const calls = [];
  const data = Buffer.from(stdout).toString('base64');
  return {
    calls,
    backend: {
      descriptor: { ...descriptor, ...(templates ? { templates } : {}) },
      prepare: async input => (calls.push(['prepare', input]), { state: 'ready' }),
      inspect: async () => ({ state: 'ready' }),
      startJob: async input => (calls.push(['startJob', input]), { state: 'running' }),
      inspectJob: async () => finish,
      async *readOutput(input) {
        if (input.after === 0 && stdout) yield { kind: 'chunk', sequence: 1, stream: 'stdout', data };
        yield { kind: 'end', sequence: 2 };
      },
      destroy: async input => (calls.push(['destroy', input]), { state: 'stopped' }),
    },
  };
}
function fakeServices(overrides = {}) {
  const proposals = [];
  return {
    proposals,
    services: {
      hasPlan: async () => true,
      plan: async () => ({ connectionId: randomUUID(), ownerMembershipId: actor.membershipId, token: planToken }),
      github: async () => ({ token: githubToken, login: 'octocat' }),
      propose: async (_workspaceId, run) => void proposals.push(run),
      ...overrides,
    },
  };
}
async function approvedRun(backend, fake, call, at = context()) {
  const runs = createCodingRuns(backend, configuration, fake.services);
  const waiting = await runs.run(at, call);
  assert.deepEqual(waiting, { provider: 'coding-run', kind: 'waiting', runId: at.callId });
  return runs.execute(at.workspaceId, fake.proposals.at(-1));
}
const summary = value =>
  `TULIPFARM_CODING_RUN ${JSON.stringify({ stage: 'done', exitCode: 0, message: 'Fixed it.', files: ['src/a.ts'], diff: 'diff --git a/src/a.ts b/src/a.ts\n', diffTruncated: false, log: '', ...value })}\n`;

test('An approved run starts the agent template with held secrets, never the tokens themselves', async () => {
  const { backend, calls } = fakeBackend({ stdout: summary({}) });
  const fake = fakeServices();
  const result = await approvedRun(backend, fake, call);
  assert.equal(result.status, 'completed');
  assert.equal(result.message, 'Fixed it.');
  assert.deepEqual(result.files, ['src/a.ts']);
  assert.equal(fake.proposals.length, 1);
  assert.equal(fake.proposals[0].repository, 'octo/app');
  assert.equal(fake.proposals[0].planOwnerMembershipId, actor.membershipId);
  assert.match(fake.proposals[0].digest, /^[a-f0-9]{64}$/);
  const [, prepared] = calls.find(([name]) => name === 'prepare');
  assert.equal(prepared.profile.template, 'claude-code');
  assert.deepEqual(
    prepared.secrets.map(({ name, env, hosts, header, format }) => ({ name, env, hosts, header, format })),
    [
      { name: 'git', env: undefined, hosts: ['github.com'], header: 'Authorization', format: 'Basic {value}' },
      {
        name: 'plan',
        env: 'CLAUDE_CODE_OAUTH_TOKEN',
        hosts: ['api.anthropic.com'],
        header: 'Authorization',
        format: 'Bearer {value}',
      },
    ],
  );
  assert.equal(prepared.secrets[1].value, planToken);
  assert.equal(Buffer.from(prepared.secrets[0].value, 'base64').toString(), `x-access-token:${githubToken}`);
  const [, started] = calls.find(([name]) => name === 'startJob');
  const job = JSON.stringify(started);
  for (const secret of [planToken, githubToken, prepared.secrets[0].value]) assert.equal(job.includes(secret), false);
  assert.equal(started.command.program, 'bash');
  assert.equal(started.command.args[3], 'octo/app');
  assert.match(started.command.args[4], /install missing.*sandbox/i);
  assert.match(started.command.args[4], /retry the original command once/i);
  assert.ok(started.command.args[4].endsWith('\n\nFix the failing test'));
  assert.deepEqual(started.command.args.slice(5, 7), ['', 'claude-code']);
  assert.equal(calls.at(-1)[0], 'destroy');
});

test('Each agent gets its own plan secret', async () => {
  for (const [agent, env, hosts] of [
    ['codex', 'CODEX_API_KEY', ['api.openai.com']],
    ['copilot', 'COPILOT_GITHUB_TOKEN', ['api.github.com', 'api.githubcopilot.com', '*.githubcopilot.com']],
  ]) {
    const { backend, calls } = fakeBackend({ stdout: summary({}) });
    await approvedRun(backend, fakeServices(), { ...call, agent });
    const [, prepared] = calls.find(([name]) => name === 'prepare');
    assert.equal(prepared.profile.template, agent);
    assert.equal(prepared.secrets[1].env, env);
    assert.deepEqual(prepared.secrets[1].hosts, hosts);
  }
});

test('Without an eligible plan the member is told to connect one, and nothing runs', async () => {
  const { backend, calls } = fakeBackend();
  const { services, proposals } = fakeServices({ plan: async () => null });
  for (const [agent, message] of [
    ['claude-code', 'Connect your Claude plan in Settings → Models and turn on Use for coding to use Claude Code.'],
    ['codex', 'Connect your ChatGPT plan in Settings → Models and turn on Use for coding to use Codex.'],
    ['copilot', 'Connect your GitHub Copilot plan in Settings → Models and turn on Use for coding to use Copilot CLI.'],
  ]) {
    assert.equal(planRequiredMessage(agent), message);
    assert.deepEqual(await createCodingRuns(backend, configuration, services).run(context(), { ...call, agent }), {
      status: 'plan-required',
      message,
    });
  }
  assert.equal(proposals.length, 0);
  assert.equal(calls.length, 0);
});

test('Asking only records the run for approval; nothing starts until it is executed', async () => {
  const { backend, calls } = fakeBackend();
  const fake = fakeServices();
  const at = context();
  await createCodingRuns(backend, configuration, fake.services).run(at, { ...call, branch: 'main' });
  assert.equal(calls.length, 0);
  assert.deepEqual(
    { ...fake.proposals[0], digest: undefined },
    {
      id: at.callId,
      actor,
      conversationId: at.conversationId,
      turnId: at.turnId,
      generation: 1,
      repository: 'octo/app',
      branch: 'main',
      agent: 'claude-code',
      model: null,
      task: 'Fix the failing test',
      planOwnerMembershipId: actor.membershipId,
      githubLogin: 'octocat',
      pullRequest: false,
      title: null,
      digest: undefined,
    },
  );
});

test('An approved run does not start when the plan behind it changed', async () => {
  const { backend, calls } = fakeBackend({ stdout: summary({}) });
  const fake = fakeServices();
  const runs = createCodingRuns(backend, configuration, fake.services);
  const at = context();
  await runs.run(at, call);
  const changed = createCodingRuns(backend, configuration, {
    ...fake.services,
    plan: async () => ({ connectionId: randomUUID(), ownerMembershipId: randomUUID(), token: planToken }),
  });
  const result = await changed.execute(at.workspaceId, fake.proposals[0]);
  assert.equal(result.status, 'plan-changed');
  assert.equal(calls.length, 0);
});

test('A member without a GitHub account on for coding is asked to turn one on before the machine starts', async () => {
  const { backend, calls } = fakeBackend();
  const { services, proposals } = fakeServices({ github: async () => null });
  const result = await createCodingRuns(backend, configuration, services).run(context(), call);
  assert.equal(result.status, 'github-account-required');
  assert.match(result.instruction, /Use for coding/);
  assert.equal(proposals.length, 0);
  assert.equal(calls.length, 0);
});

test('The tool is offered only with agent templates and a plan', async () => {
  const runs = (backend, overrides) => createCodingRuns(backend, configuration, fakeServices(overrides).services);
  const workspaceId = randomUUID();
  assert.equal(await runs(fakeBackend().backend).offered(workspaceId, actor.membershipId), true);
  assert.equal(
    await runs(fakeBackend().backend, { hasPlan: async () => false }).offered(workspaceId, actor.membershipId),
    false,
  );
  assert.equal(await runs(fakeBackend({ templates: [] }).backend).offered(workspaceId, actor.membershipId), false);
  const plain = fakeBackend().backend;
  plain.descriptor = { capabilities: {} };
  assert.equal(await runs(plain).offered(workspaceId, actor.membershipId), false);
  const onlyCodex = fakeBackend({ templates: ['codex'] }).backend;
  const asked = [];
  const offered = await runs(onlyCodex, { hasPlan: async (_w, _m, provider) => (asked.push(provider), false) }).offered(
    workspaceId,
    actor.membershipId,
  );
  assert.equal(offered, false);
  assert.deepEqual(asked, ['chatgpt']);
  await assert.rejects(runs(onlyCodex).run(context(), call), /coding-run-unavailable/);
});

test('Chat lists coding.run only when the reply offers it', () => {
  assert.equal(discoverToolNames({ kind: 'chat' }).includes('coding.run'), false);
  assert.equal(discoverToolNames({ kind: 'chat', codingRuns: true }).includes('coding.run'), true);
  assert.equal(discoverToolNames({ kind: 'agent', tools: ['coding.run'] }).includes('coding.run'), false);
});

test('A failed or timed-out machine is still destroyed', async () => {
  const failing = fakeBackend();
  failing.backend.startJob = async () => {
    throw new Error('backend-down');
  };
  await assert.rejects(approvedRun(failing.backend, fakeServices(), call), /backend-down/);
  assert.equal(failing.calls.at(-1)[0], 'destroy');

  const slow = fakeBackend({ finish: { state: 'timed-out' } });
  const result = await approvedRun(slow.backend, fakeServices(), call);
  assert.equal(result.status, 'timed-out');
  assert.equal(slow.calls.at(-1)[0], 'destroy');
});

test('Coding runs get their own 30-minute limit while chat runs get 5 minutes', async () => {
  const shipped = {
    ...configuration,
    policy: { ...configuration.policy, limits: { ...configuration.policy.limits, jobTimeoutSeconds: 60 } },
  };
  const minutes = deadline => (Date.parse(deadline) - Date.now()) / 60000;
  const coding = fakeBackend({ stdout: summary({}) });
  const fake = fakeServices();
  const at = context();
  const runs = createCodingRuns(coding.backend, shipped, fake.services);
  await runs.run(at, call);
  await runs.execute(at.workspaceId, fake.proposals[0]);
  const [, codingJob] = coding.calls.find(([name]) => name === 'startJob');
  assert.ok(minutes(codingJob.deadline) > 29.9 && minutes(codingJob.deadline) <= 30, codingJob.deadline);
  assert.equal(codingJob.command.args.at(-2), '1500');
  assert.equal(codingJob.command.args.at(-1), '');

  const ordinary = fakeBackend({ stdout: 'ok' });
  await createChatExecution(
    ordinary.backend,
    shipped,
  )({ workspaceId: randomUUID(), conversationId: randomUUID(), language: 'bash', code: 'true' });
  const [, ordinaryJob] = ordinary.calls.find(([name]) => name === 'startJob');
  assert.ok(minutes(ordinaryJob.deadline) > 4.98 && minutes(ordinaryJob.deadline) <= 5, ordinaryJob.deadline);
});

test('Plan model family ids unwrap to provider CLI model ids for coding agents', async () => {
  assert.equal(resolveCodingModel('copilot', 'copilot-gemini-4-neon'), 'gemini-4-neon');
  assert.equal(resolveCodingModel('copilot', 'copilot-claude-sonnet-4--6'), 'claude-sonnet-4.6');
  assert.equal(resolveCodingModel('claude-code', 'claude-plan-claude-sonnet-5'), 'claude-sonnet-5');
  assert.equal(resolveCodingModel('codex', 'chatgpt-gpt-6--1-sol'), 'gpt-6.1-sol');
  assert.equal(resolveCodingModel('copilot', 'gemini-4-neon'), 'gemini-4-neon');
  assert.equal(resolveCodingModel('copilot', 'claude-plan-claude-sonnet-5'), 'claude-plan-claude-sonnet-5');
  assert.equal(resolveCodingModel('copilot', undefined), '');

  const { backend, calls } = fakeBackend({ stdout: summary({}) });
  const fake = fakeServices();
  await approvedRun(backend, fake, { ...call, agent: 'copilot', model: 'copilot-gemini-4-neon' });
  const [, started] = calls.find(([name]) => name === 'startJob');
  assert.equal(started.command.args.at(-1), 'gemini-4-neon');
});

test('Copilot coding runs split the GitHub token prefix so placeholder env vars pass CLI validation', async () => {
  assert.equal(copilotTokenPrefix('gho_abc'), 'gho_');
  assert.equal(copilotTokenPrefix('ghu_abc'), 'ghu_');
  assert.equal(copilotTokenPrefix('github_pat_abc'), 'github_pat_');
  assert.equal(copilotTokenPrefix('plain-token'), '');

  const { backend, calls } = fakeBackend({ stdout: summary({}) });
  const fake = fakeServices({
    plan: async () => ({ connectionId: randomUUID(), ownerMembershipId: actor.membershipId, token: 'gho_real-secret' }),
  });
  await approvedRun(backend, fake, { ...call, agent: 'copilot' });
  const [, prepared] = calls.find(([name]) => name === 'prepare');
  assert.equal(prepared.secrets[1].value, 'real-secret');
  const [, started] = calls.find(([name]) => name === 'startJob');
  assert.equal(JSON.stringify(started).includes('real-secret'), false);
  assert.match(started.command.args[1], /COPILOT_GITHUB_TOKEN='gho_'"\$COPILOT_GITHUB_TOKEN"/);
});

test('Copilot coding run script passes --output-format json, --silent, and --allow-all', () => {
  const script = codingRunScript('copilot');
  assert.match(script, /copilot "\$\{m\[@\]\}" --prompt="\$task" --output-format json --silent --allow-all >/);
  assert.equal(script.includes('--allow-all-tools'), false);
});

test('Copilot run script extracts only the final assistant.message from JSONL output', t => {
  const root = mkdtempSync(join(import.meta.dirname, '.coding-run-copilot-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
  const origin = join(root, 'octo', 'app.git');
  const seed = join(root, 'seed');
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'seed');
  git(root, 'clone', '-q', '--bare', seed, origin);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const tool = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  tool(
    'copilot',
    `echo two >> a.txt
printf '%s\\n' '{"type":"assistant.message","data":{"content":"Checking README first.","phase":"commentary"}}'
printf '%s\\n' '{"type":"assistant.message","data":{"content":"Edits are in.","phase":"commentary"}}'
printf '%s\\n' '{"type":"assistant.message","data":{"content":"Adds TulipFarm to README.md.","phase":"final_answer"}}'
printf '%s\\n' '{"type":"result","exitCode":0}'`,
  );
  tool('timeout', 'shift 2; exec "$@"');
  const work = join(root, 'work');
  mkdirSync(work);
  const output = spawnSync(
    'bash',
    ['-c', codingRunScript('copilot'), 'coding-run', 'octo/app', 'update readme', '', 'copilot', '60', ''],
    {
      cwd: work,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${root}/.insteadOf`,
        GIT_CONFIG_VALUE_0: 'https://github.com/',
      },
    },
  );
  assert.equal(output.status, 0, output.stderr);
  const line = output.stdout.split('\n').find(item => item.startsWith('TULIPFARM_CODING_RUN '));
  const result = JSON.parse(line.slice('TULIPFARM_CODING_RUN '.length));
  assert.equal(result.message, 'Adds TulipFarm to README.md.');
});

test('An agent stopped by its own time limit reports timed-out with the work so far', async () => {
  const { backend } = fakeBackend({ stdout: summary({ exitCode: 124, log: 'Terminated' }) });
  const result = await approvedRun(backend, fakeServices(), call);
  assert.equal(result.status, 'timed-out');
  assert.deepEqual(result.files, ['src/a.ts']);
});

test('Only a 16 KiB slice of the diff is shown; the whole diff is kept for the chat file', async () => {
  const diff = 'x'.repeat(20000);
  const { backend } = fakeBackend({ stdout: summary({ diff }) });
  const result = await approvedRun(backend, fakeServices(), call);
  assert.equal(result.diff.length, 16 * 1024);
  assert.equal(result.diffTruncated, true);
  assert.equal(result.fullDiff, diff);
});

test('An approved chat coding run with pullRequest true pushes a branch and opens a pull request', async () => {
  const { backend, calls } = fakeBackend({ stdout: summary({ base: 'main', pushed: true }) });
  const opened = [];
  const fake = fakeServices({
    pullRequest: {
      preparePush: async () => ({ ok: true, fork: { fullName: 'octocat/app', owner: 'octocat' } }),
      openPullRequest: async input => {
        opened.push(input);
        return {
          ok: true,
          number: 42,
          url: 'https://github.com/octo/app/pull/42',
          headSha: 'a'.repeat(40),
          repositoryId: 1,
          pullRequestId: 7,
        };
      },
    },
  });
  const at = context();
  const result = await approvedRun(backend, fake, { ...call, pullRequest: true, title: 'Fix test suite' }, at);
  const expectedBranch = `tulipfarm/claude-code-${at.callId.slice(0, 8)}`;
  assert.equal(result.status, 'completed');
  assert.equal(result.branch, expectedBranch);
  assert.deepEqual(result.pullRequest, {
    number: 42,
    url: 'https://github.com/octo/app/pull/42',
    headSha: 'a'.repeat(40),
    repositoryId: 1,
    pullRequestId: 7,
  });
  assert.equal(fake.proposals[0].pullRequest, true);
  assert.equal(fake.proposals[0].title, 'Fix test suite');
  const [, started] = calls.find(([name]) => name === 'startJob');
  assert.equal(started.command.args[9], expectedBranch);
  assert.equal(
    started.command.args[12],
    'Fix test suite\n\nCo-authored-by: TulipFarm <346931170+tulipfarm-app[bot]@users.noreply.github.com>',
  );
  assert.equal(started.command.args[13], 'octocat/app');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].base, 'main');
  assert.equal(opened[0].forkOwner, 'octocat');
  assert.equal(opened[0].title, 'Fix test suite');
});

test('a successful sandbox exit without a push or base cannot fulfill a requested pull request', async () => {
  for (const missing of [
    { base: 'main', pushed: false },
    { base: '', pushed: true },
  ]) {
    const { backend } = fakeBackend({ stdout: summary({ ...missing, files: [], diff: '', message: 'Done' }) });
    const fake = fakeServices({
      pullRequest: {
        preparePush: async () => ({ ok: true }),
        openPullRequest: async () => assert.fail('cannot open without a push and base'),
      },
    });
    const result = await approvedRun(backend, fake, { ...call, pullRequest: true });
    assert.equal(result.status, 'pull-request-failed');
    assert.equal(result.pullRequest, null);
    assert.match(result.message, /No pull request was opened/);
  }
});

test('An approved chat coding run surfaces fork and pull request failures clearly', async () => {
  const { backend: b1 } = fakeBackend({ stdout: summary({ base: 'main', pushed: true }) });
  const forkFail = await approvedRun(
    b1,
    fakeServices({
      pullRequest: {
        preparePush: async () => ({ ok: false, message: 'Could not fork octo/app (GitHub 403).' }),
        openPullRequest: async () => ({ ok: true, number: 1, url: 'https://github.com/octo/app/pull/1' }),
      },
    }),
    { ...call, pullRequest: true },
  );
  assert.equal(forkFail.status, 'push-failed');
  assert.match(forkFail.message, /Could not fork/);

  const { backend: b2 } = fakeBackend({ stdout: summary({ base: 'main', pushed: true }) });
  const prFail = await approvedRun(
    b2,
    fakeServices({
      pullRequest: {
        preparePush: async () => ({ ok: true }),
        openPullRequest: async () => ({ ok: false, message: 'Could not open a pull request on octo/app.' }),
      },
    }),
    { ...call, pullRequest: true },
  );
  assert.equal(prFail.status, 'pull-request-failed');
  assert.equal(prFail.pullRequest, null);
  assert.match(prFail.message, /Could not open a pull request/);
});

test('Calls reject unsafe repositories and branches', () => {
  const parse = value => codingRunCallSchema.safeParse({ ...call, ...value }).success;
  assert.equal(parse({}), true);
  assert.equal(parse({ branch: 'feature/x-1' }), true);
  for (const repository of ['octo', 'octo/..', '-x/app', 'octo/app/extra', 'https://github.com/octo/app'])
    assert.equal(parse({ repository }), false, repository);
  for (const branch of ['--upload-pack=x', 'a..b', 'a b', '/x', 'x.lock'])
    assert.equal(parse({ branch }), false, branch);
  assert.equal(parse({ agent: 'gemini' }), false);
  for (const model of ['gemini-4-neon', 'claude-sonnet-4-6', 'openai/gpt-5.3-codex', 'o4-mini:high'])
    assert.equal(parse({ model }), true, model);
  for (const model of ['', '-bad', '--model=x', 'has space', 'a;rm']) assert.equal(parse({ model }), false, model);
  assert.equal(parse({ pullRequest: true, title: 'Add TulipFarm listing' }), true);
  assert.equal(parse({ pullRequest: true, title: '   ' }), false);
  assert.match(codingRunScript('claude-code'), /pushRepo=\$\{11\}/);
  assert.match(codingRunScript('claude-code'), /target="https:\/\/github\.com\/\$pushRepo\.git"/);
});

function scriptFixture(t, branch = '') {
  const root = mkdtempSync(join(import.meta.dirname, '.coding-run-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
  const origin = join(root, 'octo', 'app.git');
  const seed = join(root, 'seed');
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'seed');
  git(root, 'clone', '-q', '--bare', seed, origin);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const tool = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  tool(
    'claude',
    `task=$(cat); echo two >> a.txt; echo new > b.txt; printf '{"type":"result","result":%s}' "$(node -e 'console.log(JSON.stringify(process.argv[1]))' "done: $task")"`,
  );
  tool('timeout', 'shift 2; exec "$@"');
  const work = join(root, 'work');
  mkdirSync(work);
  const run = (task, ...rest) => {
    const [model = '', ...push] = rest;
    const output = spawnSync(
      'bash',
      [
        '-c',
        codingRunScript('claude-code'),
        'coding-run',
        'octo/app',
        task,
        branch,
        'claude-code',
        '60',
        model,
        ...push,
      ],
      {
        cwd: work,
        encoding: 'utf8',
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: root,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: `url.${root}/.insteadOf`,
          GIT_CONFIG_VALUE_0: 'https://github.com/',
        },
      },
    );
    assert.equal(output.status, 0, output.stderr);
    const line = output.stdout.split('\n').find(item => item.startsWith('TULIPFARM_CODING_RUN '));
    return JSON.parse(line.slice('TULIPFARM_CODING_RUN '.length));
  };
  return { root, origin, git, run, tool };
}

const repairBranch = 'tulipfarm/repair';

function repairFixture(t) {
  const { origin, git: invoke, run, tool } = scriptFixture(t, repairBranch);
  const git = (dir, ...args) => invoke(dir, `--git-dir=${dir}`, ...args);
  git(origin, 'branch', repairBranch, 'main');
  const head = () => git(origin, 'rev-parse', repairBranch).trim();
  const pin = head();
  const repair = (sha = pin) => run('repair', '', repairBranch, 'Ada', 'ada@example.com', 'Fix CI', '', sha);
  return { origin, git, repair, pin, head, tool };
}

test('repair advances only the checked-out PR ref and reports its new SHA', t => {
  const { origin, git, repair, pin, head, tool } = repairFixture(t);
  tool('claude', 'cat >/dev/null; echo change > a.txt; bash "$out/verify" test grep -q change a.txt');
  const result = repair();
  assert.equal(result.base, repairBranch);
  assert.equal(result.pushed, true, result.log);
  assert.equal(result.headSha, head());
  assert.notEqual(head(), pin);
  assert.equal(git(origin, 'rev-parse', `${repairBranch}^`).trim(), pin);
  assert.equal(git(origin, 'rev-parse', 'main').trim(), pin);
});

for (const verify of ['', 'bash "$out/verify" test false', 'bash "$out/verify" locked false']) {
  test(`repair cannot publish without passing verification: ${verify || 'missing'}`, t => {
    const { repair, tool, pin, head } = repairFixture(t);
    tool('claude', `cat >/dev/null; echo change > a.txt; ${verify}\nexit 0`);
    const result = repair();
    assert.equal(result.pushed, false);
    assert.notEqual(result.exitCode, 0);
    assert.equal(head(), pin);
    assert.match(result.message, /verification/i);
  });
}

test('a stale repair pin prevents agent execution', t => {
  const { repair, head, pin } = repairFixture(t);
  const result = repair('a'.repeat(40));
  assert.equal(result.stage, 'clone');
  assert.equal(result.exitCode, null);
  assert.match(result.log, /stale/i);
  assert.equal(head(), pin);
});

test('repair never recreates a PR branch deleted during the run', t => {
  const { repair, tool, origin, git } = repairFixture(t);
  tool(
    'claude',
    `cat >/dev/null; git --git-dir="${origin}" branch -D ${repairBranch}; echo change > a.txt; bash "$out/verify" test grep -q change a.txt`,
  );
  const result = repair();
  assert.equal(result.stage, 'push');
  assert.equal(result.pushed, false);
  assert.equal(git(origin, 'branch', '--list', repairBranch), '');
});

test('failed repair preserves the diff without publishing it', t => {
  const { repair, tool, pin, head } = repairFixture(t);
  tool('claude', 'cat >/dev/null; echo change > a.txt; exit 1');
  const result = repair();
  assert.equal(result.exitCode, 1);
  assert.match(result.diff, /change/);
  assert.equal(head(), pin);
});

test('repair rejects a rewritten local history', t => {
  const { repair, tool, pin, head } = repairFixture(t);
  tool(
    'claude',
    `cat >/dev/null
echo change > a.txt
git -c user.name=t -c user.email=t@example.com commit -qam rewrite --amend
bash "$out/verify" test grep -q change a.txt`,
  );
  const result = repair();
  assert.equal(result.stage, 'push');
  assert.equal(result.pushed, false);
  assert.equal(head(), pin);
});

test('locked dependency setup failure is recorded without retrying or changing lockfiles', t => {
  const { run, tool } = scriptFixture(t);
  tool('pnpm', 'test "$*" = "install --frozen-lockfile --ignore-scripts" || exit 99; exit 7');
  tool(
    'claude',
    `cat >/dev/null
touch pnpm-lock.yaml
bash "$out/verify" locked false`,
  );
  const result = run('verify');
  assert.equal(result.exitCode, 7);
  assert.match(result.message, /false.*exit 1.*locked.*exit 7/);
  assert.doesNotMatch(result.message, /retry/);
});

test('sandbox verification installs local Chromium once and retains both test exits outside the diff', t => {
  const { run, tool } = scriptFixture(t);
  tool('check-ui', 'echo "$1" >> "$out/attempts"; test -f "$out/browser" || exit 2');
  tool(
    'claude',
    `cat >/dev/null
mkdir -p node_modules/.bin
echo node_modules/ >> .git/info/exclude
printf '%s\\n' '#!/bin/bash' 'test "$*" = "install chromium" && touch "$out/browser"' > node_modules/.bin/playwright
chmod +x node_modules/.bin/playwright
bash "$out/verify" chromium check-ui "one argument" || exit 1
test "$(cat "$out/attempts")" = $'one argument\\none argument'`,
  );
  const result = run('verify');
  assert.equal(result.exitCode, 0, result.log);
  assert.deepEqual(result.files, []);
  assert.match(result.message, /check-ui.*exit 2.*chromium.*exit 0.*retry.*exit 0/i);
});

test('repair jobs use the pinned branch for checkout and push and require a new SHA receipt', async () => {
  const headSha = 'a'.repeat(40);
  const job = {
    ...call,
    workspaceId: randomUUID(),
    areaId: randomUUID(),
    branch: 'main',
    githubToken,
    planToken,
    repair: { branch: repairBranch, headSha },
  };
  for (const updated of ['b'.repeat(40), headSha, undefined]) {
    const { backend, calls } = fakeBackend({
      stdout: summary({ base: repairBranch, pushed: true, headSha: updated }),
    });
    const result = await runCodingJob(backend, configuration, job);
    const args = calls.find(([name]) => name === 'startJob')[1].command.args;
    assert.equal(args[5], repairBranch);
    assert.equal(args[9], repairBranch);
    assert.equal(args[14], headSha);
    const valid = updated && updated !== headSha;
    assert.equal(result.status, valid ? 'completed' : 'push-failed');
    assert.equal(result.headSha, valid ? updated : undefined);
  }
});

test('The run script clones, runs the agent and reports its message, files and diff', t => {
  const { run } = scriptFixture(t);
  const result = run('it\'s "quoted" $(true)');
  assert.equal(result.stage, 'done');
  assert.equal(result.exitCode, 0);
  assert.equal(result.base, 'main');
  assert.equal(result.pushed, false);
  assert.equal(result.message, `done: it's "quoted" $(true)`);
  assert.deepEqual(result.files, ['a.txt', 'b.txt']);
  assert.match(result.diff, /\+two/);
  assert.match(result.diff, /new file mode/);
});

test('With a push branch, the script commits the changes as the given author and pushes them', t => {
  const { root, origin, git, run } = scriptFixture(t);
  const result = run('fix it', '', 'tulipfarm/fix-it', 'Ada $(x)', 'ada@example.com', 'Fix "it"');
  assert.equal(result.stage, 'done');
  assert.equal(result.pushed, true);
  assert.equal(
    git(root, `--git-dir=${origin}`, 'log', '-1', '--format=%an <%ae> %s', 'tulipfarm/fix-it').trim(),
    'Ada $(x) <ada@example.com> Fix "it"',
  );
  assert.equal(git(root, `--git-dir=${origin}`, 'diff', '--name-only', 'main', 'tulipfarm/fix-it'), 'a.txt\nb.txt\n');
});

test('A rejected push reports the push stage with its log', t => {
  const { origin, run } = scriptFixture(t);
  writeFileSync(join(origin, 'hooks', 'pre-receive'), '#!/bin/bash\necho protected branch >&2\nexit 1\n');
  chmodSync(join(origin, 'hooks', 'pre-receive'), 0o755);
  const result = run('fix it', '', 'tulipfarm/fix-it', 'Ada', 'ada@example.com', 'Fix it');
  assert.equal(result.stage, 'push');
  assert.equal(result.pushed, false);
  assert.match(result.log, /protected branch/);
});

test('The run script reports a failed clone', t => {
  const root = mkdtempSync(join(import.meta.dirname, '.coding-run-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = spawnSync(
    'bash',
    ['-c', codingRunScript('codex'), 'coding-run', 'octo/missing', 'task', 'main', 'codex', '60'],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${root}/.insteadOf`,
        GIT_CONFIG_VALUE_0: 'https://github.com/',
      },
    },
  );
  const line = run.stdout.split('\n').find(item => item.startsWith('TULIPFARM_CODING_RUN '));
  const result = JSON.parse(line.slice('TULIPFARM_CODING_RUN '.length));
  assert.equal(result.stage, 'clone');
  assert.notEqual(result.log, '');
});

test('The run script passes --model to the agent CLI only when a model is set', t => {
  const check = model => {
    const { root, run } = scriptFixture(t);
    const argsFile = join(root, 'claude-args.txt');
    writeFileSync(
      join(root, 'bin', 'claude'),
      `#!/bin/bash\nprintf '%s\\n' "$@" > "${argsFile}"\nprintf '{"type":"result","result":"ok"}'\n`,
    );
    chmodSync(join(root, 'bin', 'claude'), 0o755);
    const result = run('check', model);
    assert.equal(result.stage, 'done');
    return readFileSync(argsFile, 'utf8').trim().split('\n');
  };

  assert.equal(check('').includes('--model'), false);
  const args = check('claude-sonnet-4-6');
  const idx = args.indexOf('--model');
  assert.ok(idx >= 0, 'passes --model flag');
  assert.equal(args[idx + 1], 'claude-sonnet-4-6');
});

test('truncateCodingMessage preserves short messages, head and tail footers, and multibyte codepoints', () => {
  assert.equal(truncateCodingMessage('short message', 100), 'short message');
  assert.equal(truncateCodingMessage('exact', 5), 'exact');
  assert.equal(truncateCodingMessage('anything', 0), '');
  assert.equal(truncateCodingMessage('0123456789abcdef', 6), 'abcdef');

  const opening = 'OPENING_CONTEXT: investigated the repository and ran tests.\n';
  const footer = '\nRESULT_JSON: {"status":"ok","pr":42}';
  const long = `${opening}${'x'.repeat(2000)}${footer}`;
  const truncated = truncateCodingMessage(long, 200);
  assert.equal(Array.from(truncated).length, 200);
  assert.ok(truncated.startsWith('OPENING_CONTEXT:'));
  assert.ok(truncated.includes('\n…[truncated]…\n'));
  assert.ok(truncated.endsWith(footer));

  const emojiText = `${'🚀'.repeat(30)}${'✨'.repeat(200)}RESULT_JSON: {"emoji":"🎉"}`;
  const emojiTruncated = truncateCodingMessage(emojiText, 80);
  assert.equal(Array.from(emojiTruncated).length, 80);
  assert.ok(emojiTruncated.startsWith('🚀'));
  assert.ok(emojiTruncated.endsWith('RESULT_JSON: {"emoji":"🎉"}'));
  assert.equal(emojiTruncated.includes('\uFFFD'), false);
});

test('The run script head+tail truncates long agent messages for both claude-code and message.txt agents', t => {
  const { root, run } = scriptFixture(t);
  const footer = '\nRESULT_JSON: {"done":true,"count":7}';
  const head = 'SUMMARY_START: completed analysis.\n';
  const claudeMessage = `${head}${'a'.repeat(20000)}${footer}`;
  writeFileSync(join(root, 'claude-result.json'), JSON.stringify({ type: 'result', result: claudeMessage }));
  writeFileSync(join(root, 'bin', 'claude'), `#!/bin/bash\ncat "${join(root, 'claude-result.json')}"\n`);
  chmodSync(join(root, 'bin', 'claude'), 0o755);
  const claudeResult = run('long-claude');
  assert.equal(claudeResult.stage, 'done');
  assert.equal(Array.from(claudeResult.message).length, 16 * 1024);
  assert.ok(claudeResult.message.startsWith(head));
  assert.ok(claudeResult.message.includes('\n…[truncated]…\n'));
  assert.ok(claudeResult.message.endsWith(footer));

  const codexMessage = `${head}${'🚀'.repeat(20000)}${footer}`;
  writeFileSync(join(root, 'codex-message.txt'), codexMessage);
  writeFileSync(
    join(root, 'bin', 'codex'),
    `#!/bin/bash\ncp "${join(root, 'codex-message.txt')}" "$out/message.txt"\n`,
  );
  chmodSync(join(root, 'bin', 'codex'), 0o755);
  const work = join(root, 'work-codex');
  mkdirSync(work);
  const output = spawnSync(
    'bash',
    ['-c', codingRunScript('codex'), 'coding-run', 'octo/app', 'long-codex', '', 'codex', '60', ''],
    {
      cwd: work,
      encoding: 'utf8',
      env: {
        PATH: `${join(root, 'bin')}:${process.env.PATH}`,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${root}/.insteadOf`,
        GIT_CONFIG_VALUE_0: 'https://github.com/',
      },
    },
  );
  assert.equal(output.status, 0, output.stderr);
  const line = output.stdout.split('\n').find(item => item.startsWith('TULIPFARM_CODING_RUN '));
  const codexResult = JSON.parse(line.slice('TULIPFARM_CODING_RUN '.length));
  assert.equal(codexResult.stage, 'done');
  assert.equal(Array.from(codexResult.message).length, 16 * 1024);
  assert.ok(codexResult.message.startsWith(head));
  assert.ok(codexResult.message.includes('\n…[truncated]…\n'));
  assert.ok(codexResult.message.endsWith(footer));
  assert.equal(codexResult.message.includes('\uFFFD'), false);
});

test('Built-in pi coding runs work without a connected subscription plan and parse JSONL output', async t => {
  const secret = codingPlanSecret('pi', 'sk-ant-built-in', { hosts: ['api.anthropic.com'] });
  assert.equal(secret.env, 'ANTHROPIC_API_KEY');
  assert.equal(secret.value, 'sk-ant-built-in');
  assert.equal(secret.header, 'x-api-key');
  assert.equal(secret.format, '{value}');
  assert.deepEqual(secret.hosts, ['api.anthropic.com']);

  const { root } = scriptFixture(t);
  writeFileSync(
    join(root, 'bin', 'pi'),
    `#!/bin/bash\nprintf '%s\\n' '{"type":"agent_start"}' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Implemented feature with Pi."}]}}'\n`,
  );
  chmodSync(join(root, 'bin', 'pi'), 0o755);
  const work = join(root, 'work-pi');
  mkdirSync(work);
  const output = spawnSync(
    'bash',
    ['-c', codingRunScript('pi'), 'coding-run', 'octo/app', 'pi-run', '', 'pi', '60', ''],
    {
      cwd: work,
      encoding: 'utf8',
      env: {
        PATH: `${join(root, 'bin')}:${process.env.PATH}`,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${root}/.insteadOf`,
        GIT_CONFIG_VALUE_0: 'https://github.com/',
      },
    },
  );
  assert.equal(output.status, 0, output.stderr);
  const line = output.stdout.split('\n').find(item => item.startsWith('TULIPFARM_CODING_RUN '));
  const piResult = JSON.parse(line.slice('TULIPFARM_CODING_RUN '.length));
  assert.equal(piResult.stage, 'done');
  assert.equal(piResult.message, 'Implemented feature with Pi.');

  const { backend, calls } = fakeBackend({ stdout: summary({}), templates: ['pi'] });
  const fake = fakeServices({
    hasPlan: async () => false,
    plan: async () => null,
    builtInPiToken: () => 'sk-ant-built-in',
  });
  const piRuns = createCodingRuns(backend, configuration, fake.services);
  assert.equal(await piRuns.offered(randomUUID(), actor.membershipId), true);
  const result = await approvedRun(backend, fake, { ...call, agent: 'pi' });
  assert.equal(result.status, 'completed');
  const [, prepared] = calls.find(([name]) => name === 'prepare');
  assert.equal(prepared.profile.template, 'pi');
  assert.deepEqual(
    prepared.secrets.find(item => item.name === 'plan'),
    {
      name: 'plan',
      value: 'sk-ant-built-in',
      env: 'ANTHROPIC_API_KEY',
      hosts: ['api.anthropic.com'],
      header: 'x-api-key',
      format: '{value}',
    },
  );
  assert.match(planRequiredMessage('pi'), /built-in model API key/);
});

test('runCodingJob passes workspace cache mount and snapshotTemplate when supported', async () => {
  const workspaceId = randomUUID();
  const calls = [];
  const data = Buffer.from(summary({})).toString('base64');
  const backend = {
    descriptor: {
      capabilities: {
        isolation: 'microvm',
        network: 'public-only',
        hardDeadlines: true,
        reconnect: true,
        previews: false,
        secrets: true,
        volumes: true,
        snapshots: true,
      },
      profiles: [profile],
      templates: ['claude-code'],
    },
    prepare: async input => {
      calls.push(input);
      return { state: 'ready' };
    },
    inspect: async () => ({ state: 'ready' }),
    destroy: async () => ({ state: 'stopped' }),
    startJob: async () => ({ state: 'completed', exitCode: 0 }),
    inspectJob: async () => ({ state: 'completed', exitCode: 0 }),
    stopJob: async () => ({ state: 'cancelled' }),
    readOutput: async function* () {
      yield { kind: 'chunk', sequence: 1, stream: 'stdout', data };
      yield { kind: 'end', sequence: 2 };
    },
    listFiles: async function* () {},
    readFile: async function* () {},
    writeFile: async () => {},
    removeFile: async () => {},
  };

  await runCodingJob(backend, configuration, {
    workspaceId,
    areaId: randomUUID(),
    repository: 'octo/app',
    task: 'Test caching',
    branch: 'main',
    agent: 'claude-code',
    planToken,
    githubToken,
    snapshotTemplate: 'tf-warm-abc123-1',
  });
  assert.deepEqual(calls[0].cache, {
    key: `workspace:${workspaceId}`,
    path: '/cache',
    sizeGiB: 10,
    onConflict: 'skip',
  });
  assert.equal(calls[0].snapshotTemplate, 'tf-warm-abc123-1');

  await runCodingJob(backend, configuration, {
    workspaceId,
    areaId: randomUUID(),
    repository: 'octo/app',
    task: 'Test cache opt-out',
    branch: 'main',
    agent: 'claude-code',
    planToken,
    githubToken,
    cache: false,
  });
  assert.equal(calls[1].cache, undefined);
  assert.equal(calls[1].snapshotTemplate, undefined);

  const script = codingRunScript('claude-code');
  assert.match(script, /if \[ -d \/cache \] && \[ -w \/cache \]; then/);
  assert.match(script, /PNPM_STORE_DIR=\/cache\/pnpm-store/);
  assert.match(script, /if \[ -d "\$work\/repo\/\.git" \]; then/);
});
