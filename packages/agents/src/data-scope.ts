import { z } from 'zod';
import {
  canAccessAsset,
  canAccessTable,
  canAssignTeam,
  canUseAgentEnrollment,
  currentMember,
  humanTableGrantPredicate,
  type HumanActor,
} from '@tulipfarm/access';
import { tablePermissionSchema, type TablePermission } from '@tulipfarm/access/contracts';
import { pipelinedAll } from '@tulipfarm/workspace-storage/transaction-reads';
import { teamLabel } from '@tulipfarm/workspace-storage/team-labels';
import { scopeSchema } from './contracts.ts';
import { relation, type AgentTransaction } from './store.ts';
import { AgentError } from './saved-contracts.ts';

type Scope = z.infer<typeof scopeSchema>;
const scopedTablePermissions = tablePermissionSchema.options.filter(permission => permission !== 'table.create');

export async function tableAccessTeams(tx: AgentTransaction, actor: HumanActor) {
  const [teamRows, grantRows, tableRows] = await pipelinedAll(tx.client, [
    () =>
      tx.client.query(
        `SELECT t.id,t.name FROM ${relation(tx, 'tf_teams')} t JOIN ${relation(tx, 'tf_member_teams')} m ON m.team_id=t.id WHERE m.membership_id=$1 ORDER BY t.name,t.id`,
        [actor.membershipId],
      ),
    () =>
      tx.client.query(
        `SELECT g.team_id AS "teamId",c.id AS "assetId",array_agg(DISTINCT g.permission ORDER BY g.permission) AS permissions
           FROM ${relation(tx, 'tf_grants')} g JOIN ${relation(tx, 'tf_member_teams')} m ON m.team_id=g.team_id
           JOIN ${relation(tx, 'tf_table_catalog')} c ON c.id=g.asset_id OR c.owning_team_id=g.asset_id
           WHERE m.membership_id=$1 AND c.archived_at IS NULL AND g.permission LIKE 'table.row.%'
           GROUP BY g.team_id,c.id`,
        [actor.membershipId],
      ),
    () => tx.client.query(`SELECT id FROM ${relation(tx, 'tf_table_catalog')} WHERE archived_at IS NULL`),
  ]);
  const teams = z.array(z.object({ id: z.uuid(), name: z.string() })).parse(teamRows.rows);
  const grants = z
    .array(z.object({ teamId: z.uuid(), assetId: z.uuid(), permissions: scopeSchema.element.shape.permissions }))
    .parse(grantRows.rows);
  const adminTables =
    teams.some(team => team.name === '_admin') && (await currentMember(tx, actor)).role === 'admin'
      ? tableRows.rows.map(row => ({
          assetId: z.uuid().parse(row.id),
          permissions: scopedTablePermissions,
        }))
      : [];
  return pipelinedAll(
    tx.client,
    teams.map(team => async () => ({
      ...team,
      canAssign: await canAssignTeam(tx, actor, team.id),
      tableScope:
        team.name === '_admin' && adminTables.length
          ? adminTables
          : grants
              .filter(grant => grant.teamId === team.id)
              .map(({ assetId, permissions }) => ({ assetId, permissions })),
    })),
  );
}

function compatibleTableTeams(
  teams: Awaited<ReturnType<typeof tableAccessTeams>>,
  required: { assetId: string; permission: Scope[number]['permissions'][number] }[],
) {
  return teams
    .filter(
      team =>
        team.canAssign &&
        required.every(({ assetId, permission }) =>
          team.tableScope.some(bound => bound.assetId === assetId && bound.permissions.includes(permission)),
        ),
    )
    .map(({ id, name }) => ({ id, name: teamLabel(name) }));
}

