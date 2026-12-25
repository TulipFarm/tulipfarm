import { z } from 'zod';
import { apiOrigin } from '@/lib/auth';
import { loadCollaborationDirectory } from '@/lib/governance';
import { jsonResponse, readJson, requestSignal } from '@/lib/http';

const event = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  actorId: z.string(),
  timestamp: z.string(),
  action: z.string(),
  targetId: z.uuid(),
  outcome: z.string(),
  correlationId: z.uuid(),
});
const page = z.object({
  admin: z.boolean(),
  activatedAt: z.string(),
  events: z.array(event),
  next: z.string().nullable(),
});
const settings = z.object({ auditors: z.array(z.uuid()), retentionDays: z.number() });
const destination = z.object({ endpoint: z.string(), bucket: z.string(), region: z.string(), prefix: z.string() });
const reference = z.object({ secretId: z.uuid() });
const secrets = z.array(reference.extend({ destination }));
const delivery = z.object({
  testEndpoint: z
    .string()
    .regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/)
    .optional(),
  status: z.enum(['disabled', 'scheduled', 'delivered', 'retrying']),
  secretId: z.uuid().optional(),
  destination: destination.optional(),
  cadence: z.enum(['hourly', 'daily']).optional(),
  nextAt: z.string().optional(),
  lastSuccess: z.string().nullable().optional(),
});
const confirmation = z.object({ revision: z.string(), days: z.number(), affected: z.number() });
const success = z.object({ ok: z.literal(true) });
export type AuditPage = z.infer<typeof page>;
export type Confirmation = z.infer<typeof confirmation>;
export type Management = Awaited<ReturnType<AuditApi['manage']>>;
export type AuditApi = ReturnType<typeof auditApi>;
export class AuditDenied extends Error {}

function search(filters: string, before?: string) {
  const params = new URLSearchParams(filters);
  if (before) params.set('before', before);
  return params.size ? `?${params}` : '';
}

export function auditApi(workspaceId: string) {
  const base = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/audit`;
  async function request(path: string, method = 'GET', body?: unknown, abort?: AbortSignal) {
    const response = await jsonResponse(`${base}${path}`, {
      method,
      body,
      signal: requestSignal(abort),
      cache: 'no-store',
    });
    if ([401, 403, 404].includes(response.status)) throw new AuditDenied();
    if (!response.ok && !(path === '/retention' && response.status === 409)) throw new Error('Audit request failed');
    return response;
  }
  async function read(path: string, abort: AbortSignal) {
    return readJson(await request(path, 'GET', undefined, abort));
  }
  return {
    events: async (filters: string, before: string | undefined, abort: AbortSignal) =>
      page.parse(await read(search(filters, before), abort)),
    async manage(abort: AbortSignal) {
      const [policy, schedule, keys, directory] = await Promise.all([
        read('/settings', abort),
        read('/delivery', abort),
        read('/delivery-secrets', abort),
        loadCollaborationDirectory(workspaceId, requestSignal(abort)),
      ]);
      return {
        ...settings.parse(policy),
        delivery: delivery.parse(schedule),
        secrets: secrets.parse(keys),
        members: directory.members,
      };
    },
    async write(path: string, method: 'DELETE' | 'PUT', body?: unknown) {
      success.parse(await readJson(await request(path, method, body)));
    },
    async retention(days: number, confirm?: Confirmation) {
      const response = await request('/retention', 'PUT', { days, confirm });
      const data = await readJson(response);
      if (response.status === 409) return z.object({ confirmation }).parse(data).confirmation;
      success.parse(data);
      return null;
    },
    async createSigningSecret(input: FormData) {
      const response = await request('/delivery-secrets', 'POST', Object.fromEntries(input));
      return reference.parse(await readJson(response)).secretId;
    },
    async download(filters: string, abort: AbortSignal) {
      const parts: Blob[] = [];
      const seen = new Set<string>();
      let before: string | undefined;
      do {
        const result = await request(`/export${search(filters, before)}`, 'GET', undefined, abort);
        if (!result.headers.get('content-type')?.startsWith('application/x-ndjson'))
          throw new Error('Invalid audit download');
        parts.push(await result.blob());
        before = result.headers.get('X-Audit-Next') ?? undefined;
        if (before && seen.has(before)) throw new Error('Repeated export cursor');
        if (before) seen.add(before);
      } while (before);
      abort.throwIfAborted();
      const href = URL.createObjectURL(new Blob(parts, { type: 'application/x-ndjson' }));
      const link = document.createElement('a');
      link.href = href;
      link.download = 'audit.jsonl';
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    },
  };
}
