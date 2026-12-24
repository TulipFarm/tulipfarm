import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied, remoteSourceCheckLimits } from '@tulipfarm/access';
import { parseToolCall, discoverTools } from '@tulipfarm/agents/tools';
import { reviewSkillDraft, skillDraftImports } from '../../../packages/agents/test/skill-draft-fixture.ts';
import { requireDraftSources } from '../../../packages/agents/src/draft-sources.ts';
import { requireTableSources } from '@tulipfarm/agents/table-sources';
import { requireResultSources } from '@tulipfarm/conversations/source-access';
import { recordConversationResultProvenance } from '@tulipfarm/conversations/provenance';
import { githubChatFixture } from './github-read-fixture.ts';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';

const call = {
  tool: 'github.personal.read',
  operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
};
test('ordinary worker requires human selection, persists provenance, isolates switched context and stops revoked reads', async t => {
  const f = await githubChatFixture();
  t.after(() => f.close());
  const first = await f.connect(123),
    second = await f.connect(456),
    chatId = await f.chat();
  f.decide([call], 'No account yet.');
  const missing = await f.send(chatId);
  assert.equal(missing.status, 'completed');
  assert.equal(f.providerCalls.length, 0);
  assert.deepEqual(await f.reads.selection(f.one.id, f.member.userId, chatId), {
    accountId: null,
    generation: null,
    version: 0,
  });
  await f.reads.select(f.one.id, f.member.userId, chatId, { accountId: first, expectedVersion: 0 });
  f.decide([call]);
  const kept = f.modelRequests.length;
  const read = await f.send(chatId);
  assert.equal(read.status, 'completed');
  assert.equal(JSON.stringify(f.modelRequests[kept]).includes('No account yet.'), true);
  assert.equal(f.providerCalls.length, 1);
  const sources = (
    await f.db.platform.query(`SELECT sources FROM ${f.table('tf_conversation_results')} WHERE turn_id=$1`, [
      read.turnId,
    ])
  ).rows[0].sources;
  const source = sources.find(source => source.kind === 'github-personal');
  assert.deepEqual(source, {
    kind: 'github-personal',
    accountId: first,
    generation: 1,
    membershipId: f.member.membershipId,
    conversationId: chatId,
    selectionVersion: 1,
    proof: source.proof,
  });
  assert.deepEqual(source.proof.operation, call.operation);
  assert.equal(source.proof.transport, 'rest');
  assert.match(
    JSON.stringify(await f.store.history(f.one.id, f.member.userId, chatId)),
    /selected GitHub account returned/,
  );
  const actor = { kind: 'human', ...f.member };
  const check = action => f.runtime.transaction(f.one.id, commonCompatibility, action);
  await check(tx => requireDraftSources(tx, actor, [source]));
  await assert.rejects(
    check(tx => requireTableSources(tx, actor, [source])),
    AccessDenied,
  );
  await assert.rejects(check(tx => requireDraftSources(tx, actor, [source], new Set(), randomUUID())));
  await assert.rejects(check(tx => requireDraftSources(tx, actor, [source], new Set(), undefined, true)));
  await assert.rejects(check(tx => requireResultSources(tx, actor, chatId, sources)));
  await assert.rejects(check(tx => recordConversationResultProvenance(tx, read.turnId)));
  await assert.rejects(f.reads.select(f.one.id, f.one.userId, chatId, { accountId: first, expectedVersion: 1 }));
  await f.reads.select(f.one.id, f.member.userId, chatId, { accountId: second, expectedVersion: 1 });
  const hidden = await f.store.history(f.one.id, f.member.userId, chatId);
  assert.match(JSON.stringify(hidden), /reply is unavailable/);
  f.decide([call], 'Second account result.');
  const before = f.modelRequests.length;
  const switched = await f.send(chatId, 'Read with second account.');
  assert.equal(switched.status, 'completed');
  assert.equal(JSON.stringify(f.modelRequests[before]).includes('selected GitHub account returned'), false);
  assert.equal(JSON.stringify(f.modelRequests[before]).includes('No account yet.'), false);
  const nextSources = (
    await f.db.platform.query(`SELECT sources FROM ${f.table('tf_conversation_results')} WHERE turn_id=$1`, [
      switched.turnId,
    ])
  ).rows[0].sources;
  assert.equal(nextSources.find(source => source.kind === 'github-personal').accountId, second);
  await f.service.disconnect(f.one.id, f.member.userId, second);
  assert.match(JSON.stringify(await f.store.history(f.one.id, f.member.userId, chatId)), /reply is unavailable/);
  const count = f.providerCalls.length,
    models = f.modelRequests.length;
  f.decide([call]);
  await f.send(chatId);
  assert.equal(f.providerCalls.length, count);
  const revoked = JSON.stringify(f.modelRequests.slice(models));
  assert.match(revoked, /access-denied/);
  assert.doesNotMatch(revoked, /Private account content|Second account result|selected GitHub account returned/);
  assert.equal(JSON.stringify(f.modelRequests).includes('synthetic-access-token'), false);
  assert.throws(() => parseToolCall({ ...call, accountId: first }, { kind: 'chat' }));
  assert.throws(() => parseToolCall(call, { kind: 'agent', tools: [] }), AccessDenied);
  assert.deepEqual(parseToolCall(call, { kind: 'agent', tools: ['github.personal.read'] }), call);
  assert.deepEqual(
    discoverTools({ kind: 'agent', tools: ['github.personal.read'] }).map(({ name }) => name),
    ['github.personal.read'],
  );
});
test('derived drafts lose visibility and save authority on disconnect; provider 401 invalidates credentials', async t => {
  const f = await githubChatFixture();
  t.after(() => f.close());
  const accountId = await f.connect(),
    chatId = await f.chat();
  await f.reads.select(f.one.id, f.member.userId, chatId, { accountId, expectedVersion: 0 });
  f.decide([
    call,
    {
      tool: 'skills.draft',
      skillId: 'new',
      input: {
        expectedVersion: 0,
        definition: {
          name: 'Private skill',
          description: 'Use authorized private account content.',
          instructions: 'Private account content',
        },
      },
    },
  ]);
  const result = await f.send(chatId);
  assert.equal(result.status, 'completed');
  const { id } = (await f.db.platform.query(`SELECT id FROM ${f.table('tf_skill_imports')}`)).rows[0];
  const actor = { kind: 'human' as const, ...f.member };
  const imports = skillDraftImports(f.runtime, f.bytes);
  const decision = await reviewSkillDraft(imports, f.one.id, actor, id);
  assert.match(JSON.stringify(await imports.read(f.one.id, actor, id)), /Use authorized private account content/);
  await f.service.disconnect(f.one.id, f.member.userId, accountId);
  await assert.rejects(imports.read(f.one.id, actor, id), AccessDenied);
  await assert.rejects(imports.approve(f.one.id, f.member.userId, id, decision), AccessDenied);
  assert.equal((await f.db.platform.query(`SELECT 1 FROM ${f.table('tf_skill_import_decisions')}`)).rowCount, 0);
  const rejected = await f.connect(456),
    otherChat = await f.chat();
  await f.reads.select(f.one.id, f.member.userId, otherChat, { accountId: rejected, expectedVersion: 0 });
  f.setProvider(async () => Response.json({ message: 'Bad credentials' }, { status: 401 }));
  f.decide([call]);
  await f.send(otherChat);
  assert.equal((await f.service.status(f.one.id, f.member.userId, rejected)).state, 'reconnect-required');
  const count = f.providerCalls.length;
  f.decide([call]);
  await f.send(otherChat);
  assert.equal(f.providerCalls.length, count);
});

