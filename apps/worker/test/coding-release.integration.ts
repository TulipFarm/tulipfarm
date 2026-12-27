import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { proposeCodingRun } from '@tulipfarm/agents/coding-run-store';
import { codingRunDigest } from '@tulipfarm/agents/coding-runs';
import { createConversations } from '@tulipfarm/conversations';
import { githubFixture } from '../../../packages/github/test/fixture.ts';

const activityStarted = 2;
const configuration = {
  mode: 'extension',
  policyRevision: 'a'.repeat(64),
  policy: {
    version: 1,
    baseRevision: 'b'.repeat(64),
    defaultProfile: 'small',
    profiles: [
      {
        id: 'small',
        template: 'pi',
        resources: { kind: 'dedicated', cpuMillis: 1000, memoryMiB: 1024, workspaceMiB: 1024 },
      },
    ],
    network: 'public-only',
    idleTimeoutSeconds: 300,
    limits: { jobTimeoutSeconds: 3600, stopGraceSeconds: 1 },
  },
};
const catalog = {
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
};
const usage = { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: { total: 1 } };
const reply = JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', model: 'coder-1', usage, content: [{ type: 'text', text: 'Built it' }] },
});

function machines() {
  const root = mkdtempSync(join(tmpdir(), 'coding-release-'));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
  const seed = join(root, 'seed');
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'package.json'), '{}\n');
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'seed');
  git(root, 'clone', '-q', '--bare', seed, join(root, 'octo', 'app.git'));
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'machines'));
  const tool = (name: string, body: string) => {
    writeFileSync(join(root, 'bin', name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(root, 'bin', name), 0o755);
  };
  tool('timeout', 'shift 2; exec "$@"');
  tool(
    'pi',
    `cat >/dev/null
printf '%s\\n' '${reply}'
echo working >> "$RELEASE_ROOT/agents"
while [ ! -e "$RELEASE_ROOT/finish" ]; do sleep 0.1; done
echo built >> built.txt
printf '%s\\n' '${reply}'`,
  );
  const read = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '');
  return {
    root,
    events: () =>
      read('events.jsonl')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as { event: string; id: string; worker: number }),
    agents: () => read('agents').split('\n').filter(Boolean).length,
    live: () => readdirSync(join(root, 'machines')),
    set: (name: string) => writeFileSync(join(root, name), ''),
    unset: (name: string) => rmSync(join(root, name)),
    finished: () => {
      const [id] = readdirSync(join(root, 'machines'));
      return Boolean(id) && read(join('machines', String(id), 'job.json')).includes('completed');
    },
    lose() {
      for (const id of readdirSync(join(root, 'machines'))) {
        process.kill(-Number(read(join('machines', id, 'pid'))), 'SIGKILL');
        rmSync(join(root, 'machines', id), { recursive: true, force: true });
      }
    },
    branches: () => git(root, `--git-dir=${join(root, 'octo', 'app.git')}`, 'branch', '--list', 'tulipfarm/*').trim(),
    built: (branch: string) =>
      git(root, `--git-dir=${join(root, 'octo', 'app.git')}`, 'show', `${branch}:built.txt`).trim(),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

async function until(check: () => boolean | Promise<boolean>, what: string, limitMs = 60000) {
  const end = Date.now() + limitMs;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await delay(100);
  }
}

