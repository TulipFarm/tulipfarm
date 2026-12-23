import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { ExecutionBackend, ExecutionOutput } from '@tulipfarm/execution-contract';
import {
  APP_HARNESS_RESULT_MARKER,
  buildAppAgentsMd,
  parseHarnessEventLine,
  resolveAppHarness,
  runAppHarnessTurn,
  starterTemplateFiles,
  type AppActivityEvent,
  type AppHarnessUsage,
} from '../src/app-coding-harness.ts';

test('resolveAppHarness picks connected harness or falls back to built-in pi', () => {
  assert.equal(resolveAppHarness({ 'claude-code': false, codex: false, copilot: false }), 'pi');
  assert.equal(resolveAppHarness({ 'claude-code': true, codex: true, copilot: true }), 'claude-code');
  assert.equal(resolveAppHarness({ 'claude-code': true, codex: true, copilot: false }, 'codex'), 'codex');
  assert.equal(resolveAppHarness({ 'claude-code': false, codex: false, copilot: true }, 'claude-code'), 'copilot');
  assert.equal(resolveAppHarness({ 'claude-code': true, codex: false, copilot: false }, 'pi'), 'pi');
});

test('starterTemplateFiles generates Vite+React+TS+Tailwind4+Sprout starter and visibility-aware AGENTS.md', () => {
  const privateFiles = starterTemplateFiles({ appName: 'Ops Hub', visibility: 'private' });
  assert.ok(privateFiles['package.json']?.includes('@tulipfarm/sprout'));
  assert.ok(privateFiles['AGENTS.md']?.includes('/_tulipfarm/v1/me'));
  assert.ok(privateFiles['AGENTS.md']?.includes('npm run typecheck && npm run build'));
  assert.ok(privateFiles['AGENTS.md']?.includes('.agents/skills/app-authoring/SKILL.md'));
  assert.ok(privateFiles['.agents/skills/app-authoring/SKILL.md']?.includes('name: app-authoring'));
  assert.ok(!privateFiles['src/App.tsx']?.includes('https://tulipfarm.ai'));

  const publicFiles = starterTemplateFiles({ appName: 'Landing', visibility: 'public' });
  const publicAgents = buildAppAgentsMd({ appName: 'Landing', visibility: 'public' });
  assert.ok(publicAgents.includes('Public App API'));
  assert.ok(publicAgents.includes('https://tulipfarm.ai'));
  assert.ok(!publicAgents.includes('/_tulipfarm/v1/me'));
  assert.ok(publicFiles['src/App.tsx']?.includes('https://tulipfarm.ai'));
  assert.ok(publicFiles['index.html']?.includes('og:title'));
  assert.ok(publicFiles['index.html']?.includes('data:image/svg+xml'));
  assert.ok(publicFiles['.agents/skills/app-authoring/SKILL.md']?.includes('https://tulipfarm.ai'));
  assert.ok(publicFiles['.agents/skills/app-authoring/references/design-and-ux.md']?.includes('375px'));
  assert.ok(publicFiles['.agents/skills/app-authoring/references/platform-and-recipes.md']?.includes('app.json'));

  const specialFiles = starterTemplateFiles({ appName: 'Q1 {Revenue}\n"A&B" <Test>', visibility: 'public' });
  assert.ok(specialFiles['index.html']?.includes('<title>Q1 {Revenue} &quot;A&amp;B&quot; &lt;Test&gt;</title>'));
  assert.ok(specialFiles['src/App.tsx']?.includes('{"Q1 {Revenue} \\"A&B\\" <Test>"}'));
});

