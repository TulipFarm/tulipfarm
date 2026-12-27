import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { codingActivityProgram, codingActivityReader, type CodingActivity } from '../src/coding-activity.ts';

const green = '\x1b[32m';
const reset = '\x1b[0m';

function feed(t: TestContext, agent: string) {
  const directory = mkdtempSync(join(tmpdir(), 'coding-activity-'));
  const file = join(directory, 'agent.jsonl');
  const done = join(directory, 'agent.done');
  writeFileSync(file, '');
  const child = spawn(process.execPath, ['-e', codingActivityProgram, agent, file, done], {
    cwd: directory,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => {
    child.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  });
  const seen: CodingActivity[] = [];
  const raw: Buffer[] = [];
  const read = codingActivityReader(async activity => void seen.push(...activity));
  child.stdout.on('data', (data: Buffer) => {
    raw.push(data);
    void read(data);
  });
  const closed = once(child, 'close');
  return {
    seen,
    write: (...events: unknown[]) => appendFileSync(file, events.map(event => JSON.stringify(event) + '\n').join('')),
    async until(check: () => boolean) {
      for (let tries = 0; tries < 100 && !check(); tries++) await delay(20);
      assert.ok(check(), JSON.stringify(seen).slice(0, 2000));
    },
    async finish() {
      writeFileSync(done, '1');
      await closed;
      return Buffer.concat(raw).toString('utf8').split('\n').filter(Boolean);
    },
    output: () => seen.filter(item => item.kind === 'output').map(item => item.text),
  };
}

const copilot = {
  start: (id: string, command: string) => ({
    type: 'tool.execution_start',
    data: { toolCallId: id, toolName: 'bash', arguments: { command } },
  }),
  piece: (id: string, text: string) => ({
    type: 'tool.shell_output',
    data: { toolCallId: id, stream: 'stdout', text },
  }),
  end: (id: string, content: string) => ({
    type: 'tool.execution_complete',
    data: { toolCallId: id, success: true, result: { content } },
  }),
};
const claudeOutput = (id: string, command: string, content: string) => [
  { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } },
];

test('output shows while a command still runs, and is not repeated when it ends', async t => {
  const run = feed(t, 'copilot');
  run.write(copilot.start('a', 'pnpm test'), copilot.piece('a', 'one\ntw'));
  await run.until(() => run.output().join('\n') === 'one');
  run.write(copilot.piece('a', 'o\nlast'));
  await run.until(() => run.output().join('\n') === 'one\ntwo');
  run.write(copilot.end('a', 'one\ntwo\nlast\n<shellId: 0 completed with exit code 0>'));
  await run.finish();
  assert.deepEqual(run.output(), ['one', 'two', 'last']);
});

test('output sent as a growing copy shows each line once, also after its start is dropped', async t => {
  const run = feed(t, 'pi');
  const update = (text: string) => ({
    type: 'tool_execution_update',
    toolCallId: 'a',
    partialResult: { content: [{ type: 'text', text }] },
  });
  const lines = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, index) => `line ${from + index}\n`).join('');
  run.write({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash', args: { command: 'make' } });
  run.write({ type: 'tool_execution_update', toolCallId: 'a', partialResult: { content: [] } });
  run.write(update(lines(0, 40)));
  await run.until(() => run.output().join('\n') === lines(0, 40).trimEnd());
  run.write(update(lines(0, 60)), update(lines(30, 90)));
  run.write({
    type: 'tool_execution_end',
    toolCallId: 'a',
    result: { content: [{ type: 'text', text: lines(30, 95) }] },
  });
  await run.finish();
  assert.equal(run.output().join('\n'), lines(0, 95).trimEnd());
});

