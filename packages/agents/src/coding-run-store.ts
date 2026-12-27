import { z } from 'zod';
import { AccessDenied, currentMember, lockAuthorization, uuidSchema, type HumanActor } from '@tulipfarm/access';
import { commonCompatibility, qualified, type SqlClient } from '@tulipfarm/workspace-storage/runtime';
import {
  CODING_RUN_APPROVAL_MS,
  codingAgents,
  codingCompletionSchema,
  codingRunDecisionSchema,
  type CodingAgent,
  type CodingRunStatus,
  type CodingRunView,
} from './coding-run-contracts.ts';

export type CodingRunTransaction = { client: SqlClient; schema: string };
export type CodingRunStorage = {
  transaction<T>(
    workspaceId: string,
    range: { minimum: number; maximum: number },
    action: (tx: CodingRunTransaction) => Promise<T>,
  ): Promise<T>;
};

export type CodingRunRecord = {
  id: string;
  actor: HumanActor;
  conversationId: string;
  turnId: string;
  generation: number;
  agent: CodingAgent;
  model?: string | null;
  repository: string;
  branch: string | null;
  task: string;
  planOwnerMembershipId: string;
  githubLogin: string | null;
  pullRequest?: boolean;
  completion?: z.infer<typeof codingCompletionSchema>;
  title?: string | null;
  digest: string;
};
export type CodingRunOrigin = { conversationId: string; turnId: string; generation: number };

const runningGraceMs = 5 * 60 * 1000;

const runTable = (tx: CodingRunTransaction) => qualified(tx.schema, 'tf_coding_runs');
const githubLoginVersion = 88;
const modelVersion = 127;
const pullRequestVersion = 158;

const rowSchema = z.object({
  id: uuidSchema,
  membership_id: uuidSchema,
  user_id: z.string(),
  conversation_id: uuidSchema,
  turn_id: uuidSchema,
  generation: z.number().int(),
  agent: z.enum(codingAgents),
  model: z.string().nullable(),
  repository: z.string(),
  branch: z.string().nullable(),
  task: z.string(),
  plan_owner_membership_id: uuidSchema,
  github_login: z.string().nullable(),
  pull_request: z.boolean(),
  completion: codingCompletionSchema,
  pull_checkpoint: z.unknown().nullable(),
  pr_title: z.string().nullable(),
  digest: z.string(),
  decision: z.enum(['pending', 'approved', 'denied']),
  decision_command_id: uuidSchema.nullable(),
  status: z.enum(['waiting', 'expired', 'running', 'finished', 'interrupted']),
  expires_at: z.date(),
  result: z.unknown().nullable(),
  expired: z.boolean(),
  overdue: z.boolean(),
});
type Row = z.infer<typeof rowSchema>;

async function loadRow(tx: CodingRunTransaction, id: string): Promise<Row | undefined> {
  return rowSchema.optional().parse(
    (
      await tx.client.query(
        `SELECT id, membership_id, user_id, conversation_id, turn_id, generation, agent,
           to_jsonb(r)->>'model' AS model, repository, branch, task,
           plan_owner_membership_id, to_jsonb(r)->>'github_login' AS github_login,
           COALESCE((to_jsonb(r)->>'pull_request')::boolean, false) AS pull_request,
           to_jsonb(r)->>'pr_title' AS pr_title,
           COALESCE(to_jsonb(r)->>'completion','open') AS completion,to_jsonb(r)->'pull_checkpoint' AS pull_checkpoint,
           digest, decision, decision_command_id, status, expires_at, result,
           expires_at <= clock_timestamp() AS expired,
           COALESCE(deadline_at <= clock_timestamp(), false) AS overdue
         FROM ${runTable(tx)} r WHERE id = $1`,
        [id],
      )
    ).rows[0],
  );
}

const recordOf = (row: Row): CodingRunRecord => ({
  id: row.id,
  actor: { kind: 'human', userId: row.user_id, membershipId: row.membership_id },
  conversationId: row.conversation_id,
  turnId: row.turn_id,
  generation: row.generation,
  agent: row.agent,
  model: row.model,
  repository: row.repository,
  branch: row.branch,
  task: row.task,
  planOwnerMembershipId: row.plan_owner_membership_id,
  githubLogin: row.github_login,
  pullRequest: row.pull_request,
  completion: row.completion,
  title: row.pr_title,
  digest: row.digest,
});
const originOf = (row: Row): CodingRunOrigin => ({
  conversationId: row.conversation_id,
  turnId: row.turn_id,
  generation: row.generation,
});

