import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { auditDestinationFor, auditTestEndpoint, type SecretsRuntime } from '@tulipfarm/secrets';
import { resolveAuditSigningKeys } from '@tulipfarm/secrets/send';
import { pinnedRequest } from '@tulipfarm/workspace-mcp-transport';
import { commonCompatibility, qualified, workspaceSchemaPending } from '@tulipfarm/workspace-storage/runtime';

const compatibility = { ...commonCompatibility, minimum: 190 };
const visible = `h.occurred_at>=greatest(p.expired_before,clock_timestamp()-make_interval(days=>p.retention_days))`;
const cadence = `CASE WHEN cadence='daily' THEN interval '24 hours' ELSE interval '1 hour' END`;
const batchSize = 1000;

async function claim(runtime: SecretsRuntime, workspaceId: string) {
  return runtime.transaction(workspaceId, compatibility, async ({ client, schema }) => {
    const schedule = qualified(schema, 'tf_audit_delivery');
    const {
      rows: [row],
    } = await client.query(`SELECT d.*,s.destination,s.envelope FROM ${schedule} d
      JOIN ${qualified(schema, 'tf_audit_signing_secrets')} s ON d.secret_id=s.id
      WHERE d.next_at<=now() FOR UPDATE OF d SKIP LOCKED`);
    if (!row) return;
    const { rows } =
      await client.query(`SELECT h.id,actor_id AS "actorId",action,target_id AS "targetId",outcome,correlation_id AS "correlationId",
      to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS timestamp
      FROM ${qualified(schema, 'tf_audit_history')} h CROSS JOIN ${qualified(schema, 'tf_audit_policy')} p CROSS JOIN ${schedule} d
      WHERE ${visible} AND (d.start_snapshot IS NULL OR NOT pg_visible_in_snapshot(h.recorded_xid,d.start_snapshot))
      AND (d.pending IS NULL OR h.id=ANY(d.pending))
      AND NOT EXISTS (SELECT FROM ${qualified(schema, 'tf_audit_delivered')} sent WHERE sent.event_id=h.id)
      ORDER BY occurred_at,h.id LIMIT ${batchSize}`);
    if (!rows.length) {
      await client.query(`UPDATE ${schedule} SET next_at=CASE WHEN pending IS NULL THEN now()+${cadence} ELSE now() END,
        batch=NULL,lease=NULL,pending=NULL,digests='{}',failures=0`);
      return;
    }
    const body = rows.map(event => `${JSON.stringify({ ...event, workspaceId })}\n`).join('');
    const digest = createHash('sha256').update(body).digest('hex');
    const {
      rows: [batch],
    } = await client.query(
      `UPDATE ${schedule} SET lease=gen_random_uuid(),batch=coalesce(batch,gen_random_uuid()),
      pending=$1,digests=CASE WHEN $2=ANY(digests) THEN digests ELSE array_append(digests,$2) END,
      next_at=now()+interval '2 minutes' RETURNING lease,batch,digests`,
      [rows.map(event => event.id), digest],
    );
    return {
      body,
      digest,
      lease: batch.lease,
      batch: batch.batch,
      digests: batch.digests as string[],
      destination: row.destination,
      secretId: row.secret_id as string,
      envelope: row.envelope,
    };
  });
}

type SignedRequest = {
  method: string;
  path: string;
  headers: Record<string, string>;
  query?: Record<string, string | string[] | null>;
  body?: string | Uint8Array;
};

async function localTestRequest(
  url: URL,
  request: SignedRequest,
  env: NodeJS.ProcessEnv,
  authorizeSend: () => Promise<void>,
) {
  await authorizeSend();
  if (url.origin !== auditTestEndpoint(env) || !['PUT', 'HEAD'].includes(request.method))
    throw new Error('Invalid audit test destination');
  return new Promise<{ status: number; headers: Headers; body: null }>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: Number(url.port),
        method: request.method,
        path: url.pathname + url.search,
        headers: request.headers,
        agent: false,
        signal: AbortSignal.timeout(15000),
        maxHeaderSize: 16384,
      },
      response => {
        const status = response.statusCode ?? 500;
        response.destroy();
        if (status >= 300 && status < 400) return reject(new Error('Audit redirect denied'));
        const headers = new Headers();
        const digest = response.headers['x-amz-meta-sha256'];
        if (typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)) headers.set('x-amz-meta-sha256', digest);
        resolve({ status, headers, body: null });
      },
    );
    req.on('error', reject);
    req.end(request.body);
  });
}

