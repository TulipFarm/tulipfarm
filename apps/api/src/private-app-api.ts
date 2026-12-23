import type { FastifyInstance, FastifyRequest } from 'fastify';
import { lockAuthorization } from '@tulipfarm/access';
import {
  isAllowedPrivateAppApiPath,
  normalizePrivateAppApiSubpath,
  privateAppApiPrefix,
  privateAppViewerHeader,
  verifyPrivateAppViewer,
  type PrivateAppViewerClaim,
} from '@tulipfarm/apps';
import { appRole, readApp, type AppTransaction } from '@tulipfarm/apps/store';
import type { createWorkflows } from '@tulipfarm/workflows';
import { startSchema } from '@tulipfarm/workflows/contracts';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import type { AccessTokenScope } from './access-token-secret.ts';
import { createWindows } from './app-data-windows.ts';
import { derivedId, idempotencyKeySchema, type ExternalApi } from './external-api.ts';
import { registerExternalRoutes, requiredIdempotencyKey, uuidParam } from './public-api.ts';
import { problem } from './public-errors.ts';

export async function resolvePrivateAppViewer(
  tx: AppTransaction,
  claim: PrivateAppViewerClaim,
): Promise<ResolvedPrivateAppViewer | null> {
  await lockAuthorization(tx);
  const { rows } = await tx.client.query<{ user_id: string; role: string }>(
    `SELECT user_id,role FROM ${qualified(tx.schema, 'tf_memberships')} WHERE id=$1 AND removed_at IS NULL`,
    [claim.membershipId],
  );
  const member = rows[0];
  if (!member) return null;
  const app = await readApp(tx, claim.appId);
  if (app?.kind !== 'private' || app.archivedAt || app.stops.disabledAt) return null;
  if (claim.mode === 'live' && (!app.liveReleaseId || app.stops.editorPausedAt)) return null;
  const role = member.role === 'admin' ? 'edit' : await appRole(tx, claim.appId, claim.membershipId);
  if (!role) return null;
  return {
    userId: member.user_id,
    membershipId: claim.membershipId,
    workspaceId: claim.workspaceId,
    appId: claim.appId,
    appRole: role,
    mode: claim.mode,
  };
}

export type ResolvedPrivateAppViewer = {
  readonly userId: string;
  readonly membershipId: string;
  readonly workspaceId: string;
  readonly appId: string;
  readonly appRole: 'use' | 'edit';
  readonly mode: 'draft' | 'live';
};

const viewerScopes = new Set<AccessTokenScope>([
  'tables:read',
  'tables:write',
  'files:read',
  'files:write',
  'agents:run',
]);
const viewerRequestsPerMinute = 600;

export type PrivateAppApiDependencies = {
  readonly secret: Buffer;
  readonly resolveViewer: (claim: PrivateAppViewerClaim) => Promise<ResolvedPrivateAppViewer | null>;
  readonly api: ExternalApi;
  readonly workflows: Pick<
    ReturnType<typeof createWorkflows>,
    'list' | 'definition' | 'start' | 'history' | 'runDetail'
  >;
};

