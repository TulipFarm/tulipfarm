import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createFiles } from '@tulipfarm/files';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createAgentPlans } from '../src/plans.ts';
import { createChatTools } from '../src/tools.ts';
import { createPlanDocumentStore, type PreparedPlanDocument } from '../src/plan-document-store.ts';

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
    await documents.fail(w.id, created.id, approved, 'render');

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

async function planFiles(t: TestContext, { quota }: { quota?: number } = {}) {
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
  const files = createFiles(
    runtime,
    {
      putIfAbsent: async (key: string, body: Uint8Array) => {
        if (!stored.has(key)) stored.set(key, Buffer.from(body));
      },
      read,
      remove,
    },
    ...(quota ? [{ quotaBytes: quota }] : []),
  );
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
  const put = (body: string) => {
    const bytes = Buffer.from(body);
    const key = randomUUID();
    stored.set(key, bytes);
    return { key, size: bytes.length, sha256: sha256(bytes) };
  };
  const prepare = async (planId: string) => {
    const at = await documents.prepare(w.id, planId, 'auto', names);
    assert.ok(at);
    return at;
  };
  const drawn = (pdf: boolean) => ({
    html: put(`<p>${randomUUID()}</p>`),
    ...(pdf ? { pdf: put(`%PDF ${randomUUID()}`) } : {}),
    undrawn: [],
    stampTone: 'draft',
  });
  const objects = { read, remove };
  const publish = async (planId: string, at?: PreparedPlanDocument, result?: ReturnType<typeof drawn>) => {
    const prepared = at ?? (await prepare(planId));
    await documents.publish(w.id, planId, prepared, result ?? drawn(!!prepared.job.pdf), files, objects);
  };
  const save = async (planId: string) => {
    const saved = await documents.save(w.id, w.userId, planId);
    if (saved.status === 'saving') await publish(planId);
  };
  const start = async (title: string, projectId: string | null = null, saved = true) => {
    const chatId = randomUUID(),
      messageId = randomUUID(),
      turnId = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_conversations')} (id,owner_user_id,owner_membership_id,next_message_sequence,project_id) VALUES ($1,$2,$3,2,$4)`,
      [chatId, w.userId, w.membershipId, projectId],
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
    if (saved) await save(id);
    const { fileId } = await file(id);
    assert.equal(Boolean(fileId), saved);
    return { id, chatId, turnId, fileId: fileId as string };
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
  return {
    db,
    w,
    table,
    runtime,
    stored,
    files,
    plans,
    documents,
    names,
    view,
    file,
    exists,
    prepare,
    drawn,
    objects,
    publish,
    save,
    start,
    revise,
    forget,
  };
}

test('deleting a plan PDF forever detaches only the plan that used it', { timeout: 120000 }, async t => {
  const { db, w, table, files, view, file, exists, publish, save, start, revise, forget } = await planFiles(t);
  const detached = { fileId: null, fileDetached: true };

  const untouched = await start('Untouched plan');
  const deleted = await start('Deleted plan');
  await revise(deleted.id);
  await publish(deleted.id);
  await save(deleted.id);

  assert.deepEqual(await forget(deleted.fileId), { id: deleted.fileId, state: 'deleted' });
  assert.equal(await exists(deleted.fileId), false);
  assert.deepEqual(await file(deleted.id), detached);
  assert.equal((await view(deleted.id)).documentRender.status, 'ready', 'the plan page still opens');

  await revise(deleted.id);
  await publish(deleted.id);
  assert.deepEqual(await file(deleted.id), detached, 'a later revision does not bring the PDF back');

  await save(deleted.id);
  const recreated = await file(deleted.id);
  assert.ok(recreated.fileId && recreated.fileId !== deleted.fileId);
  assert.equal(recreated.fileDetached, false);

  await files.trash(w.id, w.userId, recreated.fileId, true);
  await save(deleted.id);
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

test('a plan PDF is saved only when its starter asks, from the plan as it is then', { timeout: 120000 }, async t => {
  const {
    db,
    w,
    table,
    stored,
    files,
    documents,
    view,
    file,
    prepare,
    drawn,
    objects,
    publish,
    start,
    revise,
    exists,
  } = await planFiles(t);
  const versions = async (id: string) => (await files.listVersions(w.id, w.userId, id)).versions.length;
  const render = async (id: string) => (await view(id)).documentRender;
  const plan = await start('On demand', null, false);

  await revise(plan.id);
  await publish(plan.id);
  assert.equal(
    (await db.platform.query(`SELECT 1 FROM ${table('tf_files')} WHERE kind='file'`)).rowCount,
    0,
    'new and changed plans save nothing to Files',
  );
  let state = await render(plan.id);
  assert.deepEqual([state.status, state.fileId, state.pdfStatus], ['ready', null, 'idle']);
  assert.equal(
    await documents.prepare(w.id, plan.id, 'auto', async () => new Map()),
    null,
    'a finished page is not redrawn',
  );

  const page = await documents.page(w.id, w.userId, plan.id, 2);
  assert.deepEqual(await documents.save(w.id, w.userId, plan.id), { status: 'saving', requested: true });
  assert.deepEqual(
    await documents.save(w.id, w.userId, plan.id),
    { status: 'saving', requested: false },
    'asking twice saves once',
  );
  assert.equal(await documents.claim(w.id, plan.id), true, 'a plan wake starts the save');
  assert.equal(await documents.claim(w.id, plan.id), false, 'only once');
  const first = await prepare(plan.id);
  assert.equal(first.job.pdf, true);
  state = await render(plan.id);
  assert.deepEqual([state.status, state.pdfStatus], ['ready', 'saving'], 'the page stays up while the PDF is saved');
  const result = drawn(true);
  await publish(plan.id, first, result);
  assert.deepEqual(await documents.page(w.id, w.userId, plan.id, 2), page, 'saving keeps the page people already have');
  assert.equal(stored.has(result.html.key), false, 'and drops the duplicate');
  assert.equal(stored.has(result.pdf!.key), false);
  const { fileId } = await file(plan.id);
  assert.deepEqual(await documents.saved(w.id, w.userId, plan.id), {
    status: 'ready',
    fileId,
    version: 1,
    current: true,
  });
  assert.deepEqual(await documents.save(w.id, w.userId, plan.id), {
    status: 'ready',
    fileId,
    version: 1,
    current: true,
  });
  await publish(plan.id, first, drawn(true));
  assert.equal(await versions(fileId), 1, 'a finished save delivered again adds nothing');

  await revise(plan.id);
  await publish(plan.id);
  state = await render(plan.id);
  assert.deepEqual(
    [state.fileId, state.fileVersion, state.fileCurrent],
    [fileId, 1, false],
    'a change leaves the PDF alone',
  );

  await documents.save(w.id, w.userId, plan.id);
  const overtaken = await prepare(plan.id);
  await revise(plan.id);
  const newest = await prepare(plan.id);
  assert.deepEqual(
    [newest.revision, newest.pdf],
    [overtaken.revision + 1, overtaken.pdf],
    'the newer plan takes over the save',
  );
  await publish(plan.id, newest);
  await publish(plan.id, overtaken);
  state = await render(plan.id);
  assert.deepEqual([state.fileId, state.fileVersion, state.fileCurrent, state.pdfStatus], [fileId, 2, true, 'idle']);
  assert.equal(await versions(fileId), 2);

  await revise(plan.id);
  await documents.save(w.id, w.userId, plan.id);
  const crashed = await prepare(plan.id);
  const content = drawn(true);
  await assert.rejects(
    documents.publish(
      w.id,
      plan.id,
      crashed,
      content,
      {
        ...files,
        addVersion: async (...input) => (await files.addVersion(...input), Promise.reject(new Error('crash'))),
      },
      { ...objects, remove: async () => {} },
    ),
    /crash/,
  );
  await publish(plan.id, crashed, content);
  state = await render(plan.id);
  assert.deepEqual([state.fileVersion, state.fileCurrent], [3, true]);
  assert.equal(await versions(fileId), 3, 'a save repeated after a crash adds one version');

  await revise(plan.id);
  await publish(plan.id);
  await documents.save(w.id, w.userId, plan.id);
  await prepare(plan.id);
  assert.deepEqual(await documents.stalled(w.id), []);
  await db.platform.query(
    `UPDATE ${table('tf_agent_plans')} SET document_pdf_dispatched_at=clock_timestamp()-interval '11 minutes' WHERE id=$1`,
    [plan.id],
  );
  assert.deepEqual(await documents.stalled(w.id), [plan.id], 'a save that stopped is picked up again');

  await documents.fail(w.id, plan.id, await prepare(plan.id), 'render');
  state = await render(plan.id);
  assert.deepEqual(
    [state.status, state.error, state.pdfStatus, state.pdfError],
    ['ready', null, 'failed', 'render'],
    'a failed PDF does not make the page out of date',
  );
  await documents.save(w.id, w.userId, plan.id);
  await publish(plan.id, await prepare(plan.id), { ...drawn(false), pdf: null } as never);
  assert.deepEqual(await documents.saved(w.id, w.userId, plan.id), { status: 'failed', error: 'too-large' });

  await documents.save(w.id, w.userId, plan.id);
  const during = await prepare(plan.id);
  await files.trash(w.id, w.userId, fileId, true);
  assert.equal((await render(plan.id)).fileId, null, 'a PDF in Trash is not offered');
  await publish(plan.id, during);
  const replaced = await file(plan.id);
  assert.ok(replaced.fileId && replaced.fileId !== fileId, 'a PDF trashed during a save is replaced');
  assert.equal(await exists(fileId), true);
});

test('project members read the page without a PDF, and only the starter saves one', { timeout: 120000 }, async t => {
  const { db, w, table, documents, prepare, publish, start, revise, save } = await planFiles(t);
  const person = async () => {
    const [userId, membershipId] = [randomUUID(), randomUUID()];
    await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      membershipId,
      userId,
    ]);
    return { userId, membershipId };
  };
  const [member, outsider] = [await person(), await person()];
  const projectId = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_projects')} (id,name,creator_membership_id) VALUES ($1,'Launch',$2)`,
    [projectId, w.membershipId],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_project_members')} (project_id,membership_id,role) VALUES ($1,$2,'manager'),($1,$3,'member')`,
    [projectId, w.membershipId, member.membershipId],
  );
  const plan = await start('Shared plan', projectId, false);
  assert.ok(await documents.page(w.id, member.userId, plan.id, 1));
  await assert.rejects(documents.page(w.id, outsider.userId, plan.id, 1), AccessDenied);
  await assert.rejects(documents.save(w.id, member.userId, plan.id), /not-starter/);
  await assert.rejects(documents.save(w.id, outsider.userId, plan.id), AccessDenied);
  await assert.rejects(documents.saved(w.id, outsider.userId, plan.id), AccessDenied);

  const grants = async (fileId: string) =>
    (
      await db.platform.query(`SELECT 1 FROM ${table('tf_file_grants')} WHERE item_id=$1 AND subject_id=$2`, [
        fileId,
        member.membershipId,
      ])
    ).rowCount;
  await save(plan.id);
  const { fileId } = (
    await db.platform.query(`SELECT document_file_id AS "fileId" FROM ${table('tf_agent_plans')} WHERE id=$1`, [
      plan.id,
    ])
  ).rows[0];
  assert.equal(await grants(fileId), 1);
  await db.platform.query(`UPDATE ${table('tf_project_members')} SET removed_at=now() WHERE membership_id=$1`, [
    member.membershipId,
  ]);
  await revise(plan.id);
  await publish(plan.id, await prepare(plan.id));
  assert.equal(await grants(fileId), 0, 'a page update still ends access for people who left the project');
  await assert.rejects(documents.page(w.id, member.userId, plan.id, 1), AccessDenied);
});

