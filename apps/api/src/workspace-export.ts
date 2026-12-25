import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { FileBytes } from '@tulipfarm/files';
import { z } from 'zod';
import { AccessDenied, currentMember, lockAndResolveHuman, WorkspaceMembershipDenied } from '@tulipfarm/access';
import { qualified, StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import { errorAttributes } from '@tulipfarm/observability';
import { authConfig, type registerAuth } from './auth.ts';
import { authenticateRoutes } from './authenticated-routes.ts';
import { backgroundSweep, readyWorkspaces } from './background-sweep.ts';
import { requireAuditReader } from './workspace-audit.ts';
import {
  auditMargin,
  compatibility,
  snapshot,
  type ExportSources,
  type ExportTransaction,
} from './workspace-snapshot.ts';
import { jobs, exportParts } from './workspace-export-parts.ts';
import { workspaceZip } from './workspace-zip.ts';

const summary = `id,status,progress,include_audit AS "includeAudit",expires_at AS "expiresAt"`;
const cutoff = `to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const input = z.strictObject({ includeAudit: z.boolean().default(false) });
const exportJob = z.object({
  id: z.uuid(),
  status: z.enum(['queued', 'building', 'ready', 'failed']),
  progress: z.int(),
  includeAudit: z.boolean(),
  expiresAt: z.iso.datetime(),
});
const json = (value: z.ZodType) => z.toJSONSchema(value, { target: 'draft-7' });
const error = json(z.object({ error: z.string() }));
const errors = { 401: error, 404: error, 503: error };
const archive = { type: 'string', format: 'binary' };
const params = z.object({ workspaceId: z.uuid(), id: z.uuid().optional() });

async function authorize(tx: ExportTransaction, user: string, includeAudit = false, membership?: string) {
  const actor = await lockAndResolveHuman(tx, user, 'read');
  if ((membership && membership !== actor.membershipId) || (await currentMember(tx, actor)).role !== 'admin')
    throw new AccessDenied();
  if (includeAudit) await requireAuditReader(tx, actor);
  return actor;
}

async function receipt(tx: ExportTransaction, membership: string, id: string, action: string) {
  const event = randomUUID();
  const operation = `audit.workspace-export.${action}`;
  await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_audit_events')}(id,actor_id,operation,subject_id) VALUES ($1,$2,$3,$4)`,
    [event, membership, operation, id],
  );
  if (
    !(
      await tx.client.query(
        `SELECT 1 FROM ${qualified(tx.schema, 'tf_audit_history')} WHERE correlation_id=$1 AND target_id=$2 AND action=$3 AND actor_id=$4`,
        [event, id, operation, membership],
      )
    ).rowCount
  )
    throw new Error('Export receipt unavailable');
}

