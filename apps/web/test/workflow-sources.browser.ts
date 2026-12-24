import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { agentBuilderFixture } from './agent-builder.fixture.ts';
import { createBuiltAppServer as createServer } from './built-app.fixture.ts';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { reviewDefinition } from './workflow-definition.fixture.ts';
import { createWorkspaceFixture, serveWorkspaceShellEvent, workspaceShellReads } from './workspace.fixture.ts';

const workflowId = '77777777-7777-4777-8777-777777777777';
const revision = '88888888-8888-4888-8888-888888888888';
const sharedId = '99999999-9999-4999-8999-999999999999';
const all = { use: true, manage: true, rotate: true };

async function openApp(t, { width = 1440, height = 1000, colorScheme = 'light' } = {}) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const server = await createServer({
    root,
    configFile: `${root}/vite.config.ts`,
    envDir: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  await server.listen();
  t.after(() => server.close());
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width, height }, reducedMotion: 'reduce', colorScheme });
  context.setDefaultTimeout(10000);
  const { workspace, session } = createWorkspaceFixture({ slug: 'sources-proof', name: 'Sources' });
  const base = `/v1/workspaces/${workspace.id}`;
  const providers = `${base}/workflows/provider-integrations`;
  const shell = new Map(workspaceShellReads(workspace.id));
  const workflow = {
    id: workflowId,
    revision,
    activeRevision: null,
    enabled: false,
    generation: 1,
    nextRunAt: null,
    activeTriggers: null,
    triggers: [],
    capabilities: { read: true, invoke: true, manage: true },
    definition: reviewDefinition('Lead review'),
  };
  const state = { sources: [], listStatus: 200, answers: [], creates: [], updates: [], lookups: [], errors: [] };
  context.on('weberror', error => state.errors.push(error.error().message));
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (url.origin !== origin && !path.startsWith('/v1/')) return route.abort();
    if (!path.startsWith('/v1/')) return route.continue();
    if (await serveWorkspaceShellEvent(route, workspace)) return;
    const method = request.method();
    let json;
    if (path === '/v1/auth/get-session') json = session;
    else if (path === '/v1/user/visit') json = { firstSession: false };
    else if (path === '/v1/workspaces') json = [workspace];
    else if (path === `/v1/workspaces/${workspace.slug}`) json = workspace;
    else if (path.endsWith('/governance/me'))
      json = {
        membershipId: workspace.id,
        role: 'member',
        teams: [],
        capabilities: { manageGovernance: false, canLeave: true },
      };
    else if (path === `${providers}/resources`) {
      const body = request.postDataJSON();
      state.lookups.push(body);
      json = {
        items: [
          { value: 'leads-sheet', label: 'Leads 2026' },
          { value: 'orders-sheet', label: 'Orders' },
        ],
        nextCursor: null,
      };
    } else if (path === providers && method === 'POST') {
      const body = request.postDataJSON();
      state.creates.push(body);
      const answer = state.answers.shift();
      if (answer?.error) return route.fulfill({ status: 409, json: { error: answer.error } });
      if (!state.sources.some(item => item.id === body.id))
        state.sources.push({
          id: body.id,
          name: body.name,
          source: body.source,
          enabled: true,
          generation: 1,
          authorized: true,
          capabilities: all,
        });
      if (answer?.lost) return route.abort('connectionreset');
      json = { saved: true };
    } else if (path === providers) {
      if (state.listStatus !== 200) return route.fulfill({ status: state.listStatus, json: { error: 'unavailable' } });
      json = state.sources;
    } else if (path.startsWith(`${providers}/`) && method === 'PATCH') {
      const body = request.postDataJSON();
      state.updates.push(body);
      const source = state.sources.find(item => path.endsWith(item.id));
      assert.equal(body.expectedGeneration, source.generation);
      source.enabled = body.enabled;
      source.generation++;
      json = { saved: true };
    } else if (path.startsWith(`${providers}/`) && path.endsWith('/grants')) json = [];
    else if (path === `${base}/workflows/sharing-candidates`)
      json = { membershipId: workspace.id, people: [{ id: workspace.id, userId: 'ada', name: 'Ada' }], teams: [] };
    else if (path === `${base}/workflows`) json = [workflow];
    else if (path === `${base}/workflows/${workflowId}`)
      json = {
        workflowId,
        revision,
        savedRevision: revision,
        activeRevision: null,
        definition: workflow.definition,
        actor: null,
        canManage: true,
        archived: false,
      };
    else if (path === `${base}/workflows/${workflowId}/runs`) json = { runs: [], nextCursor: null };
    else if (path.endsWith('/model-catalog')) json = chatCatalog;
    else if (path.endsWith('/tables')) json = { tables: [], nextCursor: null };
    else if (path.endsWith('/google-workspace/availability')) json = { configured: false };
    else if (path.endsWith('/google-workspace')) json = { status: 'disconnected' };
    else if (shell.has(path)) json = shell.get(path);
    else return route.fulfill({ status: 404, json: { error: 'not-found' } });
    return route.fulfill({ json });
  });
  const page = await context.newPage();
  const shot = async (target, name) => {
    if (process.env.WORKFLOW_SOURCES_SCREENSHOT_DIR)
      await target.screenshot({ path: `${process.env.WORKFLOW_SOURCES_SCREENSHOT_DIR}/${name}.png` });
  };
  return { origin, context, page, state, shot, home: `${origin}/${workspace.slug}` };
}