test('a saved PDF reaches only project members who can read what the plan used', { timeout: 120000 }, async t => {
  const { db, w, table, files, prepare, publish, start, revise, save } = await planFiles(t);
  const person = async () => {
    const [userId, membershipId] = [randomUUID(), randomUUID()];
    await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      membershipId,
      userId,
    ]);
    return { userId, membershipId };
  };
  const [reader, other] = [await person(), await person()];
  const projectId = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_projects')} (id,name,creator_membership_id) VALUES ($1,'Launch',$2)`,
    [projectId, w.membershipId],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_project_members')} (project_id,membership_id,role) VALUES ($1,$2,'manager'),($1,$3,'member'),($1,$4,'member')`,
    [projectId, w.membershipId, reader.membershipId, other.membershipId],
  );
  const sourceId = randomUUID();
  await files.upload(
    w.id,
    w.userId,
    sourceId,
    { name: 'Salaries.txt', parentId: null, mediaType: 'text/plain' },
    Buffer.from('private'),
  );
  const allow = (membershipId: string) =>
    db.platform.query(
      `INSERT INTO ${table('tf_file_grants')} (item_id,subject_kind,subject_id,role) VALUES ($1,'individual',$2,'viewer')`,
      [sourceId, membershipId],
    );
  await allow(reader.membershipId);
  const plan = await start('Private source', projectId, false);
  const callId = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,1,'files.read','completed')`,
    [callId, plan.chatId, plan.turnId],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_conversation_execution_steps')} (call_id,turn_id,call,sources,output) VALUES ($1,$2,$3,$4,'{}')`,
    [
      callId,
      plan.turnId,
      { tool: 'files.read' },
      JSON.stringify([{ kind: 'library-file', fileId: sourceId, membershipId: w.membershipId, read: null }]),
    ],
  );
  await save(plan.id);
  const { fileId } = (
    await db.platform.query(`SELECT document_file_id AS "fileId" FROM ${table('tf_agent_plans')} WHERE id=$1`, [
      plan.id,
    ])
  ).rows[0];
  assert.ok(await files.download(w.id, reader.userId, fileId));
  await assert.rejects(files.download(w.id, other.userId, fileId), AccessDenied);

  await db.platform.query(`DELETE FROM ${table('tf_file_grants')} WHERE item_id=$1`, [sourceId]);
  await allow(other.membershipId);
  await revise(plan.id);
  await publish(plan.id, await prepare(plan.id));
  assert.ok(await files.download(w.id, other.userId, fileId), 'a page update shares with people who can now read it');
  await assert.rejects(
    files.download(w.id, reader.userId, fileId),
    AccessDenied,
    'and ends access for those who cannot',
  );
});

