import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  createOAuthOperations,
  resolveRegistryEndpoint,
  searchRegistry,
  MCP_OAUTH_REDIRECT_URI,
  MCP_OAUTH_CLIENT_ID,
  MCP_OAUTH_LOOPBACK_REDIRECT_URI,
} from '../dist/index.js';

const resource = 'https://mcp.example.test/tools';
const issuer = 'https://auth.example.test/tenant';
const binding = {
  resource,
  issuer,
  authorizationEndpoint: `${issuer}/authorize`,
  tokenEndpoint: `${issuer}/token`,
  registrationEndpoint: `${issuer}/register`,
  metadataDocumentSupported: false,
  authMethods: ['none', 'client_secret_basic', 'client_secret_post'],
  scopes: ['read', 'write'],
  authorizationResponseIssuerSupported: true,
};
const client = { clientId: 'explicit-client', authMethod: 'none', issuer };
const metadata = {
  issuer,
  authorization_endpoint: binding.authorizationEndpoint,
  token_endpoint: binding.tokenEndpoint,
  registration_endpoint: binding.registrationEndpoint,
  code_challenge_methods_supported: ['S256'],
  response_types_supported: ['code'],
  token_endpoint_auth_methods_supported: binding.authMethods,
  authorization_response_iss_parameter_supported: true,
};

async function httpFixture(t, handler) {
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = {
      url: new URL(req.url, 'https://fixture.test'),
      method: req.method,
      headers: req.headers,
      body: Buffer.concat(chunks).toString(),
    };
    received.push(request);
    try {
      await handler(request, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const fetcher = (input, init) => {
    const url = new URL(String(input));
    return fetch(`http://127.0.0.1:${server.address().port}${url.pathname}${url.search}`, init);
  };
  return { fetcher, received };
}
const json = (res, body, status = 200) =>
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

test('one OAuth discovery deadline spans every fallback and cancellation stops traversal', async t => {
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    const controller = new AbortController();
    deadlines.push({ milliseconds, controller });
    return controller.signal;
  });
  let requests = 0;
  const operations = createOAuthOperations({
    fetcher: async (_url, init) => {
      requests++;
      if (requests === 1) return new Response(null, { status: 401 });
      if (requests === 2) return new Response('{}', { status: 404 });
      deadlines.find(item => item.milliseconds === 60000).controller.abort();
      assert.equal(init.signal.aborted, true);
      throw new Error('cancelled-private-diagnostic');
    },
  });
  await assert.rejects(operations.discoverOAuth({ endpoint: resource }), { code: 'oauth-discovery-failed' });
  assert.equal(requests, 3);
  assert.equal(deadlines.filter(item => item.milliseconds === 60000).length, 1);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(operations.discoverOAuth({ endpoint: resource, signal: controller.signal }), {
    code: 'oauth-discovery-failed',
  });
  assert.equal(requests, 3);
});

