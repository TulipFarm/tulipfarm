import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { workspaceTableMigrations } from '../../workspaces/src/table-migrations.ts';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { createWorkflows } from '../src/service.ts';
import { activate } from './commands.fixture.ts';

const baseDefinition = {
  version: 1,
  name: 'Multi-step coding workflow',
  triggers: [],
  steps: [
    { id: 'prep', kind: 'transform', fields: { repo: { kind: 'input', path: ['repository'] } } },
    {
      id: 'fix',
      kind: 'coding',
      agent: 'claude-code',
      repository: { kind: 'step', step: 'prep', path: ['repo'] },
      prompt: { kind: 'input', path: ['task'] },
    },
  ],
};

test(
  'retry resumes from the failed step without re-running completed steps and revision updates clear stale inbox failures',
  { timeout: 60000 },
  async () => {
    const db = await fixture();
    let runtime;
    try {
      await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
      const w = await db.create(await workspaceTableMigrations());
      runtime = createWorkspaceRuntime({
        replicaCount: 1,
        reservedConnections: 2,
        databaseConnectionBudget: 20,
        resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
      });

      const startedJobs: Array<{ runId: string; stepId: string; jobId: string }> = [];
      const service = createWorkflows(runtime, {
        codingRuns: {
          start: async (_workspaceId, runId, stepId, jobId) => {
            startedJobs.push({ runId, stepId, jobId });
          },
        },
      });

      const workflowId = randomUUID();
      const rev1 = randomUUID();
      await service.save(w.id, w.userId, workflowId, {
        revision: rev1,
        expectedRevision: null,
        definition: baseDefinition,
      });
      await activate(service, w.id, w.userId, workflowId, rev1, true);

      const { runId } = await service.start(w.id, w.userId, workflowId, {
        requestId: randomUUID(),
        input: { repository: 'octo/app', task: 'Fix bug' },
      });

      assert.deepEqual(await service.advance({ workspaceId: w.id, runId }), { kind: 'continue' });
      const waitProgress = await service.advance({ workspaceId: w.id, runId });
      assert.equal(waitProgress.kind, 'wait');
      assert.equal(startedJobs.length, 1);

      await service.recordCodingResult(w.id, runId, 'fix', startedJobs[0]!.jobId, {
        kind: 'failed',
        error: 'push-failed',
        message: 'GitHub App token cannot fork third-party repo.',
      });
      assert.deepEqual(await service.advance({ workspaceId: w.id, runId }), { kind: 'done' });

      const failedDetail = await service.runDetail(w.id, w.userId, workflowId, runId);
      assert.equal(failedDetail.run.status, 'failed');
      assert.equal(failedDetail.run.error, 'coding-push-failed');
      assert.equal(failedDetail.run.steps.find(s => s.stepId === 'prep')?.status, 'completed');

      const inboxBefore = await service.inboxItems(w.id, w.userId);
      assert.equal(inboxBefore.length, 1);
      assert.equal(inboxBefore[0]?.runId, runId);

      const rev2 = randomUUID();
      await service.save(w.id, w.userId, workflowId, {
        revision: rev2,
        expectedRevision: rev1,
        definition: { ...baseDefinition, name: 'Multi-step coding workflow (fixed)' },
      });
      const activated = await activate(service, w.id, w.userId, workflowId, rev2, true);
      const recoveredRunId = activated.recoveredRunId;
      assert.ok(recoveredRunId && recoveredRunId !== runId);

      const inboxAfterFix = await service.inboxItems(w.id, w.userId);
      assert.equal(inboxAfterFix.length, 0);

      const queuedDetail = await service.runDetail(w.id, w.userId, workflowId, recoveredRunId);
      assert.equal(queuedDetail.run.status, 'queued');
      assert.equal(queuedDetail.run.revision, rev2);
      assert.equal(queuedDetail.run.steps.length, 1);
      assert.equal(queuedDetail.run.steps[0]?.stepId, 'prep');
      assert.equal(queuedDetail.run.steps[0]?.status, 'completed');

      const retryWait = await service.advance({ workspaceId: w.id, runId: recoveredRunId });
      assert.equal(retryWait.kind, 'wait');
      assert.equal(startedJobs.length, 2);

      await service.recordCodingResult(w.id, recoveredRunId, 'fix', startedJobs[1]!.jobId, {
        kind: 'failed',
        error: 'push-failed',
        message: 'Transient failure before manual retry.',
      });
      assert.deepEqual(await service.advance({ workspaceId: w.id, runId: recoveredRunId }), { kind: 'done' });

      const retried = await service.retry(w.id, w.userId, workflowId, recoveredRunId);
      assert.equal(retried.saved, true);
      assert.ok(retried.runId && retried.runId !== recoveredRunId);

      const manualRetryWait = await service.advance({ workspaceId: w.id, runId: retried.runId });
      assert.equal(manualRetryWait.kind, 'wait');
      assert.equal(startedJobs.length, 3);

      await service.recordCodingResult(w.id, retried.runId, 'fix', startedJobs[2]!.jobId, {
        kind: 'completed',
        output: {
          status: 'unchanged',
          agent: 'claude-code',
          repository: 'octo/app',
          base: 'main',
          message: 'Fixed on retry.',
          files: [],
          diffTruncated: false,
          branch: null,
          pullRequest: null,
        },
      });
      assert.deepEqual(await service.advance({ workspaceId: w.id, runId: retried.runId }), { kind: 'continue' });
      assert.deepEqual(await service.advance({ workspaceId: w.id, runId: retried.runId }), { kind: 'done' });

      const completedDetail = await service.runDetail(w.id, w.userId, workflowId, retried.runId);
      assert.equal(completedDetail.run.status, 'completed');
      assert.equal(completedDetail.run.steps.filter(s => s.status === 'completed').length, 2);
    } finally {
      await runtime?.close();
      await db.close();
    }
  },
);
