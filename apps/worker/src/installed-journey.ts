import { isDeepStrictEqual } from 'node:util';
import { beginExecution, type Config } from './runtime-executor.ts';
import { campaignSpend } from './shared-spend.ts';
import { packageIdentity, systemPackageCompatibility } from '@tulipfarm/agents/system-packages';
import { createTableService } from '@tulipfarm/tables/service';
import type { createWorkflows } from '@tulipfarm/workflows';
import { commonCompatibility, qualified, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import {
  journeys,
  decisionOwners,
  conversionWindowMs,
  invalidEvidence,
  windowMs,
  type Provider,
  type Step,
  type Request,
  type Receipt,
} from './business-journey.ts';

type Handler = NonNullable<NonNullable<Parameters<typeof createWorkflows>[1]>['installedAgent']>;
export type JourneyBinding = {
  executor?: Config;
  workspaceId: string;
  installationId: string;
  userId: string;
  step: Step;
  provider: Provider;
  now?: () => number;
};
type Checkpoint = {
  status: 'pending' | 'verified' | 'waiting' | 'blocked' | 'escalated';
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
      initial.version < (stepId === 'publish' ? 172 : 166) ||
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
    const repairs: Record<string, string> = {
      claim: 'editor-01',
      channel: 'editor-01',
      audience: 'audience-01',
      cents: 'finance-01',
      criteria: 'product-01',
    };
    const differences = Object.entries(spec.input).filter(([key, value]) => {
      const cell = values[packageIdentity(installationId, `field:${spec.table}:${key}`)];
      return cell?.kind !== 'text' || cell.value !== value;
    });
    const identity = () =>
      stepId === 'publish' ? (provider.publication?.(recordId) ?? spec.operation) : spec.operation;
    const publication = identity();
    const operation = differences.some(([key]) => !repairs[key]) ? `${stepId}:${recordId}` : publication;
    const spending = {
      operation,
      sponsor: installation.membership_id,
      campaign: installationId,
      parent: runId,
      child: packageIdentity(runId, stepId),
    };
    const compatibility = { minimum: 166, maximum: commonCompatibility.maximum };
    const lease = await beginExecution(runtime, { workspaceId, runId, stepId }, binding.executor);
    const clock = binding.now ?? Date.now;
    const current = async () => {
      const row = await tables.read(workspaceId, userId, { tableId, recordId, revision });
      return (
        row &&
        isDeepStrictEqual(row.values, values) &&
        isDeepStrictEqual(initial, await lookup()) &&
        provider.current() &&
        identity() === publication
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
      const last = records.at(-1);
      const observation =
        last &&
        decisionOwners.has(last.data.action) &&
        !pending &&
        spec.evidence[prior.records.length]?.action === last.data.action;
      const foreign =
        stepId === 'publish' &&
        last?.data.action === 'conversion-attributed' &&
        last.data.post !== records[2]?.data.post;
      const invalid =
        !isDeepStrictEqual(values, prior.input) ||
        invalidEvidence(stepId, foreign ? records.slice(0, -1) : records, now) ||
        !isDeepStrictEqual(records.slice(0, prior.records.length), prior.records) ||
        (grew &&
          (records.length !== prior.records.length + 1 ||
            (!observation &&
              (!pending || provider.disposition(pending) !== 'done' || last?.data.action !== pending.action))));
      const base = {
        input: values,
        operation,
        records: invalid ? prior.records : records,
        attempts: prior.attempts,
        owner: spec.owner,
        backup: spec.backup,
      };
      const hold = (
        reason: string,
        mode: 'wait' | 'escalate' | 'block' = 'wait',
        recipient = spec.owner,
        start?: number,
      ) => {
        const since = start ?? (grew ? now : (prior.since ?? now));
        const escalation = since + (mode === 'wait' ? windowMs : 0);
        const backup = now >= escalation + windowMs;
        const takeover = escalation + 2 * windowMs;
        return {
          ...base,
          since,
          pending: grew ? undefined : pending,
          nextAction: `Reconcile ${reason} before continuing. Do not repeat an uncertain operation.`,
          recipient: backup ? spec.backup : now < escalation || mode === 'block' ? recipient : spec.owner,
          deadline:
            now < escalation
              ? escalation
              : now >= takeover
                ? takeover + windowMs
                : escalation + (backup ? 2 : 1) * windowMs,
          status:
            mode === 'block' || now >= takeover + windowMs ? 'blocked' : now >= escalation ? 'escalated' : 'waiting',
        };
      };
      let publicationDisposition: 'unknown' | 'absent' | undefined;
      async function decide() {
        if (invalid || provider.revoked()) return hold('changed input, authority or provider evidence', 'block');
        for (const [key, value] of differences) {
          const actor = repairs[key];
          if (!actor) return hold(`invalid ${key}`, 'block');
          if (!provider.repaired(operation, actor, key, value))
            return hold(`repair ${key} with ${actor}`, 'wait', actor);
        }
        if (last?.data.action === 'conversion-attributed' && (foreign || last.at > records[2]!.at + conversionWindowMs))
          return hold('unmatched conversion', 'escalate');
        if (last?.data.action === 'lead-accepted' && last.at > records[records.length - 2]!.at + windowMs)
          return hold('late sales acceptance', 'escalate', spec.owner, records[records.length - 2]!.at + windowMs);
        if (!next) return { ...base, status: 'verified' };
        const unresolved = pending && !grew ? pending : undefined;
        if (unresolved) {
          const status = provider.disposition(unresolved);
          if (status === 'done') return hold(`missing receipt for completed ${next}`, 'block');
          if (status === 'unknown') {
            if (next === 'published') publicationDisposition = 'unknown';
            return hold(`uncertain ${next}`, 'escalate');
          }
          if (next === 'published') publicationDisposition = 'absent';
          if (unresolved.attempt >= 2 || now > unresolved.deadline) {
            if (next === 'published' && !(await lease.dispatch(() => provider.release(unresolved))))
              return hold('unsettled reservation', 'escalate');
            return hold(`${next} attempts exhausted`, 'block');
          }
        }
        const deadline =
          unresolved?.deadline ?? (next === 'lead-accepted' ? records.at(-1)!.at + windowMs : now + windowMs);
        if (now > deadline) return hold(`expired ${next}`, 'escalate', spec.owner, deadline);
        if (decisionOwners.has(next)) {
          if (grew) return { ...base, status: 'recorded' };
          if (await lease.dispatch(() => provider.observe(operation, next, records, now)))
            return { ...base, status: 'observed' };
          return hold(next, 'wait', decisionOwners.get(next), next === 'lead-accepted' ? last?.at : undefined);
        }
        if (!provider.authorized(operation, next, now))
          return hold(next, 'wait', next === 'checks-passed' ? 'ci-01' : spec.owner);
        const attempt = (prior.attempts[next] ?? 0) + 1;
        if (attempt > 2) return hold(`${next} attempts exhausted`, 'block');
        return {
          ...base,
          status: 'pending',
          attempts: { ...prior.attempts, [next]: attempt },
          pending: { operation, action: next, attempt, deadline },
        };
      }
      let outcome = await decide();
      let spendingBlocked = false;
      if (outcome.status === 'observed') continue;
      const saved = await runtime.transaction(workspaceId, compatibility, async tx => {
        await lease.guard(tx);
        const ledger = qualified(tx.schema, 'tf_journey_outcomes');
        await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${workspaceId}:${operation}`]);
        if (stepId === 'publish') {
          await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [`${workspaceId}:${recordId}`]);
          const mismatch = await tx.client.query(
            `SELECT 1 FROM ${ledger} WHERE installation_id=$1 AND record_id=$2 AND operation<>$3 LIMIT 1`,
            [installationId, recordId, operation],
          );
          if (mismatch.rowCount) return 'conflict';
        }
        const latest = (
          await tx.client.query(`SELECT id FROM ${ledger} WHERE operation=$1 ORDER BY id DESC LIMIT 1`, [operation])
        ).rows[0];
        if (latest?.id !== previous?.id) return false;
        if (stepId === 'publish' && !invalid) {
          const claim = 'pending' in outcome ? outcome.pending : undefined;
          const settlement = records.find(record => record.data.action === 'spend-settled');
          if (
            pending &&
            publicationDisposition &&
            !(await campaignSpend(tx, spending, {
              kind: publicationDisposition,
              reference: `publisher:${publicationDisposition}:${pending.attempt}`,
            }))
          ) {
            outcome = hold('unmatched reservation', 'block');
          } else if (settlement) {
            if (
              !(await campaignSpend(tx, spending, {
                kind: 'settled',
                cents: Number(settlement.data.cents),
                reference: `ledger:${settlement.data.post}`,
              }))
            )
              outcome = hold('unmatched charge', 'block');
          } else if (outcome.status === 'pending' && (claim?.action === 'reserved' || claim?.action === 'published')) {
            if (
              !(await campaignSpend(tx, spending, {
                kind: 'reserve',
                cents: Number(journeys.publish.input.cents),
                retry: claim.action === 'published' && claim.attempt === 2,
                onLimit: () => {
                  spendingBlocked = true;
                },
              }))
            ) {
              outcome = hold(spendingBlocked ? 'campaign spending limit' : 'reservation authority', 'block');
            }
          }
        }
        if (!isDeepStrictEqual(prior, outcome))
          await tx.client.query(
            `INSERT INTO ${ledger}(installation_id,run_id,record_id,membership_id,operation,outcome) VALUES($1,$2,$3,$4,$5,$6)`,
            [installationId, runId, recordId, installation.membership_id, operation, outcome],
          );
        return true;
      });
      if (saved === 'conflict') return { status: 'blocked', text: `Reconcile existing operation with ${spec.owner}.` };
      if (!saved) continue;
      if (outcome.status === 'recorded') continue;
      if (outcome.status === 'blocked' || outcome.status === 'verified') await lease.check('report');
      if (spendingBlocked)
        return {
          status: 'blocked',
          reason: 'campaign-spending-limit',
          text: 'Campaign blocked by the spending limit. Check available funds and outstanding holds before requesting a new publication.',
        };
      if (outcome.status === 'blocked') return { status: 'blocked', text: JSON.stringify(outcome) };
      if (outcome.status === 'verified')
        return (await current()) ? { status: 'completed', text: JSON.stringify(outcome) } : failed;
      if (outcome.status !== 'pending' || !('pending' in outcome) || !outcome.pending)
        throw new Error('Journey reconciliation pending');
      const command = outcome.pending;
      await lease.check('dispatch');
      const response = await lease.dispatch(async () => {
        if (!(await current())) return 'denied';
        return provider.dispatch(command, records, clock());
      });
      if (response === 'denied') return failed;
      if (response !== 'sent') throw new Error('Journey reconciliation pending');
    }
    return failed;
  };
}
