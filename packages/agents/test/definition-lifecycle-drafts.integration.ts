import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { commonCompatibility, createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { createConversations } from '../../conversations/src/index.ts';
import { createConversationExecutor } from '../../conversations/src/runtime.ts';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { requireDraftSources, requireTaskDefinitionSources } from '../src/draft-sources.ts';
import { createAuthoringDrafts } from '../src/drafts.ts';
import { createAgentExecutor } from '../src/executor.ts';
import { createSavedAgentService } from '../src/saved-service.ts';
import { createTaskRuntime } from '../src/task-runtime.ts';
import { createAgentTasks } from '../src/tasks.ts';
import { createChatTools } from '../src/tools.ts';
import { createWorkspaceSkills } from '../src/workspace-skills.ts';
import { syntheticContinuity } from './continuity-fixture.ts';
import { savedTaskAgent } from './task-fixture.ts';

async function setup(t) {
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
    chatId = randomUUID();
  await chats.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  async function tool(call, sources = []) {
    const sent = await chats.send(w.id, w.userId, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Tidy these up.' }],
    });
    let output;
    const executor = createConversationExecutor(runtime, async ({ executeTool }) => {
      output = (
        await executeTool(
          call.tool,
          false,
          context => createChatTools(context.runtime).invokeWithSources(context, call),
          sources,
          call,
        )
      ).result;
      return { text: 'Review the card.', sources: [] };
    });
    await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 });
    return output;
  }
  const drafts = createAuthoringDrafts(runtime);
  async function approve(proposed) {
    assert.equal((await drafts.read(w.id, w.userId, chatId, proposed.draftId)).status, 'pending');
    const decision = { commandId: randomUUID(), digest: proposed.digest, decision: 'save' };
    await drafts.decide(w.id, w.userId, chatId, proposed.draftId, decision);
    await drafts.decide(w.id, w.userId, chatId, proposed.draftId, decision);
    return drafts.read(w.id, w.userId, chatId, proposed.draftId);
  }
  return { db, w, runtime, chatId, drafts, tool, approve, table: name => qualified(w.names.schema, name) };
}

test('chat archives and restores agents only after the human approves one card', async t => {
  const { db, w, runtime, chatId, drafts, tool, approve, table } = await setup(t);
  const agents = createSavedAgentService(runtime);
  const first = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
  const second = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
  await db.platform.query(`UPDATE ${table('tf_agents')} SET display_name='Lead triage' WHERE id=$1`, [second.agentId]);
  const ids = () => agents.list(w.id, w.userId).then(page => page.agents.map(item => item.id).sort());
  const before = await ids();

  assert.equal(
    (await tool({ tool: 'agents.archive', agentIds: [first.agentId] })).error,
    'agent-delete-required',
    'a manager without the delete grant cannot archive',
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_agent_person_grants')} (agent_id,membership_id,permission) VALUES ($1,$3,'delete'),($2,$3,'delete')`,
    [first.agentId, second.agentId, w.membershipId],
  );
  assert.equal(
    (await tool({ tool: 'agents.archive', agentIds: [first.agentId, first.agentId] })).error,
    'invalid-arguments',
  );
  assert.equal((await tool({ tool: 'agents.restore', agentIds: [first.agentId] })).error, 'agent-not-archived');

  const revision = (
    await db.platform.query(`SELECT saved_revision FROM ${table('tf_agents')} WHERE id=$1`, [first.agentId])
  ).rows[0].saved_revision;
  const archive = await tool({ tool: 'agents.archive', agentIds: [first.agentId, second.agentId] }, [
    { kind: 'agent-definition', agentId: first.agentId, revision },
  ]);
  const card = await drafts.read(w.id, w.userId, chatId, archive.draftId);
  assert.equal(card.proposal.kind, 'agent-archive');
  assert.deepEqual(
    card.proposal.input.agents.map(agent => agent.name),
    ['Private assistant', 'Lead triage'],
    'the card names every agent it will archive',
  );
  assert.deepEqual(await ids(), before, 'proposing archives nothing');

  assert.equal((await approve(archive)).status, 'saved');
  assert.equal((await drafts.read(w.id, w.userId, chatId, archive.draftId)).outcome.kind, 'agent-archive');
  assert.ok(!(await ids()).includes(first.agentId) && !(await ids()).includes(second.agentId));
  const archived = await tool({ tool: 'agents.list', archived: true });
  assert.deepEqual(archived.agents.map(item => item.id).sort(), [first.agentId, second.agentId].sort());
  const kept = (
    await db.platform.query(
      `SELECT owning_team_id IS NOT NULL AS team, enabled, (SELECT count(*)::int FROM ${table('tf_agent_activations')} x WHERE x.agent_id=a.id AND x.revoked_at IS NULL) AS live FROM ${table('tf_agents')} a WHERE id=$1`,
      [first.agentId],
    )
  ).rows[0];
  assert.deepEqual(kept, { team: true, enabled: false, live: 0 }, 'archive keeps the team and ends activations');
  assert.equal((await tool({ tool: 'agents.archive', agentIds: [first.agentId] })).error, 'agent-archived');

  const restore = await tool({ tool: 'agents.restore', agentIds: [first.agentId] });
  assert.ok(!(await ids()).includes(first.agentId), 'proposing a restore changes nothing');
  assert.equal((await approve(restore)).status, 'saved');
  assert.ok((await ids()).includes(first.agentId));
  assert.equal(
    (await db.platform.query(`SELECT enabled FROM ${table('tf_agents')} WHERE id=$1`, [first.agentId])).rows[0].enabled,
    false,
    'a restored agent stays off',
  );
  assert.deepEqual(
    (await agents.list(w.id, w.userId, { archived: true })).agents.map(item => item.id),
    [second.agentId],
  );
});

