import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { pipelined } from '@tulipfarm/workspace-storage/transaction-reads';
import { approvedSearchDocuments } from '../dist/authorization/approval.js';
import { sqlExternalAuthority } from '../dist/authorization/external.js';
import { createKnowledgeStore } from '../dist/internal/store.js';
import { AccessDenied, approvedKnowledgeSources, withCheckedSources } from '@tulipfarm/access';
import { KnowledgeError } from '../dist/internal/contracts.js';

const store = createKnowledgeStore({
  runtime: { transaction: () => assert.fail('the comparison runs in its own transaction') },
  ...sqlExternalAuthority(),
});

const { requireExternalSource, requireExternalProof } = sqlExternalAuthority();
const runtime = { transaction: () => assert.fail('the comparison runs in its own transaction') };
const narrowerStores = [
  createKnowledgeStore({ runtime }),
  createKnowledgeStore({ runtime, requireExternalSource, requireExternalProof }),
];

export async function compareSearchAccess(db, workspace, readers, { family, revokeLogin }) {
  const client = db.platform;
  const table = name => qualified(workspace.names.schema, `tf_knowledge_${name}`);
  const memberships = qualified(workspace.names.schema, 'tf_memberships');
  const tx = { client, schema: workspace.names.schema, workspaceId: workspace.id, commonVersion: 1000 };
  const providers = family === 'atlassian' ? ['confluence', 'jira'] : [family];
  const ofFamily = `source_id IN (SELECT id FROM ${table('sources')} WHERE provider=ANY($1))`;

  async function published() {
    const { rows } = await client.query(
      `SELECT d.id,d.source_id,d.observed_revision_id,d.lexical_publication_id,s.access_epoch,s.provider
        FROM ${table('documents')} d JOIN ${table('sources')} s ON s.id=d.source_id
        WHERE d.tombstoned_at IS NULL AND d.observed_revision_id IS NOT NULL AND d.lexical_publication_id IS NOT NULL`,
    );
    return rows.map(row => ({
      provider: row.provider,
      dependency: {
        kind: 'knowledge-document',
        workspaceId: workspace.id,
        documentId: row.id,
        sourceId: row.source_id,
        revisionId: row.observed_revision_id,
        publicationId: row.lexical_publication_id,
        accessEpoch: row.access_epoch,
      },
    }));
  }
  async function decide(actor, documents) {
    const dependencies = documents.map(document => document.dependency);
    const approved = await approvedSearchDocuments(tx, actor, dependencies);
    const chat = await approvedKnowledgeSources(store.bind(tx), actor, dependencies);
    assert.deepEqual(
      [...chat].map(source => source.documentId).sort(),
      [...approved].sort(),
      'a chat reuses exactly what a search approves',
    );
    const eligible = new Set();
    for (const dependency of dependencies)
      try {
        await store.eligible(tx, actor, dependency);
        eligible.add(dependency.documentId);
      } catch (error) {
        if (!(error instanceof AccessDenied) && !(error instanceof KnowledgeError)) throw error;
      }
    return { approved, eligible };
  }

  const documents = await published();
  const own = documents.filter(document => providers.includes(document.provider));
  assert.ok(own.length, `the fixture has published ${family} documents`);
  const actors = readers.map(reader => ({ kind: 'human', ...reader }));
  const granted = [];
  for (const actor of actors) {
    const { approved, eligible } = await decide(actor, documents);
    assert.deepEqual([...approved].sort(), [...eligible].sort(), 'one query approves what each check approves');
    if (own.some(document => approved.has(document.dependency.documentId))) granted.push(actor);
  }
  assert.ok(granted.length, `a reader can open the ${family} documents`);

  const run = (sql, ...values) => client.query(sql, values);
  const changes = {
    'member removed': () =>
      run(
        `UPDATE ${memberships} SET removed_at=clock_timestamp() WHERE id=ANY($1)`,
        granted.map(actor => actor.membershipId),
      ),
    'member taken off the source': () => run(`DELETE FROM ${table(`${family}_members`)}`),
    'source removed': () =>
      run(
        `UPDATE ${table('sources')} SET state='removed',removed_at=clock_timestamp(),retain_until=clock_timestamp()+interval '31 days' WHERE provider=ANY($1)`,
        providers,
      ),
    'source disconnected': () =>
      run(`UPDATE ${table('sources')} SET state='disconnected' WHERE provider=ANY($1)`, providers),
    'access epoch moved on': () =>
      run(`UPDATE ${table('sources')} SET access_epoch=access_epoch+1 WHERE provider=ANY($1)`, providers),
    'proof expired': () =>
      run(
        `UPDATE ${table('access_proofs')} SET acl_checked_at=clock_timestamp()-interval '3 minutes',
          membership_checked_at=clock_timestamp()-interval '3 minutes',expires_at=clock_timestamp()-interval '1 second'`,
      ),
    'proof dated in the future': () =>
      run(
        `UPDATE ${table('access_proofs')} SET acl_checked_at=clock_timestamp()+interval '1 minute',
          membership_checked_at=clock_timestamp()+interval '1 minute',expires_at=clock_timestamp()+interval '3 minutes'`,
      ),
    'proof from another epoch': () => run(`UPDATE ${table('access_proofs')} SET access_epoch=access_epoch+1`),
    'proof missing': () => run(`DELETE FROM ${table('access_proofs')}`),
    'document deleted': () =>
      run(`UPDATE ${table('documents')} SET tombstoned_at=clock_timestamp() WHERE ${ofFamily}`, providers),
    'login revoked': () => revokeLogin(granted),
  };
  for (const [name, change] of Object.entries(changes)) {
    await client.query('BEGIN');
    try {
      await change();
      for (const actor of granted) {
        const { approved, eligible } = await decide(actor, own);
        assert.deepEqual([...approved], [], `${name}: nothing is approved`);
        assert.deepEqual([...eligible], [], `${name}: the change really removes access`);
      }
    } finally {
      await client.query('ROLLBACK');
    }
  }

  await client.query('BEGIN');
  try {
    await run(`UPDATE ${table('sources')} SET state='paused' WHERE provider=ANY($1)`, providers);
    for (const actor of granted) {
      const { approved, eligible } = await decide(actor, own);
      assert.ok(eligible.size, 'a paused source stays readable');
      assert.deepEqual([...approved].sort(), [...eligible].sort());
    }
  } finally {
    await client.query('ROLLBACK');
  }

  for (const actor of granted) {
    const altered = (change: Record<string, unknown>) =>
      own.map(document => ({ ...document, dependency: { ...document.dependency, ...change } }));
    for (const [name, change] of Object.entries({
      'another workspace': { workspaceId: randomUUID() },
      'another source': { sourceId: randomUUID() },
      'an old revision': { revisionId: randomUUID() },
      'an old publication': { publicationId: randomUUID() },
      'an old epoch': { accessEpoch: 999 },
    })) {
      const { approved, eligible } = await decide(actor, altered(change));
      assert.deepEqual([...approved], [], `${name} is not approved`);
      assert.deepEqual([...eligible], [], `${name} is not eligible`);
    }
    const bound = store.bind(tx);
    const current = own.map(document => document.dependency);
    const readable = await approvedKnowledgeSources(bound, actor, current);
    const outdated = [...readable].flatMap(source => [
      { ...source, revisionId: randomUUID() },
      { ...source, accessEpoch: 999 },
      { ...source, publicationId: randomUUID() },
      { ...source, workspaceId: randomUUID() },
    ]);
    assert.deepEqual(
      await approvedKnowledgeSources(bound, actor, [...outdated, ...current, ...outdated]),
      readable,
      'a current source never vouches for an outdated copy of the same document',
    );
    const sourcesOf = dependency => bound.knowledgeSourceDependencies(dependency);
    const separately = [];
    for (const source of readable) separately.push(await sourcesOf(source));
    assert.deepEqual(
      (await pipelined(tx.client, () => [...readable].map(sourcesOf))).map(result => result.value),
      separately,
      'documents read together return their own sources',
    );
    assert.deepEqual(
      (await pipelined(tx.client, () => [...readable, ...outdated].map(sourcesOf))).map(result => result.status),
      [
        ...[...readable].map(() => 'fulfilled'),
        ...outdated.map(source => (source.accessEpoch === 999 ? 'fulfilled' : 'rejected')),
      ],
      'an outdated copy is still refused when read with current ones',
    );
    for (const narrower of narrowerStores)
      assert.equal(
        (await approvedKnowledgeSources(narrower.bind(tx), actor, current)).size,
        0,
        'a store with its own provider checks never uses the shared one',
      );
    const denied = {
      ...bound,
      requireKnowledgeSource: async () => {
        throw new AccessDenied();
      },
    };
    assert.equal(
      (await approvedKnowledgeSources(denied, actor, current)).size,
      0,
      'a transaction with its own check never uses the shared one',
    );
    await withCheckedSources(tx, async () => {
      assert.deepEqual(await approvedKnowledgeSources(bound, actor, current), readable);
      assert.equal((await approvedKnowledgeSources(denied, actor, current)).size, 0);
    });
    for (const stranger of [
      { ...actor, userId: randomUUID() },
      { ...actor, membershipId: randomUUID() },
    ])
      assert.deepEqual([...(await decide(stranger, documents)).approved], [], 'both halves of the identity must match');
    for (const revision of [
      `sources='[{"kind":"private-conversation","conversationId":"${randomUUID()}"}]'::jsonb`,
      `original=jsonb_build_object('kind','file','fileId',gen_random_uuid(),'sha256',repeat('a',64),'bytes',1)`,
    ]) {
      await client.query('BEGIN');
      try {
        await client.query(`ALTER TABLE ${table('revisions')} DISABLE TRIGGER USER`);
        await run(
          `UPDATE ${table('revisions')} SET ${revision} WHERE id=ANY($1)`,
          own.map(document => document.dependency.revisionId),
        );
        assert.deepEqual(
          [
            ...(await approvedSearchDocuments(
              tx,
              actor,
              own.map(document => document.dependency),
            )),
          ],
          [],
          'derived and uploaded documents keep the full check',
        );
      } finally {
        await client.query('ROLLBACK');
      }
    }
  }
}
