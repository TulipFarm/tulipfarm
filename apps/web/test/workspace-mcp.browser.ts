import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { chromium } from 'playwright';
import { chatCatalog } from './chat-catalog.fixture.ts';

const port = Number(process.env.MCP_BROWSER_PORT ?? 20000 + Math.floor(Math.random() * 30000));
const origin = `http://127.0.0.1:${port}`;
const server = spawn(
  process.execPath,
  ['test/serve-built-app.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
  { cwd: new URL('..', import.meta.url), stdio: 'ignore' },
);
let reviewMode = 'ask';
let browser, page;
const workspace = {
  id: randomUUID(),
  slug: 'mcp-proof',
  name: 'MCP browser proof',
  status: 'ready',
  createdAt: '2026-10-02T00:00:00Z',
  soulCommit: 'a'.repeat(40),
};
const agentId = randomUUID(),
  teamId = randomUUID(),
  chatId = randomUUID(),
  taskId = randomUUID();
const longTool = `inspect_${'customer_account_contract_'.repeat(8)}`;
const tool = {
  name: longTool,
  description: 'Untrusted tool ![remote](https://untrusted.example/track.png)',
  revision: 'tool-revision-2',
  previousRevision: 'tool-revision-1',
  inputSchema: { type: 'object', properties: { customer: { type: 'string' } } },
  outputSchema: null,
  compatibility: 'compatible',
  reason: null,
  review: 'changed',
  enabled: false,
  standingException: false,
};
const integration = {
  id: randomUUID(),
  name: 'Private customer service',
  ownership: 'personal',
  endpoint: 'https://mcp.example.com/mcp',
  accountLabel: 'Private account Ada',
  authMethod: 'bearer',
  status: 'ready',
  version: 1,
  authorizationEpoch: 2,
  canManage: true,
  canUse: true,
  barrier: null,
  statusReason: null,
};
const shared = {
  ...integration,
  id: randomUUID(),
  name: 'Shared operations',
  ownership: 'shared',
  accountLabel: 'Operations credential',
};
const details = new Map(
  [integration, shared].map(item => [
    item.id,
    {
      integration: item,
      tools: [structuredClone(tool)],
      grants: [],
      grantOptions: [
        { kind: 'member', id: 'membership-incarnation-1', label: 'Ada' },
        { kind: 'team', id: teamId, label: 'Operations' },
      ],
      descriptor: {
        kind: 'reviewable',
        id: 'descriptor-1',
        label: 'Customer service',
        identity: 'reviewed-endpoint-contract-1',
      },
    },
  ]),
);
const slot = {
  slotId: 'customer-slot',
  serverIdentity: 'reviewed-endpoint-contract-1',
  label: 'Customer service',
  binding: { kind: 'personal' },
  tools: [{ name: longTool, revision: tool.revision }],
};
let permissions = {
    savedRevision: 'a'.repeat(40),
    activeRevision: 'older-active-revision',
    canEdit: true,
    slots: [],
    choices: [slot],
  },
  agentReceipt;
const selection = {
  id: 'selection-1',
  version: 0,
  bindings: [],
  stale: false,
  choices: [{ integration, slotId: null, slotLabel: null, unavailableReason: null }],
};
const selections = new Map();
const action = {
  id: randomUUID(),
  digest: 'immutable-action-digest',
  integrationId: integration.id,
  integrationName: integration.name,
  status: 'awaiting-approval',
  expiresAt: new Date(Date.now() + 86400000).toISOString(),
  canDecide: true,
  canReconcile: true,
  integrationPaused: false,
  reconciliation: null,
  receipt: null,
  visibility: 'full',
  exact: {
    origin: { kind: 'chat', id: chatId },
    requester: 'Ada',
    endpoint: integration.endpoint,
    accountLabel: integration.accountLabel,
    authorizationEpoch: 2,
    toolName: longTool,
    toolRevision: tool.revision,
    arguments: { customer: 'Confidential customer', note: '![remote](https://untrusted.example/argument.png)' },
    sourceLabels: ['Private requester message', 'Protected source bill'],
    outboundConsentRequired: true,
    standingExceptionApplied: true,
  },
};
let actions = [],
  chatTools = [],
  enabled = true,
  dispatch = true,
  listStatus = 200,
  catalogStatus = 200,
  catalogDelay = 0,
  actionStatus = 200,
  taskSelectionStatus = 200,
  actionDelay = 0,
  setupMode = 'saved';
const writes = [],
  errors = [],
  remoteLoads = [],
  mcpReads = [];
const agent = {
  id: agentId,
  name: 'Customer assistant',
  owningTeamId: teamId,
  savedRevision: permissions.savedRevision,
  definitionRevision: 'b'.repeat(64),
  definition: { name: 'Customer assistant', instructions: 'Inspect customer contracts.', tools: [] },
  capabilities: ['read', 'edit', 'invoke'],
  admin: false,
  activations: [
    {
      id: randomUUID(),
      revision: 'a'.repeat(40),
      definitionRevision: 'b'.repeat(64),
      scope: [],
      createdAt: '2026-10-02T00:00:00Z',
    },
  ],
};
try {
  for (let attempt = 0; ; attempt++) {
    try {
      if ((await fetch(origin)).ok) break;
    } catch {}
    assert.ok(attempt < 150 && server.exitCode === null);
    await setTimeout(100);
  }
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(30000);
  page.setDefaultNavigationTimeout(60000);
  page.on('pageerror', error => errors.push(String(error)));
  page.on('request', request => {
    if (request.url().includes('untrusted.example')) remoteLoads.push(request.url());
  });
  await page.route('**/v1/**', async route => {
    const request = route.request(),
      url = new URL(request.url()),
      path = url.pathname,
      method = request.method();
    let json,
      status = 200;
    if (path.includes('/workspace-mcp')) {
      const suffix = path.split('/workspace-mcp')[1];
      if (method === 'GET') mcpReads.push(suffix);
      if (method !== 'GET') {
        writes.push({ suffix, body: request.postDataJSON() });
        await setTimeout(180);
      }
      const body = method === 'GET' ? null : request.postDataJSON();
      if (suffix === '/capabilities')
        json = enabled
          ? { enabled: true, canManageShared: true, integrationsEnabled: true, dispatchEnabled: dispatch }
          : { enabled: false };
      else if (suffix === '/catalog') {
        await setTimeout(catalogDelay);
        status = catalogStatus;
        json = {
          source: 'Official MCP Registry',
          entries:
            url.searchParams.get('search') === 'no-match'
              ? []
              : [
                  {
                    id: 'registry-1',
                    name: 'Registry customer server',
                    description: '![remote](https://untrusted.example/catalog.png)',
                    version: '1.2.3',
                    endpoint: integration.endpoint,
                    compatibility: 'eligible',
                    reason: null,
                    authentication: 'unknown',
                  },
                ],
        };
      } else if (suffix === '/integrations' && method === 'GET') {
        status = listStatus;
        json = { integrations: [...details.values()].map(item => item.integration) };
      } else if (suffix === '/integrations' || suffix.endsWith('/setup')) {
        const next = {
          ...integration,
          id: suffix.endsWith('/setup') ? suffix.split('/')[2] : randomUUID(),
          name: body.name,
          endpoint: body.endpoint,
          ownership: body.ownership,
          authMethod: body.auth.kind,
          status:
            setupMode === 'saved'
              ? 'review-required'
              : setupMode === 'oauth'
                ? 'oauth-pending'
                : 'registration-required',
        };
        details.set(next.id, {
          integration: next,
          tools: [],
          grants: [],
          grantOptions: [],
          descriptor: { kind: 'chat-only', reason: 'No approved descriptor yet.' },
        });
        json =
          setupMode === 'registration-required'
            ? {
                kind: setupMode,
                integration: next,
                registration: {
                  instructions: 'Register with your provider administrator.',
                  redirectUri: 'https://api.tulipfarm.ai/mcp/callback',
                  clientMetadataUrl: 'https://api.tulipfarm.ai/mcp/client.json',
                },
              }
            : setupMode === 'oauth'
              ? { kind: setupMode, integration: next, authorizationUrl: 'https://provider.example/authorize' }
              : { kind: 'saved', integration: next };
      } else if (suffix.startsWith('/integrations/')) {
        const id = suffix.split('/')[2],
          detail = details.get(id);
        if (suffix.endsWith('/tools')) {
          detail.tools = detail.tools.map(item => ({
            ...item,
            ...body.tools.find(candidate => candidate.name === item.name),
            review: 'reviewed',
          }));
          detail.integration.version++;
        }
        if (suffix.endsWith('/grants')) {
          detail.grants = body.grants;
          detail.workspace = body.workspace;
          detail.managers = body.managers;
          detail.integration.version++;
        }
        if (suffix.endsWith('/descriptor')) {
          detail.descriptor.kind = 'approved';
          detail.integration.version++;
        }
        if (suffix.endsWith('/lifecycle')) {
          if (body.operation === 'delete') details.delete(id);
          else
            detail.integration.status =
              body.operation === 'enable' ? 'ready' : body.operation === 'disable' ? 'disabled' : 'disconnected';
          json = { saved: true };
        } else json = detail;
      } else if (suffix.startsWith('/selections/')) {
        if (suffix.startsWith('/selections/task/')) status = taskSelectionStatus;
        let value = selections.get(suffix);
        if (!value) {
          value = structuredClone(selection);
          value.id = suffix.split('/').at(-1);
          if (!suffix.includes('/chat/'))
            value.choices[0] = { ...value.choices[0], slotId: slot.slotId, slotLabel: slot.label };
          selections.set(suffix, value);
        }
        if (body) {
          value.bindings = body.bindings;
          value.version++;
          value.stale = false;
        }
        json = value;
      } else if (suffix.includes('/permissions')) {
        if (body) {
          permissions = { ...permissions, slots: body.slots, savedRevision: 'c'.repeat(40) };
          agent.savedRevision = permissions.savedRevision;
          agent.definition.mcp = body.slots.map(slot => ({
            id: slot.slotId,
            serverIdentity: slot.serverIdentity,
            tools: slot.tools,
            ...(slot.binding.kind === 'shared' ? { integrationId: slot.binding.integrationId } : {}),
          }));
        }
        json = permissions;
      } else if (method === 'GET' && actions[0] && suffix === `/actions/${actions[0].id}`) {
        status = actionStatus;
        json = actions[0];
      } else if (suffix === '/actions') {
        await setTimeout(actionDelay);
        status = actionStatus;
        json = { actions, nextCursor: null };
      } else if (suffix.endsWith('/decision')) {
        assert.equal(body.digest, actions[0].digest);
        actions[0] = {
          ...actions[0],
          status: body.decision === 'reject' ? 'rejected' : 'outcome-unknown',
          integrationPaused: body.decision === 'approve',
          receipt:
            body.decision === 'approve'
              ? {
                  dispatchedAt: new Date().toISOString(),
                  receivedAt: null,
                  outcome: 'unknown',
                  text: null,
                  structured: null,
                }
              : null,
        };
        json = actions[0];
      } else if (suffix.endsWith('/reconciliation')) {
        actions[0] = {
          ...actions[0],
          integrationPaused: body.outcome === 'still-unknown',
          canReconcile: body.outcome === 'still-unknown',
          reconciliation: {
            ...body,
            notes: actions[0].visibility === 'full' ? body.notes : '',
            observedAt: new Date().toISOString(),
            observer: 'Ada',
            administrative: false,
          },
        };
        json = actions[0];
      }
    } else if (path.endsWith('/settings/action-review'))
      json = { mode: reviewMode, revision: 0, rule: null, interpretation: null, actions: [], canManage: false };
    else if (path === '/v1/auth/get-session')
      json = {
        session: { id: 'mcp-session', userId: 'ada' },
        user: { id: 'ada', name: 'Ada', email: 'ada@example.test' },
      };
    else if (path === '/v1/workspaces') json = [workspace];
    else if (path === `/v1/workspaces/${workspace.slug}`) json = workspace;
    else if (path.endsWith('/governance/me'))
      json = {
        membershipId: workspace.id,
        role: 'member',
        teams: [{ id: teamId, name: 'Operations' }],
        capabilities: { manageGovernance: false, canLeave: true },
      };
    else if (path.endsWith('/model-catalog')) json = chatCatalog;
    else if (path.endsWith('/agents/authoring-context'))
      json = { currentSoulRevision: agent.savedRevision, teams: [{ id: teamId, name: 'Operations' }], admin: false };
    else if (path.includes('/agents/commands/')) json = agentReceipt;
    else if (path.endsWith(`/agents/${agentId}`)) {
      if (method === 'PUT') {
        const body = request.postDataJSON();
        writes.push({ suffix: '/ordinary-agent-save', body });
        agent.definition = body.definition;
        agent.savedRevision = 'd'.repeat(40);
        agentReceipt = { commandId: randomUUID(), agentId, savedRevision: agent.savedRevision, status: 'accepted' };
        json = agentReceipt;
      } else json = agent;
    } else if (path.endsWith('/chat/availability') || path.endsWith(`/agents/${agentId}/chat`))
      json = { configured: true };
    else if (path.endsWith('/projects')) json = [];
    else if (path.endsWith('/agents')) json = { agents: [], nextCursor: null };
    else if (path.endsWith('/workflows')) json = [];
    else if (path.endsWith('/conversations')) json = { chats: [], nextCursor: null };
    else if (path.includes('/conversations/'))
      json = path.endsWith('/messages')
        ? {
            messages: [
              {
                id: randomUUID(),
                sequence: 1,
                author: 'assistant',
                createdAt: '2026-10-02T00:00:00Z',
                parts: [
                  {
                    kind: 'text',
                    text: 'Retained confidential answer ![remote](https://untrusted.example/history.png)',
                  },
                ],
                turn: null,
                tools: chatTools,
              },
            ],
            nextBefore: null,
            hasGitHubProposals: false,
          }
        : {
            id: chatId,
            title: 'Protected chat title',
            titleRevision: 1,
            titleManual: true,
            archived: false,
            activityAt: '2026-10-02T00:00:00Z',
            createdAt: '2026-10-02T00:00:00Z',
          };
    else if (path.endsWith('/agent-tasks') && method === 'POST') {
      writes.push({ suffix: '/task-start', body: request.postDataJSON() });
      json = { id: taskId, generation: 0, status: 'pending' };
    } else if (path.includes('/agent-tasks/'))
      json = path.endsWith('/history')
        ? {
            messages: [
              {
                sequence: 1,
                role: 'owner',
                text: 'Inspect private task',
                generation: 0,
                createdAt: '2026-10-02T00:00:00Z',
                sources: [],
              },
            ],
            nextCursor: null,
          }
        : path.endsWith('/proposals')
          ? { proposals: [], nextCursor: null }
          : {
              id: taskId,
              agentId,
              status: 'completed',
              definitionRevision: 'b'.repeat(64),
              activationId: agent.activations[0].id,
              generation: 0,
              parentTaskId: null,
              delegationDepth: 0,
              skills: [],
              scope: [],
              flowId: randomUUID(),
              createdAt: '2026-10-02T00:00:00Z',
              updatedAt: '2026-10-02T00:00:00Z',
              limits: { toolCalls: 100, activeMilliseconds: 300000, credits: 100 },
              toolCalls: 1,
              activeMilliseconds: '1000',
              cost: { chargedCreditUnits: '0', heldCreditUnits: '0' },
            };
    if (!json) {
      status = 404;
      json = { error: 'not-found' };
    }
    if (status !== 200) json = { error: 'fixture-unavailable' };
    await route.fulfill({ status, json });
  });
  const go = path => page.goto(`${origin}/${workspace.slug}${path}`);
  const changed = (family = 'actions') =>
    page.evaluate(
      ({ workspaceId, family }) => {
        const channel = new BroadcastChannel('tulipfarm:query:v1');
        channel.postMessage({
          version: 1,
          id: crypto.randomUUID(),
          sessionId: 'mcp-session',
          scope: { kind: 'workspace', userId: 'ada', workspaceId, membershipId: workspaceId },
          kind: 'change',
          keys: [['workspace-mcp', family]],
        });
        channel.close();
      },
      { workspaceId: workspace.id, family },
    );
  const select = async (label, option) => {
    await page.getByRole('combobox', { name: label, exact: true }).click();
    await page.getByRole('option', { name: option, exact: true }).click();
  };

  enabled = false;
  await go('/integrations');
  await page.getByRole('heading', { name: 'Integrations', exact: true }).waitFor();
  await setTimeout(400);
  assert.equal(await page.getByRole('heading', { name: 'Custom MCP integrations' }).count(), 0);
  enabled = true;
  listStatus = 503;
  await page.reload();
  const unloaded = page.getByText(/^Couldn’t load your custom apps\./);
  await unloaded.waitFor();
  const failedReads = mcpReads.filter(read => read === '/integrations').length;
  await page.getByRole('button', { name: 'Check again', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
  assert.ok(mcpReads.filter(read => read === '/integrations').length > failedReads);
  await unloaded.waitFor();
  listStatus = 200;
  await page.getByRole('button', { name: 'Check again', exact: true }).click();
  await page.getByRole('link', { name: integration.name, exact: true }).waitFor();
  assert.equal(await unloaded.count(), 0);
  assert.equal(await page.getByText(/^Couldn’t check \./).count(), 0);
  const beforeFocus = mcpReads.length;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await setTimeout(300);
  assert.equal(mcpReads.length, beforeFocus, 'window focus does not bypass MCP query freshness');
  await page.getByRole('tab', { name: /^Browse/ }).click();
  const directory = page.getByRole('searchbox', { name: 'Search integrations' });
  catalogDelay = 500;
  await directory.fill('Registry customer');
  await page.getByRole('status', { name: 'Searching the MCP Registry' }).waitFor();
  catalogDelay = 0;
  await page.getByRole('heading', { name: 'Community', exact: true }).waitFor();
  await directory.fill('no-match');
  await page.getByRole('heading', { name: 'No apps match “no-match”' }).waitFor();
  catalogStatus = 503;
  await directory.fill('Unreachable server');
  const unreachable = page.getByRole('heading', { name: 'Couldn’t search the MCP Registry' });
  await unreachable.waitFor();
  assert.equal(await page.getByRole('heading', { name: 'No apps match “Unreachable server”' }).count(), 0);
  catalogStatus = 200;
  await page.getByRole('button', { name: 'Search again', exact: true }).click();
  await page.getByRole('heading', { name: 'Community', exact: true }).waitFor();
  assert.equal(await unreachable.count(), 0);
  await directory.fill('no-match');
  await page.getByRole('heading', { name: 'No apps match “no-match”' }).waitFor();
  await page.getByRole('button', { name: 'Clear search', exact: true }).and(page.getByText('Clear search')).click();
  assert.equal(await directory.inputValue(), '');
  const addApp = async (name, endpoint, signIn) => {
    await page.getByRole('button', { name: 'Add custom integration', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a custom app' });
    await dialog.getByLabel('Server link', { exact: true }).fill(endpoint);
    await dialog.getByLabel('Name', { exact: true }).fill(name);
    await dialog.getByRole('radio', { name: signIn, exact: true }).check();
    return dialog;
  };
  const connected = async dialog => {
    await dialog.getByRole('button', { name: /^Open / }).waitFor();
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await dialog.waitFor({ state: 'hidden' });
  };
  let dialog = await addApp('No auth proof', integration.endpoint, 'No sign-in');
  const count = writes.length;
  await dialog.getByRole('button', { name: 'Connect', exact: true }).dblclick();
  await dialog.getByRole('button', { name: 'Open No auth proof', exact: true }).waitFor();
  assert.equal(writes.length, count + 1);
  assert.deepEqual(writes.at(-1).body.auth, { kind: 'none' });
  await connected(dialog);
  dialog = await addApp('Key proof', integration.endpoint, 'API key');
  const key = dialog.locator('input[type="password"]').and(dialog.getByLabel('API key', { exact: true }));
  await key.fill('fixture-secret');
  await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
  await dialog.getByRole('button', { name: 'Open Key proof', exact: true }).waitFor();
  assert.deepEqual(writes.at(-1).body.auth, { kind: 'bearer', token: 'fixture-secret' });
  assert.equal(await key.inputValue(), '');
  await connected(dialog);
  dialog = await addApp('Headers proof', integration.endpoint, 'API key');
  await dialog.getByRole('button', { name: 'Advanced' }).click();
  await select('Send the key as', 'Custom headers');
  await dialog.getByLabel('Header name', { exact: true }).fill('X-Api-Key');
  await dialog.getByLabel('Value', { exact: true }).fill('header-secret');
  await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
  await dialog.getByRole('button', { name: 'Open Headers proof', exact: true }).waitFor();
  assert.deepEqual(writes.at(-1).body.auth.headers, [{ name: 'X-Api-Key', value: 'header-secret' }]);
  await connected(dialog);
  await page.route('https://provider.example/**', route =>
    route.fulfill({ contentType: 'text/html', body: '<h1>Provider sign-in</h1>' }),
  );
  const signedIn = async () => {
    await page.waitForURL('https://provider.example/authorize');
    await go('/integrations');
    await page.getByRole('heading', { name: 'Integrations', exact: true }).waitFor();
  };
  setupMode = 'registration-required';
  dialog = await addApp('OAuth proof', integration.endpoint, 'Sign in with the app');
  await dialog.getByRole('button', { name: 'Connect and sign in', exact: true }).click();
  await dialog.getByText('Register an OAuth app with OAuth proof first', { exact: true }).waitFor();
  await dialog.getByText('https://api.tulipfarm.ai/mcp/callback', { exact: true }).waitFor();
  await dialog.getByLabel('Client ID', { exact: true }).fill('registered-client');
  setupMode = 'oauth';
  await dialog.getByRole('button', { name: 'Connect and sign in', exact: true }).click();
  await signedIn();
  assert.ok(writes.at(-1).suffix.endsWith('/setup'));
  assert.equal(writes.at(-1).body.auth.client.clientId, 'registered-client');
  for (const [method, label] of [
    ['none', 'No secret (public client)'],
    ['client_secret_basic', 'Client secret, HTTP Basic'],
    ['client_secret_post', 'Client secret, request body'],
  ]) {
    dialog = await addApp(`Registered ${method}`, 'https://both-methods.example/mcp', 'Sign in with the app');
    await dialog.getByRole('button', { name: 'Advanced' }).click();
    await dialog.getByLabel('Client ID', { exact: true }).fill(`client-${method}`);
    await select('Client authentication', label);
    if (method !== 'none') await dialog.getByLabel('Client secret', { exact: true }).fill('registered-secret');
    await dialog.getByRole('button', { name: 'Connect and sign in', exact: true }).click();
    await signedIn();
    assert.equal(writes.at(-1).body.auth.client.authMethod, method);
    assert.equal(writes.at(-1).body.endpoint, 'https://both-methods.example/mcp');
  }
  setupMode = 'saved';
  const words = longTool.replace(/_+/g, ' ').trim();
  const longTitle = words[0].toUpperCase() + words.slice(1);
  await go(`/integrations/mcp-${integration.id}?tab=tools`);
  await page.getByText('Changed', { exact: true }).waitFor();
  await page.getByRole('switch', { name: `Use ${longTitle}` }).click();
  await select(`When ${longTitle} runs`, 'Runs on its own');
  await page.waitForFunction(() => document.body.innerText.includes('Saved'));
  await page
    .getByRole('combobox', { name: `When ${longTitle} runs` })
    .filter({ hasText: 'Runs on its own' })
    .waitFor();
  assert.deepEqual(
    [details.get(integration.id).tools[0].enabled, details.get(integration.id).tools[0].standingException],
    [true, true],
  );
  await page.getByRole('tab', { name: 'Advanced', exact: true }).click();
  await page.getByRole('button', { name: 'Allow in saved agents', exact: true }).click();
  await page.getByText('Allowed in saved agents', { exact: true }).waitFor();
  await page.getByRole('button', { name: `Turn ${integration.name} off`, exact: true }).click();
  await page.getByRole('button', { name: `Turn ${integration.name} on`, exact: true }).click();
  await page.getByRole('button', { name: `Turn ${integration.name} off`, exact: true }).waitFor();
  assert.equal(details.get(integration.id).integration.status, 'ready');
  const asksFirst = page.getByText('Ask you first', { exact: true }).locator('..');
  for (const [mode, overview, tools] of [
    ['ask', /\d+ tools?/, 'Asks you in chat first, unless you choose otherwise'],
    ['auto', /None in Auto mode/, 'Runs on its own in Auto mode. Your choices here apply when Auto is off'],
  ]) {
    reviewMode = mode;
    await go(`/integrations/mcp-${integration.id}`);
    await asksFirst.filter({ hasText: overview }).waitFor();
    if (process.env.MCP_SCREENSHOT_DIR)
      await page.screenshot({ path: `${process.env.MCP_SCREENSHOT_DIR}/mcp-${mode}-overview.png` });
    if (mode === 'auto') assert.doesNotMatch(await page.getByRole('main').innerText(), /approv/i);
    await go(`/integrations/mcp-${integration.id}?tab=tools`);
    await page.getByText(tools, { exact: false }).waitFor();
    if (process.env.MCP_SCREENSHOT_DIR)
      await page.screenshot({ path: `${process.env.MCP_SCREENSHOT_DIR}/mcp-${mode}-tools.png` });
    if (mode === 'auto') assert.doesNotMatch(await page.getByRole('main').innerText(), /approv/i);
  }
  reviewMode = 'ask';
  await go(`/integrations/mcp-${shared.id}?tab=access`);
  const grantPicker = page.getByRole('combobox', { name: 'Add people and teams', exact: true });
  await grantPicker.click();
  await page.getByRole('option', { name: /Ada/ }).click();
  await grantPicker.click();
  await page.getByRole('option', { name: /Operations/ }).click();
  await page.getByRole('combobox', { name: 'Access for Ada', exact: true }).click();
  await page.getByRole('option', { name: 'Can manage', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).and(page.locator(':disabled')).waitFor();
  assert.equal(details.get(shared.id).grants.length, 2);
  assert.deepEqual(details.get(shared.id).managers, [{ kind: 'member', id: 'membership-incarnation-1' }]);

  await go(`/chat/${chatId}`);
  await page.getByText('Retained confidential answer', { exact: false }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Custom integration selection' }).count(), 0);
  assert.equal(await page.getByRole('region', { name: 'MCP actions and receipts' }).count(), 0);
  actions = [structuredClone(action)];
  chatTools = [
    {
      id: action.id,
      tool: 'mcp.call',
      status: 'running',
      activityStatus: 'waiting',
      presentation: { label: `Calling ${action.exact.toolName}`, brand: null },
    },
  ];
  await page.reload();
  const card = page.getByRole('region', { name: new RegExp(`^${integration.name} · `) });
  await card.waitFor();
  assert.equal(await page.getByRole('region', { name: 'MCP actions and receipts' }).count(), 0);
  await card.getByRole('button', { name: 'Details', exact: true }).click();
  assert.deepEqual(
    JSON.parse(await card.getByLabel(`What ${integration.name} will receive`).innerText()),
    action.exact.arguments,
  );
  const decided = writes.length;
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await card.waitFor({ state: 'detached' });
  assert.equal(writes.length, decided + 1);
  assert.equal(writes.at(-1).body.decision, 'approve');
  chatTools = [];

  actions = [structuredClone(action)];
  await go(`/integrations/mcp-${integration.id}?tab=advanced`);
  await page.getByRole('button', { name: 'Approve exact MCP action' }).waitFor();
  assert.deepEqual(JSON.parse(await page.getByLabel('Exact MCP arguments').innerText()), action.exact.arguments);
  const before = writes.length;
  await page.getByRole('button', { name: 'Approve exact MCP action' }).focus();
  await page.keyboard.press('Enter');
  await page.getByText('Outcome unknown', { exact: true }).waitFor();
  assert.equal(writes.length, before + 1);
  assert.equal(await page.getByRole('button', { name: /retry|execute|approve/i }).count(), 0);
  await page.getByLabel('Optional note').fill('Provider audit log confirms no operation.');
  await page.getByRole('button', { name: 'Didn’t run — resume' }).click();
  await page
    .getByRole('region', { name: 'Human reconciliation' })
    .getByText('Provider audit log confirms no operation.', { exact: true })
    .waitFor();
  assert.equal(actions[0].status, 'outcome-unknown');
  assert.equal(actions[0].integrationPaused, false);
  actions = [
    {
      ...actions[0],
      visibility: 'requester-metadata',
      canDecide: false,
      canReconcile: true,
      integrationPaused: true,
      reconciliation: null,
      receipt: null,
    },
  ];
  delete actions[0].exact;
  await changed();
  await page.getByRole('heading', { name: 'MCP action status', exact: true }).waitFor();
  assert.equal(await page.getByLabel('Exact MCP arguments').count(), 0);
  assert.equal(await page.getByText(/The requester has left/).count(), 0);
  assert.equal(await page.getByText('Provider audit log confirms no operation.', { exact: true }).count(), 0);
  await page.getByText(/Arguments, results, and previous notes are concealed/).waitFor();
  await page.getByLabel('Optional note').fill('Independent private recovery evidence');
  await page.getByRole('button', { name: 'Didn’t run — resume' }).click();
  await page
    .getByRole('region', { name: 'Human reconciliation' })
    .getByText(/not-performed/)
    .waitFor();
  assert.equal(await page.getByRole('button', { name: 'Didn’t run — resume' }).count(), 0);
  assert.equal(await page.getByText('Independent private recovery evidence', { exact: true }).count(), 0);
  assert.equal(actions[0].integrationPaused, false);
  actions = [{ ...structuredClone(action), expiresAt: new Date(Date.now() + 600).toISOString() }];
  await page.reload();
  await page.getByText(/This exact approval expired/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Approve exact MCP action' }).count(), 0);
  actions = [structuredClone(action)];
  await page.reload();
  await page.getByRole('button', { name: 'Reject MCP action' }).click();
  await page.getByText('Rejected before dispatch', { exact: true }).waitFor();
  actions = [
    {
      ...structuredClone(action),
      status: 'succeeded',
      receipt: {
        dispatchedAt: '2026-10-02T00:00:00Z',
        receivedAt: '2026-10-02T00:00:01Z',
        outcome: 'succeeded',
        text: '![remote](https://untrusted.example/result.png)',
        structured: { safe: true },
      },
    },
  ];
  await page.reload();
  await page.getByText('Provider receipt received', { exact: true }).waitFor();
  actionStatus = 503;
  await changed();
  await page.getByRole('button', { name: 'Check connected-tool actions again' }).waitFor();
  await page.getByText('Provider receipt received', { exact: true }).waitFor();
  actionStatus = 200;
  await page.getByRole('button', { name: 'Check connected-tool actions again' }).click();
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  await page.screenshot({
    path: 'reports/screenshots/workspace-mcp-mobile.png',
    fullPage: true,
  });
  actions = [];
  await page.setViewportSize({ width: 1440, height: 1000 });
  await go(`/agents/${agentId}/edit`);
  await page.getByRole('button', { name: 'Advanced settings', exact: true }).click();
  await page.getByRole('button', { name: 'Custom MCP permissions', exact: true }).click();
  await page.getByRole('region', { name: 'Agent MCP allowlist' }).waitFor();
  const allowlist = page.getByRole('region', { name: 'Agent MCP allowlist' });
  assert.equal(await allowlist.getByText(/Private account Ada|Private customer service/).count(), 0);
  await allowlist.getByRole('checkbox').check();
  await allowlist.getByRole('button', { name: 'Save MCP allowlist' }).click();
  await allowlist.getByText('c'.repeat(40), { exact: true }).waitFor();
  assert.deepEqual(permissions.slots, [slot]);
  assert.equal(JSON.stringify(writes.at(-1).body).includes(integration.id), false);
  await page.reload();
  const basicsForm = page.locator('#agent-definition-form');
  await basicsForm
    .getByRole('textbox', { name: 'Instructions', exact: true })
    .fill('Inspect carefully without changing MCP permissions.');
  await basicsForm.getByRole('button', { name: 'Save', exact: true }).click();
  await basicsForm.getByText('Saved. Runs still use the active version.', { exact: true }).waitFor();
  assert.deepEqual(writes.find(write => write.suffix === '/ordinary-agent-save').body.definition.mcp, [
    { id: slot.slotId, serverIdentity: slot.serverIdentity, tools: slot.tools },
  ]);
  await page.getByRole('button', { name: 'Advanced settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Single-step request test', exact: true }).click();
  await page.getByRole('region', { name: 'Agent chat', exact: true }).waitFor();
  assert.equal(
    await page
      .getByRole('region', { name: 'Agent chat', exact: true })
      .getByRole('region', { name: 'Custom integration selection' })
      .count(),
    0,
  );
  await page.getByRole('button', { name: 'Run as a one-off task', exact: true }).click();
  await page.getByRole('textbox', { name: 'What should this agent do?' }).fill('Inspect the private customer.');
  const start = page.getByRole('region', { name: 'Run agent now' });
  await start.getByRole('checkbox', { name: /Private customer service/ }).check();
  await start.getByText(/Save your MCP integration selection/).waitFor();
  assert.equal(await start.getByRole('button', { name: 'Start task', exact: true }).isDisabled(), true);
  await start.getByRole('button', { name: 'Save MCP selection' }).click();
  await start.getByText('Change confirmed by the server.', { exact: true }).waitFor();
  assert.equal(await start.getByText(/Save your MCP integration selection/).count(), 0);
  await page.screenshot({
    path: 'reports/screenshots/workspace-mcp-desktop.png',
    fullPage: true,
  });
  await start.getByRole('button', { name: 'Start task', exact: true }).click();
  await page.waitForURL(`**/agent-tasks/${taskId}`);
  assert.ok(writes.find(write => write.suffix === '/task-start').body.mcpSelection);
  await page.getByRole('heading', { name: 'Custom integrations for this run' }).waitFor();
  actionStatus = 403;
  await changed();
  await page.getByRole('heading', { name: 'Private task access changed' }).waitFor();
  assert.equal(await page.getByText('Inspect private task', { exact: true }).count(), 0);
  actionStatus = 200;
  const taskStarts = () => writes.filter(write => write.suffix === '/task-start');
  for (const dispatchEnabled of [false, true]) {
    dispatch = dispatchEnabled;
    await go(`/agents/${agentId}/edit?tab=settings`);
    await page.getByRole('button', { name: 'Run as a one-off task', exact: true }).click();
    const textOnly = page.getByRole('region', { name: 'Run agent now' });
    await textOnly.getByText('No integrations selected. This task has no custom MCP tools.', { exact: true }).waitFor();
    await page
      .getByRole('textbox', { name: 'What should this agent do?' })
      .fill('Classify this fictional support report.');
    const before = taskStarts().length;
    await textOnly.getByRole('button', { name: 'Start task', exact: true }).click();
    await page.waitForURL(`**/agent-tasks/${taskId}`);
    assert.equal(taskStarts().length, before + 1);
    assert.equal(
      'mcpSelection' in taskStarts().at(-1).body,
      false,
      `text-only start sends no MCP receipt when dispatch is ${dispatchEnabled ? 'enabled' : 'disabled'}`,
    );
  }
  taskSelectionStatus = 403;
  const refused = page.waitForResponse(
    response => response.url().includes(`/selections/task/${taskId}`) && response.status() === 403,
  );
  await go(`/agent-tasks/${taskId}`);
  await refused;
  const title = page.getByRole('heading', { name: 'Inspect private task', exact: true });
  await title.waitFor();
  await setTimeout(300);
  assert.equal(await page.getByRole('heading', { name: 'Private task access changed' }).count(), 0);
  assert.equal(await title.count(), 1);
  taskSelectionStatus = 200;
  await go('/workflows');
  await page.getByRole('heading', { name: 'Workflows', exact: true }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'MCP integration selection' }).count(), 0);
  assert.deepEqual(remoteLoads, []);
  assert.deepEqual(errors, []);
  console.log(
    'PASS fixture-backed MCP catalog/setup/tool review/grants/lifecycle, personal chat/task selections, account-independent agent allowlist, exact approval/rejection/expiry, unknown barrier/reconciliation, receipt, refresh/access-loss, keyboard, themes/mobile/long names, and no remote image requests. This is not real API/storage P8 proof.',
  );
} catch (error) {
  console.error(await page?.locator('body').innerText(), errors);
  throw error;
} finally {
  await browser?.close();
  server.kill('SIGTERM');
}
