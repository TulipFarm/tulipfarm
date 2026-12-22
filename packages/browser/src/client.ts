import {
  browserActionResultSchema,
  browserHostErrorSchema,
  browserSessionStateSchema,
  type BrowserAction,
  type BrowserActionResult,
  type BrowserHostErrorCode,
  type BrowserInputs,
  type BrowserLoadLogin,
  type BrowserNeedsPerson,
  type BrowserSessionState,
  type BrowserSiteState,
  type BrowserTypeSecret,
  type BrowserUpload,
  browserSiteStateSchema,
} from './contracts.ts';

export class BrowserHostError extends Error {
  readonly code: BrowserHostErrorCode | 'unavailable';
  readonly status: number;
  readonly position: number | undefined;
  constructor(code: BrowserHostErrorCode | 'unavailable', message: string, status = 0, position?: number) {
    super(message);
    this.name = 'BrowserHostError';
    this.code = code;
    this.status = status;
    this.position = position;
  }
}

export type BrowserHostConnection = {
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
};

export type BrowserHostSessionRouter = {
  open(
    sessionId: string,
    options?: {
      readonly workspaceId?: string | undefined;
      readonly memoryMiB?: number | undefined;
      readonly cpuMillis?: number | undefined;
    },
    signal?: AbortSignal,
  ): Promise<BrowserHostConnection>;
  resolve(sessionId: string, signal?: AbortSignal): Promise<BrowserHostConnection | null>;
  close(sessionId: string, signal?: AbortSignal): Promise<void>;
};

export type BrowserHostClient = ReturnType<typeof createBrowserHostClient>;

const isRouter = (target: BrowserHostConnection | BrowserHostSessionRouter): target is BrowserHostSessionRouter =>
  'open' in target && typeof target.open === 'function';