export async function requestedTableRead(
  tx: AgentTransaction,
  actor: HumanActor,
  text: string,
  choice: string,
  limits: Scope,
  enrollment: readonly string[],
  supplied: Scope = [],
): Promise<Scope | undefined> {
  const [limit] = limits;
  if (
    !limit ||
    limits.length !== 1 ||
    enrollment.length !== 1 ||
    limit.permissions.length !== 1 ||
    limit.permissions[0] !== 'table.row.read' ||
    supplied.length > 1 ||
    (supplied.length === 1 &&
      (supplied[0]?.assetId !== limit.assetId ||
        supplied[0].permissions.length !== 1 ||
        supplied[0].permissions[0] !== 'table.row.read')) ||
    text.match(/\bread[- ]only access to\b/gi)?.length !== 1
  )
    return;
  const name =
    /(?:^|[.!;]\s+)(?:give it|(?:please )?(?:create|update) (?:an?|the) agent(?: named(?: (?!and |or |but |not |without |with )[\p{L}\p{N}_-]+)+)? with) read[- ]only access to the ([\p{L}\p{N}_ -]+) table(?:[.!]|$)/iu.exec(
      text,
    )?.[1];
  if (!name) return;
  const { tables } = await readEffectiveCapabilities(tx, actor, [limit.assetId]);
  const [table] = tables;
  if (table?.name?.toLowerCase() !== name.toLowerCase() || !table.permissions.includes('table.row.read')) return;
  const team = table.teams.find(entry => entry.id === enrollment[0] && entry.permissions.includes('table.row.read'));
  if (!team || (!supplied.length && choice.split('\n').at(-1) !== `Use ${team.name}`)) return;
  return [{ assetId: table.id, permissions: ['table.row.read'] }];
}

