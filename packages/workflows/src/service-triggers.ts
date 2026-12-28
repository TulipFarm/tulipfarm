import { z } from 'zod';
import { AccessDenied, type AuthorizationTransaction } from '@tulipfarm/access';
import {
  type WorkflowTransaction,
  workflowMember,
  requireGrant,
  requireSponsor,
  workflowSponsor,
  auditWorkflow,
  disableAutomatically,
} from './authorization.ts';
import type { Generation } from '@tulipfarm/tables/store';
import {
  definitionSchema,
  idSchema,
  payloadSchema,
  startSchema,
  triggerIdSchema,
  isScheduleTrigger,
  workSchema,
  type GitHubTrigger,
  type Trigger,
} from './contracts.ts';
import { pollGmailMessages, type GmailPollCursor } from './gmail-trigger.ts';
import { isSettling, notHeld, recoveryInstalled, settling } from './recovery.ts';
import { missedOccurrences, nextOccurrence } from './schedule.ts';
import { WorkflowConflict, WorkflowLimitReached, workflowLimits } from './commands.ts';
import {
  dueRecordOccurrences,
  markRecordOccurrenceFired,
  nextRecordSweep,
  reconcileRecordOccurrences,
  recordRunInput,
  recordSource,
  settleMissedRecordOccurrences,
  type RecordTrigger,
} from './record-triggers.ts';
import {
  blockRowChange,
  dueRowChanges,
  rowRunInput,
  rowSource,
  rowTriggerCommonVersion,
  settleRowChange,
  type RowTrigger,
} from './row-triggers.ts';
import {
  agentLinked,
  databaseNow,
  failedSweepRetry,
  firedBy,
  gmailReplayIdentity,
  parked,
  table,
  utcInstant,
  type GmailTriggerActor,
  type MemberTransactionRunner,
  type WakeAfterRunner,
  type WorkflowAdmit,
  type WorkflowOptions,
  type WorkflowSkip,
  type WorkflowTransactionRunner,
} from './service-helpers.ts';
import type { WorkflowRecovery } from './service-recovery.ts';

