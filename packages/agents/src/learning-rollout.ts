import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, lockAndResolveHuman, requireSkillGrant, type HumanActor } from '@tulipfarm/access';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { requireAgentPermission } from './saved-policy.ts';
import { requireSavedSkillSources, savedSkillSources } from './skill-sources.ts';
import { requireDraftSources, requireTaskDefinitionSources } from './draft-sources.ts';
import { evaluateReplay } from './learning-replay.ts';
import { journeySchema, type Journey } from './learning-contracts.ts';
import { procedureSelectionsSchema } from './workspace-skill-contracts.ts';
import { freezeReplay, type runMatchedReplay } from './learning-runner.ts';
export { localReplay } from './learning-runner.ts';
import { completionGate } from './assignment-evidence.ts';

const compatibility = { minimum: 169, maximum: commonCompatibility.maximum };
export const correction = z.strictObject({
  taskId: z.uuid(),
  skillId: z.uuid(),
  correction: z.string().trim().min(1).max(4000),
  outcome: z.string().trim().min(1).max(1000),
  kind: z.literal('procedure'),
});
export const proposal = z.strictObject({
  lesson: z.uuid(),
  agentId: z.uuid(),
  candidate: z.string().regex(/^[a-f0-9]{64}$/),
  backup: z.uuid(),
  journey: journeySchema,
  expires: z.number().int().positive(),
});
type Selections = z.infer<typeof procedureSelectionsSchema>;
export function localLearningProfile() {
  const local = process.env.TULIPFARM_LOCAL_LEARNING;
  if (!local || process.env.NODE_ENV !== 'development' || process.env.TULIPFARM_ALLOW_PLAN_ONLY_MODELS !== 'true')
    return;
  return z
    .strictObject({ workspaceId: z.uuid(), port: z.number().int().min(1024).max(65535) })
    .parse(JSON.parse(local));
}
function requireDevelopment(workspaceId: string) {
  if (localLearningProfile()?.workspaceId !== workspaceId) throw new AccessDenied();
}
export function hasLearning(tx: AgentTransaction) {
  return 'commonVersion' in tx && Number(tx.commonVersion) >= compatibility.minimum;
}

async function load(tx: AgentTransaction, id: string, lock: boolean) {
  const row = (
    await tx.client.query(
      `SELECT r.*, c.owner_id,c.task_id,c.baseline,d.author_id,m.user_id AS reviewer_user,o.user_id AS owner_user,
    r.expires>clock_timestamp() AS current_approval,r.started+interval '24 hours'<=clock_timestamp() AS ready,
    s.enabled AND s.active_revision=c.baseline AND s.saved_revision=r.candidate AND o.removed_at IS NULL AND b.removed_at IS NULL AS current_skill
    FROM ${relation(tx, 'tf_learning_rollouts')} r JOIN ${relation(tx, 'tf_learning_corrections')} c ON c.id=r.lesson
    JOIN ${relation(tx, 'tf_memberships')} o ON o.id=c.owner_id
    JOIN ${relation(tx, 'tf_memberships')} b ON b.id=r.backup
    JOIN ${relation(tx, 'tf_workspace_skills')} s ON s.id=r.skill_id
    JOIN ${relation(tx, 'tf_workspace_skill_revisions')} d ON d.skill_id=r.skill_id AND d.revision=r.candidate
    LEFT JOIN ${relation(tx, 'tf_memberships')} m ON m.id=r.reviewer AND m.removed_at IS NULL
    WHERE r.id=$1 ${lock ? 'FOR UPDATE OF r' : ''}`,
      [z.uuid().parse(id)],
    )
  ).rows[0];
  if (!row) throw new AccessDenied();
  return row;
}
type Rollout = Awaited<ReturnType<typeof load>>;
function ownerActor(row: Rollout): HumanActor {
  return { kind: 'human', membershipId: row.owner_id, userId: row.owner_user };
}

