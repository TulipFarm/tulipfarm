import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { createFiles } from '@tulipfarm/files';
import { createLearnedKnowledge, createLocalKnowledge, learnedKnowledgePrompt } from '@tulipfarm/knowledge';
import { createKeepClient, keepAgentScope, keepEarlierLessonsPath, keepLessonsPath } from '@tulipfarm/memory-keep';
import { fakeKeep } from '../../conversations/test/fake-keep.ts';
import { conversationFixture } from '../../conversations/test/fixture.ts';
import {
  AgentLessonsUnavailable,
  agentLessonLimits,
  agentLessonsStore,
  configureAgentLessons,
  readAgentLessonsContext,
} from '../src/agent-lessons.ts';
import { createAgentLessonLearning } from '../src/agent-lesson-learning.ts';
import { createWorkspaceSkills } from '../src/workspace-skills.ts';
import { createSkillTools } from '../src/skill-tools.ts';
import { memorySkillBytes } from './skill-draft-fixture.ts';
import { AgentLessonError, createAgentLessons } from '../src/agent-lessons-service.ts';
import { createAgentTasks } from '../src/tasks.ts';
import { createTaskRuntime } from '../src/task-runtime.ts';
import { savedTaskAgent, seedExecution } from './task-fixture.ts';
import { syntheticContinuity } from './continuity-fixture.ts';

const endpoint = process.env.TEST_KEEP_ENDPOINT;
const client = endpoint
  ? createKeepClient({ endpoint: new URL(endpoint), token: process.env.TEST_KEEP_TOKEN, timeoutMs: 10_000 })
  : fakeKeep().client;
configureAgentLessons({ client });

const earlierRun = '11111111-1111-4111-8111-111111111111';
const earlierFile = [
  '# Lessons learned from earlier runs',
  '',
  `## abcdefgh0001\n<!-- lesson {"kind":"rejection","run":"${earlierRun}","at":"2026-01-02T00:00:00.000Z"} -->\nAsk before changing more than one row.\n`,
  '## abcdefgh0002\n<!-- lesson {"kind":"correction","run":null,"at":"2026-01-01T00:00:00.000Z"} -->\nWrite summaries as short bullet points.\n',
  '## abcdefgh0003\n<!-- suggestion {"area":"tools","run":null,"at":"2026-01-03T00:00:00.000Z"} -->\nAdd a tool that reads one row.\n',
].join('\n');
const at = (minute: number) => new Date(Date.UTC(2026, 1, 1, 0, minute)).toISOString();
const freshAgent = () => [randomUUID(), randomUUID()] as const;
const lesson = (text: string) => ({ lessons: [{ kind: 'correction' as const, text }] });

test('a repeated lesson takes the new wording and keeps its id', async () => {
  const store = agentLessonsStore(...freshAgent());
  await store.add(lesson('Ask before changing rows.'), { run: null, at: at(0) });
  const [first] = (await store.read()).lessons;
  await store.add(lesson('ask before changing rows'), { run: earlierRun, at: at(1) });
  const { lessons } = await store.read();
  assert.deepEqual(lessons, [
    { id: first.id, kind: 'correction', text: 'ask before changing rows', run: earlierRun, at: at(1) },
  ]);
});

test('lessons learned at the same time are all kept', async () => {
  const [workspaceId, agentId] = freshAgent();
  const texts = ['Read the table first.', 'Never delete a chart.', 'Send one message only.', 'Name the source file.'];
  await Promise.all(
    texts.map((text, index) => agentLessonsStore(workspaceId, agentId).add(lesson(text), { run: null, at: at(index) })),
  );
  const { lessons } = await agentLessonsStore(workspaceId, agentId).read();
  assert.deepEqual(lessons.map(item => item.text).sort(), [...texts].sort());
});

