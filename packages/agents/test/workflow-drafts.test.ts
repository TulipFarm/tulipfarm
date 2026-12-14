import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authoringProposalSchema, draftOutcomeSchema, isWorkflowRun } from '../src/draft-contracts.ts';
import { readOnlyTools } from '../src/tools-catalog.ts';
import { discoverTools, parseToolCall } from '../src/tools.ts';
import {
  nextWorkflowRun,
  previewWorkflowRun,
  previewWorkflowRuns,
  workflowDefinitionProblem,
} from '../src/workflow-drafts.ts';

const weekdayReview = {
  version: 1,
  name: 'Review open tickets',
  triggers: [{ id: 'cron', kind: 'cron', expression: '0 9 * * 1-5', timezone: 'America/New_York' }],
  steps: [{ id: 'review', kind: 'human', prompt: 'Review open tickets.', timeoutSeconds: 86400 }],
};

test('chat and granted saved agents offer workflow tools while ungranted agents cannot call them', () => {
  const chat = discoverTools({ kind: 'chat' }).map(tool => tool.name);
  for (const name of [
    'workflows.list',
    'workflows.read',
    'workflows.providers',
    'workflows.draft',
    'workflows.runs',
    'workflows.run',
    'workflows.retry',
    'workflows.start',
    'workflows.cancel',
  ])
    assert.ok(chat.includes(name), name);
  const call = { tool: 'workflows.draft', definition: JSON.stringify(weekdayReview), activate: true };
  assert.deepEqual(parseToolCall(call, { kind: 'chat' }), call);
  assert.deepEqual(parseToolCall(call, { kind: 'agent', tools: ['workflows.draft'] }), call);
  assert.throws(() => parseToolCall(call, { kind: 'agent', tools: ['workflows.list'] }));
  assert.deepEqual(
    discoverTools({ kind: 'agent', tools: ['workflows.list', 'workflows.runs', 'workflows.retry'] }).map(
      tool => tool.name,
    ),
    ['workflows.list', 'workflows.runs', 'workflows.retry'],
  );
});

test('workflow run tools validate arguments, read-only classification, and review proposals', () => {
  const workflowId = '11111111-1111-4111-8111-111111111111';
  const runId = '22222222-2222-4222-8222-222222222222';
  const revision = '33333333-3333-4333-8333-333333333333';

  assert.equal(readOnlyTools.has('workflows.runs'), true);
  assert.equal(readOnlyTools.has('workflows.run'), true);
  assert.equal(readOnlyTools.has('workflows.retry'), false);
  assert.equal(readOnlyTools.has('workflows.start'), false);
  assert.equal(readOnlyTools.has('workflows.cancel'), false);

  assert.deepEqual(
    parseToolCall({ tool: 'workflows.runs', workflowId, status: 'failed', triggerId: 'cron' }, { kind: 'chat' }),
    { tool: 'workflows.runs', workflowId, status: 'failed', triggerId: 'cron' },
  );
  assert.deepEqual(parseToolCall({ tool: 'workflows.run', workflowId, runId }, { kind: 'chat' }), {
    tool: 'workflows.run',
    workflowId,
    runId,
  });
  assert.deepEqual(parseToolCall({ tool: 'workflows.retry', workflowId, runIds: [runId] }, { kind: 'chat' }), {
    tool: 'workflows.retry',
    workflowId,
    runIds: [runId],
  });
  assert.deepEqual(
    parseToolCall({ tool: 'workflows.start', workflowId, input: JSON.stringify({ source: 'chat' }) }, { kind: 'chat' }),
    { tool: 'workflows.start', workflowId, input: JSON.stringify({ source: 'chat' }) },
  );
  assert.deepEqual(parseToolCall({ tool: 'workflows.cancel', workflowId, runIds: [runId] }, { kind: 'chat' }), {
    tool: 'workflows.cancel',
    workflowId,
    runIds: [runId],
  });

  assert.throws(() => parseToolCall({ tool: 'workflows.retry', workflowId, runIds: [] }, { kind: 'chat' }));
  assert.throws(() =>
    parseToolCall(
      { tool: 'workflows.retry', workflowId, runIds: Array.from({ length: 21 }, () => runId) },
      { kind: 'chat' },
    ),
  );
  assert.throws(() => parseToolCall({ tool: 'workflows.runs', workflowId, status: 'unknown' }, { kind: 'chat' }));
  assert.deepEqual(
    parseToolCall(
      { tool: 'workflows.retry', workflowId, runIds: [runId] },
      { kind: 'agent', tools: ['workflows.retry'] },
    ),
    { tool: 'workflows.retry', workflowId, runIds: [runId] },
  );
  assert.throws(() =>
    parseToolCall(
      { tool: 'workflows.retry', workflowId, runIds: [runId] },
      { kind: 'agent', tools: ['workflows.runs'] },
    ),
  );

  const retryProposal = authoringProposalSchema.parse({
    kind: 'workflow-run-retry',
    targetId: workflowId,
    input: {
      workflowName: 'Review open tickets',
      willEnableWorkflow: true,
      runs: [{ id: runId, status: 'failed', error: 'timeout', createdAt: '2026-10-08T12:00:00.000Z' }],
    },
  });
  assert.equal(isWorkflowRun(retryProposal), true);

  const startProposal = authoringProposalSchema.parse({
    kind: 'workflow-run-start',
    targetId: workflowId,
    input: { workflowName: 'Review open tickets', input: { source: 'chat' } },
  });
  assert.equal(isWorkflowRun(startProposal), true);

  const cancelProposal = authoringProposalSchema.parse({
    kind: 'workflow-run-cancel',
    targetId: workflowId,
    input: {
      workflowName: 'Review open tickets',
      runs: [{ id: runId, status: 'waiting', createdAt: '2026-10-08T12:00:00.000Z' }],
    },
  });
  assert.equal(isWorkflowRun(cancelProposal), true);

  assert.deepEqual(
    draftOutcomeSchema.parse({
      kind: 'workflow-run-retry',
      workflowId,
      runs: [{ sourceRunId: runId, runId: revision }],
    }),
    {
      kind: 'workflow-run-retry',
      workflowId,
      runs: [{ sourceRunId: runId, runId: revision }],
    },
  );
  assert.deepEqual(
    draftOutcomeSchema.parse({
      kind: 'workflow-run-start',
      workflowId,
      runId,
    }),
    {
      kind: 'workflow-run-start',
      workflowId,
      runId,
    },
  );
  assert.deepEqual(
    draftOutcomeSchema.parse({
      kind: 'workflow-run-cancel',
      workflowId,
      runIds: [runId],
    }),
    {
      kind: 'workflow-run-cancel',
      workflowId,
      runIds: [runId],
    },
  );
});