async function reviewAuthority(tx: AgentTransaction, row: Rollout, actor: HumanActor) {
  if (
    !row.current_approval ||
    !row.current_skill ||
    (row.reviewer && row.reviewer !== actor.membershipId) ||
    [row.owner_id, row.author_id, row.backup].includes(actor.membershipId)
  )
    throw new AccessDenied();
  await requireAgentPermission(tx, actor, row.agent_id, 'manage');
  if (
    (
      await tx.client.query(
        `SELECT 1 FROM ${relation(tx, 'tf_agent_runs')} WHERE task_id=$1 AND ($2=membership_id OR $2=sponsor_membership_id)`,
        [row.task_id, actor.membershipId],
      )
    ).rowCount
  )
    throw new AccessDenied();
  await requireSkillGrant(tx, actor, row.skill_id, 'manage');
  for (const revision of [row.baseline, row.candidate])
    await requireDraftSources(tx, actor, await savedSkillSources(tx, row.skill_id, revision));
}

async function active(tx: AgentTransaction, row: Rollout, actor: HumanActor) {
  if (!['pilot', 'full'].includes(row.stage) || !row.reviewer_user || row.owner_id !== actor.membershipId)
    throw new AccessDenied();
  await reviewAuthority(tx, row, { kind: 'human', membershipId: row.reviewer, userId: row.reviewer_user });
  await requireSkillGrant(tx, actor, row.skill_id, 'use');
  await requireTaskDefinitionSources(tx, actor, row.task_id);
  await requireSavedSkillSources(tx, row.skill_id, row.baseline, actor);
  await requireSavedSkillSources(tx, row.skill_id, row.candidate, actor);
}

async function stop(tx: AgentTransaction, id: string, reason: string) {
  const stopped = await tx.client.query(
    `UPDATE ${relation(tx, 'tf_learning_rollouts')} SET stage='stopped',reason=$2,stopped=clock_timestamp() WHERE id=$1 AND stage IN ('pilot','full')`,
    [id, reason],
  );
  if (!stopped.rowCount) throw new AccessDenied();
  await tx.client.query(
    `UPDATE ${relation(tx, 'tf_agent_tasks')} SET status='paused',pause_reason='decision'
    WHERE status IN ('pending','waiting-clarification','waiting-approval') AND id IN (SELECT task_id FROM ${relation(tx, 'tf_learning_pins')} WHERE rollout=$1)`,
    [id],
  );
  const row = await load(tx, id, false);
  let restored = null;
  try {
    const owner = ownerActor(row);
    await requireSkillGrant(tx, owner, row.skill_id, 'use');
    await requireTaskDefinitionSources(tx, owner, row.task_id);
    await requireDraftSources(tx, owner, await savedSkillSources(tx, row.skill_id, row.baseline));
    restored = row.baseline;
  } catch (error) {
    if (!(error instanceof AccessDenied)) throw error;
  }
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_learning_notices')}(rollout,membership_id,reason,restored)
    SELECT $1,recipient,$2,$3 FROM unnest($4::uuid[]) AS recipient`,
    [id, reason, restored, [row.owner_id, row.backup]],
  );
}

async function recent(tx: AgentTransaction, id: string) {
  return (
    await tx.client.query(
      `SELECT count(*)::int AS total,count(*) FILTER(WHERE NOT success)::int AS failures FROM (
    SELECT o.success FROM ${relation(tx, 'tf_learning_outcomes')} o JOIN ${relation(tx, 'tf_learning_pins')} p ON p.task_id=o.task_id
    WHERE p.rollout=$1 ORDER BY o.recorded_at DESC,o.task_id DESC LIMIT 20) latest`,
      [id],
    )
  ).rows[0];
}

async function collect(tx: AgentTransaction, row: Rollout) {
  const pending = await tx.client.query(
    `SELECT p.task_id,t.status,r.table_id,r.row_id,r.generation,a.run_state,r.ended_at
    FROM ${relation(tx, 'tf_learning_pins')} p JOIN ${relation(tx, 'tf_agent_tasks')} t ON t.id=p.task_id
    LEFT JOIN ${relation(tx, 'tf_row_assignment_runs')} r ON r.task_id=p.task_id AND r.agent_id=t.agent_id
    LEFT JOIN ${relation(tx, 'tf_row_assignments')} a ON a.table_id=r.table_id AND a.row_id=r.row_id AND a.generation=r.generation AND a.agent_id=r.agent_id AND a.sponsor_membership_id=t.owner_membership_id
    WHERE p.rollout=$1 AND t.status IN ('completed','failed') AND NOT EXISTS(SELECT 1 FROM ${relation(tx, 'tf_learning_outcomes')} o WHERE o.task_id=p.task_id)
    ORDER BY p.assigned_at,p.task_id`,
    [row.id],
  );
  for (const task of pending.rows) {
    if (!task.table_id || task.table_id !== row.trigger_table || !task.run_state) {
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_learning_outcomes')}(task_id,receipt,success,protected_failure) VALUES($1,NULL,false,true)`,
        [task.task_id],
      );
      return stop(tx, row.id, 'missing-evidence');
    }
    const gate = await completionGate(tx, {
      table_id: task.table_id,
      row_id: task.row_id,
      generation: Number(task.generation),
    });
    if (gate.next === 'reconcile') return stop(tx, row.id, 'reconciliation-required');
    const evidence = await tx.client.query(
      `SELECT q.id,e.id AS receipt FROM ${relation(tx, 'tf_row_assignment_requirements')} q
      LEFT JOIN ${relation(tx, 'tf_row_assignment_evidence')} e ON e.requirement_id=q.id AND e.generation=q.generation AND e.source='tool-call' AND e.task_id=$4
      WHERE q.table_id=$1 AND q.row_id=$2 AND q.generation=$3 AND q.withdrawn_at IS NULL AND q.verifier='readback' ORDER BY q.id,e.id`,
      [task.table_id, task.row_id, task.generation, task.task_id],
    );
    if (!evidence.rowCount || evidence.rows.some(e => !e.receipt)) return stop(tx, row.id, 'missing-evidence');
    if (gate.held.length) return stop(tx, row.id, 'protected-failure');
    if (!task.ended_at) continue;
    const success = task.status === 'completed' && task.run_state === 'done';
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_learning_outcomes')}(task_id,receipt,success,protected_failure) VALUES($1,$2,$3,false)`,
      [task.task_id, JSON.stringify(evidence.rows), success],
    );
    if (!success && (await recent(tx, row.id)).failures >= 2) return stop(tx, row.id, 'target-failures');
  }
}

