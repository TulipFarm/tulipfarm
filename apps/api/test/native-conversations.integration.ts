import { chatDocumentText, type ChatDocument } from '@tulipfarm/conversations/rich-content';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect as dial, createServer as listenTcp, type AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { escapeIdentifier, escapeLiteral } from 'pg';
import { createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import {
  AccessDenied,
  deferRemoteSourceChecks,
  remoteSourceCheckDeadline,
  requireProtectedSource,
  SourceAuthorizationUnavailable,
  sourceDependencySchema,
} from '@tulipfarm/access';
import { githubCompatibility } from '@tulipfarm/github';
import { withGitHubSourceAuthorization } from '@tulipfarm/github/source-runtime';
import { lockRolloutTarget } from '../../../packages/workspace-storage/src/migrations.ts';
import {
  fixture,
  markWorkspaceReady,
  denied,
  connect,
} from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { encryptCredential } from '../../../packages/workspaces/src/credentials.ts';
import { credentialCipher as personalCipher } from '../../../packages/github/src/credentials.ts';
import { configurationHash } from '../../../packages/github/src/provider.ts';
import { credentialCipher as teamCipher } from '../../../packages/integrations/src/credentials.ts';
import { readMigrations } from '../../database/src/migrations.ts';
import { apiBinary } from '../src/api-binary.ts';
import { mintAccessToken } from '../src/access-token-secret.ts';
import { knowledgeUncheckedReply } from '@tulipfarm/conversations';
import { toolNarration } from '@tulipfarm/conversations/tool-narration';
import { logsOrigin, personalReadCases, readCasesProvider, runReadCases, teamReadCases } from './history-read-cases.ts';
import { seedReceipts, sitesDomain } from './history-receipt-cases.ts';
import { rustFront } from './rust-front.ts';
import { chatSchema } from '@tulipfarm/conversations/contracts';
import { planListItemSchema } from '@tulipfarm/agents/plan-contracts';

test('the public listener owns conversation reads and matches Fastify history', async t => {
  const old = { ...process.env };
  const db = await fixture();
  const url = new URL(db.connectionString);
  url.username = `entry_${randomUUID().replaceAll('-', '')}`;
  url.password = randomBytes(32).toString('hex');
  const role = escapeIdentifier(url.username);
  let app, front;
  t.after(async () => {
    try {
      await front?.close();
      await app?.close();
    } finally {
      process.env = old;
      await db.close();
      const admin = await connect(old.TEST_ADMIN_DATABASE_URL);
      try {
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
      } finally {
        await admin.end();
      }
    }
  });
  await db.platform.query('SET search_path TO app; DROP TABLE app.accounts');
  for (const migration of await readMigrations(fileURLToPath(new URL('../../database/migrations', import.meta.url))))
    await db.platform.query(migration.sql);
  await db.databaseAdmin.query(`CREATE ROLE ${role} LOGIN PASSWORD ${escapeLiteral(url.password)};
 GRANT CONNECT ON DATABASE ${escapeIdentifier(url.pathname.slice(1))} TO ${role};
 GRANT USAGE ON SCHEMA app TO ${role};
 GRANT SELECT,INSERT,UPDATE ON app.users,app.sessions TO ${role};
 GRANT DELETE ON app.sessions TO ${role};
 GRANT SELECT,INSERT,UPDATE,DELETE ON app.verifications,app.accounts TO ${role};
 GRANT SELECT,INSERT,UPDATE,DELETE ON app.api_rate_limits TO ${role};
 GRANT SELECT ON app.workspaces,app.workspace_storage TO ${role}`);
  const previous = [];
  for (const version of [1, 27, 122]) {
    const stream = db.baseline.slice(0, version);
    if (previous.length) await lockRolloutTarget(db.platform, stream, true);
    previous.push(await db.create(stream));
  }
  await lockRolloutTarget(db.platform, db.baseline, true);
  const item = await db.create();
  const key = randomBytes(32);
  const origin = 'http://localhost:5173';
  const ring = { activeKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('hex') } };
  const oauth = { clientId: 'fixture', clientSecret: randomUUID(), redirectUri: `${origin}/github/callback` };
  const env = {
    NODE_ENV: 'test',
    API_PROXY_MODE: 'direct',
    DATABASE_URL: url.href,
    BETTER_AUTH_SECRET: randomUUID(),
    WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
    WORKSPACE_RUNTIME_KEY_ID: 'test',
    WORKSPACE_RUNTIME_KEY: key.toString('hex'),
    WEB_ORIGIN: origin,
    BETTER_AUTH_URL: 'http://localhost:3001',
    TULIPFARM_EXTENSIONS: '',
    API_RATE_LIMIT_PER_MINUTE: '480',
  };
  Object.assign(process.env, env, {
    ANTHROPIC_API_KEY: 'test-placeholder',
    DEV_AUTO_SIGN_IN: 'false',
    HOST: '127.0.0.1',
    EMAIL_PROVIDER: '',
    SMTP_HOST: '',
    ACS_CONNECTION_STRING: '',
    INTEGRATION_CREDENTIAL_KEY_ID: ring.activeKeyId,
    INTEGRATION_CREDENTIAL_KEY: ring.keys.fixture,
    GITHUB_OAUTH_CLIENT_ID: oauth.clientId,
    GITHUB_OAUTH_CLIENT_SECRET: oauth.clientSecret,
    GITHUB_OAUTH_REDIRECT_URI: oauth.redirectUri,
    TULIPFARM_APP_KEY_ROOT: randomBytes(32).toString('hex'),
    WORKSPACE_CONFIRMATION_KEY_ID: 'test',
    WORKSPACE_CONFIRMATION_KEY: randomBytes(32).toString('hex'),
    EMAIL_DELIVERY_KEY_ID: 'test',
    EMAIL_DELIVERY_KEY: randomBytes(32).toString('hex'),
    TULIPFARM_API_ROLE: 'requests',
    TULIPFARM_APP_SITES_DOMAIN: ` ${sitesDomain.toUpperCase()} `,
    TEMPORAL_ADDRESS: '127.0.0.1:1',
    WORKSPACE_CONFIRMATION_REGISTRY_DATABASE_URL: db.login(item, 'confirmation'),
  });
  const { buildApp } = await import('../src/app.ts');
  const mcpTool = {
    name: 'get_file_contents',
    inputSchema: {
      type: 'object',
      properties: { owner: { type: 'string' }, path: { type: 'string' }, repo: { type: 'string' } },
      additionalProperties: false,
    },
  };
  const { toolContractDigest } = await import('../../../packages/provider-mcp/src/index.ts');
  const catalog = [
    ['branch.list', 'list_branches'],
    ['repository.search', 'search_repositories'],
    ['file.search', 'search_code'],
    ...['read', 'diff', 'files', 'reviews', 'comments', 'commits', 'checks', 'status'].map(kind => [
      `pull.${kind}`,
      'pull_request_read',
    ]),
  ];
  const pagedTool = (name: string) => ({
    name,
    inputSchema: {
      type: 'object' as const,
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        query: { type: ['string', 'null'], pattern: '^fixture$' },
        minimal_output: { type: 'boolean' },
        pullNumber: { type: 'integer', minimum: 1 },
        method: { type: 'string' },
        page: { type: 'integer' },
        perPage: { type: 'integer', maximum: 30 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      definitions: { label: { type: 'string', pattern: '^x' } },
      properties: {
        ok: { const: true },
        labels: { type: 'array', uniqueItems: true, items: { $ref: '#/definitions/label', maxLength: 2 } },
        note: { type: 'string', nullable: true },
        score: { type: 'number', multipleOf: 0.1 },
        extra: { default: { '10': 1e-7, '2': 1e20, '\u{10000}': true, '\ue000': false } },
      },
      required: ['ok'],
    },
    execution: { taskSupport: 'optional' as const },
  });
  const mcpOutput = { content: [{ type: 'text', text: 'fixture' }], structuredContent: { ok: true } };
  const reviewed = JSON.stringify([
    { operation: 'file.read', name: mcpTool.name, contractDigest: toolContractDigest(mcpTool) },
    ...catalog.map(([operation, name]) => ({ operation, name, contractDigest: toolContractDigest(pagedTool(name!)) })),
  ]);
  process.env.GITHUB_MCP_READ_BINDINGS = reviewed;
  app = buildApp({ agentModel: null });
  let hits = 0;
  app.server.on('request', request => {
    if (request.url !== '/v1/internal/knowledge-access') hits++;
  });
  const accessChecks: unknown[] = [];
  let beforeAccessCheck = async () => {};
  app.addHook('preHandler', async request => {
    if (request.url !== '/v1/internal/knowledge-access') return;
    accessChecks.push(request.body);
    await beforeAccessCheck();
  });
  await app.ready();
  const personalToken = randomUUID();
  const teamToken = randomUUID();
  const accountId = randomUUID();
  const providerCalls: string[] = [];
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  const bothChecking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const asset = { id: 9, name: 'fixture.zip', size: 32, state: 'uploaded', digest: null };
  const artifact = {
    id: 12,
    name: 'build',
    size_in_bytes: 32,
    expired: false,
    expires_at: '2099-01-01T00:00:00Z',
    workflow_run: { id: 13 },
  };
  const run = { id: 13, status: 'completed', run_attempt: 1, head_sha: 'c'.repeat(40) };
  const teamHead = 'd'.repeat(40);
  let drift = false;
  let providerAvailable = true;
  let overrideOutput: object | undefined;
  let teamProbe = false;
  let repeatCursor = false;
  const pageInfo = { hasNextPage: false, endCursor: null };
  const shippingPull = {
    fullDatabaseId: '22',
    repository: { databaseId: 123 },
    number: 2,
    headRefOid: run.head_sha,
    headRefName: 'test',
    baseRefName: 'main',
    state: 'OPEN',
    merged: false,
    mergedAt: null,
    mergeCommit: null,
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    author: null,
    latestOpinionatedReviews: null,
    commits: { nodes: [{ commit: { oid: run.head_sha, statusCheckRollup: null } }] },
  };
  const mcpMethods: string[] = [];
  const readCases = readCasesProvider();
  const provider = createServer(async (req, res) => {
    if (!providerAvailable) return res.destroy();
    const path = req.url!;
    providerCalls.push(path);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const token =
      teamProbe ||
      path.includes('/issues/7') ||
      path.includes('/issues/8') ||
      path.includes('/pulls/7') ||
      path.includes(`/commits/${teamHead}/`)
        ? teamToken
        : personalToken;
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, {});
    if (path === '/mcp/' && req.method === 'POST') {
      const name = String(req.headers['x-mcp-tools']);
      if (
        (name !== mcpTool.name && !catalog.some(entry => entry[1] === name)) ||
        req.headers['x-mcp-readonly'] !== 'true'
      )
        return send(403, {});
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { id, method, params } = JSON.parse(raw);
      mcpMethods.push(method);
      if (method === 'notifications/initialized') {
        res.writeHead(204);
        return res.end();
      }
      if (name !== mcpTool.name && method !== 'initialize') {
        if (method === 'tools/call') {
          assert.equal(params.name, name);
          if (name === 'pull_request_read') assert.equal(params.arguments.pullNumber, 2);
          if (name === 'search_repositories') assert.equal(params.arguments.minimal_output, true);
        }
        const result =
          method === 'tools/list'
            ? params.cursor === 'second' && !repeatCursor
              ? { tools: [pagedTool(name)] }
              : { tools: [], nextCursor: 'second' }
            : (overrideOutput ?? mcpOutput);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': hello\r\n\r\nevent: message\r\nda');
        return res.end(`ta: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\r\n\r\n`);
      }
      if (method === 'tools/call')
        assert.deepEqual(params, {
          name: mcpTool.name,
          arguments: { owner: 'fixture', repo: 'history', path: 'a.txt' },
        });
      const result =
        method === 'initialize'
          ? {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'fixture', version: '1' },
            }
          : method === 'tools/list'
            ? { tools: [drift ? { ...mcpTool, inputSchema: { type: 'object' } } : mcpTool] }
            : { content: [{ type: 'text', text: 'current file' }] };
      return send(200, { jsonrpc: '2.0', id, result });
    }
    if (path === '/graphql' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { variables, query } = JSON.parse(raw);
      const reply = await readCases.answer(path, { variables, query });
      if (reply) return send(reply.status, reply.body);
      if (variables.id === 'P2') return send(200, { errors: [{ type: 'NOT_FOUND' }] });
      if (variables.commentId === 'C2' || /result:\s*comments\(/.test(query)) {
        const repository = { id: 'R1', name: 'history', databaseId: 123, owner: { id: 'O1', login: 'fixture' } };
        const discussion = { id: 'D1', number: 1, repository };
        const result = { nodes: [], pageInfo };
        const target = variables.commentId
          ? { id: 'C2', discussion, result }
          : { discussion: { ...discussion, result } };
        return send(200, { data: { target } });
      }
      if (variables.id === 'P1')
        return send(200, {
          data: { node: { id: 'P1', number: 1, owner: { __typename: 'Organization', login: 'fixture', id: 'O1' } } },
        });
      if (variables.id === 'I1')
        return send(200, {
          data: {
            node: {
              __typename: 'Issue',
              id: 'I1',
              repository: {
                id: 'R1',
                databaseId: 123,
                nameWithOwner: 'fixture/history',
                owner: { id: 'O1', login: 'fixture' },
              },
            },
          },
        });
      if (variables.id === 'O1' && query.includes('node('))
        return send(200, {
          data: { node: { __typename: 'Organization', login: 'fixture', id: 'O1', viewerCanAdminister: true } },
        });
      if (
        variables.owner === 'fixture' &&
        variables.repo === 'history' &&
        query.includes('repository(') &&
        !query.includes('target:')
      ) {
        return send(200, {
          data: {
            repository: {
              id: 'R1',
              databaseId: 123,
              nameWithOwner: 'fixture/history',
              owner: { id: 'O1', login: 'fixture' },
            },
          },
        });
      }
      if (query.includes('pullRequest')) {
        const repository = { nameWithOwner: 'fixture/history' };
        const empty = { nodes: [], pageInfo };
        const pullRequest = { ...shippingPull, reviewThreads: empty };
        return send(200, {
          data: {
            target: variables.threadId
              ? { id: variables.threadId, repository, pullRequest, comments: empty }
              : { ...repository, pullRequest },
          },
        });
      }
      if (variables.owner === 'fixture' && query.includes('organization(')) {
        const owner = { id: 'O1', login: 'fixture', __typename: 'Organization' };
        if (query.includes('projectsV2('))
          return send(200, {
            data: {
              target: {
                ...owner,
                viewerCanCreateProjects: false,
                result: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
              },
            },
          });
        if (query.includes('projectV2(') && variables.number === 1)
          return send(200, { data: { target: { result: { owner, id: 'P1', number: 1, title: 'Test' } } } });
      }
      if (variables.owner !== 'fixture' || variables.repo !== 'history' || !query.includes('discussion('))
        return send(400, {});
      if (variables.number === 2) return send(200, { errors: [{ type: 'NOT_FOUND' }] });
      if (variables.number === 3) return send(200, { errors: [{ type: 'RATE_LIMITED' }] });
      const repository = { id: 'R1', databaseId: 123, owner: { id: 'O1' } };
      return send(200, { data: { target: { result: { id: 'D1', number: 1, title: 'Discussion', repository } } } });
    }
    if (req.method !== 'GET') return send(405, {});
    const reply = await readCases.answer(path);
    if (reply?.location) res.setHeader('location', reply.location);
    if (reply?.text) {
      res.writeHead(reply.status, { 'content-type': 'text/plain' });
      return res.end(reply.text);
    }
    if (reply) return send(reply.status, reply.body ?? {});
    if (path === '/user') return send(200, { id: 1, login: 'fixture', type: 'User' });
    if (path === '/orgs/fixture') return send(200, { id: 2, login: 'fixture', type: 'Organization' });
    if (path === '/repos/fixture/fork')
      return send(200, { id: 124, full_name: 'fixture/fork', archived: true, permissions: { push: false } });
    if (path === '/repos/fixture/missing') return send(404, {});
    if (path === '/repos/fixture/renamed/contents/b') return send(200, { type: 'file', path: 'b' });
    if (path.startsWith('/search/issues?') && path.includes('q=empty'))
      return send(200, { total_count: 0, incomplete_results: false, items: [] });
    if (path.startsWith('/search/repositories?') || path.startsWith('/search/code?'))
      return send(200, { total_count: 0, incomplete_results: false, items: [] });
    if (path.startsWith('/user/repos?')) return send(200, []);
    if (path === '/repos/fixture/renamed/pulls/2')
      return send(200, {
        id: 22,
        number: 2,
        base: { repo: { id: 123 }, ref: 'main' },
        head: { sha: run.head_sha, ref: 'test' },
        state: 'open',
        merged: false,
        draft: false,
      });
    if (path === '/repos/fixture/renamed')
      return send(200, {
        full_name: 'fixture/renamed',
        id: 123,
        archived: false,
        default_branch: 'main',
        permissions: { admin: false, push: false },
      });
    if (path === '/repos/fixture/history/releases/assets/9') return send(200, { extra: true, ...asset });
    if (path === '/repos/fixture/history/actions/artifacts/12') return send(200, artifact);
    if (path === '/repos/fixture/history/actions/runs/13') return send(200, run);
    if (path === '/repos/fixture/history')
      return send(200, { full_name: 'fixture/history', id: 123, node_id: 'R1', owner: { node_id: 'O1' } });
    if (path === '/repos/fixture/history/pulls/2') return send(200, { number: 2, head: { sha: run.head_sha } });
    if (path === '/repos/fixture/history/pulls/3') return send(200, { number: 3, head: { sha: 'invalid' } });
    if (path === '/repos/fixture/history/pulls/7') return send(200, { number: 7, head: { sha: teamHead } });
    if (path === `/repos/fixture/history/commits/${teamHead}/status?per_page=10&page=1`)
      return send(200, { state: 'success' });
    if (path === `/repos/fixture/history/commits/${run.head_sha}/status?per_page=10&page=2`) return send(404, {});
    if (path === `/repos/fixture/history/commits/${run.head_sha}/check-runs?per_page=10&page=1`)
      return send(200, { check_runs: [] });
    if (path === `/repos/fixture/history/commits/${run.head_sha}/status?per_page=10&page=1`)
      return send(200, { state: 'success' });
    if (path === '/repos/fixture/history/issues/7/comments?per_page=10&page=1') return send(200, []);
    if (path === '/repos/fixture/history/contents/a%20b.txt?ref=main')
      return send(200, { type: 'file', path: 'a b.txt' });
    if (path === '/repos/fixture/limited') return send(403, { message: 'API rate limit exceeded' });
    const match = /^\/repos\/fixture\/history\/issues\/(\d+)$/.exec(path);
    if (!match) return send(404, {});
    const number = Number(match[1]);
    if (number === 3) return send(404, {});
    if (number === 4) return send(500, { message: personalToken });
    if (number === 5) {
      checking.resolve();
      if (providerCalls.filter(call => call === path).length === 2) bothChecking.resolve();
      await release.promise;
    }
    if (number === 6) return send(403, { message: 'secondary rate limit' });
    if (number === 8) return send(200, { number, pull_request: {} });
    if (number === 9) return send(200, { number: 99 });
    if (number === 10) {
      res.setHeader('location', '/repos/fixture/history/issues/1');
      return send(302, {});
    }
    if (number === 11 || number >= 100) return;
    if (number === 13) await sleep(2500);
    if (number === 17) await sleep(1000);
    if (number >= 40 && number < 60) await sleep(3500);
    if (number === 14) return send(429, {});
    if (number === 15) return send(403, { message: 'Resource not accessible' });
    if (number === 16) {
      res.setHeader('x-ratelimit-remaining', '0');
      return send(403, {});
    }
    if (number === 12) {
      started.resolve();
      await finish.promise;
    }
    return send(200, { number, title: 'current title' });
  });
  t.after(() => {
    release.resolve();
    provider.closeAllConnections();
    provider.close();
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address === 'object');
  process.env.GITHUB_FIXTURE_PORT = String(address.port);
  const refuses = async (settings: NodeJS.ProcessEnv) => {
    const denied = spawn(apiBinary(), [], {
      env: {
        ...process.env,
        TULIPFARM_API_BIND: '127.0.0.1',
        TULIPFARM_API_PORT: '0',
        TULIPFARM_API_FALLBACK: app.listeningOrigin,
        TULIPFARM_API_ORIGIN: 'http://127.0.0.1',
        ...settings,
      },
      stdio: 'ignore',
      timeout: 5000,
    });
    assert.deepEqual(await once(denied, 'close'), [1, null]);
  };
  front = await rustFront(app);
  await refuses({ NODE_ENV: 'production' });
  await refuses({ DATABASE_URL: db.connectionString });
  await refuses({ GITHUB_OAUTH_CLIENT_SECRET: undefined });
  delete process.env.GITHUB_FIXTURE_PORT;
  const baseline = app.listeningOrigin;
  const http = globalThis.fetch;
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    maxPools: 1,
    connectionsPerPool: 2,
    reservedConnections: 2,
    databaseConnectionBudget: 10,
    resolveCredential: async workspaceId => {
      assert.equal(workspaceId, item.id);
      return { workspaceId, generation: 1, connectionString: db.login(item) };
    },
  });
  t.after(() => runtime.close());
  const verifier = withGitHubSourceAuthorization(runtime);
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.hostname === '127.0.0.1') return http(input, init);
    if (target.origin === logsOrigin) return new Response('log line');
    assert.equal(
      target.origin,
      target.pathname === '/mcp/' ? 'https://api.githubcopilot.com' : 'https://api.github.com',
    );
    if (!providerAvailable) throw new TypeError('Provider unavailable');
    return http(`http://127.0.0.1:${address.port}${target.pathname}${target.search}`, {
      ...init,
      redirect: target.pathname.endsWith('/logs') ? 'manual' : 'error',
    });
  });
  const profile = old.NATIVE_PROFILE === 'release' ? 'release' : 'debug';
  const binary = (name: string) =>
    fileURLToPath(new URL(`../../../target/${profile}/examples/${name}`, import.meta.url));
  function startVerifier(repository?: string, overrides: NodeJS.ProcessEnv = {}) {
    const checker = spawn(binary('github_verifier'), repository ? ['--verify-repository', repository] : [], {
      env: {
        ...process.env,
        GITHUB_FIXTURE_PORT: repository ? undefined : String(address.port),
        ...overrides,
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const stopped = once(checker, 'close');
    const waiting = new Map<number, (decision: string) => void>();
    createInterface({ input: checker.stdout }).on('line', line => {
      const { id, decision } = JSON.parse(line);
      waiting.get(id)!(decision);
      waiting.delete(id);
    });
    t.after(async () => {
      checker.kill();
      await stopped;
    });
    let id = 0;
    return async (request: object) => {
      const reply = Promise.withResolvers<string>();
      waiting.set(++id, reply.resolve);
      checker.stdin.write(`${JSON.stringify({ id, request })}\n`);
      return Promise.race([
        reply.promise,
        stopped.then(() => assert.fail('GitHub checker exited')),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('GitHub check timeout')), 10000).unref()),
      ]);
    };
  }
  const check = startVerifier();
  async function login(email: string) {
    const response = await fetch(`${baseline}/v1/dev/session?email=${email}`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    const cookie = response.headers
      .getSetCookie()
      .map(c => c.split(';')[0])
      .join('; ');
    assert.ok(cookie);
    const {
      rows: [row],
    } = await db.platform.query(
      'SELECT u.id,s.id AS session FROM app.users u JOIN app.sessions s ON s.user_id=u.id WHERE email=$1',
      [email],
    );
    return { ...row, cookie, mid: randomUUID() };
  }
  const member = await login('entry@example.test');
  const other = await login('other@example.test');
  const table = (name: string) => qualified(item.names.schema, name);
  const memberships = table('tf_memberships');
  const registry = await connect(url.href);
  try {
    await denied(registry, `SELECT * FROM ${memberships}`);
  } finally {
    await registry.end();
  }
  for (const user of [member, other])
    await db.platform.query(`INSERT INTO ${memberships}(id,user_id,role) VALUES($1,$2,'member')`, [user.mid, user.id]);
  await markWorkspaceReady(db.platform, item.id);
  let roundTrips = 0;
  const database = new URL(db.login(item));
  const { hostname: databaseHost, port: databasePort } = database;
  const wire = listenTcp(client => {
    const server = dial(Number(databasePort), databaseHost);
    let waiting = false;
    client.on('data', data => {
      if (!waiting) roundTrips++;
      waiting = true;
      server.write(data);
    });
    server.on('data', data => {
      waiting = false;
      client.write(data);
    });
    for (const [socket, peer] of [
      [client, server],
      [server, client],
    ] as const) {
      socket.setNoDelay(true);
      socket.on('close', () => peer.destroy());
      socket.on('error', () => peer.destroy());
    }
  });
  wire.listen(0, '127.0.0.1');
  await once(wire, 'listening');
  t.after(() => wire.close());
  database.hostname = '127.0.0.1';
  database.port = String((wire.address() as AddressInfo).port);
  await db.platform.query('UPDATE app.workspace_storage SET runtime_credential=$2 WHERE workspace_id=$1', [
    item.id,
    encryptCredential(
      database.href,
      { workspaceId: item.id, generation: 1, capability: 'runtime' },
      { key, keyId: 'test' },
    ),
  ]);
  await db.platform.query(
    `UPDATE app.workspaces SET slug='entry',soul_commit=$2,soul_bucket='b',soul_key='k',ready_at=now() WHERE id=$1`,
    [item.id, 'a'.repeat(40)],
  );
  const chat = randomUUID();
  const base = `/v1/workspaces/${item.id}/conversations/${chat}`;
  const plans = `${base}/plans`;
  const messages = `${base}/messages`;
  const paths = [base, plans, messages];
  let comparisons = 0;
  let historyReads = 0;
  let heads = 0;
  async function history(path: string, options: RequestInit) {
    const start = hits;
    const response = await fetch(front.address + path, options);
    assert.equal(hits, start, `${options.method ?? 'GET'} ${path} contacted Fastify`);
    historyReads++;
    if (options.method === 'HEAD') heads++;
    return response;
  }
  async function reference(path: string, headers: Record<string, string>) {
    const [route, query] = path.split('?');
    const cursors = new URLSearchParams(query).getAll('before');
    const cursor = /^[1-9]\d*$/.test(cursors[0] ?? '') ? Number(cursors[0]) : (cursors[0] ?? null);
    const response = await fetch(`${baseline}${route}/pages`, {
      method: 'POST',
      headers: { ...headers, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1, before: cursors.length > 1 ? cursors : cursor, known: [null] }),
    });
    if (response.status !== 200) return response;
    const [{ digest, value }] = (await response.json()).pages;
    const { status, headers: sent } = response;
    return new Response(JSON.stringify({ ...value, digest }), { status, headers: sent });
  }
  async function read(path: string, status = 200, cookie = member.cookie, method = 'GET', extra = {}) {
    if (path.endsWith('/messages')) return compare(path, status, cookie, method, extra);
    const start = hits;
    const response = await front.inject({ url: path, method, headers: { origin, cookie, ...extra } });
    assert.equal(hits, start, `${method} ${path} contacted Fastify`);
    assert.equal(response.statusCode, status, `${method} ${path}: ${response.statusCode}`);
    assert.ok(response.headers['x-request-id']);
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers.vary, 'Origin');
    assert.equal(response.headers['access-control-allow-origin'], origin);
    assert.equal(response.headers['access-control-allow-credentials'], 'true');
    assert.equal(response.headers['access-control-expose-headers'], 'Retry-After');
    assert.equal(response.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
    assert.equal(response.headers['set-cookie'], undefined);
    if (status === 429) assert.ok(Number(response.headers['retry-after']) > 0);
    else assert.equal(response.headers['retry-after'], undefined);
    if (method === 'HEAD') {
      assert.equal(response.body, '');
      return;
    }
    const data = response.json();
    if (status === 200) {
      if (path.endsWith('/plans')) assert.deepEqual(data, { plans: planListItemSchema.array().parse(data.plans) });
      else {
        assert.deepEqual(data, chatSchema.parse(data));
        assert.equal(data.id, chat);
      }
    }
    if (status === 400) assert.deepEqual(data, { error: 'invalid-request' });
    if (status === 429) assert.deepEqual(data, { error: 'rate-limit-exceeded' });
    return data;
  }
  const note = 'This reply is hidden because an app or source it used was removed or you can no longer access it.';
  const comparePersonalHidden = async () => {
    const options = { headers: { origin, cookie: member.cookie } };
    const expected = await (await reference(messages, options.headers)).json();
    const actual = await (await history(messages, options)).json();
    const reply = expected.messages.at(-2).parts[0];
    assert.equal(reply.text, 'This reply is hidden because it uses information you cannot access.');
    reply.text = note;
    delete expected.digest;
    const { digest, ...page } = actual;
    assert.equal(digest, createHash('sha256').update(JSON.stringify(page)).digest('hex'));
    assert.deepEqual(page, expected);
    return actual;
  };
  async function compare(path: string, status = 200, cookie = member.cookie, method = 'GET', extra = {}) {
    assert.equal(path.split('?')[0].endsWith('/messages'), true);
    const options = { headers: { origin, cookie, ...extra }, method };
    const start = hits;
    const expected = await reference(path, options.headers);
    const body = await expected.text();
    assert.equal(hits, start + 1);
    assert.equal(expected.status, status, `baseline ${method} ${path}`);
    const actual = await history(path, options);
    const value = await actual.text();
    assert.equal(actual.status, status, `${method} ${path}: ${actual.status}`);
    assert.ok(actual.headers.get('x-request-id'));
    for (const name of [
      'vary',
      'content-security-policy',
      'cross-origin-opener-policy',
      'cross-origin-resource-policy',
      'origin-agent-cluster',
      'referrer-policy',
      'x-content-type-options',
      'x-dns-prefetch-control',
      'x-download-options',
      'x-frame-options',
      'x-permitted-cross-domain-policies',
      'x-xss-protection',
      'cache-control',
      'access-control-allow-origin',
      'access-control-allow-credentials',
      'access-control-expose-headers',
      'set-cookie',
      'content-type',
      'permissions-policy',
    ])
      assert.equal(actual.headers.get(name), expected.headers.get(name), name);
    assert.equal(actual.headers.get('retry-after'), expected.headers.get('retry-after'), 'retry-after');
    comparisons++;
    if (method === 'HEAD') assert.equal(value, '');
    if (method === 'HEAD') return;
    const [data, wanted] = [value, body].map(text => JSON.parse(text));
    if (data.messages?.some((m: any) => m.parts.some((p: any) => p.kind.startsWith('layout')))) {
      const page = value.replace(/,"digest":"[a-f0-9]{64}"\}$/, '}');
      assert.equal(data.digest, createHash('sha256').update(page).digest('hex'));
      data.digest = wanted.digest;
    }
    assert.deepEqual(data, wanted);
    return data;
  }
  const chats = table('tf_conversations');
  for (const older of previous) {
    const relation = (name: string) => qualified(older.names.schema, name);
    await db.platform.query(`INSERT INTO ${relation('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
      member.mid,
      member.id,
    ]);
    await markWorkspaceReady(db.platform, older.id);
    await db.platform.query('UPDATE app.workspace_storage SET runtime_credential=$2 WHERE workspace_id=$1', [
      older.id,
      encryptCredential(
        db.login(older),
        { workspaceId: older.id, generation: 1, capability: 'runtime' },
        { key, keyId: 'test' },
      ),
    ]);
    await db.platform.query(
      `INSERT INTO ${relation('tf_conversations')}(id,owner_user_id,owner_membership_id,next_message_sequence) VALUES($1,$2,$3,2)`,
      [chat, member.id, member.mid],
    );
    await db.platform.query(
      `WITH m AS (INSERT INTO ${relation('tf_conversation_messages')}(id,conversation_id,sequence,author_kind,membership_id)
       VALUES(gen_random_uuid(),$1,1,'human',$2) RETURNING id)
       INSERT INTO ${relation('tf_conversation_parts')}(conversation_id,message_id,ordinal,kind,text)
       SELECT $1,id,0,'text','previous schema' FROM m`,
      [chat, member.mid],
    );
    const history = await compare(messages.replace(item.id, older.id));
    assert.equal(history.messages[0].parts[0].text, 'previous schema');
  }
  await db.platform.query(
    `INSERT INTO ${chats}(id,owner_user_id,owner_membership_id,next_message_sequence) VALUES($1,$2,$3,54)`,
    [chat, member.id, member.mid],
  );
  const access = mintAccessToken();
  await db.platform.query(
    'INSERT INTO app.workspace_external_access(workspace_id,enabled,changed_by) VALUES($1,true,$2)',
    [item.id, member.id],
  );
  await db.platform.query(
    `INSERT INTO app.access_tokens(id,secret_sha256,workspace_id,user_id,name,scopes)
    VALUES($1,$2,$3,$4,'fixture',ARRAY['tables:read'])`,
    [access.id, access.digest, item.id, other.id],
  );
  const authorization = `Bearer ${access.token}`;
  const expected = { 'x-tulipfarm-expected-session': member.session };
  for (const path of paths) {
    await read(path, 401, '', 'GET', { authorization });
    await read(path, 401, '', 'GET', { authorization, ...expected });
    await read(path, 200, member.cookie, 'HEAD', { authorization, ...expected, origin: 'null' });
  }
  assert.equal(
    (await db.platform.query('SELECT last_used_at FROM app.access_tokens WHERE id=$1', [access.id])).rows[0]
      .last_used_at,
    null,
  );
  await read(base, 200, `${member.cookie}; ${other.cookie}`);
  await read(base, 401, `better-auth.session_token=invalid; ${member.cookie}`);
  await read(base, 401, member.cookie, 'GET', { 'x-tulipfarm-expected-session': '' });
  await db.platform.query('UPDATE app.users SET blocked_at=now() WHERE id=$1', [member.id]);
  await read(base);
  await db.platform.query('UPDATE app.users SET blocked_at=NULL WHERE id=$1', [member.id]);
  const visitor = await login('visitor@example.test');
  const signature = createHmac('sha256', env.BETTER_AUTH_SECRET).update('true').digest('base64');
  const forget = `; better-auth.dont_remember=true.${encodeURIComponent(signature)}`;
  async function lifecycle(hours: number, marker: string, status: number, renewed: boolean, extra = {}) {
    await db.platform.query(
      `UPDATE app.sessions SET expires_at=now()+$2*interval '1 hour',updated_at=now()-interval '2 days' WHERE id=$1`,
      [visitor.session, hours],
    );
    await read(base, status, visitor.cookie + marker, 'GET', extra);
    const rows = await db.platform.query(
      `SELECT updated_at>now()-interval '1 minute' AS touched,
      expires_at BETWEEN now()+interval '167 hours' AND now()+interval '168 hours' AS refreshed
      FROM app.sessions WHERE id=$1`,
      [visitor.session],
    );
    assert.deepEqual(rows.rows, hours < 0 ? [] : [{ touched: renewed, refreshed: renewed }]);
  }
  await lifecycle(150, '', 404, false);
  await lifecycle(1, forget, 404, false);
  await lifecycle(143, forget + 'x', 404, false);
  await lifecycle(1, '', 401, false, expected);
  const renewal = await fetch(`${front.address}/v1/auth/get-session`, { headers: { origin, cookie: visitor.cookie } });
  assert.equal((await renewal.json()).session.id, visitor.session);
  assert.equal(renewal.headers.getSetCookie().filter(value => /session_token=.*Max-Age=604800/.test(value)).length, 1);
  await lifecycle(-1, forget, 401, false);
  for (const path of paths) {
    await read(path);
    await read(path, 200, member.cookie, 'HEAD');
    await read(path, 401, '');
    await read(path, 401, '', 'HEAD');
    await read(path.replace(item.id, 'invalid'), 404);
    await read(path, 401, member.cookie.replace('session_token=', 'session_token=x'));
    assert.deepEqual(await read(path, 404, other.cookie), {
      error: path === plans ? 'plan-not-found' : 'conversation-not-found',
    });
    await read(path, 401, member.cookie, 'GET', { 'x-tulipfarm-expected-session': 'changed' });
    await read(path, 200, member.cookie, 'GET', {
      'x-tulipfarm-expected-session': member.session,
      origin: 'https://other.example',
    });
    await read(path.replace(chat, 'bad'), 400);
    await read(path.replace(chat, randomUUID()), 404);
  }
  assert.deepEqual(await read(plans), { plans: [] });
  assert.equal((await read(base)).pinned, false);
  assert.deepEqual(await read(base.replace(item.id, randomUUID()), 404), { error: 'not-found' });
  await db.platform.query(`INSERT INTO ${table('tf_conversation_pins')}(membership_id,conversation_id) VALUES($1,$2)`, [
    member.mid,
    chat,
  ]);
  await db.platform.query(
    `WITH p AS (
 INSERT INTO ${table('tf_agent_plans')}(id,conversation_id,starter_user_id,starter_membership_id,title,lifecycle,budget)
 SELECT gen_random_uuid(),$1,$2,$3,state,'completed','{}' FROM unnest(ARRAY['pending','ready','running','verifying','waiting-input','waiting-approval','blocked','completed','failed','cancelled']) state RETURNING id,title)
 INSERT INTO ${table('tf_agent_plan_tasks')}(id,plan_id,key,position,kind,order_mode,title,state,created_version)
 SELECT gen_random_uuid(),id,'review',0,'work','serial','Review',title,0 FROM p`,
    [chat, member.id, member.mid],
  );
  const states = (await read(plans)).plans;
  assert.equal(states.length, 10);
  for (const plan of states) {
    assert.equal(plan.counts[plan.title], 1);
    assert.equal(plan.counts.total, plan.title === 'cancelled' ? 0 : 1);
    assert.equal(plan.canControl, true);
  }
  assert.deepEqual(Object.fromEntries(states.map(plan => [plan.title, plan.outcome])), {
    pending: 'active',
    ready: 'active',
    running: 'active',
    verifying: 'waiting',
    'waiting-input': 'waiting',
    'waiting-approval': 'waiting',
    blocked: 'failed',
    completed: 'completed',
    failed: 'failed',
    cancelled: 'empty',
  });
  await db.platform.query(
    `UPDATE ${table('tf_agent_plans')} SET planning=$2 WHERE conversation_id=$1 AND title='pending'`,
    [
      chat,
      {
        requirements: [{ key: 'report', description: 'Summary', tasks: ['review'] }],
        prerequisites: [
          { key: 'data', title: 'Data', status: 'unknown', reason: 'Waiting', tasks: ['review'], evidence: [] },
        ],
        verificationTask: 'verify',
      },
    ],
  );
  const blockedPlan = (await read(plans)).plans.find(plan => plan.title === 'pending');
  assert.equal(blockedPlan.counts.blocked, 1);
  assert.equal(blockedPlan.counts.pending, 0);
  assert.equal(blockedPlan.outcome, 'waiting');
  await db.platform.query(
    `INSERT INTO ${table('tf_agent_plans')}(id,conversation_id,starter_user_id,starter_membership_id,title,lifecycle,budget,created_at)
    SELECT gen_random_uuid(),$1,$2,$3,'Page '||i,'completed','{}',now() FROM generate_series(1,51) i`,
    [chat, member.id, member.mid],
  );
  const page = (await read(plans)).plans;
  assert.equal(page.length, 50);
  assert.ok(page.every(plan => plan.title.startsWith('Page ')));
  const pageIds = page.map(plan => plan.id);
  assert.deepEqual(pageIds, pageIds.toSorted().reverse());
  await db.platform.query(
    `WITH m AS (
 INSERT INTO ${table('tf_conversation_messages')}(id,conversation_id,sequence,author_kind,membership_id)
 SELECT gen_random_uuid(),$1,i,CASE WHEN i=52 THEN 'assistant' ELSE 'human' END,CASE WHEN i<>52 THEN $2::uuid END FROM generate_series(1,53) i RETURNING *)
 INSERT INTO ${table('tf_conversation_parts')}(conversation_id,message_id,ordinal,kind,text,rich_content)
 SELECT conversation_id,id,0,'text',CASE sequence WHEN 50 THEN 'Rich' WHEN 52 THEN E'Answer\\r\\nTULIPMEM  ' ELSE 'hello 🌷' END,
 CASE WHEN sequence=50 THEN '{"version":1,"doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Rich","marks":[{"type":"bold"}]}]}]}}'::jsonb END FROM m`,
    [chat, member.mid],
  );
  const results = table('tf_conversation_results');
  await db.platform.query(
    `WITH t AS (
 INSERT INTO ${table('tf_conversation_turns')}(id,conversation_id,source_message_id,accepted_sequence,responder,status,attempt_epoch,response_message_id,lease_until)
 SELECT gen_random_uuid(),$1,h.id,h.sequence,'gpt-5',CASE WHEN h.sequence=51 THEN 'completed' ELSE 'processing' END,1,r.id,CASE WHEN h.sequence=53 THEN now()+interval '5 minutes' END
 FROM ${table('tf_conversation_messages')} h LEFT JOIN ${table('tf_conversation_messages')} r ON r.conversation_id=h.conversation_id AND r.sequence=h.sequence+1
 WHERE h.conversation_id=$1 AND h.sequence IN (51,53) RETURNING *)
 INSERT INTO ${results}(conversation_id,turn_id,message_id,sources) SELECT conversation_id,id,response_message_id,'[]' FROM t WHERE response_message_id IS NOT NULL`,
    [chat],
  );
  const metadata = await read(base);
  assert.equal(metadata.model, 'gpt-5');
  assert.equal(metadata.pinned, true);
  assert.equal((await compare(messages)).nextBefore, 4);
  for (const before of ['52', '1', '2147483647']) await compare(`${messages}?before=${before}`);
  {
    const parts = table('tf_conversation_parts');
    const at = `conversation_id=$1 AND message_id=(SELECT id FROM ${table('tf_conversation_messages')} WHERE conversation_id=$1 AND sequence=$2)`;
    const saved = (
      await db.platform.query(`SELECT message_id,text FROM ${parts} WHERE ${at.replace('$2', '52')}`, [chat])
    ).rows[0];
    const createSurface = {
      surfaceId: saved.message_id,
      catalogId: 'sprout/basic@2',
      components: [
        { id: 'root', component: 'Column', children: ['plan', 'go'] },
        {
          id: 'plan',
          component: 'Embed',
          '@catalogId': 'tulipfarm/chat@2',
          ref: { kind: 'plan', planId: randomUUID() },
        },
        {
          id: 'go',
          component: 'Button',
          text: 'Go 🌷',
          '@accessibility': { label: 'Go' },
          action: {
            event: {
              name: 'go',
              context: { zebra: 1, a: 1.5, big: 1e21, 10: true, 2: null, nested: { b: 2, a: [1] } },
            },
          },
        },
      ],
      dataModel: { zebra: [1, 0.1, -0], a: { second: 2, first: 'one' } },
    };
    const layout = {
      protocol: 'a2ui/1.0',
      placement: 'chat',
      title: 'Plan saved',
      summary: 'Draft plan saved, not started.',
      messages: [
        { version: '1.0', createSurface },
        { version: '1.0', updateDataModel: { surfaceId: saved.message_id, path: '/a', value: { longer: 1, b: 2 } } },
      ],
      slack: { blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Plan' } }] },
    };
    for (const value of [layout, { ...layout, slack: undefined, notice: 'layout-failed' }]) {
      await db.platform.query(`UPDATE ${parts} SET kind='layout',text=$3,layout=$4 WHERE ${at}`, [
        chat,
        52,
        'Draft plan saved, not started.\n\n[plan]',
        JSON.stringify(value),
      ]);
      const shown = (await compare(messages)).messages.at(-2).parts[0];
      assert.deepEqual(shown.layout, JSON.parse(JSON.stringify(value)));
    }
    for (const extra of [
      {},
      { context: { zebra: 1, a: 'x' } },
      { context: { zebra: 1, a: 'x' }, labels: { zebra: 'Zebra', a: 'A' } },
    ]) {
      const action = {
        messageId: saved.message_id,
        name: 'go',
        sourceComponentId: 'go',
        ...extra,
      };
      await db.platform.query(`UPDATE ${parts} SET kind='layout-action',text=NULL,layout_action=$3 WHERE ${at}`, [
        chat,
        53,
        JSON.stringify(action),
      ]);
      const shown = (await compare(messages)).messages.at(-1).parts[0];
      assert.deepEqual(shown, { kind: 'layout-action', action: { context: {}, ...action } });
    }
    await db.platform.query(`UPDATE ${parts} SET kind='text',text=$3,layout=NULL WHERE ${at}`, [chat, 52, saved.text]);
    await db.platform.query(`UPDATE ${parts} SET kind='text',text='hello 🌷',layout_action=NULL WHERE ${at}`, [
      chat,
      53,
    ]);
  }
  {
    const text = (value: string, ...marks: object[]) => ({
      type: 'text',
      text: value,
      ...(marks.length ? { marks } : {}),
    });
    const paragraph = (...content: object[]) => ({ type: 'paragraph', content });
    const item = (...content: object[]) => ({ type: 'listItem', content });
    const link = { type: 'link', attrs: { href: 'https://example.com/a?b=1' } };
    const blocks = {
      marks: paragraph(...['bold', 'italic', 'strike', 'code'].map(type => text(type, { type }))),
      link: paragraph(text('Read '), text('this', { type: 'bold' }, link), { type: 'hardBreak' }, text('now')),
      files: paragraph(
        { type: 'fileReference', attrs: { source: 'tulipfarm', id: randomUUID() } },
        { type: 'fileReference', attrs: { source: 'google', id: 'google_file_reference_1' } },
      ),
      empty: { type: 'paragraph' },
      heading: { type: 'heading', attrs: { level: 2 }, content: [text('Title')] },
      quote: { type: 'blockquote', content: [paragraph(text('Quoted'))] },
      bullets: {
        type: 'bulletList',
        content: [item(paragraph(text('One')), { type: 'bulletList', content: [item(paragraph(text('Nested')))] })],
      },
      ordered: { type: 'orderedList', attrs: { start: 3 }, content: [item(paragraph(text('Three', link)))] },
      code: { type: 'codeBlock', attrs: { language: 'rust' }, content: [text('fn main() {}')] },
      'plain code': { type: 'codeBlock', content: [text('ls')] },
    };
    const parts = table('tf_conversation_parts');
    const at = `conversation_id=$1 AND message_id=(SELECT id FROM ${table('tf_conversation_messages')} WHERE conversation_id=$1 AND sequence=50)`;
    const saved = (await db.platform.query(`SELECT text,rich_content FROM ${parts} WHERE ${at}`, [chat])).rows[0];
    const store = (value: string, content: object) =>
      db.platform.query(`UPDATE ${parts} SET text=$2,rich_content=$3 WHERE ${at}`, [
        chat,
        value,
        JSON.stringify(content),
      ]);
    const write = async (content: object[], extra = {}) => {
      const document = { version: 1 as const, doc: { type: 'doc' as const, content }, ...extra };
      await store(chatDocumentText(document as ChatDocument), document);
      return document;
    };
    const shown = (page: any) => page.messages.find((message: any) => message.sequence === 50).parts[0];
    for (const [name, block] of Object.entries(blocks)) {
      const document = await write([paragraph(text('Start')), block]);
      assert.deepEqual(shown(await compare(messages)).content, document, name);
    }
    const everything = await write(Object.values(blocks), { accounts: { github: 'fixture' } });
    assert.deepEqual(shown(await compare(messages)).content, everything);
    const native = async () => {
      const response = await history(messages, { headers: { origin, cookie: member.cookie } });
      assert.equal(response.status, 200);
      return shown(await response.json());
    };
    const unlabelled = await write([{ type: 'codeBlock', attrs: { language: null }, content: [text('ls')] }]);
    assert.deepEqual((await native()).content, unlabelled);
    await store('Still readable', { version: 1, doc: { type: 'doc', content: [{ type: 'unknown' }] } });
    assert.deepEqual(await native(), { kind: 'text', text: 'Still readable' });
    await store(saved.text, saved.rich_content);
  }
  for (const before of ['bad', '0', '01', '2147483648', '2&before=3'])
    await compare(`${messages}?before=${before}`, 400);
  {
    const [readers, managers, strangers] = [randomUUID(), randomUUID(), randomUUID()];
    const [applied, target] = ['a'.repeat(40), 'b'.repeat(40)];
    await db.platform.query(
      `INSERT INTO ${table('tf_teams')}(id,name) VALUES($1,'readers'),($2,'managers'),($3,'strangers')`,
      [readers, managers, strangers],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_member_teams')}(team_id,membership_id,role) VALUES($1,$3,'member'),($2,$3,'member')`,
      [readers, managers, member.mid],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_grants')}(team_id,asset_id,permission)
       VALUES($1,$1,'table.row.read'),($2,$2,'table.schema.manage'),($3,$3,'table.row.read')`,
      [readers, managers, strangers],
    );
    const add = async (team: string, count: number): Promise<string[]> =>
      (
        await db.platform.query(
          `INSERT INTO ${table('tf_table_catalog')}(id,owning_team_id,physical_table,display_name,target_revision,applied_revision)
           SELECT id,$1,'source_'||replace(id::text,'-',''),'Records',$2,$3
           FROM (SELECT gen_random_uuid() id FROM generate_series(1,$4)) ids RETURNING id`,
          [team, target, applied, count],
        )
      ).rows.map(row => row.id);
    const readable = await add(readers, 64);
    const [managed] = await add(managers, 1);
    const [foreign] = await add(strangers, 1);
    const rows = (tableId: string, revision = applied) => ({ kind: 'table-rows', tableId, revision });
    const schema = (tableId: string, revision = target) => ({ kind: 'table-schema', tableId, revision });
    const catalog = { kind: 'mcp-integration', integrationId: randomUUID(), authorizationEpoch: 1, catalog: true };
    const [savedSkill, project, callId] = [randomUUID(), randomUUID(), randomUUID()];
    const skill = (skillId: string) => ({ kind: 'workspace-skill', skillId, revision: 'c'.repeat(64) });
    await db.databaseAdmin.query('BEGIN');
    await db.databaseAdmin.query('SET LOCAL session_replication_role=replica');
    await db.databaseAdmin.query(
      `INSERT INTO ${table('tf_workspace_skill_revisions')}(skill_id,revision,definition,author_id) VALUES($1,$2,'{"sources":[]}',$3)`,
      [savedSkill, 'c'.repeat(64), member.mid],
    );
    await db.databaseAdmin.query('COMMIT');
    await db.platform.query(
      `INSERT INTO ${table('tf_projects')}(id,name,creator_membership_id) VALUES($1,'Records',$2)`,
      [project, member.mid],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_project_members')}(project_id,membership_id,role) VALUES($1,$2,'member')`,
      [project, member.mid],
    );
    const stepRows = table('tf_conversation_execution_steps');
    await db.platform.query(
      `WITH c AS (
        INSERT INTO ${table('tf_conversation_tool_calls')}(id,conversation_id,turn_id,sequence,tool,status)
        SELECT $1,$2,id,1,'files.create','completed'
        FROM ${table('tf_conversation_turns')} WHERE conversation_id=$2 AND accepted_sequence=51 RETURNING *)
       INSERT INTO ${stepRows}(call_id,turn_id,call,sources,output)
       SELECT id,turn_id,jsonb_build_object('tool',tool),'[]',$3 FROM c`,
      [callId, chat, { result: { file: { id: callId } }, sources: [] }],
    );
    const setReply = (sources: object[]) =>
      db.platform.query(`UPDATE ${results} SET sources=$2 WHERE conversation_id=$1`, [chat, JSON.stringify(sources)]);
    const setReceipt = (sources: object[]) =>
      db.platform.query(`UPDATE ${stepRows} SET sources=$2 WHERE call_id=$1`, [callId, JSON.stringify(sources)]);
    const setProject = (id: string | null) =>
      db.platform.query(`UPDATE ${table('tf_conversations')} SET project_id=$2 WHERE id=$1`, [chat, id]);
    const privateReplyShown = async () => {
      const response = await history(messages, { headers: { origin, cookie: member.cookie } });
      assert.equal(response.status, 200);
      const text = (await response.json()).messages.at(-2).parts[0].text;
      if (text !== note) assert.match(text, /Answer/);
      return text !== note;
    };
    const replyShown = async () => !JSON.stringify(await compare(messages)).includes('This reply is hidden');
    const receiptShown = async () => (await compare(messages)).messages.at(-3).tools[0].fileId === callId;
    const shown = async (sources: object[]) => {
      await setReply(sources);
      const privateReply = await privateReplyShown();
      await setProject(project);
      const projectReply = await replyShown();
      await setProject(null);
      await setReply([]);
      await setReceipt(sources);
      const receipt = await receiptShown();
      await setReceipt([]);
      return { privateReply, projectReply, receipt };
    };
    const trips = async (
      sources: object[],
      set: (sources: object[]) => Promise<unknown>,
      visible: () => Promise<boolean>,
    ) => {
      await set(sources);
      assert.equal(await visible(), true);
      const start = roundTrips;
      const response = await history(messages, { headers: { origin, cookie: member.cookie } });
      assert.equal(response.status, 200);
      await response.text();
      const count = roundTrips - start;
      await set([]);
      return count;
    };
    for (const [name, sources, privateReply, projectReply, receipt] of [
      ['rows of a readable table', [rows(readable[0])], true, true, true],
      ['schema of a readable table', [schema(readable[0])], true, true, true],
      ['schema of a manage-only table', [schema(managed)], true, false, true],
      ['rows of a manage-only table', [rows(managed)], false, false, false],
      ['table without a grant', [schema(foreign)], false, false, false],
      [
        'one forbidden table among readable ones',
        [...readable.map(id => rows(id)), rows(foreign)],
        false,
        false,
        false,
      ],
      ['old row revision', [rows(readable[0], target)], true, false, false],
      ['old schema revision', [schema(readable[0], applied)], true, false, false],
      ['deleted table', [rows(randomUUID())], false, false, false],
      ['removed skill with a saved revision', [skill(savedSkill)], false, false, false],
      ['unknown skill', [skill(randomUUID())], false, false, false],
      ['unavailable app beside a readable table', [catalog, rows(readable[0])], false, false, false],
    ] as const)
      assert.deepEqual(await shown([...sources]), { privateReply, projectReply, receipt }, name);
    for (const [name, set, visible] of [
      ['receipt', setReceipt, receiptShown],
      ['personal reply', setReply, privateReplyShown],
    ] as const) {
      const one = await trips([schema(readable[0])], set, visible);
      const many = await trips(
        readable.flatMap(id => [schema(id), rows(id)]),
        set,
        visible,
      );
      t.diagnostic(`${name} database round trips: 1 table source ${one}, 128 table sources ${many}`);
      assert.ok(many <= one + 1, `${name}: ${many} round trips for 128 table sources, ${one} for one`);
    }
    await db.platform.query(`DELETE FROM ${table('tf_grants')} WHERE team_id=$1`, [readers]);
    assert.deepEqual(
      await shown([rows(readable[0])]),
      { privateReply: false, projectReply: false, receipt: false },
      'revoked grant',
    );
    await db.databaseAdmin.query('BEGIN');
    await db.databaseAdmin.query('SET LOCAL session_replication_role=replica');
    await db.databaseAdmin.query(
      `INSERT INTO ${table('tf_workspace_skills')}(id,creator_id,saved_revision,enabled) VALUES($1,$2,$3,false)`,
      [savedSkill, member.mid, 'c'.repeat(64)],
    );
    await db.databaseAdmin.query(
      `INSERT INTO ${table('tf_skill_person_grants')}(skill_id,membership_id,permission) VALUES($1,$2,'read')`,
      [savedSkill, member.mid],
    );
    await db.databaseAdmin.query('COMMIT');
    await setReply([skill(savedSkill)]);
    assert.equal(await privateReplyShown(), true, 'disabled skill');
    await db.databaseAdmin.query(`UPDATE ${table('tf_workspace_skills')} SET deleted_at=now() WHERE id=$1`, [
      savedSkill,
    ]);
    assert.equal(await privateReplyShown(), false, 'deleted skill');
    await setReply([]);
    await db.platform.query(`DELETE FROM ${stepRows} WHERE call_id=$1`, [callId]);
    await db.platform.query(`DELETE FROM ${table('tf_conversation_tool_calls')} WHERE id=$1`, [callId]);
    await compare(messages);
  }
  const calls = table('tf_conversation_tool_calls');
  const turns = table('tf_conversation_turns');
  const steps = table('tf_conversation_execution_steps');
  const receiptId = randomUUID();
  {
    const turn = (
      await db.platform.query(`SELECT id FROM ${turns} WHERE conversation_id=$1 AND accepted_sequence=51`, [chat])
    ).rows[0].id;
    const imageCall = { tool: 'images.generate', prompt: 'A hillside', count: 2, quality: 'standard' } as const;
    const { imageCallHash, imageOutputId } = await import('../../../packages/conversations/src/image-outputs.ts');
    const hash = imageCallHash(imageCall);
    const imageId = imageOutputId({ kind: 'turn', turnId: turn }, hash, 0);
    await db.platform.query(
      `INSERT INTO ${calls}(id,conversation_id,turn_id,sequence,tool,status)
    VALUES($1,$2,$3,1,'images.generate','running')`,
      [receiptId, chat, turn],
    );
    await db.platform.query(`INSERT INTO ${steps}(call_id,turn_id,call,sources) VALUES($1,$2,$3,'[]')`, [
      receiptId,
      turn,
      imageCall,
    ]);
    const pending = (await compare(messages)).messages.at(-3).tools[0];
    assert.deepEqual(
      pending.images.map(image => image.state),
      ['pending', 'pending'],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_image_generations')}(id,origin_kind,origin_id,conversation_id,call_hash,ordinal,creator_membership_id,state,prompt,image_model_id)
    VALUES($1,'turn',$2,$3,$4,0,$5,'saved','A hillside','fixture')`,
      [imageId, turn, chat, hash, member.mid],
    );
    await db.platform.query(`UPDATE ${calls} SET status='completed' WHERE id=$1`, [receiptId]);
    await db.platform.query(`UPDATE ${steps} SET output='{"result":{},"sources":[]}' WHERE call_id=$1`, [receiptId]);
    assert.deepEqual((await compare(messages)).messages.at(-3).tools[0].images, [
      { index: 0, id: imageId, state: 'saved' },
    ]);
    await db.platform.query(`UPDATE ${calls} SET tool='coding.run' WHERE id=$1`, [receiptId]);
    await db.platform.query(`UPDATE ${steps} SET call='{"tool":"coding.run"}' WHERE call_id=$1`, [receiptId]);
    assert.equal((await compare(messages)).messages.at(-3).tools[0].codingRun, undefined);
    await db.platform.query(
      `INSERT INTO ${table('tf_coding_runs')}(id,membership_id,user_id,conversation_id,turn_id,generation,agent,repository,task,plan_owner_membership_id,digest,expires_at)
    VALUES($1,$2,$3,$4,$5,1,'copilot','fixture/history','Read the guide',$2,repeat('a',64),now()+interval '1 hour')`,
      [receiptId, member.mid, member.id, chat, turn],
    );
    assert.equal((await compare(messages)).messages.at(-3).tools[0].codingRun, true);
    await db.platform.query(`DELETE FROM ${steps} WHERE call_id=$1`, [receiptId]);
    await db.platform.query(`DELETE FROM ${calls} WHERE id=$1`, [receiptId]);
  }
  const change = { store: 'memory', operation: 'edit', title: 'Travel preferences' };
  for (const [tool, result, expected] of [
    ['memory.edit', { status: 'applied', change: { ...change, private: 'omit' } }, { memoryChange: change }],
    ['files.create', { file: { id: receiptId } }, { fileId: receiptId }],
    [
      'skills.draft',
      { status: 'saved', skillId: receiptId, skillName: 'Travel' },
      { savedSkill: { id: receiptId, name: 'Travel' } },
    ],
    ['followups.schedule', { followUp: { id: receiptId } }, { followUpId: receiptId }],
    ['api.request', { status: 'sent', response: { status: 202, body: 'private' } }, { api: { httpStatus: 202 } }],
    [
      'integrations.connect',
      { status: 'connect-card', app: 'github' },
      { integration: { action: 'connect', app: 'github' } },
    ],
    ['browser.act', { error: 'browser-busy' }, { browserNotOpened: true }],
    [
      'knowledge.retrieve',
      { provider: 'knowledge', error: 'knowledge-unavailable' },
      { knowledge: { action: null, status: 'unavailable', branches: [] } },
    ],
    [
      'web.search',
      {
        kind: 'public-web',
        status: 'empty',
        sources: [],
        pages: [],
        window: 'any',
        widened: false,
        retrievedAt: '2026-01-01T00:00:00Z',
        untrusted: true,
      },
      { web: { status: 'empty', urls: [], failedUrls: [], widened: false, sources: [] } },
    ],
  ] as const) {
    await db.platform.query(
      `WITH c AS (
        INSERT INTO ${calls}(id,conversation_id,turn_id,sequence,tool,status,activity,narration)
        SELECT $1,$2,id,1,$3,'completed','Stored activity',$5
        FROM ${turns} WHERE conversation_id=$2 AND accepted_sequence=51 RETURNING *)
       INSERT INTO ${steps}(call_id,turn_id,call,sources,output)
       SELECT id,turn_id,jsonb_build_object('tool',tool),'[]',$4 FROM c`,
      [receiptId, chat, tool, { result, sources: [] }, toolNarration('Stored message', 'Stored narration')],
    );
    const receipt = (await compare(messages)).messages.at(-3).tools[0];
    assert.deepEqual([receipt.said, receipt.narration], ['Stored message', 'Stored narration']);
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(receipt[key], value);
    const removed = {
      kind: 'knowledge-document',
      workspaceId: item.id,
      sourceId: randomUUID(),
      documentId: randomUUID(),
      revisionId: randomUUID(),
      publicationId: randomUUID(),
      accessEpoch: 1,
    };
    await db.platform.query(`UPDATE ${steps} SET sources=$2 WHERE call_id=$1`, [receiptId, JSON.stringify([removed])]);
    const redacted = (await compare(messages)).messages.at(-3).tools[0];
    assert.equal(redacted.presentation.label, 'Used a tool');
    assert.deepEqual([redacted.said, redacted.narration], [null, null]);
    await db.platform.query(`DELETE FROM ${steps} WHERE call_id=$1`, [receiptId]);
    await db.platform.query(`DELETE FROM ${calls} WHERE id=$1`, [receiptId]);
  }
  {
    const turn = (
      await db.platform.query(`SELECT id FROM ${turns} WHERE conversation_id=$1 AND accepted_sequence=51`, [chat])
    ).rows[0].id;
    const cases = await seedReceipts(db.databaseAdmin, table, { chat, turn, member });
    const receipts = async (view: string, page = compare(messages)) => {
      const { tools } = (await page).messages.at(-3);
      assert.equal(tools.length, cases.length, view);
      return new Map(tools.map(tool => [tool.id, tool]));
    };
    const visible = await receipts('visible');
    for (const { id, name, expected } of cases) {
      const receipt = visible.get(id);
      for (const [key, value] of Object.entries(expected)) {
        const actual = receipt[key];
        if (value instanceof RegExp) assert.match(actual ?? '', value, `${name} ${key}`);
        else if (key === 'presentation' && value.label instanceof RegExp) {
          assert.match(actual.label, value.label, name);
          assert.equal(actual.brand, value.brand, name);
        } else if (value && ['rowView', 'rowChange'].includes(key))
          assert.deepEqual(actual, { callId: id, ...value }, `${name} ${key}`);
        else assert.deepEqual(actual, value, `${name} ${key}`);
      }
    }
    const missing = { kind: 'workflow-definition', workflowId: randomUUID(), revision: randomUUID() };
    await db.platform.query(`UPDATE ${results} SET sources=$2 WHERE conversation_id=$1`, [
      chat,
      JSON.stringify([missing]),
    ]);
    for (const receipt of (await receipts('hidden', comparePersonalHidden())).values())
      for (const key of [
        'rowView',
        'rowChange',
        'workflows',
        'apps',
        'subagents',
        'blockingWorkflows',
        'waitingRowDraft',
      ])
        assert.equal(receipt[key], undefined, key);
    await db.platform.query(`UPDATE ${results} SET sources='[]' WHERE conversation_id=$1`, [chat]);
    await db.platform.query(`UPDATE ${steps} SET sources=$2 WHERE turn_id=$1`, [turn, JSON.stringify([missing])]);
    for (const receipt of (await receipts('withheld')).values())
      assert.equal(receipt.presentation.label, 'Used a tool');
    await db.platform.query(`UPDATE ${memberships} SET role='admin' WHERE id=$1`, [member.mid]);
    await db.platform.query(`UPDATE ${steps} SET sources='[]' WHERE turn_id=$1`, [turn]);
    const denied = cases.find(entry => entry.name === 'deny-add');
    assert.match((await receipts('admin')).get(denied.id).activityDetail, /Your admin role/);
    await db.platform.query(`UPDATE ${memberships} SET role='member' WHERE id=$1`, [member.mid]);
    const seeded = `(SELECT id FROM ${calls} WHERE turn_id='${turn}')`;
    await db.databaseAdmin.query(
      `DELETE FROM ${table('tf_chat_authoring_decisions')} WHERE draft_id IN ${seeded};
      DELETE FROM ${table('tf_chat_authoring_drafts')} WHERE id IN ${seeded};
      DELETE FROM ${steps} WHERE turn_id='${turn}';
      DELETE FROM ${calls} WHERE turn_id='${turn}'`,
    );
  }
  await db.platform.query(
    `WITH c AS (
    INSERT INTO ${calls}(id,conversation_id,turn_id,sequence,tool,status)
    SELECT gen_random_uuid(),$1,id,1,'google.read',CASE WHEN accepted_sequence=51 THEN 'completed' ELSE 'running' END FROM ${turns} WHERE conversation_id=$1 RETURNING *)
    INSERT INTO ${steps}(call_id,turn_id,call,sources,output)
    SELECT id,turn_id,'{"tool":"google.read","operation":{"kind":"calendar.events.list","calendarId":"primary"}}','[]','{"result":{},"sources":[]}' FROM c WHERE status='completed'`,
    [chat],
  );
  const callId = (await compare(messages)).messages.at(-3).calendarResults[0].callId;
  const integrations = table('tf_google_integrations');
  const grants = table('tf_google_grants');
  const integrationId = randomUUID();
  const scopes = ['https://www.googleapis.com/auth/calendar'];
  await db.platform.query(
    `INSERT INTO ${integrations}(id,user_id,membership_id,generation,status,account_id,email,credential,scopes)
    VALUES($1,$2,$3,1,'connected','test-google','calendar@example.test','{}',$4)`,
    [integrationId, member.id, member.mid, scopes],
  );
  const event = {
    id: 'meeting1',
    summary: 'Team meeting',
    start: { dateTime: '2026-10-05T09:00:00Z' },
    end: { dateTime: '2026-10-05T10:00:00Z' },
  };
  await db.platform.query(`UPDATE ${steps} SET output=$1 WHERE call_id=$2`, [
    {
      result: { provider: 'google-workspace', untrusted: true, data: { untrusted: true, data: { items: [event] } } },
      sources: [
        {
          kind: 'google-integration',
          integrationId,
          accountId: 'test-google',
          membershipId: member.mid,
          generation: 1,
          scopes,
          requiredScopes: scopes,
        },
      ],
    },
    callId,
  ]);
  const calendar = async () => (await compare(messages)).messages.at(-3).calendarResults[0];
  assert.equal((await calendar()).events[0].title, event.summary);
  await db.platform.query(`UPDATE ${integrations} SET scopes=$2 WHERE id=$1`, [
    integrationId,
    ['https://www.googleapis.com/auth/drive'],
  ]);
  assert.equal((await calendar()).kind, 'unavailable');
  await db.platform.query(`UPDATE ${integrations} SET scopes=$2 WHERE id=$1`, [integrationId, scopes]);
  await db.platform.query(`UPDATE ${integrations} SET ownership='shared' WHERE id=$1`, [integrationId]);
  assert.equal((await calendar()).kind, 'unavailable');
  await db.platform.query(
    `INSERT INTO ${grants}(integration_id,grantee,role,granted_by) VALUES($1,'workspace','use',$2)`,
    [integrationId, member.mid],
  );
  assert.equal((await calendar()).events[0].title, event.summary);
  await db.platform.query(`DELETE FROM ${grants} WHERE integration_id=$1`, [integrationId]);
  assert.equal((await calendar()).kind, 'unavailable');
  await db.platform.query(`UPDATE ${integrations} SET ownership='personal',generation=2 WHERE id=$1`, [integrationId]);
  assert.equal((await calendar()).kind, 'unavailable');
  const setSources = async (sources: unknown[], relation = results) => {
    await db.platform.query('DELETE FROM app.api_rate_limits');
    await db.platform.query(`UPDATE ${relation} SET sources=$2 WHERE conversation_id=$1`, [
      chat,
      JSON.stringify(sources),
    ]);
  };
  const google = {
    kind: 'google-integration',
    integrationId,
    membershipId: member.mid,
    accountId: 'test-google',
    generation: 2,
    scopes,
    requiredScopes: scopes,
  };
  await setSources([google]);
  const granted = await compare(messages);
  assert.match(granted.messages.at(-2).parts[0].text, /Answer/);
  await setSources([{ ...google, generation: 1 }]);
  assert.match((await compare(messages)).messages.at(-2).parts[0].text, /Google account/);
  const protectedPage = async (status = 200) => {
    const response = await history(messages, {
      headers: { cookie: member.cookie },
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, status);
    const body = await response.json();
    for (const secret of [personalToken, teamToken, ring.keys.fixture])
      assert.ok(!JSON.stringify(body).includes(secret));
    if (status === 503) {
      assert.equal(response.headers.get('retry-after'), '5');
      assert.deepEqual(body, { error: 'conversations-unavailable' });
      return;
    }
    const { digest, ...page } = body;
    assert.equal(digest, createHash('sha256').update(JSON.stringify(page)).digest('hex'));
    assert.equal(page.nextBefore, 4);
    assert.deepEqual(page.messages.at(-1), granted.messages.at(-1));
    return body;
  };
  await setSources([{ kind: 'unknown' }]);
  assert.match((await protectedPage()).messages.at(-2).parts[0].text, /hidden/);
  await setSources([
    { kind: 'personal-memory', membershipId: member.mid },
    { kind: 'private-conversation', conversationId: chat },
  ]);
  assert.deepEqual(await protectedPage(), granted);
  await setSources([{ kind: 'personal-memory', membershipId: other.mid }]);
  assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  const team = randomUUID();
  const integration = randomUUID();
  const sourceId = randomUUID();
  await db.platform.query(`INSERT INTO ${table('tf_teams')}(id,name) VALUES($1,'Source team')`, [team]);
  await db.platform.query(`INSERT INTO ${table('tf_member_teams')}(team_id,membership_id) VALUES($1,$2)`, [
    team,
    member.mid,
  ]);
  await setSources([{ kind: 'creation-team', authority: 'agent', teamId: team }]);
  assert.deepEqual(await protectedPage(), granted);
  await db.platform.query(
    `INSERT INTO ${table('tf_integrations')}(id,owning_team_id,name,credential,creation_intent,created_by) VALUES ($1,$2,'History','{}','{}','{}')`,
    [integration, team],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_integration_sources')}(id,integration_id,owner,repo) VALUES($1,$2,'fixture','history')`,
    [sourceId, integration],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_integration_grants')}(integration_id,team_id,permission) VALUES($1,$2,'read'),($1,$2,'use')`,
    [integration, team],
  );
  const teamGrants = table('tf_integration_source_grants');
  await db.platform.query(`INSERT INTO ${teamGrants}(integration_id,source_id,team_id) VALUES($1,$2,$3)`, [
    integration,
    sourceId,
    team,
  ]);
  await setSources([{ kind: 'integration-source', integrationId: integration, sourceId }]);
  assert.deepEqual(await protectedPage(), granted);
  await db.platform.query(`DELETE FROM ${teamGrants} WHERE source_id=$1`, [sourceId]);
  assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  const selection = table('tf_github_chat_selection');
  const binding = {
    workspaceId: item.id,
    accountId,
    membershipId: member.mid,
    generation: 1,
    purpose: 'token' as const,
  };
  const encrypted = personalCipher(ring).encrypt(binding, personalToken);
  await db.platform.query(
    `INSERT INTO ${table('tf_github_accounts')}(id,owner_membership_id,generation,state,config_hash,identity,credential,use_for_chat)
     VALUES($1,$2,1,'active',$4,'{"id":"1","login":"fixture"}',$3,true)`,
    [accountId, member.mid, encrypted, configurationHash(oauth)],
  );
  await db.platform.query(
    `INSERT INTO ${selection}(conversation_id,account_id,account_generation,version,context_start) VALUES($1,$2,1,1,1)`,
    [chat, accountId],
  );
  const github = (number: number) => ({
    kind: 'github-personal',
    accountId,
    membershipId: member.mid,
    conversationId: chat,
    generation: 1,
    selectionVersion: 1,
    proof: {
      operation: { kind: 'issue.read', owner: 'fixture', repo: 'history', number },
      transport: 'rest',
      digest: 'a'.repeat(64),
    },
  });
  await setSources([google, github(1)]);
  assert.deepEqual(await protectedPage(), granted);
  const fastifyPage = async (status = 200) => {
    const response = await reference(messages, { cookie: member.cookie });
    assert.equal(response.status, status);
    const page = await response.json();
    for (const secret of [personalToken, teamToken, ring.keys.fixture])
      assert.ok(!JSON.stringify(page).includes(secret));
    if (status === 503) assert.deepEqual(page, { error: 'conversations-unavailable' });
    return page;
  };
  await setSources([github(1), github(1)]);
  const beforeDuplicate = providerCalls.length;
  assert.deepEqual(await fastifyPage(), granted);
  assert.equal(providerCalls.length, beforeDuplicate + 1);
  await setSources([google, github(1)]);
  assert.deepEqual(await compare(messages), granted);
  await compare(messages, 200, member.cookie, 'HEAD');
  assert.deepEqual(providerCalls, Array(6).fill('/repos/fixture/history/issues/1'));
  const [{ revision }] = (
    await db.platform.query(
      `SELECT concat_ws(':',s.xmin,a.xmin) AS revision FROM ${selection} s JOIN ${table('tf_github_accounts')} a ON a.id=s.account_id WHERE s.conversation_id=$1`,
      [chat],
    )
  ).rows;
  const request = {
    workspace: item.id,
    user: member.id,
    membership: member.mid,
    generation: 1,
    selection_version: 1,
    revision,
    origin: { kind: 'chat', conversationId: chat },
    binding: { Personal: { account_id: accountId, proof: github(1).proof } },
  };
  const beforeCheck = providerCalls.length;
  const withoutGitHub = startVerifier(undefined, {
    GITHUB_OAUTH_CLIENT_ID: undefined,
    GITHUB_OAUTH_CLIENT_SECRET: undefined,
    GITHUB_OAUTH_REDIRECT_URI: undefined,
    GITHUB_MCP_READ_BINDINGS: undefined,
  });
  assert.equal(await withoutGitHub(request), 'Revoked');
  const withoutKey = startVerifier(undefined, { INTEGRATION_CREDENTIAL_KEY: undefined });
  assert.equal(await withoutKey(request), 'Credential');
  const invalidProof = { ...github(1).proof, accessTargets: [github(2).proof.operation] };
  for (const invalid of [
    { user: other.id },
    { membership: other.mid },
    { selection_version: 2 },
    { revision: '1:1' },
    { binding: { Personal: { account_id: accountId, proof: invalidProof } } },
  ])
    assert.equal(await check({ ...request, ...invalid }), 'Revoked');
  const actor = { kind: 'human' as const, userId: member.id, membershipId: member.mid };
  const verify = (source: object, milliseconds: number, viewer = actor) =>
    deferRemoteSourceChecks(
      () => {
        if (milliseconds < 0) remoteSourceCheckDeadline();
        return verifier.transaction(item.id, githubCompatibility, tx =>
          requireProtectedSource({ ...tx, readOnly: true }, viewer, sourceDependencySchema.parse(source)),
        );
      },
      { milliseconds },
    );
  const revoked = (error: unknown) =>
    error instanceof AccessDenied && !(error instanceof SourceAuthorizationUnavailable);
  await assert.rejects(verify(github(1), 5000, { ...actor, userId: other.id }), revoked);
  await assert.rejects(verify(github(1), 5000, { ...actor, membershipId: other.mid }), revoked);
  await assert.rejects(verify({ ...github(1), selectionVersion: 2 }, 5000), revoked);
  await assert.rejects(verify(github(1), -1), SourceAuthorizationUnavailable);
  assert.equal(providerCalls.length, beforeCheck);
  await assert.rejects(verify(github(11), 400), SourceAuthorizationUnavailable);
  assert.equal(providerCalls.at(-1), '/repos/fixture/history/issues/11');
  assert.equal(await check(request), 'Granted');
  const scoped = startVerifier('fixture/other');
  assert.equal(await scoped(request), 'Unavailable');
  assert.equal(await check({ ...request, user: other.id }), 'Revoked');
  assert.equal(await check({ ...request, selection_version: 2 }), 'Revoked');
  assert.equal(await check({ ...request, revision: 'stale' }), 'Revoked');
  assert.equal(providerCalls.length, beforeCheck + 2);
  const overlap = { ...request, binding: { Personal: { account_id: accountId, proof: github(12).proof } } };
  const firstCheck = check(overlap);
  assert.equal(await Promise.race([started.promise, firstCheck]), undefined);
  const secondCheck = check(overlap);
  try {
    assert.equal(await check({ ...overlap, revision: 'stale' }), 'Revoked');
    assert.equal(await check(request), 'Granted');
  } finally {
    finish.resolve();
  }
  assert.deepEqual(await Promise.all([firstCheck, secondCheck]), ['Granted', 'Granted']);
  const checks = () => providerCalls.filter(path => path === '/repos/fixture/history/issues/12').length;
  assert.equal(checks(), 1);
  assert.equal(await check(overlap), 'Granted');
  assert.equal(checks(), 2);
  const accounts = table('tf_atlassian_accounts');
  const atlasGrants = table('tf_atlassian_account_team_grants');
  const atlas = {
    kind: 'atlassian-source',
    accountId: randomUUID(),
    sourceId: randomUUID(),
    membershipId: member.mid,
    binding: '{"project":1}',
    generation: 1,
    grantsVersion: 1,
  };
  const personal = randomUUID();
  for (const id of [atlas.accountId, personal])
    await db.platform.query(
      `INSERT INTO ${accounts}(id,protocol,ownership,owner_membership_id,state,config_hash,identity,resources,scopes,credential,expires_at)
       VALUES($1,'atlassian-rest',$2,$3,'active','fixture','{"id":"reader","qualification":"verified"}','[{"id":"site"}]',ARRAY['read:jira-work'],'{}',now()+interval '1 hour')`,
      [id, id === personal ? 'personal' : 'business', id === personal ? member.mid : null],
    );
  await db.platform.query(
    `INSERT INTO ${table('tf_atlassian_sources')}(id,account_id,membership_id,name,binding) VALUES($1,$2,$3,'Fixture',$4)`,
    [atlas.sourceId, atlas.accountId, member.mid, atlas.binding],
  );
  const retain = (sources: object[]) =>
    db.platform.query(`UPDATE ${steps} SET sources=$1 WHERE call_id=$2`, [JSON.stringify(sources), callId]);
  const label = (page: typeof granted) => page.messages.at(-3).tools[0].presentation.label;
  const answer = async () => (await protectedPage()).messages.at(-2).parts[0].text;
  await db.platform.query(`UPDATE ${integrations} SET generation=1 WHERE id=$1`, [integrationId]);
  await retain([atlas]);
  await setSources([atlas]);
  const standalone = await protectedPage();
  assert.match(standalone.messages.at(-2).parts[0].text, /an app or source it used was removed/);
  assert.equal(label(standalone), 'Used a tool');
  await db.platform.query(`INSERT INTO ${atlasGrants} VALUES($1,$2)`, [atlas.accountId, team]);
  assert.notEqual(label(await compare(messages)), 'Used a tool');
  await setSources([{ ...atlas, generation: 2, grantsVersion: 2 }]);
  assert.match(await answer(), /Answer/);
  await setSources([atlas]);
  await db.platform.query(`UPDATE ${integrations} SET generation=2 WHERE id=$1`, [integrationId]);
  await retain([]);
  const documents = table('tf_knowledge_documents');
  const revisions = table('tf_knowledge_revisions');
  const archive = randomUUID();
  async function cite(provider: 'note' | 'jira' | 'conversation', sources: object[]) {
    const ref = {
      kind: 'knowledge-document',
      workspaceId: item.id,
      sourceId: randomUUID(),
      documentId: randomUUID(),
      revisionId: randomUUID(),
      publicationId: randomUUID(),
      accessEpoch: 1,
    };
    await db.platform.query(
      `INSERT INTO ${table('tf_knowledge_sources')}(id,provider,account_namespace,selection,owner_membership_id)
       VALUES($1,$2,'site',$3,$4)`,
      [
        ref.sourceId,
        provider,
        provider === 'conversation' ? 'conversations' : provider === 'jira' ? '{}' : ref.documentId,
        member.mid,
      ],
    );
    await db.platform.query(`INSERT INTO ${documents}(id,source_id,native_id) VALUES($1,$2,$3)`, [
      ref.documentId,
      ref.sourceId,
      provider === 'conversation' ? archive : 'issue:1',
    ]);
    await db.platform.query(
      `INSERT INTO ${revisions}(id,document_id,source_revision,title,original,original_bytes,parser_profile,sources,fingerprint)
       VALUES($1,$2,'v1','Test',$3,1,'{}',$4,repeat('a',64))`,
      [
        ref.revisionId,
        ref.documentId,
        { kind: 'object', key: ref.revisionId, bytes: 1, sha256: 'a'.repeat(64) },
        JSON.stringify(sources),
      ],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_knowledge_publications')}(id,document_id,revision_id,markdown,pages,tokens,chunk_count,fingerprint)
       VALUES($1,$2,$3,'x',1,1,1,repeat('a',64))`,
      [ref.publicationId, ref.documentId, ref.revisionId],
    );
    await db.platform.query(`UPDATE ${documents} SET observed_revision_id=$2,lexical_publication_id=$3 WHERE id=$1`, [
      ref.documentId,
      ref.revisionId,
      ref.publicationId,
    ]);
    return ref;
  }
  const leaf = await cite('note', [atlas, google]);
  const middle = await cite('note', [leaf]);
  const root = await cite('conversation', [middle, leaf]);
  await db.platform.query(
    `INSERT INTO ${chats}(id,owner_user_id,owner_membership_id,is_closed) VALUES($1,$2,$3,true)`,
    [archive, member.id, member.mid],
  );
  await db.platform.query(
    `WITH m AS (INSERT INTO ${table('tf_conversation_messages')}(id,conversation_id,sequence,author_kind,membership_id)
       VALUES(gen_random_uuid(),$1,1,'human',$2) RETURNING id)
     INSERT INTO ${table('tf_knowledge_conversation_revisions')}(revision_id,conversation_id,generation,covered_through,coverage_message_id,requester_user_id,requester_membership_id,original_text)
     SELECT $3,c.id,c.activity_generation,1,m.id,$4,$2,'x' FROM m,${chats} c WHERE c.id=$1`,
    [archive, member.mid, root.revisionId, member.id],
  );
  const dependencies = (sources: object[]) =>
    db.platform.query(`UPDATE ${revisions} SET sources=$2 WHERE id=$1`, [leaf.revisionId, JSON.stringify(sources)]);
  await setSources([root]);
  await db.platform.query('BEGIN');
  try {
    await db.platform.query(`SELECT id FROM ${accounts} WHERE id=$1 FOR UPDATE`, [atlas.accountId]);
    await db.platform.query(`SELECT id FROM ${table('tf_atlassian_sources')} WHERE id=$1 FOR UPDATE`, [atlas.sourceId]);
    await db.platform.query(`SELECT id FROM ${chats} WHERE id=$1 FOR UPDATE`, [archive]);
    assert.deepEqual(await protectedPage(), granted);
  } finally {
    await db.platform.query('ROLLBACK');
  }
  await db.platform.query(`UPDATE ${chats} SET is_closed=false WHERE id=$1`, [archive]);
  assert.match(await answer(), /knowledge source/);
  await db.platform.query(`UPDATE ${chats} SET is_closed=true WHERE id=$1`, [archive]);
  await db.platform.query(`DELETE FROM ${atlasGrants} WHERE account_id=$1`, [atlas.accountId]);
  assert.match(await answer(), /knowledge source/);
  await db.platform.query(`INSERT INTO ${table('tf_atlassian_account_member_grants')} VALUES($1,$2)`, [
    atlas.accountId,
    member.mid,
  ]);
  assert.match(await answer(), /Answer/);
  await db.platform.query(`UPDATE ${accounts} SET expires_at=now() WHERE id=$1`, [atlas.accountId]);
  assert.match(await answer(), /knowledge source/);
  await db.platform.query(`UPDATE ${accounts} SET expires_at=now()+interval '1 hour' WHERE id=$1`, [atlas.accountId]);
  await db.platform.query(`UPDATE ${table('tf_atlassian_sources')} SET enabled=false WHERE id=$1`, [atlas.sourceId]);
  assert.match(await answer(), /knowledge source/);
  await db.platform.query(`UPDATE ${table('tf_atlassian_sources')} SET enabled=true WHERE id=$1`, [atlas.sourceId]);
  for (const staleSource of [
    { ...atlas, binding: 'not json' },
    { ...atlas, binding: '{}' },
    { ...atlas, generation: 2 },
    { ...atlas, grantsVersion: 2 },
    { ...atlas, membershipId: other.mid },
    { ...google, generation: 1 },
    { ...middle, workspaceId: randomUUID() },
    { ...middle, revisionId: randomUUID() },
    { ...middle, publicationId: randomUUID() },
    root,
    leaf,
  ]) {
    await dependencies([staleSource]);
    assert.match(await answer(), /knowledge source/);
  }
  const web = { kind: 'public-web', url: 'https://example.test/' };
  await dependencies(Array.from({ length: 1000 }, (_, i) => ({ ...web, url: web.url + i })));
  assert.match(await answer(), /knowledge source/);
  await dependencies(Array(10000).fill(web));
  assert.match(await answer(), /knowledge source/);
  await dependencies([]);
  await db.platform.query(
    `UPDATE ${documents} SET tombstoned_at=now(),retain_until=now()+interval '31 days' WHERE id=$1`,
    [leaf.documentId],
  );
  assert.match(await answer(), /knowledge source/);
  await setSources([leaf]);
  assert.match(await answer(), /removed or replaced by you/);
  await db.platform.query(`UPDATE ${table('tf_knowledge_sources')} SET owner_membership_id=$2 WHERE id=$1`, [
    leaf.sourceId,
    other.mid,
  ]);
  assert.match(await answer(), /knowledge source/);
  await db.platform.query(`UPDATE ${table('tf_knowledge_sources')} SET owner_membership_id=$2 WHERE id=$1`, [
    leaf.sourceId,
    member.mid,
  ]);
  await db.platform.query(`UPDATE ${documents} SET tombstoned_at=NULL,retain_until=NULL WHERE id=$1`, [
    leaf.documentId,
  ]);
  for (const staleRef of [
    { ...leaf, accessEpoch: 2 },
    { ...leaf, publicationId: randomUUID() },
  ]) {
    await setSources([staleRef]);
    assert.match(await answer(), /knowledge source/);
  }
  const jira = await cite('jira', []);
  const site = { cloudId: 'site', accountId: personal, accountGeneration: 1, atlassianAccountId: 'reader' };
  await db.platform.query(
    `INSERT INTO ${table('tf_knowledge_atlassian_sources')}(source_id,product,binding,selection,title,fingerprint,cursor)
     VALUES($1,'jira',$2,'{}','Test','fixture','{}')`,
    [jira.sourceId, site],
  );
  await db.platform.query(`INSERT INTO ${table('tf_knowledge_atlassian_members')} VALUES($1,$2)`, [
    jira.sourceId,
    member.mid,
  ]);
  await db.platform.query(
    `INSERT INTO ${table('tf_knowledge_atlassian_targets')}(source_id,target_id,kind,title) VALUES($1,'project:1','project','Test')`,
    [jira.sourceId],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_knowledge_atlassian_items')}(source_id,native_id,target_id,document_id,source_revision,seen_generation)
    VALUES($1,'issue:1','project:1',$2,'v1',1)`,
    [jira.sourceId, jira.documentId],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_knowledge_atlassian_access')}(source_id,native_id,membership_id,binding,observed_at,expires_at)
    VALUES($1,'issue:1',$2,$3,now(),now()+interval '4 minutes')`,
    [jira.sourceId, member.mid, site],
  );
  const proofs = table('tf_knowledge_access_proofs');
  await db.platform.query(
    `INSERT INTO ${proofs}(id,document_id,membership_id,access_epoch,principal,acl_version,membership_version,acl_checked_at,membership_checked_at,expires_at)
    VALUES(gen_random_uuid(),$1,$2,1,'reader','v1','1',now(),now(),now()+interval '4 minutes')`,
    [jira.documentId, member.mid],
  );
  await dependencies([jira]);
  await setSources([root]);
  assert.match(await answer(), /Answer/);
  await db.platform.query(
    `UPDATE ${proofs} SET acl_checked_at=now()-interval '2 minutes',membership_checked_at=now()-interval '2 minutes',expires_at=now()-interval '1 minute' WHERE document_id=$1`,
    [jira.documentId],
  );
  accessChecks.length = 0;
  assert.match(await answer(), /knowledge source/);
  assert.deepEqual(accessChecks, [
    { workspaceId: item.id, userId: member.id, membershipId: member.mid, documentIds: [jira.documentId] },
  ]);
  beforeAccessCheck = async () => {
    throw new Error('knowledge check failed');
  };
  assert.equal(await answer(), knowledgeUncheckedReply);
  beforeAccessCheck = async () => {
    await db.platform.query(
      `UPDATE ${proofs} SET acl_checked_at=now(),membership_checked_at=now(),expires_at=now()+interval '4 minutes' WHERE document_id=$1`,
      [jira.documentId],
    );
  };
  assert.match(await answer(), /Answer/);
  const checked = accessChecks.length;
  assert.match(await answer(), /Answer/);
  assert.equal(accessChecks.length, checked);
  beforeAccessCheck = async () => {};
  const adapterKey = createHmac('sha256', env.BETTER_AUTH_SECRET).update('workspace-adapter-v1').digest('hex');
  const accessCheck = async (payload: object, key?: string) =>
    (
      await app.inject({
        method: 'POST',
        url: '/v1/internal/knowledge-access',
        remoteAddress: '127.0.0.1',
        headers: { origin, ...(key ? { 'x-workspace-adapter': key } : {}) },
        payload,
      })
    ).statusCode;
  const accessRequest = {
    workspaceId: item.id,
    userId: member.id,
    membershipId: member.mid,
    documentIds: [jira.documentId],
  };
  assert.equal(await accessCheck(accessRequest), 404);
  assert.equal(await accessCheck(accessRequest, '0'.repeat(64)), 404);
  assert.equal(await accessCheck({ ...accessRequest, membershipId: other.mid }, adapterKey), 403);
  assert.equal(await accessCheck({ ...accessRequest, userId: randomUUID() }, adapterKey), 403);
  assert.equal(await accessCheck({ ...accessRequest, documentIds: [] }, adapterKey), 400);
  assert.equal(await accessCheck(accessRequest, adapterKey), 200);
  const throughListener = await fetch(`${front.address}/v1/internal/knowledge-access`, {
    method: 'POST',
    headers: { origin, cookie: member.cookie, 'content-type': 'application/json' },
    body: JSON.stringify(accessRequest),
  });
  assert.equal(throughListener.status, 404);
  const beforeNested = providerCalls.length;
  await dependencies([github(1)]);
  assert.match(await answer(), /Answer/);
  assert.equal(providerCalls.length, beforeNested + 1);
  assert.match((await fastifyPage()).messages.at(-2).parts[0].text, /Answer/);
  await dependencies([github(3)]);
  assert.match((await fastifyPage()).messages.at(-2).parts[0].text, /knowledge source/);
  assert.match(await answer(), /knowledge source/);
  await dependencies([github(4)]);
  await fastifyPage(503);
  await protectedPage(503);
  await dependencies([atlas]);
  await setSources([google, github(2)]);
  assert.deepEqual(await protectedPage(), granted);
  const source = (proof: object) => ({ ...github(1), proof: { ...github(1).proof, ...proof } });
  const repo = { owner: 'fixture', repo: 'history' };
  await setSources([source({ operation: { kind: 'file.read', ...repo, path: 'a.txt' }, transport: 'official-mcp' })]);
  assert.deepEqual(await compare(messages), granted);
  const methods = ['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'tools/call'];
  assert.deepEqual(mcpMethods, [...methods, ...methods]);
  drift = true;
  await compare(messages, 503);
  assert.equal(mcpMethods.filter(method => method === 'tools/call').length, 2);
  drift = false;
  const mcpProofs = catalog.map(([kind]) => {
    const paging = kind === 'pull.read' || kind === 'pull.diff' ? {} : { page: 1, perPage: 10 };
    const target = kind?.endsWith('.search')
      ? { query: 'fixture' }
      : { ...repo, ...(kind?.startsWith('pull.') ? { number: 2 } : {}) };
    return source({
      operation: { kind, ...target, ...paging },
      transport: 'official-mcp',
      digest: createHash('sha256').update(JSON.stringify(mcpOutput)).digest('hex'),
    });
  });
  for (const proof of mcpProofs) {
    await setSources([proof]);
    assert.deepEqual(await compare(messages), granted);
  }
  const structuredContent = {
    ok: true,
    labels: ['x1', 'x2'],
    note: null,
    score: 0.5,
    extra: { z: 1e-7, a: [1e20, 1e21, 0.000001] },
  };
  const annotations = { audience: ['assistant'], priority: 0.5, lastModified: '2025-04-01T10:00:00+02:00' };
  const normalized = {
    _meta: { progressToken: 1, z: true, a: false },
    content: [
      { type: 'text', text: 'fixture', annotations, _meta: { z: 1, a: 2 } },
      { type: 'image', data: 'YQ==', mimeType: 'image/png' },
      { type: 'audio', data: 'YQ', mimeType: 'audio/wav' },
      { type: 'resource', resource: { uri: 'urn:file', mimeType: 'text/plain', text: 'file' } },
      { type: 'resource', resource: { uri: 'urn:blob', blob: 'YQ==' } },
      { name: 'link', icons: [{ src: 'urn:icon', theme: 'dark' }], uri: 'urn:link', size: 4, type: 'resource_link' },
    ],
    structuredContent,
    isError: false,
    extension: { z: 'first', a: 'last' },
  };
  overrideOutput = {
    extension: normalized.extension,
    isError: false,
    structuredContent,
    content: normalized.content.map(block => ({
      ignored: true,
      ...Object.fromEntries(Object.entries(block).reverse()),
    })),
    _meta: { z: true, a: false, progressToken: 1 },
  };
  const mcpSearch = (query: string, result: object) =>
    source({
      operation: { kind: 'file.search', query, page: 1, perPage: 10 },
      transport: 'official-mcp',
      digest: createHash('sha256').update(JSON.stringify(result)).digest('hex'),
    });
  await setSources([mcpSearch('fixture', normalized)]);
  assert.deepEqual(await compare(messages), granted);
  overrideOutput = { ...normalized, extension: { a: 'last', z: 'first' } };
  assert.doesNotMatch(JSON.stringify(await compare(messages)), /Answer/);
  overrideOutput = { structuredContent };
  await setSources([mcpSearch('fixture', { content: [], structuredContent })]);
  assert.deepEqual(await compare(messages), granted);
  for (const invalid of [
    {},
    { structuredContent: { ok: false } },
    { structuredContent: { ok: true, labels: ['x', 'x'] } },
    { structuredContent: { ok: true, labels: ['wrong'] } },
    { structuredContent: { ok: true, labels: ['xyz'] } },
    { structuredContent: { ok: true, score: 0.3 } },
    { ...normalized, isError: true },
    { ...normalized, _meta: { progressToken: false } },
    { ...normalized, extension: Buffer.from(personalToken).toString('base64url') },
    { ...normalized, extension: 'x'.repeat(131072) },
    ...[
      { type: 'image', data: '!', mimeType: 'image/png' },
      { type: 'audio', data: 'YQ==' },
      { type: 'resource', resource: { uri: 'urn:blob', blob: '?' } },
      { type: 'resource_link', uri: 'urn:link' },
      { type: 'text', text: 'x', annotations: { priority: 2 } },
      { type: 'text', text: 'x', annotations: { lastModified: 'yesterday' } },
      { type: 'text', text: 'x', annotations: { lastModified: '2025-04-01T10:00Z' } },
      { type: 'tool_use' },
    ].map(block => ({ structuredContent, content: [block] })),
  ]) {
    overrideOutput = invalid;
    await compare(messages, 503);
  }
  overrideOutput = undefined;
  await setSources([mcpSearch('other', mcpOutput)]);
  const beforeInvalid = mcpMethods.length;
  await compare(messages, 503);
  assert.ok(!mcpMethods.slice(beforeInvalid).includes('tools/call'));
  await setSources([mcpProofs[0]!]);
  repeatCursor = true;
  await compare(messages, 503);
  repeatCursor = false;
  for (const operation of [
    { kind: 'pull.shipping', headSha: run.head_sha },
    { kind: 'pull.threads', perPage: 10 },
    { kind: 'pull.thread-comments', perPage: 10, threadId: 'T1', headSha: run.head_sha },
  ]) {
    await setSources([source({ operation: { ...operation, ...repo, number: 2 }, transport: 'graphql' })]);
    assert.deepEqual(await compare(messages), granted);
  }
  await setSources([
    source({ operation: { kind: 'pull.shipping', ...repo, number: 2, headSha: teamHead }, transport: 'graphql' }),
  ]);
  assert.doesNotMatch(JSON.stringify(await compare(messages)), /Answer/);
  await setSources([
    source({ operation: { kind: 'issue.search', query: 'empty', page: 1, perPage: 10 }, accessTargets: [] }),
  ]);
  assert.deepEqual(await compare(messages), granted);
  for (const kind of ['issue.search', 'pull.search', 'file.search', 'repository.search', 'repository.list']) {
    const list = kind === 'repository.list';
    const operation = { kind, page: 1, perPage: 10, ...(list ? {} : { query: 'empty' }) };
    const data = list ? { items: [], nextPage: null } : { total_count: 0, incomplete_results: false, items: [] };
    await setSources([source({ operation, digest: createHash('sha256').update(JSON.stringify(data)).digest('hex') })]);
    assert.deepEqual(await compare(messages), granted);
    await setSources([source({ operation })]);
    assert.match(JSON.stringify(await compare(messages)), /GitHub source it used changed/);
  }
  const agentId = randomUUID();
  const activation = randomUUID();
  const taskId = randomUUID();
  const taskRevision = 'f'.repeat(64);
  await db.platform.query(`INSERT INTO ${table('tf_agents')}(id,display_name) VALUES($1,'History')`, [agentId]);
  await db.platform.query(
    `INSERT INTO ${table('tf_agent_definitions')}(agent_id,revision,definition) VALUES($1,$2,'{}')`,
    [agentId, taskRevision],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_agent_activations')}(id,agent_id,definition_revision,scope) VALUES($1,$2,$3,'[]')`,
    [activation, agentId, taskRevision],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_agent_tasks')}(id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id)
    VALUES($1,$2,$3,$4,$5,$6,'[]','[]','{}',$1)`,
    [taskId, member.id, member.mid, agentId, activation, taskRevision],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_github_task_selection')}(task_id,account_id,account_generation,task_generation,version) VALUES($1,$2,1,0,1)`,
    [taskId, accountId],
  );
  const taskSource = { ...github(1), conversationId: undefined, taskId, taskGeneration: 0, origin: 'task' };
  await setSources([taskSource]);
  await db.platform.query('BEGIN');
  try {
    await db.platform.query(`SELECT id FROM ${table('tf_agent_tasks')} WHERE id=$1 FOR UPDATE`, [taskId]);
    await db.platform.query(`SELECT id FROM ${table('tf_github_accounts')} WHERE id=$1 FOR UPDATE`, [accountId]);
    assert.deepEqual(await compare(messages), granted);
  } finally {
    await db.platform.query('ROLLBACK');
  }
  await setSources([{ ...taskSource, selectionVersion: 2 }]);
  assert.doesNotMatch(JSON.stringify(await compare(messages)), /Answer/);
  const { batchDigest } = await import('../../../packages/github/src/write-provider.ts');
  const batchId = randomUUID();
  const snapshot = {
    id: batchId,
    workspaceId: item.id,
    membershipId: member.mid,
    commandId: randomUUID(),
    accountId,
    generation: 1,
    selectionVersion: 1,
    origin: { kind: 'task', taskId, callId: randomUUID(), generation: 0 },
    sources: [],
    actions: [{ kind: 'issue.create', ...repo, title: 'Test', body: 'Local' }],
    configurationDigest: 'a'.repeat(64),
    expiresAt: '2099-01-01T00:00:00.000Z',
  };
  const batches = table('tf_github_batches');
  await db.platform.query(
    `INSERT INTO ${batches}(id,membership_id,command_id,account_id,task_id,snapshot,digest,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [batchId, member.mid, snapshot.commandId, accountId, taskId, snapshot, batchDigest(snapshot), snapshot.expiresAt],
  );
  const batchSource = { ...taskSource, proof: undefined, batchId };
  await setSources([batchSource]);
  const beforeBatch = providerCalls.length;
  assert.deepEqual(await compare(messages), granted);
  assert.deepEqual(providerCalls.slice(beforeBatch), ['/repos/fixture/history', '/repos/fixture/history']);
  await db.platform.query(`UPDATE ${batches} SET digest=$2 WHERE id=$1`, [batchId, 'b'.repeat(64)]);
  assert.doesNotMatch(JSON.stringify(await compare(messages)), /Answer/);
  assert.equal(providerCalls.length, beforeBatch + 2);
  const retainBatch = async (sources: object[], actions: object[]) => {
    const next = {
      ...snapshot,
      id: randomUUID(),
      commandId: randomUUID(),
      sources: JSON.parse(JSON.stringify(sources)),
      actions,
    };
    await db.platform.query(
      `INSERT INTO ${batches}(id,membership_id,command_id,account_id,task_id,snapshot,digest,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [next.id, member.mid, next.commandId, accountId, taskId, next, batchDigest(next), next.expiresAt],
    );
    return { ...batchSource, batchId: next.id };
  };
  const nested = await retainBatch([taskSource], snapshot.actions);
  await setSources([await retainBatch([nested], snapshot.actions)]);
  assert.deepEqual(await compare(messages), granted);
  const rename = { kind: 'repository.rename', ...repo, repositoryId: 123, name: 'renamed' };
  const retainedRepo = {
    ...taskSource,
    proof: { ...taskSource.proof, operation: { kind: 'repository.read', ...repo } },
  };
  const renamed = await retainBatch([retainedRepo], [rename]);
  await db.platform.query(
    `INSERT INTO ${table('tf_github_action_receipts')}(batch_id,ordinal,status,result) VALUES($1,0,'succeeded',$2)`,
    [renamed.batchId, { repositoryId: 123 }],
  );
  await setSources([renamed]);
  const renameStart = providerCalls.length;
  assert.deepEqual(await compare(messages), granted);
  assert.deepEqual(providerCalls.slice(renameStart), Array(4).fill('/repos/fixture/renamed'));
  await setSources([retainedRepo]);
  const replayStart = providerCalls.length;
  assert.deepEqual(await compare(messages), granted);
  assert.deepEqual(providerCalls.slice(replayStart), Array(2).fill('/repos/fixture/renamed'));
  const closePull = {
    kind: 'pull.close',
    owner: 'fixture',
    repo: 'renamed',
    repositoryId: 123,
    pullNumber: 2,
    pullRequestId: 22,
  };
  await setSources([await retainBatch([], [closePull])]);
  assert.deepEqual(await compare(messages), granted);
  await setSources([await retainBatch([], [{ ...closePull, pullRequestId: 23 }])]);
  await compare(messages, 503);
  await setSources([
    await retainBatch(
      [],
      [{ kind: 'repository.archive', owner: repo.owner, repo: 'renamed', repositoryId: 123, archived: true }],
    ),
  ]);
  assert.deepEqual(await compare(messages), granted);
  const projectOwner = { owner: 'fixture', ownerType: 'organization' };
  const projectIdentity = { ...projectOwner, projectId: 'P1', projectNumber: 1, ownerNodeId: 'O1', repositories: [] };
  const pinnedRepo = {
    id: 'R1',
    databaseId: 123,
    nameWithOwner: 'fixture/history',
    owner: { id: 'O1', login: 'fixture' },
  };
  const projectSource = (kind: string, identity: object) =>
    source({
      transport: 'graphql',
      operation: { kind, ...projectOwner, number: 1, ...(kind === 'project.read' ? {} : { perPage: 10 }) },
      projectIdentity: identity,
    });
  for (const proof of [
    projectSource('project.read', projectIdentity),
    projectSource('project.items', { ...projectIdentity, repositories: [pinnedRepo] }),
    source({
      transport: 'graphql',
      operation: { kind: 'project.list', ...projectOwner, perPage: 10 },
      projectList: { ownerNodeId: 'O1', projects: [projectIdentity] },
    }),
  ]) {
    await setSources([proof]);
    assert.deepEqual(await compare(messages), granted);
  }
  for (const proof of [
    projectSource('project.read', { ...projectIdentity, projectId: 'P2' }),
    projectSource('project.items', { ...projectIdentity, repositories: [{ ...pinnedRepo, databaseId: 124 }] }),
  ]) {
    await setSources([proof]);
    assert.doesNotMatch(JSON.stringify(await compare(messages)), /Answer/);
  }
  const discussionIdentity = { discussionId: 'D1', repositoryNodeId: 'R1', repositoryId: 123, ownerNodeId: 'O1' };
  {
    const { githubBatchInputSchema } = await import('../../../packages/github/src/batch-contracts.ts');
    const checkWrites = async (
      actions: object[],
      calls: string[],
      status = 200,
      dependencies: object[] = [],
      result = {},
    ) => {
      const validated = githubBatchInputSchema.parse({ actions });
      const retained = await retainBatch(dependencies, validated.actions);
      await db.platform.query(
        `INSERT INTO ${table('tf_github_action_receipts')}(batch_id,ordinal,status,result) VALUES($1,$2,'succeeded',$3)`,
        [retained.batchId, actions.length - 1, result],
      );
      await setSources([retained]);
      const start = providerCalls.length;
      const page = await compare(messages, status);
      if (status === 200) assert.deepEqual(page, granted);
      assert.deepEqual(providerCalls.slice(start), [...calls, ...calls]);
    };
    const baseRepo = { owner: 'fixture', repo: 'renamed', repositoryId: 123 };
    const basePath = '/repos/fixture/renamed';
    const commit = {
      ...baseRepo,
      kind: 'files.commit',
      headSha: run.head_sha,
      branch: 'main',
      message: 'Change',
      files: [
        { kind: 'create', path: 'a', encoding: 'utf-8', content: 'test' },
        { kind: 'update', path: 'b', blobSha: teamHead, encoding: 'base64', content: 'Yg==' },
        { kind: 'delete', path: 'c', blobSha: teamHead },
      ],
    };
    const removed = {
      ...taskSource,
      proof: { ...taskSource.proof, operation: { kind: 'file.read', owner: 'fixture', repo: 'renamed', path: 'c' } },
    };
    const committed = {
      repositoryId: 123,
      branch: 'main',
      defaultBranch: 'main',
      headSha: run.head_sha,
      commitSha: teamHead,
      files: commit.files.map(file => ({ path: file.path, deleted: file.kind === 'delete' })),
    };
    await checkWrites([commit], [basePath, basePath], 200, [removed], committed);
    await checkWrites(
      [commit],
      [basePath, basePath],
      200,
      [
        {
          ...removed,
          proof: { ...removed.proof, operation: { ...removed.proof.operation, kind: 'file.content', ref: 'main' } },
        },
      ],
      committed,
    );
    await checkWrites([{ ...commit, repositoryId: 124 }], [basePath], 503);
    await checkWrites([{ ...commit, repo: 'limited' }], ['/repos/fixture/limited'], 503);
    assert.match(
      front.logs.findLast(line => line.includes('conversation.messages_unavailable'))!,
      /github-rate-limited/,
    );
    await checkWrites(
      [commit],
      [`${basePath}/contents/b`, basePath],
      200,
      [
        {
          ...removed,
          proof: { ...removed.proof, operation: { ...removed.proof.operation, path: 'b' } },
        },
      ],
      { ...committed, files: [{ path: 'b', deleted: true }] },
    );
    const create = {
      kind: 'repository.create',
      ...repo,
      ownerType: 'user',
      ownerId: 1,
      private: true,
      autoInit: false,
      description: '',
    };
    await checkWrites([create], ['/user']);
    await checkWrites([{ ...create, ownerType: 'organization', ownerId: 2 }], ['/orgs/fixture']);
    await checkWrites([{ ...create, ownerId: 2 }], ['/user'], 503);
    const fork = {
      ...baseRepo,
      kind: 'pull.create-fork',
      headOwner: 'fixture',
      headRepo: 'fork',
      headRepositoryId: 124,
      head: 'feature',
      headSha: teamHead,
      base: 'main',
      draft: true,
      title: 'Test',
      body: '',
    };
    await checkWrites([fork], [basePath, '/repos/fixture/fork']);
    await checkWrites([{ ...fork, headRepositoryId: 125 }], [basePath, '/repos/fixture/fork'], 503);
    await checkWrites([{ ...fork, headRepo: 'missing' }], [basePath, '/repos/fixture/missing'], 503);
    const review = {
      ...closePull,
      kind: 'pull.review',
      headSha: teamHead,
      reviewerId: '1',
      event: 'APPROVE',
      body: 'OK',
      comments: [{ path: 'a', line: 1, side: 'RIGHT', body: 'Test' }],
    };
    const thread = { ...closePull, headSha: teamHead, threadId: 'T1', batchId, ordinal: 0, commentId: 42 };
    for (const action of [
      review,
      { ...closePull, kind: 'pull.request-reviewers', reviewers: [], teamReviewers: ['team'] },
      { ...thread, kind: 'pull.thread-reply', body: 'Done', replyId: 44 },
      { ...thread, kind: 'pull.thread-resolve' },
      { ...thread, kind: 'pull.thread-reopen' },
    ])
      await checkWrites([action], [basePath, `${basePath}/pulls/2`]);
    await checkWrites([{ ...review, pullRequestId: 23 }], [basePath, `${basePath}/pulls/2`], 503);
    const graph = '/graphql';
    const owner = { ...projectOwner, ownerNodeId: 'O1' };
    const project = { ...owner, projectId: 'P1', projectNumber: 1 };
    const content = { type: 'Issue', id: 'I1', repository: { ...repo, id: 'R1', databaseId: 123, ownerId: 'O1' } };
    const linked = { ...project, content, itemId: 'IT1' };
    const field = {
      name: 'State',
      dataType: 'SINGLE_SELECT',
      singleSelectOptions: [{ name: 'Open', color: 'RED', description: '' }],
    };
    await checkWrites([{ ...owner, kind: 'project.create', title: 'Test' }], [graph]);
    await checkWrites([{ ...owner, ownerType: 'user', kind: 'project.create', title: 'Test' }], [], 503);
    await checkWrites([{ ...project, projectId: 'P2', kind: 'project.close' }], [graph, graph], 503);
    for (const action of [
      { ...project, kind: 'project.update', title: 'Test', shortDescription: '', readme: '', public: false },
      { ...project, kind: 'project.field-create', field },
      { ...project, kind: 'project.field-update', fieldId: 'F1', field },
      { ...project, kind: 'project.field-delete', fieldId: 'F1' },
      { ...project, kind: 'project.draft-create', title: 'Test', body: '' },
      { ...linked, kind: 'project.draft-update', content: { type: 'DraftIssue', id: 'DI1' }, title: 'Test', body: '' },
    ])
      await checkWrites([action], [graph, graph]);
    const addItem = { ...project, kind: 'project.item-add', content };
    const deleteProject = { ...project, kind: 'project.delete' };
    const deleted = { projectId: 'P1', ownerNodeId: 'O1', deleted: true };
    for (const action of [
      addItem,
      ...['archive', 'unarchive', 'delete'].map(op => ({ ...linked, kind: `project.item-${op}` })),
      { ...linked, kind: 'project.value-set', fieldId: 'F1', value: { dataType: 'NUMBER', number: 2.5 } },
      { ...linked, kind: 'project.value-clear', fieldId: 'F1', dataType: 'LABELS' },
    ])
      await checkWrites([action], [graph, graph, graph]);
    await checkWrites([addItem, deleteProject], [graph, graph, graph], 200, [], deleted);
    const wrongContent = { ...content, repository: { ...content.repository, databaseId: 124 } };
    await checkWrites([{ ...addItem, content: wrongContent }, deleteProject], [graph, graph], 503, [], deleted);
    const discussion = { ...repo, ...discussionIdentity, discussionNumber: 1 };
    const topic = { title: 'Test', body: 'Text', categoryId: 'C1' };
    const comment = { ...discussion, commentId: 'C2' };
    const discussionPage = (kind: string) => ({
      ...taskSource,
      proof: {
        ...taskSource.proof,
        operation: {
          kind,
          ...repo,
          number: 1,
          perPage: 10,
          ...(kind === 'discussion.replies' ? { commentId: 'C2' } : {}),
        },
        transport: 'graphql',
        discussionIdentity,
      },
    });
    await checkWrites(
      [{ ...comment, kind: 'discussion.comment-delete' }],
      ['/repos/fixture/history', graph],
      200,
      [discussionPage('discussion.replies')],
      { ...discussionIdentity, deleted: true, commentId: 'C2' },
    );
    for (const kind of ['discussion.replies', 'discussion.comments'])
      await checkWrites(
        [{ ...comment, kind: 'discussion.comment-delete' }],
        [graph, graph],
        200,
        [discussionPage(kind)],
        { ...discussionIdentity, deleted: true, commentId: 'C3' },
      );
    await checkWrites(
      [{ ...discussion, kind: 'discussion.delete' }],
      ['/repos/fixture/history', graph],
      200,
      [discussionPage('discussion.comments')],
      { ...discussionIdentity, deleted: true },
    );
    for (const action of [
      { ...repo, ...topic, kind: 'discussion.create', ownerNodeId: 'O1', repositoryNodeId: 'R1', repositoryId: 123 },
      { ...discussion, ...topic, kind: 'discussion.update' },
      { ...discussion, kind: 'discussion.comment-create', replyToId: null, body: 'Text' },
      { ...comment, kind: 'discussion.comment-update', body: 'Text' },
      { ...comment, kind: 'discussion.answer-mark' },
      { ...comment, kind: 'discussion.answer-unmark' },
    ])
      await checkWrites([action], [graph]);
    await checkWrites([{ ...comment, kind: 'discussion.answer-mark', repositoryNodeId: 'R2' }], [graph], 503);
  }
  const deletedBatch = async (operation: object, proof: object, result: object) => {
    const retained = await retainBatch([{ ...taskSource, proof: { ...taskSource.proof, ...proof } }], [operation]);
    await db.platform.query(
      `INSERT INTO ${table('tf_github_action_receipts')}(batch_id,ordinal,status,result) VALUES($1,0,'succeeded',$2)`,
      [retained.batchId, { ...result, deleted: true }],
    );
    await setSources([retained]);
    assert.deepEqual(await compare(messages), granted);
  };
  await deletedBatch(
    { kind: 'discussion.delete', ...repo, ...discussionIdentity, discussionNumber: 1 },
    { operation: { kind: 'discussion.read', ...repo, number: 1 }, transport: 'graphql', discussionIdentity },
    discussionIdentity,
  );
  await deletedBatch(
    { kind: 'project.delete', ...projectOwner, ownerNodeId: 'O1', projectId: 'P1', projectNumber: 1 },
    { operation: { kind: 'project.read', ...projectOwner, number: 1 }, transport: 'graphql', projectIdentity },
    { projectId: 'P1', ownerNodeId: 'O1' },
  );
  await deletedBatch(
    {
      kind: 'file.delete',
      owner: 'fixture',
      repo: 'renamed',
      repositoryId: 123,
      path: 'gone.txt',
      headSha: run.head_sha,
      branch: 'main',
      blobSha: teamHead,
      message: 'Remove',
    },
    { operation: { kind: 'file.read', owner: 'fixture', repo: 'renamed', path: 'gone.txt' } },
    {
      repositoryId: 123,
      branch: 'main',
      headSha: run.head_sha,
      commitSha: 'f'.repeat(40),
      defaultBranch: 'main',
      files: [{ path: 'gone.txt', deleted: true }],
    },
  );
  for (const number of [1, 2, 3]) {
    await setSources([
      source({ operation: { kind: 'discussion.read', ...repo, number }, transport: 'graphql', discussionIdentity }),
    ]);
    const page = await compare(messages, number === 3 ? 503 : 200);
    if (number === 1) assert.deepEqual(page, granted);
    if (number === 2) assert.doesNotMatch(JSON.stringify(page), /Answer/);
  }
  await setSources([
    source({
      operation: { kind: 'discussion.read', ...repo, number: 1 },
      transport: 'graphql',
      discussionIdentity: { ...discussionIdentity, repositoryId: 124 },
    }),
  ]);
  assert.doesNotMatch(JSON.stringify(await compare(messages)), /Answer/);
  const pullStatus = { kind: 'pull.status', ...repo, number: 2, page: 1, perPage: 10 };
  for (const [kind, suffix] of [
    ['pull.checks', 'check-runs'],
    ['pull.status', 'status'],
  ] as const) {
    await setSources([source({ operation: { ...pullStatus, kind } })]);
    const paths = [
      '/repos/fixture/history/pulls/2',
      `/repos/fixture/history/commits/${run.head_sha}/${suffix}?per_page=10&page=1`,
    ];
    const start = providerCalls.length;
    assert.deepEqual(await compare(messages), granted);
    assert.deepEqual(providerCalls.slice(start), [...paths, ...paths]);
  }
  const beforeInvalidHead = providerCalls.length;
  await setSources([source({ operation: { ...pullStatus, number: 3 } })]);
  await compare(messages, 503);
  assert.deepEqual(providerCalls.slice(beforeInvalidHead), Array(2).fill('/repos/fixture/history/pulls/3'));
  await setSources([source({ operation: { ...pullStatus, page: 2 } })]);
  assert.match((await compare(messages)).messages.at(-2).parts[0].text, /selected GitHub account/);
  const download = {
    id: randomUUID(),
    operation: { kind: 'release.download', ...repo, id: 9 },
    filename: asset.name,
    size: asset.size,
    sha256: 'b'.repeat(64),
  };
  const receipt = { operation: { kind: 'release.asset', ...repo, id: 9 }, download };
  await setSources([root]);
  await dependencies([source(receipt)]);
  assert.match(await answer(), /knowledge source/);
  await dependencies([atlas]);
  await setSources([source({ ...receipt, digest: createHash('sha256').update(JSON.stringify(asset)).digest('hex') })]);
  assert.deepEqual(await compare(messages), granted);
  await setSources([source(receipt)]);
  assert.match((await compare(messages)).messages.at(-2).parts[0].text, /GitHub source it used changed/);
  for (const [kind, read, identity] of [
    ['actions.artifact-download', 'actions.artifact', artifact],
    ['actions.run-logs-download', 'actions.run', run],
  ] as const) {
    await setSources([
      source({
        operation: { kind: read, ...repo, id: identity.id },
        download: { ...download, operation: { kind, ...repo, id: identity.id } },
        digest: createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
      }),
    ]);
    assert.deepEqual(await compare(messages), granted);
  }
  await setSources([
    source({ operation: { kind: 'repository.read', ...repo } }),
    source({ operation: { kind: 'pull.read', ...repo, number: 2 } }),
  ]);
  assert.deepEqual(await compare(messages), granted);
  const search = { kind: 'issue.search', query: 'test', page: 1, perPage: 10 };
  for (const [kind, target] of [
    ['repository.list', { kind: 'repository.read', ...repo }],
    ['repository.search', { kind: 'repository.read', ...repo }],
    ['pull.search', { kind: 'pull.read', ...repo, number: 2 }],
    ['file.search', { kind: 'file.read', ...repo, path: 'a b.txt', ref: 'main' }],
  ] as const) {
    const operation = { ...search, kind, query: kind === 'repository.list' ? undefined : 'test' };
    await setSources([source({ operation, accessTargets: [target, target] })]);
    const start = providerCalls.length;
    assert.deepEqual(await compare(messages), granted);
    assert.equal(providerCalls.length, start + 2);
  }
  await setSources([
    source({ operation: search, accessTargets: [github(1).proof.operation, github(2).proof.operation] }),
  ]);
  assert.deepEqual(await compare(messages), granted);
  assert.deepEqual(providerCalls.slice(-2).sort(), [
    '/repos/fixture/history/issues/1',
    '/repos/fixture/history/issues/2',
  ]);
  await setSources([source({ operation: { kind: 'file.read', ...repo, path: 'a b.txt', ref: 'main' } })]);
  assert.deepEqual(await compare(messages), granted);
  const readContext = {
    setSources,
    providerCalls,
    rust: () => history(messages, { headers: { cookie: member.cookie }, signal: AbortSignal.timeout(20_000) }),
    fastify: () => reference(messages, { cookie: member.cookie }),
  };
  readCases.state.active = true;
  const readFailures = await runReadCases('personal', personalReadCases(source, projectIdentity), readContext);
  readCases.state.active = false;
  assert.deepEqual(readFailures, []);
  await setSources([
    source({ operation: search, accessTargets: Array(30).fill(github(1).proof.operation) }),
    github(1),
    github(2),
    github(3),
  ]);
  assert.match((await compare(messages)).messages.at(-2).parts[0].text, /selected GitHub account/);
  const beforeDenied = providerCalls.length;
  for (const invalid of [
    source({ transport: 'official-mcp' }),
    source({ transport: 'graphql' }),
    source({ operation: search, accessTargets: [{ kind: 'repository.read', ...repo }] }),
    source({ ...receipt, operation: { ...receipt.operation, id: 10 } }),
    source({ accessTargets: null }),
    { ...github(1), membershipId: other.mid },
  ]) {
    await setSources([invalid]);
    assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  }
  await db.platform.query(`UPDATE ${table('tf_github_accounts')} SET credential=$2 WHERE id=$1`, [
    accountId,
    personalCipher(ring).encrypt({ ...binding, membershipId: other.mid }, personalToken),
  ]);
  await setSources([github(1)]);
  await protectedPage(503);
  await db.platform.query(`UPDATE ${table('tf_github_accounts')} SET credential=$2 WHERE id=$1`, [
    accountId,
    encrypted,
  ]);
  assert.equal(providerCalls.length, beforeDenied);
  await setSources([source({ operation: search, accessTargets: [] })]);
  assert.doesNotMatch(JSON.stringify(await compare(messages)), /Answer/);
  assert.deepEqual(providerCalls.slice(beforeDenied), Array(2).fill('/search/issues?per_page=10&page=1&q=test'));
  await setSources([github(3)]);
  assert.match((await compare(messages)).messages.at(-2).parts[0].text, /selected GitHub account/);
  await setSources([github(4)]);
  await compare(messages, 503);
  await compare(messages, 503, member.cookie, 'HEAD');
  for (const number of [4, 6, 9, 10, 11]) {
    await setSources([github(number)]);
    await protectedPage(503);
    assert.equal(providerCalls.at(-1), `/repos/fixture/history/issues/${number}`);
  }
  {
    const unavailable = () =>
      front.logs.flatMap(line => (line.includes('conversation.messages_unavailable') ? [JSON.parse(line).fields] : []));
    const refusedFor = async (reason: string, sources: object[]) => {
      await setSources(sources);
      const start = unavailable().length;
      const began = performance.now();
      await protectedPage(503);
      const elapsed = performance.now() - began;
      assert.deepEqual(unavailable().slice(start), [{ event: 'conversation.messages_unavailable', reason }]);
      return elapsed;
    };
    const span = (first: number, count: number) => Array.from({ length: count }, (_, index) => github(first + index));
    const discussion = source({ operation: { kind: 'discussion.read', ...repo, number: 3 }, transport: 'graphql' });
    const reused = { ...taskSource, proof: github(90).proof };
    for (let index = 0; index < 101; index += 1) await retainBatch([reused], snapshot.actions);
    for (const [reason, sources] of [
      ['github-error', [github(4)]],
      ['github-rate-limited', [github(6)]],
      ['github-rate-limited', [github(14)]],
      ['github-rate-limited', [github(16)]],
      ['github-rate-limited', [discussion]],
      ['unconfirmed', [github(9)]],
      ['unconfirmed', [github(10)]],
      ['github-timeout', [github(11)]],
      ['github-rate-limited', [github(11), github(14)]],
      ['too-many-sources', span(100, 65)],
      ['too-many-sources', [reused]],
      [
        'unsupported-source',
        [source({ operation: { kind: 'project.list', ...projectOwner, perPage: 10 }, transport: 'graphql' })],
      ],
      [
        'unsupported-source',
        [
          await retainBatch(
            [
              {
                ...taskSource,
                proof: {
                  ...taskSource.proof,
                  operation: { kind: 'project.list', ...projectOwner, perPage: 10 },
                  transport: 'graphql',
                },
              },
            ],
            snapshot.actions,
          ),
        ],
      ],
      [
        'too-many-sources',
        [
          await retainBatch(
            await Promise.all(Array.from({ length: 65 }, () => retainBatch([], snapshot.actions))),
            snapshot.actions,
          ),
        ],
      ],
    ] as const) {
      const start = providerCalls.length;
      await refusedFor(reason, [...sources]);
      if (reason === 'github-rate-limited') assert.equal(providerCalls.length, start + sources.length);
      if (reason === 'too-many-sources') assert.ok(providerCalls.length <= start + 64);
    }
    overrideOutput = { content: [{ type: 'text', text: 'API rate limit exceeded' }], isError: true };
    await refusedFor('github-rate-limited', [mcpProofs[0]!]);
    overrideOutput = undefined;
    const quiet = unavailable().length;
    await setSources([github(13)]);
    assert.deepEqual(await protectedPage(), granted);
    await setSources([github(13), github(3)]);
    assert.match((await protectedPage()).messages.at(-2).parts[0].text, /selected GitHub account/);
    await setSources([github(15)]);
    assert.match((await protectedPage()).messages.at(-2).parts[0].text, /selected GitHub account/);
    assert.equal(unavailable().length, quiet);
    const elapsed = await refusedFor('sources-deadline', [github(1), ...span(100, 30)]);
    assert.ok(elapsed > 9_500 && elapsed < 12_000, `sources stopped after ${elapsed} ms`);
    await setSources([github(11)]);
    const sharedCalls = providerCalls.length;
    const left = new AbortController();
    const gone = history(messages, { headers: { cookie: member.cookie }, signal: left.signal });
    await sleep(500);
    left.abort();
    await assert.rejects(gone);
    await Promise.all([protectedPage(503), protectedPage(503)]);
    assert.equal(providerCalls.length, sharedCalls + 1);
    assert.deepEqual(
      unavailable()
        .slice(-2)
        .map(({ reason }) => reason),
      ['github-timeout', 'github-timeout'],
    );
    await setSources([github(1)]);
    const blocked = async (
      reason: string,
      least: number,
      most: number,
      during: (lock: () => Promise<unknown>, unlock: () => Promise<unknown>) => Promise<unknown>,
    ) => {
      const start = unavailable().length;
      const blocker = await connect(db.connectionString);
      const lock = () => blocker.query(`BEGIN; LOCK TABLE ${results} IN ACCESS EXCLUSIVE MODE`);
      const unlock = () => blocker.query('ROLLBACK');
      try {
        await lock();
        const began = performance.now();
        const [response] = await Promise.all([
          history(messages, { headers: { cookie: member.cookie }, signal: AbortSignal.timeout(20_000) }),
          during(lock, unlock),
        ]);
        const elapsed = performance.now() - began;
        assert.equal(response.status, 503);
        assert.ok(elapsed > least && elapsed < most, `${reason} after ${elapsed} ms`);
        assert.deepEqual(
          unavailable()
            .slice(start)
            .map(line => line.reason),
          [reason],
        );
      } finally {
        await blocker.end();
      }
    };
    await blocked('database-busy', 4_500, 7_000, async () => {});
    const accounts = table('tf_github_accounts');
    const credentialCalls = providerCalls.length;
    await db.platform.query(`UPDATE ${accounts} SET credential=$2 WHERE id=$1`, [
      accountId,
      { ...encrypted, ciphertext: encrypted.iv },
    ]);
    try {
      await refusedFor('credential-unusable', [github(1)]);
    } finally {
      await db.platform.query(`UPDATE ${accounts} SET credential=$2 WHERE id=$1`, [accountId, encrypted]);
    }
    assert.equal(providerCalls.length, credentialCalls);
    assert.deepEqual(await protectedPage(), granted);
    const blocker = await connect(db.connectionString);
    try {
      const recheck = refusedFor('check-storage', [github(17)]);
      await sleep(700);
      await blocker.query(`BEGIN; LOCK TABLE ${accounts} IN ACCESS EXCLUSIVE MODE`);
      await sleep(6300);
      await blocker.query('ROLLBACK');
      const elapsed = await recheck;
      assert.ok(elapsed > 5_500 && elapsed < 9_000, `recheck stopped after ${elapsed} ms`);
    } finally {
      await blocker.end();
    }
    assert.equal(providerCalls.at(-1), '/repos/fixture/history/issues/17');
    assert.deepEqual(await protectedPage(), granted);
    await setSources(span(40, 12));
    await blocked('request-deadline', 14_500, 16_500, async (lock, unlock) => {
      await sleep(4000);
      await unlock();
      await sleep(4000);
      await lock();
    });
    await setSources([github(1)]);
    assert.deepEqual(await protectedPage(), granted);
    for (const line of unavailable()) assert.deepEqual(Object.keys(line).sort(), ['event', 'reason']);
  }
  await setSources([{ ...github(4), generation: 2 }]);
  assert.match((await protectedPage()).messages.at(-2).parts[0].text, /selected GitHub account/);
  await setSources([{ ...github(1), proof: { ...github(1).proof, digest: 'bad' }, granted: true }]);
  assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  await setSources([github(5)]);
  const reading = fastifyPage();
  assert.equal(await Promise.race([checking.promise, reading]), undefined);
  const pending = protectedPage();
  assert.equal(await Promise.race([bothChecking.promise, pending, reading]), undefined);
  const idle = await db.databaseAdmin.query(
    `SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction' AND pid<>pg_backend_pid()`,
  );
  assert.equal(idle.rowCount, 0);
  await db.platform.query(`UPDATE ${selection} SET version=2 WHERE conversation_id=$1`, [chat]);
  release.resolve();
  assert.match((await pending).messages.at(-2).parts[0].text, /selected GitHub account/);
  assert.match((await reading).messages.at(-2).parts[0].text, /selected GitHub account/);
  await db.platform.query(`UPDATE ${table('tf_integrations')} SET credential=$2 WHERE id=$1`, [
    integration,
    teamCipher(ring).encrypt(item.id, integration, 1, teamToken),
  ]);
  await db.platform.query(
    `UPDATE ${selection} SET account_id=NULL,account_generation=NULL,integration_id=$2,integration_generation=1,investigation=true,version=3 WHERE conversation_id=$1`,
    [chat, integration],
  );
  await db.platform.query(
    `INSERT INTO ${teamGrants}(integration_id,source_id,team_id,permission) VALUES($1,$2,$3,'github.issues.read')`,
    [integration, sourceId, team],
  );
  const teamSource = (operation: object) => ({
    kind: 'github-source',
    integrationId: integration,
    sourceId,
    generation: 1,
    grantsVersion: 1,
    requiredPermissions: ['github.issues.read'],
    investigation: { membershipId: member.mid, selectionVersion: 3, origin: { kind: 'chat', conversationId: chat } },
    readProof: { operation },
  });
  const comments = { kind: 'issue.comments', ...repo, number: 7, page: 1, perPage: 10 };
  const teamStatus = {
    ...teamSource({ ...pullStatus, number: 7 }),
    requiredPermissions: ['github.pulls.read', 'github.actions.read'],
  };
  await setSources([teamStatus]);
  const beforeGrants = providerCalls.length;
  for (const permission of teamStatus.requiredPermissions) {
    assert.doesNotMatch(JSON.stringify(await compare(messages)), /Answer/);
    assert.equal(providerCalls.length, beforeGrants);
    await db.platform.query(
      `INSERT INTO ${teamGrants}(integration_id,source_id,team_id,permission) VALUES($1,$2,$3,$4)`,
      [integration, sourceId, team, permission],
    );
  }
  assert.deepEqual(await compare(messages), granted);
  assert.equal(providerCalls.length, beforeGrants + 4);
  await setSources([{ ...teamStatus, requiredPermissions: ['github.pulls.read'] }]);
  assert.doesNotMatch(JSON.stringify(await compare(messages)), /Answer/);
  assert.equal(providerCalls.length, beforeGrants + 4);
  await setSources([teamSource(comments)]);
  await db.platform.query('BEGIN');
  try {
    await db.platform.query(`SELECT id FROM ${table('tf_integrations')} WHERE id=$1 FOR UPDATE`, [integration]);
    assert.deepEqual(await fastifyPage(), granted);
  } finally {
    await db.platform.query('ROLLBACK');
  }
  assert.deepEqual(await compare(messages), granted);
  assert.deepEqual(providerCalls.slice(-2), [
    '/repos/fixture/history/issues/7',
    '/repos/fixture/history/issues/7/comments?per_page=10&page=1',
  ]);
  await setSources([teamSource(github(8).proof.operation)]);
  assert.match((await protectedPage()).messages.at(-2).parts[0].text, /selected GitHub account/);
  teamProbe = true;
  await setSources([{ ...teamSource(search), readProof: { operation: search, accessTargets: [] } }]);
  assert.deepEqual(await compare(messages), granted);
  assert.deepEqual(providerCalls.slice(-2), Array(2).fill('/repos/fixture/history'));
  await db.platform.query(
    `INSERT INTO ${teamGrants}(integration_id,source_id,team_id,permission) VALUES($1,$2,$3,'github.discussions.read')`,
    [integration, sourceId, team],
  );
  const discussionSearch = { kind: 'discussion.search', query: 'fixture', perPage: 10 };
  await setSources([
    {
      ...teamSource(discussionSearch),
      requiredPermissions: ['github.discussions.read'],
      readProof: { operation: discussionSearch, accessTargets: [{ kind: 'discussion.read', ...repo, number: 1 }] },
    },
  ]);
  assert.deepEqual(await compare(messages), granted);
  assert.deepEqual(providerCalls.slice(-2), ['/graphql', '/graphql']);
  await db.platform.query(
    `INSERT INTO ${teamGrants}(integration_id,source_id,team_id,permission) SELECT $1,$2,$3,unnest($4::text[])`,
    [integration, sourceId, team, ['github.code.read', 'github.releases.read']],
  );
  Object.assign(readCases.state, { active: true, repo: 'fixture/history' });
  const teamFailures = await runReadCases('team', teamReadCases(teamSource), readContext);
  readCases.state.active = false;
  assert.deepEqual(teamFailures, []);
  teamProbe = false;
  await setSources([root]);
  await dependencies([teamSource(comments)]);
  assert.match(await answer(), /Answer/);
  assert.match((await fastifyPage()).messages.at(-2).parts[0].text, /Answer/);
  const beforeTeamDenied = providerCalls.length;
  await setSources([teamSource({ ...comments, repo: 'other' })]);
  assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  assert.doesNotMatch(JSON.stringify(await fastifyPage()), /Answer/);
  await db.platform.query(`DELETE FROM ${teamGrants} WHERE source_id=$1`, [sourceId]);
  await setSources([root]);
  assert.match(await answer(), /knowledge source/);
  assert.match((await fastifyPage()).messages.at(-2).parts[0].text, /knowledge source/);
  await dependencies([atlas]);
  await setSources([teamSource(comments)]);
  assert.doesNotMatch(JSON.stringify(await protectedPage()), /Answer/);
  assert.equal(providerCalls.length, beforeTeamDenied);
  await db.platform.query(
    `UPDATE ${selection} SET integration_id=NULL,integration_generation=NULL,investigation=false,account_id=$2,account_generation=1,version=4 WHERE conversation_id=$1`,
    [chat, accountId],
  );
  await setSources([{ ...github(1), selectionVersion: 4 }]);
  providerAvailable = false;
  await protectedPage(503);
  await fastifyPage(503);
  await setSources([]);
  const insert = (name: string, values: Record<string, unknown>) =>
    db.platform.query(
      `INSERT INTO ${table(name)}(${Object.keys(values).join(',')}) VALUES(${Object.keys(values).map((_, index) => `$${index + 1}`)})`,
      Object.values(values),
    );
  const mcpApp = async (owner: string) => {
    const id = randomUUID();
    await insert('tf_mcp_integrations', {
      id,
      ownership: 'personal',
      owner_membership_id: owner,
      name: `Fixture ${id}`,
      endpoint: 'https://example.com/mcp',
      server_identity: 'fixture',
      auth_method: 'none',
      lifecycle: 'active',
      authorization_epoch: 1,
      credential: '{}',
    });
    return { kind: 'mcp-integration', integrationId: id, authorizationEpoch: 1 };
  };
  const drafts: string[] = [];
  const savedAgent = async (definition: object, draftSources?: object[]) => {
    const agentId = randomUUID();
    const command = randomUUID();
    const soul = randomBytes(20).toString('hex');
    const revision = randomBytes(32).toString('hex');
    await insert('tf_agents', { id: agentId, enabled: true, owning_team_id: team, display_name: 'Cited' });
    await insert('tf_agent_definitions', { agent_id: agentId, revision, definition });
    await insert('tf_agent_commands', {
      id: command,
      agent_id: agentId,
      membership_id: member.mid,
      user_id: member.id,
      request_id: command,
      input: '{}',
      status: 'accepted',
      accepted_revision: soul,
    });
    await insert('tf_soul_revisions', {
      revision: soul,
      parent_revision: '0'.repeat(40),
      agent_command_id: command,
      bundle_key: 'fixture',
      bundle_sha256: 'b'.repeat(64),
    });
    await insert('tf_agent_saved_revisions', {
      agent_id: agentId,
      soul_revision: soul,
      definition_revision: revision,
      projection: '{}',
    });
    await db.platform.query(`UPDATE ${table('tf_agents')} SET saved_revision=$2 WHERE id=$1`, [agentId, soul]);
    await insert('tf_agent_grants', { agent_id: agentId, team_id: team, permission: 'read' });
    if (draftSources) {
      const draft = randomUUID();
      drafts.push(draft);
      await db.platform.query(
        `INSERT INTO ${table('tf_conversation_tool_calls')}(id,conversation_id,turn_id,sequence,tool,status)
         SELECT $1,$2,t.id,(SELECT COALESCE(max(sequence),0)+1 FROM ${table('tf_conversation_tool_calls')} WHERE turn_id=t.id),'agents.draft','completed'
         FROM ${turns} t WHERE t.conversation_id=$2 AND t.accepted_sequence=51`,
        [draft, chat],
      );
      await db.platform.query(
        `INSERT INTO ${table('tf_chat_authoring_drafts')}(id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources)
         SELECT $1,$2,id,$3,$4,'{"kind":"agent"}',$5,$6 FROM ${turns} WHERE conversation_id=$2 AND accepted_sequence=51`,
        [draft, chat, member.mid, member.id, 'd'.repeat(64), JSON.stringify(draftSources)],
      );
      await insert('tf_chat_authoring_decisions', {
        draft_id: draft,
        membership_id: member.mid,
        command_id: randomUUID(),
        input: '{}',
        outcome: { kind: 'agent', receipt: { commandId: command } },
      });
    }
    return { kind: 'agent-definition', agentId, revision: soul };
  };
  const usable = await mcpApp(member.mid);
  const lost = await mcpApp(other.mid);
  const viewed = await savedAgent({ sources: [lost] });
  const own = { kind: 'private-conversation', conversationId: chat };
  const gone = await savedAgent({ sources: [usable] });
  await db.platform.query(`UPDATE ${table('tf_agents')} SET deleted_at=now() WHERE id=$1`, [gone.agentId]);
  const ungranted = await savedAgent({ sources: [usable] });
  await db.platform.query(`DELETE FROM ${table('tf_agent_grants')} WHERE agent_id=$1`, [ungranted.agentId]);
  const output = (await db.platform.query(`SELECT output FROM ${steps} WHERE call_id=$1`, [callId])).rows[0].output;
  const setOutput = (value: object) =>
    db.platform.query(`UPDATE ${steps} SET output=$2 WHERE call_id=$1`, [callId, value]);
  await setOutput({ ...output, sources: [google] });
  for (const [name, cited, shown] of [
    ['an agent whose saved definition uses a lost app', [viewed], false],
    ['an agent drafted with a lost app', [await savedAgent({}, [lost])], false],
    ['an agent whose saved definition uses a usable app', [await savedAgent({ sources: [usable] })], true],
    ['an agent drafted while viewing one that is now private', [await savedAgent({}, [usable, ungranted, own])], true],
    ['an agent drafted while viewing one that uses a lost app', [await savedAgent({}, [viewed, own])], false],
    ['a deleted agent that is still granted', [gone], true],
    ['an agent whose grant was removed', [ungranted], false],
  ] as const) {
    await setSources([...cited]);
    const text = (await compare(messages)).messages.at(-2).parts[0].text;
    assert.match(text, shown ? /Answer/ : /hidden/, name);
  }
  {
    const savedSkill = async (definition: object) => {
      const skillId = randomUUID();
      const revision = randomBytes(32).toString('hex');
      await db.databaseAdmin.query('BEGIN');
      await db.databaseAdmin.query('SET LOCAL session_replication_role=replica');
      for (const [name, values] of [
        [
          'tf_workspace_skills',
          { id: skillId, creator_id: member.mid, saved_revision: revision, active_revision: revision, enabled: true },
        ],
        ['tf_workspace_skill_revisions', { skill_id: skillId, revision, definition, author_id: member.mid }],
        ['tf_workspace_skill_reviews', { skill_id: skillId, revision, reviewer_id: member.mid }],
        ['tf_skill_person_grants', { skill_id: skillId, membership_id: member.mid, permission: 'read' }],
      ] as const)
        await db.databaseAdmin.query(
          `INSERT INTO ${table(name)}(${Object.keys(values).join(',')}) VALUES(${Object.keys(values).map((_, index) => `$${index + 1}`)})`,
          Object.values(values),
        );
      await db.databaseAdmin.query('COMMIT');
      return { kind: 'workspace-skill', skillId, revision };
    };
    const pair = async () => {
      const { skillId, revision } = await savedSkill({ sources: [] });
      return [await savedAgent({ skills: [{ id: skillId, revision }] }, []), await savedSkill({ sources: [] })];
    };
    const cited = [];
    for (let index = 0; index < 16; index++) cited.push(...(await pair()));
    const trips: Record<string, number[]> = {};
    const setStep = (sources: object[]) =>
      db.platform.query(`UPDATE ${steps} SET sources=$2 WHERE call_id=$1`, [callId, JSON.stringify(sources)]);
    const before = (await db.platform.query(`SELECT sources FROM ${steps} WHERE call_id=$1`, [callId])).rows[0].sources;
    await setOutput({ ...output, sources: [] });
    await setSources([]);
    await setStep([]);
    for (const [name, set] of [
      ['personal reply', setSources],
      ['receipt', setStep],
    ] as const) {
      for (const sources of [cited.slice(0, 2), cited]) {
        await set(sources);
        const page = await compare(messages);
        assert.match(page.messages.at(-2).parts[0].text, /Answer/);
        assert.notEqual(page.messages.at(-3).tools[0].presentation.label, 'Used a tool');
        const start = roundTrips;
        const response = await history(messages, { headers: { origin, cookie: member.cookie } });
        assert.equal(response.status, 200);
        await response.text();
        const count = roundTrips - start;
        t.diagnostic(`${name}: ${sources.length} agent and skill sources, ${count} round trips`);
        (trips[name] ??= []).push(count);
      }
      await set([]);
    }
    await setStep(before);
    await setOutput({ ...output, sources: [google] });
    for (const [name, [few, many]] of Object.entries(trips))
      assert.ok(many <= few + 1, `${name}: ${many} round trips for 32 agent and skill sources, ${few} for two`);
  }
  const citedTask = async (
    used: {
      message?: object[];
      earlier?: object[];
      step?: object[];
      result?: object;
      tables?: string[];
      action?: { integrationId: string; authorizationEpoch: number };
      agent?: object;
      owner?: { id: string; mid: string };
      generation?: number;
    } = {},
  ) => {
    const task = randomUUID();
    const run = randomUUID();
    const active = randomUUID();
    const owner = used.owner ?? member;
    const agent = await savedAgent(used.agent ?? {});
    const { revision } = (
      await db.platform.query(`SELECT revision FROM ${table('tf_agent_definitions')} WHERE agent_id=$1`, [
        agent.agentId,
      ])
    ).rows[0];
    const pinned = { agent_id: agent.agentId, activation_id: active, definition_revision: revision, scope: '[]' };
    await insert('tf_agent_activations', {
      id: active,
      agent_id: agent.agentId,
      definition_revision: revision,
      scope: '[]',
    });
    const generation = used.generation ?? 0;
    await insert('tf_agent_tasks', {
      ...pinned,
      id: task,
      owner_user_id: owner.id,
      owner_membership_id: owner.mid,
      skills: '[]',
      limits: '{}',
      flow_id: task,
      generation,
    });
    for (const [sequence, sources] of [used.earlier ?? [], used.message ?? []].entries())
      await insert('tf_agent_task_messages', {
        task_id: task,
        sequence,
        generation,
        role: 'owner',
        text: 'Go',
        sources: JSON.stringify(sources),
      });
    if (generation)
      await insert('tf_github_task_selection', {
        task_id: task,
        account_id: accountId,
        account_generation: 1,
        task_generation: generation,
        context_start: 1,
        version: 1,
      });
    await insert('tf_agent_runs', {
      ...pinned,
      id: run,
      kind: 'delegated',
      user_id: owner.id,
      membership_id: owner.mid,
      task_id: task,
      task_generation: generation,
    });
    await insert('tf_agent_task_steps', {
      task_id: task,
      generation,
      run_id: run,
      step: 0,
      completed: true,
      source_tables: used.tables ?? [],
      mcp_sources: JSON.stringify(
        used.step ??
          (generation
            ? [{ ...github(1), conversationId: undefined, origin: 'task', taskId: task, taskGeneration: 0 }]
            : []),
      ),
    });
    if (used.result)
      await insert('tf_agent_tool_calls', {
        id: randomUUID(),
        run_id: run,
        sequence: 0,
        call: '{"tool":"mcp.call"}',
        status: 'completed',
        result: used.result,
      });
    if (used.action) {
      await db.databaseAdmin.query('BEGIN');
      await db.databaseAdmin.query('SET LOCAL session_replication_role=replica');
      await db.databaseAdmin.query(
        `INSERT INTO ${table('tf_mcp_actions')}(id,requester,origin,integration_id,authorization_epoch,selection_version,tool_name,tool_revision,policy_version,arguments,sources,digest,requires_consent)
         VALUES(gen_random_uuid(),'{}',$1,$2,$3,1,'read','r',1,'{}','[]','d',false)`,
        [{ kind: 'named-task', taskId: task }, used.action.integrationId, used.action.authorizationEpoch],
      );
      await db.databaseAdmin.query('COMMIT');
    }
    return { kind: 'private-task', taskId: task };
  };
  const startedTask = async (used: Parameters<typeof citedTask>[0]) => ({
    kind: 'task',
    taskId: (await citedTask(used)).taskId,
    throughSequence: 1,
  });
  const attached = { kind: 'attachment', conversationId: chat, attachmentId: randomUUID() };
  for (const [name, cited, shown] of [
    ['a task that used no apps', await citedTask(), true],
    ['a task that used a usable app', await citedTask({ message: [usable] }), true],
    ['a task told about a lost app', await citedTask({ message: [lost] }), false],
    ['a task whose model read a lost app', await citedTask({ step: [lost] }), false],
    ['a task whose tool returned a lost app', await citedTask({ result: { sources: [lost] } }), false],
    ['a task that acted in a lost app', await citedTask({ action: lost }), false],
    ['a task that acted in a usable app', await citedTask({ action: usable }), true],
    ['a task whose agent uses a lost app', await citedTask({ agent: { sources: [lost] } }), false],
    [
      'a task that used an app and read a table that is gone',
      await citedTask({ message: [usable], tables: [randomUUID()] }),
      false,
    ],
    [
      'a task that read web pages',
      await citedTask({
        message: [usable],
        result: { kind: 'public-web', sources: [{ url: 'https://example.com/', title: 'Example' }] },
      }),
      true,
    ],
    [
      'a task that started one using a usable app',
      await citedTask({ message: [await startedTask({ message: [usable] })] }),
      true,
    ],
    [
      'a task that started one using a lost app',
      await citedTask({ message: [await startedTask({ message: [lost] })] }),
      false,
    ],
    [
      'a task given a file while using an app',
      await citedTask({ message: [usable, { kind: 'file', fileId: randomUUID() }] }),
      true,
    ],
    ['a task given a missing attachment while using an app', await citedTask({ message: [usable, attached] }), false],
    [
      'a task that changed GitHub account after a lost app',
      await citedTask({ generation: 1, earlier: [lost], message: [usable] }),
      true,
    ],
    ['another member’s task', await citedTask({ message: [usable], owner: other }), false],
    ['a task that read a document', await citedTask({ message: [leaf] }), true],
    [
      'a task that read a document revision that is gone',
      await citedTask({ message: [{ ...leaf, revisionId: randomUUID() }] }),
      false,
    ],
    [
      'a task that read a document of another workspace',
      await citedTask({ message: [{ ...leaf, workspaceId: randomUUID() }] }),
      false,
    ],
    [
      'a web read saved without pages',
      await citedTask({ message: [usable], result: { kind: 'public-web', sources: null } }),
      true,
    ],
    ['a missing task', { kind: 'private-task', taskId: randomUUID() }, false],
  ] as const) {
    await setSources([cited]);
    const text = (await compare(messages)).messages.at(-2).parts[0].text;
    assert.match(text, shown ? /Answer/ : /hidden/, name);
  }
  await setOutput(output);
  for (const [name, column] of [
    ['tf_chat_authoring_decisions', 'draft_id'],
    ['tf_chat_authoring_drafts', 'id'],
    ['tf_conversation_tool_calls', 'id'],
  ])
    await db.databaseAdmin.query(`DELETE FROM ${table(name)} WHERE ${column}=ANY($1)`, [drafts]);
  await setSources([]);
  await db.platform.query(
    `INSERT INTO ${table('tf_follow_ups')}(id,membership_id,user_id,surface,origin,conversation_id,instruction,due_at,status,chain_root_id,chain_depth,chain_started_at,fired_message_id,sources)
     SELECT gen_random_uuid(),$2,$3,'chat','chat',$1,'Follow up',now(),'fired',gen_random_uuid(),1,now(),source_message_id,'[]'
     FROM ${turns} WHERE conversation_id=$1 AND accepted_sequence=51`,
    [chat, member.mid, member.id],
  );
  await compare(messages);
  const followUps = table('tf_follow_ups');
  await setSources([github(1)], followUps);
  const stale = await protectedPage();
  assert.equal(stale.messages.at(-3).followUp.instruction, 'Follow-up unavailable');
  assert.match(stale.messages.at(-2).parts[0].text, /selected GitHub account/);
  await setSources([google], followUps);
  await compare(messages);
  await setSources([{ kind: 'unknown' }], followUps);
  const hidden = await comparePersonalHidden();
  assert.equal(hidden.messages.at(-3).followUp.instruction, 'Follow-up unavailable');
  assert.equal(hidden.messages.at(-3).tools[0].presentation.label, 'Used a tool');
  assert.doesNotMatch(JSON.stringify(hidden), /Answer/);
  await setSources([], followUps);
  await compare(messages, 200, member.cookie, 'HEAD');
  const project = randomUUID();
  await db.platform.query(`INSERT INTO ${table('tf_projects')}(id,name,creator_membership_id) VALUES($1,'Shared',$2)`, [
    project,
    member.mid,
  ]);
  await db.platform.query(
    `INSERT INTO ${table('tf_project_members')}(project_id,membership_id,role) VALUES($1,$2,'member')`,
    [project, other.mid],
  );
  await db.platform.query(`UPDATE ${chats} SET project_id=$2 WHERE id=$1`, [chat, project]);
  await db.platform.query(
    `INSERT INTO ${table('tf_project_members')}(project_id,membership_id,role) VALUES($1,$2,'member')`,
    [project, member.mid],
  );
  await setSources([atlas]);
  assert.match((await compare(messages)).messages.at(-2).parts[0].text, /hidden/);
  assert.match((await compare(messages, 200, other.cookie)).messages.at(-2).parts[0].text, /hidden/);
  await setSources([leaf]);
  assert.match(await answer(), /Answer/);
  assert.match((await compare(messages, 200, other.cookie)).messages.at(-2).parts[0].text, /hidden/);
  await setSources([{ kind: 'creation-team', authority: 'agent', teamId: team }]);
  for (const viewer of [member, other])
    assert.match((await compare(messages, 200, viewer.cookie)).messages.at(-2).parts[0].text, /Answer/);
  await setSources([]);
  assert.equal((await read(base, 200, other.cookie)).projectId, project);
  const shared = (await read(plans, 200, other.cookie)).plans;
  assert.deepEqual(
    shared,
    page.map(plan => ({ ...plan, canControl: false })),
  );
  const sharedId = randomUUID();
  await db.platform.query(
    `WITH p AS (
       INSERT INTO ${table('tf_agent_plans')}(id,conversation_id,starter_user_id,starter_membership_id,title,lifecycle,budget)
       VALUES($1,$2,$3,$4,'Build a waitlist','completed','{}') RETURNING id)
     INSERT INTO ${table('tf_agent_plan_tasks')}(id,plan_id,key,position,kind,order_mode,title,state,created_version)
     SELECT gen_random_uuid(),id,step,n,'work','serial',step,'completed',0 FROM p,
       (VALUES ('build',0),('review',1)) AS tasks(step,n)`,
    [sharedId, chat, member.id, member.mid],
  );
  const [latest] = (await read(plans, 200, other.cookie)).plans;
  assert.deepEqual(
    [latest.id, latest.title, latest.counts.total, latest.canControl],
    [sharedId, 'Build a waitlist', 2, false],
  );
  await compare(messages, 200, other.cookie);
  const slackDefaults = table('tf_slack_default_turns');
  await db.databaseAdmin.query('BEGIN');
  await db.databaseAdmin.query('SET LOCAL session_replication_role=replica');
  await db.databaseAdmin.query(
    `INSERT INTO ${slackDefaults}(event_id,branch_id,conversation_id,turn_id,thread_snapshot,request_snapshot,context_kind)
     VALUES(gen_random_uuid(),gen_random_uuid(),$1,gen_random_uuid(),'[]','{}','channel')`,
    [chat],
  );
  await db.databaseAdmin.query('COMMIT');
  assert.deepEqual(await read(base, 404), { error: 'conversation-not-found' });
  await compare(messages, 404);
  await db.platform.query(`DELETE FROM ${slackDefaults} WHERE conversation_id=$1`, [chat]);
  await read(base);
  await db.platform.query(`UPDATE ${chats} SET deleted_at=now() WHERE id=$1`, [chat]);
  for (const viewer of [member, other]) {
    assert.deepEqual(await read(base, 404, viewer.cookie), { error: 'conversation-not-found' });
    assert.deepEqual(await read(plans, 404, viewer.cookie), { error: 'plan-not-found' });
  }
  await db.platform.query(`UPDATE ${chats} SET deleted_at=NULL WHERE id=$1`, [chat]);
  await db.platform.query(`UPDATE ${table('tf_project_members')} SET removed_at=now() WHERE project_id=$1`, [project]);
  for (const path of paths) await read(path, 404, other.cookie);
  await db.platform.query(`UPDATE ${chats} SET project_id=NULL WHERE id=$1`, [chat]);
  await db.platform.query(`UPDATE ${memberships} SET removed_at=now() WHERE id=$1`, [member.mid]);
  for (const path of paths) await read(path, 404);
  await read(base.replace(chat, 'bad'), 404);
  await db.platform.query(`UPDATE ${memberships} SET removed_at=NULL WHERE id=$1`, [member.mid]);
  async function forwarded(method: string, url: string) {
    const start = hits;
    const expected = await fetch(baseline + url, { method });
    await expected.text();
    assert.equal(hits, start + 1);
    const response = await front.inject({ method, url });
    assert.equal(hits, start + 2, `${method} ${url} must forward once`);
    assert.equal(response.statusCode, expected.status);
  }
  for (const path of [`${base}/events`, `${plans}/extra`, `${messages}/extra`]) await forwarded('GET', path);
  for (const path of paths) await forwarded('POST', path);
  await db.platform.query('DELETE FROM app.sessions WHERE id=$1', [other.session]);
  for (const path of paths) await read(path, 401, other.cookie);
  await db.platform.query(
    "UPDATE app.workspace_storage SET stage='unavailable',disabled_at=now(),disabled_operation_id=gen_random_uuid() WHERE workspace_id=$1",
    [item.id],
  );
  for (const path of paths) await read(path, 404);
  const rate = await login('limit@example.test');
  const limit = Number(env.API_RATE_LIMIT_PER_MINUTE);
  for (let i = 0; i < limit; i++) await read(i % 2 ? base : plans, 404, rate.cookie);
  await read(base.replace(item.id, item.id.toUpperCase()), 429, rate.cookie, 'HEAD');
  await read(plans, 429, rate.cookie, 'HEAD');
  const limited = await history(messages, { headers: { origin, cookie: rate.cookie } });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal(limited.headers.get('access-control-allow-origin'), origin);
  assert.deepEqual(await limited.json(), { error: 'rate-limit-exceeded' });
  await read(base, 401, rate.cookie, 'GET', expected);
  const second = base.replace(item.id, randomUUID());
  for (let i = 3; i < limit; i++) await read(second, 404, rate.cookie);
  await read(second, 429, rate.cookie);
  t.diagnostic(
    `${comparisons} history comparisons; ${historyReads} history reads (${heads} HEAD); zero native read calls to Fastify`,
  );
});