test('one active account is used without asking; several accounts make the model show the picker', async t => {
  const f = await githubChatFixture();
  t.after(() => f.close());
  const accountId = await f.connect(123),
    chatId = await f.chat();
  f.decide([call]);
  assert.equal((await f.send(chatId)).status, 'completed');
  assert.ok(f.providerCalls.length > 0);
  assert.deepEqual(await f.reads.selection(f.one.id, f.member.userId, chatId), {
    accountId,
    generation: 1,
    version: 1,
  });
  f.decide([{ tool: 'github.personal.account' }]);
  assert.equal((await f.send(chatId)).status, 'completed');
  assert.match(
    JSON.stringify(f.modelRequests.at(-1)),
    /already selected for this chat/,
    'The picker tool reports the selected account instead of asking again',
  );
  await f.connect(456);
  const otherChat = await f.chat(),
    calls = f.providerCalls.length;
  f.decide([call, { tool: 'github.personal.account' }], 'Pick an account.');
  const asked = await f.send(otherChat);
  assert.equal(asked.status, 'completed');
  assert.equal(f.providerCalls.length, calls);
  assert.deepEqual(await f.reads.selection(f.one.id, f.member.userId, otherChat), {
    accountId: null,
    generation: null,
    version: 0,
  });
  const tools = (
    await f.db.platform.query(`SELECT tool,status FROM ${f.table('tf_conversation_tool_calls')} WHERE turn_id=$1`, [
      asked.turnId,
    ])
  ).rows;
  assert.deepEqual(tools.map(row => `${row.tool}:${row.status}`).sort(), [
    'github.personal.account:completed',
    'github.personal.read:completed',
  ]);
  assert.match(JSON.stringify(f.modelRequests.at(-1)), /github\.personal\.account/);
});
test('a chat stops reading through an account turned off for chats and moves to the only one left on', async t => {
  const f = await githubChatFixture();
  t.after(() => f.close());
  const first = await f.connect(123),
    second = await f.connect(456),
    chatId = await f.chat();
  await f.reads.select(f.one.id, f.member.userId, chatId, { accountId: first, expectedVersion: 0 });
  await f.service.setUses(f.one.id, f.member.userId, first, { chat: false });
  f.decide([call]);
  assert.equal((await f.send(chatId)).status, 'completed');
  assert.ok(f.providerCalls.length > 0);
  assert.deepEqual(await f.reads.selection(f.one.id, f.member.userId, chatId), {
    accountId: second,
    generation: 1,
    version: 2,
  });

  await f.service.setUses(f.one.id, f.member.userId, second, { chat: false });
  const calls = f.providerCalls.length;
  f.decide([call], 'Select an account.');
  assert.equal((await f.send(chatId)).status, 'completed');
  assert.equal(f.providerCalls.length, calls);
});
test('the chat lists the selected account repositories and withholds a search page once its fresh read expires', async t => {
  const f = await githubChatFixture();
  t.after(() => f.close());
  await f.connect(123);
  const chatId = await f.chat();
  const repository = name => ({
    url: `https://api.github.com/repos/octocat/${name}`,
    html_url: `https://github.com/octocat/${name}`,
    full_name: `octocat/${name}`,
    name,
    owner: { login: 'octocat' },
    private: true,
    fork: false,
  });
  f.setProvider(async url => {
    const { pathname } = new URL(url);
    if (pathname === '/user/repos') return Response.json([repository('private')]);
    if (pathname === '/search/repositories')
      return Response.json({
        total_count: 2,
        incomplete_results: false,
        items: [repository('private'), repository('elsewhere')],
      });
    if (pathname === '/repos/octocat/elsewhere') return Response.json({}, { status: 403 });
    return Response.json(repository(pathname.split('/').at(-1)));
  });
  f.decide([{ tool: 'github.personal.read', operation: { kind: 'repository.list' } }], 'Listed.');
  assert.equal((await f.send(chatId, 'List my repositories.')).status, 'completed');
  assert.ok(f.providerCalls.some(call => new URL(call.url).pathname === '/user/repos'));
  assert.equal(
    f.providerCalls.some(call => new URL(call.url).pathname === '/search/repositories'),
    false,
  );
  assert.match(JSON.stringify(f.modelRequests.at(-1)), /octocat\/private/);
  const search = { tool: 'github.personal.read', operation: { kind: 'repository.search', query: 'stars:>1' } };
  f.decide([search], 'Found.');
  assert.equal((await f.send(chatId, 'Search repositories.')).status, 'completed');
  assert.match(JSON.stringify(f.modelRequests.at(-1)), /octocat\/elsewhere/);
  const reuse = remoteSourceCheckLimits.reuseMilliseconds;
  t.after(() => {
    remoteSourceCheckLimits.reuseMilliseconds = reuse;
  });
  remoteSourceCheckLimits.reuseMilliseconds = 0;
  const expiredChat = await f.chat();
  f.decide([search], 'Withheld.');
  assert.equal((await f.send(expiredChat, 'Search repositories.')).status, 'completed');
  const reply = JSON.stringify(f.modelRequests.at(-1));
  assert.match(reply, /source-access-revoked/);
  assert.match(reply, /repository\.list/);
  assert.equal(reply.includes('octocat/elsewhere'), false);
});