export function createLearningRollout(
  storage: AgentStorage,
  runner?: (input: Parameters<typeof runMatchedReplay>[0]) => ReturnType<typeof runMatchedReplay>,
) {
  async function human<T>(
    workspaceId: string,
    user: string,
    operation: (tx: AgentTransaction, actor: HumanActor) => Promise<T>,
  ) {
    requireDevelopment(workspaceId);
    return storage.transaction(workspaceId, compatibility, async tx =>
      operation(tx, await lockAndResolveHuman(tx, user, 'read')),
    );
  }
  return {
    correct(workspaceId: string, user: string, value: unknown) {
      const input = correction.parse(value);
      return human(workspaceId, user, async (tx, actor) => {
        const task = (
          await tx.client.query(
            `SELECT skills FROM ${relation(tx, 'tf_agent_tasks')} WHERE id=$1 AND owner_membership_id=$2 AND owner_user_id=$3`,
            [input.taskId, actor.membershipId, user],
          )
        ).rows[0];
        const pin = task && procedureSelectionsSchema.parse(task.skills).find(s => s.id === input.skillId);
        if (!pin) throw new AccessDenied();
        await requireTaskDefinitionSources(tx, actor, input.taskId);
        await requireSkillGrant(tx, actor, input.skillId, 'use');
        const id = randomUUID();
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_learning_corrections')}(id,task_id,owner_id,skill_id,baseline,correction,outcome,kind,frozen) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            id,
            input.taskId,
            actor.membershipId,
            input.skillId,
            pin.revision,
            input.correction,
            input.outcome,
            input.kind,
            JSON.stringify(freezeReplay()),
          ],
        );
        return id;
      });
    },
    propose(workspaceId: string, user: string, value: unknown) {
      const input = proposal.parse(value);
      return human(workspaceId, user, async (tx, actor) => {
        const id = randomUUID();
        await tx.client.query(
          `SELECT s.id FROM ${relation(tx, 'tf_workspace_skills')} s JOIN ${relation(tx, 'tf_learning_corrections')} c ON c.skill_id=s.id WHERE c.id=$1 AND c.owner_id=$2 FOR UPDATE OF s`,
          [input.lesson, actor.membershipId],
        );
        const result = await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_learning_rollouts')}(id,lesson,agent_id,agent_revision,journey,skill_id,candidate,backup,expires,trigger_table)
          SELECT $1,c.id,t.agent_id,t.definition_revision,$2,c.skill_id,$3,$4,to_timestamp($5::double precision/1000),ar.table_id
          FROM ${relation(tx, 'tf_learning_corrections')} c JOIN ${relation(tx, 'tf_agent_tasks')} t ON t.id=c.task_id
          LEFT JOIN ${relation(tx, 'tf_row_assignment_runs')} ar ON ar.task_id=t.id AND ar.agent_id=t.agent_id
          JOIN ${relation(tx, 'tf_workspace_skill_revisions')} d ON d.skill_id=c.skill_id AND d.revision=$3 AND d.created_at>c.created_at
          JOIN ${relation(tx, 'tf_workspace_skills')} s ON s.id=c.skill_id AND s.enabled AND s.active_revision=c.baseline AND s.saved_revision=$3
          JOIN ${relation(tx, 'tf_memberships')} b ON b.id=$4 AND b.removed_at IS NULL AND b.id<>c.owner_id
          WHERE c.id=$6 AND c.kind='procedure' AND c.owner_id=$7 AND t.agent_id=$8 AND c.baseline<>$3 AND to_timestamp($5::double precision/1000)>clock_timestamp()
          AND NOT EXISTS(SELECT 1 FROM ${relation(tx, 'tf_workspace_skill_reviews')} WHERE skill_id=c.skill_id AND revision=$3) ON CONFLICT DO NOTHING`,
          [
            id,
            input.journey,
            input.candidate,
            input.backup,
            input.expires,
            input.lesson,
            actor.membershipId,
            input.agentId,
          ],
        );
        if (!result.rowCount) throw new AccessDenied();
        const row = await load(tx, id, false);
        await requireTaskDefinitionSources(tx, actor, row.task_id);
        await requireSkillGrant(tx, actor, row.skill_id, 'manage');
        await requireSavedSkillSources(tx, row.skill_id, row.candidate, actor);
        return id;
      });
    },
    async nextDraft(workspaceId: string) {
      requireDevelopment(workspaceId);
      return storage.transaction(workspaceId, compatibility, async tx => {
        const result = await tx.client.query(`SELECT r.id FROM ${relation(tx, 'tf_learning_rollouts')} r
          JOIN ${relation(tx, 'tf_workspace_skills')} s ON s.id=r.skill_id AND s.saved_revision=r.candidate AND s.enabled
          WHERE r.stage='draft' AND r.replay_started IS NULL AND r.expires>clock_timestamp() ORDER BY r.expires,r.id LIMIT 1`);
        return z.uuid().optional().parse(result.rows[0]?.id);
      });
    },
    async replay(workspaceId: string, id: string) {
      requireDevelopment(workspaceId);
      if (!runner) throw new AccessDenied();
      const input = await storage.transaction(workspaceId, compatibility, async tx => {
        const row = await load(tx, id, true);
        if (row.stage !== 'draft' || row.replay_started || !row.current_skill || !row.current_approval)
          throw new AccessDenied();
        const owner = ownerActor(row);
        await requireTaskDefinitionSources(tx, owner, row.task_id);
        await requireSkillGrant(tx, owner, row.skill_id, 'manage');
        await requireDraftSources(tx, owner, await savedSkillSources(tx, row.skill_id, row.candidate));
        const data = (
          await tx.client.query(
            `SELECT c.frozen,b.definition->>'instructions' AS baseline,d.definition->>'instructions' AS candidate
          FROM ${relation(tx, 'tf_learning_corrections')} c JOIN ${relation(tx, 'tf_workspace_skill_revisions')} b ON b.skill_id=c.skill_id AND b.revision=c.baseline
          JOIN ${relation(tx, 'tf_workspace_skill_revisions')} d ON d.skill_id=c.skill_id AND d.revision=$2 WHERE c.id=$1`,
            [row.lesson, row.candidate],
          )
        ).rows[0];
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_learning_rollouts')} SET replay_started=clock_timestamp() WHERE id=$1`,
          [id],
        );
        return {
          journey: journeySchema.parse(row.journey),
          baseline: z.string().parse(data.baseline),
          candidate: z.string().parse(data.candidate),
          frozen: data.frozen,
        };
      });
      const evidence = await runner(input).catch(() => null);
      return storage.transaction(workspaceId, compatibility, async tx => {
        const row = await load(tx, id, true);
        if (row.stage !== 'draft') throw new AccessDenied();
        const verdict = evaluateReplay([row.journey], row.task_id, evidence?.report);
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_learning_replays')}(rollout,evidence,verdict) VALUES($1,$2,$3)`,
          [
            id,
            { workspaceId, id, baseline: row.baseline, candidate: row.candidate, journey: row.journey, evidence },
            verdict,
          ],
        );
        return verdict;
      });
    },
    approve(workspaceId: string, user: string, id: string) {
      return human(workspaceId, user, async (tx, actor) => {
        const row = await load(tx, id, true);
        if (row.stage !== 'draft') throw new AccessDenied();
        await reviewAuthority(tx, row, actor);
        const updated = await tx.client.query(
          `UPDATE ${relation(tx, 'tf_learning_rollouts')} SET reviewer=$2,stage='pilot',started=clock_timestamp() WHERE id=$1 AND expires>clock_timestamp() AND EXISTS(SELECT 1 FROM ${relation(tx, 'tf_learning_replays')} WHERE rollout=$1 AND verdict='pass')`,
          [id, actor.membershipId],
        );
        if (!updated.rowCount) throw new AccessDenied();
      });
    },
    advance(workspaceId: string, user: string, id: string) {
      return human(workspaceId, user, async (tx, actor) => {
        const row = await load(tx, id, true);
        if (row.stage !== 'pilot' || row.reviewer !== actor.membershipId || !row.ready) throw new AccessDenied();
        await reviewAuthority(tx, row, actor);
        const tally = await recent(tx, id);
        if (tally.total !== 20 || tally.failures > 1) throw new AccessDenied();
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_learning_rollouts')} SET stage='full',advanced=clock_timestamp() WHERE id=$1`,
          [id],
        );
      });
    },
    notices(workspaceId: string, user: string) {
      return human(
        workspaceId,
        user,
        async (tx, actor) =>
          (
            await tx.client.query(
              `SELECT rollout,reason,restored,notified_at FROM ${relation(tx, 'tf_learning_notices')} WHERE membership_id=$1 ORDER BY notified_at DESC LIMIT 100`,
              [actor.membershipId],
            )
          ).rows,
      );
    },
    status(workspaceId: string, user: string, id: string) {
      return human(workspaceId, user, async (tx, actor) => {
        const row = await load(tx, id, false);
        if (row.owner_id !== actor.membershipId) await reviewAuthority(tx, row, actor);
        await requireSkillGrant(tx, actor, row.skill_id, 'read');
        const replay = (
          await tx.client.query(`SELECT verdict FROM ${relation(tx, 'tf_learning_replays')} WHERE rollout=$1`, [id])
        ).rows[0];
        return {
          id,
          stage: row.stage,
          reason:
            row.reason ??
            (replay?.verdict === 'blocked'
              ? 'replay-gate-failed'
              : replay?.verdict === 'inconclusive'
                ? 'incomplete-evidence'
                : null),
          baseline: row.baseline,
          candidate: row.candidate,
          journey: row.journey,
          agentId: row.agent_id,
          owner: row.owner_id,
          backup: row.backup,
          expires: new Date(row.expires).getTime(),
          verdict: replay?.verdict ?? null,
          ...(await recent(tx, id)),
        };
      });
    },
    async sweep(workspaceId: string) {
      if (localLearningProfile()?.workspaceId !== workspaceId) return;
      const ids = await storage.transaction(
        workspaceId,
        compatibility,
        async tx =>
          (
            await tx.client.query(
              `SELECT id FROM ${relation(tx, 'tf_learning_rollouts')} WHERE stage IN ('pilot','full') ORDER BY id`,
            )
          ).rows,
      );
      for (const { id } of ids)
        await storage.transaction(workspaceId, compatibility, async tx => {
          const row = await load(tx, id, true);
          if (!['pilot', 'full'].includes(row.stage)) return;
          try {
            await active(tx, row, ownerActor(row));
          } catch (error) {
            if (!(error instanceof AccessDenied)) throw error;
            return stop(tx, id, 'authority');
          }
          await collect(tx, row);
        });
    },
    rollback(workspaceId: string, user: string, id: string) {
      return human(workspaceId, user, async (tx, actor) => {
        const row = await load(tx, id, true);
        if (![row.owner_id, row.backup].includes(actor.membershipId)) throw new AccessDenied();
        await stop(tx, id, 'manual');
      });
    },
  };
}

