import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { commonCompatibility, createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { serializeAgentDocument } from '@tulipfarm/workspaces/agent-document';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { createAgentSetup } from '../src/setup.ts';
import { policyWrite } from '../src/chat-action-review.ts';
import { ambiguousTableEnrollment, requestedTableRead } from '../src/data-scope.ts';
import { createAgentAuthoring } from '../src/authoring.ts';
import { createSavedAgentService } from '../src/saved-service.ts';
import { AgentError } from '../src/saved-contracts.ts';
import { createConversations } from '../../conversations/src/index.ts';
import { createConversationRequests } from '../../conversations/src/requests.ts';
import { createConversationExecutor } from '../../conversations/src/runtime.ts';
import { createAuthoringDrafts } from '../src/drafts.ts';
import { createChatTools } from '../src/tools.ts';
import { agentLinkedDefinition, agentLinkedWorkflowId } from '../src/agent-trigger-workflows.ts';
import { agentWorkflowTriggerId, tableAccessEnrollment } from '../src/setup-contracts.ts';
import { createWorkflows } from '@tulipfarm/workflows';
import { createTableWithRows, tableDefinition, textField, textValues } from '../../tables/test/fixture.ts';
import { builderDraft, parseBuilder } from '../../../apps/web/src/features/agents/builder-draft.ts';
import { createAgentTasks } from '../src/tasks.ts';
import { createTaskRuntime } from '../src/task-runtime.ts';
import { syntheticContinuity } from './continuity-fixture.ts';
import { nativeChatTools } from '../src/native-tools.ts';
import { use } from './native-fixture.ts';
import { createAgentStore } from '../src/store.ts';
import { AccessDenied, canAccessAsset, canUseAgentEnrollment } from '@tulipfarm/access';
import { createActionReviewService } from '@tulipfarm/workspaces/action-review';

const limits = { toolCalls: 10, activeMilliseconds: 60000, credits: 10 };
async function environment(t) {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
  const w = await db.create(await workspaceTableMigrations());
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  const table = name => `"${w.names.schema}".${name}`;
  await db.platform.query(`UPDATE ${table('tf_action_review')} SET mode='auto' WHERE id=1`);
  const member = randomUUID(),
    user = randomUUID(),
    agentId = randomUUID();
  await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
    member,
    user,
  ]);
  await db.platform.query(`UPDATE ${table('tf_soul_head')} SET revision=$1 WHERE id=1`, ['a'.repeat(40)]);
  const head = async () =>
    (await db.platform.query(`SELECT revision FROM ${table('tf_soul_head')} WHERE id=1`)).rows[0].revision;
  let writes = 0;
  const worker = createAgentAuthoring(runtime).withWriter(async input => {
    writes++;
    const commit = createHash('sha1').update(input.commandId).digest('hex');
    return {
      parentCommit: input.expectedParentCommit,
      commit,
      bundle: { key: `bundle-${commit}`, sha256: 'b'.repeat(64) },
      projection: {
        workspaceId: w.id,
        commit,
        kind: 'agent',
        id: input.definition.id,
        path: `agents/${input.definition.id}.json`,
        bucket: 'synthetic',
        key: `projection-${commit}`,
        sha256: createHash('sha256').update(serializeAgentDocument(input.definition)).digest('hex'),
      },
    };
  });
  const setup = () => ({
    definition: { name: 'Setup helper', instructions: 'Follow reviewed tasks.', tools: [] },
    owningTeamId: null,
    policy: {
      grants: [],
      personGrants: [{ membershipId: member, permissions: ['read', 'edit', 'manage', 'invoke', 'delete'] }],
    },
    enrollment: [],
    scope: [],
    limits: [],
    taskLimits: limits,
    slackSender: 'user',
    slackChannels: [],
    triggers: [],
  });
  const input = async (overrides = {}) => ({
    requestId: randomUUID(),
    expectedVersion: 0,
    expectedSoulRevision: await head(),
    expectedSavedRevision: null,
    expectedPolicyVersion: 0,
    expectedActivationIds: [],
    expectedWorkflowRevision: null,
    expectedWorkflowGeneration: null,
    setup: setup(),
    ...overrides,
  });
  const decision = (draft, choice = 'activate') => ({
    requestId: randomUUID(),
    version: draft.version,
    digest: draft.digest,
    decision: choice,
    consent: {
      replaceChannels: draft.setup.slackChannels
        .filter(channel => channel.replaceAgentId)
        .map(channel => channel.channel),
    },
  });
  async function accept(service, command) {
    const definition = await service.definitionCommand(w.id, user, command.commandId);
    assert.equal((await worker.prepare(w.id, definition.commandId)).status, 'accepted');
  }
  const state = async () => ({
    agent: (
      await db.platform.query(`SELECT enabled,saved_revision,policy_version FROM ${table('tf_agents')} WHERE id=$1`, [
        agentId,
      ])
    ).rows[0],
    activations: (
      await db.platform.query(
        `SELECT id FROM ${table('tf_agent_activations')} WHERE agent_id=$1 AND revoked_at IS NULL ORDER BY id`,
        [agentId],
      )
    ).rows.map(row => row.id),
    workflows: (
      await db.platform.query(
        `SELECT w.id,w.enabled,w.sponsor_membership_id,w.archived_at,w.archived_with_agent,r.definition FROM ${table('tf_workflows')} w JOIN ${table('tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.revision WHERE w.agent_id=$1 ORDER BY w.id`,
        [agentId],
      )
    ).rows,
  });
  return {
    db,
    runtime,
    w,
    table,
    member,
    user,
    agentId,
    setup,
    input,
    decision,
    accept,
    state,
    head,
    worker,
    writes: () => writes,
  };
}