test('only the newest lessons stay, and lessons in any script fit in the file', { timeout: 120_000 }, async () => {
  const [workspaceId, agentId] = freshAgent();
  const store = agentLessonsStore(workspaceId, agentId);
  for (let index = 0; index < 22; index++)
    await store.add(lesson(`topic${index} uses rule${index}`), { run: null, at: at(index) });
  const { lessons } = await store.read();
  assert.equal(lessons.length, agentLessonLimits.lessons);
  assert.equal(lessons[0].text, 'topic21 uses rule21');
  assert.equal(lessons.at(-1).text, 'topic2 uses rule2');

  const wide = (index: number) => String.fromCodePoint(0x4e00 + index).repeat(agentLessonLimits.lessonCharacters);
  for (let index = 0; index < 20; index++) await store.add(lesson(wide(index)), { run: null, at: at(100 + index) });
  const full = (await store.read()).lessons;
  assert.equal(full[0].text, wide(19));
  assert.ok(full.length >= 10 && full.length < agentLessonLimits.lessons);
  const edited = await store.edit(full.at(-1).id, `${wide(50).slice(1)}!`);
  assert.equal(edited, true, 'An edit makes room instead of failing');
  const context = await readAgentLessonsContext(workspaceId, agentId);
  assert.ok(context.reduce((sum, item) => sum + item.text.length, 0) <= agentLessonLimits.contextCharacters);
});

test('lessons from the earlier file keep their ids and dates when they move', async () => {
  const [workspaceId, agentId] = freshAgent();
  const scope = keepAgentScope(workspaceId, agentId);
  assert.equal((await client.write({ scope, path: keepEarlierLessonsPath, text: earlierFile })).status, 'ok');
  const store = agentLessonsStore(workspaceId, agentId);
  const before = await store.read();
  assert.deepEqual(before, {
    lessons: [
      {
        id: 'abcdefgh0001',
        kind: 'rejection',
        text: 'Ask before changing more than one row.',
        run: earlierRun,
        at: '2026-01-02T00:00:00.000Z',
      },
      {
        id: 'abcdefgh0002',
        kind: 'correction',
        text: 'Write summaries as short bullet points.',
        run: null,
        at: '2026-01-01T00:00:00.000Z',
      },
    ],
    suggestions: [
      {
        id: 'abcdefgh0003',
        area: 'tools',
        text: 'Add a tool that reads one row.',
        run: null,
        at: '2026-01-03T00:00:00.000Z',
      },
    ],
  });
  assert.equal(
    (await client.listEntries({ scope, path: keepLessonsPath })).status,
    'not_found',
    'Reading moves nothing',
  );
  assert.equal(await store.edit('abcdefgh0002', 'Write summaries as five bullet points.'), true);
  const after = await store.read();
  assert.deepEqual(after.suggestions, before.suggestions);
  assert.deepEqual(after.lessons[1], before.lessons[0]);
  assert.equal(after.lessons[0].id, 'abcdefgh0002');
  assert.equal(after.lessons[0].text, 'Write summaries as five bullet points.');
  assert.equal((await client.read({ scope, path: keepEarlierLessonsPath })).status, 'not_found');
});

test('an interrupted move shows each lesson once and finishes with the next change', async () => {
  const [workspaceId, agentId] = freshAgent();
  const scope = keepAgentScope(workspaceId, agentId);
  await client.write({ scope, path: keepEarlierLessonsPath, text: earlierFile });
  let adds = 0;
  const restore = configureAgentLessons({
    client: {
      ...client,
      addEntry: input =>
        ++adds === 2
          ? Promise.resolve({ status: 'unavailable' as const, reason: 'timeout' as const })
          : client.addEntry(input),
    },
  });
  await assert.rejects(
    agentLessonsStore(workspaceId, agentId).remove('lesson', 'abcdefgh0001'),
    AgentLessonsUnavailable,
  );
  restore();
  configureAgentLessons({ client });
  const store = agentLessonsStore(workspaceId, agentId);
  assert.deepEqual(
    (await store.read()).lessons.map(item => item.id),
    ['abcdefgh0001', 'abcdefgh0002'],
  );
  await store.remove('lesson', 'abcdefgh0001');
  const book = await store.read();
  assert.deepEqual(
    book.lessons.map(item => item.id),
    ['abcdefgh0002'],
  );
  assert.equal(book.suggestions.length, 1);
});

async function changeDuringMove(change: (store: ReturnType<typeof agentLessonsStore>) => Promise<unknown>) {
  const [workspaceId, agentId] = freshAgent();
  await client.write({ scope: keepAgentScope(workspaceId, agentId), path: keepEarlierLessonsPath, text: earlierFile });
  const started = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  configureAgentLessons({
    client: {
      ...client,
      addEntry: async input => {
        started.resolve();
        await resumed.promise;
        return client.addEntry(input);
      },
    },
  });
  const slowRun = agentLessonsStore(workspaceId, agentId).add(lesson('Name the source file.'), {
    run: null,
    at: at(0),
  });
  await started.promise;
  configureAgentLessons({ client });
  const store = agentLessonsStore(workspaceId, agentId);
  await change(store);
  resumed.resolve();
  await slowRun;
  return (await store.read()).lessons.map(item => item.text);
}