export function createBrowserHostClient(
  target: BrowserHostConnection | BrowserHostSessionRouter,
  fetchImpl: typeof fetch = fetch,
) {
  const router = isRouter(target) ? target : undefined;
  const staticConnection = isRouter(target) ? undefined : target;

  async function resolveOpen(
    sessionId: string,
    options: {
      readonly workspaceId?: string | undefined;
      readonly memoryMiB?: number | undefined;
      readonly cpuMillis?: number | undefined;
    },
    timeoutMs: number,
  ): Promise<BrowserHostConnection> {
    if (staticConnection) return staticConnection;
    try {
      return await router!.open(
        sessionId,
        {
          ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
          ...(options.memoryMiB !== undefined ? { memoryMiB: options.memoryMiB } : {}),
          ...(options.cpuMillis !== undefined ? { cpuMillis: options.cpuMillis } : {}),
        },
        AbortSignal.timeout(timeoutMs),
      );
    } catch (error) {
      if (error instanceof BrowserHostError) throw error;
      throw new BrowserHostError('unavailable', `The browser host could not be reached: ${(error as Error).message}`);
    }
  }

  async function resolveExisting(
    sessionId: string,
    signal: AbortSignal,
    allowMissing = false,
  ): Promise<BrowserHostConnection | null> {
    if (staticConnection) return staticConnection;
    let resolved: BrowserHostConnection | null;
    try {
      resolved = await router!.resolve(sessionId, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof BrowserHostError) throw error;
      throw new BrowserHostError('unavailable', `The browser host could not be reached: ${(error as Error).message}`);
    }
    if (!resolved && !allowMissing)
      throw new BrowserHostError('session-not-found', 'The browser session is closed.', 404);
    return resolved;
  }

  async function request(
    connection: BrowserHostConnection,
    method: string,
    path: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    try {
      return await fetchImpl(new URL(path, connection.endpoint).toString(), {
        ...init,
        method,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new BrowserHostError('unavailable', `The browser host could not be reached: ${(error as Error).message}`);
    }
  }

  async function failure(response: Response): Promise<BrowserHostError> {
    if (response.status === 401 || response.status === 403)
      return new BrowserHostError('unavailable', 'The browser host refused this service', response.status);
    const parsed = browserHostErrorSchema.safeParse(await response.json().catch(() => null));
    if (parsed.success) return new BrowserHostError(parsed.data.error, parsed.data.message, response.status);
    return new BrowserHostError('unavailable', `The browser host answered ${response.status}`, response.status);
  }

  async function call(
    connection: BrowserHostConnection,
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 60_000,
    bytes?: Uint8Array,
  ): Promise<unknown> {
    const response = await request(
      connection,
      method,
      path,
      bytes
        ? {
            headers: { ...connection.headers, 'content-type': 'application/octet-stream' },
            body: bytes as Uint8Array<ArrayBuffer>,
          }
        : {
            headers: { ...connection.headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          },
      timeoutMs,
    );
    const text = await response.text().catch(() => '');
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      if (response.ok) throw new BrowserHostError('unavailable', 'The browser host answered with an unreadable body');
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403)
        throw new BrowserHostError('unavailable', 'The browser host refused this service', response.status);
      const parsed = browserHostErrorSchema.safeParse(json);
      if (parsed.success)
        throw new BrowserHostError(parsed.data.error, parsed.data.message, response.status, parsed.data.position);
      throw new BrowserHostError('unavailable', `The browser host answered ${response.status}`, response.status);
    }
    return json;
  }

  const session = (sessionId: string) => `/v1/sessions/${encodeURIComponent(sessionId)}`;

  return {
    async open(
      sessionId: string,
      options: {
        allowedSites?: readonly string[] | undefined;
        hardDeadline?: number | undefined;
        workspaceId?: string | undefined;
        memoryMiB?: number | undefined;
        cpuMillis?: number | undefined;
      } = {},
    ): Promise<BrowserSessionState> {
      const connection = await resolveOpen(
        sessionId,
        { workspaceId: options.workspaceId, memoryMiB: options.memoryMiB, cpuMillis: options.cpuMillis },
        180_000,
      );
      return browserSessionStateSchema.parse(
        await call(
          connection,
          'POST',
          options.hardDeadline === undefined ? '/v1/sessions' : '/v1/bounded-sessions',
          {
            sessionId,
            hardDeadline: options.hardDeadline,
            ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
            ...(options.allowedSites?.length ? { allowedSites: options.allowedSites } : {}),
          },
          120_000,
        ),
      );
    },
    async state(sessionId: string): Promise<BrowserSessionState | null> {
      const connection = await resolveExisting(sessionId, AbortSignal.timeout(60_000), true);
      if (!connection) return null;
      try {
        return browserSessionStateSchema.parse(await call(connection, 'GET', session(sessionId)));
      } catch (error) {
        if (error instanceof BrowserHostError && error.code === 'session-not-found') return null;
        throw error;
      }
    },
    async act(sessionId: string, action: BrowserAction): Promise<BrowserActionResult> {
      const connection = (await resolveExisting(sessionId, AbortSignal.timeout(90_000)))!;
      return browserActionResultSchema.parse(
        await call(connection, 'POST', `${session(sessionId)}/actions`, action, 90_000),
      );
    },
    async typeSecret(sessionId: string, input: BrowserTypeSecret): Promise<BrowserActionResult> {
      const connection = (await resolveExisting(sessionId, AbortSignal.timeout(90_000)))!;
      return browserActionResultSchema.parse(
        await call(connection, 'POST', `${session(sessionId)}/secrets`, input, 90_000),
      );
    },
    async upload(sessionId: string, upload: BrowserUpload, bytes: Uint8Array): Promise<BrowserActionResult> {
      const connection = (await resolveExisting(sessionId, AbortSignal.timeout(180_000)))!;
      const query = new URLSearchParams({ ref: upload.ref, name: upload.name, mediaType: upload.mediaType });
      return browserActionResultSchema.parse(
        await call(connection, 'POST', `${session(sessionId)}/files?${query}`, undefined, 180_000, bytes),
      );
    },
    async download(sessionId: string, downloadId: string): Promise<{ name: string; bytes: Uint8Array }> {
      const connection = (await resolveExisting(sessionId, AbortSignal.timeout(180_000)))!;
      const response = await request(
        connection,
        'GET',
        `${session(sessionId)}/downloads/${encodeURIComponent(downloadId)}`,
        { headers: connection.headers },
        180_000,
      );
      if (!response.ok) throw await failure(response);
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        throw new BrowserHostError('unavailable', `The download could not be read: ${(error as Error).message}`);
      }
      return { name: decodeURIComponent(response.headers.get('x-download-name') ?? 'download'), bytes };
    },
    async needsPerson(sessionId: string, requestInput: BrowserNeedsPerson): Promise<BrowserSessionState> {
      const connection = (await resolveExisting(sessionId, AbortSignal.timeout(60_000)))!;
      return browserSessionStateSchema.parse(
        await call(connection, 'POST', `${session(sessionId)}/needs-person`, requestInput),
      );
    },
    async loadLogin(sessionId: string, login: BrowserLoadLogin): Promise<BrowserSessionState> {
      const connection = (await resolveExisting(sessionId, AbortSignal.timeout(60_000)))!;
      return browserSessionStateSchema.parse(await call(connection, 'POST', `${session(sessionId)}/logins`, login));
    },
    async loadStorageState(sessionId: string, state: BrowserSiteState): Promise<BrowserSessionState> {
      const connection = (await resolveExisting(sessionId, AbortSignal.timeout(60_000)))!;
      return browserSessionStateSchema.parse(
        await call(connection, 'POST', `${session(sessionId)}/storage-state`, state),
      );
    },
    async storageState(sessionId: string): Promise<BrowserSiteState> {
      const connection = (await resolveExisting(sessionId, AbortSignal.timeout(60_000)))!;
      return browserSiteStateSchema.parse(await call(connection, 'GET', `${session(sessionId)}/storage-state`));
    },
    async siteState(sessionId: string, site: string): Promise<BrowserSiteState> {
      const connection = (await resolveExisting(sessionId, AbortSignal.timeout(60_000)))!;
      return browserSiteStateSchema.parse(await call(connection, 'POST', `${session(sessionId)}/site-state`, { site }));
    },
    async input(sessionId: string, input: BrowserInputs): Promise<void> {
      const connection = (await resolveExisting(sessionId, AbortSignal.timeout(10_000)))!;
      await call(connection, 'POST', `${session(sessionId)}/input`, input, 10_000);
    },
    async close(sessionId: string): Promise<void> {
      if (router) {
        try {
          await router.close(sessionId, AbortSignal.timeout(60_000));
        } catch (error) {
          if (error instanceof BrowserHostError) {
            if (error.code === 'session-not-found') return;
            throw error;
          }
          throw new BrowserHostError(
            'unavailable',
            `The browser host could not be reached: ${(error as Error).message}`,
          );
        }
        return;
      }
      try {
        await call(staticConnection!, 'DELETE', session(sessionId));
      } catch (error) {
        if (!(error instanceof BrowserHostError && error.code === 'session-not-found')) throw error;
      }
    },
    async frames(sessionId: string, signal: AbortSignal): Promise<Response> {
      const connection = (await resolveExisting(sessionId, signal))!;
      let response: Response;
      try {
        response = await fetchImpl(new URL(`${session(sessionId)}/frames`, connection.endpoint).toString(), {
          headers: connection.headers,
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new BrowserHostError('unavailable', `The browser host could not be reached: ${(error as Error).message}`);
      }
      if (!response.ok || !response.body) throw await failure(response);
      return response;
    },
  };
}