export function createWorkflowTriggers(deps: {
  options: WorkflowOptions;
  gmailFetcher: typeof fetch;
  gmailPollState: Map<string, { cursor: GmailPollCursor; nextPollAt: number }>;
  transaction: WorkflowTransactionRunner;
  memberTransaction: MemberTransactionRunner;
  wakeAfter: WakeAfterRunner;
  gmailActor: (tx: AuthorizationTransaction, membershipId: string) => Promise<GmailTriggerActor>;
  githubRepositoryConnected: (tx: WorkflowTransaction, repositoryId: string, membershipId: string) => Promise<boolean>;
  githubTriggerConnected: (tx: WorkflowTransaction, trigger: GitHubTrigger, membershipId: string) => Promise<boolean>;
  admit: WorkflowAdmit;
  skip: WorkflowSkip;
  recovery: WorkflowRecovery;
}) {
  const {
    options,
    gmailFetcher,
    gmailPollState,
    transaction,
    memberTransaction,
    wakeAfter,
    gmailActor,
    githubRepositoryConnected,
    githubTriggerConnected,
    admit,
    skip,
    recovery,
  } = deps;
  async function event(workspaceId: string, user: string, id: string, eventName: string, value: unknown) {
    const input = startSchema.parse(value);
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        await requireGrant(tx, actor.membershipId, id, 'invoke');
        const row = (
          await tx.client.query(
            `SELECT r.definition,ARRAY(SELECT t.trigger_id FROM ${table(tx, 'tf_workflow_triggers')} t WHERE t.workflow_id=w.id AND t.enabled) AS enabled FROM ${table(tx, 'tf_workflows')} w JOIN ${table(tx, 'tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.active_revision WHERE w.id=$1 AND w.enabled`,
            [idSchema.parse(id)],
          )
        ).rows[0];
        const enabled = new Set(z.array(z.string()).parse(row?.enabled ?? []));
        const matched = row
          ? definitionSchema
              .parse(row.definition)
              .triggers.filter(
                trigger => trigger.kind === 'event' && trigger.name === eventName && enabled.has(trigger.id),
              )
              .map(trigger => trigger.id)
          : [];
        if (!matched.length) throw new AccessDenied();
        const { runId } = await admit(
          tx,
          id,
          `event:${actor.membershipId}:${input.requestId}`,
          input.input,
          actor.membershipId,
          firedBy(matched),
        );
        return { runId };
      },
      'write',
    );
  }
  type TriggerState<T extends Trigger = Trigger> = { trigger: T; enabled: boolean };
  type ScheduleTrigger = Extract<Trigger, { kind: 'once' | 'interval' | 'cron' }>;
  async function fireRecordOccurrences(
    tx: WorkflowTransaction,
    workflowId: string,
    revision: string,
    triggers: TriggerState<RecordTrigger>[],
    sweptAt: Date,
    sweepDue: string,
  ) {
    const enabled = triggers.filter(state => state.enabled).map(state => state.trigger),
      enabledIds = enabled.map(trigger => trigger.id),
      disabledIds = triggers.filter(state => !state.enabled).map(state => state.trigger.id);
    return sweepTable(tx, workflowId, revision, sweptAt, enabledIds, disabledIds, async sponsor => {
      if (disabledIds.length)
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_workflow_record_occurrences')} SET fired_at=clock_timestamp() WHERE workflow_id=$1 AND trigger_id=ANY($2::text[]) AND fired_at IS NULL AND due_at<=clock_timestamp()`,
          [workflowId, disabledIds],
        );
      const generations = new Map<string, Generation>();
      for (const trigger of enabled) {
        const generation = await recordSource(tx, trigger, sponsor);
        generations.set(trigger.id, generation);
        await reconcileRecordOccurrences(tx, workflowId, revision, trigger, generation, sweepDue);
        const missed = await settleMissedRecordOccurrences(tx, workflowId, revision, trigger.id, sweptAt);
        if (missed)
          await skip(
            tx,
            workflowId,
            revision,
            `record:${revision}:missed:${trigger.id}:${sweptAt.toISOString()}`,
            { tableId: trigger.tableId, ...missed },
            'missed-occurrences-coalesced',
            firedBy([trigger.id]),
          );
      }
      if (!enabled.length) return;
      for (const occurrence of await dueRecordOccurrences(tx, workflowId, revision, enabledIds, sweptAt)) {
        const matched = enabled.filter(trigger => occurrence.triggerIds.includes(trigger.id)),
          [first] = matched;
        if (!first) continue;
        const fired = firedBy(matched.map(trigger => trigger.id)),
          generation = generations.get(first.id);
        if (!generation) continue;
        const run = await recordRunInput(tx, generation, first, occurrence),
          key = `record:${revision}:${occurrence.recordId}:${occurrence.dueAt}`;
        if (run?.kind === 'run') await admit(tx, workflowId, key, run.input, null, fired);
        if (run?.kind === 'too-large')
          await skip(tx, workflowId, revision, key, run.input, 'record-values-too-large', fired);
        await markRecordOccurrenceFired(tx, workflowId, revision, fired.firedTriggerIds, occurrence);
      }
    });
  }
  async function setSweepTimes(
    tx: WorkflowTransaction,
    workflowId: string,
    times: { triggerId: string; next: string | null }[],
  ) {
    if (!times.length) return;
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_workflow_triggers')} t SET next_run_at=d.next FROM (SELECT * FROM unnest($2::text[],$3::timestamptz[]) AS d(trigger_id,next)) d WHERE t.workflow_id=$1 AND t.trigger_id=d.trigger_id`,
      [workflowId, times.map(time => time.triggerId), times.map(time => time.next)],
    );
  }
  async function fireRowChanges(
    tx: WorkflowTransaction,
    workflowId: string,
    revision: string,
    triggers: TriggerState<RowTrigger>[],
    sweptAt: Date,
  ) {
    if (tx.commonVersion < rowTriggerCommonVersion) return 'unavailable';
    const enabled = triggers.filter(state => state.enabled).map(state => state.trigger);
    const retry = (next: string | null) =>
      setSweepTimes(
        tx,
        workflowId,
        triggers.map(state => ({ triggerId: state.trigger.id, next: state.enabled ? next : null })),
      );
    const later = new Date(sweptAt.getTime() + 60000).toISOString();
    try {
      const sponsor = (await requireSponsor(tx, workflowId)).sponsor_membership_id;
      const generations = new Map<string, Generation>();
      for (const trigger of enabled) generations.set(trigger.id, await rowSource(tx, trigger, sponsor));
      for (const change of await dueRowChanges(tx, workflowId, revision)) {
        const key = `row:${revision}:${change.historyId}`,
          fired: string[] = [];
        let input: z.infer<typeof payloadSchema> | undefined,
          blocked: 'values-too-large' | 'values-unavailable' | undefined;
        for (const trigger of enabled) {
          const generation = generations.get(trigger.id);
          if (!generation || !change.triggerIds.includes(trigger.id)) continue;
          const run = await rowRunInput(tx, workflowId, revision, generation, trigger, change);
          if (run.kind === 'blocked') blocked ??= run.reason;
          if (run.kind !== 'run') continue;
          fired.push(trigger.id);
          if (input === undefined) input = run.input;
        }
        if (input === undefined) {
          if (blocked) await blockRowChange(tx, workflowId, revision, change, blocked);
          else
            await settleRowChange(
              tx,
              workflowId,
              revision,
              change,
              'ignored',
              null,
              enabled.some(trigger => change.triggerIds.includes(trigger.id)) ? null : 'trigger-disabled',
            );
          continue;
        }
        await tx.client.query('SAVEPOINT row_admission');
        try {
          const admitted = await admit(tx, workflowId, key, input, null, firedBy(fired));
          await settleRowChange(tx, workflowId, revision, change, 'admitted', admitted.runId);
          await tx.client.query('RELEASE SAVEPOINT row_admission');
        } catch (error) {
          await tx.client.query('ROLLBACK TO SAVEPOINT row_admission');
          await tx.client.query('RELEASE SAVEPOINT row_admission');
          if (!(error instanceof WorkflowLimitReached)) throw error;
          await blockRowChange(tx, workflowId, revision, change, 'capacity');
          await retry(later);
          return error.scope === 'workspace' ? 'workspace-limit' : 'limited';
        }
      }
    } catch (error) {
      if (error instanceof AccessDenied) {
        await disableAutomatically(tx, workflowId, 'workflow.disable.sponsor-access-lost');
        return 'disabled';
      }
      if (error instanceof WorkflowConflict && error.message === 'record-field-unavailable') {
        await disableAutomatically(tx, workflowId, 'workflow.disable.record-field-unavailable');
        return 'disabled';
      }
      throw error;
    }
    await retry(later);
    return 'fired';
  }
  async function sweepTable(
    tx: WorkflowTransaction,
    workflowId: string,
    revision: string,
    sweptAt: Date,
    enabledIds: string[],
    disabledIds: string[],
    fire: (sponsor: string) => Promise<void>,
  ) {
    const off: { triggerId: string; next: string | null }[] = disabledIds.map(triggerId => ({ triggerId, next: null }));
    try {
      await fire((await requireSponsor(tx, workflowId)).sponsor_membership_id);
    } catch (error) {
      if (error instanceof AccessDenied) {
        await disableAutomatically(tx, workflowId, 'workflow.disable.sponsor-access-lost');
        return 'disabled';
      }
      if (error instanceof WorkflowConflict && error.message === 'record-field-unavailable') {
        await disableAutomatically(tx, workflowId, 'workflow.disable.record-field-unavailable');
        return 'disabled';
      }
      if (error instanceof WorkflowLimitReached) {
        await setSweepTimes(tx, workflowId, [
          ...enabledIds.map(triggerId => ({ triggerId, next: sweptAt.toISOString() })),
          ...off,
        ]);
        return error.scope === 'workspace' ? 'workspace-limit' : 'limited';
      }
      throw error;
    }
    const times = [...off];
    for (const triggerId of enabledIds)
      times.push({ triggerId, next: await nextRecordSweep(tx, workflowId, revision, triggerId, sweptAt) });
    await setSweepTimes(tx, workflowId, times);
    return 'fired';
  }
  async function admitProviderEvent(tx: WorkflowTransaction, workflowId: string, event: Record<string, unknown>) {
    const definition = definitionSchema.parse(event.definition),
      triggerId = z.string().parse(event.trigger_id),
      listed = new Set(z.array(z.string()).parse(event.fired_trigger_ids)),
      enabled = new Set(z.array(z.string()).parse(event.enabled_ids));
    const revision = idSchema.parse(event.revision);
    const admitted = () =>
      tx.client.query(
        `UPDATE ${table(tx, 'tf_provider_events')} SET admitted=true WHERE workflow_id=$1 AND revision=$2 AND trigger_id=$3 AND event_key=$4`,
        [workflowId, revision, triggerId, event.event_key],
      );
    const matched = definition.triggers.filter(
      trigger =>
        (trigger.kind === 'provider' || trigger.kind === 'github' || trigger.kind === 'gmail') &&
        listed.has(trigger.id),
    );
    const live = matched.filter(trigger => enabled.has(trigger.id)),
      [trigger] = live;
    const payload = payloadSchema.parse(event.payload);
    try {
      if (!trigger) {
        const [first] = matched;
        if (!first) {
          await admitted();
          return 'ignored';
        }
        await skip(
          tx,
          workflowId,
          revision,
          `${first.kind}:${revision}:${triggerId}:${z.string().parse(event.event_key)}`,
          payload,
          'trigger-disabled',
          firedBy(matched.map(item => item.id)),
        );
        await admitted();
        return 'skipped';
      }
      if (trigger.kind !== 'provider' && trigger.kind !== 'github' && trigger.kind !== 'gmail') return 'ignored';
      const key = `${trigger.kind}:${revision}:${triggerId}:${z.string().parse(event.event_key)}`,
        fired = firedBy(live.map(item => item.id));
      const repositoryId = z
        .string()
        .nullable()
        .parse(event.github_repository_id ?? null);
      const sponsor = trigger.kind === 'github' ? (await workflowSponsor(tx, workflowId)).sponsor_membership_id : null;
      const publicInAccount =
        trigger.kind === 'github' &&
        !Array.isArray(trigger.repositories) &&
        typeof payload === 'object' &&
        payload !== null &&
        !Array.isArray(payload) &&
        payload.repositoryPrivate === false;
      if (
        trigger.kind === 'github' &&
        sponsor !== null &&
        !(repositoryId === null || publicInAccount
          ? await githubTriggerConnected(tx, trigger, sponsor)
          : await githubRepositoryConnected(tx, repositoryId, sponsor))
      ) {
        await skip(tx, workflowId, revision, key, payload, 'github-repository-not-connected', fired);
        await admitted();
        return 'skipped';
      }
      const result = await admit(tx, workflowId, key, payload, null, fired);
      await admitted();
      if (result.resumed) return { resumed: result.runId };
    } catch (error) {
      if (error instanceof AccessDenied) {
        await disableAutomatically(tx, workflowId, 'workflow.disable.sponsor-access-lost');
        return 'disabled';
      }
      if (error instanceof WorkflowLimitReached) return error.scope === 'workspace' ? 'workspace-limit' : 'limited';
      throw error;
    }
    return 'admitted';
  }
  type DueTrigger<T extends Trigger = Trigger> = TriggerState<T> & { due: string; scheduledFor: string };
  async function fireWorkflow(tx: WorkflowTransaction, row: Record<string, unknown>, sweptAt: Date) {
    const workflowId = idSchema.parse(row.id),
      revision = idSchema.parse(row.revision),
      definition = definitionSchema.parse(row.definition);
    const locked = await tx.client.query(
      `SELECT 1 FROM ${table(tx, 'tf_workflows')} WHERE id=$1 AND enabled AND active_revision=$2 FOR SHARE`,
      [workflowId, revision],
    );
    if (locked.rowCount !== 1) return 'ignored';
    const states = (
      await tx.client.query(
        `SELECT trigger_id,enabled,next_run_at::text AS due,${utcInstant('next_run_at')} AS scheduled_for,next_run_at<=$2::timestamptz AS due_now FROM ${table(tx, 'tf_workflow_triggers')} WHERE workflow_id=$1 ORDER BY trigger_id FOR UPDATE`,
        [workflowId, sweptAt.toISOString()],
      )
    ).rows;
    const byId = new Map(states.map(state => [z.string().parse(state.trigger_id), state]));
    const stale = states
      .filter(state => state.due_now === true && !definition.triggers.some(trigger => trigger.id === state.trigger_id))
      .map(state => z.string().parse(state.trigger_id));
    if (stale.length)
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_triggers')} SET next_run_at=NULL WHERE workflow_id=$1 AND trigger_id=ANY($2::text[])`,
        [workflowId, stale],
      );
    const due: DueTrigger[] = [],
      known: TriggerState[] = [];
    for (const trigger of definition.triggers) {
      const state = byId.get(trigger.id);
      if (!state) continue;
      known.push({ trigger, enabled: state.enabled === true });
      if (state.due_now === true)
        due.push({
          trigger,
          enabled: state.enabled === true,
          due: z.string().parse(state.due),
          scheduledFor: z.iso.datetime().parse(state.scheduled_for),
        });
    }
    const schedules = due.filter((item): item is DueTrigger<ScheduleTrigger> => isScheduleTrigger(item.trigger));
    if (schedules.length && !(await isSettling(tx, workflowId))) {
      const outcome = await fireSchedule(tx, workflowId, revision, schedules, sweptAt);
      if (outcome !== 'fired') return outcome;
    }
    const recordsDue = due.filter(item => item.trigger.kind === 'record');
    if (recordsDue.length) {
      const outcome = await fireRecordOccurrences(
        tx,
        workflowId,
        revision,
        known.filter((item): item is TriggerState<RecordTrigger> => item.trigger.kind === 'record'),
        sweptAt,
        recordsDue.map(item => item.scheduledFor).sort()[0] ?? sweptAt.toISOString(),
      );
      if (outcome !== 'fired') return outcome;
    }
    if (due.some(item => item.trigger.kind === 'row'))
      return fireRowChanges(
        tx,
        workflowId,
        revision,
        known.filter((item): item is TriggerState<RowTrigger> => item.trigger.kind === 'row'),
        sweptAt,
      );
    return 'fired';
  }
  async function fireSchedule(
    tx: WorkflowTransaction,
    workflowId: string,
    revision: string,
    due: DueTrigger<ScheduleTrigger>[],
    sweptAt: Date,
  ) {
    const onceKey = (item: DueTrigger) => `schedule:${revision}:${item.trigger.id}:${item.due}`;
    const live = due.filter(item => item.enabled),
      off = due.filter(item => !item.enabled);
    const missed = new Map(
      live.map(item => [item.trigger.id, missedOccurrences(item.trigger, new Date(item.scheduledFor), sweptAt)]),
    );
    const earliest = live.reduce<DueTrigger<ScheduleTrigger> | undefined>(
      (first, item) => (!first || item.scheduledFor < first.scheduledFor ? item : first),
      undefined,
    );
    try {
      for (const item of off)
        await skip(
          tx,
          workflowId,
          revision,
          `${item.trigger.kind === 'once' ? onceKey(item) : `schedule:${item.due}:${item.trigger.id}`}:disabled`,
          { scheduledFor: item.scheduledFor },
          'trigger-disabled',
          firedBy([item.trigger.id]),
        );
      if (earliest) {
        const scheduledFor = earliest.scheduledFor,
          fired = firedBy(live.map(item => item.trigger.id)),
          key = live.length === 1 && earliest.trigger.kind === 'once' ? onceKey(earliest) : `schedule:${earliest.due}`;
        const overlapping =
          (
            await tx.client.query(
              `SELECT 1 FROM ${table(tx, 'tf_workflow_runs')} WHERE workflow_id=$1 AND ${agentLinked(tx) ? `(request_key LIKE 'schedule:%' OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflows')} WHERE id=$1 AND agent_id IS NOT NULL))` : `request_key LIKE 'schedule:%'`} AND status IN ('queued','running','waiting') AND ${notHeld(tx, table(tx, 'tf_workflow_runs'))} LIMIT 1`,
              [workflowId],
            )
          ).rowCount === 1;
        const only = live.length === 1 ? missed.get(earliest.trigger.id) : null;
        if (overlapping) {
          await requireSponsor(tx, workflowId);
          await skip(
            tx,
            workflowId,
            revision,
            key,
            only ? { ...only, scheduledFor, missedCount: only.missedCount + 1 } : { scheduledFor },
            'previous-run-unfinished',
            fired,
          );
        } else await admit(tx, workflowId, key, { scheduledFor }, null, fired);
        for (const item of live) {
          const count = missed.get(item.trigger.id);
          if (count && !(overlapping && live.length === 1))
            await skip(
              tx,
              workflowId,
              revision,
              `${key}:missed:${item.trigger.id}`,
              count,
              'missed-occurrences-coalesced',
              firedBy([item.trigger.id]),
            );
        }
        if (!overlapping) await requireSponsor(tx, workflowId);
      }
    } catch (error) {
      if (error instanceof AccessDenied) {
        await disableAutomatically(tx, workflowId, 'workflow.disable.sponsor-access-lost');
        return 'disabled';
      }
      if (error instanceof WorkflowLimitReached) return error.scope === 'workspace' ? 'workspace-limit' : 'limited';
      throw error;
    }
    for (const item of due) {
      const { trigger } = item;
      const anchor =
        trigger.kind === 'interval' ? new Date(missed.get(trigger.id)?.missedThrough ?? item.scheduledFor) : sweptAt;
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_triggers')} SET next_run_at=$3,once_fired_at=CASE WHEN $4::timestamptz IS NULL THEN once_fired_at ELSE $4::timestamptz END WHERE workflow_id=$1 AND trigger_id=$2`,
        [
          workflowId,
          trigger.id,
          trigger.kind === 'once' ? null : nextOccurrence(trigger, anchor),
          trigger.kind === 'once' ? new Date(trigger.at).toISOString() : null,
        ],
      );
    }
    return 'fired';
  }
  async function isolated<T>(
    tx: WorkflowTransaction,
    workflowId: string,
    work: () => Promise<T>,
  ): Promise<T | 'failed'> {
    await tx.client.query('SAVEPOINT due_workflow');
    try {
      const result = await work();
      await tx.client.query('RELEASE SAVEPOINT due_workflow');
      return result;
    } catch (error) {
      try {
        await tx.client.query('ROLLBACK TO SAVEPOINT due_workflow');
      } catch {
        throw error;
      }
      await tx.client.query('RELEASE SAVEPOINT due_workflow');
      await auditWorkflow(tx, 'system:workflow-sweep', 'workflow.sweep-failed', workflowId);
      return 'failed';
    }
  }
  function dueQueries(tx: WorkflowTransaction) {
    const belowRunLimits = `w.sponsor_membership_id NOT IN (SELECT r.membership_id FROM ${table(tx, 'tf_workflow_runs')} r WHERE r.status IN ('queued','running','waiting') AND ${notHeld(tx, 'r')} AND r.membership_id IS NOT NULL AND NOT ${parked(tx, 'r')} GROUP BY r.membership_id HAVING count(*)>=${workflowLimits.member})
      AND w.id NOT IN (SELECT r.workflow_id FROM ${table(tx, 'tf_workflow_runs')} r WHERE r.status IN ('queued','running','waiting') AND ${notHeld(tx, 'r')} AND r.sponsorship_id IS NOT NULL GROUP BY r.workflow_id HAVING count(*) FILTER (WHERE NOT ${parked(tx, 'r')})>=${workflowLimits.workflow} OR count(*) FILTER (WHERE ${parked(tx, 'r')})>=${workflowLimits.parked})
      AND w.id NOT IN (SELECT e.subject_id FROM ${table(tx, 'tf_audit_events')} e WHERE e.operation='workflow.sweep-failed' AND e.created_at>clock_timestamp()-interval '${failedSweepRetry}')`;
    return {
      events: `FROM ${table(tx, 'tf_provider_events')} e JOIN ${table(tx, 'tf_workflows')} w ON w.id=e.workflow_id AND w.active_revision=e.revision JOIN ${table(tx, 'tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=e.revision WHERE w.enabled AND NOT e.admitted AND ${belowRunLimits}`,
      schedules: `FROM (SELECT t.workflow_id,min(t.next_run_at) AS first FROM ${table(tx, 'tf_workflow_triggers')} t WHERE t.next_run_at<=$1::timestamptz AND NOT (t.kind IN ('once','interval','cron') AND ${settling(tx, 't.workflow_id')}) GROUP BY t.workflow_id) d JOIN ${table(tx, 'tf_workflows')} w ON w.id=d.workflow_id JOIN ${table(tx, 'tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.active_revision WHERE w.enabled AND ${belowRunLimits}`,
    };
  }
  async function dispatchable(tx: WorkflowTransaction, workspaceId: string) {
    const rows = (
      await tx.client.query(
        `SELECT r.id FROM ${table(tx, 'tf_workflow_runs')} r WHERE r.status IN ('queued','running','waiting') AND ${notHeld(tx, 'r')} ORDER BY ${parked(tx, 'r')},r.dispatched_at NULLS FIRST,${recoveryInstalled(tx) ? 'COALESCE(r.resumed_from_at,r.created_at)' : 'r.created_at'},r.id LIMIT 20 FOR UPDATE OF r SKIP LOCKED`,
      )
    ).rows;
    const result = rows.map(row => workSchema.parse({ workspaceId, runId: row.id }));
    if (result.length)
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_runs')} SET dispatched_at=clock_timestamp() WHERE id=ANY($1::uuid[])`,
        [result.map(work => work.runId)],
      );
    return result;
  }
  async function due(workspaceId: string) {
    const quiet = await transaction(
      workspaceId,
      async tx => {
        if (await recovery.due(tx)) return null;
        const { events, schedules } = dueQueries(tx);
        const sweptAt = await databaseNow(tx);
        const row = (
          await tx.client.query(`SELECT EXISTS (SELECT 1 ${events}) OR EXISTS (SELECT 1 ${schedules}) AS due`, [
            sweptAt.toISOString(),
          ])
        ).rows[0];
        if (row?.due !== false) return null;
        await recovery.observe(tx, workspaceId);
        return dispatchable(tx, workspaceId);
      },
      'read',
    );
    if (quiet) return quiet;
    return wakeAfter(workspaceId, async (tx, woken) => {
      const dueWork = dueQueries(tx);
      await recovery.sweep(tx, woken, isolated);
      await recovery.observe(tx, workspaceId);
      const events = (
        await tx.client.query(
          `SELECT e.workflow_id,e.revision,e.trigger_id,e.fired_trigger_ids,e.event_key,e.payload,e.github_repository_id,r.definition,ARRAY(SELECT t.trigger_id FROM ${table(tx, 'tf_workflow_triggers')} t WHERE t.workflow_id=e.workflow_id AND t.enabled) AS enabled_ids ${dueWork.events} ORDER BY e.created_at,e.event_key LIMIT 20 FOR UPDATE OF e SKIP LOCKED`,
        )
      ).rows;
      const failed = new Set<string>();
      for (const event of events) {
        const workflowId = idSchema.parse(event.workflow_id);
        if (failed.has(workflowId)) continue;
        const outcome = await isolated(tx, workflowId, () => admitProviderEvent(tx, workflowId, event));
        if (typeof outcome === 'object' && outcome !== null) woken.add(outcome.resumed);
        if (outcome === 'failed') failed.add(workflowId);
        if (outcome === 'workspace-limit') break;
      }
      const sweptAt = await databaseNow(tx);
      const schedules = (
        await tx.client.query(
          `SELECT w.id,w.active_revision AS revision,r.definition ${dueWork.schedules} ORDER BY d.first,w.id LIMIT 20`,
          [sweptAt.toISOString()],
        )
      ).rows;
      for (const row of schedules) {
        const workflowId = idSchema.parse(row.id);
        if ((await isolated(tx, workflowId, () => fireWorkflow(tx, row, sweptAt))) === 'workspace-limit') break;
      }
      return dispatchable(tx, workspaceId);
    });
  }
  async function resumable(workspaceId: string) {
    return transaction(
      workspaceId,
      async tx => {
        const slack =
          tx.commonVersion >= 1
            ? `OR r.status='waiting' AND EXISTS (
        SELECT 1 FROM ${table(tx, 'tf_workflow_steps')} s
        JOIN ${table(tx, 'tf_workflow_revisions')} revision ON revision.workflow_id=r.workflow_id AND revision.id=r.revision
        LEFT JOIN ${table(tx, 'tf_slack_workflow_actions')} o ON o.run_id=s.run_id AND o.step_id=s.step_id
        LEFT JOIN ${table(tx, 'tf_slack_actions')} a ON a.id=o.id
        LEFT JOIN ${table(tx, 'tf_slack_action_effects')} e ON e.action_id=a.id
        LEFT JOIN ${table(tx, 'tf_slack_action_decisions')} d ON d.action_id=a.id
        LEFT JOIN ${table(tx, 'tf_slack_action_cards')} c ON c.action_id=a.id
        WHERE s.run_id=r.id AND s.status='waiting'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(revision.definition->'steps') step WHERE step->>'id'=s.step_id AND step->>'kind'='slack-message')
          AND (a.id IS NULL OR s.output->>'status'='preparing' OR d.action_id IS NOT NULL
            OR a.expires_at<=clock_timestamp() OR e.state<>'pending' AND e.next_attempt_at<=clock_timestamp()
            OR e.state='pending' AND (c.action_id IS NULL OR c.state='retry' AND c.next_attempt_at<=clock_timestamp()))
      )`
            : '';
        return (
          await tx.client.query(
            `SELECT r.id FROM ${table(tx, 'tf_workflow_runs')} r WHERE r.status='running' ${slack} ORDER BY r.created_at,r.id LIMIT 20`,
          )
        ).rows.map(row => workSchema.parse({ workspaceId, runId: row.id }));
      },
      'read',
    );
  }

  async function pollGmailTrigger(
    workspaceId: string,
    workflowId: string,
    triggerId: string,
    pollOptions: { cursor?: GmailPollCursor | null; limit?: number } = {},
  ): Promise<{
    polled: boolean;
    admitted: string[];
    deduplicated: number;
    cursor: GmailPollCursor | null;
  }> {
    workspaceId = idSchema.parse(workspaceId);
    workflowId = idSchema.parse(workflowId);
    triggerId = triggerIdSchema.parse(triggerId);
    if (!options.gmailAccess) throw new WorkflowConflict('gmail-trigger-unavailable');
    const gmailAccess = options.gmailAccess;

    const prepared = await transaction(
      workspaceId,
      async tx => {
        const row = (
          await tx.client.query(
            `SELECT w.enabled,w.active_revision AS revision,r.definition,t.enabled AS trigger_enabled
             FROM ${table(tx, 'tf_workflows')} w
             JOIN ${table(tx, 'tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.active_revision
             JOIN ${table(tx, 'tf_workflow_triggers')} t ON t.workflow_id=w.id AND t.trigger_id=$2
             WHERE w.id=$1`,
            [workflowId, triggerId],
          )
        ).rows[0];
        if (!row || !row.enabled || !row.trigger_enabled || !row.revision) return null;
        const revision = idSchema.parse(row.revision);
        const trigger = definitionSchema.parse(row.definition).triggers.find(item => item.id === triggerId);
        if (trigger?.kind !== 'gmail') return null;
        try {
          const sponsor = await requireSponsor(tx, workflowId, revision);
          const actor = await gmailActor(tx, sponsor.sponsor_membership_id);
          const verified = await gmailAccess.verifyAccess(tx, actor, trigger.integrationId);
          return { disabled: false as const, revision, trigger, sponsor, actor, accountEmail: verified.accountEmail };
        } catch (error) {
          if (error instanceof AccessDenied) return { disabled: true as const };
          throw error;
        }
      },
      'read',
    );
    if (!prepared) return { polled: false, admitted: [], deduplicated: 0, cursor: null };
    if (prepared.disabled) {
      await transaction(
        workspaceId,
        tx => disableAutomatically(tx, workflowId, 'workflow.disable.sponsor-access-lost'),
        'write',
      );
      return { polled: false, admitted: [], deduplicated: 0, cursor: null };
    }

    const stateKey = `${workspaceId}:${workflowId}:${triggerId}:${prepared.revision}`;
    const cursor =
      pollOptions.cursor !== undefined ? pollOptions.cursor : (gmailPollState.get(stateKey)?.cursor ?? null);

    const polled = await gmailAccess.withCredential(
      workspaceId,
      prepared.actor,
      prepared.trigger.integrationId,
      ({ accessToken, accountEmail, signal }) =>
        pollGmailMessages({
          accessToken,
          fetcher: gmailFetcher,
          trigger: prepared.trigger,
          accountEmail: accountEmail || prepared.accountEmail,
          cursor,
          limit: pollOptions.limit,
          signal,
        }),
    );

    const admitted: string[] = [];
    let deduplicated = 0;

    if (polled.events.length > 0) {
      await wakeAfter(workspaceId, async (tx, woken) => {
        const live = (
          await tx.client.query(
            `SELECT 1 FROM ${table(tx, 'tf_workflows')} w
             JOIN ${table(tx, 'tf_workflow_triggers')} t ON t.workflow_id=w.id AND t.trigger_id=$3
             WHERE w.id=$1 AND w.enabled AND w.active_revision=$2 AND t.enabled`,
            [workflowId, prepared.revision, triggerId],
          )
        ).rowCount;
        if (live !== 1) return;
        try {
          const sponsor = await requireSponsor(tx, workflowId, prepared.revision);
          if (sponsor.sponsorship_id !== prepared.sponsor.sponsorship_id) return;
          for (const item of polled.events) {
            const key = `gmail:${prepared.revision}:${triggerId}:${item.externalId}`;
            const result = await admit(
              tx,
              workflowId,
              key,
              payloadSchema.parse(item.payload),
              null,
              firedBy([triggerId]),
              gmailReplayIdentity,
            );
            if (result.replayed) {
              deduplicated++;
            } else {
              admitted.push(result.runId);
              woken.add(result.runId);
            }
          }
        } catch (error) {
          if (error instanceof AccessDenied) {
            await disableAutomatically(tx, workflowId, 'workflow.disable.sponsor-access-lost');
            return;
          }
          if (error instanceof WorkflowLimitReached) return;
          throw error;
        }
      });
    }

    gmailPollState.set(stateKey, {
      cursor: polled.nextCursor,
      nextPollAt: Date.now() + prepared.trigger.minutes * 60_000,
    });

    return { polled: true, admitted, deduplicated, cursor: polled.nextCursor };
  }

  async function pollGmailTriggers(workspaceId: string): Promise<{
    polled: number;
    admitted: string[];
    deduplicated: number;
  }> {
    workspaceId = idSchema.parse(workspaceId);
    if (!options.gmailAccess) return { polled: 0, admitted: [], deduplicated: 0 };

    const targets = await transaction(
      workspaceId,
      async tx => {
        const rows = (
          await tx.client.query(
            `SELECT w.id AS workflow_id,w.active_revision AS revision,r.definition,
                    ARRAY(SELECT t.trigger_id FROM ${table(tx, 'tf_workflow_triggers')} t WHERE t.workflow_id=w.id AND t.enabled) AS enabled_ids
             FROM ${table(tx, 'tf_workflows')} w
             JOIN ${table(tx, 'tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.active_revision
             WHERE w.enabled AND EXISTS (
               SELECT 1 FROM jsonb_array_elements(r.definition->'triggers') tr WHERE tr->>'kind'='gmail'
             )
             ORDER BY w.id LIMIT 100`,
          )
        ).rows;
        const found: Array<{ workflowId: string; revision: string; triggerId: string }> = [];
        for (const row of rows) {
          const workflowId = idSchema.parse(row.workflow_id);
          const revision = idSchema.parse(row.revision);
          const enabledIds = new Set(z.array(z.string()).parse(row.enabled_ids));
          const definition = definitionSchema.parse(row.definition);
          for (const trigger of definition.triggers) {
            if (trigger.kind === 'gmail' && enabledIds.has(trigger.id)) {
              found.push({ workflowId, revision, triggerId: trigger.id });
            }
          }
        }
        return found;
      },
      'read',
    );

    let polled = 0;
    let deduplicated = 0;
    const admitted: string[] = [];
    const now = Date.now();
    for (const target of targets) {
      const stateKey = `${workspaceId}:${target.workflowId}:${target.triggerId}:${target.revision}`;
      const existing = gmailPollState.get(stateKey);
      if (existing && existing.nextPollAt > now) continue;
      const result = await pollGmailTrigger(workspaceId, target.workflowId, target.triggerId);
      if (result.polled) {
        polled++;
        admitted.push(...result.admitted);
        deduplicated += result.deduplicated;
      }
    }
    return { polled, admitted, deduplicated };
  }

  return {
    event,
    due,
    resumable,
    pollGmailTrigger,
    pollGmailTriggers,
  };
}