test('real HTTP OAuth discovers resource and issuer then binds PKCE, explicit client and token exchange', async t => {
  const f = await httpFixture(t, (req, res) => {
    if (req.url.pathname === '/tools')
      res.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example.test/resource"' }).end();
    else if (req.url.pathname === '/resource')
      json(res, { resource, authorization_servers: [issuer], scopes_supported: ['read', 'write'] });
    else if (req.url.pathname === '/.well-known/oauth-authorization-server/tenant') json(res, metadata);
    else if (req.url.pathname === '/tenant/token')
      json(res, {
        access_token: 'new-access-token',
        refresh_token: 'refresh-rotation',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'read',
      });
    else json(res, {}, 404);
  });
  const operations = createOAuthOperations({ fetcher: f.fetcher, now: () => new Date('2026-10-02T12:00:00Z') });
  const discovered = await operations.discoverOAuth({ endpoint: resource });
  assert.deepEqual(discovered, binding);
  assert.deepEqual(await operations.registerOAuthClient({ binding, explicit: client }), client);
  const authorization = operations.createOAuthAuthorization({
    binding,
    client,
    state: 's'.repeat(43),
    scope: ['read'],
  });
  const url = new URL(authorization.authorizationUrl);
  assert.equal(url.searchParams.get('resource'), resource);
  assert.equal(url.searchParams.get('redirect_uri'), MCP_OAUTH_REDIRECT_URI);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(
    url.searchParams.get('code_challenge'),
    createHash('sha256').update(authorization.verifier).digest('base64url'),
  );
  const tokens = await operations.exchangeOAuthCode({
    binding,
    client,
    code: 'one-use-code',
    verifier: authorization.verifier,
    responseIssuer: issuer,
    scope: ['read'],
  });
  assert.deepEqual(tokens, {
    accessToken: 'new-access-token',
    refreshToken: 'refresh-rotation',
    expiresAt: '2026-10-02T13:00:00.000Z',
    issuer,
    resource,
    scopes: ['read'],
  });
  const sent = new URLSearchParams(f.received.at(-1).body);
  assert.equal(sent.get('resource'), resource);
  assert.equal(sent.get('code_verifier'), authorization.verifier);
  assert.equal(sent.get('redirect_uri'), MCP_OAUTH_REDIRECT_URI);
  assert.equal(sent.get('client_id'), client.clientId);
});

test('OAuth accepts a resource that advertises more than a hundred scopes and refuses an unbounded list', async t => {
  const many = Array.from({ length: 157 }, (_, i) => `scope:${i}`);
  let advertised = many;
  const f = await httpFixture(t, (req, res) => {
    if (req.url.pathname.includes('oauth-protected-resource'))
      json(res, { resource, authorization_servers: [issuer], scopes_supported: advertised });
    else if (req.url.pathname.includes('oauth-authorization-server')) json(res, metadata);
    else json(res, {}, 404);
  });
  const operations = createOAuthOperations({ fetcher: f.fetcher });
  const discovered = await operations.discoverOAuth({ endpoint: resource });
  assert.deepEqual(discovered.scopes, many);
  const authorization = operations.createOAuthAuthorization({ binding: discovered, client, state: 's'.repeat(43) });
  assert.equal(new URL(authorization.authorizationUrl).searchParams.get('scope'), many.join(' '));
  advertised = Array.from({ length: 513 }, (_, i) => `scope:${i}`);
  await assert.rejects(operations.discoverOAuth({ endpoint: resource }), { code: 'oauth-binding-denied' });
});

test('OAuth treats an origin issuer with and without its trailing slash as the same issuer', async t => {
  const origin = 'https://auth.example.test';
  const f = await httpFixture(t, (req, res) => {
    if (req.url.pathname.includes('oauth-protected-resource'))
      json(res, { resource, authorization_servers: [`${origin}/`] });
    else if (req.url.pathname === '/.well-known/oauth-authorization-server')
      json(res, { ...metadata, issuer: origin, authorization_endpoint: `${origin}/authorize` });
    else json(res, {}, 404);
  });
  const operations = createOAuthOperations({ fetcher: f.fetcher });
  assert.equal((await operations.discoverOAuth({ endpoint: resource })).issuer, origin);
  assert.equal((await operations.discoverOAuth({ endpoint: resource, issuer: origin })).issuer, origin);
});

test('resource mismatch, issuer mix-up, missing PKCE and ambiguous issuer prevent authorization', async t => {
  for (const mode of ['resource', 'issuer', 'pkce', 'ambiguous'])
    await t.test(mode, async t => {
      const f = await httpFixture(t, (req, res) => {
        if (req.url.pathname.includes('oauth-protected-resource'))
          json(res, {
            resource: mode === 'resource' ? 'https://other.example.test/tools' : resource,
            authorization_servers: mode === 'ambiguous' ? [issuer, 'https://other.example.test'] : [issuer],
          });
        else if (req.url.pathname.includes('oauth-authorization-server'))
          json(res, {
            ...metadata,
            ...(mode === 'issuer' ? { issuer: 'https://other.example.test' } : {}),
            ...(mode === 'pkce' ? { code_challenge_methods_supported: ['plain'] } : {}),
          });
        else json(res, {}, 404);
      });
      const operations = createOAuthOperations({ fetcher: f.fetcher });
      await assert.rejects(operations.discoverOAuth({ endpoint: resource }), { code: 'oauth-binding-denied' });
      assert.equal(f.received.filter(req => req.method === 'POST').length, 0);
    });
});

