import { z } from 'zod';
import { qualified } from './names.ts';
import type { SqlClient } from './transactions.ts';

type Tx = { client: SqlClient; schema: string; commonVersion?: number };
const cap = z.int().nonnegative();
const assignment = z
  .strictObject({
    agentId: z.uuid(),
    sponsorId: z.uuid(),
    teamId: z.uuid(),
    projectId: z.uuid().optional(),
    workflowId: z.uuid().optional(),
  })
  .refine(b => !!b.projectId !== !!b.workflowId);
const enabled = z
  .strictObject({
    enabled: z.literal(true),
    workspace: cap,
    sponsor: cap,
    team: cap,
    agent: cap,
    project: cap.optional(),
    workflow: cap.optional(),
    run: cap,
    action: cap,
    bindings: z.array(assignment).min(1).max(1000),
  })
  .refine(p => p.bindings.every(b => (b.projectId ? p.project !== undefined : p.workflow !== undefined)));
export const creditPolicy = z.union([enabled, z.object({ enabled: z.literal(false) })]);
const table = (tx: Tx, name: string) => qualified(tx.schema, name);
const scale = 1000000000000n;
const midnight = `date_trunc('day', statement_timestamp(), 'UTC')`;

export class CreditLimit extends Error {
  readonly scope: string;
  readonly temporary: boolean;
  constructor(scope: string, temporary = false) {
    super(`credits-exhausted:${scope}`);
    this.scope = scope;
    this.temporary = temporary;
  }
}

async function policy(tx: Tx) {
  const { rows } = await tx.client.query(
    `SELECT version,policy FROM ${table(tx, 'tf_credit_policies')} ORDER BY version DESC LIMIT 1`,
  );
  if (!rows.length) return null;
  return { version: String(rows[0].version), limits: creditPolicy.parse(rows[0].policy) };
}

async function exposure(tx: Tx) {
  const { rows } = await tx.client.query(`SELECT scope,
    coalesce(sum(u.reserved) FILTER(WHERE u.charged IS NULL),0)::text held,
    coalesce(sum(u.charged),0)::text settled
    FROM ${table(tx, 'tf_credit_admissions')} a JOIN ${table(tx, 'tf_credit_usage')} u USING(id)
    CROSS JOIN LATERAL unnest(a.scopes) scope
    WHERE a.settled_at IS NULL OR a.settled_at>=${midnight} GROUP BY scope`);
  return z.array(z.object({ scope: z.string(), held: z.string(), settled: z.string() })).parse(rows);
}

function activeWaits(tx: Tx) {
  return `SELECT q.* FROM ${table(tx, 'tf_credit_waits')} q
    JOIN ${table(tx, 'tf_model_generations')} g USING(run_id,generation)
    JOIN ${table(tx, 'tf_agent_runs')} r ON r.id=q.run_id
    WHERE g.status IN ('pending','running') AND r.status IN ('ready','running','waiting')
      AND (q.task_id IS NULL OR EXISTS(SELECT 1 FROM ${table(tx, 'tf_agent_tasks')} t
        JOIN ${table(tx, 'tf_agent_task_runs')} b ON t.id=b.task_id AND t.generation=b.generation
        WHERE t.id=q.task_id AND b.run_id=q.run_id AND t.status='pending'))`;
}

export async function governanceSummary(tx: Tx) {
  const current = await policy(tx);
  const usage = await tx.client
    .query(`SELECT a.id,a.version,a.lineage,a.scopes,b.sponsor,b.team,b.target,b.kind,u.model_id,u.created_at,a.settled_at,
    CASE WHEN charged IS NULL THEN reserved ELSE 0 END::text held,coalesce(charged,0)::text settled
    FROM ${table(tx, 'tf_credit_admissions')} a JOIN ${table(tx, 'tf_credit_usage')} u USING(id)
    JOIN ${table(tx, 'tf_credit_assignments')} b USING(root_id)
    ORDER BY u.created_at DESC,a.id LIMIT 200`);
  const changes = await tx.client.query(
    `SELECT version,operator,created_at,policy->'enabled' enabled FROM ${table(tx, 'tf_credit_policies')} ORDER BY version DESC LIMIT 100`,
  );
  return {
    policy: current?.limits ?? { enabled: false },
    version: current?.version,
    usage: usage.rows,
    balances: await exposure(tx),
    changes: changes.rows,
    queue: (await tx.client.query(`${activeWaits(tx)} ORDER BY position LIMIT 200`)).rows,
    refusals: (
      await tx.client.query(`SELECT * FROM ${table(tx, 'tf_credit_decisions')} ORDER BY sequence DESC LIMIT 200`)
    ).rows,
  };
}

