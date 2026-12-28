import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { registerExtension, resetExtensions } from '@tulipfarm/extensions';
import { createTableWithRows, tableDefinition, textValues } from '../../../tables/test/fixture.ts';
import { chatSkills } from '../../../agents/src/chat-skills.ts';
import { conversationPlanning, createChatTools, frameworkCallSchema } from '../../../agents/src/tools.ts';
import { createAgentPlans } from '../../../agents/src/plans.ts';
import { createPlanRuntime } from '../../../agents/src/plan-runtime.ts';
import { createConversations } from '../../src/index.ts';
import { createConversationExecutor } from '../../src/runtime.ts';
import { conversationFixture } from '../fixture.ts';

type Fixture = Awaited<ReturnType<typeof conversationFixture>>;

const coordinator = { kind: 'coordinator' };
const tasks = [
  { key: 'pull', title: 'Pull the summary', criteria: ['Summary read'], assignee: coordinator },
  { key: 'verify', title: 'Verify', criteria: ['Request met'], dependsOn: ['pull'], assignee: coordinator },
];
const planning = (prerequisites: unknown[] = []) => ({
  requirements: [{ key: 'summary', description: 'Customer summary', tasks: ['pull'] }],
  prerequisites,
  verificationTask: 'verify',
});
const question = {
  key: 'customer',
  title: 'Customer number',
  status: 'blocked',
  evidence: [],
  reason: 'No customer number was given.',
  tasks: ['pull'],
  userInput: true,
};

async function harness(f: Fixture) {
  const w = f.workspace,
    chatId = randomUUID(),
    store = createConversations(f.runtime, chatSkills);
  await store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  const send = (text: string) =>
    store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text }],
    });
  const reply = async (turnId: string, respond: (invoke: (value: unknown) => Promise<any>, input: any) => unknown) => {
    const generation = (
      await f.db.platform.query(`SELECT generation FROM ${f.table('tf_conversation_turns')} WHERE id=$1`, [turnId])
    ).rows[0].generation;
    return createConversationExecutor(
      f.runtime,
      async input => {
        const invoke = async (value: unknown) => {
          const call = frameworkCallSchema.parse(value);
          let receiptId;
          const output = await input.executeTool(
            call.tool,
            false,
            async context => {
              receiptId = context.callId;
              return createChatTools(context.runtime).invokeWithSources(context, call);
            },
            [],
            call,
          );
          return { ...output.result, receiptId };
        };
        return (await respond(invoke, input)) as any;
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      chatSkills,
      undefined,
      conversationPlanning,
    ).process({ workspaceId: w.id, conversationId: chatId, turnId, generation });
  };
  const replies = async () =>
    (
      await f.db.platform.query(
        `SELECT string_agg(p.text,E'\n' ORDER BY p.ordinal) AS text FROM ${f.table('tf_conversation_messages')} m
         JOIN ${f.table('tf_conversation_parts')} p ON p.message_id=m.id WHERE m.author_kind='assistant'
         GROUP BY m.sequence ORDER BY m.sequence`,
      )
    ).rows.map((row: { text: string }) => row.text);
  return { w, chatId, store, send, reply, replies, plans: createAgentPlans(f.runtime) };
}

async function withFixture(body: (f: Fixture) => Promise<void>) {
  const f = await conversationFixture();
  try {
    await body(f);
  } finally {
    await f.close();
  }
}

