import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { createGoogleKnowledge, createKnowledgeKeepFeed, withKnowledgeSourceAuthorization } from '@tulipfarm/knowledge';
import { createConversations } from '@tulipfarm/conversations';
import { createConversationActivities } from '../src/conversation-activities.ts';
import { createKnowledgeTools } from '../src/knowledge-tools-composition.ts';
import { fakeKnowledgeKeep } from '../../../packages/knowledge/test/fake-keep.ts';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import {
  anthropicChat,
  anthropicText,
  completionReply,
  isCompletionRequest,
  isTitleRequest,
} from './native-chat-fixture.ts';
import { useModelCatalog } from './model-catalog-fixture.ts';

const topics = ['orchid', 'walnut', 'copper', 'harbor'];
const smallTopics = ['velvet', 'magnet', 'lantern', 'saddle'];
const perTopic = 5;

test('a reply checks the documents it found together', { timeout: 300_000 }, async t => {
  const previous = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'synthetic-test-key';
  t.after(() => {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
  });
  t.after(useModelCatalog());
  const f = await conversationFixture();
  try {
    const w = f.workspace;
    const store = createConversations(withKnowledgeSourceAuthorization(f.runtime));
    const binding = {
      integrationId: randomUUID(),
      accountId: 'owner-account',
      generation: 1,
      requiredScopes: ['https://www.googleapis.com/auth/drive'],
    };
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_google_integrations')} (id,user_id,membership_id,generation,status,account_id,email,scopes,credential) VALUES ($1,$2,$3,1,'connected',$4,'owner@example.test',$5,'{}')`,
      [binding.integrationId, w.userId, w.membershipId, binding.accountId, binding.requiredScopes],
    );
    const names = [
      ...topics.flatMap(topic => Array.from({ length: perTopic }, (_, index) => `${topic}-${index}`)),
      ...smallTopics.map(topic => `${topic}-0`),
    ];
    const observation = nativeId => ({
      nativeId,
      title: `File ${nativeId}`,
      canonicalURL: `https://drive.google.com/file/d/${nativeId}`,
      sourceRevision: '1',
      accessedAt: new Date().toISOString(),
      kind: 'file',
      mediaType: 'text/plain',
      parentIds: ['root'],
      coverage: 'supported',
    });
    const google = createGoogleKnowledge({
      runtime: f.runtime,
      provider: {
        discover: async () => ({ binding, items: [], nextCursor: null }),
        inspectSelection: async (_w, _u, selection) => ({ binding, selection, title: 'Selected folder' }),
        list: async () => ({ observations: names.map(observation), nextCursor: null }),
        check: async (_w, _u, _b, _s, id) => observation(id),
        read: async (_w, _u, _b, _s, id) => ({
          ...observation(id),
          bytes: Buffer.from(`The ${id.split('-')[0]} supplier terms are in ${id}.`),
          filename: `${id}.txt`,
          normalizedContent: null,
          metadataBefore: observation(id),
          metadataAfter: observation(id),
        }),
      },
    });
    await google.configure(w.id, w.userId, {
      commandId: randomUUID(),
      selection: { kind: 'drive-folder', folderId: 'root' },
      memberIds: [],
    });
    const published = async () =>
      (
        await f.db.platform.query(
          `SELECT count(*)::int AS n FROM ${f.table('tf_knowledge_documents')} WHERE lexical_publication_id IS NOT NULL`,
        )
      ).rows[0].n;
    for (let pass = 0; (await published()) < names.length; pass++) {
      assert.ok(pass < names.length * 3, 'the folder is published');
      await f.db.platform.query(
        `UPDATE ${f.table('tf_knowledge_google_sources')} SET next_attempt_at=clock_timestamp()`,
      );
      for (const work of await google.due(w.id)) await google.process(work);
    }
    const keep = fakeKnowledgeKeep();
    const feed = createKnowledgeKeepFeed({ runtime: f.runtime, client: () => keep.client });
    for (const work of await feed.due(w.id, null, 50)) await feed.sync(w.id, work.document_id);
    const knowledge = createKnowledgeTools({ runtime: f.runtime, env: {}, keepClient: () => keep.client });

    const plan = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      const body = JSON.parse(options.body);
      if (isTitleRequest(body)) return Response.json(anthropicText('Suppliers'));
      if (isCompletionRequest(body)) return Response.json(completionReply('anthropic'));
      return Response.json(anthropicChat(await plan.shift()(JSON.stringify(body.messages))));
    });
    const query = pg.Client.prototype.query;
    let counting = false;
    const seen = { alone: 0, together: 0, dependencies: 0 };
    t.mock.method(pg.Client.prototype, 'query', function (...args) {
      const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
      if (counting && text) {
        if (/tf_knowledge_documents"? WHERE id=\$1$/.test(text.trim())) seen.alone++;
        if (text.includes('eligible AS MATERIALIZED')) seen.together++;
        if (text.includes('SELECT r.sources FROM')) seen.dependencies++;
      }
      return query.apply(this, args);
    });
    async function reply(words) {
      plan.push(
        () => ({ kind: 'tool', call: { tool: 'knowledge.retrieve', action: 'search', query: words[0] } }),
        messages => {
          assert.match(messages, new RegExp(`The ${words[0]} supplier terms`));
          return {
            kind: 'tool',
            call: {
              tool: 'knowledge.retrieve',
              action: 'expand',
              branches: words.slice(1).map(query => ({ query, reason: 'More suppliers' })),
            },
          };
        },
        messages => {
          for (const word of words.slice(1)) assert.match(messages, new RegExp(`The ${word} supplier terms`));
          return { kind: 'answer', text: 'All found.' };
        },
      );
      const chatId = randomUUID();
      await store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
      const sent = await store.send(w.id, w.userId, chatId, {
        messageId: randomUUID(),
        commandId: randomUUID(),
        model: 'claude-sonnet',
        parts: [{ kind: 'text', text: 'Who supplies us?' }],
      });
      Object.assign(seen, { alone: 0, together: 0, dependencies: 0 });
      counting = true;
      const status = await createConversationActivities(
        f.runtime,
        undefined,
        undefined,
        undefined,
        undefined,
        knowledge,
      ).processConversationReply({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 });
      counting = false;
      assert.equal(status, 'completed');
      const sources = (
        await f.db.platform.query(
          `SELECT s.output->'sources' AS sources FROM ${f.table('tf_conversation_execution_steps')} s WHERE s.turn_id=$1`,
          [sent.turnId],
        )
      ).rows.flatMap(row => row.sources.filter(source => source.kind === 'knowledge-document'));
      return { documents: new Set(sources.map(source => source.documentId)).size, ...seen };
    }
    const few = await reply(smallTopics);
    const many = await reply(topics);
    t.diagnostic(JSON.stringify({ few, many }));
    assert.ok(many.documents > few.documents);
    assert.ok(many.together > 0);
    assert.equal(many.alone, 0);
    assert.equal(many.together, few.together);
    assert.equal(many.dependencies, few.dependencies);
  } finally {
    await f.close();
  }
});
