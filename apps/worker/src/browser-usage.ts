import { Runtime } from '@temporalio/worker';
import type { BrowserMeter } from '@tulipfarm/agents/task-runtime';
import type { BrowserSessionState } from '@tulipfarm/browser';
import { creditGate, creditRates, resourceMeter } from '@tulipfarm/extensions';
import { CreditLimit } from '@tulipfarm/workspace-storage/credits';
import { browserPicoUsdPerHour } from './resource-billing.ts';
import { errorAttributes } from '@tulipfarm/observability';
import { knowledgeTaskSpend } from '@tulipfarm/workspace-storage/knowledge-credits';
import {
  browserUsageCompatibility,
  admitTaskBrowser,
  endBrowserUsage,
  recordBrowserUsage,
} from '@tulipfarm/workspace-storage/resource-credits';
import { qualified, type SqlClient } from '@tulipfarm/workspace-storage/runtime';
import { z } from 'zod';

type Transaction = { client: SqlClient; schema: string; commonVersion?: number };
type WorkspaceRuntime = {
  transaction<T>(
    workspaceId: string,
    compatibility: { readonly minimum: number; readonly maximum: number },
    action: (tx: Transaction) => Promise<T>,
  ): Promise<T>;
};

const unitsPerCredit = 1_000_000_000_000n;

function logger() {
  try {
    return Runtime.instance().logger;
  } catch {
    return console;
  }
}

function meterFor(
  runtime: WorkspaceRuntime,
  input: {
    workspaceId: string;
    sessionId: string;
    taskId?: string;
    flow: (tx: Transaction) => Promise<string | undefined>;
    allowanceUsed?: (tx: Transaction) => Promise<boolean>;
  },
): BrowserMeter | undefined {
  const meter = resourceMeter();
  if (!meter) return undefined;
  const transact = <T>(action: (tx: Transaction) => Promise<T>) =>
    runtime.transaction(input.workspaceId, browserUsageCompatibility, action);
  const quietly = async (what: string, action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      logger().error(`Browser time could not be ${what}`, {
        workspaceId: input.workspaceId,
        ...errorAttributes(error),
      });
    }
  };
  return {
    async admit(existing) {
      if (existing && existing.sessionId !== input.sessionId) return 'allowance-used';
      try {
        return await transact(async tx => {
          if (input.taskId) {
            const hold = await admitTaskBrowser(tx, {
              taskId: input.taskId,
              sessionId: input.sessionId,
              existing,
              hourly: browserPicoUsdPerHour(meter.pricing),
              rate: creditRates().compute,
            });
            if (hold) return hold;
          }
          const available = await creditGate().available(tx);
          if (available !== null && available <= 0n) return 'out-of-credits' as const;
          return (await input.allowanceUsed?.(tx)) ? ('allowance-used' as const) : undefined;
        });
      } catch (error) {
        if (error instanceof CreditLimit) return error.scope === 'account' ? 'out-of-credits' : 'allowance-used';
        logger().error('Browser credits could not be checked', {
          workspaceId: input.workspaceId,
          ...errorAttributes(error),
        });
        return 'out-of-credits';
      }
    },
    record: (state: BrowserSessionState) =>
      quietly('recorded', async () => {
        const { openedAt, activeAt, closesAt } = state;
        if (state.sessionId !== input.sessionId || !openedAt || !activeAt || !closesAt) return;
        await transact(async tx => {
          const flowId = await input.flow(tx);
          await recordBrowserUsage(tx, {
            sessionId: input.sessionId,
            taskId: input.taskId,
            hardDeadline: state.hardDeadline,
            openedAt: new Date(openedAt),
            closesAt: new Date(closesAt),
            at: new Date(activeAt),
            flowId,
          });
        });
      }),
    end: () => quietly('ended', () => transact(tx => endBrowserUsage(tx, input.sessionId, new Date(), input.taskId))),
  };
}

export function chatBrowserMeter(runtime: WorkspaceRuntime) {
  return (origin: { workspaceId: string; conversationId: string; sessionId: string }) =>
    meterFor(runtime, {
      workspaceId: origin.workspaceId,
      sessionId: origin.sessionId,
      flow: async () => origin.conversationId,
    });
}

const taskRow = z.object({ flow_id: z.string(), limits: z.object({ credits: z.number().int().nonnegative() }) });

async function task(tx: Transaction, taskId: string) {
  const row = (
    await tx.client.query(`SELECT flow_id,limits FROM ${qualified(tx.schema, 'tf_agent_tasks')} WHERE id=$1`, [taskId])
  ).rows[0];
  return row ? taskRow.parse(row) : undefined;
}

export function taskBrowserMeter(runtime: WorkspaceRuntime) {
  return (run: { workspaceId: string; taskId: string; sessionId: string }) =>
    meterFor(runtime, {
      workspaceId: run.workspaceId,
      sessionId: run.sessionId,
      taskId: run.taskId,
      flow: async tx => (await task(tx, run.taskId))?.flow_id,
      allowanceUsed: async tx => {
        const found = await task(tx, run.taskId);
        if (!found) return true;
        const { spent } = z
          .object({ spent: z.string() })
          .parse(
            (
              await tx.client.query(
                `SELECT COALESCE(sum(COALESCE(charged,reserved)),0)::text AS spent FROM ${qualified(tx.schema, 'tf_credit_usage')} WHERE flow_id=$1`,
                [found.flow_id],
              )
            ).rows[0],
          );
        const used = BigInt(spent) + (await knowledgeTaskSpend(tx, found.flow_id));
        return used >= BigInt(found.limits.credits) * unitsPerCredit;
      },
    });
}
