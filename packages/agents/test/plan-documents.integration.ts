import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createFiles } from '@tulipfarm/files';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createAgentPlans } from '../src/plans.ts';
import { createPlanDocumentStore } from '../src/plan-document-store.ts';

test(
  'an approved plan pauses for a starter change, keeps running through its own changes, and documents what changed since approval',
  { timeout: 60000 },
  async t => {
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
    const plans = createAgentPlans(runtime);
    const documents = createPlanDocumentStore(runtime);
    const names = async ids => new Map(ids.map(id => [id, 'Starter']));

    const chatId = randomUUID(),
      messageId = randomUUID(),
      turnId = randomUUID(),
      callId = randomUUID();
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
    await db.platform.query(
      `INSERT INTO ${table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,1,'slack.resolve','completed')`,
      [callId, chatId, turnId],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_conversation_execution_steps')} (call_id,turn_id,call,sources,output) VALUES ($1,$2,$3,'[]',$4)`,
      [callId, turnId, { tool: 'slack.resolve' }, { result: { available: true, channel: 'C_SYNTHETIC' }, sources: [] }],
    );

    const reviewMode = mode => db.platform.query(`UPDATE ${table('tf_action_review')} SET mode=$1 WHERE id=1`, [mode]);
    await reviewMode('legacy');
    const prerequisite = {
      key: 'slack',
      title: 'Slack access',
      tasks: ['agent'],
      status: 'unknown',
      evidence: [],
      reason: 'Resolve the channel first.',
    };
    const planning = {
      requirements: [{ key: 'triage', description: 'An active triage agent', tasks: ['agent'] }],
      prerequisites: [prerequisite],
      verificationTask: 'verify',
    };
    const created = await plans.create(
      w.id,
      w.userId,
      chatId,
      randomUUID(),
      {
        title: 'Alert triage',
        planning,
        document: { summary: 'Set up alert triage.', risks: [{ risk: 'Noise', mitigation: 'Tune the filters.' }] },
        tasks: [
          { key: 'agent', title: 'Create the agent', assignee: { kind: 'coordinator' }, criteria: ['Agent is active'] },
          {
            key: 'verify',
            title: 'Verify the request',
            assignee: { kind: 'coordinator' },
            criteria: ['All requirements met'],
            dependsOn: ['agent'],
          },
        ],
      },
      turnId,
    );
    let view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.contentRevision, 1);
    assert.equal(view.document.summary, 'Set up alert triage.');
    assert.equal(view.approval, null);

    const draft = await documents.prepare(w.id, created.id, 'auto', names);
    assert.deepEqual([draft.revision, draft.generation], [1, 0]);
    assert.equal(draft.job.model.approval, null);
    assert.deepEqual(draft.job.model.changes, [], 'a plan never approved lists no changes');
    assert.deepEqual(
      draft.job.model.prerequisites.map(({ key, title, status }) => ({ key, title, status })),
      [{ key: 'slack', title: 'Slack access', status: 'unknown' }],
    );
    assert.doesNotMatch(
      JSON.stringify(draft.job),
      /Resolve the channel first/,
      'the saved document leaves out the reason a check is unresolved',
    );

    const approve = (revision, expectedVersion) =>
      plans.control(w.id, w.userId, created.id, {
        requestId: randomUUID(),
        action: 'approve',
        expectedVersion,
        contentRevision: revision,
        timeZone: 'Asia/Kolkata',
      });
    await approve(1, view.version);
    view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.lifecycle, 'active');
    assert.equal(view.approval.revision, 1);

    const approved = await documents.prepare(w.id, created.id, 'auto', names);
    assert.deepEqual([approved.revision, approved.generation], [1, 1], 'approval renders the revision again');
    assert.equal(approved.job.model.approval.revision, 1);
    assert.deepEqual(approved.job.model.changes, [], 'the first approval has no changes since approval');
    await documents.fail(w.id, created.id, approved, 'render');
    assert.equal(
      await documents.prepare(w.id, created.id, 'auto', names),
      null,
      'a failed rendering waits for a retry',
    );
    view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.documentRender.revision, 1);
    assert.equal(view.documentRender.status, 'failed');
    assert.equal(view.documentRender.error, 'render');
    assert.equal(view.documentRender.pageRevision, null, 'no page was ever drawn');
    assert.equal((await documents.prepare(w.id, created.id, 'retry', names)).generation, 1);
    await documents.fail(w.id, created.id, approved, 'too-large');
    assert.equal(
      await documents.retry(w.id, w.userId, created.id),
      null,
      'a revision too large to save is not rendered again',
    );

    await plans.update(w.id, w.userId, created.id, randomUUID(), {
      expectedVersion: view.version,
      planning: {
        ...planning,
        prerequisites: [
          { ...prerequisite, status: 'verified', evidence: [{ callId, summary: 'Read the live prerequisite.' }] },
        ],
      },
    });
    view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.contentRevision, 2);
    assert.equal(view.lifecycle, 'active');
    assert.equal(view.awaitingApproval, false);

    await plans.update(w.id, w.userId, created.id, randomUUID(), {
      expectedVersion: view.version,
      document: { summary: 'Set up alert triage for the support team.' },
    });
    view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.contentRevision, 3);
    assert.equal(view.lifecycle, 'paused');
    assert.equal(view.pause, 'awaiting-approval');
    assert.equal(view.awaitingApproval, true);
    assert.deepEqual(
      view.document.risks,
      [{ risk: 'Noise', mitigation: 'Tune the filters.' }],
      'an update keeps the sections it does not replace',
    );
    assert.deepEqual(
      view.changesSinceApproval.map(({ revision, changeKind }) => [revision, changeKind]),
      [
        [2, 'runtime'],
        [3, 'starter'],
      ],
    );
    await assert.rejects(
      plans.control(w.id, w.userId, created.id, {
        requestId: randomUUID(),
        action: 'resume',
        expectedVersion: view.version,
      }),
      /approval-required/,
    );

    const changed = await documents.prepare(w.id, created.id, 'auto', names);
    assert.deepEqual([changed.revision, changed.generation], [3, 1]);
    assert.equal(changed.job.model.approval.revision, 1);
    const origins = changed.job.model.changes.map(change => change.origin);
    assert.ok(origins.includes('runtime') && origins.includes('starter'), JSON.stringify(changed.job.model.changes));
    assert.deepEqual(
      origins,
      [...origins].sort((a, b) => (a === b ? 0 : a === 'runtime' ? -1 : 1)),
      'each step since the approved revision is listed in order, with who made it',
    );

    await assert.rejects(approve(2, view.version), /revision-conflict/, 'an older revision cannot be approved');
    await approve(3, view.version);
    view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.lifecycle, 'active');
    assert.equal(view.approval.revision, 3);
    assert.deepEqual(view.changesSinceApproval, []);
    const reapproved = await documents.prepare(w.id, created.id, 'auto', names);
    assert.deepEqual([reapproved.revision, reapproved.generation], [3, 2]);
    assert.deepEqual(reapproved.job.model.changes, [], 'changes are listed since the latest approval only');
    assert.deepEqual(
      (
        await db.platform.query(
          `SELECT revision, generation, status FROM ${table('tf_agent_plan_documents')} WHERE plan_id=$1 ORDER BY revision, generation`,
          [created.id],
        )
      ).rows,
      [
        { revision: 1, generation: 0, status: 'failed' },
        { revision: 1, generation: 1, status: 'failed' },
        { revision: 3, generation: 1, status: 'failed' },
        { revision: 3, generation: 2, status: 'rendering' },
      ],
      'renderings that never finished are superseded by the newest',
    );

    await reviewMode('auto');
    view = await plans.read(w.id, w.userId, created.id);
    await plans.update(w.id, w.userId, created.id, randomUUID(), {
      expectedVersion: view.version,
      document: { summary: 'Set up alert triage for two teams.' },
    });
    view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.lifecycle, 'active', 'auto mode keeps an approved plan running after an edit');
    assert.equal(view.awaitingApproval, false);
    assert.equal(view.autoReview, true);
    assert.equal(view.approval.revision, 3, 'auto mode records no approval');

    await reviewMode('legacy');
    await plans.update(w.id, w.userId, created.id, randomUUID(), {
      expectedVersion: view.version,
      document: { summary: 'Set up alert triage for three teams.' },
    });
    assert.equal((await plans.read(w.id, w.userId, created.id)).awaitingApproval, true);
    await reviewMode('auto');
    view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.awaitingApproval, false, 'a plan that was waiting stops asking after the switch to auto');
    await plans.control(w.id, w.userId, created.id, {
      requestId: randomUUID(),
      action: 'resume',
      expectedVersion: view.version,
    });
    view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.lifecycle, 'active');
    assert.equal(view.approval.revision, 3);
  },
);