export function createWorkspaceExports(sources: ExportSources & { archives: FileBytes | null }) {
  const transact = <T>(workspace: string, work: (tx: ExportTransaction) => Promise<T>) =>
    sources.runtime.transaction(workspace, compatibility, work);
  function storage(workspace: string) {
    if (!sources.archives) throw new Error('Export storage unavailable');
    return exportParts(workspace, sources.archives, fn => transact(workspace, fn));
  }
  async function start(workspace: string, user: string, includeAudit: boolean) {
    return transact(workspace, async tx => {
      const actor = await authorize(tx, user, includeAudit);
      if (!sources.archives) throw new Error('Export storage unavailable');
      const {
        rows: [job],
      } = await tx.client.query(
        `INSERT INTO ${jobs(tx)}(membership_id,include_audit) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING ${summary}`,
        [actor.membershipId, includeAudit],
      );
      if (!job) return null;
      await receipt(tx, actor.membershipId, job.id, 'request');
      return job;
    });
  }
  async function latest(workspace: string, user: string) {
    return transact(workspace, async tx => {
      const actor = await authorize(tx, user);
      const {
        rows: [job],
      } = await tx.client.query(
        `SELECT ${summary} FROM ${jobs(tx)} WHERE membership_id=$1 AND expires_at>clock_timestamp() ORDER BY created_at DESC LIMIT 1`,
        [actor.membershipId],
      );
      return { latest: job ?? null };
    });
  }
  async function run(workspace: string) {
    if (!sources.archives) return;
    const store = storage(workspace);
    const lease = randomUUID();
    await transact(workspace, async tx => {
      await tx.client.query(`DELETE FROM ${jobs(tx)} WHERE expires_at<=clock_timestamp()`);
    });
    await store.purge();
    const job = await transact(workspace, async tx => {
      return (
        await tx.client.query(
          `UPDATE ${jobs(tx)} SET status='building',lease=$1,heartbeat=clock_timestamp(),progress=5
        WHERE id=(SELECT id FROM ${jobs(tx)} WHERE status='queued' OR (status='building' AND heartbeat<now()-interval '10 minutes')
          ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id,membership_id,include_audit,${cutoff} AS cutoff,(SELECT user_id FROM ${qualified(tx.schema, 'tf_memberships')} m WHERE m.id=membership_id) AS user_id`,
          [lease],
        )
      ).rows[0];
    });
    if (!job) return;
    try {
      const actor = await transact(workspace, tx => authorize(tx, job.user_id, job.include_audit, job.membership_id));
      const update = async (value: number) =>
        transact(workspace, async tx => {
          if (
            !(
              await tx.client.query(`UPDATE ${jobs(tx)} SET progress=$2,heartbeat=clock_timestamp() WHERE lease=$1`, [
                lease,
                value,
              ])
            ).rowCount
          )
            throw new AccessDenied();
        });
      const zip = workspaceZip((ordinal, data) => store.save(lease, ordinal, data));
      const fingerprint = await snapshot(sources, workspace, actor, job.include_audit ? job.cutoff : null, update, zip);
      const archive = await zip.finish();
      await transact(workspace, async tx => {
        await authorize(tx, job.user_id, job.include_audit, job.membership_id);
        if (
          !(
            await tx.client.query(
              `UPDATE ${jobs(tx)} SET status='ready',progress=100,stream_id=lease,archive_size=$2,fingerprint=$3,archive_digest=$4,lease=NULL,
              expires_at=least(clock_timestamp()+interval '24 hours',CASE WHEN include_audit THEN created_at+${auditMargin} END)
          WHERE lease=$1 AND expires_at>clock_timestamp()`,
              [lease, archive.size, fingerprint, archive.sha256],
            )
          ).rowCount
        )
          throw new AccessDenied();
        await receipt(tx, job.membership_id, job.id, 'ready');
      });
    } catch (error) {
      await transact(workspace, async tx => {
        if (
          (await tx.client.query(`UPDATE ${jobs(tx)} SET status='failed',lease=NULL WHERE lease=$1`, [lease])).rowCount
        )
          await receipt(tx, job.membership_id, job.id, 'failed');
      });
      throw error;
    }
  }
  async function download(workspace: string, user: string, id: string, head = false) {
    const { actor, job } = await transact(workspace, async tx => {
      const actor = await authorize(tx, user);
      const {
        rows: [job],
      } = await tx.client.query(
        `SELECT include_audit,fingerprint,stream_id,archive_size,archive_digest,${cutoff} AS cutoff FROM ${jobs(tx)}
        WHERE id=$1 AND membership_id=$2 AND status='ready' AND expires_at>clock_timestamp()`,
        [id, actor.membershipId],
      );
      if (!job) throw new AccessDenied();
      if (job.include_audit) await requireAuditReader(tx, actor);
      return { actor, job };
    });
    const current = await snapshot(sources, workspace, actor, job.include_audit ? job.cutoff : null);
    const selected = `id=$1 AND membership_id=$2 AND status='ready' AND fingerprint=$3 AND stream_id=$4 AND expires_at>clock_timestamp()`;
    const values = [id, actor.membershipId, job.fingerprint, job.stream_id];
    async function confirm(invalid: boolean) {
      return transact(workspace, async tx => {
        await authorize(tx, user, job.include_audit, actor.membershipId);
        await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `workspace-export:${workspace}:${id}`,
        ]);
        if (invalid) {
          const changed = await tx.client.query(
            `UPDATE ${jobs(tx)} SET status='failed',progress=0,stream_id=NULL,archive_size=NULL,archive_digest=NULL,fingerprint=NULL WHERE ${selected}`,
            values,
          );
          if (changed.rowCount) await receipt(tx, actor.membershipId, id, 'invalidated');
          return;
        }
        if (!(await tx.client.query(`SELECT 1 FROM ${jobs(tx)} WHERE ${selected}`, values)).rowCount)
          throw new AccessDenied();
        if (!head) await receipt(tx, actor.membershipId, id, 'download');
      });
    }
    async function invalidate(): Promise<never> {
      await confirm(true);
      throw new AccessDenied();
    }
    if (job.fingerprint !== current) return invalidate();
    const size = Number(job.archive_size);
    const body = await storage(workspace).open(job.stream_id, size, job.archive_digest, invalidate);
    try {
      await confirm(false);
      if (head) body.destroy();
      return { body, size };
    } catch (error) {
      body.destroy();
      throw error;
    }
  }
  return { start, latest, run, download };
}