function statusOf(row: Row): CodingRunStatus {
  if (row.status !== 'waiting') return row.status;
  if (row.decision === 'denied') return 'denied';
  if (row.decision === 'approved') return 'approved';
  return row.expired ? 'expired' : 'awaiting-approval';
}
const outcomeOf = (row: Row) => z.object({ status: z.string() }).safeParse(row.result).data?.status ?? null;

function viewOf(row: Row): CodingRunView {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    agent: row.agent,
    model: row.model,
    repository: row.repository,
    branch: row.branch,
    task: row.task,
    digest: row.digest,
    ownPlan: row.plan_owner_membership_id === row.membership_id,
    githubLogin: row.github_login,
    pullRequest: row.pull_request,
    ...(row.pull_request ? { completion: row.completion } : {}),
    title: row.pr_title,
    status: statusOf(row),
    expiresAt: row.expires_at.toISOString(),
    outcome: outcomeOf(row),
  };
}

export async function proposeCodingRun(
  storage: CodingRunStorage,
  workspaceId: string,
  run: CodingRunRecord,
  preApproved = false,
) {
  await storage.transaction(workspaceId, commonCompatibility, tx => {
    const version = (tx as { commonVersion?: number }).commonVersion ?? 0;
    const login = version >= githubLoginVersion;
    const hasModel = version >= modelVersion;
    const hasPullRequest = version >= pullRequestVersion;
    const shipping = run.completion && run.completion !== 'open';
    if (shipping && (version < 171 || !run.pullRequest)) throw new AccessDenied();
    const columns = [
      'id',
      'membership_id',
      'user_id',
      'conversation_id',
      'turn_id',
      'generation',
      'agent',
      'repository',
      'branch',
      'task',
      'plan_owner_membership_id',
      'digest',
      'expires_at',
      ...(login ? ['github_login'] : []),
      ...(hasModel ? ['model'] : []),
      ...(hasPullRequest ? ['pull_request', 'pr_title'] : []),
      ...(shipping ? ['completion'] : []),
      ...(preApproved ? ['decision', 'decision_command_id', 'decided_at'] : []),
    ];
    const values: unknown[] = [
      run.id,
      run.actor.membershipId,
      run.actor.userId,
      run.conversationId,
      run.turnId,
      run.generation,
      run.agent,
      run.repository,
      run.branch,
      run.task,
      run.planOwnerMembershipId,
      run.digest,
      CODING_RUN_APPROVAL_MS,
      ...(login ? [run.githubLogin] : []),
      ...(hasModel ? [run.model ?? null] : []),
      ...(hasPullRequest ? [Boolean(run.pullRequest), run.title ?? null] : []),
      ...(shipping ? [run.completion] : []),
      ...(preApproved ? ['approved', run.id] : []),
    ];
    const placeholders = values.map((_, index) =>
      index === 12 ? `clock_timestamp() + $${index + 1} * interval '1 millisecond'` : `$${index + 1}`,
    );
    if (preApproved) placeholders.push('clock_timestamp()');
    return tx.client.query(
      `INSERT INTO ${runTable(tx)} (${columns.join(', ')})
       VALUES (${placeholders.join(', ')})
       ON CONFLICT (id) DO NOTHING`,
      values,
    );
  });
}

export async function viewCodingRun(tx: CodingRunTransaction, actor: HumanActor, runId: string) {
  const row = await loadRow(tx, z.uuid().parse(runId));
  return row && row.membership_id === actor.membershipId ? viewOf(row) : undefined;
}

export class CodingRunDecisionConflict extends Error {
  constructor() {
    super('coding-run-conflict');
    this.name = 'CodingRunDecisionConflict';
  }
}