test('parseHarnessEventLine extracts Pi streaming tool, text, and Usage events', () => {
  const usageEvent = parseHarnessEventLine(
    'pi',
    JSON.stringify({
      type: 'message_end',
      message: {
        model: 'claude-sonnet-4-6',
        usage: { input: 1200, output: 350, cacheRead: 400, cacheWrite: 50, cost: { total: 0.012 } },
      },
    }),
  );
  assert.deepEqual(usageEvent, {
    kind: 'usage',
    usage: {
      inputTokens: 1200,
      outputTokens: 350,
      cacheReadTokens: 400,
      cacheWriteTokens: 50,
      costUsd: 0.012,
      model: 'claude-sonnet-4-6',
    },
  });

  assert.deepEqual(parseHarnessEventLine('pi', JSON.stringify({ type: 'tool_execution_start', toolName: 'edit' })), {
    kind: 'tool_start',
    tool: 'edit',
  });
  assert.deepEqual(
    parseHarnessEventLine('pi', JSON.stringify({ type: 'tool_execution_end', toolName: 'edit', isError: false })),
    { kind: 'tool_end', tool: 'edit', ok: true },
  );
});

test('runAppHarnessTurn streams incremental activity and meters Pi usage incrementally', async () => {
  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
  const batches: ExecutionOutput[][] = [
    [
      {
        kind: 'chunk',
        sequence: 1,
        stream: 'stdout',
        data: b64(`${JSON.stringify({ type: 'tool_execution_start', toolName: 'write' })}\n`),
      },
    ],
    [
      {
        kind: 'chunk',
        sequence: 2,
        stream: 'stdout',
        data: b64(
          `${JSON.stringify({
            type: 'message_end',
            message: { model: 'pi-model', usage: { input: 500, output: 100, cost: { total: 0.004 } } },
          })}\n${JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Built Ops Hub' } })}\n${APP_HARNESS_RESULT_MARKER}${JSON.stringify({ exitCode: 0, buildPassed: true, commitSha: 'abc1234', changedFiles: ['src/App.tsx'] })}\n`,
        ),
      },
      { kind: 'end', sequence: 3 },
    ],
  ];
  let readIndex = 0;
  let destroyed = false;
  let preparedTemplate: string | undefined;
  const fakeBackend = {
    descriptor: {
      capabilities: {
        isolation: 'microvm',
        network: 'public-only',
        hardDeadlines: true,
        reconnect: true,
        previews: false,
      },
      profiles: [{ id: 'default', resources: { kind: 'shared' } }],
      templates: ['claude-code', 'pi'],
    },
    async prepare(input: { profile: { template?: string } }) {
      preparedTemplate = input.profile.template;
      return { state: 'ready' };
    },
    async inspect() {
      return { state: 'ready' };
    },
    async startJob() {
      return { state: 'running' };
    },
    async inspectJob() {
      return readIndex >= batches.length ? { state: 'completed', exitCode: 0 } : { state: 'running' };
    },
    async *readOutput() {
      for (const item of batches[readIndex++] ?? []) yield item;
    },
    async stopJob() {
      return { state: 'cancelled' };
    },
    async destroy() {
      destroyed = true;
      return { state: 'absent' };
    },
  } as unknown as ExecutionBackend;

  const events: AppActivityEvent[] = [];
  const usages: AppHarnessUsage[] = [];
  const result = await runAppHarnessTurn(fakeBackend, {
    workspaceId: '11111111-1111-4111-8111-111111111111',
    appId: '22222222-2222-4222-8222-222222222222',
    appName: 'Ops Hub',
    visibility: 'private',
    harness: 'pi',
    prompt: 'Build an orders dashboard',
    onActivity: event => events.push(event),
    usageSink: usage => {
      usages.push(usage);
    },
  });

  assert.equal(preparedTemplate, 'pi');
  assert.equal(destroyed, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.buildPassed, true);
  assert.equal(result.commitSha, 'abc1234');
  assert.deepEqual(result.changedFiles, ['src/App.tsx']);
  assert.equal(result.summary, 'Built Ops Hub');
  assert.equal(result.usage.inputTokens, 500);
  assert.equal(result.usage.outputTokens, 100);
  assert.equal(usages.length, 1);
  assert.equal(
    events.some(e => e.kind === 'tool_start' && e.tool === 'write'),
    true,
  );
});

