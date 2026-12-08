import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { lockAndResolveHuman } from '@tulipfarm/access';
import { slackCredentialCipher } from '@tulipfarm/slack';
import { createWorkspaceRuntime, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { createTableService } from '@tulipfarm/tables/service';
import { activeGeneration } from '@tulipfarm/tables/store';
import { budAgentActor, taskFields } from '@tulipfarm/tables/tasks-table';
import { markTaskPrivate } from '@tulipfarm/tables/task-privacy';
import { enqueueTaskOriginUpdate, readTaskOrigin, recordTaskOrigin } from '@tulipfarm/tables/task-origin';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createInboxSlackNotifier } from '../src/inbox-slack.ts';
import { createRowAssignments } from '../src/row-assignments.ts';
import { activeOriginTasksContext, routeOriginReply } from '../src/task-origin-routing.ts';
import { createAgentTasks } from '../src/tasks.ts';

const testKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

async function setup(t: test.TestContext) {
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
  const query = async (sql: string, params?: unknown[]) => (await db.platform.query(sql, params)).rows;
  const otherUserId = randomUUID();
  const otherMembershipId = randomUUID();
  await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'member')`, [
    otherMembershipId,
    otherUserId,
  ]);
  const [{ id: tableId }] = (await query(
    `SELECT core_definition->>'id' AS id FROM ${s}.tf_system_tables WHERE kind='tasks'`,
  )) as [{ id: string }];
  const { revision: tableRevision } = await runtime.transaction(workspace.id, commonCompatibility, tx =>
    activeGeneration(tx, tableId),
  );
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  return { runtime, workspace, otherUserId, otherMembershipId, tableId, tableRevision, tables, query, s };
}

test('tasks linked to a Slack origin channel push milestone updates to the thread and route replies back', async t => {
  const { runtime, workspace, otherUserId, tableId, tableRevision, tables, query, s } = await setup(t);
  const cipher = slackCredentialCipher({ activeKeyId: 'k1', keys: { k1: testKey } });
  const appId = 'A01TESTAPP';
  const installationId = randomUUID();
  const botCredential = cipher.encrypt(
    { workspaceId: workspace.id, installationId, generation: 1, kind: 'bot' },
    'xoxb-test-token',
  );
  await query(
    `INSERT INTO ${s}.tf_slack_installations(id,app_id,team_id,bot_user_id,generation,state,scopes,bot_credential,accepts_events_after)
     VALUES($1,$2,'T01TEST','U01BOT',1,'active',ARRAY['chat:write'],$3,0)`,
    [installationId, appId, JSON.stringify(botCredential)],
  );
  const identityId = randomUUID();
  await query(
    `INSERT INTO ${s}.tf_slack_identities(id,installation_id,generation,membership_id,user_id,slack_user_id,state)
     VALUES($1,$2,1,$3,$4,'U01OWNER','consent-required')`,
    [identityId, installationId, workspace.membershipId, workspace.userId],
  );
  const conversationId = randomUUID();
  await query(
    `INSERT INTO ${s}.tf_conversations(id,owner_user_id,owner_membership_id,kind) VALUES($1,$2,$3,'private')`,
    [conversationId, workspace.userId, workspace.membershipId],
  );
  await query(
    `INSERT INTO ${s}.tf_slack_dm_roots(conversation_id,identity_id,installation_id,generation,channel,root_ts)
     VALUES($1,$2,$3,1,'D01ORIGIN','1700000000.000100')`,
    [conversationId, identityId, installationId],
  );

  const recordId = randomUUID();
  await tables.mutate(workspace.id, workspace.userId, {
    tableId,
    revision: tableRevision,
    kind: 'create',
    recordId,
    values: {
      [taskFields.title]: { kind: 'text', value: 'File Brazil visa' },
      [taskFields.assignee]: { kind: 'actor', actor: budAgentActor },
    },
  });
  await runtime.transaction(workspace.id, commonCompatibility, async tx => {
    await markTaskPrivate(tx, {
      tableId,
      rowId: recordId,
      ownerMembershipId: workspace.membershipId,
      originConversationId: conversationId,
    });
    await recordTaskOrigin(tx, {
      tableId,
      rowId: recordId,
      conversationId,
      creatorMembershipId: workspace.membershipId,
    });
  });

  const origin = await runtime.transaction(workspace.id, commonCompatibility, tx =>
    readTaskOrigin(tx, tableId, recordId),
  );
  assert.equal(origin?.channelKind, 'slack');
  assert.equal(origin?.slackChannel, 'D01ORIGIN');
  assert.equal(origin?.slackThreadTs, '1700000000.000100');

  const agentTasks = createAgentTasks(runtime);
  const assignments = createRowAssignments({
    runtime,
    start: (wsId, userId, input) => agentTasks.startForWorkflow(wsId, userId, input),
    pause: async () => {},
    wake: async () => {},
  });
  await assignments.step(workspace.id);

  const posted: { channel: string; thread_ts?: string; text: string }[] = [];
  const notifier = createInboxSlackNotifier({
    runtime,
    appId,
    cipher,
    rowLink: async () => 'https://app.tulipfarm.ai/row',
    taskLink: async (_wsId, key) => `https://app.tulipfarm.ai/tasks/${key}`,
    fetcher: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { channel: string; thread_ts?: string; text: string };
      posted.push(body);
      return new Response(JSON.stringify({ ok: true, channel: body.channel, ts: '1700000001.000200' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
  });

  const sentCount = await notifier.notify(workspace.id);
  assert.equal(sentCount, 1);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.channel, 'D01ORIGIN');
  assert.equal(posted[0]?.thread_ts, '1700000000.000100');
  assert.match(posted[0]?.text ?? '', /Working/);

  const ownerContext = await runtime.transaction(workspace.id, commonCompatibility, async tx => {
    const actor = await lockAndResolveHuman(tx, workspace.userId);
    return activeOriginTasksContext(tx, actor, conversationId);
  });
  assert.match(ownerContext ?? '', /File Brazil visa/);

  const otherContext = await runtime.transaction(workspace.id, commonCompatibility, async tx => {
    const actor = await lockAndResolveHuman(tx, otherUserId);
    return activeOriginTasksContext(tx, actor, conversationId);
  });
  assert.equal(otherContext, null);

  const otherReply = await runtime.transaction(workspace.id, commonCompatibility, async tx => {
    const actor = await lockAndResolveHuman(tx, otherUserId);
    return routeOriginReply(tx, actor, {
      text: 'Trying to inject into private task',
      slackChannel: 'D01ORIGIN',
      replyToTs: '1700000001.000200',
    });
  });
  assert.equal(otherReply.routed, false);

  const routedByTs = await runtime.transaction(workspace.id, commonCompatibility, async tx => {
    const actor = await lockAndResolveHuman(tx, workspace.userId);
    return routeOriginReply(tx, actor, {
      text: 'Use my passport ending in 4821',
      slackChannel: 'D01ORIGIN',
      replyToTs: '1700000001.000200',
    });
  });
  assert.equal(routedByTs.routed, true);
  assert.equal(routedByTs.rowId, recordId);

  const routedByKey = await runtime.transaction(workspace.id, commonCompatibility, async tx => {
    const actor = await lockAndResolveHuman(tx, workspace.userId);
    return routeOriginReply(tx, actor, {
      text: `${routedByTs.key ?? 'TUL-1'} travel dates are June 10-20`,
    });
  });
  assert.equal(routedByKey.routed, true);
  assert.equal(routedByKey.rowId, recordId);

  const comments = (await query(
    `SELECT body FROM ${s}.tf_row_thread_items WHERE table_id=$1 AND row_id=$2 AND kind='comment' ORDER BY created_at`,
    [tableId, recordId],
  )) as { body: string }[];
  assert.deepEqual(
    comments.map(c => c.body),
    ['Use my passport ending in 4821', `${routedByTs.key ?? 'TUL-1'} travel dates are June 10-20`],
  );

  const duplicate = await runtime.transaction(workspace.id, commonCompatibility, tx =>
    enqueueTaskOriginUpdate(tx, {
      tableId,
      rowId: recordId,
      milestone: 'done',
      sourceId: randomUUID(),
      summary: 'Visa filed',
    }),
  );
  assert.equal(duplicate, true);
});