test('chat archives and restores workspace skills only after approval, and refuses a stale card', async t => {
  const { w, runtime, chatId, drafts, tool, approve } = await setup(t);
  const skills = createWorkspaceSkills(runtime);
  const admin = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
  async function reviewedSkill(name) {
    const id = randomUUID();
    const saved = await skills.save(w.id, admin, id, {
      requestId: randomUUID(),
      expectedVersion: 0,
      definition: { name, description: `${name} for the team.`, instructions: 'Follow the steps.' },
    });
    await skills.review(w.id, admin, id, {
      requestId: randomUUID(),
      expectedVersion: 1,
      revision: saved.savedRevision,
    });
    return id;
  }
  const qualify = await reviewedSkill('Qualify lead'),
    digest = await reviewedSkill('Weekly digest');
  const listed = async archived =>
    (await tool({ tool: 'skills.workspace', ...(archived ? { archived: true } : {}) })).workspace
      .map(item => item.id)
      .filter(id => id === qualify || id === digest)
      .sort();

  assert.equal((await tool({ tool: 'skills.restore', skillIds: [qualify] })).error, 'skill-not-archived');
  const archive = await tool({ tool: 'skills.archive', skillIds: [qualify, digest] });
  const card = await drafts.read(w.id, w.userId, chatId, archive.draftId);
  assert.equal(card.proposal.kind, 'skill-archive');
  assert.deepEqual(
    card.proposal.input.skills.map(skill => skill.name),
    ['Qualify lead', 'Weekly digest'],
  );
  assert.deepEqual(await listed(false), [qualify, digest].sort(), 'proposing archives nothing');
  assert.equal((await approve(archive)).status, 'saved');
  assert.deepEqual(await listed(false), []);
  assert.deepEqual(await listed(true), [qualify, digest].sort());
  assert.equal((await tool({ tool: 'skills.archive', skillIds: [qualify] })).error, 'skill-archived');

  const late = await tool({ tool: 'skills.restore', skillIds: [digest] });
  const current = await skills.read(w.id, admin, digest);
  await skills.setLifecycle(w.id, admin, digest, {
    requestId: randomUUID(),
    expectedVersion: current.management.version,
    lifecycle: 'active',
  });
  await skills.setLifecycle(w.id, admin, digest, {
    requestId: randomUUID(),
    expectedVersion: current.management.version + 1,
    lifecycle: 'archived',
  });
  assert.equal((await drafts.read(w.id, w.userId, chatId, late.draftId)).status, 'stale');
  await assert.rejects(
    drafts.decide(w.id, w.userId, chatId, late.draftId, {
      commandId: randomUUID(),
      digest: late.digest,
      decision: 'save',
    }),
  );

  const restore = await tool({ tool: 'skills.restore', skillIds: [qualify, digest] });
  assert.equal((await approve(restore)).status, 'saved');
  assert.deepEqual(await listed(false), [qualify, digest].sort());
  assert.deepEqual(await listed(true), []);
});