test('runAppHarnessTurn reads out.bundle on a backend that cannot list files', async () => {
  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
  const inBundle = new Uint8Array([1, 2, 3, 4]);
  const outBundle = new Uint8Array([5, 6, 7, 8, 9]);
  const written: Array<{ path: string; bytes: Uint8Array }> = [];
  let preparedTemplate: string | undefined;
  let readFinished = false;
  const fakeBackend = {
    descriptor: {
      capabilities: {
        isolation: 'microvm',
        network: 'public-only',
        hardDeadlines: true,
        reconnect: true,
        previews: false,
      },
      profiles: [{ id: 'default', resources: { kind: 'shared' } }],
      templates: ['pi'],
    },
    async prepare(input: { profile: { template?: string } }) {
      preparedTemplate = input.profile.template;
      return { state: 'ready' };
    },
    async inspect() {
      return { state: 'ready' };
    },
    async writeFile(input: { file: { path: string }; bytes: AsyncIterable<Uint8Array> }) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of input.bytes) chunks.push(chunk);
      written.push({ path: input.file.path, bytes: new Uint8Array(Buffer.concat(chunks)) });
    },
    async startJob() {
      return { state: 'running' };
    },
    async inspectJob() {
      return readFinished ? { state: 'completed', exitCode: 0 } : { state: 'running' };
    },
    async *readOutput() {
      readFinished = true;
      yield {
        kind: 'chunk',
        sequence: 1,
        stream: 'stdout',
        data: b64(
          `${APP_HARNESS_RESULT_MARKER}${JSON.stringify({ exitCode: 0, buildPassed: true, commitSha: 'def5678', changedFiles: ['src/App.tsx'], bundle: { size: outBundle.byteLength, sha256: 'a'.repeat(64) } })}\n`,
        ),
      };
      yield { kind: 'end', sequence: 2 };
    },
    listFiles() {
      throw new Error('execution-file-listing-unsupported');
    },
    async *readFile(input: { file: { path: string; size: number; sha256: string } }) {
      assert.deepEqual(input.file, {
        path: '.tulipfarm/out.bundle',
        size: outBundle.byteLength,
        sha256: 'a'.repeat(64),
        executable: false,
      });
      yield outBundle;
    },
    async stopJob() {
      return { state: 'cancelled' };
    },
    async destroy() {
      return { state: 'absent' };
    },
  } as unknown as ExecutionBackend;

  const result = await runAppHarnessTurn(fakeBackend, {
    workspaceId: '11111111-1111-4111-8111-111111111111',
    appId: '22222222-2222-4222-8222-222222222222',
    appName: 'Status Page',
    visibility: 'public',
    harness: 'pi',
    prompt: 'Show live health checks',
    initialBundle: inBundle,
  });

  assert.equal(preparedTemplate, 'pi');
  assert.equal(written.length, 1);
  assert.equal(written[0]?.path, '.tulipfarm/in.bundle');
  assert.deepEqual(written[0]?.bytes, inBundle);
  assert.deepEqual(new Uint8Array(result.bundle ?? []), outBundle);
  assert.equal(result.buildPassed, true);
});