async function dispatch(
  runtime: SecretsRuntime,
  workspaceId: string,
  env: NodeJS.ProcessEnv,
  send: typeof pinnedRequest,
) {
  const job = await claim(runtime, workspaceId);
  if (!job) return;
  let delivered = false;
  let s3: S3Client | undefined;
  try {
    const destination = auditDestinationFor(env).parse(job.destination);
    const { endpoint, region, bucket, prefix } = destination;
    const credentials = resolveAuditSigningKeys(
      { workspaceId, secretId: job.secretId, destination },
      job.envelope,
      env,
    );
    const key = `${prefix}/${workspaceId}/${job.batch}.jsonl`;
    s3 = new S3Client({
      endpoint,
      region,
      credentials,
      forcePathStyle: true,
      maxAttempts: 1,
      followRegionRedirects: false,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      requestHandler: {
        async handle(request: SignedRequest) {
          const url = new URL(request.path, endpoint);
          if (url.origin !== endpoint || url.pathname !== `/${bucket}/${key}`)
            throw new Error('Invalid audit destination');
          for (const [name, value] of Object.entries(request.query ?? {})) {
            for (const part of Array.isArray(value) ? value : [value]) url.searchParams.append(name, part ?? '');
          }
          const authorizeSend = () =>
            runtime.transaction(workspaceId, compatibility, async ({ client, schema }) => {
              const result = await client.query(
                `SELECT FROM ${qualified(schema, 'tf_audit_delivery')} d
              CROSS JOIN ${qualified(schema, 'tf_audit_policy')} p WHERE d.lease=$1 AND d.secret_id=$2 AND d.next_at>now()
              AND cardinality(d.pending)=(SELECT count(*) FROM ${qualified(schema, 'tf_audit_history')} h WHERE h.id=ANY(d.pending) AND ${visible})`,
                [job.lease, job.secretId],
              );
              if (!result.rowCount) throw new Error('Stale audit delivery');
            });
          const response =
            endpoint === auditTestEndpoint(env)
              ? await localTestRequest(url, request, env, authorizeSend)
              : await send(
                  url,
                  { method: request.method, headers: request.headers, body: request.body ?? null },
                  { maximumBytes: 65536, timeoutMs: 15000, redirects: 'deny', addresses: 'public', authorizeSend },
                );
          await response.body?.cancel();
          return {
            response: {
              statusCode: response.status,
              headers: Object.fromEntries(response.headers),
              body: Readable.from([]),
            },
          };
        },
      },
    });
    const object = { Bucket: bucket, Key: key };
    try {
      await s3.send(
        new PutObjectCommand({
          ...object,
          IfNoneMatch: '*',
          Body: job.body,
          ContentType: 'application/x-ndjson',
          Metadata: { sha256: job.digest },
        }),
      );
      delivered = true;
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode !== 412) throw error;
      const existing = await s3.send(new HeadObjectCommand(object));
      delivered = job.digests.includes(existing.Metadata?.sha256 ?? '');
      if (!delivered) throw new Error('Audit object mismatch');
    }
  } finally {
    s3?.destroy();
    await runtime.transaction(workspaceId, compatibility, async ({ client, schema }) => {
      const schedule = qualified(schema, 'tf_audit_delivery');
      if (!delivered) {
        await client.query(
          `UPDATE ${schedule} SET lease=NULL,failures=failures+1,
          next_at=now()+make_interval(mins=>least(60,1<<least(failures,6))) WHERE lease=$1`,
          [job.lease],
        );
        return;
      }
      await client.query(
        `INSERT INTO ${qualified(schema, 'tf_audit_delivered')}(event_id,generation)
        SELECT h.id,d.generation FROM ${schedule} d JOIN ${qualified(schema, 'tf_audit_history')} h ON h.id=ANY(d.pending)
        WHERE d.lease=$1 FOR UPDATE OF d`,
        [job.lease],
      );
      await client.query(
        `UPDATE ${schedule} SET next_at=CASE WHEN cardinality(pending)=${batchSize} OR failures>0 THEN now() ELSE now()+${cadence} END,
        failures=0,last_success=now(),lease=NULL,pending=NULL,batch=NULL,digests='{}' WHERE lease=$1`,
        [job.lease],
      );
    });
  }
}

export function createAuditDeliverySweep(
  runtime: SecretsRuntime,
  discover: (after: string | null) => Promise<readonly string[]>,
  env: NodeJS.ProcessEnv = process.env,
  send = pinnedRequest,
) {
  let cursor: string | null = null;
  return async () => {
    let failed = false;
    for (let page = 0; page < 20; page++) {
      const workspaces = await discover(cursor);
      if (!workspaces.length) {
        cursor = null;
        break;
      }
      for (const workspaceId of workspaces) {
        cursor = workspaceId;
        try {
          await dispatch(runtime, workspaceId, env, send);
        } catch (error) {
          if (workspaceSchemaPending(error)) continue;
          failed = true;
        }
      }
    }
    return { failed };
  };
}
