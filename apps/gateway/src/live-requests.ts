import type { AppId, AppReleaseId } from '@tulipfarm/apps';
import type { LiveAppRequest, RequestHandle } from '@tulipfarm/apps/store';

export type ServedApp = { readonly workspaceId: string; readonly appId: AppId };

export type LiveRequestStore = {
  readonly dataRelease: (app: ServedApp) => Promise<AppReleaseId | null>;
  readonly mint: (request: LiveAppRequest) => Promise<RequestHandle>;
  readonly renew: (handle: RequestHandle) => Promise<boolean>;
  readonly close: (handle: RequestHandle) => Promise<void>;
  readonly sweep: () => Promise<number>;
};

export type LiveRequest = { readonly handle: Promise<RequestHandle | null>; readonly close: () => void };

export function openLiveRequest(
  store: LiveRequestStore,
  app: ServedApp,
  options: { readonly renewMs: number; readonly gone: () => boolean; readonly log: (error: unknown) => void },
): LiveRequest {
  let closed = false;
  let renewing: NodeJS.Timeout | undefined;
  const end = (handle: RequestHandle) => store.close(handle).catch(options.log);
  const handle = (async () => {
    const releaseId = await store.dataRelease(app);
    return releaseId && (await store.mint({ ...app, releaseId }));
  })().then(
    minted => {
      if (!minted) return null;
      if (closed || options.gone()) {
        closed = true;
        void end(minted);
        return null;
      }
      let pending = false;
      renewing = setInterval(() => {
        if (options.gone()) return live.close();
        if (pending) return;
        pending = true;
        store
          .renew(minted)
          .then(renewed => {
            if (!renewed) clearInterval(renewing);
          }, options.log)
          .finally(() => (pending = false));
      }, options.renewMs).unref();
      return minted;
    },
    error => {
      options.log(error);
      return null;
    },
  );
  const live: LiveRequest = {
    handle,
    close() {
      if (closed) return;
      closed = true;
      clearInterval(renewing);
      void handle.then(minted => minted && end(minted));
    },
  };
  return live;
}