async function openSources(context, form) {
  const [sources] = await Promise.all([
    context.waitForEvent('page'),
    form.getByRole('link', { name: 'Connect an app', exact: true }).click(),
  ]);
  await sources.getByRole('heading', { name: 'Workflow sources', exact: true, level: 1 }).waitFor();
  return sources;
}

test(
  'a member connects a source from an unsaved workflow trigger and then chooses it',
  { timeout: 120000 },
  async t => {
    const { context, page, state, shot, home } = await openApp(t);
    await page.goto(`${home}/workflows?workflow=${workflowId}`);
    await page.getByRole('button', { name: 'Add trigger', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Connected app', exact: true }).click();
    await page.getByText(/ask a teammate to share theirs/).waitFor();
    await shot(page, 'trigger-empty');

    const sources = await openSources(context, page);
    await sources.getByRole('heading', { name: 'No sources yet', exact: true }).waitFor();
    await shot(sources, 'sources-empty');
    await sources.getByRole('button', { name: 'Add source', exact: true }).first().click();
    const dialog = sources.getByRole('dialog', { name: 'Add a source', exact: true });
    const connect = dialog.getByRole('button', { name: 'Connect', exact: true });

    await connect.click();
    await dialog.getByText('Enter a source name of up to 120 characters.', { exact: true }).waitFor();
    assert.equal(state.creates.length, 0, 'an incomplete form is never sent');

    await dialog.getByLabel('Name').fill('Leads');
    await dialog.getByLabel('Access token').fill('secret-token');
    await dialog.getByRole('button', { name: 'Choose spreadsheet from a list', exact: true }).click();
    await dialog.getByRole('combobox', { name: 'Spreadsheet' }).fill('Lea');
    await sources.getByRole('option', { name: 'Leads 2026', exact: true }).click();
    assert.deepEqual(state.lookups, [{ provider: 'sheets', token: 'secret-token', resource: 'spreadsheetId' }]);
    await dialog.getByRole('checkbox').check();
    await shot(sources, 'add-source');

    state.answers.push({ error: 'permission' }, { lost: true });
    await connect.click();
    await dialog.getByText(/token can’t read this source/).waitFor();
    assert.equal(await dialog.getByLabel('Name').inputValue(), 'Leads', 'a refused source keeps what was typed');

    await connect.click();
    await dialog.getByText(/couldn’t confirm/).waitFor();
    await dialog.getByRole('button', { name: 'Try again', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(state.creates.length, 3);
    assert.deepEqual(
      state.creates[2],
      state.creates[1],
      'a retry repeats the exact request, so nothing is added twice',
    );
    assert.deepEqual(state.creates[2].source, {
      provider: 'sheets',
      spreadsheetId: 'leads-sheet',
      range: 'Sheet1!A2:Z1000',
      keyColumn: 0,
    });
    const row = sources.getByRole('listitem').filter({ hasText: 'Leads' });
    await row.getByText('On', { exact: true }).waitFor();
    await shot(sources, 'sources-list');

    await page.getByRole('combobox', { name: 'Connected app', exact: true }).click();
    await page.getByRole('option', { name: 'Leads', exact: true }).click();
    await page.getByRole('combobox', { name: 'Connected app', exact: true }).getByText('Leads').waitFor();
    assert.deepEqual(state.errors, []);
  },
);

test('people manage only the sources they are allowed to', { timeout: 120000 }, async t => {
  const { page, state, shot, home } = await openApp(t, { width: 390, height: 844, colorScheme: 'dark' });
  const slack = { provider: 'slack', teamId: 'T1', channelId: 'C1', conversation: 'public' };
  state.sources.push(
    {
      id: workflowId,
      name: 'Support channel',
      source: slack,
      enabled: true,
      generation: 4,
      authorized: true,
      capabilities: all,
    },
    {
      id: sharedId,
      name: 'Shared channel',
      source: slack,
      enabled: true,
      generation: 1,
      authorized: true,
      capabilities: { use: true, manage: false, rotate: false },
    },
  );
  await page.goto(`${home}/integrations`);
  await page.getByRole('link', { name: 'Workflow sources', exact: true }).click();
  const own = page.getByRole('listitem').filter({ hasText: 'Support channel' });
  const shared = page.getByRole('listitem').filter({ hasText: 'Shared channel' });
  await shared.getByText('Shared with you', { exact: true }).waitFor();
  assert.equal(await shared.getByRole('button').count(), 0, 'someone who can only use a source gets no controls');
  await shot(page, 'sources-mobile');

  const action = async name => {
    await own.getByRole('button', { name: 'Actions for Support channel', exact: true }).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  };
  await action('Turn off');
  await own.getByText('Off', { exact: true }).waitFor();
  assert.equal(state.updates[0].enabled, false);
  assert.equal('token' in state.updates[0], false);

  await action('Replace token');
  const dialog = page.getByRole('dialog', { name: 'Replace the token for Support channel', exact: true });
  await dialog.getByLabel('Access token').fill('new-token');
  await dialog.getByRole('button', { name: 'Replace token', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(state.updates[1].token, 'new-token');
  assert.equal(state.updates[1].enabled, false, 'replacing a token never turns a source back on');

  await action('Share');
  await page
    .getByRole('dialog', { name: 'Share Support channel', exact: true })
    .getByText('People with access')
    .waitFor();
  assert.deepEqual(state.errors, []);
});

test('an agent trigger leads to the same page, which recovers when it cannot load', { timeout: 120000 }, async t => {
  const { origin, context, page, state, shot } = await openApp(t);
  await context.addInitScript(() => Object.defineProperty(globalThis, 'indexedDB', { value: undefined }));
  const fixture = agentBuilderFixture();
  await context.route('**/v1/**', route => {
    const request = route.request();
    if (!request.url().endsWith('/provider-integrations'))
      return route.fulfill(fixture.respond(request.method(), request.url(), request.postDataJSON()));
    return route.fulfill({ status: state.listStatus, json: state.listStatus === 200 ? [] : { error: 'unavailable' } });
  });
  await page.goto(`${origin}/${fixture.workspace.slug}/agents/new`);
  await page.getByRole('button', { name: 'Add Connected app event trigger', exact: true }).click();
  await page.getByText(/ask a teammate to share theirs/).waitFor();
  await shot(page, 'agent-trigger-empty');
  state.listStatus = 503;
  const sources = await openSources(context, page);
  await sources.getByRole('heading', { name: 'Sources couldn’t load', exact: true }).waitFor();
  state.listStatus = 200;
  await sources.getByRole('button', { name: 'Try again', exact: true }).click();
  await sources.getByRole('heading', { name: 'No sources yet', exact: true }).waitFor();
  await sources.close();
  const checked = page.waitForResponse(response => response.url().endsWith('/provider-integrations'));
  await page.getByRole('button', { name: 'Check again', exact: true }).click();
  await checked;
  assert.deepEqual(state.errors, []);
});
