import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { readRunReply, wakeRow } from '../src/row-assignments.ts';
import {
  MIN_HTTP_CHECK_INTERVAL_MS,
  cancelRowWaitConditions,
  createWaitConditionEvaluator,
  matchEmailWaitCondition,
  parseWaitForLine,
  replaceRowWaitConditions,
} from '../src/wait-conditions.ts';
import { createTableService } from '@tulipfarm/tables/service';
import { activeGeneration } from '@tulipfarm/tables/store';
import { budAgentActor, taskFields } from '@tulipfarm/tables/tasks-table';
import { commonCompatibility, createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';

async function setup(t: TestContext) {
  const db = await fixture();
  let runtime: ReturnType<typeof createWorkspaceRuntime> | undefined;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await loadPlatformBaseline(db.platform);
  const workspace = await db.create(await workspaceTableMigrations());
  const s = `"${workspace.names.schema}"`;
  runtime = createWorkspaceRuntime({
    resolveCredential: async () => ({
      workspaceId: workspace.id,
      generation: 1,
      connectionString: db.login(workspace),
    }),
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 30,
  });
  const query = <R extends Record<string, unknown>>(sql: string, params?: unknown[]) =>
    db.platform.query<R>(sql, params);
  const tableId = (
    await query<{ id: string }>(`SELECT core_definition->>'id' AS id FROM ${s}.tf_system_tables WHERE kind='tasks'`)
  ).rows[0]!.id;
  const { revision: tableRevision } = await runtime.transaction(workspace.id, commonCompatibility, tx =>
    activeGeneration(tx, tableId),
  );
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  return { runtime, workspace, tableId, tableRevision, tables, query, s };
}

test('parseWaitForLine and readRunReply parse email/http wait conditions and reject unsafe URLs', () => {
  assert.deepEqual(parseWaitForLine('WAIT_FOR: http https://status.example.com/visa/123'), {
    kind: 'http',
    url: 'https://status.example.com/visa/123',
  });
  assert.equal(parseWaitForLine('WAIT_FOR: http http://example.com/insecure'), null);
  assert.equal(parseWaitForLine('WAIT_FOR: http https://127.0.0.1/internal'), null);
  assert.equal(parseWaitForLine('WAIT_FOR: http https://169.254.169.254/latest/meta-data'), null);
  assert.equal(parseWaitForLine('WAIT_FOR: http https://localhost/admin'), null);

  assert.deepEqual(
    parseWaitForLine('WAIT_FOR: email from=consulate@brazil.gov.br subject="Visa Approved" thread=thr-99'),
    {
      kind: 'email',
      from: 'consulate@brazil.gov.br',
      subject: 'Visa Approved',
      threadId: 'thr-99',
    },
  );

  const reply = readRunReply(
    [
      'Submitted the visa application. Waiting for portal status change or confirmation email.',
      'STATUS: continue',
      'WAKE: 2026-12-20T12:00:00Z',
      'WAIT_FOR: http https://portal.example.gov/check/42',
      'WAIT_FOR: {"kind":"email","from":"consulate@example.gov","subject":"Visa"}',
    ].join('\n'),
    new Date('2026-12-08T12:00:00Z'),
  );
  assert.equal(reply.outcome, 'continue');
  assert.equal(reply.wakeAt?.toISOString(), '2026-12-20T12:00:00.000Z');
  assert.equal(reply.waitFor.length, 2);
  assert.equal(reply.note, 'Submitted the visa application. Waiting for portal status change or confirmation email.');

  assert.equal(
    matchEmailWaitCondition(
      { kind: 'email', from: 'consulate@example.gov', subject: 'Visa' },
      { messageId: 'm1', from: 'Consulate <consulate@example.gov>', subject: 'Your Visa Update' },
    ),
    true,
  );
  assert.equal(
    matchEmailWaitCondition(
      { kind: 'email', from: 'consulate@example.gov', subject: 'Visa' },
      { messageId: 'm2', from: 'other@example.com', subject: 'Your Visa Update' },
    ),
    false,
  );
});

test('HTTP and email wait conditions enforce 15-min interval, taint wake payloads, wake on change/match, and expire', async t => {
  const { runtime, workspace, tableId, tableRevision, tables, query, s } = await setup(t);
  const recordId = randomUUID();
  await tables.mutate(workspace.id, workspace.userId, {
    tableId,
    revision: tableRevision,
    kind: 'create',
    recordId,
    values: {
      [taskFields.title]: { kind: 'text', value: 'Watch visa portal' },
      [taskFields.assignee]: { kind: 'actor', actor: budAgentActor },
    },
  });
  await query(
    `UPDATE ${s}.tf_row_assignments SET run_state='waiting', pending_wakes=0 WHERE table_id=$1 AND row_id=$2`,
    [tableId, recordId],
  );

  let currentNow = new Date('2026-12-08T12:00:00Z');
  let httpHash = 'hash-initial';
  let httpCalls = 0;
  let inboundEmail: { messageId: string; from: string; subject: string; snippet: string } | null = null;

  await runtime.transaction(workspace.id, commonCompatibility, async tx => {
    await replaceRowWaitConditions(
      tx,
      tableId,
      recordId,
      [
        { kind: 'http', url: 'https://portal.example.gov/status/1' },
        { kind: 'email', from: 'consulate@example.gov', subject: 'Approved' },
      ],
      new Date('2026-12-15T12:00:00Z'),
      currentNow,
    );
  });

  const evaluator = createWaitConditionEvaluator({
    runtime,
    wakeRow,
    now: () => currentNow,
    checkHttp: async () => {
      httpCalls += 1;
      return { status: 200, hash: httpHash, excerpt: `Status payload ${httpHash}` };
    },
    checkEmail: async ({ spec }) => {
      if (inboundEmail && matchEmailWaitCondition(spec, inboundEmail)) {
        return { matched: inboundEmail, nextCursor: { seen: [inboundEmail.messageId] } };
      }
      return { matched: null, nextCursor: null };
    },
  });

  await evaluator.step(workspace.id);
  assert.equal(httpCalls, 1);
  let assignment = (
    await query<{ run_state: string; pending_wakes: number }>(
      `SELECT run_state, pending_wakes FROM ${s}.tf_row_assignments WHERE table_id=$1 AND row_id=$2`,
      [tableId, recordId],
    )
  ).rows[0]!;
  assert.equal(assignment.run_state, 'waiting');
  assert.equal(assignment.pending_wakes, 0);

  currentNow = new Date(currentNow.getTime() + 5 * 60 * 1000);
  await evaluator.step(workspace.id);
  assert.equal(httpCalls, 1);

  currentNow = new Date(currentNow.getTime() + MIN_HTTP_CHECK_INTERVAL_MS);
  await evaluator.step(workspace.id);
  assert.equal(httpCalls, 2);
  assignment = (
    await query<{ run_state: string; pending_wakes: number }>(
      `SELECT run_state, pending_wakes FROM ${s}.tf_row_assignments WHERE table_id=$1 AND row_id=$2`,
      [tableId, recordId],
    )
  ).rows[0]!;
  assert.equal(assignment.run_state, 'waiting');

  currentNow = new Date(currentNow.getTime() + MIN_HTTP_CHECK_INTERVAL_MS);
  httpHash = 'hash-approved';
  await evaluator.step(workspace.id);
  assert.equal(httpCalls, 3);
  assignment = (
    await query<{ run_state: string; pending_wakes: number }>(
      `SELECT run_state, pending_wakes FROM ${s}.tf_row_assignments WHERE table_id=$1 AND row_id=$2`,
      [tableId, recordId],
    )
  ).rows[0]!;
  assert.equal(assignment.run_state, 'queued');
  assert.equal(assignment.pending_wakes, 1);

  const threadEvents = (
    await query<{ body: string; event: Record<string, unknown> }>(
      `SELECT body, event FROM ${s}.tf_row_thread_items WHERE table_id=$1 AND row_id=$2 AND kind='event' AND event->>'kind'='wait_condition_matched'`,
      [tableId, recordId],
    )
  ).rows;
  assert.equal(threadEvents.length, 1);
  assert.match(threadEvents[0]!.body, /\[untrusted external content/);
  assert.equal(threadEvents[0]!.event.untrusted, true);

  await query(
    `UPDATE ${s}.tf_row_assignments SET run_state='waiting', pending_wakes=0 WHERE table_id=$1 AND row_id=$2`,
    [tableId, recordId],
  );
  inboundEmail = {
    messageId: 'msg-1',
    from: 'consulate@example.gov',
    subject: 'Visa Approved',
    snippet: 'Pick up your passport tomorrow.',
  };
  currentNow = new Date(currentNow.getTime() + 2 * 60 * 1000);
  await evaluator.step(workspace.id);
  assignment = (
    await query<{ run_state: string; pending_wakes: number }>(
      `SELECT run_state, pending_wakes FROM ${s}.tf_row_assignments WHERE table_id=$1 AND row_id=$2`,
      [tableId, recordId],
    )
  ).rows[0]!;
  assert.equal(assignment.run_state, 'queued');

  await runtime.transaction(workspace.id, commonCompatibility, async tx => {
    await replaceRowWaitConditions(
      tx,
      tableId,
      recordId,
      [{ kind: 'http', url: 'https://portal.example.gov/status/2' }],
      new Date('2026-12-09T00:00:00Z'),
      currentNow,
    );
  });
  currentNow = new Date('2026-12-10T00:00:00Z');
  await evaluator.step(workspace.id);
  const expiredState = (
    await query<{ state: string }>(
      `SELECT state FROM ${s}.tf_row_wait_conditions WHERE table_id=$1 AND row_id=$2 ORDER BY created_at DESC LIMIT 1`,
      [tableId, recordId],
    )
  ).rows[0]!.state;
  assert.equal(expiredState, 'expired');

  await runtime.transaction(workspace.id, commonCompatibility, async tx => {
    await replaceRowWaitConditions(
      tx,
      tableId,
      recordId,
      [{ kind: 'http', url: 'https://portal.example.gov/status/3' }],
      new Date('2026-12-20T00:00:00Z'),
      currentNow,
    );
    await cancelRowWaitConditions(tx, tableId, recordId);
  });
  const cancelledState = (
    await query<{ state: string }>(
      `SELECT state FROM ${s}.tf_row_wait_conditions WHERE table_id=$1 AND row_id=$2 ORDER BY created_at DESC LIMIT 1`,
      [tableId, recordId],
    )
  ).rows[0]!.state;
  assert.equal(cancelledState, 'cancelled');
});