test('a first save that stops part way finishes when it is tried again', { timeout: 120000 }, async t => {
  const { db, w, table, files, documents, prepare, drawn, objects, publish, start, revise } = await planFiles(t);
  const pdfs = async () =>
    (await db.platform.query(`SELECT id FROM ${table('tf_files')} WHERE kind='file' ORDER BY created_at`)).rows.map(
      row => row.id,
    );
  const interrupted = (planId: string, at: PreparedPlanDocument, result: ReturnType<typeof drawn>, filed: boolean) =>
    assert.rejects(
      documents.publish(
        w.id,
        planId,
        at,
        result,
        {
          ...files,
          createDerived: async (...input: Parameters<typeof files.createDerived>) => {
            if (filed) await files.createDerived(...input);
            throw new Error('crash');
          },
        },
        objects,
      ),
      /crash/,
    );

  for (const filed of [false, true]) {
    const before = await pdfs();
    const plan = await start(`Stopped ${filed}`, null, false);
    await documents.save(w.id, w.userId, plan.id);
    const at = await prepare(plan.id);
    const result = drawn(true);
    await interrupted(plan.id, at, result, filed);
    await publish(plan.id, at, result);
    const saved = await documents.saved(w.id, w.userId, plan.id);
    assert.deepEqual([saved.status, 'version' in saved && saved.version], ['ready', 1]);
    assert.equal((await pdfs()).length, before.length + 1);
  }

  const plan = await start('Changed after stopping', null, false);
  await documents.save(w.id, w.userId, plan.id);
  const before = await pdfs();
  await interrupted(plan.id, await prepare(plan.id), drawn(true), true);
  await revise(plan.id);
  await publish(plan.id, await prepare(plan.id));
  const saved = await documents.saved(w.id, w.userId, plan.id);
  assert.deepEqual([saved.status, 'current' in saved && saved.current], ['ready', true]);
  assert.equal((await pdfs()).length, before.length + 1, 'the PDF already in Files is used');
});