test('runAppHarnessTurn configures Copilot secret prefix, wildcard host, and JSON output', async () => {
  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
  let preparedSecrets: Array<{
    name: string;
    value: string;
    env?: string;
    hosts: readonly string[];
    header?: string;
    format?: string;
  }> = [];
  let startedScript = '';
  let readFinished = false;
  const fakeBackend = {
    descriptor: {
      capabilities: {
        isolation: 'microvm',
        network: 'public-only',
        hardDeadlines: true,
        reconnect: true,
        previews: false,
      },
      profiles: [{ id: 'default', resources: { kind: 'shared' } }],
      templates: ['copilot'],
    },
    async prepare(input: { secrets?: typeof preparedSecrets }) {
      preparedSecrets = input.secrets ?? [];
      return { state: 'ready' };
    },
    async inspect() {
      return { state: 'ready' };
    },
    async startJob(input: { command: { args: string[] } }) {
      startedScript = input.command.args[1] ?? '';
      return { state: 'running' };
    },
    async inspectJob() {
      return readFinished ? { state: 'completed', exitCode: 0 } : { state: 'running' };
    },
    async *readOutput() {
      readFinished = true;
      yield {
        kind: 'chunk',
        sequence: 1,
        stream: 'stdout',
        data: b64(
          `${JSON.stringify({ type: 'assistant.message', data: { content: 'Built Calculator' } })}\n${APP_HARNESS_RESULT_MARKER}${JSON.stringify({ exitCode: 0, buildPassed: true, commitSha: '1234567', changedFiles: ['src/App.tsx'] })}\n`,
        ),
      };
      yield { kind: 'end', sequence: 2 };
    },
    async stopJob() {
      return { state: 'cancelled' };
    },
    async destroy() {
      return { state: 'absent' };
    },
  } as unknown as ExecutionBackend;

  const result = await runAppHarnessTurn(fakeBackend, {
    workspaceId: '11111111-1111-4111-8111-111111111111',
    appId: '22222222-2222-4222-8222-222222222222',
    appName: 'Calculator',
    visibility: 'private',
    harness: 'copilot',
    harnessToken: 'gho_secret_token_body',
    prompt: 'Build a calculator',
  });

  assert.equal(preparedSecrets.length, 1);
  assert.equal(preparedSecrets[0]?.env, 'COPILOT_GITHUB_TOKEN');
  assert.equal(preparedSecrets[0]?.value, 'secret_token_body');
  assert.equal(preparedSecrets[0]?.header, 'Authorization');
  assert.equal(preparedSecrets[0]?.format, 'Bearer {value}');
  assert.ok(preparedSecrets[0]?.hosts.includes('*.githubcopilot.com'));
  assert.ok(startedScript.includes('export COPILOT_GITHUB_TOKEN=\'gho_\'"$COPILOT_GITHUB_TOKEN"'));
  assert.ok(startedScript.includes('--output-format json --silent'));
  assert.equal(result.status, 'completed');
  assert.equal(result.summary, 'Built Calculator');
});

function scriptedBackend(templates: string[], output: string) {
  const seen = { prepared: undefined as string | undefined, started: false, destroyed: false };
  let read = false;
  const backend = {
    descriptor: {
      capabilities: {
        isolation: 'microvm',
        network: 'public-only',
        hardDeadlines: true,
        reconnect: true,
        previews: false,
      },
      profiles: [{ id: 'default', resources: { kind: 'shared' } }],
      templates,
    },
    async prepare(input: { profile: { template?: string } }) {
      seen.prepared = input.profile.template;
      return { state: 'ready' };
    },
    async startJob() {
      seen.started = true;
      return { state: 'running' };
    },
    async inspectJob() {
      return read ? { state: 'completed', exitCode: 128 } : { state: 'running' };
    },
    async *readOutput() {
      read = true;
      yield { kind: 'chunk', sequence: 1, stream: 'stderr', data: Buffer.from(output).toString('base64') };
      yield { kind: 'end', sequence: 2 };
    },
    async stopJob() {
      return { state: 'cancelled' };
    },
    async destroy() {
      seen.destroyed = true;
      return { state: 'absent' };
    },
  } as unknown as ExecutionBackend;
  return { backend, seen };
}

const scriptedTurn = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  appId: '22222222-2222-4222-8222-222222222222',
  appName: 'Ops Hub',
  visibility: 'private',
  prompt: 'Build an orders dashboard',
} as const;

test('each coding harness runs in the sandbox template that contains it', async () => {
  for (const harness of ['claude-code', 'codex', 'copilot', 'pi'] as const) {
    const { backend, seen } = scriptedBackend(['claude-code', 'codex', 'copilot', 'pi'], '');
    await runAppHarnessTurn(backend, { ...scriptedTurn, harness });
    assert.equal(seen.prepared, harness);
  }
});

