import type { Pool } from 'pg';
import { z } from 'zod';
import { lockAndResolveHuman } from '@tulipfarm/access';
import { modelFamilyEnabled } from '@tulipfarm/agents/model-availability';
import { creditUnitsForProviderCost, recordUsage } from '@tulipfarm/extensions';
import { errorAttributes, log } from '@tulipfarm/observability';
import { CreditsExhausted, reserveCredits, settleCredits } from '@tulipfarm/workspace-storage/credits';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import {
  operationDefinitionSchema,
  operationPreviewSchema,
  type OperationSample,
} from '@tulipfarm/workspaces/operation-contracts';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import { freeMemberSample, sampleModel } from './operation-sample-model.ts';

type Model = NonNullable<Awaited<ReturnType<typeof sampleModel>>>;
type Receipt = Awaited<ReturnType<Model['run']>>;
type Job = {
  id: string;
  free: boolean;
  status: 'pricing' | 'quoted' | 'queued' | 'running' | 'settling' | 'failed';
  quote?: Model['terms'] & { expires: number };
  receipt?: Receipt;
  failure?: 'unavailable' | 'expired' | 'credits';
};

type Row = {
  id: string;
  workspace_id: string;
  owner_id: string;
  definition: unknown;
  sample_result: unknown;
  sample_job: Job;
  prior: Job['status'];
};

async function claim(pool: Pool) {
  const result = await pool.query<Row>(
    `WITH next AS (
       SELECT d.id, d.sample_job->>'status' AS prior
       FROM app.operation_drafts d JOIN app.workspace_storage s ON s.workspace_id=d.workspace_id
       WHERE s.stage='ready' AND d.sample_job IS NOT NULL
         AND (d.sample_job->>'status' IN ('pricing','queued')
           OR (d.sample_job->>'status' IN ('running','settling') AND d.updated_at<now()-interval '2 minutes'))
       ORDER BY d.updated_at LIMIT 1 FOR UPDATE OF d SKIP LOCKED
     )
     UPDATE app.operation_drafts d SET updated_at=now(), sample_job=d.sample_job ||
       CASE WHEN next.prior IN ('running','settling') THEN '{"status":"settling"}'::jsonb
            ELSE '{"status":"running"}'::jsonb END
     FROM next WHERE d.id=next.id
     RETURNING d.id, d.workspace_id, d.owner_id, d.definition, d.sample_result, d.sample_job, next.prior`,
  );
  return result.rows[0];
}

function report(error: unknown) {
  log('error', 'activity', 'call_failed', { ...errorAttributes(error), operation: 'operation-samples' });
}

