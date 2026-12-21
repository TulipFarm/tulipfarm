import { isDeepStrictEqual } from 'node:util';
import { beginExecution, type Config } from './runtime-executor.ts';
import { packageIdentity, systemPackageCompatibility } from '@tulipfarm/agents/system-packages';
import { createTableService } from '@tulipfarm/tables/service';
import type { createWorkflows } from '@tulipfarm/workflows';
import { commonCompatibility, qualified, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import {
  commandDeadline,
  evaluateSale,
  offerSchema,
  reconcile,
  type SaleEvent,
  type Simulator,
} from './sales-policy.ts';

type Handler = NonNullable<NonNullable<Parameters<typeof createWorkflows>[1]>['installedAgent']>;
export type SalesBinding = {
  executor?: Config;
  workspaceId: string;
  installationId: string;
  userId: string;
  simulator: Simulator;
  now?: () => number;
};

function valuesFor(installation: string, values: Record<string, unknown>) {
  return Object.fromEntries(
    Object.keys(offerSchema.shape).map(key => {
      const cell = values[packageIdentity(installation, `field:opportunities:${key}`)];
      return [
        key,
        cell && typeof cell === 'object' && 'kind' in cell && cell.kind === 'text' && 'value' in cell
          ? cell.value
          : null,
      ];
    }),
  );
}

export function installedSales(runtime: ReturnType<typeof createWorkspaceRuntime>, binding?: SalesBinding): Handler {
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  return async ({ workspaceId, userId, workflowId, runId, stepId, request }) => {
    const failed = { status: 'failed' } as const;
    const lookup = () =>
      runtime.transaction(workspaceId, systemPackageCompatibility, async tx => {
        const result = await tx.client.query(
          `SELECT i.id,i.status,i.identities,i.package->'package'->>'version' AS version,
          r.revision,r.input,r.trigger_id,r.membership_id,m.user_id,w.id AS active
         FROM ${qualified(tx.schema, 'tf_system_package_installations')} i
         LEFT JOIN ${qualified(tx.schema, 'tf_workflow_runs')} r ON r.workflow_id=$1 AND r.id=$2 AND r.status='waiting'
         LEFT JOIN ${qualified(tx.schema, 'tf_memberships')} m ON m.id=r.membership_id AND m.removed_at IS NULL
         LEFT JOIN ${qualified(tx.schema, 'tf_workflows')} w ON w.id=r.workflow_id AND w.enabled
           AND w.active_revision=r.revision AND w.sponsorship_id=r.sponsorship_id AND w.sponsor_membership_id=r.membership_id
         WHERE i.package->'package'->>'name'='sales-execution'
           AND i.identities->>'sales-execution-order'=$1::uuid::text`,
          [workflowId, runId],
        );
        return { rows: result.rows, version: tx.commonVersion };
      });
    const { rows, version } = await lookup();
    const installation = rows[0];
    if (!installation) return undefined;
    if (
      rows.length !== 1 ||
      version < 165 ||
      !binding ||
      binding.workspaceId !== workspaceId ||
      binding.userId !== userId ||
      binding.installationId !== installation.id ||
      !binding.simulator.enabled ||
      installation.version !== '1.0.0' ||
      installation.status !== 'completed' ||
      !installation.active ||
      installation.user_id !== userId ||
      installation.trigger_id !== 'row' ||
      stepId !== 'execute' ||
      request.agentId !== installation.identities['sales-execution-assistant'] ||
      installation.revision !== packageIdentity(installation.id, 'revision:sales-execution-order') ||
      installation.input?.event !== 'created' ||
      installation.input.tableId !== installation.identities.opportunities ||
      installation.input.recordId !== request.text ||
      !installation.input.values
    )
      return failed;
    const { installationId, simulator } = binding;
    const { tableId, recordId, values } = installation.input;
    const parsed = offerSchema.safeParse(valuesFor(installationId, values));
    if (!parsed.success) return { status: 'blocked', text: 'Reconcile invalid opportunity fields with sales-01.' };
    const offer = parsed.data;
    const operation = `sales:${offer['lead-ref']}`;
    const { revision } = await tables.describe(workspaceId, userId, { tableId });
    const compatibility = { minimum: 165, maximum: commonCompatibility.maximum };
    const lease = await beginExecution(runtime, { workspaceId, runId, stepId }, binding.executor);
    let empty = false;
    for (let pass = 0; pass < 32; pass++) {
      const row = await tables.read(workspaceId, userId, { tableId, recordId, revision });
      if (
        !row ||
        !simulator.enabled ||
        !isDeepStrictEqual(offer, valuesFor(installationId, row.values)) ||
        !isDeepStrictEqual((await lookup()).rows, rows)
      )
        return failed;
      const provider = simulator.read(operation);
      const result = await runtime.transaction(workspaceId, compatibility, async tx => {
        await lease.guard(tx);
        const ledger = qualified(tx.schema, 'tf_sales_events');
        const outcomes = qualified(tx.schema, 'tf_sales_outcomes');
        await tx.client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [`${workspaceId}:${operation}`]);
        const records = await tx.client.query(
          `SELECT installation_id,run_id,record_id,event,occurred_at_ms FROM ${ledger}
           WHERE operation=$1 OR (event->'offer'->>'lead-ref'=$2 AND event->>'kind'='order')
           ORDER BY id`,
          [operation, offer['lead-ref']],
        );
        if (
          records.rows.some(
            item => item.installation_id !== installationId || item.run_id !== runId || item.record_id !== recordId,
          )
        )
          return { status: 'blocked', text: 'Reconcile existing lead operation with sales-01.' } as const;
        const events: SaleEvent[] = records.rows.map(item => item.event);
        const times = records.rows.map(item => Number(item.occurred_at_ms));
        const previous = (
          await tx.client.query(
            `SELECT outcome,membership_id FROM ${outcomes} WHERE run_id=$1 ORDER BY id DESC LIMIT 1`,
            [runId],
          )
        ).rows[0];
        if (previous && previous.membership_id !== installation.membership_id) return failed;
        const prior = previous?.outcome;
        const now = binding.now?.() ?? Date.now();
        const checkpoint = async (outcome: object) => {
          if (!isDeepStrictEqual(prior, outcome))
            await tx.client.query(
              `INSERT INTO ${outcomes}(installation_id,run_id,record_id,membership_id,outcome) VALUES($1,$2,$3,$4,$5)`,
              [installationId, runId, recordId, installation.membership_id, outcome],
            );
        };
        const history: SaleEvent[] = prior?.events ?? [];
        const recorded = events.flatMap((event, i) => (event.kind === 'attempt' ? [] : [{ event, at: times[i] }]));
        const changed =
          !isDeepStrictEqual(history, events) || !isDeepStrictEqual(recorded, provider.slice(0, recorded.length));
        const append = async (event: SaleEvent, at: number) => {
          await tx.client.query(
            `INSERT INTO ${ledger}(installation_id,run_id,record_id,operation,event,occurred_at_ms) VALUES($1,$2,$3,$4,$5,$6)`,
            [installationId, runId, recordId, operation, event, at],
          );
          events.push(event);
          times.push(at);
        };
        const additions = provider.slice(recorded.length);
        if (!changed && prior?.command && additions.length) {
          for (const { event, at } of additions) await append(event, at);
          await checkpoint({ status: 'pending', events });
          return 'continue' as const;
        }
        const decision =
          changed || additions.length
            ? ({ kind: 'stop', trigger: 'changed provider records', exhausted: false } as const)
            : evaluateSale(offer, operation, events);
        if (decision.kind === 'verified') {
          const outcome = { ...decision, status: 'verified', input: values, events };
          await checkpoint(outcome);
          return { status: 'completed', text: JSON.stringify(outcome) } as const;
        }
        if (decision.kind === 'request') {
          const { command } = decision;
          const deadline = commandDeadline(command, events, times);
          if (deadline !== undefined && now > deadline) {
            const handoff = reconcile(
              `${command.kind} by ${command.actor}`,
              command.actor,
              now,
              prior?.trigger ? prior : { trigger: `${command.kind} by ${command.actor}`, deadline },
              simulator,
              false,
              command.attempt === 2 && command.kind === 'attempt',
            );
            await checkpoint({ ...handoff, events });
            if (handoff.status === 'blocked') return { status: 'blocked', text: JSON.stringify(handoff) } as const;
            return 'wait' as const;
          }
          if (!empty) {
            if (command.kind === 'attempt') await append({ ...command, source: 'worker', operation, offer }, now);
            await checkpoint({
              ...prior,
              status: 'pending',
              events,
              command,
              dispatchDeadline: deadline ?? now + 300_000,
            });
            return { status: 'dispatch', command, deadline } as const;
          }
        }
        const handoff =
          decision.kind === 'request'
            ? reconcile(
                `${decision.command.kind} by ${decision.command.actor}`,
                decision.command.actor,
                now,
                prior?.trigger
                  ? prior
                  : {
                      trigger: `${decision.command.kind} by ${decision.command.actor}`,
                      deadline: commandDeadline(decision.command, events, times) ?? now + 300_000,
                    },
                simulator,
                false,
                false,
              )
            : reconcile(decision.trigger, 'sales-01', now, prior, simulator, true, decision.exhausted);
        await checkpoint({
          ...handoff,
          command: prior?.command,
          events: decision.kind === 'stop' && decision.trigger === 'changed provider records' ? history : events,
        });
        if (handoff.status === 'blocked') return { status: 'blocked', text: JSON.stringify(handoff) } as const;
        return 'wait' as const;
      });
      if (result === 'continue') continue;
      if (result === 'wait') throw new Error('Sales reconciliation pending');
      if (result.status === 'dispatch') {
        await lease.check('dispatch');
        const response = await lease.dispatch(() => {
          const now = binding.now?.() ?? Date.now();
          if (result.deadline !== undefined && now > result.deadline) return 'expired';
          return simulator.dispatch(result.command, operation, provider, now);
        });
        if (response === 'expired') continue;
        if (response === 'lost') throw new Error('Sales reconciliation pending');
        empty = response === 'empty';
        continue;
      }
      await lease.check('report');
      return result;
    }
    return failed;
  };
}