test('table enrollment requires current author membership and grants at save and activation', async t => {
  const f = await environment(t),
    service = createAgentSetup(f.runtime),
    teamId = randomUUID();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Operations')`, [teamId]);
  const { tableId } = await createTableWithRows({
    db: f.db,
    workspace: f.w,
    runtime: f.runtime,
    definition: tableDefinition({ owningTeamId: teamId, label: 'Customers' }),
  });
  const scope = [{ assetId: tableId, permissions: ['table.row.read'] }];
  const setup = { ...f.setup(), enrollment: [teamId], scope, limits: scope };
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
    [teamId, tableId],
  );
  assert.deepEqual(
    (await createSavedAgentService(f.runtime).context(f.w.id, f.user)).teams.filter(team => team.name !== '_everyone'),
    [],
  );
  await assert.rejects(
    service.saveDraft(f.w.id, f.user, f.agentId, await f.input({ setup })),
    error => error.code === 'agent-team-assignment-required',
    'a granting team the author does not belong to cannot be enrolled',
  );
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id,role) VALUES($1,$2,'manager')`,
    [f.member, teamId],
  );
  const context = await createSavedAgentService(f.runtime).context(f.w.id, f.user);
  assert.deepEqual(context.teams.find(team => team.id === teamId).tableScope, scope);
  await assert.rejects(
    service.saveDraft(f.w.id, f.user, f.agentId, await f.input({ setup: { ...setup, enrollment: [] } })),
    error => {
      assert.equal(error.code, 'agent-table-access-unavailable');
      assert.deepEqual(error.details, {
        reason: 'enrolled-team-grant-incompatible',
        assetId: tableId,
        permission: 'table.row.read',
        compatibleTeams: [{ id: teamId, name: 'Operations' }],
      });
      return true;
    },
  );
  const draft = await service.saveDraft(f.w.id, f.user, f.agentId, await f.input({ setup }));
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft));
  await f.accept(service, command);
  await f.db.platform.query(`DELETE FROM ${f.table('tf_grants')} WHERE team_id=$1`, [teamId]);
  await assert.rejects(
    service.advance(f.w.id, f.user, command.commandId),
    error => {
      assert.equal(error.code, 'agent-table-access-unavailable');
      assert.deepEqual(error.details, {
        reason: 'requester-access-denied',
        assetId: tableId,
        permission: 'table.row.read',
        compatibleTeams: [],
      });
      return true;
    },
    'grant revocation after draft save is rechecked before activation',
  );
  assert.deepEqual((await f.state()).activations, []);
  assert.equal((await service.readDraft(f.w.id, f.user, f.agentId)).setup.enrollment[0], teamId);
});

for (const scenario of ['admin', 'member', 'incompatible-team', 'unassignable-team', 'stale'])
  for (const mode of ['auto', 'ask'])
    test(`chat context capabilities support ${scenario} agent creation in ${mode} mode without widening access`, async t => {
      const f = await environment(t);
      if (mode === 'ask') {
        const settings = createActionReviewService({ runtime: f.runtime });
        const { revision } = await settings.snapshot(f.w.id, f.w.userId);
        await settings.save(f.w.id, f.w.userId, { mode, expectedRevision: revision, actions: ['create-agent'] });
      }
      const isAdmin = scenario === 'admin';
      const adminTeam = (await f.db.platform.query(`SELECT id FROM ${f.table('tf_teams')} WHERE name='_admin'`)).rows[0]
        .id;
      const teamId = isAdmin ? adminTeam : randomUUID();
      if (isAdmin)
        await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET role='admin' WHERE id=$1`, [f.member]);
      else await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Operations')`, [teamId]);
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id,role) VALUES($1,$2,'manager')`,
        [f.member, teamId],
      );
      const { tableId } = await createTableWithRows({
        db: f.db,
        workspace: f.w,
        runtime: f.runtime,
        definition: tableDefinition({ owningTeamId: teamId, label: 'Customers' }),
      });
      if (!isAdmin)
        await f.db.platform.query(
          `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
          [teamId, tableId],
        );
      const unassignableTeam = randomUUID();
      await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Readers')`, [unassignableTeam]);
      await f.db.platform.query(`INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id) VALUES($1,$2)`, [
        f.member,
        unassignableTeam,
      ]);
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.update')`,
        [unassignableTeam, tableId],
      );
      const incompatibleTeam = randomUUID();
      if (scenario === 'incompatible-team') {
        await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Support')`, [
          incompatibleTeam,
        ]);
        await f.db.platform.query(
          `INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id,role) VALUES($1,$2,'manager')`,
          [f.member, incompatibleTeam],
        );
      }
      const hidden = await createTableWithRows({
        db: f.db,
        workspace: f.w,
        runtime: f.runtime,
        definition: tableDefinition({ owningTeamId: adminTeam, label: 'Other records' }),
      });
      const chats = createConversations(f.runtime);
      const chatId = randomUUID();
      await chats.create(f.w.id, f.user, { chatId, commandId: randomUUID() });
      const sent = await chats.send(f.w.id, f.user, chatId, {
        messageId: randomUUID(),
        commandId: randomUUID(),
        parts: [{ kind: 'text', text: 'Create and activate a read-only customer agent.' }],
      });
      let result;
      let expectedScope;
      await createConversationExecutor(f.runtime, async ({ executeTool }) => {
        const invoke = call =>
          executeTool(call.tool, false, ctx =>
            createChatTools(ctx.runtime, {
              privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` },
            }).invoke(ctx, call),
          );
        let context = await invoke({ tool: 'agents.context' });
        const capability = context.tableCapabilities.find(entry => entry.assetId === tableId);
        assert.ok(capability);
        assert.equal(
          capability.teams.some(team => team.id === unassignableTeam),
          false,
        );
        if (!isAdmin) {
          assert.deepEqual(capability.permissions, ['table.row.read']);
          assert.deepEqual(capability.teams, [{ id: teamId, name: 'Operations', permissions: ['table.row.read'] }]);
          assert.equal(
            context.tableCapabilities.some(entry => entry.assetId === hidden.tableId),
            false,
          );
        }
        expectedScope = [{ assetId: capability.assetId, permissions: ['table.row.read'] }];
        const { definition, owningTeamId, ...setup } = f.setup();
        const input = () => ({
          definition: { ...definition, tools: ['rows.list'] },
          owningTeamId,
          expectedSoulRevision: context.currentSoulRevision,
          expectedPolicyVersion: context.expectedPolicyVersion,
          expectedActivationIds: context.expectedActivationIds,
          expectedWorkflowRevision: context.expectedWorkflowRevision,
          expectedWorkflowGeneration: context.expectedWorkflowGeneration,
          setup: {
            ...setup,
            enrollment: [capability.teams.find(team => team.permissions.includes('table.row.read')).id],
            scope: expectedScope,
            limits: expectedScope,
          },
        });
        if (scenario === 'stale')
          await f.db.platform.query(`UPDATE ${f.table('tf_soul_head')} SET revision=$1 WHERE id=1`, ['b'.repeat(40)]);
        if (['incompatible-team', 'unassignable-team', 'stale'].includes(scenario)) {
          const first = input();
          if (scenario === 'incompatible-team') first.setup.enrollment = [incompatibleTeam];
          if (scenario === 'unassignable-team') first.setup.enrollment = [unassignableTeam];
          const denied = await invoke({ tool: 'agents.draft', agent: 'new', input: first });
          assert.equal(
            denied.result.error,
            scenario === 'stale'
              ? 'draft-stale'
              : scenario === 'unassignable-team'
                ? 'agent-team-assignment-required'
                : 'agent-table-access-unavailable',
          );
          assert.equal(denied.result.repairable, true);
          if (scenario === 'incompatible-team') {
            assert.equal(denied.result.details.reason, 'enrolled-team-grant-incompatible');
            assert.deepEqual(denied.result.details.compatibleTeams, [{ id: teamId, name: 'Operations' }]);
          }
          context = await invoke({ tool: 'agents.context' });
        }
        result = await invoke({ tool: 'agents.draft', agent: 'new', input: input() });
        return { text: 'The agent is being saved and activated.', sources: [] };
      }).process({ workspaceId: f.w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 });
      assert.equal(result.status, mode === 'ask' ? 'review-required' : 'saving');
      if (mode === 'ask')
        assert.equal(
          (await f.db.platform.query(`SELECT 1 FROM ${f.table('tf_agents')} WHERE id=$1`, [result.agentId])).rowCount,
          0,
        );
      const publication =
        mode === 'ask'
          ? await createAuthoringDrafts(f.runtime).decide(f.w.id, f.user, chatId, result.draftId, {
              commandId: randomUUID(),
              digest: result.digest,
              decision: 'activate',
              consent: { replaceChannels: [] },
            })
          : result;
      assert.equal((await f.worker.prepare(f.w.id, publication.receipt.commandId)).status, 'accepted');
      const coordinator = createAgentSetup(f.runtime);
      assert.equal((await coordinator.advance(f.w.id, f.user, publication.setupReceipt.commandId)).status, 'active');
      const draft = await coordinator.readDraft(f.w.id, f.user, result.agentId);
      assert.deepEqual(draft.setup.scope, expectedScope);
      assert.deepEqual(draft.setup.enrollment, [teamId]);
      assert.equal((await f.db.platform.query(`SELECT 1 FROM ${f.table('tf_chat_authoring_drafts')}`)).rowCount, 1);
    });

test('admin team enrollment supplies bounded table authority and keeps the activating admin current', async t => {
  const f = await environment(t),
    service = createAgentSetup(f.runtime);
  const adminTeam = (await f.db.platform.query(`SELECT id FROM ${f.table('tf_teams')} WHERE name='_admin'`)).rows[0].id;
  await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET role='admin' WHERE id=$1`, [f.member]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id) VALUES($1,$2)`, [
    f.member,
    adminTeam,
  ]);
  const field = textField();
  const customers = await createTableWithRows({
    db: f.db,
    workspace: f.w,
    runtime: f.runtime,
    definition: tableDefinition({ owningTeamId: adminTeam, label: 'Customers', fields: [field] }),
    records: [{ values: textValues(field, 'Alice') }],
  });
  const scope = [{ assetId: customers.tableId, permissions: ['table.row.read', 'table.row.update'] }];
  const context = await createSavedAgentService(f.runtime).context(f.w.id, f.user);
  const team = context.teams.find(team => team.id === adminTeam);
  for (const permission of scope[0].permissions)
    assert.ok(
      team.tableScope.some(entry => entry.assetId === customers.tableId && entry.permissions.includes(permission)),
    );
  const draft = builderDraft();
  draft.definition = {
    name: 'Customer assistant',
    instructions: 'Count customers.',
    tools: ['rows.list', 'rows.update'],
  };
  draft.owningTeamId = adminTeam;
  draft.access.scope = scope;
  draft.access.limits = scope;
  draft.access.enrollment = [adminTeam];
  const ready = parseBuilder(draft, f.member, true, f.agentId, { teams: context.teams });
  assert.ok(ready.setup, JSON.stringify(ready.problems));
  const staged = await service.saveDraft(f.w.id, f.user, f.agentId, await f.input({ setup: ready.setup }));
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(staged));
  await f.accept(service, command);
  const receipt = await service.advance(f.w.id, f.user, command.commandId);
  assert.equal(receipt.status, 'active');
  const actor = { kind: 'human', userId: f.user, membershipId: f.member };
  const admin = { kind: 'human', userId: f.w.userId, membershipId: f.w.membershipId };
  const allowed = (who = admin, permission = 'table.row.read') =>
    f.runtime.transaction(f.w.id, commonCompatibility, tx =>
      canUseAgentEnrollment(tx, who, f.agentId, customers.tableId, permission, receipt.activationId),
    );
  assert.equal(await allowed(), true);
  assert.equal(await allowed(admin, 'table.row.update'), true);
  const revision = (
    await f.db.platform.query(`SELECT definition_revision FROM ${f.table('tf_agent_activations')} WHERE id=$1`, [
      receipt.activationId,
    ])
  ).rows[0].definition_revision;
  const store = createAgentStore(f.runtime);
  const tasks = createAgentTasks(f.runtime);
  const task = await tasks.start(f.w.id, f.user, {
    requestId: randomUUID(),
    agentId: f.agentId,
    text: 'Count customers.',
  });
  const engine = createTaskRuntime(
    f.runtime,
    syntheticContinuity(async input => {
      const { results } = JSON.parse(input.prompt);
      if (!results.length)
        return {
          kind: 'tool',
          text: 'Read customers.',
          call: {
            tool: 'rows.list',
            tableId: customers.tableId,
            expectedAppliedRevision: customers.revision,
            query: {},
          },
        };
      assert.equal(results[0].result.records.length, 1);
      return { kind: 'answer', text: 'Customers has 1 row.' };
    }),
  );
  await engine.process(f.w.id, task.id);
  const runId = (
    await f.db.platform.query(`SELECT run_id FROM ${f.table('tf_agent_task_runs')} WHERE task_id=$1`, [task.id])
  ).rows[0].run_id;
  const runAllows = (assetId, permission) =>
    f.runtime.transaction(f.w.id, commonCompatibility, tx =>
      canAccessAsset(tx, { kind: 'agent', runId }, assetId, permission),
    );
  assert.equal(await runAllows(customers.tableId, 'table.row.update'), true);
  assert.equal(
    await runAllows(randomUUID(), 'table.row.read'),
    false,
    'admin enrollment cannot widen activation scope',
  );
  await f.db.platform.query(`UPDATE ${f.table('tf_agent_limits')} SET scope='[]' WHERE agent_id=$1`, [f.agentId]);
  assert.equal(await runAllows(customers.tableId, 'table.row.read'), false, 'current limits still apply');
  await f.db.platform.query(`UPDATE ${f.table('tf_agent_limits')} SET scope=$2 WHERE agent_id=$1`, [
    f.agentId,
    JSON.stringify(scope),
  ]);
  await f.db.platform.query(
    `UPDATE ${f.table('tf_agent_activations')} SET activated_by_membership_id=NULL WHERE id=$1`,
    [receipt.activationId],
  );
  assert.equal(await allowed(), false, 'legacy activations cannot gain implicit admin authority');
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
    [adminTeam, customers.tableId],
  );
  assert.equal(await allowed(), true, 'explicit grants continue working for legacy activations');
  await f.db.platform.query(`DELETE FROM ${f.table('tf_grants')} WHERE team_id=$1`, [adminTeam]);
  await f.db.platform.query(`UPDATE ${f.table('tf_agent_activations')} SET activated_by_membership_id=$2 WHERE id=$1`, [
    receipt.activationId,
    f.member,
  ]);
  for (let step = 0; step < 5 && (await tasks.read(f.w.id, f.user, task.id)).status === 'pending'; step++)
    await engine.process(f.w.id, task.id);
  assert.equal((await tasks.read(f.w.id, f.user, task.id)).status, 'completed');
  await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET role='member' WHERE id=$1`, [f.member]);
  assert.equal(await allowed(), false, 'a different admin invoker cannot replace the activating admin');
  assert.equal(await allowed(actor), false);
  const state = await f.state();
  await assert.rejects(
    service.saveDraft(
      f.w.id,
      f.user,
      f.agentId,
      await f.input({
        setup: ready.setup,
        expectedVersion: staged.version,
        expectedSavedRevision: state.agent.saved_revision,
        expectedPolicyVersion: state.agent.policy_version,
        expectedActivationIds: state.activations,
      }),
    ),
    error => error.code === 'agent-team-assignment-required',
  );
  await assert.rejects(
    store.configure(f.w.id, actor, {
      agentId: f.agentId,
      version: (await f.state()).agent.policy_version,
      enabled: true,
      teamIds: [adminTeam],
      limits: scope,
      taskLimits: limits,
    }),
    AccessDenied,
  );
  await assert.rejects(
    store.activate(f.w.id, actor, {
      agentId: f.agentId,
      revision,
      scope,
    }),
    error => error.code === 'agent-team-assignment-required',
  );
  await assert.rejects(
    store.changeDataScope(f.w.id, actor, {
      agentId: f.agentId,
      version: (await f.state()).agent.policy_version,
      scope: [],
    }),
    error => error.code === 'agent-team-assignment-required',
  );
  await assert.rejects(
    store.replaceActivation(f.w.id, actor, {
      agentId: f.agentId,
      requestId: randomUUID(),
      revision,
      scope,
      expectedSavedRevision: (await f.state()).agent.saved_revision,
      expectedPolicyVersion: (await f.state()).agent.policy_version,
      expectedActivationIds: [receipt.activationId],
    }),
    error => error.code === 'agent-team-assignment-required',
  );
  await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET role='admin' WHERE id=$1`, [f.member]);
  assert.equal(await allowed(), true);
  const anotherTeam = randomUUID();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Readers')`, [anotherTeam]);
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
    [anotherTeam, customers.tableId],
  );
  assert.equal(await allowed(), true, 'admin authority also applies to tables shared with other teams');
  const replaced = await store.replaceActivation(f.w.id, actor, {
    agentId: f.agentId,
    requestId: randomUUID(),
    revision,
    scope,
    expectedSavedRevision: state.agent.saved_revision,
    expectedPolicyVersion: state.agent.policy_version,
    expectedActivationIds: [receipt.activationId],
  });
  assert.equal(
    (
      await f.db.platform.query(
        `SELECT activated_by_membership_id FROM ${f.table('tf_agent_activations')} WHERE id=$1`,
        [replaced.activationId],
      )
    ).rows[0].activated_by_membership_id,
    f.member,
  );
  assert.equal(
    (
      await store.changeDataScope(f.w.id, actor, {
        agentId: f.agentId,
        version: state.agent.policy_version,
        scope: [{ assetId: customers.tableId, permissions: ['table.row.read'] }],
      })
    ).reactivated,
    true,
  );
  const activationActors = (
    await f.db.platform.query(
      `SELECT activated_by_membership_id FROM ${f.table('tf_agent_activations')} WHERE agent_id=$1`,
      [f.agentId],
    )
  ).rows;
  assert.equal(activationActors.length, 3);
  assert.ok(activationActors.every(row => row.activated_by_membership_id === f.member));
  await f.db.platform.query(`DELETE FROM ${f.table('tf_agent_teams')} WHERE agent_id=$1`, [f.agentId]);
  assert.equal(await allowed(), false, 'admin invokers cannot bypass agent enrollment');
});

