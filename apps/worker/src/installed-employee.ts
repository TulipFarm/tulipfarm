import { isDeepStrictEqual } from 'node:util';
import { packageIdentity, systemPackageCompatibility } from '@tulipfarm/agents/system-packages';
import { createTableService } from '@tulipfarm/tables/service';
import type { createWorkflows } from '@tulipfarm/workflows';
import { commonCompatibility, qualified, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { employeeReadiness, hireSchema, type EmployeeProviders } from './employee-readiness.ts';
import { beginExecution, type Config } from './runtime-executor.ts';

type Handler = NonNullable<NonNullable<Parameters<typeof createWorkflows>[1]>['installedAgent']>;
export type EmployeeBinding = {
  executor?: Config;
  workspaceId: string;
  installationId: string;
  userId: string;
  providers: EmployeeProviders;
};

function hireValues(installationId: string, values: Record<string, unknown>) {
  return Object.fromEntries(
    Object.keys(hireSchema.shape).map(key => {
      const cell = values[packageIdentity(installationId, `field:hires:${key}`)];
      return [
        key,
        cell &&
        typeof cell === 'object' &&
        'kind' in cell &&
        cell.kind === 'text' &&
        'value' in cell &&
        typeof cell.value === 'string'
          ? cell.value
          : null,
      ];
    }),
  );
}

export function installedEmployee(
  runtime: ReturnType<typeof createWorkspaceRuntime>,
  binding?: EmployeeBinding,
): Handler {
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  return async ({ workspaceId, userId, workflowId, runId, stepId, request }) => {
    const failed = { status: 'failed' } as const;
    const lookup = () =>
      runtime.transaction(workspaceId, systemPackageCompatibility, async tx => {
        const result = await tx.client.query(
          `SELECT i.id,i.status,i.identities,i.package->'package'->>'version' AS version,
          r.revision,r.input,r.trigger_id,m.user_id,w.id AS active
         FROM ${qualified(tx.schema, 'tf_system_package_installations')} i
         LEFT JOIN ${qualified(tx.schema, 'tf_workflow_runs')} r ON r.workflow_id=$1 AND r.id=$2 AND r.status='waiting'
         LEFT JOIN ${qualified(tx.schema, 'tf_memberships')} m ON m.id=r.membership_id AND m.removed_at IS NULL
         LEFT JOIN ${qualified(tx.schema, 'tf_workflows')} w ON w.id=r.workflow_id AND w.enabled
           AND w.active_revision=r.revision AND w.sponsorship_id=r.sponsorship_id AND w.sponsor_membership_id=r.membership_id
         WHERE i.package->'package'->>'name'='employee-onboarding'
           AND i.identities->>'employee-onboarding-readiness'=$1::uuid::text`,
          [workflowId, runId],
        );
        return { rows: result.rows, version: tx.commonVersion };
      });
    const { rows, version } = await lookup();
    const installation = rows[0];
    if (!installation) return undefined;
    if (
      rows.length !== 1 ||
      version < 163 ||
      !binding ||
      binding.workspaceId !== workspaceId ||
      binding.userId !== userId ||
      binding.installationId !== installation.id ||
      binding.providers.enabled !== true ||
      installation.version !== '1.0.0' ||
      installation.status !== 'completed' ||
      !installation.active ||
      installation.user_id !== userId ||
      installation.trigger_id !== 'row' ||
      stepId !== 'readiness' ||
      request.agentId !== installation.identities['employee-onboarding-assistant'] ||
      installation.revision !== packageIdentity(installation.id, 'revision:employee-onboarding-readiness') ||
      installation.input?.event !== 'created' ||
      installation.input.tableId !== installation.identities.hires ||
      installation.input.recordId !== request.text ||
      !installation.input.values
    )
      return failed;
    const { installationId, providers } = binding;
    const { tableId, recordId } = installation.input;
    const { revision } = await tables.describe(workspaceId, userId, { tableId });
    const hire = hireValues(installationId, installation.input.values);
    const current = async () => {
      const row = await tables.read(workspaceId, userId, { tableId, revision, recordId });
      return (
        !!row &&
        providers.enabled &&
        isDeepStrictEqual(hire, hireValues(installationId, row.values)) &&
        isDeepStrictEqual((await lookup()).rows, rows)
      );
    };
    if (!(await current())) return failed;
    const compatibility = { minimum: 163, maximum: commonCompatibility.maximum };
    const lease = await beginExecution(runtime, { workspaceId, runId, stepId }, binding.executor);
    const outcome = await employeeReadiness(
      workspaceId,
      hire,
      {
        get enabled() {
          return providers.enabled;
        },
        read: (check, input) => providers.read(check, input),
        simulate: (action, input, operation) => lease.dispatch(() => providers.simulate(action, input, operation)),
      },
      async operation => {
        await lease.check('dispatch');
        if (!(await current())) return false;
        return runtime.transaction(workspaceId, compatibility, async tx => {
          await lease.guard(tx);
          const result = await tx.client.query(
            `INSERT INTO ${qualified(tx.schema, 'tf_employee_claims')}(operation,installation_id,run_id,record_id)
           SELECT $1,$2,r.id,$4 FROM ${qualified(tx.schema, 'tf_workflow_runs')} r
           JOIN ${qualified(tx.schema, 'tf_workflows')} w ON w.id=r.workflow_id AND w.enabled
             AND w.active_revision=r.revision AND w.sponsorship_id=r.sponsorship_id AND w.sponsor_membership_id=r.membership_id
           WHERE r.id=$3 AND r.status='waiting' ON CONFLICT(operation) DO NOTHING`,
            [operation, installationId, runId, recordId],
          );
          return result.rowCount === 1;
        });
      },
      async () => {
        const first = await lease.choose(['equipment', 'finance'].map(id => ({ id, state: 'ready', requires: [] })));
        if (first !== 'equipment' && first !== 'finance') throw new Error('Invalid onboarding action');
        return first;
      },
    );
    await lease.check('report');
    if (!(await current())) return failed;
    await runtime.transaction(workspaceId, compatibility, async tx => {
      await lease.guard(tx);
      await tx.client.query(
        `INSERT INTO ${qualified(tx.schema, 'tf_employee_outcomes')}(installation_id,run_id,record_id,hire,outcome)
         VALUES($1,$2,$3,$4,$5)`,
        [installationId, runId, recordId, hire, outcome],
      );
    });
    return { status: outcome.status === 'verified' ? 'completed' : 'blocked', text: JSON.stringify(outcome) };
  };
}
