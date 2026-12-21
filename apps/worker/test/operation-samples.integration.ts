import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { creditUnitsForProviderCost, registerExtension, resetExtensions } from '@tulipfarm/extensions';
import { creditAccountExtension } from '@tulipfarm/workspace-storage/credit-account';
import { reserveCredits, settleCredits } from '@tulipfarm/workspace-storage/credits';
import { commonCompatibility, createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import {
  evaluateOperationSample,
  operationExamples,
  operationPreviewSchema,
} from '@tulipfarm/workspaces/operation-contracts';
import {
  fixture,
  loadPlatformBaseline,
  markWorkspaceReady,
} from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { createOperationSamples } from '../src/operation-sample-composition.ts';
import { sampleReceipt } from '../src/operation-sample-model.ts';

test(
  'recovery settles a paid sample once and distinguishes a waiver from measured zero',
  { timeout: 45000 },
  async t => {
    await registerExtension(creditAccountExtension, { app: 'worker', env: {} });
    const db = await fixture();
    const pool = db.platform;
    let runtime, worker;
    t.after(async () => {
      await worker?.close();
      await runtime?.close();
      await db.close();
      resetExtensions();
    });
    await loadPlatformBaseline(pool);
    await pool.query(
      await readFile(new URL('../../database/migrations/0027_operation_drafts.sql', import.meta.url), 'utf8'),
    );
    const w = await db.create();
    await markWorkspaceReady(pool, w.id);
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 20,
      resolveCredential: async () => ({ workspaceId: w.id, generation: 1, connectionString: db.login(w) }),
    });
    const account = `"${w.names.schema}".tf_credit_account`;
    const initial = 100000000000000n;
    await pool.query(`UPDATE ${account} SET available=$1,granted=$1`, [initial]);
    const definition = { kind: 'leads', ...operationExamples.leads };
    const result = evaluateOperationSample(definition, null);
    const maximum = creditUnitsForProviderCost(25n).toString();
    const ids = [];
    let expected = initial;
    for (const reported of [null, '0', '11', '300']) {
      const id = randomUUID();
      const charge = `operation-sample:${id}`;
      const receipt = { result, ...sampleReceipt(reported, '25') };
      const job = { id, status: 'settling', free: false, quote: { maximum }, receipt };
      const charged = creditUnitsForProviderCost(reported === null ? 0n : reported === '300' ? 25n : BigInt(reported));
      expected -= charged;
      ids.push({ id, reported, charged });
      await runtime.transaction(w.id, commonCompatibility, async tx => {
        assert.equal(
          await reserveCredits(tx, {
            id: charge,
            flowId: charge,
            modelId: 'sample',
            agentId: null,
            activity: 'other',
            providerPicoUsd: '25',
            pricingRevision: 'test',
          }),
          true,
        );
        if (reported === '11') await settleCredits(tx, charge, reported);
      });
      await pool.query(
        `INSERT INTO app.operation_drafts(id,workspace_id,owner_id,definition,sample_job,updated_at)
      VALUES($1,$2,$3,$4,$5,now()-interval '3 minutes')`,
        [id, w.id, w.userId, definition, job],
      );
    }
    worker = createOperationSamples(pool, runtime);
    const deadline = Date.now() + 15000;
    while ((await pool.query('SELECT 1 FROM app.operation_drafts WHERE sample_job IS NOT NULL')).rowCount) {
      assert.ok(Date.now() < deadline, 'worker did not recover all settling samples');
      await delay(100);
    }
    for (const { id, reported, charged } of ids) {
      const {
        rows: [draft],
      } = await pool.query('SELECT sample_result,revision FROM app.operation_drafts WHERE id=$1', [id]);
      assert.equal(draft.revision, 2);
      assert.deepEqual(
        operationPreviewSchema.parse(draft.sample_result),
        reported === null ? { ...result, usageUnavailable: true } : { ...result, charged: charged.toString() },
      );
    }
    assert.equal(BigInt((await pool.query(`SELECT available FROM ${account}`)).rows[0].available), expected);
  },
);
