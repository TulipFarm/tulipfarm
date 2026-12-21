import { isDeepStrictEqual } from 'node:util';
import { packageIdentity, systemPackageCompatibility } from '@tulipfarm/agents/system-packages';
import { createTableService } from '@tulipfarm/tables/service';
import type { createWorkflows } from '@tulipfarm/workflows';
import { commonCompatibility, qualified, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import {
  journeys,
  invalidEvidence,
  windowMs,
  type Provider,
  type Step,
  type Request,
  type Receipt,
} from './business-journey.ts';

type Handler = NonNullable<NonNullable<Parameters<typeof createWorkflows>[1]>['installedAgent']>;
export type JourneyBinding = {
  workspaceId: string;
  installationId: string;
  userId: string;
  step: Step;
  provider: Provider;
  now?: () => number;
};
type Checkpoint = {
  status: string;
  records: Receipt[];
  attempts: Record<string, number>;
  pending?: Request;
  since?: number;
  input: unknown;
};

export function installedJourney(
  runtime: ReturnType<typeof createWorkspaceRuntime>,
  binding?: JourneyBinding,
): Handler {
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  return async ({ workspaceId, userId, workflowId, runId, stepId, request }) => {
    if (stepId !== 'publish' && stepId !== 'deliver') return undefined;
    const spec = journeys[stepId];
    const workflow = `${spec.name}-${stepId}`;
    const failed = { status: 'failed' } as const;
    const lookup = () =>
      runtime.transaction(workspaceId, systemPackageCompatibility, async tx => {
        const { rows } = await tx.client.query(
          `SELECT i.id,i.identities,i.status,i.package->'package'->>'version' AS version,
          r.revision,r.input,r.membership_id,m.user_id,w.id AS active
         FROM ${qualified(tx.schema, 'tf_system_package_installations')} i
         LEFT JOIN ${qualified(tx.schema, 'tf_workflow_runs')} r ON r.workflow_id=$1 AND r.id=$2 AND r.status='waiting' AND r.trigger_id='row'
         LEFT JOIN ${qualified(tx.schema, 'tf_memberships')} m ON m.id=r.membership_id AND m.removed_at IS NULL
         LEFT JOIN ${qualified(tx.schema, 'tf_workflows')} w ON w.id=r.workflow_id AND w.enabled AND w.active_revision=r.revision
           AND w.sponsorship_id=r.sponsorship_id AND w.sponsor_membership_id=r.membership_id
         WHERE i.package->'package'->>'name'=$3 AND i.identities->>$4::text=$1::uuid::text`,
          [workflowId, runId, spec.name, workflow],
        );
        return { rows, version: tx.commonVersion };
      });
    const initial = await lookup();
    const installation = initial.rows[0];
    if (!installation) return undefined;
    if (
      !binding ||
      binding.step !== stepId ||
      binding.provider.step !== stepId ||
      initial.version < 166 ||
      initial.rows.length !== 1 ||
      installation.id !== binding.installationId ||
      binding.userId !== userId ||
      binding.workspaceId !== workspaceId ||
      installation.version !== '1.0.0' ||
      installation.status !== 'completed' ||
      !installation.active ||
      installation.user_id !== userId ||
      request.agentId !== installation.identities[`${spec.name}-assistant`] ||
      installation.revision !== packageIdentity(installation.id, `revision:${workflow}`) ||
      installation.input?.event !== 'created' ||
      installation.input.tableId !== installation.identities[spec.table] ||
      installation.input.recordId !== request.text ||
      !installation.input.values
    )
      return failed;
    const { provider, installationId } = binding;
    const { tableId, recordId, values } = installation.input;
    const { revision } = await tables.describe(workspaceId, userId, { tableId });
    const matches = Object.entries(spec.input).every(([key, value]) => {
      const cell = values[packageIdentity(installationId, `field:${spec.table}:${key}`)];
      return cell?.kind === 'text' && cell.value === value;
    });
    const operation = `${stepId}:${matches ? ('brief' in spec.input ? spec.input.brief : spec.input.item) : recordId}`;
    const compatibility = { minimum: 166, maximum: commonCompatibility.maximum };
    const clock = binding.now ?? Date.now;
    const current = async () => {
      const row = await tables.read(workspaceId, userId, { tableId, recordId, revision });
      return (
        row && isDeepStrictEqual(row.values, values) && isDeepStrictEqual(initial, await lookup()) && provider.current()
      );
    };
    for (let pass = 0; pass < 20; pass++) {
      if (!(await current())) return failed;
      const previous = await runtime.transaction(
        workspaceId,
        compatibility,
        async tx =>
          (
            await tx.client.query(
              `SELECT id,run_id,record_id,membership_id,installation_id,outcome FROM ${qualified(tx.schema, 'tf_journey_outcomes')} WHERE operation=$1 ORDER BY id DESC LIMIT 1`,
              [operation],
            )
          ).rows[0],
      );
      if (
        previous &&
        (previous.run_id !== runId ||
          previous.record_id !== recordId ||
          previous.installation_id !== installationId ||
          previous.membership_id !== installation.membership_id)
      )
        return { status: 'blocked', text: `Reconcile existing operation with ${spec.owner}.` };
      const prior: Checkpoint = previous?.outcome ?? { status: 'pending', records: [], attempts: {}, input: values };
      const records = provider.read(operation);
      const now = clock();
      const next = spec.evidence[records.length]?.action;
      const { pending } = prior;
      const grew = records.length > prior.records.length;
      const invalid =
        !matches ||
        !isDeepStrictEqual(values, prior.input) ||
        invalidEvidence(stepId, records, now) ||
        !isDeepStrictEqual(records.slice(0, prior.records.length), prior.records) ||
        (grew &&
          (!pending ||
            provider.disposition(pending) !== 'done' ||
            records.length !== prior.records.length + 1 ||
            records.at(-1)?.data.action !== pending.action));
      const base = {
        input: values,
        operation,
        records: invalid ? prior.records : records,
        attempts: prior.attempts,
        owner: spec.owner,
        backup: spec.backup,
      };
      const hold = (reason: string, immediate = false, blocked = false) => {
        const since = grew ? now : (prior.since ?? now);
        const escalation = since + (immediate ? 0 : windowMs);
        const backup = now >= escalation + windowMs;
        return {
          ...base,
          since,
          pending: grew ? undefined : pending,
          nextAction: `Reconcile ${reason} before continuing. Do not repeat an uncertain operation.`,
          recipient: backup ? spec.backup : spec.owner,
          deadline: now < escalation ? escalation : escalation + (backup ? 2 : 1) * windowMs,
          status: blocked || now >= escalation + 2 * windowMs ? 'blocked' : now >= escalation ? 'escalated' : 'waiting',
        };
      };
      function decide() {
        if (invalid) return hold('changed input or provider evidence', true, true);
        if (!next) return { ...base, status: 'verified' };
        const unresolved = pending && !grew ? pending : undefined;
        if (unresolved) {
          const status = provider.disposition(unresolved);
          if (status === 'done') return hold(`missing receipt for completed ${next}`, true, true);
          if (status === 'unknown') return hold(`uncertain ${next}`, true);
          if (unresolved.attempt >= 2 || now > unresolved.deadline)
            return hold(`${next} attempts exhausted`, true, true);
        }
        const deadline =
          unresolved?.deadline ?? (next === 'lead-accepted' ? records.at(-1)!.at + windowMs : now + windowMs);
        if (now > deadline) return hold(`expired ${next}`, true, true);
        if (!provider.authorized(operation, next, now)) return hold(next);
        const attempt = (prior.attempts[next] ?? 0) + 1;
        if (attempt > 2) return hold(`${next} attempts exhausted`, true, true);
        return {
          ...base,
          status: 'pending',
          attempts: { ...prior.attempts, [next]: attempt },
          pending: { operation, action: next, attempt, deadline },
        };
      }
      const outcome = decide();
      const saved = await runtime.transaction(workspaceId, compatibility, async tx => {
        const ledger = qualified(tx.schema, 'tf_journey_outcomes');
        await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${workspaceId}:${operation}`]);
        const latest = (
          await tx.client.query(`SELECT id FROM ${ledger} WHERE operation=$1 ORDER BY id DESC LIMIT 1`, [operation])
        ).rows[0];
        if (latest?.id !== previous?.id) return false;
        if (!isDeepStrictEqual(prior, outcome))
          await tx.client.query(
            `INSERT INTO ${ledger}(installation_id,run_id,record_id,membership_id,operation,outcome) VALUES($1,$2,$3,$4,$5,$6)`,
            [installationId, runId, recordId, installation.membership_id, operation, outcome],
          );
        return true;
      });
      if (!saved) continue;
      if (outcome.status === 'blocked') return { status: 'blocked', text: JSON.stringify(outcome) };
      if (outcome.status === 'verified')
        return (await current()) ? { status: 'completed', text: JSON.stringify(outcome) } : failed;
      if (outcome.status !== 'pending' || !('pending' in outcome) || !outcome.pending)
        throw new Error('Journey reconciliation pending');
      if (!(await current())) return failed;
      if (provider.dispatch(outcome.pending, records, clock()) !== 'sent')
        throw new Error('Journey reconciliation pending');
    }
    return failed;
  };
}