test('weekday 9am New York runs at the next weekday morning in New York time', () => {
  assert.equal(
    nextWorkflowRun(weekdayReview.triggers[0], new Date('2026-10-08T12:00:00Z')),
    '2026-10-08T13:00:00.000Z',
  );
  assert.equal(
    nextWorkflowRun(weekdayReview.triggers[0], new Date('2026-10-09T14:00:00Z')),
    '2026-10-12T13:00:00.000Z',
  );
  assert.equal(
    nextWorkflowRun({ ...weekdayReview.triggers[0] }, new Date('2026-12-04T15:00:00Z')),
    '2026-12-07T14:00:00.000Z',
  );
  assert.equal(nextWorkflowRun({ kind: 'event', name: 'review_requested' }), null);
  assert.equal(
    previewWorkflowRun({ kind: 'once', at: '2026-10-01T00:00:00Z' }, new Date('2026-10-08T12:00:00Z')),
    null,
    'a passed one-time run is never promised',
  );
  assert.equal(
    previewWorkflowRun({ kind: 'once', at: '2026-10-09T00:00:00Z' }, new Date('2026-10-08T12:00:00Z')),
    '2026-10-09T00:00:00.000Z',
  );
});

test('a workflow with several triggers shows its earliest next run', () => {
  const now = new Date('2026-10-08T12:00:00Z');
  assert.equal(
    previewWorkflowRuns(
      [
        weekdayReview.triggers[0],
        { id: 'hourly', kind: 'interval', minutes: 60 },
        { id: 'past', kind: 'once', at: '2026-10-01T00:00:00Z' },
        { id: 'inbound', kind: 'webhook' },
      ],
      now,
    ),
    '2026-10-08T13:00:00.000Z',
  );
  assert.equal(previewWorkflowRuns([{ id: 'inbound', kind: 'webhook' }], now), null);
  assert.equal(previewWorkflowRuns([], now), null);
});