export async function decideCodingRun(
  tx: CodingRunTransaction,
  actor: HumanActor,
  runId: string,
  input: unknown,
): Promise<{ view: CodingRunView; origin: CodingRunOrigin }> {
  const decision = codingRunDecisionSchema.parse(input);
  const stored = decision.decision === 'approve' ? 'approved' : 'denied';
  await lockAuthorization(tx);
  await currentMember(tx, actor);
  const id = z.uuid().parse(runId);
  const row = await loadRow(tx, id);
  if (!row || row.membership_id !== actor.membershipId) throw new AccessDenied();
  const replay = (current: Row) => {
    if (current.decision_command_id !== decision.commandId || current.decision !== stored) return undefined;
    return { view: viewOf(current), origin: originOf(current) };
  };
  if (row.decision !== 'pending') {
    const earlier = replay(row);
    if (!earlier) throw new CodingRunDecisionConflict();
    return earlier;
  }
  if (row.status !== 'waiting' || row.expired || row.digest !== decision.digest) throw new CodingRunDecisionConflict();
  const live = await tx.client.query(
    `SELECT 1 FROM ${qualified(tx.schema, 'tf_conversation_turns')} WHERE id=$1 AND generation=$2 AND status='waiting'`,
    [row.turn_id, row.generation],
  );
  if (!live.rowCount) throw new CodingRunDecisionConflict();
  await tx.client.query(
    `UPDATE ${runTable(tx)} SET decision=$2, decision_command_id=$3, decided_at=clock_timestamp()
     WHERE id=$1 AND decision='pending' AND status='waiting' AND expires_at > clock_timestamp()`,
    [id, stored, decision.commandId],
  );
  const decided = await loadRow(tx, id);
  const result = decided && replay(decided);
  if (!result) throw new CodingRunDecisionConflict();
  return result;
}

export type CodingRunEnd = { status: string; [key: string]: unknown };

const endings = {
  denied: "The person chose not to run this. Nothing ran. Don't run it again unless they ask.",
  expired: 'Nobody approved this run within 24 hours, so it expired. Nothing ran.',
  interrupted: 'The run stopped before completion was confirmed. Check the branch and pull request before retrying.',
} as const;
const ended = (status: keyof typeof endings) => ({
  state: 'done' as const,
  result: { status, message: endings[status] },
});

export async function resumeCodingRun(
  storage: CodingRunStorage,
  workspaceId: string,
  runId: string,
  start: () => Promise<void>,
): Promise<{ state: 'waiting' } | { state: 'done'; result: CodingRunEnd }> {
  const settle = async (status: 'expired' | 'interrupted', from: Row['status']) => {
    await storage.transaction(workspaceId, commonCompatibility, tx =>
      tx.client.query(
        `UPDATE ${runTable(tx)} SET status=$2, finished_at=CASE WHEN $2='interrupted' THEN clock_timestamp() END WHERE id=$1 AND status=$3`,
        [runId, status, from],
      ),
    );
    return resumeCodingRun(storage, workspaceId, runId, start);
  };
  const row = await storage.transaction(workspaceId, commonCompatibility, tx => loadRow(tx, runId));
  if (!row) throw new AccessDenied();
  switch (row.status) {
    case 'finished':
      return { state: 'done', result: z.object({ status: z.string() }).loose().parse(row.result) };
    case 'expired':
    case 'interrupted':
      return ended(row.status);
    case 'running':
      if (row.overdue) return settle('interrupted', 'running');
      if (row.pull_checkpoint) await start();
      return { state: 'waiting' };
  }
  if (row.decision === 'denied') return ended('denied');
  if (row.decision === 'pending') return row.expired ? settle('expired', 'waiting') : { state: 'waiting' };
  await start();
  return { state: 'waiting' };
}