test('a page whose checks use sources a reader cannot open is refused', { timeout: 120000 }, async t => {
  const { db, w, table, documents, start } = await planFiles(t);
  const plan = await start('Checked plan', null, false);
  assert.ok(await documents.page(w.id, w.userId, plan.id, 1));
  await db.platform.query(
    `UPDATE ${table('tf_agent_plans')} SET planning=jsonb_set(planning,'{prerequisites}',$2::jsonb) WHERE id=$1`,
    [
      plan.id,
      JSON.stringify([
        {
          key: 'hidden',
          title: 'Hidden check',
          tasks: ['work'],
          status: 'verified',
          evidence: [{ callId: randomUUID(), summary: 'Read something private.' }],
        },
      ]),
    ],
  );
  await assert.rejects(documents.page(w.id, w.userId, plan.id, 1), AccessDenied);
  await assert.rejects(documents.save(w.id, w.userId, plan.id), AccessDenied);
});

test('a plan PDF that does not fit in Files leaves the page in place', { timeout: 120000 }, async t => {
  const { w, view, documents, start, save } = await planFiles(t, { quota: 1 });
  const plan = await start('Full storage', null, false);
  await save(plan.id);
  assert.deepEqual(await documents.saved(w.id, w.userId, plan.id), { status: 'failed', error: 'quota' });
  assert.equal((await view(plan.id)).documentRender.status, 'ready');
});

