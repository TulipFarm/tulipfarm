import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { conversationFixture } from '../fixture.ts';
import { createProjectMembership } from '../../src/project-membership.ts';
import { workspaceTableMigrations } from '../../../workspaces/src/table-migrations.ts';

const version = (await workspaceTableMigrations()).length;
const compatibility = { minimum: version, maximum: version };

test('both chat lists isolate active turns and pending reviews by project member', { timeout: 60000 }, async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace;
    const projects = createProjectMembership(f.runtime, compatibility);
    const projectId = randomUUID();
    const chatId = randomUUID();
    const other = randomUUID();
    const membershipId = randomUUID();
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      membershipId,
      other,
    ]);
    await projects.create(w.id, w.userId, { id: projectId, name: 'Reviews' });
    await projects.member(w.id, w.userId, projectId, { membershipId, role: 'member', removed: false });
    await f.store.create(w.id, w.userId, { chatId, projectId, commandId: randomUUID() });
    const { turnId } = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Working on a draft for review' }],
    });
    async function check(userId, needsReview, working) {
      for (const query of [{ projectId }, { scope: 'all' }]) {
        const { chats } = await f.store.list(w.id, userId, query);
        const chat = chats.find(item => item.id === chatId);
        assert.ok(chat);
        assert.deepEqual([chat.needsReview, chat.working], [needsReview, working]);
      }
    }
    await check(w.userId, false, true);
    await check(other, false, false);
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET status='processing', lease_until=now()+interval '1 minute' WHERE id=$1`,
      [turnId],
    );
    await check(w.userId, false, true);
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET status='waiting', lease_until=NULL WHERE id=$1`,
      [turnId],
    );
    await check(w.userId, false, false);
    let sequence = 0;
    async function draft(kind, targetId) {
      const id = randomUUID();
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status)
         VALUES ($1,$2,$3,$4,'draft.create','completed')`,
        [id, chatId, turnId, ++sequence],
      );
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources)
         SELECT $1,$2,$3,id,user_id,$4,repeat('a',64),'[]' FROM ${f.table('tf_memberships')}
         WHERE user_id=$5 AND removed_at IS NULL`,
        [id, chatId, turnId, { kind, targetId }, w.userId],
      );
      return id;
    }
    await draft('skill', randomUUID());
    await check(w.userId, false, false);
    for (const kind of ['workflow', 'workflow-activation']) {
      const targetId = randomUUID();
      await draft(kind, targetId);
      await check(w.userId, true, false);
      await check(other, false, false);
      const replacement = await draft(kind, targetId);
      await check(w.userId, true, false);
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome)
         SELECT id,membership_id,$2,'{}','{"kind":"dismissed"}' FROM ${f.table('tf_chat_authoring_drafts')} WHERE id=$1`,
        [replacement, randomUUID()],
      );
      await check(w.userId, false, false);
    }
  } finally {
    await f.close();
  }
});

test('project roles grant no admin access, require a manager handoff, and follow current membership', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      projects = createProjectMembership(f.runtime, compatibility);
    const creator = { id: randomUUID(), user: randomUUID() },
      reader = { id: randomUUID(), user: randomUUID() };
    for (const person of [creator, reader])
      await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
        person.id,
        person.user,
      ]);
    const admin = (
      await f.db.platform.query(
        `SELECT id FROM ${f.table('tf_memberships')} WHERE user_id=$1 AND role='admin' AND removed_at IS NULL`,
        [w.userId],
      )
    ).rows[0].id;
    const id = randomUUID();
    assert.deepEqual(await projects.create(w.id, creator.user, { id, name: 'Marketing' }), {
      id,
      name: 'Marketing',
      instructions: '',
      revision: 0,
      archived: false,
      manager: true,
    });
    assert.deepEqual((await projects.read(w.id, creator.user, id)).members, [
      { membershipId: creator.id, userId: creator.user, role: 'manager' },
    ]);
    assert.deepEqual(await projects.list(w.id, w.userId), []);
    await assert.rejects(projects.read(w.id, w.userId, id), /Resource not found/);
    await assert.rejects(
      projects.edit(w.id, w.userId, id, { expectedRevision: 0, name: 'Taken', instructions: '', archived: false }),
      /Resource not found/,
    );
    await assert.rejects(
      projects.member(w.id, w.userId, id, { membershipId: admin, role: 'manager', removed: false }),
      /Resource not found/,
    );
    await assert.rejects(projects.read(w.id, reader.user, id), /Resource not found/);
    await projects.member(w.id, creator.user, id, { membershipId: reader.id, role: 'member', removed: false });
    assert.equal((await projects.read(w.id, reader.user, id)).project.manager, false);
    await assert.rejects(
      projects.edit(w.id, reader.user, id, { expectedRevision: 0, name: 'Stolen', instructions: '', archived: false }),
      /Resource not found/,
    );
    await projects.member(w.id, reader.user, id, { membershipId: reader.id, role: 'manager', removed: true });
    await assert.rejects(projects.read(w.id, reader.user, id), /Resource not found/);
    await projects.member(w.id, creator.user, id, { membershipId: reader.id, role: 'member', removed: false });
    assert.equal((await projects.read(w.id, reader.user, id)).project.manager, false);
    await assert.rejects(
      projects.member(w.id, creator.user, id, { membershipId: creator.id, role: 'manager', removed: true }),
      /project-manager-required/,
    );
    await assert.rejects(
      projects.member(w.id, creator.user, id, { membershipId: creator.id, role: 'member', removed: false }),
      /project-manager-required/,
    );
    await projects.member(w.id, creator.user, id, { membershipId: reader.id, role: 'manager', removed: false });
    await projects.member(w.id, creator.user, id, { membershipId: creator.id, role: 'manager', removed: true });
    await assert.rejects(projects.read(w.id, creator.user, id), /Resource not found/);
    assert.equal((await projects.read(w.id, reader.user, id)).project.manager, true);
    await assert.rejects(
      projects.member(w.id, reader.user, id, { membershipId: reader.id, role: 'manager', removed: true }),
      /project-manager-required/,
    );
    await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at=now() WHERE id=$1`, [reader.id]);
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      randomUUID(),
      reader.user,
    ]);
    await assert.rejects(projects.read(w.id, reader.user, id), /Resource not found/);
    await assert.rejects(
      projects.member(w.id, w.userId, id, { membershipId: admin, role: 'manager', removed: false }),
      /Resource not found/,
    );
    assert.deepEqual(await projects.list(w.id, w.userId), []);
  } finally {
    await f.close();
  }
});

test('project edits compare revisions, replay once, archive and restore without erasing instructions', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      projects = createProjectMembership(f.runtime, compatibility),
      id = randomUUID();
    await projects.create(w.id, w.userId, { id, name: 'Launch' });
    const command = { expectedRevision: 0, name: 'Launch', instructions: 'Use metric units.', archived: true };
    const result = await projects.edit(w.id, w.userId, id, command);
    assert.deepEqual(result, {
      id,
      name: 'Launch',
      instructions: 'Use metric units.',
      revision: 1,
      archived: true,
      manager: true,
    });
    assert.deepEqual(await projects.edit(w.id, w.userId, id, command), result);
    await assert.rejects(
      projects.edit(w.id, w.userId, id, { ...command, instructions: 'Stale overwrite' }),
      /project-conflict/,
    );
    assert.equal(
      (await projects.edit(w.id, w.userId, id, { ...command, expectedRevision: 1, archived: false })).instructions,
      'Use metric units.',
    );
    await assert.rejects(
      projects.edit(w.id, w.userId, id, { ...command, expectedRevision: 2, instructions: '🌿'.repeat(20000) }),
    );
    assert.equal((await projects.read(w.id, w.userId, id)).project.revision, 2);
  } finally {
    await f.close();
  }
});