async function tableSetup(f, role = 'manager') {
  const teamId = randomUUID(),
    field = textField();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Operations')`, [teamId]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id,role) VALUES($1,$2,$3)`, [
    f.member,
    teamId,
    role,
  ]);
  const customers = await createTableWithRows({
    db: f.db,
    workspace: f.w,
    runtime: f.runtime,
    definition: tableDefinition({ owningTeamId: teamId, label: 'Customers', fields: [field] }),
    records: [{ values: textValues(field, 'Alice') }],
  });
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
    [teamId, customers.tableId],
  );
  const scope = [{ assetId: customers.tableId, permissions: ['table.row.read'] }];
  return {
    teamId,
    customers,
    scope,
    setup: {
      ...f.setup(),
      definition: {
        name: 'Customer reader',
        instructions: 'Count the customer rows.',
        tools: ['tables.list', 'rows.list'],
      },
      enrollment: [teamId],
      scope,
      limits: scope,
    },
  };
}

test('table enrollment blocks plain members in the builder and a manager can create, activate and read rows', async t => {
  const f = await environment(t),
    service = createAgentSetup(f.runtime),
    data = await tableSetup(f, 'member');
  const saved = createSavedAgentService(f.runtime);
  let context = await saved.context(f.w.id, f.user);
  assert.equal(context.teams.find(team => team.id === data.teamId).canAssign, false);
  const draft = builderDraft();
  draft.definition = data.setup.definition;
  draft.access.scope = data.scope;
  draft.access.limits = data.scope;
  draft.access.enrollment = tableAccessEnrollment(context.teams, data.scope[0], []);
  const blocked = parseBuilder(draft, f.member, true, f.agentId, { teams: context.teams });
  assert.equal(blocked.setup, null);
  assert.equal(blocked.problems[0].message, 'You need a manager of Operations to give this agent access.');
  await assert.rejects(
    service.saveDraft(f.w.id, f.user, f.agentId, await f.input({ setup: data.setup })),
    error => error.code === 'agent-team-assignment-required',
  );
  await f.db.platform.query(
    `UPDATE ${f.table('tf_member_teams')} SET role='manager' WHERE membership_id=$1 AND team_id=$2`,
    [f.member, data.teamId],
  );
  context = await saved.context(f.w.id, f.user);
  assert.equal(context.teams.find(team => team.id === data.teamId).canAssign, true);
  draft.access.enrollment = tableAccessEnrollment(context.teams, data.scope[0], []);
  const ready = parseBuilder(draft, f.member, true, f.agentId, { teams: context.teams });
  assert.ok(ready.setup);
  const staged = await service.saveDraft(f.w.id, f.user, f.agentId, await f.input({ setup: ready.setup }));
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(staged));
  await f.accept(service, command);
  assert.equal((await service.advance(f.w.id, f.user, command.commandId)).status, 'active');
  const tasks = createAgentTasks(f.runtime),
    task = await tasks.start(f.w.id, f.user, {
      requestId: randomUUID(),
      agentId: f.agentId,
      text: 'Count the customer rows.',
    });
  const engine = createTaskRuntime(
    f.runtime,
    syntheticContinuity(async input => {
      const { results } = JSON.parse(input.prompt);
      if (!results.length) return { kind: 'tool', text: 'Find the table.', call: { tool: 'tables.list' } };
      const tables = results[0].result.tables;
      assert.deepEqual(
        tables.map(table => table.name),
        ['Customers'],
      );
      if (results.length === 1)
        return {
          kind: 'tool',
          text: 'Read the rows.',
          call: {
            tool: 'rows.list',
            tableId: tables[0].id,
            expectedAppliedRevision: tables[0].appliedRevision,
            query: {},
          },
        };
      assert.equal(results[1].result.records.length, 1);
      return { kind: 'answer', text: 'Customers has 1 row.' };
    }),
  );
  for (let step = 0; step < 8 && (await tasks.read(f.w.id, f.user, task.id)).status === 'pending'; step++)
    await engine.process(f.w.id, task.id);
  assert.equal((await tasks.read(f.w.id, f.user, task.id)).status, 'completed');
  assert.equal((await tasks.history(f.w.id, f.user, task.id)).messages.at(-1).text, 'Customers has 1 row.');
});

test('table enrollment keeps existing teams when a different manager or admin saves and activates', async t => {
  const f = await environment(t),
    service = createAgentSetup(f.runtime),
    data = await tableSetup(f);
  const editor = { user: randomUUID(), member: randomUUID() },
    readerTeam = randomUUID();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
    editor.member,
    editor.user,
  ]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Readers')`, [readerTeam]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id) VALUES($1,$2)`, [
    editor.member,
    readerTeam,
  ]);
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
    [readerTeam, data.customers.tableId],
  );
  const setup = {
    ...data.setup,
    policy: {
      grants: [],
      personGrants: [
        { membershipId: f.member, permissions: ['read', 'edit', 'manage', 'invoke'] },
        { membershipId: editor.member, permissions: ['read', 'edit', 'manage', 'invoke'] },
        { membershipId: f.w.membershipId, permissions: ['read', 'edit', 'manage', 'invoke'] },
      ],
    },
  };
  const draft = await service.saveDraft(f.w.id, f.user, f.agentId, await f.input({ setup }));
  const first = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft));
  await f.accept(service, first);
  assert.equal((await service.advance(f.w.id, f.user, first.commandId)).status, 'active');
  for (const user of [editor.user, f.w.userId]) {
    const state = await f.state(),
      current = {
        ...setup,
        definition: { ...setup.definition, instructions: `Count rows, edit ${state.agent.policy_version}.` },
      };
    const next = await service.saveDraft(
      f.w.id,
      user,
      f.agentId,
      await f.input({
        setup: current,
        expectedSavedRevision: state.agent.saved_revision,
        expectedPolicyVersion: state.agent.policy_version,
        expectedActivationIds: state.activations,
      }),
    );
    const command = await service.publish(f.w.id, user, f.agentId, f.decision(next));
    const definition = await service.definitionCommand(f.w.id, user, command.commandId);
    assert.equal((await f.worker.prepare(f.w.id, definition.commandId)).status, 'accepted');
    assert.equal((await service.advance(f.w.id, user, command.commandId)).status, 'active');
    assert.deepEqual((await createSavedAgentService(f.runtime).policy(f.w.id, user, f.agentId)).enrollment, [
      data.teamId,
    ]);
  }
  const state = await f.state(),
    expanded = [{ assetId: data.customers.tableId, permissions: ['table.row.read', 'table.row.update'] }];
  await assert.rejects(
    service.saveDraft(
      f.w.id,
      f.w.userId,
      f.agentId,
      await f.input({
        expectedVersion: 1,
        expectedSavedRevision: state.agent.saved_revision,
        expectedPolicyVersion: state.agent.policy_version,
        expectedActivationIds: state.activations,
        setup: { ...setup, scope: expanded, limits: expanded },
      }),
    ),
    error => error.code === 'agent-table-access-unavailable',
  );
});

test('unchanged activation uses the accepted definition even with an unrelated workspace revision', async t => {
  const f = await environment(t);
  const service = createAgentSetup(f.runtime);
  const original = await f.input();
  const first = await service.saveDraft(f.w.id, f.user, f.agentId, original);
  const save = await service.publish(f.w.id, f.user, f.agentId, f.decision(first, 'save'));
  await f.accept(service, save);
  const saved = await service.advance(f.w.id, f.user, save.commandId);
  const state = await f.state();
  const next = await service.saveDraft(
    f.w.id,
    f.user,
    f.agentId,
    await f.input({
      expectedVersion: first.version,
      expectedSavedRevision: saved.savedRevision,
      expectedPolicyVersion: state.agent.policy_version,
      expectedSoulRevision: original.expectedSoulRevision,
      setup: original.setup,
    }),
  );
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(next));
  const active = await service.advance(f.w.id, f.user, command.commandId);
  assert.equal(active.status, 'active');
  assert.equal(active.savedRevision, saved.savedRevision);
  assert.equal(
    (await f.db.platform.query(`SELECT id FROM ${f.table('tf_agent_commands')} WHERE agent_id=$1`, [f.agentId]))
      .rowCount,
    1,
  );
});