test('registration preference is explicit, advertised metadata, dynamic, then visible requirement', async t => {
  const f = await httpFixture(t, (req, res) =>
    json(res, {
      client_id: 'dynamic-client',
      token_endpoint_auth_method: 'none',
      redirect_uris: [MCP_OAUTH_REDIRECT_URI],
    }),
  );
  const operations = createOAuthOperations({ fetcher: f.fetcher });
  assert.deepEqual(
    await operations.registerOAuthClient({
      binding: { ...binding, metadataDocumentSupported: true },
      explicit: client,
    }),
    client,
  );
  assert.equal(
    (await operations.registerOAuthClient({ binding: { ...binding, metadataDocumentSupported: true } })).clientId,
    MCP_OAUTH_CLIENT_ID,
  );
  assert.equal(f.received.length, 0);
  assert.equal((await operations.registerOAuthClient({ binding })).clientId, 'dynamic-client');
  assert.equal(f.received.length, 1);
  assert.deepEqual(JSON.parse(f.received[0].body).redirect_uris, [MCP_OAUTH_REDIRECT_URI]);
  await assert.rejects(operations.registerOAuthClient({ binding: { ...binding, registrationEndpoint: undefined } }), {
    code: 'oauth-registration-required',
  });
});

test('dynamic registration falls back to a loopback redirect only when the hosted one is refused', async () => {
  const registrations = [];
  const fetcherFor = answer => async (_url, init) => {
    const redirect = JSON.parse(init.body).redirect_uris[0];
    registrations.push(redirect);
    const [status, body] = answer(redirect);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  const registered = redirect => ({
    client_id: 'loopback-client',
    token_endpoint_auth_method: 'none',
    redirect_uris: [redirect],
  });

  const loopback = await createOAuthOperations({
    fetcher: fetcherFor(redirect =>
      redirect === MCP_OAUTH_REDIRECT_URI ? [400, { error: 'invalid_redirect_uri' }] : [201, registered(redirect)],
    ),
  }).registerOAuthClient({ binding });
  assert.deepEqual(registrations, [MCP_OAUTH_REDIRECT_URI, MCP_OAUTH_LOOPBACK_REDIRECT_URI]);
  assert.deepEqual(loopback, {
    clientId: 'loopback-client',
    authMethod: 'none',
    issuer,
    redirectUri: MCP_OAUTH_LOOPBACK_REDIRECT_URI,
  });

  registrations.length = 0;
  await assert.rejects(
    createOAuthOperations({ fetcher: fetcherFor(() => [400, { error: 'invalid_redirect_uri' }]) }).registerOAuthClient({
      binding,
    }),
    { code: 'oauth-registration-rejected' },
  );
  assert.equal(registrations.length, 2);

  registrations.length = 0;
  await assert.rejects(
    createOAuthOperations({ fetcher: fetcherFor(() => [429, { error: 'slow_down' }]) }).registerOAuthClient({
      binding,
    }),
    { code: 'oauth-discovery-failed' },
  );
  assert.deepEqual(registrations, [MCP_OAUTH_REDIRECT_URI]);
});

test('a loopback client authorizes and exchanges its code with the loopback redirect', async () => {
  const exchanged = [];
  const operations = createOAuthOperations({
    fetcher: async (_url, init) => {
      exchanged.push(new URLSearchParams(String(init.body)));
      return new Response(JSON.stringify({ access_token: 'access', token_type: 'Bearer', expires_in: 3600 }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const loopbackClient = { ...client, redirectUri: MCP_OAUTH_LOOPBACK_REDIRECT_URI };
  const authorization = operations.createOAuthAuthorization({ binding, client: loopbackClient, state: 's'.repeat(43) });
  assert.equal(
    new URL(authorization.authorizationUrl).searchParams.get('redirect_uri'),
    MCP_OAUTH_LOOPBACK_REDIRECT_URI,
  );
  assert.equal(authorization.redirectUri, MCP_OAUTH_LOOPBACK_REDIRECT_URI);
  await operations.exchangeOAuthCode({
    binding,
    client: loopbackClient,
    code: 'one-use-code',
    verifier: authorization.verifier,
    redirectUri: authorization.redirectUri,
    responseIssuer: issuer,
  });
  assert.equal(exchanged[0].get('redirect_uri'), MCP_OAUTH_LOOPBACK_REDIRECT_URI);
  await assert.rejects(
    operations.exchangeOAuthCode({
      binding,
      client: loopbackClient,
      code: 'one-use-code',
      verifier: authorization.verifier,
      redirectUri: MCP_OAUTH_REDIRECT_URI,
      responseIssuer: issuer,
    }),
    { code: 'oauth-binding-denied' },
  );
});

test('OAuth discovery cancellation stops metadata fallback traversal with one shared deadline', async t => {
  const entered = Promise.withResolvers();
  const f = await httpFixture(t, (req, res) => {
    if (req.url.pathname === '/tools') json(res, {}, 401);
    else if (req.url.pathname === '/.well-known/oauth-protected-resource/tools') json(res, {}, 404);
    else if (req.url.pathname === '/.well-known/oauth-protected-resource')
      json(res, { resource, authorization_servers: [issuer] });
    else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{');
      entered.resolve();
    }
  });
  const signals = [];
  const controller = new AbortController();
  const operations = createOAuthOperations({
    fetcher: (url, init) => {
      signals.push(init.signal);
      return f.fetcher(url, init);
    },
  });
  const pending = operations.discoverOAuth({ endpoint: resource, signal: controller.signal });
  await entered.promise;
  controller.abort();
  await assert.rejects(pending, { code: 'oauth-discovery-failed' });
  assert.equal(f.received.length, 4);
  assert.equal(
    signals.every(signal => signal.aborted),
    true,
  );
});

test('OAuth operations isolate concurrent clients and rotation without hidden in-memory state', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await httpFixture(t, async (req, res) => {
    const params = new URLSearchParams(req.body);
    if (params.get('refresh_token') === 'first-refresh') {
      entered.resolve();
      await release.promise;
    }
    json(res, {
      access_token: `${params.get('client_id')}-access`,
      refresh_token: `${params.get('client_id')}-rotated`,
      token_type: 'Bearer',
      expires_in: 60,
    });
  });
  const operations = createOAuthOperations({ fetcher: f.fetcher });
  const first = operations.refreshOAuthToken({
    binding,
    client: { ...client, clientId: 'first' },
    refreshToken: 'first-refresh',
    scope: ['read'],
  });
  await entered.promise;
  const second = await operations.refreshOAuthToken({
    binding,
    client: { ...client, clientId: 'second' },
    refreshToken: 'second-refresh',
    scope: ['write'],
  });
  release.resolve();
  assert.equal((await first).accessToken, 'first-access');
  assert.equal(second.accessToken, 'second-access');
  assert.equal(second.refreshToken, 'second-rotated');
  assert.deepEqual(second.scopes, ['write']);
  assert.deepEqual(
    f.received.map(req => new URLSearchParams(req.body).get('resource')),
    [resource, resource],
  );
});

test('OAuth errors cannot reflect codes, client secrets, refresh tokens or private remote errors', async t => {
  const f = await httpFixture(t, (_req, res) =>
    json(
      res,
      { error: 'invalid_grant', error_description: 'one-use-code client-private-secret refresh-private-secret' },
      400,
    ),
  );
  const operations = createOAuthOperations({ fetcher: f.fetcher });
  await assert.rejects(
    operations.exchangeOAuthCode({
      binding,
      client: { ...client, authMethod: 'client_secret_post', clientSecret: 'client-private-secret' },
      code: 'one-use-code',
      verifier: 'v'.repeat(43),
      responseIssuer: issuer,
    }),
    error => {
      assert.equal(error.message, 'mcp-oauth-token-failed');
      assert.equal(error.cause, undefined);
      assert.equal(JSON.stringify(error).includes('private-secret'), false);
      return true;
    },
  );
  await assert.rejects(operations.refreshOAuthToken({ binding, client, refreshToken: 'refresh-private-secret' }), {
    code: 'oauth-token-failed',
  });
  await assert.rejects(
    operations.exchangeOAuthCode({
      binding,
      client,
      code: 'one-use-code',
      verifier: 'v'.repeat(43),
      responseIssuer: 'https://wrong.example',
    }),
    { code: 'oauth-binding-denied' },
  );
  await assert.rejects(
    operations.exchangeOAuthCode({ binding, client, code: 'one-use-code', verifier: 'v'.repeat(43) }),
    { code: 'oauth-binding-denied' },
  );
  assert.equal(f.received.length, 2);
});

function record(name, { status = 'active', endpoint = 'https://mcp.example.test/tools', headers, version = '1' } = {}) {
  return {
    server: {
      name,
      version,
      description: `Tools for ${name}`,
      remotes: [{ type: 'streamable-http', url: endpoint, ...(headers ? { headers } : {}) }],
    },
    _meta: {
      'io.modelcontextprotocol.registry/official': { status, updatedAt: '2026-10-02T00:00:00Z', isLatest: true },
    },
  };
}

const answering = servers => ({ fetcher: async () => Response.json({ servers, metadata: {} }) });

test('Registry search filters unsafe endpoints, marks authentication and resolves templates', async () => {
  const found = await searchRegistry(
    'org',
    answering([
      record('org/public'),
      record('org/private', { endpoint: 'http://127.0.0.1' }),
      record('org/template', {
        endpoint: 'https://{tenant}.example.test/tools',
        headers: [{ name: 'Authorization', isRequired: true, isSecret: true, value: 'do-not-copy' }],
      }),
    ]),
  );
  assert.deepEqual(
    found.map(entry => [entry.name, entry.authentication, entry.compatibility]),
    [
      ['org/public', 'unknown', 'unverified'],
      ['org/template', 'headers-required', 'template-required'],
    ],
  );
  assert.equal(JSON.stringify(found).includes('do-not-copy'), false);
  assert.equal(
    resolveRegistryEndpoint('https://{tenant}.example.test/tools', { tenant: 'acme' }),
    'https://acme.example.test/tools',
  );
  assert.throws(() => resolveRegistryEndpoint('https://{tenant}.example.test/tools', { tenant: 'private@evil' }), {
    code: 'endpoint-denied',
  });
  assert.throws(() => resolveRegistryEndpoint('https://{tenant}.example.test/tools', {}), { code: 'endpoint-denied' });
});

test('Registry search keeps packages with many variables and leaves out only records outside its bounds', async () => {
  const variables = count => Array.from({ length: count }, (_, index) => ({ name: `SETTING_${index}` }));
  const packaged = record('org/many-settings');
  packaged.server.packages = [
    {
      registryType: 'npm',
      identifier: '@org/many-settings',
      version: '1.0.0',
      transport: { type: 'stdio' },
      environmentVariables: variables(133),
    },
  ];
  const oversized = record('org/oversized');
  oversized.server.packages = [{ ...packaged.server.packages[0], environmentVariables: variables(1025) }];
  const found = await searchRegistry('org', answering([packaged, oversized, record('org/plain')]));
  assert.deepEqual(
    found.map(entry => entry.id),
    ['org/many-settings@1:0', 'org/many-settings@1:package:0', 'org/plain@1:0'],
  );
  assert.equal(found[1].package.environment.length, 20);
});

test('Registry search refuses unusable replies without repeating what they said', async t => {
  const stale = record('org/not-latest');
  stale._meta['io.modelcontextprotocol.registry/official'].isLatest = false;
  const page = text => new Response(text, { headers: { 'content-type': 'application/json' } });
  for (const [name, code, response] of [
    ['wrong type', 'catalog-response', () => new Response('PRIVATE', { headers: { 'content-type': 'text/plain' } })],
    ['invalid JSON', 'catalog-invalid-schema', () => page('PRIVATE')],
    ['not the latest version', 'catalog-invalid-schema', () => Response.json({ servers: [stale], metadata: {} })],
    ['oversized', 'catalog-byte-limit', () => page(' '.repeat(2 * 1024 * 1024 + 1))],
  ])
    await t.test(name, () =>
      assert.rejects(searchRegistry('org', { fetcher: async () => response() }), error => {
        assert.equal(error.code, code);
        assert.doesNotMatch(String(error), /PRIVATE/);
        return true;
      }),
    );
});

test('Registry search writes spaces as hyphens, because registry names have none', async () => {
  const searches = [];
  await searchRegistry(' Google  Drive ', {
    fetcher: async url => {
      searches.push(url.searchParams.get('search'));
      return Response.json({ servers: [], metadata: {} });
    },
  });
  assert.deepEqual(searches, ['Google-Drive']);
});

test('Registry search finds nothing, without a request, for names shorter than the registry accepts', async () => {
  const fetcher = async () => assert.fail('the registry refuses fewer than three characters');
  for (const query of ['', '  ', 'ab', ' ab ']) assert.deepEqual(await searchRegistry(query, { fetcher }), []);
});

test('Registry search asks the registry once and keeps only usable remote endpoints', async () => {
  const meta = status => ({
    'io.modelcontextprotocol.registry/official': { status, updatedAt: '2026-10-01T00:00:00Z', isLatest: true },
  });
  const server = (name, status, remotes) => ({
    server: { name, version: '1.0.0', description: `${name} server`, remotes },
    _meta: meta(status),
  });
  const urls = [];
  const found = await searchRegistry('  posthog  ', {
    fetcher: async url => {
      urls.push(String(url));
      return Response.json({
        servers: [
          server('io.github.PostHog/mcp', 'active', [
            { type: 'streamable-http', url: 'https://mcp.posthog.com/mcp' },
            { type: 'sse', url: 'https://mcp.posthog.com/sse' },
          ]),
          server('example/local', 'active', [{ type: 'streamable-http', url: 'http://127.0.0.1/mcp' }]),
          server('example/gone', 'deleted', [{ type: 'streamable-http', url: 'https://gone.example.com/mcp' }]),
        ],
        metadata: {},
      });
    },
  });
  assert.deepEqual(urls, [
    'https://registry.modelcontextprotocol.io/v0.1/servers?search=posthog&version=latest&limit=30',
  ]);
  assert.deepEqual(
    found.map(entry => [entry.name, entry.endpoint, entry.transport, entry.status]),
    [
      ['io.github.PostHog/mcp', 'https://mcp.posthog.com/mcp', 'streamable-http', 'active'],
      ['io.github.PostHog/mcp', 'https://mcp.posthog.com/sse', 'sse', 'active'],
    ],
  );
  await assert.rejects(searchRegistry('posthog', { fetcher: async () => new Response('busy', { status: 503 }) }), {
    code: 'catalog-http',
  });
  await assert.rejects(searchRegistry('posthog', { fetcher: async () => Response.json({ servers: 'nope' }) }), {
    code: 'catalog-invalid-schema',
  });
});