test('a missing harness template fails clearly instead of running somewhere without the harness', async t => {
  const logged = captureLogs(t);
  const { backend, seen } = scriptedBackend(['tulipfarm-runtime'], '');
  const result = await runAppHarnessTurn(backend, { ...scriptedTurn, harness: 'claude-code' });
  assert.equal(result.status, 'failed');
  assert.match(result.error ?? '', /Claude Code.*not available/);
  assert.equal(seen.prepared, undefined);
  assert.equal(seen.started, false);
  assert.deepEqual(
    logged().map(line => [line.level, line.outcome, line['harness.name'], line['harness.stage']]),
    [['warn', 'failed', 'claude-code', 'prepare']],
  );
});

test('a turn that dies early reports its output without tokens or signed links', async () => {
  const token = 'sk-ant-oat01-secret-token';
  const readUrl = 'https://files.example.test/in?signature=abc';
  const { backend, seen } = scriptedBackend(
    ['claude-code'],
    `${'noise\n'.repeat(2000)}fatal: cannot open ${readUrl} with ${token}\nbash: claude: command not found`,
  );
  const result = await runAppHarnessTurn(backend, {
    ...scriptedTurn,
    harness: 'claude-code',
    harnessToken: token,
    bundleReadUrl: readUrl,
  });
  assert.equal(result.status, 'failed');
  assert.equal(seen.destroyed, true);
  assert.match(result.error ?? '', /claude: command not found/);
  assert.ok((result.error ?? '').length < 2500);
  assert.equal(result.error?.includes(token), false);
  assert.equal(result.error?.includes(readUrl), false);
});

test('a failed app check returns the check log', async () => {
  const marker = {
    exitCode: 0,
    buildPassed: false,
    commitSha: 'abc',
    changedFiles: [],
    log: 'src/App.tsx: error TS2322',
  };
  const { backend } = scriptedBackend(['pi'], `${APP_HARNESS_RESULT_MARKER}${JSON.stringify(marker)}\n`);
  const result = await runAppHarnessTurn(backend, { ...scriptedTurn, harness: 'pi' });
  assert.equal(result.status, 'failed');
  assert.match(result.error ?? '', /TS2322/);
});

function captureLogs(t: TestContext) {
  const lines: Record<string, unknown>[] = [];
  const original = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array, ...rest: never[]) => {
    if (typeof chunk === 'string' && chunk.startsWith('{"level"')) {
      lines.push(JSON.parse(chunk) as Record<string, unknown>);
      return true;
    }
    return original(chunk, ...rest);
  });
  return () => lines.filter(line => line.operation === 'app.harness');
}

const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    const give = setTimeout(() => reject(new Error('the signal was never aborted')), 2000);
    signal.addEventListener('abort', () => {
      clearTimeout(give);
      reject(signal.reason);
    });
  });

for (const stage of ['prepare', 'writeFile', 'startJob', 'readOutput', 'readFile'] as const)
  test(`a turn stuck in ${stage} ends at its time limit and frees the sandbox`, async t => {
    const logged = captureLogs(t);
    const marker = {
      exitCode: 0,
      buildPassed: true,
      commitSha: 'abc',
      changedFiles: [],
      bundle: { size: 1, sha256: 'a'.repeat(64) },
    };
    const { backend, seen } = scriptedBackend(['pi'], `${APP_HARNESS_RESULT_MARKER}${JSON.stringify(marker)}\n`);
    const streams = stage === 'readOutput' || stage === 'readFile';
    Object.assign(backend, {
      async writeFile() {},
      [stage]: streams
        ? async function* (_: unknown, operation: { signal: AbortSignal }) {
            yield await untilAborted(operation.signal);
          }
        : (_: unknown, operation: { signal: AbortSignal }) => untilAborted(operation.signal),
    });
    const result = await runAppHarnessTurn(backend, {
      ...scriptedTurn,
      harness: 'pi',
      initialBundle: new Uint8Array([1]),
      timeoutMs: 50,
    });
    assert.equal(result.status, 'timed-out');
    assert.match(result.error ?? '', /time limit/);
    assert.equal(result.bundle, undefined);
    assert.equal(seen.destroyed, true);
    assert.deepEqual(
      logged().map(line => [line.level, line.outcome, line['harness.name'], line['harness.stage']]),
      [
        [
          'warn',
          'timeout',
          'pi',
          { prepare: 'prepare', writeFile: 'upload', startJob: 'start', readOutput: 'run', readFile: 'download' }[
            stage
          ],
        ],
      ],
    );
  });