export function registerPrivateAppApi(app: FastifyInstance, dependencies: PrivateAppApiDependencies) {
  const viewers = new WeakMap<FastifyRequest, ResolvedPrivateAppViewer>();
  const windows = createWindows({ max: viewerRequestsPerMinute, windowMs: 60_000 });
  const viewerOf = (request: FastifyRequest) => {
    const viewer = viewers.get(request);
    if (!viewer) throw new Error('Private app request without an admitted viewer');
    return viewer;
  };
  const writeKey = (request: FastifyRequest, key: string) =>
    derivedId('private-app', viewerOf(request).appId, idempotencyKeySchema.parse(key));

  app.register(
    async routes => {
      routes.addHook('onRoute', route => {
        route.schema = { ...route.schema, hide: true };
      });
      routes.addHook('onRequest', async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        const claim = verifyPrivateAppViewer(dependencies.secret, request.headers[privateAppViewerHeader]);
        if (!claim) return reply.code(404).send(problem('not-found'));
        const pathname = request.url.split('?')[0]!.slice(routes.prefix.length);
        const subpath = normalizePrivateAppApiSubpath(`${privateAppApiPrefix}${pathname}`);
        if (!subpath || !isAllowedPrivateAppApiPath(request.method, subpath))
          return reply.code(403).send(problem('capability-not-allowed', 'Private apps cannot use this endpoint.'));
        const wait = windows.spend(`${claim.appId}/${claim.membershipId}`);
        if (wait > 0) {
          const seconds = Math.ceil(wait / 1000);
          return reply
            .code(429)
            .header('Retry-After', String(seconds))
            .send(
              problem(
                'rate-limit-exceeded',
                `Each person may make ${viewerRequestsPerMinute} requests a minute in an app. Retry in ${seconds} s.`,
              ),
            );
        }
        const viewer = await dependencies.resolveViewer(claim);
        if (!viewer || (claim.mode === 'draft' && viewer.appRole !== 'edit'))
          return reply.code(403).send(problem('forbidden', 'You no longer have access to this app.'));
        viewers.set(request, viewer);
      });

      registerExternalRoutes(routes, {
        api: dependencies.api,
        base: '',
        tasksPath: '/agents/tasks',
        principal: request => {
          const { workspaceId, userId } = viewerOf(request);
          return { workspaceId, userId, scopes: viewerScopes, tableIds: null };
        },
        writeKey,
        notFound: 'No such endpoint.',
      });
      routes.get('/me', async request => viewerOf(request));
      registerWorkflowRoutes(routes, dependencies.workflows, viewerOf, writeKey);
    },
    { prefix: '/private-app-api' },
  );
}

function registerWorkflowRoutes(
  routes: FastifyInstance,
  workflows: PrivateAppApiDependencies['workflows'],
  viewerOf: (request: FastifyRequest) => ResolvedPrivateAppViewer,
  writeKey: (request: FastifyRequest, key: string) => string,
) {
  routes.get('/workflows', async request => {
    const viewer = viewerOf(request);
    const items = await workflows.list(viewer.workspaceId, viewer.userId);
    return {
      workflows: items.map(item => ({
        id: item.id,
        name: item.definition.name,
        enabled: item.enabled,
        canRun: item.capabilities.invoke,
      })),
    };
  });
  routes.get('/workflows/:workflowId', async request => {
    const viewer = viewerOf(request);
    const view = await workflows.definition(viewer.workspaceId, viewer.userId, uuidParam(request, 'workflowId'));
    return { id: view.workflowId, revision: view.revision, definition: view.definition };
  });
  routes.post('/workflows/:workflowId/runs', async (request, reply) => {
    const viewer = viewerOf(request);
    const workflowId = uuidParam(request, 'workflowId');
    const { input } = startSchema.pick({ input: true }).parse(request.body);
    const started = await workflows.start(viewer.workspaceId, viewer.userId, workflowId, {
      requestId: derivedId('workflow-run', workflowId, writeKey(request, requiredIdempotencyKey(request))),
      input,
    });
    return reply.code(202).send(started);
  });
  routes.get('/workflows/:workflowId/runs', async request => {
    const viewer = viewerOf(request);
    const page = await workflows.history(
      viewer.workspaceId,
      viewer.userId,
      uuidParam(request, 'workflowId'),
      request.query,
    );
    return { runs: page.runs.map(({ steps: _steps, ...run }) => run), nextCursor: page.nextCursor };
  });
  routes.get('/workflows/:workflowId/runs/:runId', async request => {
    const viewer = viewerOf(request);
    const { run } = await workflows.runDetail(
      viewer.workspaceId,
      viewer.userId,
      uuidParam(request, 'workflowId'),
      uuidParam(request, 'runId'),
    );
    return run;
  });
}