test('a plan that needs an answer asks for it, and the answer in chat resumes the same plan', { timeout: 60000 }, () =>
  withFixture(async f => {
    const { w, send, reply, replies, plans } = await harness(f);
    let planId = '';
    const first = await send('Pull the customer summary.');
    await reply(first.turnId, async invoke => {
      const created = await invoke({
        tool: 'plans.create',
        title: 'Customer summary',
        execution: 'execute',
        planning: planning([question]),
        tasks,
      });
      planId = created.planId;
      const early = await invoke({
        tool: 'plans.update',
        planId,
        expectedVersion: created.version,
        planning: planning([{ ...question, status: 'verified', answeredIn: first.turnId }]),
      });
      assert.equal(early.error, 'planning-prerequisite', 'the turn that asked cannot answer');
      return { text: 'Which customer number should I use?', sources: [] };
    });
    const [asked] = await replies();
    assert.match(asked, /^Which customer number should I use\?/);
    assert.match(asked, /Reply in this chat with:\n- Customer number: No customer number was given\./);
    let view = await plans.read(w.id, w.userId, planId);
    assert.equal(view.lifecycle, 'paused');
    assert.equal(view.tasks.find(task => task.key === 'pull')?.state, 'blocked');

    const second = await send('4711');
    await reply(second.turnId, async invoke => {
      const paused = await plans.read(w.id, w.userId, planId);
      const updated = await invoke({
        tool: 'plans.update',
        planId,
        expectedVersion: paused.version,
        planning: planning([{ ...question, status: 'verified' }]),
      });
      assert.equal(updated.error, undefined, JSON.stringify(updated));
      const started = await invoke({ tool: 'plans.start', planId, expectedVersion: updated.version });
      assert.equal(started.error, undefined, JSON.stringify(started));
      const claimed = await invoke({ tool: 'plans.claim', planId, task: 'pull', expectedVersion: started.version });
      assert.equal(claimed.error, undefined, JSON.stringify(claimed));
      return { text: 'Pulling the summary now.', sources: [] };
    });
    view = await plans.read(w.id, w.userId, planId);
    assert.equal(view.lifecycle, 'active');
    assert.equal(view.planning?.prerequisites[0]?.answeredIn, second.turnId);
    assert.equal(view.tasks.find(task => task.key === 'pull')?.state, 'running');
  }),
);

test('an answer in chat cannot verify an access check or restart a plan the person paused', { timeout: 60000 }, () =>
  withFixture(async f => {
    const { w, send, reply, plans } = await harness(f);
    const { userInput: _userInput, ...check } = question;
    const access = { ...check, title: 'Warehouse access' };
    let planId = '';
    const first = await send('Pull the customer summary.');
    await reply(first.turnId, async invoke => {
      planId = (
        await invoke({
          tool: 'plans.create',
          title: 'Customer summary',
          execution: 'execute',
          planning: planning([access]),
          tasks,
        })
      ).planId;
      return { text: 'I have no access.', sources: [] };
    });
    await f.db.platform.query(
      `UPDATE ${f.table('tf_agent_plan_events')} SET changes='[{"op":"lifecycle","to":"paused","reason":"starter"}]' WHERE plan_id=$1 AND changes::text LIKE '%progress%'`,
      [planId],
    );
    const second = await send('You have access now.');
    await reply(second.turnId, async invoke => {
      const { version } = await plans.read(w.id, w.userId, planId);
      const verified = await invoke({
        tool: 'plans.update',
        planId,
        expectedVersion: version,
        planning: planning([{ ...access, status: 'verified', userInput: true, answeredIn: second.turnId }]),
      });
      assert.equal(verified.error, 'planning-prerequisite');
      const started = await invoke({ tool: 'plans.start', planId, expectedVersion: version });
      assert.ok(started.error, 'a deliberate pause is the person’s to lift');
      return { text: 'Still blocked.', sources: [] };
    });
    assert.equal((await plans.read(w.id, w.userId, planId)).lifecycle, 'paused');
  }),
);

type Card = { id: string; chatId: string; turnId: string };
type CardKind = {
  tool: string;
  create: (f: Fixture, card: Card) => Promise<void>;
  decide: (f: Fixture, card: Card, approved: boolean) => Promise<void>;
};
const digest = 'a'.repeat(64);

