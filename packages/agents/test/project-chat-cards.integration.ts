import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRealtimeSubscriber } from '@tulipfarm/workspace-storage/realtime';
import { conversationEventChannel } from '../../conversations/src/events.ts';
import { createConversationExecutor } from '../../conversations/src/runtime.ts';
import { createConversationRequests } from '../../conversations/src/requests.ts';
import { createProjects } from '../../conversations/src/projects.ts';
import { conversationFixture } from '../../conversations/test/fixture.ts';
import { createTableWithRows, tableDefinition, textField, textValues } from '../../tables/test/fixture.ts';
import { createChatTools } from '../src/tools.ts';

const card = {
  tool: 'present.choice',
  prompt: 'Which team should own the new table?',
  choices: [
    { id: 'a', label: 'Support' },
    { id: 'b', label: 'Sales' },
  ],
};
const privateQuestion =
  'The assistant had a question for you, but it isn’t shown here. Its reply used information that at least one person in this project can’t see. Ask again in a private chat outside this project.';

async function projectFixture({ member }: { member: boolean }) {
  const f = await conversationFixture();
  const { workspace: w, store } = f;
  const reader = { id: randomUUID(), user: randomUUID() };
  const team = randomUUID();
  const projectId = randomUUID();
  const chatId = randomUUID();
  const projects = createProjects(f.runtime);
  await f.db.platform.query(`UPDATE ${f.table('tf_soul_head')} SET revision=$1 WHERE id=1`, ['a'.repeat(40)]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Support')`, [team]);
  await projects.create(w.id, w.userId, { id: projectId, name: 'Launch' });
  if (member) {
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
      reader.id,
      reader.user,
    ]);
    await projects.member(w.id, w.userId, projectId, { membershipId: reader.id, role: 'member', removed: false });
  }
  await store.create(w.id, w.userId, { chatId, commandId: randomUUID(), projectId });
  const run = async (user: string, reply: Parameters<typeof createConversationExecutor>[1]) => {
    const { turnId } = await store.send(w.id, user, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Set up a table' }],
    });
    return {
      turnId,
      status: await createConversationExecutor(f.runtime, reply).process({
        workspaceId: w.id,
        conversationId: chatId,
        turnId,
        generation: 0,
      }),
    };
  };
  const cards = async () =>
    (await f.db.platform.query(`SELECT id FROM ${f.table('tf_conversation_requests')}`)).rows.length;
  const history = async (user: string) => (await store.history(w.id, user, chatId)).messages;
  return { ...f, w, reader, team, chatId, run, cards, history };
}

type Input = Parameters<Parameters<typeof createConversationExecutor>[1]>[0];
const ask = ({ executeTool }: Input, sources: Parameters<Input['executeTool']>[3]) =>
  executeTool(card.tool, false, async () => ({ result: {}, sources: [] }), sources, card);

async function context(f: Awaited<ReturnType<typeof projectFixture>>, input: Input, tool = 'schema.context') {
  let sources: NonNullable<Parameters<Input['executeTool']>[3]> = [];
  const call = { tool };
  await input.executeTool(
    tool,
    false,
    async invocation => {
      const output = await createChatTools(f.runtime, {}).invokeWithSources(invocation, call);
      sources = output.sources;
      return output;
    },
    [],
    call,
  );
  assert.ok(sources.some(source => source.kind === 'creation-team'));
  return sources;
}

for (const member of [false, true])
  test(`a question card is shown in a project ${member ? 'with an ordinary member' : 'of admins'} after the assistant reads where tables can go`, async () => {
    const f = await projectFixture({ member });
    try {
      const { status } = await f.run(f.w.userId, async input => {
        await ask(input, await context(f, input));
        return { text: '', sources: [] };
      });
      assert.equal(status, 'idle');
      assert.equal(await f.cards(), 1);
    } finally {
      await f.close();
    }
  });

