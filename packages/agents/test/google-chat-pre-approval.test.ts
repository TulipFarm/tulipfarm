import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GoogleLifecycleError } from '@tulipfarm/google-workspace/operations';
import { chatApproval, verifyChatPreApproval } from '../src/chat-action-review.ts';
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

function runtimeForTurn(turn: {
  prompt: string;
  mode?: 'default' | 'planning';
  createdAt?: string;
  status?: string;
  policy?: 'auto' | 'ask' | 'risk';
  earlier?: readonly string[];
}) {
  return {
    transaction: async (_wsId: string, _compat: unknown, fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        schema: 'ws_test',
        commonVersion: turn.policy ? 194 : 112,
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
            if (sql.includes('tf_bud_state')) return { rowCount: 0, rows: [] };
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
            if (sql.includes('tf_conversation_messages')) {
              const rows = (turn.earlier ?? []).map(text => ({ text }));
              return { rowCount: rows.length, rows };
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

test('external actions follow the workspace approval mode', async () => {
  const cases = [
    { prompt: 'Send a test email to test@example.com.', policy: 'auto', runs: true },
    { prompt: 'Cancel my 3pm meeting and email Sam. Can you do that?', policy: 'auto', runs: true },
    { prompt: 'Write the email but do not send it yet.', policy: 'auto', runs: false },
    { prompt: 'Email Sam, but ask me before publishing.', policy: 'auto', runs: false },
    { prompt: 'Draft an email to Sam and send it.', policy: 'auto', runs: true },
    { prompt: 'Create a draft PR for the fix.', policy: 'auto', runs: true },
    { prompt: "Don't email Sam yet, just write it.", policy: 'auto', runs: false },
    { prompt: 'Do not merge the PR.', policy: 'auto', runs: false },
    { prompt: 'Write a reply to Sam but save it as a draft.', policy: 'auto', runs: false },
    { prompt: 'Write the email, let me see it first.', policy: 'auto', runs: false },
    { prompt: 'Just draft an email to Sam.', policy: 'auto', runs: false },
    { prompt: 'Make it shorter.', earlier: ['Do not send the email yet.'], policy: 'auto', runs: false },
    { prompt: 'Yes, go ahead.', earlier: ['Do not send the email yet.'], policy: 'auto', runs: true },
    { prompt: 'Create the issue after my approval.', policy: 'auto', runs: false },
    { prompt: 'Send the email once I approve it.', policy: 'auto', runs: false },
    { prompt: 'Merge it only when I’ve reviewed the diff.', policy: 'auto', runs: false },
    { prompt: 'This needs my sign-off before it goes out.', policy: 'auto', runs: false },
    { prompt: 'Yes, go ahead.', earlier: ['Create the issue after my approval.'], policy: 'auto', runs: true },
    { prompt: 'Send the email without asking for my approval.', policy: 'auto', runs: true },
    {
      prompt: 'Add a subject line.',
      earlier: ['Send it now.', 'Do not send the email yet.'],
      policy: 'auto',
      runs: true,
    },
    { prompt: 'Send a test email to test@example.com.', policy: 'auto', mode: 'planning', runs: false },
    { prompt: 'Send a test email to test@example.com.', policy: 'ask', runs: false },
  ] as const;
  for (const { runs, ...turn } of cases)
    assert.equal(
      await verifyChatPreApproval(runtimeForTurn(turn) as never, workspaceId, actor, origin),
      runs,
      turn.prompt,
    );
});

test('risky-action mode lets low-risk chat actions run, asks for risky ones, and still honours “show me first”', async () => {
  for (const [prompt, risk, expected] of [
    ['Add a row to my sheet.', 'low', 'policy'],
    ['Email Sam the update.', 'high', null],
    ['Write a reply to Sam, but let me see it first.', 'low', null],
    ['Send the email without asking for my approval.', 'high', 'person'],
    ['Send this now, I approve.', 'high', 'person'],
    ["Draft a reply to Sam. Don't send it.", 'high', null],
  ] as const)
    assert.equal(
      await chatApproval(runtimeForTurn({ prompt, policy: 'risk' }) as never, workspaceId, actor, origin, risk),
      expected,
      prompt,
    );
});

test('refusing to send holds the message but not the draft of it', async () => {
  for (const policy of ['auto', 'risk'] as const)
    for (const [prompt, expected] of [
      ["Draft a reply to Sam. Don't send it.", 'policy'],
      ['Write the email but do not send it yet.', 'policy'],
      ['Write a reply to Sam but save it as a draft.', 'policy'],
      ['Just draft an email to Sam.', 'policy'],
      ["Draft the email, I'll send it myself.", 'policy'],
      ["Draft an invite email, but don't create the event.", null],
      ['Hold off for now.', null],
      ['Draft a reply for my review.', null],
      ["Don't create it yet.", null],
      ['Draft it after my approval.', null],
    ] as const)
      assert.equal(
        await chatApproval(runtimeForTurn({ prompt, policy }) as never, workspaceId, actor, origin, 'low'),
        expected,
        `${policy}: ${prompt}`,
      );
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

for (const policy of ['auto', 'ask'] as const)
  test(`a task Google write in ${policy} mode ${policy === 'auto' ? 'runs without asking' : 'still asks'}`, async () => {
    const calls: string[] = [];
    const factory = () => ({
      propose: async () => {
        calls.push('propose');
        return { id: proposalId, operation: sendOperation, decision: null, receipt: null };
      },
      executePreApproved: async () => {
        calls.push('executePreApproved');
        return { proposalId, receipt: { status: 'succeeded' } };
      },
      execute: async () => {
        throw new GoogleLifecycleError('operation-approval-required');
      },
      executeAuto: async () => {
        if (policy !== 'auto') throw new GoogleLifecycleError('operation-approval-required');
        calls.push('executeAuto');
        return { id: proposalId, operation: sendOperation, decision: null, receipt: { status: 'succeeded' } };
      },
    });
    const run = (call: object) =>
      invokeGoogleTool(
        runtimeForTurn({ prompt: 'unused', policy }) as never,
        factory as never,
        { workspaceId, actor, callId, task: true },
        call as never,
      );
    await run({ tool: 'google.propose', operation: sendOperation });
    const executed = await run({ tool: 'google.execute', proposalId });
    assert.deepEqual(calls, policy === 'auto' ? ['executePreApproved', 'executeAuto'] : ['propose']);
    assert.equal(executed.error, policy === 'auto' ? undefined : 'operation-approval-required');
  });