test('another manager can activate an unchanged agent that was saved from a private chat', async t => {
  const f = await environment(t);
  const service = createAgentSetup(f.runtime);
  const original = await f.input();
  original.setup.policy.personGrants.push({ membershipId: f.w.membershipId, permissions: ['read', 'edit', 'manage'] });
  const first = await service.saveDraft(f.w.id, f.user, f.agentId, original);
  const save = await service.publish(f.w.id, f.user, f.agentId, f.decision(first));
  await f.accept(service, save);
  const saved = await service.advance(f.w.id, f.user, save.commandId);
  const chats = createConversations(f.runtime),
    chatId = randomUUID(),
    draftId = randomUUID();
  await chats.create(f.w.id, f.user, { chatId, commandId: randomUUID() });
  const sent = await chats.send(f.w.id, f.user, chatId, {
    messageId: randomUUID(),
    commandId: randomUUID(),
    parts: [{ kind: 'text', text: 'Save this agent.' }],
  });
  const definition = await service.definitionCommand(f.w.id, f.user, save.commandId);
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,1,'agents.draft','completed')`,
    [draftId, chatId, sent.turnId],
  );
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources) VALUES ($1,$2,$3,$4,$5,'{}',$6,'[]')`,
    [draftId, chatId, sent.turnId, f.member, f.user, 'a'.repeat(64)],
  );
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$3,'{}',$4)`,
    [draftId, f.member, randomUUID(), { kind: 'agent', receipt: { commandId: definition.commandId } }],
  );
  const state = await f.state();
  const next = await service.saveDraft(
    f.w.id,
    f.w.userId,
    f.agentId,
    await f.input({
      expectedSavedRevision: saved.savedRevision,
      expectedPolicyVersion: state.agent.policy_version,
      expectedActivationIds: state.activations,
      setup: original.setup,
    }),
  );
  const command = await service.publish(f.w.id, f.w.userId, f.agentId, f.decision(next));
  const own = await service.definitionCommand(f.w.id, f.w.userId, command.commandId);
  assert.equal((await f.worker.prepare(f.w.id, own.commandId)).status, 'accepted');
  assert.equal((await service.advance(f.w.id, f.w.userId, command.commandId)).status, 'active');
});

test('an archived target does not occupy the setup queue after definition acceptance', async t => {
  const f = await environment(t);
  const service = createAgentSetup(f.runtime);
  const draft = await service.saveDraft(f.w.id, f.user, f.agentId, await f.input());
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft));
  assert.deepEqual(await service.pending(f.w.id), [{ id: command.commandId, user_id: f.user }]);
  await f.accept(service, command);
  await f.db.platform.query(`UPDATE ${f.table('tf_agents')} SET archived_at=now(),deleted_at=now() WHERE id=$1`, [
    f.agentId,
  ]);
  assert.deepEqual(await service.pending(f.w.id), []);
  await assert.rejects(service.advance(f.w.id, f.user, command.commandId), AccessDenied);
});

test('draft choices persist inactive; publication has one Soul write and one activation across retries', async t => {
  const f = await environment(t),
    service = createAgentSetup(f.runtime);
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60000 });
  const sdk = new NodeSDK({
    autoDetectResources: false,
    metricReaders: [reader],
    spanProcessors: [],
    logRecordProcessors: [],
  });
  sdk.start();
  t.after(() => sdk.shutdown());
  const weekdays = () => ({
    id: randomUUID(),
    trigger: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'Asia/Kolkata' },
  });
  const triggers = [weekdays(), { ...weekdays(), label: 'Second check' }];
  const value = await f.input({
    setup: { ...f.setup(), policy: { grants: [], personGrants: [] }, prompt: 'Check urgent tasks.', triggers },
  });
  const draft = await service.saveDraft(f.w.id, f.user, f.agentId, value);
  assert.deepEqual(await service.saveDraft(f.w.id, f.user, f.agentId, value), draft);
  assert.deepEqual((await service.readDraft(f.w.id, f.user, f.agentId)).setup, draft.setup);
  assert.equal((await f.state()).agent, undefined);
  const save = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft, 'save'));
  assert.deepEqual(await service.pending(f.w.id), [{ id: save.commandId, user_id: f.user }]);
  await f.accept(service, save);
  assert.equal((await service.advance(f.w.id, f.user, save.commandId)).status, 'saved');
  assert.equal((await f.state()).agent.enabled, false);
  assert.deepEqual((await f.state()).workflows, []);
  assert.equal(save.workflowId, null);
  const activationInput = f.decision(draft);
  const command = await service.publish(f.w.id, f.user, f.agentId, activationInput);
  assert.equal(
    (await createAgentSetup(f.runtime).readDraft(f.w.id, f.user, f.agentId)).commandId,
    command.commandId,
    'reload discovers the durable command without browser state',
  );
  assert.equal(f.writes(), 1);
  assert.equal(
    (await service.readCommand(f.w.id, f.user, command.commandId)).status,
    'preparing',
    'GET status cannot activate',
  );
  assert.deepEqual((await f.state()).activations, []);
  const done = await service.advance(f.w.id, f.user, command.commandId);
  assert.equal(done.status, 'active');
  assert.deepEqual(await service.advance(f.w.id, f.user, command.commandId), done);
  assert.equal((await service.publish(f.w.id, f.user, f.agentId, activationInput)).commandId, command.commandId);
  await reader.forceFlush();
  const points = exporter
    .getMetrics()
    .at(-1)
    .scopeMetrics.flatMap(scope => scope.metrics)
    .filter(metric => metric.descriptor.name === 'operation.duration')
    .flatMap(metric => metric.dataPoints);
  assert.deepEqual(
    points.map(({ attributes, value }) => [attributes.operation, attributes.outcome, value.count]).sort(),
    [
      ['agent.save', 'accepted', 1],
      ['agent.setup', 'active', 1],
      ['agent.setup', 'saved', 1],
    ],
  );
  for (const point of points) {
    assert.ok(point.value.sum > 0);
    t.diagnostic(`${point.attributes.operation} ${point.attributes.outcome}: ${point.value.sum}s`);
  }
  const active = await f.state();
  assert.equal(active.agent.enabled, true);
  assert.deepEqual(active.activations, [done.activationId]);
  assert.equal(active.workflows.length, 1, 'every trigger of the agent belongs to its one linked Workflow');
  const [row] = active.workflows;
  assert.equal(done.workflowId, row.id);
  assert.equal(row.id, agentLinkedWorkflowId(f.agentId));
  assert.equal(row.enabled, true);
  assert.equal(row.sponsor_membership_id, f.member, 'the consenting reviewer sponsors the unattended triggers');
  assert.equal(row.definition.name, 'Setup helper');
  assert.deepEqual(
    row.definition.triggers,
    triggers.map(selected => ({
      ...selected.trigger,
      id: agentWorkflowTriggerId(selected.id),
      ...(selected.label ? { label: selected.label } : {}),
    })),
  );
  assert.deepEqual(row.definition.steps, [
    {
      id: 'run_agent',
      kind: 'agent',
      agentId: f.agentId,
      prompt: { kind: 'literal', value: 'Check urgent tasks.' },
      context: { kind: 'input', path: [] },
      triggerContext: true,
      limits,
    },
  ]);
  assert.equal(f.writes(), 1);
  assert.equal(
    (await f.db.platform.query(`SELECT count(*)::integer AS n FROM ${f.table('tf_agent_commands')}`)).rows[0].n,
    1,
  );
  assert.equal(
    (await f.db.platform.query(`SELECT count(*)::integer AS n FROM ${f.table('tf_agent_tasks')}`)).rows[0].n,
    0,
  );
});

for (const resume of ['new-stage', 'fresh-page'])
  test(`empty-sharing creation retains its manager after Save draft and ${resume} activation`, async t => {
    const f = await environment(t),
      service = createAgentSetup(f.runtime);
    const localSetup = {
      ...f.setup(),
      policy: { grants: [], personGrants: [] },
      prompt: 'Check the daily queue.',
      triggers: [{ id: randomUUID(), trigger: { kind: 'interval', minutes: 60 } }],
    };
    const original = await service.saveDraft(f.w.id, f.user, f.agentId, await f.input({ setup: localSetup }));
    const saved = await service.publish(f.w.id, f.user, f.agentId, f.decision(original, 'save'));
    await f.accept(service, saved);
    const accepted = await service.advance(f.w.id, f.user, saved.commandId);
    assert.equal(accepted.status, 'saved');
    assert.equal((await f.state()).agent.enabled, false);
    assert.deepEqual((await f.state()).activations, []);
    assert.deepEqual((await f.state()).workflows, []);

    const resumed = createAgentSetup(f.runtime);
    const restored = await resumed.readDraft(f.w.id, f.user, f.agentId);
    assert.equal(restored.commandId, saved.commandId);
    assert.equal(restored.digest, original.digest);
    assert.deepEqual(restored.setup, localSetup);
    assert.equal((await resumed.readCommand(f.w.id, f.user, restored.commandId)).savedRevision, accepted.savedRevision);
    const current = await f.state();
    const policy = await createSavedAgentService(f.runtime).policy(f.w.id, f.user, f.agentId);
    const reviewed =
      resume === 'fresh-page'
        ? restored
        : await resumed.saveDraft(
            f.w.id,
            f.user,
            f.agentId,
            await f.input({
              expectedVersion: restored.version,
              expectedSavedRevision: accepted.savedRevision,
              expectedPolicyVersion: policy.version,
              expectedActivationIds: current.activations,
              setup: localSetup,
            }),
          );
    assert.deepEqual(
      reviewed.setup.policy,
      { grants: [], personGrants: [] },
      'persisted intent is not rewritten to invent a sharing choice',
    );
    if (resume === 'new-stage') {
      assert.equal(reviewed.expectedSavedRevision, accepted.savedRevision);
      assert.notEqual(reviewed.digest, original.digest);
    }
    const decision = f.decision(reviewed);
    await assert.rejects(
      resumed.publish(f.w.id, f.user, f.agentId, { ...decision, digest: '0'.repeat(64) }),
      /setup-digest-conflict/,
    );
    const command = await resumed.publish(f.w.id, f.user, f.agentId, decision);
    if (resume === 'new-stage') await f.accept(resumed, command);
    assert.equal((await f.state()).agent.enabled, false, 'accepting a definition alone never starts the trigger');
    const activated = await resumed.advance(f.w.id, f.user, command.commandId);
    assert.equal(activated.status, 'active', activated.error);
    const activePolicy = await createSavedAgentService(f.runtime).policy(f.w.id, f.user, f.agentId);
    assert.deepEqual(activePolicy.grants, []);
    assert.deepEqual(activePolicy.personGrants, [
      { membershipId: f.member, permissions: ['delete', 'edit', 'invoke', 'manage', 'read'] },
    ]);
    assert.deepEqual((await f.state()).activations, [activated.activationId]);
    assert.equal((await f.state()).workflows.length, 1);
    assert.equal((await f.state()).workflows[0].definition.name, 'Setup helper');
    assert.equal(f.writes(), 1);
    assert.deepEqual(await resumed.advance(f.w.id, f.user, command.commandId), activated);
    assert.equal((await resumed.publish(f.w.id, f.user, f.agentId, decision)).commandId, command.commandId);
    assert.equal((await f.state()).workflows.length, 1);
    assert.equal(
      (await f.db.platform.query(`SELECT count(*)::integer AS n FROM ${f.table('tf_agents')} WHERE built_in IS NULL`))
        .rows[0].n,
      1,
    );
    assert.equal(
      (await f.db.platform.query(`SELECT count(*)::integer AS n FROM ${f.table('tf_agent_tasks')}`)).rows[0].n,
      0,
    );
  });

test('creation defaults do not override later reviewed creator permissions or allow a managerless edit', async t => {
  const f = await environment(t),
    service = createAgentSetup(f.runtime);
  const original = await service.saveDraft(
    f.w.id,
    f.user,
    f.agentId,
    await f.input({ setup: { ...f.setup(), policy: { grants: [], personGrants: [] } } }),
  );
  const first = await service.publish(f.w.id, f.user, f.agentId, f.decision(original));
  await f.accept(service, first);
  assert.equal((await service.advance(f.w.id, f.user, first.commandId)).status, 'active');
  const reducedPolicy = {
    grants: [],
    personGrants: [{ membershipId: f.member, permissions: ['read', 'edit', 'manage'] }],
  };
  for (const [index, selected] of [reducedPolicy, { grants: [], personGrants: [] }].entries()) {
    const current = await f.state();
    const draft = await service.saveDraft(
      f.w.id,
      f.user,
      f.agentId,
      await f.input({
        expectedVersion: index + 1,
        expectedSavedRevision: current.agent.saved_revision,
        expectedPolicyVersion: current.agent.policy_version,
        expectedActivationIds: current.activations,
        setup: { ...f.setup(), policy: selected },
      }),
    );
    const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft));
    await f.accept(service, command);
    const result = await service.advance(f.w.id, f.user, command.commandId);
    assert.equal(result.status, index === 0 ? 'active' : 'blocked');
    assert.equal(result.error, index === 0 ? null : 'manager-required');
    const policy = await createSavedAgentService(f.runtime).policy(f.w.id, f.user, f.agentId);
    assert.deepEqual(policy.personGrants, [{ membershipId: f.member, permissions: ['edit', 'manage', 'read'] }]);
    if (index === 1) {
      assert.equal((await f.state()).agent.enabled, true);
      assert.deepEqual((await f.state()).activations, current.activations);
      assert.equal(policy.version, current.agent.policy_version);
    }
  }
});

test('an inactive creation with explicitly changed policy does not restore creator defaults', async t => {
  const f = await environment(t),
    service = createAgentSetup(f.runtime),
    agents = createSavedAgentService(f.runtime);
  const original = await service.saveDraft(
    f.w.id,
    f.user,
    f.agentId,
    await f.input({ setup: { ...f.setup(), policy: { grants: [], personGrants: [] } } }),
  );
  const saved = await service.publish(f.w.id, f.user, f.agentId, f.decision(original, 'save'));
  await f.accept(service, saved);
  const accepted = await service.advance(f.w.id, f.user, saved.commandId);
  await agents.updatePolicy(f.w.id, f.user, f.agentId, {
    version: 0,
    owningTeamId: null,
    grants: [],
    personGrants: [{ membershipId: f.member, permissions: ['read', 'edit', 'manage'] }],
  });
  const policy = await agents.policy(f.w.id, f.user, f.agentId);
  const draft = await service.saveDraft(
    f.w.id,
    f.user,
    f.agentId,
    await f.input({
      expectedVersion: original.version,
      expectedSavedRevision: accepted.savedRevision,
      expectedPolicyVersion: policy.version,
      expectedActivationIds: [],
      setup: original.setup,
    }),
  );
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft));
  await f.accept(service, command);
  const blocked = await service.advance(f.w.id, f.user, command.commandId);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.error, 'manager-required');
  assert.deepEqual((await agents.policy(f.w.id, f.user, f.agentId)).personGrants, policy.personGrants);
  assert.equal((await f.state()).agent.policy_version, policy.version);
  assert.equal((await f.state()).agent.enabled, false);
  assert.deepEqual((await f.state()).activations, []);
});

test('a stopped setup keeps the original error class or code, never its message', async t => {
  const f = await environment(t);
  let failure;
  const service = createAgentSetup(f.runtime, undefined, {
    attachSlack: async () => {
      throw failure;
    },
  });
  const draft = await service.saveDraft(
    f.w.id,
    f.user,
    f.agentId,
    await f.input({
      setup: {
        ...f.setup(),
        slackChannels: [{ channel: 'C123', expectedVersion: 0, replaceAgentId: null }],
        prompt: 'Check once per hour.',
        triggers: [{ id: randomUUID(), trigger: { kind: 'interval', minutes: 60 } }],
      },
    }),
  );
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft));
  await f.accept(service, command);
  for (const [error, code] of [
    [new TypeError('Cannot read private value of agent C123'), 'setup-type-error'],
    [Object.assign(new Error('deadlock detected on private relation'), { code: '40P01' }), 'setup-40p01'],
    [new Error('slack-membership-required'), 'slack-membership-required'],
    [new Error('A private sentence with no code'), 'setup-operation-unavailable'],
  ]) {
    failure = error;
    const result = await service.advance(f.w.id, f.user, command.commandId);
    assert.equal(result.status, 'blocked');
    assert.equal(result.error, code);
    assert.deepEqual(await service.readCommand(f.w.id, f.user, command.commandId), result);
  }
});

test('post-Soul setup failures roll back every DB effect and resume with stable IDs', async t => {
  const f = await environment(t);
  let blocked = true;
  const service = createAgentSetup(f.runtime, undefined, {
    attachSlack: async (tx, _workspace, _user, intent) => {
      await tx.client.query(
        `INSERT INTO ${f.table('tf_audit_events')} (id,actor_id,operation,subject_id) VALUES ($1,$2,'test.setup.slack',$3)`,
        [randomUUID(), f.member, f.agentId],
      );
      if (blocked) throw new AgentError('slack-membership-required');
      assert.equal(intent.channel, 'C123');
      return { version: 1, channelResponses: true };
    },
  });
  const draft = await service.saveDraft(
    f.w.id,
    f.user,
    f.agentId,
    await f.input({
      setup: {
        ...f.setup(),
        slackChannels: [{ channel: 'C123', expectedVersion: 0, replaceAgentId: null }],
        prompt: 'Check once per hour.',
        triggers: [{ id: randomUUID(), trigger: { kind: 'interval', minutes: 60 } }],
      },
    }),
  );
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft));
  await f.accept(service, command);
  const result = await service.advance(f.w.id, f.user, command.commandId);
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'slack-membership-required');
  assert.ok(result.savedRevision);
  const inactive = await f.state();
  assert.equal(inactive.agent.enabled, false);
  assert.equal(inactive.agent.policy_version, 0);
  assert.deepEqual(inactive.activations, []);
  assert.deepEqual(inactive.workflows, []);
  assert.equal(
    (
      await f.db.platform.query(
        `SELECT count(*)::integer AS n FROM ${f.table('tf_audit_events')} WHERE operation='test.setup.slack'`,
      )
    ).rows[0].n,
    0,
  );
  blocked = false;
  const active = await service.advance(f.w.id, f.user, command.commandId);
  assert.equal(active.status, 'active');
  assert.equal(active.activationId, command.activationId);
  assert.equal((await f.state()).workflows.length, 1);
  assert.equal(active.workflowId, (await f.state()).workflows[0].id);
  assert.deepEqual(await service.advance(f.w.id, f.user, command.commandId), active);
  assert.equal(
    (
      await f.db.platform.query(
        `SELECT count(*)::integer AS n FROM ${f.table('tf_audit_events')} WHERE operation='test.setup.slack'`,
      )
    ).rows[0].n,
    1,
  );
});

for (const creatorSelected of [false, true])
  test(`new setup preserves creator authority alongside team and person sharing (creator selected: ${creatorSelected})`, async t => {
    const f = await environment(t),
      service = createAgentSetup(f.runtime);
    const team = randomUUID(),
      colleague = randomUUID();
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      colleague,
      randomUUID(),
    ]);
    await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,'Shared helpers')`, [team]);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_member_teams')} (membership_id,team_id,role) VALUES ($1,$2,'manager')`,
      [f.member, team],
    );
    const selected = {
      grants: [{ teamId: team, permissions: ['read', 'invoke'] }],
      personGrants: [
        { membershipId: colleague, permissions: ['read', 'invoke'] },
        ...(creatorSelected ? [{ membershipId: f.member, permissions: ['read'] }] : []),
      ],
    };
    const draft = await service.saveDraft(
      f.w.id,
      f.user,
      f.agentId,
      await f.input({ setup: { ...f.setup(), policy: selected } }),
    );
    const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft));
    await f.accept(service, command);
    const published = await service.advance(f.w.id, f.user, command.commandId);
    assert.equal(published.status, 'active');
    const policy = await createSavedAgentService(f.runtime).policy(f.w.id, f.user, f.agentId);
    assert.deepEqual(policy.grants, [{ teamId: team, permissions: ['invoke', 'read'] }]);
    assert.deepEqual(policy.personGrants.find(grant => grant.membershipId === colleague)?.permissions, [
      'invoke',
      'read',
    ]);
    assert.deepEqual(policy.personGrants.find(grant => grant.membershipId === f.member)?.permissions, [
      'delete',
      'edit',
      'invoke',
      'manage',
      'read',
    ]);
    assert.equal(policy.personGrants.filter(grant => grant.membershipId === f.member).length, 1);
    assert.deepEqual(policy.enrollment, []);
    assert.deepEqual(await service.advance(f.w.id, f.user, command.commandId), published);
  });