test('stopping a turn while its sandbox is being prepared cancels it', async () => {
  const { backend, seen } = scriptedBackend(['pi'], '');
  Object.assign(backend, {
    prepare: (_: unknown, operation: { signal: AbortSignal }) => untilAborted(operation.signal),
  });
  const stop = new AbortController();
  const running = runAppHarnessTurn(backend, { ...scriptedTurn, harness: 'pi', signal: stop.signal });
  stop.abort();
  assert.equal((await running).status, 'cancelled');
  assert.equal(seen.started, false);
  assert.equal(seen.destroyed, true);
});

test('stopping a turn as its upload finishes never starts the job', async () => {
  const { backend, seen } = scriptedBackend(['pi'], '');
  const stop = new AbortController();
  Object.assign(backend, {
    async writeFile() {
      stop.abort();
    },
  });
  const result = await runAppHarnessTurn(backend, {
    ...scriptedTurn,
    harness: 'pi',
    initialBundle: new Uint8Array([1]),
    signal: stop.signal,
  });
  assert.equal(result.status, 'cancelled');
  assert.equal(seen.started, false);
  assert.equal(seen.destroyed, true);
});

test('stopping a turn during its download ends the download', async () => {
  const marker = {
    exitCode: 0,
    buildPassed: true,
    commitSha: 'abc',
    changedFiles: [],
    bundle: { size: 1, sha256: 'a'.repeat(64) },
  };
  const { backend, seen } = scriptedBackend(['pi'], `${APP_HARNESS_RESULT_MARKER}${JSON.stringify(marker)}\n`);
  const stop = new AbortController();
  let ended = false;
  Object.assign(backend, {
    async *readFile(_: unknown, operation: { signal: AbortSignal }) {
      const waiting = untilAborted(operation.signal);
      stop.abort();
      yield await waiting.catch(error => {
        ended = operation.signal.aborted;
        throw error;
      });
    },
  });
  const result = await runAppHarnessTurn(backend, { ...scriptedTurn, harness: 'pi', signal: stop.signal });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.bundle, undefined);
  assert.equal(ended, true);
  assert.equal(seen.destroyed, true);
});

test('a stop that arrives after the time limit still reports the time limit', async t => {
  const logged = captureLogs(t);
  const { backend } = scriptedBackend(['pi'], '');
  const stop = new AbortController();
  Object.assign(backend, {
    prepare: (_: unknown, operation: { signal: AbortSignal }) =>
      untilAborted(operation.signal).catch(error => {
        stop.abort();
        throw error;
      }),
  });
  const result = await runAppHarnessTurn(backend, {
    ...scriptedTurn,
    harness: 'pi',
    signal: stop.signal,
    timeoutMs: 50,
  });
  assert.equal(result.status, 'timed-out');
  assert.match(result.error ?? '', /time limit/);
  assert.deepEqual(
    logged().map(line => line.outcome),
    ['timeout'],
  );
});

test('a sandbox that cannot be prepared is freed and its failure names the step', async t => {
  const logged = captureLogs(t);
  const { backend, seen } = scriptedBackend(['codex'], '');
  Object.assign(backend, {
    async prepare() {
      throw new Error('spawnbox-400: private detail');
    },
  });
  await assert.rejects(runAppHarnessTurn(backend, { ...scriptedTurn, harness: 'codex' }), /spawnbox-400/);
  assert.equal(seen.destroyed, true);
  const [line] = logged();
  assert.equal(line?.outcome, 'error');
  assert.equal(line?.['harness.name'], 'codex');
  assert.equal(line?.['harness.stage'], 'prepare');
  assert.equal(JSON.stringify(line).includes('private detail'), false);
});

