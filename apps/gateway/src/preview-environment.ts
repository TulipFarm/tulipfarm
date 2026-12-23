import type { Pool } from 'pg';
import { previewHosts, privateAppViewerHeader, signPrivateAppViewer } from '@tulipfarm/apps';
import { readAppObject, readPreviewSession, readPreviewTarget, redeemPreviewTicket } from '@tulipfarm/apps/store';
import { AppHostUnavailableError, appHost } from '@tulipfarm/extensions';
import { objectStorageClient } from '@tulipfarm/workspaces/object-storage';
import { commonCompatibility, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import type { PreviewGatewayDependencies } from './preview.ts';

export type PreviewStorage = {
  readonly pool: Pick<Pool, 'query'>;
  readonly runtime: Pick<ReturnType<typeof createWorkspaceRuntime>, 'transaction'>;
};

export function previewGatewayFromEnvironment(
  env: NodeJS.ProcessEnv,
  shellOrigin: string,
  storage: () => PreviewStorage | undefined,
): PreviewGatewayDependencies | null {
  const bucket = env.TULIPFARM_OBJECT_STORAGE_APPS_BUCKET;
  if (!env.TULIPFARM_APP_PREVIEW_DOMAIN?.trim() || !bucket) return null;
  const { domain, prefix } = previewHosts(env.TULIPFARM_APP_PREVIEW_DOMAIN, env.TULIPFARM_APP_SITES_DOMAIN);
  const objects = { client: objectStorageClient(env), bucket };
  const ready = () => {
    const found = storage();
    if (!found) throw new Error('Workspace storage is unavailable');
    return found;
  };
  const apiOrigin = (env.TULIPFARM_INTERNAL_API_ORIGIN ?? '').trim().replace(/\/+$/, '');
  const viewerSecret = (env.TULIPFARM_PRIVATE_APP_VIEWER_SECRET ?? '').trim();
  const privateApi: PreviewGatewayDependencies['privateApi'] =
    apiOrigin && viewerSecret
      ? async input => {
          const token = signPrivateAppViewer(Buffer.from(viewerSecret, 'utf8'), {
            workspaceId: input.session.workspaceId,
            appId: input.session.appId,
            membershipId: input.session.membershipId,
            mode: input.mode,
            mintedAt: Math.floor(Date.now() / 1000),
          });
          const url = `${apiOrigin}/v1/private-app-api${input.subpath}${input.query}`;
          const headers = new Headers();
          if (input.contentType) headers.set('content-type', input.contentType);
          if (input.idempotencyKey) headers.set('idempotency-key', input.idempotencyKey);
          headers.set(privateAppViewerHeader, token);
          const init: RequestInit = { method: input.method, headers, redirect: 'manual' };
          if (input.method !== 'GET' && input.method !== 'HEAD' && input.body) {
            init.body = new Uint8Array(input.body);
          }
          const response = await fetch(url, init);
          const body = Buffer.from(await response.arrayBuffer());
          const outHeaders: Record<string, string> = {};
          for (const name of ['content-type', 'content-disposition', 'content-security-policy', 'retry-after']) {
            const value = response.headers.get(name);
            if (value) outHeaders[name] = value;
          }
          return { status: response.status, headers: outHeaders, body };
        }
      : undefined;
  return {
    domain,
    prefix,
    shellOrigin,
    redeem: (previewKey, ticket) => redeemPreviewTicket(ready().pool, previewKey, ticket),
    session: (previewKey, token) => readPreviewSession(ready().pool, previewKey, token),
    target: session =>
      ready().runtime.transaction(session.workspaceId, commonCompatibility, tx => readPreviewTarget(tx, session)),
    object: key => readAppObject(objects, key),
    async connectHost(input, signal) {
      const host = appHost();
      if (!host.connectHost) throw new AppHostUnavailableError();
      return host.connectHost(input, signal);
    },
    ...(privateApi ? { privateApi } : {}),
  };
}
