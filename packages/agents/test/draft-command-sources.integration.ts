import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { serializeAgentDocument } from '@tulipfarm/workspaces/agent-document';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createAgentAuthoring } from '../src/authoring.ts';
import { requireCommandDraftSources } from '../src/draft-sources.ts';
import { withHuman } from '../src/saved-policy.ts';

async function draftingChat(t) {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await loadPlatformBaseline(db.platform);
  const w = await db.create(await workspaceTableMigrations());
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async () => ({ workspaceId: w.id, generation: 1, connectionString: db.login(w) }),
  });
  const table = name => `"${w.names.schema}".${name}`;
  const chatId = randomUUID(),
    messageId = randomUUID(),
    turnId = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_conversations')} (id,owner_user_id,owner_membership_id,next_message_sequence) VALUES ($1,$2,$3,2)`,
    [chatId, w.userId, w.membershipId],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_conversation_messages')} (id,conversation_id,sequence,author_kind,membership_id) VALUES ($1,$2,1,'human',$3)`,
    [messageId, chatId, w.membershipId],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_conversation_turns')} (id,conversation_id,source_message_id,accepted_sequence,responder) VALUES ($1,$2,$3,1,'reverse-text-v1')`,
    [turnId, chatId, messageId],
  );
  let sequence = 0;
  async function approvedDraft(sources, commandId = randomUUID()) {
    const draftId = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,$4,'agents.draft','completed')`,
      [draftId, chatId, turnId, ++sequence],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources) VALUES ($1,$2,$3,$4,$5,'{}',$6,$7)`,
      [draftId, chatId, turnId, w.membershipId, w.userId, 'a'.repeat(64), JSON.stringify(sources)],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$3,'{}',$4)`,
      [draftId, w.membershipId, randomUUID(), JSON.stringify({ kind: 'agent', receipt: { commandId } })],
    );
    return commandId;
  }
  return { db, runtime, w, table, chatId, messageId, turnId, approvedDraft };
}

test('an approved agent draft from a chat that read memory stays usable by its author only', async t => {
  const { runtime, w, approvedDraft } = await draftingChat(t);
  const memory = membershipId => [{ kind: 'personal-memory', membershipId }];
  const check = commandId =>
    withHuman(runtime, w.id, w.userId, 'read', (tx, actor) => requireCommandDraftSources(tx, actor, commandId));

  await check(await approvedDraft(memory(w.membershipId)));
  await assert.rejects(check(await approvedDraft(memory(randomUUID()))), AccessDenied);
});

test('an agent drafted in a chat that used files is saved while its author can still read them', async t => {
  const { db, runtime, w, table, chatId, messageId, turnId, approvedDraft } = await draftingChat(t);
  const other = randomUUID();
  let head = 'a'.repeat(40);
  await db.platform.query(`UPDATE ${table('tf_soul_head')} SET revision=$1`, [head]);
  await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
    other,
    `user-${other}`,
  ]);
  async function sharedItem(kind) {
    const parent = randomUUID(),
      id = randomUUID();
    const insert = (item, parentId, itemKind) =>
      db.platform.query(
        `INSERT INTO ${table('tf_files')} (id,parent_id,kind,name,creator_membership_id,ready,object_key,size,media_type,sha256) VALUES ($1,$2,$3,$4,$5,true,$6,$7,$8,$9)`,
        [
          item,
          parentId,
          itemKind,
          `Library ${item}`,
          other,
          ...(itemKind === 'file' ? [item, 1, 'text/csv', 'c'.repeat(64)] : [null, null, null, null]),
        ],
      );
    await insert(parent, null, 'folder');
    await insert(id, parent, kind);
    await db.platform.query(
      `INSERT INTO ${table('tf_file_grants')} (item_id,subject_kind,subject_id,role) VALUES ($1,'individual',$2,'manager')`,
      [parent, w.membershipId],
    );
    return { parent, id };
  }
  const read = { readAt: new Date().toISOString(), sha256: 'c'.repeat(64), representation: 'text' };
  const listed = fileId => ({ kind: 'library-file', fileId, membershipId: w.membershipId, read: null });
  const opened = fileId => ({ ...listed(fileId), read });

  async function save(sources, { before = async () => {}, during = async () => {} } = {}) {
    let writes = 0;
    const authoring = createAgentAuthoring(runtime);
    const command = await authoring.save(w.id, w.userId, randomUUID(), {
      requestId: randomUUID(),
      expectedSoulRevision: head,
      expectedSavedRevision: null,
      owningTeamId: null,
      definition: { name: 'Supplier helper', instructions: 'Check suppliers.', tools: [] },
    });
    await approvedDraft(sources, command.commandId);
    await before();
    const saved = await authoring
      .withWriter(async input => {
        writes++;
        await during();
        const commit = randomUUID().replaceAll('-', '').padEnd(40, '0');
        return {
          parentCommit: input.expectedParentCommit,
          commit,
          bundle: { key: `test/${input.commandId}`, sha256: 'b'.repeat(64) },
          projection: {
            workspaceId: w.id,
            commit,
            kind: 'agent',
            id: input.definition.id,
            path: 'agent.md',
            bucket: 'test',
            key: 'test',
            sha256: createHash('sha256').update(serializeAgentDocument(input.definition)).digest('hex'),
          },
        };
      })
      .prepare(w.id, command.commandId);
    if (saved.savedRevision) head = saved.savedRevision;
    return { status: saved.status, writes };
  }

  const attached = (await sharedItem('file')).id;
  await db.platform.query(
    `INSERT INTO ${table('tf_conversation_parts')} (conversation_id,message_id,ordinal,kind,file_id) VALUES ($1,$2,0,'file',$3)`,
    [chatId, messageId, attached],
  );
  const usable = {
    'listed folder': listed((await sharedItem('folder')).id),
    'listed file': listed((await sharedItem('file')).id),
    'read file': opened((await sharedItem('file')).id),
    'attached file': { ...opened(attached), kind: 'tulipfarm-file', conversationId: chatId },
  };
  for (const [name, source] of Object.entries(usable))
    await t.test(`${name} is accepted`, async () => {
      assert.deepEqual(await save([source]), { status: 'accepted', writes: 1 });
    });

  const removals = {
    unshared: id => db.platform.query(`DELETE FROM ${table('tf_file_grants')} WHERE item_id=$1`, [id]),
    trashed: id => db.platform.query(`UPDATE ${table('tf_files')} SET trashed_at=now() WHERE id=$1`, [id]),
    deleting: id => db.platform.query(`UPDATE ${table('tf_files')} SET deleting_at=now() WHERE id=$1`, [id]),
  };
  for (const [name, remove] of Object.entries(removals))
    for (const [kind, reference] of [
      ['folder', listed],
      ['file', opened],
    ])
      await t.test(`${name} ${kind} is refused`, async () => {
        const first = await sharedItem(kind),
          second = await sharedItem(kind);
        assert.deepEqual(await save([reference(first.id)], { before: () => remove(first.parent) }), {
          status: 'failed',
          writes: 0,
        });
        assert.deepEqual(await save([reference(second.id)], { during: () => remove(second.parent) }), {
          status: 'failed',
          writes: 1,
        });
      });

  const cited = await sharedItem('file'),
    reply = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_conversation_messages')} (id,conversation_id,sequence,author_kind) VALUES ($1,$2,2,'assistant')`,
    [reply, chatId],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_conversation_results')} (conversation_id,turn_id,message_id,sources) VALUES ($1,$2,$3,$4)`,
    [chatId, turnId, reply, JSON.stringify([opened(cited.id)])],
  );
  await t.test('file cited in an earlier reply is accepted', async () => {
    assert.deepEqual(await save([]), { status: 'accepted', writes: 1 });
  });
  await t.test('file cited in an earlier reply is refused once unshared', async () => {
    assert.deepEqual(await save([], { before: () => removals.unshared(cited.parent) }), {
      status: 'failed',
      writes: 0,
    });
  });
});