test('plans.pdf saves the plan and returns its file, and says why when it cannot', { timeout: 120000 }, async t => {
  const { db, w, table, runtime, documents, file, prepare, publish, start, revise } = await planFiles(t);
  let render: (planId: string) => Promise<void> = publish;
  let wakes = 0;
  const tools = createChatTools(runtime, {
    telemetryRuntime: 'chat',
    wakePlan: async (_workspaceId: string, planId: string) => {
      wakes++;
      await render(planId);
    },
  });
  const plan = await start('Ask in chat', null, false);
  const other = await start('Another chat', null, false);
  const call = async (planId: string) =>
    (
      await tools.invokeWithSources(
        {
          workspaceId: w.id,
          actor: { kind: 'human', userId: w.userId, membershipId: w.membershipId },
          callId: randomUUID(),
          origin: { conversationId: plan.chatId, turnId: plan.turnId, sources: [] },
        },
        { tool: 'plans.pdf', planId },
      )
    ).result as Record<string, unknown>;

  for (const lifecycle of ['draft', 'paused', 'completed']) {
    await db.platform.query(`UPDATE ${table('tf_agent_plans')} SET lifecycle=$2 WHERE id=$1`, [plan.id, lifecycle]);
    const saved = await call(plan.id);
    assert.deepEqual([saved.status, saved.fileId], ['ready', (await file(plan.id)).fileId], lifecycle);
  }
  assert.equal(wakes, 1, 'an unchanged plan is not saved again');

  await db.platform.query(`UPDATE ${table('tf_agent_plans')} SET lifecycle='draft' WHERE id=$1`, [plan.id]);
  render = async planId => documents.fail(w.id, planId, await prepare(planId), 'render');
  await revise(plan.id);
  await publish(plan.id);
  const failed = await call(plan.id);
  assert.equal(failed.error, 'render');
  assert.equal(typeof failed.instruction, 'string');
  assert.equal(failed.fileId, undefined);

  await assert.rejects(call(other.id), AccessDenied);
  assert.equal((await file(other.id)).fileId, null);
});
