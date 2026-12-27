import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createAttachments } from '../../src/attachments.ts';
import { createConversations } from '../../src/index.ts';
import { configureKeepPersonalMemory, createPersonalMemoryService } from '../../src/personal-memory.ts';
import { createReplyLessons, parseLearnedRule, swapMemoryLine } from '../../src/reply-lessons.ts';
import { createConversationExecutor } from '../../src/runtime.ts';
import { fakeKeep } from '../fake-keep.ts';
import { conversationFixture, olderRuntime } from '../fixture.ts';

const celsius = {
  rule: 'Prefers temperatures in Celsius unless asked.',
  scope: 'all',
  summary: 'temperatures in Celsius',
  replaces: null,
};
const poems = {
  rule: 'Does not want political poems unless asked.',
  scope: 'all',
  summary: 'no political poems',
  replaces: null,
};

async function setup(t) {
  const f = await conversationFixture();
  const keep = fakeKeep();
  const reset = configureKeepPersonalMemory({ client: keep.client });
  t.after(async () => {
    reset();
    await f.close();
  });
  const w = f.workspace;
  const jobs = [];
  const store = createConversations(f.runtime, undefined, { learnFromRating: work => jobs.push(work) });
  const memory = createPersonalMemoryService(f.runtime);
  const lessons = createReplyLessons(f.runtime);
  const other = { id: randomUUID(), user: randomUUID() };
  await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
    other.id,
    other.user,
  ]);
  const send = async (chatId, parts, answer) => {
    const messageId = randomUUID();
    const sent = await store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId,
      parts,
    });
    await createConversationExecutor(f.runtime, async () => ({ text: answer, sources: [] })).process({
      workspaceId: w.id,
      conversationId: chatId,
      turnId: sent.turnId,
      generation: 0,
    });
    return (await store.history(w.id, w.userId, chatId)).messages.filter(({ author }) => author === 'assistant').at(-1)
      .id;
  };
  const say = (chatId, text, answer = 'It is 68°F.') => send(chatId, [{ kind: 'text', text }], answer);
  const chat = async (text = 'What is the weather?', answer) => {
    const chatId = randomUUID();
    await store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    return { chatId, reply: await say(chatId, text, answer) };
  };
  const rate = ({ chatId, reply }, rating) => store.rate(w.id, w.userId, chatId, reply, { rating });
  const undo = ({ chatId, reply }, user = w.userId) => store.forgetLesson(w.id, user, chatId, reply);
  const prepare = work => lessons.prepare(work, async () => ['claude-haiku']);
  const learn = async (work, rule) => {
    const prepared = await prepare(work);
    if (prepared) await lessons.apply(work, rule);
    return prepared && JSON.parse(prepared.input);
  };
  const lesson = async ({ chatId, reply }) =>
    (await store.ratings(w.id, w.userId, chatId)).ratings.find(({ messageId }) => messageId === reply)?.lesson;
  const file = async (path = '/profile.md') => {
    try {
      return (await memory.readFile(w.id, w.userId, { path })).content.trim();
    } catch {
      return null;
    }
  };
  const save = async content => {
    const { revision } = await memory.read(w.id, w.userId);
    await memory.save(w.id, w.userId, { content, expectedRevision: revision });
  };
  return {
    f,
    w,
    memory,
    keep,
    jobs,
    store,
    lessons,
    other,
    send,
    say,
    chat,
    rate,
    undo,
    prepare,
    learn,
    lesson,
    file,
    save,
  };
}

test('a model answer that is not one safe rule is refused', () => {
  for (const text of [
    'Prefers Celsius',
    '{"rule":"Prefers Celsius"}',
    JSON.stringify({ ...celsius, extra: true }),
    JSON.stringify({ ...celsius, rule: '' }),
    JSON.stringify({ ...celsius, rule: '- ' }),
    JSON.stringify({ ...celsius, rule: 'One.\nTwo.' }),
    JSON.stringify({ ...celsius, rule: 'x'.repeat(301) }),
    JSON.stringify({ ...celsius, summary: null }),
    JSON.stringify({ ...celsius, scope: 'workspace' }),
  ])
    assert.throws(() => parseLearnedRule(text), { name: 'ReplyLessonInvalid' }, text);
  assert.deepEqual(parseLearnedRule(`The reply {used} Fahrenheit.\n\n${JSON.stringify(celsius)}`), celsius);
  assert.equal(parseLearnedRule('{"rule":null,"scope":"all","summary":null,"replaces":null}'), null);
  assert.deepEqual(parseLearnedRule(`\`\`\`json\n${JSON.stringify(celsius)}\n\`\`\``), celsius);
});