function providerCard(prefix: 'google' | 'atlassian', create: CardKind['create']): CardKind {
  return {
    tool: `${prefix}.propose`,
    create,
    decide: async (f, card, approved) => {
      if (!approved) {
        await f.db.platform.query(
          `UPDATE ${f.table(`tf_${prefix}_proposals`)} SET expires_at=clock_timestamp()-interval '1 second' WHERE command_id=$1`,
          [card.id],
        );
        return;
      }
      await f.db.platform.query(
        `INSERT INTO ${f.table(`tf_${prefix}_receipts`)} (proposal_id) SELECT id FROM ${f.table(`tf_${prefix}_proposals`)} WHERE command_id=$1`,
        [card.id],
      );
      await f.db.platform.query(
        `UPDATE ${f.table(`tf_${prefix}_receipts`)} SET status='succeeded',result='{}' WHERE proposal_id=(SELECT id FROM ${f.table(`tf_${prefix}_proposals`)} WHERE command_id=$1)`,
        [card.id],
      );
    },
  };
}

const cards: Record<string, CardKind> = {
  workflow: {
    tool: 'workflows.draft',
    create: async (f, { id, chatId, turnId }) => {
      const w = f.workspace;
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources)
         VALUES ($1,$2,$3,$4,$5,'{"kind":"workflow"}',$6,'[]')`,
        [id, chatId, turnId, w.membershipId, w.userId, digest],
      );
    },
    decide: async (f, { id }, approved) => {
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$3,'{}',$4)`,
        [id, f.workspace.membershipId, randomUUID(), { kind: approved ? 'workflow' : 'dismissed' }],
      );
    },
  },
  Google: providerCard('google', async (f, { id }) => {
    const w = f.workspace,
      integration = randomUUID();
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_google_integrations')} (id,user_id,membership_id,generation,status) VALUES ($1,$2,$3,1,'disconnected')`,
      [integration, w.userId, w.membershipId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_google_proposals')} (id,membership_id,user_id,command_id,integration_id,account_id,generation,scopes,required_scopes,operation,digest)
       VALUES ($1,$2,$3,$4,$5,'account',1,'{}','{}','{}',$6)`,
      [randomUUID(), w.membershipId, w.userId, id, integration, digest],
    );
  }),
  GitHub: {
    tool: 'github.personal.propose',
    create: async (f, { id, chatId }) => {
      const { membershipId } = f.workspace,
        account = randomUUID();
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_github_accounts')} (id,owner_membership_id,state,config_hash) VALUES ($1,$2,'disconnected','test')`,
        [account, membershipId],
      );
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_github_batches')} (id,membership_id,command_id,account_id,conversation_id,snapshot,digest,expires_at)
         VALUES ($1,$2,$3,$4,$5,'{"actions":[{"kind":"issue.create"}]}',$6,clock_timestamp()+interval '10 minutes')`,
        [randomUUID(), membershipId, id, account, chatId, digest],
      );
    },
    decide: async (f, { id }, approved) => {
      const { membershipId } = f.workspace;
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_github_batch_decisions')} (batch_id,membership_id,digest,decision)
         SELECT id,$2,digest,$3 FROM ${f.table('tf_github_batches')} WHERE command_id=$1`,
        [id, membershipId, approved ? 'approve' : 'reject'],
      );
      if (approved)
        await f.db.platform.query(
          `INSERT INTO ${f.table('tf_github_action_receipts')} (batch_id,ordinal,status,result)
           SELECT id,0,'succeeded','{}' FROM ${f.table('tf_github_batches')} WHERE command_id=$1`,
          [id],
        );
    },
  },
};