test('an ordinary member can read an admin’s answer, then see and answer a question card in the same chat', async () => {
  const f = await projectFixture({ member: true });
  try {
    const answered = await f.run(f.w.userId, async input => ({
      text: 'Support can own it.',
      sources: await context(f, input),
    }));
    assert.equal(answered.status, 'completed');
    for (const user of [f.w.userId, f.reader.user])
      assert.deepEqual((await f.history(user)).at(-1).parts[0].text, 'Support can own it.');
    let inherited;
    const later = await f.run(f.reader.user, async input => {
      await input.executeTool(
        'tables.definitions',
        false,
        async ({ origin }) => {
          inherited = origin.sources;
          return { result: { tables: [] }, sources: [] };
        },
        [],
        { tool: 'tables.definitions' },
      );
      await ask(input, inherited);
      return { text: '', sources: [] };
    });
    assert.ok(!inherited.some(source => source.kind === 'creation-team'));
    assert.equal(later.status, 'idle');
    const [request] = (await f.db.platform.query(`SELECT id FROM ${f.table('tf_conversation_requests')}`)).rows;
    const requests = createConversationRequests(f.runtime);
    const view = await requests.read(f.w.id, f.reader.user, f.chatId, request.id);
    assert.equal(view.prompt, card.prompt);
    const outcome = await requests.answer(f.w.id, f.reader.user, f.chatId, request.id, randomUUID(), {
      commandId: randomUUID(),
      expectedRevision: view.revision,
      answer: { kind: 'choices', choiceIds: ['a'] },
    });
    assert.equal(outcome.status, 'answered');
  } finally {
    await f.close();
  }
});

test('a question that used another member’s separate private chat is still refused', async () => {
  const f = await projectFixture({ member: true });
  try {
    const chatId = randomUUID();
    await f.store.create(f.w.id, f.w.userId, { chatId, commandId: randomUUID() });
    const { status } = await f.run(f.reader.user, async input => {
      await ask(input, [{ kind: 'private-conversation', conversationId: chatId }]);
      return { text: '', sources: [] };
    });
    assert.notEqual(status, 'idle');
    assert.equal(await f.cards(), 0);
  } finally {
    await f.close();
  }
});

test('a member allowed to use a skill gets its question even though someone else wrote it in a private chat', async () => {
  const f = await projectFixture({ member: true });
  try {
    const [chatId, skillId, revision] = [randomUUID(), randomUUID(), 'd'.repeat(64)];
    await f.store.create(f.w.id, f.w.userId, { chatId, commandId: randomUUID() });
    const definition = {
      name: 'Refunds',
      instructions: 'Ask first.',
      sources: [{ kind: 'private-conversation', conversationId: chatId }],
    };
    await f.db.platform.query(
      `WITH s AS (INSERT INTO ${f.table('tf_workspace_skills')}(id,creator_id,saved_revision,active_revision,enabled) VALUES($1,$2,$3,$3,true)),
       r AS (INSERT INTO ${f.table('tf_workspace_skill_revisions')}(skill_id,revision,definition,author_id) VALUES($1,$3,$4,$2))
       INSERT INTO ${f.table('tf_workspace_skill_reviews')}(skill_id,revision,reviewer_id) VALUES($1,$3,$2)`,
      [skillId, f.w.membershipId, revision, definition],
    );
    const share = (membershipId: string) =>
      f.db.platform.query(
        `INSERT INTO ${f.table('tf_skill_person_grants')}(skill_id,membership_id,permission) VALUES($1,$2,'read')`,
        [skillId, membershipId],
      );
    await share(f.w.membershipId);
    const question = () =>
      f.run(f.reader.user, async input => {
        await ask(input, [{ kind: 'workspace-skill', skillId, revision }]);
        return { text: '', sources: [] };
      });
    assert.equal((await question()).status, 'completed');
    assert.equal(await f.cards(), 0);
    await share(f.reader.id);
    assert.equal((await question()).status, 'idle');
    assert.equal(await f.cards(), 1);
  } finally {
    await f.close();
  }
});

const leads = async (f: Awaited<ReturnType<typeof projectFixture>>) => {
  const field = textField('Title');
  const definition = tableDefinition({ owningTeamId: f.team, label: 'Leads', fields: [field] });
  const table = await createTableWithRows({
    db: f.db,
    workspace: f.workspace,
    runtime: f.runtime,
    definition,
    records: [{ values: textValues(field, 'Ada') }],
  });
  return { tableId: definition.id, revision: table.revision };
};