test('a memory line is only swapped when exactly one whole line matches', () => {
  const text = '# Me\n- Use Fahrenheit.\n- Be brief.';
  assert.equal(swapMemoryLine(text, 'Use Fahrenheit.', '- Use Celsius.'), '# Me\n- Use Celsius.\n- Be brief.');
  assert.equal(swapMemoryLine(text, 'Use Fahrenheit', '- Use Celsius.'), undefined);
  assert.equal(swapMemoryLine(`${text}\n- Be brief.`, 'Be brief.', null), undefined);
  assert.equal(swapMemoryLine(text, null, '- Be brief.'), undefined);
  assert.equal(swapMemoryLine(text, 'Be brief.', null), '# Me\n- Use Fahrenheit.');
  assert.equal(swapMemoryLine('', null, '- Use Celsius.'), '- Use Celsius.');
});

test('a rating teaches one rule, and undo puts memory back exactly', { timeout: 60000 }, async t => {
  const { jobs, chat, rate, undo, learn, lesson, file, save, say, lessons, w, other } = await setup(t);
  await save('- Use Fahrenheit.\n- Be brief.');
  const first = await chat();
  await rate(first, 'down');
  await rate(first, 'down');
  assert.equal(jobs.length, 1);
  assert.deepEqual(await lesson(first), { status: 'pending', summary: null });
  const input = await learn(jobs[0], { ...celsius, replaces: '- Use Fahrenheit.' });
  assert.equal(input.question, 'What is the weather?');
  assert.equal(input.reply, 'It is 68°F.');
  assert.equal(input.followUp, null);
  assert.deepEqual(input.savedRules, ['Use Fahrenheit.', 'Be brief.']);
  assert.deepEqual(await lesson(first), { status: 'learned', summary: celsius.summary });
  assert.equal(await file(), `- ${celsius.rule}\n- Be brief.`);
  await lessons.apply(jobs[0], celsius);
  assert.equal(await file(), `- ${celsius.rule}\n- Be brief.`);

  await assert.rejects(undo(first, other.user), /Resource not found/);
  await assert.rejects(undo({ ...first, reply: randomUUID() }), /Resource not found/);
  await undo(first);
  await undo(first);
  assert.equal(await file(), '- Use Fahrenheit.\n- Be brief.');
  assert.equal((await lesson(first)).status, 'undone');
  await say(first.chatId, 'Show me in celsius');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].workspaceId, w.id);
});

test('the message after a thumbs down sharpens the same rule once', { timeout: 60000 }, async t => {
  const { jobs, chat, rate, learn, lesson, file, say } = await setup(t);
  const first = await chat();
  await rate(first, 'down');
  await learn(jobs[0], poems);
  await say(first.chatId, 'Show me in celsius', '20°C');
  assert.equal(jobs.length, 2);
  assert.deepEqual(await lesson(first), { status: 'pending', summary: poems.summary });
  const input = await learn(jobs[1], celsius);
  assert.equal(input.followUp, 'Show me in celsius');
  assert.equal(input.earlierRule, poems.rule);
  assert.deepEqual(input.savedRules, []);
  assert.equal(await file(), `- ${celsius.rule}`);
  await say(first.chatId, 'Thanks');
  assert.equal(jobs.length, 2);

  const liked = await chat();
  await rate(liked, 'up');
  await say(liked.chatId, 'And tomorrow?');
  assert.equal(jobs.length, 3);
});