test('a lesson removed while another run moves the earlier file stays removed', async () => {
  assert.deepEqual(await changeDuringMove(store => store.remove('lesson', 'abcdefgh0001')), [
    'Name the source file.',
    'Write summaries as short bullet points.',
  ]);
});

test('a lesson edited while another run moves the earlier file keeps the edit', async () => {
  assert.deepEqual(await changeDuringMove(store => store.edit('abcdefgh0001', 'Never change a row on Fridays.')), [
    'Never change a row on Fridays.',
    'Name the source file.',
    'Write summaries as short bullet points.',
  ]);
});

test('a lesson an earlier app version saves during the move is moved too', async () => {
  const [workspaceId, agentId] = freshAgent();
  const scope = keepAgentScope(workspaceId, agentId);
  await client.write({ scope, path: keepEarlierLessonsPath, text: earlierFile });
  const late =
    '## abcdefgh0004\n<!-- lesson {"kind":"correction","run":null,"at":"2026-01-04T00:00:00.000Z"} -->\nCheck the time zone.\n';
  let written = false;
  configureAgentLessons({
    client: {
      ...client,
      delete: async input => {
        if (!written) {
          written = true;
          await client.write({
            scope,
            path: keepEarlierLessonsPath,
            text: `${earlierFile}\n${late}`,
            expectedRevisionId: input.expectedRevisionId,
          });
        }
        return client.delete(input);
      },
    },
  });
  await agentLessonsStore(workspaceId, agentId).remove('lesson', 'abcdefgh0001');
  configureAgentLessons({ client });
  assert.deepEqual(
    (await agentLessonsStore(workspaceId, agentId).read()).lessons.map(item => item.id),
    ['abcdefgh0004', 'abcdefgh0002'],
  );
  assert.equal((await client.read({ scope, path: keepEarlierLessonsPath })).status, 'not_found');
});

test('with an earlier Keep, saved lessons still reach a run and a new one waits', async () => {
  const [workspaceId, agentId] = freshAgent();
  const scope = keepAgentScope(workspaceId, agentId);
  await client.write({ scope, path: keepEarlierLessonsPath, text: earlierFile });
  const missing = async () => ({ status: 'not_found' as const });
  configureAgentLessons({
    client: { ...client, listEntries: missing, addEntry: missing, updateEntry: missing, removeEntries: missing },
  });
  assert.equal((await readAgentLessonsContext(workspaceId, agentId)).length, 2);
  await assert.rejects(
    agentLessonsStore(workspaceId, agentId).add(lesson('Read the table first.'), { run: null, at: at(0) }),
    AgentLessonsUnavailable,
  );
  configureAgentLessons({ client });
  assert.equal((await agentLessonsStore(workspaceId, agentId).read()).lessons.length, 2);
});