export type CreditAssignment = z.infer<typeof assignment>;
async function enrollment(tx: Tx, b: CreditAssignment) {
  const target = b.projectId
    ? `EXISTS(SELECT 1 FROM ${table(tx, 'tf_projects')} p JOIN ${table(tx, 'tf_project_members')} pm ON pm.project_id=p.id
      WHERE p.id=$3 AND p.archived_at IS NULL AND pm.membership_id=m.id AND pm.removed_at IS NULL)`
    : `EXISTS(SELECT 1 FROM ${table(tx, 'tf_workflows')} w WHERE w.id=$3 AND w.sponsor_membership_id=m.id AND w.enabled AND w.archived_at IS NULL)`;
  const { rows } = await tx.client.query(
    `SELECT mt.enrollment_id FROM ${table(tx, 'tf_memberships')} m
    JOIN ${table(tx, 'tf_member_teams')} mt ON mt.membership_id=m.id
    WHERE m.id=$1 AND m.removed_at IS NULL AND mt.team_id=$2 AND ${target}
    AND EXISTS(SELECT 1 FROM ${table(tx, 'tf_agents')} WHERE id=$4)`,
    [b.sponsorId, b.teamId, b.projectId ?? b.workflowId, b.agentId],
  );
  return z.uuid().optional().parse(rows[0]?.enrollment_id);
}

export async function saveCreditPolicy(tx: Tx, operator: string, input: unknown) {
  const result = creditPolicy.safeParse(input);
  if (!result.success) return false;
  const next = result.data;
  if (next.enabled) for (const binding of next.bindings) if (!(await enrollment(tx, binding))) return false;
  await tx.client.query(`INSERT INTO ${table(tx, 'tf_credit_policies')}(operator,policy) VALUES($1,$2)`, [
    operator,
    next,
  ]);
  return true;
}

type Request = {
  id: string;
  flowId: string;
  agentId: string | null;
  taskId?: string;
  assignment?: CreditAssignment;
  modelRun?: { id: string; generation: number };
};
async function lineage(tx: Tx, input: Request) {
  const tasks = table(tx, 'tf_agent_tasks');
  const { rows } = await tx.client.query(
    input.taskId
      ? `WITH RECURSIVE chain AS (
      SELECT id,agent_id,owner_membership_id sponsor,activation_id,parent_task_id,delegation_depth FROM ${tasks} WHERE id=$1 AND flow_id::text=$2
      UNION ALL SELECT p.id,p.agent_id,p.owner_membership_id,p.activation_id,p.parent_task_id,p.delegation_depth
      FROM ${tasks} p JOIN chain c ON c.parent_task_id=p.id AND c.delegation_depth=p.delegation_depth+1 WHERE p.flow_id::text=$2
    ) SELECT c.*,a.revoked_at FROM chain c JOIN ${table(tx, 'tf_agent_activations')} a ON a.id=c.activation_id AND a.agent_id=c.agent_id ORDER BY delegation_depth`
      : `SELECT r.id,r.agent_id,r.membership_id sponsor,a.revoked_at,NULL::uuid parent_task_id FROM ${table(tx, 'tf_agent_runs')} r
    JOIN ${table(tx, 'tf_agent_activations')} a ON a.id=r.activation_id AND a.agent_id=r.agent_id
    WHERE r.id::text=$1 AND r.kind='delegated' AND NOT EXISTS(SELECT 1 FROM ${table(tx, 'tf_agent_task_runs')} t WHERE t.run_id=r.id)`,
    input.taskId ? [input.taskId, input.flowId] : [input.flowId],
  );
  if (!input.taskId && !rows.length) {
    const known = await tx.client.query(
      `SELECT 1 FROM ${tasks} WHERE flow_id::text=$1 UNION ALL SELECT 1 FROM ${table(tx, 'tf_agent_runs')} WHERE id::text=$1 AND kind='delegated' LIMIT 1`,
      [input.flowId],
    );
    if (!known.rowCount && !input.agentId) return null;
    if (
      !known.rowCount &&
      (
        await tx.client.query(`SELECT 1 FROM ${table(tx, 'tf_agent_runs')} WHERE id::text=$1 AND kind='scheduled'`, [
          input.flowId,
        ])
      ).rowCount
    )
      return null;
  }
  const chain = z
    .array(
      z.object({
        id: z.uuid(),
        agent_id: z.uuid(),
        sponsor: z.uuid(),
        revoked_at: z.null(),
        parent_task_id: z.uuid().nullable(),
      }),
    )
    .min(1)
    .safeParse(rows);
  if (!chain.success) throw new CreditLimit('authority');
  const leaf = chain.data.at(-1);
  if (
    !leaf ||
    leaf.id !== (input.taskId ?? input.flowId) ||
    (input.agentId && input.agentId !== leaf.agent_id) ||
    chain.data.some((r, i) => r.sponsor !== leaf.sponsor || r.parent_task_id !== (chain.data[i - 1]?.id ?? null))
  )
    throw new CreditLimit('authority');
  return chain.data;
}