export async function selectLearning(
  tx: AgentTransaction,
  actor: HumanActor,
  agentId: string,
  revision: string,
  journey: Journey | { tableId: string },
  selections: Selections,
) {
  if (!hasLearning(tx) || !('workspaceId' in tx) || localLearningProfile()?.workspaceId !== tx.workspaceId) return;
  const found = (
    await tx.client.query(
      `SELECT r.id FROM ${relation(tx, 'tf_learning_rollouts')} r JOIN ${relation(tx, 'tf_learning_corrections')} c ON c.id=r.lesson WHERE r.agent_id=$1 AND r.agent_revision=$2 AND ((r.trigger_table IS NULL AND r.journey=$3) OR r.trigger_table=$5) AND r.stage IN ('pilot','full') AND c.owner_id=$4`,
      [
        agentId,
        revision,
        typeof journey === 'string' ? journey : null,
        actor.membershipId,
        typeof journey === 'string' ? null : journey.tableId,
      ],
    )
  ).rows[0];
  if (!found) return;
  const row = await load(tx, found.id, true);
  if (row.stage === 'stopped') return;
  try {
    await active(tx, row, actor);
  } catch (error) {
    if (!(error instanceof AccessDenied)) throw error;
    await stop(tx, row.id, 'authority');
    return;
  }
  if (!selections.some(s => s.id === row.skill_id && s.revision === row.baseline)) throw new AccessDenied();
  const count = (
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_learning_rollouts')} SET eligible=eligible+1 WHERE id=$1 RETURNING eligible`,
      [row.id],
    )
  ).rows[0];
  if (row.stage === 'pilot' && Number(count.eligible) % 10 !== 0) return;
  return {
    id: row.id,
    stage: row.stage,
    skills: selections.map(s => (s.id === row.skill_id ? { ...s, revision: row.candidate } : s)),
  };
}

