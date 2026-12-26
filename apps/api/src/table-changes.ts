import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { withAssistantName } from '@tulipfarm/agents/assistant-actor';
import {
  AccessDenied,
  currentMember,
  definitionGrantPredicate,
  lockAndResolveHuman,
  SkillUnavailable,
  toolFailure,
} from '@tulipfarm/access';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import {
  createTableProposals,
  createTableProposalDecisions,
  type TableProposalOptions,
} from '@tulipfarm/tables/proposals';
import { TaskTableError } from '@tulipfarm/tables/tasks-table';
import {
  archivePlanSchema,
  blockedTableProposalSchema,
  proposalControlSchema,
  proposalDecisionSchema,
  proposalEffectsPageSchema,
  proposalPageSchema,
  proposalStatusSchema,
  proposalViewSchema,
  TableProposalError,
  TableProposalValidationError,
} from '@tulipfarm/tables/proposal-contracts';
import { authConfig, type registerAuth } from './auth.ts';
import { authenticateRoutes } from './authenticated-routes.ts';
import { routeValidation } from './route-validation.ts';
import { requestBoundaryError, sourceCheckUnavailable } from './security.ts';
import { executionCompatibility } from '@tulipfarm/tables/execution';
import { createTableService, mutationSchema } from '@tulipfarm/tables/service';
import { GenerationError } from '@tulipfarm/tables/store';
import { WorkspaceMemberError } from '@tulipfarm/tables/workspace-members';
import {
  definitionSchema,
  recordQuerySchema,
  cursorSchema,
  sortDirectionSchema,
  TableValidationError,
  valuesSchema,
} from '@tulipfarm/tables/definition';
import { proposeTableSchema } from '@tulipfarm/tables/proposal-contracts';
import {
  queryCapabilitiesSchema,
  queryErrorSchema,
  queryResultSchema,
  queryValidationSchema,
  referenceChoicesSchema,
  TableQueryError,
} from '@tulipfarm/tables/query';
import { humanReadableTableFiles } from '@tulipfarm/agents/table-sources';
import {
  createRecordRequests,
  recordMutationResultSchema,
  recordRequestStatusSchema,
} from './table-record-requests.ts';
import type { ChatPlanWake } from './task-dispatch.ts';
import { TableError } from '@tulipfarm/tables/service-contracts';
import { createWorkflows } from '@tulipfarm/workflows';
import { createTableSchemaHistory, definitionStateSchema, schemaHistorySchema } from './table-schema-history.ts';
const tableWorkflows = z.array(
  z.object({ id: z.uuid(), name: z.string(), status: z.enum(['Active', 'Paused', 'Draft']) }),
);
import { createTableSchemaRevert, SchemaRevertError, schemaRevertResultSchema } from './table-schema-revert.ts';

