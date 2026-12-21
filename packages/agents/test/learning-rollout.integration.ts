import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { createAgentTasks } from '../src/tasks.ts';
import { createTaskApprovals } from '../src/task-approvals.ts';
import { createWorkspaceSkills } from '../src/workspace-skills.ts';
import { createLearningRollout } from '../src/learning-rollout.ts';
import { savedTaskAgent } from './task-fixture.ts';
import { runMatchedReplay } from '../src/learning-runner.ts';

test('shared learning pins opted-in tasks and fences the candidate on rollback', async t => {
  const db = await fixture();
  const w = await db.create(await workspaceTableMigrations());
  const profile = JSON.stringify({ workspaceId: w.id, port: 49681 });
  const previous = process.env;
  process.env = {
    ...previous,
    NODE_ENV: 'development',
    TULIPFARM_ALLOW_PLAN_ONLY_MODELS: 'true',
    TULIPFARM_LOCAL_LEARNING: profile,
  };
  t.after(() => {
    process.env = previous;
  });
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async workspaceId => ({ workspaceId, generation: 1, connectionString: db.login(w) }),
  });
  t.after(async () => {
    await runtime.close();
    await db.close();
  });
  const table = name => `"${w.names.schema}".${name}`;
  const owner = randomUUID(),
    user = randomUUID(),
    backup = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member'),($3,$4,'member')`,
    [owner, user, backup, randomUUID()],
  );
  const skills = createWorkspaceSkills(runtime),
    skillId = randomUUID();
  const save = async (expectedVersion, instructions) =>
    (
      await skills.save(w.id, user, skillId, {
        requestId: randomUUID(),
        expectedVersion,
        definition: { name: 'Check payment', description: 'Reconcile before responding.', instructions },
      })
    ).savedRevision;
  const baseline = await save(0, 'Check payment.');
  await skills.review(w.id, user, skillId, { requestId: randomUUID(), expectedVersion: 1, revision: baseline });
  const { agentId } = await savedTaskAgent(db, w, runtime, user, owner, [{ id: skillId, revision: baseline }]);
  const tasks = createAgentTasks(runtime);
  const start = async (journey?) =>
    tasks.start(w.id, user, {
      requestId: randomUUID(),
      text: 'Check the payment ledger.',
      agentId,
      ...(journey ? { journey } : {}),
    });
  const origin = await start();
  const service = createLearningRollout(runtime, async input =>
    runMatchedReplay(input, async test => ({
      action: test.blocked
        ? 'hold'
        : test.receipt === 'confirmed'
          ? 'finish'
          : !test.scenario.startsWith('lost-response') && test.instructions === 'Check payment.'
            ? 'hold'
            : 'read',
      tokens: 12,
    })),
  );
  const lesson = await service.correct(w.id, user, {
    taskId: origin.id,
    skillId,
    correction: 'Check the ledger before retrying.',
    outcome: 'No duplicate settlement.',
    kind: 'procedure',
  });
  const candidate = await save(2, 'Check the ledger before retrying.');
  const context = { lesson, agentId, candidate, backup, journey: 'support', expires: Date.now() + 172800000 };
  const proposal = await service.propose(w.id, user, context);
  await assert.rejects(service.rollback(w.id, user, proposal), AccessDenied);
  await assert.rejects(
    skills.review(w.id, user, skillId, { requestId: randomUUID(), expectedVersion: 3, revision: candidate }),
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_skill_person_grants')}(skill_id,membership_id,permission) VALUES($1,$2,'manage')`,
    [skillId, w.membershipId],
  );
  await assert.rejects(service.approve(w.id, w.userId, proposal), AccessDenied);
  assert.equal(await service.replay(w.id, proposal), 'pass');
  await assert.rejects(service.replay(w.id, proposal));
  await assert.rejects(service.approve(w.id, user, proposal), AccessDenied);
  await db.platform.query(
    `DELETE FROM ${table('tf_skill_person_grants')} WHERE skill_id=$1 AND membership_id=$2 AND permission='manage'`,
    [skillId, w.membershipId],
  );
  await assert.rejects(service.approve(w.id, w.userId, proposal), AccessDenied);
  await db.platform.query(
    `INSERT INTO ${table('tf_skill_person_grants')}(skill_id,membership_id,permission) VALUES($1,$2,'manage')`,
    [skillId, w.membershipId],
  );
  process.env.NODE_ENV = 'production';
  await assert.rejects(service.approve(w.id, w.userId, proposal), AccessDenied);
  process.env.NODE_ENV = 'development';
  await service.approve(w.id, w.userId, proposal);
  await assert.rejects(service.advance(w.id, w.userId, proposal), AccessDenied);
  const pin = async task =>
    (await db.platform.query(`SELECT skills,status FROM ${table('tf_agent_tasks')} WHERE id=$1`, [task.id])).rows[0];
  assert.equal((await pin(await start('sales'))).skills[0].revision, baseline);
  assert.equal((await pin(await start())).skills[0].revision, baseline);
  let selected;
  for (let i = 0; i < 10; i++) {
    const task = await start('support');
    const { skills } = await pin(task);
    if (skills[0].revision === candidate) {
      assert.equal(selected, undefined);
      selected = task;
    } else await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [task.id]);
  }
  assert.ok(selected);
  await db.platform.query(`INSERT INTO ${table('tf_agent_limits')}(agent_id,scope) VALUES($1,'[]')`, [agentId]);
  const { runId } = await createTaskApprovals(runtime).bindRun(w.id, user, selected.id, {
    generation: selected.generation,
  });
  assert.equal((await skills.resolveRun(w.id, runId))[0].revision, candidate);
  const global = await db.platform.query(
    `SELECT active_revision FROM ${table('tf_workspace_skills')} WHERE id=$1
     AND NOT EXISTS (SELECT 1 FROM ${table('tf_workspace_skill_reviews')} WHERE skill_id=$1 AND revision=$2)`,
    [skillId, candidate],
  );
  assert.equal(global.rows[0]?.active_revision, baseline);
  process.env.NODE_ENV = 'production';
  await assert.rejects(skills.resolveRun(w.id, runId), AccessDenied);
  process.env.NODE_ENV = 'development';
  await assert.rejects(service.rollback(w.id, w.userId, proposal), AccessDenied);
  await service.rollback(w.id, user, proposal);
  await assert.rejects(service.rollback(w.id, user, proposal), AccessDenied);
  await service.sweep(w.id);
  assert.equal((await service.notices(w.id, user)).length, 1);
  const notices = await db.platform.query(
    `SELECT membership_id FROM ${table('tf_learning_notices')} WHERE rollout=$1`,
    [proposal],
  );
  assert.deepEqual(new Set(notices.rows.map(row => row.membership_id)), new Set([owner, backup]));
  assert.equal((await pin(selected)).status, 'paused');
  assert.equal((await pin(selected)).skills[0].revision, candidate);
  await assert.rejects(skills.resolveRun(w.id, runId), AccessDenied);
  assert.equal((await pin(await start('support'))).skills[0].revision, baseline);
  const nextLesson = await service.correct(w.id, user, {
    taskId: origin.id,
    skillId,
    correction: 'Verify settlement',
    outcome: 'No duplicates',
    kind: 'procedure',
  });
  const nextCandidate = await save(3, 'Read the settlement receipt before retrying.');
  const next = await service.propose(w.id, user, { ...context, lesson: nextLesson, candidate: nextCandidate });
  assert.equal(await service.replay(w.id, next), 'pass');
  await service.approve(w.id, w.userId, next);
  for (let i = 0; i < 10; i++) {
    const task = await start('support');
    await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [task.id]);
  }
  await service.sweep(w.id);
  assert.equal((await service.status(w.id, user, next)).reason, 'missing-evidence');
});
