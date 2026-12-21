import { createHash } from 'node:crypto';
import { AccessDenied, lockAndResolveHuman, type AuthorizationTransaction, type HumanActor } from '@tulipfarm/access';
import { requireProjectAccess } from '@tulipfarm/conversations/project-membership';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { operationDefinitionSchema } from './operation-contracts.ts';
import {
  controlStateSchema,
  operationInboxSchema,
  policySchema,
  reviewSchema,
  type ControlCommand,
  type OperationPolicy,
} from './operation-controls.ts';
import { OperationConflict, overlaps } from './operation-evaluation.ts';
import {
  currentWork,
  evaluated,
  operationCompatibility,
  operationTables,
  reconcileOperation,
  recordTransitions,
  refreshPending,
  resolveWork,
} from './operation-execution.ts';
import { operationRecords, operationSources } from './operation-sources.ts';
import type { WorkspaceStore } from './storage.ts';

export { runOperation, operationCompatibility } from './operation-execution.ts';
export { OperationConflict } from './operation-evaluation.ts';
type Tx = AuthorizationTransaction;
type Pool = WorkspaceStore['pool'];

async function options(tx: Tx, actor: HumanActor, pool: Pool) {
  const { teams, members } = operationTables(tx);
  const projects = (
    await tx.client.query(
      `SELECT p.id,p.name FROM ${qualified(tx.schema, 'tf_projects')} p JOIN ${qualified(tx.schema, 'tf_project_members')} pm ON pm.project_id=p.id
     WHERE pm.membership_id=$1 AND pm.removed_at IS NULL AND p.archived_at IS NULL ORDER BY p.name`,
      [actor.membershipId],
    )
  ).rows;
  const people = (await tx.client.query(`SELECT id,user_id FROM ${members} WHERE removed_at IS NULL`)).rows;
  const names = (
    await pool.query('SELECT id,name FROM app.users WHERE id::text=ANY($1::text[])', [people.map(m => m.user_id)])
  ).rows;
  const ids = new Map(people.map(m => [m.user_id, m.id]));
  const groups = (
    await tx.client.query(
      `SELECT t.id,t.name FROM ${qualified(tx.schema, 'tf_teams')} t JOIN ${teams} mt ON mt.team_id=t.id
     WHERE mt.membership_id=$1 AND left(t.name,1)<>'_' ORDER BY t.name`,
      [actor.membershipId],
    )
  ).rows;
  return {
    projects,
    destinations: [
      ...names.map(m => ({ kind: 'member', id: ids.get(m.id), name: m.name })),
      ...groups.map(t => ({ kind: 'team', id: t.id, name: t.name })),
    ],
  };
}