test('drafts reject schedules the scheduler cannot run', () => {
  const now = new Date('2026-10-08T12:00:00Z');
  assert.equal(workflowDefinitionProblem(weekdayReview, now), null);
  assert.equal(
    workflowDefinitionProblem(
      {
        ...weekdayReview,
        triggers: [{ id: 'cron', kind: 'cron', expression: '0 9 * * 1-5', timezone: 'Mars/Olympus' }],
      },
      now,
    )?.error,
    'invalid-schedule',
  );
  assert.equal(
    workflowDefinitionProblem(
      { ...weekdayReview, triggers: [{ id: 'once', kind: 'once', at: '2026-10-01T00:00:00Z' }] },
      now,
    )?.error,
    'schedule-in-past',
  );
  assert.equal(
    workflowDefinitionProblem(
      {
        ...weekdayReview,
        triggers: [...weekdayReview.triggers, { id: 'once', kind: 'once', at: '2026-10-01T00:00:00Z' }],
      },
      now,
    )?.error,
    'schedule-in-past',
    'every trigger is checked, not only the first',
  );
  assert.equal(
    workflowDefinitionProblem(
      {
        ...weekdayReview,
        triggers: [
          {
            id: 'provider',
            kind: 'provider',
            integrationId: '11111111-1111-4111-8111-111111111111',
            event: 'created',
            minutes: 15,
          },
        ],
      },
      now,
    ),
    null,
    'provider drafts use the configured-source authorization check',
  );
  const record = {
    kind: 'record',
    tableId: '22222222-2222-4222-8222-222222222222',
    field: {
      kind: 'date',
      fieldId: '33333333-3333-4333-8333-333333333333',
      offset: { direction: 'before', amount: 1, unit: 'days' },
      time: '09:00',
      timezone: 'America/New_York',
    },
  };
  assert.equal(
    workflowDefinitionProblem({ ...weekdayReview, triggers: [{ id: 'record', ...record }] }, now),
    null,
    'record-date triggers can be drafted; their table and field are checked against the workspace',
  );
  assert.equal(previewWorkflowRun(record, now), null, 'each row sets its own run time');
});

test('drafts reject code and coding steps unless an execution backend is configured', () => {
  const now = new Date('2026-10-08T12:00:00Z');
  const code = {
    ...weekdayReview,
    steps: [
      { id: 'total', kind: 'code', language: 'python', source: 'return input', input: { kind: 'input', path: [] } },
    ],
  };
  assert.equal(workflowDefinitionProblem(code, now, false)?.error, 'code-steps-unavailable');
  assert.equal(workflowDefinitionProblem(code, now, true), null);
  assert.equal(workflowDefinitionProblem(weekdayReview, now, false), null);
  const coding = {
    ...weekdayReview,
    steps: [
      {
        id: 'fix',
        kind: 'coding',
        agent: 'claude-code',
        repository: { kind: 'literal', value: 'octo/app' },
        prompt: { kind: 'literal', value: 'Fix the bug.' },
      },
    ],
  };
  assert.equal(workflowDefinitionProblem(coding, now, false)?.error, 'coding-steps-unavailable');
  assert.equal(workflowDefinitionProblem(coding, now, true), null);
});

test('drafts accept Slack text that comes from HTTP or code output', () => {
  const now = new Date('2026-10-08T12:00:00Z');
  const destinationId = '11111111-1111-4111-8111-111111111111';
  const fetch = { id: 'fetch', kind: 'http', method: 'GET', url: 'https://api.github.com/orgs/example/repos' };
  const slack = text => ({ id: 'notify', kind: 'slack-message', destinationId, text });
  const draft = steps => workflowDefinitionProblem({ ...weekdayReview, steps }, now, true)?.error;
  assert.equal(draft([fetch, slack({ kind: 'step', step: 'fetch', path: ['body'] })]), undefined);
  assert.equal(
    draft([
      fetch,
      { id: 'shape', kind: 'transform', fields: { text: { kind: 'step', step: 'fetch', path: ['body'] } } },
      slack({ kind: 'step', step: 'shape', path: ['text'] }),
    ]),
    undefined,
  );
  assert.equal(
    draft([
      fetch,
      {
        id: 'format',
        kind: 'code',
        language: 'python',
        source: 'return input',
        input: { kind: 'step', step: 'fetch', path: [] },
      },
      slack({ kind: 'step', step: 'format', path: [] }),
    ]),
    undefined,
  );
  assert.equal(draft([fetch, slack({ kind: 'literal', value: 'Daily check done.' })]), undefined);
});