type Service = ReturnType<typeof createWorkspaceExports>;
export function registerWorkspaceExportSweep(app: FastifyInstance, pool: Pool, service: Service) {
  let after: string | null = null;
  backgroundSweep(
    app,
    async stopped => {
      const rows = await readyWorkspaces(pool, after, 20);
      for (const row of rows) {
        if (stopped()) return;
        try {
          await service.run(row.workspace_id);
        } catch (error) {
          app.log.error(errorAttributes(error), 'Workspace export sweep failed');
        }
      }
      after = rows.length === 20 ? (rows.at(-1)?.workspace_id ?? null) : null;
    },
    'Workspace export discovery will retry',
    'workspace-export',
  );
}

export function registerWorkspaceExports(
  app: FastifyInstance,
  { service, auth }: { service: Service; auth: ReturnType<typeof registerAuth>['auth'] },
) {
  app.register(async routes => {
    const user = authenticateRoutes(routes, auth, { origin: () => authConfig().webOrigin });
    for (const [method, path, operationId, response] of [
      ['POST', '', 'requestWorkspaceExportV1', { 202: json(exportJob), 400: error, 403: error, 409: error }],
      ['GET', '', 'latestWorkspaceExportV1', { 200: json(z.object({ latest: exportJob.nullable() })) }],
      ['GET', '/:id/download', 'downloadWorkspaceExportV1', { 200: archive }],
      ['HEAD', '/:id/download', 'checkWorkspaceExportV1', { 200: archive }],
    ] as const) {
      routes.route({
        method,
        exposeHeadRoute: false,
        url: `/workspaces/:workspaceId/exports${path}`,
        schema: {
          operationId,
          tags: ['Workspace settings'],
          params: json(path ? params.required() : params.omit({ id: true })),
          response: { ...response, ...errors },
        },
        async handler(request, reply) {
          const { workspaceId, id } = params.parse(request.params);
          try {
            if (method === 'POST') {
              const parsed = input.safeParse(request.body ?? {});
              if (!parsed.success) return reply.code(400).send({ error: 'invalid-export' });
              const job = await service.start(workspaceId, user(request), parsed.data.includeAudit);
              if (!job) return reply.code(409).send({ error: 'export-active' });
              return reply.code(202).send(job);
            }
            if (!id) return await service.latest(workspaceId, user(request));
            const { body, size } = await service.download(workspaceId, user(request), id, method === 'HEAD');
            return reply
              .header('Content-Length', size)
              .header('Content-Disposition', `attachment; filename="workspace-${id}.zip"`)
              .header('X-Content-Type-Options', 'nosniff')
              .type('application/zip')
              .send(method === 'HEAD' ? undefined : body);
          } catch (error) {
            if (error instanceof AccessDenied || error instanceof WorkspaceMembershipDenied)
              return reply.code(404).send({ error: 'not-found' });
            if (!(error instanceof StorageUnavailableError))
              app.log.error(errorAttributes(error), 'Workspace export unavailable');
            return reply.code(503).send({ error: 'export-unavailable' });
          }
        },
      });
    }
  });
}