test('a coding run survives the worker that started it', { timeout: 900000 }, async t => {
  const address = process.env.TASK_TEST_TEMPORAL_ADDRESS;
  assert.ok(address);
  const f = await githubFixture();
  t.after(() => f.close());
  await f.connect();
  const connection = await Connection.connect({ address });
  t.after(() => connection.close());
  const client = new Client({ connection });
  const actor = { kind: 'human' as const, ...f.member };
  const conversations = createConversations(f.runtime);
  const workspace = f.db.workspaces.find(item => item.id === f.one.id);

  async function scene(name: string, body: (run: Awaited<ReturnType<typeof start>>) => Promise<void>) {
    await t.test(name, async st => {
      const run = await start(line => st.diagnostic(line));
      try {
        await body(run);
      } finally {
        await run.close();
      }
    });
  }

  async function start(say: (line: string) => void) {
    const box = machines();
    const taskQueue = randomUUID();
    const conversationId = randomUUID();
    await conversations.create(f.one.id, actor.userId, { chatId: conversationId, commandId: randomUUID() });
    const { turnId } = await conversations.send(f.one.id, actor.userId, conversationId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      model: 'claude-sonnet',
      parts: [{ kind: 'text', text: 'Build it.' }],
    });
    const id = randomUUID();
    const call = {
      tool: 'coding.run' as const,
      repository: 'octo/app',
      agent: 'pi' as const,
      model: 'coder',
      task: 'Build it',
      pullRequest: true,
    };
    await proposeCodingRun(
      f.runtime,
      f.one.id,
      {
        ...call,
        id,
        actor,
        conversationId,
        turnId,
        generation: 0,
        branch: null,
        githubLogin: null,
        planOwnerMembershipId: actor.membershipId,
        digest: codingRunDigest(call, actor.membershipId),
      },
      true,
    );
    const workers: ChildProcess[] = [];
    const errors: string[] = [];
    const handle = await client.workflow.start('codingRun', {
      workflowId: id,
      taskQueue,
      args: [f.one.id, id],
    });
    return {
      box,
      handle,
      say,
      errors,
      async deploy() {
        const child = spawn(process.execPath, [fileURLToPath(new URL('./coding-release-worker.ts', import.meta.url))], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            ANTHROPIC_API_KEY: 'deployment-key',
            MODEL_CATALOG: JSON.stringify(catalog),
            MODEL_CATALOG_FILE: '',
            INTEGRATION_CREDENTIAL_KEY: 'ab'.repeat(32),
            INTEGRATION_CREDENTIAL_KEY_ID: 'test',
            GITHUB_OAUTH_CLIENT_ID: f.configuration.clientId,
            GITHUB_OAUTH_CLIENT_SECRET: f.configuration.clientSecret,
            GITHUB_OAUTH_REDIRECT_URI: f.configuration.redirectUri,
            RELEASE_WORKER: JSON.stringify({
              root: box.root,
              workspaceId: f.one.id,
              connectionString: f.db.login(workspace),
              address,
              taskQueue,
              configuration,
            }),
          },
        });
        for (const stream of [child.stdout, child.stderr]) stream.on('data', data => errors.push(String(data)));
        workers.push(child);
        say(`worker ${child.pid} started`);
        return child;
      },
      async stop(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') {
        const exited = once(child, 'exit');
        child.kill(signal);
        await exited;
        say(`worker ${child.pid} stopped by ${signal}, machines still running: ${box.live().length}`);
      },
      async attempt() {
        const activity = (await handle.describe()).raw.pendingActivities?.[0];
        return activity?.state === activityStarted ? activity.attempt : 0;
      },
      record: async () =>
        (await f.db.platform.query(`SELECT status, result FROM ${f.table('tf_coding_runs')} WHERE id=$1`, [id]))
          .rows[0],
      charges: async () =>
        (
          await f.db.platform.query(`SELECT count(*)::int AS n FROM ${f.table('tf_credit_usage')} WHERE flow_id=$1`, [
            conversationId,
          ])
        ).rows[0].n,
      async close() {
        for (const child of workers) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await handle.terminate().catch(() => undefined);
        for (const item of box.events()) say(JSON.stringify(item));
        box.lose();
        box.remove();
      },
    };
  }
  type Run = Awaited<ReturnType<typeof start>>;
  const count = (run: Run, event: string) => run.box.events().filter(item => item.event === event).length;

  async function delivered(run: Run, expected: { starts: number; charges: number }) {
    await Promise.race([
      run.handle.result(),
      delay(120000, undefined, { ref: false }).then(() => assert.fail(run.errors.join('').slice(-4000))),
    ]);
    const row = await run.record();
    assert.equal(row.status, 'finished', run.errors.join('').slice(-4000));
    assert.equal(row.result.status, 'completed', JSON.stringify(row.result));
    assert.equal(row.result.pullRequest.number, 7);
    assert.equal(count(run, 'start'), expected.starts);
    assert.equal(count(run, 'pull-request'), 1);
    assert.equal(run.box.built(run.box.branches()), 'built');
    assert.equal(await run.charges(), expected.charges);
    assert.deepEqual(run.box.live(), []);
    run.say(`finished: jobs started ${expected.starts}, pull requests 1, model calls charged ${expected.charges}`);
  }

  await scene('through two releases, on the same machine, charged once', async run => {
    const first = await run.deploy();
    await until(() => run.box.agents() === 1, 'the agent to start');
    await run.stop(first);
    assert.equal((await run.record()).status, 'running');
    const second = await run.deploy();
    await until(async () => (await run.attempt()) === 2, 'the second attempt');
    await run.stop(second);
    await run.deploy();
    await until(async () => (await run.attempt()) === 3, 'the third attempt');
    run.box.set('finish');
    await delivered(run, { starts: 1, charges: 2 });
  });

  await scene('when the job finishes while no worker is running', async run => {
    const first = await run.deploy();
    await until(() => run.box.agents() === 1, 'the agent to start');
    await run.stop(first);
    run.box.set('finish');
    await until(() => run.box.finished(), 'the job to finish on its own');
    await run.deploy();
    await delivered(run, { starts: 1, charges: 2 });
  });

  await scene('by starting again when its machine is gone too', async run => {
    const first = await run.deploy();
    await until(() => run.box.agents() === 1, 'the agent to start');
    await run.stop(first);
    run.box.lose();
    run.box.set('finish');
    await run.deploy();
    await delivered(run, { starts: 2, charges: 2 });
  });

  await scene('when the worker is killed without warning', async run => {
    const first = await run.deploy();
    await until(() => run.box.agents() === 1, 'the agent to start');
    await run.stop(first, 'SIGKILL');
    await run.deploy();
    await until(async () => (await run.attempt()) === 2, 'the heartbeat timeout', 200000);
    run.box.set('finish');
    await delivered(run, { starts: 1, charges: 2 });
  });

  await scene('when the worker is killed before it saved the result', async run => {
    run.box.set('hold-pull-request');
    run.box.set('finish');
    const first = await run.deploy();
    await until(() => count(run, 'pull-request-held') === 1, 'the pull request to be opened');
    await run.stop(first, 'SIGKILL');
    run.box.unset('hold-pull-request');
    await run.deploy();
    await until(async () => (await run.attempt()) !== 1, 'the heartbeat timeout', 200000);
    await delivered(run, { starts: 1, charges: 2 });
  });

  await scene('when a frozen worker wakes up after it was replaced', async run => {
    const first = await run.deploy();
    await until(() => run.box.agents() === 1, 'the agent to start');
    first.kill('SIGSTOP');
    await run.deploy();
    await until(async () => (await run.attempt()) === 2, 'the heartbeat timeout', 200000);
    first.kill('SIGCONT');
    await until(() => run.errors.join('').includes('call_failed'), 'the first worker to stand down', 120000);
    await delay(3000);
    assert.equal(run.box.live().length, 1);
    assert.equal(count(run, 'destroy'), 0);
    run.box.set('finish');
    await delivered(run, { starts: 1, charges: 2 });
  });

  await scene('but a stop still ends it and its machine', async run => {
    await run.deploy();
    await until(() => run.box.agents() === 1, 'the agent to start');
    await run.handle.cancel();
    await assert.rejects(run.handle.result());
    await until(() => run.box.live().length === 0, 'the machine to be destroyed', 120000);
    assert.equal(count(run, 'destroy'), 1);
    assert.equal(count(run, 'start'), 1);
    await until(async () => (await run.record()).status === 'interrupted', 'the run to be interrupted');
  });

  await scene('but a real failure is not repeated', async run => {
    run.box.set('refuse');
    await run.deploy();
    await assert.rejects(run.handle.result());
    assert.equal(count(run, 'prepare'), 1);
    assert.equal((await run.record()).status, 'interrupted');
  });
});