export function registerTableChanges(
  app: FastifyInstance,
  dependencies: TableProposalOptions & {
    workflows?: Pick<ReturnType<typeof createWorkflows>, 'usingTables'>;
    auth: ReturnType<typeof registerAuth>['auth'];
    resolveConfirmationCredential(workspaceId: string): Promise<string>;
    identity?: Pick<Pool, 'query'>;
    wakePlans?: ChatPlanWake | undefined;
  },
) {
  const proposals = createTableProposals(dependencies);
  const workflowService = dependencies.workflows ?? createWorkflows(dependencies.runtime);
  const decisions = createTableProposalDecisions(dependencies);
  const records = createTableService(
    dependencies.runtime,
    { readableFiles: humanReadableTableFiles },
    executionCompatibility,
  );
  const recordRequests = createRecordRequests(dependencies.runtime, { direct: true });
  const historyActorSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('human'), userId: z.string() }),
    z.object({ kind: z.literal('agent'), agentId: z.string() }),
  ]);
  async function historyActorNames(workspaceId: string, userId: string, actors: unknown[]) {
    const parsed = actors.flatMap(actor => {
      const result = historyActorSchema.safeParse(actor);
      return result.success ? [result.data] : [];
    });
    const userIds = [...new Set(parsed.flatMap(actor => (actor.kind === 'human' ? [actor.userId] : [])))];
    const agentIds = [...new Set(parsed.flatMap(actor => (actor.kind === 'agent' ? [actor.agentId] : [])))];
    const names = new Map<string, string>();
    if (userIds.length && dependencies.identity) {
      const people = z
        .array(z.object({ id: z.string(), name: z.string() }))
        .parse(
          (await dependencies.identity.query('SELECT id, name FROM app.users WHERE id = ANY($1)', [userIds])).rows,
        );
      for (const person of people) if (person.name.trim()) names.set(`human:${person.id}`, person.name);
    }
    if (agentIds.length) {
      const agents = await dependencies.runtime.transaction(workspaceId, commonCompatibility, async tx => {
        const reader = await lockAndResolveHuman(tx, userId);
        const admin = (await currentMember(tx, reader)).role === 'admin';
        const predicate = admin ? '' : `AND ${definitionGrantPredicate(tx, 'agent', 'a.id', '$2', "'read'")}`;
        const found = z
          .array(z.object({ id: z.string(), name: z.string().nullable() }))
          .parse(
            (
              await tx.client.query(
                `SELECT a.id::text AS id,a.display_name AS name FROM ${qualified(tx.schema, 'tf_agents')} a WHERE a.id::text = ANY($1::text[]) ${predicate}`,
                admin ? [agentIds] : [agentIds, reader.membershipId],
              )
            ).rows,
          );
        return withAssistantName(tx, reader, found);
      });
      for (const agent of agents) if (agent.name?.trim()) names.set(`agent:${agent.id}`, agent.name);
    }
    return (actor: unknown) => {
      const result = historyActorSchema.safeParse(actor);
      if (!result.success) return null;
      return (
        names.get(result.data.kind === 'human' ? `human:${result.data.userId}` : `agent:${result.data.agentId}`) ?? null
      );
    };
  }
  const schemaHistory = createTableSchemaHistory(dependencies);
  const schemaRevert = createTableSchemaRevert({ ...dependencies, decide: decisions.decide });
  const params = z.object({ workspaceId: z.uuid(), chatId: z.uuid(), proposalId: z.uuid() });
  const validation = routeValidation({
    missing: 'Missing table proposal validator',
    invalid: error => error,
  });
  const failureDetails = z.object({
    error: z.string(),
    category: z.enum(['NotFound', 'Denied', 'Validation', 'Conflict', 'Retryable']).optional(),
    repairable: z.boolean().optional(),
    retryable: z.boolean().optional(),
    message: z.string().optional(),
    instruction: z.string().optional(),
    issues: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), code: z.string() })).optional(),
  });
  const errors = Object.fromEntries(
    [400, 401, 403, 404, 409, 503].map(status => [
      status,
      validation.json(
        status === 409
          ? z.union([blockedTableProposalSchema, failureDetails.extend({ fieldIds: z.array(z.string()).optional() })])
          : status === 400
            ? z.union([queryErrorSchema, failureDetails.extend({ fieldId: z.string().optional() })])
            : failureDetails,
      ),
    ]),
  );
  const response = (schema: z.ZodType) => ({ 200: validation.json(schema), ...errors });
  app.register(async routes => {
    validation.install(routes, true);
    const user = authenticateRoutes(routes, dependencies.auth, { origin: authConfig().webOrigin });
    routes.setErrorHandler((error, request, reply) => {
      if (error instanceof z.ZodError)
        return reply.code(400).send({
          ...toolFailure('Validation', 'invalid-request'),
          issues: error.issues.map(issue => ({ path: issue.path.map(String), code: issue.code })),
        });
      if (requestBoundaryError(error, reply)) return;
      if (error instanceof SkillUnavailable) return reply.code(409).send({ error: error.code });
      const missing = request.routeOptions.url?.includes('/workspaces/:workspaceId/tables')
        ? 'table-unavailable'
        : 'proposal-unavailable';
      if (sourceCheckUnavailable(error, reply, missing)) return;
      if (error instanceof AccessDenied) return reply.code(404).send({ error: missing });
      if (error instanceof TableProposalValidationError) return reply.code(409).send(error.validation);
      if (error instanceof TableProposalError) return reply.code(error.status).send(error.failure);
      if (error instanceof GenerationError)
        return reply
          .code(409)
          .send({ error: error.code, ...(error.fieldIds === undefined ? {} : { fieldIds: error.fieldIds }) });
      if (error instanceof SchemaRevertError) return reply.code(409).send({ error: error.code });
      if (error instanceof WorkspaceMemberError) return reply.code(error.status).send({ error: error.code });
      if (error instanceof TableQueryError)
        return reply.code(400).send({ error: 'invalid-query', issues: error.issues });
      if (error instanceof TaskTableError) return reply.code(error.status).send({ error: error.code });
      if (error instanceof TableValidationError)
        return reply
          .code(400)
          .send({ error: 'invalid-table-values', ...(error.fieldId === undefined ? {} : { fieldId: error.fieldId }) });
      if (error instanceof TableError) return reply.code(error.status).send({ error: error.code });
      if (typeof error === 'object' && error !== null && 'validation' in error)
        return reply.code(400).send({ error: 'invalid-request' });
      return reply.code(503).send({ error: 'proposal-unavailable' });
    });
    const base = '/workspaces/:workspaceId/conversations/:chatId/table-changes';
    routes.get(
      `${base}/:proposalId/outcome`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'tableProposalOutcomeV1',
          params: validation.json(params),
          response: response(
            z.discriminatedUnion('kind', [
              z.object({ kind: z.literal('blocked'), report: blockedTableProposalSchema }),
              z.object({ kind: z.literal('proposal') }),
            ]),
          ),
        },
      },
      request => {
        const p = params.parse(request.params);
        return proposals.outcome(p.workspaceId, user(request), p.chatId, p.proposalId);
      },
    );
    const createBody = z.object({ turnId: z.uuid(), input: proposeTableSchema });
    routes.put(
      `${base}/:proposalId`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'proposeTableChangesV1',
          params: validation.json(params),
          body: validation.json(createBody),
          response: {
            202: validation.json(
              z.object({ id: z.uuid(), digest: z.string(), expiresAt: z.string(), status: z.string() }),
            ),
            ...errors,
          },
        },
      },
      async (request, reply) => {
        const p = params.parse(request.params),
          body = createBody.parse(request.body);
        const actor = await dependencies.runtime.transaction(p.workspaceId, executionCompatibility, async tx => {
          return lockAndResolveHuman(tx, user(request));
        });
        return reply.code(202).send(
          await proposals.propose(
            p.workspaceId,
            actor,
            p.proposalId,
            {
              conversationId: p.chatId,
              turnId: body.turnId,
              sources: [{ kind: 'private-conversation', conversationId: p.chatId }],
            },
            body.input,
          ),
        );
      },
    );
    routes.get(
      base,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'listTableProposalsV1',
          params: validation.json(params.omit({ proposalId: true })),
          querystring: validation.json(z.object({ after: z.uuid().optional() })),
          response: response(z.object({ items: z.array(proposalStatusSchema), nextCursor: z.uuid().nullable() })),
        },
      },
      request => {
        const p = params.omit({ proposalId: true }).parse(request.params);
        return proposals.list(
          p.workspaceId,
          user(request),
          p.chatId,
          z.object({ after: z.uuid().optional() }).parse(request.query).after,
        );
      },
    );
    routes.get(
      `${base}/:proposalId`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'readTableProposalV1',
          params: validation.json(params),
          response: response(proposalViewSchema),
        },
      },
      request => {
        const p = params.parse(request.params);
        return proposals.read(p.workspaceId, user(request), p.chatId, p.proposalId);
      },
    );
    routes.get(
      `${base}/:proposalId/status`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'tableProposalStatusV1',
          params: validation.json(params),
          response: response(proposalStatusSchema),
        },
      },
      request => {
        const p = params.parse(request.params);
        return proposals.status(p.workspaceId, user(request), p.chatId, p.proposalId);
      },
    );
    routes.get(
      `${base}/:proposalId/tables/:tableId/effects`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'tableProposalEffectsV1',
          params: validation.json(params.extend({ tableId: z.uuid() })),
          querystring: validation.json(proposalPageSchema),
          response: response(proposalEffectsPageSchema),
        },
      },
      request => {
        const p = params.extend({ tableId: z.uuid() }).parse(request.params);
        return proposals.effects(p.workspaceId, user(request), p.chatId, p.proposalId, p.tableId, request.query);
      },
    );
    routes.put(
      `${base}/:proposalId/decision`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'decideTableProposalV1',
          params: validation.json(params),
          body: validation.json(proposalDecisionSchema),
          response: response(proposalStatusSchema),
        },
      },
      async request => {
        const p = params.parse(request.params);
        const status = await decisions.decide(p.workspaceId, user(request), p.chatId, p.proposalId, request.body);
        await dependencies.wakePlans?.(p.workspaceId, { chatId: p.chatId });
        return status;
      },
    );
    routes.put(
      `${base}/:proposalId/control`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'controlTableProposalV1',
          params: validation.json(params),
          body: validation.json(proposalControlSchema),
          response: response(proposalStatusSchema),
        },
      },
      async request => {
        const p = params.parse(request.params);
        const status = await decisions.control(p.workspaceId, user(request), p.chatId, p.proposalId, request.body);
        await dependencies.wakePlans?.(p.workspaceId, { chatId: p.chatId });
        return status;
      },
    );
    const tableBase = '/workspaces/:workspaceId/tables';
    const workspaceParams = z.object({ workspaceId: z.uuid() });
    const recordParams = workspaceParams.extend({ tableId: z.uuid() });
    const page = z.object({ after: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });
    const recordPage = page.extend({
      revision: z.string().regex(/^[a-f0-9]{40}$/),
      ids: z
        .string()
        .regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(,[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}){0,99}$/i)
        .optional(),
    });
    const search = z.string().trim().min(1).max(255).optional(),
      tablePage = page.extend({
        after: z.string().max(40).optional(),
        search,
        archived: z.coerce.boolean().default(false),
        sort: z.enum(['name', 'records', 'changed']).optional(),
        direction: z.enum(['asc', 'desc']).optional(),
        excludeSystem: z
          .string()
          .regex(/^(tasks|workspace-members)(,(tasks|workspace-members))?$/)
          .optional(),
      });
    const recordQueryPage = page.extend({
      revision: z.string().regex(/^[a-f0-9]{40}$/),
      after: cursorSchema.optional(),
      search,
      sort: z.uuid().optional(),
      direction: sortDirectionSchema.default('asc'),
      filters: z.string().max(4000).optional(),
    });
    const filtersJson = z
      .string()
      .transform((text, context) => {
        try {
          return JSON.parse(text);
        } catch {
          context.addIssue({ code: 'custom', message: 'Expected JSON filters' });
          return z.NEVER;
        }
      })
      .pipe(recordQuerySchema.shape.filters);
    const record = z.object({
      id: z.uuid(),
      token: z.uuid(),
      values: valuesSchema,
      unavailableFileIds: z.array(z.uuid()).optional(),
    });
    routes.get(
      `${tableBase}/:tableId`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'tableDefinitionState',
          params: validation.json(recordParams),
          response: response(
            definitionStateSchema.extend({
              workflows: tableWorkflows.optional(),
            }),
          ),
        },
      },
      async request => {
        const p = recordParams.parse(request.params);
        const userId = user(request);
        const state = await schemaHistory.state(p.workspaceId, userId, p.tableId);
        if (!state.applied || state.systemKind) return state;
        const workflows = await workflowService.usingTables(p.workspaceId, userId, [p.tableId]);
        return { ...state, workflows: workflows.get(p.tableId) ?? [] };
      },
    );
    routes.get(
      `${tableBase}/:tableId/schema-history`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'tableSchemaHistory',
          params: validation.json(recordParams),
          querystring: validation.json(page),
          response: response(schemaHistorySchema),
        },
      },
      request => {
        const p = recordParams.parse(request.params),
          query = page.parse(request.query);
        return schemaHistory.history(p.workspaceId, user(request), p.tableId, {
          limit: query.limit,
          ...(query.after ? { after: query.after } : {}),
        });
      },
    );
    const revertParams = recordParams.extend({ executionId: z.uuid() });
    routes.post(
      `${tableBase}/:tableId/schema-history/:executionId/revert`,
      {
        schema: {
          operationId: 'proposeTableSchemaRevert',
          params: validation.json(revertParams),
          body: validation.json(schemaRevertResultSchema),
          response: response(schemaRevertResultSchema),
        },
      },
      request => {
        const p = revertParams.parse(request.params);
        const body = schemaRevertResultSchema.parse(request.body);
        return schemaRevert.propose(p.workspaceId, user(request), p.tableId, p.executionId, body.chatId);
      },
    );
    routes.get(
      `${tableBase}/:tableId/deleted-rows`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'deletedTableRecords',
          params: validation.json(recordParams),
          querystring: validation.json(page),
          response: response(
            z.object({
              records: z.array(
                z.object({
                  id: z.uuid(),
                  token: z.uuid(),
                  deletedAt: z.iso.datetime(),
                  recoverableUntil: z.iso.datetime().nullable(),
                  lastValues: valuesSchema.nullable(),
                }),
              ),
              nextCursor: z.uuid().nullable(),
            }),
          ),
        },
      },
      async request => {
        const p = recordParams.parse(request.params),
          query = page.parse(request.query);
        const result = await records.deletedRecords(p.workspaceId, user(request), {
          tableId: p.tableId,
          limit: query.limit,
          ...(query.after ? { after: query.after } : {}),
        });
        return {
          ...result,
          records: result.records.map(record => ({
            ...record,
            deletedAt: record.deletedAt.toISOString(),
            recoverableUntil: record.recoverableUntil?.toISOString() ?? null,
          })),
        };
      },
    );
    routes.get(
      tableBase,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'listTableDefinitions',
          params: validation.json(workspaceParams),
          querystring: validation.json(tablePage),
          response: response(
            z.object({
              tables: z.array(
                z.object({
                  id: z.uuid(),
                  revision: z.string(),
                  definition: definitionSchema,
                  systemKind: z.enum(['workspace-members', 'tasks']).optional(),
                  appliedAt: z.iso.datetime().nullable(),
                  recordCount: z.string(),
                  workflows: tableWorkflows,
                }),
              ),
              nextCursor: z.string().nullable(),
            }),
          ),
        },
      },
      async request => {
        const p = workspaceParams.parse(request.params),
          query = tablePage.parse(request.query);
        const userId = user(request);
        const result = await records.definitions(p.workspaceId, userId, {
          limit: query.limit,
          archived: query.archived,
          ...(query.after ? { after: query.after } : {}),
          ...(query.search ? { search: query.search } : {}),
          ...(query.sort ? { sort: query.sort } : {}),
          ...(query.direction ? { direction: query.direction } : {}),
          ...(query.excludeSystem?.split(',').includes('tasks') ? { excludeTasks: true } : {}),
          ...(query.excludeSystem?.split(',').includes('workspace-members') ? { excludeMembers: true } : {}),
        });
        const workflows = await workflowService.usingTables(
          p.workspaceId,
          userId,
          result.tables.map(item => item.id),
        );
        return {
          ...result,
          tables: result.tables.map(item => ({
            ...item,
            appliedAt: item.appliedAt?.toISOString() ?? null,
            workflows: workflows.get(item.id) ?? [],
          })),
        };
      },
    );
    routes.get(
      `${tableBase}/:tableId/rows/page`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'listTableRecordPage',
          params: validation.json(recordParams),
          querystring: validation.json(recordQueryPage),
          response: response(
            z.object({ records: z.array(record), total: z.string().nullable(), nextCursor: z.string().nullable() }),
          ),
        },
      },
      request => {
        const p = recordParams.parse(request.params),
          { revision, after, limit, search, sort, direction, filters } = recordQueryPage.parse(request.query);
        const query = {
          filters: filters === undefined ? [] : filtersJson.parse(filters),
          limit,
          ...(after ? { after } : {}),
          ...(search ? { search } : {}),
          ...(sort ? { sort: { fieldId: sort, direction } } : {}),
        };
        return records.listPage(p.workspaceId, user(request), { tableId: p.tableId, revision, query });
      },
    );
    const revision = z.string().regex(/^[a-f0-9]{40}$/);
    const queryBody = z.object({ revision, request: z.unknown() });
    routes.get(
      `${tableBase}/:tableId/query-capabilities`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'tableQueryCapabilities',
          params: validation.json(recordParams),
          response: response(queryCapabilitiesSchema),
        },
      },
      request => {
        const p = recordParams.parse(request.params);
        return records.capabilities(p.workspaceId, user(request), { tableId: p.tableId });
      },
    );
    routes.post(
      `${tableBase}/:tableId/query/validate`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'validateTableQuery',
          params: validation.json(recordParams),
          body: validation.json(queryBody),
          response: response(queryValidationSchema),
        },
      },
      request => {
        const p = recordParams.parse(request.params),
          body = queryBody.parse(request.body);
        return records.validateQuery(p.workspaceId, user(request), {
          tableId: p.tableId,
          revision: body.revision,
          request: body.request,
        });
      },
    );
    routes.post(
      `${tableBase}/:tableId/query`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'queryTableRecords',
          params: validation.json(recordParams),
          body: validation.json(queryBody),
          response: response(queryResultSchema),
        },
      },
      request => {
        const p = recordParams.parse(request.params),
          body = queryBody.parse(request.body);
        return records.query(p.workspaceId, user(request), {
          tableId: p.tableId,
          revision: body.revision,
          request: body.request,
        });
      },
    );
    const referenceQuery = z.object({
      fieldId: z.uuid(),
      search: z.string().trim().min(1).max(255).optional(),
      ids: z.string().max(3700).optional(),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    });
    routes.get(
      `${tableBase}/:tableId/query/references`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'tableQueryReferences',
          params: validation.json(recordParams),
          querystring: validation.json(referenceQuery),
          response: response(referenceChoicesSchema),
        },
      },
      request => {
        const p = recordParams.parse(request.params),
          query = referenceQuery.parse(request.query);
        return records.references(p.workspaceId, user(request), {
          tableId: p.tableId,
          fieldId: query.fieldId,
          limit: query.limit,
          ...(query.search ? { search: query.search } : {}),
          ...(query.ids ? { ids: query.ids.toLowerCase().split(',') } : {}),
        });
      },
    );
    routes.get(
      `${tableBase}/:tableId/rows`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'listTableRecords',
          params: validation.json(recordParams),
          querystring: validation.json(recordPage),
          response: response(z.array(record)),
        },
      },
      request => {
        const p = recordParams.parse(request.params),
          query = recordPage.parse(request.query);
        return records.list(p.workspaceId, user(request), {
          tableId: p.tableId,
          revision: query.revision,
          limit: query.limit,
          ...(query.after ? { after: query.after } : {}),
          ...(query.ids ? { ids: query.ids.toLowerCase().split(',') } : {}),
        });
      },
    );
    const rowParams = recordParams.extend({ rowId: z.uuid() });
    const reverseParams = rowParams.extend({ fieldId: z.uuid() });
    const reverseFieldPage = z.object({
      fields: z.array(
        z.object({ fieldId: z.uuid(), tableId: z.uuid(), label: z.string(), cardinality: z.enum(['one', 'many']) }),
      ),
      nextCursor: z.uuid().nullable(),
    });
    const reversePage = z.object({
      kind: z.literal('relationship'),
      tableId: z.uuid(),
      cardinality: z.enum(['one', 'many']),
      recordIds: z.array(z.uuid()),
      nextCursor: z.uuid().nullable(),
    });
    routes.get(
      `${tableBase}/:tableId/rows/:rowId/reverse-fields`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'listTableReverseFields',
          params: validation.json(rowParams),
          querystring: validation.json(page),
          response: response(reverseFieldPage),
        },
      },
      request => {
        const p = rowParams.parse(request.params),
          query = page.parse(request.query);
        return records.reverseFields(p.workspaceId, user(request), {
          tableId: p.tableId,
          limit: query.limit,
          ...(query.after ? { after: query.after } : {}),
        });
      },
    );
    routes.get(
      `${tableBase}/:tableId/rows/:rowId/reverse/:fieldId`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'listTableReverseRecords',
          params: validation.json(reverseParams),
          querystring: validation.json(page),
          response: response(reversePage),
        },
      },
      request => {
        const p = reverseParams.parse(request.params),
          query = page.parse(request.query);
        return records.reverse(p.workspaceId, user(request), {
          tableId: p.tableId,
          recordId: p.rowId,
          fieldId: p.fieldId,
          limit: query.limit,
          ...(query.after ? { after: query.after } : {}),
        });
      },
    );
    const requestMutation = z.discriminatedUnion('kind', [
      mutationSchema.options[0].extend({ requestId: z.uuid() }),
      mutationSchema.options[1].extend({ requestId: z.uuid() }),
      mutationSchema.options[2].extend({ requestId: z.uuid() }),
      mutationSchema.options[3].extend({ requestId: z.uuid() }),
    ]);
    routes.post(
      `${tableBase}/:tableId/rows`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'mutateTableRecord',
          params: validation.json(recordParams),
          body: validation.json(requestMutation),
          response: response(recordMutationResultSchema),
        },
      },
      request => {
        const p = recordParams.parse(request.params),
          { requestId, ...input } = requestMutation.parse(request.body);
        if (input.tableId !== p.tableId) throw new z.ZodError([]);
        return recordRequests.mutate(p.workspaceId, user(request), { requestId, mutation: input });
      },
    );
    const requestParams = recordParams.extend({ requestId: z.uuid() });
    routes.get(
      `${tableBase}/:tableId/requests/:requestId`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'tableRecordRequest',
          params: validation.json(requestParams),
          response: response(recordRequestStatusSchema),
        },
      },
      request => {
        const p = requestParams.parse(request.params);
        return recordRequests.status(p.workspaceId, user(request), p.tableId, p.requestId);
      },
    );
    const archiveBody = z.object({ expectedRevision: archivePlanSchema.shape.expectedRevision });
    for (const [kind, operation] of [
      ['archive', 'Archive'],
      ['restore', 'Restore'],
    ] as const) {
      routes.put(
        `${tableBase}/:tableId/${kind}/:requestId`,
        {
          logLevel: 'silent',
          schema: {
            operationId: `${kind}TableV1`,
            params: validation.json(requestParams),
            body: validation.json(archiveBody),
            response: response(proposalStatusSchema),
          },
        },
        async request => {
          const p = requestParams.parse(request.params),
            body = archiveBody.parse(request.body);
          const actor = await dependencies.runtime.transaction(p.workspaceId, executionCompatibility, async tx => {
            return lockAndResolveHuman(tx, user(request));
          });
          const proposed = await proposals.propose(
            p.workspaceId,
            actor,
            p.requestId,
            { conversationId: null, turnId: null, sources: [] },
            { plans: [{ kind, tableId: p.tableId, dependsOn: [], expectedRevision: body.expectedRevision }] },
          );
          if (!('digest' in proposed)) throw new AccessDenied();
          return decisions.decide(p.workspaceId, user(request), null, p.requestId, {
            commandId: p.requestId,
            digest: proposed.digest,
            decision: 'approve',
          });
        },
      );
      routes.get(
        `${tableBase}/:tableId/${kind}/:requestId`,
        {
          logLevel: 'silent',
          schema: {
            operationId: `table${operation}StatusV1`,
            params: validation.json(requestParams),
            response: response(proposalStatusSchema),
          },
        },
        async request => {
          const p = requestParams.parse(request.params);
          const status = await proposals.status(p.workspaceId, user(request), null, p.requestId);
          if (status.plans.length !== 1 || status.plans[0]?.tableId !== p.tableId) throw new AccessDenied();
          return status;
        },
      );
    }
    const historyParams = recordParams.extend({ rowId: z.uuid() });
    const history = z.object({
      id: z.uuid(),
      token: z.uuid(),
      actor: z.unknown(),
      actor_name: z.string().nullable(),
      operation: z.enum(['create', 'update', 'delete', 'restore', 'transform']),
      field_ids: z.array(z.uuid()),
      outcome: z.literal('applied'),
      created_at: z.iso.datetime(),
      recoverable_until: z.iso.datetime(),
      values: valuesSchema.nullable(),
      before_values: valuesSchema.nullable(),
      unavailable_file_ids: z.array(z.uuid()).optional(),
    });
    routes.get(
      `${tableBase}/:tableId/rows/:rowId/history`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'tableRecordHistory',
          params: validation.json(historyParams),
          querystring: validation.json(page),
          response: response(z.array(history)),
        },
      },
      async request => {
        const p = historyParams.parse(request.params),
          query = page.parse(request.query);
        const entries = await records.history(p.workspaceId, user(request), {
          tableId: p.tableId,
          recordId: p.rowId,
          limit: query.limit,
          ...(query.after ? { after: query.after } : {}),
        });
        const actorName = await historyActorNames(
          p.workspaceId,
          user(request),
          entries.map(entry => entry.actor),
        );
        return entries.map(entry => ({
          ...entry,
          actor_name: actorName(entry.actor),
          created_at: entry.created_at.toISOString(),
          recoverable_until: entry.recoverable_until.toISOString(),
        }));
      },
    );
  });
}
