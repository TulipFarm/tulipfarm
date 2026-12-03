import {
  appLimits,
  defaultServerSize,
  type AppFailure,
  type AppId,
  type AppOperationId,
  type AppReleaseId,
  type AppServerSize,
} from '@tulipfarm/apps';
import {
  failDraftHost,
  failOperation,
  markOperationStaging,
  markReleaseStaged,
  readApp,
  readAppRuntime,
  readBuild,
  readDraftHost,
  readOperation,
  readRelease,
  readRuntimeTarget,
  recordAppEndpoint,
  recordAppEndpointTarget,
  recordDraftHost,
  recordRuntimeCandidate,
  stopDraftHost,
  expireDraftHostStarts,
  draftHostStartMinutes,
  supersedeOperation,
  switchRelease,
  type AppOperationEnd,
  type AppTransaction,
} from '@tulipfarm/apps/store';
import {
  AppHostConflictError,
  AppHostUnavailableError,
  unavailableAppHost,
  type AppServerBuildOutput,
} from '@tulipfarm/extensions';
import { recordAppReconcileRepair } from '@tulipfarm/observability';
import { escapeIdentifier } from 'pg';
import { collect, heartbeating, releaseUnretained, serverOutputKey, type AppWork } from './app-activities.ts';

export const SERVER_DRAIN_S = 30;
export const SERVER_PROVISION_MS = 5 * 60_000;
export const SERVER_SWITCH_MS = 120_000;
const SERVER_REMOVE_MS = 60_000;
export const SERVER_RECONCILE_BATCH = 50;
export const DRAFT_HOST_IDLE_RETIRE_MS = 24 * 60 * 60_000;
export const SERVER_ARTIFACT_GRACE_MS = 60 * 60_000;

type OperationInput = { readonly workspaceId: string; readonly operationId: string };

export type AppServerTarget = {
  readonly appId: string;
  readonly releaseId: string;
  readonly size: AppServerSize;
  readonly output: AppServerBuildOutput;
};

type DraftInput = { readonly workspaceId: string; readonly appId: string; readonly generation: number };

const lostStart = 'The app server did not start in time. Try again.';

export type DraftHostTarget = {
  readonly buildId: string;
  readonly size: AppServerSize;
  readonly output: AppServerBuildOutput;
};

const hostless = 'This server cannot run apps that start their own server';
const failure = (code: AppFailure['code'], message: string, retryable: boolean): AppFailure => ({
  code,
  message,
  retryable,
});
const table = (tx: AppTransaction, name: string) => `${escapeIdentifier(tx.schema)}.${escapeIdentifier(name)}`;
const ended = (end: AppOperationEnd) => ({ status: end.operation.status, retiredHostRef: end.retiredHostRef });

async function within<T>(ms: number, signal: AbortSignal, call: (signal: AbortSignal) => Promise<T>) {
  const deadline = AbortSignal.timeout(ms);
  try {
    return { ok: true as const, value: await call(AbortSignal.any([signal, deadline])) };
  } catch (error) {
    if (deadline.aborted && !signal.aborted) return { ok: false as const };
    throw error;
  }
}