test('private agent chats count successful turns, not calls or failed reads', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const { workspace: w } = f;
  await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='legacy' WHERE id=1`);
  const worker = createAgentLessonLearning({ runtime: f.runtime, model: async () => null });
  const skills = createWorkspaceSkills(f.runtime);
  async function turn(statuses: number[], beforeRollout = false) {
    const chat = randomUUID();
    const message = randomUUID();
    const turnId = randomUUID();
    const agent = await savedTaskAgent(f.db, w, f.runtime, w.userId, w.membershipId, [], ['api.request']);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversations')}(id,owner_user_id,owner_membership_id,agent_id) VALUES($1,$2,$3,$4)`,
      [chat, w.userId, w.membershipId, agent.agentId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_messages')}(id,conversation_id,sequence,author_kind,membership_id,created_at)
       VALUES($1,$2,1,'human',$3,CASE WHEN $4 THEN now()-interval '1 day' ELSE now() END)`,
      [message, chat, w.membershipId, beforeRollout],
    );
    const reply = randomUUID();
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_messages')}(id,conversation_id,sequence,author_kind) VALUES($1,$2,2,'assistant')`,
      [reply, chat],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_turns')}(id,conversation_id,source_message_id,accepted_sequence,status,response_message_id) VALUES($1,$2,$3,1,'completed',$4)`,
      [turnId, chat, message, reply],
    );
    for (const status of statuses) {
      const call = randomUUID();
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_api_calls')}(id,membership_id,origin_kind,conversation_id,turn_id,generation,method,redacted_url,host,timeout_ms,status,deadline_at)
         VALUES($1,$2,'chat',$3,$4,0,'GET','https://jsonplaceholder.typicode.com/users?filter=PRIVATE','jsonplaceholder.typicode.com',10000,'sending',now()+interval '10 seconds')`,
        [call, w.membershipId, chat, turnId],
      );
      await f.db.platform.query(
        `UPDATE ${f.table('tf_api_calls')} SET status='sent',response_status=$2,completed_at=now() WHERE id=$1`,
        [call, status],
      );
    }
    await worker.sweep(w.id);
  }
  await turn([200], true);
  await turn([403]);
  await turn([200, 200]);
  assert.equal((await skills.list(w.id, w.userId)).workspace.length, 0);
  await turn([200]);
  await worker.sweep(w.id);
  const { workspace } = await skills.list(w.id, w.userId);
  assert.equal(workspace.length, 1);
  assert.equal(workspace[0].status, 'needs-review');
  assert.doesNotMatch(JSON.stringify(await skills.read(w.id, w.userId, workspace[0].id)), /PRIVATE/);
  const actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
  const id = workspace[0].id;
  const edit = await createSkillTools(f.runtime, memorySkillBytes()).prepareAndActivate(
    w.id,
    actor,
    id,
    {
      expectedVersion: (await skills.read(w.id, actor, id)).management.version,
      definition: { name: 'Updated lookup', description: 'Look up users.', instructions: 'Read the users list.' },
    },
    [],
    `/skills/${id}`,
    randomUUID(),
  );
  assert.equal(edit, null);
});

test(
  'separate successful owner tasks learn one private API draft and reuse only after review',
  { timeout: 60000 },
  async t => {
    const f = await conversationFixture();
    t.after(() => f.close());
    const { workspace: w } = f;
    await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='legacy' WHERE id=1`);
    const tasks = createAgentTasks(f.runtime, undefined, { ownerTyped: true });
    const skills = createWorkspaceSkills(f.runtime);
    const worker = createAgentLessonLearning({ runtime: f.runtime, model: async () => null });
    const prompts = [];
    const engine = createTaskRuntime(
      f.runtime,
      syntheticContinuity(async input => {
        prompts.push(input.prompt);
        return { kind: 'answer', text: 'Done.' };
      }),
    );
    async function run(status: number, text = 'List releases using the Example API.', method = 'GET') {
      const agent = await savedTaskAgent(f.db, w, f.runtime, w.userId, w.membershipId, [], ['api.request']);
      await seedExecution(f.db, w, agent.agentId, [agent.teamId], []);
      const task = await tasks.start(w.id, w.userId, {
        requestId: randomUUID(),
        agentId: agent.agentId,
        text,
      });
      await engine.process(w.id, task.id);
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_agent_tool_calls')} (id,run_id,sequence,call,status,result)
      SELECT $1,run_id,90,$2,'completed',$3 FROM ${f.table('tf_agent_task_runs')} WHERE task_id=$4`,
        [
          randomUUID(),
          JSON.stringify({
            tool: 'api.request',
            method,
            url: 'https://api.example.org/v1/releases?token=PRIVATE',
          }),
          JSON.stringify({ status: 'sent', response: { status } }),
          task.id,
        ],
      );
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_agent_tool_calls')} (id,run_id,sequence,call,status,result)
         SELECT $1,run_id,91,jsonb_set(call,'{method}','"GET"'),status,result
         FROM ${f.table('tf_agent_tool_calls')} WHERE sequence=90 AND run_id IN
         (SELECT run_id FROM ${f.table('tf_agent_task_runs')} WHERE task_id=$2) AND call->>'method'='POST'`,
        [randomUUID(), task.id],
      );
      await f.db.platform.query(
        `UPDATE ${f.table('tf_agent_lesson_jobs')} SET due_at=clock_timestamp() WHERE task_id=$1`,
        [task.id],
      );
      await worker.sweep(w.id);
      return task.id;
    }
    await run(403);
    await run(200, 'Publish and list releases', 'POST');
    await run(200);
    assert.equal((await skills.list(w.id, w.userId)).workspace.length, 0);
    const previous = await run(200);
    assert.equal((await tasks.read(w.id, w.userId, previous)).suggestedSkill, undefined);
    const drafts = (await skills.list(w.id, w.userId)).workspace;
    assert.equal(drafts.length, 1);
    const [draft] = drafts;
    assert.equal(draft.status, 'needs-review');
    const next = await run(200, 'What is the newest Example release?');
    assert.equal((await tasks.read(w.id, w.userId, next)).suggestedSkill.id, draft.id);
    assert.doesNotMatch(prompts.at(-1), /api\.example\.org/);
    const detail = await skills.read(w.id, w.userId, draft.id);
    assert.doesNotMatch(JSON.stringify(detail), /PRIVATE/);
    await skills.review(w.id, w.userId, draft.id, {
      requestId: randomUUID(),
      expectedVersion: detail.management.version,
      revision: draft.revision,
    });
    await run(200);
    assert.match(prompts.at(-1), /GET https:\/\/api\.example\.org\/v1\/releases/);
    assert.equal((await skills.list(w.id, w.userId)).workspace.length, 1);
  },
);

