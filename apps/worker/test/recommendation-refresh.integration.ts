import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { recordRecommendationChange, recommendationCompatibility } from '@tulipfarm/workspace-storage/recommendations';
import { createRecommendationBudget } from '@tulipfarm/recommendations/budget';
import { coachRefreshSourcePrefix, createRecommendationWork } from '@tulipfarm/recommendations/work';
import { readSavedRecommendations } from '@tulipfarm/recommendations';
import { createPersonalMemoryService } from '@tulipfarm/conversations/personal-memory';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import {
  createRecommendationActivities,
  type RecommendationGenerateOptions,
} from '../src/recommendation-activities.ts';

test(
  'manual coach refresh and scheduled hourly refresh generate fresh recommendations',
  { timeout: 60000 },
  async () => {
    const f = await conversationFixture();
    let pool: Pool | undefined;
    try {
      pool = new Pool({ connectionString: f.db.connectionString, max: 3 });
      const { id: workspaceId, membershipId, userId } = f.workspace;
      const budget = createRecommendationBudget(pool, {
        workspacePicoUsd: '1000',
        platformPicoUsd: '1000',
        periodSeconds: 3600,
      });
      const work = createRecommendationWork(f.runtime);
      const memory = createPersonalMemoryService(f.runtime);
      const tx = <T>(operation: Parameters<typeof f.runtime.transaction<T>>[2]) =>
        f.runtime.transaction(workspaceId, recommendationCompatibility, operation);
      const due = () =>
        f.db.platform.query(
          `UPDATE ${f.table('tf_recommendation_refresh')} SET due_at=clock_timestamp()-interval '1 second'`,
        );
      const saved = () => tx(transaction => readSavedRecommendations(transaction, membershipId));
      let calls = 0;
      let generatedId = 'generated-initial';
      let generatedLabel = 'Plan a short checklist';
      let customResponse:
        | ((
            context: Parameters<
              NonNullable<Parameters<typeof createRecommendationActivities>[0]['model']>['generate']
            >[0],
          ) => string)
        | null = null;
      const logs: Array<{ event: string; detail?: string }> = [];
      const seenOptions: (RecommendationGenerateOptions | undefined)[] = [];
      const activities = createRecommendationActivities({
        runtime: f.runtime,
        eligible: async () => true,
        budget,
        log: (event, _workspaceId, _membershipId, detail) => {
          logs.push({ event, detail });
        },
        model: {
          modelId: 'fixture/model',
          generate: async (context, slots, meter, generateOptions) => {
            seenOptions.push(generateOptions);
            const settle = await meter('10');
            calls++;
            assert.ok(slots > 0 && slots <= 5);
            await settle('3');
            if (customResponse) return customResponse(context);
            return JSON.stringify([
              {
                id: generatedId,
                kind: 'prompt',
                label: generatedLabel,
                brands: [],
                action: { kind: 'prompt', prompt: `Help me ${generatedLabel.toLowerCase()}. Ask which process first.` },
                sources: context.entries.filter(entry => entry.kind === 'memory').map(entry => entry.key),
              },
            ]);
          },
        },
      });
      const run = () => activities.generateRecommendations(workspaceId, membershipId);

      await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
        randomUUID(),
        randomUUID(),
      ]);
      await memory.save(workspaceId, userId, { content: 'Prefer short checklists.', expectedRevision: 0 });
      await due();
      assert.equal(await run(), 'published');
      assert.equal(calls, 1);
      assert.ok((await saved()).items.some(item => item.id === 'generated-initial'));

      await tx(transaction =>
        recordRecommendationChange(transaction, {
          id: randomUUID(),
          kind: 'repair',
          sourceId: 'generic-repair',
          membershipIds: [membershipId],
        }),
      );
      await due();
      assert.equal(await run(), 'published');
      assert.equal(calls, 1);

      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_bud_nudges')}(membership_id,fingerprint,suggestion_id,status)
      VALUES($1,$2,'rec-dismissed-idea','dismissed')`,
        [membershipId, 'a'.repeat(64)],
      );
      await tx(transaction =>
        recordRecommendationChange(transaction, {
          id: randomUUID(),
          kind: 'repair',
          sourceId: `${coachRefreshSourcePrefix}${membershipId}`,
          membershipIds: [membershipId],
        }),
      );
      await due();
      generatedId = 'generated-manual-refresh';
      generatedLabel = 'Draft weekly handoff notes';
      assert.equal(await run(), 'published');
      assert.equal(calls, 2);
      assert.ok((await saved()).items.some(item => item.id === 'generated-manual-refresh'));
      assert.equal(
        (await saved()).items.some(item => item.id === 'generated-initial'),
        false,
      );
      assert.ok(seenOptions.at(-1)?.previousLabels?.includes('Plan a short checklist'));
      assert.ok(seenOptions.at(-1)?.previousIds?.includes('generated-initial'));
      assert.ok(seenOptions.at(-1)?.previousIds?.includes('dismissed-idea'));

      await tx(transaction =>
        recordRecommendationChange(transaction, {
          id: randomUUID(),
          kind: 'repair',
          sourceId: 'generic-repair-after-manual',
          membershipIds: [membershipId],
        }),
      );
      await due();
      assert.equal(await run(), 'published');
      assert.equal(calls, 2);

      assert.equal(await work.enqueueScheduledRefreshes(workspaceId, { activeUserIds: [userId] }), 0);
      await f.db.platform.query(
        `UPDATE ${f.table('tf_recommendation_snapshots')} SET generated_at=clock_timestamp()-interval '61 minutes' WHERE membership_id=$1`,
        [membershipId],
      );
      assert.equal(await work.enqueueScheduledRefreshes(workspaceId, { activeUserIds: [randomUUID()] }), 0);
      assert.equal(await work.enqueueScheduledRefreshes(workspaceId, { activeUserIds: [userId] }), 1);
      assert.equal(await work.enqueueScheduledRefreshes(workspaceId, { activeUserIds: [userId] }), 0);
      generatedId = 'generated-hourly-refresh';
      generatedLabel = 'Review open ops blockers';
      assert.equal(await run(), 'published');
      assert.equal(calls, 3);
      assert.ok((await saved()).items.some(item => item.id === 'generated-hourly-refresh'));
      assert.equal(
        (await saved()).items.some(item => item.id === 'generated-manual-refresh'),
        false,
      );
      assert.ok(seenOptions.at(-1)?.previousLabels?.includes('Draft weekly handoff notes'));

      const snapshot = (
        await f.db.platform.query(
          `SELECT (refresh_after - generated_at) AS cadence FROM ${f.table('tf_recommendation_snapshots')} WHERE membership_id=$1`,
          [membershipId],
        )
      ).rows[0];
      assert.equal(snapshot.cadence.hours, 1);

      await tx(transaction =>
        recordRecommendationChange(transaction, {
          id: randomUUID(),
          kind: 'repair',
          sourceId: `${coachRefreshSourcePrefix}${membershipId}`,
          membershipIds: [membershipId],
        }),
      );
      await due();
      customResponse = context => {
        const memorySources = context.entries.filter(entry => entry.kind === 'memory').map(entry => entry.key);
        return `\`\`\`json\n${JSON.stringify([
          {
            id: 'generated-invalid-slack',
            kind: 'prompt',
            label: 'Read Slack threads',
            brands: [],
            action: { kind: 'prompt', prompt: 'Check Slack updates.' },
            sources: memorySources,
          },
          {
            id: 'generated-fenced-valid',
            kind: 'prompt',
            label: 'Summarize weekly priorities',
            brands: [],
            action: { kind: 'prompt', prompt: 'Help me summarize weekly priorities.' },
            sources: memorySources,
          },
        ])}\n\`\`\``;
      };
      assert.equal(await run(), 'published');
      assert.ok((await saved()).items.some(item => item.id === 'generated-fenced-valid'));
      assert.equal(
        (await saved()).items.some(item => item.id === 'generated-invalid-slack'),
        false,
      );

      await tx(transaction =>
        recordRecommendationChange(transaction, {
          id: randomUUID(),
          kind: 'repair',
          sourceId: `${coachRefreshSourcePrefix}${membershipId}`,
          membershipIds: [membershipId],
        }),
      );
      await due();
      customResponse = () => 'private-secret-sentinel-not-json';
      assert.equal(await run(), 'failed');
      const failureLog = logs.findLast(entry => entry.event === 'generation-failed');
      assert.equal(failureLog?.detail, 'invalid-json');
      assert.equal(JSON.stringify(logs).includes('private-secret-sentinel'), false);
    } finally {
      await pool?.end();
      await f.close();
    }
  },
);