export async function admitCredits(tx: Tx, input: Request, amount: bigint, dispatch = false) {
  if ((tx.commonVersion ?? 0) < 178) return null;
  const current = await policy(tx);
  if (!current?.limits.enabled) return null;
  const chain = await lineage(tx, input);
  if (!chain) return null;
  const root = chain[0]!;
  const limits = current.limits;
  const pin = (await tx.client.query(`SELECT * FROM ${table(tx, 'tf_credit_assignments')} WHERE root_id=$1`, [root.id]))
    .rows[0];
  const candidates = limits.bindings.filter(
    b =>
      b.agentId === root.agent_id &&
      b.sponsorId === root.sponsor &&
      (!pin ||
        (pin.sponsor === b.sponsorId &&
          pin.team === b.teamId &&
          pin.target === (b.projectId ?? b.workflowId) &&
          pin.kind === (b.projectId ? 'project' : 'workflow'))) &&
      (!input.assignment ||
        (input.assignment.teamId === b.teamId &&
          input.assignment.workflowId === b.workflowId &&
          input.assignment.projectId === b.projectId)),
  );
  const b = candidates[0];
  if (
    !b ||
    candidates.length !== 1 ||
    chain.some(
      r =>
        !limits.bindings.some(
          a =>
            a.sponsorId === b.sponsorId &&
            a.agentId === r.agent_id &&
            a.teamId === b.teamId &&
            a.projectId === b.projectId &&
            a.workflowId === b.workflowId,
        ),
    )
  )
    throw new CreditLimit('assignment');
  const enrolled = await enrollment(tx, b);
  if (!enrolled || (pin && pin.enrollment !== enrolled)) throw new CreditLimit('revoked');
  const kind = b.projectId ? 'project' : 'workflow';
  const target = b.projectId ?? b.workflowId;
  const scopes = new Map<string, number>([
    ['workspace', limits.workspace],
    [`sponsor:${b.sponsorId}`, limits.sponsor],
    [`team:${b.teamId}`, limits.team],
    [`${kind}:${target}`, limits[kind]!],
  ]);
  for (const r of chain) {
    scopes.set(`agent:${r.agent_id}`, limits.agent);
    scopes.set(`run:${r.id}`, limits.run);
  }
  if (amount > BigInt(limits.action) * scale) throw new CreditLimit('action');
  for (const [key, value] of scopes) if (amount > BigInt(value) * scale) throw new CreditLimit(key);
  if (dispatch && !pin) throw new CreditLimit('assignment');
  if (!pin)
    await tx.client.query(
      `INSERT INTO ${table(tx, 'tf_credit_assignments')}(root_id,version,sponsor,enrollment,team,target,kind) VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [root.id, current.version, b.sponsorId, enrolled, b.teamId, target, kind],
    );
  if (amount > 0n && input.modelRun) {
    const earlier = await tx.client.query(
      `WITH waiting AS (${activeWaits(tx)}) SELECT scope FROM waiting
      WHERE scope=ANY($1::text[]) AND position<COALESCE((SELECT position FROM waiting WHERE run_id=$2 AND generation=$3),9223372036854775807)
      ORDER BY position LIMIT 1`,
      [[...scopes.keys(), 'account'], input.modelRun.id, input.modelRun.generation],
    );
    if (earlier.rowCount) throw new CreditLimit(z.string().parse(earlier.rows[0].scope), true);
  }
  if (amount > 0n)
    for (const balance of await exposure(tx)) {
      const value = scopes.get(balance.scope);
      if (value !== undefined && BigInt(balance.held) + BigInt(balance.settled) + amount > BigInt(value) * scale)
        throw new CreditLimit(balance.scope, true);
    }

  return { version: current.version, root: root.id, lineage: chain.map(r => r.id), scopes: [...scopes.keys()] };
}

export async function creditDispatchAllowed(tx: Tx, input: Request) {
  if ((tx.commonVersion ?? 0) < 178) return true;
  try {
    const current = await admitCredits(tx, input, 0n, true);
    if (!current) return true;
    return !!(
      await tx.client.query(
        `SELECT 1 FROM ${table(tx, 'tf_credit_admissions')} a JOIN ${table(tx, 'tf_credit_usage')} u USING(id)
          WHERE a.id=$1 AND a.root_id=$2 AND a.lineage=$3 AND a.scopes=$4 AND u.charged IS NULL AND u.flow_id=$5`,
        [input.id, current.root, current.lineage, current.scopes, input.flowId],
      )
    ).rowCount;
  } catch (error) {
    if (error instanceof CreditLimit) return false;
    throw error;
  }
}

export async function governedModelRun(tx: Tx, runId: string) {
  if ((tx.commonVersion ?? 0) < 178 || !(await policy(tx))?.limits.enabled) return false;
  return !!(
    await tx.client.query(`SELECT 1 FROM ${table(tx, 'tf_agent_runs')} WHERE id=$1 AND kind='delegated'`, [runId])
  ).rowCount;
}
