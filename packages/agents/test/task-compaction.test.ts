import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseTaskWorkingSummary,
  selectTaskCompactionSlice,
  summarizeTaskContext,
  trimTaskResultsToBudget,
  type IndexedTaskToolResult,
  type TaskCompactionFence,
  type TaskCompactionMessage,
  type TaskCompactor,
} from '../src/task-compaction.ts';

function resultEntry(sequence: number, size: number, runGeneration = 0): IndexedTaskToolResult {
  return {
    runGeneration,
    sequence,
    call: { tool: 'github.personal.read', sequence },
    status: 'completed',
    result: { body: 'x'.repeat(size) },
  };
}

function messageEntry(sequence: number, text: string, role = 'user'): TaskCompactionMessage {
  return { sequence, role, text };
}

test('selectTaskCompactionSlice compacts older tool results and keeps a recent tail within target tokens', () => {
  const results = [resultEntry(0, 40_000), resultEntry(1, 40_000), resultEntry(2, 40_000), resultEntry(3, 8_000)];
  const history = [messageEntry(0, 'Start task'), messageEntry(1, 'Intermediate'), messageEntry(2, 'Latest')];
  const slice = selectTaskCompactionSlice({
    history,
    results,
    previous: null,
    minGeneration: 0,
    targetTokens: 10_000,
  });
  assert.ok(slice);
  assert.deepEqual(
    slice.results.map(item => item.sequence),
    [0, 1, 2],
  );
  assert.deepEqual(
    slice.messages.map(item => item.sequence),
    [1],
  );
  assert.equal(slice.coveredThroughGeneration, 0);
  assert.equal(slice.coveredThroughCallSequence, 2);
  assert.equal(slice.coveredThroughMessageSequence, 1);
});

test('selectTaskCompactionSlice advances only over items after previous coverage', () => {
  const results = [resultEntry(2, 40_000), resultEntry(3, 4_000)];
  const slice = selectTaskCompactionSlice({
    history: [messageEntry(0, 'Initial'), messageEntry(1, 'Follow up'), messageEntry(2, 'Latest')],
    results,
    previous: {
      revision: 1,
      coveredThroughGeneration: 0,
      coveredThroughCallSequence: 1,
      coveredThroughMessageSequence: 1,
      summary: { goal: 'g', findings: [], completedWork: [], openQuestions: [], nextSteps: [] },
    },
    minGeneration: 0,
    targetTokens: 5_000,
  });
  assert.ok(slice);
  assert.deepEqual(
    slice.results.map(item => item.sequence),
    [2],
  );
  assert.deepEqual(slice.messages, []);
  assert.equal(slice.coveredThroughCallSequence, 2);
});

test('parseTaskWorkingSummary accepts fenced JSON and rejects invalid payloads', () => {
  const parsed = parseTaskWorkingSummary(
    '```json\n{"goal":"Inspect repo","findings":["Found 2 files"],"completedWork":["Read README"],"openQuestions":[],"nextSteps":["Run coding agent"]}\n```',
  );
  assert.equal(parsed.goal, 'Inspect repo');
  assert.deepEqual(parsed.findings, ['Found 2 files']);
  assert.throws(() => parseTaskWorkingSummary('not json'));
});

test('summarizeTaskContext chunks oversized slices to stay within compactor window', async () => {
  const calls: number[] = [];
  const compactor: TaskCompactor = {
    window: async () => 15_000,
    summarize: async ({ step }) => {
      calls.push(step);
      return {
        text: JSON.stringify({
          goal: 'Complete task',
          findings: [`Chunk ${step}`],
          completedWork: [`Processed step ${step}`],
          openQuestions: [],
          nextSteps: ['Continue'],
        }),
        familyId: 'test-family',
        fallbackFrom: null,
      };
    },
  };
  const fence: TaskCompactionFence = {
    workspaceId: 'ws-1',
    taskId: 'task-1',
    flowId: 'flow-1',
    generation: 0,
    step: 3,
  };
  const summarized = await summarizeTaskContext(
    compactor,
    fence,
    ['test-family'],
    null,
    [],
    [resultEntry(0, 20_000), resultEntry(1, 20_000), resultEntry(2, 20_000)],
  );
  assert.ok(calls.length >= 2);
  assert.equal(summarized.familyId, 'test-family');
  assert.equal(summarized.summary.goal, 'Complete task');
});

test('trimTaskResultsToBudget shrinks oversized results only until prompt fits window', () => {
  const results = [resultEntry(0, 120_000), resultEntry(1, 120_000)];
  const trimmed = trimTaskResultsToBudget(
    { task: 't' },
    results,
    prompt => Math.ceil(Buffer.byteLength(prompt, 'utf8') / 4),
    20_000,
    30,
  );
  assert.ok(trimmed.tokens <= 20_000);
  const parsed = JSON.parse(trimmed.prompt) as { results: Array<{ result: { truncated?: boolean } }> };
  assert.equal(parsed.results[0]!.result.truncated, true);
});
