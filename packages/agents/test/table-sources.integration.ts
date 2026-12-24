import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { fixture, connect, denied } from '../../workspace-storage/test/integration/fixture.ts';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import {
  bindTableSourceAuthorization,
  requireTableSources,
  requireTableFiles,
  requireTableImportAttachment,
  requireTableImportReference,
} from '../src/table-sources.ts';
import { createTableImports } from '@tulipfarm/tables/imports';
import { createTableProposals, createTableProposalDecisions } from '@tulipfarm/tables/proposals';
import { createTableExecution, createTablePublication } from '@tulipfarm/tables/execution';
import { generationProposalData } from '@tulipfarm/tables/store';
import { createFiles } from '@tulipfarm/files';
import {
  createKnowledgeAgentTools,
  createLocalKnowledge,
  withKnowledgeSourceAuthorization,
} from '@tulipfarm/knowledge';
import { withFileSources } from '../../conversations/src/file-references.ts';
import { conversationFixture } from '../../conversations/test/fixture.ts';

test('table execution source bridge exposes authority, not conversations, file metadata, or provider credentials', async t => {
  const db = await fixture();
  let migration, runtimeClient;
  t.after(async () => {
    await runtimeClient?.end();
    await migration?.end();
    await db.close();
  });
  await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
  const migrations = await workspaceTableMigrations();
  const ws = await db.create(migrations),
    other = await db.create(migrations);
  const s = `"${ws.names.schema}"`;
  const actor = { kind: 'human', userId: ws.userId, membershipId: ws.membershipId };
  const chat = randomUUID(),
    strangerChat = randomUUID(),
    stranger = randomUUID(),
    file = randomUUID(),
    folder = randomUUID(),
    team = randomUUID();
  await db.platform.query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,'stranger','member')`, [
    stranger,
  ]);
  await db.platform.query(
    `INSERT INTO ${s}.tf_conversations(id,owner_user_id,owner_membership_id) VALUES($1,$2,$3),($4,'stranger',$5)`,
    [chat, ws.userId, ws.membershipId, strangerChat, stranger],
  );
  await db.platform.query(`INSERT INTO ${s}.tf_teams(id,name) VALUES($1,'File readers')`, [team]);
  await db.platform.query(`INSERT INTO ${s}.tf_member_teams(membership_id,team_id) VALUES($1,$2)`, [
    ws.membershipId,
    team,
  ]);
  await db.platform.query(
    `INSERT INTO ${s}.tf_files(id,kind,name,creator_membership_id,ready) VALUES($1,'folder','Private folder',$2,true)`,
    [folder, stranger],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_files(id,kind,name,parent_id,creator_membership_id,ready,object_key,size,media_type,sha256) VALUES($1,'file','Private file',$2,$3,true,$4,1,'text/plain',$5)`,
    [file, folder, stranger, randomUUID(), 'a'.repeat(64)],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_file_grants(item_id,subject_kind,subject_id,role) VALUES($1,'team',$2,'viewer')`,
    [folder, team],
  );
  migration = await connect(db.login(ws, 'migration'));
  await migration.query(`SET ROLE "${ws.names.customOwner}"`);
  const tx = { client: migration, schema: ws.names.schema, workspaceId: ws.id, commonVersion: migrations.length };
  await requireTableSources(tx, actor, [{ kind: 'private-conversation', conversationId: chat }]);
  await assert.rejects(
    requireTableSources(tx, actor, [{ kind: 'private-conversation', conversationId: strangerChat }]),
  );
  await requireTableFiles(tx, actor, [file]);
  await assert.rejects(requireTableFiles(tx, actor, [folder]));
  await denied(migration, `SELECT title FROM ${s}.tf_conversations`);
  await denied(migration, `SELECT name,object_key FROM ${s}.tf_files`);
  await denied(migration, `SELECT credential FROM ${s}.tf_atlassian_accounts`);
  await denied(migration, `SELECT "${other.names.schema}".tf_table_source_allowed($1,$2,$3)`, [
    actor.membershipId,
    actor.userId,
    { kind: 'private-conversation', conversationId: chat },
  ]);
  const allowed = await migration.query(`SELECT ${s}.tf_table_source_allowed($1,$2,$3) AS allowed`, [
    actor.membershipId,
    actor.userId,
    { kind: 'private-conversation', conversationId: chat },
  ]);
  assert.equal(allowed.rows[0].allowed, true);
  const attachment = randomUUID(),
    message = randomUUID();
  await db.platform.query(
    `INSERT INTO ${s}.tf_conversation_messages(id,conversation_id,sequence,author_kind,membership_id) VALUES($1,$2,1,'human',$3)`,
    [message, chat, actor.membershipId],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_conversation_attachments(id,conversation_id,membership_id,object_key,filename,media_type,size,sha256,state,message_id) VALUES($1,$2,$3,$4,'source.csv','text/csv',1,$5,'bound',$6)`,
    [attachment, chat, actor.membershipId, randomUUID(), 'a'.repeat(64), message],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_conversation_parts(conversation_id,message_id,ordinal,kind,attachment_id) VALUES($1,$2,0,'attachment',$3)`,
    [chat, message, attachment],
  );
  await requireTableImportAttachment(tx, actor, chat, { attachmentId: attachment, contentDigest: 'a'.repeat(64) });
  await assert.rejects(
    requireTableImportAttachment(tx, actor, chat, { attachmentId: attachment, contentDigest: 'b'.repeat(64) }),
  );
  await db.platform.query(`DELETE FROM ${s}.tf_conversation_parts WHERE attachment_id=$1`, [attachment]);
  await assert.rejects(
    requireTableImportAttachment(tx, actor, chat, { attachmentId: attachment, contentDigest: 'a'.repeat(64) }),
  );
  const turn = randomUUID(),
    resultId = randomUUID();
  await db.platform.query(
    `INSERT INTO ${s}.tf_conversation_turns(id,conversation_id,source_message_id,accepted_sequence) VALUES($1,$2,$3,1)`,
    [turn, chat, message],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_conversation_tool_calls(id,conversation_id,turn_id,sequence,tool,status) VALUES($1,$2,$3,1,'github.issue.read','running')`,
    [resultId, chat, turn],
  );
  const reference = { kind: 'integration', resultId, contentDigest: 'a'.repeat(64) };
  await assert.rejects(requireTableImportReference(tx, actor, chat, reference));
  await db.platform.query(`UPDATE ${s}.tf_conversation_tool_calls SET status='completed' WHERE id=$1`, [resultId]);
  await requireTableImportReference(tx, actor, chat, reference);
  await assert.rejects(requireTableImportReference(tx, actor, strangerChat, reference));
  await db.platform.query(`UPDATE ${s}.tf_conversation_tool_calls SET tool='rows.page' WHERE id=$1`, [resultId]);
  await assert.rejects(requireTableImportReference(tx, actor, chat, reference));
  const content = Buffer.from('key,title\n001,Private ticket\n'),
    objectKey = randomUUID();
  const contentDigest = createHash('sha256').update(content).digest('hex');
  await db.platform.query(`UPDATE ${s}.tf_conversation_attachments SET object_key=$2,size=$3,sha256=$4 WHERE id=$1`, [
    attachment,
    objectKey,
    content.length,
    contentDigest,
  ]);
  await db.platform.query(
    `INSERT INTO ${s}.tf_conversation_parts(conversation_id,message_id,ordinal,kind,attachment_id) VALUES($1,$2,0,'attachment',$3)`,
    [chat, message, attachment],
  );
  const objects = new Map([[`${ws.id}/${objectKey}`, content]]);
  const bytes = {
    read: async (key, size) => {
      const value = objects.get(key);
      assert.equal(value?.length, size);
      return value;
    },
    putIfAbsent: async (key, value) => {
      if (!objects.has(key)) objects.set(key, value);
    },
  };
  const imports = createTableImports({ attachments: bytes, snapshots: bytes, requireSources: requireTableSources });
  runtimeClient = await connect(db.login(ws));
  const runtimeTx = { ...tx, client: runtimeClient };
  const origin = {
    conversationId: chat,
    turnId: turn,
    sources: [{ kind: 'private-conversation', conversationId: chat }],
  };
  const fileReference = { kind: 'file', attachmentId: attachment, contentDigest };
  assert.deepEqual(
    await imports.prepareFile(
      { transaction: async (_workspace, _range, operation) => operation(runtimeTx) },
      ws.id,
      actor,
      origin,
      fileReference,
      { format: 'csv', delimiter: ',', header: { kind: 'row', row: 1 }, conversions: {}, empty: 'null' },
    ),
    fileReference,
  );
  assert.deepEqual(await imports.readSnapshot(runtimeTx, actor, origin, fileReference), {
    contentDigest,
    sources: origin.sources,
    rows: [{ key: { kind: 'text', value: '001' }, title: { kind: 'text', value: 'Private ticket' } }],
  });
  await db.platform.query(`DELETE FROM ${s}.tf_conversation_parts WHERE attachment_id=$1`, [attachment]);
  await assert.rejects(imports.readSnapshot(runtimeTx, actor, origin, fileReference));
  const github = randomUUID(),
    githubSource = randomUUID(),
    google = randomUUID(),
    atlassian = randomUUID(),
    atlassianSource = randomUUID();
  await db.platform.query(
    `INSERT INTO ${s}.tf_integrations(id,owning_team_id,name,credential,creation_intent,created_by) VALUES($1,$2,'Github','{}','{}','{}')`,
    [github, team],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_integration_sources(id,integration_id,owner,repo) VALUES($1,$2,'owner','repo')`,
    [githubSource, github],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_integration_grants(integration_id,team_id,permission) VALUES($1,$2,'read'),($1,$2,'use')`,
    [github, team],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_integration_source_grants(integration_id,source_id,team_id) VALUES($1,$2,$3)`,
    [github, githubSource, team],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_google_integrations(id,user_id,membership_id,generation,status,account_id,email,scopes,credential) VALUES($1,$2,$3,1,'connected','account','fixture@example.com',ARRAY['sheets'],'{}')`,
    [google, actor.userId, actor.membershipId],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_atlassian_accounts(id,protocol,ownership,owner_membership_id,state,config_hash,identity,credential,expires_at) VALUES($1,'atlassian-rest','personal',$2,'active','hash','{}','{}',now()+interval '1 hour')`,
    [atlassian, actor.membershipId],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_atlassian_sources(id,account_id,membership_id,name,binding) VALUES($1,$2,$3,'Jira',$4)`,
    [atlassianSource, atlassian, actor.membershipId, { site: 'fixture' }],
  );
  const dependencies = [
    { kind: 'github-source', integrationId: github, sourceId: githubSource, generation: 1, grantsVersion: 1 },
    {
      kind: 'google-integration',
      integrationId: google,
      accountId: 'account',
      membershipId: actor.membershipId,
      generation: 1,
      scopes: ['sheets'],
      requiredScopes: ['sheets'],
    },
    {
      kind: 'atlassian-source',
      accountId: atlassian,
      sourceId: atlassianSource,
      membershipId: actor.membershipId,
      generation: 1,
      grantsVersion: 1,
      binding: '{"site":"fixture"}',
    },
  ];
  await db.platform.query(`UPDATE ${s}.tf_memberships SET role='member' WHERE id=$1`, [actor.membershipId]);
  for (const source of dependencies) {
    await requireTableSources(tx, actor, [source]);
    assert.equal(
      (
        await migration.query(`SELECT ${s}.tf_table_source_allowed($1,$2,$3) AS allowed`, [
          actor.membershipId,
          actor.userId,
          source,
        ])
      ).rows[0].allowed,
      true,
    );
    await assert.rejects(requireTableSources(tx, actor, [{ ...source, generation: 2 }]));
  }
  await denied(migration, `SELECT credential FROM ${s}.tf_google_integrations`);
  await denied(migration, `SELECT credential FROM ${s}.tf_integrations`);
  await db.platform.query(`DELETE FROM ${s}.tf_integration_source_grants WHERE source_id=$1`, [githubSource]);
  await assert.rejects(requireTableSources(tx, actor, [dependencies[0]]));
  await db.platform.query(`UPDATE ${s}.tf_google_integrations SET scopes=ARRAY['drive'] WHERE id=$1`, [google]);
  await assert.rejects(requireTableSources(tx, actor, [dependencies[1]]));
  await db.platform.query(`UPDATE ${s}.tf_atlassian_sources SET binding='{"site":"changed"}' WHERE id=$1`, [
    atlassianSource,
  ]);
  await assert.rejects(requireTableSources(tx, actor, [dependencies[2]]));
  await db.platform.query(`UPDATE ${s}.tf_files SET trashed_at=now() WHERE id=$1`, [folder]);
  await assert.rejects(requireTableFiles(tx, actor, [file]));
  await db.platform.query(`UPDATE ${s}.tf_files SET trashed_at=NULL WHERE id=$1`, [folder]);
  await db.platform.query(`DELETE FROM ${s}.tf_member_teams WHERE membership_id=$1`, [ws.membershipId]);
  await assert.rejects(requireTableFiles(tx, actor, [file]));
  await db.platform.query(`UPDATE ${s}.tf_memberships SET removed_at=now() WHERE id=$1`, [ws.membershipId]);
  await assert.rejects(requireTableSources(tx, actor, [{ kind: 'private-conversation', conversationId: chat }]));
});