async function processSample(pool: Pool, runtime: WorkspaceRuntime, row: Row) {
  const { workspace_id: workspace, owner_id: owner, sample_job: job } = row;
  const scope = [row.id, workspace, owner, job.id];
  const chargeId = `operation-sample:${job.id}`;
  async function transition(next: Job) {
    const updated = await pool.query(
      `UPDATE app.operation_drafts SET sample_job=$5, updated_at=now()
       WHERE id=$1 AND workspace_id=$2 AND owner_id=$3 AND sample_job->>'id'=$4
         AND sample_job->>'status'='running'`,
      [...scope, next],
    );
    return Boolean(updated.rowCount);
  }
  async function finish(result?: OperationSample) {
    if (result) {
      await pool.query(
        `UPDATE app.operation_drafts SET previous_preview=sample_result, sample_result=$5,
           definition=$6, revision=revision+1, sample_job=NULL, updated_at=now()
         WHERE id=$1 AND workspace_id=$2 AND owner_id=$3 AND sample_job->>'id'=$4
           AND sample_job->>'status'='settling'`,
        [...scope, result, result.definition],
      );
    } else {
      await pool.query(
        `WITH failed AS (
          UPDATE app.operation_drafts SET sample_job=$5, revision=revision+1, updated_at=now()
          WHERE id=$1 AND workspace_id=$2 AND owner_id=$3 AND sample_job->>'id'=$4
            AND sample_job->>'status'='settling' RETURNING owner_id
         )
         UPDATE app.operation_preview_usage SET free_runs=free_runs-1
          WHERE $6 AND user_id IN (SELECT owner_id FROM failed) AND free_runs>0`,
        [...scope, { id: job.id, status: 'failed', failure: job.failure ?? 'unavailable' }, job.free],
      );
    }
  }
  async function settle() {
    const { receipt, quote } = job;
    if (job.free || !quote) return finish(receipt?.result);
    const { charged, usage } = await runtime.transaction(workspace, commonCompatibility, async tx => {
      const actual = receipt?.actual ?? '0';
      const cost = creditUnitsForProviderCost(BigInt(actual)) <= BigInt(quote.maximum) ? actual : '0';
      const usage = await settleCredits(tx, chargeId, cost);
      const ledger = await tx.client.query(
        `SELECT charged FROM ${qualified(tx.schema, 'tf_credit_usage')} WHERE id=$1`,
        [chargeId],
      );
      return { charged: z.string().optional().parse(ledger.rows[0]?.charged), usage };
    });
    if (usage && receipt) void recordUsage({ ...usage, workspaceId: workspace, ...receipt.tokens, at: new Date() });
    if (!receipt || !charged) return finish();
    return finish(
      receipt.usageUnavailable ? { ...receipt.result, usageUnavailable: true } : { ...receipt.result, charged },
    );
  }
  if (job.status === 'settling') return settle();
  try {
    const definition = operationDefinitionSchema.parse(row.definition);
    const previous = operationPreviewSchema.nullable().parse(row.sample_result);
    const model = await sampleModel(workspace, definition, previous);
    if (!model && job.free && row.prior === 'queued' && definition.kind === 'custom' && !previous) {
      const result = await freeMemberSample(runtime, workspace, owner, definition);
      job.receipt = { result, actual: '0', usageUnavailable: false, tokens: undefined };
      if (await transition({ ...job, status: 'settling' })) await settle();
      return;
    }
    if (!model) throw new Error('sample-model-unavailable');
    const { terms } = model;
    const pricing = row.prior === 'pricing';
    const quote = job.quote;
    if (
      !job.free &&
      !pricing &&
      (!quote ||
        quote.expires <= Date.now() ||
        quote.modelFamilyId !== terms.modelFamilyId ||
        quote.modelId !== terms.modelId ||
        quote.pricingRevision !== terms.pricingRevision ||
        quote.maximumCost !== terms.maximumCost ||
        quote.maximum !== terms.maximum ||
        quote.estimate !== terms.estimate)
    ) {
      job.failure = 'expired';
      throw new Error('sample-quote-expired');
    }
    await runtime.transaction(workspace, commonCompatibility, async tx => {
      await lockAndResolveHuman(tx, owner);
      if (!(await modelFamilyEnabled(tx, terms.modelFamilyId))) throw new Error('sample-model-disabled');
      if (pricing || job.free) return;
      const reserved = await reserveCredits(tx, {
        id: chargeId,
        flowId: chargeId,
        modelId: terms.modelId,
        agentId: null,
        activity: 'other',
        providerPicoUsd: terms.maximumCost,
        pricingRevision: terms.pricingRevision,
      });
      if (!reserved) throw new Error('sample-already-reserved');
    });
    if (pricing) {
      await transition({ ...job, status: 'quoted', quote: { ...terms, expires: Date.now() + 600_000 } });
      return;
    }
    if (!(await transition(job))) {
      if (!job.free) await runtime.transaction(workspace, commonCompatibility, tx => settleCredits(tx, chargeId, '0'));
      return;
    }
    job.receipt = await model.run();
  } catch (error) {
    if (error instanceof CreditsExhausted) job.failure = 'credits';
    else if (!job.failure) report(error);
  }
  if (await transition({ ...job, status: 'settling' })) await settle();
}

export function createOperationSamples(pool: Pool, runtime: WorkspaceRuntime) {
  let pending: Promise<void> | undefined;
  async function sweep() {
    const row = await claim(pool);
    if (row) await processSample(pool, runtime, row);
  }
  const timer = setInterval(() => {
    pending ??= sweep()
      .catch(report)
      .finally(() => {
        pending = undefined;
      });
  }, 1000);
  timer.unref();
  return {
    async close() {
      clearInterval(timer);
      await pending;
    },
  };
}