export async function runApprovedCodingRun(
  storage: CodingRunStorage,
  workspaceId: string,
  runId: string,
  limitMs: number,
  execute: (run: CodingRunRecord) => Promise<Record<string, unknown>>,
  resume?: { attempt: number; lost(): Promise<boolean> },
) {
  const claimed = await storage.transaction(workspaceId, commonCompatibility, async tx => {
    const updated = await tx.client.query(
      `UPDATE ${runTable(tx)} AS r SET status='running', started_at=clock_timestamp(), deadline_at=clock_timestamp() + $2 * interval '1 millisecond'
       WHERE id=$1 AND decision='approved' AND (status='waiting' OR ($3 AND status='running' AND to_jsonb(r)->>'pull_checkpoint' IS NULL))`,
      [runId, limitMs + runningGraceMs, (resume?.attempt ?? 1) > 1],
    );
    return updated.rowCount ? loadRow(tx, runId) : undefined;
  });
  if (!claimed) return false;
  let result: Record<string, unknown> | undefined;
  try {
    result = await execute(recordOf(claimed));
  } finally {
    const continues = !result && (await resume?.lost());
    if (!continues)
      await storage.transaction(workspaceId, commonCompatibility, async tx => {
        if (claimed.completion !== 'open' && result?.status === 'waiting-for-pull-request') {
          checkpointSchema.parse(result);
          await tx.client.query(
            `UPDATE ${runTable(tx)} SET pull_checkpoint=$2,deadline_at=clock_timestamp()+interval '7 days' WHERE id=$1 AND status='running' AND pull_checkpoint IS NULL`,
            [runId, JSON.stringify(result)],
          );
          return;
        }
        if (claimed.completion !== 'open' && result?.status === 'completed') throw new AccessDenied();
        await tx.client.query(
          result
            ? `UPDATE ${runTable(tx)} SET status='finished', finished_at=clock_timestamp(), result=$2 WHERE id=$1 AND status='running'`
            : `UPDATE ${runTable(tx)} SET status='interrupted', finished_at=clock_timestamp() WHERE id=$1 AND status='running'`,
          result ? [runId, JSON.stringify(result)] : [runId],
        );
        await wakeCodingRunChat(tx, originOf(claimed));
      });
  }
  return true;
}

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const checkpointSchema = z.object({
  status: z.literal('waiting-for-pull-request'),
  branch: z.string().min(1),
  pullRequest: z.object({
    number: z.number().int().positive(),
    url: z.url(),
    headSha: sha,
    repositoryId: z.number().int().positive(),
    pullRequestId: z.number().int().positive(),
  }),
});
const shippingEvidence = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), headSha: sha }),
  z.strictObject({ status: z.literal('merged'), headSha: sha, mergeSha: sha }),
  z.strictObject({ status: z.literal('blocked'), headSha: sha, message: z.string().min(1).max(1024) }),
]);

export async function readCodingObjective(storage: CodingRunStorage, workspaceId: string, runId: string) {
  return storage.transaction(workspaceId, commonCompatibility, async tx => {
    const row = await loadRow(tx, runId);
    if (!row || row.status !== 'running' || !row.pull_checkpoint || row.overdue) return null;
    return { run: recordOf(row), ...checkpointSchema.parse(row.pull_checkpoint) };
  });
}

export async function settleCodingObjective(
  storage: CodingRunStorage,
  workspaceId: string,
  runId: string,
  input: z.infer<typeof shippingEvidence>,
) {
  const evidence = shippingEvidence.parse(input);
  return storage.transaction(workspaceId, commonCompatibility, async tx => {
    const row = await loadRow(tx, runId);
    if (
      !row ||
      row.status !== 'running' ||
      !row.pull_checkpoint ||
      row.overdue ||
      (evidence.status === 'ready' && row.completion !== 'ready')
    )
      return false;
    const checkpoint = checkpointSchema.parse(row.pull_checkpoint);
    if (checkpoint.pullRequest.headSha !== evidence.headSha) return false;
    const result = {
      ...row.pull_checkpoint,
      status: evidence.status === 'blocked' ? 'failed' : 'completed',
      shipping: evidence,
      message:
        evidence.status === 'blocked'
          ? evidence.message
          : `Pull request #${checkpoint.pullRequest.number} ${evidence.status === 'merged' ? 'merged' : 'is ready for merge'}.`,
    };
    const updated = await tx.client.query(
      `UPDATE ${runTable(tx)} SET status='finished',finished_at=clock_timestamp(),result=$2,pull_checkpoint=NULL WHERE id=$1 AND status='running' AND pull_checkpoint=$3::jsonb AND deadline_at>clock_timestamp()`,
      [runId, JSON.stringify(result), JSON.stringify(row.pull_checkpoint)],
    );
    if (!updated.rowCount) return false;
    await wakeCodingRunChat(tx, originOf(row));
    return true;
  });
}

export async function interruptCodingRun(storage: CodingRunStorage, workspaceId: string, runId: string) {
  await storage.transaction(workspaceId, commonCompatibility, async tx => {
    const row = await loadRow(tx, runId);
    if (!row || row.status !== 'running') return;
    await tx.client.query(
      `UPDATE ${runTable(tx)} AS r SET status='interrupted', finished_at=clock_timestamp() WHERE id=$1 AND status='running' AND (to_jsonb(r)->>'pull_checkpoint' IS NULL OR deadline_at<=clock_timestamp())`,
      [runId],
    );
    await wakeCodingRunChat(tx, originOf(row));
  });
}

async function wakeCodingRunChat(tx: CodingRunTransaction, origin: CodingRunOrigin) {
  await tx.client.query(
    `UPDATE ${qualified(tx.schema, 'tf_conversation_outbox')} SET next_attempt_at=clock_timestamp() WHERE turn_id=$1 AND generation=$2`,
    [origin.turnId, origin.generation],
  );
}
