import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { inTransaction } from '@tulipfarm/workspace-storage/provisioning';
import { activateGeneration, createGeneration } from '@tulipfarm/tables/store';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { createWorkflows } from '@tulipfarm/workflows';
import { createConversations } from '../../conversations/src/index.ts';
import { configureKeepPersonalMemory, createPersonalMemoryService } from '../../conversations/src/personal-memory.ts';
import { fakeKeep } from '../../conversations/test/fake-keep.ts';
import { createConversationExecutor } from '../../conversations/src/runtime.ts';
import { conversationFixture } from '../../conversations/test/fixture.ts';
import { connect, fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { createAuthoringDrafts } from '../src/drafts.ts';
import { createChatTools } from '../src/tools.ts';
import { savedTaskAgent } from './task-fixture.ts';
import { providerSetupFetch } from '../../workflows/test/provider-fixture.ts';

const keep = fakeKeep();
configureKeepPersonalMemory({ client: keep.client });
(await import('@tulipfarm/conversations/personal-memory')).configureKeepPersonalMemory({ client: keep.client });

const weekdayReview = {
  version: 1,
  name: 'Review open tickets',
  triggers: [{ id: 'cron', kind: 'cron', expression: '0 9 * * 1-5', timezone: 'America/New_York' }],
  steps: [{ id: 'review', kind: 'human', prompt: 'Review open tickets.', timeoutSeconds: 86400 }],
};

test(
  'chat edits configured provider workflows without secrets and rechecks retained source access',
  { timeout: 60000 },
  async t => {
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
    const user = randomUUID(),
      member = randomUUID(),
      outsider = randomUUID(),
      outsiderMember = randomUUID();
    await db.platform.query(
      `INSERT INTO "${w.names.schema}".tf_memberships (id,user_id,role) VALUES ($1,$2,'member'),($3,$4,'member')`,
      [member, user, outsiderMember, outsider],
    );
    const service = createWorkflows(runtime, {
      keyring: { activeKeyId: 'fixture', keys: { fixture: 'ab'.repeat(32) } },
      providerFetch: providerSetupFetch,
    });
    const sheets = randomUUID(),
      forms = randomUUID();
    for (const input of [
      {
        id: sheets,
        name: 'Orders',
        source: { provider: 'sheets', spreadsheetId: 'orders', range: 'Orders!A2:B1000', keyColumn: 0 },
      },
      { id: forms, name: 'Feedback', source: { provider: 'forms', formId: 'feedback' } },
    ]) {
      await service.providers.create(w.id, w.userId, { ...input, token: 'fixture-token-never-in-chat', consent: true });
      await service.providers.share(w.id, w.userId, input.id, {
        principal: { kind: 'person', id: member },
        permissions: ['use'],
      });
    }
    await service.providers.share(w.id, w.userId, sheets, {
      principal: { kind: 'person', id: outsiderMember },
      permissions: ['manage'],
    });
    const chats = createConversations(runtime),
      drafts = createAuthoringDrafts(runtime);
    async function turn(
      calls,
      { actor = user, chatId = randomUUID(), fresh = true, text = 'Configured provider details.' } = {},
    ) {
      if (fresh) await chats.create(w.id, actor, { chatId, commandId: randomUUID() });
      const sent = await chats.send(w.id, actor, chatId, {
        messageId: randomUUID(),
        commandId: randomUUID(),
        parts: [{ kind: 'text', text: 'Help me with this workflow.' }],
      });
      const outputs = [];
      let messages;
      const executor = createConversationExecutor(runtime, async input => {
        messages = input.messages;
        for (const call of calls)
          outputs.push(
            (
              await input.executeTool(
                call.tool,
                false,
                context => createChatTools(context.runtime).invokeWithSources(context, call),
                [],
                call,
              )
            ).result,
          );
        return { text, sources: [] };
      });
      assert.equal(
        await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
        'completed',
      );
      return { chatId, outputs, messages };
    }
    assert.deepEqual(
      (await turn([{ tool: 'workflows.providers' }], { actor: outsider })).outputs[0].providers,
      [],
      'manage alone does not grant source use',
    );
    const choices = (await turn([{ tool: 'workflows.providers' }])).outputs[0].providers;
    assert.deepEqual(choices.map(source => source.id).sort(), [sheets, forms].sort());
    assert.equal(JSON.stringify(choices).includes('fixture-token-never-in-chat'), false);
    assert.equal(
      choices.every(
        source => source.enabled && source.authorized && source.capabilities.use && !source.capabilities.manage,
      ),
      true,
    );
    const definition = {
      version: 1,
      name: 'Updated orders',
      triggers: [{ id: 'provider', kind: 'provider', integrationId: sheets, event: 'updated', minutes: 1 }],
      steps: [{ id: 'copy', kind: 'transform', fields: { order: { kind: 'input', path: [] } } }],
    };
    const invalid = (
      await turn([
        {
          tool: 'workflows.draft',
          definition: JSON.stringify({
            ...definition,
            triggers: [{ ...definition.triggers[0], integrationId: forms }],
          }),
          activate: true,
        },
      ])
    ).outputs[0];
    assert.equal(invalid.error, 'provider-source-denied', 'updated events are Sheets-only');
    const proposed = await turn(
      [
        { tool: 'workflows.providers' },
        { tool: 'workflows.draft', definition: JSON.stringify(definition), activate: true },
      ],
      { text: 'Private provider draft details.' },
    );
    const draft = proposed.outputs[1];
    assert.equal(draft.status, 'review-required');
    assert.deepEqual(await service.list(w.id, user), []);
    const outcome = await drafts.decide(w.id, user, proposed.chatId, draft.draftId, {
      commandId: randomUUID(),
      digest: draft.digest,
      decision: 'save',
    });
    assert.equal(outcome.activation, 'activated');
    assert.deepEqual((await service.definition(w.id, user, outcome.workflowId)).definition, definition);
    const { runId: retainedRun } = await service.start(w.id, user, outcome.workflowId, {
      requestId: randomUUID(),
      input: {},
    });
    assert.deepEqual((await service.runDetail(w.id, user, outcome.workflowId, retainedRun)).definition, definition);
    await service.providers.share(w.id, w.userId, forms, {
      principal: { kind: 'person', id: member },
      permissions: [],
    });
    await assert.rejects(
      service.definition(w.id, user, outcome.workflowId),
      AccessDenied,
      'definition reads recheck retained sources beyond structural trigger references',
    );
    await assert.rejects(
      service.runDetail(w.id, user, outcome.workflowId, retainedRun),
      AccessDenied,
      'run-pinned definitions use the same retained-source boundary',
    );
    await service.providers.share(w.id, w.userId, forms, {
      principal: { kind: 'person', id: member },
      permissions: ['use'],
    });
    assert.deepEqual((await service.definition(w.id, user, outcome.workflowId)).definition, definition);
    const reading = await turn([{ tool: 'workflows.read', workflowId: outcome.workflowId }], {
      text: 'Private provider definition details.',
    });
    assert.deepEqual(reading.outputs[0].definition, definition);
    const editing = await turn([
      { tool: 'workflows.providers' },
      {
        tool: 'workflows.draft',
        workflowId: outcome.workflowId,
        revision: outcome.revision,
        definition: JSON.stringify({ ...definition, name: 'Renamed orders' }),
        activate: false,
      },
    ]);
    const edit = editing.outputs[1];
    const approval = { commandId: randomUUID(), digest: edit.digest, decision: 'save' };
    await service.providers.share(w.id, w.userId, sheets, {
      principal: { kind: 'person', id: member },
      permissions: [],
    });
    await assert.rejects(service.definition(w.id, user, outcome.workflowId), AccessDenied);
    await assert.rejects(drafts.read(w.id, user, editing.chatId, edit.draftId), AccessDenied);
    await assert.rejects(drafts.decide(w.id, user, editing.chatId, edit.draftId, approval), AccessDenied);
    const history = await chats.history(w.id, user, reading.chatId, {});
    assert.equal(JSON.stringify(history).includes('Private provider definition details.'), false);
    assert.equal(history.messages.flatMap(message => message.tools).flatMap(tool => tool.workflows ?? []).length, 0);
    const resumed = await turn([], { chatId: reading.chatId, fresh: false, text: 'No private source content.' });
    assert.equal(
      JSON.stringify(resumed.messages).includes('Private provider definition details.'),
      false,
      'revoked definitions do not return to model context',
    );
    await service.providers.share(w.id, w.userId, sheets, {
      principal: { kind: 'person', id: member },
      permissions: ['use'],
    });
    await service.providers.update(w.id, w.userId, sheets, {
      commandId: randomUUID(),
      expectedGeneration: 1,
      enabled: false,
    });
    assert.deepEqual(
      (await turn([{ tool: 'workflows.providers' }])).outputs[0].providers.map(source => source.id),
      [forms],
      'disabled sources are not authoring choices',
    );
    await assert.rejects(drafts.decide(w.id, user, editing.chatId, edit.draftId, approval), AccessDenied);
    await service.providers.update(w.id, w.userId, sheets, {
      commandId: randomUUID(),
      expectedGeneration: 2,
      enabled: true,
    });
    await assert.rejects(
      drafts.decide(w.id, user, editing.chatId, edit.draftId, approval),
      AccessDenied,
      'old source generations require a fresh reviewed draft',
    );

    const sharedId = randomUUID(),
      sharedRevision = randomUUID();
    const sharedDefinition = {
      version: 1,
      name: 'Shared manual review',
      triggers: [],
      steps: [{ id: 'copy', kind: 'transform', fields: {} }],
    };
    await service.save(w.id, w.userId, sharedId, {
      revision: sharedRevision,
      expectedRevision: null,
      definition: sharedDefinition,
    });
    await service.activate(w.id, w.userId, sharedId, {
      commandId: randomUUID(),
      expectedGeneration: 1,
      revision: sharedRevision,
      enabled: true,
    });
    await service.share(w.id, w.userId, sharedId, {
      principal: { kind: 'person', id: member },
      permissions: ['manage'],
    });
    const disabling = await turn([{ tool: 'workflows.draft', workflowId: sharedId, activate: false }]);
    const disable = disabling.outputs[0];
    assert.equal(disable.status, 'review-required');
    await drafts.decide(w.id, user, disabling.chatId, disable.draftId, {
      commandId: randomUUID(),
      digest: disable.digest,
      decision: 'save',
    });
    assert.deepEqual(
      (await turn([{ tool: 'workflows.read', workflowId: sharedId }], { actor: w.userId })).outputs[0].definition,
      sharedDefinition,
      "disabling in another manager's private chat does not change definition provenance",
    );
  },
);

test(
  'chat approval saves and activates an eligible agent step without needing a runner in the draft service',
  { timeout: 60000 },
  async t => {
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
    const { agentId } = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
    const definition = {
      version: 1,
      name: 'Ask the support agent',
      triggers: [],
      steps: [
        {
          id: 'review',
          kind: 'agent',
          agentId,
          prompt: { kind: 'input', path: ['message'] },
          limits: { toolCalls: 12, activeMilliseconds: 6000, credits: 4 },
        },
      ],
    };
    const chats = createConversations(runtime),
      drafts = createAuthoringDrafts(runtime),
      workflows = createWorkflows(runtime);
    const chatId = randomUUID();
    await chats.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await chats.send(w.id, w.userId, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Prepare a workflow that asks my support agent to review the input message.' }],
    });
    let proposed;
    const executor = createConversationExecutor(runtime, async ({ executeTool }) => {
      proposed = await executeTool('workflows.draft', false, context =>
        createChatTools(context.runtime).invoke(context, {
          tool: 'workflows.draft',
          definition: JSON.stringify(definition),
          activate: true,
        }),
      );
      return { text: 'Review the workflow card.', sources: [] };
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    assert.equal(proposed.status, 'review-required');
    assert.deepEqual(await workflows.list(w.id, w.userId), []);
    const approval = { commandId: randomUUID(), digest: proposed.digest, decision: 'save' };
    const outcome = await drafts.decide(w.id, w.userId, chatId, proposed.draftId, approval);
    assert.equal(outcome.activation, 'activated');
    assert.deepEqual(await drafts.decide(w.id, w.userId, chatId, proposed.draftId, approval), outcome);
    const [saved] = await workflows.list(w.id, w.userId);
    assert.equal(saved.enabled, true);
    assert.deepEqual(saved.definition, definition);
    await assert.rejects(
      workflows.save(w.id, w.userId, randomUUID(), { revision: randomUUID(), expectedRevision: null, definition }),
      /agent-steps-unavailable/,
      'a service without agent execution support still refuses new agent steps',
    );
  },
);

test('chat approval saves a coding step when an execution backend is configured', { timeout: 60000 }, async t => {
  const previous = process.env.TULIPFARM_EXECUTION_BACKEND;
  process.env.TULIPFARM_EXECUTION_BACKEND = 'extension';
  const db = await fixture();
  let runtime;
  t.after(async () => {
    if (previous === undefined) delete process.env.TULIPFARM_EXECUTION_BACKEND;
    else process.env.TULIPFARM_EXECUTION_BACKEND = previous;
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
  const definition = {
    version: 1,
    name: 'Fix the readme',
    triggers: [],
    steps: [
      {
        id: 'fix',
        kind: 'coding',
        agent: 'claude-code',
        repository: { kind: 'literal', value: 'octo/app' },
        prompt: { kind: 'literal', value: 'Add a blank line at the end of README.md.' },
        pullRequest: true,
      },
    ],
  };
  const chats = createConversations(runtime),
    drafts = createAuthoringDrafts(runtime),
    workflows = createWorkflows(runtime, { codingSteps: true });
  const chatId = randomUUID();
  await chats.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  const sent = await chats.send(w.id, w.userId, chatId, {
    messageId: randomUUID(),
    commandId: randomUUID(),
    parts: [{ kind: 'text', text: 'Prepare a workflow that has Claude Code fix the readme and open a pull request.' }],
  });
  let proposed;
  const executor = createConversationExecutor(runtime, async ({ executeTool }) => {
    proposed = await executeTool('workflows.draft', false, context =>
      createChatTools(context.runtime).invoke(context, {
        tool: 'workflows.draft',
        definition: JSON.stringify(definition),
        activate: false,
      }),
    );
    return { text: 'Review the workflow card.', sources: [] };
  });
  assert.equal(
    await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
    'completed',
  );
  assert.equal(proposed.status, 'review-required');
  const approval = { commandId: randomUUID(), digest: proposed.digest, decision: 'save' };
  await drafts.decide(w.id, w.userId, chatId, proposed.draftId, approval);
  const [saved] = await workflows.list(w.id, w.userId);
  assert.deepEqual(saved.definition, definition);
});

function newYorkTime(iso) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(iso))
      .map(part => [part.type, part.value]),
  );
  return { weekday: parts.weekday, time: `${parts.hour}:${parts.minute}` };
}
function assertNextWeekdayNine(iso, before) {
  const local = newYorkTime(iso);
  assert.equal(local.time, '09:00', iso);
  assert.ok(['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(local.weekday), iso);
  const at = Date.parse(iso);
  assert.ok(at > before && at - before <= 4 * 86400000, iso);
}

test('chat request for a weekday 9am New York review becomes an approved, active cron workflow', async t => {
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
  const member = randomUUID(),
    user = randomUUID(),
    outsiderMember = randomUUID(),
    outsider = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member'),($3,$4,'member')`,
    [member, user, outsiderMember, outsider],
  );
  const woken = [];
  const committed = async work =>
    (
      await db.platform.query(
        `SELECT r.status,r.error,w.enabled,w.revision FROM ${table('tf_workflow_runs')} r JOIN ${table('tf_workflows')} w ON w.id=r.workflow_id WHERE r.id=$1`,
        [work.runId],
      )
    ).rows[0];
  const wake = async work => {
    woken.push({ work, seen: await committed(work) });
  };
  const chats = createConversations(runtime),
    drafts = createAuthoringDrafts(runtime, undefined, wake),
    workflows = createWorkflows(runtime),
    chatId = randomUUID();
  await chats.create(w.id, user, { chatId, commandId: randomUUID() });
  async function chatTool(call) {
    const sent = await chats.send(w.id, user, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Every weekday at 9am in New York, ask me to review open tickets.' }],
    });
    let output;
    const executor = createConversationExecutor(runtime, async ({ executeTool }) => {
      output = (
        await executeTool(
          call.tool,
          false,
          context => createChatTools(context.runtime).invokeWithSources(context, call),
          [],
          call,
        )
      ).result;
      return { text: 'Review the workflow card.', sources: [] };
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    return output;
  }

  const invalid = await chatTool({
    tool: 'workflows.draft',
    definition: JSON.stringify({ ...weekdayReview, steps: [] }),
    activate: true,
  });
  assert.equal(invalid.error, 'invalid-arguments');
  assert.deepEqual(
    invalid.issues.map(issue => issue.path),
    [['steps']],
  );

  const before = Date.now();
  const proposed = await chatTool({
    tool: 'workflows.draft',
    definition: JSON.stringify(weekdayReview),
    activate: true,
  });
  assert.equal(proposed.status, 'review-required');
  assert.equal(proposed.change, 'create');
  assert.equal(proposed.activateOnSave, true);
  assertNextWeekdayNine(proposed.nextRunAt, before);
  assert.deepEqual(await workflows.list(w.id, user), [], 'nothing is saved before approval');

  const pending = await drafts.read(w.id, user, chatId, proposed.draftId);
  assert.equal(pending.status, 'pending');
  assert.deepEqual(pending.proposal, {
    kind: 'workflow',
    targetId: proposed.workflowId,
    input: { expectedRevision: null, definition: weekdayReview, activate: true },
  });
  assertNextWeekdayNine(pending.workflowNextRunAt, before);
  await assert.rejects(drafts.read(w.id, outsider, chatId, proposed.draftId), AccessDenied);
  await assert.rejects(
    drafts.decide(w.id, outsider, chatId, proposed.draftId, {
      commandId: randomUUID(),
      digest: proposed.digest,
      decision: 'save',
    }),
    AccessDenied,
  );

  const approval = { commandId: randomUUID(), digest: proposed.digest, decision: 'save' };
  const outcome = await drafts.decide(w.id, user, chatId, proposed.draftId, approval);
  assert.equal(outcome.kind, 'workflow');
  assert.equal(outcome.activation, 'activated');
  assert.equal(outcome.enabled, true);
  assert.equal(outcome.workflowId, proposed.workflowId);
  assertNextWeekdayNine(outcome.nextRunAt, before);
  assert.deepEqual(
    await drafts.decide(w.id, user, chatId, proposed.draftId, approval),
    outcome,
    'retrying the same approval changes nothing',
  );
  assert.equal((await drafts.read(w.id, user, chatId, proposed.draftId)).status, 'saved');

  const [saved] = await workflows.list(w.id, user);
  assert.equal(saved.id, proposed.workflowId);
  assert.equal(saved.enabled, true);
  assert.equal(saved.activeRevision, saved.revision);
  assert.deepEqual(saved.definition, weekdayReview);
  assert.equal(saved.sponsorMembershipId, member);
  assert.equal(saved.nextRunAt, outcome.nextRunAt);
  assert.deepEqual(await workflows.list(w.id, outsider), [], 'a member without a grant cannot see it');

  const listed = await chatTool({ tool: 'workflows.list' });
  assert.deepEqual(
    listed.workflows.map(item => ({ id: item.id, name: item.name, enabled: item.enabled, canManage: item.canManage })),
    [{ id: saved.id, name: 'Review open tickets', enabled: true, canManage: true }],
  );
  const complete = await chatTool({ tool: 'workflows.read', workflowId: saved.id });
  assert.deepEqual(complete.definition, weekdayReview);
  assert.equal(complete.revision, saved.revision);
  const receipt = (await chats.history(w.id, user, chatId, {})).messages
    .flatMap(message => message.tools)
    .find(tool => tool.tool === 'workflows.read');
  assert.deepEqual(receipt.workflows, [
    { workflowId: saved.id, revision: saved.revision, name: saved.definition.name },
  ]);

  assert.deepEqual(woken, [], 'creating a workflow wakes no runs');
  const { runId } = await workflows.start(w.id, user, saved.id, { requestId: randomUUID(), input: {} });
  const waiting = await workflows.advance({ workspaceId: w.id, runId });
  assert.equal(waiting.kind, 'wait');
  assert.ok(waiting.seconds > 86300 && waiting.seconds <= 86400, `waits ${waiting.seconds} seconds`);

  const edited = await chatTool({
    tool: 'workflows.draft',
    workflowId: saved.id,
    revision: saved.revision,
    definition: JSON.stringify({ ...weekdayReview, name: 'Review urgent tickets' }),
    activate: true,
  });
  const reactivated = await drafts.decide(w.id, user, chatId, edited.draftId, {
    commandId: randomUUID(),
    digest: edited.digest,
    decision: 'save',
  });
  assert.equal(reactivated.activation, 'activated');
  assert.notEqual(reactivated.revision, saved.revision);
  assert.deepEqual(woken, [], 'renaming an accepted workflow leaves its waiting run on its own timer');
  assert.deepEqual(await workflows.advance({ workspaceId: w.id, runId }), { kind: 'wait', seconds: 86400 });

  const disable = await chatTool({ tool: 'workflows.draft', workflowId: saved.id, activate: false });
  assert.equal(disable.status, 'review-required');
  assert.equal((await workflows.list(w.id, user))[0].enabled, true, 'disabling also waits for approval');
  assert.deepEqual(woken, [], 'proposing a change wakes nothing');
  const disapproval = { commandId: randomUUID(), digest: disable.digest, decision: 'save' };
  const disabled = await drafts.decide(w.id, user, chatId, disable.draftId, disapproval);
  assert.deepEqual(
    { activation: disabled.activation, enabled: disabled.enabled, nextRunAt: disabled.nextRunAt },
    { activation: 'disabled', enabled: false, nextRunAt: null },
  );
  assert.deepEqual(
    woken.splice(0),
    [
      {
        work: { workspaceId: w.id, runId },
        seen: { status: 'blocked', error: 'workflow-disabled', enabled: false, revision: reactivated.revision },
      },
    ],
    'disabling from chat wakes the waiting run after it commits',
  );
  assert.deepEqual(await drafts.decide(w.id, user, chatId, disable.draftId, disapproval), disabled);
  assert.deepEqual(woken, [], 'a replayed approval changes nothing and wakes nothing');

  assert.equal(
    (await chatTool({ tool: 'workflows.draft', workflowId: saved.id, activate: false })).error,
    'already-disabled',
  );
  const stale = await chatTool({
    tool: 'workflows.draft',
    workflowId: saved.id,
    revision: randomUUID(),
    definition: JSON.stringify(weekdayReview),
    activate: false,
  });
  assert.equal(stale.error, 'draft-stale', 'an edit against an old revision is refused');
});

test('a new workflow is on at once in Auto unless the person asked for it off, and waits for a card in Ask', async t => {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  const w = await db.create(await workspaceTableMigrations());
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  const chats = createConversations(runtime);
  const mode = value =>
    db.platform.query(
      `UPDATE "${w.names.schema}".tf_action_review SET mode=$1, rule=$2, interpretation=$2, actions=$3 WHERE id=1`,
      [value, value === 'ask' ? 'Ask first' : null, value === 'ask' ? ['create-workflow'] : []],
    );
  const draft = async (texts, call) => {
    const chatId = randomUUID();
    await chats.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    let output;
    for (const [index, text] of texts.entries()) {
      const sent = await chats.send(w.id, w.userId, chatId, {
        messageId: randomUUID(),
        commandId: randomUUID(),
        parts: [{ kind: 'text', text }],
      });
      const executor = createConversationExecutor(runtime, async ({ executeTool }) => {
        if (index === texts.length - 1)
          output = (
            await executeTool(
              'workflows.draft',
              false,
              context =>
                createChatTools(context.runtime, {
                  privateBud: {
                    eligible: async () => true,
                    link: async (_, kind, id) => `https://app.test/${kind}/${id}`,
                  },
                }).invokeWithSources(context, { tool: 'workflows.draft', ...call }),
              [],
              { tool: 'workflows.draft', ...call },
            )
          ).result;
        return { text: 'Done.', sources: [] };
      });
      assert.equal(
        await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
        'completed',
      );
    }
    return output;
  };
  const definition = JSON.stringify(weekdayReview);
  const ask = 'Create a workflow that asks me to review open tickets every weekday at 9am.';
  await mode('auto');
  const on = await draft([ask], { definition });
  assert.deepEqual([on.status, on.enabled], ['saved', true]);
  assert.equal((await draft([ask], { definition, activate: true })).enabled, true);
  const kept = await draft([`${ask} It can sit idle until Monday.`], { definition, activate: false });
  assert.deepEqual([kept.status, kept.enabled], ['saved', false], 'an explicit activate: false is never overridden');
  assert.equal(
    (await draft([`${ask} Keep it turned off.`], { definition, activate: true })).enabled,
    false,
    'the person asking for it to stay off beats activate: true',
  );
  assert.equal((await draft([`${ask} Keep it turned off.`], { definition })).enabled, false);
  assert.equal(
    (await draft([`${ask} Keep it turned off.`, 'Weekdays only. Switch it on now.'], { definition, activate: true }))
      .enabled,
    true,
    'a later request to switch it on wins',
  );
  assert.equal((await draft(['Turn it on.'], { workflowId: on.workflowId })).error, 'invalid-arguments');
  assert.equal((await draft([`${ask} Leave the workflow off.`], { definition, activate: false })).enabled, false);
  assert.equal(
    (await draft([ask, 'Do not turn the workflow on yet.', 'Weekdays only.'], { definition, activate: false })).enabled,
    false,
  );
  const saved = (await createWorkflows(runtime).list(w.id, w.userId)).find(item => item.id === on.workflowId);
  const running = await draft(['Change its name.'], {
    workflowId: saved.id,
    revision: saved.revision,
    definition: JSON.stringify({ ...weekdayReview, name: 'New name' }),
  });
  const current = (await createWorkflows(runtime).list(w.id, w.userId)).find(item => item.id === saved.id);
  assert.equal(running.enabled, true);
  assert.equal(current.activeRevision, current.revision, 'an edit to a running workflow takes effect at once');
  const off = await draft(['Switch that one off.'], { workflowId: saved.id, activate: false });
  assert.equal(off.enabled, false);
  const edited = await draft(['Change its name.'], {
    workflowId: saved.id,
    revision: current.revision,
    definition: JSON.stringify({ ...weekdayReview, name: 'Renamed' }),
  });
  assert.equal(edited.enabled, false, 'editing a workflow that is off does not turn it on');
  await mode('ask');
  const card = async (texts, call = {}) => {
    const review = await draft(texts, { definition, ...call });
    assert.equal(review.status, 'review-required');
    const { rows } = await db.platform.query(
      `SELECT proposal->'input'->'activate' AS activate FROM "${w.names.schema}".tf_chat_authoring_drafts WHERE id=$1`,
      [review.draftId],
    );
    return rows[0].activate;
  };
  assert.equal(await card([ask], { activate: true }), true);
  assert.equal(await card([ask]), true);
  assert.equal(await card([ask], { activate: false }), false);
  assert.equal(await card([`${ask} Keep it turned off.`]), false, 'the card keeps a new workflow off when asked to');
  assert.equal(await card([`${ask} Keep it turned off.`], { activate: true }), false);
  assert.equal(await card([`${ask} Keep it turned off.`, 'Weekdays only. Switch it on now.']), true);
  await mode('auto');
  const live = await draft([ask], { definition });
  const enabled = (await createWorkflows(runtime).list(w.id, w.userId)).find(item => item.id === live.workflowId);
  await mode('ask');
  assert.equal(
    await card(['Keep it turned off.', 'Change its name.'], { workflowId: enabled.id, revision: enabled.revision }),
    true,
    'editing a workflow that is already running does not stop it',
  );
});

test('a later create draft replaces an unsaved one in the same chat, and creates a new workflow once that is saved', async t => {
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
  const user = randomUUID();
  await db.platform.query(`INSERT INTO "${w.names.schema}".tf_memberships (id,user_id,role) VALUES ($1,$2,'member')`, [
    randomUUID(),
    user,
  ]);
  const chats = createConversations(runtime),
    drafts = createAuthoringDrafts(runtime),
    workflows = createWorkflows(runtime),
    chatId = randomUUID();
  await chats.create(w.id, user, { chatId, commandId: randomUUID() });
  async function draft(definition, target = {}) {
    const sent = await chats.send(w.id, user, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Draft the weekday review workflow.' }],
    });
    const call = { tool: 'workflows.draft', ...target, definition: JSON.stringify(definition), activate: false };
    let output;
    const executor = createConversationExecutor(runtime, async ({ executeTool }) => {
      output = (
        await executeTool(
          call.tool,
          false,
          context => createChatTools(context.runtime).invokeWithSources(context, call),
          [],
          call,
        )
      ).result;
      return { text: 'Review the workflow card.', sources: [] };
    });
    await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 });
    return output;
  }

  const first = await draft(weekdayReview);
  const second = await draft({ ...weekdayReview, name: 'Review urgent tickets' });
  assert.equal(second.change, 'create');
  assert.equal(second.workflowId, first.workflowId, 'the replacement keeps the same workflow');
  const replaced = await drafts.read(w.id, user, chatId, first.draftId);
  assert.equal(replaced.status, 'stale');
  assert.equal(replaced.replaced, true, 'the earlier card says a newer draft replaced it');
  const latest = await drafts.read(w.id, user, chatId, second.draftId);
  assert.equal(latest.status, 'pending');
  assert.equal(latest.replaced, false);

  await drafts.decide(w.id, user, chatId, second.draftId, {
    commandId: randomUUID(),
    digest: second.digest,
    decision: 'save',
  });
  const [saved] = await workflows.list(w.id, user);
  const third = await draft({ ...weekdayReview, name: 'Review billing tickets' });
  assert.equal(third.change, 'create', 'after a save, a request for a new workflow creates another one');
  assert.notEqual(third.workflowId, saved.id);
  assert.equal((await drafts.read(w.id, user, chatId, third.draftId)).proposal.input.expectedRevision, null);
  assert.equal(
    (await drafts.read(w.id, user, chatId, second.draftId)).replaced,
    false,
    'a saved draft is never shown as replaced',
  );
  await drafts.decide(w.id, user, chatId, third.draftId, {
    commandId: randomUUID(),
    digest: third.digest,
    decision: 'save',
  });
  const edit = await draft(
    {
      ...weekdayReview,
      name: 'Review urgent tickets',
      triggers: [{ ...weekdayReview.triggers[0], expression: '0 8 * * 1-5' }],
    },
    { workflowId: saved.id, revision: saved.revision },
  );
  assert.equal(edit.change, 'update', 'naming the saved workflow edits it');
  assert.equal(edit.workflowId, saved.id);
  assert.equal((await workflows.list(w.id, user)).length, 2);
});