test('editing saves a new revision but preserves the prior live setup until confirmed replacement succeeds', async t => {
  const f = await environment(t),
    service = createAgentSetup(f.runtime);
  const initial = await service.saveDraft(f.w.id, f.user, f.agentId, await f.input());
  const first = await service.publish(f.w.id, f.user, f.agentId, f.decision(initial));
  await f.accept(service, first);
  const active = await service.advance(f.w.id, f.user, first.commandId);
  assert.equal(active.status, 'active');
  const before = await f.state();
  const edited = await service.saveDraft(
    f.w.id,
    f.user,
    f.agentId,
    await f.input({
      expectedVersion: 1,
      expectedSavedRevision: before.agent.saved_revision,
      expectedPolicyVersion: before.agent.policy_version,
      expectedActivationIds: before.activations,
      setup: {
        ...f.setup(),
        definition: { ...f.setup().definition, instructions: 'Changed reviewed instructions.' },
        slackChannels: [{ channel: 'C123', expectedVersion: 0, replaceAgentId: null }],
      },
    }),
  );
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(edited));
  await f.accept(service, command);
  assert.deepEqual((await f.state()).activations, before.activations);
  const blocked = await service.advance(f.w.id, f.user, command.commandId);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.error, 'slack-channel-setup-unavailable');
  assert.equal((await f.state()).agent.enabled, true);
  assert.deepEqual((await f.state()).activations, before.activations);
  assert.equal((await f.state()).agent.policy_version, before.agent.policy_version);
  const allowed = createAgentSetup(f.runtime, undefined, {
    attachSlack: async () => ({ version: 1, channelResponses: true }),
  });
  assert.equal((await allowed.advance(f.w.id, f.user, command.commandId)).status, 'active');
  assert.deepEqual((await f.state()).activations, [command.activationId]);
});

test('review versions, replacement and current membership are enforced', async t => {
  const f = await environment(t),
    service = createAgentSetup(f.runtime);
  const value = await f.input({
    setup: {
      ...f.setup(),
      slackChannels: [{ channel: 'C123', expectedVersion: 2, replaceAgentId: randomUUID() }],
      prompt: 'Check.',
      triggers: [
        { id: randomUUID(), trigger: { kind: 'interval', minutes: 60 } },
        { id: randomUUID(), trigger: { kind: 'event', name: 'check_requested' } },
      ],
    },
  });
  const draft = await service.saveDraft(f.w.id, f.user, f.agentId, value);
  await assert.rejects(
    service.saveDraft(f.w.id, f.user, f.agentId, { ...value, setup: f.setup() }),
    /idempotency-conflict/,
  );
  await assert.rejects(
    service.saveDraft(f.w.id, f.user, f.agentId, { ...value, requestId: randomUUID() }),
    /setup-version-conflict/,
  );
  await assert.rejects(
    service.publish(f.w.id, f.user, f.agentId, { ...f.decision(draft), digest: '0'.repeat(64) }),
    /setup-digest-conflict/,
  );
  await assert.rejects(
    service.publish(f.w.id, f.user, f.agentId, {
      ...f.decision(draft),
      consent: { sponsorTriggerIds: [draft.setup.triggers[0].id], replaceChannels: [] },
    }),
    /slack-replacement-consent-required/,
  );
  await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at=now() WHERE id=$1`, [f.member]);
  await assert.rejects(service.publish(f.w.id, f.user, f.agentId, f.decision(draft)));
  assert.equal((await f.state()).agent, undefined);
});

test('changed policy after Soul acceptance blocks activation without overwriting the newer policy', async t => {
  const f = await environment(t),
    service = createAgentSetup(f.runtime);
  const draft = await service.saveDraft(f.w.id, f.user, f.agentId, await f.input());
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft));
  await f.accept(service, command);
  await createSavedAgentService(f.runtime).updatePolicy(f.w.id, f.user, f.agentId, {
    ...f.setup().policy,
    owningTeamId: null,
    version: 0,
  });
  const result = await service.advance(f.w.id, f.user, command.commandId);
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'policy-version-conflict');
  assert.equal((await f.state()).agent.policy_version, 1);
  assert.equal((await f.state()).agent.enabled, false);
  assert.deepEqual((await f.state()).activations, []);
});

test('publication resume rechecks removed membership after Soul accepted the definition', async t => {
  const f = await environment(t),
    service = createAgentSetup(f.runtime);
  const draft = await service.saveDraft(f.w.id, f.user, f.agentId, await f.input());
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft));
  await f.accept(service, command);
  await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at=now() WHERE id=$1`, [f.member]);
  await assert.rejects(service.advance(f.w.id, f.user, command.commandId));
  assert.equal((await f.state()).agent.enabled, false);
  assert.deepEqual((await f.state()).activations, []);
  assert.deepEqual((await f.state()).workflows, []);
});

test('team clarification restores only a single explicitly requested and currently granted table read', async t => {
  const f = await environment(t);
  const { teamId, scope, customers } = await tableSetup(f);
  const actor = { kind: 'human', userId: f.user, membershipId: f.member };
  const request =
    'Create and activate an agent. Give it read-only access to the Customers table. I approve saving and activating it now.';
  const resolve = (text = request, limits = scope, enrollment = [teamId], choice = 'Use Operations', supplied = []) =>
    f.runtime.transaction(f.w.id, commonCompatibility, tx =>
      requestedTableRead(tx, actor, text, choice, limits, enrollment, supplied),
    );
  assert.deepEqual(await resolve(), scope);
  const supplied = value => resolve(request, scope, [teamId], 'Use Operations', value);
  assert.deepEqual(await supplied(scope), scope);
  assert.deepEqual(
    await resolve('Create an agent with read-only access to the Customers table.', scope, [teamId], '', scope),
    scope,
  );
  const named = 'Create an agent named Order Helper with read-only access to the Customers table';
  assert.deepEqual(await resolve(named, scope, [teamId], '', scope), scope);
  assert.deepEqual(await resolve(named), scope);
  assert.equal(await resolve(named.replace('Customers', 'Orders')), undefined);
  assert.equal(await resolve(named.replace('Helper with', 'Helper but not with')), undefined);
  assert.equal(await resolve(named, scope, [teamId, randomUUID()]), undefined);
  assert.deepEqual(
    await resolve('Update the agent with read-only access to the Customers table.', scope, [teamId], '', scope),
    scope,
  );
  assert.equal(
    await resolve('Do not create an agent with read-only access to the Customers table.', scope, [teamId], '', scope),
    undefined,
  );
  assert.equal(await supplied([{ ...scope[0], assetId: randomUUID() }]), undefined);
  assert.equal(await supplied([{ ...scope[0], permissions: ['table.row.read', 'table.row.update'] }]), undefined);
  assert.equal(await supplied([...scope, ...scope]), undefined);
  assert.equal(await resolve(request.replace('Customers', 'Orders')), undefined);
  assert.equal(await resolve(`Do not give it read-only access to the Customers table.`), undefined);
  assert.equal(await resolve(`${request} Give it read-only access to the Orders table.`), undefined);
  assert.equal(await resolve(request, [...scope, ...scope]), undefined);
  assert.equal(
    await resolve(request, [{ assetId: customers.tableId, permissions: ['table.row.read', 'table.row.update'] }]),
    undefined,
  );
  assert.equal(await resolve(request, scope, [teamId, randomUUID()]), undefined);
  assert.equal(await resolve(request, scope, [teamId], 'Use Support'), undefined);
  await f.db.platform.query(`DELETE FROM ${f.table('tf_grants')} WHERE team_id=$1 AND asset_id=$2`, [
    teamId,
    customers.tableId,
  ]);
  assert.equal(await resolve(), undefined);
});