test('a file sent before the correction does not use up the follow-up', { timeout: 60000 }, async t => {
  const { f, w, jobs, chat, rate, learn, lesson, send, say } = await setup(t);
  const objects = new Map();
  const attachments = createAttachments(f.runtime, {
    putIfAbsent: async (key, body) => void objects.set(key, Buffer.from(body)),
    read: async key => objects.get(key),
    remove: async key => void objects.delete(key),
  });
  const first = await chat();
  await rate(first, 'down');
  const body = Buffer.from('Paris');
  const attachmentId = randomUUID();
  await attachments.reserve(w.id, w.userId, first.chatId, attachmentId, {
    filename: 'city.txt',
    mediaType: 'text/plain',
    size: body.length,
    sha256: createHash('sha256').update(body).digest('hex'),
  });
  await attachments.upload(w.id, w.userId, first.chatId, attachmentId, body);
  await send(first.chatId, [{ kind: 'attachment', attachmentId }], 'Got it.');
  assert.equal(jobs.length, 1);
  await say(first.chatId, 'Show me in celsius', '20°C');
  assert.equal(jobs.length, 2);
  const input = await learn(jobs[1], celsius);
  assert.equal(input.followUp, 'Show me in celsius');
  assert.equal((await lesson(first)).status, 'learned');
});

test('changing or removing a rating takes its rule back, even mid-job', { timeout: 60000 }, async t => {
  const { jobs, chat, rate, learn, lessons, lesson, file, prepare } = await setup(t);
  const first = await chat();
  await rate(first, 'down');
  assert.ok(await prepare(jobs[0]));
  await rate(first, 'up');
  await lessons.apply(jobs[0], celsius);
  assert.ok(!(await file()));
  assert.equal(await prepare(jobs[0]), null);
  await learn(jobs[1], poems);
  assert.equal(await file(), `- ${poems.rule}`);
  await rate(first, 'down');
  assert.ok(!(await file()));
  await learn(jobs[2], celsius);
  await rate(first, null);
  assert.ok(!(await file()));
  assert.equal(await lesson(first), undefined);

  await rate(first, 'up');
  await learn(jobs[3], null);
  assert.deepEqual(await lesson(first), { status: 'nothing', summary: null });
  assert.ok(!(await file()));
});

test('undo leaves a line the member has since edited', { timeout: 60000 }, async t => {
  const { jobs, chat, rate, undo, learn, lesson, file, save } = await setup(t);
  const first = await chat();
  await rate(first, 'down');
  await learn(jobs[0], celsius);
  await save('- Celsius, always.');
  await assert.rejects(undo(first), error => error.message === 'lesson-changed' || error.code === 'lesson-changed');
  assert.equal(await file(), '- Celsius, always.');
  assert.equal((await lesson(first)).status, 'learned');
});

test('a failed or stuck lesson can be tried again', { timeout: 60000 }, async t => {
  const { f, jobs, chat, rate, learn, lessons, lesson, file, keep } = await setup(t);
  const first = await chat();
  await rate(first, 'down');
  await lessons.fail(jobs[0]);
  assert.deepEqual(await lesson(first), { status: 'failed', summary: null });
  await rate(first, 'down');
  assert.equal(jobs.length, 2);
  await f.db.platform.query(
    `UPDATE ${f.table('tf_reply_lessons')} SET updated_at=clock_timestamp()-interval '10 minutes'`,
  );
  assert.equal((await lesson(first)).status, 'failed');
  await rate(first, 'down');
  assert.equal(jobs.length, 3);
  assert.equal(await learn(jobs[1], poems), null);

  keep.client.failWrite = { status: 'rejected', code: 'limit_exceeded' };
  await assert.rejects(learn(jobs[2], celsius));
  assert.ok(!(await file()));
  assert.deepEqual(await lesson(first), { status: 'pending', summary: null });
  await learn(jobs[2], celsius);
  assert.equal(await file(), `- ${celsius.rule}`);
  assert.equal((await lesson(first)).status, 'learned');
});