test('saved agents learn safe lessons from finished tasks and use them in later runs', { timeout: 120000 }, async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const { workspace: w } = f;
  const agent = await savedTaskAgent(f.db, w, f.runtime, w.userId, w.membershipId, [], []);
  await seedExecution(f.db, w, agent.agentId, [agent.teamId], []);
  const tasks = createAgentTasks(f.runtime);
  const inputs = [];
  let replies = [{ kind: 'clarify', text: 'Which format should the summary use?' }];
  const engine = createTaskRuntime(
    f.runtime,
    syntheticContinuity(async input => {
      inputs.push(input);
      return replies.shift() ?? { kind: 'answer', text: 'Done.' };
    }),
  );
  const task = await tasks.start(w.id, w.userId, {
    requestId: randomUUID(),
    agentId: agent.agentId,
    text: 'Summarize the Halvorsen account notes.',
  });
  await engine.process(w.id, task.id);
  assert.equal(inputs[0].lessons, undefined, 'An agent without lessons gets none');
  const history = await tasks.history(w.id, w.userId, task.id);
  await tasks.continueTask(w.id, w.userId, task.id, {
    requestId: randomUUID(),
    expectedGeneration: 0,
    expectedSequence: history.messages.at(-1).sequence,
    text: 'Use short bullet points. Halvorsen prefers that.',
  });
  await engine.process(w.id, task.id);
  assert.equal((await tasks.read(w.id, w.userId, task.id)).status, 'completed');

  const { run_id: runId, generation } = (
    await f.db.platform.query(`SELECT run_id, generation FROM ${f.table('tf_agent_task_runs')} WHERE task_id=$1`, [
      task.id,
    ])
  ).rows[0];
  const proposalId = randomUUID(),
    digest = 'd'.repeat(64);
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_agent_task_proposals')} (id,task_id,generation,run_id,request_id,input_digest,digest,actions)
     VALUES ($1,$2,$3,$4,$5,$6,$6,$7)`,
    [proposalId, task.id, generation, runId, randomUUID(), digest, JSON.stringify([{ call: { tool: 'rows.update' } }])],
  );
  for (const sequence of [90, 91])
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_agent_tool_calls')} (id,run_id,sequence,call,status,result) VALUES ($1,$2,$3,$4,'failed',$5)`,
      [
        randomUUID(),
        runId,
        sequence,
        JSON.stringify({ tool: 'rows.list', tableId: randomUUID() }),
        JSON.stringify({ code: 'table-not-found', detail: 'PRIVATE_FAILURE_DETAIL' }),
      ],
    );
  const confirmation = new pg.Client({ connectionString: f.db.login(w, 'confirmation') });
  await confirmation.connect();
  try {
    await confirmation.query(
      `INSERT INTO ${f.table('tf_agent_task_decisions')} (proposal_id,digest,membership_id,decision,reason)
       VALUES ($1,$2,$3,'reject',$4)`,
      [proposalId, digest, w.membershipId, 'Too many rows at once. Ask Halvorsen first.'],
    );
  } finally {
    await confirmation.end();
  }
  const job = (
    await f.db.platform.query(`SELECT agent_id, due_at FROM ${f.table('tf_agent_lesson_jobs')} WHERE task_id=$1`, [
      task.id,
    ])
  ).rows[0];
  assert.equal(job.agent_id, agent.agentId);
  assert.ok(job.due_at, 'Finishing a task or deciding on its proposal makes it due for learning');
  await f.db.platform.query(`UPDATE ${f.table('tf_agent_lesson_jobs')} SET due_at=clock_timestamp()`);

  const requests = [];
  const learning = createAgentLessonLearning({
    runtime: f.runtime,
    model: async request => {
      requests.push(request);
      return JSON.stringify({
        lessons: [
          { kind: 'rejection', text: 'Propose changes to a few rows at a time and ask before larger batches.' },
          { kind: 'tool-failure', text: 'List the tables first instead of guessing a table that may not exist.' },
          { kind: 'correction', text: 'Write summaries as short bullet points.' },
          { kind: 'correction', text: 'Use bullet points when writing for Halvorsen.' },
        ],
        suggestions: [{ area: 'instructions', text: 'Say in the instructions that summaries use bullet points.' }],
      });
    },
  });
  assert.equal(await learning.sweep(w.id), 1);
  assert.equal(requests.length, 1);
  const evidence = JSON.parse(requests[0].user).evidence;
  assert.deepEqual(
    evidence.map(item => item.kind),
    ['rejection', 'tool-failure', 'follow-up'],
  );
  assert.equal(evidence[0].reason, 'Too many rows at once. Ask Halvorsen first.');
  assert.deepEqual(evidence[1], { kind: 'tool-failure', tool: 'rows.list', failures: 2, codes: ['table-not-found'] });
  assert.doesNotMatch(requests[0].user, /PRIVATE_FAILURE_DETAIL/);

  const book = await agentLessonsStore(w.id, agent.agentId).read();
  assert.deepEqual(book.lessons.map(lesson => lesson.text).sort(), [
    'List the tables first instead of guessing a table that may not exist.',
    'Propose changes to a few rows at a time and ask before larger batches.',
    'Write summaries as short bullet points.',
  ]);
  assert.ok(book.lessons.every(lesson => lesson.run === runId));
  assert.equal(book.suggestions.length, 1);
  assert.doesNotMatch(JSON.stringify(book), /Halvorsen/, 'A lesson that names data from the run is dropped');

  await t.test('evidence is learned once', async () => {
    await f.db.platform.query(`UPDATE ${f.table('tf_agent_lesson_jobs')} SET due_at=clock_timestamp()`);
    assert.equal(await learning.sweep(w.id), 1);
    assert.equal(requests.length, 1, 'No new evidence means no model call');
    assert.equal(await learning.sweep(w.id), 0);
  });

  await t.test('the next run of the agent receives its lessons', async () => {
    const next = await tasks.start(w.id, w.userId, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      text: 'Summarize the notes again.',
    });
    await engine.process(w.id, next.id);
    assert.ok(inputs.at(-1).lessons.some(lesson => lesson.text === 'Write summaries as short bullet points.'));
  });

  await t.test('people who can edit the agent manage its lessons; others cannot see them', async () => {
    const lessons = createAgentLessons(f.runtime);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_agent_person_grants')} (agent_id,membership_id,permission) VALUES ($1,$2,'edit')`,
      [agent.agentId, w.membershipId],
    );
    const view = await lessons.read(w.id, w.userId, agent.agentId);
    assert.equal(view.lessons.length, 3);
    assert.equal(JSON.stringify(view).includes(runId), false, 'Source runs stay internal');
    const target = view.lessons.find(lesson => lesson.text === 'Write summaries as short bullet points.');
    await assert.rejects(
      lessons.edit(w.id, w.userId, agent.agentId, target.id, { text: 'Email ops@example.com first.' }),
      error => error instanceof AgentLessonError && error.code === 'lesson-private',
    );
    const edited = await lessons.edit(w.id, w.userId, agent.agentId, target.id, {
      text: 'Write summaries as at most five bullet points.',
    });
    assert.ok(edited.lessons.some(lesson => lesson.text === 'Write summaries as at most five bullet points.'));
    const removed = await lessons.remove(w.id, w.userId, agent.agentId, target.id);
    assert.equal(removed.lessons.length, 2);
    const dismissed = await lessons.dismiss(w.id, w.userId, agent.agentId, view.suggestions[0].id);
    assert.equal(dismissed.suggestions.length, 0);

    const outsider = { user: randomUUID(), id: randomUUID() };
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      outsider.id,
      outsider.user,
    ]);
    await assert.rejects(
      lessons.read(w.id, outsider.user, agent.agentId),
      error => error instanceof AgentLessonError && error.code === 'not-found',
    );
    const cleared = await lessons.clear(w.id, w.userId, agent.agentId);
    assert.deepEqual([cleared.lessons, cleared.suggestions], [[], []]);
  });
});

