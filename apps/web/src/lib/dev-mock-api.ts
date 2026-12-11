export interface MockEventSourceInstance extends EventTarget {
  readonly url: string;
  readonly withCredentials: boolean;
  readyState: number;
  onopen: EventSource['onopen'];
  onmessage: EventSource['onmessage'];
  onerror: EventSource['onerror'];
  close(): void;
}

export interface InstallMockEventSourceOptions {
  passthroughNonV1?: boolean;
  openAsync?: boolean;
  onConnect?: (source: MockEventSourceInstance) => void;
  onClose?: (source: MockEventSourceInstance) => void;
}

export function installMockEventSource(options: InstallMockEventSourceOptions = {}) {
  const NativeEventSource = window.EventSource;
  const openAsync = options.openAsync ?? true;

  class DevMockEventSource extends EventTarget implements MockEventSourceInstance {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSED = 2;
    readonly withCredentials = false;
    readonly url: string = '';
    readyState = 0;
    onopen: EventSource['onopen'] = null;
    onmessage: EventSource['onmessage'] = null;
    onerror: EventSource['onerror'] = null;

    constructor(url: string | URL, init?: EventSourceInit) {
      const target = new URL(String(url), window.location.origin);
      if (options.passthroughNonV1 && !target.pathname.startsWith('/v1/')) {
        return new NativeEventSource(url, init) as unknown as DevMockEventSource;
      }
      super();
      this.url = target.href;
      this.readyState = openAsync ? 0 : 1;
      options.onConnect?.(this);
      if (openAsync) {
        queueMicrotask(() => {
          if (this.readyState === 2) return;
          this.readyState = 1;
          this.dispatchEvent(new Event('open'));
        });
      }
    }

    close() {
      this.readyState = 2;
      options.onClose?.(this);
    }
  }

  window.EventSource = DevMockEventSource as unknown as typeof EventSource;
}

export interface MockFetchRequest {
  url: URL;
  path: string;
  method: string;
  input: RequestInfo | URL;
  init: RequestInit | undefined;
  originalFetch: typeof window.fetch;
}

export interface InstallMockFetchOptions {
  loopbackOnly?: boolean;
  delayMs?: number | (() => number);
}

export function installMockFetch(
  handler: (request: MockFetchRequest) => Promise<Response | null | undefined> | Response | null | undefined,
  options: InstallMockFetchOptions = {},
) {
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin);
    if (!url.pathname.startsWith('/v1/')) return originalFetch(input, init);
    if (options.loopbackOnly && !['localhost', '127.0.0.1'].includes(url.hostname)) {
      return originalFetch(input, init);
    }
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const delayMs = typeof options.delayMs === 'function' ? options.delayMs() : options.delayMs;
    if (delayMs && delayMs > 0) {
      await new Promise(resolve => window.setTimeout(resolve, delayMs));
    }
    const response = await handler({ url, path: url.pathname, method, input, init, originalFetch });
    return response ?? originalFetch(input, init);
  };
}

export function mockEmptyWorkspaceShell(path: string): Response | null {
  if (path === '/v1/user/visit') return Response.json({ firstSession: false });
  if (path.endsWith('/integrations')) return Response.json({ integrations: [] });
  if (path.endsWith('/workspace-mcp/capabilities'))
    return Response.json({
      enabled: false,
      canManageShared: false,
      integrationsEnabled: false,
      dispatchEnabled: false,
    });
  if (path.endsWith('/bud'))
    return Response.json({
      conversationId: null,
      onboarding: 'skipped',
      bubblesEnabled: false,
      outputStyle: 'plain',
      outputStyleCustom: null,
      snoozedUntil: null,
      nudge: null,
      preferences: [],
    });
  if (path.endsWith('/conversations')) return Response.json({ chats: [], nextCursor: null });
  if (path.endsWith('/skills')) return Response.json({ workspace: [], nextCursor: null });
  if (path.endsWith('/tables')) return Response.json({ tables: [], nextCursor: null });
  if (path.endsWith('/last-used') || path.endsWith('/recommendations/events'))
    return new Response(null, { status: 204 });
  return null;
}

export interface ReadOnlyWorkspacePreviewMockOptions {
  id: string;
  slug: string;
  name: string;
  createdAt: string;
  sessionId?: string;
  user?: { id: string; name: string; email: string };
  role?: string;
  manageGovernance?: boolean;
  readOnlyError: string;
  notFoundError: string;
  eventSource?: boolean;
  passthroughNonV1EventSource?: boolean;
  extraGetRoutes?: (path: string) => Response | null;
}

export function installReadOnlyWorkspacePreviewMock(options: ReadOnlyWorkspacePreviewMockOptions) {
  const workspace = {
    id: options.id,
    slug: options.slug,
    name: options.name,
    status: 'ready',
    createdAt: options.createdAt,
    soulCommit: 'a'.repeat(40),
  };
  const user = options.user ?? { id: 'mock', name: 'Demo user', email: 'mock@example.test' };
  const sessionId = options.sessionId ?? options.slug;

  if (options.eventSource) {
    installMockEventSource(options.passthroughNonV1EventSource ? { passthroughNonV1: true, openAsync: false } : {});
  }

  installMockFetch(({ path, method }) => {
    if (path === '/v1/user/visit') return Response.json({ firstSession: false });
    if (method !== 'GET') return Response.json({ error: options.readOnlyError }, { status: 403 });
    if (path === '/v1/auth/get-session')
      return Response.json({
        session: { id: sessionId, userId: user.id },
        user,
      });
    if (path === '/v1/workspaces') return Response.json([workspace]);
    if (path === `/v1/workspaces/${options.slug}`) return Response.json(workspace);
    if (path.endsWith('/governance/me'))
      return Response.json({
        membershipId: options.id,
        role: options.role ?? 'member',
        teams: [],
        capabilities: { manageGovernance: options.manageGovernance ?? false, canLeave: false },
      });
    const extra = options.extraGetRoutes?.(path);
    if (extra) return extra;
    return Response.json({ error: options.notFoundError }, { status: 404 });
  });
}