test('a question card is still shown after a table everyone can read changes during the reply', async () => {
  const f = await projectFixture({ member: false });
  try {
    const { tableId, revision } = await leads(f);
    const rows = { kind: 'table-rows' as const, tableId, revision };
    const { status } = await f.run(f.w.userId, async input => {
      await input.executeTool('rows.list', false, async () => ({ result: {}, sources: [rows] }), [rows], {
        tool: 'rows.list',
      });
      await f.db.platform.query(
        `UPDATE ${f.table('tf_table_catalog')} SET applied_revision=$2,target_revision=$2 WHERE id=$1`,
        [tableId, 'b'.repeat(revision.length)],
      );
      await ask(input, [rows]);
      return { text: '', sources: [] };
    });
    assert.equal(status, 'idle');
    assert.equal(await f.cards(), 1);
  } finally {
    await f.close();
  }
});

test('a question that used a table one member cannot read stays private and says why, live and in history', async () => {
  const f = await projectFixture({ member: true });
  const subscriber = await createRealtimeSubscriber();
  try {
    const { tableId, revision } = await leads(f);
    const rows = { kind: 'table-rows' as const, tableId, revision };
    const events: string[] = [];
    subscriber.on('message', (_channel: string, payload: string) => events.push(payload));
    await subscriber.subscribe([conversationEventChannel]);
    let outcome: unknown;
    const { status } = await f.run(f.w.userId, async input => {
      outcome = await ask(input, [rows]);
      return { text: 'Ada is a lead.', sources: [rows] };
    });
    assert.equal(status, 'completed');
    assert.equal(await f.cards(), 0);
    assert.match(JSON.stringify(outcome), /project-audience-denied/);
    const live = () => events.some(event => event.includes(f.chatId) && event.includes(privateQuestion));
    for (let wait = 0; wait < 100 && !live(); wait++) await delay(20);
    assert.ok(live());
    for (const user of [f.w.userId, f.reader.user]) {
      const messages = await f.history(user);
      const [step] = messages.flatMap(message => message.tools);
      assert.equal(step.status, 'blocked');
      assert.equal(step.activityDetail, privateQuestion);
      assert.doesNotMatch(JSON.stringify(messages), /Ada/);
    }
  } finally {
    await subscriber.close();
    await f.close();
  }
});

test('an answer stays private until every member can read the agent it describes', async () => {
  const f = await projectFixture({ member: true });
  try {
    const agentId = randomUUID();
    const revision = 'c'.repeat(40);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_agents')}(id,owning_team_id,display_name) VALUES($1,$2,'Refunds')`,
      [agentId, f.team],
    );
    const [command, definition] = [randomUUID(), 'c'.repeat(64)];
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_agent_definitions')}(agent_id,revision,definition) VALUES($1,$2,'{}')`,
      [agentId, definition],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_agent_commands')}(id,agent_id,membership_id,user_id,request_id,input,status) VALUES($1,$2,$3,$4,$1,'{}','accepted')`,
      [command, agentId, f.w.membershipId, f.w.userId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_soul_revisions')}(revision,parent_revision,agent_command_id,bundle_key,bundle_sha256) VALUES($1,$2,$3,'fixture',$4)`,
      [revision, '0'.repeat(40), command, 'b'.repeat(64)],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_agent_saved_revisions')}(agent_id,soul_revision,definition_revision,projection) VALUES($1,$2,$3,'{}')`,
      [agentId, revision, definition],
    );
    await f.db.platform.query(`UPDATE ${f.table('tf_agents')} SET saved_revision=$2 WHERE id=$1`, [agentId, revision]);
    const share = (membershipId: string) =>
      f.db.platform.query(
        `INSERT INTO ${f.table('tf_agent_person_grants')}(agent_id,membership_id,permission) VALUES($1,$2,'read')`,
        [agentId, membershipId],
      );
    const answer = async () => {
      const { status } = await f.run(f.w.userId, async () => ({
        text: 'It handles refunds.',
        sources: [{ kind: 'agent-definition', agentId, revision }],
      }));
      assert.equal(status, 'completed');
      return Promise.all([f.w.userId, f.reader.user].map(async user => (await f.history(user)).at(-1).parts[0].text));
    };
    await share(f.w.membershipId);
    for (const text of await answer()) assert.match(text, /^This answer isn’t shown here/);
    await share(f.reader.id);
    assert.deepEqual(await answer(), ['It handles refunds.', 'It handles refunds.']);
  } finally {
    await f.close();
  }
});