async function draftedIn(db, table, { agentId, author, conversationId, turnId, sources }) {
  const command = (
    await db.platform.query(
      `UPDATE ${table('tf_agent_commands')} c SET accepted_revision=a.saved_revision FROM ${table('tf_agents')} a
      WHERE a.id=c.agent_id AND a.id=$1 RETURNING c.id`,
      [agentId],
    )
  ).rows[0].id;
  const draftId = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,1,'agents.draft','completed')`,
    [draftId, conversationId, turnId],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources) VALUES ($1,$2,$3,$4,$5,'{}',$6,$7)`,
    [draftId, conversationId, turnId, author.membershipId, author.userId, 'a'.repeat(64), JSON.stringify(sources)],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$3,'{}',$4)`,
    [draftId, author.membershipId, randomUUID(), JSON.stringify({ kind: 'agent', receipt: { commandId: command } })],
  );
  return draftId;
}

for (const telemetryRuntime of ['chat', 'slack'])
  test(`${telemetryRuntime} lists an agent drafted in a teammate's private chat without retaining that chat`, async t => {
    const { db, w, runtime, chatId, table } = await setup(t);
    const own = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
    const theirs = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
    await db.platform.query(
      `INSERT INTO ${table('tf_agent_person_grants')} (agent_id,membership_id,permission) VALUES ($1,$2,'delete')`,
      [own.agentId, w.membershipId],
    );
    const teammate = { userId: randomUUID(), membershipId: randomUUID() };
    await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      teammate.membershipId,
      teammate.userId,
    ]);
    const chats = createConversations(runtime),
      theirChat = randomUUID();
    await chats.create(w.id, teammate.userId, { chatId: theirChat, commandId: randomUUID() });
    const drafting = await chats.send(w.id, teammate.userId, theirChat, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Set up an agent.' }],
    });
    const draftId = await draftedIn(db, table, {
      agentId: theirs.agentId,
      author: teammate,
      conversationId: theirChat,
      turnId: drafting.turnId,
      sources: [
        { kind: 'private-conversation', conversationId: theirChat },
        { kind: 'private-conversation', conversationId: chatId },
      ],
    });
    async function turn(work) {
      const sent = await chats.send(w.id, w.userId, chatId, {
        messageId: randomUUID(),
        commandId: randomUUID(),
        parts: [{ kind: 'text', text: 'Which agents do we have?' }],
      });
      let output;
      const executor = createConversationExecutor(runtime, async ({ executeTool }) => {
        output = await work((call, sources) =>
          executeTool(
            call.tool,
            false,
            context => createChatTools(context.runtime, { telemetryRuntime }).invokeWithSources(context, call),
            sources,
            call,
          ),
        );
        return { text: 'Done.', sources: [] };
      });
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 });
      return output;
    }

    const { listed, archive } = await turn(async call => {
      const listed = await call({ tool: 'agents.list' }, []);
      return { listed, archive: await call({ tool: 'agents.archive', agentIds: [own.agentId] }, listed.sources) };
    });
    assert.deepEqual(listed.result.agents?.map(agent => agent.id).sort(), [own.agentId, theirs.agentId].sort());
    assert.deepEqual(
      new Set(listed.sources.map(source => source.agentId ?? source.conversationId)),
      new Set([own.agentId, theirs.agentId]),
      'the agents stay attached, and the chat one was drafted in does not',
    );
    assert.ok(archive.result.draftId, 'listing leaves the rest of the turn able to draft');

    await db.platform.query(`UPDATE ${table('tf_chat_authoring_drafts')} SET sources=$2 WHERE id=$1`, [
      draftId,
      JSON.stringify([
        { kind: 'private-conversation', conversationId: theirChat },
        { kind: 'table-rows', tableId: randomUUID(), revision: 'a'.repeat(40) },
      ]),
    ]);
    const partial = await turn(call => call({ tool: 'agents.list' }, []));
    assert.deepEqual(
      partial.result.agents?.map(agent => agent.id),
      [own.agentId],
      'an agent built from data the reader cannot use is left out without failing the list',
    );
    assert.equal(partial.result.count, 1);
    assert.ok(partial.sources.every(source => source.agentId === own.agentId));
  });