test('deleting a plan PDF forever detaches only the plan that used it', { timeout: 120000 }, async t => {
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
  const table = (name: string) => `"${w.names.schema}".${name}`;
  const stored = new Map<string, Buffer>();
  const read = async (key: string) => {
    const body = stored.get(key);
    if (!body) throw new Error('missing');
    return body;
  };
  const remove = async (key: string) => {
    stored.delete(key);
  };
  const files = createFiles(runtime, {
    putIfAbsent: async (key: string, body: Uint8Array) => {
      if (!stored.has(key)) stored.set(key, Buffer.from(body));
    },
    read,
    remove,
  });
  const plans = createAgentPlans(runtime);
  const documents = createPlanDocumentStore(runtime);
  const names = async (ids: string[]) => new Map(ids.map(id => [id, 'Starter']));
  const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
  await db.platform.query(`UPDATE ${table('tf_action_review')} SET mode='auto' WHERE id=1`);

  const view = (planId: string) => plans.read(w.id, w.userId, planId);
  const file = async (planId: string) => {
    const { fileId, fileDetached } = (
      await db.platform.query(
        `SELECT document_file_id AS "fileId", document_file_detached AS "fileDetached" FROM ${table('tf_agent_plans')} WHERE id=$1`,
        [planId],
      )
    ).rows[0];
    return { fileId, fileDetached };
  };
  const exists = async (id: string) =>
    (await db.platform.query(`SELECT 1 FROM ${table('tf_files')} WHERE id=$1`, [id])).rowCount === 1;
  const publish = async (planId: string, mode: 'auto' | 'recreate' = 'auto') => {
    const at = await documents.prepare(w.id, planId, mode, names);
    assert.ok(at);
    const html = Buffer.from(`<p>${randomUUID()}</p>`);
    const pdf = Buffer.from(`%PDF ${randomUUID()}`);
    const key = randomUUID();
    stored.set(key, pdf);
    await documents.publish(
      w.id,
      planId,
      at,
      {
        html: { key: randomUUID(), size: html.length, sha256: sha256(html) },
        pdf: { key, size: pdf.length, sha256: sha256(pdf) },
        stampTone: 'draft',
      },
      files,
      { read, remove },
    );
  };
  const start = async (title: string) => {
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
    const { id } = await plans.create(
      w.id,
      w.userId,
      chatId,
      randomUUID(),
      {
        title,
        planning: {
          requirements: [{ key: 'done', description: 'The work is done', tasks: ['work'] }],
          prerequisites: [],
          verificationTask: 'verify',
        },
        document: { summary: title },
        tasks: [
          { key: 'work', title: 'Do the work', assignee: { kind: 'coordinator' }, criteria: ['Done'] },
          {
            key: 'verify',
            title: 'Verify the request',
            assignee: { kind: 'coordinator' },
            criteria: ['All requirements met'],
            dependsOn: ['work'],
          },
        ],
      },
      turnId,
    );
    await publish(id);
    const { fileId } = await file(id);
    assert.ok(fileId);
    return { id, fileId: fileId as string };
  };
  const revise = async (planId: string) =>
    plans.update(w.id, w.userId, planId, randomUUID(), {
      expectedVersion: (await view(planId)).version,
      document: { summary: `Revised ${randomUUID()}` },
    });
  const forget = async (id: string) => {
    await files.trash(w.id, w.userId, id, true);
    return files.deleteForever(w.id, w.userId, id);
  };
  const detached = { fileId: null, fileDetached: true };

  const untouched = await start('Untouched plan');
  const deleted = await start('Deleted plan');
  await revise(deleted.id);
  await publish(deleted.id);

  assert.deepEqual(await forget(deleted.fileId), { id: deleted.fileId, state: 'deleted' });
  assert.equal(await exists(deleted.fileId), false);
  assert.deepEqual(await file(deleted.id), detached);
  assert.equal((await view(deleted.id)).documentRender.status, 'ready', 'the plan page still opens');

  await revise(deleted.id);
  await publish(deleted.id);
  assert.deepEqual(await file(deleted.id), detached, 'a later revision does not bring the PDF back');

  await documents.recreate(w.id, w.userId, deleted.id);
  await publish(deleted.id, 'recreate');
  const recreated = await file(deleted.id);
  assert.ok(recreated.fileId && recreated.fileId !== deleted.fileId);
  assert.equal(recreated.fileDetached, false);

  await files.trash(w.id, w.userId, recreated.fileId, true);
  await documents.recreate(w.id, w.userId, deleted.id);
  await publish(deleted.id, 'recreate');
  const latest = await file(deleted.id);
  assert.ok(latest.fileId && latest.fileId !== recreated.fileId);
  assert.equal((await files.deleteForever(w.id, w.userId, recreated.fileId)).state, 'deleted');
  assert.deepEqual(await file(deleted.id), latest, 'deleting a replaced PDF leaves the current one linked');

  const stuck = await start('Stuck plan');
  await db.platform.query(
    `UPDATE ${table('tf_files')} SET trashed_at=clock_timestamp(), deleting_at=clock_timestamp(), deletion_failed_at=clock_timestamp() WHERE id=$1`,
    [stuck.fileId],
  );
  assert.deepEqual(await files.sweepDeletions(w.id), { attempted: 1, failed: 0 });
  assert.equal(await exists(stuck.fileId), false);
  assert.deepEqual(await file(stuck.id), detached);

  const foldered = await start('Plan in a folder');
  const folderId = randomUUID();
  await files.createFolder(w.id, w.userId, folderId, { name: 'Old plans', parentId: null });
  const { fingerprint } = await files.previewMove(w.id, w.userId, foldered.fileId, folderId);
  await files.move(w.id, w.userId, foldered.fileId, folderId, fingerprint);
  assert.equal((await forget(folderId)).state, 'deleted');
  assert.equal(await exists(foldered.fileId), false);
  assert.deepEqual(await file(foldered.id), detached);

  assert.deepEqual(await file(untouched.id), { fileId: untouched.fileId, fileDetached: false });
  assert.equal(await exists(untouched.fileId), true);
});