test('a harness that exits with an error logs its exit code', async t => {
  const logged = captureLogs(t);
  const marker = { exitCode: 7, buildPassed: false, commitSha: 'abc', changedFiles: [], log: 'private output' };
  const { backend } = scriptedBackend(['pi'], `${APP_HARNESS_RESULT_MARKER}${JSON.stringify(marker)}\n`);
  await runAppHarnessTurn(backend, { ...scriptedTurn, harness: 'pi' });
  const [line] = logged();
  assert.equal(line?.outcome, 'failed');
  assert.equal(line?.['harness.stage'], 'run');
  assert.equal(line?.['harness.exit_code'], 7);
  assert.equal(JSON.stringify(line).includes('private output'), false);
});

const never = () => new Promise<never>(() => undefined);

const within = <T>(work: Promise<T>, ms: number) => {
  let timer: NodeJS.Timeout;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

for (const ending of ['time limit', 'stop'] as const)
  for (const call of ['prepare', 'writeFile', 'startJob', 'readOutput', 'inspectJob', 'readFile'] as const)
    test(`a ${call} call that ignores its signal still ends at the ${ending}`, async () => {
      const marker = {
        exitCode: 0,
        buildPassed: true,
        commitSha: 'abc',
        changedFiles: [],
        bundle: { size: 1, sha256: 'a'.repeat(64) },
      };
      const { backend, seen } = scriptedBackend(['pi'], `${APP_HARNESS_RESULT_MARKER}${JSON.stringify(marker)}\n`);
      const stop = new AbortController();
      let reached = false;
      const hang = () => {
        reached = true;
        if (ending === 'stop') setImmediate(() => stop.abort());
        return never();
      };
      Object.assign(backend, {
        async writeFile() {},
        ...(call === 'inspectJob' ? { async *readOutput() {} } : {}),
        [call]:
          call === 'readOutput' || call === 'readFile'
            ? async function* () {
                yield await hang();
              }
            : hang,
      });
      const result = await within(
        runAppHarnessTurn(backend, {
          ...scriptedTurn,
          harness: 'pi',
          initialBundle: new Uint8Array([1]),
          signal: stop.signal,
          timeoutMs: ending === 'stop' ? 60_000 : 50,
        }),
        2000,
      );
      assert.equal(reached, true);
      assert.equal(result.status, ending === 'stop' ? 'cancelled' : 'timed-out');
      if (ending === 'time limit') assert.match(result.error ?? '', /took too long to build/);
      assert.equal(result.bundle, undefined);
      assert.equal(seen.destroyed, true);
    });

test('a sandbox that will not go away does not hold the turn open', async () => {
  const { backend } = scriptedBackend(['pi'], '');
  let signal: AbortSignal | undefined;
  Object.assign(backend, {
    prepare: never,
    destroy: (_: unknown, operation: { signal: AbortSignal }) => {
      signal = operation.signal;
      return never();
    },
  });
  const result = await within(
    runAppHarnessTurn(backend, { ...scriptedTurn, harness: 'pi', timeoutMs: 20, cleanupTimeoutMs: 20 }),
    2000,
  );
  assert.equal(result.status, 'timed-out');
  assert.equal(signal?.aborted, true);
});

test('a sandbox that becomes ready after the time limit is removed too', async () => {
  const { backend } = scriptedBackend(['pi'], '');
  const ready = Promise.withResolvers<{ state: string }>();
  const removedLate = Promise.withResolvers<void>();
  let removals = 0;
  Object.assign(backend, {
    prepare: () => ready.promise,
    async destroy() {
      if (++removals === 2) removedLate.resolve();
      return { state: 'absent' };
    },
  });
  const result = await within(runAppHarnessTurn(backend, { ...scriptedTurn, harness: 'pi', timeoutMs: 20 }), 2000);
  assert.equal(result.status, 'timed-out');
  assert.equal(removals, 1);
  ready.resolve({ state: 'ready' });
  await within(removedLate.promise, 2000);
});
