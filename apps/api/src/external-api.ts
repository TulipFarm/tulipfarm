import { createHash } from 'node:crypto';
import { z } from 'zod';
import { createAgentTasks } from '@tulipfarm/agents/tasks';
import { createSavedAgentService } from '@tulipfarm/agents/saved-service';
import { humanReadableTableFiles } from '@tulipfarm/agents/table-sources';
import { recordQuerySchema, valuesSchema } from '@tulipfarm/tables/definition';
import { executionCompatibility } from '@tulipfarm/tables/execution';
import { createTableService } from '@tulipfarm/tables/service';
import type { createFiles } from '@tulipfarm/files';
import { isAutoMode } from '@tulipfarm/workspace-storage/action-review';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import type { AccessTokenScope } from './access-token-secret.ts';
import type { ExternalPrincipal } from './access-tokens.ts';
import { ExternalApiError, publicError } from './public-errors.ts';
import { createRecordRequests } from './table-record-requests.ts';

export { ExternalApiError };

export const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[\x21-\x7e]+$/, 'printable ASCII without spaces');
const rowIdSchema = z.uuid();
export const createRowsSchema = z.strictObject({
  rows: z
    .array(z.strictObject({ id: rowIdSchema.optional(), values: valuesSchema }))
    .min(1)
    .max(100),
});
export const updateRowSchema = z.strictObject({ expectedToken: z.uuid(), values: valuesSchema });
export const deleteRowSchema = z.strictObject({ expectedToken: z.uuid() });
export const queryRowsSchema = recordQuerySchema;
export const runAgentSchema = z.strictObject({ text: z.string().trim().min(1) });

export function derivedId(...parts: string[]) {
  const hex = createHash('sha256')
    .update(JSON.stringify(['tulipfarm-public-v1', ...parts]))
    .digest('hex');
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function iso(value: string) {
  const parsed = Date.parse(value.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
  return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
}
const count = (value: unknown) => (value === null || value === undefined ? null : Number(value));

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });

export function createExternalApi(dependencies: {
  runtime: WorkspaceRuntime;
  files: ReturnType<typeof createFiles> | null;
  wakeTask: (workspaceId: string, taskId: string) => Promise<void>;
  claimMcpSelection?: Parameters<typeof createAgentTasks>[1];
  appOrigin: string;
  workspaceSlug: (workspaceId: string) => Promise<string | null>;
}) {
  const { runtime } = dependencies;
  const tables = createTableService(runtime, { readableFiles: humanReadableTableFiles }, executionCompatibility);
  const recordRequests = createRecordRequests(runtime);
  const agents = createSavedAgentService(runtime);
  const tasks = createAgentTasks(runtime, dependencies.claimMcpSelection);

  const scope = (principal: ExternalPrincipal, needed: AccessTokenScope) => {
    if (!principal.scopes.has(needed))
      throw new ExternalApiError(403, 'insufficient-scope', `This token needs the ${needed} scope.`);
  };
  const tableAllowed = (principal: ExternalPrincipal, tableId: string) =>
    principal.tableIds === null || principal.tableIds.has(tableId.toLowerCase());
  const table = (principal: ExternalPrincipal, tableId: string) => {
    if (!rowIdSchema.safeParse(tableId).success || !tableAllowed(principal, tableId))
      throw new ExternalApiError(404, 'not-found');
    return tableId.toLowerCase();
  };
  const files = () => {
    if (!dependencies.files) throw new ExternalApiError(404, 'files-unavailable');
    return dependencies.files;
  };
  const revision = async (principal: ExternalPrincipal, tableId: string) =>
    (await tables.describe(principal.workspaceId, principal.userId, { tableId })).revision;

  async function task(principal: ExternalPrincipal, taskId: string, waitSeconds = 0, signal?: AbortSignal) {
    scope(principal, 'agents:run');
    const id = rowIdSchema.parse(taskId);
    const deadline = Date.now() + Math.min(Math.max(waitSeconds, 0), 60) * 1000;
    let summary = await tasks.read(principal.workspaceId, principal.userId, id);
    while (summary.status === 'pending' && Date.now() < deadline && !signal?.aborted) {
      await sleep(Math.min(1000, deadline - Date.now()), signal);
      summary = await tasks.read(principal.workspaceId, principal.userId, id);
    }
    let reply: string | null = null;
    for (let after = -1, pages = 0; pages < 20; pages++) {
      const history = await tasks.history(principal.workspaceId, principal.userId, id, { after, limit: 100 });
      reply = history.messages.filter(message => message.role === 'agent').at(-1)?.text ?? reply;
      if (history.nextCursor === null) break;
      after = history.nextCursor;
    }
    const slug = await dependencies.workspaceSlug(principal.workspaceId);
    return {
      id: summary.id,
      agentId: summary.agentId,
      status: summary.status,
      pauseReason: summary.pauseReason ?? null,
      failureReason: summary.failureReason ?? null,
      reply,
      createdAt: iso(summary.createdAt),
      creditsCharged: count(summary.cost.chargedCreditUnits),
      appUrl: slug ? `${dependencies.appOrigin}/${slug}/agent-tasks/${summary.id}` : null,
    };
  }

  return {
    scope,

    autoMode: (principal: ExternalPrincipal) =>
      runtime.transaction(principal.workspaceId, executionCompatibility, tx => isAutoMode(tx)),

    async listTables(
      principal: ExternalPrincipal,
      input: { after?: string | undefined; search?: string | undefined; limit?: number | undefined },
    ) {
      scope(principal, 'tables:read');
      const page = await tables.definitions(principal.workspaceId, principal.userId, {
        ...(input.after ? { after: input.after } : {}),
        ...(input.search ? { search: input.search } : {}),
        limit: input.limit ?? 50,
      });
      return {
        tables: page.tables
          .filter(entry => tableAllowed(principal, entry.id))
          .map(entry => ({
            id: entry.id,
            name: entry.definition.label,
            revision: entry.revision,
            rowCount: count(entry.recordCount),
          })),
        nextCursor: page.nextCursor,
      };
    },

    async describeTable(principal: ExternalPrincipal, tableId: string) {
      scope(principal, 'tables:read');
      const described = await tables.describe(principal.workspaceId, principal.userId, {
        tableId: table(principal, tableId),
      });
      return { id: described.id, revision: described.revision, definition: described.definition };
    },

    async queryRows(principal: ExternalPrincipal, tableId: string, query: unknown) {
      scope(principal, 'tables:read');
      const id = table(principal, tableId);
      const parsed = queryRowsSchema.parse(query ?? {});
      const page = await tables.listPage(principal.workspaceId, principal.userId, {
        tableId: id,
        revision: await revision(principal, id),
        query: parsed,
      });
      return { rows: page.records, total: count(page.total), nextCursor: page.nextCursor };
    },

    async getRow(principal: ExternalPrincipal, tableId: string, rowId: string) {
      scope(principal, 'tables:read');
      const id = table(principal, tableId);
      const recordId = rowIdSchema.parse(rowId);
      const row = await tables.read(principal.workspaceId, principal.userId, {
        tableId: id,
        revision: await revision(principal, id),
        recordId,
      });
      if (!row) throw new ExternalApiError(404, 'not-found');
      return row;
    },

    async createRows(principal: ExternalPrincipal, tableId: string, key: string, input: unknown) {
      scope(principal, 'tables:write');
      const id = table(principal, tableId);
      const idempotencyKey = idempotencyKeySchema.parse(key);
      const { rows } = createRowsSchema.parse(input);
      const current = await revision(principal, id);
      const results = [];
      for (const [index, row] of rows.entries()) {
        const requestId = derivedId('create', id, idempotencyKey, String(index));
        const recordId = row.id ?? derivedId('row', principal.userId, id, idempotencyKey, String(index));
        try {
          const result = await recordRequests.mutate(principal.workspaceId, principal.userId, {
            requestId,
            mutation: { kind: 'create', tableId: id, revision: current, recordId, values: row.values },
          });
          results.push({ status: 'created' as const, row: result });
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code === 'idempotency-conflict')
            throw new ExternalApiError(
              409,
              'idempotency-conflict',
              `Row ${index} differs from the earlier request with this Idempotency-Key. Reuse a key only to retry ` +
                'the identical request; use a new key for new rows.',
            );
          results.push({ status: 'failed' as const, id: recordId, error: rowError(error) });
        }
      }
      return { results };
    },

    async updateRow(principal: ExternalPrincipal, tableId: string, rowId: string, key: string, input: unknown) {
      scope(principal, 'tables:write');
      const id = table(principal, tableId);
      const recordId = rowIdSchema.parse(rowId);
      const body = updateRowSchema.parse(input);
      return recordRequests.mutate(principal.workspaceId, principal.userId, {
        requestId: derivedId('update', id, idempotencyKeySchema.parse(key)),
        mutation: {
          kind: 'update',
          tableId: id,
          revision: await revision(principal, id),
          recordId,
          expectedToken: body.expectedToken,
          values: body.values,
        },
      });
    },

    async deleteRow(principal: ExternalPrincipal, tableId: string, rowId: string, key: string, input: unknown) {
      scope(principal, 'tables:write');
      const id = table(principal, tableId);
      const recordId = rowIdSchema.parse(rowId);
      const body = deleteRowSchema.parse(input);
      return recordRequests.mutate(principal.workspaceId, principal.userId, {
        requestId: derivedId('delete', id, idempotencyKeySchema.parse(key)),
        mutation: {
          kind: 'delete',
          tableId: id,
          revision: await revision(principal, id),
          recordId,
          expectedToken: body.expectedToken,
        },
      });
    },

    async requestStatus(
      principal: ExternalPrincipal,
      tableId: string,
      input: { key: string; kind: 'create' | 'update' | 'delete'; index?: number | undefined },
    ) {
      scope(principal, 'tables:write');
      const id = table(principal, tableId);
      const key = idempotencyKeySchema.parse(input.key);
      const parts = input.kind === 'create' ? ['create', id, key, String(input.index ?? 0)] : [input.kind, id, key];
      return recordRequests.status(principal.workspaceId, principal.userId, id, derivedId(...parts));
    },

    async listFiles(
      principal: ExternalPrincipal,
      input: { parentId?: string | null | undefined; query?: string | undefined; after?: string | undefined },
    ) {
      scope(principal, 'files:read');
      const { next, ...page } = await files().list(principal.workspaceId, principal.userId, {
        parentId: input.parentId ?? null,
        query: input.query ?? '',
        trash: false,
        ...(input.after ? { after: input.after } : {}),
      });
      return { ...page, nextCursor: next };
    },

    async getFile(principal: ExternalPrincipal, fileId: string) {
      scope(principal, 'files:read');
      return files().read(principal.workspaceId, principal.userId, rowIdSchema.parse(fileId));
    },

    async downloadFile(principal: ExternalPrincipal, fileId: string, signal: AbortSignal) {
      scope(principal, 'files:read');
      return files().download(principal.workspaceId, principal.userId, rowIdSchema.parse(fileId), signal);
    },

    async uploadFile(
      principal: ExternalPrincipal,
      key: string,
      input: { name: string; mediaType: string; parentId?: string | null | undefined },
      bytes: Buffer,
      signal: AbortSignal,
    ) {
      scope(principal, 'files:write');
      if (bytes.length === 0)
        throw new ExternalApiError(400, 'empty-file', 'The file is empty. Send 1 byte to 10 MiB.');
      const fileId = derivedId('file', principal.userId, idempotencyKeySchema.parse(key));
      return files().upload(
        principal.workspaceId,
        principal.userId,
        fileId,
        { name: input.name, mediaType: input.mediaType, parentId: input.parentId ?? null },
        bytes,
        signal,
      );
    },

    async listAgents(principal: ExternalPrincipal, input: { after?: string | undefined; search?: string | undefined }) {
      scope(principal, 'agents:run');
      const page = await agents.list(principal.workspaceId, principal.userId, {
        ...(input.after ? { after: input.after } : {}),
        ...(input.search ? { search: input.search } : {}),
        limit: 50,
      });
      return { agents: page.agents.map(agent => ({ id: agent.id, name: agent.name })), nextCursor: page.nextCursor };
    },

    async runAgent(principal: ExternalPrincipal, agentId: string, key: string, input: unknown) {
      scope(principal, 'agents:run');
      const { text } = runAgentSchema.parse(input);
      const id = rowIdSchema.parse(agentId);
      const receipt = await tasks.start(principal.workspaceId, principal.userId, {
        requestId: derivedId('task', principal.userId, id, idempotencyKeySchema.parse(key)),
        agentId: id,
        text,
      });
      await dependencies.wakeTask(principal.workspaceId, receipt.id);
      return task(principal, receipt.id, 0);
    },

    task,
  };
}
export type ExternalApi = ReturnType<typeof createExternalApi>;

function rowError(error: unknown) {
  const mapped = publicError(error);
  return mapped && mapped.status < 500
    ? mapped.body.error
    : { code: 'write-failed', message: 'This row could not be written.' };
}