for (const [name, approved, refused] of [
  ['workflow', true, false],
  ['workflow', false, false],
  ['workflow', true, true],
  ['Google', true, false],
  ['Google', false, false],
  ['GitHub', true, false],
  ['GitHub', false, false],
] as const)
  test(
    `a ${name} card ${approved ? 'applied' : 'declined'}${refused ? ' in a chat that refuses messages' : ''} settles its waiting task once`,
    { timeout: 60000 },
    () =>
      withFixture(async f => {
        const { w, chatId, send, reply, plans } = await harness(f);
        const kind = cards[name]!;
        const continues = approved && !refused;
        const runtime = createPlanRuntime(f.runtime);
        let planId = '',
          cardId = '';
        const { turnId } = await send('Set up the daily summary.');
        await reply(turnId, async (invoke, input) => {
          const created = await invoke({
            tool: 'plans.create',
            title: 'Daily summary',
            execution: 'execute',
            planning: planning(),
            tasks,
          });
          planId = created.planId;
          const claimed = await invoke({ tool: 'plans.claim', planId, task: 'pull', expectedVersion: created.version });
          await input.executeTool(
            kind.tool,
            false,
            async (context: { callId: string }) => {
              cardId = context.callId;
              return { result: { status: 'review-required' }, sources: [] };
            },
            [],
            { tool: kind.tool },
          );
          await kind.create(f, { id: cardId, chatId, turnId });
          const reported = await invoke({
            tool: 'plans.report',
            planId,
            attemptId: claimed.attemptId,
            report: {
              outcome: 'waiting-approval',
              summary: 'The workflow is waiting for review.',
              checks: [
                { criterion: 0, outcome: 'waiting-approval', evidence: [{ callId: cardId, summary: 'Review card.' }] },
              ],
            },
          });
          assert.equal(reported.error, undefined, JSON.stringify(reported));
          return { text: 'Please review the workflow.', sources: [] };
        });
        const turns = async () =>
          (
            await f.db.platform.query(
              `SELECT t.plan_id,p.text FROM ${f.table('tf_conversation_turns')} t JOIN ${f.table('tf_conversation_parts')} p ON p.message_id=t.source_message_id ORDER BY t.accepted_sequence`,
            )
          ).rows;
        const task = async () => (await plans.read(w.id, w.userId, planId)).tasks.find(item => item.key === 'pull');

        await runtime.step(w.id, planId);
        assert.equal((await task())?.state, 'waiting-approval', 'an undecided card keeps waiting');
        assert.equal((await turns()).length, 1);

        await kind.decide(f, { id: cardId, chatId, turnId }, approved);
        assert.equal((await runtime.due(w.id)).find(item => item.id === planId)?.quiet, false);
        if (refused)
          await registerExtension(
            {
              name: 'no-credits',
              register: slots => slots.creditGate({ available: async () => 0n, debit: async () => undefined }),
            },
            { app: 'api', env: {} },
          );
        try {
          await runtime.step(w.id, planId);
          await runtime.step(w.id, planId);
        } finally {
          resetExtensions();
        }
        const view = await plans.read(w.id, w.userId, planId);
        const sent = await turns();
        if (continues) {
          assert.equal(view.lifecycle, 'active');
          assert.equal(sent.length, 2, 'approval continues the plan exactly once');
          assert.equal(sent[1].plan_id, planId);
          assert.equal(sent[1].text, 'Continue the plan. Approval results: Pull the summary: 1 applied.');
          assert.notEqual((await task())?.state, 'completed', 'approval alone never proves the work');
        } else {
          assert.equal(view.lifecycle, 'paused');
          assert.equal(sent.length, 1, 'a card that cannot continue never sends a message');
        }
        assert.notEqual((await task())?.state, 'waiting-approval');
      }),
  );

