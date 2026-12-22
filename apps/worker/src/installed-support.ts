import { isDeepStrictEqual } from 'node:util';
import { packageIdentity, systemPackageCompatibility } from '@tulipfarm/agents/system-packages';
import { createTableService } from '@tulipfarm/tables/service';
import type { createWorkflows } from '@tulipfarm/workflows';
import { commonCompatibility, qualified, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { fulfillSupport, type SupportPort } from './support-fulfillment.ts';
import { refundSpend } from './shared-spend.ts';
import { beginExecution, type Config } from './runtime-executor.ts';

type Handler = NonNullable<NonNullable<Parameters<typeof createWorkflows>[1]>['installedAgent']>;
export type SupportWorkerBinding = {
  executor?: Config;
  workspaceId: string;
  installationId: string;
  userId: string;
  providers: Omit<SupportPort, 'claim' | 'record'>;
};

function ticketValues(installationId: string, values: Record<string, unknown>) {
  const fields = [
    'event-ref',
    'case-ref',
    'requester',
    'thread-ref',
    'policy-ref',
    'owner',
    'fulfillment-enabled',
    'refund-required',
    'charge-ref',
    'refund-minor-units',
    'refund-currency',
    'source',
    'route',
    'request-kind',
  ];
  return Object.fromEntries(
    fields.map(key => {
      const cell = values[packageIdentity(installationId, `field:tickets:${key}`)];
      if (!cell || typeof cell !== 'object') return [key, undefined];
      if ('optionId' in cell) {
        const option = ['inbound', 'routine', 'approval', 'receipt', 'refund'].find(
          name => packageIdentity(installationId, `option:tickets:${key}:${name}`) === cell.optionId,
        );
        return [key, option];
      }
      return [key, 'value' in cell ? cell.value : undefined];
    }),
  );
}

export function installedSupport(
  runtime: ReturnType<typeof createWorkspaceRuntime>,
  binding?: SupportWorkerBinding,
): Handler {
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  return async ({ workspaceId, userId, workflowId, runId, stepId, request }) => {
    const failed = { status: 'failed' } as const;
    const installation = await runtime.transaction(workspaceId, systemPackageCompatibility, async tx => {
      const result = await tx.client.query(
        `SELECT i.id, i.status, i.identities, r.input, r.revision, r.trigger_id,
          r.sponsorship_id,r.membership_id, m.user_id
         FROM ${qualified(tx.schema, 'tf_system_package_installations')} i
         LEFT JOIN ${qualified(tx.schema, 'tf_workflow_runs')} r ON r.workflow_id=$1 AND r.id=$2 AND r.status='waiting'
         LEFT JOIN ${qualified(tx.schema, 'tf_memberships')} m ON m.id=r.membership_id AND m.removed_at IS NULL
         WHERE i.package->'package'->>'name'='support-desk' AND i.package->'package'->>'version'='1.2.0'
         AND i.identities->>'support-desk-triage'=$1::uuid::text`,
        [workflowId, runId],
      );
      return result.rows[0];
    });
    if (!installation) return undefined;
    if (
      !binding ||
      binding.workspaceId !== workspaceId ||
      binding.userId !== userId ||
      binding.installationId !== installation.id ||
      binding.providers.enabled !== true ||
      installation.status !== 'completed' ||
      installation.user_id !== userId ||
      !installation.sponsorship_id ||
      installation.trigger_id !== 'row' ||
      stepId !== 'triage' ||
      request.agentId !== installation.identities['support-desk-assistant'] ||
      installation.revision !== packageIdentity(installation.id, 'revision:support-desk-triage') ||
      installation.input.event !== 'created' ||
      installation.input.tableId !== installation.identities.tickets ||
      installation.input.recordId !== request.text
    )
      return failed;
    const { installationId, providers } = binding;
    const { tableId, recordId } = installation.input;
    const { revision } = await tables.describe(workspaceId, userId, { tableId });
    const expected = ticketValues(installationId, installation.input.values);
    const current = async () => {
      const row = await tables.read(workspaceId, userId, { tableId, revision, recordId });
      return row && isDeepStrictEqual(expected, ticketValues(installationId, row.values));
    };
    if (!(await current())) return failed;
    const lease = await beginExecution(runtime, { workspaceId, runId, stepId }, binding.executor);
    const compatibility = { minimum: 161, maximum: commonCompatibility.maximum };
    const scope = (operation: string) => ({
      operation,
      campaign: installationId,
      parent: runId,
      child: packageIdentity(runId, stepId),
      sponsor: installation.membership_id,
    });
    const limit = new Error('Refund limit');
    let denied = false;
    const outcome = await fulfillSupport(workspaceId, expected, {
      enabled: providers.enabled,
      investigate: ticket => providers.investigate(ticket),
      read: ticket => providers.read(ticket),
      postRefund: (operation, approval) => lease.dispatch(() => providers.postRefund(operation, approval)),
      resolve: (operation, ticket) => lease.dispatch(() => providers.resolve(operation, ticket)),
      reply: (operation, message) => lease.dispatch(() => providers.reply(operation, message)),
      refundAbsent: async operation => (await providers.refundAbsent?.(operation)) === true,
      async reconcileRefund(operation, receipt, absent) {
        return runtime.transaction(workspaceId, compatibility, async tx => {
          await lease.guard(tx);
          const prior = (
            await tx.client.query(
              `SELECT c.run_id FROM ${qualified(tx.schema, 'tf_support_claims')} c JOIN ${qualified(tx.schema, 'tf_workflow_runs')} r ON r.id=c.run_id WHERE c.operation=$1 AND c.installation_id=$2 AND c.record_id=$3 AND r.membership_id=$4`,
              [operation, installationId, recordId, installation.membership_id],
            )
          ).rows[0];
          if (!prior) return false;
          if (tx.commonVersion < 172) return !!receipt;
          const reserved = await tx.client.query(
            `SELECT 1 FROM ${qualified(tx.schema, 'tf_shared_spend')} WHERE operation=$1`,
            [operation],
          );
          if (!reserved.rowCount) return !!receipt;
          return refundSpend(
            tx,
            { ...scope(operation), parent: prior.run_id, child: packageIdentity(prior.run_id, stepId) },
            receipt
              ? { kind: 'settled', cents: receipt.cents, reference: `payment:${receipt.id}` }
              : absent
                ? { kind: 'absent', reference: 'payment:confirmed-absent' }
                : { kind: 'unknown', reference: 'payment:unconfirmed' },
          );
        });
      },
      async claim(operation, charge) {
        await lease.check('dispatch');
        if (!providers.enabled || !(await current())) return false;
        return runtime
          .transaction(workspaceId, compatibility, async tx => {
            await lease.guard(tx);
            const result = await tx.client.query(
              `INSERT INTO ${qualified(tx.schema, 'tf_support_claims')}(operation,installation_id,run_id,record_id)
             SELECT $1,$2,r.id,$4 FROM ${qualified(tx.schema, 'tf_workflow_runs')} r
             JOIN ${qualified(tx.schema, 'tf_workflows')} w ON w.id=r.workflow_id AND w.enabled
               AND w.sponsorship_id=r.sponsorship_id AND w.sponsor_membership_id=r.membership_id
             WHERE r.id=$3 AND r.status='waiting' ON CONFLICT(operation) DO NOTHING`,
              [operation, installationId, runId, recordId],
            );
            if (result.rowCount !== 1) return false;
            if (
              charge &&
              (tx.commonVersion < 172 ||
                charge.currency !== 'USD' ||
                !(await refundSpend(tx, scope(operation), {
                  kind: 'reserve',
                  cents: charge.cents,
                  onLimit: () => {
                    denied = true;
                  },
                })))
            )
              throw limit;
            return true;
          })
          .catch((error): 'limit' | false => {
            if (error !== limit) throw error;
            return denied ? 'limit' : false;
          });
      },
      async record(ticket, result) {
        await lease.check('report');
        await runtime.transaction(workspaceId, compatibility, async tx => {
          await lease.guard(tx);
          await tx.client.query(
            `INSERT INTO ${qualified(tx.schema, 'tf_support_outcomes')}(installation_id,run_id,record_id,ticket,outcome)
             VALUES($1,$2,$3,$4,$5)`,
            [installationId, runId, recordId, ticket, result],
          );
        });
      },
    });
    if (outcome.status === 'disabled') return failed;
    if (denied)
      return {
        status: 'blocked',
        reason: 'refund-spending-limit',
        text: 'Check available funds and holds, then get new approval before resubmitting the refund.',
      };
    if (outcome.status !== 'verified') return { status: 'blocked', text: JSON.stringify(outcome) };
    return { status: 'completed', text: JSON.stringify(outcome) };
  };
}