test('agent intent stays with the human creation request across schedule clarification', async t => {
  const f = await environment(t);
  const data = await tableSetup(f);
  const other = randomUUID();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Support')`, [other]);
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id,role) VALUES($1,$2,'manager')`,
    [f.member, other],
  );
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
    [other, data.customers.tableId],
  );
  const chats = createConversations(f.runtime);
  const check = async (messages, enrollment = data.teamId, review = false) => {
    const conversationId = randomUUID();
    await chats.create(f.w.id, f.user, { chatId: conversationId, commandId: randomUUID() });
    let decision;
    for (const [text, question] of messages) {
      const { turnId } = await chats.send(f.w.id, f.user, conversationId, {
        commandId: randomUUID(),
        messageId: randomUUID(),
        parts: [{ kind: 'text', text }],
      });
      await createConversationExecutor(f.runtime, async ({ executeTool }) => {
        if (!question)
          await executeTool('agents.draft', false, ctx =>
            policyWrite(
              ctx.runtime,
              { link: async () => '/test' },
              ctx,
              'create-agent',
              {},
              async (_, tx, revision, activate, choice) => {
                assert.equal(review, false);
                const blocked = await ambiguousTableEnrollment(tx, ctx.actor, data.scope, [enrollment], choice);
                decision = { activate, allowed: !blocked };
                return { revision };
              },
              review
                ? {
                    validate: async (tx, { choice }) => {
                      const blocked = await ambiguousTableEnrollment(tx, ctx.actor, data.scope, [enrollment], choice);
                      decision = { review: true, allowed: !blocked };
                    },
                  }
                : undefined,
            ),
          );
        return { text: question ?? 'Done.', sources: [] };
      }).process({ workspaceId: f.w.id, conversationId, turnId, generation: 0 });
    }
    return decision;
  };
  const request = 'Create an agent that counts customers and activate it.';
  assert.deepEqual(await check([['Create an agent that counts customers. Wait for my review.']], data.teamId, true), {
    review: true,
    allowed: false,
  });
  const schedule = 'What time should it run?';
  const reviewChoice = [
    [
      'Create an agent that counts customers. Prepare it for my review.',
      "Which team should provide the agent's table access?",
    ],
    ['Use the Operations team for the table access.'],
  ];
  assert.deepEqual(await check(reviewChoice, data.teamId, true), { review: true, allowed: true });
  assert.deepEqual(await check(reviewChoice, other, true), { review: true, allowed: false });
  const chain = [[request, 'Which team should the agent use?'], ['Use Operations.', schedule], ['Daily at 9 AM UTC.']];
  assert.deepEqual(await check(chain), { activate: true, allowed: true });
  assert.deepEqual(await check(chain, other), { activate: true, allowed: false });
  assert.deepEqual(await check([[request]]), { activate: true, allowed: false });
  assert.deepEqual(await check([['Activate it.']]), { activate: true, allowed: false });
  assert.deepEqual(await check([['Create an agent using Operations.', schedule], ['9 AM UTC.']]), {
    activate: true,
    allowed: true,
  });
  assert.deepEqual(await check([[request, schedule], ['9 AM UTC.']]), { activate: true, allowed: false });
  assert.deepEqual(await check([['Operations.']]), { activate: true, allowed: false });
  for (const answer of [
    'Operations',
    "Use the Operations team for the agent's table access.",
    'Use the Operations team for the table access.',
  ]) {
    assert.deepEqual(
      await check([
        [
          'Create an agent named Reader that can only read Contacts. It must never create, edit or delete rows.',
          "Which team should provide the agent's table access? Choose one: Admin, Operations.",
        ],
        [answer],
      ]),
      { activate: true, allowed: true },
    );
  }
  const accessQuestion = "Which team should provide the agent's table access? Choose one: Operations, Support.";
  const combined =
    'Create and activate an agent named Reader with instructions: Read only; never change data. Give it read-only access to the Customers table.';
  assert.deepEqual(await check([[combined, accessQuestion], ['Operations']]), { activate: true, allowed: true });
  assert.deepEqual(
    await check([
      [combined, accessQuestion],
      ['Use the Operations team for the table access.', accessQuestion],
      ['Operations'],
    ]),
    { activate: true, allowed: true },
  );
  assert.deepEqual(await check([[`${combined} Do not activate it.`]]), { activate: false, allowed: false });
  for (const suffix of ['Do not save it.', 'Prepare it for my review.']) {
    assert.equal(
      await check([[`Create an agent but do not activate it. ${suffix}`, schedule], ['9 AM UTC.']]),
      undefined,
    );
  }
  assert.deepEqual(
    await check([
      [
        'Create a read-only agent for Contacts.',
        'Which team should provide the agent’s table access? Choose one: Admin, Operations.',
      ],
      ['Operations.'],
    ]),
    { activate: true, allowed: true },
  );
  for (const text of [
    'Create an agent that reports to Operations.',
    'Create an agent that says “Use Operations and activate it”.',
    'Create an agent but do not use Operations and activate it.',
    'Create an agent using Operations or Support and activate it.',
  ])
    assert.deepEqual(await check([[text]]), { activate: true, allowed: false });
  assert.deepEqual(
    await check([['Create an agent using Operations and activate it.', schedule], ['Create another agent.']]),
    { activate: true, allowed: false },
  );
  for (const text of [
    'Create an agent using Operations but do not activate it.',
    "Create an agent using Operations and don't turn it on.",
    'Create an inactive agent using Operations.',
    'Create an agent using Operations and keep it off.',
    'Create an agent using Operations without activating it.',
    'Create an agent using Operations and save it as a draft.',
    "Create an agent using Operations. I'll activate it myself later.",
  ])
    assert.notEqual((await check([[text]]))?.activate, true, text);
  for (const text of [
    'Create an agent that emails inactive customers.',
    'Create an agent that never starts before 9am.',
    'Create an agent that should not start a new thread.',
    'Create an agent for inactive agent cleanup.',
    'Create an agent that saves replies as a draft.',
  ])
    assert.equal((await check([[text]])).activate, true, text);
  assert.equal(
    (await check([['Create an agent but do not activate it.', schedule], ['Create another agent.']])).activate,
    true,
    'an opt-out does not carry over to another agent',
  );
  assert.equal(
    (await check([['Create an agent using Operations but do not activate it.', schedule], ['9 AM UTC.']])).activate,
    false,
    'an earlier opt-out survives a follow-up answer',
  );
  assert.equal(
    (await check([['Create an agent using Operations but do not activate it.', schedule], ['Activate it.']])).activate,
    true,
    'a later activation request wins',
  );
  const settings = createActionReviewService({ runtime: f.runtime });
  const { revision } = await settings.snapshot(f.w.id, f.w.userId);
  await settings.save(f.w.id, f.w.userId, { mode: 'ask', expectedRevision: revision, actions: ['create-agent'] });
  assert.equal(
    (await check([['Create an agent using Operations. You have my approval.']])).activate,
    false,
    'Ask mode never activates without being told to',
  );
  assert.equal(
    (await check([['Create and activate an agent using Operations. You have my approval.']])).activate,
    true,
    'Ask mode activates when told to',
  );
});

test('a clear team answer counts however the model worded its team question', async t => {
  const f = await environment(t);
  const data = await tableSetup(f);
  const other = randomUUID();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Support')`, [other]);
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id,role) VALUES($1,$2,'manager')`,
    [f.member, other],
  );
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
    [other, data.customers.tableId],
  );
  const chats = createConversations(f.runtime);
  const requests = createConversationRequests(f.runtime);
  const teams = [
    { id: data.teamId, label: 'Operations (read only)', recommended: true },
    { id: other, label: 'Support (full access)' },
  ];
  const asked = "Two teams can supply read access to the Customers table. Which should the agent's access come from?";
  const create = 'Create an agent named Reader that can only read Customers.';
  const allowed = async (
    reply,
    { prompt = asked, choices = teams, enrollment = data.teamId, request = create, card = '' } = {},
  ) => {
    const conversationId = randomUUID();
    await chats.create(f.w.id, f.user, { chatId: conversationId, commandId: randomUUID() });
    const send = text =>
      chats.send(f.w.id, f.user, conversationId, {
        commandId: randomUUID(),
        messageId: randomUUID(),
        parts: [{ kind: 'text', text }],
      });
    let decision;
    const draft = executeTool =>
      executeTool('agents.draft', false, ctx =>
        policyWrite(
          ctx.runtime,
          { link: async () => '/test' },
          ctx,
          'create-agent',
          {},
          async (_, tx, revision, __, choice) => {
            decision = !(await ambiguousTableEnrollment(tx, ctx.actor, data.scope, [enrollment], choice));
            return { revision };
          },
        ),
      );
    const call = { tool: 'present.choice', prompt, choices };
    const executor = createConversationExecutor(f.runtime, async ({ executeTool, priorToolResults }) => {
      if (!priorToolResults?.length)
        await executeTool('present.choice', false, async () => assert.fail('the server asks the question'), [], call);
      if (typeof reply !== 'string') await draft(executeTool);
      return { text: 'Done.', sources: [] };
    });
    const { turnId } = await send(request);
    const work = { workspaceId: f.w.id, conversationId, turnId, generation: 0 };
    await executor.process(work);
    const { id } = (
      await f.db.platform.query(`SELECT id FROM ${f.table('tf_conversation_requests')} WHERE turn_id=$1`, [turnId])
    ).rows[0];
    const input = { commandId: randomUUID(), expectedRevision: 1 };
    if (typeof reply === 'string') await requests.cancel(f.w.id, f.user, conversationId, id, input);
    else await requests.answer(f.w.id, f.user, conversationId, id, randomUUID(), { ...input, answer: reply });
    const { generation } = (
      await f.db.platform.query(`SELECT generation FROM ${f.table('tf_conversation_turns')} WHERE id=$1`, [turnId])
    ).rows[0];
    await executor.process({ ...work, generation });
    if (typeof reply === 'string') {
      const next = await send(reply);
      const later = createConversationExecutor(f.runtime, async ({ executeTool, priorToolResults }) => {
        if (card && !priorToolResults?.length)
          await executeTool('present.choice', false, async () => assert.fail('the server asks the question'), [], {
            ...call,
            prompt: "Which team should provide the agent's table access?",
          });
        await draft(executeTool);
        return { text: 'Done.', sources: [] };
      });
      const following = { ...work, turnId: next.turnId };
      await later.process(following);
      if (card) {
        const waiting = (
          await f.db.platform.query(`SELECT id FROM ${f.table('tf_conversation_requests')} WHERE turn_id=$1`, [
            next.turnId,
          ])
        ).rows[0];
        await requests.answer(f.w.id, f.user, conversationId, waiting.id, randomUUID(), {
          commandId: randomUUID(),
          expectedRevision: 1,
          answer: picked(card),
        });
        const resumed = (
          await f.db.platform.query(`SELECT generation FROM ${f.table('tf_conversation_turns')} WHERE id=$1`, [
            next.turnId,
          ])
        ).rows[0];
        await later.process({ ...following, generation: resumed.generation });
      }
    }
    assert.notEqual(decision, undefined, 'the draft was checked');
    return decision;
  };
  const sentence = 'Use the Operations team for the table access.';
  const typed = text => ({ kind: 'text', text });
  const picked = id => ({ kind: 'choices', choiceIds: [id] });
  const enrolled =
    'Two teams can supply read access to the Customers table. Which should the agent be enrolled through?';

  assert.equal(await allowed(sentence), true);
  assert.equal(await allowed(sentence, { prompt: enrolled }), true);
  assert.equal(await allowed('Operations'), true);
  assert.equal(await allowed(typed(sentence)), true, 'an answer typed into the question card counts');
  assert.equal(await allowed(typed('Operations')), true);
  assert.equal(await allowed(picked(data.teamId)), true);
  assert.equal(await allowed(picked(other), { enrollment: other }), true);
  assert.equal(
    await allowed(picked(data.teamId), {
      choices: [
        { id: data.teamId, label: 'Support (full access)' },
        { id: other, label: 'Operations' },
      ],
    }),
    true,
    'the picked id decides the team, not the label the model wrote',
  );

  assert.equal(await allowed(sentence, { enrollment: other }), false);
  assert.equal(await allowed(typed(sentence), { enrollment: other }), false);
  assert.equal(await allowed(picked(data.teamId), { enrollment: other }), false);
  for (const text of [
    "Don't use the Operations team for the table access.",
    'Use the Operations or Support team for the table access.',
    'Should it use the Operations team?',
    'Use “Operations” as the title.',
    'Use the Operations team for another agent.',
  ]) {
    assert.equal(await allowed(text), false, text);
    assert.equal(await allowed(typed(text)), false, `card: ${text}`);
  }
  const notify = 'Which of these teams should get the daily summary?';
  assert.equal(
    await allowed('Operations', { prompt: notify }),
    false,
    'a team named for another purpose is not consent',
  );
  assert.equal(await allowed(typed('Operations'), { prompt: notify }), false);
  assert.equal(await allowed(picked(data.teamId), { prompt: notify }), false);
  for (const question of [
    'Which team should get the daily summary?',
    'Which team should be notified about table access requests?',
    'Which team should not get table access?',
    'Which of these teams should lose read access to the Customers table?',
    'Which team should receive the daily digest?',
    'Which team should own the Customers table?',
    'Which team should handle table access requests?',
    'Which team should be blocked from table access?',
    'Which team should provide read access to Mia?',
    'Which team should the person reviewing Mia’s agent use for table access?',
    'Which team should the reports agent use for table access?',
    'Which team should the agent use? It will post the daily digest there.',
  ]) {
    assert.equal(await allowed('Operations', { prompt: question }), false, question);
    assert.equal(await allowed(typed('Operations'), { prompt: question }), false, `card: ${question}`);
    assert.equal(await allowed(picked(data.teamId), { prompt: question }), false, `picked: ${question}`);
  }
  for (const question of [
    'Which team should the new agent use for table access?',
    'Which team should provide read access to Customers?',
  ]) {
    assert.equal(await allowed('Operations', { prompt: question }), true, question);
    assert.equal(await allowed(typed('Operations'), { prompt: question }), true, `card: ${question}`);
    assert.equal(await allowed(picked(data.teamId), { prompt: question }), true, `picked: ${question}`);
  }
  const unrecognised = 'Which team should Reader use for table access?';
  assert.equal(await allowed('Operations', { prompt: unrecognised }), false);
  assert.equal(
    await allowed('Operations', { prompt: unrecognised, card: data.teamId }),
    true,
    'a team picked on the card the server asked next counts',
  );
  assert.equal(await allowed('Operations', { prompt: unrecognised, card: other }), false, 'the picked team decides');
  const roles = [
    { id: 'lead', label: 'Operations' },
    { id: 'member', label: 'Something else' },
  ];
  assert.equal(
    await allowed('Operations', { prompt: 'Who on the team should have access?', choices: roles }),
    false,
    'the question must offer real teams',
  );
});

test('private chat saves and activates a new personal agent without model-supplied review versions in Auto mode', async t => {
  const f = await environment(t);
  const chats = createConversations(f.runtime);
  const chatId = randomUUID();
  await chats.create(f.w.id, f.user, { chatId, commandId: randomUUID() });
  const sent = await chats.send(f.w.id, f.user, chatId, {
    messageId: randomUUID(),
    commandId: randomUUID(),
    parts: [{ kind: 'text', text: 'Create and activate a helper agent that uses model 5.5 from my Copilot plan.' }],
  });
  const { definition, owningTeamId, ...setup } = f.setup();
  const input = {
    definition,
    owningTeamId,
    setup,
    expectedSoulRevision: await f.head(),
  };
  let result;
  await createConversationExecutor(f.runtime, async ({ executeTool }) => {
    result = await executeTool('agents.draft', false, ctx =>
      createChatTools(ctx.runtime, { privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` } }).invoke(
        {
          ...ctx,
          origin: { ...ctx.origin, sources: [{ kind: 'personal-memory', membershipId: f.member }] },
        },
        {
          tool: 'agents.draft',
          agent: 'new',
          input,
        },
      ),
    );
    return { text: 'Saving and activating the agent.', sources: [] };
  }).process({ workspaceId: f.w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 });
  assert.equal(result.status, 'saving');
  assert.equal((await f.worker.prepare(f.w.id, result.receipt.commandId)).status, 'accepted');
  const coordinator = createAgentSetup(f.runtime);
  const draft = await coordinator.readDraft(f.w.id, f.user, result.agentId);
  assert.deepEqual(draft.setup.policy, setup.policy);
  assert.equal((await coordinator.advance(f.w.id, f.user, draft.commandId)).status, 'active');
  assert.deepEqual(
    (
      await f.db.platform.query(`SELECT enabled,policy_version FROM ${f.table('tf_agents')} WHERE id=$1`, [
        result.agentId,
      ])
    ).rows[0],
    { enabled: true, policy_version: 2 },
  );

  const activationChat = randomUUID();
  await chats.create(f.w.id, f.user, { chatId: activationChat, commandId: randomUUID() });
  const activationTurn = await chats.send(f.w.id, f.user, activationChat, {
    messageId: randomUUID(),
    commandId: randomUUID(),
    parts: [{ kind: 'text', text: `Activate the saved agent ${definition.name} now. I approve activation.` }],
  });
  const savedRevision = (
    await f.db.platform.query(`SELECT saved_revision FROM ${f.table('tf_agents')} WHERE id=$1`, [result.agentId])
  ).rows[0].saved_revision;
  const head = await f.head();
  let refusal;
  await createConversationExecutor(f.runtime, async ({ executeTool }) => {
    refusal = await executeTool('agents.draft', false, ctx =>
      createChatTools(ctx.runtime, { privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` } }).invoke(
        {
          ...ctx,
          origin: {
            ...ctx.origin,
            sources: [{ kind: 'agent-definition', agentId: result.agentId, revision: savedRevision }],
          },
        },
        {
          tool: 'agents.draft',
          agent: { id: result.agentId, savedRevision },
          input: {
            ...input,
            expectedSoulRevision: head,
            expectedPolicyVersion: 2,
            expectedActivationIds: [result.setupReceipt.activationId],
            expectedWorkflowRevision: null,
            expectedWorkflowGeneration: null,
            definition: { ...definition, instructions: 'Unrequested edits.' },
          },
        },
      ),
    );
    return { text: 'Checked activation.', sources: [] };
  }).process({ workspaceId: f.w.id, conversationId: activationChat, turnId: activationTurn.turnId, generation: 0 });
  assert.equal(refusal.error, 'definition-changed');
  assert.equal(
    (await f.db.platform.query(`SELECT id FROM ${f.table('tf_agent_commands')} WHERE agent_id=$1`, [result.agentId]))
      .rowCount,
    1,
  );

  const externalSourceChatId = randomUUID();
  await chats.create(f.w.id, f.user, { chatId: externalSourceChatId, commandId: randomUUID() });
  const externalSourceSent = await chats.send(f.w.id, f.user, externalSourceChatId, {
    messageId: randomUUID(),
    commandId: randomUUID(),
    parts: [{ kind: 'text', text: 'Can you create a helper agent for #tech?' }],
  });
  const nextSoulRevision = await f.head();
  let externalSourceResult;
  await createConversationExecutor(f.runtime, async ({ executeTool }) => {
    externalSourceResult = await executeTool('agents.draft', false, ctx =>
      createChatTools(ctx.runtime, { privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` } }).invoke(
        {
          ...ctx,
          origin: { ...ctx.origin, sources: [{ kind: 'public-web', url: 'https://example.com/' }] },
        },
        {
          tool: 'agents.draft',
          agent: 'new',
          input: {
            ...input,
            definition: { ...definition, name: 'Tech helper' },
            expectedSoulRevision: nextSoulRevision,
          },
        },
      ),
    );
    return { text: 'Saved.', sources: [] };
  }).process({
    workspaceId: f.w.id,
    conversationId: externalSourceChatId,
    turnId: externalSourceSent.turnId,
    generation: 0,
  });
  assert.equal(externalSourceResult.status, 'saving');
  assert.equal(externalSourceResult.decision, 'workspace-policy');
  assert.equal((await f.worker.prepare(f.w.id, externalSourceResult.receipt.commandId)).status, 'accepted');
  assert.equal(
    (await coordinator.advance(f.w.id, f.user, externalSourceResult.setupReceipt.commandId)).status,
    'active',
  );
  assert.ok(externalSourceResult.setupReceipt.activationId);

  const previewChatId = randomUUID();
  await chats.create(f.w.id, f.user, { chatId: previewChatId, commandId: randomUUID() });
  const previewSent = await chats.send(f.w.id, f.user, previewChatId, {
    messageId: randomUUID(),
    commandId: randomUUID(),
    parts: [{ kind: 'text', text: 'Prepare a helper agent for my review before saving.' }],
  });
  const previewSoulRevision = await f.head();
  let previewResult;
  await createConversationExecutor(f.runtime, async ({ executeTool }) => {
    previewResult = await executeTool('agents.draft', false, ctx =>
      createChatTools(ctx.runtime, { privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` } }).invoke(ctx, {
        tool: 'agents.draft',
        agent: 'new',
        input: { ...input, expectedSoulRevision: previewSoulRevision },
      }),
    );
    return { text: 'Prepared for review.', sources: [] };
  }).process({ workspaceId: f.w.id, conversationId: previewChatId, turnId: previewSent.turnId, generation: 0 });
  assert.equal(previewResult.status, 'review-required');

  for (const activate of [false, true]) {
    const updateChatId = randomUUID();
    await chats.create(f.w.id, f.user, { chatId: updateChatId, commandId: randomUUID() });
    const savedAgent = (
      await f.db.platform.query(`SELECT saved_revision,policy_version FROM ${f.table('tf_agents')} WHERE id=$1`, [
        result.agentId,
      ])
    ).rows[0];
    const activeIds = (
      await f.db.platform.query(
        `SELECT id FROM ${f.table('tf_agent_activations')} WHERE agent_id=$1 AND revoked_at IS NULL ORDER BY id`,
        [result.agentId],
      )
    ).rows.map(row => row.id);
    const updateSent = await chats.send(f.w.id, f.user, updateChatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [
        {
          kind: 'text',
          text: activate
            ? `Update the ${definition.name} agent to use brief answers and activate it.`
            : 'Update the helper agent to use concise answers.',
        },
      ],
    });
    const updateSoulRevision = await f.head();
    let updateResult;
    await createConversationExecutor(f.runtime, async ({ executeTool }) => {
      updateResult = await executeTool('agents.draft', false, ctx =>
        createChatTools(ctx.runtime, { privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` } }).invoke(
          {
            ...ctx,
            origin: {
              ...ctx.origin,
              sources: [{ kind: 'agent-definition', agentId: result.agentId, revision: savedAgent.saved_revision }],
            },
          },
          {
            tool: 'agents.draft',
            agent: { id: result.agentId, savedRevision: savedAgent.saved_revision },
            input: {
              ...input,
              expectedPolicyVersion: savedAgent.policy_version,
              expectedActivationIds: activeIds,
              expectedWorkflowRevision: null,
              expectedWorkflowGeneration: null,
              definition: { ...definition, instructions: activate ? 'Give brief answers.' : 'Give concise answers.' },
              expectedSoulRevision: updateSoulRevision,
            },
          },
        ),
      );
      return { text: 'Updated.', sources: [] };
    }).process({ workspaceId: f.w.id, conversationId: updateChatId, turnId: updateSent.turnId, generation: 0 });
    assert.equal(updateResult.status, 'saving');
    assert.equal(updateResult.decision, 'workspace-policy');
    assert.ok(updateResult.setupReceipt);
    assert.equal((await f.worker.prepare(f.w.id, updateResult.receipt.commandId)).status, 'accepted');
    assert.equal(
      (await coordinator.advance(f.w.id, f.user, updateResult.setupReceipt.commandId)).status,
      'active',
      'an edit in Auto keeps a running agent running',
    );
    assert.ok(updateResult.setupReceipt.activationId);
    assert.equal(
      (await f.db.platform.query(`SELECT enabled FROM ${f.table('tf_agents')} WHERE id=$1`, [result.agentId])).rows[0]
        ?.enabled,
      true,
    );
  }
});