test('a saved agent keeps working after its drafting chat and the agents it looked at are gone', async t => {
  const { db, w, runtime, tool, table } = await setup(t);
  const me = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
  const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId, [], ['tables.list']);
  const viewed = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
  const viewedRevision = (
    await db.platform.query(`SELECT saved_revision FROM ${table('tf_agents')} WHERE id=$1`, [viewed.agentId])
  ).rows[0].saved_revision;
  await createAgentExecutor({ runtime }).configure(w.id, me, {
    agentId: agent.agentId,
    version: 0,
    enabled: true,
    teamIds: [agent.teamId],
    limits: [],
  });
  const chats = createConversations(runtime),
    draftingChat = randomUUID();
  await chats.create(w.id, w.userId, { chatId: draftingChat, commandId: randomUUID() });
  const drafting = await chats.send(w.id, w.userId, draftingChat, {
    messageId: randomUUID(),
    commandId: randomUUID(),
    parts: [{ kind: 'text', text: 'List our agents, then set one up.' }],
  });
  const chatSource = { kind: 'private-conversation', conversationId: draftingChat };
  const draftSources = [chatSource, { kind: 'agent-definition', agentId: viewed.agentId, revision: viewedRevision }];
  const draftId = await draftedIn(db, table, {
    agentId: agent.agentId,
    author: me,
    conversationId: draftingChat,
    turnId: drafting.turnId,
    sources: draftSources,
  });
  const listedIds = async () => (await tool({ tool: 'agents.list' })).agents?.map(item => item.id) ?? [];
  const agentTasks = createAgentTasks(runtime);
  const engine = createTaskRuntime(
    runtime,
    syntheticContinuity(async () => ({ kind: 'answer', text: 'Done.' })),
  );
  const start = () =>
    agentTasks.start(w.id, w.userId, { requestId: randomUUID(), agentId: agent.agentId, text: 'Do the usual.' });
  const run = async task => {
    await engine.process(w.id, task.id);
    return (await agentTasks.read(w.id, w.userId, task.id)).status;
  };
  const works = async reason => {
    assert.ok((await listedIds()).includes(agent.agentId), `${reason}: listed`);
    const read = await tool({ tool: 'agents.read', agentId: agent.agentId });
    assert.equal(read.id ?? read.agentId, agent.agentId, `${reason}: ${JSON.stringify(read)}`);
    assert.equal(await run(await start()), 'completed', `${reason}: task`);
  };

  await works('before anything is removed');
  await chats.remove(w.id, w.userId, draftingChat, { commandId: randomUUID() });
  await works('drafting chat deleted');
  const archive = lifecycle =>
    db.platform.query(`UPDATE ${table('tf_agents')} SET archived_at=${lifecycle},deleted_at=${lifecycle} WHERE id=$1`, [
      viewed.agentId,
    ]);
  await archive('now()');
  await works('viewed agent archived');
  await archive('NULL');
  await db.platform.query(`DELETE FROM ${table('tf_agent_person_grants')} WHERE agent_id=$1`, [viewed.agentId]);
  await db.platform.query(`DELETE FROM ${table('tf_agent_grants')} WHERE agent_id=$1`, [viewed.agentId]);
  assert.equal((await listedIds()).includes(viewed.agentId), false);
  await works('viewed agent no longer shared');

  await assert.rejects(
    runtime.transaction(w.id, commonCompatibility, tx => requireDraftSources(tx, me, [chatSource])),
    AccessDenied,
    'the deleted chat itself stays unreadable',
  );
  await assert.rejects(
    runtime.transaction(w.id, commonCompatibility, tx =>
      requireDraftSources(
        tx,
        me,
        [{ kind: 'agent-definition', agentId: agent.agentId, revision: agent.revision }],
        undefined,
        undefined,
        { publicOnly: true },
      ),
    ),
    AccessDenied,
    'a public reply still may not use an agent drafted in a private chat',
  );
  const task = await start();
  await db.platform.query(`UPDATE ${table('tf_chat_authoring_drafts')} SET sources=$2 WHERE id=$1`, [
    draftId,
    JSON.stringify([...draftSources, { kind: 'table-rows', tableId: randomUUID(), revision: 'a'.repeat(40) }]),
  ]);
  assert.notEqual(await run(task), 'completed', 'data the agent was built from is still checked');
  assert.equal((await listedIds()).includes(agent.agentId), false);
});