test('a finished task saves its owner’s business facts to their Knowledge', { timeout: 120000 }, async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const { workspace: w } = f;
  const agent = await savedTaskAgent(f.db, w, f.runtime, w.userId, w.membershipId, [], []);
  await seedExecution(f.db, w, agent.agentId, [agent.teamId], []);
  const tasks = createAgentTasks(f.runtime, undefined, { ownerTyped: true });
  const engine = createTaskRuntime(
    f.runtime,
    syntheticContinuity(async () => ({ kind: 'answer', text: 'Done. Enterprise costs 999 dollars.' })),
  );
  const task = await tasks.start(w.id, w.userId, {
    requestId: randomUUID(),
    agentId: agent.agentId,
    text: 'Draft the renewal email. Our Pro plan costs 49 dollars per seat each month.',
  });
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_agent_task_messages')} (task_id,sequence,generation,role,text,sources) VALUES ($1,1,$2,'owner',$3,'[]')`,
    [task.id, task.generation, 'New comment on the row from another member: our Starter plan is free.'],
  );
  await engine.process(w.id, task.id);
  assert.equal((await tasks.read(w.id, w.userId, task.id)).status, 'completed');
  await f.db.platform.query(`UPDATE ${f.table('tf_agent_lesson_jobs')} SET due_at=clock_timestamp()`);

  const unavailable = async () => {
    throw new Error('no file bytes');
  };
  const files = createFiles(f.runtime, { read: unavailable, putIfAbsent: unavailable, remove: unavailable });
  const knowledge = createLocalKnowledge({ runtime: f.runtime, files });
  const requests = [];
  const learning = createAgentLessonLearning({
    runtime: f.runtime,
    learned: createLearnedKnowledge({ runtime: f.runtime, files }),
    model: async request => {
      requests.push(request);
      if (request.system !== learnedKnowledgePrompt) return JSON.stringify({ lessons: [], suggestions: [] });
      const { memberMessages } = JSON.parse(request.user);
      assert.deepEqual(
        memberMessages.map(message => message.text),
        ['Draft the renewal email. Our Pro plan costs 49 dollars per seat each month.'],
        'only words the owner typed are read, not text the server wrote for them',
      );
      return JSON.stringify({
        entries: [
          {
            title: 'Pro plan pricing',
            text: 'Pro costs 49 dollars per seat a month.',
            messageId: memberMessages[0].id,
            quote: 'Pro plan costs 49',
          },
          {
            title: 'Enterprise pricing',
            text: 'Enterprise costs 999 dollars.',
            messageId: memberMessages[0].id,
            quote: 'Enterprise costs 999',
          },
        ],
      });
    },
  });
  assert.equal(await learning.sweep(w.id), 1);
  const facts = requests.filter(request => request.system === learnedKnowledgePrompt);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].outputTokens, 2048);
  const { run_id: runId } = (
    await f.db.platform.query(`SELECT run_id FROM ${f.table('tf_agent_task_runs')} WHERE task_id=$1`, [task.id])
  ).rows[0];
  const { items } = await knowledge.list(w.id, w.userId, { filter: 'learned' });
  assert.deepEqual(
    items.map(item => [item.title, item.learned.from, item.learned.sourceId, item.learned.runId]),
    [['Pro plan pricing', 'task', task.id, runId]],
    'a fact only the agent said is not saved',
  );

  await f.db.platform.query(`UPDATE ${f.table('tf_agent_lesson_jobs')} SET due_at=clock_timestamp()`);
  assert.equal(await learning.sweep(w.id), 1);
  assert.equal(
    requests.filter(request => request.system === learnedKnowledgePrompt).length,
    1,
    'the owner’s messages are read once',
  );
});