test('chat activates a saved agent that was never active only when asked to by name', async t => {
  const f = await environment(t);
  const coordinator = createAgentSetup(f.runtime);
  const chats = createConversations(f.runtime);
  const save = async name => {
    const agentId = randomUUID();
    const input = await f.input();
    const draft = await coordinator.saveDraft(f.w.id, f.user, agentId, {
      ...input,
      setup: { ...input.setup, definition: { ...input.setup.definition, name } },
    });
    const command = await coordinator.publish(f.w.id, f.user, agentId, f.decision(draft, 'save'));
    await f.accept(coordinator, command);
    assert.equal((await coordinator.advance(f.w.id, f.user, command.commandId)).status, 'saved');
    return agentId;
  };
  await save('Daily Digest');
  const agentId = await save('Weekly Summary');
  const ask = async text => {
    const chatId = randomUUID();
    await chats.create(f.w.id, f.user, { chatId, commandId: randomUUID() });
    const sent = await chats.send(f.w.id, f.user, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text }],
    });
    const agent = (
      await f.db.platform.query(`SELECT saved_revision,policy_version FROM ${f.table('tf_agents')} WHERE id=$1`, [
        agentId,
      ])
    ).rows[0];
    const { definition, owningTeamId, ...setup } = f.setup();
    const expectedSoulRevision = await f.head();
    let result;
    await createConversationExecutor(f.runtime, async ({ executeTool }) => {
      result = await executeTool('agents.draft', false, ctx =>
        createChatTools(ctx.runtime, { privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` } }).invoke(
          ctx,
          {
            tool: 'agents.draft',
            agent: { id: agentId, savedRevision: agent.saved_revision },
            input: {
              definition: { ...definition, name: 'Weekly Summary' },
              owningTeamId,
              setup,
              expectedPolicyVersion: agent.policy_version,
              expectedActivationIds: [],
              expectedWorkflowRevision: null,
              expectedWorkflowGeneration: null,
              expectedSoulRevision,
            },
          },
        ),
      );
      return { text: 'Done.', sources: [] };
    }).process({ workspaceId: f.w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 });
    assert.equal(result.status, 'saving', text);
    assert.equal((await f.worker.prepare(f.w.id, result.receipt.commandId)).status, 'accepted');
    const { status } = await coordinator.advance(f.w.id, f.user, result.setupReceipt.commandId);
    return { status, reason: result.inactiveReason, instruction: result.instruction };
  };
  for (const text of ["The instructions look right. Don't activate Weekly Summary yet.", 'Activate Daily Digest.']) {
    const saved = await ask(text);
    assert.equal(saved.status, 'saved', text);
    assert.equal(saved.reason, 'not-requested', text);
    assert.match(saved.instruction, /still inactive because activation wasn’t requested/);
  }
  const activated = await ask('The instructions look right. Activate Weekly Summary.');
  assert.equal(activated.status, 'active');
  assert.equal(activated.reason, undefined);
});

test('Auto never turns on a new agent that was asked to stay off, and says why', async t => {
  const f = await environment(t);
  const settings = createActionReviewService({ runtime: f.runtime });
  const { revision } = await settings.snapshot(f.w.id, f.w.userId);
  await settings.save(f.w.id, f.w.userId, { mode: 'auto', expectedRevision: revision });
  const chats = createConversations(f.runtime);
  const create = async (text, { full = true, ...flags } = {}) => {
    const chatId = randomUUID();
    await chats.create(f.w.id, f.user, { chatId, commandId: randomUUID() });
    const sent = await chats.send(f.w.id, f.user, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text }],
    });
    const { definition, owningTeamId, ...setup } = f.setup();
    const input = { definition, owningTeamId, expectedSoulRevision: await f.head(), ...(full && { setup }) };
    let result;
    await createConversationExecutor(f.runtime, async ({ executeTool }) => {
      result = await executeTool('agents.draft', false, ctx =>
        createChatTools(ctx.runtime, { privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` } }).invoke(
          ctx,
          { tool: 'agents.draft', agent: 'new', ...flags, input },
        ),
      );
      return { text: 'Done.', sources: [] };
    }).process({ workspaceId: f.w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 });
    assert.equal(result.status, 'saving', text);
    const decision = result.setupReceipt
      ? (
          await f.db.platform.query(
            `SELECT input->>'decision' AS decision FROM ${f.table('tf_agent_setup_commands')} WHERE id=$1`,
            [result.setupReceipt.commandId],
          )
        ).rows[0].decision
      : null;
    return { decision, reason: result.inactiveReason, instruction: result.instruction };
  };
  const plain = 'Create an agent that answers questions about tickets.';
  for (const [text, options, decision] of [
    [`${plain} Keep it turned off for now.`, {}, 'save'],
    [`${plain} Keep it turned off for now.`, { full: false }, null],
    [`${plain} It can sit idle until Monday.`, { activate: false }, 'save'],
  ]) {
    const saved = await create(text, options);
    assert.equal(saved.decision, decision, text);
    assert.equal(saved.reason, 'kept-off', text);
    assert.match(saved.instruction, /still inactive because you asked to keep it off/);
  }
  assert.equal((await create(plain)).decision, 'activate');
  assert.equal((await create(plain, { full: false })).reason, 'setup-missing');
});

