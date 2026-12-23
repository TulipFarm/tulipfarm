import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccessDenied, ReplyStopped } from '@tulipfarm/access';
import { createSubagentPool } from '@tulipfarm/agents/subagents';
import { createSubagentDelegation, type SubagentDelegationOptions } from '../src/subagent-composition.ts';

const budgets = { taskActiveMilliseconds: 60_000 };

function delegate(beat: Error) {
  let loading = true;
  const runtime = {
    transaction: async () => {
      if (!loading) throw beat;
      loading = false;
      await new Promise(resolve => setTimeout(resolve, 60));
      return budgets;
    },
  };
  const delegation = createSubagentDelegation({
    runtime,
    family: 'test',
    offered: new Set(),
    pool: createSubagentPool(),
    resultBytes: 10_000,
    sequence: 1,
    heartbeatMs: 5,
  } as unknown as SubagentDelegationOptions);
  return delegation(
    {
      workspaceId: 'workspace',
      callId: 'call',
      origin: { conversationId: 'conversation', turnId: 'turn', sources: [] },
    } as unknown as Parameters<typeof delegation>[0],
    {
      agents: [{ kind: 'helper', name: 'Reader', role: 'Reads', task: 'Read', tools: ['search'] }],
    } as unknown as Parameters<typeof delegation>[1],
  );
}

test('a delegation ended by a member stopping the reply keeps that reason', async () => {
  const stopped = new ReplyStopped();
  await assert.rejects(delegate(stopped), error => error === stopped);
});

test('a delegation whose reply can no longer be checked is still refused', async () => {
  await assert.rejects(delegate(new Error('connection lost')), AccessDenied);
});