test(
  'approved table changes apply with the knowledge documents and workflows their requester can still read',
  { timeout: 120000 },
  async t => {
    const f = await conversationFixture();
    t.after(() => f.close());
    const w = f.workspace,
      s = `"${w.names.schema}"`,
      team = randomUUID(),
      other = randomUUID(),
      otherUser = `user-${randomUUID()}`,
      actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
    await f.db.platform.query(`INSERT INTO ${s}.tf_teams(id,name) VALUES($1,'Support')`, [team]);
    await f.db.platform.query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'admin')`, [
      other,
      otherUser,
    ]);
    await f.db.platform.query(`UPDATE ${s}.tf_soul_head SET revision=$1`, ['a'.repeat(40)]);
    const runtime = withKnowledgeSourceAuthorization(f.runtime);
    const objects = new Map(),
      files = createFiles(f.runtime, {
        putIfAbsent: async (key, body) => {
          if (!objects.has(key)) objects.set(key, Buffer.from(body));
        },
        read: async key => Buffer.from(objects.get(key)),
      });
    const local = createLocalKnowledge({ runtime: f.runtime, files });
    const chatAccess = { requireSources: requireTableSources };
    const chatRuntime = withFileSources(runtime);
    const proposals = createTableProposals({ runtime: chatRuntime, ...chatAccess, data: generationProposalData });
    const decisions = createTableProposalDecisions({
      runtime: chatRuntime,
      ...chatAccess,
      data: generationProposalData,
      resolveConfirmationCredential: async () => f.db.login(w, 'confirmation'),
    });
    const workerAccess = {
      requireSources: requireTableSources,
      requireFiles: requireTableFiles,
      requireImportReference: requireTableImportReference,
      bindSourceAuthorization: bindTableSourceAuthorization,
    };
    const advance = createTableExecution({
      ...workerAccess,
      resolveMigrationCredential: async () => f.db.login(w, 'migration'),
    });
    let commits = 0;
    const publish = createTablePublication({
      runtime: f.runtime,
      ...workerAccess,
      prepareRevision: async input => ({
        commit: (++commits).toString(16).padStart(40, '1'),
        parentCommit: input.expectedParentCommit,
        bundle: { key: `test/${input.commandId}`, sha256: 'b'.repeat(64) },
        projection: { definition: input.definition },
      }),
    });
    const chat = randomUUID(),
      message = randomUUID(),
      turn = randomUUID();
    await f.db.platform.query(
      `INSERT INTO ${s}.tf_conversations(id,owner_user_id,owner_membership_id) VALUES($1,$2,$3)`,
      [chat, w.userId, w.membershipId],
    );
    await f.db.platform.query(
      `INSERT INTO ${s}.tf_conversation_messages(id,conversation_id,sequence,author_kind,membership_id) VALUES($1,$2,1,'human',$3)`,
      [message, chat, w.membershipId],
    );
    await f.db.platform.query(
      `INSERT INTO ${s}.tf_conversation_turns(id,conversation_id,source_message_id,accepted_sequence) VALUES($1,$2,$3,1)`,
      [turn, chat, message],
    );
    const note = async title => {
      const saved = await local.save(w.id, w.userId, {
        commandId: randomUUID(),
        documentId: randomUUID(),
        expectedRevisionId: null,
        title,
        input: { kind: 'note', text: 'Contacts: Ada, Grace.' },
      });
      for (const work of await local.due(w.id)) await local.process(work);
      const publication = (
        await f.db.platform.query(`SELECT id FROM ${s}.tf_knowledge_publications WHERE document_id=$1`, [
          saved.documentId,
        ])
      ).rows[0].id;
      const read = await createKnowledgeAgentTools({ runtime, search: undefined }).read(
        w.id,
        actor,
        `${publication}:0`,
      );
      assert.deepEqual(
        read.sources.map(source => source.kind),
        ['knowledge-document'],
      );
      return { ...saved, sources: read.sources };
    };
    const approved = async (label, sources) => {
      const id = randomUUID();
      const proposal = await proposals.propose(
        w.id,
        actor,
        randomUUID(),
        { conversationId: chat, turnId: turn, sources },
        {
          plans: [
            {
              kind: 'schema',
              tableId: id,
              dependsOn: [],
              expectedRevision: null,
              target: {
                formatVersion: 2,
                id,
                owningTeamId: team,
                label,
                fields: [{ id: randomUUID(), label: 'Name', kind: 'text', required: false, maxLength: 200 }],
                uniqueKeys: [],
              },
              transforms: { outputs: [] },
            },
          ],
        },
      );
      await decisions.decide(w.id, w.userId, chat, proposal.id, {
        digest: proposal.digest,
        commandId: randomUUID(),
        decision: 'approve',
      });
      return { ...proposal, tableId: id };
    };
    const finish = async proposal => {
      for (let i = 0; i < 100; i++) {
        const status = await advance(w.id, proposal.id);
        if (status === 'publish') await publish(w.id, proposal.id);
        else if (status !== 'more' && status !== 'wait') return status;
      }
      assert.fail('execution did not converge');
    };
    const receipt = async proposal =>
      (await proposals.status(w.id, w.userId, chat, proposal.id)).plans?.[0]?.receipt?.code ?? null;
    const citing = async (doc, membershipId) =>
      f.db.platform.query(`UPDATE ${s}.tf_knowledge_revisions SET sources=$2 WHERE id=$1`, [
        doc.revisionId,
        JSON.stringify([{ kind: 'personal-memory', membershipId }]),
      ]);

    await t.test('a readable note applies', async () => {
      const proposal = await approved('Contacts', (await note('Supplier contacts')).sources);
      assert.equal(await finish(proposal), 'completed');
    });

    const lookedUpFile = async () => {
      const id = randomUUID();
      await f.db.platform.query(
        `INSERT INTO ${s}.tf_files(id,kind,name,creator_membership_id,ready,object_key,size,media_type,sha256) VALUES($1,'file','Suppliers.csv',$2,true,$3,1,'text/csv',$4)`,
        [id, w.membershipId, randomUUID(), 'c'.repeat(64)],
      );
      return { kind: 'library-file', fileId: id, membershipId: w.membershipId, read: null };
    };

    await t.test('a table created after looking up a file is published', async () => {
      const proposal = await approved('Suppliers', [await lookedUpFile()]);
      assert.equal(await publish(w.id, proposal.id), 'ready');
    });

    await t.test('a file removed after approval is denied', async () => {
      const source = await lookedUpFile();
      const proposal = await approved('Old suppliers', [source]);
      await f.db.platform.query(`UPDATE ${s}.tf_files SET trashed_at=now() WHERE id=$1`, [source.fileId]);
      await assert.rejects(publish(w.id, proposal.id), AccessDenied);
    });

    const libraryItem = async (kind, { parentId = null, creator = w.membershipId } = {}) => {
      const id = randomUUID();
      const content = kind === 'file' ? [randomUUID(), 1, 'text/csv', 'c'.repeat(64)] : [null, null, null, null];
      await f.db.platform.query(
        `INSERT INTO ${s}.tf_files(id,parent_id,kind,name,creator_membership_id,ready,object_key,size,media_type,sha256) VALUES($1,$2,$3,$4,$5,true,$6,$7,$8,$9)`,
        [id, parentId, kind, `Library ${id}`, creator, ...content],
      );
      return id;
    };
    const share = (itemId, kind, subjectId) =>
      f.db.platform.query(
        `INSERT INTO ${s}.tf_file_grants(item_id,subject_kind,subject_id,role) VALUES($1,$2,$3,'viewer')`,
        [itemId, kind, subjectId],
      );
    const listed = fileId => ({ kind: 'library-file', fileId, membershipId: w.membershipId, read: null });
    const opened = fileId => ({
      ...listed(fileId),
      read: { readAt: new Date().toISOString(), sha256: 'c'.repeat(64), representation: 'text' },
    });

    await t.test('a table created after listing a folder is published', async () => {
      const own = await libraryItem('folder');
      const shared = await libraryItem('folder', { creator: other });
      await share(shared, 'individual', w.membershipId);
      const nested = await libraryItem('folder', { parentId: shared, creator: other });
      for (const folder of [own, shared, nested])
        assert.equal(await finish(await approved(`Listed ${folder}`, [listed(folder)])), 'completed');
    });

    await t.test('a table created after listing or reading a file is published', async () => {
      const file = await libraryItem('file');
      for (const [label, source] of [
        ['Listed file', listed(file)],
        ['Read file', opened(file)],
      ])
        assert.equal(await finish(await approved(label, [source])), 'completed');
    });

    await t.test('a table created from a file attached to the chat is published', async () => {
      const file = await libraryItem('file');
      await f.db.platform.query(
        `INSERT INTO ${s}.tf_conversation_parts(conversation_id,message_id,ordinal,kind,file_id) VALUES($1,$2,1,'file',$3)`,
        [chat, message, file],
      );
      const source = { ...opened(file), kind: 'tulipfarm-file', conversationId: chat };
      assert.equal(await finish(await approved('Attached file', [source])), 'completed');
    });

    await t.test('losing or deleting a listed folder or a read file after approval is denied', async () => {
      const removals = {
        unshared: id => f.db.platform.query(`DELETE FROM ${s}.tf_file_grants WHERE item_id=$1`, [id]),
        trashed: id => f.db.platform.query(`UPDATE ${s}.tf_files SET trashed_at=now() WHERE id=$1`, [id]),
        deleting: id => f.db.platform.query(`UPDATE ${s}.tf_files SET deleting_at=now() WHERE id=$1`, [id]),
      };
      for (const [name, remove] of Object.entries(removals))
        for (const [kind, reference] of [
          ['folder', listed],
          ['file', opened],
        ]) {
          const parent = await libraryItem('folder', { creator: other });
          await share(parent, 'individual', w.membershipId);
          const proposal = await approved(`${name} ${kind}`, [
            reference(await libraryItem(kind, { parentId: parent, creator: other })),
          ]);
          await remove(parent);
          await assert.rejects(publish(w.id, proposal.id), AccessDenied, `${name} ${kind}`);
        }
    });

    await t.test('losing what a skill-made file was built from is denied before and after publishing', async () => {
      const skillId = randomUUID(),
        invocation = randomUUID(),
        revision = 'd'.repeat(64);
      await f.db.platform.query(
        `WITH skill AS (INSERT INTO ${s}.tf_workspace_skills(id,creator_id,saved_revision,active_revision,enabled) VALUES($1,$2,$3,$3,true) RETURNING id)
        INSERT INTO ${s}.tf_workspace_skill_revisions(skill_id,revision,definition,author_id) SELECT id,$3,'{}',$2 FROM skill`,
        [skillId, w.membershipId, revision],
      );
      await f.db.platform.query(
        `INSERT INTO ${s}.tf_skill_invocations(id,membership_id,skill_id,revision,request,sources,scope) VALUES($1,$2,$3,$4,'{}','[]','{}')`,
        [invocation, w.membershipId, skillId, revision],
      );
      for (const lost of ['never', 'before publishing', 'after publishing']) {
        const input = await libraryItem('file', { creator: other });
        await share(input, 'individual', w.membershipId);
        const made = await libraryItem('file');
        await f.db.platform.query(
          `INSERT INTO ${s}.tf_file_skill_sources(file_id,invocation_id,sources) VALUES($1,$2,$3)`,
          [made, invocation, JSON.stringify([opened(input)])],
        );
        const revoke = () => f.db.platform.query(`DELETE FROM ${s}.tf_file_grants WHERE item_id=$1`, [input]);
        const proposal = await approved(`Skill output lost ${lost}`, [opened(made)]);
        if (lost === 'before publishing') {
          await revoke();
          await assert.rejects(publish(w.id, proposal.id), AccessDenied);
          continue;
        }
        assert.equal(await advance(w.id, proposal.id), 'publish');
        assert.equal(await publish(w.id, proposal.id), 'ready');
        if (lost === 'after publishing') await revoke();
        assert.equal(await finish(proposal), lost === 'never' ? 'completed' : 'blocked');
        if (lost !== 'never') assert.equal(await receipt(proposal), 'access-denied');
      }
    });

    await t.test('a folder cited as a read file is denied', async () => {
      const source = opened(await libraryItem('folder'));
      await assert.rejects(
        f.runtime.transaction(w.id, { minimum: 0, maximum: 1000 }, tx =>
          requireTableSources(bindTableSourceAuthorization(tx, actor), actor, [source]),
        ),
        AccessDenied,
      );
    });

    await t.test('a note removed after approval is denied', async () => {
      const doc = await note('Old contacts');
      const proposal = await approved('Old contacts', doc.sources);
      await local.remove(w.id, w.userId, {
        commandId: randomUUID(),
        documentId: doc.documentId,
        expectedRevisionId: doc.revisionId,
      });
      assert.equal(await finish(proposal), 'blocked');
      assert.equal(await receipt(proposal), 'access-denied');
    });

    await t.test('another member, even an admin, cannot use someone’s note', async () => {
      const [source] = (await note('Private contacts')).sources;
      const check = async (membershipId, userId) =>
        (
          await f.db.platform.query(`SELECT ${s}.tf_table_knowledge_sources($1,$2,$3) AS sources`, [
            membershipId,
            userId,
            source,
          ])
        ).rows[0].sources;
      assert.deepEqual(await check(w.membershipId, w.userId), []);
      assert.equal(await check(other, otherUser), null);
      assert.equal(await check(w.membershipId, otherUser), null);
    });

    await t.test('a note derived from the requester’s own memory applies', async () => {
      const doc = await note('My contacts');
      const proposal = await approved('My contacts', doc.sources);
      await citing(doc, w.membershipId);
      assert.equal(await finish(proposal), 'completed');
    });

    await t.test('a note derived from another member’s memory is denied', async () => {
      const doc = await note('Their contacts');
      const proposal = await approved('Their contacts', doc.sources);
      await citing(doc, other);
      assert.equal(await finish(proposal), 'blocked');
      assert.equal(await receipt(proposal), 'access-denied');
    });

    const workflow = async (tableId, membershipId) => {
      const workflowId = randomUUID(),
        revision = randomUUID();
      await f.db.platform.query('BEGIN');
      await f.db.platform.query(`INSERT INTO ${s}.tf_workflows(id,revision) VALUES($1,$2)`, [workflowId, revision]);
      await f.db.platform.query(
        `INSERT INTO ${s}.tf_workflow_revisions(workflow_id,id,definition,author_membership_id) VALUES($1,$2,$3,$4)`,
        [
          workflowId,
          revision,
          { version: 1, name: 'Order flow', triggers: [{ id: 'row', kind: 'row', tableId }], steps: [] },
          w.membershipId,
        ],
      );
      await f.db.platform.query('COMMIT');
      await f.db.platform.query(
        `INSERT INTO ${s}.tf_workflow_grants(workflow_id,membership_id,permission) VALUES($1,$2,'read')`,
        [workflowId, membershipId],
      );
      return { kind: 'workflow-definition', workflowId, revision };
    };
    const orders = await approved('Orders', []);
    assert.equal(await finish(orders), 'completed');
    const ordersTable = orders.tableId;

    await t.test('a workflow the requester read applies', async () => {
      const proposal = await approved('Order notes', [await workflow(ordersTable, w.membershipId)]);
      assert.equal(await finish(proposal), 'completed');
    });

    await t.test('a workflow the requester can no longer read is denied', async () => {
      const source = await workflow(ordersTable, w.membershipId);
      const proposal = await approved('Order archive', [source]);
      await f.db.platform.query(`DELETE FROM ${s}.tf_workflow_grants WHERE workflow_id=$1`, [source.workflowId]);
      assert.equal(await finish(proposal), 'blocked');
      assert.equal(await receipt(proposal), 'access-denied');
    });

    await t.test('another member’s workflow is denied', async () => {
      const source = await workflow(ordersTable, other);
      const check = async (membershipId, userId) =>
        (
          await f.db.platform.query(`SELECT ${s}.tf_table_workflow_source($1,$2,$3) AS targets`, [
            membershipId,
            userId,
            source,
          ])
        ).rows[0].targets;
      assert.deepEqual(await check(other, otherUser), { tableIds: [ordersTable] });
      assert.equal(await check(w.membershipId, w.userId), null);
      assert.equal(await check(other, w.userId), null);
    });
  },
);

test('file sources keep working while a workspace is still on schema 184', { timeout: 120000 }, async t => {
  const f = await conversationFixture(async stream => stream.slice(0, 184));
  t.after(() => f.close());
  const w = f.workspace,
    s = `"${w.names.schema}"`,
    actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId },
    other = randomUUID(),
    chat = randomUUID(),
    message = randomUUID(),
    shared = randomUUID(),
    file = randomUUID();
  await f.db.platform.query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'member')`, [
    other,
    `user-${other}`,
  ]);
  await f.db.platform.query(
    `INSERT INTO ${s}.tf_files(id,kind,name,creator_membership_id,ready) VALUES($1,'folder','Shared',$2,true)`,
    [shared, other],
  );
  await f.db.platform.query(
    `INSERT INTO ${s}.tf_files(id,parent_id,kind,name,creator_membership_id,ready,object_key,size,media_type,sha256) VALUES($1,$2,'file','Contacts.csv',$3,true,$4,1,'text/csv',$5)`,
    [file, shared, other, randomUUID(), 'c'.repeat(64)],
  );
  const grant = () =>
    f.db.platform.query(
      `INSERT INTO ${s}.tf_file_grants(item_id,subject_kind,subject_id,role) VALUES($1,'individual',$2,'viewer')`,
      [shared, w.membershipId],
    );
  await grant();
  await f.db.platform.query(
    `INSERT INTO ${s}.tf_conversations(id,owner_user_id,owner_membership_id) VALUES($1,$2,$3)`,
    [chat, w.userId, w.membershipId],
  );
  await f.db.platform.query(
    `INSERT INTO ${s}.tf_conversation_messages(id,conversation_id,sequence,author_kind,membership_id) VALUES($1,$2,1,'human',$3)`,
    [message, chat, w.membershipId],
  );
  await f.db.platform.query(
    `INSERT INTO ${s}.tf_conversation_parts(conversation_id,message_id,ordinal,kind,file_id) VALUES($1,$2,0,'file',$3)`,
    [chat, message, file],
  );
  const listed = { kind: 'library-file', fileId: file, membershipId: w.membershipId, read: null };
  const read = { readAt: new Date().toISOString(), sha256: 'c'.repeat(64), representation: 'text' };
  const attached = { ...listed, kind: 'tulipfarm-file', conversationId: chat, read };
  const allowed = source =>
    f.runtime.transaction(w.id, { minimum: 0, maximum: 1000 }, async tx => {
      assert.equal(tx.commonVersion, 184);
      try {
        await requireTableSources(bindTableSourceAuthorization(tx, actor), actor, [source]);
        return true;
      } catch (error) {
        if (error instanceof AccessDenied) return false;
        throw error;
      }
    });
  const check = async () =>
    Object.fromEntries(
      await Promise.all(
        Object.entries({
          listed,
          read: { ...listed, read },
          attached,
          otherChat: { ...attached, conversationId: randomUUID() },
          folder: { ...listed, fileId: shared },
        }).map(async ([name, source]) => [name, await allowed(source)]),
      ),
    );
  const none = { listed: false, read: false, attached: false, otherChat: false, folder: false };
  const readable = { ...none, listed: true, read: true, attached: true };
  assert.deepEqual(await check(), readable);
  await f.db.platform.query(`UPDATE ${s}.tf_files SET trashed_at=now() WHERE id=$1`, [shared]);
  assert.deepEqual(await check(), none);
  await f.db.platform.query(`UPDATE ${s}.tf_files SET trashed_at=NULL WHERE id=$1`, [shared]);
  assert.deepEqual(await check(), readable);
  await f.db.platform.query(`DELETE FROM ${s}.tf_file_grants WHERE item_id=$1`, [shared]);
  assert.deepEqual(await check(), none);
});

