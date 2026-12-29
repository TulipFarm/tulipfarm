import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import {
  createGoogleKnowledge,
  createKnowledgeAccessRenewal,
  createKnowledgeAgentTools,
  createKnowledgeKeepFeed,
  createKnowledgeKeepIndex,
  createKnowledgeSearch,
  createSlackKnowledge,
  withKnowledgeSourceAuthorization,
} from '@tulipfarm/knowledge';
import { SourceAuthorizationUnavailable } from '@tulipfarm/access';
import { GoogleCorpusError } from '@tulipfarm/google-workspace/corpus-contracts';
import { createConversationActivities } from '../src/conversation-activities.ts';
import { workerKnowledgeRenewal } from '../src/knowledge-renewal-composition.ts';
import { createKnowledgeTools } from '../src/knowledge-tools-composition.ts';
import { fakeKnowledgeKeep } from '../../../packages/knowledge/test/fake-keep.ts';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import { createConversations, knowledgeUncheckedReply } from '@tulipfarm/conversations';
import {
  completionReply,
  isCompletionRequest,
  anthropicChat,
  anthropicText,
  isTitleRequest,
} from './native-chat-fixture.ts';
import { useModelCatalog } from './model-catalog-fixture.ts';

const respond = decision => Response.json(anthropicChat(decision));
const ROOT = '1767225600.000100';

async function sync(service, workspaceId, sourceId, table, db, name) {
  for (let i = 0; i < 20; i++) {
    await db.platform.query(`UPDATE ${table(name)} SET next_attempt_at=clock_timestamp() WHERE source_id=$1`, [
      sourceId,
    ]);
    const work = (await service.due(workspaceId)).find(item => item.sourceId === sourceId);
    if (!work) return;
    if ((await service.process(work)).disposition === 'ready') return;
  }
  assert.fail('bounded sync did not complete');
}

