import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OperationError } from '@tulipfarm/atlassian/operations';
import { invokeAgentChatTool } from '../src/agent-chat-tools.ts';
import { invokeAtlassianTool } from '../src/atlassian-tools.ts';

const workspaceId = '00000000-0000-4000-8000-000000000001';
const membershipId = '00000000-0000-4000-8000-000000000002';
const callId = '00000000-0000-4000-8000-000000000003';
const conversationId = '00000000-0000-4000-8000-000000000004';
const turnId = '00000000-0000-4000-8000-000000000005';
const proposalId = '00000000-0000-4000-8000-000000000006';
const agentId = '00000000-0000-4000-8000-000000000008';
const accountId = '00000000-0000-4000-8000-000000000009';
const sourceId = '00000000-0000-4000-8000-000000000007';

const actor = { kind: 'human' as const, userId: 'user-1', membershipId };
const origin = { conversationId, turnId };

const operation = {
  kind: 'jira.issues.create' as const,
  projectKey: 'ENG',
  issueType: 'Task',
  summary: 'Ship chat pre-approval',
};

function runtimeForTurn(turn: {
  prompt: string;
  mode?: 'default' | 'planning';
  createdAt?: string;
  policy?: 'auto' | 'ask';
}) {
  return {
    transaction: async (_wsId: string, _compat: unknown, fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        schema: 'ws_test',
        commonVersion: turn.policy ? 175 : 112,
        client: {
          query: async (sql: string) => {
            if (sql.includes('tf_action_review')) {
              const ask = turn.policy === 'ask';
              return {
                rowCount: 1,
                rows: [
                  {
                    mode: turn.policy,
                    revision: 1,
                    rule: ask ? 'Ask before creating tables' : null,
                    interpretation: ask ? 'Ask before creating tables' : null,
                    actions: ask ? ['create-table'] : [],
                  },
                ],
              };
            }
            if (sql.includes('tf_atlassian_proposals'))
              return { rowCount: 1, rows: [{ source_id: sourceId, account_generation: 1, grants_version: 1 }] };
            if (sql.includes('tf_atlassian_sources'))
              return {
                rowCount: 1,
                rows: [{ account_id: accountId, generation: 1, grants_version: 1, binding: { kind: 'jira' } }],
              };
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

for (const policy of ['auto', 'ask'] as const)
  test(`a task Atlassian write in ${policy} mode ${policy === 'auto' ? 'runs without asking' : 'still asks'}`, async () => {
    const calls: string[] = [];
    const service = {
      propose: async () => {
        calls.push('propose');
        return { id: proposalId, status: 'pending' };
      },
      executePreApproved: async (_workspaceId: string, _actor: unknown, _input: unknown, approval: string) => {
        calls.push(`executePreApproved:${approval}`);
        return { id: proposalId, receipt: { status: 'succeeded' } };
      },
      execute: async () => {
        throw new OperationError('operation-approval-required');
      },
      executeForPerson: async () => {
        if (policy !== 'auto') throw new OperationError('operation-approval-required');
        calls.push('executeForPerson');
        return { status: 'succeeded' };
      },
    };
    const run = (call: object) =>
      invokeAgentChatTool({
        runtime: runtimeForTurn({ prompt: 'unused', policy }) as never,
        chatTools: { atlassian: service as never },
        telemetryRuntime: 'task',
        workspaceId,
        actor,
        callId,
        agentId,
        taskId: null,
        call: call as never,
      });
    await run({ tool: 'atlassian.propose', sourceId, operation });
    const executed = run({ tool: 'atlassian.execute', proposalId });
    if (policy === 'auto') await executed;
    else await assert.rejects(executed, { code: 'operation-approval-required' });
    assert.deepEqual(calls, policy === 'auto' ? ['executePreApproved:person', 'executeForPerson'] : ['propose']);
  });
