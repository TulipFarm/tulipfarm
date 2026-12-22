import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { chatSkills } from '../../../agents/src/chat-skills.ts';
import { createAgentPlans } from '../../../agents/src/plans.ts';
import { conversationPlanning } from '../../../agents/src/tools.ts';
import { createConversations } from '../../src/index.ts';
import { createConversationExecutor } from '../../src/runtime.ts';
import { conversationFixture } from '../fixture.ts';

const coordinator = { kind: 'coordinator' };
const plan = {
  title: 'Insert rows',
  planning: {
    requirements: [{ key: 'rows', description: 'Rows added', tasks: ['insert'] }],
    prerequisites: [],
    verificationTask: 'verify',
  },
  tasks: [
    { key: 'insert', title: 'Insert', criteria: ['Added'], assignee: coordinator },
    { key: 'verify', title: 'Verify', criteria: ['Met'], dependsOn: ['insert'], assignee: coordinator },
  ],
};
const pg = createRequire(new URL('../../../workspace-storage/package.json', import.meta.url))('pg');

async function longChat(
  steps: number,
  sources: (chats: string[], step: number) => unknown[],
  body: (chat: any) => Promise<void>,
) {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID(),
      store = createConversations(f.runtime, chatSkills);
    await store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const { turnId } = await store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Insert the rows.' }],
    });
    await createAgentPlans(f.runtime).create(w.id, w.userId, chatId, randomUUID(), plan, turnId);
    const chats: string[] = [];
    for (let index = 0; index < 20; index++) {
      const id = randomUUID();
      await store.create(w.id, w.userId, { chatId: id, commandId: randomUUID() });
      chats.push(id);
    }
    for (let step = 1; step <= steps; step++) {
      const id = randomUUID();
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,$4,'web.search','completed')`,
        [id, chatId, turnId, step],
      );
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_conversation_execution_steps')} (call_id,turn_id,call,sources,output) VALUES ($1,$2,'{"tool":"web.search"}','[]',$3)`,
        [id, turnId, { result: {}, sources: sources(chats, step) }],
      );
    }
    let answered = 0;
    const reply = () =>
      createConversationExecutor(
        f.runtime,
        async () => {
          answered++;
          return { text: 'Done.', sources: [] };
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        chatSkills,
        undefined,
        conversationPlanning,
      ).process({
        workspaceId: w.id,
        conversationId: chatId,
        turnId,
        generation: 0,
      });
    const turn = async () =>
      (
        await f.db.platform.query(
          `SELECT status,error_code AS code,attempts FROM ${f.table('tf_conversation_turns')} WHERE id=$1`,
          [turnId],
        )
      ).rows[0];
    await body({ w, chatId, store, reply, turn, answered: () => answered });
  } finally {
    await f.close();
  }
}

test('a reply after many research steps that cite the same pages keeps going', { timeout: 90000 }, () =>
  longChat(
    40,
    () => Array.from({ length: 45 }, (_, page) => ({ kind: 'public-web', url: `https://example.com/${page}` })),
    async ({ reply, turn, answered }) => {
      await reply();
      assert.equal(answered(), 1);
      assert.equal((await turn()).code, null);
    },
  ),
);

test('a reply that depends on too many different private sources says so and is not retried', { timeout: 90000 }, () =>
  longChat(
    11,
    () => Array.from({ length: 100 }, () => ({ kind: 'private-conversation', conversationId: randomUUID() })),
    async ({ reply, turn }) => {
      await reply().catch(() => undefined);
      const { status, code } = await turn();
      assert.deepEqual({ status, code }, { status: 'failed', code: 'source-limit' });
    },
  ),
);

test('opening a chat with many tool steps checks each distinct source once', { timeout: 120000 }, () =>
  longChat(
    150,
    chats =>
      Array.from({ length: 60 }, (_, index) => ({ kind: 'private-conversation', conversationId: chats[index % 20] })),
    async ({ w, chatId, store, reply }) => {
      await reply();
      const original = pg.Client.prototype.query;
      let queries = 0;
      pg.Client.prototype.query = function (...args: unknown[]) {
        queries++;
        return original.apply(this, args);
      };
      try {
        const history = await store.history(w.id, w.userId, chatId, {});
        assert.equal(history.messages.flatMap((message: any) => message.tools ?? []).length, 150);
        assert.ok(queries < 500, `9,000 cited sources with 20 distinct ones took ${queries} queries`);
      } finally {
        pg.Client.prototype.query = original;
      }
    },
  ),
);
