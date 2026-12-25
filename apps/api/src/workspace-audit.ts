import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AccessDenied,
  currentMember,
  lockAndResolveHuman,
  WorkspaceMembershipDenied,
  type AuthorizationTransaction,
  type HumanActor,
} from '@tulipfarm/access';
import {
  auditDestinationFor,
  auditDestinationSchema,
  auditSigningKeysSchema,
  auditTestEndpoint,
  sealAuditSigningKeys,
} from '@tulipfarm/secrets';
import { commonCompatibility, qualified, StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import { authConfig, type registerAuth } from './auth.ts';
import { authenticateRoutes } from './authenticated-routes.ts';

const event = z.strictObject({
  id: z.uuid(),
  workspaceId: z.uuid(),
  actorId: z.string(),
  timestamp: z.string(),
  action: z.string(),
  targetId: z.uuid(),
  outcome: z.string(),
  correlationId: z.uuid(),
});
const settings = z.object({ activatedAt: z.string(), retentionDays: z.number(), auditors: z.array(z.uuid()) });
const page = z.object({
  activatedAt: z.string(),
  admin: z.boolean(),
  events: z.array(event),
  next: z.string().nullable(),
});
const success = z.object({ ok: z.boolean() });
const error = z.toJSONSchema(z.object({ error: z.string() }));
const confirmation = z.object({ revision: z.string(), days: z.number(), affected: z.number() });
const warning = z.object({ error: z.string(), affected: z.number(), confirmation });
const retention = z.strictObject({ days: z.int().min(1).max(3650), confirm: confirmation.optional() });
const params = z.object({ workspaceId: z.uuid() });
const secret = z.object({ secretId: z.uuid() });
const signing = auditDestinationSchema.extend(auditSigningKeysSchema.shape);
const cadence = z.enum(['hourly', 'daily']);
const configuration = z.strictObject({
  secretId: z.uuid(),
  cadence: cadence.optional(),
  includeRetained: z.boolean().optional(),
});
const delivery = z.object({
  testEndpoint: z.string().optional(),
  status: z.enum(['disabled', 'scheduled', 'retrying', 'delivered']),
  secretId: z.uuid().optional(),
  destination: auditDestinationSchema.optional(),
  cadence: cadence.optional(),
  activatedAt: z.string().optional(),
  nextAt: z.string().optional(),
  lastSuccess: z.string().nullable().optional(),
});
const validationSchema = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-7' });
const query = z.strictObject({
  q: z.string().min(1).max(128).optional(),
  outcome: z.string().min(1).max(128).optional(),
  action: z.string().min(1).max(128).optional(),
  actorId: z.string().min(1).max(128).optional(),
  before: z.string().max(100).optional(),
});
const cursor = z.tuple([z.iso.datetime(), z.uuid()]);
const routes = [
  ['GET', '', 'listAuditEventsV1', page],
  ['GET', '/export', 'exportAuditEventsV1', z.string()],
  ['GET', '/settings', 'getAuditSettingsV1', settings],
  ['PUT', '/auditors/:membershipId', 'grantWorkspaceAuditorV1', success],
  ['DELETE', '/auditors/:membershipId', 'revokeWorkspaceAuditorV1', success],
  ['PUT', '/retention', 'setAuditRetentionV1', success],
  ['POST', '/delivery-secrets', 'createAuditDeliverySecretV1', secret],
  [
    'GET',
    '/delivery-secrets',
    'listAuditDeliverySecretsV1',
    z.array(secret.extend({ destination: auditDestinationSchema })),
  ],
  ['DELETE', '/delivery-secrets/:secretId', 'revokeAuditDeliverySecretV1', success],
  ['GET', '/delivery', 'getAuditDeliveryV1', delivery],
  ['PUT', '/delivery', 'setAuditDeliveryV1', success],
  ['DELETE', '/delivery', 'disableAuditDeliveryV1', success],
] as const;

export async function requireAuditReader(tx: AuthorizationTransaction, actor: HumanActor, management = false) {
  const admin = (await currentMember(tx, actor)).role === 'admin';
  if (
    !admin &&
    (management ||
      !(
        await tx.client.query(`SELECT 1 FROM ${qualified(tx.schema, 'tf_auditors')} WHERE membership_id=$1`, [
          actor.membershipId,
        ])
      ).rowCount)
  )
    throw new AccessDenied();
  return admin;
}

export function registerWorkspaceAudit(
  app: FastifyInstance,
  dependencies: { runtime: WorkspaceRuntime; auth: ReturnType<typeof registerAuth>['auth']; env?: NodeJS.ProcessEnv },
) {
  app.register(async scope => {
    const user = authenticateRoutes(scope, dependencies.auth, { origin: () => authConfig().webOrigin });
    for (const [method, path, operationId, response] of routes) {
      const assignment = path.startsWith('/auditors/');
      const download = path === '/export';
      const management = path !== '' && !download;
      scope.route({
        method,
        url: `/workspaces/:workspaceId/audit${path}`,
        schema: {
          operationId,
          tags: ['Workspace settings'],
          params: validationSchema(
            assignment
              ? params.extend({ membershipId: z.uuid() })
              : path === '/delivery-secrets/:secretId'
                ? params.extend(secret.shape)
                : params,
          ),
          ...(path === '/delivery-secrets' && method === 'POST' && { body: validationSchema(signing) }),
          ...(path === '/delivery' && method === 'PUT' && { body: validationSchema(configuration) }),
          ...(!management && { querystring: validationSchema(query) }),
          ...(path === '/retention' && { body: validationSchema(retention) }),
          response: {
            200: z.toJSONSchema(response),
            400: error,
            401: error,
            403: error,
            404: error,
            409: z.toJSONSchema(warning),
            500: error,
            503: error,
          },
        },
        async handler(request, reply) {
          const { workspaceId } = params.parse(request.params);
          const filters = query.parse(request.query);
          const boundary = filters.before ? cursor.safeParse(filters.before.split(',')) : null;
          if (boundary && !boundary.success) return reply.code(400).send({ error: 'invalid-cursor' });
          try {
            const result = await dependencies.runtime.transaction(
              workspaceId,
              { ...commonCompatibility, minimum: 190 },
              async tx => {
                const actor = await lockAndResolveHuman(tx, user(request), method === 'GET' ? 'read' : 'write');
                const admin = await requireAuditReader(tx, actor, management);
                const table = (name: string) => qualified(tx.schema, name);
                const auditors = table('tf_auditors');
                const history = table('tf_audit_history');
                const policy = table('tf_audit_policy');
                if (path.startsWith('/delivery')) {
                  const env = dependencies.env ?? process.env;
                  const testEndpoint = auditTestEndpoint(env);
                  const allowed = auditDestinationFor(env);
                  const secrets = table('tf_audit_signing_secrets');
                  const schedule = table('tf_audit_delivery');
                  const record = async (operation: string, id: string) => {
                    await tx.client.query(
                      `INSERT INTO ${table('tf_audit_events')}(id,actor_id,operation,subject_id)
                    VALUES(gen_random_uuid(),$1,$2,$3)`,
                      [actor.membershipId, operation, id],
                    );
                    return { ok: true };
                  };
                  if (path === '/delivery-secrets') {
                    if (method === 'GET')
                      return (
                        await tx.client.query(
                          `SELECT id AS "secretId",destination FROM ${secrets} ORDER BY created_at,id`,
                        )
                      ).rows;
                    const parsed = allowed.extend(auditSigningKeysSchema.shape).safeParse(request.body);
                    if (!parsed.success) return { invalid: true };
                    const { accessKeyId, secretAccessKey, ...destination } = parsed.data;
                    const secretId = randomUUID();
                    const envelope = sealAuditSigningKeys(
                      { workspaceId, secretId, destination },
                      { accessKeyId, secretAccessKey },
                      env,
                    );
                    await tx.client.query(`INSERT INTO ${secrets}(id,destination,envelope) VALUES($1,$2,$3)`, [
                      secretId,
                      destination,
                      envelope,
                    ]);
                    await record('audit.delivery.secret.create', secretId);
                    return { secretId };
                  }
                  if (method === 'GET') {
                    const {
                      rows: [row],
                    } = await tx.client
                      .query(`SELECT d.secret_id,s.destination,d.cadence,d.activated_at,d.next_at,d.last_success,d.failures
                    FROM ${schedule} d JOIN ${secrets} s ON s.id=d.secret_id`);
                    return row
                      ? {
                          testEndpoint,
                          status: row.failures ? 'retrying' : row.last_success ? 'delivered' : 'scheduled',
                          secretId: row.secret_id,
                          destination: row.destination,
                          cadence: row.cadence,
                          activatedAt: row.activated_at.toISOString(),
                          nextAt: row.next_at.toISOString(),
                          lastSuccess: row.last_success?.toISOString() ?? null,
                        }
                      : { status: 'disabled', testEndpoint };
                  }
                  await tx.client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [
                    `audit.delivery:${workspaceId}`,
                  ]);
                  if (path === '/delivery-secrets/:secretId') {
                    const { secretId } = secret.parse(request.params);
                    if (!(await tx.client.query(`DELETE FROM ${secrets} WHERE id=$1`, [secretId])).rowCount)
                      throw new AccessDenied();
                    return record('audit.delivery.secret.revoke', secretId);
                  }
                  if (method === 'DELETE') {
                    await tx.client.query(`DELETE FROM ${schedule}`);
                    return record('audit.delivery.disable', workspaceId);
                  }
                  const {
                    secretId,
                    cadence: frequency = 'hourly',
                    includeRetained = false,
                  } = configuration.parse(request.body);
                  const {
                    rows: [selected],
                  } = await tx.client.query(
                    `SELECT s.destination,s.destination=current_secret.destination AS unchanged
                  FROM ${secrets} s LEFT JOIN ${schedule} d ON true LEFT JOIN ${secrets} current_secret ON current_secret.id=d.secret_id
                  WHERE s.id=$1`,
                    [secretId],
                  );
                  if (!selected) throw new AccessDenied();
                  const parsed = allowed.safeParse(selected.destination);
                  if (!parsed.success) return { invalid: true };
                  if (selected.unchanged) {
                    await tx.client.query(
                      `UPDATE ${schedule} SET secret_id=$1,cadence=$2,
                    start_snapshot=CASE WHEN $3 THEN NULL ELSE start_snapshot END,
                    next_at=least(next_at,now()+CASE WHEN $2='daily' THEN interval '24 hours' ELSE interval '1 hour' END),
                    lease=NULL`,
                      [secretId, frequency, includeRetained],
                    );
                  } else {
                    await tx.client.query(`DELETE FROM ${schedule}`);
                    await tx.client.query(
                      `INSERT INTO ${schedule}(id,secret_id,cadence,start_snapshot,next_at)
                    VALUES(1,$1,$2,CASE WHEN $3 THEN NULL ELSE pg_current_snapshot() END,
                    now()+CASE WHEN $4 THEN interval '0' WHEN $2='daily' THEN interval '24 hours' ELSE interval '1 hour' END)`,
                      [secretId, frequency, includeRetained, parsed.data.endpoint === testEndpoint],
                    );
                  }
                  return record(includeRetained ? 'audit.delivery.backfill' : 'audit.delivery.configure', secretId);
                }
                const setPolicy = async (target: string | null, assign: boolean | null, days: number | null) => {
                  const updated = await tx.client.query(
                    `SELECT ${table('tf_set_audit_policy')}($1,$2,$3,$4,$5) AS ok`,
                    [actor.userId, actor.membershipId, target, assign, days],
                  );
                  if (!updated.rows[0]?.ok) throw new AccessDenied();
                  return { ok: true };
                };
                if (assignment)
                  return setPolicy(
                    z.object({ membershipId: z.uuid() }).parse(request.params).membershipId,
                    method === 'PUT',
                    null,
                  );
                const state = (
                  await tx.client.query(`SELECT activated_at,retention_days,revision::text FROM ${policy} WHERE id=1`)
                ).rows[0];
                const activatedAt = state.activated_at.toISOString();
                if (path === '/settings')
                  return {
                    activatedAt,
                    retentionDays: state.retention_days,
                    auditors: (
                      await tx.client.query(`SELECT membership_id FROM ${auditors} ORDER BY membership_id`)
                    ).rows.map(row => row.membership_id),
                  };
                const visible = `occurred_at >= greatest(expired_before,now()-make_interval(days=>retention_days))`;
                if (path === '/retention') {
                  const { days, confirm } = retention.parse(request.body);
                  if (days < state.retention_days) {
                    const { affected } = (
                      await tx.client.query(
                        `SELECT count(*)::int AS affected FROM ${history} CROSS JOIN ${policy} WHERE ${visible} AND occurred_at < now()-make_interval(days=>$1)`,
                        [days],
                      )
                    ).rows[0];
                    if (
                      !confirm ||
                      confirm.revision !== state.revision ||
                      confirm.days !== days ||
                      confirm.affected !== affected
                    )
                      return {
                        error: 'confirm-shortening',
                        affected,
                        confirmation: { days, affected, revision: state.revision },
                      };
                  }
                  return setPolicy(null, null, days);
                }
                const limit = download ? 10000 : 100;
                const { rows } = await tx.client.query(
                  `SELECT h.id,actor_id AS "actorId",action,target_id AS "targetId",outcome,correlation_id AS "correlationId",
                 to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS timestamp
               FROM ${history} h CROSS JOIN ${policy} WHERE ${visible}
               AND ($1::text IS NULL OR action=$1) AND ($2::text IS NULL OR actor_id=$2)
               AND ($3::timestamptz IS NULL OR (occurred_at,h.id)<($3,$4::uuid))
               AND ($6::text IS NULL OR outcome=$6)
               AND ($7::text IS NULL OR strpos(lower(concat_ws(' ',h.id,actor_id,action,target_id,outcome,correlation_id)),lower($7))>0)
               ORDER BY occurred_at DESC,h.id DESC LIMIT $5`,
                  [
                    filters.action ?? null,
                    filters.actorId ?? null,
                    boundary?.data?.[0] ?? null,
                    boundary?.data?.[1] ?? null,
                    limit + 1,
                    filters.outcome ?? null,
                    filters.q ?? null,
                  ],
                );
                const events = rows.slice(0, limit).map(row => event.parse({ ...row, workspaceId }));
                const last = events.at(-1);
                const next = rows.length > limit && last ? `${last.timestamp},${last.id}` : null;
                if (download)
                  await tx.client.query(
                    `INSERT INTO ${table('tf_audit_events')}(id,actor_id,operation,subject_id) VALUES ($1,$2,'audit.export',$3)`,
                    [randomUUID(), actor.membershipId, workspaceId],
                  );
                return { admin, activatedAt, events, next };
              },
            );
            if ('invalid' in result) return reply.code(400).send({ error: 'invalid-destination' });
            if ('error' in result) return reply.code(409).send(result);
            if (download && 'events' in result) {
              if (result.next) {
                reply.header('Access-Control-Expose-Headers', 'Retry-After, X-Audit-Next');
                reply.header('X-Audit-Next', result.next);
              }
              reply.header('Content-Disposition', 'attachment; filename="audit.jsonl"');
              return reply
                .type('application/x-ndjson')
                .send(result.events.map(row => `${JSON.stringify(row)}\n`).join(''));
            }
            return result;
          } catch (cause) {
            if (cause instanceof AccessDenied || cause instanceof WorkspaceMembershipDenied)
              return reply.code(404).send({ error: 'not-found' });
            if (cause instanceof StorageUnavailableError) return reply.code(503).send({ error: 'audit-unavailable' });
            if (path.startsWith('/delivery')) return reply.code(503).send({ error: 'audit-unavailable' });
            throw cause;
          }
        },
      });
    }
  });
}