test('a reply keeps reading GitHub when its source checks expire during a call', async t => {
  const f = await githubChatFixture();
  t.after(() => f.close());
  const accountId = await f.connect(),
    chatId = await f.chat();
  await f.reads.select(f.one.id, f.member.userId, chatId, { accountId, expectedVersion: 0 });
  const reuse = remoteSourceCheckLimits.reuseMilliseconds;
  t.after(() => {
    remoteSourceCheckLimits.reuseMilliseconds = reuse;
  });
  remoteSourceCheckLimits.reuseMilliseconds = 500;
  const now = Date.now.bind(Date);
  let elapsed = 0;
  t.mock.method(Date, 'now', () => now() + elapsed);
  f.setProvider(async () => {
    elapsed += 501;
    return Response.json({ name: 'private-repository', description: 'Private account content' });
  });
  f.decide([call, call, call]);
  const sent = await f.send(chatId);
  assert.equal(sent.status, 'completed');
  const history = await f.store.history(f.one.id, f.member.userId, chatId);
  assert.deepEqual(
    history.messages[0].tools.map(({ tool, status }) => [tool, status]),
    Array.from({ length: 3 }, () => ['github.personal.read', 'completed']),
  );
  const outputs = (
    await f.db.platform.query(
      `SELECT s.output FROM ${f.table('tf_conversation_tool_calls')} c JOIN ${f.table('tf_conversation_execution_steps')} s ON s.call_id=c.id WHERE c.conversation_id=$1`,
      [chatId],
    )
  ).rows;
  assert.equal(outputs.length, 3);
  for (const { output } of outputs) assert.match(JSON.stringify(output), /Private account content/);
});
