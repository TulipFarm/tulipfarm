import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createWorkspaceRuntime, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import {
  proposeCodingRun,
  viewCodingRun,
  runApprovedCodingRun,
  resumeCodingRun,
  settleCodingObjective,
  readCodingObjective,
  interruptCodingRun,
} from '../src/coding-run-store.ts';
import { codingRunDigest } from '../src/coding-runs.ts';

test('a shipping objective survives the coding phase and releases the chat only on matching evidence', async t => {
  const db = await fixture();
  t.after(() => db.close());
  await loadPlatformBaseline(db.platform);
  const w = await db.create(await workspaceTableMigrations());
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  t.after(() => runtime.close());
  const actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
  const call = {
    tool: 'coding.run',
    repository: 'octo/app',
    agent: 'claude-code',
    task: 'Ship fix',
    pullRequest: true,
    completion: 'merge',
  };
  const id = randomUUID();
  await proposeCodingRun(
    runtime,
    w.id,
    {
      ...call,
      id,
      actor,
      conversationId: randomUUID(),
      turnId: randomUUID(),
      generation: 0,
      branch: null,
      githubLogin: 'octo',
      planOwnerMembershipId: w.membershipId,
      digest: codingRunDigest(call, w.membershipId),
    },
    true,
  );
  const view = () => runtime.transaction(w.id, commonCompatibility, tx => viewCodingRun(tx, actor, id));
  assert.equal((await view()).completion, 'merge');
  const pullRequest = {
    number: 7,
    url: 'https://github.com/octo/app/pull/7',
    repositoryId: 42,
    pullRequestId: 123,
    headSha: 'a'.repeat(40),
  };
  const phase = await runApprovedCodingRun(runtime, w.id, id, 5000, async run => {
    assert.equal(run.completion, 'merge');
    return { status: 'waiting-for-pull-request', message: 'PR open', pullRequest, branch: 'fix' };
  });
  assert.ok(phase);
  await interruptCodingRun(runtime, w.id, id);
  let recoveries = 0;
  const resume = () =>
    resumeCodingRun(runtime, w.id, id, async () => {
      recoveries++;
      assert.equal(
        await runApprovedCodingRun(runtime, w.id, id, 5000, async () => assert.fail('must not restart sandbox')),
        false,
      );
    });
  assert.deepEqual(await resume(), { state: 'waiting' });
  assert.equal(recoveries, 1);
  assert.deepEqual((await readCodingObjective(runtime, w.id, id)).pullRequest, pullRequest);
  const evidence = { headSha: pullRequest.headSha, mergeSha: 'b'.repeat(40), status: 'merged' };
  assert.equal(await settleCodingObjective(runtime, w.id, id, { ...evidence, headSha: 'c'.repeat(40) }), false);
  assert.equal(
    await settleCodingObjective(runtime, w.id, id, { headSha: pullRequest.headSha, status: 'ready' }),
    false,
  );
  assert.deepEqual(await resume(), { state: 'waiting' });
  assert.equal(await settleCodingObjective(runtime, w.id, id, evidence), true);
  assert.equal(await settleCodingObjective(runtime, w.id, id, evidence), false);
  const done = await resume();
  assert.equal(done.state, 'done');
  assert.equal(done.result.status, 'completed');
  assert.equal(done.result.shipping.mergeSha, evidence.mergeSha);
  assert.equal(await readCodingObjective(runtime, w.id, id), null);
});