test('only colour codes reach the reader; other, unfinished and hostile codes are dropped', async t => {
  const run = feed(t, 'claude-code');
  run.write(
    ...claudeOutput(
      'a',
      'build',
      [
        `${green}passed${reset}`,
        'clear\x1b[2J\x1b[H\x1b[1;1Hed',
        'title\x1b]0;owned\x07 link\x1b]8;;https://example.com\x1b\\text\x1b]8;;\x1b\\',
        'charset\x1b(B save\x1b7Hello',
        'unfinished title\x1b]0;hidden',
        'next line\x9b2J\x00\x08',
        `${green}10%${reset}\r${green}55%\r100%${reset}`,
        'cut\x1b[3',
      ].join('\n'),
    ),
  );
  await run.finish();
  assert.deepEqual(run.output(), [
    [
      `${green}passed${reset}`,
      'cleared',
      'title linktext',
      'charset saveHello',
      'unfinished title',
      'next line2J',
      `${green}100%${reset}`,
      'cut',
    ].join('\n'),
  ]);
});

test('long output is split between lines, keeps its colour, and stays within one pipe write', async t => {
  const run = feed(t, 'claude-code');
  const lines = Array.from({ length: 150 }, (_, index) => `"${index}" 🌷 ${'é\\'.repeat(20)}`);
  run.write(...claudeOutput('a', 'cat big', `${green}${lines.join('\n')}${reset}\nplain`));
  const raw = await run.finish();
  const chunks = run.output();
  assert.ok(chunks.length > 1);
  assert.ok(raw.every(line => Buffer.byteLength(line) + 1 <= 4096));
  assert.ok(chunks.every(chunk => chunk.startsWith(green)));
  assert.equal(
    chunks.map((chunk, at) => (at ? chunk.slice(green.length) : chunk)).join('\n'),
    `${green}${lines.join('\n')}${reset}\nplain`,
  );
});

test('one very long line is cut between characters', async t => {
  const run = feed(t, 'claude-code');
  const line = `${green}${'🌷'.repeat(3000)}${reset}`;
  run.write(...claudeOutput('a', 'cat line', line));
  const raw = await run.finish();
  assert.ok(raw.every(item => Buffer.byteLength(item) + 1 <= 4096));
  assert.equal(run.output().join('').replaceAll(green, '').replaceAll(reset, ''), '🌷'.repeat(3000));
});

test('a finished command shows its last lines and how many came before', async t => {
  const run = feed(t, 'claude-code');
  const lines = Array.from({ length: 1000 }, (_, index) => `row ${index}`);
  run.write(...claudeOutput('a', 'seq', lines.join('\n')));
  await run.finish();
  assert.deepEqual(run.output().join('\n').split('\n'), ['… 800 earlier lines not shown', ...lines.slice(800)]);
});

test('a command that never stops printing cannot fill the feed, and its end still shows', async t => {
  const run = feed(t, 'copilot');
  run.write(copilot.start('a', 'yes'));
  for (let part = 0; part < 200; part++)
    run.write(
      copilot.piece('a', Array.from({ length: 50 }, (_, index) => `${part}-${index} ${'x'.repeat(40)}\n`).join('')),
    );
  run.write(copilot.piece('a', 'the end\n'), copilot.end('a', 'ignored'));
  run.write({ type: 'assistant.message', data: { content: 'All done' } });
  const raw = await run.finish();
  const text = run.output().join('\n');
  assert.ok(Buffer.byteLength(raw.join('\n')) < 80 * 1024);
  assert.match(text, /^0-0 x+$/m);
  assert.match(text, /^… \d+ lines not shown$/m);
  assert.match(text, /\nthe end$/);
  assert.deepEqual(run.seen.at(-1), { kind: 'text', text: 'All done' });
});

test('the feed stops at its limit and says so once', async t => {
  const run = feed(t, 'claude-code');
  const block = Array.from({ length: 150 }, (_, index) => `${index} ${'y'.repeat(80)}`).join('\n');
  for (let index = 0; index < 40; index++) run.write(...claudeOutput(`c${index}`, `step ${index}`, block));
  run.write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Still here' }] } });
  const raw = await run.finish();
  assert.ok(Buffer.byteLength(raw.join('\n')) <= 320 * 1024);
  assert.equal(run.seen.filter(item => item.kind === 'note').length, 1);
  assert.equal(run.seen.filter(item => item.kind === 'tool').length, 40);
  assert.deepEqual(run.seen.at(-1), { kind: 'text', text: 'Still here' });
});