test('chat answers from an indexed Google Drive file and a Slack channel thread', { timeout: 300000 }, async t => {
  const f = await conversationFixture();
  const previous = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'synthetic-test-key';
  t.after(() => {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
  });
  t.after(useModelCatalog());
  try {
    const w = f.workspace;
    const table = name => f.table(name.startsWith('tf_') ? name : `tf_knowledge_${name}`);
    const insideTransaction = new AsyncLocalStorage();
    const { transaction } = f.runtime;
    f.runtime = {
      ...f.runtime,
      transaction: (workspaceId, compatibility, operation) =>
        transaction(workspaceId, compatibility, tx => insideTransaction.run(true, () => operation(tx))),
    };
    f.store = createConversations(withKnowledgeSourceAuthorization(f.runtime));
    const checks = { drive: 0, slack: 0 };
    let driveCheck = async () => driveFile();

    const driveBinding = {
      integrationId: randomUUID(),
      accountId: 'owner-account',
      generation: 1,
      requiredScopes: ['https://www.googleapis.com/auth/drive'],
    };
    await f.db.platform.query(
      `INSERT INTO ${table('tf_google_integrations')} (id,user_id,membership_id,generation,status,account_id,email,scopes,credential) VALUES ($1,$2,$3,1,'connected',$4,'owner@example.test',$5,'{}')`,
      [driveBinding.integrationId, w.userId, w.membershipId, driveBinding.accountId, driveBinding.requiredScopes],
    );
    const driveFile = () => ({
      nativeId: 'refund-doc',
      title: 'Refund policy',
      canonicalURL: 'https://drive.google.com/file/d/refund-doc',
      sourceRevision: '1',
      accessedAt: new Date().toISOString(),
      kind: 'file',
      mediaType: 'text/plain',
      parentIds: ['my-drive-real-id'],
      coverage: 'supported',
    });
    const google = createGoogleKnowledge({
      runtime: f.runtime,
      provider: {
        discover: async () => ({ binding: driveBinding, items: [], nextCursor: null }),
        inspectSelection: async (_w, _u, selection) => ({
          binding: driveBinding,
          selection,
          title: 'My Drive (all files)',
        }),
        list: async () => ({ observations: [driveFile()], nextCursor: null }),
        check: async () => {
          assert.equal(insideTransaction.getStore(), undefined);
          checks.drive++;
          return driveCheck();
        },
        read: async () => {
          const o = driveFile();
          return {
            ...o,
            bytes: Buffer.from('Refunds are issued within 14 days of a returned order.'),
            filename: 'refund-policy.txt',
            normalizedContent: null,
            metadataBefore: o,
            metadataAfter: o,
          };
        },
      },
    });
    const drive = await google.configure(w.id, w.userId, {
      commandId: randomUUID(),
      selection: { kind: 'drive-folder', folderId: 'my-drive-real-id' },
      memberIds: [],
    });
    await sync(google, w.id, drive.sourceId, table, f.db, 'google_sources');

    const installationId = randomUUID(),
      identityId = randomUUID();
    await f.db.platform.query(
      `INSERT INTO ${table('tf_slack_installations')} (id,app_id,team_id,bot_user_id,generation,state,scopes,bot_credential,accepts_events_after) VALUES ($1,'AAPP','TTEAM','UBOT',1,'active','{chat:write}','{}',0)`,
      [installationId],
    );
    await f.db.platform.query(
      `INSERT INTO ${table('tf_slack_identities')} (id,installation_id,generation,slack_user_id,user_id,membership_id,state,credential,scopes) VALUES ($1,$2,1,'UOWNER',$3,$4,'authorized','{}',$5)`,
      [
        identityId,
        installationId,
        w.userId,
        w.membershipId,
        [
          'channels:history',
          'channels:read',
          'groups:history',
          'groups:read',
          'im:history',
          'im:read',
          'mpim:history',
          'mpim:read',
        ],
      ],
    );
    const slackBinding = {
      installationId,
      installationGeneration: 1,
      identityId,
      slackUserId: 'UOWNER',
      teamId: 'TTEAM',
    };
    const thread = () => ({
      nativeId: `CSUPPORT:${ROOT}`,
      conversationId: 'CSUPPORT',
      ts: ROOT,
      title: '#support thread',
      canonicalURL: `https://app.slack.com/client/TTEAM/CSUPPORT/thread/CSUPPORT-${ROOT}`,
      sourceRevision: '1',
      accessedAt: new Date().toISOString(),
      coverage: 'supported',
    });
    const slack = createSlackKnowledge({
      runtime: f.runtime,
      provider: {
        discover: async () => ({ binding: slackBinding, items: [], nextCursor: null }),
        inspectSelection: async () => ({
          binding: slackBinding,
          title: '#support',
          conversations: [{ conversationId: 'CSUPPORT', kind: 'public', title: '#support' }],
        }),
        access: async () => {
          assert.equal(insideTransaction.getStore(), undefined);
          checks.slack++;
          return {
            conversationId: 'CSUPPORT',
            kind: 'public',
            title: '#support',
            accessedAt: new Date().toISOString(),
            member: true,
            archived: false,
          };
        },
        list: async () => ({ observations: [thread()], nextCursor: null }),
        read: async () => ({
          ...thread(),
          markdown:
            '# Thread\n\n## Message by UOWNER at 2026-01-01T00:00:00.000Z\n\nThe warehouse outage was caused by a failed conveyor motor.\n',
        }),
      },
    });
    const channel = await slack.configure(w.id, w.userId, {
      commandId: randomUUID(),
      selection: {
        kind: 'channels',
        conversationIds: ['CSUPPORT'],
        after: new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10),
      },
      memberIds: [],
    });
    await sync(slack, w.id, channel.sourceId, table, f.db, 'slack_sources');

    const keep = fakeKnowledgeKeep();
    const feed = createKnowledgeKeepFeed({ runtime: f.runtime, client: () => keep.client });
    for (const work of await feed.due(w.id, null, 50)) await feed.sync(w.id, work.document_id);
    let knowledge = createKnowledgeTools({ runtime: f.runtime, env: {}, keepClient: () => keep.client });
    const requests = [];
    const plan = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      const body = JSON.parse(options.body);
      if (isTitleRequest(body)) return Response.json(anthropicText('Knowledge question'));
      if (isCompletionRequest(body)) return Response.json(completionReply('anthropic'));
      requests.push(body);
      return respond(await plan.shift()(JSON.stringify(body.messages)));
    });
    async function ask(text, steps, expected = 'completed') {
      plan.push(...steps);
      const chatId = randomUUID();
      await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
      const sent = await f.store.send(w.id, w.userId, chatId, {
        messageId: randomUUID(),
        commandId: randomUUID(),
        model: 'claude-sonnet',
        parts: [{ kind: 'text', text }],
      });
      assert.equal(
        await createConversationActivities(
          f.runtime,
          undefined,
          undefined,
          undefined,
          undefined,
          knowledge,
        ).processConversationReply({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
        expected,
      );
      return f.store.history(w.id, w.userId, chatId);
    }

    const driveHistory = await ask('How fast do we issue refunds?', [
      () => ({ kind: 'tool', call: { tool: 'knowledge.search', query: 'refunds', kind: 'google' } }),
      messages => {
        assert.match(messages, /within 14 days of a returned order/);
        assert.match(messages, /Refund policy/);
        return { kind: 'answer', text: 'Refunds are issued within 14 days.' };
      },
    ]);
    assert.deepEqual(
      driveHistory.messages[0].tools.map(({ tool, status }) => [tool, status]),
      [['knowledge.search', 'completed']],
    );
    assert.equal(driveHistory.messages[1].parts[0].text, 'Refunds are issued within 14 days.');

    const slackHistory = await ask('What caused the warehouse outage?', [
      () => ({ kind: 'tool', call: { tool: 'knowledge.search', query: 'warehouse outage', kind: 'slack' } }),
      messages => {
        assert.match(messages, /failed conveyor motor/);
        return { kind: 'answer', text: 'A failed conveyor motor caused it.' };
      },
    ]);
    assert.equal(slackHistory.messages[1].parts[0].text, 'A failed conveyor motor caused it.');
    assert.match(
      requests[0].tools.find(tool => tool.name === 'knowledge_search').description,
      /Prefer knowledge.retrieve/,
    );
    assert.ok(requests[0].tools.some(tool => tool.name === 'knowledge_retrieve'));

    const providers = { google, slack };
    const renewal = createKnowledgeAccessRenewal({ runtime: f.runtime, providers: () => providers });
    workerKnowledgeRenewal(f.runtime).attach(providers);
    knowledge = runtime =>
      createKnowledgeAgentTools({
        runtime,
        search: createKnowledgeSearch({
          runtime,
          ...providers,
          index: createKnowledgeKeepIndex({ client: () => keep.client }),
          renewal,
        }),
        renewal,
      });
    const reader = () =>
      createConversations(
        withKnowledgeSourceAuthorization(
          f.runtime,
          createKnowledgeAccessRenewal({ runtime: f.runtime, providers: () => providers }),
        ),
      );
    f.store = reader();
    const expire = async () => {
      await f.db.platform.query(
        `UPDATE ${table('access_proofs')} SET acl_checked_at=now()-interval '9 minutes',membership_checked_at=now()-interval '9 minutes',expires_at=now()-interval '5 minutes'`,
      );
      await f.db.platform.query(
        `UPDATE ${table('slack_access')} SET observed_at=now()-interval '9 minutes',expires_at=now()-interval '5 minutes' WHERE observed_at IS NOT NULL`,
      );
      checks.drive = checks.slack = 0;
    };
    const lastText = history => history.messages.at(-1).parts[0].text;
    const refundSteps = [
      () => ({ kind: 'tool', call: { tool: 'knowledge.search', query: 'refunds', kind: 'google' } }),
      messages => {
        assert.match(messages, /within 14 days of a returned order/);
        return { kind: 'answer', text: 'Refunds are issued within 14 days.' };
      },
    ];

    await t.test('a check that ran out before the search is made again', async () => {
      await expire();
      assert.equal(lastText(await ask('Refund time?', refundSteps)), 'Refunds are issued within 14 days.');
      assert.equal(checks.drive, 1);
      await expire();
      const outage = await ask('Why the outage?', [
        () => ({ kind: 'tool', call: { tool: 'knowledge.search', query: 'warehouse outage', kind: 'slack' } }),
        messages => {
          assert.match(messages, /failed conveyor motor/);
          return { kind: 'answer', text: 'A conveyor motor.' };
        },
      ]);
      assert.equal(lastText(outage), 'A conveyor motor.');
      assert.equal(checks.slack, 1);
    });

    await t.test('retrieval also makes the check again', async () => {
      await expire();
      const retrieved = await ask('Refund time, in detail?', [
        () => ({ kind: 'tool', call: { tool: 'knowledge.retrieve', action: 'search', query: 'refunds' } }),
        refundSteps[1],
      ]);
      assert.equal(lastText(retrieved), 'Refunds are issued within 14 days.');
    });

    let chatId;
    await t.test('a check that runs out while the reply is written does not fail it', async () => {
      const history = await ask('Refund time again?', [
        refundSteps[0],
        async messages => {
          await expire();
          return refundSteps[1](messages);
        },
      ]);
      assert.equal(lastText(history), 'Refunds are issued within 14 days.');
      assert.equal(checks.drive, 1);
      chatId = history.chat?.id ?? history.id ?? history.chatId;
      if (!chatId)
        chatId = (
          await f.db.platform.query(`SELECT id FROM ${table('tf_conversations')} ORDER BY created_at DESC LIMIT 1`)
        ).rows[0].id;
    });
    const read = store => store.history(w.id, w.userId, chatId);

    await t.test('a saved answer stays readable, and readers at the same time share one check', async () => {
      await expire();
      const store = reader();
      for (const history of await Promise.all([read(store), read(store), read(store)]))
        assert.equal(lastText(history), 'Refunds are issued within 14 days.');
      assert.equal(checks.drive, 1);
      await read(store);
      assert.equal(checks.drive, 1);
    });

    await t.test('an outage says so, keeps the rest of the chat, and recovers', async () => {
      await expire();
      driveCheck = async () => {
        throw new GoogleCorpusError('transient');
      };
      const store = reader();
      const history = await read(store);
      assert.equal(lastText(history), knowledgeUncheckedReply);
      assert.equal(history.messages[0].parts[0].text, 'Refund time again?');
      await read(store);
      assert.equal(checks.drive, 1);
      driveCheck = async () => driveFile();
      assert.equal(lastText(await read(reader())), 'Refunds are issued within 14 days.');
    });

    await t.test('an outage during a search, a read or a download is reported as an outage', async () => {
      const passage = (
        await f.db.platform.query(
          `SELECT p.id,p.document_id,p.revision_id FROM ${table('publications')} p JOIN ${table('documents')} d ON d.id=p.document_id WHERE d.source_id=$1 ORDER BY p.created_at DESC LIMIT 1`,
          [drive.sourceId],
        )
      ).rows[0];
      const citationId = `${passage.id}:0`;
      const outage = async () => {
        await expire();
        driveCheck = async () => {
          throw new GoogleCorpusError('transient');
        };
      };
      const access = () => createKnowledgeAccessRenewal({ runtime: f.runtime, providers: () => providers });
      const tools = () => {
        const renewal = access();
        return createKnowledgeAgentTools({
          runtime: f.runtime,
          search: createKnowledgeSearch({
            runtime: f.runtime,
            ...providers,
            index: createKnowledgeKeepIndex({ client: () => keep.client }),
            renewal,
          }),
          renewal,
        });
      };
      const usual = knowledge;
      knowledge = () => tools();
      for (const call of [
        { tool: 'knowledge.search', query: 'refunds', kind: 'google' },
        { tool: 'knowledge.read', citationId },
      ]) {
        await outage();
        await ask(`Refund time during an outage, ${call.tool}?`, [
          () => ({ kind: 'tool', call }),
          messages => {
            assert.match(messages, /could not be checked/);
            assert.doesNotMatch(messages, /No authorized knowledge matched|14 days/);
            return { kind: 'answer', text: 'I could not check that just now.' };
          },
        ]);
      }
      await outage();
      await ask('Refund time during an outage, retrieval?', [
        () => ({ kind: 'tool', call: { tool: 'knowledge.retrieve', action: 'search', query: 'refunds' } }),
        messages => {
          assert.match(messages, /source-authorization-unavailable/);
          return { kind: 'answer', text: 'I could not check that just now.' };
        },
      ]);
      knowledge = usual;

      const unavailable = SourceAuthorizationUnavailable;
      const cited = { documentId: passage.document_id, publicationId: passage.id, revisionId: passage.revision_id };
      const downloads = () => access().renewingReads(google);
      const original = () => downloads().original(w.id, w.userId, cited.documentId, cited.revisionId);
      await outage();
      await assert.rejects(tools().readCitation(w.id, w.userId, citationId), unavailable);
      await assert.rejects(original(), unavailable);
      driveCheck = async () => driveFile();
      checks.drive = 0;
      await original();
      assert.equal(checks.drive, 1);
      const { sources } = await tools().readCitation(w.id, w.userId, citationId);
      assert.equal(sources.length, 1);
      await expire();
      await downloads().evidence(w.id, w.userId, { ...sources[0], ordinal: 0 });
      assert.equal(checks.drive, 1);
    });

    await t.test('a follow-up retrieval checks earlier documents once before and once after it runs', async () => {
      await expire();
      const driveDocument = (
        await f.db.platform.query(`SELECT id FROM ${table('documents')} WHERE source_id=$1`, [drive.sourceId])
      ).rows[0].id;
      const usual = keep.client.searchKnowledge;
      const query = pg.Client.prototype.query;
      let checked = 0;
      let counting = false;
      const spy = t.mock.method(pg.Client.prototype, 'query', function (...args) {
        const [text, values] = args;
        if (counting && typeof text === 'string') {
          const alone = /tf_knowledge_documents"? WHERE id=\$1$/.test(text.trim()) && values?.[0] === driveDocument;
          const together = text.includes('eligible AS MATERIALIZED') && values?.[2]?.includes(driveDocument);
          if (alone || together) checked++;
        }
        return query.apply(this, args);
      });
      const first = () => ({ kind: 'tool', call: { tool: 'knowledge.retrieve', action: 'search', query: 'refunds' } });
      const expand = {
        tool: 'knowledge.retrieve',
        action: 'expand',
        branches: ['conveyor', 'warehouse', 'motor'].map(query => ({ query, reason: 'More about the outage' })),
      };
      const lookup = { tool: 'knowledge.search', query: 'warehouse outage', kind: 'slack' };
      const followUp = async (call, during) => {
        checked = 0;
        await expire();
        let answered = '';
        await ask(
          `Refunds and the outage, ${randomUUID()}?`,
          [
            first,
            messages => {
              assert.match(messages, /within 14 days of a returned order/);
              counting = true;
              keep.client.searchKnowledge = async input => {
                await during?.();
                return usual(input);
              };
              return { kind: 'tool', call };
            },
            messages => {
              counting = false;
              answered = messages.slice(messages.lastIndexOf('tool_result'));
              return { kind: 'answer', text: 'Both answered.' };
            },
          ],
          during ? 'failed' : 'completed',
        );
        counting = false;
        keep.client.searchKnowledge = usual;
        plan.length = 0;
        return { answered, checked };
      };
      const short = await followUp({ ...expand, branches: expand.branches.slice(0, 1) });
      const long = await followUp(expand);
      const other = await followUp(lookup);
      t.diagnostic(`document checks: one branch ${short.checked}, three ${long.checked}, other tool ${other.checked}`);
      assert.match(long.answered, /failed conveyor motor/);
      assert.equal(long.checked, short.checked);
      assert.ok(other.checked > long.checked);

      const epoch = change =>
        f.db.platform.query(`UPDATE ${table('access_proofs')} SET access_epoch=access_epoch+$2 WHERE document_id=$1`, [
          driveDocument,
          change,
        ]);
      let lost = false;
      const { answered } = await followUp(expand, async () => {
        if (!lost) assert.equal((await epoch(1000)).rowCount, 1);
        lost = true;
      });
      assert.equal(lost, true);
      assert.equal(answered, '');
      const saved = await f.db.platform.query(
        `SELECT output FROM ${table('tf_conversation_execution_steps')} s JOIN ${table('tf_conversation_turns')} n ON n.id=s.turn_id
          WHERE n.conversation_id=(SELECT id FROM ${table('tf_conversations')} ORDER BY created_at DESC LIMIT 1)`,
      );
      assert.doesNotMatch(JSON.stringify(saved.rows), /conveyor motor/);
      await epoch(-1000);
      spy.mock.restore();
    });

    await t.test('lost access hides the answer and is not asked about on every read', async () => {
      await expire();
      driveCheck = async () => {
        throw new GoogleCorpusError('not-found');
      };
      const store = reader();
      const text = lastText(await read(store));
      assert.notEqual(text, knowledgeUncheckedReply);
      assert.doesNotMatch(text, /14 days/);
      const asked = checks.drive;
      assert.equal(lastText(await read(store)), text);
      assert.equal(checks.drive, asked);
      const search = await ask('Refund time once more?', [
        refundSteps[0],
        messages => {
          assert.doesNotMatch(messages.split('Refund time once more?').at(-1), /within 14 days of a returned order/);
          return { kind: 'answer', text: 'I found nothing.' };
        },
      ]);
      assert.equal(lastText(search), 'I found nothing.');
    });
  } finally {
    await f.close();
  }
});