test('an agent rule is kept with that agent only', { timeout: 60000 }, async t => {
  const { f, w, jobs, chat, rate, undo, learn, file, memory } = await setup(t);
  const agentId = randomUUID();
  const revision = 'a'.repeat(64);
  const run = (sql, values) => f.db.platform.query(sql, values);
  const team = (await run(`SELECT id FROM ${f.table('tf_teams')} LIMIT 1`)).rows[0].id;
  await run(`INSERT INTO ${f.table('tf_agents')} (id,owning_team_id,display_name) VALUES ($1,$2,'Poet')`, [
    agentId,
    team,
  ]);
  await run(`INSERT INTO ${f.table('tf_agent_definitions')} (agent_id,revision,definition) VALUES ($1,$2,$3)`, [
    agentId,
    revision,
    JSON.stringify({ name: 'Poet' }),
  ]);
  await run(
    `INSERT INTO ${f.table('tf_agent_activations')} (id,agent_id,definition_revision,scope) VALUES ($1,$2,$3,'[]')`,
    [randomUUID(), agentId, revision],
  );
  const first = await chat('Write a poem', 'Vote!');
  const plain = await chat('Write a poem', 'Vote!');
  await run(`UPDATE ${f.table('tf_conversations')} SET agent_id=$2 WHERE id=$1`, [first.chatId, agentId]);
  await rate(first, 'down');
  const input = await learn(jobs[0], { ...poems, scope: 'agent' });
  assert.equal(input.agent, 'Poet');
  const path = `/agents/${agentId}.md`;
  assert.equal(await file(path), `- ${poems.rule}`);
  const { revisionId, content } = await memory.readFile(w.id, w.userId, { path });
  await memory.saveFile(w.id, w.userId, { path, content: `${content}\n- Rhymes.`, expectedRevisionId: revisionId });
  assert.equal(await file(path), `- ${poems.rule}\n- Rhymes.`);
  await assert.rejects(
    memory.saveFile(w.id, w.userId, {
      path: `/agents/${randomUUID()}.md`,
      content: '- Rhymes.',
      expectedRevisionId: null,
    }),
    { name: 'PersonalMemoryRejected' },
  );
  assert.ok(!(await file()));

  await rate(plain, 'down');
  const general = await learn(jobs[1], { ...celsius, scope: 'agent' });
  assert.equal(general.agent, null);
  assert.deepEqual(general.savedRules, []);
  assert.equal(await file(), `- ${celsius.rule}`);
  await undo(first);
  assert.equal(await file(path), '- Rhymes.');
  assert.equal(w.id, jobs[0].workspaceId);
});

test('shared chats, erased chats and older workspaces never keep a lesson', { timeout: 60000 }, async t => {
  const { f, w, jobs, chat, rate, learn, lesson, file, other } = await setup(t);
  const erased = await chat();
  await rate(erased, 'down');
  await learn(jobs[0], celsius);
  await f.db.platform.query(`UPDATE ${f.table('tf_conversations')} SET erased_at=clock_timestamp() WHERE id=$1`, [
    erased.chatId,
  ]);
  assert.equal((await f.db.platform.query(`SELECT 1 FROM ${f.table('tf_reply_lessons')}`)).rowCount, 0);
  assert.equal(await file(), `- ${celsius.rule}`);

  const moved = await chat();
  await rate(moved, 'down');
  assert.equal(await learn({ ...jobs[1], membershipId: other.id }, poems), null);

  const older = olderRuntime(f.runtime, 199);
  const before = createConversations(older, undefined, { learnFromRating: work => jobs.push(work) });
  const plain = await chat();
  await before.rate(w.id, w.userId, plain.chatId, plain.reply, { rating: 'down' });
  assert.deepEqual((await before.ratings(w.id, w.userId, plain.chatId)).ratings, [
    { messageId: plain.reply, rating: 'down', lesson: null },
  ]);
  assert.equal(jobs.length, 2);
  assert.equal(await lesson(plain), null);
});

test('a rating in a project chat is saved without a lesson', { timeout: 60000 }, async t => {
  const { f, w, jobs, chat, rate, lesson } = await setup(t);
  const { createProjects } = await import('../../src/projects.ts');
  const projectId = randomUUID();
  await createProjects(f.runtime).create(w.id, w.userId, { id: projectId, name: 'Shared work' });
  const first = await chat();
  await f.db.platform.query(`UPDATE ${f.table('tf_conversations')} SET project_id=$2 WHERE id=$1`, [
    first.chatId,
    projectId,
  ]);
  await rate(first, 'down');
  assert.equal(jobs.length, 0);
  assert.equal(await lesson(first), null);
});
