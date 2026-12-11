import { z } from 'zod';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson, requestSignal, responseError } from '@/lib/http';

export const knowledgeMemberSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  email: z.email(),
});

export const knowledgeCountsSchema = z.object({
  total: z.number().int().nonnegative(),
  ready: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});

export const knowledgeSourceBaseFields = {
  sourceId: z.uuid(),
  memberIds: z.array(z.uuid()),
  title: z.string(),
  state: z.enum(['active', 'paused', 'disconnected', 'removed']),
  syncState: z.enum(['queued', 'syncing', 'ready', 'failed']),
  failure: z.string().nullable(),
  nextAttemptAt: z.iso.datetime(),
  counts: knowledgeCountsSchema.nullable(),
  canManage: z.boolean(),
};

export const knowledgeDocumentBaseSchema = z.object({
  documentId: z.uuid(),
  revisionId: z.uuid(),
  title: z.string(),
  publicationId: z.uuid().nullable(),
  parsing: z.enum(['queued', 'parsing', 'ready', 'failed', 'ocr-unavailable']),
  failure: z.string().nullable(),
  validUntil: z.iso.datetime(),
  canRetry: z.boolean(),
});

export const knowledgeHistoricalDocumentSchema = knowledgeDocumentBaseSchema.extend({
  historical: z.boolean().default(false),
});

export type KnowledgeDocumentBase = z.infer<typeof knowledgeDocumentBaseSchema>;
export type KnowledgeHistoricalDocument = z.infer<typeof knowledgeHistoricalDocumentSchema>;

export const knowledgeRefreshSchema = (max: number) =>
  z.object({
    refreshed: z.number().int().min(0).max(max),
    unavailable: z.number().int().min(0).max(max),
    bounded: z.literal(true),
  });

export type ManageKnowledgeSource = {
  commandId: string;
  action: 'pause' | 'resume' | 'retry' | 'remove';
};

export function knowledgeErrorMessage(
  status: number,
  code: string,
  messages: Record<string, string>,
  fallbacks: {
    badRequest: string;
    tooLarge: string;
    unavailable: string;
    default: string;
  },
): string {
  return (
    messages[code] ??
    (status === 409
      ? 'This source changed. Check source status before trying again.'
      : status === 400
        ? fallbacks.badRequest
        : status === 413
          ? fallbacks.tooLarge
          : [401, 403, 404].includes(status)
            ? fallbacks.unavailable
            : fallbacks.default)
  );
}

const membersResponseSchema = z.object({ members: z.array(knowledgeMemberSchema) });

export function createKnowledgeProviderClient<
  SourceSchema extends z.ZodType,
  DocumentSchema extends z.ZodType,
  ConfigureInput,
>({
  workspaceId,
  provider,
  sourceSchema,
  documentSchema,
  refreshMax,
  makeError,
}: {
  workspaceId: string;
  provider: string;
  sourceSchema: SourceSchema;
  documentSchema: DocumentSchema;
  refreshMax: number;
  makeError: (status: number, code: string) => Error;
}) {
  const base = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/knowledge/${provider}`;
  const documentsResponseSchema = z.object({
    items: z.array(documentSchema),
    nextCursor: z.string().nullable(),
  });
  const listResponseSchema = z.object({ items: z.array(sourceSchema) });
  const refreshSchema = knowledgeRefreshSchema(refreshMax);

  async function request(path: string, method: string, signal: AbortSignal, body?: unknown) {
    const response = await jsonResponse(`${base}${path}`, {
      method,
      body,
      signal: requestSignal(signal),
      cache: 'no-store',
    });
    const value = await readJson(response, !response.ok);
    if (!response.ok) throw makeError(response.status, responseError(value, 'unavailable'));
    return value;
  }

  async function downloadOriginal(
    documentId: string,
    revisionId: string,
    signal: AbortSignal,
    defaultFilename: string,
  ) {
    const response = await fetch(
      `${base}/documents/${encodeURIComponent(documentId)}/original?${new URLSearchParams({ revisionId })}`,
      { credentials: 'include', signal: requestSignal(signal), cache: 'no-store' },
    );
    if (!response.ok) throw makeError(response.status, 'unavailable');
    const blob = await response.blob();
    const encoded = response.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    let filename = defaultFilename;
    try {
      if (encoded) filename = decodeURIComponent(encoded);
    } catch {}
    return { blob, filename };
  }

  return {
    request,
    downloadOriginal,
    members: async (signal: AbortSignal) => membersResponseSchema.parse(await request('/members', 'GET', signal)),
    documents: async (sourceId: string, cursor: string | null, signal: AbortSignal) =>
      documentsResponseSchema.parse(
        await request(
          `/sources/${encodeURIComponent(sourceId)}/documents${cursor ? `?${new URLSearchParams({ cursor })}` : ''}`,
          'GET',
          signal,
        ),
      ),
    list: async (signal: AbortSignal) => listResponseSchema.parse(await request('/sources', 'GET', signal)),
    configure: async (input: ConfigureInput, signal: AbortSignal) =>
      sourceSchema.parse(await request('/sources', 'POST', signal, input)),
    manage: async (sourceId: string, input: ManageKnowledgeSource, signal: AbortSignal) =>
      sourceSchema.parse(await request(`/sources/${encodeURIComponent(sourceId)}/manage`, 'POST', signal, input)),
    refresh: async (sourceId: string, signal: AbortSignal) =>
      refreshSchema.parse(await request(`/sources/${encodeURIComponent(sourceId)}/refresh`, 'POST', signal)),
  };
}
