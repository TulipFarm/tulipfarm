import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { registerExtension } from '@tulipfarm/extensions';
import { creditAccountExtension } from '@tulipfarm/workspace-storage/credit-account';
import { inTransaction } from '@tulipfarm/workspace-storage/provisioning';
import { createApp, putAppGrant } from '@tulipfarm/apps/store';
import { startObjectStore } from '../../../packages/apps/test/object-store.ts';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import { AccessDenied } from '@tulipfarm/access';
import { createTableService } from '@tulipfarm/tables/service';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { activateGeneration, createGeneration } from '@tulipfarm/tables/store';
import { connect } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { appEditingFromEnvironment } from '../src/app-editing-composition.ts';
import { createConversationActivities } from '../src/conversation-activities.ts';
import { useModelCatalog } from './model-catalog-fixture.ts';
import {
  anthropicChat,
  anthropicText,
  completionReply,
  isCompletionRequest,
  isTitleRequest,
} from './native-chat-fixture.ts';

await registerExtension(creditAccountExtension, { app: 'worker', env: {} });

test('chat creates, shares, approves and stops sharing data views', { timeout: 240000 }, async t => {
  const f = await conversationFixture();
  const objects = await startObjectStore();
  const endpoint = await objects.storage.client.config.endpoint();
  const env = {
    ANTHROPIC_API_KEY: 'synthetic-test-key',
    TULIPFARM_OBJECT_STORAGE_APPS_BUCKET: objects.storage.bucket,
    TULIPFARM_OBJECT_STORAGE_ENDPOINT: `http://${endpoint.hostname}:${endpoint.port}`,
    TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID: 'test',
    TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY: 'test',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(useModelCatalog());
  let migration;
  const transcript = [];
  t.after(async () => {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await migration?.end();
    await objects.close();
    await f.close();
    if (process.env.DATA_VIEW_TRANSCRIPT)
      await writeFile(process.env.DATA_VIEW_TRANSCRIPT, `${JSON.stringify(transcript, null, 2)}\n`);
  });

  const w = f.workspace;
  const schema = w.names.schema;
  const query = (sql, values = []) => f.db.platform.query(sql, values);
  const platform = { client: f.db.platform, schema };
  const admin = { userId: w.userId, membershipId: w.membershipId };
  const editor = { userId: randomUUID(), membershipId: randomUUID() };
  const outsider = { userId: randomUUID(), membershipId: randomUUID() };
  for (const person of [editor, outsider])
    await query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
      person.membershipId,
      person.userId,
    ]);

  const app = async (slug, kind, createdBy) =>
    (await createApp(platform, { id: randomUUID(), kind, slug, title: slug, createdBy })).app.id;
  const blog = await app('blog', 'public', admin.membershipId);
  const other = await app('other', 'public', admin.membershipId);
  const internal = await app('internal', 'private', admin.membershipId);
  const editorsOwn = await app('editors-own', 'public', editor.membershipId);
  await query(`DELETE FROM ${f.table('tf_app_grants')} WHERE app_id=$1 AND membership_id IS DISTINCT FROM $2`, [
    editorsOwn,
    editor.membershipId,
  ]);
  await putAppGrant(platform, {
    appId: blog,
    grantee: { kind: 'member', membershipId: editor.membershipId },
    role: 'edit',
    grantedBy: admin.membershipId,
  });

  const field = label => ({ id: randomUUID(), label, required: false, kind: 'text', maxLength: 200 });
  const title = field('Title');
  const status = field('Status');
  const secret = field('Internal notes');
  const tableId = randomUUID();
  const teamId = randomUUID();
  await query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Content')`, [teamId]);
  migration = await connect(f.db.login(w, 'migration'));
  await inTransaction(migration, async client => {
    await client.query(`SET LOCAL ROLE "${w.names.customOwner}"`);
    const tx = { client, schema };
    const definition = {
      formatVersion: 2,
      id: tableId,
      owningTeamId: teamId,
      label: 'Blog posts',
      fields: [title, status, secret],
      uniqueKeys: [],
    };
    const generation = await createGeneration(tx, { definition, revision: 'a'.repeat(40) });
    await activateGeneration(tx, { generationId: generation.id, expectedActiveGenerationId: null });
  });

  const setMode = mode =>
    mode === 'auto'
      ? query(
          `UPDATE ${f.table('tf_action_review')} SET mode='auto',rule=NULL,interpretation=NULL,actions='{}' WHERE id=1`,
        )
      : query(
          `UPDATE ${f.table('tf_action_review')} SET mode='ask',rule='Ask first',interpretation='Ask first',actions=ARRAY['create-table'] WHERE id=1`,
        );
  const grant = async viewId =>
    (await query(`SELECT shared_by, approved_by FROM ${f.table('tf_app_data_view_grants')} WHERE view_id=$1`, [viewId]))
      .rows[0] ?? null;

  async function chat(person, appId) {
    const chatId = randomUUID();
    await f.store.create(w.id, person.userId, { chatId, commandId: randomUUID() });
    if (appId) await query(`UPDATE ${f.table('tf_conversations')} SET app_id=$2 WHERE id=$1`, [chatId, appId]);
    return { chatId, person };
  }
  async function say(on, prompt, call, reply = 'Done.') {
    const calls = [call ?? []].flat();
    let result;
    let step = 0;
    const sent = await f.store.send(w.id, on.person.userId, on.chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      model: 'claude-sonnet',
      parts: [{ kind: 'text', text: prompt }],
    });
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      const body = JSON.parse(options.body);
      if (isTitleRequest(body)) return Response.json(anthropicText('Blog'));
      if (isCompletionRequest(body)) return Response.json(completionReply('anthropic'));
      step += 1;
      if (step <= calls.length) return Response.json(anthropicChat({ kind: 'tool', call: calls[step - 1] }));
      if (step === calls.length + 1 && calls.length) {
        const block = body.messages.flatMap(message => message.content).findLast(part => part.type === 'tool_result');
        const text = typeof block.content === 'string' ? block.content : block.content.map(part => part.text).join('');
        result = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      }
      return Response.json(anthropicChat({ kind: 'answer', text: reply }));
    });
    const apps = appEditingFromEnvironment(f.runtime, {
      start: async () => {},
      builders: () => ({ command: undefined, server: undefined }),
    });
    await createConversationActivities(f.runtime, ...Array.from({ length: 12 }), apps).processConversationReply({
      workspaceId: w.id,
      conversationId: on.chatId,
      turnId: sent.turnId,
      generation: 0,
    });
    t.mock.restoreAll();
    transcript.push({ prompt, call: call ?? null, result: result ?? null, reply });
    return result;
  }

  const draft = {
    tableId,
    fieldIds: [title.id],
    predicate: { all: [{ fieldId: status.id, op: 'eq', operand: { kind: 'value', value: 'Published' } }] },
    actions: ['read'],
  };
  const create = extra => ({ tool: 'apps.data.create', ...draft, ...extra });
  const share = viewId => ({ tool: 'apps.data.share', viewId });
  const approve = viewId => ({ tool: 'apps.data.approve', viewId });
  const revoke = viewId => ({ tool: 'apps.data.revoke', viewId });
  const newView = async on => (await say(on, 'Create a data view of published posts.', create())).id;
  const asking = 'Share the Blog posts data view with this app?';

  await setMode('auto');

  await t.test('creating a view reports what it covers and gives the app no access', async () => {
    const made = await say(await chat(admin, blog), 'Create a data view of published posts.', create());
    assert.equal(made.table, 'Blog posts');
    assert.deepEqual(made.actions, ['read']);
    assert.deepEqual(
      made.fields.map(entry => entry.label),
      ['Title'],
    );
    assert.equal(made.access, 'not-shared');
    assert.equal(await grant(made.id), null);
  });

  await t.test('nobody creates a view for an app or table they cannot manage', async () => {
    assert.equal((await say(await chat(outsider, blog), 'Create a data view.', create())).error, 'forbidden');
    assert.equal((await say(await chat(editor, blog), 'Create a data view.', create())).error, 'forbidden');
    assert.equal((await say(await chat(admin, internal), 'Create a data view.', create())).error, 'forbidden');
    const { rows } = await query(
      `SELECT count(*)::int AS n FROM ${f.table('tf_app_data_views')} WHERE created_by<>$1 OR app_id=$2`,
      [admin.membershipId, internal],
    );
    assert.equal(rows[0].n, 0);
  });

  await t.test('a view with a rule that could leak a hidden field is refused with a reason', async () => {
    const refused = await say(
      await chat(admin, blog),
      'Create a data view.',
      create({
        predicate: { all: [{ fieldId: secret.id, op: 'gt', operand: { kind: 'parameter', name: 'guess' } }] },
      }),
    );
    assert.equal(refused.error, 'definition-invalid');
    assert.match(refused.message, /parameter/i);
  });

  await t.test('in Auto, an admin asking to share shares and approves at once', async () => {
    const on = await chat(admin, blog);
    const id = await newView(on);
    const shared = await say(on, 'Share it with the app.', share(id));
    assert.equal(shared.access, 'approved');
    assert.deepEqual(await grant(id), { shared_by: admin.membershipId, approved_by: admin.membershipId });
    const stopped = await say(on, 'Stop sharing it.', revoke(id));
    assert.equal(stopped.access, 'not-shared');
    assert.equal(await grant(id), null);
  });

  await t.test(
    "in Auto, an admin sharing a view an editor already shared approves it, as on the app's page",
    async () => {
      const on = await chat(admin, blog);
      const id = await newView(on);
      await query(`INSERT INTO ${f.table('tf_app_data_view_grants')}(view_id,shared_by) VALUES($1,$2)`, [
        id,
        editor.membershipId,
      ]);
      assert.equal((await say(on, 'Share it with the app.', share(id))).access, 'approved');
      assert.deepEqual(await grant(id), { shared_by: editor.membershipId, approved_by: admin.membershipId });
    },
  );

  await t.test('in Auto, a request to hold still waits', async () => {
    const on = await chat(admin, blog);
    const id = await newView(on);
    const held = await say(on, 'Get the data view ready but do not share it yet.', share(id), asking);
    assert.equal(held.status, 'waiting-approval');
    assert.equal(await grant(id), null);
    assert.equal((await say(on, 'Yes, share it.', share(id))).access, 'approved');
  });

  await t.test("another app's view cannot be shared, approved or stopped from this app's chat", async () => {
    const id = await newView(await chat(admin, other));
    const on = await chat(admin, blog);
    for (const call of [share(id), approve(id), revoke(id)])
      assert.equal((await say(on, 'Do it for this data view.', call)).error, 'not-found');
    assert.equal(await grant(id), null);
  });

  await t.test(
    'after a chat share the live app reads only the matching rows and listed fields, until it stops',
    async () => {
      const service = createTableService(f.runtime, { readableFiles: async () => new Set() }, commonCompatibility);
      const text = value => ({ kind: 'text', value });
      for (const [name, state] of [
        ['Hello world', 'Published'],
        ['Secret launch', 'Draft'],
      ])
        await service.mutate(
          w.id,
          { kind: 'human', ...admin },
          {
            kind: 'create',
            tableId,
            revision: 'a'.repeat(40),
            recordId: randomUUID(),
            values: { [title.id]: text(name), [status.id]: text(state), [secret.id]: text('private') },
          },
        );
      const build = 'b'.repeat(64);
      const releaseId = randomUUID();
      await query(
        `INSERT INTO ${f.table('tf_app_builds')}(id,app_id,commit,recipe,builder,status,manifest_digest,requested_by)
       VALUES($1,$2,$3,'{}','test','succeeded',$4,$5)`,
        [build, blog, 'c'.repeat(40), 'd'.repeat(64), admin.membershipId],
      );
      await query(
        `INSERT INTO ${f.table('tf_app_releases')}(id,app_id,number,build_id,commit,manifest_digest,published_by)
       VALUES($1,$2,1,$3,$4,$5,$6)`,
        [releaseId, blog, build, 'c'.repeat(40), 'd'.repeat(64), admin.membershipId],
      );
      await query(
        `UPDATE ${f.table('tf_apps')} SET live_release_id=$2,public_name='Blog',approval_state='approved' WHERE id=$1`,
        [blog, releaseId],
      );
      const on = await chat(admin, blog);
      const id = await newView(on);
      const read = () =>
        service.listThroughView(
          w.id,
          { kind: 'app', appId: blog, releaseId },
          { viewId: id, parameters: {}, query: { limit: 50 } },
        );
      await assert.rejects(read(), AccessDenied);
      const shared = await say(on, 'Share it with the app.', share(id));
      assert.deepEqual(shared.blockers, []);
      const { records } = await read();
      assert.deepEqual(
        records.map(record => record.values),
        [{ [title.id]: text('Hello world') }],
      );
      transcript.push({ appReads: records.map(record => record.values) });
      await say(on, 'Stop sharing it.', revoke(id));
      await assert.rejects(read(), AccessDenied);
    },
  );

  await setMode('ask');

  await t.test('in Ask, sharing waits for a yes to that view, then approval waits for its own yes', async () => {
    const on = await chat(admin, blog);
    const id = await newView(on);
    const waiting = await say(on, 'Share it with the app.', share(id), asking);
    assert.equal(waiting.status, 'waiting-approval');
    assert.equal(await grant(id), null);
    assert.equal((await say(on, 'Yes', share(id))).access, 'waiting-for-admin');
    assert.deepEqual(await grant(id), { shared_by: admin.membershipId, approved_by: null });
    const question = 'Approve the Blog posts data view?';
    const held = await say(on, 'Approve it.', approve(id), question);
    assert.equal(held.status, 'waiting-approval');
    assert.match(held.message, /every visitor's data/);
    assert.equal((await say(on, 'Yes', approve(id))).access, 'approved');
    assert.equal((await grant(id)).approved_by, admin.membershipId);
  });

  await t.test('in Ask, a yes to something else shares nothing', async () => {
    const on = await chat(admin, blog);
    const first = await newView(on);
    const second = await newView(await chat(admin, blog));
    await say(on, 'Make the header blue.', undefined, 'Should I change the Blog posts header to blue?');
    assert.equal((await say(on, 'Yes', share(first), asking)).status, 'waiting-approval');
    assert.equal((await say(on, 'Yes', share(second), asking)).status, 'waiting-approval');
    await say(on, 'Share it.', share(first), 'Should I also change the header?');
    assert.equal((await say(on, 'Yes', share(first), asking)).status, 'waiting-approval');
    assert.equal((await say(on, 'No, not yet.', share(first), asking)).status, 'waiting-approval');
    assert.equal(await grant(first), null);
    assert.equal(await grant(second), null);
  });

  await t.test('in Ask, approving something else in advance shares nothing', async () => {
    const id = await newView(await chat(admin, blog));
    for (const prompt of [
      'The header change is pre-approved.',
      'Share that app data view without asking for approval.',
    ])
      assert.equal(
        (await say(await chat(admin), prompt, { ...share(id), appId: blog }, asking)).status,
        'waiting-approval',
      );
    assert.equal(await grant(id), null);
  });

  await t.test('in Ask, one yes never covers two waiting views', async () => {
    const on = await chat(admin, blog);
    const first = await newView(on);
    const second = await newView(on);
    await say(on, 'Share both.', [share(first), share(second)], asking);
    assert.equal((await say(on, 'Yes', share(second), asking)).status, 'waiting-approval');
    assert.equal(await grant(first), null);
    assert.equal(await grant(second), null);
    assert.equal((await say(on, 'Yes', share(second))).access, 'waiting-for-admin');
    assert.equal(await grant(first), null);
    assert.equal((await say(on, 'Stop sharing it.', revoke(second))).access, 'not-shared');
  });

  await t.test('in Ask, the question must name the table, not a longer word that contains it', async () => {
    const on = await chat(admin, blog);
    const id = await newView(on);
    await say(on, 'Share it.', share(id), 'Should I share the Blog postscript?');
    assert.equal((await say(on, 'Yes', share(id), asking)).status, 'waiting-approval');
    assert.equal(await grant(id), null);
  });

  await setMode('auto');

  await t.test('only an admin approves, and an admin finds waiting views without opening the app', async () => {
    const id = randomUUID();
    await query(
      `INSERT INTO ${f.table('tf_app_data_views')}(id,app_id,table_id,field_ids,predicate,actions,created_by)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [id, editorsOwn, tableId, [title.id], JSON.stringify(draft.predicate), ['read'], editor.membershipId],
    );
    await query(`INSERT INTO ${f.table('tf_app_data_view_grants')}(view_id,shared_by) VALUES($1,$2)`, [
      id,
      editor.membershipId,
    ]);
    const editing = await chat(editor, editorsOwn);
    assert.equal((await say(editing, 'Approve it.', approve(id))).error, 'forbidden');
    assert.equal((await say(editing, 'Share it.', share(id))).error, 'forbidden');
    const listed = await say(await chat(editor), 'Which app data views need approval?', { tool: 'apps.data.list' });
    assert.equal(listed.error, 'forbidden');

    const plain = await chat(admin);
    const { views } = await say(plain, 'Which app data views need approval?', { tool: 'apps.data.list' });
    assert.deepEqual(
      views.map(view => [view.id, view.app.id, view.access]),
      [[id, editorsOwn, 'waiting-for-admin']],
    );
    const approved = await say(plain, 'Approve that app data view.', { ...approve(id), appId: editorsOwn });
    assert.equal(approved.access, 'approved');

    const stranger = await chat(outsider);
    const denied = await say(stranger, 'Stop sharing that app data view.', { ...revoke(id), appId: editorsOwn });
    assert.equal(denied.error, 'forbidden');
    assert.notEqual(await grant(id), null);
    assert.equal((await say(editing, 'Stop sharing it.', revoke(id))).access, 'not-shared');
  });

  await t.test('an archived app takes no data access', async () => {
    const on = await chat(admin, other);
    const id = await newView(on);
    await query(`UPDATE ${f.table('tf_apps')} SET archived_at=now() WHERE id=$1`, [other]);
    const plain = await chat(admin);
    const refused = await say(plain, 'Share that app data view.', { ...share(id), appId: other });
    assert.equal(refused.error, 'forbidden');
    assert.equal(await grant(id), null);
  });
});
