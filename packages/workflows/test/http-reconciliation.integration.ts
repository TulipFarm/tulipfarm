import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { workspaceTableMigrations } from '../../workspaces/src/table-migrations.ts';
import { createWorkflows } from '../src/service.ts';
import { activate } from './commands.fixture.ts';

type Behavior = 'commit' | 'commit-then-timeout' | 'commit-then-reset' | 'refuse';
type Effect = { method: string; operationId: string };

test('uncertain HTTP writes never repeat after a lost acknowledgment', { timeout: 180000 }, async t => {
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
    let lostCompletions = 0;
    const lossy = {
      ...runtime,
      transaction: (workspaceId, compatibility, operation) =>
        runtime.transaction(workspaceId, compatibility, tx =>
          operation({
            ...tx,
            client: new Proxy(tx.client, {
              get(client, key) {
                if (key !== 'query') {
                  const value = client[key];
                  return typeof value === 'function' ? value.bind(client) : value;
                }
                return async (sql, params) => {
                  if (lostCompletions > 0 && sql.includes("SET status='completed',output=$3")) {
                    lostCompletions--;
                    throw new Error('storage unavailable');
                  }
                  return client.query(sql, params);
                };
              },
            }),
          }),
        ),
    };
    const service = createWorkflows(lossy);
    const effects: Effect[] = [];
    let behavior: Behavior = 'commit';
    const lookup = 'https://payments.example.test/operations';
    let evidence: unknown;
    const create = async (method: 'GET' | 'POST', readbackUrl?: string) => {
      const workflowId = randomUUID(),
        revision = randomUUID();
      await service.save(w.id, w.userId, workflowId, {
        revision,
        expectedRevision: null,
        definition: {
          version: 1,
          name: `Refund ${workflowId.slice(0, 8)}`,
          triggers: [],
          steps: [
            {
              id: 'refund',
              kind: 'http',
              method,
              url: 'https://payments.example.test/refunds',
              headers: {},
              ...(readbackUrl
                ? { readback: { protocol: 'operation-result-v1', url: readbackUrl, targetField: 'charge' } }
                : {}),
              ...(method === 'POST' ? { body: { kind: 'input', path: [] } } : {}),
            },
          ],
        },
      });
      await activate(service, w.id, w.userId, workflowId, revision, true);
      return workflowId;
    };
    const start = async (workflowId: string) =>
      (
        await service.start(w.id, w.userId, workflowId, {
          requestId: randomUUID(),
          input: { charge: 'ch_25', amount: 2500, currency: 'usd' },
        })
      ).runId;
    const detail = (workflowId: string, runId: string) => service.runDetail(w.id, w.userId, workflowId, runId);
    const drain = async (runId: string, worker = service) => {
      for (let step = 0; step < 6; step++) {
        const progress = await worker.activity({ workspaceId: w.id, runId }).catch(() => ({ kind: 'retry' }));
        if (progress.kind === 'done') return;
      }
    };
    const install = (t: { mock: typeof test.mock }) => {
      t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
      t.mock.method(https, 'request', (_url, options, callback) => {
        if (_url.pathname === '/operations') {
          effects.push({ method: options.method, operationId: _url.searchParams.get('operationId') });
          assert.equal(options.headers['idempotency-key'], undefined);
          assert.equal(options.headers['content-type'], undefined);
          return new Writable({
            final(done) {
              callback(
                Object.assign(Readable.from([Buffer.from(JSON.stringify(evidence))]), {
                  statusCode: 200,
                  headers: { 'content-type': 'application/json' },
                }),
              );
              done();
            },
          });
        }
        const operationId = String(options.headers['idempotency-key']);
        return new Writable({
          write(_chunk, _encoding, done) {
            done();
          },
          final(done) {
            if (behavior === 'refuse')
              return done(Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }));
            effects.push({ method: options.method, operationId });
            if (behavior === 'commit-then-timeout') return done();
            if (behavior === 'commit-then-reset')
              return done(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
            const response = Object.assign(
              Readable.from([Buffer.from(JSON.stringify({ id: `re_${effects.length}` }))]),
              {
                statusCode: 201,
                headers: { 'content-type': 'application/json' },
              },
            );
            callback(response);
            done();
          },
        });
      });
      const timeout = globalThis.setTimeout;
      t.mock.method(globalThis, 'setTimeout', (callback, milliseconds, ...args) =>
        timeout(callback, milliseconds === 10_000 ? 0 : milliseconds, ...args),
      );
      syncBuiltinESMExports();
    };
    const restore = (t: { mock: typeof test.mock }) => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      behavior = 'commit';
      lostCompletions = 0;
      effects.length = 0;
    };

    await t.test('readback cannot cross origins or attach to a read', async () => {
      await assert.rejects(create('POST', 'https://other.example.test/operations'));
      await assert.rejects(create('GET', lookup));
    });

    for (const scenario of [
      'restart',
      'reset',
      'wrong operation',
      'wrong target',
      'pending',
      'missing result',
      'expired',
    ]) {
      await t.test(`operation readback: ${scenario}`, async t => {
        install(t);
        try {
          const workflowId = await create('POST', lookup);
          const runId = await start(workflowId);
          const operationId = `${runId}:refund`;
          const result = { status: 201, headers: {}, body: '{"id":"re_1"}' };
          evidence = {
            operationId: scenario === 'wrong operation' ? 'other' : operationId,
            target: scenario === 'wrong target' ? 'ch_26' : 'ch_25',
            state: scenario === 'pending' ? 'pending' : 'completed',
            result: scenario === 'missing result' ? undefined : result,
          };
          if (scenario === 'restart' || scenario === 'expired') {
            lostCompletions = 3;
            await assert.rejects(service.activity({ workspaceId: w.id, runId }));
            if (scenario === 'expired')
              await db.platform.query(
                `UPDATE "${w.names.schema}".tf_workflow_steps SET output=jsonb_set(output,'{deadline}','1') WHERE run_id=$1`,
                [runId],
              );
          } else behavior = 'commit-then-reset';
          await drain(runId, createWorkflows(runtime));
          await drain(runId);
          const { run } = await detail(workflowId, runId);
          if (scenario === 'restart' || scenario === 'reset') {
            assert.equal(run.status, 'completed');
            assert.deepEqual(run.steps[0]?.output, result);
          } else {
            assert.equal(run.status, 'blocked');
            assert.equal(run.error, 'http-outcome-unresolved');
            assert.equal(run.steps[0]?.output?.state, 'unresolved');
            await assert.rejects(service.retry(w.id, w.userId, workflowId, runId), {
              message: 'run-outcome-unresolved',
            });
          }
          assert.deepEqual(effects, [
            { method: 'POST', operationId },
            ...(scenario === 'expired' ? [] : [{ method: 'GET', operationId }]),
          ]);
        } finally {
          restore(t);
        }
      });
    }

    for (const lost of ['acknowledgment', 'timeout', 'reset'] as const)
      await t.test(
        `a committed write whose ${lost} is lost stays unresolved and is never dispatched again`,
        async t => {
          install(t);
          try {
            const workflowId = await create('POST');
            const runId = await start(workflowId);
            if (lost === 'acknowledgment') lostCompletions = 10;
            behavior = lost === 'timeout' ? 'commit-then-timeout' : lost === 'reset' ? 'commit-then-reset' : 'commit';
            await drain(runId);
            lostCompletions = 0;
            behavior = 'commit';
            await drain(runId);
            assert.deepEqual(effects, [{ method: 'POST', operationId: `${runId}:refund` }]);
            const { run } = await detail(workflowId, runId);
            assert.equal(run.status, 'blocked');
            assert.equal(run.error, 'http-outcome-unresolved');
            const receipt = run.steps.find(step => step.stepId === 'refund');
            assert.equal(receipt?.status, 'waiting');
            assert.equal(receipt?.output?.operationId, `${runId}:refund`);
            assert.equal(receipt?.output?.state, 'unresolved');
            await assert.rejects(service.retry(w.id, w.userId, workflowId, runId), {
              message: 'run-outcome-unresolved',
            });
            assert.equal(effects.length, 1, 'no retry may repeat the uncertain write');
          } finally {
            restore(t);
          }
        },
      );

    await t.test('a confirmed response survives a transient storage loss without a second write', async t => {
      install(t);
      try {
        const workflowId = await create('POST');
        const runId = await start(workflowId);
        lostCompletions = 1;
        await drain(runId);
        assert.equal(effects.length, 1);
        const { run } = await detail(workflowId, runId);
        assert.equal(run.status, 'completed');
        const receipt = run.steps.find(step => step.stepId === 'refund');
        assert.equal(receipt?.status, 'completed');
        assert.equal(receipt?.output?.status, 201);
      } finally {
        restore(t);
      }
    });

    await t.test('a write refused before sending fails and a retry reuses the same operation identity', async t => {
      install(t);
      try {
        const workflowId = await create('POST');
        const runId = await start(workflowId);
        behavior = 'refuse';
        await drain(runId);
        assert.equal(effects.length, 0);
        const failed = (await detail(workflowId, runId)).run;
        assert.equal(failed.status, 'failed');
        assert.equal(failed.error, 'http-request-failed');
        const receipt = failed.steps.find(step => step.stepId === 'refund')?.output;
        assert.equal(receipt.attempts, 1);
        assert.ok(receipt.deadline > Date.now());
        behavior = 'commit';
        const { runId: retried } = await service.retry(w.id, w.userId, workflowId, runId);
        await assert.rejects(service.retry(w.id, w.userId, workflowId, runId), { message: 'run-not-retryable' });
        await drain(retried);
        assert.deepEqual(effects, [{ method: 'POST', operationId: `${runId}:refund` }]);
        assert.equal((await detail(workflowId, retried)).run.status, 'completed');
      } finally {
        restore(t);
      }
    });

    for (const boundary of ['expired', 'legacy', 'exhausted']) {
      await t.test(`refused writes cannot replay with ${boundary} bounds`, async t => {
        install(t);
        try {
          const workflowId = await create('POST');
          const runId = await start(workflowId);
          behavior = 'refuse';
          await drain(runId);
          const receipt = (await detail(workflowId, runId)).run.steps.find(step => step.stepId === 'refund')?.output;
          const changed =
            boundary === 'expired'
              ? { ...receipt, deadline: Date.now() - 1 }
              : boundary === 'legacy'
                ? { state: 'unsent', operationId: receipt.operationId, fingerprint: receipt.fingerprint }
                : { ...receipt, attempts: receipt.limit };
          await db.platform.query(
            `UPDATE "${w.names.schema}".tf_workflow_steps SET output=$2 WHERE run_id=$1 AND step_id='refund'`,
            [runId, JSON.stringify(changed)],
          );
          behavior = 'commit';
          await assert.rejects(service.retry(w.id, w.userId, workflowId, runId), { message: 'run-not-retryable' });
          assert.equal(effects.length, 0);
        } finally {
          restore(t);
        }
      });
    }
    await t.test('a timed-out read stays a plain failure and retries normally', async t => {
      install(t);
      try {
        const workflowId = await create('GET');
        const runId = await start(workflowId);
        behavior = 'commit-then-timeout';
        await drain(runId);
        const failed = (await detail(workflowId, runId)).run;
        assert.equal(failed.status, 'failed');
        assert.equal(failed.error, 'http-request-timeout');
        behavior = 'commit';
        const { runId: retried } = await service.retry(w.id, w.userId, workflowId, runId);
        await drain(retried);
        assert.equal((await detail(workflowId, retried)).run.status, 'completed');
        assert.deepEqual(
          effects.map(effect => effect.method),
          ['GET', 'GET'],
        );
      } finally {
        restore(t);
      }
    });
  } finally {
    await runtime?.close();
    await db.close();
  }
});