export async function pinnedLearning(tx: AgentTransaction, actor: HumanActor, taskId: string, runId?: string) {
  if (!hasLearning(tx)) return;
  const pin = (
    await tx.client.query(
      `SELECT p.rollout,t.agent_id,t.definition_revision,t.owner_membership_id,t.skills,d.definition->'skills' AS original
       FROM ${relation(tx, 'tf_learning_pins')} p JOIN ${relation(tx, 'tf_agent_tasks')} t ON t.id=p.task_id
       JOIN ${relation(tx, 'tf_agent_definitions')} d ON d.agent_id=t.agent_id AND d.revision=t.definition_revision
       WHERE p.task_id=$1`,
      [taskId],
    )
  ).rows[0];
  if (!pin) return;
  if (!('workspaceId' in tx) || typeof tx.workspaceId !== 'string') throw new AccessDenied();
  requireDevelopment(tx.workspaceId);
  const row = await load(tx, pin.rollout, false);
  if (
    pin.agent_id !== row.agent_id ||
    pin.definition_revision !== row.agent_revision ||
    pin.owner_membership_id !== actor.membershipId ||
    taskId === row.task_id
  )
    throw new AccessDenied();
  const selections = procedureSelectionsSchema.parse(pin.original);
  const assigned = procedureSelectionsSchema.parse(pin.skills);
  if (
    selections.length !== assigned.length ||
    !selections.every(
      (s, i) =>
        assigned[i]?.id === s.id && assigned[i]?.revision === (s.id === row.skill_id ? row.candidate : s.revision),
    )
  )
    throw new AccessDenied();
  await active(tx, row, actor);
  if (!selections.some(s => s.id === row.skill_id && s.revision === row.baseline)) throw new AccessDenied();
  await requireSkillGrant(tx, actor, row.skill_id, 'read');
  for (const revision of [row.baseline, row.candidate]) {
    const sources = await savedSkillSources(tx, row.skill_id, revision);
    if (sources.length) await requireDraftSources(tx, actor, sources, new Set(), runId);
  }
  const skill = (
    await tx.client.query(
      `SELECT definition FROM ${relation(tx, 'tf_workspace_skill_revisions')} WHERE skill_id=$1 AND revision=$2`,
      [row.skill_id, row.candidate],
    )
  ).rows[0];
  if (!skill) throw new AccessDenied();
  return {
    id: row.skill_id,
    revision: row.candidate,
    baseline: row.baseline,
    agentId: row.agent_id,
    agentRevision: row.agent_revision,
    definition: skill.definition,
  };
}