for (const { name, request, released, held, files } of [
  {
    name: 'waits for the approval the person asked for',
    request: 'Set up the workflow, then add Ada to Contacts. Show me the row first and wait for my approval.',
    held: true,
    files: ['books.csv'],
  },
  {
    name: 'saves without asking when the person did not ask to see it',
    request: 'Set up the workflow, then add Ada to Contacts.',
    held: false,
    files: ['books.csv'],
  },
  {
    name: 'saves after the person drops the request to see it',
    request: 'Set up the workflow, then add Ada to Contacts. Show me the row first and wait for my approval.',
    released: 'Go ahead and add it, no need to ask.',
    held: false,
    files: [],
  },
])
  test(`in Auto, a plan that continues by itself ${name}`, { timeout: 60000 }, () =>
    withFixture(async f => {
      const { w, chatId, send, reply, plans } = await harness(f);
      await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='auto' WHERE id=1`);
      const { id: owningTeamId } = (
        await f.db.platform.query(`SELECT id FROM ${f.table('tf_teams')} WHERE name='_admin'`)
      ).rows[0];
      const table = await createTableWithRows({
        ...f,
        definition: tableDefinition({ owningTeamId, label: 'Contacts' }),
      });
      const saved = async () =>
        (await f.db.platform.query(`SELECT 1 FROM ${f.table(table.generation.physical_table)}`)).rowCount;
      const run = async (input: any, result: unknown) =>
        input.executeTool('execution.run', false, async () => ({ result, sources: [] }), [], {
          tool: 'execution.run',
          language: 'python',
          code: 'save()',
        });
      const other = await send('Make other.csv.');
      await reply(other.turnId, async (_invoke, input) => {
        await run(input, { files: [{ id: randomUUID(), name: 'other.csv' }] });
        return { text: 'Done.', sources: [] };
      });
      const runtime = createPlanRuntime(f.runtime);
      const { turnId } = await send(request);
      let planId = '',
        cardId = '';
      await reply(turnId, async (invoke, input) => {
        const created = await invoke({
          tool: 'plans.create',
          title: 'Contacts',
          execution: 'execute',
          planning: planning(),
          tasks,
        });
        planId = created.planId;
        const { version } =
          created.lifecycle === 'draft'
            ? await invoke({ tool: 'plans.start', planId, expectedVersion: created.version })
            : created;
        const claimed = await invoke({ tool: 'plans.claim', planId, task: 'pull', expectedVersion: version });
        if (files.length) await run(input, { files: files.map(name => ({ id: randomUUID(), name })) });
        await input.executeTool(
          'workflows.draft',
          false,
          async (context: { callId: string }) => {
            cardId = context.callId;
            return { result: { status: 'review-required' }, sources: [] };
          },
          [],
          { tool: 'workflows.draft' },
        );
        await cards.workflow!.create(f, { id: cardId, chatId, turnId });
        const reported = await invoke({
          tool: 'plans.report',
          planId,
          attemptId: claimed.attemptId,
          report: {
            outcome: 'waiting-approval',
            summary: 'The workflow is waiting for review.',
            checks: [
              { criterion: 0, outcome: 'waiting-approval', evidence: [{ callId: cardId, summary: 'Review card.' }] },
            ],
          },
        });
        assert.equal(reported.error, undefined, JSON.stringify(reported));
        return { text: 'The workflow is on its card.', sources: [] };
      });
      if (released) {
        const typed = await send(released);
        await runtime.step(w.id, planId);
        await reply(typed.turnId, async invoke => {
          const { version } = await plans.read(w.id, w.userId, planId);
          await invoke({ tool: 'plans.start', planId, expectedVersion: version });
          return { text: 'I will add it after the workflow.', sources: [] };
        });
      }
      await cards.workflow!.decide(f, { id: cardId, chatId, turnId }, true);
      await runtime.step(w.id, planId);
      await runtime.step(w.id, planId);
      const [latest] = (
        await f.db.platform.query(
          `SELECT id,plan_id FROM ${f.table('tf_conversation_turns')} ORDER BY accepted_sequence DESC LIMIT 1`,
        )
      ).rows;
      assert.equal(latest.plan_id, planId);
      let seen: any, written: any;
      await reply(latest.id, async (invoke, input) => {
        seen = input;
        const { version } = await plans.read(w.id, w.userId, planId);
        const claimed = await invoke({ tool: 'plans.claim', planId, task: 'pull', expectedVersion: version });
        assert.equal(claimed.error, undefined, JSON.stringify(claimed));
        written = await invoke({
          tool: 'rows.create',
          tableId: table.tableId,
          expectedAppliedRevision: table.revision,
          values: textValues(table.definition.fields[0], 'Ada'),
        });
        return { text: 'Done.', sources: [] };
      });
      assert.equal(await saved(), held ? 0 : 1, JSON.stringify(written));
      assert.deepEqual(seen.planFiles ?? [], files);
    }),
  );