test(
  'the database check applied to a table agrees with the rules used before publishing',
  { timeout: 120000 },
  async t => {
    const f = await conversationFixture();
    t.after(() => f.close());
    const w = f.workspace,
      s = `"${w.names.schema}"`,
      person = w.membershipId,
      actor = { kind: 'human', userId: w.userId, membershipId: person },
      revision = 'e'.repeat(64),
      soul = 'a'.repeat(40),
      drive = 'https://www.googleapis.com/auth/drive';
    const [chat, message, teamChat, project, google, team, agent, activation, task, teamTask] = Array.from(
      { length: 10 },
      () => randomUUID(),
    );
    const [shared, personal, account, integration, repository, skill, file, leftProject] = Array.from(
      { length: 8 },
      () => randomUUID(),
    );
    const run = (sql, values = undefined) => f.db.platform.query(sql.replaceAll('$s', s), values);
    await run(`UPDATE $s.tf_soul_head SET revision=$1`, [soul]);
    await run(`INSERT INTO $s.tf_teams(id,name) VALUES($1,'Support')`, [team]);
    await run(`INSERT INTO $s.tf_member_teams(membership_id,team_id) VALUES($1,$2)`, [person, team]);
    for (const id of [chat, teamChat])
      await run(`INSERT INTO $s.tf_conversations(id,owner_user_id,owner_membership_id) VALUES($1,$2,$3)`, [
        id,
        w.userId,
        person,
      ]);
    await run(
      `INSERT INTO $s.tf_conversation_messages(id,conversation_id,sequence,author_kind,membership_id) VALUES($1,$2,1,'human',$3)`,
      [message, chat, person],
    );
    const binding = { fileId: 'drive-file', integrationId: google, accountId: 'drive', generation: 1 };
    await run(
      `INSERT INTO $s.tf_conversation_parts(conversation_id,message_id,ordinal,kind,google_file) VALUES($1,$2,0,'google-file',$3)`,
      [chat, message, { ...binding, name: 'Plan', mimeType: 'text/plain' }],
    );
    await run(`INSERT INTO $s.tf_projects(id,name,creator_membership_id) VALUES($1,'Launch',$3),($2,'Finished',$3)`, [
      project,
      leftProject,
      person,
    ]);
    await run(`INSERT INTO $s.tf_project_members(project_id,membership_id,role) VALUES($1,$2,'member')`, [
      project,
      person,
    ]);
    await run(
      `INSERT INTO $s.tf_google_integrations(id,user_id,membership_id,generation,status,account_id,email,scopes,credential,ownership) VALUES($1,$2,$3,1,'connected','drive','drive@example.com',ARRAY['${drive}'],'{}','shared')`,
      [google, w.userId, person],
    );
    await run(
      `INSERT INTO $s.tf_google_grants(integration_id,grantee,membership_id,role,granted_by) VALUES($1,'member:${person}',$2,'use',$2)`,
      [google, person],
    );
    await run(`ALTER TABLE $s.tf_soul_revisions DROP CONSTRAINT tf_soul_revisions_command_id_fkey`);
    await run(`ALTER TABLE $s.tf_slack_default_turns
      DROP CONSTRAINT tf_slack_default_turns_event_id_fkey,
      DROP CONSTRAINT tf_slack_default_turns_branch_id_fkey,
      DROP CONSTRAINT tf_slack_default_turns_turn_id_fkey`);
    await run(
      `INSERT INTO $s.tf_soul_revisions(revision,command_id,bundle_key,bundle_sha256) VALUES($1,$2,'test',$3)`,
      [soul, agent, revision],
    );
    await run(`INSERT INTO $s.tf_agents(id,owning_team_id,display_name) VALUES($1,$2,'Source agent')`, [agent, team]);
    await run(`INSERT INTO $s.tf_agent_person_grants(agent_id,membership_id,permission) VALUES($1,$2,'read')`, [
      agent,
      person,
    ]);
    await run(`INSERT INTO $s.tf_agent_definitions(agent_id,revision,definition) VALUES($1,$2,'{}')`, [
      agent,
      revision,
    ]);
    await run(
      `INSERT INTO $s.tf_agent_saved_revisions(agent_id,soul_revision,definition_revision,projection) VALUES($1,$2,$3,'{}')`,
      [agent, soul, revision],
    );
    await run(`UPDATE $s.tf_agents SET saved_revision=$2 WHERE id=$1`, [agent, soul]);
    await run(`INSERT INTO $s.tf_agent_activations(id,agent_id,definition_revision,scope) VALUES($1,$2,$3,'[]')`, [
      activation,
      agent,
      revision,
    ]);
    for (const id of [task, teamTask]) {
      await run(
        `INSERT INTO $s.tf_agent_tasks(id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id) VALUES($1,$2,$3,$4,$5,$6,'[]','[]','{}',$1)`,
        [id, w.userId, person, agent, activation, revision],
      );
      await run(
        `INSERT INTO $s.tf_agent_task_messages(task_id,sequence,generation,role,text,sources) VALUES($1,0,0,'owner','Go','[]')`,
        [id],
      );
    }
    await run(
      `INSERT INTO $s.tf_mcp_integrations(id,ownership,owner_membership_id,name,endpoint,server_identity,auth_method,lifecycle,credential,shared_with_workspace)
      VALUES($1,'shared',NULL,'Catalog','https://mcp.example.com','https://mcp.example.com','none','active','{}',true),
        ($2,'personal',$3,'Mine','https://mine.example.com','https://mine.example.com','none','active','{}',false)`,
      [shared, personal, person],
    );
    await run(
      `INSERT INTO $s.tf_github_accounts(id,owner_membership_id,state,config_hash,identity,credential) VALUES($1,$2,'active','hash','{}','{}')`,
      [account, person],
    );
    await run(
      `INSERT INTO $s.tf_integrations(id,owning_team_id,name,credential,creation_intent,created_by) VALUES($1,$2,'Github','{}','{}','{}')`,
      [integration, team],
    );
    await run(`INSERT INTO $s.tf_integration_sources(id,integration_id,owner,repo) VALUES($1,$2,'owner','repo')`, [
      repository,
      integration,
    ]);
    await run(
      `INSERT INTO $s.tf_integration_grants(integration_id,team_id,permission) VALUES($1,$2,'read'),($1,$2,'use')`,
      [integration, team],
    );
    await run(
      `INSERT INTO $s.tf_integration_source_grants(integration_id,source_id,team_id,permission) VALUES($1,$2,$3,'github.code.read')`,
      [integration, repository, team],
    );
    await run(
      `INSERT INTO $s.tf_github_chat_selection(conversation_id,account_id,account_generation,integration_id,integration_generation,investigation,version,context_start)
      VALUES($1,$2,1,NULL,NULL,false,1,1),($3,NULL,NULL,$4,1,true,1,1)`,
      [chat, account, teamChat, integration],
    );
    await run(
      `INSERT INTO $s.tf_github_task_selection(task_id,account_id,account_generation,integration_id,integration_generation,investigation,task_generation,version)
      VALUES($1,$2,1,NULL,NULL,false,0,1),($3,NULL,NULL,$4,1,true,0,1)`,
      [task, account, teamTask, integration],
    );
    await run(
      `INSERT INTO $s.tf_files(id,kind,name,creator_membership_id,ready,object_key,size,media_type,sha256) VALUES($1,'file','Made.csv',$2,true,$1,1,'text/csv',$3)`,
      [file, person, 'c'.repeat(64)],
    );
    await run(
      `WITH skill AS (INSERT INTO $s.tf_workspace_skills(id,creator_id,saved_revision,active_revision,enabled) VALUES($1,$2,$3,$3,true) RETURNING id),
        revision AS (INSERT INTO $s.tf_workspace_skill_revisions(skill_id,revision,definition,author_id) SELECT id,$3,'{}',$2 FROM skill RETURNING skill_id)
      INSERT INTO $s.tf_skill_invocations(id,membership_id,skill_id,revision,request,sources,scope) SELECT $1,$2,skill_id,$3,'{}','[]','{}' FROM revision`,
      [skill, person, 'd'.repeat(64)],
    );

    const operation = { kind: 'repository.search', query: 'orders' };
    const proof = { operation, transport: 'rest', digest: 'c'.repeat(64) };
    const personalGitHub = {
      kind: 'github-personal',
      accountId: account,
      membershipId: person,
      generation: 1,
      selectionVersion: 1,
      proof,
    };
    const teamGitHub = origin => ({
      kind: 'github-source',
      integrationId: integration,
      sourceId: repository,
      generation: 1,
      grantsVersion: 1,
      requiredPermissions: ['github.code.read'],
      readProof: { operation },
      investigation: { membershipId: person, selectionVersion: 1, origin },
    });
    const set = (name, id, change, restore) => [
      `UPDATE $s.${name} SET ${change} WHERE id='${id}'`,
      `UPDATE $s.${name} SET ${restore} WHERE id='${id}'`,
    ];
    const chatLosses = id => [
      set('tf_conversations', id, 'deleted_at=now()', 'deleted_at=NULL'),
      set('tf_conversations', id, `project_id='${leftProject}'`, 'project_id=NULL'),
      [
        `INSERT INTO $s.tf_slack_default_turns(event_id,branch_id,conversation_id,turn_id,thread_snapshot,request_snapshot,context_kind)
          VALUES('${id}','${id}','${id}','${id}','[]','{}','private')`,
        `DELETE FROM $s.tf_slack_default_turns WHERE conversation_id='${id}'`,
      ],
    ];
    const accountLosses = [
      set('tf_github_accounts', account, `expires_at=now()-interval '1 minute'`, 'expires_at=NULL'),
      set('tf_github_accounts', account, `state='disconnected',credential=NULL`, `state='active',credential='{}'`),
    ];
    const teamLosses = [
      [
        `UPDATE $s.tf_integration_source_grants SET permission='github.issues.read' WHERE source_id='${repository}'`,
        `UPDATE $s.tf_integration_source_grants SET permission='github.code.read' WHERE source_id='${repository}'`,
      ],
      [
        `DELETE FROM $s.tf_integration_grants WHERE integration_id='${integration}' AND permission='use'`,
        `INSERT INTO $s.tf_integration_grants(integration_id,team_id,permission) VALUES('${integration}','${team}','use')`,
      ],
      set('tf_integrations', integration, 'enabled=false', 'enabled=true'),
    ];
    const taskLoss = id => set('tf_agent_tasks', id, `owner_user_id='someone-else'`, `owner_user_id='${w.userId}'`);
    const catalog = integrationId => ({
      kind: 'mcp-integration',
      integrationId,
      authorizationEpoch: 1,
      catalog: true,
    });
    const cases = [
      {
        name: 'project',
        source: { kind: 'project', projectId: project, revision: 0 },
        direct: true,
        losses: [
          [
            `UPDATE $s.tf_project_members SET removed_at=now() WHERE project_id='${project}'`,
            `UPDATE $s.tf_project_members SET removed_at=NULL WHERE project_id='${project}'`,
          ],
        ],
        wrong: [{ projectId: randomUUID() }],
      },
      {
        name: 'google-file',
        source: {
          kind: 'google-file',
          ...binding,
          conversationId: chat,
          membershipId: person,
          read: { readAt: new Date().toISOString(), sha256: 'c'.repeat(64), representation: 'text' },
        },
        direct: true,
        losses: [
          set(
            'tf_google_integrations',
            google,
            `status='disconnected',credential=NULL`,
            `status='connected',credential='{}'`,
          ),
          set('tf_google_integrations', google, `scopes=ARRAY['sheets']`, `scopes=ARRAY['${drive}']`),
          [
            `DELETE FROM $s.tf_google_grants WHERE integration_id='${google}'`,
            `INSERT INTO $s.tf_google_grants(integration_id,grantee,membership_id,role,granted_by) VALUES('${google}','member:${person}','${person}','use','${person}')`,
          ],
          set('tf_conversations', chat, `project_id='${project}'`, 'project_id=NULL'),
        ],
        wrong: [{ fileId: 'other-file' }, { generation: 2 }, { membershipId: randomUUID() }],
      },
      {
        name: 'private-task',
        source: { kind: 'private-task', taskId: task },
        direct: false,
        losses: [taskLoss(task)],
        wrong: [],
      },
      ...[shared, personal].map(id => ({
        name: `mcp ${id === shared ? 'shared' : 'personal'}`,
        source: catalog(id),
        direct: true,
        losses: [set('tf_mcp_integrations', id, `lifecycle='disabled'`, `lifecycle='active'`)],
        wrong: [{ authorizationEpoch: 2 }, { catalog: undefined }],
      })),
      {
        name: 'github-personal chat',
        source: { ...personalGitHub, conversationId: chat },
        direct: false,
        losses: [
          ...accountLosses,
          ...chatLosses(chat),
          set('tf_github_accounts', account, 'use_for_chat=false', 'use_for_chat=true'),
        ],
        wrong: [
          { selectionVersion: 2 },
          { proof: undefined },
          { membershipId: randomUUID() },
          { conversationId: teamChat },
        ],
      },
      {
        name: 'github-personal task',
        source: { ...personalGitHub, origin: 'task', taskId: task, taskGeneration: 0 },
        direct: false,
        losses: [...accountLosses, taskLoss(task)],
        wrong: [{ selectionVersion: 2 }, { proof: undefined }, { taskId: teamTask }],
      },
      {
        name: 'github-source chat',
        source: teamGitHub({ kind: 'chat', conversationId: teamChat }),
        direct: false,
        losses: [...teamLosses, ...chatLosses(teamChat)],
        wrong: [
          { grantsVersion: 2 },
          { readProof: undefined },
          { requiredPermissions: undefined },
          { requiredPermissions: ['github.code.read', 'github.pulls.read'] },
          {
            investigation: {
              membershipId: randomUUID(),
              selectionVersion: 1,
              origin: { kind: 'chat', conversationId: teamChat },
            },
          },
          {
            investigation: {
              membershipId: person,
              selectionVersion: 2,
              origin: { kind: 'chat', conversationId: teamChat },
            },
          },
        ],
      },
      {
        name: 'github-source task',
        source: teamGitHub({ kind: 'task', taskId: teamTask, generation: 0 }),
        direct: false,
        losses: [...teamLosses, taskLoss(teamTask)],
        wrong: [
          {
            investigation: {
              membershipId: person,
              selectionVersion: 1,
              origin: { kind: 'task', taskId: teamTask, generation: 1 },
            },
          },
        ],
      },
    ];

    const behind = { kind: 'library-file', fileId: file, membershipId: person, read: null };
    const application = async source => {
      await run(
        `INSERT INTO $s.tf_file_skill_sources(file_id,invocation_id,sources) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
        [file, skill, JSON.stringify([source])],
      );
      const accepts = item =>
        f.runtime.transaction(w.id, { minimum: 0, maximum: 1000 }, async tx => {
          try {
            await requireTableSources(
              {
                ...bindTableSourceAuthorization(tx, actor),
                requireGitHubSource: async () => {},
                requireTeamGitHubSource: async () => {},
              },
              actor,
              [item],
            );
            return true;
          } catch (error) {
            if (
              error instanceof AccessDenied ||
              error.name === 'McpEgressDenied' ||
              error.name === 'GitHubChatUnsupported'
            )
              return false;
            throw error;
          }
        });
      const result = { behind: await accepts(behind), direct: await accepts(source) };
      await run(`DELETE FROM $s.tf_file_skill_sources WHERE file_id=$1`, [file]);
      return result;
    };
    const database = async (source, membershipId = person) => {
      const check = async item =>
        (await run(`SELECT $s.tf_table_source_allowed($1,$2,$3) AS allowed`, [membershipId, w.userId, item])).rows[0]
          .allowed;
      return { behind: await check({ kind: 'skill-file-source', source }), direct: await check(source) };
    };
    const refused = { behind: false, direct: false };
    for (const { name, source, direct, losses, wrong } of cases) {
      const readable = { behind: true, direct };
      assert.deepEqual(await application(source), readable, name);
      assert.deepEqual(await database(source), readable, name);
      assert.deepEqual(await database(source, randomUUID()), refused, name);
      for (const [lose, restore] of losses) {
        await run(lose);
        assert.deepEqual(await application(source), refused, `${name}: ${lose}`);
        assert.deepEqual(await database(source), refused, `${name}: ${lose}`);
        await run(restore);
      }
      const conversationId = source.conversationId ?? source.investigation?.origin.conversationId;
      if (conversationId && name !== 'google-file') {
        const [move, back] = set('tf_conversations', conversationId, `project_id='${project}'`, 'project_id=NULL');
        await run(move);
        assert.deepEqual(await application(source), readable, `${name} in a project`);
        assert.deepEqual(await database(source), readable, `${name} in a project`);
        await run(back);
      }
      for (const change of wrong) {
        const altered = JSON.parse(JSON.stringify({ ...source, ...change }));
        assert.deepEqual(await application(altered), refused, `${name}: ${JSON.stringify(change)}`);
        assert.deepEqual(await database(altered), refused, `${name}: ${JSON.stringify(change)}`);
      }
      assert.deepEqual(await database(source), readable, name);
    }
  },
);
