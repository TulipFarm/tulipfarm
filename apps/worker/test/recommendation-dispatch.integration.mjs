import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { lockAndResolveHuman } from '@tulipfarm/access';
import { createPersonalMemoryService } from '@tulipfarm/conversations/personal-memory';
import { readSavedRecommendations } from '@tulipfarm/recommendations';
import { createRecommendationBudget } from '@tulipfarm/recommendations/budget';
import { recommendationEligibility } from '@tulipfarm/recommendations/configuration';
import { createRecommendationWork } from '@tulipfarm/recommendations/work';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { conversationFixture } from '../../../packages/conversations/test/fixture.mjs';
import { markWorkspaceReady } from '../../../packages/workspace-storage/test/integration/fixture.mjs';
import { createRecommendationActivities } from '../src/recommendation-activities.ts';

test(
  'committed changes travel through the real dispatcher and Temporal worker, never GET',
  { timeout: 60000 },
  async () => {
    const address = process.env.TASK_TEST_TEMPORAL_ADDRESS;
    assert.ok(address, 'Owned Temporal is required');
    const f = await conversationFixture();
    let native, connection, pool, stopSweep;
    const previousQueue = process.env.TEMPORAL_TASK_QUEUE;
    try {
      process.env.TEMPORAL_TASK_QUEUE = `recommendation-fixture-${randomUUID()}`;
      const { id: workspaceId, membershipId, userId } = f.workspace;
      const blockedMember = '00000000-0000-4000-8000-000000000001',
        blockedUser = randomUUID();
      await markWorkspaceReady(f.db.platform, workspaceId);
      await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
        randomUUID(),
        randomUUID(),
      ]);
      await f.db.platform.query(
        `INSERT INTO app.users(id,name,email,canonical_email,email_verified)
      VALUES($1,'Fixture blocked','blocked@example.test','blocked@example.test',true)`,
        [blockedUser],
      );
      await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
        blockedMember,
        blockedUser,
      ]);
      pool = new Pool({ connectionString: f.db.connectionString, max: 3 });
      const budget = createRecommendationBudget(pool, {
        workspacePicoUsd: '100',
        platformPicoUsd: '100',
        periodSeconds: 3600,
      });
      native = await NativeConnection.connect({ address });
      connection = await Connection.connect({ address });
      const client = new Client({ connection });
      let calls = 0;
      const activities = createRecommendationActivities({
        runtime: f.runtime,
        budget,
        eligible: async () => true,
        log: () => {},
        model: {
          modelId: 'fixture/model',
          generate: async (_context, _slots, meter) => {
            const settle = await meter('10');
            calls++;
            await settle('3');
            return JSON.stringify([
              {
                id: 'generated-live',
                kind: 'prompt',
                label: 'Plan a short checklist',
                brands: [],
                action: { kind: 'prompt', prompt: 'Help me plan a short checklist.' },
                sources: [`memory:${membershipId}`],
              },
            ]);
          },
        },
      });
      const workflowsPath = fileURLToPath(new URL('../dist/recommendation-workflows.js', import.meta.url));
      const worker = await Worker.create({
        connection: native,
        taskQueue: `${process.env.TEMPORAL_TASK_QUEUE}-recommendations`,
        workflowsPath,
        activities,
      });
      let blockedStarts = 0;
      const work = createRecommendationWork(f.runtime);
      const eligible = recommendationEligibility(pool);
      let stopped = false;
      let sweepRunning = Promise.resolve();
      const runSweep = async () => {
        while (!stopped) {
          const workspaces = (
            await pool.query(
              "SELECT workspace_id FROM app.workspace_storage WHERE stage = 'ready' ORDER BY workspace_id",
            )
          ).rows;
          for (const row of workspaces) {
            if (stopped) return;
            try {
              await work.compactEvents(row.workspace_id);
              await work.expireInvitations(row.workspace_id);
              const members = await work.pending(row.workspace_id, null);
              for (const member of members) {
                if (stopped) return;
                if (!(await eligible(row.workspace_id, member.userId))) continue;
                try {
                  if (member.membershipId === blockedMember) {
                    blockedStarts++;
                    throw new Error('fixture member delivery unavailable');
                  }
                  await connection.withDeadline(Date.now() + 10_000, () =>
                    client.workflow.signalWithStart('rebuildRecommendations', {
                      workflowId: `recommendations-v1-${row.workspace_id}-${member.membershipId}`,
                      taskQueue: `${process.env.TEMPORAL_TASK_QUEUE}-recommendations`,
                      args: [row.workspace_id, member.membershipId],
                      signal: 'wakeRecommendations',
                      signalArgs: [],
                      workflowIdConflictPolicy: 'USE_EXISTING',
                      workflowIdReusePolicy: 'ALLOW_DUPLICATE',
                    }),
                  );
                } catch {}
              }
            } catch {}
          }
          if (!stopped) await delay(50);
        }
      };
      stopSweep = async () => {
        stopped = true;
        await sweepRunning;
      };
      const read = () =>
        f.runtime.transaction(workspaceId, commonCompatibility, async tx => {
          const actor = await lockAndResolveHuman(tx, userId);
          return readSavedRecommendations(tx, actor.membershipId);
        });
      await worker.runUntil(async () => {
        sweepRunning = runSweep();
        for (let i = 0; i < 4; i++) assert.equal((await read()).status, 'unavailable');
        assert.equal(calls, 0);
        assert.equal(
          (await f.db.platform.query(`SELECT count(*)::int AS count FROM ${f.table('tf_recommendation_events')}`))
            .rows[0].count,
          0,
        );
        const memory = createPersonalMemoryService(f.runtime);
        await memory.save(workspaceId, userId, {
          content: 'Private fixture preference never stored in workflow history.',
          expectedRevision: 0,
        });
        await memory.save(workspaceId, blockedUser, { content: 'Another private preference.', expectedRevision: 0 });
        assert.equal((await read()).status, 'pending');
        await f.db.platform.query(
          `UPDATE ${f.table('tf_recommendation_refresh')} SET due_at=clock_timestamp()-interval '1 second'`,
        );
        for (let i = 0; ; i++) {
          if ((await read()).status === 'ready') break;
          assert.ok(i < 200, 'queued event is delivered without page-triggered work');
          await delay(50);
        }
        assert.equal(calls, 1);
        assert.ok(blockedStarts > 0, 'one failed member delivery does not starve later members');
        for (let i = 0; i < 10; i++) assert.equal((await read()).items.at(-1).id, 'generated-live');
        assert.equal(calls, 1);
        const handle = client.workflow.getHandle(`recommendations-v1-${workspaceId}-${membershipId}`);
        await handle.result();
        const history = await handle.fetchHistory();
        const encoded = JSON.stringify(history, (_key, value) =>
          value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : value,
        );
        assert.doesNotMatch(encoded, /Private fixture preference|Plan a short checklist|Help me plan/);
        await Worker.runReplayHistory({ workflowsPath }, history);
        await memory.delete(workspaceId, userId, { expectedRevision: 1 });
        assert.equal(
          (await read()).items.some(item => item.id === 'generated-live'),
          false,
        );
        assert.equal(calls, 1);
        await stopSweep();
      });
    } finally {
      if (previousQueue === undefined) delete process.env.TEMPORAL_TASK_QUEUE;
      else process.env.TEMPORAL_TASK_QUEUE = previousQueue;
      await stopSweep?.();
      await connection?.close();
      await native?.close();
      await pool?.end();
      await f.close();
    }
  },
);