export async function ambiguousTableEnrollment(
  tx: AgentTransaction,
  actor: HumanActor,
  scope: Scope,
  enrollment: readonly string[],
  choice: string,
) {
  const required = scope.flatMap(({ assetId, permissions }) =>
    permissions.filter(permission => permission.startsWith('table.row.')).map(permission => ({ assetId, permission })),
  );
  if (!required.length) return;
  const compatible = compatibleTableTeams(await tableAccessTeams(tx, actor), required);
  if (compatible.length < 2) return;
  if (enrollment.length !== 1 || !choice) return compatible;
  const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mentioned = compatible.filter(team =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escape(team.name)}(?![\\p{L}\\p{N}])`, 'iu').test(choice),
  );
  const [team] = mentioned;
  if (!team || mentioned.length !== 1 || team.id !== enrollment[0]) return compatible;
  const directive = new RegExp(
    `(?:^(?:please )?(?:use|choose|select)|\\busing|(?:[.;,]|\\band) (?:please )?use|\\b(?:enroll|assign) (?:it|the agent) (?:in|to|under)) (?:the )?(?:team )?${escape(team.name)}(?: team)?(?: and activate it)?[.!]?$`,
    'iu',
  );
  if (directive.test(choice.split('\n').at(-1) ?? '')) return;
  return compatible;
}

export async function requireTableEnrollment(
  tx: AgentTransaction,
  actor: HumanActor,
  enrollment: readonly string[],
  scope: Scope,
  agentId: string,
) {
  const previousTeams = (
    await tx.client.query(`SELECT team_id FROM ${relation(tx, 'tf_agent_teams')} WHERE agent_id=$1`, [agentId])
  ).rows.map(row => z.uuid().parse(row.team_id));
  const previousLimits = scopeSchema.parse(
    (await tx.client.query(`SELECT scope FROM ${relation(tx, 'tf_agent_limits')} WHERE agent_id=$1`, [agentId])).rows[0]
      ?.scope ?? [],
  );
  const previousActivations = (
    await tx.client.query(
      `SELECT scope FROM ${relation(tx, 'tf_agent_activations')} WHERE agent_id=$1 AND revoked_at IS NULL`,
      [agentId],
    )
  ).rows.map(row => scopeSchema.parse(row.scope));
  const teams = await tableAccessTeams(tx, actor);
  const assignableTeams = teams.filter(team => team.canAssign).map(({ id, name }) => ({ id, name }));
  const adminEnrollment = (
    await tx.client.query(`SELECT 1 FROM ${relation(tx, 'tf_teams')} WHERE id=ANY($1::uuid[]) AND name='_admin'`, [
      enrollment,
    ])
  ).rowCount;
  if (adminEnrollment && (await currentMember(tx, actor)).role !== 'admin')
    throw new AgentError('agent-team-assignment-required', 403, {
      reason: 'team-not-assignable',
      compatibleTeams: assignableTeams,
    });
  if (enrollment.some(id => !previousTeams.includes(id) && !teams.some(team => team.id === id && team.canAssign)))
    throw new AgentError('agent-team-assignment-required', 403, {
      reason: 'team-not-assignable',
      compatibleTeams: assignableTeams,
    });
  const missing: { assetId: string; permission: Scope[number]['permissions'][number] }[] = [];
  for (const entry of scope)
    for (const permission of entry.permissions.filter(permission => permission.startsWith('table.row.'))) {
      const permits = (bound: Scope) =>
        bound.some(item => item.assetId === entry.assetId && item.permissions.includes(permission));
      if (permits(previousLimits) && previousActivations.some(permits)) continue;
      if (!(await canAccessAsset(tx, actor, entry.assetId, permission)))
        throw new AgentError('agent-table-access-unavailable', 403, {
          reason: 'requester-access-denied',
          assetId: entry.assetId,
          permission,
          compatibleTeams: [],
        });
      if (adminEnrollment) continue;
      const granted =
        enrollment.length > 0 &&
        (
          await tx.client.query(
            `SELECT 1 FROM ${relation(tx, 'tf_grants')} g JOIN ${relation(tx, 'tf_table_catalog')} c ON c.id=$2
           WHERE g.team_id=ANY($1::uuid[]) AND (g.asset_id=c.id OR g.asset_id=c.owning_team_id)
           AND g.permission=$3 AND c.archived_at IS NULL LIMIT 1`,
            [enrollment, entry.assetId, permission],
          )
        ).rowCount;
      if (!granted) missing.push({ assetId: entry.assetId, permission });
    }
  if (missing[0])
    throw new AgentError('agent-table-access-unavailable', 403, {
      reason: 'enrolled-team-grant-incompatible',
      ...missing[0],
      compatibleTeams: compatibleTableTeams(teams, missing),
    });
}

function grantingTableTeams(teams: Awaited<ReturnType<typeof tableAccessTeams>>, assetId: string) {
  return teams
    .filter(team => team.canAssign)
    .flatMap(team => {
      const permissions = team.tableScope
        .find(entry => entry.assetId === assetId)
        ?.permissions.filter((permission): permission is TablePermission => permission.startsWith('table.row.'));
      return permissions?.length ? [{ id: team.id, name: team.name, permissions }] : [];
    });
}

export async function tableAuthoringCapabilities(
  tx: AgentTransaction,
  actor: HumanActor,
  teams: Awaited<ReturnType<typeof tableAccessTeams>>,
) {
  const capabilities: {
    assetId: string;
    permissions: Scope[number]['permissions'];
    teams: { id: string; name: string; permissions: Scope[number]['permissions'] }[];
  }[] = [];
  const assignable = teams.filter(team => team.canAssign);
  for (const assetId of new Set(assignable.flatMap(team => team.tableScope.map(entry => entry.assetId)))) {
    const candidates = grantingTableTeams(assignable, assetId);
    const requested = [...new Set(candidates.flatMap(team => team.permissions))];
    const allowed = await pipelinedAll(
      tx.client,
      requested.map(permission => () => canAccessAsset(tx, actor, assetId, permission)),
    );
    const permissions = requested.filter((_, index) => allowed[index]);
    if (permissions.length)
      capabilities.push({
        assetId,
        permissions,
        teams: candidates
          .map(team => ({
            ...team,
            permissions: team.permissions.filter(permission => permissions.includes(permission)),
          }))
          .filter(team => team.permissions.length),
      });
  }
  return capabilities;
}

export async function readEffectiveCapabilities(tx: AgentTransaction, actor: HumanActor, tableIds?: readonly string[]) {
  const member = await currentMember(tx, actor);
  const visible = await humanTableGrantPredicate(tx, {
    membershipId: '$1',
    assetId: 'c.id',
    permissions: "ARRAY['table.row.read','table.schema.manage','table.row.delete']::text[]",
  });
  const catalog = z.array(z.object({ id: z.uuid(), name: z.string() })).parse(
    (
      await tx.client.query(
        `SELECT c.id,c.display_name AS name FROM ${relation(tx, 'tf_table_catalog')} c
         WHERE c.archived_at IS NULL AND ($2::uuid[] IS NULL OR c.id=ANY($2::uuid[]))
         AND ($3::boolean OR ${visible}) ORDER BY c.id LIMIT 101`,
        [actor.membershipId, tableIds ?? null, member.role === 'admin'],
      )
    ).rows,
  );
  const teams = await tableAccessTeams(tx, actor);
  const tables = [];
  let complete = catalog.length <= 100;
  let remainingTeams = 100;
  const listed = catalog.slice(0, 100);
  const allowed = await pipelinedAll(
    tx.client,
    listed.flatMap(table =>
      scopedTablePermissions.map(permission => () => canAccessTable(tx, actor, table.id, permission)),
    ),
  );
  for (const [position, table] of listed.entries()) {
    const effective: TablePermission[] = scopedTablePermissions.filter(
      (_, index) => allowed[position * scopedTablePermissions.length + index],
    );
    const readable = effective.includes('table.row.read');
    const permissions = effective.filter(
      permission => readable || (permission !== 'table.row.create' && permission !== 'table.row.update'),
    );
    if (!permissions.length) continue;
    const compatibleTeams = grantingTableTeams(teams, table.id)
      .map(team => ({
        ...team,
        name: teamLabel(team.name),
        permissions: team.permissions.filter(permission => permissions.includes(permission)),
      }))
      .filter(team => team.permissions.length);
    if (compatibleTeams.length > remainingTeams) complete = false;
    const grantingTeams = compatibleTeams.slice(0, remainingTeams);
    remainingTeams -= grantingTeams.length;
    tables.push({
      id: table.id,
      name: readable || effective.includes('table.schema.manage') ? table.name : null,
      permissions,
      teams: grantingTeams,
    });
  }
  const assignable = teams.filter(team => team.canAssign);
  return {
    complete: complete && assignable.length <= 100,
    tables,
    teams: assignable.slice(0, 100).map(({ id, name }) => ({ id, name: teamLabel(name) })),
  };
}

export async function effectiveAgentScope(
  tx: AgentTransaction,
  actor: HumanActor,
  agentId: string,
  activation: Scope,
  invocation: Scope = activation,
  activationId?: string,
): Promise<Scope> {
  if (!invocation.length) return [];
  const limits = scopeSchema.parse(
    (await tx.client.query(`SELECT scope FROM ${relation(tx, 'tf_agent_limits')} WHERE agent_id=$1`, [agentId])).rows[0]
      ?.scope ?? [],
  );
  const scope: Scope = [];
  for (const entry of invocation) {
    const permissions: Scope[number]['permissions'] = [];
    for (const permission of entry.permissions)
      if (
        activation.some(bound => bound.assetId === entry.assetId && bound.permissions.includes(permission)) &&
        limits.some(bound => bound.assetId === entry.assetId && bound.permissions.includes(permission)) &&
        (await canUseAgentEnrollment(tx, actor, agentId, entry.assetId, permission, activationId))
      ) {
        if (
          permission.startsWith('table.') &&
          permission !== 'table.create' &&
          !(
            await tx.client.query(
              `SELECT 1 FROM ${relation(tx, 'tf_table_catalog')} WHERE id=$1 AND archived_at IS NULL AND applied_revision IS NOT NULL`,
              [entry.assetId],
            )
          ).rowCount
        )
          continue;
        permissions.push(permission);
      }
    if (permissions.length) scope.push({ assetId: entry.assetId, permissions });
  }
  return scope;
}

export async function unavailableTableMessage(
  tx: AgentTransaction,
  actor: HumanActor,
  requested: Scope,
  effective: Scope,
) {
  const missing = requested.filter(entry =>
    entry.permissions.some(
      permission =>
        permission.startsWith('table.row.') &&
        !effective.some(bound => bound.assetId === entry.assetId && bound.permissions.includes(permission)),
    ),
  );
  if (!missing.length) return null;
  const names: string[] = [];
  for (const entry of missing) {
    const name =
      (await canAccessAsset(tx, actor, entry.assetId, 'table.row.read')) &&
      (
        await tx.client.query(`SELECT display_name FROM ${relation(tx, 'tf_table_catalog')} WHERE id=$1`, [
          entry.assetId,
        ])
      ).rows[0]?.display_name;
    names.push(typeof name === 'string' ? name : 'a selected table');
  }
  return `The agent couldn't reach ${names.join(', ')} with every required permission. Open the agent's Access settings and update Team enrollment, or use Change teams used for access in the builder to choose a granting team, then start a new task.`;
}
