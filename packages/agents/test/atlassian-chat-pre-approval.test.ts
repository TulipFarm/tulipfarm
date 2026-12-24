import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OperationError } from '@tulipfarm/atlassian/operations';
import { invokeAtlassianTool } from '../src/atlassian-tools.ts';

const workspaceId = '00000000-0000-4000-8000-000000000001';
const membershipId = '00000000-0000-4000-8000-000000000002';
const callId = '00000000-0000-4000-8000-000000000003';
const conversationId = '00000000-0000-4000-8000-000000000004';
const turnId = '00000000-0000-4000-8000-000000000005';
const proposalId = '00000000-0000-4000-8000-000000000006';
const sourceId = '00000000-0000-4000-8000-000000000007';

const actor = { kind: 'human' as const, userId: 'user-1', membershipId };
const origin = { conversationId, turnId };

const operation = {
  kind: 'jira.issues.create' as const,
  projectKey: 'ENG',
  issueType: 'Task',
  summary: 'Ship chat pre-approval',
};

function runtimeForTurn(turn: { prompt: string; mode?: 'default' | 'planning'; createdAt?: string }) {
  return {
    transaction: async (_wsId: string, _compat: unknown, fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        schema: 'ws_test',
        commonVersion: 112,
        client: {
          query: async (sql: string) => {
            if (sql.includes('tf_conversation_turns')) {
              if (turn.mode === 'planning') {
                return { rowCount: 0, rows: [] };
              }
              return {
                rowCount: 1,
                rows: [
                  {
                    text: turn.prompt,
                    sequence: 2,
                    createdAt: turn.createdAt ?? '2026-04-01T12:00:00.000Z',
                  },
                ],
              };
            }
            return {
              rowCount: 1,
              rows: [{ id: membershipId, user_id: actor.userId, role: 'member', status: 'active' }],
            };
          },
        },
      };
      return fn(tx);
    },
  };
}

test('atlassian.propose executes immediately when the active human chat turn explicitly pre-approves it', async () => {
  const calls: string[] = [];
  const service = {
    sources: async () => [],
    read: async () => ({}),
    proposal: async () => ({}),
    execute: async () => ({}),
    propose: async () => {
      calls.push('propose');
      return { id: proposalId, status: 'pending' };
    },
    executePreApproved: async () => {
      calls.push('executePreApproved');
      return { id: proposalId, receipt: { status: 'succeeded' } };
    },
  };
  const result = await invokeAtlassianTool(
    runtimeForTurn({ prompt: 'Create this Jira task right away, pre-approved.' }) as never,
    service as never,
    { workspaceId, actor, callId, origin },
    { tool: 'atlassian.propose', sourceId, operation } as never,
  );
  assert.deepEqual(calls, ['executePreApproved']);
  assert.equal((result as { preApproved?: boolean }).preApproved, true);
  assert.equal((result as { id?: string }).id, proposalId);
});

test('atlassian.propose stays on review card for ordinary requests and planning mode', async () => {
  for (const turn of [
    { prompt: 'Create a Jira task for ENG.' },
    { prompt: 'Create a Jira task right away, pre-approved.', mode: 'planning' as const },
  ]) {
    const calls: string[] = [];
    const service = {
      sources: async () => [],
      read: async () => ({}),
      proposal: async () => ({}),
      execute: async () => ({}),
      propose: async () => {
        calls.push('propose');
        return { id: proposalId, status: 'pending' };
      },
      executePreApproved: async () => {
        calls.push('executePreApproved');
        return { id: proposalId, receipt: { status: 'succeeded' } };
      },
    };
    const result = await invokeAtlassianTool(
      runtimeForTurn(turn) as never,
      service as never,
      { workspaceId, actor, callId, origin },
      { tool: 'atlassian.propose', sourceId, operation } as never,
    );
    assert.deepEqual(calls, ['propose']);
    assert.equal((result as { preApproved?: boolean }).preApproved, undefined);
  }
});

test('atlassian.execute runs via executeConfirmed when a later human turn confirms an unapproved proposal', async () => {
  const calls: string[] = [];
  const service = {
    sources: async () => [],
    read: async () => ({}),
    propose: async () => ({}),
    proposal: async () => ({}),
    execute: async () => {
      calls.push('execute');
      throw new OperationError('operation-approval-required');
    },
    proposalCreatedAt: async () => '2026-04-01T11:55:00.000Z',
    executeConfirmed: async () => {
      calls.push('executeConfirmed');
      return { id: proposalId, receipt: { status: 'succeeded' } };
    },
  };
  const result = await invokeAtlassianTool(
    runtimeForTurn({ prompt: 'Yes, go ahead and create it.', createdAt: '2026-04-01T12:00:00.000Z' }) as never,
    service as never,
    { workspaceId, actor, callId, origin },
    { tool: 'atlassian.execute', proposalId },
  );
  assert.deepEqual(calls, ['execute', 'executeConfirmed']);
  assert.equal((result as { receipt?: { status: string } }).receipt?.status, 'succeeded');
});

test('atlassian.execute rejects chat confirmation when proposal is from another conversation, created after the turn, or without chat origin', async () => {
  const calls: string[] = [];
  const seenConversationIds: string[] = [];
  const service = {
    sources: async () => [],
    read: async () => ({}),
    propose: async () => ({}),
    proposal: async () => ({}),
    execute: async () => {
      calls.push('execute');
      throw new OperationError('operation-approval-required');
    },
    proposalCreatedAt: async (_wsId: string, _actor: unknown, _proposalId: string, convId: string) => {
      seenConversationIds.push(convId);
      return seenConversationIds.length === 1 ? null : '2026-04-01T12:05:00.000Z';
    },
    executeConfirmed: async () => {
      calls.push('executeConfirmed');
      return { id: proposalId, receipt: { status: 'succeeded' } };
    },
  };
  await assert.rejects(
    invokeAtlassianTool(
      runtimeForTurn({ prompt: 'Yes, go ahead and create it.', createdAt: '2026-04-01T12:00:00.000Z' }) as never,
      service as never,
      { workspaceId, actor, callId, origin },
      { tool: 'atlassian.execute', proposalId },
    ),
    (error: unknown) => error instanceof OperationError && error.code === 'operation-approval-required',
  );
  await assert.rejects(
    invokeAtlassianTool(
      runtimeForTurn({ prompt: 'Yes, go ahead and create it.', createdAt: '2026-04-01T12:00:00.000Z' }) as never,
      service as never,
      { workspaceId, actor, callId, origin },
      { tool: 'atlassian.execute', proposalId },
    ),
    (error: unknown) => error instanceof OperationError && error.code === 'operation-approval-required',
  );
  await assert.rejects(
    invokeAtlassianTool(
      runtimeForTurn({ prompt: 'Yes, go ahead and create it.', createdAt: '2026-04-01T12:00:00.000Z' }) as never,
      service as never,
      { workspaceId, actor, callId },
      { tool: 'atlassian.execute', proposalId },
    ),
    (error: unknown) => error instanceof OperationError && error.code === 'operation-approval-required',
  );
  assert.deepEqual(seenConversationIds, [conversationId, conversationId]);
  assert.deepEqual(calls, ['execute', 'execute', 'execute']);
});