export function createAppServerActivities(work: AppWork) {
  const { transact, host, objects, platform } = work;

  async function recordOwners(workspaceId: string, appIds: readonly string[]) {
    await platform.query(
      `INSERT INTO app.app_server_owners (app_id, workspace_id) SELECT unnest($1::uuid[]), $2
       ON CONFLICT (app_id) DO NOTHING`,
      [appIds, workspaceId],
    );
  }

  async function fail(input: OperationInput, reason: AppFailure) {
    return ended(
      await transact(input.workspaceId, tx => failOperation(tx, input.operationId as AppOperationId, reason)),
    );
  }

  async function failDraft(input: DraftInput, reason: AppFailure) {
    return transact(input.workspaceId, tx => failDraftHost(tx, input.appId as AppId, input.generation, reason));
  }

  async function serverOutput(buildId: string) {
    const object = await objects.get(serverOutputKey(buildId), new AbortController().signal);
    if (!object) throw new Error(`Missing the server output of build ${buildId}`);
    return JSON.parse((await collect(object.body, 64 * 1024))!.toString('utf8')) as AppServerBuildOutput;
  }

  async function switchEndpoint(
    workspaceId: string,
    appId: string,
    hostRef: string,
    expectedGeneration: number | undefined,
    signal: AbortSignal,
  ) {
    await transact(workspaceId, tx => recordAppEndpointTarget(tx, appId as AppId, hostRef));
    const switched = await within(SERVER_SWITCH_MS, signal, bounded =>
      host.switch({ appId, hostRef, drainS: SERVER_DRAIN_S, expectedGeneration }, bounded),
    );
    if (!switched.ok) return null;
    const endpoint = { hostRef, generation: switched.value.generation };
    await transact(workspaceId, tx => recordAppEndpoint(tx, appId as AppId, endpoint));
    return endpoint;
  }

  return {
    async prepareAppServer(input: OperationInput): Promise<AppServerTarget | null> {
      const id = input.operationId as AppOperationId;
      if (host === unavailableAppHost) {
        await fail(input, failure('host-unavailable', hostless, false));
        return null;
      }
      const target = await transact(input.workspaceId, async tx => {
        const operation = await readOperation(tx, id);
        if (!operation) throw new Error(`App operation ${id} not found`);
        if (operation.status !== 'admitted' && operation.status !== 'staging') return null;
        await markOperationStaging(tx, id);
        const { releaseId, size } = await readRuntimeTarget(tx, id);
        const release = (await readRelease(tx, releaseId))!;
        const build = (await readBuild(tx, release.buildId))!;
        if (build.recipe.kind !== 'server') throw new Error(`Release ${releaseId} does not run a server`);
        return { appId: operation.appId as string, releaseId: releaseId as string, size, buildId: build.id };
      });
      if (!target) return null;
      const output = await serverOutput(target.buildId);
      return { appId: target.appId, releaseId: target.releaseId, size: target.size, output };
    },

    async provisionAppServer(
      input: OperationInput & AppServerTarget,
    ): Promise<{ readonly ok: true; readonly hostRef: string } | { readonly ok: false }> {
      await recordOwners(input.workspaceId, [input.appId]);
      const provisioned = await heartbeating(signal =>
        within(SERVER_PROVISION_MS, signal, bounded =>
          host.provision(
            { appId: input.appId, releaseId: input.releaseId, size: input.size, output: input.output },
            bounded,
          ),
        ).catch(error => {
          if (error instanceof AppHostUnavailableError) return null;
          throw error;
        }),
      );
      if (provisioned === null) {
        await fail(input, failure('host-unavailable', hostless, false));
        return { ok: false };
      }
      if (!provisioned.ok) {
        await fail(input, failure('host-unavailable', 'The app server did not start in time. Try again.', true));
        return { ok: false };
      }
      await transact(input.workspaceId, tx => markReleaseStaged(tx, input.releaseId as AppReleaseId));
      return { ok: true, hostRef: provisioned.value.hostRef };
    },

    async recordAppServerCandidate(input: OperationInput & { readonly hostRef: string }) {
      return ended(
        await transact(input.workspaceId, tx =>
          recordRuntimeCandidate(tx, input.operationId as AppOperationId, input.hostRef),
        ),
      );
    },

    async switchAppServer(input: OperationInput & { readonly hostRef: string }) {
      const id = input.operationId as AppOperationId;
      const outcome = (end: { status: string; retiredHostRef: string | null }, appId: string, switched = false) => ({
        appId,
        status: end.status,
        switched,
        retiredHostRef: end.retiredHostRef,
      });
      const checked = await transact(input.workspaceId, async tx => {
        const operation = await readOperation(tx, id);
        if (!operation) throw new Error(`App operation ${id} not found`);
        if (operation.status !== 'admitted' && operation.status !== 'staging')
          return { ended: { status: operation.status, retiredHostRef: null }, appId: operation.appId as string };
        const app = (await readApp(tx, operation.appId))!;
        if (app.releaseGeneration !== operation.generation)
          return { ended: ended(await supersedeOperation(tx, id)), appId: operation.appId as string };
        const runtime = await readAppRuntime(tx, operation.appId);
        return { ended: null, appId: operation.appId as string, expected: runtime?.endpoint?.generation };
      });
      if (checked.ended) return outcome(checked.ended, checked.appId);
      const { appId } = checked;
      return heartbeating(async signal => {
        let moved: Awaited<ReturnType<typeof switchEndpoint>>;
        try {
          moved = await switchEndpoint(input.workspaceId, appId, input.hostRef, checked.expected, signal);
        } catch (error) {
          if (!(error instanceof AppHostConflictError)) throw error;
          const current = await transact(input.workspaceId, async tx => {
            const operation = (await readOperation(tx, id))!;
            const app = (await readApp(tx, operation.appId))!;
            if (operation.status !== 'admitted' && operation.status !== 'staging')
              return { status: operation.status, retiredHostRef: null };
            if (app.releaseGeneration === operation.generation) return true;
            return ended(await supersedeOperation(tx, id));
          });
          if (current !== true) return outcome(current, appId);
          moved = await switchEndpoint(input.workspaceId, appId, input.hostRef, undefined, signal);
        }
        if (!moved)
          return outcome(
            await fail(input, failure('host-unavailable', 'The app server was not ready in time. Try again.', true)),
            appId,
          );
        const result = await transact(input.workspaceId, async tx => {
          const switched = await switchRelease(tx, id);
          return { switched, live: (await readAppRuntime(tx, appId as AppId))?.hostRef ?? null };
        });
        const won = result.switched.edgeVersion !== null;
        if (!won && result.live && result.live !== input.hostRef)
          await switchEndpoint(input.workspaceId, appId, result.live, moved.generation, signal).catch(error => {
            if (!(error instanceof AppHostConflictError)) throw error;
          });
        return outcome(ended(result.switched), appId, won);
      });
    },

    async failAppServerOperation(input: OperationInput & { readonly message: string }) {
      return fail(input, failure('host-unavailable', input.message, true));
    },

    async prepareDraftHost(input: DraftInput): Promise<DraftHostTarget | null> {
      if (host === unavailableAppHost) {
        await failDraft(input, failure('host-unavailable', hostless, false));
        return null;
      }
      const appId = input.appId as AppId;
      const target = await transact(input.workspaceId, async tx => {
        const draft = await readDraftHost(tx, appId, true);
        if (draft?.generation !== input.generation || draft.state !== 'starting') return null;
        const app = await readApp(tx, appId);
        const stop =
          !app || app.archivedAt !== null || app.stops.disabledAt !== null
            ? failure('not-found', 'App not found', false)
            : app.stops.budgetPausedAt !== null
              ? failure('budget-exhausted', 'This app is paused until it has credits to run.', false)
              : await work.credits
                  .available(tx)
                  .then(available =>
                    available !== null && available <= 0n
                      ? failure('budget-exhausted', 'The workspace has no credits left to run this draft.', false)
                      : null,
                  );
        if (stop) {
          await failDraftHost(tx, appId, input.generation, stop);
          return null;
        }
        const size = (await readAppRuntime(tx, appId))?.size ?? defaultServerSize;
        return { buildId: draft.buildId as string, size };
      });
      if (!target) return null;
      await recordOwners(input.workspaceId, [input.appId]);
      return { ...target, output: await serverOutput(target.buildId) };
    },

    async provisionDraftHost(
      input: DraftInput & DraftHostTarget,
    ): Promise<{ readonly ok: true; readonly hostRef: string } | { readonly ok: false }> {
      const provisioned = await heartbeating(signal =>
        within(SERVER_PROVISION_MS, signal, bounded =>
          host.provision(
            {
              appId: input.appId,
              draftBuildId: input.buildId,
              draftGeneration: input.generation,
              size: input.size,
              output: input.output,
            },
            bounded,
          ),
        ).catch(error => {
          if (error instanceof AppHostUnavailableError) return null;
          throw error;
        }),
      );
      if (provisioned === null) {
        await failDraft(input, failure('host-unavailable', hostless, false));
        return { ok: false };
      }
      if (!provisioned.ok) {
        await failDraft(input, failure('host-unavailable', lostStart, true));
        return { ok: false };
      }
      return { ok: true, hostRef: provisioned.value.hostRef };
    },

    async recordDraftHost(input: DraftInput & { readonly hostRef: string }) {
      return transact(input.workspaceId, tx =>
        recordDraftHost(tx, input.appId as AppId, input.generation, input.hostRef),
      );
    },

    async failDraftHost(input: DraftInput & { readonly message: string }) {
      await failDraft(input, failure('host-unavailable', input.message, true));
    },

    async removeAppHost(input: { readonly appId: string; readonly hostRef: string }) {
      await heartbeating(async signal => {
        const removed = await within(SERVER_REMOVE_MS, signal, bounded => host.remove(input, bounded));
        if (!removed.ok) throw new Error(`Removing host ${input.hostRef} took too long`);
      });
    },

    async reconcileAppServers(signal: AbortSignal) {
      if (host === unavailableAppHost) return;
      const listed = new Map<string, string[]>();
      for await (const found of host.list(signal))
        listed.set(found.appId, [...(listed.get(found.appId) ?? []), found.hostRef]);
      let repairs = 0;
      let removals = 0;
      const failures: unknown[] = [];

      const { rows: orphaned } = await platform.query(
        `SELECT DISTINCT o.app_id::text AS app_id
         FROM (SELECT app_id, workspace_id FROM app.app_server_owners
               UNION ALL SELECT app_id, workspace_id FROM app.app_hostnames
               UNION ALL SELECT app_id, workspace_id FROM app.app_preview_hosts) o
         JOIN app.workspace_storage s ON s.workspace_id = o.workspace_id AND s.stage = 'unavailable'
         WHERE o.app_id::text = ANY($1::text[])`,
        [[...listed.keys()]],
      );
      for (const { app_id: appId } of orphaned as { app_id: string }[])
        for (const hostRef of listed.get(appId) ?? []) {
          if (removals >= SERVER_RECONCILE_BATCH) break;
          removals++;
          try {
            const done = await within(SERVER_REMOVE_MS, signal, bounded => host.remove({ appId, hostRef }, bounded));
            if (done.ok) recordAppReconcileRepair('host-removed');
          } catch (error) {
            failures.push(error);
          }
        }
      type Row = {
        id: string;
        host_ref: string | null;
        candidate_host_ref: string | null;
        endpoint_host_ref: string | null;
        busy: boolean;
        draft_host_ref: string | null;
        draft_starting: boolean;
        draft_retired: boolean;
      };
      const readServers = (tx: AppTransaction, appIds: readonly string[], only?: string) =>
        tx.client
          .query(
            `SELECT a.id, r.host_ref, r.candidate_host_ref, r.endpoint_host_ref,
               EXISTS (SELECT 1 FROM ${table(tx, 'tf_app_operations')} o
                       WHERE o.app_id = a.id AND o.status IN ('admitted', 'staging')) AS busy,
               h.host_ref AS draft_host_ref,
               COALESCE(h.state = 'starting'
                 AND h.updated_at > clock_timestamp() - make_interval(mins => $3), false) AS draft_starting,
               COALESCE(h.state = 'ready' AND (
                 h.opened_at <= clock_timestamp() - make_interval(secs => $2::double precision / 1000)
                 OR h.build_id IS DISTINCT FROM head.id
                 OR head.id = (SELECT l.build_id FROM ${table(tx, 'tf_app_releases')} l WHERE l.id = a.live_release_id)
                 OR a.archived_at IS NOT NULL OR a.disabled_at IS NOT NULL), false) AS draft_retired
             FROM ${table(tx, 'tf_apps')} a LEFT JOIN ${table(tx, 'tf_app_runtimes')} r ON r.app_id = a.id
             LEFT JOIN ${table(tx, 'tf_app_draft_hosts')} h ON h.app_id = a.id
             LEFT JOIN LATERAL (SELECT b.id FROM ${table(tx, 'tf_app_drafts')} d
                                JOIN ${table(tx, 'tf_app_builds')} b ON b.app_id = d.app_id AND b.commit = d.head_commit
                                WHERE d.app_id = a.id ORDER BY b.created_at DESC LIMIT 1) head ON true
             WHERE ${
               only
                 ? 'a.id = $1 FOR UPDATE OF a'
                 : `r.app_id IS NOT NULL OR h.state IN ('starting', 'ready') OR a.id::text = ANY($1::text[])`
             }`,
            [only ?? appIds, DRAFT_HOST_IDLE_RETIRE_MS, draftHostStartMinutes],
          )
          .then(result => result.rows as Row[]);

      for await (const workspaceId of work.workspaces()) {
        signal.throwIfAborted();
        if (repairs >= SERVER_RECONCILE_BATCH && removals >= SERVER_RECONCILE_BATCH) break;
        try {
          const servers = await transact(workspaceId, async tx => {
            await expireDraftHostStarts(tx, failure('host-unavailable', lostStart, true));
            return readServers(tx, [...listed.keys()]);
          });
          await recordOwners(
            workspaceId,
            servers.map(app => app.id),
          );
          for (const app of servers) {
            const retired = app.draft_retired && removals < SERVER_RECONCILE_BATCH ? app.draft_host_ref : null;
            if (retired) {
              removals++;
              const removed = await transact(workspaceId, async tx => {
                const [now] = await readServers(tx, [], app.id);
                if (!now?.draft_retired || now.draft_host_ref !== retired) return false;
                await stopDraftHost(tx, app.id as AppId, retired);
                const done = await within(SERVER_REMOVE_MS, signal, bounded =>
                  host.remove({ appId: app.id, hostRef: retired }, bounded),
                );
                return done.ok;
              });
              if (removed) recordAppReconcileRepair('host-removed');
            }
            if (app.busy) continue;
            if (app.host_ref && app.endpoint_host_ref !== app.host_ref && repairs < SERVER_RECONCILE_BATCH) {
              repairs++;
              const moved = await transact(workspaceId, async tx => {
                const [now] = await readServers(tx, [], app.id);
                if (!now?.host_ref || now.busy || now.endpoint_host_ref === now.host_ref) return false;
                const hostRef = now.host_ref;
                const switched = await within(SERVER_SWITCH_MS, signal, bounded =>
                  host.switch({ appId: app.id, hostRef, drainS: SERVER_DRAIN_S }, bounded),
                );
                if (!switched.ok) return false;
                await recordAppEndpoint(tx, app.id as AppId, { hostRef, generation: switched.value.generation });
                return true;
              });
              if (moved) recordAppReconcileRepair('endpoint-switched');
            }
            if (app.draft_starting) continue;
            const kept = (now: Row, hostRef: string) =>
              hostRef === now.host_ref || hostRef === now.candidate_host_ref || hostRef === now.draft_host_ref;
            for (const hostRef of listed.get(app.id) ?? []) {
              if (removals >= SERVER_RECONCILE_BATCH) break;
              if (kept(app, hostRef)) continue;
              removals++;
              const removed = await transact(workspaceId, async tx => {
                const [now] = await readServers(tx, [], app.id);
                if (!now || now.busy || now.draft_starting || kept(now, hostRef)) return false;
                const done = await within(SERVER_REMOVE_MS, signal, bounded =>
                  host.remove({ appId: app.id, hostRef }, bounded),
                );
                return done.ok;
              });
              if (removed) recordAppReconcileRepair('host-removed');
            }
          }
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length) throw new AggregateError(failures, 'App server reconcile failed');
    },

    async sweepServerArtifacts(signal: AbortSignal, now = Date.now()) {
      const builder = work.builder;
      if (!builder?.discardServerArtifacts) return;
      const keep = new Set<string>();
      const failures: unknown[] = [];
      let releases = 0;
      for await (const workspaceId of work.workspaces()) {
        signal.throwIfAborted();
        try {
          const kept = await transact(workspaceId, async tx => {
            const builds = table(tx, 'tf_app_builds');
            const releaseTable = table(tx, 'tf_app_releases');
            const operations = table(tx, 'tf_app_operations');
            const server = `b.recipe->>'kind' = 'server'`;
            const { rows: staged } = await tx.client.query(
              `SELECT r.id FROM ${releaseTable} r JOIN ${builds} b ON b.id = r.build_id
               WHERE r.staged_at IS NOT NULL AND ${server} ORDER BY r.id FOR UPDATE OF r`,
            );
            const discarded = await tx.client.query(
              `UPDATE ${releaseTable} r SET staged_at = NULL FROM ${table(tx, 'tf_apps')} a
               WHERE a.id = r.app_id AND r.id = ANY($1::uuid[]) AND ${releaseUnretained(tx, '$2')}`,
              [(staged as { id: string }[]).map(row => row.id), appLimits.retainedReleases],
            );
            releases += discarded.rowCount ?? 0;
            const { rows: held } = await tx.client.query(
              `SELECT b.id FROM ${builds} b
               WHERE ${server} AND b.status = 'succeeded' AND b.manifest_key IS NOT NULL ORDER BY b.id FOR UPDATE`,
            );
            await tx.client.query(
              `UPDATE ${builds} b SET manifest_key = NULL
               WHERE b.id = ANY($1::text[]) AND b.finished_at <= clock_timestamp() - interval '1 hour'
                 AND NOT EXISTS (
                   SELECT 1 FROM ${releaseTable} r JOIN ${table(tx, 'tf_apps')} a ON a.id = r.app_id
                   WHERE r.build_id = b.id
                     AND (r.staged_at IS NOT NULL OR r.id = a.live_release_id
                          OR EXISTS (SELECT 1 FROM ${operations} o
                                     WHERE o.target_release_id = r.id AND o.status IN ('admitted', 'staging'))))
                 AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_app_drafts')} d
                                 WHERE d.app_id = b.app_id AND d.head_commit = b.commit)`,
              [(held as { id: string }[]).map(row => row.id)],
            );
            const { rows: kept } = await tx.client.query(
              `SELECT b.id FROM ${builds} b
               WHERE ${server} AND (b.status IN ('queued', 'running') OR b.manifest_key IS NOT NULL)`,
            );
            return (kept as { id: string }[]).map(row => row.id);
          });
          for (const id of kept) keep.add(id);
        } catch (error) {
          failures.push(error);
        }
      }
      if (releases) recordAppReconcileRepair('release-discarded', releases);
      if (failures.length) throw new AggregateError(failures, 'Server artifact sweep failed');
      const before = new Date(now - SERVER_ARTIFACT_GRACE_MS).toISOString();
      const { discarded } = await builder.discardServerArtifacts({ keep, before }, signal);
      if (discarded) recordAppReconcileRepair('server-output-discarded', discarded);
    },
  };
}

export type AppServerActivities = ReturnType<typeof createAppServerActivities>;