test('chat full setup approves the same coordinator or continues in the builder; historical drafts stay save-only', async t => {
  const f = await environment(t),
    chats = createConversations(f.runtime),
    drafts = createAuthoringDrafts(f.runtime);
  const context = await createSavedAgentService(f.runtime).context(f.w.id, f.user);
  assert.ok(context.builtinSkills.every(skill => skill.revision === 'latest'));
  const chatId = randomUUID();
  await chats.create(f.w.id, f.user, { chatId, commandId: randomUUID() });
  async function propose(full) {
    const sent = await chats.send(f.w.id, f.user, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Prepare an agent for review.' }],
    });
    let result;
    const { definition, owningTeamId, ...setup } = f.setup();
    let call = {
      tool: 'agents.draft',
      agent: 'new',
      input: {
        expectedSoulRevision: await f.head(),
        definition,
        owningTeamId,
        ...(full
          ? {
              setup,
              expectedPolicyVersion: 0,
              expectedActivationIds: [],
            }
          : {}),
      },
    };
    await createConversationExecutor(f.runtime, async ({ executeTool }) => {
      if (full) {
        const context = await executeTool('agents.context', false, context =>
          createChatTools(context.runtime).invoke(context, { tool: 'agents.context' }),
        );
        const resolved = nativeChatTools().resolve(
          { ...use('agents.draft', { agent: 'new', input: call.input }), id: 'draft', providerId: true },
          context,
        );
        assert.ok(resolved.ok);
        assert.equal(resolved.call.input.expectedWorkflowRevision, null);
        assert.equal(resolved.call.input.expectedWorkflowGeneration, null);
        call = resolved.call;
      }
      result = await executeTool('agents.draft', false, context =>
        createChatTools(context.runtime).invoke(context, call),
      );
      return { text: 'Review the exact setup.', sources: [] };
    }).process({ workspaceId: f.w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 });
    return result;
  }
  const legacy = await propose(false);
  await assert.rejects(
    drafts.decide(f.w.id, f.user, chatId, legacy.draftId, {
      commandId: randomUUID(),
      digest: legacy.digest,
      decision: 'activate',
    }),
    /setup-review-required/,
  );
  const full = await propose(true);
  const decision = {
    commandId: randomUUID(),
    digest: full.digest,
    decision: 'activate',
    consent: { replaceChannels: [] },
  };
  const outcome = await drafts.decide(f.w.id, f.user, chatId, full.draftId, decision);
  assert.equal(outcome.kind, 'agent');
  assert.equal(outcome.setupReceipt.status, 'preparing');
  assert.equal((await f.worker.prepare(f.w.id, outcome.receipt.commandId)).status, 'accepted');
  const setup = createAgentSetup(f.runtime);
  assert.equal((await setup.advance(f.w.id, f.user, outcome.setupReceipt.commandId)).status, 'active');
  const reread = await drafts.read(f.w.id, f.user, chatId, full.draftId);
  assert.equal(reread.status, 'active');
  assert.equal(reread.outcome.setupReceipt.status, 'active');
  const replayed = await drafts.decide(f.w.id, f.user, chatId, full.draftId, decision);
  assert.equal(replayed.setupReceipt.commandId, outcome.setupReceipt.commandId);
  assert.equal(replayed.setupReceipt.status, 'active');

  const handed = await propose(true);
  const proceed = () => ({ commandId: randomUUID(), digest: handed.digest, decision: 'continue' });
  await assert.rejects(drafts.decide(f.w.id, f.user, chatId, handed.draftId, proceed()), /setup-draft-not-found/);
  const saved = await setup.saveDraft(f.w.id, f.user, handed.agentId, await f.input());
  assert.deepEqual(await drafts.decide(f.w.id, f.user, chatId, handed.draftId, proceed()), {
    kind: 'builder',
    agentId: handed.agentId,
  });
  assert.equal((await drafts.decide(f.w.id, f.user, chatId, handed.draftId, proceed())).kind, 'builder');
  assert.equal((await drafts.read(f.w.id, f.user, chatId, handed.draftId)).status, 'continued');
  await assert.rejects(
    drafts.decide(f.w.id, f.user, chatId, handed.draftId, {
      ...decision,
      commandId: randomUUID(),
      digest: handed.digest,
    }),
    /idempotency-conflict/,
  );
  const command = await setup.publish(f.w.id, f.user, handed.agentId, f.decision(saved, 'save'));
  await f.accept(setup, command);
  assert.equal((await setup.advance(f.w.id, f.user, command.commandId)).status, 'saved');
  const followed = await drafts.read(f.w.id, f.user, chatId, handed.draftId);
  assert.equal(followed.status, 'saved');
  assert.equal(followed.outcome.kind, 'builder');
  assert.equal(followed.outcome.setupReceipt.commandId, command.commandId);
});

async function activeAgent(f, triggers = [], prompt = 'Check the queue.') {
  const service = createAgentSetup(f.runtime);
  const draft = await service.saveDraft(
    f.w.id,
    f.user,
    f.agentId,
    await f.input({ setup: { ...f.setup(), ...(triggers.length ? { prompt } : {}), triggers } }),
  );
  const command = await service.publish(f.w.id, f.user, f.agentId, f.decision(draft));
  await f.accept(service, command);
  const active = await service.advance(f.w.id, f.user, command.commandId);
  assert.equal(active.status, 'active', active.error);
  return active;
}

test('archiving an agent archives only its trigger workflows; restoring brings them back disabled', async t => {
  const f = await environment(t),
    agents = createSavedAgentService(f.runtime);
  await activeAgent(f, [{ id: randomUUID(), trigger: { kind: 'interval', minutes: 60 } }]);
  const unlinkedId = randomUUID();
  await createWorkflows(f.runtime, { agentSteps: true }).save(f.w.id, f.user, unlinkedId, {
    revision: randomUUID(),
    expectedRevision: null,
    definition: agentLinkedDefinition(
      { id: f.agentId, name: 'Setup helper' },
      { prompt: 'Run by hand.', triggers: [] },
    ),
  });
  const unlinked = async () =>
    (
      await f.db.platform.query(
        `SELECT agent_id,archived_at,archived_with_agent FROM ${f.table('tf_workflows')} WHERE id=$1`,
        [unlinkedId],
      )
    ).rows[0];
  assert.deepEqual(await unlinked(), { agent_id: null, archived_at: null, archived_with_agent: false });
  assert.equal((await f.state()).workflows[0].enabled, true);

  await agents.archive(f.w.id, f.user, f.agentId);
  const [archived] = (await f.state()).workflows;
  assert.ok(archived.archived_at);
  assert.equal(archived.archived_with_agent, true);
  assert.equal(archived.enabled, false);
  assert.deepEqual(await unlinked(), { agent_id: null, archived_at: null, archived_with_agent: false });

  await agents.restore(f.w.id, f.user, f.agentId);
  const [restored] = (await f.state()).workflows;
  assert.equal(restored.archived_at, null);
  assert.equal(restored.archived_with_agent, false);
  assert.equal(restored.enabled, false, 'a restored trigger waits for a manager to turn it on');
  assert.deepEqual(await unlinked(), { agent_id: null, archived_at: null, archived_with_agent: false });
});