async function inbox(tx: Tx, actor: HumanActor, pool: Pool, workspace: string) {
  const { ops, switches, rules, members } = operationTables(tx);
  const grants = (
    await tx.client.query(
      `SELECT o.id,p.name,m.user_id FROM ${ops} o JOIN ${qualified(tx.schema, 'tf_projects')} p ON p.id=o.project_id AND p.archived_at IS NULL
     JOIN ${qualified(tx.schema, 'tf_project_members')} pm ON pm.project_id=p.id AND pm.removed_at IS NULL
     JOIN ${members} m ON m.id=o.owner_id AND m.removed_at IS NULL
     WHERE o.shared AND pm.membership_id=$1 AND o.owner_id<>$1`,
      [actor.membershipId],
    )
  ).rows;
  const shared = grants.length
    ? (
        await pool.query(
          `SELECT d.id,u.name AS owner,d.definition,d.sample_result AS sample FROM app.operation_drafts d JOIN app.users u ON u.id=d.owner_id
     WHERE workspace_id=$1 AND d.id=ANY($2::uuid[])`,
          [workspace, grants.map(g => g.id)],
        )
      ).rows.map(d => ({ ...d, project: grants.find(g => g.id === d.id).name }))
    : [];
  const requests = (
    await tx.client.query(
      `SELECT s.id,s.proposed_title AS proposed,o.published AS revision,r.policy#>>'{definition,title}' AS title FROM ${switches} s
     JOIN ${ops} o ON o.id=s.existing_id AND o.published=s.existing_revision
     JOIN ${rules} r ON r.operation_id=o.id AND r.revision=o.published
     WHERE s.state='requested' AND o.state IN ('paused','active') AND o.owner_id=$1`,
      [actor.membershipId],
    )
  ).rows;
  return operationInboxSchema.parse({ shared, requests, work: await currentWork(tx, actor) });
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Publication = Extract<ControlCommand, { mapping: unknown }>;

async function publication(
  tx: Tx,
  actor: HumanActor,
  command: Publication,
  policy: OperationPolicy,
  previous: number,
  paused: boolean,
  baseline: Record<string, string>,
) {
  const { ops, rules, switches } = operationTables(tx);
  const source = await operationRecords(tx, actor, policy.mapping.tableId);
  const matches = evaluated(policy, source, new Date());
  const key = digest([command.id, command.draftRevision, policy]);
  const candidates = (
    await tx.client.query(
      `SELECT o.id,o.owner_id,o.published,r.policy,s.state AS consent FROM ${ops} o
     JOIN ${rules} r ON r.operation_id=o.id AND r.revision=o.published
     LEFT JOIN ${switches} s ON s.existing_id=o.id AND s.existing_revision=o.published AND s.proposed_id=$1 AND s.consent_key=$2
     WHERE o.id<>$1 AND o.state IN ('active','paused') AND r.policy#>>'{mapping,tableId}'=$3 ORDER BY o.id`,
      [command.id, key, policy.mapping.tableId],
    )
  ).rows.filter(row => overlaps(policy, policySchema.parse(row.policy)));
  const needs = candidates.filter(row => row.owner_id !== actor.membershipId && row.consent !== 'approved');
  const review = digest([
    key,
    command.generation,
    source.source,
    matches,
    candidates.map(c => [c.id, c.published, c.consent]),
    source.overlaps,
  ]);
  if (command.action === 'inspect')
    return reviewSchema.parse({
      review,
      proposals: matches,
      external: source.overlaps.map(w => w.name),
      conflicts: candidates.map(c =>
        c.owner_id === actor.membershipId ? c.policy.definition.title : 'Another operation on this table',
      ),
      needsPermission: needs.length > 0,
      requested: needs.length > 0 && needs.every(c => c.consent === 'requested'),
    });
  if (review !== command.review) throw new OperationConflict('Records or rules changed. Try with real data again.');
  if (source.overlaps.length)
    throw new OperationConflict('An enabled workflow also handles these records. Resolve it in Workflows first.');
  if (command.action === 'request') {
    for (const conflict of needs)
      await tx.client.query(
        `INSERT INTO ${switches}(existing_id,existing_revision,proposed_id,proposed_title,consent_key) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(existing_id,existing_revision,proposed_id,consent_key) DO UPDATE SET state='requested' WHERE ${switches}.state='declined'`,
        [conflict.id, conflict.published, command.id, policy.definition.title, key],
      );
    return { saved: true };
  }
  if (needs.length || (candidates.length && !command.replace))
    throw new OperationConflict('Narrow the rule or confirm an authorized replacement.');
  for (const existing of candidates) {
    await tx.client.query(`UPDATE ${ops} SET state='replaced',generation=generation+1 WHERE id=$1`, [existing.id]);
    await tx.client.query(
      `UPDATE ${switches} SET state='used' WHERE existing_id=$1 AND proposed_id=$2 AND consent_key=$3`,
      [existing.id, command.id, key],
    );
  }
  const revision = previous + 1;
  await tx.client.query(`INSERT INTO ${rules}(operation_id,revision,policy) VALUES ($1,$2,$3)`, [
    command.id,
    revision,
    policy,
  ]);
  await tx.client.query(
    `UPDATE ${ops} SET state=$2,published=$3,generation=generation+1,updated_at=now() WHERE id=$1`,
    [command.id, paused ? 'paused' : 'active', revision],
  );
  await recordTransitions(tx, command.id, revision, baseline, matches, 'backlog');
  return { saved: true };
}

export function operationService(
  store: WorkspaceStore,
  workspace: string,
  user: string,
  request: { id?: string; command?: ControlCommand },
) {
  const { pool } = store;
  return store.runtime.transaction(workspace, operationCompatibility, async tx => {
    const command = request.command;
    const actor = await lockAndResolveHuman(
      tx,
      user,
      command?.action === 'share' || command?.action === 'group' ? 'write' : 'read',
    );
    const { ops, rules, work, switches } = operationTables(tx);
    if (command?.action === 'respond') {
      const result = await tx.client.query(
        `UPDATE ${switches} s SET state=$3 FROM ${ops} o WHERE s.id=$1 AND o.id=s.existing_id AND o.owner_id=$2
         AND o.published=s.existing_revision AND s.state='requested'`,
        [command.requestId, actor.membershipId, command.approve ? 'approved' : 'declined'],
      );
      if (!result.rowCount) throw new AccessDenied();
      return { saved: true };
    }
    if (command && 'workId' in command) {
      await resolveWork(tx, actor, command);
      return { saved: true };
    }
    const id = command?.id ?? request.id;
    if (!id) return inbox(tx, actor, pool, workspace);
    const write = command && command.action !== 'inspect';
    if (write) await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,742))', [workspace]);
    const draft = (
      await pool.query(
        'SELECT definition,revision FROM app.operation_drafts WHERE id=$1 AND workspace_id=$2 AND owner_id=$3',
        [id, workspace, user],
      )
    ).rows[0];
    if (!draft) throw new AccessDenied();
    const existing = (
      await tx.client.query(
        `SELECT o.*,r.policy FROM ${ops} o LEFT JOIN ${rules} r ON r.operation_id=o.id AND r.revision=o.published
       WHERE o.id=$1 ${write ? 'FOR UPDATE OF o' : ''}`,
        [id],
      )
    ).rows[0];
    if (existing && existing.owner_id !== actor.membershipId) throw new AccessDenied();
    if (!command) {
      const choices = await options(tx, actor, pool);
      return controlStateSchema.parse({
        ...choices,
        sources: await operationSources(tx, actor),
        published: existing?.published ?? 0,
        generation: existing?.generation ?? 0,
        projectId: choices.projects.some(p => p.id === existing?.project_id) ? existing.project_id : null,
        shared: existing?.shared ?? false,
        state: existing?.state ?? 'draft',
        policy: existing?.policy ?? null,
      });
    }
    if ((existing?.generation ?? 0) !== command.generation)
      throw new OperationConflict('Reload this operation to see its latest settings.');
    if (write && !existing)
      await tx.client.query(`INSERT INTO ${ops}(id,owner_id) VALUES($1,$2)`, [id, actor.membershipId]);
    if (command.action === 'group' || command.action === 'share') {
      const projectId = command.action === 'group' ? command.projectId : existing?.project_id;
      const shared = command.action === 'share' && command.shared;
      if (shared && !projectId) throw new OperationConflict('Choose a project first.');
      if (
        projectId &&
        (command.action === 'group' || shared) &&
        (await requireProjectAccess(tx, actor, projectId)).archived
      )
        throw new AccessDenied();
      await tx.client.query(`UPDATE ${ops} SET project_id=$2,shared=$3,generation=generation+1 WHERE id=$1`, [
        id,
        projectId ?? null,
        shared,
      ]);
      return { saved: true };
    }
    if ('mapping' in command) {
      if (command.draftRevision !== draft.revision) throw new OperationConflict('Reload to use the latest saved rule.');
      const { destination } = command.mapping;
      if (
        !(await options(tx, actor, pool)).destinations.some(d => d.kind === destination.kind && d.id === destination.id)
      )
        throw new AccessDenied();
      const policy = { definition: operationDefinitionSchema.parse(draft.definition), mapping: command.mapping };
      let baseline: Record<string, string> = {};
      if (existing?.state === 'replaced') throw new OperationConflict('This rule has been replaced.');
      if (existing?.published && command.action === 'publish') {
        const old = policySchema.parse(existing.policy);
        const source = await operationRecords(tx, actor, old.mapping.tableId);
        const now = new Date();
        await refreshPending(tx, actor, id, now, source, false);
        const observed = await reconcileOperation(
          tx,
          id,
          existing.published,
          old,
          source,
          existing.observed,
          existing.state === 'paused' ? 'missed' : 'active',
          now,
        );
        if (old.mapping.tableId === policy.mapping.tableId) baseline = observed;
      }
      return publication(tx, actor, command, policy, existing?.published ?? 0, existing?.state === 'paused', baseline);
    }
    const pausing = command.action === 'pause';
    if (existing?.state !== (pausing ? 'active' : 'paused'))
      throw new OperationConflict('The operation is not in the expected state.');
    const policy = policySchema.parse(existing.policy);
    const source = await operationRecords(tx, actor, policy.mapping.tableId);
    const now = new Date();
    if (!pausing && source.overlaps.length)
      throw new OperationConflict('Resolve the overlapping workflow before resuming.');
    await reconcileOperation(
      tx,
      id,
      existing.published,
      policy,
      source,
      existing.observed,
      pausing ? 'active' : 'missed',
      now,
    );
    if (pausing)
      await tx.client.query(
        `UPDATE ${work} SET state='held',generation=generation+1 WHERE operation_id=$1 AND state='review'`,
        [id],
      );
    else await refreshPending(tx, actor, id, now, source, true);
    await tx.client.query(`UPDATE ${ops} SET state=$2,generation=generation+1,updated_at=now() WHERE id=$1`, [
      id,
      pausing ? 'paused' : 'active',
    ]);
    return { saved: true };
  });
}