test('chat drafts a record-date reminder that names its table and field on the card, and refuses sources the human cannot use', async t => {
  const db = await fixture();
  const cleanup = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    await db.close();
  });
  await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
  const w = await db.create(await workspaceTableMigrations());
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  cleanup.push(() => runtime.close());
  const migration = await connect(db.login(w, 'migration'));
  cleanup.push(() => migration.end());
  const table = name => `"${w.names.schema}".${name}`;
  const team = randomUUID(),
    outsider = { userId: randomUUID(), membershipId: randomUUID() };
  await db.platform.query(`INSERT INTO ${table('tf_teams')}(id,name) VALUES($1,'Support')`, [team]);
  await db.platform.query(`INSERT INTO ${table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
    outsider.membershipId,
    outsider.userId,
  ]);
  const field = (label, kind, extra = {}) => ({ id: randomUUID(), label, required: false, kind, ...extra });
  const due = field('Due date', 'date'),
    meeting = field('Meeting', 'timestamp', { timezone: 'UTC' });
  const open = { id: randomUUID(), label: 'Open', retired: false },
    stage = field('Stage', 'single-select', { options: [open, { id: randomUUID(), label: 'Closed', retired: false }] });
  const tickets = {
    formatVersion: 2,
    id: randomUUID(),
    owningTeamId: team,
    label: 'Tickets',
    fields: [field('Title', 'text', { maxLength: 200 }), due, meeting, stage],
    uniqueKeys: [],
  };
  await inTransaction(migration, async client => {
    await client.query(`SET LOCAL ROLE "${w.names.customOwner}"`);
    const tx = { client, schema: w.names.schema };
    const generation = await createGeneration(tx, { definition: tickets, revision: '1'.repeat(40) });
    await activateGeneration(tx, { generationId: generation.id, expectedActiveGenerationId: null });
  });

  const chats = createConversations(runtime),
    drafts = createAuthoringDrafts(runtime),
    workflows = createWorkflows(runtime);
  async function chatTool(user, call) {
    const chatId = randomUUID();
    await chats.create(w.id, user, { chatId, commandId: randomUUID() });
    const sent = await chats.send(w.id, user, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'The day before each ticket is due, at 9am New York time, note the ticket.' }],
    });
    let output;
    const executor = createConversationExecutor(runtime, async ({ executeTool }) => {
      output = await executeTool(call.tool, false, context => createChatTools(context.runtime).invoke(context, call));
      return { text: 'Review the workflow card.', sources: [] };
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    return { chatId, output };
  }
  const trigger = {
    id: 'record',
    kind: 'record',
    tableId: tickets.id,
    field: {
      kind: 'date',
      fieldId: due.id,
      offset: { direction: 'before', amount: 1, unit: 'days' },
      time: '09:00',
      timezone: 'America/New_York',
    },
    filter: { fieldId: stage.id, match: 'is', value: { kind: 'single-select', optionId: open.id } },
  };
  const reminder = {
    version: 1,
    name: 'Ticket due reminder',
    triggers: [trigger],
    steps: [{ id: 'note', kind: 'transform', fields: { record: { kind: 'input', path: ['recordId'] } } }],
  };
  const draft = async (user, definition) =>
    (await chatTool(user, { tool: 'workflows.draft', definition: JSON.stringify(definition), activate: true })).output;

  assert.equal(
    (
      await draft(w.userId, {
        ...reminder,
        triggers: [{ ...trigger, field: { ...trigger.field, fieldId: meeting.id } }],
      })
    ).error,
    'record-field-unavailable',
    'a date trigger on a timestamp field is refused',
  );
  assert.equal(
    (
      await draft(w.userId, {
        ...reminder,
        triggers: [{ ...trigger, field: { ...trigger.field, timezone: 'Mars/Olympus_Mons' } }],
      })
    ).error,
    'invalid-schedule',
  );
  assert.equal(
    (
      await draft(w.userId, {
        ...reminder,
        triggers: [
          {
            ...trigger,
            filter: { ...trigger.filter, value: { kind: 'single-select', optionId: randomUUID() } },
          },
        ],
      })
    ).error,
    'record-field-unavailable',
    'a filter on an option the field lacks is refused',
  );
  assert.equal(
    (await draft(outsider.userId, reminder)).error,
    'record-source-denied',
    'a member who cannot read the table cannot draft on it',
  );

  const { chatId, output: proposed } = await chatTool(w.userId, {
    tool: 'workflows.draft',
    definition: JSON.stringify(reminder),
    activate: true,
  });
  assert.equal(proposed.status, 'review-required');
  assert.equal(proposed.nextRunAt, null);
  assert.deepEqual(await workflows.list(w.id, w.userId), [], 'nothing is saved before approval');
  const pending = await drafts.read(w.id, w.userId, chatId, proposed.draftId);
  assert.equal(pending.status, 'pending');
  assert.deepEqual(pending.workflowRecordSource, {
    table: 'Tickets',
    field: 'Due date',
    filter: { field: 'Stage', match: 'is', value: 'Open' },
  });

  const outcome = await drafts.decide(w.id, w.userId, chatId, proposed.draftId, {
    commandId: randomUUID(),
    digest: proposed.digest,
    decision: 'save',
  });
  assert.deepEqual(
    { activation: outcome.activation, enabled: outcome.enabled },
    { activation: 'activated', enabled: true },
  );
  const [saved] = await workflows.list(w.id, w.userId);
  assert.deepEqual(saved.definition.triggers, [trigger]);
  assert.equal(saved.sponsorMembershipId, w.membershipId);
  assert.deepEqual(saved.upcomingRecords, [], 'record dates appear after the first sweep');

  await workflows.share(w.id, w.userId, saved.id, {
    principal: { kind: 'person', id: outsider.membershipId },
    permissions: ['read', 'invoke', 'manage'],
  });
  const disable = await chatTool(w.userId, { tool: 'workflows.draft', workflowId: saved.id, activate: false });
  await drafts.decide(w.id, w.userId, disable.chatId, disable.output.draftId, {
    commandId: randomUUID(),
    digest: disable.output.digest,
    decision: 'save',
  });
  assert.equal(
    (await chatTool(outsider.userId, { tool: 'workflows.draft', workflowId: saved.id, activate: true })).output.error,
    'record-source-denied',
    'a manager who cannot read the table cannot draft activating it',
  );

  const review = {
    version: 1,
    name: 'Weekly review',
    triggers: [{ id: 'cron', kind: 'cron', expression: '0 9 * * 1', timezone: 'America/New_York' }],
    steps: reminder.steps,
  };
  const shared = randomUUID(),
    first = randomUUID();
  await workflows.save(w.id, w.userId, shared, { revision: first, expectedRevision: null, definition: review });
  await workflows.share(w.id, w.userId, shared, {
    principal: { kind: 'person', id: outsider.membershipId },
    permissions: ['read'],
  });
  await workflows.sponsorship(w.id, w.userId, shared, {
    sponsorMembershipId: w.membershipId,
    historyAudience: [w.membershipId, outsider.membershipId],
  });
  const edit = await chatTool(w.userId, {
    tool: 'workflows.draft',
    workflowId: shared,
    revision: first,
    definition: JSON.stringify({ ...reminder, name: 'Weekly review' }),
    activate: true,
  });
  const kept = await drafts.decide(w.id, w.userId, edit.chatId, edit.output.draftId, {
    commandId: randomUUID(),
    digest: edit.output.digest,
    decision: 'save',
  });
  assert.deepEqual(
    { activation: kept.activation, enabled: kept.enabled },
    { activation: 'audience-required', enabled: false },
    'a history reader without table access stops activation but keeps the saved revision',
  );
  assert.deepEqual((await workflows.list(w.id, w.userId)).find(item => item.id === shared).definition.triggers, [
    trigger,
  ]);

  const title = tickets.fields[0];
  const logTicket = {
    version: 1,
    name: 'Log ticket',
    triggers: [],
    steps: [
      {
        id: 'add',
        kind: 'create-row',
        tableId: tickets.id,
        fields: { [title.id]: { kind: 'input', path: ['title'] } },
      },
    ],
  };
  assert.equal(
    (
      await draft(w.userId, {
        ...logTicket,
        steps: [{ ...logTicket.steps[0], fields: { [randomUUID()]: { kind: 'input', path: ['title'] } } }],
      })
    ).error,
    'table-step-field-unavailable',
    'a table step naming a field the table lacks is refused before review',
  );
  assert.equal(
    (await draft(outsider.userId, logTicket)).error,
    'table-step-access-denied',
    'a member who cannot read the table cannot draft a step on it',
  );
  assert.equal((await draft(w.userId, logTicket)).status, 'review-required');
  const tableDraft = await chatTool(w.userId, {
    tool: 'workflows.draft',
    definition: JSON.stringify(logTicket),
    activate: false,
  });
  const tablePending = await drafts.read(w.id, w.userId, tableDraft.chatId, tableDraft.output.draftId);
  assert.deepEqual(
    tablePending.workflowTableStepSources,
    [{ id: 'add', table: 'Tickets', fields: { [title.id]: title.label } }],
    'the chat card receives table and field names for table steps',
  );

  const rowTrigger = {
    id: 'row',
    kind: 'row',
    tableId: tickets.id,
    event: 'updated',
    fieldIds: [stage.id],
    filter: { fieldId: due.id, match: 'is-not-empty' },
  };
  const stageChange = {
    version: 1,
    name: 'Stage change note',
    triggers: [rowTrigger],
    steps: [
      { id: 'note', kind: 'transform', fields: { stage: { kind: 'input', path: ['values', stage.id, 'value'] } } },
    ],
  };
  assert.equal(
    (await draft(w.userId, { ...stageChange, triggers: [{ ...rowTrigger, fieldIds: [randomUUID()] }] })).error,
    'record-field-unavailable',
    'a row trigger watching a field the table lacks is refused before review',
  );
  assert.equal(
    (await draft(outsider.userId, stageChange)).error,
    'record-source-denied',
    'a member who cannot read the table cannot draft a row trigger on it',
  );
  const row = await chatTool(w.userId, {
    tool: 'workflows.draft',
    definition: JSON.stringify(stageChange),
    activate: false,
  });
  assert.equal(row.output.status, 'review-required');
  assert.equal(row.output.nextRunAt, null);
  const rowPending = await drafts.read(w.id, w.userId, row.chatId, row.output.draftId);
  assert.deepEqual(
    { record: rowPending.workflowRecordSource, row: rowPending.workflowRowSource },
    {
      record: null,
      row: { table: 'Tickets', fields: ['Stage'], filter: { field: 'Due date', match: 'is-not-empty', value: null } },
    },
  );
});

test('chat archives and restores several workflows only after the human approves one card, and refuses a stale card', async t => {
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
  const chats = createConversations(runtime),
    drafts = createAuthoringDrafts(runtime),
    workflows = createWorkflows(runtime),
    chatId = randomUUID();
  const saved = [];
  for (const name of ['Review open tickets', 'Send weekly digest', 'Check renewals']) {
    const id = randomUUID();
    await workflows.save(w.id, w.userId, id, {
      revision: randomUUID(),
      expectedRevision: null,
      definition: { ...weekdayReview, name },
    });
    saved.push((await workflows.list(w.id, w.userId)).find(workflow => workflow.id === id));
  }
  await chats.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  async function archive(items, tool = 'workflows.archive') {
    const sent = await chats.send(w.id, w.userId, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Change these workflows.' }],
    });
    const call = { tool, ...(items ? { workflows: items } : { archived: true }) };
    let output;
    const executor = createConversationExecutor(runtime, async ({ executeTool }) => {
      output = (
        await executeTool(
          call.tool,
          false,
          context => createChatTools(context.runtime).invokeWithSources(context, call),
          [],
          call,
        )
      ).result;
      return { text: 'Review the archive card.', sources: [] };
    });
    await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 });
    return output;
  }
  const item = workflow => ({ workflowId: workflow.id, revision: workflow.revision });

  assert.equal((await archive([item(saved[0]), item(saved[0])])).error, 'invalid-arguments');
  assert.equal((await archive([{ ...item(saved[0]), revision: randomUUID() }])).error, 'draft-stale');

  const batch = await archive([item(saved[0]), item(saved[1])]);
  const card = await drafts.read(w.id, w.userId, chatId, batch.draftId);
  assert.equal(card.status, 'pending');
  assert.deepEqual(
    card.proposal.input.workflows.map(workflow => workflow.name),
    ['Review open tickets', 'Send weekly digest'],
    'the card names every workflow it will archive',
  );
  assert.equal((await workflows.list(w.id, w.userId)).length, 3, 'proposing archives nothing');

  const decision = { commandId: randomUUID(), digest: batch.digest, decision: 'save' };
  await drafts.decide(w.id, w.userId, chatId, batch.draftId, decision);
  await drafts.decide(w.id, w.userId, chatId, batch.draftId, decision);
  assert.equal((await drafts.read(w.id, w.userId, chatId, batch.draftId)).status, 'saved');
  assert.deepEqual(
    (await workflows.list(w.id, w.userId)).map(workflow => workflow.id),
    [saved[2].id],
  );
  assert.deepEqual(
    (await workflows.list(w.id, w.userId, { archived: true })).map(workflow => workflow.id).sort(),
    [saved[0].id, saved[1].id].sort(),
  );

  const late = await archive([item(saved[2])]);
  await workflows.save(w.id, w.userId, saved[2].id, {
    revision: randomUUID(),
    expectedRevision: saved[2].revision,
    definition: { ...weekdayReview, name: 'Check renewals daily' },
  });
  assert.equal((await drafts.read(w.id, w.userId, chatId, late.draftId)).status, 'stale');
  await assert.rejects(
    drafts.decide(w.id, w.userId, chatId, late.draftId, {
      commandId: randomUUID(),
      digest: late.digest,
      decision: 'save',
    }),
  );
  assert.equal((await workflows.list(w.id, w.userId)).length, 1, 'an edited workflow is not archived from an old card');

  const restore = items => archive(items, 'workflows.restore');
  assert.equal((await restore([item(saved[2])])).error, 'workflow-not-archived');
  assert.equal((await archive([item(saved[0])])).error, 'workflow-archived');
  const listed = (await archive(null, 'workflows.list')).workflows;
  assert.deepEqual(listed.map(workflow => workflow.id).sort(), [saved[0].id, saved[1].id].sort());
  const back = await restore(listed.map(workflow => ({ workflowId: workflow.id, revision: workflow.revision })));
  assert.equal((await workflows.list(w.id, w.userId)).length, 1, 'proposing a restore changes nothing');
  const restoreDecision = { commandId: randomUUID(), digest: back.digest, decision: 'save' };
  await drafts.decide(w.id, w.userId, chatId, back.draftId, restoreDecision);
  await drafts.decide(w.id, w.userId, chatId, back.draftId, restoreDecision);
  assert.equal((await drafts.read(w.id, w.userId, chatId, back.draftId)).status, 'saved');
  assert.deepEqual(await workflows.list(w.id, w.userId, { archived: true }), []);
  assert.deepEqual(
    (await workflows.list(w.id, w.userId))
      .filter(workflow => workflow.id !== saved[2].id)
      .map(workflow => workflow.enabled),
    [false, false],
    'restored workflows stay disabled',
  );
});

test('a workflow saved from a chat that read personal memory opens for its author, not for another member', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const { workspace: w, store, runtime } = f;
  await createPersonalMemoryService(runtime).save(w.id, w.userId, {
    content: 'I start work at 9.',
    expectedRevision: 0,
  });
  const chatId = randomUUID();
  await store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  async function turn(call) {
    const sent = await store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Draft a weekday review workflow.' }],
    });
    let output;
    const executor = createConversationExecutor(runtime, async input => {
      await input.readPersonalMemory();
      output = (
        await input.executeTool(
          call.tool,
          false,
          context => createChatTools(context.runtime).invokeWithSources(context, call),
          [],
          call,
        )
      ).result;
      return { text: 'Review the workflow card.', sources: [] };
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    return output;
  }
  const draft = await turn({ tool: 'workflows.draft', definition: JSON.stringify(weekdayReview), activate: false });
  assert.equal(draft.status, 'review-required');
  const saved = await createAuthoringDrafts(runtime).decide(w.id, w.userId, chatId, draft.draftId, {
    commandId: randomUUID(),
    digest: draft.digest,
    decision: 'save',
  });
  const service = createWorkflows(runtime);
  const view = await service.definition(w.id, w.userId, saved.workflowId);
  assert.equal(view.definition.name, weekdayReview.name, 'the author opens the workflow saved from chat');
  const read = await turn({ tool: 'workflows.read', workflowId: saved.workflowId });
  assert.equal(read.workflowId, saved.workflowId, 'chat reads it back for the author');
  assert.equal(read.definition.name, weekdayReview.name);

  const other = { userId: randomUUID(), membershipId: randomUUID() };
  await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
    other.membershipId,
    other.userId,
  ]);
  await service.share(w.id, w.userId, saved.workflowId, {
    principal: { kind: 'person', id: other.membershipId },
    permissions: ['read'],
  });
  assert.deepEqual(
    (await service.list(w.id, other.userId)).map(item => item.id),
    [saved.workflowId],
    'the other member holds read access to the workflow',
  );
  await assert.rejects(
    service.definition(w.id, other.userId, saved.workflowId),
    AccessDenied,
    "another member cannot read a workflow derived from someone else's personal memory",
  );
});

test('Auto mode auto-saves new workflows inactive even with activate: true and across clarifying turns', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='auto' WHERE id=1`);
  const { workspace: w, store, runtime } = f;
  const service = createWorkflows(runtime);
  const runTurn = async (chatId, text, ...calls) => {
    const sent = await store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text }],
    });
    let output;
    const executor = createConversationExecutor(runtime, async input => {
      for (const call of calls)
        output = (
          await input.executeTool(
            call.tool,
            false,
            context =>
              createChatTools(context.runtime, {
                privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` },
              }).invokeWithSources(context, call),
            [],
            call,
          )
        ).result;
      return { text: calls.length ? 'Done.' : 'What schedule should it use?', sources: [] };
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    return output;
  };

  const directChat = randomUUID();
  await store.create(w.id, w.userId, { chatId: directChat, commandId: randomUUID() });
  const direct = await runTurn(directChat, 'Create a weekday review workflow.', {
    tool: 'workflows.draft',
    definition: JSON.stringify(weekdayReview),
    activate: true,
  });
  assert.equal(direct.status, 'saved');
  assert.equal(direct.decision, 'workspace-policy');
  assert.equal(direct.enabled, true);
  const [directWorkflow] = (await service.list(w.id, w.userId)).filter(item => item.id === direct.workflowId);
  assert.equal(directWorkflow.enabled, true);

  const multiChat = randomUUID();
  await store.create(w.id, w.userId, { chatId: multiChat, commandId: randomUUID() });
  await runTurn(multiChat, 'Create a weekday review workflow.');
  const clarified = await runTurn(multiChat, 'Weekdays at 9am is good.', {
    tool: 'workflows.draft',
    definition: JSON.stringify(weekdayReview),
    activate: true,
  });
  assert.equal(clarified.status, 'saved');
  assert.equal(clarified.decision, 'workspace-policy');
  assert.equal(clarified.enabled, true);

  const previewChat = randomUUID();
  await store.create(w.id, w.userId, { chatId: previewChat, commandId: randomUUID() });
  await runTurn(previewChat, 'Create a weekday review workflow.');
  const preview = await runTurn(previewChat, 'Show me the draft before saving.', {
    tool: 'workflows.draft',
    definition: JSON.stringify(weekdayReview),
    activate: true,
  });
  assert.equal(preview.status, 'review-required');

  const keptChat = randomUUID();
  await store.create(w.id, w.userId, { chatId: keptChat, commandId: randomUUID() });
  await runTurn(keptChat, 'Create a weekday review workflow, but show me the draft first.');
  const kept = await runTurn(keptChat, 'Weekdays at 9am.', {
    tool: 'workflows.draft',
    definition: JSON.stringify(weekdayReview),
    activate: true,
  });
  assert.equal(kept.status, 'review-required');

  const question = await runTurn(previewChat, 'Can you create a weekday review workflow at 9am?', {
    tool: 'workflows.draft',
    definition: JSON.stringify(weekdayReview),
    activate: true,
  });
  assert.equal(question.status, 'saved');
  assert.equal(question.decision, 'workspace-policy');
  assert.equal(question.enabled, true);

  const updateChat = randomUUID();
  await store.create(w.id, w.userId, { chatId: updateChat, commandId: randomUUID() });
  const updated = await runTurn(updateChat, `Fix workflow ${direct.workflowId} and activate it.`, {
    tool: 'workflows.draft',
    workflowId: direct.workflowId,
    revision: directWorkflow.revision,
    definition: JSON.stringify({ ...weekdayReview, name: 'Weekday review (updated)' }),
    activate: true,
  });
  assert.equal(updated.status, 'saved');
  assert.equal(updated.decision, 'workspace-policy');
  assert.equal(updated.enabled, true);
  const [afterUpdate] = (await service.list(w.id, w.userId)).filter(item => item.id === direct.workflowId);
  assert.equal(afterUpdate.enabled, true);
  assert.equal(afterUpdate.definition.name, 'Weekday review (updated)');

  const toggleChat = randomUUID();
  await store.create(w.id, w.userId, { chatId: toggleChat, commandId: randomUUID() });
  const toggle = activate => ({ tool: 'workflows.draft', workflowId: direct.workflowId, activate });
  const enabledNow = async () =>
    (await service.list(w.id, w.userId)).find(item => item.id === direct.workflowId).enabled;
  const on = await runTurn(toggleChat, 'Turn it off and on again.', toggle(false), toggle(true));
  assert.deepEqual([on.status, on.enabled, await enabledNow()], ['saved', true, true]);

  const followUpChat = randomUUID();
  await store.create(w.id, w.userId, { chatId: followUpChat, commandId: randomUUID() });
  await runTurn(followUpChat, 'Update it to post a Slack notification to #github-notify when a PR is created.');
  await runTurn(followUpChat, '#github-notify');
  await runTurn(followUpChat, 'Post as the TulipFarm app.');
  const multiTurnUpdated = await runTurn(followUpChat, 'Option 1', {
    tool: 'workflows.draft',
    workflowId: direct.workflowId,
    revision: afterUpdate.revision,
    definition: JSON.stringify({ ...weekdayReview, name: 'Weekday review (Slack)' }),
    activate: true,
  });
  assert.equal(multiTurnUpdated.status, 'saved');
  assert.equal(multiTurnUpdated.decision, 'workspace-policy');
  assert.equal(multiTurnUpdated.enabled, true);
});

test('asking for risky actions remembers an earlier request to see the draft first', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const { workspace: w, store, runtime } = f;
  await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='risk' WHERE id=1`);
  await f.db.platform.query(`UPDATE ${f.table('tf_soul_head')} SET revision=$1 WHERE id=1`, ['a'.repeat(40)]);
  const workflow = { tool: 'workflows.draft', definition: JSON.stringify(weekdayReview), activate: true };
  const agent = {
    tool: 'agents.draft',
    agent: 'new',
    input: {
      owningTeamId: null,
      expectedSoulRevision: 'a'.repeat(40),
      definition: { name: 'Weekday reviewer', instructions: 'Summarise open work.', tools: ['rows.list'] },
    },
  };
  const afterMessages = async (texts, call, question) => {
    const chatId = randomUUID();
    await store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    let output;
    for (const [index, text] of texts.entries()) {
      const { turnId } = await store.send(w.id, w.userId, chatId, {
        commandId: randomUUID(),
        messageId: randomUUID(),
        parts: [{ kind: 'text', text }],
      });
      const executor = createConversationExecutor(runtime, async input => {
        if (index < texts.length - 1) return { text: question, sources: [] };
        output = (
          await input.executeTool(
            call.tool,
            false,
            context =>
              createChatTools(context.runtime, {
                privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` },
              }).invokeWithSources(context, call),
            [],
            call,
          )
        ).result;
        return { text: 'Done.', sources: [] };
      });
      assert.equal(
        await executor.process({ workspaceId: w.id, conversationId: chatId, turnId, generation: 0 }),
        'completed',
      );
    }
    return output.status;
  };
  for (const [kind, call, saved, question, answer] of [
    ['workflow', workflow, 'saved', 'What schedule should it use?', 'Weekdays at 9am.'],
    ['agent', agent, 'saving', 'What should it be called?', 'Weekday reviewer.'],
  ]) {
    assert.equal(await afterMessages([`Create a weekday review ${kind}.`, answer], call, question), saved, kind);
    assert.equal(
      await afterMessages([`Create a weekday review ${kind}, but show me the draft first.`, answer], call, question),
      'review-required',
      kind,
    );
    assert.equal(
      await afterMessages(
        [`Create a weekday review ${kind}, but show me the draft first.`, `${answer} Skip the draft, just save it.`],
        call,
        question,
      ),
      saved,
      kind,
    );
  }
});
