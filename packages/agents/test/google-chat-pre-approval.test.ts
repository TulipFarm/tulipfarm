import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GoogleLifecycleError } from '@tulipfarm/google-workspace/operations';
import { invokeGoogleTool } from '../src/google-tools.ts';

const workspaceId = '00000000-0000-4000-8000-000000000001';
const membershipId = '00000000-0000-4000-8000-000000000002';
const callId = '00000000-0000-4000-8000-000000000003';
const conversationId = '00000000-0000-4000-8000-000000000004';
const turnId = '00000000-0000-4000-8000-000000000005';
const proposalId = '00000000-0000-4000-8000-000000000006';

const actor = { kind: 'human' as const, userId: 'user-1', membershipId };
const origin = { kind: 'chat-turn' as const, conversationId, turnId };

const sendOperation = {
  kind: 'gmail.messages.send' as const,
  to: ['test@example.com'],
  subject: 'Hello',
  body: 'Test email',
};

function runtimeForTurn(turn: { prompt: string; mode?: 'default' | 'planning'; createdAt?: string; status?: string }) {
  return {
    transaction: async (_wsId: string, _compat: unknown, fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        schema: 'ws_test',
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
              rows: [
                {
                  id: membershipId,
                  user_id: actor.userId,
                  role: 'member',
                  status: 'active',
                },
              ],
            };
          },
        },
      };
      return fn(tx);
    },
  };
}

test('google.propose executes immediately when the active human chat turn explicitly pre-approves it', async () => {
  const calls: string[] = [];
  const factory = () => ({
    propose: async () => {
      calls.push('propose');
      return { id: proposalId, operation: sendOperation, decision: null, receipt: null };
    },
    executePreApproved: async (_wsId: string, _userId: string, input: { operation: unknown }) => {
      calls.push('executePreApproved');
      return {
        id: proposalId,
        operation: input.operation,
        decision: null,
        receipt: { status: 'succeeded', result: { id: 'msg-1' } },
      };
    },
  });
  const result = await invokeGoogleTool(
    runtimeForTurn({
      prompt: 'Please send a test email right away, it is approved from my side.',
    }) as never,
    factory as never,
    { workspaceId, actor, callId, origin },
    { tool: 'google.propose', operation: sendOperation },
  );
  assert.deepEqual(calls, ['executePreApproved']);
  assert.equal(result.error, undefined);
  assert.equal((result.data as { preApproved?: boolean }).preApproved, true);
  assert.equal((result.data as { id?: string }).id, proposalId);
});

test('google.propose stays on review card for ordinary requests and planning mode', async () => {
  for (const turn of [
    { prompt: 'Send a test email to test@example.com.' },
    { prompt: 'Send a test email right away, pre-approved.', mode: 'planning' as const },
  ]) {
    const calls: string[] = [];
    const factory = () => ({
      propose: async () => {
        calls.push('propose');
        return { id: proposalId, operation: sendOperation, decision: null, receipt: null };
      },
      executePreApproved: async () => {
        calls.push('executePreApproved');
        return { id: proposalId, operation: sendOperation, decision: null, receipt: { status: 'succeeded' } };
      },
    });
    const result = await invokeGoogleTool(
      runtimeForTurn(turn) as never,
      factory as never,
      { workspaceId, actor, callId, origin },
      { tool: 'google.propose', operation: sendOperation },
    );
    assert.deepEqual(calls, ['propose']);
    assert.equal(result.error, undefined);
    assert.equal((result.data as { preApproved?: boolean }).preApproved, undefined);
  }
});

test('google.execute runs via executeConfirmed when a later human turn confirms an unapproved proposal', async () => {
  const calls: string[] = [];
  const factory = () => ({
    execute: async () => {
      calls.push('execute');
      throw new GoogleLifecycleError('operation-approval-required');
    },
    proposalCreatedAt: async () => '2026-04-01T11:55:00.000Z',
    executeConfirmed: async () => {
      calls.push('executeConfirmed');
      return {
        id: proposalId,
        operation: sendOperation,
        decision: null,
        receipt: { status: 'succeeded', result: { id: 'msg-2' } },
      };
    },
  });
  const result = await invokeGoogleTool(
    runtimeForTurn({
      prompt: 'Yes, go ahead and send it.',
      createdAt: '2026-04-01T12:00:00.000Z',
    }) as never,
    factory as never,
    { workspaceId, actor, callId, origin },
    { tool: 'google.execute', proposalId },
  );
  assert.deepEqual(calls, ['execute', 'executeConfirmed']);
  assert.equal(result.error, undefined);
  assert.equal((result.data as { receipt?: { status: string } }).receipt?.status, 'succeeded');
});

test('google.execute rejects chat confirmation when proposal was created after the turn or without chat origin', async () => {
  const calls: string[] = [];
  const factory = () => ({
    execute: async () => {
      calls.push('execute');
      throw new GoogleLifecycleError('operation-approval-required');
    },
    proposalCreatedAt: async () => '2026-04-01T12:05:00.000Z',
    executeConfirmed: async () => {
      calls.push('executeConfirmed');
      return { id: proposalId, operation: sendOperation, decision: null, receipt: { status: 'succeeded' } };
    },
  });
  const sameTurnResult = await invokeGoogleTool(
    runtimeForTurn({
      prompt: 'Yes, go ahead and send it.',
      createdAt: '2026-04-01T12:00:00.000Z',
    }) as never,
    factory as never,
    { workspaceId, actor, callId, origin },
    { tool: 'google.execute', proposalId },
  );
  assert.equal(sameTurnResult.error, 'operation-approval-required');

  const noOriginResult = await invokeGoogleTool(
    runtimeForTurn({
      prompt: 'Yes, go ahead and send it.',
      createdAt: '2026-04-01T12:00:00.000Z',
    }) as never,
    factory as never,
    { workspaceId, actor, callId },
    { tool: 'google.execute', proposalId },
  );
  assert.equal(noOriginResult.error, 'operation-approval-required');
  assert.deepEqual(calls, ['execute', 'execute']);
});