test('an agent saved from a chat that used files runs only for its author, while they can open each file', async t => {
  const { db, w, runtime, table } = await setup(t);
  const author = { kind: 'human', userId: randomUUID(), membershipId: randomUUID() },
    teammate = { kind: 'human', userId: randomUUID(), membershipId: randomUUID() };
  await db.platform.query(
    `INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member'),($3,$4,'member')`,
    [author.membershipId, author.userId, teammate.membershipId, teammate.userId],
  );
  const agent = await savedTaskAgent(db, w, runtime, author.userId, author.membershipId, [], ['tables.list']);
  await db.platform.query(`INSERT INTO ${table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2)`, [
    teammate.membershipId,
    agent.teamId,
  ]);
  await createAgentExecutor({ runtime }).configure(
    w.id,
    { kind: 'human', userId: w.userId, membershipId: w.membershipId },
    { agentId: agent.agentId, version: 0, enabled: true, teamIds: [agent.teamId], limits: [] },
  );
  const chats = createConversations(runtime),
    chatId = randomUUID(),
    messageId = randomUUID();
  await chats.create(w.id, author.userId, { chatId, commandId: randomUUID() });
  const { turnId } = await chats.send(w.id, author.userId, chatId, {
    messageId,
    commandId: randomUUID(),
    parts: [{ kind: 'text', text: 'Read these, then set up an agent.' }],
  });
  const draftId = await draftedIn(db, table, {
    agentId: agent.agentId,
    author,
    conversationId: chatId,
    turnId,
    sources: [],
  });

  async function item(kind) {
    const id = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_files')} (id,kind,name,creator_membership_id,ready,object_key,size,media_type,sha256)
      VALUES ($1::uuid,$2,$1::text,$3,true,$4,$5,$6,$7)`,
      [id, kind, w.membershipId, ...(kind === 'file' ? [id, 1, 'text/csv', 'c'.repeat(64)] : [null, null, null, null])],
    );
    for (const { membershipId } of [author, teammate])
      await db.platform.query(
        `INSERT INTO ${table('tf_file_grants')} (item_id,subject_kind,subject_id,role) VALUES ($1,'individual',$2,'manager')`,
        [id, membershipId],
      );
    return id;
  }
  const read = { readAt: new Date().toISOString(), sha256: 'c'.repeat(64), representation: 'text' };
  const library = (fileId, receipt) => ({
    kind: 'library-file',
    fileId,
    membershipId: author.membershipId,
    read: receipt,
  });
  let ordinal = 1;
  const kinds = {
    'listed folder': async () => library(await item('folder'), null),
    'listed file': async () => library(await item('file'), null),
    'read file': async () => library(await item('file'), read),
    'attached file': async () => {
      const fileId = await item('file');
      await db.platform.query(
        `INSERT INTO ${table('tf_conversation_parts')} (conversation_id,message_id,ordinal,kind,file_id) VALUES ($1,$2,$3,'file',$4)`,
        [chatId, messageId, ordinal++, fileId],
      );
      return { ...library(fileId, read), kind: 'tulipfarm-file', conversationId: chatId };
    },
  };
  const builtFrom = source =>
    db.platform.query(`UPDATE ${table('tf_chat_authoring_drafts')} SET sources=$2 WHERE id=$1`, [
      draftId,
      JSON.stringify([{ kind: 'private-conversation', conversationId: chatId }, source]),
    ]);

  const tasks = createAgentTasks(runtime);
  let calls = 0;
  const engine = createTaskRuntime(
    runtime,
    syntheticContinuity(async () => {
      calls++;
      return { kind: 'answer', text: 'Done.' };
    }),
  );
  const start = person =>
    tasks.start(w.id, person.userId, { requestId: randomUUID(), agentId: agent.agentId, text: 'Do the usual.' });
  const status = async task =>
    (await db.platform.query(`SELECT status FROM ${table('tf_agent_tasks')} WHERE id=$1`, [task.id])).rows[0].status;
  async function run(person, before = async () => {}) {
    const task = await start(person);
    await before();
    const earlier = calls;
    await engine.process(w.id, task.id);
    return { task, status: await status(task), calls: calls - earlier };
  }
  const check = (person, taskId, runId) =>
    runtime.transaction(w.id, commonCompatibility, tx => requireTaskDefinitionSources(tx, person, taskId, runId));
  const losses = {
    unshared: fileId => db.platform.query(`DELETE FROM ${table('tf_file_grants')} WHERE item_id=$1`, [fileId]),
    trashed: fileId => db.platform.query(`UPDATE ${table('tf_files')} SET trashed_at=now() WHERE id=$1`, [fileId]),
    deleting: fileId => db.platform.query(`UPDATE ${table('tf_files')} SET deleting_at=now() WHERE id=$1`, [fileId]),
  };

  for (const [name, create] of Object.entries(kinds)) {
    await t.test(`${name}: the author's run completes and its history opens`, async () => {
      await builtFrom(await create());
      const { task, ...outcome } = await run(author);
      assert.deepEqual(outcome, { status: 'completed', calls: 1 });
      assert.equal((await tasks.history(w.id, author.userId, task.id)).messages.at(-1).text, 'Done.');
      assert.equal((await tasks.readResult(w.id, author.userId, task.id)).result, 'Done.');
    });
    await t.test(`${name}: a teammate's run is refused even when they can open it`, async () => {
      await builtFrom(await create());
      const refused = await run(teammate);
      assert.deepEqual([refused.status, refused.calls], ['failed', 0]);
    });
    for (const [loss, remove] of Object.entries(losses))
      await t.test(`${name}: ${loss} before the run is refused`, async () => {
        const source = await create();
        await builtFrom(source);
        const finished = await run(author);
        assert.equal(finished.status, 'completed');
        const refused = await run(author, () => remove(source.fileId));
        assert.deepEqual([refused.status, refused.calls], ['failed', 0]);
        await assert.rejects(
          tasks.history(w.id, author.userId, finished.task.id),
          AccessDenied,
          'the earlier history is closed too',
        );
        await assert.rejects(
          tasks.readResult(w.id, author.userId, finished.task.id),
          AccessDenied,
          'the earlier result is closed too',
        );
      });
    await t.test(`${name}: only the author's current delegated run is accepted`, async () => {
      await builtFrom({ kind: 'private-conversation', conversationId: chatId });
      const { task: theirs } = await run(teammate);
      await builtFrom(await create());
      const { task } = await run(author);
      const runOf = async ({ id }) =>
        (await db.platform.query(`SELECT run_id FROM ${table('tf_agent_task_runs')} WHERE task_id=$1`, [id])).rows[0]
          .run_id;
      const scheduled = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_agent_runs')} (id,agent_id,activation_id,definition_revision,kind,status,scope) VALUES ($1,$2,$3,$4,'scheduled','completed','[]')`,
        [scheduled, agent.agentId, agent.activationId, agent.revision],
      );
      const own = await runOf(task);
      await check(author, task.id, own);
      for (const [reason, runId] of [
        ['random', randomUUID()],
        ['scheduled', scheduled],
        ["a teammate's", await runOf(theirs)],
      ])
        await assert.rejects(check(author, task.id, runId), AccessDenied, reason);
      await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET generation=generation+1 WHERE id=$1`, [task.id]);
      await assert.rejects(check(author, task.id, own), AccessDenied, 'a run from an earlier generation');
    });
  }
});
